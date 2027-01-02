import { randomUUID } from 'node:crypto';
import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { ownerSql, sqlRows } from '../../client/e2e/stdb';
import { OWNERSHIP_STORE_URL } from '../../client/src/ui/claimModel';
import { worldEntryFromText, worldEntryFromValue } from '../launcher/src/worldEntry';
import { type ShellApp, type ShellWindow, shellDriver } from './driver';

// shell.spec.ts: the desktop shell from outside, through ShellDriver alone, run once per shell
// (Electron or Tauri, the driver chosen by `shellDriver()`). Each window's origin is the driver's,
// never a literal. The game page is the production client (no dev hook), so who the page joined
// as is read from the server's `player` table, never from the page.
//
// SHARED-WORLD HYGIENE: one loopback world for the whole file, tests run serially. Each test
// reads the `player` identities on entry, makes its own user-data dir, closes its app in a
// finally, then waits until no identity outside the entry set is left. No fixed sleep: every wait
// polls a predicate with a bound.

test.describe.configure({ mode: 'serial' });

/** How long a closed app's connection may take to end on the server. */
const SESSION_END_MS = 15_000;
/** How long a refused action is watched for a late effect. */
const HOLD_MS = 3_000;
/** How long a join may take to show on the server. */
const JOIN_MS = 30_000;

function world(): { uri: string; db: string } {
  const uri = process.env.MR_DESKTOP_URI?.trim() ?? '';
  const db = process.env.MR_DESKTOP_DB?.trim() ?? '';
  if (uri === '' || db === '') throw new Error('MR_DESKTOP_URI and MR_DESKTOP_DB must be set');
  return { uri, db };
}

/** The world's origin as the policy names it: scheme and authority lower-cased, no path. */
function worldOrigin(uri: string): string {
  const match = /^wss?:\/\/[^/]+/i.exec(uri);
  if (match === null) throw new Error(`MR_DESKTOP_URI is not a ws(s) address: ${uri}`);
  return match[0].toLowerCase();
}

/** The world's HTTP origin: the same host and port, ws -> http, wss -> https. */
function worldHttpOrigin(uri: string): string {
  return worldOrigin(uri).replace(/^ws/, 'http');
}

/** An identity as lowercase hex without a `0x`. */
function bareHex(identity: string): string {
  const lower = identity.trim().toLowerCase();
  return lower.startsWith('0x') ? lower.slice(2) : lower;
}

/** The `player` table's identities, lowercase hex without a `0x`. */
function playerIdentities(label: string): string[] {
  return sqlRows(ownerSql('SELECT * FROM player', label), label).map((row) =>
    bareHex(row.identity ?? ''),
  );
}

/** Identities in the `player` table that were not in `before`. */
function newPlayers(before: readonly string[], label: string): string[] {
  return playerIdentities(label).filter((id) => !before.includes(id));
}

function rowsFor(identity: string, label: string): number {
  return playerIdentities(label).filter((id) => id === identity).length;
}

function freshUserDataDir(): string {
  return mkdtempSync(join(tmpdir(), 'mr-desktop-e2e-'));
}

/** Remove a test's directory. Retried: under Tauri, WebKit's helpers can outlive `withApp` a
 *  moment. */
function removeDir(dir: string): void {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

/** Let pending I/O run between two reads of a hold. */
function yieldTurn(): Promise<void> {
  return new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
}

/** Run `check` repeatedly (at least three reads) until `ms` has passed: the state holds, not
 *  merely holds once. */
async function holdFor(ms: number, check: (read: number) => Promise<void>): Promise<void> {
  const until = Date.now() + ms;
  let reads = 0;
  while (reads < 3 || Date.now() < until) {
    await check(reads);
    reads += 1;
    await yieldTurn();
  }
}

/** Wait until no identity outside `before` is left in the `player` table. */
async function expectNoPlayerLeft(before: readonly string[], label: string): Promise<void> {
  await expect
    .poll(() => newPlayers(before, `${label}: players after close`), {
      message: `${label}: the closed app leaves no player behind`,
      timeout: SESSION_END_MS,
    })
    .toEqual([]);
}

/** Start the shell on `dir`, run `body`, and always quit the app. */
async function withApp(dir: string, body: (app: ShellApp) => Promise<void>): Promise<void> {
  const app = await shellDriver().start(dir);
  try {
    await body(app);
  } finally {
    await app.close();
  }
}

/** What the focused element of the launcher is: its data-field, data-action, `stored`, or null. */
const FOCUSED = `(() => {
  const el = document.activeElement;
  if (!(el instanceof HTMLElement)) return null;
  if (el.dataset.field !== undefined) return el.dataset.field;
  if (el.dataset.action !== undefined) return el.dataset.action;
  if (el.hasAttribute('data-stored')) return 'stored';
  return el.tagName.toLowerCase();
})()`;

function focused(win: ShellWindow): Promise<string | null> {
  return win.evaluate<string | null>(FOCUSED);
}

async function expectFocus(win: ShellWindow, wanted: string, label: string): Promise<void> {
  await expect
    .poll(() => focused(win), { message: `${label}: the focus is on ${wanted}`, timeout: 5_000 })
    .toBe(wanted);
}

function statusText(win: ShellWindow): Promise<string> {
  return win.evaluate<string>(
    `(() => { const s = document.querySelector('[data-status]'); return s === null ? '' : (s.textContent ?? ''); })()`,
  );
}

/** Wait for the launcher with the focus on its uri field. */
async function launcherReady(app: ShellApp, label: string): Promise<ShellWindow> {
  const launcher = await app.window('launcher');
  await expectFocus(launcher, 'uri', `${label}: launcher open`);
  return launcher;
}

/** Type an address into the form (uri, ArrowDown, db) and press Enter. */
async function submitAddress(launcher: ShellWindow, uri: string, db: string): Promise<void> {
  await launcher.type(uri);
  await launcher.press('ArrowDown');
  await launcher.type(db);
  await launcher.press('Enter');
}

/** Open the suite's world from a fresh launcher and return the game window. */
async function openWorld(app: ShellApp, label: string): Promise<ShellWindow> {
  const { uri, db } = world();
  const launcher = await launcherReady(app, label);
  await submitAddress(launcher, uri, db);
  return app.window('game');
}

/** Wait until exactly one identity outside `before` is in the `player` table and return it. */
async function joinedIdentity(before: readonly string[], label: string): Promise<string> {
  await expect
    .poll(() => newPlayers(before, `${label}: join`).length, {
      message: `${label}: exactly one new player row appears`,
      timeout: JOIN_MS,
    })
    .toBe(1);
  const [identity] = newPlayers(before, `${label}: joined`);
  if (identity === undefined) throw new Error(`${label}: the new player row is gone`);
  return identity;
}

/** Over HOLD_MS no game window opens. */
async function expectNoGameWindow(app: ShellApp, label: string): Promise<void> {
  await holdFor(HOLD_MS, async (read) => {
    expect(await app.count('game'), `${label}: read ${read + 1}, no game window`).toBe(0);
  });
}

/** Mark the page's document, so a hold can tell the same document from a reloaded one. */
async function markDocument(win: ShellWindow): Promise<string> {
  const marker = randomUUID();
  await win.evaluate(
    `(() => { globalThis.__mrE2eMarker = ${JSON.stringify(marker)}; return true; })()`,
  );
  return marker;
}

/** Over HOLD_MS the page is the same marked document at the shell's game origin. */
async function expectStaysHome(win: ShellWindow, marker: string, label: string): Promise<void> {
  await holdFor(HOLD_MS, async (read) => {
    const at = await win.evaluate<{ origin: string; marker: unknown }>(
      `({ origin: location.origin, marker: globalThis.__mrE2eMarker ?? null })`,
    );
    expect(at, `${label}: read ${read + 1}, the page has not moved`).toEqual({
      origin: shellDriver().origins.game,
      marker,
    });
  });
}

/** Every file name under `dir`, recursively; nothing when `dir` does not exist. */
function filesUnder(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const names: string[] = [];
  const walk = (at: string): void => {
    for (const entry of readdirSync(at, { withFileTypes: true })) {
      if (entry.isDirectory()) walk(join(at, entry.name));
      else names.push(entry.name);
    }
  };
  try {
    walk(dir);
  } catch {
    // A directory that vanishes or cannot be read mid-walk holds nothing this check can see.
  }
  return names;
}

test('[lpw-11.1] the game page holds the world document as a fixed global and joins the world', async () => {
  test.setTimeout(60_000);
  const { uri, db } = world();
  const before = playerIdentities('config: players before');
  const dir = freshUserDataDir();
  try {
    await withApp(dir, async (app) => {
      const game = await openWorld(app, 'config');
      expect(await game.evaluate<string>('location.origin')).toBe(shellDriver().origins.game);
      const expected = { connection: { uri, db, kind: 'private' }, host: 'desktop' };
      const descriptor = await game.evaluate<unknown>(`(() => {
        const d = Object.getOwnPropertyDescriptor(globalThis, '__MR_SHELL_CONFIG__');
        if (d === undefined) return null;
        return { isData: 'value' in d, writable: d.writable, configurable: d.configurable, value: d.value };
      })()`);
      expect(descriptor).toEqual({
        isData: true,
        writable: false,
        configurable: false,
        value: expected,
      });
      const afterWrite = await game.evaluate<unknown>(`(() => {
        try { globalThis.__MR_SHELL_CONFIG__ = { connection: { uri: 'ws://evil.example/', db: 'x' } }; } catch {}
        return globalThis.__MR_SHELL_CONFIG__;
      })()`);
      expect(afterWrite).toEqual(expected);
      await joinedIdentity(before, 'config');
    });
  } finally {
    removeDir(dir);
  }
  await expectNoPlayerLeft(before, 'config');
});

test('[lpw-11.2] the game page cannot open windows, leave its origin, get permissions, host a webview or download', async () => {
  test.setTimeout(60_000);
  const before = playerIdentities('refusals: players before');
  const dir = freshUserDataDir();
  try {
    await withApp(dir, async (app) => {
      const game = await openWorld(app, 'refusals');
      const marker = await markDocument(game);

      expect(await game.evaluate<boolean>(`window.open('https://example.com/') === null`)).toBe(
        true,
      );

      for (const target of ['https://example.com/', 'data:text/html,x']) {
        await game.evaluate(
          `(() => { location.href = ${JSON.stringify(target)}; return true; })()`,
        );
        await expectStaysHome(game, marker, `refusals: navigate to ${target}`);
      }

      expect(await game.evaluate<string>('Notification.requestPermission()')).toBe('denied');

      // Tauri only: the app switches WebKitGTK's WebRTC and media-stream settings off.
      if (shellDriver().shell === 'tauri') {
        expect(
          await game.evaluate<string[]>(
            '[typeof RTCPeerConnection, typeof navigator.mediaDevices]',
          ),
          'refusals: no WebRTC and no media devices',
        ).toEqual(['undefined', 'undefined']);
      }

      const media = await game.evaluate<string>(`(async () => {
        try {
          const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
          for (const track of stream.getTracks()) track.stop();
          return 'granted';
        } catch {
          return 'rejected';
        }
      })()`);
      expect(media).toBe('rejected');

      const webview = await game.evaluate<string>(`(() => {
        const el = document.createElement('webview');
        el.setAttribute('src', 'https://example.com/');
        document.body.appendChild(el);
        const kind = typeof el.loadURL;
        el.remove();
        return kind;
      })()`);
      expect(webview).not.toBe('function');

      const name = `mr-e2e-download-${randomUUID()}.txt`;
      await game.evaluate(`(() => {
        const url = URL.createObjectURL(new Blob(['mr e2e'], { type: 'text/plain' }));
        const a = document.createElement('a');
        a.download = ${JSON.stringify(name)};
        a.href = url;
        document.body.appendChild(a);
        a.click();
        a.remove();
        return true;
      })()`);
      const dirs = [...app.downloadDirs, dir];
      await holdFor(HOLD_MS, async (read) => {
        const landed = dirs.filter((d) => filesUnder(d).includes(name));
        expect(landed, `refusals: read ${read + 1}, no downloaded file`).toEqual([]);
        expect(await game.evaluate<string>('location.origin')).toBe(shellDriver().origins.game);
      });
      await expectStaysHome(game, marker, 'refusals: after the download click');

      // A download of the page's own file: a navigation the shell allows, so only the download
      // refusal stands in its way.
      const ownName = `mr-e2e-download-${randomUUID()}.html`;
      const downloadsBefore = app.downloadDirs.map((d) => filesUnder(d).sort());
      await game.evaluate(`(() => {
        const a = document.createElement('a');
        a.download = ${JSON.stringify(ownName)};
        a.href = location.origin + '/index.html';
        document.body.appendChild(a);
        a.click();
        a.remove();
        return true;
      })()`);
      await holdFor(HOLD_MS, async (read) => {
        const at = `refusals: read ${read + 1} after the own-origin download click`;
        expect(
          dirs.filter((d) => filesUnder(d).includes(ownName)),
          `${at}, no downloaded file`,
        ).toEqual([]);
        expect(await game.evaluate<string>('location.origin')).toBe(shellDriver().origins.game);
      });
      // Compared at the end, not on each read: a shell's webview may hold the bytes in a scratch
      // file of its own for a moment while it cancels the download.
      await expect
        .poll(() => app.downloadDirs.map((d) => filesUnder(d).sort()), {
          message: 'refusals: the download directories end up as they were before the click',
          timeout: 5_000,
        })
        .toEqual(downloadsBefore);
      await expectStaysHome(game, marker, 'refusals: after the own-origin download click');
    });
  } finally {
    removeDir(dir);
  }
  await expectNoPlayerLeft(before, 'refusals');
});

test("[lpw-11.3] the game page is served under the world's policy and sees only the shell bridge", async () => {
  test.setTimeout(60_000);
  const { uri } = world();
  const before = playerIdentities('policy: players before');
  const dir = freshUserDataDir();
  try {
    await withApp(dir, async (app) => {
      const game = await openWorld(app, 'policy');

      const headers = await game.evaluate<{
        csp: string | null;
        nosniff: string | null;
        pp: string | null;
      }>(
        `fetch('/index.html').then((r) => ({
          csp: r.headers.get('content-security-policy'),
          nosniff: r.headers.get('x-content-type-options'),
          pp: r.headers.get('permissions-policy'),
        }))`,
      );
      const connect = (headers.csp ?? '')
        .split(';')
        .map((d) => d.trim())
        .filter((d) => d.startsWith('connect-src'));
      expect(connect).toEqual([`connect-src 'self' ${worldOrigin(uri)} ${worldHttpOrigin(uri)}`]);
      expect(headers.nosniff).toBe('nosniff');
      expect((headers.pp ?? '').split(',').map((p) => p.trim())).toContain('camera=()');

      const host = await game.evaluate<unknown>(`(() => {
        const h = globalThis.__MR_SHELL_HOST__;
        const d = Object.getOwnPropertyDescriptor(globalThis, '__MR_SHELL_HOST__');
        return {
          keys: Object.keys(h).sort(),
          types: [typeof h.accountToken, typeof h.openExternal, typeof h.saveFile],
          writable: d === undefined ? 'absent' : d.writable === true,
        };
      })()`);
      // Only the Electron shell hands the game page an account token.
      expect(host).toEqual(
        shellDriver().shell === 'electron'
          ? {
              keys: ['accountToken', 'openExternal', 'overlayOpen', 'saveFile', 'showKeyboard'],
              types: ['function', 'function', 'function'],
              writable: false,
            }
          : {
              keys: ['openExternal', 'saveFile'],
              types: ['undefined', 'function', 'function'],
              writable: false,
            },
      );

      expect(
        await game.evaluate<string[]>(
          '[typeof require, typeof process, typeof globalThis.ipcRenderer, typeof globalThis.__MR_LAUNCHER__]',
        ),
      ).toEqual(['undefined', 'undefined', 'undefined', 'undefined']);

      expect(
        await game.evaluate<unknown>(`__MR_SHELL_HOST__.openExternal('https://example.com/')`),
      ).toBe(false);
      for (const name of ['../x.json', 'x.bat']) {
        const file = JSON.stringify({ name, mimeType: 'application/json', text: '{}' });
        expect(
          await game.evaluate<unknown>(`__MR_SHELL_HOST__.saveFile(${file})`),
          `policy: saving ${name}`,
        ).toBe('refused');
      }

      const offWorld = await game.evaluate<string>(`(async () => {
        globalThis.__mrE2eViolations = [];
        globalThis.__mrE2eBlocked = [];
        document.addEventListener('securitypolicyviolation', (e) => {
          globalThis.__mrE2eViolations.push(e.effectiveDirective);
          globalThis.__mrE2eBlocked.push({ directive: e.effectiveDirective, uri: e.blockedURI });
        });
        try {
          await fetch('http://127.0.0.1:1/');
          return 'resolved';
        } catch {
          return 'rejected';
        }
      })()`);
      expect(offWorld).toBe('rejected');
      await expect
        .poll(() => game.evaluate<string[]>('globalThis.__mrE2eViolations'), {
          message: 'policy: the off-world fetch was blocked by connect-src',
          timeout: 5_000,
        })
        .toContain('connect-src');

      // The SDK's token request goes to the world's HTTP origin: connect-src must admit it.
      const httpOrigin = worldHttpOrigin(uri);
      await game.evaluate<string>(`(async () => {
        try {
          await fetch(${JSON.stringify(`${httpOrigin}/v1/ping`)}, { signal: AbortSignal.timeout(5000) });
          return 'resolved';
        } catch {
          return 'rejected';
        }
      })()`);
      await holdFor(HOLD_MS, async (read) => {
        const blocked = await game.evaluate<{ directive: string; uri: string }[]>(
          'globalThis.__mrE2eBlocked',
        );
        expect(
          blocked.filter(
            (b) => b.directive === 'connect-src' && b.uri.toLowerCase().startsWith(httpOrigin),
          ),
          `policy: read ${read + 1}, the world's HTTP origin was blocked by connect-src`,
        ).toEqual([]);
      });
    });
  } finally {
    removeDir(dir);
  }
  await expectNoPlayerLeft(before, 'policy');
});

test("[lpw-11.3] the game page's bridge hands the allow-listed store address to the system browser", async () => {
  test.setTimeout(60_000);
  const store = JSON.stringify(OWNERSHIP_STORE_URL);
  const before = playerIdentities('open external: players before');
  const dir = freshUserDataDir();
  try {
    await withApp(dir, async (app) => {
      const game = await openWorld(app, 'open external');
      await joinedIdentity(before, 'open external');
      expect(await app.externalOpens(), 'open external: nothing handed off yet').toEqual([]);

      expect(
        await game.evaluate<unknown>(`__MR_SHELL_HOST__.openExternal(${store})`),
        'open external: the store address is accepted',
      ).toBe(true);
      await expect
        .poll(() => app.externalOpens(), {
          message: 'open external: the store address reaches the system browser',
          timeout: 5_000,
        })
        .toEqual([OWNERSHIP_STORE_URL]);

      expect(
        await game.evaluate<unknown>(`__MR_SHELL_HOST__.openExternal('https://example.com/')`),
        'open external: an address off the allow-list is refused',
      ).toBe(false);
      await holdFor(HOLD_MS, async (read) => {
        expect(
          await app.externalOpens(),
          `open external: read ${read + 1}, only the store address was handed off`,
        ).toEqual([OWNERSHIP_STORE_URL]);
      });
    });
  } finally {
    removeDir(dir);
  }
  await expectNoPlayerLeft(before, 'open external');
});

test('[lpw-11.3] two openExternal calls of the store address in one turn hand one to the system browser', async () => {
  test.setTimeout(60_000);
  const store = JSON.stringify(OWNERSHIP_STORE_URL);
  const before = playerIdentities('open external gap: players before');
  const dir = freshUserDataDir();
  try {
    await withApp(dir, async (app) => {
      const game = await openWorld(app, 'open external gap');
      expect(await app.externalOpens(), 'open external gap: nothing handed off yet').toEqual([]);

      expect(
        await game.evaluate<unknown[]>(
          `Promise.all([__MR_SHELL_HOST__.openExternal(${store}), __MR_SHELL_HOST__.openExternal(${store})])`,
        ),
        'open external gap: the first is handed over, the second falls inside the gap',
      ).toEqual([true, false]);
      await expect
        .poll(() => app.externalOpens(), {
          message: 'open external gap: the store address reaches the system browser',
          timeout: 5_000,
        })
        .toEqual([OWNERSHIP_STORE_URL]);
      await holdFor(HOLD_MS, async (read) => {
        expect(
          await app.externalOpens(),
          `open external gap: read ${read + 1}, one hand-off only`,
        ).toEqual([OWNERSHIP_STORE_URL]);
      });
    });
  } finally {
    removeDir(dir);
  }
  await expectNoPlayerLeft(before, 'open external gap');
});

test('[lpw-11.3] the launcher page sees only openWorld, which refuses an address with a kind', async () => {
  test.setTimeout(60_000);
  const { uri, db } = world();
  const dir = freshUserDataDir();
  try {
    await withApp(dir, async (app) => {
      const launcher = await launcherReady(app, 'launcher bridge');
      expect(
        await launcher.evaluate<string[]>(
          '[typeof __MR_SHELL_HOST__, typeof __MR_SHELL_CONFIG__, typeof require, typeof process]',
        ),
      ).toEqual(['undefined', 'undefined', 'undefined', 'undefined']);
      expect(await launcher.evaluate<string[]>('Object.keys(__MR_LAUNCHER__)')).toEqual(
        shellDriver().shell === 'electron'
          ? ['openWorld', 'worlds', 'official', 'messages', 'overlayOpen', 'showKeyboard']
          : ['openWorld'],
      );
      const value = JSON.stringify({ uri, db, kind: 'official' });
      const answer = await launcher.evaluate<{ ok: unknown; reason?: unknown }>(
        `__MR_LAUNCHER__.openWorld(${value})`,
      );
      expect(answer.ok).toBe(false);
      expect(typeof answer.reason).toBe('string');
      await expectNoGameWindow(app, 'launcher bridge');
    });
  } finally {
    removeDir(dir);
  }
});

test('[lpw-11.4] the app scheme answers 404 off the bundle and for the shell document', async () => {
  test.setTimeout(60_000);
  const before = playerIdentities('paths: players before');
  const dir = freshUserDataDir();
  const paths = {
    '/shell-config.js': 404,
    '/no-such-file.js': 404,
    '/..%2findex.html': 404,
    '/%2e%2e%2findex.html': 404,
    '/assets%5c..%5cindex.html': 404,
    '/index.html%00': 404,
    '/index.html': 200,
    '/': 200,
  };
  try {
    await withApp(dir, async (app) => {
      const game = await openWorld(app, 'paths');
      const statuses = await game.evaluate<Record<string, number>>(`(async () => {
        const out = {};
        for (const path of ${JSON.stringify(Object.keys(paths))}) {
          out[path] = await fetch(path).then((r) => r.status, () => -1);
        }
        return out;
      })()`);
      expect(statuses).toEqual(paths);
    });
  } finally {
    removeDir(dir);
  }
  await expectNoPlayerLeft(before, 'paths');
});

/** Submit `uri` and `db` in a fresh launcher; expect `reason` in the status and no game window. */
async function expectFormRefusal(
  uri: string,
  db: string,
  reason: (shown: string) => void,
  label: string,
) {
  const dir = freshUserDataDir();
  try {
    await withApp(dir, async (app) => {
      const launcher = await launcherReady(app, label);
      await submitAddress(launcher, uri, db);
      await expect
        .poll(() => statusText(launcher), { message: `${label}: a reason shows`, timeout: 10_000 })
        .not.toBe('');
      reason(await statusText(launcher));
      await expectNoGameWindow(app, label);
    });
  } finally {
    removeDir(dir);
  }
}

/** The reason worldEntryFromValue gives for `{ uri, db }`. */
function formReason(uri: string, db: string): string {
  const result = worldEntryFromValue({ uri, db });
  if (result.ok) throw new Error(`expected { uri: ${uri}, db: ${db} } to be refused`);
  return result.reason;
}

test('[lpw-11.5] the form shows the reason for an http address and opens nothing', async () => {
  test.setTimeout(60_000);
  const { db } = world();
  const uri = 'http://127.0.0.1:3000/';
  await expectFormRefusal(
    uri,
    db,
    (shown) => {
      expect(shown).toBe(formReason(uri, db));
    },
    'http address',
  );
});

test('[lpw-11.5] the form shows the reason for a database name with a space and opens nothing', async () => {
  test.setTimeout(60_000);
  const { uri } = world();
  const db = 'bad name';
  await expectFormRefusal(
    uri,
    db,
    (shown) => {
      expect(shown).toBe(formReason(uri, db));
    },
    'bad db',
  );
});

test("[lpw-11.5] the form shows the shell's IPv6 refusal and opens nothing", async () => {
  test.setTimeout(60_000);
  const { db } = world();
  await expectFormRefusal(
    'ws://[::1]:3000/',
    db,
    (shown) => {
      expect(shown).toContain('IPv6');
    },
    'ipv6 address',
  );
});

test('[lpw-18.4] the form refuses a ws: address that is not loopback, in both shells', async () => {
  test.setTimeout(60_000);
  const { db } = world();
  await expectFormRefusal(
    'ws://192.168.1.5:3000',
    db,
    (shown) => {
      expect(shown).toBe(
        'shell document: connection.uri must be wss: unless its host is a loopback address; ' +
          'a ws: connection is not encrypted',
      );
    },
    'plaintext address',
  );
});

test('[lpw-18.3] the Tauri app refuses an invite that carries a fingerprint', async () => {
  test.skip(shellDriver().shell !== 'tauri', 'Tauri only: the Electron app checks the fingerprint');
  test.setTimeout(60_000);
  const { db } = world();
  const text = JSON.stringify({
    uri: 'wss://example.test:24000',
    db,
    fingerprint: 'ab'.repeat(32),
  });
  const dir = freshUserDataDir();
  try {
    await withApp(dir, async (app) => {
      const launcher = await launcherReady(app, 'pinned invite');
      await launcher.type(text);
      await launcher.press('Enter');
      await expect
        .poll(() => statusText(launcher), {
          message: 'pinned invite: the reason shows',
          timeout: 10_000,
        })
        .toBe(
          "this app cannot check a server's certificate fingerprint; " +
            'join this server with the app that can',
        );
      await expectNoGameWindow(app, 'pinned invite');
    });
  } finally {
    removeDir(dir);
  }
});

test.describe('pasted addresses', () => {
  for (const extra of ['kind', 'telemetry'] as const) {
    test(`[lpw-11.5] a pasted address carrying ${extra} shows its reason and opens nothing`, async () => {
      test.setTimeout(60_000);
      const { uri, db } = world();
      const text = JSON.stringify({ uri, db, [extra]: extra === 'kind' ? 'official' : true });
      const expected = worldEntryFromText(text);
      if (expected.ok) throw new Error(`expected the pasted ${extra} address to be refused`);
      const dir = freshUserDataDir();
      try {
        await withApp(dir, async (app) => {
          const launcher = await launcherReady(app, `pasted ${extra}`);
          await launcher.type(text);
          await launcher.press('Enter');
          await expect
            .poll(() => statusText(launcher), {
              message: `pasted ${extra}: the reason shows`,
              timeout: 10_000,
            })
            .toBe(expected.reason);
          expect(expected.reason).toContain(extra);
          await expectNoGameWindow(app, `pasted ${extra}`);
        });
      } finally {
        removeDir(dir);
      }
    });
  }
});

test('[lpw-11.5] two openWorld calls in one turn open one world and refuse the second', async () => {
  test.setTimeout(60_000);
  const { uri, db } = world();
  const before = playerIdentities('double open: players before');
  const dir = freshUserDataDir();
  try {
    await withApp(dir, async (app) => {
      const launcher = await launcherReady(app, 'double open');
      const value = JSON.stringify({ uri, db });
      // One evaluate: the app may close the launcher once the game page loads.
      const answers = await launcher.evaluate<unknown[]>(
        `Promise.all([__MR_LAUNCHER__.openWorld(${value}), __MR_LAUNCHER__.openWorld(${value})])`,
      );
      expect(answers, 'double open: the first opens, the second is refused').toEqual([
        { ok: true },
        { ok: false, reason: 'a world is already open' },
      ]);
      await app.window('game');
      await joinedIdentity(before, 'double open');
      await holdFor(HOLD_MS, async (read) => {
        expect(await app.count('game'), `double open: read ${read + 1}, one game window`).toBe(1);
      });
    });
  } finally {
    removeDir(dir);
  }
  await expectNoPlayerLeft(before, 'double open');
});

test('[lpw-11.6] the arrow keys move the focus through the form, wrapping back with ArrowUp', async () => {
  test.setTimeout(60_000);
  const dir = freshUserDataDir();
  try {
    await withApp(dir, async (app) => {
      const launcher = await launcherReady(app, 'keys');
      for (const next of ['db', 'join', 'close']) {
        await launcher.press('ArrowDown');
        await expectFocus(launcher, next, `keys: ArrowDown to ${next}`);
      }
      await launcher.press('ArrowUp');
      await expectFocus(launcher, 'join', 'keys: ArrowUp back to join');
      await launcher.press('ArrowUp');
      await expectFocus(launcher, 'db', 'keys: ArrowUp back to db');
    });
  } finally {
    removeDir(dir);
  }
});

test('[lpw-11.6] Enter in the filled form opens the game window and closes the launcher', async () => {
  test.setTimeout(60_000);
  const before = playerIdentities('enter: players before');
  const dir = freshUserDataDir();
  try {
    await withApp(dir, async (app) => {
      await openWorld(app, 'enter');
      expect(await app.count('game')).toBe(1);
      await expect
        .poll(() => app.count('launcher'), {
          message: 'enter: the launcher closes',
          timeout: 10_000,
        })
        .toBe(0);
    });
  } finally {
    removeDir(dir);
  }
  await expectNoPlayerLeft(before, 'enter');
});

test('[lpw-11.6] closing the game window brings the launcher back, the app keeps running and the player leaves', async () => {
  test.setTimeout(90_000);
  const before = playerIdentities('hand-over: players before');
  const dir = freshUserDataDir();
  try {
    await withApp(dir, async (app) => {
      const game = await openWorld(app, 'hand-over');
      await joinedIdentity(before, 'hand-over');
      await expect
        .poll(() => app.count('launcher'), {
          message: 'hand-over: the launcher closes',
          timeout: 10_000,
        })
        .toBe(0);

      // The call may reject because its own window goes away mid-call: the counts decide.
      await game.evaluate('window.close()').catch(() => undefined);
      await expect
        .poll(() => app.count('game'), {
          message: 'hand-over: the game window closes',
          timeout: 10_000,
        })
        .toBe(0);
      await expect
        .poll(() => app.count('launcher'), {
          message: 'hand-over: the launcher comes back',
          timeout: 10_000,
        })
        .toBe(1);

      const launcher = await app.window('launcher');
      expect(
        await launcher.evaluate<string[]>('Object.keys(__MR_LAUNCHER__)'),
        "hand-over: the new launcher's bridge answers",
      ).toEqual(
        shellDriver().shell === 'electron'
          ? ['openWorld', 'worlds', 'official', 'messages', 'overlayOpen', 'showKeyboard']
          : ['openWorld'],
      );
      await holdFor(HOLD_MS, async (read) => {
        const at = `hand-over: read ${read + 1}`;
        expect(await app.count('launcher'), `${at}, one launcher`).toBe(1);
        expect(await app.count('game'), `${at}, no game window`).toBe(0);
      });
      // While the app still runs: the game window's close ended the session.
      await expectNoPlayerLeft(before, 'hand-over: game window closed');
    });
  } finally {
    removeDir(dir);
  }
  await expectNoPlayerLeft(before, 'hand-over');
});

test('[lpw-11.6] Escape closes the launcher and the app exits', async () => {
  test.setTimeout(60_000);
  const dir = freshUserDataDir();
  try {
    await withApp(dir, async (app) => {
      const launcher = await launcherReady(app, 'escape');
      await launcher.press('Escape');
      await app.exited(10_000);
    });
  } finally {
    removeDir(dir);
  }
});

test('[lpw-11.7] a relaunch over the same user-data dir resumes the same player from the stored address', async () => {
  test.setTimeout(120_000);
  const { uri } = world();
  const before = playerIdentities('restart: players before');
  const dir = freshUserDataDir();
  try {
    let first = '';
    await withApp(dir, async (app) => {
      await openWorld(app, 'restart: launch 1');
      first = await joinedIdentity(before, 'restart: launch 1');
    });
    await expect
      .poll(() => rowsFor(first, 'restart: launch 1 closed'), {
        message: 'restart: the server ended launch 1 session (its player row is gone)',
        timeout: SESSION_END_MS,
      })
      .toBe(0);

    await withApp(dir, async (app) => {
      const launcher = await launcherReady(app, 'restart: launch 2');
      await expect
        .poll(
          () =>
            launcher.evaluate<string[]>(
              `Array.from(document.querySelectorAll('button[data-stored]'), (b) => b.textContent ?? '')`,
            ),
          { message: 'restart: the launcher lists the stored address', timeout: 10_000 },
        )
        .toEqual([expect.stringContaining(uri)]);
      for (const next of ['db', 'join', 'close', 'stored']) {
        await launcher.press('ArrowDown');
        await expectFocus(launcher, next, `restart: ArrowDown to ${next}`);
      }
      await launcher.press('Enter');
      await app.window('game');
      await expect
        .poll(() => newPlayers(before, 'restart: launch 2'), {
          message: 'restart: launch 2 joins as the launch 1 identity and no other',
          timeout: JOIN_MS,
        })
        .toEqual([first]);
    });
  } finally {
    removeDir(dir);
  }
  await expectNoPlayerLeft(before, 'restart');
});

test('[lpw-11.7] a launch over a different fresh user-data dir joins as a different player', async () => {
  test.setTimeout(120_000);
  const before = playerIdentities('fresh dir: players before');
  const dirA = freshUserDataDir();
  const dirB = freshUserDataDir();
  try {
    let first = '';
    await withApp(dirA, async (app) => {
      await openWorld(app, 'fresh dir: A');
      first = await joinedIdentity(before, 'fresh dir: A');
    });
    await expect
      .poll(() => rowsFor(first, 'fresh dir: A closed'), {
        message: 'fresh dir: the server ended launch A session',
        timeout: SESSION_END_MS,
      })
      .toBe(0);
    await withApp(dirB, async (app) => {
      await openWorld(app, 'fresh dir: B');
      const second = await joinedIdentity(before, 'fresh dir: B');
      expect(second, 'fresh dir: B is a different identity').not.toBe(first);
    });
  } finally {
    removeDir(dirA);
    removeDir(dirB);
  }
  await expectNoPlayerLeft(before, 'fresh dir');
});

test('[lpw-45.1] an address the resolver refuses, sent past the form, opens no world or one that joins nothing', async () => {
  test.setTimeout(60_000);
  const { uri } = world();
  const db = 'bad name';
  const shell = shellDriver().shell;
  const before = playerIdentities('past the form: players before');
  const dir = freshUserDataDir();
  try {
    await withApp(dir, async (app) => {
      const launcher = await launcherReady(app, 'past the form');
      const value = JSON.stringify({ uri, db });
      const answer = await launcher.evaluate<unknown>(`__MR_LAUNCHER__.openWorld(${value})`);
      if (shell === 'electron') {
        // The main process runs the resolver: its reason, and no window.
        expect(answer).toEqual({ ok: false, reason: formReason(uri, db) });
        await expectNoGameWindow(app, 'past the form');
      } else if (shell === 'tauri') {
        // Only the client runs the resolver: a window whose client refuses the document at boot.
        expect(answer).toEqual({ ok: true });
        const game = await app.window('game');
        expect(await game.evaluate<unknown>('globalThis.__MR_SHELL_CONFIG__')).toEqual({
          connection: { uri, db, kind: 'private' },
          host: 'desktop',
        });
        // The database is not on the server, so the client's refusal is read from the page.
        await holdFor(HOLD_MS, async (read) => {
          expect(
            await game.evaluate<number>(`document.querySelectorAll('canvas').length`),
            `past the form: read ${read + 1}, the client did not boot`,
          ).toBe(0);
        });
      } else {
        throw new Error(`past the form: no expected outcome for the shell ${String(shell)}`);
      }
    });
  } finally {
    removeDir(dir);
  }
  await expectNoPlayerLeft(before, 'past the form');
});

/** How long one call from the page may take to settle before it counts as `pending`. */
const SETTLE_MS = 5_000;

/** Call each command through Tauri's `invoke` in the page, all at once. Each answers `resolved`,
 *  `rejected: <the rejection as text>`, `pending` (not settled within SETTLE_MS) or `threw` (no
 *  promise came back); the whole answer is `no invoke` when the page has no
 *  `__TAURI_INTERNALS__.invoke`. */
function invokeOutcomes(win: ShellWindow, calls: Readonly<Record<string, unknown>>) {
  return win.evaluate<unknown>(`(async () => {
    const calls = ${JSON.stringify(calls)};
    const internals = globalThis.__TAURI_INTERNALS__;
    if (internals === undefined || typeof internals.invoke !== 'function') return 'no invoke';
    const settle = (call) => Promise.race([
      call.then(() => 'resolved', (error) => 'rejected: ' + String(error)),
      new Promise((done) => { setTimeout(() => done('pending'), ${SETTLE_MS}); }),
    ]);
    const names = Object.keys(calls);
    const outcomes = await Promise.all(names.map((cmd) => {
      let call;
      try { call = Promise.resolve(internals.invoke(cmd, calls[cmd])); } catch { return 'threw'; }
      return settle(call);
    }));
    return Object.fromEntries(names.map((cmd, i) => [cmd, outcomes[i]]));
  })()`);
}

/** Every command of `calls` mapped to a rejection by Tauri's access check: `Command <name> not
 *  allowed by ACL` (a debug build adds the command's permissions after `not allowed.`). */
function allRejected(calls: Readonly<Record<string, unknown>>): Record<string, unknown> {
  return Object.fromEntries(
    Object.keys(calls).map((cmd) => [cmd, expect.stringMatching(/^rejected: [\s\S]*not allowed/)]),
  );
}

/** Calls through `invoke` that no page may make: plugins, core and an unknown command. */
const UNGRANTED_ANYWHERE: Readonly<Record<string, unknown>> = {
  'plugin:event|listen': { event: 'x', target: { kind: 'Any' }, handler: 1 },
  'plugin:window|close': {},
  'plugin:app|version': {},
  no_such_command: {},
};

test('[lpw-45.2] the game page reaches no Tauri command, event or plugin but the bridge', async () => {
  test.skip(shellDriver().shell !== 'tauri', 'Tauri only: Electron exposes no invoke to the page');
  test.setTimeout(60_000);
  const { uri, db } = world();
  const before = playerIdentities('game invoke: players before');
  const dir = freshUserDataDir();
  const calls = {
    ...UNGRANTED_ANYWHERE,
    open_world: { entry: { uri, db } },
    'plugin:event|emit': { event: 'x', payload: 1 },
    'plugin:window|create': { options: { label: 'x' } },
    'plugin:webview|internal_toggle_devtools': {},
    'plugin:webview|create_webview_window': {
      options: { label: 'x', url: 'https://example.com/' },
    },
    'plugin:path|resolve_directory': { directory: 1 },
    'plugin:resources|close': { rid: 1 },
  };
  try {
    await withApp(dir, async (app) => {
      const game = await openWorld(app, 'game invoke');
      await joinedIdentity(before, 'game invoke');
      await expect
        .poll(() => app.count('launcher'), {
          message: 'game invoke: the launcher closes',
          timeout: 10_000,
        })
        .toBe(0);
      const marker = await markDocument(game);

      expect(await game.evaluate<string>('typeof window.__TAURI__')).toBe('undefined');
      expect(
        await invokeOutcomes(game, calls),
        'game invoke: every call is refused by the access check',
      ).toEqual(allRejected(calls));

      // open_overlay is granted to the game page, so the access check passes; with Steam absent
      // it answers false.
      expect(
        await game.evaluate<unknown>(`(async () => {
          const invoke = (cmd) => Promise.race([
            Promise.resolve()
              .then(() => globalThis.__TAURI_INTERNALS__.invoke(cmd))
              .then((value) => value, (error) => 'rejected: ' + String(error)),
            new Promise((done) => { setTimeout(() => done('pending'), ${SETTLE_MS}); }),
          ]);
          const once = await invoke('open_overlay');
          const thrice = await Promise.all([
            invoke('open_overlay'),
            invoke('open_overlay'),
            invoke('open_overlay'),
          ]);
          return { once, thrice };
        })()`),
        'game invoke: open_overlay passes the access check and answers false without Steam',
      ).toEqual({ once: false, thrice: [false, false, false] });

      await holdFor(HOLD_MS, async (read) => {
        expect(await app.count('game'), `game invoke: read ${read + 1}, one game window`).toBe(1);
        expect(await app.count('launcher'), `game invoke: read ${read + 1}, no launcher`).toBe(0);
      });
      await expectStaysHome(game, marker, 'game invoke: after the calls');
      expect(
        await game.evaluate<unknown>(`__MR_SHELL_HOST__.openExternal('https://example.com/')`),
        'game invoke: the bridge still answers',
      ).toBe(false);
    });
  } finally {
    removeDir(dir);
  }
  await expectNoPlayerLeft(before, 'game invoke');
});

test('[lpw-45.2] the launcher page reaches no Tauri command, event or plugin but openWorld', async () => {
  test.skip(shellDriver().shell !== 'tauri', 'Tauri only: Electron exposes no invoke to the page');
  test.setTimeout(60_000);
  const { uri, db } = world();
  const dir = freshUserDataDir();
  const calls = {
    ...UNGRANTED_ANYWHERE,
    open_external: { url: OWNERSHIP_STORE_URL },
    save_file: { file: { name: 'x.json', mimeType: 'application/json', text: '{}' } },
    open_overlay: {},
  };
  try {
    await withApp(dir, async (app) => {
      const launcher = await launcherReady(app, 'launcher invoke');

      expect(await launcher.evaluate<string>('typeof window.__TAURI__')).toBe('undefined');
      expect(
        await invokeOutcomes(launcher, calls),
        'launcher invoke: every call is refused by the access check',
      ).toEqual(allRejected(calls));

      await holdFor(HOLD_MS, async (read) => {
        const at = `launcher invoke: read ${read + 1}`;
        expect(await app.externalOpens(), `${at}, nothing handed off`).toEqual([]);
        expect(await app.count('launcher'), `${at}, one launcher`).toBe(1);
        expect(await app.count('game'), `${at}, no game window`).toBe(0);
      });
      const value = JSON.stringify({ uri, db, kind: 'official' });
      const answer = await launcher.evaluate<{ ok: unknown; reason?: unknown }>(
        `__MR_LAUNCHER__.openWorld(${value})`,
      );
      expect(answer.ok, 'launcher invoke: openWorld still answers').toBe(false);
      expect(typeof answer.reason).toBe('string');
    });
  } finally {
    removeDir(dir);
  }
});

/** Dispatch a Shift+Tab keydown on the page's body, with a bubble listener on `window` counting it
 *  and, when `prevent`, a capture listener of the page's own calling `preventDefault()` first.
 *  Answers how many Shift+Tab presses the listener saw and what `dispatchEvent` returned. */
function shiftTab(win: ShellWindow, prevent: boolean) {
  return win.evaluate<{ received: number; notPrevented: boolean }>(`(() => {
    let received = 0;
    const count = (e) => { if (e.key === 'Tab' && e.shiftKey) received += 1; };
    const block = (e) => { e.preventDefault(); };
    window.addEventListener('keydown', count);
    if (${JSON.stringify(prevent)}) window.addEventListener('keydown', block, true);
    try {
      const notPrevented = document.body.dispatchEvent(new KeyboardEvent('keydown', {
        key: 'Tab', code: 'Tab', shiftKey: true, bubbles: true, cancelable: true,
      }));
      return { received, notPrevented };
    } finally {
      window.removeEventListener('keydown', count);
      window.removeEventListener('keydown', block, true);
    }
  })()`);
}

// Runs where Steam is absent, so it fails only if the relay is injected without Steam (an
// unconditional injection). It does not show that the relay opens the overlay when Steam is
// there: no test in this spec reaches that, as neither driver's keys reach Steam.
test('[lpw-45.1] with Steam absent, Shift+Tab in the game page keeps its default', async () => {
  test.setTimeout(60_000);
  const before = playerIdentities('shift tab: players before');
  const dir = freshUserDataDir();
  try {
    await withApp(dir, async (app) => {
      const game = await openWorld(app, 'shift tab');
      await joinedIdentity(before, 'shift tab');
      expect(
        await shiftTab(game, false),
        'shift tab: the press reaches the page and nothing prevents its default',
      ).toEqual({ received: 1, notPrevented: true });
      // Positive control: a listener that does prevent the default shows as false.
      expect(
        await shiftTab(game, true),
        "shift tab: the page's own preventDefault shows in dispatchEvent",
      ).toEqual({ received: 1, notPrevented: false });
    });
  } finally {
    removeDir(dir);
  }
  await expectNoPlayerLeft(before, 'shift tab');
});

/** How long the listeners are watched after a window's WebRTC attempts. */
const RTC_HOLD_MS = 5_000;

/** A loopback listener that never answers: its port and how much has arrived. */
interface Listener {
  readonly port: number;
  arrived(): number;
  close(): Promise<void>;
}

/** A listening TCP server that counts the connections it accepts. */
async function tcpListener(): Promise<Listener> {
  const sockets: Socket[] = [];
  const server = createServer((socket) => {
    sockets.push(socket);
    // A peer that resets its connection is no failure of the test.
    socket.on('error', () => undefined);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('no TCP port was bound');
  return {
    port: address.port,
    arrived: () => sockets.length,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        for (const socket of sockets) socket.destroy();
      }),
  };
}

/** A bound UDP socket that counts the datagrams it receives. */
async function udpListener(): Promise<Listener> {
  let datagrams = 0;
  const socket = createSocket('udp4');
  socket.on('message', () => {
    datagrams += 1;
  });
  socket.bind(0, '127.0.0.1');
  await once(socket, 'listening');
  return {
    port: socket.address().port,
    arrived: () => datagrams,
    close: () =>
      new Promise<void>((resolve) => {
        socket.close(() => resolve());
      }),
  };
}

/** The listeners one window's peer connections name. */
interface RtcTargets {
  /** Named as a TURN server over TCP. */
  readonly tcpServer: Listener;
  /** Named as a remote peer's passive TCP candidate. */
  readonly tcpCandidate: Listener;
  /** Named as a STUN server, a TURN server over UDP and a remote peer's UDP candidate. */
  readonly udp: Listener;
}

async function rtcTargets(): Promise<RtcTargets> {
  return {
    tcpServer: await tcpListener(),
    tcpCandidate: await tcpListener(),
    udp: await udpListener(),
  };
}

function rtcArrivals(targets: RtcTargets) {
  return {
    tcpServer: targets.tcpServer.arrived(),
    tcpCandidate: targets.tcpCandidate.arrived(),
    udp: targets.udp.arrived(),
  };
}

/** Set up `__mrE2eRtcAttempt()` in the page, with the page's own constructor or that of a frame it
 *  makes; answers `ready`, or what is missing. The function starts every attempt before it waits
 *  for any, and its promise answers how each ended, in the order `tcpServer`, `udpServer`,
 *  `candidates`: `done` when every step resolved, else the name and message of what was thrown. */
function rtcSetup(from: 'page' | 'frame', targets: RtcTargets): string {
  const ports = {
    tcpServer: targets.tcpServer.port,
    tcpCandidate: targets.tcpCandidate.port,
    udp: targets.udp.port,
  };
  return `(() => {
    const ports = ${JSON.stringify(ports)};
    let view = window;
    if (${JSON.stringify(from)} === 'frame') {
      const frame = document.createElement('iframe');
      document.body.appendChild(frame);
      view = frame.contentWindow;
      if (view === null) return 'the frame has no window';
    }
    const Ctor = view.RTCPeerConnection;
    if (typeof Ctor !== 'function') return 'RTCPeerConnection is ' + typeof Ctor;
    const login = { username: 'u', credential: 'p' };
    const relay = (transport, port) =>
      ({ urls: 'turn:127.0.0.1:' + port + '?transport=' + transport, ...login });
    const held = [];
    const open = (config) => {
      const pc = new Ctor(config);
      held.push(pc);
      return pc;
    };
    const gather = async (iceServers) => {
      const pc = open({ iceServers });
      pc.createDataChannel('x');
      await pc.setLocalDescription(await pc.createOffer());
    };
    const tcpServer = () => gather([relay('tcp', ports.tcpServer)]);
    const udpServer = () =>
      gather([{ urls: 'stun:127.0.0.1:' + ports.udp }, relay('udp', ports.udp)]);
    const candidates = async () => {
      const a = open();
      const b = open();
      a.createDataChannel('x');
      await a.setLocalDescription(await a.createOffer());
      await b.setRemoteDescription(a.localDescription);
      await b.setLocalDescription(await b.createAnswer());
      await a.setRemoteDescription(b.localDescription);
      const add = (candidate) =>
        a.addIceCandidate({ candidate, sdpMid: '0', sdpMLineIndex: 0 });
      await Promise.all([
        add('candidate:1 1 tcp 2105458943 127.0.0.1 ' + ports.tcpCandidate +
          ' typ host tcptype passive'),
        add('candidate:2 1 udp 2105458942 127.0.0.1 ' + ports.udp + ' typ host'),
      ]);
    };
    const outcome = (attempt) =>
      attempt().then(() => 'done', (error) => error.name + ': ' + error.message);
    globalThis.__mrE2eRtcHeld = held;
    globalThis.__mrE2eRtcAttempt = () =>
      Promise.all([tcpServer, udpServer, candidates].map(outcome));
    return 'ready';
  })()`;
}

/** Make every WebRTC attempt from the window and check that each one completed, then give what they
 *  send RTC_HOLD_MS to arrive. Only an attempt from a frame may end the page instead. */
async function attemptRtc(
  win: ShellWindow,
  from: 'page' | 'frame',
  targets: RtcTargets,
  label: string,
): Promise<void> {
  expect(await win.evaluate<string>(rtcSetup(from, targets)), `${label}: the setup`).toBe('ready');
  const attempts = win.evaluate<string[]>('globalThis.__mrE2eRtcAttempt()');
  // Under the app's header Chromium ends the page's process when a script of a frame opens a peer
  // connection, and the app closes the game window: the call rejects. Without the header the
  // frame's attempts complete as the page's do. For a page's own attempts a rejection is a failure.
  const outcomes = from === 'frame' ? await attempts.catch(() => 'the page ended') : await attempts;
  if (outcomes !== 'the page ended') {
    expect(
      outcomes,
      `${label}: how the TCP server, UDP server and candidate attempts ended`,
    ).toEqual(['done', 'done', 'done']);
  }
  // The listeners count by themselves; the hold reads nothing of the window, which may be gone.
  await holdFor(RTC_HOLD_MS, async () => {
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 50);
    });
  });
}

test('[rb-181.1] a peer connection opened in the launcher, the game page or a frame of it reaches no server it names', async () => {
  test.skip(
    shellDriver().shell !== 'electron',
    "Electron only: the header that stops this is the Electron app's; the Tauri app sends none",
  );
  test.setTimeout(90_000);
  const targets = {
    launcher: await rtcTargets(),
    game: await rtcTargets(),
    frame: await rtcTargets(),
  };
  try {
    const before = playerIdentities('rtc: players before');
    const dir = freshUserDataDir();
    try {
      await withApp(dir, async (app) => {
        const launcher = await launcherReady(app, 'rtc');
        await attemptRtc(launcher, 'page', targets.launcher, 'rtc launcher');

        const game = await openWorld(app, 'rtc');
        await joinedIdentity(before, 'rtc');
        await attemptRtc(game, 'page', targets.game, 'rtc game');
        // Last: an attempt from a frame may end the page.
        await attemptRtc(game, 'frame', targets.frame, 'rtc frame');
      });
    } finally {
      removeDir(dir);
    }

    const arrivals = {
      launcher: rtcArrivals(targets.launcher),
      game: rtcArrivals(targets.game),
      frame: rtcArrivals(targets.frame),
    };
    // The windows' `disable_non_proxied_udp` handling policy already keeps UDP from the page, so
    // the UDP count is 0 with the header and without it: the TCP counts tell the two apart.
    const nothing = { tcpServer: 0, tcpCandidate: 0, udp: 0 };
    expect(
      arrivals,
      `rtc: nothing reaches the listeners, arrived ${JSON.stringify(arrivals)}`,
    ).toEqual({ launcher: nothing, game: nothing, frame: nothing });
    await expectNoPlayerLeft(before, 'rtc');
  } finally {
    const listeners = Object.values(targets).flatMap((t) => [t.tcpServer, t.tcpCandidate, t.udp]);
    await Promise.all(listeners.map((listener) => listener.close()));
  }
});

// Holds which shell sends the header; that the header stops a peer connection is held by the test
// above, which watches listeners. Read from the game page alone: the launcher's policy has
// `connect-src 'none'`, so that page cannot fetch its own document.
test("[rb-181.1] the Electron app's game page is served under the connection allowlist, and the Tauri app's under none", async () => {
  test.setTimeout(60_000);
  const wanted = shellDriver().shell === 'electron' ? '("*://*:*");redirects=allow' : null;
  const before = playerIdentities('allowlist: players before');
  const dir = freshUserDataDir();
  try {
    await withApp(dir, async (app) => {
      const game = await openWorld(app, 'allowlist');
      await joinedIdentity(before, 'allowlist');
      const header = await game.evaluate<string | null>(
        `fetch('/index.html').then((r) => r.headers.get('connection-allowlist'))`,
      );
      expect(header, "allowlist: the game page's header").toBe(wanted);
    });
  } finally {
    removeDir(dir);
  }
  await expectNoPlayerLeft(before, 'allowlist');
});
