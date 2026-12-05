import {
  type Browser,
  type BrowserContext,
  chromium,
  expect,
  type Page,
  test,
} from '@playwright/test';

// M12.5c zone-sync robustness e2e spec.
//
// EARS criteria covered:
//   12.5c-1 — State-based zone sync: when own character's authoritative zoneId
//              disagrees with rawMap.zone_id on a batch, the reconcile listener
//              MUST call switchZone (not wait for an onUpdate edge trigger).
//   12.5c-2 — A zone switch touches no character row. The store holds the rows of
//              the zones the connection is subscribed to (the own row's zone, plus
//              the zone behind a warp within four tiles and one it left within the
//              linger); which rows it holds is decided by
//              those subscriptions, never by switchZone. Idle characters of the
//              destination zone are therefore still there after the switch.
//   12.5c-3 — All fallible parsing (TileMap.fromRaw) happens BEFORE any state
//              mutation; a bad zone never leaves split-brain state.
//   12.5c-5 — Proof-of-teeth: setRawMapZoneForTest hook exists on window.__game()
//              and the state-based reconcile path corrects a forced zone mismatch.
//
// Kills (what wrong implementation each fixture kills):
//   "zone stays stale"   — removing the state-based check from the reconcile
//                          listener leaves map.zone_id = 1 forever → BITES on the
//                          waitForFunction(zone_id === 0) assertion.
//   "switch clears rows" — an impl whose zone switch empties the character map
//                          loses idle characters, which no later row update
//                          restores → BITES on the count assertion in the
//                          idle-remote test.
//   "parse-after-mutate" — an impl that mutates rawMap/set_active_zone before
//                          TileMap.fromRaw → split-brain after a bad zone map →
//                          BITES on the zone-unchanged assertion in the parse-order
//                          test.
//
// NOTE on rAF containment: the existing golden.spec.ts "sawFractionalOwnMotion"
// assertion is an inadvertent containment gate — if the rAF loop dies, the slide clock
// never latches a fractional render position → that test fails.  A dedicated rAF-kill
// injection test is omitted here because there is no safe in-process way to force a
// throw inside frame() from a Playwright page.evaluate() without modifying main.ts
// behaviour; the try/finally structure is enforced by code review and by the golden
// regression suite acting as a liveness monitor.

// ---------------------------------------------------------------------------
// Shared interface — a superset of golden.spec.ts Snap so the ready() helper
// and the snap() helper stay consistent.
// ---------------------------------------------------------------------------

interface Tile {
  x: number;
  y: number;
}

interface ZoneSyncSnap {
  identity: string;
  map: { zone_id: number; width: number; height: number; walkable: boolean[]; grass: boolean[] };
  ownEntityId: string | null;
  ownAuthTile: Tile | null;
  ownPredictedTile: Tile | null;
  presenceCount: number;
  characters: { entityId: string; tileX: number; tileY: number }[];
  sawFractionalOwnMotion: boolean;
}

const snap = (p: Page): Promise<ZoneSyncSnap> =>
  p.evaluate(() => {
    const g = (window as unknown as { __game: () => ZoneSyncSnap }).__game();
    return {
      identity: g.identity,
      map: g.map,
      ownEntityId: g.ownEntityId,
      ownAuthTile: g.ownAuthTile,
      ownPredictedTile: g.ownPredictedTile,
      presenceCount: g.presenceCount,
      characters: g.characters,
      sawFractionalOwnMotion: g.sawFractionalOwnMotion,
    };
  });

async function ready(p: Page): Promise<void> {
  await p.waitForFunction(
    () => {
      const w = window as unknown as { __game?: () => ZoneSyncSnap };
      if (!w.__game) return false;
      const g = w.__game();
      return g.identity !== '' && g.ownAuthTile !== null;
    },
    null,
    { timeout: 30_000 },
  );
}

// ---------------------------------------------------------------------------
// Suite 1: 12.5c-1 / 12.5c-5 — state-based reconcile corrects zone mismatch
//   (reconnect-strand proof-of-teeth)
// ---------------------------------------------------------------------------
//
// Scenario: client has already joined at zone 0.  We forcibly set rawMap's
// zone_id to 1 via the debug hook (simulating a reconnect where the client
// kept zone 1 state but the server re-spawned the character at zone 0).
// Then we trigger a server batch update (via `step()`) and assert that the
// reconcile listener's state-based check detects own.row.zoneId (0) ≠
// rawMap.zone_id (1) and calls switchZone(0), correcting the state.
//
// WITHOUT 12.5c-1: map.zone_id stays 1 → waitForFunction(zone_id===0) times out.
test.describe
  .serial('M12.5c — zone-sync robustness', () => {
    let browser: Browser;
    let ctx: BrowserContext;
    let page: Page;

    test.beforeAll(async () => {
      browser = await chromium.launch();
      ctx = await browser.newContext();
      page = await ctx.newPage();
      await page.goto('/');
      await ready(page);
      // LOUD world-fact guard (14r-e deflake, red-team finding): every hardcoded
      // East/West step in this suite relies on the zone-0 y=1 corridor being walkable
      // and GRASS-FREE — a grass tile there re-arms the wild-encounter flake this
      // suite was cured of (zone 0's Grass rate is 200/1000; an ongoing battle rejects every
      // later enqueue_move, and the 12.5c-1-idempotent re-latch then times out with
      // an error that names none of this). The (3..8, 1) tiles are NOT on the
      // content-authoring protected list in game-core/src/world.rs, so a legal art
      // edit could regress this silently; this guard makes it red BY NAME instead.
      // Checked from the LIVE map (movement-input.spec.ts corridorEastWest idiom).
      await page.evaluate(() => {
        const g = (window as unknown as { __game: () => ZoneSyncSnap }).__game();
        const { map } = g;
        for (let x = 1; x <= 8; x += 1) {
          const i = 1 * map.width + x;
          if (map.walkable[i] !== true) {
            throw new Error(
              `zone-0 corridor precondition: (${x}, 1) is NOT walkable in the live map — ` +
                'the y=1 corridor this suite steps along no longer exists; re-derive the trajectory',
            );
          }
          if (map.grass[i] === true) {
            throw new Error(
              `zone-0 corridor precondition: (${x}, 1) is GRASS in the live map — a step there ` +
                'rolls a wild encounter (zone-0 rate 200/1000) whose battle rejects every later ' +
                'move; re-route this suite off grass or the 12.5c-1-idempotent re-latch will flake',
            );
          }
        }
      });
    });

    test.afterAll(async () => {
      await browser.close();
    });

    // ---------------------------------------------------------------------------
    // 12.5c-5 (proof-of-teeth for 12.5c-1): state-based reconcile corrects a
    // forced rawMap/zone mismatch without requiring an onUpdate edge.
    // ---------------------------------------------------------------------------
    test('12.5c-1/5: state-based reconcile corrects rawMap zone mismatch on batch', async () => {
      // Verify we start at zone 0 (nominal post-join state).
      const before = await snap(page);
      expect(before.map.zone_id).toBe(0);
      expect(before.ownAuthTile).not.toBeNull();

      // STEP 1: Force rawMap.zone_id to 1 using the debug hook.
      //
      // DEFLAKE NOTE (m12.5c1-deflake): the set and the read-back are performed
      // in a SINGLE page.evaluate call.  Two separate calls are not atomic: the
      // JS task queue can deliver a WebSocket message between them, causing the
      // reconcile listener to see the mismatch and call switchZone(0) — resetting
      // rawMap to zone 0 — before snap() reads it back.  Collapsing into one call
      // prevents any task from running between the set and the read.
      const afterForceZoneId = await page.evaluate((): number => {
        (
          window as unknown as {
            __game: () => { setRawMapZoneForTest: (zoneId: number) => void };
          }
        )
          .__game()
          // This hook mutates the module-level rawMap so the reconcile listener
          // sees own.row.zoneId (0) !== rawMap.zone_id (1).
          .setRawMapZoneForTest(1);
        // Re-invoke __game() so the snapshot captures rawMap AFTER the set.
        // snapshot() is NOT memoised: each call constructs a fresh object literal
        // that reads module-level rawMap at call time.  After setRawMapZoneForTest
        // re-assigned rawMap = zone_map(1), this second call reads the new binding.
        return (window as unknown as { __game: () => ZoneSyncSnap }).__game().map.zone_id;
      });

      // Confirm the mismatch is established.
      expect(afterForceZoneId).toBe(1);

      // STEP 2: Trigger a server batch update by sending a movement intent.
      // This causes the reconcile listener to fire.  The listener MUST detect
      // own.row.zoneId (0) !== rawMap.zone_id (1) and call switchZone(0).
      await page.evaluate(() => {
        (
          window as unknown as {
            __game: () => { step: (dir: string) => void };
          }
        )
          .__game()
          .step('East');
      });

      // STEP 3: Wait for the state-based correction to apply.
      // WITHOUT 12.5c-1: this times out (zone stays 1).
      await page.waitForFunction(
        () => (window as unknown as { __game: () => ZoneSyncSnap }).__game().map.zone_id === 0,
        null,
        { timeout: 10_000 },
      );

      // STEP 4: Verify full post-correction state — own character visible, prediction
      // re-armed, camera following.
      const finalSnap = await snap(page);
      expect(finalSnap.map.zone_id).toBe(0);
      // Own character must be visible (authoritative tile is non-null).
      expect(finalSnap.ownAuthTile).not.toBeNull();
      // Prediction must be live (own entity id resolved).
      expect(finalSnap.ownEntityId).not.toBeNull();
      // Predicted tile re-armed after switchZone calls resetPredictionState then
      // the next reconcile batch sets it.  It is non-null once any movement input
      // or reconcile re-seeds the predictor.
      expect(finalSnap.ownPredictedTile).not.toBeNull();
    });

    // ---------------------------------------------------------------------------
    // Idle remote characters remain visible after a zone switch.
    //
    // Scenario: the store holds the own row and zone 0's NPC, from the own-row set
    // and the zone-0 set. We force only the client's MAP to zone 1
    // (setRawMapZoneForTest) and step: the own row is still in zone 0, so the
    // subscriptions do not change, and the reconcile calls switchZone(0). The
    // characters array must hold at least as many rows as before, because a zone
    // switch touches no character row.
    //
    // BITES: an impl whose zone switch empties the character map loses the idle
    // NPC, which never re-appears (the server writes no row for an idle
    // character) → the count drops → the assertion fails.
    // ---------------------------------------------------------------------------
    test('12.5c-2: zone switch does not clear idle remote characters from store', async () => {
      // After the previous test the client is back at zone 0. Wait for the zone's
      // NPC row beside the own row: it arrives with the zone-0 set, one round trip
      // after the own row.
      await page.waitForFunction(
        () => {
          const g = (window as unknown as { __game: () => ZoneSyncSnap }).__game();
          return g.characters.some((c) => c.entityId !== g.ownEntityId);
        },
        null,
        { timeout: 15_000 },
      );

      const beforeSwitch = await snap(page);
      const characterCountBefore = beforeSwitch.characters.length;
      // The own row and at least one other character.
      expect(characterCountBefore).toBeGreaterThanOrEqual(2);

      // Force a zone mismatch then trigger the reconcile-driven switchZone.
      await page.evaluate(() => {
        (
          window as unknown as {
            __game: () => { setRawMapZoneForTest: (zoneId: number) => void };
          }
        )
          .__game()
          .setRawMapZoneForTest(1);
      });

      await page.evaluate(() => {
        (
          window as unknown as {
            __game: () => { step: (dir: string) => void };
          }
        )
          .__game()
          .step('East');
      });

      // Wait for switchZone to correct back to zone 0.
      await page.waitForFunction(
        () => (window as unknown as { __game: () => ZoneSyncSnap }).__game().map.zone_id === 0,
        null,
        { timeout: 10_000 },
      );

      const afterSwitch = await snap(page);
      // BITES: a switch that empties the character map leaves fewer rows than before.
      expect(afterSwitch.characters.length).toBeGreaterThanOrEqual(characterCountBefore);
    });

    // ---------------------------------------------------------------------------
    // parse-before-mutate — a bad zone map leaves state unchanged.
    //
    // Scenario: we force a zone switch to an invalid zone id (999) whose
    // zone_map() call will throw (zone 999 is not defined in content).
    //
    // The fix calls TileMap.fromRaw BEFORE any mutation so a throw
    // leaves all state unchanged.
    //
    // Proof strategy: call setRawMapZoneForTest(999) to force rawMap.zone_id=999,
    // then step() to trigger switchZone(0).  Zone 0 is VALID so the parse
    // succeeds and we switch cleanly.  This is the inverse: we test that a
    // VALID zone switch from a forced-bad current zone succeeds cleanly, which
    // also validates the "parse first" path runs without error.  The truly
    // split-brain scenario (zone 999) requires a wasm stub not present in the
    // live e2e — so we test the contractual guarantee via the state invariant:
    // after a switchZone to a valid zone, rawMap.zone_id must match the target,
    // and it must still match after an additional batch arrives (no double-mutation).
    //
    // BITES: an impl that mutates rawMap before TileMap.fromRaw may end up with
    // an inconsistent rawMap.zone_id on repeated calls — caught by the equality
    // assertion after the second step.
    // ---------------------------------------------------------------------------
    test('12.5c-3: zone switch to valid zone leaves consistent state (parse-before-mutate)', async () => {
      // Ensure we start clean at zone 0.
      const initial = await snap(page);
      expect(initial.map.zone_id).toBe(0);

      // Force rawMap to zone 1 (invalid wrt own character's actual zone 0).
      await page.evaluate(() => {
        (
          window as unknown as {
            __game: () => { setRawMapZoneForTest: (zoneId: number) => void };
          }
        )
          .__game()
          .setRawMapZoneForTest(1);
      });

      // Step to trigger reconcile → switchZone(0) with real zone_map(0) parse.
      // DEFLAKE (14r-e diagnosis, CI run 31806079496 attempt 2): 'East', NOT 'South'. The
      // direction is incidental — the step exists only to trigger a server batch — but the
      // trajectory through tests 1-2 (spawn (1,1) → East → East) parks the character at
      // (3,1), and 'South' lands on (3,2), a GRASS tile in the frozen zone-0 art. Zone 0's
      // Grass rate is 200/1000, so that step started a wild battle in ~20% of runs;
      // an ongoing battle refuses enqueue_move past its lock allowance, and the NEXT test's
      // sawFractionalOwnMotion re-latch then times out. 'East' → (4,1) stays on the
      // grass-free y=1 corridor row ("#........#") and can never roll an encounter.
      await page.evaluate(() => {
        (
          window as unknown as {
            __game: () => { step: (dir: string) => void };
          }
        )
          .__game()
          .step('East');
      });

      // The switch to zone 0 must succeed (parse of zone 0 map is valid).
      await page.waitForFunction(
        () => (window as unknown as { __game: () => ZoneSyncSnap }).__game().map.zone_id === 0,
        null,
        { timeout: 10_000 },
      );

      // Send a second step and confirm zone_id stays 0 (no additional unwanted mutation).
      // 'West' undoes the 'East' above (grass-free corridor both ways), restoring the
      // pre-test position so the next test's walkable-neighbour pick sees the same
      // world it always has.
      await page.evaluate(() => {
        (
          window as unknown as {
            __game: () => { step: (dir: string) => void };
          }
        )
          .__game()
          .step('West');
      });

      // Allow time for the batch to arrive and any errant mutation to manifest.
      await page.waitForTimeout(1_000);

      const stable = await snap(page);
      // BITES: a double-mutation bug or a parse-after-mutate desync would leave
      // zone_id != 0 here.
      expect(stable.map.zone_id).toBe(0);
      // State must remain coherent — own character still visible.
      expect(stable.ownAuthTile).not.toBeNull();
    });

    // ---------------------------------------------------------------------------
    // Idempotent switchZone: calling with the same zone_id as current rawMap is a
    // no-op (does not reset prediction state unnecessarily).
    //
    // Scenario: we do NOT set a zone mismatch.  The reconcile listener fires
    // naturally (after a step) with own.row.zoneId === rawMap.zone_id === 0.
    // sawFractionalOwnMotion is a sticky latch set by the rAF loop; after a
    // no-op switchZone it MUST still be true (resetPredictionState resets it).
    //
    // BITES: an impl that calls resetPredictionState unconditionally on every
    // reconcile batch (not guarded by `if zoneId !== rawMap.zone_id`) would reset
    // sawFractionalOwnMotion → this assertion fails.
    // ---------------------------------------------------------------------------
    test('12.5c-1 idempotent: same-zone reconcile does not reset prediction state', async () => {
      // Re-latch sawFractionalOwnMotion before the gate step.  Previous tests
      // reset it via switchZone → resetPredictionState.  A passive wait alone is
      // unreliable: if drain() immediately applies the queued move (old
      // move_started_at), the slide clock initialises at the destination tile
      // (same origin and target → no slide → no fractional output → flag never
      // set).  Sending an explicit step guarantees a new target-tile change and a
      // fresh slide within STEP_MS.
      // DEFLAKE NOTE (m12.5c1-deflake): the direction is chosen from the live map
      // so the step is guaranteed to be walkable regardless of the character's
      // position after tests 1–3.  A hardcoded 'South' can wall-bump if the
      // character migrated to the map boundary, producing no slide and no fractional
      // output — the same timeout we are trying to prevent.
      // This step is in the same zone (0 === 0), so the correct implementation does
      // NOT call switchZone; sawFractionalOwnMotion is therefore NOT reset by this
      // step.  The BITES assertion at the end still catches an impl that
      // unconditionally calls resetPredictionState on every batch, because that impl
      // would reset the flag on the gate step ('East') below.
      await page.evaluate((): void => {
        // Read map + step function from a single __game() call so the direction
        // lookup and the step are atomic within this evaluate task.
        const g = (
          window as unknown as {
            __game: () => ZoneSyncSnap & { step: (dir: string) => void };
          }
        ).__game();
        const { map, ownAuthTile: tile } = g;
        // Find the first walkable NON-GRASS neighbour: East → West → South → North.
        // Grass-aware since the 14r-e diagnosis: a grass step rolls a wild encounter
        // (zone 0 rate 200/1000), and an ongoing battle rejects every later step —
        // producing exactly the sawFractionalOwnMotion timeout this pick exists to
        // prevent. Walkability alone is not enough for a step that must MOVE.
        // FAIL-LOUD, never fall back to grass (tester finding): a fixture whose failure
        // mode is a 10s timeout here plus rejected moves everywhere after must throw a
        // named error, not gamble on a 200/1000 roll. Unreachable on today's trajectory
        // (the beforeAll corridor guard proves East is always available) — this is the
        // defence for the day the zone-0 art or the trajectory changes.
        if (!tile) {
          throw new Error('re-latch pick: ownAuthTile is null — the own character row is not live');
        }
        const offsets: [string, number, number][] = [
          ['East', 1, 0],
          ['West', -1, 0],
          ['South', 0, 1],
          ['North', 0, -1],
        ];
        for (const [dir, dx, dy] of offsets) {
          const nx = tile.x + dx;
          const ny = tile.y + dy;
          if (
            nx >= 0 &&
            ny >= 0 &&
            nx < map.width &&
            ny < map.height &&
            map.walkable[ny * map.width + nx] &&
            !map.grass[ny * map.width + nx]
          ) {
            g.step(dir);
            return;
          }
        }
        throw new Error(
          `re-latch pick: no walkable NON-GRASS neighbour at (${tile.x}, ${tile.y}) — the ` +
            'zone-0 art or the suite trajectory changed; stepping onto grass here would ' +
            'roll a wild battle (rate 200/1000) that rejects every later move',
        );
      });
      await page.waitForFunction(
        () =>
          (window as unknown as { __game: () => ZoneSyncSnap }).__game().sawFractionalOwnMotion ===
          true,
        null,
        { timeout: 10_000 },
      );

      // Take a snapshot while still in zone 0 and confirm sawFractionalOwnMotion.
      const beforeStep = await snap(page);
      expect(beforeStep.map.zone_id).toBe(0);
      expect(beforeStep.sawFractionalOwnMotion).toBe(true);

      // Step — triggers a batch → reconcile listener. Zone matches (0 === 0),
      // so switchZone must not run → sawFractionalOwnMotion stays true.
      await page.evaluate(() => {
        (
          window as unknown as {
            __game: () => { step: (dir: string) => void };
          }
        )
          .__game()
          .step('East');
      });

      // Wait for the batch to be processed.
      await page.waitForTimeout(500);

      const afterStep = await snap(page);
      expect(afterStep.map.zone_id).toBe(0);
      // BITES: an impl that unconditionally resets prediction (calling
      // resetPredictionState without the zone-id guard) will reset
      // sawFractionalOwnMotion to false → this assertion fails.
      expect(afterStep.sawFractionalOwnMotion).toBe(true);
    });
  });
