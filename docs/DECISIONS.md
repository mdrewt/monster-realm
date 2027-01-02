# Decisions

The design choices that constrain code in this repository today, and why. Each entry
says what was decided, why a reader could not easily re-derive it, and what it rules
out. `ARCHITECTURE.md` describes how the pieces fit; this file records the choices
behind them. When a decision changes, edit its entry in place — this is current
state, not a log.

## One repository, one cargo workspace

**Decision.** The four product crates (`game-core`, `client-wasm`, `server-module`, `sim-harness`)
are members of one cargo workspace in this repository, beside the TypeScript client in `client/`.
The server module and the prediction wasm consume `game-core` by path.

**Why.** The rule crate's whole value is that the client and the server compile the same code at the
same revision. Split across repositories it becomes a versioned dependency, and a version skew between
the two consumers is a desync. One repository also means one CI pipeline and no publish step for the
rule core.

**Rules out.** Extracting `game-core` (or an "engine") into its own repository or published crate;
letting the client and the server pin different revisions of it.

The crates and their dependencies: `ARCHITECTURE.md` "Workspace".

## One game, three ways to play: no code may assume we run the server

**Decision.** The same server module, rules crate and client are played three ways: a single-player
world on a server the game starts on the player's machine, a private server a player hosts for
friends, and the one official server. A way to play is a deployment — where the server runs and who
may connect — never a build of the rules. A deployment's module is built to trust the accounts that
deployment takes; the rules, the schema and the client bindings are the same in every build. A
character belongs to one world; nothing moves between worlds. Private worlds run the official rules
until modding ships after early access, and the code is written so that modding can be added: content
stays data behind one loader per registry, rules never name a specific content id, and each kind of
extension has one seam.

**Why.** Most players are expected to play alone or with a few friends, and early access is that
build; the official server follows. Three rule sets or three clients would triple every change and
let the ways to play drift apart. Isolation between worlds is what keeps the official server's economy
and ladder meaningful when anyone can run their own world. The design intent is `game-design.md` §14
in the harness's spec corpus.

**Rules out.** A server address, database name or operator-run service assumed in shared client or
module code (the connection target is configuration); an upgrade or migration step a person runs by
hand; telemetry that leaves a player's machine without their consent; client game code that exists
only in one shell (browser, desktop); a feature that cannot work with one player and nobody else
online; progress or collection content that requires another player (group content such as raids
stays attemptable alone); importing a character, monster, item or rating into the official server;
a rule or view that branches on a content id.

## SpacetimeDB is the server platform

**Decision.** The authoritative server is a SpacetimeDB module (`server-module`): tables, reducers,
scheduled reducers and generated TypeScript bindings. All rules stay in `game-core`; the module is a
thin shell around it.

**Why.** It is the one candidate that runs the same compiled Rust `game-core` authoritatively that the
client predicts with, and it supplies subscriptions, persistence and schema migration that would
otherwise be bespoke netcode. A custom Rust server (Axum/Tokio with Postgres and a sync layer)
re-implements all of that. Colyseus shares TypeScript, not the Rust core, and Nakama's Go/Lua server
cannot share it at all. Keeping the rules in portable `game-core` bounds the lock-in: a port re-wraps
the same core.

**Rules out.** Game rules in SpacetimeDB-specific code; a second game-state server beside the module;
adopting a game-server framework that cannot execute `game-core`.

The module's layout: `ARCHITECTURE.md` "server-module: the authority".

## PixiJS and TypeScript render the client

**Decision.** The client renders with PixiJS 8 in TypeScript. The renderer is a pure view of
authoritative and predicted state and owns none of it. One client constant, `TILE_PX`, ties visual
resolution to the grid; `game-core` works in integer tiles.

**Why.** For a 2D pixel-art game PixiJS gives a small bundle, mature web tooling and sprite and
tilemap performance. A Rust/bevy wasm client would remove the TypeScript boundary, but at roughly an
order of magnitude more bundle weight and with weaker web tooling, and that boundary is already thin
(generated bindings and the wasm exports) and checked for drift. Phaser's batteries (scenes,
physics, input) duplicate what `game-core` and the client shell provide. A custom WebGL or WebGPU
renderer is unjustified for 2D. A native or desktop client goal is the condition that would reopen this.

**Rules out.** Game state or rules in the render layer; a 3D-environment renderer; coupling rules or
netcode to pixels-per-tile.

How the client draws: `ARCHITECTURE.md` "Rendering".

## Rules are written once, in game-core

**Decision.** Every game rule lives in the `game-core` crate exactly once. The server module calls it
for truth; the browser runs the same compiled code through the thin `wasm-bindgen` shell in
`client-wasm` for prediction. A constant or a derived query the client needs is a wasm export, not a
TypeScript literal.

**Why.** A rule implemented twice drifts, and a drifted movement or battle rule is a desync: the
client predicts one outcome, the server commits another, and the player sees rubber-banding. A
hand-copied constant drifts the same way, only more quietly.

**Rules out.** Re-implementing a rule in TypeScript or in a reducer; copying a game-core constant into
client code; server-only code in the browser bundle, which is why `client-wasm` builds `game-core`
without its `spacetimedb` feature.

The exports the client reads: `ARCHITECTURE.md` "client-wasm: the prediction boundary".

## Determinism: integer math, injected time and randomness

**Decision.** `game-core` is pure and deterministic. A rule takes time as `Millis` and randomness as a
seed, both handed in by its caller, and computes in integers with overflow checks on in release
builds. Clippy bans wall-clock reads and unseeded or OS randomness workspace-wide, and a clippy
warning fails the lint.

**Why.** The same inputs must produce byte-identical output natively on the server and in wasm on the
client, and a replayed seed must reproduce a battle turn. A clock read or an ambient RNG inside a rule
makes that impossible, and an overflow that wraps silently in release (but panics in tests) hides
exactly the bugs tests exist to catch.

**Rules out.** Floats in rules, clock reads in rules, unseeded RNG anywhere in Rust. In TypeScript the
ban is not mechanical: client code may read `performance.now()` for rendering and pacing, and
`Date.now()` against a server-epoch column for display or an advisory gate whose readiness only a
wasm export over the game-core predicate decides (`care_remaining_ms` on the Monsters sheet); the
server re-decides on its own clock.

Where time and seeds enter: `ARCHITECTURE.md` "game-core: the rule layer".

## Integer damage formula with a seeded variance roll

**Decision.** Damage is one integer-only formula with `u64` intermediates: a base from level, power,
attack and defense, then the same-type bonus, type effectiveness, a variance roll in `85..=100` and
weather, each an integer ratio, and a floor of 1 for any hit the target is not immune to. The
variance roll is drawn from the battle's seed, which the server takes from `ctx.random()`.

**Why.** Balance tuning happens in content (species stats, skill power, the type chart), so the
formula itself has to be stable and bit-reproducible. Integers make it identical on every target; the
floor of 1 keeps a hit from ever doing nothing.

**Rules out.** Float math in combat; per-platform rounding; reading ambient randomness inside the
resolver, which draws only from the seed it is handed.

The formula term by term: `ARCHITECTURE.md` "game-core: the rule layer".

## Content is data compiled into game-core

**Decision.** Game content (species, skills, items, zones, maps, encounters, NPCs, dialogue, quests,
shops, abilities, heal locations, evolution paths, the type chart) is RON under `game-core/content/`,
one directory per registry, embedded into `game-core` at build time and validated there. The server
seeds its content tables from it only when its stored content version differs from
`CONTENT_VERSION`, so every content edit bumps that number; an eval enforces it.
`CONTENT_VERSION` is defined once, in `game-core`: the server module stores it in the public
`config` row when it seeds, and the client carries the same constant through `client-wasm` and
leaves a server that stores another number (the protocol-check entry below).
Content is locale-agnostic: no content table has a locale column, and the client localizes.

**Why.** Content has to reach the client (prediction, maps) and the server (truth) from one source
with no runtime loading. Directory-per-registry files let content be added without editing shared
files. Without the version pin, edited content would silently never reach a live database. The
number lives in `game-core` because both sides have to hold the same one: a client predicts
movement with the zone maps compiled into its own wasm, so a client whose content is not the
server's mispredicts silently, and only a number both builds carry can tell it so. Localized
strings in content would turn every translation fix into a `CONTENT_VERSION` bump and a server
reseed, for text only the client renders.

**Rules out.** Hard-coding content in Rust or TypeScript; loading content at runtime; editing
`game-core/content/` without bumping `CONTENT_VERSION`; a second definition of that number, in the
server module or in TypeScript; a separate counter for the content that rules read, kept by hand
(it drifts); a locale column on content rows; localized strings in RON content.

The embed, validate, seed and version steps: `ARCHITECTURE.md` "Content pipeline".

## Tactical content is part of the row it describes

**Decision.** A value the tactical engine reads about a skill, a species, a battle item or a zone's
wild encounters is a field of that row, and RON must spell it for every skill, species and encounter
table. Battle maps and the tactical tuning stay registries of their own. No content table has a
column for a tactical field. One `game-core` gate checks tactical content: CI runs it as ordinary
tests and the content sync runs it before any write. The target is reached: a skill's tier and
geometry and a species' battler levers and kit are in the `tactics` field of their rows, a battle
item's reach is in its `battle_use`, and a zone's pack weights and battle-map pool are in its
encounter table. No registry of tactical fields is keyed by another row's id.

**Why.** A skill's power and its reach are one balance decision, and the engine reads them together.
Kept as two entries that must agree by id, they let an author change one and forget the other, and
what notices is a join that names an id and no file. One row cannot disagree with itself, and a lever
left out is a parse error at that row. Nothing a player sees depends on keeping the halves apart: the
tactical data reaches the client inside the wasm module either way, and neither layout puts it in a
table.

**Rules out.** A registry of tactical fields keyed by the id of the row they describe; a tactical
field RON may omit for a skill, a species or an encounter table; a second copy of the lints in the
server; a column on a content table for a field only the engine reads; a made-up tactical value in a
content struct built from a table row (a rule takes the values it reads). Also ruled out: treating
an encounter table as a zone's other half (it is a row of its own, and a zone has one or none); an
`EncounterTable` built from an `encounter` table row, or a rule-layer type that only holds a table's
rates and entries together; an `Option` where a rule takes a zone's rates and entries (a zone with
no table gives two empty lists); a test fixture that gives an encounter table rates or entries its
caller did not name, that production code calls, or that a release build contains.

## Server authority: thin reducers in domain modules

**Decision.** The server module is split into domain modules, each owning its reducers and
the tables it writes. A reducer validates the caller (`ctx.sender()`) and the request, calls
`game-core`, and writes tables. A check that more than one module needs lives once, in one shared
helper, never copied per module. A module writes only its own tables; a write into another module's
table goes through a helper the owning module provides.

**Why.** Reducers are the only writers and the only trust boundary. Keeping them thin keeps every
rule testable without a database, and keeping each guard in one place stops PvE and PvP paths from
growing slightly different versions of the same check.

**Rules out.** Game rules inside reducers; a second copy of a guard; a module writing another
module's table directly.

The modules, the shared guards and the cross-module helpers: `ARCHITECTURE.md` "server-module:
the authority".

## Reject, don't clamp

**Decision.** Invalid input is refused with `Err`, never silently corrected: a request over a
cap, out of order, too large or not allowed in the current state fails as a whole, and nothing
in it is truncated, snapped into range or partly applied. A rejected reducer rolls back its whole
transaction.

**Why.** A clamped request succeeds with a result the caller did not ask for, and a client
predicting the unclamped version desyncs without any error to react to. An `Err` is visible,
logged, and leaves state untouched.

**Rules out.** Truncating lists, snapping values into range, or destroying overflow at a cap.

Where the server refuses, with examples: `ARCHITECTURE.md` "server-module: the authority".

## Table privacy: private tables plus owner-scoped views

**Decision.** Any table holding per-player state another player must not see is
private (no `public` in its `#[spacetimedb::table]`). Each owner reads their own rows
through a `#[spacetimedb::view]` whose body filters on `ctx.sender()`
(`server-module/src/schema.rs`): `my_monster_pub`, `my_inventory`, `my_player_quest`, `my_wallet`,
`my_conversation`, `my_account`, `my_pending_evolution_notices`, `my_battle` (either
participant), `my_trade_session` (either participant), `my_export_bundle` (`privacy.rs`), and the tactical set (`my_tactical_battle`,
`my_battle_units`, `my_battle_events`, `my_battle_clock` for either participant;
`my_battle_queue`, `my_battle_deploy`, `my_formation` for the owner). Some tables have no
client read path at all: `monster` (IVs, EVs, nature),
`battle_wild_unit` (wild individuality seeds), `battle_secret` (the
tactical seed), `battle_summary` (telemetry),
`trade_session_snapshot` (the review copy of each monster offered in a trade session,
genes included), `move_intent` (each character's seq guard and private walk state;
`movement_tick` publishes the position and the ack on the public `character` row), `last_position` (where
an account's character stood at its last disconnect), `heal_cooldown`,
`guest_claim`, `player_session`, `encounter_budget` (each player's encounter countdown; the
owner's row carries the part of it a client may know, `character.encounter_hint`). `encounter` has none either, and holds nothing hidden: the zone
encounter tables (rates, species, weights, level bands) are game-core content, which the client
wasm is built from and may compile in. That table is private because no client reads its rows,
not to keep them from players.

**Why.** Hidden stats, item stock, balances and a pending PvP pick are competitive
information. Quest progress is personal, and a public table sends every player's rows to
every client, a cost that grows with the stored accounts. The view body is the entire boundary, so each view takes only the
context: an extra "owner" parameter would let a caller choose whose rows to read.

**Rules out.** Marking a per-player table `public`; a view that takes an identity
argument. Tables that are public on purpose: content, `character`, `player`,
`profile` (the leaderboard; clients read only the members' rows and their own),
`leaderboard_top` (the top 100's identities, which their profile rows already show), and
`battle_challenge` (both parties need it).

## The leaderboard is a membership table that the client joins

**Decision.** The public `leaderboard_top` table holds only the identities of the top 100
profiles in the ladder order: rating descending, name ascending by UTF-16 code units, identity
ascending. The order and the size are defined once, in game-core (`ladder_order`,
`LEADERBOARD_TOP_K`). The ranking module rewrites the table from a full rescan of `profile` after a
claim, a move or a deletion writes a profile, after a character owner's unlink deletes one, and at
`init` and `sync_content`. A rated settle
rescans too, unless the table is full and both rows it wrote rank below the last member, which
leaves the membership as it is. The client subscribes `profile` joined to `leaderboard_top`, plus
its own row, ranks the rows it holds through a client-wasm export of the same order, and shows its
own row marked `100+` when it is not a member.

**Why.** A whole-table `profile` subscription sent every profile to every joining client. Measured
2026-11-16: 2,440,223 bytes at 50,002 profiles against 5,041 for the join and the own row, and
about 7.5 ms of reducer thread per rescan at 50,000. The membership is an invariant recomputed
from `profile`, not an incremental guess, and display data stays in `profile`, so a rename or a
tombstone needs no second write. A settle skips the rescan only when the membership provably
holds: every member's row is as it stood and both written rows rank below all of them. The skip
never edits the table; a membership change always comes from a rescan. Names
compare by UTF-16 code units, JavaScript's string order, and both sides rank by the one game-core
rule, so they cannot disagree at the 100th place. The client holds no profile below the top 100,
so a true rank there cannot be computed.

**Rules out.** Subscribing `profile` whole again; copying display columns into `leaderboard_top`;
editing the membership without a rescan (incremental or boundary upkeep), or a `rating` index,
before the rescan's measured cost binds; a second copy of the order or of the size in the server
or the client. Two colluding account holders can loop challenge, accept, deploy and forfeit with
no cooldown. A loop pays one rescan per settle only while one of the two is a member or ranks
above the last member, or while the table holds fewer than 100 rows; if that shows in the
reducer-thread share, the next step is a limit on how often a pair's settles rescan.

The rescan's callers, the query and the publish-without-`init` gap: `ARCHITECTURE.md` "Schema and
privacy model".

## Tactical battle privacy is structural; only the summary and the formation are exported

**Decision.** Every tactical table is private. Both participants read the battle, its units,
events and clocks through views joined through the `battle` anchor's two identity indexes; a
player reads only their own queue, deploy staging and formation; no view returns the seed, the wild
units' seeds or the summary, and no participant-visible row says whether a plan is READY. Deploy
is reveal-by-copy: no unit row exists until both sides have locked, and until that reveal (while a
PvP battle is Deploying, and after it finished without leaving Deploying) each participant gets the
anchor with the other side's team and monster-id list empty. `my_battle` tells a battle that
finished without leaving Deploying from one that was Active by the battle's summary row (`rounds`
is 0 for the first) and returns nothing of that row. `my_tactical_battle` hands each participant
the tactical row with the other side's whiteout column empty. Of the tactical tables
only `battle_summary` and `player_formation` are exported, with the other side's identity and
per-side columns null, as the `battle` export treats the other participant.

**Why.** Whether a READY plan exists is the one fact an opponent could act on (design §6.3), and
the summary's whole-battle columns move only when a step the participants watched executes or the
battle closes, so not even a mid-battle export shows one. The seed replays every roll; a wild's
seed rebuilds a recruited wild. A roster seen before both locks would let a player deploy against
it, and the anchor keeps both rosters because the settlement writes HP back from them by position,
so the read path hides them. It keeps hiding them after a close that never left Deploying, since a
disconnect during Deploying costs nothing and would otherwise show the other player's party; the
monster-id list goes with the team because it tells the party's size and names its monsters across
battles. The opponent's clock is match state, not a secret. The queue and
staging are secrets while a battle runs and gone after it, and transcripts are deleted 24 h after
it, so an export would copy nothing durable of them; the summary and the formation are game state
an owner-keyed index query on an existing table provides, so the export scope rule includes them
(operator, monster-realm#755). A wild unit has no owner, so no index can key unit rows and they are
reached through their battle. Still revealed, and accepted: `player.lead_level` is public, and a
`QueueVoided` after a KO, a turn skip or the battle's end shows that a plan existed.

**Rules out.** A ready, queued or lock flag on `battle_unit` or `battle_tactical`; writing one
side's units at its own lock; emptying the stored anchor's teams while Deploying (the reveal would
have to rebuild them from the monster rows); a view that returns the seed, the wild units or the
summary, or one taking an identity argument; a view that returns a participant the other side's
whiteout column; changing what `battle_summary.rounds` means for a
finished battle, or deleting or reaping a summary row whose anchor still exists (`my_battle` hides a
finished PvP roster by it); an exporter for any other tactical table; exporting the other
side's identity or per-side columns; a summary column that moves while a plan waits, unless the
export redacts it; an erase step that finds unit rows by owner or tactical rows only through the
anchor (wild units have no owner, and the reaper's first step can delete an ongoing wild anchor
before the sweep runs); settling a tactical anchor through the 1v1 write-back (its side-A XP and
currency grant is the asymmetry design §7 removes); a second caller of the rating update.

Views, deploy, settlement and the erase step: `ARCHITECTURE.md` "Schema and privacy model".

## Movement is public; only the input guard and the walk state are private

**Decision.** Movement is public: every other player in a zone must see each character in it
walk (decision issue <https://github.com/mdrewt/monster-realm/issues/983>). The zone's
`movement_tick` publishes each character's position every tick on its public `character` row,
and each change of input is also published as it is accepted, as a `move_event` row (below). What
stays private is the input as it is accepted: the monotonic seq guard, with `lock_allowance`,
`pending_relocation`, the walk state and the event ledger, in the private `move_intent` table, one
row per player character. The tick publishes only the ack, with the position, on the owner's
`character` row (below). The input reducers (`enqueue_move`, `release_move`), a battle start
setting the lock allowance and a battle's finish asking for a relocation write that row and touch
no public row (except a warp's `arrive`, below); `lock_allowance` and `pending_relocation` are
never published.
The zone's `movement_tick` is the only writer of the published ack on the `character` row: it
copies the private seq there in the update that carries the position, writes the row only when
something changed, and publishes whenever the private seq differs from the published one, so the
owner learns of every accepted input within one tick. There is no view and no extra subscription;
the owner reads the ack from its own `character` row.

There is one way to apply an input (`server-module/src/movement.rs`, `apply_at_accept`). The reducer
that accepts an input applies it to private walk state on
the same row and dates it into a slot (`game_core::apply_move_dated`, which dates by
`game_core::next_slot`, and by `game_core::next_held_slot` for a held
step), a warp is taken within `EFFECT_LEAD_MS` of
its step's slot, the range checks and a disconnect read the private tile, and the tick only
publishes, and takes a warp or an encounter countdown that waited for its slot (decision issue
<https://github.com/mdrewt/monster-realm/issues/954>, rulings M3, M4
and M7; applying at accept: decision issue
<https://github.com/mdrewt/monster-realm/issues/977>). The tick drains nothing. A held step (a `Step` input) in the previous step's direction that arrives more than
`ALLOW_MS` after that step's end is dated up to `ALLOW_MS` before its arrival, never before that
end, the back-dating falling to none at 250 ms late (ruling M9, operator, 2026-12-15, in
session): 290 of the first overnight run's 323 uneven-link stand-stills traced to gaps this
dating left. A press keeps `ALLOW_MS` alone, since back-dating presses too drew 65 % of tapped
steps compressed in a replay of the watcher. An arrival through a warp or a relocation ends the
walk, so the step after it continues nothing. The module refuses a move whose slot would start
more than `TOO_EARLY_MS` ahead of the server's present, `"too early"` (`game_core::TOO_EARLY_MS`).
What bounds a sender is that refusal, the monotonic seq guard (`guards::authorize_move`), the
event ledger's tokens (below) and, during a battle, the lock allowance (`lock_allowance`, at most
`MAX_INPUTS_IN_FLIGHT`); there is no queue to fill. The client sends a held walk's steps at the end
of its own slide, so each is dated one per `STEP_MS` (`client/src/shell/movement.ts`, "the cadence
sender"; "Held keys: commit threshold and warp continuity"). `character.move_started_at_ms` holds
the start of the move's slot, which the watcher reads; an NPC's step is written by the tick with
`move_started_at_ms` at its slot start, `written_at_ms` at the write and `held` false.

The module also publishes each change in a character's input, as one
row of the public event table `move_event`: the first move after rest, a move in another
direction, a turn, the first bump of a run, a jump, and a stop (a release, a battle lock, an
encounter, a warp), published only for a character that has stepped onto a new tile since its
press and whose hold is in force. A steady step and a steady bump publish nothing; the tick's row carries
them. It is the one public write `apply_at_accept` makes besides a warp's `arrive`, and an
event table stores nothing: the row goes to the zone's subscribers with the transaction. A
token bucket per character (three events a second, a burst of four) skips an over-budget event
and never the input. A stop, and the one change that ends a held run, are published whatever
the bucket holds and still spend a token (the bucket empties and goes no lower), and no more
of those are published than one plus the character's steps onto a new tile: a change that ends
a held run also ends the press's claim to a stop, unless the change is itself a step. A hold
that lapses publishes no stop; the tick's `held = false` is its end. The rule is `game_core::input_event` and
`stop_event`; its state is private columns of `move_intent`. `dir` and `prev_dir` are
`Direction`, the type of `character.facing`. The client subscribes each wanted zone's events
beside its rows and keeps the newest eight a character; the watcher draws from them ("The
watcher: remotes drawn from dated moves"). The table also carries a `Leave` row
for a character that leaves its zone other than by a door (the same "The watcher" entry). The
table is in the wire contract from protocol 13 and `Leave` from protocol 15; the protocol and the
oldest protocol served are 19 (`game_core::PROTOCOL_VERSION`, `MIN_CLIENT_PROTOCOL`): a client
built before 15 cannot decode the variant; one built before 16 reads a `character` row by a
column order the module does not write (it expects `move_queue`) and may call `set_move` or
`clear_queue`, which the module does not have; one built before 17 reads `my_tactical_battle`
without its two whiteout columns; one built before 18 is generated with the views
`my_world_binding` and `my_bind_nonce` and the bind reducers, which the module does not declare;
and one built before 19 is generated with the table `trade_offer` and the reducers
`propose_trade`, `respond_trade`, `confirm_trade` and `cancel_trade`, which the module does not
declare. The wire contract counts each as a break.

**Why.** A public row written per input is delivered to every subscriber of the table, so the
deliveries grow with the square of the players walking. With the input private, a walking character
costs one public row write per step. An owner-scoped view for the ack would be evaluated on the
module's single reducer thread for every subscriber on every write, which costs more of that thread
than the bytes it saves. Publishing position and ack as one row in one transaction also
means the client can never see one without the other, so it cannot replay an input the position
already includes. An event
for every accepted input costs a subscriber in a zone of 50 7.7 to 8.3 KB/s with 15 walking and
24.3 KB/s with 48, over the 20 KB/s budget; an event for a change costs 3.8 to 3.9 and 10.5 to
10.7 KB/s with each walker turning back once a second, 89 bytes a row
(`docs/remote-timeline.md`, "Move events: measured, in use"). A stop is outside the bucket
because a watcher that misses one has no other word that the walker let go until the tick's
row. The price is the zone where everyone taps: 48 tap-walking bots cost a subscriber
27.6 KB/s, and 48 walkers that reverse on every step cost 28.1 KB/s. The operator ruled on
2026-12-11 that a full zone of 48 clients all tapping or reversing five times a second is not a
case to hold the table back for, and that the `Direction` columns and the rule that a
run-ending change ends the press's claim to a stop are kept (decision issue
<https://github.com/mdrewt/monster-realm/issues/983>). On the same issue the operator answered
that movement is not private, meaning other players must see it, and left the remaining points
to judgment; they are kept as built: `accepted_at_ms` and the stop kinds stay public
(`ARCHITECTURE.md` "Accepted exposures"), and a battle start or a warp publishes its stop only
when there is a walk to stop (without it the one-plus-steps bound does not hold). The modelling
the movement design asks for when such a zone is over the budget is in
`docs/remote-timeline.md`, "Publishing `held` only after a hold-committed step: modelled, not
built": it brings 48 tap-walkers under the budget and leaves reversing walkers over it, at the
cost of a stand after the first step of every held walk, and it is not built. The enum
columns spare the client a copy of the direction codes.

**Rules out.** A `character` or `player` write in an intent reducer, except a warp's `arrive`; a
view or a second public table for the ack; any other writer of `character.acked_seq`, except the
load-test build's placement reducer, which publishes the accepted seq in its row write as the
tick's warp arm does; a tick branch that holds an intent row and does not publish it; a tick
that applies or drains an input; a reducer that queues an input for the tick; a `move_event` for a
steady step or a steady bump; a stop or a run-ending change inside the bucket;
reading `move_event.seq` as the owner's acknowledgement, which stays `character.acked_seq`; a
stored table for input changes.

The intent row's lifecycle and the publish step: `ARCHITECTURE.md` "Movement".

## An empty zone does no work; no state depends on a tick having run

**Decision.** A zone's `movement_tick` is scheduled only while a player's character is in
the zone: entering arms it, and the tick that finds no player's character resets the zone's
ambient state and removes its own schedule row, so every way of leaving (walking out through a
warp, disconnecting, timing out, account deletion) ends in that one path a tick later. State
is of three kinds. **Ambient** state, what the world does by itself and no player would miss
(today NPC wander), is frozen while the zone is empty and reset to its authored default as it
empties. **Player-caused** state (a quest step, an item taken, a purchase) is never reset and
needs no tick. **Time-driven** state (a respawn, a restock, a growth timer) is stored as a time
or a deadline and computed from elapsed time when next read. In a world with nobody connected
no `movement_tick` runs, and the one schedule that keeps running is the 60 s heartbeat, which
writes no row: every reaper is a one-shot armed when something is owed, and one that bounds a
table by age holds at most one row, at the oldest row's expiry, re-armed no sooner than its fixed
delay. Decided, not built (designed and measured in `docs/refactors/idle-tick.md`): an
NPC's step is written once, at rest, and the interval row stays, with nothing else about the tick
changed. Removing the ticks that move nothing was declined (#888).

**Why.** The same module runs on a player's own machine and on the official server. A tick for
every zone costs reducer-thread time and wake-ups in proportion to the zones, and a commit-log
write whenever it moves an NPC nobody is there to see. Resetting on the way out instead of catching
up on the way in means the jump home is never seen and the next player finds a known state with
nothing to wait for; the reset reaches only a client still holding the emptied zone's rows, which
does not draw it. One disarm path, driven by the tick, means a new way of leaving cannot forget to
disarm. The heartbeat is the operator's dead-man's switch: its log line says the module is alive
when nobody plays, and the alerting treats ten minutes without module log bytes as a stalled log
pipeline. A table's oldest row already says when its next reap is due, so a periodic sweep with
nothing due is a call that does nothing; the delay keeps a burst of inserts (a playtest run is
a scan and sort of the whole table; for the export reaper's bounded read the delay bounds the
transaction count) from coming back seven days later as one run each, and a row is still reaped
within one delay of its expiry. On SpacetimeDB 2.16.1 a transaction that writes no row adds
nothing to the commit log and sends nothing, so an idle player's log cost is the wandering NPC's
row written twice a step, and writing it once halves it. What the empty ticks still cost is a small
share of one thread for each zone with a player at rest. The operator asked for the ticks that move
nothing to go (disk, bandwidth, reducer thread), but removing them adds a table, a reducer and a
row lifecycle whose failed opening tick leaves a zone waiting for a key press. The operator kept them
and accepted a reduced-motion step drawn with no walking frame (2026-11-27, #888); the question returns
when the world has many zones holding a resting player.

**Rules out.** State that is correct only if a tick ran (a tick counter, a timer decremented per
tick, an effect that expires after N ticks of an unwatched zone); elapsed-time catch-up when a zone
is entered; a second schedule row for a zone; disarming from the paths that remove a character
instead of from the tick; resetting anything a player caused; arming every zone at `init` or
`sync_content`; an interval schedule for a reaper, or a periodic re-check after a failed run (it
would ride the heartbeat, which is to do nothing but beat; a failed run is accepted to wait for the
table's next write, the same recovery the per-entity reapers have); a schedule row for a table with
nothing to reap. Under either idle-tick design: a one-shot row for every tick (the host deletes
each in a transaction of its own and the next has to be inserted, which grows the idle commit log
and every tick of a walk, and a failed tick strands its zone); a slower interval for a quiet zone
(it still ticks, and swapping rows costs more log than it saves); an event table for position
(its insert is logged like a stored row's, and a client that connects mid-walk is sent nothing);
a wander step written twice once its single write has merged.

The arming paths, the reset and the reapers' shape: `ARCHITECTURE.md` "server-module: the
authority".

## `battle_summary` keeps the newest 100,000 battles

**Decision.** The private `battle_summary` telemetry table keeps its newest 100,000 rows by
`battle_id`, twice the 50,000 stored accounts the official server is sized for. Older rows are
deleted by a reaper that runs only when something is owed: the summary insert that takes the table
over the cap arms one run a fixed delay out if none is armed, as do `init` and `sync_content`, so
a database already over the cap at publish is reaped. A run never deletes a row whose battle still
has a `battle` or `battle_tactical` row (held: a live battle, a finished one whose anchor is kept,
an erased account's last battle), so the table can exceed the cap by the held rows.

**Why.** Every battle adds a row and nothing else removes one. 100,000 rows, about three days of
battles at 1,000 daily players, is more than the playtest's match-length and tuning reads need,
and it does not grow with the population. A live battle's row is skipped because the settlement
re-inserts a zeroed summary for a battle whose row is missing: deleting it would lose the battle's
telemetry so far and write a row that is wrong. The delay batches the inserts between runs into one
and holds the reaper, a scan and sort of the whole table (the key's accessor has no range filter
to walk only the lowest ids), to one run per delay. A run that left only held rows does not re-arm,
so a table held over the cap does not repeat that scan while no battle starts. A run's bound drains
about 27 rows a second, against the 0.35 battles a second the official server is sized for.

**Rules out.** An age-based TTL on `battle_summary` (the reads want a row count, not a window);
reaping a held row; a schedule row while the table is at or below the cap; a re-arm after a run
that left only held rows.

Delay, batch bound and arming: `ARCHITECTURE.md` "Schema and privacy model".

## A session resumes where it left off

**Decision.** A returning account's character appears on the zone, tile and facing its last
character had when the account's last connection closed (the zone and tile of a pending whiteout
relocation, when one is pending, and the character's facing). The position is saved at that last
disconnect only, in a private table owned by movement with one row per identity, and consumed at
the next join, so a row exists only while the account has no character. A first join starts on the
authored spawn. One fallback rule: the saved position is used when its zone still has a map and the
tile is walkable there, and otherwise the character starts on the world spawn facing South. The row
is not exported.

**Why.** With every session starting in zone 0, the spawn zone holds every player's first minutes
and is the population peak the per-client byte budget has to survive; and a single-player world
sent the player back to the start each time the game was opened. Saving at disconnect costs one
row write per session; saving per step would add a private write to every step for a value read
once. Keeping the character row across a disconnect would leave offline players standing in the
world, visible, counted as occupying their zone and keeping its tick armed. The world spawn is
the fallback because it is the one tile content guarantees walkable and connected to the rest
of the world: a nearest-walkable search can land behind a wall or in a pocket with no way out,
and zones have no authored entry point; a saved tile that content invalidates is rare and costs
a walk. A warp tile is kept because a warp fires only on the step onto its tile, and a warp's
arrival tile is the tile of the warp back, so a player who has just changed zone stands on one;
occupancy is ignored because characters block each other nowhere (a move asks only whether the tile
is walkable). An account in the game has no row, and its position is in its exported `character`
row; an export from an account that never joined omits it, an accepted limit, since the client
joins before it can ask and the next export from inside the game carries it.

**Rules out.** Writing the saved position from the tick or a move reducer; a row for an account
that has a character; a client-readable view of the table; restoring a position mid-session;
treating occupancy or a warp as a reason to move a resuming character; a second fallback rule or a
nearest-tile search; a zone-0 assumption in anything that runs after the join (tests and tools that
need the spawn use a new identity); arming zone 0 for a character that resumed elsewhere.

Where the position is saved, consumed, erased and re-keyed: `ARCHITECTURE.md` "server-module:
the authority".

## World rows are subscribed by zone

**Decision.** The client never subscribes `character` whole. Beside its base set, a connection
holds one subscription set for its own character row and one per wanted zone. The scope follows
the authoritative own row, never the map being drawn: the own row's zone, plus the destination of
every warp of that zone within four tiles of the own row's tile, so a destination's rows are held
before the warp. A new set is subscribed before an old one is released, and a set goes only after
the own zone's set has applied and it has stayed unwanted for 5 s. A failed own-row or own-zone set
is retried in place and then ends the connection, which costs the player the character row, not
the place; a prefetched set never gates anything. `player` stays in the base set, unfiltered, as
the world directory. A zone's set holds two queries, the zone's `character` rows and its
`move_event` rows, subscribed and released together. No reducer or view is involved: the queries
use `character`'s primary key and the indexed `zone_id` of both tables. A module without
`move_event` would reject every zone set; the protocol check refuses such a server before
anything is subscribed.

**Why.** `character` is the only public table written on every step, so an unfiltered subscription
delivers every step of every player to every client. Measured on a local host on 2026-11-12, every
player walking: 57 KB/s per client at 500 players unscoped, against 5 KB/s in a zone of 50 and 9.5
in a zone of 100 scoped, and walkers in another zone cost a scoped client nothing (2.6 KB/s beside
20 walkers, 2.5 after 100 more walk in zone 1). Without the prefetch every warp drew the arriving
zone without its NPCs and players for 1 or 2 frames on loopback and 17 at a 300 ms round trip;
with it, only a round trip longer than the walk from the prefetch line, or a move into a zone
by no warp, still does. `player` is written at join, leave, a rename, a lead-level change and
account deletion, never per step, so scoping it would save little and change what the Players tab
lists. The own-row set keeps the warp path intact: while it is held, the host delivers a warp as
one update of the own row (no insert and no delete in 3,417 measured warps), so the zone switch
and the row's position and ack arrive together as they do unscoped. The rest was measured
on SpacetimeDB 2.11.0, not assumed: the host shares a query among subscribers by its SQL text
(50 clients in one zone add one zone query between them, plus 50 own-row queries), which is why
one module builds it; both queries are pruned by value, so a write is evaluated only against
its own zone's and its own row's queries (2 evaluations per write at 20 and at 120 walkers);
an applied set's rows are consistent with the updates that follow (no gap and no duplicate in
8,400 compared sequences), and an unsubscribe returns its rows as deletes, so the store needs no
re-seeding and no sweep; a rejected set fails only its own handle and subscribing inside a row
callback is safe, which makes retrying in place possible, where a reconnect replaces the character
with a new entity; and a subscribe and unsubscribe pair costs about 20 µs of the database thread,
which the linger bounds to one pair per zone per 5 s for a player pacing across a door, who also
re-downloads nothing. The own-row query is the design's whole thread cost, about 3.4 µs a step,
the same at 100 and at 500 walking players (0.9 % of the thread at 500 walking players, 1.7 % at
1,000), inside the budgets it was sized for (the database thread under 50 %, a tick's p95 under
the step interval, input round-trip p95 under 50 ms, 20 KB/s per client), and the zone query alone
measures 1.6 % more thread share than the unfiltered subscription; if thread share binds, the next
step is an own-row query held only until the zone's set applies and issued again if the own row is
lost. Scoping `player` waits until the directory measures above 1 KB/s per client or the population
target passes about 5,000 concurrent players; its shape is a cold, zone-indexed roster with one
owner module, counterparts' names read by identity, shipped server-first with a client fallback for
older modules.

**Rules out.** A `character` query in the base set, or one with no `WHERE`; building any of these queries'
text anywhere but one client module; taking the zone from the drawn map or assuming one; taking
the prefetch position from the predicted tile, or the warps from the drawn map; a prefetched zone
on the own zone's retry ladder or timeout, or its age or rejections as a prefetch counted once
the player is in it; a standing subscription to every neighbouring zone; releasing the old zone
before the new one is applied; unsubscribing on a dropped connection; drawing characters on a new
connection before the scope has settled; subscribing a zone for a client that has no own character
row; a sender-scoped view of "players in my zone" (a view is evaluated on the reducer thread for
every subscriber on every write); scoping `player` before its trigger.

The sets, the prefetch, the linger and the failure path: `ARCHITECTURE.md` "Connection and store".

## Bounded client prediction

**Decision.** The client never predicts further ahead than the server would accept. At most
`UNSETTLED_STEP_CAP` (2) steps and `UNSETTLED_INPUT_CAP` (3) inputs of any kind are sent and not
yet settled, a call being unsettled until its reducer promise settles (`client/src/shell/movement.ts`):
the two steps and one turn the server's `TOO_EARLY_MS` leaves room for when they reach it together
after a stall. The predictor (`DatedPredictor`, `client/src/prediction/predictor.ts`) applies each
input to its head when the input is sent and dates it with `game_core::apply_move_dated`, the rule
the server dates it with. It declines an input the rule answers `'too early'`, and declines at 16
unacknowledged inputs. On reconcile it replays the unacknowledged inputs onto the own row. The
acknowledgement it prunes against arrives in the own `character` row, with the position. A rejection
addressed to a predictor that a warp or a reconnect discarded does nothing, and a rebuilt predictor
starts its sequence numbers above the highest one already sent. Zone warps resolve only on the
server, in the zone's movement tick, and the client never predicts a zone crossing. It learns of
one as a single update of its own `character` row, which its own-row subscription holds across
the change of zone. A mover with no player row never takes a warp, so an NPC never leaves its home
zone.

**Why.** A client that runs ahead of authority has to pull the player back, which is the
rubber-band this architecture exists to prevent. Dating the input with the server's own rule makes
the prediction the move the server will make, so a row that agrees with the replay leaves the own
character's chain and its dates alone. A warp changes the map the predictor runs on, so
only the server can resolve it; keeping every NPC in its home zone keeps NPC movement local to one
zone's map.

**Rules out.** Sending past the unsettled caps; unbounded pending inputs; dropping unacknowledged
inputs to make room; reusing a sequence number after a rebuild; predicting a zone crossing
client-side; an NPC crossing zones.

The predictor's intent, drain, reconcile and rejection steps: `ARCHITECTURE.md` "Prediction and
reconciliation".

## Held keys: commit threshold and warp continuity

**Decision.** Movement is driven by virtual D-pad edges, counted per button across physical keys,
so releasing one key does not stop another held for the same direction. OS key-repeat drives
neither movement nor menus; a menu repeats on an injected clock instead. A press sends one
`Face` at once. Once the client holds no direction any more after it sent a `Face` or `Step`, it
sends `release_move` once: at the keyup of the last held key, at once on a blur or a hidden tab
(which run no frames), and on the next frame after a frame push or the movement gate closing (a
battle). The release cancels nothing. The server
holds the direction of each `Face` or `Step` it accepts outside a battle in the private
`move_intent.held` until `HELD_TTL_MS` (2,000 ms) after it; another press replaces it, and
`release_move`, a battle start, an `arrive` (a warp, a relocation) and `dev_place_character` clear
it. The zone tick publishes whether it holds as `character.held`, written only when it changes:
with the step that moves the character, or as a same-tile row for one standing. A hold
continues with `Step`. The client has one sender (the cadence sender, `cadenceFrame` in
`client/src/shell/movement.ts`), made for a server that applies a move when it accepts it
("Movement is public; only the input guard and the walk state are private"). The frame loop
sends a held walk's `Step` only after the key has been held for the commit threshold (150 ms,
`HOLD_COMMIT_MS`), only on the frame the own predicted slide ends (`heldStepMayGo`), one per
`STEP_MS` on any link, and only while the world base takes input (no frame or sheet above it, the
session gate open); a tap only turns. At most two `Step` calls, and three inputs, are unsettled at
once (`UNSETTLED_STEP_CAP`, `UNSETTLED_INPUT_CAP`; "Bounded client prediction"), and the reconcile
sends nothing. A turn in place takes `TURN_MS` (150 ms), so a hold from another facing steps 150
ms after its `Face`. A step onto a warp tile waits while the client estimates the server would
date it more than `EFFECT_SEND_LEAD_MS` (100 ms) ahead, and the zone swap and a battle's first
show wait for the own slide onto that tile to be drawn (decision issues
<https://github.com/mdrewt/monster-realm/issues/954>, rulings M6 and M7, and
<https://github.com/mdrewt/monster-realm/issues/963>). Every push of a frame, and every change of
base kind, clears the held set. A zone warp keeps the held set across the prediction reset; a
reconnect does not.

The sender stops a walk on the tile where a wild battle is about to start. The own `character`
row carries the encounter countdown as it stands after every input the row acknowledges
(`encounter_hint`, "A wild encounter is a countdown the server spends, not a roll per step"). The
client folds the inputs it has sent past its newest own row over that hint with
`game_core::predicted_stop`, the server's countdown rule through client-wasm, and:

- (a) sends no moving input while `ENCOUNTER_HORIZON` (3) inputs are unacknowledged past that row,
  with or without a hint on it;
- (b) sends no moving input while one of those inputs is predicted to start a battle;
- (c) sends the input predicted to start the battle itself, only once the estimated lead is at
  or under `EFFECT_SEND_LEAD_MS`, as for a step onto a warp tile;
- sends no input at all, a turn included, while the row acknowledges the last step sent and that
  step's countdown still waits for its slot (`game_core::taming::rules::stop_owed`): the server
  refuses every input until it has counted that step. A newer row, a prediction reset, a
  reconnect or a frame drawn over the world (a battle, a menu) ends it.

A moving input is a `Step`, a `Jump`, or a `Face` of the direction already faced. A turn in place
is otherwise sent. An input that waits is asked again: a held `Step` by the next frame, a press by
the kept press (`KEPT_PRESS_TTL_MS`, 2,000 ms); a `Jump` is dropped. The walk goes on with the
first own row whose fold predicts no stop. With no own row or no
player row nothing is folded, nor while a zone switch waits for the own slide: the row is then in
a zone the predictor is not in, and the grace a countdown takes on arrival covers the inputs sent
meanwhile. The fold reads the row as the server writes it. The sender has one sending point
(`sendDated`) and the countdown gates it there. The fold ends at a warp,
as the server's walk does: the countdown past a warp belongs to another zone.

**Why.** Key-repeat rates vary by OS and flood the server. The threshold separates a tap
(one input) from a hold (a walk). The server dates each input after the one before, so steps
that leave one per `STEP_MS` are dated one per `STEP_MS`; the caps on unsettled calls keep what
reaches the server within what its `TOO_EARLY_MS` accepts when a stall delivers them together. The
continuation
sends `Step`, which turns and moves in one input, so a walk that falls back
to a second held key or resumes after a server correction does not stop for a turn slot. Keeping
the set across a warp lets a player walk through a door without re-pressing. A walk that resumes
behind a closing menu is a step the player did not ask for, and stale hold stamps would skip the
commit threshold. A step sent and then cancelled on keyup would take back steps the predictor has
already drawn, pulling the own avatar backward. The release tells a watcher that a walk has
stopped (a watcher's implied step runs only while `character.held`, "The watcher: remotes drawn
from dated moves"); it travels in order behind the inputs sent
before it and cancels none of them (decision issue
<https://github.com/mdrewt/monster-realm/issues/954>, ruling M2). The lapse bounds a hold whose
release never arrives (a closed tab, a lost link). An input a battle's lock allowance admits
holds nothing, so the start's clearing stands while the battle runs out the walk.

A client that sends past the step a battle starts on has the next step on the wire when the
battle starts. The server admits it (`lock_allowance`), so the avatar comes to rest a tile past
the battle's tile, and an input past the allowance is refused and slides the avatar back. With
the countdown stop the walk ends on the battle's tile and no moving input is sent that the battle
would answer; a turn in place still goes, and the battle's allowance takes it
(`docs/remote-timeline.md`, "The encounter stop: built, in use for the own avatar"). Rule
(a) is what makes the fold sound: the server reveals the countdown four steps ahead and gives a
grace to every change a client could not have seen, both sized to `ENCOUNTER_HORIZON` inputs past
the newest row. A held walk keeps its 5 tiles a second under it up to 150 ms each way; a row
acknowledges a step at most a round trip and one 200 ms tick after it is sent, so a link slower
than about 200 ms each way is paced by its rows instead (by that arithmetic, not measured). The
stop step waits for a short lead so the server counts it when it accepts it: a step dated further
ahead waits on the server, and every input sent meanwhile is refused `"effect pending"`.

**Rules out.** Repeat-driven movement or menus; a step sent from the reconcile; a step sent
before the own predicted slide ends; more than `UNSETTLED_STEP_CAP` steps or `UNSETTLED_INPUT_CAP`
inputs unsettled; a step cancelled on keyup; a release that cancels input; a held direction
that outlives `HELD_TTL_MS` with no input; resuming a held walk
after a frame closes; `Step` on a fresh press (a tap would move instead of turning); `Face` from
the continuation; a moving input sent past a predicted encounter stop, or with `ENCOUNTER_HORIZON`
inputs unacknowledged; a countdown rule of the client's own (the fold is game-core's).

The router, the held set and the sender: `ARCHITECTURE.md` "Prediction and reconciliation".

## Turning in place: `Face` turns, or steps when already facing

**Decision.** `MoveInput::Face(Direction)` is a press of a direction. game-core's one movement rule
turns a character that does not face it, in place, and gives one that already faces it exactly the
`Step` result. `Face` travels on the existing `enqueue_move` reducer and is applied like any
other input, so a turn takes one movement slot on the server and in the predictor's
replay, and it passes the same battle locks, deletion gate and sequence guard. The variant is
appended after `Jump`.

**Why.** The operator ruled that a player faces a direction before moving in it (feedback item
pt3-2026-10-165), and interaction targets the faced tile, so facing needs an input that does not
move. The turn-or-step choice is made when the input is applied: the server and the predictor then
both judge it against the facing left by the inputs before it, from the same compiled rule, and the
client never works out an "effective facing" of its own. The existing reducer already carries every
guard a movement input needs.

**Rules out.** A separate facing reducer (a second intake path with its own battle lock, deletion
gate and seq); an extra reducer argument (it changes every caller and the signature of a reducer
every deployed client calls); changing `Step` itself (NPC wander and the bump rule use it);
choosing between `Face` and `Step` at intake or on the client; marshaling a variant the client
does not know as `Step`; publishing a module that adds a `MoveInput` variant apart from the client
bundle that decodes it — a bundle built before the variant does not know the `MoveInput` type
that `enqueue_move` takes.

The rule's two arms and how `Face` crosses the wasm boundary: `ARCHITECTURE.md` "Movement".

## Shallow water is waded: the water clips a character's lower body, and NPCs keep off it

**Decision.** `ShallowWater` is walkable and `DeepWater` is not. The class table in game-core is
the one rule, so the server's tick and the client's prediction accept the same step. A step onto
shallow water is a step onto a tile of the `Water` encounter kind: it can start a wild battle, at
the rate the zone's encounter table gives `Water`. Zone 0's table is frozen and rates no `Water`,
so a step onto its pond water starts nothing; zone 1 rates it.

A character over shallow water is drawn with its lower body clipped by the water surface. The
client hides the bottom 5/16 of its frame (10 rows of the 32-row hero frame, about its legs),
leaves its top edge and its position where they are, and ramps the hidden rows across a step
between land and water. There is no wading art: the clip is a texture over the same atlas frame.
This draw is a default the operator may overrule
(`decision-defaulted:955-wading-draw=lower body clipped by the water surface`).

An NPC does not wade, which is also a default the operator may overrule
(`decision-defaulted:955-npc-wade=no`). `npc_decide` leaves a shallow-water tile out of its wander
set, and an NPC outside its radius whose way home leads into shallow water stays where it stands
for as long as that tile is in the way. Wander paths and talk positions are the ones the content
was authored with.

**Why.** The operator chose to make shallow water enterable (decision issue
<https://github.com/mdrewt/monster-realm/issues/955>): the `Water` kind had its own rate and no
step could reach it, and walkable shallows put it in play with no content or schema change.
Clipping the frame shows a character standing in water with the art that exists. NPC content was
placed in a world where water blocked, so an NPC that could wade would leave the tiles its
conversation is reached from. The NPC rule lives in `npc_decide`, not in `apply_move`, so the
movement rule stays one class table for every mover.

**Rules out.** A walkability rule outside the class table: a per-zone or per-mover override, or a
water check of the client's own. Making `DeepWater` walkable without a swim rule. Drawing a wader
by moving or scaling its sprite (the camera and the row z-order read its position). An NPC whose
content puts its spawn or home on shallow water: with a wander radius above 0 such an NPC would
leave its home tile and never return, so the content sync refuses it (`validate_placements`).
Choosing "any walkable tile" for a bot, a spawn or a load driver without a
reachability check: zone 0's north-east pond is walkable and sealed by trees and rock.

The class table and the draw: `ARCHITECTURE.md` "Terrain grammar" and "Render layers".

## Reconnect backoff climbs one rung per failed attempt

**Decision.** The client owns its reconnect policy: a pure state machine that its connection
adapter drives. After `n` failed attempts in a row, the next attempt waits `min(1000 ms · 2^n,
30 s)`. The ladder has no give-up rung. Two things stop retrying: a session terminal (an expired
account session, an unreachable auth service) until the player retries or continues anonymously,
and a refusal by the protocol or content check, which lasts until reload. Every build path starts an attempt,
and every attempt that fails climbs exactly one rung, whether it ends in a connect error, a drop
after the socket opened, both in either order, or the attempt's 30 s watchdog expiring before its
base subscription applies. An attempt replaces the build it follows (socket closed, rows wiped,
pending rebuild cancelled; over a connected link, input frozen at once). A failed attempt is
marked, so a second event
for the same failure changes nothing. Only an applied subscription resets the ladder. A drop from
a connected link does not climb, so its first retry waits the base delay. The "connection lost"
notice shows on the connected-to-disconnected edge only.

**Why.** The SDK does not reconnect on the raw builder path, so the app owns its retries. A
restarting host often accepts the socket and drops it before the subscription applies. If only a
connect error climbed, that client would retry every second for as long as the restart lasts. The
SDK can report one drop as both an error and a close, so the ladder counts failed attempts, not
failure events. An attempt that opens and stalls, or whose credential never resolves, reports
nothing, so without a time budget the ladder stops. A superseded build left open, or an attempt
over a link the policy still calls connected, retried every second unfrozen.

**Rules out.** Resetting the ladder when the socket opens, or on anything but an applied
subscription; climbing once per failure event; a build path that does not start an attempt; a
give-up rung on the ladder; an attempt with no time budget; a superseded build left with an open
socket; an attempt that leaves the link `connected`.

The policy module and the build paths: `ARCHITECTURE.md` "Connection and store".

## Every client connection turns confirmed reads off, explicitly

**Decision.** The client's connection builder calls `withConfirmedReads(false)` on every build, so
the host sends a subscription update when its transaction commits, without waiting for the
transaction to reach disk.

**Why.** Two players side by side watch each other walk, and every millisecond before a row reaches
the watcher is drawn as lag. On a disk-backed 2.16.1 host rows arrived 3.1 to 5.1 ms sooner at the
95th percentile with confirmed reads off (`docs/remote-timeline.md`, "Confirmed reads"). A
connection that states no preference gets confirmed reads from that host, so the setting must be
explicit. The cost: a host crash in the milliseconds before its disk sync rolls back a write the
screen already showed (a trade, a purchase, a hint). The server stays authoritative and a
reconnect resyncs to what the host kept. This is the remote-timeline design's default, and the
operator confirmed it on 2026-12-05 (decision issue <https://github.com/mdrewt/monster-realm/issues/950>).

**Rules out.** Leaving the preference unstated, and a connection path that does not go through the
one builder. Turning confirmed reads back on is a measured trade, not a cleanup: weigh it against
the numbers in `docs/spacetimedb-2.16.md`, "Confirmed reads are off on every client connection".

## The server clock: write stamps, `Delta` and the offset

**Decision.** One server clock per connection (`net/serverClock.ts`) gives the frame loop the
server's time. Every remote is drawn on it, by its watcher ("The watcher: remotes drawn from dated
moves"), at the server-time estimate less `Delta` less a flat 80 ms buffer
(`INTERP_FLAT_BUFFER_MS`, `render/config.ts`); the battle countdowns read it too. A frame with no
reading of it (no write sample yet) draws each remote standing on its newest row's tile, facing as
the row faces. Its lateness percentile, `DELTA_PERCENTILE`, is 95,
kept by the pilot of the overnight experiment (2026-12-14, run `20261214T002101-ca510a9d`; harness
spec `wr261204-y3`): against P95, P75 lowers the 95th-percentile first pixel by 10 ms or more on
four of the six jittery links (by 16 to 151 ms) and P90 on two (by 17 and 134 ms), neither moves
it by 1 ms on `bursty` or `loss-stall`, and a lower percentile is taken only when it gains 10 ms
on all six (`docs/remote-timeline.md`, "The overnight run").

The clock's inputs and rules: every write of a `character` row stamps `written_at_ms` with the writing
transaction's time. The clock samples the stamps of row updates that stay in the zone the frame
loop draws, one sample per stamp: a subscription insert, a zone-changing update, a row of another
zone and a stamp older than the last one sampled are no samples, and `move_started_at_ms` is never
read. An update that is no sample because of its zone (another zone's row, a zone-changing one) is
an offset observation: its stamp − arrival bounds the offset and enters nothing else. The offset
is built from the largest stamp − arrival of the samples and observations of the last 17 s, `m`,
and of the last 60 s, `M`: their midpoint up to a gap of 32 ms, falling to `m` at 64 ms. `Delta` is the
nearest-rank percentile `DELTA_PERCENTILE` (95) of the lateness (arrival + offset − stamp) of the
last 64 samples; it rises at once, falls by a sixth of the gap per sample, and is read floored at
one frame and capped at `STEP_MS`.

**Why.** Rows arrive in bursts, so a row's arrival time is not when it was written; its write
stamp is. The watcher draws the moves the server dated, and the clock places them on the screen.

The battle countdowns need the server's time, and the write stamps give it on every connection
that sees a walker. Write stamps, not `move_started_at_ms`: that column can lead its write (a slot
time, up to 550 ms), so one walker could push every watcher's clock. One sample per stamp: a zone
tick writes every character with one stamp and its rows arrive together, so counting each row
would let one late frame of a busy zone fill the ring. Only the drawn zone's updates are samples:
an insert can be older than the subscription, and a prefetched or lingering zone's rows come from
another zone's tick, whose lateness is not the drawn zone's. The offset takes the other zones'
updates too, because a stamp − arrival is never above the true offset less the link's smallest
delay whatever the zone, and a watcher beside a door has few updates of its own zone: on the A/B
night the clock was more than a frame behind in 46 of 554 walks on the 20 to 140 ms link at
60 Hz, 32 of them door walks. It holds the best of 60 s because 17 s of in-order rows on such a
link sometimes hold none within a frame of the link's floor, and takes the midpoint because a
gap between the two can as well be a delay that rose; a rise of more than 64 ms is followed
within the 17 s (`docs/remote-timeline.md`, "The clock's offset: every update's stamp, and the
60 s best", has the night's logs replayed and what each value costs). The offset is a receive-only
estimate that reads behind the true offset by the link's smallest one-way delay; that bias is the
same for every row. The operator ruled that the clock merges (decision issue
<https://github.com/mdrewt/monster-realm/issues/963>); the measurements are in
`docs/remote-timeline.md`, "One server clock on write stamps".

**Rules out.** Sampling a subscription insert, a zone-changing update, another zone's row, an
older stamp or `move_started_at_ms`; reading `Delta` from an offset observation's lateness; an
offset from one window alone.

The clock and the resolver: `ARCHITECTURE.md` "Rendering".

## The watcher: remotes drawn from dated moves

**Decision.** `client/src/render/remoteTimeline.ts` is a pure module that draws a remote
character from the server's dated moves: the slot start in each `character` row
(`move_started_at_ms`), the row's `held`, and the `move_event` rows, taken in arrival order from
the store's per-character feed. Every remote is read at one render time, the server-time
estimate less `Delta` less the flat 80 ms buffer; it never decreases and moves toward that
target at 0.9 to 1/0.9 of wall time. A known move starts at the latest of its slot, the end of
the move before it and the frame that first sees it, and a late one is drawn over 0.9 of its
duration. While the row is `held` and the last known move is a step in the faced direction, one
implied step (`CONTINUE_TILES` = 1) is drawn past it, never onto a tile that is not walkable and
never off a warp tile; a stop, any other change event that is not that step, or a row that
contradicts it walks the remote back at walking speed. A change event dates the steps before its
`from` back from its slot, and they are drawn at those dates. A remote two tiles or more behind
the tile its slots say it has reached is placed on it, whether a row or an event made those
steps known, and the moves known after that tile are scheduled from the placing frame. An event
places a remote at once only when its `from` is behind the known tile or off the line of the
facing before the change, or when the remote has left and `from` is two tiles or more from where
it is drawn.

A remote's zone change is drawn on the same timeline, never on receipt. A remote that appears in
a zone the watchers were already drawing is first drawn at `arrivalMs` of its row: the later of
the row's write stamp and the end of the slot it carries, at most 2 steps after the write
(`ARRIVAL_WAIT_MAX_STEPS`). A warp's arriving row carries the door step's slot, so the remote is
first drawn on the arrival tile when its door step ends and its known moves are walked from
there. A remote that leaves other than by a door (a whiteout's return to the healer, a sign-out,
a reconnect into another zone, an erased or moved account) is dated by the server's leave event:
the module publishes a `Leave` row of `move_event` to the zone left, in the transaction that
takes the character out of it, carrying that transaction's time, and the watcher stops drawing
the remote at the render time of that date, never on receipt. The event's date replaces any
other the watcher holds for the departure, whichever arrived first. A door publishes no leave
event: a remote that leaves by one is dated at `arrivalMs` of a row of another zone (the client
holds both zones), or at the server-time estimate of the first frame that misses it when its row
is gone from the store (the client holds only the zone left). That second dating is also the
fallback for a departure other than by a door whose delete arrives with no leave event (a lost
event, a recorded night of an older server): never on receipt of the delete and not earlier than
the change by more than the clock reads behind. In every case the remote's known moves are drawn
on, no implied step starts, and it is gone once the render time reaches the date, after a frame
has drawn it at rest when its moves end on a warp tile, and at the latest 4 steps of render time
after the first frame that saw the departure (`LEAVE_WAIT_MAX_STEPS`). The store keeps the feed of a character it no longer
holds, the newest 64 departures (`DEPARTED_FEEDS_KEPT`), and a move event for such a character
joins that feed, because the events of the transaction that removed it can arrive after the
removal. A change of the drawn zone drops every watcher.

The module is wired into `RenderResolver` (`client/src/render/renderResolver.ts`) and is the one
renderer of remotes: every remote, an NPC included, is drawn by its `RemoteWatcher` from its
dated rows and move events, with no flag to turn it off. A frame with no reading of the server clock (it
has no write sample yet), and a reduced-motion frame, draw each remote standing on its newest row's
tile, facing as the row faces, by the row's zone on receipt: the position reads no clock. The clock
is sampled from row write stamps only; a move event's `accepted_at_ms` is never a sample. The
module's draws are pinned by a recorded walk of the confirmation night (`20261221T172813-adf269f2`)
with the draws of the watcher of build `b887b9ef` (harness slice `wr261204-y12`):
`client/src/render/remoteTimeline.fixture.json`, which `remoteTimeline.test.ts` and
`renderResolver.test.ts` replay, comparing every draw.

**Why.** A renderer that interpolates between rows infers a walk from rows that arrive a tick
apart and continues it by guessing; the server already states when each move starts and when the
input changes. Drawing
those moves on the server's timeline removes the guess for every move the watcher is told of, and
one implied step is the least continuation that keeps a held walk moving between ticks: its cost
when wrong is one tile walked back (`docs/remote-timeline.md`, "The watcher",
has the four recorded CI row streams replayed through it). The operator ruled what that draws
(decision issue <https://github.com/mdrewt/monster-realm/issues/972>): a held key means the player
wants to walk smoothly, so rows that arrive in bursts are drawn as a steady walk, and a player who
lets go between steps is drawn with the pauses. Pure, with the clock and the feed
injected, so its millisecond bounds are proved on an injected clock and the two-browser tests
assert only the flow (harness `standards/testing-tdd.md`, Determinism). It became the default by the
operator's ruling (the movement design's ruling M11, 2026-12-20 and 2026-12-21), weighted by
"Keep in mind that while optimizing all the metrics is important, the walkbacks, pauses, and locasl response times are slightly more noticable to players than the remote player's response times, and are more likely to be disruptive to a player's experience with the game. The highest priority is the overall player experience." The A/B night (`docs/remote-timeline.md`, "The A/B night: three renderers on the rig's
rows") ran the watcher at head beside the adaptive delay (the renderer then in use, since
deleted) and the first night's watcher, and its verdict as computed does not favour it: the watcher starts a remote 9.5 to 13.5 ms later than the
first night's watcher (and 85 ms or more sooner than the adaptive delay, 171 ms or more on every
link but 250 ms each way), and on the even links at
60 Hz draws more moves a little fast than the adaptive delay, as the first night's watcher does. On walk-backs and pauses it is level with or better than
both on the links up to 150 ms each way and the uneven links (on the uneven links 0.58 to 0.64
fewer excess stand-stills a walk than the adaptive delay), and the best of the three at doors; the
exceptions are named there. On that night its clock was more than a frame behind in some walks on
the uneven links, as the other two arms' was; the operator accepted that too ("Switch it on
first, then fix the clock", harness spec `wr261204-y8`, amended 2026-12-21). The clock's fix is
the offset of "The server clock: write stamps, `Delta` and the offset":
every update's write stamp bounds it, and it holds the best of `OFFSET_HOLD_WINDOW_MS` (60 s) at
the midpoint with the best of 17 s. Replayed over that night's message logs it is within a frame
in every frame of every walk (`docs/remote-timeline.md`, "The clock's offset: every update's
stamp, and the 60 s best"). The rig differs from the design's
modelled figures on stand-stills and recoils by at most 1.32 times. Event stamps are no clock samples because their lateness
beside the tick rows' is unmeasured, and one late event would move every remote.

An event's steps are placed by their slots, not by the event's distance, because a slot can lie
up to 550 ms ahead of the server's present: placed by distance, a remote jumps ahead of its own
timeline and stands until the timeline reaches it. Replayed offline over the 80 ms night's walks
(`docs/remote-timeline.md`, "An event's steps placed by their slots: the 80 ms night replayed"),
no walk with a turn or switch on the uneven links has a stand over 450 ms where 36 of 880 have
one placed by distance, and 45 fewer have a placed step. It costs a walk-back: 3 of the 880 gain
a recoil at the stop of 10.6 to 22.4 px, which takes the replay's `recoils_3px` on the uneven
links from 0.28 to 0.37 a 100 events at 60 Hz and from 0.00 to 0.19 at 30 Hz, and the replay's
ranking of candidate values under ruling M11 refuses a value that raises that figure. The
release to rest is 2.0 to 15.0 ms later on the walk with a turn and 40.8 ms later on the switch
at 60 Hz on 20 to 140 ms (20 walks). The rule is taken on that trade, 36 stands over 450 ms
against 3 recoils, which the harness residual that asked for the rule records: M11 ranks pauses
beside walk-backs.
That is a replay fitted to the rule it replaces, not a night: no rig night has run on this rule.
A remote that has left keeps the distance rule, so that it does not linger to walk to a door.

The zone change is on the timeline because the server moves a walker's row into the door's zone
when it accepts the door step, up to 150 ms before the step's slot starts and a step more before
it ends, while the watcher draws about a step behind. A remote placed or dropped on receipt
vanishes more than a tile before the door and appears at the doorway early and waits; ruling M11
ranks walk-backs and pauses first (`docs/remote-timeline.md`, "A door crossing on a watcher's
screen").

The leave event exists because a delete carries no server stamp (SDK 2.16.1 delivers another
client's transaction with no timestamp), so without it a departure that is no warp can only be
dated by the watcher's own clock at the frame that misses the row. The operator chose the event
(decision issue <https://github.com/mdrewt/monster-realm/issues/1056>: "Publish a leave event
from the server when a character leaves a zone other than by a door"). It is a `MoveEventKind`
variant and not a table of its own, so it rides the zone's existing event subscription and
reaches the watcher in the feed, in order with the character's rows and moves. Its tile, facing
and seq are read from the `character` row, never from the private walk state, so it names
nothing the zone's subscribers were not already sent; the time of the departure is the one new
fact. It is no change of input, and it spends no event token: a character publishes one each time it is taken out of a zone, and each of
those costs its player a join, a lost battle or an account.

The confirmation night (`docs/remote-timeline.md`, "The confirmation night": run
`20261221T172813-adf269f2`, the build with the zone change on the timeline and the clock's offset
above, paired walk for walk with the A/B night's watcher at head) held each bound set for it.
The clock is within a frame in every frame of 9,170 walks read from the watcher's own frames,
where 58 of the A/B night's were beyond it; the crowd's cells record no frame of the watcher's,
and their clock is within a frame by a replay of their message logs. No comparison of excess
stand-stills and recoils is worse (the smallest Holm-adjusted p is 0.6324). None of the 672
door-row walks with a last frame ends off the door tile on the watcher's screen, where 567 did.
The door walk's stand on its arrival tile exceeds the walker's own by less than 50 ms in 200 of
200 walks on each even link and rate, where it did in none. The first pixel's paired interval
has a lower end of at most 0.2 ms against a bound of 5 ms with the door rows left out, as the
operator ruled it is read (decision issue
<https://github.com/mdrewt/monster-realm/issues/1061>): the door walk's own first pixel is 183.6
to 239.5 ms later a pool of links, which that ruling attributes to the walker being first drawn
when its door step ends. The night's costs are on record there: the compressed-move bound (B6)
is not met in six cells at 60 Hz, one of which the A/B night's watcher met; the door walk on the
uneven links at 60 Hz draws 2.79 points more of its moves compressed; and after a delay switch
the clock is back within a frame at 17.1 s at the latest, where the A/B night's was by 16.1 s.

**Consequences.** The leave event appended a variant to a type a public table carries, which breaks
the wire-contract entries that hold the type, 13 and 14, so the oldest served protocol has to be
above both, as it is at 17, the protocol's number too ("Movement is public; only the input guard
and the walk state are private"). A leave event that does not reach the watcher leaves the
delete-only date: one whose `zone_id` is not the drawn zone is not read, and a watcher restarted
because its feed lost the items it had read does not read the event either. An NPC's character
removed by a content sync
publishes no leave event. More than 32 later events, or more than 64 later departures, before the
next frame lose a departed remote's walk to the door: it is then dropped at the server time. The
three constants (2 steps, 4 steps, 64 feeds) are bounds against a wrong stamp or an unbounded store,
not tuned values.

**Its values.** The watcher draws with an 80 ms flat buffer and `compress` 0.9 (`WATCHER_VALUES`:
the share of its duration a late move is drawn over, and the bounds of the render clock's rate).
A candidate value is scored by replaying a recorded night through the watcher (`just net-replay`)
and ranked by ruling M11; one above the night's values on walk-backs or excess stand-stills in any
pool of links, by any amount, is refused. Both nights the replay scored ran a 20 ms buffer.
Replayed, a buffer of 80 to 160 ms is refused on neither and 40 and 60 ms on both; 100 ms is the
first of them on the confirmation night, for a remote that starts about 79 ms later on every link. The operator
ruled 80 ms (decision issue <https://github.com/mdrewt/monster-realm/issues/1068>,
answering "80 ms: +58 ms start; a smaller gain on the uneven links"): on the confirmation night's
replay the c250 link's recoils are 7.4 per 100 events at 60 Hz and 3.6 at 30 Hz where 20 ms drew
19.4 and 15.8, its overshoot share 0.204 and 0.088 where 20 ms drew 0.412 and 0.252, the uneven
links' excess stand-stills 0.044 and 0.087 a walk where 20 ms drew 0.046 and 0.107, and a remote
starts 58 ms later on every link. A night on the build with 80 ms
(`docs/remote-timeline.md`, "The 80 ms buffer": run `20261222T203802-f58cec62`, paired walk for
walk with the confirmation night, whose build also lacks the server's leave event and the other
changes merged between the two) held each bound set for it. No comparison of excess stand-stills and recoils is worse (every
Holm-adjusted p is 1.0000), and with 250 ms each way recoils are 10.38 and 12.18 per 100 stops
lower at 60 and 30 Hz. The first pixel's paired interval has a lower end of at most 59.7 ms
against a bound of 65 ms (58.8 ms with the door rows left out). The door bounds (y9.1, y9.2) and
the clock's bound (y9.10) hold. On the rows the replay rebuilds, the night recorded the c250
link's recoils at 7.0 and 4.8 per 100 events (the confirmation night 18.4 and 16.2) and its
overshoot share at 0.204 and 0.104 (0.412 and 0.260), the uneven links' excess stand-stills at
0.048 and 0.074 a walk (0.046 and 0.106), and a remote's start 57.7 ms later at the mean of the
pools and rates. Its costs, on record there: a remote's first pixel is 58.1 to 60.5 ms later
on every pool of links. Outside the comparisons the night is judged on, with 250 ms each way,
a walk with a turn's longest stand is 44.8 and 20.5 ms longer at the mean and is over 450 ms (a
line drawn after the figures were seen) in 27 and 37 of 200 walks at 60 and 30 Hz, where the
confirmation night has 0 and 13; on the link of 20 to 140 ms it is over 450 ms in 11 and 18
(the confirmation night 1 and 1), each of them a walk in which the watcher also places the
walker. No comparison the night is judged on reads how long a stand lasts, so the fewer
walk-backs and the longer stand at a turn, the two kinds ruling M11 ranks first, are not weighed
against each other by it. Each night's walks replayed at the other buffer have the longer
stands at 80 ms, on 20 to 140 ms less firmly (the replay draws more placed steps there than
either night recorded). The operator, shown the longer stands, kept 80 ms (decision issue
<https://github.com/mdrewt/monster-realm/issues/1078>: "Keep 80 ms and merge"). On the even
links at 30 Hz the watcher places the walker in
71 of 360 walks of the door and encounter rows, where the confirmation night has none, and 1.65
points more of a walk's straight moves are drawn compressed. The compressed-move bound (B6) is
not met in eight cells, five of which the confirmation night met. A build with another buffer
is measured by a night against `20261222T203802-f58cec62` before it merges. No `compress`
candidate is taken from a replay: at 1 the render clock has no rate left to
close a gap to its target with, and a replay starts a clock at each walk
(`docs/remote-timeline.md`, "The replay and the candidate values").

**Rules out.** A value of `WATCHER_VALUES` changed without the replay's ranking on a recorded
night and a night on the build after it; a second implied tile; placing or dropping a watched remote on receipt of its zone
change; drawing an implied step from a row that is not held, after a
turn, off a warp tile or onto a tile that is not walkable; sampling the clock from `move_event`
stamps; reading a wall clock or the store inside `remoteTimeline.ts`; a millisecond bound on drawn
motion asserted in a browser test; a second renderer of remotes, or a flag that selects one.

The module's rules: `docs/remote-timeline.md` "The watcher"; its rows on a link: "The overnight
run", "The A/B night: three renderers on the rig's rows" and "The confirmation night"; its values: "The replay and the candidate values"; what is not measured: "Not measured"; the wiring: `ARCHITECTURE.md`
"Rendering".

## The overnight experiment's only record is a run directory outside the repository

**Decision.** `scripts/net-experiment/` runs the experiment unattended (`docs/net-experiment.md`).
Its record is `~/mr-experiments/<run-id>/`: per-walk rows, per-frame recordings, B's decoded
WebSocket log, a schema, a manifest and the night's record of its figures beside their bounds; the
repository gets derived tables only. A night measures the one build it runs on, the checkout's,
checked by each page's build stamp, and is compared with an earlier night by walking that night's
plans and measuring its recorded frames again (`--against`). Cells run in parallel
lanes, each with its own CPUs, browsers, vite server, replay link and database, at a lane count a
calibration admits against tolerances fixed before any run. A lane's cells run one at a time on
the lane's database, each cell's publish clearing it, and the runner publishes as an identity its
own host issues, in a CLI config of the run's. A walk is the same walk on every
night: its key phases and release point come from seeds of its row, link, rate and index, and its
stall is fixed by its row. The first
night's choice of percentile is under "The server clock: write stamps, `Delta` and the offset".

**Why.** Per-walk rows and exact paired counts do not fit the observability stack, whose ingest
keeps allow-listed attributes under a cardinality budget; Prometheus is the machine's context,
never the record, and browser telemetry is off in rig pages. Another commit is a whole other
client and module, which no rewrite of one file reproduces, so a night measures one build and
two builds are two nights; the earlier night's frames are measured again so that a change to a
measure is not read as a change of the build. A build carries no hook for the rig, so what B
receives is logged from the link outside the page. CPU contention
reads as stand-stills, recoils and link jitter, and lanes sharing a database would feed each
other's server-clock samples. The host reports metrics for every database it has run, deleted
ones too, so a database a cell grew every scrape all night (about 0.6 MB a cell, 6.3 GB of the
first night's 8.1 GB); a cleared publish keeps the lane's database and starts its log afresh. The
operator's login is a token of the login service, which a fresh host may reject once the
service's keys change.

**Rules out.** A `VITE_*` percentile switch or any runtime knob for it in the client; serving
another build by rewriting a source file; widening the ingest allowlist or recording rows through
Prometheus or browser telemetry; running more cells at once than the calibration admits; two
cells on one database at once, or a database a cell; publishing with the operator's login.

## Integer pixel scaling

**Decision.** The renderer chooses an integer device scale (source pixels to device pixels) from
a target visible tile count, and runs Pixi at the display's device-pixel ratio, so the CSS stage
scale is that integer divided by the ratio and is fractional whenever the ratio is not 1. When the
map is smaller than the viewport, the camera centres it. Terrain chunk textures bake at resolution
1 with nearest sampling at every device scale. The integer device scale upsamples each texel to a
whole number of device pixels, so a device-scale change re-bakes nothing; a context restore still
re-bakes.

**Why.** Non-integer scaling blurs or shimmers pixel art. A chunk baked at the device scale costs
the scale squared times one baked at resolution 1, which costs 4 KB per tile: 36 times as much at
device scale 6, the scale a full-screen 4K window gets.

**Rules out.** Fractional device scales; fitting the map by stretching; baking terrain at the
device scale, or re-baking it when the device scale changes.

The viewport's scale choice and the chunk bake: `ARCHITECTURE.md` "Rendering".

## Evolution graph and the auto-evolve rule

**Decision.** Evolution is a graph of authored edges. Each edge carries a durable, never-reused id
and AND-combined requirements: a minimum level, per-affinity essence amounts, and optional Trust,
Quality-Time and Nutrition thresholds. Every edge advances species tier by exactly one. One shared
game-core query decides eligibility. After any write that can change eligibility, the server
evolves a monster automatically only when exactly one edge is eligible, and repeats against the
new species, up to a fixed chain cap. With zero or several eligible edges it does nothing, and
the player chooses; the server then looks up the one edge matching both endpoints. Each applied
evolution queues a reveal that only the owner reads.

**Why.** Automatic evolution is convenient, but when a monster qualifies for two branches at once,
picking for the player would silently close off the other branch. Content should keep requirements
different enough that this is rare.

**Rules out.** First-match auto-evolution; evolving along an edge the client names without an
endpoint check; reusing or renumbering an edge id; publishing evolution history to other players.

The edge table, the query, the chain and the reveal queue: `ARCHITECTURE.md` "Battles, trades and
the rest", Evolution.

## Recruiting a wild monster

**Decision.** A successful recruit rebuilds the exact wild individual from its private
individuality seed, at full HP, and takes the wild off the board. Recruiting the last conscious
wild wins the battle for the player, as a knockout would. A recruited wild is not a knockout, so it
earns no battle XP.

**Why.** Rebuilding from the stored seed means the monster the player caught is the one they fought
— same IVs and nature — and keeping the seed server-side means no client can inspect a wild's
genes before deciding to catch it.

**Rules out.** Re-rolling the individual at catch time; exposing wild genes to the client.

The seed rows and the recruit hook: `ARCHITECTURE.md` "Battles, trades and the rest", PvE, and
"Schema and privacy model", Tactical battles.

## Trading resets the bond, not the monster

**Decision.** A trade resets each transferred monster's seven Trust and Quality-Time counters to
`0`, through one game-core rule that the server copies the columns through; the server never zeroes
them itself. Level, species, nickname, IVs, EVs, nature, XP and the eight essence pools transfer
unchanged. The public Trust and Quality-Time tiers re-derive from the reset counters (Neutral and
0), while the evolution tier carries over. The guest-claim identity re-key is the same trainer
under a new identity and does not reset the bond.

**Why.** Trust and Quality-Time measure the relationship with the current trainer; essence is the
monster's own. Unfavorable trust resets with the rest — a faint history is also a relationship
with the old trainer — so a round trip through a second account clears a Hostile tier; that is
the accepted price of the rule. See <https://github.com/mdrewt/monster-realm/issues/479>.

**Rules out.** Halving or otherwise taxing essence on trade; carrying the bond across owners;
re-implementing the zeroing in the reducer or in TypeScript; resetting on the guest-claim re-key.

The swap, the seven columns and the rule: `ARCHITECTURE.md` "Battles, trades and the rest", Trade
sessions.

## Trade sessions open face to face, one per pair, and are never one-sided

**Decision.** A trade is a session that two players open face to face (the client offers it only
toward a player on the tile the opener faces, or on the opener's own tile when nothing is in front,
and the server refuses a partner out of interact range) and then edit, confirm or cancel from
Social › Trades. Each side offers any mix of monsters, items and currency. Two players share at
most one session, whichever of them opened it, and a player may have at most four sessions they
opened; sessions others opened with them never count. A confirmed side cannot edit (cancelling is
the way out), and a confirm names the session revision it reviewed: every accepted edit advances
the revision and clears both confirms. A confirm is refused when either offer is empty or when
the side would own no monster afterwards, and no other soft-lock check exists. A player in an
ongoing battle can neither open nor confirm a trade, and no trade completes while either side is in
one; editing and cancelling stay allowed. The other side's battle is never told: an open with a
player in a battle succeeds, and so does a confirm it holds up, which records the caller's side and
clears the other's. A received monster takes the receiver's lowest free party slot, else Storage;
the receiver's party size never refuses a trade.

**Why.** The operator's trade-scope ruling (monster-realm #585): all three asset classes,
face-to-face initiation, one active trade per pair, no one-sided gifts, simple soft-lock guards
("90% of cases with 0 false positives" beats a frustrating 95%), arrival in the party else
Storage. Counting only the sessions a player opened stops sockpuppets from locking someone out
of trading, and never reading the partner's count keeps the cap from answering questions about
them. The revision makes "each side confirms what it saw" hold under concurrent edits. A battle's
end reads the party as stored, so a healthy monster arriving during the battle would spare its
receiver the whiteout; battles are private, so the partner's is never an answer.

**Rules out.** Opening a trade remotely; two sessions between the same players; a cap that
counts sessions others opened or reads the partner's count; gifts; soft-lock heuristics beyond
the last-monster count; refusing a trade because the receiver's party is full; refusing an open, or
answering a confirm with an error, because the partner is in a battle; a separate execute reducer;
a confirm that names no revision.

The session row, the open cap and the side and arrival rules: `ARCHITECTURE.md` "Battles, trades
and the rest", Trade sessions.

## Economy: bounded balances, headroom before transfer

**Decision.** Currency is a private `u64` balance capped at 999 999 999, and every payment and
every charge goes through one grant and one spend helper. Item stacks cap at 9999. The confirm
that executes a trade session checks receiver headroom first, and the swap applies debits before
credits, so a trade either happens completely or not at all. Escrow is a guard, not a hold:
a guarded asset cannot be spent, sold or evolved. A trade session locks at confirm: a side's
monsters, items and currency are guarded only while that side is confirmed. The shared guards count
confirmed session sides alone. An unconfirmed side locks nothing beyond exclusivity
(a monster sits in one trade at a time), so each confirm first compares every offered monster with
its private review snapshot and, on a difference, refreshes it and clears both confirms instead of
confirming; the confirm that completes the pair re-runs the full side check for BOTH sides on live
rows before anything moves. A failure on the other side clears that side's confirm and tells the
caller nothing more. Each side names only its own assets: no trade reducer acts on an argument
naming the other player's. The client carries currency as `bigint` from the store row to the
reducer argument.

**Why.** Reducers run serially, so check-then-write in one reducer is atomic, and escrow rows would
just be a second source of truth. `u64` balances exceed JavaScript's safe integers, so `Number()`
parsing would corrupt large amounts.

**Rules out.** Physical escrow rows; credit-then-debit ordering; parsing currency with
`Number`/`parseInt`.

The wallet, the caps, the swap order, the guards and the snapshot: `ARCHITECTURE.md` "Battles,
trades and the rest", Trading, Trade sessions, and Raising and economy.

## Healing is free, and quests are the recruit loop's faucet

**Decision.** Every shipped heal location charges nothing: no currency cost, no cost item,
no cost quantity. The heal charges whatever a heal location names, so the price is data and
the shipped data names none. A successful recruit pays no currency; wilds knocked out earlier
in the same battle still pay their battle reward, so a battle against a lone wild that ends
in a recruit pays nothing. Quest rewards are the faucet for recruit-heavy play: one quest
ships, its currency reward is content, and the server credits exactly what the content names,
once. With a full party, recruit-heavy play in zone 0 buys a Lure Berry within a fixed battle
budget. `docs/economy-tuning.md` holds the reasoning and says where each number lives.

**Why.** The economy is not a major part of the game (operator's balance stance): items,
prices and rewards are tuned as for a single-player game, and every number must feel fair to
one player with nobody to trade with. A heal charge is then a sink against one player's faucet
and it taxes losing. A recruit pays nothing because the monster is the reward (operator ruling,
<https://github.com/mdrewt/monster-realm/issues/587>), so a player who mostly recruits has less
battle income than one who mostly fights; a quest pays for play that is not knocking wilds out. A
wild pack is clamped to the conscious monsters in the party, so a small party earns less from
recruit-heavy play and a one-monster party meets only lone wilds. No mechanic consumes a monster
(there is no monster sink).

**Rules out.** Charging currency or an item to heal as a currency sink; paying currency for a
successful recruit; restating prices, rewards or battle budgets in prose docs; raising battle
payouts, cutting shop prices or raising the sell price's fraction of the buy price to fund
recruit-heavy play. A heal charge, a recruit payout or a monster sink changes the reasoning, so it
changes the worksheet and this entry together.

## Battle lifecycle and PvP

**Decision.** The battle table is private; participants read it through an owner-scoped
view. Everything a battle must block checks both battle roles through the shared guards: a
per-player predicate (movement, guest claims, opening and confirming a trade, and the other player
actions), or, for evolution, a per-monster one; a trade side's offered monsters are asked that one
too. A battle start keeps what each battler has accepted, in its
private walk state and sequence guard, and sets a lock allowance of `MAX_INPUTS_IN_FLIGHT` minus
the moves the battler has accepted that begin after the start, never below 0
(`game_core::lock_allowance`). During the battle `enqueue_move` admits that many more inputs, each
taking one, and refuses the rest. The walk the battler accepted before the start is played out by
its slots, warps included, and a battler's step starts no wild battle. So a battler moves at most
`MAX_INPUTS_IN_FLIGHT` tiles after the start; the whiteout's relocation at a battle's end is not
one of those tiles (see the next entry). Accepting a challenge opens a tactical battle: secret queue rows under
a 30 s window each time the battle waits on a unit, forfeit on the fourth auto-pass or the last
connection closing. Challenges expire after 120 s. Only battles between two distinct real players
change the public rating (Elo from 1000, no floor). When an identity's last connection closes,
its live trades, PvP battles, wild battles and challenges are resolved. Ranked PvP requires both
players to hold an account, but this is inactive until a real OIDC issuer is configured.

**Why.** Every blocking rule reads the same guards, so PvE and PvP cannot drift apart. Disconnect
handling keys on the *last* connection, so a second tab or an overlapping reconnect cannot forfeit
the player's battle. A client has up to `MAX_INPUTS_IN_FLIGHT` inputs sent and unanswered
when it learns of the battle; letting those finish keeps the walker's own screen from being pulled
back by steps the server took away. The allowance, set by the server from the moves it has
accepted, bounds what a stale or hostile client can add; the server does not rely on a client-sent
cancel of pre-battle movement.

**Rules out.** Per-call-site battle checks; forfeiting on any single socket close; rating practice
or wild battles; dropping the accepted moves at a battle start; an unbounded or client-stated
allowance; an allowance recomputed from the accepted moves during the battle (it is set once at
the start, counts down, and is cleared when a whiteout relocates the character); relying on a
client message to end pre-battle movement.

The guards, the disconnect sweep and the 1v1 tables no live path writes: `ARCHITECTURE.md`
"server-module: the authority" ("Lifecycle"; "Battles, trades and the rest", PvE and PvP).

## A fainted party whites out: a free heal, and a relocation only the tick applies

**Decision.** When a battle finishes, each player whose stored party holds no conscious monster is
healed in full and sent to a heal location: the one with the lowest id in the character's zone,
else the lowest id in any zone, else the world spawn. The trigger is the party's state, whatever
the battle's kind, its outcome or the way it closed. The finish heals and stores the destination
in the private `move_intent` row; it moves no character. The zone's next tick applies the
relocation ahead of everything else it does for the character, clearing the lock allowance (no
slot is left ahead), and a character
deleted before that tick while its account lives on has the destination saved as its
`last_position`. The whiteout charges nothing, neither reads nor starts the heal cooldown, and
carries no penalty; no penalty is a default (`decision-defaulted:whiteout-penalty=none`) the
operator may overrule. The finish records, on the battle's private tactical row, the zone of the
destination for each side it whited out; each participant reads only the column of the side they
hold, and from that column alone the client's results panel says the player whited out and names
the zone.

**Why.** The operator asked for a whiteout, a return to the healer, after a lost battle. The party
is the trigger because it is the state that needs one: a party with nothing standing is refused
every wild battle until the player heals it or changes it. The tick stays the only writer of
position and published ack, so a client never receives the jump without the ack that goes with
it, and a step accepted before the battle cannot land after the jump. The
destination is computed from content at the finish, so no home healer is stored, migrated,
exported or erased per player. Healing is free at every shipped heal location, so the whiteout
saves a walk and the heal's cooldown and nothing else; a player can lose on purpose to travel to
the healer, which the no-penalty default accepts.

The signal is a fact about one battle's finish, so it sits on that battle's row and a later battle
cannot show an earlier one's. The finish already writes that row, so the signal costs no new table:
no lifecycle entry, deletion step, claim re-key, export decision, view or subscription. The outcome
cannot stand in for it, because the trigger is the stored party: a winner can be whited out after a
double KO, and a loser with a conscious benched monster is not. Whether the other player's stored
party has nothing standing is not match state (the party holds monsters that did not fight), so the
view clears the other side's column. The price is that columns appended to a view an older
wire-contract entry holds raise the oldest served protocol, which a new table would not have;
nothing is deployed.

**Rules out.** Moving a character from the finish; a relocation applied anywhere but in the tick;
a trigger keyed on the battle's kind or outcome; a stored home healer per player; a penalty
without an operator ruling; inferring a whiteout on the client from the outcome or from party HP;
an event table for the signal (a subscribable one is public, it stores nothing for a view to
serve to one participant, and a reconnecting client misses it); a whiteout column the other
participant can read; a column for it on the public `character` row.

The request, the tick's arm and the saved position: `ARCHITECTURE.md` "Movement".

## Queued actions halt-and-return; the idle clock resets on every accepted submit

**Decision.** At pop, the first queued entry that fails its pop-time check and every later one
are wasted: never executed, no AP charged, never retried, visible only as a `PlanHalted` event
naming the unit, the index and the failure kind. Control returns live to a player-owned conscious
unit with at least the cheapest action's AP (2), else the turn ends committed. The idle clock runs
only while the battle waits on a player's unit; each accepted submit for it closes the window, and
re-entering the wait opens a fresh full one after the capped presentation pad. A live submit whose
first entry fails is refused and changes nothing, clock included. PvP-ruleset expiry auto-passes
without Guard and the 4th strike against one side forfeits; wild expiry auto-flees. The planner,
inventory, recruit headroom and Item/Recruit/Flee resolution reach the executor only through one
hooks trait; a hook may add only recruit, award and status events and never decides the outcome
(the terminal sweep does; a flee is `Fled` whatever the hook did).

**Why.** Paying AP for a non-event reads as economy theft, the most-resented pattern in the
reception corpus; halting means nothing executes from a board the plan did not assume. The
clock takes the "resets the moment they submit" ruling (D583.2) literally; refusing a submit
that executes nothing stops zero-cost resubmits refilling the clock forever. The executor knows
no inventory, recruit or planner rule: each arrives through a hook the server implements over
game-core, so the turn order and the AP accounting stay in one place.

**Rules out.** Charging the first invalid entry's nominal AP (design §12 Q2's alternative); a
cumulative per-unit-turn clock (§12 Q1's); skipping past an invalid entry (conditional scripting);
trusting a client-sent tile (a Skill re-aims at its bound unit, a Move re-paths); wiring a rule
into the executor except through the hooks. Accepted reveals: the halt's failure kind names why the
first discarded entry failed, and `QueueVoided` shows that a plan existed.

The gate, the clock and the hooks: `ARCHITECTURE.md` "game-core: the rule layer", Tactical engine.

## Tactical settlement derives the reward ledger from the transcript

**Decision.** A tactical battle's rewards (design §7) are settled once, at its finish, by folding
the persisted battle-event transcript into game-core's reward rules: each knockout is credited
to the attacker of the last opposite-side hit on the victim, against the final board with the
units not yet fallen restored. The payout goes through the same per-monster credit as every
other battle reward, over the whole conscious party, and is shown as award lines appended after
the battle's end. The win-only credits (daily trust-favorable, Quality Time, the evolution check)
need a defeated wild, so a recruit-only win pays nothing. The battle summary is one row per battle,
inserted when play starts and accumulated every step. One anchor, one payout path.

**Why.** Nothing in game-core calls the KO hook, and the shell sees the board only between
transactions, so the KO moment is observable only through the transcript; consciousness is
monotone in P1 (no heal or revive), which makes the reconstruction exact. Reusing the per-monster
credit keeps one write-back funnel and the carried trust/Quality-Time scope. The summary's
windows-per-unit-turn and pre-queued/live counts are not derivable from events, so they accumulate
per step. A 1v1 turn on a tactical anchor would pay twice.

**Rules out.** A second ledger store or a per-KO reward write mid-battle; recomputing the killer or
the split on the client (it renders the award lines as they are); a headroom check for recruits (no
monster-storage rule exists; the predicate is "the unit has an owner"); paying the win credits on a
recruit-only win. Moving the fold and the attribution into game-core's reward rules is due with the
first slice that adds a heal or revive.

The fold, the credit and the summary row: `ARCHITECTURE.md` "Schema and privacy model", Tactical
battles.

## Tactical rule conventions carried from bt-2

**Decision.** In a wild battle side A is the player: only it is player-owned and it holds round-1
tie priority. Both coins, the round-1 PvP priority coin and the adjudication coin, read the low bit
of a `splitmix64` draw, with 0 → A. Practice runs the PvP ruleset through one mapping from the
battle kind. A wild mutual wipe is a loss for the player, by fixed order. Every target of an attack
draws an accuracy then a variance roll, hit or miss. Flank is judged on the board captured before
the attack. Freeze thaw rolls come off the battle's one roll stream. The wild round cap fires on
`round >= cap`. First-Stand clears when it saves the unit, as well as at its first TurnStart.

**Why.** Each looks arbitrary in the code and is easy to flip, but the executor builds on them (who
is player-owned decides who may use an item, recruit, flee or run a clock). Every roll comes off
one counter, so one added or skipped draw moves every later roll of the battle.

**Rules out.** A round-1 coin in a wild battle; matching on the PvP battle kind alone, which runs
Practice as PvE; adjudicating a wild mutual wipe, or a draw outcome (the outcome type gains no
variant); one roll shared by an attack's targets, or no variance draw on a miss; flank re-read
after an earlier KO in the same AoE; a second RNG stream for status rolls; `round == cap` (the
spec's wording); a First-Stand that survives its own save.

Where each convention lives: `ARCHITECTURE.md` "game-core: the rule layer", Tactical engine.

## Wild AI plans are a pure function of the public board

**Decision.** The wild planner takes no RNG or seed parameter. It reads a private view of the
board with no seed, roll counter or budget field, and costs every candidate plan from a fresh turn
budget, never the unit's stored one. The executor hands it the public view (seed and roll counter
zeroed), halts any entry but Move, Skill or EndTurn as a bad shape, and runs every entry, the
trailing EndTurn included, through the same pop-time check as a player plan. The planner therefore
calls the gate's path search, target, disengage, stride and validity rules and restates no rule. A
stance that needs randomness must move it into server-pushed battle events. The planner's signature
forbids the parameter and the view keeps the seed and roll counter out by structure; the view's
units still expose a budget, so tests are what catch a regression there.

**Why.** Design §4.2 has the client compute each intent chip with the same wasm `plan` on the
shared provisional board, so chips and forecasts never contradict each other. That board has no
seed and shows stored budgets, while the server plans just after `turn_start` refreshes the wild's;
reading neither keeps chip and execution equal on an unchanged board. A refused entry halts the
wild's plan at `PlanHalted`, as it would a player's; with no player to return control to, the
wild's turn ends.

**Rules out.** A seed or RNG parameter; reading the seed, the roll counter or the unit's stored
budget; a hidden PRNG; a TypeScript planner; range, cost or stride math re-implemented in the
planner.

The planner's inputs and the checks that hold them: `ARCHITECTURE.md` "game-core: the rule layer",
Tactical engine.

## Accounts, guest identity and the claim flow

**Decision.** Anonymous play is first-class: every connection gets an identity, and the module never
rejects a connection for having no account. A world whose access rule is not open still refuses an
identity it has not admitted, account or not, and on a build that enforces ownership an anonymous
connection that holds no entitlement is accepted but refused by every reducer a player plays
through. An account row is created only for a token from an issuer on the build's own login-issuer
list and for this game's audience: an unrecognised issuer falls back to anonymous play, and an
allowed issuer with the wrong audience is disconnected. An account holds no PII; the identity, a
function of issuer and subject, keys everything. A guest moves its progress to an account with a
256-bit claim code the browser mints and registers before it redirects to sign-in. After sign-in the
account completes the claim, which runs every caller-state guard before it looks the code up, then
moves the guest's persistent game data onto the account (the retired guest keeps a tombstone of its
dialogue state), and erases instead of moving the guest's export bundles and its world rows; its
finished battles' tactical rows are erased, and its side of each kept battle record becomes the
tombstone identity. The destination must own no game data, which holds because the client claims
before it joins. A guest that holds its starter marker and owns no monster cannot be claimed (the
starter entry below gives the reason). A claim expires after 15 minutes.

**Why.** The server never generates the secret, so its strength does not depend on the server's RNG.
Checking caller state before resolving the code means the reducer cannot be used to test whether a
code exists; malformed and already-used codes return the same error. Registering the code before the
redirect is what lets the claim survive the round trip to the identity provider. A finished battle
is history shared with an opponent, not progress, and the guest identity retires at the claim.
Nothing else reliably removes what names it: every sweep and the 24 h GC keep the battle summary
(only its cap reaper deletes rows, oldest first, once 100,000 newer rows exist), a wild or practice
anchor is swept only on its own player's next battle, and a PvP anchor waits on the opponent's next
battle in the same role.

**Rules out.** Server-minted claim codes; storing email or JWT subjects; rejecting a connection for
being anonymous; widening the audience allowlist to more than this game's client; re-keying battle
rows onto the claiming account (a re-key helper per tactical table, to carry history that only
telemetry reads).

The issuer lists, the claim's guards and what it moves or erases: `ARCHITECTURE.md` "Accounts
lifecycle", Signing in and Claiming guest progress.

## The starter is a once-per-identity grant recorded by a marker; ownership is never the test

**Decision.** A first join grants the starter monster and the starter kit, once per identity while
its marker stands: a character owner's unbind erases the marker with the character, and the join
after it is a first join again ("One character per account in a world: a check under a handle
another identity holds moves the character"). The
kit is content, checked at publish, and its items are ordinary items: they can be traded and sold.
The join shows no notice for the kit, because the wallet readout and the Bag already show it. The
grant is recorded by a marker flag in the owner's private dialogue state, set in the same
transaction as the kit. A set marker grants nothing, whatever the identity owns; an unset marker
grants the kit, and the monster too unless the identity already owns one. The kit is granted whole
or not at all: a kit that would exceed a stack or balance cap is skipped with a log line, leaving
the marker unset so the next join tries again, and a kit that fails to load refuses the join before
anything is written. The marker's flag namespace is reserved for the server, and content may not
name a flag in it. The guest claim moves the guest's dialogue state to the account and leaves the
retired guest a tombstone: its reserved flags except the kept profile name, the marker, and a copy
of its done quests. The claim refuses a guest that holds the marker and owns no monster, whatever
else that guest holds: the account keeps its one claim, and its own first join grants it the
starter.

**Why.** The player row is deleted when an identity's last session ends, so the next join re-runs
the grant check; a rule that reads ownership re-grants a starter (with fresh hidden IVs) to any
identity that reaches zero monsters. The guest claim is such a path: it moves every monster to the
account while the retired guest token can still join. The marker lives in the dialogue state rather
than a new table because that row is already private, re-keyed by the claim, erased by the deletion
cascade, counted as game data and part of the owner's export; a new table would need all of that
wiring again. The tombstone is the one place the claim copies instead of moving: without it the
retired guest would be granted a second starter and kit, and could redo a finished quest. A retired
guest that joins again holds the marker and no monster, and so would any guest a later loss mechanic
leaves without one. Claiming it would move the marker and no monster: the account's one claim would
be spent and no join would ever grant it a starter. Making the kit untradeable would need a new item
field and a trade rule, and would not stop one player farming throwaway identities on its own: each
fresh identity already gets a tradeable starter monster. How the official server keeps those payouts
from reaching a main identity is an open launch condition (`docs/economy-tuning.md`,
"Shared-economy caveat").

**Rules out.** Inferring "new player" from owned monsters, items or a wallet row. A re-grant for an
identity that holds the marker and owns no monster: a release or loss mechanic added later must
bring its own floor rule. Content (dialogue or quest) that tests, sets or clears a reserved flag.
Granting part of a kit, or clamping it at a cap. Completing a claim of a marked guest with no monster
and passing starter eligibility through it (clearing the marker on the account, or granting a
monster at the claim): the account's one claim would be spent on a guest with no monster to move,
the account would inherit that guest's done quests, and the claim would become a second grant path
beside the join. Narrowing the refusal to a guest that holds nothing but the tombstone: a guest that
starts a claim has joined, so it always holds a handle besides, and what strands the account is the
marker without a monster, whatever else comes with it. Accepted consequence: the retired guest's
tombstone (the reserved flags and quest ids, keyed by the retired guest identity) is not erased by
the claiming account's deletion cascade, which erases rows under the account's own identity. Also
accepted: whatever a refused guest holds stays under the guest identity, and reaches an account only
once that guest owns a monster again.

The kit file, the marker, the grant rule and the content lint: `ARCHITECTURE.md` "Accounts
lifecycle", The starter.

## A set profile name is kept in the owner's private dialogue state, and a join prefers it to the name it is offered

**Decision.** A rename writes the validated name to the public player row and keeps it as a reserved
flag, `sys:name:<name>`, in the owner's private dialogue state, replacing any name kept before. A
join names the player with the kept name; an identity that has set none is named what the join
offers, or `Player` when it offers nothing, which is what the shipped client does. The guest claim
moves the kept name to the account and leaves none on the retired guest's tombstone.

**Why.** The player row is deleted when an identity's last session ends, so a name stored only there
lasts one session: a player sets a name, reloads the page and is `Player` again. The kept name lives
beside the starter marker for the marker's reasons: that row is already private, moved by the claim
and by a character move, erased by the deletion cascade, counted as game data and part of its
owner's export, and content cannot name a reserved flag, so no dialogue or quest can read or rewrite
a name. A table of its own would repeat that wiring; a column on the handle row has it already, but
needs a schema migration for one short string per identity. The profile row is public and exists
only after a rated game; creating one at a rename would list every renamed player, offline ones
included, and put unranked players on the ladder. The join takes a name argument, and an empty one
offers none: the reducer's published signature is the same for every client built against it, and
the default name is the server's alone. The kept name is validated again when a join reads it, so a
row written outside a rename (owner SQL, or a name stored before the name rules tightened) cannot
put a refused name on the public row. The name leaves the tombstone because that row outlives the
claiming account's deletion.

**Rules out.** Keeping the name only on the player row. A public table or view that serves an
offline identity's name. A client-side default name, or a client that remembers the name and offers
it at join: two sources for one name. Treating a whitespace-only argument as no offer: it is an
invalid name and is refused, not trimmed into a default. Accepted consequence: an offered name is
ignored once a name is kept, so a tool that joins a renamed identity under another name must rename
it. Also accepted: a guest's kept name stays in its private row until a claim or a character move
takes it, because a guest has no deletion path; that includes a name a retired guest sets after its
claim. And the kept name is a string in a flag list, not a typed column: the name rules admit only
letters, numbers and spaces, which is what keeps it unambiguous there.

The flag, the join's precedence and the client's join call: `ARCHITECTURE.md` "Accounts lifecycle",
Profile name.

## A player's tag is a minted sequence value: private at rest, mirrored on the public player row while online

**Decision.** Names are free and not unique, so each identity gets a discriminator, shown as a tag
beside the name, that tells same-named players apart. A join finds the caller's private handle row
or mints one from a sequence, and copies the value onto the public player row it inserts (0 means no
tag). The value is never 0, never derived from the identity, never held by two identities at once
and never minted twice: a sequence only grows, so a deleted handle's value is not minted again. The
guest claim moves the handle with its value; a handle counts as game data, so an account that
already holds one cannot claim, and a claimed guest identity that joins again is minted a different
value. The deletion cascade erases the handle and zeroes the tag and the lead level on the surviving
player row. A mint the datastore refuses refuses the join before any presence row is written. The
player row's second public column is the stored level of the owner's lead party monster (0 with no
party), kept equal to it by every write that changes a monster's level or party slot. The client
keeps the tag apart from the name and formats it in one place. Three surfaces show it: the Social
screen's Players row, the incoming trade and challenge request banner, and the Trades-tab session
row; every other surface shows the name alone.

**Why.** The player row is deleted at every disconnect and is not re-keyed by the claim, so a value
stored only there would be re-minted each session. A public handle table would list every identity
that ever joined, offline ones included; the mirror shows a tag only while its owner is online.
Profile rows exist only after a first rated game. A sequence value needs no collision retry and
cannot be forged to match another player's; the accepted cost is that a tag reveals roughly how many
identities joined before it. Zeroing the mirror at deletion keeps the tombstoned row from being
linked back to a tag another player saw. The lead level is a stored column, not a view: another
player's monsters are private (their projection is read only through the owner's view), and a view
over monsters evaluated for each subscriber would be recomputed on every monster change. The tag
disambiguates where a player picks another player out of a list or answers a request from one; in a
battle and in the world the name alone reads as part of the game (the operator's ruling,
<https://github.com/mdrewt/monster-realm/issues/588>), so the tag is a display join and never part
of the stored name. The Players row is built from parts so the player-chosen name stays isolated in
its `<bdi>` and out of the catalog resolver; the one-line banner and session row are plain text, so
they take the catalog join.

**Rules out.** Enforced-unique names. Deriving the tag from the identity (it would change at the
claim, or collide after it). Storing the tag only on the player or profile row. A public handle
table or a view that serves another player's handle. Reissuing an erased value. Minting anywhere but
a join's success path (a refused or deletion-gated join mints nothing). Changing a monster's level
or party slot without refreshing the lead level: the column would stay stale until the owner's next
such write or join. Folding the tag into the client's stored name (every name-only surface would
show it), and building the tag text or the name-and-tag join by concatenation outside the one
formatting module. Accepted consequence: the `u32` sequence is one finite, shared resource (about
4.3 billion identities) that guests, who are never reaped, also draw from; once it is spent every
identity without a handle is refused at join. Also accepted: any client sees each online player's
lead level and its changes as they happen (reorders, boxing, level-ups), because the operator chose
the lead level for the Players row; bucketing the value is the remedy if a playtest finds that
matters. A tag tells identities apart, not people: anonymous identities cost nothing to mint. And
the tag links a claimed guest to its account for anyone who saw the guest's tag, which is the
ruling's intent; deletion zeroes the tag on the surviving row only, not in another player's memory
or screenshots.

The handle table, the lead-level writers and the client's formatter and surfaces: `ARCHITECTURE.md`
"Accounts lifecycle", Tags and lead level.

## Account deletion and data export

**Decision.** Every table is classified once in the schema's data-lifecycle manifest (erase,
anonymize, via a join, or not owned; a written basis; exportable or not), and a test holds the
manifest to the generated module definition's table set, so a missing or stale entry fails. Deletion
is a request the account can cancel during a 7-day grace period; then the cascade force-resolves
live interactions, forces ongoing battles naming the account to a terminal result, and erases or
anonymises per the manifest. A table that holds only what an anonymized row keeps, the leaderboard's
membership, is re-derived after the name is tombstoned, not overwritten. A deletion-pending caller
cannot open new commitments, while commitments that predate the request stay completable. An export
is written as private chunks the owner reads back; each live bundle has a unique creation stamp,
requests are admitted against a global live-row cap that is halved for callers without an account
and halved again for callers without a wallet, and a bundle is deleted within an hour of its 7-day
expiry.

**Why.** A new table must not silently keep personal data after a deletion, so its classification is
part of the schema. Blocking new commitments during the grace period stops a deleting account from
laundering assets to a confederate. The export caps and tiers bound storage abuse, with anonymous
identities limited before account holders. The starter kit's currency creates the wallet row at an
identity's first join, and only an identity with a player or account row can request an export, so
the no-wallet tier holds almost no caller and a join alone reaches the anonymous tier. The wallet
signal stays: any per-identity signal an anonymous identity can earn is cheap, and sign-in is the
fix. A configured real sign-in issuer (today the production issuer list holds a fail-closed
placeholder) is therefore a launch condition for the official server. Until then no caller has an
account, so no caller reaches the account holders' ceiling, and identities that each earn a wallet
row can keep the anonymous tier full: other players' export requests are refused for as long as
those identities keep re-exporting, and for up to the 7-day retention after they stop. The operator
accepted that exposure until launch (monster-realm#757).

**Export scope.** The export is for the data held about the person. Game state is included where a
query on existing tables provides it; it is assembled from the tables the game already keeps, and
nothing is stored for the export's sake. A row that only duplicates exported state, or exists only
between sessions, may stay out with its reason in the manifest's basis (the saved position is one).

**Rules out.** An unclassified table; deleting before the grace period ends; an export path any
other player can read; a table or column added only so the export can carry it.

The reducers, the reapers, the guard and the chunking: `ARCHITECTURE.md` "Accounts lifecycle",
Deletion and Export.

## Battles run on one engine at a time; the tactical cutover was a flip, not a toggle

**Decision.** Both live battle starts, a wild encounter and an accepted challenge, open a tactical
battle and nothing else. The module declares no 1v1 table, reducer or pick type, and tests over the
generated module definition hold that none is declared. What stays of the 1v1 engine is what a
production path calls: the server keeps the write-back, terminal-sweep, faint-penalty and disconnect
helpers the tactical settlement calls, and game-core's combat module keeps the types stored in the
battle anchor, the content rows, and the carried rules (the damage formula and accuracy check, the
type chart, lead selection, the status countdown, the XP rules, and the PvP forfeit and challenge
rules). A helper or rule only its own tests call is dead code, not a fallback engine, and is
removed with those tests; `docs/refactors/combat-carried-rules.md` records the values the removed
entry-ability and weather rules produced. The tactical engine calls a carried rule itself; where
the rule takes the 1v1 battle state, the engine states it once in its own module, pinned by tests
that hold literal expected values. A test of a removed rule goes with it, naming the removed
function or the surviving test of the rule it carried; a test that executes no product function is
no check and goes for that reason.

**Why.** Two engines reachable at once would need a per-battle discriminator in every guard,
settlement and client renderer, and a runtime toggle is exactly the surface a hostile client would
flip. One engine per path keeps the battle guards, the settlement funnel and the battle frame
single-sourced, and compiling the old engine through the flip let the client keep typechecking so
the purge could delete the client side first. A 1v1 rule no production path calls reads as a second
engine, and every change to a stored battle type has to carry it. The entry-ability and weather
functions took the 1v1 active-slot state, which the grid has no equivalent of, so a depth wave could
have used them only as a test oracle for one-line formulas. The wave states its rule on the tactical state
from the values its plan records, and the damage formula already carries the Rain and Sun modifier
through its weather parameter.

**Rules out.** A feature flag or config row selecting the engine; starting a tactical battle through
a dev-only reducer in any shipped build; a 1v1 table or reducer brought back as a fallback. In the
combat module: a 1v1 rule kept as the source for a later wave or as the expected value of a tactics
test; a second copy of a rule the engine can call; keeping a test that executes no product function
until a survivor is found for it.

The two writers and the combat module's callers: `ARCHITECTURE.md` "game-core: the rule layer" and
"server-module: the authority", Layout.

## Dev-only reducers never ship

**Decision.** A dev reducer compiles only behind a dev-reducer feature that is never in the default
build and that turns on anonymous join with it; a release feature together with a dev-reducer
feature does not compile, and the release recipe refuses an artefact that names a dev reducer or
whose profile compiles one. The playtest recipes check the *published* module's reducer list and
that the production client bundle holds no debug hooks, and the committed client bindings, generated
from the default build, hold no dev reducer. No dev reducer starts a battle: the e2e drives every
battle through the player-reachable flows. A dev reducer acts only on the caller's own state, except
the turn-window expiry, which only the module owner may call, even in a dev build. That reducer
moves the open window's deadline of the side it names to the call's time and lets the real scheduler
expire it; it refuses a call that finds the other side's window open, so a slow test cannot strike
the wrong player. An e2e may expire a window through it instead of waiting, and a test that does so
keeps one real-time expiry. The load-zone placement exists only in the load-test build. A change
that adds a dev reducer joins every check that lists dev code and keeps everything it adds behind
its feature; a dev caller reaches a private production function through a dev-gated forwarder and
never widens the function itself.

**Why.** A dev reducer in a real deployment is an exploit: free items, or expiring another player's
turn window. Checking the published module rather than the source catches a wrong build flag in the
publish path, which a source grep would not. A test that waits real deadlines spends a full turn
window per expiry (30 s in PvP); overriding `now` would open later windows ahead of real time, so
the reducer moves one deadline and leaves every timestamp real. One real-time expiry per test keeps
the real scheduler covered by the two-browser flow. What keeps dev code out of a release is checked
on the artefact and by the compiler: the published-module check, the release recipe's refusal, the
reducer census and the compile error for a release feature named with a dev-reducer feature. A
change that adds a dev reducer does not have to leave the default build's bytes unchanged. Accepted:
dev code that is not a reducer and escapes its feature gate changes the default build without any of
those checks seeing it; review of the gate is what catches it.

**Rules out.** Runtime flags for dev reducers; trusting the source tree as proof of what was
published; a dev reducer a player can call to act on anything but the caller's own state; a fake or
overridden clock for tests; an e2e that takes every expiry through the dev path; a `cfg(feature)`
module line; widening a production function's visibility for a dev caller; requiring a build's bytes
or its source layout to stay fixed as proof that dev code did not ship (it shapes production source
around a hash).

The features, the three dev reducers, the published-module check and the checklist for a new one:
`ARCHITECTURE.md` "server-module: the authority", Dev and load-test builds.

## SpacetimeDB versions move in lockstep

**Decision.** The spacetime CLI and host, the Rust `spacetimedb` crate and the npm `spacetimedb` SDK
are pinned to one version, and checks hold the resolved crates, the locked SDK and the generated
bindings to it. An SDK bump needs the live two-client e2e. Upgrades follow the upgrade runbook. A
nightly job republishes over live data without deleting it and checks that the data survives.

**Why.** The crate version is the product version: a crate/CLI mismatch changes the generated
bindings and the wire format. The vendor ships the CLI, the crate and the SDK from one repository on
the same day with no documented skew matrix, so the same version everywhere is the only
documented-safe configuration. A newer SDK can change reconnect behaviour, so an SDK bump is proved
on two live clients. A schema change the automatic migration cannot apply (reordering or removing
columns, renamed enum variants) only shows up when publishing over real data, so it has to be tested
there.

**Rules out.** Bumping the crate without the CLI (or the reverse); inserting a column anywhere but
the end; removing a column or reordering enum variants on a live database without planning a
`--delete-data` republish.

The pins, the checks and the nightly job: `ARCHITECTURE.md` "server-module: the authority", Working
with SpacetimeDB.

## The crate's `unstable` feature is on; the generated definition is checked instead

**Decision.** The workspace's `spacetimedb` dependency enables the crate's `unstable` feature
(operator, 2026-11-22), and the module uses nothing it gates; procedures, their transactions and
their HTTP client are outside it. What keeps an HTTP handler, a route or a row filter out of the
module is a check of the generated module definition, not the feature: it refuses each, at any
submodule depth, and any section kind it does not know, on the default build in the merge gate and
on every release artefact. The same check refuses any procedure but the world's own account checks
and any schedule but the module's own, and the reducer census refuses a procedure outside the
account-check module. The immediate-schedule call is a call, not a declaration, so the definition
check cannot see it; it is the one that matters to the access design: the host queues it when the
call runs, so it runs even if the calling reducer then fails, and it runs as the database identity,
so it passes every scheduler-only guard. `just module-definition` and `just release-module`
therefore read the built module's WebAssembly imports and refuse one that imports its host call,
`volatile_nonatomic_schedule_immediate`, by that name from any import namespace
(`FORBIDDEN_HOST_IMPORTS`). The list names that one call rather than allowing the host calls the
module makes today, so a SpacetimeDB upgrade that adds a host call the module uses passes; an
upgrade that renames the immediate-schedule call changes the list with it. Nothing checks a unique
column's insert-or-update, which is a call too: review keeps it out. What the feature gates at the
pinned version and what it adds to the built module (one export; the imports and the definition
unchanged) are measured in `docs/spacetimedb-2.16.md`.

**Why.** A slice that uses one of these APIs then measures only that API, against a module already
built and tested with the feature on. The guarantee the access design needs (no route the host
serves without the connect reducer, no row filter) is a property of what the module declares, and a
check of the declaration holds it whatever the feature list says; a declaration behind a release
feature is invisible to the test build, hence the check on each release artefact.

**Rules out.** Turning the feature off to keep those APIs out (the check is the guard); a
declaration of a handler, a route or a row filter without a slice that changes the check and
`docs/local-play.md` §3; a call of the immediate-schedule macro anywhere in the module; a
host older than 2.14.0 for this module, since such a host rejects the HTTP-handler export with the
signature the 2.14.0 crate and later emit (it gained the sender and the JWT; vendor release notes,
2.14.0).

The definition check, its allow-lists and where it runs: `ARCHITECTURE.md` "Verification layout".

## Server-module tests run on our own host ABI, over the two vendor crates patched where they refuse a native host

**Decision.** The module's native tests run on an in-memory host this repository defines, which
implements the SpacetimeDB host ABI itself. From crate 2.12.0 the vendor refuses a native host
twice: the bindings crate defines the ABI as stubs, and the main crate's table backend stops calling
it off wasm. So the workspace builds both crates from copies of their crates.io releases, changed
only by `#[cfg]` attributes that send native code down the branch wasm takes, each with a change
notice. A procedure runs natively through more such attributes: the host puts an aborted
transaction's rows back and answers each HTTP request from a queue the test stubs, so a procedure's
request opens no connection. A test proves each copy, with the patch undone, matches the crates.io
release, and that every changed line is such an attribute selecting on wasm what the original
selected; every SpacetimeDB hop re-copies both crates, re-records their hashes and re-applies the
patch. CI's dependency audit skips packages not from crates.io, so CI audits these two by their
crates.io name and locked version: `scripts/audit-vendored.mjs` lists every crate directory under
`vendor/` in a generated lockfile with the crates.io source and fails when `Cargo.lock` has no
single path entry for one, and `cargo audit` scans that lockfile against the database it already
fetched. The script also reads that database itself and fails on an advisory affecting a locked
version, so the rule is unit-tested; `cargo audit` stays the authority. Each hop also reads the
vendor's release notes and advisories, which RustSec can lag. The alternatives and
the measurements behind the choice are in `docs/spacetimedb-2.16.md` ("The vendor's unit-test
harness").

**Why.** The module's privacy and netcode rules are checked on what a transaction does as the host
sees it: every write a subscriber is sent, an unchanged update included; each shipped view, run
through the runtime's entry point for a chosen caller; and a client connection with or without a
JWT. The vendor's native harness (`test-utils`) answers none of these. Its datastore reports no
write or read, the view entry point does not reach it, and a JWT-less connection cannot be built. It
also puts the whole server, V8 and wasmtime included, into the test build. On wasm the changed
attributes select what they selected before, so the module we ship is the vendor's code.

**Rules out.** `test-utils` as the test host, until its datastore reports a transaction's writes and
runs the shipped views; a linker flag that tolerates the duplicate symbols (the stubs win, and the
tests that reach the host fail); switching off only the stubs, since the table backend still
refuses; testing on an older crate than the one that ships; any edit to the copies beyond such
attributes and their notices.

The host, the copies, the patch and its guard test: `ARCHITECTURE.md` "Workspace" and "Verification
layout".

## Schema changes are additive

**Decision.** Between consolidations a schema change only adds. New columns go at the end of a table
and carry an explicit default. Illegal combinations of states that a column-type change would rule
out are enforced by a checked predicate instead. Whether a table is scheduled is fixed at first
publish, so a scheduled table ships together with its reducer. A new table is classified in the
data-lifecycle manifest, and a new column on an exportable table forces an explicit export-or-omit
decision in that table's export serializer. A table or column whose job has moved stays in place,
unused, until a consolidation. A consolidation is a slice whose spec declares it. It removes what
additive changes left unused in one break, ships with a wipe of every database, and raises the
oldest client protocol the module serves to its new protocol number, so every client built before it
is told to update the game. The schema snapshot checks refuse a removal, a reorder or a type change
against the merge base, except for a consolidation the checks' own declared list names, and the
declaration lasts one schema change.

**Why.** SpacetimeDB's automatic migration accepts only appended columns with defaults. Anything
else needs `--delete-data`, which wipes every player. While no database holds data the game has
promised to keep, a wipe costs nothing, and carrying dead tables into early access would cost every
later reader of the schema, the deletion cascade and the export. So the unused parts go in declared
breaks before early access, and the additive rule holds between them and after the last one. One
consolidation retypes a column instead of removing an unused one: the private `encounter` table
holds a zone's per-kind rates in one list column, so a new encounter kind costs no column. The
operator overrode this entry for that change (monster-realm#946): no server runs in production, and
the engineers wipe their local databases. Its spec declared it a consolidation and left both
protocol numbers as they are, because the table is private and the change touches no wire-contract
entry. That exception to the protocol raise covers this one change, and the operator may overrule
it.

**Rules out.** Mid-struct column inserts, column removals, and type changes on a live table outside
a consolidation. An appended list column: a column default is a constant, and SpacetimeDB 2.16.1
refuses a `Vec` there at compile time (`#[default(Vec::new())]`, E0493), so between consolidations
per-member data is appended as one defaulted scalar column per member, and a list column arrives
with its table or in a consolidation. A consolidation once a database holds player data the game
keeps. A slice skipping the merge-base comparison on its own authority: a consolidation is declared
by its spec; the slice that runs it cannot declare one on its own authority.

The default encoding, the export fixtures, the wipe runbook and the snapshot checks' declared list:
`ARCHITECTURE.md` "Schema and privacy model".

## The module publishes its protocol numbers; a publish that keeps data is followed by the owner's `sync_content`

**Decision.** game-core holds the protocol number and the oldest client protocol the module serves
(never above it), and the client reads both from its wasm. The module records both in the one row of
a public module-info table, at database creation and at every content sync by the owner, whether or
not the content changed. Every recipe and script in this repository that publishes over a database
and keeps its data then runs the owner's sync as the publishing identity, and fails when that call
is refused. A committed wire contract holds the generated bindings against one recorded entry per
protocol number: the protocol number rises by one with any change to the entry, and the oldest
served protocol rises above every entry from it upward that the bindings break. Server to client,
any difference in a table, view or type an entry holds breaks it, an appended column included;
client to server, any change to a reducer or type it holds does, except a variant appended to a sum
only an argument reaches. New tables, views, reducers and types break nothing.

**Why.** Database creation is the only time the module's init runs, and nothing in the module runs
when a new module is published over existing data, so the owner's call is what makes the row
describe the module that is running, including after a publish that changed the schema and left the
content alone, which the content-version check would skip. A client misled by the numbers fails
silently: it misreads rows or sends calls the module cannot decode. Arguments and fields travel by
position (BSATN), so an added, removed, reordered or re-typed one breaks an older client's call,
while an appended variant only adds a tag no older client sends; the SDK builds a reducer event from
the caller's own arguments, so no client decodes arguments. A renamed member counts as a change
although no name travels: the bindings hold no other identity for it. From SDK 2.16.1 a client skips
trailing columns its bindings lack (vendor #6091; measured in `docs/spacetimedb-2.16.md`), but not a
field appended inside a named type, and a rule that told the two apart would have to model the SDK's
decoder; counting a trailing top-level column as a break is the operator's choice (#873): nothing is
deployed, so it costs nothing now, and it is revisited before early access, when every additive
column would otherwise send every older client to update.

**Rules out.** Copying either number into TypeScript or into the server module. Refreshing the
numbers below the content-version check, or from a reducer any caller may run. A recipe or script
that publishes over kept data without the owner's call, or that ignores the call's exit status.
Raising the oldest served protocol for a change that breaks no entry (it sends every older client to
update the game for nothing). Rewriting an entry a merged change recorded, or deleting one at or
above the oldest served protocol: either hides a break from the check, which cannot see a recorded
entry being rewritten, so a review of the diff has to. Treating the numbers as a
server-side check: they tell a client which side to update, and every reducer still validates its
own input.

The constants, the row's writers and the wire contract's files: `ARCHITECTURE.md` "server-module:
the authority", Lifecycle.

## A client checks the server's protocol numbers before anything else, and a refusal lasts until reload

**Decision.** Each connection subscribes the module-info table alone first and judges its row
against the client's own protocol number. A protocol below the client's, no row or a refused query
means the host must update the server; an oldest served protocol above the client's means the player
must update the game. A refusal ends the connection and the page builds no other one, and the line
naming the side stays on the world hint until reload. An admitted connection is judged again
whenever the row changes, and only toward refusal. The module-info table's three columns never
change. A connection that check admits then subscribes the public `config` table alone and judges
the content version it stores against the client's own: a lower one, no row or a refused query
means the host must update the server, a higher one means the player must update the game, and
only the same number admits. That refusal is the protocol refusal, with the same two lines, and an
admitted connection is judged again whenever the `config` row changes, only toward refusal. Every
other subscription waits for both verdicts.

**Why.** The numbers help only if a client that cannot speak to the server can still read them, so
they are read before any other table and from a row whose shape is fixed for good (an SDK cannot
decode a row that lost a column). The refusal is terminal so that the line and the game never
disagree: a page that reconnected, was admitted and played under "Update the game to join" would be
saying something false, and a line that cleared itself would be missed. A reload is the retry. An
admitted connection is judged again because a client that reconnects between a publish and the
owner's `sync_content` still reads the previous numbers. The content verdict comes second because
`config` is an ordinary table whose columns may change with the protocol, so it is read only by a
client the protocol check has found able to decode it. Content has to be the same number, not a
floor: the client predicts with the content compiled into it, so a server ahead of it and a server
behind it are equally wrong, and which one is ahead names the side to update. Between a publish
and the owner's `sync_content` the stored number is still the previous build's, so a client of the
previous build is admitted until that call and then refused by the row change.

**Rules out.** Adding, removing or re-typing a column of the module-info table (a new fact goes in a
new table). Subscribing anything but the module-info table before the protocol verdict, or anything
but `config` between the two verdicts, or calling a reducer before both. Admitting a refused
page later, or re-running either check on a timer. Serving a client bundle before the module it needs
is published and synced: a client newer than the server it reaches, in protocol or in content, is
refused, correctly, and stays refused until reload. Admitting a client whose content number is
merely close. Reading either check as access control: the server turns nobody away by protocol or
by content.

The check's module and its place in the connection: `ARCHITECTURE.md` "Connection and store".

## Observability: the module never times itself or sends a signal out

**Decision.** Server signals come from the SpacetimeDB host: its metrics endpoint for Prometheus and
the module's log files for Alloy and Loki. New server log lines go through one JSON-envelope logger.
A 60 s heartbeat logs the deployed content version and writes nothing; it keeps running in a world
with nobody connected. OpenTelemetry spans and metrics are client-side only. The self-hosted stack
is bound to loopback.

**Why.** Reducers cannot make outbound calls and should not read clocks, so the host has to be the
source of timings and counters. The module's only outbound requests are its four account-check
procedures, to the one account service the build names, and none of them carries a signal. The
host's metrics endpoint answers without authentication and labels its series by database, so
everything stays on loopback.

**Rules out.** An exporter or polling reducer; a procedure that sends telemetry; ad-hoc `log::`
formats in new code; exposing the stack without changing the Caddy bind address on purpose.

The logger, the heartbeat and the stack's parts: `ARCHITECTURE.md` "Observability".

## Client UI: virtual buttons, one context stack, one overlay frame

**Decision.** Every input resolves, through one binding table, to a closed set of virtual buttons:
the D-pad, A, B, X, Y, LB, RB, Start and Select. Letter keys are optional accelerators that open a
canonical menu path. Every screen is a frame on one pure context stack over a world or battle base:
B pops one frame, and Start pops every frame to the base, or opens the main menu at a base. Every
frame is a class-styled frame inside the game screen. Server-owned state (battles and dialogue) is
reconciled into the stack on every batch, never pushed by a keypress, and the client never closes a
server-owned frame itself: it sends the reducer. A trade or challenge request is a non-modal banner
and world sheet, never a frame. Which overlay may open over another is one tier table. Menus are
D-pad lists, grids and tabs whose active item is a key, never an index or a pointer cursor. The hint
bar and Help are generated from the context table, the live bindings and the catalog. Bindings
persist per browser, and the D-pad, A, B and Start always keep a key. Every waiting Controls cell
has a way out on the pad: the button a Pad cell shows, else the live B, and the waiting line names
it for a player on the pad. The session terminal is outside the router and the overlay registry, so
on the pad the D-pad or the stick moves and A presses, while B and Start do nothing; a button held
while the terminal opens, closes, arms or disarms its confirm step acts only once released and
pressed again. Escape is routed ahead of every view, so no view can trap it (an Escape that ends an
IME composition is the IME's); text-entry views shield their fields from the other keys'
accelerators. Each view keeps its state in a pure model with a thin DOM view; the views of the
battle are exceptions, `TacticsBattle` and `DeployPanel` each holding its mode and cursor itself,
`TacticsBattle` beside pure models for its rows and targets. Accessibility metadata for every
overlay is one total record.
A status condition is named by text, never by colour alone.
All UI strings come from a total typed catalog (`en` and `fr`): a lookup throws on a missing key,
and switching to an unregistered locale throws. One whole-tree scan holds that no non-test client
file writes a raw string to a text sink; its sink floor only proves the scan still sees the tree,
and each view's own runtime tests hold its behaviour.

**Why.** A handheld-console grammar, where a few contextual buttons are primary and hotkeys are
shortcuts, is the intended interface. One stack makes "back one level" and "exit everything"
uniform. Silently dismissing a modal on a stray keypress loses input, and for dialogue it desyncs
server conversation state, so server-owned frames follow the store and an ongoing battle cannot be
hidden. Pure models make the UI logic testable without a DOM. Generated hints and help cannot drift
from the bindings. A pad-only player has no other way out of a cell that takes keys, or of a Pad
cell with no button to press again; B is always bound and already means back. Nothing else on the
pad can press Retry or Continue as guest, and the confirm step gives up this tab's account session,
which cannot be undone, so one press must never both open it and answer it. WAAPI animation ignores
`prefers-reduced-motion`. A total catalog makes a missing translation a compile error rather than a
blank label, and throwing (rather than showing the key) keeps an unwired string from looking wired.

**Rules out.** A feature reachable only by a hotkey; a hotkey-only discovery menu; leaving a waiting
cell on a timeout or disabling Key cells after pad input (a pad player with a keyboard at hand can
still bind keys); B answering No on the session terminal (a step there is left by choosing a button,
and B keeps one meaning on every step of it: nothing); a hand-written controls list; a dedicated
interact key; new per-overlay tiers, mutual-exclusion checks or force-hide lists; overlays anchored
to the window or in page flow; menus that hide themselves on a pick; conveying meaning by colour
alone; WAAPI animation; hard-coded UI strings; falling back to the key or `en` when a string is
missing; per-view copies of the string scan, or a ratchet fixture for the failing-sink count. A
per-view copy only adds a "this file is still visible to the scanner" tripwire. Going without it is
an accepted risk: a single view going dark to the scanner by less than the floor's margin goes
unnoticed by the scan, and only the sinks its runtime tests render are still checked.

The binding table, the stack, the router's key phases, the catalog and the string scan:
`ARCHITECTURE.md` "Client", UI.

## Context stack ownership

**Decision.** The context stack owns the player's frames, and `client/src/shell/frames.ts` owns the
stack: only that module assigns it, and every other module only reads it. Every player open (a
menu entry, an accelerator, a world interaction, the deferred shop open, a claim lifecycle prompt)
goes through one open path, that module's `openFrame`, which pushes the frame first and only then
shows its view. A frame already on the stack is not pushed again, and the stack's own same-id push
is the one dedup. The Social panels are one Social frame, and switching panels pushes and pops
nothing. Only the server-owned overlays, the battle and the dialogue, are mirrored from their
views' visibility, because they show themselves on server edges. A player view that closes itself
has its frame popped at the next sync, never pushed. A player frame's probe, hide and view travel
with its open. A movement-gate read derives from the stack as it stands and never syncs it.

**Why.** When the stack mirrored the views' self-managed visibility, every reader had to re-sync
first: gate reads mutated the stack, a shown overlay could sit off the stack until the next key,
frame or batch, and a second input source would have had to re-derive the open path. One push-first
open path gives a gamepad the same open path as the keyboard, and makes "shown but not on the
stack" impossible for the player set.

**Rules out.** Showing a player view outside the open path; pushing a player frame from visibility;
a per-panel Social frame; merging the three mirrored-frame tables in `client/src/shell/frames.ts`
(probes, hide handles, lent views) into one registry (three small total records with byte-identical
thunks are the defense against copy-paste sibling bugs); a gate read that pushes, pops, shows or
hides a frame; an assignment to the stack outside `client/src/shell/frames.ts`.

The open path and the mirrored ids: `ARCHITECTURE.md` "Client", UI.

## A hold gesture is a router edge: the top frame lists its hold-capable buttons

**Decision.** The top frame lists the buttons it treats as hold-capable, and the router holds the one
hold clock (500 ms). A listed button's press asks nothing. A release before the hold time delivers
its tap at the release; held that long, the frame is asked once with a hold input and the release is
swallowed. Arming is per button whatever the source (key, pad, pointer). A frame change, a reset or
release of every button, or a frame that stops listing the button drops the press with nothing
delivered. The D-pad and X are never hold-capable. Today only the bare tactical battle base lists Y,
and only while the shell can clear the selected unit's READY plan: a Y tap shows the hold-to-clear
line, which names the live keycap of Y on the last-used device, and a Y hold clears the plan the way
the confirmed Clear plan row does. B is never listed: its skip of a playing beat stays at the press.

**Why.** A held button must never also act as a tap, and a tap must not wait on a timer on every
screen. Only a frame that offers a hold pays the tap-at-release latency; every other button and
screen keeps press-time response. One router rule serves the keyboard, the pad and the pointer
alike, since the pad is one more source of the same edges. B keeps press-time skip because keyboard
and pointer players already skip at the press; a tap-vs-hold B would turn their tap into an undo, a
feel change left to the tactical battle's depth work.

**Rules out.** Per-screen hold timers or a second hold clock; listing a button whose tap must act at
the press (B while a beat plays, the D-pad, X); a hold that also delivers its tap; treating a held
key's OS auto-repeat as a hold.

The router's hold edge and the battle base's list: `ARCHITECTURE.md` "Client", UI.

## Code leaves `client/src/main.ts` into owner modules under `client/src/shell/`; `main.ts` stays the composition root

**Decision.** An extraction from `client/src/main.ts` follows the map in
`docs/refactors/client-shell.md`: layered modules under `client/src/shell/`, each owning its mutable
state as module-level `export let` bindings. Another module reads a binding through its import,
which is live, and changes it only by calling a function the owner exports; a `Set` or `Map` that
several modules mutate is exported read-only with an owner function per mutation. `main.ts` remains
the composition root. Of `main.ts` and the shell modules, only `main.ts` registers a listener on the store, the
window or the document, installs the DEV hooks, writes the DOM at import or constructs a boot-built
view; its registrations keep the order the plan lists, and the locale block stays in it. A shell
module imports only the shell modules below it. A lower module reaches upward through a typed port
`main.ts` installs, which throws until installed, or logs to the console until installed when its
caller swallows a throw (the pad's fault sink: a failing reporter must not stop the poll that
releases held buttons), or through the parameter object of a frame-loop pump. Code the module map
puts below the dispatcher reaches `dispatch` and `applyStack` through one such port,
`shell/commandPort.ts`, which imports no shell module.

**Why.** Every `main.*` suite resets the module registry and imports `main.ts`, so module-level
state in a shell module resets per test and no suite changes how it boots. An import
cannot be assigned, so the compiler holds each binding to one writing module, and a moved body
changes only by its imports or by the owner call that replaces a write. The order of the batch
listeners is load-bearing (the stack's reconcile ahead of every listener that shows the battle or
the dialogue; the stack sync and the adapters' observe last), and Biome reorders import statements, so
registration cannot follow module evaluation. The locale writes are the only import-time statements
another module could observe, and in `main.ts` they run after every import.

**Rules out.** Feature modules that each own a view and register their own batch listener at import:
listener order would follow import order, and the stack and the dispatcher would import the features
that import them. Also: one shared state object (no field has an owner); controller classes with
injected collaborators (each extraction would move code and change its interface at once); a prelude
module holding the locale block (it would run ahead of modules that run before it now); a
module-scope copy of a live binding; a shell module that registers a listener.

The shell modules and the ports `main.ts` installs: `ARCHITECTURE.md` "Client".

## Each client registry has one test that states its members

**Decision.** A fact that a client registry holds (the overlay ids, the catalog keys, the
subscription batch, the help entries, the command kinds, the menu rows and accelerators) is written
out as a literal by one test: a roster compared with the registry for equality, in order where order
is behaviour, beside the registry. The frame ids have no list of their own: they are the overlay
roster plus the Social frame. Any other test computes its expected value from the registry, asserts
only its own entity, or gives the assertion up to the owner; none asserts a bare count of a registry
or carries one in its title. A hand table that says what each member should be (its tier, its battle
policy, its adapter, its name) is expected behaviour: it stays hand-written, typed `Record<K, _>`
where the registry has a key type. The subscription batch is read from what the connection sends and
is not exported for a test: its one hand-written list is `client/test-util/baseBatch.ts`, and the
owner and every test of the whole batch in `net/connection.runtime.test.ts` compare with that list.

**Why.** A count cannot say which member changed and survives a swap; a roster can, so the roster is
the one literal worth keeping. The compiler holds the `Record` tables total, but not the
subscription batch, the help entries or the menu rows, so one owner per fact is what still goes red
when a member is added, dropped or reordered by accident, and what a client subscribes to is what it
is sent.

**Rules out.** Leaving the duplicate counts: a stale count still says nothing about which member
changed. A shared constants module for tests: a second copy of every registry, and not a check (the
batch's list is the one exception, because the batch is not exported and a test of all of it has
nothing to derive from). No roster at all: nothing would notice an added subscription query.
Rebuilding a per-member table, or the subscription expectation, from the product value it checks. A
tally that adds one per pass of a loop over the registry, or that counts whether another test ran.

## A connection's join decision is a pure function in `net/joinGate.ts`; the connection reads the facts and carries the answer out

**Decision.** What a connection does about joining when its snapshot applies (report that the
character moved, have a world check the account, say the world's gate again, ask for an account,
join, or put a guest's claim first) is decided by one pure function, `decideJoin` in
`client/src/net/joinGate.ts`, from facts that `client/src/net/connection.ts` reads and hands it. The
connection carries the returned step out through a switch that does not compile without a case for
each step. The module also holds the account requirement, which the page's own `join()` shares with
the snapshot. A new condition on joining at a snapshot is a clause there. A fact the decision has to
remember between snapshots stays a binding of `connect`, written where its event happens.

**Why.** Who may join is where the client honours ownership, a private world's own account check
and a guest's claim. Each change to it (the account requirement, the world's gate, a world with no
check) added a clause to a chain inside the connection adapter, beside the effects each clause
triggers and over bindings that other functions write. A wrong clause there sends a join the server
refuses, or leaves a player who owns the game at a gate that never lowers. The rule's inputs
multiply (the target's kind, the credential, the world's two rows, a stored claim code, what
earlier snapshots left), and as a function of those facts it can be read whole, in its order, apart
from what carries it out.

**Rules out.** Naming the chain's parts where they stand: a part that takes what it reads takes most
of the gate's bindings. An object that owns what the world's gate remembers, alone or beside the
function: with the rule in the function it would hand four values back and answer nothing. The
decision reading a binding, the store or the connection itself. Handing it the own account row, or a
step each for sending and awaiting the claim: the send can still decline, and the row would be read
at every snapshot. `join()` or the account row's re-join taking the snapshot's answer: each answers
another event, and would stop sending where it sends today. Moving the re-join's rule
(`shouldRejoinAfterAccountChange`) for tidiness: it is already a pure function beside its one
caller. A pure route for what a refused join means: each change to it was written in one place
already. A rule written in the handler beside the call.

It amends no recorded decision. What the rules say stays as "The client learns that a server needs
an account from its kind or from the first refusal; the menu frame is the sign-in screen", "A
private world checks an account itself: a one-use ticket at first contact, then the account's
handle" and "Accounts, guest identity and the claim flow" record it. "Code leaves
`client/src/main.ts` into owner modules under `client/src/shell/`; `main.ts` stays the composition
root" gives the bindings of `main.ts` module-level owners, and is not extended to `connect`'s.

## Interaction target: the tile in front, then your own tile

**Decision.** A (and a click on the world) acts on the candidates of one game-core rule: the entities
on the tile the character faces, or, if there are none, the entities on the character's own tile.
Same zone only; ordered NPC, then heal, then player, then by id. An entity within range but not in
front is never a candidate, even though talking accepts up to two tiles. The UI starts trades and
challenges only from a player you face, a shop only from its keeper's greeting, and a heal only from
a faced heal tile or healer NPC. The server is more permissive. Talking accepts the talk range from
the NPC's current tile. Opening a trade session and challenging refuse a partner beyond it (same
zone, at most two tiles of Manhattan distance), and healing refuses a caller beyond it from the heal
location's tile. Buying and selling refuse a caller beyond the talk range plus the keeper's wander
radius from the keeper's home tile, the same zone only. Each of those five refusals has one message
for every out-of-range case: another zone, too far and a missing character.
A challenge or a trade session is answered from anywhere: its range is checked only when it is
opened. A challenger out of range learns only whether the target is joined and online; a shop or
heal caller out of range is refused before the battle guard and before any read of their wallet,
inventory or cooldown.

**Why.** Interaction follows what the character faces, as in console RPGs. The server's range is a
latency margin for an NPC or a player that steps one tile before the reducer runs. It is not the
player's reach. A shop is measured from home plus the wander radius because its keeper wanders once
the greeting ends while the shop frame stays open; measured from where the keeper stands, an open
shop would strand its customer. The order in a challenge is not a privacy guarantee: a player who
walks up to the target still gets those answers. A range refusal itself reveals nothing new, because
characters, NPCs and heal locations are public rows.

**Rules out.** A nearest-within-range target; widening the client rule to match the talk range;
starting a trade, a challenge, a purchase, a sale or a heal remotely from a menu; re-checking range
when a challenge is accepted or a trade session is confirmed; measuring a shop from its keeper's
current tile; content that leaves an NPC outside its wander disc, or lets a healer NPC stand or
wander more than one tile from its location's tile (the reach rules assume neither, and that NPC's
customers would be refused; `validate_placements` refuses such content).

The candidate rule and each reducer's range check: `ARCHITECTURE.md` "server-module: the
authority", Battles, trades and the rest (Reach).

## A new state of a screen or of the tactical shell answers a button in a function named for it; the arms already built are not reshaped

**Decision.** A phase a screen gains answers its buttons in a function of the screen's file, named
for the phase, returning what `act` returns; its arm in `onButton` is the one line that calls it. A
screen whose states are optional fields takes a field, a step function and one line ahead of the
rest, as `gateStep` is. In `TacticsBattle` a new mode's answer to an input, where it is more than an
assignment, is a private method named for the input and the mode, as `#confirmMove` is. Six places
there need a new mode or root row and the compiler asks for none: `#chooseRoot`; `#confirmAim`,
`#pointToInner` and the revalidation of `#frame`; its overlays and panel. A slice that adds a mode
writes its own block in each chain and leaves each stating what is left (`mode.kind satisfies …`);
one that offers a root row with no case leaves `#chooseRoot` total over `MenuRowId`; one that adds a
Social phase states `phase.kind satisfies 'sheet'`, as the last block of `socialScreen.onButton`
takes any phase with a sheet's fields. The arms already built stay as they are.

**Why.** A press here spends what a player cannot take back: an evolution, a forfeit, a live plan
sent. The handlers answer those presses rightly, and a function for each built arm would make them
no easier to add to. The next state needs a place a reader finds and a compiler that names what it
lacks: a function written with the state, and a line where a chain would take it silently.

**Rules out.** A function for each built arm. A record keyed by phase or mode: it needs a cast at
the call, or a form harder to read than the switch. A shared Yes / No step: each prompt still
branches on its answer. A pure model of the shell's mode, or of a sub-list one screen shows: a
second description of branches with one caller. A switch in place of the shell's three chains as a
reshape of its own: a wrong branch there sends a plan or drops a target. A frame or an overlay for a
phase, as "The Monsters action sheet is one corner-anchored ContextSheet; Summary is a page in the
frame" and "Context stack ownership" already rule.

It amends "Client UI: virtual buttons, one context stack, one overlay frame", whose rule that a view
keeps its state in a pure model now excepts the views of the battle. Scores and measurements: the
plan `client-screens.md` under `docs/refactors/`, kept in history at `25772808`.

## The battle frame has one owner per tactical phase

**Decision.** Three views can own the battle frame (the deploy panel, the tactical shell and the
results panel), and at most one shows at a time. One switch routes by the tactical row's phase
(Deploying to the deploy panel, Active to the shell, Finished to the results panel, no row to none)
with one fixed ritual: render the hidden target first, pop every player frame over the battle base,
hide the other views, then show, the open being the last statement; a target that cannot be built or
rendered leaves the current owner in place. An anchor without its tactical row is not a battle the
client can show: an Ongoing one builds nothing and keeps a shown owner (a battle the client can
render is never hidden; the stack still holds the battle base, and Start opens the menu), and a
terminal one is dismissed, with every view hidden in the same batch. The stack and the switch share
one predicate for a renderable battle, so the stack never counts an unrenderable outcome. The three
roots are built lazily on the first batch that routes to them, share the battle frame's one
accessibility record, and keep their own hide idempotent. The active battle view, the battle hint
and whether the tactical shell owns Start are read from the shown view, never the phase.

**Why.** The overlay registry, the context stack and the accessibility record (the live region, the
focus trap) key on one battle frame id. Two visible roots would be two titles and two modal dialogs;
closing a covered record and opening a fresh one would leave a frame over the base inert; a root
constructed at boot would be a second title and a second modal dialog the moment a battle routes to
another owner. Routing by phase keeps "a battle the client can render is never hidden" a one-place
rule, and sharing the renderable predicate with the stack keeps a row-less terminal anchor from
closing drop-policy frames on every batch with nothing on screen.

**Rules out.** A second overlay id per battle view; showing a battle view outside the switch;
constructing the tactical roots at boot; a renderer switch that pops the dialogue frame (a server
conversation suspended over the battle base stays) or that demotes a visible shell when one batch
fails to build; a fallback renderer for an anchor without its tactical row.

The switch, the predicate and the readers of the shown view: `ARCHITECTURE.md` "Client", UI.

## game-core is mutation-gated nightly, the server on the lines a pull request changes

**Decision.** game-core's mutation run is nightly and sharded, and each shard is its own
zero-tolerance verdict. The server's zero-tolerance gate is a pull-request job: it mutates the
server-module lines the change adds or edits, diffed from the merge base, and a survivor fails it.
The full server sweep runs weekly and files its survivors as one issue on the default branch;
survivors fail nothing, and a shard is red only when it gave no verdict. A survivor is killed by a
test or, if provably equivalent (no input distinguishes it), excluded with the written proof. The
bodies of the four logging functions are excluded by name; their direct tests stay.

**Accepted gaps.** The diff gate selects mutants only on lines a change adds or edits, so a test
weakened or deleted with no server source line changed passes it, and so does a change that only
deletes source lines; the weekly report is read for both. The escaping, the reject line and the
reserved-key guard in the logging bodies are held by their direct tests alone: no mutation run
checks that those tests still catch a break in them.

**Why.** The crates outgrew one serial job: the nights of 2026-10-31, 11-01 and 11-04 were cancelled
at GitHub's 6 h cap. A count cap hides regressions (kill one, add one, same number) and rewards
raising it. A nightly full-sweep verdict lands after the merge, on whoever is next; a diff verdict
lands on the change that made the mutant, before it merges, and the eight-runner sweep then runs once
a week instead of every night. A log line is a diagnostic, not a rule: losing or garbling one
degrades what an operator sees, never a player's state, so the mutation gates judge rules.

**Rules out.** Dropping mutants to fit the time limit; excluding a killable mutant outside the
logging functions; a survivor count, budget or threshold on the server, or a committed survivor
baseline file; a test that asserts only log text no tool parses.

The jobs, their shards and the exclusion file: `ARCHITECTURE.md` "Verification layout".

## Menu chrome draws from `--mr-*` tokens; the listbox ring stays `#cc5500`

**Decision.** Menu chrome takes its spacing, type, borders and colors from the `--mr-*` tokens, whose
values have one home, the client's style sheet. Spacing and type are rem, so a root scale reaches
them. Frame, chip and banner border widths stay px. Every color token has a `prefers-contrast: more`
value. The target frame reads top to bottom as title bar, tab bar, a body that grows and scrolls and
an overlaid feedback strip, with the world's hint bar below; screens move onto it one at a time, so
some still differ. New kit classes are named outside the `mr-frame`/`mr-shell` family. The dashed
ring on a focused listbox or grid stays `#cc5500`; `--mr-focus` is for other focused controls.

**Why.** Each menu had grown its own spacing and type, which players reported as inconsistent. A rem
border lands on fractional device pixels at a continuous scale and shimmers. The listbox ring can
cross the light active row, where `--mr-focus` measures about 1:1 against the 3:1 a focus indicator
needs.

**Rules out.** New px spacing or font sizes in menu chrome; a color literal where a token has that
role; a rem width on a frame, chip or banner border; a color token without a `more` value; moving the
listbox ring onto `--mr-focus` while the active row keeps its light fill.

The token sheet, the border tokens and the focus-ring contrast check: `ARCHITECTURE.md` "Client", UI.

## One viewport number scales the world by integers and the chrome continuously

**Decision.** One pure function is the single scale authority. It returns the integer device scale
the world renders at, and a continuous chrome scale from the shorter CSS axis, clamped. The chrome
scale is written to the root font size at the same event that resizes the renderer, so every rem
token follows it; until the first write the root stays at 100%, a scale of 1. The player's text size
is a second factor on the root; it never moves either scale.

**Why.** Playtest 3 read the snapping world and the smoothly growing menu as two competing methods
(#586 D1). Each half needs its own rounding: a fractional stage scale blurs the pixel art, and a
snapped chrome jumps between sizes. The chrome scale uses CSS pixels only, so a dpr change leaves the
chrome alone, and `100%` keeps the browser's font-size preference in the product. The world reads
the same function at the same event, so the smoothness contract does not move. Borders stay px
tokens so they land on whole device pixels. The root rule matches only after the first write
because the client's DOM test environment cannot compute rem through a `calc()` root font-size, and
some suites load the real sheet without the resize seam.

**Rules out.** A fixed-ratio letterbox: the visible tile count and the map margin absorb the
remainder, because a box would change how much world each window shows. Integer snapping of the
chrome scale, a second scale calculation elsewhere, and a px root size, which would override the
player's browser font setting. A dpr change with no size change fires no `resize` in Chromium, and
the seam stays resize-driven, so the world catches up at the next resize.

The scale function, the root rule and the text-size factor: `ARCHITECTURE.md` "Client", Rendering.

## Four message channels, chosen by one policy table

**Decision.** Every message the client shows has a message kind, and one policy table assigns each
kind to one of four channels. The **hint line** is a frame's feedback strip, or the world line when
no frame hosts it. The **toast** is one timed region for outcomes. The **modal** is a confirm sheet
for decisions. The **blocking text box** is the dialogue. The table is total over the kinds, so a
kind with no channel fails typecheck. Senders go through one routing module and name a kind at the
send site; a battle refusal paints the toast directly and is announced at once. A toast is announced
once through the one live region and hides after a fixed time on the frame clock. A persistent hint
follows the top frame. On the main menu's strip it outranks the menu's own line: an action-required
hint comes first, then a persistent state, then a disabled reason, then a Y-description. Otherwise
it sits on the world line, which is layered above every shell and below the toast. The strip is an
overlay with no layout height.

**Why.** Playtest 3 found that the old strip pushed the frame's content when it appeared (058). It
also found that the status line painted under every shell, so a rejection sent from the Monsters
sheet, or a disconnect, never reached a player with a frame open. One table means a view never
chooses its own channel, and the wireframes' channel table is checkable against the code. A toast is
never the only carrier of something the player must act on: an action-required toast kind names the
on-screen state that also carries it.

**Rules out.** A per-view channel choice. Holding a battle refusal until the battle ends: it is a
timed toast now. A second live region: the toast is not one. New `.mr-frame*` or `.mr-shell*`
selectors for the strip. A multi-line strip: a long hint ends in an ellipsis and the live region
still says all of it. A frame whose strip its own view still owns carries a persistent hint on the
raised world line until its strip joins the routing module.

The routing module, the strip's layout and the policy test: `ARCHITECTURE.md` "Client", UI.

## The Monsters action sheet is one corner-anchored ContextSheet; Summary is a page in the frame

**Decision.** A Monsters frame has one context sheet, mounted in the tab content area. It sits in a
bottom corner away from the cursor cell, the top corner if the bottom would touch that cell, else
height-capped and scrolling. Nothing is dimmed; the tabs and grid stay live. It is re-placed on every
paint and on panel resize. One content shows at a time: the sheet's rows, a sub-list (Feed…,
Evolve…) or the Evolve confirm, all in the same root. The sheet ends with Close, each sub-list with
Back. A on either is B's step; a held A does nothing. Summary is a page in the frame that replaces
both grids, with the tabs kept. It is not a sheet and adds no overlay id. B or A returns to the sheet
on the same monster; LB/RB close it to the list on that tab, since a tab click has no sheet close
before it.

**Why.** A sheet wedged between tabs and panels read as a stray panel (feedback 047). A fixed single
corner covers the selected slot for some slots. Beside-the-slot moves with every slot, and in-slot
buttons break on the grid, so the wireframe study's verdict on sheet placement adopted only the
detail page. A page gives Summary room for all stats without a second overlay.

**Rules out.** A fixed corner, beside-the-slot placement, in-slot buttons, a dim layer, a second
sheet root per sub-list, and a Summary implemented as a sheet or an overlay. The Inventory and Social
sheets reuse this placement and the kit's Close and Back rows. The Social row sheet ends with Back,
not Close: it opens from a row of the Social list, and A on Back returns to that list with nothing
sent. The world sheets reuse the Close row but keep their own anchor, under the interaction prompt.

The sheet's placement, ids and Back rows: `ARCHITECTURE.md` "Client", UI.

## Select is Help everywhere; a world sheet closes under it and ends with a Close row

**Decision.** Select opens Help over the bare world and over every world sheet: a fresh Select over a
sheet closes it and falls through to the base, which opens Help; a held Select is consumed and
changes nothing. The world sheets (the entity × action picker and the Y action sheet, the Accept /
Decline / View request sheet, the Challenge party-size confirm) paint as the kit's context sheet
inside the interaction prompt, hung where the prompt hangs, and are not re-placed by the corner
anchor. That root is what lets the pointer source click a row and close the sheet from a click
elsewhere. Every picker, action sheet and request sheet ends with a Close row: a layout row, not a
sheet entry, whose A is exactly B's step, so the sheet closes and nothing runs or is answered. The
Challenge confirm keeps No last and gets no Close row. The hint bar reads A OK (Choose beside a
multi-row picker), B Back, Start Close, Select Help over every world sheet.

**Why.** An earlier rule let an open sheet swallow Select, so the hint bar's Select Help chip lied
over every sheet. What that rule guarded against was Help opening under the sheet; closing the sheet
first keeps that guarantee and makes Select one action everywhere. The Close row exists because a
pointer player has no B: the chip-only prompt takes no pointer events, so a world sheet could only be
left from the keyboard (playtest 3 feedback). The confirm already has an exit row, No; a second one
would make its shape ambiguous.

**Rules out.** A world sheet that swallows Select; Help pushed over an open world sheet; a Close row
modelled as a candidate action or sheet entry (it would need a candidate and count toward the Choose
verb); a Close row on the Challenge confirm; re-anchoring a world sheet with the corner anchor (it
must stay where the faced thing is); promoting a world sheet to a frame or overlay id (a request is a
non-modal banner and world sheet, never a frame).

The world sheets' models, the Close row and Select's fall-through: `ARCHITECTURE.md` "Client", UI.

## Profile is one dialog; the rename, claim and privacy views are its sections

**Decision.** Profile is one overlay: it owns the frame root, the title, a body that scrolls under it,
the Close row, the accessibility open and close (one role, one label, one focus trap) and the one
column of rows the D-pad walks. Its initial-focus anchor is the name field; an open on Account or
Privacy seats that section's row at once instead. The rename, claim and privacy views keep their
files, models, handlers and element ids but are sections: they hold no accessibility of their own,
are shown and hidden only through the frame, and are not overlay ids. The frame takes the strictest
row of the three it replaced in every table: a player frame that a battle drops, and one a reconnect
closes (after the sweep, the reconnect shows a claim prompt its own cycle raised again). N and C are
two accelerators onto the one frame, the section carried as the path's tab; with Profile on top, the
one whose section does not hold the cursor moves it there. Every close (B, Start, the Close row, a
battle, a conversation, a reconnect) runs each section's hide, which disarms both two-step confirms,
the deletion's and the claim decline's; a move that enters a section whose confirm is armed lands on
its No. The privacy section opens over nothing, so no overlay-busy refusal guards it.

**Why.** The operator's complaint was three sparse full screens behind a sub-list (playtest 3, #586
D3). Tabs would have kept three sparse pages. Three dialogs cannot be visible sections of one screen,
because two open focus traps cannot coexist; the Social frame's one-panel-at-a-time trick shows one
panel, not three. A decline has to disarm on close, and No has to be where the cursor enters,
because one column puts an armed "Yes" directly under the name field, where Escape or one Down would
land on it.

**Rules out.** Giving a section its own accessibility open, role or frame classes; showing or hiding
a section alone (a section's own Escape, a per-section reconnect reset); a Profile sub-list or
Profile tabs; a second always-enabled anchor inside the Privacy section (the frame's Close is the
reseat target when a render refuses the focused control); leaving either confirm armed behind a
closed frame; the list scroll cue on the body (its gradients sit behind running text, where contrast
cannot be measured); re-adding an overlay-busy refusal for privacy.

The frame, its sections and the tables it sits in: `ARCHITECTURE.md` "Client", UI.

## Every served asset carries a provenance row; image-model output never ships

**Decision.** Every PNG the client serves has exactly one row in the art registry, which lands in the
same change as its file and records where the file came from, its license and its provenance tag.
The row type accepts only the licenses `project-original`, `CC0-1.0` and `CC-BY-4.0`/`CC-BY-3.0`,
and a CC-BY row must carry an attribution. It accepts only the provenance tags
`placeholder-procedural`, `placeholder-licensed` and `final`. The `ai-placeholder` tag, share-alike
and EULA licenses cannot be written. A validator rejects what the type cannot express, and a check
holds the rows against the served directory and the PNG headers. Image-model output is for ideation
only and never ships. The art rules live in `docs/art/style-guide.md`.

**Why.** Every served asset is a placeholder until an artist is hired. Without a record of where each
file came from, a placeholder that a license does not allow us to ship, or image-model output, could
reach a release without anyone noticing. Keys stay stable so final art is a file swap.

**Rules out.** Serving a file without a registry row; a row tagged `ai-placeholder`; share-alike or
EULA assets until counsel signs off; renaming an atlas key to swap art; asserting a file count in
place of the directory-against-registry check. A release gate that every row is `final` is deferred
to the launch checklist.

The registry, its row fields and the validator: `ARCHITECTURE.md` "Client", Rendering (Art registry).

## The frame loop is the only thing that draws; the sprite batcher samples at most four textures

**Decision.** Pixi's own render ticker is stopped. The renderer draws once at the end of each
frame-loop frame, and a resize draws because a resize clears the canvas. The sprite batcher is capped
at four textures after init and again after every WebGL context restore, because Pixi re-reads the
limit from the device on a context change. On a context restore the renderer also re-bakes the
terrain chunk textures and drops the generated placeholder character textures, since a rendered
texture comes back empty.

**Why.** Pixi's batch fragment shader chooses its texture with an if/else chain as long as the batch
limit, evaluated for every covered pixel. A hardware GPU does not notice. A software rasteriser
(SwiftShader: headless CI, and any player whose browser has no usable GPU) reports a limit of 32 and
pays for the whole chain per pixel, so the cost grows with how much of the canvas the map covers.
Measured on 2026-11-10 in headless Chromium on 2 cores at 1280x720, this configuration against Pixi's
own ticker at the device limit of 32 took idle browser CPU from 118% to 63% on a 10x7 zone and from
177% to 107% on a 28x20 zone that fills the canvas, where the frame rate rose from 39 to 60 fps and
the median key acknowledgement fell from 25 ms to 4.9 ms, with identical pixels. The cap covers the
sprite batcher, which draws the whole kit-atlas world, and not the flat-terrain fallback, whose shader
is built at the device limit before the cap applies. With Pixi's ticker running beside the frame
loop, Pixi draws the state the loop resolved on the previous animation frame; with one owner a frame
is presented in the task that resolved it. Without the re-bake, the terrain stays blank after a
context restore (30% of the canvas on the small zone, 98% on the large one, the same day).

**Rules out.** Starting Pixi's ticker, or adding a second `requestAnimationFrame` loop that draws; a
canvas-clearing operation that does not draw afterwards; raising the texture cap without re-measuring
under SwiftShader; a new generated texture that is not rebuilt on a context restore.

The ticker, the cap and the restore path: `ARCHITECTURE.md` "Client", Rendering.

## The client builds for ES2022; the wasm import is a native top-level await

**Decision.** The client's build targets `es2022` and uses no top-level-await transform. The
wasm-pack `bundler` package is resolved by the bundler's wasm plugin, and its async init is awaited
at module top level by the browser itself. The supported floor is every browser with ES2022 syntax:
Chrome 94, Firefox 93, Safari 16.4.

**Why.** A transform for older targets re-emits every chunk unminified, so the production bundle
ships with its whitespace and long names. Measured on 2026-11-10 on one commit, the transform took
the entry chunk from 794 kB to 1,219 kB raw (237 kB to 278 kB gzip) and all JavaScript from 358 kB to
419 kB gzip, and over 10 cold loads of the built client took script time to first idle from 70 ms to
96 ms and the first canvas from 244 ms to 277 ms. `es2022` produces the same bundle as `esnext`
today, but `esnext` lowers nothing, so the floor would move with whatever syntax a dependency ships.
The browsers below the floor date from 2021 or earlier and are out of vendor support.

**Rules out.** Re-adding a top-level-await transform; `build.target: 'esnext'`; lowering
`build.target` below a level with native top-level await while the wasm package is built for the
`bundler` target.

The build configuration: `ARCHITECTURE.md` "Client".

## The world post stack is `pixi-filters`, on the world layer only, planned from injected time

**Decision.** The post stack uses four filters from `pixi-filters`, pinned exactly and imported by
subpath: a lightmap, bloom, godray and a color-map LUT. One pure function plans it from the pass
toggles, an injected clock, the reduced-motion bit, a time-of-day keyframe, the renderer's
device-pixel resolution and what the renderer supports, and returns the passes to run in a fixed
order with their options; a disabled pass is left out of the plan rather than zeroed. The renderer
builds exactly those filters on the one container holding the terrain, decor and actor layers,
never on the stage or the DOM UI. Each filter runs at the renderer's resolution, and the LUT samples
nearest. The godray time is the injected clock, held at 0 while reduced motion is set; no filter
reads a wall clock or `Math.random`. An unsupported renderer, a pass whose construction throws, or a
throw from the probe frame drawn after the build disables the whole stack: the plan is empty with
one warning, and the world draws unfiltered. A driver that fails a shader without throwing is not
detected. The renderer starts with the stack off at the `day` keyframe, and the live game keeps it
off. A production build that turns the stack on must keep it off on a software rasteriser,
recognised from the WebGL renderer string read at init and again after a context restore: a string
naming SwiftShader or llvmpipe, in any letter case, would be one more reason for the empty plan and
its warning. A string that names neither, or that the browser masks, counts as hardware, so another
software rasteriser runs the stack until it is measured and added to the check's list. No production
build turns the stack on, so the check is not written.

**Why.** `pixi-filters` was the vetted choice of the PixiJS ecosystem review. It is MIT-licensed, has
no install scripts, and its single runtime dependency is a types package. It ships WebGL and WebGPU
programs for all four passes, which saves writing and maintaining four shaders. With the exact pin,
an upgrade is a deliberate lockfile change, and the subpath imports name the four filters in use.
Filtering the world container alone keeps the UI unfiltered. The world's tile edges stay one-pixel
hard steps because every pass renders on the device-pixel grid. A filter below the renderer's
resolution would be resampled, and the chain runs at the lowest resolution of any of its filters.
Injected time keeps two frames with the same inputs pixel-identical, which is what the look-dev
scene asserts. On software GL the stack costs many times an unfiltered frame, most of it godray and
bloom (`docs/art/style-guide.md` §Post stack). That is the reason for the software-rasteriser rule:
with the stack on, the live client misses the 55 fps frame-rate objective on SwiftShader and on
llvmpipe, and meets it on both GPUs of the same host at 1280×720 (§Low-end frame times). The
renderer string decides it because it is known before the first filtered frame, and the plan stays
a pure function of its inputs. The rule stops at software rasterisers: through WSL2's D3D12 layer
the host's integrated Radeon also misses the objective with the stack on at 1920×1080 and above, so a
build that turns the stack on also needs a bound for a weak hardware GPU, which this entry does not
set. A canvas clear per filter pass also breaks the frame loop's one-clear-per-frame check. So the
live game keeps the stack off.

**Rules out.** Filters on the stage, on a DOM layer or per sprite; a pass kept in the chain at zero
strength; a shader, filter or animation reading a clock other than the injected one; a filter at a
resolution below the renderer's; a linearly sampled LUT; adding another filter package without a new
entry here; turning the stack on in a production build without the software-rasteriser check;
recognising a software rasteriser from measured frame time (a clock in the plan, and the stack must
run slow before it is measured); `failIfMajorPerformanceCaveat` in the check's place (headless
Chromium created a context with it on both SwiftShader and llvmpipe); a player setting as the only
guard.

The plan, its passes and the renderer's hooks: `ARCHITECTURE.md` "Client", Rendering (Post stack).

## The connection target is run-time configuration: a shell document set before the client module runs

**Decision.** The client reads its server from a page global, the shell document `{ connection: {
uri, db, kind, fingerprint }, host }`, which the classic script `/shell-config.js` sets before the
module script runs; `kind`, `fingerprint` and `host` are optional. One resolver rejects a present
document that is wrong and never clamps it. An absent document means the development defaults in a
development build and a throw in a production build. An omitted `kind` is `test` in development and
`private` in production. `uri` and `db` are used exactly as written (trimmed) and key the stored
reconnect token and claim code (a pinned target's token is keyed on `fingerprint` and `db`);
`fingerprint`, the fingerprint of the world's certificate key, is not trimmed. `host` describes
the page's host and asks for nothing by itself, and a world's gate serving a page to a browser
never writes it. A build in which any file other than `shell-config.js` contains the playtest
database name fails.

**Why.** The same client must join a single-player world the game starts, a friends server and the
official server (see "One game, three ways to play: no code may assume we run the server"). A page
global set by a classic script is read synchronously, so the fail-loud throw stays at module scope where
no `try` in `main()` can swallow it, and the unit suites that import `main.ts` issue no request. The
`uri` rules exist because the SDK resolves its endpoint relative to the `uri` while the client keys
credentials on the raw string: a spelling the URL parser rewrites (a query, a missing trailing slash, a
`..` segment) would be keyed as one target and dialled as another. The omitted-`kind` default is the
most restricted kind, so nothing keyed on the kind is granted by omission. The dev-database refusal is
a guard by name against a released client writing into the dev loop's data.

**Rules out.** Reading `import.meta.env.VITE_STDB_*` (or any build-time server address) in client code;
fetching the document at start-up (an asynchronous read moves the throw out of module scope); deriving
the target from `location` (a desktop shell's page origin is not the server); `type="module"` on the
shell-config script or a `client/public/shell-config.js` (either fixes the target at build time);
normalizing `uri` or `db` (case, trailing slash, default port: it would orphan stored identities);
substituting a default for a present but invalid document; echoing a document value in a start-up error
(a refused `uri` may carry credentials).

The document's fields and their rules, the resolver, the Vite plugin that serves and writes the
document, and the build check: `ARCHITECTURE.md` "Client", Connection and store, and Diagnostics.

## The official server is SpacetimeDB's one production instance; player-run servers are not production

**Decision.** Exactly one SpacetimeDB instance runs in production: the official server the
operator hosts. A single-player world on the player's machine, a world the desktop shell opens to
friends and a server a host runs from the standalone package are not production instances. The
game may bundle and redistribute the SpacetimeDB server for all three.

**Why.** SpacetimeDB is under the Business Source License 1.1, whose Additional Use Grant allows "no
more than one SpacetimeDB instance in production" and does not define "instance" or "production".
The operator asked the licensor, who said (operator, 2026-11-29) that private servers players run
do not count as production and may be redistributed. The licence text and that clarification are
recorded in `docs/local-play.md` §1.

**Rules out.** A second officially hosted instance that serves players, such as a regional server,
a separate beta world or a shard, unless new terms are recorded first. Shipping the shell or the
standalone package without the bundled host because of the licence: the fallback where the player
installs the host themselves is no longer needed for licensing. Not settled here: whether tables a
mod adds would make a world a "Database Service" under the same licence (modding comes after early
access).

## The desktop shell is Electron; a preload script hands the client its connection

**Decision.** The desktop (Steam) build hosts the unchanged web bundle in Electron. A preload script in a
sandboxed, context-isolated window exposes the shell document as a read-only `__MR_SHELL_CONFIG__` before
the page's first script runs. The shell starts the bundled server as a child of Electron's main process
and stops it when the app quits. Steamworks calls stay in the main process, which calls `steamworks.js`'s
`electronEnableSteamOverlay()` before the app is ready; which build of that binding the app is to run is
"The Steam overlay's state comes from Steam's callback, through the project's own build of the binding".
On Windows the page draws through Direct3D 11:
the app passes no `--use-angle` switch. The Electron app is `desktop/electron`.

**Why.** The shell must not fork the client, the engine it renders in decides whether the suites'
coverage carries over, and the player it is chosen for may have a less powerful machine than the one
it is built on. The Electron app and the Tauri app were measured like for like on one Windows machine
(2026-12-23), with no cap and with the app's whole process tree held to four logical processors, one
processor's time and 1 GiB. Both drew every frame of a 144 Hz display either way, and neither reached
either cap. Under the cap Electron's tree used 22.1% of a processor and 130 MiB and showed its first
frame 598 ms after starting, the time at the address form left out; Tauri's used 25.2% and 151 MiB and
took 1,092 ms. Tauri's one lead is size, 2.9 MiB to download against 119 MiB, because it draws in the
system's engine (WebView2, WebKitGTK, WKWebView). The measured figures do not decide it: scored by a
rule fixed before the counted runs, they favour Tauri by two points of 75, Electron ahead on what runs
under the cap and Tauri further ahead on the download. Two judged criteria decide it, what the choice
costs the work still to build and the engine the page runs on: the small download is paid with engines
no suite here has run on, no Steam binding outside Windows, and the bundled server's child process, the
worlds and the sign-in hand-off built again in Rust. Of 135 points, Electron on every system scores 104,
Tauri on every system scores 89, Tauri on Windows, Electron on Linux and macOS scores 92. Read as
hard on Electron as the rule allows, the totals are 98, 91 and 96. On Linux with no GPU the two engines took different
paths: Chromium refused WebGL and the Electron app drew the client's 2D canvas at 60 frames a second for
14% of a processor; WebKitGTK drew WebGL in software and the Tauri app took two and a half processors to
hold 60 and fell to 47 under the cap. The Steam overlay opens and closes over both apps on Windows, over
Electron with the one call above and over Tauri through a second window the app keeps over the page.
The cap withholds this machine's processors and memory and does not slow them: no slower processor,
integrated GPU, 60 Hz display, Steam Deck or Mac was measured, and installed size, 363 MiB against 11
beside an engine the system supplies, is in no criterion.

**Rules out.** A system-webview shell (Tauri) as the Steam build, on every system or on Windows alone;
shipping the Steam build as a launcher plus the player's own browser, which has no window for the
overlay or Steam Input; delivering the shell document in
the desktop build by a fetch, by editing the bundle's `index.html`, or with context isolation off;
Steamworks or Node APIs in the page; an Electron shell that starts without both switches
`electronEnableSteamOverlay()` sets (`--in-process-gpu`, `--disable-direct-composition`): in the starts
measured no other combination gave an overlay that Shift+Tab opens, and `--in-process-gpu` alone left
the window empty; `--use-angle=vulkan` in the Electron app on Windows, under which, in the one start
that opened it, Steam's overlay drew nothing and the page all but stopped while it was open. What would
reverse this entry: the operator weighing download and installed size above the two judged criteria; or
the same comparison on a machine where frame time, CPU or memory separates the apps the other way (a
slower processor, an integrated GPU, the Steam Deck), with the Tauri app's suite passing on each engine
it would ship on and a Steam binding where Steam runs.

Confirmed by the operator after lpw-47's follow-up analysis (#1085, 2026-12-24): Electron stays the
primary shell for now, to be revisited if the Tauri app's issues find solutions.

The rule, the scores, the measurements and their conditions: `docs/local-play.md` section 2.

## The Steam overlay's state comes from Steam's callback, through the project's own build of the binding

**Decision.** The Electron app learns that Steam's overlay opened or closed from Steam's own callback,
`GameOverlayActivated`, through a build of `steamworks.js` the project makes itself: the binding's source at
commit `fa6c6af` (its release 0.4.0) with one patch kept in this repository (`desktop/electron/steamworks/`).
That build is the binary the app loads on Linux x64 and Windows x64 (`just desktop-steamworks`, which
`just desktop-build` runs). The patch adds that
callback to the binding's list and makes two faults harmless: the callback pump does nothing while the binding
holds no Steam client, and the closure that reports the floating keyboard's dismissal ignores a receiver that
has gone. The app registers the callback after every successful start of Steam, the one its sign-in makes
after a failed ticket included, and says closed at every start, so a start with no callback or no Steam reads
closed (`desktop/electron/src/steam.ts` `initSteam`). The state is `overlaySignal.ts`'s; each window's preload
answers the bridge's `overlayOpen()` from it, and as closed once a key or pointer press reaches the page, until
the next report of open; when the overlay opened during the page's request for Steam's keyboard, only a
pointer press counts (`client/src/platform/overlay.ts` `watchOverlay`). CI
builds the binding with cargo on a Windows runner and a Linux runner, from the pinned source and the binding's
own lock file, and loads each build with no Steam client running, as the app's main process would.
`cargo audit` checks that lock file with two `serde_json` advisories ignored: both need JSON text to be
parsed, and the binding parses none. On those two systems the published npm binary is not the one that ships,
and a build that fails leaves the app with no Steam binding, never with the published one; macOS keeps the
published binary. The project updates it: the patch is rebased when the binding releases, and dropped for the
published binary once a release carries the callback and both fixes. The Steam stand-in of the desktop
end-to-end run keeps the binding's shape, the callback's registration included, forgotten at each
`init`, as the binding does.

**Why.** A held direction keeps the character walking while the overlay is open: the page gets no `blur` and
no `keyup`, and nothing Electron or the page reports changes with the overlay. While registered on the running
client, Steam's callback reported every opening and closing seen on Windows (2026-12-26) across three builds,
by key, click and API and for Steam's floating keyboard; the build chosen here reported four in the probe and
more in the app (2026-12-27 and 2026-12-28), by key and for Steam's keyboard, and its keyboard fix was never
run. The window messages Steam's overlay sends tell the two apart as well, but missed one closing of 20, exist
on Windows only and are nothing Valve documents. With the published binary, or with the callback alone added,
the process aborts when Steam is started again after Steam has gone (a script under Node on Windows) and when
the callback pump runs with no client (the same on Linux); neither was tried in the app, where that process is
the main one, which also hosts the player's world. Five designs were scored by a rule whose weights were fixed
before any scoring; this one was proposed by an earlier judge, then built, run and scored by another. It is
first, narrowly: 85 of 105 against 81 for a native module of the project's own over the crate the Tauri app
pins, whose native code and sign-in ticket path would all be the project's to write and keep. The lead is one
step on one criterion. No build ran beside Steam outside Windows. One cost is accepted: if Steam never reports
a closing, a player who has only a pad stays paused until Steam next reports one, or until a key or pointer
press reaches the page (only a pointer press when the overlay opened during its request for Steam's keyboard).

**Rules out.** Reading the overlay's state from window messages, from focus or visibility events, or from a
polled Steam call; shipping the published binary, or the callback without the two fixes, on Windows or Linux; a
native module of the project's own in place of `steamworks.js`, and with it one Steamworks version across the
two apps; a second Steam library in the app's process; closing Steam's floating keyboard from the app, for
which this binding has no call, until the patch gains one and the designs are scored again; counting on a
callback registered before a second `init`, which reports nothing afterwards; and committing any part of the
Steamworks SDK (headers, libraries, redistributables) to this repository, a branch or a pull request: the
repository is public and the SDK's licence forbids redistributing it (operator, 2026-11-23), so a build takes
the SDK from its pinned Steam crate. What would reopen this entry: a
pad run in which Steam's keyboard must be closed by the app (in the three made Enter closed it, and in the
first the player's own dismissal did too); the patched build aborting in the Electron app
after Steam has gone, where the module does not; a finished module that costs no more to keep than the patch;
or the callback working beside Steam on Linux or the Steam Deck with one crate version and not the other.

The records, the rule and the scores: `docs/local-play.md` section 2 ("What tells the Electron app that the
overlay opened", "Steam's floating keyboard over the game's page", "The overlay's state: five designs scored").

## Under Steam the game reads the pad through the browser's Gamepad API, and the app calls no Steam Input API

**Decision.** In the desktop shell, as in a browser, the game and the launcher read pads from
`navigator.getGamepads` through `GamepadSource`, and the player's pad table maps what it reads. The app never
calls the binding's `input` API, so Steam treats it as a game without controller support of its own and
presents the player's pad as an Xbox pad, with Steam's own remapping in front of the table. Every pad the page
lists counts: there is no filter for a second pad's echo of a press, and no pad read over the bridge. In the
desktop shell only the window that has the focus acts on the pad. The launcher can stand beside a game window
and every page is given the same pad, so one press would otherwise act in both. A browser tab reads the pad
with or without the focus.

**Why.** Steam decides what a game that names no action set is given, and what it gives was measured on the
Windows host with one pad, a Luna pad that Steam lays out as an Xbox pad (2026-12-27, app 480, a non-Steam
shortcut with Steam Input enabled by hand). The page listed one pad with the `standard` mapping; ten presses
each of A, B and Down on the D-pad and ten pushes of the left stick gave ten down and ten up edges, all from
that pad, and no key or mouse event. The rule that reads this predates the measurement: one press
gives one press, so the browser's path is Steam Input's route and nothing more is built. The other route has
no sound footing: read in the binding's source at the commit `desktop/electron/steamworks/` pins, it cannot
name an action manifest and its controller list is read through a pointer to an array already out of scope.

**Rules out.** Calling `input.init()`, or reading Steam's actions, beside the Gamepad API: two routes for one
press. A bridge read, if ever built, replaces `navigator.getGamepads` in the game's pad read and in the
launcher's; the two are never merged. Dropping a second pad's press as an echo, and treating a key or mouse
event as the pad's: the one start that listed a pad showed neither. Started outside Steam, and with Steam
Input disabled, the page listed no pad for this one, and presses were not shown to have been made there; a
player with such a pad starts the game from Steam with Steam Input on. What would reopen this entry: a pad the
page lists twice with Steam Input on, or whose press also arrives as a key (an echo rule in
`gamepadSource.ts`); a pad the page does not list with Steam Input on (the bridge read); an entry left at
Steam's default that gives another result; or the game's own app id with an action set of its own.

The record: `docs/local-play.md` section 2, "What a pad looks like to the page under Steam".

## Where Steam draws no keyboard, a pad types on the page's own

**Decision.** A press of A on a focused text field asks Steam for its keyboard first. Where Steam is not
running, declines, or its call throws, and in a browser, the page opens a keyboard of its own over the field
(`client/src/ui/padKeyboard.ts`). Steam can also accept and draw nothing, and its call does not say so; its
overlay does, which Steam reports open when it draws the keyboard. So a request Steam accepts with no overlay
reported open within 1 second ends there, and the page's own keyboard opens
(`desktop/electron/src/steamKeyboard.ts`). Until the overlay is next reported open the app then answers both
windows without asking Steam, so the wait is paid once. While the overlay is open, and while a request is
pending, the page opens none, because Steam's may be up. Two are up in two cases: under a binding that reports
no overlay (below), and when Steam draws its keyboard after the wait. Steam's is then drawn over the page's
own and types into the same field. The open overlay holds the pad until Steam's first key, which the page
reads as the overlay gone; from then on a pad the page still sees works the page's own keyboard too. A new
request opens nothing until Steam's has closed, and after that Steam is asked again. The page's keyboard edits
the field it is open over and leaves the focus there, and its Done dispatches the Enter a player types, so no
view has code for it. Only a press asks for a keyboard: A on a focused field, or the pad press that opens the
nickname row.

**Why.** Steam draws its floating keyboard only in Big Picture mode and on a Steam Deck. In desktop mode it
declines, in a start from the Steam library as in one outside it; without Steam and in a browser there is
none. In Big Picture mode from the library, as a non-Steam shortcut, it accepted and drew nothing, with a pad
in the page's list (2026-12-30) as without one. Where it drew, the overlay was reported open 16 to 75 ms after
the call (four calls of the app; 4 to 79 ms over the 335 of the probes, on the same Windows machine), so 1
second is over ten times the slowest. The operator wants every text field of the game usable with a pad alone
(2026-12-27), and a rule that sends such a player to a real keyboard breaks that. Steam's stays first where it
draws, because it has the player's own layout and languages.

**Rules out.** A text field that a pad can reach and cannot type in; a view with a typing path of its own for
the pad; the page's keyboard taking the focus, or opening while Steam's overlay is open; an import of the
store, the catalog or a shell module in `padKeyboard.ts`, which is written for pages that have none of them; a
keyboard that opens because a field got the focus (Profile focuses Name as it opens); leaving a pad to the
operating system's keyboard: Windows 11's touch keyboard has a pad layout the player must choose, and no Linux
desktop was found to offer one a pad can work; and Steam's two other ways to a keyboard as a route for desktop
mode: `showGamepadTextInput` answers `null` at once and draws nothing, and the address `steam://open/keyboard`
draws nothing either once the app has started Steam's API, and gives the foreground to a window of Steam's,
which the game did not always get back (2026-12-28 and 2026-12-30, from the library, the second with a pad
held). The keyboard holds printable ASCII and the accented letters of French: a third language whose letters
it lacks needs them added. It has no prediction, no language's own layout and no input method (Japanese,
Chinese, Korean); Steam's keyboard has those where it draws. A Steam binding that reports no overlay (the
published one, which macOS keeps) makes every drawn keyboard read as undrawn: both are up at the first
request, and Steam is not asked again in that run. What would reopen this entry: Steam drawing its keyboard in
desktop mode; a start in which the overlay is reported open later than 1 second after the call (a Steam Deck
is not measured); a shipped system whose binding reports no overlay and whose Steam does draw; or a start from
the game's own library entry in which Steam does otherwise than from the shortcut.

The measurements: `docs/local-play.md` section 2, "Steam's floating keyboard over the game's page".

## A desktop shell's rules are one Rust crate; Electron's main process runs it as wasm

**Decision.** Every rule a desktop shell enforces on its windows, its schemes and its bridge is a
pure function of `desktop/shell-core`: which request a scheme answers and with what type, the response
headers, the world's origin for the policy, the shell document for a typed address, and the checks
behind the bridge's `openExternal` and `saveFile`. What reaches a server the shell hosts is not among
them: those rules are the host gate's ("The host gate is the only door to a bundled host"). Nor are
the checks behind the launcher's world functions, which only the shell that hosts worlds has: they
are TypeScript in the Electron app (`desktop/electron/src/bridgeHandlers.ts`, `worlds.ts`). A Tauri
shell links the crate. Electron's main process loads
its wasm build (`desktop/shell-core-wasm`, `wasm-pack --target nodejs`). `desktop/shell-core/vectors/`
states each function's expected answers; the native build is tested against every file, the wasm build
against those of the functions it exports. Whether an
address is acceptable at all stays the client's `resolveConnectionConfig`, which the launcher page and
Electron's main process import.

**Why.** Two shells are built and compared (the operator, monster-realm#1063), and one of them has no
JavaScript in its own process. A rule written in TypeScript for Electron and again in Rust for Tauri
is two rules: the path a scheme serves, the text that goes into a policy and the name a save may
carry are each a place where the second copy drifts and the drift is a hole. A crate both shells run
leaves each shell its windows, its bridge adapter, its process wiring and its Steamworks binding, and,
the Electron app's world functions apart, nothing that decides what a page may load, reach or ask of
the shell. A judge scored this layout first of four from one dossier
(`docs/refactors/desktop-shells.md`, section 7).

**Rules out.** A check written in a shell's own language beside the crate's, for anything the crate
decides; a rule in a page (the
launcher or the game) that the shell's process then trusts; a policy built from text that did not
come through `world_origin`; copying the resolver into Rust. A shell's own part may refuse more (a
request for another host on its scheme, a call from a frame that is not its window's) and decides
nothing the crate decides. If the crate is ported to TypeScript, the vectors are the port's oracle. A packaged Electron app that cannot load wasm in its main process
would reverse this entry. Packaged as a plain tree it loads it, on Windows and on Linux
(`docs/local-play.md` section 2); no start of an app packed into an archive exists yet.

## The Electron app stops WebRTC with a `Connection-Allowlist` header that lists every address

**Decision.** Every response of the Electron app's two schemes carries
`Connection-Allowlist: ("*://*:*");redirects=allow`. The text is `shell-core`'s
`connection_allowlist()`, and `answer_request` adds it for a site whose `allowlist` is set, which the
Electron app sets and the Tauri app does not. Chromium blocks WebRTC in a page whose response carried
the header without `webrtc=allow`, and the header is sent for that alone: its one pattern matches
every address and `redirects=allow` keeps redirects followed, so it refuses no request. Which address
a page may reach stays the policy's `connect-src`. The desktop spec's peer-connection test
(`desktop/e2e/shell.spec.ts`) is what holds this: it opens peer connections in the launcher page, the
game page and a frame of it, naming TCP and UDP listeners the test owns, and fails when anything
arrives. A second test there holds which app sends the header.

**Why.** `connect-src` does not govern WebRTC. Without the header a script in either page reaches any
TCP address it names as a TURN server or as a remote peer's candidate, from the page or from a frame
it makes, and has the names it gives looked up (measured, `docs/local-play.md` section 2); the
windows' `disable_non_proxied_udp` stops UDP only, a policy's `webrtc 'block'` is not held, and
Electron has no switch for WebRTC. A list of the page's origin and the world's addresses stops the
same connections but changes what the windows already rely on: in
Chromium 156 a navigation to an address off the list fails inside the network stack, before
`will-frame-navigate`, and leaves the window on Chromium's error page instead of where it was, and a
redirect inside the page's own origin is refused. The header has no parameter for navigations. The
list that matches everything leaves both as they were and still blocks WebRTC, and the operator
chose it (monster-realm#1157). Chromium's source calls the header a prototype whose shape may
change, so the guard is a test that watches sockets and not the header's text.

**Rules out.** Counting on this header for which address a page may reach; a test of the WebRTC
block that reads the header and watches no listener; `webrtc=allow`; a narrower list without the
navigation and redirect cases measured again; sending the header from the Tauri app before it is
measured in WebView2 (in Chromium a value that does not parse leaves the page unable to reach its
world).

A script that opens a peer connection in a frame ends the page's process, and the app then closes
the game window and shows the launcher: no page of ours opens one. If an Electron upgrade makes the
peer-connection test fail, the other route is a proxy on the window's session that refuses every
address but the world's; it would stand in for the proxy the player's system sets, and it is not
built.

## The host gate is the only door to a bundled host; its rules are TypeScript in the shell that runs it

**Decision.** A world the desktop shell hosts runs in a `spacetimedb-standalone` child process that
keeps its data and keys in the world's directory and listens on `127.0.0.1` at the world's internal
port, which is kept in the world's `world.json` and given to no page. While another program holds
that port, before the opening or by the time the host binds it, the host starts on another free
port, for that open alone. Each is chosen from the ports of 1024 and above that browsers connect no
page to (`INTERNAL_PORTS`) while one of those is free, else from any free port. The page dials
the world's own fixed loopback port, where the shell's host gate listens; that one has no
alternative. There the gate accepts four requests and refuses every other (its second listener, TLS
beyond loopback, open only while the host has the world open to friends, forwards the same requests
under its own `Host` names and origin, within connection caps, also serves the client page, and
answers the world's door itself): a ping, the pinned SDK's token exchange (`POST
/v1/identity/websocket-token`), that request's preflight, which the gate answers itself, and the
WebSocket upgrade of the world's `subscribe` route. Each must carry the gate's own `Host`, the game
page's `Origin` (the shell's own ping carries neither an `Origin` nor a `Sec-Fetch-Site`), no body,
and no token but one that names the issuer `localhost` under every reading of its text. The host is
sent a request the gate wrote from the parts it checked, on a connection of the gate's own, one to a
client connection; an upgrade is joined to the host only after the host's own 101. The gate forwards
nothing until whoever listens at the host's port has answered with the world's public key and signed
a new nonce with its private one, and nothing once the child has exited. The shell opens the page
only after that and a ping that came back through the gate, and stops the child when the page's
window closes or the app quits; a host an earlier run left behind is stopped only when the process
holding the recorded pid has the recorded executable and start time. A stop begins the gate's close
and sends the host SIGTERM in the same turn and waits for the gate last, and a `close()` during an
opening sends a running host SIGTERM at once, so a gate that never finishes closing, or a main
process that runs no further turn, leaves a host that was signalled. The gate's rules are TypeScript
in Electron's main process, not functions of `desktop/shell-core`.

**Why.** The host answers every origin and keeps no list of issuers: handed a token that names any
`http` or `https` issuer it fetches that issuer's keys, and its HTTP API mints identities, publishes
modules and runs SQL for whoever reaches it (`docs/local-play.md` section 5). Any page open in the
player's browser can send requests to a loopback port. The SDK sends a kept token to the exchange
and the token it gets back in the upgrade's query, so a returning player needs both requests and
both tokens are checked; the gate and the host are two parsers, so a token is refused unless it has
one reading. The gate takes the world's port before anything else is touched, so a second shell on
one world stops there and leaves the first one's host and record alone. The world's port has no
alternative because the page's kept token is found under it. The internal port is fixed by the
operator's ruling (monster-realm#1090); a browser's own refusal of a port is what may keep a page
out of one it can guess (Electron's Chromium refused both `fetch` and a WebSocket to it), and the
gate's and the shell's own requests, made by Node, meet no such list. A fixed port can also be taken
in advance, and a child that finds its port taken lives some 50 ms longer, in which the program that
has it can answer for it; the public key is anyone's to read and a token an earlier host signed can
be kept, so the host is told from that program by a signature over a new nonce, which takes the
private key. The rules are TypeScript because the gate is a listener in Node: the crate ("A desktop
shell's rules are one Rust crate") exists so that two shells do not each write a rule, Electron is
the shell (monster-realm#1085), the Tauri app hosts no world, and a pure function called through
wasm for every request would have one caller.

**Rules out.** Handing a page the host's own address; an address drawn anew at every open; recording
the alternative an open took; judging the internal port taken before the host a killed shell left
there has been stopped; taking a live child, an answered ping or the public key for proof of who
listens; forwarding by copying the client's request or any header of it; a route added to the gate
without a check of everything it carries; opening the page before the ping through the gate;
signalling a recorded pid on the pid alone. Not defended: a web page that finds the internal port
reaches the host without the gate, except where the browser refuses the port (only Electron's Chromium
was measured to refuse one), and so does a program on the machine, under any account. A program that takes the port at the moment the host dies under
an open world is met only by the owner session's own proof, which takes a token up to five seconds
old ("The owner token goes only to a host that proved it holds the world's key"). A program that
passes each request on to another running host with a copy of the world's keys is answered with that
host's signature. The gate does not verify a token's signature: the host does. A second shell that
hosts worlds moves the gate's rules into the crate.

## The owner token goes only to a host that proved it holds the world's key

**Decision.** The shell is the owner of every world it creates. The token that published a world is
kept in the world's directory in a file the user alone can read (mode 0600; on Windows an ACL that
grants the user's SID and inherits nothing) and is read only by Electron's main process, which
sends it only to the world's host, on the host's own address and never through the gate
(`desktop/electron/src/publish.ts`). Before the first request that carries it, the host answers
`POST /v1/identity` with a token signed by the world's private key and issued within five seconds;
every later request of that session rides the connection the proof came on. The page plays as an
identity of its own: the main process reads the page's stored token in an isolated world of the
page, takes the identity only from a token the world's key signed, and admits it with the owner's
`set_world_access`. The door of a world opened to friends has the owner admit a joiner the same
way: an identity from a token the world's key signed, or one the host minted for that owner session,
whose token the joiner is given. A refusal shown to the player holds no token.

**Why.** The owner can republish the module, run SQL and change who is let in; a page that held the
token would hand all of that to any script that ran in it. The host's address is in its command
line, and a child that is alive does not prove who listens there: another program on the machine
can take the address first, and would be sent the token. Only the world's host can sign with the
world's key, and it mints the token as it answers, so an old token read from a page proves nothing.
The shell document carries no token, so for the host's own page the shell learns which identity to
admit from the page, and believes only a signature.

**Rules out.** The owner token in a shell document, a page, a log, a command line or a copy of a
world's data; a request with the owner token on a connection that has not carried the proof, or
through the gate, or a gate route added for publishing; admitting an identity a page names without
a token the world signed; a storage key of the client's copied into the shell. Not defended: a
program running as the same user reads the token file.

## A world's upgrade is undone from a copy, by one file's say

**Decision.** A world's `state.json` records, as `module`, the SHA-256 of the module its data was
last published with and, as `ordinal`, the release ordinal of the build that published it. The
ordinal is `RELEASE_ORDINAL` in `desktop/electron/build.mjs`, which the build writes into
`module.json` beside `sha256` and `profile`; a `module.json` whose `ordinal` is not a safe integer
of at least 1 cannot be read, and that build creates and opens no world. Both are recorded in one
write, when the world is created and in the write that ends an upgrade. Every other rewrite of
`state.json` keeps the ordinal it finds, so after a restore it names the release of the data put
back.

Opening a world whose `ordinal` is greater than the build's is refused before the opening starts,
from the world's own button and from "Play and open to friends" alike: before its port is held,
before a host that a dead shell left running on it is stopped and before a missing certificate is
made. The shell changes nothing in the world's directory or in its copy, and stops no process. The
opening's own steps hold the same refusal, ahead of a restore, a removal of leftovers or a copy, for
a record that changed after it was asked. A host left running on such a world keeps running, with
its `host.json`, until a build that opens the world stops it or the world is deleted. The player is
told that the world was last played on a newer version of the game and to update the game. The
ordinal alone decides this, even when the recorded hash is the build's own, and the world stays
listed and can be deleted; deleting it stops a host left on it, as for any world. A lower, equal or
absent ordinal is not refused: an absent one counts as older than every build, and equal ordinals
with different hashes are two builds of one release, which upgrade in either direction. A world
already on the build's module has no ordinal written by the open. A malformed `ordinal` makes
`state.json` unreadable, and so does a key or a value the build does not know, whatever the ordinal
beside it: the world is listed as one that cannot be read, opens for nobody and can be deleted. A
release that adds to `state.json` is met by earlier builds that way, not with the newer-version
refusal.

Opening a published world that passes that check and whose `module` differs from the build's copies
`data/` to a directory beside the worlds while no host runs, then, with the host up, writes
`upgrading` into `state.json`, publishes the embedded module over the data, calls `sync_content` as
the owner and records the new hash and ordinal in the one write that also clears `upgrading`. An
open that finds `upgrading` puts the copy back before any host starts and, unless the module the
world is back on is this build's, refuses that open and tells the player this build cannot open the
world; the open after it tries the upgrade again. The copy stays after a finished upgrade until a
newer whole copy replaces it or its world is deleted. The copy never holds the owner token, and no
step asks the host to delete data.

Whoever cuts a release of the newest release line raises `RELEASE_ORDINAL` by one in that release's
own commit, whatever the release changes: a change to reducer logic alone or to content alone
changes the module and has to be ordered too. A fix released on an older line keeps that line's
number: it and the release it fixes are two builds of one release to each other, and it refuses the
newer line's worlds; a new highest number would let old-line code be published over a newer world.
No other two releases share a number, and the number is never lowered: lowering it would make every
world published by a build with the higher number refuse to open. A release that forgets to raise
it carries the number of the one before, and the two are then indistinguishable from two builds of
one release: each upgrades the other's worlds, so between those two the older publishes its module
over a world the newer one played. Nothing checks that a release raised it.

**Why.** A hash says that two modules differ, not which is later. An older build that publishes over
a newer world's data gives the player old rules and content with no notice, and the next real
upgrade then replaces the one copy with the downgraded data. The order is a constant the release
raises because the build receives the module as a file named by its hash, which carries no number
that orders it. The host keeps the module inside the data directory, so a copy of `data/` holds the
data and the module that data was published with, and putting it back needs no other build of the
app. The shell can die at any step, and a host cannot say afterwards whether a publish it was cut
off from changed the data; a mark written before the publish and cleared with the new hash, in one
atomic write, is a record that cannot disagree with itself. That holds for a process that dies; the
tests simulate no lost write, so durability across a power loss is not verified. A restore that copies from a kept backup
can itself be cut short and run again. A player who meets a refused upgrade on a newer build still
has the world on the build they had.

**Rules out.** Deciding whether to restore from anything but `state.json` (a leftover directory, the
host's answer, the module hash the host reports); moving the copy into place instead of copying it
back; removing the copy when an upgrade finishes; a copy made while a host runs; `--delete-data` or
any request that clears a database; a copy inside the world's directory, where deleting or copying
the world would carry it. A death after the copy and before the mark leaves the world as it was,
and the next open upgrades again without telling the player.

For the order of releases it also rules out: `CONTENT_VERSION`, alone or in a pair (it does not
order a logic-only release, and the module file carries none the build could read); git history or
commit time (a shallow clone counts one commit for every release, a source tree may have no
history, and commit time puts a late fix of an older line above a newer release); build time (two
builds of one release would differ, and a rebuilt old release would outrank a newer one); opening a
world with a greater ordinal because its hash is the build's own; raising the recorded ordinal when
a world on the build's own module is opened (the record would stop naming the data's release, and a
return to an earlier release with the identical module would be refused); a second check once the
host runs (by then the host has written under `data/`); asking only inside the opening's steps (an
opening has by then stopped a host left running and made a missing certificate).

## The Electron build embeds the module it is given by hash, and no other

**Decision.** The module a world is created with and upgraded to is an input of the desktop build.
`just desktop-build world` embeds the artefact `just release-module world` wrote, by the hash that
recipe recorded; `just desktop-build open_join` embeds the build for anonymous play, for
development and the desktop e2e; `just desktop-build` embeds none, and that app lists and deletes
its worlds and refuses to create one or open one from the list. `desktop/electron/build.mjs`
refuses a file whose SHA-256 is not the one named or whose `mr_build_profile` section names another
profile, and the app checks the file against the recorded hash before every publish.

**Why.** The `world` build enforces ownership ("Ownership is enforced unless a dev feature switches
it off") and the `open_join` build does not, so which one a shell carries decides who can play, and
a world's recorded hash decides whether its data is upgraded. A build that picked whichever
artefact it found would ship the unenforcing module to players, or upgrade a world to a module
nobody chose. In an app whose build names no account service for worlds, a player on a `world` build
can create, open, upgrade and delete a world and connect to it, and every reducer they would play
through answers `ownership required`.

**Rules out.** A default module; falling back from one profile to the other when an artefact is
missing; a packaged build made with `open_join`; reading the module from the working tree at run
time; relaxing the module's ownership rule so that a local world is playable before sign-in.

## A pinned world gets a browser session of its own; the world's certificate is written by the shell's own encoder

**Decision.** The Electron app opens a pinned world in the session partition
`persist:mr-pin-<fingerprint>`, whose certificate check accepts a server only when the SHA-256 of
its certificate's public key equals the pin exactly; the certificate's name and issuer are not read.
The default session, which every unpinned world uses, gets no check of the shell's
(`desktop/electron/src/tlsPin.ts`). A world's own certificate is written by a small DER encoder on
`node:crypto` (`worldCert.ts`), over an EC P-256 key that is never replaced, and both are kept in
`<world>/tls/`, outside `data/`.

Two records cross between the sessions and nothing else of a page's storage: the key and pad tables
and the text size (`desktop/electron/src/settings.ts`). The game preload puts the shell's kept ones in
the page's storage before the client runs, once for each window, and hands the page's back when they
change; the main process takes them from the game window alone, keeps what the client's own parsers
answer, written again, in `player-settings.json`, and a kept record wins over the page's own.

**Why.** Chromium keeps a session's verdict on a certificate for the session's life, and setting
another check does not clear it, so one session can hold one pin. Binding the key and nothing else
is what lets the shell refuse a certificate an authority would accept. Node cannot issue a
certificate by itself, and a dependency that does would be more code holding the world's private
key, for about 50 lines of DER. A key outside `data/` keeps the upgrade copy free of it. A player's
hands and eyes are the same in every world, and the partition is there for the certificate's verdict,
so the two records that describe them follow the player; a reconnect token, an address or a notice
belongs to one world.

**Accepted.** Where two sessions held different tables before the shell kept any, the first world
opened decides. A change is looked for every second and when the page goes, so one made in the last
second before a window is destroyed (its host died, its server showed another certificate, or the
page hangs while the app quits) or its page crashes is lost to the kept record. A key's name is any
short run of letters and digits, as the client's parser has it, so a script running in the game
page could spell data into a table. What keeps one out is the shell's own bundle and the page's
policy; a list of the keys that exist would still let their order spell it, and would drop the
remap of a player whose key it missed.

**Rules out.** One shared session whose check is swapped; a pin compared by prefix, in another
encoding or as an empty value; reading the certificate's name or issuer; a new key when the
certificate is damaged or missing (it is written again over the same key, with the same
fingerprint) or when the key cannot be used; the key in the data directory or its copy; a pin in
the Tauri app, whose webview cannot enforce one (it refuses the address instead).
A storage port or a verb on the shell bridge for the settings (the page would be handed a write into
the shell); carrying any other key of the page's storage, or the text a page sent as it was sent.

## The game page's policy allows `'unsafe-eval'`, and names the world's server over `ws` and `http`

**Decision.** A desktop shell serves the game page with `script-src 'self' 'unsafe-eval'`. Its
`connect-src` holds the page's own origin and the world's server under both schemes the client
reaches it by: the WebSocket origin, and the same host and port over `http:` (`https:` for `wss:`).
A world whose player turned telemetry on has one more source there, the build's telemetry origin
(see "A target's kind gates telemetry and account sign-in: servers we operate get both, and a
single-player world's telemetry is its player's choice"). Nothing else is in that directive, and the
launcher page's policy allows neither.

**Why.** The pinned SpacetimeDB SDK writes its row serializers as text and compiles them with
`Function(...)`: without `'unsafe-eval'` the connection fails, whatever the renderer does (measured,
`docs/local-play.md` section 2). The same SDK exchanges a kept reconnect token at
`/v1/identity/websocket-token` over HTTP before it opens the socket, and Chromium does not let a
`ws:` source stand for `http:`: under a policy naming the WebSocket origin alone, a relaunch never
reconnected (measured, `docs/local-play.md` section 2). The page's own origin is there because the prediction
wasm module is fetched from it.

**Rules out.** Dropping `'unsafe-eval'` while the client uses this SDK; a scheme-only or wildcard
source in `connect-src`; reading the policy as the guard against injected script. What keeps foreign
script out of the game origin is that none loads (`script-src 'self'`, no inline script) and the
client's text discipline; the policy does not stop evaluation of text a script already running there
builds. An SDK that compiles nothing at run time removes the first allowance; one that sends the
token on the socket removes the second source.

## The client reaches its host through ports cut where a second host needs one; a shell supplies them through one page global

**Decision.** A capability the client takes from whatever hosts its page (a browser tab, or a
desktop shell) has one owner in the client. Where a second host must provide it differently, the
owner is a port: a module under `client/src/platform/` that exports plain functions and holds the
browser's code as the default. Where every host provides the same web API, the owner stays a narrow
structural type the real global satisfies or a DOM registration the client makes. A shell supplies a
port's function through one page global, the shell bridge, set before the client module runs by the
hook that sets the shell document; it holds functions only, and a verb it does not hold runs the
browser's code. Every shell implements the same bridge, so one bundle runs in a tab, in Electron and
in Tauri. The first port is the hand-off to the operating system: open an address outside the game,
save a file the client made.

**Why.** The recorded shell is Electron, and the Steam overlay has a measured route in Tauri too
(`docs/local-play.md` section 2), so a comparison of the two shells may still reverse the choice. A desktop
shell refuses `window.open` and navigation off its own origin, a blob download is not known to work in
every webview, and Steam's calls have no web API, so some capabilities cannot be reached through the web
platform alone. Storage, input, size and visibility are the same API in all three hosts: a wrapper
around them would have one implementation and nothing to adapt.

**Rules out.** One host object carrying every concern; choosing the adapter at build time (one bundle
per shell, and shell code in the client tree); leaving everything to the shell's own handling of web
APIs (no route for a call with no web API); a port for a concern no second host needs; a bridge that
hands the page an object of the shell's, or a bridge function that acts on what the page sends without
checking it in the shell's own process. Whether a shell's page may call into the shell at all is that
shell's security posture. The operator allowed the bridge (2026-11-27, #892), limited to the verbs the
plan names, and the Electron shell's spec (lpw-11) exposes the bridge's functions beside the shell
document. A shell that exposes none still fits, because the browser's code runs and it handles those
web APIs itself.

The call sites, the plan and the judge's scores: `docs/refactors/client-platform.md`.

## `main` of the Electron shell is an outline of named parts; a page's verbs are built and registered in that page's part

**Decision.** `main` in `desktop/electron/src/main.ts` holds as statements what must happen before
the app is ready (the Chromium switches, Steam and the account session, the two schemes) and its
app events, and calls a function of the same file for each other job: `listedWorlds`, `gameBridge`,
`launcherBridge` and `openFirstWindow`. A function the main process answers for a page is built and
registered in that page's part. A handler nothing else reads is built directly above its
`ipcMain.handle` line, and the line names the arguments it passes on and asks its own page's caller
check. A handler two pages share, or one an app event reads, is built in `main` and handed to each
part that uses it, as the worlds handlers are; each page still has a channel and a line of its own,
and the handler is told whether its caller is its page. The other layers a function is written
in, and the Tauri app's commands, keep their shape.

**Why.** The registrations are where the shell decides which page may ask its main process for
what: a link to open, a file to write, an account token, a world's ticket, a world to create or
delete. In one function that wires both pages, a line that asks the other page's check compiles,
and a handler's construction and its line stand in two runs with other functions' lines between
them. A part for each page declares that page's caller check alone, so a line that asks the
other's does not compile, and it puts a handler beside its line where only that page uses it. A
function of the worlds list and a shared handler have two named places.

**Rules out.** A helper that forwards whatever a page sent, or one that asks the caller check on a
listener's behalf: with the check taken out a listener only renames its arguments, and the next
author passes the handler itself. A registration that answers two pages on one channel, or a
handler that asks `senderIs` itself in place of being told. A record of channels for each bridge
type, with `main` registering from an object checked against it: a loop and a mapped type in place
of statements that read at sight, to refuse a channel with no registration. The compiler refuses
that already where `main.ts` imports the channel; where only a preload does, the function fails at
its first call. A list of the places in a document as the remedy: nothing holds the next author to
it. Functions for the opening statements or the app events: they bring no function's lines
together. The page parts in a module of their own: a move, which would have to be handed, or
export, the module-level bindings they read. The account session or a handler as a module-level
binding: it changes what owns state. A type that ties `ShellHost` to `ShellBridge`: the two differ
on purpose in what a member answers.

It amends no recorded decision. "Code leaves `client/src/main.ts` into owner modules under
`client/src/shell/`; `main.ts` stays the composition root" is the client's, and is not extended to
the shell's `main.ts`: no module-level binding there changes owner.

The facts and the four remedies with a judge's scores: the plan `desktop-bridge.md` under
`docs/refactors/`, kept in history at `9d172b21`.

## The launcher's page asks before a world is deleted and shows the shell's messages; the main process keeps its checks

**Decision.** In the Electron app the question before a world is deleted, and what the shell tells the
player about a world that closed, did not open or could not be joined, are frames of the launcher's
page, not message boxes of the operating system's. The page calls `worlds.remove` once the player has
chosen Delete. The main process still refuses a call that does not come from the launcher's page, names
no listed world, or comes while a world is open or another action is in flight; that the player was
asked is the page's word. A message is held in the main process until the page names it as closed.

**Why.** A pad cannot answer a box of the operating system's, and a player in Steam's Big Picture mode
may have nothing else. The launcher is the app's own bundled page under a policy that runs only its own
scripts and lets it connect to nothing, and what a player types or another computer sends reaches it as
text. The launcher is often opened in order to say a message, and the launcher beside a world that is
open to friends is loaded again as that world closes: a message handed over at the first asking would
be lost with the page that took it.

**Given up.** A launcher page that had been taken over could delete a listed world with no box in its
way. It could already open any listed world and open one to friends.

**Rules out.** A verb on the game page's bridge (`__MR_SHELL_HOST__`) that deletes a world or answers
the question: the game page renders what other players send, and gets neither. A second confirmation in
the main process beside the page's: it would be the box again. A message the main process forgets as it
sends it. Two boxes stay the operating system's: the app that cannot start has no page to say so in
(`dialog.showErrorBox`), and the game page's save box asks for a path, which is its own question.

## Local-play budgets are measured medians with stated headroom, on one machine profile

**Decision.** A single-player world and a friends server hold these budgets, each about one and a
half times the median it derives from, measured with the server confined to the two threads of one
core and 2 GiB:

| | Single-player world | Friends server |
|---|---|---|
| Memory | 330 MiB | 330 MiB |
| Idle CPU | 1.4 % of one thread | 1.0 % of one thread |
| Start-up to playable | 800 ms | 800 ms |
| Disk growth | 12 MiB per hour | 68 MiB per hour |

The friends-server memory and disk numbers are a walking-only floor, set again when battles and
trades are measured. Work that changes what the server does per tick, per connection or at start-up
re-measures and holds these.

**Why.** The server runs on the player's machine beside the game, so its cost is the player's, and a
budget nobody measured is either ignored or blocks the wrong change. The measured costs are small and the
three runs of a condition agree closely (the record gives the spread), so a budget near one and a half
times the median catches a real change without tripping on noise. The cost that never stops while someone
is connected is the movement tick, which commits a transaction five times a second even when every player
stands still.

**Rules out.** Raising a budget without re-measuring and rewriting the record; comparing a run on another
machine, without the constraints, or in another condition to these numbers (clock and disk speed are not
modelled; a run on real low-end hardware replaces the profile and the numbers together); reading the
friends-server memory and disk numbers as a ceiling for play with battles and trades.

The medians, each measure and the condition it is taken in, and the method: `docs/local-play.md` §6
and §7.

## A target's kind gates telemetry and account sign-in: servers we operate get both, and a single-player world's telemetry is its player's choice

**Decision.** The shell document names the target's kind (`official`, `test`, `local` or `private`),
and the kind decides at run time whether the client sends telemetry and whether it offers an account
sign-in. `official` and `test` get both; on an `official` target the sign-in is OIDC in a browser
and the shell's Steam sign-in in the desktop shell. A `local` target gets telemetry only when its
document carries `connection.telemetry: 'on'`, and never an account sign-in; a `private` target gets neither.
The telemetry resolver takes the kind and the document's flag as required inputs and decides on them
before it reads any env value, so a `private` target, and a `local` one without the flag, resolves
disabled and the OpenTelemetry SDK never loads. The resolver of the document refuses `telemetry`
with any value but `'on'` and with any kind but `local`, and it refuses kind `local` for a `uri`
whose host is not loopback, so the flag can only describe a world on the player's own device.

The flag is the stored choice of that world's player. The Electron app keeps it in the world's
`state.json` as `telemetry: 'on'`; a world is created without it, and a state with no such key reads
as off. One launcher call, from the launcher window alone and for a listed world alone, reads and
writes it, from the toggle in that world's settings, and it writes that world's state and no
other. A change is refused while another action on the shell's worlds is in flight; a read is
always answered. The shell reads the stored choice when it opens the world and writes the flag into
the document it gives the page, so a change takes effect the next time the world is opened. A build
that names no endpoint refuses the call, and its panel says the build sends no telemetry.

Two more gates stand behind the document. The game page's policy names the endpoint's origin in
`connect-src` only for a world whose choice is on; the shell core builds that policy from a checked
value (`https`, a host, an optional port, nothing else), and every other page's policy names no
telemetry origin. The ingest allows two page origins, each by exact equality: the one it is configured with
and the desktop page's `mr://app`; it answers `Vary: Origin` and allows no credentials.

The OTLP endpoint stays a build value, `VITE_MR_OTLP_ENDPOINT`; the run-time decision is only
whether to use it. The Electron build reads the same value the client's build reads and refuses to
build with one that the shell core refuses (anything but an `https` origin) or that a URL parser
reads as another origin than the shell core does, so the page and its policy name one endpoint.

The client reads the build's login issuer in one module-scope assignment that keeps it only for
`official` or `test`, and hands the connection the client id under the same kind test; outside the
shell's sign-in that one issuer value decides both whether the connection signs in and whether the
Profile screen offers Sign In. `SIGN_IN_MODE` is `'shell'` for an `official` page in a desktop
shell that offers `accountToken` (no OIDC client; the offer is the shell's), else `'oidc'` with an
issuer and `'off'` without. With sign-in off the connection builds no OIDC client, so every
connection is anonymous and no OIDC request leaves it whatever its URL or storage holds. Toward
`local` and `private` the one sign-in a browser page can make is for a world's ticket, only when the
build names a ticket issuer, through an OIDC client built apart from the connection; its token goes
to the account service's ticket route alone. A production document that omits `kind` resolves to
`private`, so it gets neither account sign-in nor telemetry. The control reads "Sign in / create
account with <provider>", under the build's provider name or the issuer when the build names none,
because registration happens at the provider (operator ruling,
<https://github.com/mdrewt/monster-realm/issues/588>).

**Why.** The same build joins worlds we do not operate (see "One game, three ways to play: no code
may assume we run the server"). Metrics from a friend's or a single-player world would reach our
ingest carrying the client's address, timing, build and device class though the player never used
our service. A world the desktop app hosts runs on its player's device, and the measurements are
of that player's own page, so that player can give them away; the choice is off until they make it
(`decision-defaulted:world-telemetry=off-until-opted-in`). A friend's page is served a `private`
document, so a friend who joins an opted-in world sends nothing: they did not choose, and the host
is not us. The host's own page stays `local` while the world is open to friends and follows the
host's choice; what it sends then includes how late it draws the other players' characters, a
timing with no name in it. The loopback rule keeps a served document from claiming the one kind
that can carry the flag for a server elsewhere. The policy gate means a page that started its
exporter without the stored choice still reaches no endpoint, and the ingest's exact origins mean
no other website can use a visitor's browser to post there.

The account token is our issuer's id_token addressed to the build-wide client id, so a host that
received it could replay it against the official server. The Sign In control follows the value
`connect` received, so it shows exactly where a sign-in can start and the two cannot disagree; with
no issuer the prompt says accounts are not available on that server. The issuer and the provider
name are build values that reach the client at this one seam, and no client logic assumes a
provider, so each build can point at its own OIDC provider. Both gates are allow-lists, so a kind
added later is off until someone classifies it. The kind is the host's claim and is trusted exactly
as far as the client code the host serves; a host that claims `official` or `test` can send its
players' metrics to our ingest, which is accepted (the metrics carry no account identity).

**Rules out.** Gating either on a build-time flag or on the page's `location` (the build must not
know its server; a desktop shell's page origin is not the server); a deny-list of `local` and
`private`; moving the telemetry endpoint into the shell document (a friends host copying our
document would carry it). One choice for every world, or a choice kept in the page's storage (every
world's page has the origin `mr://app`, so one world's choice would be another's); reading
`telemetry: 'off'`, `true` or any other value as a choice (the resolver and the state parser refuse
it); repairing a document that carries the flag with the wrong kind; naming the endpoint in the
policy of a world left off; an ingest that reflects the request's origin, matches it by pattern or
answers `*`; an opt-in for a `private` target. Reading `import.meta.env.VITE_MR_OIDC_ISSUER`
anywhere but that one assignment, or deciding the OIDC Sign In control from anything but the value
`connect` received (a second read or a second kind test lets the control and the connection
disagree); treating the hidden control or the empty issuer as a complete off switch (hiding is
presentation: a hidden button still dispatches, so the `claimSignIn` command checks the offer
itself; and an OIDC client built with an empty issuer still runs the token exchange for a tab that
holds a stored refresh token or a sign-in redirect's code, fetching discovery from the page's own
origin, which is why `'off'` builds no client at all). Client logic that assumes a provider, or a
provider label derived by parsing the issuer URL (the OIDC flow already refuses an issuer it cannot
use). A per-world sign-in changes the sign-in gate and its tests, not a side path.

**Accepted.** The choice lives in the world's directory, so a directory copied by hand to another
device carries it. A build from before the key lists a world whose choice is on as unreadable, as it
does for any key it does not know (see "A world's upgrade is undone from a copy, by one file's
say"), and reads it again once the choice is off. The Electron build refuses an endpoint written
with its scheme's default port (`:443`), which the client's build accepts.

The resolver, the issuer read, the sign-in modes, the e2e build's placeholder issuer and the two
tests that hold both gates: `ARCHITECTURE.md` "Client", Connection and store, and Diagnostics.

## The desktop shell keeps a single-player or friends world's reconnect token on the device; a browser keeps every target's per tab

**Decision.** A page in a browser keeps the anonymous reconnect token per tab (`sessionStorage`) for
every kind. The desktop shell keeps a `local` or `private` world's token on the device (the origin's
`localStorage`), and every other kind's per tab. The shell is known by the shell document's
top-level `host: 'desktop'`, which the desktop shell writes and a browser page's document leaves
out. The client uses exactly one area, never the other: a blocked area means an anonymous connect,
not a fall back. A `local` or `private` target kept per tab first removes every token key from
`localStorage` (tokens a page left there earlier, for any target) and no other key; the desktop
shell removes none. The key is derived
from the target's `(uri, db)` in both areas (from `(fingerprint, db)` for a `wss:` target whose
desktop shell document carries a fingerprint), and the rule that withholds the token after two
rejections since the last successful connect is the same in both (the token is withheld, never
deleted). Only an anonymous build's token is saved; the account-kind marker, the guest-claim code
and the OIDC flow stay in per-tab `sessionStorage` for every kind.

**Why.** A browser may be a shared or public computer, and a world finds the player's character again
by their account (one character per account in a world; a check under a handle another identity holds
moves the character), so a browser needs nothing past its session. The desktop shell's storage belongs
to one player's device, so a relaunch resumes the same identity with no ticket request.

**Rules out.** `localStorage` for a page in a browser; falling back from one area to the other; saving
an account token in either area; keeping a ticket or an ID token in any storage. Accepted costs: a
device-kept token is readable by every script in the shell page's origin for as long as it is stored,
so whatever serves the page must keep foreign script out of that origin; and a successful anonymous
connect after two failed verifications replaces the stored token for good.

The persistence rule, the token gate, the forget step, the connection options and the tests that
hold it: `ARCHITECTURE.md` "Client", Connection and store.

## The e2e job lists the tests that passed only on a rerun; a flake stays in `docs/e2e-flakes.md` until its fix merges

**Decision.** The CI `e2e` job judges each shard by its highest attempt and lists every test that
passed only on a rerun: `unexpected` on a lower attempt and `expected` on the highest. Beside them
it lists every test that passed on its highest attempt after repeating its setup there, each
repeated setup listed with its failed check and the walk's held steps as the server dated them. One
test repeats its setup: np-a.9's held walk (the remote-walk test with a step every other tick) sets
up its held walk at most three times in all (at most two repeats), never its assertions. When a held
walk's stream fails one of its stream checks (`PRECONDITION:` or `INCONCLUSIVE:`), the test repeats
the setup only if a held step reached the server late: 200 ms or more after the tick that wrote the
walker's Idle row, or with its lateness not measured from that tick (`≤50`, `?`), or, for one gap
named below, if the step off the start tile did. For the checks that name the gaps they fail on,
only a late step on a tile of a named gap counts (a step is on the tile it moved onto). A step that missed two ticks is explained by a late step on the tile that ends
any one of the named gaps. Two changes on consecutive ticks are explained only when every named gap
has a late step on the tile that starts it or the tile that ends it (one step on a tile two gaps
share serves both). The step off the start tile follows no step and is not dated, so the rule reads
it from the watcher's frames: when the tile next to the start tile is first drawn Idle, the one gap
that starts on it counts as explained, and the record names the tile. For the checks that name no
gap (the Idle-row count, the two median checks, the inconclusive check), a late step anywhere in the walk explains the failure. When a failed check is
explained, the test records it with the held steps, walks the walker back unheld and holds a new
walk; when three held walks fail, it fails with a message that begins `SETUP:`. A failed check that
no late step explains fails the test at once with a message that begins `STREAM:`, with the held
steps and the records of any earlier repeated setups. The rule's limits: under load, late steps
where the rule reads them still excuse a check, so a fault that coincides with them is repeated; the
rule reads only the first check a stream fails, so a setup repeated for that check is not examined
by the checks after it; a check broken on the watcher's side (a frame stall of about 100 ms or more)
with every held step on time fails at once, a false red the rule accepts to catch a fault that
leaves the server's dating on time; and a watcher's frame stall that hides the Walking row on the
tile next to the start tile makes it first drawn Idle, and so can excuse the gap after it. The
FIXTURE checks run on every held walk and every walk back; the drawing checks run once, on the first
stream that meets every stream check. A failure of either fails the test at once. Each list goes to a table in the
run's step summary, complete and on a failing run too, and to one annotation per test. The listing
changes no verdict: a green highest attempt still passes the job. Playwright `retries` is unset, so
a rerun of failed jobs is the only second attempt of a test, and a report's `flaky` count stays a
failure. `docs/e2e-flakes.md` registers the e2e flakes whose fix has not merged, each with its
evidence, its verdict (product or test) and its next step. The change that fixes a flake deletes its
entry. A test the rerun listing names that has neither an entry nor a residual row of its own is a
new flake and gets an entry; a test listed only for a repeated setup does not. A flake that its own
row holds may stay a row until a study takes it.

**Why.** Before the listing, a test that failed and then passed on a rerun left no mark on the run.
The only way to find one was to read the attempt-1 jobs of every rerun run by hand. Failing a run
that needed a rerun would instead turn every flake into a red `master` and push reruns into fix
slices. GitHub caps a step's annotations, so the summary table is the complete list. Up to that cap,
the annotations let a later tool count rerun-passed tests per run through the check-runs API without
reading logs. A single register keeps a flake's evidence in one place until a merged fix makes it
history. np-a.9's stream needs each held step to reach the server inside one 200 ms tick after a
release that crosses the browser and the Playwright process, and a loaded shared CI runner now and
then delays that path past the tick, a delay no player's client has. Repeating only the setup keeps
one walk's runner delay on the release path, where the rule can see it, from failing a run, while
the drawing is asserted once, so a product fault in what the watcher draws stays red, and every
repeat stays visible beside the rerun-passed tests. Every recorded stream failure that no forced
fault caused had a held step that reached the server 200 ms or more after its tick, or a step off
the start tile that was published a tick late. In every recorded failure of a step
missing two ticks the late step was on the tile that ended the failing gap: a late step lengthens the gap it ends, and cannot lengthen the gap after it. In the two CI
`STREAM:` failures of two changes on consecutive ticks that were studied, the late step was on the
tile that started the gap, 200 ms after its tick, and the step that ended the gap was on time: a
step that reaches the server just after a tick is published one tick late, and when its slot is over
by then that tick writes its tile as an Idle row at once; the walker releases the next step on that
row, and the two tiles reach the watcher one tick apart. Passing runs under load had late steps
too, so a repeat needs a late step where the failed check looks. A late step off the start tile
shows the same way, as an Idle first row on the tile it moved onto. An intermittent server- or
store-side fault with every step on time fails at once rather than passing as runner noise.

**Rules out.** Failing the `e2e` job for a test that passed on a rerun; a silent repeat of any
assertion, or of a setup the job does not list; a flake entry that outlives its merged fix; a second
flake list beside the register.

The script, its output lines and what a register entry holds: `ARCHITECTURE.md` "Verification
layout".

## The party is read through an `(owner_identity, party_slot)` index

**Decision.** Every read of a player's party on a per-input or per-tick path goes through a btree
index over the private `monster` table's `(owner_identity, party_slot)`, as the range from slot 0 up
to `PARTY_SLOT_NONE`, which yields the party in slot order; the heal, once per heal, still reads by
owner. Reads that need every monster an owner holds keep the single-column owner index.
`PARTY_SLOT_NONE` is `u8::MAX`, held by a compile-time assert, because only then does the range mean
"not in Storage".

**Why.** Storage has no cap, and the owner filter read every monster the player held on every input.
Measured on 2026-11-16 (the load driver, 20 clients, median of 5), with 1,000 Storage monsters
`enqueue_move` cost 13.9 times its cost with one, and through the range 1.37 times, with a control
showing that the remainder follows the table's size, not the owner's Storage.

**Rules out.** Reading the party on a per-input path through `owner_identity` and dropping Storage
rows; capping
Storage to bound per-input cost; a `PARTY_SLOT_NONE` other than `u8::MAX` without changing the
range.

The two indexes, the reads on each and the assert: `ARCHITECTURE.md` "Schema and privacy model".

## Owner views are rebuilt only when dirty

**Decision.** The client rebuilds an owner view from the SDK cache only when that view is dirty. A
view's own insert and delete handlers mark it; there is no update handler and no per-row store
write. Every view is marked when the store is reset (a drop, the start of an attempt, or an
attempt's watchdog expiring) and when the base subscription applies; a connection build marks
nothing. A view is cleared once its reconcile
returns; a throw leaves that view, and the later dirty views of its try group, dirty for the next
batch. Every non-view row handler is wrapped so that a throw marks every view, schedules the flush
and rethrows.

**Why.** Measured on 2026-11-16 with 1,000 Storage monsters (node, median of 400), rebuilding every
owner view (thirteen then) on every batch cost about 0.5 ms, even for a batch of only `character`
and `player` rows, which arrives on every movement step, and the dirty set brings that batch to
about 0.0005 ms. A view's update arrives as an unordered insert and delete pair, so a rebuild stays
whole-view and is read from the cache; only how often it runs changed. The SDK's dispatch loop has
no try/catch, so a throwing row handler skips the rest of a message whose rows are already cached.
Without marking every view on a throw, those views would stay stale and clean.

**Rules out.** Rebuilding every view on every batch; writing a view's rows into the store from its
row handlers; a row handler that throws without marking every view.

The reconciler, its marks, the wrapper and what a new owner view adds: `ARCHITECTURE.md` "Client",
Connection and store.

## Load is measured at the client's scope: `mr_load_driver`, a nightly smoke, reducer share by reducer

**Decision.** One tool measures load: the sim-harness load driver. Each bot holds what a walking
client holds of `player` and `character`: the client's `player` query, byte for byte, plus its
per-zone `character` queries. It holds none of the client's other tables, which walking does not
write. The report gives each level's received bytes per client per second, as a mean and for the
worst bot, over the driver's own scrape window. A nightly smoke (20 clients, one level) goes red
when a level is invalid: no bot joins, a bot's zone scope never settles, or no move reaches the
server. A level where every move is rejected stays valid, as a measurement of a saturated server.
Runs over many zones use the load-only build. Reducer-thread share is a recording rule over the
host's transaction time, summed by reducer.

**Why.** The host's `spacetime_num_bytes_sent_to_clients_total` counts a delta once, not once per
subscriber, so only a client's received bytes measure fan-out, and a bot that subscribes less than
the client under-counts it. The host series also holds each reducer's `Update` rows beside its
`Reducer` rows, and non-reducer transactions as one series with no reducer label. The rule's total
is therefore transaction-seconds per second and can exceed 1.0. It is a share by reducer, not a
utilisation.

**Rules out.** A host-side byte counter as the per-client budget signal; a driver whose
subscription differs from the client's; a CI load run that exits 0 on an invalid level.

The driver, its report fields and exit code, the smoke's job, the load-only build and the rule:
`ARCHITECTURE.md` "Observability", Load.

## The official server is sized for 1,000 concurrent players over 100 zones

**Decision.** The operator set the official server's population target on 2026-11-12 (the harness's
`game-design.md` §14). The world has up to about 100 zones. A zone holds 8–12 players on average,
and about 50 in a few zones. The world holds about 600 concurrent players on average and about 1,000
at peak. It stores 50,000 accounts; that count is a default, not an operator figure. The budgets
every population-scaled cost is held to are:
- a zone tick's p95 under `STEP_MS`;
- input round-trip p95 under 50 ms;
- download under 20 KB/s per client;
- the reducer thread under 50% at a 30% walking share.

The run of record is the load driver against the load-only build: 1,000 clients over 100 zones, one
zone filled to 50, 30% walking. A breached budget becomes a follow-up. Revisit the target if the
game outgrows it.

**Why.** Single-player and private worlds run on a player's own machine and are budgeted in
`docs/local-play.md`. Only the official server holds many players, so it alone sizes scaling work. A
client's download follows the walkers in its subscription scope: about 0.85 KB/s plus 0.077 KB/s per
walker, measured on 2026-11-16 in one zone up to 100 walkers. By that line the 20 KB/s budget is
reached near 220 walkers in one zone; that figure is extrapolated, not measured. The reducer thread
is one writer for the whole world. The target also sets `battle_summary`'s cap and the leaderboard's
rescan size.

**Rules out.** Sizing scale work from playtest populations, where 2–5 players hide every such cost;
a per-input, per-batch or per-join cost that grows with stored accounts or monsters owned.

The load driver and the load-only build: `ARCHITECTURE.md` "Observability", Load.

## A private world checks an account itself: a one-use ticket at first contact, then the account's handle

**Decision.** In a single-player or friends world the player connects under that world's own
anonymous token and never sends an account token. The world asks our account service itself whether
the player's account owns the game, and keeps the answer in a private row per identity, under a
handle: what the service answers for one account in one world, opaque, the same at every check, and
not a credential. An identity reads its own row alone.
- **First contact** spends a one-use ticket that the player's own software gets from the service,
  naming the world as that software authenticated it. The world presents it with the names it
  answers to and stores the answer, a negative one included. An identity the access rule has not
  admitted cannot connect, so the world's owner relays its ticket; a per-minute budget bounds the
  redeems a world sends, and never refuses the relay.
- **Later**, the world asks again about one identity at most once in 10 minutes, when it connects:
  arming the re-check stamps the row, so a client that reconnects in a loop cannot make it ask at
  every connection. It asks about the host's own account, the identity the owner names and marks on
  its row, on an hourly tick that asks once a day and again within the hour after a tick that got no
  answer; it sends nothing about an account pending deletion, and that schedule row is replaced,
  never updated.
- **The stored row admits** and entitles the connection the whole time a request waits, and a row
  never expires; a check that gets no answer changes no standing.
- **The world learns its address** from the service's answers: it asks over the address family of
  its `ip:` names, and a redeem stores the address a usable answer reports apart from the account,
  so a redeem refused after that answer has still stored it. A redeem presents an `ip:` name only
  while no address is stored for its family or the stored one is the name's own and was confirmed
  under 25 hours ago, and a move goes through one only while the stored one is.
- **A transaction that stores an answer** reads again every row it decides on, so an older answer
  never overwrites a newer one. No log line, table or return value holds a ticket, and no log line
  or return value holds a handle.
- **The player erases the link** with the unbind, which the access rule does not gate, and the owner
  can drop it; either takes the identity's admission row with it. For an identity that owns a
  character the unbind erases the character with the link and the drop keeps the `world_account`
  row ("One character per account in a world: a check under a handle another identity holds moves
  the character").

Only four procedures send a request. A caller who is not entitled is refused by every reducer a player plays through.

**Why.** A world's host owns its database and its signing key, and every standalone host calls
itself the issuer `localhost`, so a world cannot prove its name to a third-party provider and an
account token given to it could be replayed against the official server. The ticket is spent at the
service with the names the world answers to, so what a player gives one host opens no other world.
A world that asks for itself re-checks a client that never asks, which a credential the client
fetches cannot; no key or verifier has to sit in a build; and a reader of a world's data finds
handles, not account subjects. The stored status admits while a request waits because a module
cannot hold a connection open or close one: a check that had to land first would turn an outage of
our service into an outage of every world. Arming stamps the row because the host spends the
one-shot row before the run ends and a failed run stores nothing: without the stamp a client
that reconnects in a loop has the world send a request at every connection, past the service's
limit for the world's address, and every other player's check then fails. The budget bounds what
free identities in an `Open` world can make a world send; the relay is outside its refusal so the host can always check in
whoever it chooses, its own player included. The unbind and the drop take the admission row
because, while an identity holds a `world_account` row, `Allowlist` governs it by its handle alone
and leaves the admission row unread, and every rule change keeps that row: erasing the account row
alone would let back in an identity whose handle the owner removed. The host's own check exists
because a world asks only when somebody connects: one its host leaves running would otherwise keep
a standing and an address nothing has confirmed for days. The mark sits on a `world_account` row
because the owner's credential stays out of the page, so the host plays under another identity
than the owner's. The check ticks hourly and asks at 23 hours so that one falls due within a day
and a failed tick is tried again before a stored address, good for 25 hours, lapses. The schedule
row is replaced because the pinned host (2.16.1, read in its source and not measured on a running
host) queues an updated scheduled row again at the call, under the new row's hash, and drops that
entry when the transaction then aborts: an interval row would stop ticking until the host
restarts, while a delete and an insert that roll back leave the first row's entry queued. An
address can change hands, and a world that went on presenting its `ip:` name would vouch for
whoever holds the address next. The account service sees where a world's requests leave from, so
the world learns its address from the party it already asks and calls no other. One request
reports one family, so the world asks over the family its `ip:` names are in: a dual-stack host's
requests could otherwise leave over IPv6 and its IPv4 name would never be confirmed. The redeem
stores the address apart from the account because a refusal aborts the storing transaction, and
the answer that shows a name to be another's is the one refused. A stored address stamped after a
transaction's own time vouches for nothing, so a clock that steps back fails closed; the pinned
host takes each transaction's time as it opens, a procedure's included (read in its source), so
no order of honest transactions produces such a row. The host's check sends nothing for an
account pending deletion for the reason a connection arms no re-check for one: the cascade is
about to erase the row. The choice rests on the bundled
host's `[module-http]` being on, which the operator decided
(<https://github.com/mdrewt/monster-realm/issues/874>): with it off a shell world checks nobody.
On, it adds nothing a host's owner could not already do: the host refuses loopback and private
addresses, and the module reaches only the account service the build names.

**Rules out.** Sending an account token to a world we do not operate (see "A target's kind gates
telemetry and account sign-in: servers we operate get both, and a single-player world's telemetry is
its player's choice"); a third-party provider as the party a world asks; storing an
account's subject in a world; a ticket or a handle in a log line; refusing a known identity while
the service cannot be reached; running a failed re-check again within the connection that armed
it, or arming one for an identity at every connection;
storing an answer without reading again the rows it was decided on; refusing the owner's relay by
the budget; an admission check on the unbind (a removed player could not erase the link); keeping
the admission row through an unbind or a drop; updating a `host_check_schedule` row in place; a
host check a client can start, or one that asks about any handle but the marked row's; presenting
an `ip:` name once the stored address is another or is 25 hours old; storing an answer's address
only together with the account row. Defaults the operator may overrule (asked on
<https://github.com/mdrewt/monster-realm/issues/861>): the withdrawal writes `world_admission`, so an
unbind in a `Password` world costs the player the door, and so does an unbind under `Open` by a
player who is offline when the rule changes to `Password`; after an unbind under `Password` or
`Allowlist`, a player other than the owner is refused by the access check and cannot check in again
without the owner's relay; a removed player who has disconnected cannot reach the unbind, since
every route runs the connect reducer first (see "A world that is not open refuses an unadmitted
identity at connect and in every reducer"); the `test` and `dev-enforcing` builds name the
`hosted-dev` account service, so a dev server's `check_account` sends real requests there; and an
answer whose `handle` is missing is stored as not entitled whatever else it says. Defaults of the
address rule and the host's check, which the operator may overrule too: a world that lists `ip:`
names of both families asks over IPv4 and never presents the IPv6 one; a world whose requests
leave from another address than the one it lists (a NAT gateway, a proxy, a VPN) never confirms
its `ip:` name and checks nobody in through it; a world reached only by an `ip:` name, with no
host marked and no known player returning, stays closed to first contact once its stored address
is 25 hours old; nothing clears the host mark but naming another identity or erasing the row, and
a schedule row whose marked row was erased keeps ticking and sends nothing; an answer that reports
no address is judged by the stored row alone (the service reports one in every answer).

The procedures, tables, refusals and schedules, the address rule, the client's half and the tests:
`ARCHITECTURE.md` "server-module: the authority", Private worlds; the measurements on 2.16.1 and the
four alternatives with a judge's scores: `docs/refactors/account-checks.md`.

## One character per account in a world: a check under a handle another identity holds moves the character

**Decision.** When a world's account check, the player's own or the owner's relay, is answered with
a handle that another identity of the world holds, the two identities are one account at two
clients. So are they when that identity's row is under a handle the answer lists as the account's
under another of the service's keys, and it is the one row the world holds under the account's
handles: the row is first put under the answered handle, so a change of the service's handle key
leaves the account its one row. Either way the transaction that stores the answer moves the
character to the identity the ticket was redeemed for: every row that makes up the character and its
position, with no marker, zeroed row or tombstone left at the source. The source's presence rows
are deleted, and the destination's own join makes its character. A private row records the
identity the character left; until that
identity's next successful check deletes it, the join and the guest claim's completion refuse it, so
checking in again with the same account moves the character back. The move is refused with no write
through an `ip:` name the world has not confirmed, for a caller that holds another account or owns a
character, and, under one reason, while either identity is in an ongoing battle or a trade or the
source's account is pending deletion. A move admits nobody, and leaves the source unadmitted where
the rule was refusing it. Finished battles and the rows about the source's own connection, admission
and login stay under the source. A handle is never freed while its identity keeps the character. The
owner's drop of an identity that owns a character keeps its `world_account` row, so the account's
next check from another identity is a move: the drop withdraws the identity's admission row and
takes its handle off the host's list, the owner identity's own handle excepted, and deletes no
character. That identity's own unbind erases the character with the link:
it runs the erase sweep of the account-deletion cascade (`accounts::erase_all`, the one list both
callers run), then deletes the identity's ladder `profile` row, so the leaderboard loses the entry,
and its `player` row. The account's next check, from any identity, is a new account's, and the join
that follows grants a starter and the starter kit. The unbind of any identity
that holds a link is refused with no write while that identity is in an ongoing battle or a trade.

**Why.** An account owns the game once, and a browser connects under a fresh identity at every
session, so without a move a returning player would start over or hold one character per browser
session. The move is its own primitive because the guest claim's re-key leaves the source a
starter marker, a zeroed wallet and a tombstoned profile: the claim retires its source, while a
move's source must be able to receive the character again. For the same reason the profile row is
re-keyed whole. A `profile` row survives an account deletion and a guest claim under a tombstone
name, and a move keeps the entry and changes the identity it is filed under; only a character
owner's unbind deletes one.
The presence rows are deleted and not re-keyed because `guards::authorize_move` refuses an input
sequence at or below the character's last one, so a second client would be refused until its
counter passed the first's; because the owner's relay names an identity that is not connected,
whose `player` row no disconnect would remove; and because a client calls `join_game` after its
check. The join is refused while a `world_move` row stands because a build that entitles the
source by its token, or that does not enforce ownership, would otherwise grant it a second
starter; an unbind that cleared the row for an identity that owns no character would open the same
way round the refusal. A guest claim
is refused for the same caller because the claimed character would be one it can neither join
with, while the row stands, nor replace by checking in, since it would own a character. While an
identity holds a `world_account` row, `Allowlist` reads its handle and not its admission row, so
an admission row left under a source whose handle the host removed would let that identity back
in the moment its account row moved away. An address can change hands while a world still lists
its `ip:` name, and a ticket through it would carry a character to the address's new holder, so
such a name carries a move only while the address the account service last reported for the world
is the name's own. A pending deletion keeps the
character under the identity its cascade is keyed on. One reason covers the three states of the
other identity so the answer tells a ticket's holder nothing about it. The relay moves too: an
identity the access rule has not admitted reaches the world only through it, and the owner already
holds the database. A handle freed while its identity keeps the character reads as a new account at
the next check: that identity's join makes a second character with a second starter, and the first
is out of the account's reach. The row a drop keeps stays whole, read by the access rule and the
ownership gate as any row is, because a row those rules treated as absent would need a stored state,
a new column or table. The unbind erases the character because a player unlinks an account to be
removed from the world: a new handle is what the rename is for, and leaving takes no call (the
operator's ruling on <https://github.com/mdrewt/monster-realm/issues/976>). It runs the cascade's own
sweep so the two lists of what an erasure deletes cannot drift; the terminal `account` stamp and the
cascade's log line stay the reaper's alone, because the unbind deletes no login. The sweep keeps the
`player` row of a connected subject, which is safe for a deleted account because the deletion gate
refuses its every later call; an unbound identity goes on calling reducers, so the unbind deletes
that row too and leaves it no presence row to act through. The unbind deletes the ladder entry
because the character is deleted, so its rating and every other fact about it go with it (the
operator's ruling on <https://github.com/mdrewt/monster-realm/issues/997>). A kept row would also
count as a character (`accounts::owns_character` counts a `profile` row): the identity's next join
would inherit the standing, and its check under a handle another identity had since taken would be
refused as a caller that owns a character. The delete runs after the sweep, beside the `player`
row's, so the sweep stays the one list and an account deletion still keeps its anonymized row; a
finished battle is history shared with an opponent, so the battles stay and no opponent's rating,
wins or losses are written. It is refused during a battle or a trade,
as a move is, so a player cannot unlink out of a stake. The drop is the owner's call to put an
identity out, so it is not
refused: it withdraws what admits a row holder under each rule, the admission row under `Password`
and the listed handle under `Allowlist`. The owner identity's own handle stays listed under every
rule, because no rule refuses the owner: taking its handle off would withdraw nothing, and would
undo what keeps it listed under `Allowlist`.

**Rules out.** `accounts::rekey_all` for a move; re-keying a `player`, `character` or `move_intent`
row to another identity; a marker, a zeroed row or a tombstone left at the source; a second
character for one handle; a move through an `ip:` name the world has not confirmed; a move out of
a battle, a trade or a pending deletion; a log line inside the transaction (its body may run
twice); a refusal reason that tells which state the other identity is in; a drop, or the unbind of
an identity that owns no character, that clears a `world_move` row; a drop that erases the
`world_account` row of an identity that owns a character, or deletes a character; an unbind that
erases that row and keeps the character; an unbind that answers `Ok` and leaves the row standing; an
unbind out of a battle or a trade; a second list of what an erasure deletes; a `player` row, a
`profile` row or a leaderboard seat left to an identity that unbound; a `profile` delete inside the
shared sweep, or at an account deletion; a write to an opponent's `profile` row, or a deleted battle,
at an unbind; a `profile` row written at a join; a drop that leaves a
character owner its admission row, or one other than the owner its listed handle; a move that leaves
the source admitted where the rule was refusing it.
Defaults the operator may overrule: a ticket is a bearer credential for its 60 s, so whoever
redeems it first names the identity the character moves to; `playtest_event` rows, seven-day telemetry of the source's battles, stay under the
source as finished battles do; a move has no cooldown, so two clients of one account can move a
character back and forth at the rate the check budget allows; a `world_move` row of an identity
that never returns is kept; and
a guest claim frees the retired guest's handle while its character plays on under the claimer, after
which a check under that handle starts a second character.

Settled on <https://github.com/mdrewt/monster-realm/issues/976>, where the operator ruled the unbind
and left the drop as built: a drop under `Open` leaves a character owner entitled and its handle
among those a later change to `Allowlist` lists; after the drop of a character owner whichever
identity holds the account's row is refused under `Allowlist` until the owner lists its handle
again (a handle of the account under another of the service's keys that the list still holds is
replaced by the answered one at the account's next ticket check, so the host removes every handle
of an account it puts out), and listing it before the account has checked in from its new identity
lets the dropped identity in.

What the unbind brings with it, as the operator ruled on
<https://github.com/mdrewt/monster-realm/issues/997>:

- **The ladder entry is deleted.** After the sweep the unbind deletes the identity's `profile` row
  and rescans the leaderboard's membership (`ranking::erase_profile`): the board loses the entry,
  and where it held a seat and more profiles stand than the board holds, the highest-ranked
  profile outside the board takes it. The identity's side of each finished
  battle becomes the tombstone identity, as at an account deletion, and each opponent's rating,
  wins and losses stay as they are. The identity then owns no character
  (`accounts::owns_character`), and the sweep erased its `world_account` row: a later check from
  another identity stores a fresh row and moves nothing, and a later check from it is not refused
  as a caller that owns a character. Where another identity has since checked in under the
  handle, that identity's character moves to it, as at any check. An account deletion is
  unchanged: its `profile` row stays under the deleted-player name with its standing.
- **A rejoin is a blank slate.** A rejoin here is an identity's first join of the world after its
  unlink deleted its character. It writes no `profile` row, as no join does; the identity's first
  rated game starts one from the default rating (`game_core::INITIAL_RATING`) with no wins and
  no losses. Logging back
  on after logging off, or joining from another computer, is not a rejoin: the character, its
  ladder standing and its quest history are untouched.
- **The starter is granted again, and quest rewards can be earned again.** The sweep erases the
  starter marker and the done quests with the dialogue state, so the kit is granted at an
  identity's first join and again at its first join after its unlink erased its character: each
  unlink and check-in buys a new starter monster and kit and opens every quest reward again, all
  of which a player can first trade to another account. Every round costs a check with the account
  service, which the check budget bounds.

Also as built: the sweep erases the caller's live `player_session` rows, so until that identity
reconnects a rule change away from `Open` gives it no admission row and the close of any one of its
sockets counts as its last; the sweep's linear scans (playtest events, battle units, the ladder
rescan, which the unbind of a caller holding a `profile` row runs a second time after its delete)
run at a player's call, once per link, where the cascade runs them once per deleted account,
and a link costs what the starter bullet above says it costs; an unlink resets a rating at that
cost, so a player rated below the default climbs back to it by unlinking, and no rule reads a
rating (matchmaking, admission and rewards ignore it; the leaderboard, the results screen and the
export show it); the unbind of an identity that holds no link writes nothing, so it deletes no
`profile` row, and the row an account deletion left under the deleted-player name stays unless
that identity later links again and unlinks as a character owner; the tactical rows of the caller's
finished battles go, the other side's record of those battles with them, as at a deletion and a
guest claim; a host-marked owner that owns a character loses the mark with its row, as one that owns
none does; and a trade session another player opened refuses the unbind until it ends.
An admitted caller cancels the session. A caller the access rule refuses cannot, since
`cancel_trade_session` makes the admission check, and a session needs no consent from its
partner, so a player in range can hold such a caller's unbind off for the session's hour and open
another when it ends.

What a move carries, deletes and leaves, its refusals, admission, deletion and export, and the
tests: `ARCHITECTURE.md` "server-module: the authority", Private worlds; the measured cost:
`docs/local-play.md`, "One character per account: what a move carries and what it costs".

## Login tokens are ES256 under P-256 keys, and no module build verifies a signature

**Decision.** The account service's login keys are P-256 and its ID tokens are ES256: discovery
advertises no other algorithm (`account-service/src/provider.ts`), the login key file refuses any
key that is not a P-256 private key (`parseKey`, `account-service/src/keys.ts`), and the ticket
route takes a bearer token under ES256 alone (`createIdTokenCheck`,
`account-service/src/worldTicket.ts`). No module build verifies a signature or holds a key of the
account service: what a world holds about an account is the `world_account` row its own account
check writes ("A private world checks an account itself: a one-use ticket at first contact, then
the account's handle").

**Why.** A check that takes its algorithm or its key type from the token is how a forged token
passes: one signed with HMAC under the public key, or under a key of another kind. With one
algorithm and one key type fixed in the service, neither is a caller's choice. Nothing outside the
service forces ES256 over another asymmetric algorithm; the rule is that there is one, and it is
pinned. A verifier and a key list compiled into every world build are what a mistake in the
verifier or a leaked key would turn against players' characters on every server at once
(`docs/refactors/account-checks.md` §4, the judge's reasons), so a world asks the service and holds
neither.

**Rules out.** ID tokens under a second algorithm; a key of another type in the login key file; a
signature verifier or an account-service key in a module build.

## A world's name is the server as the player's own software authenticated it

**Decision.** A ticket is asked for one name, the one under which the player's own software
authenticated the server: `spki:<fingerprint>/<db>` for a server the desktop shell pinned and for a
`local` world, whose fingerprint the party that started it wrote into the shell document;
`dns:<host>:<port>/<db>` for a domain server the platform's certificate checks validated;
`ip:<address>:<port>/<db>` for a server reached by a bare IP address under a publicly trusted
certificate for that address. Any other target has no name, and no ticket is asked for it. The name
comes from the party that authenticated the server, never from the world and never from a page we
did not serve. In the shell the main process computes it and calls `POST /ticket`, refusing every
certificate error, and the shell's page is given the ticket and no login token. For a browser joiner at a friend's server the browser
authenticated the server, and the account service derives the name from the address it sends that
browser back to (designed, not built). A world holds its own names, which its owner writes, and the
name a ticket was issued for must equal one of the names the world presents at the check, byte for
byte. A `dns:` or an `ip:` name is listed only while the server holds an unexpired, publicly trusted
certificate for it; the certificate for an address is issued for the world's own key, so the shell's
pin and `spki:` hold on the same listener. The world's names and the client's derivation of a name
(`client/src/net/worldTicket.ts`) are built; the desktop app and the standalone server write a
world's `spki:` name, and the server also writes the `dns:` or `ip:` name of a domain or a public
IPv4 address it certified (`docs/hosting.md`).

**Why.** A hostile host can have its player's client fetch a ticket for another world and have it
redeemed there as its own. The name stops that only if it is something the host cannot make true of
its own server. A host cannot present another world's certificate without its private key, whether
it relays or proxies, and cannot get a browser-trusted certificate for a domain or an address it
does not control. A browser
shows a page nothing about the certificate it accepted and cannot pin one, so all it authenticates
is the address, through the public certificate authorities; they certify a public IP address
(Let's Encrypt for 160 hours at a time) and never a private one.

**Rules out.** Naming the key that verifies the client's world token (a host that proxies the
client to the victim world hands it a genuine token under that world's key, and keeps the token);
naming the database's identity (its host's to state); naming an address under a certificate no
authority issued (private addresses repeat on every network, nothing ever removes a stale name, and
a warning the player accepts authenticates nobody); a name the account service reads off a
connection of its own to the server (a host forwards that connection to the victim and answers
browsers itself); a name supplied by the world or by a page a gate served; an invite, shell
document or address entry that carries a reconnect token; an `ip:` or `dns:` name kept after its
certificate. Limits, a default the operator may overrule: an address or a domain name proves who
answers there when the player checks in, and nothing about before or after. A world that moved keeps
its old address's name until that certificate expires (160 hours at most for an address, the
certificate's life for a domain name), and takes a ticket under a `dns:` name as long. A ticket under an `ip:` name it refuses once the account service reports the world
another address, or, after a first report, none for 25 hours (see "A private world checks an
account itself: a one-use ticket at first contact, then the account's handle"). A browser
that loaded an earlier server's page at the same address and port may still run what that page
left there. A name issued for the server's key, under a DNS zone we would operate, closes both and
was weighed and not chosen (R-lpw-19-CHANGEDHANDS).

The world's names and the tests: `ARCHITECTURE.md` "server-module: the authority", Private worlds;
the design: `docs/local-play.md` §3, "The access and attestation design", fork (c), and "A browser
binds a friends server it reached by address", fork (g).

## A browser binds a friends server by a sign-in on the account service's own origin; the ticket names the address the browser is sent back to

**Decision.** A page that a friends server's gate serves never signs in and never names the server.
It posts the world's database, as a top-level navigation, to a bind route on the account service,
which runs its sign-in step on its own origin, issuing no ID token, code or refresh token and
starting no session, then shows the server's address and asks for consent every time. On consent it
derives the ticket's world name from the address the bind returns to, `dns:<host>:<port>/<db>` or
`ip:<address>:<port>/<db>`, and redirects the browser to one fixed path at that address with a
one-use code in the fragment; the page redeems the code, with a value it kept, for a ticket, and
checks in with it. The route takes only the page's own origin, `https:`, equal to the post's
`Origin` header: a domain under a public suffix, or a globally reachable IP address. Nothing is sent
to the server before the player presses Continue or Cancel, and the address and database of a bind
reach no log: the ticket's record holds the world's name with the account until the ticket is spent
or its 60 seconds pass. A page asks at every browser session. Operator ruling,
<https://github.com/mdrewt/monster-realm/issues/833>: a player at a public computer joins a friend's
server from a browser by its address, a static IP address included. The account service's half is
built (`POST /bind` and `POST /bind/redeem`, `docs/account-service.md`; on `local-dev` alone the
route also takes a loopback `http:` origin). The page's and the gate's half are built for a world
under `Open` (`client/src/net/bindTicket.ts`, `desktop/electron/src/hostGate.ts`); the gate's door
relays no bind.

**Why.** The account service cannot see which server a browser is talking to, and does not need to:
the code exists only in a redirect to an address, and a browser completes that navigation only to
a server showing a certificate it trusts for that address, so only script running in that origin
can redeem a ticket that names it. A hostile host's page gets a ticket for its own
address, which no other world lists. The code, not the ticket, travels in the redirect because
a browser's history keeps the whole address after the page removes the fragment (measured in
Chromium 149), and the ruling's case is a shared computer. The service issues no token because a
page that holds none cannot leak one. Consent comes before any redirect so that no site learns,
unasked, that a visitor has an account or whether it owns the game.

**Rules out.** A page a gate serves signing in, with the game's client id or with a client
registered for its own origin (it would hold a login token, and a refresh token that mints
tickets with no player present); a world name taken from the page; the ticket in the
redirect itself; a window that posts the ticket back to its opener (the sign-in page would
have to keep an opener that can navigate it); approval on a second device (nothing delivers the
answer through the player's browser, so the name would be the asking page's claim); a return path
that varies or redirects (the fragment follows a redirect to wherever it leads); a redirect before
consent; a sign-in session or any cookie that admits a later bind; accepting `Origin: null` (the
gate's page sends a referrer policy that discloses its origin). Limits: a hostile page chooses
when to send a player to a sign-in and can send them to a look-alike; what an earlier holder of
the same address and port left in a browser acts as the server's page there (see "A world's name
is the server as the player's own software authenticated it").

What the page posts, the route's checks, the measurements and the judge's scores:
`docs/local-play.md` §3, "A browser binds a friends server it reached by address", fork (f). That
record has the page post a nonce and redeem an attestation; the ticket in their place, and the bind
at every browser session: `docs/refactors/account-checks.md` §5.7.

## The official build holds no attestation key and a world build trusts no login issuer

**Decision.** A release build of the module is one of two. The `official` build trusts the
production login issuer and names no account service to ask. The `world` build, which the desktop
shell and the standalone server ship, names the production account service and trusts no login
issuer. No build holds an attestation key or any other key of the account service. The issuer list
and the address are constants of the build. The production service's address is a placeholder under
a reserved name that answers nothing, so a `world` build entitles nobody until a real address
ships.
On a build that names no account service each account-check procedure answers
`this server checks no account` as its first statement, the unbind and the owner's drop answer
`this server takes no world binding` before anything is read or written, and the entitlement check
reads no `world_account` row, so the official build has the login token as its one way in. On the
`world` build every token is an anonymous guest's. The two builds have one schema and one set of
client bindings.

**Why.** A ticket is the account credential a private host is given, and the same module source runs
on every server, so the official server must be unable to accept one. A `world_account` row also
admits by its stored status however old: accepted there, it would let an account outlive a refund
or a ban that a login token, reissued within the hour, would catch. The refusal is what the
compiled module holds. No row, call or publish option reaches it, a fresh or restored database is
closed, and a `world_account` row that reaches an official database admits nobody. With disjoint
trust each release build has exactly one way to be entitled.

**Rules out.** A row or flag that marks a database official (its owner controls it, and a fresh
database starts without it); relying on the world-name check alone; a
database identity compiled into the module; one release build that holds both lists; an
`entitled(ctx, profile)` that reads a `world_account` row on the official build. Accepted limit: a
`world` artefact published to the official database would check accounts and entitle by their
rows, so the official deploy publishes only an artefact whose recorded profile is `official`, and
writes no world name.

Each profile's issuers and account service, the unbind's and the drop's refusal, why the dev builds
ask the hosted dev service, and the tests (one runs only under the `official` build): `ARCHITECTURE.md`
"server-module: the authority", Private worlds; the design: `docs/local-play.md` §3, fork (b).

## Private servers carry their own encryption: a real certificate for a domain, a pinned self-signed one otherwise; plaintext only on loopback

**Decision.** The client opens plaintext `ws:` only to a loopback address: a single-player world, or
the desktop shell talking to its own host. Every other server is `wss:`, in one of two ways. A
server with a registered domain serves a certificate a browser trusts: the standalone server obtains
and renews one over ACME when given the domain, or the host puts their own certificate or reverse
proxy in front. A server reached by a bare IP address, public or on a LAN, and a shell world opened
to friends, serves a self-signed certificate made once per world and kept in the world's directory
beside its data, not in it: the copy an upgrade makes is `data/` alone, so it never holds the
private key, and a restore leaves the certificate and key as they were. A server at a public IP
address may instead be given a certificate for that address by a certificate authority, for the
same key. The invite and the shell document carry that
certificate's fingerprint (SHA-256 of its public key), and the desktop shell completes a connection
only to a matching certificate, even one a certificate authority would accept. A plain browser
joining a server under its self-signed certificate loads the client page from the server's gate over
`https:` and accepts the certificate once; there the shell is the recommended way to join, and on a
build that enforces ownership the only one, since a browser has authenticated nothing a ticket
could name. A browser binds a server that shows a publicly trusted certificate, for a domain or for
its address. For a pinned target the client keys its stored reconnect token on the fingerprint and
the database name, not the address. Operator ruling, 2026-11-16,
<https://github.com/mdrewt/monster-realm/issues/821>. Built: the client's `ws:` rule and its
reconnect key, and in the Electron app each listed world's key and certificate, the pin, the host
gate's TLS listener, and opening a world to friends with its door; in the standalone server, the
same listener with the world's certificate, with a certificate and key the host gives as files, or
with a certificate it obtains and renews for a domain or a public IPv4 address over ACME
(`docs/hosting.md`). The Tauri app refuses an address with a fingerprint. Not built: a certificate
from a certificate authority in the app (`docs/local-play.md` §2, "The Electron app's encrypted
transport").

**Why.** The case that matters is a player hosting for friends over the internet, by bare IP or
domain, the way Minecraft servers are run. A home host has no certificate a browser trusts, so
requiring one would stop that hosting, and plaintext over the internet exposes the world token
(kept across launches) and all traffic to anyone on the path. A browser also refuses plaintext
`ws:` to anything but localhost from an `https:` page, so the plaintext rule would not work for
the browser client served over `https:`. A pinned fingerprint gives encryption and proof that the
joiner reached the server the invite named, with no certificate authority, and works on a LAN
with no internet. Public certificate authorities do not certify private addresses, so a LAN server
has no other choice. A home or LAN address changes; keying the reconnect token on the certificate
keeps returning players' characters when it does. TLS adds one round trip when a connection opens
and microseconds per message, which is negligible for long-lived WebSockets and the 32-connection
cap. The fingerprint is also a world identity a hostile host cannot forge without that world's
private key, and the name an account ticket is issued for carries it to close the relay between private worlds, as
Minecraft's online mode binds its session check to the server's key.

**Rules out.** Plaintext `ws:` to any non-loopback address, LAN included, with or without a
warning; trusting a self-signed certificate without the invite's fingerprint in the shell;
regenerating a world's certificate on restart or upgrade (every friend's pin would break); a relay
or tunnel service we operate to carry friends' traffic; requiring every host to own a domain; a DNS zone and certificate broker we operate to
give every server a name (weighed for browser joiners and not chosen).

The design for an address under a public certificate, and how a browser binds such a server:
`docs/local-play.md` §3, "A browser binds a friends server it reached by address", forks (f) and
(g).

## A second computer gets no SSH forward to a loopback server; the game does not encrypt its own messages

**Decision.** The guides give a second computer no route to a server started by hand on the host's
loopback: two testers side by side take turns at the host's computer. The `wss:` transport of the
"Private servers" entry is what the Electron app serves for a world opened to friends. The game does
not encrypt messages itself before a plaintext `ws:` connection.
The SSH forward's verdict is `safe-with-restrictions`: safe only as a dedicated no-shell account
under a `Match User` block that permits the two forwards, for one tester the host knows, on the
host's LAN (`docs/local-play-transport-security.md`, §5). The operator ruled to keep it out even
so until `wss:` is built (<https://github.com/mdrewt/monster-realm/issues/958>); the alternative
not taken is that form.

**Why.** An SSH login is an account on the host's computer, not a port. Measured on OpenSSH 9.6
(the same document): with the tester's key in the host's own account every probe succeeded, among
them reading the SpacetimeDB login that owns the playtest database; with the key options
`restrict`, `port-forwarding` and `permitopen` it still ran commands and rewrote its own line. The
restricted form left the two forwards and nothing else, but the tunnel works the same in every
one of these, four of six setup mistakes leave something open, and port 3000 is the server's
whole HTTP API. Scored on a rubric fixed beforehand, offering no route came out above that form.
A websocket does carry ciphertext unchanged, but the SDK sends the stored token in an HTTP request
before the socket opens, the page arrives over the same unprotected path, and a page loaded over
`http:` from a LAN address has no `crypto.subtle`: what is left to build is TLS by hand.

**Rules out.** A tester's key in the host's own `authorized_keys`, with or without key options; an
SSH forward as the way to host for friends or across the internet; encrypting messages in the
client in place of TLS.

## A world that is not open refuses an unadmitted identity at connect and in every reducer; the owner relays the door

**Decision.** While a world's access rule is `Password` or `Allowlist`, the connect reducer refuses,
as its first statement, an identity the rule does not admit, and every reducer of the generated
client roster that is not owner-only makes the admission check, except the unbind, which makes none;
the player's account-check procedure makes it before it sends anything and again before it stores an
answer. A world with no rule row is `Open`. Under `Password` the rule admits the owner and an
identity holding an admission row. Under `Allowlist` it admits the owner; an identity that holds a
`world_account` row exactly while that row's handle is on the host's private list, and nothing else
counts for it, so delisting refuses at the next check; and an identity with no such row only when it
holds an admission row. The list is read at every check and
nothing is stored from it. Admission rows are written only by the owner's rule change: to each
identity the call names, and, when the rule changes to one that is not `Open`, to each live identity
other than the owner that the rule in force before the call admitted (a live identity that rule
refused gets none unless the call names it). One is deleted with its identity's `world_account` row
by the player's own unbind and the owner's drop, by the deletion cascade and a guest claim (for the
retired guest), and by a character move, for a source the rule was not admitting; the owner's drop
also deletes it for an identity whose row stays because it owns a character and for an identity
other than the owner's that holds no `world_account` row, and the unbind of a character owner
deletes it. The list is the
owner's to edit, at most 256 handles, and is made from the players already let in: a change to
`Allowlist` adds the handle of every `world_account` row whose identity the rule in force admitted,
the owner's own handle stays listed while the rule is `Allowlist`, a write that would take the list
past its bound is refused, and an account's deletion takes off the handle of the deleted identity's
`world_account` row, as do the owner's drop and the identity's own unbind for an identity that owns
a character (the unbind takes the owner identity's own handle off as well; the drop leaves it). The module
declares no HTTP handler, no HTTP route and no row filter. The
module's half is built, and the gate's door with its password check; closing a removed identity's
sockets is designed, not built.

**Why.** Measured at SpacetimeDB 2.11.0 (the WebSocket, `call`, `sql` and the MCP tools) and again
at 2.16.1 (the WebSocket, `call`, `sql` and the MCP `sql` tool): every route that reads a row or
calls a reducer runs the connect reducer first, and its refusal is complete, with nothing needed
per table, view or reducer (`docs/local-play.md` §3). It runs once, though: a connection
already open keeps calling and reading after its admission is removed, and a module cannot close a
connection. Hence the check in every reducer and the admission of open connections when the rule
changes. An unadmitted identity can call nothing but its own unbind, so it cannot reach its own
admission, and the owner has to
relay the door: the host gate, holding the owner credential, admits a joiner who gave the password.
Turning the list on must not
lock out the people playing, the host first, so the list keeps an account's handle, not an
identity: the handle is the same whichever identity the account plays under. The `world_account`
and admission rows already say who the rule let in, so the list is made from them with no new
table. Nothing bounds `world_account`: a row stays until its identity unbinds, the owner drops
it while it owns no character, a claim retires its identity or its account is deleted. A change to `Allowlist` lists the
handle of every row whose identity the rule in force admitted, so a row left under a guest
identity a claim retires would be listed by a later change; the claim erases it. With more than 256
such handles the change to `Allowlist` is refused, and `drop_world_binding` is the owner's
reducer for bringing them under the bound (a row the drop keeps, below, counts only under `Open`);
a drop that erases a `world_account` row takes that
identity's admission row with it under every rule, as its own unbind does, so the owner admits
again a player it means to keep. The row of an identity that owns a character stays through a drop
("One character per account in a world"), which takes its admission row and its listed handle: it
counts toward the bound under `Open`, and under `Password` it is not among the handles a change
lists. The drop of an identity other than the owner's that holds an admission row and no
`world_account` row deletes that admission row, so the owner can put out an identity that
`Password` let in. A handle stands for one person's account in this world, and an
account's deletion erases what identifies its player, so the cascade delists it (the operator accepted
it: <https://github.com/mdrewt/monster-realm/issues/886>). The alternative not taken is to keep the
entry as host-owned data and document the retention. It is reversible: one call in the cascade and
one function.

**Rules out.** A door reducer the joiner's own connection calls; row filters
(`client_visibility_filter`): the one shape that works for subscriptions at 2.11.0 needs a public
admission table with no filter of its own, the feature is `unstable`, and it puts the sender in
every subscription query; moving the public tables behind per-sender views (see "World rows are
subscribed by zone"); a count of wrong attempts in the module; an HTTP handler in the module (the host serves handlers without the connect
reducer); treating a refusal at connect as closing what is already open; trimming a list to fit
its bound; adding handles on a call that sets `Allowlist` over `Allowlist`; keeping the owner's
handle under a rule that does not read the list (a check would be refused for a rule that is not in
force, and the next change to `Allowlist` lists the handle anyway). Accepted limits: a removed
identity keeps reading what it subscribed to until it disconnects (the gate does not close its
sockets), and on a host with no gate a joiner is admitted only by the owner's own call. Leaving
`Allowlist` and returning undoes a removal: `Open` lists
every checked account's handle again, anyone's who checked in meanwhile included, and `Password`
lists whoever holds an admission row, which a rule change gives each connected identity, so the
host reads the list after changing back. A listed handle stays listed after its player's row is
erased by a drop, a guest claim or the unbind of an identity that owns no character, until the host
removes it (a later deletion of that identity's account takes nothing off: the row it would read is
gone); the unbind of a character owner takes its handle off. An identity that owned no character
and unbound while the rule was `Open` and is still connected when it changes back gets an admission
row from the change, as every connection `Open` admitted does; a character owner's unbind erases its
`player_session` rows, so it gets one only once it has reconnected. Anyone with an account may check in to an
`Open` world, so more than 256 accounts can hold a row there and the change to `Allowlist` is then
refused; the host changes to `Password` first (which lists only the identities holding an
admission row), then drops rows with `drop_world_binding`, or deletes them as the database owner.
Under `Open` a dropped identity can check in again at once, which is why the change to `Password`
comes first.

The admission functions, the owner-only roster, the list's writes and bound, the definition check
and the roster test: `ARCHITECTURE.md` "server-module: the authority", Private worlds; the gate's
design: `docs/local-play.md` §3, fork (a).

## The gate checks a world's password; the module never receives one

**Decision.** No reducer the module declares takes a password, a hash of one or a value derived from
one. The owner-only rule change stores in the access table the rule and nothing else: it has no salt
or hash column. A `Password` world admits the owner and the identities holding an admission row, and
nothing else. The host gate checks the password: an Argon2id salt and hash are kept in the world's
directory with the owner credential's permissions, outside `data/`, so no copy an upgrade makes holds
them; the gate counts every password it checks by source address and by identity, five in ten
minutes each, and thirty over all sources, and refuses beyond that; on the right password it admits
the joiner through the owner's rule change, naming the rule in force. A host with no gate has no
password door: its owner admits identities from the command line. Built: the module's half, a census
of every reducer's arguments and the gate's check (`desktop/electron/src/worldDoor.ts`). Operator
ruling, 2026-11-22 (monster-realm#840).

**Why.** The host's commit log keeps the arguments of every committed reducer call in the clear
(measured on 2.11.0 and again on 2.16.1 standalone hosts: `docs/local-play.md` §3), so a password given to a reducer,
and every wrong guess counted by a committed call, sits on the host's disk whatever the table
stores; a password stretched before the call is still a password-equivalent there. The operator
named a reader of logs as the attacker. The gate sees the source address, the one count that bounds
guessing when an identity costs nothing, and it holds the owner credential that admits.

**Rules out.** A reducer argument that carries a typed password, its hash or anything derived from
it, under any name; a door reducer of any kind in the module; counting wrong passwords in the
module; reading the stored salt or hash. Accepted limits: a commit log a module with the door wrote
keeps the passwords given to it, and the module cannot erase it; the argument census is a tripwire
for arguments that carry text, and a value derived from a password could ride in an argument of
another type, where review is the defence.

The argument census: `ARCHITECTURE.md` "server-module: the authority", Private worlds; the gate's
design: `docs/local-play.md` §3, fork (a).

## Every player must own the game on Steam, for now

**Decision.** Playing requires owning the game on Steam, in every way to play: the official server,
a friend's server and a single-player world, and in a browser as well as the desktop build. On the
official server every reducer a player plays through admits only a connection whose token, from our
account service, carries the entitlement claim `mr_ent: ["base-game"]`; in a single-player or
friends world it admits only an identity whose `world_account` row says its account owns the game,
as the world's own check of the account stored it. The account service issues the claim only after
Steam's `CheckAppOwnership` reports an owned, permanent licence held by the player themself: a
Family Sharing borrower, a free weekend and a PC café licence do not count, and a refund removes
entitlement at the next issuance (an hour at most on the official server). A build that names the
dev feature `open_join` does not enforce it, so the e2e suite and local development still join
anonymously. Until the operator supplies the Steam app id and publisher key (planned about two
months before early access), entitlement comes from the dev issuers: each dev account carries
`mr_ent` or not as an admin sets it, so the rule and its refusal are built and tested before Steam
is wired in. A dev issuer checks Steam only as App ID 480, Valve's development app: a Steam player
there is entitled by an admin flag on `steam:<steamid64>` that an account lacks until an admin sets
it, and a dev issuer never asks Steam who owns the game and never holds the publisher key (operator,
2026-11-23). Operator ruling, 2026-11-16 ("for now, all players, including browser players, must own
the game in order to play").

**Why.** The operator's ruling. The claim is checked by the module, not implied by the issuer, so
a later free tier or demo changes what the service issues, not the module. The check sits in the
gate every gameplay reducer opens with because some reducers need no `player` row, and because in
a single-player or friends world an identity that joined while entitled must be refused once the
world stores that its account does not own the game (a refund, a ban), which a check made once at
the join never sees. Checking ownership at
every issuance, not once, lets a refund or a ban reach the official server within a token's life.
Every Steam account can run App ID 480, and Steam's ownership check answers only for a publisher's
own apps, so under 480 Steam proves a sign-in and never a purchase; the hosted dev issuer is
reachable from the internet, so a Steam player there owns nothing until an admin says so.

**Rules out.** Anonymous (guest) play on an enforcing build; the guest claim flow stays built
("Accounts, guest identity and the claim flow") and is unreachable there until the ruling changes.
A sign-in method that cannot prove a Steam licence (Google, Discord, email) for players. Treating a
Family Sharing borrower as an owner (one policy function in the account service changes it). A dev
issuer that takes another app id or the publisher key, asks Steam's ownership check, or entitles a
Steam player by default as it does a dev account. Known
limits, accepted: a host can patch the module on its own server to switch the rule off, and a
player refunded after a world checked its account keeps playing there until that world's next
check of the account is answered: a world asks about a player other than its host again only when
the identity next connects, 10 minutes or more after it last asked (see "A private world checks an
account itself: a one-use ticket at first contact, then the account's handle"), so a connection
held open is not asked again,
and from the call after a negative answer is stored every gated reducer refuses the identity. On
the official server a connection that outlives its token keeps playing until it reconnects (see
"Ownership is enforced unless a dev feature switches it off").

The issuer's ownership check, its policy function and the dev profiles' Steam settings:
`docs/account-service.md`.

## Ownership is enforced unless a dev feature switches it off

**Decision.** A build enforces ownership unless it names the dev feature `open_join`, and the build
that names no feature enforces: `default` is empty, and that build trusts no login issuer and asks
no account service, so it admits nobody. A site that builds or publishes for anonymous play names
`open_join` itself, and the dev-reducer features imply it. A release feature (`official`, `world`)
wins over a dev feature, so no feature set yields production trust with enforcement off, and a
release feature together with a dev-reducer feature does not compile. The ownership features add or
remove no table, reducer, view or type. A module to ship is made only by the release recipe, which
builds from the release feature alone and refuses an artefact whose recorded profile is not the one
asked for, does not enforce, compiles or names a dev reducer, or trusts anything but one `https:`
login issuer (`official`) or none (`world`).

On an enforcing build the one gate every reducer a player plays through opens with checks ownership
straight after the access rule and before the reducer reads or writes anything else. The caller's
connection must carry a token from one of the build's login issuers, addressed to the module's
audience, whose `mr_ent` claim names `base-game`, or the caller's `world_account` row must say its
account owns the game, however long ago the account service said so. Anyone else, an anonymous connection included, gets the one fixed error `ownership
required`, and nothing is written; this holds whether or not the identity has joined. An identity
the access rule does not admit gets the admission refusal first, and nothing of ownership is read.
The gate reads what is stored when the call runs and asks the account service nothing, so an
identity that has joined is refused from the first call that finds it not entitled. The reducers
that ask nothing about ownership are the account's own (deletion, its cancel, the export and the
guest claim's two, which make the access check alone), the unbind, the owner-only ones, the connect
reducer and the account-check procedures.

**Why.** No input's omission ships an open module: `spacetime publish --module-path` and
`spacetime generate` build with the default features unless told otherwise, and what they then
build admits nobody. The only way to an open module is to name a dev feature, which no recipe that
makes a module to ship does. It is the rule dev behaviour already follows (see "Dev-only reducers
never ship"): the dev thing is the opt-in.
The ownership rule is made where the admission rule is, in the one gate, so the roster that proves
every reducer makes the access check proves this one too and a reducer added later cannot leave it
out. The reducers that do not ask are the ones a player who is not entitled must still reach:
deleting or exporting their data is theirs to do whatever the account owns, a guest claim attaches
progress already made to an account and plays nothing, the unbind is how a player takes its
account's link, and its character with it, out of a world, and the
owner's reducers run the world, the host's own account check among them.

**Rules out.** A feature that switches enforcement on (the build nobody configured would admit
anyone and trust the dev keys); an environment variable or a row as the switch; conditional
compilation of the constants (a branch no build compiles is a branch nothing checks); making a
module to ship any other way than the recipe; telling builds apart by `spacetime describe --json`,
which reads the same for every one; an ownership call copied into each reducer,
or a list of exempt names read inside the gate (its `reducer` argument is a log label); an ownership
check on the account's deletion, export or claim reducers, on the unbind or on an owner-only
reducer. Accepted cost: every site that builds or publishes for anonymous play names `open_join`,
and one that leaves it out gets a module that refuses every join. Accepted limits: the reducers that
end something a player started (clearing a queue, forfeiting, cancelling a trade or a challenge,
dismissing a dialogue) are gated like the rest. An identity that is not entitled ends what it
started by closing its connection: when its last connection ends, the disconnect reducer resolves
its live trades, battles and challenges and deletes its conversation, character and `player` rows.
Until then what it queued or staked runs on without it (the movement tick, the battle deadlines and
the other side's confirm of a trade session are not calls of that identity), and the module cannot
close a connection. Reading is not gated: a connection that is not entitled subscribes to whatever
an admitted connection reads. A refused call logs one line and nothing limits how many. The host
checks a token's expiry at connect only and the gate does not read `exp`, so a connection that
outlives its token keeps playing until it reconnects. What the gate's reads cost on the movement path of
an enforcing build is not measured: the load smoke runs a build that does not enforce.

The features and the profile they compute, the recipes that name `open_join`, the gate's four-way
roster, the claim scanner, the artefact's profile section, the release recipe and the tests:
`ARCHITECTURE.md` "server-module: the authority", Dev and load-test builds and Private worlds.

## The client learns that a server needs an account from its kind or from the first refusal; the menu frame is the sign-in screen

**Decision.** Nothing in the module tells a client whether it enforces ownership before `join_game`
answers, so the connection has two sources. The client tells it up front for an `official` target
whose build names an issuer, or whose page runs in a desktop shell whether or not it can sign in:
the official module always enforces, so an anonymous connection there sends no `join_game` at all.
Toward every other target but a `local` or `private` world the first `join_game` the server refuses
with `ownership required` turns the same flag on for the rest of the page, and no later anonymous
connection of that page joins; a world's refusal turns nothing on. A refusal is reported apart from
the error line, whose text is shown as it is.
While the flag is on, the sign-in begins the OIDC redirect with no claim code (the
connection never joined, and the claim's start refuses a caller with no player row) and leaves a
code already in storage untouched. In the desktop shell's sign-in there is no redirect: the row asks
the shell again, and a failure's reason is Steam not running, the exchange refused or no answer.
The screen is the main menu frame in a gate mode: a sign-in row,
and after a refusal the not-owned title and a row that opens the store. Nothing closes it, Escape
included, and it goes down when the own `player` row is in the store. A browser build with no
issuer, and a `local` or `private` target, show one status line and no sign-in screen; a `local`
or `private`
world's own account check uses the same frame's gate mode.

**Why.** A `test` target may be open (the browser suite and the playtests are) or enforcing (a
dev-enforcing build), and its kind does not say which, so only the server's answer can. The
official kind is known to enforce, and probing it would cost one refused reducer and one log line
for every visitor. A new overlay would need an entry in every overlay registry; the menu frame
already has the nav kit's D-pad, A, B and Y, pointer picks and focus handling, and `MenuView`
paints whatever view model it is given. A stored claim code is a guest's only way to move progress
made before the server enforced, so the gate's sign-in never destroys it: the account connection it
returns as meets the claim flow's own join veto.

**Rules out.** A build variable that says the server enforces (see "A target's kind gates telemetry
and account sign-in: servers we operate get both, and a single-player world's telemetry is its
player's choice": the build must not know its server). Treating a `test` target with an issuer
as enforcing, as an `official` one is (a `test` target that names an issuer may be open, as the
browser suite's is). Clearing the stored claim code when the gate's sign-in starts. Lowering the
gate when a connection is merely allowed to try: the refusal arrives after `onReady`, so that hides
the screen the refusal should raise. Reporting the refusal through `onError`. A `test` target still
sends one anonymous `join_game` per page load before its screen shows; removing that needs a public
value from the module, which is a schema change.

The connection's flag and callbacks, the gate's model and screen, and the tests: `ARCHITECTURE.md`
"Client", Connection and store.

## The account service is our own small OIDC issuer; Steam is the only player sign-in

**Decision.** One service in this repository (`account-service/`, TypeScript) built on
`oidc-provider` 9.x (MIT, OpenID Certified) is the one issuer. The official module trusts its login
tokens, and a world asks it whether an account owns the game, with the one-use tickets it issues.
Players sign in two ways, both giving the subject `steam:<steamid64>` so a browser and a desktop
session are one account: the desktop shell
exchanges a Steam ticket (`GetAuthTicketForWebApi` with the identity `monster-realm-account`,
checked by `AuthenticateUserTicket`) at a custom grant; a browser uses authorization code with PKCE,
where the service's sign-in step is Steam's OpenID 2.0, verified with `check_authentication` and
exact checks of the return address, endpoint, claimed id and a single-use nonce. Both check
ownership before issuing. ID tokens are ES256 and live an hour; browser refresh tokens live 30 days
and rotate, and reusing a rotated one revokes its chain. A separate deployment with its own issuer
name and keys offers email and password for development and QA only, with accounts made by an admin
command and a per-account entitlement flag. Storage is one SQLite file on one instance, opened with
Node's built-in `node:sqlite` (no native SQLite package). In production, signing keys live in the
host's key service through external signing, and discovery and the key set are to be served from a
CDN as well.

Two dev and test issuers run now, each with its own keys: `http://localhost:4455` for development
and tests and `https://auth.monster-realm.spookyowltech.com` (the operator's domain,
`monster-realm`'s own subdomain) for testing from other machines. Test and dev builds of the module
trust both; release builds trust neither. Their Steam steps run as App ID 480. The production
deployment, at a host the operator names then, waits for the Steam app id and publisher key, which
the operator supplies about two months before early access.

**Why.** SpacetimeDB trusts only an OIDC issuer's signed JWTs, and Steam issues none, so a service
of ours must check Steam and sign. A certified provider library carries the protocol (codes, PKCE,
refresh rotation, discovery, keys) so the code we write is only the Steam steps, the ownership rule,
and the world tickets and checks. SpacetimeAuth, Clockwork Labs' hosted issuer,
exchanges Steam tickets and reports owned apps, but has no Steam sign-in for a browser, gives its
own user id as the subject (a browser and a desktop session would be two accounts) and has no
per-world ticket or check; it is also in beta. Better Auth has no official Steam method, and the
ticket grant and world checks would be ours either way. BitCraft, Clockwork Labs' own Steam game on
SpacetimeDB, appears from third-party tooling to sign in through its own API: the same shape, though
unconfirmed.

**Rules out.** SpacetimeAuth or Better Auth as the issuer (revisit SpacetimeAuth if it gains a
browser Steam sign-in and SteamID subjects); a second issuer for players beside this one; the dev password method, a dev issuer or a dev key in a production deployment, and a dev issuer in a release build's trusted list (the service refuses to start; the release recipe's test refuses the build);
refresh tokens for the desktop (it exchanges a fresh ticket); the publisher key anywhere but the
service's secret store, read by one module and never logged.

The routes, grants, profiles, keys, storage and deployment: `docs/account-service.md`.

## A wild encounter is a countdown the server spends, not a roll per step

The server keeps one private `encounter_budget` row a player: a budget drawn from the random
stream (`game_core::draw_budget`, an exponential variate), a grace count, whether the player can
battle now, and the character, zone and lead level the countdown last saw. Each accepted step
onto an encounter tile takes that tile's cost off the budget (`taming::encounter_step_cost`), and
a wild battle starts on the costed step that leaves the budget at 0, the grace at 0 and the player
able to battle; the next budget is drawn then. The rule is `game_core::countdown_step`; the shell
is `movement::count_down`. The chance a given step starts a battle is the one the per-step roll
gave, apart from the steps a grace holds a battle off.

Once the budget is within `ENCOUNTER_HORIZON + 1` (4) steps of the zone's dearest tile
(`game_core::encounter_reveal`), the server asks whether the player can battle
(`tactics::wild_preflight`: a party with a conscious member, no battle, no trade lock) and
publishes the budget and the grace on the player's own `character` row (`encounter_hint`, `None`
above that line, for an NPC and for a player with no countdown). A countdown that meets a new
character, zone or lead level, or that becomes able to battle, takes a grace of 4: no battle
starts on the next three accepted inputs. `ENCOUNTER_HORIZON` (3) is the largest number of inputs
measured accepted past the newest own row (`docs/remote-timeline.md`).

A costed step whose slot starts more than `EFFECT_LEAD_MS` ahead is not counted when accepted:
it is recorded as `move_intent.pending_effect` (`Encounter`) and counted by the first tick or
accepted input no earlier than `EFFECT_LEAD_MS` before the slot starts; an input before then is refused `"effect pending"`.
A player who disconnects or is relocated (a whiteout) before then has the step uncounted.

A budget is spent while the player cannot battle and stays at 0 until they can: the encounter is
owed, not lost. The countdown is rekeyed with the account on a claim and erased with it.
`character` gained the hint's column in protocol 14.

**Why.** A client that knows the budget and the grace can tell, from inputs it has sent and the
server has not yet answered, which one starts a battle, and stop drawing its own walk there
(`wr261204-m`). A per-step roll cannot be known ahead without publishing the seed. The grace is
what makes the published numbers safe to act on: every change the client could not have seen
holds a battle off for more inputs than can be in flight.

**Rules out.** Rolling an encounter per step; publishing a seed, or the budget above the reveal
line; a client deciding that a battle starts (the hint predicts, the `StopEncounter` stop and the
battle row decide); counting a step before its slot is within the effect lead.

## A node test door checks its pass floor, never a count of test files

**Decision.** Each node:test door of `just test` (the `door` helper in the `justfile`'s `test`
recipe) runs the files its glob matches and requires at least one matched file, a parsed summary,
no failure, and a pass count of at least its floor. Each floor is the suite's pass count when it
was last set, so a test file that is deleted, renamed out of the glob, or stops running drops the
pass count below it. Adding a test file needs no `justfile` edit; removing tests lowers the floor in
the same change. The operator ruled this on
[#1032](https://github.com/mdrewt/monster-realm/issues/1032).

**Why.** The door shell sets `nullglob`, so a glob that matches nothing passes no arguments, and a
bare `node --test` then discovers files by its own default patterns and can pass. That is the one
case a file count covered that the floor does not; the at-least-one-file check keeps it. A floor set
well below the suite's pass count does not catch a dropped file (the scripts suites passed 358 with
one 55-test file left out, above a floor of 251), so a floor tracks the count.

**Rules out.** An exact or minimum count of test files per door; a floor left below the suite's
pass count.

## Local runs own loopback databases with an identity the host issued, never the operator's cloud login

**Decision.** Every local run that publishes to or reads as the owner of a loopback SpacetimeDB host
(`local`, or an http(s) URL on 127.0.0.1, localhost or [::1]) does so as an identity that host
issued: the `justfile` recipes, the e2e `globalSetup` and `just e2e-shards`, the account-e2e eval
and the overnight runner log in through `scripts/local-host-login.mjs`. It keeps one CLI config per
host and port, `${XDG_STATE_HOME:-~/.local/state}/monster-realm/<host>_<port>/spacetime/cli.toml`,
shared by every worktree (the eval and the runner keep theirs in their run directory). It keeps a
token the host still accepts; it mints one with `POST /v1/identity` when there is no config, or when
the host refuses the held token (401), in which case it first copies the refused config to
`cli.toml.refused-<UTC stamp>` beside it (0600, created exclusively, never overwritten) and prints
one line on stderr naming the copy and that moving it back restores that identity; on any other
answer it refuses, naming the `cli.toml` to delete to start over. A `localhost` URL is keyed and
asked as 127.0.0.1, so the token and its config name one host. A loopback host named without a
scheme (`127.0.0.1:3000`, or with a path) is refused with the advice to name it `local` or by URL;
any other loopback spelling (another address in 127.0.0.0/8, `0.0.0.0`, `[::]`,
`[::ffff:127.x.x.x]`, `localhost.`, with or without a scheme; a loopback URL with a user name or
password; a scheme-less form such as `127.1:3000`) is refused with the advice to name it
`http://127.0.0.1:<port>`, as it would reach a local host on the operator's login. No host is
started with a per-host config directory as its `XDG_CONFIG_HOME`: `spacetime start` (CLI 2.16.1)
puts the host's signing keys under `$XDG_CONFIG_HOME/spacetime/` (`--jwt-key-dir`) and saves its CLI
config to `$XDG_CONFIG_HOME/spacetime/cli.toml`, the path of that host's login. It stores the token
with `spacetime --config-path <part> login --token <token>`, the CLI running under umask 077, and
writes the config whole or not at all: every config is a 0600 file, and for every caller the helper
makes the config's own directory 0700 (the per-host directory; the eval's `spacetime-cli` directory;
for the runner, its whole run directory) and refuses a directory another uid owns. Callers of one
config take turns through a lock file beside it; a waiter breaks a stale lock (its holder dead, or
over a minute old) only while holding the lock's break mutex, and only if the lock is still the one
it judged stale. The recipes and `globalSetup` hand the config to `spacetime` as `XDG_CONFIG_HOME`,
not `--config-path`, so every child process of a recipe sees the per-host home as its
`XDG_CONFIG_HOME`. `globalSetup` sets it in its own process, so everything Playwright starts after
it inherits it too: the workers, the browsers they launch and every process the specs start (the
vite web server, which Playwright starts before `globalSetup`, does not). A publish to a database
another identity owns fails naming the database. A non-loopback server stays on the operator's
login. The operator ruled on 2026-12-18 that local runs must not depend on SpacetimeDB's cloud
services.

**Why.** That day a fresh local host refused the token `spacetime login` had saved (`Invalid token:
InvalidSignature`): the cloud's signing keys had rotated, and every local publish under the default
config failed. A host-issued identity depends on nothing but the host. One identity per host, not
per worktree, because worktrees and the eight e2e shards share one host, and a database belongs to
the identity that first published it. `XDG_CONFIG_HOME` rather than `--config-path` because the
`spacetime` calls stay as the specs and runbooks name them, none naming a config; the side effect,
accepted, is that a tool a recipe runs which reads a config under `XDG_CONFIG_HOME` (git's
`git/config`, for one) does not find the operator's there. The token on argv is accepted: while the
CLI runs (well under a second), any local account able to list processes can read it, and it owns
the playtest database on the shared host; this is a single-operator development machine, and the
token is a loopback host's, valid nowhere else. A refused token is kept, not overwritten, because a
401 also comes from any other host briefly answering on that port (a CI step reproduced locally
starts one on 3000), and overwriting the only copy would leave every database the shared host's
identity owns refusing that address's recipes for good.

**Rules out.** The operator's `spacetime login` (the CLI's default config) for a loopback host;
minting a new identity and publishing again when a publish is refused as not the owner; deleting
a database's data to recover from that refusal; re-minting on an unclear answer to the token check;
the CLI's `login --server-issued-login <server>` (CLI 2.16.1), which mints from the host itself
with no token on argv, because its `--help` does not list it, and an option the CLI does not
document is not an interface to build on.

## The macOS Tauri package is not built in CI

**Decision.** No CI job runs on a macOS runner, on a pull request or on a push to master. The
`tauri-package` job of `ci.yml` builds, installs and uploads the Linux and Windows packages only;
its matrix is `ubuntu-latest` and `windows-latest` for every event. lpw-45.3 is met for macOS
through its own clause: the macOS package is recorded as not built in CI, for the reason below.
The operator ruled this
([claude-harness#425](https://github.com/mdrewt/claude-harness/issues/425), superseding
[#423](https://github.com/mdrewt/claude-harness/issues/423)), and macOS returns to CI only by a new
operator ruling.

**Why.** Hosted macOS runner capacity is unreliable. When no GitHub-hosted runner takes a job,
GitHub cancels it after about 15 minutes in the queue with no step run, and the run concludes
`failure`. That happened on both attempts of master run 51268428597 and on both attempts of pull
request #1079's run 51421410337; every other job in those runs was green. A run that fails for
want of a runner reads as a code fault until someone re-runs it, on master and on a pull request
alike.

**Rules out.** Job-level `continue-on-error` on a macOS leg: it lets a run pass when a job started
and failed, and does not cover a job cancelled in the queue (acke/neo4j-cli run 45623405217 has it
set on two macOS jobs that were cancelled this way, and concluded `failure`). A macOS leg on pull
requests only, which still fails a pull request's run while no runner is free. A macOS build in a
workflow of its own: the ruling takes macOS out of CI as a whole, not out of the `CI` run alone.

## A world opened to friends has a door the gate keeps

**Decision.** The door is the host gate's own route (`POST /v1/door`) on the listener beyond
loopback, answered there and never forwarded (`desktop/electron/src/worldDoor.ts`, `hostGate.ts`).
The password is hashed with Argon2id from Rust, through `desktop/shell-core-wasm`, on a worker
thread, and a check is counted, or refused, before it is hashed. The salt and hash are kept in the
world's directory under the owner credential's protection, outside `data/`. A world is open to
friends only beside its friends window and only after its host chose the rule (`openToFriends.ts`,
`main.ts`). `state.json` holds that choice, and a listed world recorded as `password` is told `open`
again at each start (`worlds.ts` `worldSteps`). Two joiners knock, and read the answers with one
function (`knockAt`, `client/src/net/worldDoor.ts`): the shell from its main process over a
pin-checked connection (`tlsPin.ts` `pinnedPost`), and the world's own page in a browser, at its own
origin, before it connects (`client/src/main.ts` `WORLD_DOOR`). The page keeps the door's token per
tab (`sessionStorage`), keeps the password nowhere, and knocks again only on the player's press or a
reload. A player is told once per `private` server, by their first join there, that its host can
read and change their data in that world; a server is the raw `(uri, db)` pair
(`client/src/ui/hostNoticeModel.ts`). An invite is text the address form takes: the app registers no
URL scheme. Those two are defaults the operator may overrule.

**Why.** The module never receives a password ("The gate checks a world's password; the module never
receives one"), so the gate answers the request itself. Electron's own crypto cannot compute Argon2id,
and a hash on the main thread would let a guess hold up the windows. Counting before the hash, with
at most four checks waiting or running, keeps a flood of guesses from filling memory with hashes. A
change of rule to `password` admits whoever is connected, so the shell waits for the host's own
player and refuses while another is connected. The host must be able to enter their own world after
a restart, whatever rule a shell that died left in force. Without its friends window nobody could
close a world to friends again. The shell checks the pin before any HTTP byte, so its password or
token goes to no other server. A `password` world refuses the connection of an identity the door has
not admitted, so a browser's page knocks first. A browser may be anyone's, so its token lasts a tab.

**Rules out.** Hashing on the main thread; a count taken after the hash; refunding a count on a right
password (a holder of the password could then have identities made without limit); forwarding the
door to the host, or letting the module check the password; the host itself listening beyond
loopback; leaving a world on `password` across restarts; keeping the listener when the friends window
is gone; a page knocking at any origin but its own, or keeping a password or a door token in
`localStorage`. Accepted limits: a browser trusts the certificate by its own check, not a pin, so a
friend who clicks through a warning sends the password to whoever answers; a page load the door let
in does not knock again, so a password set mid-play shows no prompt until a reload; a return from a
sign-in that finds the door busy or closed waits for a press while its one-use code (60 s) runs;
`Allowlist` is not built for a browser.

## The standalone server is the app's hosting code with no window; it takes no password as an argument, and its backups hold no credential

**Decision.** The server command (`desktop/electron/src/serverCli.ts` over `server.ts`) composes the
modules the Electron app hosts with (`host.ts`, `hostGate.ts`, `worlds.ts`, `worldCert.ts`,
`worldDoor.ts`, `openToFriends.ts`) in the order the app runs them, and has no gate, door or
upgrade rule of its own: each is in the module both use, and a module's contract says what it does
with no window and no player (`FriendsDeps`). Who may join and the world's password
are asked before anything starts, on the terminal or as lines of input; no option and no environment
variable carries a password. A stop waits for a creation or an upgrade in flight. `backup` copies
`data/`, `world.json` and what `state.json` says of the data; `restore` needs the world's `keys/` and
owner token already in its directory.

**Why.** A host for friends and a host for a player's own game must not drift apart in what they let
through: the gate, the door and the upgrade steps are the security and the data safety of both. A
password in an argument or the environment is readable by other users of the computer (`ps`,
`/proc`) and stays in shell history. An upgrade cut by a stop is undone at the next start and
refuses that start once, which an operator's ordinary restart must not meet. Backups go to shared
and off-site disks: one that held the owner token and the certificate key would hand whoever reads
it the world and every invite's trust. The credentials do not change in play, so they are kept
once, apart.

**Rules out.** A server that reimplements a gate or a door rule; a `--password` option or variable;
ending a publish to stop sooner; a backup that includes `keys/`, `owner-token`, `tls/` or
`door-password`, and a restore that makes new ones (the players' tokens and the invites would end).

## The standalone server certifies its domain over ACME with its own client, for the world's own key, and spaces its orders

**Decision.** Given `--domain`, the server command orders a certificate itself
(`desktop/electron/src/acme.ts`): an ACME client written over Node's `crypto` and `https`, with no
library, that proves the name by `http-01` alone. The certificate is for the world's own key, so the
`spki:` name and the fingerprint in every invite hold across renewals; the account the authority
knows the server by has a key of its own, in `tls/acme/` beside the certificate, for the user alone
and in no backup. Giving the option accepts the authority's terms; no contact address is sent. A
start with no certificate to serve that cannot obtain one is refused with the authority's reason.
Every order is recorded before its first request and counts as failed until it yields a certificate
for that name and key: after n failures in a row the running server waits `min(24 h, 15 min *
2^(n-1))` (for a certificate that lives under 20 days, a twentieth of its life at most: the next
entry), a start with nothing to serve asks once in 15 minutes at most, an order has 120 s, and after
an issue the next is `min(1 h, a third of the certificate's life)` away, or half of what is left of
its life (no less than that, 24 h at most) when the certificate was due already as it was asked for,
or within a tenth of its life of then (a clock far ahead: under a right one it is two thirds of its
life away). A record that cannot be written places no order and counts nothing. A certificate that
was issued and cannot be written is served, by a start as by a renewal: a refusal ends the command,
and a supervisor that restarts it would spend another each time. A renewal is due at two thirds of
the certificate's life. A renewal that fails leaves the certificate held being served, past its
expiry too, and the world is never served in plaintext; the world's `dns:` name is removed when the
authority refuses the name and when the certificate expires. The challenge answerer is open only
while an authorization is pending and answers one path for one `Host`.

**Why.** The flow needed is one order for one name: a JWS over ES256, a certificate request with one
name, and polling, all of which Node's `crypto` does. The maintained libraries bring an HTTP client
and an ASN.1 and X.509 stack into a process that holds a world's keys and answers the internet, for
code this small. `http-01` needs only the port the authority dials; `tls-alpn-01` would put a second
certificate path on the world's own listener, and the DNS challenge needs a DNS provider's
credentials. A host that restarts in a loop, a firewall that closes port 80, or a name that stopped
resolving must not spend the authority's rate limits (Let's Encrypt allows an account five failed
validations an hour for a name), so the count is kept on disk and written before the request, where
a crash cannot lose it. An expired certificate is still served because the desktop app authenticates
the key, not the dates, and the alternative is no server at all.

**Rules out.** An ACME dependency for this flow; a new key per renewal (every invite would end); a
contact address or a prompt for the terms (the command runs unattended); starting under the world's
self-signed certificate when a domain was asked for and none was issued (the host would hand out an
invite that browsers refuse); an order placed at every start, or a retry sooner than the spacing; a
`dns:` name kept after a refusal or an expiry.

## The standalone server certifies a public IPv4 address, in one spelling, and no other kind of address

**Decision.** Given `--public-address`, the server command orders a certificate for the address
with the client and the rules of the entry above, under an `ip` identifier and the authority's
`shortlived` profile, and the world lists `ip:<address>:<port>/<db>` while it holds one. The
address is IPv4, written as four decimal numbers with no leading zero, and outside every block of
the IANA IPv4 special-purpose registry, multicast and 240.0.0.0/4 (`addressRefusal`). Anything else
is refused before the world's port is taken, and again where the order is placed. A certificate for
an address that lives over 7 days, or begins more than 7 days ahead, is not served. After failed
asks the wait stops growing at a twentieth of the held certificate's life (8 h of 160; never under
15 min), which changes nothing for a certificate that lives 20 days or more.

**Why.** A browser authenticates a server by its address and a publicly trusted certificate
(`local-play.md` §3, fork (g)), and Let's Encrypt certifies an address only under `shortlived`: 160
hours, and 5 certificates for one address in 7 days. Renewal falls due 53 h 20 min before the
expiry: with waits doubling to 24 h, an authority unreachable for 32 h is next asked after it;
with 8 h at most, eleven asks fit. An address changes hands as a domain
does not, so its name must not outlive one short validation: hence the 7 days, whatever an
authority named by `--acme-directory` issues. One spelling, because the address is written into the
certificate request, the order, the `Host` the challenge answers to, the `ip:` name and the
`https:` address a browser opens, and a URL parser also reads `010.1.1.1`, `0x8.8.8.8` and
`134744072` as addresses. An IPv6 address is refused because the server's listener binds IPv4, and
the `Host` names its gate answers to and the page's content security policy take no bracketed host
(shell-core `world_origin`).

**Rules out.** Certifying a private, shared or link-local address (no authority may, and the same
address is another computer on every network); correcting a spelling instead of refusing it; the
registry's "globally reachable" column as the rule (its anycast blocks would pass, are no server's
own address, and Let's Encrypt refuses the whole registry); a cap of our own on certificates issued
(the authority's limit refills sooner than a local count could know, and failed asks back off
instead); an `ip:` name under the world's self-signed certificate (fork (g), G4b).

**Not defended.** A clock about three days or more ahead renews sooner than 5 in 7 days allow (it is
warned of, and the orders spaced, from about 3 days 19 hours), and one more than 53 hours behind
renews after the certificate has expired. A certificate the command cannot write to its directory is
served while it runs and asked for again at the next start, 15 minutes after its order at the
earliest. An authority named by `--acme-directory` that no browser trusts still gets the name
listed, as for a domain.

## The desktop shell signs its player in to the official server in its main process: Steam's ticket is exchanged there, the page is handed only the account token, and the server's address is the build's

**Decision.** The Electron build names the official server and the account service
(`MR_OFFICIAL_*`, all four or none; `docs/account-service.md`, "The desktop build's settings").
The main process asks Steam for a ticket, exchanges it at the account service and hands the page
the account token through one bridge verb, `accountToken`, answered only to the official window's
main frame. The token is kept in memory alone, and a fresh ticket replaces it 300 s before it
expires. A desktop page on the official server never joins anonymously, even when the shell cannot
sign in. A failed exchange is held before the service is asked again. The e2e suite stands Steam in
with a fake module that its driver preloads, steered by `MR_E2E_STEAM`.

**Why.** A page that could name the issuer could have the player's Steam ticket sent anywhere, so
the address and the issuer come from the build. The ticket is a bearer credential for the Steam
account at any service that accepts its identity; the token is what the page must send anyway, and
it is short-lived. The ticket grant issues no refresh token, so there is nothing to store and
nothing on disk to steal. The official module admits only an account that owns the game. A refused
exchange counts against the player's 30 an hour, which a page asking in a loop would spend. The
test machines run no Steam client.

**Rules out.** The page doing the exchange with a ticket handed over the bridge (it hands the page
the credential); the OIDC redirect in the shell's window (a prompt and Steam's browser sign-in,
where the shell can prove the player silently); persisting the token; reading the address or the
issuer from the shell document, which a page can influence; an anonymous fallback.

**Accepted.** The Tauri shell has no such verb. A `local` or `private` world's one-use ticket from
the desktop shell is the next entry's. A release build must name its server, and release packaging
must refuse loopback values, which the build accepts for the e2e suite.

## The desktop shell asks for a world's ticket in its main process, under the name it authenticated: the pin for a pinned world, never the address

**Decision.** In an Electron build that names an account service for worlds (`MR_WORLD_ISSUER` and
`MR_WORLD_CLIENT_ID`, both or neither; with an official server named too, the same service), the
game page's bridge has one more verb, `worldTicket`, which takes no argument. The main process
names the world from what it opened the window on: `spki:<pin>/<db>` for an invite with a
fingerprint, `spki:<certificate>/<db>` for a world it hosts, the `dns:` or `ip:` name a browser
would use for a `wss:` address it did not pin, and no name for anything else. It signs the player
in through the one session it holds, sends the ID token to `<issuer>/ticket` alone and hands the
page the ticket or the kind of the failure. With no name the page is answered `none` and sends the
join a client with no ticket source sends. Details: `docs/account-service.md`, "The desktop shell's
world tickets".

**Why.** A world redeems a ticket only under one of its own names, so the name is what stops a
host passing a player's ticket on to another world. In the shell a pinned server is vouched for by
its pin and by nothing else: the name a browser page computes is the address, and a ticket naming
the address of an invite that carries somebody else's fingerprint could be redeemed by the world
that really is at that address. The page cannot be asked for the name for the same reason it is
not handed the token: whatever it sends could be chosen by whoever got script into it. A world the
shell hosts has no fingerprint in its document, so only the main process, which told that world
its name, knows it. The account service for worlds is a setting of its own, not taken from the
official server's, because it must be the one the embedded module asks, a constant of the module's
build: a build whose official server signs players in elsewhere names none, and no page there is
given a ticket.

**Rules out.** A verb that takes the world's name or address; the page computing the name
(`worldNameFor` is a browser's rule and ignores a fingerprint); handing the page the ID token for
its own `POST /ticket`; turning the verb on wherever an official server is named; a join for an
identity the world does not know after a sign-in or a ticket request that failed; a second token
store.

**Accepted.** The build cannot check that the service it names is the one its module asks. The
world's gate says only that the account check failed when Steam is not running. No run has had a
world redeem a ticket the shell got: a module refuses a check address on loopback. The Tauri shell
has no such verb.

## A desktop spec quits an app that may host a world from a turn of the app's own loop, never with Playwright's `close()`

**Decision.** The end-to-end specs quit such an app through `quitApp` (`desktop/e2e/quit.ts`), which
asks with `setImmediate(() => app.quit())` inside `app.evaluate`; they never call
`electronApplication.close()` on it.

**Why.** `close()` runs `app.quit()` through the Node inspector, which V8 can deliver as an interrupt
nested in whatever JavaScript the main process is running. Inside the read callback of a socket the
world's gate holds, the quit destroys that socket, and Node throws a `RangeError` out of a libuv
callback. Electron shows a modal error box, the main process runs no JavaScript again, and killing it
leaves the host running. A player's quit (menu, window close, SIGTERM) arrives as a task of the
loop, not between that callback's check of the socket and its use of the answer.

**Rules out.** A retry, a longer limit, or killing what is left before the check (each hides a left
host); keeping `close()` and catching the box (the main process is already dead to JavaScript). The
specs that still call `close()` (`electronDriver.ts`, `shell.spec.ts`, `steam.spec.ts`) host no
world; one that comes to open a world moves to `quitApp` first.

## A browser on a friends server's own page signs in by a bind at the account service and holds no login token; the gate's policy names the service and Steam

**Decision.** In a browser, a `private` target has one ticket source, the bind, and only on the
world's own page (an `https:` page and a `wss:` world on one host and port, in a build that names
the account service); any other browser page there has none (`client/src/main.ts`,
`client/src/net/bindTicket.ts`). The gate's listener beyond loopback serves the client page at
`/bind-return` and adds the build's account service to `connect-src` and, with Steam's sign-in
origin, to `form-action` (`desktop/electron/src/hostGate.ts`, `desktop/shell-core/src/lib.rs`). The
identity a first bind checks is tied to the tab by the per-tab world token; there is no set-aside
step.

**Why.** The page may be a hostile host's own code, so it must never hold a login token. A browser
holds every redirect of a form's post to `form-action`, so naming the service alone blocks the hop
to Steam's sign-in. An `https:` page posting to an `http:` service on the same computer sends
`Origin: null`, which the service refuses, unless its referrer policy is `origin` (both measured in
Chromium). A browser keeps a `private` world's token per tab, so what an earlier visitor of the
device left in device storage is not the identity that gets bound.

**Rules out.** The OIDC source on a `private` page; a ticket source on a page that is not the
world's own; `form-action` naming the service alone; a wildcard, or a service the host chooses at
run time, in the policy; keeping the verifier on the device; redeeming a code whose bind this tab
did not start.

**Accepted.** A duplicated or restored tab carries the token, and a token written earlier in the
same tab by the same origin, valid at this world, would be bound. The page's entry script
(`client/src/entry.ts`) takes the code off the address before the page asks for the rest of the
client, so a reload before the redemption, or after a failed start, loses that sign-in. An
`http://localhost` service serves one computer. No test runs a join after a bind, or the world's
check against a real account service. Steam's sign-in origin is a second copy of the service's
endpoint that nothing pins.
