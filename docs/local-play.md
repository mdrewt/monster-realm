# Local play: licence, shell, sign-in and footprint

What is known and measured about running Monster Realm as a single-player world on the player's
machine and as a server a player hosts for friends: the SpacetimeDB licence state, the desktop
shell, the sign-in design's questions, what one host costs, what it sends off the machine, and the
budgets work on local play holds. It was read and measured on 2026-11-14 against SpacetimeDB 2.11.0
(the version this repository pins) and the module and client built from commit `0e7a089d`; the
in-module signature check of section 3 was measured on 2026-11-21 with the module at commit
`5ceb483e`, and the access measurements of section 3 the same day with the module at commit
`d6d80547`; the browser measurements of section 3 were made on 2026-11-22; the Steam overlay of
section 2 was measured on 2026-12-21 with the client and the module at commit `4d78c5b9`, and the
graphics backend and the content security policy of section 2 the same day with that client
bundle; what tells the Electron app of the overlay, and Steam's floating keyboard, of section 2
were measured on 2026-12-26 with the client at commit `7fea7caf`. The decisions drawn
from it are in [`DECISIONS.md`](DECISIONS.md): "The desktop shell
is Electron", "The Steam overlay's state comes from Steam's callback, through the project's own
build of the binding", "Local-play budgets", the four access decisions: "A world that is not
open refuses an unadmitted identity at connect and in every reducer; the owner relays the door",
"The official build holds no attestation key and a world build trusts no login issuer", "A world's
name is the server as the player's own software authenticated it" and "Ownership is enforced unless
a dev feature switches it off", and "A browser binds a friends server by a sign-in on the account
service's own origin; the ticket names the address the browser is sent back to".

The local-play plan's milestones are named here by their plan labels: LP2 (desktop shell with the
bundled server), LP3 (worlds), LP4 (sign in once, then offline), LP5 (open to friends), LP6
(private-server access) and LP7 (standalone server package).

## Two players side by side: where the server runs

Two players side by side play by default on a disk-backed server on the computer they share:
`spacetime start --listen-addr 127.0.0.1:3000`, without `--in-memory`. A distant host adds its
round trip to how late each screen shows the other walker (`docs/remote-timeline.md`). "Private
servers carry their own encryption" (`docs/DECISIONS.md`) allows plaintext `ws:` only to loopback.
A server started by hand serves no encrypted transport, so a second computer has no route to that
server: both players play at the host's computer, each in a tab of their own, taking turns at the
keyboard. A world the Electron app hosts can be opened to a second computer (§2, "The Electron app's
encrypted transport").
An SSH tunnel is not offered in its place. An SSH login is an account on the host's computer; the
form of the tunnel that grants only the two ports depends on steps on the host that the game cannot
check, and scored below offering no route (`docs/local-play-transport-security.md`, which also sets
out why the game does not encrypt its own messages). A host under WSL2 keeps its data directory on
ext4 inside WSL2's virtual disk; a crash before that disk's sync loses the last writes, and with
confirmed reads off (`docs/spacetimedb-2.16.md`) the screens may already have shown them. How often
such a loss happens was not measured.

## 1. Licence state

This section quotes the licence files, records the licensor's clarification the operator received
(the last bullet), and lists what is still open.

|                | Default-branch text                                                                                | Host this repository pinned then                |
| -------------- | -------------------------------------------------------------------------------------------------- | ----------------------------------------------- |
| Source         | `LICENSE.txt` on the SpacetimeDB repository's default branch, read 2026-11-12 and again 2026-11-14 | `LICENSE.txt` at tag `v2.11.0`, read 2026-11-14 |
| Licence        | Business Source License 1.1                                                                        | Business Source License 1.1                     |
| Licensor       | Clockwork Laboratories, Inc.                                                                       | Clockwork Laboratories, Inc.                    |
| Licensed Work  | SpacetimeDB 2.16.0                                                                                 | SpacetimeDB 2.11.0                              |
| Change Date    | 2031-11-10                                                                                         | 2031-09-15                                      |
| Change License | GNU Affero General Public License v3.0 with a linking exception                                    | the same                                        |

- **The two files differ only in the version and the Change Date** (compared byte for byte).
  2.16.0 is the default branch's version and has no release tag; the newest release, v2.15.0 of
  2026-11-10, carries the Change Date 2031-11-05. The Change Date is a parameter of each version's
  file. The text of the host pinned now, 2.16.1, is `desktop/electron/licenses/SpacetimeDB-LICENSE.txt`
  (Change Date 2031-11-19).
- **The Additional Use Grant** reads, in both: "You may make use of the Licensed Work provided your
  application or service uses the Licensed Work with
  no more than one SpacetimeDB instance in production and provided that you do not use the
  Licensed Work for a Database Service."
- **The "Database Service" clause** reads: "A “Database Service” is a commercial offering that
  allows third parties (other than your employees and contractors) to access the functionality of
  the Licensed Work by
  creating tables whose schemas are controlled by such third parties."
  Modding is planned after early access, and tables a mod adds would be tables whose schema a third
  party wrote. Whether that meets the clause is a question for the licensor, not answered here.
- **"Instance" and "production" are not defined** in the text. A single-player world started on
  each player's machine, and a server each host runs for friends, are many running copies; the
  licensor's clarification (the last bullet) says how the grant counts them.
- **The conversion** reads: "Effective on the Change Date, or the fourth anniversary of the first
  publicly available distribution of a specific version of the Licensed Work under this License,
  whichever comes first, the Licensor hereby grants you rights under the terms of the Change
  License, and the rights granted in the paragraph above terminate." The Change License is the GNU
  Affero General Public License v3.0 with a linking exception. The exception is two additional
  permissions printed in the same file before the AGPL text. The first: "If you modify this
  Program, or any covered work, by linking or combining it with SpacetimeDB (or a modified version
  of that library), containing parts covered by the terms of the AGPL v3.0, the licensors of this
  Program grant you additional permission to convey the resulting work." The second grants, under
  the same condition, that "you need not prominently offer all users interacting with your modified
  version remotely through a computer network an opportunity to receive the Corresponding Source of
  your version from a network server at no charge, if your version supports such interaction. This
  permission does not waive or modify any other obligations or terms of the AGPL v3.0, except for
  the specific requirement set forth in section 13."
- **Subdirectories.** The file says: "If a subdirectory contains its own LICENSE or LICENSE.txt
  file, the terms in that file apply exclusively to all files and subfolders within that
  subdirectory." and "In the event of any conflict between this base license and a subdirectory’s
  license, the base license will govern for that subdirectory’s contents." At `v2.11.0` the host's
  crates (`crates/standalone`, `crates/core`, `crates/client-api`) and the command-line tool point
  their `LICENSE` at `licenses/BSL.txt`. The module bindings crate (`crates/bindings`, published as
  `spacetimedb`) and the libraries under it (`crates/lib`, `crates/sats`) point theirs at
  `licenses/apache2.txt`, while crates.io lists the published crate's licence as "non-standard".
  The TypeScript SDK's `package.json` says `ISC`.
- **Clarification (operator, 2026-11-29).** The operator received the licensor's clarification:
  private servers players run do not count as "production" instances, and redistributing the server
  for them is allowed. That covers a single-player world on the player's machine, a world the shell
  opens to friends, and a server a host runs from the standalone package. The one production
  instance the grant allows is the official server the operator hosts. Still open: whether tables a
  mod adds would make a world a "Database Service" (modding comes after early access). LP2 (the
  desktop shell with the bundled host) and LP7 (the standalone server package) no longer wait on
  the licence.

## 2. Desktop shell

Chosen shell: Electron. The decision and what it rules out are in `DECISIONS.md`; this section is
the evidence. An Electron app and a Tauri app are both built; "The Electron and Tauri apps compared
like for like" below compares them (operator, monster-realm#1063) and keeps Electron, and the part
after it answers what the operator asked of that comparison before ruling; their layout,
shared core and render surfaces are in `docs/refactors/desktop-shells.md`. The scoring that
follows is from documentation and probes, with neither app built: between Electron and Tauri the
comparison's own score stands in its place, and this one still rules out the launcher.

A judge scored three candidates from one evidence dossier, 1 (poor) to 5 (excellent) per criterion.
The weights (in brackets) were fixed before scoring: the engine the client renders in and the Steam
integration count three times, the two contracts the shell must provide count twice.

| Candidate                                     | Hosts the unchanged web build (3) | Page global before module scripts (2) | Starts and stops a child server (2) | Installer and memory size (1) | Steamworks and overlay (3) | Licence (1) | Signing and update (1) | Unweighted, of 35 | Weighted, of 65 |
| --------------------------------------------- | --------------------------------- | ------------------------------------- | ----------------------------------- | ----------------------------- | -------------------------- | ----------- | ---------------------- | ----------------- | --------------- |
| Tauri 2                                       | 3                                 | 4                                     | 3                                   | 5                             | 2                          | 5           | 4                      | 26                | 43              |
| Electron                                      | 5                                 | 5                                     | 3                                   | 2                             | 3                          | 4           | 4                      | 26                | 50              |
| Native launcher that opens the system browser | 4                                 | 5                                     | 2                                   | 5                             | 1                          | 5           | 5                      | 27                | 44              |

Unweighted, the launcher leads by a point; the weights reverse that. Electron leads on the two
heaviest criteria and loses on size.

**What decided each criterion.**

- _Hosts the unchanged web build._ Electron ships its own Chromium (156 in Electron 45.3.2), the
  engine family the e2e suite runs (Chromium 149). Tauri renders in the operating system's webview:
  WebView2 on Windows, WKWebView on macOS, WebKitGTK on Linux and the Steam Deck, the last two
  engines no test here runs. The launcher renders in whatever browser the player has. Measured: the
  client bundle of section 7, with no change for the shell, joined a live server and drew the
  player's own character inside Electron from a custom protocol, and over loopback HTTP in a WebKit
  build (WebGL2, no `navigator.gpu`) and in
  Firefox 151 (no WebGL2 context in headless mode). That is one boot and join per engine with
  software rendering, not the e2e suite, and the WebKit build is Playwright's, not WebKitGTK as a
  distribution ships it.
- _Page global before module scripts._ Electron: measured (below). Tauri: documented
  (`WebviewBuilder::initialization_script` adds a script "run after the global object has been
  created, but before the HTML document has been parsed and before any other script included by
  the HTML document is run", on every top-level navigation); the overlay probe's initialization
  script set the global and the page held that document eight seconds after loading, but its order
  against the page's own scripts was not checked. Launcher: it serves
  `/shell-config.js` itself, the browser build's own delivery.
- _Starts and stops a child server._ Electron and Tauri both spawn a native child and must kill it
  on quit; neither documents what happens to the child when the shell is killed. The launcher
  controls the child fully but cannot tell that the player closed the browser tab.
- _Installer and memory size._ Electron 45.3.2 adds a 151 MiB archive on Windows (118 MiB Linux,
  115 MiB macOS arm64) and unpacks to 274 MiB on Linux; Tauri adds nothing on a Windows that has
  WebView2. The server binary is 127 MiB whichever shell carries it. Neither shell's memory had
  been measured when the judge scored; the like-for-like comparison below measures it.
- _Steamworks and overlay._ Scored from documentation, not from the overlay measurements below.
  Electron has a documented route (`steamworks.js`, whose README has the main process call
  `electronEnableSteamOverlay()`) with mixed community reports that it needs GPU flags. Tauri's
  issue about making the Steam overlay work (tauri-apps/tauri issue 6196) is closed as not
  planned. The launcher has no window for the overlay or Steam Input to attach to.
- _Licence, signing and update._ Electron and Tauri are permissively licensed; platform signing
  rules are the same for all three; Steam delivers updates.

**The hook that sets `__MR_SHELL_CONFIG__`.** A preload script calls
`contextBridge.exposeInMainWorld('__MR_SHELL_CONFIG__', document)` in a window created with
`contextIsolation: true` and `sandbox: true`. Measured on Electron 45.3.2 with a probe page (a
classic script in `<head>`, then a module script), under `file://` and under a custom protocol
registered with `protocol.handle`, on first load and after a reload:

- the global is an own data property of the page's global object (enumerable, not writable, not
  configurable) when the first classic script runs and when the module script runs;
- its value is a frozen plain object whose `connection`, and `connection.uri`, are own properties.

The client reads the document as an own property of the global, synchronously at module scope
(`readShellDocument` in `client/src/net/shellDocument.ts`, called from
`client/src/shell/config.ts`);
this hook meets that contract. The page also loads `/shell-config.js` itself, the browser build's
delivery. Measured in the same probe: a page script that assigns the global again changes nothing,
because the property is not writable, and a missing script does not stop the module script. So
under this shell the preload is the only source of the document, whatever answers that request.
With `contextIsolation: false` a preload that assigns the global directly has the same timing and
an ordinary writable property; the isolated form is the one to use.

**The unknown the judge named.** The Steam overlay over an Electron window on Windows turns the
result: without an overlay Electron scores 44, level with the launcher and one above Tauri. It is
measured below: the overlay draws over the Electron window.

### The Steam overlay over each shell's window

Measured on 2026-12-21 on the Windows host of the machine in section 7, under a signed-in Steam
client, with app id 480 (Spacewar, Valve's development app) in each probe's `steam_appid.txt`. Each
probe loads the same client bundle, unchanged, from a custom protocol, and its page joins a live
server and draws the player's character. The probes, the method and the machine are in section 7
("Overlay probes"). Everything here is Windows: no other system was measured for either shell.

| Shell | Overlay draws over the game window | Opens with Shift+Tab | Takes a click, closes with Shift+Tab | Is the page told the overlay opened | What the shell must do |
| --- | --- | --- | --- | --- | --- |
| Electron | Yes, at the first attempt (e01) | Yes | Yes (e04, e01) | No `blur`. Yes through the bridge: the app's own build of the binding, which it loads on Windows x64 and Linux x64 (none ran beside Steam on Linux), reports `GameOverlayActivated`, and each page reads `overlayOpen()` ("What tells the Electron app that the overlay opened", "The overlay opening in the app"); the published binding, which macOS keeps, has no callback for it | Call the binding's `electronEnableSteamOverlay()` before the app is ready |
| Tauri, WebView2 arguments alone | Only when the shell asks Steam through the API; it then takes neither the click nor Shift+Tab | No | No | Not measured | No argument set tried gives a working overlay |
| Tauri, with a Direct3D surface the Tauri process owns | Yes (t21, t22, t25) | Only when the page reports the keys to the shell, which asks Steam to open it | Yes (t22, t21) | Yes: `blur`, and the shell gets `GameOverlayActivated` | Keep a transparent Direct3D window of its own over the page, open the overlay itself, and move the keyboard focus to that window while the overlay is open |

Versions:

| Probe | Shell | Steamworks binding |
| --- | --- | --- |
| Electron | Electron 45.8.2 (Chromium 156.0.8078.159, Node 24.24.0) | `steamworks.js` 0.4.0 (its `steam_api64.dll` has file version 08.97.99.70) |
| Tauri | Tauri 2.13.1 (`wry` 0.58.2, `tauri-runtime-wry` 2.14.0), WebView2 runtime 159.0.4402.72, built with rustc 1.99.0 | `steamworks` 0.13.1 with `steamworks-sys` 0.13.0 (its `steam_api64.dll` has file version 10.51.08.25); the surface uses the `windows` crate 0.62.2 |

Both ran with app id 480 under Steam client package 1797451042 (`GameOverlayRenderer64.dll`
11.34.72.15) on Windows 11 Pro build 26300.

**How an attempt reads.** Each row of the two tables below is one start of the shell. The script
captures the shell's window, asks for the overlay, captures again, closes the overlay and captures
a third time. "Opened" and "closed" are the mean difference per colour channel (0 to 255) between
the first capture and the second, and the first and the third. With no overlay drawn both are 0.03
to 0.20 (the game's own animation); after an overlay has been open and closed, "closed" is 0.05 to
1.06; 0 is a window whose picture did not change at all. With the overlay drawn "opened" is 53 to
59, but Steam's own desktop window in front of the probe gives 51.9 to 56.7, so a second figure
decides: how far the second capture is from a capture of the drawn overlay that was read by eye
(e01's for Electron, t04's for Tauri). The rows counted as drawn are at most 11.05 from it; the two
empty windows (e08, e15) are 20.7 and 20.4 from it, and every other row is 28.2 or more. Read by
eye: e01, t04, t12 (API) and t21 show Steam's overlay panels over the dimmed game; t03 and t20 show
the game alone; t10 shows the game, still; e08 shows an empty window; t09 (API) and t13 (API) show
Steam's desktop window. The other rows are read from the figures, from the process that owns the
window in front after the request, and from Steam's callbacks. "Attached to" is the process
Steam started its overlay interface for (`gameoverlayui64.exe -pid <pid>`). It does not show that
the overlay can draw: the same configuration gave "nothing" in one start and a process in another
(e02 and e12; t01 and t26). The ids t17 to t19 were not used.

**Electron.** The window has the flags the shell is to ship with (`contextIsolation: true`, `sandbox: true`,
`nodeIntegration: false`, `webSecurity: true`, `webviewTag: false`); Steam is initialised in the
main process before the window exists unless the row says otherwise.

| Attempt | What differed | Attached to | Opened | Closed | Result |
| --- | --- | --- | --- | --- | --- |
| e01 | Nothing: `electronEnableSteamOverlay()` | Electron's main process | 57.93 | 0.14 (Shift+Tab) | The overlay draws, opens and closes |
| e02 | The call left out | Nothing | 0.14 | 0.14 | No overlay |
| e03 | The call with its frame invalidation off (`electronEnableSteamOverlay(true)`) | Main process | 57.99 | 1.03 (Shift+Tab) | Draws, opens and closes |
| e04 | As e01, closed by a click on the overlay's "Back to Game" | Main process | 57.94 | 0.05 (click) | The overlay takes the click |
| e05 | As e01 with the right arrow held; the page had lost the keyboard focus (it received `blur` after the Alt tap that brings the window forward) | Main process | 58.01 | 0.11 (Shift+Tab) | Draws; the page saw no arrow key |
| e06 | As e05 with keyboard focus in the page | Main process | 58.01 | 0.51 (Shift+Tab) | Draws; held-key result below |
| e07 | As e06, closed by a click | Main process | 58.02 | 0.50 (click) | Draws; held-key result below |
| e08 | The call left out; `--in-process-gpu` alone | Main process | 0 | 0 | No overlay; the window is empty |
| e09 | The call left out; `--disable-direct-composition` alone | Main process | 0.14 | 0.18 | No overlay |
| e10 | The call left out; both switches | Main process | 58.03 | 1.06 (Shift+Tab) | Draws, opens and closes |
| e11 | As e01 | Main process | 58.03 | 0.13 (Shift+Tab) | Draws, opens and closes |
| e12 | As e02 | Main process | 0.14 | 0.19 | No overlay |
| e13 | As e06 | Main process | 58.02 | 0.52 (Shift+Tab) | Draws; until the window closed the page saw the same events as in e06 |
| e14 | As e07 | Main process | 58.02 | 0.51 (click) | Draws; until the window closed the page saw the same events as in e07 |
| e15 | The call left out, Steam not initialised; `--in-process-gpu` alone | Nothing | 0 | 0 | The window is empty |
| e16 | The call left out; `--disable-gpu-sandbox` alone | Electron's GPU process | 0.14 | 0.18 | No overlay |
| e17 | The call left out; `--disable-gpu-sandbox --disable-direct-composition` | GPU process | 0.14 | 0.14 | No overlay |
| e18 | As e17, the overlay asked for through the API (`overlay.activateDialog`) with no key sent | GPU process | 58.01 | 58.02 (click) | Draws; still open after a click on "Back to Game" |

`electronEnableSteamOverlay()` appends the Chromium switches `--in-process-gpu` and
`--disable-direct-composition` and, unless called with `true`, invalidates 60 times a second each
window that is not already painting. The two switches without the call give the same overlay
(e10), and neither alone does. With the call or both switches, Steam's overlay module
(`GameOverlayRenderer64.dll`) and Direct3D are in one process, the main process, which also owns
the window. Without `--in-process-gpu` (e02, e09, e12) Direct3D is in a separate GPU process that
does not hold the module. With `--in-process-gpu` alone the window is empty, with or without Steam
(e08, e15), while the page still runs 145 animation frames a second. With `--disable-gpu-sandbox`
in its place (e16 to e18) Direct3D is in a GPU process that holds the module, and the overlay does
what it does under WebView2 arguments below: Shift+Tab does not open it, the API does, and it is
still open after a click on "Back to Game". No other switch was tried. In e03 the overlay drew with
the invalidation off; the game was repainting every frame.

**Tauri.** Steam is initialised in the Rust process before the window exists unless the row says
otherwise. "API" means the Rust process asks Steam to open the overlay
(`Friends::activate_game_overlay("Friends")`) and no key is sent to open it.

| Attempt | What differed | Asked by | Attached to | Opened | Closed | Result |
| --- | --- | --- | --- | --- | --- | --- |
| t01 | Nothing: no WebView2 argument | Shift+Tab | Nothing | 0.13 | 0.12 | No overlay |
| t02 | `--in-process-gpu --disable-direct-composition` | Shift+Tab | WebView2 browser process | 0.13 | 0.19 | No overlay |
| t03 | As t02, after a click in the page | Shift+Tab | WebView2 browser process | 0.11 | 0.20 | No overlay |
| t04 | As t02 | API | WebView2 browser process | 59.09 | 59.09 (Shift+Tab) | Draws; still open after Shift+Tab |
| t05 | As t02 | API | WebView2 browser process | 59.09 | 59.10 (click) | Draws; still open after a click on "Back to Game" |
| t06 | As t02 | API | WebView2 browser process | 59.08 | 59.08 (a click beside the overlay's panels, then Shift+Tab) | Draws; still open |
| t07 keys | `--disable-gpu-sandbox --disable-direct-composition`, after a click in the page | Shift+Tab | WebView2 GPU process | 0.16 | 0.17 | No overlay |
| t07 API | The same arguments | API | WebView2 GPU process | 59.11 | 59.11 (click) | Draws; still open after the click |
| t08 keys | `--in-process-gpu` alone, after a click in the page | Shift+Tab | WebView2 browser process | 0.15 | 0.08 | No overlay |
| t08 API | The same argument | API | WebView2 browser process | 59.15 | 59.15 (click) | Draws; still open after the click |
| t09 keys | `--disable-direct-composition` alone, after a click in the page | Shift+Tab | Tauri process | 0.16 | 0.18 | No overlay |
| t09 API | The same argument | API | Tauri process | 56.56 | 52.03 (click) | No overlay: Steam's own desktop window comes to the front |
| t10 | As t02, with the WebView2 window made a top-level window (below) | Shift+Tab | WebView2 browser process | 0 | 0 | Steam reports the overlay open; the three captures are identical (the game, no overlay), so they show nothing live |
| t11 keys | Hardware acceleration off: `--disable-gpu --in-process-gpu`, after a click in the page | Shift+Tab | WebView2 browser process | 0.15 | 0.11 | No overlay |
| t11 API | The same arguments | API | WebView2 browser process | 0.13 | 0.13 (click) | Steam reports the overlay open; nothing is drawn |
| t12 keys | As t02 in a transparent window without decorations, after a click in the page | Shift+Tab | WebView2 browser process | 0.18 | 0.18 | No overlay |
| t12 API | The same | API | WebView2 browser process | 58.29 | 58.28 (click) | Draws; still open after the click |
| t13 keys | As t02 with Steam initialised after the window, after a click in the page | Shift+Tab | Tauri process | 0.15 | 0.19 | No overlay |
| t13 API | The same | API | Tauri process | 51.89 | 56.65 (click) | No overlay: Steam's own desktop window comes to the front |
| t14 | `--in-process-gpu` alone, with the WebView2 window made top-level | Shift+Tab | WebView2 browser process | 0 | 0 | Steam reports the overlay open; identical captures, no overlay |
| t15 | As t10 | API | WebView2 browser process | 0 | 0 (click) | Steam reports the overlay open; identical captures, no overlay |
| t16 | As t10, the detached window resized by 16 pixels and back | Shift+Tab | WebView2 browser process | 0 | 0 | Not reported open; identical captures |
| t20 | No WebView2 argument; an opaque Direct3D child window of the shell's window, above the page | Shift+Tab | Tauri process | 0.13 | 0.19 | No overlay; the child window is not visible |
| t21 | No WebView2 argument; the transparent surface (below); the page reports Shift+Tab | Shift+Tab, relayed by the page | Tauri process | 53.41 | 0.30 (Shift+Tab) | The overlay draws, opens and closes |
| t22 | As t21 | Shift+Tab, relayed by the page | Tauri process | 53.46 | 0.38 (click) | Draws, takes the click, and a second Shift+Tab opens it again (53.46) |
| t23 | As t21 without the page's report | Shift+Tab | Tauri process | 0.17 | 0.17 | No overlay |
| t24 | No WebView2 argument; a Direct3D child window that is 1 by 1 pixel until Steam reports the overlay open; the page reports Shift+Tab | Shift+Tab, relayed by the page | Tauri process | 0.03 | 0.11 | Steam reports the overlay open and closed, twice (the second opening from Steam's own Shift+Tab, the keyboard focus still on the child window); nothing is visible |
| t25 | As t21 with the right arrow held | Shift+Tab, relayed by the page | Tauri process | 53.41 | 0.38 (Shift+Tab) | Draws; held-key result below |
| t26 | As t01 | API | Tauri process | 56.12 | 51.95 (click) | No overlay: Steam's own desktop window comes to the front |
| t27 | `--disable-gpu-sandbox` alone | API | WebView2 GPU process | 59.12 | 59.12 (click) | Draws; still open after the click |
| t28 | As t23 | Shift+Tab | Tauri process | 0.15 | 0.17 | No overlay |
| t29 | `--disable-gpu-sandbox` alone, after a click in the page | Shift+Tab | WebView2 GPU process | 0.16 | 0.17 | No overlay |

What the rows show:

- **Where the overlay can draw.** Steam's overlay module is loaded in the process that initialises
  Steamworks and in two of the processes that one starts afterwards, the WebView2 browser process
  and one utility process (t13: no WebView2 process holds it when Steam is initialised after the
  window), but not in a renderer or a sandboxed GPU process. In every start the page is presented
  by `msedgewebview2.exe`, not by the Tauri process. With Direct3D in a WebView2 process that holds
  the module (the browser process under `--in-process-gpu`, or the GPU process under
  `--disable-gpu-sandbox`), the overlay draws over the page when the API asks for it.
  `--disable-direct-composition` is not needed for that (t08, t27), and alone it does not make the
  overlay draw (t09). With hardware acceleration off Steam reports the overlay open and nothing is
  drawn (t11).
- **WebView2 arguments alone.** Six argument sets were tried: the two switches Electron needs, each
  of them alone, `--disable-gpu-sandbox` with and without `--disable-direct-composition`, and
  hardware acceleration off. Under none of them does Shift+Tab open the overlay. Opened through the
  API, it was still open at the third capture after Shift+Tab (t04, t06) and after a click on its
  "Back to Game" button (t05, t07, t08, t12, t27), the click that closes it in Electron (e04) and
  on the surface (t22); no other input was tried on it. `Utils::is_overlay_enabled()` in the Rust
  process is false at each of its five readings in the first 20 seconds. The window in front
  belongs to the Tauri process while the overlay draws in a WebView2 process; whether that is why
  it reads no input is not established. Two observations fit it. Electron shows the same behaviour
  when its overlay draws in the GPU process and not in the main process, which owns the window
  (e16 to e18). And with the WebView2 window detached into a top-level window (t10, t14: the script
  calls `SetParent` on the `Chrome_WidgetWin_1` window, which the browser process created, and
  makes the shell's window its owner), Steam reports the overlay open on Shift+Tab. The captures of
  those starts are identical, so no overlay is seen, and the route depends on WebView2's internal
  window tree.
- **The one route found.** The Tauri process owns a second window over the page's client area: a
  `WS_POPUP` window owned by the shell's window, with the extended styles `WS_EX_LAYERED`,
  `WS_EX_TRANSPARENT` and `WS_EX_NOACTIVATE`, `SetLayeredWindowAttributes` at alpha 255 and
  `DwmExtendFrameIntoClientArea` with margins of -1; and on it a Direct3D 11 swap chain
  (`DXGI_FORMAT_B8G8R8A8_UNORM`, one buffer, `DXGI_SWAP_EFFECT_DISCARD`) that a thread clears to
  transparent and presents every vertical sync. The page shows through it and still runs 145
  animation frames a second. Steam attaches its overlay to the Tauri process and
  `is_overlay_enabled()` is true at its first reading, two seconds after Steam is initialised.
  Steam's own Shift+Tab does not open the overlay while the page holds the keyboard (t23, t28), so
  the page's `keydown` listener reports Shift+Tab to the shell, which calls
  `activate_game_overlay`. On `GameOverlayActivated { active: true }` the shell removes
  `WS_EX_TRANSPARENT` and `WS_EX_NOACTIVATE` from the surface and gives it the foreground and the
  keyboard focus; the overlay then takes the click and closes on Shift+Tab. On `active: false` the
  shell restores the two styles and gives the foreground back to its own window, and the page has
  the keyboard again (t22). A child window of the shell's window did not serve: it is not visible
  (t20, t24), and whether the page covers it or it is not presented was not checked.
- **What the probe's surface leaves open.** It is sized once and does not follow the shell's window
  when it moves or resizes, and the shell's title bar is drawn inactive while the overlay is open.
  Beyond the page's frame rate, what the second swap chain costs was not measured.

**What the page sees when the overlay opens.** The right arrow is pressed, the overlay is opened
with Shift+Tab, the arrow is released while it is open, and the overlay is closed. Neither shell's
page receives `visibilitychange` or `pagehide` while the overlay is open, and neither receives the
arrow's `keyup`. An overlay opened through the API was not measured this way.

- Electron (e06 and e07, again in e13 and e14): the page receives `keydown` for the arrow and for
  Shift (and a `keypress` for Tab, recorded on 2026-12-26: "What tells the Electron app that the
  overlay opened") and then nothing while the overlay is open: no `blur`, and the next events it
  receives report `document.hasFocus()` true. Closed with Shift+Tab, the page then receives the `keyup` of
  that second Tab and Shift; closed with a click, it receives nothing until the window itself
  closes, and is left with the arrow and Shift held. The published `steamworks.js` 0.4.0 has no callback for the
  overlay opening (its `SteamCallback` enum has ten members, none of them the overlay's).
- Tauri with the surface (t25): the page receives `keydown` for the arrow, Shift and Tab, then
  `blur` when the overlay opens, `focus` when it closes, and then the `keyup` of the second Tab and
  Shift. The Rust process receives `GameOverlayActivated` at both.

**Not measured.** A physical keyboard, mouse or controller: every key and click was synthesized
with `SendInput`, and a held key was one key-down with no repeats. Either probe started from the
Steam library (both were started outside Steam, beside a `steam_appid.txt`); a packaged build;
Steam Input; an overlay notification; what `--in-process-gpu` costs Electron in frame time or when
the GPU code crashes; the overlay over an Electron window whose page draws through Vulkan (below);
fullscreen; a second display or a scaling other than 100%; a GPU from another vendor; a WebView2 hosting mode other than the windowed one `wry` uses; and macOS, Linux and the
Steam Deck for either shell (Tauri renders in WebKit there). Most rows are one start: e01's
configuration ran five more times (e04 to e07, e11), and e02, e06, e07 and t23 were each repeated
once (e12, e13, e14, t28).

### What tells the Electron app that the overlay opened

Measured on 2026-12-26 on the same Windows host, under a signed-in Steam client (package
1797911173, `GameOverlayRenderer64.dll` 11.36.18.21), with app id 480 in `steam_appid.txt` and
every start made outside Steam. The probe is an Electron 45.8.2 main script that serves the client
bundle built at `7fea7caf` from the `mr` scheme, in a window with the shell's flags and no
application menu, and joins a live server (i01 to i04 had none to join). Its main process loads one
of four Steamworks bindings.
The method is in section 7 ("Overlay-state and keyboard probes"). Everything here is Windows, and
every key and click was synthesized with `SendInput`.

| Binding | What it is | Steam's library beside it | Built with `cargo build --release --locked` |
| --- | --- | --- | --- |
| Published | `steamworks.js` 0.4.0 from npm: the binary the app loaded when this was measured, and the one it keeps on macOS | `steam_api64.dll` 08.97.99.70 | Not built: the package's own binary (1,754,112 bytes) |
| Patched | The same source at `fa6c6af` with `GameOverlayActivated` added to its list of callbacks: four lines in `src/api/callback.rs`. It keeps that source's pin of `steamworks-rs` at `fbb79635` | The same file | 33 s on the Windows host, downloads included (rustc 1.99.0); 17 s on Linux with the sources already there (36 crates, rustc 1.96.0); 1,691,648 bytes on Windows |
| Hardened | The Patched source with two more edits: the closure that reports the floating keyboard's dismissal does not unwrap its send (`src/api/utils.rs`), and `run_callbacks` does nothing while there is no client (`src/lib.rs`) | The same file | With the sources already there: 19 s on the Windows host (39 crates), 20 s on Linux (36 crates); 1,691,648 bytes on Windows. It ran in i03, i04, f01 and the app's own starts ("The overlay opening in the app", "Steam's floating keyboard over the game's page"). The app's later starts show a keyboard; none shows a dismissal reported after its request had ended, which is the case its keyboard edit is for. Its three edits are `desktop/electron/steamworks/binding.patch`, and the app loads this build on Linux and Windows (below) |
| Own | A native module of 176 lines of Rust over the `steamworks` crate 0.13.1 (`steamworks-sys` 0.13.0), the version the Tauri app pins, through `napi` 2.16.17. It starts Steam and starts it again, runs its callbacks 30 times a second, asks for a Web API ticket and reports its length, reports the overlay's callback, and shows and dismisses the floating keyboard | `steam_api64.dll` 10.51.08.25 | With the sources already there: 9.4 s on the Windows host (35 crates), 8.0 s on Linux (33 crates); 351,232 bytes on Windows. The build times, the Linux load and every start before i01 are of the same module without its start-again call (164 lines; 347,648 bytes on Windows) |

The build times are not like for like: only the Patched build on Windows includes its downloads.
With each binding the overlay drew and the app got a Web API ticket of 234 bytes. All four were
also loaded under Node on Linux (WSL2), where no Steam client runs, the three native builds made
there: the Patched and the Hardened build list the eleventh callback and the Published binary ten.
With each of those three `init` throws. The callback pump, called once after that with no client,
aborts the process on a Rust panic with the Published and with the Patched build (exit status 134),
and returns with the Hardened one, whose process is alive half a second later. The Own module's
start throws ("Some other failure"), its pump throws an ordinary JavaScript error, and the process
is alive half a second later, with `libsteam_api.so` beside the module. The Own module does not
offer `electronEnableSteamOverlay()`: the probe appends the two Chromium switches itself and
invalidates each window that is not painting 60 times a second, and the overlay opened and closed
in the three Own-binding starts that asked for it (o01, k01, i01).

**The build the app loads** (2026-12-27, Linux under WSL2, no Steam client).
`just desktop-steamworks` fetches the binding's source at
`fa6c6af2a40dc3923f88d41c2912aa041dfffc6f`, applies the one patch (the Hardened build's three edits:
8 lines added, 2 removed), builds it with `cargo build --release --locked` and puts the library over
the npm package's binary: 19.5 s with the crates already fetched (rustc 1.99.0), 1,885,200 bytes
against the published 1,913,872. The patch applied to that commit gives the three files of the
Hardened source on the Windows host, compared with carriage returns removed.
`just desktop-steamworks-check` then loads the binding as the built app's main process does
(`require('steamworks.js')` from `desktop/electron/dist/`) under Node 24.22.3: eleven callbacks with
`GameOverlayActivated`, `init(480)` throws, the pump called once returns, and the process is alive
half a second later. The published binary, put in a copy of the package and loaded the same way,
lists ten, `init` throws, and the process dies of `SIGABRT` inside the pump.
`just desktop-e2e electron` then passed with this build in the package (181 tests, no Steam client).
No test in that run looks at whether the binding loaded: the app starts without Steam when it does
not, and one spec starts it with a stand-in. That run registered no callback; the app registers
it after every start of Steam (`desktop/electron/src/steam.ts`). On Windows the build and the same
load run in CI (`steam-binding`); the file CI builds was not run on the Windows host.

**One start per binding** (o01). After a click in the page and one letter, the right arrow is
pressed and held; Shift+Tab opens the overlay; the arrow is released while it is open; Shift+Tab
closes it; Shift+Tab opens it again; a click on the overlay's "Back to Game" closes it; the API
opens it (the Friends dialog); Shift+Tab closes it. The window is captured in each state. In all
three starts the capture with the overlay open is 62.97 to 62.99 from the first capture (the mean
difference per colour channel, as above) and the capture after each closing 0.46 to 0.58.

| Candidate | New code it needs | Reported each of the three openings | Reported each of the three closings | Says which of the two happened |
| --- | --- | --- | --- | --- |
| Electron's own events on the window and its `webContents` (`focus`, `blur`, `show`, `hide`, `minimize`, `restore`, `unresponsive`, `responsive` and the app's window-focus events), and what `isFocused()`, `isVisible()` and `isMinimized()` answer every 50 ms | None | No | No | Nothing changes |
| The page's events (`blur`, `focus`, `visibilitychange`, `pagehide`) and `document.hasFocus()` | None | No | No | Nothing arrives; `document.hasFocus()` stays true |
| `BOverlayNeedsPresent`, read every 50 ms (Own binding) | A native call | No | No | True for 2,213 of the 10,481 ms the overlay was open and for 578 of the 25,234 ms it was closed |
| Window messages at the window, through Electron's `hookWindowMessage` | None | Yes, as a pair of messages | Yes, as the same pair | Yes, by a third message: in every change that came with a pair, a closing has `WM_CAPTURECHANGED` just before the pair and an opening has not |
| `GameOverlayActivated` from the Patched binding | A build of the binding with four more lines | Yes, `active: true` | Yes, `active: false` | Yes |
| `GameOverlayActivated` from the Own binding | The module | Yes, `active: true` | Yes, `active: false` | Yes |
| `GameOverlayActivated` from the Hardened build, in i03 and not in o01: two openings and two closings, by Shift+Tab, with the callback registered on the running client | A build of the binding with eight more lines | Yes, `active: true`, both | Yes, `active: false`, both | Yes |
| The Published binding | None | No | No | It has no such callback: its `SteamCallback` lists ten, read in the package and counted in the running app |

**The window messages.** All 65,536 message ids were hooked, in ten starts (o01 with the Published,
the Patched and the Own binding, k01 to k06, x01). At every opening the window gets
`WM_IME_SETCONTEXT` (0x281) with `wParam` 0 and then with `wParam` 1, at most 1 ms apart, both with
`lParam` 0xC000000F. At every closing it gets `WM_CAPTURECHANGED` (0x215) 1 to 3 ms earlier and then
the same pair, bit for bit. Over the ten starts 41 changes came with a pair: none of the 22 openings
has `WM_CAPTURECHANGED` in the 5 ms before it and all 19 closings have, whichever binding is loaded,
for the key, the click, the API and the floating keyboard (below). An ordinary click in the page
sends `WM_CAPTURECHANGED` too, with no pair after it; a click that lands in the few milliseconds
before an opening was not tried. While the overlay is open the window gets `WM_NULL` (0) messages,
and none while it is closed: 40 to 42 in each o01 start, 8 to 47 over the ten. In the o01 starts
about a dozen carry the parameters of an input message Steam took, and the rest are Steam's own, one
of them about every 1.1 s. One of those, with `wParam` 0x198239AC, comes with `lParam` 0 as
Shift+Tab opens the overlay and 1 as Shift+Tab closes it. It does not come when a click or the API
changes the state, and it comes with no change of state when Shift+Tab is pressed while the floating
keyboard is up, so it marks the key and not the state. In the two o01 starts with a callback the
pair comes 5 to 32 ms before it in 10 of 12 changes, and 4 and 77 ms after it in the other two. When
the window loses and regains the foreground in the ordinary way the same two messages arrive apart,
by 1.3 s and by 11.9 s in the two cases seen (x01, k06); so a pair inside a millisecond or two has
been the overlay's wherever one was seen. **One recorded closing has no pair**: when Steam left Big
Picture mode with its floating keyboard shown (k06), the binding reported `active: false`, the
window lost the foreground in the same moment, and the two messages arrived 194 ms apart. Read by
the rule above, the messages of that start miss the closing and say open for the next 20 s, through
the next opening, until the closing after it; no reader of the messages was run. `hookWindowMessage`
exists on Windows only.

**The callback.** The Patched and the Own binding each reported six changes in their start, true
and false in turn, 30 to 119 ms after the key, click or API call that caused them. Both also report
`active: true` when Steam's floating keyboard is shown and `active: false` when it goes (below).
Over every start with a callback no value arrived twice in a row. The Patched binding's callback
has 16 changes behind it, the Hardened build's four and the Own module's 676. Most of those are
keyboards: 650 of the 676 are from the placement searches, and the overlay proper accounts for 12
of the Own module's changes, 14 of the Patched binding's and the Hardened build's four.

**Starting Steam again, with Steam running** (i01 to i03). The app starts Steam again when a ticket
fails, with a second `init`. In the Own module, with its callback handles and its client dropped
first and Steam then started anew, the next ticket came (234 bytes), twice; the overlay still opened
on Shift+Tab; the callbacks registered before the restart went with the first client and reported
nothing, and callbacks registered after it reported the opening and the closing. A second start made
over the first, without dropping the first, ended the app, in the one start that tried it: the
process was gone within 1.5 s and wrote no exit line. The same order under Node, with no window
(i05), ended the process in six starts of six: the second start returned, and the process was gone
within three seconds with no exit line. Three of the six read the overlay through Steam's raw calls
every 50 ms, as the probe does with the Own module, and three did not, so those reads are not the
cause. Read in the source of `steamworks` 0.13.1, dropping the last copy of a client shuts Steam's
API down, which in that order comes after the new start; that this is the cause was not isolated.
With the Patched binding a second `init` leaves the app running and the next ticket comes; the
overlay still opens (capture difference 62.99), and the callback registered on the first client
reports neither that opening nor the closing after it. After a third `init` and a registration on
the client it returns, the callback reports both again. The Published binding stays up through a
second and a third `init` as well, with a ticket after each. The Hardened build does as the Patched
one in every step. So with either native binding a start made again needs its callbacks registered
again; in these starts nothing reported that a callback had stopped.

**Starting Steam again after Steam has gone** (f01). A script under Node 24.22.3 on the Windows
host, with no window and no ticket call: it starts Steam through the binding, Steam is shut down,
and it calls the start again. The app's sign-in makes the same two calls in that order
(`desktop/electron/src/steam.ts`: a ticket call that fails drops the client and the next call starts
Steam again, and a start that throws is taken as no Steam). With the Published binding the second
`init` throws ("Cannot create IPC pipe to Steam client process"), and the process then **aborts** on
a Rust panic (`Option::unwrap()` on a `None` value) before two seconds have passed. Read in the
binding's source, its `init` drops its client before it starts Steam, and its 30-per-second timer,
which only a successful `init` replaces, runs the callbacks with no client; the pump called with no
client on Linux aborts the same way (above). The Patched build aborts the same way. The Hardened
build's process is alive two seconds later. The Own module's restart throws, its callback pump then
throws an ordinary JavaScript error (the script records the first), and the process is alive two
seconds later. One run each. Whether a ticket call fails or waits out its 20 s once Steam has gone
was not measured. In the Electron probe the case did not arise (i04, one start each with the
Published, the Hardened and the Own binding): 0.8 s after Steam was told to shut down, the page got
`pagehide` and the probe quit with exit code 0, before any second start could be made. The probe has
one window and quits when it closes; what closed it was not recorded. The app is wired otherwise: it
opens the launcher when a game window closes, and holds its quit while a hosted world stops. The
app with the Hardened build runs on through an orderly shutdown of Steam and Steam's next sign-in
("The overlay opening in the app"); the build run there names no account service and so made no
second start. Steam ended by force was not measured.

**What the page gets** is what the earlier record says, with two additions. Shift+Tab reaches the
page as `keydown` for Shift and a `keypress` for Tab with no `keydown`: Steam takes the Tab key and
the window still gets its `WM_CHAR`. With the focus in a text field, that writes a tab character
into the field (seen with Profile's Name field focused, in three starts). And a right arrow from
`SendInput` reads `code: "Numpad6"` in the page, where a physical arrow key reads `ArrowRight`:
the probe sends the virtual key without the extended-key flag.

**Not measured.** Linux, the Steam Deck and macOS, for every candidate: no binding ran
beside a Steam client outside Windows. A start from the Steam library, and a packaged build. The
app with two windows, the launcher beside a game: which window the overlay draws over and which
gets the messages. An overlay opened by a notification, by a pad's guide button, or while the
window is minimised or behind another. Steam closing while the overlay is open. Whether the
callback still arrives when the app's main process is busy for longer than a frame. Whether the
messages survive another Steam client version: they are nothing Valve documents. A physical
keyboard or mouse. Each row of the table is one start per binding, with three openings and three
closings in it.

### The overlay opening in the app

Measured on 2026-12-27 on the same Windows host, under the same Steam client (`steam.exe`
11.36.18.21), signed in, with app id 480 in `steam_appid.txt` and every start made outside Steam.
What ran is the Electron app itself, built at `2017b9aa` with `just desktop-build open_join` and
laid out as `scripts/shell-compare/package-electron.mjs` lays it out. Two of its files are not that
build's: the binding's native module is the Hardened build of the section above, made on that host
from the project's patch (the file CI builds for Windows from the same patch was not the one run),
and the host program is `spacetimedb-standalone.exe` 2.16.1 from that release's Windows archive.
The app made a new world and hosted it there. Every key was a key event of Windows (`SendInput`),
sent only while the window in front was the app's, the arrows with the extended-key flag, so the
page reads `code: "ArrowRight"`. The character's tile was read from the world's own host every
40 ms. Each page kept its own log of key events and, per animation frame, of each change of
`overlayOpen()` and of `document.hasFocus()`. The method is in section 7 ("The overlay in the
app").

**One start in which the overlay is opened, closed and opened again** (a04). The row the character
starts on is eight tiles long, x 1 to 8: it was walked to both ends first. Walking, the tile
changes about every 200 ms (186 to 231 ms over fifteen steps).

| Step | What was read |
| --- | --- |
| The right arrow goes down at tile 1 | The character walks east |
| Shift+Tab, the arrow still down | The page got `keydown` for Shift and none for Tab. `overlayOpen()` answered `true` 91 ms after that Shift. The tile had changed to 2 94 ms before; it changed once more, to 3, 105 ms after, which is the step already under way by the walk's cadence, and then stayed at 3 with five free tiles ahead. The capture of the window differs from the one before by 62.96 (the overlay is drawn). The page kept the focus: `document.hasFocus()` `true`, 145 frames in a second |
| The arrow sent ten more times with no release between, as a held key repeats | None reached the page. Tile 3 |
| Shift+Tab | `overlayOpen()` answered `false` 93 ms after the first of its four events was sent, then the page got `keyup` for Tab and for Shift. The capture differs from the first by 0.24 |
| The arrow sent fifteen more times with no release | The page got fifteen `keydown` events with `repeat`. Tile 3 |
| The arrow let go and pressed again | The character walks: tile 4 |
| Back at tile 1, the right arrow down, Shift+Tab again | `overlayOpen()` answered `true` 131 ms after the Shift. The character stopped at tile 2 and stayed there through ten repeats with the overlay open (none reached the page), the closing Shift+Tab (`false` 106 ms after its first event) and fifteen repeats after it (all reached the page). Let go and pressed again, it walked to tile 3. Captures: 62.99 open, 0.24 closed |

The start before it (a03) made the same steps of this part and read the same: stopped at tile 3,
then at tile 2. Its script then stopped on a fault of its own, before any second window.
How many animation frames pass between `overlayOpen()` turning `true` and the release cannot be
read from outside the page; the unit tests and the hosted e2e show that. `GameOverlayRenderer64.dll`
was loaded in the app's main process and in two of its other processes, `steam_api64.dll` in the
main process alone.

**Two windows, each in front in turn** (a04, the same start). In one start of the app the launcher
stays beside a game only for a world opened to friends, which listens on the network; that was not
done on this host. A second start of the app, on a profile of its own, showed its launcher while
the first start's game stayed open. Both windows open at the same place and size, so the one in
front covers the other wholly. Each was brought to the front twice.

| In front | The launcher's page | The game's page |
| --- | --- | --- |
| The launcher | `document.hasFocus()` `true`, visible, 144 or 145 frames in a second | `document.hasFocus()` `false`, `visibilityState` `hidden`, no frame in a second |
| The game | `document.hasFocus()` `false`, `hidden`, no frame in a second | `document.hasFocus()` `true`, visible, 144 or 145 frames in a second |

The page that lost the front got `blur` and found `document.hasFocus()` false on its next frame,
within 6 ms. So on Windows the answer is the window's own, and a covered window runs no frames.
With the launcher in front, Shift+Tab made `overlayOpen()` answer `true` in the launcher's page
and, asked through the debugging port, in the covered game's page of the other start; the next
Shift+Tab made both answer `false`. With the game in front it was the same. Both starts are app
480 to Steam, which reported to both.

**No pad was connected.** `navigator.getGamepads()` listed three controllers in every page, none
with the `standard` mapping: two flight sticks and rudder pedals, by the names a start made to
list them gave (p02). Whether the first
`navigator.getGamepads()` after a covered window is shown again holds a pad's state of that moment
was therefore not read.

**Steam shut down with a game open, and started again** (g02; one start). Steam was asked to shut
down (`steam.exe -shutdown`) with the game's window in front. The game's page was gone within a
second of the script that asks being started: its debugging socket closed, and the browser had
reported no crash of it. By the next reading, 0.6 s on, the app showed its launcher where the game's
window had been and the world's host had stopped, as after any closing of a game window. Steam was
gone 12 s after it was asked. The app's main process ran on throughout: its debugging port answered
at every reading. What closes the window was not learned; the one-window probe of the section above
quit at the same point because its only window closed.

- _With Steam gone._ The launcher listed the world, and opened it again. The right arrow walked.
  Shift+Tab drew nothing, `overlayOpen()` stayed `false`, and the character walked on to the end
  of the row. The page got `keydown` for Shift and `keyup` for Tab and Shift, still no `keydown`
  for Tab.
- _After the next sign-in._ Steam was started again and signed in within 5 s. Fifteen seconds later
  the app was as it had been, the game open. Shift+Tab read exactly as with Steam gone, and the
  capture shows the game alone. This build names no account service, so nothing in it starts Steam
  a second time (`desktop/electron/src/steam.ts`): the overlay comes back with the next start of
  the app.

**Set aside.** a01 and a02, in which the script sent the arrows without the extended-key flag and
the character did not walk (a01 also installed its page log too early); g01, in which the script
went on asking the closed game's page. None reached the overlay.

**Not measured.** One start of the app with its launcher beside its game: which of the two windows
the overlay draws over. A pad of any kind. A physical keyboard or mouse: every key was
synthesized, and a held key's repeats were sent 30 a second. Steam shutting down while the overlay
is open. A build that names an account service, which starts Steam again at the next sign-in. The
native module as CI builds it. The overlay in a start from the Steam library in desktop mode (in
Big Picture mode it opened and was reported: "Big Picture mode from the library", below). The
Tauri app. Linux, the Steam Deck and macOS.

### Steam's floating keyboard over the game's page

Measured in the same session with the same probe. The page is the client's own: Escape opens the
menu, Profile is opened from it, and its Name field (`#rename-input`) holds the focus, at 26, 133
and 177 by 21 CSS pixels in a window of 1280 by 720. The shell then asks Steam for the floating
keyboard (`ShowFloatingGamepadTextInput`) with that rectangle. No pad was held, and the page's
`navigator.getGamepads()` listed no gamepad; nothing but `SendInput` and synthesized touches
reached the keyboard. "The Published binding's code" below is the Patched build, whose keyboard
code is the Published binding's unchanged; the npm binary itself was run with Steam in desktop mode
only (k02). Three rows are from another run, in which the operator typed on the keyboard with a
pad (op-pad and op-decline; "The operator's pad run", below the table): that run had no field in
focus.

| Question | Answer | Starts |
| --- | --- | --- |
| Does it draw with Steam in desktop mode, in a start outside Steam | **No.** Steam declines. The Own module's call answers `false` in each of the four keyboard modes, and again in the single-line mode after the overlay has been opened and closed once, raw and through the crate's wrapper; nothing is drawn (capture difference 0). The Published binding's promise, asked in the single-line mode before and after an overlay, settles `false` after 0 to 1 ms. `ShowGamepadTextInput`, the full-screen dialog, answers `null` after 1 ms and draws nothing either | k01 (Own), k02 (Published) |
| Does it draw with Steam in Big Picture mode, in a start outside Steam, without a pad | **Yes.** The call answers `true` and the keyboard is drawn over the page (capture difference 20.72): the window's full width and about 517 physical pixels high, at the bottom of the window. Its keys carry pad glyphs. `IsSteamInBigPictureMode()` answers `false` in this start, so that call does not tell the app whether the keyboard will come; no other call was tried for it | k03, k05 (Own), k06 (Patched) |
| Does it take the focus | No. `document.activeElement` stays the field, `document.hasFocus()` and the window's `isFocused()` stay true, and the window in front stays the app's | k03, k05 |
| Does a key of the keyboard pressed with the mouse or a touch type into the field | **No, and the press goes to the page instead.** A mouse click and a long press on a key give the page `pointerdown`, `mousedown` and `click` on its own element under that key, and the field loses the focus. A synthesized touch gives `pointerdown`, `pointerup` and `click` with `pointerType: "touch"` on that element, and the field keeps the focus. Nothing is typed either way, and the keyboard stays up, also after a click beside it | k04 (mouse), p02 (touch) |
| What a key from `SendInput` does while it is shown | A letter and Backspace reach the page as they do without the keyboard: `keydown` (`key: "x"`, `code: "KeyX"`), `beforeinput` and `input` (`insertText`), `keyup`; Backspace gives `deleteContentBackward`. Shift+Tab gives the page `keydown` for Shift and `keyup` for Tab and Shift; no overlay panel is drawn (no pixel of the capture changes) and no callback arrives | k05 |
| The events for a letter, an accented letter, Backspace and Enter typed on the keyboard with a pad, their `code`, and whether Enter closes it | **Trusted key events, and Enter closes it.** A letter, five times of five: `keydown`, `keypress` and `keyup` (`key: "q"`, `code: "KeyQ"`, `keyCode` 81 at the `keydown` and the `keyup`, 113 at the `keypress`), all within 2 ms. An accented letter: `keydown` and `keypress` with `key: "é"` and an empty `code`, `keyCode` 231 at the `keydown` and 233 at the `keypress`, and no `keyup`. Backspace: `keydown` and `keyup` with the `key` and `code` of a keyboard's, and no `keypress`. Enter, pressed once: `keydown`, `keypress` and `keyup` with the `key` and `code` of a keyboard's; the dismissal callback came 20 ms after that `keyup`, the overlay's `active: false` 34 ms later, and the capture is the page's again (difference 1.07). **Into a field: not in this run; the built app has it ("The operator's sitting with the built app", below).** Every event's target was the canvas, so there is no `beforeinput` and no `input` to report | op-pad (Own) |
| What a closing by the player reports | The overlay's `active: false` and the dismissal callback in the same millisecond, 3.2 s after the operator was asked to close the keyboard with the pad. No key event reached the page, and the capture is the page's again (difference 1.39). Seen once, with the Own module: what the Published binding's promise does then was not measured | op-pad (Own) |
| When does the promise of the Published binding's code settle, and does it always | It had not settled 10.2 s after the call, when Steam was told to leave Big Picture mode, and settled `true` 0.9 s after that: the one closing seen with that code. An Escape key from `SendInput` does not close the keyboard (capture difference 20.83 afterwards). Asked to minimise through Electron's `minimize()` while the keyboard was up, the window did not minimise (no `minimize` event, `isMinimized()` false), so what minimising does was not measured. **Whether it always settles is not established**: a second call rejects the first (next row), and what the promise does at a closing by the player was not measured | k06 |
| A second call while it is shown | The Own module's raw call answers `true` again, one keyboard stays, and no second callback comes. With the Published binding's code the first call's promise **rejects** with `Error: Panic in async function` as the second call is made; the app keeps running, and the second promise settles as above | k05, k06 |
| Can the app close it | The Published binding has no call for it. `DismissFloatingGamepadTextInput`, called raw from the Own module, answers `true` and the capture is the page's again (difference 0). `GameOverlayActivated { active: false }` followed each of 330 such calls, 3 to 66 ms later, and `FloatingGamepadTextInputDismissed` followed 328 of them, within 50 ms; the two without it are the crate's fault below. With no keyboard shown the call answers `false` | k05, k01, r01 to r06 |
| What a dismissal does after a declined call | **Not established.** With the Published binding a declined call, an overlay opened and closed, a second declined call and a key press left the app running. Read in the binding's source, its `tx.send(true).unwrap()` is reached only by a keyboard that Steam itself opens after a declined call, since a new call from the app replaces the stale callback. The operator's run of it shows no such keyboard: the call settled `false` after 1 ms, Steam was put into Big Picture mode, and in the 45 s in which the operator was asked to show a keyboard with the pad's Guide button and close it, the binding's overlay callback reported nothing. The page got three `keyup` events with `key: "Unidentified"` and `keyCode` 7, the app answered afterwards, and the capture taken then shows no keyboard | k02, op-decline (Patched) |
| Does the overlay's signal fire for it | **Yes.** `GameOverlayActivated { active: true }` arrived 4 to 79 ms after each of the 335 calls that showed a keyboard (334 through the Own module, one through the Patched build), and `active: false` after each dismissal; the window gets the message pair at both, but for the closing in k06 above. The overlay's state therefore reads open for as long as the keyboard is up, while the page still gets keys and presses | Every start that showed it |
| Which pixels the rectangle means | **Vertically, physical pixels of the window's drawn area from its top edge, with Windows at 100%**: the same unscaled numbers gave the same rows at Chromium device scale factors 1 and 1.5 (below), so the page's CSS pixels are to be multiplied by its `devicePixelRatio`. **Not measured:** Windows' own display scaling at 150%, a display setting of the operator's, under which Steam may apply the display's scale itself; and the horizontal axis, whose unit and origin nothing here shows, because `x` and the width changed nothing | r05, r06 |

**The operator's pad run** (2026-12-27, monster-realm#1131; `op-20261227T1657-pad` with the Own
module and `op-20261227T1657-decline` with the Patched build, in `C:\dev\mr-sws1\out` on the
host; both started outside Steam by `tools\operator-pad.ps1`, which puts Steam into Big Picture
mode, for the second run after its declined call). **It shows that the keyboard types into the
page. It does not show that it types into a field.** The probe had no world to join (the page
logged `connect: WebSocket error` throughout), so the keys the script sends to open Profile
opened nothing: `document.activeElement` was the canvas, `#rename-input` had no rectangle, and
the keyboard was asked for with 0, 0, 0 and 0. Steam showed it all the same: the call answered
`true`, `GameOverlayActivated { active: true }` came 27 ms after it and 22 ms after the second
call, and the capture, which differs from the page's by 50.53, has the keyboard over the lower
rows of the window with pad glyphs on its keys. While the operator typed the page got no pointer
event, every key event had the canvas as its target, and the field's value read `""` at each of
five readings. That empty value is no failure of the keyboard: nothing had the focus to take the
text. Whether a focused field gets the text, with `beforeinput` and `input`, needs a start that
has joined a world and puts the focus on the field before it asks for the keyboard: the operator's
sitting with the built app, below, is one.

**Where the keyboard goes.** It has two places, the bottom of the window and the top, and it keeps
the place it last had in that start. Its drawn body is 517 to 519 rows of physical pixels at both
window sizes tried: rows 0 to 518 at the top, and rows 203 to 719 of 720 and 566 to 1082 of 1083 at
the bottom. It changes place only when the field's rectangle is covered where the keyboard is and
clear of it at the other place. A field at `x` 900 and 300 wide gave the same edge as one at `x` 26
and 177 wide (174 and 175, in two searches that did not reset the keyboard first). Each row below
is a search in which every trial first puts the keyboard at a known place with a one-pixel field at
the far edge, and the place is read from a capture.

| Device scale factor, window | Keyboard starts at | Field height sent | It stays for a field top of | It moves for a field top of |
| --- | --- | --- | --- | --- |
| 1, 1280 by 720 | Bottom | 20 | 525 and less | 526 and more |
| 1, 1280 by 720 | Top | 20 | 175 and more | 174 and less |
| 1.5, 1919 by 1083 | Bottom | 30 | 527 and less | 528 and more |
| 1.5, 1919 by 1083 | Bottom | 20 | 537 and less | 538 and more |
| 1.5, 1919 by 1083 | Top | 30 | 526 and more | 525 and less |

One rule fits all five rows, and every trial of the four earlier searches as well (a field of
height 0 read as its one row): Steam takes the
first 526 rows of the window as the top keyboard's and the last 526 as the bottom keyboard's, a
field is covered when one of its rows is among them, and the keyboard moves when the field is
covered where it is and not at the other place. The numbers sent are the ones in the table,
unscaled, and the 526 rows are the same at both scale factors, where the page's `devicePixelRatio`
read 1 and 1.5. A field with rows in both zones does not move the keyboard, and lies under its
drawn body unless it is wholly within the few rows between the body and the zone's edge. In a
window 720 pixels high that is a field with any row from 194 to 525. By the rule, every window up
to 1,051 physical pixels high has such a band; only the two heights were tried. Profile's Name
field, at rows 133 to 154, is clear of the keyboard at the bottom.

**A fault in the crate the Own module is built on.** In `steamworks` 0.13.1 a callback is removed
when its handle is dropped, and the crate's own `show_floating_gamepad_text_input` drops the handle
as it returns. Called through that wrapper once (k05), the keyboard showed and its dismissal closure
never ran; and the dismissal callback the module had registered itself reported neither that
dismissal nor the next keyboard's, the last two of the start. The cause is read from the crate's
source and was not isolated by a second start. In every other dismissal, 328 over
the starts, the module's raw call with handles it keeps was followed by the callback. The revision
the Published binding pins has no such removal (read in its source).

**Not measured with the probe.** Text typed with a pad into a field that has the focus (the built
app's sitting, below, has it); a keyboard closed after a declined call; and what the Published
binding's promise does when the player closes the keyboard. A pad synthesized with Windows' input
injection showed in none of the four XInput slots while it was created, pressed and released, the
page's `navigator.getGamepads()` did not list it, and no pixel of the keyboard's picture changed.
The script the operator ran is `C:\dev\mr-sws1\tools\operator-pad.ps1`. Also not measured: Windows'
display scaling at 150%; the horizontal axis of the rectangle; the keyboard with two windows of the
app open; the keyboard with the app minimised; a physical keyboard or mouse; Linux, the Steam Deck
and macOS. The release notes in Valve's SDK 1.65 (`Readme.txt`, read on 2026-12-26) say of the
floating keyboard "Currently this is only implemented in the Steam Deck UI", which fits what was
seen; a library start in desktop mode does not differ ("Three routes in desktop mode", below).

**The built app's own request** (2026-12-27; start `r01` of `C:\dev\mr-sws7\tools\run7.mjs`
on the host, section 7, "The keyboard in the app"). The Electron app built at `dc053647`, with
the Hardened build of the binding, was started outside Steam as app 480 with Steam signed in and
in desktop mode. No pad was held and the page listed none. It made a new world and joined it.
With Profile's Name field holding the focus (`#rename-input`, rows 133 to 154 of a drawn area of
720 rows, `devicePixelRatio` 1), and then with a monster's nickname field holding it
(`#monsters-nickname-input`, rows 94 to 115), the script asked the page's bridge for the keyboard
over the field's rectangle; no pad press made the request. `showKeyboard` answered `unavailable`
both times, nothing was drawn, `overlayOpen()` stayed `false`, and the field kept the focus and
its text. That is the handler's answer to a call Steam declines, as Steam does in desktop mode
(k01, k02). In a window of 720 rows both fields lie in the top zone and outside the bottom one.

**The operator's sitting with the built app** (2026-12-27, monster-realm#1151; start
`op-20261227T2214` of the same script, the app built at `dc053647`, started outside Steam with Steam
in Big Picture mode, a pad in the operator's hand). **Steam's keyboard types into a focused field of
the built app, and Enter closes it.** The page listed no pad, as in the pad probe's start outside
Steam, so the script made both requests through the bridge. That the keys were pressed with the pad
is the operator's account; the log shows the key events alone.

| | Profile's Name | A monster's nickname |
| --- | --- | --- |
| The field's rows, of 720 | 133 to 154 | 94 to 115 |
| The keyboard's rows, from two captures | 194 to 718: clear of the field | 194 to 718: clear of the field |
| What was typed | q, w, e, one more key that added a character, Enter | q, w, e, Backspace, Enter |
| What the page got | For each letter trusted `keydown`, `keypress`, `beforeinput` and `input` (`insertText`) and `keyup`, all with the field as target | The same, and for Backspace `keydown`, `beforeinput` and `input` (`deleteContentBackward`) and `keyup` |
| After Enter | The overlay was reported closed 39 ms after its `keydown` | The same, 22 ms after |
| The request's answer | `closed` | `closed` |
| What was saved | The name, by the capture taken after it: "qwe" | "qw", read from the world's server |

Backspace was not pressed on Name. The field held four characters before Enter and the capture shows
three; which key the fourth was is not logged. The script printed "not read" for the keyboard's
rows, because its colour threshold (30) missed dark keys over a dark page; the rows above are the
same two captures compared with a threshold of 6.

**Three routes in desktop mode** (2026-12-28; starts `r01-desktop` and `r02-desktop` of
`C:\dev\mr-sws11`, section 7, "The keyboard in the app"). The app built at `3b7e0f91` was started
from the operator's Steam library, as app 480, with Steam in desktop mode; its parent process was
`steam.exe`, and in the second start, where it was read, Steam's overlay library was loaded in the
app's process. Nobody was at the machine and the page listed no pad. Profile's Name field held the
focus and each route was asked once in each start, by the script. **None shows a keyboard, so the
app has no route of Steam's in desktop mode, and the page's own keyboard is the one a pad gets
there.** The window in front is Windows' `GetForegroundWindow`, read every 40 ms.

| Route | What Steam answered | What was drawn | The window in front |
| --- | --- | --- | --- |
| `showFloatingGamepadTextInput`, asked through the bridge | `false` after 1 ms, so the bridge answered `unavailable` | Nothing (capture difference 0) | The game's throughout |
| `showGamepadTextInput`, which the project's build of the binding exposes beside it | `null` after 1 ms: no dialog and no text | Nothing (capture difference 0) | The game's throughout |
| The address `steam://open/keyboard`, with the field's place on the screen, then the game's window shown, moved to the top and given the focus | No answer: Windows took the address | Nothing (capture difference 0.11, no new visible window of Steam's, of any size, 4 s after) | **A window of Steam's took it** 87 and 62 ms after the address was handed over. When the app asked for it back 4 s later the game's window had it in the second start and did not in the first, where Electron's `isFocused()` said `true` all the same |

The third route takes the game's keys away and draws nothing for it, so it is not one the app may
use. Before the app has started Steam's API the address does draw a keyboard, in a window of Steam's
that takes the foreground, and the keys clicked on it did not reach the page (2026-12-27, in a probe
whose files were not kept). With a pad in a hand and in the page's list the three routes answered the
same ("The operator's second sitting", below).

**Big Picture mode from the library** (the same day and app; starts `r01-bigpicture` and
`r02-bigpicture`, and beside them `r01-bigpicture-outside` and `r02-bigpicture-outside`; no pad).
The app's window filled the screen, 3440 by 1440. The script asked through the bridge with Name
(rows 281 to 302) in focus.

| | Started outside Steam | Started from the library |
| --- | --- | --- |
| Starts | 2 | 2, and a first try of the script |
| Steam's keyboard | Drawn, rows 915 to 1439: clear of the field. The overlay was reported open 75 and 16 ms after the call | **Not drawn**, for the 8 s watched (2.5 s in the first try): capture difference 0, and no overlay was reported |
| The call | Accepted, unsettled | Accepted, unsettled: Steam does not say that it draws nothing |
| Steam's overlay by Shift+Tab | Not tried | Drawn, and reported open and then closed, in the two starts it was tried in; its closing ended the request |

What tells the two starts apart in the app is the overlay's report, so a request Steam accepts is
given 1 second for it (`KEYBOARD_DRAWN_WAIT_MS` in `desktop/electron/src/steamKeyboard.ts`): with no
overlay reported open by then, the page's own keyboard opens. The app of these starts has no such
wait and held the request for up to 120 s: in `r01-bigpicture` and in the first try the game's
window was closed, and the launcher's request was answered `busy` with nothing drawn. In
`r01-bigpicture` the first call's promise was still unsettled after the overlay had closed, and
rejected with "Panic in async function" as the second call was made. What makes the difference
between the two starts is not established. The library entry is a non-Steam shortcut whose program
starts Steam's API as app 480, which the game's own entry will not be. A pad in the page's list
makes no difference ("The operator's second sitting", below).

**The window that asked goes while Steam's keyboard is up** (`r01-bigpicture-outside`,
`r02-bigpicture-outside`). The game's window was closed 2.7 s after the keyboard was asked for. The
launcher came back 0.4 s later. **The keyboard was still drawn, over the launcher's window**, in the
capture about 3 s after the closing, and Steam reported no closing in 15 s. The launcher read
`overlayOpen()` as true, and its own request was answered `busy`: that is what the handler answers
while Steam's keyboard may be drawn, and here it was. The keyboard types into the launcher's field,
and its Enter closes it ("The operator's second sitting", next).

**The operator's second sitting with the built app** (2026-12-30, monster-realm#1164; the app built at
`3b7e0f91`, app 480, one pad model; three starts, their files `op-20261230T164647*` in
`C:\dev\mr-sws11\out`, section 7, "The keyboard in the app").

| | Desktop mode, from the library | Big Picture mode, from the library | Big Picture mode, started outside Steam |
| --- | --- | --- | --- |
| The page's pads | A standard pad | A standard pad | None |
| Who asked | A on the pad, on a new world's name in the launcher and on Name in the game | A on the pad, on Name | The script, on Name |
| What Steam answered | `false` within 1 ms, both times | Nothing: the call was accepted and still unsettled 9 s later, as the window closed | Accepted; `true` 34 ms before the overlay was reported closed |
| What was drawn | The page's own keyboard, within 25 ms of each call | **Nothing** (capture difference 0.1), and no overlay was reported | Steam's keyboard, rows 915 to 1439: clear of the field, at rows 281 to 302 |
| What was typed | In the launcher q, w, e, Delete and Done, which made a world; in the game B closed the keyboard | Nothing | q, w, e, Backspace, Enter: trusted key events with the field as target, and the server holds "qw" |

- **Big Picture mode from the library does the same with a pad in the page's list.** This is the start
  the 1 second above is for; the app of the sitting has no such wait.
- **The other two routes in desktop mode**, asked by the script: `showGamepadTextInput` answered `null`
  after 2 ms, and neither it nor the address drew anything. The address gave the foreground to a window
  of Steam's, and the game did not get it back.
- **How soon a drawn keyboard is reported.** The overlay was reported open 44 and 65 ms after the two
  calls that drew one. With the two of 2026-12-28 that is 16, 44, 65 and 75 ms, on one machine.
- **A game window closed under Steam's keyboard** left it up over the launcher, as before. It typed
  into the launcher's field for a new world's name, and its Enter made the world. Steam then answered
  the closed window's request `true`, 42 s after the call, and reported the overlay closed 33 ms later.

**Not measured over the built app:**

- A pad's A that makes Steam draw its keyboard: in the starts whose page listed a pad Steam drew none.
- A start from the game's own library entry.

### The overlay's state: five designs scored

Scored on 2026-12-26 from the two records above, by a judge that wrote none of the five. The rule's
weights were fixed before any scoring. The wording of three criteria and the third tie-break were
changed once, after a first scoring made from an earlier draft of the records, which put C first;
every score here is under the final wording. The names in brackets are the builds the records ran.

| Design | What tells the app | Native code of the project's | What was run |
| --- | --- | --- | --- |
| A | The window messages, read through `hookWindowMessage`, with the Published binding for everything else | None | The messages were recorded; no reader of them was written |
| B | `GameOverlayActivated` from a build of `steamworks.js` with that callback added [Patched] | A patch of four lines | The overlay, the keyboard, a second start |
| C | The same callback from a native module of the project's own over the `steamworks` crate the Tauri app pins, in place of `steamworks.js` [Own] | The whole module, and the sign-in's ticket path written again for it | The overlay, the keyboard, a second start; the probe's module reports a ticket's length only |
| D | B, with the patch grown to call the keyboard's dismissal, to report a dismissal without a panic and to refuse a second call | A larger patch | Nothing: it is not written |
| E | B, with two more edits: the callback pump does nothing while there is no client, and the keyboard's dismissal closure ignores a receiver that has gone [Hardened] | A patch of eight added lines | The overlay and a second start; its keyboard edit was never exercised |

The rule: each criterion is scored 0 to 5 and the total is the sum of weight times score, out of
105. A design that scores 0 or 1 on the first or the second criterion cannot be chosen. A tie goes
to the higher score on the first criterion, then the second, then the fifth.

| Criterion | Weight |
| --- | --- |
| Truth: over a session it tells the main process whether the overlay is open, for every way the overlay was seen to open and close | 5 |
| Safety of the main process, which also hosts the player's world, across the calls the Steamworks work makes | 4 |
| Cost to build and to keep: what CI builds for Windows and Linux, who updates it, how much code is the project's, where the shipped binary comes from | 4 |
| Reach: what it leaves possible on Linux, the Steam Deck and macOS, where nothing was measured | 3 |
| Rests on what Valve documents | 3 |
| Can be exercised in the hosted end-to-end run and in unit tests | 2 |

With the floating keyboard among the calls:

| Design | Truth | Safety | Cost | Reach | Documented | Testable | Total |
| --- | --- | --- | --- | --- | --- | --- | --- |
| A | 2 | 2 | 4 | 1 | 0 | 2 | 41 |
| B | 5 | 2 | 3 | 3 | 5 | 4 | 77 |
| C | 5 | 4 | 2 | 3 | 5 | 4 | 81 |
| D | 5 | 3 | 2 | 3 | 5 | 4 | 77 |
| E | 5 | 4 | 3 | 3 | 5 | 4 | 85 |

With the overlay's state as the only call, which is the case if the keyboard is dropped:

| Design | Truth | Safety | Cost | Reach | Documented | Testable | Total |
| --- | --- | --- | --- | --- | --- | --- | --- |
| A | 3 | 4 | 4 | 1 | 0 | 2 | 54 |
| B | 5 | 3 | 3 | 3 | 5 | 4 | 81 |
| C | 5 | 4 | 2 | 3 | 5 | 4 | 81 |
| D | 5 | 3 | 3 | 3 | 5 | 4 | 81 |
| E | 5 | 4 | 3 | 3 | 5 | 4 | 85 |

**E is first in both.** Its lead over C is four points, one step on one criterion of weight 4, so
the result is narrow. What the scores rest on:

- _Truth._ The callback reported every change seen, with three builds. The messages missed one
  closing and would have said open for 20 s; no reader of them was run, and they exist on Windows
  only.
- _Safety._ The Published and the Patched build abort the process when Steam is started again
  after Steam has gone (the Node script, one run each); the Hardened build and the Own module do
  not. The Own module's second
  start made over its first ended the app, and its keyboard calls are the project's own `unsafe`
  code. A second keyboard call still rejects the first in B and E, and neither can close a keyboard.
- _Cost._ B and E are a few lines carried on a binding whose newest release is 0.4.0, built for two
  systems, with a second Steamworks version beside the Tauri app's. C is the same two builds with
  all of the native code the project's, and the sign-in's ticket path (the ticket's bytes, its
  `cancel()`, its time limit) written again.
- _Reach, documented, testable._ B to E are level: the Patched and the Own build were built and
  loaded on Linux, none ran beside Steam there, each uses Steam's own callback, and the Steam
  stand-in of the desktop end-to-end run can fire that callback for each.

The same rule applied to A to D alone, by another judge and before the Hardened build existed, put
C first with the keyboard (81 to B's 77) and B first without it (85 to C's 81). A third judge,
scoring A to D, proposed E itself and put it first (86 to C's 84 with the keyboard, 94 to B's 90
without it). A judge does not score a design it wrote: E was then built and run, and the five were
scored by a judge that wrote none of them, which gives the tables above.

Measured after the scoring, and so not weighed in it: the Hardened build made and loaded on Linux,
where the pump's fault shows in the Published and the Patched build and not in the Hardened one;
and i05, in which the Own module's second start over its first ended the process under Node too.

**What would change the order.**

- With the keyboard: whether Steam's keyboard closes, and reports it, when the player presses
  Enter or closes it with the pad. If the app had to close it, E would need a dismissal call,
  which is D's unwritten patch; E's cost would then fall level with C's at 81, and its safety
  would rest on code nobody has run against the Own module's 330 measured dismissals. The
  operator's pad run reads it once each way, with the Own module: Enter closed the keyboard and
  so did the player, and Steam reported both ("Steam's floating keyboard over the game's page").
  So the app does not have to close it, and the order stands on this point. One case is open: a
  keyboard whose window has closed stays drawn over the next one ("The window that asked goes while
  Steam's keyboard is up", in the same section). The player could close it there, with Enter.
- Without it: the Hardened build aborting in the Electron app after Steam has gone, where the Own
  module does not. Only the Node script made a second start after Steam had gone; the app with the
  Hardened build, which made none, ran on ("The overlay opening in the app").
- By the judge's own count, one more point for C on safety ties the two at 85 and the tie-break
  then goes to C; C's cost at 3 ties them as well, and the tie-break does not separate them.
- A finished module of the project's own that costs no more to keep than the patch; a callback that
  works beside Steam on Linux or the Steam Deck with one crate version and not the other; a
  release of `steamworks.js` with the callback and both fixes, which ends the need for a build of
  the project's own.

The choice and what it rules out: `docs/DECISIONS.md`, "The Steam overlay's state comes from
Steam's callback, through the project's own build of the binding".

### The pad in the launcher, and the window in front

Both pages read a pad through the browser's Gamepad API (`navigator.getGamepads`), once per
animation frame, through the client's `GamepadSource`. The game maps it with the player's saved pad
table. The launcher is another origin and cannot read that table, so it uses the default one
(`desktop/launcher/src/padKeys.ts`).

| On the pad, in the launcher | What happens |
| --- | --- |
| Up, Down (the D-pad or the left stick), as pressed | The page gets that arrow key at the focused control, so the world list and the address form move the focus as they do for the key. Where no page handles the arrow (the friends panel, the official server's button), the focus takes the step of the next row |
| Left, Right, as pressed | The focus goes to the previous or next control of the page that is shown and enabled, in document order, wrapping at the ends. This is how a world's Delete and Friends buttons are reached |
| A, as it is let go | The control A was pressed on is pressed once, if it still has the focus: a button, a checkbox or a radio is clicked, a list takes its next option (after the last, the first), an editable text field gets a keyboard (below) |
| A on a world's Delete button (the Electron app) | A frame of the page asks, with the focus on Cancel: it names the world and says when it was last played, that its saved game is removed from this computer and cannot be brought back, and its id. Right, then A on Delete, deletes that world; A on Cancel deletes nothing |
| B, as it is let go | Escape at the focused control, with what Escape does there: from the world list or the address form the launcher closes (unless the world list is waiting for the shell), which ends the app when no world is open; the friends panel, the official server's button and a page with the focus on nothing handle no Escape |
| B in a frame, as it is let go | The frame's first button: Cancel in the question, Close in a message. What is behind the frame stays as it was |

One press is one move: a held direction does not repeat.

The Electron app also tells the player in a frame of this page (`desktop/launcher/src/frames.ts`) that
a world closed under them, that the world named at the start did not open, or that a world could not be
joined because its certificate is not the pinned one. The main process holds a message until the
player has closed it, so a launcher that opens in order to say it, or that is loaded again while it
shows it, says it; two messages are shown one after the other. A world opened from the page that does
not open is answered in the page's status line. While a frame is open, nothing behind it takes a key, a
click or a pad press, and it does not scroll; closing the frame gives the focus back to the control it
came from, or to the page's first where that one is gone. A key held down or a button held since before
a frame opened or closed does nothing until it is pressed again. The Tauri app hosts no world and shows
neither frame.

Two boxes of the operating system's stay, and a pad answers neither: the one that says why the app
could not start, when there is no page to say it in, and the save box of the game page.

In the launcher and in the game a pad types in any text field, so a first world needs no keyboard. A
on the field asks Steam for its keyboard, and where Steam declines or is absent the page opens its
own (`client/src/ui/padKeyboard.ts`), in a browser and in the Tauri app too. Steam can also accept
and draw nothing ("Big Picture mode from the library", above): the page's own keyboard then opens 1
second after the request. From then on it opens at once, until Steam's overlay has been open. Each
page asks for its own fields, and the app holds one request at a time for both. Once Steam's
keyboard has gone the launcher acts on nothing for 30 reads, so that the B that closed it is not the
launcher's Escape. The page's own keyboard:

| On the pad, on the page's own keyboard | What happens |
| --- | --- |
| The D-pad or the left stick | The cursor moves one key, wrapping at the ends; a held direction does not repeat |
| A | The key under the cursor. Shift holds for one character. Symbols swaps the letters for the symbols, and Letters swaps them back |
| X, Y, LB, RB | Deletes the character before the caret, types a space, moves the caret left or right |
| Start | Done: the keyboard closes and the field is committed, as Enter does. Enter commits nothing in the password field of the launcher's friends panel: its button sends it |
| B | The keyboard closes and the text stays |

These are the default buttons, which the launcher always has; in the game the keyboard follows the
player's pad table and shows its glyphs. The mouse and touch press its keys, and a real keyboard goes
on typing in the field. It is drawn along the bottom of the window, or along the top when the field is
under it.

**Only the window in front acts on the pad.** The launcher can stand beside the game's window as a
hosted world's friends window, and the Gamepad API gives every page the same pad. In the desktop
shell each window therefore asks `document.hasFocus()` before it reads the pad
(`client/src/input/padGate.ts`). A window without the focus acts on no press. The game lets go of
every held input, keys included, on the first frame that finds the focus gone, and sends the
server the release it owes. A button down when the focus comes back acts only once released and
pressed again: each frame without the focus reads the pad and lets it go, and so does the window's
`focus` event, because a covered or minimised window runs no frames. The launcher also lets go on
each of its page's first 30 reads (half a second at 60 frames a second, 0.21 s on a display at 144
Hz), so a button held while the game's window is closed is not a press in the launcher that
follows, provided the page is shown the pad within those reads. On the Windows host, started from
the Steam library with Steam Input on, a page opened under a held button listed the pad at its
first read, three times of three ("What a pad looks like to the page under Steam", below). A
browser tab is not changed: it reads the pad whether or not it has the focus.

A and B act on their release in the launcher, so the A that opens a world is up before the game's
page exists. The game's page has no rule for a pad it first sees with a button down: a direction
held while A is let go on a world is a press there once the page sees the pad. A pad that goes
away with a button down has let go of it, in either page: in the launcher its A presses the
focused control and its B is Escape. Two pads that report one press are two presses, as in the
game: the D-pad then moves the focus two controls.

**What was run.** On 2026-12-26, on Linux (WSL2) under Xvfb, with a mocked `navigator.getGamepads`
and no physical pad:

- The Electron journey `desktop/e2e/pad.spec.ts`: with two worlds listed and no key or mouse press,
  Down moves the focus to the second world; nothing opens while A is down; on its release that
  world's game window opens, with no menu or screen over the world; Start opens the main menu.
- The frames of the launcher's page, on 2027-01-02, on the same kind of host and with the same mocked
  pad: two journeys of `desktop/e2e/pad.spec.ts` delete one of two worlds after an A on Cancel and a
  B, and read and close why a world named at the start did not open. `desktop/e2e/worlds.spec.ts`
  clicks, scrolls and presses Tab behind the question with Playwright's mouse and keyboard, and ends
  the host of a world that is open to friends. Big Picture mode itself, a Steam Deck, Windows and
  macOS were not run.
- A probe of the built Electron app under Playwright: `document.hasFocus()` answers `true` in the
  game's page while the main process reports another window of the app focused
  (`BrowserWindow.isFocused()` false for the game). Playwright emulates the focus in every page. No
  hosted end-to-end run can therefore show a window without the focus, and the rule above is
  proved by unit tests alone (`client/src/input/padGate.test.ts`,
  `client/src/shell/input.test.ts`, `client/src/main.input.test.ts`,
  `desktop/launcher/src/padKeys.test.ts`).
- A read in the Tauri app through its WebDriver (WebKitGTK): `document.hasFocus()` answers `true`
  in the launcher's page and in the game's, `navigator.getGamepads` is a function in both, and
  each runs about 60 animation frames a second. Whether the driver makes that answer was not
  separated, and no pad was read there.
- The same probe of the Electron app, after a mouse click on a button: the control the pad next
  moves the focus to matches `:focus-visible`, through the generic step and through a page's own
  arrow handling. The click was Playwright's, not a physical mouse's.

**Not measured here.** These runs had no physical pad, no Steam and no Windows. A pad on the
Windows host under Steam is read in a probe, not in the app: "What a pad looks like to the page
under Steam", below, has which pads a page lists, when a new page first lists one, and the
launcher's 30 reads against a held button. Whether the first `navigator.getGamepads()` after
a covered window returns holds the pad's state of that moment or an older one. That a minimised
window of the app runs no animation frames: this is Chromium's documented behaviour, and only a
covered window was read ("The overlay opening in the app", which also has what
`document.hasFocus()` answers in the Electron app's windows on Windows; the pad probe's window,
below, was seen covered too). What it answers in the Tauri app's windows on Windows while the
launcher stands in front of the game, and in a Tauri window that nobody has clicked.

### What a pad looks like to the page under Steam

Measured on 2026-12-27 on the same Windows host by the operator, in one sitting with a hand on a
pad (monster-realm#1131; run `op-20261227T162938`, whose summary and three logs are in
`C:\dev\mr-sws2\out` on that host). The pad was an Amazon Luna pad, by the operator's word,
and the only game controller attached: Windows listed it as a raw game controller of vendor
0x1949 and product 0x041a, not wireless, with 14 buttons and 6 axes, and the operator read the
layout Steam names for the library entry as "Xbox Controller". Steam (`steam.exe` 11.36.18.21)
was running and signed in; the script asks for its ordinary window, not Big Picture mode. The
probe is the one of section 7 ("Pad probe"): it starts Steam's API as app 480 as the app does,
never calls the binding's `input` API, reads `navigator.getGamepads()` once per animation frame
(a _read_ below; 144 a second on every page) and runs the client's `GamepadSource` over each pad.
Each of the three starts walked the same steps, the probe's window asking for one at a time.

**Started from the Steam library with Steam Input on, the page listed one pad with the `standard`
mapping, and each press came once, from that pad, with no key or mouse event. In the two other
starts the page listed no pad.** That is this pad on this host: nothing here shows what another
pad does. In the two starts without a pad the record does not show that ten presses were made
(below the second table).

| Start | Pads `navigator.getGamepads()` lists (`id`, `mapping`) | Count | A new page lists the pad before its first press |
| --- | --- | --- | --- |
| Outside Steam, Steam running | None: no page of the start's five listed a pad, in 773 s and about 112,000 reads | 0 | No pad was listed at any read. That a press was made is not shown (below the second table) |
| Steam library, Steam Input on | `Xbox 360 Controller (XInput STANDARD GAMEPAD)`, `standard`, 17 buttons and 4 axes, at index 0 of the list's 8 places; the same on all five pages | 1 | No. The two pages opened with nothing held listed no pad through 708 and 577 reads of hands off (5.0 and 4.0 s). Each first listed it at the read that held its first press, with button 0 down (reads 907 and 721), one read after `gamepadconnected`. The three pages opened under a held button listed it at read 1 |
| Steam library, Steam Input off | None: no page of the start's five listed a pad, in 250 s and about 36,600 reads | 0 | No pad was listed at any read. That a press was made is not shown (below the second table) |

In the next table a press is one going-down of the control that went down most often in its
step, and its _gap_ is the time between that down event and the down event of another device
that reported the same press, before or after it: another pad, a key or the mouse. The gap is 0
when one device alone reports the press. The pad edges are the page's own reading of the pad's
buttons and axes, and then the edges the client's `GamepadSource` made of them with the default
pad table.

| Start | Ten presses of | Pad edges, by pad | Key events | Mouse events | Largest gap in one press |
| --- | --- | --- | --- | --- | --- |
| Outside Steam, Steam running | A | none: no pad was listed. The step ran its 90 s to the time limit | none | none, and the cursor did not move | none: no press reached the page |
| Outside Steam, Steam running | B | none: no pad was listed. The step ran its 90 s to the time limit | none | none, and the cursor did not move | none: no press reached the page |
| Outside Steam, Steam running | the D-pad | none: no pad was listed. The step ran its 90 s to the time limit | none | none, and the cursor did not move | none: no press reached the page |
| Outside Steam, Steam running | the left stick | none: no pad was listed. The step ran its 90 s to the time limit | none | none, and the cursor did not move | none: no press reached the page |
| Steam library, Steam Input on | A | pad 0: button 0 down 10 times, up 10 times; `GamepadSource`: A down 10, A up 10 | none | none | 0 ms: pad 0 alone reported each press. Presses of 76 to 694 ms |
| Steam library, Steam Input on | B | pad 0: button 1 down 10 times, up 10 times; `GamepadSource`: B down 10, B up 10 | none | none | 0 ms: pad 0 alone reported each press. Presses of 110 to 750 ms |
| Steam library, Steam Input on | the D-pad | pad 0: button 13 down 10 times, up 10 times; `GamepadSource`: Down down 10, Down up 10 | none | none | 0 ms: pad 0 alone reported each press. Presses of 112 to 958 ms |
| Steam library, Steam Input on | the left stick | pad 0: axis 1 past 0.5 and back 10 times; `GamepadSource`: Down down 10, Down up 10 | none | none | 0 ms: pad 0 alone reported each push. Pushes of 306 to 916 ms |
| Steam library, Steam Input off | A | none: no pad was listed. The operator skipped the step after 26 s | none but the F8 that skips a step | none | none: no press reached the page |
| Steam library, Steam Input off | B | none: no pad was listed. The operator skipped the step after 10 s | none but the F8 that skips a step | none | none: no press reached the page |
| Steam library, Steam Input off | the D-pad | none: no pad was listed. The operator skipped the step after 13 s | none but the F8 that skips a step | none | none: no press reached the page |
| Steam library, Steam Input off | the left stick | none: no pad was listed. The operator skipped the step after 13 s | none but the F8 that skips a step | none | none: no press reached the page |

**What "none" rests on in the two starts without a pad.** A press that the page does not get
leaves no line in a log, so neither log says whether the operator pressed. Outside Steam every
step that asks for the pad ran to its time limit: 30 s for the first press, 90 s for each step of
ten. In the library start with Steam Input off the first press ran its 30 s to the limit; the
operator then skipped eleven of the steps that ask for the pad, the four steps of ten among them,
after 3 to 26 s each, and let three more run to their limits. "None" in those eight rows is
therefore not ten presses that gave nothing. It rests on the page listing no pad in the whole
start, and on the operator's account of the sitting: "The controller was only recognized [when]
the game tool was started through steam with the controller enabled" (monster-realm#1131). The
listing alone cannot settle it, because with Steam Input on, too, a page opened with nothing held
listed no pad until a press reached it.

What Windows gave another process agrees with the listing and does not explain it. A script the
probe runs as a child process found a pad in none of XInput's four slots as each of those two
starts began and as it ended, and in one of the four as the start with Steam Input on began and
ended; the operator's script, seconds before the first start, had found one. At every one of
those checks `Windows.Gaming.Input` listed one gamepad and one raw game controller.

A page opened while a button is held, three times in each start: the first page replaces the one
before it, the second opens beside the first, and the third closes both.

| Start | Held | Read at which the new page first lists the pad | Read at which it first reads the button down |
| --- | --- | --- | --- |
| Outside Steam, Steam running | B | never: the page listed no pad in the step's 2,160 reads (15 s) | never |
| Outside Steam, Steam running | Down on the D-pad | never: the page listed no pad in the step's 2,160 reads (15 s) | never |
| Outside Steam, Steam running | A | never: the page listed no pad in the step's 2,160 reads (15 s) | never |
| Steam library, Steam Input on | B | 1, which is 59.9 ms into the page | 1 |
| Steam library, Steam Input on | Down on the D-pad | 1, which is 100.3 ms into the page | 1 |
| Steam library, Steam Input on | A | 1, which is 61.3 ms into the page | 1 |
| Steam library, Steam Input off | B | never: the page listed no pad in the 711 reads before the operator skipped the step | never |
| Steam library, Steam Input off | Down on the D-pad | never: the page listed no pad in the 928 reads before the operator skipped the step | never |
| Steam library, Steam Input off | A | never: the page listed no pad in the step's 2,159 reads (15 s) | never |

With Steam Input on each of the three pages got `gamepadconnected` before its first read, read
the held button down at read 1, and read its release at reads 446 to 495, once the page had
asked for it. The client's `GamepadSource` gave a down edge at read 1 on each: a button held as a
page opens is a press there at once, unless the page has a rule against it. In the other two
starts the page that was to see each hold saw none, and whether a button was held is not logged.

**The outcome row.** "One press gives one press": the browser's gamepad path is Steam Input's
route, and nothing more is built. The table that decides was fixed before the measurement. Its
rows: one press gives one press, and nothing more is built. The same control arrives from two
pads: a pad's press of a control that another pad pressed within a window is an echo. It emits
nothing, owes no release and is never itself echoed; `capture()` and `rebind()` follow the same
rule, and a control held longer than the window blocks no other pad. The window is the largest
measured gap, up to 200 ms; beyond that the next row applies. A press arrives as two different
controls, or as a pad press and a key: the duplicate is dropped by whatever tells the two
apart. The page sees no pad with Steam Input on: a read over the bridge replaces the page's.
The pad is missing only because app 480's own configuration is a native one: the check is
repeated on the game's own app id. By the table's rule the start from the Steam library with
Steam Input on decides, and the other two are recorded beside it. In that start the page listed
one pad and never two. The forty presses of the four steps above gave forty down and forty up
edges, each from pad 0, and so did the start's nine other presses and holds. No key event and
no mouse event came with any of them: the start's only key events are the Shift and Tab of the
chord that opened the overlay, and the cursor did not move on the screen from the start's
beginning to its end. None of the table's other rows applies: no control arrived from two pads,
no press arrived twice or as a key, the page saw the pad, and Steam's pad was there under app
480. The decision, and what would reopen it, are in `docs/DECISIONS.md`, "Under Steam the game
reads the pad through the browser's Gamepad API, and the app calls no Steam Input API".

**What the launcher takes from the pad source, against the record.** Each row is read from the
start with Steam Input on, the one start that listed a pad.

| What the launcher takes | What the record shows | Result |
| --- | --- | --- |
| Each pad's press counts, so two pads that report one press move the focus two controls, and with two worlds listed Down never rests on the second | One pad was listed and every edge came from it: no press reached the page from two pads | Kept as built. The case did not arise with this pad, so the rule is neither confirmed nor reversed |
| A pad that goes away with a button down has let go of it: its A presses the focused control and its B is Escape | The pad left the list twice in steps that ask for A to be held: as the overlay opened (button 0 read up at read 2,294, the pad gone at read 2,295) and as the pad was switched off (up at read 4,590, gone at read 4,593). Both times the page read the button up first, `GamepadSource` gave the up edge as for any release, and the pad left holding nothing | The outcome is as the launcher takes it: A's release reaches the page, and there it presses the focused control. The case as worded did not arise: no pad left the list with a button down, so the release `GamepadSource` makes for a pad that vanishes was never used. Whether the thumb was still on A at either release is not logged. B was not held as a pad left |
| B let go while a join is pending closes the launcher, as the Escape key does | Ten presses of B gave ten down and ten up edges from pad 0 and no key event | Kept as built: B reaches the page as a button alone, so no Escape key comes beside the one the launcher makes of it. The probe has no join to leave pending |
| The launcher acts on nothing for its first 30 reads (`SETTLE_READS`) | The table above: on three pages of three, one of them on the launcher's origin, the pad was listed at read 1 with the button already down, 60 to 100 ms into the page | Enough in this start, and needed: without it the down edge at read 1 is a press. That is one pad on one host, in the probe's pages and not in the launcher; the two starts that listed no pad say nothing of it |

**Also read in the start with Steam Input on.**

- _A page without the focus gets the pad too._ The second page opened under a hold stood beside
  the first, which had lost the focus and kept its 144 reads a second, so it was not covered.
  That page read the two changes of the pad made while both were open within a millisecond of the
  page in front: Down let go at its read 1,559 and the other's read 459, A down at its read 1,843
  and the other's read 743. Each page's `GamepadSource` made an edge of both. This is the case
  that "Only the window in front acts on the pad" (above) answers; it was seen on one page.
- _The overlay opened with A asked held._ Button 0 went down. 1.9 s later the page got `keydown`
  for Shift and two repeats of it, and none for Tab. 34 ms after the last of them button 0 read
  up (read 2,294, 2.5 s after it went down), and at the next read the page got
  `gamepaddisconnected` and the pad had left the list. The page was told that the overlay was
  open at read 2,296, 15 ms after it read that release. The release therefore came before the
  signal, and the pause that the opening starts does not cover it: in the launcher, where A acts
  as it is let go, it is a press of the focused control. Whether Steam made that release or the
  operator's thumb did is not logged. For the 6.1 s the overlay stayed open nothing reached the
  page: no pad, no key, no mouse event. Told that it had closed, the page got `keyup` for Shift
  and for Tab (75 and 82 ms later) and `gamepadconnected`, and listed the pad again 20 reads
  (133 ms) after it was told, holding nothing and with no press made.
- _The pad switched off with A asked held, and on again._ Button 0 read up 2.9 s after it went
  down (read 4,590); `gamepaddisconnected` came two reads later and the pad had left the list at
  the read after that, holding nothing. `GamepadSource` gave A down, A up and then nothing.
  Switched on again, the pad was listed 5.8 s after it left, with `gamepadconnected`, the same
  `id` and mapping, nothing held and no press made; one press of A then gave one down and one up
  edge. As that start ended Windows listed the raw controller as vendor 0x0171 and product
  0x0419, wireless, where it had listed 0x1949 and 0x041a, not wireless, as the start began;
  Windows' listing was read at those two moments only. The pad left the list a third time 3.7 s after the last step ended and 0.8 s before the page was
  hidden; the log does not say why.
- _The right stick and the triggers, moved for 8 s._ Buttons 6, 7 and 11 and axes 2 and 3 of pad 0
  changed. `GamepadSource` made no edge of them with the default table, the page got no key and
  no mouse event, and the cursor did not move. Steam's layout for the entry sent the page nothing
  but the pad.
- _Steam's environment does not say whether Steam Input is on._ Both library starts were started
  by `steam.exe` and carried the same value in every variable the probe records (`SteamAppId` and
  `SteamGameId` 480, `SteamClientLaunch`, `EnableConfiguratorSupport`, `SteamVirtualGamepadInfo`,
  four `SDL_` variables and the rest; long values are recorded cut short and account names left
  out). The label of each
  start is the script's, checked by what the operator typed before pressing Play: "Enable Steam
  Input" and "Disable Steam Input", with the layout named "Xbox Controller" both times. Steam's
  API started as app 480 in all three starts.

**In the two starts that listed no pad.**

- _Keys the probe did not send._ The probe sends no key. In each start the overlay step shows the
  page a `keydown` for Shift and none for Tab, as the synthesized chord of "The overlay opening
  in the app" did; whether the operator's keyboard typed it is not logged. Outside Steam the
  Shift repeated thirteen times before Steam's callback said open, 910 ms after the first, and
  the closing left the page one `keyup`, for Escape. With Steam Input off the callback said open
  211 ms after the Shift, and the closing gave `keyup` for Shift and for Tab.
- _One more key, and the mouse._ Outside Steam, in the step that asks for the pad to be switched
  off, the page got one `keyup` with `key: "Unidentified"` and an empty `code`, and no `keydown`
  for it; in the step after it, 22 mouse moves of 27 px in all (121 px on the screen). With Steam
  Input off the page got 18 mouse moves in the start's first second (1,947 px on the screen) and
  nothing after. In no step of ten, in either start, did the page get a key or a mouse event
  beyond the operator's F8. What sent these is not logged. One lead, which proves nothing: the
  same `keyup` came three times in the keyboard's decline run while the operator was asked for
  the pad's Guide button, there with `keyCode` 7, which this probe does not record.
- _The pad's connection changed in the start with Steam Input off as well._ Windows listed the raw
  controller as 0x1949 and 0x041a, not wireless, as that start began, and as 0x0171 and 0x0419,
  wireless, as it ended: the same change as between the beginning and the end of the start with
  Steam Input on. When it changed, and what changed it, is not logged; the page listed no pad at
  any read of that start.
- _Started outside Steam, the probe got nothing from Steam in its environment_, as in the starts
  made without a pad (below).

**Measured without a pad** (2026-12-27, before the operator's run; unless a point says otherwise,
in one start of the probe outside Steam, with Steam running and signed in and nobody touching
anything for its 90 s; the method is in section 7, "Pad probe"):

- _With two joysticks and a set of pedals attached, each page was shown all three before any
  press._ The host has two flight sticks and a set of rudder pedals. Each of five pages, on two
  origins, got `gamepadconnected` for all three and listed them in `navigator.getGamepads()` at
  its first read (its second on one page), 61 to 167 ms into the page: `mapping` `""`, 32 buttons
  and 10 axes for each stick, 2 buttons and 8 axes for the pedals. Seven of the pedals' eight axes
  read -1 at rest. In four of the six starts made that day with Steam running and no mock, one of
  the three was first listed with every axis at 0 and had its resting readings one to six reads
  later. The client's `GamepadSource` reads such a device's buttons through the pad table and
  ignores its axes, because its `mapping` is not `standard`. Whether a pad is listed beside them
  was not measured: the operator's run had them unplugged.
- _Untouched, they pressed nothing._ No button of the three changed, and the client's
  `GamepadSource`, run over each of them with the default pad table, gave no edge. The page got no
  key event and no mouse event, and the cursor did not move on the screen.
- _The browser's list has eight places_: `navigator.getGamepads().length` was 8 on each of the
  five pages (Chromium 156).
- _The page ran 144 animation frames a second_, the display's rate, on all five pages (6,574 reads
  in 45.7 s on the first), as on every page of the operator's run. The launcher's 30 reads are
  0.21 s there, not half a second.
- _Windows listed no pad to another process either._ As the start began and as it ended, a script
  that the probe runs as a child process found XInput's four slots empty, no
  `Windows.Gaming.Input` gamepad, and the same three devices as raw game controllers.
- _Started outside Steam, the probe got nothing from Steam in its environment_: no variable whose
  name begins with `Steam`, `SDL_`, `EnableConfigurator` or `IGNORE_GAMEPAD`. Steam's API started
  as app 480, and the binding listed eleven callbacks with `GameOverlayActivated`.
- _The probe's overlay wiring._ In three more starts the overlay was opened through the API, and
  the binding's callback reported `active: true` 28 to 42 ms later. Nothing closed it but the
  probe's end, and no picture was taken of it.
- _A page whose window opens fully covered gets no animation frame._ This is from other starts,
  all made from WSL, a background session. Some opened behind the maximized window in front. In
  two batches of short starts, with no Steam and the mock's no-pad scenario, 2 of 14 and 2 of 16
  did; the counts were read off the console, and of those logs one was kept. For the two of the
  second batch the window order was printed: the probe's window was third from the top, under
  the maximized window, and was not the foreground window. Such a page said `hidden` from its
  first line and made no read. Brought to the top (`show()`, `moveTop()`), the page had frames
  again, three times of three: the two of the second batch, and a start of a rehearsal with
  Steam running and the mock's first scenario. The probe looks every three seconds and does that
  by itself: in the two of those starts whose logs were kept, the page was reported 6.3 s and
  6.9 s after it opened. Before the probe looked for it, a start with no mock and no Steam was
  still at its first step ten minutes later, while Windows gave its window as visible and not
  minimized; that build did not yet set the app's two switches without Steam. The two starts the
  operator made with Steam's Play button opened visible and with the focus; two starts do not
  show how often one opens covered.

**The script the operator ran.** With the pad connected and the joysticks and pedals unplugged:

    powershell -ExecutionPolicy Bypass -File C:\dev\mr-sws2\tools\operator-pad-page.ps1 -ThenKeyboard

`C:\dev\mr-sws2\README.md` names the steps in order. The script starts Steam if it is not
running, says which pads answer, makes the start outside Steam itself, and waits while the
operator adds `C:\dev\mr-sws2\probe\mr-sws2-probe.exe` to the library as a non-Steam game and
presses Play twice: once with Steam Input enabled for that entry and once with it disabled. Before
each of those two starts it asks which override was set and which layout Steam names for the
entry, because nothing in the probe can read either, and writes the answers into the summary.
For a start made while the script is not waiting for one, the probe walks no step and enters no
summary, and says so in its window. A start that was stopped, or whose window was closed, is
offered again.

In each start the probe's window asks for one step at a time: five seconds with hands off; one
press of A; ten presses each of A, B, Down on the D-pad and the left stick (five quick taps, about
two a second, then five of about a second); eight seconds of the right stick and the triggers; a
new page and one press on it; three pages opened while B, Down and A are held; the overlay opened
with A held; one more press of A; the pad switched off with A held; and the pad switched on again
with one press. F8 skips a step and F9 ends the start. The script writes
`out\op-<time>.summary.txt`, with 17-digit ids and the home directory's name left out. With
`-ThenKeyboard` it then runs `C:\dev\mr-sws1\tools\operator-pad.ps1`, the keyboard run of
"Steam's floating keyboard over the game's page". The same command reads another pad.

**What shows the probe works, with no pad.** None of this is a measurement of a pad, and none of
it is in the tables above. Every log and summary of a start made with the mock says `SYNTHETIC`;
the three logs of the operator's run say that no mock played.

- A mock of `navigator.getGamepads()` inside the probe plays eight scenarios: one standard pad;
  the same with taps 60 ms apart; a second pad that repeats each press two reads later, at both
  speeds; a key with each press and mouse moves with the stick; a second pad with another button
  order; a pad a new page lists only at its 45th read; and no pad. On Linux (WSL2, Xvfb, Electron
  45.8.2) a script checks that the summary of each gives the counts the scenario was written to
  give: ten presses where quick taps run together, ten and a gap of two reads where a second pad
  repeats each press, and a held button first read at read 45 reported as later than the
  launcher's 30. Three of the scenarios also ran there with the operator's time limits. Every
  start on the host that walked the steps with the mock had a rehearsal's short limits for its
  presses and holds: a step of ten ends 0.3 s after the last release and not 0.7 s, and a hold
  counts after 0.4 s and not 1.5.
- The same script checks the summary against five logs written by hand, each a case that an
  earlier summary got wrong: a second pad that reports two presses of five ahead of the first
  keeps its gap of 16 ms; an axis that moved once and stayed is neither the press nor a gap; of
  two pads that hold the button the later one decides; and a button pressed again long after the
  page opened, or another button than the one asked for, is not taken for the held one.
- On the host the operator's script ran from its first line to its summary with the mock's first
  scenario: with short time limits, its questions skipped, the two library starts made by
  starting the exe by hand outside Steam, and the overlay's opening and closing played by the
  probe. In that run the script started Steam and stopped it again. No file of these runs holds
  a 17-digit id.
- The script's questions were answered through its input in a run without Steam and without the
  mock: the answers are in that run's summary, a 17-digit number typed into one of them is not,
  and a start that was ended after six seconds was reported as not run to its end, offered
  again, and left at `skip`. Started with nobody waiting for it, the probe opened its note and
  walked no step.
- A start during which a script took the cursor 40 px across and back reports 80 px of travel
  in its summary. A window minimized during a start was reported after five seconds without a
  frame, restored by the probe, and the start ran on to its end. With the restoring turned off,
  a start whose page was hidden from its first line, and whose window was minimized 1.7 s in,
  ended itself after 17 s, and its record says why.
- Not run, in these checks or by the operator: the question the script asks when no start is
  seen for twenty minutes; its stop when Steam does not sign in; a start done again after Enter;
  and a closed window as the way a start ends early. The operator's sitting ran the time limits
  of a sitting, F8, `-ThenKeyboard`, and F9: a first try was stopped with it in its ten presses
  of B, and its summary says that the start did not run to its end.

**Not measured.**

- _Ten presses known to have been made outside Steam, or with Steam Input off_ (above, "What
  "none" rests on").
- _Any other pad._ This one answered in an XInput slot to the operator's script before the starts
  and in none as the two starts without a listed pad began and ended. A pad that the page lists
  outside Steam or with Steam Input off was not read, nor whether the page then lists it beside
  Steam's pad with Steam Input on. Two pads that report one press therefore stay as built: each
  counts, and no start under Steam has shown the case. A second pad connected, and a pad beside
  the joysticks and pedals.
- _Whether the first `navigator.getGamepads()` after a covered window is shown again holds the
  pad's state of that moment._ No step of the run covers a window. The nearest readings: a new
  page opened under a held button read it down at its first read, and the pad that came back
  after the overlay closed was listed holding nothing.
- _B or a direction held as the pad leaves the list_; B let go while a join is pending; and the
  app itself with a pad. The probe is not the app: what the launcher and the game do with these
  edges is shown by their unit tests and by the hosted end-to-end run with a mocked pad.
- _What sent the keys and mouse moves of the two starts without a pad_, and whether Steam turns
  a press of this pad into a key or a mouse move in a start outside Steam.
- _Steam's default for the entry, and a Steam app's own entry._ Both library starts were the
  probe as a non-Steam shortcut, its Steam Input override set by hand to "Enable Steam Input" and
  then to "Disable Steam Input". What an entry left at Steam's default gives was not read.
- _The controls not pressed._ The record holds A, B, Down on the D-pad, the left stick pushed
  down, the right stick, its click and the two triggers. X, Y, the shoulder buttons, Start,
  Select, Guide, the left stick's click and the other three directions are not in it.
- _Another layout_ for the library entry than the one Steam named, Big Picture mode, the game's
  own app id, the Tauri app, Linux, the Steam Deck and macOS.

### Which graphics backend the Electron window's page draws through

Measured on 2026-12-21 on the same Windows host with the Electron probe's shell (Electron 45.8.2,
Chromium 156.0.8078.159) and the same client bundle, in a window that is never shown, with Steam
closed and no input sent. Each row is one start; the method is in section 7
("Backend and policy probes"). In every start the page's canvas of 1280 by 720 held a live WebGL 2
context, and the compositor ran on ANGLE as well (Skia's backend reads `GaneshGL`, and
Chromium's own Vulkan compositor reads "Not supported").

| Start | Chromium switches | ANGLE backend | WebGL 2 renderer the page reads | GPU in the main process | GPU compositing | WebGPU adapter | GPU rasterization |
| --- | --- | --- | --- | --- | --- | --- | --- |
| b0 | None | Direct3D 11 | `ANGLE (NVIDIA, NVIDIA GeForce RTX 5080 (0x00002C02) Direct3D11 vs_5_0 ps_5_0, D3D11)` | No | Enabled | Yes | Enabled |
| b1 | `--in-process-gpu --disable-direct-composition` (the two the overlay needs) | Direct3D 11 | as b0 | Yes | Enabled | Yes | Enabled |
| b2 | b1's and `--use-angle=vulkan` | Vulkan | `ANGLE (NVIDIA, Vulkan 1.4.351 (NVIDIA NVIDIA GeForce RTX 5080 (0x00002C02)), NVIDIA)` | Yes | Enabled | None | Unavailable |
| b3 | b2's and `--enable-features=Vulkan` | Vulkan | as b2 | Yes | Enabled | None | Unavailable |
| b4 | b1's and `--enable-features=Vulkan` | Direct3D 11 | as b0 | Yes | Enabled | Yes | Enabled |
| b5 | `--use-angle=vulkan` alone | Vulkan | as b2 | No | Disabled: software, with WebGL read back | None | Unavailable |
| b6 | b1's and `--use-angle=gl` | OpenGL | `ANGLE (NVIDIA Corporation, NVIDIA GeForce RTX 5080/PCIe/SSE2, OpenGL 4.5.0)` | Yes | Enabled | None | Unavailable |

What the rows show:

- **The page can draw through Vulkan.** `--use-angle=vulkan` moves both the page's WebGL 2 context
  and the compositor to ANGLE's Vulkan backend (b2). The `Vulkan` feature changes nothing by
  itself (b4) or beside the switch (b3).
- **Not with the switch alone.** With `--use-angle=vulkan` and neither of the other two, the GPU
  process is separate and sandboxed, and Chromium composites in software, reading WebGL back
  (b5). That start differs from b2 in three things at once (where the GPU runs, its sandbox, and
  direct composition), so the rows do not say which of them Vulkan compositing needs. The two
  switches the overlay needs already give the combination that works.
- **What it costs, as reported.** No WebGPU adapter (the client asks for none) and GPU
  rasterization unavailable, on Vulkan and on OpenGL alike (b2, b3, b6).
- **The window surface on Vulkan.** The host's Vulkan loader (instance version 1.4.341) lists two
  GPUs. For a window surface the NVIDIA GeForce RTX 5080 (driver 617.14) reports the alpha modes
  opaque and pre-multiplied; the integrated AMD Radeon (driver 25.10.36) reports opaque only. The
  loader lists Steam's overlay layer (`VK_LAYER_VALVE_steam_overlay`) for both.

Not measured: anything shown on screen (the window is hidden, so no frame was presented to the
desktop); the Steam overlay over an Electron window drawing through Vulkan (Steam was closed, and
the host was in use, so no key was sent); frame time under any backend; which GPU ANGLE takes on a
machine whose display is on the integrated one; Linux and macOS. WebView2 with the same switches
is measured in "The Tauri app on Windows" below.

### What a content security policy must allow for the unchanged client

Measured on 2026-12-21 in headless Chromium 159.0.8154.6 with the same client bundle, served from
loopback HTTP with the policy as a response header, the shell document set by a script that runs
before the page's, `/shell-config.js` answered 404 as a shell answers it, and no server at the
world's address, so "connects" means the client opened its WebSocket to that address. Each row is
one load, read six seconds after it (thirty for p4). The strict policy is `default-src 'none';
script-src 'self'; style-src 'self'; img-src 'self'; font-src 'self'; connect-src 'self'
ws://127.0.0.1:3961; worker-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors
'none'; object-src 'none'`.

| Load | Policy | Refused | Canvas | Connects |
| --- | --- | --- | --- | --- |
| p1 | None | Nothing | Yes | Yes |
| p2 | The strict policy | Compiling the wasm module, which stops the page; the 13 `style` attributes of `index.html` | No | No |
| p3 | p2 with `'wasm-unsafe-eval'` in `script-src` | PixiJS refuses to start without `unsafe-eval`; the 13 `style` attributes | No | No |
| p4 | p2 with `'unsafe-eval'` in `script-src` and `style-src-attr 'unsafe-inline'` | PixiJS's texture worker, made from a `blob:` address; two `data:` images PixiJS loads to test for AVIF and WebP | Yes | No, after 30 seconds |
| p5 | p4 with `worker-src blob:` | The two `data:` images | Yes | Yes |
| p6 | p5 without the world's address in `connect-src` | The WebSocket, by `connect-src`; the client shows a connection error | Yes | No |
| p7 | p5 without `style-src-attr` | The 13 `style` attributes | Yes | Yes |
| p8 | p3 with `worker-src blob:`, `style-src-attr 'unsafe-inline'` and `blob:` and `data:` images, on a scratch build that imports `pixi.js/unsafe-eval` | Evaluating a string as code when the connection is built | Yes | No |

What the rows show:

- **`'unsafe-eval'` cannot be left out.** PixiJS has a module for pages that forbid it, and with
  that module the renderer starts (p8). The SpacetimeDB SDK the repository pins (2.16.1) writes
  its row serializers and deserializers as text and compiles them with `Function(...)`, and the
  connection fails without it.
- **A refused `blob:` worker stalls the boot.** The canvas is created and nothing after it happens
  (p4).
- **The least policy the client runs under** is p5: the strict policy with `'unsafe-eval'`,
  `style-src-attr 'unsafe-inline'` and `worker-src blob:`. Its `connect-src` holds the page's own
  origin, which the wasm module is fetched from, and the world's server.
- **`connect-src` decides which server the page reaches** (p6).

Not measured: whether the world draws and plays under p5 (no server was joined); how the page
looks without its `style` attributes (p7); a download through a `blob:` address; a target of kind
`official` or `test`, whose telemetry exporter needs its endpoint in `connect-src` (for a `local`
world whose player turned telemetry on, "The Electron app on its own schemes" has it); a `wss:`
address; a page served on an app's own scheme, where the origin `'self'` stands for is not an HTTP
one; any engine but Chromium.

### The Electron app on its own schemes

Measured on 2026-12-22 with the app of `desktop/electron` (Electron 45.8.2), on Linux (WSL2) under
a virtual display (`xvfb-run`), where the page draws in software, by the desktop end-to-end spec
(`desktop/e2e/shell.spec.ts`) against a loopback `spacetimedb-standalone` 2.16.1 with the
`open_join` module. The window is sandboxed and context-isolated and starts with
`--in-process-gpu --disable-direct-composition --ozone-platform=x11`.

| What | Result |
| --- | --- |
| `'self'` in a policy, for a page at `mr://app` or `mr-shell://app` | Matches the page's own scheme and host: the client's scripts, style sheet, images and wasm module load, and the launcher page runs under its strict policy |
| The unchanged production client under the game policy on `mr://app` | Joins the world: the server holds its player row |
| A kept reconnect token under `connect-src 'self' ws://127.0.0.1:<port>` | The SDK first requests `http://127.0.0.1:<port>/v1/identity/websocket-token`; Chromium refuses it by `connect-src` and the client never reconnects. With the server's `http:` origin beside the `ws:` one in `connect-src` it reconnects as the same identity |
| `localStorage` under both schemes, over one user-data directory | Persists across two launches: the launcher offers the address again and the server sees the same identity |
| The shell document set by `contextBridge.exposeInMainWorld` | An own data property, not writable and not configurable, its value frozen |
| What the scheme handler receives | `/%2e%2e/x` arrives as `/x` (Chromium resolves it first); `/..%2fx` and a `%5c` arrive undecoded and are answered 404; `//host/x` is another host on the scheme |
| `window.open`, a navigation to `https:` or `data:`, `Notification.requestPermission()`, a download from a `blob:` address or from the page's own origin | Refused: `null`, the page stays where it was, `denied`, and no file is left. While Chromium cancels a download it holds the bytes in a hidden scratch file (`.org.chromium.Chromium.` and six characters) in the download directory, seen there for a few milliseconds in about half the runs, and removes it |
| `window.close()` from the launcher page | Closes the window, and the app exits |
| A policy holding `webrtc 'block'` | Did not stop `RTCPeerConnection` setting a local description (scratch app); the policy does not hold it |
| A peer connection in a page whose responses carry no `Connection-Allowlist` header (2026-12-27: a scratch app on Electron 45.8.2, one run of each case, and two runs of the spec's peer-connection test against the app built without the header) | A TCP listener named as a TURN server (`turn:127.0.0.1:<port>?transport=tcp`) accepts the page's connection, and so does one named in a remote peer's `tcp` candidate (`tcptype passive`); from the launcher page, the game page and a frame the game page makes, each listener accepted one connection. A UDP listener named as a STUN server, a TURN server and a remote candidate received no datagram (the windows set `disable_non_proxied_udp`). A host name given as a server is looked up |
| The same attempts with `Connection-Allowlist: ("*://*:*");redirects=allow` on every response of both schemes, which is what the app sends (the scratch app, one run of each case; the spec's peer-connection test in each run of the spec) | No listener accepts a connection or receives a datagram, and a host name given as a server or a candidate is not looked up. A script that opens a peer connection in a frame of the page (an empty one, a `srcdoc` one, a nested one, a sandboxed one) ends the page's process; in a frame already removed from the page the constructor throws. The header's `webrtc` parameter is absent, and absent means `block`: with `;webrtc=allow` added the TCP listener is reached again |
| What that header leaves as it was | The list holds one pattern that matches every address, so the header refuses no request: the client joins the world, a kept token reconnects as the same identity and a world's telemetry is exported, each still bounded by `connect-src`; a `fetch` the page's own origin redirects is followed (without `redirects=allow` it fails); a navigation to `https:`, `ftp:`, `mailto:`, `tel:` or the other scheme of the app still reaches `will-frame-navigate`, is cancelled there, and the page stays where it was. A `<link rel="dns-prefetch">` naming a host is looked up with the header and without it, and so is one under `X-DNS-Prefetch-Control: off` or `--dns-prefetch-disable` |
| A list that names addresses instead: `(response-origin "ws://127.0.0.1:<port>" "http://127.0.0.1:<port>")` (the scratch app, one run of each case; the whole desktop spec once against the app built with it) | Stops the same peer connections, and the world's HTTP and WebSocket requests, the page's own `fetch` and a `blob:` worker go on working; a pattern with no port matches the scheme's default one. But a navigation to an address off the list fails inside Chromium with `ERR_NETWORK_ACCESS_REVOKED` before `will-frame-navigate` fires, and the window is left on Chromium's error page (`chrome-error://chromewebdata/`), where the spec's navigation case expects the page to stay; and a redirect inside the page's own origin is refused. A list of the four schemes (`"http://*:*" "https://*:*" "ws://*:*" "wss://*:*"`) does the same to a navigation to `ftp:`, `mailto:`, `tel:` and the app's other scheme. `(response-origin "*")` and a header that does not parse leave the page unable to reach the world at all |
| What Chromium reads in the header (its parser's source at 156.0.8078.159, the Chromium of Electron 45.8.2) | A structured-field inner list of the token `response-origin` and URL pattern strings, with the parameters `report-to`, `redirects` (`block` unless `allow`) and `webrtc` (`block` unless `allow`), and no parameter for navigations. The source calls the feature a prototype behind a flag whose shape may change |
| The telemetry export of a world whose player turned it on, from `mr://app` to an `https:` endpoint on loopback (`desktop/e2e/worlds.spec.ts`, 2026-12-26) | The policy's `connect-src` names the endpoint's origin beside the page's own and the world's two, and the receiver sees the page's `POST /v1/metrics` with `Origin: mr://app`. From the page of a world left off, in the same build, a request to the endpoint is refused by `connect-src` and the receiver sees none. The request crosses origins, so the endpoint must allow `mr://app` by name; the receiver in the spec does, as the ingest does (`ops/observability/Caddyfile`) |

Not measured in this part: the app on Windows, the Steam overlay over it and the overlay under
Vulkan, which the like-for-like comparison below measures (the overlay does not work
under Vulkan, so the app passes no `--use-angle` switch and draws through Direct3D 11 on
Windows); the app on macOS; a GPU on Linux; an app packed into an archive; a
`wss:` world; the `Connection-Allowlist` header under any Chromium but 156.0.8078.159, on Windows or
macOS, in WebView2 (the Tauri app sends none), or against the real client's own code paths beyond
the join, the reconnect and the telemetry export above; a request Chromium makes for a preconnect
hint (one run without the header: none arrived) or for a download the page starts.

### The Electron app's encrypted transport

This is what is built: nothing here was timed or sized, and the one measurement, of which window
is in front, carries its date. A world is played alone until its host opens it to friends.

**The world's certificate.** Each listed world has an EC P-256 key and a self-signed certificate
over it, in `<world>/tls/key.pem` and `cert.pem` (`desktop/electron/src/worldCert.ts`). Both are
made at the first open of a listed world that has neither, before its host starts. The key is kept
as the owner token is: mode 0600 on POSIX, checked at each read, and an access list for the user
alone on Windows. It is never replaced. A certificate that is missing or damaged is written again
over the same key, with other bytes and the same fingerprint. A key that cannot be used, or a
certificate with no key, is reported on stderr, and the world still opens for its owner. The
fingerprint is the SHA-256 of the certificate's public key (SubjectPublicKeyInfo), 64 lower-case hex
characters. The certificate is valid from 2020 to 9999: removing the world or the invite ends a pin,
not a date. The pair is outside `data/`, so the copy an upgrade makes never holds the key and a
restore leaves the pair as it was; a copy of the whole world directory made by hand does hold it.

**The world's name.** After a listed world opens, the shell calls the module's owner-only
`set_world_names` with `spki:<fingerprint>/<db>` and records the fingerprint in `<world>/tls/named`,
which stops the call at later opens. A failure is reported on stderr and tried again at the next
open.

**Opening to friends** (`openToFriends.ts`, `launcher/src/worldSettings.ts`). Each readable listed
world has a Friends button. Its panel asks who may join, `Open` or `Password`, and opens nothing
until the host has chosen; it also holds the world's telemetry checkbox. Under `Password` a world
with no kept password asks for one of 8 to 128 characters. The host picks one of the computer's
non-internal IPv4 addresses. "Play and open to
friends" starts the world with the launcher kept open beside the game as its friends window: it shows
the invite (the `wss:` `uri`, `db` and certificate `fingerprint`, as text the address form accepts),
copies it, and closes the world to friends. A world is open to friends only beside that window:
closing it, or the game, stops the listener beyond loopback and closes every connection that came
through it, while the host's own player keeps playing on loopback. A world started from its plain
button listens on loopback alone. A world with no usable certificate is not opened and says why.

**Which window is in front.** The game's window opens over the launcher. In a start from Big Picture
mode both are full screen, so the game hides the launcher; there the main process brings the launcher
to the front with the focus once the opening has settled, showing the invite, or the reason when the
world started and could not be opened to friends. In any other start the order of the windows and the
focus stay as they are. While its world is being played, open to friends or not, the panel has a
button "Back to the game", which brings the game's window to the front and leaves the world as it is.
A launcher whose page dies in a start from Big Picture mode gives way to the game. From the game a pad
has no way back to the friends window; leaving the world ends the opening to friends.

Measured on 2027-01-02 in the built app on Linux, under Xvfb with no window manager, by asking the
main process, both pages and the X server: `BrowserWindow.focus()` raised either window over the other
and gave it the focus, full screen or not, and the covered page was `hidden` and drew no frame;
`moveTop()` alone did neither. Minimising had no effect there, so a minimised game window was not
seen to come back. Not run: Big Picture mode itself, a Steam Deck, a window manager, Windows, macOS.

**The rule.** `state.json` holds the host's choice as `access`. Every `set_world_access` call names
the rule in force, and the calls for one world go one at a time (`worlds.ts` `inTurn`). The record
says `password` from before the module is told that rule until after it was told `open` by an
opening under `Open`. A listed world whose record says `password` is also told `open` when it starts,
before its page loads, so the host's own page connects; the record keeps the choice. Opening under
`Password` waits for the world's own player to be admitted, names that player in the rule change, and
refuses while another player is connected.

**The door** (`worldDoor.ts`). The listener beyond loopback answers `POST /v1/door` itself and never
forwards it. The body is JSON of at most 2048 bytes: `{}`, `{"password": …}` or `{"ticket": …}`; the
caller's token for the world may come as a Bearer credential. Under `Open` everyone is admitted.
Under `Password` an identity already admitted enters unasked, and a right password has the owner
admit the caller through `set_world_access`; a caller with no token gets an identity the host mints,
and its token in the answer. The module receives no password and nothing derived from one. The
password's Argon2id hash (version 0x13, 19456 KiB, 2 passes, 1 lane, 32-byte tag, 16-byte salt) is
made by the Rust `argon2` crate through `desktop/shell-core-wasm` on a worker thread, one at a time,
with at most 4 checks waiting or running (`503` beyond). Salt and hash are kept in the world's
directory in `door-password`, protected as the owner token is and outside `data/`. Passwords are
counted before they are hashed, and a count is never given back: 5 per source address and 5 per
identity in 10 minutes, 30 over all sources, then `429` with nothing hashed. The counts are in
memory for as long as the world is being played, so closing to friends and opening again keeps them.
A ticket is counted apart, under the same limits, and relayed once through the owner's
`check_account_for`; the door keeps only a keyed digest of it and logs nothing of it.

**TLS at the host gate.** The gate's `listenBeyond` (`hostGate.ts`) adds a listener on an IPv4
address its caller names: TLS 1.3 only, with the world's certificate. Opening to friends is what
calls it. The host itself stays on loopback.

- The forwarding rules are the loopback listener's: the same routes and the same token issuer rule.
  `Host` must be one of the listener's names, and `Origin` the app's or `https://<Host>`. The door is
  this listener's alone, and also takes a request with neither `Origin` nor `Sec-Fetch-Site`.
- It carries at most 32 upgraded connections, 4 from one address, and holds at most 64 connections
  that are not upgraded, 16 from one address. An IPv4-mapped IPv6 address counts as its IPv4
  address.
- It also serves a browser the client page: the client bundle's files, and a `/shell-config.js`
  naming `wss://<Host>` with kind `private`. Those carry the policy for that origin, `nosniff` and
  the permissions policy. A file is served only when it is a plain file in the bundle directory that
  no link leads to.
- Every answer but the WebSocket handshake says `Cache-Control: no-store`. The policy's only
  `worker-src` is `blob:`, so a page can register no service worker.
- One request a connection. A connection has 10 s for its handshake and 10 s more for a whole
  request head, and a page file waits 30 s for its reader to take the next piece of it. Plaintext
  on the TLS port gets no HTTP answer, and an HTTP/1.1 request with an `Expect` header is dropped.

**The pin.** An address may carry `fingerprint`, exactly 64 characters of `0-9a-f`, beside `uri` and
`db`, and then `uri` must be `wss:`. The Electron app opens it in the session partition
`persist:mr-pin-<fingerprint>`, which accepts a server only when its certificate's public key has
that SHA-256 (`tlsPin.ts`); the name in the certificate and its signer are not read. When the window
opens, the shell asks `https://<host>/v1/ping` through the partition. A certificate failure closes
the window with `this world could not be joined: the server's certificate does not match the
fingerprint in its invite`. A later request to the server that fails on the certificate closes it
the same way, and a WebSocket that fails for another reason causes one such check. A server that is
away is not a refusal. A world with no fingerprint runs in the default session, under Chromium's own
certificate check.

- A pinned partition has its own cache and `localStorage`. The shell carries the key and pad tables and
  the text size between partitions (`settings.ts`); whatever else a page stores stays in its own.
- A pinned partition refuses every TLS host that does not show the pinned key, so a page in it can
  reach no other `https:` origin.

**The joiner.** Before the Electron app opens a pinned address, its main process knocks at the door
(`main.ts` `knockAtDoor`) over a connection that checks the certificate against the pin before any
HTTP byte is sent (`tlsPin.ts` `pinnedPost`). The address form asks for the world's password when
the door requires one, and says when it is wrong, when attempts are refused, and when the door let
nobody in for another reason. A server with no door (404), or one that does not answer, is left to
the game page to open or report. The reconnect token is read from the pinned partition's storage, and
a token the door gives is put there, through a window nobody sees.

**A browser joiner** is served the client page from the open address. The world's own page (an
`https:` page and a `wss:` world on one host and port, outside a desktop shell) knocks at
`POST <origin>/v1/door` before it connects, whether or not its build names an account service
(`WORLD_DOOR` in `client/src/main.ts`; `client/src/net/worldDoor.ts`). The page and the shell read
the door's answers with the same function, `knockAt`.

- Under `Open`, and against a server with no door (404), the page connects with no prompt.
- Under `Password`, the menu frame is the door's gate before any connection: "Server password", a
  password field (emptied when sent, hidden or closed) and one row. A right password admits the
  tab; the token the door makes for a tab with none is kept in the tab's `sessionStorage`, never
  `localStorage`, and the page connects with it. A wrong password, too many tries, busy, closed,
  refused and no answer each have their own line, and only the player's press knocks again.
- The password goes only to the page's own origin, in that request's body, and is kept nowhere.
  A reload, and the return from a sign-in, knock with the tab's token and are not asked again.
- A first visit shows the host notice in its own line beside the gate's sentence, here and at the
  sign-in gate; the first join marks it seen.

Limits: a browser trusts the server's certificate by its own check, not a pin, so a friend who
clicks through a certificate warning sends the password to whoever answers. After the door let a
tab in, that page load does not knock again: if the world then stops admitting the identity (a
password is set while the tab plays), the page retries its connection and shows no prompt until a
reload.

**The Tauri app** enforces no pin, because the system webview gives it no say over which certificate
a connection takes. It refuses an address that has a `fingerprint` member, whatever it holds: `this
app cannot check a server's certificate fingerprint; join this server with the app that can`.

**The client.** Its resolver refuses `ws:` to a host that is not loopback (`localhost`, `[::1]`,
127.0.0.0/8) in every build, so a dev client or a playtest cannot be pointed at a LAN or remote
`ws:` address, and both shells' address forms refuse one (a stored one is dropped from the list). In
a desktop shell, a `wss:` target with a fingerprint keeps its reconnect token under `(fingerprint,
db)`, so a server that moves address with the same certificate resumes the same player. Every other
target keeps its `(uri, db)` key.

**Not built:** `Allowlist`, in the app and for a browser (no host can open a world under it), and a
ticket sent to the door by the shell; a public name or address for a host behind a router; closing an admitted
identity's connections when its admission is withdrawn (changing the password removes nobody); in
the app, a certificate from a certificate authority (the standalone server serves one its host gives
it as files, or obtains one over ACME for a domain or a public IPv4 address: `docs/hosting.md`).

**Run:** opening, joining and closing against the Electron app on Linux
(`desktop/e2e/friends.spec.ts`).

**Not run:** opening, joining and closing on Windows or macOS, and the Windows access lists of the
key and of the password record: the list read there is the owner token's, which the same function
writes (CI's `windows-host` job, `desktop/electron/src/windowsHost.test.ts`). No run used a
certificate a public authority issued. That the pin refuses one rests on the check function, which
never reads Chromium's own verdict, and on an end-to-end run in which one self-signed server is
refused under another pin (`desktop/e2e/tls.spec.ts`).

### The Tauri app on its own schemes

Measured on 2026-12-22 with the app of `desktop/tauri` (Tauri 2.13.1, `wry` 0.58.2) on Linux
(WSL2) with WebKitGTK 2.52.6 under a virtual display (`xvfb-run`), driven through `tauri-driver`
2.2.0 and `WebKitWebDriver`, against a loopback `spacetimedb-standalone` 2.16.1 with the
`open_join` module. Rows marked "spec" are asserted by the desktop end-to-end spec
(`desktop/e2e/shell.spec.ts`) on every run; the others were read once from a page of the app.

| What | Result |
| --- | --- |
| When an initialization script runs | Before any page script: `document.readyState` is `loading` and the document holds no `script` element. The unchanged client boots from the document the script defines (spec) |
| The shell document the script defines | An own data property of the page global, not writable and not configurable, which a write from the page leaves unchanged (spec). Its value was read frozen once; the freeze of every nested object is in the script's text, which the crate's vectors hold, and no check runs it in a page |
| `'self'` in a policy, for a page at `mr://localhost` or `mr-shell://localhost` | Matches the page's own scheme and host. `location.origin` is `mr://localhost` and the context is a secure one |
| `worker-src blob:` and `style-src-attr 'unsafe-inline'` in WebKit | Honoured: under the game policy the client joins the world and the server holds its player row (spec). Read once: one 1280 by 720 canvas, drawn at 61 frames a second |
| A bridge call (`invoke`) under `connect-src 'self'` and the world's two origins | Answered. On Linux `invoke` posts a message to the webview's script message handler; it is not a request, so `connect-src` names no origin of Tauri's. A `fetch` to an origin outside `connect-src` is refused, and one to the world's `http:` origin is answered |
| A capability file that names a window and no remote address | Enough for a page on a scheme the app registered: the granted command runs |
| A command the window was not granted: the other window's command, `plugin:event\|listen`, `plugin:event\|emit`, `plugin:window\|close`, `plugin:webview\|internal_toggle_devtools`, `plugin:app\|version`, `plugin:path\|resolve_directory`, a name no command has | Each rejected with "not allowed by ACL" (spec). `window.__TAURI__` is undefined; `window.__TAURI_INTERNALS__` exists in every page, which is why the access check and not the absence of a global is what refuses |
| A permission request, with Tauri's `on_permission_request` answering deny and WebKitGTK's own request signal denied | `Notification.requestPermission()` answers `denied`; geolocation fails with code 1, permission denied (spec, for the first) |
| WebRTC and capture, with WebKitGTK's `enable-webrtc` and `enable-media-stream` settings off | `RTCPeerConnection`, `RTCDataChannel` and `navigator.mediaDevices` are undefined in the page, so a call to `getUserMedia` fails (spec) and no peer connection can be made |
| `window.open`, a navigation to `https:`, to `data:` or to the app's other scheme, a click on a `download` link to a `blob:` address or to a file of the page's own origin | Refused: `null`, the page stays where it was, no file under the link's name is in the data directory or the download directory, and the download directory ends as it was (spec, but for the app's other scheme). With the app's download handler accepting every download, the same two clicks still write no file: the `blob:` link is refused as a navigation, and the link to the app's own scheme starts no download in WebKitGTK, so no page-reachable download was found that only the handler stops |
| What the scheme handler answers | `/shell-config.js`, a missing name, `/..%2findex.html`, `/%2e%2e%2findex.html`, a `%5c` path and a `%00` path 404, and a fetched file carries the world's policy, `nosniff` and the permissions policy (spec). Read once: `/` and `/index.html`, with or without a query, 200 with their content type; a fetch of `//index.html` fails as another host |
| `localStorage` under both schemes, over one data directory | Persists across two launches: the launcher offers the address again and the server sees the same identity (spec). The client needs no other storage on Linux |
| An address `world_origin` accepts and the client's resolver refuses (a database name it does not take) | The launcher's `openWorld` answers `ok`, a game window opens, and the client refuses the document at boot and draws no canvas (spec). The server holds no player row, which that database name could not give it in any case |
| `window.close()` from a page | `wry` destroys the web view and leaves its window, so the app closes the window when the view is destroyed. With that, Escape in the launcher ends the app, and `window.close()` in the game page brings the launcher back while the player leaves the world (spec, both). The launcher's Close button, which makes the same call, was pressed once and ended the app |
| A second start on a data directory a running app holds | Exits with status 0 within 40 ms and the first keeps running: the app holds a lock on `instance.lock` in that directory |
| WebKitGTK on a virtual display | Draws in software. The page's WebGL renderer string is masked by WebKit (`Apple GPU`), so the page cannot name the backend |
| `tauri-driver` | Lists both windows of the app as window handles; ending the session ends the app. WebKitGTK's automation mode is switched on by the `TAURI_WEBVIEW_AUTOMATION` environment variable in any build of the app, a release build included |
| The packages `tauri build` writes on Linux | A `.deb` of 4.2 MB and an `.rpm` of 4.2 MB, each holding the 14.6 MB binary (both page bundles are compiled into it), a desktop entry and three icons. The `.deb` depends on `libwebkit2gtk-4.1-0` and `libgtk-3-0`. Both also hold Tauri's GStreamer plugin for its asset protocol, which Tauri puts on the plugin path only in an app built with that protocol; this app is not |

Not measured: the app on macOS (WKWebView), which no job builds (the decision log, "The macOS
Tauri package is not built in CI") and no run has started, so each row above is open there: the order of an initialization script, the answer to a
permission request with no handler of the system's own, whether `invoke` needs an origin in
`connect-src` where it is a request, whether `localStorage` persists, and what `window.close()`
does (`wry` handles it on Linux only, so on macOS the launcher's Escape and Close button may leave
the window open). The app on Windows is the next part. Also not measured: the save dialog, which
no run has driven (the spec stops at the refusals before it); a packaged app started on Linux or
macOS (the `tauri-package` job installs the Linux and Windows packages and starts the Windows one
alone);
a GPU on Linux; a `wss:` world; `getUserMedia` on a machine with a capture device and the two
settings on. On Linux and macOS the app links no Steam binding: Steam counts as absent, the game
window has no overlay surface, and the page draws through the system webview's default backend.

### The Tauri app on Windows: WebView2, the Steam overlay and Vulkan

Measured on 2026-12-23 on the Windows host of section 7 with the app of `desktop/tauri`, built
there from the sources at commit `86603824` (`cargo build --release --locked`; Tauri 2.13.1, `wry`
0.58.2, rustc 1.99.0) and run on WebView2 runtime 159.0.4402.78. The app was started outside Steam
on a data directory of its own and joined the overlay probes' loopback `spacetimedb-standalone`
2.16.1 through the launcher's address form. Steam ran signed in, under app id 480, in every start
but f08. The script, the builds and the starts are in section 7 ("The Tauri app on the Windows
host"); "opened" and "closed" read as in the overlay record above, and every key and click was
synthesized. Everything here is one machine and one GPU.

**The app under WebView2.** Read in one start (f07) through WebView2's debugging port, which the
script opens with the variable WebView2 reads; the app sets none.

| What | Result |
| --- | --- |
| The game page's origin | `http://mr.localhost`, a secure context |
| `'self'` in the game policy | Matches that origin: the unchanged client loads its scripts, style sheet, images and wasm module under the policy, joins the world (the server holds its player row) and draws one canvas of 1280 by 720 at 147 animation frames a second |
| The shell document | An own data property of the page global, not writable and not configurable, its value frozen (kind `private`, host `desktop`), and the client booted from it. When the initialization script ran against the page's scripts was not read directly |
| The bridge | Holds `openExternal` and `saveFile` and nothing else, frozen and not writable. `window.__TAURI__` is undefined |
| A bridge call (`invoke`) under `connect-src 'self'` and the world's two origins | Answered: `openExternal` with an address off the list answers `false`, and `open_overlay` answers a boolean. The policy names no origin of Tauri's |
| A command the game window was not granted: `open_world`, `plugin:event\|listen`, `plugin:app\|version`, a name no command has | Each rejected with "not allowed by ACL" |
| `Notification.requestPermission()`; `window.open`; a `fetch` to an origin outside `connect-src` | `denied`; `null`; rejected |
| What the scheme handler answers | `/shell-config.js`, a missing name and `/..%2findex.html` 404; a served file carries the world's policy |
| `localStorage` over one data directory | Persists: in ten launches on one data directory (f01 to f10) the server saw one identity, and in the nine after the first the launcher offered the stored address. The client needs no other storage on Windows |
| WebRTC | `RTCPeerConnection` is a function and `navigator.mediaDevices` an object: the app switches WebRTC off in WebKitGTK alone, so under WebView2 a page can make a peer connection, which `connect-src` does not govern |
| The graphics backend with no argument | ANGLE over Direct3D 11 on the NVIDIA GPU (`ANGLE (NVIDIA, NVIDIA GeForce RTX 5080 (0x00002C02) Direct3D11 vs_5_0 ps_5_0, D3D11)`) in a sandboxed GPU process, with GPU compositing and GPU rasterization enabled |

**The overlay.** The app initialises Steam before it makes a window, keeps a surface over the game
window and asks Steam for the overlay when the game page reports Shift+Tab (`open_overlay`). In
every start under Steam, Steam started one overlay interface process for the app's process; the
surface was a window of class `MonsterRealmOverlaySurface` that the game window owns, on exactly
the game window's client area, with the extended style `0x08080020` (layered, transparent to
input, never activated) while the overlay was closed and `0x00080000` while it was open; the
window in front was the surface while the overlay was open and the game window after it closed;
and the app exited by itself when its windows were asked to close. Each row is one start.

| Start | What it did | Opened | Closed | Result |
| --- | --- | --- | --- | --- |
| f01 | The address typed into the launcher; Shift+Tab in the game page, and Shift+Tab again | 52.95 | 0.38 (Shift+Tab) | The overlay draws, opens and closes |
| f02 | The stored address; closed by a click on "Back to Game"; Shift+Tab once more | 53.29 | 0.28 (click) | Takes the click, and opens again (53.29) |
| f03 | The game window moved and resized to a client area of 1020 by 580, minimised and restored, then closed and the world opened again from the launcher | 53.35; 47.86 after the move; 47.98 after the restore; 53.42 over the second game window | 0.38; 0.25; 0.37 over the second | The surface has the client area's rectangle after the move and after the restore, is not visible while the window is minimised, and goes with the game window; the second game window has a surface of its own |
| f04 | The game window closed while the overlay was open, and the world opened again | 53.31 | Not closed | Steam reports no close. Over the second game window the overlay is still drawn (0.40 from the capture of the open overlay) and that window's surface holds the keyboard; Shift+Tab closes it (53.40 from that capture), and it then opens (53.35) and closes (0.34) as in f01 |
| f05 | With the overlay closed again, a close request (`WM_CLOSE`) posted to the surface | 53.33 | 0.36 (Shift+Tab) | The game window closes and the launcher returns |
| f06 | Alt+F4 sent while the overlay was open | 53.46 | Not read | The game window stays open. The overlay was not read after the keys, and which program took them was not established |
| f07 | The page calls `open_overlay` itself (through the debugging port): with another program's window in front, with the game window in front, and while the overlay is open | 53.34 at the second call | 0.13 (Shift+Tab) | `false`, the other window stays in front and the surface still lets input through; `true`, and the overlay opens; `false` |
| f09 | The game window minimised while the overlay was open, then restored | 53.36 | 0.36 (Shift+Tab, after the restore) | While it is minimised another program's window is in front and the surface lets input through. Restored, the overlay is still drawn (53.36) and the surface holds the keyboard again |
| f10 | With the overlay open, the game window itself brought to the front, past the surface; Shift+Tab; Shift+Tab | 53.45 | 0.38 (the second Shift+Tab) | The game window is in front, not the surface. The first Shift+Tab reaches the page, whose report gives the surface the keyboard with the overlay still drawn (53.47); the second closes it |
| f08 | Steam closed | 0.17 | | The app starts and joins the world with no surface and no overlay interface process, and Shift+Tab opens nothing. `steam_api64.dll` is loaded and Steam's client library is not |

Under Steam the app's process holds `steam_api64.dll`, Steam's client library and its overlay
module (`gameoverlayrenderer64.dll`); the WebView2 browser process and one utility process hold
the overlay module too, and the WebView2 GPU process, which presents the page, does not.

What the rows show:

- **The route of the overlay record works in the app.** Relayed Shift+Tab opens the overlay on the
  surface, Shift+Tab or a click closes it, and the page has the keyboard again (f01, f02).
- **The surface follows its window** through a move, a resize, a minimise and a restore, and each
  game window has its own (f03).
- **A page cannot take the keyboard from another program.** With another window in front
  `open_overlay` is ignored (f07), and a minimised game window is given nothing back (f09).
- **Steam keeps its overlay open when the window under it closes** and reports nothing, so the app
  keeps Steam's last report and the next game window's surface takes the keyboard (f04). A build
  that treated the closed window as a closed overlay left the overlay drawn over the next game
  window with no way to reach it (section 7).
- **The surface's own close and the game's are one.** A close sent to the surface closes the game
  window (f05). Alt+F4 with the overlay open does not close the game window (f06).

**Vulkan.** The condition of `docs/refactors/desktop-shells.md` section 6 is a Vulkan renderer,
GPU compositing on and the two surface starts as they are with no argument. Measured at the first
build of section 7 with the three arguments in the variable WebView2 reads.

| Start | WebView2 arguments | ANGLE backend | WebGL 2 renderer the page reads | GPU in the browser process | GPU compositing | GPU rasterization | Animation frames a second |
| --- | --- | --- | --- | --- | --- | --- | --- |
| w0 | None | Direct3D 11 | `ANGLE (NVIDIA, NVIDIA GeForce RTX 5080 (0x00002C02) Direct3D11 vs_5_0 ps_5_0, D3D11)` | No | Enabled | Enabled | 147 |
| w2 | `--use-angle=vulkan --in-process-gpu --disable-direct-composition` | Vulkan | `ANGLE (NVIDIA, Vulkan 1.4.351 (NVIDIA NVIDIA GeForce RTX 5080 (0x00002C02)), NVIDIA)` | Yes | Disabled: software, with WebGL read back | Unavailable | 145 |

Under the same arguments the surface route still works: relayed Shift+Tab opens the overlay and
Shift+Tab closes it (v21: 53.05, 0.38), and it takes a click and opens again (v22: 53.26, 0.37,
53.25). Steam then starts a second overlay interface process, for the WebView2 browser process,
which loads `vulkan-1.dll` and Steam's Vulkan overlay layer. The page reads a Vulkan renderer, but
WebView2 composites in software, so the condition fails and the app passes no argument: the page
draws through Direct3D 11. The same three switches left GPU compositing enabled in Electron (b2
above); what differs in WebView2 was not established.

**The package.** `cargo build` and `tauri build` put `steam_api64.dll` (file version 10.51.08.25,
the copy in the `steamworks-sys` 0.13.0 package the lock file names) beside the executable, which
imports it. The `tauri-package` job on `windows-latest` installs the NSIS installer
silently, finds the library beside the installed executable, starts the installed app on a data
directory of its own and requires it to be running, with that directory claimed, 15 seconds
later. That runner has no Steam, so the installed app runs as in f08.

**Not measured.** A physical keyboard, mouse or controller; fullscreen; a second display or a
scaling other than 100%; a GPU from another vendor; a Steam overlay shortcut other than Shift+Tab
(the page reports Shift+Tab alone); an overlay Steam opens by itself; the app started from the
Steam library, and the installed package under Steam; Steam exiting while its overlay is open
(the app keeps Steam's last report, so if Steam reports no close a surface holds the keyboard
over each later game window until the app is started again); what the second swap chain costs by
itself (the comparison below gives the whole app's frame time, CPU and memory with it);
`window.close()` under WebView2; the save dialog; `getUserMedia`, and
what a page can send through WebRTC; the overlay under Tauri on Linux or macOS, where the app
links no Steam binding. Each row is one start of the last build. Of the earlier builds of
section 7, the third ran the starts of f01 to f08 too, the second those of f01 to f07, and the
first those of f01, f02, f03, f05 and f06.

### The Electron and Tauri apps compared like for like

Both apps are built (`desktop/electron`, `desktop/tauri`) from one client bundle and one rules
crate. This part compares them for a player whose machine may be less powerful than the one they
were built on (operator, monster-realm#1063: CPU, memory, framerate and file size; Vulkan where
feasible; playable on Linux, macOS and Windows). The measuring kit is `scripts/shell-compare`; its
method, the machine and every run are in section 7 ("The two apps compared").

**How the choice is scored.** Three designs are scored, each criterion 1 (poor) to 5 (excellent):
Electron on every system (E, the decision log's choice), Tauri on every system (T), and the split
design (S), Tauri on Windows with Electron on Linux and macOS. The criteria, their weights (in
brackets), the rule that turns a figure into a score and the tie-break were fixed before any
counted run was made; the sizes and one uncounted start of the Tauri app on Windows had been read
by then. A fourth design, Tauri carrying a fixed version of the WebView2 runtime in its own files,
is not scored: it pays Electron's download for a browser of its own and keeps every other cost of
the Tauri app.

Criteria 1 to 6 are a figure's. `scripts/shell-compare/score.mjs` scores them from the Windows
rows and sizes with no reading in between: Windows is the one system measured on a GPU, and the
Linux rows are stated and not scored. Each figure is the median over an app's counted runs with
its default arguments. The app with the lower figure scores 5, and the other by how far above it
stands: 5 within a tenth, 4 within half as much again, 3 within twice, 2 within four times, 1
beyond that or with no figure.

1. Frame time under the low-end profile: the 95th percentile (3).
2. CPU under the low-end profile: the whole process tree, as a percentage of one processor (3).
   Two apps that both sit at the cap tie here, and their frame times carry the difference.
3. Memory under the low-end profile: the process tree's private working set (3).
4. Download: the app's files as one zstd level 19 stream (3). The installed size, and the engine a
   system supplies, are stated beside it and weigh under criterion 12.
5. Start to first frame under the low-end profile, on a start after the first (2).
6. The four figures of 1, 2, 3 and 5 with no cap: the mean of their four scores, to the nearest
   whole number, a half going up (1).

Criteria 7 to 12 are a reading's. A judge scores them from this part, given without the choice,
by these anchors; a score between two anchors is the judge's to give with its reason.

7. What works under Steam on Windows (3). 5: every counted start joined, walked and opened and
   closed the menu; the overlay opened over the game, took input, closed and left the game
   drawing; and the app's binding gave a session ticket and a Web API ticket and started Steam
   Input. 3: one of those holds only through something the app must keep that the other app
   does not need (a surface of its own, a switch that turns a drawing path off). 1: the overlay,
   or a ticket, does not work.
8. Visuals (1). 5: the same canvas size and pixel ratio, and screen captures of the still scene
   that show the same picture (where the two captures are one size, a mean difference of at most
   3 of 255 a colour channel; read by eye otherwise, and said so). 3: a difference a player would
   notice that leaves the game whole (blur, scaling, colour). 1: drawing missing or wrong.
9. The graphics backend on Windows (1). 5: the page draws through Vulkan as the app ships, with
   everything in 7 holding. 4: through Vulkan under a switch, measured, with everything in 7
   holding. 3: through Direct3D on the GPU, Vulkan not reached or breaking something in 7. 1:
   drawn in software.
10. Playable on Linux and macOS (3). From 5, one point is lost for each of these that holds, down
    to 1: the design's macOS app was never built or started; its app has no Steam binding on Linux
    or macOS; the engine it gives the page on Linux was never measured drawing on a GPU; its
    suite does not run on one of the three systems.
11. What the choice costs the work still to build and keep (2). 5: no slice of the spec changes.
    4: slices change in wording alone (paths, names). 3: one to three slices change what they
    build, within their size. 2: more than three do, or one must be specified again. 1: work of
    unknown feasibility is added. One point less, down to 1, for a design that keeps two apps
    built, tested and packaged.
12. The engine the page runs on (2). 5: one engine, shipped in the game's own files, the same
    version on every system and the one the suites ran. 3: on one system or more the system's
    own engine, which the system updates under the game, with the suites run on that engine. 2:
    engines of two families (Chromium and WebKit) across the systems. 1: an engine the suites
    never ran on.

The split design takes the Tauri app's scores for criteria 1 to 9, which are Windows', and its
own for 10 to 12. The weights sum to 27, so the most a design can score is 135. A tie goes to the
higher sum over criteria 1 to 5, the capped figures' and the download's, and then to the smaller
download.
Where the evidence for a judged criterion is not measured for a design, the design scores the
lowest anchor that evidence does not exclude.

**What was run.** On 2026-12-23, on the Windows host and the Linux system of section 7 ("The two
apps compared"), both apps built from one commit. Each start joins a world through the
launcher's address form and walks for 60 seconds on the row of ground a new character starts on,
under one of two profiles: `unconstrained`, and `low-end`, which gives the app's whole process tree
four logical processors, as much CPU time as one of them kept busy, and 1 GiB of memory. On
Windows each app made five counted runs and two first starts under each profile with Steam signed
in; on Linux three and two. A cell of a table below is the median of its counted runs with the
lowest and highest in brackets; "start to first frame" is each start's own sum of the two delays
above it, so a cell there is not the sum of the two cells above it. The profile withholds this machine's processors, time and memory
from the app; it does not make them slower and does not touch the GPU, so `low-end` here is this
machine with less of itself, not a slower machine, and no machine of another make was measured.

**Windows: the figures.**

| Measure | Electron, unconstrained (5 runs) | Tauri, unconstrained (5 runs) | Electron, low-end (5 runs) | Tauri, low-end (5 runs) | Electron (vulkan), low-end (5 runs) |
| --- | --- | --- | --- | --- | --- |
| Frame time, median (ms) | 6.90 (6.90 to 6.90) | 6.90 (6.90 to 6.90) | 6.90 (6.90 to 6.90) | 6.90 (6.90 to 6.90) | 6.90 (6.90 to 6.90) |
| Frame time, 95th percentile (ms) | 7.00 (7.00 to 7.00) | 7.00 (7.00 to 7.00) | 7.00 (7.00 to 7.00) | 7.00 (7.00 to 7.00) | 7.00 (7.00 to 7.00) |
| Longest frame (ms) | 7.1 (7.1 to 7.1) | 7.3 (7.2 to 7.5) | 7.1 (7.1 to 7.1) | 7.4 (7.3 to 10.6) | 7.1 (7.1 to 7.1) |
| Frames longer than 33.3 ms | 0 (0 to 0) | 0 (0 to 0) | 0 (0 to 0) | 0 (0 to 0) | 0 (0 to 0) |
| Frames a second | 144.0 (144.0 to 144.0) | 144.0 (144.0 to 144.0) | 144.0 (144.0 to 144.0) | 144.0 (144.0 to 144.0) | 144.0 (144.0 to 144.0) |
| CPU, whole process tree (% of one processor) | 21.7 (21.4 to 22.2) | 26.2 (26.0 to 26.5) | 22.1 (21.6 to 22.2) | 25.2 (24.6 to 25.5) | 21.7 (21.4 to 22.2) |
| CPU time a frame, whole process tree (ms) | 1.51 (1.49 to 1.54) | 1.82 (1.80 to 1.84) | 1.54 (1.50 to 1.54) | 1.75 (1.71 to 1.77) | 1.50 (1.48 to 1.54) |
| CPU, the game page's main thread (% of one processor) | 3.5 (3.3 to 3.6) | 4.0 (4.0 to 4.2) | 4.1 (4.0 to 4.2) | 4.2 (4.1 to 4.4) | 4.0 (4.0 to 4.1) |
| Memory, whole process tree (MiB) | 143 (142 to 148) | 155 (153 to 156) | 130 (125 to 138) | 151 (150 to 154) | 220 (215 to 234) |
| Memory committed, whole process tree (MiB) | 332 (329 to 338) | 361 (357 to 364) | 317 (309 to 328) | 356 (354 to 359) | 434 (428 to 445) |
| Peak memory, whole process tree (MiB) | 346 (346 to 354) | 382 (380 to 383) | 342 (339 to 349) | 382 (376 to 385) | 449 (446 to 454) |
| Start to the launcher painted (ms) | 329 (314 to 342) | 455 (443 to 483) | 487 (352 to 666) | 635 (554 to 978) | 623 (507 to 811) |
| Join pressed to the game page painted (ms) | 97 (85 to 111) | 128 (123 to 131) | 112 (109 to 122) | 426 (155 to 463) | 132 (124 to 284) |
| Start to first frame: the two above (ms) | 426 (411 to 439) | 583 (571 to 608) | 598 (461 to 783) | 1092 (1017 to 1348) | 790 (717 to 941) |
| Join pressed to the server holding the player (ms) | 266 (265 to 281) | 296 (294 to 328) | 311 (296 to 325) | 1024 (645 to 1038) | 496 (312 to 516) |

- _Frame time._ Both apps drew a frame at every refresh of the 144 Hz display in every counted
  run, capped or not: 43,216 frames in five uncapped runs of each app, no frame longer than 7.1 ms
  under Electron or 10.6 ms under Tauri. The display limits both, and the cap leaves both room
  (each uses about a quarter of the processor's time it allows), so on this machine frame time
  does not tell the apps apart.
- _CPU._ The Tauri app's tree spends more CPU time for the same frames: 1.82 ms a frame against
  1.51 with no cap (a fifth more), 1.75 against 1.54 under the cap (a seventh more). The game
  page's own main thread costs nearly the same under both (3.5% of a processor against 4.0% with
  no cap, 4.1% against 4.2% under it), so most of the difference is in the processes around the
  page.
- _Memory._ Electron runs three processes (the main process with the GPU in it, a renderer and a
  utility) and holds 130 to 143 MiB of private working set; Tauri runs seven (the app, and
  WebView2's browser, GPU, renderer, two utilities and a crash handler) and holds 151 to 155 MiB.
  Committed memory and the tree's peak differ the same way (317 to 332 MiB against 356 to 361;
  342 to 346 against 382). Neither app came near the 1 GiB cap, as neither came near the CPU
  cap: on this machine `low-end` changed what the apps had, four processors in place of 32, and
  stopped neither from taking what it wanted.
- _Start to first frame._ With no cap Electron shows the game 426 ms after its process starts
  and Tauri 583 ms, the time at the form left out. Under the cap Electron takes 598 ms and Tauri
  1,092 ms: the Tauri app's join to its game page takes 426 ms there against 112, and the server
  holds its player a second after Enter against a third of a second.

The first start on an empty profile directory, each a median of two:

| Measure | Electron, unconstrained (2 runs) | Tauri, unconstrained (2 runs) | Electron, low-end (2 runs) | Tauri, low-end (2 runs) |
| --- | --- | --- | --- | --- |
| Start to the launcher painted (ms) | 347 (344 to 350) | 508 (503 to 514) | 483 (450 to 517) | 964 (945 to 983) |
| Join pressed to the game page painted (ms) | 102 (102 to 102) | 155 (153 to 157) | 261 (123 to 399) | 478 (458 to 499) |
| Start to first frame: the two above (ms) | 449 (446 to 452) | 663 (657 to 670) | 745 (573 to 916) | 1442 (1441 to 1444) |
| Join pressed to the server holding the player (ms) | 324 (323 to 324) | 339 (324 to 354) | 599 (593 to 605) | 1061 (1052 to 1069) |

Under the cap a first start of the Tauri app takes 1.4 seconds to its first frame, twice
Electron's 0.7.

**Sizes.** The same under either profile. Each app's files, and the same files as one zstd level 19 stream, a like-for-like stand-in
for a download. Windows:

| What | Files | Bytes | MiB | As one zstd level 19 stream (bytes) | MiB |
| --- | --- | --- | --- | --- | --- |
| electron app | 255 | 380145650 | 362.5 | 124849063 | 119.1 |
| tauri app | 2 | 11930776 | 11.4 | 3028854 | 2.9 |
| tauri installer (NSIS) | 1 | 2914880 | 2.8 | 2893531 | 2.8 |
| WebView2 runtime on this machine (159.0.4402.78) | 921 | 1198507466 | 1143.0 | not read | not read |

Linux:

| What | Files | Bytes | MiB | As one zstd level 19 stream (bytes) | MiB |
| --- | --- | --- | --- | --- | --- |
| electron app | 253 | 292779803 | 279.2 | 99302531 | 94.7 |
| tauri app | 6 | 14848718 | 14.2 | 3227269 | 3.1 |
| tauri .deb package | 1 | 4224696 | 4.0 | 4185182 | 4.0 |
| tauri .rpm package | 1 | 4230581 | 4.0 | 4185448 | 4.0 |
| WebKitGTK on this system (libwebkit2gtk-4.1) | 1 | 94901008 | 90.5 | not read | not read |
| JavaScriptCore on this system (libjavascriptcoregtk-4.1) | 1 | 32082224 | 30.6 | not read | not read |

The Electron app carries its browser: 119 MiB to download and 363 MiB on disk on Windows, 95 MiB
and 279 MiB on Linux. The Tauri app is 2.9 MiB to download and 11 MiB on disk on Windows, 3.1 MiB
and 14 MiB on Linux, and draws in an engine the system supplies. On Windows that is the WebView2
runtime, 1,143 MiB on this machine's disk, which Windows 11 ships and updates and other programs
share; the Tauri configuration names no install mode, so on a Windows without the runtime the
NSIS installer falls to Tauri's default for fetching it, which was not tried. On Linux it is
WebKitGTK: the `.deb` depends on `libwebkit2gtk-4.1-0`, whose two libraries are 121 MiB on this
system (the packages are a 32 MiB download from Ubuntu's archive where they are absent). What
either engine adds on a machine that lacks it is in no figure above.

**Where each app draws, and what Steam's overlay draws on (Windows).**

| Cell | Browser | WebGL 2 renderer the page reads | GPU compositing | GPU rasterization | Processes holding Steam's overlay module | Windows of the app |
| --- | --- | --- | --- | --- | --- | --- |
| Electron, unconstrained | Chrome/156.0.8078.159 | ANGLE (NVIDIA, NVIDIA GeForce RTX 5080 (0x00002C02) Direct3D11 vs_5_0 ps_5_0, D3D11) | enabled | enabled | 2 | Chrome_WidgetWin_1 |
| Tauri, unconstrained | Edg/159.0.4402.78 | ANGLE (NVIDIA, NVIDIA GeForce RTX 5080 (0x00002C02) Direct3D11 vs_5_0 ps_5_0, D3D11) | enabled | enabled | 3 | MonsterRealmOverlaySurface, Tao Thread Event Target, Tauri Window |
| Electron, low-end | Chrome/156.0.8078.159 | ANGLE (NVIDIA, NVIDIA GeForce RTX 5080 (0x00002C02) Direct3D11 vs_5_0 ps_5_0, D3D11) | enabled | enabled | 2 | Chrome_WidgetWin_1 |
| Tauri, low-end | Edg/159.0.4402.78 | ANGLE (NVIDIA, NVIDIA GeForce RTX 5080 (0x00002C02) Direct3D11 vs_5_0 ps_5_0, D3D11) | enabled | enabled | 3 | MonsterRealmOverlaySurface, Tao Thread Event Target, Tauri Window |
| Electron (vulkan), low-end | Chrome/156.0.8078.159 | ANGLE (NVIDIA, Vulkan 1.4.351 (NVIDIA NVIDIA GeForce RTX 5080 (0x00002C02)), NVIDIA) | enabled | unavailable_off | 2 | Chrome_WidgetWin_1 |

Both apps draw the page's WebGL 2 context through ANGLE on Direct3D 11 on the same GPU, with GPU
compositing and rasterization on. Electron has one window; it starts with `--in-process-gpu` and
`--disable-direct-composition`, the two switches the overlay needs, and Steam's overlay module is
in two of its processes and draws on the window's own swap chain. The Tauri app's page is drawn
by WebView2's processes, where the overlay cannot draw, so the app keeps a second window of its
own (`MonsterRealmOverlaySurface`, a Direct3D 11 swap chain) over the page for the overlay to draw
on.

The overlay was opened with Shift+Tab and closed with Shift+Tab in one start of each app under
each profile, after a click in the game window (every key and click synthesized, sent only while
the window in front was the app's). "Opened" and "closed" are the mean difference per colour
channel (0 to 255) between a capture of the window before the first Shift+Tab and one four
seconds after it, and one two seconds after the second. The frames are those the page drew from
the first Shift+Tab until the capture had been taken, a little over four seconds. Each row is one
start (`results/windows-overlay.jsonl`).

| Start | Opened | Animation frames while it was open | Window in front while open | Closed |
| --- | --- | --- | --- | --- |
| Electron, unconstrained | 58.76 | 612 | The game window | 0.12 |
| Tauri, unconstrained | 52.65 | 611 | The app's overlay surface | 0.13 |
| Electron, low-end | 58.72 | 611 | The game window | 0.13 |
| Tauri, low-end | 52.69 | 609 | The app's overlay surface | 0.12 |
| Electron through Vulkan, low-end | 0.02 | 24 | The game window | 0.02 |

Over both apps as they ship the overlay opens, the page goes on drawing at the display's rate
under it, and it closes, in the one start made under each profile. What a second window and swap chain cost the Tauri
app is inside its figures above and was not measured apart.

_Vulkan._ Electron with `--use-angle=vulkan` beside its two switches draws the page through
Vulkan with GPU compositing on (the last column of the first table, and of the table above): the
same frame time and CPU, 220 MiB of memory against 130, GPU rasterization unavailable, and 790 ms
to the first frame against 598. Steam's overlay does not work there, in the one start that
opened it (under the cap; none was made with no cap): Shift+Tab changes nothing on screen and the
page draws 24 frames while it is open, where it draws 611 through Direct3D. A start that followed a Vulkan start, of either app, painted its launcher about a
second late, so the Vulkan cell's rows come from a pass of their own (section 7). The Tauri app through
Vulkan was measured in the part above: WebView2 then composites in software. So neither app can
ship Vulkan on Windows today, and both draw through Direct3D 11.

**What works under each app (Windows).** Over every counted run and first start, both profiles
together; every start under each profile passed each check, so a profile's own count is its
starts in the last table of this part:

| Shell | Joined, the server holding one player | The walk moved the character | Menu opens on Escape | Menu closes on Escape | Still connected after the walk | Identities over its starts | Exited by itself when its windows closed |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Electron | 19 of 19 | 19 of 19 | 19 of 19 | 19 of 19 | 19 of 19 | 6 | 19 of 19 |
| Tauri | 14 of 14 | 14 of 14 | 14 of 14 | 14 of 14 | 14 of 14 | 5 | 14 of 14 |

An app keeps one identity for a profile directory: Electron's six are its four first starts, its
runs and its Vulkan runs, Tauri's five its four first starts and its runs. The Electron app in
every start is a packaged tree, Electron's own files with the app under `resources/app` and no
archive, and its main process loads the shared core's wasm from there on Windows and on Linux. Each app's own
Steamworks binding was asked, outside the app, for what neither app asks yet (`steamworks.js`
0.4.0 from Node, the `steamworks` crate 0.13.1 from a Rust program, Steam signed in under app id
480):

| Binding | Session ticket | Web API ticket | Steam Input | Controllers listed |
| --- | --- | --- | --- | --- |
| `steamworks.js` (Electron) | 234 bytes | 234 bytes | Started | 0 |
| `steamworks` crate (Tauri) | 234 bytes | 234 bytes | Started | 0 |

No controller was connected. The two programs print these lengths and counts and no row of them
is kept. The starts each cell made and how many the tables count:

| Cell | Starts made | Counted | Failed | Set aside |
| --- | --- | --- | --- | --- |
| Electron, unconstrained, first start | 2 | 2 | 0 | 0 |
| Tauri, unconstrained, first start | 2 | 2 | 0 | 0 |
| Electron, low-end, first start | 2 | 2 | 0 | 0 |
| Tauri, low-end, first start | 2 | 2 | 0 | 0 |
| Electron, unconstrained | 5 | 5 | 0 | 0 |
| Tauri, unconstrained | 5 | 5 | 0 | 0 |
| Electron, low-end | 5 | 5 | 0 | 0 |
| Tauri, low-end | 6 | 5 | 0 | 1 |
| Electron (vulkan), low-end | 5 | 5 | 0 | 0 |

The start set aside is one in which Windows did not bring the Tauri window in front when asked;
it was run again.

**Visuals (Windows).** Both apps give the page a client area of 1280 by 720 at a pixel ratio of 1
and the game a canvas of the same size. A capture of the screen where the game window's client
area is, taken once the world had settled in a first start of each app, differs between the apps
by a mean of 0.24 of 255 a colour channel with no cap (0.56% of pixels differ at all) and 0.30
under the cap (0.68%). Two first starts of Electron give the same capture exactly; two of Tauri
differ by 0.23, as much as the apps differ from each other. The page's own pixels, read through
the driver, differ between the apps by 0.24 and 0.29. On Linux the page's pixels differ between
the apps by 0.77 with no cap (1.1% of pixels) and 0.79 under the cap (1.2%), with the two engines
drawing in different ways (below). Each comparison is a line of `results/visuals.jsonl`; the
pictures are kept on the measuring machines.

**Linux.** WSL2 on the same machine, on a virtual display, where no GPU reaches either app. The
figures say what each engine does with no GPU and nothing of either app on a Linux machine that
has one.

| Measure | Electron, unconstrained (3 runs) | Tauri, unconstrained (3 runs) | Electron, low-end (3 runs) | Tauri, low-end (3 runs) |
| --- | --- | --- | --- | --- |
| Frame time, median (ms) | 16.70 (16.70 to 16.70) | 17.00 (17.00 to 17.00) | 16.70 (16.70 to 16.70) | 16.00 (16.00 to 16.00) |
| Frame time, 95th percentile (ms) | 16.80 (16.70 to 16.80) | 18.00 (18.00 to 18.00) | 16.70 (16.70 to 16.70) | 51.00 (51.00 to 53.00) |
| Longest frame (ms) | 16.8 (16.8 to 16.8) | 22.0 (20.0 to 24.0) | 16.8 (16.8 to 16.8) | 65.0 (65.0 to 70.0) |
| Frames longer than 33.3 ms | 0 (0 to 0) | 0 (0 to 0) | 0 (0 to 0) | 596 (594 to 597) |
| Frames a second | 60.0 (60.0 to 60.0) | 60.0 (60.0 to 60.0) | 60.0 (60.0 to 60.0) | 46.6 (44.3 to 46.8) |
| CPU, whole process tree (% of one processor) | 14.3 (14.1 to 14.7) | 245.7 (238.6 to 246.5) | 14.1 (14.0 to 14.4) | 98.6 (98.6 to 98.7) |
| CPU time a frame, whole process tree (ms) | 2.38 (2.34 to 2.46) | 40.93 (39.73 to 41.12) | 2.35 (2.33 to 2.39) | 21.19 (21.06 to 22.27) |
| CPU, the game page's main thread (% of one processor) | 7.2 (7.1 to 7.6) | not read | 7.2 (7.1 to 7.4) | not read |
| Memory, whole process tree (MiB) | 340 (340 to 341) | 449 (448 to 449) | 347 (344 to 347) | 447 (446 to 448) |
| Peak memory, whole process tree (MiB) | 186 (185 to 186) | 302 (301 to 329) | 180 (180 to 184) | 319 (313 to 319) |
| Start to the launcher painted (ms) | 264 (225 to 278) | 746 (721 to 754) | 386 (365 to 426) | 764 (756 to 766) |
| Join pressed to the game page painted (ms) | 93 (89 to 94) | 626 (626 to 672) | 153 (85 to 153) | 660 (626 to 673) |
| Start to first frame: the two above (ms) | 358 (314 to 371) | 1380 (1347 to 1418) | 518 (471 to 580) | 1416 (1392 to 1437) |
| Join pressed to the server holding the player (ms) | 200 (193 to 203) | 898 (883 to 933) | 360 (328 to 381) | 1179 (1142 to 1195) |

| Measure | Electron, unconstrained (2 runs) | Tauri, unconstrained (2 runs) | Electron, low-end (2 runs) | Tauri, low-end (2 runs) |
| --- | --- | --- | --- | --- |
| Start to the launcher painted (ms) | 258 (241 to 276) | 750 (743 to 757) | 382 (348 to 417) | 763 (744 to 782) |
| Join pressed to the game page painted (ms) | 86 (82 to 90) | 652 (632 to 672) | 148 (138 to 157) | 680 (674 to 686) |
| Start to first frame: the two above (ms) | 344 (332 to 357) | 1402 (1389 to 1415) | 530 (485 to 574) | 1443 (1430 to 1456) |
| Join pressed to the server holding the player (ms) | 212 (201 to 223) | 918 (897 to 938) | 378 (369 to 387) | 1201 (1199 to 1202) |

| Cell | Browser | WebGL 2 renderer the page reads | GPU compositing | GPU rasterization | Processes holding Steam's overlay module | Windows of the app |
| --- | --- | --- | --- | --- | --- | --- |
| Electron, unconstrained | Chrome/156.0.8078.159 | not read | disabled_software | disabled_software | not read | not read |
| Tauri, unconstrained | not read | Apple GPU | not read | not read | not read | not read |
| Electron, low-end | Chrome/156.0.8078.159 | not read | disabled_software | disabled_software | not read | not read |
| Tauri, low-end | not read | Apple GPU | not read | not read | not read | not read |

With no GPU the two engines take different paths, and the figures are those paths'. Chromium
refuses WebGL there (its feature status reads `webgl: disabled_off`), the client's canvas is then
a 2D canvas (the page's own report, in the rows), and the Electron app draws 60 frames a second
for 14% of a processor under either profile. WebKitGTK gives the page WebGL 2 on Mesa's software
rasterizer (WebKit masks the renderer's name as "Apple GPU"), and the Tauri app takes two and a
half processors to hold 60 frames a second with no cap; under the cap it reads the cap, draws 47
frames a second, and a frame in five takes longer than 33.3 ms (95th percentile 51 ms). The
backend table's "not read" cells follow from the two paths: the Electron page has no WebGL
context to name a renderer, the WebDriver the Tauri app is read through gives no GPU feature
status, and the Steam columns are Windows'. It holds
447 to 449 MiB against Electron's 340 to 347 (proportional set size), and shows its first frame
1.4 seconds after starting against 0.4 to 0.5. A Linux player whose GPU the engine does not use
gets these figures; with a GPU both engines would draw WebGL on it, which was not measured.
WebKit's frame clock reads whole milliseconds. Peak memory is what the kernel charged the app's
scope, which leaves out file pages an earlier start had already brought into memory, so it reads
below the sum of the processes' proportional sets.

| Shell | Joined, the server holding one player | The walk moved the character | Menu opens on Escape | Menu closes on Escape | Still connected after the walk | Identities over its starts | Exited by itself when its windows closed |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Electron | 10 of 10 | 10 of 10 | 10 of 10 | 10 of 10 | 10 of 10 | 5 | not read |
| Tauri | 10 of 10 | 10 of 10 | 10 of 10 | 10 of 10 | 10 of 10 | 5 | not read |

Every start under each profile passed each check. "Exited by itself" is not read on Linux: the
kit closes a window as its title bar would on Windows alone, and ends the scope here. Neither app
has a Steam client to talk to on this system; the Electron app's binding is in its tree for
Linux and the Tauri app links none there.

**macOS.** Neither app's macOS package was built or started, and nothing here is a macOS figure:
no job builds a macOS package (operator, claude-harness#425) and no Mac was at hand. What a
measurement there takes is in section 7.

**Not measured.** Any machine but this one: a slower processor, an integrated or older GPU
(the page drew on the RTX 5080 in every Windows start; the machine's integrated Radeon was not
selected), a 60 Hz display, a spinning disk, less than 1 GiB given to the app. A battle, a trade,
a crowd of players or any load but one player walking beside two standing characters. A session
longer than 60 seconds, so memory growth. The apps installed from their installers or started
from the Steam library. Power draw and battery life. The Steam Deck, Linux with a GPU, and Linux
under Steam. macOS. Windows 10, and a Windows without the WebView2 runtime. Each app's package
signed. The bundled server beside either app: the Electron app's is measured in section 4, and
the Tauri app starts none. The Electron app packed
into an archive. A click inside the open overlay (the earlier parts sent one, to the Tauri app
and to the Electron probe's shell). A Linux start of the Electron app on a GPU, which is what
would decide whether it passes its Vulkan switches there: the app passes none.

**The score.** Criteria 1 to 6 are `score.mjs`'s, from the Windows rows and sizes. Criteria 7 to
12 are a judge's, given this part with no score and no choice in it.

| Criterion | Weight | Electron | Tauri | E | T | S |
| --- | --- | --- | --- | --- | --- | --- |
| 1. Low-end: frame time, 95th percentile (ms) | 3 | 7.00 | 7.00 | 5 | 5 | 5 |
| 2. Low-end: CPU of the process tree (% of one processor) | 3 | 22.1 | 25.2 | 5 | 4 | 4 |
| 3. Low-end: memory of the process tree (MiB) | 3 | 130 | 151 | 5 | 4 | 4 |
| 4. Download: the app as one zstd level 19 stream (MiB) | 3 | 119.1 | 2.9 | 1 | 5 | 5 |
| 5. Low-end: start to first frame (ms) | 2 | 598 | 1092 | 5 | 3 | 3 |
| 6. No cap: the four figures of 1, 2, 3 and 5, their scores averaged | 1 | 7.00 / 21.7 / 143 / 426 | 7.00 / 26.2 / 155 / 583 | 5 | 5 | 5 |
| 7. What works under Steam on Windows | 3 | read | read | 3 | 3 | 3 |
| 8. Visuals | 1 | read | read | 5 | 5 | 5 |
| 9. The graphics backend on Windows | 1 | read | read | 3 | 3 | 3 |
| 10. Playable on Linux and macOS | 3 | read | read | 2 | 1 | 2 |
| 11. What the choice costs the work still to build and keep | 2 | read | read | 4 | 1 | 1 |
| 12. The engine the page runs on | 2 | read | read | 5 | 1 | 1 |
| Total, of 135 |  |  |  | 104 | 89 | 92 |

What decided each judged criterion, and what the judge named as open:

- _7, under Steam._ What was measured of the top anchor holds for both apps (the input the open
  overlay took in these starts is the Shift+Tab that closed it; no click was sent inside it), and
  each holds the overlay only through something the other does not need: Electron through
  `--disable-direct-composition`, which turns a drawing path off, Tauri through a surface of its
  own and a Shift+Tab its page relays. Both score 3, so the criterion separates nothing.
- _8, visuals._ The same canvas, and captures 0.24 and 0.30 apart against the anchor's 3.
- _9, the backend._ Both ship Direct3D 11 on the GPU. Vulkan breaks the overlay under Electron
  and composites in software under WebView2.
- _10, Linux and macOS._ For every design no macOS app was built, no engine was measured drawing
  on a Linux GPU, and no suite runs on macOS: three points off. The Tauri app also links no Steam
  binding outside Windows, a fourth.
- _11, the cost._ The slices still to build are written for an Electron main process, and under
  Electron change in their paths alone (4; 5 if paths every design owes do not count, 3 if an
  archive-packed app cannot load the shared core). Under Tauri the bundled server's child process
  and gate, the worlds and the sign-in hand-off move into the Rust process, more than three
  slices, and an overlay surface on Linux and macOS is work nobody has shown feasible (1; 2 if it
  is). The split design builds each of them twice and keeps two apps (1).
- _12, the engine._ Electron ships one Chromium, the one its desktop suite runs on (5). The Tauri
  app's suite has never run on WebView2 or on WKWebView (1), which holds for the split design's
  Windows half too (1; 3 once that suite passes on WebView2).

Of 135 points, Electron on every system scores 104, Tauri on every system scores 89, Tauri on Windows, Electron on Linux and macOS scores 92. The shell stays Electron.

What decides it is not a figure of the player's machine. The figures alone favour Tauri by two
points, 65 against 63 of 75: under the cap Electron leads on what runs (criteria 1, 2, 3 and 5:
55 points against 45, the Tauri app taking a seventh more CPU, a sixth more memory and nearly
twice as long to its first frame), and Tauri's download, a fortieth of Electron's, is worth 12 points more. The
readings turn it, and 14 of their 17 points between Electron and Tauri are criteria 11 and 12:
the small download is paid for with engines no suite here has run on, no Steam binding off
Windows, and the later slices built again in Rust. Those are the project's costs and a player's
risk of an engine nobody tested, not a measurement of a slower machine, and the entry in the
decision log says so.

How far the order holds:

- What the judge left open: at its worst for Electron and best for the others (criterion 11 at 3
  for Electron and 2 for Tauri, criterion 12 at 3 for the split design) the totals are 102, 91
  and 96.
- The rule's own reading of what is not measured: Electron's overlay on Linux and macOS is as
  unmeasured as Tauri's, and counted as work of unknown feasibility (criterion 11 at 1 for
  Electron too) the totals are 98, 89 and 92; with the judge's open points as well, 98, 91 and
  96. Electron stays first, by two points.
- Criterion 6: Tauri's four scores average 4.5, which goes up to 5; at 4 the totals are 104, 88
  and 91.
- Installed size is in no criterion; criterion 12 scores whose engine the page runs on, not its
  bytes. Had it been a seventh figure with the download's weight, the result would turn on what
  is counted. The app's own files (11.4 MiB against 362.5): 107, 104 and 107 of 150, a tie the
  rule gives to the split design. The files with the engine the app needs (1,154 MiB with the
  WebView2 runtime, which Windows 11 already carries): 119, 95 and 98. The part below sets both
  beside the other readings, and the first at lower weights too.

The choice therefore rests on the two readings, and it is one the operator can overrule on those
grounds without any figure here changing.

### The comparison questioned: size, memory, the overlay, a GPU under WSL and room to improve

The operator read the comparison above and asked for more before ruling (monster-realm#1081, comment
of 2026-12-24): count download and installed size; check that Electron's smaller memory figure, and
the other figures, were taken properly; whether either shell can carry the Steam overlay a better
way; why the Windows app drew on the machine's GPU and the Linux app under WSL did not, and whether
that can be mended; which app has more room to improve, read from the code, and whether moving code
to native Rust under Tauri would help; what a dedicated optimization pass would gain for each; and
what else should weigh. This part answers each in that order. It changes no choice: the decision
log's entry stands until the operator rules.

It is analysis, made on 2026-12-24 from the recorded rows
(`scripts/shell-compare/results/`), the code as it stands, and public sources (listed at the end of
this part, numbered, as read on that day). Nothing was started for it: no app, build, test or
measurement, on either system. Each figure and finding carries one of four marks:

- _measured_: a figure of the recorded runs or of an earlier part of this section. Every Windows
  figure is of the operator's Windows host (section 7, "The two apps compared"), one machine; every
  Linux figure is of the same machine's WSL2 system.
- _read_: what a line of code or a numbered source states. No run here checked it.
- _inferred_: reasoned from the two above; the sentence says from what.
- _unmeasured_: no figure exists. "What only a new measurement can settle", near the end, names the
  measurement.

| Question | Answer in short | Standing |
| --- | --- | --- |
| Download and installed size as criteria | The download already is one, at the highest weight. Installed size as a seventh figure leaves Electron first when the engine is counted with the files. Counting the app's own files, the result turns on the weight and on the reading taken of the judged criteria: of the 15 cells (three weights by five readings) Electron is first in 7 and the split design (Tauri on Windows alone) in 8. Counting a server binary in both, at weight 3, Electron is first under 2 readings and the split design under 3. Tauri on every system is first in none | Measured sizes; the server binary's row inferred; the rule for counting them postdates the figures |
| Was Electron's smaller memory measured properly | Yes: one counter over every process of each app. The Tauri app's seven processes held 22 MiB more private memory than Electron's three under the cap (11 with none), and more on the three other counters kept. Memory the two engines share with other programs is in neither figure | Measured; the shared part unmeasured |
| Were the other figures | Taken the same way for both. Frame time separates nothing on this machine; CPU and start-up favour Electron | Measured, one machine |
| A better way to carry the overlay | None found for either shell. Each ships the one route that worked in the starts made | Measured on Windows; other routes read or unmeasured |
| The GPU under WSL | The Linux runs were made on a virtual display inside WSL and drew in software; why Mesa gave no GPU there is not established. The parts WSL needs to offer its GPU are present on this system, untried, and a run on WSL's own display may reach the GPU through a translation layer; it would still not be a Linux GPU driver's figure | The rows measured; the cause inferred; the mend unmeasured |
| Room to improve, and native Rust | The page's main thread is under a fifth of each tree's CPU time and its script about a tenth, and its rules already are Rust. Moving the rules out of the page saves under one point of a processor at most. The Tauri app has more to gain in start-up and CPU; the Electron app in size, where no trim changes its score while the app's own files are what is counted | Read from the code; sizes inferred; gains unmeasured |
| What an optimization pass could gain | For Tauri: start-up under a cap and perhaps some CPU, at most 5 of the rule's 135 points by the changes named, and nothing in memory. For Electron: a somewhat smaller download and installed size, and no score. A lower frame rate in the client would cut CPU under either shell and is a decision of its own | Inferred; every size unmeasured |
| What else should weigh | Who updates the engine; Steam Linux Runtime 3 has no WebKitGTK; no shipped Tauri game on Steam was found; the bundled server narrows both the size and the memory gap | Read; two items inferred |

#### Download and installed size as criteria

The download is already a criterion: criterion 4, at weight 3, the highest the rule gives. Electron
scores 1 and Tauri 5 there (119.1 MiB against 2.9), 12 points apart, the most one criterion of that
weight can put between two apps (measured). It is why the figures alone favour Tauri by two points.
Installed size has no criterion of its own. Criterion 4 states it beside the download, to weigh
under criterion 12, and criterion 12, a judged one, scores whose engine the page runs on and not its
bytes (above). The scoring from documentation at the head of this section counted "Installer and
memory size" once, at weight 1.

What follows adds installed size as a seventh figure, scored by the rule's own ratio (`ratioScore`,
`scripts/shell-compare/score.mjs:42`) and kept outside the tie-break's sum over criteria 1 to 5.
Counted inside that sum, every cell below names the same design. The two size figures are one fact
counted twice, that Electron carries its own browser: both ratios are above 30 to 1 and both score 1
and 5. With installed size at weight 3, size would hold 6 of the rule's 30 points of weight, where
the download holds 3 of 27. Three things installed size could count (measured sizes,
`results/sizes-windows.jsonl`; the last row adds a planned file):

| What installed size counts | Electron (MiB) | Tauri (MiB) | Electron over Tauri | Electron scores | Tauri scores |
| --- | --- | --- | --- | --- | --- |
| The app's own files | 362.5 | 11.4 | 31.86 | 1 | 5 |
| The files and the engine on the measuring machine's disk | 362.5 | 1154.4 | 0.31 | 5 | 2 |
| The files and a 127 MiB server binary in both | 489.5 | 138.4 | 3.54 | 2 | 5 |

- _The app's own files_: what installing the game adds to a disk that already holds the engine,
  as every Windows 11 disk does (read: source 10).
- _With the engine_: the WebView2 runtime as it stood on the measuring machine, 1,143.0 MiB in 921
  files (measured). The runtime is shared by every WebView2 program on the machine, and on
  eligible systems its files are hard links to Microsoft Edge's when the two are one version (read:
  source 10). Whether they were on that disk was not read, so the figure may count bytes the disk
  holds once.
- _With a server binary_: both apps are to carry the game's server so that a player can host a
  world, and neither does yet. 127 MiB is the figure the scoring at the head of this section gives
  for the server binary, whichever shell carries it; it does not say which system's binary that is,
  and no Windows binary was measured. The row is _inferred_, and it has no download counterpart,
  because the binary's compressed size is unmeasured.

The totals, each cell Electron on every system, Tauri on every system, the split design, and in
brackets the design the rule names. The columns are the readings of the judged criteria that "How
far the order holds" above states:

| Installed size as a criterion | As scored | The judge's open points | An overlay off Windows as unknown work for Electron too | Those two together | Criterion 6 at 4 for Tauri |
| --- | --- | --- | --- | --- | --- |
| Not a criterion (the rule as recorded), of 135 | 104, 89, 92 (E) | 102, 91, 96 (E) | 98, 89, 92 (E) | 98, 91, 96 (E) | 104, 88, 91 (E) |
| The app's own files, weight 1, of 140 | 105, 94, 97 (E) | 103, 96, 101 (E) | 99, 94, 97 (E) | 99, 96, 101 (S) | 105, 93, 96 (E) |
| The app's own files, weight 2, of 145 | 106, 99, 102 (E) | 104, 101, 106 (S) | 100, 99, 102 (S) | 100, 101, 106 (S) | 106, 98, 101 (E) |
| The app's own files, weight 3, of 150 | 107, 104, 107 (S, by the tie-break) | 105, 106, 111 (S) | 101, 104, 107 (S) | 101, 106, 111 (S) | 107, 103, 106 (E) |
| With the engine on that disk, weight 3, of 150 | 119, 95, 98 (E) | 117, 97, 102 (E) | 113, 95, 98 (E) | 113, 97, 102 (E) | 119, 94, 97 (E) |
| With a 127 MiB server binary in both, weight 3, of 150 | 110, 104, 107 (E) | 108, 106, 111 (S) | 104, 104, 107 (S) | 104, 106, 111 (S) | 110, 103, 106 (E) |

Whether the verdict changes (the totals are arithmetic on measured figures and recorded judged
scores; the choice among the rows is no figure's to make):

- **Not counted, or counted with the engine: no.** Electron is first under every reading.
- **The app's own files: it depends on the weight and the reading.** Installed size scores Electron
  1 and Tauri 5 (362.5 MiB against 11.4), which moves 4, 8 or 12 points toward the two Tauri designs
  at weight 1, 2 or 3. Electron leads the split design by 12 as scored, so weight 3 closes the gap
  exactly: 107, 104 and 107, and the rule's tie-break (the sum over criteria 1 to 5, 58 against 60)
  names the split design. At weight 2 Electron stays first as scored (106, 99, 102) and the split
  design is first under each of the three harder readings of the judged criteria. At weight 1
  Electron stays first unless both harder readings are taken together. With criterion 6 at 4 for
  Tauri, Electron is first at every weight.
- **With the server binary in both: it depends on the reading** (the row is inferred). Electron
  stays first as scored (110, 104, 107) and with criterion 6 at 4 for Tauri, and the split design is
  first under each of the three harder readings. The same 127 MiB in each app brings the ratio from
  31.86 to 3.54 and Electron's score from 1 to 2.
- **Tauri on every system is first in no cell.** It stands 3 or 5 points behind the split design
  throughout, by criterion 10 and, in two readings, criteria 11 and 12.

The comparison's own rule predates its counted runs. This one does not: every row above was written
with the figures in view, so the grid shows what each choice gives and makes none. As one outside
reading, a separate model session with no part in the measuring (2026-12-24) scored six ways of
counting on a rubric written before it was asked: fidelity to the player's disk, 3; resting on
measured figures, 2; proportion beside the rule's other weights, 2; meaning the same on every
system, 1; of 40, a tie going to the higher score on the first of those, then on the second. It was
given the sizes, the public facts of this part and one sentence of the operator's comment, that
counting size "would shift the verdict slightly towards Tauri", and its scores for proportion lean
on that word; it was given no total. Its scores are a model's judgement, kept in no file of the
repository, and they decide nothing. It placed the app's own files at weight 2 first (31). The same
files at weight 3, at weight 1, and folded into criterion 4 as the mean of the two size scores stood
level at 29 and on both tie-breaks. The server binary's row scored 25 and the engine's row last, 18:
it charges the game for a runtime Windows carries and other programs share. Folding installed size
into criterion 4 changes no total, because both size scores are 1 and 5. The session's order rests
on its reading of proportion, which no figure decides, and it names what would change it: players'
free disk measured and found short would put weight 3 first, and a Tauri build that must carry its
own engine on Linux (below) would call for a rule that counts the engine where the app must carry
it.

What the two size figures do not show:

- _What Steam delivers._ Steam cuts each file into chunks of about 1 MB, compresses them, and on an
  update sends the chunks that changed (read: source 4). A player's download through Steam is
  neither the tree nor the single stream measured here (unmeasured).
- _Updates._ Electron supports its latest three major versions and releases one every eight weeks
  (read: source 17), so keeping the engine patched means shipping a new Electron several times a
  year, each a new copy of the tree's largest files. What Steam's chunking saves of that is
  unmeasured. The Tauri app is 11.4 MiB in all, and its engine is updated by the system.
- _A Windows without the runtime._ The Tauri configuration names no install mode (above), and
  Tauri's default fetches Microsoft's installer when the runtime is absent (read: source 16).
  Windows 11 carries the runtime and Microsoft states that most Windows 10 machines have it (read:
  source 10). WebView2 is not among the redistributables Steam installs for a game, though a Steam
  install script can run an installer at first launch (read: source 4). None of this was tried.
- _Linux under Steam._ The package list of Steam Linux Runtime 3 ("sniper"), a container Steam
  runs Linux games in, has 662 packages and none of WebKitGTK or JavaScriptCore; it lists GTK 3
  (read: source 6; Steam's older runtimes were not read). The Tauri app's `.deb` depends on
  `libwebkit2gtk-4.1-0` (above). So a Tauri Linux build started in that container would not find
  its engine unless the game carried it (inferred; no start was made there). On this system the
  two libraries are 121 MiB (measured), against a Tauri app of 14.2 MiB and an Electron app of
  279.2 MiB; what a carried WebKitGTK and its own dependencies add is unmeasured.

#### How the memory figures were counted

**The counter.** On Windows the kit starts the app suspended inside a job object and lets it run
(`scripts/shell-compare/win/helper.ps1:106-123`); the job's limit flags (`helper.ps1:110-113`) grant
no leave to break away, so every process the app starts stays in it (read). A reading lists the
job's processes and takes each one's `PrivateWorkingSetSize` from `GetProcessMemoryInfo`
(`helper.ps1:160-167`, `:304-317`) and sums them (`helper.ps1:332`). A start's figure is the median
of seven readings ten seconds apart (`measure.mjs:299-336`), and a cell is the median of five
starts. The same code reads both apps. Private working set is the memory a process holds in physical
memory that no other process can share; it is the figure Task Manager shows as a process's memory
(read: the kit's own note, `platform-win.mjs:138-141`; source 8 names the counter and does not
define it).

**The processes** (measured: `results/windows.jsonl`, the five counted starts of each cell). A row
keeps each process's memory at the start's last reading, so the first seven rows are that one
reading, the median of five starts with the lowest and highest in brackets. They do not sum to the
scored figure, which is the median of seven readings of the whole tree:

| What is counted | Electron, unconstrained | Tauri, unconstrained | Electron, low-end | Tauri, low-end |
| --- | --- | --- | --- | --- |
| Processes in the tree | 3 (3 to 3) | 7 (7 to 7) | 3 (3 to 3) | 7 (7 to 7) |
| The app's own process | 71.1 (69.4 to 72.4) | 32.8 (32.1 to 33.0) | 68.6 (66.7 to 71.2) | 31.7 (31.5 to 31.9) |
| WebView2's browser process | none | 31.0 (30.3 to 31.4) | none | 31.6 (31.4 to 31.9) |
| GPU process | none | 30.1 (30.0 to 30.2) | none | 29.9 (29.8 to 30.2) |
| Renderer | 62.3 (61.7 to 65.2) | 44.1 (40.9 to 45.0) | 44.8 (39.9 to 59.1) | 41.6 (36.8 to 43.5) |
| Utility processes, together | 8.2 (8.1 to 8.3) | 10.9 (10.9 to 11.1) | 7.9 (7.9 to 8.0) | 10.8 (10.7 to 11.0) |
| Crash handler | none | 2.0 (2.0 to 2.0) | none | 2.0 (1.9 to 2.0) |
| Every process, at that last reading | 141.5 (140.3 to 144.7) | 149.5 (146.9 to 152.5) | 121.8 (114.5 to 135.7) | 147.4 (143.0 to 149.4) |
| The tree as scored: the median of seven readings | 143 (142 to 148) | 155 (153 to 156) | 130 (125 to 138) | 151 (150 to 154) |
| Working set, summed over the processes | 431 (428 to 440) | 560 (558 to 567) | 418 (414 to 430) | 563 (560 to 565) |
| Committed | 332 (329 to 338) | 361 (357 to 364) | 317 (309 to 328) | 356 (354 to 359) |
| Peak committed, by the job | 346 (346 to 354) | 382 (380 to 383) | 342 (339 to 349) | 382 (376 to 385) |

- **Electron's figure counts three processes**: the app's own process, which is Electron's main
  process with the browser's work, Node and, under `--in-process-gpu`
  (`desktop/electron/src/switches.ts:12`), the GPU's work in it; one renderer, the game page; one
  utility process.
- **Tauri's figure counts seven**: the app's own Rust process and the six processes WebView2
  starts for it, a browser process, a GPU process, one renderer, two utility processes and a crash
  handler. All six are inside the job in every counted start.
- **WebView2's shared runtime.** What WebView2 shares between programs is its files on disk. Its
  processes belong to one browser process tied to one user data folder (read: source 9), and the
  app gives its windows a folder of its own (`desktop/tauri/src-tauri/src/main.rs:247`), so the
  group is this app's alone and is the six counted.
- **Counted alike: yes.** One counter and one rule for which processes belong. No listed process
  went unread (`memoryUnread` is 0 in each of the 37 rows of `results/windows.jsonl`); a process
  that ended between a listing and its reading would be missed, and every counted start's last
  reading holds the same three and seven. In both apps the launcher's window is closed once the game
  page has loaded (`desktop/electron/src/main.ts:219-221`, `main.rs:283-285`), so each last reading
  holds one renderer.

Under both profiles the three Tauri processes that do what Electron's one process does (the app, the
browser, the GPU) hold 93 to 94 MiB against Electron's 69 to 71, and Tauri's second utility process
and its crash handler add about 5 MiB. Electron's renderer is the larger with no cap, by 18 MiB
(62.3 against 44.1). Under the cap the medians are 3 MiB apart (44.8 against 41.6) and the starts'
ranges overlap. So what Tauri holds more is the price of more processes, each with its own overhead,
and not of the page, which costs Electron more with no cap and about the same under it (inferred
from the table). With no cap the two nearly cancel: the scored figures are 143 and 155 MiB, within a
tenth of each other, which the rule would score 5 for both. Criterion 3 reads the capped figures,
130 against 151, and it is there that Electron scores 5 and Tauri 4 (measured). Why Electron's
renderer holds less under the cap is unmeasured. The Tauri app's own process, 32 MiB, also holds
Steam's client library and the Direct3D device of its overlay surface
(`desktop/tauri/src-tauri/src/overlay.rs:124-128`, `:481`); how much of the 32 MiB they are is
unmeasured.

**What neither figure counts.**

- _Memory other processes can share_, the engine's own code among it. The summed working set
  counts it, once for every process that maps it, and committed memory and the job's peak count
  what each tree has reserved: all three read higher for Tauri (the last three rows). So Electron's
  lead does not come from the choice of counter.
- _What the system already holds._ Electron's Chromium is in memory for this app alone. WebView2's
  files are Edge's when the versions match, and Microsoft states that with Edge running the
  binaries WebView2 needs are in memory already (read: source 11). On such a machine the Tauri
  app's real cost to the system is lower than its summed working set, and how its private figure
  compares is unchanged. By how much is unmeasured: a sum over processes cannot say which pages are
  held once.
- _The GPU's own memory._ No counter read it. The Tauri app holds a second swap chain of the game
  window's size for the overlay (`overlay.rs:457-481`).
- _Steam's overlay interface process_, which Steam starts beside each app and owns.

**Why Electron is not the larger here**, where the usual criticism says it should be:

- On Windows both are Chromium. The Electron page ran on Chrome 156 and the Tauri page on Edge
  WebView2 159 (measured), which is Chromium in more processes. Tauri's own benchmark reads peak
  memory with `time -v` on GitHub Actions runners, a tool that reports the largest process's peak
  and not a tree's sum (inferred from the tool), and it warns of its timings that results from
  different systems are not directly comparable. On Tauri's tracker one reply says of those figures
  that they need a good handful of salt, a user reports Tauri on WebView2 at about Electron's
  memory, and another that such a comparison sets WebKit against Chromium (read: source 14; all
  three are users' reports).
- This Electron app runs three processes because the overlay needs the GPU in the main process;
  without the switch Electron has a GPU process of its own (b0 above). WebView2's GPU process holds
  30 MiB (the table), which is about what a separate one would add to Electron (inferred).
- The measured app is small: one window and a main process of 223 lines
  (`desktop/electron/src/main.ts`; with the bundled host of section 4 and its worlds the main
  process is five files of about 3,100 lines). What a larger Electron app holds says little about
  this one (inferred).

**Limits.** One machine, 60-second starts, one scene with three characters. No growth over a long
session was measured. On Linux the figure is proportional set size, each shared page divided among
the processes that map it (`scripts/shell-compare/platform-linux.mjs:187-199`), with both engines
drawing in software: Electron's main process holds about 165 MiB, its renderer 102, three zygote
processes 38 and a utility process 30; the Tauri app's process holds about 100, WebKit's web
process 325 and its network process 24 (measured: `results/linux.jsonl`, last readings). WebKit's
web process is where the software drawing of WebGL happens, so those say nothing of a Linux machine
with a GPU. And with the bundled server beside either app, the server, started directly, holds 156
to 192 MiB at the end of a window (section 4, first table; on Linux, resident memory): a 22 MiB
difference between the shells is then a small part of what the game holds (inferred: two systems
and two counters).

#### Whether the other figures were taken properly

- _Frame time_ is the interval between the game page's own animation frames, read the same way in
  both apps (measured). Both drew every frame of a 144 Hz display under both profiles, so criterion
  1 scores both 5 and separates nothing. Neither app came near either cap, and the profile leaves
  the GPU as it is, an RTX 5080. The figure does not say which app would drop frames first on a
  weaker GPU (unmeasured).
- _CPU_ is the processor cycles the kernel charged each process's threads
  (`helper.ps1:160-167`, `platform-win.mjs:126-134`). The job's own CPU time misreads work done in
  short bursts, and section 7 records the cross-check that led to cycles. Electron's tree took
  22.1% of a processor under the cap and Tauri's 25.2% (measured). The kit read each process's
  cycles and kept their sum, so which process holds the three points is unmeasured.
- _Start to first frame_ under the cap is 598 ms against 1,092 (measured). The launcher paints
  148 ms later under Tauri (487 against 635) and the game page 314 ms later (112 against 426). Four
  of Tauri's five capped starts took 425 to 463 ms from Enter to the game page's paint and one took
  155; with no cap the two apps are 31 ms apart there (97 against 128). So the cap, four
  processors with one processor's time, is what stretches the Tauri app's second window (inferred).
- _The profile_ withholds this machine's processors and memory and does not slow them (above). The
  order of the two apps on a slower processor is unmeasured.
- _Size_ is the bytes of every plain file under each app's directory, and those files read in name
  order as one zstd level 19 stream (`scripts/shell-compare/sizes.mjs:14`, `:24`), the same for both
  apps (measured). The Electron tree is Electron's whole distribution with nothing trimmed
  (`packageElectron`, `desktop/electron/package.mjs`), so its two figures are those of an app no one has slimmed; "What
  an optimization pass could gain" sizes the trim. Neither figure is what Steam delivers (above).

The figures are sound for what they are: one machine, both apps read by one kit. They support
"Electron is a little lighter and starts sooner on this machine under the cap". They do not support
a statement about a weaker machine.

#### The Steam overlay under each shell

Steam's overlay hooks into a game started from Steam, and Steam must be initialised before the game
makes its Direct3D or OpenGL device; it supports Direct3D 7 to 12, OpenGL, Metal and Vulkan and is
not active in a game drawn in software (read: source 1). A web page is drawn by a browser's GPU
code. In the starts above the overlay opened, took input and closed only where that code, or a
surface of the app's own, was in the process that had initialised Steam and owns the window
(measured: e01 against e02, e09 and e12; f01 to f10 against t01 to t16). With the code in another
process that held Steam's module it worked in part (e16 to e18).

**Electron.**

- _What ships_: `--in-process-gpu` and `--disable-direct-composition`, set by the app
  (`switches.ts:12`) and again by the binding's `electronEnableSteamOverlay()`
  (`desktop/electron/src/steam.ts:39`). The overlay opens, takes a click and closes (measured, e01
  to e07 above and the comparison's overlay starts).
- _Its cost_: the GPU code runs as a thread of the main process (read: source 18), the process that
  holds Node and that Chromium's sandbox does not cover (read: source 17). A fault in that code ends
  the app where a separate GPU process would be started again (inferred). No start of the comparison
  ended that way: 19 of 19 finished (measured).
- _`--disable-gpu-sandbox` in place of `--in-process-gpu`_: partial. The overlay opens through the
  API and not on Shift+Tab, and a click does not close it (measured, e16 to e18).
- _Offscreen rendering_: Electron can deliver each frame of a page as a shared GPU texture, for
  which it says a native module is needed and which it marks experimental (read: source 17). Such a
  module could present the texture on a swap chain of its own (inferred). No project using it for
  the Steam overlay was found, and it adds the native module, the forwarding of every key and click
  to the page, and a hand-over of each frame (unmeasured).
- _The binding's invalidation_: the call also redraws, 60 times a second, each window that is not
  painting (above). The two switches without the call gave the same overlay (e10), as did the call
  with the redraw off (e03), one start each of the probe's shell. The app could pass `true`.
  During play the page paints every frame, so the gain is likely nothing there (inferred).

**Tauri.**

- _What ships_: the app's own transparent window with a Direct3D 11 swap chain over the page, and
  a Shift+Tab the page relays (measured, f01 to f10 above). WebView2 makes no Direct3D device in
  the host's process and uses none of the host's, by Microsoft's account (read: source 13), which
  is why arguments to WebView2 alone gave no working overlay (measured, t01 to t16).
- _The same route elsewhere_: a community plugin, `tauri-steam-overlay-surface`, takes the same
  route, a transparent click-through window with a swap chain, for Windows alone (read: source
  20). Tauri's own issue on the overlay is closed as not planned (read: source 14).
- _Composition hosting_: WebView2 can draw into a visual the host composes, in place of a window
  of its own. `wry` uses the windowed controller, and a maintainer wrote in 2024 that it could not
  use the composition one while it supported Windows 7 (read: source 15). Whether a host that
  composes the page on its own swap chain would carry the overlay without the second window is
  unmeasured, and would mean a change to `wry` or a webview layer of the project's own.
- _Its cost_: a second swap chain cleared and presented at every refresh
  (`overlay.rs:348-366`, `:566`), and a keyboard hand-over the app must get right, which took four
  builds (section 7). What the surface costs apart from the app is unmeasured.

**Either shell, off Windows.** Unmeasured. On Linux, Valve's documentation gives preloading the
overlay's library as the way to get the overlay in a game started outside Steam (read: source 1).
Reports on the Electron binding's tracker have the overlay failing on Linux and macOS, or drawing
while clicks pass to the app under it (read: source 19; users' reports). Nothing was found on the
overlay over WebKitGTK. In the Steam Deck's Gaming Mode the compositor's source treats Steam's own
windows apart and stacks overlay windows above the game's (read: source 7, of which a part was
read), so Steam's menus there may not depend on the injected overlay at all (inferred; unmeasured).

**What needs the overlay.** A purchase made in the game opens its approval dialog in the overlay,
and a purchase made on the web does without it (read: source 3). The other features were not found
stated either way.

**A better way.** None was found. Each app ships the one route that opened, took input and closed
in the starts made. The alternatives are, for Electron, a larger build of unknown result
(offscreen rendering), and for Tauri, a change beneath the app (composition hosting). The one
improvement in reach is to the Tauri surface's cost, below.

#### The GPU under WSL

**What was recorded.** In the Linux rows the Electron app's GPU device is Mesa's `llvmpipe`, a
software rasterizer; Chromium's feature status reads `webgl: disabled_off` and `gpu_compositing:
disabled_software`; the game's canvas is a 2D one. The Tauri rows read a WebGL 2 context whose
renderer WebKit masks, at 2.5 processors for 60 frames a second (measured:
`results/linux.jsonl`).

**The cause.** The kit's Linux starts ran on a virtual X display (`xvfb-run`; section 7). Xvfb
emulates a framebuffer in memory for machines with no display hardware (read: source 22). The
Windows app ran on the real desktop, where Chromium reaches the RTX 5080 through Direct3D 11
(measured). So the two systems' runs differ in the display they were made on, and on the virtual one
Mesa gave its software rasterizer, the device the Electron row names (measured). Why it gave no
other is inferred and not established: under WSL the GPU is reached through Mesa's `d3d12` driver
and `/dev/dxg`, not through an X server's own driver, and no row records whether that driver was
tried on the virtual display and refused, or was not tried. That the Tauri app's WebGL ran on the
same rasterizer follows from its CPU figure and is not shown by its row, whose renderer is masked.
Nothing recorded points at either app. Untested of the apps' own are the Electron app's Linux
switches on a display that has a GPU (below).

**What WSL offers.** WSL2 passes the host's GPU to Linux through a paravirtual device, `/dev/dxg`.
Mesa's `d3d12` driver gives OpenGL on top of it, and WSL's own display server (WSLg) shows the
windows (read: source 21). On WSLg's display a program's OpenGL renderer reads `D3D12 (<the
adapter's name>)`. On a machine with two adapters Mesa takes the integrated one unless
`MESA_D3D12_DEFAULT_ADAPTER_NAME` names the other (read: source 21); this machine has two. The parts
are on this system: `/dev/dxg`, WSL's Direct3D 12 libraries under `/usr/lib/wsl/lib`, and Mesa
25.2.8, whose library holds the `d3d12` driver (read from the file system on 2026-12-24; nothing was
started).

**Whether it can be mended.** In part, and nothing of it was tried:

- A start on WSLg's display with `MESA_D3D12_DEFAULT_ADAPTER_NAME=NVIDIA` would offer both apps
  OpenGL on the RTX 5080 (inferred).
- Whether each engine then takes it is unmeasured. Users report Mesa falling back to its software
  rasterizer on WSLg, and Chrome failing there unless its GPU acceleration is off (read: source 21;
  users' reports). The Electron app starts with `--ozone-platform=x11` and `--in-process-gpu` on
  Linux (`switches.ts:12-13`), a combination with no report found for or against. Nothing was found
  on WebKitGTK's WebGL under WSLg.
- Vulkan is a separate driver (`dzn`) that the system's Mesa may not carry (read: source 21;
  users' reports).
- What it would measure is OpenGL translated to Direct3D 12 across the virtual machine's boundary,
  with each frame copied through system memory to the compositor (read: source 21). That is not a
  Linux GPU driver. It would show whether each app uses a GPU when one is offered. It would not
  give the frame time or CPU of a Linux machine.
- The Linux figure this section lacks needs a Linux machine with a GPU, or a Steam Deck.

#### Room to improve, read from the code

**Where the time goes** (under the cap, at 144 frames a second). Electron's tree takes 22.1% of a
processor, of which the game page's main thread is 4.1% and its script 2.3%. Tauri's takes 25.2%,
4.2% and 2.2% (measured). So the page's main thread is under a fifth of each tree's CPU time and its
script about a tenth. The rest is in the tree's other threads and processes. The kit kept their sum
alone, so how it splits between the engine's compositing and presenting and each app's own code is
unmeasured; that most of it is the engine drawing 144 frames a second is inferred from how little
each app's own code does, next.

**What each shell's own code does while the game runs** (read).

- _Electron_: nothing every frame. The main process serves files, answers three bridge calls and
  holds Steam (`desktop/electron/src/main.ts`); for a world it hosts it also carries the page's
  connection to the host through the gate (`hostGate.ts`), which these measurements did not
  include. The binding's 60-a-second redraw touches only windows that are not painting.
- _Tauri_: a thread that clears and presents the overlay surface at every refresh of the display
  (`overlay.rs:348-366`, `:566`), 144 times a second here whatever the page does, and a thread that
  runs Steam's callbacks every 16 ms (`overlay.rs:124-128`).

**Moving code to native Rust under Tauri.**

- The game's rules are Rust already, compiled to WebAssembly and called inside the page. The page
  also holds PixiJS, which issues the WebGL calls, and the server connection.
- Native Rust under Tauri runs in the app's process, not the page's. A call from the page is a
  message, JSON unless the app sends raw bytes, answered through a promise (read: source 16). So the
  answer never arrives within the call; whether it arrives within a frame, 6.9 ms here, is
  unmeasured. A Tauri maintainer writes that the call carries a delay which, with the system's
  webviews, they believe cannot be improved much further (read: source 16).
- The most there is to gain is the page's script time, 2.2% of a processor. A 2019 study measured
  WebAssembly running 45% to 55% slower than native code (read: source 23), which is native code
  taking about a third less time. So moving every rule out of the page would save under one point
  of a processor and add a message in each direction (inferred).
- A renderer in native Rust would remove the engine's share, the large one. It would be a second
  renderer in place of the client's, not a port: the decision log's ground for a shell is that it
  hosts the unchanged client. `wry` has an example of a native surface with a webview as a child
  window, and that example refuses Wayland (read: source 15).
- Electron has the same boundary. It lists native modules in the renderer as incompatible with its
  sandbox, and shows them loaded in the main process (read: source 17); this app's windows are
  sandboxed (`desktop/electron/src/windows.ts:25`). So as each app is set up, native code runs
  outside the page's frame under either shell (inferred).

So native Rust is not where either app's headroom is (inferred from the five points above).

**Which app has more room** (inferred from the code read above).

- _In what runs_: Tauri. It has work of its own every frame that could stop, and a second window
  whose making is on the path to the first frame. Electron has neither.
- _In what is downloaded and installed_: Electron, in bytes. Its tree is Electron's whole
  distribution, copied (`packageElectron`, `desktop/electron/package.mjs`).
- _In memory_: little in either. Tauri cannot shed WebView2's processes, and Electron is already
  at three.

#### What an optimization pass could gain

Every size below is an estimate with its ground stated; none is a measurement.

**The Tauri app.**

| Change | Where | Direction | Rough size | Ground |
| --- | --- | --- | --- | --- |
| Present the overlay surface only while the overlay is open or Steam asks for a frame | `overlay.rs:348-366`, `:566` | CPU and GPU work down | The surface thread's own CPU, which is unmeasured; the two trees are 3.0 points apart | Read: Steam has a call for apps that draw on demand, `BOverlayNeedsPresent` (source 2). The `steamworks` crate 0.13.1 wraps `IsOverlayEnabled` (its `src/utils.rs:146`) and not that call; `steamworks-sys` exports it. Whether Steam keeps its overlay attached to a surface that stops presenting is unmeasured |
| Have the game's window made before Enter, or show the game in the launcher's window | `main.rs:270-292` | Start to first frame down under a CPU cap | Up to about 300 ms of the 1,092: the 314 ms by which its game page paints later than Electron's under the cap. With no cap that gap is 31 ms | Measured gap, inferred cause. Microsoft names process start as WebView2's cold-start cost (source 11). Each world's policy is fixed for its window's life, which a reused window must keep |
| Size settings in the release profile | `desktop/tauri/src-tauri/Cargo.toml:65-66` sets `overflow-checks` alone | Files and download down | A few MiB of 11.4 at most; no score moves, both sizes score 5 | Read: Tauri's size guide lists `codegen-units = 1`, `lto`, `opt-level = "s"`, `panic = "abort"`, `strip` (source 16). `panic = "abort"` ends the app where a thread's panic is survived today |
| Fewer WebView2 processes | None | None | None | Read: the process model is Microsoft Edge's, and Microsoft tells production apps not to pass browser flags (sources 9, 12) |
| WebKitGTK's drawing path on Linux | The app sets none | Unknown | Unknown | Read: Tauri's own guide says a WebGL 2 context is made there even when a software rasterizer or a slow presentation path backs it, and that WebKitGTK masks the renderer's name (source 16). Unmeasured without a GPU |

**The Electron app.**

| Change | Where | Direction | Rough size | Ground |
| --- | --- | --- | --- | --- |
| Trim the distribution: locale files for languages the game lacks, the software Vulkan files | `packageElectron` (`desktop/electron/package.mjs`) copies all of `electron/dist` and removes the sample app alone | Installed size and download down | Tens of MiB of 362.5; unmeasured | One public report puts the locale files at 33 MB of a 241 MB build, about a seventh (read: source 25; a user's report, its Electron version not given). The licence file, 8.6 MB there, is left out: whether the components' licences let it go was not read. No published floor was found. Each removal has a behaviour to check |
| Pack the app's files into an archive | `desktop/electron/package.mjs` | Start down a little | Small; start is 426 ms with no cap already. No saving in size is stated | Read: Electron says an archive improves the reading of files and eases long paths on Windows (source 17). The main process reads its wasm file and loads its native module from disk, which an archive must leave outside |
| Clear the application menu before the app is ready | `main.ts:541` clears it after | Start down | Small; Electron gives no figure | Read: Electron's performance guide (source 17) |
| Pass `true` to the binding's overlay call | `steam.ts:39`, and the interface at `steam.ts:20` | CPU down while a page is not painting | Likely nothing during play | Measured in the probe (e03, e10: one start each); the gain unmeasured |
| A separate GPU process | None | None | None | Measured: the overlay needs the GPU in the main process (e02, e09, e12; e16 to e18 in part) |

**Both apps, in the client.** The client draws once for every animation frame
(`client/src/main.ts:1263`, `client/src/render/world.ts:43-45`), so on a 144 Hz display it draws
144 times a second, at 1.54 ms of CPU time a frame for Electron's tree and 1.75 ms for Tauri's
(measured, under the cap). A client that drew 60 times a second there would cut the work that
follows the page's frames by up to 58% (inferred). The Tauri app's surface thread presents at the
display's rate whatever the page does, so its saving would be the smaller (inferred). On a 60 Hz
display the same cost a frame would read about 9% of a processor for Electron and 10.5% for Tauri,
if the cost of a frame does not change with the rate (inferred, unmeasured). This is a change to
what a player sees, the same under either shell, and a decision of its own.

**What a pass could move in the score.** Tauri scores 4 on CPU, 4 on memory and 3 on start (criteria
2, 3 and 5, at weights 3, 3 and 2), so the most a Tauri pass can earn under the rule is a 5 on each:
10 points. A 5 is a figure within a tenth of Electron's: CPU at or below 24.35% of a processor, 0.8
points less than measured; memory at or below 142.48 MiB, 8.6 less; start at or below 657.8 ms, 434
less, and a 4 on start is 897.0 ms, 195 less (the rule's arithmetic on measured figures). That
ceiling is not what a pass is expected to reach. No change named above takes memory down. The
start-up change, sized at up to about 300 ms, earns 2 points if it saves at least 195 ms, which
reaches a 4 and not a 5. Stopping the surface's presents earns the 3 points of CPU if it saves 0.8
points of a processor, which is unmeasured. So the changes named are worth at most 5 of the 10
points (inferred). Scores are relative, so a Tauri figure better than Electron's would lower
Electron's score too, which the table leaves out.

| The Tauri app | Judged criteria | Installed size not a criterion | The app's own files, weight 2 | The app's own files, weight 3 |
| --- | --- | --- | --- | --- |
| As measured | As scored | 104, 89, 92 (E) | 106, 99, 102 (E) | 107, 104, 107 (S, by the tie-break) |
| As measured | Both harder readings together | 98, 91, 96 (E) | 100, 101, 106 (S) | 101, 106, 111 (S) |
| Within a tenth of Electron on CPU, memory and start (criteria 2, 3 and 5 at 5) | As scored | 104, 99, 102 (E) | 106, 109, 112 (S) | 107, 114, 117 (S) |
| Within a tenth of Electron on CPU, memory and start (criteria 2, 3 and 5 at 5) | Both harder readings together | 98, 101, 106 (S) | 100, 111, 116 (S) | 101, 116, 121 (S) |

Under each of the three harder readings, a Tauri app at that ceiling puts the split design first
with installed size not counted at all: 102, 101 and 106 with the judge's open points, 98, 99 and
102 with an overlay off Windows as unknown work for Electron too, and 98, 101 and 106 with both, the
one the table shows. As scored, Electron stays first without it (104, 99, 102).

No trim of the Electron app moves a size score while the app's own files are what is counted
(Tauri's figures are measured; the thresholds are the rule's arithmetic):

| Size figure | Electron (MiB) | Tauri (MiB) | Electron scores | Electron scores 2 at or below (MiB) | Electron scores 3 at or below (MiB) |
| --- | --- | --- | --- | --- | --- |
| Download: the files as one zstd level 19 stream | 119.1 | 2.9 | 1 | 11.55 | 5.77 |
| Installed: the app's own files | 362.5 | 11.4 | 1 | 45.51 | 22.75 |
| Installed: the files and a 127 MiB server binary in both | 489.5 | 138.4 | 2 | 553.51 | 276.75 |

A download of 11.55 MiB or an installed size of 45.51 MiB is about a tenth and an eighth of what the
Electron app measures, out of reach of a trim sized in tens of MiB (inferred). With a server binary
in both, Electron scores 2 as it stands and would score 3 with the two together at 276.75 MiB, which
is the app's own files at 149.75 MiB: 213 MiB less than they are (inferred).

**In sum** (inferred). A Tauri pass has the larger effect on what was measured: start-up under a
cap, and perhaps some CPU, at most 5 points of the rule's 135 by the changes named. Nothing named
brings its memory to Electron's. An Electron pass makes the download and the installed size somewhat
smaller and changes nothing the rule scores. Neither pass changes the readings of the judged
criteria, on which the comparison's choice rests; a Tauri pass at its ceiling, which no change named
reaches, would put the split design first under each of the three harder ones.

#### What else should weigh

Each is _read_ unless marked, with the judged criterion it bears on. The judged scores stand as
recorded: this part scores none again.

- **Who updates the engine** (criterion 12). Under Electron the game ships Chromium, and its
  security fixes reach players when the game ships a new Electron; three major versions are
  supported, one every eight weeks (source 17). Under Tauri on Windows the runtime updates itself
  and the game ships nothing (source 10). The same fact is a risk: the engine changes under a
  build no one has tested on it, and Microsoft's advice is to test against its preview channels
  (source 10). The comparison scored the second half; the first half is in no criterion.
- **Steam Linux Runtime 3 has no WebKitGTK** (criteria 10 and 11; above). A Tauri build for Linux
  under Steam, and for the Steam Deck, would carry its engine or run outside the container
  (inferred). Valve tests a game's Linux build for the Deck first and its Windows build under Proton
  otherwise (source 5); whether WebView2 runs under Proton was not read. The split design keeps
  Electron on Linux and avoids both.
- **No shipped precedent** (criterion 11). No game on Steam built with Tauri was found in the search
  made, which does not show there is none. The Electron binding's tracker holds reports from
  developers using it with the overlay, on Windows and off it (source 19; users' reports). The
  surface the Tauri app keeps for the overlay is the route a community plugin takes too (source 20),
  so it is not this project's alone.
- **WebKit's game features** (criterion 10). The Gamepad API did not work in WebKitGTK or in
  WKWebView by two bug reports, both closed as fixed in 2024 (source 24), so on Linux and macOS a
  controller in the page depends on the system's WebKit version. Tauri's guide warns of slow WebGL
  paths on Linux (source 16). Neither was measured.
- **The GPU's code and the sandbox.** Electron as shipped runs the GPU's code in its main process
  (read: source 18), which Chromium's sandbox does not cover (read: source 17). The Tauri app's page
  is drawn in a GPU process apart from the app's own (measured: the table of processes); whether
  that process is sandboxed was not read. It is in no criterion.
- **The bundled server narrows both gaps** (inferred). With 127 MiB of server in each app the
  installed sizes stand at 3.5 to 1, not 32 to 1, and with the server's memory beside either shell
  a 22 MiB difference is a small part of the whole.
- **What the rule cannot see.** A ratio rule scores 119 MiB against 2.9 the same as 12 against 2.9.
  What a download of 119 MiB or a disk use of 363 MiB costs a player, in time or in space, is not
  in the comparison, and neither is any player's connection or disk (unmeasured).
- **Still unmeasured**, as the comparison lists: any weaker machine, the Steam Deck, Linux with a
  GPU, and macOS, where neither app is built.

#### What only a new measurement can settle

None of these was made; each is the operator's to authorize.

| Open point | The measurement | What it takes |
| --- | --- | --- |
| Which process holds Tauri's extra CPU | Keep each process's cycles in the row, which the kit reads and sums today | A change to `scripts/shell-compare` and a pass on the Windows host |
| Memory the engines share with other programs | Each process's shared and private pages (`QueryWorkingSetEx`, or a resident-set trace), with Edge running and with it closed | The same |
| The trimmed Electron tree's size | `sizes.mjs` over a tree with the removable files gone, then a start of each kind to see nothing broke | A packaging change and a Windows pass |
| What the overlay surface costs, and whether it can present on demand | The Tauri app with the surface presenting only while the overlay is open: CPU, and the overlay's opening and toasts | A change to the Tauri app and a Windows pass under Steam |
| The Tauri app's start with its game window made ahead | Start to first frame under the cap | A change to the Tauri app and a Windows pass |
| Which renderer Mesa gives under WSL | `glxinfo -B` on the virtual display and on WSLg's display, with the NVIDIA adapter named and not | Two commands in WSL; no app is started |
| A GPU under WSL | Both Linux apps on WSLg's display with the NVIDIA adapter named, read as the Linux rows are | A pass in WSL that shows windows on the host's desktop |
| Linux with a GPU; the Steam Deck | The kit's Linux pass there, and the overlay over each app | A machine lent for it |
| A Tauri Linux build inside Steam's runtime | Whether it starts, and the size of a build that carries WebKitGTK | A build and a start in the container |
| Composition hosting for WebView2 | A probe that composes the page on the host's own swap chain and asks for the overlay | A probe outside `wry`, on the Windows host under Steam |
| A weaker Windows machine | The kit as it is | A machine lent for it |

#### Sources

Public pages, read on 2026-12-24. A page may have changed since; "users' reports"
above marks what rests on a forum or an issue thread and not on a vendor's page.

1. Steamworks documentation, "Steam Overlay" (<https://partner.steamgames.com/doc/features/overlay>)
   and "Linux" (<https://partner.steamgames.com/doc/store/application/platforms/linux>).
2. Steamworks API reference, `ISteamUtils` (<https://partner.steamgames.com/doc/api/ISteamUtils>).
3. Steamworks documentation, "Microtransactions implementation guide"
   (<https://partner.steamgames.com/doc/features/microtransactions/implementation>).
4. Steamworks documentation, "Uploading to Steam" (<https://partner.steamgames.com/doc/sdk/uploading>),
   "Common redistributables" (<https://partner.steamgames.com/doc/features/common_redist>) and
   "Install scripts" (<https://partner.steamgames.com/doc/sdk/installscripts>).
5. Steamworks documentation, "Steam Deck compatibility review process"
   (<https://partner.steamgames.com/doc/steamdeck/compat>).
6. Valve, the package manifest of the Steam Linux Runtime 3 "sniper" platform image
   (<https://repo.steampowered.com/steamrt3/images/latest-public-stable/com.valvesoftware.SteamRuntime.Platform-amd64,i386-sniper.manifest.dpkg>).
7. Valve, gamescope, `src/steamcompmgr.cpp` (<https://github.com/ValveSoftware/gamescope>).
8. Microsoft Learn, `PROCESS_MEMORY_COUNTERS_EX2`
   (<https://learn.microsoft.com/en-us/windows/win32/api/psapi/ns-psapi-process_memory_counters_ex2>).
9. Microsoft Learn, "Process model for WebView2 apps"
   (<https://learn.microsoft.com/en-us/microsoft-edge/webview2/concepts/process-model>).
10. Microsoft Learn, "Distribute your app and the WebView2 Runtime"
    (<https://learn.microsoft.com/en-us/microsoft-edge/webview2/concepts/distribution>) and "Evergreen
    vs. fixed version of the WebView2 Runtime"
    (<https://learn.microsoft.com/en-us/microsoft-edge/webview2/concepts/evergreen-vs-fixed-version>).
11. Microsoft Learn, "Performance best practices for WebView2 apps"
    (<https://learn.microsoft.com/en-us/microsoft-edge/webview2/concepts/performance>).
12. Microsoft Learn, "WebView2 browser flags"
    (<https://learn.microsoft.com/en-us/microsoft-edge/webview2/concepts/webview-features-flags>).
13. MicrosoftEdge/WebView2Feedback, discussion 4019
    (<https://github.com/MicrosoftEdge/WebView2Feedback/discussions/4019>).
14. tauri-apps/tauri, issue 6196 (<https://github.com/tauri-apps/tauri/issues/6196>) and issue 5889
    (<https://github.com/tauri-apps/tauri/issues/5889>); tauri-apps/benchmark_results
    (<https://github.com/tauri-apps/benchmark_results>).
15. tauri-apps/wry, issue 1245 (<https://github.com/tauri-apps/wry/issues/1245>), its `README.md` and
    its `examples/wgpu.rs` (<https://github.com/tauri-apps/wry>).
16. Tauri documentation: "App size" (<https://v2.tauri.app/concept/size/>), "Windows installer"
    (<https://v2.tauri.app/distribute/windows-installer/>), "Inter-process communication"
    (<https://v2.tauri.app/concept/inter-process-communication/>), "Calling Rust from the frontend"
    (<https://v2.tauri.app/develop/calling-rust/>), "Linux graphics"
    (<https://v2.tauri.app/develop/debug/linux-graphics/>); and the maintainers' discussion 11915
    (<https://github.com/orgs/tauri-apps/discussions/11915>).
17. Electron documentation: "Electron releases" (<https://www.electronjs.org/docs/latest/tutorial/electron-timelines>),
    "Offscreen rendering" (<https://www.electronjs.org/docs/latest/tutorial/offscreen-rendering>) and
    the `useSharedTexture` option of "BrowserWindow" (<https://www.electronjs.org/docs/latest/api/browser-window>),
    "Process sandboxing" (<https://www.electronjs.org/docs/latest/tutorial/sandbox>), "Native code and
    Electron" (<https://www.electronjs.org/docs/latest/tutorial/native-code-and-electron>),
    "Performance" (<https://www.electronjs.org/docs/latest/tutorial/performance>), "ASAR archives"
    (<https://www.electronjs.org/docs/latest/tutorial/asar-archives>) and "Application packaging"
    (<https://www.electronjs.org/docs/latest/tutorial/application-distribution>).
18. Chromium, `content/public/common/content_switches.cc`, the comment on `in-process-gpu`
    (<https://chromium.googlesource.com/chromium/src/+/main/content/public/common/content_switches.cc>).
19. ceifa/steamworks.js, its `README.md`, issue 94 and issue 102
    (<https://github.com/ceifa/steamworks.js>).
20. PSG-Team/tauri-steam-overlay-surface (<https://github.com/PSG-Team/tauri-steam-overlay-surface>).
21. Microsoft, "DirectX ❤ Linux" (<https://devblogs.microsoft.com/directx/directx-heart-linux/>) and
    "WSLg architecture" (<https://devblogs.microsoft.com/commandline/wslg-architecture>); microsoft/wslg,
    its `README.md`, its wiki page "GPU selection in WSLg" and its issues 1312, 1394 and 1399
    (<https://github.com/microsoft/wslg>); Mesa, "D3D12" (<https://docs.mesa3d.org/drivers/d3d12.html>).
22. X.Org, the `Xvfb` manual page
    (<https://xorg.freedesktop.org/archive/current/doc/man/man1/Xvfb.1.xhtml>).
23. Jangda and others, "Not So Fast: Analyzing the Performance of WebAssembly vs. Native Code",
    USENIX ATC 2019 (<https://www.usenix.org/conference/atc19/presentation/jangda>).
24. WebKit Bugzilla, bug 258264 (<https://bugs.webkit.org/show_bug.cgi?id=258264>) and bug 269292
    (<https://bugs.webkit.org/show_bug.cgi?id=269292>).
25. electron-react-boilerplate, issue 3607
    (<https://github.com/electron-react-boilerplate/electron-react-boilerplate/issues/3607>).

## 3. Sign-in

The proposed design: a world's server is its own issuer; the account issuer attests "this account
is valid" to one server, once, and the player's identity in that world comes from the world, never
from the account issuer. The fallback: audience-scoped tokens from the account issuer. The
questions below are answered at SpacetimeDB 2.11.0. Source paths are in the SpacetimeDB repository
at tag `v2.11.0` unless they start with `server-module/`, `client/` or `evals/` (this repository);
"measured" means observed on a 2.11.0 standalone host, on 2026-11-14 unless a subsection names
another date. Three answers were measured again on a 2.16.1 host on 2026-11-23, each where it
stands: the routes' refusal ("What the host's HTTP routes do…"), the commit log (fork (a)) and row
filters (fork (a)).

### Which token claims a module can read at connect

**Answer.** All of them. `ctx.sender_auth().jwt()` gives the connection's claims: `subject()`,
`issuer()`, `audience()`, `identity()` and `raw_payload()`, the whole JSON payload, so a custom
claim (a nonce, an expiry, anything an issuer adds) is read by parsing it. It is available in the
connect lifecycle reducer and in every reducer a client calls, and absent in scheduled and `init`
calls. The host has already verified the signature and the expiry (a missing `exp` means no
expiry); it requires only `sub` and `iss` and does not check `aud`, so audience and any other claim
are the module's to check.

**Rests on.** `crates/bindings/src/lib.rs` lines 1937 to 2066 (`JwtClaims`, `AuthCtx::jwt`);
`crates/core/src/auth/token_validation.rs` lines 141 to 186 (`REQUIRED_CLAIMS`,
`validate_aud = false`, the expiry rule). This module reads issuer and audience at connect
(`provision_or_touch_account` in `server-module/src/accounts.rs`), and
`evals/account-e2e.eval.mjs` runs that path against a live host with real signed tokens.

### Whether a standalone server can sign with its own key per world

**Answer.** Yes, when each world runs in its own host process. A standalone host holds one ES256
key pair for the whole process (`--jwt-key-dir`, or `--jwt-pub-key-path` and `--jwt-priv-key-path`,
or `[certificate-authority]` in its `config.toml`) and creates one on first start in an empty key
directory (measured). It signs the tokens it mints at `POST /v1/identity`: a random UUID subject,
`iss` "localhost", `aud` ["spacetimedb"], no expiry (measured). There is no key per database: every
database one host serves shares its key. Every standalone host calls itself the same issuer,
"localhost", so two worlds' tokens differ by signature alone: a token minted by one host was refused
by another with `401 Invalid token: InvalidSignature`, over HTTP and on the WebSocket upgrade
(measured). A player's identity in a world is derived from "localhost" and that random subject, so
it is unrelated to any identity elsewhere.

Two limits shape the design. A host mints only anonymous tokens: `routes/identity.rs` defines no
route that issues a token for a chosen subject (`POST /v1/identity/websocket-token` re-signs the
caller's own claims for 60 seconds), and the bindings crate gives a module nothing to sign with.
And a host tries its own key first, then, for any other issuer named in the token, fetches that
issuer's keys (below).

**Rests on.** `crates/standalone/src/subcommands/start.rs` lines 56 to 182 (the key flags);
`crates/client-api/src/auth.rs` line 34 (`LOCALHOST`) and lines 184 to 197 (`SpacetimeAuth::alloc`);
`crates/standalone/src/lib.rs` line 101; `crates/client-api/src/routes/identity.rs` lines 102 to
179;
`crates/core/src/auth/token_validation.rs` lines 98 to 117 (own key first, then the issuer).

### Whether an account issuer can mint an attestation as a second token type

**Decided and built in part.** The issuer is our own account service. The design has the
attestation signed by a route beside it, with its own issuer name and signing key, neither trusted
by the official server. As built, the service issues world tickets and answers world checks
(`account-service/src/worldTicket.ts`); it serves no attestation route and holds no attestation
key. No module build takes an attestation, because a world checks an account itself
(`server-module/src/account_checks.rs`; DECISIONS.md, "A private world checks an account itself: a
one-use ticket at first contact, then the account's handle"). No issuer is deployed (`PRODUCTION_LOGIN_ISSUERS` in
`server-module/src/accounts.rs` is a placeholder; a test or dev build trusts the dev issuers).
SpacetimeDB puts nothing in the way of an attestation: a host verifies a
token from any issuer whose discovery document it can fetch, and a module reads every claim. The
attestation is a signed token with an audience naming one world, a nonce the world chose, and a
lifetime of minutes; what the audience is, is fork (c) of "The access and attestation design"
below.

### How a world server verifies an attestation

**Answer.** As a reducer argument. Both routes exist at 2.11.0, and only one fits. This answers
the question for a module that verifies an attestation; no module build does.

- _As the connection token._ The host verifies it: on first sight of the issuer it fetches
  `<iss>/.well-known/openid-configuration` and the issuer's keys (cached, refreshed after 300 s,
  dropped after 7200 s). The module then reads the claims at connect. This needs the network from
  the host's machine whenever the keys are not cached, so it fails the offline requirement; it
  makes the player's identity in that world a function of the attestation issuer and subject, the
  same in every world; and a host cannot exchange a short-lived attestation for a token of its own
  (the limit above), so every session would need a fresh one.
- _As a reducer argument._ The client connects under the world's own anonymous token, the only
  kind a host mints, and calls a reducer with the attestation. The module verifies the signature
  and checks what the attestation names (audience, nonce, expiry) itself, then records the binding.
  No network is
  needed afterwards, and the identity is the world's own. SpacetimeDB gives a module no signature
  or token API, so the verifier is a pure-Rust one compiled into the module with the accepted
  attestation keys as module data. A reducer cannot fetch keys; a procedure can make HTTP requests
  (`crates/bindings/src/http.rs`), which a world that must work offline cannot depend on. Key
  rotation is therefore a module or content update.

The verifier chosen for it is Ed25519, the `ed25519-dalek` crate; the next subsection is the
measurement behind that choice.

**Rests on.** `crates/core/src/auth/token_validation.rs` lines 211 to 240 (the key cache and fetch);
`crates/bindings/src/http.rs` (procedure HTTP); measured: a token naming an unreachable issuer made
the host look the issuer up and answer 401 about ten seconds later (section 5).

### What a signature check costs inside a reducer

**Answer.** A pure-Rust ES256 verifier and a pure-Rust Ed25519 verifier both build for the module's
`wasm32-unknown-unknown` target with no clock and no source of randomness, and one check costs well
under 5 ms with either. Five milliseconds is the budget for one check: a bind runs once per world,
so the cost matters as a lever for flooding the reducer, not for play. Neither condition for the
audience-scoped fallback holds (a candidate builds, and its median is under the budget), so the
fallback is not the route. The verifier chosen is Ed25519: `ed25519-dalek`, called through
`verify_strict`.

| Verifier                                            | Builds for the module target | Module size change (one codegen unit, over a reducer with no check) | Median of 101 checks inside one reducer | Against the 5 ms budget, on the machine of section 7 |
| --------------------------------------------------- | ---------------------------- | ------------------------------------------------------------------- | --------------------------------------- | ---------------------------------------------------- |
| ES256: `p256` 0.14.0, `ecdsa` feature only          | yes                          | +70,435 bytes                                                       | 593.3 µs                                | 8.4 times under                                      |
| Ed25519: `ed25519-dalek` 3.0.0, no default features | yes                          | +58,156 bytes                                                       | 108.4 µs                                | 46 times under                                       |

Measured on 2026-11-21 on a 2.11.0 standalone host, with each verifier added to this repository's
module at commit `5ceb483e`; section 7 has the method, the per-call numbers and the follow-up runs.
Each median is the median of ten calls' medians, every call one reducer running 101 checks; across
the ten calls the per-call median ranged from 585.7 to 606.1 µs (ES256) and from 106.6 to 125.1 µs
(Ed25519). These are medians on one fast desktop processor: the slowest single ES256 check took
3,354.8 µs, and nothing was measured on a slow machine. In the profile the module ships in (16
codegen units) the size change is within build-to-build variation: a reducer with no check alone
adds 110,197 bytes to the 3,204,399-byte module, the ES256 build 84,261 and the Ed25519 build
119,454, because adding any code to the module crate changes how unrelated functions are inlined.

- _Builds with no clock or randomness._ Each built module imports the 18 host functions the
  unmodified module imports and nothing else but the two timer functions the measurement itself
  calls, no function in either build is named for `std::time` or `getrandom`, and both published
  and ran. The 2.11.0 host exports no clock and no entropy function for a reducer to import. A
  reducer's time is `ctx.timestamp` and its randomness is `ctx.rng()`, a generator seeded from that
  timestamp; a verifier needs neither. The compiler does not refuse every randomness dependency:
  `p256`'s `precomputed-tables` feature needs `std` or `critical-section`, and with `std` it
  enables `getrandom` 0.4.3, which refuses the target at compile time, but `spacetimedb` turns on
  `getrandom` 0.2's `custom` feature, under which that version compiles (the unmodified module
  already builds with it). The import list of the built module is the check.
- _What one check is._ What a bind does to a compact JWT of 531 bytes carrying the attestation
  route's claims, signed by Node's `crypto`: split off the signature, base64url-decode it, parse the
  public key, and verify the signature over the header and payload. The token and the key are
  reducer arguments. Reading the header, choosing a key by `kid` and parsing the claims are not in
  it.
- _A token that fails costs what a valid one costs._ One changed payload character: 590.0 µs
  (ES256) and 108.2 µs (Ed25519). Another key of the same type: 593.4 and 109.4 µs. Every such call
  accepted none of its 101 tokens, and every valid call all 101. A signature cut to 40 bytes is
  refused in 1.2 µs (ES256) and 5.3 µs (Ed25519).
- _One check per call._ A bind is one check in its own reducer call, which costs a little more
  than a check in a loop: 621.8 µs (ES256) and 138.5 µs (Ed25519), and up to 690.3 and 190.8 µs for
  the first call after a publish.
- _The cost grows with the token's length_, because both verifiers hash the whole token. At 4 KiB a
  check costs 640.6 µs (ES256) and 133.1 µs (Ed25519); it passes 5 ms at about 430 KiB and 688 KiB.
  The host's HTTP call route took a reducer argument of 1.5 MiB and refused one of 2 MiB. So the
  budget holds only if the bind refuses an over-long token before it decodes anything.
- _Faster configurations._ `ed25519-dalek`'s `fast` feature (precomputed tables) builds and saves 4
  percent for 10,909 bytes more (104.2 µs, +69,065 bytes). `p256`'s `precomputed-tables`, built
  through `critical-section`, is no faster (603.0 µs against 585.2 µs without it, in one run).

**The choice.** A judge scored the two candidates from one evidence dossier, 1 (poor) to 5
(excellent) per criterion, with the weights (in brackets) fixed before scoring. Both passed the two
gates: it builds for the module target, and its median is at most 5 ms.

| Candidate                | Build and feature fragility (2) | Headroom under the budget (3) | Size (1) | Dependencies (2) | Fit with the signer (3) | Verification semantics (2) | Unweighted, of 30 | Weighted, of 65 |
| ------------------------ | ------------------------------- | ----------------------------- | -------- | ---------------- | ----------------------- | -------------------------- | ----------------- | --------------- |
| ES256, `p256`            | 4                               | 3                             | 4        | 3                | 4                       | 3                          | 21                | 45              |
| Ed25519, `ed25519-dalek` | 5                               | 5                             | 5        | 4                | 3                       | 4                          | 26                | 55              |

- _Build and feature fragility._ `p256` has a feature that drags `getrandom` in and stops the
  build; no `ed25519-dalek` feature tried did.
- _Headroom._ A check costs a fifth as much with Ed25519. That is the margin a slower host and a
  flood of failing tokens use up.
- _Dependencies._ ES256 adds 27 crates to the module's 74, Ed25519 adds 10. OSV listed no advisory
  for any of them on 2026-11-21. Both sets are permissively licensed (MIT or Apache-2.0, with
  BSD-3-Clause for `subtle`, `curve25519-dalek` and `ed25519-dalek`). Both crates are major versions
  published in July 2026; whether those versions have been audited was not checked.
- _Fit with the signer._ The account service's login keys are ES256, so ES256 would keep one
  algorithm in the service and in its key service. Ed25519 is a second key type there. In return a
  P-256 login key cannot be loaded as an attestation key or the reverse, so the rule that neither
  key set verifies the other's tokens holds by key type as well as by key list. The `alg` name the
  signer writes in the token's header (`EdDSA`, RFC 8037, or `Ed25519`, which RFC 9864 adds while
  deprecating `EdDSA`) is the signer's choice.
- _Verification semantics._ ECDSA accepts two forms of every signature, `(r, s)` and `(r, n − s)`,
  and a signer that repeats a nonce reveals its key. `verify_strict` refuses a non-canonical
  signature and a small-order key, and Ed25519 signing draws no random nonce. `ed25519-dalek`'s
  plain `verify` is the weaker check.

The judge's result does not turn on any one score: with Ed25519 at 1 for signer fit it still leads.
It turns on one fact this record does not hold: signing keys live in the production host's key
service, and that host is not chosen. AWS KMS and Google Cloud KMS document Ed25519 signing (read
on 2026-11-21, not tried); Azure Key Vault's support was not confirmed. If the host chosen cannot
hold an Ed25519 key, ES256 is the verifier, and it fits the budget.

**What the bind adds to the check.** The measurement is a signature check, not the bind, which no
module build holds. The bind's design refuses a token longer than 4096 bytes before decoding it,
requires exactly three non-empty segments, decodes base64url strictly, calls `verify_strict`, takes
the key from the build's own key list by `kid` (the header's `alg` is never read), checks `aud`,
`exp` (against the host clock) and the nonce, and keys replay on a claim (the world's spent nonce),
never on the token's text, since a lenient decoder, and ECDSA itself, let two texts verify as one
token. The payload is parsed only after the signature verifies.

### Can a token a private host receives be replayed to the official server

**Own-issuer design.** Not as the account. A private host holds two things.

The world's own token is signed by the private host's key: the official host refuses it
(`InvalidSignature`, measured between two hosts).

The attestation, presented as a connection token, names an issuer the official server does not
list. With no discovery document published for that issuer (the reducer-argument route needs none)
the official host cannot verify it and answers 401. If one is published, the host accepts the
connection and the module treats an unlisted issuer as an anonymous guest whose identity is
unrelated to the account's (`provision_or_touch_account`). Either way it does not reach the
account.

The attestation, presented as a reducer argument, is as narrow as what it names, and the same
module source runs on every server, the official one included. The rule that keeps it off the
official server is fork (b) of "The access and attestation design" below: the official build holds
no attestation key, so it takes accounts only as connection tokens from the account issuer. With
that rule nothing a private host holds reaches an account on the official server. As built, no
module build holds an attestation key or takes an attestation as an argument
(`server-module/src/accounts.rs`, `server-module/src/world_binding.rs`).

Replay to another private world is a separate question, and the design has to close it before a
private server sees a real attestation. An audience and a nonce do not close it: a hostile host can
have its player's client fetch an attestation addressed to another world, carrying that world's
nonce, and present it there as its own. Naming the player's identity in the attestation does not
close it either: every standalone host calls itself "localhost", and a hostile operator holds its
host's signing key and can sign any subject with it, so its player can be given the identity the
operator holds on the other world. The attestation has to name something a hostile host cannot
make true of its own server. Fork (c) below names it: the server as the player's own software
authenticated it. The key that verifies the client's own world token does not serve: a module
cannot read its own host's verifying key (a reducer cannot call `GET /v1/identity/public-key`),
and a hostile host that proxies the other world hands the client a genuine token from it.

**Audience-scoped fallback.** Refused at the WebSocket connection, by one check, and only for a
token whose audience list holds no official audience. The private host holds a token from the
account issuer whose audience names the private server. The official host accepts it (it does not
check `aud`), and the official module disconnects it at connect because the issuer is listed and
the audience is not (`provision_or_touch_account`; the wrong-audience control in
`evals/account-e2e.eval.mjs` runs this live, over a WebSocket and over HTTP). Three weaknesses:

- `audience_allowed` passes a token if any entry of its audience list is listed, so the issuer must
  never mint one token for both a private server and the official audience.
- The check runs in the connect reducer, and it is the only check: the host does not read `aud`.
  It does hold on the host's HTTP routes (`/v1/database/<db>/call/<reducer>`,
  `/v1/database/<db>/sql`): both answer a wrong-audience token with 403 (next subsection), which
  `evals/account-e2e.eval.mjs` checks on every `just ci`.
- The token carries the account's official identity, so the host learns which official player
  joined.

The account token the client is built to send is this fallback's dangerous case: its audience is
the build-wide client id, which the official server accepts. That is why the local-play plan
offers no account token to a single-player or friends world.

### What the host's HTTP routes do with a token the connect reducer refuses

**Answer.** They refuse it. At 2.11.0 every route that reads a row or calls a reducer runs the
module's connect reducer first, and a refusal there ends the request: no reducer runs and no row is
read. One wrong-audience account token, sent to `/v1/database/<db>/call/<reducer>` and to
`/v1/database/<db>/sql`, was answered 403 with the module's own reason on both.

| Token                                         | `POST /v1/database/<db>/call/join_game` | `POST /v1/database/<db>/sql`      | MCP tools `sql` and `call` (`POST …/mcp`)                 | WebSocket `…/subscribe`                                       | `GET …/schema` |
| --------------------------------------------- | --------------------------------------- | --------------------------------- | --------------------------------------------------------- | ------------------------------------------------------------- | -------------- |
| Account token, wrong audience                 | 403, body `unrecognized audience`       | 403, body `unrecognized audience` | a result marked as an error, text `unrecognized audience` | the upgrade completes, then the socket closes with no message | 200            |
| Account token, right audience                 | 200                                     | 200, with rows                    | a result                                                  | open, identity message                                        | 200            |
| Token from an issuer the module does not list | 200                                     | 200, with rows                    | a result                                                  | open, identity message                                        | 200            |
| The host's own anonymous token                | 200                                     | 200, with rows                    | a result                                                  | open, identity message                                        | 200            |

Measured on 2026-11-21 on a 2.11.0 standalone host with the issuer rig
`evals/account-e2e.eval.mjs` builds (its stub issuer, its token minting, its two patches to the
module's issuer and audience lists) and the module at commit `d6d80547`; section 7 has the method
and the count of sends. The wrong-audience token named the listed issuer, was signed by its key,
and carried the audience `mr-acct-e2e-wrong-aud`, where the module lists `mr-acct-e2e-client`.
Afterwards the owner read one `account` row, the right-audience account's, and none for the
wrong-audience identity.

- _What does not run the connect reducer._ `GET /schema` answers anyone with the module's table
  and reducer definitions and no row. Module-defined HTTP handlers (`/v1/database/<db>/route/…`)
  are served outside the host's authentication on purpose; this module defines none.
- _A refused request still names an identity._ The 403 carries the caller's identity and token in
  its headers, and a request with no token is given a new identity even when it is refused
  (measured on the probe module of fork (a) below). An identity costs nothing to obtain.
- _The unlisted issuer._ The host fetched that issuer's discovery document and keys before the
  module saw the token (section 5), and the module then treated the caller as an anonymous guest.
  The module's issuer list is the only thing that decides whose tokens are accounts.

**Rests on.** `crates/client-api/src/routes/database.rs`: `call` and `sql_direct` both end in
`with_connection`, which calls the connect reducer and maps its refusal to 403
(`client_connected_error_to_response`); the handler routes are merged outside the authenticated
router (the comment at line 1798). `crates/client-api/src/routes/mcp.rs` runs the same call for its
`sql` and `call` tools, and `crates/client-api/src/routes/subscribe.rs` runs it before a WebSocket
connection is spawned.

**Measured again on 2.16.1** (2026-11-23, a scratch data directory, this repository's module with
the crate's `unstable` feature on, the world's rule set to `Password` by the owner, and a stranger
identity from `POST /v1/identity` that was never admitted):

| Route                                                  | The stranger                                                       | The owner          | The stranger once the owner sets `Open` |
| ------------------------------------------------------ | ------------------------------------------------------------------ | ------------------ | --------------------------------------- |
| `POST …/call/<reducer>`, eight reducers                | 403 `not admitted` from each                                       | each runs          | each runs to its own checks             |
| `POST …/sql`, each of the 72 tables                    | 403 `not admitted` for every one                                   | all 72 read        | the 18 public tables read               |
| WebSocket `…/subscribe`                                | the upgrade completes, then the socket closes (1006) with no message | open, messages     | open, messages                          |
| MCP `tools/call` `sql` (`POST …/mcp`)                  | a result marked as an error, text `not admitted`                   | a result with rows | a result with rows                      |
| `GET …/schema`                                         | 200                                                                | 200                | 200                                     |
| `GET …/route/anything`                                 | 404 `Database has not registered a handler for this route`         | 404                | 404                                     |

So at 2.16.1 every route that reads a row or calls a reducer still runs the connect reducer first,
and its refusal still ends the request. The probe script is not in the repository.

**Checked on every `just ci`** by `evals/account-e2e.eval.mjs`, on the pinned host. An entitled token
of the listed issuer, minted for another audience, is answered 403 `unrecognized audience` by
`POST …/call/join_game` and by `POST …/sql` with a query on a public table, and the database holds
no more `account` or `player` rows afterwards. The entitled token with the listed audience is
answered 200, with rows, to the same query. A wrong-audience token's WebSocket is refused too. Of
the first table, these cells stand as measured on 2.11.0: the MCP tools and `GET …/schema` with the
two account tokens, and every route but the WebSocket with a token from an unlisted issuer.

### What identifies a player between launches

The world's own anonymous token. Toward a `local` or `private` target the desktop app keeps it on
the device, in the origin's `localStorage`, so a relaunch resumes the player; a page in a browser
keeps it per tab, in `sessionStorage`, as every target's is there and an `official` or `test`
target's is in the app too (`tokenPersistenceFor` in `client/src/net/authToken.ts`; DECISIONS.md,
"The desktop shell keeps a single-player or friends world's reconnect token on the device; a browser
keeps every target's per tab"). Measured on 2026-11-14, with the token then kept per tab for
every target: three launches against one world, each with a fresh browser context, made three
players; with the first launch's stored entry written back before the page's scripts ran, three
more launches each resumed the first identity. Two things a desktop launch still rests on are not
built: the shell keeping one browser profile across launches, and a world's address staying the
same from one launch to the next.

### The access and attestation design

Four questions the sections above leave open are decided here: (a) how a connection the host's
access rule has not admitted is kept from every world row and reducer; (b) how the official server
refuses attestation binding when the same module source runs everywhere; (c) what the attestation
names, so that a hostile host cannot relay one world's attestation to another; and (e) how a build
enforces ownership, and how a connection reaches the admission and binding calls before
`join_game`. Question (d), plaintext `ws:` to a friends server, is decided in DECISIONS.md ("Private
servers carry their own encryption…"). Fork (a)'s module half is built (`server-module/src/access.rs`);
of its gate half, the door and its password check are built (`desktop/electron/src/worldDoor.ts`) and
closing a removed identity's sockets is not. Of forks (b) and (c) the module holds the world's
names, and the refusal of the unbind and the owner's drop on a build that names no account service
(`server-module/src/world_binding.rs`). It holds no attestation verifier, attestation key, binding
table or bind reducer: where the passages below speak of a bind, they record its design. The
certificate, the pin, the shell's naming of its world and opening a world to friends are built (§2,
"The Electron app's encrypted transport"); the client's
bind flow, the rest of the shell and gate halves and the run over two real hosts are not. Fork (e) is
built: its features, constants, check, artefact
section and recipe (`server-module/Cargo.toml`, `server-module/src/accounts.rs`, `justfile`), and
a default feature list that holds nothing. Work is named by its id in the
harness's milestones: M-local-play, closed (lpw-9: the open or password rule; lpw-11 to lpw-14: the
desktop shell, its host gate and opening a world to friends; lpw-15: binding, ownership and the
allowlist; lpw-18: the certificate and the pin), and `M-account-service.spec.md` (acs-3: the
attestation route; acs-6: trusted issuers by build, and entitlement), and a test by the criterion
it proves.

| Fork                              | Chosen                                                                                                                                                                                                                                                                    | Rejected                                                                                                                            | Proved by                                                                                                                                                                                   |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| (a) An unadmitted connection      | A1: the connect reducer refuses an identity the rule has not admitted, every reducer a player can call makes the same check, connections open when the rule changes are admitted, and the owner relays the door                                                           | A2: row filters on every public table. A3: every table private behind a view. A1 at connect only                                    | lpw-9.2 and lpw-20.1 to lpw-20.3 in `server-module/src/access_tests.rs`; `mod admission_roster` and `mod reducer_arguments` in `server-module/src/privacy_enforcement_tests.rs`             |
| (b) The official server's refusal | B1: the official build holds no attestation key, and a world build trusts no login issuer                                                                                                                                                                                 | B2: a row or flag in the database. B3: the world-name check and the route alone. B4: a database identity compiled in                | lpw-15.3 in `server-module/src/world_binding_tests.rs` (`mod official_build`, run under the `official` build; `mod binding_build` on every build)                                           |
| (c) What the attestation names    | C2: the server as the player's own software authenticated it, `spki:<fingerprint>/<db>` or `dns:<host>:<port>/<db>`, bound from the desktop shell; a browser's way in, and `ip:<address>:<port>/<db>`, are "A browser binds a friends server it reached by address" below | C1: the key that verifies the client's world token. C3: the server's address or database identity. C2 with a browser flow built now | lpw-15.4; neither the module's half, a bind, nor the client's half is built                                                                                                                 |
| (e) The build input               | E2: a build enforces ownership unless the feature `open_join` is named; `official` and `world` are the two release builds                                                                                                                                                 | E1: a feature that switches enforcement on. E3: an environment variable at build time. E4: a row at run time                        | lpw-15.7 in `server-module/src/world_binding_tests.rs`; acs-6.1 to acs-6.5 in `server-module/src/accounts_tests.rs`, `server-module/src/movement_tests.rs` and `evals/account-e2e.eval.mjs`; lpw-37.1, the build that names no feature, in `evals/account-e2e.eval.mjs` |

Each fork was scored by a judge from one evidence dossier, 1 (poor) to 5 (excellent) per criterion,
with the weights (in brackets) fixed before scoring. An alternative that fails its gate is scored
and cannot be chosen; a gate cell that says more than "pass" carries the judge's qualification. The
attacker throughout is a hostile host: it runs its own world
and controls that world's host process, signing key, rows, gate and the page its gate serves; it
can relay or proxy anything a player's client sends it and can connect to any other world as a
client. It does not hold another world's TLS private key, cannot get a browser-trusted certificate
for a domain it does not control, and does not hold the player's account sign-in. The desktop shell
and the browser are honest; a page a hostile gate serves is not. Two things are accepted elsewhere
and are outside every fork: a host that patches the module it runs, and a player who lends their
own account.

#### (a) Keeping an unadmitted connection off every row and reducer

Measured on 2026-11-21 on a 2.11.0 standalone host, with a probe module that is not in this
repository: a locked world, a private admission table, one public table of three rows, a private
table behind a view that returns nothing to an unadmitted sender, a door reducer the caller runs
for itself, and an owner-only admit and remove.

| What was tried                                                                                                         | Result                                                                                                                                                                                                                        |
| ---------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The connect reducer refuses an identity with no admission row; that identity then calls any reducer, the door included | 403 `not admitted`                                                                                                                                                                                                            |
| The same identity reads a public table, the view and a private table over `/sql`                                       | 403 `not admitted`                                                                                                                                                                                                            |
| The same identity opens a WebSocket and subscribes                                                                     | the upgrade completes, then the socket closes with no message                                                                                                                                                                 |
| A request with no token at all                                                                                         | 403, with a new identity and token in the response headers                                                                                                                                                                    |
| The owner admits the identity; it calls, reads and subscribes                                                          | all three work                                                                                                                                                                                                                |
| The owner removes the admission while the identity's WebSocket is open                                                 | on that socket a reducer call commits, a one-off query returns the rows and a new subscription delivers them; a new call, read or socket is refused                                                                           |
| The connect reducer accepts everyone, and a row filter on the public table joins the private admission table           | every query of the filtered table fails for every caller but the owner: `no such table`; a query of the view still works                                                                                                      |
| The filter joins a public admission table that has its own filter, `identity = :sender`                                | over `/sql` an unadmitted caller reads no row and an admitted one all three; every subscription to the filtered table fails, admitted or not: `Subscriptions require indexes on join columns` (both join columns are indexed) |
| The filter joins a public admission table with no filter of its own                                                    | reads and subscriptions both work, and an open subscription gains the rows when the admission row is inserted and loses them when it is deleted; any connection, admitted or not, can read the admission table                |

The connect reducer runs once, when a connection opens. A refusal there is complete for an
identity that is not yet connected, and does nothing to a connection that is already open. A module
has no call that closes a connection. Row filters (`client_visibility_filter`) sit behind the
bindings crate's `unstable` feature, whose own source comment says they are not enforced; they are
enforced at 2.11.0, as the last three rows show, and at 2.16.1: a filter on `species_row` (`id = 1`)
left a stranger 1 of its 20 rows over `/sql` and in a subscription, while the owner read all 20
(measured 2026-11-23; `docs/spacetimedb-2.16.md`).

**The design (A1).**

- _At connect._ While the world's rule is not `Open`, the connect reducer refuses, as its first
  statement, an identity that is neither the owner (`config.owner_identity`) nor in the admission
  table. That holds the identity off every row and every reducer on the WebSocket, `call` and
  `sql` routes (measured on the probe) and through the MCP tools (measured for the audience
  refusal, which is the same reducer).
- _In every reducer._ Every reducer of the generated client roster except the owner-only ones
  (`sync_content`, `set_world_access`, `set_world_names`, `set_world_allowlist`,
  `set_host_identity` and `drop_world_binding`) and `unbind_world_account`, which makes no admission check, makes the
  same check before anything else (through `access::require_admitted`, which also makes the ownership check, or through
  `access::require_rule_admits` in the five reducers of the account's own), because a connection opened while its identity
  was admitted, or while the rule was `Open`, is not checked again by the host. The test
  `mod admission_roster` in `server-module/src/privacy_enforcement_tests.rs` holds it: it takes the
  roster from the file names of `client/src/module_bindings/*_reducer.ts` and executes each shipped
  reducer as an unadmitted caller on a `Password` world, requiring the admission refusal from each
  player reducer and the owner refusal from the owner-only ones; a reducer with no probe fails
  it. Reducers that exist only in a dev build (`dev_reducers`, `load_test_zones`) make no check.
- _When the rule changes or an identity is removed._ When the rule leaves `Open`, the reducer that
  sets it admits every identity that has a connection open at that moment (the `player_session`
  table), so no unadmitted connection is left open, with or without a gate. Among the owner's
  ways to remove an identity, `drop_world_binding` of one other than the owner's own that holds an
  admission row and no `world_account` row deletes the admission row. While the rule is not `Open`, a removed identity's reducer calls are refused at once.
  Its reads end when its socket closes. Designed, not built: the host gate records the identity
  behind each socket it forwards and closes the sockets of an identity the owner removes. Without
  that, a removed identity keeps reading what it subscribed to until it disconnects, and is refused
  when it returns.
- _What the module never declares._ An HTTP handler, which the host serves without the connect
  reducer and without authentication, an HTTP route to one, or a row filter. A check of the
  generated module definition refuses each, at any submodule depth, and any section kind it does
  not know (`findDefinitionViolations` in `scripts/verify-release-reducers.mjs`). It reads the
  definition `spacetimedb-standalone extract-schema` takes from a built module: the build that
  names no feature in `just ci` (`just module-definition`, which first refuses that build unless
  its `mr_build_profile` reads exactly `profile=default`, `enforces_ownership=true`,
  `dev_reducers=false`, naming the profile it found) and each artefact `just release-module`
  makes, because a declaration behind a release feature is not in that build. A native test cannot make the
  check: the test binary keeps no describer that no test calls, so a handler or a filter never
  reaches the fixture's definition (measured on 2.12.0 with a planted handler, route and filter).
  All three sit behind the `spacetimedb` crate's `unstable` feature, which the workspace enables
  (`Cargo.toml`), so this check is what keeps them out: with the feature on, the 2.16.1 module
  declares none and its definition has the same sections as with it off
  (`docs/spacetimedb-2.16.md`). The deletion-gate census in
  `server-module/src/privacy_enforcement_tests.rs` refuses a `procedure` attribute.
  The same two recipes refuse a built module that imports the host call
  `volatile_nonatomic_schedule_immediate` (`findModuleImportViolations`), which runs a reducer as
  the database identity and so past every scheduler-only guard. The definition does not show a
  call, so they read the module's WebAssembly imports. The builds that `just build`,
  `just playtest-up` and `just gen` make are not checked; `just ci` checks the build that names
  no feature.
- _The door._ An unadmitted identity can call nothing but its own unbind, so admission is granted
  by reducers only the owner can call, each taking the joiner's identity as an argument: the admit
  list of `set_world_access`, and under `Allowlist` the relayed account check. No reducer takes a password, a
  hash of one or a value derived from one (operator ruling monster-realm#840), because the
  host's commit log keeps every committed call's arguments in the clear (the last row of the table
  below); `world_access` holds the `Password` rule with an empty salt and hash, and the module reads
  neither. The host gate checks the password itself: the Argon2id salt and hash are kept in the
  world's directory with the owner credential's permissions, outside `data/`, so no copy an upgrade
  makes holds them, and the gate serves one door endpoint of its own, which it never forwards; for a
  joiner with no token it checks the password, then has the host mint an identity, admits it through
  the owner's `set_world_access` naming the rule in force, and returns the token only then. The
  owner identity the gate calls as never joins the game, so the connect and disconnect that each
  call brings touch no player's state. A host with no gate has no password door: its owner admits
  identities from the command line.
- _Attempts._ The gate counts each password before it hashes it, right or wrong: five in ten minutes
  by source address and by identity, thirty over all sources, and refuses beyond that; the module
  keeps no count and never sees a source address.
- _The shell's own player._ On a world whose rule is not `Open` a new identity cannot connect to
  become known, so before the rule leaves `Open` the shell waits for its own player to join and be
  admitted and names that identity in the rule change; without it, or while another player is
  connected, it does not open the world under `Password`.

A world with no access rule is `Open` (an operator default), so a database recreated without its
rows is open until the rule is written again. The gate therefore listens beyond loopback only
after it has read back the rule the host chose.

**Rejected.** A2, row filters: the one shape that works needs a public admission table with no
filter of its own, so who is admitted is delivered to every connection; each of the 18 public
tables needs a filter and an indexed column to join on; the filter puts the sender in every
subscription query, on the official server too, where the zone subscriptions rest on the host
sharing one query among subscribers (DECISIONS.md, "World rows are subscribed by zone"); and the
feature is `unstable`. A3, every table private behind a view: it holds rows back correctly (the
probe's view did), and it is what "World rows are subscribed by zone" rules out for `character`, a
view evaluated on the reducer thread for every subscriber on every write, and it replaces the
client's whole subscription set. Under both, the door is a reducer anyone who reaches the server
can call without limit, each wrong attempt one password hash on the one reducer thread. A1 at
connect only: it fails for any identity whose connection is open when its admission is taken away
or the rule changes.

| Alternative                                | Gate: an unadmitted identity gets no row by any route and runs no reducer but an admission step | Complete against every route, measured (3) | Stays complete when a table, view or reducer is added (3) | Cost on the reducer thread and to subscriptions (2) | Rests on stable host behaviour (2) | Fit with lpw-9 as specified (2) | The door (2) | Removal (1) | Unweighted, of 35 | Weighted, of 75 |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------- | ------------------------------------------ | --------------------------------------------------------- | --------------------------------------------------- | ---------------------------------- | ------------------------------- | ------------ | ----------- | ----------------- | --------------- |
| A1, refuse at connect and in every reducer | pass                                                                                            | 4                                          | 5                                                         | 5                                                   | 4                                  | 3                               | 4            | 3           | 28                | 62              |
| A1 at connect only                         | fail                                                                                            | 2                                          | 3                                                         | 5                                                   | 4                                  | 2                               | 4            | 1           | 21                | 46              |
| A2, row filters                            | fail                                                                                            | 1                                          | 2                                                         | 2                                                   | 1                                  | 2                               | 2            | 5           | 15                | 28              |
| A3, views                                  | pass                                                                                            | 3                                          | 3                                                         | 1                                                   | 5                                  | 1                               | 2            | 5           | 20                | 41              |

A1 loses its points on fit: lpw-9's criteria read as if the joiner's own connection called the door, and
admission by password waits for the gate. The result reverses if a route that reads a row is found
that does not run the connect reducer, at 2.11.0 or at a later host version (the table in "What the
host's HTTP routes do…" is measured again at every host upgrade), or if a connection already open
must stop reading at removal on a host with no gate, which only A3 gives.

**Proved by.** `server-module/src/access_tests.rs` covers the rule default (no row is `Open`), the
connect refusal under `Password` (an unadmitted identity is refused before its session or account is
written; the owner and an admitted identity connect), the `Password` rule stored with no salt and no
hash, a salt and hash an earlier module stored cleared at the owner's next `set_world_access` and
admitting nobody meanwhile, an identity admitted outright connecting, and the owner guard on
`set_world_access`. `mod admission_roster`
in `server-module/src/privacy_enforcement_tests.rs` takes the reducer roster from the file names of
the generated bindings and executes each shipped reducer as an unadmitted caller on a `Password`
world: an executing test, not a parse of source. `mod reducer_arguments` in the same file describes
every reducer the build declares (client-callable, scheduled, lifecycle and the dev builds') through
the reducer macro's own describer, checks the client-callable and scheduled ones against the
generated bindings and the scheduled tables (the dev builds' are listed by hand), and holds that no argument is named for a password and that the arguments which
carry text are a reviewed roster. It is a tripwire, not a proof: a value derived from a password
could ride in an argument of another type, and review is the defence there. The tests do not assert that an open connection
stops reading: it does not. No in-repo test shows an unadmitted connection receiving no row: that
rests on the host running the connect reducer before every route, which is the measurement above,
on a live host, repeated at every host upgrade. The wrong-audience tokens of
`evals/account-e2e.eval.mjs` exercise the same connect reducer over a WebSocket and on the `call` and
`sql` routes on every run, for the audience check and not for admission.

Measured on 2026-11-21 on a 2.11.0 standalone host (a scratch data directory) with the module of
commit `d6d80547` published, which had a door reducer, `admit(who, password)`, and took a password
in `set_world_access`; the current module has neither, and has no `clear_queue` reducer (the
table below names it as the module of that commit had it). The script is not in the repository.

| What was tried                                                                                                                                                                            | Result                                                                                                                                                             |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| A stranger joins and reads an `Open` world                                                                                                                                                | works                                                                                                                                                              |
| After the owner set `Password`: seven reducers (`join_game`, `buy`, `clear_queue`, `delete_account`, `request_data_export`, `sync_content`, `admit`) called by an identity never admitted | each 403 `not admitted`                                                                                                                                            |
| The same identity runs `sql` on each of the 68 tables the schema lists                                                                                                                    | refused for every one; the owner reads all 68                                                                                                                      |
| The same identity opens a WebSocket                                                                                                                                                       | the upgrade completes, then the socket closes with no message                                                                                                      |
| Five wrong `admit` calls for one identity                                                                                                                                                 | each exits 0 and leaves one attempt record                                                                                                                         |
| The right password for that identity                                                                                                                                                      | refused, `too many wrong passwords for this identity`; no admission row (the count survives across transactions)                                                   |
| One wrong password, then the right one, for another identity                                                                                                                              | admitted; it then joins, reads and keeps its socket                                                                                                                |
| An identity admitted through `set_world_access` with no password                                                                                                                          | joins                                                                                                                                                              |
| A door call that hashes against one that does not, over HTTP                                                                                                                              | median 23.4 ms against 1.0 ms (about 22 ms for one Argon2id hash inside the reducer, on this machine)                                                              |
| The host's commit log (`replicas/1/clog/…stdb.log`) after these calls                                                                                                                     | holds the arguments of every committed reducer call in the clear: the password given to `set_world_access` and each password given to `admit`, wrong ones included |

The table's last row means a salted hash in a table protects the row, not the world's data
directory, and a password stretched before the call would still leave a password-equivalent in the
log. So no reducer takes one, and the gate checks it (the door, above). A commit log a module with
the door wrote keeps every password given to it; the module cannot erase that log, so a host who set
a password through such a module chooses a new one for the gate.

Measured again on 2.16.1 (2026-11-23): after `join_game` with a name no earlier call used, that
name sits in the host's commit log twice, once in the transaction's inputs record (69 bytes after
the start of the reducer's name, which is followed by the caller's identity, connection id,
timestamp and the argument's length) and once in the `player` row the call inserted. The log still keeps a committed call's
arguments in the clear.

#### (b) How the official server refuses attestation binding

As built, no module build holds an attestation key or a binding table, or declares a bind reducer;
`unbind_world_account` and `drop_world_binding` refuse on a build that names no account service
(`server-module/src/world_binding.rs`). The design below is of a module that binds.

**The design (B1).** The module's two trust lists are constants of the build (fork (e)): the login
issuers whose tokens are accounts, and the attestation keys a bind accepts. The `official` build
holds the production login issuer and no attestation key. The `world` build, which the shell and
the standalone server ship, holds the production attestation keys and no login issuer. So each
release build has one way to be entitled: a login token on the official server, a binding in a
world.

- On the `official` build `bind_world_account`, the reducer that issues bind nonces, the
  owner-relayed form of each (see "The order of calls"), `unbind_world_account` and the owner's
  `drop_world_binding` return one fixed
  error of their own before they decode, read or write anything. An empty key list would
  fail every signature anyway; the fixed error is what lets a test tell the guard from that
  failure.
- On the `official` build `entitled(ctx)` never reads a binding. A binding row that reached an
  official database, by a wrong publish or a restored copy, admits nobody.
- On the `world` build no issuer is listed, so every token is an anonymous guest's and no account
  is provisioned from a login token (the path the unlisted-issuer row above took).
- The builds differ in these constants and nothing else: the tables, reducers, views and client
  bindings are the same.

A binding is checked once and kept. If the official server accepted one, an account would outlive a
refund or a ban there, where a login token is reissued, and re-checked, within the hour.

**Rejected.** B2, a row or flag that marks the database official: a row its owner controls, unset
on a fresh, restored or republished database. B3, nothing in the module, because by fork (c) no
attestation names the official server: the refusal then rests on the official world's own name
rows and on a rule in the account service. B4 (the judge's addition), a database identity compiled
in: a build constant, but a recreated database has a new identity, and it writes one deployment's
name into the module.

| Alternative | What the refusal derives from                                  | Can a host set or unset it                |
| ----------- | -------------------------------------------------------------- | ----------------------------------------- |
| B1          | the build of the module: its list of attestation keys is empty | no                                        |
| B2          | a row or flag in the database                                  | yes: the database's owner writes it       |
| B3          | rows, the world's own names, and a rule in the account service | yes: the database's owner writes the rows |
| B4          | the build of the module: a database identity compiled in       | no                                        |

| Alternative                                  | Gate: derived from a build of the module or a key the official deployment alone holds, never a row or flag | Fails closed when the deployment is fresh or misconfigured (3) | Cannot be changed at run time, by the owner either (3) | One schema and one set of bindings (2) | Fits the lists acs-3 and acs-6 specify (2) | Testable as lpw-15.3 (2) | Fewest new parts (1) | Unweighted, of 30 | Weighted, of 65 |
| -------------------------------------------- | ---------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- | ------------------------------------------------------ | -------------------------------------- | ------------------------------------------ | ------------------------ | -------------------- | ----------------- | --------------- |
| B1, no attestation key in the official build | pass                                                                                                       | 4                                                              | 5                                                      | 5                                      | 3                                          | 5                        | 2                    | 24                | 55              |
| B2, a row or flag                            | fail                                                                                                       | 1                                                              | 1                                                      | 5                                      | 5                                          | 3                        | 4                    | 19                | 36              |
| B3, the name check and the route             | fail                                                                                                       | 2                                                              | 2                                                      | 5                                      | 5                                          | 2                        | 4                    | 20                | 40              |
| B4, a compiled-in database identity          | pass, weakly                                                                                               | 1                                                              | 4                                                      | 5                                      | 5                                          | 2                        | 4                    | 21                | 43              |

B1's one loss on failing closed is a `world` artefact published to the official database: it would
accept bindings, so the official deploy checks the artefact it publishes (fork (e)) and writes no
world name (fork (c)), which leaves a wrong artefact nothing to accept. The result reverses if the
host comes to offer a module a deploy-time value signed by a key only the official deployment
holds, or if only one release artefact may exist, which leaves B4.

**Proved by.** `mod official_build` in `server-module/src/world_binding_tests.rs`: under the
`official` build the unbind and the owner's drop refuse with no write, before any other check, and
`join_game` returns the ownership refusal. `mod each_build`, on every build, shows that the two
refuse exactly when the build names no account service. `just test` runs
`official_build` on a build that names only `official` (`--no-default-features --features
monster-realm-module/official`). acs-6.5 repeats the join half on the
built `official` artefact, on a live host.

#### (c) What the attestation names

As built, the name is what a one-use ticket is issued for, and the module takes no attestation: a
bind below is a design.

The relay it must stop: a hostile host H connects to a victim world V as its own identity, takes
V's nonce for that identity, tells its player's client to bind with that nonce while claiming V's
name as its own, and presents the attestation the client fetched to V. V sees a valid signature,
its own name and that identity's outstanding nonce, and binds H's identity to the player's account.
The nonce is not secret and the design does not rest on it: it ties an attestation to one identity
and one use.

**The design (C2).** The attestation's `aud` is one string, the name of the server as the player's
own software authenticated it:

| The target                                                                  | Its name                  | What authenticated it                                                                                                                                                                                |
| --------------------------------------------------------------------------- | ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Pinned: the invite and the shell document carry the certificate fingerprint | `spki:<fingerprint>/<db>` | the shell completes the connection only to that key                                                                                                                                                  |
| A domain server the client did not pin                                      | `dns:<host>:<port>/<db>`  | the platform's certificate checks for that name; the shell refuses every certificate error and offers no way past one                                                                                |
| A `local` target: the shell's own world, on loopback                        | `spki:<fingerprint>/<db>` | whoever started the host wrote the fingerprint into the shell document: the shell, which confirms the process answering is the child it started, or in development the recipe that started the world |
| Anything else, such as a `private` target over plaintext loopback           | none                      | nothing: the client asks for no attestation                                                                                                                                                          |

- _The spelling._ `<fingerprint>` is the SHA-256 of the world's own certificate key, in the form
  the invite prints. `<host>` is lower-cased, in its ASCII form, with no trailing dot; the port is
  always written. The function that produces a name is not the one that keys the reconnect token,
  which never normalizes a `uri`.
- _Who supplies it._ The party that authenticated the server, never the world and never a page we
  did not serve. For a browser joiner that party is the browser, and the account service derives
  the name from the address it sends the browser back to ("A browser binds a friends server it
  reached by address"). One function computes a name from a target (its kind, `uri`, `db` and
  fingerprint), for the client, the shell and whatever writes a world's names; it lives in the
  client, and the shell imports it as it imports the connection resolver. In the design, the
  desktop shell's main process calls it with the pin it enforced or the address it dialled, and
  calls the attestation route; toward a `local` or `private` target the page calls one function
  that takes the nonce and returns the attestation, and is given no login token.
  The Electron app names a world this way for the one-use ticket of "A private world checks an
  account itself" (`desktop/electron/src/bridgeHandlers.ts` `worldTicketName`; the page's verb
  takes no argument): `spki:<pin>/<db>` under a pin, `spki:<certificate>/<db>` for a world it
  hosts, and the address only for a `wss:` server it did not pin
  (`docs/account-service.md`, "The desktop shell's world tickets").
- _What the world holds._ Its own names, in a private table only its owner writes, and the name a
  ticket was issued for must equal one of them, byte for byte; the design's bind holds an
  attestation's `aud` to the same rule. The shell and the standalone server write `spki:` for the world's own key; a certificate
  for a domain from a certificate authority, or one the host supplies, is named only as `dns:`, so
  a renewal that changes its key changes no name. A `dns:` name is written only while the server
  holds an unexpired, publicly trusted certificate for it, and never for an address literal, a
  single-label name or a name with no registrable domain. An address is named `ip:`, under a
  certificate issued for the world's own key (fork (g) of the browser design below). A server behind the host's own reverse proxy is told its public name
  and port by the host.
- _What the route is given._ The design's `POST /attest` is given the name as an opaque string of
  bounded length, in the request body, and neither logs nor keeps it. As built, `POST /ticket`
  takes the name that way, keeps it with the account for 60 seconds and logs no name. The bind
  route a browser uses derives the name itself and never takes one.
- _A browser._ A page served from an origin the account service registers as a sign-in redirect
  is our page: it may sign in and bind, computing the name itself. No origin is registered yet;
  the first is the development origin, and no page we serve in production targets a private
  world. A page that a world's own gate serves may be the hostile host's own code, and an
  account's login token, which the official server accepts, must never reach it. It never signs
  in and never names the server: it sends the browser to the account service, which returns an
  attestation for the address it sends the browser back to ("A browser binds a friends server it
  reached by address"). That flow is built with a ticket in the attestation's place, for a world
  under `Open`.
- _Before the shell exists._ The only target a build can bind is a `local` one whose shell document
  carries a fingerprint. That optional field is therefore needed by the first slice that binds;
  the pin that enforces it for a `private` target is built. A development world's fingerprint is
  whatever value its recipe writes into both the document and the world's names.
- _Stored tokens._ An invite, a shell document or the address form carries a `uri`, a `db` and a
  fingerprint and nothing else. A reconnect token planted for a world would let a genuine
  connection to that world bind the planter's identity to the player's account.

Against the relay: the player's shell pinned H's certificate, so it names H's key, and V compares
the name with its own and refuses. H cannot present V's certificate without V's private key,
whether it relays or proxies; an invite that mixes V's fingerprint with H's address opens no
connection.

**Rejected.** C1, the key that verifies the client's own world token: a world token is a bearer
token, so a host that proxies the client to the victim world hands it a genuine token under the
victim's key, the client names that key, and the host in the middle holds the token of the
identity that was just bound; in a browser the check runs in the page the host served. C3, the
server's address or the database's identity: private addresses repeat on every network, and a
database's identity is whatever its host says. C2 with a browser flow built now: a page on the
account service's own origin that signs in the player and returns an attestation naming the origin
it returns to. It passes the gate and scores below the shell alone: it puts a redirect in front of
the route, and the names it needs exist already. The operator's ruling requires a browser's way
in all the same (<https://github.com/mdrewt/monster-realm/issues/833>), and "A browser binds a
friends server it reached by address" designs it, for a domain and for a bare address.

| Alternative                          | Gate: a hostile host cannot obtain, by relay or proxy, a binding on another world for an identity it controls | Unforgeable by a hostile host, proxying included (3) | Covers a pinned target, a domain target, the shell's own world and a browser page (3) | What the world must know about itself, and who writes it (2) | Stable across an address change and a certificate renewal (2) | Burden beyond what the specs already hold (2) | What the account service learns (1) | Unweighted, of 30 | Weighted, of 65 |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- | ------------------------------------------------------------------------------------- | ------------------------------------------------------------ | ------------------------------------------------------------- | --------------------------------------------- | ----------------------------------- | ----------------- | --------------- |
| C2, bound from the desktop shell     | pass                                                                                                          | 5                                                    | 3                                                                                     | 3                                                            | 4                                                             | 3                                             | 4                                   | 22                | 48              |
| C2, with a browser flow built now    | pass                                                                                                          | 4                                                    | 4                                                                                     | 3                                                            | 4                                                             | 2                                             | 3                                   | 20                | 45              |
| C1, the world token's key            | fail                                                                                                          | 2                                                    | 5                                                                                     | 4                                                            | 5                                                             | 3                                             | 4                                   | 23                | 49              |
| C3, the address or database identity | fail                                                                                                          | 1                                                    | 5                                                                                     | 2                                                            | 1                                                             | 5                                             | 2                                   | 16                | 36              |

C1 scores highest and fails the gate. The result reverses if browser players of domain servers
must be able to join an enforcing build at launch (then the browser flow is built, with the same
names), or if a relay or proxy through the shell is shown to succeed with the rules above in
place. The first condition holds under the operator's ruling on a browser joiner: the shell binds as
this fork has it, and a browser as the browser design below has it.

**Proved by.** lpw-15.4 is the criterion for a bind: an attestation whose `aud` is another world's
name is refused with no write. The module takes no bind. The
client's half, that the name the client asks for is a function of the authenticated target alone,
is built for tickets (`worldNameFor`, `client/src/net/worldTicket.ts`); `client/src/net/attestation.ts`,
the attestation's bind flow and its not-owned message do not exist. The run over two real hosts and their certificates (a relay, a
proxy, invites that mix one world's fingerprint with the other's address) needs the gate, the pin
and a world opened to friends, which are built; no slice's criterion asks for the run. Until it has
run,
the relay is closed by design. No `world` build holds an attestation key.

#### (e) The build input, and the order of calls

**The design (E2).** The input is the set of cargo features of `monster-realm-module`. Enforcement
is not switched on: a build enforces ownership unless it names `open_join`.

| Feature                           | What it does                                                                    |
| --------------------------------- | ------------------------------------------------------------------------------- |
| `official`                        | a release build: the production login issuer; no account service to ask         |
| `world`                           | a release build: the production account service                                 |
| `dev_issuers`                     | the dev login issuers and account service (`hosted-dev`); ownership is still enforced |
| `open_join`                       | switches enforcement off; implies `dev_issuers`                                 |
| `dev_reducers`, `load_test_zones` | as today; `dev_reducers` implies `open_join`                                    |

The constants are computed in code from the features (`cfg!()`, so every branch is compiled and
linted in every build), and a release feature wins over a dev feature: a build is a release when
it names `official` or `world`; it enforces when it is a release or does not name `open_join`; it
trusts the dev issuers when it names `dev_issuers` and is not a release; it trusts the
production login issuer when it names `official` and not `world`. No build holds an attestation
key. The account service a world asks about
an account follows the same rule (`BuildProfile::world_check_url`): the production one for
`world`, `hosted-dev` for a dev build, none for `official`, for a build that names both release
features and for one that names no feature, whose account-check procedures refuse every call.

| Features named                                  | Enforces ownership | Login issuers trusted | What the build is                       |
| ----------------------------------------------- | ------------------ | --------------------- | --------------------------------------- |
| none                                            | yes                | none                  | the default build: nobody can join it   |
| `dev_issuers`                                   | yes                | dev                   | dev-enforcing                           |
| `open_join`                                     | no                 | dev                   | test                                    |
| `dev_reducers`                                  | no                 | dev                   | test, with the dev reducers             |
| `load_test_zones`                               | no                 | dev                   | load-test                               |
| `official`                                      | yes                | production            | official                                |
| `world`                                         | yes                | none                  | world                                   |
| `official`, `world`                             | yes                | none                  | trusts nothing                          |
| `official`, `open_join`                         | yes                | production            | official: the dev feature has no effect |
| `world`, `dev_issuers`                          | yes                | none                  | world: the dev feature has no effect    |
| `official`, `world`, `dev_issuers`, `open_join` | yes                | none                  | trusts nothing                          |

No row has production trust with enforcement off, and none has production and dev trust together.
A release feature with `dev_reducers` is a compile error, since the constants cannot remove a
reducer; the error is skipped under clippy, whose `--all-features` run (`just lint`) names every
feature at once. The ownership features add or remove no table, reducer, view or type.

**The recipe that produces a shipped module cannot omit it.** There is nothing to omit:
leaving every feature out gives a module that enforces ownership and admits nobody, and enforcement
comes off only by naming a dev feature. `default = []` in `server-module/Cargo.toml`.
`spacetime publish --module-path` and `spacetime generate` build with the default features unless
`--build-options` passes others to the build, so a module published without saying so is that
build: `join_game` answers `ownership required` to every caller and `unbind_world_account` answers
`this server takes no world binding`. One
recipe makes a module to ship, `just release-module <official|world>`: it refuses any other
argument; it builds the module alone, with exactly that feature, `--locked` and
`--no-default-features`, into a target directory of its
own (the e2e and CI builds write a dev module to the shared one) and with the compiler-flag
variables unset; it reads the build's profile back from the artefact, which carries it in a
section of its own (`mr_build_profile`) built from the same constants, and refuses an artefact
whose profile is not the argument; it refuses one that exports a dev reducer; and it writes the
artefact with its SHA-256. The shell, the standalone server and the official deploy embed or
publish that artefact by its hash. The artefact is the thing checked, because
`spacetime describe --json` reads the same for every profile.

**The desktop app's build records which release it is.** `RELEASE_ORDINAL` in
`desktop/electron/build.mjs` is written to `module.json` beside the module's hash. A release of the
desktop app on the newest release line raises it by one in its own commit, whatever it changed; a
fix released on an older line keeps that line's number. The app refuses to open a world that a
build with a greater number published last, and upgrades one from a lower or equal number when its
module differs. A release that keeps the number of the one before it is treated as a rebuild of it,
so the two publish over each other's worlds; nothing checks that a release raised it. A build that
knows no such number lists a world that records one as unreadable and refuses to open it; the world
can still be deleted there. See `docs/DECISIONS.md`, "A world's upgrade is undone from a copy, by
one file's say".

Every site that builds or publishes for anonymous play names `open_join`: in `justfile` (`build`,
`publish`, the playtest recipes, and the first line of `just test`, `ci-fast` and the mutation
recipes, since the module's own tests join), `scripts/smoke-republish.sh`, the local fallback of
`client/e2e/global-setup.ts` and the load smoke in `.github/workflows/nightly.yml`. A site that
builds through the CLI passes `--features open_join` to `spacetime build`, and one that publishes
with `--module-path` passes `--build-options="--features open_join"`; both reach cargo (measured
on CLI 2.16.1: the artefact's section reads `profile=test`, and an anonymous `join_game` is
accepted). A site that leaves the feature out gets the build that admits nobody, so its first join
fails. `just gen`, the bindings-drift eval and `just module-definition` name no feature: the
generated bindings are byte-identical with no feature, `open_join`, `dev_issuers` and `official`
(measured). The recipe and the
reader of the artefact's profile (`just module-profile`) are built. Ranked play reads the
production list (`PRODUCTION_LOGIN_ISSUERS`, in `ranked_enforcement_active` in
`server-module/src/pvp.rs`), not the build's own, so it is inert in every build while that list is
the placeholder, and a test build's guests still play PvP.

**Rejected.** E1, a feature that switches enforcement on: the build cargo produces when nobody says
anything is then the one that admits anyone and trusts the dev keys, and only a test stands
between it and a package. E3, an environment variable at build time: an unset variable is E1's
omission, and the input is in no manifest. E4, a row at run time: fork (b)'s B2.

| Alternative                     | Gate: names a build input, and each side of the switch has a test | A build nobody configured fails closed (3) | Production trust without enforcement cannot be built (3) | Blast radius on existing recipes and tests (2) | Consistent with "Dev-only reducers never ship" (2) | Both sides provable in CI, on the artefact (2) | Simplicity (1) | Unweighted, of 30 | Weighted, of 65 |
| ------------------------------- | ----------------------------------------------------------------- | ------------------------------------------ | -------------------------------------------------------- | ---------------------------------------------- | -------------------------------------------------- | ---------------------------------------------- | -------------- | ----------------- | --------------- |
| E2, enforced unless `open_join` | pass                                                              | 5                                          | 5                                                        | 2                                              | 4                                                  | 5                                              | 2              | 23                | 54              |
| E1, a feature switches it on    | pass, narrowly                                                    | 1                                          | 4                                                        | 4                                              | 2                                                  | 4                                              | 4              | 19                | 39              |
| E3, an environment variable     | pass, narrowly                                                    | 1                                          | 2                                                        | 3                                              | 1                                                  | 3                                              | 3              | 13                | 26              |
| E4, a row at run time           | fail                                                              | 1                                          | 1                                                        | 2                                              | 1                                                  | 3                                              | 3              | 11                | 21              |

Because the precedence is computed in code, a feature given to the compiler from outside cargo
cannot split a release feature from enforcement. The design is reopened if the ownership features
turn out to change the schema or the generated bindings; as built they change neither.

**Proved by.** Both sides, for each consumer:

| Side of the switch | acs-6                                                                                                                                                                                                                                                                                                                                             | lpw-15                                                                                                                                                                                                                                           |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Enforcing          | acs-6.1 to acs-6.3 in `server-module/src/accounts_tests.rs` and `server-module/src/movement_tests.rs`, run under `dev_issuers`; `mod admission_roster` in `server-module/src/privacy_enforcement_tests.rs`, which under `dev_issuers` runs every gated reducer as an admitted caller who is not entitled; acs-6.5 in `evals/account-e2e.eval.mjs`, which builds through `just release-module` and, on a live host, requires an anonymous `join_game` refused, no account for a dev-issuer token, and the artefact's profile; lpw-37.1 in that eval, which builds with no feature named and requires the artefact's profile to be `default` with no login issuer, `join_game` refused for an anonymous token and for an entitled dev-issuer token, and the unbind refused    | lpw-15.7 in `server-module/src/world_binding_tests.rs`, run under `dev_issuers`: a caller with no `world_account` row, and one whose row is not entitled, are refused by `join_game` under `Open`, `Password` and `Allowlist`; `official_build` under `official` |
| Not enforcing      | acs-6.4: the e2e suite's anonymous joins on the `dev_reducers` module (`client/e2e/global-setup.ts`), and the module's own joins in `server-module/src/movement_tests.rs` under `open_join`                                                                                                                                                       | the same joins by an unbound caller, accepted under `open_join`, in `server-module/src/world_binding_tests.rs`                                                                                                                                   |

The rule itself is one function over the build's profile, the caller's claims and its account row, with
the profile an argument, so one test table in `server-module/src/accounts_tests.rs` covers every
row of the table above in a single build; one more test per profile holds the constants to that
table.

**The order of calls.** Every reducer a player plays through asks whether the caller is entitled
(the gate `access::require_admitted`), and a player row exists only through `join_game`. The
bind calls below are the design's: the module declares none, and a world checks an account with
`check_account` or the owner's `check_account_for` (`server-module/src/account_checks.rs`).

- _The official server._ Connect with a login token from the production issuer, then `join_game`.
  The bind is refused.
- _A world whose rule is `Open`,_ a single-player world included. Connect; when the build enforces
  and the identity has no binding, ask the world for a nonce, fetch the attestation, call
  `bind_world_account`; then `join_game`.
- _`Password`._ The gate's door first: it checks the password and admits the identity through the
  owner's `set_world_access`; then as for `Open`.
- _`Allowlist`._ The bind is the admission, so it comes before the connection: the nonce and the
  bind are relayed by the owner (`request_bind_nonce_for` and `bind_world_account_for`, owner-only
  forms that take the joiner's identity). `access::is_admitted` admits an identity with a trusted
  binding exactly while its bound account is a row of `world_allowlist`, so delisting refuses at the
  next check, and an identity with no trusted binding only when it holds a `world_admission` row
  (admitted before, which connects without a bind). The joiner then connects and calls `join_game`.
  The list is read at every check and nothing is stored from it.

An admitted connection that has not bound can read what any connection reads, on every build, as
an unentitled connection can on the official server: the ownership rule gates the reducers a
player plays through, not reading. A connection that is refused the bind plays nothing and can
watch.

#### What this changes in the slices as specified

| Slice          | What the design changes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| lpw-9          | Admission is the owner's: an unadmitted identity is refused every reducer, where lpw-9.2 reads as if its own connection called one. The module takes no password (lpw-20): lpw-9.3's door and count are the gate's (lpw-14.6). The reducer that sets the rule admits the identities then connected. The executing roster test covers the reducer check, and a handler or a filter cannot be declared with the `unstable` feature off. The connect refusal's log line is rate-limited, as the unlisted-issuer one is                                                                                                                                                                                |
| lpw-11         | The preload exposes one more function, which takes a nonce and returns an attestation; lpw-11.1 and lpw-11.3 allow the shell document and no channel. No typed or imported entry carries a reconnect token                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| lpw-12, lpw-14 | The gate has the door endpoint, which it serves itself and never forwards, and the password check, with the Argon2id salt and hash in the world's directory and a count of password checks by source, by identity and over all; the shell reads the rule back before the gate listens beyond loopback. A right password admits the joiner through the owner's `set_world_access`, which also writes the rule, so the call names the rule in force. Not built: the identity behind each socket and the closing of a removed identity's sockets. The two-host relay run of fork (c) has no owner yet                                                                                                     |
| lpw-13         | The shell admits its own player before the rule leaves `Open`; the password the host chooses goes to the gate, never to the module; it writes the world's names at each start, and embeds the artefact `just release-module` wrote, by its hash                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| lpw-15         | It builds the world's private table of names and the owner-only reducer that writes it, and a development recipe that writes one fingerprint into both the shell document and that table; it needs the shell document's fingerprint field, which lpw-18 specifies. The bind and the nonce reducer each gain an owner-only form that takes the joiner's identity, for `Allowlist`. A page a gate serves does not sign in, where the slice has every browser sign in. Its run under the `official` build needs a line in `justfile`, which acs-6 holds. It proves the relay closed in halves, where the slice has it close the relay with a hostile-host rig: that stays open until the two-host run |
| lpw-17, lpw-48 | The standalone command writes the world's names: `spki:` for the world's own key (lpw-17), `dns:` for a domain it holds a certificate for (lpw-48). A host behind its own proxy states its public name and port. The browser design below adds a certificate and a name for a bare address                                                                                                                                                                                                                                                                                                                                                                                                         |
| lpw-18         | The shell document's fingerprint field arrives earlier, with lpw-15. lpw-18.7's browser joiner plays only on a build that does not enforce ownership, until the browser design below is built                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| acs-3          | The `world` it is given is the name above: opaque, bounded in length, in the request body, logged by neither the route nor the proxy in front of it. In the design only the `world` and dev builds embed attestation keys, where the slice has every release build embed the production keys                                                                                                                                                                                                                                                                                                                                                                                                                     |
| acs-6          | Two release builds, not one: `official` trusts the production issuer and `world` trusts none, where the slice has release builds trust the production issuer. The features, the recipe, the artefact's profile, the build and publish sites and the ranked gate of fork (e) are its to build, several outside the files it lists (`scripts/smoke-republish.sh`, `client/e2e/global-setup.ts`, `.github/workflows/nightly.yml`, `server-module/src/pvp.rs` and its tests). The playtest recipes publish the `open_join` build, not the build that names no feature, which admits nobody                                                                                                 |
| acs-11         | acs-11.3's release module is the `official` build                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| acs-12         | Toward a `local` or `private` target the preload hands the page an attestation, never the ID token                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |

### A browser binds a friends server it reached by address

The operator's ruling (<https://github.com/mdrewt/monster-realm/issues/833>, 2026-11-22): a player
at a public computer with no desktop build joins a friend's cloud server from a browser by
navigating to its address, a static IP address included, with security kept. It overrules the
default fork (c) recorded, under which a page a world's gate serves told the player to bind from
the desktop app. Two questions are decided here: (f) how a page a gate serves obtains an
attestation, when that page may be a hostile host's own code and must never hold a login token; and
(g) what names a server a browser reached by a bare IP address. Of this, the standalone server's
half is built: it obtains a certificate for a domain or a public IPv4 address over ACME and lists
the `dns:` or `ip:` name while it holds one (`desktop/electron/src/acme.ts`, `docs/hosting.md`).
Of the bind, the account service's half is built (`POST /bind`, its sign-in and consent pages and
`POST /bind/redeem`; `docs/account-service.md`): it takes no nonce and redeems the code for a
ticket, made at the redemption, not an attestation; an account that does not own the game gets the
not-owned page instead of the consent; and the account is not read again after the sign-in. The
passages below record the design with the attestation.

The page's half and the gate's half are built for a world under the rule `Open` or `Password`.
Under `Password` the page passes the gate's door before it connects (§2, "A browser joiner"), and
the tab's token takes it through the door again at `/bind-return`. The client build
names the account service (`VITE_MR_WORLD_TICKET_ISSUER`), and the desktop build reads the same
value for the gate (`desktop/electron/build.mjs`).

- _The page_ (`client/src/net/bindTicket.ts`, chosen in `client/src/main.ts`). A browser page on a
  `private` target gets this source only when it is the world's own page (an `https:` page and a
  `wss:` world on one host and port). It never gets the OIDC source, so it holds no ID token,
  authorization code or refresh token. Any other browser page on a `private` target has no source,
  and joins as it would a server that checks nothing. A `local` target keeps the OIDC source, and a
  desktop shell its own verb.
- _The press_ is the world gate's row. The page makes a verifier (32 random bytes, base64url),
  keeps it in the tab's `sessionStorage` under `mr.bindVerifier.v1`, and posts a form to
  `<issuer>/bind` with exactly `return` (its own origin), `db` and `challenge` (the base64url
  SHA-256 of the verifier). Before the press it sends the account service nothing and keeps no
  verifier.
- _The return._ The page's one module script, `client/src/entry.ts`, evaluates `bindTicket.ts` and
  only then imports `main.ts`. At `/bind-return` that evaluation reads the fragment, replaces the
  address with `/`, and reads and removes the verifier, whatever the fragment says. The page asks
  for its other chunks and the wasm after that, so a client that fails to start leaves no code in
  the address. It holds a code only for a fragment that is exactly one
  code, with a verifier the tab stored.
- _The redemption._ On the connection's first contact the source posts `code` and `verifier` to
  `<issuer>/bind/redeem` with no credentials, once, and forgets the code before it awaits the
  answer. A `200` with a ticket-shaped `ticket` goes to the world's `check_account`. Anything else,
  or no answer in 15 s, shows "the account service is out of reach" on the world's gate, and the
  next press starts a new bind.
- _A world that already knows the identity_ (not owned, or the character plays on another client)
  asks for no ticket by itself, so a page that came back with a code runs the account check once
  without a second press: only while the code is under 60 s old by the page's clock, and only until
  the identity has joined on that page load.
- _A return that finds the door busy or closed_ waits for the player's press. The code lives 60 s.
- Nothing is logged, no cookie or `localStorage` holds any of it, and `?locale=` is not kept across
  the round trip.
- _The gate_ (`desktop/electron/src/hostGate.ts`). A listener beyond loopback whose build names an
  account service serves `GET /bind-return`, with or without a query, as the client page, with a
  page's refusals. Every page and the shell document carry the world's content security policy with
  the service added to `connect-src` and `form-action <service> https://steamcommunity.com`, and a
  `Referrer-Policy`: `strict-origin-when-cross-origin` for an `https:` service, `origin` for an
  `http:` one. With no service named, `/bind-return` is `404` and no `Referrer-Policy` is sent.
  The rules are `account_service_origin`, `content_security_policy_with_account_service` and
  `referrer_policy` (`desktop/shell-core/src/lib.rs`): the service is `https://host[:port]`, or
  `http://` on `localhost` or `127.0.0.1`. The loopback listener and the Tauri shell send no such
  policy.

Not built: the gate's door relays no bind. The module
takes no bind either:
it holds the world's names (`server-module/src/world_binding.rs`) and no reducer that takes an
attestation, so where the passages below speak of the module's bind they record the design. The one
rule the design wants from it, refusing a second account for a bound identity, is the lpw-23 row of
the last table.

| Fork                                      | Chosen                                                                                                                                                                                                                                                                   | Rejected                                                                                                                                                                                                                                         | Proved by                                                                                                                                                                                                                                              |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| (f) A page a gate serves                  | F6: the page sends the browser to the account service's own origin; the player signs in and consents there; the service redirects back with a one-use code, and the page redeems it for an attestation whose `aud` the service derived from the address it redirected to | F1: the redirect carries the attestation itself. F5: a window on the account service's origin posts it back. F3: the page signs in with a token scoped to its origin. F2: the page signs in and calls `/attest`. F4: approval on a second device | `account-service/src/bind.test.ts`, `bind.redeem.test.ts` and `bindName.test.ts`; `client/src/net/bindTicket.test.ts`, `client/src/main.worldAccount.test.ts` and `client/e2e/browser-bind.spec.ts`                                                      |
| (g) A server reached by a bare IP address | G1: a publicly trusted certificate for the address, issued for the world's own key; the name is `ip:<address>:<port>/<db>`                                                                                                                                               | G4b: a public address named under the world's self-signed certificate. G2: a DNS name we issue for the server's key. G5: desktop only. G4: any address under any certificate. G3: the account service connects and names the key it saw          | `desktop/electron/src/acme.test.ts` and `desktop/e2e/acme.spec.ts`; `account-service/src/bindName.test.ts` over `bindName.vectors.json`                                                                                                                |

| The server                                                                                                             | How the joiner obtains an attestation                                                                                                                                                                          | The attestation's `aud`                                       | What authenticated it                                                                                                                                                                                                                                                                      |
| ---------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| A domain name, with a certificate a browser trusts                                                                     | The page the gate serves posts the world's nonce to the account service's bind route; the player signs in and consents on the account service's own origin; the page redeems the code the redirect brings back | `dns:<host>:<port>/<db>`                                      | The browser's certificate checks for that name. The code exists only in a redirect to `https://<host>:<port>/bind-return`, which a browser completes only to a server showing a certificate it trusts for that host, and is redeemed only with a value the page that started the bind kept |
| A bare IP address, with a publicly trusted certificate for it                                                          | The same flow                                                                                                                                                                                                  | `ip:<address>:<port>/<db>`                                    | The browser's certificate checks for that address, in the same way. Let's Encrypt issues such a certificate only to whoever answers at the address on port 80 or 443, and for 160 hours at a time                                                                                          |
| An address with no publicly trusted certificate: the world's self-signed certificate, at a public or a private address | None from a browser. The desktop shell binds it by its pin                                                                                                                                                     | none from a browser; `spki:<fingerprint>/<db>` from the shell | Nothing a browser can use: a certificate accepted through a warning authenticates nobody                                                                                                                                                                                                   |

Each fork was scored by a judge from one evidence dossier, as the forks above were: 1 (poor) to 5
(excellent) per criterion, the weights fixed before scoring, an alternative that fails its gate
scored and not chosen. A red-team attacked the dossier before the judges read it, and what it broke
is in the design below. The attacker is fork (c)'s hostile host, with two things written out that
the access design leaves unsaid: it cannot get a browser-trusted certificate for an address it
does not control, any more than for a domain, and it is not on the network path between a player
and another server. One thing is added to it: a player's browser may have loaded the hostile
host's page before.

#### (f) How a page a gate serves obtains an attestation

**The design (F6).** The account service gains a bind route beside the design's `POST /attest`
(the service as built serves no attestation route and holds no attestation key). A gate serves one
world.

1. _The nonce._ The page connects to its own gate under the world's anonymous token and takes the
   world's nonce for that identity (`request_bind_nonce`, read through `my_bind_nonce`). Under
   `Password` the gate's door comes first; under `Allowlist` the gate's door relays the owner's
   `request_bind_nonce_for` for the identity whose token the caller presents.
2. _The start._ When the player presses a button, the page makes a random verifier, keeps it in
   the tab's `sessionStorage` with the identity it is binding, and posts a form to the account
   service as a top-level navigation: `POST <issuer>/bind` with `return` (the page's own origin),
   `db`, `nonce` and `challenge` (the SHA-256 of the verifier). Waiting for the press is the
   honest page's rule: a hostile page can post without one, and gains a sign-in the player sees.
3. _The checks._ The service refuses a request that fails any row of the table below, on a page of
   its own, and redirects nowhere. Where the browser says how the request was made
   (`Sec-Fetch-Mode`, `Sec-Fetch-Dest`), the start takes only a top-level navigation.
4. _The sign-in._ The service keeps the posted values in a signed, `HttpOnly`, host-only,
   `SameSite=Lax` cookie named for this one bind, so two binds in one browser do not overwrite
   each other, and runs its profile's sign-in step on its own origin: email and password on the
   dev profiles, and Steam's OpenID where Steam is configured. It issues
   no ID token, authorization code or refresh token to anyone, and starts no session: the cookie
   admits to nothing but this bind. Starting a bind counts against caps of its own, apart from the
   sign-in's (600 per source address and 20,000 in all per 600 s), so a flood of binds does not
   stop sign-ins to the official server. A flood from enough addresses to fill the cap for all does
   stop every browser bind for as long as it lasts.
5. _The consent._ After every sign-in, for an account that owns the game and for one that does
   not, the service shows the server's address exactly as the name will carry it (the host in its
   ASCII form, the port) and the database, says that the server's host will learn the account's id
   and whether it owns the game, and offers Continue and Cancel. Nothing is sent to the server
   before one of the two is pressed.
6. _The answer._ On Continue the service marks the bind spent, so a second Continue signs nothing,
   applies the account's attestation limit (shared with `/attest`), reads the account again, and
   signs the eight claims `/attest` signs, with `aud` derived from `return`:
   `dns:<host>:<port>/<db>` or `ip:<address>:<port>/<db>`, the port always written and the host as
   the URL parser serialized it. It logs the account and the time, as `/attest` does. It holds the
   attestation in memory, with the challenge and the return address, under a random one-use code
   for at most a minute, and answers `303` to `<return>/bind-return#code=<code>`. `/bind-return`
   is one fixed path, the same for every server. On Cancel the fragment is `error=access_denied`
   and says nothing about the account. For an account that does not own the game, Continue carries
   what the design's `/attest` answers for it: the error `not_entitled`, and an attestation that
   says so once lpw-23 has the route issue one.
7. _The redemption._ The page at `/bind-return`, where the gate serves the client page and never a
   redirect, reads the fragment, removes it from the address bar before anything else, and treats
   every field as untrusted text of bounded length. It posts the code and the verifier to
   `<issuer>/bind/redeem`. The service answers with the attestation once, only when the verifier's
   SHA-256 is the challenge the bind started with and the request's `Origin` is the bind's
   `return`. Its cross-origin answer names that origin alone, carries no credentials and is sent
   with `Cache-Control: no-store`; the route reads no cookie. A redemption that fails either check
   leaves the code unspent: the verifier cannot be guessed, and a code that anyone who saw it could
   burn would let them stop a bind.
8. _The bind._ The page calls `bind_world_account` with the attestation on its own connection
   (under `Allowlist` it hands it to the gate's door, which relays `bind_world_account_for` for the
   identity whose token the caller presents), then `join_game`.

Every page of the route sends what the sign-in pages send (`frame-ancestors 'none'`,
`X-Frame-Options: DENY`, `Cache-Control: no-store`) and `Cross-Origin-Opener-Policy: same-origin`.

| What the bind route requires                                                                                                                                                                                                                                                                                  | What it stops                                                                                                                                                                                                    |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST` with a form body; a `GET` is refused                                                                                                                                                                                                                                                                   | The server's address in a URL, and so in a proxy's log, the history or a `Referer`                                                                                                                               |
| `return` is `https:` and is already the URL parser's own serialization of its origin                                                                                                                                                                                                                          | User-info, a path, a query, a fragment, upper case, a written default port and every second spelling of an address (the measurement below)                                                                       |
| The `Origin` header the browser put on the post equals `return`; `null` is refused                                                                                                                                                                                                                            | A page starting a bind that returns anywhere but to itself: in a browser, the address on the consent page is the address of the page the player just left                                                        |
| A domain has no trailing dot, labels of letters, digits and inner hyphens of at most 63, at most 253 characters in all, and at least one label below a suffix of the public suffix list's ICANN section (the name a wildcard rule stands under is a suffix too); nothing under `arpa` or `onion`; the list's default rule is not applied                                                                                                | A single-label name, a made-up suffix (`server.lan`), a special-use name (`.local`, `.internal`, `.test`, `.onion`, `home.arpa`): names that repeat on every network and that no certificate authority certifies |
| An IP address is IPv4 outside the special-purpose blocks, or IPv6 inside `2000::/3` and outside them, and is not IPv4-mapped; the port is not 0                                                                                                                                                               | A private, loopback, link-local or shared address, and a second name for an IPv4 address                                                                                                                         |
| `db` matches `[A-Za-z0-9_-]+` and the name is at most 512 characters; `challenge` is 43 characters of `[A-Za-z0-9_-]`; the form holds `return`, `db` and `challenge`, each once, and no other field                                                                                                        | A name the module's own bound refuses; anything but opaque, bounded text in the bind                                                                                                                             |
| No redirect before Continue or Cancel                                                                                                                                                                                                                                                                         | The service as a redirector to addresses nobody approved, and a site learning, without the player's consent, that a visitor has an account or whether it owns the game                                           |
| The three values ride in the bind's cookie until the consent. From the consent to the redemption, a minute at most, the account, name, return address and challenge wait in memory; that a bind is spent, and the account a Steam reply signed in, stay there until the bind's expiry; a timer drops each. No log holds the address or database, and the database gets only the ticket's record, made at the redemption | A record of which server an account joined                                                                                                                                                                       |

The `local-dev` profile alone also takes a loopback `return`, the three spellings the `set-client`
command takes for a redirect address: `http://localhost:<port>` is signed as
`dns:localhost:<port>/<db>`, and `http://127.0.0.1:<port>` and `http://[::1]:<port>` as `ip:`
names. So the flow runs on one machine; in the design that profile's attestation key is public and
signs nothing a release build accepts.

**What the page is left holding.**

| What the flow hands the page                                                                        | A login token the official server accepts | Why                                                                                                                                                                                                                 |
| --------------------------------------------------------------------------------------------------- | ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The code in the redirect's fragment                                                                 | no                                        | Random; spent by its first redemption and dead after a minute; worth nothing without the verifier; no token of any issuer                                                                                           |
| The attestation the redemption returns, which carries the account's id and whether it owns the game | no                                        | Signed with the attestation key under the issuer name `<issuer>/attest`. No module build holds an attestation key or takes a bind (fork (b)), and as a connection token it names an issuer no build lists     |
| An error word (`access_denied`, `not_entitled`)                                                     | no                                        | One of a fixed list, which says nothing the page could present anywhere                                                                                                                                             |
| The verifier and the challenge                                                                      | no                                        | The page made them itself; they are good for one redemption of one bind                                                                                                                                             |
| Nothing else                                                                                        | no                                        | No ID token, authorization code or refresh token is issued in a bind, and the bind's cookie is `HttpOnly` on the account service's origin, where the page's script cannot read it                                   |

The rest of the account service gives such a page nothing either. `POST /ticket` answers only a
bearer ID token, which the page does not hold. The token endpoint answers across origins only from
a registered client's redirect address and needs that client's code and its verifier; a client has
one redirect address, written by an admin command, and it is not a gate's. The attestation carries
the account's id, as every attestation does, and the consent page says so.

**Against the relay, the proxy and an address that changes hands.**

| The attack                                                                                                   | What the hostile host does                                                                                                                                                                                                                                                                                | Where it stops                                                                                                                                                                                                                                                                                                                                                                                                                            | Outcome                                                                                                                                                                                                                                                                               |
| ------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Relay                                                                                                        | H takes V's nonce for its own identity and has its page start a bind that carries it                                                                                                                                                                                                                      | A page can start only a bind that returns to its own origin, so the name signed is H's; V refuses it with `attestation names another world`, lpw-15.4's check                                                                                                                                                                                                                                                                             | closed                                                                                                                                                                                                                                                                                |
| Relay, with the request made outside a browser                                                               | H posts to the bind route itself, with `return` and `Origin` set to V's origin and V's nonce for its identity                                                                                                                                                                                             | No player is signed in to that request. If H signs in as itself, it reads the code out of the redirect and redeems an attestation for its own account, which `/attest` gives H anyway                                                                                                                                                                                                                                                     | closed                                                                                                                                                                                                                                                                                |
| Proxy                                                                                                        | H serves the page from its own origin and forwards the connection to V, at the application layer or as untouched TCP                                                                                                                                                                                      | Through an application proxy the browser's origin is H's, so the name is H's. Forwarded untouched, the browser is shown V's certificate for an address it did not dial; past that warning the page is V's own and the origin still H's, so the name is still H's                                                                                                                                                                          | closed                                                                                                                                                                                                                                                                                |
| Proxy, from another port of V's address                                                                      | H is another tenant of the same address                                                                                                                                                                                                                                                                   | The port is part of the browser's origin and of the name, so H's port is another name                                                                                                                                                                                                                                                                                                                                                     | closed                                                                                                                                                                                                                                                                                |
| An address that changes hands: what was issued before                                                        | H keeps a code or an attestation from the time it held the address                                                                                                                                                                                                                                        | A code lives a minute and an attestation five; each is spent by one use, and the attestation carries one identity's nonce                                                                                                                                                                                                                                                                                                                 | closed                                                                                                                                                                                                                                                                                |
| An address that changes hands: the past holder, in a browser that never loaded its page there                | H held V's address before V and still has a certificate for it                                                                                                                                                                                                                                            | The code goes to whoever answers at the address when the player binds; H's certificate is of no use off the network path, and expires: within 160 hours for an address, and for a domain name with the certificate's life (90 days by Let's Encrypt's default)                                                                                                                                                                            | closed                                                                                                                                                                                                                                                                                |
| An address that changes hands: the past holder, in a browser that did load its page at that address and port | H's page left a service worker, cached pages or a stored token in that browser. The first two run as V's origin: they start a bind for H's identity on V and redeem it, or read the world token the browser keeps for V. A planted token of an identity H already bound has the player play H's character | Nowhere, in that browser. A service worker answers the navigation before V is asked (measured), so no header V sends reaches that load. The world's port is drawn at random when the world is made, which makes the same origin unlikely; a host who names its port, 443 included, has no such margin. What H binds this way stays bound until the world's owner removes it                                                               | open, in a browser that visited the past holder at the same origin; tracked as R-lpw-19-CHANGEDHANDS                                                                                                                                                                                  |
| An address that changes hands: the new holder                                                                | V moved and still runs, configured for its old address and holding an unexpired certificate for it. H answers at that address, obtains attestations that name it and presents them on V, which it reaches at V's new address                                                                              | V lists an `ip:` or `dns:` name only while it holds an unexpired, publicly trusted certificate for it, rewrites its names at every start and renewal, and removes a name at a refused renewal or an expiry: within 160 hours for an address, unless H forwards the certificate authority's validation to V. For that time H is also the server every browser reaches at the address, and reads each browser joiner's world token outright. A ticket under an `ip:` name stops sooner: V's requests to the account service leave from its new address, every answer reports the address they left from, and V presents an `ip:` name in a redeem, and accepts it in the answer, only while no address has been reported for its family or the address last reported is the name's own and was confirmed under 25 hours ago, the redeeming answer's own report counted (`world_egress`; DECISIONS.md, "A private world checks an account itself: a one-use ticket at first contact, then the account's handle") | closed for a ticket under an `ip:` name, at V's first answer from its new address. Open for a ticket under a `dns:` name, for its certificate's life, and for an attestation under either name, for at most 160 hours after V leaves an address (a domain name: its certificate's life), longer while the new holder keeps V's certificate renewed; what is bound or checked in in that time stays until the owner removes it; tracked as R-lpw-19-CHANGEDHANDS |

The last two rows are what it means to know a server by its address. To a browser the server is
whoever answers there with a certificate it trusts, and an origin keeps what was put in it. Neither
is particular to the bind: both give the same party the page and the stored world token, and the
second is as true of a domain name that changes hands, for the certificate's whole life. The
desktop shell has neither limit, because it knows a server by its key. Two rules on the moved
world's side cut the new holder's time. One is built, for a ticket under an `ip:` name: the world
learns which address its requests leave from, from the account service it already asks at every
check, and stops presenting a name that address contradicts (the last row). The world's host
names the identity it plays as (`set_host_identity`), and the world then asks about that account
about once a day, whoever is connected, so a world left running learns within about a day that its
address changed. A
world whose requests leave from another address than the one it lists (a NAT gateway, a proxy, a
VPN) never confirms its `ip:` name and checks nobody in through it. The other rule is not part of
this design, since it has the server calling one more service: watching the
certificate-transparency logs for a certificate for its address that it did not order, which
answers in the hours a log search takes and not at all while the search cannot be reached. No
design in which the joiner navigates to the server's address closes the first of these two rows,
or the second for a `dns:` name or for an attestation under either name. The one that does, a name that follows the key (G2 below), has
the joiner navigate to a name we issue and has us operate the service that issues it; leaving them
open is this design's default, which the operator may overrule.

Three more rules keep an honest page from binding what it should not:

- _A first bind is for an identity the world issued in this tab._ When a stored token's identity
  has no binding (no row in `my_world_binding`), the page sets the token aside and takes a new
  identity before the bind starts, unless the player says the stored player is theirs: it tells
  them this browser holds a player for this server that no account is linked to, and a new player
  is the choice it offers first. In a browser whatever held the origin before can write its
  storage, and a planted token would bind the planter's identity to the player's account (fork
  (c), "Stored tokens").

  As built, the rule is met by where the token is kept, with no set-aside step and no dialog, and
  the verifier is not stored with the identity. A browser keeps a `private` world's token per tab
  (`tokenPersistenceFor`, `client/src/net/authToken.ts`: `sessionStorage`, keyed by the world's
  address and database), and `forgetDeviceTokens` removes the origin's device tokens. A token
  another host signed is refused by the world, and the client then connects anonymously. The module
  refuses an identity that already holds another account. So the identity a bind checks is the one
  this tab connected with. Three residuals: a duplicated tab copies `sessionStorage`; a browser's
  session restore can bring a tab's storage back; and whatever held the same origin earlier in the
  same tab could have written a token valid at this world (a world that kept its key), which a
  sign-in from that tab would then bind. The last is the planted token narrowed from the device to
  one tab.
- _A later bind never changes the account._ The page presents a new attestation for a bound
  identity only when its `sub` is the binding's account; otherwise it says the stored player
  belongs to another account and offers a new one. Under a bind that replaces a binding with
  whatever attestation an identity presents, whoever holds an identity's
  token can move it to an account of their own; unless the module refuses that, this rule guards
  the honest page and nothing else.
- _The gate's door ties an identity to the caller._ Under `Allowlist` the door relays a nonce
  request or a bind only for the identity whose token the caller presents, so nobody binds
  another joiner's identity.

_How often._ The operator's ruling on account checks
(<https://github.com/mdrewt/monster-realm/issues/848>) has the client bind before every
`join_game`. Through this route each bind is a sign-in and a consent, the page unloads for it, and
the design gives an account 20 attestations an hour. So a page a gate serves asks for a bind when
the world says it needs one (no binding, or the ownership refusal) and otherwise once the binding
is more than a day old, the interval that ruling gives the host's own account. A player who comes
back without an attestation joins on the stored status, as the client does when the issuer cannot
be reached. The ruling leaves the workflow of each kind of world to judgement; this is that judgement
for a browser joiner, a default the operator may overrule.

_What stays on a shared computer._ The history keeps the address of the return, which holds a
spent code. A browser keeps a world's token per tab, in `sessionStorage`, so the next person at
that still-open tab (or a restored session) resumes the player, and closing the tab drops the token.
Another tab or browser is a new identity there, asked for the password again under `Password`. The
desktop app keeps the token on the device.

_What a hostile page can still do._ Choose when to send a player to a sign-in, and send them to a
look-alike of it on another origin instead. Every web sign-in has that exposure, the official
site's included. The address the browser shows and Steam's own second factor stand against it; the
route hands the look-alike nothing.

**Measured** on 2026-11-22; the scripts are not in the repository (section 7).

| What was tried                                                                                                                                     | Result                                                                                                                                                                                                                                                          |
| -------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A prototype of the name rule over 74 return addresses, under Node 24.22.0                                                                          | 11 are signed, among them `https://friends.example.com` as `dns:friends.example.com:443/world-1`, the same with `:8443`, `https://8.8.8.8:8443` as `ip:8.8.8.8:8443/world-1`, `https://[2606:4700:4700::1111]:8443` as `ip:[2606:4700:4700::1111]:8443/world-1` |
| The same host spelled `:443`, in upper case, with a trailing `/`, a path, a query, a fragment, `user@`, `%`-escapes or a trailing dot              | each parses to an origin that is not the string sent, or keeps its dot, and is refused                                                                                                                                                                          |
| `8.8.8.8` spelled `0x8.0x8.0x8.0x8`, `010.010.010.010`, `134744072`, `8.8.2056`, `8.8.8.8.` or in full-width digits                                | all parse to `8.8.8.8` and are refused as a second spelling                                                                                                                                                                                                     |
| `[::ffff:8.8.8.8]`                                                                                                                                 | parses to `[::ffff:808:808]` and is refused as a second spelling; `[::ffff:808:808]` itself is refused as IPv4-mapped                                                                                                                                           |
| `192.168.1.10`, `10.0.0.5`, `127.0.0.1`, `100.64.0.1`, `169.254.1.1`, `[::1]`, `[fe80::1]`, `[fd00::1]`, `[2002:808:808::1]`, `[64:ff9b::808:808]` | refused as not globally reachable                                                                                                                                                                                                                               |
| `[::808:808]`, `[4000::1]`, `[8000::1]`, `[1::1]`                                                                                                  | a rule written as a list of blocks to refuse signs all four; the rule `2000::/3` less the special blocks refuses them                                                                                                                                           |
| `*.example.com`, `a$b.example.com`, `_x.example.com`                                                                                               | the parser accepts each as a host; refused by the label rule                                                                                                                                                                                                    |
| `co.uk`, `server.lan`, `x.local`, `x.internal`, `x.onion`, `x.home.arpa`, `localhost`                                                              | refused; `x.co.uk` is signed                                                                                                                                                                                                                                    |
| `net.BlockList` with a rule for `::ffff:0:0/96`, asked about `8.8.8.8`                                                                             | it matches, so that rule refused every IPv4 address; the mapped form is refused by its prefix instead                                                                                                                                                           |
| A page posts a form across origins, in Chromium 149.0.7827.55                                                                                      | the request line is `POST /bind`, the values are in the body only, and `Origin` is the posting page's origin                                                                                                                                                    |
| The same post from a page whose `Referrer-Policy` is `no-referrer` or `same-origin`                                                                | `Origin: null`; under `strict-origin-when-cross-origin` and `origin` it is the page's origin                                                                                                                                                                    |
| A 303 to `<gate>/bind-return#…`                                                                                                                    | the gate receives `GET /bind-return` with the fragment in neither its request line nor a header; the page reads it                                                                                                                                              |
| The page replaces its history entry with the bare path                                                                                             | the address bar and the Back button hold no fragment; the profile's `History` database keeps the address with its fragment, whole                                                                                                                               |
| The return path answers 302 to another site                                                                                                        | that site's page reads the fragment                                                                                                                                                                                                                             |
| A page opens the account service's page in a new window, then sets that window's location                                                          | without `Cross-Origin-Opener-Policy` the window goes where the opener sends it; with `same-origin` its `opener` is null, the opener's handle reports closed and the window stays                                                                                |
| A server registers a service worker and writes `localStorage`; another server then takes the same origin                                           | the service worker answers the navigation to `/bind-return` and reads the fragment, with no request reaching the new server; with the worker gone, the new server's page reads the value the first one stored                                                   |
| A server serves a page cacheable for a year; another server then takes the same origin                                                             | the cached copy is served, with no request reaching the new server                                                                                                                                                                                              |

**Rejected.** F1, the attestation itself in the redirect's fragment: one endpoint fewer and no
request from the page by script, and the attestation, with the account's id and the server's
address, stays in the browser's history on the shared computer the ruling is about (the measured
row above). F5, a window on the account service's origin that posts the attestation back: the
game page stays loaded, but the sign-in page must keep its opener and so cannot send
`Cross-Origin-Opener-Policy`, and the page that opened it can then send it to another address in
the middle of the sign-in (measured); browsers block a window nobody clicked for, and whether
Steam's pages keep the opener is not ours to decide. F3, the page signs in as a client registered
for its own origin: the name is bound to the origin as in F6, but the page holds a login token,
refused by the official server through the one audience check that passes a token when any entry
of its audience list is allowed (`audience_allowed`), and a refresh token good for 30 days, with
which a hostile page mints attestations for its own name with no player present. F2, the page
signs in and calls `/attest`, lpw-15's contract as written: the page holds an ID token the
official server accepts and names the world itself. F4, approval on a second device: nothing
delivers the answer through the player's browser, so the name is whatever the asking page claims;
it is the remote phishing of RFC 8628 section 5.4.

| Alternative                               | Gate: no login token reaches a page a gate serves; no binding on another world by relay or proxy; done in a browser with nothing installed | Unforgeable by a hostile page, relay and proxy included (3) | What a hostile page is left holding, and for how long (3) | Holds against a page that imitates the sign-in or keeps hold of its window (2) | Works in every current browser, across the Steam step, and when the game page reloads (2) | Burden on the account service and on the slices as specified (2) | What the account service learns and keeps, and what is left on a shared computer (1) | Unweighted, of 30 | Weighted, of 65 |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------- | --------------------------------------------------------- | ------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------- | ---------------------------------------------------------------- | ------------------------------------------------------------------------------------ | ----------------- | --------------- |
| F6, the redirect carries a one-use code   | pass, narrowly: the relay rests on the browser's origin check, and state left at a reused origin is fork (g)'s                             | 4                                                           | 5                                                         | 4                                                                              | 4                                                                                         | 2                                                                | 4                                                                                    | 23                | 51              |
| F1, the redirect carries the attestation  | pass, narrowly: as F6                                                                                                                      | 4                                                           | 5                                                         | 4                                                                              | 4                                                                                         | 3                                                                | 2                                                                                    | 22                | 51              |
| F5, a window that posts the result back   | pass, narrowly: across Steam's pages it is unverified                                                                                      | 4                                                           | 5                                                         | 2                                                                              | 2                                                                                         | 3                                                                | 4                                                                                    | 20                | 45              |
| F3, a token scoped to the page's origin   | fail                                                                                                                                       | 3                                                           | 2                                                         | 2                                                                              | 4                                                                                         | 2                                                                | 1                                                                                    | 14                | 32              |
| F2, the page signs in and calls `/attest` | fail                                                                                                                                       | 1                                                           | 1                                                         | 2                                                                              | 4                                                                                         | 3                                                                | 2                                                                                    | 13                | 26              |
| F4, approval on a second device           | fail                                                                                                                                       | 1                                                           | 2                                                         | 1                                                                              | 2                                                                                         | 2                                                                | 4                                                                                    | 12                | 23              |

F6 and F1 tie on the weighted total: F1 scores 52 without the history measurement and 51 with
it. The judge chose F6 on the unweighted total and on the one difference between them that is
measured; the rubric sets no tie-break. The result reverses if the rule that a gate's page makes
no request to the account service is held to forbid the page's redemption request (F1's form post
is a navigation); if the attestation can be kept out of every address the history records without
such a request (F1 then wins on burden); or if Steam's pages are shown to keep an opener and a
bind before every connection is required (F5's kept page then counts for more, though it still
cannot send `Cross-Origin-Opener-Policy`).

**Proved by.** `account-service/src/bindName.test.ts`: the name for every row of
`account-service/src/bindName.vectors.json` (192 rows, read by `client/src/net/worldTicket.test.ts`
too; a label that is not valid Punycode is signed). `account-service/src/bind.test.ts`: the start,
the pages and the consent. `account-service/src/bind.redeem.test.ts`: a code redeems once, only
with its verifier and from its origin, under the account's ticket limit, and what a bind logs and
stores. `account-service/src/server.test.ts`: the bind through the running service, which issues no
login. `client/src/net/bindTicket.test.ts` and `client/src/main.worldAccount.test.ts`: the page's
half, as built above. `client/e2e/browser-bind.spec.ts`: one Chromium flow against the real gate
(in the test process, TLS under a public-looking name mapped to loopback) and the real
`local-dev` account service: press, sign-in, consent, return, redemption, and the service's
`POST /world/check` answering the ticket for that account under the page's own name. The suite's
module names an account service on the internet and its world has no name, so `check_account`
refuses before it sends anything: no join after a bind, and no world's own check against a real
account service, runs end to end. Also not measured: Steam's pages, a certificate from a public
authority, an `ip:` name, a browser on another machine, any browser but Chromium. The relay and
proxy rows of the table above belong to the run over two real hosts that fork (c) still lacks,
and that run has no slice.

**Measured in Chromium 159**, for the gate's headers:

| What was tried | Result |
| --- | --- |
| An `https:` page posts a form to `http://localhost:<port>` | under the default referrer policy `Origin: null`, which the service refuses; under `origin` the page's origin |
| A form post under a `form-action` that names the account service alone, redirected to Steam's sign-in | the hop to Steam is blocked; naming both origins lets it through |

**Limits of what is built.**

- The fragment is taken off when the page's entry script runs, which is after the document, its
  stylesheet, `/shell-config.js` and that script have loaded. A page whose entry script never
  arrives runs no code, and keeps the fragment.
- From then on the page holds the code and the verifier in its memory alone (the browser's history
  database keeps the returned address, as measured above). A page that fails to start, or is
  reloaded before the redemption, loses that sign-in, and the player presses again.
- A link drop during the redemption loses that sign-in.
- A post the policy blocks still reads as started.
- A clock paused by sleep can hold a lapsed code a little longer.
- An `http://localhost` account service serves only a browser on the host's own machine. The build
  says so, and cannot check that the service it names is the one the embedded module asks.
- `STEAM_SIGN_IN_ORIGIN` is a second copy of the account service's `STEAM_OPENID_ENDPOINT` origin,
  and no test pins the two.

#### (g) What names a server a browser reached by a bare IP address

A browser shows a page nothing about the certificate it accepted and cannot pin one. All it
authenticates is the origin in the address bar, through the public certificate authorities. A host
who takes a domain name, a free dynamic one included, is served by fork (f) with a `dns:` name and
the standalone server's ACME. This fork is for the host who has an address and no name.

**The design (G1).**

- _The certificate._ Given its public IP address, the standalone server obtains a certificate for
  it over ACME, for the world's own key, and renews it. Let's Encrypt issues one for an address
  only on its `shortlived` profile, valid 160 hours, validated by http-01 on port 80 or by
  tls-alpn-01 on port 443 and never by DNS. A browser then reaches `https://<address>:<port>/`
  with no warning. Because the key is the world's own, a desktop shell still completes its pin
  against that certificate: the invite, the fingerprint and the name `spki:` are unchanged for the
  shell.
- _The name._ The account service derives `ip:<address>:<port>/<db>` for a browser joiner: the
  address as the URL parser writes it, an IPv6 address in its brackets, the port always written.
- _When the world lists it._ The standalone server writes an `ip:` or a `dns:` name only while it
  holds an unexpired, publicly trusted certificate for it, never for an address outside the
  globally reachable ranges or a name the bind route would refuse. It rewrites the names at every
  start and at every renewal, and removes a name when the certificate authority refuses a renewal
  or the certificate expires.
- _The port._ A world's public port is drawn at random when the world is made and kept, unless the
  host names one, so the origin is one no earlier server at that address is likely to have used.
- _One world, one origin._ The database in a name is the page's word: every page of one origin is
  one host's. A gate serves one world, so the word is never another host's.

What an `ip:` name does and does not prove:

- It proves who answers at the address when the player binds, and nothing about who answered
  before or will after. The last two rows of the table in fork (f) are its limits.
- A past holder of an address can spend its allowance of certificates (at Let's Encrypt, 5 for the
  same address in 7 days, with no override) and leave the next server there without one for up to
  a week.
- The host keeps port 80 or 443 reachable at the address for a validation every few days, and the
  server keeps its certificate across restarts so that a restart costs no issuance. Every
  certificate, with its address and key, is published in the certificate-transparency logs.
- An IP address cannot be an HSTS host (RFC 6797, Appendix A), so a browser always offers a way
  past a certificate error there. A player who accepts a warning for an attacker on the network
  path has authenticated the attacker. That attacker is outside this design's model, and a public
  computer is where it is likeliest.
- A LAN or other private address is never certified (CA/Browser Forum Baseline Requirements
  section 4.2.2), never signed and never listed. A browser joiner there cannot bind.
- Typed with no `https://`, an address depends on the browser trying `https:` first; the address a
  host hands out is the whole one.

**Rejected.** G4b, the judge's addition: a public address named under the world's self-signed
certificate, with no certificate authority. It passes only because the model takes the attacker
off the network path; no certificate ever expires, so nothing removes a stale name; and every
join, at a public computer too, begins with the player accepting a certificate warning that looks
the same when the certificate is an attacker's. G2, a name we issue for the server's key: we
operate a DNS zone and a certificate broker, give each server `k-<hash of its key>.<zone>` and
answer its DNS-01 challenge, as Tailscale does for its users' machines; Plex gives its users'
servers names and certificates under a domain of its own. The name follows
the key, so it closes both of those rows and, with the zone preloaded for HSTS, the warning as well.
It costs a service that is always on in front of every friends server a browser can join, whose
one compromise is every browser joiner's page; an allowance of 50 certificates a week per
registered domain until the certificate authority grants more; names under our domain pointing at
servers strangers run; and the joiner navigates to a name we made, not to the server's IP address.
G5, an address server stays desktop-only: what the ruling overrules. G4, any address under any
certificate: private addresses repeat on every network (fork (c)'s C3). G3, the account service
connects to the address and names the key it saw: a host that forwards the account service's
connection untouched to the victim, and answers browsers itself, has the victim's name signed and
delivered to its own page.

| Alternative                                             | Gate: a browser with nothing installed joins a server that has an address and no name; a host that never controlled the address gets no binding there by relay or proxy | Closed against relay and proxy by a hostile host that never held the address (3) | What an address that changes hands allows, in both directions, and for how long (3) | What we must operate, what one compromise of it reaches, and what stops when it is down (3) | The ruling as worded: the joiner navigates to the server's IP address (2) | Burden on the host (2) | Burden on the slices as specified (2) | What we and the public learn about servers and players (1) | Unweighted, of 35 | Weighted, of 80 |
| ------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- | ---------------------- | ------------------------------------- | ---------------------------------------------------------- | ----------------- | --------------- |
| G1, a certificate for the address                       | pass, as worded: an address that changes hands is scored, not gated                                                                                                     | 5                                                                                | 2                                                                                   | 5                                                                                           | 4                                                                         | 3                      | 4                                     | 3                                                          | 26                | 61              |
| G4b, a public address under the self-signed certificate | pass, only because the model takes the attacker off the path                                                                                                            | 4                                                                                | 1                                                                                   | 5                                                                                           | 3                                                                         | 5                      | 5                                     | 4                                                          | 27                | 60              |
| G2, a name we issue for the key                         | pass, on its letter: the joiner navigates to a name                                                                                                                     | 5                                                                                | 5                                                                                   | 2                                                                                           | 2                                                                         | 5                      | 1                                     | 2                                                          | 22                | 54              |
| G5, desktop only                                        | fail                                                                                                                                                                    | 5                                                                                | 5                                                                                   | 5                                                                                           | 1                                                                         | 5                      | 5                                     | 5                                                          | 31                | 72              |
| G4, any address under any certificate                   | fail                                                                                                                                                                    | 1                                                                                | 1                                                                                   | 5                                                                                           | 3                                                                         | 5                      | 5                                     | 4                                                          | 24                | 51              |
| G3, the account service names the key it saw            | fail                                                                                                                                                                    | 1                                                                                | 3                                                                                   | 3                                                                                           | 3                                                                         | 5                      | 3                                     | 3                                                          | 21                | 46              |

G5 scores highest and fails the gate: it does nothing. G1 leads G4b by one point, and what
separates them is not in the rubric: a join under G1 shows no warning. The result reverses if we
come to operate a DNS zone and a certificate broker for another reason, or get such a zone onto
the public suffix list cheaply (G2 then wins), if the
ACME code cannot obtain a `shortlived` certificate for an address in practice (only Certbot's
support was confirmed), or if an address that changes hands proves to be a targeted attack and
not a matter of chance, which makes the second criterion a gate that G1 fails.

**Proved by.** For an IPv4 address, `desktop/electron/src/acme.test.ts` and
`desktop/e2e/acme.spec.ts`, the second against Pebble with its validation switched off
(Pebble dials the address it validates, and no public address reaches a test computer): an order
with an `ip` identifier and the `shortlived` profile, for the world's own key; the names written
are exactly those the server holds an unexpired certificate for; a refused renewal and an expiry
each remove the name; a restart issues nothing; an address outside the ranges a certificate
authority certifies is refused before any order. Built for http-01 on port 80 alone, not
tls-alpn-01 on 443, and not for an IPv6 address, which the command refuses: its listener binds
IPv4, and its gate answers to no IPv6 address. `account-service/src/bindName.test.ts` and its
table `bindName.vectors.json` hold the spelling of an address name and the refusal of addresses
outside the globally reachable ranges. The module takes no attestation; it holds the name a ticket
was issued for to the world's names byte for byte, whatever its form.

#### What a joiner is shown at a server whose address has no publicly trusted certificate

| The server                                                                                                           | The build                  | What the joiner is shown                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| -------------------------------------------------------------------------------------------------------------------- | -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Serves the world's own self-signed certificate, at a public or a private address                                     | enforces ownership         | The browser's certificate warning, which the joiner accepts to load the page. Then, where the sign-in button would be, the page says that this server cannot check an account from a browser, and that the way in is the desktop app with the server's invite, or the host giving the server a domain name or a certificate for its address. The page makes no request to the account service. It knows from the shell document the gate serves to a browser, which carries the world's fingerprint exactly when the certificate the gate serves is the self-signed one |
| The same server                                                                                                      | does not enforce ownership | The browser's certificate warning, then the game: no bind is asked for, as lpw-18.7 specifies                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| A private address, a single-label name or a name under no public suffix, from a page that starts a bind all the same | enforces ownership         | The account service's own page, before any sign-in: this address cannot be checked from a browser. It offers no way on and redirects nowhere                                                                                                                                                                                                                                                                                                                                                                                                                            |
| A public address under a self-signed certificate, from a page that starts a bind all the same                        | enforces ownership         | The sign-in and the consent, then the world's refusal, `attestation names another world`, since the world lists no `ip:` name; the page shows the first row's message                                                                                                                                                                                                                                                                                                                                                                                                   |

#### What the browser bind changes in the slices as specified

| Slice                                                | What the design changes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ---------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| lpw-15 (the client's bind flow, which lpw-24 builds) | The attestation has three sources behind its one interface: the shell's function; a sign-in with `/attest` from an origin registered as a sign-in redirect (the development page, toward a `local` target whose document carries a fingerprint); and, for a `private` target on the page's own origin, the bind route. For that third source the page computes no name and never signs in. It starts a bind only from a press; it handles `/bind-return`; it binds a fresh identity when the stored one is unbound and never another account over a binding; it shows the cannot-bind message when a `private` target's document carries a fingerprint. It asks for a bind when the world needs one and once a day otherwise, where lpw-24.1 has every connection, and a return without an attestation is lpw-24.2's case. The one name function gains the `ip:` form for the standalone server that writes it; no client asks for an attestation under it. lpw-1.1's rule counts one navigation to the bind route and one request to redeem, during a bind and at no other time. The bind address is a build value, kept for `local` and `private` targets alone and never given to `connect`; lpw-24 amends the two DECISIONS.md entries that say a `private` target makes no request to the issuer and shows no sign-in ("A target's kind gates telemetry and account sign-in: servers we operate get both, and a single-player world's telemetry is its player's choice" and "The client learns that a server needs an account from its kind or from the first refusal; the menu frame is the sign-in screen") |
| lpw-48                                               | Given a public IP address the command certifies it over ACME (an `ip` identifier, the `shortlived` profile, the world's own key) where lpw-17.5 has it serve the self-signed certificate, and prints the `https:` address for browser joiners beside the invite. It writes `ip:` and `dns:` names by the rule of fork (g) and removes one at a refused renewal or an expiry, while lpw-48.2 keeps it serving the last valid certificate. It draws the world's public port at random unless told one. Its guide, `docs/hosting.md`, is to say which servers a browser can bind, that port 80 or 443 must stay reachable, and that a host behind its own proxy routes `/bind-return` to the gate and never redirects it. If no ACME library it can use orders a certificate for an address, an address server stays shell-only and fork (g) is reopened                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| lpw-18                                               | lpw-18.7's browser joiner plays on an enforcing build where the gate serves a publicly trusted certificate, and "without any other origin" excepts the account service, reached by one navigation and one request during a bind. The gate serves the client page at `/bind-return`. The shell document it serves to a browser carries the fingerprint exactly when the certificate it serves is the self-signed one; the shell takes its fingerprint from the invite, whatever certificate the gate serves. Its page sends a `Referrer-Policy` that discloses its origin, and a content security policy whose `form-action` and `connect-src` name the account service and itself                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| acs-3                                                | A second way to an attestation beside `POST /attest` (the service as built serves no attestation route); a new slice of the account service builds it: `POST /bind`, the consent page and `POST /bind/redeem`, with the checks, the cap and the headers of fork (f). It signs the same eight claims under the same key and log line and one limiter shared by both routes, with `aud` derived and never taken from the caller. The public suffix list and the special-purpose address blocks are snapshots held in the repository and refreshed with a release; a suffix or a block the snapshot lacks is refused. acs-3.5's rule covers the return address, the database, the nonce and the challenge, in logs and in the database. The sign-in step is reached from the bind route as well as from an authorization request, which adds the bind's cookie to the four the request handler passes on (acs-2) and a second address Steam returns to (acs-10)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| The world's names                                    | One more form, `ip:<address>:<port>/<db>`, beside `spki:` and `dns:`. A `dns:` or an `ip:` name is what a browser or an unpinned shell authenticated through a certificate authority, and the account service derives it for a browser; `spki:` is the world's own key, which an address certificate also carries. A name is listed only under an unexpired, publicly trusted certificate, rewritten at every start and renewal and removed at a refused renewal or an expiry. The name the account service derives and the name the one name function computes, for the shell and for whatever writes a world's names, are held equal by one table of vectors                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| lpw-14                                               | A world the shell opens to friends serves its self-signed certificate, so on an enforcing build a browser cannot bind it; the standalone server is what certifies an address. The gate's door is to serve a browser joiner under `Allowlist`: it gives a new identity its token and nonce before the bind, since an unadmitted identity's token connects to nothing, and relays the nonce request and the bind only for the identity whose token the caller presents. Not built: the door relays a ticket, no nonce request or bind                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| lpw-23                                               | `bind_world_account` for an identity that already has a binding refuses an attestation for another account; `unbind_world_account` (lpw-22) is the way to change it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| lpw-2                                                | A world's token in a browser's `localStorage` outlives the visit, at a public computer too, and a player in another browser is another identity. Both stand as specified and are named in R-lpw-19-SHAREDCOMPUTER                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |

### One character per account: what a move carries and what it costs

An account plays one character in a world, whatever the client (DECISIONS.md, "One character per
account in a world: a check under a handle another identity holds moves the character"). When a
check is answered with a handle another identity holds, the transaction that stores the answer
moves the character to the identity the ticket was redeemed for, and the identity it left reads
its `world_move` row through `my_world_move`.

The cost of one move is measured as datastore write calls on the native test host, which counts
an update, an insert and a delete as one each, a delete of an absent row included (the cost test
in `mod character_move` of `server-module/src/account_checks_tests.rs` pins every figure below).
The source holds 100 monsters, five times the 20 species the content defines; the 5 item stacks
the content allows; the 1 quest; one row in every single-row table; two pending challenges; one
export chunk; and an armed re-check. It is not in the game, so its saved position moves.

| Rows                                                         | Writes | How                                                        |
| ------------------------------------------------------------ | -----: | ---------------------------------------------------------- |
| `monster`, `monster_pub`                                     |    200 | one update each per monster                                |
| `inventory`                                                  |      5 | one update per stack                                       |
| `player_quest`                                               |      1 | one update per quest row                                   |
| `player_dialogue_state`                                      |      4 | the claim's re-key (3), then the source's marker deleted   |
| `player_wallet`                                              |      3 | credit, zero, delete                                       |
| `pending_evolution_notice`, `heal_cooldown`, `player_formation`, `player_handle`, `last_position` | 10 | delete and insert, each |
| `profile`, `leaderboard_top`                                 |      4 | delete and insert, each                                    |
| `battle_challenge` and its reaper rows                       |      4 | two challenges deleted, each with its schedule row         |
| `player_conversation`, `export_bundle`                       |      2 | one delete each                                            |
| `world_account`, `recheck_schedule`, `world_move`            |      3 | the handle re-pointed, the re-check disarmed, the record   |
| `world_check_budget`                                         |      1 | the charge, in the transaction before the request          |
| **Total**                                                    | **237** | two committed transactions                                |

So a move costs 2 writes per monster, 1 per item stack, 1 per quest row and about 30 more whatever
the collection holds. A source that is in the game also has its `character`, `move_intent` and
`player` rows deleted, and its live position saved for the destination in place of the re-key.
Besides its own rows, a move reads the whole `profile` table once when the source holds a ladder
profile (the membership rescan, `ranking::refresh_leaderboard_top`).

Not measured: the wall-clock time of a move on a published module. The host refuses a
procedure's request to a loopback or private address (P2 in section 2 of
`docs/refactors/account-checks.md`), so on a local host the move runs end to end only inside that
document's network-namespace rig, and that run was not made.

### The design later work elaborates against

The own-issuer design, with the attestation verified as a reducer argument under the world's own
anonymous token, and the access design above. LP4 (sign in once, then offline) and LP6
(private-server access) elaborate against it. An in-module verifier is measured: Ed25519,
108.4 µs a check against a budget of 5 ms. Our own account service issues world tickets and
answers world checks (`account-service/src/worldTicket.ts`); it serves no attestation route and
holds no attestation key. The module holds no verifier and takes no attestation: a world checks an
account itself (DECISIONS.md, "A private world checks an account itself: a one-use ticket at first
contact, then the account's handle"). The name function `spki:`/`dns:`/`ip:` is built for tickets
(`worldNameFor`, `client/src/net/worldTicket.ts`). What is not built: the module's bind, the
client's attestation bind flow (asking for an attestation, `client/src/net/attestation.ts`, the
not-owned message for a bind), the shell and gate halves beyond the certificate, the pin, the
shell's naming of its world and opening a world to friends, the development recipe that writes a
world's names,
and the run over two real hosts. On a `world` build no account exists, so `delete_account` and
`request_data_export` cannot be reached by a bound player there; the host owns that data and
deletes rows over SQL or drops an identity's account with `drop_world_binding`, and a player erases their own link with `unbind_world_account`, which also erases the character their identity owns there (and is refused during a battle or a trade). The audience-scoped fallback
(tokens from the account issuer addressed to one server, with the official module's audience
check as the single defence and a private host that learns official identities) is not the route:
a verifier builds and fits the budget. Its one untested question is answered: the audience check
holds on the host's HTTP routes.

## 4. Footprint

Modest-machine profile: the host process is confined to the two sibling hardware threads of one
core (as the virtual machine reports the topology) and to 2 GiB of memory with no swap. The machine
under it is a 16-core workstation, so this bounds parallelism and memory only. Clock speed and disk
speed are not modelled: a laptop core is slower than these and its disk slower than this one. One
run on real low-end hardware replaces the profile when one is available. Method, commands and
per-run numbers are in section 7.

Each cell is the median of three runs, with the range of the three in brackets.

| Condition             | Runs | Window, min | Peak resident memory, MiB | Resident memory at window end, MiB | CPU, % of one thread | Commit log growth, MiB per hour | Data directory growth, MiB per hour |
| --------------------- | ---- | ----------- | ------------------------- | ---------------------------------- | -------------------- | ------------------------------- | ----------------------------------- |
| Nobody connected      | 3    | 60          | 220.4 (212.9 to 221.4)    | 156.2 (153.7 to 164.0)             | 0.65 (0.63 to 0.65)  | 0.00 (0.00 to 0.00)             | 0.01 (0.01 to 0.01)                 |
| One idle player       | 3    | 30          | 220.8 (203.5 to 221.9)    | 192.1 (177.7 to 198.7)             | 0.89 (0.89 to 0.89)  | 1.24 (1.24 to 1.24)             | 1.26 (1.26 to 1.26)                 |
| One walking player    | 3    | 30          | 207.5 (198.7 to 210.7)    | 173.0 (162.5 to 176.0)             | 1.46 (1.43 to 1.47)  | 8.21 (8.21 to 8.21)             | 8.23 (8.23 to 8.23)                 |
| Eight walking players | 3    | 30          | 216.4 (214.8 to 219.1)    | 184.9 (167.0 to 190.9)             | 3.92 (3.92 to 3.92)  | 44.99 (44.99 to 44.99)          | 45.01 (45.01 to 45.01)              |

- _Peak resident memory_ is the process's high-water mark since it started. In every run it was
  set while the module was being published, so it does not vary with the condition; _resident
  memory at window end_ is what the host held in play. _CPU_ is processor time used over the window
  divided by the window: 100 % is one hardware thread busy.
- _Nobody connected_: a world with the module published and no client, ever.
- _One idle player_: the real client in a headless browser, joined, sending no input (0
  move intents sent across the three runs).
- _One walking player_ and _Eight walking players_: `mr_load_driver` clients sending one move
  intent every 200 ms, the fastest a character walks; every level report was valid, with all
  clients connected and no intent rejected. The eight-player row is a walking-only floor: the
  driver sends movement and nothing else, and its clients hold only the character subscriptions, so
  a friends server with battles and trades costs more than this.
- A cross-check, one run: the real client walking at the same rate (9,450 intents, none
  rejected) cost 1.34 % of one thread and 8.47 MiB of commit log per hour, against
  1.46 % and 8.21 for the driver.

**What the numbers say.**

- With nobody connected the host wrote no commit log in any run; its data directory grew only by
  log files. The only reducer that ran was the heartbeat, once a minute (61 calls
  per host by the end, from each host's own counters).
- A connected player who stands still is not free: the movement tick runs five times a second
  while anyone is in a zone, and each tick commits a transaction, about 72
  bytes of commit log each, 1.24 MiB an hour.
- Walking writes 8.21 MiB an hour for one player and 44.99 for eight. No run
  saw the commit log shrink, and the host wrote one snapshot when the world was created and none
  in the window after it, so within the time measured a world's disk use grows by this much for
  every hour played. What a later snapshot changes was not observed.
- Resident memory at the end of a window was never more than 2 % above its value at the start, and
  no host's scope peaked above 202 MiB of the 2048 allowed.
- The three runs of a condition agree within 4 % on CPU and on commit-log growth.

Start-up, from the host process starting to the client's first frame with its own character drawn:

| Path                                     | Runs | Host answers, ms | Module published, ms | Page navigation to that frame, ms | Process start to that frame, ms |
| ---------------------------------------- | ---- | ---------------- | -------------------- | --------------------------------- | ------------------------------- |
| Open an existing world, returning player | 3    | 95 (90 to 101)   | none                 | 422 (418 to 425)                  | 538 (536 to 551)                |
| Open an existing world, new player       | 3    | 98 (96 to 98)    | none                 | 353 (349 to 366)                  | 472 (470 to 487)                |
| Create a world                           | 3    | 115 (104 to 120) | 1179 (1174 to 1186)  | 331 (315 to 397)                  | 1651 (1628 to 1718)             |

- _Open an existing world, returning player_: the data directory already holds the world and the
  page starts with the player's reconnect token in session storage, so the same identity resumes
  (each run checked that it did). This is the launch a player repeats under a shell that keeps the
  token (section 3).
- _Open an existing world, new player_: the same world, a fresh browser context, so a new player
  joins.
- _Create a world_ starts from an empty data directory and publishes the module before the client
  loads; the publish is most of it.
- The browser process was already running, the page was served from loopback by `vite preview`,
  and the files were in the page cache. A desktop shell adds its own start to these. The
  one-minute load average during these runs was between 0.2 and 0.6.

### Under the Electron shell

Measured on 2026-12-24 with the Electron app of `desktop/electron` hosting one world: the app starts
the host itself (`spacetimedb-standalone` 2.16.1) and the player is the real client in the app's own
window, connected through the host gate. The profile, the windows and the sampling are those above,
and the host is confined as there; the app's other processes run on other threads (section 7 has the
method and the per-run numbers). Three things differ from the table above, so its rows and these are
not a before and an after: the host is 2.16.1 where that one was 2.11.0, the module is this
repository's at commit `3de489a5`, and the world exists before the host starts. These windows open a
world that exists, so no module is published in the measured process, and the publish is what set
the peak above. A host that creates its world under the app is measured apart, at the end of this
part.

| Condition          | Runs | Window, min | Peak resident memory, MiB | Resident memory at window end, MiB | CPU, % of one thread | Commit log growth, MiB per hour | Data directory growth, MiB per hour |
| ------------------ | ---- | ----------- | ------------------------- | ---------------------------------- | -------------------- | ------------------------------- | ----------------------------------- |
| One idle player    | 3    | 30          | 145.4 (145.1 to 145.4)    | 129.0 (118.4 to 132.8)             | 1.02 (1.02 to 1.13)  | 1.39 (1.39 to 1.40)             | 1.41 (1.41 to 1.41)                 |
| One walking player | 3    | 30          | 148.7 (145.6 to 149.1)    | 130.2 (120.3 to 133.2)             | 2.65 (2.64 to 2.67)  | 10.81 (10.81 to 10.82)          | 10.83 (10.82 to 10.83)              |

- _One idle player_: joined, the window open, no key pressed (0 move intents sent across all six
  idle windows). The three apps of these windows, pinned to six threads, were the load on the
  machine: a one-minute load average of 6.37 (median), so the idle row's CPU figure is not free of
  that load either.
- _The idle windows were taken twice._ The first three ran while the three walking apps and the app
  of the section 5 capture ran, the apps on sixteen threads and each drawing in software, at a
  one-minute load average of 16.49 (median). They read 1.54 (1.52 to 1.55) % of one thread, over the
  1.4 % budget of section 6. The likely cause is the machine's load, not the host's work (inferred):
  the capture's host, the same binary on a copy of the same world with one idle player, used 1.72 %
  of a thread averaged over its first 32 minutes, while those apps ran, and 0.90 % over 90 seconds
  once they had stopped. The first of those two averages also takes in that host's own start and
  about a minute after the load had ended. The row above is the second three; both sets are in
  section 7.
- _One walking player_: an arrow key held in the app's window, swapped for the opposite one when the
  character stops moving. These windows ran beside the first three idle ones, so their CPU figure
  carries the same load as those (a 30-second window of the same walk on the machine while it was
  quiet read 1.59 %); the growth figures count bytes and do not. The three runs sent 5.05, 5.05 and 5.05
  move intents a second over the window (a character walks at most 5 a second), 27,313 in all, 0
  rejected.
- The commit log grows faster here than in the table above at the same rate of intents: 10.81 MiB an
  hour walking against 8.21 (8.47 for the real client), and 1.39 idle against 1.24. The host version
  and the module both differ between the two; which accounts for it was not separated.
- The gate runs in Electron's main process, outside the host's scope. What it costs is not in these
  numbers and was not measured.
- No run saw the commit log shrink. Resident memory at the end of a window was at most 0.2 % above
  its value at the start, and no host's scope peaked above 114 MiB of the 2048 allowed. In every run
  the peak was set before the window began. The three runs of a condition agree within 11 % on CPU
  and within 0.2 % on commit-log growth.

Against the single-player budgets of section 6, each measured figure the median of three runs:

| Budget                                          | Measured | Budget | Unit            | Within                                         |
| ----------------------------------------------- | -------- | ------ | --------------- | ---------------------------------------------- |
| Memory, peak since the server started           | 252.8    | 330    | MiB             | yes, the app creating the world                |
| Idle CPU, the player standing still             | 1.02     | 1.4    | % of one thread | yes, the second set; the first read 1.54, over |
| Start-up to playable, opening an existing world | 573      | 800    | ms              | yes                                            |
| Disk growth, the player walking without pause   | 10.83    | 12     | MiB per hour    | yes                                            |

- _Memory_ is the peak of a host that creates its world under the app, from the table at the end
  of this part: the budget's peak includes creating the world. A host that opens a world that
  exists peaks at 148.7 MiB, the higher of the two conditions' medians above.
- _Idle CPU_ is the second set of idle windows. The first set read 1.54 %, over the budget, and
  was taken again because it had not followed section 7's method (seven apps at once, on sixteen
  threads, not six); the choice to take it again was made after that figure was seen. Both sets'
  rows are in section 7.
- _Start-up_ is the returning player's path, from the table below.

Start-up under the app, from the host process starting to the client's first frame with its own
character drawn:

| Path                                     | Runs | Process start to that frame, ms |
| ---------------------------------------- | ---- | ------------------------------- |
| Open an existing world, returning player | 3    | 573 (563 to 591)                |
| Open an existing world, new player       | 3    | 560 (555 to 564)                |

- The clock starts when the app's child process starts, so Electron's own start is left out (about
  142 ms from launching the app to that moment, on the median of the six runs). Everything after it
  is in: the host answering, the app's check that the answer is its child's, a ping through the
  gate, the window, the page loaded from the app's scheme, the connection through the gate and the
  first frame.
- Every run starts the app afresh, with its files in the page cache. The returning player's runs
  share one user-data directory and each resumed the same identity; the new player's runs each use
  an empty one. The one-minute load average was between 0.17 and 0.48.

A world created under the app, measured on 2026-12-24 at commit `6ea250e3`: the app starts on an
empty user-data directory, the launcher's own field and button create a world, and the host the app
starts for it has the module the build embeds published into it, loads the content and serves the
player's connection. The host is confined as above and the app pinned to six other threads; the
runs are one after another.

| Path                       | Runs | Peak resident memory, MiB | Scope memory peak, MiB | Resident memory 60 s after the first frame, MiB | Process start to the first frame, ms |
| -------------------------- | ---- | ------------------------- | ---------------------- | ----------------------------------------------- | ------------------------------------ |
| Create a world, new player | 3    | 252.8 (248.6 to 257.1)    | 231.1 (227.9 to 236.4) | 238.7 (181.6 to 241.5)                          | 1896 (1882 to 1948)                  |

- The peak is set before the first frame: in each run the high-water mark at the first frame is the
  one read 60 seconds later. It is 104.1 MiB above the peak of a host that opens a world that
  exists. The likely cause is the publish (inferred, not separated): it is what sets the peak of a
  host started directly, in the first table of this section.
- The module is the `open_join` build (3.6 MiB, sha256 `45a28ac6…f69cb6`), the one the desktop
  end-to-end spec embeds. The build a packaged app embeds enforces ownership and was not measured.
- The time to the first frame is not held to the start-up budget, which is for opening a world
  that exists: it takes in the publish and the content load.

### The standalone server, nobody connected

Measured on 2026-12-25 with the server package `just server-package` assembles
([`hosting.md`](hosting.md)) at commit `52073b3b`: `monster-realm-server.cjs create`, then `start`
under `Open` on the machine's own address, and nobody connects. The first start creates the
world's database with the module the package embeds (the `world` build, sha256
`dd622764…b07ce9`). The host the command starts (`spacetimedb-standalone` 2.16.1)
is confined as above. The command's own process (Node 24.22.3) stays beside it for as long as the
world is served: it holds the gate in front of the host and the TLS listener friends reach. It is
pinned to six other threads and its memory is not limited.

Each cell is the median of three runs, with the range of the three in brackets.

| Condition                                      | Runs | Window, min | Peak resident memory, MiB | Resident memory at window end, MiB | Host CPU, % of one thread | Command CPU, % of one thread | Data directory growth, MiB per hour |
| ---------------------------------------------- | ---- | ----------- | ------------------------- | ---------------------------------- | ------------------------- | ---------------------------- | ----------------------------------- |
| Nobody connected, under the standalone command | 3    | 60          | 259.6 (252.6 to 261.4)    | 169.4 (150.3 to 187.5)             | 0.58 (0.58 to 0.58)       | 0.002 (0.002 to 0.002)       | 0.01 (0.01 to 0.01)                 |

- _Host CPU_ is the processor time of the host's scope over the window. _Command CPU_ is the
  processor time of the command's process over the same window, from `/proc/<pid>/stat`, which
  counts in hundredths of a second. The memory columns are the host's.
- Host and command together cost 0.58 % of one thread on the median run and
  0.58 % on the highest, within the friends-server idle budget of 1.0 % (section 6). That
  budget was set from a host started directly, with no gate and no listener beside it.
- The command's process held 64.8 (64.8 to 69.5) MiB of resident memory at the end of the
  window. No budget covers it.
- The peak is set while the module is published, at the world's first start, as in the first
  table of this section. Every run's is under the friends-server memory budget of 330 MiB.
- Each command was stopped with SIGTERM at the end of its window, exited 0 and left no host.
- The three runs are concurrent. The one-minute load average over the windows was 0.27
  (median of the three runs' medians) and 0.90 (highest), on 32 threads. Beside the runs, the
  session that made them edited, committed and pushed files, and agents with no shell read and
  wrote files; no build, test, index or other measurement ran in the windows. Two idle
  `spacetimedb-standalone` hosts left by other sessions' desktop end-to-end setups ran throughout,
  pinned to nothing, so they could run on the measured threads.
- Not measured: a world under `Password`, a world with a friend connected through the listener,
  the `open_join` module, and Windows or macOS.

## 5. What the host sends off the machine

**Result.** In this run the standalone host attempted no connection off the machine. From before
its process started, through start-up and 65 minutes, the capture recorded no name lookup and no
packet addressed off the machine.

Observed window: 65 minutes, from before the host process started.

**Method.** A packet capture in a network namespace built for the purpose. The namespace has a
loopback interface and one dummy interface that holds the IPv4 and IPv6 default routes, so any
packet addressed off the machine is sent to the dummy interface, and the resolver named in
`/etc/resolv.conf` is itself off the machine, so a name lookup is such a packet. A capture on a raw
packet socket recorded every frame on every interface for the whole run; only loopback TCP to and
from the host's own port was counted without being logged. It wrote a count line every 60 seconds:
65 of them across the window, never more than 61 seconds apart.

Inside the namespace ran the capture, the host, `curl` (the module publish over the HTTP API, and
the controls below) and one `mr_load_driver` client. A capture cannot say which process sent a
frame, so the result rests on there being no frame to attribute. The host ran across its start-up
on an empty data directory, two minutes with nothing published, the publish, ten minutes of the
driver walking, and then with nobody connected. The capture saw 14,868 loopback packets on the
host's own port and no other frame.

A positive control closed the window, to show the capture sees an attempt: a TCP connection to a
public IPv4 address, a name lookup, and a TCP connection to a public IPv6 address, each made on
purpose and each recorded on the dummy interface (3, 4 and 3 frames).

What the method does not see: an attempt that fails before a packet is built (a socket bound to a
device that does not exist); what a host would send after a first contact succeeded, since here
none could; and frames the capture socket dropped, whose counter was not read (the run carried
about 4 packets a second).

**What makes a host call out.** Three things, none of which happened in the window above:

- _A token naming another issuer._ Presented, after the window, with a token whose `iss` was
  `https://lpg0-issuer.example.org`, the host looked that name up (4 lookup packets captured; the
  request was answered 401) and its
  log names the URL it tried, `/.well-known/openid-configuration` under that issuer. The host has
  no list of allowed issuers: any `http` or `https` issuer named in a token is fetched
  (`crates/core/src/auth/token_validation.rs`, lines 233 to 240 and 420). So a client decides
  where a host connects. A host's own tokens name "localhost" and the local-play plan offers these
  worlds no account token, so a client built to that plan does not cause it; anyone who can reach
  a friends server's port can.
- _A module that asks._ Procedures may make outbound HTTP requests unless the host's `config.toml`
  sets `[module-http] enabled = false`. This module defines four, the account checks
  (`server-module/src/account_checks.rs`), and on a build that names no account service each answers
  before it asks anything.
- _The command-line tool_, which is a different program from the host and was kept out of the
  namespace. It was not observed.

The host listens on every interface unless told otherwise (`--listen-addr` defaults to
`0.0.0.0:3000`); a single-player world passes a loopback address.

### The Electron app and the host it starts, together

**Result.** In this run neither the Electron app nor the host it started attempted a connection off
the machine. From before the app started, through its start, the host's start and 65 minutes of one
player in the hosted world, the capture recorded no name lookup and no packet addressed off the
machine.

Measured on 2026-12-24 by the method above, with the whole app inside the namespace: Electron 45.8.2
under a virtual display, started with `--no-sandbox` on a fresh user-data directory, with every
process it starts, among them the host (`spacetimedb-standalone` 2.16.1 behind the gate, with module
HTTP enabled in its `config.toml`). Nothing else ran there but the capture and a once-a-minute note
that the host was alive. The capture started before the app. It logged every frame that was not
loopback to loopback and every name lookup wherever addressed, and counted the rest: 65 count lines
before the control, never more than 60 seconds apart, 27,127 loopback packets and no other frame.
The loopback traffic was 11 address pairs: the page to the gate and the gate to the host, 13,611
packets each by the end, and the app's own checks of its host before it opened the page. The player
joined and stood still; the world's commit log grew through the window at an idle player's rate
(1.36 MiB an hour), so a client was connected through the gate throughout.

The positive control closed the window as above, made from inside the namespace while the app ran: a
TCP connection to a public IPv4 address, one to a public IPv6 address and a name lookup, recorded on
the dummy interface as 3, 8 and 4 frames (and 1 more that the kernel sent to find the IPv6 route's
gateway). Then the app was sent SIGTERM: its host had exited and its record was gone within ten
seconds.

**What the default spell-check languages send.** With the session's languages left at their default,
the same capture recorded 28 lookups of `redirector.gvt1.com` in the first 30 seconds after the app
started. The sockets were Electron's main process's and its network service's (read from `ss -uanp`
at the time; that output was not kept); the host alone, on the same world, sent nothing in 45
seconds. Chromium fetches a dictionary from that name for each language a session spell-checks in.
The app's session checks in none (`setSpellCheckerLanguages([])` in `desktop/electron/src/main.ts`),
as in the run above; `--disable-component-update`, `--disable-background-networking` and switching
the spell checker off without clearing its languages each left the lookups in place.

Not covered: the standalone server command's own outbound traffic (its gate, its certificate orders and
its account checks); the app on Windows and macOS, where Chromium's start differs (macOS spell-checks
through the system); the app with Chromium's sandbox on, as it runs in play; a packaged app and one
started from Steam; the Steam binding; a network that answers, where a lookup that succeeds can lead
to requests this one could not show; a window longer than 65 minutes; a link the player opens in
their browser. What the method does not see is as above.

## 6. Budgets

Absolute numbers for the modest-machine profile of section 4, measured with the method of
section 7. Each derives from a median reported above and is at most twice it. A budget is compared
only with a run on the same profile, by the same method, in the condition its row names; work that
changes what the host does per tick, per connection or at start-up re-measures and holds these.

| Budget                                                               | Median it derives from | Budget | Unit            | Headroom              |
| -------------------------------------------------------------------- | ---------------------- | ------ | --------------- | --------------------- |
| Single-player world: memory, peak since the server started           | 220.8                  | 330    | MiB             | 1.49 times the median |
| Single-player world: idle CPU, the player standing still             | 0.89                   | 1.4    | % of one thread | 1.57 times the median |
| Single-player world: start-up to playable, opening an existing world | 538                    | 800    | ms              | 1.49 times the median |
| Single-player world: disk growth, the player walking without pause   | 8.23                   | 12     | MiB per hour    | 1.46 times the median |
| Friends server: memory, peak since the server started                | 216.4                  | 330    | MiB             | 1.52 times the median |
| Friends server: idle CPU, nobody connected                           | 0.65                   | 1.0    | % of one thread | 1.54 times the median |
| Friends server: start-up to playable, opening an existing world      | 538                    | 800    | ms              | 1.49 times the median |
| Friends server: disk growth, eight players walking                   | 45.01                  | 68     | MiB per hour    | 1.51 times the median |

- _Memory_ is peak resident memory since the host started, world creation included. Creation sets
  the peak today in both rows, so this budget bounds what the host ever holds and does not bound
  growth in play: resident memory at window end (section 4) is the number that shows that.
- _Idle CPU_ for a single-player world is the player standing still, the idle such a world has;
  for a friends server it is the host with nobody connected, an always-on server's idle.
- _Start-up to playable_ is the same host and module for both, so both rows derive from "Open an
  existing world, returning player". It excludes the shell's own start.
- _Disk growth_ is the whole data directory. The friends-server row, like its memory row, comes
  from the walking-only floor: it is the least a friends server needs, to be set again when
  battles and trades are measured.

## 7. Method

**Machine.** AMD Ryzen 9 9950X (16 cores, 32 hardware threads), 45 GiB visible, Ubuntu 24.04.4
under WSL2 (kernel 6.18.33.2), data on ext4 over a virtual disk. Other work ran on the machine
during the runs; the one-minute load average over the windows was 5.8 (median) and
23.0 (highest), on 32 threads.

**Software.** `spacetimedb-standalone` 2.11.0 (sha256 `71b5cff7…a72729`), started directly, not
through the `spacetime` command-line tool. The module is `monster_realm_module.wasm` from
`spacetime build --module-path server-module` at commit `0e7a089d` (2.9 MiB, not run through
`wasm-opt`). The load driver is `cargo build --release -p sim-harness --bin mr_load_driver`. The
browser client is `vite build` of `client/` with the development hooks kept (`NODE_ENV=development`,
`--mode development`) so `window.__game()` reports what was drawn, served by `vite preview`, in
Playwright's Chromium 149, headless.

**Constraints.** Each host ran in its own systemd scope with a memory limit, pinned to one core's
two threads; every driver, browser and web server was pinned to six other threads:

```sh
systemd-run --user --scope --unit=<run> -p MemoryMax=2G -p MemorySwapMax=0 \
  taskset -c <a>,<a+1> spacetimedb-standalone start --data-dir <run>/data \
  --jwt-key-dir <run>/keys --listen-addr 127.0.0.1:<port> --non-interactive
curl -X POST http://127.0.0.1:<port>/v1/identity            # the owner's token
curl -X PUT http://127.0.0.1:<port>/v1/database/lpg0 -H "Authorization: Bearer <token>" \
  -H "Content-Type: application/wasm" --data-binary @monster_realm_module.wasm
mr_load_driver --run-id <run> --server http://127.0.0.1:<port> --db lpg0 --clients-start <n> \
  --clients-step 1 --clients-max <n> --hold-scrapes 64 --scrape-interval-ms 30000 --move-rate 5
```

**Runs.** Thirteen hosts ran at once, each on its own core with its own fresh data directory:
three per condition and the one cross-check. A run is: start the host, publish, start the load,
wait 60 seconds, then the window. The three runs of a condition are therefore concurrent, not
consecutive. The eight-client driver ran more threads than the six it was pinned to and says so in
its report; its level was valid and its send count matched its rate.

**Sampling.** Every 5 seconds: resident memory and its high-water mark from `/proc/<pid>/status`,
processor time from the scope's `cpu.stat`, and the apparent size of each part of the data
directory (`replicas/1/clog` is the commit log). The window is a span of samples: from the first
sample after the 60-second wait to the first sample a full 60 minutes (nobody connected) or
30 minutes (every other condition) later. The driver also reads the host's `/v1/metrics` every
30 seconds, which the walking rows therefore include.

**Start-up.** One script per run: start the host as above and note the time; poll `/v1/ping` every
5 ms until it answers; open the page in a new browser context; wait, checking every animation
frame, until `window.__game().rendered` contains the player's own entity. "Create a world" publishes
before opening the page. Both "Open an existing world" paths reuse the first created world's data
directory; the returning-player path writes that run's session-storage entries into the new
context before any page script runs and checks that the identity is the first run's.

**Off-machine capture.** `unshare -Urn`, then inside it: `ip link add dummy0 type dummy`, IPv4 and
IPv6 addresses and default routes on it, router solicitations off, the capture (a Python
`AF_PACKET` socket over all interfaces), then the host, started directly and not pinned. The
capture's log holds a line per frame that is not loopback traffic on the host's port, and a count
line per minute.

**Per-run numbers.**

| Run | Condition                       | Window, s | Memory at window start, MiB | Memory at window end, MiB | Highest in window, MiB | Peak since start, MiB | Scope memory peak, MiB | CPU, % of one thread | Highest CPU over any 60 s, % | Commit log, MiB per hour | Log files, MiB per hour | Data directory, MiB per hour | Data directory at end, MiB |
| --- | ------------------------------- | --------- | --------------------------- | ------------------------- | ---------------------- | --------------------- | ---------------------- | -------------------- | ---------------------------- | ------------------------ | ----------------------- | ---------------------------- | -------------------------- |
| E1  | Nobody connected                | 3600      | 153.8                       | 153.7                     | 153.9                  | 221.4                 | 201.3                  | 0.63                 | 1.01                         | 0.00                     | 0.015                   | 0.01                         | 19.4                       |
| E2  | Nobody connected                | 3600      | 169.9                       | 164.0                     | 170.0                  | 212.9                 | 193.0                  | 0.65                 | 0.96                         | 0.00                     | 0.015                   | 0.01                         | 19.4                       |
| E3  | Nobody connected                | 3600      | 156.2                       | 156.2                     | 156.3                  | 220.4                 | 195.7                  | 0.65                 | 1.14                         | 0.00                     | 0.015                   | 0.01                         | 19.4                       |
| I1  | One idle player                 | 1800      | 218.1                       | 198.7                     | 218.1                  | 221.9                 | 197.7                  | 0.89                 | 1.36                         | 1.24                     | 0.015                   | 1.26                         | 20.0                       |
| I2  | One idle player                 | 1800      | 210.9                       | 177.7                     | 211.0                  | 220.8                 | 198.3                  | 0.89                 | 1.34                         | 1.24                     | 0.015                   | 1.26                         | 20.0                       |
| I3  | One idle player                 | 1800      | 199.9                       | 192.1                     | 200.0                  | 203.5                 | 180.0                  | 0.89                 | 1.32                         | 1.24                     | 0.015                   | 1.26                         | 20.0                       |
| W1  | One walking player              | 1800      | 175.6                       | 176.0                     | 177.4                  | 198.7                 | 178.1                  | 1.47                 | 2.08                         | 8.21                     | 0.015                   | 8.23                         | 23.6                       |
| W2  | One walking player              | 1805      | 196.1                       | 173.0                     | 196.5                  | 210.7                 | 185.8                  | 1.43                 | 1.94                         | 8.21                     | 0.015                   | 8.23                         | 23.6                       |
| W3  | One walking player              | 1800      | 181.7                       | 162.5                     | 181.7                  | 207.5                 | 185.4                  | 1.46                 | 2.04                         | 8.21                     | 0.015                   | 8.23                         | 23.6                       |
| F1  | Eight walking players           | 1800      | 196.9                       | 190.9                     | 197.8                  | 214.8                 | 192.9                  | 3.92                 | 4.79                         | 44.99                    | 0.015                   | 45.01                        | 42.6                       |
| F2  | Eight walking players           | 1800      | 187.0                       | 167.0                     | 188.1                  | 219.1                 | 197.7                  | 3.92                 | 5.12                         | 44.99                    | 0.015                   | 45.01                        | 42.6                       |
| F3  | Eight walking players           | 1800      | 196.2                       | 184.9                     | 197.1                  | 216.4                 | 194.4                  | 3.92                 | 4.86                         | 44.99                    | 0.015                   | 45.01                        | 42.6                       |
| WR  | One walking player, real client | 1805      | 201.9                       | 172.0                     | 202.0                  | 212.2                 | 192.6                  | 1.34                 | 1.85                         | 8.47                     | 0.015                   | 8.49                         | 23.7                       |

Start-up, per run, in milliseconds:

| Path                                     | Run | Host answers | Module published | Page navigation to frame | Process start to frame |
| ---------------------------------------- | --- | ------------ | ---------------- | ------------------------ | ---------------------- |
| Open an existing world, returning player | 1   | 101          | none             | 425                      | 551                    |
| Open an existing world, returning player | 2   | 90           | none             | 422                      | 536                    |
| Open an existing world, returning player | 3   | 95           | none             | 418                      | 538                    |
| Open an existing world, new player       | 1   | 96           | none             | 353                      | 472                    |
| Open an existing world, new player       | 2   | 98           | none             | 349                      | 470                    |
| Open an existing world, new player       | 3   | 98           | none             | 366                      | 487                    |
| Create a world                           | 1   | 115          | 1174             | 397                      | 1718                   |
| Create a world                           | 2   | 104          | 1186             | 315                      | 1628                   |
| Create a world                           | 3   | 120          | 1179             | 331                      | 1651                   |

**Under the Electron shell (section 4).** Measured on 2026-12-24 on the same machine (kernel
6.18.33.2). `spacetimedb-standalone` 2.16.1 (sha256 `f38e6a8f…584c5d`); Electron 45.8.2 under
`xvfb-run`, where the page draws in software; the app is the built `desktop/electron/dist/main.cjs`,
started with `--mr-world=<world>`. The module is `spacetime publish --build-options="--features
open_join"` of `server-module` at commit `3de489a5`, published once into a template world by a host
started directly (the `open_join` build the desktop end-to-end spec uses: the app at that commit
admits no player to a world); each run copies the template's data and keys into its own world
directory.
The client is the development-hooks build as above, loaded by the app from its own scheme.

Where the app looks for its host stood a script that writes the time to a file and replaces itself
with the confined host, so the app starts, checks and stops the host as it does in play:

```sh
date +%s%N > <world>/host-start-ns
exec systemd-run --user --scope --quiet --unit=<run> -p MemoryMax=2G -p MemorySwapMax=0 \
  taskset -c <a>,<a+1> spacetimedb-standalone "$@"       # the arguments the app passed
```

Two sets of runs. In the first, six apps ran at once, three idle (I1 to I3) and three walking, each
host on its own core (threads 2 to 13) with its own world, the apps' own processes and the scripts
driving them pinned to threads 16 to 31. In the second, three idle apps (J1 to J3) ran with their
hosts on threads 2 to 7 and the apps pinned to threads 26 to 31, six threads as above. A run is:
start the app with Playwright, wait for the first frame with the player's own character, wait 60
seconds, then the window, sampled as above by the driving script, which also reads the page's counts
of move intents sent and rejected. The walking runs hold an arrow key down in the app's window and
swap it for the opposite key when the character's tile has not changed over two checks 400 ms apart.
The one-minute load average was 16.49 (median) and 19.84 (highest) over the first set, read once a
minute from the ninth minute of its windows, and 6.37 and 10.99 over the second, on 32 threads: each
app's renderer draws in software and keeps more than one thread busy. Beside the first set ran the
app of the section 5 capture, not pinned, and no build or test; beside the second, one run of the
desktop unit tests and the type check, about ten seconds, and nothing else. The first set's idle
windows are over the idle budget and the second's are the ones section 4 reports, for the reason
given there.

Each app of the two sets also timed its own start, a new player's, taken while the other apps of
its set were starting: 572, 614 and 671 ms for the first set's idle apps and 709, 810 and 843 ms for
its walking apps, started after them; 564, 591 and 640 ms in the second set. These are not the
start-up rows, which were taken one app at a time on the quiet machine, and two of them are
over 800 ms.

The two readings of the capture's host that section 4 quotes (1.72 % and 0.90 %) are user and
system time from `/proc/<pid>/stat`, read a minute after the first set's apps had closed and again
90 seconds later; that host was not confined. The quiet walk it quotes (1.59 %) is a 30-second
window of one trial run made before the sets, by the same script.

Start-up under the app: one start of the app per run, one after another. The time runs from the
script's timestamp above, taken before `systemd-run` and `taskset` start the host, to the first
animation frame at which `window.__game().rendered` contains the player's own entity, on the page's
clock. The returning player's runs share a user-data directory, where the app keeps the reconnect
token, and compare the identity with the first run's.

The capture of the app (section 5): the namespace and the capture as above, then `xvfb-run electron
--no-sandbox main.cjs --user-data-dir=<new> --mr-world=<world>`, the host as the app starts it, not
confined.

| Run | Condition                     | Window, s | Memory at window start, MiB | Memory at window end, MiB | Highest in window, MiB | Peak since start, MiB | Scope memory peak, MiB | CPU, % of one thread | Highest CPU over any 60 s, % | Commit log, MiB per hour | Log files, MiB per hour | Data directory, MiB per hour | Data directory at end, MiB | Move intents sent | Rejected |
| --- | ----------------------------- | --------- | --------------------------- | ------------------------- | ---------------------- | --------------------- | ---------------------- | -------------------- | ---------------------------- | ------------------------ | ----------------------- | ---------------------------- | -------------------------- | ----------------- | -------- |
| I1  | One idle player, first set    | 1803      | 139.8                       | 119.0                     | 139.9                  | 148.8                 | 112.9                  | 1.55                 | 1.66                         | 1.36                     | 0.001                   | 1.38                         | 24.1                       | 0                 | 0        |
| I2  | One idle player, first set    | 1802      | 140.0                       | 132.7                     | 140.1                  | 149.3                 | 113.2                  | 1.52                 | 1.66                         | 1.36                     | 0.001                   | 1.38                         | 24.1                       | 0                 | 0        |
| I3  | One idle player, first set    | 1802      | 139.1                       | 118.7                     | 139.2                  | 145.6                 | 109.3                  | 1.54                 | 1.67                         | 1.36                     | 0.001                   | 1.38                         | 24.1                       | 0                 | 0        |
| W1  | One walking player, first set | 1803      | 141.0                       | 120.3                     | 141.0                  | 149.1                 | 112.9                  | 2.67                 | 2.83                         | 10.82                    | 0.001                   | 10.83                        | 29.0                       | 9107              | 0        |
| W2  | One walking player, first set | 1802      | 140.1                       | 133.2                     | 140.2                  | 148.7                 | 112.9                  | 2.65                 | 2.83                         | 10.81                    | 0.001                   | 10.82                        | 29.0                       | 9102              | 0        |
| W3  | One walking player, first set | 1802      | 133.6                       | 130.2                     | 133.7                  | 145.6                 | 109.6                  | 2.64                 | 2.79                         | 10.81                    | 0.001                   | 10.83                        | 29.0                       | 9104              | 0        |
| J1  | One idle player, second set   | 1801      | 135.9                       | 129.0                     | 136.0                  | 145.4                 | 109.6                  | 1.02                 | 1.05                         | 1.40                     | 0.001                   | 1.41                         | 24.1                       | 0                 | 0        |
| J2  | One idle player, second set   | 1801      | 132.6                       | 132.8                     | 133.0                  | 145.4                 | 109.7                  | 1.02                 | 1.06                         | 1.39                     | 0.001                   | 1.41                         | 24.1                       | 0                 | 0        |
| J3  | One idle player, second set   | 1801      | 135.4                       | 118.4                     | 135.5                  | 145.1                 | 109.3                  | 1.13                 | 1.18                         | 1.39                     | 0.001                   | 1.41                         | 24.1                       | 0                 | 0        |

Start-up under the app, per run, in milliseconds:

| Path                                     | Run | Process start to frame |
| ---------------------------------------- | --- | ---------------------- |
| Open an existing world, returning player | 1   | 591                    |
| Open an existing world, returning player | 2   | 563                    |
| Open an existing world, returning player | 3   | 573                    |
| Open an existing world, new player       | 1   | 564                    |
| Open an existing world, new player       | 2   | 560                    |
| Open an existing world, new player       | 3   | 555                    |

A world created under the app (section 4): measured on 2026-12-24 at commit `6ea250e3`, the same
host binary, Electron and wrapper script as above, the host on threads 2 and 3 and the app and its
driving script pinned to threads 8 to 13. The app is built by `just desktop-build open_join` and
started with an empty `--user-data-dir` and no `--mr-world`; the client is the development-hooks
build. A run is: start the app with Playwright, type a name into the launcher's field and press its
Create button, wait for the first frame with the player's own character, wait 60 seconds, read the
host's `/proc/<pid>/status` and its scope's `memory.peak`. Three runs, one after another, each on
its own user-data directory; no build, test or other measurement of this work ran beside them. As
in the rows above, the resident high-water mark reads above the scope's peak; which pages make the
difference was not separated.

| Run | Peak since start, MiB | Scope memory peak, MiB | Resident memory 60 s after the first frame, MiB | Process start to frame, ms | Create pressed to frame, ms | One-minute load average at the start |
| --- | --------------------- | ---------------------- | ----------------------------------------------- | -------------------------- | --------------------------- | ------------------------------------ |
| C1  | 248.6                 | 227.9                  | 238.7                                           | 1896                       | 1965                        | 0.25                                 |
| C2  | 257.1                 | 236.4                  | 241.5                                           | 1882                       | 1950                        | 1.78                                 |
| C3  | 252.8                 | 231.1                  | 181.6                                           | 1948                       | 2013                        | 1.57                                 |

**The standalone server (section 4).** Measured on 2026-12-25 on the same machine (kernel
6.18.33.2). `spacetimedb-standalone` 2.16.1 (sha256 `f38e6a8f…584c5d`); Node 24.22.3; the package of
`just server-package` at commit `52073b3b`, copied out of the repository. Where the package keeps its
host stood the wrapper script of the Electron runs above, so the command starts, checks and stops
the confined host as it does any host:

```sh
exec systemd-run --user --scope --quiet --unit=<run> -p MemoryMax=2G -p MemorySwapMax=0 \
  taskset -c <a>,<a+1> spacetimedb-standalone "$@"       # the arguments the command passed
```

Three runs at once (E1 to E3), each with its own directory of worlds, the hosts on threads
2 and 3, 4 and 5, 6 and 7, the commands and the scripts sampling them pinned to threads 26 to 31.
A run is:
`node monster-realm-server.cjs --dir <run> create <name>`, then `start <id> --access open` (the
machine has one address, which the command then listens on with no `--address`), wait for its
`serving` line, wait 60 seconds, then the window, sampled
as above every 5 seconds, with the command's processor time read from `/proc/<pid>/stat` and its
resident memory from `/proc/<pid>/status` at each sample; then SIGTERM to the command. Nothing
connected to any listener in a window.

| Run | Window, s | Memory at window start, MiB | Memory at window end, MiB | Highest in window, MiB | Peak since start, MiB | Scope memory peak, MiB | Host CPU, % of one thread | Highest host CPU over any 60 s, % | Command CPU, % of one thread | Command memory at window end, MiB | Data directory, MiB per hour | Data directory at end, MiB |
| --- | --------- | --------------------------- | ------------------------- | ---------------------- | --------------------- | ---------------------- | ------------------------- | --------------------------------- | ---------------------------- | --------------------------------- | ---------------------------- | -------------------------- |
| E1  | 3604      | 203.8                       | 187.5                     | 203.8                  | 259.6                 | 237.4                  | 0.58                      | 0.62                              | 0.002                        | 69.5                              | 0.01                         | 22.4                       |
| E2  | 3604      | 194.0                       | 169.4                     | 194.0                  | 252.6                 | 230.1                  | 0.58                      | 0.62                              | 0.002                        | 64.8                              | 0.01                         | 22.4                       |
| E3  | 3604      | 167.0                       | 150.3                     | 167.0                  | 261.4                 | 235.1                  | 0.58                      | 0.62                              | 0.002                        | 64.8                              | 0.01                         | 22.4                       |

**In-module signature check (section 3).** Measured on 2026-11-21 on the same machine, host binary
and confinement: one systemd scope of 2 GiB per host, the host on the two threads of one core, the
driver on six others. The module is this repository's at commit `5ceb483e` with one more reducer,
built with `cargo build --release --target wasm32-unknown-unknown` under rustc 1.99.0 and not run
through `wasm-opt`. Four variants: `p256` 0.14.0 (`default-features = false`, feature `ecdsa`);
`ed25519-dalek` 3.0.0 (`default-features = false`), and again with `fast`; and a control whose
reducer decodes the token and makes no signature check. The reducer takes a count, a token and a
public key, runs the check that many times, wraps each check in a `LogStopwatch` span (the host
times it and writes it to the module log), and logs how many checks accepted. The driver calls it
through `POST /v1/database/<db>/call/<reducer>` with a count of 101 and reads that call's 101 spans
from `GET /v1/database/<db>/logs`. The tokens are compact JWTs of 531 bytes carrying the
attestation route's claims (`iss`, `sub`, `aud`, `nonce`, `mr_ent`, `iat`, `exp`, `jti`), signed by
Node 24's `crypto`. Two passes ran the variants in opposite orders, each variant on a fresh host and
data directory, five calls per token per pass; the one-minute load average was 0.41 to 0.78. The
one-check-per-call, token-length and `precomputed-tables` runs used the same driver, with five
calls of 101 checks per length, at a load average of 0.95 to 1.58. Sizes are the size of
`monster_realm_module.wasm`; the one-codegen-unit builds set
`CARGO_PROFILE_RELEASE_CODEGEN_UNITS=1`. The reducer and the driver are not in this repository.

Per call, the median of its 101 checks of the valid token, in microseconds; calls 1 to 5 are the
first pass. The host's own figures follow: its duration for the whole call (median of the ten), and
its energy counter for a call divided by 101, which was the same in every call.

| Variant             | 1     | 2     | 3     | 4     | 5     | 6     | 7     | 8     | 9     | 10    | Whole call, µs | Energy per check, millions |
| ------------------- | ----- | ----- | ----- | ----- | ----- | ----- | ----- | ----- | ----- | ----- | -------------- | -------------------------- |
| No signature check  | 0.2   | 0.2   | 0.2   | 0.3   | 0.2   | 0.2   | 0.3   | 0.2   | 0.3   | 0.3   | 119.5          | 0.006                      |
| ES256               | 594.8 | 601.9 | 585.7 | 598.7 | 587.9 | 600.4 | 606.1 | 588.4 | 591.7 | 587.1 | 63,950.5       | 12.30                      |
| Ed25519             | 109.2 | 125.1 | 111.3 | 110.3 | 114.7 | 106.6 | 107.4 | 107.6 | 107.5 | 107.4 | 13,597         | 4.02                       |
| Ed25519 with `fast` | 104.1 | 104.9 | 104.6 | 104.2 | 104.6 | 103.8 | 104.3 | 104.0 | 103.8 | 104.8 | 13,019.5       | 3.72                       |

The slowest single check of the 1,010 per variant took 3,354.8 µs (ES256) and 546.4 µs (Ed25519).

One check per reducer call, over three fresh hosts and eleven calls each: 621.8 µs (579.9 to 820.4)
with ES256 and 138.5 µs (118.2 to 190.8) with Ed25519. The first call after a publish took 610.5 to
690.3 µs and 141.8 to 190.8 µs. The host reported 657 µs and 177 µs for the whole call, against 37
µs for a call that checks nothing.

Against token length, the longer tokens signed over an added padding claim and every one accepted,
the median of five calls' medians in microseconds:

| Token length, bytes | ES256    | Ed25519 |
| ------------------- | -------- | ------- |
| 531                 | 609.9    | 110.4   |
| 4,098               | 640.6    | 133.1   |
| 65,538              | 1,271.4  | 557.7   |
| 262,146             | 3,195.8  | 1,922.8 |
| 1,048,578           | 11,137.7 | 7,393.9 |

The 5 ms crossings (about 430 KiB and 688 KiB) are a straight line between the last two rows. The
largest argument was probed with one call per size to the reducer with no check, on a host that was
not confined: a token of 1,572,863 bytes was taken, and one of 2,097,151 bytes was refused with
HTTP 413.

**Access measurements (section 3).** Measured on 2026-11-21 on the same machine and host binary,
each host started directly on a loopback port with a data directory and a key directory of its own,
not confined. Every request is plain HTTP from Node 24
(`fetch`, and its WebSocket client with the `v1.json.spacetimedb` protocol). None of the drivers or
the probe module is in this repository.

_The wrong-audience token._ The rig is a copy of `evals/account-e2e.eval.mjs` with one import path
made absolute and its rig functions exported: its stub issuer (two ES256 issuers on one loopback port), its
token minting, and its patches to a copy of this repository at commit `d6d80547`, which set
`ALLOWED_ISSUERS` to the stub's first issuer and `ALLOWED_AUDIENCE` to `mr-acct-e2e-client`. The
patched module was built with `cargo build --release --target wasm32-unknown-unknown` and published
over the HTTP API to a fresh host. Four tokens: the listed issuer with the listed audience; the
listed issuer and key with the audience `mr-acct-e2e-wrong-aud`; the stub's second issuer; and a
token the host minted at `POST /v1/identity`. Each token was sent in three rounds, in each of two
runs on two fresh hosts: one `call` of `join_game`, two `sql` statements (`SELECT * FROM
module_info`, `SELECT * FROM player`), one `GET /schema`, one MCP `tools/list` request, and one
WebSocket in the first round; the second run added one call of the MCP `sql` tool and one of its
`call` tool per round. For the wrong-audience token:

| Route           | Requests in run 1 | Requests in run 2 | Every answer           |
| --------------- | ----------------- | ----------------- | ---------------------- |
| `call`          | 3                 | 3                 | 403                    |
| `sql`           | 6                 | 6                 | 403                    |
| MCP `sql` tool  | 0                 | 3                 | an error result        |
| MCP `call` tool | 0                 | 3                 | an error result        |
| WebSocket       | 1                 | 1                 | closed with no message |

That is 10 refusals in run 1 and 16 in run 2, and the module's log held 10 and 16 `unrecognized
audience` rejections (each written twice, once by the module and once by the host). The three other
tokens were answered 200 on every `call` and `sql` request, and their WebSockets stayed open. The
twelve `GET /schema` requests and the twelve `tools/list` requests of each run were answered 200
for every token: neither runs the connect reducer.

_The admission probe._ A module of one file built against `spacetimedb` 2.11.0, in five variants
chosen by cargo features: the connect reducer refusing an unadmitted identity, and four with a row
filter (`unstable`): on the private admission table; on a public admission table with its own
filter; the same with no `WHERE` in the outer filter; and on a public admission table with no
filter. One driver per variant, on a fresh host: publish, create a joiner identity at
`POST /v1/identity`, then the steps of the table in section 3, with a WebSocket held open across
the admission and the removal. The step that calls a reducer, runs a one-off query and subscribes
again on a socket after the removal of its admission ran in a second pass, with the same module
and a copy of the driver.

_Two smaller checks._ `spacetime publish` and `spacetime generate` refuse a `--features` argument
of their own and take `--build-options`, which they pass to the build; `spacetime build` takes
`--features` (the CLI at 2.11.0, argument parsing only, against a path that does not exist). A
static placed in a named link section appears in a `wasm32-unknown-unknown` artefact (a crate of
one file, rustc 1.99.0).

**Browser bind measurements (section 3).** Measured on 2026-11-22 on the same machine; none of the
scripts is in the repository.

_The name rule._ A prototype of the bind route's name derivation, one file, run under Node 24.22.0
(the account service's runtime) over 74 return addresses and six database names, printing for each
the URL parser's own origin and the name signed or the reason for refusal. Its public-suffix test
was a stand-in of seven suffixes, and its address test a hand-written table of the special-purpose
blocks; the built route takes both from the published lists. It was run three times, and a copy of it once by the red-team over more addresses: the first
run's table of blocks held `::ffff:0:0/96`, which `net.BlockList` matched against every IPv4
address; the red-team's copy signed four IPv6 addresses outside `2000::/3` and seven hosts with a
character no host name holds (`*`, `$`, `_`, `!`, `'`, `,`, `{`); the third run, with the rule
tightened, is the one reported. An
`xn--` label that is not valid Punycode (`xn--a.example.com`) is still signed: Node's
`domainToUnicode` passes it through.

_The browser._ Playwright 1.61.1 driving its headless Chromium 149.0.7827.55 against loopback HTTP
servers that stood in for the account service, a gate, a third site and a hostile page: a form
posted across origins, and the same post from pages with each of four `Referrer-Policy` values; a
303 whose `Location` carries a fragment; a return path that redirects; a window opened by a
hostile page, with and without `Cross-Origin-Opener-Policy`; one origin held first by a server
that registers a service worker and writes `localStorage`, then by another; and, in a run with no
worker, one origin held first by a server that serves a page cacheable for a year, then by
another. The history row used the full Chromium of the same version in its headless mode
with a profile on disk, and read the profile's `History` database afterwards; the attestation was
found in two more files of the profile, `segmentation_platform/ukm_db` and a disk-cache entry for
the redirect, which the stand-in account service did not mark `no-store` as the route does. Loopback origins
differ by port and share a site, and nothing was run over TLS, in Firefox or in Safari.

**Overlay probes (section 2).** Measured on 2026-12-21 on the same machine's Windows host: Windows
11 Pro build 26300, an NVIDIA GeForce RTX 5080 (driver 32.0.16.1714), one display of 3440 by 1440
at 144 Hz and 100% scaling, Node 24.22.3 and rustc 1.99.0, driven from WSL2 through
`powershell.exe`. The Steam client, started with `steam.exe -silent`, signs in from its saved
login. Both probes and the scripts are in `C:\dev\mr-overlay-probe` on that host; none of them is
in this repository.

_The bundle and the server._ `vite build` of `client/` at commit `4d78c5b9` (a production build),
copied unchanged. The page joins `spacetimedb-standalone` 2.16.1 running in WSL2 on
`127.0.0.1:3961`, which Windows reaches on the same address, with the module built at the same
commit with `--features open_join` and published over the HTTP API as in the commands above. In
both shells the page drew the player's own character on a canvas of 1280 by 720 and ran 144 or
145 animation frames a second. The page's WebGL renderer, read in e08 to e18 and in every Tauri
start, is ANGLE over Direct3D 11 on the NVIDIA GPU, and the Microsoft Basic Render Driver in t11.

_The Electron probe._ A main script and a preload. The main process registers the scheme `mr` as
standard and secure and serves the bundle with `protocol.handle`; the window loads
`mr://app/index.html`. The preload sets the shell document with
`contextBridge.exposeInMainWorld`. `steamworks.js` is initialised with app id 480 in the main
process. A row's switches are appended with `app.commandLine.appendSwitch` before the app is ready.

_The Tauri probe._ One Rust binary. `register_uri_scheme_protocol("mr", …)` serves the bundle, which
WebView2 loads as `http://mr.localhost/index.html` (a secure context); an initialization script
defines `__MR_SHELL_CONFIG__` as a frozen, non-writable own property. The `steamworks` crate is
initialised with app id 480 in that process, which also runs its callbacks every 16 ms. WebView2
arguments go through `additional_browser_args`. The page reports Shift+Tab and its focus and key
events with requests to the same scheme, which the shell answers itself.

_One attempt._ A PowerShell script starts the shell, waits 12 seconds, lists the Steam modules
loaded in each of the shell's processes and Steam's overlay interface processes, brings the window
to the front (an Alt key tap, then `SetForegroundWindow`), and captures the window's rectangle from
the screen (`Graphics.CopyFromScreen`, scaled to 960 pixels wide). It sends Shift+Tab as four
`SendInput` events (Shift down, Tab down, Tab up, Shift up, 60 ms apart) or waits for the probe's
API call, captures again 4 seconds later (9 for an API call), sends Shift+Tab again or clicks the
overlay's "Back to Game" button, and captures a third time 2 seconds later. The difference between
two captures is the mean absolute difference per colour channel after both are scaled to 96 by 54
pixels. The two attempts tables hold every start: 18 of Electron and 32 of Tauri, in one Steam
session.

_What changed between starts._ The files on the host are the last versions, and each option is off
unless a row names it. The Tauri binary gained the Direct3D surface before t20. Both probes gained
the page's event report, and the script the held key, before e05 and t25. In e08 to e18 and t26 to
t29 the script asks the window to close before it stops the processes, and each Electron start has
a user-data directory of its own; e01 to e07 shared one and were stopped by ending the process.
Docker Desktop ran on the host during e01 to e04 and from t01 to the Shift+Tab start of t12, and
during no later start: the script lists a start's processes by parent process id, Windows had given
that start's shell an id that Docker Desktop's processes still named as their parent, and the script
stopped them with the shell (the start's saved process list names them, and Docker Desktop's own log
ends in the same ten seconds). No row uses those processes. The script on the host now counts a
process as a child only when it started no earlier than its parent, and a check beside it
(`tools\tree-selfcheck.ps1`) found no older process listed under any of the 392 processes then
running.

**Overlay-state and keyboard probes (section 2).** Measured on 2026-12-26 on the same Windows host
(Windows 11 Pro build 26300, the same GPU and display at 100% scaling, Node 24.22.3, rustc 1.99.0),
driven from WSL2. The Steam client (`steam.exe` 11.36.18.21, package 1797911173, no beta) was
started with `steam.exe -silent`, signed in from its saved login, and was shut down afterwards. The
probe, its four bindings, the scripts and every start's files are in `C:\dev\mr-sws1` on that
host; none of them is in this repository.

_The bundle and the server._ `vite build` of `client/` at commit `7fea7caf`, copied unchanged. The
page joins `spacetimedb-standalone` 2.16.1 in WSL2 on `127.0.0.1:3961`, with the module built at
the same commit with `--features open_join`.

_The probe._ The Electron probe of the overlay probes above (Electron 45.8.2), with these changes:
it removes the application menu, as the app does; it loads the binding a variable names; with the
Own binding it appends `--in-process-gpu` and `--disable-direct-composition` itself and invalidates
each window that is not painting 60 times a second; it can hook every window message id with
`hookWindowMessage` and write each message's time, id, `wParam` and `lParam`; and it serves a
control port on the loopback through which a script asks for a mark in the log, the keyboard with
four numbers, its dismissal, the overlay through the API, a ticket, Steam started again, or the
window minimised and restored. A script the main process runs in the page records every key, input,
composition, focus and pointer event with `key`, `code`, `inputType`, `data`, the focused element
and `document.hasFocus()`.

_One start._ A Node script starts the probe inside a Windows job object, waits nine seconds, brings
the window to the front, clicks in the page, and runs a list of steps: keys and clicks through
`SendInput`, touches through `InjectTouchInput`, page keys through the DevTools protocol, captures
of the window's client area (`Graphics.CopyFromScreen`, unscaled), and calls to the control port.
Before a start it reads the cursor and the window in front for three seconds and waits while they
change; before each key or click it checks that the window in front is the probe's and that the
cursor is where the start last put it, and stops the start otherwise. That check stopped one start,
i01, at its last step, after the app had ended itself. A capture's difference from another is the
mean absolute difference per colour channel after both are scaled to 96 by 54 pixels, as for the
overlay probes. The keyboard's rows are the rows of an unscaled capture in which more than half the
pixels differ from the capture before it was shown. Big Picture mode is entered and left with
`steam://open/bigpicture` and `steam://close/bigpicture`; the runs changed no Steam setting and wrote
nothing under Steam's directories. The device scale factor of 1.5 is Chromium's
`--force-device-scale-factor`, with Windows' own scaling left at 100%.

_The starts._ o01 with the Published, the Patched and the Own binding (the overlay's state, messages
hooked); k01 and k02 (the keyboard with Steam in desktop mode); k03 to k06 (the keyboard with Steam
in Big Picture mode: k04 clicks its keys, k05 sends keys, calls twice and dismisses, k06 runs the
Published binding's code); p01 and p02 (a synthesized pad and synthesized touches); r05 and r06
(where the keyboard goes at device scale factors 1 and 1.5); i01 (Steam started again in the Own
module), i02 with the Patched and the Published binding and i03 with the Hardened build (a second
and a third `init`), these and i04 with no server to join; i05, a Node script with no window that
starts Steam's API through the Own module and starts it again over the first, three starts with a 50
ms reading of the overlay through Steam's raw calls and three without; f01 with each binding, a Node
script with no window that starts Steam's API, waits while Steam is shut down, starts again and
writes two seconds later that it is still running; and i04 with three bindings, the probe with Steam
shut down under it (`steam.exe -shutdown`) and no key or click sent. Four more starts, r01 to r04,
searched for the keyboard's place without resetting it first. Their edges are not used, because the
keyboard keeps its place; their calls and dismissals are counted with the others, their trials were
checked against the rule for the keyboard's place, and r01 and r02 give the comparison of two `x`
values. Of three starts that tried the scripts, x01 to x03, x01 gives one of the two ordinary losses
of the foreground. Whether a pad synthesized with Windows' input injection shows to XInput was read
by a script of its own, outside any start. The Linux loads are one Node 24.22.3 process per build in
WSL2, with Steam's library beside the binary and no Steam client: the script reads the callback
list (for the Own module, a second script counts its exports), calls `init`, calls the callback
pump once, and writes half a second later that it is still running.

_The operator's pad run_ (2026-12-27). `tools\operator-pad.ps1` makes two starts of the same
probe outside Steam, with no server for the page to join. For the first (op-pad, the Own module)
it puts Steam into Big Picture mode, sends the keys that open Profile, asks for the keyboard over
`#rename-input`, and shows the operator one line at a time: a letter, an accented letter,
Backspace, Enter, then a second keyboard to close with the pad. For the second (op-decline, the
Patched build) it asks for the keyboard with Steam in desktop mode, enters Big Picture mode, and
asks the operator to show a keyboard with the pad's Guide button and close it. It sends no key
while the operator types. It reads the field's value and the focused element after each line,
and captures the window before the keyboard, with it, after Enter and after the closing.

**The overlay in the app (section 2).** Measured on 2026-12-27 on the same Windows host, driven
from WSL2, with the Steam client started and shut down as for the probes above. The app's tree, the
scripts and every start's files are in `C:\dev\mr-sws6` on that host; none of them is in this
repository. The tree is the one `scripts/shell-compare/package-electron.mjs` makes, from
`just desktop-build open_join` at `2017b9aa` on Linux, on Electron 45.8.2 for Windows, with the
binding's JavaScript from the repository, its native module and `steam_api64.dll` from
`C:\dev\mr-sws1` (the Hardened build), and `spacetimedb-standalone.exe` from the archive
`spacetime-x86_64-pc-windows-msvc.zip` of SpacetimeDB 2.16.1 (SHA-256 `071b30b1…6363f1`, the digest
its release page gives). Each start has a new profile directory, named with `--user-data-dir`, and a
debugging port, named with `--remote-debugging-port`; the script drives the launcher's form through
that port and sends every key of the reading itself through `SendInput`, from the helper of the
overlay-state probes with the extended-key flag added for the arrow keys. It reads the tile with
`SELECT` over the host's HTTP API, with the world's owner token. Before a key it checks that the
window in front is the app's; the cursor did not move during the starts kept. A capture is the
window's client area as the desktop shows it, and a difference is the mean absolute difference of
two captures reduced to 96 by 54, per colour channel.

**The keyboard in the app (section 2).** The app's tree, the scripts and each start's files are
in `C:\dev\mr-sws7` on the same Windows host; the scripts' source is the harness's
`memory/projects/gates/sws-7.probe`, and none of it is in this repository. The tree is laid out
as for the overlay in the app, above, from `just desktop-build open_join` at `dc053647`.
`tools\run7.mjs` makes one start with a new profile directory and a debugging port: it drives
the launcher's form through that port, brings the game's page to Profile's Name field and to a
monster's nickname row with keys of that port (none of Windows), installs a log in the page (key,
input and focus events, and per animation frame each change of `overlayOpen()`, of the focused
element and of a standard pad's A), and shows the hand one step at a time in a yellow box it
adds at the top right of the page. In its `rehearse` mode it waits five seconds and asks the
bridge for the keyboard itself; in its `operator` mode it waits 25 seconds for a pad's A to show
a keyboard, asks itself if none came, and then waits for `q`, `w`, `e`, Backspace and Enter. It
reads the rows a keyboard covers from two captures of the window's client area (the longest
unbroken run of rows in which more than half the pixels changed), compares the server's text
with the expected one over the host's HTTP API with the world's owner token, and writes a
summary in which a text is given by its length and by whether it is the expected one.
`tools\operator-keyboard.ps1` puts Steam into Big Picture mode, makes one `operator` start and
takes Steam out of that mode again.

The starts of 2026-12-28 are in `C:\dev\mr-sws11`, from `just desktop-build open_join` at
`3b7e0f91` (source: the harness's `memory/projects/gates/sws-11.probe`), and so are the three of the
operator's sitting of 2026-12-30, which `tools\operator-sitting.ps1` makes. The app's own files are
unchanged. Its `package.json` names another first file, which sets the debugging port and the profile
directory that a library entry cannot pass, writes each call of Steam's keyboard with its answer
and each report of the overlay, asks the second and third routes when the script says so, and then
runs the app's `main.cjs`. A text that comes back from Steam is kept as its length and as whether
it is the one asked for. A library start is the operator's entry `mr-sws2-probe`, a non-Steam
shortcut to `C:\dev\mr-sws2\probe\mr-sws2-probe.exe`, which is a directory link to this app; it is
started with `steam://rungameid/`, nobody pressed Play, and nothing of Steam's library was written.
The three routes were asked in one start each time, in the table's order. A route has drawn
something when an unbroken run of at least 100 rows changed between two captures of the window's
client area, or when a process of Steam's has a new visible
window of at least 500 by 150 pixels (of any size in the starts named here). The scripts sent no key of
Windows but Shift+Tab, twice each in `r01-bigpicture` and `r02-bigpicture`, and a tap of Alt where the
game's window was to be brought back to the front between two steps. `operator-sitting.ps1
-Simulate` runs the operator's own steps with a mocked pad and keys of the debugging port: it tests
the script, and none of its output is recorded here.

**Pad probe (section 2).** Run on 2026-12-27 on the same Windows host (the display at 144 Hz).
The starts without a pad were driven from WSL2: the Steam client (`steam.exe` 11.36.18.21) was
started with `steam.exe -silent`, signed in from its saved login, and was shut down after each
use. The operator's run was made at the machine, with a pad in hand and Steam already running.
The probe, its scripts and the logs of the starts made on that host are in `C:\dev\mr-sws2`
there, but for the two batches of short starts named below, of whose logs one was kept; none of
them is in this repository.

_The probe._ Electron 45.8.2 (Chromium 156), renamed `mr-sws2-probe.exe`, with the probe as its
`resources\app` and `steam_appid.txt` (480) beside it, so a library entry needs no argument. Its
main process sets the app's two Chromium switches and starts Steam's API as the app does: the
Hardened build of the overlay-state probes, whose three edits are
`desktop/electron/steamworks/binding.patch`, `init(480)`, then `electronEnableSteamOverlay()`,
before the first window. Unlike the app it registers the binding's `GameOverlayActivated`
callback, to tell the pages when the overlay opens and closes. It never calls the binding's
`input` API. Its windows are sandboxed with context isolation and no Node in the page, as the
app's are, and have no application menu. It sends no key and no click outside the mock's
scenarios. It records the name of the process that started it and every environment variable
whose name begins with `Steam`, `SDL_`, `EnableConfigurator` or `IGNORE_GAMEPAD`, leaving out
account names, 17-digit ids and the home directory's name. As a start begins and as it ends it
runs a script that asks Windows which pads answer (XInput's four slots, `Windows.Gaming.Input`),
and twenty times a second it reads where the cursor is on the screen.

_A page._ Pages are served from the `mr` scheme on two hosts, `mr://app` and `mr://launcher`, so a
new page is another origin, as the launcher is to the game. Once per animation frame a page reads
`navigator.getGamepads()` and writes: each pad as it is first listed or leaves the list (`id`,
`mapping`, the counts of buttons and axes, the buttons down, the read's number and time); each
button that changes and each axis that passes 0.5 or returns within 0.35, the client's thresholds
for the stick, with its pad; and the edges that the client's `GamepadSource`
(`client/src/input/gamepadSource.ts` as commit `ee884bda` left it, bundled into the page) makes of
each pad on its own, with the default pad table. An axis is judged against what it read in the
twenty reads after its pad was listed, while no button of that pad is down, so a trigger that rests
at -1 is not a press. The page also writes every key and mouse event, mouse moves as counts and
distances, `gamepadconnected` and `gamepaddisconnected`, and the window's focus changes. A timer
looks every three seconds and writes when it finds no new animation frame; the main process then
brings the newest window to the top, and ends the start if no frame has come ten seconds later,
except in the overlay step.

_The steps._ A step ends on what the page sees, on F8, or on a time limit. Each control that
differs from what was down as the step began is counted every time it goes down, and the step's
presses are the count of the control that went down most often: quick taps that run together
count each, and a second pad that repeats the press, or an axis that moved once and stayed,
counts nothing. A step of ten ends when ten are counted and that control has been let go for
0.7 s. A hold counts after 1.5 s; the main process then opens the next page, as it also does
when the hold's time limit passes with nothing held, and that page asks for the release after
2.5 s. In the operator's run a single press has 30 s, a step of ten 90 s, a hold 30 s, a page
opened under a hold 15 s, the switching off 60 s and the press after it 90 s; F8 skips a step
and F9 ends the start. Of the three pages opened under a hold, the first replaces the page before
it, the second opens beside the first, and the third closes both. The overlay step ends when the binding's
callback has reported the overlay open and then closed. The step that switches the pad off ends
when a pad has left the page's list. A start that no file of the operator's script names, no
variable labels and no mock plays walks no step: its window says that the script is not waiting.

_The summary._ A script reads the logs of one run and prints, for each start: what Windows listed
as it began and ended, the pads the page listed, the pads listed before a page's first press, each
step's presses by what went down in them (which pads, which keys), the edges `GamepadSource` made
of each pad, the key and mouse events, and the cursor's travel, which the main process writes
every half second and as each step ends. Each down event of another
control is paired with the press nearest to it in time, so a second pad that reports ahead of the
first stays with its press; the summary prints the gap of each press to another device in time
and in reads, the largest gap to another pad alone, how often the other device came first, and
the largest gap between their releases. For each page opened under a hold it prints the read at
which each pad was listed and first read the button down, and judges the launcher's 30 reads by
the latest `standard` pad that read it, or the latest of all when none is `standard`. On a
`standard` pad only the button asked for counts. A pad listed without it
that reads it down within twenty reads is taken as a late first reading; later than that it is
not judged, since it may be a new press. What arrived while the overlay was reported open, and
what a pad that left the list was holding, follow. A log line cut short is counted and passed
over.

_The operator's run._ `op-20261227T162938`: three starts with the pad, which give section 2 its
three tables. The start outside Steam ran 773 s, the library start with Steam Input on 131 s and
the one with it off 250 s. The figures of section 2 were read from the three logs line by line,
and agree with the script's summary where it prints them. Two more starts of that sitting are
set aside. One is a first try of the script, `op-20261227T161929`: its start outside Steam
listed no pad either, and the operator stopped it with F9 in its ten presses of B. In it the page
got the same `keyup` with `key: "Unidentified"` in the first-press step, and mouse moves and one
click of the left button in the seconds before the F9. The other was started by `steam.exe` while
the script was waiting for no start, and walked no step.

_The starts without a pad._ Three starts outside Steam with no pad and no mock, their hands-off
steps at full length and their other time limits shortened (80 to 90 s), of which the last gives
the figures of section 2's "Measured without a pad"; three with the overlay opened through the
API; the operator's script with the mock pad
(the starts it labelled as library starts made by hand), and twice with its questions answered
through its input; two batches of short starts for the window that opens covered, of which one
start's log was kept, and two earlier starts that stayed covered; two starts with a minimized
window; one with the cursor moved; one that no script had named; and, on Linux, one start for
each of the mock's eight scenarios and three more with the operator's time limits. The probe
changed between these starts. Its earlier builds set the app's two switches only when Steam's
API started, so a start of those builds in which it did not start had neither. Of the starts
named here those are the one with the cursor moved, the two with a minimized window, the two
that stayed covered, and the first of the two runs with its questions answered. The start that
gives "Measured without a pad" its figures had both, and its log was read again with the summary
script as it now is. Every start of the operator's run had both.

**Backend and policy probes (section 2).** _The backend._ A second main script beside the Electron
probe's (`electron\backend.js`, started by `tools\backend.ps1`) serves the same bundle from the
`mr` scheme in a window created with `show: false` and the flags of the overlay probe, appends the
row's switches before the app is ready, and nine seconds after the page loads writes one line: the
ANGLE display type, renderer and Skia backend from `app.getGPUInfo('complete')`,
`app.getGPUFeatureStatus()`, the `UNMASKED_RENDERER_WEBGL` string of a new WebGL 2 context in the
page, whether `navigator.gpu.requestAdapter()` gives an adapter, and the size and context of each
canvas. It initialises no Steam, sends no input and quits by itself. The surface capabilities are
`vulkaninfo`'s (the copy the GPU driver installs), which makes a hidden window of 256 by 256 to
ask each GPU. `tools\vulkan-overlay.ps1` holds the two starts that would measure the overlay on
Vulkan; it was not run.

**The Tauri app on the Windows host (section 2).** Measured on 2026-12-23 on the Windows host of
the overlay probes (the same Windows build, GPU, driver and display; Steam client package
1797451042, `GameOverlayRenderer64.dll` 11.34.72.15), driven from WSL2 through `powershell.exe`.
`C:\dev\mr-lpw45` on that host holds a copy of `desktop/shell-core`, `desktop/tauri/src-tauri` and
the two page bundles (`vite build` of `client/` and of `desktop/launcher/`, made in WSL2), the
script that makes one start (`tools\run-app.ps1`), the script that reads the page
(`tools\cdp.mjs`), and each start's result, captures and log. None of it is in this repository,
and the captures, which show the signed-in account's overlay, stay on that machine. The Steam
client was started with `steam.exe -silent`, signed in from its saved login, and was shut down
with `steam.exe -shutdown` before a start without it, which left it closed, as it was found.

_The server._ `spacetimedb-standalone` 2.16.1 in WSL2 on `127.0.0.1:3961`, the module built from
the same sources with `--features open_join`. After the game window opens the script asks the
server for its player rows over the HTTP API; each start of the last build has exactly one.

_One start._ The script waits until the cursor and the window in front have not changed for three
seconds, starts the built executable with `--user-data-dir=<directory>`, and waits for the
launcher window. It clicks the address field and types the address and the database name, or
takes the stored address with the up arrow, and presses Enter. Twelve seconds after the game
window appears it lists the app's processes with the Steam and Direct3D modules each holds,
Steam's overlay interface processes (`gameoverlayui64.exe -pid <pid>`), and the app's windows with
class, rectangle, extended style and owner. The overlay is then asked for and closed as in the
overlay probes (a click in the middle of the window, a capture, Shift+Tab as four `SendInput`
events, a capture 4 seconds later, Shift+Tab or a click on "Back to Game", a capture 2 seconds
later), with the same difference between captures. A start's own step (a move, a close, a
minimise) follows. At the end the script posts a close request to each of the app's windows,
notes whether the process ends by itself, and puts the cursor back.

_The reads through the debugging port._ The script sets `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS`
to `--remote-debugging-port=9333`, and for w2, v21 and v22 to the three Vulkan switches as well.
A Node 24.22.3 script speaks the DevTools protocol to that port: `SystemInfo.getInfo` for the
GPU, its feature status and the browser's command line, and `Runtime.evaluate` in the game page
for the rest, the calls to `open_overlay` in f07 included. w0 and w2 are the files
`b0-default-read` and `b2-vulkan-read` on the host.

_The builds._ Four builds were measured, 34 starts in all. The first (commit `4d0b1f1c`) ran five
overlay starts, w0, w2, v21 and v22; the Vulkan starts were not repeated, because the arguments
reach WebView2, whose code no later build changes. The second (`6cba46f0`) has the surface take
the keyboard only while it presents frames under a game window in front; its seven starts found
that closing the game window under an open overlay left the overlay drawn over the next game
window, whose surface let input through, so that Shift+Tab did nothing there (opened 0.03). The
third (`8d345ce0`) keeps Steam's last report across game windows and ran eight starts. The fourth
(`86603824`) decides the keyboard's holder one thread at a time, takes it from the game window
alone and gives it back only from the surface; its ten starts are section 2's table, and f09 and
f10 ran on it alone.

_The policy._ A Node script serves the bundle directory over loopback HTTP, adds the row's policy
to every response, and answers `/shell-config.js` with 404. Playwright 1.65.1 opens the page in
headless Chromium with an initialization script that defines `__MR_SHELL_CONFIG__` as a frozen,
non-writable own property (kind `private`, host `desktop`, the world `ws://127.0.0.1:3961`) and
collects `securitypolicyviolation` events; the script reports those, console errors, the WebSockets
the page opened and the canvases present. p8's bundle is a `vite build` of the client with one
line added to `client/src/main.ts`, `import 'pixi.js/unsafe-eval'`, in a copy outside the
repository. The script and the copy are in a scratch directory and not in this repository.

**The two apps compared (section 2).** Measured on 2026-12-23 with the kit in
`scripts/shell-compare` (its `README.md` says how to run it again), which reads both apps with the
same code. Both apps were built from the sources at commit `fcad2bba`, from one client bundle and
one launcher bundle (`just desktop-build`): the Tauri app with `tauri build` (Tauri 2.13.1, `wry`
0.58.2, rustc 1.99.0; `steamworks` 0.13.1 on Windows), the Electron app as the tree
`package-electron.mjs` assembles (Electron 45.8.2 with Chromium 156.0.8078.159, the compiled main
process, both bundles, `steamworks.js` 0.4.0 pruned to the system's library, not packed into an
archive). Neither app is signed, and neither was started from an installer or from the Steam
library.

_Windows._ The Windows host of the overlay probes (the same Windows build, GPU, driver and
display; 32 logical processors), Node 24.22.3, WebView2 runtime 159.0.4402.78, Steam client
package 1797911173 with `GameOverlayRenderer64.dll` 11.36.18.21, driven from WSL2. A copy of the
kit, the built apps and every start's row and pictures are in a scratch directory on that host's
own disk. The
Steam client was started with `steam.exe -silent`, signed in from its saved login under app id
480 for every start, and shut down afterwards, as it was found. `win/helper.ps1` starts the app
suspended inside a job object, sets the profile's caps on the job, and lets it run; every process
the app starts stays in the job, the job's own counter gives the tree's peak committed memory,
and each process's private working set is read with `GetProcessMemoryInfo`. CPU time is the
cycles each process's threads ran for (`QueryProcessCycleTime`, which the kernel charges at every
context switch) over the 4.3 GHz the cycle counter runs at. The job's own CPU times are not
used: Windows charges them a whole clock tick at a time to whichever thread the tick finds
running, and for work done in short bursts in step with a 144 Hz display that misreads: over the
Tauri app's counted runs under `low-end` the job's times read 2% to 61% of a processor where the
cycles read 24.6% to 25.5%, the low end below the page's own main thread. For a thread kept busy
the two agree (98.6% by cycles, 99.5% by the
job's times), and four busy threads under the `low-end` caps read 106% and 95%, against a cap of
100% (one reading each of a program that only spins, of which no row is kept).
After each start the caps are read back from the job and compared with those asked for. The page
is read through the DevTools port: Electron takes `--remote-debugging-port` as a switch, WebView2
from `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS`, which adds to the arguments `wry` passes and
replaces none (read in the browser's own command line). Each app also gets `--user-data-dir`,
a profile directory of the plan's, and no other argument except in the cell named Vulkan.

_Linux._ Ubuntu 24.04.4 under WSL2 on the same machine (kernel 6.18.33.2), WebKitGTK 2.52.6 for
the Tauri app, both apps on one virtual X display (`xvfb-run`, 1920 by 1080, `GDK_BACKEND=x11`).
No GPU reaches either app there: Chromium refuses WebGL on the GPU and draws it in software, and
WebKitGTK draws through Mesa's software rasterizer, so the Linux frame times and CPU figures are
software drawing's and say nothing of either app on a Linux machine with a GPU. Each app runs in
a systemd user scope: the CPU quota and the memory limit are the scope's (cgroup v2, `cpu.max` and
`memory.max`), the processors are set on the app's first process with `taskset` because the
cpuset controller is not delegated to a user scope here, and each sample reads back all three.
CPU time is the cgroup's `usage_usec`, memory the sum of each process's proportional set size
from `smaps_rollup`, peak memory the cgroup's `memory.peak`. Electron is read through its DevTools
port; WebKitGTK has none, so the Tauri app is started and read through `tauri-driver` and
`WebKitWebDriver`, which is why no figure for its page's main thread is given.

_macOS._ Not built and not measured. No job builds the macOS package (operator,
claude-harness#425), no Mac is among the machines these measurements were made on, and the kit
has no platform module for macOS. Measuring it takes a Mac with the Rust and Node toolchains,
`tauri build` and the Electron tree made there, and a platform module that starts the app and
reads its tree's CPU time and memory from `ps` or `proc_pid_rusage`; WKWebView has no WebDriver
server, so its page would be read through Safari's Web Inspector or a hook in a debug build.

_The server._ `spacetimedb-standalone` 2.16.1 in WSL2 on `127.0.0.1:3961` with a data directory
and keys of its own, the module built at the same commit with `--features open_join` and
published as the database `mr-shell-compare`. Each start is a different join by the same or a
new player; the world holds the two characters the module places and the players' own.

_The profiles._ `unconstrained` applies no cap. `low-end` gives the app's whole process tree
logical processors 0 to 3 (two cores' four threads), a hard cap of a quarter of their time, which
is as much CPU time as one processor kept busy (job CPU rate 313 of 10,000 on this machine; scope
quota 100%), and 1 GiB of memory (the job's commit limit on Windows; `MemoryMax` with no swap on
Linux). The caps withhold processors, time and memory. They do not slow this machine's
processors, shrink their caches, or touch the GPU, the disk or the display, so a start under
`low-end` is this machine with less of itself, not a slower machine: single-thread speed, the
GPU and storage are this machine's in every figure. A tree that wants more CPU time than the cap
reads as the cap (100% of one processor) and shows the rest as frame time.

_One start._ `measure.mjs` waits until the cursor and the window in front have not changed (5
seconds; the plan asks for longer, 90 unless told otherwise, before its first start and after
any start it does not count), requires that no
player is online and that the DevTools port is unanswered, starts the app in its job or scope,
and reads: the launcher page's first contentful paint against the moment the process was created;
the address typed into the launcher's form (first starts and warm-ups) or taken from the
launcher's list with one key (every counted run), then Enter; the game page's first contentful
paint against that Enter; and the moment the server's `player` table holds the player online.
"Start to first frame" is the sum of the two paints' delays, so the time at the form is in
neither. The window is brought in front, the world settles for 8 seconds, and the measured window
is 60 seconds (10 for a first start) in which the script holds `ArrowRight` and `ArrowLeft` in
turn for 600 ms each through the page's driver, on the row of plain ground a new character
starts on. Over the window: every interval between successive `requestAnimationFrame` callbacks
of the game page; the tree's CPU time at both ends; the tree's memory at both ends and every ten
seconds between (the figure is the median of the readings, seven in a 60-second window and two
in a first start's); the player's own tile on the server after each step. After the window: Escape twice (the menu opens, the menu closes), then
each window is asked to close as its title bar would and the tree is watched for ten seconds.
Every key of the walk and the menu goes through the page's driver, not the keyboard.

_What a table counts._ A start counts when it finished, the cursor and the window in front were
the same at both ends of the window, the caps read back were the profile's, the game window was in
front and the page visible at both ends, the server held exactly the one player, and every
process's memory was read. `record.mjs` prints, from the rows in
`scripts/shell-compare/results/`, section 2's tables of figures, first starts, sizes, backends,
checks passed and starts made, and the per-run tables below, each cell the median of its counted
runs with the lowest and highest in brackets, percentiles by nearest rank; `score.mjs` prints the
score table. `record.mjs check` and `score.mjs check` fail when one of those tables does not
stand whole in the document, or the totals' sentence is missing from it or from the decision
log; they are run by hand and read no prose. The overlay table is written from
`windows-overlay.jsonl`, the visual differences from `visuals.jsonl`, and the bindings' table
from the two programs' output. The plan (`matrix.mjs`) starts each app once
as a warm-up that no table counts, then two first starts of each app under each profile, each on
an empty profile directory, then five rounds over the cells in turn (three on Linux), the order
turned by one each round.

_The passes on Windows._ The Windows rows are two passes of the plan. One had the Vulkan cell in
the rotation, and every start that followed a Vulkan start, of either app, painted its launcher
1.3 to 1.5 seconds after its process started where the same uncapped cells otherwise took 0.3 to
0.5 (six of six); the rotation put Electron's uncapped cell there in four rounds of five. The
whole pass is `results/windows-vulkan-pass.jsonl`; the tables count only its Vulkan cell's own
rows, which `windows.jsonl` holds, read with the tile taken at the ten-second marks alone. The other pass, without the Vulkan
cell, gives every other Windows row. The overlay starts and the two binding programs ran after
it.

_Sizes._ `sizes.mjs`: the bytes of every file of a tree, and the bytes of the same files written
as one zstd stream at level 19 (Node's `zlib`), the same compressor over both apps as a stand-in for a
download. The Electron tree is everything the app needs. The Tauri tree is the executable and,
on Windows, `steam_api64.dll`; on Linux the files its `.deb` installs. The engine the system
supplies is measured where it stands on the measuring machine and is in no download figure.

_The judged scores._ Criteria 7 to 12 were scored on 2026-12-23 by a judge with no part in the
measuring (a separate model session), from section 2's comparison as far as "Not measured", with
no score and no choice in it. `results/judged.json` holds its scores, and the reasons are the
score's own bullets in section 2.

_Per-run figures, Windows._

| Start | Frame median (ms) | Frame 95th (ms) | Longest (ms) | Over 33.3 ms | CPU (%) | Memory (MiB) | Committed (MiB) | Peak (MiB) | Launcher painted (ms) | Game painted (ms) | Player held (ms) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| electron-first-unconstrained-1 | 6.90 | 7.00 | 7.1 | 0 | 21.8 | 144 | 344 | 357 | 350 | 102 | 324 |
| tauri-first-unconstrained-1 | 6.90 | 7.00 | 7.1 | 0 | 30.4 | 155 | 373 | 389 | 503 | 153 | 354 |
| electron-first-low-end-1 | 6.90 | 7.00 | 7.1 | 0 | 21.8 | 137 | 335 | 349 | 517 | 399 | 605 |
| tauri-first-low-end-1 | 6.90 | 7.00 | 7.4 | 0 | 28.9 | 151 | 368 | 382 | 945 | 499 | 1069 |
| tauri-first-unconstrained-2 | 6.90 | 7.00 | 7.1 | 0 | 26.1 | 156 | 373 | 389 | 514 | 157 | 324 |
| electron-first-unconstrained-2 | 6.90 | 7.00 | 7.1 | 0 | 22.5 | 138 | 335 | 350 | 344 | 102 | 323 |
| tauri-first-low-end-2 | 6.90 | 7.00 | 7.3 | 0 | 24.3 | 150 | 370 | 385 | 983 | 458 | 1052 |
| electron-first-low-end-2 | 6.90 | 7.00 | 7.1 | 0 | 21.5 | 137 | 340 | 354 | 450 | 123 | 593 |
| electron-default-unconstrained-1 | 6.90 | 7.00 | 7.1 | 0 | 22.0 | 143 | 332 | 346 | 314 | 97 | 281 |
| tauri-default-unconstrained-1 | 6.90 | 7.00 | 7.2 | 0 | 26.2 | 155 | 357 | 380 | 475 | 123 | 296 |
| electron-default-low-end-1 | 6.90 | 7.00 | 7.1 | 0 | 22.1 | 131 | 317 | 344 | 487 | 111 | 315 |
| tauri-default-low-end-1 | 6.90 | 7.00 | 7.3 | 0 | 25.2 | 151 | 355 | 382 | 554 | 463 | 1024 |
| tauri-default-unconstrained-2 | 6.90 | 7.00 | 7.2 | 0 | 26.0 | 153 | 361 | 382 | 455 | 128 | 294 |
| electron-default-low-end-2 | 6.90 | 7.00 | 7.1 | 0 | 21.8 | 130 | 317 | 342 | 380 | 122 | 296 |
| tauri-default-low-end-2 | 6.90 | 7.00 | 10.6 | 0 | 24.6 | 150 | 354 | 379 | 635 | 425 | 1029 |
| electron-default-unconstrained-2 | 6.90 | 7.00 | 7.1 | 0 | 21.4 | 143 | 329 | 346 | 325 | 103 | 265 |
| electron-default-low-end-3 | 6.90 | 7.00 | 7.1 | 0 | 21.6 | 125 | 309 | 339 | 352 | 109 | 311 |
| tauri-default-low-end-3 | 6.90 | 7.00 | 7.4 | 0 | 24.8 | 153 | 357 | 376 | 630 | 462 | 1038 |
| electron-default-unconstrained-3 | 6.90 | 7.00 | 7.1 | 0 | 21.7 | 146 | 336 | 354 | 339 | 87 | 279 |
| tauri-default-unconstrained-3 | 6.90 | 7.00 | 7.3 | 0 | 26.2 | 153 | 361 | 382 | 443 | 129 | 299 |
| electron-default-unconstrained-4 | 6.90 | 7.00 | 7.1 | 0 | 21.7 | 148 | 338 | 354 | 342 | 85 | 266 |
| tauri-default-unconstrained-4 | 6.90 | 7.00 | 7.5 | 0 | 26.5 | 156 | 362 | 383 | 483 | 124 | 296 |
| electron-default-low-end-4 | 6.90 | 7.00 | 7.1 | 0 | 22.2 | 127 | 316 | 342 | 666 | 117 | 297 |
| electron-default-unconstrained-5 | 6.90 | 7.00 | 7.1 | 0 | 22.2 | 142 | 332 | 346 | 329 | 111 | 265 |
| tauri-default-unconstrained-5 | 6.90 | 7.00 | 7.3 | 0 | 26.5 | 156 | 364 | 381 | 443 | 131 | 328 |
| electron-default-low-end-5 | 6.90 | 7.00 | 7.1 | 0 | 22.2 | 138 | 328 | 349 | 512 | 112 | 325 |
| tauri-default-low-end-5 | 6.90 | 7.00 | 7.4 | 0 | 25.2 | 154 | 359 | 385 | 978 | 155 | 645 |
| tauri-default-low-end-4 | 6.90 | 7.00 | 8.7 | 0 | 25.5 | 150 | 356 | 382 | 922 | 426 | 685 |
| electron-vulkan-low-end-1 | 6.90 | 7.00 | 7.1 | 0 | 21.7 | 215 | 428 | 449 | 811 | 130 | 499 |
| electron-vulkan-low-end-2 | 6.90 | 7.00 | 7.1 | 0 | 21.7 | 230 | 444 | 450 | 798 | 137 | 516 |
| electron-vulkan-low-end-3 | 6.90 | 7.00 | 7.1 | 0 | 22.2 | 219 | 430 | 446 | 507 | 284 | 483 |
| electron-vulkan-low-end-4 | 6.90 | 7.00 | 7.1 | 0 | 21.4 | 234 | 445 | 454 | 623 | 124 | 312 |
| electron-vulkan-low-end-5 | 6.90 | 7.00 | 7.1 | 0 | 21.4 | 220 | 434 | 447 | 585 | 132 | 496 |

_Per-run figures, Linux._

| Start | Frame median (ms) | Frame 95th (ms) | Longest (ms) | Over 33.3 ms | CPU (%) | Memory (MiB) | Committed (MiB) | Peak (MiB) | Launcher painted (ms) | Game painted (ms) | Player held (ms) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| electron-first-unconstrained-1 | 16.70 | 16.70 | 16.8 | 0 | 14.2 | 353 | not read | 191 | 241 | 90 | 223 |
| tauri-first-unconstrained-1 | 17.00 | 18.00 | 21.0 | 0 | 252.9 | 447 | not read | 304 | 743 | 672 | 938 |
| electron-first-low-end-1 | 16.70 | 16.70 | 16.8 | 0 | 14.1 | 348 | not read | 182 | 417 | 157 | 369 |
| tauri-first-low-end-1 | 16.00 | 56.00 | 80.0 | 101 | 99.2 | 436 | not read | 309 | 744 | 686 | 1199 |
| tauri-first-unconstrained-2 | 17.00 | 18.00 | 21.0 | 0 | 257.3 | 444 | not read | 333 | 757 | 632 | 897 |
| electron-first-unconstrained-2 | 16.70 | 16.70 | 16.8 | 0 | 14.4 | 352 | not read | 192 | 276 | 82 | 201 |
| tauri-first-low-end-2 | 16.00 | 54.00 | 60.0 | 100 | 98.3 | 443 | not read | 321 | 782 | 674 | 1202 |
| electron-first-low-end-2 | 16.70 | 16.70 | 16.8 | 0 | 14.1 | 350 | not read | 185 | 348 | 138 | 387 |
| electron-default-unconstrained-1 | 16.70 | 16.70 | 16.8 | 0 | 14.1 | 340 | not read | 186 | 225 | 89 | 203 |
| tauri-default-unconstrained-1 | 17.00 | 18.00 | 20.0 | 0 | 238.6 | 448 | not read | 329 | 721 | 626 | 898 |
| electron-default-low-end-1 | 16.70 | 16.70 | 16.8 | 0 | 14.0 | 344 | not read | 180 | 386 | 85 | 328 |
| tauri-default-low-end-1 | 16.00 | 51.00 | 65.0 | 594 | 98.6 | 448 | not read | 313 | 756 | 660 | 1179 |
| tauri-default-unconstrained-2 | 17.00 | 18.00 | 22.0 | 0 | 245.7 | 449 | not read | 301 | 754 | 626 | 883 |
| electron-default-low-end-2 | 16.70 | 16.70 | 16.8 | 0 | 14.4 | 347 | not read | 180 | 365 | 153 | 360 |
| tauri-default-low-end-2 | 16.00 | 51.00 | 70.0 | 596 | 98.6 | 447 | not read | 319 | 766 | 626 | 1142 |
| electron-default-unconstrained-2 | 16.70 | 16.80 | 16.8 | 0 | 14.3 | 341 | not read | 185 | 278 | 93 | 200 |
| electron-default-low-end-3 | 16.70 | 16.70 | 16.8 | 0 | 14.1 | 347 | not read | 184 | 426 | 153 | 381 |
| tauri-default-low-end-3 | 16.00 | 53.00 | 65.0 | 597 | 98.7 | 446 | not read | 319 | 764 | 673 | 1195 |
| electron-default-unconstrained-3 | 16.70 | 16.80 | 16.8 | 0 | 14.7 | 340 | not read | 186 | 264 | 94 | 193 |
| tauri-default-unconstrained-3 | 17.00 | 18.00 | 24.0 | 0 | 246.5 | 449 | not read | 302 | 746 | 672 | 933 |

| Cell | Starts made | Counted | Failed | Set aside |
| --- | --- | --- | --- | --- |
| Electron, unconstrained, first start | 2 | 2 | 0 | 0 |
| Tauri, unconstrained, first start | 2 | 2 | 0 | 0 |
| Electron, low-end, first start | 2 | 2 | 0 | 0 |
| Tauri, low-end, first start | 2 | 2 | 0 | 0 |
| Electron, unconstrained | 3 | 3 | 0 | 0 |
| Tauri, unconstrained | 3 | 3 | 0 | 0 |
| Electron, low-end | 3 | 3 | 0 | 0 |
| Tauri, low-end | 3 | 3 | 0 | 0 |

**What was not measured.** A battle, a trade or any load but walking; more than eight players; a
session longer than an hour, so growth of the world's own tables with play and anything a later
snapshot does; real low-end hardware; of the Steam overlay, what section 2
lists as not measured; the command-line
tool's network use; the in-module signature check on any other machine; the largest reducer
argument a WebSocket call carries; an Ed25519 key in any key service, and a JOSE library writing
either `alg` name (read, not tried); the access design of section 3 beyond the module half of fork (a), which is measured above (its gate half and forks (b), (c) and (e) are unmeasured);
what a row filter costs a subscription; a host version other than 2.11.0 on an access measurement
that §3 does not mark as measured again on 2.16.1; whether the ownership features leave the schema and the generated bindings
unchanged; and, of a browser's bind, a join after it and the world's own check against a real
account service (one flow runs to the service's answer for the ticket,
`client/e2e/browser-bind.spec.ts`), a certificate from a public authority, an `ip:` name, a browser
on another machine, any browser but Chromium, an ACME order for an IP address at a public
certificate authority (the standalone server's is run against Pebble), what Steam's sign-in pages
do with an opener, and when
a browser drops a service worker whose script has stopped answering.
