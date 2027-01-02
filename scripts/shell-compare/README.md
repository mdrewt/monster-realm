# shell-compare: the two desktop apps measured like for like

The measuring kit behind `docs/local-play.md` section 2, "The Electron and Tauri apps compared".
It starts one built desktop app, drives it as a player would (the launcher's address form, a walk
in the zone a new character starts in), and writes one JSON row of figures per start. The same
code reads both apps, so a later run measures the same way. It has no dependency beyond Node 24.

## What one start measures (`measure.mjs`)

| Figure                                   | How it is taken                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Start to first frame                     | The launcher page's first contentful paint against the moment the app's process was created, plus the game page's first contentful paint against the Enter that submits the address. The time a player spends at the form is in neither.                                                                                                                                                                                                                                                                               |
| Frame time                               | The interval between successive `requestAnimationFrame` callbacks of the game page over the window (60 s unless `--seconds` says otherwise): median, 95th percentile (nearest rank), longest, and how many passed 33.3 ms.                                                                                                                                                                                                                                                                                             |
| CPU                                      | CPU time of every process of the app over the window as a percentage of one processor. On Windows from the cycles each process's threads ran for (`QueryProcessCycleTime`, charged at every context switch) over the rate the cycle counter runs at; on Linux from the cgroup's `usage_usec`. The job object's own CPU time is kept beside it: it is charged a whole clock tick at a time, and misreads work done in short bursts in step with the display. Under Chromium also the game page's main-thread task time. |
| Memory                                   | The median of seven readings over the window of the tree's private working set (Windows) or proportional set size (Linux); its committed memory (Windows); and the peak the job or cgroup counted since the start.                                                                                                                                                                                                                                                                                                     |
| Where it draws                           | The page's WebGL 2 renderer string, the browser's GPU feature status (Chromium), which processes hold Steam's overlay module and the app's windows (Windows).                                                                                                                                                                                                                                                                                                                                                          |
| CPU time a frame                         | The tree's CPU time over the window divided by the frames drawn in it.                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| The client's flows                       | The server holds one player for the start, the walk moved the character, the menu opens and closes on Escape, the player is still connected after the walk, the identity over the starts of one profile directory, and whether the app exits when its windows are closed (Windows).                                                                                                                                                                                                                                    |
| Pictures                                 | The game page's own pixels once the world has settled and after the walk (`--shots`), and on Windows what the screen shows in the game window's client area, pixel for pixel, with the window in front.                                                                                                                                                                                                                                                                                                                |
| The Steam overlay (`--overlay`, Windows) | Shift+Tab, a capture of the window from the screen, Shift+Tab, with the difference between captures as in `docs/local-play.md` section 2.                                                                                                                                                                                                                                                                                                                                                                              |

During the window the script holds `ArrowRight` and `ArrowLeft` in turn, 600 ms each, through the
page's driver. The row of tiles a new character starts on is plain ground.

A start begins only with no player online and the debugging port unanswered. `record.mjs`
counts a row (`usable`) when the start finished, the desk was not used during it, the caps read
back from the job or the scope were the profile's, the window was in front and the page visible
at both ends of the window, the server held the one player, and every process's memory was read.
A start that fails or is set aside shows in the table of starts made and counted.

## Profiles (`profiles.mjs`)

A profile is a cap the operating system applies to the app's whole process tree: a job object
on Windows (`win/helper.ps1`), a systemd user scope on Linux. `unconstrained` only counts.
`low-end` gives the tree four logical processors, a hard cap at a quarter of their time, and at
most 1 GiB of memory. A cap withholds processors, time and memory; it does not make this
machine's processors slower, and it does not touch the GPU. A tree that wants more CPU time than
the cap gives reads as the cap itself (100 % of one processor), and its frame time shows the
rest. On Linux the processors are set on the app's first process, which its children inherit,
because a user scope's cpuset holds only where that controller is delegated.

## Running it

Build first: `just desktop-build`, then the Tauri app (`tauri build` in `desktop/tauri`, which
also makes the packages the sizes read) and the Electron tree
(`node package-electron.mjs <dir>`, the shipped package's layout with no host beside the app). A
world to join: a `spacetimedb-standalone` with the module published under `open_join`, by default at
`ws://127.0.0.1:3961` with the database `mr-shell-compare`.

```sh
node matrix.mjs --out <dir> --electron <electron app> --tauri <tauri app> --runs 5 --first-runs 2
node record.mjs print <dir>/rows.jsonl
```

The recorded runs are that on Windows and `--runs 3 --first-runs 2` on Linux; the Vulkan cell
was `--cell electron:vulkan@low-end=--use-angle=vulkan`, in a pass of its own.

`matrix.mjs` first starts each shell, under each set of browser arguments, once as a warm-up
that no table counts (it stores the
address and takes the server's first join), then `--first-runs` first starts of each shell under
each profile, each on an empty profile directory with a ten-second walk, then every cell (a
shell under a profile) `--runs` times, the cells in turn.
`--cell electron:vulkan=--use-angle=vulkan` adds a shell under other browser arguments, with a
profile directory of its own (`@low-end` after the name keeps it to one profile).

- **Windows.** Copy this directory and the built apps to the machine's own disk and run with its
  Node. `package-electron.mjs` alone needs more: it imports `../../desktop/electron/package.mjs`. A start takes the foreground. It refuses to begin while the cursor or the window in front
  is changing, and a run during which either changed is marked `disturbed`, left out, and run
  again. A key or a click is synthesized only while the window in front is the app's. The job
  ends the app's whole tree when the helper goes, however it goes. The Steam client decides
  whether Steam is present: start it for a run under the overlay.
- **Linux.** Electron is read through its DevTools port. The Tauri app's page is WebKitGTK's, which
  has none: it is driven through `tauri-driver` and `WebKitWebDriver`, both on `PATH`. Needs a
  display and `XDG_RUNTIME_DIR` (the systemd user manager). Under a virtual display (`xvfb-run`)
  set `GDK_BACKEND=x11` too: GTK otherwise finds the Wayland socket in that directory and opens
  the Tauri window on the real desktop.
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
`record.mjs` turns rows into the document's tables of figures, first starts, sizes, backends,
checks passed, starts made and single runs; `record.mjs check <document> <rows>…` fails when a
table it generates does not stand whole in the document, or when a rows file lacks a counted run
of either shell under either profile. `score.mjs` scores the choice by the rule the document
states: the criteria a figure decides from the rows and sizes, the rest from
`results/judged.json`; `score.mjs check` fails when the score table is not whole in the document
or the sentence of the totals is missing from it or from `docs/DECISIONS.md`. Neither check
reads prose or the tables written by hand (the overlay's, the bindings'), and no recipe runs
them or the tests beside them: `node --test scripts/shell-compare/*.test.mjs`. `results/` holds
the rows of the recorded runs, without paths, process ids or command lines: `windows.jsonl` and
`linux.jsonl` (the tables' rows), `windows-vulkan-pass.jsonl` (the whole pass the Vulkan cell
ran in), `windows-overlay.jsonl` (the overlay starts), `visuals.jsonl` (picture differences from
`png.mjs`), the two sizes files and the judge's scores.
