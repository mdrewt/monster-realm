import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { ownerSql, sqlRows } from '../../client/e2e/stdb';
import { type ShellApp, type ShellWindow, shellDriver } from './driver';
import { type SteamRig, type SteamState, startSteamRig } from './steamRig';

// steam.spec.ts: the desktop shell signing its player in to the official server through Steam, from
// outside. A stand-in Steam client reads its state from a control file; the account service, its
// Steam fake and the official database are the rig's. The game page is the production client, so
// who joined is read from the database, never from the page.
//
// One official database for the whole file, tests run serially. Each test reads the `player`
// identities on entry, judges by what is new, makes its own user-data dir, closes its app in a
// finally, then waits until no player of its own is left. No fixed sleep: every wait has a bound.
// No token reaches a message or a log: a check reads the kind of an answer and never its token.

test.skip(shellDriver().shell !== 'electron', 'only the Electron app signs in through Steam');

test.describe.configure({ mode: 'serial' });

/** How long a closed app's connection may take to end on the server. */
const SESSION_END_MS = 15_000;
/** How long a refused sign-in is watched for a late effect. */
const HOLD_MS = 3_000;
/** How long a sign-in and its join may take to show on the server. */
const JOIN_MS = 45_000;
/** How long the sign-in screen may take to come up or go down. */
const SCREEN_MS = 45_000;
/** How long one page expression may take to answer. */
const ANSWER_MS = 10_000;
/** How long the shell may take to answer an ask for the token. */
const TOKEN_MS = 30_000;

const ENTRY = 'button[data-action="official"]';
const ENTRY_TEXT = 'Play on the official server';
const SIGN_IN_TITLE = 'Sign in to play';
const NOT_OWNED_TITLE = 'You need to own Monster Realm on Steam';
const NOT_RUNNING_LINE = 'Steam is not running. Start Steam, then sign in again.';
const REFUSED_LINE =
  'Steam did not sign you in for this game. Sign in to Steam with the account that owns Monster Realm, then try again in a few minutes.';

/** The sign-in screen as the page shows it; `problem` says why it could not be read. */
interface Screen {
  readonly up: boolean;
  readonly title: string;
  readonly line: string;
  readonly rows: readonly string[];
  readonly problem: string | null;
}

/** One running app and what the rig read before it started. */
interface Session {
  readonly app: ShellApp;
  readonly rig: SteamRig;
  readonly steamFile: string;
  readonly playersBefore: readonly string[];
  readonly authenticationsBefore: number;
}

const SCREEN_DOWN: Screen = { up: false, title: '', line: '', rows: [], problem: null };

function screenUp(title: string, line: string, rows: readonly string[]): Screen {
  return { up: true, title, line, rows, problem: null };
}

const READ_SCREEN = `(() => {
  const down = { up: false, title: '', line: '', rows: [] };
  const overlay = document.querySelector('#menu-overlay');
  if (overlay === null) return { ...down, problem: 'the page has no #menu-overlay' };
  const style = getComputedStyle(overlay);
  const box = overlay.getBoundingClientRect();
  if (style.visibility !== 'visible' || box.width === 0 || box.height === 0) {
    return { ...down, problem: null };
  }
  const text = (selector) => (overlay.querySelector(selector)?.textContent ?? '').trim();
  return {
    up: true,
    title: text('.mr-frame-title'),
    line: text('.mr-frame-feedback'),
    rows: Array.from(
      overlay.querySelectorAll('#menu-rows [data-nav-key]'),
      (row) => row.getAttribute('data-nav-key') ?? '',
    ),
    problem: null,
  };
})()`;

/** Names (never values) of the page's storage entries that hold three joined base64url parts. */
const TOKEN_SHAPED_KEYS = `(() => {
  const shape = /[A-Za-z0-9_-]{8,}[.][A-Za-z0-9_-]{8,}[.][A-Za-z0-9_-]{8,}/;
  const found = [];
  for (const [name, store] of [['local', localStorage], ['session', sessionStorage]]) {
    for (let i = 0; i < store.length; i += 1) {
      const key = store.key(i) ?? '';
      if (shape.test(store.getItem(key) ?? '')) found.push(name + ':' + key);
    }
  }
  return found;
})()`;

/** Ask the shell for the token and keep the answer's kind and member names alone. */
const ASK_TOKEN = `(async () => {
  try {
    const answer = await globalThis.__MR_SHELL_HOST__.accountToken();
    if (answer === null || typeof answer !== 'object') {
      return { kind: 'not an object: ' + typeof answer, members: [] };
    }
    return { kind: String(answer.kind), members: Object.keys(answer).sort() };
  } catch (error) {
    return { kind: 'rejected: ' + String(error), members: [] };
  }
})()`;

let started: SteamRig | undefined;

function startedRig(): SteamRig {
  if (started === undefined) throw new Error('the Steam rig did not start (see beforeAll)');
  return started;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Evaluate `expression` within `ms`; a refusal or a silence throws saying what was asked and why. */
async function ask<T>(win: ShellWindow, what: string, expression: string, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer within ${ms} ms`)), ms);
  });
  try {
    return await Promise.race([win.evaluate<T>(expression), late]);
  } catch (error) {
    throw new Error(`${what}: ${messageOf(error)}`);
  } finally {
    clearTimeout(timer);
  }
}

/** The sign-in screen now. A read that fails is a screen with a problem, equal to no expected one. */
async function readScreen(win: ShellWindow): Promise<Screen> {
  try {
    return await ask<Screen>(win, 'reading the sign-in screen', READ_SCREEN, ANSWER_MS);
  } catch (error) {
    return { ...SCREEN_DOWN, problem: messageOf(error) };
  }
}

async function expectScreen(win: ShellWindow, wanted: Screen, label: string): Promise<void> {
  await expect.poll(() => readScreen(win), { message: label, timeout: SCREEN_MS }).toEqual(wanted);
}

function askToken(win: ShellWindow, label: string): Promise<{ kind: string; members: string[] }> {
  return ask(win, `${label}: asking the shell for the token`, ASK_TOKEN, TOKEN_MS);
}

/** Let pending I/O run between two reads. */
function yieldTurn(): Promise<void> {
  return new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
}

/** Run `check` repeatedly (at least three reads) until HOLD_MS has passed. */
async function holdFor(check: (read: number) => Promise<void>): Promise<void> {
  const until = Date.now() + HOLD_MS;
  let reads = 0;
  while (reads < 3 || Date.now() < until) {
    await check(reads);
    reads += 1;
    await yieldTurn();
  }
}

/** The official database's players that were not there before the session. */
function newPlayers(session: Session, label: string): string[] {
  return session.rig.players(label).filter((id) => !session.playersBefore.includes(id));
}

/** The suite's own world: its address, and the identities in its `player` table. */
function ownWorld(): { uri: string; db: string } {
  const uri = process.env.MR_DESKTOP_URI?.trim() ?? '';
  const db = process.env.MR_DESKTOP_DB?.trim() ?? '';
  if (uri === '' || db === '') throw new Error('MR_DESKTOP_URI and MR_DESKTOP_DB must be set');
  return { uri, db };
}

function ownWorldPlayers(label: string): string[] {
  return sqlRows(ownerSql('SELECT * FROM player', label), label).map((row) => row.identity ?? '');
}

/** Run `body` in an app of its own beside Steam in `state`; then quit it, remove its directory and
 *  wait until the players it brought to the official database are gone. */
async function withSteam(
  state: SteamState,
  label: string,
  body: (session: Session) => Promise<void>,
): Promise<void> {
  const rig = startedRig();
  const playersBefore = rig.players(`${label}: players before`);
  const authenticationsBefore = await rig.authentications();
  const steamFile = rig.steamFile(state);
  const dir = mkdtempSync(join(tmpdir(), 'mr-desktop-steam-e2e-'));
  try {
    const app = await shellDriver().start(dir, { steam: steamFile });
    try {
      await body({ app, rig, steamFile, playersBefore, authenticationsBefore });
    } finally {
      await app.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
  await expect
    .poll(
      () =>
        rig.players(`${label}: players after close`).filter((id) => !playersBefore.includes(id)),
      { message: `${label}: the closed app leaves no player behind`, timeout: SESSION_END_MS },
    )
    .toEqual([]);
}

/** Click the launcher's official entry once and return the game window it opens. */
async function openOfficial(app: ShellApp, label: string): Promise<ShellWindow> {
  const launcher = await app.window('launcher');
  await expect
    .poll(
      () =>
        ask<unknown>(
          launcher,
          `${label}: reading the official entry`,
          `Array.from(document.querySelectorAll('${ENTRY}'), (b) => ({ text: (b.textContent ?? '').trim(), disabled: b.disabled }))`,
          ANSWER_MS,
        ),
      { message: `${label}: the launcher offers the official server`, timeout: 15_000 },
    )
    .toEqual([{ text: ENTRY_TEXT, disabled: false }]);
  // The click runs after the answer, so the launcher closing cannot cut the answer short.
  await ask<boolean>(
    launcher,
    `${label}: clicking the official entry`,
    `(() => { const b = document.querySelector('${ENTRY}'); setTimeout(() => b.click(), 0); return true; })()`,
    ANSWER_MS,
  );
  try {
    return await app.window('game');
  } catch (error) {
    const status = await ask<string>(
      launcher,
      'reading the entry status',
      `document.querySelector('[data-status="official"]')?.textContent ?? ''`,
      ANSWER_MS,
    ).catch(messageOf);
    throw new Error(`${label}: ${messageOf(error)}; the launcher says: ${JSON.stringify(status)}`);
  }
}

async function expectJoined(session: Session, label: string): Promise<void> {
  await expect
    .poll(() => newPlayers(session, `${label}: join`).length, {
      message: `${label}: exactly one new player row appears in the official database`,
      timeout: JOIN_MS,
    })
    .toBe(1);
}

test.beforeAll(async () => {
  test.setTimeout(900_000);
  started = await startSteamRig();
});

test.afterAll(async () => {
  test.setTimeout(120_000);
  await started?.stop();
});

test('[acs-12.1] with Steam running one click on the official entry joins the official server with no prompt', async () => {
  test.setTimeout(180_000);
  await withSteam('owner', 'owner', async (session) => {
    const { app, rig, authenticationsBefore } = session;
    const game = await openOfficial(app, 'owner');

    const until = Date.now() + JOIN_MS;
    let joined: string[] = [];
    for (;;) {
      // Read once more after the row exists: the last read is the one with the player joined.
      expect(await readScreen(game), 'owner: the sign-in screen is never up').toEqual(SCREEN_DOWN);
      if (joined.length > 0) break;
      if (Date.now() >= until) {
        throw new Error(`owner: no player row in the official database within ${JOIN_MS} ms`);
      }
      joined = newPlayers(session, 'owner: join');
      await yieldTurn();
    }
    expect(joined.length, 'owner: one new player row').toBe(1);

    expect(
      await ask<unknown>(
        game,
        'owner: reading the shell document',
        'globalThis.__MR_SHELL_CONFIG__.connection',
        ANSWER_MS,
      ),
      'owner: the page is on the official target of the build',
    ).toEqual({ uri: rig.uri, db: rig.db, kind: 'official' });
    expect(
      (await askToken(game, 'owner')).kind,
      'owner: the official window is answered a token',
    ).toBe('token');
    expect(
      (await rig.authentications()) - authenticationsBefore,
      'owner: Steam was asked about one ticket',
    ).toBe(1);
    expect(
      await ask<string[]>(game, 'owner: reading the storage', TOKEN_SHAPED_KEYS, ANSWER_MS),
      'owner: no token is kept in the storage of the page',
    ).toEqual([]);
    expect(await app.externalOpens(), 'owner: no browser was opened').toEqual([]);
  });
});

test('[acs-12.2] with Steam not running the sign-in screen says so and nothing joins until Steam runs and the player signs in', async () => {
  test.setTimeout(240_000);
  await withSteam('not-running', 'no Steam', async (session) => {
    const { app, rig, steamFile, authenticationsBefore } = session;
    const wanted = screenUp(SIGN_IN_TITLE, NOT_RUNNING_LINE, ['signIn']);
    const game = await openOfficial(app, 'no Steam');
    await expectScreen(game, wanted, 'no Steam: the sign-in screen is up with the reason');

    await holdFor(async (read) => {
      const at = `no Steam: read ${read + 1}`;
      expect(newPlayers(session, at), `${at}, no player joined`).toEqual([]);
      expect(await readScreen(game), `${at}, the screen stays up`).toEqual(wanted);
    });
    expect(
      (await rig.authentications()) - authenticationsBefore,
      'no Steam: no ticket was exchanged',
    ).toBe(0);

    rig.setSteam(steamFile, 'owner');
    await game.press('Enter');
    await expectJoined(session, 'no Steam: after Steam started');
    await expectScreen(game, SCREEN_DOWN, 'no Steam: the screen goes down after the join');
  });
});

test('[acs-12.2] a refused exchange shows the not-owned screen with the reason and joins nothing and is not asked again at once', async () => {
  test.setTimeout(240_000);
  await withSteam('stranger', 'stranger', async (session) => {
    const { app, rig, authenticationsBefore } = session;
    const wanted = screenUp(NOT_OWNED_TITLE, REFUSED_LINE, ['signIn', 'store']);
    const game = await openOfficial(app, 'stranger');
    await expectScreen(game, wanted, 'stranger: the not-owned screen is up with the reason');
    await holdFor(async (read) => {
      const at = `stranger: read ${read + 1}`;
      expect(newPlayers(session, at), `${at}, no player joined`).toEqual([]);
      expect(await readScreen(game), `${at}, the screen stays up`).toEqual(wanted);
    });
    expect(
      (await rig.authentications()) - authenticationsBefore,
      'stranger: Steam was asked about one ticket',
    ).toBe(1);

    await game.press('Enter');
    await holdFor(async (read) => {
      const at = `stranger: after Enter, read ${read + 1}`;
      expect(
        (await rig.authentications()) - authenticationsBefore,
        `${at}, the refusal is held`,
      ).toBe(1);
      expect(newPlayers(session, at), `${at}, no player joined`).toEqual([]);
    });
    await expectScreen(game, wanted, 'stranger: the screen is up after Enter');

    // The page's own ask reaches the shell whatever Enter did, and gets the held refusal.
    expect((await askToken(game, 'stranger')).kind, 'stranger: the held answer').toBe('refused');
    expect(
      (await rig.authentications()) - authenticationsBefore,
      'stranger: the held answer asks Steam nothing',
    ).toBe(1);
  });
});

test('[acs-12.2] the shell answers no token to the launcher or to a game window on another server', async () => {
  test.setTimeout(180_000);
  const { uri, db } = ownWorld();
  const before = ownWorldPlayers('other server: players before');
  const added = (label: string): string[] =>
    ownWorldPlayers(label).filter((id) => !before.includes(id));
  await withSteam('owner', 'other server', async ({ app, rig, authenticationsBefore }) => {
    const launcher = await app.window('launcher');
    expect(
      await ask<string>(
        launcher,
        'other server: reading the launcher bridge',
        'typeof globalThis.__MR_SHELL_HOST__',
        ANSWER_MS,
      ),
      'other server: the launcher page has no game bridge',
    ).toBe('undefined');

    await expect
      .poll(
        () =>
          ask<string | null>(
            launcher,
            'other server: reading the focus',
            'document.activeElement?.dataset?.field ?? null',
            ANSWER_MS,
          ),
        { message: 'other server: the focus is on the address field', timeout: 5_000 },
      )
      .toBe('uri');
    await launcher.type(uri);
    await launcher.press('ArrowDown');
    await launcher.type(db);
    await launcher.press('Enter');
    const game = await app.window('game');
    await expect
      .poll(() => added('other server: join').length, {
        message: 'other server: the page joins the world of the suite',
        timeout: JOIN_MS,
      })
      .toBe(1);

    expect(await askToken(game, 'other server'), 'other server: no token, no reason').toEqual({
      kind: 'none',
      members: ['kind'],
    });
    expect(
      (await rig.authentications()) - authenticationsBefore,
      'other server: no ticket was exchanged',
    ).toBe(0);
  });
  await expect
    .poll(() => added('other server: players after close'), {
      message: 'other server: the closed app leaves no player behind',
      timeout: SESSION_END_MS,
    })
    .toEqual([]);
});

// --- A world's one-use ticket ---------------------------------------------------------------
//
// Only an app built with world tickets has the verb. The world is a pinned invite to a port where
// nothing listens: its page never connects, so every ticket asked for is one a test asked for.
// A ticket goes from the page to `rig.redeem` and nowhere else.

const NO_WORLD_TICKETS =
  'needs the app built with world tickets: just world_tickets=on desktop-e2e electron';

interface PinnedInvite {
  readonly uri: string;
  readonly db: string;
  readonly fingerprint: string;
}

/** The bridge's answer to an ask for a ticket. `ticket` must reach no message and no log. */
interface TicketAnswer {
  readonly kind: string;
  readonly members: readonly string[];
  readonly ticket: string | null;
}

const ASK_WORLD_TICKET = `(async () => {
  try {
    const answer = await globalThis.__MR_SHELL_HOST__.worldTicket();
    if (answer === null || typeof answer !== 'object') {
      return { kind: 'not an object: ' + typeof answer, members: [], ticket: null };
    }
    const held = answer.kind === 'ticket' && typeof answer.ticket === 'string';
    return {
      kind: String(answer.kind),
      members: Object.keys(answer).sort(),
      ticket: held ? answer.ticket : null,
    };
  } catch (error) {
    return { kind: 'rejected: ' + String(error), members: [], ticket: null };
  }
})()`;

function askWorldTicket(win: ShellWindow, label: string): Promise<TicketAnswer> {
  return ask(win, `${label}: asking the shell for a world ticket`, ASK_WORLD_TICKET, TOKEN_MS);
}

/** What a check may show of an answer: everything but the ticket. */
function shown({ kind, members }: TicketAnswer): { kind: string; members: readonly string[] } {
  return { kind, members };
}

function ticketOf(answer: TicketAnswer, label: string): string {
  if (answer.ticket === null) throw new Error(`${label}: the answer holds no ticket`);
  return answer.ticket;
}

/** A loopback port nothing listens on now. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const at = probe.address();
      probe.close(() =>
        typeof at === 'object' && at !== null
          ? resolve(at.port)
          : reject(new Error('no port was assigned')),
      );
    });
  });
}

/** Open `invite` from the launcher page and return the game's own page: the shell first knocks at
 *  the world's door from a hidden window at another path of the same origin. */
async function openPinned(
  app: ShellApp,
  invite: PinnedInvite,
  label: string,
): Promise<ShellWindow> {
  const launcher = await app.window('launcher');
  expect(
    await ask<unknown>(
      launcher,
      `${label}: opening the invite`,
      `globalThis.__MR_LAUNCHER__.openWorld(${JSON.stringify(invite)})`,
      SCREEN_MS,
    ),
    `${label}: the shell opens the invite`,
  ).toEqual({ ok: true });

  const wanted = `${shellDriver().origins.game}/`;
  let game: ShellWindow | undefined;
  const address = async (): Promise<string> => {
    try {
      game = await app.window('game', ANSWER_MS);
      return await ask<string>(game, `${label}: reading the address`, 'location.href', ANSWER_MS);
    } catch (error) {
      // The page of the knock may go away under the read.
      return messageOf(error);
    }
  };
  await expect
    .poll(address, { message: `${label}: the game window opens`, timeout: SCREEN_MS })
    .toBe(wanted);
  if (game === undefined) throw new Error(`${label}: no game window was kept`);
  return game;
}

test("[rb-176.1] the page of a pinned world is answered a ticket issued for the pin's name and no address", async () => {
  test.skip(process.env.MR_E2E_WORLD_TICKETS !== '1', NO_WORLD_TICKETS);
  test.setTimeout(180_000);
  const label = 'world ticket';
  const port = await freePort();
  const db = 'pinned-ticket';
  const fingerprint = 'a1'.repeat(32);
  await withSteam('owner', label, async ({ app, rig }) => {
    const before = await rig.ticketRequests();
    const game = await openPinned(app, { uri: `wss://127.0.0.1:${port}`, db, fingerprint }, label);
    expect(
      await ask<string[]>(
        game,
        `${label}: reading the bridge`,
        'Object.keys(globalThis.__MR_SHELL_HOST__).sort()',
        ANSWER_MS,
      ),
      `${label}: the verbs of the bridge`,
    ).toEqual([
      'accountToken',
      'openExternal',
      'overlayOpen',
      'saveFile',
      'showKeyboard',
      'worldTicket',
    ]);

    const first = await askWorldTicket(game, label);
    expect(shown(first), `${label}: a ticket and nothing beside it`).toEqual({
      kind: 'ticket',
      members: ['kind', 'ticket'],
    });
    expect((await rig.ticketRequests()) - before, `${label}: one ask is one request`).toBe(1);
    const name = `spki:${fingerprint}/${db}`;
    expect(
      await rig.redeem(ticketOf(first, label), [name]),
      `${label}: the ticket is for the pinned certificate`,
    ).toBe(name);

    const second = await askWorldTicket(game, `${label}: again`);
    expect(shown(second), `${label}: the second ask is answered a ticket`).toEqual({
      kind: 'ticket',
      members: ['kind', 'ticket'],
    });
    expect(
      await rig.redeem(ticketOf(second, label), [
        `ip:127.0.0.1:${port}/${db}`,
        `dns:localhost:${port}/${db}`,
      ]),
      `${label}: no ticket is for the address`,
    ).toBeUndefined();
  });
});

test('[rb-176.2] the page of the official server is answered no ticket and nothing is requested for it', async () => {
  test.skip(process.env.MR_E2E_WORLD_TICKETS !== '1', NO_WORLD_TICKETS);
  test.setTimeout(180_000);
  const label = 'official ticket';
  await withSteam('owner', label, async ({ app, rig }) => {
    const before = await rig.ticketRequests();
    const game = await openOfficial(app, label);
    // The control: this window is signed in, so the missing sign-in is not what gives no ticket.
    expect((await askToken(game, label)).kind, `${label}: the window has its token`).toBe('token');

    expect(shown(await askWorldTicket(game, label)), `${label}: no ticket, no reason`).toEqual({
      kind: 'none',
      members: ['kind'],
    });
    await holdFor(async (read) => {
      expect(
        (await rig.ticketRequests()) - before,
        `${label}: read ${read + 1}, no ticket was requested`,
      ).toBe(0);
    });
  });
});

test('[rb-176.3] with Steam not running a world page is told so with no request and gets a ticket once Steam runs', async () => {
  test.skip(process.env.MR_E2E_WORLD_TICKETS !== '1', NO_WORLD_TICKETS);
  test.setTimeout(240_000);
  const label = 'ticket without Steam';
  const port = await freePort();
  const invite: PinnedInvite = {
    uri: `wss://127.0.0.1:${port}`,
    db: 'pinned-no-steam',
    fingerprint: 'c3'.repeat(32),
  };
  await withSteam('not-running', label, async ({ app, rig, steamFile }) => {
    const before = await rig.ticketRequests();
    const game = await openPinned(app, invite, label);
    expect(shown(await askWorldTicket(game, label)), `${label}: the reason alone`).toEqual({
      kind: 'steam-not-running',
      members: ['kind'],
    });
    expect((await rig.ticketRequests()) - before, `${label}: nothing was requested`).toBe(0);

    rig.setSteam(steamFile, 'owner');
    await expect
      .poll(async () => (await askWorldTicket(game, `${label}: Steam started`)).kind, {
        message: `${label}: asking again is answered a ticket`,
        timeout: SCREEN_MS,
      })
      .toBe('ticket');
    expect((await rig.ticketRequests()) - before, `${label}: one request for the ticket`).toBe(1);
  });
});
