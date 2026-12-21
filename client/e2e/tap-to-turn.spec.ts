import { type Browser, chromium, expect, type Page, test } from '@playwright/test';
// Both modules load under Playwright as controls.ts's ../src imports do: shared/interpConfig.ts
// is pure constants and imports nothing; render/config.ts re-exports from it, defines constants,
// and resolves its one build flag from `import.meta.env`, reading it as 'off' where no Vite
// build defines it, as in this process.
import { INTERP_MAX_DELAY_STEPS } from '../src/render/config';
import { JITTER_IDLE_GAP_STEPS } from '../src/shared/interpConfig';
import {
  type Dir,
  DPAD_BUTTON,
  faceTile,
  liveBindings,
  oppositeDir,
  pressButton,
  readWorld,
  safeTile,
  stepTile,
  type Tile,
  walkPath,
} from './controls';

// np-c2 — a press of a direction the character does not face turns it first.
//
// A press of a direction key sends `Face`: game-core turns a character that does not face that
// way, on its tile, and steps one that already does. A held press continues with `Step`s once the
// hold is committed and the turn's slot has ended. Each test below drives the real keyboard
// path (the live binding table, through controls.ts) and reads positions and facing from the
// AUTHORITATIVE character rows through the DEV `__game()` hook, never from prediction. A
// character row is a sample the zone tick writes every STEP_MS, so two changes inside one tick
// interval show as one row change. The held-press test also reads the own character's move
// events through the hook: the server publishes one when it accepts a change in the character's
// input, paid from a per-character budget, so a change past the budget is skipped (a fresh
// player's turn and first step are within it), and the store keeps the newest few events of a
// character whose row it holds. So the ORDER of the turn and the first step is read from the
// events, and the row is held only to what a sample shows.
//   [np-c2.3]  a tap of a direction not faced turns the character on its tile and it stays there
//              past two STEP_MS; a second tap of it moves exactly one tile.
//   [np-c2.4]  one held press of a direction not faced: the own move events are the turn on (1,1)
//              from South to East, then a step from (1,1) facing East; the sampled row walks
//              East along y=1 to x >= 3 with the key held, facing East off (1,1); exactly one
//              keydown arrives.
//   [np-c2.5]  standing beside the stationary shopkeeper facing away, a tap toward her turns the
//              character on its tile; A then opens HER conversation.
//   [np-c2.6]  a watching context draws a remote player that tap-turns exactly on its tile at
//              every sampled frame until that player's next input is sent, and both its row for
//              the player and the facing it draws the player with end facing the way the player
//              faces.
// A last test watches a walk that ends in a turn in place, with the watcher drawing remotes: the
// remote ends on the tile the walker's own screen shows, facing its way, never drawn past that
// tile or backward.
//
// Each test is self-contained: it launches its own browser, joins fresh players and closes the
// browser in a `finally`, so one test runs alone after a fresh publish and no player stays
// joined for the next spec file (playwright.config.ts: specs assert the exact live population).
// No dev reducer is called. `__game().step` (a `Step`) is used for setup walks only.
//
// WORLD FACTS. Asserted at runtime, loudly: a new player stands in zone 0 on (1,1) facing South;
// (1,1)..(8,1) are safe (walkable, grass-free, no warp) in the live zone-0 map; (1,2)..(1,4) are
// safe and (1,5) is a warp source; walking onto it puts the player in zone 1; a character other
// than the player stands on (8,1) in zone 1; and the conversation A opens there is
// `tideglass_shopkeeper`'s, reading "Hello, customer!". Taken from content, not asserted: (8,1) is
// her pinned home (npcs/000-core.ron, wander_radius 0). Derived, not asserted: np-c2.5's post is
// the first of her four neighbours (south, north, west, east of (8,1), in DIRS order) that is safe
// in the live zone-1 map; `toward` faces her from the post and `away` is its opposite.
//
// NO BigInt crosses page.evaluate: the hook's entity ids are decimal strings.

/** One character as the DEV hook reports it (main.ts `snapshot().characters`). */
interface HookChar {
  entityId: string;
  zoneId: number;
  tileX: number;
  tileY: number;
  facing: string;
}

/** The slice of `__game()` this file reads. */
interface Hook {
  identity: string;
  stepMs: number;
  ownEntityId: string | null;
  ownAuthTile: Tile | null;
  ownPredictedTile: Tile | null;
  characters: HookChar[];
  /** What the last frame drew: each entity's position and the facing it was drawn with. */
  rendered: { entityId: string; x: number; y: number; facing: string }[];
  moveEvents: (entityId: string) => MoveEventObs[];
  /** The last frame's account of a drawn remote: `branch` is what set its position. */
  why: (entityId: string) => { branch: string } | null;
  /** `watcher`: the renderer that draws remotes ('on': the watcher). */
  clock: () => { watcher: 'on' | 'off' };
  /** The query sets the connection holds (net/worldScope.ts `describeScope`): `settled` while the
   *  own-row set and the own zone's set are applied; a zone's set carries its `character` and
   *  `move_event` queries. */
  worldScope: { settled: boolean; zones: { zoneId: number; state: string }[] };
}

/** One kept move event of a character, oldest first (src/shell/devHooks.ts
 *  `snapshot().moveEvents`). */
interface MoveEventObs {
  zoneId: number;
  seq: string;
  kind: string;
  dir: string;
  fromX: number;
  fromY: number;
  fromSlotMs: string;
  prevDir: string;
  acceptedAtMs: string;
}

type HookWindow = { __game: () => Hook };

/** One distinct state of the own character row, as np-c2.4's in-page recorder saw it. */
interface RowObs {
  x: number;
  y: number;
  facing: string;
}

/** One keydown np-c2.4's capture-phase counter saw. */
interface KeyDownObs {
  code: string;
  repeat: boolean;
}

/** One animation frame of np-c2.6's watcher: its row for the remote player and where it drew it. */
interface WatchSample {
  t: number;
  tileX: number;
  tileY: number;
  facing: string;
  rx: number;
  ry: number;
}

/** One animation frame of the turn-in-place watcher sample, with the branch that set the drawn
 *  position (`why(id).branch`; null when the frame has no account for the remote). */
interface TurnSample extends WatchSample {
  branch: string | null;
}

/** The corridor row and its walkable span (WORLD FACTS). */
const CORRIDOR_Y = 1;
const CORRIDOR_MIN_X = 1;
const CORRIDOR_MAX_X = 8;
const SPAWN: Tile = { x: 1, y: 1 };
/** The continuation window, in steps: the client's own JITTER_IDLE_GAP_STEPS. */
const WINDOW_STEPS = JITTER_IDLE_GAP_STEPS;
/** The adaptive interpolation delay's cap, in steps: the client's own INTERP_MAX_DELAY_STEPS. */
const MAX_DELAY_STEPS = INTERP_MAX_DELAY_STEPS;
/** "Drawn on the tile": remote-walk.spec.ts's `toBeCloseTo(tile, 6)`, i.e. |drawn - tile| < 5e-7. */
const ON_TILE_EPS = 5e-7;
/** The fewest watcher frames the turn window must hold for np-c2.6 to have measured anything. */
const MIN_TURN_FRAMES = 10;
/** Consecutive watcher frames that must draw the remote on its last tile to count as at rest. */
const REST_FRAMES = 10;
/** How long a fresh player's zone set (its `character` and `move_event` queries) may take to
 *  apply. */
const SCOPE_APPLY_MS = 10_000;

/** The shopkeeper's pinned home (npcs/000-core.ron, wander_radius 0) and the zone she lives in. */
const SHOPKEEPER_HOME: Tile = { x: 8, y: 1 };
const SHOP_ZONE = 1;
const SHOPKEEPER_NPC_ID = 'tideglass_shopkeeper';
const GREETING = 'Hello, customer!';
/** Expansion order for the shopkeeper's neighbours (fixed, so the derived post is deterministic). */
const DIRS: readonly Dir[] = ['North', 'South', 'East', 'West'];

const tileName = (t: Tile | null): string => (t === null ? '(none)' : `(${t.x},${t.y})`);

/** The own authoritative tile and facing, as one comparable string. */
async function posted(p: Page): Promise<string> {
  const w = await readWorld(p);
  return `${tileName(w.ownAuthTile)} facing ${w.ownFacing ?? '(none)'}`;
}

// Each spec carries its own ready() (client/e2e convention).
async function ready(p: Page): Promise<void> {
  await p.waitForFunction(
    () => {
      const w = window as unknown as { __game?: () => Hook };
      if (!w.__game) return false;
      const g = w.__game();
      return g.identity !== '' && g.ownAuthTile !== null;
    },
    null,
    { timeout: 30_000 },
  );
}

/** A fresh player in its own context of `browser`, joined and live. */
async function join(browser: Browser): Promise<Page> {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await page.goto('/');
  await ready(page);
  return page;
}

const readStepMs = (p: Page): Promise<number> =>
  p.evaluate(() => (window as unknown as HookWindow).__game().stepMs);

/** The own character's kept move events, oldest first. */
const ownMoveEvents = (p: Page): Promise<MoveEventObs[]> =>
  p.evaluate(() => {
    const g = (window as unknown as HookWindow).__game();
    return g.ownEntityId === null ? [] : g.moveEvents(g.ownEntityId);
  });

/** Move events as one readable line, for assertion messages. */
const eventsSeen = (events: readonly MoveEventObs[]): string =>
  events.length === 0
    ? '(none)'
    : events
        .map(
          (e) =>
            `${e.kind} ${e.prevDir}->${e.dir} from (${e.fromX},${e.fromY}) slot ${e.fromSlotMs}`,
        )
        .join(', ');

/** LOUD precondition: the player stands on the zone-0 spawn (1,1) facing South, and the y=1
 *  corridor is safe (walkable, grass-free, no warp) for x=1..8 in the live map. */
async function expectFreshSpawn(p: Page, label: string): Promise<void> {
  await expect
    .poll(() => posted(p), {
      message: `${label}: a fresh player stands on the spawn (1,1) facing South`,
      timeout: 10_000,
    })
    .toBe(`${tileName(SPAWN)} facing South`);
  const w = await readWorld(p);
  expect(w.map.zone_id, `${label}: the spawn is in zone 0`).toBe(0);
  for (let x = CORRIDOR_MIN_X; x <= CORRIDOR_MAX_X; x += 1) {
    expect(
      safeTile(w.map, { x, y: CORRIDOR_Y }),
      `${label}: (${x},${CORRIDOR_Y}) must be walkable, grass-free and no warp in the live map`,
    ).toBe(true);
  }
}

/** Waits until the player is at rest and its own screen draws it on its authoritative tile;
 *  returns that tile. */
async function ownRest(p: Page): Promise<Tile> {
  const handle = await p.waitForFunction(
    (eps: number) => {
      const g = (window as unknown as HookWindow).__game();
      const a = g.ownAuthTile;
      const q = g.ownPredictedTile;
      const r = g.rendered.find((e) => e.entityId === g.ownEntityId);
      if (a === null || q === null || r === undefined || a.x !== q.x || a.y !== q.y) return false;
      return Math.abs(r.x - a.x) <= eps && Math.abs(r.y - a.y) <= eps ? { x: a.x, y: a.y } : false;
    },
    ON_TILE_EPS,
    { timeout: 10_000, polling: 'raf' },
  );
  return (await handle.jsonValue()) as Tile;
}

/** The facing `p`'s last frame drew `entityId` with (null when it did not draw it). */
const drawnFacing = (p: Page, entityId: string): Promise<string | null> =>
  p.evaluate(
    (id: string) =>
      (window as unknown as HookWindow).__game().rendered.find((d) => d.entityId === id)?.facing ??
      null,
    entityId,
  );

test.describe('np-c2 — a press of a direction the character does not face turns it first', () => {
  test('a tap of a direction the character does not face turns it on its tile, and a second tap moves it exactly one tile [np-c2.3]', async () => {
    test.setTimeout(90_000);
    const browser = await chromium.launch();
    try {
      const page = await join(browser);
      await expectFreshSpawn(page, 'np-c2.3');
      const stepMs = await readStepMs(page);
      expect(stepMs, 'the hook reports the real STEP_MS').toBeGreaterThan(0);
      await page.bringToFront();

      // Tap East from South: a turn.
      await pressButton(page, 'Right');
      await expect
        .poll(async () => (await readWorld(page)).ownFacing, {
          message: 'np-c2.3: the tap of East must turn the authoritative row to face East',
          timeout: 8_000,
        })
        .toBe('East');
      expect(
        await posted(page),
        'np-c2.3: a tap of a direction the character does not face turns it ON ITS TILE: the ' +
          'row that faces East must still stand on (1,1)',
      ).toBe('(1,1) facing East');
      // A late step is the defect: the turned character stays put for more than two STEP_MS.
      await page.waitForTimeout(3 * stepMs);
      expect(
        await posted(page),
        `np-c2.3: ${3 * stepMs} ms after the turn the character still stands on (1,1) facing East`,
      ).toBe('(1,1) facing East');

      // Tap East again, now facing East: one tile.
      await pressButton(page, 'Right');
      await expect
        .poll(async () => tileName((await readWorld(page)).ownAuthTile), {
          message: 'np-c2.3: the second tap of East, facing East, must move the character',
          timeout: 8_000,
        })
        .not.toBe('(1,1)');
      expect(await posted(page), 'np-c2.3: the second tap moves exactly one tile East').toBe(
        '(2,1) facing East',
      );
      await page.waitForTimeout(3 * stepMs);
      expect(
        await posted(page),
        'np-c2.3: the second tap moved EXACTLY one tile: nothing more arrives after it',
      ).toBe('(2,1) facing East');
    } finally {
      await browser.close();
    }
  });

  test('a held direction the character does not face turns it on its tile, then walks at least two tiles with no second press [np-c2.4]', async () => {
    test.setTimeout(90_000);
    const browser = await chromium.launch();
    try {
      const page = await join(browser);
      await expectFreshSpawn(page, 'np-c2.4');
      const code = (await liveBindings(page)).buttons.Right[0];
      if (code === undefined) throw new Error('np-c2.4: Right has no key in the live table');

      // The recorders, armed BEFORE the press: every distinct (x, y, facing) of the own row, one
      // read per animation frame, and every keydown in the capture phase.
      await page.evaluate(() => {
        const w = window as unknown as HookWindow & {
          __np4Rows: RowObs[];
          __np4Downs: KeyDownObs[];
          __np4Rec: boolean;
        };
        w.__np4Rows = [];
        w.__np4Downs = [];
        w.__np4Rec = true;
        window.addEventListener(
          'keydown',
          (e) => {
            if (w.__np4Rec) w.__np4Downs.push({ code: e.code, repeat: e.repeat });
          },
          true,
        );
        const sample = (): void => {
          if (!w.__np4Rec) return;
          const g = w.__game();
          const own = g.characters.find((c) => c.entityId === g.ownEntityId);
          if (own !== undefined) {
            const last = w.__np4Rows[w.__np4Rows.length - 1];
            if (
              last === undefined ||
              last.x !== own.tileX ||
              last.y !== own.tileY ||
              last.facing !== own.facing
            ) {
              w.__np4Rows.push({ x: own.tileX, y: own.tileY, facing: own.facing });
            }
          }
          requestAnimationFrame(sample);
        };
        requestAnimationFrame(sample);
      });
      await page.waitForFunction(
        () => (window as unknown as { __np4Rows: RowObs[] }).__np4Rows.length > 0,
        null,
        { timeout: 5_000 },
      );
      // Zone 0's events arrive with zone 0's query set: an empty list says "no event" only once
      // that set is applied.
      await expect
        .poll(
          () =>
            page.evaluate(() => {
              const s = (window as unknown as HookWindow).__game().worldScope;
              const zone0 = s.zones.find((z) => z.zoneId === 0);
              return `settled ${s.settled}, zone 0 ${zone0?.state ?? 'not held'}`;
            }),
          {
            message:
              "np-c2.4: precondition: the own row's set and zone 0's set (its character and " +
              `move_event queries) are applied within ${SCOPE_APPLY_MS} ms`,
            timeout: SCOPE_APPLY_MS,
          },
        )
        .toBe('settled true, zone 0 active');
      expect(
        eventsSeen(await ownMoveEvents(page)),
        'np-c2.4: precondition: the fresh player has no move event before the press',
      ).toBe(eventsSeen([]));

      await page.bringToFront();
      await page.keyboard.down(code);
      // Whether the row reached x >= 3 on y=1 with the key down; asserted below with the trail.
      const reachedHeld = await page
        .waitForFunction(
          () => {
            const t = (window as unknown as HookWindow).__game().ownAuthTile;
            return t !== null && t.y === 1 && t.x >= 3;
          },
          null,
          { timeout: 15_000 },
        )
        .then(
          () => true,
          () => false,
        );
      await page.keyboard.up(code);

      const { rows, downs } = await page.evaluate(() => {
        const w = window as unknown as {
          __np4Rows: RowObs[];
          __np4Downs: KeyDownObs[];
          __np4Rec: boolean;
        };
        w.__np4Rec = false;
        return { rows: w.__np4Rows.slice(), downs: w.__np4Downs.slice() };
      });
      const trail = rows.map((r) => `(${r.x},${r.y}) ${r.facing}`).join(' → ');

      // The order of the changes, from the move events the server published at accept.
      let events: MoveEventObs[] = [];
      await expect
        .poll(
          async () => {
            events = await ownMoveEvents(page);
            return events.length;
          },
          {
            message:
              'np-c2.4: the turn and the first step are on record as move events within 5000 ms',
            timeout: 5_000,
          },
        )
        .toBeGreaterThanOrEqual(2);
      const seen = `Events: ${eventsSeen(events)}. Trail: ${trail}`;
      expect(
        events[0],
        'np-c2.4: the first change after the press is the TURN on its tile, (1,1) from South to ' +
          `East, with nothing before it. ${seen}`,
      ).toMatchObject({ kind: 'Turn', prevDir: 'South', dir: 'East', fromX: 1, fromY: 1 });
      expect(
        events[1],
        `np-c2.4: the next change is the first STEP, from (1,1) facing East. ${seen}`,
      ).toMatchObject({ kind: 'Move', prevDir: 'East', dir: 'East', fromX: 1, fromY: 1 });

      // What the sampled row shows: y=1 throughout, x never falling, East after the start, and
      // at least two tiles walked with the key held.
      expect(
        rows[0],
        `np-c2.4: the recorder starts on the spawn facing South. Trail: ${trail}`,
      ).toEqual({ x: 1, y: 1, facing: 'South' });
      expect(
        rows.filter((r) => r.y !== CORRIDOR_Y),
        `np-c2.4: every sampled row stands on y=${CORRIDOR_Y}. Trail: ${trail}`,
      ).toEqual([]);
      expect(
        rows.filter((r, i) => i > 0 && r.x < (rows[i - 1]?.x ?? r.x)),
        `np-c2.4: x never decreases along the sampled rows. Trail: ${trail}`,
      ).toEqual([]);
      expect(
        rows.filter((r, i) => i > 0 && r.x === SPAWN.x && r.y === SPAWN.y && r.facing !== 'East'),
        `np-c2.4: a sampled row on (1,1) after the first is the turn: it faces East. Trail: ${trail}`,
      ).toEqual([]);
      expect(
        rows.filter((r) => (r.x !== SPAWN.x || r.y !== SPAWN.y) && r.facing !== 'East'),
        `np-c2.4: every sampled row off (1,1) faces East. Trail: ${trail}`,
      ).toEqual([]);
      expect(
        reachedHeld,
        'np-c2.4: with the key held the walk reaches x >= 3 on y=1, at least two tiles from ' +
          `(1,1), with no second press. Trail: ${trail}`,
      ).toBe(true);
      const fresh = downs.filter((d) => !d.repeat);
      expect(
        fresh.map((d) => d.code),
        'np-c2.4: exactly one keydown (not an OS repeat) drove the whole walk',
      ).toEqual([code]);
    } finally {
      await browser.close();
    }
  });

  test('a tap toward an adjacent NPC the character faces away from turns it on its tile, and A opens that NPC`s conversation [np-c2.5]', async () => {
    test.setTimeout(180_000);
    const browser = await chromium.launch();
    try {
      const page = await join(browser);
      await expectFreshSpawn(page, 'np-c2.5');

      // Zone 0: down column x=1 to the warp source (1,5), which lands on zone 1 (1,5).
      const z0 = await readWorld(page);
      for (let y = 2; y <= 4; y += 1) {
        expect(safeTile(z0.map, { x: 1, y }), `np-c2.5: (1,${y}) is a safe tile`).toBe(true);
      }
      expect(
        (z0.map.warps ?? []).some((w) => w.from.x === 1 && w.from.y === 5),
        'np-c2.5: (1,5) in zone 0 is the warp source to zone 1',
      ).toBe(true);
      expect(
        await walkPath(page, ['South', 'South', 'South', 'South'], 'np-c2.5 zone 0'),
        'np-c2.5: the zone-0 column is grass-free',
      ).toBe('arrived');
      await expect
        .poll(async () => (await readWorld(page)).map.zone_id, {
          message: 'np-c2.5: stepping onto (1,5) warps to zone 1',
          timeout: 20_000,
        })
        .toBe(SHOP_ZONE);

      // Her row: a non-player character on her home tile in zone 1 (she never wanders).
      await expect
        .poll(
          () =>
            page.evaluate((zone: number) => {
              const g = (window as unknown as HookWindow).__game();
              return g.characters
                .filter((c) => c.entityId !== g.ownEntityId && c.zoneId === zone)
                .map((c) => `(${c.tileX},${c.tileY})`);
            }, SHOP_ZONE),
          {
            message: `np-c2.5: the stationary shopkeeper stands on her home ${tileName(SHOPKEEPER_HOME)}`,
            timeout: 15_000,
          },
        )
        .toContain(tileName(SHOPKEEPER_HOME));

      // The post: her first safe 4-neighbour in the live zone-1 map; `toward` faces her from it.
      const z1 = await readWorld(page);
      const toward = DIRS.find((d) => safeTile(z1.map, stepTile(SHOPKEEPER_HOME, oppositeDir(d))));
      if (toward === undefined) {
        throw new Error(
          `np-c2.5: the shopkeeper's home ${tileName(SHOPKEEPER_HOME)} has no safe 4-neighbour ` +
            'in the live zone-1 map; re-derive the post',
        );
      }
      const post = stepTile(SHOPKEEPER_HOME, oppositeDir(toward));
      const away = oppositeDir(toward);
      // Setup with `Step`s: onto the post facing AWAY from her (the arriving step comes from her
      // own tile, which characters may stand on).
      expect(
        await faceTile(page, post, away, 'np-c2.5 post'),
        'np-c2.5: the zone-1 walk is grass-free',
      ).toBe('arrived');
      expect(await posted(page), 'np-c2.5: on the post facing away from her').toBe(
        `${tileName(post)} facing ${away}`,
      );
      expect((await readWorld(page)).stackLength, 'np-c2.5: a bare world base').toBe(1);
      await expect(page.locator('#dialogue-overlay'), 'np-c2.5: no dialogue yet').toBeHidden();

      // The tap toward her: a turn on the post.
      await page.bringToFront();
      await pressButton(page, DPAD_BUTTON[toward]);
      await expect
        .poll(async () => (await readWorld(page)).ownFacing, {
          message: `np-c2.5: the tap must turn the authoritative row to face her (${toward})`,
          timeout: 8_000,
        })
        .toBe(toward);
      expect(
        await posted(page),
        `np-c2.5: the tap toward her turns the character ON ITS TILE ${tileName(post)}; a ` +
          'character on her tile would reach her through its own tile, not by facing her',
      ).toBe(`${tileName(post)} facing ${toward}`);

      await pressButton(page, 'A');
      await expect(
        page.locator('#dialogue-overlay'),
        'np-c2.5: A opens a conversation',
      ).toBeVisible({ timeout: 15_000 });
      await expect(
        page.locator('#dialogue-npc-name'),
        'np-c2.5: the conversation is the shopkeeper`s',
      ).toHaveText(SHOPKEEPER_NPC_ID);
      await expect(page.locator('#dialogue-node-text')).toHaveText(GREETING);
      expect(await posted(page), 'np-c2.5: A moved nobody').toBe(
        `${tileName(post)} facing ${toward}`,
      );
    } finally {
      await browser.close();
    }
  });

  test('a watcher draws a remote player that tap-turns exactly on its tile at every sampled frame until its next input, facing the way the player faces [np-c2.6]', async () => {
    test.setTimeout(120_000);
    const browser = await chromium.launch();
    try {
      const a = await join(browser);
      const b = await join(browser);
      await expectFreshSpawn(a, 'np-c2.6 A');
      const wa = await readWorld(a);
      const aId = wa.ownEntityId;
      const origin = wa.ownAuthTile;
      if (aId === null || origin === null) throw new Error('np-c2.6: A has no character row');
      const stepMs = await readStepMs(b);
      expect(stepMs, 'the hook reports the real STEP_MS').toBeGreaterThan(0);

      // B holds A's row on the origin facing South, and draws A at rest on it.
      await b.waitForFunction(
        (o: { id: string; x: number; y: number; eps: number }) => {
          const g = (window as unknown as HookWindow).__game();
          const c = g.characters.find((d) => d.entityId === o.id);
          const r = g.rendered.find((d) => d.entityId === o.id);
          return (
            c !== undefined &&
            c.tileX === o.x &&
            c.tileY === o.y &&
            c.facing === 'South' &&
            r !== undefined &&
            Math.abs(r.x - o.x) < o.eps &&
            Math.abs(r.y - o.y) < o.eps
          );
        },
        { id: aId, x: origin.x, y: origin.y, eps: ON_TILE_EPS },
        { timeout: 30_000 },
      );

      // B's recorder: per animation frame, its row for A and the position it drew A at.
      await b.evaluate((id: string) => {
        const w = window as unknown as HookWindow & {
          __np6: WatchSample[];
          __np6Rec: boolean;
        };
        w.__np6 = [];
        w.__np6Rec = true;
        const sample = (t: number): void => {
          if (!w.__np6Rec) return;
          const g = w.__game();
          const c = g.characters.find((d) => d.entityId === id);
          const r = g.rendered.find((d) => d.entityId === id);
          if (c !== undefined && r !== undefined) {
            w.__np6.push({
              t,
              tileX: c.tileX,
              tileY: c.tileY,
              facing: c.facing,
              rx: r.x,
              ry: r.y,
            });
          }
          requestAnimationFrame(sample);
        };
        requestAnimationFrame(sample);
      }, aId);

      // A taps East, a direction it does not face.
      await a.bringToFront();
      await pressButton(a, 'Right');
      await b.waitForFunction(
        (id: string) =>
          (window as unknown as HookWindow).__game().characters.find((d) => d.entityId === id)
            ?.facing === 'East',
        aId,
        { timeout: 8_000 },
      );
      const sawTurnAt = await b.evaluate(() => performance.now());
      await expect
        .poll(async () => (await readWorld(a)).ownFacing, {
          message: 'np-c2.6: A`s own row faces East',
          timeout: 8_000,
        })
        .toBe('East');
      const aAfterTurn = (await readWorld(a)).ownAuthTile;

      // Keep sampling through the continuation window plus the interpolation delay, and a step.
      await b.waitForTimeout((WINDOW_STEPS + MAX_DELAY_STEPS + 1) * stepMs);

      // The facing B holds for A at the end of the turn window: its row's, and the facing B's last
      // frame drew A with (under either renderer).
      const aFacing = (await readWorld(a)).ownFacing;
      const rowFacing = await b.evaluate(
        (id: string) =>
          (window as unknown as HookWindow).__game().characters.find((d) => d.entityId === id)
            ?.facing ?? null,
        aId,
      );
      const renderer = await b.evaluate(
        () => (window as unknown as HookWindow).__game().clock().watcher,
      );
      const drawn = await drawnFacing(b, aId);

      // The bound: A taps East again, already facing East, and B's row for A leaves the origin.
      // The wait reads B's recorder buffer, so the recorder is stopped only once it holds the
      // frame the bound judges. A wait on B's game state can pass between frames (Playwright
      // runs a wait's predicate at once, outside any frame, then once per frame), before
      // the recorder has sampled the moved row. The recorder samples only in animation frames;
      // B keeps drawing them while A is in front, and the turn-window count below counts them.
      const secondTapAt = await b.evaluate(() => performance.now());
      await pressButton(a, 'Right');
      await b.waitForFunction(
        (o: { since: number; x: number; y: number }) =>
          (window as unknown as { __np6: WatchSample[] }).__np6.some(
            (s) => s.t >= o.since && (s.tileX !== o.x || s.tileY !== o.y),
          ),
        { since: secondTapAt, x: origin.x, y: origin.y },
        { timeout: 8_000 },
      );
      const samples = await b.evaluate(() => {
        const w = window as unknown as { __np6: WatchSample[]; __np6Rec: boolean };
        w.__np6Rec = false;
        return w.__np6.slice();
      });

      const offTile = (s: WatchSample): boolean => s.tileX !== origin.x || s.tileY !== origin.y;
      const bound = samples.find((s) => s.t >= secondTapAt && offTile(s));
      if (bound === undefined) {
        throw new Error('np-c2.6: B never recorded a frame with A off its tile after the 2nd tap');
      }
      // The frames before A sends the second tap: a renderer that draws the second tap's move
      // from its event moves A before B's row for A changes.
      const before = samples.filter((s) => s.t < secondTapAt);
      const drawnOff = before
        .filter(
          (s) =>
            Math.abs(s.rx - origin.x) >= ON_TILE_EPS || Math.abs(s.ry - origin.y) >= ON_TILE_EPS,
        )
        .map(
          (s) =>
            `t=${Math.round(s.t)} drawn (${s.rx.toFixed(3)},${s.ry.toFixed(3)}) row ` +
            `(${s.tileX},${s.tileY}) ${s.facing}`,
        );
      expect(
        drawnOff.slice(0, 8),
        `np-c2.6: until A's next input is sent (at ${Math.round(secondTapAt)}; the turn reached ` +
          `B at ${Math.round(sawTurnAt)}; B's row for A left ${tileName(origin)} at ` +
          `t=${Math.round(bound.t)}), B draws A on ${tileName(origin)} at every sampled frame; ` +
          `${drawnOff.length} of ${before.length} frames drew it elsewhere`,
      ).toEqual([]);
      expect(aFacing, 'np-c2.6: A faces East after the tap').toBe('East');
      expect(rowFacing, "np-c2.6: B's row for A ends the turn window facing as A faces").toBe(
        aFacing,
      );
      expect(
        drawn,
        `np-c2.6: B ends the turn window drawing A facing as A faces (remotes drawn by the ` +
          `${renderer === 'on' ? 'watcher' : 'resolver'})`,
      ).toBe(aFacing);

      // Anti-vacuity: B sampled the turn window, and saw the turn on the origin.
      const turnWindow = before.filter((s) => s.t >= sawTurnAt && s.t < secondTapAt);
      expect(
        turnWindow.length,
        'np-c2.6: B sampled frames between seeing the turn and the second tap',
      ).toBeGreaterThanOrEqual(MIN_TURN_FRAMES);
      expect(
        before.some((s) => !offTile(s) && s.facing === 'East'),
        `np-c2.6: B's row for A showed the turn (East) on ${tileName(origin)}`,
      ).toBe(true);
      expect(
        tileName(aAfterTurn),
        'np-c2.6: A`s authoritative tile did not change across the turn',
      ).toBe(tileName(origin));
    } finally {
      await browser.close();
    }
  });

  test('a remote that walks two tiles, stops and taps a perpendicular direction is drawn ending on the tile its own screen shows, facing its way, never past that tile and never backward [wr261204-y2.13]', async () => {
    test.setTimeout(120_000);
    const browser = await chromium.launch();
    try {
      const a = await join(browser);
      const b = await join(browser);
      const renderer = await b.evaluate(
        () => (window as unknown as HookWindow).__game().clock().watcher,
      );
      expect(['on', 'off'], 'the hook reports which renderer draws remotes').toContain(renderer);
      test.skip(
        renderer !== 'on',
        'the test needs the watcher, which a build started with VITE_MR_REMOTE_WATCHER=off turns off',
      );
      await expectFreshSpawn(a, 'turn in place, A');
      const aId = (await readWorld(a)).ownEntityId;
      if (aId === null) throw new Error('turn in place: A has no character row');
      const code = (await liveBindings(a)).buttons.Right[0];
      if (code === undefined) throw new Error('turn in place: Right has no key in the live table');

      // B holds A's row on the spawn facing South, and draws A at rest on it.
      await b.waitForFunction(
        (o: { id: string; x: number; y: number; eps: number }) => {
          const g = (window as unknown as HookWindow).__game();
          const c = g.characters.find((d) => d.entityId === o.id);
          const r = g.rendered.find((d) => d.entityId === o.id);
          return (
            c !== undefined &&
            c.tileX === o.x &&
            c.tileY === o.y &&
            c.facing === 'South' &&
            r !== undefined &&
            Math.abs(r.x - o.x) < o.eps &&
            Math.abs(r.y - o.y) < o.eps
          );
        },
        { id: aId, x: SPAWN.x, y: SPAWN.y, eps: ON_TILE_EPS },
        { timeout: 30_000 },
      );

      // B's recorder, armed before A's first key: per animation frame, its row for A and the
      // position it drew A at, and the branch that set that position.
      await b.evaluate((id: string) => {
        const w = window as unknown as HookWindow & {
          __turnEnd: TurnSample[];
          __turnRec: boolean;
        };
        w.__turnEnd = [];
        w.__turnRec = true;
        const sample = (t: number): void => {
          if (!w.__turnRec) return;
          const g = w.__game();
          const c = g.characters.find((d) => d.entityId === id);
          const r = g.rendered.find((d) => d.entityId === id);
          if (c !== undefined && r !== undefined) {
            w.__turnEnd.push({
              t,
              tileX: c.tileX,
              tileY: c.tileY,
              facing: c.facing,
              rx: r.x,
              ry: r.y,
              branch: g.why(id)?.branch ?? null,
            });
          }
          requestAnimationFrame(sample);
        };
        requestAnimationFrame(sample);
      }, aId);

      // A holds East until its row is two tiles along the corridor, releases, and comes to rest.
      await a.bringToFront();
      await a.keyboard.down(code);
      try {
        await a.waitForFunction(
          (want: number) => {
            const t = (window as unknown as HookWindow).__game().ownAuthTile;
            return t !== null && t.y === 1 && t.x >= want;
          },
          SPAWN.x + 2,
          { timeout: 15_000 },
        );
      } finally {
        await a.keyboard.up(code);
      }
      const walked = await ownRest(a);
      expect(walked.y, 'turn in place: A walked along the corridor row').toBe(CORRIDOR_Y);
      expect(walked.x, 'ANTI-VACUITY: A walked at least 2 tiles').toBeGreaterThanOrEqual(
        SPAWN.x + 2,
      );

      // One tap of South, perpendicular to the walk: A turns on its tile.
      await pressButton(a, DPAD_BUTTON.South);
      await expect
        .poll(() => posted(a), {
          message: 'turn in place: the tap of South turns A on its tile',
          timeout: 8_000,
        })
        .toBe(`${tileName(walked)} facing South`);
      const rest = await ownRest(a);
      expect(rest, "turn in place: A's own screen shows it on the tile it walked to").toEqual(
        walked,
      );
      const aFacing = (await readWorld(a)).ownFacing;

      // B draws A at rest on that tile for REST_FRAMES consecutive frames.
      await b.evaluate(() => {
        (window as unknown as { __turnRun: number }).__turnRun = 0;
      });
      await b
        .waitForFunction(
          (o: { id: string; x: number; y: number; eps: number; run: number }) => {
            const w = window as unknown as HookWindow & { __turnRun: number };
            const r = w.__game().rendered.find((d) => d.entityId === o.id);
            const on =
              r !== undefined && Math.abs(r.x - o.x) <= o.eps && Math.abs(r.y - o.y) <= o.eps;
            w.__turnRun = on ? w.__turnRun + 1 : 0;
            return w.__turnRun >= o.run;
          },
          { id: aId, x: rest.x, y: rest.y, eps: ON_TILE_EPS, run: REST_FRAMES },
          { timeout: 15_000, polling: 'raf' },
        )
        .catch((err: unknown) => {
          throw new Error(
            `turn in place: B never drew A at rest on ${tileName(rest)}: ${(err as Error).message}`,
          );
        });
      // B's row for A carries the turn before B's facing is read.
      await expect
        .poll(
          () =>
            b.evaluate(
              (id: string) =>
                (window as unknown as HookWindow).__game().characters.find((d) => d.entityId === id)
                  ?.facing ?? null,
              aId,
            ),
          { message: "turn in place: B's row for A faces as A faces", timeout: 8_000 },
        )
        .toBe(aFacing);
      const samples = await b.evaluate(() => {
        const w = window as unknown as { __turnEnd: TurnSample[]; __turnRec: boolean };
        w.__turnRec = false;
        return w.__turnEnd.slice();
      });

      expect(aFacing, 'turn in place: A faces South after the tap').toBe('South');
      await expect
        .poll(() => drawnFacing(b, aId), {
          message: "turn in place: B's watcher ends drawing A facing as A's own row faces",
          timeout: 8_000,
        })
        .toBe(aFacing);

      const along = samples.map((s) => ({ t: s.t, v: s.rx - SPAWN.x }));
      const finalAlong = rest.x - SPAWN.x;
      expect(along.length, 'ANTI-VACUITY: B drew A').toBeGreaterThan(0);
      const backward = along.flatMap((cur, i) => {
        const prev = along[i - 1];
        return prev !== undefined && cur.v - prev.v < -1e-3
          ? [`${prev.v.toFixed(4)} -> ${cur.v.toFixed(4)} at ${Math.round(cur.t)}`]
          : [];
      });
      expect(backward, 'turn in place: B never draws A backward').toEqual([]);
      expect(
        along.filter((p) => p.v > finalAlong + 1e-3).map((p) => `${p.v} at ${Math.round(p.t)}`),
        `turn in place: B never draws A past ${tileName(rest)}`,
      ).toEqual([]);
      const onRest = (s: WatchSample): boolean =>
        Math.abs(s.rx - rest.x) <= ON_TILE_EPS && Math.abs(s.ry - rest.y) <= ON_TILE_EPS;
      const last = samples[samples.length - 1];
      expect(
        last !== undefined && onRest(last),
        `turn in place: the last sampled frame draws A exactly on ${tileName(rest)}: ` +
          `${JSON.stringify(last)}`,
      ).toBe(true);
      const firstRest = samples.findIndex(onRest);
      expect(
        samples
          .slice(firstRest)
          .filter((s) => !onRest(s))
          .map((s) => `(${s.rx.toFixed(4)},${s.ry.toFixed(4)}) at ${Math.round(s.t)}`),
        `turn in place: once B draws A at rest on ${tileName(rest)} it never moves it off`,
      ).toEqual([]);
      const fractional = new Set(
        along
          .filter((p) => {
            const f = p.v - Math.floor(p.v);
            return f > ON_TILE_EPS && f < 1 - ON_TILE_EPS;
          })
          .map((p) => p.v.toFixed(6)),
      );
      // B either slides A between tiles or places it (the watcher's place branch).
      const branches = [...new Set(samples.map((s) => s.branch))];
      expect(
        fractional.size >= 3 || samples.some((s) => s.branch === 'place'),
        `ANTI-VACUITY: B drew A between tiles (3 distinct positions or more) or placed it: ` +
          `${fractional.size} fractional positions, branches ${JSON.stringify(branches)}`,
      ).toBe(true);
      // The recorded window covers the move: a frame on the spawn tile before the first at rest.
      const firstSpawn = samples.findIndex(
        (s) => Math.abs(s.rx - SPAWN.x) <= ON_TILE_EPS && Math.abs(s.ry - SPAWN.y) <= ON_TILE_EPS,
      );
      expect(
        firstSpawn >= 0 && firstRest > firstSpawn,
        `ANTI-VACUITY: B drew A on ${tileName(SPAWN)} (frame ${firstSpawn}) before at rest on ` +
          `${tileName(rest)} (frame ${firstRest})`,
      ).toBe(true);
    } finally {
      await browser.close();
    }
  });
});
