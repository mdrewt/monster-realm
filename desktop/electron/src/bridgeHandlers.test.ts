// The main-process side of the bridges: who may call, and what each verb refuses.
import { describe, expect, it, vi } from 'vitest';
import type { OpenWorldResult, WorldSummary } from '../../launcher/src/bridge';
import { worldEntryFromValue } from '../../launcher/src/worldEntry';
import {
  openExternalHandler,
  openWorldHandler,
  saveFileHandler,
  senderIs,
  worldsHandlers,
} from './bridgeHandlers';
import * as core from './core';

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
    expect(core.external_allowed(url)).toBe(false);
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
  it('[lpw-11.5] opens a private world document and its policy for a valid address', () => {
    const rig = worldRig();
    expect(rig.handler(true, { uri: WORLD_URI, db: WORLD_DB })).toEqual({ ok: true });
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

  it('[lpw-11.5] the opened document parses to kind private and host desktop', () => {
    const rig = worldRig();
    rig.handler(true, { uri: WORLD_URI, db: WORLD_DB });
    const world = rig.open.mock.calls[0]?.[0];
    expect(JSON.parse(world?.documentJson ?? 'null')).toEqual({
      connection: { uri: WORLD_URI, db: WORLD_DB, kind: 'private' },
      host: 'desktop',
    });
  });

  it("[lpw-11.5] builds the document from the resolver's trimmed address", () => {
    const rig = worldRig();
    expect(rig.handler(true, { uri: `  ${WORLD_URI}  `, db: ` ${WORLD_DB} ` })).toEqual({
      ok: true,
    });
    expect(rig.open.mock.calls[0]?.[0]?.documentJson).toBe(
      core.private_document(WORLD_URI, WORLD_DB),
    );
  });

  it('[lpw-11.5] refuses an untrusted caller', () => {
    const rig = worldRig();
    expect(rig.handler(false, { uri: WORLD_URI, db: WORLD_DB })).toEqual({
      ok: false,
      reason: 'refused',
    });
    expect(rig.open).not.toHaveBeenCalled();
  });

  it('[lpw-11.5] refuses while a world is already open', () => {
    const rig = worldRig(true);
    expect(rig.handler(true, { uri: WORLD_URI, db: WORLD_DB })).toEqual({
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
  ])("[lpw-11.5] refuses $label with the address reader's reason", ({ value }) => {
    const rig = worldRig();
    expect(rig.handler(true, value)).toEqual({ ok: false, reason: refusalReason(value) });
    expect(rig.open).not.toHaveBeenCalled();
  });

  // The resolver accepts an IPv6 literal; the core's origin rule refuses it.
  it("[lpw-11.5] refuses an address the core's origin rule refuses, with its reason", () => {
    const uri = 'ws://[::1]:3000/';
    expect(worldEntryFromValue({ uri, db: WORLD_DB }).ok).toBe(true);
    const rig = worldRig();
    expect(rig.handler(true, { uri, db: WORLD_DB })).toEqual({
      ok: false,
      reason: thrownMessage(() => core.world_origin(uri)),
    });
    expect(rig.open).not.toHaveBeenCalled();
  });

  const PINNED_URI = 'wss://h.example:24000';
  const PIN = 'a1'.repeat(32);

  it('[lpw-18.3] opens an address with a fingerprint once, with its pin, uri and policy', () => {
    const rig = worldRig();
    const entry = { uri: PINNED_URI, db: WORLD_DB, fingerprint: PIN };
    expect(rig.handler(true, entry)).toEqual({ ok: true });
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

  it('[lpw-18.3] the document of a pinned world carries the fingerprint', () => {
    const rig = worldRig();
    rig.handler(true, { uri: PINNED_URI, db: WORLD_DB, fingerprint: PIN });
    expect(JSON.parse(rig.open.mock.calls[0]?.[0]?.documentJson ?? 'null')).toEqual({
      connection: { uri: PINNED_URI, db: WORLD_DB, kind: 'private', fingerprint: PIN },
      host: 'desktop',
    });
  });

  it('[lpw-18.3] an address with no fingerprint opens with no pin, in the call or the document', () => {
    const rig = worldRig();
    expect(rig.handler(true, { uri: PINNED_URI, db: WORLD_DB })).toEqual({ ok: true });
    expect(rig.open).toHaveBeenCalledTimes(1);
    const world = rig.open.mock.calls[0]?.[0];
    expect(world?.uri).toBe(PINNED_URI);
    expect(world).not.toHaveProperty('pin');
    expect(JSON.parse(world?.documentJson ?? 'null')).toEqual({
      connection: { uri: PINNED_URI, db: WORLD_DB, kind: 'private' },
      host: 'desktop',
    });
  });

  it('[lpw-18.5] an address opened with a pin before opens with none when it has no fingerprint', () => {
    const rig = worldRig();
    const address = { uri: PINNED_URI, db: WORLD_DB };
    expect(rig.handler(true, { ...address, fingerprint: PIN })).toEqual({ ok: true });
    expect(rig.handler(true, address)).toEqual({ ok: true });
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
  ])('[lpw-18.3] opens nothing for $label and says why', ({ uri, fingerprint }) => {
    const rig = worldRig();
    const value = { uri, db: WORLD_DB, fingerprint };
    expect(rig.handler(true, value)).toEqual({ ok: false, reason: refusalReason(value) });
    expect(rig.open).not.toHaveBeenCalled();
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
    readonly confirm?: (world: WorldSummary) => Promise<boolean>;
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
      confirmRemove: vi.fn(options.confirm ?? (async (_world: WorldSummary) => true)),
      remove: vi.fn(options.remove ?? (async (_id: string): Promise<void> => undefined)),
    };
    return { handlers: worldsHandlers(deps), deps, listed };
  }

  type Rig = ReturnType<typeof rig>;

  function expectNoDepCalled({ deps }: Rig): void {
    for (const dep of Object.values(deps)) expect(dep).not.toHaveBeenCalled();
  }

  /** How often each dep that shows or changes something was called. */
  function acted({ deps }: Rig): number[] {
    return [deps.create, deps.open, deps.confirmRemove, deps.remove].map(
      (dep) => dep.mock.calls.length,
    );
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
    expect(acted(r)).toEqual([0, 0, 0, 0]);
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
    expect(acted(r)).toEqual([0, 0, 0, 0]);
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
    expect(acted(r)).toEqual([0, 0, 0, 0]);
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

  it('[lpw-13.6] remove refuses an untrusted caller, asking and removing nothing', async () => {
    const r = rig();
    expect(await r.handlers.remove(false, FERN.id)).toEqual(REFUSED);
    expectNoDepCalled(r);
  });

  it.each(BAD_IDS)('[lpw-13.6] remove knows no world by $label and shows no dialog', async ({
    id,
  }) => {
    const r = rig();
    if (typeof id === 'string') r.listed.push({ ...FERN, id });
    expect(await r.handlers.remove(true, id)).toEqual(NO_SUCH_WORLD);
    expect(acted(r)).toEqual([0, 0, 0, 0]);
  });

  it('[lpw-13.6] remove knows no world that is not listed and shows no dialog', async () => {
    const r = rig();
    expect(await r.handlers.remove(true, ABSENT_ID)).toEqual(NO_SUCH_WORLD);
    expect(acted(r)).toEqual([0, 0, 0, 0]);
  });

  it.each([
    { label: 'a readable world', world: MOSS },
    { label: 'an unreadable world', world: BROKEN },
  ])('[lpw-13.6] remove asks about $label and, confirmed, removes it once', async ({ world }) => {
    const r = rig();
    expect(await r.handlers.remove(true, world.id)).toEqual({ ok: true });
    expect(r.deps.confirmRemove.mock.calls).toEqual([[world]]);
    expect(r.deps.remove.mock.calls).toEqual([[world.id]]);
  });

  it('[lpw-13.6] remove removes nothing before the player has answered', async () => {
    const answer = held<boolean>();
    const r = rig({ confirm: () => answer.promise });
    const call = r.handlers.remove(true, FERN.id);
    await drain();
    expect(r.deps.confirmRemove).toHaveBeenCalledTimes(1);
    expect(r.deps.remove).not.toHaveBeenCalled();
    answer.resolve(true);
    expect(await call).toEqual({ ok: true });
    expect(r.deps.remove.mock.calls).toEqual([[FERN.id]]);
  });

  it('[lpw-13.6] remove answers cancelled and removes nothing when the player declines', async () => {
    const r = rig({ confirm: async () => false });
    expect(await r.handlers.remove(true, FERN.id)).toEqual({ ok: false, reason: 'cancelled' });
    expect(r.deps.remove).not.toHaveBeenCalled();
  });

  it('[lpw-13.6] remove removes nothing when the dialog fails, and says why', async () => {
    const r = rig({ confirm: () => Promise.reject(new Error('no dialog (test)')) });
    expect(await r.handlers.remove(true, FERN.id)).toEqual({
      ok: false,
      reason: 'no dialog (test)',
    });
    expect(r.deps.remove).not.toHaveBeenCalled();
  });

  it('[lpw-13.6] remove shows why the removal failed', async () => {
    const r = rig({ remove: () => Promise.reject(new Error('port held (test)')) });
    expect(await r.handlers.remove(true, FERN.id)).toEqual({
      ok: false,
      reason: 'port held (test)',
    });
  });

  it('[lpw-13.6] remove is refused while a world is open, before any dialog', async () => {
    const r = rig({ busy: true });
    expect(await r.handlers.remove(true, FERN.id)).toEqual(WORLD_OPEN);
    expect(acted(r)).toEqual([0, 0, 0, 0]);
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
    if (where === 'a dialog') {
      const step = held<boolean>();
      const r = rig({ confirm: () => step.promise });
      const call = r.handlers.remove(true, FERN.id);
      return { r, call, finish: () => step.resolve(true), fail: step.reject };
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

  const STEPS = [
    'a creation',
    'the opening of a created world',
    'an opening',
    'a dialog',
    'a removal',
  ];

  it.each(
    STEPS,
  )('[lpw-13.6] refuses every action while %s is in flight, then accepts', async (where) => {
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

  it('[lpw-13.6] refuses a second action started in the same turn', async () => {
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
});
