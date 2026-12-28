# The remote timeline: how late a watcher's screen shows a walker

**What this records.** How far a second player's screen runs behind a walker's own screen in the
build each section names (`Tick` and the ack-paced sender where a section names no other),
measured with a two-browser rig that later changes are compared against; what
that screen draws through a turn, a stop, a stalled uplink and a zone of fifteen walkers; and
two gates for changing it: a public intent event, and confirmed reads. The probes, the bots,
the per-input event table of "A per-zone filtered subscription delivers" and the `Accept` build
of "Move events: measured, in use" are scratch builds ("How to repeat"). The module's own
`move_event` table ships, and the module publishes a row for each change of input.

The build now has one server rule, one sender and one renderer: the module applies each input when
it accepts it, the client sends a held walk's steps at the end of the own slide, and every remote
is drawn by its watcher on the server clock ("The watcher"). The `Tick` mode, the ack-paced
sender, the adaptive delay, the `clock` playback and the flags `VITE_MR_MOVE_SENDER`,
`VITE_MR_REMOTE_PLAYBACK` and `VITE_MR_REMOTE_WATCHER` are deleted. A section that names them
records a build as it stood on the section's date, and its figures are true of that build.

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
- A walker that stops on open ground is drawn up to half a tile past its last tile and slides
  back, in every such walk on every link (84 of 84, half a tile in 83). A walker that stops
  against a wall is not (0 of 76).
- A per-zone filtered subscription to a public event table delivers `on_insert` rows on
  SpacetimeDB 2.16.1, and a subscriber in a zone of 50 with 15 walking downloads 7.7 to 8.3 KB a
  second with the event against 1.6 to 2.1 KB without it. The 20 KB/s budget is crossed at
  about 39 walkers in the zone.
- Rows reach a subscriber 3.1 to 3.2 ms sooner at the 95th percentile with confirmed reads off,
  and 3.6 to 5.1 ms sooner with nine browsers busy on the machine. A connection that states no
  preference, which is what the client opens, gets confirmed reads.
- Run again at commit `270d9722`, the press from rest and the held walk give every cell's mean
  first pixel within 14 ms of the table here, an overshoot in 160 of 160 walks that end on open
  ground, and no stand-still on the even links ("The baseline, repeated").
- In a walk of 20 steps with one turn, B first moves the walker 160 to 167 ms after the keydown
  on a local link, 361 to 369 ms with 100 ms each way, 467 to 473 ms with 150 ms and 821 to
  834 ms with 250 ms. On the links up to 150 ms that is 29 to 37 ms later than a press from
  rest: B's delay stands at 228 to 230 ms when the key goes down, because its jitter estimate
  keeps what the walk before left in it.
- B first draws a turn 567 to 581 ms after the turn's keydown on a local link, and A's own
  screen 415 to 432 ms after it: the server turns the walker in place on the corner for one
  tick. B draws the walker at rest 772 to 790 ms after the release on a local link, and A's own
  screen 122 to 135 ms after it.
- Every stop on open ground recoils on B, by half a tile, on every link: 2,393 of 2,393 walks.
  Two of the 2,393 turns recoil. One walk has a stand-still on B that A's own screen does not
  have.
- With 250 ms each way the walker itself moves at about half speed: its own screen draws a
  straight step in 383 to 400 ms at the median.
- When the walker's uplink freezes for 1 s or 2.5 s with the key held, B draws the walker moving
  for 765 to 794 ms more, half a tile past the tile of its last row and back, in every walk, and
  moving again 139 to 150 ms after the uplink thaws. In the build measured a release sent
  nothing, so a freeze that starts at the release changes what B draws in 6 of 200 walks, those
  whose last step was still on its way. Since `wr261204-w` a release sends `release_move`
  ("A release is sent").
- With fifteen walkers in the zone the watcher's delay is the same for all of them, a median of
  206 to 207 ms. One walker with an uplink of 40 to 120 ms raises it for all fifteen, to 218 to
  222 ms. The zone commits 5.0 times a second, one message of fifteen rows each.
- With a release sent and the continued walk gated on `character.held` (`wr261204-w`), no stop on
  open ground on the local, 100, 150 or 250 ms links is drawn past its last tile (0 of 1,600),
  and B draws the walker at rest 351 to 559 ms after the release on the even links up to 150 ms,
  against 772 to 988 ms. Stand-stills a walk are the base's own on the same rig at the same time
  (1.013 against 1.016 of 50 ms or more, 0.792 against 0.794 of 100 ms or more; "A release is
  sent").
- The build sends a held walk's steps at the end of the own slide, to a server that applies
  each step when it accepts it ("The cadence sender: measured, in use"). With both, B draws no
  walk of 1,900 past its corner and the server refuses none of their inputs; on the links of 40
  to 120 ms and 20 to 140 ms B is shown 1.23 to 1.83 stand-stills of 100 ms or more a walk
  against 0.35 to 0.40 under `Tick` and the ack-paced sender, a cost the game owner accepted
  (decision issue monster-realm#977).

- The module publishes a `move_event` row for each change in a character's input, as the build
  applies each input when it accepts it ("Move events: measured, in use"). On a scratch build
  of that module, a subscriber in a zone of 50 downloads 3.8 to 3.9 KB/s
  with 15 walking and 10.5 to 10.7 KB/s with 48, each walker turning back once a second; 48
  tap-walking bots cost it 27.6 KB/s.
- The watcher (`remoteTimeline.ts`), run overnight on the rig with its flag on ("The overnight
  run"), draws no recoil at the 2,400 stops and 2,400 turns of the walk with a turn on any link,
  and holds `Delta` under its bound. B's first pixel is the link's two delays and 50 ms after the
  keydown on an even link at 60 Hz, 5 to 10 ms over the bound set for it with the key fired at a
  fixed phase of the frame, and 16 to 55 ms over on the uneven links; excess stand-stills are over
  their bound in nine of the ten walk-with-a-turn cells that have one.
- The A/B night ("The A/B night: three renderers on the rig's rows") ran every rig row with the watcher off, the first night's watcher and the
  watcher at head. Its verdict does not favour the watcher at head: a remote's start is 9.5 to
  13.5 ms later than the first night's watcher's. On walk-backs and pauses it is level with or
  better than both on the links up to 150 ms each way and the uneven links, outside the exceptions
  that section names, and the operator ruled it on (movement design ruling M11): the watcher draws
  remotes by default. Every arm draws a remote's door crossing early, and every arm's clock is more
  than a frame behind in some walks on the uneven links, which the operator accepted until it is
  fixed (the next two bullets).
- The clock's offset takes every update's write stamp and holds the best of 60 s ("The clock's
  offset: every update's stamp, and the 60 s best"). Replayed over the A/B night's message logs it
  is within a frame in every frame of every walk of every arm.
- The confirmation night ("The confirmation night") ran every rig row on the build with a remote's
  zone change on the watcher's timeline and that offset, paired walk for walk with the A/B night's
  watcher at head. The clock is within a frame in every frame held to its bound, where 58 walks of
  the A/B night's were beyond it. No comparison of excess stand-stills and recoils is worse. No
  walk of the door rows with a last frame ends off the door tile on the watcher's screen, and the
  door walk's arrival stand is under 50 ms in every walk on the even links. The door walk's first
  pixel is 183.6 to 239.5 ms later a pool of links, which the operator's ruling attributes to the
  arrival being drawn when its door step ends; with the door rows left out, as that ruling reads
  the bound, the first pixel is within it. The compressed-move bound is not met in six cells at
  60 Hz.
- The watcher draws remotes with an 80 ms flat buffer, the operator's ruling on the replay's
  candidate buffers, and a night on that build ("The 80 ms buffer") is paired walk for walk with
  the confirmation night, whose build drew with 20 ms (the builds also differ by the server's
  leave event and the other changes merged between them; the comparison is of the builds). No
  comparison of excess stand-stills and
  recoils is worse, and with 250 ms each way recoils are 10.38 and 12.18 per 100 stops lower at
  60 and 30 Hz. A remote's first pixel is 58.1 to 60.5 ms later a pool of links and rate, its
  paired interval's lower end at most 59.7 ms against a bound of 65 ms. The door bounds and the
  clock's bound hold, as in the confirmation night. Outside those comparisons, with 250 ms each
  way, a walk with a turn's longest stand is 44.8 and 20.5 ms longer at the mean and is over
  450 ms (a line drawn after the figures were seen) in 27 and 37 of 200 walks at 60 and 30 Hz,
  where the confirmation night has 0 and 13; on the link of 20 to 140 ms it is over 450 ms in 11
  and 18 (the confirmation night 1 and 1), each of them a walk in which the watcher also places
  the walker. No comparison the night is judged on reads how long a stand lasts. On the even
  links at 30 Hz the
  watcher places the walker in 71 of 360 walks of the door and encounter rows, where the
  confirmation night has none, and 1.65 points more of a walk's straight moves are drawn
  compressed. The compressed-move bound is not met in eight cells, five of which the
  confirmation night met.
- The build with the move queue, the ack-paced sender and the ring renderer deleted has a night of
  its own ("The deletion's night"), paired walk for walk with the 80 ms night and read while it was
  still walking, at 66 of its 94 cell groups (it stopped at 68), by the operator's answer in
  decision issue <https://github.com/mdrewt/monster-realm/issues/1089>. No comparison of excess
  stand-stills and recoils is worse. A remote's first pixel differs by −0.95 to 2.48 ms a pool of
  links and rate. The compressed-move bound is not met in ten cells where the 80 ms night misses
  eight, and by row the compressed share differs by −1.25 to 1.00 points with no interval wholly
  above zero. A press's first pixel and the tap-turn's wait are over their bounds as on the 80 ms
  night, and are held to that night by the bound that section states. Not walked when read: the
  encounter rows and the crowd. Walked in part: the door walk and the door rows. The walker's own
  pause before a door step reads 9.5 ms and 9.4 ms longer on `door:after6` and `door:turn`, where
  no criterion bounds it; m.6 bounds it on the encounter rows.
- `DELTA_PERCENTILE` is kept at 95 by the pilot of "The overnight run": P75 and P90 lower the 95th-percentile
  first pixel by 10 ms or more on four and on two of the six jittery links, and the rule asks for
  all six.

`intent-event: go`

`confirmed-reads-off: go`

Measured on 2026-12-05 (UTC) at commit `5d4a109c`, on the game owner's own machine: an AMD
Ryzen 9 9950X (32 logical CPUs) running Linux 6.18 under WSL2, with SpacetimeDB 2.16.1 started
as `spacetime start --data-dir <scratch>` so the commit log is on disk (ext4 inside the WSL2
volume), listening on loopback. `STEP_MS` is 200 ms.

"The baseline, repeated" was measured on the same day and machine at commit `270d9722`. "A walk
with a turn", "A stalled uplink" and "Fifteen walkers and one watcher" were measured at that
commit with `__game().why(id)` added (`client/src/shell/devHooks.ts`,
`client/src/render/renderResolver.ts`), which reports how the resolver drew a remote and changes
no drawn position.

"A release is sent" was measured on 2026-12-06 (UTC) on the same machine at the slice's commit
`9ea794a0` and its base `38d570aa`.

"Move events: measured, in use" was measured on 2026-12-11 on the same machine with the
module at commit `ae744f0b`.

"The overnight run" was measured on 2026-12-14 (UTC) on the same machine at commit `ca510a9d`,
by the runner of that commit (`docs/net-experiment.md`, "The first night").

## The rig

Two browser contexts in one headless Chromium (Playwright, the vite dev client, the prediction
wasm from `just wasm`, a 480 × 270 viewport). A is the walker. B is the watcher and stands at
(2, 5) of zone 1; A walks row 7 of that zone, which has no grass and no warp: plain ground from
x = 1 to x = 21 and sand, an encounter tile, from x = 22 to x = 29. Both pages read the same
machine clock: every time below is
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

What the rig does not log: the time B's interpolation schedules a step for. The client had no
such value in the builds measured here (a step was drawn from the row buffer through an adaptive
delay, since deleted); the frame B first moves is logged in its place.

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

### Measures on any path of the mix

The first night's runner (commit `ca510a9d`) walked paths with any number of turns,
reversals, a pause or a bump. Each measure of the percentile table is defined here for such a
path, with the walks that count for it. A tile is 32 px. On the walk with a turn each gives the
figure "What is measured in a walk with a turn" defines, with two additions named below (the
per-stop flag beside the run count, and the leg rule).

No measure counts a warm-up walk or a walk recorded `off_plan`; "counts" below adds to that.

- **The path** is the planned one: a start tile and legs, each a direction and a number of
  tiles. A corner is the tile where one leg ends and the next begins. **Progress** is distance
  along the path, in tiles: the legs before the current one, plus the drawn position's
  coordinate along the current leg from its start. A position off the leg's line is read by
  that coordinate alone.
- **Which leg a frame is on.** A page's frames are read in order, starting on the first leg. At
  a 90° turn the walk moves on to the next leg at the first frame that draws the walker one
  pixel or more off the incoming leg's line toward the next leg. At a reversal the two legs
  share a line; the walk moves on at the frame of the furthest drawn point along the incoming
  leg, taken over the frames from the turn's keydown to the first frame drawn at or behind the
  next corner (or the path's end). A reversal's second leg is therefore not a backward run.
- **First pixel.** From the first keydown to B's first frame with the walker one pixel or more
  off its rest tile. *Counts:* walks that start facing their first direction from rest and are
  not a `bump`. A walk that turns in place first (`turn-walk`) is reported apart, as "turn, then
  first pixel".
- **Overshoot at the stop.** How far past the last tile, along the last leg, B draws the walker
  at its furthest, in pixels; 1 px or more is an overshoot. *Counts:* walks that are not a
  `bump`. The measured stop of a walk is its last.
- **Recoil at the stop.** A run of consecutive frames of B that draw the walker moving backward
  along the last leg, after the last key release. A row holds the number of such runs of 3 px
  or more and of a quarter tile (8 px) or more, and the longest. The rig's tables give runs per
  100 stops, as before. The percentile choice pairs walks on a flag: the stop has a run of 3 px
  or more, or has none. *Counts:* as the overshoot.
- **Settle-back.** The backward drawn movement along the last leg after the furthest drawn
  point, in pixels. *Counts:* as the overshoot.
- **Release to rest.** From the last key release to the first frame of the run of frames that
  lasts to the end of the recording on one drawn position, on B and on A's own screen. *Counts:*
  every walk; a table gives it by class.
- **Turn overshoot.** For each corner: how far past the corner, along the incoming leg, B draws
  the walker at its furthest; 1 px or more is an overshoot. **Turn recoil:** a run of frames
  drawn moving backward along the incoming leg, after the turn's keydown and while the walker
  is on that leg, of 3 px or more and of 8 px or more. At a reversal the leg rule ends the
  incoming leg at the furthest point, so its turn recoils are the backward runs before that
  point. Both are per 100 turns, and a table gives 90° and 180° turns apart. *Counts:* every
  turn made at a walk. A turn in place before the first step is not a turn of the path.
- **Interior-stop recoil.** At the stop inside a `stop-go` walk: a backward run of 3 px or more
  among B's frames from the interior release to B's first frame more than one tile beyond the
  stop tile, per 100 interior stops. *Counts:* interior stops of the `stop-go-real` regime;
  those of the quick regime are reported apart. For either regime the row says whether the
  server published the stop: B received two or more `StopReleased` move events of the walker
  in the walk, the interior stop's and the last stop's.
- **Stand-still.** A run of a page's frames on one drawn position, of 50 ms or more and of
  100 ms or more, inside that page's **window**: from its first frame with progress above one
  tile to its first frame whose progress reaches the path's length, leaving out the frames
  drawn within one pixel of an interior stop's tile. The **excess** is B's count less the count
  over A's frames of its own avatar in A's window, and 0 where A's is greater. Reported per walk
  and per 100 **window tiles** (the path's length less one tile). *Counts:* walks of two tiles
  or more that are not a `bump`.
- **Slews and placed steps.** The times B's branch (`__game().why(id).branch`) changes to
  `slew`, and to `place`, from the first keydown to rest: two counts per walk. *Counts:* every
  walk.
- **Compressed moves.** A drawn move is the time from B's first frame with progress above n
  tiles to its first frame above n + 1. A straight move (not the walk's first or last, and not
  one that starts or ends on a corner or an interior stop) is compressed when it lasts 180 ms
  or less. A row holds the walk's straight moves and how many are compressed. *Counts:* every
  walk with a straight move.
- **`Delta`** is `why(id).watcher.deltaMs` at B's frame of the first keydown: the table's median
  and 95th percentile are over a cell's walks. The row also holds its median over the walk's
  frames. **The clock's error** is the largest distance, over the walk's frames of B, between
  `clock().offsetMs` and `Date.now() − performance.now()` read in the same frame. *Counts:*
  every walk.
- **A long frame.** Two consecutive frames of a page's recording more than one and a half
  nominal frames apart. A row counts A's and B's, and holds each page's median frame interval.
- **Replay lateness.** For each message a lane delivers in the walk, the time from its scheduled
  delivery to its delivery. A row holds the number of messages, the largest lateness, and a
  histogram, from which a percentile over messages is read to a bin's width.

The gated counts of the percentile choice (y3.3 (a)) are the overshoot at the stop, the flag of
a 3 px recoil at the stop, and the excess stand-stills of 50 ms or more.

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
B's delay was adaptive and grew with the jitter it measured (`adaptiveInterpDelayMs`, deleted).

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
B's earliest step starts are 9 and 10 ms before the stamp of the row that carries the tile: B
drew a walker on a straight walk up to half a tile past its newest tile while no row had come
(`continueWalk`, deleted).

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

The overshoot is the walk's end. B draws a walker on a straight walk on past its newest tile, up
to half a tile (`CONTINUE_MAX_TILES`) and only onto ground it can walk on, until the row that
says it has stopped arrives; then it slides the walker back. Every walk that ended on open
ground did this, on every link, 84 of 84, and none of the 76 that ended against the wall did.
One of the 84 overshoots was 0.35 tile; the others were 0.50.

On the uneven link B stands still for 50 ms or more about once a walk, and for 100 ms or more
0.5 times a walk at 60 Hz and 0.1 times at 30 Hz.

## The baseline, repeated

The two protocols above, run again at commit `270d9722` through the extended probe ("The extended
probe" under "How to repeat"): 50 presses and 40 walks a cell, each measure taken as "What is
measured" defines it. The recorded mean is the one in "From rest" above.

| Added delay each way | Rate | Presses | Recorded mean | This run: mean | Difference | p95 | Worst | Best |
|---|---|---|---|---|---|---|---|---|
| none | 60 Hz | 50 of 50 | 132 ms | 131 ms | −1.4 ms | 212 ms | 236 ms | 27 ms |
| none | 30 Hz | 50 of 50 | 141 ms | 135 ms | −6.2 ms | 227 ms | 272 ms | 36 ms |
| 100 ms | 60 Hz | 50 of 50 | 333 ms | 328 ms | −4.8 ms | 413 ms | 433 ms | 226 ms |
| 100 ms | 30 Hz | 50 of 50 | 336 ms | 335 ms | −0.8 ms | 435 ms | 469 ms | 227 ms |
| 150 ms | 60 Hz | 50 of 50 | 431 ms | 430 ms | −0.8 ms | 518 ms | 619 ms | 317 ms |
| 150 ms | 30 Hz | 50 of 50 | 448 ms | 441 ms | −7.3 ms | 534 ms | 544 ms | 340 ms |
| 40 to 120 ms | 60 Hz | 50 of 50 | 384 ms | 378 ms | −5.7 ms | 528 ms | 529 ms | 217 ms |
| 40 to 120 ms | 30 Hz | 50 of 50 | 384 ms | 370 ms | −13.8 ms | 467 ms | 529 ms | 227 ms |

Every cell's mean is within 14 ms of the recorded one, and all eight are below it, by 0.8 to
13.8 ms. Every press moved the walker on B, and B had no frame longer than one and a half times
its nominal length in any press or walk.

| Added delay each way | Rate | Walks | Stand-stills of 50 ms or more: count | Per walk | Of 100 ms or more: count | Per walk | Longest | Overshoot: open ground | At a wall | Furthest overshoot | Tiles a second, A / B |
|---|---|---|---|---|---|---|---|---|---|---|---|
| none | 60 Hz | 40 | 0 | 0.00 | 0 | 0.00 | 0 ms | 20 of 20 | 0 of 20 | 0.50 tile | 5.00 / 5.00 |
| none | 30 Hz | 40 | 0 | 0.00 | 0 | 0.00 | 0 ms | 20 of 20 | 0 of 20 | 0.50 tile | 5.00 / 5.00 |
| 100 ms | 60 Hz | 40 | 0 | 0.00 | 0 | 0.00 | 0 ms | 20 of 20 | 0 of 20 | 0.50 tile | 5.00 / 5.00 |
| 100 ms | 30 Hz | 40 | 0 | 0.00 | 0 | 0.00 | 0 ms | 20 of 20 | 0 of 20 | 0.50 tile | 5.00 / 5.00 |
| 150 ms | 60 Hz | 40 | 0 | 0.00 | 0 | 0.00 | 0 ms | 20 of 20 | 0 of 20 | 0.50 tile | 5.00 / 5.00 |
| 150 ms | 30 Hz | 40 | 0 | 0.00 | 0 | 0.00 | 0 ms | 20 of 20 | 0 of 20 | 0.50 tile | 5.00 / 5.00 |
| 40 to 120 ms | 60 Hz | 40 | 42 | 1.05 | 17 | 0.42 | 150 ms | 20 of 20 | 0 of 20 | 0.50 tile | 4.35 / 4.40 |
| 40 to 120 ms | 30 Hz | 40 | 33 | 0.82 | 12 | 0.30 | 133 ms | 20 of 20 | 0 of 20 | 0.50 tile | 4.29 / 4.33 |

The even links have no stand-still of 50 ms in their 240 walks. The uneven link has 1.05 a walk
at 60 Hz and 0.82 at 30 Hz, against 1.0 and 0.9 above. Every walk that ended on open ground was
drawn past its last tile, 160 of 160, and none of the 160 that ended against the wall was. One
overshoot was 0.49 tile, in a walk on the uneven link that ran one tile on, onto the sand; the
other 159 were 0.50.

## A walk with a turn

A second protocol: a walk of 20 steps with one turn, on the four links above and two more, with
200 walks to a cell. The numbers of this section, of "A stalled uplink" and of "Fifteen walkers
and one watcher" are what a change to movement is compared against.

- **The path.** An L through the corner (18, 7) of zone 1. An "out" walk starts at (2, 7), goes
  16 steps east and 4 north, and ends at (18, 3). A "back" walk starts at (18, 2), goes 5 steps
  south and 15 west, and ends at (3, 7). A cell alternates the two, 100 of each. Both ends are
  open ground with open ground beyond them. Between walks A goes to the next start a step at a
  time through `__game().step(dir)`, on a route that keeps off grass, sand, the warp and the
  tiles in front of the shopkeeper.
- **The start.** A turns in place to face its first direction, with two taps or more, so its
  round-trip estimate is fresh. B then draws it at rest on the start tile for four steps plus an
  offset that sweeps one tick over the cell, and the first key goes down.
- **The turn.** The page itself changes keys: in the frame of A that first reads its predicted
  tile on the corner, it dispatches the keydown of the second direction and the keyup of the
  first. The change has no round trip through the test runner.
- **The release.** Once A's predicted tile is the 20th, the rig waits a time drawn uniformly
  from 0 to 200 ms and releases the key, so the release falls at a random phase of a step. A
  walk has 20 or 21 steps.
- **Links.** The four of "The rig", "250 ms" each way, and "20 to 140 ms", drawn per message as
  "40 to 120 ms" is.
- **Cells.** One link at one frame rate. Each cell is its own Playwright process with its own
  vite server and its own database on the one SpacetimeDB host, and the twelve cells run side by
  side.
- **Per frame** A also records its predicted tile, its authoritative tile and its count of
  inputs sent. B also records what `__game().why(id)` reports for the walker: the delay in use
  and the branch that set the drawn position (`whyRemote`, `client/src/render/renderResolver.ts`).
- **Refusals.** The scratch client logs each input the server refuses with the reducer's error
  text, which is the named cause in the tables.

### What is measured in a walk with a turn

A tile is 32 px.

- **First pixel.** As in "What is measured", from the keydown of the walk's first key.
- **The turn.** From the keydown of the second direction to the first frame that draws the
  walker one pixel or more along the second leg, on B and on A's own screen.
- **Release to rest.** From the key release to the first frame of the run of frames that lasts
  to the end of the recording and has one unchanged drawn position, on B and on A's own screen.
  The recorders stop three steps after B has drawn the walker at rest on its last tile.
- **Stand-still.** As in "What is measured": a run of frames on one drawn position, between the
  first frame more than one tile into the walk and the first frame on the last tile, counted
  from 50 ms and from 100 ms. The raw count is B's. "A's own screen" is the same count over A's
  frames of its own avatar. The **excess** is B's count less A's own in the same walk, and 0
  where A's own is the greater; a cell's excess is the sum over its walks.
- **Recoil.** A run of consecutive frames of B in which the walker is drawn moving backward
  along a leg of the path, counted when the run covers 3 px or more and counted again when it
  covers a quarter tile (8 px) or more. A recoil at the stop is a backward run along the second
  leg after the key release, per 100 stops. A recoil at the turn is a backward run along the
  first leg after the turn's keydown, per 100 turns. A backward run anywhere else is counted
  apart, per 100 walks. "Largest" is the longest run, in tiles.
- **The drawn duration of a move.** A step lasts from the first frame that draws the walker more
  than n tiles along the path to the first frame that draws it more than n + 1 tiles along. The
  straight steps are the second step to the last but one, without the two at the corner. The
  step into the corner ends at the first frame that draws the walker off the corner along the
  second leg, so it holds the time the walker is drawn standing on the corner. The step out of
  the corner is the first step of the second leg. The stop lasts from the frame of the walker's
  furthest drawn point to rest.
- **The delay in use** and **the branch** are read at every frame of B from the first keydown to
  rest.
- **A long frame.** A walk has one when two consecutive frames of its recording are more than
  one and a half nominal frames apart.

### From rest, the turn and the stop

| Added delay each way | Rate | Walks | Keydown to B's first pixel: mean | p95 | Worst | The delay in use at the keydown: mean | Turn press to B's first pixel in the new direction: mean | p95 | On A's own screen: mean | Release to B at rest: mean | p95 | On A's own screen: mean |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| none | 60 Hz | 200 | 160 ms | 257 ms | 411 ms | 230 ms | 581 ms | 599 ms | 415 ms | 790 ms | 876 ms | 122 ms |
| none | 30 Hz | 200 | 167 ms | 270 ms | 386 ms | 228 ms | 567 ms | 582 ms | 432 ms | 772 ms | 869 ms | 135 ms |
| 100 ms | 60 Hz | 200 | 361 ms | 453 ms | 572 ms | 228 ms | 780 ms | 783 ms | 416 ms | 982 ms | 1,076 ms | 118 ms |
| 100 ms | 30 Hz | 200 | 369 ms | 471 ms | 546 ms | 228 ms | 761 ms | 782 ms | 432 ms | 976 ms | 1,076 ms | 147 ms |
| 150 ms | 60 Hz | 200 | 467 ms | 572 ms | 656 ms | 229 ms | 783 ms | 799 ms | 416 ms | 988 ms | 1,072 ms | 120 ms |
| 150 ms | 30 Hz | 200 | 473 ms | 576 ms | 743 ms | 230 ms | 774 ms | 799 ms | 438 ms | 978 ms | 1,090 ms | 139 ms |
| 250 ms | 60 Hz | 200 | 821 ms | 915 ms | 977 ms | 407 ms | 1,283 ms | 1,383 ms | 617 ms | 1,163 ms | 1,260 ms | 100 ms |
| 250 ms | 30 Hz | 200 | 834 ms | 934 ms | 1,058 ms | 408 ms | 1,250 ms | 1,383 ms | 632 ms | 1,143 ms | 1,254 ms | 115 ms |
| 40 to 120 ms | 60 Hz | 200 | 407 ms | 539 ms | 635 ms | 316 ms | 727 ms | 899 ms | 401 ms | 915 ms | 1,054 ms | 116 ms |
| 40 to 120 ms | 30 Hz | 198 | 421 ms | 536 ms | 676 ms | 323 ms | 724 ms | 915 ms | 442 ms | 909 ms | 1,056 ms | 127 ms |
| 20 to 140 ms | 60 Hz | 200 | 441 ms | 587 ms | 626 ms | 352 ms | 748 ms | 933 ms | 396 ms | 907 ms | 1,078 ms | 109 ms |
| 20 to 140 ms | 30 Hz | 195 | 460 ms | 582 ms | 663 ms | 369 ms | 740 ms | 915 ms | 432 ms | 885 ms | 1,056 ms | 126 ms |

On the even links up to 150 ms B first moves the walker 29 to 37 ms later than in a press from
rest ("The baseline, repeated"): 160 against 131 ms on a local link at 60 Hz, 361 against 328 ms
with 100 ms each way, 467 against 430 ms with 150 ms. The rows are no later. On a local link the
walk's first row reaches B 116 to 117 ms after the keydown, and B draws it 44 to 50 ms after it
arrives at the mean (the press from rest has medians of 19 and 25 ms, "From rest"). B's delay
for the walker is 228 to 230 ms when the key goes down, not one step: the delay is one step plus
twice B's jitter estimate (`adaptiveInterpDelayMs`, deleted; since these runs it also added a flat buffer,
`INTERP_FLAT_BUFFER_MS`, 80 ms), and the estimate holds what the walk before
left in it, because the store does not update it across a gap of more than three steps
(`JITTER_IDLE_GAP_STEPS`) and no row comes while the walker stands. With 250 ms each way the
delay is 407 to 408 ms at the keydown and the first pixel comes 821 to 834 ms after it.

The turn's keydown comes as the step onto the corner starts, so about 200 ms of every figure for
the turn is that step. The server then turns the walker in place on the corner for one tick: in
1,199 of the 1,200 walks on the links up to 150 ms its rows for the corner are a `Walking` row
facing the first direction and, 200 ms later, an `Idle` row facing the second. A's own screen
first draws its avatar along the second leg 415 to 438 ms after the keydown on those links, and
B draws it 567 to 581 ms after it on a local link and 761 to 783 ms with 100 or 150 ms each way.
With 250 ms each way B takes 1,250 to 1,283 ms and A's own screen 617 to 632 ms.

A's own avatar is at rest 100 to 147 ms after the release on every link: the step under way
ends. B draws the walker at rest 772 to 790 ms after the release on a local link, 976 to 988 ms
with 100 or 150 ms each way, 1,143 to 1,163 ms with 250 ms, and 885 to 915 ms on the uneven
links.

### Stand-stills

| Added delay each way | Rate | Walks | B: of 50 ms or more, per walk | Of 100 ms or more, per walk | A's own screen: of 50 ms or more, per walk | Excess of 50 ms or more, per walk | Excess of 100 ms or more, per walk | Walks with an excess | Longest on B | Longest on A's own screen |
|---|---|---|---|---|---|---|---|---|---|---|
| none | 60 Hz | 200 | 0.99 | 0.97 | 1.02 | 0.01 | 0.00 | 1 | 183 ms | 217 ms |
| none | 30 Hz | 200 | 0.98 | 0.91 | 1.03 | 0.00 | 0.00 | 0 | 167 ms | 233 ms |
| 100 ms | 60 Hz | 200 | 0.99 | 0.96 | 1.16 | 0.00 | 0.00 | 0 | 283 ms | 250 ms |
| 100 ms | 30 Hz | 200 | 1.00 | 0.97 | 1.10 | 0.00 | 0.00 | 0 | 167 ms | 233 ms |
| 150 ms | 60 Hz | 200 | 1.04 | 0.99 | 1.70 | 0.00 | 0.00 | 0 | 217 ms | 300 ms |
| 150 ms | 30 Hz | 200 | 1.03 | 0.96 | 1.62 | 0.00 | 0.00 | 0 | 200 ms | 533 ms |
| 250 ms | 60 Hz | 200 | 1.30 | 1.02 | 9.52 | 0.00 | 0.00 | 0 | 400 ms | 567 ms |
| 250 ms | 30 Hz | 200 | 1.04 | 1.02 | 9.52 | 0.00 | 0.00 | 0 | 400 ms | 500 ms |
| 40 to 120 ms | 60 Hz | 200 | 1.44 | 0.46 | 5.36 | 0.00 | 0.00 | 0 | 417 ms | 383 ms |
| 40 to 120 ms | 30 Hz | 198 | 0.86 | 0.31 | 5.28 | 0.00 | 0.00 | 0 | 367 ms | 433 ms |
| 20 to 140 ms | 60 Hz | 200 | 0.92 | 0.32 | 7.07 | 0.00 | 0.00 | 0 | 417 ms | 400 ms |
| 20 to 140 ms | 30 Hz | 195 | 0.62 | 0.35 | 7.17 | 0.00 | 0.00 | 0 | 467 ms | 467 ms |

On the links up to 150 ms B has about one stand-still a walk, nearly always of 100 ms or more:
the walker on the corner while it turns. A's own screen has it too, 1.02 to 1.70 a walk, so
there is no excess: of the 2,393 walks, 1 has one stand-still more on B than on A's own screen,
on the local link at 60 Hz. On the other links A's own screen stands still far more often than B
does: 9.52 times a walk with 250 ms each way, 5.28 to 5.36 on 40 to 120 ms and 7.07 to 7.17 on
20 to 140 ms, against 0.62 to 1.44 on B. A's own avatar waits there between steps ("The drawn
duration of each move").

### Recoils

| Added delay each way | Rate | Stops | Per 100 stops: 3 px or more | A quarter tile or more | Largest | Turns | Per 100 turns: 3 px or more | A quarter tile or more | Largest | Elsewhere in the walk, per 100 walks: 3 px or more | A quarter tile or more | Largest | On A's own screen, per 100 walks: 3 px or more |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| none | 60 Hz | 200 | 100.0 | 100.0 | 0.50 tile | 200 | 0.0 | 0.0 | 0.00 tile | 0.0 | 0.0 | 0.00 tile | 0.0 |
| none | 30 Hz | 200 | 100.0 | 100.0 | 0.50 tile | 200 | 0.0 | 0.0 | 0.00 tile | 0.0 | 0.0 | 0.00 tile | 0.0 |
| 100 ms | 60 Hz | 200 | 100.0 | 100.0 | 0.50 tile | 200 | 0.0 | 0.0 | 0.00 tile | 0.0 | 0.0 | 0.00 tile | 0.0 |
| 100 ms | 30 Hz | 200 | 100.0 | 100.0 | 0.50 tile | 200 | 0.0 | 0.0 | 0.00 tile | 0.0 | 0.0 | 0.00 tile | 0.0 |
| 150 ms | 60 Hz | 200 | 100.0 | 100.0 | 0.50 tile | 200 | 0.0 | 0.0 | 0.00 tile | 0.0 | 0.0 | 0.00 tile | 0.0 |
| 150 ms | 30 Hz | 200 | 100.0 | 100.0 | 0.50 tile | 200 | 0.0 | 0.0 | 0.00 tile | 0.0 | 0.0 | 0.00 tile | 0.0 |
| 250 ms | 60 Hz | 200 | 100.5 | 100.5 | 0.50 tile | 200 | 1.0 | 1.0 | 0.50 tile | 0.0 | 0.0 | 0.00 tile | 0.0 |
| 250 ms | 30 Hz | 200 | 100.0 | 99.5 | 0.50 tile | 200 | 0.0 | 0.0 | 0.00 tile | 1.0 | 1.0 | 0.50 tile | 0.0 |
| 40 to 120 ms | 60 Hz | 200 | 100.0 | 100.0 | 0.50 tile | 200 | 0.0 | 0.0 | 0.01 tile | 0.0 | 0.0 | 0.00 tile | 0.0 |
| 40 to 120 ms | 30 Hz | 198 | 100.0 | 100.0 | 0.50 tile | 198 | 0.0 | 0.0 | 0.00 tile | 0.0 | 0.0 | 0.00 tile | 0.0 |
| 20 to 140 ms | 60 Hz | 200 | 100.0 | 100.0 | 0.50 tile | 200 | 0.5 | 0.0 | 0.17 tile | 0.0 | 0.0 | 0.00 tile | 0.0 |
| 20 to 140 ms | 30 Hz | 195 | 100.0 | 99.5 | 0.50 tile | 195 | 0.0 | 0.0 | 0.00 tile | 0.0 | 0.0 | 0.00 tile | 0.0 |

Every stop recoils, on every link. B draws the walker half a tile past its last tile and back in
each of the 2,393 walks ("Overshoot" in the last table): 100 recoils of 3 px or more per 100
stops in every cell but one, where one stop of the 200 has two backward runs, and 99.5 to 100.5
of a quarter tile or more.

Two of the 2,393 turns recoil: one with 250 ms each way, in two backward runs, the longer of
0.50 tile, and one by 0.17 tile on 20 to 140 ms, both at 60 Hz. In those two walks, and in no
other, B drew the walker past the corner along the first leg. Two walks with 250 ms each way at
30 Hz have a backward run of 0.50 tile elsewhere. A's own screen draws its avatar backward by 3
px in no walk.

### The drawn duration of each move

| Added delay each way | Rate | Straight steps | B draws one in: 5th / 50th / 95th percentile | In 180 ms or less | In 222 ms or more | The step into the corner: mean | The step out of the corner (the turn): mean | p95 | The turn on A's own screen: mean | The stop, furthest point to rest: mean | A's own straight step: 5th / 50th / 95th percentile |
|---|---|---|---|---|---|---|---|---|---|---|---|
| none | 60 Hz | 3,225 | 200 / 200 / 200 ms | 0% | 0% | 365 ms | 261 ms | 283 ms | 201 ms | 327 ms | 167 / 200 / 217 ms |
| none | 30 Hz | 3,242 | 200 / 200 / 200 ms | 0% | 1% | 366 ms | 260 ms | 300 ms | 199 ms | 316 ms | 167 / 200 / 200 ms |
| 100 ms | 60 Hz | 3,224 | 200 / 200 / 200 ms | 0% | 0% | 367 ms | 260 ms | 267 ms | 200 ms | 329 ms | 167 / 200 / 217 ms |
| 100 ms | 30 Hz | 3,245 | 200 / 200 / 200 ms | 0% | 1% | 368 ms | 259 ms | 267 ms | 200 ms | 318 ms | 167 / 200 / 200 ms |
| 150 ms | 60 Hz | 3,222 | 200 / 200 / 200 ms | 0% | 1% | 365 ms | 261 ms | 267 ms | 200 ms | 328 ms | 183 / 200 / 233 ms |
| 150 ms | 30 Hz | 3,236 | 200 / 200 / 200 ms | 0% | 2% | 369 ms | 262 ms | 300 ms | 200 ms | 317 ms | 200 / 200 / 233 ms |
| 250 ms | 60 Hz | 3,211 | 200 / 233 / 400 ms | 0% | 57% | 604 ms | 321 ms | 467 ms | 201 ms | 147 ms | 200 / 383 / 417 ms |
| 250 ms | 30 Hz | 3,219 | 200 / 233 / 400 ms | 0% | 74% | 590 ms | 338 ms | 467 ms | 201 ms | 145 ms | 200 / 400 / 433 ms |
| 40 to 120 ms | 60 Hz | 3,236 | 200 / 200 / 400 ms | 0% | 17% | 310 ms | 332 ms | 400 ms | 241 ms | 223 ms | 133 / 200 / 383 ms |
| 40 to 120 ms | 30 Hz | 3,221 | 200 / 200 / 400 ms | 0% | 24% | 308 ms | 340 ms | 433 ms | 239 ms | 196 ms | 133 / 200 / 400 ms |
| 20 to 140 ms | 60 Hz | 3,231 | 200 / 200 / 417 ms | 0% | 28% | 294 ms | 337 ms | 417 ms | 254 ms | 176 ms | 133 / 217 / 400 ms |
| 20 to 140 ms | 30 Hz | 3,154 | 200 / 200 / 433 ms | 0% | 35% | 293 ms | 353 ms | 433 ms | 250 ms | 152 ms | 133 / 233 / 400 ms |

On the links up to 150 ms B draws a straight step in 200 ms from the 5th to the 95th percentile,
and on no link does it draw one step in a hundred in 180 ms or less. The step into the corner
takes 365 to 369 ms there: the step, and the tick the walker stands on the corner. The step out
of the corner takes 259 to 262 ms on B and 199 to 201 ms on A's own screen.

With 250 ms each way A's own screen draws a straight step in 383 to 400 ms at the median, about
half the walking speed: the client has at most two inputs in flight
(`docs/send-pipeline-depth.md`) and an answer takes over 500 ms. B draws those steps in 233 ms
at the median and 400 ms at the 95th percentile, 57 to 74% of them in 222 ms or more. On the
uneven links 17 to 35% of B's straight steps take 222 ms or more.

The stop, from the furthest drawn point to rest, takes 316 to 329 ms on the links up to 150 ms,
145 to 147 ms with 250 ms each way and 152 to 223 ms on the uneven links.

### Refusals, the length of the walk and the delay in use

| Added delay each way | Rate | Inputs A sent | Refused, by cause | Walks by steps walked | Overshoot past the last tile | Aborted | Prediction resets | The delay in use over the walk: median / p95 / largest | Frames by branch: interpolate / hold / continue / slew / place | Walks with a long frame, B / A |
|---|---|---|---|---|---|---|---|---|---|---|
| none | 60 Hz | 4,225 | none | 175 of 20, 25 of 21 | 200 of 200, 0.50 tile | 0 | 0 | 223 / 265 / 356 ms | 9% / 7% / 5% / 79% / 0% | 9 / 8 |
| none | 30 Hz | 4,242 | none | 158 of 20, 42 of 21 | 200 of 200, 0.50 tile | 0 | 0 | 223 / 264 / 354 ms | 10% / 7% / 5% / 78% / 0% | 0 / 2 |
| 100 ms | 60 Hz | 4,224 | none | 176 of 20, 24 of 21 | 200 of 200, 0.50 tile | 0 | 0 | 222 / 263 / 357 ms | 9% / 11% / 5% / 76% / 0% | 8 / 8 |
| 100 ms | 30 Hz | 4,245 | 1 "queue full" | 155 of 20, 45 of 21 | 200 of 200, 0.50 tile | 0 | 0 | 222 / 261 / 360 ms | 9% / 11% / 5% / 75% / 0% | 1 / 2 |
| 150 ms | 60 Hz | 4,222 | none | 178 of 20, 22 of 21 | 200 of 200, 0.50 tile | 0 | 0 | 224 / 265 / 418 ms | 9% / 12% / 5% / 74% / 0% | 5 / 7 |
| 150 ms | 30 Hz | 4,236 | none | 164 of 20, 36 of 21 | 200 of 200, 0.50 tile | 0 | 0 | 223 / 270 / 478 ms | 10% / 13% / 5% / 73% / 0% | 2 / 2 |
| 250 ms | 60 Hz | 4,211 | 1 "queue full" | 189 of 20, 11 of 21 | 200 of 200, 0.50 tile | 0 | 0 | 399 / 445 / 500 ms | 60% / 16% / 3% / 22% / 0% | 8 / 5 |
| 250 ms | 30 Hz | 4,219 | none | 181 of 20, 19 of 21 | 200 of 200, 0.50 tile | 0 | 0 | 402 / 453 / 500 ms | 66% / 16% / 3% / 16% / 0% | 2 / 2 |
| 40 to 120 ms | 60 Hz | 4,236 | 7 "queue full" | 164 of 20, 36 of 21 | 200 of 200, 0.50 tile | 0 | 0 | 310 / 377 / 463 ms | 27% / 9% / 4% / 60% / 0% | 9 / 8 |
| 40 to 120 ms | 30 Hz | 4,211 | 7 "queue full" | 145 of 20, 53 of 21 | 198 of 198, 0.50 tile | 2 | 0 | 321 / 384 / 463 ms | 31% / 10% / 4% / 55% / 0% | 2 / 2 |
| 20 to 140 ms | 60 Hz | 4,231 | 16 "queue full" | 169 of 20, 31 of 21 | 200 of 200, 0.50 tile | 0 | 0 | 347 / 413 / 467 ms | 35% / 9% / 4% / 52% / 0% | 9 / 8 |
| 20 to 140 ms | 30 Hz | 4,129 | 9 "queue full" | 161 of 20, 34 of 21 | 195 of 195, 0.50 tile | 5 | 0 | 364 / 427 / 500 ms | 42% / 9% / 3% / 46% / 0% | 2 / 1 |

The server refused 41 of the 50,631 inputs A sent, each with "queue full": 39 on the two uneven
links, 1 with 100 ms each way and 1 with 250 ms. No walk had a prediction reset.

7 of the 400 walks in the two uneven cells at 30 Hz are left out of every table, 2 on 40 to 120
ms and 5 on 20 to 140 ms. In each, the step past the corner had left A's page before the frame
that makes the turn, so the walker turned one tile late and did not follow the L. Every other
walk ended on the L, 20 or 21 steps from its start.

B's delay in use has a median of 222 to 224 ms over a walk on the links up to 150 ms, 399 to 402
ms with 250 ms each way and 310 to 364 ms on the uneven links, and its largest value in any walk
is 500 ms, the cap (`INTERP_MAX_DELAY_STEPS`). On the links up to 150 ms the slew sets B's drawn
position in 73 to 79% of a walk's frames: the drawn position is behind the interpolated one and
walks toward it at one tile a step (`slewToward`, deleted).

Other work shared the machine while the twelve cells ran side by side: its load average was 7 to
38 on 32 CPUs. The last column counts the walks that have a long frame, 0 to 9 of a cell's 200
on B and 1 to 8 on A.

## A stalled uplink

The walk with a turn on a local link, with A's uplink frozen for a time: every message A's page
sends waits in the route and leaves, in order, when the freeze ends. The downlink to A and both
of B's directions stay as they are, so the times below carry no link delay. 100 walks to a
cell.

- **1 s, key held.** The freeze starts 0 to 200 ms (uniform) after A's predicted tile is the
  sixth tile of a straight run: before the corner in an out walk, after it in a back walk. The
  key stays down.
- **1 s, key released inside it.** The freeze starts 0 to 200 ms after A's predicted tile is two
  tiles short of the 20th, and the key is released 300 to 700 ms into it.
- **1 s, then the turn.** The freeze starts 0 to 200 ms after A's predicted tile is two tiles
  short of the corner. The page makes the turn as in every walk, in the frame that reads the
  predicted tile on the corner.
- **2.5 s, key held.** As the first, for 2.5 s.
- **From the release, 3 s.** A walk with no stall up to its release; the uplink freezes for 3 s
  at the release, so nothing A's page sends at or after the release reaches the server for 3 s.

Three more measures, in the last table: how long after the freeze starts B still draws the
walker moving (the last frame inside the freeze in which its drawn position changes), how long
after the freeze ends B first draws it moving again, and how many inputs A's page hands to the
frozen uplink (its count of inputs sent at the end of the freeze less the count at its start).

| Uplink stall | Rate | Walks | Keydown to B's first pixel: mean | p95 | Worst | The delay in use at the keydown: mean | Turn press to B's first pixel in the new direction: mean | p95 | On A's own screen: mean | Release to B at rest: mean | p95 | On A's own screen: mean |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 1 s, key held | 60 Hz | 100 | 155 ms | 240 ms | 316 ms | 229 ms | 583 ms | 592 ms | 416 ms | 784 ms | 871 ms | 121 ms |
| 1 s, key held | 30 Hz | 100 | 163 ms | 258 ms | 272 ms | 227 ms | 565 ms | 582 ms | 432 ms | 798 ms | 866 ms | 148 ms |
| 1 s, key released inside it | 60 Hz | 100 | 199 ms | 292 ms | 307 ms | 280 ms | 583 ms | 583 ms | 416 ms | 852 ms | 1,043 ms | at rest before it |
| 1 s, key released inside it | 30 Hz | 100 | 200 ms | 289 ms | 324 ms | 271 ms | 569 ms | 582 ms | 432 ms | 871 ms | 1,054 ms | at rest before it |
| 1 s, then the turn | 60 Hz | 100 | 154 ms | 242 ms | 283 ms | 228 ms | 656 ms | 1,382 ms | 470 ms | 784 ms | 873 ms | 119 ms |
| 1 s, then the turn | 30 Hz | 100 | 159 ms | 245 ms | 439 ms | 229 ms | 709 ms | 1,382 ms | 541 ms | 770 ms | 858 ms | 138 ms |
| 2.5 s, key held | 60 Hz | 100 | 157 ms | 241 ms | 258 ms | 228 ms | 582 ms | 583 ms | 416 ms | 787 ms | 876 ms | 121 ms |
| 2.5 s, key held | 30 Hz | 99 | 166 ms | 259 ms | 434 ms | 229 ms | 567 ms | 583 ms | 433 ms | 780 ms | 875 ms | 147 ms |
| from the release, 3 s | 60 Hz | 100 | 153 ms | 240 ms | 271 ms | 227 ms | 581 ms | 583 ms | 415 ms | 893 ms | 885 ms | 123 ms |
| from the release, 3 s | 30 Hz | 100 | 163 ms | 258 ms | 306 ms | 227 ms | 565 ms | 582 ms | 431 ms | 831 ms | 875 ms | 145 ms |

| Uplink stall | Rate | Walks | B: of 50 ms or more, per walk | Of 100 ms or more, per walk | A's own screen: of 50 ms or more, per walk | Excess of 50 ms or more, per walk | Excess of 100 ms or more, per walk | Walks with an excess | Longest on B | Longest on A's own screen |
|---|---|---|---|---|---|---|---|---|---|---|
| 1 s, key held | 60 Hz | 100 | 3.00 | 3.00 | 2.02 | 0.98 | 1.00 | 98 | 550 ms | 1,000 ms |
| 1 s, key held | 30 Hz | 100 | 3.00 | 2.97 | 2.00 | 1.00 | 0.97 | 100 | 567 ms | 1,000 ms |
| 1 s, key released inside it | 60 Hz | 100 | 2.98 | 2.56 | 1.03 | 1.96 | 1.55 | 99 | 550 ms | 267 ms |
| 1 s, key released inside it | 30 Hz | 100 | 2.96 | 2.56 | 1.02 | 1.94 | 1.55 | 100 | 567 ms | 233 ms |
| 1 s, then the turn | 60 Hz | 100 | 3.01 | 3.00 | 2.03 | 0.98 | 1.00 | 98 | 550 ms | 1,017 ms |
| 1 s, then the turn | 30 Hz | 100 | 3.00 | 2.99 | 2.04 | 0.96 | 0.98 | 96 | 533 ms | 1,000 ms |
| 2.5 s, key held | 60 Hz | 100 | 3.00 | 2.98 | 2.02 | 0.98 | 0.98 | 98 | 1,983 ms | 2,417 ms |
| 2.5 s, key held | 30 Hz | 99 | 2.99 | 2.98 | 2.00 | 0.99 | 0.99 | 98 | 1,967 ms | 2,433 ms |
| from the release, 3 s | 60 Hz | 100 | 1.09 | 1.07 | 1.01 | 0.09 | 0.08 | 5 | 2,533 ms | 283 ms |
| from the release, 3 s | 30 Hz | 100 | 1.06 | 1.02 | 1.05 | 0.03 | 0.03 | 2 | 2,567 ms | 367 ms |

| Uplink stall | Rate | Stops | Per 100 stops: 3 px or more | A quarter tile or more | Largest | Turns | Per 100 turns: 3 px or more | A quarter tile or more | Largest | Elsewhere in the walk, per 100 walks: 3 px or more | A quarter tile or more | Largest | On A's own screen, per 100 walks: 3 px or more |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 1 s, key held | 60 Hz | 100 | 100.0 | 100.0 | 0.50 tile | 100 | 0.0 | 0.0 | 0.00 tile | 100.0 | 100.0 | 0.50 tile | 0.0 |
| 1 s, key held | 30 Hz | 100 | 100.0 | 100.0 | 0.50 tile | 100 | 0.0 | 0.0 | 0.00 tile | 100.0 | 100.0 | 0.50 tile | 0.0 |
| 1 s, key released inside it | 60 Hz | 100 | 93.0 | 93.0 | 0.50 tile | 100 | 0.0 | 0.0 | 0.00 tile | 7.0 | 7.0 | 0.50 tile | 0.0 |
| 1 s, key released inside it | 30 Hz | 100 | 94.0 | 94.0 | 0.50 tile | 100 | 0.0 | 0.0 | 0.00 tile | 6.0 | 6.0 | 0.50 tile | 0.0 |
| 1 s, then the turn | 60 Hz | 100 | 100.0 | 100.0 | 0.50 tile | 100 | 9.0 | 9.0 | 0.50 tile | 91.0 | 91.0 | 0.50 tile | 0.0 |
| 1 s, then the turn | 30 Hz | 100 | 100.0 | 100.0 | 0.50 tile | 100 | 18.0 | 18.0 | 0.50 tile | 82.0 | 82.0 | 0.50 tile | 0.0 |
| 2.5 s, key held | 60 Hz | 100 | 100.0 | 100.0 | 0.50 tile | 100 | 0.0 | 0.0 | 0.00 tile | 100.0 | 100.0 | 0.50 tile | 0.0 |
| 2.5 s, key held | 30 Hz | 99 | 100.0 | 100.0 | 0.50 tile | 99 | 0.0 | 0.0 | 0.00 tile | 100.0 | 100.0 | 0.50 tile | 0.0 |
| from the release, 3 s | 60 Hz | 100 | 100.0 | 100.0 | 0.50 tile | 100 | 0.0 | 0.0 | 0.00 tile | 1.0 | 1.0 | 0.50 tile | 0.0 |
| from the release, 3 s | 30 Hz | 100 | 100.0 | 100.0 | 0.50 tile | 100 | 0.0 | 0.0 | 0.00 tile | 1.0 | 1.0 | 0.50 tile | 0.0 |

| Uplink stall | Rate | Straight steps | B draws one in: 5th / 50th / 95th percentile | In 180 ms or less | In 222 ms or more | The step into the corner: mean | The step out of the corner (the turn): mean | p95 | The turn on A's own screen: mean | The stop, furthest point to rest: mean | A's own straight step: 5th / 50th / 95th percentile |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 1 s, key held | 60 Hz | 1,608 | 200 / 200 / 967 ms | 0% | 6% | 372 ms | 259 ms | 267 ms | 200 ms | 342 ms | 167 / 200 / 1000 ms |
| 1 s, key held | 30 Hz | 1,623 | 200 / 200 / 967 ms | 0% | 7% | 377 ms | 258 ms | 267 ms | 200 ms | 352 ms | 167 / 200 / 1000 ms |
| 1 s, key released inside it | 60 Hz | 1,510 | 200 / 200 / 200 ms | 0% | 0% | 318 ms | 270 ms | 300 ms | 200 ms | 0 ms | 150 / 200 / 200 ms |
| 1 s, key released inside it | 30 Hz | 1,526 | 200 / 200 / 200 ms | 1% | 1% | 328 ms | 270 ms | 300 ms | 201 ms | 0 ms | 167 / 200 / 200 ms |
| 1 s, then the turn | 60 Hz | 1,609 | 200 / 200 / 983 ms | 0% | 6% | 453 ms | 260 ms | 267 ms | 218 ms | 327 ms | 167 / 200 / 1000 ms |
| 1 s, then the turn | 30 Hz | 1,614 | 200 / 200 / 967 ms | 0% | 6% | 520 ms | 262 ms | 267 ms | 236 ms | 313 ms | 167 / 200 / 967 ms |
| 2.5 s, key held | 60 Hz | 1,614 | 200 / 200 / 2383 ms | 0% | 7% | 373 ms | 259 ms | 267 ms | 199 ms | 341 ms | 167 / 200 / 2400 ms |
| 2.5 s, key held | 30 Hz | 1,604 | 200 / 200 / 2367 ms | 0% | 7% | 376 ms | 259 ms | 267 ms | 200 ms | 337 ms | 167 / 200 / 2400 ms |
| from the release, 3 s | 60 Hz | 1,614 | 200 / 200 / 200 ms | 0% | 0% | 370 ms | 258 ms | 267 ms | 200 ms | 318 ms | 167 / 200 / 200 ms |
| from the release, 3 s | 30 Hz | 1,621 | 200 / 200 / 200 ms | 0% | 1% | 371 ms | 258 ms | 267 ms | 201 ms | 314 ms | 167 / 200 / 200 ms |

| Uplink stall | Rate | Inputs A sent | Refused, by cause | Walks by steps walked | Overshoot past the last tile | Aborted | Prediction resets | The delay in use over the walk: median / p95 / largest | Frames by branch: interpolate / hold / continue / slew / place | Walks with a long frame, B / A |
|---|---|---|---|---|---|---|---|---|---|---|
| 1 s, key held | 60 Hz | 2,108 | none | 92 of 20, 8 of 21 | 100 of 100, 0.50 tile | 0 | 0 | 223 / 261 / 356 ms | 11% / 12% / 9% / 68% / 0% | 4 / 4 |
| 1 s, key held | 30 Hz | 2,123 | none | 77 of 20, 23 of 21 | 100 of 100, 0.50 tile | 0 | 0 | 222 / 256 / 355 ms | 11% / 13% / 9% / 67% / 0% | 1 / 1 |
| 1 s, key released inside it | 60 Hz | 2,010 | none | 90 of 19, 10 of 20 | 0 of 100, 0.00 tile | 0 | 0 | 245 / 294 / 355 ms | 12% / 14% / 5% / 69% / 0% | 2 / 2 |
| 1 s, key released inside it | 30 Hz | 2,026 | none | 74 of 19, 26 of 20 | 0 of 100, 0.00 tile | 0 | 0 | 240 / 287 / 351 ms | 12% / 14% / 5% / 69% / 0% | 1 / 1 |
| 1 s, then the turn | 60 Hz | 2,109 | none | 91 of 20, 9 of 21 | 100 of 100, 0.50 tile | 0 | 0 | 222 / 262 / 358 ms | 12% / 12% / 9% / 67% / 0% | 2 / 2 |
| 1 s, then the turn | 30 Hz | 2,114 | none | 86 of 20, 14 of 21 | 100 of 100, 0.50 tile | 0 | 0 | 224 / 262 / 384 ms | 12% / 13% / 9% / 67% / 0% | 4 / 3 |
| 2.5 s, key held | 60 Hz | 2,114 | none | 86 of 20, 14 of 21 | 100 of 100, 0.50 tile | 0 | 0 | 222 / 257 / 356 ms | 9% / 31% / 7% / 54% / 0% | 3 / 4 |
| 2.5 s, key held | 30 Hz | 2,099 | none | 79 of 20, 20 of 21 | 99 of 99, 0.50 tile | 1 | 0 | 222 / 257 / 463 ms | 9% / 31% / 7% / 53% / 0% | 0 / 0 |
| from the release, 3 s | 60 Hz | 2,114 | none | 86 of 20, 14 of 21 | 96 of 100, 0.50 tile | 0 | 0 | 221 / 260 / 356 ms | 8% / 9% / 5% / 78% / 0% | 2 / 3 |
| from the release, 3 s | 30 Hz | 2,121 | none | 79 of 20, 21 of 21 | 98 of 100, 0.50 tile | 0 | 0 | 221 / 261 / 355 ms | 9% / 8% / 5% / 78% / 0% | 1 / 1 |

| Uplink stall | Rate | Walks | B draws the walker moving for, after the uplink froze: mean | Worst | B draws it moving again, after the uplink thawed: mean | Worst | Inputs A sent while frozen: mean | Largest | Inputs A sent from the freeze to the end of the walk | Messages held in the frozen uplink |
|---|---|---|---|---|---|---|---|---|---|---|
| 1 s, key held | 60 Hz | 100 | 790 ms | 911 ms | 146 ms | 265 ms | 1.00 | 1 | 1,190 | 106 |
| 1 s, key held | 30 Hz | 100 | 779 ms | 891 ms | 150 ms | 283 ms | 1.00 | 1 | 1,203 | 104 |
| 1 s, key released inside it | 60 Hz | 100 | 790 ms | 887 ms | 159 ms | 309 ms | 1.00 | 1 | 99 | 103 |
| 1 s, key released inside it | 30 Hz | 100 | 783 ms | 910 ms | 172 ms | 288 ms | 1.00 | 1 | 99 | 105 |
| 1 s, then the turn | 60 Hz | 100 | 794 ms | 895 ms | 139 ms | 285 ms | 1.00 | 2 | 1,249 | 112 |
| 1 s, then the turn | 30 Hz | 100 | 765 ms | 901 ms | 149 ms | 292 ms | 1.00 | 2 | 1,245 | 120 |
| 2.5 s, key held | 60 Hz | 100 | 783 ms | 893 ms | 144 ms | 270 ms | 1.00 | 1 | 1,209 | 111 |
| 2.5 s, key held | 30 Hz | 99 | 778 ms | 907 ms | 148 ms | 290 ms | 1.00 | 1 | 1,185 | 109 |
| from the release, 3 s | 60 Hz | 100 | 788 ms | 887 ms | 217 ms | 234 ms | 0.00 | 1 | 2 | 106 |
| from the release, 3 s | 30 Hz | 100 | 779 ms | 890 ms | 223 ms | 232 ms | 0.00 | 0 | 0 | 98 |

**While the uplink is frozen.** A's page hands one step to the frozen uplink and no more, two in
a few walks of the row with the turn: on a local link a held key keeps one step in flight
(`docs/send-pipeline-depth.md`). Its own avatar then stands for the rest of the freeze; its
longest stand-still is 1,000 to 1,017 ms in the 1 s rows with the key down and 2,417 to 2,433 ms
in the 2.5 s row. B goes on drawing the walker moving for 765 to 794 ms after the freeze starts
at the mean, and 911 ms at most: the steps the server holds, B's delay, and half a tile past the
tile of the last row and back.

**The recoil inside the walk.** That half tile and back is a recoil in a walk whose key is still
down, in every walk with a stall inside it: 100 per 100 walks in the two rows with the key held,
100 in the row with the turn (9 to 18 after the turn's keydown, the others before it) and 100 in
the row with the release (93 to 94 after the release, 6 to 7 before it). The stop at the walk's
end recoils as in a walk with no stall, except in the row with the release.

**Stand-stills.** B has one stand-still more than A's own screen in 96 to 100 of the 100 walks
of each of those rows: three a walk against two where the key stays down, three against one
where it is released. B's longest is 533 to 567 ms in the 1 s rows and 1,967 to 1,983 ms in the
2.5 s row.

**After the freeze.** In the rows with a freeze of 1 s or 2.5 s B draws the walker moving again
139 to 172 ms after the uplink thaws at the mean (139 to 150 ms where the key stays down), and
309 ms at most. In the row that freezes from the release it is 217 to 223 ms, in the walks whose
last step was held.

**The release inside the stall.** A's own avatar is at rest 156 to 177 ms before the key is
released, at the mean: it stopped while its one step in flight was unanswered. The step held in
the uplink is applied when the freeze ends, and B draws it then as a single step, with no
overshoot (0 of 200 walks). B draws the walker at rest 852 to 871 ms after the release at the
mean. The walks of this row are 19 or 20 steps long. The next walk starts with B's delay at 271
to 280 ms, and its first pixel comes 199 to 200 ms after the keydown.

**The turn after the stall.** At the median the turn takes what it takes with no stall (566 to
583 ms on B). At the 95th percentile it takes 1,382 ms on B and 1,016 to 1,032 ms on A's own
screen. The rig does not log which walks those are; a turn whose keydown falls inside the freeze
has its step wait in the uplink.

**The freeze from the release.** In the build measured a release sent nothing: the client's one
movement call was `enqueue_move` (`client/src/shell/movement.ts`), and A's page sends 2 steps in
the 200 freezes. Since `wr261204-w` the last key up also sends `release_move` ("A release is
sent").
In 96 and 98 of the 100 walks every step had reached the server before the freeze, and B draws
the stop as it does with no stall. In the other 4 and 2 the walk's last step reached the server
when the uplink thawed: B draws the walker at rest one tile short, not past its last tile, and
draws the last step 3 s later. The longest release to rest is 3,428 ms.

No input was refused and no prediction was reset in the 999 walks. One walk of the 2.5 s row at
30 Hz is left out: its turn came a tile late. Other work shared the machine: its load average
was 10 to 38.

## Fifteen walkers and one watcher

Fifteen walkers and a watcher in zone 1, all on a local link, in two phases of 60 s with 10 s
between them: every walker's uplink undelayed, then one walker's uplink on the "40 to 120 ms"
draw.

- **The walkers** are pages of the same client in one Chromium. Each walks back and forth along
  a lane of its own, four to six tiles long, and sends one step every 200 ms through
  `__game().step(dir)`. They draw two frames a second, so the machine's frames go to the
  watcher.
- **The watcher** stands at (2, 5), draws at 60 Hz, and reads `__game().why(id).delayMs` for
  each of the fifteen at every frame.
- **Commits.** The messages the watcher's socket receives in a phase, and the `character` rows
  in them. A message is one transaction that changed a public row the watcher subscribes to.

| Walker | Every uplink undelayed: median / p95 / largest | One uplink on 40 to 120 ms: median / p95 / largest |
|---|---|---|
| 1, the one with the uneven uplink | 206 / 212 / 217 ms | 218 / 237 / 259 ms |
| 2 | 207 / 213 / 219 ms | 218 / 235 / 240 ms |
| 3 | 207 / 213 / 221 ms | 218 / 235 / 240 ms |
| 4 | 207 / 213 / 221 ms | 218 / 235 / 240 ms |
| 5 | 207 / 213 / 222 ms | 218 / 235 / 240 ms |
| 6 | 207 / 213 / 223 ms | 218 / 235 / 240 ms |
| 7 | 207 / 213 / 220 ms | 218 / 235 / 240 ms |
| 8 | 207 / 213 / 222 ms | 218 / 235 / 240 ms |
| 9 | 207 / 213 / 223 ms | 218 / 235 / 240 ms |
| 10 | 207 / 213 / 222 ms | 218 / 235 / 240 ms |
| 11 | 207 / 213 / 223 ms | 218 / 235 / 240 ms |
| 12 | 206 / 212 / 217 ms | 218 / 235 / 240 ms |
| 13 | 207 / 212 / 218 ms | 218 / 235 / 240 ms |
| 14 | 206 / 212 / 217 ms | 222 / 248 / 269 ms |
| 15 | 207 / 213 / 219 ms | 218 / 235 / 240 ms |

| Phase | Seconds | Messages a second | `character` rows a second | Rows a message | Steps the fifteen sent a second | Frames of the watcher a second |
|---|---|---|---|---|---|---|
| Every uplink undelayed | 60.0 | 5.00 | 75.0 | 15.0 | 75.0 | 60.0 |
| One uplink on 40 to 120 ms | 60.0 | 5.02 | 75.0 | 15.0 | 75.1 | 60.0 |

With every uplink undelayed the watcher's delay is the same for all fifteen walkers: a median of
206 to 207 ms, 212 to 213 ms at the 95th percentile and 217 to 223 ms at most. With one walker's
uplink uneven the delay rises for every walker, not for that one alone: a median of 218 ms for
fourteen and 222 ms for one, 235 to 248 ms at the 95th percentile and 240 to 269 ms at most. The
walker with the uneven uplink has the median of the others.

The watcher receives one message for each tick of the zone, 5.0 a second, and each holds the
rows of all fifteen walkers. The fifteen rows of a tick arrive together, so the fifteen jitter
estimates move together. With every uplink undelayed, the time between two of a walker's rows at
the watcher differs from 200 ms by 3.4 ms on average, for every walker. With the one uneven
uplink it differs by 10.2 to 12.7 ms, again for every walker, and that walker's steps miss one
tick in the 60 s. What makes a whole tick's rows arrive less evenly when one walker's inputs do
is not measured. Every socket of the sixteen pages passes through the one test-runner process.

In the two phases every walker sent 300 or 301 steps and the watcher drew all fifteen in every
frame. The same recipe run once before, with lanes that ended beside grass and sand, gave
medians of 207 ms and then 216 ms. A run with phases of 8 s gave 208 ms, then 221 ms, and 209 ms
in a third phase with every uplink undelayed again.

A third phase of 60 s, undelayed again, followed in both 60 s runs and is not in the tables:
walkers left their lanes during it. One started a wild battle in the first run; in the second,
three started battles and two had their predictions reset and were not drawn for a time. The
rows of every walker then came 0.7 s apart and more. What sets that off after 145 s of fifteen
walkers was not found.

## One server clock on write stamps

`wr261204-p` adds one server-time estimate per connection on the write stamps of `character` rows
(`client/src/net/serverClock.ts`). Each write of a `character` row stamps `written_at_ms` with the
writing transaction's time. The client samples the stamps of the row updates of the zone it draws,
one per stamp, into an offset (the largest stamp − arrival over 15 s) and `Delta` (the p95 of the
lateness of the last 64 samples, floored at one frame and capped at `STEP_MS`). That is the
offset this section's runs measured; the offset the client builds is in "The clock's offset: every
update's stamp, and the 60 s best". The battle
countdowns read the estimate. In this slice remote playback read it only on the client flag's
`clock` value (`VITE_MR_REMOTE_PLAYBACK=clock`), which placed a remote's rows on the server
timeline at their stamps and read that timeline at `serverNow − Delta − STEP_MS`. The flag's
default, `adaptive`, was `master`'s per-character adaptive delay. The flag and both playbacks are
deleted: every remote is drawn by its watcher on this clock ("The watcher").

**Verdict: parked on `wr261204-p.3` and `.9`.** With the delay on before the pages join, the
estimate is within one frame of the true offset less the link's fixed one-way delay in every frame
after 64 samples, on every cell but the 20 to 140 ms link at 60 Hz. That cell holds it in one run of
three (least −14.9, −19.5 and −17.8 ms against ±16.7 ms; `wr261204-p.3`). With the delay switched
on after the pages join, the estimate is back within one frame 15.5 to 16.3 s after the switch on
every delayed cell. At 60 Hz it then leaves the bound again: on the 40 to 120 ms link (least
−20.1 ms) and on the 20 to 140 ms link in all three runs (least −22.7, −17.7 and −19.1 ms;
`wr261204-p.9`). The slice's kill criterion (`wr261204-p.3`, `.8` or `.9` missed) parks it with these
numbers. What the watcher draws is `master`'s: at the flag's default this build replays a recorded
trace exactly as `master`'s renderer drew it (`wr261204-p.8`).

### The run

The run is the extended probe of "A walk with a turn" on the build at `eaf30271` (the PR head
differs from it in comments and tests only), on the five links at 60 and 30 Hz, in two arms:

- **Before join.** The cell's delay and frame rate are on both pages' lanes before the pages load
  (`PROBE_ARM=before`).
- **After join.** Both pages join on an undelayed lane, and the delay switches on at the first walk
  (`PROBE_ARM=after`, the protocol of the first run below).

A cell walks 60 times. The exceptions are the after-join local and 40 to 120 ms cells at 60 Hz,
which walk 200 times for `wr261204-p.8`'s rows. Each arm's ten cells ran at once, one process per
cell (load average about 24 on 32 CPUs). Runs 2 and 3 of each arm on the 20 to 140 ms link at
60 Hz followed, four cells at once. In every frame, B records the estimate's offset less the true
offset (`Date.now() − performance.now()`, read in the same frame), `Delta` and the sample count
(`__game().clock()`). The error below is that difference plus the link's fixed one-way delay (0,
100, 150, 40 and 20 ms): the estimate against the true offset less that delay.

### The clock and `Delta`

"Frames after 64 samples" counts B's frames once the clock holds 64 samples. The clock's columns
are the least, median and most error in those frames. The `Delta` columns are its median, 95th
percentile and largest once settled: after 64 samples and at least 35 s after the delay switched
on (`wr261204-p.4`). "Run" numbers the runs of one cell and arm.

| Added delay each way | Rate | Arm | Walks | Frames after 64 samples | Clock: least | median | most | Bound | Delta: median | p95 | largest | Run |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| none | 60 Hz | before join | 60 | 24,873 | −6.8 ms | −2.6 ms | 0.1 ms | ±16.7 ms | 16.7 ms | 16.8 ms | 17.3 ms | 1 |
| none | 60 Hz | after join | 200 | 85,148 | −9.2 ms | −3.7 ms | 1.1 ms | ±16.7 ms | 16.7 ms | 16.7 ms | 52.6 ms | 1 |
| none | 30 Hz | before join | 60 | 12,455 | −7.2 ms | −2.5 ms | 0.2 ms | ±33.3 ms | 33.4 ms | 33.4 ms | 33.6 ms | 1 |
| none | 30 Hz | after join | 60 | 12,407 | −7.5 ms | −3.0 ms | 0.6 ms | ±33.3 ms | 33.4 ms | 33.4 ms | 33.6 ms | 1 |
| 100 ms | 60 Hz | before join | 60 | 27,595 | −6.5 ms | −3.0 ms | −0.4 ms | ±16.7 ms | 16.7 ms | 16.8 ms | 17.3 ms | 1 |
| 100 ms | 60 Hz | after join | 60 | 27,598 | −7.3 ms | −3.2 ms | 94.7 ms | ±16.7 ms | 16.7 ms | 16.8 ms | 17.2 ms | 1 |
| 100 ms | 30 Hz | before join | 60 | 13,734 | −6.2 ms | −2.8 ms | −0.5 ms | ±33.3 ms | 33.4 ms | 33.4 ms | 33.8 ms | 1 |
| 100 ms | 30 Hz | after join | 60 | 13,776 | −7.5 ms | −3.2 ms | 99.1 ms | ±33.3 ms | 33.4 ms | 33.4 ms | 33.7 ms | 1 |
| 150 ms | 60 Hz | before join | 60 | 28,651 | −6.8 ms | −2.8 ms | −0.3 ms | ±16.7 ms | 16.7 ms | 16.8 ms | 17.3 ms | 1 |
| 150 ms | 60 Hz | after join | 60 | 28,673 | −7.1 ms | −3.2 ms | 148.1 ms | ±16.7 ms | 16.7 ms | 16.8 ms | 17.3 ms | 1 |
| 150 ms | 30 Hz | before join | 60 | 14,272 | −6.2 ms | −3.0 ms | 0.0 ms | ±33.3 ms | 33.4 ms | 33.4 ms | 33.7 ms | 1 |
| 150 ms | 30 Hz | after join | 60 | 14,328 | −6.8 ms | −2.9 ms | 148.4 ms | ±33.3 ms | 33.4 ms | 33.4 ms | 33.7 ms | 1 |
| 40 to 120 ms | 60 Hz | before join | 60 | 28,243 | −14.1 ms | −5.9 ms | −2.4 ms | ±16.7 ms | 73.7 ms | 78.3 ms | 79.1 ms | 1 |
| 40 to 120 ms | 60 Hz | after join | 200 | 97,863 | −20.1 ms | −6.8 ms | 38.7 ms | ±16.7 ms | 73.9 ms | 78.7 ms | 81.7 ms | 1 |
| 40 to 120 ms | 30 Hz | before join | 60 | 15,569 | −16.9 ms | −5.1 ms | −0.4 ms | ±33.3 ms | 74.6 ms | 80.0 ms | 81.8 ms | 1 |
| 40 to 120 ms | 30 Hz | after join | 60 | 14,540 | −11.8 ms | −4.9 ms | 38.4 ms | ±33.3 ms | 74.9 ms | 79.5 ms | 82.1 ms | 1 |
| 20 to 140 ms | 60 Hz | before join | 60 | 31,395 | −14.9 ms | −6.2 ms | −2.0 ms | ±16.7 ms | 112.2 ms | 116.6 ms | 122.3 ms | 1 |
| 20 to 140 ms | 60 Hz | before join | 60 | 30,120 | −19.5 ms | −5.8 ms | −1.6 ms | ±16.7 ms | 111.6 ms | 116.6 ms | 118.4 ms | 2 |
| 20 to 140 ms | 60 Hz | before join | 60 | 29,075 | −17.8 ms | −5.9 ms | −0.9 ms | ±16.7 ms | 112.0 ms | 115.8 ms | 118.8 ms | 3 |
| 20 to 140 ms | 60 Hz | after join | 60 | 29,027 | −22.7 ms | −6.8 ms | 18.0 ms | ±16.7 ms | 111.5 ms | 117.3 ms | 118.5 ms | 1 |
| 20 to 140 ms | 60 Hz | after join | 60 | 30,272 | −17.7 ms | −6.1 ms | 14.2 ms | ±16.7 ms | 110.4 ms | 116.7 ms | 117.6 ms | 2 |
| 20 to 140 ms | 60 Hz | after join | 60 | 30,252 | −19.1 ms | −6.2 ms | 18.2 ms | ±16.7 ms | 110.5 ms | 116.5 ms | 118.2 ms | 3 |
| 20 to 140 ms | 30 Hz | before join | 60 | 14,837 | −20.8 ms | −6.8 ms | −2.0 ms | ±33.3 ms | 110.6 ms | 116.6 ms | 117.9 ms | 1 |
| 20 to 140 ms | 30 Hz | after join | 60 | 15,335 | −17.9 ms | −6.4 ms | 18.5 ms | ±33.3 ms | 110.7 ms | 116.7 ms | 117.9 ms | 1 |

- **Before join.** Every frame after 64 samples is within a frame on every link but the 20 to
  140 ms link at 60 Hz, where runs 2 and 3 leave it (673 and 77 frames). The error is negative
  there. The estimate is the earliest arrival among the samples of the last 15 s, so it reads
  behind by however far that arrival is above the link's floor. With one walker, a window holds 42
  to 66 samples (a median of 52). On a link whose delay spreads over 120 ms, delivered in
  order, a window sometimes holds none within 17 ms of the floor.
- **One such window.** In run 1 of the after-join 20 to 140 ms cell at 60 Hz, the estimate stays
  more than a frame behind for 17 s from 110 s after the switch (least −22.7 ms), with 51 samples
  in its window. The nine other cells, running at the same time, stay at their usual error, so the
  window is not a stall of the machine.
- **After join.** The largest errors (94.7 to 148.4 ms on the 100 and 150 ms links, 38 ms on the
  40 to 120 ms link, 14 to 18.5 ms on the 20 to 140 ms link) fall in the first 16 s after the
  switch, before the 15 s window drops the rows from before the delay.
- **`Delta`.** At one frame on the even links: medians of 16.7 ms at 60 Hz and 33.4 ms at 30 Hz.
  On the 40 to 120 ms link the median is 73.7 to 74.9 ms and the 95th percentile 78.3 to 80.0 ms;
  on the 20 to 140 ms link they are 110.4 to 112.2 ms and 115.8 to 117.3 ms. The largest settled
  value is under `wr261204-y2.15`'s bound in every cell but the after-join local link at 60 Hz.
  That cell reads 52.6 ms, for 20 s starting 1,054 s into its run, the second the four cells of
  runs 2 and 3 started on the machine.

### The return after the switch

"Within a frame from" is the time after the switch from which every later frame is within a
frame. The "from 20 s" columns cover the frames from 20 s after the switch to the end of the run.
The last column is the time after the switch from which `Delta` stays within
`wr261204-y2.15`'s bound: one frame plus 5 ms on the even links, 90 ms on the 40 to 120 ms link and
130 ms on the 20 to 140 ms link.

| Added delay each way | Rate | Within a frame from | Frames from 20 s | Least from 20 s | Most from 20 s | Bound | Delta within y2.15's bound from | Run |
|---|---|---|---|---|---|---|---|---|
| 100 ms | 60 Hz | 15.5 s | 27,241 | −7.3 ms | 0.2 ms | ±16.7 ms | 18.7 s | 1 |
| 100 ms | 30 Hz | 15.5 s | 13,598 | −7.5 ms | 0.2 ms | ±33.3 ms | 17.9 s | 1 |
| 150 ms | 60 Hz | 16.3 s | 28,356 | −7.1 ms | 0.5 ms | ±16.7 ms | 20.1 s | 1 |
| 150 ms | 30 Hz | 16.3 s | 14,169 | −6.8 ms | 0.9 ms | ±33.3 ms | 19.5 s | 1 |
| 40 to 120 ms | 60 Hz | 1,609.5 s | 97,480 | −20.1 ms | −1.7 ms | ±16.7 ms | 17.6 s | 1 |
| 40 to 120 ms | 30 Hz | 16.0 s | 14,355 | −11.8 ms | −0.1 ms | ±33.3 ms | 18.1 s | 1 |
| 20 to 140 ms | 60 Hz | 213.2 s | 28,680 | −22.7 ms | −0.2 ms | ±16.7 ms | 15.0 s | 1 |
| 20 to 140 ms | 60 Hz | 51.6 s | 29,874 | −17.7 ms | −0.1 ms | ±16.7 ms | 15.2 s | 2 |
| 20 to 140 ms | 60 Hz | 437.8 s | 29,856 | −19.1 ms | −0.6 ms | ±16.7 ms | 16.5 s | 3 |
| 20 to 140 ms | 30 Hz | 0.0 s | 15,157 | −17.9 ms | −1.2 ms | ±33.3 ms | 0.0 s | 1 |

The clock is within a frame 15.5 to 16.3 s after the switch on every delayed cell: the 15 s window
plus up to one gap between samples. At 30 Hz it stays there. At 60 Hz the 40 to 120 ms link leaves
the bound five times in its 200 walks (to −16.8 to −20.1 ms, 26 to 575 frames each), and the 20 to
140 ms link leaves it in each of its three runs, as in the before-join arm. `Delta` is within
`wr261204-y2.15`'s bound 15.0 to 20.1 s after the switch in every cell (`wr261204-p.9`'s record).

### What the default playback draws

This section records the renderer the flag's default played remotes back on, and its golden
fixture. Both are deleted; `client/src/render/remoteTimeline.fixture.json`, a walk of the
confirmation night replayed through the watcher ("The watcher"), is the golden now. The flag's
default played remotes back on `master`'s renderer.
`client/src/render/remoteReplay.fixture.json` held 1,500 frames of watcher B from run 1 of the
after-join 20 to 140 ms cell at 60 Hz (walks 10 to 15). It held walker A's 86 row updates with
their arrival times, B's frame times, and the snapshot that `master`'s store and renderer drew from
them at `66d6e2ed`, generated before any change of this slice. `client/src/render/renderResolver.test.ts`
replayed the trace through this build at the flag's default and required every frame to match
exactly. On the `clock` value, 100 frames or more differed. The rig rows, beside `wr261204-v`'s same
cells:

| Added delay each way | Rate | Build | Walks | First pixel: mean | p95 | Stand-stills of 50 ms or more, per walk | Overshoots, per walk |
|---|---|---|---|---|---|---|---|
| none | 60 Hz | baseline | 200 | 160 ms | 257 ms | 0.99 | 1.00 |
| none | 60 Hz | this build | 200 | 147 ms | 240 ms | 1.00 | 1.00 |
| 40 to 120 ms | 60 Hz | baseline | 200 | 407 ms | 539 ms | 1.44 | 1.00 |
| 40 to 120 ms | 60 Hz | this build | 199 | 408 ms | 541 ms | 1.35 | 1.00 |

Read literally, two figures are worse than the baseline: stand-stills on the local link (1.00
against 0.99 a walk) and the first pixel on the 40 to 120 ms link (a mean of 408 against 407 ms and
a p95 of 541 against 539 ms). The renderer is `master`'s, so these are differences between runs.

### The first run: remotes on the clock

The first run (head `ae7c494a`) played every remote back on the clock, with the delay switched on
after the pages joined.

- **First pixel and gap.** Sooner than `wr261204-v` in every cell, at the mean and at the 95th
  percentile.
- **Stand-stills.** More of 50 ms or more in seven of the ten cells: 2.80 to 3.50 a walk on the
  uneven links, against 0.62 to 1.44. On an uneven link the server stamps one step in five to seven
  400 ms after the last (the summary at the top of this file); which of B's stand-stills fall on
  those steps is not separated.
- **`Delta` after the switch.** It fell slowly: its largest was still 52 to 53 ms on the 100 ms
  link and 75 to 79 ms on the 150 ms link at the second walk, against a bound of 21.7 ms.
- **Fifteen walkers.** With one walker's uplink on 40 to 120 ms among fifteen, a local watcher's
  `Delta` rose from a median of 16.7 ms and a p95 of 17.5 ms to 31.4 and 43.7 ms. The rows of every
  walker arrive less evenly (a standard deviation of 12.5 ms between arrivals, against 4.0 ms), as
  in "Fifteen walkers and one watcher".

| Added delay each way | Rate | Build | Walks | First pixel: mean | p95 | Gap: mean | p95 | Stand-stills of 50 ms or more, per walk | Overshoots, per walk |
|---|---|---|---|---|---|---|---|---|---|
| none | 60 Hz | baseline | 200 | 160 ms | 257 ms | 205 ms | 255 ms | 0.99 | 1.00 |
| none | 60 Hz | clock playback | 200 | 141 ms | 236 ms | 179 ms | 197 ms | 1.00 | 1.00 |
| none | 30 Hz | baseline | 200 | 167 ms | 270 ms | 182 ms | 236 ms | 0.98 | 1.00 |
| none | 30 Hz | clock playback | 200 | 167 ms | 258 ms | 169 ms | 196 ms | 1.00 | 1.00 |
| 100 ms | 60 Hz | baseline | 200 | 361 ms | 453 ms | 387 ms | 446 ms | 0.99 | 1.00 |
| 100 ms | 60 Hz | clock playback | 200 | 342 ms | 433 ms | 363 ms | 394 ms | 1.00 | 1.00 |
| 100 ms | 30 Hz | baseline | 200 | 369 ms | 471 ms | 362 ms | 425 ms | 1.00 | 1.00 |
| 100 ms | 30 Hz | clock playback | 200 | 367 ms | 457 ms | 353 ms | 393 ms | 1.00 | 1.00 |
| 150 ms | 60 Hz | baseline | 200 | 467 ms | 572 ms | 392 ms | 452 ms | 1.04 | 1.00 |
| 150 ms | 60 Hz | clock playback | 200 | 445 ms | 534 ms | 367 ms | 397 ms | 1.00 | 1.00 |
| 150 ms | 30 Hz | baseline | 200 | 473 ms | 576 ms | 369 ms | 434 ms | 1.03 | 1.00 |
| 150 ms | 30 Hz | clock playback | 200 | 468 ms | 557 ms | 357 ms | 395 ms | 1.00 | 1.00 |
| 40 to 120 ms | 60 Hz | baseline | 200 | 407 ms | 539 ms | 350 ms | 507 ms | 1.44 | 1.00 |
| 40 to 120 ms | 60 Hz | clock playback | 196 | 321 ms | 436 ms | 255 ms | 382 ms | 2.81 | 1.00 |
| 40 to 120 ms | 30 Hz | baseline | 198 | 421 ms | 536 ms | 333 ms | 491 ms | 0.86 | 1.00 |
| 40 to 120 ms | 30 Hz | clock playback | 199 | 329 ms | 439 ms | 236 ms | 361 ms | 2.80 | 1.00 |
| 20 to 140 ms | 60 Hz | baseline | 200 | 441 ms | 587 ms | 367 ms | 547 ms | 0.92 | 1.00 |
| 20 to 140 ms | 60 Hz | clock playback | 198 | 334 ms | 440 ms | 255 ms | 401 ms | 3.50 | 1.00 |
| 20 to 140 ms | 30 Hz | baseline | 195 | 460 ms | 582 ms | 340 ms | 522 ms | 0.62 | 1.00 |
| 20 to 140 ms | 30 Hz | clock playback | 197 | 342 ms | 454 ms | 231 ms | 378 ms | 2.95 | 1.00 |

The watcher of the fifteen walkers, 60 s a phase:

| Phase | Watcher's Delta: median | p95 | largest |
|---|---|---|---|
| Every uplink undelayed | 16.7 ms | 17.5 ms | 17.7 ms |
| One uplink on 40 to 120 ms | 31.4 ms | 43.7 ms | 44.3 ms |

## A release is sent

`wr261204-w` sends the release. An accepted `Face` or `Step` holds its direction on the server
until `HELD_TTL_MS` (2,000 ms) after it, and another press replaces it. `release_move`, a battle
start, a warp, a relocation and the dev `dev_place_character` let it go. The tick publishes whether a direction is held as `character.held`,
in its one `character` write and only when it changes. The client sends `release_move` on the
key up that leaves no direction held, at once on a blur or when the tab is hidden (no frame runs
then), and on the first frame after a frame push or the battle gate has left none held. A watcher continues a remote's walk past its newest tile (at most
half a tile, as before) only while that remote's newest row is held. A row that is not held
draws the remote no farther than its tile along its walk: a remote a continued walk had drawn
past the tile is put back on it in that frame.

- **The rig.** The protocol of "A walk with a turn": the L of 20 steps, 200 walks to a cell,
  the twelve cells side by side, the walk's delay and frame rate switched on at the first walk.
  The build is a scratch tree of the slice at `9ea794a0` with the probe's counters. The slice's
  later commits change comments, docs, tests and the load-test-only `dev_place_character`. The
  20 to 140 ms cell at 60 Hz is two runs (80 and 120 walks): the first ended when a walk ran one
  tile past the corner onto sand and a wild battle started under it.
- **The paired run.** The same rig on `38d570aa` (the slice's base) and on the slice, one
  process for each build and cell, all running at once on shared seeds. It ran after the first
  table, twelve processes at a time: the three even links at 60 and 30 Hz for 70 to 85 walks a
  cell, then 250 ms, 40 to 120 ms and 20 to 140 ms, then the even links again for 125 more. A cell whose process stopped on a battle was finished by
  a second process on another seed.

### Stops, stand-stills and the release

The slice, against `wr261204-v`'s rows ("A walk with a turn"; the 250 ms rows have no settle
figure of their own there, and every stop of both recoils, 100.5 and 100.0 per 100):

| Added delay each way | Rate | Walks | Stops on open ground drawn past the last tile | Recoil at the stop, per 100 stops | B: stand-stills of 50 ms or more, per walk | `wr261204-v` | Of 100 ms or more, per walk | `wr261204-v` | Release to B at rest: mean | `wr261204-v` |
|---|---|---|---|---|---|---|---|---|---|---|
| none | 60 Hz | 200 | 0 of 200 | 0.0 | 1.00 | 0.99 | 1.00 | 0.97 | 358 ms | 790 ms |
| none | 30 Hz | 200 | 0 of 200 | 0.0 | 1.00 | 0.98 | 0.99 | 0.91 | 351 ms | 772 ms |
| 100 ms | 60 Hz | 200 | 0 of 200 | 0.0 | 1.00 | 0.99 | 1.00 | 0.96 | 552 ms | 982 ms |
| 100 ms | 30 Hz | 200 | 0 of 200 | 0.0 | 1.00 | 1.00 | 0.99 | 0.97 | 549 ms | 976 ms |
| 150 ms | 60 Hz | 200 | 0 of 200 | 0.0 | 1.00 | 1.04 | 1.00 | 0.99 | 559 ms | 988 ms |
| 150 ms | 30 Hz | 200 | 0 of 200 | 0.0 | 1.00 | 1.03 | 0.98 | 0.96 | 547 ms | 978 ms |
| 250 ms | 60 Hz | 200 | 0 of 200 | 0.0 | 1.31 | 1.30 | 1.00 | 1.02 | 898 ms | 1,163 ms |
| 250 ms | 30 Hz | 200 | 0 of 200 | 0.0 | 1.01 | 1.04 | 1.00 | 1.02 | 885 ms | 1,143 ms |
| 40 to 120 ms | 60 Hz | 199 | 0 of 199 | 0.0 | 1.41 | 1.44 | 0.51 | 0.46 | 574 ms | 915 ms |
| 40 to 120 ms | 30 Hz | 196 | 1 of 196 | 0.0 | 0.88 | 0.86 | 0.37 | 0.31 | 596 ms | 909 ms |
| 20 to 140 ms | 60 Hz | 196 | 1 of 196 | 0.5 | 0.92 | 0.92 | 0.35 | 0.32 | 598 ms | 907 ms |
| 20 to 140 ms | 30 Hz | 197 | 1 of 197 | 0.5 | 0.62 | 0.62 | 0.30 | 0.35 | 618 ms | 885 ms |

No stop on open ground on the local, 100, 150 or 250 ms links is drawn past its last tile: 0 of
1,600, against every stop in `wr261204-v`. On the uneven links 3 stops of 788 are, the furthest
0.4 tile (two of them recoil, 1 of 196 and 1 of 197 at 20 to 140 ms). B draws the walker at rest
351 to 559 ms after the release on the even links up to 150 ms each way, against 772 to 988 ms;
574 to 618 ms on the uneven links, against 885 to 915 ms; and 885 to 898 ms at 250 ms, against
1,143 to 1,163 ms.

Every stand-still of 50 ms or more on the even links is at the corner, where the server turns
the walker in place for one tick, so a walk has about one. `wr261204-v` recorded 0.98 to 1.04 of
50 ms or more a walk there and 0.91 to 0.99 of 100 ms or more; this slice records 1.00 and 0.98
to 1.00. Against those figures the slice has more
stand-stills of 50 ms or of 100 ms a walk in ten of the twelve cells, by 0.01 to 0.08. The base
measured beside it in the paired run has the same: 0.98 or 0.99 in both measures on every even
cell.

### The base and the slice on the same rig at the same time

| Added delay each way | Rate | Build | Walks | Stops on open ground drawn past the last tile | B: stand-stills of 50 ms or more, per walk | Of 100 ms or more, per walk | Excess of 50 ms or more, per walk | Release to B at rest: mean |
|---|---|---|---|---|---|---|---|---|
| none | 60 Hz | `38d570aa` | 205 | 205 of 205 | 0.99 | 0.99 | 0.00 | 798 ms |
| none | 60 Hz | this slice | 210 | 0 of 210 | 0.99 | 0.99 | 0.00 | 366 ms |
| none | 30 Hz | `38d570aa` | 205 | 205 of 205 | 0.99 | 0.99 | 0.00 | 773 ms |
| none | 30 Hz | this slice | 210 | 0 of 210 | 0.99 | 0.99 | 0.00 | 350 ms |
| 100 ms | 60 Hz | `38d570aa` | 197 | 197 of 197 | 0.99 | 0.99 | 0.00 | 988 ms |
| 100 ms | 60 Hz | this slice | 201 | 0 of 201 | 0.99 | 0.99 | 0.00 | 557 ms |
| 100 ms | 30 Hz | `38d570aa` | 198 | 198 of 198 | 0.99 | 0.99 | 0.00 | 974 ms |
| 100 ms | 30 Hz | this slice | 202 | 0 of 202 | 0.99 | 0.98 | 0.00 | 549 ms |
| 150 ms | 60 Hz | `38d570aa` | 195 | 195 of 195 | 0.99 | 0.99 | 0.00 | 990 ms |
| 150 ms | 60 Hz | this slice | 198 | 0 of 198 | 0.99 | 0.99 | 0.00 | 558 ms |
| 150 ms | 30 Hz | `38d570aa` | 195 | 195 of 195 | 0.99 | 0.98 | 0.00 | 982 ms |
| 150 ms | 30 Hz | this slice | 199 | 0 of 199 | 0.99 | 0.98 | 0.00 | 561 ms |
| 250 ms | 60 Hz | `38d570aa` | 200 | 200 of 200 | 1.22 | 1.00 | 0.00 | 1,169 ms |
| 250 ms | 60 Hz | this slice | 200 | 0 of 200 | 1.25 | 1.00 | 0.00 | 894 ms |
| 250 ms | 30 Hz | `38d570aa` | 200 | 200 of 200 | 1.01 | 1.00 | 0.00 | 1,155 ms |
| 250 ms | 30 Hz | this slice | 200 | 0 of 200 | 1.01 | 1.00 | 0.00 | 889 ms |
| 40 to 120 ms | 60 Hz | `38d570aa` | 197 | 197 of 197 | 1.40 | 0.46 | 0.00 | 903 ms |
| 40 to 120 ms | 60 Hz | this slice | 198 | 2 of 198 | 1.42 | 0.43 | 0.00 | 576 ms |
| 40 to 120 ms | 30 Hz | `38d570aa` | 196 | 196 of 196 | 0.95 | 0.37 | 0.00 | 893 ms |
| 40 to 120 ms | 30 Hz | this slice | 192 | 0 of 192 | 0.90 | 0.39 | 0.01 | 574 ms |
| 20 to 140 ms | 60 Hz | `38d570aa` | 197 | 197 of 197 | 1.03 | 0.41 | 0.00 | 902 ms |
| 20 to 140 ms | 60 Hz | this slice | 195 | 0 of 195 | 0.90 | 0.39 | 0.00 | 606 ms |
| 20 to 140 ms | 30 Hz | `38d570aa` | 194 | 194 of 194 | 0.63 | 0.32 | 0.00 | 888 ms |
| 20 to 140 ms | 30 Hz | this slice | 200 | 1 of 200 | 0.73 | 0.32 | 0.00 | 618 ms |

Over the whole paired run the base has 1.016 stand-stills of 50 ms or more a walk and 0.794 of
100 ms or more (2,379 walks), and the slice 1.013 and 0.792 (2,405 walks). A cell differs by up to
0.13 a walk on an uneven link, in either direction: 20 to 140 ms at 30 Hz has 0.73 on the slice
against 0.63 on the base, and 0.62 in the slice's first run. Whether `wr261204-w.6` reads its
stand-still bound against `wr261204-v`'s figures or against the base on the same rig is the
operator's (decision issue monster-realm#965).

### The own avatar's send pipeline

The probe of `docs/send-pipeline-depth.md` ("How to repeat") is not in the repository; it was
rebuilt on this rig from that section and run on the slice's scratch tree, with the walker alone
(no watcher) and seven processes side by side.

- **Press from rest.** As in that section: a turn in place to the cell's start facing (two taps
  or more, so the round-trip estimate is fresh), 350 ms plus an offset that sweeps one tick, the
  key down for 650 ms. Walk east while x ≤ 14 on row 7 of zone 1, west otherwise. A teleport, a
  stand-still and a refusal are as defined there. On the local link 350 `facing` and 100 `turn`
  presses a rate (runs A to C); at 100 and 150 ms each way 50 of each (the run of "The slow
  link's second step").
- **A second direction at a walk's start.** From (13, 7), facing east, east goes down, north 150
  to 215 ms later (seeded), both come up 300 ms after that; 120 presses a link and rate. A press
  is refused when the server refuses an input of it.
- **A held walk.** 16 tiles on row 7, (2, 7) to (18, 7) and back (sand from x = 22 now starts an
  encounter, so the 20-tile run of that doc no longer fits). Speed is over the walk's third to
  fourteenth tile, from the times the drawn position crosses them, linear between frames.

| Run | Added delay each way | Rate | Presses | Presses with a teleport | Presses that stand still 100 ms or more | Longest stand-still | Presses refused |
|---|---|---|---|---|---|---|---|
| Press from rest, 650 ms, `facing` and `turn` | none | 60 Hz | 450 | 0 of 450 | 0 of 450 | 33 ms | — |
| Press from rest, 650 ms, `facing` and `turn` | none | 30 Hz | 450 | 2 of 450 | 2 of 450 | 233 ms | — |
| Press from rest, 650 ms, `facing` and `turn` | 100 ms | 60 Hz | 100 | 0 of 100 | 0 of 100 | 67 ms | — |
| A second direction 150 to 215 ms after the first | 100 ms | 60 Hz | 120 | — | — | — | 8 of 120 |
| Press from rest, 650 ms, `facing` and `turn` | 100 ms | 30 Hz | 100 | 0 of 100 | 0 of 100 | 67 ms | — |
| A second direction 150 to 215 ms after the first | 100 ms | 30 Hz | 120 | — | — | — | 3 of 120 |
| Press from rest, 650 ms, `facing` and `turn` | 150 ms | 60 Hz | 100 | 0 of 100 | 32 of 100 | 167 ms | — |
| A second direction 150 to 215 ms after the first | 150 ms | 60 Hz | 120 | — | — | — | 5 of 120 |
| Press from rest, 650 ms, `facing` and `turn` | 150 ms | 30 Hz | 100 | 0 of 100 | 29 of 100 | 167 ms | — |
| A second direction 150 to 215 ms after the first | 150 ms | 30 Hz | 120 | — | — | — | 6 of 120 |

| Added delay each way | Rate | Held walks | Speed, tiles 3 to 14: mean | Slowest walk | Own stand-stills of 100 ms or more, per walk | Longest own stand-still | Walks with a teleport | Walks with a refusal |
|---|---|---|---|---|---|---|---|---|
| none | 60 Hz | 6 | 5.01 tiles/s | 5.00 tiles/s | 0.00 | 17 ms | 0 | 0 |
| none | 30 Hz | 6 | 5.00 tiles/s | 5.00 tiles/s | 0.00 | 0 ms | 0 | 0 |
| 75 ms | 60 Hz | 6 | 5.00 tiles/s | 5.00 tiles/s | 0.00 | 17 ms | 0 | 0 |
| 75 ms | 30 Hz | 6 | 5.00 tiles/s | 4.99 tiles/s | 0.00 | 67 ms | 0 | 0 |
| 85 ms | 60 Hz | 6 | 5.00 tiles/s | 5.00 tiles/s | 0.00 | 50 ms | 0 | 0 |
| 85 ms | 30 Hz | 6 | 5.00 tiles/s | 5.00 tiles/s | 0.00 | 33 ms | 0 | 0 |
| 92 ms | 60 Hz | 6 | 5.00 tiles/s | 5.00 tiles/s | 0.00 | 17 ms | 0 | 0 |
| 92 ms | 30 Hz | 6 | 5.00 tiles/s | 5.00 tiles/s | 0.00 | 0 ms | 0 | 0 |
| 100 ms | 60 Hz | 6 | 5.00 tiles/s | 5.00 tiles/s | 0.00 | 50 ms | 0 | 0 |
| 100 ms | 30 Hz | 6 | 5.00 tiles/s | 5.00 tiles/s | 0.00 | 33 ms | 0 | 0 |
| 150 ms | 60 Hz | 6 | 5.00 tiles/s | 5.00 tiles/s | 0.33 | 100 ms | 0 | 0 |
| 150 ms | 30 Hz | 6 | 5.00 tiles/s | 5.00 tiles/s | 0.00 | 67 ms | 0 | 0 |

Every bound of `docs/send-pipeline-depth.md` holds. On the local link 0 of 450 presses teleport
at 60 Hz and 2 of 450 at 30 Hz (3 of 450 there); at 100 and 150 ms none of 400 does. 22 of 480
second directions are refused (25 there), every one "queue full", with north 156 to 197 ms after
east on the page. 61 of 200 presses at 150 ms each way stand still 100 ms or more after their first movement
(64 there). A held walk moves 5.00 tiles a second at 75, 85, 92, 100 and 150 ms each way at both
rates. The one change the slice makes to the own avatar's sends is one `release_move` at the
last key up.

## Applied at accept: measured, in use

The module applies a movement input in the reducer call that accepts it and dates it into a slot
(`game_core::next_slot`, or `next_held_slot` for a held step), and the tick publishes the result
(`ARCHITECTURE.md`, "Movement"). This is the only mode. At the date of this section the module
held a second one, `MOVE_APPLY = Tick`, in which the tick applied one queued input per character;
it is deleted with `MOVE_APPLY`. This section is the
two modes compared with a client that sends one step at a time: the extended probe's walk with a
turn, with the base build (`14f936cb`)
and a build of the same module with `Accept` side by side on one rig, same seeds, same load, 125
walks a cell, 2026-12-10. The client is the same in both: one step in flight, and a second on a
slow link.

| Added delay each way | Rate | Build | Walks measured | B drew the walker past the corner | Largest | Steps B drew in 180 ms or less | Walks of 21 steps | Walks the probe gave up on |
|---|---|---|---|---|---|---|---|---|
| none | 60 Hz | `14f936cb` | 125 | 0 | 0 | 0 % | 16 | 0 |
| none | 60 Hz | `Accept` | 125 | 0 | 0 | 0 % | 16 | 0 |
| none | 30 Hz | `14f936cb` | 125 | 0 | 0 | 1 % | 32 | 0 |
| none | 30 Hz | `Accept` | 125 | 0 | 0 | 0 % | 33 | 0 |
| 100 ms | 60 Hz | `14f936cb` | 125 | 0 | 0 | 0 % | 12 | 0 |
| 100 ms | 60 Hz | `Accept` | 38 | 30 | 0.5 tile | 28 % | 17 | 4 |
| 100 ms | 30 Hz | `14f936cb` | 125 | 0 | 0 | 0 % | 25 | 0 |
| 100 ms | 30 Hz | `Accept` | 57 | 49 | 0.5 tile | 29 % | 27 | 3 |
| 150 ms | 60 Hz | `14f936cb` | 125 | 0 | 0 | 0 % | 11 | 0 |
| 150 ms | 60 Hz | `Accept` | 26 | 20 | 0.5 tile | 28 % | 11 | 4 |
| 150 ms | 30 Hz | `14f936cb` | 125 | 0 | 0 | 0 % | 22 | 0 |
| 150 ms | 30 Hz | `Accept` | 106 | 91 | 0.5 tile | 26 % | 49 | 8 |

On a link with no added delay the two builds draw alike: no walk past the corner, every step
drawn in about 200 ms, and B's longest stand-still inside a walk is 0 ms on `Accept` against
167 ms on the base. At 100 and 150 ms each way `Accept` draws the walker half a tile past the
corner and back in 190 of 227 walks (77 to 86 % a cell) against 0 of 500 on the base; a quarter
of the steps B draws take 180 ms or less and as many take 222 ms or more, where every step of
the base takes 200 ms; and B's renderer places the sprite in 2 to 5 % of walk frames against
0 %. Each of the four `Accept` cells on a delayed link ended early, at 42, 60, 30 and 114 walks:
the walker's character was in a wild battle (the server refused its next 200 inputs
`"cannot move during an ongoing battle"`), which the probe cannot leave; the probe's walk
reaches encounter ground only by overrunning its corner.

On a slow link the client keeps a pair of steps in flight. The tick applies one of a queued
pair and publishes one tile; `Accept` applies both when they arrive, so the next tick can
publish a row two tiles on, which is what a step drawn in 180 ms or less beside one of 222 ms
or more is. The server's own log of the `Accept` cells shows how far ahead of its arrival a
move is dated, over every move accepted in the cell's database (the walks and the walks between
them):

| Added delay each way | Rate | Moves accepted | Slot starts more than 200 ms after arrival | Largest lead | Refused `"too early"` |
|---|---|---|---|---|---|
| none | 60 Hz | 3,011 | 934 | 371 ms | 0 |
| none | 30 Hz | 3,011 | 794 | 352 ms | 0 |
| 100 ms | 60 Hz | 1,202 | 293 | 405 ms | 0 |
| 100 ms | 30 Hz | 1,569 | 279 | 372 ms | 0 |
| 150 ms | 60 Hz | 914 | 144 | 384 ms | 0 |
| 150 ms | 30 Hz | 3,188 | 325 | 369 ms | 0 |

A quarter to a third of the moves are dated more than a step ahead even with no added delay.
The client sends the next step once the last one is acknowledged, and under `Accept` the
acknowledgement comes with the first tick after the step was accepted, where the base sends it
with the tick that applied the step; the run did not trace the lead further than that. No move
was refused `"too early"`, none `"moving"` or `"effect pending"` (the walk makes no range-gated
call and passes no door). One row read `Walking` 201 ms past its last slot's end; every other
row read `Idle` within 200 ms of it.

Not run on `Accept`, because the walk with a turn had already decided it: the links of 250 ms,
40 to 120 ms and 20 to 140 ms, the stall rows, the own avatar's send-pipeline probe, the
fifteen walkers, and the door, encounter and burst rows, which the rig then lacked. `Accept`
waits on a client that sends a held walk's steps by the slide's end and not by the
acknowledgement; that client and its run are the next section.

## The cadence sender: measured, in use

The client's one sender (`ARCHITECTURE.md`, "Prediction and reconciliation"): a press sends its
`Face`, and a held key sends one `Step` on the frame the own predicted slide ends, with at most
two `Step` calls and three inputs whose reducer promise has not settled. It is made for a server
that applies an input when it accepts it. At the date of this section the client also held the
ack-paced sender, selected by `VITE_MR_MOVE_SENDER=ack`, and the module the `Tick` mode; both are
deleted. This section is the run that decided it: the walk with a turn, with the
base (`d2573ed1`: `Tick`, the ack-paced sender) and a build with both switches turned
(`Accept`, the cadence sender) as pairs of processes on one rig, same seeds, same load, 125
walks a cell, 2026-12-11 (decision issue monster-realm#977). "Both" below is that second build.

### No walk past its corner

| Added delay each way | Rate | Build | Walks measured | B drew the walker past the corner | Largest | Steps B drew in 180 ms or less | Walks the probe gave up on | Inputs refused |
|---|---|---|---|---|---|---|---|---|
| none | 60 Hz | `d2573ed1` | 125 | 0 | 0 | 0 % | 0 | 0 |
| none | 60 Hz | both | 125 | 0 | 0 | 0 % | 0 | 0 |
| none | 30 Hz | `d2573ed1` | 125 | 0 | 0 | 0 % | 0 | 0 |
| none | 30 Hz | both | 125 | 0 | 0 | 1 % | 0 | 0 |
| 100 ms | 60 Hz | `d2573ed1` | 125 | 0 | 0 | 0 % | 0 | 0 |
| 100 ms | 60 Hz | both | 125 | 0 | 0 | 0 % | 0 | 0 |
| 100 ms | 30 Hz | `d2573ed1` | 125 | 0 | 0 | 1 % | 0 | 0 |
| 100 ms | 30 Hz | both | 125 | 0 | 0 | 2 % | 0 | 0 |
| 150 ms | 60 Hz | `d2573ed1` | 125 | 0 | 0 | 0 % | 0 | 0 |
| 150 ms | 60 Hz | both | 125 | 0 | 0 | 0 % | 0 | 0 |
| 150 ms | 30 Hz | `d2573ed1` | 125 | 0 | 0 | 1 % | 0 | 0 |
| 150 ms | 30 Hz | both | 125 | 0 | 0 | 0 % | 0 | 0 |
| 250 ms | 60 Hz | `d2573ed1` | 125 | 0 | 0 | 0 % | 0 | 0 |
| 250 ms | 60 Hz | both | 125 | 0 | 0 | 0 % | 0 | 0 |
| 250 ms | 30 Hz | `d2573ed1` | 125 | 0 | 0 | 0 % | 0 | 0 |
| 250 ms | 30 Hz | both | 125 | 0 | 0 | 1 % | 0 | 0 |
| 40 to 120 ms | 60 Hz | `d2573ed1` | 123 | 3 | 0.38 tile | 0 % | 2 | 11 |
| 40 to 120 ms | 60 Hz | both | 125 | 0 | 0 | 9 % | 0 | 0 |
| 40 to 120 ms | 30 Hz | `d2573ed1` | 122 | 0 | 0 | 1 % | 3 | 2 |
| 40 to 120 ms | 30 Hz | both | 125 | 0 | 0 | 9 % | 0 | 0 |
| 20 to 140 ms | 60 Hz | `d2573ed1` | 15 | 0 | 0 | 0 % | 1 | 1 |
| 20 to 140 ms | 60 Hz | both | 125 | 0 | 0 | 14 % | 0 | 0 |
| 20 to 140 ms | 30 Hz | `d2573ed1` | 123 | 1 | 0.17 tile | 1 % | 2 | 4 |
| 20 to 140 ms | 30 Hz | both | 125 | 0 | 0 | 15 % | 0 | 0 |

With both switches turned B draws no walk of 1,500 past its corner, on any link, and no walk
past its stop; the base draws 4 of 1,383 past the corner and 4 past the stop, all on the two
uneven links. The server refuses no input of the 1,500 walks; it refuses 18 of the base's, each
`"queue full"`, on the uneven links. The probe gives up on no walk; it gives up on 8 of the
base's, and the base's cell at 20 to 140 ms and 60 Hz ended at 16 walks when the walk back to
the start did not arrive. A second wave on the same build, 40 walks a cell on the links of "The
largest number of inputs accepted past the newest own row" below, has no walk of 400 past its
corner either and no refusal.

The cadence sender alone does not hold the corner. Under `Accept` the step onto the corner tile
and the turn made there can be accepted between two ticks, and B then receives one row: a tile
on, facing the new way. The store marks a row that changes tile and does not face along its
step as a turn (`client/src/net/store.ts`, `turnedInPlace`), so the renderer does not continue
the straight walk through it. At 100 ms each way, 40 walks a rate: without that rule B drew the
walker half a tile past the corner in 30 of 40 walks at 60 Hz and 30 of 40 at 30 Hz; with it,
0 of 80, as on the base.

### What a watcher is shown stands still more often

| Added delay each way | Rate | Build | B: stand-stills of 50 ms or more, per walk | Of 100 ms or more, per walk | Walks with an excess | Longest on B | A's own screen: of 50 ms or more, per walk | Longest on A's own screen |
|---|---|---|---|---|---|---|---|---|
| none | 60 Hz | `d2573ed1` | 0.99 | 0.98 | 0 | 167 ms | 1.00 | 217 ms |
| none | 60 Hz | both | 0.87 | 0.83 | 5 | 383 ms | 1.00 | 150 ms |
| none | 30 Hz | `d2573ed1` | 0.98 | 0.92 | 0 | 167 ms | 1.01 | 233 ms |
| none | 30 Hz | both | 0.85 | 0.82 | 4 | 467 ms | 1.00 | 167 ms |
| 100 ms | 60 Hz | `d2573ed1` | 0.99 | 0.98 | 0 | 167 ms | 1.16 | 217 ms |
| 100 ms | 60 Hz | both | 0.90 | 0.86 | 5 | 500 ms | 1.00 | 150 ms |
| 100 ms | 30 Hz | `d2573ed1` | 0.99 | 0.95 | 0 | 167 ms | 1.06 | 233 ms |
| 100 ms | 30 Hz | both | 0.94 | 0.88 | 7 | 467 ms | 1.00 | 167 ms |
| 150 ms | 60 Hz | `d2573ed1` | 1.01 | 1.00 | 0 | 167 ms | 1.56 | 217 ms |
| 150 ms | 60 Hz | both | 0.86 | 0.81 | 4 | 283 ms | 1.00 | 150 ms |
| 150 ms | 30 Hz | `d2573ed1` | 1.00 | 0.94 | 0 | 167 ms | 1.53 | 233 ms |
| 150 ms | 30 Hz | both | 0.78 | 0.73 | 2 | 500 ms | 1.00 | 167 ms |
| 250 ms | 60 Hz | `d2573ed1` | 1.14 | 1.00 | 0 | 400 ms | 9.50 | 433 ms |
| 250 ms | 60 Hz | both | 4.28 | 0.57 | 0 | 383 ms | 9.03 | 167 ms |
| 250 ms | 30 Hz | `d2573ed1` | 1.01 | 1.00 | 0 | 367 ms | 9.50 | 433 ms |
| 250 ms | 30 Hz | both | 1.95 | 0.22 | 0 | 533 ms | 9.06 | 167 ms |
| 40 to 120 ms | 60 Hz | `d2573ed1` | 1.07 | 0.40 | 0 | 400 ms | 5.13 | 417 ms |
| 40 to 120 ms | 60 Hz | both | 1.82 | 1.32 | 49 | 700 ms | 1.00 | 150 ms |
| 40 to 120 ms | 30 Hz | `d2573ed1` | 0.86 | 0.39 | 0 | 433 ms | 5.45 | 400 ms |
| 40 to 120 ms | 30 Hz | both | 1.54 | 1.23 | 43 | 633 ms | 1.00 | 167 ms |
| 20 to 140 ms | 60 Hz | `d2573ed1` | 0.87 | 0.40 | 0 | 400 ms | 7.60 | 450 ms |
| 20 to 140 ms | 60 Hz | both | 2.06 | 1.83 | 69 | 667 ms | 1.00 | 150 ms |
| 20 to 140 ms | 30 Hz | `d2573ed1` | 0.62 | 0.35 | 0 | 400 ms | 7.29 | 400 ms |
| 20 to 140 ms | 30 Hz | both | 1.90 | 1.75 | 62 | 733 ms | 1.00 | 167 ms |

On the walker's own screen the pair is the better build on every link: one stand-still a walk,
the turn's 150 ms, where the base has 5.1 to 7.6 a walk on the uneven links and 1.53 to 1.56
at 150 ms each way. At 250 ms each way both stand still nine times a walk (9.0 against 9.5):
two unsettled steps cover a round trip of 400 ms, and this one is 500 ms.

On B's screen it is the worse one; the game owner accepted that cost and turned both switches
on (decision issue monster-realm#977).

- **Uneven links.** B is shown 1.23 to 1.83 stand-stills of 100 ms or more a walk against 0.35
  to 0.40, more than its own count in 43 to 69 of 125 walks against none, the longest 633 to
  733 ms against 400 to 433 ms, and 9 to 15 % of steps drawn in 180 ms or less against 0 to
  1 %.
- **Even links** (none, 100 and 150 ms). B is shown fewer stand-stills a walk than on the base
  (0.73 to 0.88 of 100 ms or more against 0.92 to 1.00), but more than the walker's own in 2 to
  7 of 125 walks against none, and the longest is 283 to 500 ms against 167 ms. "Applied at
  accept" recorded 0 ms for `Accept` with the ack-paced sender on a local link.
- **250 ms each way.** 1.95 to 4.28 stand-stills of 50 ms or more a walk against 1.01 to 1.14
  (0.22 to 0.57 of 100 ms or more against 1.00), and B draws the walker back 3 px or more at
  the turn in 14 and 15 of 125 walks against none.

The cause is in what the tick publishes. Under `Tick` each tick applies one queued step and
publishes it, so B's rows are a tile apart and 200 ms apart however unevenly the inputs arrive.
Under `Accept` an input is applied when it arrives and the tick publishes the latest applied
state: the cadence sender's steps arrive a step apart on the walker's clock plus the uplink's
delay, so when that delay varies one tick finds no new tile and a later one finds two. The
server's log of the pair's cells, over every move accepted in the cell's database:

| Added delay each way | Rate | Moves accepted | Slot starts more than 200 ms after arrival | Largest lead | Refused `"too early"` |
|---|---|---|---|---|---|
| none | 60 Hz | 3,011 | 4 | 211 ms | 0 |
| none | 30 Hz | 3,011 | 1 | 212 ms | 0 |
| 100 ms | 60 Hz | 3,011 | 7 | 204 ms | 0 |
| 100 ms | 30 Hz | 3,011 | 1 | 201 ms | 0 |
| 150 ms | 60 Hz | 3,011 | 0 | 186 ms | 0 |
| 150 ms | 30 Hz | 3,011 | 0 | 186 ms | 0 |
| 250 ms | 60 Hz | 3,011 | 0 | 132 ms | 0 |
| 250 ms | 30 Hz | 3,011 | 0 | 166 ms | 0 |
| 40 to 120 ms | 60 Hz | 3,011 | 63 | 273 ms | 0 |
| 40 to 120 ms | 30 Hz | 3,011 | 76 | 280 ms | 0 |
| 20 to 140 ms | 60 Hz | 3,011 | 88 | 315 ms | 0 |
| 20 to 140 ms | 30 Hz | 3,011 | 93 | 313 ms | 0 |

The log holds no `"effect pending"` and no `"queue full"` refusal either. Two rows read
`Walking` 201 ms past their last slot's end, one in each 30 Hz cell of the uneven links. With the ack-paced sender on `Accept` 144 to 934 moves a cell were dated more than a step
ahead ("Applied at accept").

### Presses and turns

Medians of each cell, base then pair.

| Added delay each way | Rate | Keydown to A's own first pixel | Keydown to B's first pixel | Turn press to A's own first pixel in the new direction | To B's | Release to B at rest |
|---|---|---|---|---|---|---|
| none | 60 Hz | 23 / 23 ms | 158 / 166 ms | 416 / 365 ms | 582 / 482 ms | 376 / 275 ms |
| none | 30 Hz | 50 / 47 ms | 173 / 158 ms | 432 / 397 ms | 566 / 482 ms | 373 / 286 ms |
| 100 ms | 60 Hz | 23 / 23 ms | 372 / 370 ms | 416 / 366 ms | 782 / 682 ms | 554 / 481 ms |
| 100 ms | 30 Hz | 50 / 52 ms | 370 / 370 ms | 432 / 366 ms | 765 / 682 ms | 567 / 476 ms |
| 150 ms | 60 Hz | 23 / 24 ms | 458 / 462 ms | 416 / 366 ms | 782 / 782 ms | 560 / 587 ms |
| 150 ms | 30 Hz | 43 / 46 ms | 472 / 460 ms | 432 / 398 ms | 781 / 798 ms | 558 / 612 ms |
| 250 ms | 60 Hz | 24 / 23 ms | 824 / 772 ms | 616 / 366 ms | 1,183 / 1,015 ms | 900 / 859 ms |
| 250 ms | 30 Hz | 49 / 50 ms | 834 / 807 ms | 632 / 399 ms | 1,182 / 1,032 ms | 906 / 890 ms |
| 40 to 120 ms | 60 Hz | 23 / 23 ms | 407 / 376 ms | 388 / 366 ms | 732 / 666 ms | 573 / 527 ms |
| 40 to 120 ms | 30 Hz | 49 / 52 ms | 440 / 388 ms | 432 / 366 ms | 732 / 666 ms | 576 / 537 ms |
| 20 to 140 ms | 60 Hz | 24 / 23 ms | 414 / 409 ms | 415 / 366 ms | 798 / 698 ms | 670 / 558 ms |
| 20 to 140 ms | 30 Hz | 53 / 50 ms | 473 / 409 ms | 432 / 366 ms | 749 / 699 ms | 627 / 566 ms |

The own first pixel of a press is where it was: 23 to 24 ms at 60 Hz and 46 to 52 ms at 30 Hz.
The probe of `docs/send-pipeline-depth.md` on the same build is in that document ("The cadence
sender: measured, in use"): no teleport in 1,300 presses, no second direction refused in
480, no pause at a walk's start at 150 ms each way in 200, 5.00 tiles a second from 75 to
150 ms each way. `client/e2e/tap-to-turn.spec.ts` passes 40 of 40 on the build
(`--repeat-each=10`).

### A stalled uplink

The rows of "A stalled uplink" on the pair, a local link, 100 walks a cell. The base's figures
are in that section; it was not run beside these.

| Uplink stall | Rate | Walks | Refused `"too early"` | Inputs handed to the frozen uplink: most | Largest lead in the cell | B: stand-stills of 50 ms or more, per walk | A's own screen, per walk | Longest on A's own screen | B draws the walker back, per 100 walks: at the stop | At the turn | Elsewhere | B drew the walker past the stop | Walks the probe gave up on |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 1 s, key held | 60 Hz | 100 | 0 | 2 | 486 ms | 3.80 | 2.00 | 617 ms | 0 | 0 | 99 | 0 | 0 |
| 1 s, key held | 30 Hz | 100 | 0 | 2 | 486 ms | 3.79 | 2.00 | 633 ms | 0 | 1 | 99 | 0 | 0 |
| 1 s, key released inside it | 60 Hz | 100 | 0 | 2 | 200 ms | 2.85 | 1.00 | 150 ms | 71 | 0 | 29 | 0 | 0 |
| 1 s, key released inside it | 30 Hz | 100 | 0 | 2 | 200 ms | 2.85 | 1.00 | 167 ms | 81 | 1 | 19 | 0 | 0 |
| 1 s, then the turn | 60 Hz | 100 | 0 | 3 | 541 ms | 3.05 | 1.05 | 667 ms | 0 | 100 | 0 | 0 | 0 |
| 1 s, then the turn | 30 Hz | 100 | 0 | 3 | 543 ms | 3.06 | 1.04 | 667 ms | 0 | 100 | 0 | 0 | 0 |
| 2.5 s, key held | 60 Hz | 100 | 0 | 2 | 488 ms | 3.75 | 2.00 | 2,117 ms | 0 | 0 | 100 | 0 | 0 |
| 2.5 s, key held | 30 Hz | 100 | 0 | 2 | 487 ms | 3.78 | 2.00 | 2,133 ms | 0 | 0 | 99 | 0 | 0 |
| from the release, 3 s | 60 Hz | 100 | 0 | 1 | 201 ms | 0.91 | 1.00 | 150 ms | 99 | 1 | 0 | 95 | 0 |
| from the release, 3 s | 30 Hz | 100 | 0 | 0 | 201 ms | 0.77 | 1.00 | 167 ms | 98 | 0 | 0 | 98 | 0 |

Every walk of the 1,000 ends with the walker's predicted tile on the server's, B at rest on the
walk's last tile, and no input refused. At most two steps and a turn wait in the frozen uplink,
which is what `TOO_EARLY_MS` (550 ms) has room for when they arrive together: the largest lead
in any cell is 543 ms. The two steps that arrive together leave the server's chain 400 ms ahead
of the walker's for the rest of the held walk, and the sender's lead estimate keeps that offset
for as long as the walk lasts, so a press at the corner waits until the server would accept it
(an estimate that replays only the newest eight inputs loses the offset: in the two held rows
42 to 50 inputs of 100 walks were then refused `"too early"`).

Beside the recorded base: the walker's own screen stands still 617 to 633 ms in a 1 s stall
against 1,000 ms, and B is not drawn back at the stop after a held stall (100 per 100 stops
there). B is drawn back half a tile once elsewhere in the walk in 99 to 100 of 100 held-stall
walks, as there. After "1 s, then the turn" B is drawn back at the turn in every walk and nowhere
else in it, against 9 to 18 in 100 at the turn and 82 to 91 elsewhere, and B's stand-stills are
3.75 to 3.80 a walk in the held rows against 3.0. When the
release is lost for 3 s B draws the walker half a tile past its stop and back in 95 and 98 of
100 walks; the recorded base draws it back at 100 of 100 stops.

### The largest number of inputs accepted past the newest own row

For the encounter countdown's horizon (`wr261204-l`): at every frame of the walker's page, the
largest sequence number whose reducer promise has settled less the acknowledged sequence number
of the newest own row in the store, and the last sequence number sent less the same. The pair,
40 walks a cell, 2026-12-11.

| Added delay each way | Rate | Frames | Accepted past the newest own row: most | Walks that reach it | Share of frames at 0 / 1 / 2 / 3 | Sent past it: most |
|---|---|---|---|---|---|---|
| none | 60 Hz | 12,266 | 2 | 35 of 40 | 60 / 38 / 2 / 0 % | 2 |
| none | 30 Hz | 6,131 | 2 | 36 of 40 | 64 / 34 / 2 / 0 % | 2 |
| 100 ms | 60 Hz | 12,729 | 2 | 38 of 40 | 62 / 36 / 2 / 0 % | 3 |
| 100 ms | 30 Hz | 6,391 | 2 | 33 of 40 | 65 / 33 / 2 / 0 % | 3 |
| 150 ms | 60 Hz | 12,976 | 2 | 38 of 40 | 63 / 35 / 2 / 0 % | 4 |
| 150 ms | 30 Hz | 6,505 | 2 | 35 of 40 | 64 / 34 / 2 / 0 % | 4 |
| 40 to 120 ms | 60 Hz | 12,806 | 2 | 38 of 40 | 63 / 35 / 2 / 0 % | 3 |
| 40 to 120 ms | 30 Hz | 6,434 | 3 | 2 of 40 | 62 / 35 / 2 / 0 % | 3 |
| 20 to 140 ms | 60 Hz | 12,926 | 3 | 3 of 40 | 65 / 32 / 3 / 0 % | 4 |
| 20 to 140 ms | 30 Hz | 6,463 | 3 | 2 of 40 | 64 / 33 / 3 / 0 % | 4 |

Three is the most, in 7 walks of 400, all on the uneven links, for 2 to 8 frames a cell.

The countdown as built (`wr261204-l`, protocol 14) takes that 3 as `ENCOUNTER_HORIZON`. The pair
was not run on it: how often a walk on these links is refused `"effect pending"` (a step onto an
encounter tile whose slot starts more than 150 ms ahead holds the next input until it is due),
and whether the hint a walker's page holds names the input a battle starts on, are not measured
(the simulation and the e2e of "The encounter stop" cover the own avatar off the pair).

### Not run on the pair

- **A door.** No door row ran on the pair: the effect lead at a door, a door step after a stall,
  a walk that ends on a door tile, and the share of the own slide drawn before the map swaps are
  held there by the unit tests of `client/src/shell/movement.test.ts` and
  `server-module/src/movement.rs` alone. The rig's door rows are in "The A/B night: three renderers on the rig's rows".
- **A tap that turns, followed at once by a tap.** The held form is in
  `docs/send-pipeline-depth.md`: a press of a direction the character does not face draws its
  step a median of 174 to 175 ms after the keydown at 60 Hz and 197 to 200 ms at 30 Hz.
- **The base's stall rows beside the pair's**, the fifteen walkers, and a stall on a link with
  delay.
- **The walks, the count of inputs accepted past the newest own row and the send-pipeline probe
  on the sender as built.** The stall rows above are of the sender as built. The other tables of
  this section, and those of `docs/send-pipeline-depth.md`, are of that sender before three
  rules of it were written: a press that meets the caps on unsettled calls is kept, a battle
  intro's hold is counted from its own asking, and a correction that leaves the drawn tile
  keeps the drawn slot's end.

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

## Move events: measured, in use

The module holds a public event table, `move_event`, and publishes one row for each change in a
character's input when it accepts the input: the first move after rest, a move in another
direction, a turn, the first bump of a run, a jump and a stop. A steady step and a steady bump
publish nothing (`ARCHITECTURE.md`, "Movement"; `game-core/src/move_event.rs`). The client
subscribes each wanted zone's events beside its
rows and keeps the newest eight a character; the watcher draws from them ("The watcher"). This
section is the run on a scratch build of the slice's module with `MOVE_APPLY` set to `Accept`
("How to repeat"; the module of that date published them only where an input was applied when it
was accepted), 2026-12-11, the module at commit `ae744f0b`. The rule changed after it in two cases
none of these runs reaches (a hold that has lapsed publishes no stop; the debt's time never
moves back), so the walk and the 48 tap-walkers were run once more at commit `ff37aea0`
("Bytes per subscriber", "A change on more steps").

### Each observer is delivered its own zone's events

Two walkers and two observers, as in "A per-zone filtered subscription delivers": one walker in
zone 0, one walked through the warp into zone 1, each then walking three steps one way and two
back, then releasing; each observer subscribed to
`SELECT * FROM move_event WHERE zone_id = <its zone>`.

| | Zone 0 observer | Zone 1 observer |
|---|---|---|
| Events of the walker in its zone | `Move` (seq 1), `Move` (seq 4), `StopReleased` (seq 5) | `Move` (seq 7), `Move` (seq 10), `StopReleased` (seq 11) |
| Events of the other zone's walker | 0 | 0 |
| Rows in its client cache afterwards | 0 | 0 |
| `on_delete` calls | 0 | 0 |

Each walk of five steps is three events: the first move, the move that turns back, the stop. On
its way to zone 1 the second walker gave the zone 0 observer `Move` (seq 1) and `StopWarp`
(seq 4), and the zone 1 observer its first `Move` there (seq 5) and a `StopReleased` (seq 6): a
warp's stop is published in the zone the character leaves. No input was refused.

### Bytes per subscriber

The bot of "Bytes per walker", rebuilt ("How to repeat"): zone 0 filled to 50 players, two
subscribers that stand still and 48 others of whom 0, 15 or 48 walk row 1 between x = 2 and
x = 7, one `Step` every 200 ms each, each starting at a random moment of its two-second lap.
Both subscribers hold the client's subscriptions; one also holds
`move_event WHERE zone_id = 0`, which is what the client holds. 30 s a level after 5 s of
walking, counted as in "Bytes per walker". A walker turns back once a second, so it publishes
one event a second.

| Walkers of 50 | Run | Without the event | With the event | Event rows a second | Added by the event | Added per event row | Messages a second, without / with |
|---|---|---|---|---|---|---|---|
| 0 | 1 | 235 B/s | 235 B/s | 0.0 | 0 B/s |  | 1.5 / 1.5 |
| 0 | 2 | 224 B/s | 224 B/s | 0.0 | 0 B/s |  | 1.4 / 1.4 |
| 15 | 1 | 2,464 B/s | 3,796 B/s | 15.0 | 1,332 B/s | 88.8 B | 5.0 / 20.0 |
| 15 | 2 | 2,592 B/s | 3,927 B/s | 15.0 | 1,335 B/s | 89.0 B | 5.0 / 20.0 |
| 48 | 1 | 6,205 B/s | 10,472 B/s | 48.0 | 4,267 B/s | 88.9 B | 5.0 / 52.2 |
| 48 | 2 | 6,460 B/s | 10,725 B/s | 48.0 | 4,265 B/s | 88.9 B | 5.0 / 52.1 |

No input was refused in either run, and every walker's inputs were accepted at 5.0 a second.
Every event row was a `Move`. The subscriber without the event subscription received no event
row, and neither subscriber's cache held one afterwards.

The run at commit `ff37aea0` gave 3,758 B/s at 15 of 50 walking and 10,542 B/s at 48 of 50 with
the event (2,423 and 6,272 B/s without), 15.0 and 48.0 event rows a second, no input refused.

- **A subscriber with the event downloads 3.8 to 3.9 KB/s at 15 of 50 walking and 10.5 to
  10.7 KB/s at 48 of 50.** The slice's bounds are 6.5 and 19 KB/s.
- **An event row adds 89 bytes**, at every level: one transaction with one small row. A walker
  that publishes one a second adds 89 B/s to each subscriber of its zone.
- **The zone commits publicly 20 times a second at 15 walkers and 53 at 48**: the tick's five and
  one for each event row. At 48 walkers the 53 arrive as 52 messages.
- **The tick's rows cost more on this build than on the `Tick` build.** Without the event the
  subscriber downloads 2.5 to 2.6 KB/s at 15 walkers and 6.2 to 6.5 KB/s at 48; the same bot
  against the slice's module built with `Tick` gives 2.1 and 5.1 KB/s ("The `Tick` build").
  What in the rows differs was not looked into.

### A change on more steps

The same zone with walkers that change direction more often than once a second, and with
walkers that tap: one `Step` and its `release_move` 100 ms later, every 200 ms. One run each.

| Walkers of 50 | Pattern | Without the event | With the event | Event rows a second | Kind | Added per event row | Messages a second, with |
|---|---|---|---|---|---|---|---|
| 15 | three changes of direction a second | 2,479 B/s | 6,484 B/s | 45.0 | `Move` | 89.0 B | 49.5 |
| 48 | three changes of direction a second | 6,411 B/s | 19,204 B/s | 144.0 | `Move` | 88.8 B | 144.1 |
| 15 | a change of direction on every step | 2,535 B/s | 9,206 B/s | 75.0 | `Move` | 88.9 B | 79.1 |
| 48 | a change of direction on every step | 6,789 B/s | 28,096 B/s | 239.9 | `Move` | 88.8 B | 218.2 |
| 15 | tap-walking | 2,492 B/s | 9,156 B/s | 75.0 | `StopReleased` | 88.9 B | 72.2 |
| 48 | tap-walking | 6,316 B/s | 27,597 B/s | 239.8 | `StopReleased` | 88.7 B | 211.1 |

No input was refused. At commit `ff37aea0` the 48 tap-walkers cost a subscriber 27,214 B/s
(5,958 B/s without the event), 239.9 `StopReleased` rows a second in 194.6 messages.

- **48 tap-walking bots cost each subscriber 27.6 KB/s, and the zone commits publicly 245 times
  a second** (the tick's five and 239.8 event rows, in 211 messages). Every row is a stop: a
  stop is always published and spends a token, so the taps' own `Move` events find the bucket
  empty and are skipped. The movement design's estimate for this zone is 27.7 KB/s.
- **A walker that reverses on every step publishes every one of them**, five a second, and 48 of
  them cost 28.1 KB/s. Each reversal ends the held run before it, so it is published whatever
  the bucket holds, and it is itself a step that opens the next run. The bound on such events
  is one for each step onto a new tile, and this walk meets it at five a second.
- **At three changes a second, the bucket's rate, a zone of 48 walkers costs 19.2 KB/s** and one
  of 15 costs 6.5 KB/s: at the slice's bounds, and under the 20 KB/s budget by 4 %.
- Both patterns of five events a second put a full zone over the 20 KB/s budget, by 38 % and
  40 %. At 15 of 50 they are under half of it.

### The `Tick` build

The same bot against the slice's module built with `MOVE_APPLY = Tick`: one run.

| Walkers of 50 | Download, with or without the event subscription | Event rows a second | Messages a second |
|---|---|---|---|
| 0 | 213 B/s | 0.0 | 1.3 |
| 15 | 2,123 B/s | 0.0 | 5.0 |
| 48 | 5,091 B/s | 0.0 | 5.0 |

The two subscribers downloaded the same number of bytes at every level: a subscription to
`move_event` that delivers no row costs nothing a second.

## Publishing `held` only after a hold-committed step: modelled, not built

Stops are always published, and 48 tap-walking bots then cost a subscriber 27.6 KB/s against a
budget of 20 ("Bytes per subscriber"). The alternative on record is to publish the row's `held`
as true only once a `Step` is accepted while the hold was already in force (the second step of a
held walk), so that a tap is never continued by a watcher and needs no stop event. This section
models it. Every figure here is a model figure or an estimate from sizes measured above; nothing
was run.

**Bytes.** A tap-walker's stop goes away and its `Move` stays inside the bucket of 3 a second:
0.85 + 48 × 0.085 + 48 × 3 × (0.083 to 0.095) = 16.9 to 18.6 KB/s for 48 tap-walkers, under the
budget. The 48 walkers that reverse on every step are not helped: each reversal is accepted with
the hold in force, so it stays a run-ending change that is always published, and the 28.1 KB/s
measured for them stands.

**What a watcher draws.** The watcher reads `held` from rows alone, so its rules are the same
under either publication; what changes is when a row first says `held`.

| Case | Stops always published (the build) | `held` after a hold-committed step |
|---|---|---|
| A tap of the faced direction | the step, then the stop. A stop later than the step's drawn end (a link whose jitter exceeds the rest of the step) starts an implied tile and withdraws it | the step; no row is ever `held`, so nothing is implied and nothing can be withdrawn |
| A tap that turns, then a release | no movement | no movement |
| A held walk, first step | a `held` row is written within one tick of the first step's accept, so it is on the watcher before that step ends; the second step is implied if its own row is late | no `held` row can exist before the second step is accepted. The watcher stands on the first tile until the second step's row arrives |
| A held walk, later steps | implied step covers a late row | the same |
| The end of a held walk | a stop | a stop (the run stepped under a committed hold) |

The stand after the first step is the cost. The second step is accepted at its slot less the
sender's lead, and its row is written up to one tick (200 ms) later; the watcher can draw it from
about 10 ms before that write (the flat buffer, 10 ms in this model, with a lateness near
`Delta`). With no lead (a local link) the stand is 0 to 190 ms, about 90 ms on average, and 50 ms
or more in about three walks of four; with a lead of 100 ms it is 50 ms or more in about one walk
of five. Under the build's rule the same model gives no stand there.

**What it means for the watcher.** A run's stop is published under both rules, so the watcher
needs its stop rule either way, and the module is the same code under both: a tap is the case "no
implied step without a `held` row", and a tap-turn then a release is the case "no movement". The
alternative would trade the tap-walkers' bytes for a stand at the start of most held walks on an
even link, and leaves the reversing walkers over the budget. It is not built.

## The watcher

`client/src/render/remoteTimeline.ts` draws a remote character from its dated moves, and it draws
every remote, an NPC included: it is the one renderer of remotes. It became the default by the
operator's ruling M11
(the movement design, 2026-12-20 and 2026-12-21), made on the A/B night's figures after its
verdict did not favour it, and weighted by "Keep in mind that while optimizing all the metrics is important, the walkbacks, pauses, and locasl response times are slightly more noticable to players than the remote player's response times, and are more likely to be disruptive to a player's experience with the game. The highest priority is the overall player experience." No number in this section is a measurement on a
link; those are in "The overnight run", "The A/B night: three renderers on the rig's rows",
"The confirmation night", "The 80 ms buffer" and "The deletion's night", with the rows that are
over their bounds there.
The decision is in `docs/DECISIONS.md`, "The watcher: remotes drawn from dated moves"; the rows
the rig has not run are in "Not measured".

What it reads. The server dates every accepted input; the slot start of a character's newest move
is the row's `move_started_at_ms`. A `move_event` row carries a change of input with the tile and
the slot it begins on (`from`, `from_slot_ms`) and the character's facing before it
(`prev_dir`). The store hands the watcher a character's rows and events in the order they arrived
(`AuthoritativeStore.feed`); one connection delivers them in commit order.

What it draws, at one render time for every remote:

- **The render time** is the server-time estimate less `Delta` less the flat buffer of 80 ms
  (`renderTarget`, `INTERP_FLAT_BUFFER_MS`; movement design ruling M10, the value by decision
  issue <https://github.com/mdrewt/monster-realm/issues/1068>). It never decreases. It
  runs at 0.9 of wall time while ahead of that target and at 1/0.9 while behind, never crossing
  it; a target more than a step ahead is taken at once. While a compressed move is on screen the
  upper rate is wall speed, so the two speed-ups never stack.
- **A known move** starts at the latest of its slot, the end of the move before it and the render
  time of the first frame after it became known. One that starts late is drawn over 0.9 of its
  duration (a step in 180 ms, a turn in 135 ms).
- **One implied step.** While the newest row is `held` and the last known move is a step in the
  faced direction, one more step is drawn past it at cadence: onto a walkable tile only, never
  off a warp tile, never past an injected stop bound, never a second one, and not again after one
  was withdrawn until a new step is known.
- **A change event** makes the steps up to its `from` known, dated back from its slot by one step
  each, confirms an implied step on that path, and adds the change. A row ahead of the known tile
  along a straight walk, up to three tiles, does the same from the row's slot. A turn the watcher
  was never told of is added before those steps only where it fits the server's timeline.
- **A stop** (`StopReleased`, `StopLock`, `StopWarp`, `StopEncounter`) clears `held`. A row that
  is not held, faces another way or carries a newer slot on the same tile, and an event that is
  not the implied step (a stop, a turn, a bump, a jump, a move in another direction), withdraw
  the implied step: the remote is walked back to the known tile at walking speed from where it
  was drawn.
- **Placing.** The remote is drawn on a tile at once on its first row, a row no straight walk of
  three tiles reaches, an event whose `from` is behind the known tile or off the line of
  `prev_dir`, and when its slots say it has reached a tile two or more from where it is: where
  the last frame drew it while a move is under way, and otherwise where the moves whose time is
  over end, drawn or not (after a gap in the frames they were not).
  The steps up to an event's `from` are placed by their slots as a row's are, never by the
  event's distance, and only once a withdrawal under way has ended. A remote that has left is
  also placed on an event's `from` when that is two tiles or more from where it is drawn. The
  moves a placing skips are not drawn to their end and not reported, and the moves known after
  them are scheduled from the placing frame; a held walk placed on its newest tile goes on with
  its implied step from that frame.
- **Reduced motion**, and a frame with no reading of the server clock (the clock has no write
  sample yet), draw the newest row's tile, facing as the row faces, and nothing else.

The clock is sampled from row write stamps only ("The clock's offset: every update's stamp, and
the 60 s best"). An event's `accepted_at_ms` is never a sample:
the lateness of event stamps beside the tick rows' has not been measured, and until it is, one
late event could move every remote's render time.

`__game().why(id).watcher` reports the moves with their slots, scheduled starts and drawn
durations, the implied tile, `held` and what set it, the newest stamps, `Delta`, the target and
the render time; `__game().clock().watcher` is the fixed value `'on'` (the overnight runner
records it with each cell). `replay` in the module runs one
remote's rows, events and frames through a fresh clock and watcher: it draws what the resolver
draws for that remote while no other remote on screen is compressing and its watcher is not
restarted.

### A zone change

A remote's zone change is drawn on this timeline, not on receipt (`docs/DECISIONS.md`, "The
watcher: remotes drawn from dated moves", has the reason).

- **Entering.** A remote that appears in a zone the watchers were already drawing gets a watcher
  that draws nothing before `arrivalMs` of its row: the later of the row's write stamp and the
  end of the slot it carries, at most 2 steps after the write. A warp's arriving row carries the
  door step's slot, so the remote is first drawn on the arrival tile when its door step ends,
  and its known moves are walked from there. The watcher starts on the oldest row of the stay
  that had not taken effect when the frame before was drawn. A view's first frame, and the frame
  after the watcher's own zone change, hide nobody.
- **Leaving other than by a door.** The server publishes a leave event: a `Leave` row of
  `move_event`, to the zone left, in the transaction that takes the character out of it (the
  tick that applies a whiteout's return into another zone; a sign-out, which is also the first
  half of a reconnect into another zone; an erased or moved account). Its `from_slot_ms` and
  `accepted_at_ms` are that transaction's time, and its tile, facing and seq are the `character`
  row's. The watcher dates the departure at the event's `from_slot_ms` and stops drawing the
  remote at the render time of that date, never on receipt. The event's date replaces the date
  of a row of another zone or of a missed row, whichever the watcher was given first; neither of
  those replaces the event's.
- **Leaving by a door.** No leave event is published. A row of another zone (the client holds
  both zones) dates the departure at its `arrivalMs`; a remote gone from the store (the client
  holds only the zone left) is dated at the server-time estimate of the first frame that misses
  it, never on receipt of the delete and not earlier than the change by more than the clock
  reads behind (a frame, y9.10's bound). A row written while its slot is open, one step along
  its facing from the known tile onto a warp tile, makes that door step known.
- **The fallback.** A departure other than by a door whose delete arrives with no leave event
  (a lost event, a recorded night of an older server) is dated as a door's delete is: at the
  server-time estimate of the first frame that misses the row.
- **Either way.** The store keeps the feed of a character gone from it (the newest 64
  departures), and a move event for it, a leave event included, joins that feed. The departed
  remote's known moves are drawn on and no implied step starts. It is gone once the render time
  reaches the date, when its known moves end on a warp tile only after a frame has drawn it at
  rest there, and at the latest 4 steps of render time after the first frame that saw the
  departure. A remote no frame has drawn when it departs is not drawn. Rows after a departure
  are ignored by that watcher; a row back in the drawn zone (a door bounce, a walk back in)
  starts a new entering watcher while the departing one is drawn until gone, one entity per
  remote per frame.
- A change of the drawn zone drops every watcher. A frame with no clock reading and a
  reduced-motion frame draw by the row's zone on receipt.

### A held walk whose rows arrive in bursts, on an injected clock

The four row streams of the CI runs in which `np-a.9` failed (two rows on consecutive ticks, the
next two steps later), replayed through the watcher at 60 Hz with `Delta` at one frame, against
a stream of the same walk with a row every 400 ms:

| Stream | Largest gap between rows | Longest stand, recorded stream | Longest stand, steady 400 ms stream |
|---|---|---|---|
| 1 | 417 ms | 200.0 ms | 200.0 ms |
| 2 | 433 ms | 216.7 ms | 200.0 ms |
| 3 | 433 ms | 233.3 ms | 200.0 ms |
| 4 | 433 ms | 216.7 ms | 200.0 ms |

The implied step covers one step of a gap, and the remote stands for the rest of it. A stand is
at most the gap less one step plus a frame, so a row 433 ms after the one before it costs up to
250 ms; the 33 ms over the steady stream's stand is the stream's own longer gap. The remote is
never drawn backward in these streams and passes every tile in order.

### Limits on record

- A row cannot tell a first bump from a later one when the `Bump` event was not published (the
  event budget): a same-tile row with a newer slot is drawn as a bump.
- The steps a row or an event makes known are placed by their slots: only on a tile that is due,
  and only when the remote is two tiles or more from it. The distance is from where the remote
  is to the last due tile, so a walk out and back whose events arrive in one burst (a stall of
  about a second) is drawn out along its first steps and then placed back. While a move is under
  way the remote's place is the last frame's, which a gap in the frames makes stale.
- A remote that has left is also placed by distance: an event whose `from` is two tiles or more
  from where it is drawn puts it there, forward too, and whether or not the steps up to `from`
  are due. A slot can lie up to 550 ms ahead of the server's present and the render time trails
  it by `Delta` and the buffer, so such a remote can be put on a tile the server's timeline
  reaches up to that much later. The order of a burst decides which rule reads a door's
  `StopWarp`: fed after the other zone's row it places a remote two tiles or more from the door
  at once; fed before it, the remote is walked or placed by its steps' slots, and is gone on the
  first frame after it has rested on the door and the departure's date has come, at the latest
  4 steps of render time after the first frame that saw the departure.
- A row four tiles ahead is placed. A tick and the server's slot lead together hold four slot
  starts, so a burst after a stall can produce one.
- A row or an event that makes a walk in another direction known adds a turn before its first
  step wherever a turn fits between the newest slot seen and that step. A `Step` in a direction
  the character does not face takes no turn on the server, so such a walk can be drawn up to
  135 ms late.
- A jump is drawn as a step when the tile ahead is walkable on the watcher's map and as a bump
  otherwise; the next row corrects a wrong guess.
- A watcher starts over on the newest row, placed, when the last item it read is not among
  the 32 the store keeps: 32 or more arrived between two frames, or the character's departed
  feed was dropped (more than 64 later departures). Events that arrived after that row are not
  drawn.
- A leave event the watcher is not given leaves the fallback date: a watcher that starts over
  because its feed lost the items it had read (below) does not read the event, and neither does
  one whose departed feed was dropped. An NPC's character removed by a content sync publishes
  no leave event. More than 32 later events, or more than 64 later departures, before the next
  frame lose a departed remote's walk to the door: it is then dropped at the server time.
- With no clock sample yet a remote is drawn on its newest tile, and its watcher starts on the
  first frame with a clock reading, on the newest row: moves before that frame are not replayed.

## The encounter stop: built, in use for the own avatar

The own `character` row publishes the countdown to the next wild battle (`encounter_hint`). The
client folds the inputs it has sent past its newest own row over it (`game_core::predicted_stop`
through client-wasm) and sends no moving input past the input a battle starts on (`docs/DECISIONS.md`,
"Held keys: commit threshold and warp continuity"). At the date of this section the client had
two senders, and both did it; the one sender now does. The watcher takes a stop
bound from the same countdown (`game_core::taming::rules::stop_bound`) and starts no continued
step from that tile; it is in use for every remote.

None of this section is a rig run. The rig's encounter rows are in "The A/B night: three renderers on the rig's rows".

**Simulation** (`client/src/shell/movement.encounterSim.test.ts`). The client is the real module
registry, wasm included, on an injected clock: `shell/movement.ts` with the cadence sender, the
predictor, the store and the frame stack. The server is a model in the test: the accept-time
reducer (`apply_move_dated`, the seq guard, a costed step dated more than 150 ms ahead waits with
its countdown and refuses inputs `"effect pending"`, the battle's allowance of two inputs), the
countdown and its hint, and a 200 ms tick that publishes the row. The link delays every call,
reply, row and battle by `d` ms each way. Tall grass costs 14,624 a step, the zone 0 rate.

| What | Cells | Result |
| --- | --- | --- |
| A held walk East from (11,9) into the grass of row 9, the battle owed on the first to the sixth grass step | 0, 100 and 150 ms each way, 60 and 30 Hz; 200 encounters a cell | 1,200 of 1,200 battles start on the owed tile. Slide-backs: 0. Drawn past the battle's tile: 0. Moving inputs sent past the stop step: 0. Inputs refused: 0. The last frame is on the battle's tile. |
| The same walk with the countdown's arming lost on the step before the predicted stop, so no battle starts | 0, 100 and 150 ms each way, 60 Hz; 50 walks a cell | The walk goes on past the stop tile in 150 of 150. The longest wait from the stop step's send to the next step's is within `2d + 200` ms and one frame. No slide-back, no input refused. |
| A held walk of 15 steps on the floor of row 10, no hint | 75, 100 and 150 ms each way, 60 and 30 Hz; 4 walks a cell | 5.00 tiles a second from the third to the fifteenth step in all 24. At most 3 inputs past the newest own row when a moving input leaves. No input refused. |
| 450 presses from rest, each held for four tiles | local link, 60 and 30 Hz | Presses that draw the avatar a tile or more between two frames: 0 of 450 at 60 Hz; within the 3 of 450 allowed at 30 Hz. |
| A turn South pressed mid-walk | 150 ms each way, 60 Hz; 100 walks | The turn is sent in 100 of 100, no input is refused, and the walk ends drawn and predicted where the server has it. |

The model is not the module. The run against the module is the e2e below.

**Against the module** (`client/e2e/slow-link-walk.spec.ts`, one browser, the page's socket delayed
150 ms each way). A key is held across the four grass tiles of row 10, back and forth, until a wild
battle starts. The battle's tile is read from the `StopEncounter` move event the server publishes
at the start. In 10 of 10 runs the avatar ends on that tile, authoritative and predicted, is never
predicted past it, never moves against the direction held, and no input is refused. With the
countdown's verdict forced to "go" in the client (a run by hand, not in the spec), 3 of 4 runs end
one tile past the battle's tile: the server admits the step that was on the wire. The battles start
on the fifth grass step in five runs, the sixth in three, the seventh in one and the eighteenth in
one; the fifth is the earliest this walk allows when the countdown is armed on its first grass step
(a grace of 4 holds a battle off for three more inputs, and the next is the turn). The avatar's
longest pause before the stop step, recorded and not asserted, is one step (200 ms). The same
spec's floor walk keeps its bound (4 tiles a second or more over 8 tiles, no input refused).

**The watcher's bound.** For a remote whose row has a hint the bound is the row's own tile while
the row's last step still waits for its countdown (`stop_owed`), and otherwise the tile a fold
over one more step in the facing stops on. A fold alone would put the bound a tile too far in
the first case: while a step waits, the row shows the countdown as that step will leave it.
A remote that turns in place on an encounter tile until its grace runs out, the budget spent,
reads as owed too: its next continued step waits for the move event.
Unit tests only: `game-core/src/taming/rules_countdown_tests.rs`, `client-wasm/src/lib.rs`,
`client/src/render/renderResolver.test.ts` (the resolver asks once for each row it feeds and
passes the newest row's bound) and `client/src/render/remoteTimeline.test.ts` (no continued step
starts from the bound).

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

## Link profiles: committed traces a rig cell replays

**What this records.** The uneven links a rig cell can run on are committed files, so two builds
compared on one link meet the same delays walk for walk. The set below is synthetic. The pilot
of "The overnight run" replays its tuning traces; no run has replayed a held-out trace.

A profile is a pair of traces in the format of `docs/net-capture.md`, one for the uplink and one
for the downlink, under `client/e2e/net-profiles/`. Each synthetic trace is 120 s long with one
row every 50 ms (20 Hz); a message takes the delay of the last row at or before the trace time it
is sent at, and the trace wraps at its end. Every profile has a tuning pair and a held-out pair,
which differ only in their seeds; the 20 files have 20 different seeds (1204000 to 1204043).

| Profile      | Generator (up / down)   | Parameters                                                                                              | In the committed files                                                               |
| ------------ | ----------------------- | ------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `heavy-tail` | `heavy-tail` both ways  | 40 ms base, 10 ms jitter; 4 samples in 100 add a spike of 20 ms ÷ a uniform draw, at most 400 ms          | median 45 ms, 95th percentile 50 ms, largest 443 to 447 ms; 16 to 26 spikes of 100 ms or more a file |
| `bursty`     | `bursty` both ways      | good 30 ms, bad 150 ms, 15 ms jitter; a good period lasts 6 s on average, a bad one 2 s                   | 12 to 15 bad periods a file, 1.8 to 2.9 s long on average, 21 to 34 % of the time     |
| `ramp`       | `ramp` both ways        | 4 s at 30 ms, 3 s climbing to 180 ms, 3 s draining back, 10 ms jitter                                     | median 59 to 61 ms, 95th percentile 172 to 173 ms                                    |
| `loss-stall` | `loss-stall` / `steady` | 40 ms base, 8 ms jitter; the uplink is held for 200 to 400 ms about every 5 s; the downlink is never held | 22 holds in each uplink file, 200 to 400 ms long                                     |
| `step`       | `step` both ways        | 30 ms base, 10 ms jitter, 90 ms more from trace time 60 s on                                             | 30 to 40 ms before 60 s; 120 to 130 ms from 60 s on                                  |

- **A hold** delays a message sent at one of its sample instants until the hold ends, so
  everything sent in it comes out together and in order, as after a retransmission. A message
  sent between two samples takes the earlier sample's delay, so it comes out up to 50 ms after
  the hold ends.
- **The step** is in the trace, not in the cell: a walk reading from before 60 s meets the low
  latency, one from after it the high latency, and one that spans the end of the trace meets the
  jump back down.
- **Regeneration.** A synthetic file's header names its generator, parameters and seed, and
  `generateTrace` builds the file again from those alone, byte for byte: the generators use only
  exactly rounded operations (the four arithmetic ones, square root, remainder, rounding and
  minimum; no exponential, logarithm or power) on two seeded streams (one draw of jitter per
  sample, and the shape's own draws), rounded to a microsecond.
  `node scripts/net-profiles.mjs check` and the node tests fail when a file differs from its
  regeneration; the node tests also fail when a file differs from the spec `profileSpecs()`
  lists for it. `node scripts/net-profiles.mjs profiles` writes the set.
- **Recorded profiles: none committed.** The sessions of `docs/net-capture.md` go under
  `client/e2e/net-profiles/recorded/`; `recordedSplit` takes the first day's one-way files (`d1-…`)
  as tuning and the second day's (`d2-…`) as held-out.
- **Tuning against held-out.** `splitProblems` refuses a held-out trace that has a tuning trace's
  rows, shares a source with one (a transform of it, its source, or another transform of the same
  session) or shares a generator seed with one. It reads the hashes each header names, so a chain
  through a trace that is in neither set is not seen.

### How a cell replays a profile

`createProfileLink` (`scripts/net-profiles.mjs`) makes one link for the cell, and
`routeThroughLink` (`client/e2e/netProfiles.ts`) puts each page's socket on it: a pair of in-order
lanes per page, the uplink lane reading the profile's `up` trace and the downlink lane its `down`
trace. Every timer and clock read is the lane's.

`startWalk(k)` restarts every lane of the cell at one instant. A message sent after the call, x ms
after that instant, takes the delay at trace time k × W + x, modulo the trace's 120 s, where W is
the profile's walk window: 11 s for every profile of the set. Walk k therefore reads the same
stretch of the trace on both pages and in every run, whatever was sent before it. With W = 11 s,
which shares no factor with 120 s, walk k starts at trace second 11 k mod 120: 120 walks start
once at each whole second of the trace, and walk 120 reads what walk 0 read.

One thing carries over a walk's start: a lane never delivers a message before one sent ahead of
it, so a message still in a lane holds back a later one that drew a shorter delay. `startWalk`
returns `carriedMs`, the time until the last message already in any lane is due. Seen once, in a
two-page run of three short walks on `loss-stall` and on `bursty` (two contexts, each routed
through one link, the walker holding a key for two tiles): 26 to 45 ms, one downlink delay,
since the server's rows never stop, and 149 ms after a walk that ended in a `bursty` bad period.

When a page's socket closes, the route closes its other side with the same code and reason and
drops that socket's messages still in the lanes; the page's next socket uses the same lanes, and
its first messages wait their turn behind the dropped ones' delivery times. The pages are closed
before the link: a closed link's lanes refuse a send.

## The overnight run: the watcher on a link, and `Delta`'s percentile

**What this records.** The first night of the overnight experiment (`docs/net-experiment.md`): the
watcher (`client/src/render/remoteTimeline.ts`, `VITE_MR_REMOTE_WATCHER=on`) on the rig's links
beside the bounds set for it, and the pilot that ran `DELTA_PERCENTILE` at 75, 90 and 95 on the
jittery links.

**Verdicts.**

- **`DELTA_PERCENTILE` is kept at 95.** A lower percentile is a candidate only when its
  95th-percentile first pixel is 10 ms or more below P95's on every jittery link. P75 is on four
  links of six and P90 on two, so there is no candidate, the second night was not run, and no
  table of this section pools two passes.
- **The watcher is not turned on.** As recorded on this rig it is over its bound on the first
  pixel in every cell: by less than one frame on the even links, where the rig fires the key at a
  fixed phase of the frame, and by 16 to 55 ms on the uneven ones. It is over on excess
  stand-stills in nine of the ten walk-with-a-turn cells that have a bound, on compressed moves
  on the even links at 60 Hz (read from frames), and on the clock on the 20 to 140 ms link at
  60 Hz. It is within its bound on recoils (none at the 2,400 stops and 2,400 turns of the walk
  with a turn), on `Delta`, in the 1 s stall with the key held, in the 2.5 s stall (by 0.1 ms)
  and in the lost release.

### The night

Measured on 2026-12-14 from 00:21 to 06:06 UTC (5 h 45 min) at commit `ca510a9d`, on the game
owner's machine: an AMD Ryzen 9 9950X under WSL2 that gave the runner 8 logical CPUs and 46 GiB of
memory, Node 24.22.3, SpacetimeDB 2.16.1, Playwright 1.65.1. The run directory is
`~/mr-experiments/20261214T002101-ca510a9d` and is not in the repository.

- **Cells lost: none.** 76 cells, the calibration's 4 and stage 1's 72
  (stage 1 of `docs/net-experiment.md` at `ca510a9d`); none failed, stalled or was restarted, and no cut was
  applied to the plan.
- **Walks.** 7,160 counted (240 of the calibration, 600 presses, 2,400 walks with a turn, 1,000
  stall walks, 160 after a switch, 2,160 of the pilot, 600 of the agreement cells) and 228 warm-up
  walks. No walk is off its plan or aborted, no counted walk has two rows, no page reloaded and no
  page made a request off its vite origin. Every cell's `facts.json` names the percentile of its
  cell name.
- **Keys.** The first night's page (`scripts/net-experiment/page.mjs` at `ca510a9d`) fired every
  key change in its own frame callback, after the game's, and stamped it there. A keydown was at
  a fixed phase of A's frame, and the first pixel on an even link fell on the frame grid: the
  cell's worst and best press were 4.2 ms apart at most. The scratch probe of "The rig" is not in the
  repository, and the phase of a frame its keydown fell at is not on record. What the phase does
  to a mean is not measured; the figures here are as recorded. If B's frames are in step with
  A's, as that grid suggests, a key fired just after a frame waits longest for B's next one, and
  a keydown at a uniform phase would be drawn half a frame sooner on average: 8.3 ms at 60 Hz
  and 16.7 ms at 30 Hz.
- **Load.** The runner's own samples (`machine.jsonl`, one every 15 s, 1,354 of them): a load
  average of 4.3 at the median, 7.8 at the 95th percentile and 11.6 at most, the CPUs 5.4 % busy
  at the median and 9.7 % at most, 36.7 to 39.8 GiB of memory available. Of the 273,349 messages
  the replay lanes carried in the counted walks, the 99th percentile was delivered 1.5 ms after
  its scheduled time and the latest 21.5 ms after. The sidecar's export did not complete, so the
  runner's samples are the load record.
- **The run as a run** (its timing, the sidecar and the disk it took):
  `docs/net-experiment.md`, "The first night".

**The calibration.** A lane is three CPUs, and two more are kept for the host and the runner, so
on 8 CPUs the lane counts that fit are 1 and 2. The calibration ran 1 lane, 2 lanes and 1 lane
again, the P95 build on `c100` at 60 Hz, 60 counted walks a lane:

| Run | Lanes | Walks | Walks with a long frame | First pixel: median | 95th percentile | Replay lateness, 99th percentile |
|---|---|---|---|---|---|---|
| 1 | 1 | 60 | 0.0 % | 250.0 ms | 250.4 ms | 1.5 ms |
| 2 | 2 | 120 | 0.0 % | 249.9 ms | 250.5 ms | 2 ms |
| 3 | 1 | 60 | 0.0 % | 249.8 ms | 250.7 ms | 1.5 ms |

The two 1-lane runs agree, and the 2-lane run is within every tolerance of them (a long-frame
share within 1 point, both first-pixel figures within 5 ms, the lateness at most 2 ms above
theirs). The night ran in 2 lanes.

**Traces and seeds.** A profile cell replays the committed tuning pair of its profile
(`client/e2e/net-profiles/<profile>-tuning.{up,down}.json`). Every row holds the two files'
SHA-256, and they are the committed files' own; the first 16 hex digits of each:

| Profile | Uplink trace | Downlink trace |
|---|---|---|
| `heavy-tail` | `35efaebdb92d4146` | `66ac46db9999c02d` |
| `bursty` | `c577926fd8998a92` | `5a4c996aacdfe3b1` |
| `ramp` | `e9ec3c817265ede5` | `ca14c5c457baeaba` |
| `loss-stall` | `1d8d2c00f66d4447` | `c3844a62c17d44a7` |
| `step` | `837f5904ea9b6aca` | `c663bd2a03bd6949` |

The per-message links draw from a seed a link: 2174264974 for `u40-120` and 1062854698 for
`u20-140`, the same for the three variants.

**Flagged walks.** The plan excluded no walk before the run and named no threshold for a late
message. This record flags a counted walk with a long frame on either page, or with a message
delivered more than 4 ms after its scheduled time (the calibration allows a 99th percentile of
3.5 ms: its baseline's 1.5 ms and 2 ms). 31 of the 7,160 are flagged: 21 by a long frame alone,
9 by a late message alone and 1 by both. Every one counts in the tables of this section.

| Cell | Walk | Long frames, A | B | Latest message, if over 4 ms |
|---|---|---|---|---|
| `s1.press.c100.60.p1.tuning.nostall.P95` | 0 | 1 | 0 |  |
| `s1.press.u20-140.60.p1.tuning.nostall.P95` | 14 | 0 | 1 |  |
| `s1.turn.local.30.p1.tuning.nostall.P95` | 108 | 1 | 0 |  |
| `s1.turn.local.60.p1.tuning.nostall.P95` | 183 | 0 | 1 |  |
| `s1.turn.local.60.p1.tuning.nostall.P95` | 195 | 2 | 0 |  |
| `s1.turn.c100.60.p1.tuning.nostall.P95` | 9 | 0 | 0 | 17.2 ms |
| `s1.turn.c100.60.p1.tuning.nostall.P95` | 132 | 1 | 0 |  |
| `s1.turn.c150.60.p1.tuning.nostall.P95` | 26 | 0 | 0 | 11.3 ms |
| `s1.turn.c150.60.p1.tuning.nostall.P95` | 34 | 1 | 0 |  |
| `s1.turn.c150.60.p1.tuning.nostall.P95` | 109 | 1 | 0 |  |
| `s1.turn.c150.60.p1.tuning.nostall.P95` | 185 | 0 | 1 |  |
| `s1.turn.u40-120.60.p1.tuning.nostall.P95` | 60 | 0 | 0 | 21.5 ms |
| `s1.turn.u20-140.60.p1.tuning.nostall.P95` | 38 | 0 | 0 | 4.9 ms |
| `s1.turn.u20-140.60.p1.tuning.nostall.P95` | 39 | 1 | 0 |  |
| `s1.turn.u20-140.60.p1.tuning.nostall.P95` | 146 | 1 | 0 |  |
| `s1.stall.local.60.p1.tuning.rel1.P95` | 33 | 1 | 0 |  |
| `s1.stall.local.60.p1.tuning.rel1.P95` | 95 | 1 | 0 |  |
| `s1.switch.u20-140.30.p1.tuning.nostall.P95` | 11 | 0 | 0 | 7.1 ms |
| `s1.pilot.u40-120.60.p1.tuning.nostall.P75` | 3 | 1 | 0 |  |
| `s1.pilot.u40-120.60.p1.tuning.nostall.P90` | 93 | 0 | 0 | 9.8 ms |
| `s1.pilot.u20-140.60.p1.tuning.nostall.P75` | 2 | 0 | 1 |  |
| `s1.pilot.u20-140.60.p1.tuning.nostall.P75` | 51 | 0 | 0 | 4.1 ms |
| `s1.pilot.u20-140.60.p1.tuning.nostall.P75` | 85 | 0 | 0 | 7.5 ms |
| `s1.pilot.u20-140.60.p1.tuning.nostall.P95` | 3 | 1 | 0 | 6.4 ms |
| `s1.pilot.u20-140.60.p1.tuning.nostall.P95` | 32 | 0 | 1 |  |
| `s1.pilot.heavy-tail.60.p1.tuning.nostall.P95` | 71 | 1 | 0 |  |
| `s1.pilot.ramp.60.p1.tuning.nostall.P90` | 1 | 0 | 1 |  |
| `s1.pilot.loss-stall.60.p1.tuning.nostall.P90` | 2 | 1 | 0 |  |
| `s1.pilot.loss-stall.60.p1.tuning.nostall.P95` | 69 | 0 | 0 | 7.6 ms |
| `s1.agree.local.60.p1.tuning.nostall.P95` | 2 | 0 | 1 |  |
| `s1.agree.step.60.p1.tuning.nostall.P75` | 2 | 1 | 0 |  |

### The rows against their bounds

The P95 build. "Even links" are none, 100 ms and 150 ms each way; "uneven" are 40 to 120 ms and
20 to 140 ms. Each bound is the one set for the watcher before the run (the harness's slice
`wr261204-y2`; the row's number there is in parentheses).

| Row | Bound | Measured | Result |
|---|---|---|---|
| Keydown to B's first pixel, press from rest (y2.8) | Mean at 60 Hz: 40 ms on the local link, 245 ms at 100 ms, 345 ms at 150 ms, 195 ms on each uneven link, with a p95 of 250 ms and 280 ms there. Each 20 ms more at 30 Hz. | 60 Hz: 49.6, 249.5 and 349.7 ms; 224.4 and 249.5 ms, with a p95 of 265.3 and 299.1 ms. 30 Hz: 66.6, 283.2 and 366.4 ms; 231.2 and 257.7 ms, with a p95 of 267.0 and 300.3 ms. | Missed in every cell as recorded; one figure is within its bound, the p95 on 40 to 120 ms at 30 Hz. The even-link misses are 1 to 18 ms, each under one frame, with the key fired at a fixed phase of the frame ("The night"); the uneven-link ones are 16 to 55 ms. |
| Excess stand-stills of 50 ms or more, a walk (y2.9) | 0 on the even links, 0.2 on 40 to 120 ms, 0.5 on 20 to 140 ms; 0.3 beyond the stall itself in the 1 s stall row. | Even links: 0.005 to 0.025 (1 to 5 walks of 200 in every cell). 40 to 120 ms: 0.275 and 0.405. 20 to 140 ms: 0.400 and 0.510. 1 s stall with the key held, which is taken as the 1 s stall row: 0.02. The two other 1 s rows: 0.98 and 1.01 with the release inside the stall, 1.00 and 1.02 before the turn, one stand a walk that A's own screen does not have. | Missed on the even links, on 40 to 120 ms, and on 20 to 140 ms at 30 Hz. Met on 20 to 140 ms at 60 Hz and in the 1 s stall with the key held. The two other 1 s rows are over 0.3 as the excess counts them; their one stand a walk is B's stand for the stall itself ("A stalled uplink" below). |
| Recoils per 100 stops and per 100 turns (y2.10) | Of 3 px or more: 0 on the even links, 4 on 40 to 120 ms, 5 on 20 to 140 ms. Of a quarter tile or more: 1 and 2 there. None over half a tile outside the 2.5 s stall and the lost release. | The walk with a turn: 0 at the 2,400 stops and the 2,400 turns of the twelve cells, and no backward run anywhere in their walks. The presses: 0 at the 500 stops on the five links with a bound. The stall rows: the 2.5 s stall and the lost release withdraw one tile in every walk, which y2.11 allows and this row's last clause exempts; in the lost release that withdrawal is a recoil at the stop, 100 of 100. No other stall row has a backward run. With 250 ms each way, which has no bound: 49 of 100 presses recoil. | Met. |
| The stall rows (y2.11) | 1 s with the key held: nothing withdrawn (0 of 100 walks). 2.5 s, and the lost release: at most one tile withdrawn, beginning no later than 2.3 s after the walker's last accepted input. | 1 s: 0 of 100 at both rates. 2.5 s: one tile, beginning 2,299.9 ms (60 Hz) and 2,266.9 ms (30 Hz) after that input at the latest, and 2,316.9 and 2,300.2 ms after it by B's first frame drawn backward. Lost release: one tile, beginning 2,149.3 and 2,232.6 ms after it at the latest. | Met. The 2.5 s stall is inside its bound by 0.1 ms with the withdrawal's beginning read as "A stalled uplink" below reads it; read as B's first frame drawn backward, 1 and 2 walks of 100 are over, by up to 17 ms. |
| Compressed moves (y2.12) | At most 45 % of moves on the uneven links, none on the even ones, read from the durations `why()` lists. | Read from B's frames instead. Uneven links: 2.8 to 11.8 % of straight moves. Even links: 1.1 to 1.3 % at 60 Hz and 2.0 to 3.3 % at 30 Hz. | Met on the uneven links. Missed on the even links at 60 Hz. At 30 Hz the even links' share cannot be told from frame phase. |
| 250 ms each way (y2.14) | Recorded, not gated. | In the tables below. | Recorded. |
| `Delta` (y2.15) | One frame and 5 ms on the even links, 90 ms on 40 to 120 ms, 130 ms on 20 to 140 ms; back within them 35 s after a delay is switched on. | Largest in any cell: 17.1 ms at 60 Hz and 33.8 ms at 30 Hz on the even links, 79.5 and 80.7 ms, 120.3 and 121.9 ms. After a switch, within the bound from 17.5 s at the latest. | Met. |
| Placed steps a walk (y2.19) | Recorded. | The walk with a turn: 0 on every link but 20 to 140 ms, where 0.105 and 0.110. The stall rows: 1.5 after a stall with the key held, 1 after the stall before the turn. | Recorded. |
| The clock within a frame of the true offset less the link's one-way delay (y2.20) | Every frame after 64 samples with the delay on before the join, and from 20 s after a switch. | Within a frame in every cell but 20 to 140 ms at 60 Hz, where 385 of 71,983 frames of the walk with a turn (least −27.4 ms) and 107 of 7,080 of the presses are beyond it. From 20 s after a switch: within a frame in all eight cells. | Missed on 20 to 140 ms at 60 Hz with the delay on before the join. Met in every other cell. |

Not run: the fifteen walkers and the hostile walker (y2.16), the jittery walker's delay on one
direction or in another zone, the lateness of event stamps and the staircase (y2.17), and the
encounter stop (`wr261204-m.4`). No row is set beside a modelled figure. The walk with a turn has
one 90° turn; no rig row has a 180° turn (the pilot's `reversal` class does).

### A press from rest

"The rig"'s press: the key down for 650 ms, 50 presses a cell. `Delta` is read at B's frame of the
keydown.

| Added delay each way | Rate | Presses | Keydown to B's first pixel: mean | p95 | Worst | Best | `Delta` at the keydown: median | y2.8's bound | Result | Stops drawn past the last tile | Recoils of 3 px or more at the stop | Release to B at rest: mean |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| none | 60 Hz | 50 | 49.6 ms | 50.5 ms | 52.7 ms | 48.5 ms | 16.7 ms | mean ≤ 40 ms | missed | 0 | 0 | 178 ms |
| none | 30 Hz | 50 | 66.6 ms | 67.2 ms | 67.3 ms | 65.3 ms | 33.3 ms | mean ≤ 60 ms | missed | 0 | 0 | 200 ms |
| 100 ms | 60 Hz | 50 | 249.5 ms | 250.5 ms | 250.8 ms | 248.1 ms | 16.7 ms | mean ≤ 245 ms | missed | 0 | 0 | 377 ms |
| 100 ms | 30 Hz | 50 | 283.2 ms | 283.7 ms | 283.8 ms | 282.1 ms | 33.3 ms | mean ≤ 265 ms | missed | 0 | 0 | 389 ms |
| 150 ms | 60 Hz | 50 | 349.7 ms | 350.3 ms | 350.5 ms | 348.2 ms | 16.7 ms | mean ≤ 345 ms | missed | 0 | 0 | 480 ms |
| 150 ms | 30 Hz | 50 | 366.4 ms | 367.0 ms | 367.7 ms | 365.3 ms | 33.3 ms | mean ≤ 365 ms | missed | 0 | 0 | 500 ms |
| 250 ms | 60 Hz | 50 | 549.8 ms | 550.3 ms | 550.5 ms | 548.3 ms | 16.7 ms | reported | — | 50 | 23 | 551 ms |
| 250 ms | 30 Hz | 50 | 566.4 ms | 567.1 ms | 567.2 ms | 564.7 ms | 33.3 ms | reported | — | 50 | 26 | 567 ms |
| 40 to 120 ms | 60 Hz | 50 | 224.4 ms | 265.3 ms | 266.5 ms | 182.3 ms | 72.2 ms | mean ≤ 195 ms, p95 ≤ 250 ms | missed | 0 | 0 | 364 ms |
| 40 to 120 ms | 30 Hz | 50 | 231.2 ms | 267.0 ms | 267.3 ms | 199.1 ms | 73.5 ms | mean ≤ 215 ms, p95 ≤ 270 ms | mean missed, p95 met | 0 | 0 | 365 ms |
| 20 to 140 ms | 60 Hz | 50 | 249.5 ms | 299.1 ms | 300.2 ms | 182.6 ms | 111.4 ms | mean ≤ 195 ms, p95 ≤ 280 ms | missed | 0 | 0 | 402 ms |
| 20 to 140 ms | 30 Hz | 50 | 257.7 ms | 300.3 ms | 332.4 ms | 199.7 ms | 110.7 ms | mean ≤ 215 ms, p95 ≤ 300 ms | missed | 0 | 0 | 402 ms |

- On an even link the mean is the link's two delays and 50 ms at 60 Hz, and 67 or 83 ms at 30 Hz:
  three frames at 60 Hz, two or two and a half at 30 Hz, whatever the delay. The bounds allow
  40 and 45 ms over the two delays at 60 Hz, and 60 and 65 ms at 30 Hz.
- On an uneven link the mean is 16 to 55 ms over its bound. `Delta` is 72 to 74 ms on 40 to 120 ms
  and 111 ms on 20 to 140 ms when the key goes down.
- With half a frame taken off every mean (the reading of "The night"; not a measurement), five
  cells are over the bound on the mean: both uneven links at 60 Hz, by 21 and 46 ms, 20 to
  140 ms at 30 Hz by 26 ms, the local link at 60 Hz by 1.3 ms and 100 ms at 30 Hz by 1.5 ms.
- With 250 ms each way every one of the 100 presses is drawn past its last tile, and 49 recoil by
  3 px or more: the walker has stopped before B learns of it. No press on another link is drawn
  past its tile.

### The walk with a turn

"A walk with a turn"'s protocol, 200 walks a cell, each with one 90° turn.

| Added delay each way | Rate | Walks | Keydown to B's first pixel: mean | p95 | Worst | `Delta` at the keydown: mean | Release to B at rest: mean | p95 | On A's own screen: mean |
|---|---|---|---|---|---|---|---|---|---|
| none | 60 Hz | 200 | 49.9 ms | 50.8 ms | 51.7 ms | 16.7 ms | 232 ms | 250 ms | 207 ms |
| none | 30 Hz | 200 | 83.2 ms | 83.7 ms | 84.2 ms | 33.3 ms | 252 ms | 283 ms | 211 ms |
| 100 ms | 60 Hz | 200 | 249.9 ms | 250.7 ms | 251.1 ms | 16.7 ms | 434 ms | 450 ms | 207 ms |
| 100 ms | 30 Hz | 200 | 283.2 ms | 283.7 ms | 284.1 ms | 33.3 ms | 452 ms | 484 ms | 212 ms |
| 150 ms | 60 Hz | 200 | 349.9 ms | 350.6 ms | 366.6 ms | 16.7 ms | 534 ms | 550 ms | 207 ms |
| 150 ms | 30 Hz | 200 | 366.5 ms | 367.1 ms | 367.5 ms | 33.3 ms | 563 ms | 567 ms | 215 ms |
| 250 ms | 60 Hz | 200 | 549.8 ms | 550.6 ms | 551.2 ms | 16.7 ms | 592 ms | 684 ms | 207 ms |
| 250 ms | 30 Hz | 200 | 566.5 ms | 567.1 ms | 567.6 ms | 33.3 ms | 534 ms | 699 ms | 210 ms |
| 40 to 120 ms | 60 Hz | 200 | 224.6 ms | 266.7 ms | 349.3 ms | 73.6 ms | 440 ms | 467 ms | 206 ms |
| 40 to 120 ms | 30 Hz | 200 | 233.8 ms | 267.0 ms | 299.4 ms | 74.0 ms | 443 ms | 467 ms | 212 ms |
| 20 to 140 ms | 60 Hz | 200 | 245.2 ms | 300.1 ms | 300.5 ms | 110.7 ms | 455 ms | 500 ms | 206 ms |
| 20 to 140 ms | 30 Hz | 200 | 256.3 ms | 316.1 ms | 317.0 ms | 110.8 ms | 461 ms | 517 ms | 210 ms |

| Added delay each way | Rate | Walks | B: of 50 ms or more, per walk | Of 100 ms or more, per walk | A's own screen: of 50 ms or more, per walk | Excess of 50 ms or more, per walk | Excess of 100 ms or more, per walk | Walks with an excess | Longest on B | y2.9's bound | Result |
|---|---|---|---|---|---|---|---|---|---|---|---|
| none | 60 Hz | 200 | 1.00 | 1.00 | 1.00 | 0.005 | 0.000 | 1 | 201 ms | 0 | missed |
| none | 30 Hz | 200 | 1.00 | 1.00 | 1.00 | 0.005 | 0.000 | 1 | 200 ms | 0 | missed |
| 100 ms | 60 Hz | 200 | 1.00 | 1.00 | 1.00 | 0.005 | 0.000 | 1 | 200 ms | 0 | missed |
| 100 ms | 30 Hz | 200 | 1.02 | 1.00 | 1.00 | 0.020 | 0.005 | 4 | 200 ms | 0 | missed |
| 150 ms | 60 Hz | 200 | 1.01 | 1.00 | 1.00 | 0.015 | 0.000 | 3 | 200 ms | 0 | missed |
| 150 ms | 30 Hz | 200 | 1.02 | 1.00 | 1.00 | 0.025 | 0.000 | 5 | 233 ms | 0 | missed |
| 250 ms | 60 Hz | 200 | 5.09 | 4.08 | 9.29 | 0.000 | 0.000 | 0 | 501 ms | reported | — |
| 250 ms | 30 Hz | 200 | 5.26 | 4.46 | 10.29 | 0.000 | 0.000 | 0 | 534 ms | reported | — |
| 40 to 120 ms | 60 Hz | 200 | 1.27 | 1.01 | 1.00 | 0.275 | 0.010 | 55 | 250 ms | ≤ 0.2 | missed |
| 40 to 120 ms | 30 Hz | 200 | 1.41 | 1.01 | 1.00 | 0.405 | 0.010 | 81 | 234 ms | ≤ 0.2 | missed |
| 20 to 140 ms | 60 Hz | 200 | 1.40 | 1.04 | 1.00 | 0.400 | 0.040 | 80 | 566 ms | ≤ 0.5 | met |
| 20 to 140 ms | 30 Hz | 200 | 1.51 | 1.08 | 1.00 | 0.510 | 0.085 | 95 | 567 ms | ≤ 0.5 | missed |

- A's own screen stands once a walk, on the corner (the server turns the walker in place for one
  tick). The excess is B's count less A's.
- On the even links 1 to 5 walks of 200 have a stand-still on B that A's own screen does not, in
  every cell. On 40 to 120 ms it is 55 and 81 walks, on 20 to 140 ms 80 and 95.
- With 250 ms each way the walker's own screen stands 9 to 10 times a walk, and B fewer.

| Added delay each way | Rate | Stops | Recoils at the stop: 3 px or more | A quarter tile or more | Stops drawn past the last tile | Turns | Recoils at the turn: 3 px or more | A quarter tile or more | Turns drawn past the corner | Longest backward run anywhere in a walk |
|---|---|---|---|---|---|---|---|---|---|---|
| none | 60 Hz | 200 | 0 | 0 | 0 | 200 | 0 | 0 | 0 | 0.0 px |
| none | 30 Hz | 200 | 0 | 0 | 0 | 200 | 0 | 0 | 0 | 0.0 px |
| 100 ms | 60 Hz | 200 | 0 | 0 | 0 | 200 | 0 | 0 | 0 | 0.0 px |
| 100 ms | 30 Hz | 200 | 0 | 0 | 0 | 200 | 0 | 0 | 0 | 0.0 px |
| 150 ms | 60 Hz | 200 | 0 | 0 | 0 | 200 | 0 | 0 | 0 | 0.0 px |
| 150 ms | 30 Hz | 200 | 0 | 0 | 0 | 200 | 0 | 0 | 0 | 0.0 px |
| 250 ms | 60 Hz | 200 | 0 | 0 | 0 | 200 | 0 | 0 | 0 | 0.0 px |
| 250 ms | 30 Hz | 200 | 0 | 0 | 0 | 200 | 0 | 0 | 0 | 0.0 px |
| 40 to 120 ms | 60 Hz | 200 | 0 | 0 | 0 | 200 | 0 | 0 | 0 | 0.0 px |
| 40 to 120 ms | 30 Hz | 200 | 0 | 0 | 0 | 200 | 0 | 0 | 0 | 0.0 px |
| 20 to 140 ms | 60 Hz | 200 | 0 | 0 | 0 | 200 | 0 | 0 | 0 | 0.0 px |
| 20 to 140 ms | 30 Hz | 200 | 0 | 0 | 0 | 200 | 0 | 0 | 0 | 0.0 px |

No stop and no turn recoils, on any link, and none is drawn past its tile or its corner: the
longest backward run among all of B's frames of the 2,400 walks is 0 px.

| Added delay each way | Rate | Straight moves | Drawn in 180 ms or less | Share | Walks with one | Placed steps | Walks with one | Placed steps per walk | Slews | Walks with a long frame, B / A |
|---|---|---|---|---|---|---|---|---|---|---|
| none | 60 Hz | 3,200 | 36 | 1.1 % | 32 | 0 | 0 | 0.000 | 0 | 1 / 1 |
| none | 30 Hz | 3,200 | 106 | 3.3 % | 68 | 0 | 0 | 0.000 | 0 | 0 / 1 |
| 100 ms | 60 Hz | 3,200 | 42 | 1.3 % | 40 | 0 | 0 | 0.000 | 0 | 0 / 1 |
| 100 ms | 30 Hz | 3,200 | 77 | 2.4 % | 61 | 0 | 0 | 0.000 | 0 | 0 / 0 |
| 150 ms | 60 Hz | 3,200 | 36 | 1.1 % | 31 | 0 | 0 | 0.000 | 0 | 1 / 2 |
| 150 ms | 30 Hz | 3,200 | 64 | 2.0 % | 57 | 0 | 0 | 0.000 | 0 | 0 / 0 |
| 250 ms | 60 Hz | 3,200 | 15 | 0.5 % | 15 | 0 | 0 | 0.000 | 0 | 0 / 0 |
| 250 ms | 30 Hz | 3,200 | 442 | 13.8 % | 187 | 0 | 0 | 0.000 | 0 | 0 / 0 |
| 40 to 120 ms | 60 Hz | 3,200 | 88 | 2.8 % | 65 | 0 | 0 | 0.000 | 0 | 0 / 0 |
| 40 to 120 ms | 30 Hz | 3,200 | 282 | 8.8 % | 110 | 0 | 0 | 0.000 | 0 | 0 / 0 |
| 20 to 140 ms | 60 Hz | 3,200 | 109 | 3.4 % | 83 | 21 | 18 | 0.105 | 0 | 0 / 2 |
| 20 to 140 ms | 30 Hz | 3,200 | 377 | 11.8 % | 156 | 22 | 20 | 0.110 | 0 | 0 / 0 |

- **Compressed moves** are read from B's frames ("Compressed moves" under "Measures on any path
  of the mix"), not from the durations `__game().why(id)` lists. At 60 Hz a step is twelve frames
  and a compressed move is one drawn in ten or fewer. At 30 Hz a step is six frames and a move
  read over five counts, so that share holds frame phase as well as compression.
- **Placed steps** are B's changes to the `place` branch. Only the 20 to 140 ms link has any: 21
  and 22 in 200 walks, in 18 and 20 of them.
- No walk slews.

### The clock and `Delta`

Each of B's frames records the clock's offset less the true offset (`Date.now() −
performance.now()`, read in the same frame) and `Delta`. The clock's error is that difference plus
the link's fixed one-way delay (0, 100, 150, 250, 40 and 20 ms), as in "One server clock on write
stamps". The frames record no sample count: "after 64 samples" is taken as from the walk before
which the walker has made 64 steps in the cell, warm-up walks counted, and every step writes a
row the clock samples. That is every counted walk of a walk-with-a-turn cell, and a press cell
from its sixth or eighth press (the table's "From press" numbers presses from 0). `Delta`'s
columns are over B's frames from the first keydown of every counted walk, which leaves out the
three warm-up walks and nothing else.

| Added delay each way | Rate | Frames | Clock: least | median | most | Bound | Frames beyond it | y2.20 | `wr261204-p`: least | `Delta`: median | p95 | largest | y2.15's bound | y2.15 | `wr261204-p`: `Delta` median |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| none | 60 Hz | 69,440 | −4.5 ms | −1.1 ms | 1.6 ms | ±16.7 ms | 0 | met | −6.8 ms | 16.7 ms | 16.7 ms | 17.0 ms | ≤ 21.7 ms | met | 16.7 ms |
| none | 30 Hz | 34,929 | −4.2 ms | −1.0 ms | 1.4 ms | ±33.3 ms | 0 | met | −7.2 ms | 33.3 ms | 33.4 ms | 33.5 ms | ≤ 38.3 ms | met | 33.4 ms |
| 100 ms | 60 Hz | 71,880 | −5.2 ms | −1.5 ms | 2.4 ms | ±16.7 ms | 0 | met | −6.5 ms | 16.7 ms | 16.8 ms | 17.1 ms | ≤ 21.7 ms | met | 16.7 ms |
| 100 ms | 30 Hz | 36,142 | −4.1 ms | −1.3 ms | 1.5 ms | ±33.3 ms | 0 | met | −6.2 ms | 33.3 ms | 33.4 ms | 33.5 ms | ≤ 38.3 ms | met | 33.4 ms |
| 150 ms | 60 Hz | 73,111 | −4.7 ms | −1.5 ms | 1.6 ms | ±16.7 ms | 0 | met | −6.8 ms | 16.7 ms | 16.8 ms | 17.0 ms | ≤ 21.7 ms | met | 16.7 ms |
| 150 ms | 30 Hz | 36,725 | −4.4 ms | −1.4 ms | 2.0 ms | ±33.3 ms | 0 | met | −6.2 ms | 33.3 ms | 33.4 ms | 33.7 ms | ≤ 38.3 ms | met | 33.4 ms |
| 250 ms | 60 Hz | 87,629 | −5.1 ms | −1.7 ms | 1.8 ms | ±16.7 ms | 0 | — | — | 16.7 ms | 16.8 ms | 17.1 ms | reported | — | — |
| 250 ms | 30 Hz | 44,988 | −4.5 ms | −1.6 ms | 1.8 ms | ±33.3 ms | 0 | — | — | 33.3 ms | 33.4 ms | 33.8 ms | reported | — | — |
| 40 to 120 ms | 60 Hz | 71,795 | −12.3 ms | −4.3 ms | 0.0 ms | ±16.7 ms | 0 | met | −14.1 ms | 74.2 ms | 77.9 ms | 79.5 ms | ≤ 90.0 ms | met | 73.7 ms |
| 40 to 120 ms | 30 Hz | 36,007 | −13.0 ms | −4.1 ms | −0.1 ms | ±33.3 ms | 0 | met | −16.9 ms | 74.6 ms | 78.0 ms | 80.7 ms | ≤ 90.0 ms | met | 74.6 ms |
| 20 to 140 ms | 60 Hz | 71,983 | −27.4 ms | −5.3 ms | 0.2 ms | ±16.7 ms | 385, in 4 walks | missed | −14.9, −19.5, −17.8 ms | 111.4 ms | 117.1 ms | 120.3 ms | ≤ 130.0 ms | met | 112.2, 111.6, 112.0 ms |
| 20 to 140 ms | 30 Hz | 36,226 | −17.4 ms | −4.7 ms | 0.3 ms | ±33.3 ms | 0 | met | −20.8 ms | 111.4 ms | 117.0 ms | 121.9 ms | ≤ 130.0 ms | met | 110.6 ms |

The `wr261204-p` columns are the before-join cells of "One server clock on write stamps" (three
runs on the 20 to 140 ms link at 60 Hz); that section has no 250 ms cell.

| Added delay each way | Rate | From press | Frames | Clock: least | most | Bound | Frames beyond it | `Delta`: largest |
|---|---|---|---|---|---|---|---|---|
| none | 60 Hz | 5 | 6,577 | −3.4 ms | 1.1 ms | ±16.7 ms | 0 | 16.9 ms |
| none | 30 Hz | 5 | 3,305 | −2.6 ms | 0.8 ms | ±33.3 ms | 0 | 33.5 ms |
| 100 ms | 60 Hz | 5 | 7,108 | −4.8 ms | 1.0 ms | ±16.7 ms | 0 | 17.0 ms |
| 100 ms | 30 Hz | 5 | 3,590 | −4.4 ms | 0.5 ms | ±33.3 ms | 0 | 33.5 ms |
| 150 ms | 60 Hz | 5 | 7,364 | −5.4 ms | 1.3 ms | ±16.7 ms | 0 | 16.9 ms |
| 150 ms | 30 Hz | 5 | 3,709 | −3.6 ms | 1.3 ms | ±33.3 ms | 0 | 33.8 ms |
| 250 ms | 60 Hz | 7 | 7,095 | −5.0 ms | 0.8 ms | ±16.7 ms | 0 | 16.9 ms |
| 250 ms | 30 Hz | 7 | 3,581 | −4.7 ms | 0.6 ms | ±33.3 ms | 0 | 33.6 ms |
| 40 to 120 ms | 60 Hz | 5 | 7,021 | −12.4 ms | −0.7 ms | ±16.7 ms | 0 | 78.5 ms |
| 40 to 120 ms | 30 Hz | 5 | 3,536 | −13.2 ms | −0.2 ms | ±33.3 ms | 0 | 78.8 ms |
| 20 to 140 ms | 60 Hz | 5 | 7,080 | −17.2 ms | −0.9 ms | ±16.7 ms | 107, in 2 presses | 118.4 ms |
| 20 to 140 ms | 30 Hz | 5 | 3,601 | −24.9 ms | −1.2 ms | ±33.3 ms | 0 | 114.4 ms |

- The clock is within a frame of the true offset less the fixed delay in every cell but the 20 to
  140 ms link at 60 Hz, as in `wr261204-p`'s runs. There it reads behind by more than a frame in
  385 frames of 4 walks of the 200 (least −27.4 ms) and in 107 frames of 2 presses.
- `Delta` is one frame on the even links and at 250 ms each way, 74 to 75 ms at the median on 40
  to 120 ms and 111 ms on 20 to 140 ms, and under its bound in every frame of every cell.

**After a switch.** The link is local through the join and the three warm-up walks, and the
delay starts at the first counted walk; 20 walks follow, 134 to 141 s. "From" columns give the
time after the switch from which every later frame is inside the bound; 0.0 s is a cell that never
left it.

| Added delay each way | Rate | Walks | Recorded for | Clock within a frame from | Frames from 20 s | Least from 20 s | Most from 20 s | Bound | y2.20 | `Delta` within y2.15's bound from | `Delta`: largest from 35 s | y2.15's bound | y2.15 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 100 ms | 60 Hz | 20 | 139 s | 15.1 s | 6,109 | −4.6 ms | 0.2 ms | ±16.7 ms | met | 16.7 s | 17.1 ms | ≤ 21.7 ms | met |
| 100 ms | 30 Hz | 20 | 139 s | 15.1 s | 3,081 | −3.1 ms | 0.6 ms | ±33.3 ms | met | 16.1 s | 33.5 ms | ≤ 38.3 ms | met |
| 150 ms | 60 Hz | 20 | 141 s | 15.3 s | 6,227 | −4.8 ms | 0.5 ms | ±16.7 ms | met | 17.5 s | 17.0 ms | ≤ 21.7 ms | met |
| 150 ms | 30 Hz | 20 | 141 s | 15.3 s | 3,127 | −2.9 ms | 0.5 ms | ±33.3 ms | met | 16.9 s | 33.5 ms | ≤ 38.3 ms | met |
| 40 to 120 ms | 60 Hz | 20 | 135 s | 15.0 s | 6,122 | −12.0 ms | −0.6 ms | ±16.7 ms | met | 15.8 s | 78.0 ms | ≤ 90.0 ms | met |
| 40 to 120 ms | 30 Hz | 20 | 136 s | 15.1 s | 3,069 | −10.0 ms | −1.4 ms | ±33.3 ms | met | 16.5 s | 78.3 ms | ≤ 90.0 ms | met |
| 20 to 140 ms | 60 Hz | 20 | 134 s | 15.1 s | 6,120 | −13.5 ms | −1.4 ms | ±16.7 ms | met | 0.0 s | 116.4 ms | ≤ 130.0 ms | met |
| 20 to 140 ms | 30 Hz | 20 | 135 s | 0.0 s | 3,077 | −11.6 ms | −1.4 ms | ±33.3 ms | met | 0.0 s | 114.6 ms | ≤ 130.0 ms | met |

In seven cells the clock is within a frame from 15.0 to 15.3 s after the switch and for the rest
of the cell, 134 to 141 s; the eighth never leaves the bound. `wr261204-p`'s after-join cells
on the uneven links at 60 Hz left the bound again after their first return, two of the three
20 to 140 ms runs inside that length (run 2 until 51.6 s, run 1 from 110 s); none of these eight
cells does. `Delta` is within its bound from 17.5 s at the latest.

### A stalled uplink

"A stalled uplink"'s five rows on a local link, 100 walks a cell.

| Uplink stall | Rate | Walks | B: of 50 ms or more, per walk | A's own screen: of 50 ms or more, per walk | Excess of 50 ms or more, per walk | Excess of 100 ms or more, per walk | Walks with an excess | Longest on B |
|---|---|---|---|---|---|---|---|---|
| 1 s, key held | 60 Hz | 100 | 2.02 | 2.00 | 0.02 | 0.00 | 2 | 1,017 ms |
| 1 s, key held | 30 Hz | 100 | 2.02 | 2.00 | 0.02 | 0.01 | 2 | 1,000 ms |
| 1 s, key released inside it | 60 Hz | 100 | 1.98 | 1.00 | 0.98 | 0.95 | 95 | 1,017 ms |
| 1 s, key released inside it | 30 Hz | 100 | 2.01 | 1.00 | 1.01 | 0.97 | 97 | 1,033 ms |
| 1 s, then the turn | 60 Hz | 100 | 2.00 | 1.00 | 1.00 | 1.00 | 100 | 1,017 ms |
| 1 s, then the turn | 30 Hz | 100 | 2.02 | 1.00 | 1.02 | 1.00 | 100 | 1,033 ms |
| 2.5 s, key held | 60 Hz | 100 | 3.02 | 2.00 | 1.02 | 1.00 | 100 | 1,817 ms |
| 2.5 s, key held | 30 Hz | 100 | 3.00 | 2.00 | 1.00 | 1.00 | 100 | 1,833 ms |
| from the release, 3 s | 60 Hz | 100 | 1.03 | 1.00 | 0.03 | 0.02 | 3 | 250 ms |
| from the release, 3 s | 30 Hz | 100 | 1.06 | 1.00 | 0.06 | 0.04 | 6 | 267 ms |

- A's own screen stands through a stall with the key held, so its count is 2 there (the stall and
  the corner) and the excess leaves the stall itself out. That is the reading of "beyond the stall
  itself": 0.02 a walk in the 1 s stall with the key held, at both rates.
- In the three other stalled rows B stands once a walk more than A's own screen does. With the
  release inside the stall, B stands a tile short of the last tile until the frozen step arrives,
  while A's own screen is at rest on the last tile, outside its window. Before the turn, A's own
  screen stands once, on the corner, for the freeze, and B stands a tile short of the corner and
  again on it. In the 2.5 s stall B stands on the implied step's tile, is walked back a tile and
  stands there until the thaw.

| Uplink stall | Rate | Walks | Walks with a backward run of 3 px or more after the freeze began | Longest backward run | Last input to the withdrawal: median | Largest | Walks over 2.3 s | Largest, to the first frame drawn backward | Walks over 2.3 s | Recoils of 3 px or more at the stop | Stops drawn past the last tile | Recoils at the turn | Placed steps | Release to B at rest: mean | Walks by steps planned |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 1 s, key held | 60 Hz | 100 | 0 | 0.0 px | — | — | — | — | — | 0 | 0 | 0 | 150 | 16 ms | 100 of 20 |
| 1 s, key held | 30 Hz | 100 | 0 | 0.0 px | — | — | — | — | — | 0 | 0 | 0 | 150 | 34 ms | 100 of 20 |
| 1 s, key released inside it | 60 Hz | 100 | 0 | 0.0 px | — | — | — | — | — | 0 | 0 | 0 | 0 | 890 ms | 94 of 20, 6 of 19 |
| 1 s, key released inside it | 30 Hz | 100 | 0 | 0.0 px | — | — | — | — | — | 0 | 0 | 0 | 0 | 892 ms | 96 of 20, 3 of 19, 1 of 21 |
| 1 s, then the turn | 60 Hz | 100 | 0 | 0.0 px | — | — | — | — | — | 0 | 0 | 0 | 100 | 16 ms | 100 of 20 |
| 1 s, then the turn | 30 Hz | 100 | 0 | 0.0 px | — | — | — | — | — | 0 | 0 | 0 | 100 | 33 ms | 100 of 20 |
| 2.5 s, key held | 60 Hz | 100 | 100 | 32.0 px | 2,134 ms | 2299.9 ms | 0 | 2316.9 ms | 1 | 0 | 0 | 0 | 150 | 17 ms | 100 of 20 |
| 2.5 s, key held | 30 Hz | 100 | 100 | 32.0 px | 2,166 ms | 2266.9 ms | 0 | 2300.2 ms | 2 | 0 | 0 | 0 | 150 | 33 ms | 100 of 20 |
| from the release, 3 s | 60 Hz | 100 | 100 | 32.0 px | 1,934 ms | 2149.3 ms | 0 | 2166.4 ms | 0 | 100 | 0 | 0 | 0 | 3,232 ms | 100 of 20 |
| from the release, 3 s | 30 Hz | 100 | 100 | 32.0 px | 1,967 ms | 2232.6 ms | 0 | 2265.9 ms | 0 | 100 | 0 | 0 | 0 | 3,263 ms | 100 of 20 |

- **1 s, key held.** No walk of 200 has a backward run of 3 px or more after the freeze begins.
- **2.5 s, key held.** Every walk withdraws the implied step: one tile (32 px), and never more.
  "The walker's last accepted input" is the last step A's page sent before the freeze: its time
  is taken as A's frame before the one in which its predicted tile last changes ahead of the
  freeze. The withdrawal begins at B's last frame before the backward run. By that reading the
  latest is 2,299.9 ms at 60 Hz and 2,266.9 ms at 30 Hz, against 2,300 ms. Taking B's first frame
  drawn backward in its place, one walk at 60 Hz (2,316.9 ms) and two at 30 Hz (2,300.2 ms) are
  over. The bound is met by 0.1 ms on the first reading and missed by up to 17 ms on the second.
- **From the release, 3 s.** B draws every walk on to its last tile as the implied step, never
  past it, walks it back a tile and returns it once the thaw delivers what was frozen. The
  withdrawal begins 2,149.3 and 2,232.6 ms after the last input at the latest (2,166.4 and
  2,265.9 ms by the first frame drawn backward). B draws the walker at rest 3.2 to 3.3 s after
  the release.
- **Placed steps.** B places the walker when the frozen steps arrive together after a stall with
  the key held: 150 times in 100 walks after 1 s and after 2.5 s, 100 times after the stall before
  the turn.

### `Delta`'s percentile: the pilot

P75, P90 and P95 on the six jittery links at 60 Hz, on the tuning traces, 120 walks a cell, one
pass: 18 cells. Walk k is the same pattern on the same stretch of the trace under the three
variants. A percentile is by nearest rank over the walks that count for the first pixel. The
interval is the first night's runner's paired bootstrap (`stage2-plan.json` in its run directory,
the runner of `ca510a9d`; 2,000 seeded resamples), which the rule does not use.

| Link | Variant | Walks | Count for the first pixel | Mean | Median | 95th percentile | Worst | Against P95's 95th percentile | Bootstrap 95 % interval of that difference | 10 ms or more below P95 | `Delta` at the keydown: median | p95 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| `u40-120` | P75 | 120 | 96 | 211.0 ms | 215.8 ms | 250.1 ms | 300.2 ms | −16.5 ms | −17.6 ms to −1.0 ms | yes | 57.3 ms | 64.1 ms |
| `u40-120` | P90 | 120 | 96 | 221.9 ms | 216.5 ms | 266.5 ms | 300.4 ms | −0.1 ms | −15.6 ms to 17.0 ms | no | 68.3 ms | 74.5 ms |
| `u40-120` | P95 | 120 | 96 | 223.7 ms | 216.9 ms | 266.6 ms | 317.3 ms | — | — | — | 72.3 ms | 76.7 ms |
| `u20-140` | P75 | 120 | 92 | 233.0 ms | 233.3 ms | 283.8 ms | 300.1 ms | −16.2 ms | −16.9 ms to −0.8 ms | yes | 87.1 ms | 95.5 ms |
| `u20-140` | P90 | 120 | 92 | 245.6 ms | 249.8 ms | 300.0 ms | 300.8 ms | 0.0 ms | −15.4 ms to 0.3 ms | no | 103.9 ms | 110.5 ms |
| `u20-140` | P95 | 120 | 92 | 249.0 ms | 250.0 ms | 300.0 ms | 315.6 ms | — | — | — | 109.1 ms | 114.2 ms |
| `heavy-tail` | P75 | 120 | 95 | 135.7 ms | 133.2 ms | 150.1 ms | 233.7 ms | −150.6 ms | −182.6 ms to −100.9 ms | yes | 16.7 ms | 16.7 ms |
| `heavy-tail` | P90 | 120 | 95 | 139.4 ms | 133.4 ms | 167.2 ms | 233.5 ms | −133.5 ms | −151.0 ms to −83.7 ms | yes | 16.7 ms | 30.0 ms |
| `heavy-tail` | P95 | 120 | 95 | 168.2 ms | 149.1 ms | 300.7 ms | 316.9 ms | — | — | — | 32.1 ms | 188.7 ms |
| `bursty` | P75 | 120 | 97 | 216.8 ms | 232.4 ms | 349.9 ms | 366.3 ms | −0.9 ms | −17.3 ms to 0.4 ms | no | 119.7 ms | 129.2 ms |
| `bursty` | P90 | 120 | 97 | 245.3 ms | 233.2 ms | 350.3 ms | 367.0 ms | −0.5 ms | −16.6 ms to 0.5 ms | no | 130.5 ms | 134.3 ms |
| `bursty` | P95 | 120 | 97 | 257.0 ms | 233.1 ms | 350.8 ms | 366.9 ms | — | — | — | 132.3 ms | 134.5 ms |
| `ramp` | P75 | 120 | 99 | 244.0 ms | 232.3 ms | 332.9 ms | 349.4 ms | −50.6 ms | −65.8 ms to −34.1 ms | yes | 96.3 ms | 121.6 ms |
| `ramp` | P90 | 120 | 99 | 272.6 ms | 250.3 ms | 366.1 ms | 367.1 ms | −17.4 ms | −33.0 ms to −15.7 ms | yes | 128.2 ms | 140.7 ms |
| `ramp` | P95 | 120 | 99 | 286.7 ms | 267.0 ms | 383.5 ms | 383.8 ms | — | — | — | 140.7 ms | 147.7 ms |
| `loss-stall` | P75 | 120 | 105 | 145.5 ms | 133.3 ms | 233.4 ms | 432.8 ms | 0.2 ms | −14.6 ms to 0.9 ms | no | 16.7 ms | 16.8 ms |
| `loss-stall` | P90 | 120 | 105 | 145.4 ms | 133.2 ms | 233.6 ms | 432.1 ms | 0.4 ms | −12.7 ms to 12.5 ms | no | 16.7 ms | 16.8 ms |
| `loss-stall` | P95 | 120 | 105 | 145.5 ms | 133.3 ms | 233.2 ms | 433.4 ms | — | — | — | 16.7 ms | 16.7 ms |

**The rule.** A variant is a candidate when its 95th-percentile first pixel is 10 ms or more
below P95's on every one of the six links.

- **P75** is 10 ms or more below on `u40-120`, `u20-140`, `heavy-tail` and `ramp`, and is not on
  `bursty` (0.9 ms below) or `loss-stall` (0.2 ms above).
- **P90** is on `heavy-tail` and `ramp` only.
- **No candidate.** The runner ended the night with
  `STAGE2 skipped: P95 stands on (b); no variant is 10 ms below it on every link of J`.
  `DELTA_PERCENTILE` is kept at 95.

Where a lower percentile gains nothing, `Delta` is the same under all three (`loss-stall`: 16.7 ms)
or the first pixel's 95th percentile is set by something `Delta` does not hold (`bursty`: `Delta`
is 120 to 132 ms and the three percentiles are within 1 ms). Where it gains most, `heavy-tail`,
P95's `Delta` reaches 189 ms at the 95th percentile of the walks against 17 and 30 ms.

**What the pilot cannot say.** Stage 2 was not run, so there are no tables pooled over two passes
and both frame rates, no exact interval on a variant's glitches, no held-out cells and no rig
rows on P75 or P90. The pilot's own glitch counts follow. In the paired columns the two counts
are the stops where only the variant has the event and where only P95 has it, and the upper end
is that of the interval `docs/net-experiment.md` at `ca510a9d` defines ("The interval"). With about 110 stops a
cell the upper ends are 3.0 to 5.0 per 100 stops, where the rule's glitch bound is 0.5, and 3.5
to 5.4 per 100 window tiles of excess stand-stills, where it is 0.263: the pilot decides nothing
about glitches either way.

| Link | Variant | Stops | Drawn past the last tile | With a recoil of 3 px or more | Past the last tile, against P95: only the variant / only P95, upper end per 100 stops | Recoil, against P95: the same | Window tiles | Excess stand-stills of 50 ms or more | Against P95: upper end per 100 window tiles | Turns | Drawn past the corner | Turn recoils of 3 px or more | Interior stops (`stop-go-real`) | Recoils of 3 px or more there | Placed steps | Release to B at rest: mean |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| `u40-120` | P75 | 109 | 4 | 1 | 1 / 0, 5.0 | 1 / 0, 5.0 | 222 | 6 | 3.7 | 68 | 1 | 3 | 8 | 0 | 0 | 273 ms |
| `u40-120` | P90 | 109 | 3 | 0 | 0 / 0, 3.3 | 0 / 0, 3.3 | 222 | 8 | 4.9 | 68 | 1 | 4 | 8 | 0 | 0 | 283 ms |
| `u40-120` | P95 | 109 | 3 | 0 | — | — | 222 | 10 | — | 68 | 1 | 4 | 8 | 0 | 0 | 290 ms |
| `u20-140` | P75 | 112 | 5 | 0 | 1 / 1, 4.9 | 0 / 1, 3.2 | 220 | 6 | 4.7 | 76 | 1 | 2 | 4 | 0 | 0 | 303 ms |
| `u20-140` | P90 | 112 | 3 | 0 | 0 / 2, 3.0 | 0 / 1, 3.2 | 220 | 5 | 4.0 | 76 | 1 | 2 | 4 | 0 | 2 | 315 ms |
| `u20-140` | P95 | 112 | 5 | 1 | — | — | 220 | 7 | — | 76 | 1 | 2 | 4 | 0 | 0 | 323 ms |
| `heavy-tail` | P75 | 111 | 3 | 1 | 0 / 0, 3.3 | 0 / 0, 3.3 | 232 | 4 | 4.1 | 61 | 0 | 0 | 9 | 0 | 2 | 218 ms |
| `heavy-tail` | P90 | 111 | 4 | 2 | 1 / 0, 4.9 | 1 / 0, 4.9 | 232 | 3 | 3.5 | 61 | 0 | 0 | 9 | 0 | 0 | 225 ms |
| `heavy-tail` | P95 | 111 | 3 | 1 | — | — | 232 | 3 | — | 61 | 0 | 1 | 9 | 0 | 4 | 248 ms |
| `bursty` | P75 | 108 | 3 | 0 | 0 / 0, 3.4 | 0 / 1, 3.3 | 216 | 6 | 5.3 | 64 | 0 | 0 | 12 | 0 | 1 | 270 ms |
| `bursty` | P90 | 108 | 3 | 1 | 0 / 0, 3.4 | 0 / 0, 3.4 | 216 | 4 | 4.0 | 64 | 0 | 1 | 12 | 0 | 2 | 305 ms |
| `bursty` | P95 | 108 | 3 | 1 | — | — | 216 | 5 | — | 64 | 0 | 2 | 12 | 0 | 3 | 314 ms |
| `ramp` | P75 | 108 | 2 | 2 | 0 / 0, 3.4 | 1 / 3, 4.5 | 226 | 7 | 5.4 | 45 | 0 | 2 | 10 | 0 | 0 | 278 ms |
| `ramp` | P90 | 108 | 2 | 2 | 0 / 0, 3.4 | 0 / 2, 3.1 | 226 | 7 | 5.4 | 45 | 0 | 3 | 10 | 0 | 0 | 311 ms |
| `ramp` | P95 | 108 | 2 | 4 | — | — | 226 | 6 | — | 45 | 0 | 3 | 10 | 0 | 0 | 321 ms |
| `loss-stall` | P75 | 110 | 4 | 1 | 0 / 0, 3.3 | 0 / 0, 3.3 | 222 | 8 | 5.2 | 62 | 0 | 0 | 10 | 0 | 2 | 204 ms |
| `loss-stall` | P90 | 110 | 4 | 1 | 0 / 0, 3.3 | 0 / 0, 3.3 | 222 | 8 | 5.2 | 62 | 0 | 0 | 10 | 0 | 2 | 201 ms |
| `loss-stall` | P95 | 110 | 4 | 1 | — | — | 222 | 9 | — | 62 | 0 | 0 | 10 | 0 | 2 | 202 ms |

By pattern class, pooled over the six links:

| Class | Variant | Walks | Stops that count | Drawn past the last tile | With a recoil of 3 px or more | Turns | Drawn past the corner | Turn recoils of 3 px or more | Interior stops | Recoils of 3 px or more there | Window tiles | Excess stand-stills of 50 ms or more |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| `straight` | P75 | 189 | 189 | 1 | 0 | 0 | 0 | 0 | 0 | 0 | 133 | 1 |
| `straight` | P90 | 189 | 189 | 1 | 1 | 0 | 0 | 0 | 0 | 0 | 133 | 0 |
| `straight` | P95 | 189 | 189 | 1 | 0 | 0 | 0 | 0 | 0 | 0 | 133 | 2 |
| `turns` | P75 | 131 | 131 | 2 | 1 | 240 | 0 | 0 | 0 | 0 | 552 | 6 |
| `turns` | P90 | 131 | 131 | 2 | 1 | 240 | 0 | 0 | 0 | 0 | 552 | 3 |
| `turns` | P95 | 131 | 131 | 2 | 1 | 240 | 0 | 0 | 0 | 0 | 552 | 6 |
| `reversal` | P75 | 82 | 82 | 15 | 2 | 136 | 2 | 7 | 0 | 0 | 324 | 27 |
| `reversal` | P90 | 82 | 82 | 15 | 3 | 136 | 2 | 10 | 0 | 0 | 324 | 29 |
| `reversal` | P95 | 82 | 82 | 15 | 5 | 136 | 2 | 12 | 0 | 0 | 324 | 28 |
| `tap` | P75 | 73 | 73 | 1 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| `tap` | P90 | 73 | 73 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| `tap` | P95 | 73 | 73 | 1 | 1 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| `turn-walk` | P75 | 74 | 74 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 47 | 0 |
| `turn-walk` | P90 | 74 | 74 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 47 | 0 |
| `turn-walk` | P95 | 74 | 74 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 47 | 1 |
| `stop-go-quick` | P75 | 56 | 56 | 1 | 1 | 0 | 0 | 0 | 56 | 0 | 156 | 2 |
| `stop-go-quick` | P90 | 56 | 56 | 1 | 1 | 0 | 0 | 0 | 56 | 0 | 156 | 2 |
| `stop-go-quick` | P95 | 56 | 56 | 1 | 1 | 0 | 0 | 0 | 56 | 0 | 156 | 0 |
| `stop-go-real` | P75 | 53 | 53 | 1 | 1 | 0 | 0 | 0 | 53 | 0 | 126 | 1 |
| `stop-go-real` | P90 | 53 | 53 | 0 | 0 | 0 | 0 | 0 | 53 | 0 | 126 | 1 |
| `stop-go-real` | P95 | 53 | 53 | 0 | 0 | 0 | 0 | 0 | 53 | 0 | 126 | 3 |
| `bump` | P75 | 62 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| `bump` | P90 | 62 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| `bump` | P95 | 62 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |

- A `bump` counts for no stop. Only `turns` and `reversal` walks have a turn of the path, and a
  `tap` has no stand-still window.
- The `reversal` class has 15 stops drawn past the last tile under each variant: the same 15
  walks under all three. Its turn recoils of 3 px or more are 7, 10 and 12 in 136 turns.
- No interior stop of a `stop-go` walk recoils under any variant.

**The agreement cells.** The three variants on the even links and on `step`, 50 walks a cell at
60 Hz, reported and not judged:

| Link | Variant | Walks | Count for the first pixel | Mean | Median | 95th percentile | `Delta` at the keydown: median | Stops | Drawn past the last tile | With a recoil of 3 px or more | Window tiles | Excess stand-stills of 50 ms or more |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| `local` | P75 | 50 | 37 | 51.5 ms | 49.7 ms | 51.1 ms | 16.7 ms | 42 | 0 | 0 | 105 | 1 |
| `local` | P90 | 50 | 37 | 49.9 ms | 50.0 ms | 51.0 ms | 16.7 ms | 42 | 0 | 0 | 105 | 0 |
| `local` | P95 | 50 | 37 | 49.8 ms | 50.0 ms | 51.2 ms | 16.7 ms | 42 | 0 | 0 | 105 | 1 |
| `c100` | P75 | 50 | 43 | 253.5 ms | 250.0 ms | 250.8 ms | 16.7 ms | 45 | 1 | 1 | 126 | 1 |
| `c100` | P90 | 50 | 43 | 250.6 ms | 250.0 ms | 250.7 ms | 16.7 ms | 45 | 1 | 1 | 126 | 0 |
| `c100` | P95 | 50 | 43 | 253.9 ms | 249.6 ms | 250.8 ms | 16.7 ms | 45 | 1 | 1 | 126 | 0 |
| `c150` | P75 | 50 | 41 | 352.1 ms | 349.7 ms | 350.6 ms | 16.7 ms | 47 | 1 | 2 | 103 | 2 |
| `c150` | P90 | 50 | 41 | 353.4 ms | 349.9 ms | 351.4 ms | 16.7 ms | 47 | 1 | 2 | 103 | 2 |
| `c150` | P95 | 50 | 41 | 349.7 ms | 349.9 ms | 350.5 ms | 16.7 ms | 47 | 1 | 2 | 103 | 2 |
| `step` | P75 | 50 | 40 | 231.4 ms | 200.2 ms | 299.3 ms | 92.0 ms | 46 | 1 | 1 | 67 | 2 |
| `step` | P90 | 50 | 40 | 235.7 ms | 200.5 ms | 299.9 ms | 96.0 ms | 46 | 1 | 1 | 67 | 2 |
| `step` | P95 | 50 | 40 | 237.7 ms | 200.8 ms | 299.2 ms | 98.3 ms | 46 | 1 | 1 | 67 | 2 |

On the even links `Delta` is one frame under every variant and the three medians agree within
0.4 ms; the means differ by up to 3.7 ms, in 37 to 43 walks. On `step` the three are within
6.3 ms at the mean and 0.7 ms at the 95th percentile.

## The A/B night: three renderers on the rig's rows

**What this records.** The second night of the overnight experiment, run by the runner of commit
`c3986e99`, which built three arms and gave a verdict between them (`docs/net-experiment.md`
describes the runner, which measures one build a night): every rig row in three arms on the same
plan, seeds, link traces and lanes. O is the build the night ran on with the watcher off, which
draws remotes with the adaptive delay. W1 is the first night's watcher (`db32b1a7`). W2 is the
build the night ran on with the watcher on: W1 with the server's back-dating of a late held step (harness slice
`wr261204-y6`) and the 20 ms flat buffer (`wr261204-y7`). Each row's figures stand beside the
bound its criterion sets (harness spec `M-weekly-review-2026-12-04`, in the harness's git history
at `e47f9f5`; the criterion's number is
given with each table), and beside the movement design's model figure where it has one.

**Verdicts.**

- **The three-arm verdict does not favour W2.** The verdict's four rules, as that night's
  `verdict.mjs` computed them from the rows: (a) fails, (b) fails, (c) holds, (d) fails. Each
  failure is listed under "The verdict" below.
- **The operator ruled the watcher on regardless** (movement design ruling M11, 2026-12-20 and
  2026-12-21;
  harness slice `wr261204-y8` switches it), ranking walk-backs, pauses and the player's own
  response above a remote's start delay. Most of the door walk's failures are how that night's
  runner counted it ("The door walk" below). W2's remaining costs are a remote's start 9.5 to 13.5 ms
  later than W1's, and moves drawn a little fast: the second tile of some 60 Hz presses drawn in
  10 frames, which W1 has too; 2.4 and 2.6 % of the door walk's drawn moves at 60 Hz on the local
  and 150 ms links; and 10.4 and 5.0 % of the crowd's at 60 Hz (W1 9.6 and 7.1 %).
- **On walk-backs and pauses W2 is level with or better than both other arms on the links up to
  150 ms each way and the uneven links.** On the uneven links it has 0.58 to 0.64 fewer excess
  stand-stills a walk than O and 0.13 to 0.16 fewer than W1, and on the even links no stop recoil
  and no overshoot. The exceptions: with 250 ms each way it recoils more than O, which never draws
  a remote past half a tile beyond its newest one (48 and 50 against 32 and 34 per 100 stops of a
  press); in the 2.5 s stall and the lost release it walks back the one tile y2.11 allows where O
  walks back half a tile; and the door walk's threshold stand counts slightly more in W2 than in
  W1 on two cells (0.490 against 0.470, 0.435 against 0.430).
- **A remote's zone change is drawn early in every arm** ("A door crossing on a watcher's screen"
  below). That needs a change in how the watcher handles a zone change, not a value, and is
  harness slice `wr261204-y9`'s.

### The night

Measured on 2026-12-20 from 03:25 to 22:48 UTC (19 h 23 min) at commit `c3986e99`, run directory
`20261220T032515-c3986e99` (kept outside the repository). Every arm used the same plan: 250 cells
(a row, a link and a frame rate), interleaved cell by cell, each arm on its own build's server
module and client.

| Arm | Build | Watcher | Walks counted |
|---|---|---|---|
| O | `c3986e99` | off | 10,523 |
| W1 | `db32b1a7` | on | 10,527 |
| W2 | `c3986e99` | on | 10,515 |

- **Lanes.** 4, by the operator's ruling of 2026-12-20 (`lanesSource`: `operator (--lanes)`).
  The run this one replaced chose 2 lanes by its calibration, which projected 38 h. Its
  calibration measured walks with a long frame in B at 0 % on 1 lane, 0.83 % on 2, 1.25 % on 4
  (over the 1-point limit by 0.25), 12.78 % on 6 and 99.58 % on 8. At 4 lanes the first pixel's
  median and p95 were 258.7 and 268.5 ms against 2 lanes' 259.7 and 268.2 ms, and frame lateness
  1.5 ms at p99 on both. That run's directory was deleted; the figures are the ones the ruling
  records (harness spec `wr261204-z1`). On this night 5 walks of O, 5 of W1 and 7 of W2 had a
  long frame in B. A long frame can add a stand-still or a compressed move; those walks are
  counted, not removed.
- **Pinning.** The lanes ran on CPUs 20 to 31, three a lane; the server and runner on CPUs 0
  to 19.
- **Nothing lost.** No cell failed, was rerun or stalled, no walk was aborted, and no page
  reloaded. Every counted walk that has a `Delta` in B replayed it from B's message log within
  the runner's tolerance (`delta_replay_ok`); the crowd's and the bursts' walks have none. No walk
  had a flagged measure, so no cell lacks in any arm.
- **The progress log** counts 282 runs (94 cell groups in each of three arms) and 28,740 walks,
  warm-ups included and a crowd walk once; the figures below count walks without warm-ups, and a
  crowd walk once for each walker it records.
- **Keys.** Every key change fired at a seeded random phase of the walker's frame, the same phase
  for a walk in every arm.
- **The verdict's seed.** The night's request (monster-realm#1052) named no resampling seed; the
  verdict used the run id, `20261220T032515-c3986e99`. One interval is near its limit: (b)
  against W1 on the even pool at 30 Hz, whose lower end is 9.9 ms against 10 ms. It holds; another
  seed could fail it. Every failing interval is at least 0.6 ms from its limit (W1, uneven pool,
  60 Hz: 10.6 ms).
- **The load.** The sidecar's export succeeded. Host metrics are in the run directory's
  `machine.jsonl` and `host-metrics.jsonl`.

What each row counted, each arm alike but `x2.3`. Warm-ups and walks off plan are in no figure.

| Row | Cells | Walks counted a cell, each arm | Warm-ups and walks off plan, each arm | Walks with a flagged measure (W2) |
|---|---|---|---|---|
| crowd:1 | 2 | 280 | 84 / 84 / 84 | 0 |
| crowd:3 | 2 | 240 | 72 / 72 / 72 | 0 |
| door-walk | 12 | 200 | 36 / 36 / 36 | 0 |
| door:after1 | 12 | 8 | 0 / 0 / 0 | 0 |
| door:after2 | 12 | 8 | 0 / 0 / 0 | 0 |
| door:after3 | 12 | 8 | 0 / 0 / 0 | 0 |
| door:after6 | 12 | 8 | 0 / 0 / 0 | 0 |
| door:burst | 12 | 8 | 12 / 12 / 12 | 0 |
| door:ends | 12 | 8 | 12 / 12 / 12 | 0 |
| door:stall25 | 12 | 8 | 12 / 12 / 12 | 0 |
| door:turn | 12 | 8 | 0 / 0 / 0 | 0 |
| encounter:after1 | 12 | 8 | 0 / 0 / 0 | 0 |
| encounter:after2 | 12 | 8 | 0 / 0 / 0 | 0 |
| encounter:after3 | 12 | 8 | 0 / 0 / 0 | 0 |
| encounter:after6 | 12 | 8 | 0 / 0 / 0 | 0 |
| encounter:burst | 12 | 8 | 12 / 12 / 12 | 0 |
| encounter:stall25 | 12 | 8 | 12 / 12 / 12 | 0 |
| encounter:turn | 12 | 8 | 12 / 12 / 12 | 0 |
| press | 12 | 50 | 36 / 36 / 36 | 0 |
| stall:held1 | 2 | 100 | 6 / 6 / 6 | 0 |
| stall:held25 | 2 | 100 | 6 / 6 / 6 | 0 |
| stall:lostrel | 2 | 100 | 6 / 6 / 6 | 0 |
| stall:rel1 | 2 | 100 | 6 / 6 / 6 | 0 |
| stall:turn1 | 2 | 100 | 6 / 6 / 6 | 0 |
| switch | 8 | 20 | 24 / 24 / 24 | 0 |
| tap | 6 | 200 | 18 / 18 / 18 | 0 |
| turn | 12 | 200 | 36 / 36 / 36 | 0 |
| x2.3 | 6 | 39–50 (O 283, W1 287, W2 275 in all) | 35 / 31 / 43 | 0 |

- Besides 18 warm-ups in each arm, `x2.3` left 17 pairs of O, 13 of W1 and 25 of W2 off plan,
  whose predicted tiles differed from the planned path's (`docs/net-experiment.md`, "What
  counts"); 39 to 50 pairs a cell count, against the 50 the criterion asks for.
- Every encounter walk fought a battle on the step its kind schedules: the countdown was primed
  one grass step from zero before each walk ("The door, encounter and tap rows" in
  `docs/net-experiment.md`). So the labelled counts are even, 8 a kind a cell, and no kind fell
  short.

| Kind | Walks scheduled a cell | Walks with a battle, all cells: O / W1 / W2 | Battles by step after the stall (W2, all cells) | No battle (W2) |
|---|---|---|---|---|
| encounter:after1 | 8 | 96 / 96 / 96 | after1 96 | 0 |
| encounter:after2 | 8 | 96 / 96 / 96 | after2 96 | 0 |
| encounter:after3 | 8 | 96 / 96 / 96 | after3 96 | 0 |
| encounter:after6 | 8 | 96 / 96 / 96 | after6 96 | 0 |
| encounter:burst | 8 | 96 / 96 / 96 | burst 96 | 0 |
| encounter:stall25 | 8 | 96 / 96 / 96 | stall25 96 | 0 |
| encounter:turn | 8 | 96 / 96 / 96 | turn 96 | 0 |

- The door and encounter rows run 8 walks a kind a cell, against 50 for a press and 200 for the
  walk with a turn, so they contribute fewer walks to rule (c)'s pooled means.

### The verdict

Each comparison pairs W2's walks with its comparator's by seed and trace position. "Even" pools
the local, 100 ms and 150 ms links; "uneven" the 40 to 120 ms and 20 to 140 ms links; "local" in
(d) is the stall rows' link. The rules, as that night's runner computed them (`verdict.mjs` at
commit `c3986e99`): (a) W2 has fewer excess stand-stills than O and W1 on the uneven pool (the
interval's upper end below 0); (b) W2's first pixel is earlier than O's, and not shown to be more
than 10 ms later than W1's (the interval's lower end at most 10 ms); (c) W2 is worse than neither O nor W1
on recoils, compressed moves, ending off the walker's tile and the effect lead (Holm-adjusted p of
0.05 or more); (d) W2 is worse than W1 on none of the stall rows' and crowd's measures. Each rule
also holds only if its bound checks (the next table) are met.

| Rule | Measure | Against | Pool | Rate | Pairs | W2 less the comparator | 95 % interval | Holm-adjusted p | Holds |
|---|---|---|---|---|---|---|---|---|---|
| (a) | `excess_stand` | O | uneven | 60 Hz | 840 | -0.638 | -0.724 to -0.555 | — | yes |
| (a) | `excess_stand` | O | uneven | 30 Hz | 840 | -0.582 | -0.664 to -0.501 | — | yes |
| (a) | `excess_stand` | W1 | uneven | 60 Hz | 840 | -0.129 | -0.164 to -0.092 | — | yes |
| (a) | `excess_stand` | W1 | uneven | 30 Hz | 840 | -0.161 | -0.188 to -0.133 | — | yes |
| (b) | `first_px_ms` | O | even | 60 Hz | 150 | -285.6 | -296.7 to -275.0 | — | yes |
| (b) | `first_px_ms` | O | even | 30 Hz | 150 | -291.1 | -301.5 to -280.5 | — | yes |
| (b) | `first_px_ms` | O | uneven | 60 Hz | 100 | -286.6 | -299.2 to -274.1 | — | yes |
| (b) | `first_px_ms` | O | uneven | 30 Hz | 100 | -298.9 | -313.2 to -284.4 | — | yes |
| (b) | `first_px_ms` | W1 | even | 60 Hz | 150 | 13.5 | 12.4 to 14.5 | — | **no** |
| (b) | `first_px_ms` | W1 | even | 30 Hz | 150 | 12.1 | 9.9 to 14.2 | — | yes |
| (b) | `first_px_ms` | W1 | uneven | 60 Hz | 100 | 12.1 | 10.6 to 13.6 | — | **no** |
| (b) | `first_px_ms` | W1 | uneven | 30 Hz | 100 | 9.5 | 6.5 to 12.7 | — | yes |
| (c) | `recoils_3px` | O | even | 60 Hz | 2424 | -4.950 | — | 1.000 | yes |
| (c) | `recoils_3px` | O | even | 30 Hz | 2452 | -4.874 | — | 1.000 | yes |
| (c) | `recoils_3px` | O | uneven | 60 Hz | 1148 | -4.878 | — | 1.000 | yes |
| (c) | `recoils_3px` | O | uneven | 30 Hz | 1148 | -4.747 | — | 1.000 | yes |
| (c) | `recoils_3px` | O | c250 | 60 Hz | 554 | -0.271 | — | 1.000 | yes |
| (c) | `recoils_3px` | O | c250 | 30 Hz | 554 | 2.347 | — | 1.000 | yes |
| (c) | `recoils_3px` | W1 | even | 60 Hz | 2425 | 0.000 | — | 1.000 | yes |
| (c) | `recoils_3px` | W1 | even | 30 Hz | 2452 | 0.000 | — | 1.000 | yes |
| (c) | `recoils_3px` | W1 | uneven | 60 Hz | 1148 | -0.261 | — | 1.000 | yes |
| (c) | `recoils_3px` | W1 | uneven | 30 Hz | 1148 | -0.261 | — | 1.000 | yes |
| (c) | `recoils_3px` | W1 | c250 | 60 Hz | 554 | -5.596 | — | 1.000 | yes |
| (c) | `recoils_3px` | W1 | c250 | 30 Hz | 554 | -1.715 | — | 1.000 | yes |
| (c) | `compressed_share` | O | uneven | 60 Hz | 940 | -0.061 | — | 1.000 | yes |
| (c) | `compressed_share` | O | uneven | 30 Hz | 940 | -0.018 | — | 1.000 | yes |
| (c) | `compressed_share` | W1 | uneven | 60 Hz | 940 | -0.001 | — | 1.000 | yes |
| (c) | `compressed_share` | W1 | uneven | 30 Hz | 940 | -0.005 | — | 1.000 | yes |
| (c) | `off_tile` | O | even | 60 Hz | 2424 | -0.009 | — | 1.000 | yes |
| (c) | `off_tile` | O | even | 30 Hz | 2452 | -0.007 | — | 1.000 | yes |
| (c) | `off_tile` | O | uneven | 60 Hz | 1148 | -0.012 | — | 1.000 | yes |
| (c) | `off_tile` | O | uneven | 30 Hz | 1148 | -0.011 | — | 1.000 | yes |
| (c) | `off_tile` | O | c250 | 60 Hz | 554 | -0.013 | — | 1.000 | yes |
| (c) | `off_tile` | O | c250 | 30 Hz | 554 | -0.014 | — | 1.000 | yes |
| (c) | `off_tile` | W1 | even | 60 Hz | 2425 | 0.000 | — | 1.000 | yes |
| (c) | `off_tile` | W1 | even | 30 Hz | 2452 | 0.000 | — | 1.000 | yes |
| (c) | `off_tile` | W1 | uneven | 60 Hz | 1148 | 0.000 | — | 1.000 | yes |
| (c) | `off_tile` | W1 | uneven | 30 Hz | 1148 | -0.003 | — | 1.000 | yes |
| (c) | `off_tile` | W1 | c250 | 60 Hz | 554 | 0.000 | — | 1.000 | yes |
| (c) | `off_tile` | W1 | c250 | 30 Hz | 554 | -0.004 | — | 1.000 | yes |
| (c) | `lead_outside` | O | even | 60 Hz | 960 | 0.000 | — | 1.000 | yes |
| (c) | `lead_outside` | O | even | 30 Hz | 960 | 0.000 | — | 1.000 | yes |
| (c) | `lead_outside` | O | uneven | 60 Hz | 640 | 0.000 | — | 1.000 | yes |
| (c) | `lead_outside` | O | uneven | 30 Hz | 640 | 0.000 | — | 1.000 | yes |
| (c) | `lead_outside` | O | c250 | 60 Hz | 320 | 0.000 | — | 1.000 | yes |
| (c) | `lead_outside` | O | c250 | 30 Hz | 320 | 0.000 | — | 1.000 | yes |
| (c) | `lead_outside` | W1 | even | 60 Hz | 960 | 0.000 | — | 1.000 | yes |
| (c) | `lead_outside` | W1 | even | 30 Hz | 960 | 0.000 | — | 1.000 | yes |
| (c) | `lead_outside` | W1 | uneven | 60 Hz | 640 | 0.000 | — | 1.000 | yes |
| (c) | `lead_outside` | W1 | uneven | 30 Hz | 640 | 0.000 | — | 1.000 | yes |
| (c) | `lead_outside` | W1 | c250 | 60 Hz | 320 | 0.000 | — | 1.000 | yes |
| (c) | `lead_outside` | W1 | c250 | 30 Hz | 320 | 0.000 | — | 1.000 | yes |
| (d) | `excess_stand` | W1 | local | 60 Hz | 520 | 0.000 | — | 1.000 | yes |
| (d) | `excess_stand` | W1 | local | 30 Hz | 520 | 0.000 | — | 1.000 | yes |
| (d) | `recoils_3px` | W1 | local | 60 Hz | 520 | 0.000 | — | 1.000 | yes |
| (d) | `recoils_3px` | W1 | local | 30 Hz | 520 | 0.000 | — | 1.000 | yes |
| (d) | `compressed_share` | W1 | local | 60 Hz | 650 | -0.020 | — | 1.000 | yes |
| (d) | `compressed_share` | W1 | local | 30 Hz | 650 | 0.003 | — | 0.254 | yes |
| (d) | `compressed_share` | W1 | c100 | 60 Hz | 670 | -0.018 | — | 1.000 | yes |
| (d) | `compressed_share` | W1 | c100 | 30 Hz | 670 | 0.000 | — | 1.000 | yes |
| (d) | `compressed_share` | W1 | c150 | 60 Hz | 670 | 0.002 | — | 1.000 | yes |
| (d) | `compressed_share` | W1 | c150 | 30 Hz | 670 | 0.002 | — | 1.000 | yes |
| (d) | `withdraw_px` | W1 | local | 60 Hz | 500 | 0.0 | — | 1.000 | yes |
| (d) | `withdraw_px` | W1 | local | 30 Hz | 500 | 0.0 | — | 1.000 | yes |
| (d) | `withdraw_start_ms` | W1 | local | 60 Hz | 200 | 3.8 | — | 1.000 | yes |
| (d) | `withdraw_start_ms` | W1 | local | 30 Hz | 200 | -3.9 | — | 1.000 | yes |

- **(a)** holds on its comparisons and fails on two bound checks: B1 on the door walk at 60 Hz,
  on the local and 100 ms links.
- **(b)** fails on W1: W2's first pixel is 12.1 to 13.5 ms later on the even pool, and 9.5 to
  12.1 ms later on the uneven pool, against the 10 ms the buffer's raise adds. The server
  dates a step the same in W1 and W2 on these walks and `Delta` is the same, so the rest is in
  the drawing; what it is has not been measured.
- **(c)** holds in all 40 comparisons.
- **(d)** holds on its comparisons and fails on B6: the door walk on every even cell, and the
  press at 60 Hz on the even links.

The bound checks (`docs/net-experiment.md`, "The bound checks", which quotes each criterion's
bound): 65 of 76 met.

| Check | Row | Link | Rate | W2 | Bound | Result |
|---|---|---|---|---|---|---|
| B1 | door-walk | none | 60 Hz | 0.43 | ≤ 0.03 | **missed** |
| B1 | door-walk | none | 30 Hz | 0.00 | ≤ 0.03 | met |
| B1 | door-walk | 100 ms | 60 Hz | 0.49 | ≤ 0.03 | **missed** |
| B1 | door-walk | 100 ms | 30 Hz | 0.00 | ≤ 0.03 | met |
| B1 | door-walk | 150 ms | 60 Hz | 0.00 | ≤ 0.03 | met |
| B1 | door-walk | 150 ms | 30 Hz | 0.00 | ≤ 0.03 | met |
| B1 | switch | 100 ms | 60 Hz | 0.00 | ≤ 0.03 | met |
| B1 | switch | 100 ms | 30 Hz | 0.00 | ≤ 0.03 | met |
| B1 | switch | 150 ms | 60 Hz | 0.00 | ≤ 0.03 | met |
| B1 | switch | 150 ms | 30 Hz | 0.00 | ≤ 0.03 | met |
| B1 | tap | none | 60 Hz | 0.00 | ≤ 0.03 | met |
| B1 | tap | none | 30 Hz | 0.00 | ≤ 0.03 | met |
| B1 | tap | 100 ms | 60 Hz | 0.00 | ≤ 0.03 | met |
| B1 | tap | 100 ms | 30 Hz | 0.00 | ≤ 0.03 | met |
| B1 | tap | 150 ms | 60 Hz | 0.00 | ≤ 0.03 | met |
| B1 | tap | 150 ms | 30 Hz | 0.00 | ≤ 0.03 | met |
| B1 | turn | none | 60 Hz | 0.00 | ≤ 0.03 | met |
| B1 | turn | none | 30 Hz | 0.00 | ≤ 0.03 | met |
| B1 | turn | 100 ms | 60 Hz | 0.00 | ≤ 0.03 | met |
| B1 | turn | 100 ms | 30 Hz | 0.00 | ≤ 0.03 | met |
| B1 | turn | 150 ms | 60 Hz | 0.00 | ≤ 0.03 | met |
| B1 | turn | 150 ms | 30 Hz | 0.00 | ≤ 0.03 | met |
| B2 | stall:held1 | none | 60 Hz | 0.00 | ≤ 0.30 | met |
| B2 | stall:held1 | none | 30 Hz | 0.00 | ≤ 0.30 | met |
| B3 | stall:held1 | none | 60 Hz | 0.0 | 0.0 | met |
| B3 | stall:held1 | none | 30 Hz | 0.0 | 0.0 | met |
| B4 | stall:held25 | none | 60 Hz | 32.0 | ≤ 32.0 | met |
| B4 | stall:held25 | none | 30 Hz | 32.0 | ≤ 32.0 | met |
| B4 | stall:lostrel | none | 60 Hz | 32.0 | ≤ 32.0 | met |
| B4 | stall:lostrel | none | 30 Hz | 32.0 | ≤ 32.0 | met |
| B5 | stall:held25 | none | 60 Hz | 2176.7 | ≤ 2300.0 | met |
| B5 | stall:held25 | none | 30 Hz | 2175.5 | ≤ 2300.0 | met |
| B5 | stall:lostrel | none | 60 Hz | 2182.7 | ≤ 2300.0 | met |
| B5 | stall:lostrel | none | 30 Hz | 2199.6 | ≤ 2300.0 | met |
| B6 | door-walk | none | 60 Hz | 0.63 | ≤ 0.02 | **missed** |
| B6 | door-walk | none | 30 Hz | 0.62 | ≤ 0.04 | **missed** |
| B6 | door-walk | 100 ms | 60 Hz | 0.63 | ≤ 0.02 | **missed** |
| B6 | door-walk | 100 ms | 30 Hz | 0.62 | ≤ 0.04 | **missed** |
| B6 | door-walk | 150 ms | 60 Hz | 0.63 | ≤ 0.02 | **missed** |
| B6 | door-walk | 150 ms | 30 Hz | 0.62 | ≤ 0.04 | **missed** |
| B6 | press | none | 60 Hz | 0.04 | ≤ 0.02 | **missed** |
| B6 | press | none | 30 Hz | 0.01 | ≤ 0.04 | met |
| B6 | press | 100 ms | 60 Hz | 0.05 | ≤ 0.02 | **missed** |
| B6 | press | 100 ms | 30 Hz | 0.01 | ≤ 0.04 | met |
| B6 | press | 150 ms | 60 Hz | 0.05 | ≤ 0.02 | **missed** |
| B6 | press | 150 ms | 30 Hz | 0.01 | ≤ 0.04 | met |
| B6 | switch | 100 ms | 60 Hz | 0.01 | ≤ 0.02 | met |
| B6 | switch | 100 ms | 30 Hz | 0.01 | ≤ 0.04 | met |
| B6 | switch | 150 ms | 60 Hz | 0.01 | ≤ 0.02 | met |
| B6 | switch | 150 ms | 30 Hz | 0.02 | ≤ 0.04 | met |
| B6 | tap | none | 60 Hz | 0.00 | ≤ 0.02 | met |
| B6 | tap | none | 30 Hz | 0.00 | ≤ 0.04 | met |
| B6 | tap | 100 ms | 60 Hz | 0.00 | ≤ 0.02 | met |
| B6 | tap | 100 ms | 30 Hz | 0.00 | ≤ 0.04 | met |
| B6 | tap | 150 ms | 60 Hz | 0.00 | ≤ 0.02 | met |
| B6 | tap | 150 ms | 30 Hz | 0.00 | ≤ 0.04 | met |
| B6 | turn | none | 60 Hz | 0.01 | ≤ 0.02 | met |
| B6 | turn | none | 30 Hz | 0.02 | ≤ 0.04 | met |
| B6 | turn | 100 ms | 60 Hz | 0.01 | ≤ 0.02 | met |
| B6 | turn | 100 ms | 30 Hz | 0.02 | ≤ 0.04 | met |
| B6 | turn | 150 ms | 60 Hz | 0.01 | ≤ 0.02 | met |
| B6 | turn | 150 ms | 30 Hz | 0.01 | ≤ 0.04 | met |
| B6 | x2.3 | none | 60 Hz | no value | ≤ 0.02 | met |
| B6 | x2.3 | none | 30 Hz | no value | ≤ 0.04 | met |
| B6 | x2.3 | 100 ms | 60 Hz | no value | ≤ 0.02 | met |
| B6 | x2.3 | 100 ms | 30 Hz | no value | ≤ 0.04 | met |
| B6 | x2.3 | 150 ms | 60 Hz | no value | ≤ 0.02 | met |
| B6 | x2.3 | 150 ms | 30 Hz | no value | ≤ 0.04 | met |
| B7 | crowd:1 | none | 60 Hz | 0.00 | ≤ 0.03 | met |
| B7 | crowd:1 | none | 30 Hz | 0.00 | ≤ 0.03 | met |
| B7 | crowd:3 | none | 60 Hz | 0.00 | ≤ 0.03 | met |
| B7 | crowd:3 | none | 30 Hz | 0.00 | ≤ 0.03 | met |
| B8 | crowd:1 | none | 60 Hz | 0.00 | 0.00 | met |
| B8 | crowd:1 | none | 30 Hz | 0.00 | 0.00 | met |
| B8 | crowd:3 | none | 60 Hz | 0.00 | 0.00 | met |
| B8 | crowd:3 | none | 30 Hz | 0.00 | 0.00 | met |

### The door walk

The door walk starts in the walker's zone, walks north through a door and on into the zone where
B stands (`docs/net-experiment.md`, "The door, encounter and tap rows"). Most of its two failures
are in how that night's runner counted it, in every arm; what remains is below:

- **Excess stand-stills (B1).** In every walk of every arm, B draws one stand on the door's
  arrival tile: B places the walker there before the walker's own screen swaps zones (about
  200 ms before it on the local link at 60 Hz, 17 to 52 ms on the 100 ms and uneven links at
  60 Hz), and
  draws it still until its next step. The excess subtracts A's own stand on that tile, and A's
  own stand there is 49 to 50 ms at 60 Hz on the local, 100 ms and uneven links, at the 50 ms
  threshold. So whether a walk counts an excess is the threshold's noise: at 60 Hz on the local
  and 100 ms links O has 44 and 56 % of walks with one, W1 47 and 48 %, W2 43 and 49 %, and on
  40 to 120 ms every arm has 0.43 to 0.44 a walk, over y2.9's 0.2. At 30 Hz and on the slower
  links A's own stand is 65 ms or more and cancels B's.
- **Compressed moves (B6).** The share counts every straight move of the path (eight in most
  walks, nine in 912 of 7,200), and five are before the door, which B never draws: B's first frame
  of each is both its start and its end, so each counts as drawn in no time. Five of eight is
  62.5 %, about the figure in every arm (61.4 to 65.4 % a cell). Over the moves
  B draws, the share at 60 Hz is 0.3 % (O), 18.2 % (W1) and 2.4 % (W2) on the local link,
  1.1 %, 17.3 % and 1.9 % at 100 ms, and 0.3 %, 3.2 % and 2.6 % at 150 ms; at 30 Hz 0.3 to 2.2 %
  in every arm.
- With the compressed share counted over what B draws, W2's door walk is still over B6's 2 % at
  60 Hz on the local and 150 ms links (2.4 and 2.6 %), so rule (d) still fails, on the press and
  on those two door-walk cells.
- **What a player sees at the door.** B's stand on the arrival tile, median: 282 ms in W2 against
  350 ms in O on the local link at 60 Hz, 283 against 450 ms at 100 ms, 367 against 633 ms at
  150 ms. A second stand later in the walk, over every link and rate: 0.8 % of W2's walks, 3.3 %
  of W1's, 6.2 % of O's.

**Counted over what B can draw.** The runner counts the door walk from the tile B first draws
the walker on (`docs/net-experiment.md`, "The door, encounter and tap rows": the excess from
stands past the arrival tile, the compressed share over the two moves after it, and B's stand on
the arrival tile less A's own as `arrival_stand_ms`). W2's 2,400 door walks of this night, as
recorded and measured again from their recorded frames (`just net-experiment record --run-dir
<night>:W2 --against <night>:W2`, 2026-12-21; every other measure of every cell of W2's 10,750
walks with frames came out as recorded):

| Delay each way | Rate | Walks | Excess stand-stills a walk, recorded | counted again | Compressed share, recorded | counted again | B6's bound | Arrival stand less A's, median | Walks under 50 ms |
|---|---|---|---|---|---|---|---|---|---|
| none | 60 Hz | 200 | 0.430 | 0.000 | 62.9 % | 3.6 % | ≤ 2 % | 216.9 ms | 0 of 200 |
| none | 30 Hz | 200 | 0.000 | 0.000 | 62.3 % | 2.4 % | ≤ 4 % | 233.6 ms | 0 of 200 |
| 100 ms | 60 Hz | 200 | 0.490 | 0.000 | 62.6 % | 2.8 % | ≤ 2 % | 217.0 ms | 0 of 200 |
| 100 ms | 30 Hz | 200 | 0.000 | 0.000 | 61.6 % | 0.8 % | ≤ 4 % | 233.6 ms | 0 of 200 |
| 150 ms | 60 Hz | 200 | 0.000 | 0.000 | 62.9 % | 3.9 % | ≤ 2 % | 217.2 ms | 0 of 200 |
| 150 ms | 30 Hz | 200 | 0.000 | 0.000 | 61.7 % | 1.7 % | ≤ 4 % | 233.6 ms | 0 of 200 |
| 250 ms | 60 Hz | 200 | 0.000 | 0.000 | 62.6 % | 3.2 % | none | 217.0 ms | 0 of 200 |
| 250 ms | 30 Hz | 200 | 0.000 | 0.000 | 63.7 % | 8.8 % | none | 233.6 ms | 0 of 200 |
| 40 to 120 ms | 60 Hz | 200 | 0.435 | 0.000 | 62.9 % | 4.0 % | none | 249.6 ms | 0 of 200 |
| 40 to 120 ms | 30 Hz | 200 | 0.005 | 0.005 | 62.8 % | 5.2 % | none | 233.4 ms | 0 of 200 |
| 20 to 140 ms | 60 Hz | 200 | 0.150 | 0.015 | 62.4 % | 1.6 % | none | 250.6 ms | 0 of 200 |
| 20 to 140 ms | 30 Hz | 200 | 0.020 | 0.025 | 63.8 % | 10.1 % | none | 233.5 ms | 0 of 200 |

- The excess at the 50 ms threshold is gone: B1 reads 0 % of walks with an excess on all six even
  cells, where it read 43 and 49 % at 60 Hz on the local and 100 ms links.
- The compressed share is 0.8 to 3.9 % on the even links, where the count over the whole path
  gave 61.6 to 62.9 %. It is over B6's 2 % at 60 Hz on all three (3.6, 2.8 and 3.9 %) and within
  its 4 % at 30 Hz. The share is over two moves a walk; "Over the moves B draws" above counted a
  third, the walker's stand on the arrival tile until its next step, which is never compressed,
  so its 2.4, 1.9 and 2.6 % are two thirds of these.
- B's stand on the arrival tile exceeds A's own by 217 to 251 ms at the median, and by 50 ms or
  more in every walk: the door crossing drawn early ("A door crossing on a watcher's screen").

### A door crossing on a watcher's screen

- **The zone left.** A watcher in the walker's starting zone sees it vanish 1.1 to 1.6 tiles
  before the door in W2 and 1 to 2.7 tiles before it in O, about 220 ms before the walker's own
  screen swaps zones, on the local link at 60 Hz in the door kinds whose last steps are walked
  (`after3`, `after6`, `turn`, `ends`). Where the stall ends just before the door (`after2`,
  `stall25`) B draws the walker to within 17 ms of the swap.
- **The zone entered.** A watcher there sees it appear on the door's arrival tile early and stand
  until its next step (the door walk above).
- **Why.** The server moves the walker's row into the door's zone when it accepts the door step,
  about 150 ms before that step's slot. Every arm stops drawing a character whose zone is not the
  drawn zone (`client/src/render/renderResolver.ts`) and places it at once on a zone change
  (`client/src/render/remoteTimeline.ts`), while it draws the walk about a step behind.

Measured 2026-12-21 on the local link by `client/e2e/remote-door.spec.ts` (headless Chromium, the
dev build, a private host; not the rig). With the row placed or dropped on receipt, the walker's
last drawn frame was 1.15 and 1.18 tiles short of the warp tile (2 runs), and the watcher's
doorway stand exceeded the walker's own by 216.7 ms (3 runs: 266.7-283.3 ms against
50.0-66.6 ms). With the zone change on the timeline, the last drawn frame is on the warp tile
for a watcher that holds both zones and for one that holds only the zone left, and the doorway
stand exceeds the walker's own by -0.1 to 0.1 ms (3 runs: 66.6-66.7 ms against 66.6-66.7 ms).
The rig's door rows and door walk on every link are in "The confirmation night".

### A press from rest (y2.8)

Keydown to B's first pixel, from rest, 50 presses a cell. y2.8's bound: "a mean of at most 65 ms
on the local link, 270 ms at 100 ms, 370 ms at 150 ms, and 220 ms on the 40–120 ms and 20–140 ms
links with a p95 of at most 275 ms and 305 ms, each bound 20 ms higher at 30 Hz".

| Link | Rate | O: mean, p95 | W1: mean, p95 | W2: mean, p95 | y2.8 (W2) | Result |
|---|---|---|---|---|---|---|
| none | 60 Hz | 227.2, 357.0 ms | 42.7, 51.6 ms | 56.3, 63.0 ms | mean ≤ 65 ms | met |
| none | 30 Hz | 304.6, 401.9 ms | 71.7, 84.6 ms | 82.8, 94.2 ms | mean ≤ 85 ms | met |
| 100 ms | 60 Hz | 587.8, 696.5 ms | 245.7, 255.5 ms | 258.6, 264.8 ms | mean ≤ 270 ms | met |
| 100 ms | 30 Hz | 598.9, 687.4 ms | 268.9, 285.9 ms | 280.8, 293.2 ms | mean ≤ 290 ms | met |
| 150 ms | 60 Hz | 715.9, 822.7 ms | 345.2, 354.6 ms | 359.1, 368.2 ms | mean ≤ 370 ms | met |
| 150 ms | 30 Hz | 715.8, 819.6 ms | 369.1, 385.8 ms | 382.5, 394.1 ms | mean ≤ 390 ms | met |
| 250 ms | 60 Hz | 648.7, 753.1 ms | 545.4, 554.7 ms | 556.6, 563.8 ms | recorded | — |
| 250 ms | 30 Hz | 669.8, 761.5 ms | 568.0, 585.5 ms | 584.7, 598.5 ms | recorded | — |
| 40 to 120 ms | 60 Hz | 512.2, 601.0 ms | 225.4, 262.4 ms | 237.6, 275.2 ms | mean ≤ 220 ms, p95 ≤ 275 ms | **missed** |
| 40 to 120 ms | 30 Hz | 552.2, 662.0 ms | 233.3, 280.0 ms | 244.2, 280.0 ms | mean ≤ 240 ms, p95 ≤ 295 ms | **missed** |
| 20 to 140 ms | 60 Hz | 559.6, 664.1 ms | 248.8, 296.2 ms | 260.8, 311.7 ms | mean ≤ 220 ms, p95 ≤ 305 ms | **missed** |
| 20 to 140 ms | 30 Hz | 555.1, 673.9 ms | 257.0, 311.1 ms | 265.2, 321.0 ms | mean ≤ 240 ms, p95 ≤ 325 ms | **missed** |

- W2 is within the bound on the even links and over it on both uneven links at both rates. On the mean
  it is over by 17.6 and 4.2 ms at 60 Hz and 30 Hz on 40 to 120 ms, and by 40.8 and 25.2 ms on
  20 to 140 ms; on the p95 by 0.2 ms on 40 to 120 ms and 6.7 ms on 20 to 140 ms at 60 Hz, and
  within it at 30 Hz. W1 is over on the mean in three of those cells (all but 40 to 120 ms at
  30 Hz). These four cells are the baseline `wr261204-z`'s z.4 is held to.
- O's mean first pixel is 171 to 357 ms later than W2's on every link but 250 ms each way, and
  85 to 92 ms later there.

The press's other measures. The model's figure, where the movement design has one, is in
parentheses beside W2's.

| Link | Rate | Walks | Excess stand-stills a walk: O / W1 / W2 (model; — not modelled) | Walks with an excess: O / W1 / W2 | Recoils of 3 px or more per 100 events: O / W1 / W2 (model; — not modelled) | Compressed share: O / W1 / W2 | Drawn past the stop: O / W1 / W2 | Ending off the walker's tile: O / W1 / W2 |
|---|---|---|---|---|---|---|---|---|
| none | 60 Hz | 50 | 0.020 / 0.000 / 0.000 (—) | 2 % / 0 % / 0 % | 0.0 / 0.0 / 0.0 (0.0) | 1.0 % / 5.0 % / 4.0 % | 0 % / 0 % / 0 % | 0 % / 0 % / 0 % |
| none | 30 Hz | 50 | 0.000 / 0.000 / 0.000 (—) | 0 % / 0 % / 0 % | 0.0 / 0.0 / 0.0 (0.0) | 8.0 % / 1.0 % / 1.0 % | 0 % / 0 % / 0 % | 0 % / 0 % / 0 % |
| 100 ms | 60 Hz | 50 | 0.000 / 0.000 / 0.000 (—) | 0 % / 0 % / 0 % | 0.0 / 0.0 / 0.0 (0.0) | 0.0 % / 5.0 % / 5.0 % | 0 % / 0 % / 0 % | 0 % / 0 % / 0 % |
| 100 ms | 30 Hz | 50 | 0.000 / 0.000 / 0.000 (—) | 0 % / 0 % / 0 % | 0.0 / 0.0 / 0.0 (0.0) | 1.0 % / 1.0 % / 1.0 % | 0 % / 0 % / 0 % | 0 % / 0 % / 0 % |
| 150 ms | 60 Hz | 50 | 0.000 / 0.000 / 0.000 (—) | 0 % / 0 % / 0 % | 0.0 / 0.0 / 0.0 (0.0) | 0.0 % / 1.0 % / 5.0 % | 0 % / 0 % / 0 % | 0 % / 0 % / 0 % |
| 150 ms | 30 Hz | 50 | 0.000 / 0.000 / 0.000 (—) | 0 % / 0 % / 0 % | 0.0 / 0.0 / 0.0 (0.0) | 1.0 % / 1.0 % / 1.0 % | 0 % / 0 % / 0 % | 0 % / 0 % / 0 % |
| 250 ms | 60 Hz | 50 | 0.000 / 0.000 / 0.000 (—) | 0 % / 0 % / 0 % | 32.0 / 96.0 / 48.0 (38.0) | 0.0 % / 4.0 % / 6.0 % | 32 % / 100 % / 100 % | 0 % / 0 % / 0 % |
| 250 ms | 30 Hz | 50 | 0.000 / 0.000 / 0.000 (—) | 0 % / 0 % / 0 % | 34.0 / 66.0 / 50.0 (38.0) | 2.0 % / 0.0 % / 0.0 % | 34 % / 86 % / 78 % | 0 % / 0 % / 0 % |
| 40 to 120 ms | 60 Hz | 50 | 0.060 / 0.040 / 0.000 (—) | 6 % / 4 % / 0 % | 0.0 / 0.0 / 0.0 (2.0) | 7.0 % / 1.0 % / 6.0 % | 0 % / 0 % / 0 % | 0 % / 0 % / 0 % |
| 40 to 120 ms | 30 Hz | 50 | 0.120 / 0.100 / 0.020 (—) | 12 % / 10 % / 2 % | 0.0 / 0.0 / 0.0 (2.0) | 10.0 % / 7.0 % / 6.0 % | 0 % / 0 % / 0 % | 0 % / 0 % / 0 % |
| 20 to 140 ms | 60 Hz | 50 | 0.260 / 0.080 / 0.020 (—) | 26 % / 8 % / 2 % | 0.0 / 0.0 / 0.0 (—) | 21.0 % / 0.0 % / 0.0 % | 0 % / 0 % / 0 % | 0 % / 0 % / 0 % |
| 20 to 140 ms | 30 Hz | 50 | 0.220 / 0.280 / 0.020 (—) | 22 % / 28 % / 2 % | 0.0 / 0.0 / 0.0 (—) | 20.0 % / 10.0 % / 13.0 % | 0 % / 0 % / 0 % | 0 % / 0 % / 0 % |

- With 250 ms each way W2 draws 100 % of presses past the stop at 60 Hz and 78 % at 30 Hz, and
  48 and 50 recoils per 100 stops: the walker has stopped before B learns of it. O draws 32 and
  34 % past it, each of those walks recoiling, within its half-tile limit.
- W2's compressed share at 60 Hz on the even links, 4 to 5 %, is the B6 miss. In each such press
  the second tile is drawn in 10 frames: the press's first step is implied, confirmed late and
  then drawn at 0.9 of a step.

### The walk with a turn (y2.9, y2.10, y2.12)

y2.9: "at most 3 walks in 100 with an excess stand-still" on the even links, "at most 0.2 per walk
on the 40–120 ms link, at most 0.5 on the 20–140 ms link". y2.10: "0 of 3 px or more on the even
links; at most 4 on the 40–120 ms link and 5 on the 20–140 ms link at 3 px or more; at most 1 and
2 at a quarter tile or more". y2.12: "at most 45% of moves compressed on the 40–120 ms and
20–140 ms links, and on the even links at most 2 % at 60 Hz and 4 % at 30 Hz".

| Link | Rate | Walks | Excess stand-stills a walk: O / W1 / W2 (model; — not modelled) | Walks with an excess: O / W1 / W2 | Recoils of 3 px or more per 100 events: O / W1 / W2 (model; — not modelled) | Compressed share: O / W1 / W2 | Drawn past the stop: O / W1 / W2 | Ending off the walker's tile: O / W1 / W2 |
|---|---|---|---|---|---|---|---|---|
| none | 60 Hz | 200 | 0.100 / 0.000 / 0.000 (0.00) | 4 % / 0 % / 0 % | 0.0 / 0.0 / 0.0 (—) | 0.8 % / 1.2 % / 1.2 % | 0 % / 0 % / 0 % | 0 % / 0 % / 0 % |
| none | 30 Hz | 200 | 0.155 / 0.000 / 0.000 (0.00) | 6 % / 0 % / 0 % | 0.0 / 0.0 / 0.0 (—) | 1.2 % / 1.1 % / 1.7 % | 0 % / 0 % / 0 % | 0 % / 0 % / 0 % |
| 100 ms | 60 Hz | 200 | 0.105 / 0.000 / 0.000 (0.00) | 5 % / 0 % / 0 % | 0.0 / 0.0 / 0.0 (—) | 0.9 % / 1.2 % / 1.0 % | 0 % / 0 % / 0 % | 0 % / 0 % / 0 % |
| 100 ms | 30 Hz | 200 | 0.120 / 0.000 / 0.000 (0.00) | 5 % / 0 % / 0 % | 0.3 / 0.0 / 0.0 (—) | 0.8 % / 1.6 % / 1.6 % | 0 % / 0 % / 0 % | 0 % / 0 % / 0 % |
| 150 ms | 60 Hz | 200 | 0.120 / 0.000 / 0.000 (0.00) | 6 % / 0 % / 0 % | 0.0 / 0.0 / 0.0 (—) | 0.7 % / 1.2 % / 1.2 % | 0 % / 0 % / 0 % | 0 % / 0 % / 0 % |
| 150 ms | 30 Hz | 200 | 0.050 / 0.000 / 0.000 (0.00) | 2 % / 0 % / 0 % | 0.0 / 0.0 / 0.0 (—) | 0.7 % / 0.5 % / 0.8 % | 0 % / 0 % / 0 % | 0 % / 0 % / 0 % |
| 250 ms | 60 Hz | 200 | 0.000 / 0.000 / 0.000 (—) | 0 % / 0 % / 0 % | 7.5 / 10.0 / 9.0 (—) | 0.6 % / 0.4 % / 0.4 % | 0 % / 29 % / 28 % | 0 % / 0 % / 0 % |
| 250 ms | 30 Hz | 200 | 0.000 / 0.000 / 0.000 (—) | 0 % / 0 % / 0 % | 2.5 / 7.8 / 6.0 (—) | 0.6 % / 13.5 % / 13.0 % | 0 % / 17 % / 12 % | 0 % / 0 % / 0 % |
| 40 to 120 ms | 60 Hz | 200 | 1.130 / 0.200 / 0.000 (0.12) | 44 % / 20 % / 0 % | 0.5 / 0.0 / 0.0 (—) | 9.9 % / 3.0 % / 3.2 % | 0 % / 1 % / 0 % | 0 % / 0 % / 0 % |
| 40 to 120 ms | 30 Hz | 200 | 1.175 / 0.295 / 0.050 (0.12) | 47 % / 28 % / 5 % | 0.3 / 0.0 / 0.0 (—) | 9.4 % / 9.0 % / 9.2 % | 0 % / 0 % / 1 % | 0 % / 0 % / 0 % |
| 20 to 140 ms | 60 Hz | 200 | 1.405 / 0.405 / 0.115 (0.27) | 50 % / 40 % / 12 % | 0.3 / 0.0 / 0.0 (—) | 14.4 % / 2.6 % / 3.5 % | 0 % / 0 % / 0 % | 0 % / 0 % / 0 % |
| 20 to 140 ms | 30 Hz | 200 | 1.200 / 0.480 / 0.160 (0.27) | 50 % / 45 % / 16 % | 0.5 / 0.0 / 0.0 (—) | 13.5 % / 10.4 % / 10.0 % | 1 % / 0 % / 0 % | 0 % / 0 % / 0 % |

- W2 is within the stand-still, recoil and compressed-move bounds (y2.9, y2.10, y2.12) in every
  cell with a bound. On 20 to 140 ms its 0.115 and 0.160
  excess stand-stills a walk are under 0.5; on 40 to 120 ms 0.000 and 0.050 are under 0.2.
- A's own screen stands once a walk, on the corner, in every arm: 1.00 a walk on both uneven
  links. x2.10 bounds it at "no more own stand-stills of 50 ms per walk than `wr261204-x`
  recorded". `wr261204-x`'s own run ("Applied at accept") did not run the uneven links; read
  instead from the run of "The cadence sender" ("What a watcher is shown stands still more often"),
  its base `d2573ed1` recorded 5.13 to 7.60 a walk there and its pair 1.00. Within the bound by
  either.

Recoils of a quarter tile (8 px) or more, and the longest backward run at the stop (y2.10: "at
most 1 and 2 at a quarter tile or more; and none over half a tile outside the 2.5 s stall and
lost-release rows"). y2.10 names no 250 ms bound; read with y2.14 ("Recorded, not gated" in the
first night's table), 250 ms each way is recorded only; W2's longest run there is 18.7 px, at the
stop of a walk with a turn:

| Row | Link | Rate | Recoils of 8 px or more per 100 events: O / W1 / W2 | Longest backward run at the stop: O / W1 / W2 |
|---|---|---|---|---|
| press | none | 60 Hz | 0.0 / 0.0 / 0.0 | 0.0 px / 0.0 px / 0.0 px |
| press | none | 30 Hz | 0.0 / 0.0 / 0.0 | 0.0 px / 0.0 px / 0.0 px |
| press | 100 ms | 60 Hz | 0.0 / 0.0 / 0.0 | 0.0 px / 0.0 px / 0.0 px |
| press | 100 ms | 30 Hz | 0.0 / 0.0 / 0.0 | 0.0 px / 0.0 px / 0.0 px |
| press | 150 ms | 60 Hz | 0.0 / 0.0 / 0.0 | 0.0 px / 0.0 px / 0.0 px |
| press | 150 ms | 30 Hz | 0.0 / 0.0 / 0.0 | 0.0 px / 0.0 px / 0.0 px |
| press | 250 ms | 60 Hz | 32.0 / 0.0 / 0.0 | 16.0 px / 7.7 px / 6.1 px |
| press | 250 ms | 30 Hz | 34.0 / 8.0 / 4.0 | 16.0 px / 8.6 px / 8.5 px |
| press | 40 to 120 ms | 60 Hz | 0.0 / 0.0 / 0.0 | 0.0 px / 0.0 px / 0.0 px |
| press | 40 to 120 ms | 30 Hz | 0.0 / 0.0 / 0.0 | 0.0 px / 0.0 px / 0.0 px |
| press | 20 to 140 ms | 60 Hz | 0.0 / 0.0 / 0.0 | 0.0 px / 0.0 px / 0.0 px |
| press | 20 to 140 ms | 30 Hz | 0.0 / 0.0 / 0.0 | 0.0 px / 0.0 px / 0.0 px |
| turn | none | 60 Hz | 0.0 / 0.0 / 0.0 | 0.0 px / 0.0 px / 0.0 px |
| turn | none | 30 Hz | 0.0 / 0.0 / 0.0 | 0.0 px / 0.0 px / 0.0 px |
| turn | 100 ms | 60 Hz | 0.0 / 0.0 / 0.0 | 0.0 px / 0.0 px / 0.0 px |
| turn | 100 ms | 30 Hz | 0.0 / 0.0 / 0.0 | 0.0 px / 0.0 px / 0.0 px |
| turn | 150 ms | 60 Hz | 0.0 / 0.0 / 0.0 | 0.0 px / 0.0 px / 0.0 px |
| turn | 150 ms | 30 Hz | 0.0 / 0.0 / 0.0 | 0.0 px / 0.0 px / 0.0 px |
| turn | 250 ms | 60 Hz | 0.0 / 7.8 / 6.3 | 0.0 px / 21.4 px / 18.7 px |
| turn | 250 ms | 30 Hz | 0.0 / 3.5 / 3.0 | 0.0 px / 19.2 px / 13.9 px |
| turn | 40 to 120 ms | 60 Hz | 0.0 / 0.0 / 0.0 | 0.0 px / 2.0 px / 0.0 px |
| turn | 40 to 120 ms | 30 Hz | 0.0 / 0.0 / 0.0 | 0.0 px / 0.0 px / 0.2 px |
| turn | 20 to 140 ms | 60 Hz | 0.0 / 0.0 / 0.0 | 0.0 px / 0.0 px / 0.0 px |
| turn | 20 to 140 ms | 30 Hz | 0.0 / 0.0 / 0.0 | 6.7 px / 0.0 px / 0.0 px |

### The tap walk, the tap-turn and the switch

The tap walk runs on the even links and the switch (a delay switched on after the join) on 100 ms,
150 ms and the uneven links. Their bounds are the walk with a turn's: on the even links at most
3 walks in 100 with an excess stand-still (y2.9; B1), no recoil of 3 px or more (y2.10) and at
most 2 % compressed at 60 Hz and 4 % at 30 Hz (y2.12; B6); on the uneven links at most 0.2 and
0.5 excess stand-stills a walk, 4 and 5 recoils of 3 px or more per 100, and 45 % compressed. The
criteria's words are quoted under "The walk with a turn" below.

| Link | Rate | Walks | Excess stand-stills a walk: O / W1 / W2 (model; — not modelled) | Walks with an excess: O / W1 / W2 | Recoils of 3 px or more per 100 events: O / W1 / W2 (model; — not modelled) | Compressed share: O / W1 / W2 | Drawn past the stop: O / W1 / W2 | Ending off the walker's tile: O / W1 / W2 |
|---|---|---|---|---|---|---|---|---|
| none | 60 Hz | 200 | 0.000 / 0.000 / 0.000 (—) | 0 % / 0 % / 0 % | 0.0 / 0.0 / 0.0 (—) | 0.0 % / 0.0 % / 0.0 % | 0 % / 0 % / 0 % | 0 % / 0 % / 0 % |
| none | 30 Hz | 200 | 0.000 / 0.000 / 0.000 (—) | 0 % / 0 % / 0 % | 0.0 / 0.0 / 0.0 (—) | 0.0 % / 0.0 % / 0.0 % | 0 % / 0 % / 0 % | 0 % / 0 % / 0 % |
| 100 ms | 60 Hz | 200 | 0.000 / 0.000 / 0.000 (—) | 0 % / 0 % / 0 % | 0.0 / 0.0 / 0.0 (—) | 0.0 % / 0.0 % / 0.0 % | 0 % / 0 % / 0 % | 0 % / 0 % / 0 % |
| 100 ms | 30 Hz | 200 | 0.000 / 0.000 / 0.000 (—) | 0 % / 0 % / 0 % | 0.0 / 0.0 / 0.0 (—) | 0.0 % / 0.0 % / 0.0 % | 0 % / 0 % / 0 % | 0 % / 0 % / 0 % |
| 150 ms | 60 Hz | 200 | 0.000 / 0.000 / 0.000 (—) | 0 % / 0 % / 0 % | 0.0 / 0.0 / 0.0 (—) | 0.0 % / 0.0 % / 0.0 % | 0 % / 0 % / 0 % | 0 % / 0 % / 0 % |
| 150 ms | 30 Hz | 200 | 0.000 / 0.000 / 0.000 (—) | 0 % / 0 % / 0 % | 0.0 / 0.0 / 0.0 (—) | 0.0 % / 0.0 % / 0.0 % | 0 % / 0 % / 0 % | 0 % / 0 % / 0 % |

| Link | Rate | Walks | Excess stand-stills a walk: O / W1 / W2 (model; — not modelled) | Walks with an excess: O / W1 / W2 | Recoils of 3 px or more per 100 events: O / W1 / W2 (model; — not modelled) | Compressed share: O / W1 / W2 | Drawn past the stop: O / W1 / W2 | Ending off the walker's tile: O / W1 / W2 |
|---|---|---|---|---|---|---|---|---|
| 100 ms | 60 Hz | 20 | 0.000 / 0.000 / 0.000 (0.00) | 0 % / 0 % / 0 % | 0.0 / 0.0 / 0.0 (—) | 0.0 % / 1.2 % / 1.2 % | 0 % / 0 % / 0 % | 0 % / 0 % / 0 % |
| 100 ms | 30 Hz | 20 | 0.150 / 0.000 / 0.000 (0.00) | 5 % / 0 % / 0 % | 0.0 / 0.0 / 0.0 (—) | 2.8 % / 0.0 % / 0.9 % | 0 % / 0 % / 0 % | 0 % / 0 % / 0 % |
| 150 ms | 60 Hz | 20 | 0.050 / 0.000 / 0.000 (0.00) | 5 % / 0 % / 0 % | 0.0 / 0.0 / 0.0 (—) | 0.6 % / 1.6 % / 1.3 % | 0 % / 0 % / 0 % | 0 % / 0 % / 0 % |
| 150 ms | 30 Hz | 20 | 0.000 / 0.000 / 0.000 (0.00) | 0 % / 0 % / 0 % | 0.0 / 0.0 / 0.0 (—) | 0.0 % / 0.9 % / 1.9 % | 0 % / 0 % / 0 % | 0 % / 0 % / 0 % |
| 40 to 120 ms | 60 Hz | 20 | 0.800 / 0.150 / 0.000 (0.12) | 35 % / 15 % / 0 % | 0.0 / 0.0 / 0.0 (—) | 7.8 % / 3.4 % / 2.5 % | 0 % / 0 % / 0 % | 0 % / 0 % / 0 % |
| 40 to 120 ms | 30 Hz | 20 | 1.100 / 0.350 / 0.050 (0.12) | 40 % / 35 % / 5 % | 0.0 / 0.0 / 0.0 (—) | 7.7 % / 7.6 % / 10.5 % | 0 % / 0 % / 0 % | 0 % / 0 % / 0 % |
| 20 to 140 ms | 60 Hz | 20 | 0.850 / 0.500 / 0.100 (0.27) | 35 % / 50 % / 10 % | 2.5 / 0.0 / 0.0 (—) | 8.4 % / 4.0 % / 1.9 % | 5 % / 0 % / 0 % | 0 % / 0 % / 0 % |
| 20 to 140 ms | 30 Hz | 20 | 1.050 / 0.550 / 0.000 (0.27) | 45 % / 55 % / 0 % | 0.0 / 0.0 / 0.0 (—) | 14.2 % / 11.4 % / 10.1 % | 0 % / 0 % / 0 % | 0 % / 0 % / 0 % |

- W2 is within every one of those bounds in both rows.

The tap-turn followed at once by a tap (x2.3: "start the step on the own screen at most `TURN_MS`
plus one frame after the turn began (167 ms at 60 Hz, 184 ms at 30 Hz"). The figure is the
longest pair of the cell. "After the turn began" is read as the tap-turn's keydown, which the
rig fires at a random phase of the walker's frame, so the figure can include up to a frame before
the frame that draws the turn. x2.3 asks for "50 pairs a cell on the local, 100 ms and 150 ms
links"; three 60 Hz cells have fewer (39, 45, 41):

| Link | Rate | Pairs (W2) | Keydown to A's first pixel off the start tile: O / W1 / W2, most | x2.3 | Result (W2) |
|---|---|---|---|---|---|
| none | 60 Hz | 39 | 181.4 ms / 181.1 ms / 180.6 ms | ≤ 167 ms | **missed** |
| none | 30 Hz | 50 | 215.2 ms / 215.1 ms / 215.1 ms | ≤ 184 ms | **missed** |
| 100 ms | 60 Hz | 45 | 180.3 ms / 180.6 ms / 180.2 ms | ≤ 167 ms | **missed** |
| 100 ms | 30 Hz | 50 | 221.0 ms / 220.8 ms / 220.8 ms | ≤ 184 ms | **missed** |
| 150 ms | 60 Hz | 41 | 180.1 ms / 181.1 ms / 181.5 ms | ≤ 167 ms | **missed** |
| 150 ms | 30 Hz | 50 | 224.9 ms / 225.1 ms / 225.1 ms | ≤ 184 ms | **missed** |

- Every arm is over x2.3's bound in every cell, by 13 to 15 ms at 60 Hz and 31 to 41 ms at 30 Hz, and the
  three arms agree within 1.4 ms. x2.3 is the walker's own screen, which the watcher does not
  draw; the figure is recorded as the baseline z.4 is held to.

| Link | Rate | Walks | Excess stand-stills a walk: O / W1 / W2 (model; — not modelled) | Walks with an excess: O / W1 / W2 | Recoils of 3 px or more per 100 events: O / W1 / W2 (model; — not modelled) | Compressed share: O / W1 / W2 | Drawn past the stop: O / W1 / W2 | Ending off the walker's tile: O / W1 / W2 |
|---|---|---|---|---|---|---|---|---|
| none | 60 Hz | 39 | — / — / — (—) | — / — / — | 0.0 / 0.0 / 0.0 (—) | — / — / — | 0 % / 0 % / 0 % | 0 % / 0 % / 0 % |
| none | 30 Hz | 50 | — / — / — (—) | — / — / — | 0.0 / 0.0 / 0.0 (—) | — / — / — | 0 % / 0 % / 0 % | 0 % / 0 % / 0 % |
| 100 ms | 60 Hz | 45 | — / — / — (—) | — / — / — | 0.0 / 0.0 / 0.0 (—) | — / — / — | 0 % / 0 % / 0 % | 0 % / 0 % / 0 % |
| 100 ms | 30 Hz | 50 | — / — / — (—) | — / — / — | 0.0 / 0.0 / 0.0 (—) | — / — / — | 0 % / 0 % / 0 % | 0 % / 0 % / 0 % |
| 150 ms | 60 Hz | 41 | — / — / — (—) | — / — / — | 0.0 / 0.0 / 0.0 (—) | — / — / — | 0 % / 0 % / 0 % | 0 % / 0 % / 0 % |
| 150 ms | 30 Hz | 50 | — / — / — (—) | — / — / — | 0.0 / 0.0 / 0.0 (—) | — / — / — | 0 % / 0 % / 0 % | 0 % / 0 % / 0 % |

### The stall rows (y2.11)

y2.11: "withdraw nothing in the 1 s stall with the key held (0 of 100 walks); in the 2.5 s stall
withdraw at most one tile, the withdrawal beginning no later than 2.3 s after the walker's last
accepted input; and after a lost release withdraw at most one tile, the withdrawal beginning no
later than 2.3 s after that input". The 1 s stall rows' bound on excess stand-stills (y2.9): "at
most 0.3 beyond the stall itself".

| Stall row | Rate | Walks | Walks withdrawing 3 px or more: O / W1 / W2 | Longest withdrawal: O / W1 / W2 | Latest withdrawal start (W2) | Excess stand-stills a walk: O / W1 / W2 |
|---|---|---|---|---|---|---|
| stall:held1 | 60 Hz | 100 | 99 / 0 / 0 | 16.0 px / 0.0 px / 0.0 px | — | 1.91 / 0.00 / 0.00 |
| stall:held1 | 30 Hz | 100 | 100 / 0 / 0 | 16.0 px / 0.0 px / 0.0 px | — | 1.88 / 0.02 / 0.00 |
| stall:rel1 | 60 Hz | 100 | 100 / 0 / 0 | 16.0 px / 0.0 px / 0.0 px | — | 1.74 / 0.94 / 0.93 |
| stall:rel1 | 30 Hz | 100 | 100 / 0 / 0 | 16.0 px / 0.0 px / 0.0 px | — | 1.87 / 0.96 / 0.95 |
| stall:turn1 | 60 Hz | 100 | 97 / 0 / 0 | 16.0 px / 0.0 px / 0.0 px | — | 2.00 / 1.00 / 1.00 |
| stall:turn1 | 30 Hz | 100 | 99 / 0 / 0 | 16.0 px / 0.0 px / 0.0 px | — | 2.00 / 1.00 / 1.00 |
| stall:held25 | 60 Hz | 100 | 99 / 100 / 100 | 16.0 px / 32.0 px / 32.0 px | 2176.7 ms | 1.95 / 1.00 / 1.00 |
| stall:held25 | 30 Hz | 100 | 99 / 100 / 100 | 16.0 px / 32.0 px / 32.0 px | 2175.5 ms | 1.92 / 1.00 / 1.00 |
| stall:lostrel | 60 Hz | 100 | 98 / 100 / 100 | 16.0 px / 32.0 px / 32.0 px | 2182.7 ms | 0.34 / 0.00 / 0.00 |
| stall:lostrel | 30 Hz | 100 | 98 / 100 / 100 | 16.0 px / 32.0 px / 32.0 px | 2199.6 ms | 0.64 / 0.00 / 0.00 |

- W2 meets y2.11: nothing withdrawn in the 1 s stalls, one tile in every 2.5 s stall and lost
  release, beginning 2,199.6 ms after the walker's last accepted input at the latest.
- O walks back half a tile in 97 to 100 % of stall walks, the 1 s stall with the key held among
  them.
- The 1 s stall with the release inside it and the one before the turn count one excess stand a
  walk in W1 and W2: B's stand for the stall itself, which A's own screen does not have (the
  first night recorded the same).

### The door and encounter rows (x2.9, x2.10, x2.12, l.8, m.4, m.6)

x2.9: "keep the door's effect lead between −60 and 150 ms, refuse 0 inputs `"effect pending"` in
the honest rows, and defer at most 2% of door steps other than the second step sent before the
stall". x2.10: "WHEN a door step follows a 1 s stall, THE SYSTEM SHALL pause the own avatar before
it for at most 300 ms". x2.12: "the fraction of the slide drawn before the swap recorded, at least
0.9 in every walk". l.8: "start the battle between 60 ms after and 150 ms before the firing step's
slot start, AND in the hostile burst no more than 150 ms before it". m.4: "a recoil of 3 px or
more in 0 of 100 encounter stops per link". m.6: "refuse 0 inputs `"effect pending"` in the honest
rows, defer at most 2% of firing steps other than the second step sent before the stall, and pause
the own avatar before the firing step for at most 300 ms". Figures are over the 12 cells of each
kind; a lead is the effect step's slot start less the time the door or battle acted. An accepted
step takes its warp and counts its encounter cost at once when its slot starts within the effect
lead (150 ms), and otherwise by the first tick or input that close to it
(`server-module/src/movement.rs`).

| Row | Walks, all cells (W2) | Effect acted: O / W1 / W2 | Lead outside −60 to 150 ms: O / W1 / W2 | Lead, W2: least to most | Deferred effect steps: O / W1 / W2 | "effect pending" refusals: O / W1 / W2 | A's own pause before the effect step, W2: p95, most | Recoils of 3 px or more at B's stop, W2 | Slide before the swap, W2: least |
|---|---|---|---|---|---|---|---|---|---|
| door-walk | 2400 | 2400 / 2400 / 2400 | 0 / 0 / 0 | -50 to 68 ms | 0 / 0 / 0 | 0 / 0 / 0 | 83, 167 ms | 65 of 2400 stops | 1.00 |
| door:after1 | 96 | 96 / 96 / 96 | 0 / 0 / 0 | 0 to 0 ms | 0 / 0 / 0 | 0 / 0 / 0 | 67, 100 ms | 0 of 96 stops | 1.00 |
| door:after2 | 96 | 96 / 96 / 96 | 0 / 0 / 0 | -49 to 149 ms | 94 / 93 / 94 | 0 / 0 / 0 | 166, 167 ms | 0 of 96 stops | 1.00 |
| door:after3 | 96 | 96 / 96 / 96 | 0 / 0 / 0 | -50 to 137 ms | 21 / 12 / 16 | 0 / 0 / 0 | 966, 1033 ms | 0 of 96 stops | 1.00 |
| door:after6 | 96 | 96 / 96 / 96 | 0 / 0 / 0 | -50 to 92 ms | 0 / 0 / 0 | 0 / 0 / 0 | 333, 334 ms | 0 of 96 stops | 1.00 |
| door:burst | 96 | 96 / 96 / 96 | 0 / 0 / 0 | -46 to 142 ms | 0 / 0 / 0 | 314 / 314 / 314 | — | — | — |
| door:ends | 96 | 96 / 96 / 96 | 0 / 0 / 0 | -50 to 21 ms | 0 / 0 / 0 | 0 / 0 / 0 | 67, 100 ms | 0 of 96 stops | 1.00 |
| door:stall25 | 96 | 96 / 96 / 96 | 0 / 0 / 0 | 0 to 0 ms | 0 / 0 / 0 | 0 / 0 / 0 | 100, 133 ms | 96 of 96 stops | 1.00 |
| door:turn | 96 | 96 / 96 / 96 | 0 / 0 / 0 | -50 to 95 ms | 0 / 0 / 0 | 0 / 0 / 0 | 383, 433 ms | 0 of 96 stops | 1.00 |
| encounter:after1 | 96 | 96 / 96 / 96 | 0 / 0 / 0 | 0 to 0 ms | 0 / 0 / 0 | 0 / 0 / 0 | 66, 83 ms | 0 of 96 stops | — |
| encounter:after2 | 96 | 96 / 96 / 96 | 0 / 0 / 0 | -49 to 150 ms | 92 / 92 / 92 | 0 / 0 / 0 | 166, 167 ms | 0 of 96 stops | — |
| encounter:after3 | 96 | 96 / 96 / 96 | 0 / 0 / 0 | -50 to 146 ms | 18 / 18 / 22 | 0 / 0 / 0 | 967, 1100 ms | 0 of 96 stops | — |
| encounter:after6 | 96 | 96 / 96 / 96 | 0 / 0 / 0 | -50 to 93 ms | 0 / 0 / 0 | 0 / 0 / 0 | 333, 334 ms | 0 of 96 stops | — |
| encounter:burst | 96 | 96 / 96 / 96 | 0 / 0 / 0 | -47 to 149 ms | 0 / 0 / 0 | 306 / 306 / 306 | — | — | — |
| encounter:stall25 | 96 | 96 / 96 / 96 | 0 / 0 / 0 | 0 to 0 ms | 0 / 0 / 0 | 0 / 0 / 0 | 66, 100 ms | 96 of 96 stops | — |
| encounter:turn | 96 | 96 / 96 / 96 | 0 / 0 / 0 | 0 to 135 ms | 3 / 2 / 4 | 0 / 0 / 0 | 1134, 1234 ms | 0 of 96 stops | — |

- **The lead.** Within −60 to 150 ms in every walk of every arm, the bursts included: the door's
  and the battle's lead bounds (x2.9, l.8) are met.
- **Refusals.** None in the honest rows. The bursts' refusals are the hostile walker's sends at
  the limits, which the criteria do not bound.
- **Deferred steps.** Read: the `after2` kinds are "the second step sent before the stall" and
  are excepted, and the bursts are not honest rows. Over the other door kinds of `wr261204-v.6`
  (576 door steps an arm, all links pooled), O deferred 21 (3.6 %), W1 12 (2.1 %) and W2 16
  (2.8 %), 16 of W2's on `after3`: over the door's 2 % (x2.9) in every arm. With the door walk's
  2,400 steps pooled in, W2's share is 0.5 %. Over the encounter kinds (480 firing steps), O
  deferred 21 (4.4 %), W1 20 (4.2 %) and W2 26 (5.4 %), 22 of W2's on `after3`: over the firing
  steps' 2 % (m.6) in every arm. The server defers the step, and the arms share its rule.
- **The own pause.** x2.10 bounds the pause before a door step that "follows a 1 s stall", read
  as `after1`: at most 100 ms, within 300 ms. m.6 bounds the pause before every firing step: W2's
  is over 300 ms on `encounter:after3` (1,100 ms), `after6` (334 ms) and `turn` (1,234 ms), where
  the own screen waits out the stall on the tile before the firing step. The own screen is the
  same in every arm.
- **The slide before the swap.** At least 0.998 in every honest door walk (the bursts have no
  own slide): within x2.12's 0.9.
- **Recoils at B's encounter stop (m.4).** m.4 asks for 100 encounter stops a link; each link has
  96 (six honest kinds, 8 walks a kind at each rate), a shortfall of 4. W2 recoils at none of them
  but the 2.5 s stall's 16 a link, all of which withdraw one tile (W1 the same; O 84 of its 96
  over all links). m.4 has no exception for the stall; y2.11 allows the withdrawal there. Read
  literally, m.4 is over on that kind in every arm; with y2.11's allowance, within it.
- The door walk's 65 recoiling stops are all with 250 ms each way (its table below).

### The crowd (y2.16)

y2.16: "draw the undelayed walkers on the local watcher with at most 3 walks in 100 with an excess
stand-still (ruling M10, which replaced none) and no recoil of 3 px or more". One record a walk
for each undelayed walker.

| Link | Rate | Records (one a walker a walk) | Excess stand-stills a walk: O / W1 / W2 (model; — not modelled) | Walks with an excess: O / W1 / W2 | Recoils of 3 px or more per 100 events: O / W1 / W2 (model; — not modelled) | Compressed share: O / W1 / W2 | Drawn past the stop: O / W1 / W2 | Ending off the walker's tile: O / W1 / W2 |
|---|---|---|---|---|---|---|---|---|
| none | 60 Hz | 280 | 0.000 / 0.000 / 0.000 (—) | 0 % / 0 % / 0 % | 0.0 / 0.0 / 0.0 (—) | 0.0 % / 9.6 % / 10.4 % | 0 % / 0 % / 0 % | 0 % / 0 % / 0 % |
| none | 30 Hz | 280 | 0.000 / 0.000 / 0.000 (—) | 0 % / 0 % / 0 % | 0.0 / 0.0 / 0.0 (—) | 0.0 % / 0.0 % / 0.0 % | 0 % / 0 % / 0 % | 0 % / 0 % / 0 % |

| Link | Rate | Records (one a walker a walk) | Excess stand-stills a walk: O / W1 / W2 (model; — not modelled) | Walks with an excess: O / W1 / W2 | Recoils of 3 px or more per 100 events: O / W1 / W2 (model; — not modelled) | Compressed share: O / W1 / W2 | Drawn past the stop: O / W1 / W2 | Ending off the walker's tile: O / W1 / W2 |
|---|---|---|---|---|---|---|---|---|
| none | 60 Hz | 240 | 0.000 / 0.000 / 0.000 (—) | 0 % / 0 % / 0 % | 0.0 / 0.0 / 0.0 (—) | 1.3 % / 7.1 % / 5.0 % | 0 % / 0 % / 0 % | 0 % / 0 % / 0 % |
| none | 30 Hz | 240 | 0.000 / 0.000 / 0.000 (—) | 0 % / 0 % / 0 % | 0.0 / 0.0 / 0.0 (—) | 0.4 % / 0.0 % / 0.0 % | 0 % / 0 % / 0 % | 0 % / 0 % / 0 % |

- No excess stand-still and no recoil in any arm: within y2.16 (B7, B8).
- The crowd's compressed share at 60 Hz, 10.4 and 5.0 % in W2, is over y2.12's even-link 2 %
  read onto it; B6 leaves the crowd out, as y2.16 bounds only stand-stills and recoils.

### The door walk's other measures

| Link | Rate | Walks | Excess stand-stills a walk: O / W1 / W2 (model; — not modelled) | Walks with an excess: O / W1 / W2 | Recoils of 3 px or more per 100 events: O / W1 / W2 (model; — not modelled) | Compressed share: O / W1 / W2 | Drawn past the stop: O / W1 / W2 | Ending off the walker's tile: O / W1 / W2 |
|---|---|---|---|---|---|---|---|---|
| none | 60 Hz | 200 | 0.445 / 0.475 / 0.430 (—) | 44 % / 48 % / 43 % | 0.0 / 0.0 / 0.0 (—) | 62.2 % / 69.0 % / 62.9 % | 0 % / 1 % / 0 % | 0 % / 0 % / 0 % |
| none | 30 Hz | 200 | 0.020 / 0.000 / 0.000 (—) | 2 % / 0 % / 0 % | 0.0 / 0.0 / 0.0 (—) | 62.4 % / 61.8 % / 62.3 % | 0 % / 0 % / 0 % | 0 % / 0 % / 0 % |
| 100 ms | 60 Hz | 200 | 0.570 / 0.470 / 0.490 (—) | 56 % / 47 % / 49 % | 0.0 / 0.0 / 0.0 (—) | 62.3 % / 68.5 % / 62.6 % | 0 % / 2 % / 0 % | 0 % / 0 % / 0 % |
| 100 ms | 30 Hz | 200 | 0.005 / 0.000 / 0.000 (—) | 1 % / 0 % / 0 % | 0.0 / 0.0 / 0.0 (—) | 61.5 % / 61.6 % / 61.6 % | 0 % / 0 % / 0 % | 0 % / 0 % / 0 % |
| 150 ms | 60 Hz | 200 | 0.000 / 0.000 / 0.000 (—) | 0 % / 0 % / 0 % | 0.0 / 0.0 / 0.0 (—) | 62.0 % / 63.1 % / 62.9 % | 0 % / 0 % / 0 % | 0 % / 0 % / 0 % |
| 150 ms | 30 Hz | 200 | 0.005 / 0.000 / 0.000 (—) | 1 % / 0 % / 0 % | 0.0 / 0.0 / 0.0 (—) | 61.4 % / 61.5 % / 61.7 % | 0 % / 0 % / 0 % | 0 % / 0 % / 0 % |
| 250 ms | 60 Hz | 200 | 0.000 / 0.000 / 0.000 (—) | 0 % / 0 % / 0 % | 0.0 / 16.0 / 13.5 (—) | 61.9 % / 62.7 % / 62.6 % | 0 % / 22 % / 18 % | 0 % / 0 % / 0 % |
| 250 ms | 30 Hz | 200 | 0.000 / 0.000 / 0.000 (—) | 0 % / 0 % / 0 % | 0.0 / 18.0 / 19.0 (—) | 62.0 % / 63.4 % / 63.7 % | 1 % / 24 % / 19 % | 0 % / 0 % / 0 % |
| 40 to 120 ms | 60 Hz | 200 | 0.435 / 0.430 / 0.435 (—) | 43 % / 42 % / 44 % | 0.0 / 0.5 / 0.0 (—) | 64.1 % / 64.3 % / 62.9 % | 0 % / 2 % / 1 % | 0 % / 0 % / 0 % |
| 40 to 120 ms | 30 Hz | 200 | 0.040 / 0.025 / 0.005 (—) | 4 % / 3 % / 1 % | 0.0 / 1.0 / 0.0 (—) | 63.1 % / 65.0 % / 62.8 % | 0 % / 1 % / 1 % | 0 % / 0 % / 0 % |
| 20 to 140 ms | 60 Hz | 200 | 0.255 / 0.150 / 0.150 (—) | 22 % / 13 % / 15 % | 0.0 / 1.0 / 0.0 (—) | 65.3 % / 63.5 % / 62.4 % | 0 % / 2 % / 1 % | 0 % / 0 % / 0 % |
| 20 to 140 ms | 30 Hz | 200 | 0.055 / 0.025 / 0.020 (—) | 6 % / 3 % / 2 % | 0.0 / 0.5 / 0.0 (—) | 65.4 % / 64.4 % / 63.8 % | 0 % / 1 % / 0 % | 0 % / 0 % / 0 % |

### Beside the model

W2's figure beside the movement design's model figure for each row the model covers
(`scripts/net-experiment/model.mjs`); a row it does not cover is marked — in the tables above. A ratio is the rig over the model, a difference the rig less
the model.

| Row | Link | Rate | Measure | W2 | Model | Rig against model |
|---|---|---|---|---|---|---|
| press | none | 60 Hz | `first_px_ms` | 56.3 | 41.0 | +15.3 |
| press | none | 60 Hz | `recoils_3px` | 0.000 | 0.000 | +0.000 |
| press | none | 60 Hz | `compressed_share` | 0.040 | 0.000 | +0.040 |
| press | none | 60 Hz | `off_tile` | 0.000 | 0.000 | +0.000 |
| press | none | 30 Hz | `first_px_ms` | 82.8 | 57.0–59.0 | +25.8 to +23.8 |
| press | none | 30 Hz | `recoils_3px` | 0.000 | 0.000 | +0.000 |
| press | none | 30 Hz | `compressed_share` | 0.010 | 0.000 | +0.010 |
| press | none | 30 Hz | `off_tile` | 0.000 | 0.000 | +0.000 |
| press | 100 ms | 60 Hz | `first_px_ms` | 258.6 | 239.0 | +19.6 |
| press | 100 ms | 60 Hz | `recoils_3px` | 0.000 | 0.000 | +0.000 |
| press | 100 ms | 60 Hz | `compressed_share` | 0.050 | 0.000 | +0.050 |
| press | 100 ms | 60 Hz | `off_tile` | 0.000 | 0.000 | +0.000 |
| press | 100 ms | 30 Hz | `first_px_ms` | 280.8 | 255.0–257.0 | +25.8 to +23.8 |
| press | 100 ms | 30 Hz | `recoils_3px` | 0.000 | 0.000 | +0.000 |
| press | 100 ms | 30 Hz | `compressed_share` | 0.010 | 0.000 | +0.010 |
| press | 100 ms | 30 Hz | `off_tile` | 0.000 | 0.000 | +0.000 |
| press | 150 ms | 60 Hz | `first_px_ms` | 359.1 | 338.0 | +21.1 |
| press | 150 ms | 60 Hz | `recoils_3px` | 0.000 | 0.000 | +0.000 |
| press | 150 ms | 60 Hz | `compressed_share` | 0.050 | 0.000 | +0.050 |
| press | 150 ms | 60 Hz | `off_tile` | 0.000 | 0.000 | +0.000 |
| press | 150 ms | 30 Hz | `first_px_ms` | 382.5 | 354.0–356.0 | +28.5 to +26.5 |
| press | 150 ms | 30 Hz | `recoils_3px` | 0.000 | 0.000 | +0.000 |
| press | 150 ms | 30 Hz | `compressed_share` | 0.010 | 0.000 | +0.010 |
| press | 150 ms | 30 Hz | `off_tile` | 0.000 | 0.000 | +0.000 |
| press | 250 ms | 60 Hz | `first_px_ms` | 556.6 | 539.0 | +17.6 |
| press | 250 ms | 60 Hz | `recoils_3px` | 48.000 | 38.000 | 1.26× |
| press | 250 ms | 30 Hz | `first_px_ms` | 584.7 | 555.0–557.0 | +29.7 to +27.7 |
| press | 250 ms | 30 Hz | `recoils_3px` | 50.000 | 38.000 | 1.32× |
| press | 40 to 120 ms | 60 Hz | `first_px_ms` | 237.6 | 188.0 | +49.6 |
| press | 40 to 120 ms | 60 Hz | `recoils_3px` | 0.000 | 2.000 | 0.00× |
| press | 40 to 120 ms | 60 Hz | `compressed_share` | 0.060 | 0.200–0.340 | -0.140 to -0.280 |
| press | 40 to 120 ms | 60 Hz | `off_tile` | 0.000 | 0.000 | +0.000 |
| press | 40 to 120 ms | 30 Hz | `first_px_ms` | 244.2 | 204.0–206.0 | +40.2 to +38.2 |
| press | 40 to 120 ms | 30 Hz | `recoils_3px` | 0.000 | 2.000 | 0.00× |
| press | 40 to 120 ms | 30 Hz | `compressed_share` | 0.060 | 0.200–0.340 | -0.140 to -0.280 |
| press | 40 to 120 ms | 30 Hz | `off_tile` | 0.000 | 0.000 | +0.000 |
| press | 20 to 140 ms | 60 Hz | `first_px_ms` | 260.8 | 181.0 | +79.8 |
| press | 20 to 140 ms | 60 Hz | `compressed_share` | 0.000 | 0.200–0.340 | -0.200 to -0.340 |
| press | 20 to 140 ms | 60 Hz | `off_tile` | 0.000 | 0.000 | +0.000 |
| press | 20 to 140 ms | 30 Hz | `first_px_ms` | 265.2 | 197.0–199.0 | +68.2 to +66.2 |
| press | 20 to 140 ms | 30 Hz | `compressed_share` | 0.130 | 0.200–0.340 | -0.070 to -0.210 |
| press | 20 to 140 ms | 30 Hz | `off_tile` | 0.000 | 0.000 | +0.000 |
| turn | none | 60 Hz | `excess_stand` | 0.000 | 0.000 | +0.000 |
| turn | none | 60 Hz | `compressed_share` | 0.012 | 0.000 | +0.012 |
| turn | none | 60 Hz | `off_tile` | 0.000 | 0.000 | +0.000 |
| turn | none | 30 Hz | `excess_stand` | 0.000 | 0.000 | +0.000 |
| turn | none | 30 Hz | `compressed_share` | 0.017 | 0.000 | +0.017 |
| turn | none | 30 Hz | `off_tile` | 0.000 | 0.000 | +0.000 |
| turn | 100 ms | 60 Hz | `excess_stand` | 0.000 | 0.000 | +0.000 |
| turn | 100 ms | 60 Hz | `compressed_share` | 0.010 | 0.000 | +0.010 |
| turn | 100 ms | 60 Hz | `off_tile` | 0.000 | 0.000 | +0.000 |
| turn | 100 ms | 30 Hz | `excess_stand` | 0.000 | 0.000 | +0.000 |
| turn | 100 ms | 30 Hz | `compressed_share` | 0.016 | 0.000 | +0.016 |
| turn | 100 ms | 30 Hz | `off_tile` | 0.000 | 0.000 | +0.000 |
| turn | 150 ms | 60 Hz | `excess_stand` | 0.000 | 0.000 | +0.000 |
| turn | 150 ms | 60 Hz | `compressed_share` | 0.012 | 0.000 | +0.012 |
| turn | 150 ms | 60 Hz | `off_tile` | 0.000 | 0.000 | +0.000 |
| turn | 150 ms | 30 Hz | `excess_stand` | 0.000 | 0.000 | +0.000 |
| turn | 150 ms | 30 Hz | `compressed_share` | 0.008 | 0.000 | +0.008 |
| turn | 150 ms | 30 Hz | `off_tile` | 0.000 | 0.000 | +0.000 |
| turn | 40 to 120 ms | 60 Hz | `excess_stand` | 0.000 | 0.120 | 0.00× |
| turn | 40 to 120 ms | 60 Hz | `compressed_share` | 0.032 | 0.200–0.340 | -0.168 to -0.308 |
| turn | 40 to 120 ms | 60 Hz | `off_tile` | 0.000 | 0.000 | +0.000 |
| turn | 40 to 120 ms | 30 Hz | `excess_stand` | 0.050 | 0.120 | 0.42× |
| turn | 40 to 120 ms | 30 Hz | `compressed_share` | 0.092 | 0.200–0.340 | -0.108 to -0.248 |
| turn | 40 to 120 ms | 30 Hz | `off_tile` | 0.000 | 0.000 | +0.000 |
| turn | 20 to 140 ms | 60 Hz | `excess_stand` | 0.115 | 0.270 | 0.43× |
| turn | 20 to 140 ms | 60 Hz | `compressed_share` | 0.035 | 0.200–0.340 | -0.165 to -0.305 |
| turn | 20 to 140 ms | 60 Hz | `off_tile` | 0.000 | 0.000 | +0.000 |
| turn | 20 to 140 ms | 30 Hz | `excess_stand` | 0.160 | 0.270 | 0.59× |
| turn | 20 to 140 ms | 30 Hz | `compressed_share` | 0.100 | 0.200–0.340 | -0.100 to -0.240 |
| turn | 20 to 140 ms | 30 Hz | `off_tile` | 0.000 | 0.000 | +0.000 |
| stall:held1 | none | 60 Hz | `withdraw_px` | 0.000 | 0.000 | +0.000 |
| stall:held1 | none | 30 Hz | `withdraw_px` | 0.000 | 0.000 | +0.000 |
| stall:rel1 | none | 60 Hz | `withdraw_px` | 0.000 | 0.000 | +0.000 |
| stall:rel1 | none | 30 Hz | `withdraw_px` | 0.000 | 0.000 | +0.000 |
| stall:held25 | none | 60 Hz | `withdraw_px` | 32.000 | 32.000 | +0.000 |
| stall:held25 | none | 30 Hz | `withdraw_px` | 32.000 | 32.000 | +0.000 |
| stall:lostrel | none | 60 Hz | `withdraw_px` | 32.000 | 32.000 | +0.000 |
| stall:lostrel | none | 30 Hz | `withdraw_px` | 32.000 | 32.000 | +0.000 |
| switch | 100 ms | 60 Hz | `excess_stand` | 0.000 | 0.000 | +0.000 |
| switch | 100 ms | 60 Hz | `compressed_share` | 0.012 | 0.000 | +0.012 |
| switch | 100 ms | 60 Hz | `off_tile` | 0.000 | 0.000 | +0.000 |
| switch | 100 ms | 30 Hz | `excess_stand` | 0.000 | 0.000 | +0.000 |
| switch | 100 ms | 30 Hz | `compressed_share` | 0.009 | 0.000 | +0.009 |
| switch | 100 ms | 30 Hz | `off_tile` | 0.000 | 0.000 | +0.000 |
| switch | 150 ms | 60 Hz | `excess_stand` | 0.000 | 0.000 | +0.000 |
| switch | 150 ms | 60 Hz | `compressed_share` | 0.013 | 0.000 | +0.013 |
| switch | 150 ms | 60 Hz | `off_tile` | 0.000 | 0.000 | +0.000 |
| switch | 150 ms | 30 Hz | `excess_stand` | 0.000 | 0.000 | +0.000 |
| switch | 150 ms | 30 Hz | `compressed_share` | 0.019 | 0.000 | +0.019 |
| switch | 150 ms | 30 Hz | `off_tile` | 0.000 | 0.000 | +0.000 |
| switch | 40 to 120 ms | 60 Hz | `excess_stand` | 0.000 | 0.120 | 0.00× |
| switch | 40 to 120 ms | 60 Hz | `compressed_share` | 0.025 | 0.200–0.340 | -0.175 to -0.315 |
| switch | 40 to 120 ms | 60 Hz | `off_tile` | 0.000 | 0.000 | +0.000 |
| switch | 40 to 120 ms | 30 Hz | `excess_stand` | 0.050 | 0.120 | 0.42× |
| switch | 40 to 120 ms | 30 Hz | `compressed_share` | 0.105 | 0.200–0.340 | -0.095 to -0.235 |
| switch | 40 to 120 ms | 30 Hz | `off_tile` | 0.000 | 0.000 | +0.000 |
| switch | 20 to 140 ms | 60 Hz | `excess_stand` | 0.100 | 0.270 | 0.37× |
| switch | 20 to 140 ms | 60 Hz | `compressed_share` | 0.019 | 0.200–0.340 | -0.181 to -0.321 |
| switch | 20 to 140 ms | 60 Hz | `off_tile` | 0.000 | 0.000 | +0.000 |
| switch | 20 to 140 ms | 30 Hz | `excess_stand` | 0.000 | 0.270 | 0.00× |
| switch | 20 to 140 ms | 30 Hz | `compressed_share` | 0.101 | 0.200–0.340 | -0.099 to -0.239 |
| switch | 20 to 140 ms | 30 Hz | `off_tile` | 0.000 | 0.000 | +0.000 |

- No ratio is over 2×: the largest is 1.32, the press's recoils with 250 ms each way at 30 Hz.

### `Delta` and the clock (y2.15, y2.20)

From B's frames of every counted walk of every row but the crowd, warm-ups left out. The clock's
error is its offset less the true offset (`Date.now() − performance.now()`, read in the same frame)
plus the link's fixed one-way delay, as in "The overnight run". y2.15 bounds `Delta` at one frame
plus 5 ms on the local, 100 ms and 150 ms links, 90 ms on 40 to 120 ms and 130 ms on 20 to 140 ms;
y2.20 bounds the clock at one frame of the true offset less the fixed delay, "after 64 samples
(delay on before join) and from 20 s after the switch (delay on after join)". The walks counted
here follow at least three warm-up walks in their cell, and none of the walks beyond the bound is
among a cell's first five, so they are read as after 64 samples. The first table's walk counts are
the walks with at least one frame beyond the bound, of 554 a cell.

| Added delay each way | Rate | W2: frames | Clock: least | most | Bound | W2: frames beyond it | W2: walks | W1: walks | O: walks | y2.20 | `Delta`: median | p95 | largest | y2.15's bound | y2.15 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| none | 60 Hz | 394,056 | −5.3 ms | 2.4 ms | ±16.7 ms | 0 | 0 of 554 | 0 | 0 | met | 16.7 ms | 16.8 ms | 17.5 ms | ≤ 21.7 ms | met |
| none | 30 Hz | 200,453 | −5.4 ms | 2.6 ms | ±33.3 ms | 0 | 0 of 554 | 0 | 0 | met | 33.3 ms | 33.4 ms | 33.8 ms | ≤ 38.3 ms | met |
| 100 ms | 60 Hz | 179,154 | −6.5 ms | 2.3 ms | ±16.7 ms | 0 | 0 of 554 | 0 | 0 | met | 16.7 ms | 16.8 ms | 17.1 ms | ≤ 21.7 ms | met |
| 100 ms | 30 Hz | 92,372 | −7.5 ms | 2.2 ms | ±33.3 ms | 0 | 0 of 554 | 0 | 0 | met | 33.3 ms | 33.4 ms | 33.7 ms | ≤ 38.3 ms | met |
| 150 ms | 60 Hz | 183,980 | −5.9 ms | 2.2 ms | ±16.7 ms | 0 | 0 of 554 | 0 | 0 | met | 16.7 ms | 16.7 ms | 17.3 ms | ≤ 21.7 ms | met |
| 150 ms | 30 Hz | 94,733 | −6.2 ms | 1.8 ms | ±33.3 ms | 0 | 0 of 554 | 0 | 0 | met | 33.3 ms | 33.4 ms | 33.8 ms | ≤ 38.3 ms | met |
| 250 ms | 60 Hz | 145,452 | −6.5 ms | 2.3 ms | ±16.7 ms | 0 | 0 of 554 | 0 | 0 | — | 16.7 ms | 16.7 ms | 17.1 ms | reported | — |
| 250 ms | 30 Hz | 74,749 | −5.5 ms | 2.0 ms | ±33.3 ms | 0 | 0 of 554 | 0 | 0 | — | 33.3 ms | 33.4 ms | 33.6 ms | reported | — |
| 40 to 120 ms | 60 Hz | 122,445 | −21.6 ms | −0.2 ms | ±16.7 ms | 580 | 11 of 554, 10 door walks | 5 | 6 | missed | 73.5 ms | 79.1 ms | 82.3 ms | ≤ 90.0 ms | met |
| 40 to 120 ms | 30 Hz | 62,001 | −22.9 ms | 0.4 ms | ±33.3 ms | 0 | 0 of 554 | 0 | 0 | met | 73.7 ms | 78.7 ms | 82.8 ms | ≤ 90.0 ms | met |
| 20 to 140 ms | 60 Hz | 122,855 | −30.9 ms | 0.0 ms | ±16.7 ms | 3,555 | 46 of 554, 32 door walks | 38 | 56 | missed | 111.0 ms | 117.0 ms | 122.7 ms | ≤ 130.0 ms | met |
| 20 to 140 ms | 30 Hz | 62,329 | −34.1 ms | 0.7 ms | ±33.3 ms | 13 | 1 of 554, 1 door walks | 0 | 1 | missed | 110.9 ms | 117.0 ms | 122.7 ms | ≤ 130.0 ms | met |

After the switch (the delay on from the first counted walk; the clock from 20 s and `Delta` from
35 s after it; "from" gives the time after which every frame is within the bound, 0.0 s for a cell
that never left it):

| Added delay each way | Rate | Arm | Clock within a frame from | Frames from 20 s | Least from 20 s | Most from 20 s | Bound | y2.20 | `Delta` within y2.15's bound from | `Delta`: largest from 35 s | y2.15's bound | y2.15 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 100 ms | 60 Hz | W2 | 15.1 s | 6,163 | −3.6 ms | 1.7 ms | ±16.7 ms | met | 16.7 s | 17.0 ms | ≤ 21.7 ms | met |
| 100 ms | 60 Hz | W1 | 15.3 s | 6,183 | −4.6 ms | 0.3 ms | ±16.7 ms | met | 17.1 s | 16.9 ms | ≤ 21.7 ms | met |
| 100 ms | 60 Hz | O | 15.5 s | 6,235 | −4.4 ms | 0.6 ms | ±16.7 ms | met | 17.3 s | 16.9 ms | ≤ 21.7 ms | met |
| 100 ms | 30 Hz | W2 | 15.2 s | 3,102 | −2.9 ms | 1.6 ms | ±33.3 ms | met | 16.2 s | 33.5 ms | ≤ 38.3 ms | met |
| 100 ms | 30 Hz | W1 | 15.0 s | 3,087 | −2.7 ms | 1.5 ms | ±33.3 ms | met | 16.0 s | 33.6 ms | ≤ 38.3 ms | met |
| 100 ms | 30 Hz | O | 15.2 s | 3,123 | −2.7 ms | 2.4 ms | ±33.3 ms | met | 16.2 s | 33.5 ms | ≤ 38.3 ms | met |
| 150 ms | 60 Hz | W2 | 15.7 s | 6,308 | −5.3 ms | 0.8 ms | ±16.7 ms | met | 17.9 s | 17.1 ms | ≤ 21.7 ms | met |
| 150 ms | 60 Hz | W1 | 15.7 s | 6,299 | −4.9 ms | 0.8 ms | ±16.7 ms | met | 17.9 s | 17.0 ms | ≤ 21.7 ms | met |
| 150 ms | 60 Hz | O | 15.9 s | 6,366 | −4.3 ms | 0.9 ms | ±16.7 ms | met | 18.5 s | 17.3 ms | ≤ 21.7 ms | met |
| 150 ms | 30 Hz | W2 | 16.1 s | 3,177 | −3.0 ms | 1.0 ms | ±33.3 ms | met | 17.7 s | 33.5 ms | ≤ 38.3 ms | met |
| 150 ms | 30 Hz | W1 | 16.1 s | 3,167 | −3.2 ms | 1.3 ms | ±33.3 ms | met | 17.7 s | 33.6 ms | ≤ 38.3 ms | met |
| 150 ms | 30 Hz | O | 16.1 s | 3,217 | −4.9 ms | 0.9 ms | ±33.3 ms | met | 17.7 s | 33.5 ms | ≤ 38.3 ms | met |
| 40 to 120 ms | 60 Hz | W2 | 15.1 s | 6,116 | −12.3 ms | −0.3 ms | ±16.7 ms | met | 15.9 s | 79.3 ms | ≤ 90.0 ms | met |
| 40 to 120 ms | 60 Hz | W1 | 15.1 s | 6,146 | −13.2 ms | −0.8 ms | ±16.7 ms | met | 15.9 s | 78.7 ms | ≤ 90.0 ms | met |
| 40 to 120 ms | 60 Hz | O | 15.3 s | 6,279 | −14.4 ms | −0.5 ms | ±16.7 ms | met | 16.4 s | 80.7 ms | ≤ 90.0 ms | met |
| 40 to 120 ms | 30 Hz | W2 | 15.0 s | 3,086 | −12.3 ms | −0.9 ms | ±33.3 ms | met | 15.8 s | 77.5 ms | ≤ 90.0 ms | met |
| 40 to 120 ms | 30 Hz | W1 | 15.0 s | 3,087 | −12.0 ms | −0.2 ms | ±33.3 ms | met | 16.4 s | 78.2 ms | ≤ 90.0 ms | met |
| 40 to 120 ms | 30 Hz | O | 15.1 s | 3,150 | −9.8 ms | −1.0 ms | ±33.3 ms | met | 16.7 s | 74.6 ms | ≤ 90.0 ms | met |
| 20 to 140 ms | 60 Hz | W2 | 14.8 s | 6,150 | −10.1 ms | −2.7 ms | ±16.7 ms | met | 0.0 s | 117.8 ms | ≤ 130.0 ms | met |
| 20 to 140 ms | 60 Hz | W1 | 15.1 s | 6,167 | −14.4 ms | −2.0 ms | ±16.7 ms | met | 0.0 s | 116.5 ms | ≤ 130.0 ms | met |
| 20 to 140 ms | 60 Hz | O | 59.6 s | 6,325 | −20.8 ms | −2.5 ms | ±16.7 ms | missed | 0.0 s | 117.1 ms | ≤ 130.0 ms | met |
| 20 to 140 ms | 30 Hz | W2 | 0.0 s | 3,096 | −12.2 ms | −1.7 ms | ±33.3 ms | met | 0.0 s | 115.8 ms | ≤ 130.0 ms | met |
| 20 to 140 ms | 30 Hz | W1 | 0.0 s | 3,101 | −11.8 ms | −1.0 ms | ±33.3 ms | met | 0.0 s | 115.1 ms | ≤ 130.0 ms | met |
| 20 to 140 ms | 30 Hz | O | 0.0 s | 3,174 | −13.8 ms | −1.6 ms | ±33.3 ms | met | 14.8 s | 115.2 ms | ≤ 130.0 ms | met |

- `Delta` (W2's in the first table) is within y2.15's bound in every frame of every cell, in every
  arm, and after the switch by 18.5 s at the latest.
- The clock is within a frame on the even links and after W2's and W1's switches. It is more than
  a frame behind on the uneven links in every arm: in W2 in 46 walks on 20 to 140 ms at 60 Hz, 11
  on 40 to 120 ms at 60 Hz and one on 20 to 140 ms at 30 Hz (by 0.8 ms), 43 of the 58 walks door
  walks;
  O's clock also misses from 20 s after the switch on 20 to 140 ms at 60 Hz.
  `client/src/net/serverClock.ts` is the same in every arm, so W2's figures in the tables above
  already include it. The operator accepted the miss with the watcher switched on: "Switch it on
  first, then fix the clock" (harness spec `wr261204-y8`, amended 2026-12-21). The clock's
  offset rule of "The clock's offset: every update's stamp, and the 60 s best" is the fix, and
  "The confirmation night" has the same count on its build: no walk beyond a frame.

### W2's rows over their bounds

The baseline the deletion's rerun (harness slice `wr261204-z`, z.4) is held to (harness spec
`wr261204-z1.3`):

- **A press's first pixel (y2.8)** on both uneven links at both rates. W1 is over in three of the
  four.
- **Compressed moves (y2.12, B6):** the press at 60 Hz on the local, 100 ms and 150 ms links (4, 5
  and 5 %; W1 5, 5 and 1 %); the door walk on every even cell as that night's runner counted it, and at
  60 Hz on the local and 150 ms links counted over the moves B draws (2.4 and 2.6 %), and on
  every uneven cell as that night's runner counted it (62.4 to 63.8 % against 45 %); the crowd at 60 Hz if
  y2.12 is read onto it.
- **Excess stand-stills (y2.9, B1):** the door walk at 60 Hz on the local and 100 ms links, and on
  40 to 120 ms (0.435 a walk against 0.2), as the runner counted it that night. Counted over what
  B can draw ("The door walk"), no door-walk cell is over, the compressed share is over B6 at
  60 Hz on the local, 100 ms and 150 ms links (3.6, 2.8 and 3.9 %), and the arrival stand exceeds
  A's own by 217 to 251 ms at the median.
- **The tap-turn followed by a tap (x2.3):** every cell, in every arm.
- **Deferred steps:** the door's (x2.9, 2.8 % in W2) and the firing steps' (m.6, 5.4 % in W2),
  over 2 % in every arm.
- **The own pause before a firing step (m.6):** `encounter:after3`, `after6` and `turn`, in every
  arm.
- **Recoils at B's encounter stop (m.4)** on the 2.5 s stall, read without y2.11's allowance, in
  every arm.
- **The clock (y2.20):** on the uneven links at 60 Hz, and in one walk on 20 to 140 ms at 30 Hz, in
  every arm (accepted by the operator; "`Delta` and the clock").

Not run: the jittery walker's delay on one direction or in another zone, the lateness of event
stamps and the staircase (y2.17); "Not measured" lists them.

## The clock's offset: every update's stamp, and the 60 s best

`client/src/net/serverClock.ts` builds its offset from two windows of stamp − arrival, and takes
the write stamp of every `character` update it is offered, whatever its zone (harness slice
`wr261204-y11`, y11.1). The rule:

- **A sample** is an update of a row that stays in the drawn zone with a stamp newer than the last
  one sampled (y2.6: `from_slot_ms`, `move_started_at_ms` and an event's `accepted_at_ms` are
  never read); an older or equal stamp of such a row changes nothing. The sample count, the last sampled stamp, the lateness ring
  `Delta` is read from and the reset run are the samples' alone.
- **An offset observation** is an update that is no sample because of its zone: a row of a zone
  that is held and not drawn (a prefetched or lingering one), a zone-changing update, the drawn
  zone's row while another zone is drawn. Its stamp − arrival enters the offset's windows and nothing else. A stamp is the
  writing transaction's time, so a stamp − arrival is never above the true offset less the link's
  smallest one-way delay, in any zone. A subscription insert is neither.
- **The offset.** `m` is the largest stamp − arrival of the last `OFFSET_WINDOW_MS` (17 s) and `M`
  the largest of the last `OFFSET_HOLD_WINDOW_MS` (60 s). With `g = M − m`, the offset is
  `m + min(g, max(0, 2 × OFFSET_HOLD_GAP_MS − g)) / 2`, `OFFSET_HOLD_GAP_MS` being 32 ms: the
  midpoint of the two up to a gap of 32 ms, then less, down to `m` at 64 ms.
- **`Delta`** is the percentile of the samples' lateness against that offset. An observation that
  raises the offset raises `Delta` to that percentile at once and never lowers it, so the render
  time (`now − Delta` less a step and the buffer) does not run ahead of the rows between samples.

Why two windows. A gap `g` between the 60 s best and the 17 s best has two causes the clock
cannot tell apart from the stamps: the link's smallest delay rose by up to `g` (a delay switch),
or no row of the last 17 s arrived within `g` of it. The midpoint is half the gap from either, at
most 16 ms at a gap of 32 ms, when the other window's own best is at the link's floor; what
either window is itself short of the floor adds to it. Between 32 and 64 ms the lift shrinks from
16 ms to nothing, so a delay that rose by that much is read at most 16 ms ahead, and a recent
window that far short of the floor is read `(3g − 64) / 2` behind the 60 s best: 17.5 ms at a gap
of 33 ms, 40 ms at 48 ms. A rise of 64 ms or more is followed as
soon as the 17 s window has dropped the rows from before it, 17.0 to 17.1 s after the switch in
the replay below, inside y9.10's 20 s.

Why y2.6's "only the drawn zone" cannot stand for the offset. It stands for the samples. For the
offset it left the door walk's watcher, which stands beside the door in the zone the walk ends
in, with the few updates of its own zone: 32 of the 46 walks the pages recorded more than a frame
behind on 20 to 140 ms at 60 Hz in night `20261220T032515-c3986e99` are door walks, while that
watcher was delivered the walker's rows of the other zone all along.

### The night's logs replayed

Not a rig run: B's message log of night `20261220T032515-c3986e99` (every `character` change B's
socket was delivered, with its arrival time) offered to `ServerClock` in arrival order, one clock
a cell, read at each of B's frames of the counted walks once the clock holds 64 samples. "The
15 s rule" is the clock of that night (`fa12231c`): the largest stamp − arrival of the drawn
zone's samples over 15 s. The error is the offset less the true offset plus the link's fixed
one-way delay, as in "`Delta` and the clock (y2.15, y2.20)". The replay's arrival time is the
socket's; the page takes it when the row is applied, 0.3 to 1.1 ms later at the median and 1.4 to
4.9 ms at the 95th percentile (the 15 s rule's replayed offset less the page's recorded one,
per frame), so the replay of the 15 s rule finds 88 walks beyond a frame over the three arms
where the pages recorded 164. Every row but the crowd and the tap-turn followed by a tap (x2.3),
84 cells an arm; "all arms" sums W2, W1 and O, whose clocks are one file. x2.3's six cells an arm,
replayed apart, have no walk beyond a frame under either rule: 622 walks and 61,015 frames over
the three arms, the least error −2.6 ms under this rule and −4.6 ms under the 15 s rule.

| Added delay each way | Rate | W2: walks | W2: frames | Recorded by the pages: W2 walks beyond a frame | Replay, the 15 s rule: least | W2 walks beyond | all arms | Replay, this rule: least | most | Bound | W2 walks beyond | all arms | `Delta`: largest, the 15 s rule | this rule |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| none | 60 Hz | 1251 | 387,651 | 0 | −4.7 ms | 0 | 0 | −2.2 ms | 2.4 ms | ±16.7 ms | 0 | 0 | 16.7 ms | 16.7 ms |
| none | 30 Hz | 1251 | 197,212 | 0 | −4.3 ms | 0 | 0 | −2.3 ms | 3.0 ms | ±33.3 ms | 0 | 0 | 33.3 ms | 33.3 ms |
| 100 ms | 60 Hz | 752 | 172,246 | 0 | −4.5 ms | 0 | 0 | −2.3 ms | 2.5 ms | ±16.7 ms | 0 | 0 | 16.7 ms | 16.7 ms |
| 100 ms | 30 Hz | 754 | 88,993 | 0 | −4.7 ms | 0 | 0 | −2.6 ms | 2.3 ms | ±33.3 ms | 0 | 0 | 33.3 ms | 33.3 ms |
| 150 ms | 60 Hz | 752 | 177,059 | 0 | −4.6 ms | 0 | 0 | −2.5 ms | 2.3 ms | ±16.7 ms | 0 | 0 | 16.7 ms | 16.7 ms |
| 150 ms | 30 Hz | 752 | 91,093 | 0 | −5.0 ms | 0 | 0 | −3.0 ms | 2.4 ms | ±33.3 ms | 0 | 0 | 33.3 ms | 33.3 ms |
| 250 ms | 60 Hz | 552 | 144,996 | 0 | −4.5 ms | 0 | 0 | −2.4 ms | 2.2 ms | ±16.7 ms | 0 | 0 | 16.7 ms | 16.7 ms |
| 250 ms | 30 Hz | 552 | 74,519 | 0 | −5.5 ms | 0 | 0 | −2.4 ms | 2.3 ms | ±33.3 ms | 0 | 0 | 33.3 ms | 33.3 ms |
| 40 to 120 ms | 60 Hz | 554 | 122,383 | 11 | −19.9 ms | 5 | 7 | −9.9 ms | 0.8 ms | ±16.7 ms | 0 | 0 | 81.3 ms | 83.3 ms |
| 40 to 120 ms | 30 Hz | 553 | 61,924 | 0 | −21.5 ms | 0 | 0 | −9.8 ms | 1.0 ms | ±33.3 ms | 0 | 0 | 81.9 ms | 83.1 ms |
| 20 to 140 ms | 60 Hz | 554 | 122,771 | 46 | −30.7 ms | 26 | 80 | −13.2 ms | 0.8 ms | ±16.7 ms | 0 | 0 | 121.7 ms | 122.6 ms |
| 20 to 140 ms | 30 Hz | 554 | 62,274 | 1 | −35.6 ms | 0 | 1 | −13.4 ms | 1.3 ms | ±33.3 ms | 0 | 0 | 120.4 ms | 121.9 ms |

After a switch (the delay on from the first counted walk; "within a frame from" is the time
after the switch from which every later frame is within the bound):

| Added delay each way | Rate | Arm | Frames from 20 s | Within a frame from | Least from 20 s | Most from 20 s | Bound | The 15 s rule: least | `Delta`: largest from 35 s, the 15 s rule | this rule |
|---|---|---|---|---|---|---|---|---|---|---|
| 100 ms | 60 Hz | W2 | 6,163 | 17.1 s | −1.5 ms | −0.8 ms | ±16.7 ms | −2.0 ms | 16.7 ms | 16.7 ms |
| 100 ms | 60 Hz | W1 | 6,184 | 17.1 s | −1.5 ms | −0.7 ms | ±16.7 ms | −2.1 ms | 16.7 ms | 16.7 ms |
| 100 ms | 60 Hz | O | 6,236 | 17.1 s | −1.3 ms | −0.6 ms | ±16.7 ms | −2.0 ms | 16.7 ms | 16.7 ms |
| 100 ms | 30 Hz | W2 | 3,103 | 17.0 s | −1.6 ms | −0.6 ms | ±33.3 ms | −1.6 ms | 33.3 ms | 33.3 ms |
| 100 ms | 30 Hz | W1 | 3,087 | 17.1 s | −1.6 ms | −0.8 ms | ±33.3 ms | −1.8 ms | 33.3 ms | 33.3 ms |
| 100 ms | 30 Hz | O | 3,124 | 17.0 s | −1.2 ms | −0.6 ms | ±33.3 ms | −1.5 ms | 33.3 ms | 33.3 ms |
| 150 ms | 60 Hz | W2 | 6,309 | 17.1 s | −1.3 ms | −0.5 ms | ±16.7 ms | −1.6 ms | 16.7 ms | 16.7 ms |
| 150 ms | 60 Hz | W1 | 6,300 | 17.1 s | −1.7 ms | −0.7 ms | ±16.7 ms | −1.9 ms | 16.7 ms | 16.7 ms |
| 150 ms | 60 Hz | O | 6,367 | 17.1 s | −2.6 ms | −0.6 ms | ±16.7 ms | −2.6 ms | 16.7 ms | 16.7 ms |
| 150 ms | 30 Hz | W2 | 3,177 | 17.1 s | −1.1 ms | −0.6 ms | ±33.3 ms | −1.4 ms | 33.3 ms | 33.3 ms |
| 150 ms | 30 Hz | W1 | 3,168 | 17.1 s | −1.5 ms | −0.5 ms | ±33.3 ms | −1.5 ms | 33.3 ms | 33.3 ms |
| 150 ms | 30 Hz | O | 3,218 | 17.1 s | −1.4 ms | 0.3 ms | ±33.3 ms | −1.4 ms | 33.3 ms | 33.3 ms |
| 40 to 120 ms | 60 Hz | W2 | 6,116 | 17.1 s | −5.9 ms | 8.3 ms | ±16.7 ms | −9.2 ms | 78.8 ms | 88.1 ms |
| 40 to 120 ms | 60 Hz | W1 | 6,146 | 17.0 s | −5.5 ms | 8.8 ms | ±16.7 ms | −8.5 ms | 78.3 ms | 88.9 ms |
| 40 to 120 ms | 60 Hz | O | 6,280 | 17.1 s | −7.4 ms | 8.5 ms | ±16.7 ms | −12.1 ms | 79.1 ms | 88.8 ms |
| 40 to 120 ms | 30 Hz | W2 | 3,087 | 17.0 s | −5.0 ms | 8.9 ms | ±33.3 ms | −7.7 ms | 77.9 ms | 83.7 ms |
| 40 to 120 ms | 30 Hz | W1 | 3,088 | 17.0 s | −5.4 ms | 9.0 ms | ±33.3 ms | −8.2 ms | 78.0 ms | 84.2 ms |
| 40 to 120 ms | 30 Hz | O | 3,150 | 17.1 s | −5.2 ms | 10.2 ms | ±33.3 ms | −8.7 ms | 77.0 ms | 84.7 ms |
| 20 to 140 ms | 60 Hz | W2 | 6,150 | 17.1 s | −5.1 ms | 8.7 ms | ±16.7 ms | −8.0 ms | 115.6 ms | 125.9 ms |
| 20 to 140 ms | 60 Hz | W1 | 6,167 | 17.1 s | −8.2 ms | 8.4 ms | ±16.7 ms | −12.4 ms | 116.6 ms | 125.4 ms |
| 20 to 140 ms | 60 Hz | O | 6,326 | 17.1 s | −5.2 ms | 8.0 ms | ±16.7 ms | −16.0 ms | 116.8 ms | 126.7 ms |
| 20 to 140 ms | 30 Hz | W2 | 3,097 | 0.0 s | −4.8 ms | 7.8 ms | ±33.3 ms | −10.2 ms | 115.4 ms | 124.8 ms |
| 20 to 140 ms | 30 Hz | W1 | 3,101 | 0.0 s | −4.8 ms | 7.4 ms | ±33.3 ms | −10.5 ms | 115.0 ms | 123.7 ms |
| 20 to 140 ms | 30 Hz | O | 3,174 | 0.0 s | −4.8 ms | 7.7 ms | ±33.3 ms | −12.3 ms | 115.3 ms | 121.0 ms |

- No walk of the table's rows is beyond a frame under this rule, in any arm: 26,913 walks,
  5,284,781 frames read. The
  least error is −13.4 ms (20 to 140 ms, 30 Hz) and −13.2 ms at 60 Hz, 3.5 ms inside the 60 Hz
  bound; the page's later arrival time is not in that figure.
- After a switch onto an uneven link the offset reads ahead, by up to 10.2 ms, for up to 60 s:
  the 60 s best is from before the switch and within 64 ms of the 17 s best. `Delta` rises with
  it, to 126.7 ms at most on 20 to 140 ms and 88.9 ms on 40 to 120 ms from 35 s after the switch
  (y2.15's bounds are 130 and 90 ms); the render time, which subtracts one from the other, is
  not moved by it.
- Each part alone, and each value moved, on the uneven links and the switch cells of the three
  arms (walks beyond a frame at 60 Hz; the least error at 60 Hz; the switch cells' latest return):

| The rule | Walks beyond a frame, uneven links at 60 Hz | Least | Switch cells: walks beyond from 20 s | Latest return |
|---|---|---|---|---|
| The 15 s rule | 87 | −30.7 ms | 0 | not read |
| Observations, no hold (`OFFSET_HOLD_GAP_MS` 0) | 9 | −23.0 ms | 0 | 17.1 s |
| The hold, no observations | 2 | −17.4 ms | 0 | 17.1 s |
| This rule (17 s, 60 s, 32 ms) | 0 | −13.2 ms | 0 | 17.1 s |
| `OFFSET_WINDOW_MS` 15 s | 0 | −15.3 ms | 0 | 15.3 s |
| `OFFSET_WINDOW_MS` 19 s | 0 | −13.1 ms | 0 | 19.3 s |
| `OFFSET_HOLD_WINDOW_MS` 45 s | 1 | −16.8 ms | 0 | 17.1 s |
| `OFFSET_HOLD_WINDOW_MS` 90 s | 0 | −13.2 ms | 0 | 17.1 s |
| `OFFSET_HOLD_GAP_MS` 24 ms | 0 | −13.2 ms | 0 | 17.1 s |
| `OFFSET_HOLD_GAP_MS` 40 ms | 0 | −13.2 ms | 1 (most 17.7 ms) | 26.9 s |

`client/src/net/serverClock.fixture.json` is an excerpt of those logs, the unit tests' input
(`client/src/net/serverClock.test.ts`): six walks the pages recorded beyond a frame (two door
walks, a walk with a turn, an encounter and a press on 20 to 140 ms and a door walk on 40 to
120 ms, all at 60 Hz, each with the 95 s of changes before it or more, back to 70 samples) and
the three switch cells on 20 to 140 ms, 40 to 120 ms and 100 ms at 60 Hz, whole. A change is
`[arrival, update or insert, the zone before, the zone, written_at_ms]`, in ms from the stream's
start on the page's wall clock, so the true offset is 0.

### Limits on record

- The values (17 s, 60 s, 32 ms) were chosen on the night they are scored on above. "The
  confirmation night" is a night they were not chosen on, at the pages' own arrival times. The
  table's last six rows are what moving each one costs.
- The bound needs rows. A model of Poisson arrivals on a 20 to 140 ms link (40 seeds, not a run)
  has no read beyond a 60 Hz frame at two updates a second or more over the zones the client
  holds, 1 % of reads beyond it at one a second (12 % under the 15 s rule) and 12 % at one every
  two seconds (30 %).
- A recent window more than 32 ms short of the 60 s best is beyond a 60 Hz frame behind it
  (17.5 ms at 33 ms), and one 64 ms short or more reads `m`, as the 15 s rule did. No window of
  the night's logs is that short.
- The offset moves when a row is offered, not between rows. When the 17 s best leaves its window
  the offset falls; when the 60 s best leaves its own it moves by up to 16 ms, down where the gap
  was 32 ms or less. After a fall `Delta` falls by a sixth of the gap per sample, so the render
  target steps back by the fall and the render time, which never decreases, waits for it.
- At a frame shorter than 16 ms (120 Hz) the midpoint's error can exceed a frame; the rig runs
  60 and 30 Hz.
- `scripts/net-experiment/cell.mjs` replays the clock over the 60 s of changes before each walk,
  which covers the 60 s window for every read of the walk.

## The confirmation night

**What this records.** One night of the one-build runner (`docs/net-experiment.md`) on commit
`adf269f2`: the watcher with a remote's zone change on its timeline ("A zone change") and the
clock's offset rule of the section above, and no value of the watcher changed
(the flat buffer on that commit is 20 ms). Its walks are the A/B night's walks, and each measure is
paired with that night's arm W2 (`20261220T032515-c3986e99`: the watcher on, before both
changes). The bounds are harness spec `M-weekly-review-2026-12-04`'s y9.10 (the clock), y9.8 (the
comparison), y9.1 and y9.2 (the door), which harness slice `wr261204-y11` is held to (y11.1,
y11.2); each is quoted above its table.

**Verdicts.**

- **The clock is within a frame in every frame held to y9.10's bound:** no walk of 9,170
  (1,744,334 frames) is beyond it in the 90 cell groups whose frames lines hold B's
  frames, the uneven links at 60 Hz, the door walks and the switch cells from 20 s included. The
  same count on the A/B night's W2 gives 58 walks beyond it,
  43 of them door walks. The least error is −15.1 ms against
  ±16.7 ms. The crowd's four cell groups hold no frame of B's; their clock, replayed from B's
  message log, is within −0.6 to 0.9 ms of the true offset.
- **No comparison of y9.8's family is worse than W2.** The smallest Holm-adjusted p of the twelve
  is 0.6324; worse is below 0.05.
- **The first pixel is within y9.8's bound with the door rows left out,** as the operator ruled
  the bound is read: the largest lower end is 0.2 ms against 5 ms. With every
  row in, the lower ends are 44.1 to 81.8 ms: the door walk's first pixel is
  183.6 to 239.5 ms later than W2's a pool, which the operator's ruling attributes to y9.2's
  arrival dating.
- **y9.1's rig bound holds:** B's last frame of the walker is off the door tile in no walk of the
  `door:*` rows (672 walks with a last frame; W2 567 of 672).
- **y9.2's rig bound holds:** the arrival stand is under 50 ms in 200 of 200 door walks on each
  even link and rate (W2: none of 200).
- **Costs on record.**
  - B6 is not met in six cells at 60 Hz ("The rows against their bounds"): the press on the
    100 ms and 150 ms links (on 150 ms over W2's), the switch on 150 ms, which W2 met, and the
    door walk on the three even links (on 100 ms over W2's).
  - The door walk on the uneven links at 60 Hz draws 2.79 points more of its moves compressed
    than W2's (one-sided p 0.0019), a measure outside y9.8's family ("Against the A/B night's
    W2").
  - Recoils with 250 ms each way are 1.08 and 0.99 per 100 stops over W2's at the point
    estimate, with intervals that include zero.
  - After a switch the clock is back within a frame at 17.0 to 17.1 s, where W2's was by
    16.1 s. Onto an uneven link the offset then reads ahead and `Delta` rises with it, to within
    0.05 ms of y2.15's bound in one cell ("The clock").
  - The clock's least error is 1.6 ms inside the 60 Hz bound.

### The night

Measured from 2026-12-21 17:28 to 2026-12-22 00:25 UTC (6 h 57 min) at commit `adf269f2`, run
directory `20261221T172813-adf269f2` (kept outside the repository).

- **The plan.** The runner's own: 94 cell groups, 250 cells (a row, a link and a frame rate). The
  night was started with no `--against`; the runner's plan gives each walk the seed, link traces
  and key phases the A/B night's has, and the comparison refuses a pair that is not the same walk
  in both nights (`docs/net-experiment.md`, "Against an earlier night"). The record with the
  comparison was written after the night, by the commit the night ran on:
  `just net-experiment record --run-dir <this night> --against <the A/B night>:W2`; its
  resampling is seeded by the run's id.
- **Walks counted.** 10,524 walk records: 9,484 walks outside the crowd and
  1,040 records of the crowd's undelayed walkers. W2 has 10,515 by the
  same count ("The A/B night: three renderers on the rig's rows", "Walks counted").
- **Lanes.** 4, by `--lanes` (`lanesSource`: `operator (--lanes)`), the A/B night's count, on
  CPUs 20 to 31, three a lane.
- **Cells, walks and rows.** No cell failed or was run again (every row is of attempt 1), no walk was
  aborted and no page reloaded; no measure of any walk is flagged and no cell is missing. Every
  row that has a `Delta` in B replayed it from B's message log within the runner's tolerance
  (`delta_replay_ok`, 9,554 of 10,966 rows, warm-ups included); the crowd's rows and the bursts'
  have none. 16 walks of the tap-turn followed by a tap (x2.3) at 60 Hz went off plan and are not
  counted (7 on the local link, 3 on 100 ms, 6 on 150 ms). 3 counted walks had a long frame in B.

### The clock

y9.10's bound: "hold the clock within one frame of the true offset less the link's fixed one-way
delay (y2.20's bound) in every frame of every counted walk of every cell after 64 samples, the
uneven links at 60 Hz and the door walks included, and from 20 s after a delay switch".

As computed:

- **The frames.** B's frames of every counted walk of every row but the crowd: 90 of the 94
  cell groups. A crowd's frames lines hold no frame of B's, so on its four cell groups y9.10 is
  read from a replay ("The crowd" below).
- **The error** of a frame is the clock column B's page recorded in it (the clock's offset less
  `Date.now() − performance.now()`, read in that frame) plus the link's fixed one-way delay (0,
  100, 150 and 250 ms, and 40 and 20 ms on the uneven links), as in "`Delta` and the clock
  (y2.15, y2.20)". The bound is one frame interval, 16.7 ms at 60 Hz and 33.3 ms at 30 Hz.
- **"After 64 samples."** The page does not record its clock's sample count. B's message log of
  the cell (`ws/<cell>.jsonl`) is offered to `ServerClock` in arrival order, the changes that had
  arrived by each frame, and a frame is held to the bound once that clock holds 64 samples.
  11,235 frames come before it.
- **"From 20 s after a delay switch."** A switch cell's delay goes on at its first counted walk;
  that instant is the walk's first keydown less its row's `since_switch_ms`. 6,428
  frames after the 64th sample are within 20 s of it.
- **Walks.** Of 9,484 counted walks, 9,170 have a frame held to the bound.
  The other 314: the 192 burst walks of the door and encounter rows, which have no
  frame of B's; 101 walks all of whose frames come before the 64th sample (86 of x2.3, 10 presses
  and 5 of the `door:*` rows); and the 21 walks of the switch cells that end within 20 s of the
  switch.

Cells whose delay is on before the join. `Delta` is beside y2.15's bound: "hold `Delta` at or
under one frame plus 5 ms on the local, 100 ms and 150 ms links, 90 ms on the 40–120 ms link and
130 ms on the 20–140 ms link, AND after a delay switch (`wr261204-p.9`'s arm) SHALL bring it back
within them by 35 s after the switch".

| Added delay each way | Rate | Walks | Frames | Clock: least | most | Bound | Frames beyond it | Walks beyond it | The door walk's 200 walks: least to most | The A/B night's W2: walks beyond it | y9.10 | `Delta`: largest | y2.15's bound | y2.15 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| none | 60 Hz | 1,282 | 389,629 | −3.2 ms | 3.4 ms | ±16.7 ms | 0 | 0 of 1,282 | −1.0 ms to 3.1 ms | 0 of 1,278 | met | 19.3 ms | ≤ 21.7 ms | met |
| none | 30 Hz | 1,284 | 198,378 | −2.9 ms | 3.8 ms | ±33.3 ms | 0 | 0 of 1,284 | −1.3 ms to 3.8 ms | 0 of 1,284 | met | 33.9 ms | ≤ 38.3 ms | met |
| 100 ms | 60 Hz | 785 | 175,190 | −3.4 ms | 2.8 ms | ±16.7 ms | 0 | 0 of 785 | −1.6 ms to 2.8 ms | 0 of 781 | met | 17.1 ms | ≤ 21.7 ms | met |
| 100 ms | 30 Hz | 792 | 90,907 | −3.6 ms | 3.0 ms | ±33.3 ms | 0 | 0 of 792 | −1.5 ms to 3.0 ms | 0 of 791 | met | 33.7 ms | ≤ 38.3 ms | met |
| 150 ms | 60 Hz | 783 | 179,405 | −3.4 ms | 3.1 ms | ±16.7 ms | 0 | 0 of 783 | −1.9 ms to 3.1 ms | 0 of 784 | met | 17.1 ms | ≤ 21.7 ms | met |
| 150 ms | 30 Hz | 785 | 92,636 | −3.1 ms | 2.7 ms | ±33.3 ms | 0 | 0 of 785 | −1.4 ms to 2.5 ms | 0 of 786 | met | 33.7 ms | ≤ 38.3 ms | met |
| 250 ms | 60 Hz | 552 | 143,568 | −3.1 ms | 3.2 ms | ±16.7 ms | 0 | 0 of 552 | −1.4 ms to 3.2 ms | 0 of 552 | met | 17.2 ms | reported | — |
| 250 ms | 30 Hz | 552 | 73,731 | −2.7 ms | 3.6 ms | ±33.3 ms | 0 | 0 of 552 | −1.7 ms to 3.6 ms | 0 of 552 | met | 33.5 ms | reported | — |
| 40 to 120 ms | 60 Hz | 554 | 120,469 | −9.2 ms | 1.0 ms | ±16.7 ms | 0 | 0 of 554 | −6.4 ms to 1.0 ms | 11 of 554, 10 door walks | met | 85.9 ms | ≤ 90.0 ms | met |
| 40 to 120 ms | 30 Hz | 554 | 60,979 | −10.3 ms | 0.7 ms | ±33.3 ms | 0 | 0 of 554 | −7.3 ms to 0.7 ms | 0 of 553 | met | 85.2 ms | ≤ 90.0 ms | met |
| 20 to 140 ms | 60 Hz | 554 | 120,938 | −15.1 ms | 1.3 ms | ±16.7 ms | 0 | 0 of 554 | −12.3 ms to 1.3 ms | 46 of 554, 32 door walks | met | 122.4 ms | ≤ 130.0 ms | met |
| 20 to 140 ms | 30 Hz | 554 | 61,306 | −12.6 ms | 0.8 ms | ±33.3 ms | 0 | 0 of 554 | −7.1 ms to 0.8 ms | 1 of 554, 1 door walk | met | 123.2 ms | ≤ 130.0 ms | met |

After the switch ("within a frame from" is the time after the switch from which every later frame
is within the bound; `Delta` is read from 35 s after it, as y2.15 reads it):

| Added delay each way | Rate | Clock within a frame from | Walks from 20 s | Frames from 20 s | Least from 20 s | Most from 20 s | Bound | Walks beyond it | y9.10 | `Delta`: largest from 35 s | y2.15's bound | y2.15 | The A/B night's W2: clock within a frame from | `Delta`: largest from 35 s |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 100 ms | 60 Hz | 17.1 s | 18 | 6,180 | −5.0 ms | 1.1 ms | ±16.7 ms | 0 of 18 | met | 16.90 ms | ≤ 21.67 ms | met | 15.1 s | 17.00 ms |
| 100 ms | 30 Hz | 17.1 s | 17 | 3,092 | −3.2 ms | 1.5 ms | ±33.3 ms | 0 of 17 | met | 33.60 ms | ≤ 38.33 ms | met | 15.2 s | 33.50 ms |
| 150 ms | 60 Hz | 17.1 s | 18 | 6,311 | −5.0 ms | 2.8 ms | ±16.7 ms | 0 of 18 | met | 16.90 ms | ≤ 21.67 ms | met | 15.7 s | 17.10 ms |
| 150 ms | 30 Hz | 17.1 s | 18 | 3,169 | −3.5 ms | 1.1 ms | ±33.3 ms | 0 of 18 | met | 33.50 ms | ≤ 38.33 ms | met | 16.1 s | 33.50 ms |
| 40 to 120 ms | 60 Hz | 17.0 s | 17 | 6,125 | −12.6 ms | 8.4 ms | ±16.7 ms | 0 of 17 | met | 85.10 ms | ≤ 90.00 ms | met | 15.1 s | 79.30 ms |
| 40 to 120 ms | 30 Hz | 17.1 s | 17 | 3,096 | −8.4 ms | 8.4 ms | ±33.3 ms | 0 of 17 | met | 89.95 ms | ≤ 90.00 ms | met | 15.0 s | 77.50 ms |
| 20 to 140 ms | 60 Hz | 17.1 s | 17 | 6,128 | −7.0 ms | 9.8 ms | ±16.7 ms | 0 of 17 | met | 128.30 ms | ≤ 130.00 ms | met | 14.9 s | 117.80 ms |
| 20 to 140 ms | 30 Hz | 0.0 s | 17 | 3,097 | −6.1 ms | 9.7 ms | ±33.3 ms | 0 of 17 | met | 123.82 ms | ≤ 130.00 ms | met | 0.0 s | 115.80 ms |

- No walk has a frame beyond the bound, in any of the 90 cell groups. The least error is −15.1 ms (a walk
  with a turn on 20 to 140 ms at 60 Hz), 1.6 ms inside the bound; the replay of
  the A/B night's logs gave −13.2 ms on that link and rate at the socket's arrival time ("The
  night's logs replayed"), and this figure is at the page's.
- The same count on the A/B night's W2 gives the walks "`Delta` and the clock (y2.15, y2.20)"
  records beyond the bound: 11 and 46 on the uneven links at 60 Hz and 1 on 20 to 140 ms at
  30 Hz, 10, 32 and 1 of them door walks.
- After a switch the clock is within a frame from 17.0 to 17.1 s, when the 17 s window has
  dropped the rows from before it; on 20 to 140 ms at 30 Hz it never leaves the bound. W2 by
  this count: 14.9 to 16.1 s ("`Delta` and the clock (y2.15, y2.20)" reads 14.8 s in the one
  cell this count reads 14.9 s).
- After a switch onto an uneven link the offset reads ahead of the true offset less the fixed
  delay, by up to 9.8 ms from 20 s: the 60 s best is from before the switch ("The
  night's logs replayed" has up to 10.2 ms). `Delta` rises with it: from 35 s after the switch
  its largest is 89.95 ms on 40 to 120 ms at 30 Hz against y2.15's 90 ms, and
  128.30 ms on 20 to 140 ms at 60 Hz against 130 ms (W2: 77.50 and 117.80 ms). That
  margin is the offset reading ahead after a switch, not a remote drawn later: the render time
  is the server-time estimate less `Delta`, so what the offset is ahead by, `Delta` gives back.
- **The crowd.** B's message log of each of its four cell groups is offered to `ServerClock` at
  the socket's arrival time, and the offset is read at every arrival from the first counted walk
  on. The arrival and the stamp are both on the wall clock and B's link is the local one, so the
  error is the offset itself. No read is beyond a frame. This is the replay's figure, not the
  page's: the page takes a row 0.3 to 1.1 ms later at the median ("The night's logs replayed").

| Row | Rate | Walks | Reads | Clock: least | most | Bound | Reads beyond it |
|---|---|---|---|---|---|---|---|
| crowd of 1 | 60 Hz | 20 | 3,037 | −0.2 ms | 0.9 ms | ±16.7 ms | 0 |
| crowd of 1 | 30 Hz | 20 | 3,022 | −0.5 ms | 0.1 ms | ±33.3 ms | 0 |
| crowd of 3 | 60 Hz | 20 | 3,068 | −0.1 ms | 0.6 ms | ±16.7 ms | 0 |
| crowd of 3 | 30 Hz | 20 | 3,071 | −0.6 ms | −0.3 ms | ±33.3 ms | 0 |

### Against the A/B night's W2

y9.8's bound: "be worse in no comparison of the family `excess_stand` and `recoils_3px` × the
even, uneven and c250 pools × 60 and 30 Hz (worse: Holm-adjusted one-sided p below 0.05, as
z1.10's (c)); have each pool's and rate's paired first-pixel interval's lower end at most (the
chosen `INTERP_FLAT_BUFFER_MS` − 20) + 5 ms; and hold y9.1's and y9.2's rig bounds". The buffer is
20 ms, so the first-pixel bound is 5 ms. y11.2 reads the first-pixel bound with "the `door-walk`
row and every `door:*` row left out (operator ruling, monster-realm#1061, 2026-12-21: their
first-pixel change is recorded apart and attributed to y9.2's arrival dating, never read as a
regression nor a kill-criterion revert; the rows keep their raw values)".

The family, from the record (`against.comparisons`: this night less W2 over the pairs with a value
in both nights, 10,000 resamples of whole walks within each cell; `excess_stand` is extra
stand-stills a walk and `recoils_3px` is per 100 stops):

| Measure | Added delay each way | Rate | Pairs | This night less W2 | 95 % interval | One-sided p | Holm-adjusted p | Worse (below 0.05) |
|---|---|---|---|---|---|---|---|---|
| `excess_stand` | none, 100 ms, 150 ms | 60 Hz | 3,322 | 0.0006 a walk | 0.0000 to 0.0015 a walk | 0.1297 | 1.0000 | no |
| `excess_stand` | none, 100 ms, 150 ms | 30 Hz | 3,322 | 0.0006 a walk | 0.0000 to 0.0015 a walk | 0.1196 | 1.0000 | no |
| `excess_stand` | 40 to 120 ms, 20 to 140 ms | 60 Hz | 1,148 | 0.0017 a walk | −0.0078 to 0.0113 a walk | 0.3953 | 1.0000 | no |
| `excess_stand` | 40 to 120 ms, 20 to 140 ms | 30 Hz | 1,148 | 0.0061 a walk | −0.0078 to 0.0209 a walk | 0.2225 | 1.0000 | no |
| `excess_stand` | 250 ms | 60 Hz | 554 | 0.0000 a walk | 0.0000 to 0.0000 a walk | 1.0000 | 1.0000 | no |
| `excess_stand` | 250 ms | 30 Hz | 554 | 0.0000 a walk | 0.0000 to 0.0000 a walk | 1.0000 | 1.0000 | no |
| `recoils_3px` | none, 100 ms, 150 ms | 60 Hz | 3,445 | 0.00 per 100 | 0.00 to 0.00 per 100 | 1.0000 | 1.0000 | no |
| `recoils_3px` | none, 100 ms, 150 ms | 30 Hz | 3,472 | 0.00 per 100 | 0.00 to 0.00 per 100 | 1.0000 | 1.0000 | no |
| `recoils_3px` | 40 to 120 ms, 20 to 140 ms | 60 Hz | 1,148 | 0.00 per 100 | 0.00 to 0.00 per 100 | 1.0000 | 1.0000 | no |
| `recoils_3px` | 40 to 120 ms, 20 to 140 ms | 30 Hz | 1,148 | 0.26 per 100 | 0.00 to 0.61 per 100 | 0.0527 | 0.6324 | no |
| `recoils_3px` | 250 ms | 60 Hz | 554 | 1.08 per 100 | −0.45 to 2.62 per 100 | 0.0903 | 0.9933 | no |
| `recoils_3px` | 250 ms | 30 Hz | 554 | 0.99 per 100 | −0.45 to 2.53 per 100 | 0.1060 | 1.0000 | no |

- No comparison is worse. The smallest Holm-adjusted p is 0.6324 (`recoils_3px` on
  the uneven links at 30 Hz, 0.0527 before the adjustment).

The first pixel. "Door rows left out" is the same comparison (`compareNights`, the run's seed)
over the scheduled cells without the door walk's and the `door:*` rows'; "every row" is the
record's own:

| Added delay each way | Rate | Door rows left out: pairs | this night less W2 | 95 % interval | Its lower end | Bound | y9.8 | Every row: pairs | this night less W2 | 95 % interval |
|---|---|---|---|---|---|---|---|---|---|---|
| none, 100 ms, 150 ms | 60 Hz | 2,157 | −1.5 ms | −1.8 ms to −1.2 ms | −1.8 ms | ≤ 5 ms | met | 2,925 | 44.3 ms | 44.1 ms to 44.6 ms |
| none, 100 ms, 150 ms | 30 Hz | 2,184 | −1.2 ms | −1.7 ms to −0.7 ms | −1.7 ms | ≤ 5 ms | met | 2,952 | 47.3 ms | 46.8 ms to 47.7 ms |
| 40 to 120 ms, 20 to 140 ms | 60 Hz | 636 | −0.1 ms | −0.7 ms to 0.4 ms | −0.7 ms | ≤ 5 ms | met | 1,148 | 83.4 ms | 81.8 ms to 84.9 ms |
| 40 to 120 ms, 20 to 140 ms | 30 Hz | 636 | 1.0 ms | 0.2 ms to 1.9 ms | 0.2 ms | ≤ 5 ms | met | 1,148 | 83.1 ms | 81.5 ms to 84.7 ms |
| 250 ms | 60 Hz | 298 | −1.0 ms | −1.7 ms to −0.3 ms | −1.7 ms | ≤ 5 ms | met | 554 | 65.6 ms | 65.2 ms to 66.1 ms |
| 250 ms | 30 Hz | 298 | −1.0 ms | −2.4 ms to 0.3 ms | −2.4 ms | ≤ 5 ms | met | 554 | 71.4 ms | 70.6 ms to 72.2 ms |

The door rows apart, and the door walk a cell (a cell's mean first pixel in each night, and B's
stand on the arrival tile less A's own):

| Added delay each way | Rate | The door walk: pairs | this night less W2 | 95 % interval | The `door:*` rows: pairs | this night less W2 | 95 % interval |
|---|---|---|---|---|---|---|---|
| none, 100 ms, 150 ms | 60 Hz | 600 | 221.8 ms | 221.2 ms to 222.4 ms | 168 | −1.1 ms | −2.0 ms to −0.2 ms |
| none, 100 ms, 150 ms | 30 Hz | 600 | 237.9 ms | 236.6 ms to 239.2 ms | 168 | −3.5 ms | −5.7 ms to −1.1 ms |
| 40 to 120 ms, 20 to 140 ms | 60 Hz | 400 | 239.5 ms | 235.2 ms to 243.8 ms | 112 | −0.2 ms | −1.4 ms to 1.1 ms |
| 40 to 120 ms, 20 to 140 ms | 30 Hz | 400 | 236.9 ms | 232.6 ms to 241.0 ms | 112 | 0.3 ms | −1.9 ms to 2.6 ms |
| 250 ms | 60 Hz | 200 | 183.6 ms | 183.2 ms to 184.0 ms | 56 | −1.4 ms | −3.0 ms to 0.2 ms |
| 250 ms | 30 Hz | 200 | 199.9 ms | 199.7 ms to 200.1 ms | 56 | −2.1 ms | −4.3 ms to 0.2 ms |

| Added delay each way | Rate | Pairs | First pixel, mean: W2 | this night | This night less W2, paired | Arrival stand less A's, median: W2 | this night |
|---|---|---|---|---|---|---|---|
| none | 60 Hz | 200 | 1225.0 ms | 1445.3 ms | 220.3 ms | 216.9 ms | 0.3 ms |
| none | 30 Hz | 200 | 1232.7 ms | 1469.1 ms | 236.4 ms | 233.6 ms | −0.1 ms |
| 100 ms | 60 Hz | 200 | 1424.1 ms | 1646.8 ms | 222.7 ms | 217.0 ms | 0.2 ms |
| 100 ms | 30 Hz | 200 | 1434.0 ms | 1671.5 ms | 237.5 ms | 233.6 ms | 0.1 ms |
| 150 ms | 60 Hz | 200 | 1524.4 ms | 1746.9 ms | 222.5 ms | 217.2 ms | 0.1 ms |
| 150 ms | 30 Hz | 200 | 1531.9 ms | 1771.7 ms | 239.8 ms | 233.6 ms | −0.4 ms |
| 250 ms | 60 Hz | 200 | 1957.4 ms | 2141.0 ms | 183.6 ms | 217.0 ms | 33.7 ms |
| 250 ms | 30 Hz | 200 | 2000.2 ms | 2200.1 ms | 199.9 ms | 233.6 ms | 33.5 ms |
| 40 to 120 ms | 60 Hz | 200 | 1391.9 ms | 1634.6 ms | 242.7 ms | 249.6 ms | 0.3 ms |
| 40 to 120 ms | 30 Hz | 200 | 1409.6 ms | 1643.9 ms | 234.3 ms | 233.4 ms | 0.2 ms |
| 20 to 140 ms | 60 Hz | 200 | 1442.4 ms | 1678.6 ms | 236.2 ms | 250.6 ms | 16.6 ms |
| 20 to 140 ms | 30 Hz | 200 | 1456.1 ms | 1695.5 ms | 239.5 ms | 233.5 ms | 0.3 ms |

- With the door rows left out every lower end is within the bound, the largest
  0.2 ms (the uneven links at 30 Hz, where the interval is above zero by that
  much).
- The door walk's first pixel is 183.6 to 239.5 ms later than W2's a pool, and the `door:*`
  rows' is level with or earlier than W2's. W2 placed the walker on the arrival tile on receipt
  and drew it standing there 217 to 251 ms longer than the walker's own screen did; this build
  draws it there when its door step ends (y9.2), and on the even links that stand is level with
  the walker's own ("The door"). The operator's ruling attributes the door walk's change to that
  dating; no measurement here separates it from the rest of the door walk.

The compressed share, which is not in y9.8's family (points are percentage points of a walk's
straight moves):

| Added delay each way | Rate | Every row: pairs | this night less W2 | 95 % interval | one-sided p | Door rows left out: pairs | this night less W2 | 95 % interval | one-sided p | The door walk: pairs | this night less W2 | 95 % interval | one-sided p |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| none, 100 ms, 150 ms | 60 Hz | 2,014 | 0.07 points | −0.31 to 0.45 points | 0.3512 | 1,390 | −0.05 points | −0.25 to 0.13 points | 0.7101 | 600 | 0.42 points | −0.81 to 1.64 points | 0.2514 |
| none, 100 ms, 150 ms | 30 Hz | 2,014 | −0.29 points | −0.55 to −0.02 points | 0.9845 | 1,390 | −0.19 points | −0.38 to −0.01 points | 0.9800 | 600 | −0.56 points | −1.31 to 0.19 points | 0.9325 |
| 40 to 120 ms, 20 to 140 ms | 60 Hz | 956 | 1.17 points | 0.33 to 2.05 points | 0.0032 | 540 | −0.02 points | −0.65 to 0.59 points | 0.5230 | 400 | 2.79 points | 0.92 to 4.75 points | 0.0019 |
| 40 to 120 ms, 20 to 140 ms | 30 Hz | 956 | 0.15 points | −1.03 to 1.35 points | 0.4015 | 540 | 0.26 points | −0.85 to 1.39 points | 0.3220 | 400 | −0.17 points | −2.54 to 2.21 points | 0.5573 |
| 250 ms | 60 Hz | 458 | 0.09 points | −0.91 to 1.02 points | 0.4301 | 250 | −0.37 points | −1.27 to 0.15 points | 0.7589 | 200 | 0.67 points | −1.33 to 2.58 points | 0.2655 |
| 250 ms | 30 Hz | 458 | −0.15 points | −1.63 to 1.39 points | 0.5799 | 250 | 0.35 points | −0.84 to 1.67 points | 0.3036 | 200 | −0.67 points | −3.75 to 2.42 points | 0.6775 |

- On the uneven links at 60 Hz the share is 1.17 points higher than W2's over every row. With
  the door rows left out the difference is −0.02 points, and the door walk's own is 2.79 points
  over its 400 pairs (one-sided p 0.0019). The other pools and rates have intervals over every
  row that include zero or lie below it.

The record's other measures:

| Measure | Added delay each way | Rate | Pairs | This night less W2 | 95 % interval | One-sided p |
|---|---|---|---|---|---|---|
| `off_tile` | none, 100 ms, 150 ms | 60 Hz | 2,925 | −0.049 | −0.049 to −0.049 | 1.0000 |
| `off_tile` | none, 100 ms, 150 ms | 30 Hz | 2,952 | −0.049 | −0.049 to −0.049 | 1.0000 |
| `off_tile` | 40 to 120 ms, 20 to 140 ms | 60 Hz | 1,148 | −0.081 | −0.084 to −0.078 | 1.0000 |
| `off_tile` | 40 to 120 ms, 20 to 140 ms | 30 Hz | 1,148 | −0.080 | −0.083 to −0.077 | 1.0000 |
| `off_tile` | 250 ms | 60 Hz | 554 | −0.087 | −0.087 to −0.087 | 1.0000 |
| `off_tile` | 250 ms | 30 Hz | 554 | −0.083 | −0.087 to −0.078 | 1.0000 |
| `lead_outside` | none, 100 ms, 150 ms | 60 Hz | 960 | 0.000 | 0.000 to 0.000 | 1.0000 |
| `lead_outside` | none, 100 ms, 150 ms | 30 Hz | 960 | 0.000 | 0.000 to 0.000 | 1.0000 |
| `lead_outside` | 40 to 120 ms, 20 to 140 ms | 60 Hz | 640 | 0.000 | 0.000 to 0.000 | 1.0000 |
| `lead_outside` | 40 to 120 ms, 20 to 140 ms | 30 Hz | 640 | 0.000 | 0.000 to 0.000 | 1.0000 |
| `lead_outside` | 250 ms | 60 Hz | 320 | 0.000 | 0.000 to 0.000 | 1.0000 |
| `lead_outside` | 250 ms | 30 Hz | 320 | 0.000 | 0.000 to 0.000 | 1.0000 |
| `withdraw_px` | none, 100 ms, 150 ms | 60 Hz | 500 | 0.000 | 0.000 to 0.000 | 1.0000 |
| `withdraw_px` | none, 100 ms, 150 ms | 30 Hz | 500 | 0.000 | 0.000 to 0.000 | 1.0000 |
| `withdraw_start_ms` | none, 100 ms, 150 ms | 60 Hz | 200 | −1.095 | −7.101 to 4.709 | 0.6430 |
| `withdraw_start_ms` | none, 100 ms, 150 ms | 30 Hz | 200 | 3.840 | −3.662 to 11.388 | 0.1544 |

- `off_tile` is lower by the `door:*` rows ("The door"). Of the record's 1,158 cell
  measures (`per_cell_paired`), 390 have a pair that differs or a walk in one
  night only. x2.3 at 60 Hz has walks counted in one night only (11 in this night,
  2 in W2): a tap-turn that goes off plan is not counted.

### The door

y9.1's rig bound: "the rig's door rows, 8 walks a kind, the door walk aside: B's last frame of the
walker off the door tile in no walk, on each link and frame rate". `off_tile` on a `door:*` row is
1 when B's last frame of the walker is 1 px or more off the door tile
(`docs/net-experiment.md`, "The door, encounter and tap rows"). Seven kinds a cell have a last
frame, 56 walks; the burst kind's 8 walks have no frame of B's. W2's column is its rows as that
night recorded them.

| Added delay each way | Rate | Walks of the `door:*` rows with a last frame | Off the door tile | y9.1's bound | y9.1 | The A/B night's W2: off the door tile | The door walk: off its end tile |
|---|---|---|---|---|---|---|---|
| none | 60 Hz | 56 of 64 | 0 | no walk | met | 48 of 56 | 0 of 200 |
| none | 30 Hz | 56 of 64 | 0 | no walk | met | 48 of 56 | 0 of 200 |
| 100 ms | 60 Hz | 56 of 64 | 0 | no walk | met | 48 of 56 | 0 of 200 |
| 100 ms | 30 Hz | 56 of 64 | 0 | no walk | met | 48 of 56 | 0 of 200 |
| 150 ms | 60 Hz | 56 of 64 | 0 | no walk | met | 48 of 56 | 0 of 200 |
| 150 ms | 30 Hz | 56 of 64 | 0 | no walk | met | 48 of 56 | 0 of 200 |
| 250 ms | 60 Hz | 56 of 64 | 0 | no walk | met | 48 of 56 | 0 of 200 |
| 250 ms | 30 Hz | 56 of 64 | 0 | no walk | met | 46 of 56 | 0 of 200 |
| 40 to 120 ms | 60 Hz | 56 of 64 | 0 | no walk | met | 47 of 56 | 0 of 200 |
| 40 to 120 ms | 30 Hz | 56 of 64 | 0 | no walk | met | 47 of 56 | 0 of 200 |
| 20 to 140 ms | 60 Hz | 56 of 64 | 0 | no walk | met | 46 of 56 | 0 of 200 |
| 20 to 140 ms | 30 Hz | 56 of 64 | 0 | no walk | met | 45 of 56 | 0 of 200 |

- No walk of the `door:*` rows ends off the door tile in B: 0 of 672, on every link and
  rate. W2 has 567 of 672: it dropped the walker on receipt of the zone
  change ("A door crossing on a watcher's screen").

y9.2's rig bound: "the rig's door walk: `arrival_stand_ms`, y9.5, under 50 ms in at least 97 walks
in 100 on each even link and frame rate, recorded on the others". `arrival_stand_ms` is B's stand
on the tile the walker enters B's zone on, less A's own stand there; W2's is its walks measured
again from their frames.

| Added delay each way | Rate | Walks | Under 50 ms | Share | y9.2's bound | y9.2 | Median | The A/B night's W2: under 50 ms | median |
|---|---|---|---|---|---|---|---|---|---|
| none | 60 Hz | 200 | 200 of 200 | 100.0 % | ≥ 97 in 100 | met | 0.3 ms | 0 of 200 | 216.9 ms |
| none | 30 Hz | 200 | 200 of 200 | 100.0 % | ≥ 97 in 100 | met | −0.1 ms | 0 of 200 | 233.6 ms |
| 100 ms | 60 Hz | 200 | 200 of 200 | 100.0 % | ≥ 97 in 100 | met | 0.2 ms | 0 of 200 | 217.0 ms |
| 100 ms | 30 Hz | 200 | 200 of 200 | 100.0 % | ≥ 97 in 100 | met | 0.1 ms | 0 of 200 | 233.6 ms |
| 150 ms | 60 Hz | 200 | 200 of 200 | 100.0 % | ≥ 97 in 100 | met | 0.1 ms | 0 of 200 | 217.2 ms |
| 150 ms | 30 Hz | 200 | 200 of 200 | 100.0 % | ≥ 97 in 100 | met | −0.4 ms | 0 of 200 | 233.6 ms |
| 250 ms | 60 Hz | 200 | 146 of 200 | 73.0 % | recorded | — | 33.7 ms | 0 of 200 | 217.0 ms |
| 250 ms | 30 Hz | 200 | 143 of 200 | 71.5 % | recorded | — | 33.5 ms | 0 of 200 | 233.6 ms |
| 40 to 120 ms | 60 Hz | 200 | 191 of 200 | 95.5 % | recorded | — | 0.3 ms | 0 of 200 | 249.6 ms |
| 40 to 120 ms | 30 Hz | 200 | 190 of 200 | 95.0 % | recorded | — | 0.2 ms | 0 of 200 | 233.4 ms |
| 20 to 140 ms | 60 Hz | 200 | 159 of 200 | 79.5 % | recorded | — | 16.6 ms | 0 of 200 | 250.6 ms |
| 20 to 140 ms | 30 Hz | 200 | 164 of 200 | 82.0 % | recorded | — | 0.3 ms | 0 of 200 | 233.5 ms |

- On each even link and rate every door walk is under 50 ms, with a median within 0.4 ms of A's
  own stand.
- On the other links, recorded: 190 and 191 of 200 on 40 to 120 ms, 159 and 164 on 20 to 140 ms,
  and 146 and 143 with 250 ms each way, where the median is 33.5 to 33.7 ms.

### The rows against their bounds

B1 to B8 (`docs/net-experiment.md`, "The bound checks"), each cell's figure as the record lists
it, beside W2's measured again from its frames:

| Check | Measure | Cells | Met | Not met | With no value | Values, least to largest | The A/B night's W2 |
|---|---|---|---|---|---|---|---|
| B1 | `excess_stand` | 22 | 22 | 0 | 0 | 0.00 % to 0.00 % | 22 met, 0 not, 0 with no value |
| B2 | `excess_stand` | 2 | 2 | 0 | 0 | 0.00 to 0.00 | 2 met, 0 not, 0 with no value |
| B3 | `withdraw_px` | 2 | 2 | 0 | 0 | 0.00 to 0.00 | 2 met, 0 not, 0 with no value |
| B4 | `withdraw_px` | 4 | 4 | 0 | 0 | 32.0 px to 32.0 px | 4 met, 0 not, 0 with no value |
| B5 | `withdraw_start_ms` | 4 | 4 | 0 | 0 | 2184.6 ms to 2199.2 ms | 4 met, 0 not, 0 with no value |
| B6 | `compressed_share` | 34 | 22 | 6 | 6 | 0.00 % to 6.00 % | 22 met, 6 not, 6 with no value |
| B7 | `excess_stand` | 4 | 4 | 0 | 0 | 0.00 % to 0.00 % | 4 met, 0 not, 0 with no value |
| B8 | `recoils_3px` | 4 | 4 | 0 | 0 | 0.00 to 0.00 | 4 met, 0 not, 0 with no value |

The checks not met:

| Check | Row | Added delay each way | Rate | Walks | This night | Bound | The A/B night's W2 | W2 met it |
|---|---|---|---|---|---|---|---|---|
| B6 | press | 100 ms | 60 Hz | 50 | 4.00 % | ≤ 2.00 % | 5.00 % | no |
| B6 | press | 150 ms | 60 Hz | 50 | 6.00 % | ≤ 2.00 % | 5.00 % | no |
| B6 | switch | 150 ms | 60 Hz | 20 | 2.17 % | ≤ 2.00 % | 1.25 % | yes |
| B6 | door-walk | none | 60 Hz | 200 | 2.42 % | ≤ 2.00 % | 3.58 % | no |
| B6 | door-walk | 100 ms | 60 Hz | 200 | 5.75 % | ≤ 2.00 % | 2.75 % | no |
| B6 | door-walk | 150 ms | 60 Hz | 200 | 3.33 % | ≤ 2.00 % | 3.92 % | no |

- **B6 on the press at 60 Hz** is met on the local link (2 %; W2 4 %) and not met on the 100 ms
  and 150 ms links (4 and 6 %; W2 5 and 5 %). The operator ruled the watcher on with it not met
  (`docs/DECISIONS.md`, "The watcher").
- **B6 on the door walk at 60 Hz** is not met on the three even links, as in W2; on 100 ms the
  share is 5.75 % where W2's is 2.75 %, and on the local and 150 ms links it is below W2's.
- **B6 on the switch at 60 Hz** is not met on 150 ms (2.17 % of 20 walks' moves; W2 1.25 %).
- x2.3's six cells have no value in either night: a tap-turn followed by a tap draws no straight
  move.

### Limits on record

- One night on one machine, a day after the night it is paired with. The two nights' walks are
  the same walks, but they did not run interleaved, as the A/B night's arms did.
- No command of the runner computes the clock's check, or leaves the door rows out of a
  comparison. Both are computed from the run directory by a script kept with the harness slice's
  gate files (`night-check.mjs`), which calls this repository's `ServerClock`, `countedRows`,
  `rescoreRows` and `compareNights` by the rules given above.
- The 64-sample count is replayed at the socket's arrival time. The page takes a row up to a
  frame later, so a cell's first frame held to the bound can be one frame early.
- The door walk's first pixel is left out of y9.8's bound by the operator's ruling, not by a
  measurement that separates the arrival dating from everything else in the door walk.
- y9.10's "every cell" is read on the pages' own frames in 90 of the 94 cell groups, and on a
  replay at the socket's arrival time in the crowd's four.
- The rig walks no remote out of a zone other than by a door. A departure that is no warp (a
  whiteout's return, a reconnect elsewhere, a sign-out) is covered by unit tests and by no row
  of this night ("Not measured"). This night's build sent it to the client only as a delete; a
  build of protocol 15 dates it by the server's leave event ("A zone change").
  `client/e2e/remote-door.spec.ts` covers a door crossing seen by a watcher that holds only the
  zone left.
- The watcher's values are the A/B night's, a 20 ms buffer among them. Candidate values are
  scored offline ("The replay and the candidate values"); the 80 ms buffer has a night of its
  own ("The 80 ms buffer").

## The replay and the candidate values

`just net-replay` (`docs/net-experiment.md`, "Replaying a night") draws a night's recorded walks
again through the watcher, at the values the night ran and at candidates. It rebuilds four of
the plan's row kinds, `press`, `turn`, `switch` and `x2.3`: 3,444 of the confirmation night's
10,966 rows and 3,435 of the A/B night's W2 rows. The figures below are of those walks only.

### How nearly a night is reproduced

At the values the nights ran (a 20 ms buffer, `compress` 0.9), by pool of links and frame rate,
recorded / replayed:

`20261221T172813-adf269f2` (the confirmation night):

| pool, rate | walks | recoils_3px | overshoot share | excess_stand | compressed share | first px ms |
|---|---|---|---|---|---|---|
| even 60 Hz | 924 | 0.00 / 0.00 | 0.000 / 0.000 | 0.000 / 0.000 | 0.017 / 0.019 | 248.6 / 248.0 |
| even 30 Hz | 940 | 0.00 / 0.00 | 0.000 / 0.001 | 0.000 / 0.000 | 0.010 / 0.012 | 274.8 / 274.2 |
| uneven 60 Hz | 540 | 0.00 / 0.56 | 0.000 / 0.011 | 0.046 / 0.046 | 0.031 / 0.032 | 246.8 / 246.4 |
| uneven 30 Hz | 540 | 0.00 / 0.37 | 0.000 / 0.011 | 0.106 / 0.107 | 0.099 / 0.111 | 255.4 / 254.7 |
| c250 60 Hz | 250 | 18.40 / 19.40 | 0.412 / 0.412 | 0.000 / 0.000 | 0.011 / 0.011 | 556.4 / 556.0 |
| c250 30 Hz | 250 | 16.20 / 15.80 | 0.260 / 0.252 | 0.000 / 0.000 | 0.107 / 0.128 | 581.1 / 580.1 |

`20261220T032515-c3986e99`, arm W2 (the A/B night):

| pool, rate | walks | recoils_3px | overshoot share | excess_stand | compressed share | first px ms |
|---|---|---|---|---|---|---|
| even 60 Hz | 915 | 0.00 / 0.00 | 0.000 / 0.000 | 0.000 / 0.000 | 0.018 / 0.019 | 248.9 / 248.5 |
| even 30 Hz | 940 | 0.00 / 0.00 | 0.000 / 0.000 | 0.000 / 0.000 | 0.013 / 0.011 | 275.9 / 275.7 |
| uneven 60 Hz | 540 | 0.00 / 0.19 | 0.000 / 0.006 | 0.048 / 0.050 | 0.032 / 0.033 | 246.8 / 246.4 |
| uneven 30 Hz | 540 | 0.00 / 0.19 | 0.002 / 0.007 | 0.083 / 0.089 | 0.096 / 0.107 | 254.2 / 253.7 |
| c250 60 Hz | 250 | 16.80 / 18.40 | 0.428 / 0.412 | 0.000 / 0.000 | 0.015 / 0.019 | 557.2 / 556.8 |
| c250 30 Hz | 250 | 14.80 / 15.20 | 0.252 / 0.252 | 0.000 / 0.000 | 0.104 / 0.131 | 582.4 / 581.8 |

By cell (a row kind on a link at a frame rate, 38 of them), every one of the five measures is
inside its tolerance (0.01 a walk, 1 per 100 events, one percentage point twice, one frame
interval) in 28 cells of the confirmation night and 31 of the A/B night's W2; with each rebuilt
event at its model time instead of placed, in 23 and 26. No cell misses on `excess_stand` or the
first pixel once placed. The cells outside miss on the compressed share (6 and 6 cells), the
overshoot share (6 and 2) and `recoils_3px` (4 and 3): the `press` and `turn` cells of the c250
link, where a stop's recoil turns on a frame, and `switch` and `turn` cells of the drawn links at
30 Hz. 83 and 86 walks are drawn a quarter tile or more from B's frames at some frame. The placing
moves no event of a constant link by more than a frame; on the drawn links it moves 243 of 3,949
and 229 of 3,943 events by more than a frame (95th percentile 40 ms, most 124 ms), each inside
what the link could deliver. Of the committed excerpt's nine cells of three walks, seven are
inside every tolerance; `turn` on c250 at 30 Hz misses on the compressed share and `turn` on
u40-120 at 30 Hz on that and on `excess_stand`, by one walk of three.

### The candidates

The candidates were fixed before any was scored: a buffer of 0, 40, 60, 80, 100, 120 and 160 ms
(a step is 200 ms) with `compress` 0.9, and `compress` 0.8, 0.85, 0.95 and 1 with the 20 ms
buffer. Each is ranked against the replay at the night's values by ruling M11 (walk-backs and
excess stand-stills, then compressed moves, then the remote's start); a candidate above the
night's values on `recoils_3px`, the overshoot share or `excess_stand` in any pool and rate is
refused, by any amount; "better" and "worse" count the figures of each of the three tiers that
differ by more than the replay's own error in that pool and rate.

The confirmation night:

| values | c250 recoils 60 / 30 Hz | c250 overshoot share 60 / 30 | uneven recoils 60 / 30 | uneven excess_stand 60 / 30 | even compressed share 60 / 30 | first px, mean change ms | ranking |
|---|---|---|---|---|---|---|---|
| night (20, 0.9) | 19.4 / 15.8 | 0.412 / 0.252 | 0.56 / 0.37 | 0.046 / 0.107 | 0.019 / 0.012 | 0 | rank 7 |
| bufferMs=0 | 27.4 / 20.6 | 0.412 / 0.288 | 0.56 / 0.46 | 0.069 / 0.180 | 0.015 / 0.007 | -20.3 | refused: nine figures, among them recoils_3px c250 60 Hz 19.4 → 27.4 |
| bufferMs=40 | 9.0 / 7.4 | 0.328 / 0.184 | 0.56 / 0.28 | 0.048 / 0.076 | 0.015 / 0.019 | +19.5 | refused: excess_stand uneven 60 Hz 0.046 → 0.048 |
| bufferMs=60 | 7.4 / 4.6 | 0.220 / 0.100 | 0.28 / 0.28 | 0.050 / 0.078 | 0.018 / 0.027 | +38.4 | refused: excess_stand uneven 60 Hz 0.046 → 0.050 |
| bufferMs=80 | 7.4 / 3.6 | 0.204 / 0.088 | 0.28 / 0.09 | 0.044 / 0.087 | 0.020 / 0.036 | +58.0 | rank 4 (better 6/1/0, worse 0/2/6) |
| bufferMs=100 | 7.2 / 2.2 | 0.192 / 0.064 | 0.19 / 0.00 | 0.039 / 0.056 | 0.014 / 0.032 | +78.7 | rank 2 (better 6/3/0, worse 0/2/6) |
| bufferMs=120 | 7.2 / 1.8 | 0.188 / 0.040 | 0.00 / 0.00 | 0.031 / 0.056 | 0.020 / 0.037 | +99.9 | rank 3 (better 6/3/0, worse 0/3/6) |
| bufferMs=160 | 7.2 / 1.2 | 0.188 / 0.024 | 0.00 / 0.00 | 0.015 / 0.041 | 0.018 / 0.042 | +138.4 | rank 5 (better 6/1/0, worse 0/3/6) |
| compress=0.8 | 19.4 / 15.4 | 0.412 / 0.252 | 0.56 / 0.56 | 0.065 / 0.163 | 0.019 / 0.035 | 0 | refused: six figures, among them excess_stand uneven 30 Hz 0.107 → 0.163 |
| compress=0.85 | 19.4 / 15.8 | 0.412 / 0.252 | 0.56 / 0.56 | 0.046 / 0.100 | 0.019 / 0.011 | 0 | refused: recoils_3px even 30 Hz 0.000 → 0.106 and uneven 30 Hz 0.370 → 0.556 |
| compress=0.95 | 19.4 / 12.2 | 0.412 / 0.252 | 0.28 / 0.19 | 0.041 / 0.100 | 0.000 / 0.011 | 0 | rank 6 (better 3/3/0, worse 0/0/0) |
| compress=1 | 18.0 / 12.2 | 0.408 / 0.220 | 0.00 / 0.00 | 0.039 / 0.080 | 0.000 / 0.003 | +0.1 | rank 1 (better 6/6/0, worse 0/0/0) |

The A/B night's W2:

| values | c250 recoils 60 / 30 Hz | c250 overshoot share 60 / 30 | uneven recoils 60 / 30 | uneven excess_stand 60 / 30 | even compressed share 60 / 30 | first px, mean change ms | ranking |
|---|---|---|---|---|---|---|---|
| night (20, 0.9) | 18.4 / 15.2 | 0.412 / 0.252 | 0.19 / 0.19 | 0.050 / 0.089 | 0.019 / 0.011 | 0 | rank 6 |
| bufferMs=0 | 27.2 / 19.8 | 0.412 / 0.280 | 0.19 / 0.28 | 0.054 / 0.148 | 0.015 / 0.006 | -20.1 | refused: ten figures, among them recoils_3px c250 60 Hz 18.4 → 27.2 |
| bufferMs=40 | 7.6 / 6.8 | 0.316 / 0.176 | 0.19 / 0.19 | 0.063 / 0.061 | 0.018 / 0.016 | +19.0 | refused: excess_stand uneven 60 Hz 0.050 → 0.063 |
| bufferMs=60 | 7.2 / 4.2 | 0.212 / 0.100 | 0.00 / 0.19 | 0.054 / 0.089 | 0.017 / 0.024 | +37.9 | refused: excess_stand uneven 60 Hz 0.050 → 0.054 |
| bufferMs=80 | 7.2 / 3.0 | 0.204 / 0.064 | 0.00 / 0.09 | 0.048 / 0.083 | 0.019 / 0.031 | +58.1 | rank 5 (better 4/2/0, worse 0/3/6) |
| bufferMs=100 | 6.8 / 1.8 | 0.180 / 0.060 | 0.00 / 0.09 | 0.046 / 0.054 | 0.017 / 0.035 | +79.2 | rank 2 (better 6/4/0, worse 0/1/6) |
| bufferMs=120 | 6.8 / 1.4 | 0.176 / 0.028 | 0.00 / 0.00 | 0.031 / 0.043 | 0.022 / 0.034 | +99.9 | rank 3 (better 6/3/0, worse 0/2/6) |
| bufferMs=160 | 6.8 / 1.0 | 0.176 / 0.020 | 0.00 / 0.00 | 0.026 / 0.044 | 0.016 / 0.041 | +137.9 | rank 1 (better 7/3/0, worse 0/2/6) |
| compress=0.8 | 18.4 / 14.6 | 0.412 / 0.256 | 0.28 / 0.37 | 0.080 / 0.135 | 0.019 / 0.034 | 0 | refused: ten figures, among them excess_stand uneven 30 Hz 0.089 → 0.135 |
| compress=0.85 | 18.4 / 15.2 | 0.412 / 0.252 | 0.28 / 0.37 | 0.050 / 0.087 | 0.019 / 0.011 | 0 | refused: four figures, among them recoils_3px uneven 30 Hz 0.185 → 0.370 |
| compress=0.95 | 18.0 / 12.2 | 0.412 / 0.252 | 0.09 / 0.09 | 0.052 / 0.087 | 0.000 / 0.011 | 0 | refused: excess_stand uneven 60 Hz 0.050 → 0.052 |
| compress=1 | 16.8 / 12.2 | 0.412 / 0.220 | 0.00 / 0.00 | 0.041 / 0.065 | 0.000 / 0.004 | +0.1 | rank 4 (better 5/6/0, worse 0/0/0) |

### What the scores say

- **A smaller buffer and a smaller `compress` are refused on both nights**, each on several
  figures: with no buffer the c250 link's recoils rise by three to five tenths.
- **A buffer of 40 or 60 ms is refused on both nights** on one figure, the uneven links'
  `excess_stand` at 60 Hz (by 0.002 to 0.013 a walk), while cutting the c250 link's recoils by
  more than half. The refusal takes any rise, the replay's own error there included.
- **A buffer of 80 to 160 ms is refused on neither night.** 100 ms is the first of them on the
  confirmation night, whose ranking decides, and the second on the A/B night, after 160 ms. At
  100 ms the c250 link's recoils go from 19.4 to 7.2 per 100 events at 60 Hz and from 15.8 to
  2.2 at 30 Hz, its overshoot share from 0.412 to 0.192 and from 0.252 to 0.064, and the uneven
  links' `excess_stand` at 30 Hz from 0.107 to 0.056. It costs the remote's start 79 ms on every
  link, the local one included (the buffer's 80 ms), and the even links gain nothing for it:
  they have no walk-back and no excess stand-still at 20 ms, and their compressed share at 30 Hz
  goes from 0.012 to 0.032.
- **No `compress` candidate is taken from these scores.** `compress` is two things: the share
  of its duration a late move is drawn over, and the bounds of the render clock's rate (it runs
  at `compress` to 1/`compress` of wall time toward its target). At 1 the clock has no rate left
  to close a gap with and closes one only by the jump taken when the target is more than a step
  ahead; a replay starts a clock at each walk's first frame, so it does not show what such a
  gap grows to over minutes. And the compressed-move count is of straight moves drawn in at
  most 0.9 of a step, so at 0.95 and 1 it counts only the moves a frame's sampling shortens,
  whatever is drawn: that tier's figure is no gain there.

The client draws with an 80 ms buffer and `compress` 0.9 (`WATCHER_VALUES`). The buffer is the
operator's ruling on these scores (decision issue
<https://github.com/mdrewt/monster-realm/issues/1068>, answering "80 ms: +58 ms start; a smaller
gain on the uneven links"), not the 100 ms the replay ranks first. Against 100 ms on the
confirmation night's replay, 80 ms starts a remote 21 ms sooner on every link (58.0 against 78.7
ms after the 20 ms start), draws the c250 link's recoils at 7.4 and 3.6 per 100 events at 60 and
30 Hz where 100 ms draws 7.2 and 2.2, and the uneven links' `excess_stand` at 0.044 and 0.087 a
walk where 100 ms draws 0.039 and 0.056. The build with 80 ms has a night of its own against
`20261221T172813-adf269f2` ("The 80 ms buffer", with these scores beside what that night
recorded); a build with another buffer is measured by a night against
`20261222T203802-f58cec62` before it merges (`docs/DECISIONS.md`, "The watcher").

### What the replay does not show

- **The rows it does not rebuild**: `tap`, the stall rows, the door walk, the door and
  encounter rows and the crowd, 7,522 of the confirmation night's 10,966 rows with its
  warm-ups. A buffer's effect on a stall's walk-back or on a zone change is not scored.
- **The events as B received them.** The run directory does not record a move event's tile,
  direction, slot or arrival, nor a row's facing; they are rebuilt, and each arrival is fitted
  to B's recorded frames at the night's values. Without that fit five fewer cells of each night
  are inside tolerance.
- **A candidate's own clock.** Every frame is drawn with the `Delta` and the offset B recorded,
  and each walk starts a clock of its own.
- **The other values**: the continuation's conditions (`CONTINUE_TILES`, and whether a remote
  whose `Delta` is high continues), `DELTA_PERCENTILE` and the timing of a zone change are not
  replayed at candidates. The rows that exercise the first and the last are not rebuilt, and
  the clock's percentile changes the recorded `Delta` itself.

## The 80 ms buffer

**What this records.** One night of the one-build runner (`docs/net-experiment.md`) on commit
`f58cec62`, the build that draws remotes with an 80 ms flat buffer and `compress` 0.9
(`WATCHER_VALUES`; the buffer is the operator's ruling in decision issue
<https://github.com/mdrewt/monster-realm/issues/1068>). Its walks are the confirmation night's
walks, and each measure is paired with that night (`20261221T172813-adf269f2`, a 20 ms buffer) by
the runner's `--against`. The bounds are harness spec `M-weekly-review-2026-12-04`'s y14.2, which
harness slice `wr261204-y14` is held to: y9.8's comparison with its first-pixel bound at
(80 − 20) + 5 ms, and y9.1's, y9.2's and y9.10's bounds; each is quoted above its table. The
scores the replay gave 80 ms before any night ran it are beside the night's in "Beside the
replay's scores".

**Verdicts.**

- **No comparison of y14.2's family is worse than the confirmation night.** Each of the twelve
  has a Holm-adjusted p of 1.0000 (the smallest one-sided p before the adjustment
  is 0.2922); worse is below 0.05. With 250 ms each way `recoils_3px` is
  10.38 and 12.18 per 100 stops lower at 60 and 30 Hz, both intervals below zero.
- **The first pixel is within y14.2's bound:** the largest lower end is
  59.7 ms against 65 ms over every row, the reading y14.2 is held to, and
  58.8 ms with the door rows left out, the reading decision issue 1061 gave
  y11.2's bound. A remote's first pixel is 58.1 to 60.5 ms later than the
  confirmation night's a pool of links and frame rate.
- **y9.1's rig bound holds:** B's last frame of the walker is off the door tile in no walk of the
  `door:*` rows (672 walks with a last frame), as in the confirmation night.
- **y9.2's rig bound holds:** the arrival stand is under 50 ms in 200 of 200 door walks on each
  even link and rate, as in the confirmation night.
- **y9.10's bound holds:** no walk of 9,169 has a frame held to the bound beyond it
  (1,746,300 frames, after the 64th sample and from 20 s after a switch) in the 90 cell
  groups whose frames lines hold B's frames, the uneven links at 60 Hz and the door walks
  included. The crowd's four cell groups hold no frame of B's; their clock, replayed from B's
  message log, is within −0.8 to 1.3 ms of the true offset.
- **y14.2 is met, and its kill criterion** ("a worse comparison on the night returns the buffer
  to 20 ms") **is not reached:** no comparison of the family is worse. No cost below is a worse
  comparison of the family: one is a family comparison's point estimate, the first pixel is
  within its bound, and the rest are measures no bound of y14.2 reads.
- **Beside the replay's scores for 80 ms**, on the four row kinds the replay rebuilds: with
  250 ms each way the recorded recoils are 7.0 and 4.8 per 100 events at 60 and 30 Hz where
  the replay scored 7.4 and 3.6, and the recorded first pixel is +57.7 ms at the
  mean of the six pools and rates where the replay scored +58.0 ms. Of the
  replay's figures for walk-backs and excess stand-stills, one was recorded rising: the uneven
  links' `excess_stand` at 60 Hz, 0.046 to 0.048 a walk, which the
  replay scored falling, 0.046 to 0.044 ("Beside the
  replay's scores").
- **Costs on record.**
  - **With 250 ms each way the night has fewer walk-backs and a longer stand at a turn**, the
    two kinds ruling M11 ranks first. Recoils fall (above); a walk with a turn's longest stand is
    44.8 and 20.5 ms longer at the mean at 60 and 30 Hz, and on 20 to 140 ms 18.9 and 27.4 ms
    longer, all four intervals above zero ("Outside the family"). The longest stand is over
    450 ms, a line drawn after the figures were seen, in 27 and 37 of 200 walks with 250 ms
    each way, where the confirmation night has 0 and 13, and in 11 and 18 on 20 to
    140 ms, where that night has 1 and 1; B also places the walker in each of those
    29 walks. Neither y14.2's family nor the replay's ranking reads how long a
    stand lasts: `excess_stand` counts a walk's stand-stills beyond A's, and
    27 of the 29 add none. Replayed at 20 and at 80 ms, each
    night's own walks have the longer stands at 80 ms; on 20 to 140 ms the replay shows it less
    firmly, drawing more placed steps than either night recorded.
  - **B places the walker more often**, also outside the family: in 16 and 27 of 200 walks
    with a turn on 20 to 140 ms at 60 and 30 Hz, where the confirmation night has
    1 and 1; on the even links at 30 Hz in 71 of
    360 walks of the `door:*` and `encounter:*` rows, where that night has
    none; and on the uneven links in 44 of
    480 walks of those rows, where it has 22. The replay
    draws more placed steps on the walk with a turn than either night recorded (and more at
    80 ms than at 20 ms on both nights' walks) and rebuilds neither the door nor the encounter
    rows, so nothing here gives either rise to the buffer.
  - A remote's first pixel is 58.1 to 60.5 ms later a pool of links and rate; on the
    local link the press's is 56.3 and 60.9 ms later at 60 and 30 Hz.
  - After the last release B comes to rest 39.1 to 82.2 ms later on the press and the walk with
    a turn on every link but the 250 ms one ("Outside the family").
  - On the uneven links at 60 Hz `excess_stand` is 0.0035 a walk more at the point
    estimate (one-sided p 0.2922, an interval that includes zero; not worse).
  - On the even links at 30 Hz 1.65 points more of a walk's straight moves are drawn
    compressed than in the confirmation night (one-sided p 0.0000), a measure outside
    the family; on the replay's rows the share goes from 0.010 to
    0.028 of the moves, where the replay scored 0.012 to
    0.036. With 250 ms each way at 60 Hz it is 0.98 points more over
    every row and 1.80 with the door rows left out (one-sided p
    0.1186 and 0.0427, intervals that include zero).
  - B6 is not met in 8 cells, 5 of which the confirmation night met ("The
    rows against their bounds"): the press at 60 Hz on the local link, the press at 30 Hz on the
    three even links and the door walk at 30 Hz on 100 ms. The other 3 are missed
    in both nights (the press at 60 Hz on 150 ms, the door walk at 60 Hz on the local and 150 ms
    links), and that night missed 6, all at 60 Hz.

### The night

Measured from 2026-12-22 20:38 to 2026-12-23 03:38 UTC (7 h 0 min) at commit `f58cec62`, run
directory `20261222T203802-f58cec62` (kept outside the repository).

- **The plan.** The confirmation night's: 94 cell groups, 250 cells (a row, a link and a frame
  rate), the same plan hash in both manifests. The night was started as
  `just net-experiment night --against <the confirmation night> --lanes 4`; the runner gives
  each walk the seed, link traces and key phases the earlier night's has, refuses a pair that is
  not the same walk in both nights (`docs/net-experiment.md`, "Against an earlier night"), and
  wrote the record with the comparison at the night's end, by the commit the night ran on. Its
  resampling is seeded by the run's id.
- **Walks counted.** 10,523 walk records: 9,483 walks outside the crowd and
  1,040 records of the crowd's undelayed walkers. The confirmation night has
  10,524.
- **Lanes.** 4, by `--lanes` (`lanesSource`: `operator (--lanes)`), the confirmation night's
  count, on CPUs 20 to 31, three a lane.
- **Cells, walks and rows.** No cell failed or was run again (every row is of attempt 1), no walk
  was aborted and no page reloaded; no measure of any walk is flagged and no cell is missing.
  Every row that has a `Delta` in B replayed it from B's message log within the runner's
  tolerance (`delta_replay_ok`, 9,554 of 10,966 rows, warm-ups included); the crowd's
  rows and the bursts' have none. 17 walks of the tap-turn followed by a tap (x2.3) at
  60 Hz went off plan and are not counted (7 on the local link, 4 on 100 ms, 6 on 150 ms; the
  confirmation night 7, 3 and 6). 6 counted walks had a long frame in B.

### Against the confirmation night

y14.2's bound: "an operator night on this slice's build, paired against
`20261221T172813-adf269f2` (`wr261204-y11`'s night) with `--against`: worse in no comparison of
that family; the first-pixel lower end at most (80 − 20) + 5 ms; y9.1's, y9.2's and y9.10's
bounds held". The family is y9.8's: "the family `excess_stand` and `recoils_3px` × the even,
uneven and c250 pools × 60 and 30 Hz (worse: Holm-adjusted one-sided p below 0.05, as z1.10's
(c))". The first-pixel bound is 65 ms. y11.2 reads y9.8's first-pixel bound with "the
`door-walk` row and every `door:*` row left out (operator ruling, monster-realm#1061,
2026-12-21: their first-pixel change is recorded apart and attributed to y9.2's arrival dating,
never read as a regression nor a kill-criterion revert; the rows keep their raw values)"; both
nights' builds date the arrival the same way, and the bound is given here both over every row
and with those rows left out.

The family, from the record (`against.comparisons`: this night less the confirmation night over
the pairs with a value in both nights, 10,000 resamples of whole walks within each cell;
`excess_stand` is extra stand-stills a walk and `recoils_3px` is per 100 stops):

| Measure | Added delay each way | Rate | Pairs | This night less the confirmation night's | 95 % interval | One-sided p | Holm-adjusted p | Worse (below 0.05) |
|---|---|---|---|---|---|---|---|---|
| `excess_stand` | none, 100 ms, 150 ms | 60 Hz | 3,322 | −0.0003 a walk | −0.0009 to 0.0000 a walk | 1.0000 | 1.0000 | no |
| `excess_stand` | none, 100 ms, 150 ms | 30 Hz | 3,322 | −0.0003 a walk | −0.0012 to 0.0006 a walk | 0.8224 | 1.0000 | no |
| `excess_stand` | 40 to 120 ms, 20 to 140 ms | 60 Hz | 1,148 | 0.0035 a walk | −0.0078 to 0.0148 a walk | 0.2922 | 1.0000 | no |
| `excess_stand` | 40 to 120 ms, 20 to 140 ms | 30 Hz | 1,148 | −0.0148 a walk | −0.0322 to 0.0026 a walk | 0.9610 | 1.0000 | no |
| `excess_stand` | 250 ms | 60 Hz | 554 | 0.0000 a walk | 0.0000 to 0.0000 a walk | 1.0000 | 1.0000 | no |
| `excess_stand` | 250 ms | 30 Hz | 554 | 0.0000 a walk | 0.0000 to 0.0000 a walk | 1.0000 | 1.0000 | no |
| `recoils_3px` | none, 100 ms, 150 ms | 60 Hz | 3,448 | 0.00 per 100 | 0.00 to 0.00 per 100 | 1.0000 | 1.0000 | no |
| `recoils_3px` | none, 100 ms, 150 ms | 30 Hz | 3,472 | 0.00 per 100 | 0.00 to 0.00 per 100 | 1.0000 | 1.0000 | no |
| `recoils_3px` | 40 to 120 ms, 20 to 140 ms | 60 Hz | 1,148 | 0.00 per 100 | 0.00 to 0.00 per 100 | 1.0000 | 1.0000 | no |
| `recoils_3px` | 40 to 120 ms, 20 to 140 ms | 30 Hz | 1,148 | −0.26 per 100 | −0.61 to 0.00 per 100 | 1.0000 | 1.0000 | no |
| `recoils_3px` | 250 ms | 60 Hz | 554 | −10.38 per 100 | −12.64 to −8.30 per 100 | 1.0000 | 1.0000 | no |
| `recoils_3px` | 250 ms | 30 Hz | 554 | −12.18 per 100 | −14.62 to −9.75 per 100 | 1.0000 | 1.0000 | no |

- No comparison is worse. Every Holm-adjusted p is 1.0000; the smallest one-sided
  p before the adjustment is 0.2922 (`excess_stand` on the uneven links at 60 Hz,
  0.0035 a walk more at the point estimate, with an interval that includes zero).
- With 250 ms each way `recoils_3px` is 10.38 and 12.18 per 100 stops lower at 60
  and 30 Hz, and both intervals lie below zero. On the uneven links at 30 Hz `excess_stand` is
  0.0148 a walk lower at the point estimate, with an interval that includes zero.

The first pixel. "Every row" is the record's own comparison; "door rows left out" is the same
comparison (`compareNights`, the run's seed) over the scheduled cells without the door walk's
and the `door:*` rows':

| Added delay each way | Rate | Every row: pairs | this night less the confirmation night's | 95 % interval | Its lower end | Bound | y14.2 | Door rows left out: pairs | this night less the confirmation night's | 95 % interval | Its lower end | y14.2 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| none, 100 ms, 150 ms | 60 Hz | 2,928 | 58.1 ms | 57.8 ms to 58.4 ms | 57.8 ms | ≤ 65 ms | met | 2,160 | 56.9 ms | 56.6 ms to 57.3 ms | 56.6 ms | met |
| none, 100 ms, 150 ms | 30 Hz | 2,952 | 58.9 ms | 58.4 ms to 59.4 ms | 58.4 ms | ≤ 65 ms | met | 2,184 | 57.9 ms | 57.3 ms to 58.5 ms | 57.3 ms | met |
| 40 to 120 ms, 20 to 140 ms | 60 Hz | 1,148 | 60.4 ms | 59.7 ms to 61.1 ms | 59.7 ms | ≤ 65 ms | met | 636 | 59.5 ms | 58.8 ms to 60.2 ms | 58.8 ms | met |
| 40 to 120 ms, 20 to 140 ms | 30 Hz | 1,148 | 60.5 ms | 59.6 ms to 61.5 ms | 59.6 ms | ≤ 65 ms | met | 636 | 59.1 ms | 58.0 ms to 60.2 ms | 58.0 ms | met |
| 250 ms | 60 Hz | 554 | 59.1 ms | 58.5 ms to 59.7 ms | 58.5 ms | ≤ 65 ms | met | 298 | 56.5 ms | 55.6 ms to 57.4 ms | 55.6 ms | met |
| 250 ms | 30 Hz | 554 | 58.6 ms | 57.4 ms to 59.8 ms | 57.4 ms | ≤ 65 ms | met | 298 | 57.2 ms | 55.5 ms to 58.9 ms | 55.5 ms | met |

The door rows apart, and the door walk a cell (a cell's mean first pixel in each night, and B's
stand on the arrival tile less A's own):

| Added delay each way | Rate | The door walk: pairs | this night less the confirmation night's | 95 % interval | The `door:*` rows: pairs | this night less the confirmation night's | 95 % interval |
|---|---|---|---|---|---|---|---|
| none, 100 ms, 150 ms | 60 Hz | 600 | 63.0 ms | 62.5 ms to 63.6 ms | 168 | 55.9 ms | 54.8 ms to 57.1 ms |
| none, 100 ms, 150 ms | 30 Hz | 600 | 62.8 ms | 61.8 ms to 63.9 ms | 168 | 57.8 ms | 56.0 ms to 59.7 ms |
| 40 to 120 ms, 20 to 140 ms | 60 Hz | 400 | 61.8 ms | 60.2 ms to 63.5 ms | 112 | 60.2 ms | 58.5 ms to 61.8 ms |
| 40 to 120 ms, 20 to 140 ms | 30 Hz | 400 | 63.4 ms | 61.3 ms to 65.4 ms | 112 | 58.5 ms | 56.4 ms to 60.5 ms |
| 250 ms | 60 Hz | 200 | 63.9 ms | 63.1 ms to 64.8 ms | 56 | 55.7 ms | 53.7 ms to 57.8 ms |
| 250 ms | 30 Hz | 200 | 59.8 ms | 57.8 ms to 61.9 ms | 56 | 61.8 ms | 58.8 ms to 64.4 ms |

| Added delay each way | Rate | Pairs | First pixel, mean: the confirmation night | this night | This night less the confirmation night's, paired | Arrival stand less A's, median: the confirmation night | this night |
|---|---|---|---|---|---|---|---|
| none | 60 Hz | 200 | 1445.3 ms | 1508.7 ms | 63.4 ms | 0.3 ms | 0.1 ms |
| none | 30 Hz | 200 | 1469.1 ms | 1533.1 ms | 64.0 ms | −0.1 ms | 0.1 ms |
| 100 ms | 60 Hz | 200 | 1646.8 ms | 1709.6 ms | 62.8 ms | 0.2 ms | 0.2 ms |
| 100 ms | 30 Hz | 200 | 1671.5 ms | 1732.0 ms | 60.5 ms | 0.1 ms | 0.1 ms |
| 150 ms | 60 Hz | 200 | 1746.9 ms | 1809.8 ms | 62.9 ms | 0.1 ms | 0.2 ms |
| 150 ms | 30 Hz | 200 | 1771.7 ms | 1835.6 ms | 64.0 ms | −0.4 ms | 0.0 ms |
| 250 ms | 60 Hz | 200 | 2141.0 ms | 2204.9 ms | 63.9 ms | 33.7 ms | 33.6 ms |
| 250 ms | 30 Hz | 200 | 2200.1 ms | 2259.9 ms | 59.8 ms | 33.5 ms | 33.5 ms |
| 40 to 120 ms | 60 Hz | 200 | 1634.6 ms | 1695.6 ms | 60.9 ms | 0.3 ms | −0.1 ms |
| 40 to 120 ms | 30 Hz | 200 | 1643.9 ms | 1709.7 ms | 65.8 ms | 0.2 ms | 0.0 ms |
| 20 to 140 ms | 60 Hz | 200 | 1678.6 ms | 1741.3 ms | 62.7 ms | 16.6 ms | 16.4 ms |
| 20 to 140 ms | 30 Hz | 200 | 1695.5 ms | 1756.5 ms | 60.9 ms | 0.3 ms | 0.3 ms |

- Every lower end is within the bound by either reading: the largest is
  59.7 ms over every row and 58.8 ms with the door rows
  left out.
- The first pixel is 58.1 to 60.5 ms later a pool and rate over every row, and
  56.5 to 59.5 ms with the door rows left out; the buffer is 60 ms longer. The door
  walk's is 59.8 to 63.9 ms later a pool and rate, and its arrival stand is within
  0.4 ms of the confirmation night's at the median in every cell.

The compressed share, which is not in y14.2's family (points are percentage points of a walk's
straight moves):

| Added delay each way | Rate | Every row: pairs | this night less the confirmation night's | 95 % interval | one-sided p | Door rows left out: pairs | this night less the confirmation night's | 95 % interval | one-sided p | The door walk: pairs | this night less the confirmation night's | 95 % interval | one-sided p |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| none, 100 ms, 150 ms | 60 Hz | 2,014 | −0.41 points | −0.90 to 0.09 points | 0.9489 | 1,390 | −0.04 points | −0.41 to 0.33 points | 0.5893 | 600 | −1.33 points | −2.78 to 0.03 points | 0.9742 |
| none, 100 ms, 150 ms | 30 Hz | 2,014 | 1.65 points | 1.22 to 2.08 points | 0.0000 | 1,390 | 1.05 points | 0.71 to 1.42 points | 0.0000 | 600 | 3.06 points | 1.92 to 4.25 points | 0.0000 |
| 40 to 120 ms, 20 to 140 ms | 60 Hz | 956 | −1.10 points | −1.97 to −0.25 points | 0.9949 | 540 | −0.46 points | −1.20 to 0.28 points | 0.8867 | 400 | −1.96 points | −3.79 to −0.13 points | 0.9828 |
| 40 to 120 ms, 20 to 140 ms | 30 Hz | 956 | −1.07 points | −2.40 to 0.25 points | 0.9462 | 540 | −0.74 points | −2.20 to 0.66 points | 0.8418 | 400 | −1.37 points | −3.79 to 1.08 points | 0.8725 |
| 250 ms | 60 Hz | 458 | 0.98 points | −0.61 to 2.66 points | 0.1186 | 250 | 1.80 points | −0.27 to 3.90 points | 0.0427 | 200 | 0.00 points | −2.67 to 2.67 points | 0.5115 |
| 250 ms | 30 Hz | 458 | −1.03 points | −2.93 to 0.89 points | 0.8589 | 250 | −1.89 points | −3.47 to −0.34 points | 0.9909 | 200 | 0.00 points | −3.92 to 3.83 points | 0.5122 |

- On the even links at 30 Hz the share is 1.65 points higher than the confirmation
  night's over every row (one-sided p 0.0000), 1.05 points with the door
  rows left out and 3.06 points on the door walk; each interval lies above zero.
- On the uneven links at 60 Hz it is 1.10 points lower over every row, with an
  interval below zero. With 250 ms each way at 60 Hz it is 1.80 points higher with
  the door rows left out (one-sided p 0.0427, an interval that includes zero). The
  other intervals over every row include zero.

The record's other measures:

| Measure | Added delay each way | Rate | Pairs | This night less the confirmation night's | 95 % interval | One-sided p |
|---|---|---|---|---|---|---|
| `off_tile` | none, 100 ms, 150 ms | 60 Hz | 2,928 | 0.000 | 0.000 to 0.000 | 1.0000 |
| `off_tile` | none, 100 ms, 150 ms | 30 Hz | 2,952 | 0.000 | 0.000 to 0.000 | 1.0000 |
| `off_tile` | 40 to 120 ms, 20 to 140 ms | 60 Hz | 1,148 | 0.000 | 0.000 to 0.000 | 1.0000 |
| `off_tile` | 40 to 120 ms, 20 to 140 ms | 30 Hz | 1,148 | 0.000 | 0.000 to 0.000 | 1.0000 |
| `off_tile` | 250 ms | 60 Hz | 554 | 0.000 | 0.000 to 0.000 | 1.0000 |
| `off_tile` | 250 ms | 30 Hz | 554 | 0.000 | 0.000 to 0.000 | 1.0000 |
| `lead_outside` | none, 100 ms, 150 ms | 60 Hz | 960 | 0.000 | 0.000 to 0.000 | 1.0000 |
| `lead_outside` | none, 100 ms, 150 ms | 30 Hz | 960 | 0.000 | 0.000 to 0.000 | 1.0000 |
| `lead_outside` | 40 to 120 ms, 20 to 140 ms | 60 Hz | 640 | 0.000 | 0.000 to 0.000 | 1.0000 |
| `lead_outside` | 40 to 120 ms, 20 to 140 ms | 30 Hz | 640 | 0.000 | 0.000 to 0.000 | 1.0000 |
| `lead_outside` | 250 ms | 60 Hz | 320 | 0.000 | 0.000 to 0.000 | 1.0000 |
| `lead_outside` | 250 ms | 30 Hz | 320 | 0.000 | 0.000 to 0.000 | 1.0000 |
| `withdraw_px` | none, 100 ms, 150 ms | 60 Hz | 500 | 0.000 | 0.000 to 0.000 | 1.0000 |
| `withdraw_px` | none, 100 ms, 150 ms | 30 Hz | 500 | 0.000 | 0.000 to 0.000 | 1.0000 |
| `withdraw_start_ms` | none, 100 ms, 150 ms | 60 Hz | 200 | −0.907 | −6.885 to 5.000 | 0.6164 |
| `withdraw_start_ms` | none, 100 ms, 150 ms | 30 Hz | 200 | 3.787 | −4.481 to 12.092 | 0.1854 |

- Of the record's 1,158 cell measures (`per_cell_paired`), 321 have a
  pair that differs or a walk in one night only. x2.3 at 60 Hz has walks counted in one night
  only (7 in this night, 8 in the confirmation night): a tap-turn that
  goes off plan is not counted.

### Outside the family

y14.2's family counts a walk's excess stand-stills and its recoils. Three measures in the two
nights' rows that the family does not read differ between the nights: the longest stand of a
walk (`standstill_max_ms`, the longest stand in B's window), the walks in which B places the
walker (`places`, B's changes to the `place` branch from the first keydown) and the last
release to B at rest (`release_to_rest_ms`). No bound of y14.2 reads them. They are paired
here by cell and walk (10,516 pairs), the confirmation night's rows scored again from
its frames; an interval is a percentile bootstrap of a cell's walks (10,000 resamples, seeded).
The 450 ms line and the choice of these three measures were made after the figures were seen,
and no interval here is adjusted for the number of cells and measures read.

On the builds of these two nights the watcher places a remote, drawing it on a tile at once with
no move to it, in four cases: on its first row, on a row no straight walk reaches, on a change
event whose `from` is off the walk's line or two tiles or more from where the remote is drawn,
and when the remote is two tiles or more behind the tile its slots say it has reached. A row
counts the changes to the branch and does not say which case placed the walker. The rule the
client draws a change event by is in "The watcher" (`client/src/render/remoteTimeline.ts`), and
this night's walks replayed through it are in "An event's steps placed by their slots: the 80 ms
night replayed".

The walk with a turn and the switch. The last four columns replay each night's own walks
through the watcher at 20 and at 80 ms (as `just net-replay` draws them) and count the walks
with a stand over 450 ms:

| Row | Added delay each way | Rate | Pairs | Longest stand, mean: the confirmation night | this night | paired difference | 95 % interval | Walks with a stand over 450 ms: the confirmation night | this night | Walks with a placed step: the confirmation night | this night | Replayed, walks with a stand over 450 ms: the confirmation night's walks at 20 ms | at 80 ms | this night's walks at 80 ms | at 20 ms |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| walk with a turn | none | 60 Hz | 200 | 164.4 ms | 162.5 ms | −1.9 ms | −3.5 ms to −0.3 ms | 0 | 0 | 0 | 0 | 0 of 200 | 0 | 0 of 200 | 0 |
| walk with a turn | none | 30 Hz | 200 | 163.3 ms | 180.7 ms | 17.3 ms | 14.7 ms to 20.0 ms | 0 | 0 | 0 | 0 | 0 of 200 | 0 | 0 of 200 | 0 |
| walk with a turn | 100 ms | 60 Hz | 200 | 161.9 ms | 162.9 ms | 1.0 ms | −0.5 ms to 2.5 ms | 0 | 0 | 0 | 0 | 0 of 200 | 0 | 0 of 200 | 0 |
| walk with a turn | 100 ms | 30 Hz | 200 | 176.7 ms | 169.2 ms | −7.5 ms | −9.8 ms to −5.2 ms | 0 | 0 | 0 | 0 | 0 of 200 | 0 | 0 of 200 | 0 |
| walk with a turn | 150 ms | 60 Hz | 200 | 163.4 ms | 163.0 ms | −0.4 ms | −2.1 ms to 1.3 ms | 0 | 0 | 0 | 0 | 0 of 200 | 0 | 0 of 200 | 0 |
| walk with a turn | 150 ms | 30 Hz | 200 | 178.3 ms | 163.5 ms | −14.8 ms | −17.7 ms to −12.1 ms | 0 | 0 | 0 | 0 | 0 of 200 | 0 | 0 of 200 | 0 |
| walk with a turn | 250 ms | 60 Hz | 200 | 343.4 ms | 388.2 ms | 44.8 ms | 39.0 ms to 50.4 ms | 0 | 27 | 0 | 0 | 0 of 200 | 25 | 26 of 200 | 1 |
| walk with a turn | 250 ms | 30 Hz | 200 | 375.5 ms | 396.0 ms | 20.5 ms | 14.0 ms to 26.9 ms | 13 | 37 | 0 | 0 | 12 of 200 | 48 | 38 of 200 | 15 |
| walk with a turn | 40 to 120 ms | 60 Hz | 200 | 169.6 ms | 166.6 ms | −3.0 ms | −6.3 ms to 1.9 ms | 0 | 1 | 0 | 2 | 0 of 200 | 0 | 1 of 200 | 0 |
| walk with a turn | 40 to 120 ms | 30 Hz | 200 | 172.7 ms | 173.0 ms | 0.3 ms | −5.0 ms to 7.0 ms | 0 | 2 | 0 | 3 | 0 of 200 | 1 | 2 of 200 | 0 |
| walk with a turn | 20 to 140 ms | 60 Hz | 200 | 166.6 ms | 185.5 ms | 18.9 ms | 7.2 ms to 32.2 ms | 1 | 11 | 1 | 16 | 1 of 200 | 11 | 11 of 200 | 0 |
| walk with a turn | 20 to 140 ms | 30 Hz | 200 | 172.7 ms | 200.0 ms | 27.4 ms | 12.3 ms to 44.4 ms | 1 | 18 | 1 | 27 | 1 of 200 | 11 | 18 of 200 | 2 |
| switch | 100 ms | 60 Hz | 20 | 161.9 ms | 161.5 ms | −0.3 ms | −5.3 ms to 4.7 ms | 0 | 0 | 0 | 0 | 0 of 20 | 0 | 0 of 20 | 0 |
| switch | 100 ms | 30 Hz | 20 | 160.0 ms | 168.3 ms | 8.3 ms | −1.7 ms to 18.3 ms | 0 | 0 | 0 | 0 | 0 of 20 | 0 | 0 of 20 | 0 |
| switch | 150 ms | 60 Hz | 20 | 159.1 ms | 160.1 ms | 1.0 ms | −5.0 ms to 6.8 ms | 0 | 0 | 0 | 0 | 0 of 20 | 0 | 0 of 20 | 0 |
| switch | 150 ms | 30 Hz | 20 | 175.0 ms | 168.4 ms | −6.7 ms | −15.1 ms to 1.7 ms | 0 | 0 | 0 | 0 | 0 of 20 | 0 | 0 of 20 | 0 |
| switch | 40 to 120 ms | 60 Hz | 20 | 169.2 ms | 169.3 ms | 0.1 ms | −4.0 ms to 4.3 ms | 0 | 0 | 0 | 0 | 0 of 20 | 0 | 0 of 20 | 0 |
| switch | 40 to 120 ms | 30 Hz | 20 | 176.7 ms | 180.0 ms | 3.3 ms | −8.4 ms to 13.3 ms | 0 | 0 | 0 | 0 | 0 of 20 | 0 | 0 of 20 | 0 |
| switch | 20 to 140 ms | 60 Hz | 20 | 165.8 ms | 221.6 ms | 55.7 ms | −3.5 ms to 119.8 ms | 0 | 3 | 0 | 4 | 0 of 20 | 0 | 3 of 20 | 0 |
| switch | 20 to 140 ms | 30 Hz | 20 | 160.0 ms | 183.3 ms | 23.3 ms | −8.3 ms to 69.9 ms | 0 | 1 | 0 | 1 | 0 of 20 | 3 | 1 of 20 | 0 |

- **With 250 ms each way** a walk with a turn has a stand over 450 ms in 27 and 37 of 200
  walks at 60 and 30 Hz, where the confirmation night has 0 and 13; the mean longest
  stand is 44.8 and 20.5 ms longer, both intervals above zero. B places the walker in none.
- **On 20 to 140 ms** it has a stand over 450 ms in 11 and 18 of 200 walks, where the
  confirmation night has 1 and 1, and the mean longest stand is 18.9 and 27.4 ms
  longer, both intervals above zero. B also places the walker, at some point of the walk, in
  each of those 29 walks, and in 16 and 27 walks in all, where that night
  has 1 and 1. 27 of the 29 have no
  excess stand-still of 50 ms or more, so `excess_stand` does not count them. Each of the
  29 also has a stand of 50 ms or more whose step reached B after its slot began
  (`stands50_late`); the rows do not match a walk's longest stand to a cause.
- **The switch on 20 to 140 ms** has a stand over 450 ms in 3 and 1 of 20 walks at 60 and
  30 Hz and a placed step in 4 and 1, where the confirmation night has none of either;
  the intervals of the mean include zero.
- **Replayed, the longer stands follow the buffer.** The confirmation night's walks, drawn
  again at 80 ms, have a stand over 450 ms in 95 walks on those four cells of
  the walk with a turn (250 ms and 20 to 140 ms, 60 and 30 Hz), where at 20 ms they have
  14; this night's walks, drawn again at 20 ms, have 18, where
  at 80 ms they have 93 (the nights recorded 15 and
  93). With 250 ms each way, where neither night places the walker, each
  night's replay at its own value is within one walk of its record in each cell. On 20 to
  140 ms the replay at each night's own value has the recorded count of long stands and more
  placed steps than the night recorded (the next item), so what it shows there is less firm.
  A replay at the other value reuses the arrival times fitted at the night's own
  (`scripts/net-experiment/replay.mjs`): it models the buffer's share and does not measure
  it.
- **The other links.** The walk with a turn has no stand over 450 ms in either night, but for
  1 and 2 walks on 40 to 120 ms at 60 and 30 Hz in this night, where B places the walker
  in 2 and 3 walks and in none in the confirmation night. Its mean longest stand
  differs from the confirmation night's by under 20 ms in every cell; the intervals clear of
  zero are the local link's (1.9 ms shorter at 60 Hz and 17.3 ms longer at 30 Hz) and those of
  100 and 150 ms at 30 Hz (7.5 ms and 14.8 ms shorter).
- **The replay does not reproduce the placed steps.** On 20 to 140 ms it draws a placed step,
  at each night's own value, in more walks than the night recorded (21 and 25 of
  the confirmation night's walks at 60 and 30 Hz where that night recorded
  1 and 1, and 30 and 41 of this night's where it recorded
  16 and 27). At the other value it draws one in 31 and 38 of the
  confirmation night's walks and in 17 and 21 of this night's: more at
  80 ms than at 20 ms on both nights' walks, in a count the replay does not hold to either
  night's record, so it attributes none of the recorded placed steps.

Placed steps on the door and encounter rows, the kinds of a row pooled:

| Rows | Added delay each way | Rate | Pairs | Walks with a placed step: the confirmation night | this night |
|---|---|---|---|---|---|
| the `door:*` rows | none | 60 Hz | 64 | 0 | 0 |
| the `door:*` rows | none | 30 Hz | 64 | 0 | 8 |
| the `door:*` rows | 100 ms | 60 Hz | 64 | 0 | 0 |
| the `door:*` rows | 100 ms | 30 Hz | 64 | 0 | 9 |
| the `door:*` rows | 150 ms | 60 Hz | 64 | 0 | 0 |
| the `door:*` rows | 150 ms | 30 Hz | 64 | 0 | 19 |
| the `door:*` rows | 250 ms | 60 Hz | 64 | 0 | 0 |
| the `door:*` rows | 250 ms | 30 Hz | 64 | 0 | 0 |
| the `door:*` rows | 40 to 120 ms | 60 Hz | 64 | 2 | 5 |
| the `door:*` rows | 40 to 120 ms | 30 Hz | 64 | 4 | 2 |
| the `door:*` rows | 20 to 140 ms | 60 Hz | 64 | 2 | 5 |
| the `door:*` rows | 20 to 140 ms | 30 Hz | 64 | 5 | 6 |
| the `encounter:*` rows | none | 60 Hz | 56 | 2 | 3 |
| the `encounter:*` rows | none | 30 Hz | 56 | 0 | 14 |
| the `encounter:*` rows | 100 ms | 60 Hz | 56 | 0 | 0 |
| the `encounter:*` rows | 100 ms | 30 Hz | 56 | 0 | 14 |
| the `encounter:*` rows | 150 ms | 60 Hz | 56 | 0 | 0 |
| the `encounter:*` rows | 150 ms | 30 Hz | 56 | 0 | 7 |
| the `encounter:*` rows | 250 ms | 60 Hz | 56 | 0 | 0 |
| the `encounter:*` rows | 250 ms | 30 Hz | 56 | 0 | 0 |
| the `encounter:*` rows | 40 to 120 ms | 60 Hz | 56 | 1 | 6 |
| the `encounter:*` rows | 40 to 120 ms | 30 Hz | 56 | 1 | 5 |
| the `encounter:*` rows | 20 to 140 ms | 60 Hz | 56 | 5 | 8 |
| the `encounter:*` rows | 20 to 140 ms | 30 Hz | 56 | 2 | 7 |

- **On the even links at 30 Hz** B places the walker in 71 of
  360 walks of the `door:*` and `encounter:*` rows, where the confirmation night has
  none. At 60 Hz B places it there in 3 walks, and in
  2 in the confirmation night; with 250 ms each way neither night has
  one. On the uneven links B places it in 44 of 480 walks, and in
  22 in the confirmation night.
- The replay rebuilds neither row, and the two builds differ by more than the buffer ("Limits
  on record"): these counts are the two nights', not the buffer's by any replay.
- The other rows: the stall rows place the walker in 600 of 1,000 walks and
  the door walk in every walk (the walker's first row in B's zone), in both nights alike
  (598 of the stall rows' in the confirmation night); the press, the tap, x2.3
  and the crowd place it in none. No walk
  slews in either night.

The last release to B at rest, on the press and the walk with a turn:

| Added delay each way | Rate | The press: pairs | release to B at rest, this night less the confirmation night's | 95 % interval | The walk with a turn: pairs | this night less the confirmation night's | 95 % interval |
|---|---|---|---|---|---|---|---|
| none | 60 Hz | 50 | 63.6 ms | 61.6 ms to 65.4 ms | 200 | 65.7 ms | 63.9 ms to 67.5 ms |
| none | 30 Hz | 50 | 61.2 ms | 57.7 ms to 64.3 ms | 200 | 82.2 ms | 78.2 ms to 86.4 ms |
| 100 ms | 60 Hz | 50 | 66.6 ms | 64.4 ms to 68.8 ms | 200 | 64.5 ms | 61.0 ms to 67.2 ms |
| 100 ms | 30 Hz | 50 | 58.5 ms | 54.6 ms to 62.6 ms | 200 | 51.3 ms | 46.9 ms to 56.1 ms |
| 150 ms | 60 Hz | 50 | 63.8 ms | 61.1 ms to 66.3 ms | 200 | 67.4 ms | 62.2 ms to 72.7 ms |
| 150 ms | 30 Hz | 50 | 54.7 ms | 50.8 ms to 58.9 ms | 200 | 50.0 ms | 45.0 ms to 55.4 ms |
| 250 ms | 60 Hz | 50 | −2.0 ms | −7.6 ms to 3.5 ms | 200 | 15.2 ms | 6.5 ms to 23.7 ms |
| 250 ms | 30 Hz | 50 | −5.2 ms | −16.3 ms to 6.3 ms | 200 | 12.4 ms | 2.1 ms to 22.8 ms |
| 40 to 120 ms | 60 Hz | 50 | 69.3 ms | 65.8 ms to 72.8 ms | 200 | 57.6 ms | 52.3 ms to 61.5 ms |
| 40 to 120 ms | 30 Hz | 50 | 61.4 ms | 55.8 ms to 66.9 ms | 200 | 63.7 ms | 56.8 ms to 70.2 ms |
| 20 to 140 ms | 60 Hz | 50 | 65.5 ms | 60.7 ms to 71.1 ms | 200 | 51.5 ms | 41.2 ms to 59.9 ms |
| 20 to 140 ms | 30 Hz | 50 | 62.1 ms | 56.8 ms to 67.4 ms | 200 | 39.1 ms | 25.7 ms to 51.1 ms |

- B comes to rest 39.1 to 82.2 ms later after the last release on every link but the 250 ms one,
  where the press's interval includes zero and the walk with a turn's is 15.2 and 12.4 ms
  later.

### Beside the replay's scores

`just net-replay` scored an 80 ms buffer on the confirmation night's recorded walks before any
night ran it ("The replay and the candidate values", "The candidates": the `bufferMs=80` row,
with the first pixel at +58.0 ms). The table gives, for the four row kinds the replay rebuilds
(`press`, `turn`, `switch` and `x2.3`) by pool of links and frame rate, what the replay drew of
the confirmation night's walks at 20 ms and at 80 ms, and what the two nights recorded on those
rows: the confirmation night at 20 ms and this night at 80 ms. The recorded columns are each
night's own pool means, not paired differences; `recoils_3px` is per 100 events, the shares are
of events and of straight moves, and `excess_stand` is a walk.

| pool, rate | walks, 20 ms night / 80 ms night | recoils_3px: replay, 20 → 80 ms | recorded | overshoot share: replay | recorded | excess_stand: replay | recorded | compressed share: replay | recorded | first px, change ms: replay | recorded |
|---|---|---|---|---|---|---|---|---|---|---|---|
| even 60 Hz | 924 / 923 | 0.00 → 0.00 | 0.00 → 0.00 | 0.000 → 0.000 | 0.000 → 0.000 | 0.000 → 0.000 | 0.000 → 0.000 | 0.019 → 0.020 | 0.017 → 0.016 | +57.0 | +56.5 |
| even 30 Hz | 940 / 940 | 0.00 → 0.00 | 0.00 → 0.00 | 0.001 → 0.000 | 0.000 → 0.000 | 0.000 → 0.000 | 0.000 → 0.000 | 0.012 → 0.036 | 0.010 → 0.028 | +57.7 | +57.7 |
| uneven 60 Hz | 540 / 540 | 0.56 → 0.28 | 0.00 → 0.00 | 0.011 → 0.006 | 0.000 → 0.000 | 0.046 → 0.044 | 0.046 → 0.048 | 0.032 → 0.023 | 0.031 → 0.027 | +59.2 | +59.4 |
| uneven 30 Hz | 540 / 540 | 0.37 → 0.09 | 0.00 → 0.00 | 0.011 → 0.007 | 0.000 → 0.000 | 0.107 → 0.087 | 0.106 → 0.074 | 0.111 → 0.101 | 0.099 → 0.092 | +59.6 | +59.2 |
| c250 60 Hz | 250 / 250 | 19.40 → 7.40 | 18.40 → 7.00 | 0.412 → 0.204 | 0.412 → 0.204 | 0.000 → 0.000 | 0.000 → 0.000 | 0.011 → 0.028 | 0.011 → 0.029 | +56.8 | +56.5 |
| c250 30 Hz | 250 / 250 | 15.80 → 3.60 | 16.20 → 4.80 | 0.252 → 0.088 | 0.260 → 0.104 | 0.000 → 0.000 | 0.000 → 0.000 | 0.128 → 0.114 | 0.107 → 0.089 | +57.7 | +57.2 |

- **The 250 ms link.** Recorded recoils go from 18.4 and 16.2 to 7.0 and 4.8 per 100 events
  at 60 and 30 Hz, where the replay scored 19.4 and 15.8 going to 7.4 and 3.6: at
  30 Hz the night's figure is 1.2 over the replay's score. The recorded overshoot
  share goes from
  0.412 and 0.260 to 0.204 and 0.104, where the replay scored 0.412 and 0.252 going to
  0.204 and 0.088. The recorded compressed share at 60 Hz goes from 0.011 to
  0.029, where the replay scored 0.011 going to
  0.028.
- **The uneven links.** Recorded `excess_stand` goes from 0.046 and 0.106 to
  0.048 and 0.074 a walk at 60 and 30 Hz, where the replay scored 0.046 and 0.107 going
  to 0.044 and 0.087: at 60 Hz the night recorded a rise of 0.002 a walk where the replay
  scored a fall of 0.002, and the candidates' rule refuses a candidate on a rise of that size
  in a replay ("The candidates", the 40 ms row). Neither night recorded a recoil there on these
  rows; the replay draws some at both values (its own error, "How nearly a night is
  reproduced").
- **The even links.** The recorded compressed share at 30 Hz goes from 0.010 to
  0.028, where the replay scored 0.012 going to
  0.036; at 60 Hz neither moves it by 0.002.
- **The first pixel.** Recorded, it is +56.5 to +59.4 ms later by pool and rate, +57.7
  ms at their mean; the replay scored +56.8 to +59.6 ms, +58.0 ms at their mean.
- This night's own walks, replayed at the values it ran (`just net-replay <this night> --night
  bufferMs=80`), are inside every tolerance in 28 of 38 cells, the count the
  confirmation night's have at 20 ms.

### The door

y9.1's rig bound: "the rig's door rows, 8 walks a kind, the door walk aside: B's last frame of the
walker off the door tile in no walk, on each link and frame rate". `off_tile` on a `door:*` row is
1 when B's last frame of the walker is 1 px or more off the door tile
(`docs/net-experiment.md`, "The door, encounter and tap rows"). Seven kinds a cell have a last
frame, 56 walks; the burst kind's 8 walks have no frame of B's.

| Added delay each way | Rate | Walks of the `door:*` rows with a last frame | Off the door tile | y9.1's bound | y9.1 | The confirmation night: off the door tile | The door walk: off its end tile |
|---|---|---|---|---|---|---|---|
| none | 60 Hz | 56 of 64 | 0 | no walk | met | 0 of 56 | 0 of 200 |
| none | 30 Hz | 56 of 64 | 0 | no walk | met | 0 of 56 | 0 of 200 |
| 100 ms | 60 Hz | 56 of 64 | 0 | no walk | met | 0 of 56 | 0 of 200 |
| 100 ms | 30 Hz | 56 of 64 | 0 | no walk | met | 0 of 56 | 0 of 200 |
| 150 ms | 60 Hz | 56 of 64 | 0 | no walk | met | 0 of 56 | 0 of 200 |
| 150 ms | 30 Hz | 56 of 64 | 0 | no walk | met | 0 of 56 | 0 of 200 |
| 250 ms | 60 Hz | 56 of 64 | 0 | no walk | met | 0 of 56 | 0 of 200 |
| 250 ms | 30 Hz | 56 of 64 | 0 | no walk | met | 0 of 56 | 0 of 200 |
| 40 to 120 ms | 60 Hz | 56 of 64 | 0 | no walk | met | 0 of 56 | 0 of 200 |
| 40 to 120 ms | 30 Hz | 56 of 64 | 0 | no walk | met | 0 of 56 | 0 of 200 |
| 20 to 140 ms | 60 Hz | 56 of 64 | 0 | no walk | met | 0 of 56 | 0 of 200 |
| 20 to 140 ms | 30 Hz | 56 of 64 | 0 | no walk | met | 0 of 56 | 0 of 200 |

- No walk of the `door:*` rows ends off the door tile in B: 0 of 672, on every link and
  rate, as in the confirmation night.

y9.2's rig bound: "the rig's door walk: `arrival_stand_ms`, y9.5, under 50 ms in at least 97 walks
in 100 on each even link and frame rate, recorded on the others". `arrival_stand_ms` is B's stand
on the tile the walker enters B's zone on, less A's own stand there.

| Added delay each way | Rate | Walks | Under 50 ms | Share | y9.2's bound | y9.2 | Median | The confirmation night: under 50 ms | median |
|---|---|---|---|---|---|---|---|---|---|
| none | 60 Hz | 200 | 200 of 200 | 100.0 % | ≥ 97 in 100 | met | 0.1 ms | 200 of 200 | 0.3 ms |
| none | 30 Hz | 200 | 200 of 200 | 100.0 % | ≥ 97 in 100 | met | 0.1 ms | 200 of 200 | −0.1 ms |
| 100 ms | 60 Hz | 200 | 200 of 200 | 100.0 % | ≥ 97 in 100 | met | 0.2 ms | 200 of 200 | 0.2 ms |
| 100 ms | 30 Hz | 200 | 200 of 200 | 100.0 % | ≥ 97 in 100 | met | 0.1 ms | 200 of 200 | 0.1 ms |
| 150 ms | 60 Hz | 200 | 200 of 200 | 100.0 % | ≥ 97 in 100 | met | 0.2 ms | 200 of 200 | 0.1 ms |
| 150 ms | 30 Hz | 200 | 200 of 200 | 100.0 % | ≥ 97 in 100 | met | 0.0 ms | 200 of 200 | −0.4 ms |
| 250 ms | 60 Hz | 200 | 159 of 200 | 79.5 % | recorded | — | 33.6 ms | 146 of 200 | 33.7 ms |
| 250 ms | 30 Hz | 200 | 155 of 200 | 77.5 % | recorded | — | 33.5 ms | 143 of 200 | 33.5 ms |
| 40 to 120 ms | 60 Hz | 200 | 190 of 200 | 95.0 % | recorded | — | −0.1 ms | 191 of 200 | 0.3 ms |
| 40 to 120 ms | 30 Hz | 200 | 190 of 200 | 95.0 % | recorded | — | 0.0 ms | 190 of 200 | 0.2 ms |
| 20 to 140 ms | 60 Hz | 200 | 160 of 200 | 80.0 % | recorded | — | 16.4 ms | 159 of 200 | 16.6 ms |
| 20 to 140 ms | 30 Hz | 200 | 165 of 200 | 82.5 % | recorded | — | 0.3 ms | 164 of 200 | 0.3 ms |

- On each even link and rate every door walk is under 50 ms, with a median within
  0.2 ms of A's own stand.
- On the other links, recorded: 190 of 200 at both rates on 40 to 120 ms, 160 and 165 on 20 to
  140 ms, and 159 and 155 with 250 ms each way, where the median is 33.5 to 33.6 ms.

### The clock

y9.10's bound: "hold the clock within one frame of the true offset less the link's fixed one-way
delay (y2.20's bound) in every frame of every counted walk of every cell after 64 samples, the
uneven links at 60 Hz and the door walks included, and from 20 s after a delay switch". It is
computed as "The confirmation night", "The clock", computes it, by the same script on this
night's files: B's frames of every counted walk in 90 of the 94 cell groups, a frame held to the
bound once B's message log, offered to `ServerClock` in arrival order, has given the clock 64
samples (11,277 frames come before it) and, in a switch cell, from 20 s after the
switch (6,461 frames after the 64th sample are within 20 s of it). Of
9,483 counted walks, 9,169 have a frame held to the bound; the other
314 are the 192 burst walks of the door and encounter rows, which have no frame of
B's, 102 walks all of whose frames come before the 64th sample (87 of x2.3, 10
presses and 5 of the `door:*` rows) and the 20 walks of the switch cells that end
within 20 s of the switch.

Cells whose delay is on before the join, `Delta` beside y2.15's bound ("hold `Delta` at or under
one frame plus 5 ms on the local, 100 ms and 150 ms links, 90 ms on the 40–120 ms link and
130 ms on the 20–140 ms link, AND after a delay switch (`wr261204-p.9`'s arm) SHALL bring it back
within them by 35 s after the switch"):

| Added delay each way | Rate | Walks | Frames | Clock: least | most | Bound | Frames beyond it | Walks beyond it | The door walk's 200 walks: least to most | The confirmation night: walks beyond it | y9.10 | `Delta`: largest | y2.15's bound | y2.15 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| none | 60 Hz | 1,279 | 389,570 | −2.4 ms | 4.1 ms | ±16.7 ms | 0 | 0 of 1,279 | −1.2 ms to 4.1 ms | 0 of 1,282 | met | 17.1 ms | ≤ 21.7 ms | met |
| none | 30 Hz | 1,284 | 198,857 | −2.2 ms | 4.1 ms | ±33.3 ms | 0 | 0 of 1,284 | −1.2 ms to 3.5 ms | 0 of 1,284 | met | 33.8 ms | ≤ 38.3 ms | met |
| 100 ms | 60 Hz | 788 | 175,688 | −3.0 ms | 3.7 ms | ±16.7 ms | 0 | 0 of 788 | −1.3 ms to 3.7 ms | 0 of 785 | met | 17.1 ms | ≤ 21.7 ms | met |
| 100 ms | 30 Hz | 791 | 90,939 | −3.6 ms | 3.9 ms | ±33.3 ms | 0 | 0 of 791 | −1.9 ms to 3.9 ms | 0 of 792 | met | 33.8 ms | ≤ 38.3 ms | met |
| 150 ms | 60 Hz | 782 | 179,539 | −3.1 ms | 3.6 ms | ±16.7 ms | 0 | 0 of 782 | −1.8 ms to 3.6 ms | 0 of 783 | met | 17.4 ms | ≤ 21.7 ms | met |
| 150 ms | 30 Hz | 785 | 92,956 | −3.0 ms | 3.8 ms | ±33.3 ms | 0 | 0 of 785 | −1.6 ms to 3.8 ms | 0 of 785 | met | 33.6 ms | ≤ 38.3 ms | met |
| 250 ms | 60 Hz | 552 | 143,187 | −3.6 ms | 3.2 ms | ±16.7 ms | 0 | 0 of 552 | −1.5 ms to 2.5 ms | 0 of 552 | met | 17.2 ms | reported | — |
| 250 ms | 30 Hz | 552 | 73,547 | −3.0 ms | 3.4 ms | ±33.3 ms | 0 | 0 of 552 | −1.7 ms to 2.4 ms | 0 of 552 | met | 33.7 ms | reported | — |
| 40 to 120 ms | 60 Hz | 554 | 120,668 | −9.6 ms | 0.6 ms | ±16.7 ms | 0 | 0 of 554 | −7.8 ms to 0.5 ms | 0 of 554 | met | 84.2 ms | ≤ 90.0 ms | met |
| 40 to 120 ms | 30 Hz | 554 | 61,261 | −11.5 ms | 0.8 ms | ±33.3 ms | 0 | 0 of 554 | −7.1 ms to 0.7 ms | 0 of 554 | met | 86.8 ms | ≤ 90.0 ms | met |
| 20 to 140 ms | 60 Hz | 554 | 121,222 | −12.6 ms | 0.9 ms | ±16.7 ms | 0 | 0 of 554 | −9.4 ms to 0.8 ms | 0 of 554 | met | 123.3 ms | ≤ 130.0 ms | met |
| 20 to 140 ms | 30 Hz | 554 | 61,523 | −14.9 ms | 0.6 ms | ±33.3 ms | 0 | 0 of 554 | −12.7 ms to 0.4 ms | 0 of 554 | met | 124.7 ms | ≤ 130.0 ms | met |

After the switch ("within a frame from" is the time after the switch from which every later frame
is within the bound; `Delta` is read from 35 s after it, as y2.15 reads it):

| Added delay each way | Rate | Clock within a frame from | Walks from 20 s | Frames from 20 s | Least from 20 s | Most from 20 s | Bound | Walks beyond it | y9.10 | `Delta`: largest from 35 s | y2.15's bound | y2.15 | The confirmation night: clock within a frame from | `Delta`: largest from 35 s |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 100 ms | 60 Hz | 17.1 s | 18 | 6,200 | −4.5 ms | 1.6 ms | ±16.7 ms | 0 of 18 | met | 17.00 ms | ≤ 21.67 ms | met | 17.1 s | 16.90 ms |
| 100 ms | 30 Hz | 17.1 s | 18 | 3,107 | −2.8 ms | 2.6 ms | ±33.3 ms | 0 of 18 | met | 33.60 ms | ≤ 38.33 ms | met | 17.1 s | 33.60 ms |
| 150 ms | 60 Hz | 17.1 s | 18 | 6,338 | −4.5 ms | 1.6 ms | ±16.7 ms | 0 of 18 | met | 17.00 ms | ≤ 21.67 ms | met | 17.1 s | 16.90 ms |
| 150 ms | 30 Hz | 17.1 s | 18 | 3,190 | −3.2 ms | 1.5 ms | ±33.3 ms | 0 of 18 | met | 33.70 ms | ≤ 38.33 ms | met | 17.1 s | 33.50 ms |
| 40 to 120 ms | 60 Hz | 17.0 s | 17 | 6,152 | −10.5 ms | 8.0 ms | ±16.7 ms | 0 of 17 | met | 89.16 ms | ≤ 90.00 ms | met | 17.0 s | 85.10 ms |
| 40 to 120 ms | 30 Hz | 17.0 s | 17 | 3,102 | −6.7 ms | 8.0 ms | ±33.3 ms | 0 of 17 | met | 88.20 ms | ≤ 90.00 ms | met | 17.1 s | 89.95 ms |
| 20 to 140 ms | 60 Hz | 17.1 s | 17 | 6,155 | −6.6 ms | 10.1 ms | ±16.7 ms | 0 of 17 | met | 128.25 ms | ≤ 130.00 ms | met | 17.1 s | 128.30 ms |
| 20 to 140 ms | 30 Hz | 0.0 s | 17 | 3,099 | −6.7 ms | 8.9 ms | ±33.3 ms | 0 of 17 | met | 126.65 ms | ≤ 130.00 ms | met | 0.0 s | 123.82 ms |

- No walk has a frame beyond the bound, in any of the 90 cell groups, as in the confirmation
  night by this count. The cell nearest its bound is the encounter rows' on 20 to 140 ms at
  60 Hz, whose least error is −12.6 ms, 4.1 ms inside ±16.7 ms; the
  least error of the night is −14.9 ms (a walk with a turn on that link at 30 Hz, against
  ±33.3 ms).
- After a switch the clock is within a frame from 17.0 to 17.1 s; on 20 to 140 ms at 30 Hz it
  never leaves the bound. From 35 s after a switch `Delta`'s largest is 89.16 ms
  on 40 to 120 ms at 60 Hz against y2.15's 90 ms (the confirmation night
  85.10 ms there, and 89.95 ms at 30 Hz, where this night has
  88.20 ms) and 128.25 ms on 20 to 140 ms at 60 Hz against 130 ms;
  every cell is within y2.15's bound. `Delta` does not include the flat buffer; the render
  clock subtracts the buffer after it.
- **The crowd.** B's message log of each of its four cell groups is offered to `ServerClock` at
  the socket's arrival time, and the offset is read at every arrival from the first counted walk
  on; B's link is the local one, so the error is the offset itself. No read is beyond a frame.
  This is the replay's figure, not the page's.

| Row | Rate | Walks | Reads | Clock: least | most | Bound | Reads beyond it |
|---|---|---|---|---|---|---|---|
| crowd of 1 | 60 Hz | 20 | 3,038 | −0.7 ms | 0.2 ms | ±16.7 ms | 0 |
| crowd of 1 | 30 Hz | 20 | 3,018 | −0.5 ms | 1.3 ms | ±33.3 ms | 0 |
| crowd of 3 | 60 Hz | 20 | 3,066 | −0.1 ms | 1.1 ms | ±16.7 ms | 0 |
| crowd of 3 | 30 Hz | 20 | 3,074 | −0.8 ms | −0.5 ms | ±33.3 ms | 0 |

### The rows against their bounds

B1 to B8 (`docs/net-experiment.md`, "The bound checks"), each cell's figure as the record lists
it, beside the confirmation night's measured again from its frames:

| Check | Measure | Cells | Met | Not met | With no value | Values, least to largest | The confirmation night |
|---|---|---|---|---|---|---|---|
| B1 | `excess_stand` | 22 | 22 | 0 | 0 | 0.00 % to 0.00 % | 22 met, 0 not, 0 with no value |
| B2 | `excess_stand` | 2 | 2 | 0 | 0 | 0.00 to 0.00 | 2 met, 0 not, 0 with no value |
| B3 | `withdraw_px` | 2 | 2 | 0 | 0 | 0.00 to 0.00 | 2 met, 0 not, 0 with no value |
| B4 | `withdraw_px` | 4 | 4 | 0 | 0 | 32.0 px to 32.0 px | 4 met, 0 not, 0 with no value |
| B5 | `withdraw_start_ms` | 4 | 4 | 0 | 0 | 2170.5 ms to 2183.2 ms | 4 met, 0 not, 0 with no value |
| B6 | `compressed_share` | 34 | 20 | 8 | 6 | 0.00 % to 7.00 % | 22 met, 6 not, 6 with no value |
| B7 | `excess_stand` | 4 | 4 | 0 | 0 | 0.00 % to 0.00 % | 4 met, 0 not, 0 with no value |
| B8 | `recoils_3px` | 4 | 4 | 0 | 0 | 0.00 to 0.00 | 4 met, 0 not, 0 with no value |

The checks not met:

| Check | Row | Added delay each way | Rate | Walks | This night | Bound | The confirmation night | That night met it |
|---|---|---|---|---|---|---|---|---|
| B6 | press | none | 60 Hz | 50 | 4.00 % | ≤ 2.00 % | 2.00 % | yes |
| B6 | press | none | 30 Hz | 50 | 6.00 % | ≤ 4.00 % | 1.00 % | yes |
| B6 | press | 100 ms | 30 Hz | 50 | 6.00 % | ≤ 4.00 % | 0.00 % | yes |
| B6 | press | 150 ms | 60 Hz | 50 | 6.00 % | ≤ 2.00 % | 6.00 % | no |
| B6 | press | 150 ms | 30 Hz | 50 | 7.00 % | ≤ 4.00 % | 1.00 % | yes |
| B6 | door-walk | none | 60 Hz | 200 | 2.25 % | ≤ 2.00 % | 2.42 % | no |
| B6 | door-walk | 100 ms | 30 Hz | 200 | 5.00 % | ≤ 4.00 % | 0.92 % | yes |
| B6 | door-walk | 150 ms | 60 Hz | 200 | 3.83 % | ≤ 2.00 % | 3.33 % | no |

- **B6 on the press at 60 Hz** is not met on the local link (4 %; the confirmation night 2 %,
  met) and on 150 ms (6 % in both nights), and is met on 100 ms (2 %; the confirmation night
  4 %, not met). The operator ruled the watcher on with it not met (`docs/DECISIONS.md`, "The
  watcher").
- **B6 at 30 Hz** is not met on the press on the three even links (6, 6 and 7 % against 4 %;
  the confirmation night 1, 0 and 1 %) and on the door walk on 100 ms (5.00 %; the confirmation
  night 0.92 %). The confirmation night met each of the four, and the ruling above names the
  press at 60 Hz only.
- **B6 on the door walk at 60 Hz** is not met on the local and 150 ms links, as in the
  confirmation night, and is met on 100 ms, which that night missed. The switch on 150 ms at
  60 Hz, which that night missed, is met.
- Of the 8 cells not met, 5 are cells the confirmation night met; of the
  6 that night missed, 3 are met.
- x2.3's six cells have no value in either night: a tap-turn followed by a tap draws no straight
  move.

### Limits on record

- One night on one machine, a day after the night it is paired with. The two nights' walks are
  the same walks, but they did not run interleaved.
- The two builds differ by more than the buffer: this night's also publishes and reads the
  server's leave event of protocol 15 ("A zone change") and holds every other change merged
  between the two commits. The comparison is of the two builds; no measurement here separates
  the buffer's share of a difference. The replay of the walk with a turn ("Outside the family")
  draws each night's walks at the other buffer: it models the buffer's share of the longer
  stands and does not measure it.
- The replay's scores and the recorded columns beside them are of the four row kinds the replay
  rebuilds, 3,443 of this night's 10,966 rows with its warm-ups. The stall rows,
  the door and encounter rows, the tap and the crowd are in the paired comparison and in no
  replay score ("What the replay does not show").
- The record's model column for the first pixel carries a 20 ms buffer
  (`scripts/net-experiment/model.mjs`), so this night's first pixel stands further over the
  model than the confirmation night's by the differences above. No bound or comparison here
  reads that column.
- No command of the runner computes the clock's check, leaves the door rows out of a
  comparison, or pairs a measure outside the record's. They are computed from the run
  directories by scripts kept with the harness slice's gate files (`night-check.mjs`,
  `outside.mjs`, `attribute.mjs`), which call this repository's `ServerClock`, `countedRows`,
  `rescoreRows`, `compareNights`, `rebuildWalk` and `replayWalk`; the comparison over every row
  is the record's own, figure for figure.
- "Outside the family" was looked for after the family's verdict, in the measures a review of
  the night named; its 450 ms line is not a bound of any criterion, and a count over a line
  chosen after the fact is not a test. The door and encounter rows' placed steps have no
  replay.
- The 64-sample count is replayed at the socket's arrival time. The page takes a row up to a
  frame later, so a cell's first frame held to the bound can be one frame early. y9.10's "every
  cell" is read on the pages' own frames in 90 of the 94 cell groups, and on a replay at the
  socket's arrival time in the crowd's four.
- On the build of that night the adaptive delay, which drew a remote on a frame with no clock
  reading or with the watcher off, took the same buffer (`INTERP_FLAT_BUFFER_MS`). The night has
  no row with the watcher off, and what 80 ms did to that delay is not measured; the delay is
  deleted.
- The rig walks no remote out of a zone other than by a door ("Not measured").

## The deletion's night

**What this records.** One night of the one-build runner (`docs/net-experiment.md`) on commit
`993d6f14`, the build with one server rule, one sender and one renderer: the move queue with its
two columns and two reducers, the ack-paced sender and the ring renderer are deleted (harness slice
`wr261204-z`). Its walks are the walks of "The 80 ms buffer", and each measure is paired with that
night (`20261222T203802-f58cec62`) by the runner's `--against`. The night is read here while it was
still walking, at 2026-12-24 23:00 UTC: 66 of its 94 cell groups had ended and 8,116 walk records
were counted. The operator's answer in decision issue
<https://github.com/mdrewt/monster-realm/issues/1089>: "you should use the data that it has
gathered so far instead of waiting for it to finish. Use your best judgement to extrapolate results
and determine next steps. You may make changes to the bounds if you determine that it is best." The
bound is z.4 of harness spec `M-weekly-review-2026-12-04`, with the changes made under that answer.

### The bound this night is read on

z.4: "WHEN the A0 rig and the bot rerun the measured rows of `wr261204-x2`, `wr261204-y`,
`wr261204-y2` and `wr261204-m` on this slice's build, THE SYSTEM SHALL hold every bound of
x2.2–x2.5, x2.9, x2.10, x2.12, y.5, y2.8–y2.13, y2.15, y2.16, l.8, m.4 and m.6." Ruling M11 made
the rerun a night of the one-build runner, and a row over its bound on the A/B night's arm W2 is
held to that figure ("W2's rows over their bounds"). z.4 is the slice's kill criterion: missed, the
deletion does not merge.

This night is read on z.4 with four differences from that text, set by the builder under the answer
above with this night's figures in view:

- **A bound the 80 ms night is over is held to that night.** z.4 is met when no comparison of the
  family is worse than the 80 ms night (y14.2's rule: `excess_stand` and `recoils_3px` over the
  three pools of links at both rates, worse at a Holm-adjusted one-sided p below 0.05), and each
  bound it names is either met as its criterion states it or, where the 80 ms night is over it too,
  no higher than that night's. "No higher": over the bound's row, by pool of links and frame rate,
  a share or a count has a paired 95 % interval that reaches zero or below, and a time either has
  such an interval or differs by under 5 ms at the mean (y14.2's allowance on the first pixel, and
  the lane calibration's tolerance). A door or encounter kind has eight walks a cell and is read
  over every cell walked. The reason: y2.8's and y2.12's figures were set for a 20 ms buffer. The
  build this slice deletes from draws with 80 ms by the operator's rulings (decision issues
  <https://github.com/mdrewt/monster-realm/issues/1068> and
  <https://github.com/mdrewt/monster-realm/issues/1078>), and on its night a press's first pixel is
  over y2.8 in 10 of 10 cells, by 43.7 to 101.0 ms, and B6 is not met in eight cells. A bound that
  build is over cannot say whether the deletion changed what it draws.
- **The press at 60 Hz on the even links is read by the same rule,** in place of ruling M11's
  allowance, "no more than y9's confirmation night records". The 80 ms night is itself over that on
  the local link (4.00 % against 2.00 %).
- **B6 is read by row, not by cell, where it is held to the 80 ms night.** A press cell is 50 walks
  of two straight moves, so 2 % is two moves. Which cells miss changes from one night to the next
  on one build: of the eight the 80 ms night misses, the confirmation night met five.
- **A row the night had not walked when it was read** is read from the 80 ms night's walks of it
  and from the dry run on this commit, and is named as not walked. The night stopped before it
  walked them ("The night"). Resumed and ended, it is scored whole by the runner, and the scripts
  that wrote this section read that record the same way.

As the criteria state them: what each one measures, the comparison's family and its test, and that
a bound read as missed stops the merge.

### The night

Started 2026-12-24 18:02 UTC at commit `993d6f14`, run directory `20261224T180135-993d6f14` (kept
outside the repository), as `just net-experiment night --against <the 80 ms night> --lanes 4`. Read
at 2026-12-24 23:00 UTC from a copy of its rows: the runner's `record --out` on the copy, by the
commit the night runs on (`scored_sha` is the night's), with the comparison's resampling seeded by
the run's id. Nothing was written to the run directory. The night stopped at 2026-12-24 23:05 UTC,
at 68 of its 94 cell groups: the commit of this section moved the checkout the night runs from (to
`07b812bb`), and the runner ends a run whose checkout moves (`docs/net-experiment.md`, "How a night
runs"). Its rows after the read are not in this section. `just net-experiment night --run-dir
<dir>` from a checkout at `993d6f14` resumes it at the first cell not finished.

- **The plan.** The 80 ms night's: 94 cell groups, 250 cells, the same plan hash in both manifests;
  the runner refuses a pair that is not the same walk in both nights.
- **How far it had walked.** 66 cell groups ended, the last at 2026-12-24 22:41 UTC; 82 of 250
  cells have a counted walk. Walked whole: a press from rest, the walk with a turn, the stall rows,
  the switch of delay, the tap-turn followed by a tap and the tap walk. In part: the door walk and
  the door rows. Not started: the encounter rows and the crowd.
- **Walks counted.** 8,116 walk records, 7,774 of them in groups that had ended; the 80 ms night
  has 10,523 over the whole plan.
- **Lanes.** 4, by `--lanes` (`lanesSource`: `operator (--lanes)`), the 80 ms night's count, on
  CPUs 20 to 31, three a lane.
- **Cells, walks and rows.** No cell failed or was run again (every row is of attempt 1), no walk
  was aborted and no page reloaded; no measure of any walk is flagged. No row replayed its `Delta`
  from B's message log outside the runner's tolerance: `delta_replay_ok` is true in 8,316 of 8,334
  rows, warm-ups included, and the other 18 are rows of `door:burst`, which hold no replay in
  either night. 14 walks of the tap-turn followed by a tap (x2.3) at 60 Hz went off plan and are
  not counted (5 on the local link, 3 on 100 ms, 6 on 150 ms; the 80 ms night 7, 4 and 6). 18
  counted walks had a long frame in B; the 80 ms night has 6 over its whole plan.

| Row | Cell groups ended | Walking when read | Not started |
|---|---|---|---|
| a press from rest | 12 of 12 | 0 | 0 |
| the walk with a turn | 12 of 12 | 0 | 0 |
| the stall rows | 10 of 10 | 0 | 0 |
| the switch of delay | 8 of 8 | 0 | 0 |
| the tap-turn followed by a tap | 6 of 6 | 0 | 0 |
| the tap walk | 6 of 6 | 0 | 0 |
| the door walk | 10 of 12 | 2 | 0 |
| the door rows | 2 of 12 | 0 | 10 |
| the encounter rows | 0 of 12 | 0 | 12 |
| the crowd | 0 of 4 | 0 | 4 |

**Other work on the machine.** A night needs the machine left alone. From 18:11:56 to 18:19:30 and
from 18:21:25 to 18:24:40 UTC another build session on the same machine installed dependencies,
built a WebAssembly package and ran type checks, a linter and unit tests, on CPUs outside the
lanes' and the host's. The night's own samples read 12.1 % of the machine busy at the mean inside
the two windows, 26.3 % at most, and 9.2 % outside them. 391 counted walks have their first keydown
inside a window: press with 150 ms each way, press with 250 ms each way, press with 20 to 140 ms
each way, press with 40 to 120 ms each way, turn with 100 ms each way and turn with no added delay.

| Walks | Count | With a long frame in B | Straight moves drawn compressed | The same walks on the 80 ms night: with a long frame in B, compressed | Compressed share a walk, this night less the 80 ms night's | 95 % interval | First pixel, this night less the 80 ms night's | 95 % interval |
|---|---|---|---|---|---|---|---|---|
| inside the two windows | 391 | 3 | 74 of 3,046 | 0, 49 of 3,047 | 1.63 points | 0.42 to 2.89 points | 0.06 ms | −0.83 to 0.96 ms |
| the same cells, outside them | 809 | 2 | 170 of 10,550 | — | −0.09 points | −0.72 to 0.55 points | −0.42 ms | −1.24 to 0.41 ms |

The walks inside the windows drew 25 more straight moves compressed than the same walks on the 80
ms night, and the walks of the same cells outside the windows did not. The figures below are the
record's, over every walk; the comparisons a bound is read on are given again with those 391 walks
left out:

| Measure | Added delay each way | Rate | Pairs | This night less the 80 ms night's | 95 % interval |
|---|---|---|---|---|---|
| excess stand-stills a walk | none, 100 ms, 150 ms | 60 Hz | 2,459 | 0.0000 | 0.0000 to 0.0000 |
| excess stand-stills a walk | none, 100 ms, 150 ms | 30 Hz | 2,458 | 0.0000 | 0.0000 to 0.0000 |
| excess stand-stills a walk | 40 to 120 ms, 20 to 140 ms | 60 Hz | 813 | −0.0012 | −0.0135 to 0.0111 |
| excess stand-stills a walk | 40 to 120 ms, 20 to 140 ms | 30 Hz | 809 | −0.0012 | −0.0148 to 0.0124 |
| a press's compressed share | none, 100 ms, 150 ms | 60 Hz | 143 | 0.70 points | −0.70 points to 2.10 points |
| a press's compressed share | none, 100 ms, 150 ms | 30 Hz | 143 | 0.35 points | −2.80 points to 3.15 points |
| first pixel | none, 100 ms, 150 ms | 60 Hz | 2,586 | 0.32 ms | 0.15 ms to 0.48 ms |
| first pixel | none, 100 ms, 150 ms | 30 Hz | 2,608 | −0.09 ms | −0.63 ms to 0.44 ms |
| first pixel | 40 to 120 ms, 20 to 140 ms | 60 Hz | 813 | −0.56 ms | −1.38 ms to 0.25 ms |
| first pixel | 40 to 120 ms, 20 to 140 ms | 30 Hz | 809 | −1.03 ms | −2.17 ms to 0.14 ms |

### Against the 80 ms night

The family, from the record (`against.comparisons`: this night less the 80 ms night over the pairs
with a value in both nights, 10,000 resamples of whole walks within each cell; `excess_stand` is
extra stand-stills a walk and `recoils_3px` is per 100 stops):

| Measure | Added delay each way | Rate | Pairs | This night less the 80 ms night's | 95 % interval | One-sided p | Holm-adjusted p | Worse (below 0.05) |
|---|---|---|---|---|---|---|---|---|
| `excess_stand` | none, 100 ms, 150 ms | 60 Hz | 2,546 | 0.0000 a walk | 0.0000 to 0.0000 a walk | 1.0000 | 1.0000 | no |
| `excess_stand` | none, 100 ms, 150 ms | 30 Hz | 2,546 | 0.0000 a walk | 0.0000 to 0.0000 a walk | 1.0000 | 1.0000 | no |
| `excess_stand` | 40 to 120 ms, 20 to 140 ms | 60 Hz | 913 | −0.0022 a walk | −0.0131 to 0.0088 a walk | 0.6807 | 1.0000 | no |
| `excess_stand` | 40 to 120 ms, 20 to 140 ms | 30 Hz | 909 | 0.0000 a walk | −0.0121 to 0.0121 a walk | 0.5444 | 1.0000 | no |
| `excess_stand` | 250 ms | 60 Hz | 450 | 0.0000 a walk | 0.0000 to 0.0000 a walk | 1.0000 | 1.0000 | no |
| `excess_stand` | 250 ms | 30 Hz | 450 | 0.0000 a walk | 0.0000 to 0.0000 a walk | 1.0000 | 1.0000 | no |
| `recoils_3px` | none, 100 ms, 150 ms | 60 Hz | 2,673 | 0.00 per 100 | 0.00 to 0.00 per 100 | 1.0000 | 1.0000 | no |
| `recoils_3px` | none, 100 ms, 150 ms | 30 Hz | 2,696 | 0.00 per 100 | 0.00 to 0.00 per 100 | 1.0000 | 1.0000 | no |
| `recoils_3px` | 40 to 120 ms, 20 to 140 ms | 60 Hz | 913 | 0.00 per 100 | 0.00 to 0.00 per 100 | 1.0000 | 1.0000 | no |
| `recoils_3px` | 40 to 120 ms, 20 to 140 ms | 30 Hz | 909 | 0.00 per 100 | 0.00 to 0.00 per 100 | 1.0000 | 1.0000 | no |
| `recoils_3px` | 250 ms | 60 Hz | 450 | 0.56 per 100 | 0.11 to 1.22 per 100 | 0.0188 | 0.2256 | no |
| `recoils_3px` | 250 ms | 30 Hz | 450 | −0.89 per 100 | −2.22 to 0.44 per 100 | 0.9188 | 1.0000 | no |

No comparison of the family is worse; the least Holm-adjusted p is 0.2256. The record's other
measures, each a single comparison with no adjustment:

| Measure | Added delay each way | Rate | Pairs | This night less the 80 ms night's | 95 % interval | One-sided p (not adjusted) |
|---|---|---|---|---|---|---|
| `first_px_ms` | none, 100 ms, 150 ms | 60 Hz | 2,673 | 0.31 ms | 0.15 to 0.48 ms | 0.0003 |
| `first_px_ms` | none, 100 ms, 150 ms | 30 Hz | 2,696 | −0.08 ms | −0.61 to 0.44 ms | 0.6278 |
| `first_px_ms` | 40 to 120 ms, 20 to 140 ms | 60 Hz | 913 | −0.48 ms | −1.20 to 0.26 ms | 0.8898 |
| `first_px_ms` | 40 to 120 ms, 20 to 140 ms | 30 Hz | 909 | −0.95 ms | −2.00 to 0.12 ms | 0.9570 |
| `first_px_ms` | 250 ms | 60 Hz | 450 | 0.25 ms | −0.41 to 0.88 ms | 0.2283 |
| `first_px_ms` | 250 ms | 30 Hz | 450 | 2.48 ms | 1.02 to 3.97 ms | 0.0001 |
| `compressed_share` | none, 100 ms, 150 ms | 60 Hz | 1,998 | 0.04 points | −0.27 to 0.35 points | 0.4076 |
| `compressed_share` | none, 100 ms, 150 ms | 30 Hz | 1,998 | −0.34 points | −0.74 to 0.05 points | 0.9528 |
| `compressed_share` | 40 to 120 ms, 20 to 140 ms | 60 Hz | 913 | 0.08 points | −0.66 to 0.81 points | 0.4229 |
| `compressed_share` | 40 to 120 ms, 20 to 140 ms | 30 Hz | 909 | 1.04 points | −0.08 to 2.18 points | 0.0330 |
| `compressed_share` | 250 ms | 60 Hz | 450 | 0.18 points | −0.83 to 1.18 points | 0.3623 |
| `compressed_share` | 250 ms | 30 Hz | 450 | −0.64 points | −2.31 to 0.99 points | 0.7793 |
| `off_tile` | none, 100 ms, 150 ms | 60 Hz | 2,673 | 0.0000 | 0.0000 to 0.0000 | 1.0000 |
| `off_tile` | none, 100 ms, 150 ms | 30 Hz | 2,696 | 0.0000 | 0.0000 to 0.0000 | 1.0000 |
| `off_tile` | 40 to 120 ms, 20 to 140 ms | 60 Hz | 913 | 0.0000 | 0.0000 to 0.0000 | 1.0000 |
| `off_tile` | 40 to 120 ms, 20 to 140 ms | 30 Hz | 909 | 0.0000 | 0.0000 to 0.0000 | 1.0000 |
| `off_tile` | 250 ms | 60 Hz | 450 | 0.0000 | 0.0000 to 0.0000 | 1.0000 |
| `off_tile` | 250 ms | 30 Hz | 450 | 0.0000 | 0.0000 to 0.0000 | 1.0000 |
| `lead_outside` | none, 100 ms, 150 ms | 60 Hz | 664 | 0.0000 | 0.0000 to 0.0000 | 1.0000 |
| `lead_outside` | none, 100 ms, 150 ms | 30 Hz | 664 | 0.0000 | 0.0000 to 0.0000 | 1.0000 |
| `lead_outside` | 40 to 120 ms, 20 to 140 ms | 60 Hz | 373 | 0.0000 | 0.0000 to 0.0000 | 1.0000 |
| `lead_outside` | 40 to 120 ms, 20 to 140 ms | 30 Hz | 369 | 0.0000 | 0.0000 to 0.0000 | 1.0000 |
| `lead_outside` | 250 ms | 60 Hz | 200 | 0.0000 | 0.0000 to 0.0000 | 1.0000 |
| `lead_outside` | 250 ms | 30 Hz | 200 | 0.0000 | 0.0000 to 0.0000 | 1.0000 |
| `withdraw_px` | none, 100 ms, 150 ms | 60 Hz | 500 | 0.0000 px | 0.0000 to 0.0000 px | 1.0000 |
| `withdraw_px` | none, 100 ms, 150 ms | 30 Hz | 500 | 0.0000 px | 0.0000 to 0.0000 px | 1.0000 |
| `withdraw_start_ms` | none, 100 ms, 150 ms | 60 Hz | 200 | −0.08 ms | −7.03 to 6.43 ms | 0.5098 |
| `withdraw_start_ms` | none, 100 ms, 150 ms | 30 Hz | 200 | −0.42 ms | −8.89 to 7.97 ms | 0.5466 |

- **The family's least p** is `recoils_3px` on 250 ms each way at 60 Hz: 0.56 per 100, a one-sided
  p of 0.0188 before adjustment and 0.2256 after. The same pool at 30 Hz reads −0.89 per 100. No
  criterion bounds a recoil with 250 ms each way.
- **The first pixel** differs by −0.95 to 2.48 ms a pool of links and rate.
- `off_tile`, `lead_outside` and `withdraw_px` differ in no pair.
- **Unadjusted p below 0.05:** `first_px_ms` on the even links at 60 Hz (0.31 ms, p 0.0003),
  `first_px_ms` on 250 ms each way at 30 Hz (2.48 ms, p 0.0001) and `compressed_share` on the
  uneven links at 30 Hz (1.04 points, p 0.0330). None is of the family, and each is one of 28
  comparisons read with no adjustment. The press cells of both uneven links at 30 Hz were walked
  whole inside the first window of "The night".

### The rows against their bounds

B1 to B8 (`docs/net-experiment.md`, "The bound checks"), each walked cell's figure as the record
lists it, beside the 80 ms night's measured again from its frames. For each of the 1,158 cell
measures the record re-scores, the 80 ms night's rows as its own runner recorded them give the same
count and mean.

| Check | Measure | Cells | Walked | Met | Not met | With no value | Values, least to largest | The 80 ms night, the walked cells |
|---|---|---|---|---|---|---|---|---|
| B1 | `excess_stand` | 22 | 22 | 22 | 0 | 0 | 0.00 % to 0.00 % | 22 met, 0 not, 0 with no value |
| B2 | `excess_stand` | 2 | 2 | 2 | 0 | 0 | 0.00 to 0.00 | 2 met, 0 not, 0 with no value |
| B3 | `withdraw_px` | 2 | 2 | 2 | 0 | 0 | 0.00 to 0.00 | 2 met, 0 not, 0 with no value |
| B4 | `withdraw_px` | 4 | 4 | 4 | 0 | 0 | 32.0 px to 32.0 px | 4 met, 0 not, 0 with no value |
| B5 | `withdraw_start_ms` | 4 | 4 | 4 | 0 | 0 | 2170.5 ms to 2199.0 ms | 4 met, 0 not, 0 with no value |
| B6 | `compressed_share` | 34 | 34 | 18 | 10 | 6 | 0.00 % to 9.00 % | 20 met, 8 not, 6 with no value |
| B7 | `excess_stand` | 4 | 0 | 0 | 0 | 0 | — | — |
| B8 | `recoils_3px` | 4 | 0 | 0 | 0 | 0 | — | — |

Every cell of either night that does not meet its check:

| Check | Row | Added delay each way | Rate | Walks | This night | Bound | The 80 ms night | Met: this night, that night |
|---|---|---|---|---|---|---|---|---|
| B6 | press | none | 60 Hz | 50 | 5.00 % | ≤ 2.00 % | 4.00 % | no, no |
| B6 | press | none | 30 Hz | 50 | 5.00 % | ≤ 4.00 % | 6.00 % | no, no |
| B6 | press | 100 ms | 60 Hz | 50 | 4.00 % | ≤ 2.00 % | 2.00 % | no, yes |
| B6 | press | 100 ms | 30 Hz | 50 | 9.00 % | ≤ 4.00 % | 6.00 % | no, no |
| B6 | press | 150 ms | 60 Hz | 50 | 5.00 % | ≤ 2.00 % | 6.00 % | no, no |
| B6 | press | 150 ms | 30 Hz | 50 | 8.00 % | ≤ 4.00 % | 7.00 % | no, no |
| B6 | door-walk | none | 60 Hz | 200 | 2.25 % | ≤ 2.00 % | 2.25 % | no, no |
| B6 | door-walk | 100 ms | 60 Hz | 200 | 2.67 % | ≤ 2.00 % | 1.42 % | no, yes |
| B6 | door-walk | 100 ms | 30 Hz | 200 | 4.08 % | ≤ 4.00 % | 5.00 % | no, no |
| B6 | door-walk | 150 ms | 60 Hz | 200 | 2.25 % | ≤ 2.00 % | 3.83 % | no, no |

B6 is not met in ten cells where the 80 ms night misses eight; eight are the same cells. By row
over the even links, the walks with a value in both nights:

| Row | Rate | Pairs | Straight moves: this night, the 80 ms night | Drawn compressed: this night, the 80 ms night | Share a walk: this night, the 80 ms night | This night less the 80 ms night's | 95 % interval | Pairs that differ |
|---|---|---|---|---|---|---|---|---|
| press | 60 Hz | 150 | 300, 300 | 14, 12 | 4.67 %, 4.00 % | 0.67 points | −0.67 to 2.00 points | 4 |
| press | 30 Hz | 150 | 300, 300 | 22, 19 | 7.33 %, 6.33 % | 1.00 points | −2.00 to 4.00 points | 21 |
| turn | 60 Hz | 600 | 9,651, 9,647 | 113, 105 | 1.17 %, 1.09 % | 0.08 points | −0.07 to 0.24 points | 50 |
| turn | 30 Hz | 600 | 9,694, 9,694 | 177, 192 | 1.82 %, 1.98 % | −0.16 points | −0.51 to 0.19 points | 156 |
| switch | 60 Hz | 40 | 644, 646 | 7, 8 | 1.08 %, 1.23 % | −0.15 points | −0.74 to 0.29 points | 3 |
| switch | 30 Hz | 40 | 644, 645 | 16, 14 | 2.46 %, 2.14 % | 0.32 points | −0.90 to 1.55 points | 9 |
| tap | 60 Hz | 600 | 3,600, 3,600 | 0, 0 | 0.00 %, 0.00 % | 0.00 points | 0.00 to 0.00 points | 0 |
| tap | 30 Hz | 600 | 3,600, 3,600 | 0, 0 | 0.00 %, 0.00 % | 0.00 points | 0.00 to 0.00 points | 0 |
| door-walk | 60 Hz | 600 | 1,248, 1,250 | 29, 31 | 2.39 %, 2.50 % | −0.11 points | −1.06 to 0.86 points | 38 |
| door-walk | 30 Hz | 600 | 1,299, 1,298 | 38, 57 | 2.89 %, 4.14 % | −1.25 points | −2.31 to −0.25 points | 51 |

A press's first pixel (y2.8: "a mean of at most 65 ms on the local link, 270 ms at 100 ms, 370 ms
at 150 ms, and 220 ms on the 40–120 ms and 20–140 ms links with a p95 of at most 275 ms and 305 ms,
each bound 20 ms higher at 30 Hz"), each night's rows as recorded:

| Added delay each way | Rate | Walks | This night: mean, p95 | The 80 ms night: mean, p95 | The confirmation night: mean | The A/B night's W2: mean | y2.8 | This night less the 80 ms night's | 95 % interval |
|---|---|---|---|---|---|---|---|---|---|
| none | 60 Hz | 50 | 111.7, 120.3 ms | 111.5, 120.4 ms | 55.2 ms | 56.3 ms | ≤ 65 ms | 0.13 ms | −0.88 to 1.18 ms |
| none | 30 Hz | 50 | 134.2, 152.8 ms | 139.4, 152.1 ms | 78.5 ms | 82.8 ms | ≤ 85 ms | −5.15 ms | −9.40 to −0.54 ms |
| 100 ms | 60 Hz | 50 | 313.5, 323.1 ms | 313.7, 323.0 ms | 258.1 ms | 258.6 ms | ≤ 270 ms | −0.20 ms | −1.41 to 0.94 ms |
| 100 ms | 30 Hz | 50 | 341.4, 354.9 ms | 340.9, 353.8 ms | 277.0 ms | 280.8 ms | ≤ 290 ms | 0.47 ms | −1.25 to 2.24 ms |
| 150 ms | 60 Hz | 50 | 414.8, 422.4 ms | 414.2, 422.2 ms | 358.1 ms | 359.1 ms | ≤ 370 ms | 0.60 ms | −0.21 to 1.64 ms |
| 150 ms | 30 Hz | 50 | 438.5, 455.5 ms | 440.0, 455.2 ms | 381.1 ms | 382.5 ms | ≤ 390 ms | −1.43 ms | −6.11 to 3.26 ms |
| 250 ms | 60 Hz | 50 | 614.4, 622.4 ms | 614.2, 622.0 ms | 555.9 ms | 556.6 ms | no bound | 0.21 ms | −1.09 to 1.54 ms |
| 250 ms | 30 Hz | 50 | 637.6, 655.2 ms | 639.6, 653.4 ms | 580.9 ms | 584.7 ms | no bound | −1.99 ms | −6.57 to 2.67 ms |
| 40 to 120 ms | 60 Hz | 50 | 295.0, 342.1 ms | 294.8, 335.7 ms | 233.6 ms | 237.6 ms | ≤ 220 ms, p95 ≤ 275 ms | 0.13 ms | −2.23 to 2.43 ms |
| 40 to 120 ms | 30 Hz | 50 | 300.1, 339.8 ms | 300.7, 338.7 ms | 243.7 ms | 244.2 ms | ≤ 240 ms, p95 ≤ 295 ms | −0.63 ms | −3.64 to 2.26 ms |
| 20 to 140 ms | 60 Hz | 50 | 321.3, 372.3 ms | 321.0, 373.3 ms | 259.9 ms | 260.8 ms | ≤ 220 ms, p95 ≤ 305 ms | 0.30 ms | −1.84 to 2.45 ms |
| 20 to 140 ms | 30 Hz | 50 | 327.6, 377.4 ms | 327.6, 376.5 ms | 266.1 ms | 265.2 ms | ≤ 240 ms, p95 ≤ 325 ms | −0.01 ms | −2.67 to 2.62 ms |

| Added delay each way | Rate | Pairs | This night less the 80 ms night's | 95 % interval |
|---|---|---|---|---|
| none, 100 ms, 150 ms | 60 Hz | 150 | 0.18 ms | −0.43 to 0.78 ms |
| none, 100 ms, 150 ms | 30 Hz | 150 | −2.03 ms | −4.21 to 0.29 ms |
| 40 to 120 ms, 20 to 140 ms | 60 Hz | 100 | 0.22 ms | −1.36 to 1.78 ms |
| 40 to 120 ms, 20 to 140 ms | 30 Hz | 100 | −0.32 ms | −2.26 to 1.60 ms |
| 250 ms | 60 Hz | 50 | 0.21 ms | −1.09 to 1.54 ms |
| 250 ms | 30 Hz | 50 | −1.99 ms | −6.57 to 2.67 ms |

The uneven links (y2.9: "at most 0.2 per walk on the 40–120 ms link, at most 0.5 on the 20–140 ms
link"; y2.12: "at most 45% of moves compressed on the 40–120 ms and 20–140 ms links"). The A/B
night's runner counted the door walk's stands and moves over what B cannot draw ("The door walk"),
so W2's door-walk figures are not on this night's definition:

| Row | Added delay each way | Rate | Walks | Excess stand-stills a walk: this night, the 80 ms night, the confirmation night, W2 | y2.9 | Compressed share: this night, the 80 ms night, the confirmation night, W2 | y2.12 |
|---|---|---|---|---|---|---|---|
| press | 40 to 120 ms | 60 Hz | 50 | 0.000, 0.000, 0.000, 0.000 | ≤ 0.2 | 4.0 %, 4.0 %, 4.0 %, 6.0 % | ≤ 45 % |
| press | 40 to 120 ms | 30 Hz | 50 | 0.020, 0.000, 0.020, 0.020 | ≤ 0.2 | 10.0 %, 7.0 %, 8.0 %, 6.0 % | ≤ 45 % |
| press | 20 to 140 ms | 60 Hz | 50 | 0.020, 0.040, 0.020, 0.020 | ≤ 0.5 | 2.0 %, 0.0 %, 1.0 %, 0.0 % | ≤ 45 % |
| press | 20 to 140 ms | 30 Hz | 50 | 0.040, 0.040, 0.040, 0.020 | ≤ 0.5 | 9.0 %, 5.0 %, 6.0 %, 13.0 % | ≤ 45 % |
| turn | 40 to 120 ms | 60 Hz | 200 | 0.010, 0.005, 0.010, 0.000 | ≤ 0.2 | 2.2 %, 2.7 %, 3.2 %, 3.2 % | ≤ 45 % |
| turn | 40 to 120 ms | 30 Hz | 200 | 0.030, 0.035, 0.070, 0.050 | ≤ 0.2 | 9.9 %, 9.7 %, 10.6 %, 9.2 % | ≤ 45 % |
| turn | 20 to 140 ms | 60 Hz | 200 | 0.085, 0.110, 0.100, 0.115 | ≤ 0.5 | 2.7 %, 2.8 %, 3.4 %, 3.5 % | ≤ 45 % |
| turn | 20 to 140 ms | 30 Hz | 200 | 0.140, 0.140, 0.175, 0.160 | ≤ 0.5 | 11.1 %, 9.9 %, 10.5 %, 10.0 % | ≤ 45 % |
| switch | 40 to 120 ms | 60 Hz | 20 | 0.000, 0.000, 0.000, 0.000 | ≤ 0.2 | 3.1 %, 4.0 %, 2.8 %, 2.5 % | ≤ 45 % |
| switch | 40 to 120 ms | 30 Hz | 20 | 0.100, 0.000, 0.100, 0.050 | ≤ 0.2 | 9.2 %, 10.7 %, 11.4 %, 10.5 % | ≤ 45 % |
| switch | 20 to 140 ms | 60 Hz | 20 | 0.100, 0.050, 0.100, 0.100 | ≤ 0.5 | 2.5 %, 4.0 %, 3.4 %, 1.9 % | ≤ 45 % |
| switch | 20 to 140 ms | 30 Hz | 20 | 0.200, 0.150, 0.150, 0.000 | ≤ 0.5 | 9.6 %, 11.1 %, 10.2 %, 10.1 % | ≤ 45 % |
| door-walk | 40 to 120 ms | 60 Hz | 200 | 0.000, 0.000, 0.000, 0.435 | ≤ 0.2 | 3.0 %, 4.3 %, 7.4 %, 62.9 % | ≤ 45 % |
| door-walk | 40 to 120 ms | 30 Hz | 200 | 0.000, 0.000, 0.005, 0.005 | ≤ 0.2 | 6.9 %, 5.7 %, 7.3 %, 62.8 % | ≤ 45 % |
| door-walk | 20 to 140 ms | 60 Hz | 173 | 0.029, 0.020, 0.010, 0.150 | ≤ 0.5 | 4.8 %, 3.0 %, 3.8 %, 62.4 % | ≤ 45 % |
| door-walk | 20 to 140 ms | 30 Hz | 169 | 0.012, 0.025, 0.010, 0.020 | ≤ 0.5 | 7.5 %, 6.6 %, 7.8 %, 63.8 % | ≤ 45 % |

Recoils (y2.10) are none in 7,962 stops and turns of the ordinary rows on the links with a bound,
in this night and in the 80 ms night's same cells. With 250 ms each way, which y2.10 leaves without
a bound:

| Row | Rate | Stops and turns: this night, the 80 ms night | Recoils of 3 px or more per 100: this night, the 80 ms night | Of 8 px or more per 100: this night, the 80 ms night | Longest backward run at the stop: this night, the 80 ms night |
|---|---|---|---|---|---|
| press | 60 Hz | 50, 50 | 0.00, 0.00 | 0.00, 0.00 | 0.0, 0.0 px |
| press | 30 Hz | 50, 50 | 0.00, 0.00 | 0.00, 0.00 | 0.0, 0.0 px |
| turn | 60 Hz | 400, 400 | 9.50, 8.75 | 6.75, 6.50 | 18.7, 18.7 px |
| turn | 30 Hz | 400, 400 | 2.50, 6.00 | 0.75, 1.00 | 10.7, 10.7 px |
| door-walk | 60 Hz | 200, 200 | 0.50, 0.00 | 0.00, 0.00 | 5.2, 2.7 px |
| door-walk | 30 Hz | 200, 200 | 2.00, 0.50 | 0.00, 0.00 | 3.2, 3.2 px |

`Delta` (y2.15: "at or under one frame plus 5 ms on the local, 100 ms and 150 ms links, 90 ms on
the 40–120 ms link and 130 ms on the 20–140 ms link, AND after a delay switch … within them by 35 s
after the switch"), read on each walk's median of B's floored `Delta` as its row records it:

| Added delay each way | Rate | Walks | Of them after a switch, from 35 s | A walk's median `Delta`, largest: this night, the 80 ms night | y2.15 |
|---|---|---|---|---|---|
| none | 60 Hz | 1,251 | 0 | 16.7, 16.7 ms | ≤ 21.7 ms |
| none | 30 Hz | 1,256 | 0 | 33.4, 33.4 ms | ≤ 38.3 ms |
| 100 ms | 60 Hz | 712 | 15 | 16.7, 16.7 ms | ≤ 21.7 ms |
| 100 ms | 30 Hz | 715 | 15 | 33.4, 33.4 ms | ≤ 38.3 ms |
| 150 ms | 60 Hz | 709 | 15 | 16.7, 16.7 ms | ≤ 21.7 ms |
| 150 ms | 30 Hz | 715 | 15 | 33.4, 33.4 ms | ≤ 38.3 ms |
| 250 ms | 60 Hz | 450 | 0 | 16.7, 16.7 ms | no bound |
| 250 ms | 30 Hz | 450 | 0 | 33.4, 33.4 ms | no bound |
| 40 to 120 ms | 60 Hz | 465 | 15 | 88.8, 84.0 ms | ≤ 90.0 ms |
| 40 to 120 ms | 30 Hz | 464 | 14 | 85.7, 88.1 ms | ≤ 90.0 ms |
| 20 to 140 ms | 60 Hz | 438 | 15 | 129.8, 128.0 ms | ≤ 130.0 ms |
| 20 to 140 ms | 30 Hz | 434 | 15 | 125.2, 124.7 ms | ≤ 130.0 ms |

The tap-turn followed by a tap (x2.3: "at most `TURN_MS` plus one frame after the turn began (167
ms at 60 Hz, 184 ms at 30 Hz"), A's keydown to its first pixel off the start tile:

| Added delay each way | Rate | Pairs counted | Median, most: this night | the 80 ms night | x2.3 | Over it: this night, the 80 ms night, the confirmation night, W2 | This night less the 80 ms night's | 95 % interval |
|---|---|---|---|---|---|---|---|---|
| none | 60 Hz | 45 | 174.8, 180.2 ms | 173.9, 180.0 ms | ≤ 167 ms | 43 of 45, 40 of 43, 42 of 43, 36 of 39 | 0.49 ms | −0.02 to 1.20 ms |
| none | 30 Hz | 50 | 194.4, 215.0 ms | 195.6, 215.3 ms | ≤ 184 ms | 49 of 50, 48 of 50, 48 of 50, 48 of 50 | −0.07 ms | −0.37 to 0.21 ms |
| 100 ms | 60 Hz | 47 | 174.5, 180.7 ms | 174.0, 179.8 ms | ≤ 167 ms | 45 of 47, 45 of 46, 46 of 47, 44 of 45 | 0.33 ms | −0.12 to 0.79 ms |
| 100 ms | 30 Hz | 50 | 196.1, 220.7 ms | 195.4, 221.0 ms | ≤ 184 ms | 47 of 50, 47 of 50, 46 of 50, 47 of 50 | 0.06 ms | −0.12 to 0.25 ms |
| 150 ms | 60 Hz | 44 | 174.1, 180.3 ms | 174.4, 180.3 ms | ≤ 167 ms | 42 of 44, 42 of 44, 42 of 44, 40 of 41 | 0.07 ms | −0.39 to 0.50 ms |
| 150 ms | 30 Hz | 50 | 203.8, 225.0 ms | 204.0, 224.9 ms | ≤ 184 ms | 50 of 50, 50 of 50, 50 of 50, 50 of 50 | 0.07 ms | −0.19 to 0.33 ms |

The door and encounter rows (x2.9, x2.10, x2.12, l.8, m.4, m.6, quoted in "The door and encounter
rows"), this night's walks beside the same walks of the 80 ms night:

| Row | Cells walked | Walks in both nights | Effect acted: this night, the 80 ms night | Lead outside −60 to 150 ms | Lead, this night: least to most | the 80 ms night | Deferred effect steps | "effect pending" refusals | A's own pause before the effect step, this night: p95, most | the 80 ms night | Recoils of 3 px or more at B's stop | Slide before the swap, least |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| door-walk | 12 of 12 | 2342 | 2342, 2342 | 0, 0 | −50 to 66 ms | −50 to 64 ms | 0, 0 | 0, 0 | 67, 167 ms | 83, 167 ms | 5, 1 of 2342 | 0.998, 0.998 |
| door:after1 | 2 of 12 | 16 | 16, 16 | 0, 0 | 0 to 0 ms | 0 to 0 ms | 0, 0 | 0, 0 | 34, 34 ms | 33, 33 ms | 0, 0 of 16 | 1.000, 1.000 |
| door:after2 | 2 of 12 | 16 | 16, 16 | 0, 0 | −27 to 130 ms | −41 to 150 ms | 16, 16 | 0, 0 | 34, 34 ms | 34, 34 ms | 0, 0 of 16 | 1.000, 1.000 |
| door:after3 | 2 of 12 | 16 | 16, 16 | 0, 0 | 62 to 92 ms | 61 to 94 ms | 0, 0 | 0, 0 | 867, 867 ms | 883, 883 ms | 0, 0 of 16 | 0.999, 1.000 |
| door:after6 | 2 of 12 | 16 | 16, 16 | 0, 0 | 61 to 92 ms | 58 to 92 ms | 0, 0 | 0, 0 | 334, 334 ms | 333, 333 ms | 0, 0 of 16 | 1.000, 0.999 |
| door:turn | 2 of 12 | 16 | 16, 16 | 0, 0 | 66 to 90 ms | 67 to 92 ms | 0, 0 | 0, 0 | 433, 433 ms | 417, 417 ms | 0, 0 of 16 | 0.999, 1.000 |
| door:stall25 | 2 of 12 | 16 | 16, 16 | 0, 0 | 0 to 0 ms | 0 to 0 ms | 0, 0 | 0, 0 | 33, 33 ms | 33, 33 ms | 16, 16 of 16 | 1.000, 1.000 |
| door:ends | 2 of 12 | 16 | 16, 16 | 0, 0 | −31 to 3 ms | −32 to 3 ms | 0, 0 | 0, 0 | 34, 34 ms | 34, 34 ms | 0, 0 of 16 | 0.999, 1.000 |
| door:burst | 2 of 12 | 16 | 16, 16 | 0, 0 | 54 to 140 ms | 53 to 141 ms | 0, 0 | 52, 52 | — | — | — | — |

A's own pause before the door step, pair by pair. x2.10 bounds it where the door step follows a 1 s
stall (`door:after1`); no criterion z.4 names bounds it on the other door kinds, and m.6 bounds it
before every firing step of the encounter rows, which were not walked. A pause is a whole number of
the walker's frames, 16.7 ms at 60 Hz and 33.3 ms at 30 Hz:

| Row | Pairs | Walks with a pause over 300 ms: this night, the 80 ms night | Longest: this night, the 80 ms night | This night less the 80 ms night's, mean | 95 % interval | Bound |
|---|---|---|---|---|---|---|
| door:after1 | 16 | 0, 0 | 34, 33 ms | 2.21 ms | −8.19 to 11.64 ms | x2.10: at most 300 ms |
| door:after2 | 16 | 0, 0 | 34, 34 ms | 1.04 ms | −7.07 to 8.46 ms | none |
| door:after3 | 16 | 16, 16 | 867, 883 ms | 2.11 ms | −5.29 to 9.44 ms | none |
| door:after6 | 16 | 14, 10 | 334, 333 ms | 9.50 ms | 0.14 to 17.86 ms | none |
| door:turn | 16 | 14, 13 | 433, 417 ms | 9.43 ms | 2.10 to 16.73 ms | none |
| door:stall25 | 16 | 0, 0 | 33, 33 ms | 5.12 ms | −3.19 to 13.39 ms | none |
| door:ends | 16 | 0, 0 | 34, 34 ms | 2.07 ms | −8.27 to 11.44 ms | none |
| door-walk | 2,342 | 0, 0 | 167, 167 ms | −0.16 ms | −1.02 to 0.72 ms | none |

`door:after6` and `door:turn` read 9.5 ms and 9.4 ms longer at the mean than the same walks of the
80 ms night, with intervals wholly above zero: by the rule above they would read as higher than
that night's if a criterion bounded them. The longest pause is within one frame of that night's on
each, and the door walk's 2,342 pairs differ by −0.16 ms. The encounter kinds of the same names are
the rows m.6 bounds, and they were not walked: a like difference there would read as a bound
missed.

The crowd (y2.16: "at most 3 walks in 100 with an excess stand-still … and no recoil of 3 px or
more"), one record a walk for each undelayed walker:

| Row | Rate | Records, this night | With an excess stand-still, with a recoil of 3 px or more | The 80 ms night: records, with an excess, with a recoil | The dry run on this head: records, with an excess, with a recoil |
|---|---|---|---|---|---|
| crowd:1 | 60 Hz | 0 | not walked | 280, 0, 0 | 42, 0, 0 |
| crowd:1 | 30 Hz | 0 | not walked | 280, 0, 0 | none |
| crowd:3 | 60 Hz | 0 | not walked | 240, 0, 0 | 36, 0, 0 |
| crowd:3 | 30 Hz | 0 | not walked | 240, 0, 0 | none |

### z.4, criterion by criterion

| Criterion | Rows | Bound | This night, as far as walked | The 80 ms night | Reading |
|---|---|---|---|---|---|
| x2.2 | the own first pixel of a tap | a median of at most 43 ms at 60 Hz and 85 ms at 30 Hz | — | — | not a row of the runner |
| x2.3 | the tap-turn followed by a tap | 167 ms at 60 Hz, 184 ms at 30 Hz | over in 276 of 286 pairs | over in 272 of 283 | held to the 80 ms night: 0.29 ms at 60 Hz, 0.02 ms at 30 Hz |
| x2.4 | the send-pipeline probe | its own counts | — | — | not a row of the runner |
| x2.5 | every row | 0 inputs refused "too early" | 0 refusals in 8,116 walks | refusals in the bursts only | met in the rows walked; the stalled door and encounter kinds are not all walked |
| x2.9 | the door rows and the door walk | the lead between −60 and 150 ms; 0 "effect pending" in the honest rows; at most 2 % of door steps deferred | lead inside in 2,470 of 2,470 walks; 0 refusals; 0 of 96 deferred (0.0 %) | 0 of 96 deferred in the same walks (0.0 %) | met in the cells walked |
| x2.10 | the door step after a 1 s stall; own stand-stills on the uneven links | a pause of at most 300 ms; no more own stand-stills than recorded | pause at most 34 ms; 1.00 own stand-stills a walk | pause at most 100 ms; 1.00 a walk | met in the cells walked |
| x2.12 | the door rows and the door walk | at least 0.9 of the slide before the swap | at least 0.998 in 2,454 walks | at least 0.998 | met in the cells walked |
| y.5 | the bot's download | at most 6.5 and 19 KB/s a subscriber | — | — | not a row of the runner |
| y2.8 | a press from rest | 65, 270 and 370 ms on the even links, 220 ms on the uneven, 20 ms more at 30 Hz | over in 10 of 10 cells, by 43.5 to 101.3 ms | over in 10 of 10, by 43.7 to 101.0 ms | held to the 80 ms night: −2.03 to 0.22 ms a pool and rate |
| y2.9 | the walk with a turn, the switch, the tap walk, the door walk, the 1 s stall | B1, B2; 0.2 and 0.5 a walk on the uneven links | B1 22 of 22 cells, B2 2 of 2; at most 0.200 a walk on the uneven links | B1 22 of 22, B2 2 of 2 | met |
| y2.10 | stops and turns of the ordinary rows | 0 of 3 px or more on the even links; 4 and 5 per 100 on the uneven | 0 in 7,962 stops and turns | 0 | met |
| y2.11 | the stall rows | B2 to B5 | met in 12 of 12 checks | met in 12 | met |
| y2.12 | B6's rows on the even links; the uneven links | 2 % at 60 Hz and 4 % at 30 Hz; 45 % on the uneven links | B6 not met in 10 of 28 cells with a value; at most 11.1 % on the uneven links | B6 not met in 8 | the uneven links met; the even links held to the 80 ms night: −1.25 to 1.00 points a row and rate, no interval wholly above zero |
| y2.13 | the two-context e2e | no backward move at a walk's end | — | — | not a row of the runner; in z.3's e2e run |
| y2.15 | every row with a `Delta` | one frame plus 5 ms on the even links, 90 and 130 ms on the uneven | no walk over, of 8,059 | no walk over | met in the cells walked |
| y2.16 | the crowd | B7, B8 | not walked | 1,040 records, none | not walked: read from the 80 ms night and the dry run |
| l.8 | the encounter rows | the battle between 60 ms after and 150 ms before the slot start | not walked | inside in 672 of 672 | not walked: read from the 80 ms night and the dry run |
| m.4 | B's encounter stops | a recoil of 3 px or more in 0 of 100 stops a link | not walked | 0 outside the 2.5 s stall, of 480 | not walked: read from the 80 ms night and the dry run |
| m.6 | the encounter rows | 0 "effect pending" in the honest rows; at most 2 % of firing steps deferred; a pause of at most 300 ms | not walked | 27 of 480 deferred (5.6 %); a pause over 300 ms on after3, after6 and turn | not walked: read from the 80 ms night and the dry run |

- **Not rows of the runner** (x2.2, x2.4, y.5 and y2.13): the own first pixel of a tap, the
  send-pipeline probe and the bot's download are measured by the tools of "How to repeat", and none
  was run on this build. y2.13 is asserted by two-context e2e tests in `remote-walk`, `tap-to-turn`
  and `pvp-accept-mid-walk`, three of the files the slice runs ten times over.
- **x2.5** also asks that "the walker's and the server's end tile SHALL agree in every walk". The
  rows hold the refusals (none in an honest row) and whether B's screen ends on the walker's tile
  (it does in every walk); the server's end tile is not a column of them.
- **Held to the 80 ms night** (x2.3, y2.8 and y2.12): each is over its bound as stated on both
  nights, and no higher on this one by the rule above.
- **Not walked when read** (y2.16, l.8, m.4 and m.6): the tables above give the 80 ms night's
  figures for those rows, and the dry run on this commit walked 122 counted walks over 28 cells,
  one of each row kind, with no bound check unmet (16 checks, 3 with no value).
- **The reading.** No bound z.4 names is read as missed in the rows walked: no comparison of the
  family is worse, every bound the 80 ms night meets is met, and every bound that night is over is
  no higher here.
- **The open risk in that reading** is m.6's own pause. It is over 300 ms on the 80 ms night's
  `encounter:after3`, `encounter:after6` and `encounter:turn`, the encounter rows were not walked,
  and the door kinds that were walked pause 9.5 ms and 9.4 ms longer on `door:after6` and
  `door:turn` in 16 pairs each ("The rows against their bounds").

### The rows not walked

The door and encounter cells this night had not walked when it was read, as the 80 ms night's walks
of them stand against the same criteria, with the dry run's walks on this commit:

| Row | Cells not walked | The 80 ms night, every cell: walks | Lead outside −60 to 150 ms | Lead: least to most | Deferred effect steps | "effect pending" refusals | A's own pause: p95, most | Walks with a pause over 300 ms | Recoils of 3 px or more at B's stop | Slide before the swap, least | The dry run on this head: walks, lead, deferred, pause |
|---|---|---|---|---|---|---|---|---|---|---|---|
| door:after1 | 10 of 12 | 96 | 0 | 0 to 0 ms | 0 | 0 | 66, 100 ms | 0 | 0 of 96 | 1.000 | 1, 0 to 0 ms, 0, 33 ms |
| door:after2 | 10 of 12 | 96 | 0 | −48 to 150 ms | 94 | 0 | 167, 167 ms | 0 | 0 of 96 | 1.000 | 1, 59 to 59 ms, 1, 33 ms |
| door:after3 | 10 of 12 | 96 | 0 | −50 to 132 ms | 12 | 0 | 966, 1049 ms | 95 | 0 of 96 | 0.999 | 1, 88 to 88 ms, 0, 800 ms |
| door:after6 | 10 of 12 | 96 | 0 | −50 to 94 ms | 0 | 0 | 317, 333 ms | 10 | 0 of 96 | 0.999 | 1, 62 to 62 ms, 0, 0 ms |
| door:turn | 10 of 12 | 96 | 0 | −50 to 94 ms | 0 | 0 | 400, 417 ms | 26 | 0 of 96 | 1.000 | 1, 59 to 59 ms, 0, 33 ms |
| door:stall25 | 10 of 12 | 96 | 0 | 0 to 0 ms | 0 | 0 | 100, 133 ms | 0 | 96 of 96 | 1.000 | 1, 0 to 0 ms, 0, 0 ms |
| door:ends | 10 of 12 | 96 | 0 | −50 to 15 ms | 0 | 0 | 67, 117 ms | 0 | 0 of 96 | 0.999 | 1, −31 to −31 ms, 0, 33 ms |
| door:burst | 10 of 12 | 96 | 0 | −44 to 150 ms | 0 | 314 | — | — | — | — | 1, 141 to 141 ms, 0 |
| encounter:after1 | 12 of 12 | 96 | 0 | 0 to 0 ms | 0 | 0 | 66, 100 ms | 0 | 0 of 96 | — | 1, 0 to 0 ms, 0, 16 ms |
| encounter:after2 | 12 of 12 | 96 | 0 | −49 to 150 ms | 92 | 0 | 166, 167 ms | 0 | 0 of 96 | — | 1, 29 to 29 ms, 1, 16 ms |
| encounter:after3 | 12 of 12 | 96 | 0 | −50 to 145 ms | 25 | 0 | 983, 1067 ms | 95 | 0 of 96 | — | 1, 89 to 89 ms, 0, 800 ms |
| encounter:after6 | 12 of 12 | 96 | 0 | −50 to 94 ms | 0 | 0 | 333, 334 ms | 9 | 0 of 96 | — | 1, 88 to 88 ms, 0, 317 ms |
| encounter:turn | 12 of 12 | 96 | 0 | 0 to 143 ms | 2 | 0 | 1133, 1233 ms | 96 | 0 of 96 | — | 1, 83 to 83 ms, 0, 1084 ms |
| encounter:stall25 | 12 of 12 | 96 | 0 | 0 to 0 ms | 0 | 0 | 67, 100 ms | 0 | 96 of 96 | — | 1, 0 to 0 ms, 0, 17 ms |
| encounter:burst | 12 of 12 | 96 | 0 | −44 to 149 ms | 0 | 306 | — | — | — | — | 1, 140 to 140 ms, 0 |

On the 80 ms night the deferred share of door steps other than the second step sent before the
stall is 2.1 % (12 of 576) and of firing steps 5.6 % (27 of 480), each over 2 %, and the own pause
is over 300 ms on `encounter:after3`, `encounter:after6` and `encounter:turn`: the baselines of
"W2's rows over their bounds". The server defers the step and the own screen waits out the stall;
this slice deletes neither rule.

### Limits on record

- The night was read before it ended, and it stopped 5 minutes later with 26 cell groups not walked
  ("The night"). 28 of 94 cell groups had not ended at the read; a figure here is of the walks
  counted by 2026-12-24 23:00 UTC, and a row named as not walked has no figure of this build but
  the dry run's.
- The four differences in the bound were set with this night's figures in view, under the
  operator's answer. The allowances are y14.2's and the calibration's, and the figures they are
  read on are in the tables; on z.4 as its text states it, y2.8, y2.12 and x2.3 are over on this
  night and on the 80 ms night alike.
- Two nights on one machine, two days apart, not interleaved. A difference between them is of the
  two builds and of the two nights; no measurement here separates the two.
- Other work ran on the machine during two windows of the night ("The night"). 391 walks are inside
  them and their compressed share is 1.63 points over the 80 ms night's (interval 0.42 to 2.89);
  the cause is not established. Reading this section's own figures took single-threaded passes of
  some seconds on a CPU outside the lanes'.
- The builds differ by more than the deletion: this night's also holds every other change merged
  between the two commits. By design the deletion changes one drawn case, a remote on a frame with
  no clock reading, which stands on its newest row's tile; this section does not look for such
  frames.
- `Delta` is read on each walk's median as its row records it, not frame by frame, and the clock's
  own check (y9.10) is not computed for this night.
- x2.2, x2.4 and y.5 are bounds z.4 names that the runner does not walk; no figure of them exists
  for this build ("Not measured").
- The record's model column for the first pixel carries a 20 ms buffer; no bound or comparison here
  reads it.
- No command of the runner computes the figures outside its record: the criterion tables, the
  comparisons by row and the windows' walks are computed from the two run directories by scripts
  kept with the harness slice's gate files (`z4.mjs`, `z4-section.mjs`), which call this
  repository's `countedRows`, `toWalkRecords` and `clusterBootstrap`; the family and B1 to B8 are
  the record's own, figure for figure.

## An event's steps placed by their slots: the 80 ms night replayed

**What this records.** No night. The walks of run `20261222T203802-f58cec62` ("The 80 ms buffer") are
drawn again offline by the replay (`scripts/net-experiment/replay.mjs`, "The replay and the
candidate values") through two builds of the watcher, at the night's 80 ms buffer and `compress`
0.9: the build of commit `26712751`, in which a change event whose `from` is two tiles or
more from where the remote is drawn places it on `from` at once, whether or not the steps up to
`from` are due ("as built" below); and the build with the rule of "The watcher", in which those
steps are drawn at their dates and placed by their slots ("with the change"). The replay rebuilds
3,443 of the night's walks, of the rows `press`, `turn`, `switch` and `x2.3`; the other
7,523 walks, warm-ups included, are not replayed. Each event's arrival is rebuilt by fitting the watcher as built to
B's recorded frames, and the changed watcher is drawn from those same arrivals; the last column
lets the changed watcher fit the arrivals itself, which is what `just net-replay` does on a
checkout with the change. The 450 ms line and the three measures are those of "Outside the
family", chosen there after that night's figures were seen.

### The walk with a turn and the switch on the uneven links

The 880 walks of the walk with a turn and the switch on 40 to 120 ms and 20 to 140 ms, both rates:

| | Recorded | Replayed as built | Replayed with the change | With the change, its own arrivals |
|---|---|---|---|---|
| Walks with a stand over 450 ms | 36 | 36 | 0 | 0 |
| Walks with a placed step | 53 | 119 | 74 | 73 |
| Mean longest stand, walk with a turn, 20 to 140 ms, 30 Hz | 200.0 ms | 206.7 ms | 171.3 ms | 170.7 ms |
| The same at 60 Hz | 185.5 ms | 189.9 ms | 168.1 ms | 167.6 ms |

By cell, recorded / as built / with the change:

| Row | Added delay each way | Rate | Walks | Walks the change redraws | Walks with a stand over 450 ms | Walks with a placed step | Longest stand, mean | Release to rest, mean | Compressed moves a walk |
|---|---|---|---|---|---|---|---|---|---|
| walk with a turn | 40 to 120 ms | 60 Hz | 200 | 2 | 1 / 1 / 0 | 2 / 17 / 15 | 166.6 / 172.1 / 170.2 ms | 393.3 / 393.4 / 395.4 ms | 0.43 / 0.46 / 0.45 |
| walk with a turn | 40 to 120 ms | 30 Hz | 200 | 4 | 2 / 2 / 0 | 3 / 21 / 18 | 173.0 / 181.5 / 177.8 ms | 402.2 / 402.3 / 405.0 ms | 1.57 / 1.68 / 1.68 |
| walk with a turn | 20 to 140 ms | 60 Hz | 200 | 16 | 11 / 11 / 0 | 16 / 30 / 17 | 185.5 / 189.9 / 168.1 ms | 419.9 / 423.6 / 432.7 ms | 0.45 / 0.45 / 0.36 |
| walk with a turn | 20 to 140 ms | 30 Hz | 200 | 26 | 18 / 18 / 0 | 27 / 41 / 18 | 200.0 / 206.7 / 171.3 ms | 420.7 / 424.0 / 439.0 ms | 1.59 / 1.74 / 1.64 |
| switch | 40 to 120 ms | 60 Hz | 20 | 0 | 0 / 0 / 0 | 0 / 1 / 1 | 169.3 / 170.1 / 170.1 ms | 421.4 / 421.4 / 421.4 ms | 0.65 / 0.50 / 0.50 |
| switch | 40 to 120 ms | 30 Hz | 20 | 0 | 0 / 0 / 0 | 0 / 1 / 1 | 180.0 / 186.6 / 186.6 ms | 397.2 / 397.2 / 397.2 ms | 1.75 / 1.90 / 1.90 |
| switch | 20 to 140 ms | 60 Hz | 20 | 4 | 3 / 3 / 0 | 4 / 5 / 2 | 221.6 / 222.4 / 162.4 ms | 388.3 / 391.6 / 432.4 ms | 0.65 / 0.60 / 0.35 |
| switch | 20 to 140 ms | 30 Hz | 20 | 1 | 1 / 1 / 0 | 1 / 3 / 2 | 183.3 / 186.7 / 166.7 ms | 428.4 / 428.4 / 428.4 ms | 1.80 / 1.80 / 1.75 |

- **What it costs.** 3 of the 880 walks gain a recoil at the stop, of 10.6 px (walk with a turn, 40 to 120 ms, 30 Hz, walk 90), 17.5 px (walk with a turn, 20 to 140 ms, 60 Hz, walk 95), 22.4 px (walk with a turn, 20 to 140 ms, 30 Hz, walk 8); none loses one, and no walk changes in its recoils at the turn or its overshoot. The
  replay's own score of recoils on the uneven links (`recoils_3px`, a 100 counted events) goes
  from 0.28 to 0.37 at 60 Hz and from 0.00 to 0.19 at 30 Hz, where the night recorded 0.00 and 0.00:
  ruling M11 ranks a walk-back first, and the replay's ranking of candidate values refuses one that
  raises it.
  The time from the last release to B at rest rises on the walk with a turn by 2.0 to 15.0 ms a
  cell, and on the switch on 20 to 140 ms at 60 Hz by 40.8 ms (20 walks).
- **What it gains.** No walk of the 880 has a stand over 450 ms, where 36 have one as built
  and 36 as recorded. 45 fewer walks have a placed step (74 against 119; the night recorded 53), no walk
  gains one, and the longest stand is longer in no walk.
- **What it leaves.** 53 of the 3,443 replayed walks differ from as built in a measure of the
  record, every one a walk with a turn or a switch on an uneven link: on the press, `x2.3`, the
  even links and 250 ms each way every walk scores as built. `excess_50` changes in no walk, the first pixel in none and `off_tile` in none. Over
  all 3,443, 64 walks have a stand over 450 ms where 100 have one as built: the 64 are of
  250 ms each way, where the change alters no walk's score.

`just net-replay` on each checkout, the uneven links' pool, recorded / as built / with the change
(each build fitting the arrivals itself):

| pool, rate | walks | recoils_3px | overshoot share | excess_stand | compressed share | first px ms |
|---|---|---|---|---|---|---|
| uneven links, 60 Hz | 540 | 0.00 / 0.28 / 0.37 | 0.000 / 0.006 / 0.006 | 0.048 / 0.050 / 0.050 | 0.027 / 0.028 / 0.025 | 306.1 / 305.8 / 305.8 |
| uneven links, 30 Hz | 540 | 0.00 / 0.00 / 0.19 | 0.000 / 0.002 / 0.002 | 0.074 / 0.076 / 0.076 | 0.092 / 0.098 / 0.095 | 314.5 / 314.2 / 314.2 |

The even links' and 250 ms each way's scores are the same on both checkouts. Every one of the
five measures is inside its tolerance in 28 of 38 cells as built and 28 of 38 with the change.

### Limits on record

- **A replay is a model, not a measurement.** No rig night has run on a build with the change
  ("Not measured"). The replay supports the direction of each figure, not its size.
- **The arrivals are fitted to the rule as built.** The run directory does not record when an
  event reached B; each arrival is placed where the watcher as built draws nearest to B's frames.
  As built, the replay places the walker in 119 of the 880 walks where the night recorded 53, and
  draws 54 of the 3,443 walks a quarter tile or more from B's frames. Fitting with the
  changed watcher moves an event in 54 walks and draws 98 that far from B's frames: B's
  frames were drawn by the rule as built, which the changed watcher does not reproduce.
- **What is not replayed.** The tap, the stall rows, the door walk, the door and encounter rows and
  the crowd, and any walk whose events hold a leave: nothing here draws a remote that has left,
  for which the rule is as built. Every walk scores the same with and without the scheduling of
  the moves left after a placing, and no figure here isolates a withdrawal before a placing, the
  moves left after one or the frame after a gap in the frames: unit tests cover those and a
  remote that has left (`client/src/render/remoteTimeline.test.ts`).
- **One night's walks, one machine.** The walks are the 80 ms night's; the limits of "The 80 ms
  buffer" on that night hold here.
- The walk-by-walk figures are computed by scripts kept with the harness slice's gate files
  (`replay-walks.mjs`, `agg.mjs`, `gen-section.mjs`), which call this repository's
  `rebuildWalk`, `replayWalk` and `rescoreRow` as `replay-cli.mjs` does and load both builds'
  watchers into one process.

## How to repeat

"The overnight run" is repeated with the runner of its commit, `ca510a9d` (its `stage1`
command; `docs/net-experiment.md`, "The first night"). Everything else ran from scratch worktrees of the
commit: neither the probe, the module change nor the bot is in the repository, and this section
is what there is to rebuild them from. The switches it sets (`MOVE_APPLY`, `VITE_MR_MOVE_SENDER`,
`VITE_MR_REMOTE_WATCHER`) and the reducers it names (`set_move`, `clear_queue`) exist only at the
commits of the sections it repeats. On the current tree the module applies an input when it
accepts it and the client's one sender is the cadence sender, so a repeat there sets none of
them.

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

### The extended probe

The two-browser probe above with these additions. It needs the commit's `__game().why(id)`
(`client/src/shell/devHooks.ts`); at a commit without it the probe records no delay and no
branch, which is how "The baseline, repeated" ran.

- **The scratch client** keeps three more things, all in `globalThis.__probeStats`, set up
  beside `owed` in `client/src/shell/movement.ts`: the round-trip times, a count of
  `resetPredictionState` calls, and one entry per refused input, pushed in the `catch` of the
  move call as `[performance.now(), seq, String(err.message)]`. The row log of `ingestChar` also
  takes `row.moveQueue.length` and `row.facing.tag`.
- **The lanes.** Each page's socket route has one lane per direction, as the delay route has,
  and a lane can be frozen: `freezeFor(ms)` holds every message pushed to it until the time is
  up and then sends them on in order. The stall rows freeze A's uplink lane.
- **A's recorder** pushes, per frame, the time, the drawn position of the own avatar, the
  predicted tile (`ownPredictedTile`), the authoritative tile, `moveSendCount` and
  `moveRejectCount`. **B's recorder** pushes the time, the walker's drawn position, its tile,
  whether it is walking, and `why(id).delayMs` and `why(id).branch`.
- **The turn** is a `requestAnimationFrame` callback in A's page that reads
  `__game().ownPredictedTile` each frame and, on the corner, dispatches
  `new KeyboardEvent('keydown', { code })` for the second direction and a `keyup` for the first
  on `window`. A frame that reads the tile past the corner releases the key, and the walk is
  left out.
- **Scenarios** are chosen by environment variables of the one spec: the link, the frame rate,
  the number of walks, the seed of the random phases, and for a stall row which of the five.
  One process runs one cell against its own database (`VITE_STDB_DB`) and its own vite port.
- **The fifteen walkers** are fifteen more contexts in the watcher's browser. Each runs
  `setInterval(tick, 200)`, where `tick` calls `__game().step(dir)` toward the far end of its
  lane and turns round on it. Their frame queue runs one frame in 30. The jittery walker's
  uplink lane is switched to the "40 to 120 ms" draw for the second phase. Every lane ends a
  tile or more short of grass, sand, water and the warp along its own line, so a walker that
  takes one step too many starts no battle. The lanes, by their end tiles: (2, 7) to (7, 7),
  (9, 7) to (14, 7), (16, 7) to (20, 7), (12, 5) to (16, 5), (18, 5) to (22, 5), (24, 5) to
  (28, 5), (10, 4) to (15, 4), (17, 4) to (21, 4), (23, 4) to (27, 4), (15, 3) to (18, 3),
  (22, 6) to (26, 6), (1, 7) to (1, 10), (1, 11) to (1, 14), (1, 1) to (5, 1) and (6, 2) to
  (6, 6).
- **The analysis** reads the two recorders' frames against one clock
  (`performance.timeOrigin + performance.now()`), and takes each measure as "What is measured in
  a walk with a turn" states it.

### The `Accept` build of "Applied at accept"

The slice's module with `MOVE_APPLY` set to `Accept` in `game-core/src/world.rs`, and three log
lines added to `server-module/src/movement.rs`, no logic: the lead of each move's slot over
its arrival in `apply_at_accept`, the same lead where a warp is taken, and a line in
`publish_walk` for a row still `Walking` more than 200 ms past its slot's end. The counts are
read with `spacetime logs <database> -n 1000000`, one database per cell. The base and the
`Accept` build run as pairs of processes with the same seed.

### The pair of "The cadence sender"

The base is the commit under comparison with the recorder added. The pair is the slice's tree
with `MOVE_APPLY` set to `Accept` in `game-core/src/world.rs`, the client built with
`VITE_MR_MOVE_SENDER=cadence`, the three log lines of the section above in
`server-module/src/movement.rs`, and the recorder. One process is one probe with its own
database and vite port; a paired cell is a base process and a pair process started together
with the same seed, twelve processes to a wave. The stall rows and the probe of
`docs/send-pipeline-depth.md` run on the pair alone: the four held rows beside the ten cells
of the sequence-number wave, the other six rows as six processes, the probe as seven.

- **The server's counts** are read with `spacetime logs <database> -n 1000000`, one database a
  cell: lines of the lead of each accepted move's slot over its arrival, refusal lines by their
  text, and the line for a row still `Walking` more than 200 ms past its slot's end.
- **Accepted past the newest own row.** The walker's recorder adds three numbers a frame: the
  last sequence number the sender sent, the largest whose reducer promise has settled, and
  `__game().ownSync.ackedSeq`. The sender keeps the first two in a DEV-only counter object
  beside its send log; neither is in the repository.
- **The store rule's before and after** is the pair with and without the test of the row's
  facing in `upsertCharacter`, 40 walks a rate at 100 ms each way.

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

### The move-event bot

The bot of "The bot" against the slice's own module, which holds `move_event`; no scratch table.
The scratch tree is `git archive` of the commit with `MOVE_APPLY` set to `Accept` in
`game-core/src/world.rs`, built with
`cargo build -p monster-realm-module --release --target wasm32-unknown-unknown --features dev_reducers`
into its own target directory and published with `spacetime publish --bin-path`, one database a
run. "The `Tick` build" is the same tree with the constant left at `Tick`. The bot is
bundled against the slice's `client/src/module_bindings`.

- **The subscribers** hold the base set of `client/src/net/connection.ts`, their own row, and
  `character WHERE zone_id = 0`; one adds `move_event WHERE zone_id = 0` to that last set.
- **A walker** starts at a random moment within two seconds and then sends one `Step` every
  200 ms: east to x = 7, west to x = 2, and so on. It keeps no row: it counts its own steps,
  and a refused input would put the count off (none was refused).
- **Three changes a second** is east, west, east, east, east, then the mirror, ten steps a lap.
  **A change on every step** is east and west by turns. **A tap** is the walker's `Step` and a
  `release_move` 100 ms after it.
- **Public commits a second** are the tick's five and one for each event row delivered: an
  accepted input that publishes no event writes the private row alone.

## Not measured

- **The own first pixel of a tap, the send-pipeline probe and the bot's download, with the queue
  deleted.** z.4 of harness slice `wr261204-z` names their bounds (x2.2, x2.4 and y.5). The
  overnight runner walks none of them, and none was run on the build of "The deletion's night": no
  figure of them exists for a build without the move queue.
- **What a lower `Delta` percentile costs in glitches.** `DELTA_PERCENTILE` is 95. The pilot of
  "The overnight run" gives the first pixel under 75, 90 and 95 on the six jittery links, at
  60 Hz, on the tuning traces, in one pass of 120 walks a cell. The first night's second
  stage did not run: there is no table pooled over two passes and both frame
  rates, no exact interval on a variant's overshoots, recoils and stand-stills, nothing on the
  held-out traces, and no rig row on P75 or P90.
- **An event's steps placed by their slots, on the rig.** The rule of "The watcher" for a change
  event has been drawn only by the replay of the 80 ms night's walks ("An event's steps placed
  by their slots: the 80 ms night replayed"). No night has run on a build with it: its stands,
  its placed steps, its recoils at the stop and its release to rest on a link are not measured,
  and the replay rebuilds neither a stall, a door nor a remote that has left.
- **The watcher's rows the rig has not run.** `Delta` with the jittery walker's delay on its
  uplink only, on its downlink only, and with that walker in another zone. The lateness of event
  stamps beside the tick rows'. The staircase stand. The overnight runner runs none of them
  (`docs/net-experiment.md`, "The rows").
- **A remote that leaves a zone other than by a door, on the rig.** A whiteout's return, a
  reconnect elsewhere and a sign-out are dated by the server's leave event ("A zone change").
  The rule and its fallback are covered by unit tests; no rig row walks one. The experiment's
  message-log decoder (`scripts/net-experiment/wslog.mjs`) reads a `Leave` row, and the replay
  does not rebuild a walk whose own events hold one (`scripts/net-experiment/replay.mjs`).
- **The watcher through a 180° turn on the rig's protocol.** The walk with a turn has one 90°
  turn. The pilot's `reversal` walks have a 180° turn, 82 walks a variant over six links.
- **The time B schedules a step for.** The rig logs the frame B first moves, not the start its
  watcher scheduled; `__game().why(id).watcher` lists the scheduled starts.
- **How much sooner the intent event reaches a watcher than the `character` row.** The gate is
  that it is delivered and what it costs. No client draws from it.
- **A watcher's view of either third-input build** of `docs/send-pipeline-depth.md`. Those runs
  measure the walker alone.
- **What puts one walk in 20 about 115 ms further behind** at 60 Hz.
- **A link that loses or reorders messages**, and two players on different links. The delay
  route does neither. One link has two directions that differ: the pilot's `loss-stall` profile,
  whose uplink alone is held.
- **Two machines.** Both browsers and the server share one machine and one clock; no clock
  offset between players is in any number here.
- **The event's bytes for `set_move` and `clear_queue`.** The bot sends `enqueue_move` only.
- **A browser's delivery rate.** The two-browser test of the zone scope
  (`client/e2e/zone-scope.spec.ts`) checks that a watcher in the walker's zone receives the
  walk's `move_event` rows and one in another zone receives none; the rows and bytes a second
  are the bot's, on the scratch build.
- **Events from turns in place, bumps, jumps, a battle lock and an encounter** in the byte runs.
  Their rows have the same columns as the `Move` and `StopReleased` rows counted.
- **Why the tick's rows cost a fifth more on the `Accept` build** than on the `Tick` build.
- **The rest of the budget's population.** The bot fills one zone of 50; the other 950 clients
  are absent, so the server is idle apart from that zone.
- **What a client has drawn when a server without confirmed reads loses a transaction.** The
  runs measure the delay confirmed reads add, not what they protect.
- **A bump, a jump and a turn in place on their own.** The walk with a turn has straight steps,
  one turn made at a walk, and a stop. The drawn duration of no other move is taken, and a
  walk's first and last steps are not in the step durations.
- **A stalled downlink, and a stall of the watcher's own link.** Every stall the rig runs freezes
  the walker's uplink: the stall rows on a local link, and the door and encounter rows' stall kinds
  on every link ("The A/B night: three renderers on the rig's rows"). The pilot's `loss-stall` profile holds both pages' uplinks for 200 to
  400 ms on a 40 ms link.
- **Which rows raise B's jitter estimate.** The delay in use is logged at every frame; the
  estimate's inputs are not.
- **The walk with a turn on a quiet machine.** The load average is in the sections; the walks
  with a long frame are counted, not removed.
- **Why one walker's uneven uplink makes a whole tick's rows arrive less evenly**, and what
  takes the fifteen walkers off their lanes after 145 s ("Fifteen walkers and one watcher").
