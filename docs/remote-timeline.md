# The remote timeline: how late a watcher's screen shows a walker

**What this records.** How far a second player's screen runs behind a walker's own screen in the
build as it ships, measured with a two-browser rig that later changes are compared against, and
two gates for changing it: a public intent event, and confirmed reads. Nothing here changes the
game. The module with the event table and the bot are scratch builds ("How to repeat").

- From rest on a local link, B's screen first moves the walker 132 to 141 ms after A's keydown
  on average (60 and 30 Hz) and 272 ms at worst. With 100 ms added each way it is 333 to 336 ms
  and 490 ms, with 150 ms 431 to 448 ms and 604 ms, and on a link of 40 to 120 ms 384 ms and
  552 ms.
- In a held walk B draws the walker 0.8 to 0.9 tile behind where A's own screen draws it on a
  local link (156 to 189 ms of walking), and 1.75 to 1.95 tiles behind with 100 or 150 ms added
  each way (349 to 390 ms). The 150 ms link adds under 10 ms to the 100 ms link's gap: the
  walker's own screen starts the walk later there and keeps the lag. On an even link the walks
  of one cell have gaps within about 35 ms of each other, except one walk of 20 at 60 Hz, whose
  gap is about 115 ms more from its third tile to its end.
- On an even link B draws the steps of a held walk 200 ms long (5th to 95th percentile; a
  standard deviation under 5 ms). On the uneven one the server itself stamps one step in five
  to seven 400 ms after the last, B draws steps of 200 to 400 ms, and it stands still for 50 ms
  or more about once a walk.
- At the measured commit a walker that stops on open ground is drawn up to half a tile past its
  last tile and slides back, in every such walk on every link (84 of 84, half a tile in 83). A
  walker that stops against a wall is not (0 of 76).
- A renderer that continues a walk only while the walker's row publishes a queued input draws no
  walk past its last tile (0 of 150 on open ground, against 120 of 120). On the even links
  neither build stands still in 180 walks each; two earlier runs have 4 stand-stills in 100 walks
  on the 150 ms link against none. On the uneven link at 60 Hz it stands still for 50 ms or more
  1.23 times a walk against 0.93, and in a stream with a step every other tick it stands still
  117 to 150 ms on a tile, past the 100 ms bound the other build keeps ("A walk continued only on
  a queued input").
- A per-zone filtered subscription to a public event table delivers `on_insert` rows on
  SpacetimeDB 2.16.1, and a subscriber in a zone of 50 with 15 walking downloads 7.7 to 8.3 KB a
  second with the event against 1.6 to 2.1 KB without it. The 20 KB/s budget is crossed at
  about 39 walkers in the zone.
- Rows reach a subscriber 3.1 to 3.2 ms sooner at the 95th percentile with confirmed reads off,
  and 3.6 to 5.1 ms sooner with nine browsers busy on the machine. A connection that states no
  preference, which is what the client opens, gets confirmed reads.

`intent-event: go`

`confirmed-reads-off: go`

Measured on 2026-12-05 (UTC) at commit `5d4a109c`, on the game owner's own machine: an AMD
Ryzen 9 9950X (32 logical CPUs) running Linux 6.18 under WSL2, with SpacetimeDB 2.16.1 started
as `spacetime start --data-dir <scratch>` so the commit log is on disk (ext4 inside the WSL2
volume), listening on loopback. `STEP_MS` is 200 ms.

## The rig

Two browser contexts in one headless Chromium (Playwright, the vite dev client, the prediction
wasm from `just wasm`, a 480 × 270 viewport). A is the walker. B is the watcher and stands at
(2, 5) of zone 1; A walks row 7 of that zone, open ground from x = 1 to x = 29 with no grass and
no warp. Both pages read the same machine clock: every time below is
`performance.timeOrigin + performance.now()` of the page it was taken on.

- **Links.** Both players' sockets go through `page.routeWebSocket` with one delay line per
  direction (`docs/send-pipeline-depth.md`, "How to repeat"). "None" is the route with no delay.
  "100 ms" and "150 ms" delay every message by that much in each direction, so A's input reaches
  the server that much late and the server's row reaches B that much late again. "40 to 120 ms"
  draws each message's delay uniformly from that range, in each direction, and never lets a
  message pass the one ahead of it.
- **Frame rates.** 60 Hz, and 30 Hz through the same `requestAnimationFrame` queue as the
  send-pipeline probe, on both pages.
- **Per frame**, A records the time and its own avatar's drawn position; B records the time and
  the walker's drawn position, tile and action. Each recorder's callback runs after the game's
  frame callback, so a row is the frame the game has just drawn.
- **Per row**, B records every `character` row of the walker as the client ingests it
  (`client/src/net/connection.ts`): the row's `move_started_at_ms`, which is the server's stamp
  for the step, the time it arrived, the tile and the action. The scratch client adds this
  log, the send-pipeline probe's logs and a switch for confirmed reads ("How to repeat"); its
  logic is the commit's.
- **Press from rest**, 50 per link and rate. A faces the way it will walk. B has drawn it at
  rest for four steps plus an offset that sweeps one tick (the send-pipeline probe's sweep).
  The key goes down for 650 ms.
- **Held walk**, 20 per link and rate. The key goes down until A's predicted tile is 20 tiles
  on; walks alternate east and west along the row, so the eastward ones end on open ground at
  x = 21 and the westward ones end on x = 1, against the wall. On the uneven link one eastward
  walk ran 21 tiles, and the seven walks after it ran between x = 22 and x = 2, open ground at
  both ends.

What the rig does not log: the time B's interpolation schedules a step for. The client has no
such value today (a step is drawn from the row buffer through an adaptive delay,
`client/src/render/interpolation.ts`); the frame B first moves is logged in its place.

Other work shared the machine during these runs: its load average was 8 to 10 on 32 CPUs. B had
a frame longer than one and a half times its nominal length in 1 of the 400 presses and in none
of the 160 walks. The same matrix run earlier with 8 walks a cell, beside the nine browsers of
the send-pipeline measurement, gave a mean within 15 ms for the presses and within 19 ms for the
gap in every cell.

## What is measured

- **Keydown to first moved pixel.** From A's `keydown` (a capture-phase listener's stamp) to
  the first frame of B in which the walker is drawn one pixel or more off its rest tile (1/32
  of a tile; `TILE_PX` is 32). Taking any movement at all in place of a whole pixel makes the
  mean 5 to 10 ms earlier in every cell.
- **The gap in a held walk.** At every frame of B between the moment A's own avatar is drawn
  three tiles into the walk and A's key release: how far A has drawn its own avatar at that
  instant (linear between A's frames) less how far B has drawn the walker, in tiles, and as
  time at 200 ms a tile.
- **Step start against the tick.** For tiles 2 to 20 of a walk: the frame in which B first
  draws the walker off tile n − 1, less the `move_started_at_ms` of the row that carries tile
  n. The server stamps a held walk's steps one tick apart ("Stamp to stamp" below), so the
  spread of this difference is the unevenness B adds.
- **Stand-still.** A run of B's frames in which the walker's drawn position does not change,
  between the first frame that draws it more than one tile into the walk and its first frame on
  the last tile. Counted from 50 ms and from 100 ms.
- **Overshoot and settle-back.** How far past its last tile B draws the walker, and any
  backward drawn movement after that furthest point. Backward movement before it is counted
  apart.

## From rest: A's keydown to B's first moved pixel

| Added delay each way | Rate | Presses | Mean | p95 | Worst | Best |
|---|---|---|---|---|---|---|
| none | 60 Hz | 50 of 50 | 132 ms | 219 ms | 235 ms | 28 ms |
| none | 30 Hz | 50 of 50 | 141 ms | 243 ms | 272 ms | 37 ms |
| 100 ms | 60 Hz | 50 of 50 | 333 ms | 421 ms | 430 ms | 226 ms |
| 100 ms | 30 Hz | 50 of 50 | 336 ms | 431 ms | 490 ms | 227 ms |
| 150 ms | 60 Hz | 50 of 50 | 431 ms | 526 ms | 604 ms | 329 ms |
| 150 ms | 30 Hz | 50 of 50 | 448 ms | 534 ms | 554 ms | 333 ms |
| 40 to 120 ms | 60 Hz | 50 of 50 | 384 ms | 474 ms | 551 ms | 261 ms |
| 40 to 120 ms | 30 Hz | 50 of 50 | 384 ms | 513 ms | 552 ms | 216 ms |

Every press moved the walker on B. The same presses by tenth:

| Added delay each way | Rate | 10th to 90th percentile, ms |
|---|---|---|
| none | 60 Hz | 52 / 62 / 91 / 110 / 128 / 158 / 169 / 192 / 211 |
| none | 30 Hz | 63 / 77 / 91 / 113 / 138 / 157 / 170 / 194 / 220 |
| 100 ms | 60 Hz | 251 / 279 / 296 / 313 / 328 / 351 / 368 / 389 / 412 |
| 100 ms | 30 Hz | 249 / 264 / 296 / 316 / 333 / 352 / 376 / 396 / 415 |
| 150 ms | 60 Hz | 345 / 367 / 388 / 402 / 425 / 446 / 475 / 495 / 510 |
| 150 ms | 30 Hz | 364 / 377 / 408 / 435 / 454 / 469 / 485 / 497 / 519 |
| 40 to 120 ms | 60 Hz | 302 / 324 / 346 / 367 / 380 / 396 / 426 / 442 / 461 |
| 40 to 120 ms | 30 Hz | 287 / 322 / 347 / 363 / 378 / 394 / 400 / 454 / 483 |

Where the time goes, medians after A's keydown:

| Added delay each way | Rate | A's own first pixel | The server's stamp | The row reaches B | B draws it: median | B draws it: p95 |
|---|---|---|---|---|---|---|
| none | 60 Hz | 25 ms | 94 ms | 113 ms | 19 ms later | 44 ms later |
| none | 30 Hz | 51 ms | 100 ms | 117 ms | 25 ms later | 41 ms later |
| 100 ms | 60 Hz | 26 ms | 187 ms | 312 ms | 17 ms later | 34 ms later |
| 100 ms | 30 Hz | 50 ms | 186 ms | 302 ms | 25 ms later | 50 ms later |
| 150 ms | 60 Hz | 25 ms | 238 ms | 409 ms | 19 ms later | 47 ms later |
| 150 ms | 30 Hz | 49 ms | 248 ms | 419 ms | 28 ms later | 44 ms later |
| 40 to 120 ms | 60 Hz | 25 ms | 167 ms | 267 ms | 108 ms later | 188 ms later |
| 40 to 120 ms | 30 Hz | 49 ms | 166 ms | 254 ms | 120 ms later | 194 ms later |

A's own avatar moves within two frames of the key. The server stamps the step at its next tick,
up to 200 ms after the input arrives, which is most of the spread from rest. B draws the row 17
to 28 ms after it arrives on an even link and 108 to 120 ms after it on the uneven one (medians):
B's delay is adaptive and grows with the jitter it measures (`adaptiveInterpDelayMs`,
`client/src/render/interpolation.ts`).

## A held 20-tile walk: the gap

| Added delay each way | Rate | Walks | Mean | Median | p95 | Largest | Mean, tiles | Per walk, least to most |
|---|---|---|---|---|---|---|---|---|
| none | 60 Hz | 20 | 189 ms | 182 ms | 217 ms | 295 ms | 0.94 | 175 to 294 ms |
| none | 30 Hz | 20 | 156 ms | 156 ms | 176 ms | 188 ms | 0.78 | 141 to 176 ms |
| 100 ms | 60 Hz | 20 | 383 ms | 378 ms | 477 ms | 494 ms | 1.91 | 365 to 493 ms |
| 100 ms | 30 Hz | 20 | 349 ms | 350 ms | 364 ms | 372 ms | 1.75 | 330 to 364 ms |
| 150 ms | 60 Hz | 20 | 390 ms | 383 ms | 425 ms | 500 ms | 1.95 | 374 to 499 ms |
| 150 ms | 30 Hz | 20 | 358 ms | 360 ms | 372 ms | 383 ms | 1.79 | 345 to 373 ms |
| 40 to 120 ms | 60 Hz | 20 | 343 ms | 337 ms | 491 ms | 567 ms | 1.72 | 289 to 427 ms |
| 40 to 120 ms | 30 Hz | 20 | 331 ms | 321 ms | 483 ms | 546 ms | 1.66 | 270 to 390 ms |

| Added delay each way | Rate | 10th to 90th percentile, ms |
|---|---|---|
| none | 60 Hz | 176 / 177 / 179 / 180 / 182 / 184 / 184 / 187 / 198 |
| none | 30 Hz | 144 / 147 / 148 / 149 / 156 / 158 / 160 / 167 / 170 |
| 100 ms | 60 Hz | 365 / 366 / 369 / 376 / 378 / 379 / 381 / 390 / 402 |
| 100 ms | 30 Hz | 330 / 335 / 345 / 347 / 350 / 355 / 356 / 360 / 362 |
| 150 ms | 60 Hz | 375 / 377 / 378 / 379 / 383 / 384 / 386 / 391 / 408 |
| 150 ms | 30 Hz | 342 / 352 / 355 / 358 / 360 / 362 / 364 / 366 / 367 |
| 40 to 120 ms | 60 Hz | 230 / 265 / 287 / 316 / 337 / 365 / 402 / 434 / 467 |
| 40 to 120 ms | 30 Hz | 206 / 245 / 272 / 298 / 321 / 358 / 398 / 431 / 464 |

"Mean, tiles" is the mean gap in tiles; the times are that gap at 200 ms a tile. The tenths are
over every frame of B in the 20 walks; "per walk" is the least and the greatest of the 20 walks'
own means.

On an even link the walks of one cell have gaps within about 35 ms of each other, with one
exception in each of their 60 Hz rows: in one walk of the 20, B started every step about 115 ms
later after its stamp than in the other walks, from the walk's first step to its last (a walk
mean of 294, 493 and 499 ms against medians of 182, 378 and 383 ms). No walk at 30 Hz did. What
puts a walk on the later schedule was not measured.

With 150 ms added each way the gap is 7 to 9 ms above the gap with 100 ms, not 100 ms above it.
The walker's own screen is the reason. At 60 Hz its avatar is three tiles into the walk 713 ms
after the key on a local link, 711 ms with 100 ms added each way and 846 ms with 150 ms (medians
of the 20 walks): the pause at a walk's start that `docs/send-pipeline-depth.md` measures, kept
as a lag to the walk's end. B draws the walker three tiles in at 913, 1,096 and 1,233 ms. A's
screen can run at most its two inputs in flight ahead of the rows it has received, and in this
rig B receives the same rows after the same delay, so the gap stays near two tiles on the slower
link.

## Step starts against the tick

| Added delay each way | Rate | Steps | Start after the stamp: 5th | Median | 95th | Least to most | Standard deviation | Drawn step length: 5th / median / 95th | Its standard deviation |
|---|---|---|---|---|---|---|---|---|---|
| none | 60 Hz | 380 | 16 ms | 30 ms | 49 ms | 15 to 138 ms | 25.8 ms | 200 / 200 / 200 ms | 2.8 ms |
| none | 30 Hz | 380 | 17 ms | 44 ms | 49 ms | 15 to 83 ms | 15.7 ms | 200 / 200 / 200 ms | 4.3 ms |
| 100 ms | 60 Hz | 380 | 114 ms | 130 ms | 161 ms | 113 to 234 ms | 25.9 ms | 200 / 200 / 200 ms | 4 ms |
| 100 ms | 30 Hz | 380 | 114 ms | 143 ms | 150 ms | 113 to 184 ms | 12.8 ms | 200 / 200 / 200 ms | 4.6 ms |
| 150 ms | 60 Hz | 380 | 171 ms | 184 ms | 221 ms | 160 to 279 ms | 24 ms | 200 / 200 / 200 ms | 2.7 ms |
| 150 ms | 30 Hz | 380 | 185 ms | 191 ms | 218 ms | 162 to 219 ms | 8.1 ms | 200 / 200 / 200 ms | 3.5 ms |
| 40 to 120 ms | 60 Hz | 380 | 30 ms | 226 ms | 298 ms | -10 to 323 ms | 73 ms | 200 / 200 / 400 ms | 64 ms |
| 40 to 120 ms | 30 Hz | 380 | 31 ms | 234 ms | 323 ms | -9 to 333 ms | 84.6 ms | 200 / 200 / 400 ms | 75.7 ms |

What the server and the link gave B to draw from, in the same walks:

| Added delay each way | Rate | Stamp to stamp: 5th / median / 95th | Standard deviation | Row lateness at B: median | p95 |
|---|---|---|---|---|---|
| none | 60 Hz | 199 / 200 / 201 ms | 0.7 ms | 12.8 ms | 21.9 ms |
| none | 30 Hz | 199 / 200 / 201 ms | 0.7 ms | 13.1 ms | 21.7 ms |
| 100 ms | 60 Hz | 199 / 200 / 201 ms | 0.7 ms | 116.5 ms | 122.1 ms |
| 100 ms | 30 Hz | 199 / 200 / 201 ms | 0.9 ms | 116 ms | 122.1 ms |
| 150 ms | 60 Hz | 199 / 200 / 201 ms | 0.9 ms | 166.4 ms | 175.6 ms |
| 150 ms | 30 Hz | 199 / 200 / 201 ms | 0.6 ms | 167.1 ms | 173.3 ms |
| 40 to 120 ms | 60 Hz | 199 / 200 / 400 ms | 68.6 ms | 96.1 ms | 132 ms |
| 40 to 120 ms | 30 Hz | 199 / 200 / 400 ms | 78.7 ms | 94.9 ms | 133 ms |

On an even link the server stamps a held walk's steps 200 ms apart with a standard deviation
under 1 ms, and B draws each step for 200 ms. A step starts after its stamp by the link's delay
and what B's buffer adds: a median of 30 to 44 ms on a local link, where the row reaches B 13 ms
after its stamp at the median and 22 ms at the 95th percentile. The latest starts of each 60 Hz
row (138, 234 and 279 ms) are the one walk in 20 of the section above.

On the uneven link the server's own steps are uneven: 49 of 360 stamp-to-stamp intervals at
60 Hz and 69 of 361 at 30 Hz are 400 ms, in 39 of the 40 walks. That is what a tick with no
input waiting gives; the rig does not log the server's queue. The walker
covers 4.2 to 4.4 tiles a second on its own screen and on B's alike ("Tiles a second" below).
B's earliest step starts are 9 and 10 ms before the stamp of the row that carries the tile: the
measured build draws a walker on a straight walk up to half a tile past its newest tile while no
row has come, whatever queue its row publishes (`continueWalk`,
`client/src/render/interpolation.ts`).

## Stand-stills, overshoots and settle-backs

| Added delay each way | Rate | Stand-stills of 50 ms or more, per walk | Of 100 ms or more, per walk | Backward before the furthest point, tiles per walk | Overshoot: walks ending on open ground | Walks ending at a wall | Furthest overshoot | Settle-back: open ground | At a wall | Tiles a second, A / B |
|---|---|---|---|---|---|---|---|---|---|---|
| none | 60 Hz | 0.0 | 0.0 | 0.00 | 10 of 10 | 0 of 10 | 0.50 tile | 10 of 10 | 0 of 10 | 5.00 / 5.00 |
| none | 30 Hz | 0.0 | 0.0 | 0.00 | 10 of 10 | 0 of 10 | 0.50 tile | 10 of 10 | 0 of 10 | 5.00 / 5.00 |
| 100 ms | 60 Hz | 0.0 | 0.0 | 0.00 | 10 of 10 | 0 of 10 | 0.50 tile | 10 of 10 | 0 of 10 | 5.00 / 5.00 |
| 100 ms | 30 Hz | 0.0 | 0.0 | 0.00 | 10 of 10 | 0 of 10 | 0.50 tile | 10 of 10 | 0 of 10 | 5.00 / 5.00 |
| 150 ms | 60 Hz | 0.0 | 0.0 | 0.00 | 10 of 10 | 0 of 10 | 0.50 tile | 10 of 10 | 0 of 10 | 5.00 / 5.00 |
| 150 ms | 30 Hz | 0.0 | 0.0 | 0.00 | 10 of 10 | 0 of 10 | 0.50 tile | 10 of 10 | 0 of 10 | 5.00 / 5.00 |
| 40 to 120 ms | 60 Hz | 1.0 | 0.5 | 0.00 | 12 of 12 | 0 of 8 | 0.50 tile | 12 of 12 | 0 of 8 | 4.35 / 4.38 |
| 40 to 120 ms | 30 Hz | 0.9 | 0.1 | 0.00 | 12 of 12 | 0 of 8 | 0.50 tile | 12 of 12 | 0 of 8 | 4.24 / 4.29 |

On the even links B draws a held walk at five tiles a second with no stand-still and no backward
movement.

The overshoot is the walk's end. The measured build draws a walker on a straight walk on past its
newest tile, up to half a tile (`CONTINUE_MAX_TILES`) and only onto ground it can walk on, and
slides it back once the walk is known to have stopped. Every walk that ended on open ground did
this, on every link, 84 of 84, and none of the 76 that ended against the wall did. One of the 84
overshoots was 0.35 tile; the others were 0.50. The next section measures a renderer that
continues a walk only while the walker's row publishes a queued input.

On the uneven link B stands still for 50 ms or more about once a walk, and for 100 ms or more
0.5 times a walk at 60 Hz and 0.1 times at 30 Hz.

## A walk continued only on a queued input

The renderer continues a remote's straight walk past its newest tile only while that remote's
newest row publishes a queued input (`moveQueue`), and a row with an empty queue ends a continued
walk (`docs/DECISIONS.md`, "Remote interpolation: adaptive delay; hold, except a bounded continued
walk"). This section sets that renderer beside the one that continued every straight walk, on
the held 20-tile walk of the rig above.

Both builds ran at the same time on the same machine on 2026-12-05, each against its own
database on one SpacetimeDB 2.16.1 host, two links at a time: `a67f3186`, and commit `06d04e52`
with the queue-gated `client/src/render/` files ("queue-gated" below). The two commits differ in
the server module and not in the client: `06d04e52` heals a lost party and returns it to the
healer, and its movement tick has a relocation branch that no walk here takes. Each build walked
30 times per link and frame rate, 15 east and 15 west. B's row log carries one field more than
"How to repeat" lists: `row.moveQueue.length`.

| Added delay each way | Rate | Build | Walks | Stand-stills of 50 ms or more: count | Per walk | Of 100 ms or more: count | Per walk | Longest stand-still | Overshoot: walks ending on open ground | Furthest overshoot | Settle-back: open ground | Steps whose row publishes an empty queue | Server steps 400 ms apart | Tiles a second, A / B |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| none | 60 Hz | `a67f3186` | 30 | 0 | 0.00 | 0 | 0.00 | 0 ms | 15 of 15 | 0.50 tile | 15 of 15 | 540 of 540 | 0 of 540 | 5.00 / 5.00 |
| none | 60 Hz | queue-gated | 30 | 0 | 0.00 | 0 | 0.00 | 0 ms | 0 of 15 | 0.00 tile | 0 of 15 | 540 of 540 | 0 of 540 | 5.00 / 5.00 |
| none | 30 Hz | `a67f3186` | 30 | 0 | 0.00 | 0 | 0.00 | 0 ms | 15 of 15 | 0.50 tile | 15 of 15 | 540 of 540 | 0 of 540 | 5.00 / 5.00 |
| none | 30 Hz | queue-gated | 30 | 0 | 0.00 | 0 | 0.00 | 0 ms | 0 of 15 | 0.00 tile | 0 of 15 | 540 of 540 | 0 of 540 | 5.00 / 5.00 |
| 100 ms | 60 Hz | `a67f3186` | 30 | 0 | 0.00 | 0 | 0.00 | 0 ms | 15 of 15 | 0.50 tile | 15 of 15 | 540 of 540 | 0 of 540 | 5.00 / 5.00 |
| 100 ms | 60 Hz | queue-gated | 30 | 0 | 0.00 | 0 | 0.00 | 0 ms | 0 of 15 | 0.00 tile | 0 of 15 | 540 of 540 | 0 of 540 | 5.00 / 5.00 |
| 100 ms | 30 Hz | `a67f3186` | 30 | 0 | 0.00 | 0 | 0.00 | 0 ms | 15 of 15 | 0.50 tile | 15 of 15 | 540 of 540 | 0 of 540 | 5.00 / 5.00 |
| 100 ms | 30 Hz | queue-gated | 30 | 0 | 0.00 | 0 | 0.00 | 0 ms | 0 of 15 | 0.00 tile | 0 of 15 | 540 of 540 | 0 of 540 | 5.00 / 5.00 |
| 150 ms | 60 Hz | `a67f3186` | 30 | 0 | 0.00 | 0 | 0.00 | 0 ms | 15 of 15 | 0.50 tile | 15 of 15 | 540 of 540 | 0 of 540 | 5.00 / 5.00 |
| 150 ms | 60 Hz | queue-gated | 30 | 0 | 0.00 | 0 | 0.00 | 0 ms | 0 of 15 | 0.00 tile | 0 of 15 | 540 of 540 | 0 of 540 | 5.00 / 5.00 |
| 150 ms | 30 Hz | `a67f3186` | 30 | 0 | 0.00 | 0 | 0.00 | 0 ms | 15 of 15 | 0.50 tile | 15 of 15 | 540 of 540 | 0 of 540 | 5.00 / 5.00 |
| 150 ms | 30 Hz | queue-gated | 30 | 0 | 0.00 | 0 | 0.00 | 0 ms | 0 of 15 | 0.00 tile | 0 of 15 | 540 of 540 | 0 of 540 | 5.00 / 5.00 |
| 40 to 120 ms | 60 Hz | `a67f3186` | 30 | 28 | 0.93 | 12 | 0.40 | 150 ms | 15 of 15 | 0.50 tile | 15 of 15 | 473 of 540 | 65 of 540 | 4.57 / 4.62 |
| 40 to 120 ms | 60 Hz | queue-gated | 30 | 37 | 1.23 | 7 | 0.23 | 117 ms | 0 of 30 | 0.00 tile | 0 of 30 | 463 of 540 | 64 of 540 | 4.42 / 4.38 |
| 40 to 120 ms | 30 Hz | `a67f3186` | 30 | 29 | 0.97 | 11 | 0.37 | 133 ms | 15 of 15 | 0.50 tile | 15 of 15 | 474 of 540 | 92 of 540 | 4.20 / 4.33 |
| 40 to 120 ms | 30 Hz | queue-gated | 30 | 28 | 0.93 | 5 | 0.17 | 133 ms | 0 of 30 | 0.00 tile | 0 of 30 | 492 of 540 | 95 of 540 | 4.38 / 4.38 |

"Steps whose row publishes an empty queue" counts, for tiles 2 to 19 of each walk, the first row
that carries the tile. "Server steps 400 ms apart" counts stamp-to-stamp intervals of 300 ms or
more. A west walk that ends on x = 1 ends at a wall. On the uneven link the queue-gated build's
first walk went 21 tiles, so none of its west walks ends on x = 1 and all 60 of its walks there
end on open ground.

- **Overshoot and settle-back.** The queue-gated build draws no walk past its last tile: 0 of 150
  walks that ended on open ground, a furthest overshoot of 0.00 tile, and no backward movement
  before or after the furthest point in any of its 240 walks. `a67f3186` overshoots in 120 of
  120, by half a tile each.
- **The published queue in a held walk.** On the three even links every row of tiles 2 to 19
  publishes an empty queue (1,080 of 1,080 rows on each link in each build; no same-tile row
  arrived). The walker's client sends one step at a time and each tick takes the one input that is
  waiting, so on an even link the queue-gated build never continues a held walk: it draws the
  walk from its buffer alone. On the uneven link about one row in ten publishes one queued input
  (125 of 1,239 and 133 of 1,237).
- **Stand-stills on the even links.** None in either build: 0 of 180 walks each.
- **Stand-stills on the uneven link.** At 60 Hz the queue-gated build stands still for 50 ms or
  more 37 times in 30 walks against 28 (1.23 a walk against 0.93), and for 100 ms or more 7
  times against 12 (0.23 against 0.40). At 30 Hz it is 28 against 29 and 5 against 11. The
  server gave both builds the same unevenness (64 and 65 late steps of 540 at 60 Hz, 95 and 92
  at 30 Hz). A late step follows a tick that found no input, so the row before it publishes an
  empty queue: `a67f3186` draws the walker half a tile on through that gap and the queue-gated
  build holds it on the tile once the render clock reaches the newest snapshot.
- **Two earlier runs the same day**, of 20 and of 30 walks per cell, on a build with the queue
  condition and without the walk back onto the tile. On the uneven link at 60 Hz it stood still
  for 50 ms or more 1.35 and 1.33 times a walk against 0.90 and 0.97, and for 100 ms or more 0.30
  and 0.30 against 0.25 and 0.10; at 30 Hz 0.50 and 0.73 against 0.70 and 0.70, and 0.05 and 0.30
  against 0.40 and 0.20. On the 150 ms link it stood still for 50 ms or more 4 times in 100
  walks, once for 100 ms, against 0 in 100; the run in the table has none in 60.
- **A step every other tick.** `client/e2e/remote-walk.spec.ts` drives a walk whose steps are two
  ticks apart with a same-tile `Idle` row between them, and bounds the longest stand-still
  between the second step and the key's release at 100 ms. `a67f3186` passes it in 10 of 10
  runs. The queue-gated build fails it in 10 of 10: the walker stands still for 117 to 150 ms on
  the first checked tile (133 ms in 8 runs). With that one bound at 200 ms in a scratch copy,
  both of the file's tests pass in 10 of 10 runs each.

Against "no more stand-stills of 50 ms or of 100 ms per walk than `a67f3186`": met for 100 ms in
all eight cells and for 50 ms in seven; not met for 50 ms on the uneven link at 60 Hz, in this
run and in both earlier ones.

## The intent event

The design's intent event is a public SpacetimeDB event table,
`move_intent_event { entity_id, zone_id, seq, accepted_at_ms, queue }`, written when an input is
accepted, so that a watcher learns a step when the server accepts it and not one tick later,
when the tick writes the `character` row. Two things have to hold for it: a per-zone filtered
subscription to an event table has to deliver rows, and the bytes it adds have to fit the
download budget of 20 KB/s per client (`docs/DECISIONS.md`, "The official server is sized for
1,000 concurrent players over 100 zones").

### A per-zone filtered subscription delivers

A scratch module adds the table and writes it from the three intake reducers through one
function ("How to repeat"). A bot on the client's npm SDK connects four times: two walkers, one
in zone 0 and one in zone 1, and two observers, each subscribed to
`SELECT * FROM move_intent_event WHERE zone_id = <its zone>`.

| | Zone 0 observer | Zone 1 observer |
|---|---|---|
| Inputs the server accepted from the walker in its zone | seq 1 to 10, 17, 18 | seq 7 to 16 |
| `on_insert` rows it received | seq 1 to 10, 17, 18 | seq 7 to 16 |
| Rows from the other zone's walker | 0 | 0 |
| Rows in its client cache afterwards | 0 | 0 |
| `on_delete` calls | 0 | 0 |

The observer in zone 0 saw nothing of four inputs the server refused: one with a stale sequence
number (6 again) and three past the queue cap (19 to 21, "queue full"); 11 to 16 were never
sent. The sets are equal, not only the counts. The rows carry the accept time
(`accepted_at_ms`), about 230 ms apart for inputs sent 220 ms apart.

### Bytes per walker

The same bot fills zone 0 to 50 players: two subscribers that stand still, and 48 others of
whom 0 to 48 walk, one `Step` every 200 ms each, out of step with each other (a random phase
and direction each). Both subscribers hold the client's subscriptions (the base set, their own
row, and `character WHERE zone_id = 0`); one of them also holds
`move_intent_event WHERE zone_id = 0`. Each level runs for 30 s after 5 s of walking. The count
is every message the socket delivers after the handshake, compressed as the client asks for it
(gzip), plus the frame header a message of that size carries. The budget's own measurement
reads the stream itself ("The bot").

| Walkers of 50 | Without the event | With the event | Event rows a second | Added by the event | Added per accepted input | Messages a second, without / with |
|---|---|---|---|---|---|---|
| 0 | 189 B/s | 189 B/s | 0.0 | 0 B/s |  | 1.3 / 1.3 |
| 5 | 2,691 B/s | 4,763 B/s | 25.0 | 2,072 B/s | 83.0 B | 5.0 / 29.8 |
| 10 | 3,683 B/s | 7,829 B/s | 50.0 | 4,146 B/s | 83.0 B | 5.0 / 54.4 |
| 15 (first level of the run) | 1,572 B/s | 7,711 B/s | 74.8 | 6,140 B/s | 82.0 B | 5.0 / 72.1 |
| 15 (last level of the run) | 2,094 B/s | 8,270 B/s | 75.0 | 6,176 B/s | 82.4 B | 5.0 / 74.4 |
| 20 | 2,596 B/s | 10,829 B/s | 99.8 | 8,233 B/s | 82.5 B | 5.0 / 92.5 |
| 30 | 2,756 B/s | 15,133 B/s | 149.9 | 12,378 B/s | 82.6 B | 5.0 / 125.5 |
| 40 | 4,379 B/s | 20,668 B/s | 199.8 | 16,290 B/s | 81.5 B | 5.0 / 140.0 |
| 48 | 4,840 B/s | 24,347 B/s | 239.9 | 19,507 B/s | 81.3 B | 5.0 / 176.9 |

No input was refused at any level, and every walker's inputs were accepted at 5.0 a second.

- **Without the event** a zone subscriber's movement download is the tick's one message, five a
  second. Up to 10 walkers it goes out uncompressed (534 bytes a message at 5 walkers, 733 at
  10): about 500 bytes a second for each of 5 walkers and 350 for each of 10. From 15 walkers
  on it is compressed, and each further walker costs 80 to 100 bytes a second on average
  (1,572 and 2,094 B/s at 15, 4,840 B/s at 48).
- **The event adds 81 to 83 bytes for every accepted input**, at every level: 412 bytes a
  second for a walker at five steps a second. An accepted input is one transaction with one
  small row. From 15 walkers on some of them share a WebSocket message (177 messages a second
  for 240 rows at 48 walkers) and the bytes per input stay where they were.
- With nobody walking the subscriber downloads about 0.2 KB/s; the zone's NPC still wanders.

With every walker starting on the same tile and walking the same way, their sends spread evenly
over the tick, in two further runs, and with the commit's own module, which has no event table:

| Walkers of 50 | Without the event | With the event | The commit's own module, no event table |
|---|---|---|---|
| 0 | 208 and 232 B/s | 208 and 232 B/s | 218 B/s |
| 3 | 1,777 B/s | 3,022 B/s |  |
| 5 | 2,688 B/s | 4,760 B/s |  |
| 10 | 3,594 B/s | 7,742 B/s |  |
| 15 | 1,676 B/s | 7,811 B/s | 1,473 B/s |
| 20 | 2,052 B/s | 10,298 B/s |  |
| 30 | 2,755 B/s | 15,088 B/s |  |
| 40 | 3,418 B/s | 19,907 B/s |  |
| 48 | 4,010 and 4,226 B/s | 23,773 and 23,923 B/s | 4,173 B/s |

Out of step, the walkers cost up to 28 % more without the event (4,379 against 3,418 B/s at 40
walkers) and within 6 % with it. A subscriber that does not subscribe to the table shows no
cost from it above the spread between runs: 1,676 against 1,473 B/s at 15 walkers and 4,010
and 4,226 against 4,173 B/s at 48, where two runs of one arrangement give 1,572 and
2,094 B/s.

### Against the budget

The budget's entry names one population: 1,000 clients over 100 zones, one zone filled to 50,
30 % walking. For the subscriber in the full zone that is 15 walkers in its scope.

| Zone of 50 | Without the event | With the event | Of 20,000 B/s |
|---|---|---|---|
| 15 walking (the run of record) | 1,572 and 2,094 B/s | 7,711 and 8,270 B/s | 39 % and 41 % |
| 30 walking | 2,756 B/s | 15,133 B/s | 76 % |
| 40 walking | 4,379 B/s | 20,668 B/s | 103 % |
| 48 walking, the two subscribers standing | 4,840 B/s | 24,347 B/s | 122 % |

At the population the entry names the event holds the budget with more than half of it to
spare. It crosses the budget at about 39 walkers in the subscriber's zone (between 15,133 B/s
at 30 and 20,668 B/s at 40), which is four fifths of a full zone walking at once, each walker
sending five inputs a second. A full zone in which everyone walks is over the budget by a fifth.
The budget is taken as 20,000 bytes a second, the stricter reading of 20 KB/s.

Not in the count: the run of record's other 950 clients, in other zones. Their `character`
rows and their events are filtered out by zone; what reaches this subscriber from them is the
unfiltered public tables of the base set, which change when a player joins or leaves and not
when one walks. A client within four tiles of a warp also subscribes to the zone behind it
(`PREFETCH_TILES`, `client/src/net/worldScope.ts`) and then downloads that zone's walkers as
well; the bot's subscribers hold one zone.

The line below follows that reading of "the population the entry names". The reading postdates
the first byte table, and it is a default the game's owner may overrule: read as a full zone in
which everyone walks, the same numbers give the other answer.

`intent-event: go`

## Confirmed reads

With confirmed reads a subscriber is sent a transaction's rows once the server has made the
transaction durable; without, as soon as it commits. The client's builder calls
`withConfirmedReads` nowhere (`client/src/net/connection.ts`), so its connections carry no
`confirmed` parameter and the server chooses.

Three subscribers, each its own process on the client's npm SDK, hold
`character WHERE zone_id = 0`: one connected with `confirmed=true`, one with `confirmed=false`,
one with no preference. A fourth process walks one character, one `Step` every 200 ms for
120 s. Lateness is the time a row reaches the subscriber's `onUpdate` callback less the row's
`move_started_at_ms`. The stamp is a whole millisecond and the subscribers read one monotonic
clock, so the differences between the arms are exact to the callback and the absolute values
carry up to a millisecond. Three repeats, the arms connected in a different order in each. A
repeat's rows are the walker's 599 steps and the 95 to 109 steps the zone's wandering NPC took
in that time, stamped by the same tick, less the first 15 rows.

A first run, with a load average of 14 in repeat 1 and of 2 and 1 in repeats 2 and 3:

| Repeat | Connected in the order | Rows | On: p50 | On: p95 | On: p99 | Off: p50 | Off: p95 | Off: p99 | No preference: p50 | No preference: p95 | No preference: p99 |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 1 | on, off, no preference | 689 | 8.05 ms | 11.04 ms | 11.77 ms | 4.64 ms | 7.89 ms | 8.19 ms | 8.04 ms | 11.06 ms | 11.81 ms |
| 2 | off, no preference, on | 680 | 6.41 ms | 9.69 ms | 10.19 ms | 3.48 ms | 6.49 ms | 7.06 ms | 6.39 ms | 9.70 ms | 10.13 ms |
| 3 | no preference, on, off | 693 | 7.74 ms | 10.94 ms | 11.55 ms | 4.83 ms | 7.86 ms | 8.15 ms | 7.75 ms | 10.92 ms | 11.54 ms |

The same rows compared one by one (a row's arrival at one subscriber less its arrival at
another), and the gain at the 95th percentile, taken before rounding:

| Repeat | On less off, same row: median | Mean | No preference less off: median | Mean | On less no preference: median | Mean | p95 of off under p95 of no preference | Under p95 of on |
|---|---|---|---|---|---|---|---|---|
| 1 | 2.84 ms | 2.96 ms | 2.83 ms | 2.95 ms | 0.00 ms | 0.01 ms | 3.17 ms | 3.15 ms |
| 2 | 2.92 ms | 3.01 ms | 2.94 ms | 2.99 ms | 0.00 ms | 0.01 ms | 3.21 ms | 3.20 ms |
| 3 | 2.83 ms | 2.90 ms | 2.83 ms | 2.90 ms | 0.00 ms | 0.00 ms | 3.06 ms | 3.08 ms |

A second run of three repeats while the nine browsers of the send-pipeline measurement ran on
the machine (a load average of 25, 13 and 11):

| Repeat | Connected in the order | Rows | On: p50 | On: p95 | On: p99 | Off: p50 | Off: p95 | Off: p99 | No preference: p50 | No preference: p95 | No preference: p99 |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 1 | on, off, no preference | 679 | 10.00 ms | 15.10 ms | 23.00 ms | 7.13 ms | 9.90 ms | 12.62 ms | 9.99 ms | 15.00 ms | 22.90 ms |
| 2 | off, no preference, on | 680 | 7.45 ms | 11.65 ms | 17.63 ms | 4.20 ms | 8.17 ms | 8.67 ms | 7.44 ms | 11.78 ms | 17.09 ms |
| 3 | no preference, on, off | 680 | 9.89 ms | 14.14 ms | 19.58 ms | 5.82 ms | 9.24 ms | 10.79 ms | 9.90 ms | 14.28 ms | 18.80 ms |

| Repeat | On less off, same row: median | Mean | No preference less off: median | Mean | On less no preference: median | Mean | p95 of off under p95 of no preference | Under p95 of on |
|---|---|---|---|---|---|---|---|---|
| 1 | 3.09 ms | 3.53 ms | 3.11 ms | 3.53 ms | 0.00 ms | 0.00 ms | 5.09 ms | 5.19 ms |
| 2 | 3.18 ms | 3.48 ms | 3.17 ms | 3.48 ms | 0.00 ms | 0.00 ms | 3.61 ms | 3.48 ms |
| 3 | 3.33 ms | 3.68 ms | 3.31 ms | 3.66 ms | 0.00 ms | 0.03 ms | 5.04 ms | 4.91 ms |

Pooled over each run's three repeats:

| Run | Subscriber | Rows | p50 | p95 | p99 |
|---|---|---|---|---|---|
| First | On | 2,062 | 7.28 ms | 10.78 ms | 11.48 ms |
| First | Off | 2,062 | 4.40 ms | 7.77 ms | 8.10 ms |
| First | No preference | 2,062 | 7.27 ms | 10.78 ms | 11.42 ms |
| Second, beside nine browsers | On | 2,039 | 9.33 ms | 13.96 ms | 19.58 ms |
| Second, beside nine browsers | Off | 2,039 | 5.70 ms | 9.60 ms | 11.99 ms |
| Second, beside nine browsers | No preference | 2,039 | 9.31 ms | 13.78 ms | 19.79 ms |

A connection that states no preference gets confirmed reads on this server: its rows arrive with
the `confirmed=true` subscriber's, a median of 0.00 ms apart in all six repeats. The two
comparisons therefore agree. Against the connection the client opens today, confirmed reads off
is 3.1 to 3.2 ms earlier at the 95th percentile in the first run and 3.6 to 5.1 ms earlier in
the second, beside the browsers; row for row it is 2.8 to 3.3 ms earlier at the median.

The same in the two-browser rig, the watcher's page opened with confirmed reads on, off and not
stated (a local link, 60 Hz, 20 held walks each):

| Watcher's connection | Row reaches B after its stamp: median | p95 | Gap in the held walk: mean |
|---|---|---|---|
| Confirmed reads on | 12.7 ms | 17.9 ms | 188 ms |
| Confirmed reads off | 9.1 ms | 14.2 ms | 185 ms |
| No preference | 12.3 ms | 22.9 ms | 191 ms |

The rows arrive 3.2 to 3.6 ms earlier at the median, and the drawn gap is 3 to 6 ms smaller.
Twenty walks do not separate a difference of that size from the spread between walks: the walks'
own means range over 20 ms and more in each arm, and two runs of the no-preference arm differ by
2 ms (191 ms here, 189 ms in the table of the held walk).

The gate is the 95th percentile with confirmed reads off at least 1 ms under that of the
client's own connection, in every repeat. It holds in all six. The line is about lateness only:
what confirmed reads protect is not measured here ("Not measured").

`confirmed-reads-off: go`

## How to repeat

Everything ran from scratch worktrees of the commit. Neither the probe, the module change nor
the bot is in the repository; this section is what there is to rebuild them from.

### Server

```sh
spacetime start --data-dir "$SCRATCH/data" --listen-addr 127.0.0.1:3751
```

One host for the browsers and a second, on its own port and data directory, for the bot. The
e2e global setup publishes the module to `VITE_STDB_DB` with `--delete-data`
(`docs/send-pipeline-depth.md`, "Server and database"); the bot's databases are published with
`spacetime publish --delete-data` from the built wasm.

### The two-browser probe

The send-pipeline probe (`docs/send-pipeline-depth.md`, "The probe") with these differences:

- Both contexts' sockets go through the delay route, and both pages run the frame-rate switch.
- The viewport is 480 × 270, as in the third-input runs of the send-pipeline probe.
- B's row log is one statement at the top of `ingestChar` in `client/src/net/connection.ts`:

  ```ts
  ((globalThis as { __lat?: (number | string)[][] }).__lat ??= []).push([
    Number(row.entityId), Number(row.moveStartedAtMs),
    performance.timeOrigin + performance.now(), performance.now(),
    row.tileX, row.tileY, row.action.tag,
  ]);
  ```

- A press or a walk starts once B has drawn the walker at rest on its tile; the recorders stop
  three steps after B has drawn it at rest on its last tile.
- For the confirmed-reads comparison in the browser, the scratch client's connection builder
  calls `withConfirmedReads(true)` or `withConfirmedReads(false)` when the page's URL carries
  `?cr=on` or `?cr=off`, and makes no call otherwise.

### The scratch module

```rust
// server-module/src/schema.rs
#[spacetimedb::table(accessor = move_intent_event, public, event)]
pub struct MoveIntentEvent {
    pub entity_id: u64,
    #[index(btree)]
    pub zone_id: u32,
    pub seq: u64,
    pub accepted_at_ms: i64,
    pub queue: Vec<MoveInput>,
}

// server-module/src/movement.rs: enqueue_move, set_move and clear_queue call
// write_intent(ctx, intent) in place of ctx.db.move_intent().entity_id().update(intent)
fn write_intent(ctx: &ReducerContext, intent: MoveIntent) {
    if let Some(ch) = ctx.db.character().entity_id().find(intent.entity_id) {
        ctx.db.move_intent_event().insert(MoveIntentEvent {
            entity_id: intent.entity_id,
            zone_id: ch.zone_id,
            seq: intent.last_input_seq,
            accepted_at_ms: now_ms(ctx),
            queue: intent.queue.clone(),
        });
    }
    ctx.db.move_intent().entity_id().update(intent);
}
```

It reads the character row for the zone on every accepted input. The module is built with the
`dev_reducers` feature, as the e2e module is, and the bot's bindings are generated from its wasm
(`spacetime generate --lang typescript`).

### The bot

A Node 24 script bundled with esbuild against the client's `node_modules`, so it runs the SDK
the client runs: `DbConnection.builder().withUri(...).withDatabaseName(...)`, v3 BSATN, gzip
left as the builder defaults it.

- **Bytes.** `globalThis.WebSocket` is replaced by a subclass that counts, per socket, each
  incoming message's payload plus the frame header a message of that size carries (2 bytes, 4
  from 126 bytes of payload, 10 from 65,536; server frames are unmasked). It does not read the
  wire: ping frames and the TCP and IP headers are not in the count. The load driver
  (`sim-harness/src/bin/mr_load_driver.rs`) counts every byte it reads after the handshake, so
  its figure also holds the server's ping frames.
- **A player** is `join_game` with an alphanumeric name, then `enqueue_move` with a `Step` and
  the next sequence number. Walkers walk zone 0's row 1 between x = 2 and x = 7.
- **Zone 1** is reached by walking down column 1 through the warp at (1, 5), then two tiles
  further south: (1, 5) of zone 1 is the warp back.
- **Lateness** uses `process.hrtime.bigint()` in every process, the same monotonic clock, and
  one process's offset to the wall clock for the absolute values.

## Not measured

- **The time B schedules a step for.** The client has no such value; the frame B first moves
  stands in for it.
- **How much sooner the intent event reaches a watcher than the `character` row.** The gate is
  that it is delivered and what it costs. No client draws from it.
- **A watcher's view of either third-input build** of `docs/send-pipeline-depth.md`. Those runs
  measure the walker alone.
- **What puts one walk in 20 about 115 ms further behind** at 60 Hz.
- **A queued input that is not a step along the walk.** A row that publishes a queued turn or a
  step into a wall continues the walk as a queued step does; the rig's walker only walks straight.
- **A link that loses or reorders messages**, a link whose two directions differ, and two
  players on different links. The delay route does none of these.
- **Two machines.** Both browsers and the server share one machine and one clock; no clock
  offset between players is in any number here.
- **The event's bytes for `set_move` and `clear_queue`.** The bot sends `enqueue_move` only.
- **The rest of the budget's population.** The bot fills one zone of 50; the other 950 clients
  are absent, so the server is idle apart from that zone.
- **What a client has drawn when a server without confirmed reads loses a transaction.** The
  runs measure the delay confirmed reads add, not what they protect.
