import {
  type Browser,
  type BrowserContext,
  chromium,
  expect,
  type Page,
  test,
} from '@playwright/test';

// movement-input e2e.
//
// WHAT MAKES THIS FILE DIFFERENT FROM EVERY OTHER SPEC IN client/e2e/:
// it drives movement with SYNTHETIC KEYBOARD EVENTS (page.keyboard.down/up), so main.ts's
// real keydown handler, its real `held` state and its real rAF frame body all execute
// (EARS-2). Every pre-existing spec moves the character via `__game().step(dir)`, which
// bypasses `held` entirely (ADR-0158 residual 9) and therefore cannot regress from — nor
// prove anything about — the held-key continuation gates. ADR-0158 residual 4 recorded
// that gap explicitly: "no test executes main.ts's frame body", which left a class of
// mutants alive that no source scan and no discrete-event sim can see (a `|| true` folded
// into a continuation guard; a second ungated emitter outside the scanned region).
//
// THE FIRST FOUR SCENARIOS AND WHAT EACH ONE IS FOR (E, F and G say so at each test):
//   A  GREEN GUARD  single-code taps -> exactly 1 tile, each made in the direction the
//                   character is parked facing. Passes on the pre-fix tree; it is a
//                   runtime mutant-guard for `committedActive` -> `active` reverts and
//                   HOLD_COMMIT_MS -> 0, NOT a defect tooth. (Labelled per the
//                   W-NH2-NO-CANCEL precedent: mislabelling a green guard as RED is itself
//                   a defect.)
//   B  RED PROOF    dual-code overlap tap -> exactly 1 tile. THE slice defect (EARS-1).
//   C  RED TODAY    (ctl-2) a hold FREEZES under an overlay and does NOT resume after it
//                   closes (opening a frame clears the held keys); pressing again walks. Still
//                   kills the whole-gate `|| true` fold, which no source scan can see. Replaces
//                   the old C, whose "resumes on close" arm ctl-2 deliberately reversed.
//   D  RED TODAY    a sustained hold stays inside a send budget and is never rejected.
//                   the only tooth that kills the narrow `&& true ||` outstandingSteps
//                   mutant, because ADR-0148 MEASURED the reject-storm world at unchanged
//                   5.00 tiles/s — tile positions cannot separate the two worlds, only a
//                   send-budget observable can.
//
// WORLD FACTS THIS SUITE DEPENDS ON (all re-asserted at runtime by corridorEastWest, which
// throws loudly rather than skipping): zone 0 is 28x20 and its row y=1 starts "#........#" —
// a grass-free corridor, walkable x=1..8, walls at x=0 and x=9 (the row runs on past the
// wall; nothing here reads it). Spawn is (1,1) (game-core world.rs).
// STEP_MS is read from the hook, never hard-coded. The server gives each accepted step a slot
// of STEP_MS that starts no earlier than the end of the one before, so travel is paced at
// STEP_MS regardless of client send rate.
//
// NO BigInt crosses page.evaluate (structured-clone boundary) — this spec reads only
// numbers, strings and booleans off the snapshot.

interface Tile {
  x: number;
  y: number;
}

/** The RAW zone map as main.ts exposes it (client/src/render/map.ts RawTileMap): both
 *  layers are row-major `bool[]` indexed `y * width + x`. */
interface RawMap {
  zone_id: number;
  width: number;
  height: number;
  walkable: boolean[];
  grass: boolean[];
}

interface Snap {
  identity: string;
  stepMs: number;
  map: RawMap;
  ownAuthTile: Tile | null;
  ownPredictedTile: Tile | null;
  /** 14r-e DEV observability counters (ADR-0187 (b)). DELIBERATELY OPTIONAL: they DO NOT
   *  EXIST on the pre-implementation snapshot, and scenario D's `typeof === 'number'`
   *  assertion is the RED proof of exactly that. */
  moveSendCount?: number;
  moveRejectCount?: number;
}

/** One recorded synthetic key event, from the in-page recorder installed in beforeAll.
 *  MEASUREMENT ONLY — never a behaviour assertion. It exists so a tap that the harness
 *  accidentally stretched past the contract band can be RETRIED instead of scored. */
interface KeyEvt {
  code: string;
  type: 'keydown' | 'keyup';
  t: number;
  /** Animation frames the page had run when this event arrived (a self-re-arming rAF counter;
   *  main.ts's frame body is a self-re-arming rAF callback too, so one count is one run of it).
   *  Read only by scenario B, to prove a frame boundary fell between its two keydowns. */
  frame: number;
}

/** One distinct state of the own character row, as scenario G's in-page recorder saw it. */
interface OwnRowObs {
  zone: number;
  x: number;
  y: number;
  /** Length of the row's published `moveQueue`. */
  queued: number;
  /** The row's `ackedSeq` (a u64 on the wire; these runs stay far below 2^53). */
  ack: number;
}

/** ADR-0158's contract band: a press of <= 140ms is a TAP and must move exactly one tile
 *  at every fps and tick phase. (150, 240) ms is the declared indeterminate band, so a
 *  synthetic "tap" that overran 140ms proves nothing either way. */
const TAP_BUDGET_MS = 140;
/** The zone-0 corridor row every scenario measures along. */
const CORRIDOR_Y = 1;
/** Retries allowed per rep — and ONLY for an over-long measured press (see the retry rule
 *  at each call site). A within-budget rep with a wrong tile count fails immediately.
 *  5, not 3: CI run 31806079496 attempt 1 exhausted 3 attempts on a loaded 4-vCPU runner
 *  whose waitForTimeout overshoot alone ate scenario B's headroom. More attempts do not
 *  weaken the teeth — only harness-overrun reps are ever retried. */
const MAX_ATTEMPTS = 5;

/** STEP_MS, read from the hook in beforeAll (never hard-coded — golden.spec.ts idiom). */
let stepMs = 200;

const snap = (p: Page): Promise<Snap> =>
  p.evaluate(() => {
    const g = (window as unknown as { __game: () => Snap }).__game();
    // Strip the methods; keep only serializable state (the `step`/`jump`/`setRawMapZone…`
    // fields on the hook cannot cross the structured-clone boundary).
    return {
      identity: g.identity,
      stepMs: g.stepMs,
      map: g.map,
      ownAuthTile: g.ownAuthTile,
      ownPredictedTile: g.ownPredictedTile,
      moveSendCount: g.moveSendCount,
      moveRejectCount: g.moveRejectCount,
    };
  });

// DUPLICATED LOCALLY on purpose — the 8-file convention in client/e2e/: every spec carries
// its own ready(), never importing from a sibling spec.
async function ready(p: Page): Promise<void> {
  await p.waitForFunction(
    () => {
      const w = window as unknown as { __game?: () => Snap };
      if (!w.__game) return false;
      const g = w.__game();
      return g.identity !== '' && g.ownAuthTile !== null;
    },
    null,
    { timeout: 30_000 },
  );
}

/** Wait until prediction agrees with authority, then PROVE it stayed that way. The second
 *  half is load-bearing: a convergence observed mid-flight (between a drain and the next
 *  authoritative batch) un-converges a moment later, and every displacement measurement in
 *  this file would then be taken against a moving character. Fails LOUD, never skips. */
async function converged(p: Page): Promise<void> {
  await p.waitForFunction(
    () => {
      const g = (window as unknown as { __game: () => Snap }).__game();
      const a = g.ownAuthTile;
      const q = g.ownPredictedTile;
      return a !== null && q !== null && a.x === q.x && a.y === q.y;
    },
    null,
    { timeout: 15_000 },
  );
  await p.waitForTimeout(250);
  const s = await snap(p);
  expect(
    s.ownAuthTile,
    'the own authoritative tile must be live before a scenario runs',
  ).not.toBeNull();
  expect(
    s.ownPredictedTile,
    'prediction must be SETTLED on the authoritative tile before a scenario runs — a still- ' +
      'moving character makes every displacement measurement below meaningless',
  ).toEqual(s.ownAuthTile);
}

async function tile(p: Page): Promise<Tile> {
  const s = await snap(p);
  const t = s.ownAuthTile;
  if (t === null) {
    throw new Error('__game().ownAuthTile is null — the own character row is not live');
  }
  return t;
}

/** LOUD precondition (never a silent skip): the character is standing in the zone-0 y=1
 *  east/west corridor, inside [minX, maxX], and every tile of that window is walkable and
 *  grass-free in the LIVE map. Grass matters: a wild encounter would open the battle
 *  overlay mid-scenario and freeze movement, producing a flake that looks exactly like the
 *  defect under test. */
async function corridorEastWest(p: Page, minX: number, maxX: number): Promise<Tile> {
  const s = await snap(p);
  const t = s.ownAuthTile;
  if (t === null) {
    throw new Error('corridor precondition: ownAuthTile is null — the character row is not live');
  }
  if (t.y !== CORRIDOR_Y) {
    throw new Error(
      `corridor precondition: the character is at y=${t.y}, but this suite measures east/west ` +
        `displacement along the zone-0 y=${CORRIDOR_Y} corridor only`,
    );
  }
  if (t.x < minX || t.x > maxX) {
    throw new Error(
      `corridor precondition: x=${t.x} is outside the required [${minX}, ${maxX}] window — a ` +
        'scenario starting too near a wall would measure a wall bump, not a step',
    );
  }
  for (let x = minX; x <= maxX; x += 1) {
    const i = CORRIDOR_Y * s.map.width + x;
    if (s.map.walkable[i] !== true) {
      throw new Error(
        `corridor precondition: (${x}, ${CORRIDOR_Y}) is NOT walkable in the live zone map — ` +
          'the corridor this suite assumes no longer exists; re-derive the window from the map',
      );
    }
    if (s.map.grass[i] === true) {
      throw new Error(
        `corridor precondition: (${x}, ${CORRIDOR_Y}) is GRASS in the live zone map — a wild ` +
          'encounter would open the battle overlay mid-scenario and freeze movement, which is ' +
          'indistinguishable from the defect under test',
      );
    }
  }
  return t;
}

type Facing = 'North' | 'South' | 'East' | 'West';

/** The arrow key that presses each direction (the default bindings' first-class D-pad keys). */
const ARROW: Readonly<Record<Facing, string>> = {
  North: 'ArrowUp',
  South: 'ArrowDown',
  East: 'ArrowRight',
  West: 'ArrowLeft',
};

/** The own character row's AUTHORITATIVE facing (`__game().characters` + `ownEntityId`, as
 *  controls.ts `readWorld` reads it), or null while the row is not live. */
const ownFacing = (p: Page): Promise<string | null> =>
  p.evaluate(() => {
    const g = (
      window as unknown as {
        __game: () => {
          ownEntityId: string | null;
          characters: { entityId: string; facing: string }[];
        };
      }
    ).__game();
    return g.characters.find((c) => c.entityId === g.ownEntityId)?.facing ?? null;
  });

/** SETUP ONLY. Parks the character in column `targetX` of the corridor FACING `facing`, so a
 *  scenario's first tap or hold in the faced direction steps on its first input (a press of
 *  another direction is a turn: tap-to-turn.spec.ts). East is the default because every
 *  scenario that names no facing presses East first.
 *  The column is reached with `__game().step()`, which bypasses `held` entirely, so it proves
 *  NOTHING about keyboard input. CLOSED LOOP: every decision is made
 *  from a SETTLED tile (prediction equal to authority, see `converged`), so neither a step of
 *  its own nor a scenario's tap still in flight can be mistaken for the current column. A
 *  fixed sleep, or a read of the authoritative tile alone, sees a stale column on a slow
 *  runner and lands one tile off the target.
 *  The facing is then set with ONE keyboard tap of that direction's arrow key when the own
 *  row faces another way: a turn in place, asserted by the authoritative row (it faces
 *  `facing`) and by the settled tile (the column and the row are unchanged). A client whose
 *  press steps fails here, in setup, rather than parking the character one tile off. */
async function recenter(p: Page, targetX: number, facing: Facing = 'East'): Promise<void> {
  const settledTile = async (): Promise<Tile> => {
    await converged(p);
    return tile(p);
  };
  let t = await settledTile();
  for (let i = 0; i < 12 && t.x !== targetX; i += 1) {
    const dir = t.x < targetX ? 'East' : 'West';
    await p.evaluate((d: string) => {
      (window as unknown as { __game: () => { step: (x: string) => void } }).__game().step(d);
    }, dir);
    t = await settledTile();
  }
  expect(t.x, `recenter(${targetX}) must actually reach column ${targetX} within 12 steps`).toBe(
    targetX,
  );
  expect(t.y, 'recenter must never leave the y=1 corridor').toBe(CORRIDOR_Y);

  if ((await ownFacing(p)) !== facing) {
    await p.keyboard.press(ARROW[facing]);
    await expect
      .poll(() => ownFacing(p), {
        message: `recenter(${targetX}, ${facing}): one ${ARROW[facing]} tap must turn the row`,
        timeout: 8_000,
      })
      .toBe(facing);
    const turned = await settledTile();
    expect(
      turned,
      `recenter(${targetX}, ${facing}): the turning tap must leave the character on ` +
        `(${t.x}, ${t.y}): a press of a direction the character does not face turns it in place`,
    ).toEqual(t);
  }
  expect(await ownFacing(p), `recenter(${targetX}, ${facing}) leaves the row facing it`).toBe(
    facing,
  );
}

async function resetKeyLog(p: Page): Promise<void> {
  await p.evaluate(() => {
    (window as unknown as { __keyTimes: KeyEvt[] }).__keyTimes.length = 0;
  });
}

/** The ACTUAL press duration the page observed, first keydown -> last keyup. Used ONLY to
 *  decide whether a rep is scoreable (see TAP_BUDGET_MS); never asserted on as behaviour. */
async function measuredPressMs(p: Page): Promise<number> {
  const evts = await p.evaluate(() =>
    (window as unknown as { __keyTimes: KeyEvt[] }).__keyTimes.slice(),
  );
  const downs = evts.filter((e) => e.type === 'keydown');
  const ups = evts.filter((e) => e.type === 'keyup');
  if (downs.length === 0 || ups.length === 0) {
    throw new Error(
      `the in-page key recorder saw ${downs.length} keydown(s) and ${ups.length} keyup(s) — the ` +
        'page never received the synthetic keys (lost window keyboard focus?), so nothing in ' +
        'this suite is measuring what it claims',
    );
  }
  return ups[ups.length - 1].t - downs[0].t;
}

/** Run `fn` `ms` after this call, on the node-side clock, WITHOUT waiting for any other key
 *  call issued meanwhile to be acknowledged. The returned promise settles with `fn`'s, so a
 *  rejected key call rejects it (the caller awaits it inside a Promise.all). */
function after(ms: number, fn: () => Promise<unknown>): Promise<unknown> {
  return new Promise((resolve, reject) => {
    setTimeout(() => {
      Promise.resolve().then(fn).then(resolve, reject);
    }, ms);
  });
}

/** HARNESS VALIDITY, not a behaviour assertion (like measuredPressMs's throw): scenario B does
 *  not await between its last three key calls, so it PROVES the overlap from the in-page key
 *  log before a rep can be scored. THROWS on anything but exactly
 *  `keydown c1, keydown c2, keyup c2, keyup c1` (a harness fault, never retried). Otherwise
 *  returns whether the page ran at least one animation frame between the two keydowns —
 *  false is a harness MISS that the caller retries, never scores. */
async function overlapFramesApart(p: Page, c1: string, c2: string): Promise<boolean> {
  const evts = await p.evaluate(() =>
    (window as unknown as { __keyTimes: KeyEvt[] }).__keyTimes.slice(),
  );
  const want = `keydown ${c1}, keydown ${c2}, keyup ${c2}, keyup ${c1}`;
  const got = evts.map((e) => `${e.type} ${e.code}`).join(', ');
  if (got !== want) {
    throw new Error(
      'HARNESS FAULT, not a behaviour result: scenario B does not await between its last ' +
        `three key calls, so the page must record exactly [${want}], but it recorded ` +
        `[${got}]. The overlap under test did not happen as planned, so this rep would ` +
        'measure nothing about EARS-1; the test stops here rather than retry or score it',
    );
  }
  return evts[1].frame > evts[0].frame;
}

/** Wait for prediction to re-agree with authority, then hold still for `stabilityMs`.
 *  The waitForFunction timeout is swallowed ON PURPOSE: falling through to the explicit
 *  displacement assertion turns "moved 2 tiles" into a precise expected/received message
 *  instead of an opaque waitForFunction failure. */
async function settle(p: Page, stabilityMs: number): Promise<void> {
  await p
    .waitForFunction(
      () => {
        const g = (window as unknown as { __game: () => Snap }).__game();
        const a = g.ownAuthTile;
        const q = g.ownPredictedTile;
        return a !== null && q !== null && a.x === q.x && a.y === q.y;
      },
      null,
      { timeout: 5_000 },
    )
    .catch(() => undefined);
  await p.waitForTimeout(stabilityMs);
}

test.describe
  .serial('14r-e — keyboard-driven movement input (ADR-0187)', () => {
    let browser: Browser;
    let ctx: BrowserContext;
    let page: Page;

    test.beforeAll(async () => {
      browser = await chromium.launch();
      ctx = await browser.newContext();
      page = await ctx.newPage();
      // The recorder is installed BEFORE navigation so it is armed from the first frame.
      // Capture phase, so it records regardless of what main.ts's own listener does. The
      // frame counter is a self-re-arming rAF callback, like main.ts's frame body: each count
      // is one animation frame the page has run, stamped onto every key event (KeyEvt.frame).
      await page.addInitScript(() => {
        const w = window as unknown as { __keyTimes: KeyEvt[] };
        w.__keyTimes = [];
        let frame = 0;
        const countFrame = (): void => {
          frame += 1;
          requestAnimationFrame(countFrame);
        };
        requestAnimationFrame(countFrame);
        window.addEventListener(
          'keydown',
          (e) => {
            w.__keyTimes.push({ code: e.code, type: 'keydown', t: performance.now(), frame });
          },
          true,
        );
        window.addEventListener(
          'keyup',
          (e) => {
            w.__keyTimes.push({ code: e.code, type: 'keyup', t: performance.now(), frame });
          },
          true,
        );
      });
      await page.goto('/');
      await ready(page);
      // Guarantee window keyboard focus: page.keyboard dispatches to the focused element, and
      // an unfocused page silently swallows every synthetic key (which would make the whole
      // suite pass or fail for the wrong reason). The click lands on the canvas, which owns
      // no click handler of its own: clicks are routed by the #game-screen pointer dispatcher
      // (input/pointerSource.ts). At the bare world it presses A for a click inside the world
      // canvas; that is harmless here, because nothing is in front of the character to act on.
      await page.mouse.click(400, 200);
      stepMs = (await snap(page)).stepMs;
      expect(stepMs, 'the hook must report the real STEP_MS cadence').toBeGreaterThan(0);
    });

    test.afterAll(async () => {
      await browser.close();
    });

    // -------------------------------------------------------------------------------
    // A — GREEN GUARD (passes pre-fix; a runtime guard, not a defect tooth)
    // -------------------------------------------------------------------------------
    test('A GREEN GUARD: a single-code 90ms tap moves EXACTLY one tile (kills committedActive/HOLD_COMMIT_MS reverts at runtime)', async () => {
      // WRONG IMPL KILLED (1): `held.committedActive(now)` reverted to `held.active()` at
      //   either continuation emitter — the frame after the server's drain snapshot lands
      //   re-issues a step while the tap key is still physically down, and the tap moves 2
      //   tiles. The source scans (W-MVI-COMMITTED-WIRED) see the TEXT of that revert; this
      //   sees the BEHAVIOUR, including revert shapes the scanners cannot spell.
      // WRONG IMPL KILLED (2): HOLD_COMMIT_MS tuned to 0 (or a constructor arg forking it) —
      //   the threshold degenerates to `active()` and the same double-move returns.
      //
      // RETRY RULE (read before changing it): a rep is retried ONLY when the IN-PAGE measured
      // press exceeded TAP_BUDGET_MS, i.e. the harness itself failed to produce a tap. A rep
      // that WAS a tap and moved the wrong number of tiles fails immediately and is never
      // retried — retrying a wrong count is precisely how a suite stops detecting the defect
      // class it exists to catch.
      // Retry attempts are not free (tester/red-team, 14r-e resume): an UNSCORED overrun
      // attempt has still physically moved the character >= 1 tile, so uncorrected drift
      // across MAX_ATTEMPTS retries can walk x out of the [2, 7] corridor window and turn
      // a harness-timing exhaustion into a MISLEADING corridor-precondition error. Each
      // attempt therefore re-centers to column 4 FACING the tap's direction first (recenter
      // ends with converged(), so it subsumes the per-attempt convergence gate). Every tap
      // here is made in the faced direction, so it steps; a tap of a direction the character
      // does not face is a turn in place, and belongs to tap-to-turn.spec.ts. Budget: 5
      // attempts of recenter + settle can brush the 45s default test timeout on a loaded
      // runner — test.slow() buys the harness room without touching any behaviour assertion.
      test.slow();
      for (const code of ['ArrowRight', 'ArrowLeft', 'ArrowRight'] as const) {
        const dx = code === 'ArrowRight' ? 1 : -1;
        let scoredAttempt = 0;
        for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
          await recenter(page, 4, dx === 1 ? 'East' : 'West');
          const t0 = await corridorEastWest(page, 2, 7);
          await resetKeyLog(page);
          await page.keyboard.down(code);
          await page.waitForTimeout(90);
          await page.keyboard.up(code);
          const pressedMs = await measuredPressMs(page);
          if (pressedMs > TAP_BUDGET_MS) continue; // harness-timing miss — retry, do not score
          const target: Tile = { x: t0.x + dx, y: t0.y };
          await page
            .waitForFunction(
              (want: Tile) => {
                const g = (window as unknown as { __game: () => Snap }).__game();
                const a = g.ownAuthTile;
                const q = g.ownPredictedTile;
                return (
                  a !== null &&
                  q !== null &&
                  a.x === q.x &&
                  a.y === q.y &&
                  a.x === want.x &&
                  a.y === want.y
                );
              },
              target,
              { timeout: 3_000 },
            )
            .catch(() => undefined);
          // Settle: a SECOND tile arriving late is exactly the defect shape, so the count is
          // re-read after the server has had more than two full cadence slots to deliver it.
          await page.waitForTimeout(500);
          const s1 = await snap(page);
          const t1 = s1.ownAuthTile;
          if (t1 === null) throw new Error('own authoritative tile went null mid-scenario');
          expect(
            t1.x - t0.x,
            `a ${Math.round(pressedMs)}ms ${code} tap must move EXACTLY one tile (ADR-0158: taps ` +
              '<= 140ms are contractually one tile at every fps and tick phase). 2 means a ' +
              'continuation fired inside the tap; 0 means the press did not step: its Face was ' +
              'lost, or the character was not facing the tap`s direction',
          ).toBe(dx);
          expect(t1.y, 'a horizontal tap must not change the row').toBe(t0.y);
          expect(
            s1.ownPredictedTile,
            'prediction must be back on authority after the tap — a lingering disagreement is a ' +
              'desync, not a slow frame',
          ).toEqual(t1);
          scoredAttempt = attempt;
          break;
        }
        expect(
          scoredAttempt,
          `every ${code} tap overran ${TAP_BUDGET_MS}ms in all ${MAX_ATTEMPTS} attempts — the ` +
            'harness could not produce a tap inside the contract band, so this scenario measured ' +
            'nothing. Investigate machine load; do NOT widen TAP_BUDGET_MS (150+ is the declared ' +
            'indeterminate band, where either outcome is contractual)',
        ).toBeGreaterThan(0);
      }
    });

    // -------------------------------------------------------------------------------
    // B — THE RED PROOF (EARS-1)
    // -------------------------------------------------------------------------------
    test('B RED PROOF: a dual-code overlap tap (ArrowRight+KeyD / ArrowLeft+KeyA) moves EXACTLY one tile — EARS-1', async () => {
      // WRONG IMPL KILLED (a): the dedup absent — 2 tiles.
      // WRONG IMPL KILLED (b): the dedup written as `held.active() === dir` — survives THIS
      //   scenario (only one dir is held here) but dies at U-DK2 / movementSim S11.
      // WRONG IMPL KILLED (c): the dedup over-applied so the FIRST press stops emitting —
      //   0 tiles, and this same assertion reds from the other side.
      //
      // Scenario A's retry rule plus ONE more harness-miss cause, and nothing else: retry ONLY
      // on an over-long measured press, or on two keydowns the page saw inside one animation
      // frame (see the key-sequence comment below). A scored rep with a wrong count fails.
      // Same per-attempt recenter + test.slow() as scenario A, and doubly load-bearing
      // here: B has no recenter of its own, so it used to inherit scenario A's exit
      // column — East-rep retries starting at x=5 would walk to the window edge by the
      // 4th unscored attempt and die on the corridor precondition instead of the
      // intended "investigate machine load" exhaustion message.
      test.slow();
      const reps = [
        { c1: 'ArrowRight', c2: 'KeyD', dx: 1 },
        { c1: 'ArrowLeft', c2: 'KeyA', dx: -1 },
      ] as const;
      for (const rep of reps) {
        let scoredAttempt = 0;
        let overBudget = 0;
        let sameFrame = 0;
        for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
          await recenter(page, 4, rep.dx === 1 ? 'East' : 'West');
          const t0 = await corridorEastWest(page, 2, 7);
          await resetKeyLog(page);
          // THE FIRST KEYDOWN IS AWAITED; THE REST RUN ON ONE NODE-SIDE TIMELINE anchored at
          // its acknowledgement: keydown c2 at 40ms, then keyup c2 and keyup c1 at 80ms, with
          // no await between those steps. Awaiting EVERY call puts a frame wait in series
          // four times: CI's headless Chromium has no GPU, it dispatches a synthetic key only
          // once the current frame's native raster ends, and wap-8's 28x20 zone 0 fills the
          // canvas. On that map at 2 cores (CI's failure) the fully awaited sequence ran
          // 142-164ms p50 with 20/30 to 34/40 presses over TAP_BUDGET_MS; this shape ran
          // 100ms p50 (max 144, 1/30 over), and 84-107ms p50 across the other cells measured.
          // c1 is awaited ON PURPOSE: its acknowledgement means the page has handled it, and
          // 40ms of node time after that lets a frame boundary pass before c2 can arrive. Not
          // awaiting it put both keydowns inside one frame on 15/30 presses at 1 core — and a
          // dedup that coalesces per frame instead of per keydown would pass such a rep. This
          // shape measured 0/30 same-frame keydowns in every cell, but that is not assumed:
          // overlapFramesApart fails LOUD on any order other than c1 down, c2 down, c2 up,
          // c1 up, and a same-frame pair is retried, never scored. The press is still
          // MEASURED IN-PAGE, so a slow harness retries rather than scores.
          // 40ms gaps, not 55: 55/55 left only 30ms of headroom (CI run 31806079496 attempt 1
          // overran it 3/3 times, fully awaited). The dedup under test is STATEFUL, not timed —
          // both worlds emit (or not) on the keydown EVENT itself — so the gaps change only
          // how often a loaded runner gets a rep inside the band, not what it proves.
          await page.keyboard.down(rep.c1);
          await Promise.all([
            after(40, () => page.keyboard.down(rep.c2)), // the OTHER code, SAME direction
            after(80, () => Promise.all([page.keyboard.up(rep.c2), page.keyboard.up(rep.c1)])),
          ]);
          const pressedMs = await measuredPressMs(page); // first down -> last up
          const framesApart = await overlapFramesApart(page, rep.c1, rep.c2);
          if (pressedMs > TAP_BUDGET_MS) {
            overBudget += 1; // harness-timing miss — retry, do not score
            continue;
          }
          if (!framesApart) {
            sameFrame += 1; // both keydowns inside one frame — retry, do not score
            continue;
          }
          await settle(page, 600);
          const s1 = await snap(page);
          const t1 = s1.ownAuthTile;
          if (t1 === null) throw new Error('own authoritative tile went null mid-scenario');
          expect(
            t1.x - t0.x,
            `pressing BOTH codes bound to one direction (${rep.c1} + ${rep.c2}) inside a ` +
              `${Math.round(pressedMs)}ms tap must move EXACTLY one tile (ADR-0187 EARS-1). ` +
              'Received 2 means the second keydown fired its own ungated first step — the ' +
              'defect this slice closes; received 0 means the dedup also suppressed the first',
          ).toBe(rep.dx);
          expect(t1.y, 'a horizontal tap must not change the row').toBe(t0.y);
          expect(
            s1.ownPredictedTile,
            'prediction must agree with authority after the dual-code tap — the dedup is a pure ' +
              'NOT-EMIT and must never leave predicted state ahead of the server',
          ).toEqual(t1);
          scoredAttempt = attempt;
          break;
        }
        expect(
          scoredAttempt,
          `no ${rep.c1}+${rep.c2} overlap tap was scoreable in ${MAX_ATTEMPTS} attempts: ` +
            `${overBudget} overran ${TAP_BUDGET_MS}ms (measured in-page) and ` +
            `${sameFrame} had both keydowns inside one animation frame. The harness could not ` +
            'produce a valid tap, so this scenario measured nothing. Investigate machine load ' +
            'and frame time; do NOT widen TAP_BUDGET_MS (150+ is the declared indeterminate ' +
            'band) and do NOT score same-frame keydowns (they cannot tell a per-keydown dedup ' +
            'from a per-frame one)',
        ).toBeGreaterThan(0);
      }
    });

    // -------------------------------------------------------------------------------
    // C (ctl-2) — hold-through-overlay: a hold does NOT survive an overlay
    // -------------------------------------------------------------------------------
    // The old scenario C ("C GREEN GUARD: a held key FREEZES under the box overlay and RESUMES
    // when it closes") is DELETED by name, with this test as its named survivor (ctl-2, spec
    // "Named survivors"). It pinned the behaviour ctl-2 deliberately REVERSES: ADR-0013's
    // "a held key resumes after an overlay closes". Opening any frame now clears the held keys
    // (CTL2.4), so a direction held while a frame opens and closes does not walk until it is
    // pressed again (CTL2.5). Everything else the old test guarded is kept below: the hold
    // freezes under the overlay (the whole-gate `|| true` fold still reds here), and an
    // anti-vacuity arm proves the character CAN walk, so a dead world cannot pass.
    test('C (ctl-2): a direction held through an overlay does not walk when it closes until pressed again', async () => {
      // ★ THE KEY IS KeyB ON PURPOSE. On master only N / O / ? / M / C cleared the held set
      // when they opened; the box toggle did not, so a hold survived the open/close cycle and
      // the character walked on at close. That makes this test RED on master (the spec's menu
      // key M already cleared held, so an M-only test could not fail on the defect).
      // WRONG IMPL KILLED: a frame push that does not clear `held` (the character walks the
      // moment the box closes); a gate that lets the continuation run under the overlay (the
      // FROZEN arm); a world that cannot walk at all (the anti-vacuity arm).
      await recenter(page, 2);
      await corridorEastWest(page, 1, 8);
      // BoxView's static box-vs-party hint: a direct child of the overlay
      // root, created in the constructor and never re-rendered, so it is the stable visibility
      // probe. Asserted via a locator — never inferred from the game state.
      const overlay = page.locator('[data-testid="box-party-hint"]');
      await expect(overlay).toBeHidden();

      await page.keyboard.down('ArrowRight');
      await page.waitForTimeout(250); // past HOLD_COMMIT_MS: a committed, walking hold
      await page.keyboard.press('KeyB');
      await expect(
        overlay,
        'the box overlay must actually be OPEN — without it this scenario is not testing an ' +
          'overlay-suppressed hold at all',
      ).toBeVisible({ timeout: 3_000 });

      const t1 = await tile(page);
      // WAIT FOR THE IN-FLIGHT STEP TO DRAIN, DO NOT GUESS AT IT. This used to be a fixed
      // 400ms sleep, which opens a false-red window: on a slow runner the one legitimately
      // outstanding step can land AFTER T2 is sampled, i.e. inside the frozen window below,
      // and the FROZEN assertion reds on a perfectly correct client.
      //
      // Two halves, and BOTH are needed — they close different races:
      //  1. ONE CADENCE SLOT first. `ownAuthTile === ownPredictedTile` is also transiently
      //     true in the narrow window where a continuation has been ENQUEUED locally but not
      //     yet drained (prediction has not advanced yet, so it still agrees with authority).
      //     Polling alone can return inside that window and let the step land during the
      //     frozen window — the same false red, one frame narrower. A full STEP_MS slot is
      //     longer than that window by construction.
      //  2. THEN poll for convergence, generously. This is the exact "nothing is in flight
      //     and prediction has settled" condition, so the 700ms frozen window below starts
      //     only once the pipeline is genuinely quiet, however slow the runner is.
      //
      // The poll timeout is swallowed ON PURPOSE: in the mutant world the client keeps
      // SENDING under the overlay, so prediction never settles and the poll would expire.
      // Falling through hands the diagnosis to the two assertions below, which name the
      // actual defect (a moved character) instead of reporting an opaque poll timeout.
      await page.waitForTimeout(stepMs);
      await page
        .waitForFunction(
          () => {
            const g = (window as unknown as { __game: () => Snap }).__game();
            const a = g.ownAuthTile;
            const q = g.ownPredictedTile;
            return a !== null && q !== null && a.x === q.x && a.y === q.y;
          },
          null,
          { timeout: 3_000 },
        )
        .catch(() => undefined);
      const t2 = await tile(page);
      expect(
        Math.abs(t2.x - t1.x),
        'at most ONE already-in-flight step may drain after the overlay opens (the nh2/ADR-0148 ' +
          'gate keeps exactly one step outstanding). More than one means the client kept SENDING ' +
          'under the overlay',
      ).toBeLessThanOrEqual(1);
      expect(t2.y, 'the character must stay in the y=1 corridor').toBe(CORRIDOR_Y);
      expect(
        t2.x,
        'the character must still have east clearance for the kill: a mutant that walks under ' +
          'the overlay needs somewhere to walk, or "frozen" would be indistinguishable from ' +
          '"blocked by the x=9 wall"',
      ).toBeLessThanOrEqual(6);

      await page.waitForTimeout(700); // > 3 cadence slots: a walking mutant travels 3 tiles
      const t3 = await tile(page);
      expect(
        t3,
        'FROZEN: with an overlay visible nothing may walk, so the character must not have moved ' +
          'at all across 700ms. A whole-gate `|| true` fold (or any overlay term dropped from ' +
          'the guard) walks here',
      ).toEqual(t2);

      // Close the box. The ArrowRight key is STILL physically down: the hold must not resume.
      await page.keyboard.press('KeyB');
      await expect(overlay, 'the box overlay must actually be CLOSED').toBeHidden({
        timeout: 3_000,
      });
      // Settle, then take the baseline AFTER convergence. The poll is swallowed on purpose: in
      // the defect world the character is already walking again and never settles, so falling
      // through hands the diagnosis to the precise assertion below.
      await settle(page, 100);
      const baseline = await tile(page);
      await page.waitForTimeout(700); // > 3 cadence slots: a resumed walk travels 3 tiles
      const afterClose = await tile(page);
      expect(
        afterClose.x,
        'NO WALK ON CLOSE (the CTL2.5 kill): ArrowRight was held when the box opened and is ' +
          'still down, but opening a frame clears the held set, so closing it must not resume ' +
          'the walk. Moving here means the push did not clear `held` (B14: KeyB never did on ' +
          'master). It also reds if the box open left the hold alive in any other way',
      ).toBe(baseline.x);
      expect(afterClose.y, 'the character must stay in the y=1 corridor').toBe(CORRIDOR_Y);

      // Anti-vacuity: pressed AGAIN, the same key walks. The key is released first because a
      // second keydown without a keyup is an auto-repeat (`repeat: true`) and is ignored.
      await page.keyboard.up('ArrowRight');
      await page.keyboard.down('ArrowRight');
      await page.waitForTimeout(600);
      const walked = await tile(page);
      expect(
        walked.x,
        'ANTI-VACUITY: a fresh ArrowRight press must walk east. If it does not, the "no walk ' +
          'on close" assertion above passed on a world that cannot walk, and proves nothing',
      ).toBeGreaterThan(afterClose.x);
      expect(walked.y, 'the walk must stay in the y=1 corridor').toBe(CORRIDOR_Y);

      await page.keyboard.up('ArrowRight');
      await converged(page);
    });

    // -------------------------------------------------------------------------------
    // D — the send-budget tooth
    // -------------------------------------------------------------------------------
    test('D: a sustained 1s hold stays inside the send budget and is NEVER rejected (kills the narrow `&& true ||` outstandingSteps mutant)', async () => {
      // ★ WHY A COUNTER AND NOT TILES (the whole reason these fields exist): ADR-0148
      // MEASURED the broken-gate world at UNCHANGED 5.00 tiles/s. The server paces travel
      // at one step per STEP_MS no matter how fast the client sends, so a
      // client re-issuing every frame the local queue is empty (~60+/s at 60fps) travels at
      // exactly the same speed as a correctly gated one. Tile assertions are structurally
      // blind to it; a send-budget observable is the minimal sufficient instrument.
      //
      // THE BUDGET: a gated 1s hold issues ~1 first step + ~5 continuations = ~6 sends. 12 is
      // 2x headroom for jitter and the reconcile-divergence emitter, and still ~5x below the
      // storm the narrow mutant produces. `ΔmoveRejectCount === 0` is the healthy-contract
      // half: a client that only sends when the server owes nothing is NEVER queue-full
      // rejected, so any rejection at all means the gate is leaking.
      await recenter(page, 1);
      const g0 = await snap(page);
      expect(
        typeof g0.moveSendCount,
        'window.__game() must expose a numeric `moveSendCount` (ADR-0187 (b)) — RED TODAY: the ' +
          'field does not exist, so this reads `undefined`. Without it nothing at runtime can ' +
          'distinguish a gated continuation loop from the ADR-0148 reject storm',
      ).toBe('number');
      expect(
        typeof g0.moveRejectCount,
        'window.__game() must expose a numeric `moveRejectCount` (ADR-0187 (b)) — RED TODAY: the ' +
          'field does not exist',
      ).toBe('number');
      const send0 = g0.moveSendCount ?? Number.NaN;
      const reject0 = g0.moveRejectCount ?? Number.NaN;

      const t0 = await corridorEastWest(page, 1, 8);
      await page.keyboard.down('ArrowRight');
      await page.waitForTimeout(1_000);
      await page.keyboard.up('ArrowRight');
      await settle(page, 600);

      const g1 = await snap(page);
      const t1 = g1.ownAuthTile;
      if (t1 === null) throw new Error('own authoritative tile went null mid-scenario');
      expect(
        t1.x - t0.x,
        'ANTI-VACUITY: a 1s hold must actually WALK (>= 3 tiles at a 200ms cadence). If the ' +
          'character barely moved, the send-budget assertion below is satisfied by a client that ' +
          'is simply broken, not by a correctly gated one',
      ).toBeGreaterThanOrEqual(3);
      expect(t1.y, 'the held walk must stay in the y=1 corridor').toBe(CORRIDOR_Y);

      const sendDelta = (g1.moveSendCount ?? Number.NaN) - send0;
      const rejectDelta = (g1.moveRejectCount ?? Number.NaN) - reject0;
      expect(
        sendDelta,
        `a gated 1s hold issues ~6 movement intents (1 first step + ~5 continuations); observed ` +
          `${sendDelta}. A continuation guard that re-issues on every frame the LOCAL queue is ` +
          'empty (the narrow `outstandingSteps === 0 && true || !anyOverlayVisible()` mutant — ' +
          'which survives every source scan AND scenarios A-C) floods to 60+/s while travelling ' +
          'at the identical 5.00 tiles/s. 12 is 2x headroom over the gated cadence and ~5x below ' +
          'the storm',
      ).toBeLessThanOrEqual(12);
      expect(
        rejectDelta,
        'a gate-respecting client is NEVER queue-full rejected: it only sends while the server ' +
          'owes nothing, so the server can always accept. Any rejection during an ordinary hold ' +
          'means the client is over-sending — the same leak the budget above bounds, observed ' +
          'from the server side',
      ).toBe(0);
    });

    // -------------------------------------------------------------------------------
    // E — ctl-1 CTL1.2: two keys of one direction are refcounted (the W/ArrowUp defect)
    // -------------------------------------------------------------------------------
    test('E (ctl-1): holding one key of a direction while pressing and releasing its alias keeps the character walking', async () => {
      // The defect is direction-agnostic (main.ts keyed the release by direction, so letting
      // go of ANY alias stopped the walk). It is driven here on the East pair, KeyD +
      // ArrowRight, because this suite's measured world is the y=1 east/west corridor; the
      // W/ArrowUp pair has the same two-aliases-one-direction shape and the unit suites
      // (router.test.ts, main.input.test.ts) drive North itself.
      // WRONG IMPL KILLED: a release keyed by direction (the alias keyup stops the walk after
      // the first tile), and a refcount that never reaches zero (the walk would not stop when
      // the held key is finally released).
      await recenter(page, 1);
      const t0 = await corridorEastWest(page, 1, 8);

      await page.keyboard.down('KeyD');
      await page.waitForTimeout(100); // inside the tap band: the hold is not yet committed
      await page.keyboard.down('ArrowRight'); // the alias of a held direction
      await page.waitForTimeout(50);
      await page.keyboard.up('ArrowRight'); // letting go of the alias must NOT stop the walk
      await page.waitForTimeout(850);
      const walking = await tile(page);
      expect(
        walking.x - t0.x,
        'KeyD is still held after the alias was released: the character must keep walking (>= 3 ' +
          'tiles in a second, as scenario D measures). A single tile means the alias keyup ' +
          'released the whole direction',
      ).toBeGreaterThanOrEqual(3);
      expect(walking.y, 'the walk stays in the y=1 corridor').toBe(CORRIDOR_Y);

      // The last holder's release ends the walk: the character settles and stays put.
      await page.keyboard.up('KeyD');
      await settle(page, 600);
      const stopped = await tile(page);
      await page.waitForTimeout(600);
      expect(await tile(page), 'KeyD released: the character must stand still').toEqual(stopped);
    });

    // -------------------------------------------------------------------------------
    // F — ctl-1 CTL1.3: a Ctrl chord belongs to the browser
    // -------------------------------------------------------------------------------
    test('F (ctl-1): Ctrl+P is not prevented and opens no PvP overlay, while bare P still does', async () => {
      // WRONG IMPL KILLED: a keydown handler with no modifier check (Ctrl+P opens the PvP
      // overlay and swallows the browser's print dialog, r2-035).
      const overlay = page.locator('#pvp-challenge-overlay');
      await expect(overlay, 'precondition: the PvP overlay starts hidden').toBeHidden();

      const prevented = await page.evaluate(() => {
        const event = new KeyboardEvent('keydown', {
          code: 'KeyP',
          key: 'p',
          ctrlKey: true,
          bubbles: true,
          cancelable: true,
        });
        document.body.dispatchEvent(event);
        return event.defaultPrevented;
      });
      expect(prevented, 'Ctrl+P must reach the browser untouched').toBe(false);
      await page.waitForTimeout(300);
      await expect(overlay, 'Ctrl+P must not open PvP').toBeHidden();

      // Control: the bare key opens the overlay in this very page state, then closes it.
      await page.keyboard.press('KeyP');
      await expect(
        overlay,
        'bare P must open PvP (the chord check is not a dead hotkey)',
      ).toBeVisible({ timeout: 3_000 });
      await page.keyboard.press('KeyP');
      await expect(overlay).toBeHidden({ timeout: 3_000 });
    });

    // -------------------------------------------------------------------------------
    // G — the row that moves the character carries its queue and its ack
    // -------------------------------------------------------------------------------
    // LAST on purpose: it ends in zone 1, and every scenario above measures in zone 0.
    test('G: across a held walk and a warp, every position the own row shows arrives with the drained queue and the ack of the step that made it', async () => {
      // The server publishes position, remaining queue and accepted seq in ONE character
      // row write. A write split in two would show the client an in-between row:
      // the new tile with the drained step still queued (it is replayed on top of itself:
      // a one-tile overshoot and pull-back), or the ack ahead of the tile. An in-page
      // recorder reads the own row once per animation frame, which is finer than the
      // server's write cadence, and keeps every distinct state it sees.
      //
      // The path: (1,1) south down the zone-0 x=1 column to (1,5), the warp tile to zone 1.
      await recenter(page, 1, 'South');
      const start = await snap(page);
      expect(start.map.zone_id, 'precondition: the walk starts in zone 0').toBe(0);
      for (let y = CORRIDOR_Y; y <= 5; y += 1) {
        const i = y * start.map.width + 1;
        if (start.map.walkable[i] !== true || start.map.grass[i] === true) {
          throw new Error(
            `scenario G precondition: (1, ${y}) must be walkable and grass-free in the live ` +
              'zone-0 map; the column this scenario walks to the warp no longer exists',
          );
        }
      }

      await page.evaluate(() => {
        interface Sync {
          zoneId: number;
          moveQueue: unknown[];
          ackedSeq: string;
        }
        interface G {
          ownAuthTile: { x: number; y: number } | null;
          ownSync: Sync | null;
        }
        const w = window as unknown as {
          __game: () => G;
          __ownRowLog: OwnRowObs[];
          __ownRowRec: boolean;
        };
        w.__ownRowLog = [];
        w.__ownRowRec = true;
        const sample = (): void => {
          if (!w.__ownRowRec) return;
          const g = w.__game();
          if (g.ownAuthTile !== null && g.ownSync !== null) {
            const obs: OwnRowObs = {
              zone: g.ownSync.zoneId,
              x: g.ownAuthTile.x,
              y: g.ownAuthTile.y,
              queued: g.ownSync.moveQueue.length,
              ack: Number(g.ownSync.ackedSeq),
            };
            const last = w.__ownRowLog[w.__ownRowLog.length - 1];
            if (
              last === undefined ||
              last.zone !== obs.zone ||
              last.x !== obs.x ||
              last.y !== obs.y ||
              last.queued !== obs.queued ||
              last.ack !== obs.ack
            ) {
              w.__ownRowLog.push(obs);
            }
          }
          requestAnimationFrame(sample);
        };
        requestAnimationFrame(sample);
      });

      // The held walk: down the column until the authoritative tile is two short of the warp.
      await page.keyboard.down('ArrowDown');
      await page.waitForFunction(
        () => ((window as unknown as { __game: () => Snap }).__game().ownAuthTile?.y ?? 0) >= 3,
        null,
        { timeout: 10_000 },
      );
      await page.keyboard.up('ArrowDown');
      await settle(page, 400);
      // The warp: single taps until the zone flips (the hold above stops on y=3, 4 or 5).
      for (let tap = 0; tap < 4 && (await snap(page)).map.zone_id === 0; tap += 1) {
        await page.keyboard.down('ArrowDown');
        await page.waitForTimeout(90);
        await page.keyboard.up('ArrowDown');
        await settle(page, 400);
      }
      const end = await snap(page);
      expect(end.map.zone_id, 'the walk must end through the warp, in zone 1').toBe(1);

      const log = await page.evaluate(() => {
        const w = window as unknown as { __ownRowLog: OwnRowObs[]; __ownRowRec: boolean };
        w.__ownRowRec = false;
        return w.__ownRowLog.slice();
      });
      const trail = log
        .map((o) => `z${o.zone}(${o.x},${o.y}) q${o.queued} ack${o.ack}`)
        .join(' → ');

      let moves = 0;
      let warps = 0;
      let acks = 0;
      for (let i = 1; i < log.length; i += 1) {
        const prev = log[i - 1];
        const cur = log[i];
        const moved = cur.zone !== prev.zone || cur.x !== prev.x || cur.y !== prev.y;
        if (cur.ack > prev.ack) acks += 1;
        if (!moved) continue;
        moves += 1;
        if (cur.zone !== prev.zone) warps += 1;
        expect(
          cur.queued,
          `the row that shows z${cur.zone}(${cur.x},${cur.y}) must not still queue the step ` +
            `that was drained to get there. Trail: ${trail}`,
        ).toBe(0);
        expect(
          cur.ack,
          `the row that shows z${cur.zone}(${cur.x},${cur.y}) must carry the ack of the input ` +
            `that moved the character there, above the previous row's ${prev.ack}. A tile that ` +
            `arrives without its ack means the position and the ack were written apart. ` +
            `Trail: ${trail}`,
        ).toBeGreaterThan(prev.ack);
      }
      expect(
        moves,
        `ANTI-VACUITY: the recorder must have seen the walk (4 tiles: three down the column ` +
          `and the warp). Trail: ${trail}`,
      ).toBeGreaterThanOrEqual(4);
      expect(warps, `exactly one zone change was recorded. Trail: ${trail}`).toBe(1);
      expect(
        acks,
        `every ack arrived on a row that moved the character: an ack that advances on a row ` +
          `of its own was published apart from its step. Trail: ${trail}`,
      ).toBe(moves);
      const last = log[log.length - 1];
      expect(
        { zone: last.zone, x: last.x, y: last.y },
        `the last recorded row is the warp landing. Trail: ${trail}`,
      ).toEqual({ zone: 1, x: 1, y: 5 });
    });
  });
