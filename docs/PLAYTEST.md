# Playtest guide

Thanks for testing Monster Realm. This is a local, early build with placeholder art.
This page covers how to launch it, the controls, what to try, how to report a bug,
and the manual accessibility protocol.

In the game, the hint bar at the bottom names what each button does right now. Select
(`R` or `/`) opens Help, and Start (`Escape` or `M`) opens the main menu.

## 1. Launch it

You need the toolchain from the README (Rust, the `spacetime` CLI 2.16.1, Node 24.22.3,
wasm-pack, `just`, and GNU `timeout`) and a local SpacetimeDB:

```sh
just setup                                    # first time: cargo fetch + client npm install
spacetime start --listen-addr 127.0.0.1:3000  # separate terminal; keep it running
just playtest-up                              # publish + seed + verify + build + serve
```

`just playtest-up` checks that a server answers (`just playtest-preflight`), then
prints the preview URL (by default `http://localhost:4173`). Open it in your browser.
When you are done, run `just playtest-down`: the preview stops, and your data stays in
the playtest database. Resets, environment overrides and troubleshooting are in
[`runbooks/playtest-ops.md`](runbooks/playtest-ops.md).

### Two testers side by side, each on their own computer

Run the server on one of your two computers, or on a machine on your LAN, never on a distant
host: every millisecond between the server and either of you is added to how late each screen
shows the other walker (on a local link the other screen first moves 132 to 141 ms after the
keypress on average; with 100 ms added each way, 333 to 336 ms;
[`remote-timeline.md`](remote-timeline.md)). Keep it disk-backed: start it as above, without
`--in-memory` (the mode CI's end-to-end tests use, which keeps nothing when the server stops). A
crash of that machine loses the writes it had not yet synced to disk, and because confirmed reads
are off, the screens may already have shown them ([`spacetimedb-2.16.md`](spacetimedb-2.16.md)).

The host keeps the server and the page on loopback (`--listen-addr 127.0.0.1:3000`, as above) and
runs `just playtest-up`. Plaintext `ws:` is allowed only to a loopback address
([`DECISIONS.md`](DECISIONS.md), "Private servers carry their own encryption"), and the encrypted
transport it calls for is not built yet, so the other tester reaches the host through an SSH tunnel
that ends on their own loopback.

An SSH login is an account on the host's computer, not a port. The tunnel is therefore for one
tester the host knows, on the host's own network, and it ends in an account that can do nothing
but open the two forwards. Follow the steps in order and do not shorten them: a tunnel into the
host's own account works just as well and hands that tester the account. Never add a tester's key
to your own `~/.ssh/authorized_keys`. What each step closes is measured in
[`local-play-transport-security.md`](local-play-transport-security.md). The steps are for a Linux
host with OpenSSH and systemd (measured on Ubuntu 24.04) and need `sudo`;
`sudo apt install openssh-server` installs the server.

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
sudo grep -rlF "$(awk '{print $3}' /etc/ssh/mr-guest.keys)" /root/.ssh /home/*/.ssh 2>/dev/null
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
4173 is already in use`): the host frees the port and runs `just playtest-up` again.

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

Keep the SSH server on your own network: never forward the SSH port from your router. Through the
tunnel the other tester reaches the whole SpacetimeDB server on port 3000, not the game alone:
they can publish databases of their own to it, as many as the disk holds, and read its metrics
and the names of its tables. While the tunnel is open, every program and every user on the other
tester's computer can use its two ports. Both are more reasons the tunnel is for someone you know.

**A host under WSL2.** The server runs inside WSL2's virtual machine. Under WSL2's default NAT
networking that machine sits behind its own virtual network adapter: a browser on the Windows host
reaches it at `localhost`, but another computer reaches it only through Windows. Run the SSH
server inside WSL2 and follow the steps above there (they were not measured under WSL2), and
forward a Windows port to it with `netsh interface portproxy` (plus a Windows Firewall rule). Do
not use Windows' own SSH server for the tunnel: the steps above were not measured on it, and it
reads the keys of an administrator account from a file all administrators share. Every message
crosses that NAT hop; its cost was not measured. Mirrored networking (`networkingMode=mirrored`,
Windows 11 22H2 and later, plus a Hyper-V firewall rule) puts WSL2 on the LAN directly instead.
Microsoft documents the port proxy and mirrored networking:
<https://learn.microsoft.com/en-us/windows/wsl/networking>. The data directory sits on ext4 inside
WSL2's virtual disk, a file on the Windows drive: a crash of Windows or of WSL2 loses the writes
that had not reached it.

## 2. Controls

The game is played with a small set of console-style buttons. Each button is pressed by
one or two keys, and you can change the keys in the main menu's Controls. **In-game Help is
the reference** (Select, or the main menu's How to Play): it is generated from the live keys,
and its tabs show this screen's buttons, every button and shortcut, and some goals.

The default keys:

| Button  | Default keys                           | What it does                                                                                             |
| ------- | -------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| D-pad   | `WASD` / arrow keys                    | Move; move the cursor in menus                                                                           |
| A       | `Enter`                                | Act on what you face (talk, shop, heal, trade, challenge); choose                                        |
| B       | `Backspace`                            | Back one level; dismiss a notice                                                                         |
| X       | `Space`                                | Jump                                                                                                     |
| Y       | `F`                                    | Info; at the world, every action for what you face, or with nothing in front of you, the waiting request |
| LB / RB | `Q` / `E` (or `Page Up` / `Page Down`) | Previous / next tab                                                                                      |
| Start   | `Escape` or `M`                        | Open the main menu; close everything                                                                     |
| Select  | `R` or `/`                             | Help                                                                                                     |

The main menu (Start) is one list: **Monsters** (Party and Storage), **Inventory**, **Journal**,
**Social**, **Profile** (one screen: Name, Account and Privacy, walked top to bottom with the
D-pad), **How to Play** (Introduction and Encyclopedia), **Controls** (Buttons, Shortcuts and
Display, where the text size is set) and **Close**. There is no Options entry. B in a screen goes
back to the menu on the entry you left; after Close, the menu reopens on Monsters.

Shortcut keys open a menu path directly: `B` Storage, `I` Inventory, `V` Party, `J` Journal,
`U` Trades, `P` Challenges, `L` Rankings (each a tab of the Social screen), `N` Name, `C` Account.
The main menu's Social entry opens that screen directly, on a waiting request's tab, else the tab it was left on (Players at
first), and LB / RB switch its four tabs Players, Trades, Challenges and Rankings. `F9` saves a bug
report and `F8` dismisses the error toast (section 5). Key names are not button names:
the key `B` opens Storage, while the button B (`Backspace`) goes back.

## 3. Your first fifteen minutes

1. Walk around with `WASD` or the arrow keys, and jump with `Space`.
2. Face an NPC and press `Enter` to talk; follow the dialogue.
3. Walk into tall grass until a wild monster appears, and battle it.
4. Weaken it, then choose **Recruit** instead of defeating it. Bait from your inventory
   raises the odds. Recruits land in your Box.
5. Open Storage (`B`) and move a monster into your party with **To Party**. Raise it
   from the Bag (`I`).
6. In Monsters, choose a monster's **Evolve…** to see what it needs to evolve. When
   exactly one evolution is ready, it happens on its own; when several are, you choose.
7. In town, face a shopkeeper or a healer and press `Enter` to shop or heal.
8. Rename your profile (`N`) so the leaderboard shows your name.
9. With a second tester online, face them, press `Enter` and choose **Trade** to offer
   your monsters and currency for their currency. They see a banner and answer it with `F`
   then `Enter`, or from Trades (`U`).
10. Face someone and choose **Challenge** the same way, then check Rankings (`L`).

## 4. Your identity and progress

Play is anonymous. The game stores your identity token in the browser tab's
`sessionStorage`:

- A reload keeps your progress.
- Closing the tab, opening the game in a new tab, a private window, or another browser
  gives you a new, empty identity.

The account overlay (`C`) and the guest-to-account claim are built, but signing in
needs an identity provider that the local playtest does not run. Until one is
deployed, treat every tab as a separate save. The same overlay opens the privacy
screen, where you can download an export of your data or request deletion (7-day
grace, and you can cancel).

## 5. Reporting a bug

1. Press **`F9`**. It downloads a JSON bug bundle with recent events, captured errors,
   a small store summary without names, and the build stamp (git SHA and build time).
   It is created locally and never sent anywhere, so it works offline.
2. If an error toast is showing, grab the bundle first, then press **`F8`** to
   dismiss it.
3. Send the file with one sentence on what you did and what you expected, on the
   feedback channel (ask Drew for the current destination).

Known rough edges: placeholder art, and Help does not open by itself on first join
(press Select: `R` or `/`).

## 6. Accessibility: the manual screen-reader protocol

Automated checks cover the source tree (vitest a11y suites, `client/e2e/a11y.spec.ts`
with axe-core, `client/e2e/reduced-motion.spec.ts`). Two questions need a person with
a real screen reader: can a core flow be completed by keyboard and speech alone, and
does `aria-modal` actually make the rest of the page inert for the AT? A CI pass says
nothing about either, so never record them as met because CI is green.

**Setup.** Record the exact commit SHA. Run the build with `just playtest-up`, or
`cd client && npm run dev` against a running SpacetimeDB. Primary pairing: NVDA +
Chrome. Cross-check: VoiceOver + Safari; a difference seen only in VoiceOver is a
finding, not a failure. Unplug the mouse and cover the screen. Record exact
utterances, not paraphrases. Mark each step PASS, FAIL or BLOCKED, where BLOCKED means
an earlier failure prevented the step.

**Protocol A: the Box flow by keyboard and speech.**

| #   | Action                                                       | Expected                                                                                                              |
| --- | ------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------- |
| A1  | Fresh load; `Tab` until the world takes focus.               | The canvas is a single tab stop announced as the application region **"World map"**.                                  |
| A2  | Press `B`.                                                   | The Box opens (the hotkey only works when the world has focus, so this also confirms A1).                             |
| A3  | Wait.                                                        | The dialog name **"Party & Box"** is announced and focus moves inside the dialog. Silence or no focus move is a FAIL. |
| A4  | `Tab` / `Shift+Tab` past both ends.                          | Focus wraps inside the dialog; every stop announces its name and role.                                                |
| A5  | Activate **To Party** or **To Box** with `Enter` or `Space`. | The move happens, and the change can be heard. If it is only visible, FAIL.                                           |
| A6  | Press `Escape`.                                              | The Box closes.                                                                                                       |
| A7  | Wait.                                                        | **"World map"** is announced and focus returns to the canvas. Both must happen.                                       |
| A8  | Press `B` again.                                             | The Box reopens, which proves focus really returned.                                                                  |

Expected by design, not bugs: `B` does not close the Box while focus is inside it
(`Escape` does); the canvas has no focusable parts inside it; sprites and tiles have
no text alternatives.

**Protocol B: is the rest of the page inert?** Four overlays are mounted inside
`#app` next to the world canvas, so `aria-modal` has to hide a sibling subtree:
Battle, Party & Box, Raising & Inventory, Evolution. For each, with NVDA + Chrome:

| #   | Action                                                                   | Expected                                                          |
| --- | ------------------------------------------------------------------------ | ----------------------------------------------------------------- |
| B1  | Open the overlay.                                                        | It has `role="dialog"` and `aria-modal="true"`.                   |
| B2  | In browse mode, move the reading cursor down well past the dialog's end. | Nothing outside the dialog is read.                               |
| B3  | Open the elements list (`NVDA+F7`).                                      | Only elements inside the dialog are offered.                      |
| B4  | Close the overlay and repeat B2.                                         | The rest of the page is readable again. B4 is the control for B2. |

**Run log.** Append one entry per run and never edit earlier entries.

```
Date / tester / build SHA:
AT + version / browser + version / OS:
Mouse unplugged (yes/no, "no" invalidates) / screen covered (yes/no, "no" invalidates):
Protocol A: A1 _ A2 _ A3 _ A4 _ A5 _ A6 _ A7 _ A8 _   verdict:
Protocol B: battleView _ boxView _ raisingView _ evolutionView _   verdict:
VoiceOver + Safari divergences:
Verbatim utterances / notes:
```

_No runs recorded yet._
