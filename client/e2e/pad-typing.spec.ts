import { type Browser, chromium, expect, type Page, test } from '@playwright/test';
import type { VButton } from '../src/input/buttons';
import { pressButton, setPressSource } from './controls';
import { installFakePad } from './pad';
import { ownerSql, sqlRows } from './stdb';

// pad-typing.spec.ts — the page's own on-screen keyboard over Profile's Name field, in a browser
// with the mocked pad: no shell, and no key pressed. The cursor is walked from the key it is on,
// read from the page again after each press. The saved name is read from the server (owner SQL), in
// the row of the page's own identity.
//
// Each test launches its own browser and closes it, so the server deletes its player row.

const FIELD = '#rename-input';
const KEYBOARD = '.mr-keys';
/** The field's `maxlength`, and the server's limit. */
const MAX_NAME = 24;
const E_ACUTE = String.fromCharCode(0x00e9);
/** How long the page may take to answer a press. */
const PRESS_MS = 5_000;
/** How long a name may take to reach the server and come back. */
const SAVE_MS = 15_000;
/** Layout rounding, in CSS pixels. */
const ROUNDING = 0.5;

interface GameSnap {
  identity: string;
  ownAuthTile: { x: number; y: number } | null;
  ownMonsters: unknown[];
  stack: { kind: string; id?: string }[];
  navActive: string | null;
}
type ProbedWindow = Window & {
  __game: () => GameSnap;
  __mrKeydowns: { key: string; trusted: boolean }[];
  __mrBlurs: number;
};

let browser: Browser | undefined;

test.afterEach(async () => {
  await browser?.close();
  browser = undefined;
});

/** The game in a browser of its own, joined, with the fake pad as the source of every press and a
 *  record of every keydown the page hears. */
async function openGame(height: number): Promise<Page> {
  browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1280, height } });
  await installFakePad(ctx);
  await ctx.addInitScript(() => {
    const heard: ProbedWindow['__mrKeydowns'] = [];
    (window as unknown as ProbedWindow).__mrKeydowns = heard;
    window.addEventListener(
      'keydown',
      (e) => {
        heard.push({ key: e.key, trusted: e.isTrusted });
      },
      true,
    );
  });
  const page = await ctx.newPage();
  setPressSource(page, 'pad');
  await page.goto('/');
  await page.waitForFunction(
    () => {
      const w = window as unknown as Partial<ProbedWindow>;
      if (!w.__game) return false;
      const g = w.__game();
      return g.identity !== '' && g.ownAuthTile !== null && g.ownMonsters.length > 0;
    },
    null,
    { timeout: 30_000 },
  );
  return page;
}

/** The open screens, the lowest first. */
const screens = (page: Page): Promise<(string | undefined)[]> =>
  page.evaluate(() =>
    (window as unknown as ProbedWindow)
      .__game()
      .stack.filter((f) => f.kind === 'screen')
      .map((f) => f.id),
  );

const menuCursor = (page: Page): Promise<string | null> =>
  page.evaluate(() => (window as unknown as ProbedWindow).__game().navActive);

/** Start, Down to Profile, A: the focus is on Name with no keyboard up. A again opens it. */
async function openKeyboardOnName(page: Page): Promise<void> {
  await pressButton(page, 'Start');
  await expect
    .poll(() => screens(page), { message: 'Start opens the menu', timeout: PRESS_MS })
    .toEqual(['menuView']);
  const rows = await page.locator('#menu-rows [role="option"]').count();
  for (let presses = 0; presses < rows; presses += 1) {
    const from = await menuCursor(page);
    if (from === 'profile') break;
    await pressButton(page, 'Down');
    await expect
      .poll(() => menuCursor(page), { message: 'Down moves the cursor', timeout: PRESS_MS })
      .not.toBe(from);
  }
  expect(await menuCursor(page), 'the cursor is on Profile').toBe('profile');

  await pressButton(page, 'A');
  await expect(page.locator(FIELD), 'Profile opens with the focus on Name').toBeFocused({
    timeout: PRESS_MS,
  });
  expect(await page.locator(KEYBOARD).count(), 'the focus alone opens no keyboard').toBe(0);

  await pressButton(page, 'A');
  await expect(page.locator(KEYBOARD), 'A on Name opens the keyboard').toBeVisible({
    timeout: PRESS_MS,
  });
}

interface KeysSeen {
  readonly rows: string[][];
  readonly row: number;
  readonly col: number;
}

/** The keyboard's keys by row, and where its cursor is. */
const readKeys = (page: Page): Promise<KeysSeen> =>
  page.evaluate(() => {
    const rows = [...document.querySelectorAll('.mr-keys .mr-keys-row')].map((row) => [
      ...row.querySelectorAll<HTMLElement>('.mr-key'),
    ]);
    const active = rows.map((keys) => keys.findIndex((k) => k.classList.contains('is-active')));
    const row = active.findIndex((col) => col >= 0);
    if (row < 0) throw new Error('the keyboard shows no cursor');
    return {
      rows: rows.map((keys) => keys.map((k) => k.dataset.key ?? '')),
      row,
      col: active[row] ?? -1,
    };
  });

/** Whether the shorter way round from `from` to `to`, of `length` places, is forward. */
const isForward = (from: number, to: number, length: number): boolean =>
  (to - from + length) % length <= length / 2;

/** Walk the cursor to `key` with the D-pad (the row, then the place in it) and press A on it. */
async function pressKey(page: Page, key: string): Promise<void> {
  const place = (at: KeysSeen): string => `${at.row},${at.col}`;
  let at = await readKeys(page);
  const limit = at.rows.length + Math.max(...at.rows.map((keys) => keys.length));
  for (let presses = 0; at.rows[at.row]?.[at.col] !== key; presses += 1) {
    const { rows, row, col } = at;
    const wantedRow = rows.findIndex((keys) => keys.includes(key));
    if (wantedRow < 0) throw new Error(`the keyboard shows no key ${key}`);
    if (presses >= limit) throw new Error(`${key}: not reached in ${limit} presses`);
    const keys = rows[row] ?? [];
    let button: VButton;
    if (row !== wantedRow) button = isForward(row, wantedRow, rows.length) ? 'Down' : 'Up';
    else button = isForward(col, keys.indexOf(key), keys.length) ? 'Right' : 'Left';
    await pressButton(page, button);
    await expect
      .poll(async () => place(await readKeys(page)), {
        message: `${button} moves the cursor from ${keys[col]}`,
        timeout: PRESS_MS,
      })
      .not.toBe(place(at));
    at = await readKeys(page);
  }
  await pressButton(page, 'A');
}

async function expectTyped(page: Page, text: string): Promise<void> {
  await expect(page.locator(FIELD), `the field holds "${text}"`).toHaveValue(text, {
    timeout: PRESS_MS,
  });
  await expect(page.locator(FIELD), 'the field keeps the focus').toBeFocused();
}

/** The field's box, the box round the keyboard and all its keys, and what is drawn at the field's
 *  centre. */
const readPlaces = (page: Page) =>
  page.evaluate(() => {
    const field = document.getElementById('rename-input');
    const keyboard = document.querySelector('.mr-keys');
    if (field === null || keyboard === null) throw new Error('no field or no keyboard');
    const boxes = [keyboard, ...keyboard.querySelectorAll('.mr-key')].map((el) =>
      el.getBoundingClientRect(),
    );
    const { left, top, right, bottom } = field.getBoundingClientRect();
    return {
      field: { left, top, right, bottom },
      keys: {
        left: Math.min(...boxes.map((b) => b.left)),
        top: Math.min(...boxes.map((b) => b.top)),
        right: Math.max(...boxes.map((b) => b.right)),
        bottom: Math.max(...boxes.map((b) => b.bottom)),
      },
      atCentre: document.elementFromPoint((left + right) / 2, (top + bottom) / 2)?.id ?? null,
      window: { width: innerWidth, height: innerHeight },
    };
  });

/** The server's `player.name` of the page's own identity. */
async function expectSaved(page: Page, name: string): Promise<void> {
  const bare = (id: string): string => id.trim().toLowerCase().replace(/^0x/, '');
  const own = bare(
    await page.evaluate(() => (window as unknown as ProbedWindow).__game().identity),
  );
  const saved = (): string | undefined =>
    sqlRows(ownerSql('SELECT identity, name FROM player', 'the name'), 'the name')
      .find((row) => bare(row.identity ?? '') === own)
      ?.name?.replace(/^"|"$/g, '');
  await expect.poll(saved, { message: 'the server saves the name', timeout: SAVE_MS }).toBe(name);
}

for (const height of [720, 800]) {
  test(`at 1280 by ${height}, a name typed on the page's own keyboard with the pad alone is saved on the server, with the field uncovered [sws-10.4]`, async () => {
    test.setTimeout(180_000);
    const digits = String(Date.now() % 1_000_000).padStart(6, '0');
    const name = `Zo${E_ACUTE}${digits}`;
    expect(name.length, 'the name fits the field').toBeLessThanOrEqual(MAX_NAME);
    const page = await openGame(height);
    await openKeyboardOnName(page);
    await expectTyped(page, '');
    expect(await screens(page), 'Profile is the top screen').toEqual(['menuView', 'profileView']);

    const { field, keys, atCentre, window: view } = await readPlaces(page);
    expect(view, 'the window has the size under test').toEqual({ width: 1280, height });
    expect(
      keys.top >= field.bottom || keys.bottom <= field.top,
      `the keyboard is clear of the field: ${JSON.stringify({ field, keys })}`,
    ).toBe(true);
    expect(atCentre, 'nothing is drawn over the field').toBe('rename-input');
    expect(keys.left, 'the left edge is in the window').toBeGreaterThanOrEqual(-ROUNDING);
    expect(keys.top, 'the top edge is in the window').toBeGreaterThanOrEqual(-ROUNDING);
    expect(keys.right, 'the right edge is in the window').toBeLessThanOrEqual(1280 + ROUNDING);
    expect(keys.bottom, 'the bottom edge is in the window').toBeLessThanOrEqual(height + ROUNDING);
    expect(keys.bottom - keys.top, 'it takes at most half the window').toBeLessThanOrEqual(
      height / 2 + ROUNDING,
    );

    await pressKey(page, 'shift');
    for (const key of ['Z', 'o', 'x']) await pressKey(page, key);
    await expectTyped(page, 'Zox');
    await pressButton(page, 'X');
    await expectTyped(page, 'Zo');
    for (const key of [E_ACUTE, ...digits]) await pressKey(page, key);
    await expectTyped(page, name);

    await pressButton(page, 'Start');
    await expect(page.locator(KEYBOARD), 'Start closes the keyboard').toHaveCount(0, {
      timeout: PRESS_MS,
    });
    await expectSaved(page, name);
    await expect(page.locator('#rename-current bdi'), 'Profile shows the name').toHaveText(name, {
      timeout: SAVE_MS,
    });
    expect(await screens(page), 'Profile is still open').toEqual(['menuView', 'profileView']);

    await pressButton(page, 'B');
    await expect
      .poll(() => screens(page), { message: 'B closes Profile alone', timeout: PRESS_MS })
      .toEqual(['menuView']);

    // Done's own Enter shows that the record hears a keydown; no player's key is in it.
    expect(
      await page.evaluate(() => (window as unknown as ProbedWindow).__mrKeydowns),
      'no key was pressed',
    ).toEqual([{ key: 'Enter', trusted: false }]);
  });
}

test("the pointer presses keys of the page's own keyboard with the focus left in the field, and Done saves the name [sws-10.4]", async () => {
  test.setTimeout(120_000);
  const page = await openGame(720);
  await openKeyboardOnName(page);
  await page.evaluate(() => {
    const w = window as unknown as ProbedWindow;
    w.__mrBlurs = 0;
    document.getElementById('rename-input')?.addEventListener('blur', () => {
      w.__mrBlurs += 1;
    });
  });
  const blurs = (): Promise<number> =>
    page.evaluate(() => (window as unknown as ProbedWindow).__mrBlurs);
  const click = async (key: string): Promise<void> => {
    const box = await page.locator(`${KEYBOARD} .mr-key[data-key="${key}"]`).boundingBox();
    if (box === null) throw new Error(`the keyboard shows no key ${key}`);
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  };

  await click('m');
  await expectTyped(page, 'm');
  await click('o');
  await expectTyped(page, 'mo');
  await click('done');
  await expect(page.locator(KEYBOARD), 'Done closes the keyboard').toHaveCount(0, {
    timeout: PRESS_MS,
  });
  await expect(page.locator(FIELD), 'the field has the focus after Done').toBeFocused();
  expect(await blurs(), 'the field never lost the focus').toBe(0);
  await expectSaved(page, 'mo');

  await page.locator(FIELD).blur();
  expect(await blurs(), 'a lost focus is counted').toBe(1);
});
