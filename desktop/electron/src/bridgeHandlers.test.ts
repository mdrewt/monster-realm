// The main-process side of the bridges: who may call, and what each verb refuses.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  AccountTokenResult,
  FriendsRequest,
  FriendsStatus,
  OpenWorldResult,
  WorldSummary,
  WorldTicketResult,
} from '../../launcher/src/bridge';
import { worldEntryFromValue } from '../../launcher/src/worldEntry';
import {
  accountTokenHandler,
  type DoorOutcome,
  launcherMessages,
  namingReady,
  type OpenedAddress,
  officialHandlers,
  openExternalHandler,
  openWorldHandler,
  saveFileHandler,
  senderIs,
  worldsHandlers,
  worldTicketHandler,
  worldTicketName,
} from './bridgeHandlers';
import * as core from './core';
import type { WorldTicketOutcome } from './steamTicket';

const STORE_URL = 'https://store.steampowered.com/';
const WORLD_URI = 'ws://127.0.0.1:3000';
const WORLD_DB = 'mr-desktop-e2e';
const MAX_BYTES = 33_554_432;
const E_ACUTE = String.fromCharCode(0x00e9);

function thrownMessage(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error('expected a throw');
}

function refusalReason(value: unknown): string {
  const result = worldEntryFromValue(value);
  if (result.ok) throw new Error('expected worldEntryFromValue to refuse');
  return result.reason;
}

// --- senderIs ---------------------------------------------------------------------------------

function windowAt(url: string, destroyed = false) {
  const mainFrame = { url };
  const webContents = { mainFrame };
  return { win: { isDestroyed: () => destroyed, webContents }, mainFrame, webContents };
}

describe('senderIs', () => {
  it('[lpw-11.3] accepts the main frame of the window at its own scheme', () => {
    const { win, mainFrame, webContents } = windowAt('mr://app/index.html');
    expect(senderIs({ sender: webContents, senderFrame: mainFrame }, win, 'mr')).toBe(true);
  });

  it('[lpw-11.3] refuses when there is no window', () => {
    const { mainFrame, webContents } = windowAt('mr://app/index.html');
    expect(senderIs({ sender: webContents, senderFrame: mainFrame }, undefined, 'mr')).toBe(false);
  });

  it('[lpw-11.3] refuses a destroyed window', () => {
    const { win, mainFrame, webContents } = windowAt('mr://app/index.html', true);
    expect(senderIs({ sender: webContents, senderFrame: mainFrame }, win, 'mr')).toBe(false);
  });

  it("[lpw-11.3] refuses another window's contents", () => {
    const { win, mainFrame } = windowAt('mr://app/index.html');
    const other = windowAt('mr://app/index.html');
    expect(senderIs({ sender: other.webContents, senderFrame: mainFrame }, win, 'mr')).toBe(false);
  });

  it('[lpw-11.3] refuses a subframe at the own url', () => {
    const { win, webContents } = windowAt('mr://app/index.html');
    const subframe = { url: 'mr://app/index.html' };
    expect(senderIs({ sender: webContents, senderFrame: subframe }, win, 'mr')).toBe(false);
  });

  it('[lpw-11.3] refuses a null sender frame', () => {
    const { win, webContents } = windowAt('mr://app/index.html');
    expect(senderIs({ sender: webContents, senderFrame: null }, win, 'mr')).toBe(false);
  });

  it.each([
    'about:blank',
    'data:text/html,x',
    'file:///etc/passwd',
    'mr-shell://app/',
    'https://app/',
  ])('[lpw-11.3] refuses the main frame at %s', (url) => {
    const { win, mainFrame, webContents } = windowAt(url);
    expect(senderIs({ sender: webContents, senderFrame: mainFrame }, win, 'mr')).toBe(false);
  });

  it('[lpw-11.3] judges the frame against the scheme it was given', () => {
    const { win, mainFrame, webContents } = windowAt('mr-shell://app/');
    expect(senderIs({ sender: webContents, senderFrame: mainFrame }, win, 'mr-shell')).toBe(true);
  });
});

// --- openExternalHandler ----------------------------------------------------------------------

function externalRig(start = 10_000) {
  let clock = start;
  const open = vi.fn((_url: string): void => undefined);
  const handler = openExternalHandler({ open, now: () => clock });
  return {
    handler,
    open,
    at(ms: number) {
      clock = ms;
    },
  };
}

describe('openExternalHandler', () => {
  it('[lpw-11.3] opens the store page for a trusted caller', () => {
    const rig = externalRig();
    expect(rig.handler(true, STORE_URL)).toBe(true);
    expect(rig.open.mock.calls).toEqual([[STORE_URL]]);
  });

  it('[lpw-11.3] refuses an untrusted caller', () => {
    const rig = externalRig();
    expect(rig.handler(false, STORE_URL)).toBe(false);
    expect(rig.open).not.toHaveBeenCalled();
  });

  it.each([
    undefined,
    null,
    42,
    { toString: () => STORE_URL },
    [STORE_URL],
  ])('[lpw-11.3] refuses the non-string %j', (url) => {
    const rig = externalRig();
    expect(rig.handler(true, url)).toBe(false);
    expect(rig.open).not.toHaveBeenCalled();
  });

  it.each([
    'https://store.steampowered.com',
    'https://store.steampowered.com/app/1',
    'http://store.steampowered.com/',
    'https://store.steampowered.com.evil.example/',
    'https://example.com/',
    'javascript:alert(1)',
    'file:///etc/passwd',
    '',
  ])('[lpw-11.3] refuses %j, which is off the allow-list', (url) => {
    expect(core.external_open_allowed(url, undefined)).toBe(false);
    const rig = externalRig();
    expect(rig.handler(true, url)).toBe(false);
    expect(rig.open).not.toHaveBeenCalled();
  });

  it('[lpw-11.3] refuses a second open less than 1000 ms after the last accepted one', () => {
    const rig = externalRig(10_000);
    expect(rig.handler(true, STORE_URL)).toBe(true);
    rig.at(10_999);
    expect(rig.handler(true, STORE_URL)).toBe(false);
    expect(rig.open).toHaveBeenCalledTimes(1);
  });

  it('[lpw-11.3] accepts again 1000 ms after the last accepted open', () => {
    const rig = externalRig(10_000);
    expect(rig.handler(true, STORE_URL)).toBe(true);
    rig.at(11_000);
    expect(rig.handler(true, STORE_URL)).toBe(true);
    expect(rig.open).toHaveBeenCalledTimes(2);
  });

  // The window runs from the last ACCEPTED call: a refused call in between does not extend it.
  it('[lpw-11.3] a refused open does not restart the 1000 ms window', () => {
    const rig = externalRig(10_000);
    expect(rig.handler(true, STORE_URL)).toBe(true);
    rig.at(10_500);
    expect(rig.handler(true, STORE_URL)).toBe(false);
    rig.at(11_000);
    expect(rig.handler(true, STORE_URL)).toBe(true);
  });

  it('[lpw-11.3] an untrusted or off-list call does not start the window', () => {
    const rig = externalRig(10_000);
    expect(rig.handler(false, STORE_URL)).toBe(false);
    expect(rig.handler(true, 'https://example.com/')).toBe(false);
    rig.at(10_001);
    expect(rig.handler(true, STORE_URL)).toBe(true);
    expect(rig.open.mock.calls).toEqual([[STORE_URL]]);
  });

  /** What the handler answers a trusted caller for the store page at each time. */
  const answersAt = (rig: ReturnType<typeof externalRig>, times: readonly number[]): boolean[] =>
    times.map((ms) => {
      rig.at(ms);
      return rig.handler(true, STORE_URL);
    });

  it('[rb-181.2] refuses at 999 ms and hands over at 1000 ms after the first', () => {
    const rig = externalRig();
    expect(answersAt(rig, [10_000, 10_999, 11_000])).toEqual([true, false, true]);
    expect(rig.open.mock.calls).toEqual([[STORE_URL], [STORE_URL]]);
  });

  it('[rb-181.2] counts the gap from the last hand-over, not from the first', () => {
    const rig = externalRig();
    expect(answersAt(rig, [10_000, 11_000, 11_999, 12_000])).toEqual([true, true, false, true]);
    expect(rig.open).toHaveBeenCalledTimes(3);
  });

  it('[rb-181.2] refuses while the clock reads earlier than at the last hand-over', () => {
    const rig = externalRig();
    expect(answersAt(rig, [10_000, 9_999, 5_000, 11_000])).toEqual([true, false, false, true]);
    expect(rig.open).toHaveBeenCalledTimes(2);
  });

  it('[rb-181.2] never hands over an off-list address, which starts no gap', () => {
    const rig = externalRig();
    expect(rig.handler(true, 'https://example.com/')).toBe(false);
    expect(answersAt(rig, [10_001])).toEqual([true]);
    rig.at(11_001);
    expect(rig.handler(true, 'https://example.com/')).toBe(false);
    expect(answersAt(rig, [11_002])).toEqual([true]);
    expect(rig.open.mock.calls).toEqual([[STORE_URL], [STORE_URL]]);
  });
});

// --- saveFileHandler --------------------------------------------------------------------------

const GOOD_FILE = {
  name: 'mr-bug-abc123-1766400000000.json',
  mimeType: 'application/json',
  text: '{"ok":true}',
};
const PICKED = '/home/player/Documents/mr-bug-abc123-1766400000000.json';

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
}

function deferred<T>(): Deferred<T> {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function saveRig(
  pick: (name: string) => Promise<string | undefined> = async () => PICKED,
  write: (path: string, text: string) => Promise<void> = async () => undefined,
) {
  const pickPath = vi.fn(pick);
  const writeFn = vi.fn(write);
  const handler = saveFileHandler({ pickPath, write: writeFn });
  return { handler, pickPath, write: writeFn };
}

describe('saveFileHandler', () => {
  it('[lpw-11.3] saves a valid file to the picked path', async () => {
    const rig = saveRig();
    expect(await rig.handler(true, GOOD_FILE)).toBe('saved');
    expect(rig.pickPath.mock.calls).toEqual([[GOOD_FILE.name]]);
    expect(rig.write.mock.calls).toEqual([[PICKED, GOOD_FILE.text]]);
  });

  it('[lpw-11.3] refuses an untrusted caller and calls nothing', async () => {
    const rig = saveRig();
    expect(await rig.handler(false, GOOD_FILE)).toBe('refused');
    expect(rig.pickPath).not.toHaveBeenCalled();
    expect(rig.write).not.toHaveBeenCalled();
  });

  it.each([
    { label: 'null', file: null },
    { label: 'a string', file: 'x.json' },
    { label: 'no text', file: { name: GOOD_FILE.name, mimeType: 'application/json' } },
    { label: 'a numeric text', file: { ...GOOD_FILE, text: 7 } },
    { label: 'a numeric name', file: { ...GOOD_FILE, name: 7 } },
    { label: 'inherited fields', file: Object.create(GOOD_FILE) as unknown },
  ])('[lpw-11.3] refuses $label as the file and calls nothing', async ({ file }) => {
    const rig = saveRig();
    expect(await rig.handler(true, file)).toBe('refused');
    expect(rig.pickPath).not.toHaveBeenCalled();
    expect(rig.write).not.toHaveBeenCalled();
  });

  it.each([
    { label: 'a parent path', file: { ...GOOD_FILE, name: '../x.json' } },
    { label: 'a batch file', file: { ...GOOD_FILE, name: 'x.bat' } },
    { label: 'a device name', file: { ...GOOD_FILE, name: 'nul.json' } },
    { label: 'a non-json type', file: { ...GOOD_FILE, mimeType: 'text/plain' } },
  ])('[lpw-11.3] refuses $label that the core refuses', async ({ file }) => {
    expect(core.saved_file_refusal(file.name, file.mimeType, BigInt(file.text.length))).toEqual(
      expect.any(String),
    );
    const rig = saveRig();
    expect(await rig.handler(true, file)).toBe('refused');
    expect(rig.pickPath).not.toHaveBeenCalled();
  });

  // 16 777 217 two-byte characters: under the limit in UTF-16 units, over it in UTF-8 bytes.
  it('[lpw-11.3] measures the size in UTF-8 bytes and refuses one over 32 MiB', async () => {
    const rig = saveRig();
    const text = E_ACUTE.repeat(MAX_BYTES / 2 + 1);
    expect(await rig.handler(true, { ...GOOD_FILE, text })).toBe('refused');
    expect(rig.pickPath).not.toHaveBeenCalled();
  });

  it('[lpw-11.3] saves a file of exactly 32 MiB in UTF-8 bytes', async () => {
    const rig = saveRig();
    const text = E_ACUTE.repeat(MAX_BYTES / 2);
    expect(await rig.handler(true, { ...GOOD_FILE, text })).toBe('saved');
    expect(rig.write).toHaveBeenCalledTimes(1);
  });

  it('[lpw-11.3] answers cancelled and writes nothing when no path is picked', async () => {
    const rig = saveRig(async () => undefined);
    expect(await rig.handler(true, GOOD_FILE)).toBe('cancelled');
    expect(rig.write).not.toHaveBeenCalled();
  });

  it('[lpw-11.3] answers failed when the write rejects', async () => {
    const rig = saveRig(undefined, async () => {
      throw new Error('disk full (test)');
    });
    expect(await rig.handler(true, GOOD_FILE)).toBe('failed');
  });

  it('[lpw-11.3] answers failed and writes nothing when picking rejects', async () => {
    const rig = saveRig(async () => {
      throw new Error('dialog failed (test)');
    });
    expect(await rig.handler(true, GOOD_FILE)).toBe('failed');
    expect(rig.write).not.toHaveBeenCalled();
  });

  it('[lpw-11.3] refuses a save while an earlier one is unsettled, then accepts again', async () => {
    const gate = deferred<string | undefined>();
    const rig = saveRig(() => gate.promise);
    const first = rig.handler(true, GOOD_FILE);
    expect(await rig.handler(true, GOOD_FILE)).toBe('refused');
    expect(rig.pickPath).toHaveBeenCalledTimes(1);
    gate.resolve(PICKED);
    expect(await first).toBe('saved');
    rig.pickPath.mockImplementation(async () => PICKED);
    expect(await rig.handler(true, GOOD_FILE)).toBe('saved');
    expect(rig.write).toHaveBeenCalledTimes(2);
  });

  it.each([
    { label: 'a failed write', pick: async () => PICKED, failWrite: true },
    {
      label: 'a failed pick',
      pick: async (): Promise<string> => Promise.reject(new Error('x')),
      failWrite: false,
    },
    { label: 'a cancel', pick: async () => undefined, failWrite: false },
  ])('[lpw-11.3] accepts a later save after $label', async ({ pick, failWrite }) => {
    let writes = 0;
    const rig = saveRig(pick, async () => {
      writes += 1;
      if (failWrite && writes === 1) throw new Error('disk full (test)');
    });
    expect(await rig.handler(true, GOOD_FILE)).not.toBe('saved');
    rig.pickPath.mockImplementation(async () => PICKED);
    expect(await rig.handler(true, GOOD_FILE)).toBe('saved');
  });
});

// --- openWorldHandler -------------------------------------------------------------------------

function worldRig(busy = false) {
  const open = vi.fn(
    (_world: {
      readonly documentJson: string;
      readonly policy: string;
      readonly pin?: string;
      readonly uri: string;
    }) => undefined,
  );
  const handler = openWorldHandler({ busy: () => busy, open });
  return { handler, open };
}

describe('openWorldHandler', () => {
  it('[lpw-11.5] opens a private world document and its policy for a valid address', async () => {
    const rig = worldRig();
    expect(await rig.handler(true, { uri: WORLD_URI, db: WORLD_DB })).toEqual({ ok: true });
    expect(rig.open.mock.calls).toEqual([
      [
        {
          documentJson: core.private_document(WORLD_URI, WORLD_DB),
          policy: core.content_security_policy(WORLD_URI),
          uri: WORLD_URI,
        },
      ],
    ]);
  });

  it('[lpw-11.5] the opened document parses to kind private and host desktop', async () => {
    const rig = worldRig();
    await rig.handler(true, { uri: WORLD_URI, db: WORLD_DB });
    const world = rig.open.mock.calls[0]?.[0];
    expect(JSON.parse(world?.documentJson ?? 'null')).toEqual({
      connection: { uri: WORLD_URI, db: WORLD_DB, kind: 'private' },
      host: 'desktop',
    });
  });

  it("[lpw-11.5] builds the document from the resolver's trimmed address", async () => {
    const rig = worldRig();
    expect(await rig.handler(true, { uri: `  ${WORLD_URI}  `, db: ` ${WORLD_DB} ` })).toEqual({
      ok: true,
    });
    expect(rig.open.mock.calls[0]?.[0]?.documentJson).toBe(
      core.private_document(WORLD_URI, WORLD_DB),
    );
  });

  it('[lpw-11.5] refuses an untrusted caller', async () => {
    const rig = worldRig();
    expect(await rig.handler(false, { uri: WORLD_URI, db: WORLD_DB })).toEqual({
      ok: false,
      reason: 'refused',
    });
    expect(rig.open).not.toHaveBeenCalled();
  });

  it('[lpw-11.5] refuses while a world is already open', async () => {
    const rig = worldRig(true);
    expect(await rig.handler(true, { uri: WORLD_URI, db: WORLD_DB })).toEqual({
      ok: false,
      reason: 'a world is already open',
    });
    expect(rig.open).not.toHaveBeenCalled();
  });

  it.each([
    { label: 'a kind field', value: { uri: WORLD_URI, db: WORLD_DB, kind: 'official' } },
    { label: 'a telemetry field', value: { uri: WORLD_URI, db: WORLD_DB, telemetry: true } },
    { label: 'an http uri', value: { uri: 'http://127.0.0.1:3000/', db: WORLD_DB } },
    { label: 'a db with a space', value: { uri: WORLD_URI, db: 'bad name' } },
    { label: 'no db', value: { uri: WORLD_URI } },
    { label: 'null', value: null },
  ])("[lpw-11.5] refuses $label with the address reader's reason", async ({ value }) => {
    const rig = worldRig();
    expect(await rig.handler(true, value)).toEqual({ ok: false, reason: refusalReason(value) });
    expect(rig.open).not.toHaveBeenCalled();
  });

  // The resolver accepts an IPv6 literal; the core's origin rule refuses it.
  it("[lpw-11.5] refuses an address the core's origin rule refuses, with its reason", async () => {
    const uri = 'ws://[::1]:3000/';
    expect(worldEntryFromValue({ uri, db: WORLD_DB }).ok).toBe(true);
    const rig = worldRig();
    expect(await rig.handler(true, { uri, db: WORLD_DB })).toEqual({
      ok: false,
      reason: thrownMessage(() => core.world_origin(uri)),
    });
    expect(rig.open).not.toHaveBeenCalled();
  });

  const PINNED_URI = 'wss://h.example:24000';
  const PIN = 'a1'.repeat(32);

  it('[lpw-18.3] opens an address with a fingerprint once, with its pin, uri and policy', async () => {
    const rig = worldRig();
    const entry = { uri: PINNED_URI, db: WORLD_DB, fingerprint: PIN };
    expect(await rig.handler(true, entry)).toEqual({ ok: true });
    expect(rig.open.mock.calls).toEqual([
      [
        {
          documentJson: expect.any(String),
          policy: core.content_security_policy(PINNED_URI),
          pin: PIN,
          uri: PINNED_URI,
        },
      ],
    ]);
  });

  it('[lpw-18.3] the document of a pinned world carries the fingerprint', async () => {
    const rig = worldRig();
    await rig.handler(true, { uri: PINNED_URI, db: WORLD_DB, fingerprint: PIN });
    expect(JSON.parse(rig.open.mock.calls[0]?.[0]?.documentJson ?? 'null')).toEqual({
      connection: { uri: PINNED_URI, db: WORLD_DB, kind: 'private', fingerprint: PIN },
      host: 'desktop',
    });
  });

  it('[lpw-18.3] an address with no fingerprint opens with no pin, in the call or the document', async () => {
    const rig = worldRig();
    expect(await rig.handler(true, { uri: PINNED_URI, db: WORLD_DB })).toEqual({ ok: true });
    expect(rig.open).toHaveBeenCalledTimes(1);
    const world = rig.open.mock.calls[0]?.[0];
    expect(world?.uri).toBe(PINNED_URI);
    expect(world).not.toHaveProperty('pin');
    expect(JSON.parse(world?.documentJson ?? 'null')).toEqual({
      connection: { uri: PINNED_URI, db: WORLD_DB, kind: 'private' },
      host: 'desktop',
    });
  });

  it('[lpw-18.5] an address opened with a pin before opens with none when it has no fingerprint', async () => {
    const rig = worldRig();
    const address = { uri: PINNED_URI, db: WORLD_DB };
    expect(await rig.handler(true, { ...address, fingerprint: PIN })).toEqual({ ok: true });
    expect(await rig.handler(true, address)).toEqual({ ok: true });
    expect(rig.open.mock.calls.map(([world]) => world.pin)).toEqual([PIN, undefined]);
    expect(rig.open.mock.calls[1]?.[0]).toStrictEqual({
      documentJson: core.private_document(PINNED_URI, WORLD_DB),
      policy: core.content_security_policy(PINNED_URI),
      uri: PINNED_URI,
    });
  });

  it.each([
    { label: 'a fingerprint for a ws address', uri: WORLD_URI, fingerprint: PIN },
    { label: 'an upper-case fingerprint', uri: PINNED_URI, fingerprint: PIN.toUpperCase() },
    { label: 'a 63-character fingerprint', uri: PINNED_URI, fingerprint: PIN.slice(1) },
    { label: 'a numeric fingerprint', uri: PINNED_URI, fingerprint: 7 },
    { label: 'a null fingerprint', uri: PINNED_URI, fingerprint: null },
    { label: 'a list holding a fingerprint', uri: PINNED_URI, fingerprint: [PIN] },
  ])('[lpw-18.3] opens nothing for $label and says why', async ({ uri, fingerprint }) => {
    const rig = worldRig();
    const value = { uri, db: WORLD_DB, fingerprint };
    expect(await rig.handler(true, value)).toEqual({ ok: false, reason: refusalReason(value) });
    expect(rig.open).not.toHaveBeenCalled();
  });

  it.each([
    { label: 'a typed address', entry: { uri: WORLD_URI, db: WORLD_DB } },
    { label: 'an invite', entry: { uri: PINNED_URI, db: WORLD_DB, fingerprint: PIN } },
  ])('[lpw-16.4] $label opens with no telemetry in its policy or document', async ({ entry }) => {
    const rig = worldRig();
    expect(await rig.handler(true, entry)).toEqual({ ok: true });
    const world = rig.open.mock.calls[0]?.[0];
    expect(world?.policy).toBe(core.content_security_policy(entry.uri));
    const { connection } = JSON.parse(world?.documentJson ?? 'null') as { connection: object };
    expect(connection).toMatchObject({ uri: entry.uri, kind: 'private' });
    expect(connection).not.toHaveProperty('telemetry');
  });

  // --- the door ---

  const PINNED = { uri: PINNED_URI, db: WORLD_DB, fingerprint: PIN };
  const BUSY = { ok: false, reason: 'the shell is busy' };

  function doorRig(answer: () => Promise<DoorOutcome> = async () => ({ enter: true })) {
    let busy = false;
    const order: string[] = [];
    const open = vi.fn((_world: OpenedAddress): void => {
      order.push('open');
    });
    const door = vi.fn((_world: OpenedAddress, _db: string, _password: string | undefined) => {
      order.push('door');
      return answer();
    });
    return {
      handler: openWorldHandler({ busy: () => busy, open, door }),
      open,
      door,
      order,
      nowBusy: () => {
        busy = true;
      },
    };
  }

  it('[lpw-14.10] knocks at no door for an address with no fingerprint', async () => {
    const rig = doorRig();
    expect(await rig.handler(true, { uri: PINNED_URI, db: WORLD_DB })).toEqual({ ok: true });
    expect(rig.order).toEqual(['open']);
  });

  it('[lpw-14.10] knocks for an address with a fingerprint before it opens it', async () => {
    const rig = doorRig();
    expect(await rig.handler(true, PINNED)).toEqual({ ok: true });
    expect(rig.order).toEqual(['door', 'open']);
    const [world] = rig.open.mock.calls[0] ?? [];
    expect(world?.pin).toBe(PIN);
    expect(rig.door.mock.calls).toEqual([[world, WORLD_DB, undefined]]);
  });

  it.each([
    'required',
    'wrong',
    'locked',
  ] as const)('[lpw-14.10] opens nothing and says the password is %s', async (password) => {
    const reason = 'the door says no (test)';
    const rig = doorRig(async () => ({ enter: false, reason, password }));
    expect(await rig.handler(true, PINNED)).toEqual({ ok: false, reason, password });
    expect(rig.open).not.toHaveBeenCalled();
  });

  it('[lpw-14.10] a refusal that is not about the password names none', async () => {
    const reason = 'another certificate (test)';
    const rig = doorRig(async () => ({ enter: false, reason }));
    expect(await rig.handler(true, PINNED)).toStrictEqual({ ok: false, reason });
    expect(rig.open).not.toHaveBeenCalled();
  });

  it.each([
    { label: '1 character', password: 'a' },
    { label: '1024 characters', password: 'a'.repeat(1024) },
  ])('[lpw-14.10] hands the door a password of $label', async ({ password }) => {
    const rig = doorRig();
    await rig.handler(true, PINNED, password);
    expect(rig.door.mock.calls.map((call) => call[2])).toEqual([password]);
  });

  it.each([
    { label: 'a number', password: 7 },
    { label: 'an object', password: { toString: () => 'a' } },
    { label: 'a list', password: ['a'] },
    { label: 'null', password: null },
    { label: 'empty text', password: '' },
    { label: '1025 characters', password: 'a'.repeat(1025) },
  ])('[lpw-14.10] hands the door no password for $label', async ({ password }) => {
    const rig = doorRig();
    await rig.handler(true, PINNED, password);
    expect(rig.door.mock.calls.map((call) => call[2])).toEqual([undefined]);
  });

  it('[lpw-14.10] refuses a second call while the first waits on the door, then accepts', async () => {
    const waiting = deferred<DoorOutcome>();
    const rig = doorRig(() => waiting.promise);
    const first = rig.handler(true, PINNED);
    expect(await rig.handler(true, PINNED)).toEqual(BUSY);
    expect(await rig.handler(true, { uri: WORLD_URI, db: WORLD_DB })).toEqual(BUSY);
    expect(rig.order).toEqual(['door']);
    waiting.resolve({ enter: false, reason: 'no (test)' });
    expect(await first).toEqual({ ok: false, reason: 'no (test)' });
    expect(await rig.handler(true, { uri: WORLD_URI, db: WORLD_DB })).toEqual({ ok: true });
  });

  it('[lpw-14.10] opens nothing when a world opened while the door was asked', async () => {
    const waiting = deferred<DoorOutcome>();
    const rig = doorRig(() => waiting.promise);
    const call = rig.handler(true, PINNED);
    rig.nowBusy();
    waiting.resolve({ enter: true });
    expect(await call).toEqual({ ok: false, reason: 'a world is already open' });
    expect(rig.open).not.toHaveBeenCalled();
  });

  it('[lpw-14.10] says why the door could not be asked, opens nothing and accepts again', async () => {
    const rig = doorRig(async () => {
      throw new Error('no window (test)');
    });
    expect(await rig.handler(true, PINNED)).toEqual({ ok: false, reason: 'no window (test)' });
    expect(rig.open).not.toHaveBeenCalled();
    expect(await rig.handler(true, { uri: WORLD_URI, db: WORLD_DB })).toEqual({ ok: true });
  });

  it('[lpw-14.10] an untrusted caller reaches no door', async () => {
    const rig = doorRig();
    expect(await rig.handler(false, PINNED, 'a')).toEqual({ ok: false, reason: 'refused' });
    expect(rig.order).toEqual([]);
  });
});

// --- officialHandlers -------------------------------------------------------------------------

describe('officialHandlers', () => {
  const OFFICIAL: OpenedAddress = {
    documentJson: '{"test":"the official document"}',
    policy: "default-src 'none'",
    uri: 'wss://play.example',
    official: true,
  };
  const refusedAddress = (): OpenedAddress => {
    throw new Error('the address is refused (test)');
  };

  function officialRig(address: () => OpenedAddress | undefined = () => OFFICIAL, busy = false) {
    const deps = {
      address: vi.fn(address),
      busy: () => busy,
      open: vi.fn((_world: OpenedAddress): void => undefined),
    };
    return { handlers: officialHandlers(deps), ...deps };
  }

  it('[acs-12.1] offers the official server a build names', () => {
    expect(officialRig().handlers.offered(true)).toBe(true);
  });

  it.each([
    { label: 'names none', address: () => undefined },
    { label: 'names a refused address', address: refusedAddress },
  ])('[acs-12.2] offers nothing when the build $label', ({ address }) => {
    expect(officialRig(address).handlers.offered(true)).toBe(false);
  });

  it('[acs-12.2] offers an untrusted caller nothing and reads no address for it', () => {
    const rig = officialRig();
    expect(rig.handlers.offered(false)).toBe(false);
    expect(rig.address).not.toHaveBeenCalled();
  });

  it('[acs-12.1] opens exactly the address the build names, once', async () => {
    const rig = officialRig();
    expect(await rig.handlers.open(true)).toEqual({ ok: true });
    expect(rig.open).toHaveBeenCalledTimes(1);
    expect(rig.open.mock.calls[0]?.[0]).toBe(OFFICIAL);
  });

  it.each([
    {
      label: 'an untrusted caller, before anything else',
      trusted: false,
      busy: true,
      address: () => undefined,
      reason: 'refused',
    },
    {
      label: 'a second world, before the address',
      trusted: true,
      busy: true,
      address: () => undefined,
      reason: 'a world is already open',
    },
    {
      label: 'a build that names no server',
      trusted: true,
      busy: false,
      address: () => undefined,
      reason: 'this build names no official server',
    },
    {
      label: 'a refused address, with its reason',
      trusted: true,
      busy: false,
      address: refusedAddress,
      reason: 'the address is refused (test)',
    },
  ])('[acs-12.2] opens nothing for $label', async ({ trusted, busy, address, reason }) => {
    const rig = officialRig(address, busy);
    expect(await rig.handlers.open(trusted)).toEqual({ ok: false, reason });
    expect(rig.open).not.toHaveBeenCalled();
  });

  it('[acs-12.2] opens nothing for an untrusted caller where a trusted one could open', async () => {
    const rig = officialRig();
    expect(await rig.handlers.open(false)).toEqual({ ok: false, reason: 'refused' });
    expect(rig.open).not.toHaveBeenCalled();
  });

  it.each([
    { label: 'named', address: () => OFFICIAL },
    { label: 'refused', address: refusedAddress },
    { label: 'absent', address: () => undefined },
  ])('[acs-12.2] a busy shell does not read the address, here $label', async ({ address }) => {
    const rig = officialRig(address, true);
    expect(await rig.handlers.open(true)).toEqual({
      ok: false,
      reason: 'a world is already open',
    });
    expect(rig.address).not.toHaveBeenCalled();
    expect(rig.open).not.toHaveBeenCalled();
  });
});

// --- accountTokenHandler----------------------------------------------------------------------

describe('accountTokenHandler', () => {
  const TOKEN: AccountTokenResult = { kind: 'token', token: 'aaa.bbb.ccc' };
  const NONE = { kind: 'none' };

  function tokenRig(answer: () => Promise<AccountTokenResult> = async () => TOKEN) {
    const window = { official: true };
    const token = vi.fn(answer);
    const handler = accountTokenHandler({ official: () => window.official, token });
    return { handler, token, window };
  }

  it("[acs-12.1] answers the official window's page with the token", async () => {
    const rig = tokenRig();
    expect(await rig.handler(true)).toStrictEqual(TOKEN);
    expect(rig.token).toHaveBeenCalledTimes(1);
  });

  it('[acs-12.2] answers an untrusted caller none and asks for no token', async () => {
    const rig = tokenRig();
    expect(await rig.handler(false)).toStrictEqual(NONE);
    expect(rig.token).not.toHaveBeenCalled();
  });

  it('[acs-12.2] answers a window on another world none and asks for no token', async () => {
    const rig = tokenRig();
    rig.window.official = false;
    expect(await rig.handler(true)).toStrictEqual(NONE);
    expect(rig.token).not.toHaveBeenCalled();
  });

  it('[acs-12.2] answers none when the window left the official world while it waited', async () => {
    const waiting = deferred<AccountTokenResult>();
    const rig = tokenRig(() => waiting.promise);
    const call = rig.handler(true);
    rig.window.official = false;
    waiting.resolve(TOKEN);
    expect(await call).toStrictEqual(NONE);
  });

  it('[acs-12.2] answers unavailable when the token cannot be asked for', async () => {
    const rig = tokenRig(() => Promise.reject(new Error('lost (test)')));
    expect(await rig.handler(true)).toStrictEqual({ kind: 'unavailable' });
  });

  it('[acs-12.1] lets nothing but the token across the bridge', async () => {
    const extra = { ...TOKEN, expiresInMs: 1, ticket: '0abc' };
    const rig = tokenRig(async () => extra);
    const answer = await rig.handler(true);
    expect(answer).toStrictEqual(TOKEN);
    expect(answer).not.toBe(extra);
  });

  it.each([
    'steam-not-running',
    'refused',
    'unavailable',
  ] as const)('[acs-12.2] passes on %s and nothing beside it', async (kind) => {
    const extra = { kind, status: 503, token: 'aaa.bbb.ccc' };
    const rig = tokenRig(async () => extra);
    expect(await rig.handler(true)).toStrictEqual({ kind });
  });
});

// --- worldsHandlers ---------------------------------------------------------------------------

describe('worldsHandlers', () => {
  const FERN: WorldSummary = {
    id: '00000000000000a1',
    name: 'Fern Hollow',
    lastPlayed: 1_766_400_000_000,
    readable: true,
  };
  const MOSS: WorldSummary = {
    id: '00000000000000b2',
    name: 'Moss Gate',
    lastPlayed: null,
    readable: true,
  };
  const BROKEN: WorldSummary = {
    id: '00000000000000c3',
    name: '00000000000000c3',
    lastPlayed: null,
    readable: false,
  };
  const NEW_ID = '00000000000000d4';
  const ABSENT_ID = '00000000000000e5';
  const REFUSED = { ok: false, reason: 'refused' };
  const NO_SUCH_WORLD = { ok: false, reason: 'no such world' };
  const WORLD_OPEN = { ok: false, reason: 'a world is already open' };
  const SHELL_BUSY = { ok: false, reason: 'the shell is busy' };

  interface Held<T> extends Deferred<T> {
    reject(error: Error): void;
  }

  function held<T>(): Held<T> {
    let resolve: (value: T) => void = () => undefined;
    let reject: (error: Error) => void = () => undefined;
    const promise = new Promise<T>((yes, no) => {
      resolve = yes;
      reject = no;
    });
    return { promise, resolve, reject };
  }

  async function drain(): Promise<void> {
    for (let i = 0; i < 30; i += 1) await Promise.resolve();
  }

  interface RigOptions {
    readonly busy?: boolean;
    readonly create?: (name: string) => Promise<string>;
    readonly open?: (id: string) => Promise<void>;
    readonly remove?: (id: string) => Promise<void>;
  }

  function rig(options: RigOptions = {}) {
    const listed: WorldSummary[] = [FERN, MOSS, BROKEN];
    const deps = {
      busy: vi.fn(() => options.busy ?? false),
      list: vi.fn(() => [...listed]),
      create: vi.fn(
        options.create ??
          (async (name: string): Promise<string> => {
            listed.push({ id: NEW_ID, name, lastPlayed: null, readable: true });
            return NEW_ID;
          }),
      ),
      open: vi.fn(options.open ?? (async (_id: string): Promise<void> => undefined)),
      remove: vi.fn(options.remove ?? (async (_id: string): Promise<void> => undefined)),
    };
    return { handlers: worldsHandlers(deps), deps, listed };
  }

  type Rig = ReturnType<typeof rig>;

  function expectNoDepCalled({ deps }: Rig): void {
    for (const dep of Object.values(deps)) expect(dep).not.toHaveBeenCalled();
  }

  /** How often `create`, `open` and `remove` were called. */
  function acted({ deps }: Rig): number[] {
    return [deps.create, deps.open, deps.remove].map((dep) => dep.mock.calls.length);
  }

  // --- list ---

  it('[lpw-13.3] list answers an untrusted caller with nothing and reads nothing', () => {
    const r = rig();
    expect(r.handlers.list(false)).toEqual([]);
    expectNoDepCalled(r);
  });

  it('[lpw-13.3] list answers every world in the order it was listed', () => {
    const r = rig();
    expect(r.handlers.list(true)).toEqual([FERN, MOSS, BROKEN]);
  });

  it('[lpw-13.2] list lets nothing but the four shown fields across the bridge', () => {
    const r = rig();
    const extra = { dir: '/home/player/worlds/x', token: 'aaa.bbb.ccc', port: 20_001 };
    r.deps.list.mockReturnValue([{ ...FERN, ...extra }]);
    const answer = r.handlers.list(true);
    expect(answer).toEqual([FERN]);
    expect(Reflect.ownKeys(answer[0]!).sort()).toEqual(['id', 'lastPlayed', 'name', 'readable']);
  });

  // --- create ---

  it('[lpw-13.1] create refuses an untrusted caller and calls nothing', async () => {
    const r = rig();
    expect(await r.handlers.create(false, 'Dew Point')).toEqual(REFUSED);
    expectNoDepCalled(r);
  });

  it.each([
    { label: 'undefined', name: undefined },
    { label: 'a number', name: 7 },
    { label: 'an object with toString', name: { toString: () => 'Dew Point' } },
    { label: 'an array of one name', name: ['Dew Point'] },
    { label: 'an empty name', name: '' },
    { label: 'a name of spaces', name: '   ' },
    { label: 'a 41-character name', name: 'a'.repeat(41) },
    { label: 'a name holding a control character', name: `Dew${String.fromCharCode(7)}Point` },
  ])('[lpw-13.1] create refuses $label with a reason and creates nothing', async ({ name }) => {
    const r = rig();
    expect(await r.handlers.create(true, name)).toEqual({
      ok: false,
      reason: expect.stringMatching(/\S/),
    });
    expect(acted(r)).toEqual([0, 0, 0]);
  });

  it('[lpw-13.1] create passes the trimmed name on, then opens the id it was given', async () => {
    const r = rig();
    expect(await r.handlers.create(true, '  Dew Point ')).toEqual({ ok: true });
    expect(r.deps.create.mock.calls).toEqual([['Dew Point']]);
    expect(r.deps.open.mock.calls).toEqual([[NEW_ID]]);
  });

  it('[lpw-13.1] create accepts a name of 40 characters once trimmed', async () => {
    const r = rig();
    const name = 'a'.repeat(40);
    expect(await r.handlers.create(true, ` ${name} `)).toEqual({ ok: true });
    expect(r.deps.create.mock.calls).toEqual([[name]]);
  });

  it('[lpw-13.1] create answers only after the new world has opened', async () => {
    const creating = held<string>();
    const opening = held<void>();
    const r = rig({ create: () => creating.promise, open: () => opening.promise });
    let answer: OpenWorldResult | undefined;
    const call = r.handlers.create(true, 'Dew Point').then((result) => {
      answer = result;
    });
    await drain();
    expect(r.deps.open).not.toHaveBeenCalled();
    r.listed.push({ ...MOSS, id: NEW_ID });
    creating.resolve(NEW_ID);
    await drain();
    expect(r.deps.open).toHaveBeenCalledTimes(1);
    expect(answer).toBeUndefined();
    opening.resolve(undefined);
    await call;
    expect(answer).toEqual({ ok: true });
  });

  it('[lpw-13.1] create shows why the creation failed and opens nothing', async () => {
    const r = rig({ create: () => Promise.reject(new Error('no usable port (test)')) });
    expect(await r.handlers.create(true, 'Dew Point')).toEqual({
      ok: false,
      reason: 'no usable port (test)',
    });
    expect(r.deps.open).not.toHaveBeenCalled();
  });

  it('[lpw-13.1] create shows why the new world did not open', async () => {
    const r = rig({ open: () => Promise.reject(new Error('publish refused (test)')) });
    expect(await r.handlers.create(true, 'Dew Point')).toEqual({
      ok: false,
      reason: 'publish refused (test)',
    });
  });

  it('[lpw-13.1] create is refused while a world is open', async () => {
    const r = rig({ busy: true });
    expect(await r.handlers.create(true, 'Dew Point')).toEqual(WORLD_OPEN);
    expect(acted(r)).toEqual([0, 0, 0]);
  });

  // --- open ---

  it('[lpw-13.4] open refuses an untrusted caller and calls nothing', async () => {
    const r = rig();
    expect(await r.handlers.open(false, FERN.id)).toEqual(REFUSED);
    expectNoDepCalled(r);
  });

  // Each malformed string is also in the listing, so only the pattern can refuse it.
  const BAD_IDS = [
    { label: 'undefined', id: undefined },
    { label: 'a number', id: 1 },
    { label: 'an object with toString', id: { toString: () => FERN.id } },
    { label: 'an array of one id', id: [FERN.id] },
    { label: 'a parent path', id: '../x' },
    { label: 'an uppercase id', id: '00000000000000A1' },
    { label: 'a 15-character id', id: FERN.id.slice(1) },
    { label: 'a 17-character id', id: `0${FERN.id}` },
    { label: 'an empty id', id: '' },
  ];

  it.each(BAD_IDS)('[lpw-13.4] open knows no world by $label', async ({ id }) => {
    const r = rig();
    if (typeof id === 'string') r.listed.push({ ...FERN, id });
    expect(await r.handlers.open(true, id)).toEqual(NO_SUCH_WORLD);
    expect(r.deps.open).not.toHaveBeenCalled();
  });

  it('[lpw-13.4] open knows no world that is not listed', async () => {
    const r = rig();
    expect(await r.handlers.open(true, ABSENT_ID)).toEqual(NO_SUCH_WORLD);
    expect(r.deps.open).not.toHaveBeenCalled();
  });

  it('[lpw-13.4] open refuses a world whose files cannot be read', async () => {
    const r = rig();
    expect(await r.handlers.open(true, BROKEN.id)).toEqual({
      ok: false,
      reason: "this world's files cannot be read",
    });
    expect(r.deps.open).not.toHaveBeenCalled();
  });

  it('[lpw-13.4] open is refused while a world is open', async () => {
    const r = rig({ busy: true });
    expect(await r.handlers.open(true, FERN.id)).toEqual(WORLD_OPEN);
    expect(acted(r)).toEqual([0, 0, 0]);
  });

  it('[lpw-13.4] open opens the world asked for and answers once it has opened', async () => {
    const opening = held<void>();
    const r = rig({ open: () => opening.promise });
    let answer: OpenWorldResult | undefined;
    const call = r.handlers.open(true, MOSS.id).then((result) => {
      answer = result;
    });
    await drain();
    expect(r.deps.open.mock.calls).toEqual([[MOSS.id]]);
    expect(answer).toBeUndefined();
    opening.resolve(undefined);
    await call;
    expect(answer).toEqual({ ok: true });
  });

  it('[lpw-13.5] open tells the player the reason the world was refused', async () => {
    const reason = 'this build cannot open this world: the migration was refused (test)';
    const r = rig({ open: () => Promise.reject(new Error(reason)) });
    expect(await r.handlers.open(true, FERN.id)).toEqual({ ok: false, reason });
  });

  // --- remove ---

  it('[lpw-13.6] remove refuses an untrusted caller and removes nothing [rb-198.4]', async () => {
    const r = rig();
    expect(await r.handlers.remove(false, FERN.id)).toEqual(REFUSED);
    expectNoDepCalled(r);
  });

  it.each(
    BAD_IDS,
  )('[lpw-13.6] remove knows no world by $label and removes nothing [rb-198.4]', async ({ id }) => {
    const r = rig();
    if (typeof id === 'string') r.listed.push({ ...FERN, id });
    expect(await r.handlers.remove(true, id)).toEqual(NO_SUCH_WORLD);
    expect(acted(r)).toEqual([0, 0, 0]);
  });

  it('[lpw-13.6] remove knows no world that is not listed and removes nothing [rb-198.4]', async () => {
    const r = rig();
    expect(await r.handlers.remove(true, ABSENT_ID)).toEqual(NO_SUCH_WORLD);
    expect(acted(r)).toEqual([0, 0, 0]);
  });

  it.each([
    { label: 'a readable world', world: MOSS },
    { label: 'an unreadable world', world: BROKEN },
  ])('[lpw-13.6] remove removes $label once and no other [rb-198.2]', async ({ world }) => {
    const r = rig();
    expect(await r.handlers.remove(true, world.id)).toEqual({ ok: true });
    expect(r.deps.remove.mock.calls).toEqual([[world.id]]);
  });

  it('[lpw-13.6] remove shows why the removal failed', async () => {
    const r = rig({ remove: () => Promise.reject(new Error('port held (test)')) });
    expect(await r.handlers.remove(true, FERN.id)).toEqual({
      ok: false,
      reason: 'port held (test)',
    });
  });

  it('[lpw-13.6] remove is refused while a world is open and removes nothing [rb-198.4]', async () => {
    const r = rig({ busy: true });
    expect(await r.handlers.remove(true, FERN.id)).toEqual(WORLD_OPEN);
    expect(acted(r)).toEqual([0, 0, 0]);
  });

  // --- one at a time ---

  interface InFlight {
    readonly r: Rig;
    readonly call: Promise<OpenWorldResult>;
    finish(): void;
    fail(error: Error): void;
  }

  /** Start one action that waits in the named dep until the test settles it. */
  function start(where: string): InFlight {
    if (where === 'a creation') {
      const step = held<string>();
      const r = rig({ create: () => step.promise });
      r.listed.push({ ...MOSS, id: NEW_ID });
      const call = r.handlers.create(true, 'Dew Point');
      return { r, call, finish: () => step.resolve(NEW_ID), fail: step.reject };
    }
    const step = held<void>();
    const waits = (): Promise<void> => step.promise;
    const r = rig(where === 'a removal' ? { remove: waits } : { open: waits });
    const call =
      where === 'a removal'
        ? r.handlers.remove(true, FERN.id)
        : where === 'the opening of a created world'
          ? r.handlers.create(true, 'Dew Point')
          : r.handlers.open(true, FERN.id);
    return { r, call, finish: () => step.resolve(undefined), fail: step.reject };
  }

  const STEPS = ['a creation', 'the opening of a created world', 'an opening', 'a removal'];

  it.each(
    STEPS,
  )('[lpw-13.6] refuses every action while %s is in flight, then accepts [rb-198.4]', async (where) => {
    const { r, call, finish } = start(where);
    await drain();
    const before = acted(r);
    expect(await r.handlers.create(true, 'Second')).toEqual(SHELL_BUSY);
    expect(await r.handlers.open(true, MOSS.id)).toEqual(SHELL_BUSY);
    expect(await r.handlers.remove(true, MOSS.id)).toEqual(SHELL_BUSY);
    expect(acted(r)).toEqual(before);
    finish();
    expect(await call).toEqual({ ok: true });
    await drain();
    expect(await r.handlers.open(true, MOSS.id)).toEqual({ ok: true });
  });

  it('[lpw-13.6] refuses a second action started in the same turn [rb-198.4]', async () => {
    const r = rig();
    const first = r.handlers.remove(true, FERN.id);
    const second = r.handlers.remove(true, MOSS.id);
    expect(await second).toEqual(SHELL_BUSY);
    expect(await first).toEqual({ ok: true });
    expect(r.deps.remove.mock.calls).toEqual([[FERN.id]]);
  });

  it.each(STEPS)('[lpw-13.6] is working from the start of %s until it succeeds', async (where) => {
    const { r, call, finish } = start(where);
    expect(r.handlers.working()).toBe(true);
    await drain();
    expect(r.handlers.working()).toBe(true);
    finish();
    await call;
    await drain();
    expect(r.handlers.working()).toBe(false);
  });

  it.each(STEPS)('[lpw-13.6] is no longer working after %s failed', async (where) => {
    const { r, call, fail } = start(where);
    await drain();
    expect(r.handlers.working()).toBe(true);
    fail(new Error('failed (test)'));
    expect(await call).toEqual({ ok: false, reason: 'failed (test)' });
    await drain();
    expect(r.handlers.working()).toBe(false);
  });

  it('[lpw-13.6] is not working before any action or after a refused one', async () => {
    const r = rig();
    expect(r.handlers.working()).toBe(false);
    await r.handlers.create(true, '');
    await r.handlers.open(true, ABSENT_ID);
    await r.handlers.remove(true, ABSENT_ID);
    await drain();
    expect(r.handlers.working()).toBe(false);
  });

  it('[lpw-13.6] idle resolves at once when nothing is in flight', async () => {
    const r = rig();
    let idle = false;
    void r.handlers.idle().then(() => {
      idle = true;
    });
    await drain();
    expect(idle).toBe(true);
  });

  it.each(STEPS)('[lpw-13.6] idle waits for %s to succeed', async (where) => {
    const { r, finish } = start(where);
    let workingAtIdle: boolean | undefined;
    const idle = r.handlers.idle().then(() => {
      workingAtIdle = r.handlers.working();
    });
    await drain();
    expect(workingAtIdle).toBeUndefined();
    finish();
    await idle;
    expect(workingAtIdle).toBe(false);
  });

  it('[lpw-13.6] idle resolves after an action that failed', async () => {
    const { r, fail } = start('a removal');
    let idle = false;
    const waiting = r.handlers.idle().then(() => {
      idle = true;
    });
    await drain();
    expect(idle).toBe(false);
    fail(new Error('failed (test)'));
    await waiting;
    expect(idle).toBe(true);
  });

  // --- telemetry ---

  describe('telemetry', () => {
    const SENDS_NONE = { ok: false, reason: 'this build sends no telemetry' };

    interface TelemetryOptions extends RigOptions {
      /** The ids of the worlds with telemetry on. */
      readonly stored?: readonly string[];
      readonly read?: (id: string) => boolean;
      readonly record?: (id: string, on: boolean) => Promise<void>;
    }

    function telemetryRig(options: TelemetryOptions = {}) {
      const stored = new Set(options.stored ?? []);
      const { deps, listed } = rig(options);
      const telemetry = {
        read: vi.fn(options.read ?? ((id: string): boolean => stored.has(id))),
        record: vi.fn(
          options.record ??
            (async (id: string, on: boolean): Promise<void> => {
              if (on) stored.add(id);
              else stored.delete(id);
            }),
        ),
      };
      return { handlers: worldsHandlers({ ...deps, telemetry }), telemetry, deps, listed };
    }

    type TelemetryRig = ReturnType<typeof telemetryRig>;

    function expectUntouched({ telemetry }: TelemetryRig): void {
      expect(telemetry.read).not.toHaveBeenCalled();
      expect(telemetry.record).not.toHaveBeenCalled();
    }

    // --- who may ask, and about what ---

    it('[lpw-16.3] refuses an untrusted caller, reading and recording nothing', async () => {
      const r = telemetryRig({ stored: [FERN.id] });
      expect(await r.handlers.telemetry(false, FERN.id)).toEqual(REFUSED);
      expect(await r.handlers.telemetry(false, FERN.id, true)).toEqual(REFUSED);
      expectUntouched(r);
    });

    it('[lpw-16.3] tells an untrusted caller nothing of a build that sends none', async () => {
      expect(await rig().handlers.telemetry(false, FERN.id)).toEqual(REFUSED);
    });

    it('[lpw-16.3] says so in a build that sends no telemetry', async () => {
      const r = rig();
      expect(await r.handlers.telemetry(true, FERN.id)).toEqual(SENDS_NONE);
      expect(await r.handlers.telemetry(true, FERN.id, true)).toEqual(SENDS_NONE);
    });

    it.each(BAD_IDS)('[lpw-16.3] knows no world by $label', async ({ id }) => {
      const r = telemetryRig();
      if (typeof id === 'string') r.listed.push({ ...FERN, id });
      expect(await r.handlers.telemetry(true, id)).toEqual(NO_SUCH_WORLD);
      expect(await r.handlers.telemetry(true, id, true)).toEqual(NO_SUCH_WORLD);
      expectUntouched(r);
    });

    it.each([
      { label: 'that is not listed', id: ABSENT_ID },
      { label: 'whose files cannot be read', id: BROKEN.id },
    ])('[lpw-16.3] knows no world $label', async ({ id }) => {
      const r = telemetryRig();
      expect(await r.handlers.telemetry(true, id)).toEqual(NO_SUCH_WORLD);
      expect(await r.handlers.telemetry(true, id, true)).toEqual(NO_SUCH_WORLD);
      expectUntouched(r);
    });

    // --- reading ---

    it.each([
      { label: 'on', id: FERN.id, on: true },
      { label: 'off', id: MOSS.id, on: false },
    ])('[lpw-16.3] a read answers $label and records nothing', async ({ id, on }) => {
      const r = telemetryRig({ stored: [FERN.id] });
      expect(await r.handlers.telemetry(true, id)).toEqual({ ok: true, on });
      expect(r.telemetry.read.mock.calls).toEqual([[id]]);
      expect(r.telemetry.record).not.toHaveBeenCalled();
    });

    it('[lpw-16.3] a read that fails says why', async () => {
      const read = (): boolean => {
        throw new Error('no state (test)');
      };
      const r = telemetryRig({ read });
      expect(await r.handlers.telemetry(true, FERN.id)).toEqual({
        ok: false,
        reason: 'no state (test)',
      });
    });

    it('[lpw-16.3] a read is answered while a world is open', async () => {
      const r = telemetryRig({ busy: true, stored: [FERN.id] });
      expect(await r.handlers.telemetry(true, FERN.id)).toEqual({ ok: true, on: true });
    });

    // --- setting ---

    it.each([
      { label: 'text', on: 'true' },
      { label: 'the text on', on: 'on' },
      { label: 'a number', on: 1 },
      { label: 'zero', on: 0 },
      { label: 'null', on: null },
      { label: 'an object', on: {} },
      { label: 'a list holding a boolean', on: [true] },
    ])('[lpw-16.3] refuses $label as the setting and records nothing', async ({ on }) => {
      const r = telemetryRig();
      expect(await r.handlers.telemetry(true, FERN.id, on)).toEqual(REFUSED);
      expect(r.telemetry.record).not.toHaveBeenCalled();
    });

    it.each([
      true,
      false,
    ])('[lpw-16.3] sets %s once, for the world asked about only', async (on) => {
      const r = telemetryRig({ stored: on ? [] : [FERN.id, MOSS.id] });
      expect(await r.handlers.telemetry(true, FERN.id, on)).toEqual({ ok: true, on });
      expect(r.telemetry.record.mock.calls).toEqual([[FERN.id, on]]);
      expect(await r.handlers.telemetry(true, MOSS.id)).toEqual({ ok: true, on: !on });
    });

    it('[lpw-16.3] a set answers with what is stored after it, not with what was asked', async () => {
      const r = telemetryRig({ read: () => false });
      expect(await r.handlers.telemetry(true, FERN.id, true)).toEqual({ ok: true, on: false });
      expect(r.telemetry.record).toHaveBeenCalledTimes(1);
    });

    it('[lpw-16.3] a set goes through while a world is open', async () => {
      const r = telemetryRig({ busy: true });
      expect(await r.handlers.telemetry(true, FERN.id, true)).toEqual({ ok: true, on: true });
      expect(r.telemetry.record.mock.calls).toEqual([[FERN.id, true]]);
    });

    it('[lpw-16.3] a set that cannot be recorded says why and ends', async () => {
      const r = telemetryRig({ record: () => Promise.reject(new Error('disk full (test)')) });
      expect(await r.handlers.telemetry(true, FERN.id, true)).toEqual({
        ok: false,
        reason: 'disk full (test)',
      });
      await drain();
      expect(r.handlers.working()).toBe(false);
    });

    // --- one at a time ---

    type Handlers = TelemetryRig['handlers'];

    interface Action {
      readonly label: string;
      /** The rig whose action waits for `step`. */
      readonly waits: (step: Promise<void>) => RigOptions;
      readonly begin: (handlers: Handlers) => Promise<OpenWorldResult>;
    }

    const ACTIONS: readonly Action[] = [
      {
        label: 'a creation',
        waits: (step) => ({ create: () => step.then(() => MOSS.id) }),
        begin: (handlers) => handlers.create(true, 'Dew Point'),
      },
      {
        label: 'an opening',
        waits: (step) => ({ open: () => step }),
        begin: (handlers) => handlers.open(true, MOSS.id),
      },
      {
        label: 'a removal',
        waits: (step) => ({ remove: () => step }),
        begin: (handlers) => handlers.remove(true, MOSS.id),
      },
    ];

    it.each(ACTIONS)('[lpw-16.3] a set is refused during $label, then accepted', async ({
      waits,
      begin,
    }) => {
      const step = held<void>();
      const r = telemetryRig(waits(step.promise));
      const call = begin(r.handlers);
      await drain();
      expect(await r.handlers.telemetry(true, FERN.id, true)).toEqual(SHELL_BUSY);
      expect(r.telemetry.record).not.toHaveBeenCalled();
      step.resolve(undefined);
      expect(await call).toEqual({ ok: true });
      await drain();
      expect(await r.handlers.telemetry(true, FERN.id, true)).toEqual({ ok: true, on: true });
    });

    it.each(ACTIONS)('[lpw-16.3] a read is answered during $label', async ({ waits, begin }) => {
      const step = held<void>();
      const r = telemetryRig({ ...waits(step.promise), stored: [FERN.id] });
      const call = begin(r.handlers);
      await drain();
      expect(r.handlers.working()).toBe(true);
      expect(await r.handlers.telemetry(true, FERN.id)).toEqual({ ok: true, on: true });
      step.resolve(undefined);
      await call;
    });

    it('[lpw-16.3] a set is the one action in flight until it is recorded [rb-198.4]', async () => {
      const step = held<void>();
      const r = telemetryRig({ record: () => step.promise });
      const call = r.handlers.telemetry(true, FERN.id, true);
      expect(r.handlers.working()).toBe(true);
      await drain();
      expect(await r.handlers.create(true, 'Second')).toEqual(SHELL_BUSY);
      expect(await r.handlers.open(true, FERN.id)).toEqual(SHELL_BUSY);
      expect(await r.handlers.remove(true, FERN.id)).toEqual(SHELL_BUSY);
      expect([r.deps.create, r.deps.open, r.deps.remove].map((d) => d.mock.calls)).toEqual([
        [],
        [],
        [],
      ]);
      expect(r.handlers.working()).toBe(true);
      step.resolve(undefined);
      await call;
      await drain();
      expect(r.handlers.working()).toBe(false);
      expect(await r.handlers.open(true, FERN.id)).toEqual({ ok: true });
    });

    it('[lpw-16.3] a second set is refused while the first is being recorded', async () => {
      const step = held<void>();
      const r = telemetryRig({ record: () => step.promise });
      const call = r.handlers.telemetry(true, FERN.id, true);
      expect(await r.handlers.telemetry(true, MOSS.id, true)).toEqual(SHELL_BUSY);
      step.resolve(undefined);
      await call;
      expect(r.telemetry.record.mock.calls).toEqual([[FERN.id, true]]);
    });
  });

  // --- friends ---

  describe('friends', () => {
    const CHOOSE = {
      ok: false,
      reason: 'choose who may join first: Open or Password',
    };
    const ADDRESS = '192.168.1.20';
    const REQUEST: FriendsRequest = { access: 'open', address: ADDRESS };
    const INVITE = 'the invite text (test)';
    const CLOSED: FriendsStatus = {
      access: null,
      passwordSet: false,
      addresses: [ADDRESS],
      open: null,
    };
    const OPENED: FriendsStatus = {
      access: 'open',
      passwordSet: false,
      addresses: [ADDRESS],
      open: { address: ADDRESS, invite: INVITE },
    };

    interface FriendsOptions {
      /** The world being played now. */
      readonly hosted?: WorldSummary;
      /** Whether a world is open or opening; as `hosted` says when absent. */
      readonly busy?: boolean;
      readonly status?: FriendsStatus;
      readonly refusal?: string;
      readonly start?: () => Promise<void>;
      readonly open?: () => Promise<FriendsStatus>;
      /** Whether the game's window covers the launcher, asked at each call; left out, it does not. */
      readonly covered?: () => boolean;
    }

    function friendsRig(options: FriendsOptions = {}) {
      const { hosted } = options;
      const order: string[] = [];
      const base = rig({ busy: options.busy ?? hosted !== undefined }).deps;
      const friends = {
        hosted: vi.fn(() =>
          hosted === undefined ? undefined : { id: hosted.id, name: hosted.name },
        ),
        status: vi.fn((_id: string) => options.status ?? CLOSED),
        refusal: vi.fn((_id: string, _request: FriendsRequest) => options.refusal),
        start: vi.fn(async (_id: string): Promise<void> => {
          order.push('start');
          await options.start?.();
        }),
        open: vi.fn(async (_request: FriendsRequest): Promise<FriendsStatus> => {
          order.push('open');
          return options.open === undefined ? OPENED : options.open();
        }),
        close: vi.fn(async (): Promise<void> => undefined),
        copy: vi.fn((_text: string): void => undefined),
        launcherCovered: vi.fn(() => options.covered?.() ?? false),
        showLauncher: vi.fn((): void => {
          order.push('launcher');
        }),
        showGame: vi.fn((): void => undefined),
      };
      return { handlers: worldsHandlers({ ...base, friends }), friends, base, order };
    }

    type FriendsRig = ReturnType<typeof friendsRig>;

    function expectNothingOpened({ friends }: FriendsRig): void {
      expect(friends.start).not.toHaveBeenCalled();
      expect(friends.open).not.toHaveBeenCalled();
    }

    // --- who may ask ---

    it('[lpw-14.1] refuses an untrusted caller everything and calls nothing', async () => {
      const r = friendsRig({ hosted: FERN, status: OPENED });
      const { friends } = r.handlers;
      expect(friends.hosted(false)).toBeNull();
      expect(friends.status(false, FERN.id)).toEqual(REFUSED);
      expect(await friends.open(false, FERN.id, REQUEST)).toEqual(REFUSED);
      expect(await friends.close(false)).toEqual(REFUSED);
      expect(friends.copyInvite(false)).toBe(false);
      friends.showGame(false);
      expect(r.friends.refusal).not.toHaveBeenCalled();
      expectNothingOpened(r);
      expect(r.friends.close).not.toHaveBeenCalled();
      expect(r.friends.copy).not.toHaveBeenCalled();
      expect(r.friends.showGame).not.toHaveBeenCalled();
    });

    it('[lpw-14.1] refuses everything in a shell that opens no world to friends', async () => {
      const { friends } = rig().handlers;
      expect(friends.hosted(true)).toBeNull();
      expect(friends.status(true, FERN.id)).toEqual(REFUSED);
      expect(await friends.open(true, FERN.id, REQUEST)).toEqual(REFUSED);
      expect(await friends.close(true)).toEqual(REFUSED);
      expect(friends.copyInvite(true)).toBe(false);
      expect(() => friends.showGame(true)).not.toThrow();
    });

    // --- what may be opened ---

    const NOT_WORLDS = [
      { label: 'an id that is not listed', id: ABSENT_ID },
      { label: 'a world that cannot be read', id: BROKEN.id },
      { label: 'no id', id: undefined },
      { label: 'a list holding an id', id: [FERN.id] },
    ];

    it.each(NOT_WORLDS)('[lpw-14.1] open knows no world by $label', async ({ id }) => {
      const r = friendsRig();
      expect(await r.handlers.friends.open(true, id, REQUEST)).toEqual(NO_SUCH_WORLD);
      expectNothingOpened(r);
    });

    it.each([
      { label: 'no access', request: { address: ADDRESS } },
      { label: 'the access allowlist', request: { ...REQUEST, access: 'allowlist' } },
      { label: 'a null access', request: { ...REQUEST, access: null } },
      { label: 'a list holding an access', request: { ...REQUEST, access: ['open'] } },
    ])('[lpw-14.1] asks the host to choose, opening nothing, for $label', async ({ request }) => {
      const r = friendsRig();
      expect(await r.handlers.friends.open(true, FERN.id, request)).toEqual(CHOOSE);
      expect(r.friends.refusal).not.toHaveBeenCalled();
      expectNothingOpened(r);
    });

    it.each([
      { label: 'null', request: null },
      { label: 'text', request: 'open' },
      { label: 'an extra key', request: { ...REQUEST, port: 1 } },
      { label: 'a numeric address', request: { ...REQUEST, address: 7 } },
      { label: 'no address', request: { access: 'open' } },
      {
        label: 'a numeric password',
        request: { access: 'password', address: ADDRESS, password: 7 },
      },
    ])('[lpw-14.1] refuses $label as the request and opens nothing', async ({ request }) => {
      const r = friendsRig();
      expect(await r.handlers.friends.open(true, FERN.id, request)).toMatchObject({ ok: false });
      expect(r.friends.refusal).not.toHaveBeenCalled();
      expectNothingOpened(r);
    });

    it('[lpw-14.1] starts nothing for settings that cannot open the world, and says why', async () => {
      const r = friendsRig({ refusal: 'no usable certificate (test)' });
      expect(await r.handlers.friends.open(true, FERN.id, REQUEST)).toEqual({
        ok: false,
        reason: 'no usable certificate (test)',
      });
      expect(r.friends.refusal.mock.calls).toEqual([[FERN.id, REQUEST]]);
      expectNothingOpened(r);
    });

    // --- opening ---

    it('[lpw-14.2] starts a world that is not being played, then opens it', async () => {
      const r = friendsRig();
      const request: FriendsRequest = {
        access: 'password',
        password: 'a'.repeat(8),
        address: ADDRESS,
      };
      expect(await r.handlers.friends.open(true, FERN.id, request)).toEqual({
        ok: true,
        status: OPENED,
      });
      expect(r.order).toEqual(['start', 'open']);
      expect(r.friends.start.mock.calls).toEqual([[FERN.id]]);
      expect(r.friends.open.mock.calls).toEqual([[request]]);
    });

    it('[lpw-14.2] opens the world being played without starting it again', async () => {
      const r = friendsRig({ hosted: FERN });
      expect(await r.handlers.friends.open(true, FERN.id, REQUEST)).toEqual({
        ok: true,
        status: OPENED,
      });
      expect(r.order).toEqual(['open']);
    });

    it.each([
      { label: 'another listed world', hosted: MOSS },
      { label: 'a world from elsewhere', hosted: undefined },
    ])('[lpw-14.2] opens nothing while $label is being played', async ({ hosted }) => {
      const r = friendsRig({ hosted, busy: true });
      expect(await r.handlers.friends.open(true, FERN.id, REQUEST)).toEqual(WORLD_OPEN);
      expectNothingOpened(r);
    });

    it('[lpw-14.2] says why the world did not start, and does not open it', async () => {
      const r = friendsRig({ start: () => Promise.reject(new Error('no host (test)')) });
      expect(await r.handlers.friends.open(true, FERN.id, REQUEST)).toEqual({
        ok: false,
        reason: 'no host (test)',
      });
      expect(r.friends.open).not.toHaveBeenCalled();
    });

    it('[lpw-14.2] says why the world did not open to friends', async () => {
      const r = friendsRig({ open: () => Promise.reject(new Error('port taken (test)')) });
      expect(await r.handlers.friends.open(true, FERN.id, REQUEST)).toEqual({
        ok: false,
        reason: 'port taken (test)',
      });
      expect(r.handlers.working()).toBe(false);
    });

    // --- one at a time ---

    it('[lpw-14.2] is the one action in flight, and idle waits for it [rb-198.4]', async () => {
      const step = held<void>();
      const r = friendsRig({ start: () => step.promise });
      const call = r.handlers.friends.open(true, FERN.id, REQUEST);
      await drain();
      expect(r.handlers.working()).toBe(true);
      expect(await r.handlers.create(true, 'Second')).toEqual(SHELL_BUSY);
      expect(await r.handlers.open(true, MOSS.id)).toEqual(SHELL_BUSY);
      expect(await r.handlers.remove(true, MOSS.id)).toEqual(SHELL_BUSY);
      expect(await r.handlers.friends.open(true, FERN.id, REQUEST)).toEqual(SHELL_BUSY);
      let idle = false;
      const waitingForIdle = r.handlers.idle().then(() => {
        idle = true;
      });
      await drain();
      expect(idle).toBe(false);
      step.resolve(undefined);
      expect(await call).toEqual({ ok: true, status: OPENED });
      await waitingForIdle;
      expect(r.handlers.working()).toBe(false);
      expect(r.friends.start).toHaveBeenCalledTimes(1);
      expect(r.base.remove).not.toHaveBeenCalled();
    });

    it('[lpw-14.2] is refused while a world is being removed', async () => {
      const r = friendsRig();
      const removing = held<void>();
      r.base.remove.mockImplementation(() => removing.promise);
      const call = r.handlers.remove(true, MOSS.id);
      await drain();
      expect(await r.handlers.friends.open(true, FERN.id, REQUEST)).toEqual(SHELL_BUSY);
      expectNothingOpened(r);
      removing.resolve(undefined);
      expect(await call).toEqual({ ok: true });
    });

    it('[lpw-16.3] telemetry is not set while a world is being opened to friends', async () => {
      const step = held<void>();
      const { base, friends } = friendsRig({ start: () => step.promise });
      const telemetry = {
        read: vi.fn((_id: string): boolean => true),
        record: vi.fn(async (_id: string, _on: boolean): Promise<void> => undefined),
      };
      const handlers = worldsHandlers({ ...base, friends, telemetry });
      const call = handlers.friends.open(true, FERN.id, REQUEST);
      await drain();
      expect(await handlers.telemetry(true, FERN.id, true)).toEqual(SHELL_BUSY);
      expect(telemetry.record).not.toHaveBeenCalled();
      step.resolve(undefined);
      expect(await call).toEqual({ ok: true, status: OPENED });
    });

    // --- which window is in front ---

    const PORT_TAKEN = 'port taken (test)';

    it.each([
      { label: 'an opened world', fails: false, tag: '[rb-197.1]' },
      { label: 'a world that did not open', fails: true, tag: '[rb-197.2]' },
    ])('brings a covered launcher forward once for $label, before the answer $tag', async ({
      fails,
    }) => {
      const step = held<FriendsStatus>();
      let started = false;
      // The game's window exists, and so covers the launcher, only once the world has started.
      const r = friendsRig({
        start: async () => {
          started = true;
        },
        open: () => step.promise,
        covered: () => started,
      });
      const call = r.handlers.friends.open(true, FERN.id, REQUEST).then((answer) => {
        r.order.push('answer');
        return answer;
      });
      await drain();
      expect(r.order, 'while it opens').toEqual(['start', 'open']);
      if (fails) step.reject(new Error(PORT_TAKEN));
      else step.resolve(OPENED);
      expect(await call).toEqual(
        fails ? { ok: false, reason: PORT_TAKEN } : { ok: true, status: OPENED },
      );
      expect(r.order).toEqual(['start', 'open', 'launcher', 'answer']);
    });

    it.each([
      { label: 'opened', open: async () => OPENED },
      { label: 'did not open', open: () => Promise.reject(new Error(PORT_TAKEN)) },
    ])('leaves the windows alone when a world $label beside an uncovered launcher [rb-197.5]', async ({
      open,
    }) => {
      let covered = false;
      const r = friendsRig({ hosted: FERN, open, covered: () => covered });
      await r.handlers.friends.open(true, FERN.id, REQUEST);
      expect(r.friends.showLauncher).not.toHaveBeenCalled();
      covered = true;
      await r.handlers.friends.open(true, FERN.id, REQUEST);
      expect(r.friends.showLauncher, 'control: covered').toHaveBeenCalledTimes(1);
    });

    const NOT_TRIED: {
      label: string;
      options?: FriendsOptions;
      trusted?: boolean;
      id?: string;
      request?: unknown;
    }[] = [
      { label: 'an untrusted caller', trusted: false },
      { label: 'an unlisted world', id: ABSENT_ID },
      { label: 'a request with no choice', request: { address: ADDRESS } },
      { label: 'settings that cannot open it', options: { refusal: 'no certificate (test)' } },
      { label: 'another world being played', options: { hosted: MOSS } },
      {
        label: 'a world that did not start',
        options: { start: () => Promise.reject(new Error('no host (test)')) },
      },
    ];
    it.each(NOT_TRIED)('brings no launcher forward for $label [rb-197.1]', async ({
      options = {},
      trusted = true,
      id = FERN.id,
      request = REQUEST,
    }) => {
      const covered = (): boolean => true;
      const r = friendsRig({ ...options, covered });
      expect(await r.handlers.friends.open(trusted, id, request)).toMatchObject({ ok: false });
      expect(r.friends.showLauncher).not.toHaveBeenCalled();
      const control = friendsRig({ covered });
      await control.handlers.friends.open(true, FERN.id, REQUEST);
      expect(control.friends.showLauncher, 'control: opened').toHaveBeenCalledTimes(1);
    });

    it('shows the game once while an opening is in flight, and closes nothing [rb-197.3]', async () => {
      const step = held<FriendsStatus>();
      const r = friendsRig({ hosted: FERN, open: () => step.promise });
      const call = r.handlers.friends.open(true, FERN.id, REQUEST);
      await drain();
      r.handlers.friends.showGame(true);
      expect(r.friends.showGame).toHaveBeenCalledTimes(1);
      expect(r.friends.close).not.toHaveBeenCalled();
      step.resolve(OPENED);
      expect(await call).toEqual({ ok: true, status: OPENED });
    });

    // --- closing ---

    it('[lpw-14.4] close closes the world to friends and answers with its status', async () => {
      const r = friendsRig({ hosted: FERN });
      expect(await r.handlers.friends.close(true)).toEqual({ ok: true, status: CLOSED });
      expect(r.friends.close).toHaveBeenCalledTimes(1);
      expect(r.friends.status.mock.calls).toEqual([[FERN.id]]);
    });

    it('[lpw-14.4] close goes through while the world is still being opened to friends', async () => {
      const step = held<FriendsStatus>();
      const r = friendsRig({ hosted: FERN, open: () => step.promise });
      const call = r.handlers.friends.open(true, FERN.id, REQUEST);
      await drain();
      expect(await r.handlers.friends.close(true)).toEqual({ ok: true, status: CLOSED });
      expect(r.friends.close).toHaveBeenCalledTimes(1);
      step.reject(new Error('closed while opening (test)'));
      expect(await call).toEqual({ ok: false, reason: 'closed while opening (test)' });
    });

    // --- the invite and the status ---

    it('[lpw-14.5] copyInvite copies exactly the invite of the world being played', () => {
      const r = friendsRig({ hosted: FERN, status: OPENED });
      expect(r.handlers.friends.copyInvite(true)).toBe(true);
      expect(r.friends.copy.mock.calls).toEqual([[INVITE]]);
      expect(r.friends.status.mock.calls).toEqual([[FERN.id]]);
    });

    it.each([
      { label: 'no world is hosted', hosted: undefined, status: OPENED },
      { label: 'the world is not open to friends', hosted: FERN, status: CLOSED },
    ])('[lpw-14.5] copyInvite copies nothing when $label', ({ hosted, status }) => {
      const r = friendsRig({ hosted, status });
      expect(r.handlers.friends.copyInvite(true)).toBe(false);
      expect(r.friends.copy).not.toHaveBeenCalled();
    });

    it('[lpw-14.5] status answers for the world asked about', () => {
      const r = friendsRig();
      expect(r.handlers.friends.status(true, MOSS.id)).toEqual({ ok: true, status: CLOSED });
      expect(r.friends.status.mock.calls).toEqual([[MOSS.id]]);
    });

    it.each(NOT_WORLDS)('[lpw-14.5] status knows no world by $label', ({ id }) => {
      const r = friendsRig();
      expect(r.handlers.friends.status(true, id)).toEqual(NO_SUCH_WORLD);
      expect(r.friends.status).not.toHaveBeenCalled();
    });

    it.each([
      { label: 'the world being played', hosted: FERN, answer: { id: FERN.id, name: FERN.name } },
      { label: 'null when there is none', hosted: undefined, answer: null },
    ])('[lpw-14.5] hosted answers $label', ({ hosted, answer }) => {
      expect(friendsRig({ hosted }).handlers.friends.hosted(true)).toEqual(answer);
    });
  });
});

// --- launcherMessages -------------------------------------------------------------------------

describe('launcherMessages', () => {
  /** Two messages held, the older one already given to the page. */
  function twoHeld() {
    const messages = launcherMessages();
    messages.hold('the world closed', 'its process ended (test)');
    messages.hold('the world did not open', 'no usable port (test)');
    const first = messages.next(true);
    if (first === null) throw new Error('expected a message');
    expect(first.text).toBe('its process ended (test)');
    return { messages, first };
  }

  it('gives the messages in the order they were held, and null once all are closed [rb-198.5]', () => {
    const messages = launcherMessages();
    expect(messages.next(true)).toBeNull();
    const reasons = ['one (test)', 'two (test)', 'three (test)'];
    for (const why of reasons) messages.hold('the world closed', why);
    const given: string[] = [];
    let message = messages.next(true);
    while (message !== null && given.length < reasons.length) {
      given.push(message.text);
      message = messages.next(true, message.id);
    }
    expect(given).toEqual(reasons);
    expect(message).toBeNull();
  });

  it('gives the same message again until it is closed by its id [rb-198.5]', () => {
    const { messages, first } = twoHeld();
    expect(messages.next(true)).toStrictEqual(first);
    messages.hold('the world closed', 'a later one (test)');
    expect(messages.next(true)).toStrictEqual(first);
    expect(messages.next(true, first.id)?.text).toBe('no usable port (test)');
  });

  it('capitalises the first letter of the title and gives the reason as it was [rb-198.5]', () => {
    const messages = launcherMessages();
    const why = ` <b>the host</b> said: no${String.fromCharCode(10)}twice `;
    messages.hold('the world "Fern hollow" closed', why);
    expect(messages.next(true)).toStrictEqual({
      id: expect.any(Number),
      title: 'The world "Fern hollow" closed',
      text: why,
    });
  });

  it('answers an untrusted caller null and drops nothing for it [rb-198.5]', () => {
    const { messages, first } = twoHeld();
    expect(messages.next(false)).toBeNull();
    expect(messages.next(false, first.id)).toBeNull();
    expect(messages.next(true)).toStrictEqual(first);
  });

  it.each<{ label: string; closed: (id: number) => unknown }>([
    { label: 'another number', closed: (id) => id + 1 },
    { label: 'the id as text', closed: String },
    { label: 'NaN', closed: () => Number.NaN },
    { label: 'an object holding the id', closed: (id) => ({ id }) },
    { label: 'an object that turns into the id', closed: (id) => ({ valueOf: () => id }) },
    { label: 'a list of the id', closed: (id) => [id] },
    { label: 'null', closed: () => null },
    { label: 'undefined', closed: () => undefined },
  ])('drops nothing when closed is $label [rb-198.5]', ({ closed }) => {
    const { messages, first } = twoHeld();
    expect(messages.next(true, closed(first.id))).toStrictEqual(first);
    expect(messages.next(true)).toStrictEqual(first);
    expect(messages.next(true, first.id)?.text, 'control: its id').toBe('no usable port (test)');
  });

  it('a close that is repeated does not drop the next message [rb-198.5]', () => {
    const { messages, first } = twoHeld();
    const second = messages.next(true, first.id);
    expect(second?.text).toBe('no usable port (test)');
    expect(messages.next(true, first.id)).toStrictEqual(second);
    expect(messages.next(true)).toStrictEqual(second);
  });

  it('a close from before does not drop a message held once none was left [rb-198.5]', () => {
    const messages = launcherMessages();
    messages.hold('the world closed', 'one (test)');
    const first = messages.next(true);
    expect(messages.next(true, first?.id)).toBeNull();
    messages.hold('the world closed', 'two (test)');
    expect(messages.next(true, first?.id)?.text).toBe('two (test)');
  });
});

// --- world tickets ----------------------------------------------------------------------------

const TICKET_DB = 'mr-Fern_1';
const TICKET_PIN = 'a1'.repeat(32);
const TICKET_CERTIFICATE = 'c3'.repeat(32);

type Marks = Partial<Pick<OpenedAddress, 'pin' | 'official' | 'certificate'>>;

function openedOn(documentJson: string, uri: string, marks: Marks = {}): OpenedAddress {
  return { documentJson, policy: "default-src 'none'", uri, ...marks };
}

/** A window on `uri`, its document as the shell writes one with no fingerprint. */
const plainWorld = (kind: string, uri: string, marks: Marks = {}): OpenedAddress =>
  openedOn(
    `{"connection":{"uri":"${uri}","db":"${TICKET_DB}","kind":"${kind}"},"host":"desktop"}`,
    uri,
    marks,
  );

/** The same, its document carrying `fingerprint`. */
const markedWorld = (
  kind: string,
  uri: string,
  fingerprint: string,
  marks: Marks = {},
): OpenedAddress =>
  openedOn(
    `{"connection":{"uri":"${uri}","db":"${TICKET_DB}","kind":"${kind}","fingerprint":"${fingerprint}"},"host":"desktop"}`,
    uri,
    marks,
  );

const LOOPBACK_URI = 'ws://127.0.0.1:20001';
const TLS_URI = 'wss://play.example.test';
const PINNED_WORLD = markedWorld('private', 'wss://203.0.113.7:24000', TICKET_PIN, {
  pin: TICKET_PIN,
});
const PINNED_NAME = `spki:${TICKET_PIN}/${TICKET_DB}`;
const OWN_WORLD = plainWorld('local', LOOPBACK_URI, { certificate: TICKET_CERTIFICATE });
const OWN_NAME = `spki:${TICKET_CERTIFICATE}/${TICKET_DB}`;
const UNPINNED_WORLD = plainWorld('private', TLS_URI);
const UNPINNED_NAME = `dns:play.example.test:443/${TICKET_DB}`;

describe('worldTicketName (rb-176)', () => {
  it.each([
    { label: 'a world opened under a pin', opened: PINNED_WORLD, name: PINNED_NAME },
    {
      label: 'a pinned world at another address, by its pin alone',
      opened: markedWorld('private', 'wss://friend.example.test:24999', TICKET_PIN, {
        pin: TICKET_PIN,
      }),
      name: PINNED_NAME,
    },
    { label: "the shell's own world", opened: OWN_WORLD, name: OWN_NAME },
    {
      label: "the shell's own world with telemetry on",
      opened: openedOn(
        `{"connection":{"uri":"${LOOPBACK_URI}","db":"${TICKET_DB}","kind":"local","telemetry":"on"},"host":"desktop"}`,
        LOOPBACK_URI,
        { certificate: TICKET_CERTIFICATE },
      ),
      name: OWN_NAME,
    },
    { label: 'an unpinned wss: host name', opened: UNPINNED_WORLD, name: UNPINNED_NAME },
    {
      label: 'an unpinned wss: address with a port',
      opened: plainWorld('private', 'wss://203.0.113.7:8443'),
      name: `ip:203.0.113.7:8443/${TICKET_DB}`,
    },
    {
      label: 'an unpinned wss: host with a certificate set, by its address',
      opened: plainWorld('private', TLS_URI, { certificate: TICKET_CERTIFICATE }),
      name: UNPINNED_NAME,
    },
    {
      label: 'an unpinned wss: address with a certificate set, by its address',
      opened: plainWorld('private', 'wss://203.0.113.7:8443', { certificate: TICKET_CERTIFICATE }),
      name: `ip:203.0.113.7:8443/${TICKET_DB}`,
    },
    {
      label: 'a wss: world whose document alone names a fingerprint, by its address',
      opened: markedWorld('private', TLS_URI, TICKET_PIN),
      name: UNPINNED_NAME,
    },
  ])('[rb-176.1] names $label', ({ opened, name }) => {
    expect(worldTicketName(opened)).toBe(name);
  });

  it.each([
    { label: 'the official server', opened: plainWorld('official', TLS_URI, { official: true }) },
    {
      label: 'an official window whose document is private',
      opened: plainWorld('private', TLS_URI, { official: true }),
    },
    {
      label: 'an official window with a pin',
      opened: { ...PINNED_WORLD, official: true } satisfies OpenedAddress,
    },
    {
      label: 'an official window with a certificate',
      opened: { ...OWN_WORLD, official: true } satisfies OpenedAddress,
    },
    {
      label: 'a pinned window whose document is local',
      opened: plainWorld('local', 'wss://127.0.0.1:24000', { pin: TICKET_PIN }),
    },
    {
      label: 'a pinned window whose document is local, with a certificate',
      opened: plainWorld('local', LOOPBACK_URI, {
        pin: TICKET_PIN,
        certificate: TICKET_CERTIFICATE,
      }),
    },
    {
      label: 'a pinned window whose document is official',
      opened: markedWorld('official', TLS_URI, TICKET_PIN, { pin: TICKET_PIN }),
    },
    {
      label: 'a pinned window whose document is a test one',
      opened: markedWorld('test', TLS_URI, TICKET_PIN, { pin: TICKET_PIN }),
    },
    { label: 'a local world with no certificate', opened: plainWorld('local', LOOPBACK_URI) },
    {
      label: 'a local world whose document alone names a fingerprint',
      opened: markedWorld('local', LOOPBACK_URI, TICKET_CERTIFICATE),
    },
    { label: 'an unpinned ws: world', opened: plainWorld('private', LOOPBACK_URI) },
    {
      label: 'an unpinned ws: world with a certificate set',
      opened: plainWorld('private', LOOPBACK_URI, { certificate: TICKET_CERTIFICATE }),
    },
  ])('[rb-176.1] names nothing for $label', ({ opened }) => {
    expect(worldTicketName(opened)).toBeUndefined();
  });

  // Each document is tried in a pinned window, so only the document can be what is refused.
  it.each([
    { label: 'no JSON', documentJson: 'not a document' },
    { label: 'empty text', documentJson: '' },
    { label: 'null', documentJson: 'null' },
    { label: 'a list', documentJson: '[]' },
    { label: 'no connection', documentJson: '{"host":"desktop"}' },
    {
      label: 'no db',
      documentJson: `{"connection":{"uri":"${TLS_URI}","kind":"private"},"host":"desktop"}`,
    },
    {
      label: 'a db with a slash',
      documentJson: `{"connection":{"uri":"${TLS_URI}","db":"a/b","kind":"private"},"host":"desktop"}`,
    },
    {
      label: 'the development database',
      documentJson: `{"connection":{"uri":"${TLS_URI}","db":"monster-realm","kind":"private"},"host":"desktop"}`,
    },
    {
      label: 'an unknown kind',
      documentJson: `{"connection":{"uri":"${TLS_URI}","db":"${TICKET_DB}","kind":"friend"},"host":"desktop"}`,
    },
    {
      label: 'an unknown key',
      documentJson: `{"connection":{"uri":"${TLS_URI}","db":"${TICKET_DB}","kind":"private","world":"x"},"host":"desktop"}`,
    },
    {
      label: 'a ws: address of another machine',
      documentJson: `{"connection":{"uri":"ws://play.example.test","db":"${TICKET_DB}","kind":"private"},"host":"desktop"}`,
    },
  ])('[rb-176.1] names nothing for a document that is $label', ({ documentJson }) => {
    expect(worldTicketName(openedOn(documentJson, TLS_URI, { pin: TICKET_PIN }))).toBeUndefined();
  });
});

describe('worldTicketHandler (rb-176)', () => {
  const ID_TOKEN = 'aaa.bbb.ccc';
  const TOKEN: AccountTokenResult = { kind: 'token', token: ID_TOKEN };
  /** A ticket of the service's shape that ends in the digit `n`. */
  const ticketNamed = (n: number): string => `${'t'.repeat(42)}${n}`;
  const ticketAnswer = (n: number) => ({ kind: 'ticket', ticket: ticketNamed(n) });
  const NONE = { kind: 'none' };
  const UNAVAILABLE = { kind: 'unavailable' };
  const START = 10_000;
  const DEFAULT_HOLD_MS = 2_000;

  /** A window on the pinned world, a session with a token, and a service giving tickets 1, 2, … */
  function ticketRig(world: OpenedAddress | undefined = PINNED_WORLD) {
    const window: { world: OpenedAddress | undefined } = { world };
    const clock = { ms: START };
    let given = 0;
    const deps = {
      ready: vi.fn(async (_world: OpenedAddress): Promise<void> => undefined),
      token: vi.fn(async (): Promise<AccountTokenResult> => TOKEN),
      release: vi.fn((): void => undefined),
      forget: vi.fn((_token: string): void => undefined),
      ticket: vi.fn(async (_idToken: string, _name: string): Promise<WorldTicketOutcome> => {
        given += 1;
        return { kind: 'ticket', ticket: ticketNamed(given) };
      }),
    };
    const handler = worldTicketHandler({
      world: () => window.world,
      now: () => clock.ms,
      ...deps,
    });
    return { handler, window, clock, ...deps };
  }

  type TicketRig = ReturnType<typeof ticketRig>;

  /** How often `ready`, `token` and `ticket` were called. */
  const asked = (r: TicketRig): number[] =>
    [r.ready, r.token, r.ticket].map((dep) => dep.mock.calls.length);

  async function flush(): Promise<void> {
    for (let i = 0; i < 30; i += 1) await Promise.resolve();
  }

  const STEPS = ['ready', 'token', 'ticket'] as const;
  type Step = (typeof STEPS)[number];

  /** A first call that has reached `step` and waits there until `go()`; later calls do not wait. */
  async function waitingIn(step: Step) {
    const r = ticketRig();
    const gate = deferred<void>();
    if (step === 'ready') {
      r.ready.mockImplementationOnce(() => gate.promise);
    } else if (step === 'token') {
      r.token.mockImplementationOnce(async () => {
        await gate.promise;
        return TOKEN;
      });
    } else {
      r.ticket.mockImplementationOnce(async () => {
        await gate.promise;
        return { kind: 'ticket', ticket: ticketNamed(9) };
      });
    }
    const call = r.handler(true);
    await flush();
    expect(r[step], `waiting in ${step}`).toHaveBeenCalledTimes(1);
    return { r, call, go: () => gate.resolve(undefined) };
  }

  // --- which world is asked for ---

  it.each([
    { label: 'a pinned world', world: PINNED_WORLD, name: PINNED_NAME },
    { label: "the shell's own world", world: OWN_WORLD, name: OWN_NAME },
    { label: 'an unpinned wss: world', world: UNPINNED_WORLD, name: UNPINNED_NAME },
  ])("[rb-176.1] asks with the session's token under the name of $label", async ({
    world,
    name,
  }) => {
    const r = ticketRig(world);
    expect(await r.handler(true)).toStrictEqual(ticketAnswer(1));
    expect(r.ticket.mock.calls).toEqual([[ID_TOKEN, name]]);
    expect(r.token).toHaveBeenCalledTimes(1);
    expect(r.forget).not.toHaveBeenCalled();
  });

  it('[rb-176.1] waits until the world can be asked for before it asks for a token', async () => {
    const { r, call, go } = await waitingIn('ready');
    expect(r.ready.mock.calls[0]?.[0]).toBe(PINNED_WORLD);
    expect(asked(r)).toEqual([1, 0, 0]);
    go();
    expect(await call).toStrictEqual(ticketAnswer(1));
  });

  it.each([
    { label: 'a local world with no certificate', world: plainWorld('local', LOOPBACK_URI) },
    { label: 'an unpinned ws: world', world: plainWorld('private', LOOPBACK_URI) },
    { label: 'a document that is no JSON', world: openedOn('x', TLS_URI, { pin: TICKET_PIN }) },
  ])('[rb-176.1] answers none and asks nobody for $label', async ({ world }) => {
    const r = ticketRig(world);
    expect(await r.handler(true)).toStrictEqual(NONE);
    expect(asked(r)).toEqual([0, 0, 0]);
    expect(r.forget).not.toHaveBeenCalled();
  });

  it('[rb-176.1] answers none and asks nobody when no window is open', async () => {
    const r = ticketRig();
    r.window.world = undefined;
    expect(await r.handler(true)).toStrictEqual(NONE);
    expect(asked(r)).toEqual([0, 0, 0]);
  });

  it('[rb-176.1] asks for a new ticket at each call once the last was answered', async () => {
    const r = ticketRig();
    expect(await r.handler(true)).toStrictEqual(ticketAnswer(1));
    expect(await r.handler(true)).toStrictEqual(ticketAnswer(2));
    expect(asked(r)).toEqual([2, 2, 2]);
  });

  // --- who is answered ---

  it('[rb-176.2] answers an untrusted caller none and asks nobody', async () => {
    const r = ticketRig();
    expect(await r.handler(false)).toStrictEqual(NONE);
    expect(asked(r)).toEqual([0, 0, 0]);
    expect(r.forget).not.toHaveBeenCalled();
  });

  it('[rb-176.2] answers an untrusted caller none while a ticket is being asked for', async () => {
    const { r, call, go } = await waitingIn('ticket');
    expect(await r.handler(false)).toStrictEqual(NONE);
    go();
    expect(await call).toStrictEqual(ticketAnswer(9));
  });

  it.each([
    { label: 'the official server', world: plainWorld('official', TLS_URI, { official: true }) },
    {
      label: 'the official server under a pin',
      world: { ...PINNED_WORLD, official: true } satisfies OpenedAddress,
    },
  ])('[rb-176.2] answers the window on $label none and asks nobody', async ({ world }) => {
    const r = ticketRig(world);
    expect(await r.handler(true)).toStrictEqual(NONE);
    expect(asked(r)).toEqual([0, 0, 0]);
  });

  const CHANGES = [
    { change: 'the window closed', next: undefined },
    { change: 'another world was opened', next: UNPINNED_WORLD },
    { change: 'the same address was opened anew', next: { ...PINNED_WORLD } },
  ];

  it.each(
    STEPS.flatMap((step, i) =>
      CHANGES.map((change) => ({
        ...change,
        step,
        reached: STEPS.map((_, j) => (j <= i ? 1 : 0)),
      })),
    ),
  )('[rb-176.2] answers none and goes no further when $change during $step', async ({
    step,
    next,
    reached,
  }) => {
    const { r, call, go } = await waitingIn(step);
    r.window.world = next;
    go();
    expect(await call).toStrictEqual(NONE);
    expect(asked(r)).toEqual(reached);
  });

  it('[rb-176.2] lets nothing but the ticket across the bridge', async () => {
    const r = ticketRig();
    const extra = { ...ticketAnswer(1), kind: 'ticket' as const, idToken: ID_TOKEN, status: 200 };
    r.ticket.mockResolvedValue(extra);
    const answer = await r.handler(true);
    expect(answer).toStrictEqual(ticketAnswer(1));
    expect(answer).not.toBe(extra);
  });

  it.each([
    'steam-not-running',
    'refused',
    'unavailable',
  ] as const)('[rb-176.2] passes on nothing beside the kind %s of the sign-in', async (kind) => {
    const r = ticketRig();
    const extra = { kind, token: ID_TOKEN, ticket: ticketNamed(1) };
    r.token.mockResolvedValue(extra);
    const answer = await r.handler(true);
    expect(answer).toStrictEqual({ kind });
    expect(answer).not.toBe(extra);
  });

  it.each([
    'token-refused',
    'unavailable',
  ] as const)('[rb-176.2] passes on nothing beside the kind when the service says %s', async (kind) => {
    const r = ticketRig();
    const extra = { kind, retryAfterMs: 1_000, idToken: ID_TOKEN, ticket: ticketNamed(1) };
    r.ticket.mockResolvedValue(extra);
    expect(await r.handler(true)).toStrictEqual(UNAVAILABLE);
  });

  it('[rb-176.2] takes nothing else the page sent into the request', async () => {
    const r = ticketRig();
    const sent = [true, UNPINNED_NAME, { world: UNPINNED_WORLD, token: 'ddd.eee.fff' }];
    const answer: WorldTicketResult = await Reflect.apply(r.handler, undefined, sent);
    expect(answer).toStrictEqual(ticketAnswer(1));
    expect(r.ready.mock.calls).toEqual([[PINNED_WORLD]]);
    expect(r.token.mock.calls).toEqual([[]]);
    expect(r.ticket.mock.calls).toEqual([[ID_TOKEN, PINNED_NAME]]);
  });

  // --- a sign-in that gives no token ---

  it.each([
    'steam-not-running',
    'refused',
    'unavailable',
  ] as const)('[rb-176.3] answers %s with no request for a ticket', async (kind) => {
    const r = ticketRig();
    r.token.mockResolvedValue({ kind });
    expect(await r.handler(true)).toStrictEqual({ kind });
    expect(r.ticket).not.toHaveBeenCalled();
    expect(r.forget).not.toHaveBeenCalled();
  });

  it.each([
    { label: 'none', result: { kind: 'none' } as const },
    { label: 'an unknown kind', result: { kind: 'later' } as unknown as AccountTokenResult },
  ])('[rb-176.3] answers unavailable when the session says $label', async ({ result }) => {
    const r = ticketRig();
    r.token.mockResolvedValue(result);
    expect(await r.handler(true)).toStrictEqual(UNAVAILABLE);
    expect(r.ticket).not.toHaveBeenCalled();
  });

  it.each([
    'steam-not-running',
    'refused',
    'unavailable',
    'none',
  ] as const)('[rb-176.3] holds nothing after the sign-in kind %s: the next call asks again', async (kind) => {
    const r = ticketRig();
    r.token.mockResolvedValueOnce({ kind });
    await r.handler(true);
    expect(await r.handler(true)).toStrictEqual(ticketAnswer(1));
    expect(r.token).toHaveBeenCalledTimes(2);
  });

  // --- one request at a time ---

  it('[rb-176.3] makes one request for many calls in one turn and answers them alike', async () => {
    const r = ticketRig();
    const calls = Array.from({ length: 5 }, () => r.handler(true));
    expect(await Promise.all(calls)).toStrictEqual(calls.map(() => ticketAnswer(1)));
    expect(asked(r)).toEqual([1, 1, 1]);
  });

  it.each(STEPS)('[rb-176.3] a call made during %s shares the answer in flight', async (step) => {
    const { r, call, go } = await waitingIn(step);
    const second = r.handler(true);
    await flush();
    const third = r.handler(true);
    go();
    const answers = await Promise.all([call, second, third]);
    expect(answers).toStrictEqual([answers[0], answers[0], answers[0]]);
    expect(answers[0]).toMatchObject({ kind: 'ticket' });
    expect(asked(r)).toEqual([1, 1, 1]);
  });

  it('[rb-176.3] calls made together share a failure', async () => {
    const r = ticketRig();
    r.token.mockResolvedValueOnce({ kind: 'refused' });
    const answers = await Promise.all([r.handler(true), r.handler(true)]);
    expect(answers).toStrictEqual([{ kind: 'refused' }, { kind: 'refused' }]);
    expect(asked(r)).toEqual([1, 1, 0]);
  });

  it.each(
    STEPS,
  )('[rb-176.3] a call for another world does not wait for one in %s', async (step) => {
    const { r, call, go } = await waitingIn(step);
    r.window.world = UNPINNED_WORLD;
    expect(await r.handler(true)).toStrictEqual(ticketAnswer(1));
    expect(r.ticket.mock.calls.at(-1)).toEqual([ID_TOKEN, UNPINNED_NAME]);
    const before = asked(r);
    go();
    expect(await call).toStrictEqual(NONE);
    expect(asked(r), 'the older call went no further').toEqual(before);
  });

  it('[rb-176.3] the end of an older call does not free the slot of the newer world', async () => {
    const { r, call, go } = await waitingIn('token');
    const answer = deferred<WorldTicketOutcome>();
    r.ticket.mockImplementationOnce(() => answer.promise);
    r.window.world = UNPINNED_WORLD;
    const newer = r.handler(true);
    await flush();
    go();
    expect(await call).toStrictEqual(NONE);
    await flush();
    const joined = r.handler(true);
    await flush();
    answer.resolve({ kind: 'ticket', ticket: ticketNamed(7) });
    expect(await Promise.all([newer, joined])).toStrictEqual([ticketAnswer(7), ticketAnswer(7)]);
    expect(r.ticket.mock.calls).toEqual([[ID_TOKEN, UNPINNED_NAME]]);
  });

  // --- a request that gives no ticket ---

  it('[rb-176.3] forgets the refused token once and does not ask again by itself', async () => {
    const r = ticketRig();
    r.ticket.mockResolvedValue({ kind: 'token-refused' });
    expect(await r.handler(true)).toStrictEqual(UNAVAILABLE);
    await flush();
    expect(r.forget.mock.calls).toEqual([[ID_TOKEN]]);
    expect(asked(r)).toEqual([1, 1, 1]);
  });

  it('[rb-176.3] forgets no token when the service is unavailable', async () => {
    const r = ticketRig();
    r.ticket.mockResolvedValue({ kind: 'unavailable' });
    expect(await r.handler(true)).toStrictEqual(UNAVAILABLE);
    expect(r.forget).not.toHaveBeenCalled();
  });

  const FAILURES: readonly { label: string; outcome: WorldTicketOutcome; ms: number }[] = [
    { label: 'an unavailable service', outcome: { kind: 'unavailable' }, ms: DEFAULT_HOLD_MS },
    { label: 'a refused token', outcome: { kind: 'token-refused' }, ms: DEFAULT_HOLD_MS },
    {
      label: 'a service that named a wait of 7 s',
      outcome: { kind: 'unavailable', retryAfterMs: 7_000 },
      ms: 7_000,
    },
    {
      label: 'a service that named a wait of 1 s',
      outcome: { kind: 'unavailable', retryAfterMs: 1_000 },
      ms: 1_000,
    },
  ];

  /** A rig whose first request was answered `outcome` at `START`. */
  async function failed(outcome: WorldTicketOutcome): Promise<TicketRig> {
    const r = ticketRig();
    r.ticket.mockResolvedValueOnce(outcome);
    expect(await r.handler(true)).toStrictEqual(UNAVAILABLE);
    expect(asked(r)).toEqual([1, 1, 1]);
    return r;
  }

  it.each(FAILURES)('[rb-176.3] after $label asks nobody for $ms ms, then asks again', async ({
    outcome,
    ms,
  }) => {
    const r = await failed(outcome);
    for (const at of [START, START + ms - 1]) {
      r.clock.ms = at;
      expect(await r.handler(true)).toStrictEqual(UNAVAILABLE);
      expect(asked(r), `at ${at}`).toEqual([1, 1, 1]);
    }
    r.clock.ms = START + ms;
    expect(await r.handler(true)).toStrictEqual(ticketAnswer(1));
    expect(asked(r)).toEqual([2, 2, 2]);
  });

  it('[rb-176.3] counts the hold from when the service answered', async () => {
    const r = ticketRig();
    const answer = deferred<WorldTicketOutcome>();
    r.ticket.mockImplementationOnce(() => answer.promise);
    const call = r.handler(true);
    await flush();
    r.clock.ms = START + 5_000;
    answer.resolve({ kind: 'unavailable' });
    expect(await call).toStrictEqual(UNAVAILABLE);
    r.clock.ms = START + 5_000 + DEFAULT_HOLD_MS - 1;
    expect(await r.handler(true)).toStrictEqual(UNAVAILABLE);
    expect(r.ticket).toHaveBeenCalledTimes(1);
  });

  it.each(FAILURES)('[rb-176.3] a clock set back ends the hold after $label', async ({
    outcome,
  }) => {
    const r = await failed(outcome);
    r.clock.ms = START - 1;
    expect(await r.handler(true)).toStrictEqual(ticketAnswer(1));
  });

  it('[rb-176.3] holds a call for another world too', async () => {
    const r = await failed({ kind: 'unavailable' });
    r.window.world = UNPINNED_WORLD;
    expect(await r.handler(true)).toStrictEqual(UNAVAILABLE);
    expect(asked(r)).toEqual([1, 1, 1]);
  });

  it('[rb-176.2] answers an untrusted caller none during a hold', async () => {
    const r = await failed({ kind: 'unavailable' });
    expect(await r.handler(false)).toStrictEqual(NONE);
  });

  it.each(
    STEPS.flatMap((step) => [
      { step, how: 'rejects', broken: () => Promise.reject(new Error(`lost ${ID_TOKEN} (test)`)) },
      {
        step,
        how: 'throws',
        broken: (): never => {
          throw new Error(`lost ${ID_TOKEN} (test)`);
        },
      },
    ]),
  )('[rb-176.3] answers a plain unavailable when $step $how', async ({ step, broken }) => {
    const r = ticketRig();
    r[step].mockImplementation(broken);
    expect(await r.handler(true)).toStrictEqual(UNAVAILABLE);
  });

  it.each(STEPS)('[rb-176.3] a failure of %s does not block later calls', async (step) => {
    const r = ticketRig();
    r[step].mockImplementationOnce((): Promise<never> => Promise.reject(new Error('lost (test)')));
    await r.handler(true);
    r.clock.ms = START + 60_000;
    expect(await r.handler(true)).toStrictEqual(ticketAnswer(1));
  });

  // --- two failures, and which hold stands ---

  /** A first window's request is out while a second window's fails with `newer` at `START`;
   *  `endOlder` answers the first with a failure. */
  async function twoWindows(newer: WorldTicketOutcome) {
    const r = ticketRig();
    const older = deferred<WorldTicketOutcome>();
    r.ticket.mockImplementationOnce(() => older.promise);
    const call = r.handler(true);
    await flush();
    r.window.world = { ...PINNED_WORLD };
    r.ticket.mockResolvedValueOnce(newer);
    expect(await r.handler(true)).toStrictEqual(UNAVAILABLE);
    expect(r.ticket).toHaveBeenCalledTimes(2);
    const endOlder = async (outcome: WorldTicketOutcome): Promise<void> => {
      older.resolve(outcome);
      expect(await call).toStrictEqual(NONE);
    };
    return { r, endOlder };
  }

  /** A call at `lastMs` after `START` is held, and one a millisecond later asks a third time. */
  async function expectHeldThrough(r: TicketRig, lastMs: number): Promise<void> {
    r.clock.ms = START + lastMs;
    expect(await r.handler(true)).toStrictEqual(UNAVAILABLE);
    expect(r.ticket).toHaveBeenCalledTimes(2);
    r.clock.ms = START + lastMs + 1;
    expect(await r.handler(true)).toStrictEqual(ticketAnswer(1));
    expect(r.ticket).toHaveBeenCalledTimes(3);
  }

  it.each([
    { label: 'an unavailable service', outcome: { kind: 'unavailable' } as const },
    { label: 'a refused token', outcome: { kind: 'token-refused' } as const },
  ])("[rb-176.3] an older window's request ending in $label does not shorten a named wait", async ({
    outcome,
  }) => {
    const { r, endOlder } = await twoWindows({ kind: 'unavailable', retryAfterMs: 3_600_000 });
    await endOlder(outcome);
    r.clock.ms = START + DEFAULT_HOLD_MS + 1;
    expect(await r.handler(true)).toStrictEqual(UNAVAILABLE);
    expect(r.ticket).toHaveBeenCalledTimes(2);
    await expectHeldThrough(r, 3_600_000 - 1);
  });

  it('[rb-176.3] a later failure that names a longer wait lengthens a running hold', async () => {
    const { r, endOlder } = await twoWindows({ kind: 'unavailable' });
    await endOlder({ kind: 'unavailable', retryAfterMs: 7_000 });
    await expectHeldThrough(r, 7_000 - 1);
  });

  it('[rb-176.3] a shorter wait that ends later than the running hold replaces it', async () => {
    const { r, endOlder } = await twoWindows({ kind: 'unavailable', retryAfterMs: 3_000 });
    r.clock.ms = START + 1_500;
    await endOlder({ kind: 'unavailable' });
    await expectHeldThrough(r, 1_500 + DEFAULT_HOLD_MS - 1);
  });

  it.each([
    { label: 'ended', at: START + 7_000 },
    { label: 'began after the time the clock was set back to', at: START - 5_000 },
  ])('[rb-176.3] a failure sets its own hold when the last one $label', async ({ at }) => {
    const r = await failed({ kind: 'unavailable', retryAfterMs: 7_000 });
    r.clock.ms = at;
    r.ticket.mockResolvedValueOnce({ kind: 'unavailable' });
    expect(await r.handler(true)).toStrictEqual(UNAVAILABLE);
    expect(r.ticket).toHaveBeenCalledTimes(2);
    await expectHeldThrough(r, at - START + DEFAULT_HOLD_MS - 1);
  });

  // --- the sign-in is released once a world has had its token ---

  it('[rb-176.3] releases the sign-in once, when its token has come and not before', async () => {
    const { r, call, go } = await waitingIn('token');
    expect(r.release).not.toHaveBeenCalled();
    go();
    expect(await call).toStrictEqual(ticketAnswer(1));
    expect(r.release).toHaveBeenCalledTimes(1);
  });

  it('[rb-176.3] releases the sign-in before it asks for the ticket', async () => {
    const r = ticketRig();
    const order: string[] = [];
    r.release.mockImplementation(() => {
      order.push('release');
    });
    r.ticket.mockImplementationOnce(async () => {
      order.push('ticket');
      return { kind: 'ticket', ticket: ticketNamed(1) };
    });
    expect(await r.handler(true)).toStrictEqual(ticketAnswer(1));
    expect(order).toEqual(['release', 'ticket']);
  });

  it.each(CHANGES)('[rb-176.3] releases the sign-in once when $change during token', async ({
    next,
  }) => {
    const { r, call, go } = await waitingIn('token');
    r.window.world = next;
    go();
    expect(await call).toStrictEqual(NONE);
    expect(r.release).toHaveBeenCalledTimes(1);
  });

  it('[rb-176.3] leaves the sign-in to an official window opened during token', async () => {
    const { r, call, go } = await waitingIn('token');
    r.window.world = plainWorld('official', TLS_URI, { official: true });
    go();
    expect(await call).toStrictEqual(NONE);
    expect(r.release).not.toHaveBeenCalled();
    expect(r.ticket).not.toHaveBeenCalled();
  });

  it.each([
    'steam-not-running',
    'refused',
    'unavailable',
    'none',
  ] as const)('[rb-176.3] releases the sign-in once when it answered %s', async (kind) => {
    const r = ticketRig();
    r.token.mockResolvedValue({ kind });
    await r.handler(true);
    expect(r.release).toHaveBeenCalledTimes(1);
  });

  it.each([
    { label: 'an untrusted caller', trusted: false, world: PINNED_WORLD },
    { label: 'a window with no name', trusted: true, world: plainWorld('local', LOOPBACK_URI) },
    {
      label: 'an official window',
      trusted: true,
      world: plainWorld('official', TLS_URI, { official: true }),
    },
  ])('[rb-176.3] releases no sign-in for $label', async ({ trusted, world }) => {
    const r = ticketRig(world);
    expect(await r.handler(trusted)).toStrictEqual(NONE);
    expect(r.release).not.toHaveBeenCalled();
  });

  it('[rb-176.3] releases no sign-in for a call answered from the hold', async () => {
    const r = await failed({ kind: 'unavailable' });
    r.release.mockClear();
    expect(await r.handler(true)).toStrictEqual(UNAVAILABLE);
    expect(r.release).not.toHaveBeenCalled();
  });

  it.each(CHANGES)('[rb-176.3] releases no sign-in when $change during ready', async ({ next }) => {
    const { r, call, go } = await waitingIn('ready');
    r.window.world = next;
    go();
    expect(await call).toStrictEqual(NONE);
    expect(r.release).not.toHaveBeenCalled();
  });

  it('[rb-176.3] releases the sign-in once for many calls that share one answer', async () => {
    const r = ticketRig();
    await Promise.all(Array.from({ length: 5 }, () => r.handler(true)));
    expect(r.token).toHaveBeenCalledTimes(1);
    expect(r.release).toHaveBeenCalledTimes(1);
  });

  it('[rb-176.3] releases the sign-in again after each later token', async () => {
    const r = ticketRig();
    await r.handler(true);
    await r.handler(true);
    expect(r.token).toHaveBeenCalledTimes(2);
    expect(r.release).toHaveBeenCalledTimes(2);
  });

  // --- the console ---

  describe('the console', () => {
    const METHODS = ['log', 'info', 'warn', 'error', 'debug'] as const;
    const spyOnConsole = () =>
      METHODS.map((method) => vi.spyOn(console, method).mockImplementation(() => undefined));
    let spies: ReturnType<typeof spyOnConsole> = [];

    beforeEach(() => {
      spies = spyOnConsole();
    });
    afterEach(() => {
      for (const spy of spies) spy.mockRestore();
    });

    const lost = (): Error => new Error(`lost ${ID_TOKEN} (test)`);
    const CASES: readonly { label: string; run: () => Promise<unknown>; answer: unknown }[] = [
      { label: 'a ticket', run: () => ticketRig().handler(true), answer: ticketAnswer(1) },
      ...(['steam-not-running', 'refused', 'unavailable', 'none'] as const).map((kind) => ({
        label: `a sign-in that answered ${kind}`,
        run: () => {
          const r = ticketRig();
          r.token.mockResolvedValue({ kind });
          return r.handler(true);
        },
        answer: kind === 'none' ? UNAVAILABLE : { kind },
      })),
      ...(['token-refused', 'unavailable'] as const).map((kind) => ({
        label: `a service that answered ${kind}`,
        run: () => {
          const r = ticketRig();
          r.ticket.mockResolvedValue({ kind });
          return r.handler(true);
        },
        answer: UNAVAILABLE,
      })),
      ...STEPS.map((step) => ({
        label: `a ${step} that rejects naming the token`,
        run: () => {
          const r = ticketRig();
          r[step].mockImplementation((): Promise<never> => Promise.reject(lost()));
          return r.handler(true);
        },
        answer: UNAVAILABLE,
      })),
      {
        label: 'a ticket that throws naming the token',
        run: () => {
          const r = ticketRig();
          r.ticket.mockImplementation((): never => {
            throw lost();
          });
          return r.handler(true);
        },
        answer: UNAVAILABLE,
      },
      { label: 'an untrusted caller', run: () => ticketRig().handler(false), answer: NONE },
      {
        label: 'a window with no name',
        run: () => ticketRig(plainWorld('local', LOOPBACK_URI)).handler(true),
        answer: NONE,
      },
      {
        label: 'a call answered from the hold',
        run: async () => (await failed({ kind: 'unavailable' })).handler(true),
        answer: UNAVAILABLE,
      },
      ...STEPS.flatMap((step) =>
        CHANGES.map(({ change, next }) => ({
          label: `${step} during which ${change}`,
          run: async () => {
            const { r, call, go } = await waitingIn(step);
            r.window.world = next;
            go();
            return call;
          },
          answer: NONE,
        })),
      ),
    ];

    it.each(CASES)('[rb-176.2] prints nothing for $label', async ({ run, answer }) => {
      expect(await run()).toStrictEqual(answer);
      expect(spies.flatMap((spy) => spy.mock.calls)).toEqual([]);
    });
  });
});

describe('namingReady (rb-176)', () => {
  const LIMIT_MS = 10_000;
  type Naming = { readonly world: OpenedAddress; readonly settled: Promise<unknown> };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** A `ready` over a telling the test can change. */
  function readyRig(first?: Naming) {
    const telling: { now: Naming | undefined } = { now: first };
    return { telling, ready: namingReady({ naming: () => telling.now, limitMs: LIMIT_MS }) };
  }

  /** What became of `promise`, readable at any time. */
  function watch(promise: Promise<void>): { state: string } {
    const seen = { state: 'pending' };
    promise.then(
      () => {
        seen.state = 'resolved';
      },
      () => {
        seen.state = 'rejected';
      },
    );
    return seen;
  }

  const never = (): Promise<unknown> => new Promise(() => undefined);
  /** Let `ms` pass, and every microtask run. */
  const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

  it.each([
    { label: 'no window is being told its name', naming: undefined },
    {
      label: 'another window at the same address is being told its name',
      naming: { world: { ...OWN_WORLD }, settled: never() },
    },
  ])('[rb-176.1] does not wait when $label', async ({ naming }) => {
    const seen = watch(readyRig(naming).ready(OWN_WORLD));
    await pass(0);
    expect(seen.state).toBe('resolved');
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    { how: 'succeeded', fails: false },
    { how: 'failed', fails: true },
  ])("[rb-176.1] waits until the window's own naming has $how", async ({ fails }) => {
    const told = deferred<void>();
    const settled = told.promise.then(() => {
      if (fails) throw new Error('not told (test)');
    });
    const seen = watch(readyRig({ world: OWN_WORLD, settled }).ready(OWN_WORLD));
    await pass(LIMIT_MS - 1);
    expect(seen.state).toBe('pending');
    told.resolve(undefined);
    await pass(0);
    expect(seen.state).toBe('resolved');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('[rb-176.1] waits no longer than the limit for a naming that never settles', async () => {
    const seen = watch(readyRig({ world: OWN_WORLD, settled: never() }).ready(OWN_WORLD));
    await pass(LIMIT_MS - 1);
    expect(seen.state).toBe('pending');
    await pass(1);
    expect(seen.state).toBe('resolved');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('[rb-176.1] reads the naming under way at each call', async () => {
    const { telling, ready } = readyRig();
    await ready(OWN_WORLD);
    telling.now = { world: OWN_WORLD, settled: never() };
    const seen = watch(ready(OWN_WORLD));
    await pass(0);
    expect(seen.state).toBe('pending');
  });
});
