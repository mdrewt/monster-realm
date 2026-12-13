# The overnight experiment: `Delta`'s percentile and the watcher's rig rows

**What this records.** The plan of the experiment that chooses `DELTA_PERCENTILE`
(`client/src/net/serverClock.ts`) and measures the watcher (`client/src/render/remoteTimeline.ts`)
on a link, and the runner that carries it out unattended (`scripts/net-experiment/`). The runner
spends no model tokens: node and shell drive the two-browser rig of `docs/remote-timeline.md`. The
operator starts each night by hand. The data stays outside the repository; a later change reads
it and commits the derived tables.

The measures are defined in `docs/remote-timeline.md`, "What is measured" and "Measures on any
path of the mix". This document cites them and does not restate them.

## Terms

- **Variant.** A client build that differs from the commit only in `DELTA_PERCENTILE`: P75, P90
  and P95. The runner serves each from the same tree through a vite transform that rewrites the
  one constant and refuses to start when the line is not found exactly once. Every variant is
  built with `VITE_MR_REMOTE_WATCHER=on`.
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

## The walk-pattern mix

Every percentile cell (calibration, pilot, stage 2) walks the same kind of sequence: walk k's
pattern is drawn from a seed of (profile, frame rate, pass, k) and from nothing else, so walk k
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
| `stop-go-quick` | 8 % | Walks, lets go during a step and presses again 20 to 80 ms later, before that step's slide ends (so before the client's next send), and walks on. |
| `stop-go-real` | 8 % | Walks, lets go, stands on the tile for 200 to 500 ms after the slide ends, presses again and walks on. |
| `bump` | 8 % | Holds a direction into a blocking tile and keeps the key down 200 to 500 ms after reaching it. |

**Parameters.**

- Lengths are skewed short: a leg is 1 + ⌊u² × (max − 1)⌋ tiles for a uniform u, where max is
  what the open region allows from that tile in that direction (at most 19, the run of row 7 of
  zone 1 from x = 2 to x = 21). A walk has at most 24 steps.
- A `tap` is one tile. `stop-go` walks have one interior stop; each of their two parts is 1 to 8
  tiles.
- A turn is made in the page, in the frame that first reads A's predicted tile on the corner:
  the new key goes down and the old one up in the same frame (as the walk with a turn does).
- The release falls at a phase of a step drawn uniformly from 0.05 to 0.95: the page lets go
  that fraction of `STEP_MS` after the frame that first reads the predicted tile on the walk's
  last tile. The cadence sender sends the next step when a slide ends, so a release inside the
  slide ends the walk on that tile.
- Before the first key B has drawn A at rest for four steps plus an offset: the fractional part
  of k × 0.618, times `STEP_MS`.
- Every key change is fired by the page itself in a frame callback. The test runner sends the
  whole key plan to the page once, before the lead-in.

**Paths.** The generator reads `game-core/content/zone_maps/000-core.ron` and
`game-core/content/npcs/000-core.ron`, and a cell refuses to start when the page's wasm map
(`__game().map`: `walkable` and `terrain`) differs from what the generator read. A tile is
**open** when it is floor or path (not tall grass, not sand), not a warp, not the watcher's tile
(2, 5), not an NPC's tile and not next to one. Every tile of a path is open. One more open tile
lies beyond the path's end along its last leg, and beyond every corner along the incoming leg,
except at the end of a `bump`, where the next tile blocks. Each pattern starts where the one
before it ended. When no path of the drawn class fits from there (40 seeded attempts), the plan
moves A to the anchor (10, 7) by single hook steps first; that repositioning is part of the
seeded plan, is not recorded as a walk, and is in the duration estimate. A walker found off its
planned start (a walk that ran a tile long) is walked back the same way.

**What counts.** A walk whose end tile on the server differs from the planned one is recorded
with `off_plan` set and leaves every countable set. `bump` walks are reported only and leave
every gated denominator: the watcher draws a bump as no displacement, so their overshoots and
recoils are 0 by construction. Encounter stops are not in the mix; the rig cannot place one
(every path keeps off grass and sand), so `wr261204-m.4`'s row is not run.

**The walk window W** is 11 s (`PROFILE_WINDOW_MS`). The longest walk of the mix is 1.0 s of
lead-in, at most 24 steps and one stand (5.6 s), and up to 1.8 s from the release to the end of
the recording: 8.4 s. 11 s and the traces' 120 s share no factor above 1 s, so walk k reads from
trace second (11 k) mod 120 and a cell of 120 walks starts once at each of the 120 whole seconds
of the trace: 120 distinct offsets. A per-message link has no trace; `startWalk(k)` reseeds each
lane's generator from (seed, k, direction).

## Stage 1 (the first night)

In order: the calibration, the watcher's rig rows on P95, the pilot, the agreement cells.

### The calibration

The P95 build walks the mix on `c100` at 60 Hz with the sidecar running: 120 walks in 1 lane,
then at 2, 4, 6 and 8 lanes at least 120 walks in all and at least 30 in each lane. About
30 minutes. Each count is compared with the 1-lane run:

| Measure | Tolerance, fixed before any run |
|---|---|
| Share of walks with a long frame (on A or on B) | within 1 percentage point |
| First pixel, median | within 5 ms |
| First pixel, 95th percentile | within 5 ms |
| Replay lateness, 99th percentile (a message's delivery after its scheduled time) | within 2 ms |

The runner takes the largest count that passes all four, writes the comparison to
`calibration.json`, and prints the count. When no count above 1 passes it goes on with 1 lane
and says so. `--lanes N` skips the calibration and is recorded in the manifest as the
operator's choice.

`c100` is used because every message passes a replay timer there and the first pixel varies only
with the tick phase, which the rest offset sweeps: the 95th percentile of 120 walks is steady to
about 1 ms, so the 5 ms tolerance measures contention, not sampling.

### The watcher's rig rows (P95)

Each keeps the protocol its bound is defined on (`docs/remote-timeline.md`, "The rig", "A walk
with a turn", "A stalled uplink").

| Rows | Protocol | Links | Rates | Walks a cell | Cells |
|---|---|---|---|---|---|
| y2.8, y2.14 | press from rest, 650 ms | `local`, `c100`, `c150`, `c250`, `u40-120`, `u20-140` | 60, 30 Hz | 50 | 12 |
| y2.9, y2.10, y2.12, y2.14, y2.15, y2.19, y2.20 (delay on before join) | the 20-step walk with a turn | the same six | 60, 30 Hz | 100 | 12 |
| y2.9 (stall), y2.10, y2.11 | the five stall rows | `local` | 60, 30 Hz | 100 | 10 |
| y2.15, y2.20 (delay switched on after join) | the walk with a turn; the link is `local` until both pages have joined | `c100`, `c150`, `u40-120`, `u20-140` | 60, 30 Hz | 20 | 8 |

Not run by the runner: y2.16's fifteen walkers and its hostile walker, y2.17's three records
(the jittery walker's delay on one direction or in another zone, the lateness of event stamps,
the staircase), and `wr261204-m.4`'s encounter stop. They need a crowd of pages, a client that
sends past the page's own sender, an arrival stamp for events, and an encounter the paths keep
off; none is in the two-page engine.

### The pilot

P75, P90 and P95 on every link of J at 60 Hz, tuning traces, one pass, 120 walks a cell: 18
cells. 120 walks cover every offset of a trace once. About 90 of them start facing their
direction from rest and so count for the first pixel; the pilot's question is the difference of
the 95th percentiles, reported with a bootstrap interval over the paired walks (2,000 resamples,
seeded).

### The agreement cells

P75, P90 and P95 on `local`, `c100`, `c150` and `step` at 60 Hz, 50 walks a cell: 12 cells,
reported and not judged (the three variants are expected to agree on the even links).

### Length

Estimated from the timed cells of "Dry run": a mix walk takes about 5 s of wall time, a press
4 s, a walk with a turn 8.5 s, a stall walk 10.5 s.

| Part | Lane-minutes |
|---|---|
| Rig rows: press | 40 |
| Rig rows: walk with a turn | 170 |
| Rig rows: stall | 175 |
| Rig rows: switch after join | 25 |
| Pilot | 180 |
| Agreement cells | 50 |
| Sum | 640 |

Stage 1 is the calibration's 30 minutes plus 640 lane-minutes divided by the lanes: 3.2 h at 4
lanes, 5.8 h at 2 lanes, 11.2 h at 1 lane. At 1 lane the runner applies these cuts, in this
order, until the projection is under 8.5 h, and names each in `progress.log`:

1. The agreement cells are not run (they are reported only).
2. Stall rows: 50 walks a cell. y2.11's "0 of 100 walks" becomes 0 of 50: the upper end of the
   exact 95 % interval for no event rises from 3.6 to 7.1 per 100 walks.
3. Walk with a turn: 60 walks a cell. A recoil rate with no event has an upper end of 6.0 per
   100 stops in place of 3.6.

With all three the 1-lane night is 30 + 180 + 40 + 102 + 88 + 25 = 465 minutes, 7.8 h. No cut is
made to the pilot.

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
  2. The rig rows of stage 1 for each candidate, at stage 1's walk counts (y3.3 (c); P95's are
     stage 1's).
  3. P95 and the candidates on J's held-out traces at both rates in two passes. Their pattern
     seeds carry the split's name, so no held-out walk repeats a tuning pattern, and a
     per-message link takes a different seed.
- **Sizing.** Walks per link and variant, pooled over the two passes and the two rates = 800 ÷
  the share of the pilot's walks that were countable for the scarcer of the two gated counts
  (an overshoot past the last tile, a 3 px recoil at the stop), and no fewer than the walks that
  give 1,140 tiles of stand-still window (a rate with no event then has an upper end of 0.263
  per 100 window tiles). A cell is a quarter of that, rounded up. With 87 % countable the first
  term gives 920 walks, 230 a cell.
- **Leaving early.** After each cell the runner pairs the variant's finished walks on that link
  with P95's (same split, rate, pass and k) and, for each gated count, asks whether y3.3 (a)
  could still hold if every remaining countable walk of that link were clean in both variants
  (the remaining countable walks are known from the seeded plan). When it could not, the
  variant's remaining cells on that link are recorded as `left-early` with the counts, and are
  not run.
- **The interval** of a variant's difference from P95, per link:
  - Counts per 100 stops (overshoots, 3 px recoils): over the paired countable walks n, with b
    walks where only the variant has the event and c where only P95 has it, the upper end is
    the Clopper–Pearson upper bound of b of n at 97.5 % less the Clopper–Pearson lower bound of
    c of n at 97.5 %. The two one-sided bounds make it a conservative exact 95 % interval. With
    b = c = 0 and n = 800 it is 0.46 per 100.
  - Excess stand-stills: the same with exact Poisson bounds on the two event totals over the
    paired walks' window tiles, per 100 window tiles. y3.3's 0.05 per walk was set on the walk
    with a turn, whose window is 19 tiles: the bar is 0.263 per 100 window tiles.
- **Length.** A stage-2 mix cell of 230 walks takes about 19 minutes. Per candidate: 48 mix
  cells (912 lane-minutes) and the rig rows (410 lane-minutes); P95's 48 mix cells are run once.

  | Candidates | Lane-hours | 8 lanes | 4 lanes | 2 lanes | 1 lane |
  |---|---|---|---|---|---|
  | 1 | 37 | 4.7 h | 9.3 h | 18.6 h | 37 h |
  | 2 | 60 | 7.4 h | 14.9 h | 30 h | 60 h |

  The command stops starting cells once the next one would end past `--max-hours` (8.5), prints
  `STAGE2 not finished: <n> cells left; run the same command again`, and the same command on a
  later night resumes. Each night is one command.
- Not run: y2.16's fifteen-walker phase (above).

## How a stage runs

- **Lanes.** At lane count L the runner pins lane i to its own cores and the SpacetimeDB host,
  the sidecar and itself to the rest. One cell runs in a lane at a time, as one child process
  with its own two browsers, vite server, replay link and database.
- **Rotation.** In slot s lane l runs a cell of variant (s + l) mod V of the stage's variant
  list (reversed for pass 2), taking that variant's next cell. Every variant passes through
  every lane, and in any slot the lanes' variants differ in number by at most one. Cells of one
  group take about the same time, so the slots stay close to aligned.
- **A cell that fails or stalls.** A cell has a planned duration (its walks × the timed walk,
  plus 90 s). A child that exits with an error, or is still running at twice its planned
  duration, is killed and recorded in `cells.jsonl` as `failed` or `stalled` with its error
  text and log path, and the lane takes its next cell. A failed cell is not retried in the same
  run; `--retry-failed` on a later start runs them again.
- **Heartbeat.** Every 15 s the runner rewrites `heartbeat.json` (time, cells done, failed and
  left, walks done, each lane's cell and walk) and appends a line to `progress.log`: cells done
  of total, elapsed, projected end.
- **Restart.** Rows are appended and flushed walk by walk. On a start with an existing run
  directory the runner checks the plan hash, keeps every row, skips finished cells and resumes
  an unfinished cell at its first walk without a row.
- **Stop.** `just net-experiment stop` creates `STOP` in the run directory; each lane ends its
  cell after the walk in progress, and the runner exits.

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
| `logs/` | each cell's output, each page's console errors, the host's module log of each database |
| `machine.jsonl` | load average, CPU and memory every 15 s |
| `host-metrics/` | the host's `/v1/metrics` every 15 s |
| `prometheus/` | the run window's Prometheus series, exported at the end of a night |

A row names: stage, lane, cell, variant, link, the traces' SHA-256, pass, frame rate, walk index,
seed, the pattern's class and parameters (turn count and kinds, start facing, pause regime),
every measure with a countable flag (a measure that does not apply is `null`, never 0), the
measured stop's trace time, whether each interior stop reached the server, long frames, replay
lateness, and the machine's load.

**The sidecar.** `scripts/net-experiment/sidecar/compose.yml` starts Prometheus scraping
node_exporter and the host's `/v1/metrics` every 15 s, and Grafana under the `watch` profile.
Alloy, Loki, Tempo and the browser's OTLP path do not run, and `ops/observability/` is unchanged.
Browser telemetry is off in every rig page. The runner also samples the machine and the host's
metrics itself, into the run directory, so the record does not depend on the stack.

## Commands

```sh
just net-experiment stage1                       # night 1
just net-experiment status                       # where the newest run is
just net-experiment stop                         # end after the walks in progress
just net-experiment stage1 --run-dir <dir>       # resume night 1
just net-experiment stage2 --run-dir <dir>       # night 2, and again to resume it
just net-experiment dry-run                      # both stages, a few walks a cell, two lanes
```

## Dry run

Not yet run.
