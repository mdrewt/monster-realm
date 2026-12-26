# Send-pipeline depth: one step in flight, and a second on a slow link

**What ships.** A held key's steps are sent on the frame the own predicted slide ends, to a server
that applies each step when it accepts it ("The cadence sender: measured, in use"); it is the
only sender. The rest of this document is the record of the ack-paced sender, the sender made for
a server that drained one input per character per tick, and of its measurements; "as it ships" in
them names that sender at the commit measured. The code it names (`frameLoopMaySend`, `owed`, the
divergence emitter, `MOVE_QUEUE_CAP`, the flag `VITE_MR_MOVE_SENDER=ack`) is deleted. Under that
sender a held key kept one `Step` in flight. On a link whose round trip was within
50 ms of the step interval, or longer, the frame loop sent the next `Step` while one input was
still unanswered, timed to reach the server just after the tick that drained the input before
it. The divergence emitter sent only with nothing unanswered, on every link.

- On a local link one step in flight already lands a step on every server tick, and no run of
  the build as it ships sent a second step there: a hold travels what one step gives it.
- With one step in flight alone, steps start to miss a tick from about 92 ms each way at 60 Hz,
  and from about 100 ms every step does: the walk halves in speed and the own avatar stops on
  every tile. With the slow link's second step the walk moves 5.00 tiles a second at 75, 85, 92,
  100 and 150 ms each way, at 60 Hz and at 30 Hz, with no stand-still of 100 ms or more once it
  is under way.
- The own avatar teleported in 0 of 400 presses at 100 and 150 ms each way. On a local link it
  teleported in 0 of 450 presses at 60 Hz and 3 of 450 at 30 Hz, and so did one step in flight
  with the same seeds: no second step was sent in any of them. A turn pressed mid-walk was
  accepted in 30 of 30 presses at every delay.
- Plain depth 2 is a no-go. `<= 1` on both emitters teleports the own avatar in 7.8 % of presses
  from rest at 60 Hz and 27.1 % at 30 Hz, against 0.0 % and 1.3 % with one step. `<= 1` on the
  frame loop alone keeps depth 1's teleport share, but the server then refuses a turn pressed
  during a walk (30 of 30 presses), a committed hold travels a tile further, and every walk
  starts faster than walking speed.
- What the second step leaves is under "What the second step leaves": a pause between a walk's
  first tiles at 150 ms each way, a press refused in a short window at a walk's start, a tile
  taken back when a wild battle starts under it, and an uneven link improved but not mended.
- A third input in flight removes neither of the first two without a cost elsewhere ("A third
  input in flight", `fork-a: no-go`). With `MOVE_QUEUE_CAP` 3 and three inputs in flight a
  walk's start pauses in 194 of 200 presses at 150 ms each way, against 64. With the third
  input paced no walk start of 200 pauses, and 3 held walks of 52 stand still once mid-walk.
- The sender that ships sends a held walk's steps at the end of the own slide ("The cadence
  sender: measured, in use"). On a server that applies a step when it accepts it, it teleports in
  0 of 1,300 presses, has no second direction refused in
  480 and no pause at a walk's start in 200 at 150 ms each way.

Three sets of measurements, all in headless Chromium under Playwright (1.61.1 for the first two,
1.65.1 for the third), on the vite dev client, with the server on the same machine. `STEP_MS` is 200
ms and `HOLD_COMMIT_MS` is 150 ms in all three; `MOVE_QUEUE_CAP` is 2 except in the two scratch
builds that raise it.

- **The depth study** ("Results", "Why", "Alternatives scored"): commit `c9674f5b`, with the
  continued-walk render for remote players and the turn-first press in place, against
  SpacetimeDB 2.11.0. The depth changes were made in a scratch worktree; none is in the
  repository.
- **The slow link's second step**: SpacetimeDB 2.16.1. The comparison with one step in flight
  ran in a scratch worktree of commit `371fa265` that carried the rule behind a switch; the
  rule's own numbers were then taken again from `client/src/shell/movement.ts` as it ships, with
  send counters added, and the local-link teleport sample from that file at `371fa265` with the
  same counters and seeds.
- **A third input in flight**: SpacetimeDB 2.16.1, two scratch worktrees of commit `5d4a109c`
  and three builds measured side by side: the file as it ships with a send log, and two builds
  with `MOVE_QUEUE_CAP` 3.

## The question

A held direction key walks a character by sending one `Step` at a time. The study's two
continuation emitters were in `client/src/shell/movement.ts`: the frame loop (`stepWorldFrame`)
and the divergence branch of `reconcileFromStore`. With one step in flight both sent only when
`predictor.outstandingSteps === 0` and `owed.count === 0`: nothing sent was still unanswered, and
the queue the server last published was empty. The server drained one input per character per
tick, and its queue held two.

Would letting one more step be in flight (`<= 1` in place of `=== 0`, on both counts) give
every player who watches a walker a steadier stream of position changes? The hard constraint
is the press-phase teleport: the share of presses from rest in which the own avatar jumps
instead of sliding.

Where one step in flight costs the walker, on a slow link, the second question is what restores
walking speed without the costs of a second step: "The slow link's second step".

## Variants

| Name in this file | Frame-loop emitter | Divergence emitter |
|---|---|---|
| Depth 1 | `=== 0` | `=== 0` |
| Depth 2 | `<= 1` | `<= 1` |
| Depth 2, frame loop only | `<= 1` | `=== 0` |
| Depth 1, with the slow link's second step (the ack-paced sender) | `=== 0`, or `<= 1` on a slow link once the step would land after the next tick (`frameLoopMaySend`) | `=== 0` |

Each cell is the condition on both counts: `<= 1` stands for
`predictor.outstandingSteps <= 1 && owed.count <= 1`. "`<= 1`" names no emitter, so the third
variant is measured beside the literal one. The depth study measures the first three; the
fourth has its own section.

## The rule the verdict follows

Written before the press runs finished. A variant gets a go only if all three hold:

1. **A watcher gains.** At a link delay the game is played at, the watcher receives fewer late
   steps (position changes 1.5 × `STEP_MS` or more apart) or draws fewer stand-still intervals
   than at depth 1.
2. **The teleport constraint holds.** At 60 Hz and at 30 Hz its share of presses with a teleport
   is not higher than depth 1's at the sample taken.
3. **The press rules stay as recorded** in `docs/DECISIONS.md` ("Held keys", "Turning in place",
   "Bounded client prediction"): a press made during a held walk is accepted, and a tap sends
   one input.

A variant that fails 2 is a no-go whatever else it gains. A variant that passes 2 and 3 but
gains a watcher nothing on a local link is a no-go under this rule, and what it would buy on a
slower link is recorded beside it.

## Results

### Held 20-tile walk: what a watcher receives and draws

One player holds a direction for 20 tiles; a second browser watches. An interval is the time
between two consecutive position changes of the walker as the watcher receives them. A
stand-still interval is a stretch in which the watcher's drawn position of the walker does not
change. Both browsers and the server are on one machine, with no added delay.

| Depth | Link | Walks | Intervals | Median | p90 | Above STEP_MS | 1.5 × STEP_MS or more | Stand-still 50 ms or more, per walk | Stand-still 100 ms or more, per walk |
|---|---|---|---|---|---|---|---|---|---|
| 1 | local | 10 | 190 | 200.1 ms | 202.2 ms | 51.1 % | 0.0 % | 0.00 | 0.00 |
| 2 | local | 10 | 190 | 200.1 ms | 202.6 ms | 50.5 % | 0.0 % | 0.00 | 0.00 |
| 2, frame loop only | local | 10 | 190 | 200.0 ms | 202.0 ms | 43.2 % | 0.0 % | 0.00 | 0.00 |

Depth changes nothing here. The server ticks every 200 ms and every tick carries a step, so
the interval is the tick: the largest of the 570 was 227 ms and one exceeded 225 ms. "Above
`STEP_MS`" is therefore about half at every depth. It counts intervals a millisecond or two
longer than 200 ms and says nothing about late steps; the share at 1.5 × `STEP_MS` or more
does, and it is zero. No same-tile `Idle` row arrived between two steps of any walk, and the
watcher drew the walker moving on every frame from its second step to the key's release. When
the key comes up the watcher draws the walker back half a tile, at every depth: that is the
continued-walk render settling, not the send pipeline.

With a delay added to the walker's socket, each way:

| Depth | Added delay each way | Walks | Median | p90 | 1.5 × STEP_MS or more | Watcher: stand-still 50 ms or more, per walk | Walker speed | Walker: own stand-still 100 ms or more, per walk |
|---|---|---|---|---|---|---|---|---|
| 1 | none (route in place) | 6 | 200.1 ms | 202.4 ms | 0.0 % | 0.00 | 5.00 tiles/s | 0.00 |
| 2 | none (route in place) | 6 | 200.0 ms | 201.6 ms | 0.0 % | 0.00 | 5.00 tiles/s | 0.00 |
| 2, frame loop only | none (route in place) | 6 | 200.1 ms | 201.5 ms | 0.0 % | 0.00 | 5.00 tiles/s | 0.00 |
| 1 | 60 ms | 6 | 200.1 ms | 201.2 ms | 0.0 % | 0.00 | 5.00 tiles/s | 0.00 |
| 2 | 60 ms | 6 | 200.1 ms | 201.1 ms | 0.0 % | 0.00 | 5.00 tiles/s | 0.00 |
| 2, frame loop only | 60 ms | 6 | 200.0 ms | 201.1 ms | 0.0 % | 0.00 | 5.00 tiles/s | 0.00 |
| 1 | 85 ms | 4 | 199.9 ms | 201.4 ms | 0.0 % | 0.00 | 5.00 tiles/s | 0.00 |
| 2, frame loop only | 85 ms | 4 | 200.0 ms | 201.2 ms | 0.0 % | 0.00 | 5.00 tiles/s | 0.00 |
| 1 | 100 ms | 6 | 400.1 ms | 403.0 ms | 100.0 % | 0.00 | 2.50 tiles/s | 18.00 |
| 2 | 100 ms | 6 | 200.1 ms | 202.4 ms | 0.0 % | 0.67 | 5.00 tiles/s | 0.00 |
| 2, frame loop only | 100 ms | 6 | 200.0 ms | 201.4 ms | 0.0 % | 0.00 | 5.00 tiles/s | 0.00 |
| 1 | 150 ms | 6 | 400.0 ms | 406.1 ms | 100.0 % | 0.17 | 2.50 tiles/s | 18.00 |
| 2 | 150 ms | 6 | 200.0 ms | 203.9 ms | 0.0 % | 1.00 | 5.00 tiles/s | 0.00 |
| 2, frame loop only | 150 ms | 6 | 200.1 ms | 203.0 ms | 0.0 % | 0.00 | 5.00 tiles/s | 0.00 |
| 1 | 40 to 120 ms | 6 | 202.1 ms | 400.9 ms | 36.0 % | 3.00 | 3.73 tiles/s | 6.67 |
| 2 | 40 to 120 ms | 6 | 200.0 ms | 202.2 ms | 0.0 % | 0.33 | 4.99 tiles/s | 0.00 |
| 2, frame loop only | 40 to 120 ms | 6 | 200.1 ms | 202.5 ms | 0.0 % | 0.00 | 5.03 tiles/s | 0.00 |

One step in flight holds a step per tick up to 85 ms each way and loses it at 100 ms. By the
code, the next step is sent on the first frame after the row that drained the one before, and
has to reach the server before the next tick: a step misses its tick once twice the delay plus
the wait for that frame exceeds `STEP_MS`. Steps therefore start to miss from about 92 ms each
way at 60 Hz (83 ms at 30 Hz), and from about 100 ms every step misses. The server then writes
a same-tile `Idle` row in each gap (114 of 114 at 100 ms), the walker moves at half speed, and
its own avatar stops on every tile. The watcher is spared most of that: its render keeps the
walker moving between late steps, so it draws a smooth walk at half speed. On the uneven link a
third of the steps are late and the watcher does see it, with three stand-stills of 50 ms or
more per walk.

A second step in flight removes the late steps and restores the walking speed, on either pair
of emitters: the server's queue holds the next step while the one after travels. That is the
gain this study found, and it lies entirely past the delay limit. With `<= 1` on both emitters
the watcher's drawn walker was also slow to start: in 15 of the 18 walks at 100 ms, 150 ms and
the uneven link it first moved 167 to 317 ms after the walker's first step reached the watcher,
against 50 ms at most at depth 1 and with the frame loop only. The cause was not traced.

### Press-phase teleports

From rest, a direction key goes down for 650 ms and comes up; the press falls on every phase of
the server tick. A teleport is a frame in which the own avatar's drawn position jumps 0.9 tile
or more. `facing` starts with the character facing the pressed direction, so the press steps at
once; `turn` starts with it facing away, so the press turns first. Runs A and C rotate the
order of the cells, run B shuffles it, and run D adds 60 ms each way.

| Depth | Frame rate | Start | Presses with a teleport | Share | 95 % interval | Run |
|---|---|---|---|---|---|---|
| 1 | 60 Hz | facing | 0 of 200 | 0.0 % | 0.0 to 1.9 % | A |
| 2 | 60 Hz | facing | 13 of 200 | 6.5 % | 3.8 to 10.8 % | A |
| 2, frame loop only | 60 Hz | facing | 0 of 200 | 0.0 % | 0.0 to 1.9 % | A |
| 1 | 30 Hz | facing | 4 of 200 | 2.0 % | 0.8 to 5.0 % | A |
| 2 | 30 Hz | facing | 57 of 200 | 28.5 % | 22.7 to 35.1 % | A |
| 2, frame loop only | 30 Hz | facing | 2 of 200 | 1.0 % | 0.3 to 3.6 % | A |
| 1 | 60 Hz | facing | 0 of 150 | 0.0 % | 0.0 to 2.5 % | B |
| 2 | 60 Hz | facing | 14 of 150 | 9.3 % | 5.6 to 15.1 % | B |
| 2, frame loop only | 60 Hz | facing | 0 of 150 | 0.0 % | 0.0 to 2.5 % | B |
| 1 | 30 Hz | facing | 0 of 150 | 0.0 % | 0.0 to 2.5 % | B |
| 2 | 30 Hz | facing | 40 of 150 | 26.7 % | 20.2 to 34.3 % | B |
| 2, frame loop only | 30 Hz | facing | 1 of 150 | 0.7 % | 0.1 to 3.7 % | B |
| 1 | 60 Hz | turn | 0 of 100 | 0.0 % | 0.0 to 3.7 % | C |
| 2 | 60 Hz | turn | 8 of 100 | 8.0 % | 4.1 to 15.0 % | C |
| 2, frame loop only | 60 Hz | turn | 0 of 100 | 0.0 % | 0.0 to 3.7 % | C |
| 1 | 30 Hz | turn | 2 of 100 | 2.0 % | 0.6 to 7.0 % | C |
| 2 | 30 Hz | turn | 25 of 100 | 25.0 % | 17.5 to 34.3 % | C |
| 2, frame loop only | 30 Hz | turn | 1 of 100 | 1.0 % | 0.2 to 5.4 % | C |
| 1 | 60 Hz | facing | 0 of 100 | 0.0 % | 0.0 to 3.7 % | D |
| 2 | 60 Hz | facing | 10 of 100 | 10.0 % | 5.5 to 17.4 % | D |
| 2, frame loop only | 60 Hz | facing | 0 of 100 | 0.0 % | 0.0 to 3.7 % | D |

Depth 1 teleports in 0 of 450 presses at 60 Hz and 6 of 450 at 30 Hz (runs A to C). Depth 2
teleports in 35 of 450 and 122 of 450: it breaks the constraint at both frame rates, from
either start, with or without link delay. Depth 2 on the frame loop only teleports in 0 of 450
and 4 of 450, which the sample cannot tell from depth 1.

Every teleport fell between 167 and 249 ms after the press: on the frames that follow the first
continuation step, which goes out when the hold passes `HOLD_COMMIT_MS`. None fell later in a
press or in the steady part of any walk.

### What a second step costs the walker

**A committed hold travels a tile further.** Tiles travelled by one press, 40 presses per cell
at 60 Hz:

| Hold | Start | Depth 1 | Depth 2 | Depth 2, frame loop only |
|---|---|---|---|---|
| 120 ms | facing | 1 tile in 40 | 1 tile in 40 | 1 tile in 40 |
| 180 ms | facing | 2 tiles in 35, 1 tile in 5 | 3 tiles in 34, 2 tiles in 6 | 3 tiles in 37, 2 tiles in 3 |
| 250 ms | facing | 2 tiles in 35, 3 tiles in 5 | 3 tiles in 32, 4 tiles in 8 | 3 tiles in 31, 4 tiles in 9 |
| 120 ms | turn | 0 tiles in 40 | 0 tiles in 40 | 0 tiles in 40 |
| 180 ms | turn | 1 tile in 35, 0 tiles in 5 | 2 tiles in 32, 1 tile in 8 | 2 tiles in 29, 1 tile in 11 |
| 250 ms | turn | 1 tile in 30, 2 tiles in 10 | 2 tiles in 29, 3 tiles in 11 | 2 tiles in 32, 3 tiles in 8 |

Tiles are counted from the inputs the press sent: on this row every accepted input moves one
tile, except the turn a `turn` start begins with. A tap shorter than `HOLD_COMMIT_MS` is
untouched: one input at every depth. In every longer cell the tiles travelled shift up by one
at depth 2. The pipeline is one step deeper, the first continuation step leaves at the commit
threshold without waiting for the row that answers the press, and whatever is in the pipeline
when the key comes up is still walked. A 650 ms hold travels 4.23 tiles on average at depth 1
and 5.22 with a second step on the frame loop (runs A and B, 60 Hz). Prediction then runs two
tiles ahead of the authoritative tile where it runs one at depth 1, and after the key comes up
the server moves the character two more tiles where it moves one.

**Every walk starts fast.** The avatar slides toward the predicted tile, and at depth 2 the
second and third tiles are predicted within a frame or two of each other. The largest distance
the avatar covers in any 200 ms of a press has a median of 1.3 tiles at depth 1 and of 2.0, twice
walking speed, with a second step on the frame loop (runs A and B, 60 Hz, presses without a
teleport). It reaches 1.5 tiles in 29.4 % of presses at depth 1 and in all of them at depth 2.

**A turn pressed during a walk is refused.** East is held; north goes down as well, mid-walk:

| Depth | Presses | Presses the server refused | Tiles east after the press | Press to the first step north, median |
|---|---|---|---|---|
| 1 | 30 | 0 of 30 | 1 in 30 | 501 ms |
| 2 | 30 | 27 of 30 | 2 in 30 | 535 ms |
| 2, frame loop only | 30 | 30 of 30 | 2 in 29, 3 in 1 | 509 ms |

With two steps in flight the server's queue is full from just after each tick until the next,
and `enqueue_move` refuses a third input. A press is not held back by the continuation gate, so
the `Face` is sent and refused, and the server never queues it. The walk turns when the
held-key continuation sends a `Step` north, which turns and moves in one input: the turn in
place that "Turning in place" gives a press mid-walk does not happen, and the character walks
two more tiles east where it walks one. By the same code a jump pressed mid-walk meets the same
full queue; that was not run.

## Why

**A step already lands on every tick.** With one step in flight the next step leaves on the
first frame after the row that acknowledges the one before. At local delay that is at most a
frame after the tick, with most of a tick to spare. A second step in flight cannot add steps to
ticks that all have one.

**By the code, the divergence emitter makes every teleport.** Outside a long frame gap and
reduced motion, `RenderResolver` snaps the own avatar when the predicted tile is two or more
tiles from the slide clock's target, which happens when prediction gains two tiles between two
drawn frames. The frame-loop emitter sends after the frame's `predictor.drain`, so its step is
predicted on the next frame: it adds one tile per frame at most. The divergence emitter runs
inside a reconcile, between frames. When a row arrives in the one frame between a continuation
send and its drain, the reconcile brings in the step just sent: replayed if it is still
unanswered, taken from the row if the row drained it. `Predictor.reconcile` reports that one
tile as a divergence, the divergence emitter sends another step at once, and the next frame's
drain predicts it (a second tile): a snap.

- At depth 1 the emitter fires only when nothing is outstanding after the reconcile, so the row
  has to be the one that drained the step sent a frame earlier. Only the first continuation
  step can be drained that fast, and only when two frames span more than `STEP_MS` −
  `HOLD_COMMIT_MS` (50 ms) plus the round trip. That means a frame of more than 25 ms: not at a
  steady 60 Hz, in about 2 % of presses at 30 Hz by the code, and in 6 of 450 here.
- With `<= 1` on the divergence emitter, any row that arrives in that frame fires it, since one
  outstanding step is then the normal state. A frame is a twelfth of a tick at 60 Hz, which
  gives about 8 %. At 30 Hz it is a sixth, and the second continuation step, sent a frame
  after the first, opens the same window again: 25 to 33 %.
- With `<= 1` on the frame loop only, the divergence emitter keeps the depth 1 condition and
  the depth 1 share.

The measured shares match the ones these orderings give. The frame-loop-only variant changes
nothing but which emitter may send, and it has depth 1's share.

**The server's queue has room for one press only while one step is in flight.**
`MOVE_QUEUE_CAP` is 2. At depth 1 the queue holds one step for most of each tick and a press
takes the second place. At depth 2 the held key takes both.

## Alternatives scored

Four alternatives, scored from 0 to 10 against the rule above in a separate review of the
data. The watcher's gain and the press rules count twice, and the teleport constraint is a
gate. The scores are advisory: the verdict follows the rule alone.

| Alternative | Watcher's gain at local delay | Teleport constraint | Press rules | Gain on a slow link | Evidence and size | Total of 60 |
|---|---|---|---|---|---|---|
| Keep one step in flight | 5 | holds | 10 | 0 | 9 | 39 |
| `<= 1` on both emitters | 5 | fails | 1 | 8 | 3 | out |
| `<= 1` on the frame loop only | 5 | holds | 1 | 10 | 5 | 27 |
| Frame loop only, with a queue of 3 and a second step only on a slow link | 5 | not measured | 6 | 7 | 2 | 31 |

A 5 for the watcher's gain is parity: no alternative changes the stream at local delay. The
last row scores on what it is expected to do; none of what it adds was run.

The strongest case against one step alone is the slow link. A private server hosted for
friends, or the official one, can sit 100 ms or more away from a player, and that player then
walks at half speed. The two plain changes are not the remedy: one teleports, and the other
gives up the press rules for every player to help the distant one.

The slow link's second step is the last row without the queue change: only on a slow link, only
from the frame loop, and timed to land after the tick, so that a queue of 2 is enough. It was
not scored in that review; its measurements are in the next section.

## The slow link's second step

### The rule

`frameLoopMaySend` in `client/src/shell/movement.ts` decides, on every frame, whether the frame
loop may send the held direction's next `Step`. The commit threshold, `movementGate()` and
`reissueDir` apply as they do with one step in flight.

1. With nothing unanswered (`predictor.outstandingSteps === 0` and `owed.count === 0`) it may.
   That is one step in flight.
2. With one input unanswered it may when all three hold:
   - **The link is slow.** The smaller of the last two answered `enqueueMove` round trips is
     `STEP_MS` less 50 ms (150 ms) or more. A call's promise settles on the server's reply, so a
     sample is the link there and back. Until two calls have been answered, the rule is one step
     in flight.
   - **The step would land after the next tick.** `now - ownRowAt + roundTrip >= STEP_MS + 15`,
     where `ownRowAt` is when the last own character row reached the client. That row left the
     server at its tick and took the link down, and the step takes the link up, so the sum is how
     long after that tick the step arrives, however the delay splits between the two directions.
   - **The character is not predicted on a warp tile.**
3. With two inputs unanswered it may not.

The divergence emitter in `reconcileFromStore` keeps `=== 0` on both counts.

### Why each part

**Only the frame loop.** By the code the divergence emitter makes every teleport ("Why"): the
frame loop sends after the frame's drain and adds one predicted tile per frame at most, and a
reconcile runs between frames. A reconcile that replays a step the frame loop has just sent
reports a divergence. An emitter that answered it with another step would put two tiles between
two drawn frames. With the second step that order of events is ordinary between 75 and about
100 ms each way: a walk's first acknowledgement can land in the one frame between the second
step leaving and its prediction.

**Only on a slow link.** One step in flight starts to miss ticks once the round trip plus the
wait for a frame passes `STEP_MS`; 50 ms is a 30 Hz frame's wait with room to spare. Under the
threshold the rule is one step in flight, so a local link sends what one step sends. The smaller
of two samples keeps one late reply on a fast link from opening the second step.

**After the tick.** A second step that reaches the server before the tick leaves it holding two
inputs of the walk until that tick, and `enqueue_move` refuses a third: the press of a turn.
Aimed after the tick, the step finds the input before it drained: the server's queue holds one
input of the walk at a time and a press has room. With a round trip of `STEP_MS` + 15 ms or more
there is no wait, and the step leaves on the first frame after the row. The 15 ms is for an
estimate that is out of date: two samples taken while each direction ran 6 ms slower than it
does when the step travels put the step 12 ms early. It stays under a 60 Hz frame because a
walk's first early step waits that long after the row it needs while the avatar stands; at
100 ms each way and 30 Hz a guard of 20 ms makes that stand 100 ms.

**Not behind a step onto a warp.** The tick that drains a step onto a warp tile moves the
character to another zone. A step behind it would be predicted a tile past the door.

### Results

A held 20-tile walk, six walks per cell, the walker's socket delayed (the probe of "How to
repeat"). Speed is over the walk's third to seventeenth tile. A stand-still is counted from the
frame that first draws the own avatar on its second tile to the key's release.

| Added delay each way | Frame rate | One step: speed | One step: own stand-still 100 ms or more, per walk | With the second step: speed | With the second step: own stand-still 100 ms or more, per walk | With the second step: longest own stand-still |
|---|---|---|---|---|---|---|
| none | 60 Hz | 5.00 tiles/s | 0.00 | 5.00 tiles/s | 0.00 | none |
| none | 30 Hz | 5.00 tiles/s | 0.00 | 5.00 tiles/s | 0.00 | none |
| 75 ms | 60 Hz | 5.00 tiles/s | 1.00 | 5.00 tiles/s | 0.00 | 17 ms |
| 75 ms | 30 Hz | 5.00 tiles/s | 0.00 | 5.00 tiles/s | 0.00 | 33 ms |
| 85 ms | 60 Hz | 5.00 tiles/s | 1.67 | 5.00 tiles/s | 0.00 | 17 ms |
| 85 ms | 30 Hz | 4.94 tiles/s | 4.83 | 5.00 tiles/s | 0.00 | 33 ms |
| 92 ms | 60 Hz | 2.59 tiles/s | 15.67 | 5.00 tiles/s | 0.00 | 17 ms |
| 92 ms | 30 Hz | 2.50 tiles/s | 18.00 | 5.00 tiles/s | 0.00 | 33 ms |
| 100 ms | 60 Hz | 2.50 tiles/s | 18.00 | 5.00 tiles/s | 0.00 | 17 ms |
| 100 ms | 30 Hz | 2.50 tiles/s | 18.00 | 5.00 tiles/s | 0.00 | 33 ms |
| 150 ms | 60 Hz | 2.50 tiles/s | 18.00 | 5.00 tiles/s | 0.00 | 17 ms |
| 150 ms | 30 Hz | 2.50 tiles/s | 18.00 | 5.00 tiles/s | 0.00 | 33 ms |
| 40 to 120 ms | 60 Hz | 3.87 tiles/s | 6.17 | 4.94 tiles/s | 3.00 | 217 ms |
| 40 to 120 ms | 30 Hz | 3.53 tiles/s | 7.33 | 4.62 tiles/s | 3.17 | 233 ms |

No input of any walk was refused. On the local link the frame loop sent no early step in any
walk; at every steady delay from 75 ms each way up it sent 20 in each 20-tile walk, and on the
uneven link 6 to 18. Between the own avatar's first movement and its second tile the longest
stop on a steady delay was 67 ms or less, except in one walk at 92 ms and 30 Hz and two at
150 ms and 60 Hz, where it was 100 ms; on the uneven link it reached 200 ms. The median round
trip the client measured was 14 ms on the local link, 160 ms at 75 ms each way, 181 ms at
85 ms, 193 ms at 92 ms, 213 ms at 100 ms and 313 ms at 150 ms.

A press from rest, held 650 ms, 50 presses per cell, with the second step. "Stops" counts the
presses in which the own avatar stood still for 100 ms or more between its first movement and
the release.

| Added delay each way | Frame rate | Start | Presses with a teleport | Tiles travelled | Stops | One step: tiles travelled | One step: stops |
|---|---|---|---|---|---|---|---|
| 100 ms | 60 Hz | facing | 0 of 50 | 4 in 45, 5 in 5 | 0 of 50 | 2 in 40, 3 in 10 | 50 of 50 |
| 100 ms | 60 Hz | turn | 0 of 50 | 3 in 43, 4 in 7 | 0 of 50 | 1 in 43, 2 in 7 | 28 of 50 |
| 100 ms | 30 Hz | facing | 0 of 50 | 4 in 43, 5 in 7 | 0 of 50 | 2 in 43, 3 in 7 | 50 of 50 |
| 100 ms | 30 Hz | turn | 0 of 50 | 3 in 44, 4 in 6 | 0 of 50 | 1 in 47, 2 in 3 | 14 of 50 |
| 150 ms | 60 Hz | facing | 0 of 50 | 3 in 17, 4 in 33 | 18 of 50 | 2 in 50 | 50 of 50 |
| 150 ms | 60 Hz | turn | 0 of 50 | 2 in 20, 3 in 30 | 19 of 50 | 1 in 50 | 4 of 50 |
| 150 ms | 30 Hz | facing | 0 of 50 | 3 in 18, 4 in 32 | 16 of 50 | 2 in 50 | 50 of 50 |
| 150 ms | 30 Hz | turn | 0 of 50 | 2 in 17, 3 in 33 | 15 of 50 | 1 in 50 | 0 of 50 |

At 100 ms each way a 650 ms hold travels what it travels on a local link (4 or 5 tiles from a
`facing` start, 3 or 4 from a `turn` start) and the longest stop in the 200 presses was 67 ms.
One step in flight teleported in none of its 400 presses at these delays either. In the
comparison build one of 200 presses at 100 ms each way stopped once for 117 ms, in a cell with
six presses that had a long frame.

On a local link, with the second step in the build:

| Run | Frame rate | Start | Presses with a teleport | Early steps sent |
|---|---|---|---|---|
| A | 60 Hz | facing | 0 of 200 | 0 |
| A | 30 Hz | facing | 1 of 200 | 0 |
| B | 60 Hz | facing | 0 of 150 | 0 |
| B | 30 Hz | facing | 1 of 150 | 0 |
| C | 60 Hz | turn | 0 of 100 | 0 |
| C | 30 Hz | turn | 1 of 100 | 0 |

That is 0 of 450 presses at 60 Hz and 3 of 450 at 30 Hz, with no early step in any of the 900.
Each of the three is the one press of its run in which the divergence emitter sent a step, with
nothing unanswered: the avatar is drawn two tiles on, 300 ms after the press, and then stands
for 233 ms. That is one step in flight's own teleport ("Why"). The file at `371fa265`, with the
same seeds on the same machine, gave the same counts the same way: 0 of 450 at 60 Hz, and at
30 Hz one press in each run, on the divergence emitter's one send of that run. One step in
flight in the comparison build teleported in 0 of 450 at both rates, and in 6 of 450 at 30 Hz
in the depth study: at 30 Hz the count moves between samples, and the second step, which was
not sent, does not move it.

Tiles travelled by one press on a local link, 40 presses per cell at 60 Hz:

| Hold | Start | One step | With the second step in the build |
|---|---|---|---|
| 120 ms | facing | 1 tile in 40 | 1 tile in 40 |
| 180 ms | facing | 2 tiles in 32, 1 tile in 8 | 2 tiles in 33, 1 tile in 7 |
| 250 ms | facing | 2 tiles in 31, 3 tiles in 9 | 2 tiles in 33, 3 tiles in 7 |
| 120 ms | turn | 0 tiles in 40 | 0 tiles in 40 |
| 180 ms | turn | 1 tile in 34, 0 tiles in 6 | 1 tile in 33, 0 tiles in 7 |
| 250 ms | turn | 1 tile in 35, 2 tiles in 4, 0 tiles in 1 | 1 tile in 34, 2 tiles in 6 |

No early step was sent in any of the 240 presses.

East is held and north goes down as well, mid-walk, 30 presses per cell:

| Added delay each way | One step: presses refused | One step: tiles east after the press | With the second step: presses refused | With the second step: tiles east after the press |
|---|---|---|---|---|
| none | 0 of 30 | 1 in 29, 0 in 1 | 0 of 30 | 1 in 29, 2 in 1 |
| 85 ms | 0 of 30 | 1 in 30 | 0 of 30 | 2 in 27, 1 in 3 |
| 100 ms | 0 of 30 | 1 in 30 | 0 of 30 | 2 in 28, 1 in 2 |
| 150 ms | 0 of 30 | 1 in 28, 2 in 2 | 0 of 30 | 2 in 30 |

On a slow link the walk turns one tile later than with one step in flight: the step in flight
behind the press is walked first. With one step at 150 ms each way 16 of the 30 walks had not
taken a step north when both keys came up, 500 ms after the press; with the second step all
30 had.

### What the second step leaves

- **A pause at a walk's start, at 150 ms each way.** At a walk's start the press's own input and
  the first early step are the two inputs in flight, and the third has to wait for the first
  row, which is 300 to 500 ms after the press. In about one start in three the own avatar stops
  once, for 100 to 170 ms, between its first tiles (68 of the 200 presses above). At 100 ms each
  way the simulation tests hold that stop under 100 ms, and it was 67 ms at most in the 200
  presses above. Removing it takes a third input in flight, and the predictor's bound on
  unanswered inputs is the server's queue cap, 2. "A third input in flight" measures raising
  both.
- **A press refused in a short window at a walk's start, on any slow link.** The first early
  step leaves at the commit threshold with no row to time it by. When the next tick falls after
  both it and the press's input have arrived, the server holds two inputs of the walk until
  that tick: under 50 ms, in up to one start in four. A second direction pressed in that window
  is refused by `enqueue_move`. The refusal draws nothing, and the held key walks the new
  direction from its commit threshold. Once a row has acknowledged the walk's first step, a
  press is accepted.
- **A wild battle that starts under the second step.** The server admits that step under the
  battle start's lock allowance and drains it on the next tick, so the own avatar comes to rest
  on the tile it was walking to as the battle opens. Sending the second step through grass is
  the default: holding it back there would give up the walking speed on grass.
- **An uneven link is improved, not mended.** At 40 to 120 ms each way, drawn per message, the
  walk is faster and stops about half as often (table above), and still stops three times in 20
  tiles: one estimate cannot time a step on a link whose delay changes by 80 ms between
  messages.
- **A sample is not only the link.** A reply held up by the server, or by this page's main
  thread, reads as a slow link. Two such samples in a row open the second step on a fast link
  until one fast reply closes it: at most one extra step in flight. That step reaches the server
  before the tick, so the walk goes one tile further on release, and a press that arrives while
  the server holds both is refused. A comparison build with a guard of 8 ms sent three early
  steps in the 200 presses of one local cell, with other copies of the probe on the machine, and
  none in any other local cell.
- **The estimate outlives what it measured.** A page's first walk runs one step in flight until
  two replies have arrived. After a reconnect the samples of the connection before stay until
  two replies replace them. The first early step after a zone crossing is timed by the row of
  the zone left.
- **A hold on a slow link travels further than one step in flight takes it there**, and no
  further than a hold on a local link.
- **The warp check reads the predicted tile.** A step the frame loop sent on the frame before
  can still be queued in the predictor, not yet predicted. With two keys held, a step in the
  other direction can then leave behind a step onto a warp tile. The server applies it in the
  zone entered, in the direction the player holds.

Not measured here: a jump pressed mid-walk; a link that loses or reorders messages; the battle
refusal and a link slower in one direction against a real server (both are held by the
simulation tests only). What a watcher draws of a walker on a slow link with the second step is
in `docs/remote-timeline.md`.

### What holds it

`client/src/shell/movement.slowLink.test.ts` drives the real module against a modelled server
and link on a stubbed clock: a tile on every tick and no stop at 100 and 150 ms each way; no
teleport at 75, 85, 100 and 150 ms and on a local link; a turn pressed mid-walk accepted, with
one walk input on the server at a time, also when the estimate is 12 ms out of date; one step
in flight on a local link and at 60 ms each way; the warp and the battle. One Playwright spec,
`client/e2e/slow-link-walk.spec.ts`, walks the real client, SDK and server over a socket that
adds 150 ms each way.

## A third input in flight

Both things the second step leaves at a walk's start, the pause at 150 ms each way and the press
refused in a short window, are held in place by the same bound: two inputs in flight, because
the server's queue holds two. This section measures what a third does: `MOVE_QUEUE_CAP` 3 and
three inputs in flight, against the build as it ships, with 100 and 150 ms added each way and on
a local link, at 60 and 30 Hz. The builds are scratch worktrees of commit `5d4a109c` on
SpacetimeDB 2.16.1; none is in the repository.

### The builds

| Build | What differs from the commit |
|---|---|
| Shipped | Nothing in the logic: a send log and a refusal log on a global the probe reads. At most two inputs in flight (one `Step`, and a second on a slow link), `MOVE_QUEUE_CAP` 2. |
| Three in flight | `MOVE_QUEUE_CAP` is 3 in `game-core/src/world.rs`, which the module and the prediction wasm are both built from, and `frameLoopMaySend` sends with up to two inputs unanswered where it sends with up to one. Nothing else: the timing of an early step is the shipped rule's. |
| Three in flight, paced | The same, with one condition more: while two inputs are unanswered, the frame loop sends no sooner than one `STEP_MS` after this client's last send of any kind. |

The plain change is the one the question names. It starts every walk on a slow link at twice
walking speed and then stands ("Why the plain change pauses more"), so the paced build is
measured beside it in every run. The pacing rule is this measurement's own; no decision record
names it.

The runs are this section's own, lettered as in "How to repeat": A, B and C are presses from
rest, 450 for each link and frame rate between them; P is 200 more for each link, the unit of
the pause count in "The slow link's second step"; T is a turn pressed mid-walk; S is a second
direction pressed at a walk's start; W is a held 20-tile walk.

### The rule the verdict follows

A scratch build passes only if all four hold, each against the shipped build measured beside
it, at the same time on the same machine:

1. **The pause is gone.** At 150 ms each way, none of the 200 presses of run P (the unit of the
   68 of 200 above) has a stand-still of 100 ms or more between the own avatar's first movement
   and the release; in runs A to C the count is no higher than the shipped build's own on the
   local link at the same frame rate; and a held walk keeps five tiles a second with no more
   stand-stills than the shipped build's.
2. **The refused second direction is gone.** With north pressed 150 to 215 ms after east, and
   again with the gap swept from 100 to 600 ms, no press is refused by the server or declined
   by the client at 100 or 150 ms each way. The first run counts only if the shipped build
   shows the refusal in it: at least 5 presses of its 480.
3. **No rise in teleports.** In every link and frame-rate cell where the scratch build sent a
   third input, it has no more presses with a teleport, of 450, than the shipped build. The
   cells where it sent none are controls: both builds ran the same path there, and their
   difference is the spread of the measurement.
4. **No rise in refused turns.** In no cell does the scratch build have more turns pressed
   mid-walk refused or declined, of 30, than the shipped build.

Where two readings of a rule disagree, the stricter one decides. The rules predate any look at
runs P, S, T and W. They do not predate all of run A: its first 120 presses per cell had been
seen (the shipped build pausing in about a third of presses at 150 ms each way, the plain
change in nearly all, the paced build in none). One reading is later than part of its data:
that "five tiles a second" means a median walk of 4.95 or more, on 26 walks per cell, postdates
run W's 6 walks and predates the 20 further ones.

### Results

Every press and walk of every run was recorded and counted; none failed. A frame longer than 1.5
times its nominal period turned up in 13 of the 9,900 presses of runs A to C and P, 2 of the 540 of
run T, 2 of the 2,160 of run S, 1 of the 1,200 of the swept run and none of the 228 walks.

**The walk-start pause.** Presses in which the own avatar stood still for 100 ms or more between
its first movement and the release, of the 200 presses of run P for each link (50 for each frame
rate and start), with the longest stand-still in them:

| Added delay each way | Shipped | Three in flight | Three in flight, paced |
|---|---|---|---|
| none | 1 of 200, longest 267 ms | 0 of 200, longest 33 ms | 0 of 200, longest 67 ms |
| 100 ms | 0 of 200, longest 67 ms | 113 of 200, longest 233 ms | 0 of 200, longest 67 ms |
| 150 ms | 64 of 200, longest 167 ms | 194 of 200, longest 267 ms | 0 of 200, longest 83 ms |

The same count for each frame rate in runs A to C, of 450 presses:

| Added delay each way | Rate | Shipped | Three in flight | Three in flight, paced |
|---|---|---|---|---|
| none | 60 Hz | 0 of 450, longest 50 ms | 0 of 450, longest 50 ms | 0 of 450, longest 67 ms |
| none | 30 Hz | 3 of 450, longest 267 ms | 1 of 450, longest 233 ms | 3 of 450, longest 233 ms |
| 100 ms | 60 Hz | 0 of 450, longest 83 ms | 290 of 450, longest 233 ms | 0 of 450, longest 67 ms |
| 100 ms | 30 Hz | 0 of 450, longest 67 ms | 217 of 450, longest 233 ms | 0 of 450, longest 67 ms |
| 150 ms | 60 Hz | 153 of 450, longest 167 ms | 449 of 450, longest 267 ms | 0 of 450, longest 83 ms |
| 150 ms | 30 Hz | 143 of 450, longest 167 ms | 423 of 450, longest 233 ms | 1 of 450, longest 100 ms |

At 150 ms each way, the 1,100 presses of runs A to C and P by their longest stand-still:

| Longest stand-still in the press | Shipped | Three in flight | Three in flight, paced |
|---|---|---|---|
| none | 307 | 3 | 445 |
| 1 to 49 ms | 189 | 0 | 424 |
| 50 to 82 ms | 172 | 16 | 215 |
| 83 to 99 ms | 72 | 15 | 15 |
| 100 to 149 ms | 296 | 208 | 1 |
| 150 ms or more | 64 | 858 | 0 |

The shipped build pauses in 64 of 200 presses at 150 ms each way (68 of 200 in "The slow link's
second step") and in none at 100 ms. The plain change pauses in 194 of 200 at 150 ms and in 113
of 200 at 100 ms, where the shipped build does not pause. The paced build pauses in none of the
200, and in 1 of the 900 presses of runs A to C at 150 ms: a stand of 100 ms, three frames at
30 Hz. Its longest at 60 Hz is 83 ms.

A stand-still is measured as in the runs above, from the first frame at a position to the last
frame at it. Measured to the first frame off it, or to the release when the avatar is still
standing then, it is up to one frame longer, and the counts of runs A to C at 150 ms each way
are 192 and 205 of 450 for the shipped build (60 and 30 Hz), 449 and 447 for the plain change
and 0 and 1 for the paced build. Run P at 150 ms each way is then 89, 199 and 0 of 200.

**Teleports.** Presses with a teleport, of the 450 of runs A to C:

| Added delay each way | Rate | Shipped | Three in flight | Three in flight, paced |
|---|---|---|---|---|
| none | 60 Hz | 0 of 450 | 0 of 450 | 0 of 450 |
| none | 30 Hz | 3 of 450 | 1 of 450 | 3 of 450 |
| 100 ms | 60 Hz | 0 of 450 | 0 of 450 | 0 of 450 |
| 100 ms | 30 Hz | 0 of 450 | 0 of 450 | 0 of 450 |
| 150 ms | 60 Hz | 0 of 450 | 0 of 450 | 0 of 450 |
| 150 ms | 30 Hz | 0 of 450 | 0 of 450 | 0 of 450 |

Frame-loop sends made with two inputs unanswered, in the same presses:

| Added delay each way | Rate | Shipped | Three in flight | Three in flight, paced |
|---|---|---|---|---|
| none | 60 Hz | 0 | 0 | 0 |
| none | 30 Hz | 0 | 0 | 0 |
| 100 ms | 60 Hz | 0 | 1414 | 192 |
| 100 ms | 30 Hz | 0 | 1392 | 124 |
| 150 ms | 60 Hz | 0 | 1192 | 673 |
| 150 ms | 30 Hz | 0 | 1188 | 557 |

A scratch build sends a third input on the slow links only, and no press of runs A to C
teleported there in any build. On the local link no build sent an early step, no send was
declined by the predictor and none was refused by the server: the three builds ran one path,
each teleport is one divergence-emitter send (3, 1 and 3), and the difference between them is
the spread of the measurement. Run P adds two teleports to this: one for the shipped build on
the local link at 30 Hz, and one for the plain change at 150 ms each way and 30 Hz, each 1 of
100.

**A turn pressed mid-walk.** East is held from (12, 7); north goes down as well 700 ms plus the
swept offset later; both come up 500 ms after that. Presses the server refused or the client
declined, of 30:

| Added delay each way | Rate | Shipped | Three in flight | Three in flight, paced |
|---|---|---|---|---|
| none | 60 Hz | 0 of 30 | 0 of 30 | 0 of 30 |
| none | 30 Hz | 0 of 30 | 0 of 30 | 0 of 30 |
| 100 ms | 60 Hz | 0 of 30 | 0 of 30 | 0 of 30 |
| 100 ms | 30 Hz | 0 of 30 | 0 of 30 | 0 of 30 |
| 150 ms | 60 Hz | 0 of 30 | 0 of 30 | 0 of 30 |
| 150 ms | 30 Hz | 0 of 30 | 0 of 30 | 0 of 30 |

Tiles walked east after the press (the most common count), and the median time from the press
to the first step north:

| Added delay each way | Rate | Shipped | Three in flight | Three in flight, paced |
|---|---|---|---|---|
| none | 60 Hz | 1 tile, 496 ms | 1 tile, 492 ms | 1 tile, 507 ms |
| none | 30 Hz | 1 tile, 508 ms | 1 tile, 503 ms | 1 tile, 505 ms |
| 100 ms | 60 Hz | 2 tiles, 695 ms | 3 tiles, 894 ms | 2 tiles, 691 ms |
| 100 ms | 30 Hz | 2 tiles, 708 ms | 3 tiles, 894 ms | 2 tiles, 692 ms |
| 150 ms | 60 Hz | 2 tiles, 711 ms | 3 tiles, 894 ms | 2 tiles, 747 ms |
| 150 ms | 30 Hz | 2 tiles, 705 ms | 3 tiles, 893 ms | 2 tiles, 742 ms |

No turn was refused in any build. The plain change walks a tile further east before it turns
and takes its first step north about 190 ms later than the shipped build. The paced build turns
on the shipped build's tile, 35 to 40 ms later at 150 ms each way.

**A second direction at a walk's start.** East goes down from rest at (12, 7), facing east;
north goes down as well 150 to 215 ms later, across the commit threshold and the first early
step; both come up 300 ms after that. Presses whose input the server refused ("queue full"), of
120; no press was declined by the client or left unsent:

| Added delay each way | Rate | Shipped | Three in flight | Three in flight, paced |
|---|---|---|---|---|
| none | 60 Hz | 0 of 120 | 0 of 120 | 0 of 120 |
| none | 30 Hz | 0 of 120 | 0 of 120 | 0 of 120 |
| 100 ms | 60 Hz | 5 of 120 | 3 of 120 | 0 of 120 |
| 100 ms | 30 Hz | 7 of 120 | 1 of 120 | 0 of 120 |
| 150 ms | 60 Hz | 9 of 120 | 2 of 120 | 0 of 120 |
| 150 ms | 30 Hz | 4 of 120 | 0 of 120 | 0 of 120 |

The shipped build shows the refusal the second step leaves: 25 of 480 presses on the slow
links, all with north pressed 157 to 196 ms after east. The plain change still has it, in 6 of
480 (171 to 195 ms). The paced build has none in 480.

The same press with the gap swept from 100 to 600 ms, of 100, in case a third queued input
moves the window:

| Added delay each way | Rate | Shipped | Three in flight | Three in flight, paced |
|---|---|---|---|---|
| 100 ms | 60 Hz | 1 of 100 | 0 of 100 | 0 of 100 |
| 100 ms | 30 Hz | 0 of 100 | 0 of 100 | 0 of 100 |
| 150 ms | 60 Hz | 0 of 100 | 0 of 100 | 0 of 100 |
| 150 ms | 30 Hz | 0 of 100 | 1 of 100 | 0 of 100 |

The shipped build refused 1 of its 400 swept presses (north 172 ms after east) and the plain change
1 of 400 (201 ms after); the paced build refused none. The sweep is thin where a window is narrow:
30 of the shipped build's 400 swept presses fell in the 157 to 196 ms where it refuses in the run
above. It rules out a wide window behind a third queued input, not one as narrow as the shipped
build's.

**A held 20-tile walk.** The median walk's speed from its third tile to its seventeenth, and
stand-stills of 100 ms or more per walk after the second tile; 6 walks per cell, and 26 at 150 ms
each way:

| Added delay each way | Rate | Shipped | Three in flight | Three in flight, paced |
|---|---|---|---|---|
| none | 60 Hz | 5.00 tiles a second, 0.00 stand-stills a walk | 5.00 tiles a second, 0.00 stand-stills a walk | 5.00 tiles a second, 0.00 stand-stills a walk |
| none | 30 Hz | 5.00 tiles a second, 0.00 stand-stills a walk | 5.00 tiles a second, 0.00 stand-stills a walk | 5.06 tiles a second, 0.00 stand-stills a walk |
| 100 ms | 60 Hz | 5.00 tiles a second, 0.00 stand-stills a walk | 5.00 tiles a second, 0.83 stand-stills a walk | 5.03 tiles a second, 0.00 stand-stills a walk |
| 100 ms | 30 Hz | 5.06 tiles a second, 0.00 stand-stills a walk | 5.00 tiles a second, 0.50 stand-stills a walk | 5.00 tiles a second, 0.00 stand-stills a walk |
| 150 ms | 60 Hz | 5.00 tiles a second, 0.00 stand-stills a walk | 5.00 tiles a second, 1.00 stand-stills a walk | 4.97 tiles a second, 0.08 stand-stills a walk |
| 150 ms | 30 Hz | 5.00 tiles a second, 0.00 stand-stills a walk | 5.00 tiles a second, 0.92 stand-stills a walk | 4.94 tiles a second, 0.04 stand-stills a walk |

The shipped build walks five tiles a second on every link, to within a frame, with no
stand-still of 100 ms or more once the walk is under way. The plain change keeps the speed and
stands in half to all of its walks on a slow link, for up to 333 ms. The paced build at 150 ms
each way is slower and not clean: its median walk takes 2,817 ms over those 14 tiles at 60 Hz
and 2,833 ms at 30 Hz against 2,800 ms for the shipped build at both (means of 2,813 and
2,819 ms against 2,799 and 2,811 ms), and 3 of its 52 walks stood still once after the second
tile, for 100, 100 and 117 ms, where none of the shipped build's 52 did. With a stand measured
to the first frame off its position, one frame longer, it is 10 of the paced build's 52 walks
(4 at 60 Hz, 6 at 30 Hz) and still none of the shipped build's. Pacing the third input clears
the walk's start and puts a rarer, shorter stand into the walk.

### Why the plain change pauses more

Medians over the 200 presses of run A at 60 Hz, in milliseconds after the keydown:

| | Sends leave at | The own avatar is drawn on its 1st, 2nd, 3rd, 4th tile at |
|---|---|---|
| Shipped, 100 ms each way | 0, 160, 325, 525 | 209, 375, 544, 745 |
| Shipped, 150 ms each way | 0, 160, 426, 590 | 210, 378, 646, 813 |
| Three in flight, 100 ms each way | 0, 160, 177, 328, 529 | 210, 310, 396, 730, 928 |
| Three in flight, 150 ms each way | 0, 160, 177, 425, 589 | 210, 310, 394, 829, 990 |
| Three in flight, paced, 100 ms each way | 0, 160, 327, 525 | 210, 375, 546, 744 |
| Three in flight, paced, 150 ms each way | 0, 160, 361, 570 | 209, 379, 580, 828 |

The shipped build at 150 ms each way sends its third input when the first row arrives, 426 ms
after the key, and the avatar waits on its second tile for it. The plain change sends the third
input one frame after the second, with no row to time either by. The predictor then holds three
steps and draws the second and third tile in 100 and 84 ms, while the server takes one a tick:
the avatar is three tiles out 394 ms after the key, and its fourth tile comes 435 ms after its
third at 150 ms each way and 334 ms after at 100 ms, where the shipped build does not pause at
all. At 150 ms each way the paced build sends the third input 200 ms after the second; at 100 ms
the first row is usually back before that, and the median press sends when the shipped build's
does. The avatar's third and fourth tiles come 201 ms and 248 ms after the ones before them at
150 ms each way: the walk slows for one tile and does not stop.

### Alternatives scored

The two lines this record could carry, scored from 0 to 5 on five counts in a separate review
of the tables above, with the verdict withheld from it. The scores are advisory: the verdict
follows the rules alone.

| Line | The question's own wording | The rules as fixed | What a build is then held to | Cost if the line is wrong | Carried without hiding a number | Total of 25 |
|---|---|---|---|---|---|---|
| No-go: neither build passes | 4 | 5 | 4 | 4 | 5 | 22 |
| Go, resting on the paced build | 3 | 1 | 2 | 2 | 2 | 10 |

What decides it in that review is the held walk: 3 of the paced build's 52 walks stand still
once, against none of the shipped build's, under a clause fixed before those walks were run.
The case for the other line is the size of the trade: a stand in 3 held walks of 52 against one
in 64 walk starts of 200. Going on the paced build would also send a build to a rule no
decision record names, with nothing in its acceptance that looks at the held walk.

### Verdict

`fork-a: no-go`

Neither scratch build passes the four rules.

| Rule | Three in flight | Three in flight, paced |
|---|---|---|
| 1. The pause is gone | No. 194 of 200 presses pause at 150 ms each way (shipped: 64) and 113 of 200 at 100 ms (shipped: 0) | No. 0 of 200 presses pause at the walk's start, but 3 of 52 held walks at 150 ms each way stand still once for 100 ms or more (shipped: 0 of 52), and the median walk at 30 Hz is 4.94 tiles a second |
| 2. The refused second direction is gone | No. 6 of 480 presses refused (shipped: 25), and 1 of 400 swept (shipped: 1) | Yes. 0 of 480, and 0 of 400 swept |
| 3. No rise in teleports | Yes. 0 of 450 in every slow-link cell of runs A to C, as shipped. Run P adds 1 of 100 at 150 ms each way and 30 Hz (shipped: 0 of 100) | Yes. 0 of 450 in every slow-link cell, as shipped, and none in run P |
| 4. No rise in refused turns | Yes. 0 of 30 in every cell, as shipped | Yes. The same |

Raising `MOVE_QUEUE_CAP` to 3 and the inputs in flight to three, with nothing else, makes a
walk's start worse on both slow links: the predictor runs three tiles out at twice walking
speed and waits there. Pacing the third input removes the pause at the start and the refused
press, and fails on the held walk alone, by 3 walks in 52 and by one frame in the 2.8 s of the
median walk at 30 Hz.

The line follows the rules as they stood before the runs that decide it, on the stricter
reading where two were open. On the four measures alone (the pause at a walk's start, the
refused second direction, teleports, refused turns) the paced build passes. What fails it is
rule 1's held-walk clause, which is the bar "What a change to the send gate must hold" sets for
any change to this gate: five tiles a second at 100 and 150 ms each way, with no stand-still of
100 ms or more once the walk's first acknowledgement has arrived. The line is a default the
game's owner may overrule: the paced build trades a pause in 64 walk starts of 200 for a pause
in 3 held walks of 52, and read without the held-walk clause the same numbers give the other
answer.

Not measured for either scratch build: what a watcher draws of the walker; a link of uneven
delay; a wild battle or a warp under a third input.

### What the verdict settles

The open item this measurement was for, `R-wr261204-d-X3` (the pause between a walk's first
tiles at 150 ms each way, and the press refused in a short window at a walk's start), is closed
as wontfix by the line above. The measured reason:

- At 150 ms each way a walk's start pauses once, for 100 to 170 ms, in 64 of 200 presses. At
  100 ms each way it does not (0 of 200), and on a local link the one stand of 200 is the
  divergence emitter's. It stays one short pause on the slowest link measured.
- Of 480 second directions pressed 150 to 215 ms into a walk's start on the slow links, 25 are
  refused, all between 157 and 196 ms. A refused press draws nothing, and the held key walks
  the new direction from its commit threshold.
- A third input in flight, the one way to remove either, does not hold as measured: plain, it
  pauses in 194 of 200 walk starts; paced, it moves a pause into the walk.

Three inputs in flight is not built.

## The cadence sender: measured, in use

The client's one sender (`docs/DECISIONS.md`, "Held keys: commit threshold and warp
continuity"): a press sends its `Face`, and a held key sends one `Step` on the frame the own
predicted slide ends, with at most two `Step` calls and three inputs whose reducer promise has
not settled. It needs a server that applies a step when it accepts it, which the module does; why,
and the watcher's cost on a
jittery link, is in `docs/remote-timeline.md` ("The cadence sender: measured, in use"). The run
below is dated 2026-12-11: the probe of
"How to repeat" on the sender and the apply mode switched together (the switches are since
deleted), the walker alone, seven processes side by side,
2026-12-11, SpacetimeDB 2.16.1, with the presses and the held walk of `docs/remote-timeline.md`
("The own avatar's send pipeline").

| Run | Added delay each way | Rate | Presses | Presses with a teleport | Presses that stand still 100 ms or more | Longest stand-still | Presses refused |
|---|---|---|---|---|---|---|---|
| Press from rest, 650 ms, `facing` and `turn` | none | 60 Hz | 450 | 0 of 450 | 0 of 450 | 0 ms | — |
| Press from rest, 650 ms, `facing` and `turn` | none | 30 Hz | 450 | 0 of 450 | 0 of 450 | 0 ms | — |
| Press from rest, 650 ms, `facing` and `turn` | 100 ms | 60 Hz | 100 | 0 of 100 | 0 of 100 | 0 ms | — |
| A second direction 150 to 215 ms after the first | 100 ms | 60 Hz | 120 | 0 of 120 | 118 of 120 | 150 ms | 0 of 120 |
| Press from rest, 650 ms, `facing` and `turn` | 100 ms | 30 Hz | 100 | 0 of 100 | 0 of 100 | 0 ms | — |
| A second direction 150 to 215 ms after the first | 100 ms | 30 Hz | 120 | 0 of 120 | 109 of 120 | 167 ms | 0 of 120 |
| Press from rest, 650 ms, `facing` and `turn` | 150 ms | 60 Hz | 100 | 0 of 100 | 0 of 100 | 0 ms | — |
| A second direction 150 to 215 ms after the first | 150 ms | 60 Hz | 120 | 0 of 120 | 114 of 120 | 150 ms | 0 of 120 |
| Press from rest, 650 ms, `facing` and `turn` | 150 ms | 30 Hz | 100 | 0 of 100 | 0 of 100 | 0 ms | — |
| A second direction 150 to 215 ms after the first | 150 ms | 30 Hz | 120 | 0 of 120 | 113 of 120 | 167 ms | 0 of 120 |

A held walk of 16 tiles:

| Added delay each way | Rate | Held walks | Speed, tiles 3 to 14: mean | Slowest walk | Own stand-stills of 100 ms or more, per walk | Longest own stand-still | Walks with a teleport | Walks with a refusal |
|---|---|---|---|---|---|---|---|---|
| none | 60 Hz | 6 | 5.00 tiles/s | 5.00 tiles/s | 0.00 | 0 ms | 0 | 0 |
| none | 30 Hz | 6 | 5.00 tiles/s | 5.00 tiles/s | 0.00 | 0 ms | 0 | 0 |
| 75 ms | 60 Hz | 6 | 5.00 tiles/s | 5.00 tiles/s | 0.00 | 0 ms | 0 | 0 |
| 75 ms | 30 Hz | 6 | 5.00 tiles/s | 5.00 tiles/s | 0.00 | 0 ms | 0 | 0 |
| 85 ms | 60 Hz | 6 | 5.00 tiles/s | 5.00 tiles/s | 0.00 | 0 ms | 0 | 0 |
| 85 ms | 30 Hz | 6 | 5.00 tiles/s | 5.00 tiles/s | 0.00 | 0 ms | 0 | 0 |
| 92 ms | 60 Hz | 6 | 5.00 tiles/s | 5.00 tiles/s | 0.00 | 0 ms | 0 | 0 |
| 92 ms | 30 Hz | 6 | 5.00 tiles/s | 5.00 tiles/s | 0.00 | 0 ms | 0 | 0 |
| 100 ms | 60 Hz | 6 | 5.00 tiles/s | 5.00 tiles/s | 0.00 | 0 ms | 0 | 0 |
| 100 ms | 30 Hz | 6 | 5.00 tiles/s | 5.00 tiles/s | 0.00 | 0 ms | 0 | 0 |
| 150 ms | 60 Hz | 6 | 5.00 tiles/s | 5.00 tiles/s | 0.00 | 0 ms | 0 | 0 |
| 150 ms | 30 Hz | 6 | 5.00 tiles/s | 5.00 tiles/s | 0.00 | 0 ms | 0 | 0 |

Against the bounds of "What a change to the send gate must hold" and the figures of the sender
that ships:

- **Teleports.** 0 of 450 presses at 60 Hz and 0 of 450 at 30 Hz on a local link (0 and 3
  there), 0 of 400 at 100 and 150 ms each way.
- **A second direction at a walk's start** is refused in 0 of 480 presses (25 of 480 there):
  an applied input waits in no queue. The turn it makes takes its
  own 150 ms on the tile (`TURN_MS`), so 454 of the 480 presses stand 100 ms or more once, the
  longest 167 ms.
- **A walk's start at 150 ms each way** pauses in 0 of 200 presses (64 of 200 there).
- **Speed.** 5.00 tiles a second from 75 to 150 ms each way, as there.
- **A press from rest** is drawn in a median of 25 to 27 ms at 60 Hz and 48 to 49 ms at 30 Hz
  when the character faces it (350 presses a rate on a local link, 50 a cell at 100 and 150 ms).
  A press of another direction turns first: its step is drawn a median of 174 to 175 ms after
  the keydown at 60 Hz and 197 to 200 ms at 30 Hz (100 presses a rate on a local link, 50 a
  cell at 100 and 150 ms), the turn's 150 ms and the frames either side of it.

Not run on this sender: the 40 to 120 ms link of the bounds above, the depth study's hold
table, and a press during a held walk (30 presses a delay there). The walk with a turn of
`docs/remote-timeline.md` presses a second direction mid-walk in each of its 1,900 walks on this
sender, the 40 to 120 ms and 20 to 140 ms links among them; none was refused. The probe ran
on the sender before three rules of it were written (`docs/remote-timeline.md`, "Not run on the
pair") and was not run again.

## How to repeat

Everything below ran from a scratch worktree of the commit under test. The probe and the gate
change are not in the repository: this section is what there is to rebuild them from. The
client was the vite dev build (it carries the DEV `window.__game()` hook), with the prediction
wasm from `just wasm`, in Playwright's headless Chromium at its default launch flags, on Linux
under WSL2 with 32 logical CPUs.

| Run | What | Cells | Per cell |
|---|---|---|---|
| Walk, direct socket | held 20-tile walk, watched | 3 variants | 10 walks |
| Walk, delay route | the same, the walker's socket delayed | 3 variants × no delay, 60, 100, 150 and 40 to 120 ms; 2 variants at 85 ms | 6 walks (4 at 85 ms) |
| A | press from rest, `facing` start | 3 variants × 60 and 30 Hz | 200 presses |
| B | as A, cell order shuffled | 3 variants × 60 and 30 Hz | 150 presses |
| C | press from rest, `turn` start | 3 variants × 60 and 30 Hz | 100 presses |
| D | as A, 60 ms each way | 3 variants at 60 Hz | 100 presses |
| Hold | presses of 120, 180 and 250 ms | 3 variants × 3 holds × 2 starts at 60 Hz | 40 presses |
| Second direction | north pressed during a held walk east | 3 variants | 30 presses |

No walk or press failed or was left out. Two copies of the probe, each with its own database
and dev server, shared the machine for every run except most of run B. A frame longer than 1.5
times its nominal period turned up in 47 of run A's 1200 presses, 4 of run C's 600 and 50 of
run D's 300, and in none of run B's 900. One press of run A had a frame of 100 ms, too long to
judge for a jump; it showed none.

The runs of "The slow link's second step" use the same probe with the walker alone (no second
browser watches), each for one step in flight and for the second step:

| Run | What | Cells | Per cell |
|---|---|---|---|
| Walk | held 20-tile walk, the walker's socket delayed | no delay, 75, 85, 92, 100, 150 and 40 to 120 ms × 60 and 30 Hz | 6 walks |
| Press, slow link | press from rest, 650 ms | 100 and 150 ms × 60 and 30 Hz × `facing` and `turn` | 50 presses |
| A, B, C | as above, on a direct socket | 60 and 30 Hz | 200, 150 and 100 presses |
| Hold | presses of 120, 180 and 250 ms, direct socket | 3 holds × 2 starts at 60 Hz | 40 presses |
| Second direction | north pressed during a held walk east | no delay, 85, 100 and 150 ms | 30 presses |

No walk or press failed or was left out. Up to six copies of the probe shared the machine
(three for runs A to C of the build as it ships). The frame loop's early sends were counted in
the page, and the client's own round-trip samples were read with them.

The runs of "A third input in flight" use the same probe with the walker alone and the three
builds side by side: one copy of the probe for each build and link, each with its own database
and dev server, nine copies on the machine at once.

| Run | What | Cells | Per cell |
|---|---|---|---|
| A, B, C | press from rest, 650 ms: `facing`, `facing` with the cell order shuffled, `turn` | no delay, 100 and 150 ms × 60 and 30 Hz | 200, 150 and 100 presses |
| P | press from rest, 650 ms | the same × `facing` and `turn` | 50 presses |
| T | north pressed during a held walk east | no delay, 100 and 150 ms × 60 and 30 Hz | 30 presses |
| S | north pressed 150 to 215 ms after east, from rest | the same | 120 presses |
| S, swept | the same, the gap drawn from 100 to 600 ms | 100 and 150 ms × 60 and 30 Hz | 100 presses |
| W | held 20-tile walk | no delay, 100 and 150 ms × 60 and 30 Hz | 6 walks, and 20 more at 150 ms |

The viewport is 480 × 270 in these runs. Nine copies at Playwright's default viewport overload
the 32 CPUs, with a frame longer than 1.5 times its nominal period in about a third of the
60 Hz presses; at 480 × 270 the long frames are the counts under "A third input in flight". A
run with no delay goes through the route with no delay.

### Server and database

```sh
spacetime start --data-dir "$SCRATCH/data" --listen-addr 127.0.0.1:3741   # its own port and data
cd "$SCRATCH/worktree/client" && npm ci && (cd .. && just wasm)
STDB_SERVER=http://127.0.0.1:3741 VITE_STDB_URI=ws://127.0.0.1:3741 \
  VITE_STDB_DB=send-depth-study MR_E2E_PORT=5471 \
  npx playwright test e2e/<probe>.spec.ts --project=default --trace off
```

The e2e global setup publishes the module to `VITE_STDB_DB` with `--delete-data`, so every run
starts on an empty database of its own. `--trace off` keeps Playwright's tracing out of the
timing.

### The gate change

For the depth study both emitters read their slack from a global the probe sets, so one page
serves every variant and a variant is switched between two presses. Slack 0 is one step in
flight: both counts are non-negative integers.

```ts
// beside `export const owed = new OwedInputs();`
const sendSlack = (which: 'frame' | 'div'): number =>
  (globalThis as { __sendSlack?: { frame: number; div: number } }).__sendSlack?.[which] ?? 0;

// reconcileFromStore, the divergence emitter
if (diverged && predictor.outstandingSteps <= sendSlack('div') && owed.count <= sendSlack('div') && movementGate()) {

// frameLoopMaySend, in place of its body
return predictor.outstandingSteps <= sendSlack('frame') && owed.count <= sendSlack('frame');
```

Depth 1 is `{ frame: 0, div: 0 }`, depth 2 is `{ frame: 1, div: 1 }`, and depth 2 on the frame
loop only is `{ frame: 1, div: 0 }`. The probe sets the variant and the frame rate with
`page.evaluate` before each walk or press:

```ts
await page.evaluate(() => {
  window.__sendSlack = { frame: 1, div: 0 };
  window.__halfRate = true; // 30 Hz, see below
});
```

For the slow link's second step the comparison needs one switch: with it off,
`frameLoopMaySend` returns `false` after its first line, which is one step in flight. The build
as it ships needs no change to be measured; a counter beside each emitter's `sendIntent` call
and a copy of each round-trip sample, both on a global the probe reads, are what the early-send
and round-trip columns come from.

### The third-input builds

```rust
// game-core/src/world.rs, both scratch builds
pub const MOVE_QUEUE_CAP: usize = 3;
```

```ts
// client/src/shell/movement.ts, frameLoopMaySend, both scratch builds: the shipped bound is 1
if (unanswered > 2 || owed.count > 2) return false;

// the paced build only, on the next line
if ((unanswered === 2 || owed.count === 2) && now - lastSendAt < STEP_MS) return false;
```

`lastSendAt` is `performance.now()` at this client's last send from any emitter, set in
`sendIntent` beside `owed.sent(seq)`. The module is rebuilt and `just wasm` is run after the
constant changes: the predictor reads its queue cap from the prediction wasm. The paced
condition sits behind a global the probe sets, so the two scratch builds are one worktree, one
module and one wasm.

All three builds log their sends. `sendIntent` appends one entry for each call: the time, the
emitter (a press, the frame loop or the divergence emitter), the predictor's outstanding steps
and the owed count before the send, whether the predictor declined it, and its sequence
number. The `enqueueMove` rejection handler appends the sequence number of every input the
server refuses. A press counts as refused when the first press entry at or after its keydown
has its sequence number in the refusal log, and as declined when that entry is marked so. A
third input is a frame-loop entry with two inputs unanswered.

### The probe

A Playwright spec in the scratch worktree's `client/e2e/`. It launches its own Chromium, opens
one browser context per player and reads only `window.__game()`. An init script, installed
before any client code, adds three things to each page:

- **A frame-rate switch.** Every `requestAnimationFrame` callback is queued and run from one
  native callback per display frame, in registration order. With the switch on, the queue runs
  on every second display frame, so the game's frame loop and the recorder both run at 30 Hz.
  Measured frame intervals: 16.7 ms median and 16.8 ms at the 95th percentile with it off,
  33.3 ms and 33.4 ms with it on.

  ```ts
  const native = window.requestAnimationFrame.bind(window);
  let queue = new Map<number, FrameRequestCallback>();
  let nextId = 1, vsync = 0, pumping = false;
  const pump = (t: number): void => {
    vsync += 1;
    if (!window.__halfRate || vsync % 2 === 0) {
      const run = queue;
      queue = new Map();
      for (const cb of run.values()) {
        try { cb(t); } catch (e) { queueMicrotask(() => { throw e; }); }
      }
    }
    if (queue.size > 0) native(pump);
    else pumping = false;
  };
  window.requestAnimationFrame = (cb) => {
    const id = nextId++;
    queue.set(id, cb);
    if (!pumping) { pumping = true; native(pump); }
    return id;
  };
  window.cancelAnimationFrame = (id) => { queue.delete(id); };
  ```

- **Key stamps.** A capture-phase `keydown`/`keyup` listener on `window` records
  `performance.now()`, so a press is timed on the page's clock.
- **Socket stamps** (watcher only). `window.WebSocket` is subclassed to record
  `performance.now()` for every incoming message, in a listener added in the constructor, before
  the SDK's own.

A recorder, started before each walk or press, pushes one row per animation frame: the frame
time, the own avatar's drawn position (`rendered[]`), the predicted tile, the authoritative tile,
`moveSendCount`, `moveRejectCount`, the acknowledged sequence number and the published queue
length; on the watcher also the walker's tile, action and drawn position. Its callback is
registered after the game's frame callback and both re-arm themselves, so each row reads the
frame the game has just drawn. Offsets, shuffles and delays come from a seeded generator
(mulberry32, seed 20261114; 7741 for run B).

Both players walk with the DEV `step()` hook from the spawn down column 1 of zone 0, through the
warp at (1, 5), to row 7 of zone 1. That row is open floor, path and sand from x = 1 to x = 29,
with no grass and no warp: the only straight 20-tile run without wild encounters.

**Held walk.** The watcher stands at (2, 5). The walker waits at rest until the watcher has
drawn it on its tile for four steps plus a random part of a step, then a direction key goes
down. The key comes up when the walker's predicted tile is 20 tiles from the start, and the
recorders stop eight steps after the walker is at rest. Walks alternate east and west, so every
walk but the first of a run starts with a turn. The three variants are interleaved, and the
variant that walks first rotates.

- A **position-change interval** is the time between the socket messages that carried two
  consecutive tiles of the walker to the watcher. A change is matched to the one message stamped
  between the frame before the one that first shows the tile (less 20 ms) and one frame after
  it; a change with no such message is left out with both of its intervals. Every change in
  these runs was matched.
- A **stand-still interval** is a run of frames, between the first frame that shows the walker's
  second tile and the key's release, in which the watcher's drawn position of the walker does
  not change.

**Link delay.** The walker's socket goes through `page.routeWebSocket`, with one delay line per
direction: each message leaves after the profile's delay and never before the message ahead of
it. The watcher's socket is direct. "40 to 120 ms each way" draws the delay of every message
uniformly from that range. The walks with no added delay ran on a direct socket; a control run
with the route in place and no delay gave the same numbers.

```ts
function makeLane(delayMs: () => number): (send: () => void) => void {
  const q: { due: number; send: () => void }[] = [];
  let timer: ReturnType<typeof setTimeout> | null = null;
  const pump = (): void => {
    timer = null;
    while (q.length > 0 && q[0].due <= performance.now() + 0.25) q.shift().send();
    if (q.length > 0) timer = setTimeout(pump, Math.max(0, q[0].due - performance.now()));
  };
  return (send) => {
    const ms = delayMs();
    if (ms <= 0 && q.length === 0) return send();
    const due = Math.max(performance.now() + ms, q.length > 0 ? q[q.length - 1].due : 0);
    q.push({ due, send });
    if (timer === null) timer = setTimeout(pump, Math.max(0, due - performance.now()));
  };
}
await page.routeWebSocket(/.*/, (ws) => {
  const server = ws.connectToServer();
  const up = makeLane(delayMs);
  const down = makeLane(delayMs);
  ws.onMessage((m) => up(() => server.send(m)));
  server.onMessage((m) => down(() => ws.send(m)));
});
```

**Press from rest.** One player on row 7. Before each press the probe sets the variant and the
frame rate, taps the character to the facing the cell needs (the walk direction for a `facing`
start, the opposite for a `turn` start), waits for rest (nothing queued, predicted and
authoritative tiles equal, drawn on the tile, action `Idle`), waits 350 ms plus an offset, starts
the recorder and waits 90 ms. Then the key goes down for the cell's hold time (650 ms in the
teleport cells) and comes up, and the recorder stops 120 ms after the character is at rest. The
character walks east while x ≤ 15 and west otherwise. A step sent on the frame of the release
is neither predicted nor acknowledged yet and reads as rest, so the end tile can be read one
step early: tiles are counted from the inputs sent, and run B and the second-direction run
wait 250 ms after the release before they test for rest.

- The **offset** sweeps one tick: `((k × 0.618 + c / cells) mod 1) × STEP_MS` for round `k` and
  the cell's place `c` in the round, plus up to 4 ms of seeded noise. The press therefore falls
  on every phase of the server tick: sorted into eight 25 ms bins, the last open-ended, the
  delay from the press to its first acknowledgement fills all eight in 17 of the 18 cells of
  runs A to C and seven in the other.
- One round presses every cell once, so a run has as many rounds as presses per cell. The
  95 % interval is the Wilson score interval.
- The cell order rotates by one each round (runs A, C and D and the hold run) or is a fresh
  seeded shuffle each round (run B).
- A **teleport** is one frame shorter than half a step in which the own avatar's drawn position
  moves 0.9 tile or more. A slide would need the drawn position more than five tiles behind its
  target to cover that in a 33 ms frame, and prediction never runs that far ahead; a snap moves
  the avatar at least one tile.

**A second direction mid-walk.** From (12, 7), east goes down; 700 ms plus the swept offset
later north goes down as well; 500 ms later both come up.

**A second direction at a walk's start.** From rest at (12, 7), facing east, east goes down;
north goes down as well after a gap drawn uniformly from 150 to 215 ms (100 to 600 ms in the
swept run); 300 ms later both come up. The gap is the wait between the two key calls, and the
keydown stamps give what the page saw: 153 to 245 ms in run S.

## What a change to the send gate must hold

For the ack-paced sender, whose emitters are deleted, a change to either emitter's condition,
to the two constants or to the timing of the second step had to keep, with the probe above, on a direct socket and at 100 ms, 150 ms and 40 to
120 ms each way:

- **The teleport bound.** No more presses with a teleport than one step in flight, from `facing`
  and `turn` starts: 0 of 450 at 60 Hz and 6 of 450 at 30 Hz in the depth study; 0 of 450 and
  3 of 450 with the second step in the file, and the same two counts from the file without it
  on the same seeds. The divergence emitter keeps `=== 0`.
- **A press during a held walk is accepted** (0 of 30 refused at every delay): the second step
  reaches the server after the tick, so `MOVE_QUEUE_CAP` 2 has room for the press.
- **At local delay a hold travels what one step in flight gives it** (the hold table of "The
  slow link's second step"), so the second step is in flight only while the round trip needs it.
- **Five tiles a second at 100 and 150 ms each way**, with no stand-still of the own avatar of
  100 ms or more once the walk's first acknowledgement has arrived.

The simulation tests hold the same four on a modelled link ("What holds it").

The pause between a walk's first tiles at 150 ms each way and the press refused at a walk's
start ("What the second step leaves") stay: both need a third input in flight, and neither
build measured with one holds ("A third input in flight"). In the depth study depth 1 itself
teleported in 6 of 450 presses at 30 Hz, through the divergence emitter firing on a reconcile
that moved prediction forward.

## Verdict

**One step in flight, and a second from the frame loop on a slow link.** This was the verdict
for the ack-paced sender, which `docs/DECISIONS.md` ("Held keys") recorded then; that entry now
records the cadence sender.

- Plain depth 2 is a no-go. No watcher gains on a local server: no late step and no stand-still
  interval in the 10 walks at each depth.
- `<= 1` on both emitters fails the teleport constraint: 35 of 450 presses at 60 Hz and
  122 of 450 at 30 Hz, against 0 of 450 and 6 of 450.
- `<= 1` on the frame loop only holds the teleport constraint and fails the press rules (30 of
  30 turns pressed mid-walk refused); it also adds a tile to every committed hold.
- The slow link's second step holds the teleport constraint and the press rules where it was
  measured, and restores five tiles a second to the walker from 75 to 150 ms each way. On an
  uneven link it helps and does not mend. What a watcher draws of it is in
  `docs/remote-timeline.md`.

Two choices in it are defaults the game's owner may overrule: the second step is sent through
grass, at the cost of one tile taken back when a wild battle starts under it; and a walk's start
at 150 ms each way keeps its pause, since removing it means a third input in flight, and the
two builds measured with one do not hold ("A third input in flight").
