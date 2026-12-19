# Runbook: backups, restore, and the monitoring stack

Backup, restore and operational checks for the SpacetimeDB instance and the monitoring
stack (`ops/observability/`); the account service (`ops/auth/`) has its own runbook
(section 7). The deployment is local, with a single operator and no high-availability
requirement, so each procedure takes the simplest correct option.

Commands marked **destructive** stop services or replace data. Read the whole section
before running them.

## 1. What to back up

| Surface | Path (under SpacetimeDB's data directory) | Why |
|---|---|---|
| Commitlog | `replicas/<id>/clog` | The write-ahead log; append-only and never compacted |
| Snapshots | `replicas/<id>/snapshots` | Replay start points; without them a restore replays the whole commitlog |
| Control database | `control-db/` | Database identities, ownership, routing |
| Module bytes | `program-bytes/` | The published wasm; data restored against a different module is not a restore |
| Monitoring volumes | Prometheus, Loki, Tempo | Derived signals only; losing them loses history, not game state |

The data directory is usually `~/.local/share/spacetime/data`; the monitoring stack
reads it through `MR_SPACETIME_DATA_DIR` (`ops/observability/docker-compose.yml`).

## 2. Take a crash-consistent backup

A copy of a commitlog that is being appended to can capture a torn final record. Never
back up a running instance with a plain `cp` or `restic`. Use one of these two methods.

**Stop the world (default, destructive: brief downtime).** Replace the `systemctl`
lines with however you run the server:

```sh
export RESTIC_REPOSITORY=<repository> RESTIC_PASSWORD=<password>
export MR_DATA_DIR="$HOME/.local/share/spacetime/data"
systemctl --user stop spacetimedb
restic backup --tag monster-realm "$MR_DATA_DIR/replicas" "$MR_DATA_DIR/control-db" "$MR_DATA_DIR/program-bytes"
systemctl --user start spacetimedb
restic snapshots --tag monster-realm --latest 1
```

**Filesystem snapshot (no downtime).** Take an LVM, ZFS or btrfs snapshot, back up
from the read-only snapshot mount, then remove the snapshot. For example, with LVM:

```sh
sudo lvcreate --size 4G --snapshot --name stdb-snap /dev/vg0/home
sudo mount -o ro /dev/vg0/stdb-snap /mnt/stdb-snap
restic backup --tag monster-realm /mnt/stdb-snap/.local/share/spacetime/data
sudo umount /mnt/stdb-snap && sudo lvremove -f /dev/vg0/stdb-snap
```

**Freshness check.** Nothing in the monitoring stack watches the backup repository, so
check by hand after each backup:

```sh
restic snapshots --tag monster-realm --latest 1 --json | head -c 400
```

If the newest snapshot is older than twice your backup interval, the backup pipeline
is broken.

## 3. Restore drill and measured recovery time (destructive)

```sh
systemctl --user stop spacetimedb
mv "$MR_DATA_DIR" "$MR_DATA_DIR.pre-drill"
restic restore latest --target /
systemctl --user start spacetimedb
curl -s http://127.0.0.1:3000/v1/metrics | grep -E '^spacetime_replay_'
```

The host reports its replay cost on every start (`spacetime_replay_total_time_seconds`,
`spacetime_replay_commitlog_time_seconds`, `spacetime_replay_commitlog_num_commits`,
one series per database). That number is the recovery time; do not estimate it. Then
confirm the database answers and the content version is right:

```sh
cfg="$(node scripts/local-host-login.mjs http://127.0.0.1:3000)" &&
  ${cfg:+env "XDG_CONFIG_HOME=$cfg"} spacetime sql -s http://127.0.0.1:3000 <db> "SELECT content_version FROM config"
```

The commitlog only grows, so replay time grows with it. Repeat the drill periodically.
No drill has been recorded yet.

## 4. Monitoring stack retention

| Store | Retention | Setting |
|---|---|---|
| Prometheus | 30 days | `--storage.tsdb.retention.time=30d` in `ops/observability/docker-compose.yml` |
| Loki | 30 days | `retention_period: 30d` **and** `retention_enabled: true` in `ops/observability/loki/loki-config.yml` |
| Tempo | 7 days | `block_retention: 168h` in `ops/observability/tempo/tempo-config.yml` |

Loki needs both settings. `retention_period` alone deletes nothing, and logs grow until
the disk fills.

## 5. Keep everything on loopback

`/v1/metrics` answers without authentication (a plain `curl` returns every series,
labelled by database). The monitoring stack runs on the host network with every
service bound to `127.0.0.1`. Start SpacetimeDB with
`--listen-addr 127.0.0.1:3000`; its default is all interfaces. Check:

```sh
ss -tlnp | grep -E ':(3000|3001|3100|3200|8443|9090|9100|9101|12345) '
```

Every line must show `127.0.0.1`. Anything else means SpacetimeDB or a service is
reachable from the network and needs a reverse proxy in front of it before that is
acceptable. `MR_CADDY_BIND_ADDR` is the only setting meant to change if the stack is
ever exposed (`ops/observability/README.md`).

## 6. Log tailers read nothing: mount permissions

`alloy` and `mr-trace-relay` both run as uid 473 and read
`${MR_SPACETIME_DATA_DIR}/replicas` read-only. If uid 473 cannot read that path, both
containers stay up and answer their scrapes, so liveness alerts stay quiet, but no log
line is ever read.

```sh
sudo -u '#473' test -r "$MR_SPACETIME_DATA_DIR/replicas" && echo readable || echo BLOCKED
namei -l "$MR_SPACETIME_DATA_DIR/replicas"
```

Symptoms: the `AlloyIngestStalled` alert fires (throughput, not liveness), and
`curl -s 127.0.0.1:9101/health` shows `mr_trace_relay_lines_read_total` flat. Fix the
host-side permissions. Do not grant the containers extra capabilities; they run with
`cap_drop: [ALL]` and read-only mounts on purpose.

## 7. Account service

The account service in `ops/auth/` issues the tokens game modules trust; its runbook is
[`account-service.md`](account-service.md): start, admin accounts, key rotation, backup and
restore (with its drill record), and moving to another host. Two rules from that runbook bear on
this one:

- **Back it up apart from the game.** A module derives each account's `Identity` from the
  token's issuer and subject, so a lost account database orphans every account, which is worse
  than losing the game database.
- **Keep its keys out of the routine backup.** The login key can sign a token for any player;
  the keys go to a narrowly scoped secret store, and a backup set that ever holds them is a
  reason to rotate.

## 8. Deletion and backups

- An account deletion (`delete_account`, 7-day grace from
  `DELETION_GRACE_MS_DEFAULT` in `game-core/src/accounts/deletion.rs`) erases or
  anonymises the module's live state. It cannot reach host backups, snapshots or the
  commitlog: a deleted account can be restored from any backup older than the
  deletion. The `Identity` key and timestamps remain in shared historical rows
  (pseudonymisation, not erasure).
- Retuning the grace period is a code change to that constant.
- **Logs keep the key too.** The cascade ends with one `account_deletion_cascade` log line
  naming the erased account's `Identity` (`subject`), and a guest claim ends with one
  `guest_claim_export_purge` line naming the retired guest's (`guest`). These two lines tie
  an identity to its erasure or its claim. Like every other module log line that carries a
  caller's `Identity` (refusals and challenges, for example), they stay in Loki for its
  30-day retention (section 4). Alloy reads them from the host's
  `replicas/<id>/module_logs/*.log` files, which Loki's retention does not cover and nothing
  in this stack removes.
- **A deletion looks stuck:** check the account's `status`, `deletion_requested_at_ms`
  and `terminal_at_ms`, and whether it has an `account_deletion_reaper_schedule` row.
  A `PendingDeletion` account with no schedule row is re-armed by
  `ensure_deletion_reapers_armed`, which runs on `init` and `sync_content` (re-run
  `sync_content` as the owner). The cascade runs as one transaction and stamps
  `terminal_at_ms` last, so a half-erased account cannot persist.
- **Export bundles** are a second copy of one player's data. They are purged when the
  owner requests a new export, by the deletion cascade, by a guest claim (the retired
  guest's bundles), and by `export_bundle_reaper` after 7 days (`EXPORT_BUNDLE_TTL_MS`,
  `server-module/src/privacy.rs`). The reaper has one schedule row while bundles exist,
  a one-shot at the oldest bundle's expiry, and none otherwise; it runs at most once an
  hour, so a bundle is gone within an hour of its expiry. Nothing re-checks the row
  periodically. If a reaper run fails (the host logs the failed `export_bundle_reaper`
  call), its row is consumed and not replaced, and bundles then stay until the next
  export request, purge, `init` or `sync_content` re-arms it, which on a quiet server
  can be past the 7 days. To check, compare the two private tables as the owner:
  `cfg="$(node scripts/local-host-login.mjs "${STDB_SERVER:-http://127.0.0.1:3000}")" &&
  ${cfg:+env "XDG_CONFIG_HOME=$cfg"} spacetime sql -s "${STDB_SERVER:-http://127.0.0.1:3000}" <db> "SELECT
  COUNT(*) AS n FROM export_bundle"` non-zero with
  `SELECT COUNT(*) AS n FROM export_bundle_reaper_schedule` zero means bundles are waiting
  with no run armed; call `sync_content` as the owner to re-arm it, in the same shell:
  `${cfg:+env "XDG_CONFIG_HOME=$cfg"} spacetime call -s "${STDB_SERVER:-http://127.0.0.1:3000}" <db>
  sync_content` (the run follows
  an hour later when a bundle has already expired). `playtest_event` and `playtest_reaper_schedule` behave the same
  way, with a 5-minute delay and the next recruit attempt as the write that re-arms. Bundles in a backup live as long as the
  backup does.
- Nothing prunes backups when an account is deleted. Once a retention window is chosen,
  prune with a dry run first:

  ```sh
  restic snapshots --tag monster-realm --json | jq -r '.[] | "\(.time)  \(.short_id)"'
  restic forget --tag monster-realm --keep-daily 7 --keep-weekly 4 --dry-run
  ```

## 9. Validate the stack configuration

```sh
node --test ops/observability/checks/stack-config-checks.test.mjs   # pure config checks (also in just test)
just observability-validate                                         # upstream validators in the pinned images (needs Docker)
```
