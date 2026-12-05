import {
  type Browser,
  type BrowserContext,
  chromium,
  expect,
  type Page,
  test,
} from '@playwright/test';
import { t } from '../src/ui/i18n/resolver';
import { ownerSql, sqlRows } from './stdb';

// content-version.spec.ts: an admitted page compares the server's `config.content_version` with
// its own content version. A stored number above or below the client's ends the connection with
// the matching status line until reload; an equal number lets the page join. A change to the row
// on an admitted page is judged again, only toward refusal. A shown line is read from the status
// line `#status`, which is on screen, and from the screen-reader live region `#a11y-live`; both
// carry the same text. An absent line is counted over the whole page.
//
// SHARED-WORLD HYGIENE (playwright.config.ts `workers: 1`, one published db). Every spec file in
// the Playwright process shares this database, and a stored number left changed would refuse
// every later page. So `afterAll` puts the number read in `beforeAll` back before anything else,
// and each test that changes it puts it back in a finally before its context closes. Each test
// sets the number it needs at its start. No fixed sleep: every wait polls a predicate with a bound.

interface GameSnap {
  identity: string;
  ownAuthTile: { x: number; y: number } | null;
}

/** The `player` table's identities, lowercase hex without a `0x`. */
function playerIdentities(label: string): string[] {
  return sqlRows(ownerSql('SELECT * FROM player', label), label).map((row) =>
    (row.identity ?? '').toLowerCase().replace(/^0x/, ''),
  );
}

/** Row 0's stored `content_version`, as a number (`NaN` when there is no row). */
function readStored(label: string): number {
  return Number(
    sqlRows(ownerSql('SELECT content_version FROM config', label), label)[0]?.content_version,
  );
}

function setStored(value: number, label: string): void {
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`${label}: refusing a non-integer content version: ${value}`);
  }
  ownerSql(`UPDATE config SET content_version = ${value}`, label);
}

/** Waits for the joined state: an identity and an own character on the map. */
async function waitJoined(page: Page): Promise<void> {
  await page.waitForFunction(
    () => {
      const w = window as unknown as { __game?: () => GameSnap };
      if (!w.__game) return false;
      const g = w.__game();
      return g.identity !== '' && g.ownAuthTile !== null;
    },
    null,
    { timeout: 30_000 },
  );
}

/** The page's identity, lowercase hex without a `0x`, once the connection is admitted. */
async function ownIdentity(page: Page): Promise<string> {
  await page.waitForFunction(
    () => {
      const w = window as unknown as { __game?: () => GameSnap };
      return w.__game !== undefined && w.__game().identity !== '';
    },
    null,
    { timeout: 30_000 },
  );
  const identity = await page.evaluate(() =>
    (window as unknown as { __game: () => GameSnap }).__game().identity.toLowerCase(),
  );
  return identity.replace(/^0x/, '');
}

async function ownAuthTile(page: Page): Promise<GameSnap['ownAuthTile']> {
  return page.evaluate(
    () => (window as unknown as { __game: () => GameSnap }).__game().ownAuthTile,
  );
}

/** The page's session identity as the page holds it (`''` until the connection is admitted). */
async function sessionIdentity(page: Page): Promise<string> {
  return page.evaluate(() => (window as unknown as { __game: () => GameSnap }).__game().identity);
}

test.describe
  .serial('the client checks the server content version after the protocol check', () => {
    let browser: Browser | undefined;
    let stored = Number.NaN;

    /** A fresh context on the describe's browser. */
    async function openContext(): Promise<BrowserContext> {
      if (browser === undefined) throw new Error('the browser did not launch in beforeAll');
      return browser.newContext();
    }

    const newerLine = t('chrome.status.serverNewer');
    const olderLine = t('chrome.status.serverOlder');

    test.beforeAll(async () => {
      browser = await chromium.launch();
      stored = readStored('beforeAll: stored content version');
      expect(Number.isInteger(stored), 'the config row holds an integer content version').toBe(
        true,
      );
      expect(stored, 'the stored number can be lowered by one').toBeGreaterThanOrEqual(2);
    });

    test.afterAll(async () => {
      try {
        if (Number.isInteger(stored)) setStored(stored, 'afterAll: restore content version');
      } finally {
        await browser?.close();
      }
    });

    /** Joins a page at the matching number, then the owner sets `changed`: the page shows `line`,
     *  never `other`, and its `player` row goes away. */
    async function refusedAfterJoin(changed: number, line: string, other: string, tag: string) {
      let ctx: BrowserContext | undefined;
      try {
        setStored(stored, `${tag}: matching number`);
        ctx = await openContext();
        const page = await ctx.newPage();
        await page.goto('/');
        await waitJoined(page);
        await expect(
          page.getByText(newerLine, { exact: true }),
          'joined: no newer line',
        ).toHaveCount(0);
        await expect(
          page.getByText(olderLine, { exact: true }),
          'joined: no older line',
        ).toHaveCount(0);
        const own = await ownIdentity(page);
        await expect
          .poll(() => playerIdentities(`${tag}: joined`), {
            message: 'the joined page has a player row',
            timeout: 15_000,
          })
          .toContain(own);

        setStored(changed, `${tag}: changed number`);

        await expect(
          page.locator('#status'),
          'the changed row refuses the admitted page without a reload',
        ).toHaveText(line, { timeout: 15_000 });
        await expect(page.locator('#status'), 'the line is on screen').toBeVisible();
        await expect(page.locator('#a11y-live'), 'the line is announced').toHaveText(line, {
          timeout: 15_000,
        });
        await expect(
          page.getByText(other, { exact: true }),
          'the other direction`s line is not shown',
        ).toHaveCount(0);
        await expect
          .poll(() => playerIdentities(`${tag}: after refusal`).includes(own), {
            message: 'the client ended the connection: the server deleted its player row',
            timeout: 15_000,
          })
          .toBe(false);
      } finally {
        try {
          setStored(stored, `${tag}: restore`);
        } finally {
          await ctx?.close();
        }
      }
    }

    /** A fresh page meeting `changed` shows `line`, never `other`, and never joins. */
    async function refusedOnArrival(changed: number, line: string, other: string, tag: string) {
      let ctx: BrowserContext | undefined;
      try {
        setStored(changed, `${tag}: changed number`);
        ctx = await openContext();
        const page = await ctx.newPage();
        // Another spec's row may leave meanwhile, so the claim is "no identity that was not there".
        const before = playerIdentities(`${tag}: players before`);
        await page.goto('/');
        await expect(page.locator('#status'), 'the stored number refuses the page').toHaveText(
          line,
          { timeout: 15_000 },
        );
        await expect(page.locator('#status'), 'the line is on screen').toBeVisible();
        await expect(page.locator('#a11y-live'), 'the line is announced').toHaveText(line, {
          timeout: 15_000,
        });
        await expect(
          page.getByText(other, { exact: true }),
          'the other direction`s line is not shown',
        ).toHaveCount(0);
        expect(await ownAuthTile(page), 'the refused page has no own character').toBeNull();
        expect(await sessionIdentity(page), 'the refused page has no session identity').toBe('');

        // A window of reads (7 at 500 ms spans 3 s, past the first reconnect retry), each empty.
        const reads: string[][] = [];
        await expect
          .poll(
            () => {
              reads.push(playerIdentities(`${tag}: refused`).filter((id) => !before.includes(id)));
              return reads.length;
            },
            {
              message: 'the player table is read over a window',
              intervals: [500],
              timeout: 15_000,
            },
          )
          .toBeGreaterThanOrEqual(7);
        expect(reads, 'the refused page never gets a player row').toEqual(reads.map(() => []));
        expect(await ownAuthTile(page), 'after the window: no own character').toBeNull();
        expect(await sessionIdentity(page), 'after the window: no session identity').toBe('');
      } finally {
        try {
          setStored(stored, `${tag}: restore`);
        } finally {
          await ctx?.close();
        }
      }
    }

    test('[wr261204-h.2] an admitted, joined page is refused when the owner raises the stored number', async () => {
      await refusedAfterJoin(stored + 1, newerLine, olderLine, 'raise after join');
    });

    test('[wr261204-h.1] a fresh page that meets a higher stored number never joins', async () => {
      await refusedOnArrival(stored + 1, newerLine, olderLine, 'higher on arrival');
    });

    test('[wr261204-h.1] a fresh page that meets a lower stored number never joins', async () => {
      await refusedOnArrival(stored - 1, olderLine, newerLine, 'lower on arrival');
    });

    test('[wr261204-h.2] an admitted, joined page is refused when the owner lowers the stored number', async () => {
      await refusedAfterJoin(stored - 1, olderLine, newerLine, 'lower after join');
    });

    test('[wr261204-h.1] with the number put back, a reload of a refused page joins', async () => {
      const tag = 'reload';
      let ctx: BrowserContext | undefined;
      try {
        setStored(stored + 1, `${tag}: higher number`);
        ctx = await openContext();
        const page = await ctx.newPage();
        await page.goto('/');
        await expect(page.locator('#status'), 'the higher number refuses the page').toHaveText(
          newerLine,
          { timeout: 15_000 },
        );
        await expect(page.locator('#status'), 'the line is on screen').toBeVisible();

        setStored(stored, `${tag}: matching number`);
        await expect
          .poll(() => readStored(`${tag}: stored after restore`), {
            message: 'the stored number matches again',
            timeout: 15_000,
          })
          .toBe(stored);
        // A window of page reads (7 at 500 ms spans 3 s), each with no own character.
        const tiles: GameSnap['ownAuthTile'][] = [];
        await expect
          .poll(
            async () => {
              tiles.push(await ownAuthTile(page));
              return tiles.length;
            },
            { message: 'the page is read over a window', intervals: [500], timeout: 15_000 },
          )
          .toBeGreaterThanOrEqual(7);
        expect(tiles, 'the matching row does not admit the refused page').toEqual(
          tiles.map(() => null),
        );
        await expect(page.locator('#status'), 'the refusal lasts until reload').toHaveText(
          newerLine,
        );
        await expect(page.locator('#status'), 'the line is on screen').toBeVisible();
        expect(await ownAuthTile(page), 'the refused page has not joined').toBeNull();

        await page.reload();
        await waitJoined(page);
        await expect(
          page.getByText(newerLine, { exact: true }),
          'reloaded: no newer line',
        ).toHaveCount(0);
        await expect(
          page.getByText(olderLine, { exact: true }),
          'reloaded: no older line',
        ).toHaveCount(0);
        const own = await ownIdentity(page);
        await expect
          .poll(() => playerIdentities(`${tag}: joined`), {
            message: 'the reloaded page has a player row',
            timeout: 15_000,
          })
          .toContain(own);
      } finally {
        try {
          setStored(stored, `${tag}: restore`);
        } finally {
          await ctx?.close();
        }
      }
    });
  });
