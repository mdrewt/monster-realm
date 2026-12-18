# The overnight experiment: `Delta`'s percentile and the watcher's rig rows

**What this records.** The plan of the experiment that chooses `DELTA_PERCENTILE`
(`client/src/net/serverClock.ts`) and measures the watcher (`client/src/render/remoteTimeline.ts`)
on a link, and the runner that carries it out unattended (`scripts/net-experiment/`). The runner
spends no model tokens: node and shell drive the two-browser rig of `docs/remote-timeline.md`. The
operator starts each night by hand. The data stays outside the repository; the tables derived
from a night are in `docs/remote-timeline.md` ("The overnight run"), and "The first night" below
is that night's record as a run.

The measures are defined in `docs/remote-timeline.md`, "What is measured" and "Measures on any
path of the mix". This document cites them and does not restate them.

## Terms

- **Variant.** A client build that differs from the commit only in `DELTA_PERCENTILE`: P75, P90
  and P95. The tree is served as it is; a cell answers each page's request for
  `src/net/serverClock.ts` with the module its vite server serves, the one constant rewritten.
  A served module that does not hold the constant's line exactly once fails the cell, and the
  cell records the percentile it served (`cells/<cell>.facts.json`). Every variant is served
  with `VITE_MR_REMOTE_WATCHER=on`. Both pages of a cell load the variant. Only the watcher's drawing reads `Delta`
  (`remoteTimeline.ts`), so the walker's inputs do not depend on it.
- **Link.** What both pages' sockets are routed through (`client/e2e/netProfiles.ts`):
  - `local`: routed, no delay.
  - `c100`, `c150`, `c250`: that many milliseconds on every message, each way.
  - `u40-120`, `u20-140`: each message's delay drawn uniformly from the range, each way, in
    order, from a seeded generator (`createUniformLink`, `scripts/net-profiles.mjs`).
  - `heavy-tail`, `bursty`, `ramp`, `loss-stall`, `step`: the committed traces of
    "Link profiles", tuning or held-out.
- **J**, the jittery set: `u40-120`, `u20-140`, `heavy-tail`, `bursty`, `ramp`, `loss-stall`. No
  recorded profile is committed, so J has no recorded member; the runner adds every profile
  `recordedSplit` returns, and today that is none.
- **Cell.** One variant on one link at one frame rate in one pass: a fixed number of walks by one
  walker browser watched by one watcher browser, on one database of its own.
- **Lane.** A set of CPU cores that runs one cell at a time: the cell's two browsers, its vite
  server and its replay timers are pinned to it (`taskset`). The SpacetimeDB host is one process
  for all lanes, pinned to cores no lane has.
- **Walk.** One pattern walked by A and watched by B, recorded as one row.
- **Warm-up walk.** One of the three walks a cell makes before its first counted walk, and
  again before the first walk after a restart: recorded with `warmup` set, in no countable set.
  They fill the watcher's clock and `Delta` windows after the join.

## The walk-pattern mix

Every percentile cell (calibration, pilot, stage 2) walks the same kind of sequence: walk k's
pattern is drawn from a seed of (link, frame rate, pass, split, k) and from nothing else (the
calibration's from its own name and k), so walk k
of every variant in a cell group is the same pattern with the same key timings. The variant is
not part of the seed.

**Classes.** A partition: the generator draws the class first, then the parameters, and each
walk is in exactly the class it was drawn as.

| Class | Share | What A does |
|---|---|---|
| `straight` | 28 % | Holds one direction for n tiles, no turn. |
| `turns` | 18 % | A held walk with 1, 2 or 3 turns of 90°, made at a walk. |
| `reversal` | 10 % | A held walk with 1 to 3 turns, at least one of them 180°. |
| `tap` | 10 % | Facing its direction, presses for 40 to 180 ms: one step. |
| `turn-walk` | 10 % | Starts facing another way, presses and holds: turns in place, then walks n tiles. |
| `stop-go-quick` | 8 % | Walks, lets go 0.1 to 0.4 of a step into a slide and presses again 20 to 60 ms later, before that slide ends: the client sends a `release_move` and a `Face`, and its next `Step` leaves on time. |
| `stop-go-real` | 8 % | Walks, lets go, stands on the tile for 200 to 500 ms after the slide ends, presses again and walks on. |
| `bump` | 8 % | Holds a direction into a blocking tile and keeps the key down 200 to 500 ms after reaching it. |

**Parameters.**

- Every draw is uniform unless stated. Lengths are skewed short: a leg is 1 + ⌊u² × (max − 1)⌋
  tiles for a uniform u, where max is what the open region allows from that tile in that
  direction (at most 18: row 7 of zone 1 is open from x = 1 to x = 21, and two open tiles stay
  beyond a path's end). A walk has at most 24 steps: a leg that would pass the cap is cut to it.
- `turns` has 1, 2 or 3 turns, each left or right. `reversal` has 1, 2 or 3 turns, exactly one
  of them 180°, at a uniform place among them. `straight`, `tap`, `turn-walk`, `stop-go` and
  `bump` walks have no turn.
- A `tap` is one tile. A `stop-go` walk has one interior stop; each of its two parts is 1 to 8
  tiles by the length rule. A `bump` runs from its start to the tile before the nearest tile
  that cannot be walked on in its direction: 1 to 18 tiles, whatever the map gives.
- Every class but `turn-walk` starts facing its first direction: where the walk before left A
  facing another way, A turns in place (a tap, not recorded) before the lead-in. A `turn-walk`
  starts facing a direction other than its first.
- A turn is made in the page, in the frame that first reads A's predicted tile on the corner:
  the next direction's key goes down and the held one up in the same frame (as the walk with a turn does).
- The release falls at a phase of a step drawn from 0.05 to 0.75: the page lets go that
  fraction of `STEP_MS` after the frame that first reads the predicted tile on the walk's last
  tile. The cadence sender sends the next step on the frame a slide ends, and a key fires in a
  frame callback that runs after the game's, so a release must land a frame before that one:
  0.75 leaves one 30 Hz frame and 17 ms. Phases from 0.75 to 1 are not walked.
- Each trigger (a turn, a release, a re-press) fires once. In every frame the page also checks
  the predicted tile against the planned path and its two tiles of margin; off them, or with a
  context above the world on the stack, it lets go of every key and marks the walk aborted.
- Before the first key B has drawn A at rest for four steps plus an offset: the fractional part
  of k × 0.618, times `STEP_MS`. The link's `startWalk(k)` is called at the start of that
  lead-in, and the first key goes down the lead-in's length after it, in the page; the row
  records the trace time of the first keydown and `carriedMs`.
- Every key change is fired by the page itself in a frame callback. The test runner sends the
  whole key plan to the page once, before the lead-in.
- The keydown is not tied to the server's tick. The server applies an input when it accepts it
  and publishes it at once as an event, so the first pixel does not wait for a tick; the row
  holds the keydown's time for a later check.

**Paths.** The generator reads `game-core/content/zone_maps/000-core.ron` and
`game-core/content/npcs/000-core.ron`, and a cell refuses to start when the page's wasm map
(`__game().map`: `walkable`, `grass` and `terrain`) differs from what the generator read. A tile is
**open** when it is floor or path (not tall grass, not sand), not a warp, not the watcher's tile
(2, 5), not an NPC's tile and not next to one. The **region** is the set of open tiles
connected to the anchor (10, 7). Every tile of a path is in the region. Two more open tiles lie
beyond the path's end along its last leg and one beyond every corner along the incoming leg,
except at the end of a `bump`, where the next tile blocks. Each pattern starts where the one
before it ended. When no path of the drawn class fits from there (40 seeded attempts), the plan
moves A to the anchor by single hook steps first; that repositioning is part of the seeded
plan and is counted on the next walk's row (`reposition_steps`). A walker found off its planned
start is walked to it the same way before the lead-in, which also counts there.

**What counts.** A walk whose predicted tiles, in order, differ from the planned path's, or
that the page aborted, is recorded with `off_plan` set and leaves every countable set. `bump`
walks are reported only and leave every gated denominator, the first pixel's included: the
watcher draws a bump as no displacement, so their overshoots and recoils are 0 by construction.
Of 120 walks about 98 count for the first pixel (every class but `turn-walk` and `bump`). A walk
that reaches sand and starts a battle fails its cell. Encounter stops are not in the mix.

**The walk window W** is 11 s (`PROFILE_WINDOW_MS`). The longest walk of the mix is 1.0 s of
lead-in; at most 24 steps (4.8 s), three corners at one tick each or one stand (0.6 s) and the
release phase (0.2 s); and up to 1.9 s from the release to the end of the recording: 8.5 s. 11 s and the traces' 120 s share no factor above 1 s, so walk k reads from
trace second (11 k) mod 120 and a cell of 120 walks starts once at each of the 120 whole seconds
of the trace: 120 distinct offsets. A per-message link has no trace; `startWalk(k)` reseeds each
lane's generator from (seed, k, direction).

## Stage 1 (the first night)

In order: the calibration, the watcher's rig rows on P95, the pilot, the agreement cells.

### The calibration

A lane is three logical CPUs at every lane count. The P95 build walks the mix on `c100` at
60 Hz with the sidecar running, 60 counted walks a lane, every lane the same 60 (one seed): in
1 lane, then at each of 2, 4, 6 and 8 lanes that fits the machine, then in 1 lane again. A count
fits when three CPUs a lane and two more, for the host and the runner, are within the logical
CPUs the runner sees; a count that does not fit is not run. On a machine that fits all four that
is six runs of about 3.4 minutes with their setup: 21 minutes. The
two 1-lane runs pooled are the baseline. Each count's pooled walks are compared with it:

| Measure | Tolerance, fixed before any run |
|---|---|
| Share of walks with a long frame (on A or on B) | within 1 percentage point |
| First pixel, median | within 5 ms |
| First pixel, 95th percentile | within 5 ms |
| Replay lateness, 99th percentile over messages (a message's delivery after its scheduled time) | at most 2 ms above the baseline's |

- The two 1-lane runs are compared with each other by the same four tolerances. When they
  differ by more, the comparison cannot tell contention from drift, and the runner goes on with
  1 lane and says so.
- Otherwise it takes the largest count L for which L and every smaller count pass all four.
  When no count above 1 passes it goes on with 1 lane and says so.
- `calibration.json` holds every run's four figures, pooled and per lane, the long frames per
  1,000 frames, and the decision. A count with a cell that failed, and every count above it,
  is not taken; when a 1-lane run is not whole the runner goes on with 1 lane. `--lanes N`
  skips the calibration and is recorded in the manifest as the operator's choice.

`c100` is used because every message passes a replay timer there. The percentiles of 60 to 480
walks are noisy against these tolerances when the machine's own long frames are frequent; the
noise can only lower the count chosen.

### The watcher's rig rows (P95)

Each walks the protocol its bound is defined on (`docs/remote-timeline.md`, "The rig", "A walk
with a turn", "A stalled uplink"): its path, its key plan, its links and its walks a cell. As in
the mix, the page fires every key change in a frame callback that runs after the game's, the
first keydown included, so a keydown falls at a fixed phase of the walker's frame.

| Rows | Protocol | Links | Rates | Walks a cell | Cells |
|---|---|---|---|---|---|
| y2.8, y2.14 | press from rest, 650 ms | `local`, `c100`, `c150`, `c250`, `u40-120`, `u20-140` | 60, 30 Hz | 50 | 12 |
| y2.9, y2.10, y2.12, y2.14, y2.15, y2.19, y2.20 (delay on before join) | the 20-step walk with a turn | the same six | 60, 30 Hz | 200 | 12 |
| y2.9 (stall), y2.10, y2.11 | the five stall rows | `local` | 60, 30 Hz | 100 | 10 |
| y2.15, y2.20 (delay switched on after join) | the walk with a turn; the link is `local` through the join and the three warm-up walks, and the delay starts at the first counted walk (a cell resumed after a restart starts it at its first walk then: `since_switch_ms` says how long before each walk) | `c100`, `c150`, `u40-120`, `u20-140` | 60, 30 Hz | 20 | 8 |

Not run by the runner: y2.16's fifteen walkers and its hostile walker, y2.17's three records
(the jittery walker's delay on one direction or in another zone, the lateness of event stamps,
the staircase), and `wr261204-m.4`'s encounter stop. They need a crowd of pages, a client that
sends past the page's own sender, an arrival stamp for events, and a protocol that walks onto
an encounter tile; the two-page engine has none of them. Until they run, y3.3 (c) is checked on
y2.8 to y2.15 only.

### The pilot

P75, P90 and P95 on every link of J at 60 Hz, tuning traces, one pass, 120 walks a cell: 18
cells. 120 walks cover every offset of a trace once, and about 98 of them count for the first
pixel. The pilot's question is the difference of the 95th percentiles, by nearest rank.
`stage2-plan.json` reports it with a paired percentile bootstrap interval (2,000 seeded
resamples of the walks that count in both variants, the same nearest-rank percentile); the
candidate rule does not use the interval. The bootstrap treats walks as independent, which they are not
quite (`Delta`'s window spans the walk before).

### The agreement cells

P75, P90 and P95 on `local`, `c100`, `c150` and `step` at 60 Hz, 50 walks a cell: 12 cells,
reported and not judged (the three variants are expected to agree on the even links).

### Length

From the dry run's timings ("Dry run"), with room added: a mix walk is taken as 3 s of wall
time, a press 5.5 s, a walk with a turn 6.6 s, a stall walk 8.5 s, and a cell's setup
(database, vite, two browsers, the join) 25 s. The runner uses the same figures for a cell's planned duration.

| Part | Cells | Walks | Lane-minutes |
|---|---|---|---|
| Rig rows: press | 12 | 600 | 60 |
| Rig rows: walk with a turn | 12 | 2,400 | 269 |
| Rig rows: stall | 10 | 1,000 | 146 |
| Rig rows: switch after join | 8 | 160 | 21 |
| Pilot | 18 | 2,160 | 116 |
| Agreement cells | 12 | 600 | 35 |
| Sum | 72 | 6,920 | 646 |

Stage 1 is the calibration's 21 minutes plus 646 lane-minutes divided by the lanes: 1.7 h at 8
lanes, 2.1 h at 6, 3.0 h at 4, 5.7 h at 2, 11.1 h at 1. A slot lasts as long as its longest
cell, so a night runs somewhat longer than the division says. Before it starts the rig rows the
runner projects the night from the lanes chosen and, while the projection is over 8.5 h,
applies the next of these cuts, naming each in `progress.log` and the manifest:

1. The agreement cells are not run (they are reported only): 35 lane-minutes.
2. Walk with a turn: 100 walks a cell. A recoil rate with no event has an upper end of 3.6 per
   100 stops in place of 1.8: 132 lane-minutes.
3. Stall rows: 50 walks a cell. y2.11's "0 of 100 walks" becomes 0 of 50: the upper end of the
   exact 95 % interval for no event rises from 3.6 to 7.1 per 100 walks: 71 lane-minutes.
4. Walk with a turn: 60 walks a cell, an upper end of 6.0 per 100 stops: 53 lane-minutes.

At 2 lanes or more no cut is made. At 1 lane the first two leave 21 + 479 minutes: 8.3 h. No
cut is made to the pilot. A projection still over 9 h after every cut is said in
`progress.log` before the rig rows start.

## Stage 2 (a second night, only for a candidate)

When stage 1 ends the runner computes stage 2 from the pilot's rows, writes it to
`stage2-plan.json` and prints one line.

- **Candidates.** A variant other than P95 is a candidate when, on every link of J, its pilot
  95th-percentile first pixel is at least 10 ms below P95's (y3.3 (b)), each taken by nearest
  rank over the walks countable for the first pixel.
- **None.** Stage 2 is skipped. The line is
  `STAGE2 skipped: P95 stands on (b); no variant is 10 ms below it on every link of J`.
- **Otherwise** the line is `STAGE2 needed: candidates <names>; <n> cells, about <h> h at <L> lanes`,
  and stage 2 runs, in this order:
  1. P95 and the candidates on every link of J, tuning traces, at 60 and 30 Hz, in two passes.
     Pass 2 runs the variants in the reverse order.
  2. The rig rows of stage 1 for each candidate, at the walk counts of the table above with no
     cut (y3.3 (c); P95's are stage 1's, which a cut may have made shorter).
  3. P95 and the candidates on J's held-out traces at both rates in two passes. Their pattern
     seeds carry the split's name, so no held-out walk repeats a tuning pattern, and a
     per-message link takes a different seed.
- **Undecided.** When a pilot cell is missing, failed, or has fewer than 60 walks countable for
  the first pixel, no rule is applied. The line is
  `STAGE2 undecided: pilot cells <names> are incomplete; run stage1 again with --retry-failed`.
- **Sizing.** Walks per link and variant, pooled over the two passes and the two rates = 800 ÷
  the share of the pilot's walks that were countable for the stop (the two gated counts, an
  overshoot past the last tile and a 3 px recoil at the stop, have the same countable walks),
  and no fewer than the walks that give 1,600 tiles of stand-still window (no event in 1,403
  tiles has an upper end of 0.263 per 100 window tiles at the 97.5 % bound the interval uses).
  A cell is a quarter of that, rounded up to a multiple of 120, so every trace offset is read
  equally often. The seeded plan has about 91 % of its walks countable for the stop (every
  class but `bump`) and, its walks being short (3.4 steps on average), about 1.9 window tiles a
  walk: 240 a cell gives 960 walks, about 875 countable and about 1,800 window tiles. The next
  size, 360 a cell, is taken when the pilot's own figures are under 83.4 % countable or under
  1.67 window tiles a walk. The pilot ran at 60 Hz; `stage2-plan.json` records both figures,
  and a 30 Hz cell's own are in its rows.
- **Leaving early.** Before a mix cell starts the runner pairs the variant's finished walks on
  that link and split with P95's (same rate, pass and k) and, for each gated count, asks whether
  y3.3 (a) could still hold if every remaining countable walk of that link and split were clean
  in both variants. The remaining countable walks are known from the seeded plan; the
  stand-still windows they will add are taken as the mean window of the pairs so far. When it
  could not, the variant's remaining cells on that link, of both splits, are recorded as
  `left-early` with the counts, and are not run. This is a futility rule on the assumption of a clean finish: a finish in which P95
  alone had many more events could still have met the bound, and that case is given up. The
  variant's other links run on, so the table a decision would need stays whole.
- **The interval** of a variant's difference from P95, per link:
  - Counts per 100 stops (overshoots, 3 px recoils): over the paired countable walks n, with b
    walks where only the variant has the event and c where only P95 has it, the upper end is
    the Clopper–Pearson upper bound of b of n at 97.5 % less the Clopper–Pearson lower bound of
    c of n at 97.5 %. The two one-sided bounds make it a conservative exact 95 % interval. With
    b = c = 0 and n = 800 it is 0.46 per 100.
  - Excess stand-stills: the same with exact Poisson bounds on the two event totals over the
    paired walks' window tiles, per 100 window tiles. y3.3's 0.05 per walk was set on the walk
    with a turn, whose window is 19 tiles: the bar is 0.263 per 100 window tiles.
- **Length.** A mix cell of stage 2 of 240 walks takes about 12.4 minutes with its setup, one of
  360 walks 18.4. Per candidate: 48 mix cells (596 lane-minutes at 240 walks, 885 at 360) and
  the rig rows (496 lane-minutes); P95's 48 mix cells are run once.

  | Candidates, walks a cell | Cells | Lane-hours | 8 lanes | 6 lanes | 4 lanes | 2 lanes |
  |---|---|---|---|---|---|---|
  | 1, 240 | 138 | 28 | 3.5 h | 4.7 h | 7.0 h | 14.1 h |
  | 1, 360 | 138 | 38 | 4.7 h | 6.3 h | 9.4 h | 18.9 h |
  | 2, 240 | 228 | 46 | 5.8 h | 7.7 h | 11.6 h | 23.2 h |
  | 2, 360 | 228 | 61 | 7.6 h | 10.1 h | 15.2 h | 30.4 h |

  No cut is planned: one candidate at 240 walks a cell fits one night at 4 lanes or more, and
  two at 6; anything slower takes more nights, and the line stage 1 prints gives the hours. The command
  stops starting slots once the next one would end past `--max-hours` (8.5), prints
  `STAGE2 not finished: <n> cells left; run the same command again`, and the same command on a
  later night resumes. Each night is one command.
- **For the analysis.** In stage 2 each trace offset is read about eight times per link and
  variant, so walks are not independent draws, and the exact bounds assume they are. The rows
  carry the offset (`walk_k mod 120`), so a check by offset is possible. y3.3 (a) is read per
  link and split: the tuning table decides and the held-out table checks it. The pilot's 120
  walks are the first 120 of stage 2's pass 1 at 60 Hz on the tuning traces (the stage is not
  in the seed), so the walks that picked a candidate are among those that judge it there; the
  held-out traces, pass 2 and 30 Hz share none.
- Once every candidate has left a link, P95's remaining cells on it are recorded as
  `left-early` too: they would pair with nothing.
- Not run: y2.16's fifteen-walker phase (above).

## How a stage runs

- **The tree.** The runner serves the checkout it is started from. It refuses to start on a
  tree with uncommitted changes to tracked files, records the commit, and checks both again
  before every slot: a change stops the run. Each lane's vite server
  (`scripts/net-experiment/vite-server.mjs`) has its own cache directory, no hot reload and no
  file watcher, and a rig page's socket to it is answered by one that never speaks. A row counts
  its pages' reloads, which must be 0.
- **Lanes.** A lane is three logical CPUs, the same ones at every lane count. The runner pins
  lane i's cell to them, and the SpacetimeDB host and itself to the CPUs left when as many
  lanes as the machine has room for (three CPUs each and two over, eight lanes at most) have
  theirs. The sidecar runs in Docker's own machine and is not pinned. One cell runs in a lane at
  a time: a child process group (the cell, its vite server, its replay link) and two browsers
  whose profiles are under the lane's directory, with a database of its own. The host is the installed `spacetimedb-standalone`, started by the runner on port
  3970 with its data directory and keys under the run directory; a taken port stops the start,
  so the runner never attaches to a host it did not start. A calibration that was interrupted
  is run again whole. Lane i's vite server is on port
  5470 + i.
- **Slots.** The stage's cells are listed group by group (a group is a link, a rate, a pass and
  a split; its cells are the variants, in the reverse order for pass 2). A slot is the next L
  cells of the list; the cell at place p of slot s runs in lane (p + s) mod L. The cells of a
  slot set up, wait for each other, and start walking together; the next slot starts when the
  last has ended. So the variants of a group walk at the same time on the same machine. Over a
  list long enough every variant passes through every lane; within one pass of a link the
  variants' cell counts in a lane differ by at most one. A slot is cut every L cells whatever
  the groups, so a group's variants walk in the same slot or in two neighbouring ones; every
  slot but a stage's last is full when no cell is skipped, so each cell walks beside L − 1
  others. `cells.jsonl` has every cell's slot, start and end, for an analysis that wants to
  know what ran beside a cell.
- **A cell that fails or stalls.** A cell has a planned duration (its walks × the timed walk,
  plus its setup). A child that exits with an error, or is still running at twice its planned
  duration, has its process group killed and is recorded in `cells.jsonl` as `failed` or
  `stalled` with its error text and log path. The run moves on; the rest of the slot waits for
  a stalled cell's deadline. Before a cell starts the runner checks that the lane's port is
  free, and kills what a dead cell of this run left on it. Three failures in a row in one lane stop that lane and
  raise `lane_stopped` in the heartbeat. `--retry-failed` on a later start runs failed cells
  again.
- **Time that did not pass.** The runner ticks once a second. A gap of more than 30 s between
  ticks (the machine slept) is added to every deadline and written to `progress.log`.
- **Heartbeat.** Every 15 s while a slot runs the runner rewrites `heartbeat.json` (time, cells done, failed and
  left, walks done, each lane's cell and walk) and appends a line to `progress.log`: cells done
  of total, elapsed, projected end.
- **Restart.** A walk's frames are written first and its row second, each as one append; a
  walk cut between the two is walked again, and the later of its two frames lines is its
  row's. On a
  start with an existing run directory the runner takes the directory's lock (a second runner
  on it refuses), kills what a dead runner left running (its cells, their browsers and vite
  servers, its host), checks the commit and the plan hash, cuts a last line with no newline, keeps every row,
  skips finished cells and resumes an unfinished cell at its first walk without a row, after
  three warm-up walks. Rows written after a restart carry `attempt` above 1.
- **Stop.** `just net-experiment stop` creates `STOP` in the run directory; each lane ends its
  cell after the walk in progress, and the runner exits.
- **Disk.** The runner refuses to start cells whose estimated disk use would leave less than 5 GiB
  free (`scripts/net-experiment/disk.mjs`). A new stage 1 is checked before calibration: the uncut
  plan, the calibration's cells, and samples and export hours to `--max-hours`, the length the cuts
  fit the stage to (about 16.6 GB at the default 8.5 hours, 11.2 GB without the sidecar); the dry
  run skips this check. Each stage's remaining slots are checked again before their first cell, a
  slot lasting as long as its longest cell, with the export hours of those slots only; nothing
  left to run is not checked. Before each slot the runner checks for 5 GiB free and stops with a
  message under it. The estimate counts a walk's frames at about 28 KB, the host's data directory at
  about 11 MB a cell, a sample of the host's metrics at about 19.3 MB, one a minute (6.3 GB over 326
  samples on the first night), and the sidecar's export at 0.6 GB an hour (its largest hour on the
  first night was over 512 MiB). The metrics sample can grow with the number of databases, so the
  estimate is a floor.
- **Sidecar export.** At the end the runner exports the sidecar's samples an hour at a time, each
  response streamed to its file (`scripts/net-experiment/export.mjs`), so no hour is held as one
  string. Each hour's query ends 1 ms before the next hour starts, as a range query includes both
  ends. A file whose stream fails is removed and the export goes on to the next, as it does after
  a refused answer; a query the sidecar does not answer at all (a network failure, or the 600 s
  timeout before any answer) ends the export, the files after it skipped. A timeout during a
  streamed body is a failed stream. The failures are logged together at the
  end.

## The run directory

`~/mr-experiments/<run-id>/` unless `--run-dir` names another. It is the only record.

| File | Holds |
|---|---|
| `manifest.json` | git SHA, the variants' build flags, the plan and its hash, lane count and pinning, start and end times, machine facts, the client's resolved telemetry config (which must be disabled), the sidecar's services |
| `schema.json` | every column of `rows.jsonl`: name, type, unit, meaning |
| `rows.jsonl` | one line per walk, append-only |
| `frames/<cell>.jsonl` | the two pages' per-frame recordings of each walk, so a measure can be recomputed |
| `cells.jsonl` | one line per cell start and end: state, error, duration |
| `calibration.json`, `stage2-plan.json` | the two computed decisions with their inputs |
| `heartbeat.json`, `progress.log` | where the run is |
| `logs/` | each cell's output, each page's console errors, the host's module log of each database whose cell ended by itself (a killed cell leaves none), the build's and the host's output |
| `machine.jsonl` | load average, CPU and memory every 15 s, sampled by the runner |
| `host-metrics.jsonl` | the host's `/v1/metrics` every 60 s, fetched by the runner |
| `cells/`, `specs/` | each cell's last status, what it served (`<cell>.facts.json`) and the spec it was started with |
| `prometheus/` | the host's series and the machine's load, memory, CPU and pressure series from Prometheus, an hour a file, exported at the end of a night when the sidecar came up |
| `stdb/`, `vite-cache/`, `tmp/`, `pids/`, `barrier/`, `lock` | the runner's working state |

A row names: stage, slot, lane, cell, variant, link, the traces' SHA-256, pass, frame rate, walk
index, seed, attempt, the pattern's class and parameters (turn count and kinds, start facing,
pause regime), every measure with a countable flag (a measure that does not apply is `null`,
never 0), the first keydown's and the measured stop's trace time, `carriedMs`, whether each
interior stop reached the server, long frames and the median frame interval of each page, the
messages each lane carried and a histogram of their replay lateness, each page's clock skew at
the walk's start and its largest change by the end, page reloads, and the machine's load. A
walk's interior stop counts as sent when B received two or more `StopReleased` events in the
walk. A stall row adds when the stall began, its length, and B's withdrawal after it began (the
longest backward run in pixels and the start of the first of 3 px or more). The planned path, the key plan
and the times the keys fired are in the walk's line of `frames/`.

**The sidecar.** `scripts/net-experiment/sidecar/compose.yml` starts Prometheus scraping
node_exporter and the host's `/v1/metrics` every 15 s, on port 9470; `compose.watch.yml` adds
Grafana for an operator who starts it by hand. Every port is bound to 127.0.0.1 and Grafana's
admin password is taken from the operator's environment, with no default. Under Docker Desktop
node_exporter reports Docker's virtual machine, not the WSL machine the rig runs on, so
`machine.jsonl` is the machine's record. `--no-sidecar` starts none. Alloy, Loki, Tempo and the browser's OTLP path do not run, and `ops/observability/`
is unchanged. Browser telemetry is off in every rig page. A sidecar that does not come up does
not stop the run: the manifest records `sidecar_ok` and each service's state, and the runner's
own samples of the machine and of the host's metrics are the record either way.

## Commands

```sh
just net-experiment stage1                       # night 1
just net-experiment status                       # where the newest run is
just net-experiment stop                         # end after the walks in progress
just net-experiment stage1 --run-dir <dir>       # resume night 1
just net-experiment stage2 --run-dir <dir>       # night 2, and again to resume it
just net-experiment dry-run                      # both stages, a few walks a cell, two lanes
```

`--lanes N` takes a lane count without the calibration, `--max-hours H` moves the 8.5 h that
stage 1's cuts are fitted to and that stage 2 stops starting slots at, `--retry-failed` runs failed and stalled cells again, and `--no-sidecar`
starts no sidecar. A stage needs `client/node_modules` (`npm ci` in `client/`), a committed
tree, ports 3970, 5470 to 5477 and 9470 free, and the machine left alone: no builds, no other
runs, no sleep. Start it where closing the terminal does not end it (`tmux`, or `setsid
nohup`): the runner ends its children when it is told to end, and a later start on the same
run directory kills what a runner that died left behind. It kills only processes started with
a path under that directory's `specs/`, `tmp/`, `vite-cache/` or `stdb`.

## Dry run

`just net-experiment dry-run` runs both stages on a short plan in 2 lanes, in a run directory
of its own (`~/mr-experiments/dry-<time>-<commit>`), and ends with `DRY RUN ok` or
`DRY RUN NOT ok` and a report (`dry-run.json`). It takes about 25 minutes.

- **Stage 1**: a calibration of 3 walks a lane at 1, 2 and 1 lanes (its decision is recorded
  and not used: the dry run takes 2 lanes), one press cell, one walk-with-a-turn cell at 30 Hz,
  the five stall cells, one switch-after-join cell, the pilot's 18 cells at 4 walks each and the
  three agreement cells on `step`.
- **A stalled cell.** One agreement cell is made to hang after the barrier. It must be recorded
  as `stalled` and the run must go on.
- **A restart.** The dry run kills the runner of stage 1 (SIGKILL) once the pilot has written five
  rows, and starts it again on the same directory. No counted walk may have two rows, and rows
  after the restart carry `attempt` 2.
- **Stage 2** with P75 taken as a candidate whatever the pilot says: `u40-120` at both rates
  and `heavy-tail` at 60 Hz, both passes, both splits, 4 walks a cell, and four rig cells for
  P75. No bound can hold on cells this short, so the leave-early rule is applied on
  `heavy-tail` only: P75's remaining `heavy-tail` cells must be recorded as `left-early`.
- The plan of stage 2 is `needed` in the dry run only when the pilot's four walks happen to make a
  candidate; the unit tests of `plan.mjs` cover the three lines.

The run of 2026-12-13 (commit `30166a4d`, a 32-thread WSL2 machine with other work on it: load
average up to 11) ended `DRY RUN ok` in 23 minutes:

| | |
|---|---|
| Cells planned, whole | 57, 50 |
| Not whole | the hung cell (`stalled`) and the six `heavy-tail` cells after the first pair (`left-early`: P75's, and P95's once P75 had left) |
| Failed cells | 0 |
| Rows, counted rows | 358, 190 |
| Counted walks with two rows | 0 |
| Rows written before the kill, rows with `attempt` 2 | 80, 8 |
| Walks off plan or aborted, page reloads | 0, 0 |
| Page requests off the vite origin | 0 |
| Calibration (3 walks a lane, not used) | 2 lanes passed |
| Sidecar | up in all three starts, both targets `up` |
| Lost release (`lostrel`), both walks | the stall began 1 ms before the release; B drew the walker at rest 3.2 s after it |
| Mean wall time of a walk | mix 2.8 s, press 5.4 s, walk with a turn 6.6 s, stall 7.8 s |
| A cell's setup, median (range) | 18.0 s (13.2 to 21.4) |

"Length" takes these rounded up, with more room for a stall walk (8.5 s) and for a setup beside
more lanes (25 s). The dry run's figures are a check of the machinery and are not results: 4
walks a cell say nothing about a variant.

## The three-arm verdict

`scripts/net-experiment/verdict.mjs` gives ruling M10's verdict on a three-arm night (harness spec
`wr261204-z1.10`): arm O is the head build with the watcher off, W1 the first night's watcher
(`db32b1a7`) and W2 the head build with the watcher on. It reads walk records, not rows: a record
is one walk of one arm, `{ arm, cell, pair, cluster, seed, measures }`, and each measure is in one
of three states: it does not apply (no battle fired, no straight move drawn, no withdrawal to
time), it has a value, or it applies with no value (a flagged walk). A comparison pairs W2 with
its comparator over the walks that have a value in both, resampled 10,000 times by cluster within
each cell from the seed the night's request states. Each (c) and (d) comparison's p-value, the
share of resamples at or below zero, is adjusted by Holm's method over all of them together, and a
comparison is worse when its adjusted p-value is below 0.05. `scripts/net-experiment/model.mjs` gives the
movement design's model figure beside each of W2's figures.

### The bound checks

Each check reads every W2 record of one cell that has a value; a cell with none meets its bound.
The first night's readings are in `docs/remote-timeline.md`, "The overnight run".

| Check | Rule | Measure | Rows | Links | Statistic | Bound | Criterion | First night's reading |
|---|---|---|---|---|---|---|---|---|
| B1 | (a) | `excess_stand` | turn, switch, tap, door walk | local, c100, c150 | share of walks with an excess stand-still (B's stands of 50 ms or more less A's own, above 0) | ≤ 0.03 | y2.9 | "Walks with an excess", B's count less A's |
| B2 | (d) | `excess_stand` | held1 stall | local | mean per walk; A's own stand through the stall cancels the stall itself | ≤ 0.3 | y2.9 ("beyond the stall itself") | 0.02 a walk at both rates |
| B3 | (d) | `withdraw_px` | held1 stall | local | walks with a backward run of 3 px or more after the freeze began | 0 | y2.11 ("withdraw nothing") | 0 of 100 at each rate |
| B4 | (d) | `withdraw_px` | held25, lostrel stalls | local | the longest backward run | ≤ 32 px (one tile) | y2.11 | 32.0 px, never more |
| B5 | (d) | `withdraw_start_ms` | held25, lostrel stalls | local | the latest, over walks that withdrew 3 px or more: from A's frame before the one in which its predicted tile last changes ahead of the freeze, to B's last frame before the backward run | ≤ 2,300 ms | y2.11 | 2,299.9 ms (60 Hz) and 2,266.9 ms (30 Hz) on the 2.5 s stall |
| B6 | (d) | `compressed_share` | press, turn, switch, tap, door walk, x2.3 | local, c100, c150 | mean per walk of moves drawn in 10 frames or fewer at 60 Hz, 5 or fewer at 30 Hz, over straight moves | ≤ 0.02 at 60 Hz, ≤ 0.04 at 30 Hz | y2.12 | 1.1–1.3 % at 60 Hz, 2.0–3.3 % at 30 Hz |
| B7 | (d) | `excess_stand` | crowd of 1 and of 3 | local | share of undelayed walkers' records with an excess stand-still | ≤ 0.03 | y2.16 | not run |
| B8 | (d) | `recoils_3px` | crowd of 1 and of 3 | local | records with a recoil of 3 px or more | 0 | y2.16 | not run |

Readings the criteria leave open:
- B6's first-night share is a ratio of totals over the cell; a record carries one walk's share, so
  the check is the mean of walks' shares. The two agree when every walk has the same number of
  straight moves, as the walk with a turn does (16).
- B7 and B8 have no first-night reading. A walk of the crowd gives one record per undelayed
  walker, and each record counts as a walk.
- B3 reads "withdraw nothing" as no backward run of 3 px or more, the threshold
  `withdraw_start_ms` uses.

### The verdict's other readings

- A comparison of (a) or (b) with no pair has no interval: a "below" check fails, and (b)'s "not
  shown to be more than 10 ms slower than W1" holds.
- A lacking cell fails each rule that reads that cell for that measure (any measure when the whole
  cell is missing), by a comparison or a bound, when it lacks in an arm the rule compares: O, W1
  and W2 in (a)–(c), W1 and W2 in (d). So O lacking `excess_stand` on an even turn cell fails (a)
  through its bound, and O lacking a crowd cell fails nothing.
- A measure lacks in an arm when every walk of the cell the measure applies to is flagged; walks it
  does not apply to (an encounter walk with no battle) are left out of that count, so an arm with
  none valued and some flagged lacks rather than leaving the cell unpaired. A measure that applies
  in a comparator's walks of a cell and in none of W2's lacks in W2, save `withdraw_start_ms`,
  whose absence (no withdrawal to time) is the good outcome. (Operator rulings of 2026-12-17 in
  harness spec `wr261204-z1`.)
- `unread` lists each scheduled cell no comparison and no bound reads (a crowd cell off `local`, a
  stall row on another link), and W2 is not favoured while it has any.
- The verdict favours W2 only when each rule reads something at 60 Hz and at 30 Hz, a comparison
  with at least one pair or a bound with a value (`uncovered` lists any rule and rate with none),
  as harness spec `wr261204-z1.10`'s "at both frame rates" asks.
- Comparisons and bounds allow 1e-9 for floating-point rounding: a bound is met within it, "below
  zero" is below -1e-9, (b)'s 10 ms against W1 is met within it, and a resample counts as at or
  below zero within it.
- A record is refused when its arm is not O, W1 or W2, it has no cell with a string `row_key`, its
  measures are not an object, its `pair` is not a string, its `cluster` is missing or (outside the
  crowd rows) not its `pair`, its measures are not exactly the eight, a measure's `applies` is not
  a boolean, an applying measure's value is neither a finite number nor null, or a stall record's
  `withdraw_px` does not apply (it applies always). A cell is refused
  when it is listed twice, its `row_key` is not one of the rows, its link not one of the six, or
  its rate not 60 or 30 Hz.
- (a)'s even-link bound is checked per cell, not pooled over a link's rows.
- A record whose cell the plan does not schedule is left out, after the record checks above.
- `unpaired` lists a cell and measure once, whichever comparator it has no pair against, unless
  `lacking` names that cell (or that measure there) in W2 or in any comparator a comparison of
  that cell and measure uses. A stall cell where some W1 walk withdrew and no W2 walk did is
  listed for `withdraw_start_ms`: W2 has no withdrawal to time, the good outcome, not a gap.

### The model figures

`modelFigure({ row_key, link, rate_hz, measure })` gives the movement design's figure (harness
`specs/monster-realm-v2/movement-design.md`) as harness spec `wr261204-z1.9` asks: the stand-stills
and recoils from the design's own model, the first pixel with the 20 ms buffer added, and at 30 Hz
the 60 Hz figure except the first pixel, 16–18 ms later. A ratio of rig to model is given for
stand-stills and recoils where the figure is above 0; every other figure gives a difference. A
range is compared against both ends. The figures are in the design's units, which the arm's mean
of each measure already is: `excess_stand` is extra stand-stills a walk, `recoils_3px` is per 100
stops and turns (each walk's value is 100 × its recoils over its counted stops and turns),
`compressed_share` is a share of steps, and the pixels and milliseconds are as measured.

| Measure | Rows | Link | 60 Hz | 30 Hz | Kind | Source |
|---|---|---|---|---|---|---|
| `first_px_ms` | press | local, c100, c150, u40-120, u20-140 | 41, 239, 338, 188, 181 | 57–59, 255–257, 354–356, 204–206, 197–199 | difference | §9's table (21, 219, 318, 168, 161) plus 20 ms; §9's 30 Hz rule |
| `first_px_ms` | press | c250 | 539 | 555–557 | difference | §10 (519) plus 20 ms; §9's 30 Hz rule |
| `excess_stand` | turn, switch | local, c100, c150 | 0 | 0 | difference | §9: the design's model agrees within 2× where nothing is noted, and the table is 0 |
| `excess_stand` | turn, switch | u40-120, u20-140 | 0.12, 0.27 | 0.12, 0.27 | ratio | §9, "Where the two models differ" |
| `recoils_3px` | press | local, c100, c150 | 0 | 0 | difference | §9, case 4 |
| `recoils_3px` | press | u40-120 | 2.0 | 2.0 | ratio | §9, "Where the two models differ" (per 100 stops) |
| `recoils_3px` | press | c250 | 38 | 38 | ratio | §10 (per 100 stops) |
| `compressed_share` | press, turn, switch | local, c100, c150 | 0 | 0 | difference | §9's table (0 %) |
| `compressed_share` | press, turn, switch | u40-120, u20-140 | 0.20–0.34 | 0.20–0.34 | difference | §9's table (20–34 %) |
| `off_tile` | press, turn, switch | local, c100, c150, u40-120, u20-140 | 0 | 0 | difference | §9's table ("end tile differs" 0) |
| `withdraw_px` | held1 stall | local | 0 | 0 | difference | §9's stall table (0 withdrawals) |
| `withdraw_px` | rel1 stall | local | 0 | 0 | difference | §9's stall table (0 recoil) |
| `withdraw_px` | held25, lostrel stalls | local | 32 | 32 | difference | §9's stall table (one tile withdrawn) |

Every other combination is not modelled, among them:
- `recoils_3px` on the turn and switch rows: the design gives recoils per 100 stops and per 100
  turns, not per walk of both.
- `recoils_3px` on the press row at u20-140: the design's own model gives no stop figure there, and
  harness spec `wr261204-z1.9` excludes the review's. That is also why z1.9's "case 4's own 30 Hz
  figures" (2.5 and 1.0 per 100 stops on u20-140) are not used: they are the review's figures. The
  even links' 0 is §9's case 4 row, which the design's own model does not differ from there (its
  "Where the two models differ" names only 40–120 ms and 20–140 ms).
- `excess_stand` on c250 (§10's 4.9 is a raw count), and on the tap, door-walk and stall rows.
- `lead_outside` everywhere (§9 gives a worst lead, not a share), `withdraw_start_ms` (§9's
  2,064–2,083 ms is the phantom's length, not from the last input), and every measure on the tap,
  door-walk, x2.3, door, encounter, crowd and turn1 rows.

## The first night

`just net-experiment stage1` on 2026-12-14, 00:21 to 06:06 UTC, at commit `ca510a9d`, on a
machine that gave the runner 8 logical CPUs. This is its record as a run; what it measured is in
`docs/remote-timeline.md`, "The overnight run".

| | |
|---|---|
| Lane counts that fit | 1 and 2, so the calibration ran 1, 2 and 1 lanes (10 minutes) |
| Calibration | 2 lanes passed; lanes `[5, 6, 7]` and `[2, 3, 4]`, the host and the runner on CPUs 0 and 1 |
| Cuts | none |
| Stage 1's 72 cells: projected at their start, taken | 5 h 23 min, 5 h 34 min, in 36 slots |
| Cells planned, whole | 76, 76 |
| Failed, stalled, restarted | 0, 0, 0 |
| Rows, counted rows | 7,388, 7,160 |
| Counted walks with two rows | 0 |
| Walks off plan or aborted, page reloads | 0, 0 |
| Page requests off the vite origin | 0 |
| The last line | `STAGE2 skipped: P95 stands on (b); no variant is 10 ms below it on every link of J` |
| Sidecar | up at the start; the export at the end wrote three of six hours and stopped with `Cannot create a string longer than 0x1fffffe8 characters` |
| Run directory, on disk in units of 10⁹ bytes (`du -sh` prints 8.1G) | 8.6 GB: `host-metrics.jsonl` 6.3 GB (326 samples), `prometheus/` 1.2 GB, `stdb/` 0.8 GB, `frames/` 0.2 GB |
