# The overnight experiment: the renderer in use, the first night's watcher and the watcher at head

**What this records.** The plan of the night that compares three builds of the client on the
same walks (`wr261204-z1`): the renderer players have today, the watcher as the first night
measured it, and the watcher at head (`client/src/render/remoteTimeline.ts`); the runner that
carries it out unattended (`scripts/net-experiment/`); and the verdict read from its rows. The
runner spends no model tokens: node and shell drive the two-browser rig of
`docs/remote-timeline.md`. The operator starts each night by hand. The data stays outside the
repository; the tables derived from a night are in `docs/remote-timeline.md`, and "The first
night" below is the earlier night's record as a run.

The measures are defined in `docs/remote-timeline.md`, "What is measured" and "Measures on any
path of the mix". This document cites them and does not restate them.

## Terms

- **Arm.** A build of the client and the server module, served with the watcher on or off:
  - `O`: head, `VITE_MR_REMOTE_WATCHER=off` (the renderer players have today).
  - `W1`: commit `db32b1a7` (the first night's watcher, the parent of `wr261204-y6`), watcher on.
  - `W2`: head, watcher on.

  Each arm's pages load that arm's client and its cells publish that arm's module. Both pages of
  a cell load the arm. A page's build stamp (`window.__mrBuild`, from the served tree's own
  commit) must be the arm's commit, and its watcher switch the arm's, or the cell fails.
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
- **Row.** What the verdict reads a measure on (`row_key`): `press`, `turn`, `switch`,
  `stall:<kind>` for the five stall rows, the door, encounter and tap rows, and `crowd:1` and
  `crowd:3`; the calibration's walks are `calib`.
- **Cell.** One arm on one row, link and frame rate: a fixed number of walks by one walker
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

In order: the calibration, then every row in every arm.

### The calibration

A lane is three logical CPUs at every lane count. Arm W2 walks the mix on `c100` at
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
row runs in each of the three arms, with every walk the same in each: the same path, key plan,
key phases, release point, stall and link seed. A drawn link (`u40-120`, `u20-140`) draws one
delay a message in order, so where an arm's server or client sends other messages, the same
step can be given another delay.

| Row (`row_key`) | Protocol | Links | Rates | Walks a cell | Cells (3 arms) |
|---|---|---|---|---|---|
| `press` | press from rest, 650 ms | `local`, `c100`, `c150`, `c250`, `u40-120`, `u20-140` | 60, 30 Hz | 50 | 36 |
| `turn` | the 20-step walk with a turn | the same six | 60, 30 Hz | 200 | 36 |
| `stall:<kind>` | the five stall rows | `local` | 60, 30 Hz | 100 | 30 |
| `switch` | the walk with a turn; the link is `local` through the join and the three warm-up walks, and the delay starts at the first counted walk (a cell resumed after a restart starts it at its first walk then: `since_switch_ms` says how long before each walk) | `c100`, `c150`, `u40-120`, `u20-140` | 60, 30 Hz | 20 | 24 |

- **Key phase.** Each key change of a walk is drawn a phase, uniform in [0, 1), from a stream
  seeded by the row, link, rate and walk (`keyPhases`, `rng.mjs`), so the three arms draw the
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

| Row (`row_key`) | Protocol | Links | Rates | Walks a cell | Cells (3 arms) |
|---|---|---|---|---|---|
| `x2.3` | `turn-tap`: a tap that turns the walker, then a tap that steps it | `local`, `c100`, `c150` | 60, 30 Hz | 50 | 18 |
| `tap` | `tap`: 8 taps along a row, each from the tile the last one reached | `local`, `c100`, `c150` | 60, 30 Hz | 200 | 18 |
| `door-walk` | a held walk North from (1, 12) through the door at (1, 5) into zone 0; B stands in zone 0 at (3, 3) | the six | 60, 30 Hz | 200 | 36 |
| `door:<kind>` | a walk into the door, by kind | the six | 60, 30 Hz | 64, 8 a kind | 36 |
| `encounter:<kind>` | a walk onto the grass at (4, 9) with its countdown primed, by kind | the six | 60, 30 Hz | 56, 8 a kind | 36 |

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
  joined for the walk over the cell's link with the arm's own generated client code, sends 8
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
  `rows only`, and the walk is off plan. The night's manifest records, by arm, each encounter row
  key's battles by the kind they were labelled (`encounterKinds`).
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

- **`Delta` before its floor.** The runner replays B's clock (`ServerClock` from the arm's own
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

| Row (`row_key`) | Protocol | Links | Rates | Walks a cell | Cells (3 arms) |
|---|---|---|---|---|---|
| `crowd:1`, `crowd:3` | `crowd`: fifteen scripted walkers, 1 or 3 of them on `u40-120` uplinks, and the hostile walker on an `h20-400` uplink, watched by B | `local` (B's) | 60, 30 Hz | 20 | 12 |

A crowd cell has no A. B, a browser on the local link, stands at (2, 5) and records every walker
on each of its frames (`startWatcher` with `ids`). The walkers are scripted walkers
(`scripts/net-experiment/walker.mjs`), each a player of its own with the arm's own generated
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
  or key change runs before it is due. It sends by its arm's own client's rule (`createHonestSender`):
  a keydown's `Face` at once; a held step on the first frame the key has been held 150 ms and the
  slide in progress has ended; at most 2 unsettled steps and 3 unsettled inputs, a capped press
  kept for 2 s and sent from a later frame; the release when the last key is let go. Its server
  slot is the arm's (`heldSlotStart`): O and W2 date a held step back by up to 50 ms of its late
  gap, W1 (`db32b1a7`) dates every input by the step rule. Each send records the predicted end
  of the slide in progress before it (`slide_end_ms`).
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
checks the honest walker against each arm's browser client: in each arm at 60 and at 30 Hz, on
the local link in one lane, A's browser walks one key trace (`HONEST_CHECK_WALK`, cell.mjs: 4
steps East from (3, 7), a turn North, 2 more), its key changes fired at its frames. Then a
scripted honest walker of the same arm walks the key changes A fired, each at its time from A's
first keydown, on frames from its own first keydown. Both sides' movement calls are timed as they
enter the uplink lane, before any delay (A's after Playwright's socket hop). An entry passes
(`compareHeldSends`) when both send the same number of held steps and each of the walker's is
within the browser's p99 frame interval of the browser's, both timed from the first keydown. The
runner writes `honest-check.record.json` to its run directory and to
`scripts/net-experiment/honest-check.record.json`, with the SHA-256 of `walker.mjs` as the run
read it (`sources`), and ends `HONEST CHECK ok` or `NOT ok`; `honest-check.test.mjs` checks the
committed record: its sources as they are, the walk's 5 held steps on both sides of each entry,
both ending on one tile, and, beyond the pass rule, each entry's worst gap within half a frame
at its rate.

### Length

From the dry run's timings ("Dry run"), with room added: a mix walk is taken as 3 s of wall
time, a press 5.5 s, a walk with a turn 7 s, a stall walk 8.5 s, an x2.3 walk 5.5 s, a tap walk
6 s, a door walk 10 s (its walk back through the door included), a door row's walk 12 s, an
encounter row's 25 s (its priming and rejoin included), a crowd walk 6 s, and a cell's setup
(database, vite, two browsers, the join) 25 s. The runner uses the same figures for a cell's
planned duration.

| Row | Cells | Walks | Lane-minutes |
|---|---|---|---|
| `press` | 36 | 1,800 | 180 |
| `turn` | 36 | 7,200 | 855 |
| `stall:<kind>` | 30 | 3,000 | 438 |
| `switch` | 24 | 480 | 66 |
| `x2.3` | 18 | 900 | 90 |
| `tap` | 18 | 3,600 | 368 |
| `door-walk` | 36 | 7,200 | 1,215 |
| `door:<kind>` | 36 | 2,304 | 476 |
| `encounter:<kind>` | 36 | 2,016 | 855 |
| `crowd:1`, `crowd:3` | 12 | 240 | 29, each cell alone in its slot |
| Sum | 282 | 28,740 | 4,571 |

The night is the calibration's 21 minutes, plus the 4,542 lane-minutes of the cells that share
the lanes divided by the lanes, plus the crowd's 29 minutes, which no lane count divides: 10.3 h
at 8 lanes, 13.5 h at 6, 19.8 h at 4, 38.7 h at 2, 76.5 h at 1 (`projectMinutes`). A slot lasts
as long as its longest cell, so a night runs somewhat longer than the division says. Nothing is
cut: the runner logs its projection when the plan is fixed.

## How a night runs

- **The trees.** The runner serves head from the checkout it is started from. It refuses to
  start on a tree with uncommitted changes to tracked files, records the commit, and checks both
  again before every slot: a change stops the run. An arm of another commit is built from a
  detached tree of its own (`git worktree add --detach <run>/trees/<commit>`), with its own cargo
  target and `npm ci` in its client (run again on a later start until it has once finished); the
  build may not change its tracked files. Each build's server module is `module.<build>.wasm`,
  and the manifest records each arm's commit and the module's SHA-256, for every start
  (`armsByStart`). The tree stays registered with the repository after the night: remove it
  with `git worktree remove <run>/trees/<commit>`. Each lane's vite server
  (`scripts/net-experiment/vite-server.mjs`) has its own cache directory, no hot reload and no
  file watcher, and a rig page's socket to it is answered by one that never speaks. A row counts
  its pages' reloads, which must be 0.
- **Lanes.** A lane is three logical CPUs, the same ones at every lane count. The runner pins
  lane i's cell to them, and the SpacetimeDB host and itself to the CPUs left when as many
  lanes as the machine has room for (three CPUs each and two over, eight lanes at most) have
  theirs. Every CPU figure comes from the list of CPUs the runner may use, read once when it
  starts. The sidecar runs in Docker's own machine and is not pinned. One cell runs in a lane at
  a time: a child process group (the cell, its vite server, its replay link) and two browsers
  whose profiles are under the lane's directory, on the lane's database: each cell publishes its
  arm's module to it with the data cleared, which keeps the database's identity and starts its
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
  rate; its cells are the arms O, W1, W2). A slot is the next L cells of the list; the cell at
  place p of slot s runs in lane (p + s) mod L. The cells of a slot set up, wait for each other,
  and start walking together; the next slot starts when the last has ended. So the arms of a
  group walk at the same time or in neighbouring slots on the same machine, always in different
  lanes, and every slot's arm counts differ by at most one. A group's arms run in the order O,
  W1, W2, so where a group is cut between two slots its later arms are the ones in the later
  slot; at some lane counts (4, 7) a lane runs one arm for several slots in a row. After a
  resume a slot keeps only its unfinished cells, so a resumed slot can be short and its arm
  counts can differ by more. Each lane's vite server keeps a cache directory per build.
  A slot is cut every L cells whatever the groups; every slot but the night's last is full when
  no cell is skipped, so each cell walks beside L − 1 others. A crowd cell is the exception: it
  takes a slot of its own in lane 0, pinned to the CPUs of every lane, where the list reaches it,
  and a crowd group's O, W1 and W2 run in consecutive slots in that order; the other cells are cut
  into slots as if it were not in the list, so a slot of them left short when the list reaches the
  crowd runs after it. `cells.jsonl` has every cell's slot, start and end, for an analysis that wants to
  know what ran beside a cell.
- **A cell that fails or stalls.** A cell has a planned duration (its walks × the timed walk,
  plus its setup). A child that exits with an error, or is still running at twice its planned
  duration plus 12 s a walk, warm-ups included (B's two waits of up to 6 s for the walker at
  rest, before and after each walk: a renderer that does not settle is a finding, not a fault), has its process group
  killed and is recorded in `cells.jsonl` as `failed` or
  `stalled` with its error text and log path. The run moves on; the rest of the slot waits for
  a stalled cell's deadline. Before a cell starts the runner checks that the lane's port is
  free, and kills what a dead cell of this run left on it. Three failures or stalls in a row in
  one lane, of more than one arm, stop that lane and raise `lane_stopped` in the heartbeat: a
  fault of the lane fails every arm, and one arm's failures are that arm's finding, so its cells
  are recorded and the lane goes on. A crowd cell runs on every lane's CPUs: its end is left out
  of lane 0's run of three, and a stopped lane 0 does not skip it. `--retry-failed` on a later
  start runs failed cells again.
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
  servers, its host), checks the commit and the plan hash, cuts a last line with no newline from the rows, the
  cells, the frames and B's message log, keeps every row,
  skips finished cells and resumes an unfinished cell at its first walk without a row (a crowd
  walk: without a row from each of its walkers on the local link), after three warm-up walks. Rows written after a restart carry `attempt` above 1.
- **Stop.** `just net-experiment stop` creates `STOP` in the run directory; each lane ends its
  cell after the walk in progress, and the runner exits.
- **Disk.** The runner refuses to start cells whose estimated disk use would leave less than 5 GiB
  free (`scripts/net-experiment/disk.mjs`). A new night is checked before calibration: the plan,
  the calibration's cells, and samples and export hours for the night's projection at one lane
  (or `--lanes`), the longest it can run, so a night the calibration slows does not stop on disk
  after it; the calibration's own minutes and the trees of other commits are not counted. The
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
| `manifest.json` | git SHA, each arm's build, commit, watcher and module SHA-256 (and every start's, `armsByStart`), the plan, its hash and the verdict's cells, lane count and pinning, start and end times, each start's CPUs of the host and the runner (`hostCpus`) and of its lanes (`laneCpus`), machine facts, the client's resolved telemetry config (which must be disabled), the sidecar's services, each night's encounter battles by kind (`encounterKinds`) |
| `schema.json` | every column of `rows.jsonl`: name, type, unit, meaning |
| `rows.jsonl` | one line per walk (a crowd walk: one per honest walker on the local link), append-only |
| `frames/<cell>.jsonl` | the two pages' per-frame recordings of each walk (a crowd walk: each walker's sends and B's frames of it, and the hostile walker's line), so a measure can be recomputed |
| `ws/<cell>.jsonl` | B's message log: per walk, the `character` changes B received since the line before, where the walk began and the frames that did not decode |
| `cells.jsonl` | one line per cell start and end: state, error, duration |
| `calibration.json` | the lane decision with its inputs |
| `heartbeat.json`, `progress.log` | where the run is |
| `logs/` | each cell's output, each page's console errors, the host's module log of each cell that ended by itself, from its publish (a killed cell leaves none), the build's and the host's output |
| `machine.jsonl` | load average, CPU and memory every 15 s, sampled by the runner |
| `host-metrics.jsonl` | the host's `/v1/metrics` every 5 minutes while the sidecar scrapes the host (its targets read at each sample), else every 60 s, fetched by the runner |
| `cli.toml` | the runner's CLI config, logged in as the host's identity (`scripts/local-host-login.mjs`) |
| `cli.toml.refused-<stamp>` | a config whose token the host refused (401), kept by the helper before it minted a new identity; moving it back over `cli.toml` restores that identity |
| `cells/`, `specs/` | each cell's last status, its page's build stamp (`<cell>.facts.json`) and the spec it was started with |
| `honest/<cell>.json`, `honest-check.record.json` | the honest walker's check only: each entry, and the record of them all ("The honest walker's check") |
| `trees/`, `module.<build>.wasm` | the detached tree and cargo target of each arm not at head, and each build's server module |
| `prometheus/` | the host's series and the machine's load, memory, CPU and pressure series from Prometheus, an hour a file, exported at the end of a night when the sidecar came up |
| `stdb/`, `vite-cache/`, `tmp/`, `pids/`, `barrier/`, `lock` | the runner's working state |

A row names: stage, slot, lane, cell, arm, its build's commit, row, link, the traces' SHA-256, pass, frame rate, walk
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
just net-experiment night                        # the night
just net-experiment status                       # where the newest run is
just net-experiment stop                         # end after the walks in progress
just net-experiment night --run-dir <dir>        # resume it
just net-experiment dry-run                      # all three arms, a few walks a cell, two lanes
just net-experiment --honest-check               # the honest walker against each arm's browser
```

`--lanes N` takes a lane count without the calibration, `--retry-failed` runs failed and
stalled cells again, and `--no-sidecar` starts no sidecar. A night needs `client/node_modules`
(`npm ci` in `client/`), a committed tree, the network or npm's cache for the other arm's
`npm ci`, ports 3970, 5470 to 5477 and 9470 free, and the machine left alone: no builds, no
other runs, no sleep. Start it where closing the terminal does not end it (`tmux`, or `setsid
nohup`): the runner ends its children when it is told to end, and a later start on the same
run directory kills what a runner that died left behind. It kills only processes started with
a path under that directory's `specs/`, `tmp/`, `vite-cache/` or `stdb`.

## Dry run

`just net-experiment dry-run` runs the night on a short plan in 2 lanes, in all three arms, in a
run directory of its own, and ends with `DRY RUN ok` or `DRY RUN NOT ok` and a report
(`dry-run.json`).

- **The plan**: a calibration of 3 walks a lane at 1, 2 and 1 lanes (its decision is recorded
  and not used: the dry run takes 2 lanes), then in each arm every row of the night once: a press
  cell on `c100` at 60 Hz (3 walks), a walk-with-a-turn cell on `u40-120` at 30 Hz (4), each of
  the five stalls at 60 Hz (2 each), a switch-after-join cell on `u40-120` at 60 Hz, an `x2.3`
  cell on `c100` at 60 Hz, a `tap` cell on `local` at 30 Hz and a door-walk cell on `u40-120` at
  60 Hz (3 walks each), a door cell on `c150` at 30 Hz and an encounter cell on `local` at 60 Hz
  (each kind once), and a `crowd:1` and a `crowd:3` cell at 60 Hz (3 walks each, each in a slot
  of its own): 45 cells.
- **A stalled cell.** W1's switch cell is made to hang after the barrier. It must be recorded
  as `stalled` and the run must go on.
- **A restart.** The dry run kills the runner (SIGKILL) once five counted night rows are
  written, and starts it again on the same directory. No counted walk may have two rows, and
  rows after the restart carry `attempt` 2.
- **OK** also needs counted rows in every arm; key phases on every counted row, and the same key
  phases and release point in every arm's walk of one row, link, rate and `walk_k`; no lane CPU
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
  also needs every door, encounter and tap row in
  every arm; an effect lead on every door walk, door and burst row; `effect_deferred` on every
  door and encounter row of A's whose effect acted; every encounter row primed,
  with its battle on the step its kind names; each burst's effect on the step its schedule names, 8 step sends, 20 ms apart
  to within 5 ms; and a `refusals` object on every row. A door or encounter cell has one counted
  burst, its effect on step 2. Bursts with the effect on steps 3 and 4 were run apart from the dry
  run on `u20-140` (2026-12-18, a W2 door cell at 30 Hz and an encounter cell at 60 Hz): each
  acted on its step, with 8 sends; the door's step-4 burst had 2 sends refused `too early` and 2
  `effect pending`, the others 4 or 5 `effect pending`.

The run of 2026-12-18 UTC (commit `f8f0e147`, a 32-thread WSL2 machine, with the sidecar) ended
`DRY RUN ok` in 23.6 minutes, both builds included:

| | |
|---|---|
| Cells planned, whole | 27, 26 |
| Not whole | the hung cell, W1's switch cell (`stalled`) |
| Failed cells | 0 |
| Rows, counted rows (calibration included) | 210, 117 |
| Counted night rows by arm | O 36, W1 33, W2 36 |
| Counted walks with two rows | 0 |
| Rows written before the kill, rows with `attempt` 2 | 35, 4 |
| Walks off plan or aborted | 0 |
| Builds | head and `db32b1a7`, each with its own module, recorded for both starts; every page's build stamp and watcher switch were its arm's |
| Key phases | on every counted row, the ones their seeds give, and with the release point the same in every arm's walk; the largest distance of a key change from its planned point 6.8 ms |
| `Delta` replay | within one frame interval on all 99 counted walks of A's page |
| B's stands of 50 ms or more | 30 from the server's dating, 96 from late data, 6 unattributed; on every row they add up to `standstills_50` |
| Message logs | every frame of A's, B's and the walker's decoded; at least 3 updates of the walker a walk in B's |
| `off_tile` | 19 of the 21 door rows, in every arm: B's last frame of the walker is one or two tiles short of the door, as the warp acts 150 ms before the door step's slot; 0 on the other 78 walks |
| Door and encounter effects | on every door walk, door and encounter row, each with its lead; 6 (each arm's `door:after2` and `encounter:after2`) after A's release, read from A's rows; `effect_deferred` on all 39 door and encounter rows of A's, true on each arm's 2 `after2` rows |
| Encounter labels | every encounter row primed, its battle on the step its kind names; `encounterKinds` by arm in the manifest |
| A door walk's way back | 11 steps on every walk |
| Bursts | each burst's effect on its scheduled step, 8 step sends 20 ms apart to within 5 ms |
| Page requests to neither the vite origin nor the game's host | 0 |
| Sidecar | up and scraping the host at both starts |
| Lane databases | 2, one a lane, every cell's publish clearing its lane's; the module's `init` in all 30 cells' module logs; no page saw a third player; the runner published as its host's identity (`cli.toml`) |
| Disk | 1.2 GB in all: `trees/` 0.75 GB, `stdb/` 0.47 GB, `prometheus/` 16 MB, `host-metrics.jsonl` 5.7 MB (6 samples, 5 minutes apart), `frames/` 4.8 MB, `ws/` 0.6 MB |
| Calibration (3 walks a lane, not used) | 2 lanes failed; it chose 1, its baseline unstable |
| Mean wall time of a walk | mix 2.7 s, press 5.5 s, walk with a turn 6.9 s, stall 7.3 s, x2.3 2.2 s, tap 4.5 s, door walk 8.7 s, door row 9.3 s, encounter row 10.7 s |
| A cell's setup, median | 17.8 s |

"Length" takes these rounded up, with more room for a stall walk (8.5 s), an encounter row's
walk (25 s: its priming varies with the countdown it finds) and a setup beside more lanes (25 s).

The run of 2026-12-19 UTC (commit `aa05a979`, the same machine, with the sidecar), with the
`crowd:3` cell, ended `DRY RUN ok` in 26.0 minutes, its other figures as above (30 cells, 29
whole, the hung cell the one not whole; 35 rows before the kill, 4 with `attempt` 2; no walk off
plan). Each arm's crowd cell ran alone in its slot (slots 13 to 15, lane 0) in 35 to 42 s: 16
walkers joined and B saw 17 players; every counted walk gave 12 rows, none off plan, each with
`excess_50` and the recoils; B drew all 16 walkers, the hostile one included, on every frame of
every walk; the walkers' frames ran late by 1.39 to 1.45 ms at p99 (3.2 ms at most) over 3,222
frames a cell. B's stands of 50 ms or more of the crowd's walkers: 0 in every arm, so no excess
and no recoil. The hostile walker sent 56 to 63 steps a walk (warm-ups included), 46 to 53 of
them refused, every one `too early`; the server published 5 to 10 move events a walk for it
(`Move`, and one `Bump` on one warm-up walk in each arm), over a flood of about 1.2 s. B's log of
a crowd walk was 13 to 15 KB a line, 39 to 48 KB on the cell's first line, which holds its setup,
every frame decoded; a crowd walk's frames line was 194 to 216 KB. A crowd walk took 4.6 s of wall
time; "Length" takes 6 s.

The run of 2026-12-19 UTC on commit `d0d652d7` (the same machine, with the sidecar), with every
row of the night, the five stalls and both crowd rows included, ended `DRY RUN ok` in 35 minutes:
45 cells, 44 whole (the hung cell the one not whole), no failed cell, no walk off plan, 35 rows
before the kill and 4 with `attempt` 2; counted night rows O 122, W1 119, W2 122. Each stall gave
its 2 walks in every arm. Each `crowd:1` walk gave 14 rows (12 for `crowd:3`), with no excess
stand-still and no recoil in any arm. The `Delta` replay was within one frame interval on all 123
counted walks of A's page (at most 5.4 ms, on a door walk). The first run on that commit ended
`DRY RUN NOT ok` on one check alone: in W2's encounter cell, alone in its slot with the machine
6 % busy, both pages' frames slowed from the second counted walk on (the longest gap 25 to 40 ms,
18 to 22 ms in every other encounter cell), and B's page took the walker's rows later than the
runner's log of its socket shows. Its `Delta` rose to 31.5 to 35 ms while the replay stayed at
17.4 ms, a difference of 17.6 ms, over the frame interval; the walk's `delta_replay_ok` is false.
No game code changed between the two runs, and the same cell replayed within 0.6 ms on the second.
The dry run's figures are a check of the machinery and are not results: a few walks a cell say
nothing about an arm.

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
