# shell-compare: the two desktop apps measured like for like

The measuring kit behind `docs/local-play.md` section 2, "The Electron and Tauri apps compared".
It starts one built desktop app, drives it as a player would (the launcher's address form, a walk
in the zone a new character starts in), and writes one JSON row of figures per start. The same
code reads both apps, so a later run measures the same way. It has no dependency beyond Node 24.

## What one start measures (`measure.mjs`)

| Figure | How it is taken |
| --- | --- |
| Start to first frame | The launcher page's first contentful paint against the moment the app's process was created, plus the game page's first contentful paint against the Enter that submits the address. The time a player spends at the form is in neither. |
| Frame time | The interval between successive `requestAnimationFrame` callbacks of the game page over the window (60 s unless `--seconds` says otherwise): median, 95th percentile (nearest rank), longest, and how many passed 33.3 ms. |
| CPU | User and kernel time of every process of the app over the window, from the job object (Windows) or the cgroup (Linux), as a percentage of one processor. Under Chromium also the game page's main-thread task time. |
| Memory | The median of seven readings over the window of the tree's private working set (Windows) or proportional set size (Linux); its committed memory (Windows); and the peak the job or cgroup counted since the start. |
| Where it draws | The page's WebGL 2 renderer string, the browser's GPU feature status (Chromium), which processes hold Steam's overlay module and the app's windows (Windows). |
| The client's flows | The server holds one player for the start, the walk moved the character, the menu opens and closes on Escape, the player is still connected after the walk, the identity over the starts of one profile directory, and whether the app exits when its windows are closed (Windows). |
| Pictures | The game page's own pixels once the world has settled and after the walk (`--shots`). |
| The Steam overlay (`--overlay`, Windows) | Shift+Tab, a capture of the window from the screen, Shift+Tab, with the difference between captures as in `docs/local-play.md` section 2. |

During the window the script holds `ArrowRight` and `ArrowLeft` in turn, 600 ms each, through the
page's driver. The row of tiles a new character starts on is plain ground.

## Profiles (`profiles.mjs`)

A profile is a cap the operating system applies to the app's whole process tree: a job object
on Windows (`win/helper.ps1`), a systemd user scope on Linux. `unconstrained` only counts.
`low-end` gives the tree four logical processors, a hard cap at a quarter of their time, and at
most 1 GiB of memory. A cap withholds processors, time and memory; it does not make this
machine's processors slower, and it does not touch the GPU.

## Running it

Build first: `just desktop-build`, then the Tauri app (`cargo build --release` in
`desktop/tauri/src-tauri`) and the Electron tree (`node package-electron.mjs <dir>`). A world to
join: a `spacetimedb-standalone` with the module published under `open_join`, by default at
`ws://127.0.0.1:3961` with the database `mr-shell-compare`.

```sh
node matrix.mjs --out <dir> --electron <electron app> --tauri <tauri app> --runs 5
node record.mjs print <dir>/rows.jsonl
```

`matrix.mjs` starts each shell once on a fresh profile directory, then every cell (a shell under
a profile) `--runs` times, the cells in turn. `--cell electron:vulkan=--use-angle=vulkan` adds a
shell under other browser arguments (`@low-end` after the name keeps it to one profile).

- **Windows.** Copy this directory and the built apps to the machine's own disk and run with its
  Node. A start takes the foreground. It refuses to begin while the cursor or the window in front
  is changing, and a run during which either changed is marked `disturbed`, left out, and run
  again. The Steam client decides whether Steam is present: start it for a run under the overlay.
- **Linux.** Electron is read through its DevTools port. The Tauri app's page is WebKitGTK's, which
  has none: it is driven through `tauri-driver` and `WebKitWebDriver`, both on `PATH`. Needs a
  display and `XDG_RUNTIME_DIR` (the systemd user manager).
- **macOS.** Not written: `measure.mjs` has no platform module for it. One would start the app
  and read `ps` for CPU time and memory; WKWebView has no WebDriver server, so the page would be
  read through Safari's Web Inspector or a debug build's own hook.

## Sizes and the Steam bindings

`sizes.mjs` gives the bytes of a file or tree, and of a tree as one zstd stream (level 19): the
same compressor over both apps' files, as a stand-in for a download. `steam/node-binding.cjs` and
`steam/rust-binding` ask each app's Steamworks binding for a session ticket, a Web API ticket and
Steam Input under app id 480; they print lengths and counts only.

## Files

`stats.mjs` holds the arithmetic (median, nearest-rank percentile, the spread over runs) and
`record.mjs` turns rows into the tables of the document; `record.mjs check <document> <rows>…`
fails when a table line it generates is not in the document. `results/` holds the rows of the
recorded runs, without paths, process ids or command lines.
