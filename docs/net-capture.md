# Recording link traces (runbook)

The remote-timeline experiment (`wr261204-y3`) replays real link behaviour on the A0 rig. This
runbook records it: round trips from the operator's machine to public endpoints, captured once,
committed as traces under `client/e2e/net-profiles/recorded/`, and replayed by time so every rig
run meets the same delays. The tools are plain Node 24 with no dependencies, so the same files run
on Windows and inside WSL:

- `scripts/net-capture.mjs` — the capture client (HTTP by default, WebSocket optional);
- `scripts/net-profiles.mjs` — the trace format and its check, the round-trip-to-one-way
  conversion, the seeded transforms and the replay lane;
- `scripts/net-echo.mjs` — a local echo endpoint (the tests use it; use it yourself only to try
  the tools, never for a recording).

## What a trace holds

A trace is a JSON file: a `header` and `rows` of `[ms since start, delay in ms]`, one file per
direction (`rtt` as captured; `up` and `down` after conversion). The header holds labels and
numbers only: a free-text `label`, the enumerated `network`, `side`, `timeOfDay`, `route`, `mode`,
`direction` and `linkLoad`, the send rate, the duration, the tool version, the machine's CPU load
over the session, the counts of skipped sends and of reconnects, optionally the speed test's idle
latency, jitter and loaded latency, for a derived trace its source's SHA-256, the transform,
its parameters and seed, and for a synthetic trace its generator, parameters and seed
(`docs/remote-timeline.md`, "Link profiles"). It never holds an IP address, a host name, a URL or a wall-clock time:
the endpoint is given on the command line and is never written. `just test` checks every file
under `client/e2e/net-profiles/` against the header allow-list and fails on an unknown key, a
missing key, a mistyped value, a file that is not in canonical form, a synthetic file that
differs from what its header generates, or a label or file name that looks like an address, a
host name, a URL or a date or time. Labels are lowercase letters,
digits and single hyphens, with no run of four or more digits. A file name is a label-like stem,
then dotted tags — a direction (`rtt`, `up`, `down`) or a transform and its seed (`stall-7`) —
then `.json`; a directory name follows the label rule.

## Before the first session

### Node 24 on Windows

1. Install the repository's pinned Node (`.tool-versions`: `nodejs 24.22.3`) with the Windows
   installer `node-v24.22.3-x64.msi` from <https://nodejs.org/dist/v24.22.3/>, keeping the
   defaults. Any Node 24 release works; a newer major is not tested.
2. Open a new PowerShell window and check `node --version` prints `v24.…`.
3. Clone or open the repository on the Windows side (for example `C:\src\monster-realm`) and run
   the commands below from its root in PowerShell. Inside WSL, the repository's pinned Node
   (`.tool-versions`) runs the same commands.

### Choose the three endpoints

One endpoint per route, all in the same capture mode:

| Route | Where |
|-------|-------|
| `near` | a cloud region near the game host |
| `cross-continent` | a region on the same continent, far side |
| `overseas` | a region on another continent |

1. Use a cloud provider's per-region ping or health URL — the kind latency-comparison sites time
   (each region has its own host name, and the reply is a few bytes). Prefer one that answers
   `200` or `204` to a plain `GET` and keeps the connection open between requests (keep-alive);
   the client stops on any other status, and a round trip on a new connection is counted as a
   reconnect and never timed, so an endpoint that closes every connection yields no rows.
2. **Check the terms.** Read the provider's published terms or acceptable-use policy for that
   URL. About 10 requests a second for 5 minutes, one session at a time, must be within them; if
   the terms forbid automated requests or you cannot find them, pick another endpoint.
3. **Check each endpoint's minimum round trip against its geography.** An endpoint behind an
   anycast CDN answers from the nearest edge, so an "overseas" URL can turn out near. Run a short
   trial (no `--out` needed, see below) and read the `min` it prints. Light in fibre covers about
   100 km per millisecond of round trip, so the minimum must be at least the great-circle distance
   in km divided by 100 (about 10 ms for 1,000 km, 60 ms for 6,000 km, 90 ms for 9,000 km). A
   minimum well under that bound means the endpoint is not where its name says: choose another.

   ```sh
   node scripts/net-capture.mjs --url <endpoint> --duration-s 20 --label trial --network wifi --side windows --time peak --route overseas --load idle
   ```

4. Keep the three URLs in a note outside the repository. Never put them in a label, a file name
   or a commit.

WebSocket mode (`--mode ws`) needs a public echo service; use it only if one is up and its terms
allow the rate on the day, and say so in the recording PR.

## The session matrix

| Dimension | Values |
|-----------|--------|
| network | the router's Wi-Fi (`wifi`), a mobile hotspot (`hotspot`) |
| time of day | peak hours (`peak`), after midnight (`night`) |
| route | `near`, `cross-continent`, `overseas` |
| side | Windows (`windows`), WSL (`wsl`) |
| load | `idle`; plus one session per network with a large download or upload running (`download` or `upload`) |

A **window** is one network at one time of day: 3 routes × 2 sides = 6 sessions. A full day is
the four windows (2 networks × 2 times of day), about an hour each, plus the two loaded sessions
(one per network: pick one route and one side and say which in the PR). Repeat the whole matrix
on a second day: that day is the held-out set.

### Order

- Record every session on its own, one after another (sequentially): never two captures at once,
  on either side.
- Within a window, alternate the sides route by route: `near` Windows then WSL, `cross-continent`
  WSL then Windows, `overseas` Windows then WSL. The next window starts with the other side. A
  drift in conditions over the hour then does not line up with one side.
- Keep the machine otherwise quiet (no builds, no game, no video) except in a loaded session,
  where the transfer runs for the whole capture.

### Speed test per network

At the start of each window, run one speed test in the browser on that network — Speedtest
(<https://www.speedtest.net>) or Cloudflare's (<https://speed.cloudflare.com>) — and note its idle
latency, jitter and loaded latency in milliseconds. Those three numbers go in every header of that
window through `--speed-idle`, `--speed-jitter` and `--speed-loaded`. The speed test labels the
conditions; it is never the recording.

### Rate and duration

About 10 requests a second (`--rate 10`, the default) for about 5 minutes (`--duration-s 300`):
about 3,000 round trips, enough for a p95. A pool of 4 kept-open connections (`--pool 4`, the
default) keeps a slow round trip (300 ms overseas) from holding back the next send; a send that
finds no free connection is counted as skipped, never delayed. The client stops on a `403`, `429`
or `503` (or any other non-2xx status), on three connection failures in a row, or with no timed
round trip at all, and then writes no file (exit code 3): wait, check the terms again, and record
that session later. A bad flag or label is refused before the first connection (exit code 2).

## Recording a session

From the repository root, on the side being recorded (PowerShell on Windows, a shell in WSL).
Name each file `<day>-<network>-<time>-<route>-<side>[-<load>].rtt.json` with `<day>` as `d1` or
`d2` (never a date), and give the same stem as `--label`:

```sh
node scripts/net-capture.mjs --url <near endpoint> --out client/e2e/net-profiles/recorded/d1-wifi-peak-near-windows.rtt.json --label d1-wifi-peak-near-windows --network wifi --side windows --time peak --route near --load idle --rate 10 --duration-s 300 --speed-idle 14 --speed-jitter 3 --speed-loaded 41
```

It prints the rows, skipped sends, reconnects and the minimum, median and p95 round trip.

## From a session to committed traces

1. **Check** the raw trace (and everything else under the directory):

   ```sh
   node scripts/net-profiles.mjs check client/e2e/net-profiles
   ```

2. **Convert** each round-trip trace to one-way delays. The session's minimum round trip, halved,
   is each direction's base delay; the rest of each round trip is the variation, split by a named
   rule — `half` (half each way), `up` (all on the uplink) or `down` (all on the downlink). The
   minimum, the base and the rule are written in the header. Use `half` unless the experiment
   asks for another:

   ```sh
   node scripts/net-profiles.mjs convert client/e2e/net-profiles/recorded/d1-wifi-peak-near-windows.rtt.json --split half --out-up client/e2e/net-profiles/recorded/d1-wifi-peak-near-windows.up.json --out-down client/e2e/net-profiles/recorded/d1-wifi-peak-near-windows.down.json
   ```

3. **Transform** (optional, for variety): each transform takes a seed, and its header names the
   source's SHA-256, the transform, its parameters and the seed, so the same command gives a
   byte-identical file. The transforms: `scale` (`factor`: scale the variation), `shift`
   (`deltaMs`: move the base), `stretch` (`factor`: stretch or compress time), `splice`
   (`segmentMs`, with `--with <second trace>`: alternate segments of two traces, chosen by the
   seed), `stall` (`atMs`, `holdMs`: hold everything sent in that span and release it in order)
   and `step` (`atMs`, `deltaMs`: the delay jumps at that time and stays):

   ```sh
   node scripts/net-profiles.mjs transform client/e2e/net-profiles/recorded/d1-wifi-peak-near-windows.down.json --transform stall --param atMs=60000 --param holdMs=300 --seed 7 --out client/e2e/net-profiles/recorded/d1-wifi-peak-near-windows.down.stall-7.json
   ```

4. Run `node scripts/net-profiles.mjs check client/e2e/net-profiles` again, then commit the
   traces in a doc-and-data PR that lists the sessions, the speed-test numbers per window, which
   route and side each loaded session used, and any session left out and why.

## What counts as independent

- Each sequential session is its own sample. But the sessions of one network × time-of-day cell
  share their access-network conditions (the routes differ only in the path beyond the access
  link), so a day's matrix covers **four conditions** sampled several times each, plus the two
  loaded sessions as a condition of their own — not twenty-four conditions.
- A WSL-side trace includes WSL's own network overhead, which a player's browser does not have.
  Keep it as a labelled, slightly pessimistic sample. Estimate that overhead by comparing the two
  sides' distributions; sequential sessions cannot measure it exactly.
- A transform of a tuning trace is never a held-out trace. The held-out set is the second day;
  failing that, whole sessions chosen before tuning starts (one or two from each network ×
  time-of-day cell), stated as the weaker split.
