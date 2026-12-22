# The overnight experiment: the runner, the night and its record

**What this records.** The runner that measures the build it runs on, unattended
(`scripts/net-experiment/`): the night's rows, how a night runs, and the record read from its
rows, each figure beside its bound and the movement design's model figure, alone or against an
earlier night walked on the same plans. The runner spends no model tokens: node and shell drive
the two-browser rig of `docs/remote-timeline.md`. The operator starts each night by hand. The
data stays outside the repository; the tables derived from a night are in
`docs/remote-timeline.md`, and "The first night" below is the earliest night's record as a run.

The measures are defined in `docs/remote-timeline.md`, "What is measured" and "Measures on any
path of the mix". This document cites them and does not restate them.

## Terms

- **Build.** The client and the server module of the commit the runner is started on, with the
  renderer the client draws remotes with by default. Both pages of a cell load it, and every
  cell publishes its module. A page's build stamp (`window.__mrBuild`, from the served tree's own
  commit) must be the run's commit, or the cell fails; the page's watcher switch is recorded in
  the cell's facts (`cells/<cell>.facts.json`, `watcher`).
- **Link.** What both pages' sockets are routed through (`client/e2e/netProfiles.ts`):
  - `local`: routed, no delay.
  - `c100`, `c150`, `c250`: that many milliseconds on every message, each way.
  - `u40-120`, `u20-140`: each message's delay drawn uniformly from the range, each way, in
    order, from a seeded generator (`createUniformLink`, `scripts/net-profiles.mjs`).
  - `h20-400`: the crowd's hostile walker's uplink, drawn as those from 20–400 ms.
  - `heavy-tail`, `bursty`, `ramp`, `loss-stall`, `step`: the committed traces of
    "Link profiles", tuning or held-out.
- **J**, the jittery set the first night judged `DELTA_PERCENTILE` on: `u40-120`, `u20-140`,
  `heavy-tail`, `bursty`, `ramp`, `loss-stall`.
- **Row.** What the record reads a measure on (`row_key`): `press`, `turn`, `switch`,
  `stall:<kind>` for the five stall rows, the door, encounter and tap rows, and `crowd:1` and
  `crowd:3`; the calibration's walks are `calib`.
- **Cell.** One row on one link at one frame rate: a fixed number of walks by one walker
  browser watched by one watcher browser (a crowd cell: by fifteen scripted walkers and a hostile
  one, watched by one browser), on its lane's database, its data cleared.
- **Lane.** A set of CPU cores that runs one cell at a time: the cell's two browsers, its vite
  server and its replay timers are pinned to it (`taskset`). The SpacetimeDB host is one process
  for all lanes, pinned to cores no lane has.
- **Walk.** One pattern walked by A and watched by B, recorded as one row (a crowd walk: one row
  for each honest walker on the local link).
- **Warm-up walk.** One of the three walks a cell makes before its first counted walk, and
  again before the first walk after a restart: recorded with `warmup` set, in no countable set.
  They fill the watcher's clock and `Delta` windows after the join.

## The walk-pattern mix

The calibration walks the mix: walk k's pattern is drawn from a seed of the calibration's name
and k and from nothing else, so every lane walks the same patterns with the same key timings.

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
  tile. The cadence sender sends the next step on the frame a slide ends, and a key fires on a
  timer up to a frame interval after the frame callback it is met in, which runs after the
  game's, so a release must land a frame before that one: the mix walks at 60 Hz, where 0.75
  and the timer's frame leave 33 ms, two frames. Phases from 0.75 to 1 are not walked.
- Each trigger (a turn, a release, a re-press) fires once. In every frame the page also checks
  the predicted tile against the planned path and its two tiles of margin; off them, or with a
  context above the world on the stack, it lets go of every key and marks the walk aborted.
- Before the first key B has drawn A at rest for four steps plus an offset: the fractional part
  of k × 0.618, times `STEP_MS`. The link's `startWalk(k)` is called at the start of that
  lead-in, and the first key goes down the lead-in's length after it, in the page; the row
  records the trace time of the first keydown and `carriedMs`.
- Every key change is fired by the page itself, on a timer set in the frame callback its trigger
  is met in ("Key phase", below). The test runner sends the whole key plan to the page once,
  before the lead-in.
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

## The night

In order: the calibration, then every row once.

### The calibration

A lane is three logical CPUs at every lane count. The build walks the mix on `c100` at
60 Hz with the sidecar running, 60 counted walks a lane, every lane the same 60 (one seed): in
1 lane, then at each of 2, 4, 6 and 8 lanes that fits the machine, then in 1 lane again. A count
fits when three CPUs a lane and two more, for the host and the runner, are within the logical
CPUs the runner may use, read once when it starts (`Cpus_allowed_list`), before it pins itself to
the host's; a count that does not fit is not run. On a machine that fits all four that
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

### The rows

Each walks the protocol its bound is defined on (`docs/remote-timeline.md`, "The rig", "A walk
with a turn", "A stalled uplink"): its path, its key plan, its links and its walks a cell. Every
row runs once. A walk is fixed by its row, link, rate and index: the same path, key plan, key
phases, release point, stall and link seed on every night, whatever the commit, which is what
lets one night be compared with another walk by walk ("Against an earlier night"). A drawn link
(`u40-120`, `u20-140`) draws one delay a message in order, so where another build's server or
client sends other messages, the same step can be given another delay.

| Row (`row_key`) | Protocol | Links | Rates | Walks a cell | Cells |
|---|---|---|---|---|---|
| `press` | press from rest, 650 ms | `local`, `c100`, `c150`, `c250`, `u40-120`, `u20-140` | 60, 30 Hz | 50 | 12 |
| `turn` | the 20-step walk with a turn | the same six | 60, 30 Hz | 200 | 12 |
| `stall:<kind>` | the five stall rows | `local` | 60, 30 Hz | 100 | 10 |
| `switch` | the walk with a turn; the link is `local` through the join and the three warm-up walks, and the delay starts at the first counted walk (a cell resumed after a restart starts it at its first walk then: `since_switch_ms` says how long before each walk) | `c100`, `c150`, `u40-120`, `u20-140` | 60, 30 Hz | 20 | 8 |

- **Key phase.** Each key change of a walk is drawn a phase, uniform in [0, 1), from a stream
  seeded by the row, link, rate and walk (`keyPhases`, `rng.mjs`), so every night draws the
  same phases. The page fires a key change that phase of a frame interval after the frame its
  trigger is met in (a timer), or after the cell's answer for a key change the cell is told of
  first (a stall's start), so a keydown falls at a uniform point between two drawn frames.
  The row records the phases (`key_phases`) and the largest distance of a key change from its
  planned point (`key_fire_err_ms`).
- **Release point.** A walk with a turn releases its key at a uniform point of its last step,
  drawn from the seed of its row, link, rate and walk (`releasePhase`, `patterns.mjs`).
- **Steps taken.** `steps` is the path A took and `planned_steps` the path planned.

Not run by these rows: y2.17's three records.

### The door, encounter and tap rows

| Row (`row_key`) | Protocol | Links | Rates | Walks a cell | Cells |
|---|---|---|---|---|---|
| `x2.3` | `turn-tap`: a tap that turns the walker, then a tap that steps it | `local`, `c100`, `c150` | 60, 30 Hz | 50 | 6 |
| `tap` | `tap`: 8 taps along a row, each from the tile the last one reached | `local`, `c100`, `c150` | 60, 30 Hz | 200 | 6 |
| `door-walk` | a held walk North from (1, 12) through the door at (1, 5) into zone 0; B stands in zone 0 at (3, 3) | the six | 60, 30 Hz | 200 | 12 |
| `door:<kind>` | a walk into the door, by kind | the six | 60, 30 Hz | 64, 8 a kind | 12 |
| `encounter:<kind>` | a walk onto the grass at (4, 9) with its countdown primed, by kind | the six | 60, 30 Hz | 56, 8 a kind | 12 |

A door or encounter cell walks its kinds in turn: walk `k` is kind `k mod n` of the list
below, and its row is `door:<kind>` or `encounter:<kind>` (`rowKeyOf`, `plan.mjs`; the routes are
`effectWalk`'s, `scripts/net-experiment/effects.mjs`).

- **Kinds.** `after1`, `after2`, `after3`, `after6`: a 1 s stall, and the door or the grass on the
  1st, 2nd, 3rd or 6th step after it. `turn`: a 1 s stall, then a turn, and the effect after it;
  at a door it is the 4th step after the turn, since no corner near either door has a longer
  lead-in. `stall25`: a 2.5 s stall. `ends`: the walk ends on the door (doors only). `burst`: the
  hostile burst, below.
- **Priming.** A wild battle starts when a hidden countdown runs out, so before an encounter walk
  A steps between the grass at (5, 10) and the floor at (6, 10), at most 60 times, until its own
  row's countdown hint says the walk's grass step will start the battle (`primed`). The battle's
  kind is still read after the walk, from the step it started on (`encounter_kind`): a battle on
  another step is `other`, and a walk with none is `none`.
- **A battle ends the walk.** A wild battle deploys with the world still on A's screen, so the
  page ends an encounter walk when its battle begins (`ongoingBattle`). After the row is written
  the cell drops A's connection, which closes a battle still deploying, and waits for the page to
  rejoin as a new character.
- **The burst.** A scripted walker (`scripts/net-experiment/walker.mjs`), a player of its own
  joined for the walk over the cell's link with the build's own generated client code, sends 8
  steps 20 ms apart; the effect is on its 2nd, 3rd or 4th step, in turn over the cell's bursts.
  Each burst is a fresh walker, since a dropped connection deletes its character. Its row has no
  A screen: it records the effect, the step of its path it acted on (`burst_step`: the tile, not
  the send, so a refused send moves no step), the tiles it moved (`steps`: to its effect's tile,
  or along its path when none acted), the steps sent (`sends_n`) and the refusals by the reason
  the server gave (`refusals`). A burst's sends keep v.6's 20 ms schedule, not a frame clock, so
  a burst reads no frame rate (`rate_hz`). The walker copies each
  message as it is sent (the SDK reuses the buffer it hands the socket), and waits on the rows,
  not on a reducer's answer, which over a delayed link the SDK may never settle for a refused
  call; the answers are read from its frames. After reaching the route's start the walker sends
  the release, as a browser lets go of its key, and waits until the server holds no direction
  for it, so its burst starts with no hold in force.
- **A's message log.** The cell keeps the frames A's page sends and is sent (`onUplink`,
  `onDownlink`), as they pass, and decodes them after the walk, so A's delivery waits for nothing
  (between walks, A's encounter hint is read from them for priming). It reads A's move events,
  its `enqueue_move` calls and their results from them: the effect's lead (`effect_lead_ms`),
  whether it acted after the transaction that accepted its step (`effect_deferred`: the step is
  the `fire_idx`-th of A's accepted calls that moved it, a `Step` or a `Face` toward the way A
  faced, counted from the walk's start facing; an effect that a later input took, or that came
  after a release, acted after it), its step counted from the stall (`effect_after_stall`), A's own pause before
  it (`own_pause_ms`: 0 when A slides through the tile before the effect without stopping on it)
  and, at a door, how much of a tile A slid before the zone changed
  (`slide_before_swap`). `refusals` counts A's refused calls by reason on every walked row.
- **An effect after a release.** The effect is found by its stop event (`StopWarp`,
  `StopEncounter`). When A lets go of the key during its last step and the release reaches the
  server before a warp or battle that waits for its step's slot, the server publishes the walk's
  stop as `StopReleased` and the warp or battle that follows publishes none. The effect is then
  read from A's own rows (`effectActedAt`): the write of A's row in another zone for a door, and
  A's row written in the message that brings its battle for an encounter. That write's time is the
  time the effect acted, and the release's stop gives its tile, slot and seq (`effectEvent`). The
  walk's frames line says which it was (`effect_source`: `event` or `release`). An effect A's
  rows show that no stop names is not imputed: the cell logs it, its frames line says
  `rows only`, and the walk is off plan. The night's manifest records each encounter row key's
  battles by the kind they were labelled (`encounterKinds`).
- **The door walk's counting.** B stands in zone 0 and cannot draw the walker before it comes
  through the door: its first frame of the walker is on the door's arrival tile, path index 7 of
  the walk's 10 steps (`walk.effectIndex`, given to `measureWalk` as `entersAt`). The walk's
  counts are taken over what B can draw. With `from` the later of that tile and B's first frame:
  the excess stand-stills (`excess_50`, `excess_100`) count, on both pages, only stands drawn
  more than a pixel past `from`, so B's stand on the arrival tile, A's own stand there and A's
  stands on the seven tiles B never draws are left out; and the drawn moves (`straight_moves`,
  `compressed_moves`) are those from `from` on, the two moves from tile 7 to 8 and from 8 to 9.
  A walk's compressed share is therefore 0, a half or 1. B's stand on the arrival tile less A's
  own stand on it is a column of its own, `arrival_stand_ms`: a page's stand on the tile runs
  from its first frame drawn on it to its first later frame drawn elsewhere, 0 when it draws
  none on it but one past it, and the column is null when either page never leaves the tile in
  its frames. It is negative when A stands there longer. `standstills_50` and its neighbours stay
  each page's own count over the whole walk. On every other row `entersAt` is null,
  `arrival_stand_ms` is null and every count is over the whole walk.
- **The door rows.** B stands in zone 1, and the walker leaves its zone at the door: `off_tile`
  reads B's last frame of it against the door tile (`offTileAtExit`).
- **The encounter rows' end.** A walk ends at its battle. The battle can start as its step is
  accepted, before the step's slot starts and A's row takes that tile, so the cell waits for A's
  server tile to reach its predicted tile before it reads the walk's end tile for B and
  `off_tile`.

### B's message log

The runner reads each server message to B's page as the link's down lane delivers it, before
the page is sent it (`onDownlink`, `client/e2e/netProfiles.ts`), and decodes its `character`
changes outside the page (`scripts/net-experiment/wslog.mjs`, the SDK's 2.16.1 frame layout), so
no build's page needs a hook of its own. A delete and an insert of one character in one message
are an update. Frames are kept as delivered, on the runner's clock, and decoded after the walk,
so the delivery waits for nothing; their times are put on the wall clock with the walk's own
skew, as its pages' frames are; a frame that does not decode is counted in its line (`decode_errors`) and in the
cell's facts (`wsDecodeErrors`), and fails a dry run, as one of A's (its frames line's
`a_decode_errors`) or the scripted walker's (its frames line's `decode_errors`) does. `ws/<cell>.jsonl` holds one line per walk
(keyed like its row by `walk_k`, `attempt` and `warmup`) with every change received since the
line before, so the lines together are B's log of the cell up to its last walk written, and
`walk_from_ms`, where the walk's own changes begin. A crowd cell keeps B's log the same way
(`createDownlinkLog`, `wslog.mjs`).

- **`Delta` before its floor.** The runner replays B's clock (`ServerClock` from the build's
  `client/src/net/serverClock.ts`) over the changes received from 60 s before the walk up to each
  of B's frames, as the page's connection offers them (the rows of the zone B stands in: zone 0
  in the door walks, zone 1 otherwise), and reads `Delta` with no floor (it is
  still capped at a step, 200 ms, as `deltaMs` caps it)
  (`delta_raw_keydown_ms` at the first keydown, `delta_raw_median_ms` over B's frames). The
  replay is checked against the `Delta` B's page drew with at each frame: `delta_replay_ok` when
  every frame is within one measured frame interval (the median gap of B's frames), with the
  largest distance in `delta_replay_err_max_ms`. The runner sees a message just before the page is
  sent it, and the page handles it after the frame it is drawing, so each frame is held to the
  replay at it or at the frame before, whichever is nearer (`alignReplay`, `wslog.mjs`).
- **A stand by its cause.** Each of B's stands that `standstills_50` counts (`standsList`,
  `scripts/net-experiment/measures.mjs`, the same rule) is matched with the logged step to the
  walk's tile after the stand. A row can carry more
  than one step (the server publishes a tick's newest tile): each path tile it moves the walker
  over is a step, back to back, the last starting at the row's slot. A stand is a gap in the
  server's dating (`stands50_dating`) when that step reached B before its slot began on B's clock
  (`recv_ms + offset_ms < move_started_at_ms`, the offset replayed at the arrival), and late data
  (`stands50_late`) otherwise; a stand with no logged step to that tile is
  `stands50_unattributed`. The three add up to `standstills_50`: B's stands, not the excess
  over A's. z1.6 asks for the cause of each excess stand-still; a walk's stands are not matched
  one to one with A's, so every stand the excess is counted from is given its cause. The steps
  are built from the walker's own update rows (`stepsFromUpdates`, `wslog.mjs`).
- **A's own tiles.** `a_tile_ms` is A's own drawn time of each tile of the walk, from leaving the
  tile before to arriving; `a_fast_tiles` counts those of 0.9 of a step or less.

### The crowd

| Row (`row_key`) | Protocol | Links | Rates | Walks a cell | Cells |
|---|---|---|---|---|---|
| `crowd:1`, `crowd:3` | `crowd`: fifteen scripted walkers, 1 or 3 of them on `u40-120` uplinks, and the hostile walker on an `h20-400` uplink, watched by B | `local` (B's) | 60, 30 Hz | 20 | 4 |

A crowd cell has no A. B, a browser on the local link, stands at (2, 5) and records every walker
on each of its frames (`startWatcher` with `ids`). The walkers are scripted walkers
(`scripts/net-experiment/walker.mjs`), each a player of its own with the build's own generated
client code (`crowdRoster`, `scripts/net-experiment/crowd.mjs`):

- **The honest walkers** `w0` to `w14` each walk a straight route of 2 to 5 steps inside B's
  whole view (x 0–14, y 2–8), its tiles beyond its end free so no walk ends early, the routes
  apart from each other's tiles (`ROUTES`). Before each walk a walker returns to its route's start
  and faces its way, sending the release after each as a browser lets go of its key, so the walk
  starts with no hold in force, and B must draw it at rest there. A walk's key trace is
  `keyTrace(protocolWalk(route, k))`: the key pressed at the walk's start, let go 100 ms after the
  last held step's send is due. Each walker starts its trace at its own offset, drawn in
  [0, 200) ms from the row, rate, walk and walker, so their sends interleave. The walker runs a
  frame loop at the cell's rate from its first keydown (`runKeyFrames`), each frame reading its
  own start on the clock as a page's does; it handles the first key change 1 ms after frame 0, as
  a page handles one after the frame's work, each later one at its time from the first, and none
  within 1 ms of the frame it falls on. A timer that wakes early is waited on again, so no frame
  or key change runs before it is due. It sends by the browser client's rule (`createHonestSender`):
  a keydown's `Face` at once; a held step on the first frame the key has been held 150 ms and the
  slide in progress has ended; at most 2 unsettled steps and 3 unsettled inputs, a capped press
  kept for 2 s and sent from a later frame; the release when the last key is let go. Its server
  slot is the game's (`heldSlotStart`): a held step is dated back by up to 50 ms of its late gap,
  every other input by the step rule. Each send records the predicted end of the slide in
  progress before it (`slide_end_ms`).
- **Jittery walkers.** In `crowd:1` the last walker, in `crowd:3` the last three, send over their
  own `u40-120` uplink (`createCellLink(…, { uplinkOnly: true })`, seeded by the row, rate and
  walker) and receive undelayed.
- **The hostile walker** `h` floods from (4, 1) (`HOSTILE_START`): for the length of each walk it
  sends `Step` East and West in turn every 20 ms over an `h20-400` uplink (`hostileSchedule`), so
  it goes back and forth between (4, 1) and (5, 1), off every route. It is at the seq guard's
  limit: each seq is one above the last, the least the guard takes. It is at the move-event
  bucket's limit: every step the server takes reverses its way, a change that ends a held run,
  which the bucket always publishes (`game-core/src/move_event.rs`), so its published events reach
  the rate `too early` lets its steps through, above the 3 a second (a burst of 4) the bucket
  lets a throttled sender publish. The bucket skips events and refuses no input: the limit that
  refuses its sends is `too early` (a slot more than 550 ms ahead of the server's present). It is
  not measured. The walk's line of `frames/` has its sends (`sends_n`: `accepted_n` answered without a
  refusal or a server's internal error, its refusals by reason, `internal_n` that failed with a
  server's internal error, and `unanswered_n` whose result was not heard by the record's end; a send whose own frame did not decode, counted in
  `decode_errors`, is left out of `sends_n` and counts as unanswered), the move events the server published for it as its own subscription received them
  (`events_n`, and by kind `events_by_kind`) and B's frames of it. The flood's record waits until every send is
  answered (its call settled or its result in the walker's frames), at most the link's longest
  delay each way and 2.5 s, so its refusals count every send.
- **Rows.** A crowd walk writes one row for each honest walker on the local link, 14 or 12, named
  by the `walker` column, all in one write after the walk (`writeCrowdWalk`); a resume counts the
  walk done only with a row from each of them (`doneWalkKs`, `plan.mjs`), as do the heartbeat's
  walks and the dry run's whole cells. A record's `pair` is `k<walk>.<walker>` and its `cluster`
  `k<walk>`. B's frames of the walker give `standstills_50` and the recoils as on any row. `excess_50` is B's
  stands of 50 ms or more less the walker's own late gaps of 50 ms or more (a send later than the
  slide end it records), 0 at least (`measureScriptedWalk`, `scriptedExcess`); A's drawn tile
  times and the key phases apply to browser walkers only. `excess_50` is the crowd's measure of
  B's stand-stills: its stands are not matched to logged steps by cause (`stands50_*` are null),
  and B's message log is kept for a later analysis. A walker's row is `off_plan` when that walker
  ends off its route's end tile, B has no frame of it, or B did not draw it at rest on its start.
- **The walk's line** in `frames/` has each walker's key trace, sends, refusals, B's frames and
  missed frames, and how late its frames ran; the cell's `facts.json` has the joins, the players B
  saw and the walkers' frame lateness over the cell (`crowd.loopLateP99Ms`): the scripted walkers
  share one node event loop.
- **A slot of its own.** Each crowd cell runs alone in its slot, in lane 0, pinned to every
  lane's CPUs ("Slots"); its end is left out of lane 0's three failures in a row, and a stopped
  lane 0 does not skip it.

### The honest walker's check

`node scripts/net-experiment/run.mjs --honest-check` (or `just net-experiment --honest-check`)
checks the honest walker against the build's browser client: at 60 and at 30 Hz, on
the local link in one lane, A's browser walks one key trace (`HONEST_CHECK_WALK`, cell.mjs: 4
steps East from (3, 7), a turn North, 2 more), its key changes fired at its frames. Then a
scripted honest walker of the same build walks the key changes A fired, each at its time from A's
first keydown, on frames from its own first keydown. Both sides' movement calls are timed as they
enter the uplink lane, before any delay (A's after Playwright's socket hop). An entry passes
(`compareHeldSends`) when both send the same number of held steps and each of the walker's is
within the browser's p99 frame interval of the browser's, both timed from the first keydown. The
runner writes `honest-check.record.json` to its run directory and to
`scripts/net-experiment/honest-check.record.json`, with the SHA-256 of `walker.mjs` as the run
read it (`sources`), and ends `HONEST CHECK ok` or `NOT ok`; `honest-check.test.mjs` checks the
committed record: its sources as they are, its build, its commit and each entry's `build_sha`
one commit, the walk's 5 held steps on both sides of each entry, both ending on one tile, and,
beyond the pass rule, each entry's worst gap within a frame and 1.5 ms at its rate.

### Length

From the dry run's timings ("Dry run"), with room added: a mix walk is taken as 3 s of wall
time, a press 5.5 s, a walk with a turn 7 s, a stall walk 8.5 s, an x2.3 walk 5.5 s, a tap walk
6 s, a door walk 10 s (its walk back through the door included), a door row's walk 12 s, an
encounter row's 25 s (its priming and rejoin included), a crowd walk 6 s, and a cell's setup
(database, vite, two browsers, the join) 25 s. The runner uses the same figures for a cell's
planned duration.

| Row | Cells | Walks | Lane-minutes |
|---|---|---|---|
| `press` | 12 | 600 | 60 |
| `turn` | 12 | 2,400 | 285 |
| `stall:<kind>` | 10 | 1,000 | 146 |
| `switch` | 8 | 160 | 22 |
| `x2.3` | 6 | 300 | 30 |
| `tap` | 6 | 1,200 | 123 |
| `door-walk` | 12 | 2,400 | 405 |
| `door:<kind>` | 12 | 768 | 159 |
| `encounter:<kind>` | 12 | 672 | 285 |
| `crowd:1`, `crowd:3` | 4 | 80 | 10, each cell alone in its slot |
| Sum | 94 | 9,580 | 1,524 |

The night is the calibration's 21 minutes, plus the 1,514 lane-minutes of the cells that share
the lanes divided by the lanes, plus the crowd's 10 minutes, which no lane count divides: 3.7 h
at 8 lanes, 4.7 h at 6, 6.8 h at 4, 13.1 h at 2, 25.7 h at 1 (`projectMinutes`). A slot lasts
as long as its longest cell, so a night runs somewhat longer than the division says. Nothing is
cut: the runner logs its projection when the plan is fixed.

## How a night runs

- **The build.** The runner serves the checkout it is started from, and measures no other
  build. It refuses to start on a tree with uncommitted changes to tracked files, records the
  commit, and checks both again before every slot: a change stops the run. It builds the wasm
  and the server module once at each start (`module.wasm` in the run directory); the build may
  not change a tracked file, and the manifest records the commit and the module's SHA-256
  (`build`), for every start (`buildsByStart`). Each lane's vite server
  (`scripts/net-experiment/vite-server.mjs`) has its own cache directory, no hot reload and no
  file watcher, and a rig page's socket to it is answered by one that never speaks. A row counts
  its pages' reloads, which must be 0.
- **Lanes.** A lane is three logical CPUs, the same ones at every lane count. The runner pins
  lane i's cell to them, and the SpacetimeDB host and itself to the CPUs left when as many
  lanes as the machine has room for (three CPUs each and two over, eight lanes at most) have
  theirs. Every CPU figure comes from the list of CPUs the runner may use, read once when it
  starts. The sidecar runs in Docker's own machine and is not pinned. One cell runs in a lane at
  a time: a child process group (the cell, its vite server, its replay link) and two browsers
  whose profiles are under the lane's directory, on the lane's database: each cell publishes the
  build's module to it with the data cleared, which keeps the database's identity and starts its
  log afresh, and leaves it running for the lane's next cell. The host reports every database it
  has run, deleted ones too: with one database a lane its metrics cover the lanes' databases
  only, where one a cell added about 0.6 MB to every scrape for every cell run. A cell whose
  pages see more than their two players after joining fails (a crowd cell's B more than itself
  before the crowd joins, or other than 17 after): a process an earlier cell left connected to
  the database. The host is the installed `spacetimedb-standalone`,
  started by the runner on port 3970 with its data directory and keys under the run directory; a
  taken port stops the start, so the runner never attaches to a host it did not start. The
  runner logs in to it with an identity the host issues, in its own CLI config
  (`cli.toml` in the run directory), so the lane databases have one owner across restarts and no
  publish depends on the operator's `spacetime login` or the login service. It logs in through
  the shared helper `scripts/local-host-login.mjs`: a held token the host still accepts is kept,
  the login is written whole or not at all, and the token is on the CLI's command line only while
  it runs. A calibration that was interrupted
  is run again whole. Lane i's vite server is on port
  5470 + i.
- **Slots.** The night's cells are listed group by group (a group is a row, a link and a
  rate, and is one cell). A slot is the next L cells of the list; the cell at place p of slot s
  runs in lane (p + s) mod L. The cells of a slot set up, wait for each other, and start walking
  together; the next slot starts when the last has ended. After a resume a slot keeps only its
  unfinished cells, so a resumed slot can be short. A slot is cut every L cells whatever the
  groups; every slot but the night's last is full when no cell is skipped, so each cell walks
  beside L − 1 others. A crowd cell is the exception: it takes a slot of its own in lane 0,
  pinned to the CPUs of every lane, where the list reaches it; the other cells are cut into
  slots as if it were not in the list, so a slot of them left short when the list reaches the
  crowd runs after it. `cells.jsonl` has every cell's slot, start and end, for an analysis that
  wants to know what ran beside a cell.
- **A cell that fails or stalls.** A cell has a planned duration (its walks × the timed walk,
  plus its setup). A child that exits with an error, or is still running at twice its planned
  duration plus 12 s a walk, warm-ups included (B's two waits of up to 6 s for the walker at
  rest, before and after each walk: a renderer that does not settle is a finding, not a fault), has its process group
  killed and is recorded in `cells.jsonl` as `failed` or
  `stalled` with its error text and log path. The run moves on; the rest of the slot waits for
  a stalled cell's deadline. Before a cell starts the runner checks that the lane's port is
  free, and kills what a dead cell of this run left on it. Three failures or stalls in a row in
  one lane, of more than one row part (`press`, `turn`, `stall`, …), stop that lane and raise
  `lane_stopped` in the heartbeat: a fault of the lane fails every row, and one row's failures
  are that row's finding, so its cells are recorded and the lane goes on (`breaker`,
  `plan.mjs`). A crowd cell runs on every lane's CPUs: its end is left out of lane 0's run of
  three, and a stopped lane 0 does not skip it. `--retry-failed` on a later start runs failed
  cells again.
- **Time that did not pass.** The runner ticks once a second. A gap of more than 30 s between
  ticks (the machine slept) is added to every deadline and written to `progress.log`.
- **Heartbeat.** Every 15 s while a slot runs the runner rewrites `heartbeat.json` (time, cells done, failed and
  left, walks done, each lane's cell and walk) and appends a line to `progress.log`: cells done
  of total, elapsed, projected end.
- **Restart.** A walk's frames are written first and its row second, each as one append (a
  crowd walk's frames line, then its rows in one append); a walk cut between the two is walked
  again, and the later of its two frames lines is its row's. On a
  start with an existing run directory the runner takes the directory's lock (a second runner
  on it refuses), kills what a dead runner left running (its cells, their browsers and vite
  servers, its host), checks the commit, the night it was started against and the plan hash, cuts
  a last line with no newline from the rows, the cells, the frames and B's message log, keeps
  every row,
  skips finished cells and resumes an unfinished cell at its first walk without a row (a crowd
  walk: without a row from each of its walkers on the local link), after three warm-up walks. Rows written after a restart carry `attempt` above 1.
- **Stop.** `just net-experiment stop` creates `STOP` in the run directory; each lane ends its
  cell after the walk in progress, and the runner exits.
- **Disk.** The runner refuses to start cells whose estimated disk use would leave less than 5 GiB
  free (`scripts/net-experiment/disk.mjs`). A new night is checked before calibration: the plan,
  the calibration's cells, and samples and export hours for the night's projection at one lane
  (or `--lanes`), the longest it can run, so a night the calibration slows does not stop on disk
  after it; the calibration's own minutes are not counted. The
  dry run skips this check. The remaining slots are checked again
  before their first cell at the lanes chosen, a slot lasting as long as its longest cell, with
  the export hours of those slots only; nothing left to run is not checked. Before each slot the
  runner checks for 5 GiB free and stops with a message under it. The estimate counts a walk's
  frames at about 28 KB and its line of B's message log at 6 KB (2.8 KB on average and 9.8 KB at
  most on the dry run), a crowd walk's frames line at 220 KB (194 to 216 KB on the dry run) and
  its line of B's log at 50 KB (13 to 15 KB, and 39 to 48 KB on a cell's first line), the host's data directory at about 14 MB a cell (each cleared publish
  leaves a replica), and, for each lane database (the most lanes of the plan and of the
  calibration lanes this machine runs), 0.8 MB a sample of the host's metrics (0.70 MB on the
  dry run) and 30 MB an hour of the sidecar's export (20 MB), with 2 MB an hour of the machine's
  series (1.5 MB). The runner samples the host's metrics every 5 minutes while the sidecar
  scrapes the host (it keeps them every 15 s) and every minute when it does not, with a sample
  at the start and the end.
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
| `manifest.json` | git SHA, the build's commit and module SHA-256 (`build`, and every start's, `buildsByStart`), the night it was started against (`against`: its directory, arm, run id, commit and plan hash, or null), the plan, its hash and the record's cells (`scheduled`), lane count and pinning, start and end times, each start's CPUs of the host and the runner (`hostCpus`) and of its lanes (`laneCpus`), machine facts, the client's resolved telemetry config (which must be disabled), the sidecar's services, each night's encounter battles by kind (`encounterKinds`) |
| `schema.json` | every column of `rows.jsonl`: name, type, unit, meaning |
| `rows.jsonl` | one line per walk (a crowd walk: one per honest walker on the local link), append-only |
| `frames/<cell>.jsonl` | the two pages' per-frame recordings of each walk, with its planned path, its fired keys and the tile A ended on (`end`) (a crowd walk: each walker's sends and B's frames of it, and the hostile walker's line), so a measure can be recomputed |
| `record.json` | the night's record ("The record"), written when the night runs to its end and by `just net-experiment record` |
| `ws/<cell>.jsonl` | B's message log: per walk, the `character` changes B received since the line before, where the walk began and the frames that did not decode |
| `cells.jsonl` | one line per cell start and end: state, error, duration |
| `calibration.json` | the lane decision with its inputs |
| `heartbeat.json`, `progress.log` | where the run is |
| `logs/` | each cell's output, each page's console errors, the host's module log of each cell that ended by itself, from its publish (a killed cell leaves none), the build's and the host's output |
| `machine.jsonl` | load average, CPU and memory every 15 s, sampled by the runner |
| `host-metrics.jsonl` | the host's `/v1/metrics` every 5 minutes while the sidecar scrapes the host (its targets read at each sample), else every 60 s, fetched by the runner |
| `cli.toml` | the runner's CLI config, logged in as the host's identity (`scripts/local-host-login.mjs`) |
| `cli.toml.refused-<stamp>` | a config whose token the host refused (401), kept by the helper before it minted a new identity; moving it back over `cli.toml` restores that identity |
| `cells/`, `specs/` | each cell's last status, its page's build stamp and watcher switch (`<cell>.facts.json`) and the spec it was started with |
| `honest/<cell>.json`, `honest-check.record.json` | the honest walker's check only: each entry, and the record of them all ("The honest walker's check") |
| `module.wasm` | the build's server module |
| `prometheus/` | the host's series and the machine's load, memory, CPU and pressure series from Prometheus, an hour a file, exported at the end of a night when the sidecar came up |
| `stdb/`, `vite-cache/`, `tmp/`, `pids/`, `barrier/`, `lock` | the runner's working state |

A row names: stage, slot, lane, cell, the build's commit, row, link, the traces' SHA-256, pass, frame rate, walk
index, seed, attempt, the pattern's class and parameters (turn count and kinds, start facing,
pause regime), the steps planned and taken, the key phases, every measure with a countable flag (a measure that does not apply is `null`,
never 0), the first keydown's and the measured stop's trace time, `carriedMs`, whether each
interior stop reached the server, long frames and the median frame interval of each page, the
messages each lane carried and a histogram of their replay lateness, each page's clock skew at
the walk's start and its largest change by the end, page reloads, and the machine's load. A
walk's interior stop counts as sent when B received two or more `StopReleased` events in the
walk. A stall row adds when the stall began, its length, and B's withdrawal after it began (the
longest backward run in pixels and the start of the first of 3 px or more). Every row adds
whether B's final rest (its last frame, held for a step after the last key change) is off the
tile the walker ended on, A's own (`off_tile`; a walk B draws ending elsewhere is recorded, not a failed cell), B's message log's columns ("B's
message log") and A's own tile times. The planned path, the key plan and the times the keys
fired are in the walk's line of `frames/`.

**The sidecar.** `scripts/net-experiment/sidecar/compose.yml` starts Prometheus scraping
node_exporter and the host's `/v1/metrics` every 15 s, on port 9470; `compose.watch.yml` adds
Grafana for an operator who starts it by hand. Every port is bound to 127.0.0.1 and Grafana's
admin password is taken from the operator's environment, with no default. Under Docker Desktop
node_exporter reports Docker's virtual machine, not the WSL machine the rig runs on, so
`machine.jsonl` is the machine's record. `--no-sidecar` starts none. Alloy, Loki, Tempo and the browser's OTLP path do not run, and `ops/observability/`
is unchanged. Browser telemetry is off in every rig page. A sidecar that does not come up does
not stop the run: the manifest records `sidecar_ok` and each service's state, and the runner's
own samples of the machine and of the host's metrics are the record either way. The runner stops
the sidecar when the night ends and when a signal ends it, after the lanes and the host.

## Commands

```sh
just net-experiment night                        # the night, on the build it runs on
just net-experiment night --against <dir>:W2     # an earlier night's plans, and compared with it
just net-experiment status                       # where the newest run is
just net-experiment stop                         # end after the walks in progress
just net-experiment night --run-dir <dir>        # resume it
just net-experiment record --run-dir <dir>       # write a night's record again
just net-experiment dry-run                      # every row, a few walks a cell, two lanes
just net-experiment --honest-check               # the honest walker against the build's browser
just net-replay <dir>[:<arm>] --set bufferMs=100 # a night's walks drawn again at other values
```

`--lanes N` takes a lane count without the calibration, `--retry-failed` runs failed and
stalled cells again, and `--no-sidecar` starts no sidecar. `--against`, `--seed` and `--out` are
"Against an earlier night"'s and "The record"'s. A night needs `client/node_modules`
(`npm ci` in `client/`), a committed tree, ports 3970, 5470 to 5477 and 9470 free, and the
machine left alone: no builds, no other runs, no sleep. Start it where closing the terminal does
not end it (`tmux`, or `setsid nohup`): the runner ends its children when it is told to end, and
a later start on the same run directory kills what a runner that died left behind. It kills only
processes started with a path under that directory's `specs/`, `tmp/`, `vite-cache/` or `stdb`.

## Dry run

`just net-experiment dry-run` runs the night on a short plan in 2 lanes, in a run directory of
its own, and ends with `DRY RUN ok` or `DRY RUN NOT ok` and a report (`dry-run.json`).
`--against <run-dir>[:<arm>]` takes the short plan from that night's and compares with it.

- **The plan**: a calibration of 3 walks a lane at 1, 2 and 1 lanes (its decision is recorded
  and not used: the dry run takes 2 lanes), then every row of the night once: a press
  cell on `c100` at 60 Hz (3 walks), a walk-with-a-turn cell on `u40-120` at 30 Hz (4), each of
  the five stalls at 60 Hz (2 each), a switch-after-join cell on `u40-120` at 60 Hz, an `x2.3`
  cell on `c100` at 60 Hz, a `tap` cell on `local` at 30 Hz and a door-walk cell on `u40-120` at
  60 Hz (3 walks each), a door cell on `c150` at 30 Hz and an encounter cell on `local` at 60 Hz
  (each kind once), and a `crowd:1` and a `crowd:3` cell at 60 Hz (3 walks each, each in a slot
  of its own); and one more switch cell, on `c100` at 30 Hz, for the hang below: 16 cells.
- **A stalled cell.** The second switch cell is made to hang after the barrier. It must be
  recorded as `stalled` and the run must go on.
- **A restart.** The dry run kills the runner (SIGKILL) once five counted night rows are
  written, and starts it again on the same directory. No counted walk may have two rows, and
  rows after the restart carry `attempt` 2.
- **The record.** The night must end with its `record.json`, of this run and commit: at least
  one bound check with a value, the hung cell the only scheduled cell with no walk, and, with
  `--against`, that night's id on it, at least one comparison with a pair, and a pair in every
  scheduled cell but the hung one.
- **OK** also needs counted night rows; key phases on every counted row; no lane CPU
  of the last start's among the host's and the runner's (`lanesOnHostCpus`); the `Delta`
  replay within one frame interval on every counted walk; every counted walk's key phases and
  release point the ones their seeds give, and every key change within 10 ms of its planned
  point; every frame of A's, B's and the scripted walker's logs decoded, and
  the walker's updates in it on every counted walk; and B's stands by cause adding up to
  `standstills_50` on every counted row. The scripted walker's bursts and the crowd's rows are left
  out of those checks (no A screen or key plan, and no replay of B's clock over them; the crowd's
  B log is decoded with the others). OK also needs, in each crowd cell (`dryRunCrowdChecks`,
  `crowd.mjs`), its 16 walkers joined and B's page seeing them and itself, each counted walk a
  row for each walker on the local link, once, none off plan, `excess_50` and the recoils on
  every row, B drawing every walker, the hostile one too, on every frame of every counted walk,
  and the walkers' frame lateness at most 5 ms at p99 over the cell (`crowdLoopLateP99Ms`; a cell
  with no frames recorded fails). A cell is whole when every counted walk is (`doneWalkKs`). OK
  also needs a counted walk on every scheduled row, link and rate but the hung cell's
  (`rowKeysMissing`); an effect lead on every door walk, door and burst row; `effect_deferred` on
  every door and encounter row of A's whose effect acted; every encounter row primed,
  with its battle on the step its kind names; each burst's effect on the step its schedule names, 8 step sends, 20 ms apart
  to within 5 ms; and a `refusals` object on every row. A door or encounter cell has one counted
  burst, its effect on step 2.

The run of 2026-12-21 UTC (commit `1af3f106`, a 32-thread WSL2 machine, with the sidecar),
`dry-run --against` the A/B night's W2 (`20261220T032515-c3986e99`), ended `DRY RUN ok` in
15.0 minutes:

| | |
|---|---|
| Cells planned, whole | 16, 15 |
| Not whole | the hung cell, the second switch cell (`stalled` at 164 s) |
| Failed cells | 0 |
| Rows, counted rows (calibration included) | 266, 134 |
| Counted night rows | 122 |
| Counted walks with two rows | 0 |
| Rows written before the kill, rows with `attempt` 2 | 35, 5 |
| Walks off plan or aborted | 0 |
| Build | one, its module recorded for both starts; every page's build stamp was the run's commit, and its watcher switch `on` |
| Key phases | on every counted row, the ones their seeds give; the largest distance of a key change from its planned point 3.0 ms |
| `Delta` replay | within one frame interval on all 42 counted walks of A's page |
| B's stands of 50 ms or more | 21 from the server's dating, 36 from late data, 0 unattributed; on every row they add up to `standstills_50` |
| Message logs | every frame of A's, B's and the walker's decoded; at least 3 updates of the walker a walk in B's |
| Rows | a counted walk on every scheduled row, link and rate but the hung cell's |
| Encounter labels | every encounter row primed, its battle on the step its kind names |
| Bursts | each burst's effect on its scheduled step, 8 step sends 20 ms apart to within 5 ms |
| The crowd | 16 walkers recorded on every counted walk; no excess stand-still and no recoil; the walkers' frames late by 1.34 and 1.42 ms at p99 |
| The record | 16 bound checks, 13 with a value; the hung cell the only cell with none; against the A/B night's W2, 370 pairs over 133 cell measures and 25 comparisons with a pair, every pair the same walk in both nights |
| The door walk | `arrival_stand_ms` 16.7 ms at the median, under 50 ms in 3 of 3 walks |
| Sidecar | up and scraping the host at both starts |
| Disk | 261 MB in all |
| Calibration (3 walks a lane, not used) | 2 lanes passed; it chose 1, its baseline unstable |
| Mean wall time of a walk | mix 2.7 s, press 5.4 s, walk with a turn 6.9 s, stall 7.9 s, x2.3 2.2 s, tap 4.4 s, door walk 8.5 s, door row 9.3 s, encounter row 12.4 s, crowd 4.3 s |
| A cell's setup, median | 14.9 s |

"Length" takes these rounded up, with more room for a stall walk (8.5 s), an encounter row's
walk (25 s: its priming varies with the countdown it finds), a crowd walk (6 s) and a setup
beside more lanes (25 s). The dry run's figures are a check of the machinery and are not
results: a few walks a cell say nothing about a build.

Bursts with the effect on steps 3 and 4 were run apart from the dry run on `u20-140`
(2026-12-18, a door cell at 30 Hz and an encounter cell at 60 Hz): each acted on its step, with
8 sends; the door's step-4 burst had 2 sends refused `too early` and 2 `effect pending`, the
others 4 or 5 `effect pending`.

## The record

`record.json` is a night's record: what the build it runs on measured, each figure beside its
bound and the model's. The runner writes it when a night runs to its end, failed and stalled
cells included (not after a stop or an error; a record that cannot be written is logged, the
directory is left with no `record.json`, and the night's exit code is 1), and
`just net-experiment record [--run-dir <dir>]` writes it again
from the run directory's rows as they were recorded (`--out <file>` writes elsewhere and leaves
the directory as it is).
`scripts/net-experiment/record.mjs` assembles it from walk records
(`scripts/net-experiment/records.mjs`): a record is one counted walk,
`{ cell, pair, cluster, walk, measures }`, and each of its eight measures is in one of three
states: it does not apply (no battle fired, no straight move drawn, no withdrawal to time), it
has a value, or it applies with no value (a flagged walk). A walk walked again after a restart
is its row of the highest `attempt`.

| Key | Holds |
|---|---|
| `at`, `run_id`, `sha`, `arm`, `scored_sha`, `seed` | when it was written, the run and its commit, the arm read (null for a night of one build), the commit of the checkout that wrote it, whose measures scored the earlier night, and the comparison's seed |
| `bounds` | "The bound checks": one entry for each scheduled cell a check reads, `{ check, measure, cell, n, value, bound, met }` |
| `per_cell` | each scheduled cell's mean of each measure over its walks with a value, with the model's figure and the rig against it: `{ cell, measure, n, mean, model, vs_model }` ("The model figures") |
| `arrival_stand` | each door-walk cell's `arrival_stand_ms`: `{ cell, n, under_50, median_ms }`, `under_50` the walks below 50 ms |
| `flagged` | by measure, the walks it applies to with no value |
| `missing` | the scheduled cells with no counted walk |
| `against` | null, or the earlier night: its directory, arm, run id and commit, its own `bounds`, `per_cell`, `arrival_stand`, `flagged` and `missing` re-scored, and `comparisons` and `per_cell_paired` ("Against an earlier night") |

The record gives no verdict: a bound not met, a flagged walk and a missing cell are each listed,
and the reader rules.

### The bound checks

Each check (`boundChecks`, `scripts/net-experiment/verdict.mjs`) reads every record of one
scheduled cell that has a value: `n` of them, the statistic `value`, and `met` when it is at or
under the bound. A cell with no value has `value` and `met` null: it is not met, it is unread.
The first night's readings are in `docs/remote-timeline.md`, "The overnight run".

| Check | Measure | Rows | Links | Statistic | Bound | Criterion | First night's reading |
|---|---|---|---|---|---|---|---|
| B1 | `excess_stand` | turn, switch, tap, door walk | local, c100, c150 | share of walks with an excess stand-still (B's stands of 50 ms or more less A's own, above 0; the door walk: past its arrival tile) | ≤ 0.03 | y2.9 | "Walks with an excess", B's count less A's |
| B2 | `excess_stand` | held1 stall | local | mean per walk; A's own stand through the stall cancels the stall itself | ≤ 0.3 | y2.9 ("beyond the stall itself") | 0.02 a walk at both rates |
| B3 | `withdraw_px` | held1 stall | local | walks with a backward run of 3 px or more after the freeze began | 0 | y2.11 ("withdraw nothing") | 0 of 100 at each rate |
| B4 | `withdraw_px` | held25, lostrel stalls | local | the longest backward run | ≤ 32 px (one tile) | y2.11 | 32.0 px, never more |
| B5 | `withdraw_start_ms` | held25, lostrel stalls | local | the latest, over walks that withdrew 3 px or more: from A's frame before the one in which its predicted tile last changes ahead of the freeze, to B's last frame before the backward run | ≤ 2,300 ms | y2.11 | 2,299.9 ms (60 Hz) and 2,266.9 ms (30 Hz) on the 2.5 s stall |
| B6 | `compressed_share` | press, turn, switch, tap, door walk, x2.3 | local, c100, c150 | mean per walk of moves drawn in 10 frames or fewer at 60 Hz, 5 or fewer at 30 Hz, over straight moves (the door walk: over the two moves B can draw) | ≤ 0.02 at 60 Hz, ≤ 0.04 at 30 Hz | y2.12 | 1.1–1.3 % at 60 Hz, 2.0–3.3 % at 30 Hz |
| B7 | `excess_stand` | crowd of 1 and of 3 | local | share of undelayed walkers' records with an excess stand-still | ≤ 0.03 | y2.16 | not run |
| B8 | `recoils_3px` | crowd of 1 and of 3 | local | records with a recoil of 3 px or more | 0 | y2.16 | not run |

Readings the criteria leave open:
- B6's first-night share is a ratio of totals over the cell; a record carries one walk's share, so
  the check is the mean of walks' shares. The two agree when every walk has the same number of
  straight moves, as the walk with a turn does (16).
- B7 and B8 have no first-night reading. A walk of the crowd gives one record per undelayed
  walker, and each record counts as a walk.
- B3 reads "withdraw nothing" as no backward run of 3 px or more, the threshold
  `withdraw_start_ms` uses.

- The door walk's two moves make a walk's share 0, a half or 1, so one compressed move in a
  cell of 200 walks is 0.25 % of B6's mean.

Other readings:
- A bound allows 1e-9 for floating-point rounding, and a resample counts as at or below zero
  within it.
- A record is refused when it has no cell with a string `row_key`, its measures are not an
  object, its `pair` or its `walk` is not a string, its `cluster` is missing or (outside the
  crowd rows) not its `pair`, its measures are not exactly the eight, a measure's `applies` is
  not a boolean, an applying measure's value is neither a finite number nor null, a stall
  record's `withdraw_px` does not apply (it applies always), or it shares its cell and pair with
  another. A cell is refused when it is listed twice, its `row_key` is not one of the rows, its
  link not one of the six, or its rate not 60 or 30 Hz.
- A record whose cell the plan does not schedule is left out, after the record checks above.
- Each check is per cell, not pooled over a link's rows.

### Against an earlier night

`just net-experiment night --against <run-dir>` (`<run-dir>:<arm>` for a night that ran arms,
as the A/B night of `docs/remote-timeline.md` did: `:W2` is its head build with the watcher on)
runs that night's walk plans, not the checkout's own: the plan stored in its manifest, a group
for a cell. A walk is fixed by its row, link, rate and index, so the two nights walk the same
walks. The run's manifest keeps the night it was started against; a resume may name the same
one or none, and another is refused. `just net-experiment dry-run --against <run-dir>` does the
same on the short plan.

The record then compares the two (`compareNights`, `verdict.mjs`):

- **The earlier night is re-scored.** Its walks are measured again from their recorded frames
  (`frames/<cell>.jsonl`) with the checkout's measures (`rescoreRow`,
  `scripts/net-experiment/against.mjs`), so a change of a measure's definition is not read as a
  change of the build. What the frames do not hold stays the row's own: the effect columns
  (`lead_outside`), a burst row whole, and `off_tile` on a night whose frames lines have no
  `end` (the A/B night's), and a crowd walker B has no frame of. The night's own rows are read
  as they were recorded, so the two nights are on one definition when the record is written by
  the commit the night ran on, as the runner does at the night's end; `record` on another
  checkout, or on one with uncommitted changes to tracked files (`scored_sha` then ends in
  `-dirty`), says so (`scored_sha` is not `sha`), and a measure the two define differently then
  differs by its definition. Only the scheduled cells' walks are measured again; an earlier
  night with none of them, or one that is not at its directory, is refused.
- **Pairs.** A walk pairs with the earlier night's walk of the same row, link, rate and trace
  position (`k<walk_k>`; a crowd record `k<walk_k>.<walker>`). The two must be the same walk:
  the same seed, traces, class, planned steps, start facing, key phases and release point, or
  the comparison is refused.
- **`comparisons`.** For each of the eight measures, each pool of links (`even`: local, c100,
  c150; `uneven`: u40-120, u20-140; `c250`) and each frame rate, over every row on those links:
  the pairs with a value in both nights (`n_pairs`), the mean paired difference, this night
  less the earlier one (`diff`), its 95 % interval and a one-sided p-value, the share of
  resamples at or below zero, so a small p says this night's figure is higher. The resampling
  draws whole clusters with replacement within each cell, 10,000 times, from the seed
  (`--seed` to `record`; the run's id when not given). `p_holm` is that p adjusted by Holm's
  method over the `excess_stand` and `recoils_3px` comparisons that have a pair, together.
- **`per_cell_paired`.** For each cell and measure: the pairs, their mean difference, how many
  pairs differ (`differing`), and the walks with a value in one night only (`only_current`,
  `only_baseline`).

A night compared with itself (`record --run-dir <dir>:<arm> --against <dir>:<arm>`) shows what
a change of the measures alone does. For the A/B night's W2 walks, 10,750 with frames, every
measure of every cell is the recorded one but the door walk's `excess_stand` and
`compressed_share` ("The door walk", `docs/remote-timeline.md`).

### Replaying a night

`just net-replay <run-dir>[:<arm>]` draws a night's recorded walks again, offline, through the
checkout's own watcher (`scripts/net-experiment/replay.mjs`; the client's store and resolver are
loaded into node by `replay-client.mjs`), and scores each walk from the frames it draws with the
record's own measures (`rescoreRow`). It starts nothing and needs only the run directory: a
night of 3,400 replayed walks takes about a minute and a quarter.

```sh
just net-replay ~/mr-experiments/<run-id>                    # how nearly the night is reproduced
just net-replay <dir>:W2 --set bufferMs=100                  # one candidate
just net-replay <dir> --try bufferMs=80 --try bufferMs=100,compress=0.95 --out replay.json
```

`--set name=value` pairs together are one candidate and each `--try a=b,c=d` is one more; the
names are the watcher's values, `bufferMs` and `compress` (`WATCHER_VALUES`,
`client/src/render/remoteTimeline.ts`). `--night name=value` states the values the night ran
where they are not 20 ms and 0.9, `--cells <regex>` keeps the cells whose id matches,
`--model-only` skips the placing, and `--out <file>` writes everything printed as JSON. A night
of several arms is named with its arm.

**What it reads, and what it rebuilds.** A run directory holds B's `character` changes
(`ws/<cell>.jsonl`) and, for each walk, A's key times, A's and B's frames and the seq and kind of
the move events B received. It holds neither those events' other columns nor a row's facing, so
the replay rebuilds both from what the server does with an input: a press is sent at once and
from rest its slot is its accept; a held step is sent when A's prediction starts it; a release
is published as a stop that carries the seq of the last accepted input; an event's tile is counted
back from the walk's last stop along the tiles A predicted. It rebuilds the rows `press`, `turn`,
`switch` and `x2.3` and reports every other walk as not replayed, by reason: a `tap` row's event
list can be cut (the frames line keeps the newest eight and the server's event budget skips
moves), and the stall, door, encounter and crowd rows need a stalled uplink, a zone change or a
second walker rebuilt.

**Placing.** When an event reached B is not recorded either. Each rebuilt event gets a window
the link allows (on a constant link a frame either side of the accept plus the measured downlink
delay; on a drawn link the link's delay range after the accept, between the rows B received
before and after it) and a model time in it, and is then placed at the frame in its window, in
seq order, where the watcher at the night's values draws nearest to B's recorded frames. A
replay at the night's values is therefore fitted to the night, and a replay at other values
reuses those arrival times. The output gives every figure both ways (`fidelity`, placed, and
`fidelity_model`, each event at its model time), how far the placing moved events on each link,
and the walks drawn a quarter tile or more from B's frames. Each frame is drawn with the `Delta`
and the clock offset B recorded at it, and each walk starts a clock of its own.

**What it prints.** For each cell, the recorded and the replayed mean of `excess_stand`,
`recoils_3px`, the share of walks with an overshoot, `compressed_share` and `first_px_ms`, held
to these tolerances: 0.01 a walk, 1 per 100 counted events, one percentage point twice, and one
frame interval. Then, by pool of links and frame rate, the same five figures as recorded, as
replayed at the night's values, and at each candidate, and the candidates ranked against the
night's values by ruling M11: a candidate with a walk-back figure (`recoils_3px`, the overshoot
share) or `excess_stand` above the night's in any pool and rate is refused; of the rest, more
such figures below the night's by more than the replay's own error there (replayed less
recorded) ranks first, then the compressed share, then the first pixel. The figures of both
recorded nights are in `docs/remote-timeline.md`, "The replay and the candidate values".

The fidelity test (`replay.test.mjs`) runs on `replay-excerpt.fixture.json`: 27 walks of the A/B
night's W2, the first three of nine cells named by a rule before any was replayed.

### The model figures

`modelFigure({ row_key, link, rate_hz, measure })` gives the movement design's figure (harness
`specs/monster-realm-v2/movement-design.md`) as harness spec `wr261204-z1.9` asks: the stand-stills
and recoils from the design's own model, the first pixel with the 20 ms buffer added, and at 30 Hz
the 60 Hz figure except the first pixel, 16–18 ms later. A ratio of rig to model is given for
stand-stills and recoils where the figure is above 0; every other figure gives a difference. A
range is compared against both ends. The figures are in the design's units, which a cell's mean
of each measure already is: `excess_stand` is extra stand-stills a walk, `recoils_3px` is per 100
stops and turns (each walk's value is 100 × its recoils over its counted stops and turns),
`compressed_share` is a share of steps, and the pixels and milliseconds are as measured. The
record's `per_cell` carries the figure (`model`) and the rig against it (`vs_model`: the ratio or
the difference, both ends of a range, null where the design gives none).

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

The runner of commit `ca510a9d` (its `stage1` command) on 2026-12-14, 00:21 to 06:06 UTC, on a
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
