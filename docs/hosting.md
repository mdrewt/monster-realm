# Hosting a world with the standalone server

The standalone server package serves a world to friends from a computer with no desktop app: a
command run under Node that creates a world, starts it, stops it, backs it up and restores it. It
runs the desktop app's own code for each step (`desktop/electron/src/server.ts`), so a world it
serves has the same gate in front of its host, the same door and the same rules as a world the app
opens to friends ([`local-play.md`](local-play.md) §2, "The Electron app's encrypted transport").

Run and tested on Linux (x86-64). Nothing in this guide has been run on Windows or macOS.

## The package

`just server-package` builds it in `desktop/dist/monster-realm-server/`:

| Part                                     | What it is                                                              |
| ---------------------------------------- | ----------------------------------------------------------------------- |
| `monster-realm-server.cjs`               | The command: `node monster-realm-server.cjs <command>`                  |
| `lib/server/server.cjs`                  | The command's code, one file                                            |
| `lib/server/module/`                     | The server module a world is created with and upgraded to, and its hash |
| `lib/server/host/spacetimedb-standalone` | The SpacetimeDB host the command starts for a world                     |
| `lib/server/page/`                       | The game's page, served to a friend who joins in a browser              |
| `shell-core-wasm/pkg/`                   | The rules the gate and the door run                                     |

Copy the whole directory to the computer that will host; it needs Node 24 and nothing else from
this repository. The host binary is SpacetimeDB under its Business Source License; the licensor's
clarification on redistributing it for private servers is in [`local-play.md`](local-play.md) §1.

The module in the package is the `world` build of `just release-module`. It enforces game
ownership, and the sign-in a friend needs for that in a private world is not built: friends can
connect to a world served from this package, and none of them can enter play. `just server-package
open_join` embeds the module for anonymous play instead. The tests use that package; it checks no
ownership and is not one to give out.

## Commands

```sh
node monster-realm-server.cjs create "My world"     # prints: created world <id>
node monster-realm-server.cjs start <id>            # serves until told to stop
node monster-realm-server.cjs backup <id> <directory>
node monster-realm-server.cjs restore <id> <directory>
```

`--dir <directory>` on any of them says where the worlds are kept; the default is
`~/.monster-realm-server`. Exit codes: 0 when the command did what it was asked (for `start`: it
was told to stop and stopped), 1 when it refused or failed, with the reason on the error output,
and 64 for arguments it does not take, with its usage.

One command serves one world. A second `start`, a `backup` or a `restore` of a world that is being
served is refused, and so is the desktop app on a world the command serves, and the command on a
world the app has open: whoever starts first holds the world's port.

### `start`

```
start <id> [--address <ipv4>] [--name <host[:port]>] [--cert <file> --key <file>]
           [--access open|password] [--new-password]
```

It prints three lines once friends can connect (two when the invite has no fingerprint, see
[Encryption](#encryption)), and nothing listens beyond this computer before that:

```
serving world <id> (<name>) on <address>:<port>
invite: {"uri":"wss://<address>:<port>","db":"world-<id>","fingerprint":"<64 hex>"}
fingerprint: <64 hex>
```

A friend pastes the invite into the desktop app's address form. The port is the world's own, drawn
when the world was created (20000 to 32767) and written in its `world.json`.

- **`--address`** is the address of this computer to listen on. With one address the command uses
  it; with several it lists them and asks for the option. An address that is not this computer's is
  refused.
- **`--name`** is the name friends dial when it is not that address: a domain, or a router's public
  address that forwards the world's port to this computer. Give `host` (the world's port is
  assumed), or `host:port` when the forwarded port differs. The invite then carries the name, and
  the server answers to both.
- **Who may join** is asked the first time, and kept: `Open` (anyone who can reach the address and
  port; the invite is no secret) or `Password`. `--access` answers it on the command line and
  changes the choice later. With no choice recorded, none given and nobody to ask, the command
  refuses and never listens. The choice is recorded as the world is opened to friends: a `start`
  that fails after that, because the listener could not start, has still recorded it.
- **The password** is asked for when the world needs one and has none, and with `--new-password`,
  which is refused under `Open`. On a terminal it is typed unseen, once: a mistyped one is replaced
  with `--new-password`. With input that is not a terminal it is the next line of input: the line
  after the answer to "who may join" when that was asked too. No option and no environment variable
  carries it, so it is in no process listing and no shell history, and the command prints it
  nowhere. The world keeps a salted hash, not the password (`door-password` in the world's
  directory). Under `Password` the server admits nobody who has not given it; changing it removes
  nobody already admitted.

A build whose module differs from the one the world's data is on upgrades the world at `start`:
the data is copied first, to `world-backups/<id>/` beside the worlds, and an upgrade that does not
finish is undone from that copy at the next `start`. A world that a newer build created or upgraded
is refused, with nothing in its directory changed and no process touched.

### Stopping

Send the command SIGINT (Ctrl-C), SIGTERM, SIGHUP or SIGQUIT. It closes the listener, then the gate,
stops the host it started, prints `world <id> stopped` and exits 0. A stop that arrives while the
world is being created or upgraded waits for that step to finish, so the next `start` opens the
world as it is; if that step failed, the command says why and exits 1. An opening that has not
finished in 300 seconds is given up. The command stops the same way when a line it prints cannot be
written (a pipe whose reader has left), which it finds out only at its next line. On a fault of its
own it stops the host at once and exits 1, without waiting for a create or an upgrade in flight:
the next `start` creates the world again, or undoes the upgrade from the copy made before it. It
waits at most 30 seconds for the host; a host still running then is stopped by the next command on
the world.

Run as a service, the command has no terminal: choose who may join, and set the password, with one
`start` in a terminal first, and stop it. Both are kept, and later starts ask nothing. Under
systemd (not tested as a unit) the host is in the unit's control group, so the default
`KillMode=control-group` signals it together with the command and cuts a create or an upgrade the
command would have waited for. Use `KillMode=mixed`, which signals the command alone, and a
`TimeoutStopSec` above the 300 seconds an opening may take.

After `kill -9` or a power cut, the host may still be running (it is a process group of its own).
The next `start`, `backup` or `restore` of that world stops it first, by the record the command
kept of it. If the command was killed in the middle of an upgrade, the next `start` puts the data
back from the copy and refuses once, saying the upgrade did not finish; the start after that
upgrades again.

## Encryption

Nothing is served in plaintext beyond this computer. The listener friends reach is TLS 1.3 only.

**With no certificate given**, the world serves its own: a key and a self-signed certificate made
once, at the world's first start, and kept in `tls/` in its directory. The invite carries the
certificate's fingerprint, and a friend's desktop app connects only to a server that shows that
certificate. This needs no domain and works for a bare address. A browser warns about such a
certificate.

**With `--cert <file> --key <file>`**, the command serves that certificate and key instead: a PEM
certificate (a chain file is served whole) and its PEM private key, with no passphrase. Give
`--name` with the name the certificate is for. The command refuses to start, saying which, when a
file cannot be read, the first is not a certificate, the second is not a usable private key, the
certificate is not for that key, the key is neither an RSA key nor an EC key on P-256 or P-384 (the
kinds every app of the game connects to), the key is too short for TLS 1.3, the chain cannot be
parsed, it has expired or it is not valid yet. It does not check the name.
Under `Open` the invite then carries no fingerprint and a friend's app checks the certificate as a
browser does. Under `Password` the invite carries the fingerprint of the certificate you gave: the
app sends a password only to a server it has pinned. A renewed certificate over the same key keeps
that fingerprint; one over a new key needs the new invite given out. The files are read at start:
restart the command after renewing.

Obtaining a certificate is not built into the command (no ACME). A reverse proxy in front of the
listener is not tested. It would have to connect to the listener over TLS, send the name given as
`--name` as `Host`, and hand friends an address with no fingerprint, and every friend behind it
would count as one address for the connection and password limits.

## What a public host is exposed to

The port answers anyone who can reach it. What stands in front of the world's host is the gate:

- At most 32 game connections in all, and 4 from one address. Friends behind one router count as
  one address.
- At most 64 other connections (the page's files, password attempts), 16 from one address. A
  connection has 10 seconds for its TLS handshake, then 10 more to send a whole request head, and
  is closed when it misses either.
- Five password attempts in ten minutes from one address, or for one player, and thirty from
  everyone together; further ones are refused until earlier ones are ten minutes old.

Known gaps, each open to anyone who can reach the port:

- A page file being read has an idle limit (30 seconds for each 64 KiB) and no limit for the whole
  answer. Four addresses reading slowly can hold all 64 places, and while they do, no new connection
  is accepted: nobody loads the page, no password is taken and nobody joins.
- The check of whether a player was already admitted has no rate limit. Someone holding more than
  256 valid tokens of the world can keep its four places busy. A friend's right password can then
  be answered "busy" after the attempt was counted, and five of those lock that friend out for ten
  minutes.
- A friend who joins in a browser is never asked for the password: under `Password` the page loads
  and the world refuses them. Under `Password`, friends join with the desktop app.
- Changing the password removes nobody who was already admitted: a player let in by a password
  that has since been changed stays let in.

Under `Open` there is no check at all of who connects. The gate does not hide the host's address
from the people it serves, and it does not filter traffic: a firewall or a provider's protection
against floods is the host's to arrange.

## What a world's directory holds

`<directory>/worlds/<id>/`, for this user alone:

| Entry           | What it is                                                        | Secret |
| --------------- | ----------------------------------------------------------------- | ------ |
| `data/`         | The world: every table, as the host stores it                     | no     |
| `world.json`    | The database name and the port                                    | no     |
| `state.json`    | The name, the module the data is on, who may join                 | no     |
| `keys/`         | The host's signing keys: every player's token is checked by them  | yes    |
| `owner-token`   | The credential that may upgrade the world and change its rules    | yes    |
| `tls/`          | The world's certificate and its key: what every invite is tied to | yes    |
| `door-password` | The salted hash of the world's password                           | yes    |
| `host.json`     | The host process, while one runs                                  | no     |

## Backup and restore

```sh
node monster-realm-server.cjs backup <id> /mnt/backups/my-world-2027-01-05
```

Stop the world first. The backup is a new directory holding `data/`, `world.json` and what
`state.json` says of the data, and **none of the world's credentials**: no `keys/`, no
`owner-token`, no `tls/`, no `door-password`. A backup can sit on a shared disk without giving
anyone the world. The directory must not exist yet and must be outside the server's own
directories; it appears under its name only once it is whole. A backup that was cut short leaves
`<directory>.partial`, which the next backup to that name refuses beside: delete it.

Keep the four secret entries apart, once: they do not change as the world is played (the password
record changes when you change the password). Without `keys/` and `owner-token` a backup cannot be
restored; without `tls/` it can, and every invite given out ends, because the world gets a new
certificate.

```sh
node monster-realm-server.cjs restore <id> /mnt/backups/my-world-2027-01-05
```

Restore puts the backup's data in the place of the world's. **The data it replaces is not kept:**
back the world up first if it may be wanted. Who may join, and the password, stay as the directory
has them. The backup is never changed.

To restore on another computer, or after losing the directory: make `<directory>/worlds/<id>/`,
put the kept `keys/`, `owner-token`, `tls/` and `door-password` in it, closed to other users
(`chmod 700` the directory, `chmod 600` the files), and run `restore`. It refuses a directory with
no keys, an owner token that the keys did not make, and a backup of another world or of a newer
build.

A restore that cannot copy the backup (a file it may not read, a full disk) refuses and leaves
the world as it was. One that is cut short after the copy, while it puts the data in place, leaves
a world that `start` refuses (its `state.json` is gone) until `restore` is run again with the same
backup, which finishes it. After that the next `start` asks who may join again.

## What it costs to leave running

A served world with nobody connected, measured on the profile and by the method of
[`local-play.md`](local-play.md) §7: the figures are in §4 there, "The standalone server, nobody
connected".
