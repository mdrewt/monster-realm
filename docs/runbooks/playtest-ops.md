# Runbook: local playtest operations

How to publish, serve, reset and identify a local playtest build. A playtest build is
the `open_join` module (it admits anonymous players; no `dev_reducers`) published to an isolated
database, plus the production client bundle (no DEV debug hooks). Every recipe here is in the
`justfile`.

## Prerequisites

- The `spacetime` CLI 2.16.1 on PATH and a running server. Start one in its own
  terminal, bound to loopback (the metrics endpoint is unauthenticated):
  `spacetime start --listen-addr 127.0.0.1:3000`.
- `just setup` (client dependencies) and `just wasm` (the prediction wasm package the
  client build imports). In a fresh checkout, the client build fails without both.
- GNU `timeout` on PATH (macOS: `brew install coreutils`), which the preflight uses.

Environment overrides:

| Variable | Default | Meaning |
|---|---|---|
| `STDB_SERVER` | `http://127.0.0.1:3000` | Server URL for every recipe below |
| `MR_PLAYTEST_DB` | `monster-realm-playtest` | Database name; the recipes refuse `monster-realm` (the dev database), in any letter case |

## The owner identity

On a loopback `STDB_SERVER` (`local`, or an http(s) URL on 127.0.0.1, localhost or [::1]) every
recipe here first logs in to that host through `scripts/local-host-login.mjs` and runs each
`spacetime` call as the identity the host issued, never the operator's `spacetime login`. The
identity's CLI config is
`${XDG_STATE_HOME:-~/.local/state}/monster-realm/<host>_<port>/spacetime/cli.toml` (mode 0600,
in a 0700 directory), one per host and port, shared by every worktree; the recipes export its
directory as `XDG_CONFIG_HOME`. A token the host still accepts is kept; a host restarted on new
keys refuses it, and the next recipe mints a new identity. Any other answer to that check stops the
recipe, naming the `cli.toml` to delete to start over as a new identity. That identity owns every
database it publishes. A publish to a database another identity owns fails with one line naming
the database and that it `has another owner`; nothing is retried or deleted. A loopback host named
without a scheme (`STDB_SERVER=127.0.0.1:3000`, with or without a path) stops every recipe before
any login or publish (`playtest-up` and `playtest-wipe` first run the preflight's `server ping`,
which needs no identity): name it `local` or `http://127.0.0.1:3000`. Any other loopback spelling (another address in 127.0.0.0/8, `0.0.0.0`, `[::]`, `[::ffff:127.x.x.x]` or `localhost.`, with or without a scheme; a loopback URL with a user name or password; a scheme-less form such as `127.1:3000`) is refused the same way, naming `http://127.0.0.1:<port>`: it would reach a local host on the operator's login. Any other `STDB_SERVER` runs on the operator's login.

When the host refuses the kept token (401: a host on other keys answered on that port), the helper
first copies the config to `cli.toml.refused-<UTC stamp>` beside it (0600, never overwritten), then
mints a new identity, and prints one line on stderr naming the copy. Moving the copy back over
`cli.toml` restores the earlier identity, and with it the databases it owns, once the host that issued
it answers on that port again. After several refusals the oldest copy holds the earliest identity:
the one the shared host issued, when another host answered on its port in between.

To run a `spacetime` command of your own as the owner, log in first and hand the config to that
one command (not exported into your shell), naming the same server:

```sh
cfg="$(node scripts/local-host-login.mjs "${STDB_SERVER:-http://127.0.0.1:3000}")" &&
  ${cfg:+env "XDG_CONFIG_HOME=$cfg"} spacetime sql -s "${STDB_SERVER:-http://127.0.0.1:3000}" \
    "${MR_PLAYTEST_DB:-monster-realm-playtest}" "SELECT content_version FROM config"
```

For a server that is not loopback the helper prints nothing and the `env` prefix drops out, so the
CLI uses the operator's own config and `XDG_CONFIG_HOME`, set or not.

### Databases an earlier login owns (one time)

A database published before the recipes logged in to the host is owned by the operator's cloud
identity, and every recipe's publish to it now fails with `has another owner`. On the shared host
on `http://127.0.0.1:3000` these are `monster-realm`, `monster-realm-playtest`,
`monster-realm-smoke`, `monster-realm-load`, `monster-realm-load-zones`, and the e2e suite's `monster-realm-shard-<i>`
(one per `just e2e-shards` shard) and `<db>-signin-gate` (for each e2e database `<db>`). The
commands below run as the operator's own login: the CLI's default config, with no
`XDG_CONFIG_HOME` override. They work only while the host accepts that login's token. Once per
such database:

1. For the playtest database, keep its playtest data first. The report keeps only the aggregate
   rates: `STDB_SERVER=http://127.0.0.1:3000 MR_PLAYTEST_DB=monster-realm-playtest node
   scripts/playtest-report.mjs > playtest-report.txt`. The raw rows need an export of their own:
   `spacetime sql --format json -s http://127.0.0.1:3000 monster-realm-playtest "SELECT * FROM
   playtest_event" > playtest_event.json`.
2. Delete the database as that owner: `spacetime delete -s http://127.0.0.1:3000 <db>`.
3. Run the recipe again (`just playtest-up`, `just publish`, …): it publishes the database anew as
   the host's identity.

The recipes cannot delete such a database: they never run as the operator's login. If the host
refuses that login's token (`Invalid token: InvalidSignature`, as when the cloud's signing keys
rotate), a fresh `spacetime login` of the same account may be accepted again (not verified); try
steps 1 and 2 after it. The last resort acts on the WHOLE host, not on one database: stop the host
and start it on a fresh data directory (`spacetime start --data-dir <new dir> --listen-addr
127.0.0.1:3000`). Every database of the data directory it stopped on, whoever owns it, stays
there unserved; export what you need from them first.

## `just playtest-preflight`

Checks that the `spacetime` CLI and `timeout` exist, then runs
`timeout 10 spacetime server ping "$STDB_SERVER"` and requires its `Server is online`
line. It exits 1 with a one-line pointer to `spacetime start` when no server answers.
`playtest-up` and `playtest-wipe` run it first, before the login above, so a stopped host gets
this guidance and no login is tried; `playtest-verify-release` and `playtest-report` do not run
it.

## `just playtest-up`

1. Refuses a dev-default `MR_PLAYTEST_DB`, runs the preflight, then logs in to the host.
2. `spacetime build --module-path server-module --features open_join`.
3. `spacetime publish -s "$STDB_SERVER" --module-path server-module
   --build-options="--features open_join" -y "$MR_PLAYTEST_DB"`, with no `--delete-data`, so
   existing data survives. Both steps name `open_join` because a playtester has no account, and a
   build that names no feature admits nobody.
4. `spacetime call ... sync_content`, failing if the output says rejected or
   unauthorized. Only the identity that first published the database (its owner, the host's
   identity above) may call it.
5. `just playtest-verify-release`, then the production client build with
   `VITE_STDB_DB="$MR_PLAYTEST_DB"` (the build writes `client/dist/shell-config.js`, the
   shell document naming the playtest database), then `just playtest-verify-build`.
6. Starts `vite preview` in the background, records its PID in
   `${TMPDIR:-/tmp}/mr-playtest-preview.pid`, and prints the URL (by default
   `http://localhost:4173`).

The built client joins the address in `client/dist/shell-config.js`: `ws://127.0.0.1:3000`
unless `VITE_STDB_URI` is set for the build. To serve the build against another SpacetimeDB
address, set `VITE_STDB_URI` for the build, or replace `client/dist/shell-config.js` after it.
`just playtest-verify-build` checks the database name only, not the address. Returning players
keep their identity only if the `uri` and `db` strings are spelled exactly as before: their
stored token is keyed on those strings.

Re-running it republishes and re-syncs content without a wipe. Run
`just playtest-down` first if a preview is already running: a second `playtest-up`
overwrites the PID file, and the first preview then has to be stopped by hand.

A republish that adds a column to a table clients subscribe to disconnects every
connected client (the CLI prints "All clients will be disconnected due to breaking
schema changes"). A client bundle built before the column existed then reconnects but
cannot decode the rows: it never joins and shows no error, only uncaught exceptions in
the console. Publish the module and serve the matching client build together, and have
players reload.

The module publishes each player's movement acknowledgement on `character.acked_seq`,
written by `movement_tick`. The served client must be a build that reads
`character.ackedSeq`.

A publish can fail with "Aborting because publishing would require manual migration or
deletion of data". This happens when the database holds a schema the automatic
migration cannot convert, for example a database published by an older SpacetimeDB
whose enum variants were renamed. That database needs `just playtest-wipe`, which
destroys its data, or a different `MR_PLAYTEST_DB`.

## `just playtest-down`

Stops the preview recorded in the PID file and deletes the file. The module and its
data persist.

## `just playtest-verify-release`

Runs `node scripts/verify-release-reducers.mjs`, which reads the published module with
`spacetime describe --json "$MR_PLAYTEST_DB"` and fails if any reducer named in that
script's `FORBIDDEN_REDUCERS` list is present, or if the introspection failed or found no
reducers at all.
It checks what was published, not the source tree. Output on success:
`verify-release-reducers: OK — <N> reducer(s) in published module "<db>"; no dev reducers …`.

## `just playtest-verify-build`

Runs `node scripts/verify-build-hooks.mjs`, which scans `client/dist/**/*.js` for a
DEV hook binding (`__game`, `__mrTrade`, `__mrPvp`, `__mrTactics`). It fails if one is
present, or if `client/dist` is missing or contains no `.js` bundle. It also fails if
`MR_PLAYTEST_DB` is empty or `monster-realm`. It then requires that `shell-config.js` exists,
that running it (in a time-bounded `node:vm` context) sets a readable `__MR_SHELL_CONFIG__`
with a string `connection.db`, and that this `db` is exactly `MR_PLAYTEST_DB`. It fails if any
other file in the build contains the `MR_PLAYTEST_DB` name (a name elsewhere is an address
baked back into the build, which a host could not change), or if `index.html` does not load
`/shell-config.js` from a classic `<script>` tag (outside comments, without `async`, `defer`,
`nomodule` or `type`). Run on its own, it therefore needs the same `MR_PLAYTEST_DB` the build
used. Success prints `verify-build-hooks: OK — …`.

## `just playtest-wipe` (destructive)

Refuses the dev database, runs the preflight, logs in to the host, republishes with
`--delete-data -y`
(every row in `$MR_PLAYTEST_DB` is lost), calls `sync_content`, and re-runs
`playtest-verify-release`. `--delete-data` re-runs `init`, which makes the publishing identity
the owner again; the host refuses the publish unless that identity, the host's identity above,
already owns the database.

The browser's stored token is issued by the server, not by the database, so after a
wipe the client reconnects as the same identity into the empty database, and
`join_game` creates a fresh character and starter monster. For a different identity,
close the tab.

## A schema consolidation

A consolidation is a module change the automatic migration refuses: it drops tables or
columns (`docs/DECISIONS.md`, "Schema changes are additive"). Every database published
from an earlier module has to be wiped, in one step, when the consolidation merges:

1. The playtest database: `just playtest-wipe`, from a checkout of the merged commit.
2. A local development database, as the host's identity: run
   `cfg="$(node scripts/local-host-login.mjs "${STDB_SERVER:-http://127.0.0.1:3000}")" &&
   ${cfg:+env "XDG_CONFIG_HOME=$cfg"} spacetime publish -s "${STDB_SERVER:-http://127.0.0.1:3000}"
   --module-path server-module --build-options="--features open_join" --delete-data -y <name>`
   (the default name is `monster-realm`), then, in the same shell,
   `${cfg:+env "XDG_CONFIG_HOME=$cfg"} spacetime call -s "${STDB_SERVER:-http://127.0.0.1:3000}" <name>
   sync_content`. `just publish` keeps data, so on such a database
   it stops with "publishing would require manual migration or deletion of data".

Serve the client build of the same commit: the consolidation raises the oldest protocol
the module accepts, so an older client is shown "This server runs a newer Monster Realm.
Update the game to join." and joins nothing. The one exception is the consolidation that
gave the private `encounter` table its per-kind rate list: it touches no wire-contract
entry and moves neither protocol number. The nightly republish check needs no step: it
starts from an empty host.

## `just playtest-report`

Runs `node scripts/playtest-report.mjs`, which reads the private `playtest_event`
table over `spacetime` SQL and prints aggregate recruit rates only
(`weakenFirstRate`, `successRate`, `baitRate`, `recatchRate`), never identities.

## Identity and sessions

- The client keeps its token in the tab's `sessionStorage` (`net/authToken.ts`).
  A reload keeps the identity; a new tab or a closed tab means a new identity.
- A reload keeps monsters, inventory, currency, quests, profile and map position:
  disconnecting deletes the `player` and `character` rows and saves where the
  character stood, and `join_game` puts the new character there.
- A duplicated tab copies `sessionStorage`, so both tabs share one identity. The
  server resolves battles and trades only when the identity's last connection closes
  (`player_session` in `server-module/src/lib.rs`), so closing one of the two tabs no
  longer forfeits anything. Both tabs still drive the same character.
- If the server itself is reset (new data directory, a different `STDB_SERVER`), the
  stored token stops verifying. After two rejections the client connects anonymously
  once and stores the new token. A brief `Failed to verify token` status line during
  that is expected.

## Which build and database am I on?

- Client build: `window.__mrBuild` in the browser console, or the `#build-stamp`
  element, shows the git short SHA and build time. If it is stale, re-run
  `just playtest-up` and hard-reload.
- Database and content version:

  ```sh
  cfg="$(node scripts/local-host-login.mjs "${STDB_SERVER:-http://127.0.0.1:3000}")" &&
    ${cfg:+env "XDG_CONFIG_HOME=$cfg"} spacetime sql -s "${STDB_SERVER:-http://127.0.0.1:3000}" \
      "${MR_PLAYTEST_DB:-monster-realm-playtest}" "SELECT content_version FROM config"
  ```
