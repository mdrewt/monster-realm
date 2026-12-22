// The main-process side of the bridges: who may call, and what each verb refuses.
import { describe, expect, it, vi } from 'vitest';
import { worldEntryFromValue } from '../../launcher/src/worldEntry';
import { openExternalHandler, openWorldHandler, saveFileHandler, senderIs } from './bridgeHandlers';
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
    (_world: { readonly documentJson: string; readonly policy: string }) => undefined,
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
});
