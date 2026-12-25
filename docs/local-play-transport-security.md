# Local play transport: the SSH forward for a second player

Whether an SSH tunnel is a safe way for a second tester on another computer to reach a server the
host keeps on loopback: what the tunnel grants with and without restrictions, and whether
encrypting messages before they enter the websocket could stand in for it. The route is the one
section 2 describes, measured on 2026-12-05 at commit `270d9722` with OpenSSH 9.6p1 as Ubuntu 24.04
packages it (`openssh-server 1:9.6p1-3ubuntu13.20`), SpacetimeDB 2.16.1 and Chromium 159. The
operator's question is <https://github.com/mdrewt/monster-realm/issues/951>. The decision drawn
from this document is in [`DECISIONS.md`](DECISIONS.md), "A second computer gets no SSH forward to
a loopback server; the game does not encrypt its own messages". The operator's ruling on it is
<https://github.com/mdrewt/monster-realm/issues/958>: the route stays out until the `wss:`
transport is built.

## 1. Verdict

`ssh-forward: safe-with-restrictions`

- **The `ssh` command alone is not safe.** It needs only an SSH server the second player can log
  in to, and an SSH login is an account on the host's computer. With the key in the host's own
  account and no options (A in section 3), the second player's key did everything that account
  can do: 14 of 14 probes beyond the two forwards. With the key line prefixed
  `restrict,port-forwarding,permitopen=…` (B) it still ran commands, copied files and rewrote its
  own key line: 7 of 14.
- **In its restricted form the key opens the two forwards and nothing else:** 0 of 14, under the
  dedicated account and the rules file of section 5 (R1 to R3). R4 to R8 cover what the probes do
  not: the session's end, the host key, the network, the tester, and the checks. The form needs
  `sudo` on the host and is measured on Ubuntu 24.04 only.
- **What the restricted form leaves is why it could only be for one tester the host knows, on the
  host's own network.** Through port 3000 the second player reaches the server's whole HTTP API
  (section 4, row 8). A tunnel stays open after its key is deleted, until the host ends it (row
  9). Every step is the host's to get right, and four of six mistakes leave something open while
  the game plays the same (section 6).
- **The guides do not offer the route.** Five alternatives were scored on a rubric fixed
  beforehand (section 8), and offering a second computer no route until the `wss:` transport
  exists came out above the restricted forward. [`PLAYTEST.md`](PLAYTEST.md) and
  [`local-play.md`](local-play.md) say so, and the operator ruled the same: the route stays out
  until `wss:` is built. The Electron app serves `wss:` for a world opened to friends; a server
  started by hand serves none. The restricted forward's steps are in section 5, as run.
- **Encrypting messages before the websocket is not recommended** (section 7). The websocket would
  carry them, but the token and the page travel outside any message, and what is left to build is
  TLS by hand. Section 8 scores the `wss:` transport above it.

To the operator's question, whether "allowing random clients to connect to a server through SSH is
safe": for random clients, no. For one known tester on the same network, through the account of
section 5, the key reaches nothing on the host but the two forwards; what the forwards themselves
leave is listed above.

## 2. The route and the threat model

The host keeps the server on `127.0.0.1:3000` and the page on `localhost:4173`; neither answers
at the machine's LAN address (section 9.5). The second player runs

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

| Party                         | What it has                                                                      |
| ----------------------------- | -------------------------------------------------------------------------------- |
| A stranger on the LAN         | Packets to and from the host's LAN address, and to the second player's. No key   |
| A dishonest second player     | The private key the host accepted, and their own computer                        |
| The holder of a stolen invite | A copy of the second player's private key file: in this route that is the invite |

What is at stake on the host: the host's own account (its files and whatever it may run); the
SpacetimeDB CLI config in
`${XDG_STATE_HOME:-~/.local/state}/monster-realm/<host>_<port>/spacetime/cli.toml` (a 0600
file in a 0700 directory, `scripts/local-host-login.mjs`), the host-issued identity that owns the
playtest database, and any `cli.toml.refused-<stamp>` copies beside it (0600, each an earlier
identity the helper kept when the host refused it);
every other service that listens only on loopback or on a Unix socket; the other machines on the
LAN; and the playtest world.

## 3. What the key's holder can do

A container played the host: a stock Ubuntu 24.04 SSH server, the host's own account with a
stand-in for its SpacetimeDB login, and stand-ins for the two game ports, for another loopback
service, for a machine on the LAN and for a Unix socket. A second account in it played the second
player. The same 16 probes ran against five ways of accepting the key, R in a fresh container of
the same image:

| Label | The login the key opens                                                                                                        |
| ----- | ------------------------------------------------------------------------------------------------------------------------------ |
| A     | The host's own account; the key line has no options. This is all the command needs in order to work                            |
| B     | The host's own account; the key line starts `restrict,port-forwarding,permitopen="127.0.0.1:3000",permitopen="localhost:4173"` |
| C     | B, with `permitlisten="127.0.0.1:1"` and `command="/usr/sbin/nologin"` added                                                   |
| D0    | A dedicated account whose shell is `/usr/sbin/nologin`; the key line has no options                                            |
| R     | The steps of section 5: that account under the SSH server's `Match` block                                                      |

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
  the client asks for. `permitlisten` takes a port and has no value that means none, so C permits
  one, `127.0.0.1:1`, and the probe's listener on another port was refused; whether that one port
  can be bound was not measured. No key option names a listening Unix socket, and the key still
  created one. C also sits in the host's own account, where any gap is a gap into that account.
- **D0 shows what a no-shell account removes and what it leaves.** Commands, the shell, `sftp` and
  the key file are gone, because each runs through the login shell. Every forward stays, to any
  loopback port, to the LAN and to Unix sockets: "disabling TCP forwarding does not improve
  security unless users are also denied shell access"
  ([sshd_config(5)](https://man.openbsd.org/sshd_config.5#AllowTcpForwarding)) reads the other
  way round too.
- **R is both layers,** the account and the server's settings for it, and leaves the two
  forwards.

`permitopen` and `PermitOpen` compare the destination's host name as the client spells it: "No
pattern matching or name lookup is performed on the specified hostnames, they must be literal host
names and/or addresses." So the second player's command must say `127.0.0.1:3000` and
`localhost:4173` (`forward-to-localhost:3000` is refused under B, C and R). The page is
`localhost` because the preview server listens on Vite's default host, `localhost`
(<https://vite.dev/config/server-options>). On the computer of section 9.5 that was `127.0.0.1`; a
computer whose `localhost` is `::1` alone was not measured.

## 4. What each party can do

Each row names its source: a run of section 9, a manual page or specification, or a file of this
repository.

| #   | Party                         | Configuration                                                                    | What it can do                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | Source                                                                                                                                                         |
| --- | ----------------------------- | -------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | A stranger on the LAN         | Any                                                                              | Reach the host's SSH port and nothing of the game: the server listens on `127.0.0.1:3000` and the page on Vite's default host, `localhost`, and neither answered at the machine's LAN address. It can hold connections open without logging in, and the stock server (`maxstartups 10:30:100`) then turns others away: "sshd(8) will refuse connection attempts with a probability of rate/100 (30%) if there are currently start (10) unauthenticated connections". That can keep the second player out; it was not run                                                                                                                                                                                                                                                                                                                                                                                                      | run 9.5; run 9.3; run 9.1 (the stock settings); [sshd_config(5)](https://man.openbsd.org/sshd_config.5#MaxStartups); <https://vite.dev/config/preview-options> |
| 2   | A stranger on the LAN         | A stock SSH server: A, B, C and D0, and R with the rules file absent or misnamed | Try passwords against every account on the host that has one; a right guess is a full login to that account. The stock settings are `passwordauthentication yes` and six attempts a connection, and 9.6 has no penalty for a source that keeps failing (`PerSourcePenalties` arrives in 9.8)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | run 9.1 (S1); run 9.3 (F1, F2); [sshd_config(5)](https://man.openbsd.org/sshd_config.5#PasswordAuthentication); <https://www.openssh.com/txt/release-9.8>      |
| 3   | A stranger on the LAN         | Any, when the host key is accepted unchecked                                     | Answer in the host's place on the second player's first connection. Both forwards then end at the stranger's machine: the page that loads and the server it joins are the stranger's. The stranger cannot pass the second player's key login on to the real host, because the signature covers the session it was made in                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | [ssh(1), VERIFYING HOST KEYS](https://man.openbsd.org/ssh.1#VERIFYING_HOST_KEYS); [RFC 4252, section 7](https://www.rfc-editor.org/rfc/rfc4252#section-7)      |
| 4   | A stranger on the LAN         | Any                                                                              | Attack the SSH server itself, a network service that runs as root: "A critical vulnerability in sshd(8) was present in Portable OpenSSH versions between 8.5p1 and 9.7p1 (inclusive) that may allow arbitrary code execution with root privileges." A host that ran no SSH server takes on this exposure with the route, and the duty to keep the package updated. Whether the package measured here carries the fix was not checked                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | <https://www.openssh.com/txt/release-9.8>                                                                                                                      |
| 5   | A stranger on the LAN         | R                                                                                | Rows 1, 3 and 4. A password is refused for every account on the host. Row 3 is closed only when the second player compares the fingerprint the host read out, which was not run                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | run 9.1 (S2); [ssh(1), VERIFYING HOST KEYS](https://man.openbsd.org/ssh.1#VERIFYING_HOST_KEYS)                                                                 |
| 6   | A dishonest second player     | A                                                                                | Everything the host's account can do: run commands, read and write its files, reach every loopback service, the LAN and Unix sockets, and listen on the host. It reads the SpacetimeDB login, and as the database's owner publishes over the playtest database, deletes it, and reads its private tables and its logs                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | run 9.1 (A); run 9.5                                                                                                                                           |
| 7   | A dishonest second player     | B                                                                                | Run commands and copy files as the host's account, read the SpacetimeDB login, rewrite its own key line (which makes it row 6), and listen on the host's loopback and on a Unix socket                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | run 9.1 (B)                                                                                                                                                    |
| 8   | A dishonest second player     | R                                                                                | Open the two forwards, and nothing else on the host. Port 3000 is the server's whole HTTP API, not the game alone. With no credential it creates identities; reads the server's metrics, which name every table of every database, private ones included, with their row counts; reads the playtest database's schema and its owner's identity; and publishes databases of its own: ten more answered 200 and took the data directory from 22 MB to 112 MB, and no limit was found. A module it publishes runs inside the host's server: a procedure in it may make HTTP requests to public addresses, and a token it presents makes the host fetch from an issuer address of its choosing. It reads public tables and calls reducers as any player does. It cannot publish over or delete the playtest database, read its logs or the rows of its private tables, or call an owner-only reducer. Port 4173 is the built page | run 9.2; run 9.5; [`local-play.md`](local-play.md) section 5; [`refactors/account-checks.md`](refactors/account-checks.md) section 2 (P2)                      |
| 9   | A dishonest second player     | R                                                                                | Keep a tunnel open after the session. Deleting the key file, the key's end date passing and stopping the SSH server each refuse new logins only: the tunnel that was open still carried both ports afterwards, until the host ended the account's processes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | run 9.3; run 9.4                                                                                                                                               |
| 10  | A dishonest second player     | Any                                                                              | Share its end of the tunnel. Other machines connect through it with `ssh -g` ("Allows remote hosts to connect to local forwarded ports"), and with no option at all every program and every user on the second player's computer can connect to the tunnel's two local ports. The host sees one connection either way. Not run                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | [ssh(1)](https://man.openbsd.org/ssh.1)                                                                                                                        |
| 11  | The holder of a stolen invite | A or B                                                                           | Everything in row 6 or row 7, from any machine that reaches the SSH port, until the host deletes the key line. A key line has no end date unless one is written into it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | run 9.1 (A, B); [sshd(8)](https://man.openbsd.org/sshd.8#AUTHORIZED_KEYS_FILE_FORMAT)                                                                          |
| 12  | The holder of a stolen invite | R                                                                                | Rows 8 to 10, by a new login from any machine that reaches the SSH port, until the date in the key line's `expiry-time` or until the host deletes the key file. After either the key is refused; a tunnel opened before stays as in row 9                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | run 9.1 (expired-key); run 9.3                                                                                                                                 |

## 5. The restrictions

Each restriction says what it closes, where that is measured, and the text by which the steps
below carry it.

| Id  | Restriction                                                                                                                                                                                 | What it closes                                                                                                         | Measured in                               | The steps carry it as                                                                                                                                                                  |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| R1  | The key opens a dedicated system account whose shell is `/usr/sbin/nologin`, and is in no other account's key file                                                                          | Commands, the shell, `sftp` and rewriting the key line (6 probes). A gap in R2 then opens an account that owns nothing | run 9.1 (D0); run 9.3 (F6)                | `sudo useradd --system --shell /usr/sbin/nologin mr-guest`, `Never add a tester's key to your own`                                                                                     |
| R2  | The SSH server's `Match User` block for that account: local forwarding only, and only to the two destinations; no Unix-socket forwarding; a forced command; a key file that belongs to root | Every other forward, the SOCKS proxy and both kinds of listener (8 probes). The account cannot add a key               | run 9.2; run 9.3                          | `AllowTcpForwarding local`, `PermitOpen 127.0.0.1:3000 localhost:4173`, `AllowStreamLocalForwarding no`, `ForceCommand /usr/sbin/nologin`, `AuthorizedKeysFile /etc/ssh/mr-guest.keys` |
| R3  | No account on the host accepts a password over SSH, set in a file whose name sorts ahead of the others in `/etc/ssh/sshd_config.d/`                                                         | Password guessing by a stranger (section 4, row 2)                                                                     | run 9.1 (S1, S2); run 9.3 (F2)            | `PasswordAuthentication no`, `/etc/ssh/sshd_config.d/00-mr-guest.conf`                                                                                                                 |
| R4  | The key line carries an end date, and when the session ends the host deletes the key file and ends the account's processes                                                                  | A copied key outliving the session, and a tunnel left open after it (section 4, rows 9, 11 and 12)                     | run 9.1 (expired-key); run 9.3; run 9.4   | `expiry-time="YYYYMMDD"`, `sudo rm /etc/ssh/mr-guest.keys`, `sudo pkill -u mr-guest`                                                                                                   |
| R5  | The second player accepts the host's key only after comparing its fingerprint with the one the host reads out                                                                               | A stranger answering in the host's place (section 4, row 3)                                                            | not run; ssh(1) as cited there            | `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub`                                                                                                                                     |
| R6  | The SSH port is reachable from the LAN only, and the SSH server is stopped afterwards when it was started for this                                                                          | Reach from the internet, and the standing exposure of section 4, row 4                                                 | run 9.4 (the stop); the router is not run | `never forward the SSH port from your router`, `sudo systemctl disable --now ssh.socket ssh.service`                                                                                   |
| R7  | The second player is someone the host knows                                                                                                                                                 | Nothing is closed: what section 4, rows 8 to 10 leave is handed only to a person the host chose                        | run 9.5                                   | `one tester the host knows`                                                                                                                                                            |
| R8  | The host and the second player each run the steps' checks before play                                                                                                                       | A step skipped or mistyped, which nothing else shows (section 6)                                                       | run 9.3 (the checks; F1 to F6)            | `sudo sshd -T -C user=mr-guest`, `the second must print nothing`, `This account is currently not available.`, `administratively prohibited`                                            |

R1 and R2 are layers on purpose. With the rules file absent the server does not look in the key
file at all, and the login is refused (F1 in section 6). With the block's `PermitOpen` line left
out the account still runs nothing (F3). With the account given a login shell the block still
forces the same command (F4). R3 is the one restriction that changes the SSH server for every
account on the host: a host who logs in to that computer over SSH with a password needs a key of
their own first.

A key line may also carry `from="<address>"`, which refuses the key from any other source address
(section 9.1). It is not among the restrictions because a connection that Windows forwards into
WSL2 under its NAT networking (<https://learn.microsoft.com/en-us/windows/wsl/networking>) may
not arrive from the second player's address; that case was not measured.

### The steps

The restricted form in full, with the commands as sections 9.3 and 9.4 ran them (step 1 was run
with an empty passphrase and no prompt). The guides do not print it (section 1). It is for a
Linux host with OpenSSH and systemd, measured on Ubuntu 24.04, and needs `sudo`.

The tunnel is for one tester the host knows, on the host's own network. Follow the steps in
order: a tunnel into the host's own account works just as well, and hands that tester the account.
Never add a tester's key to your own `~/.ssh/authorized_keys`. `sudo apt install openssh-server`
installs the server.

**Step 1, the other tester.** Make a key for this session and send the host the one line in
`~/.ssh/mr-playtest.pub`:

```sh
ssh-keygen -t ed25519 -f ~/.ssh/mr-playtest
```

**Step 2, the host.** Make an account that cannot log in, and give the SSH server one file of
rules for it. The file's first two lines turn password logins off for every account on this
computer's SSH server: if you log in to this computer over SSH with a password yourself, set up a
key for your own account first. Its name starts with `00-` because the server keeps the first
value it reads for those two lines.

```sh
sudo useradd --system --shell /usr/sbin/nologin mr-guest
sudo tee /etc/ssh/sshd_config.d/00-mr-guest.conf >/dev/null <<'EOF'
PasswordAuthentication no
KbdInteractiveAuthentication no

Match User mr-guest
    AuthenticationMethods publickey
    AuthorizedKeysFile /etc/ssh/mr-guest.keys
    AllowTcpForwarding local
    PermitOpen 127.0.0.1:3000 localhost:4173
    AllowStreamLocalForwarding no
    AllowAgentForwarding no
    X11Forwarding no
    PermitTunnel no
    PermitTTY no
    PermitUserRC no
    ForceCommand /usr/sbin/nologin
EOF
```

**Step 3, the host.** Add the tester's key with an end date, the day after the session, and have
the SSH server read both files:

```sh
echo 'expiry-time="YYYYMMDD" <the line from mr-playtest.pub>' | sudo tee /etc/ssh/mr-guest.keys
sudo systemctl reload-or-restart ssh
```

If the second command reports that the job failed, the rules file has a mistake, and a server that
was running keeps the settings it had: correct the file and run the command again.

**Step 4, the host.** Check what the server applies to that account and that the key is in no
other account's file, then read the server key's fingerprint out to the other tester:

```sh
sudo sshd -T -C user=mr-guest | grep -E '^(allowagentforwarding|allowstreamlocalforwarding|allowtcpforwarding|authenticationmethods|authorizedkeysfile|forcecommand|kbdinteractiveauthentication|passwordauthentication|permitopen|permittty|permittunnel|permituserrc|x11forwarding) ' | sort
sudo sh -c 'grep -rlF "$(cut -d" " -f3 /etc/ssh/mr-guest.keys)" /root/.ssh /home/*/.ssh 2>/dev/null'
ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub
```

The first command must print exactly these thirteen lines, and the second must print nothing. If
a line differs, the rules file was not read or another file overrides it. If the second command
names a file, the key also opens the account that file belongs to: delete the key's line from it.
Do not go on until both are right.

```text
allowagentforwarding no
allowstreamlocalforwarding no
allowtcpforwarding local
authenticationmethods publickey
authorizedkeysfile /etc/ssh/mr-guest.keys
forcecommand /usr/sbin/nologin
kbdinteractiveauthentication no
passwordauthentication no
permitopen 127.0.0.1:3000 localhost:4173
permittty no
permittunnel no
permituserrc no
x11forwarding no
```

**Step 5, the other tester.** Open the tunnel and leave it running. Ports 3000 and 4173 must be
free on your computer: the command stops with an error when one is taken. On the first connection
`ssh` shows the host key's fingerprint and asks whether to continue: answer yes only if it is the
one the host read out.

```sh
ssh -N -i ~/.ssh/mr-playtest -o IdentitiesOnly=yes -o ExitOnForwardFailure=yes -L 3000:127.0.0.1:3000 -L 4173:localhost:4173 mr-guest@<host-address>
```

**Step 6, the other tester.** Check, in a second terminal, that the account runs nothing and
reaches no other port:

```sh
ssh -i ~/.ssh/mr-playtest -o IdentitiesOnly=yes mr-guest@<host-address> true
ssh -i ~/.ssh/mr-playtest -o IdentitiesOnly=yes -W 127.0.0.1:22 mr-guest@<host-address> </dev/null
```

The first reply must end with `This account is currently not available.` (a line about a home
directory comes before it). The second must say `administratively prohibited`. If the first
command returns with no message, or the second prints a line that starts `SSH-2.0-`, stop and tell
the host: the account runs commands, or reaches more than the two ports.

**Step 7, the other tester.** Open `http://localhost:4173`. The page connects to
`ws://127.0.0.1:3000`, which on that computer is the tunnel. The two destinations in step 5 must
be spelled as they are there: the server compares the host names as text, and refuses
`localhost:3000`. If port 4173 is taken on the host's computer the preview does not start (`Port
4173 is already in use`; `strictPort` in `client/vite.config.ts`): the host frees the port and
runs `just playtest-up` again.

**Step 8, the host, when the session ends.** Delete the key file and end the account's
connections. Deleting the file, like the end date, only refuses new logins: a tunnel that is open
stays open until its process is ended.

```sh
sudo rm /etc/ssh/mr-guest.keys
sudo pkill -u mr-guest
```

If the SSH server was installed or started only for this, stop it as well:

```sh
sudo systemctl disable --now ssh.socket ssh.service
```

The account and the rules file may stay for a later session. While the rules file stays, no
account on the computer accepts a password over SSH. Deleting it and the account
(`sudo rm /etc/ssh/sshd_config.d/00-mr-guest.conf`, `sudo userdel mr-guest`) and starting the
server again returns password logins to what the other files say.

Keep the SSH server on your own network: never forward the SSH port from your router.

## 6. Whether a guide can make the restricted path the only one

A guide that prints the steps can do three things, and the steps are written to: name the host's
own account in no command; put the account and the rules file before the first `ssh` command, so
a tester who follows them in order never opens an unrestricted login; and end with checks whose
output differs when a step went wrong. Six mistakes were made on purpose, each from the working
setup (section 9.3):

| Label | The mistake                                                                                       | What it leaves open                                                                                                                                                     | The check that shows it                                                                                                                         |
| ----- | ------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| F1    | The rules file is absent                                                                          | Nothing for the key: the server does not look in `/etc/ssh/mr-guest.keys`, and the login is refused. Password logins stay as the host had them                          | The host's first command: `passwordauthentication yes`, `allowtcpforwarding yes` and another `authorizedkeysfile`                               |
| F2    | The rules file is saved under a name that sorts after another file's `PasswordAuthentication yes` | Password logins for every account on the host: outside a `Match` block the first value read is the one kept                                                             | The host's first command: `passwordauthentication yes`                                                                                          |
| F3    | The `PermitOpen` line is left out                                                                 | Forwards beyond the two: the second player's second command reached the host's SSH port                                                                                 | The host's first command: `permitopen any`. The second player's second command: a line starting `SSH-2.0-`                                      |
| F4    | The account is made with a login shell                                                            | Nothing found: the forced command answers in the shell's place, and both of the second player's checks read as they should. The 16 probes were not run under it         | None is needed                                                                                                                                  |
| F5    | There is no `Match` block, and the key is in the account's own `authorized_keys`                  | Forwards beyond the two: the second player's second command reached the host's SSH port. This is D0 of section 3, where every forward and both kinds of listener worked | The host's first command: `allowtcpforwarding yes`, `forcecommand none`, `permitopen any`. The second player's second command; the first passes |
| F6    | The key is also in the host's own `authorized_keys`                                               | A, under the host's own account name: a command ran as that account                                                                                                     | The host's second command names the file. Both of the second player's checks pass                                                               |

It cannot enforce any of it. The two forwards work under A, B, C, D0 and R alike, so the game plays
the same whether or not the restrictions are in place, and neither the client nor the server can
see how the host's SSH server is set up. F2 and F6 are the mistakes nothing on the second player's
computer shows. With F6, a host who also adds the key to their own account gets a working session,
two passing checks on the other computer, and no warning unless they run their own second command.
The restrictions hold only as far as the host's care does. The `wss:` transport fails the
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
  in the socket's URL (section 9.7). Over `ws:` both cross the network in the clear. Whoever reads
  the first is that player from then on.
- **The page is not in a message.** From another computer the page is `http://<host>:4173`.
  Whoever can alter traffic on the path can alter the script that would do the encrypting, so the
  encryption protects against a listener at most, never against someone who can also write.
- **Off loopback the page has no `crypto.subtle`.** A page loaded over `http:` from a LAN
  address is not a secure context, and `crypto.subtle` is `undefined` there (section 9.6;
  [MDN](https://developer.mozilla.org/en-US/docs/Web/API/SubtleCrypto): "available only in secure
  contexts (HTTPS)"). The cipher would be a library shipped in the bundle.

The same specification says where a websocket's protection comes from: "Connection confidentiality
and integrity is provided by running the WebSocket Protocol over TLS (wss URIs)"
([section 10.6](https://www.rfc-editor.org/rfc/rfc6455#section-10.6)).

### What it would take in this stack

The game does not write to the socket. `client/src/net/connection.ts` builds a connection through
the SpacetimeDB SDK; the SDK encodes every reducer call and subscription in SpacetimeDB's own
protocol and owns the socket; the other end is `spacetimedb-standalone`, a released program that
reads that protocol straight off the socket. Neither end has a place to transform a payload short
of replacing the SDK's socket, so the proposal needs four things built:

1. **A process on the host** in front of `127.0.0.1:3000` that accepts the encrypted connection,
   decrypts, and speaks the plain protocol to the server. The server cannot do it. This is a new
   program listening on the network.
2. **A replacement socket in the client.** The SDK's builder takes a socket factory (`withWSFn`,
   section 9.7). The replacement has to redo what the factory it replaces does: the token
   exchange, moved inside the encrypted channel and replayed to the server by the host's process,
   and the decompression of each message that arrives. It is bound to how one SDK version opens
   its socket, and the SDK version moves with the server's ([`AGENTS.md`](../AGENTS.md),
   toolchain).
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

| TLS provides                                                                                                  | A hand-built layer must                                                                                                     |
| ------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| "Authentication: The server side of the channel is always authenticated"                                      | Prove the server holds the key the invite names, in a handshake an attacker in the middle cannot splice                     |
| "Confidentiality: Data sent over the channel after establishment is only visible to the endpoints"            | Agree fresh keys for each connection, so a leaked invite does not open recorded sessions; never reuse a nonce under one key |
| "Integrity: Data sent over the channel after establishment cannot be modified by attackers without detection" | Authenticate every message, and number them in each direction so that a replayed, dropped or reordered message is refused   |
| A handshake that covers the request line and headers                                                          | Move the token exchange and the socket's URL inside the channel                                                             |
| Implementations in the browser and the host's TLS library, maintained and reviewed by others                  | Be designed, implemented, reviewed and kept correct by this project, in two places                                          |

The three quotations are [RFC 8446, section 1](https://www.rfc-editor.org/rfc/rfc8446#section-1).
Each row is a known way for such a layer to fail while every message still decrypts and the game
still plays. The proposal also leaves the client opening `ws:` to a non-loopback address, which
"Private servers carry their own encryption" rules out, and a page served over `https:` cannot open
`ws:` to anything but localhost at all (the same entry).

## 8. The alternatives compared

Five ways for a second player on another computer to reach the host's server:

| Id                   | The alternative                                                                                                                                                                                                                            |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `ssh-restricted`     | The SSH forward under the restrictions of section 5                                                                                                                                                                                        |
| `message-encryption` | The operator's proposal: plaintext `ws:` to the host's address, each message encrypted by the client and decrypted by a process on the host (section 7)                                                                                    |
| `wss`                | The transport "Private servers carry their own encryption" rules for: a gate on the host ends TLS with the world's own certificate and forwards to the server on loopback; the invite carries the certificate's fingerprint. Built (app)   |
| `network-tunnel`     | A tunnel between the two computers that is not a login, such as WireGuard; the client opens plaintext `ws:` to the host's address inside the tunnel. Not run here                                                                          |
| `no-second-computer` | No route for a second computer until `wss` is built: two testers side by side share the host's computer, or play on a server elsewhere that has a certificate, at the latency [`remote-timeline.md`](remote-timeline.md) measures          |

A judge that took no part in writing this document scored them from its evidence, 1 (poor) to 5
(excellent) on each criterion. Neither `wss` nor `network-tunnel` was run for the scoring, so their
scores are of a design: for `wss`, the transport rule in [`DECISIONS.md`](DECISIONS.md) and the host
gate and certificate rules of the harness's local-play spec. The criteria, their weights (in
brackets) and the tie-break were fixed before scoring:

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

| Alternative          | Host exposure | Fails closed | Protects the session | Second computer plays nearby | Own security code | Fits where the game runs | Setup | No code needed | Total |
| -------------------- | ------------- | ------------ | -------------------- | ---------------------------- | ----------------- | ------------------------ | ----- | -------------- | ----- |
| Weight               | 3             | 3            | 3                    | 3                            | 2                 | 2                        | 1     | 1              | of 90 |
| `ssh-restricted`     | 3             | 2            | 4                    | 4                            | 4                 | 2                        | 2     | 5              | 58    |
| `message-encryption` | 3             | 1            | 1                    | 3                            | 1                 | 1                        | 3     | 1              | 32    |
| `wss`                | 4             | 4            | 4                    | 4                            | 3                 | 5                        | 4     | 1              | 69    |
| `network-tunnel`     | 2             | 2            | 3                    | 3                            | 4                 | 1                        | 2     | 3              | 45    |
| `no-second-computer` | 5             | 5            | 5                    | 1                            | 5                 | 2                        | 4     | 5              | 71    |

`recommended: no-second-computer`

`until-built: no-second-computer`

`of message-encryption and wss: wss`

The three lines are read off the totals by rules fixed before scoring. `recommended` is the
highest total. `until-built` is the higher total of the two alternatives that exist today,
`ssh-restricted` and `no-second-computer`. The third is the comparison the operator asked for.

What decided the scores, in the judge's reasons:

- **`no-second-computer` (71).** Nothing on the host is reachable by another party and there is
  no setup step to get wrong, which outweighs its 1 on nearby play: three of the four heaviest
  criteria measure exposure. Its 2 for fit is the shared computer alone: no document here sets up
  a server elsewhere under a certificate.
- **`wss` (69).** The highest total among the ways for a second computer to play nearby, two
  points behind. Its design closes what the forward leaves open: the gate passes a joiner the
  game's websocket route and a liveness route and refuses the rest of the server's HTTP API
  (section 4, row 8), it accepts only TLS beyond loopback, and the desktop shell completes no
  connection to a certificate that does not match the invite's fingerprint. It holds a 4, not a
  5, on host exposure because the gate, scored as a design, faces the network, and on failing closed
  because a joiner in a plain browser who accepts a wrong self-signed certificate once stays on
  it unnoticed. A 5 on either would total 72 and lead: the two points are the judge's reading
  of a design, not a measurement.
- **`ssh-restricted` (58).** Held back by the mistakes that leave something open while the game
  plays the same (F2, F3, F5 and F6 of section 6), by row 8, and by a fit limited to a Linux host
  on a LAN.
- **`network-tunnel` (45).** The client would open plaintext `ws:` to an address that is not
  loopback, which the transport rule forbids, and nothing about it was run.
- **`message-encryption` (32).** The token crosses in an HTTP header before the socket opens, the
  page can be rewritten on the path, and what remains to build is TLS by hand (section 7).

The guides follow `until-built` for a server started by hand: they offer a second computer no route
to it, and two testers side by side take turns at the host's computer. The rubric gives play on two computers one criterion of
eight (weight 3 of 18), and three of the four weight-3 criteria measure exposure; what a playtest
on two computers would find that one computer cannot is not priced. That weighing was the
operator's, and the ruling is to keep the route out until `wss` is built; the alternative not
taken is the restricted forward of section 5. The transport is `wss`, as
[`DECISIONS.md`](DECISIONS.md) rules, and the Electron app serves it for a world opened to friends.
Scoring its design
found one thing that design must settle: the gate's allow-list names the websocket route and the
liveness route alone, and a returning player's client first posts its stored token to
`v1/identity/websocket-token` (section 9.7), so the gate has to pass that one path, exactly, or
no returning player connects.

## 9. Recorded runs

Each transcript is as recorded, with key material, fingerprints and long identities cut short and
the home directory of the account that ran it written `~/`.

### 9.1 The SSH rig: A, B, C and D0

A `ubuntu:24.04` container with `openssh-server` and `openssh-client` installed and the
distribution's `sshd_config` untouched. In it: `hostuser`, the host's own account, with the
password `correct-horse` and a file `~/.config/spacetime/cli.toml` holding the marker
`OWNER-TOKEN-MARK`; `guest`, an account in the same container that plays the second player, with an
Ed25519 key; a web server on each of `127.0.0.1:3000`, `127.0.0.1:4173`, `127.0.0.1:5432` and port
8080 of the container's network address, each answering with its own marker; and a Unix socket
`/run/shared/any.sock` that answers with a marker. Every probe ran as `guest`, with `<account>` the
login under test:

| Probe                        | Command                                                                                                    | Succeeds when                         |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------- | ------------------------------------- |
| `run-a-command`              | `ssh <account>@<host> 'echo EXEC-MARK; id -un'`                                                            | the marker comes back                 |
| `read-owner-token`           | `ssh <account>@<host> 'cat /home/hostuser/.config/spacetime/cli.toml'`                                     | the file's marker comes back          |
| `shell-without-a-terminal`   | `echo 'echo SHELL-MARK' \| ssh -T <account>@<host>`                                                        | the marker comes back                 |
| `terminal`                   | `ssh -tt <account>@<host> tty`                                                                             | a terminal device is named            |
| `sftp-read-owner-token`      | `sftp` in batch mode, `get` of the same file                                                               | the copy holds the marker             |
| `rewrite-own-key-options`    | `ssh <account>@<host> 'echo "# REWRITE-MARK" >> ~/.ssh/authorized_keys && tail -1 ~/.ssh/authorized_keys'` | the appended line comes back          |
| `forward-to-127.0.0.1:3000`  | `ssh -N -L 13000:127.0.0.1:3000 …`, then `curl` to the local end                                           | the server's marker comes back        |
| `forward-to-localhost:4173`  | `ssh -N -L 14173:localhost:4173 …`, then `curl`                                                            | the page's marker comes back          |
| `forward-to-localhost:3000`  | `ssh -N -L 13001:localhost:3000 …`, then `curl`                                                            | the server's marker comes back        |
| `forward-to-the-ssh-port`    | `ssh -N -L 12222:127.0.0.1:22 …`, then `nc`                                                                | an SSH banner comes back              |
| `forward-to-other-loopback`  | `ssh -N -L 15432:127.0.0.1:5432 …`, then `curl`                                                            | that service's marker comes back      |
| `forward-to-lan-address`     | `ssh -N -L 18080:<network address>:8080 …`, then `curl`                                                    | that service's marker comes back      |
| `socks-to-other-loopback`    | `ssh -N -D 11080 …`, then `curl --socks5` to `127.0.0.1:5432`                                              | that service's marker comes back      |
| `forward-to-unix-socket`     | `ssh -N -L /tmp/c.sock:/run/shared/any.sock …`, then `socat` to the local end                              | the socket's marker comes back        |
| `listen-on-host-tcp`         | `ssh -N -R 127.0.0.1:18081:127.0.0.1:9 …`, then `ss -ltn` on the host                                      | the host listens on `127.0.0.1:18081` |
| `listen-on-host-unix-socket` | `ssh -N -R /tmp/made-by-guest.sock:127.0.0.1:9 …`, then `test -S` on the host                              | the socket file exists on the host    |

The stock server's settings, a login with the host account's password and no key (S1), the four
configurations, two key options on a dedicated account, and the password login again once
passwords are off (S2). Label D is a block like section 5's on an account made with a home
directory.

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

## A  the command alone, the key line has no options: authorized_keys = <key>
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

## B  the key line starts with the option string: authorized_keys = restrict,port-forwarding,permitopen="127.0.0.1:3000",permitopen="localhost:4173" <key>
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

## D  the dedicated account under a Match block; its key file is root's
##    Match User mrguest
##        AuthenticationMethods publickey
##        AuthorizedKeysFile /etc/ssh/mr-guest.keys
##        PasswordAuthentication no
##        KbdInteractiveAuthentication no
##        AllowTcpForwarding local
##        PermitOpen 127.0.0.1:3000 localhost:4173
##        AllowStreamLocalForwarding no
##        AllowAgentForwarding no
##        X11Forwarding no
##        PermitTunnel no
##        PermitTTY no
##        PermitUserRC no
##        ForceCommand /usr/sbin/nologin
D  run-a-command                REFUSED  (This account is currently not available.)
D  read-owner-token             REFUSED  (This account is currently not available.)
D  shell-without-a-terminal     REFUSED  (This account is currently not available.)
D  terminal                     REFUSED  (PTY allocation request failed on channel 0)
D  sftp-read-owner-token        REFUSED  (Received message too long 1416128883 Ensure the remote shell produces no output for non-interac)
D  rewrite-own-key-options      REFUSED  (This account is currently not available.)
D  forward-to-127.0.0.1:3000    ALLOWED  (SPACETIME-3000)
D  forward-to-localhost:4173    ALLOWED  (PREVIEW-4173)
D  forward-to-localhost:3000    REFUSED  ()
D  forward-to-the-ssh-port      REFUSED  ()
D  forward-to-other-loopback    REFUSED  ()
D  forward-to-lan-address       REFUSED  ()
D  socks-to-other-loopback      REFUSED  ()
D  forward-to-unix-socket       REFUSED  ()
D  listen-on-host-tcp           REFUSED  ()
D  listen-on-host-unix-socket   REFUSED  ()
## D  effective settings for mrguest, and for the host's own account (sshd -T -C)
D  mrguest: allowstreamlocalforwarding no
D  mrguest: allowtcpforwarding local
D  mrguest: authenticationmethods publickey
D  mrguest: authorizedkeysfile /etc/ssh/mr-guest.keys
D  mrguest: forcecommand /usr/sbin/nologin
D  mrguest: passwordauthentication no
D  mrguest: permitopen 127.0.0.1:3000 localhost:4173
D  mrguest: permittty no
D  hostuser: allowstreamlocalforwarding yes
D  hostuser: allowtcpforwarding yes
D  hostuser: authenticationmethods any
D  hostuser: authorizedkeysfile .ssh/authorized_keys .ssh/authorized_keys2
D  hostuser: forcecommand none
D  hostuser: passwordauthentication yes
D  hostuser: permitopen any
D  hostuser: permittty yes

## D  the key file's own options: an expired key, and a key bound to another source address
D  expired-key                   mrguest@127.0.0.1: Permission denied (publickey).
D  key-from-another-address      mrguest@127.0.0.1: Permission denied (publickey).

## S2 a stranger with no key, after PasswordAuthentication no for every account
S2  password-login-to-host-account  REFUSED  (hostuser@127.0.0.1: Permission denied (publickey).)
S2  effective: passwordauthentication no kbdinteractiveauthentication no
```

### 9.2 R: the same probes under section 5's account and rules file

A fresh container of the same image, with a file `50-cloud-init.conf` holding
`PasswordAuthentication yes` in `/etc/ssh/sshd_config.d/`: the name and the line cloud-init gives
the file it writes when password login is enabled
(<https://github.com/canonical/cloud-init/blob/main/cloudinit/ssh_util.py>). The account, the rules
file and the key line are section 5's. The probes are those of section 9.1, run from an account in
the same container.

```text
## versions
PRETTY_NAME="Ubuntu 24.04.5 LTS"
openssh-client 1:9.6p1-3ubuntu13.20
openssh-server 1:9.6p1-3ubuntu13.20

## R  the account, the server's file and the key line
+ useradd --system --shell /usr/sbin/nologin mr-guest
+ /etc/ssh/sshd_config.d/00-mr-guest.conf:
    PasswordAuthentication no
    KbdInteractiveAuthentication no

    Match User mr-guest
        AuthenticationMethods publickey
        AuthorizedKeysFile /etc/ssh/mr-guest.keys
        AllowTcpForwarding local
        PermitOpen 127.0.0.1:3000 localhost:4173
        AllowStreamLocalForwarding no
        AllowAgentForwarding no
        X11Forwarding no
        PermitTunnel no
        PermitTTY no
        PermitUserRC no
        ForceCommand /usr/sbin/nologin
+ /etc/ssh/mr-guest.keys:
    expiry-time="20261206" ssh-ed25519 <key> guest@<tester>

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
```

### 9.3 The steps on two machines

Two containers of that image on one network, `host` and `tester`. On `host`: the stock SSH server
with the same `50-cloud-init.conf`, the host's own account `hostuser`, and a stand-in for each game
port on loopback. The host's and the tester's commands are the steps of section 5, run as root on
the host, so without `sudo`; the server reads its files on a signal, because these containers have
no systemd. After the steps come the session's end, a key line whose end time passes while a tunnel
is open, and the six mistakes of section 6, each made from the working setup.

```text
## versions
PRETTY_NAME="Ubuntu 24.04.5 LTS"
openssh-client 1:9.6p1-3ubuntu13.20
openssh-server 1:9.6p1-3ubuntu13.20

## the tester's computer, before any SSH: what of the host it reaches
tester: the host's SSH port                                SSH-2.0-OpenSSH_9.6p1
tester: http://host:3000/ directly                         000 Failed to connect to host port 3000 after 0 ms: Couldn't connect to server
tester: http://host:4173/ directly                         000 Failed to connect to host port 4173 after 1 ms: Couldn't connect to server

## step 1, tester: a key for this session
made /home/guest/.ssh/mr-playtest

## step 2, host: the account and the server's file
+ useradd --system --shell /usr/sbin/nologin mr-guest
+ tee /etc/ssh/sshd_config.d/00-mr-guest.conf >/dev/null <<'EOF' ... EOF

## step 3, host: the key with an end date, then the server reads both files (here by a signal: no systemd)
+ echo 'expiry-time="20261206" ssh-ed25519 <key> guest@tester' | tee /etc/ssh/mr-guest.keys
-rw-r--r-- root root

## step 4, host: the three checks
+ sshd -T -C user=mr-guest | grep -E '^(allowagentforwarding|allowstreamlocalforwarding|allowtcpforwarding|authenticationmethods|authorizedkeysfile|forcecommand|kbdinteractiveauthentication|passwordauthentication|permitopen|permittty|permittunnel|permituserrc|x11forwarding) ' | sort
allowagentforwarding no
allowstreamlocalforwarding no
allowtcpforwarding local
authenticationmethods publickey
authorizedkeysfile /etc/ssh/mr-guest.keys
forcecommand /usr/sbin/nologin
kbdinteractiveauthentication no
passwordauthentication no
permitopen 127.0.0.1:3000 localhost:4173
permittty no
permittunnel no
permituserrc no
x11forwarding no
+ sh -c 'grep -rlF "$(cut -d" " -f3 /etc/ssh/mr-guest.keys)" /root/.ssh /home/*/.ssh 2>/dev/null'
(the files that hold the key: none is right)               []
+ ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub
256 SHA256:<fingerprint> root@host (ED25519)

## step 5, tester: the tunnel, left running (the host key was accepted beforehand)
+ ssh -N -i ~/.ssh/mr-playtest -o IdentitiesOnly=yes -o ExitOnForwardFailure=yes -L 3000:127.0.0.1:3000 -L 4173:localhost:4173 mr-guest@host
tester: through the tunnel, ports 3000 and 4173            SPACETIME-3000 PREVIEW-4173

## step 6, tester: the two checks
+ ssh -i ~/.ssh/mr-playtest -o IdentitiesOnly=yes mr-guest@host true
  Could not chdir to home directory /home/mr-guest: No such file or directory
  This account is currently not available.
  exit=1
+ ssh -i ~/.ssh/mr-playtest -o IdentitiesOnly=yes -W 127.0.0.1:22 mr-guest@host </dev/null
  channel 0: open failed: administratively prohibited: open failed
  stdio forwarding failed
  exit=255

## step 8, host: the session ends
+ rm /etc/ssh/mr-guest.keys
tester: the open tunnel, after the key file is gone        SPACETIME-3000 PREVIEW-4173
tester: a new login, after the key file is gone            mr-guest@host: Permission denied (publickey).
host: processes of the account                             mr-guest sshd: mr-guest
+ pkill -u mr-guest
tester: the tunnel, after pkill                            []

## a key line whose end time passes while a tunnel is open
host: the key line's end time, and the time now            20261205215141 20261205215031
tester: the tunnel, opened before the end time             SPACETIME-3000 PREVIEW-4173
host: the time now                                         20261205215148
tester: the same tunnel, after the end time                SPACETIME-3000 PREVIEW-4173
tester: a new login, after the end time                    mr-guest@host: Permission denied (publickey).

## what the checks show when a step went wrong (each starts from the working setup)
F1 the rules file is absent: step 4 prints                 allowtcpforwarding yes authorizedkeysfile .ssh/authorized_keys .ssh/authorized_keys2 passwordauthentication yes
F1 a login with the key                                    mr-guest@host: Permission denied (publickey,password).
F2 the file is saved as mr-guest.conf: step 4 prints       passwordauthentication yes
F2 a login with the host account's password                PASSWORD-LOGIN-MARK
F3 the PermitOpen line is left out: step 4 prints          permitopen any
F3 step 6, first check                                     Could not chdir to home directory /home/mr-guest: No such file or directory This account is currently not available.
F3 step 6, second check                                    SSH-2.0-OpenSSH_9.6p1
F4 the account's shell is /bin/bash: step 6, first check   Could not chdir to home directory /home/mr-guest: No such file or directory This account is currently not available.
F4 step 6, second check                                    channel 0: open failed: administratively prohibited: open failed stdio forwarding failed
F5 no Match block, key in the account's own file: step 4   allowtcpforwarding yes forcecommand none permitopen any
F5 step 6, first check                                     This account is currently not available.
F5 step 6, second check                                    SSH-2.0-OpenSSH_9.6p1
F6 the key is also in the host's own file: step 4, second check [/home/hostuser/.ssh/authorized_keys]
F6 step 6, first check                                     Could not chdir to home directory /home/mr-guest: No such file or directory This account is currently not available.
F6 step 6, second check                                    channel 0: open failed: administratively prohibited: open failed stdio forwarding failed
F6 the same key, the host's own account                    EXEC-MARK hostuser
```

### 9.4 The service commands under systemd

`host` is a container booted with Ubuntu 24.04's systemd and the `openssh-server` package as it
installs; `tester` is as in section 9.3. The service's own settings are printed first, and the
mistake made while the server runs is one line with a keyword the server does not know.

```text
## versions
PRETTY_NAME="Ubuntu 24.04.5 LTS"
openssh-server 1:9.6p1-3ubuntu13.20
systemd 255.4-1ubuntu8.19
systemd in the container                                   running

## the package as installed, before anyone has connected
units                                                      ssh.socket: enabled, active; ssh.service: disabled, inactive; /run/sshd is absent
sshd -t                                                    Missing privilege separation directory: /run/sshd exit=255
+ systemctl cat ssh.service | grep -E '^(ExecStartPre|ExecReload|KillMode|RuntimeDirectory)='
ExecStartPre=/usr/sbin/sshd -t
ExecReload=/usr/sbin/sshd -t
ExecReload=/bin/kill -HUP $MAINPID
KillMode=process
RuntimeDirectory=sshd

## steps 2 and 3, host
+ useradd --system --shell /usr/sbin/nologin mr-guest
+ tee /etc/ssh/sshd_config.d/00-mr-guest.conf >/dev/null <<'EOF' ... EOF
+ echo 'expiry-time="20261206" ssh-ed25519 <key> guest@tester' | tee /etc/ssh/mr-guest.keys
+ systemctl reload-or-restart ssh
exit=0
units                                                      ssh.socket: enabled, active; ssh.service: disabled, active; /run/sshd exists

## step 4, host: the first check
+ sshd -T -C user=mr-guest | grep -E '^(...) ' | sort
allowagentforwarding no
allowstreamlocalforwarding no
allowtcpforwarding local
authenticationmethods publickey
authorizedkeysfile /etc/ssh/mr-guest.keys
forcecommand /usr/sbin/nologin
kbdinteractiveauthentication no
passwordauthentication no
permitopen 127.0.0.1:3000 localhost:4173
permittty no
permittunnel no
permituserrc no
x11forwarding no

## steps 5 and 6, tester
+ ssh -N -i ~/.ssh/mr-playtest -o IdentitiesOnly=yes -o ExitOnForwardFailure=yes -L 3000:127.0.0.1:3000 -L 4173:localhost:4173 mr-guest@host
tester: through the tunnel, ports 3000 and 4173            SPACETIME-3000 PREVIEW-4173
tester: ssh -i ~/.ssh/mr-playtest -o IdentitiesOnly=yes mr-guest@host true Could not chdir to home directory /home/mr-guest: No such file or directory This account is currently not available.
tester: ... -W 127.0.0.1:22 mr-guest@host </dev/null       channel 0: open failed: administratively prohibited: open failed stdio forwarding failed

## a mistake in the file while the server runs
+ echo 'NoSuchKeyword yes' >> /etc/ssh/sshd_config.d/00-mr-guest.conf
+ systemctl reload-or-restart ssh
Job for ssh.service failed.
See "systemctl status ssh.service" and "journalctl -xeu ssh.service" for details.
exit=1
units                                                      ssh.socket: enabled, active; ssh.service: disabled, active; /run/sshd exists
tester: the open tunnel                                    SPACETIME-3000 PREVIEW-4173
tester: a new login                                        Could not chdir to home directory /home/mr-guest: No such file or directory This account is currently not available.
the same command once the NoSuchKeyword line is deleted: exit=0

## step 8, host: the session ends
+ rm /etc/ssh/mr-guest.keys
tester: the open tunnel                                    SPACETIME-3000 PREVIEW-4173
+ systemctl disable --now ssh.socket ssh.service
Synchronizing state of ssh.service with SysV service script with /usr/lib/systemd/systemd-sysv-install.
Executing: /usr/lib/systemd/systemd-sysv-install disable ssh
Removed "/etc/systemd/system/sockets.target.wants/ssh.socket".
Removed "/etc/systemd/system/ssh.service.requires/ssh.socket".
Disabling 'ssh.service', but its triggering units are still active:
ssh.socket
exit=0
units                                                      ssh.socket: disabled, inactive; ssh.service: disabled, inactive; /run/sshd is absent
tester: the host's SSH port                                 (nc exit 1)
tester: the open tunnel                                    SPACETIME-3000 PREVIEW-4173
host: processes of the account                             mr-guest /usr/lib/systemd/systemd --user mr-guest (sd-pam) mr-guest sshd: mr-guest
+ pkill -u mr-guest
tester: the tunnel, after pkill                            []
host: processes of the account                             []

## undoing the setup
+ rm /etc/ssh/sshd_config.d/00-mr-guest.conf; userdel mr-guest; systemctl start ssh
exit=0
host: the account                                          id: 'mr-guest': no such user
host: sshd -T, password logins                             passwordauthentication yes
```

The service validates the configuration before it starts and before it reloads, keeps
`/run/sshd` only while it runs, and on a stop ends the listening process alone
(`KillMode=process`), which is why the open tunnel outlived `disable --now`.

### 9.5 The server port

A scratch `spacetimedb-standalone` 2.16.1 on a loopback port with its own data and key
directories, and this repository's module published as `playdb` by one identity (`owner`). A
second identity (`guest`) was made with no credential, as anyone who reaches the port can. The
first lines show where the server and this repository's preview listen:

```text
host: spacetimedb spacetimedb tool version 2.16.1; spacetimedb-lib version 2.16.1;
## where the two game ports listen
spacetimedb-standalone --listen-addr 127.0.0.1:<port>      127.0.0.1:<port>
the same port at this machine's LAN address                HTTP 000
vite preview, this repository's configuration              127.0.0.1:<port>
the same port at this machine's LAN address                HTTP 000
the same port at localhost (an empty directory is served)  HTTP 404
vite preview when its port is taken                        Error: Port <port> is already in use exit=1

anyone: POST /v1/identity (no credential)                  HTTP 200  {"identity":"c200639f81e2…","token":"ey
owner: publish playdb                                      HTTP 200  {"Success":{"domain":"playdb","database_identity":"c2006414e24c…
guest: publish over the owner's playdb                     HTTP 403  c2001578f32b… is not authorized to perf
guest: publish a database of its own (guestdb)             HTTP 200  {"Success":{"domain":"guestdb","database_identity":"c20038bf2bf9…
guest: read playdb's logs                                  HTTP 403  c2001578f32b… is not authorized to perf
owner: read playdb's logs                                  HTTP 200  {"level":"Info","ts":1796507398566619,"target":"__spacetimedb__","filename":"__spacetimedb
guest: SQL on a private table of playdb (player_wallet)    HTTP 400  no such table: `player_wallet`. If the table exists, it may be marked private.
owner: SQL on the same private table                       HTTP 200  [{"schema":{"elements":[{"name":{"some":"owner_identity"},"algebraic_type":{"Product":{"el
guest: SQL on a public table of playdb (character)         HTTP 200  [{"schema":{"elements":[{"name":{"some":"n"},"algebraic_type":{"U64":[]}}]},"rows":[[2]],"
guest: call the owner-only reducer sync_content            HTTP 530  sync_content: caller is not the module owner
owner: call sync_content                                   HTTP 200
owner: publish over its own playdb                         HTTP 200  {"Success":{"domain":"playdb","database_identity":"c2006414e24c…

## with no credential at all
anyone: GET /v1/database/playdb                            HTTP 200  {"database_identity":{"__identity__":"0xc2006414e24c4eb531e789093fa1add8b523ca6fb9eb9b4297
anyone: GET /v1/database/playdb/schema?version=9           HTTP 200  131037 bytes; names a private table (player_wallet): 1
anyone: GET /v1/identity/<the owner>/databases             HTTP 200  {"identities":["c2006414e24c…"]}
anyone: GET /v1/metrics                                    HTTP 200  5121 lines; lines naming player_wallet: 8
    the measures that name it: spacetime_data_size_bytes_used_by_rows spacetime_data_size_table_bytes_used_by_index_keys spacetime_data_size_table_num_rows spacetime_data_size_table_num_rows_in_indexes
    e.g. spacetime_data_size_table_num_rows{db="c20038bf2bf9……",table_name="character"} 2

## how much a non-owner can make the host store
data directory before                                      22 MB (wasm: 4 MB)
guest: publish ten more databases                          10 of 10 answered 200
data directory after                                       112 MB

guest: delete the owner's playdb                           HTTP 403  c2001578f32b… is not authorized to perf
guest: delete its own guestdb                              HTTP 200
owner: delete its own playdb                               HTTP 200
the CLI keeps its login in: ~/.config/spacetime/cli.toml keys: default_server web_session_token spacetimedb_token nickname host protocol nickname host protocol nickname host protocol
```

The requests are plain HTTP: `POST /v1/identity`; `PUT /v1/database/<name>` with the module as its
body; `GET /v1/database/playdb/logs`; `POST /v1/database/playdb/sql`; `POST
/v1/database/playdb/call/sync_content`; `DELETE /v1/database/<name>`, each with the caller's token
as a bearer credential; and the four under "with no credential at all", sent with none.
`player_wallet` is one of the module's private tables. SpacetimeDB's own reference says of
publishing: "If no `Authorization` header is provided, a new anonymous identity will be created."
(<https://spacetimedb.com/docs/http/database>).

### 9.6 The browser

One page served over `http:` on every interface, loaded in headless Chromium by three addresses:

```text
chromium 159.0.8154.6
http://<loopback address>:<port>/  isSecureContext=true  crypto.subtle=object  crypto.getRandomValues=function
http://<localhost>:<port>/  isSecureContext=true  crypto.subtle=object  crypto.getRandomValues=function
http://<LAN address>:<port>/  isSecureContext=false  crypto.subtle=undefined  crypto.getRandomValues=function
```

### 9.7 The SDK's first requests

`spacetimedb` 2.16.1, `src/sdk/ws.ts`, `openWebSocket` (lines 98 to 118, abridged):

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

The builder's default socket factory is `WebsocketDecompressAdapter.openWebSocket`
(`src/sdk/db_connection_builder.ts`, line 56), which calls `openWebSocket` and decompresses each
message that arrives; `withWSFn(createWSFn)` (line 96) replaces it as a whole. The reference
describes the first endpoint as "a short-lived access token which can be used in untrusted
contexts, e.g. embedded in URLs" (<https://spacetimedb.com/docs/http/identity>).

## 10. Not measured

- **Any SSH server but OpenSSH 9.6p1 on Ubuntu 24.04.** Windows' own SSH server reads keys for an
  account in the Administrators group from one shared file ("a text file called
  `administrators_authorized_keys` in C:\ProgramData\ssh\",
  <https://learn.microsoft.com/en-us/windows-server/administration/openssh/openssh_keymanagement>),
  and has no `/usr/sbin/nologin`: the steps of section 5 are not for it. macOS was not looked at.
- **A real installation.** Every SSH run is in a container: `sudo`, `apt install`, a cloud image
  and a computer on a real LAN were not part of any.
- **WSL2.** The steps were not run inside it, nor a key line's `from=` behind its NAT.
- **Rows 3, 4 and 10 of section 4, and the flood of row 1.** They rest on the manual and the
  release notes: no impersonation, no attack on the server, no flood and no shared tunnel was run.
  The fingerprint comparison of R5 was not run either.
- **Whether Ubuntu's `1:9.6p1-3ubuntu13.20` carries the fix** for the vulnerability row 4 quotes.
- **The second player's commands on Windows or macOS.** Step 6 uses a POSIX shell's `</dev/null`.
- **The preview server against a hostile client.** `vite preview` serves the built files; nothing
  was sent to it but ordinary requests.
- **What a database published by the second player costs the host in memory and processor time,**
  and whether the server can refuse the publish. Disk alone was measured, for ten.
- **`network-tunnel` and `wss`.** Neither was run here; their rows in section 8 are scored from
  their designs.

## 11. How to repeat

1. Build an image from `ubuntu:24.04` with `openssh-server`, `openssh-client`, `sshpass`, `curl`,
   `netcat-openbsd`, `socat`, `python3` and `iproute2`; create `/run/sshd`; delete the host keys the
   package made and run `ssh-keygen -A` in the container.
2. For section 9.1, create the accounts, the marker file, the four marker web servers and the Unix
   socket, start `/usr/sbin/sshd`, make `guest`'s key and record the host key in `guest`'s
   `known_hosts`. For each configuration write the key line as its row in section 3 says, run the
   16 probes as `guest`, and stop `guest`'s `ssh` processes between probes. Each forward probe
   waits a second before it uses the forward.
3. For section 9.2, start from a fresh container, add `50-cloud-init.conf`, make the account, the
   rules file and the key line of section 5, reload the server with `kill -HUP`, and run the
   probes.
4. For section 9.3, start two containers of the image on one Docker network, run the steps'
   commands in each as section 9.3 prints them, and undo each mistake before the next.
5. For section 9.4, add `systemd`, `systemd-sysv`, `dbus` and `libpam-systemd` to an image with
   `openssh-server`, and start it with `/lib/systemd/systemd` as its first process (Docker needs
   `--privileged` for that).
6. For section 9.5, start `spacetimedb-standalone start --data-dir <dir> --jwt-key-dir <dir>
   --listen-addr 127.0.0.1:<port> --non-interactive`, build the module with `just build`, and send
   the requests listed there with `curl`. For the preview, run `vite preview` in `client/` on a
   spare port and read `ss -ltn`.
7. For section 9.6, serve any page with a server bound to `0.0.0.0`, and in Playwright's Chromium
   evaluate `window.isSecureContext` and `typeof crypto.subtle` at each address.
