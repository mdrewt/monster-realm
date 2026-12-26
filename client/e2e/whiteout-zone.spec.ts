import {
  type Browser,
  type BrowserContext,
  chromium,
  expect,
  type Page,
  test,
} from '@playwright/test';
import type { Stack } from '../src/ui/contextStack';
import { t, tf } from '../src/ui/i18n/resolver';
import {
  awaitTacticalActive,
  closeAll,
  type Dir,
  draftMoveToward,
  endTurn,
  fleeByButtons,
  OWN_TURN_WAIT_MS,
  openMenu,
  RESULTS_ADVANCE_MS,
  RESULTS_SHOW_MS,
  readOwnMonsters,
  readTactics,
  readWorld,
  sides,
  TACTICS,
  type TacticsSnap,
  type Tile,
  throughResults,
  tileDistance,
  turnKey,
  waitOwnTurnOrEnd,
  walkPath,
  walkTo,
} from './controls';
import { ownerSql, sqlRows } from './stdb';

// whiteout-zone.spec.ts: a wild battle lost in zone 1. The whiteout puts the player on the healer's
// tile in zone 0, and the lost battle's results stay on screen across that zone change until they
// are continued (wr261225-c.1), and they say that the player whited out and where the party was
// healed (wr261225-d.1). Once continued, a later zone change does not bring them back
// (wr261225-c.3).
//
// ROUTE. Zone 0's column x=1 to its warp (1,5), which lands on zone 1's (1,5); up column x=1 to
// (1,2); the grass shuttle (1,2)<->(2,2). After the whiteout, from the healer (8,3) by grass-free
// tiles back to zone 0's warp.
//
// SEEDING (owner SQL). The starter's current HP is set to 1 in zone 1 before each hunt. The player
// never attacks: each own turn steps next to the wild and ends. A hit that would faint a unit that
// has not acted yet leaves it on 1 HP (First-Stand), so one early hit may not be the last.
//
// BUDGETS. An encounter starts when a drawn budget is spent and a short grace, counted down by
// every accepted step, has run out. Only the East step onto (2,2) spends the budget, at a 150 per
// mille rate: the chance that n East steps leave some of it is 0.85^n. MAX_WALK_STEPS = 160 counts
// every step tried, landed or not: 80 pairs of an East and a West step. The grace takes at most the
// last 2 pairs, and the step that opens the battle, tried again after a miss (HUNT_STEP_WAIT_MS),
// one more: P(no encounter) = 0.85^77 ~ 4e-6. A battle the party survives for MAX_OWN_TURNS own
// turns is fled and the grass hunted again, at most MAX_BATTLES battles.
//
// CLEANUP. One browser, one new identity; afterAll closes the browser, on a failed run too. When a
// player's last connection closes, the server ends their running wild battle as fled
// (`resolve_tactical_on_disconnect`) and removes them from the world, so no Ongoing battle and no
// player in the game is left for another spec file to meet.

const SEED_HP = 1;
const WARP: Tile = { x: 1, y: 5 };
/** The one heal location (game-core/content/heal_locations), in zone 0. */
const HEALER: Tile = { x: 8, y: 3 };
/** Zone 0's display name in the shipped content (`game-core/content/zones`). */
const ZONE_0_NAME = 'Verdant Hollow';
/** The floor end of zone 1's grass shuttle; one step East of it is tall grass. */
const SHUTTLE: Tile = { x: 1, y: 2 };
const MAX_WALK_STEPS = 160;
/** How long one hunt step may take to land (200-400 ms when it is sent). A miss is not a failure:
 *  the client does not send a step it predicts to start a battle while the server would date it
 *  too far ahead, and a DEV-hook step held back so is dropped, so the hunt steps again. */
const HUNT_STEP_WAIT_MS = 2_000;
const MAX_BATTLES = 3;
/** Own turns before a battle the party survives is fled: a few to close in, the rest for misses. */
const MAX_OWN_TURNS = 12;
/** How long a committed warp may take to be the drawn zone. */
const ZONE_WAIT_MS = 15_000;
/** The zone tick's share of the results wait: it applies the relocation after the battle's end. */
const RELOCATION_MS = 5_000;
/** State changes the frame recorder keeps; a run crosses a handful. */
const MAX_RUNS = 400;
/** From the healer to zone 0's warp, off the grass at (8,2), (8,4), (7,5) and (8,5). */
const HEALER_TO_WARP: readonly Dir[] = [
  'West',
  'North',
  'North',
  ...Array.from({ length: 6 }, (): Dir => 'West'),
  ...Array.from({ length: 4 }, (): Dir => 'South'),
];

/** Consecutive animation frames that showed the same thing. */
interface FrameRun {
  zone: number;
  results: boolean;
  shell: boolean;
  frames: number;
}
interface GameRead {
  identity: string;
  ownAuthTile: Tile | null;
  ownMonsters: unknown[];
  map: { zone_id: number };
  ongoingBattle: unknown;
  stack: Stack;
  step: (dir: Dir) => void;
}
type Win = Window & {
  __game: () => GameRead;
  __whiteoutRuns?: FrameRun[];
  /** The live recorder's number: starting or stopping one ends the loop before it. */
  __whiteoutRec?: number;
};

async function ready(p: Page): Promise<void> {
  await p.waitForFunction(
    () => {
      const w = window as unknown as Partial<Win>;
      if (!w.__game) return false;
      const g = w.__game();
      return g.identity !== '' && g.ownAuthTile !== null && g.ownMonsters.length > 0;
    },
    null,
    { timeout: 30_000 },
  );
}

/** Records, on every animation frame from now on, the drawn zone and which battle views show. */
const startRecorder = (p: Page): Promise<void> =>
  p.evaluate(
    (a: { results: string; shell: string; max: number }) => {
      const w = window as unknown as Win;
      const id = (w.__whiteoutRec ?? 0) + 1;
      const runs: FrameRun[] = [];
      w.__whiteoutRec = id;
      w.__whiteoutRuns = runs;
      const shown = (sel: string): boolean =>
        (document.querySelector(sel)?.getClientRects().length ?? 0) > 0;
      const sample = (): void => {
        if (w.__whiteoutRec !== id) return;
        const zone = w.__game().map.zone_id;
        const results = shown(a.results);
        const shell = shown(a.shell);
        const last = runs[runs.length - 1];
        if (
          last !== undefined &&
          last.zone === zone &&
          last.results === results &&
          last.shell === shell
        ) {
          last.frames += 1;
        } else {
          if (runs.length >= a.max) return;
          runs.push({ zone, results, shell, frames: 1 });
        }
        requestAnimationFrame(sample);
      };
      sample();
    },
    { results: TACTICS.results, shell: TACTICS.shell, max: MAX_RUNS },
  );

const readRuns = (p: Page): Promise<FrameRun[]> =>
  p.evaluate(() => (window as unknown as Win).__whiteoutRuns ?? []);

const stopRecorder = (p: Page): Promise<FrameRun[]> =>
  p.evaluate(() => {
    const w = window as unknown as Win;
    w.__whiteoutRec = (w.__whiteoutRec ?? 0) + 1;
    return w.__whiteoutRuns ?? [];
  });

/** From zone 0 or 1: the last step onto the warp has landed and `zone` is the drawn zone. */
async function awaitZone(p: Page, zone: number, label: string): Promise<void> {
  await expect
    .poll(
      async () => {
        const w = await readWorld(p);
        return { zone: w.map.zone_id, tile: w.ownAuthTile };
      },
      { message: `${label}: zone ${zone} is drawn, on its (1,5)`, timeout: ZONE_WAIT_MS },
    )
    .toEqual({ zone, tile: WARP });
}

/** Sets the starter's current HP to SEED_HP, and waits for the page to hold it. */
async function seedHp(p: Page, starterId: string, label: string): Promise<void> {
  for (const table of ['monster', 'monster_pub']) {
    ownerSql(`UPDATE ${table} SET current_hp = ${SEED_HP} WHERE monster_id = ${starterId}`, label);
  }
  const row = sqlRows(
    ownerSql(`SELECT monster_id, current_hp FROM monster WHERE monster_id = ${starterId}`, label),
    label,
  ).find((r) => r.monster_id === starterId);
  expect(Number(row?.current_hp), `${label}: the starter row reads back the HP seed`).toBe(SEED_HP);
  await expect
    .poll(
      async () => (await readOwnMonsters(p)).find((m) => m.monsterId === starterId)?.currentHp,
      {
        message: `${label}: the page holds the HP seed`,
        timeout: 15_000,
      },
    )
    .toBe(SEED_HP);
}

/** One hunt step from `from`: East from the shuttle's floor end, else back West. Returns once the
 *  authoritative tile changed or a battle is ongoing, or after HUNT_STEP_WAIT_MS with neither. */
async function huntStep(p: Page, from: Tile): Promise<void> {
  const dir: Dir = from.x <= SHUTTLE.x ? 'East' : 'West';
  await p.evaluate((d) => (window as unknown as Win).__game().step(d), dir);
  await p
    .waitForFunction(
      (f: { x: number; y: number }) => {
        const g = (window as unknown as Win).__game();
        if (g.ongoingBattle !== null) return true;
        const at = g.ownAuthTile;
        return at !== null && (at.x !== f.x || at.y !== f.y);
      },
      { x: from.x, y: from.y },
      { timeout: HUNT_STEP_WAIT_MS },
    )
    .catch(() => undefined); // not sent: the next iteration steps again from the tile it reads
}

/** Walks zone 1's grass shuttle until a wild battle is Active; fails naming MAX_WALK_STEPS. */
async function huntWild(p: Page, label: string): Promise<TacticsSnap> {
  await walkTo(p, SHUTTLE, label);
  for (let i = 0; i < MAX_WALK_STEPS; i += 1) {
    const w = await readWorld(p);
    if (w.battle) break;
    if (w.ownAuthTile === null) throw new Error(`${label}: no authoritative own tile`);
    await huntStep(p, w.ownAuthTile);
  }
  if (!(await readWorld(p)).battle) {
    throw new Error(`${label}: no wild encounter within MAX_WALK_STEPS=${MAX_WALK_STEPS} steps`);
  }
  return awaitTacticalActive(p, label);
}

/** Plays the battle without an attack: each own turn steps toward the wild and ends. Returns the
 *  Finished snapshot, or null once it fled a battle still going after MAX_OWN_TURNS own turns.
 *  Presses nothing once the battle is Finished (a press can dismiss the results). */
async function standNextToTheWild(p: Page): Promise<TacticsSnap | null> {
  let last: string | null = null;
  for (let turn = 0; ; turn += 1) {
    const now = await waitOwnTurnOrEnd(p, last, OWN_TURN_WAIT_MS);
    if (now.phase === 'Finished') return now;
    if (turn >= MAX_OWN_TURNS) {
      await fleeByButtons(p);
      return null;
    }
    last = turnKey(now);
    const { me, enemy: wild } = sides(now);
    await openMenu(p, me);
    if (tileDistance(me, wild) > 1) await draftMoveToward(p, wild);
    await endTurn(p);
  }
}

/** Whether every own unit of a Finished battle fainted: the loss that whites the player out. */
const partyFainted = (end: TacticsSnap): boolean => {
  const mine = end.units.filter((u) => u.mine);
  return mine.length > 0 && mine.every((u) => u.curHp === 0);
};

/** What the page shows now, and what it showed since the recorder started. */
async function lastSeen(p: Page): Promise<string> {
  const now = await p.evaluate(
    (a: { results: string; shell: string }) => {
      const g = (window as unknown as Win).__game();
      const shown = (sel: string): boolean =>
        (document.querySelector(sel)?.getClientRects().length ?? 0) > 0;
      return {
        zone: g.map.zone_id,
        tile: g.ownAuthTile,
        results: shown(a.results),
        shell: shown(a.shell),
        stack: g.stack,
      };
    },
    { results: TACTICS.results, shell: TACTICS.shell },
  );
  return `now ${JSON.stringify(now)}; frames so far ${JSON.stringify(await readRuns(p))}`;
}

/** Waits for ONE moment at which the results panel is on screen, zone 0 is drawn, the character
 *  stands on the healer's tile and the outcome is the top frame over the world. Returns the
 *  panel's title and its whiteout line (null when it has none) at that moment. One in-page read:
 *  the panel is up for seconds only. */
async function resultsOverTheNewZone(
  p: Page,
): Promise<{ readonly title: string; readonly whiteout: string | null }> {
  const timeout = RESULTS_SHOW_MS + RELOCATION_MS;
  const seen = await p
    .waitForFunction(
      (a: { results: string; x: number; y: number }) => {
        const g = (window as unknown as Win).__game();
        const panel = document.querySelector(a.results);
        if (panel === null || panel.getClientRects().length === 0) return null;
        if (g.map.zone_id !== 0) return null;
        const at = g.ownAuthTile;
        if (at === null || at.x !== a.x || at.y !== a.y) return null;
        const top = g.stack[g.stack.length - 1];
        if (g.stack.length !== 2 || g.stack[0].kind !== 'world') return null;
        if (top.kind !== 'screen' || top.id !== 'battleView') return null;
        const title = panel.querySelector('[data-testid="battle-title"]');
        const whiteout = panel.querySelector('[data-line="whiteout"]');
        return {
          title: (title?.textContent ?? '').trim(),
          whiteout: whiteout?.textContent ?? null,
        };
      },
      { results: TACTICS.results, x: HEALER.x, y: HEALER.y },
      { timeout },
    )
    .then((h) => h.jsonValue() as Promise<{ title: string; whiteout: string | null }>)
    .catch(async (err: unknown) => {
      throw new Error(
        `[wr261225-c.1] the lost battle's results panel was never on screen with zone 0 drawn and ` +
          `the character on the healer's tile (${HEALER.x},${HEALER.y}), within ${timeout} ms: ` +
          `${await lastSeen(p)}: ${(err as Error).message}`,
      );
    });
  return seen;
}

test.describe
  .serial('wr261225-c: a whiteout into another zone keeps the lost battle`s results', () => {
    let browser: Browser | undefined;
    let ctx: BrowserContext;
    let page: Page;
    let starterId = '';

    test.beforeAll(async () => {
      browser = await chromium.launch();
      ctx = await browser.newContext();
      page = await ctx.newPage();
      await page.goto('/');
      await ready(page);
      await closeAll(page);
      const own = await readOwnMonsters(page);
      expect(own.length, 'a new player owns the starter alone').toBe(1);
      starterId = own[0]?.monsterId ?? '';
      expect(starterId, 'the starter has a decimal id').toMatch(/^[0-9]+$/);
    });

    test.afterAll(async () => {
      await browser?.close();
    });

    test('a battle lost in zone 1 keeps its results on screen over zone 0, where the whiteout puts the player, until they advance [wr261225-c.1]', async () => {
      // MAX_BATTLES x (160 steps at ~0.4 s, one missed step's 2 s, 12 own turns at ~4 s, ~25 s of
      // results) = 417 s, plus the walk to zone 1 and the final waits.
      test.setTimeout(480_000);
      expect(await walkTo(page, { x: 1, y: 4 }, 'to the warp')).toBe('arrived');
      expect(await walkPath(page, ['South'], 'onto the warp')).toBe('arrived');
      await awaitZone(page, 1, 'into zone 1');

      let lost = false;
      for (let battle = 0; battle < MAX_BATTLES && !lost; battle += 1) {
        const label = `battle ${battle}`;
        await seedHp(page, starterId, label);
        const start = await huntWild(page, label);
        expect((await readWorld(page)).map.zone_id, `${label}: is fought in zone 1`).toBe(1);
        // Started before the first own turn, so it runs across whichever turn is the last.
        await startRecorder(page);
        const end = await standNextToTheWild(page);
        lost = end !== null && partyFainted(end);
        if (!lost) {
          console.log(`[wr261225-c] battle ${start.battleId}: the party survived, hunting again`);
          await throughResults(page, label);
        }
      }
      expect(lost, `the party fainted in one of ${MAX_BATTLES} battles`).toBe(true);

      const panel = await resultsOverTheNewZone(page);
      expect(panel.title, 'the panel names the defeat').toBe(t('battle.outcome.defeat'));
      expect(panel.whiteout, 'the panel says the party whited out and names zone 0').toBe(
        tf('tactics.results.whiteout', { place: ZONE_0_NAME }),
      );

      await expect
        .poll(async () => (await readWorld(page)).stackLength, {
          message: `the results advance to the world within ${RESULTS_ADVANCE_MS} ms`,
          timeout: RESULTS_ADVANCE_MS,
        })
        .toBe(1);
      await expect(page.locator(TACTICS.results), 'the results panel closed').toBeHidden();

      // Per drawn frame: from the first frame of zone 0 to the last one that shows the battle, the
      // battle never left the screen.
      const runs = await stopRecorder(page);
      const trace = JSON.stringify(runs);
      const zone0 = runs.slice(runs.findIndex((r) => r.zone === 0));
      expect(
        zone0.some((r) => r.zone === 0 && r.results),
        `a frame showed the results over zone 0: ${trace}`,
      ).toBe(true);
      const lastBattleRun = zone0.map((r) => r.results || r.shell).lastIndexOf(true);
      expect(
        zone0.slice(0, lastBattleRun + 1).filter((r) => !r.results && !r.shell),
        `no frame between the zone change and the dismissal lost the battle: ${trace}`,
      ).toEqual([]);

      // Only the whiteout heals the party here, so the server took that path.
      await expect
        .poll(
          async () => {
            const m = (await readOwnMonsters(page)).find((r) => r.monsterId === starterId);
            return m !== undefined && m.currentHp > SEED_HP && m.currentHp === m.maxHp;
          },
          { message: 'the whiteout healed the starter in full', timeout: 15_000 },
        )
        .toBe(true);
    });

    // A regression guard: this holds without the wr261225-c fix too.
    test('after the results were dismissed, a walk through the warp shows them on no frame [wr261225-c.3]', async () => {
      test.setTimeout(90_000);
      const before = await readWorld(page);
      expect(before.map.zone_id, 'precondition: zone 0 is drawn').toBe(0);
      expect(before.ownAuthTile, 'precondition: on the healer`s tile').toEqual(HEALER);
      expect(before.stackLength, 'precondition: the results were dismissed').toBe(1);
      const battle = await readTactics(page);
      expect(battle, 'precondition: the page still holds the battle').not.toBeNull();
      expect(battle?.phase, 'precondition: and it is the finished one').toBe('Finished');

      await startRecorder(page);
      expect(await walkPath(page, HEALER_TO_WARP, 'healer to the warp')).toBe('arrived');
      await awaitZone(page, 1, 'back into zone 1');
      // The step's own row is one more authoritative batch after the zone change.
      expect(await walkPath(page, ['North'], 'one step in zone 1')).toBe('arrived');

      const after = await readWorld(page);
      expect(after.map.zone_id, 'zone 1 is drawn').toBe(1);
      expect(after.battle, 'no battle is ongoing').toBe(false);
      expect(after.stackLength, 'nothing is over the world').toBe(1);
      await expect(page.locator(TACTICS.results), 'no results panel').toBeHidden();
      await expect(page.locator(TACTICS.shell), 'no tactical shell').toBeHidden();

      const runs = await stopRecorder(page);
      expect(
        [...new Set(runs.map((r) => r.zone))],
        'ANTI-VACUITY: frames were sampled on both sides of the warp',
      ).toEqual([0, 1]);
      expect(
        runs.filter((r) => r.results || r.shell),
        'no frame showed the dismissed battle',
      ).toEqual([]);
    });
  });
