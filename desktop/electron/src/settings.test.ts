// The player's two records: what the shell keeps of them, and how the game preload carries them in
// and out of a page's storage. Expected texts are written by the client's own stores.
import { describe, expect, it, vi } from 'vitest';
import {
  CONTROLS_STORAGE_KEY,
  parseBindings,
  parsePadBindings,
  type StorageLike,
  saveBindings,
} from '../../../client/src/input/bindingStore';
import {
  DISPLAY_STORAGE_KEY,
  loadTextStep,
  saveTextStep,
  type TextStep,
} from '../../../client/src/ui/displayPrefs';
import {
  carrySettings,
  createPlayerSettings,
  SETTINGS_MAX_CHARS,
  type SettingsTexts,
} from './settings';

const MARKER = 'mr.carried';
const RECONNECT = 'of-one-world-alone';

/** The text a client store writes. */
function saved(save: (storage: StorageLike) => boolean): string {
  let text = '';
  save({
    getItem: () => null,
    setItem: (_key, value) => {
      text = value;
    },
  });
  return text;
}

/** The text the client writes for the tables it reads in `record`. */
const rewritten = (record: Record<string, unknown>): string =>
  saved((storage) => saveBindings(storage, parseBindings(record), parsePadBindings(record.pad)));

/** The client's record with A on the key `code` and, on a pad, on the button `index`. Only A is
 *  stored, and the client puts stored rows before defaulted ones, so A is the first row. */
const aFirstText = (code: string, index: number): string =>
  rewritten({
    v: 1,
    buttons: { A: [code] },
    accels: {},
    pad: { buttons: { A: [index] }, accels: {} },
  });

/** The same tables with every row stored: a text the client reads and writes back unchanged. */
const controlsText = (code: string, index: number): string =>
  rewritten(JSON.parse(aFirstText(code, index)) as Record<string, unknown>);
const displayText = (step: TextStep): string => saved((storage) => saveTextStep(storage, step));

const CONTROLS = controlsText('KeyZ', 10);
const OTHER_CONTROLS = controlsText('KeyX', 11);
const DISPLAY = displayText('large');
const OTHER_DISPLAY = displayText('xlarge');
const HELD: SettingsTexts = { controls: CONTROLS, display: DISPLAY };
const fileOf = (controls: string, display: string): string =>
  `{"controls":${controls},"display":${display}}`;

/** A shell over one file; `start` starts the app again over what the file holds. */
function shell(file?: string) {
  const disk = { text: file, full: false };
  const writes: string[] = [];
  const logs: string[] = [];
  const forget = vi.fn(() => {
    disk.text = undefined;
  });
  const start = () =>
    createPlayerSettings({
      read: () => disk.text,
      write: (text) => {
        writes.push(text);
        if (disk.full) throw new Error('ENOSPC: no space left');
        disk.text = text;
      },
      forget,
      log: (line) => logs.push(line),
    });
  return { disk, writes, logs, forget, start };
}

describe('what the shell keeps', () => {
  it('a remapped key, pad button and text size are kept as the client writes them [rb-196.2]', () => {
    const settings = shell().start();
    settings.take(true, CONTROLS, DISPLAY);
    expect(settings.kept()).toEqual(HELD);
    const record = JSON.parse(settings.kept().controls ?? '') as Record<string, unknown>;
    expect(parseBindings(record).buttons.A).toEqual(['KeyZ']);
    expect(parsePadBindings(record.pad).buttons.A).toEqual([10]);
    const storage: StorageLike = {
      getItem: () => settings.kept().display ?? null,
      setItem: () => {},
    };
    expect(loadTextStep(storage)).toBe('large');
  });

  it('the next start of the app holds what was taken [rb-196.2]', () => {
    const { disk, start } = shell();
    start().take(true, CONTROLS, DISPLAY);
    expect(disk.text).toBe(fileOf(CONTROLS, DISPLAY));
    expect(start().kept()).toEqual(HELD);
  });

  it('a kind never taken is absent from what is kept and from the file [rb-196.3]', () => {
    const { disk, start } = shell();
    const settings = start();
    settings.take(true, null, DISPLAY);
    expect(settings.kept()).toStrictEqual({ display: DISPLAY });
    expect(disk.text).toBe(`{"display":${DISPLAY}}`);
  });

  it('records taken one after the other share the file, the controls first [rb-196.2]', () => {
    const { disk, start } = shell();
    const settings = start();
    settings.take(true, null, DISPLAY);
    settings.take(true, CONTROLS, null);
    expect(disk.text).toBe(fileOf(CONTROLS, DISPLAY));
  });

  it('records taken again unchanged write nothing [rb-196.2]', () => {
    const { writes, start } = shell();
    const settings = start();
    settings.take(true, CONTROLS, DISPLAY);
    settings.take(true, CONTROLS, null);
    start().take(true, CONTROLS, DISPLAY);
    expect(writes).toEqual([fileOf(CONTROLS, DISPLAY)]);
  });

  it('a record with its rows in another order is kept as the same tables, written once [rb-196.2]', () => {
    const aFirst = aFirstText('KeyZ', 10);
    expect(aFirst).not.toBe(CONTROLS);
    const { writes, start } = shell();
    const settings = start();
    settings.take(true, aFirst, null);
    settings.take(true, aFirst, null);
    expect(JSON.parse(settings.kept().controls ?? '')).toEqual(JSON.parse(aFirst));
    expect(writes).toEqual([`{"controls":${CONTROLS}}`]);
  });

  it('a controls record with no pad table is kept with the pad defaults [rb-196.2]', () => {
    const { pad: _pad, ...keysOnly } = JSON.parse(CONTROLS) as Record<string, unknown>;
    const settings = shell().start();
    settings.take(true, JSON.stringify(keysOnly), null);
    const expected = saved((storage) =>
      saveBindings(storage, parseBindings(keysOnly), parsePadBindings(undefined)),
    );
    expect(settings.kept()).toStrictEqual({ controls: expected });
  });
});

describe('what the shell refuses', () => {
  it('records from anywhere but the game window change nothing [rb-196.5]', () => {
    const { writes, start } = shell(fileOf(CONTROLS, DISPLAY));
    const settings = start();
    settings.take(false, OTHER_CONTROLS, OTHER_DISPLAY);
    expect(settings.kept()).toEqual(HELD);
    expect(writes).toEqual([]);
  });

  const other = JSON.parse(OTHER_CONTROLS) as Record<string, unknown>;
  it.each<[string, unknown]>([
    ['null', null],
    ['undefined', undefined],
    ['a number', 1],
    ['the record itself, not its text', other],
    ['a text one character too long', OTHER_CONTROLS.padEnd(SETTINGS_MAX_CHARS + 1)],
    ['a text that is not JSON', OTHER_CONTROLS.slice(0, -1)],
    ['an empty text', ''],
    ['the text null', 'null'],
    ['an array', `[${OTHER_CONTROLS}]`],
    ['another version', JSON.stringify({ ...other, v: 2 })],
    ['no version', JSON.stringify({ ...other, v: undefined })],
    ['no buttons', JSON.stringify({ ...other, buttons: undefined })],
    ['no accels', JSON.stringify({ ...other, accels: undefined })],
    ['buttons in an array', JSON.stringify({ ...other, buttons: [] })],
    ['accels in an array', JSON.stringify({ ...other, accels: [] })],
    ['a record only in __proto__', `{"__proto__":${OTHER_CONTROLS}}`],
  ])('controls handed as %s leave the kept ones [rb-196.5]', (_name, controls) => {
    const { writes, start } = shell(fileOf(CONTROLS, DISPLAY));
    const settings = start();
    settings.take(true, controls, null);
    expect(settings.kept()).toEqual(HELD);
    expect(writes).toEqual([]);
  });

  it.each<[string, unknown]>([
    ['undefined', undefined],
    ['the record itself, not its text', { v: 1, textStep: 'xlarge' }],
    ['a text one character too long', OTHER_DISPLAY.padEnd(SETTINGS_MAX_CHARS + 1)],
    ['a text that is not JSON', 'xlarge'],
    ['an array', `[${OTHER_DISPLAY}]`],
    ['another version', '{"v":2,"textStep":"xlarge"}'],
    ['another version of the default step', '{"v":2,"textStep":"normal"}'],
    ['an unknown step', '{"v":1,"textStep":"huge"}'],
    ['no step', '{"v":1}'],
    ['a record only in __proto__', `{"__proto__":${OTHER_DISPLAY}}`],
  ])('a text size handed as %s leaves the kept one [rb-196.5]', (_name, display) => {
    const { writes, start } = shell(fileOf(CONTROLS, DISPLAY));
    const settings = start();
    settings.take(true, null, display);
    expect(settings.kept()).toEqual(HELD);
    expect(writes).toEqual([]);
  });

  it('texts of exactly the longest length are taken [rb-196.5]', () => {
    expect(SETTINGS_MAX_CHARS).toBe(8192);
    const settings = shell().start();
    settings.take(true, CONTROLS.padEnd(SETTINGS_MAX_CHARS), DISPLAY.padEnd(SETTINGS_MAX_CHARS));
    expect(settings.kept()).toEqual(HELD);
  });

  it('a bad record of one kind does not stop the other [rb-196.5]', () => {
    const settings = shell(fileOf(CONTROLS, DISPLAY)).start();
    settings.take(true, '{', OTHER_DISPLAY);
    expect(settings.kept()).toEqual({ controls: CONTROLS, display: OTHER_DISPLAY });
    settings.take(true, OTHER_CONTROLS, '{');
    expect(settings.kept()).toEqual({ controls: OTHER_CONTROLS, display: OTHER_DISPLAY });
  });

  it('unknown members of valid records are neither kept nor written [rb-196.5]', () => {
    const { disk, start } = shell();
    const settings = start();
    const extra = { token: RECONNECT };
    const record = JSON.parse(CONTROLS) as Record<string, object>;
    const controls = JSON.stringify({
      ...record,
      ...extra,
      buttons: { ...record.buttons, token: [RECONNECT] },
      accels: { ...record.accels, token: [RECONNECT] },
      pad: { ...record.pad, ...extra },
    });
    const withProto = (text: string): string =>
      text.replace('{', `{"__proto__":${JSON.stringify(extra)},`);
    const display = JSON.stringify({ ...JSON.parse(DISPLAY), ...extra });
    settings.take(true, withProto(controls), withProto(display));
    expect(settings.kept()).toStrictEqual(HELD);
    expect(disk.text).toBe(fileOf(CONTROLS, DISPLAY));
  });
});

describe('the file of the shell', () => {
  it('a file that cannot be written leaves the new records kept, said in one line [rb-196.6]', () => {
    const { disk, logs, forget, start } = shell(fileOf(CONTROLS, DISPLAY));
    const settings = start();
    disk.full = true;
    settings.take(true, OTHER_CONTROLS, OTHER_DISPLAY);
    expect(settings.kept()).toEqual({ controls: OTHER_CONTROLS, display: OTHER_DISPLAY });
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain('ENOSPC');
    expect(forget).toHaveBeenCalledTimes(1);
  });

  it('after a failed write the next start holds no older record [rb-196.6]', () => {
    const { disk, start } = shell(fileOf(CONTROLS, DISPLAY));
    const settings = start();
    disk.full = true;
    settings.take(true, OTHER_CONTROLS, null);
    expect(start().kept()).toStrictEqual({});
  });

  it('the same records taken after a failed write are written [rb-196.6]', () => {
    const { disk, start } = shell();
    const settings = start();
    disk.full = true;
    settings.take(true, CONTROLS, DISPLAY);
    disk.full = false;
    settings.take(true, CONTROLS, DISPLAY);
    expect(disk.text).toBe(fileOf(CONTROLS, DISPLAY));
  });

  it('records saved before a failed write are written when they are taken again [rb-196.6]', () => {
    const { disk, start } = shell();
    const settings = start();
    settings.take(true, CONTROLS, DISPLAY);
    disk.full = true;
    settings.take(true, OTHER_CONTROLS, OTHER_DISPLAY);
    disk.full = false;
    settings.take(true, CONTROLS, DISPLAY);
    expect(disk.text).toBe(fileOf(CONTROLS, DISPLAY));
  });

  it('a retry after a failed write saves the newest records for the next start [rb-196.6]', () => {
    const { disk, start } = shell(fileOf(CONTROLS, DISPLAY));
    const settings = start();
    disk.full = true;
    settings.take(true, OTHER_CONTROLS, null);
    settings.take(true, null, OTHER_DISPLAY);
    disk.full = false;
    settings.retry();
    expect(disk.text).toBe(fileOf(OTHER_CONTROLS, OTHER_DISPLAY));
    expect(start().kept()).toEqual({ controls: OTHER_CONTROLS, display: OTHER_DISPLAY });
  });

  it.each<[string, string | undefined]>([
    ['missing', undefined],
    ['whole', fileOf(CONTROLS, DISPLAY)],
    ['partly damaged', fileOf('{"v":2}', DISPLAY)],
  ])('a retry with no failed write leaves a file that is %s alone [rb-196.6]', (_name, text) => {
    const { disk, writes, forget, start } = shell(text);
    start().retry();
    expect(writes).toEqual([]);
    expect(forget).not.toHaveBeenCalled();
    expect(disk.text).toBe(text);
  });

  it('a retry after records were written writes nothing [rb-196.6]', () => {
    const { writes, start } = shell();
    const settings = start();
    settings.take(true, CONTROLS, DISPLAY);
    settings.retry();
    expect(writes).toEqual([fileOf(CONTROLS, DISPLAY)]);
  });

  it('a retry after one that succeeded writes nothing [rb-196.6]', () => {
    const { disk, writes, start } = shell();
    const settings = start();
    disk.full = true;
    settings.take(true, CONTROLS, DISPLAY);
    disk.full = false;
    settings.retry();
    expect(writes).toHaveLength(2);
    settings.retry();
    expect(writes).toHaveLength(2);
  });

  it('a retry that fails again does not throw and can be retried [rb-196.6]', () => {
    const { disk, writes, start } = shell();
    const settings = start();
    disk.full = true;
    settings.take(true, CONTROLS, DISPLAY);
    expect(() => settings.retry()).not.toThrow();
    expect(writes).toHaveLength(2);
    expect(settings.kept()).toEqual(HELD);
    disk.full = false;
    settings.retry();
    expect(disk.text).toBe(fileOf(CONTROLS, DISPLAY));
  });

  it('a file that can be neither written nor removed does not stop play [rb-196.6]', () => {
    const { disk, forget, start } = shell();
    const settings = start();
    disk.full = true;
    forget.mockImplementation(() => {
      throw new Error('EPERM');
    });
    expect(() => settings.take(true, CONTROLS, DISPLAY)).not.toThrow();
    expect(forget).toHaveBeenCalledTimes(1);
    expect(settings.kept()).toEqual(HELD);
  });

  it.each<[string, string | undefined]>([
    ['missing', undefined],
    ['empty', ''],
    ['cut short', fileOf(CONTROLS, DISPLAY).slice(0, -1)],
    ['null', 'null'],
    ['an array', `[${fileOf(CONTROLS, DISPLAY)}]`],
    ['one character too long', fileOf(CONTROLS, DISPLAY).padEnd(SETTINGS_MAX_CHARS + 1)],
  ])('a file that is %s holds nothing, is left alone, and takes new records [rb-196.6]', (_name, text) => {
    const { disk, writes, start } = shell(text);
    const settings = start();
    expect(settings.kept()).toStrictEqual({});
    expect(writes).toEqual([]);
    settings.take(true, CONTROLS, DISPLAY);
    expect(disk.text).toBe(fileOf(CONTROLS, DISPLAY));
  });

  it('a file with one damaged record still holds the other [rb-196.6]', () => {
    const badControls = shell(fileOf('{"v":2}', DISPLAY)).start();
    expect(badControls.kept()).toStrictEqual({ display: DISPLAY });
    const badDisplay = shell(fileOf(CONTROLS, '"large"')).start();
    expect(badDisplay.kept()).toStrictEqual({ controls: CONTROLS });
  });

  it('nothing but the two records is read from the file [rb-196.4]', () => {
    const file = `{"token":"${RECONNECT}","controls":${CONTROLS},"display":${DISPLAY}}`;
    expect(shell(file).start().kept()).toStrictEqual(HELD);
  });
});

/** A page's storage that records the keys asked for and refuses what it is told to. */
class FakeStorage implements StorageLike {
  readonly data: Map<string, string>;
  readonly read = new Set<string>();
  readonly written = new Set<string>();
  readonly refused = new Set<string>();

  constructor(data: Record<string, string> = {}) {
    this.data = new Map(Object.entries(data));
  }

  getItem(key: string): string | null {
    this.read.add(key);
    return this.data.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    if (this.refused.has(key)) throw new Error('QuotaExceededError');
    this.written.add(key);
    this.data.set(key, value);
  }
}

const throwing = (): never => {
  throw new Error('SecurityError');
};

/** A game window with its two storages; `load` loads the page, the first time or again. */
function page(stored: Record<string, string>, given: SettingsTexts) {
  const local = new FakeStorage(stored);
  const session = new FakeStorage();
  const handed: [string | null, string | null][] = [];
  const load = () =>
    carrySettings({
      given,
      local: () => local,
      session: () => session,
      hand: (controls, display) => handed.push([controls, display]),
    });
  return { local, session, handed, load };
}

const OLD = { [CONTROLS_STORAGE_KEY]: OTHER_CONTROLS, [DISPLAY_STORAGE_KEY]: OTHER_DISPLAY };

describe('what the preload carries', () => {
  it('both kept records are in the page`s storage before its scripts run [rb-196.1]', () => {
    const { local, handed, load } = page(OLD, HELD);
    load();
    expect(local.data.get(CONTROLS_STORAGE_KEY)).toBe(CONTROLS);
    expect(local.data.get(DISPLAY_STORAGE_KEY)).toBe(DISPLAY);
    expect(handed).toEqual([]);
  });

  it('a kind the shell does not hold stays the page`s own and is handed at once [rb-196.3]', () => {
    const { local, handed, load } = page(OLD, { controls: CONTROLS });
    load();
    expect(local.data.get(CONTROLS_STORAGE_KEY)).toBe(CONTROLS);
    expect(local.data.get(DISPLAY_STORAGE_KEY)).toBe(OTHER_DISPLAY);
    expect(handed).toEqual([[null, OTHER_DISPLAY]]);
  });

  it('a page with no records and a shell with none hand and write nothing [rb-196.3]', () => {
    const { local, handed, load } = page({}, {});
    load()();
    expect(local.data.size).toBe(0);
    expect(handed).toEqual([]);
  });

  it('a page loaded again keeps the change it made, not the record given [rb-196.2]', () => {
    const { local, handed, load } = page({}, HELD);
    const going = load();
    local.setItem(CONTROLS_STORAGE_KEY, OTHER_CONTROLS);
    going();
    load();
    expect(local.data.get(CONTROLS_STORAGE_KEY)).toBe(OTHER_CONTROLS);
    expect(local.data.get(DISPLAY_STORAGE_KEY)).toBe(DISPLAY);
    expect(handed).toEqual([[OTHER_CONTROLS, null]]);
  });

  it('a window already carried into keeps the page`s own records [rb-196.2]', () => {
    const { local, session, load } = page(OLD, HELD);
    session.data.set(MARKER, '1');
    load();
    expect(Object.fromEntries(local.data)).toEqual(OLD);
    expect(local.written.size).toBe(0);
  });

  it('a change is handed once, with null for the kind that did not change [rb-196.2]', () => {
    const { local, handed, load } = page({}, HELD);
    const going = load();
    going();
    expect(handed).toEqual([]);
    local.setItem(DISPLAY_STORAGE_KEY, OTHER_DISPLAY);
    going();
    going();
    expect(handed).toEqual([[null, OTHER_DISPLAY]]);
    local.setItem(CONTROLS_STORAGE_KEY, OTHER_CONTROLS);
    going();
    expect(handed.slice(1)).toEqual([[OTHER_CONTROLS, null]]);
  });

  it('a window that cannot be marked is given nothing [rb-196.6]', () => {
    const { local, session, load } = page(OLD, HELD);
    session.refused.add(MARKER);
    expect(load).not.toThrow();
    expect(Object.fromEntries(local.data)).toEqual(OLD);
  });

  it('a page with no session storage is given nothing [rb-196.6]', () => {
    const local = new FakeStorage(OLD);
    const carry = () =>
      carrySettings({ given: HELD, local: () => local, session: throwing, hand: () => {} });
    expect(carry).not.toThrow();
    expect(Object.fromEntries(local.data)).toEqual(OLD);
  });

  it.each<[string, () => StorageLike]>([
    ['cannot be reached', throwing],
    ['refuses every call', () => ({ getItem: throwing, setItem: throwing })],
  ])('a page whose storage %s goes on and hands nothing [rb-196.6]', (_name, local) => {
    const hand = vi.fn();
    const session = new FakeStorage();
    const carry = () => carrySettings({ given: HELD, local, session: () => session, hand })();
    expect(carry).not.toThrow();
    expect(hand).not.toHaveBeenCalled();
  });

  it('a hand-over that fails does not stop the page [rb-196.6]', () => {
    const local = new FakeStorage(OLD);
    const session = new FakeStorage();
    const hand = vi.fn(throwing);
    const carry = () =>
      carrySettings({ given: {}, local: () => local, session: () => session, hand })();
    expect(carry).not.toThrow();
    expect(hand).toHaveBeenCalled();
  });

  it('a page that refuses one record gets the other, and its older one is not handed [rb-196.6]', () => {
    const { local, handed, load } = page(OLD, HELD);
    local.refused.add(CONTROLS_STORAGE_KEY);
    load()();
    expect(local.data.get(CONTROLS_STORAGE_KEY)).toBe(OTHER_CONTROLS);
    expect(local.data.get(DISPLAY_STORAGE_KEY)).toBe(DISPLAY);
    load()();
    expect(handed).toEqual([]);
  });

  it('a text over the longest length is not handed, one of that length is [rb-196.5]', () => {
    const longest = OTHER_DISPLAY.padEnd(SETTINGS_MAX_CHARS);
    const stored = {
      [CONTROLS_STORAGE_KEY]: OTHER_CONTROLS.padEnd(SETTINGS_MAX_CHARS + 1),
      [DISPLAY_STORAGE_KEY]: longest,
    };
    const { handed, load } = page(stored, {});
    load();
    expect(handed).toEqual([[null, longest]]);
  });

  it('no key of the page`s storage but the two is read, written or handed [rb-196.4]', () => {
    const { local, session, handed, load } = page({ ...OLD, 'mr.token': RECONNECT }, {});
    load()();
    expect([...local.read].sort()).toEqual([CONTROLS_STORAGE_KEY, DISPLAY_STORAGE_KEY].sort());
    expect(local.written.size).toBe(0);
    expect(handed).toEqual([[OTHER_CONTROLS, OTHER_DISPLAY]]);
    expect([...new Set([...session.read, ...session.written])]).toEqual([MARKER]);
  });
});
