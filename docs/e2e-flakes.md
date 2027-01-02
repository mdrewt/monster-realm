# e2e flake register

The e2e tests that have failed on CI with no code defect behind the failure, and whose fix has
not merged. An entry gives the test, the runs, the signature, every forcing recipe tried with its
counts, the verdict (product or test) and its next step. An entry leaves when its fix merges: the
change that fixes it deletes it.

The rerun listing is the `e2e` job summary's table of tests that passed only on a rerun (one
warning annotation each). A test it lists that has no entry here and no row of its own is a new
flake: add an entry.

| # | Test | State | Next step |
|---|---|---|---|
| 3 | `zone-scope.spec.ts` "A walks to the warp": no frame sampled before the warp | not studied | read the trace run 43690080900 kept |
| 4 | `remote-walk.spec.ts` np-a.9: the sprite stands still past its bound | not studied here | its own row, `R-np-a-flake` |
| 7 | `tactics-wild.spec.ts` BT12-5-WILD-RECRUIT: no recruit within 5 battles | reproduced, cause not studied | study the kept trace and the five battles of a failing run |

## How the recipes were run

On an AMD Ryzen 9 9950X (32 logical CPUs) under WSL2: headless Chromium under Playwright against
the Vite dev client and a SpacetimeDB standalone host of its own, in memory, publishing the
`dev_reducers` module. Each recipe names its commit and its runs, and says what it changes. No
probe file is in the repository.

The tables give, per recipe, its runs and how many of them ended with the entry's CI signature.
Reaching the signature is not reproducing the flake: a recipe reproduces the flake only when it
gets there without supplying the missing cause itself.

## 3. zone-scope "A walks to the warp": no frame sampled before the warp

**Test.** `client/e2e/zone-scope.spec.ts`, "A walks to the warp with B standing in zone 1: B is
held before the warp, undrawn, and is in A's characters on the first frame A draws zone 1 …".

**Run.** 43690080900 attempt 1 (PR #791, shard 5 of 5, 2026-11-15). The run has had no rerun. The
PR changes one file under `docs/` on top of `5fdc4712`, whose own `master` run (43683515399)
passed, so the same code was green once and red once.

**Signature.**

```
Error: ANTI-VACUITY: frames were sampled on both sides of the warp

expect(received).toBeGreaterThan(expected)

Expected: > 0
Received:   0
```

The test starts a `requestAnimationFrame` sampler, steps A onto the warp, and looks for the first
sampled frame that draws zone 1. Index 0 means the first frame the sampler recorded already drew
zone 1: no frame was recorded on the zone 0 side. The assertion the test is about (B's row is in
the store on that frame) was not reached.

**Cause.** Not studied; no recipe was run. A first reading, unmeasured: the sampler's first
callback ran after the warp had been drawn, which needs animation frames to stall for longer than
the step takes to land.

**Next step.** A study of the trace this run kept: artifact `e2e-failure-5-1` of run
43690080900, until 2026-11-29.

## 4. remote-walk np-a.9: the sprite stands still past its bound

**Test.** `client/e2e/remote-walk.spec.ts`, "with a step every other tick and an Idle …"
(np-a.9).

**Runs.** 43637897095 attempt 1 (PR #780) and 43648331632 attempt 1 (`master` `630369c3`), both
2026-11-14; each passed on attempt 2.

**Cause.** Not studied here. Its row reads it as the arrival jitter of steps on CI against a
timing threshold.

**Next step.** Its own row, `R-np-a-flake`.

## 7. tactics-wild BT12-5-WILD-RECRUIT: no recruit within 5 battles

**Test.** `client/e2e/tactics-wild.spec.ts`, "BT12-5-WILD-RECRUIT: a grass encounter with a
one-monster party is a pack of one that starts straight into the tactical shell …" (line 495).
The loop hunts up to `MAX_BATTLES` = 5 wild battles and in each fights toward a recruit for up to
`MAX_OWN_TURNS` = 16 own turns (`fightToRecruit` in `client/e2e/controls.ts`); a battle that ends
or stalls without a recruit is abandoned and the next is hunted.

**Run.** 49000354499 attempt 1 (PR #1011, head `1c954455`, shard 3 of 5, 2026-12-12). That PR
changes one e2e spec (`remote-walk.spec.ts`), one unit test's time budget and this register; no
file this test loads. Seen once on CI. The run's trace is the artifact `e2e-failure-3-1`, kept
until 2026-12-26.

**Signature.**

```
Error: a wild was recruited within 5 battles

expect(received).toBe(expected) // Object.is equality

Expected: true
Received: false

  > 541 |       expect(recruited, `a wild was recruited within ${MAX_BATTLES} battles`).toBe(true);
```

**Attempts.**

| Recipe | What it does | Runs | Signature |
|---|---|---|---|
| the spec | `tactics-wild.spec.ts`, `--repeat-each=3`, six Playwright processes, each with its own database, against one SpacetimeDB 2.16.1 standalone host publishing the `dev_reducers` module, commit `1c954455`, load average 1 to 6 on the machine of "How the recipes were run" | 18 | 1 |

The failing run spent 110 s in the test, where the 17 passing runs took 9 to 52 s (median 11 s;
three took 29 s or more), so five battles in a row ended or stalled with no recruit for that one
player. The failing run kept no trace and no battle tally: what each of its five battles did is not
recorded. The same file's second test, BT12-5-WILD-FLEE, passed in all 17 runs that reached it.

**Verdict.** Not decided. The test reproduces the signature unforced at about one run in
eighteen, so it is not a CI-only timing effect; whether the five battles share a cause in the
player's state (the wild's species or stats, the starter's, the bait) or are five independent
misses is not known.

**Next step.** Its row, `R-ci-fix-20261212T1347-NOTEAE707F`: read the kept trace and record, for
a failing run, each battle's outcome (`ended` or `stalled`), the wild's species and the HP at each
Recruit press.

## Rerun census, 2026-11-15T00:00Z to 11:56Z

Method: every CI run created from 2026-11-15T00:00Z, read at 2026-11-15T11:56Z
(`actions/runs?created=>=2026-11-15T00:00:00Z`). A run with `run_attempt` above 1 is a rerun, and
its attempt 1 jobs name the tests that failed. A failed run with no rerun is read for a tree that
was green on another run.

| Runs | Passed | Cancelled | Failed | Rerun |
|---|---|---|---|---|
| 27 | 24 | 2 | 1 | 0 |

No test failed on attempt 1 and passed on a rerun in the window: no run was rerun, and the rerun
listing in the `e2e` job lists nothing. The two cancelled runs are earlier pushes of PR #791 with
no failed test.

| Test | Run | What happened | Mapped to |
|---|---|---|---|
| `zone-scope.spec.ts` "A walks to the warp" | 43690080900 | failed once, not rerun, on code that was green on run 43683515399 | entry 3 |

## Follow-up rows

| Entry | Row | Lifts when |
|---|---|---|
| 3 | `R-th-1-ZONESCOPE-FRAMES` | the zone-scope test is next listed as passed on a rerun, or a study of the kept trace names a cause |
| 7 | `R-ci-fix-20261212T1347-NOTEAE707F` | a study names a cause, or its fix merges |

Entry 4's row, `R-np-a-flake`, lifts with its own follow-up.
