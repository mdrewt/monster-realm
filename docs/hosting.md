# Hosting a world with the standalone server

The standalone server package serves a world to friends from a computer with no desktop app: a
command run under Node that creates a world, starts it, stops it, backs it up and restores it. It
runs the desktop app's own code for each step (`desktop/electron/src/server.ts`), so a world it
serves has the same gate in front of its host, the same door and the same rules as a world the app
opens to friends ([`local-play.md`](local-play.md) §2, "The Electron app's encrypted transport").

Run and tested on Linux (x86-64). Nothing in this guide has been run on Windows or macOS. Certificate
orders have run against Pebble, a test authority, only, never against Let's Encrypt or another public
one; for an address, the authority's check was switched off in the test.

## The package

`just server-package` builds it in `desktop/dist/monster-realm-server/`:

| Part                                     | What it is                                                              |
| ---------------------------------------- | ----------------------------------------------------------------------- |
| `monster-realm-server.cjs`               | The command: `node monster-realm-server.cjs <command>`                  |
| `lib/server/server.cjs`                  | The command's code, one file                                            |
| `lib/server/module/`                     | The server module a world is created with and upgraded to, and its hash |
| `lib/server/host/spacetimedb-standalone` | The SpacetimeDB host the command starts for a world                     |
| `lib/server/host/SpacetimeDB-LICENSE.txt` | That host's licence text, which stays beside it                         |
| `lib/server/page/`                       | The game's page, served to a friend who joins in a browser              |
| `shell-core-wasm/pkg/`                   | The rules the gate and the door run                                     |

Copy the whole directory to the computer that will host; it needs Node 24 and nothing else from
this repository. The host binary is SpacetimeDB under its Business Source License 1.1; the licensor's
clarification on redistributing it for private servers is in [`local-play.md`](local-play.md) §1.

The module in the package is the `world` build of `just release-module`. It enforces game
ownership. A friend can enter play only from a desktop app whose build names the account service for
worlds, and no run has had a world redeem a ticket the app got. A friend in a browser can enter play
only where [Which servers a browser can bind](#which-servers-a-browser-can-bind) allows it.
`just server-package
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
           [--domain <name> | --public-address <ipv4>]
           [--acme-directory <url>] [--challenge-port <port>]
           [--access open|password] [--new-password]
```

It prints three lines once friends can connect (two when the invite has no fingerprint, see
[Encryption](#encryption); one more with `--public-address`), and nothing listens beyond this
computer before that, but for the answer to a certificate authority's check while `--domain` or
`--public-address` obtains a certificate ([A certificate for a domain](#a-certificate-for-a-domain),
[A certificate for a public address](#a-certificate-for-a-public-address)):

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
- **`--domain`** is a domain name that reaches this computer. The command obtains a certificate
  for it from a certificate authority, serves it and renews it, and the invite carries the domain:
  [A certificate for a domain](#a-certificate-for-a-domain).
- **`--public-address`** is this computer's public IPv4 address, for a server that has no domain
  name. The command obtains a certificate for the address, serves it and renews it, and prints
  the address a browser opens:
  [A certificate for a public address](#a-certificate-for-a-public-address).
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

A friend who asks to be removed does it themself, in Profile's Privacy section, with "Remove me from
this world" (shown where the world holds their account). It deletes their link to the account and
their character with its monsters, items, money, quests and rank, not the account. To come back they
start over with a new character, and under `Password` they give the password again.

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

The world is never served in plaintext beyond this computer: the listener friends reach is TLS 1.3
only. The one plaintext answer beyond this computer is to a certificate authority's check, while
`--domain` or `--public-address` obtains a certificate.

**With none of `--cert`, `--domain` and `--public-address`**, the world serves its own: a key and a
self-signed certificate made once, at the world's first start, and kept in `tls/` in its directory.
The invite carries the certificate's fingerprint, and a friend's desktop app connects only to a
server that shows that certificate. This needs no domain and works for a bare address. A browser
warns about such a certificate.

**With `--cert <file> --key <file>`**, the command serves that certificate and key instead: a PEM
certificate (a chain file is served whole) and its PEM private key, with no passphrase. Give
`--name` with the name the certificate is for. The command refuses to start, saying which, when a
file cannot be read, the first is not a certificate, the second is not a usable private key, the
certificate is not for that key, the key is neither an RSA key nor an EC key on P-256 or P-384 (the
kinds every app of the game connects to), the key is too short for TLS 1.3, the chain cannot be
parsed, it has expired or it is not valid yet. It does not check the name.
Under `Open` the invite then carries no fingerprint and a friend's app checks the certificate as a
browser does. Under `Password` the invite carries the fingerprint of the certificate you gave: the
app sends a password only to a server it has pinned. A browser checks no pin: it trusts the
certificate by its own check, and a friend who clicks through a certificate warning sends the
password to whoever answers. A renewed certificate over the same key keeps
that fingerprint; one over a new key needs the new invite given out. The files are read at start:
restart the command after renewing.

**With `--domain <name>`**, the command obtains a certificate for that name from a certificate
authority and renews it while it runs: [A certificate for a domain](#a-certificate-for-a-domain).

**With `--public-address <ipv4>`**, it does the same for this computer's public address:
[A certificate for a public address](#a-certificate-for-a-public-address).

A reverse proxy in front of the listener is not tested. It would have to connect to the listener
over TLS, send the name given as `--name` as `Host`, and hand friends an address with no
fingerprint, and every friend behind it would count as one address for the connection and password
limits.

## A certificate for a domain

```sh
node monster-realm-server.cjs start <id> --domain play.example.org
```

The command asks a certificate authority for a certificate for the domain over ACME (RFC 8555),
serves the world's `wss:` and `https:` with it, and renews it without a restart. The authority is
Let's Encrypt unless `--acme-directory <url>` names another's ACME directory, an `https:` address.
**Giving `--domain` accepts that authority's terms of service**: the command prints their address
when it registers with an authority, at its first order there, and gives the authority no e-mail
address. The option is not given together with `--cert` and `--key`.

The name is a domain in lower case with at least two labels (`play.example.org`): no address, no
wildcard, no port. It must resolve to this computer's public address. `--name` may add a port
(`--name play.example.org:443`) when friends reach the world's port through another one; any other
`--name` is refused.

**Port 80 must reach this computer whenever a certificate is asked for**: at the first start and at
every renewal, for as long as the world is served. The authority checks the name by an HTTP request
to port 80 at the domain (the `http-01` challenge), and no other port will do for it. The command
listens for that request on port 80 of the address it serves on, or on `--challenge-port <port>`
when a router or firewall forwards port 80 there (binding port 80 itself needs the right to, which
an ordinary user on Linux does not have by default). That listener is open only while the authority
is checking, within the 120 seconds an order has; it answers the one request the authority makes,
for that domain, and gives every other request an empty 404 or no answer at all. A firewall that
closes port 80 after the first certificate stops every renewal.

**The key is the world's own** (`tls/key.pem`), so a renewal changes the certificate and never
the key. The invite carries the domain and the fingerprint of that key under `Open` and
`Password` alike: a friend's desktop app connects only to a server holding the key, and a browser
checks the certificate in its usual way, with no warning. An invite given out stays good across
renewals.

**Renewal.** A certificate is renewed once two thirds of its life are gone (after 60 days, for
one that lives 90). Connections open at that moment stay open; new ones get the new certificate.
The command asks the authority sparingly, and keeps count across restarts:

- An order has 120 seconds to finish, and counts as failed when it does not. So does one that
  stopping the command ended.
- After a failed order the running command does not ask again for 15 minutes, after two in a row
  for 30, then 1 hour, doubling to 24 hours at most; for a certificate that lives under 20 days,
  to a twentieth of its life at most (and never under 15 minutes). A `start` with no certificate
  to serve asks once in 15 minutes at most, however many orders failed before it.
- After a certificate is issued the running command does not ask for another for an hour (a
  third of the certificate's life, for one that lives under three hours). A certificate that is
  due for renewal when it is asked for, or within a tenth of its life after that, as happens when
  this computer's clock is far ahead, is followed by none for half of what is left of its life, 24
  hours at most, with a line on the error output.

**When it fails.** A `start` with no certificate it can serve that does not obtain one is refused
with the authority's reason, and nothing was served; a `start` within 15 minutes of such a failure
is refused without asking again, and says when it can be. Start without `--domain` and
`--public-address` to serve the world under its own certificate meanwhile. A certificate that was
issued and cannot be written to `tls/acme/` is served all the same, with a line on the error output;
the next `start` does not have it, and asks for another when it has none to serve, 15 minutes after
that order at the earliest. A renewal that fails is written to the error output with the reason, the
certificate held stays served, and the next attempt follows the spacing above. The world is never
served in plaintext. A certificate that expires before a renewal succeeds is still served by the
running command, with a line on the error output: browsers then warn, and the desktop app, which
checks the key and not the dates, still connects. A second line says when the world no longer lists
the name. A `start` does not serve an expired certificate: it asks for a new one.

**Starting again.** The certificate, the key of the account the authority knows the command by
and the record of its orders are in `tls/acme/` in the world's directory. A `start` with the same
domain and authority serves the kept certificate and asks for nothing, as long as it has not
expired; one that is due is renewed after the world is open. Another domain or another authority
starts over with a new order.

## A certificate for a public address

```sh
node monster-realm-server.cjs start <id> --public-address <ipv4>
```

For a server that has an address and no domain name. The command asks the authority for a
certificate for the address itself, and everything in
[A certificate for a domain](#a-certificate-for-a-domain) holds for it: the authority and its
terms (**giving `--public-address` accepts them**), port 80 and `--challenge-port`, the world's
own key, the spacing of orders, what a failure does and the files in `tls/acme/`. `--domain` and
`--public-address` are not given together, nor either with `--cert` and `--key`. What differs:

- **The address** is an IPv4 address written as four numbers (no leading zero, no port), and one
  the internet reaches. Refused before anything starts, and before the authority is asked: an
  IPv6 address, in any spelling (the server listens on IPv4 alone); a private address
  (10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16), a shared one (100.64.0.0/10), loopback, link-local
  (169.254.0.0/16), documentation, benchmarking, multicast and reserved addresses, and every other
  block of the IANA special-purpose registry. Let's Encrypt certifies none of those, and a world
  on one is joined with the desktop app, under the world's own certificate.
- **`--address` is still where the command listens.** The public address may be one no interface
  of this computer holds, a cloud provider's or a router's that forwards the world's port and
  port 80 here. `--name` may add a port (`--name <ipv4>:443`) when friends reach the world's port
  through another one; any other `--name` is refused.
- **A fourth line is printed**, the address a friend opens in a browser, after the invite:
  `browser: https://<ipv4>:<port>/`. It is printed under `Password` too, where the page asks for
  the world's password before it connects ([Friends in a browser](#friends-in-a-browser)).
  The invite carries the address and the fingerprint of the world's key, as under a domain.
- **The certificate is short-lived.** The command orders under the authority's `shortlived`
  profile, the one Let's Encrypt certifies an address under: such a certificate lives 160 hours
  and is renewed after 106 hours 40 minutes, so **port 80 must reach this computer every four
  days**, not every two months. A renewal that fails is tried again after 15 and 30 minutes, 1, 2
  and 4 hours, then every 8 hours: eleven asks in all, the first included, in the 53 hours before
  the certificate expires. A certificate for an address that lives over 7 days, or begins more
  than 7 days ahead, is not served: the order counts as failed.
- **Let's Encrypt issues an address 5 certificates in 7 days**, for every account together. One
  world uses fewer than two on average. Each world certifies with its own key, so three worlds
  behind one address fit and four do not. A `start` with another address or another authority, or
  with `--domain` in between, drops the kept certificate, and coming back to the address orders a
  new one; so does a `start` after `tls/acme/` was lost. A computer whose clock runs about three
  days or more ahead renews too soon to stay within the 5 (the command says so from about 3 days 19
  hours ahead), and one more than 53 hours behind renews after the certificate has expired.
- **An address can pass to someone else.** While the command runs it holds a certificate for the
  address it was given, whoever answers there now. Stop it, or start it with the new address,
  when the address changes.

### Which servers a browser can bind

A world lists the names it may be signed in to under. Every world lists the name of its key, which
the desktop app binds by: that is all a world under its own certificate, or under `--cert` and
`--key`, lists. A world started with `--domain` also lists its domain's name
(`dns:<domain>:<port>/<database>`, the port being the one friends dial), and one started with
`--public-address` its address's (`ip:<address>:<port>/<database>`), while it holds an unexpired
certificate the authority issued and the authority's last answer about the name was not a refusal.
Only such a server is one a browser can bind: a browser authenticates a server by its address and a
publicly trusted certificate, and by nothing else. The domain's or address's name is taken off the
world when the authority refuses a renewal and when the certificate expires, and put back by the
next certificate; the key's name stays throughout. A world started without `--domain` and
`--public-address` loses the name an earlier start gave it. When the world cannot be told its names
at a start, it opens with a line on the error output and may list an earlier start's name until it
has been told: the command tells it again at least once a minute (and, without those options, says
when it has).

For a browser to enter play, the package must be built with the account service's origin in the
client build's `VITE_MR_WORLD_TICKET_ISSUER`. The desktop build reads it, refuses a value that is
not an account service's origin, and prints what it found. A package that names none serves no
sign-in, and a browser joins only a world that checks no account. A service on `http://localhost`
serves only a browser on the host's own machine
([`local-play.md`](local-play.md) §3, "A browser binds a friends server it reached by address").

### Friends in a browser

Under `Password` the server's page asks for the world's password before it connects. A right
password makes the friend an identity, and that tab keeps its token until the tab is closed: a
reload, or the return from a sign-in, does not ask again. A browser's certificate check is its own,
not a pin ([Encryption](#encryption)).

- After the door let a tab in, that page load does not knock again. If the world then stops
  admitting the identity (a password is set while the friend plays), the page retries its
  connection and shows no prompt; a reload knocks again.
- A return from a sign-in that finds the door busy or the world closed waits for the friend's
  press, and the sign-in's one-use code lives 60 seconds.
- `Allowlist` is not built for a browser: no host can open a world under it.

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
- Changing the password removes nobody who was already admitted: a player let in by a password
  that has since been changed stays let in.
- With `--domain` or `--public-address`, the port the authority's check arrives on answers anyone
  while a certificate is being ordered: 16 connections, 5 seconds each, and when it is full the
  address holding the most loses its oldest. One address cannot crowd the authority out; many
  addresses connecting at once can, and so can one behind a forwarder that connects under its own
  address (a port proxy, a reverse tunnel), since the command then sees every connection as the
  forwarder's. The order then fails, the certificate held stays served and the next attempt follows
  the spacing in [A certificate for a domain](#a-certificate-for-a-domain). If the authority turns
  the check down, the domain's or address's name is also taken off the world until the next
  certificate.

Under `Open` there is no check at all of who connects. The gate does not hide the host's address
from the people it serves, and it does not filter traffic: a firewall or a provider's protection
against floods is the host's to arrange.

## What a world's directory holds

`<directory>/worlds/<id>/`, for this user alone:

| Entry           | What it is                                                                                   | Secret |
| --------------- | -------------------------------------------------------------------------------------------- | ------ |
| `data/`         | The world: every table, as the host stores it                                                | no     |
| `world.json`    | The database name, the world's port and its host's internal port                             | no     |
| `state.json`    | The name, the module the data is on, who may join                                            | no     |
| `keys/`         | The host's signing keys: every player's token is checked by them                             | yes    |
| `owner-token`   | The credential that may upgrade the world and change its rules                               | yes    |
| `tls/`          | The world's certificate and its key: what every invite is tied to                            | yes    |
| `tls/acme/`     | With `--domain` or `--public-address`: the certificate obtained, the authority account's key | yes    |
| `door-password` | The salted hash of the world's password                                                      | yes    |
| `host.json`     | The host process, while one runs                                                             | no     |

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
record changes when you change the password, and `tls/acme/` at each order). Without `keys/` and
`owner-token` a backup cannot be restored; without `tls/` it can, and every invite given out ends,
because the world gets a new certificate. `tls/acme/` alone can be left out: a `start` with
`--domain` or `--public-address` then registers with the authority again and orders a new
certificate, which counts toward what the authority issues one name or address in a week.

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
