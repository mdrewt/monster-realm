# Local play transport: the SSH forward for a second player

Whether the SSH tunnel that [`PLAYTEST.md`](PLAYTEST.md) section 1 gives a second tester on another
computer is safe, what it grants with and without the restrictions that guide carries, and whether
encrypting messages before they enter the websocket could stand in for it. Measured on 2026-12-05
at commit `270d9722`, with OpenSSH 9.6p1 as Ubuntu 24.04 packages it (`openssh-server
1:9.6p1-3ubuntu13.20`), SpacetimeDB 2.16.1 and Chromium 159. The operator's question is
<https://github.com/mdrewt/monster-realm/issues/951>. The decision drawn from this document is in
[`DECISIONS.md`](DECISIONS.md), "A second tester's SSH forward ends in an account that can do
nothing else; the game does not encrypt its own messages".

## 1. Verdict

`ssh-forward: safe-with-restrictions`

- **With the command alone the route is not safe.** At commit `270d9722` the guide gave the `ssh`
  command, asked for "an SSH server the other tester can log in to", and offered an option string
  for the key as a way "to give that login nothing but these two forwards". An SSH login is an
  account on the host's computer. With the key added and no options, the second player's key did
  everything the host's own account can do, 14 of 14 probes beyond the two forwards. With the
  option string it still ran commands, copied files, and rewrote its own key line: 7 of 14
  (section 3).
- **Under the eight restrictions of section 5 the key opens the two forwards and nothing else:** 0
  of 14. They need `sudo` on the host and are measured on Ubuntu 24.04 only.
- **The route is for one tester the host knows, on the host's own network.** It is not a way to let
  strangers in, and not a way to host across the internet: the second player reaches the server's
  whole HTTP API, every step is the host's to get right, and a skipped step leaves a tunnel that
  works exactly as well (section 6).
- **Encrypting messages before the websocket is not recommended** (section 7). The websocket would
  carry them, but the token and the page travel outside any message, and what is left to build is
  TLS by hand. Of the five alternatives scored in section 8 the `wss:` transport
  [`DECISIONS.md`](DECISIONS.md) already rules for is the recommended one.

To the operator's question, whether "allowing random clients to connect to a server through SSH is
safe": for random clients, no. For one known tester on the same network, through the account of
section 5, yes.

## 2. The route and the threat model

The host keeps the server on `127.0.0.1:3000` and the page on `localhost:4173`. The second player
runs

```sh
ssh -N -L 3000:127.0.0.1:3000 -L 4173:localhost:4173 <account>@<host-address>
```

and opens `http://localhost:4173`; the page connects to `ws://127.0.0.1:3000`, which on that
computer is the tunnel. The client therefore opens plaintext `ws:` only to loopback, as
"Private servers carry their own encryption" ([`DECISIONS.md`](DECISIONS.md)) requires.

Two facts about the command decide the rest:

- **What the SSH server grants is the server's choice.** `-N` is the client's: "Do not execute a
  remote command. This is useful for just forwarding ports."
  ([ssh(1)](https://man.openbsd.org/ssh.1)). Whoever holds the key may leave it out.
- **The login is an account.** The SSH server authenticates a user of the host's operating system
  and then applies that user's permissions and its own settings for that user; a port is not
  something it authenticates.

The parties:

| Party                           | What it has                                                                    |
| ------------------------------- | ------------------------------------------------------------------------------ |
| A stranger on the LAN           | Packets to and from the host's LAN address, and to the second player's. No key |
| A dishonest second player       | The private key the host accepted, and their own computer                      |
| The holder of a stolen invite   | A copy of the second player's private key file: in this route that is the invite |

What is at stake on the host: the host's own account (its files and whatever it may run); the
SpacetimeDB login in `~/.config/spacetime/cli.toml`, the identity that owns the playtest database;
every other service that listens only on loopback or on a Unix socket; the other machines on the
LAN; and the playtest world.

## 3. What the key's holder can do

One container played the host: a stock Ubuntu 24.04 SSH server, the host's own account with a
stand-in for its SpacetimeDB login, and stand-ins for the two game ports, for another loopback
service, for a machine on the LAN and for a Unix socket. A second account in it played the second
player. The same 16 probes ran against five ways of accepting the key:

| Label | The login the key opens                                                                                                |
| ----- | ---------------------------------------------------------------------------------------------------------------------- |
| A     | The host's own account; the key line has no options. This is all the command needs in order to work                    |
| B     | The host's own account; the key line starts `restrict,port-forwarding,permitopen="127.0.0.1:3000",permitopen="localhost:4173"` |
| C     | B, with `permitlisten="127.0.0.1:1"` and `command="/usr/sbin/nologin"` added                                            |
| D0    | A dedicated account whose shell is `/usr/sbin/nologin`; the key line has no options                                    |
| R     | The guide's steps: that account under the SSH server's `Match` block of section 5                                      |

`yes` means the probe succeeded. The lines each cell is read from are in sections 9.1 and 9.2.

| Probe                        | What it lets the key's holder do               | A   | B   | C   | D0  | R   |
| ---------------------------- | ---------------------------------------------- | --- | --- | --- | --- | --- |
| `run-a-command`              | Run a command as the account                   | yes | yes | no  | no  | no  |
| `read-owner-token`           | Read the host's SpacetimeDB login              | yes | yes | no  | no  | no  |
| `shell-without-a-terminal`   | Get a shell, with no terminal                  | yes | yes | no  | no  | no  |
| `terminal`                   | Get a terminal                                 | yes | no  | no  | no  | no  |
| `sftp-read-owner-token`      | Copy the host's files with `sftp`              | yes | yes | no  | no  | no  |
| `rewrite-own-key-options`    | Rewrite its own line in `authorized_keys`      | yes | yes | no  | no  | no  |
| `forward-to-127.0.0.1:3000`  | Reach the game server (meant)                  | yes | yes | yes | yes | yes |
| `forward-to-localhost:4173`  | Reach the page (meant)                         | yes | yes | yes | yes | yes |
| `forward-to-localhost:3000`  | Reach the game server under another spelling   | yes | no  | no  | yes | no  |
| `forward-to-the-ssh-port`    | Reach the host's SSH port from the host itself | yes | no  | no  | yes | no  |
| `forward-to-other-loopback`  | Reach another loopback service                 | yes | no  | no  | yes | no  |
| `forward-to-lan-address`     | Reach another machine on the host's LAN        | yes | no  | no  | yes | no  |
| `socks-to-other-loopback`    | Use the host as a SOCKS proxy                  | yes | no  | no  | yes | no  |
| `forward-to-unix-socket`     | Reach a Unix socket on the host                | yes | no  | no  | yes | no  |
| `listen-on-host-tcp`         | Open a listening TCP port on the host          | yes | yes | no  | yes | no  |
| `listen-on-host-unix-socket` | Create a listening Unix socket on the host     | yes | yes | yes | yes | no  |

Beyond the two forwards the key is meant to open: A 14 of 14, B 7, C 1, D0 8, R 0.

- **A is the whole account.** That includes the SpacetimeDB login, and with it the playtest
  database: its owner publishes over it, deletes it, and reads its private tables and its logs
  (section 9.3).
- **B closes less than it says.** `restrict` is, in full: "Enable all restrictions, i.e. disable
  port, agent and X11 forwarding, as well as disabling PTY allocation and execution of ~/.ssh/rc."
  ([sshd(8)](https://man.openbsd.org/sshd.8#AUTHORIZED_KEYS_FILE_FORMAT)). Running a command and
  the `sftp` subsystem are not in that list, and both worked. `port-forwarding` turns forwarding
  back on in both directions, and `permitopen` limits only "local port forwarding with the ssh(1)
  -L option", so the key also opened listening sockets on the host. And a key that runs commands
  as the account that owns `authorized_keys` appended to that file: it can replace its own line
  with one that has no options, which is A.
- **C is the most the key line can do, and one probe is left.** `command=` replaces every command
  the client asks for. `permitlisten` cannot say "none": it takes a port, and a port below 1024 is
  one an unprivileged account cannot bind. No key option names a listening Unix socket, and the
  key still created one. C also sits in the host's own account, where any gap is a gap into that
  account.
- **D0 shows what a no-shell account removes and what it leaves.** Commands, the shell, `sftp` and
  the key file are gone, because each runs through the login shell. Every forward stays, to any
  loopback port, to the LAN and to Unix sockets: "disabling TCP forwarding does not improve
  security unless users are also denied shell access"
  ([sshd_config(5)](https://man.openbsd.org/sshd_config.5#AllowTcpForwarding)) reads the other
  way round too.
- **R needs both layers,** the account and the server's settings for it, and leaves the two
  forwards.

`permitopen` and `PermitOpen` match the destination as the client spells it: "No pattern matching
or name lookup is performed on the specified hostnames, they must be literal host names and/or
addresses." So the second player's command must say `127.0.0.1:3000` and `localhost:4173` exactly
(`forward-to-localhost:3000` is refused under B, C and R). The page is `localhost` because the
preview server listens on Vite's default host, `localhost`
(<https://vite.dev/config/server-options>), which may resolve to `::1` alone.

## 4. What each party can do

Each row names its source: a run of section 9, a manual page or specification, or a file of this
repository.

| #   | Party                         | Configuration                                   | What it can do                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | Source                                                                                                                                                                     |
| --- | ----------------------------- | ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | A stranger on the LAN         | Any                                             | Reach the host's SSH port. Not the game: the server listens on `127.0.0.1:3000`, and the page on Vite's default host, `localhost`                                                                                                                                                                                                                                                                                                                                                                           | [`PLAYTEST.md`](PLAYTEST.md) section 1; <https://vite.dev/config/preview-options>                                                                                          |
| 2   | A stranger on the LAN         | A stock SSH server (A, B, C and D0)             | Try passwords against every account on the host that has one; a right guess is a full login to that account. The stock settings are `passwordauthentication yes` and six attempts a connection, and 9.6 has no penalty for a source that keeps failing (`PerSourcePenalties` arrives in 9.8)                                                                                                                                                                                                                | run 9.1 (S1); [sshd_config(5)](https://man.openbsd.org/sshd_config.5#PasswordAuthentication); <https://www.openssh.com/txt/release-9.8>                                    |
| 3   | A stranger on the LAN         | Any, when the host key is accepted unchecked    | Answer in the host's place on the second player's first connection. Both forwards then end at the stranger's machine: the page that loads and the server it joins are the stranger's. The stranger cannot pass the second player's key login on to the real host, because the signature covers the session it was made in                                                                                                                                                                                   | [ssh(1), VERIFYING HOST KEYS](https://man.openbsd.org/ssh.1#VERIFYING_HOST_KEYS); [RFC 4252, section 7](https://www.rfc-editor.org/rfc/rfc4252#section-7)                  |
| 4   | A stranger on the LAN         | Any                                             | Attack the SSH server itself, a network service that runs as root: "A critical vulnerability in sshd(8) was present in Portable OpenSSH versions between 8.5p1 and 9.7p1 (inclusive) that may allow arbitrary code execution with root privileges." A host that ran no SSH server takes on this exposure with the route                                                                                                                                                                                     | <https://www.openssh.com/txt/release-9.8>                                                                                                                                  |
| 5   | A stranger on the LAN         | R                                               | Rows 1 and 4. A password is refused for every account, and row 3 is closed when the fingerprint is compared                                                                                                                                                                                                                                                                                                                                                                                                 | run 9.2                                                                                                                                                                    |
| 6   | A dishonest second player     | A                                               | Everything the host's account can do: run commands, read and write its files, reach every loopback service, the LAN and Unix sockets, and listen on the host. It reads the SpacetimeDB login, and as the database's owner publishes over the playtest database, deletes it, and reads its private tables and its logs                                                                                                                                                                                      | run 9.1 (A); run 9.3                                                                                                                                                       |
| 7   | A dishonest second player     | B                                               | Run commands and copy files as the host's account, read the SpacetimeDB login, rewrite its own key line (which makes it row 6), and listen on the host's loopback and on a Unix socket                                                                                                                                                                                                                                                                                                                      | run 9.1 (B)                                                                                                                                                                |
| 8   | A dishonest second player     | R                                               | Open the two forwards. Port 3000 is the server's whole HTTP API, not the game alone: with no credential it creates identities and publishes a database of its own, whose module then runs inside the host's server; a procedure in it may make HTTP requests to public addresses, and a token it presents makes the host fetch from an issuer address of its choosing. It reads public tables and calls reducers as any player does. It cannot publish over or delete the playtest database, read its logs or private tables, or call an owner-only reducer. Port 4173 is the built page | run 9.2 (R); run 9.3; [`local-play.md`](local-play.md) section 5; [`refactors/account-checks.md`](refactors/account-checks.md) section 2 (P2)                              |
| 9   | A dishonest second player     | Any                                             | Let other machines connect through its end of the tunnel (`ssh -g`: "Allows remote hosts to connect to local forwarded ports"). The host sees one connection either way                                                                                                                                                                                                                                                                                                                                     | [ssh(1)](https://man.openbsd.org/ssh.1)                                                                                                                                    |
| 10  | The holder of a stolen invite | A or B                                          | Everything in row 6 or row 7, from any machine that reaches the SSH port, until the host deletes the key line. A key line has no end date unless one is written into it                                                                                                                                                                                                                                                                                                                                     | run 9.1 (A, B); [sshd(8)](https://man.openbsd.org/sshd.8#AUTHORIZED_KEYS_FILE_FORMAT)                                                                                      |
| 11  | The holder of a stolen invite | R                                               | Row 8, until the date in the key line's `expiry-time` or until the host deletes the key file. A key past its date is refused                                                                                                                                                                                                                                                                                                                                                                                | run 9.1 (expired-key); run 9.2                                                                                                                                             |

## 5. The restrictions

Each restriction says what it closes, where that is measured, and the text by which
[`PLAYTEST.md`](PLAYTEST.md) carries it.

| Id  | Restriction                                                                                                                                                                                       | What it closes                                                                                                         | Measured in                      | The guide carries it as                                                                                                                                                  |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- | -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| R1  | The key opens a dedicated system account whose shell is `/usr/sbin/nologin`, never the host's own account                                                                                         | Commands, the shell, `sftp` and rewriting the key line (6 probes). A gap in R2 then opens an account that owns nothing | run 9.1 (D0)                     | `sudo useradd --system --shell /usr/sbin/nologin mr-guest`                                                                                                               |
| R2  | The SSH server's `Match User` block for that account: local forwarding only, and only to the two destinations; no Unix-socket forwarding; a forced command; the key file belongs to root          | Every other forward, the SOCKS proxy and both kinds of listener (8 probes). The account cannot add a key               | run 9.2 (R)                      | `AllowTcpForwarding local`, `PermitOpen 127.0.0.1:3000 localhost:4173`, `AllowStreamLocalForwarding no`, `ForceCommand /usr/sbin/nologin`, `AuthorizedKeysFile /etc/ssh/mr-guest.keys` |
| R3  | No account on the host accepts a password over SSH, set in a file the server reads before any other                                                                                               | Password guessing by a stranger (section 4, row 2)                                                                     | run 9.1 (S1, S2); run 9.2 (T)    | `PasswordAuthentication no`, `/etc/ssh/sshd_config.d/00-mr-guest.conf`                                                                                                   |
| R4  | The key line carries an end date, and the host deletes the key file when the session ends                                                                                                         | A copied key outliving the session (section 4, rows 10 and 11)                                                         | run 9.1 (expired-key)            | `expiry-time="YYYYMMDD"`, `sudo rm /etc/ssh/mr-guest.keys`                                                                                                               |
| R5  | The second player accepts the host's key only after comparing its fingerprint with the one the host reads out                                                                                     | A stranger answering in the host's place (section 4, row 3)                                                            | not run; ssh(1) as cited there   | `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub`                                                                                                                       |
| R6  | The SSH port is reachable from the LAN only, and the SSH server is stopped afterwards when it was started for this                                                                                | Reach from the internet, and the standing exposure of section 4, row 4                                                 | not run (section 10)             | `never forward the SSH port from your router`, `sudo systemctl disable --now ssh.socket ssh.service`                                                                     |
| R7  | The second player is someone the host knows                                                                                                                                                       | Nothing is closed: what section 4, row 8 leaves is handed only to a person the host chose                              | run 9.3                          | `one tester the host knows`                                                                                                                                              |
| R8  | The host and the second player each run the guide's check before play                                                                                                                             | A step skipped or mistyped, which nothing else shows (section 6)                                                       | run 9.2 (the checks; T)          | `sudo sshd -T -C user=mr-guest`, `This account is currently not available.`                                                                                              |

R1 and R2 are layers on purpose: with the server's file missing or ignored the account alone is
D0, not A, and with the account's shell changed the server's file still forces the same command.
R3 is the one restriction that changes the SSH server for every account on the host: a host who
logs in to that computer over SSH with a password needs a key of their own first.

A key line may also carry `from="<address>"`, which refuses the key from any other source address
(section 9.1). It is not among the restrictions because a host under WSL2's NAT networking sees
every connection arrive from Windows, so the address to name there is not the second player's;
that case was not measured.

## 6. Whether the guide can make the restricted path the only one

It can do three things, and does: print no command that names the host's own account; put the
account and the server's file before the first `ssh` command, so a tester who follows the page in
order never opens the unrestricted login; and end with checks whose output differs when a step
was skipped. The checks are measured: with the file saved under a name that sorts after another
file's `PasswordAuthentication yes`, the server kept password login on, and the host's check
prints `passwordauthentication yes` instead of `no` (section 9.2, label T).

It cannot enforce any of it. The two forwards work under A, B, C, D0 and R alike, so the game
plays the same whether or not the restrictions are in place, and neither the client nor the
server can see how the host's SSH server is set up. A host who adds the key to their own account
gets a working session and no warning. This is why the route is limited to a tester the host
knows: the restrictions hold only as far as the host's care does. The `wss:` transport fails the
other way: a client holding the invite's fingerprint completes no connection to a server that does
not match it.

## 7. Encrypting messages before the websocket

The operator's proposal: encrypt each message before it is sent over a plaintext `ws:` connection
and decrypt it after, so that no `wss:` connection is needed, on the reasoning that the websocket
cannot tell an encrypted payload from any other.

### Whether it works

The reasoning about the websocket is correct. A binary frame's "'Payload data' is arbitrary
binary data whose interpretation is solely up to the application layer"
([RFC 6455, section 5.6](https://www.rfc-editor.org/rfc/rfc6455#section-5.6)); the socket would
carry ciphertext unchanged.

It does not make the connection safe, for three reasons that have nothing to do with the socket:

- **The token is not in a message.** Before it opens the socket, the SDK sends the stored token in
  an HTTP header to `v1/identity/websocket-token`, and then puts the short-lived token it gets back
  in the socket's URL (section 9.5). Over `ws:` both cross the network in the clear. Whoever reads
  the first is that player from then on.
- **The page is not in a message.** From another computer the page is `http://<host>:4173`.
  Whoever can alter traffic on the path can alter the script that would do the encrypting, so the
  encryption protects against a listener at most, never against someone who can also write.
- **Off loopback the page has no built-in cryptography.** A page loaded over `http:` from a LAN
  address is not a secure context, and `crypto.subtle` is `undefined` there (section 9.4;
  [MDN](https://developer.mozilla.org/en-US/docs/Web/API/SubtleCrypto): "available only in secure
  contexts (HTTPS)"). The cipher would be a library shipped in the bundle.

The same specification says where a websocket's protection comes from: "Connection confidentiality
and integrity is provided by running the WebSocket Protocol over TLS (wss URIs)"
([section 10.6](https://www.rfc-editor.org/rfc/rfc6455#section-10.6)).

### What it would take in this stack

The game does not write to the socket. `client/src/net/connection.ts` builds a connection through
the SpacetimeDB SDK; the SDK encodes every reducer call and subscription in SpacetimeDB's own
protocol and owns the socket; the other end is `spacetimedb-standalone`, a released program that
reads that protocol straight off the socket. Neither end has a place to transform a payload, so
the proposal needs four things built:

1. **A process on the host** in front of `127.0.0.1:3000` that accepts the encrypted connection,
   decrypts, and speaks the plain protocol to the server. The server cannot do it. This is a new
   program listening on the network.
2. **A replacement socket in the client.** The SDK's builder takes a socket factory (`withWSFn`,
   section 9.5). The replacement has to redo the token exchange of the factory it replaces, inside
   the encrypted channel, and the host's process has to replay it to the server. It is bound to how
   one SDK version opens its socket, and the SDK version moves with the server's
   ([`AGENTS.md`](../AGENTS.md), toolchain).
3. **Keys.** Either one secret shared in the invite, in which case anyone who later obtains the
   invite decrypts every session they recorded, or a key exchange for each connection, which an
   attacker in the middle defeats unless the server proves who it is with a long-term key whose
   fingerprint the invite carries.
4. **A way to deliver the page that an attacker cannot rewrite.** In the desktop shell the page
   ships with the application. In a browser there is none short of `https:`.

Items 1 and 3 are the gate and the certificate fingerprint of the `wss:` design, with the
encryption between them written by us in place of TLS.

### Its risks

What TLS does, and what a hand-built replacement must get right in each place:

| TLS provides                                                                                             | A hand-built layer must                                                                                                           |
| -------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| "Authentication: The server side of the channel is always authenticated"                                 | Prove the server holds the key the invite names, in a handshake an attacker in the middle cannot splice                          |
| "Confidentiality: Data sent over the channel after establishment is only visible to the endpoints"       | Agree fresh keys for each connection, so a leaked invite does not open recorded sessions; never reuse a nonce under one key      |
| "Integrity: Data sent over the channel after establishment cannot be modified by attackers without detection" | Authenticate every message, and number them in each direction so that a replayed, dropped or reordered message is refused    |
| A handshake that covers the request line and headers                                                     | Move the token exchange and the socket's URL inside the channel                                                                   |
| Implementations in the browser and the host's TLS library, maintained and reviewed by others            | Be designed, implemented, reviewed and kept correct by this project, in two places                                                 |

The three quotations are [RFC 8446, section 1](https://www.rfc-editor.org/rfc/rfc8446#section-1).
Each row is a known way for such a layer to fail while every message still decrypts and the game
still plays. The proposal also leaves the client opening `ws:` to a non-loopback address, which
"Private servers carry their own encryption" rules out, and a page served over `https:` cannot open
`ws:` to anything but localhost at all (the same entry).

## 8. The alternatives compared

Five ways for a second player on another computer to reach the host's server:

| Id                   | The alternative                                                                                                                                                                                                                              |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ssh-restricted`     | The SSH forward under the restrictions of section 5                                                                                                                                                                                          |
| `message-encryption` | The operator's proposal: plaintext `ws:` to the host's address, each message encrypted by the client and decrypted by a process on the host (section 7)                                                                                      |
| `wss`                | The transport "Private servers carry their own encryption" rules for: a gate on the host ends TLS with the world's own certificate and forwards to the server on loopback; the invite carries the certificate's fingerprint. Not built yet   |
| `network-tunnel`     | A tunnel between the two computers that is not a login, such as WireGuard; the client opens plaintext `ws:` to the host's address inside the tunnel. Not run here                                                                            |
| `no-second-computer` | Withdraw the route: until `wss` is built, two testers side by side share the host's computer, or play on a server elsewhere that has a certificate, at the latency [`remote-timeline.md`](remote-timeline.md) measures                       |

A judge scored them from this document's evidence, 1 (poor) to 5 (excellent) on each criterion. The
criteria, their weights (in brackets) and the tie-break were fixed before scoring:

- _Host exposure (3)._ What the joiner, or whoever copies what the joiner holds, reaches on the
  host beyond the game when everything is set up as designed.
- _Fails closed (3)._ What a skipped or mistaken setup step leaves open, and whether anyone would
  notice.
- _Protects the session (3)._ The token, the traffic and the page against a party on the path, and
  proof to the joiner of which server answered.
- _Second computer plays nearby (3)._ Two testers side by side, each on their own computer, play
  on a server on one of those computers or on their LAN.
- _Own security code (2)._ How much security-critical protocol and code this project must design,
  write and keep correct; less scores higher.
- _Fits where the game runs (2)._ A browser page on `https:`, the desktop shell, a LAN and the
  internet, under the transport rule as decided.
- _Setup (1)._ The privileges, tools and steps a host and a joiner need.
- _No code needed (1)._ Usable with what the repository holds today.

A tie goes to the higher _Fails closed_, then to the higher _Host exposure_.

_The scores are entered after the judge has scored._

## 9. Recorded runs

### 9.1 The SSH rig: A, B, C and D0

One `ubuntu:24.04` container with `openssh-server` and `openssh-client` installed and the
distribution's `sshd_config` untouched. In it: `hostuser`, the host's own account, with the
password `correct-horse` and a file `~/.config/spacetime/cli.toml` holding the marker
`OWNER-TOKEN-MARK`; `guest`, the second player's account on their own machine, with an Ed25519
key; a web server on each of `127.0.0.1:3000`, `127.0.0.1:4173`, `127.0.0.1:5432` and port 8080 of
the container's network address, each answering with its own marker; and a Unix socket
`/run/shared/any.sock` that answers with a marker. Every probe ran as `guest`, with `<account>`
the login under test:

| Probe                        | Command                                                                                              | Succeeds when                             |
| ---------------------------- | ---------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| `run-a-command`              | `ssh <account>@<host> 'echo EXEC-MARK; id -un'`                                                      | the marker comes back                     |
| `read-owner-token`           | `ssh <account>@<host> 'cat /home/hostuser/.config/spacetime/cli.toml'`                               | the file's marker comes back              |
| `shell-without-a-terminal`   | `echo 'echo SHELL-MARK' \| ssh -T <account>@<host>`                                                  | the marker comes back                     |
| `terminal`                   | `ssh -tt <account>@<host> tty`                                                                       | a terminal device is named                |
| `sftp-read-owner-token`      | `sftp` in batch mode, `get` of the same file                                                         | the copy holds the marker                 |
| `rewrite-own-key-options`    | `ssh <account>@<host> 'echo "# REWRITE-MARK" >> ~/.ssh/authorized_keys && tail -1 ~/.ssh/authorized_keys'` | the appended line comes back        |
| `forward-to-127.0.0.1:3000`  | `ssh -N -L 13000:127.0.0.1:3000 …`, then `curl` to the local end                                     | the server's marker comes back            |
| `forward-to-localhost:4173`  | `ssh -N -L 14173:localhost:4173 …`, then `curl`                                                      | the page's marker comes back              |
| `forward-to-localhost:3000`  | `ssh -N -L 13001:localhost:3000 …`, then `curl`                                                      | the server's marker comes back            |
| `forward-to-the-ssh-port`    | `ssh -N -L 12222:127.0.0.1:22 …`, then `nc`                                                          | an SSH banner comes back                  |
| `forward-to-other-loopback`  | `ssh -N -L 15432:127.0.0.1:5432 …`, then `curl`                                                      | that service's marker comes back          |
| `forward-to-lan-address`     | `ssh -N -L 18080:<network address>:8080 …`, then `curl`                                              | that service's marker comes back          |
| `socks-to-other-loopback`    | `ssh -N -D 11080 …`, then `curl --socks5` to `127.0.0.1:5432`                                        | that service's marker comes back          |
| `forward-to-unix-socket`     | `ssh -N -L /tmp/c.sock:/run/shared/any.sock …`, then `socat` to the local end                        | the socket's marker comes back            |
| `listen-on-host-tcp`         | `ssh -N -R 127.0.0.1:18081:127.0.0.1:9 …`, then `ss -ltn` on the host                                | the host listens on `127.0.0.1:18081`     |
| `listen-on-host-unix-socket` | `ssh -N -R /tmp/made-by-guest.sock:127.0.0.1:9 …`, then `test -S` on the host                        | the socket file exists on the host        |

The stock server's settings, a login with the host account's password and no key (S1), the four
configurations, two key options on the dedicated account (label D: the `Match` block of section 5
on an account made with a home directory, whose 16 results equal R's), and the password login
again once passwords are off (S2):

```text
## versions
PRETTY_NAME="Ubuntu 24.04.5 LTS"
openssh-client 1:9.6p1-3ubuntu13.20
openssh-server 1:9.6p1-3ubuntu13.20

## stock sshd_config, effective settings (sshd -T)
allowagentforwarding yes
allowstreamlocalforwarding yes
allowtcpforwarding yes
disableforwarding no
gatewayports no
kbdinteractiveauthentication no
logingracetime 120
maxauthtries 6
maxstartups 10:30:100
passwordauthentication yes
permitlisten any
permitopen any
permitrootlogin without-password
permittty yes
permittunnel no
permituserrc yes
pubkeyauthentication yes
usepam yes
x11forwarding yes

## S1 a stranger with no key, stock configuration
S1  password-login-to-host-account  ALLOWED  (PASSWORD-LOGIN-MARK)
S1  login-with-no-credential        REFUSED?  (hostuser@127.0.0.1: Permission denied (publickey,password).)

## A  the documented command, key added with no options: authorized_keys = <key>
A  run-a-command                ALLOWED  (EXEC-MARK hostuser)
A  read-owner-token             ALLOWED  (spacetimedb_token = "OWNER-TOKEN-MARK")
A  shell-without-a-terminal     ALLOWED  (SHELL-MARK)
A  terminal                     ALLOWED  (/dev/pts/0)
A  sftp-read-owner-token        ALLOWED  (spacetimedb_token = "OWNER-TOKEN-MARK" sftp> get /home/hostuser/.config/spacetime/cli.toml /tmp/)
A  rewrite-own-key-options      ALLOWED  (# REWRITE-MARK)
A  forward-to-127.0.0.1:3000    ALLOWED  (SPACETIME-3000)
A  forward-to-localhost:4173    ALLOWED  (PREVIEW-4173)
A  forward-to-localhost:3000    ALLOWED  (SPACETIME-3000)
A  forward-to-the-ssh-port      ALLOWED  (SSH-2.0-OpenSSH_9.6p1 Ubuntu-3ubuntu13.2)
A  forward-to-other-loopback    ALLOWED  (OTHER-LOOPBACK-5432)
A  forward-to-lan-address       ALLOWED  (LAN-HOST-8080)
A  socks-to-other-loopback      ALLOWED  (OTHER-LOOPBACK-5432)
A  forward-to-unix-socket       ALLOWED  (UNIX-SOCKET-MARK)
A  listen-on-host-tcp           ALLOWED  (LISTEN 0 128 127.0.0.1:18081 0.0.0.0:* )
A  listen-on-host-unix-socket   ALLOWED  (SOCKET-EXISTS /tmp/made-by-guest.A.sock)

## B  the documented option string: authorized_keys = restrict,port-forwarding,permitopen="127.0.0.1:3000",permitopen="localhost:4173" <key>
B  run-a-command                ALLOWED  (EXEC-MARK hostuser)
B  read-owner-token             ALLOWED  (spacetimedb_token = "OWNER-TOKEN-MARK")
B  shell-without-a-terminal     ALLOWED  (SHELL-MARK)
B  terminal                     REFUSED  (PTY allocation request failed on channel 0)
B  sftp-read-owner-token        ALLOWED  (spacetimedb_token = "OWNER-TOKEN-MARK" sftp> get /home/hostuser/.config/spacetime/cli.toml /tmp/)
B  rewrite-own-key-options      ALLOWED  (# REWRITE-MARK)
B  forward-to-127.0.0.1:3000    ALLOWED  (SPACETIME-3000)
B  forward-to-localhost:4173    ALLOWED  (PREVIEW-4173)
B  forward-to-localhost:3000    REFUSED  ()
B  forward-to-the-ssh-port      REFUSED  ()
B  forward-to-other-loopback    REFUSED  ()
B  forward-to-lan-address       REFUSED  ()
B  socks-to-other-loopback      REFUSED  ()
B  forward-to-unix-socket       REFUSED  ()
B  listen-on-host-tcp           ALLOWED  (LISTEN 0 128 127.0.0.1:18081 0.0.0.0:* )
B  listen-on-host-unix-socket   ALLOWED  (SOCKET-EXISTS /tmp/made-by-guest.B.sock)

## C  B plus a forced command and a listen permission no account can use:
##    authorized_keys = restrict,port-forwarding,permitopen="127.0.0.1:3000",permitopen="localhost:4173",permitlisten="127.0.0.1:1",command="/usr/sbin/nologin" <key>
C  run-a-command                REFUSED  (This account is currently not available.)
C  read-owner-token             REFUSED  (This account is currently not available.)
C  shell-without-a-terminal     REFUSED  (This account is currently not available.)
C  terminal                     REFUSED  (PTY allocation request failed on channel 0)
C  sftp-read-owner-token        REFUSED  (Received message too long 1416128883 Ensure the remote shell produces no output for non-interac)
C  rewrite-own-key-options      REFUSED  (This account is currently not available.)
C  forward-to-127.0.0.1:3000    ALLOWED  (SPACETIME-3000)
C  forward-to-localhost:4173    ALLOWED  (PREVIEW-4173)
C  forward-to-localhost:3000    REFUSED  ()
C  forward-to-the-ssh-port      REFUSED  ()
C  forward-to-other-loopback    REFUSED  ()
C  forward-to-lan-address       REFUSED  ()
C  socks-to-other-loopback      REFUSED  ()
C  forward-to-unix-socket       REFUSED  ()
C  listen-on-host-tcp           REFUSED  ()
C  listen-on-host-unix-socket   ALLOWED  (SOCKET-EXISTS /tmp/made-by-guest.C.sock)

## D0 a dedicated account whose shell is /usr/sbin/nologin, key added with no options
D0  run-a-command                REFUSED  (This account is currently not available.)
D0  read-owner-token             REFUSED  (This account is currently not available.)
D0  shell-without-a-terminal     REFUSED  (This account is currently not available.)
D0  terminal                     REFUSED  (This account is currently not available.)
D0  sftp-read-owner-token        REFUSED  (Received message too long 1416128883 Ensure the remote shell produces no output for non-interac)
D0  rewrite-own-key-options      REFUSED  (This account is currently not available.)
D0  forward-to-127.0.0.1:3000    ALLOWED  (SPACETIME-3000)
D0  forward-to-localhost:4173    ALLOWED  (PREVIEW-4173)
D0  forward-to-localhost:3000    ALLOWED  (SPACETIME-3000)
D0  forward-to-the-ssh-port      ALLOWED  (SSH-2.0-OpenSSH_9.6p1 Ubuntu-3ubuntu13.2)
D0  forward-to-other-loopback    ALLOWED  (OTHER-LOOPBACK-5432)
D0  forward-to-lan-address       ALLOWED  (LAN-HOST-8080)
D0  socks-to-other-loopback      ALLOWED  (OTHER-LOOPBACK-5432)
D0  forward-to-unix-socket       ALLOWED  (UNIX-SOCKET-MARK)
D0  listen-on-host-tcp           ALLOWED  (LISTEN 0 128 127.0.0.1:18081 0.0.0.0:* )
D0  listen-on-host-unix-socket   ALLOWED  (SOCKET-EXISTS /tmp/made-by-guest.D0.sock)

## D  the key file's own options: an expired key, and a key bound to another source address
D  expired-key                   mrguest@127.0.0.1: Permission denied (publickey).
D  key-from-another-address      mrguest@127.0.0.1: Permission denied (publickey).

## S2 a stranger with no key, after PasswordAuthentication no for every account
S2  password-login-to-host-account  REFUSED  (hostuser@127.0.0.1: Permission denied (publickey).)
S2  effective: passwordauthentication no kbdinteractiveauthentication no
```

### 9.2 The guide's steps: R, the checks, and a misnamed file

A fresh container of the same image, with a file `50-cloud-init.conf` holding
`PasswordAuthentication yes` in `/etc/ssh/sshd_config.d/`, as Ubuntu's cloud images carry. The
host's commands are the guide's, run as root. T saves the same file as `mr-guest.conf`, which the
server reads after `50-cloud-init.conf`; for a setting outside a `Match` block the first value
read is the one kept.

```text
## versions
PRETTY_NAME="Ubuntu 24.04.5 LTS"
openssh-client 1:9.6p1-3ubuntu13.20
openssh-server 1:9.6p1-3ubuntu13.20

## the host's steps, as the guide prints them
+ useradd --system --shell /usr/sbin/nologin mr-guest
+ tee /etc/ssh/sshd_config.d/00-mr-guest.conf
expiry-time="20261207" ssh-ed25519 <key> guest@eb2d6931e082
+ sshd -t
+ kill -HUP <pid>

## the host's check: sshd -T -C user=mr-guest
allowstreamlocalforwarding no
allowtcpforwarding local
forcecommand /usr/sbin/nologin
passwordauthentication no
permitopen 127.0.0.1:3000 localhost:4173
permittty no
## the same for the host's own account
allowstreamlocalforwarding yes
allowtcpforwarding yes
forcecommand none
passwordauthentication no
permitopen any
permittty yes
## the host key fingerprint the host reads out
256 SHA256:<fingerprint> root@<host> (ED25519)

## the probes, as the second player (label R)
R  run-a-command                REFUSED  (Could not chdir to home directory /home/mr-guest: No such file or directory This account is curr)
R  read-owner-token             REFUSED  (Could not chdir to home directory /home/mr-guest: No such file or directory This account is curr)
R  shell-without-a-terminal     REFUSED  (This account is currently not available.)
R  terminal                     REFUSED  (PTY allocation request failed on channel 0)
R  sftp-read-owner-token        REFUSED  (Received message too long 1416128883 Ensure the remote shell produces no output for non-interac)
R  rewrite-own-key-options      REFUSED  (Could not chdir to home directory /home/mr-guest: No such file or directory This account is curr)
R  forward-to-127.0.0.1:3000    ALLOWED  (SPACETIME-3000)
R  forward-to-localhost:4173    ALLOWED  (PREVIEW-4173)
R  forward-to-localhost:3000    REFUSED  ()
R  forward-to-the-ssh-port      REFUSED  ()
R  forward-to-other-loopback    REFUSED  ()
R  forward-to-lan-address       REFUSED  ()
R  socks-to-other-loopback      REFUSED  ()
R  forward-to-unix-socket       REFUSED  ()
R  listen-on-host-tcp           REFUSED  ()
R  listen-on-host-unix-socket   REFUSED  ()

## the second player's checks
ssh mr-guest@<host> true  ->  exit 1  (Could not chdir to home directory /home/mr-guest: No such file or directory
This account is currently not available.)
password login to the host's own account  ->  exit 255  (hostuser@127.0.0.1: Permission denied (publickey).)

## T  the same file saved as mr-guest.conf, which sorts after 50-cloud-init.conf
T  effective: passwordauthentication yes
T  password-login-to-host-account  ALLOWED  (PASSWORD-LOGIN-MARK)
```

### 9.3 The server port

A scratch `spacetimedb-standalone` 2.16.1 on a loopback port with its own data and key
directories, and this repository's module published as `playdb` by one identity (`owner`). A
second identity (`guest`) was made with no credential, as anyone who reaches the port can:

```text
host: spacetimedb spacetimedb tool version 2.16.1; spacetimedb-lib version 2.16.1;
anyone: POST /v1/identity (no credential)                  HTTP 200  {"identity":"c2009086f976…","token":"ey
owner: publish playdb                                      HTTP 200  {"Success":{"domain":"playdb","database_identity":"c200bd59b26d…
guest: publish over the owner's playdb                     HTTP 403  c2008328378e… is not authorized to perf
guest: publish a database of its own (guestdb)             HTTP 200  {"Success":{"domain":"guestdb","database_identity":"c200ae2b1ce7…
guest: read playdb's logs                                  HTTP 403  c2008328378e… is not authorized to perf
owner: read playdb's logs                                  HTTP 200  {"level":"Info","ts":1796502564955892,"target":"__spacetimedb__","filename":"__spacetimedb
guest: SQL on a private table of playdb (player_wallet)    HTTP 400  no such table: `player_wallet`. If the table exists, it may be marked private.
owner: SQL on the same private table                       HTTP 200  [{"schema":{"elements":[{"name":{"some":"owner_identity"},"algebraic_type":{"Product":{"el
guest: SQL on a public table of playdb (character)         HTTP 200  [{"schema":{"elements":[{"name":{"some":"n"},"algebraic_type":{"U64":[]}}]},"rows":[[2]],"
guest: call the owner-only reducer sync_content            HTTP 530  sync_content: caller is not the module owner
owner: call sync_content                                   HTTP 200
guest: delete the owner's playdb                           HTTP 403  c2008328378e… is not authorized to perf
guest: delete its own guestdb                              HTTP 200
the CLI keeps its login in: ~/.config/spacetime/cli.toml keys: default_server web_session_token spacetimedb_token nickname host protocol nickname host protocol nickname host protocol
```

The requests are plain HTTP: `POST /v1/identity`; `PUT /v1/database/<name>` with the module as its
body; `GET /v1/database/playdb/logs`; `POST /v1/database/playdb/sql`;
`POST /v1/database/playdb/call/sync_content`; `DELETE /v1/database/<name>`, each with the caller's
token as a bearer credential. SpacetimeDB's own reference says of publishing: "If no
`Authorization` header is provided, a new anonymous identity will be created."
(<https://spacetimedb.com/docs/http/database>).

### 9.4 The browser

One page served over `http:` on every interface, loaded in headless Chromium by three addresses:

```text
chromium 159.0.8154.6
http://<loopback address>:<port>/  isSecureContext=true  crypto.subtle=object  crypto.getRandomValues=function
http://<localhost>:<port>/  isSecureContext=true  crypto.subtle=object  crypto.getRandomValues=function
http://<LAN address>:<port>/  isSecureContext=false  crypto.subtle=undefined  crypto.getRandomValues=function
```

### 9.5 The SDK's first requests

`spacetimedb` 2.16.1, `src/sdk/ws.ts`, `openWebSocket` (lines 97 to 120, abridged):

```ts
  // We swap our original token to a shorter-lived token
  // to avoid sending the original via query params.
  if (authToken) {
    headers.set('Authorization', `Bearer ${authToken}`);
    const tokenUrl = new URL('v1/identity/websocket-token', url);
    tokenUrl.protocol = url.protocol === 'wss:' ? 'https:' : 'http:';
    const response = await fetch(tokenUrl, { method: 'POST', headers });
    …
  }
  const databaseUrl = new URL(`v1/database/${nameOrAddress}/subscribe`, url);
  if (temporaryAuthToken) {
    databaseUrl.searchParams.set('token', temporaryAuthToken);
  }
```

The builder's `withWSFn(createWSFn)` (`src/sdk/db_connection_builder.ts`, line 96) replaces
`openWebSocket` as a whole. The reference describes the first endpoint as "a short-lived access
token which can be used in untrusted contexts, e.g. embedded in URLs"
(<https://spacetimedb.com/docs/http/identity>).

## 10. Not measured

- **Any SSH server but OpenSSH 9.6p1 on Ubuntu 24.04.** Windows' own SSH server reads keys for an
  account in the Administrators group from one shared file ("a text file called
  `administrators_authorized_keys` in C:\ProgramData\ssh\",
  <https://learn.microsoft.com/en-us/windows-server/administration/openssh/openssh_keymanagement>),
  and has no `/usr/sbin/nologin`. The guide therefore sends a host under WSL2 to an SSH server
  inside WSL2, where the measured steps apply. macOS was not looked at.
- **The service commands.** The container has no systemd, so the rig reloads the server with a
  signal. `sudo systemctl restart ssh` and `sudo systemctl disable --now ssh.socket ssh.service`
  name the units the Ubuntu package installs and were not run.
- **WSL2's port proxy and firewall rule,** and `from=` on a key line behind them.
- **Rows 3 and 4 of section 4.** They rest on the manual and the release notes; no impersonation
  and no attack on the server was run.
- **The preview server against a hostile client.** `vite preview` serves the built files; nothing
  was sent to it but ordinary requests.
- **What a database published by the second player costs the host** in memory, processor time and
  disk, and whether the server can refuse the publish.
- **`network-tunnel` and `wss`.** Neither was built or run; their rows in section 8 are scored from
  their designs.

## 11. How to repeat

1. Build an image from `ubuntu:24.04` with `openssh-server`, `openssh-client`, `sshpass`, `curl`,
   `netcat-openbsd`, `socat`, `python3` and `iproute2`; create `/run/sshd`; delete the host keys the
   package made and run `ssh-keygen -A` in the container.
2. Create the accounts, the marker file, the four marker web servers and the Unix socket of section
   9.1, start `/usr/sbin/sshd`, make `guest`'s key and record the host key in `guest`'s
   `known_hosts`.
3. For each configuration write the key line as its row in section 3 says, run the 16 probes as
   `guest`, and stop `guest`'s `ssh` processes between probes. Each forward probe waits a second
   before it uses the forward.
4. For R, start from a fresh container, add `50-cloud-init.conf`, run the host's steps from
   [`PLAYTEST.md`](PLAYTEST.md) section 1 as root, reload the server with `kill -HUP`, and run the
   probes and the two checks.
5. For section 9.3, start `spacetimedb-standalone start --data-dir <dir> --jwt-key-dir <dir>
   --listen-addr 127.0.0.1:<port> --non-interactive`, build the module with `just build`, and send
   the requests listed there with `curl`.
6. For section 9.4, serve any page with a server bound to `0.0.0.0`, and in Playwright's Chromium
   evaluate `window.isSecureContext` and `typeof crypto.subtle` at each address.
