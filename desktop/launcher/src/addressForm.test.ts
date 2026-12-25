// @vitest-environment happy-dom
// The launcher's address form: keyboard-only movement and activation, refusals shown as the
// checker's own reason, one open request at a time, and a short most-recent-first list of the
// addresses the shell accepted, kept in the storage it is given.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveConnectionConfig } from '../../../client/src/net/connectionConfig';
import { type AddressFormDeps, mountAddressForm, STORED_WORLDS_KEY } from './addressForm';
import type { OpenWorldResult } from './bridge';
import { type WorldEntry, worldEntryFromText } from './worldEntry';

const URI = 'ws://127.0.0.1:3000';
const DB = 'realm-x';
const SHELL_SILENT = 'the shell did not answer';

const entryAt = (i: number): WorldEntry => ({
  uri: `ws://127.0.0.1:${3000 + i}`,
  db: `realm-${i}`,
});

interface HarnessOptions {
  readonly stored?: string;
  readonly getItem?: (key: string) => string | null;
  readonly answer?: (entry: WorldEntry, password?: string) => Promise<OpenWorldResult>;
}

function harness(options: HarnessOptions = {}) {
  const store = new Map<string, string>();
  if (options.stored !== undefined) store.set(STORED_WORLDS_KEY, options.stored);
  const getItem = vi.fn(
    options.getItem ?? ((key: string): string | null => store.get(key) ?? null),
  );
  const setItem = vi.fn((key: string, value: string): void => {
    store.set(key, value);
  });
  const answer: (entry: WorldEntry, password?: string) => Promise<OpenWorldResult> =
    options.answer ?? (() => Promise.resolve({ ok: true }));
  const openWorld = vi.fn(answer);
  const close = vi.fn((): void => undefined);
  const root = document.createElement('div');
  document.body.appendChild(root);
  const deps: AddressFormDeps = { openWorld, storage: { getItem, setItem }, close };
  mountAddressForm(root, deps);
  return { root, store, setItem, openWorld, close };
}

function storedList(...entries: readonly unknown[]): string {
  return JSON.stringify(entries);
}

function field(root: HTMLElement, name: 'uri' | 'db'): HTMLInputElement {
  return root.querySelector<HTMLInputElement>(`input[data-field="${name}"]`)!;
}

function action(root: HTMLElement, name: 'join' | 'close'): HTMLButtonElement {
  return root.querySelector<HTMLButtonElement>(`button[data-action="${name}"]`)!;
}

function storedButtons(root: HTMLElement): HTMLButtonElement[] {
  return Array.from(root.querySelectorAll<HTMLButtonElement>('button[data-stored]'));
}

function status(root: HTMLElement): HTMLElement {
  return root.querySelector<HTMLElement>('[data-status]')!;
}

/** Dispatch a real keydown on whatever has the focus; the event tells whether it was prevented. */
function press(key: string): KeyboardEvent {
  const target = document.activeElement;
  if (target === null) throw new Error('nothing has the focus');
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
  target.dispatchEvent(event);
  return event;
}

function fill(root: HTMLElement, uri: string, db: string): void {
  field(root, 'uri').value = uri;
  field(root, 'db').value = db;
}

function savedEntries(store: Map<string, string>): unknown {
  const raw = store.get(STORED_WORLDS_KEY);
  return raw === undefined ? undefined : JSON.parse(raw);
}

/** Drain the microtask queue so a settled openWorld answer has been applied. */
async function settle(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
}

function resolverReason(uri: string, db: string): string {
  try {
    resolveConnectionConfig({ connection: { uri, db } }, false);
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error(`the resolver accepted ${uri} ${db}`);
}

function refusalOf(text: string): string {
  const result = worldEntryFromText(text);
  if (result.ok) throw new Error(`worldEntryFromText accepted ${text}`);
  return result.reason;
}

/** The name a label or aria-label gives the control (a button's own text also counts). */
function accessibleName(el: HTMLElement): string {
  const aria = el.getAttribute('aria-label');
  if (aria !== null && aria.trim() !== '') return aria.trim();
  if (el.id !== '') {
    const label = document.querySelector(`label[for="${el.id}"]`);
    if (label !== null && (label.textContent ?? '').trim() !== '') {
      return (label.textContent ?? '').trim();
    }
  }
  if (el instanceof HTMLButtonElement) return (el.textContent ?? '').trim();
  return '';
}

afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

describe('address form: structure', () => {
  it('[lpw-11.5] builds both fields, Join, Close and an empty alert status line', () => {
    const { root } = harness();
    for (const control of [
      field(root, 'uri'),
      field(root, 'db'),
      action(root, 'join'),
      action(root, 'close'),
    ]) {
      expect(control).not.toBeNull();
      expect(accessibleName(control)).not.toBe('');
    }
    expect(status(root).getAttribute('role')).toBe('alert');
    expect(status(root).textContent).toBe('');
  });

  it('[lpw-11.5] names the input fields through a label or aria-label', () => {
    const { root } = harness();
    for (const input of [field(root, 'uri'), field(root, 'db')]) {
      expect(accessibleName(input)).not.toBe('');
    }
  });

  it('[lpw-11.5] sets no style attribute on any element, before or after a refusal', async () => {
    const { root } = harness({ stored: storedList(entryAt(0)) });
    expect(root.querySelectorAll('[style]')).toHaveLength(0);
    fill(root, 'http://h/', DB);
    press('Enter');
    await settle();
    expect(status(root).textContent).not.toBe('');
    expect(root.querySelectorAll('[style]')).toHaveLength(0);
  });
});

describe('address form: keys and focus', () => {
  it('[lpw-11.6] gives the uri field the focus on mount', () => {
    const { root } = harness();
    expect(document.activeElement).toBe(field(root, 'uri'));
  });

  it('[lpw-11.6] moves down through uri, db, join, close and the stored buttons, then wraps', () => {
    const { root } = harness({ stored: storedList(entryAt(0), entryAt(1)) });
    const [first, second] = storedButtons(root);
    const order = [
      field(root, 'db'),
      action(root, 'join'),
      action(root, 'close'),
      first,
      second,
      field(root, 'uri'),
    ];
    for (const expected of order) {
      press('ArrowDown');
      expect(document.activeElement).toBe(expected);
    }
  });

  it('[lpw-11.6] moves up in the reverse order, wrapping from uri to the last stored button', () => {
    const { root } = harness({ stored: storedList(entryAt(0), entryAt(1)) });
    const [first, second] = storedButtons(root);
    const order = [
      second,
      first,
      action(root, 'close'),
      action(root, 'join'),
      field(root, 'db'),
      field(root, 'uri'),
    ];
    for (const expected of order) {
      press('ArrowUp');
      expect(document.activeElement).toBe(expected);
    }
  });

  it('[lpw-11.6] wraps between close and uri when nothing is stored', () => {
    const { root } = harness();
    press('ArrowUp');
    expect(document.activeElement).toBe(action(root, 'close'));
    press('ArrowDown');
    expect(document.activeElement).toBe(field(root, 'uri'));
  });

  it('[lpw-11.6] prevents the default of ArrowDown and ArrowUp', () => {
    harness();
    expect(press('ArrowDown').defaultPrevented).toBe(true);
    expect(press('ArrowUp').defaultPrevented).toBe(true);
  });

  it.each([
    'ArrowLeft',
    'ArrowRight',
  ])('[lpw-11.6] leaves %s to the text field: no move, not prevented', (key) => {
    const { root } = harness();
    expect(press(key).defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(field(root, 'uri'));
  });

  it.each([
    'uri',
    'db',
    'join',
  ] as const)('[lpw-11.6] submits once with Enter on %s', async (where) => {
    const { root, openWorld, close } = harness();
    fill(root, URI, DB);
    (where === 'join' ? action(root, 'join') : field(root, where)).focus();
    press('Enter');
    await settle();
    expect(openWorld.mock.calls).toEqual([[{ uri: URI, db: DB }]]);
    expect(close).not.toHaveBeenCalled();
  });

  it('[lpw-11.6] closes with Enter on Close, opening nothing', async () => {
    const { root, openWorld, close } = harness();
    fill(root, URI, DB);
    action(root, 'close').focus();
    press('Enter');
    await settle();
    expect(close).toHaveBeenCalledTimes(1);
    expect(openWorld).not.toHaveBeenCalled();
  });

  it('[lpw-11.6] opens a stored address with Enter on its button', async () => {
    const { root, openWorld } = harness({ stored: storedList(entryAt(0), entryAt(1)) });
    storedButtons(root)[1]!.focus();
    press('Enter');
    await settle();
    expect(openWorld.mock.calls).toEqual([[entryAt(1)]]);
  });

  it.each([
    'uri',
    'db',
    'join',
    'close',
    'stored',
  ] as const)('[lpw-11.6] closes with Escape on %s, opening nothing', async (where) => {
    const { root, openWorld, close } = harness({ stored: storedList(entryAt(0)) });
    fill(root, URI, DB);
    const target =
      where === 'uri' || where === 'db'
        ? field(root, where)
        : where === 'stored'
          ? storedButtons(root)[0]!
          : action(root, where);
    target.focus();
    press('Escape');
    await settle();
    expect(close).toHaveBeenCalledTimes(1);
    expect(openWorld).not.toHaveBeenCalled();
  });

  it('[lpw-11.6] a click on Join submits, as Enter does', async () => {
    const { root, openWorld } = harness();
    fill(root, URI, DB);
    action(root, 'join').click();
    await settle();
    expect(openWorld.mock.calls).toEqual([[{ uri: URI, db: DB }]]);
  });

  it('[lpw-11.6] a click on Close closes, as Enter does', async () => {
    const { root, openWorld, close } = harness();
    action(root, 'close').click();
    await settle();
    expect(close).toHaveBeenCalledTimes(1);
    expect(openWorld).not.toHaveBeenCalled();
  });

  it('[lpw-11.6] a click on a stored button opens that address', async () => {
    const { root, openWorld } = harness({ stored: storedList(entryAt(0), entryAt(1)) });
    storedButtons(root)[0]!.click();
    await settle();
    expect(openWorld.mock.calls).toEqual([[entryAt(0)]]);
  });
});

describe('address form: submitting', () => {
  it('[lpw-11.5] hands openWorld exactly the trimmed uri and db', async () => {
    const { root, openWorld } = harness();
    fill(root, `  ${URI} `, ` ${DB}  `);
    press('Enter');
    await settle();
    expect(openWorld).toHaveBeenCalledTimes(1);
    const sent = openWorld.mock.calls[0]![0];
    expect(Reflect.ownKeys(sent).sort()).toEqual(['db', 'uri']);
    expect(sent).toEqual({ uri: URI, db: DB });
  });

  it.each([
    { label: 'an http uri', uri: 'http://127.0.0.1:3000/', db: DB },
    { label: 'a db holding a space', uri: URI, db: 'bad name' },
    { label: 'the development database', uri: URI, db: 'monster-realm' },
  ])('[lpw-11.5] shows the resolver`s reason for $label and opens nothing', async ({ uri, db }) => {
    const { root, openWorld } = harness();
    fill(root, uri, db);
    press('Enter');
    await settle();
    expect(status(root).textContent).toBe(resolverReason(uri, db));
    expect(openWorld).not.toHaveBeenCalled();
  });

  it.each([
    { label: 'kind', text: `{"uri":"${URI}","db":"${DB}","kind":"official"}` },
    { label: 'telemetry', text: `{"uri":"${URI}","db":"${DB}","telemetry":true}` },
    { label: 'no JSON object', text: '{"uri":' },
  ])('[lpw-11.5] shows the pasted text`s refusal ($label) and opens nothing', async ({ text }) => {
    const { root, openWorld } = harness();
    fill(root, text, DB);
    press('Enter');
    await settle();
    expect(status(root).textContent).toBe(refusalOf(text));
    expect(openWorld).not.toHaveBeenCalled();
  });

  it('[lpw-11.5] reads a pasted JSON address from the uri field, ignoring the db field', async () => {
    const { root, openWorld } = harness();
    fill(root, `  {"uri":"wss://realm.example/","db":"pasted_db"}  `, 'typed-db');
    press('Enter');
    await settle();
    expect(openWorld.mock.calls).toEqual([[{ uri: 'wss://realm.example/', db: 'pasted_db' }]]);
  });

  it('[lpw-11.5] shows the shell`s reason when openWorld answers a refusal', async () => {
    const reason = 'a world is already open';
    const { root, store } = harness({ answer: () => Promise.resolve({ ok: false, reason }) });
    fill(root, URI, DB);
    press('Enter');
    await settle();
    expect(status(root).textContent).toBe(reason);
    expect(savedEntries(store)).toBeUndefined();
  });

  it('[lpw-11.5] shows a reason holding markup as text, creating no element', async () => {
    const reason = '<img src=x onerror=alert(1)>';
    const { root } = harness({ answer: () => Promise.resolve({ ok: false, reason }) });
    fill(root, URI, DB);
    press('Enter');
    await settle();
    expect(status(root).textContent).toBe(reason);
    expect(root.querySelector('img')).toBeNull();
  });

  it('[lpw-11.5] says the shell did not answer when openWorld rejects', async () => {
    const { root, store } = harness({ answer: () => Promise.reject(new Error('ipc gone (test)')) });
    fill(root, URI, DB);
    press('Enter');
    await settle();
    expect(status(root).textContent).toBe(SHELL_SILENT);
    expect(savedEntries(store)).toBeUndefined();
  });

  it('[lpw-11.5] calls nothing more while one openWorld call is pending, then accepts again', async () => {
    let release: (result: OpenWorldResult) => void = () => undefined;
    const { root, openWorld } = harness({
      stored: storedList(entryAt(0)),
      answer: () =>
        new Promise<OpenWorldResult>((resolve) => {
          release = resolve;
        }),
    });
    fill(root, URI, DB);
    press('Enter');
    await settle();
    expect(openWorld).toHaveBeenCalledTimes(1);
    press('Enter');
    action(root, 'join').click();
    storedButtons(root)[0]!.focus();
    press('Enter');
    storedButtons(root)[0]!.click();
    await settle();
    expect(openWorld).toHaveBeenCalledTimes(1);

    release({ ok: false, reason: 'refused (test)' });
    await settle();
    field(root, 'uri').focus();
    press('Enter');
    await settle();
    expect(openWorld).toHaveBeenCalledTimes(2);
  });

  it('[lpw-11.5] does not save a refused address', async () => {
    const { root, store } = harness();
    fill(root, 'http://127.0.0.1:3000/', DB);
    press('Enter');
    await settle();
    expect(savedEntries(store)).toBeUndefined();
  });
});

describe('address form: stored addresses', () => {
  it('[lpw-11.5] shows one button per stored address, in stored order, holding uri and db', () => {
    const { root } = harness({ stored: storedList(entryAt(2), entryAt(0), entryAt(1)) });
    const texts = storedButtons(root).map((b) => b.textContent ?? '');
    expect(texts).toHaveLength(3);
    [entryAt(2), entryAt(0), entryAt(1)].forEach((entry, i) => {
      expect(texts[i]).toContain(entry.uri);
      expect(texts[i]).toContain(entry.db);
    });
  });

  it('[lpw-11.5] drops stored items the address check refuses', () => {
    const { root } = harness({
      stored: storedList(
        entryAt(0),
        { ...entryAt(5), kind: 'official' },
        { uri: 'http://127.0.0.1:3000/', db: DB },
        { uri: URI, db: 'monster-realm' },
        'ws://127.0.0.1:3000',
        null,
        [URI, DB],
        entryAt(1),
      ),
    });
    const texts = storedButtons(root).map((b) => b.textContent ?? '');
    expect(texts).toHaveLength(2);
    expect(texts[0]).toContain(entryAt(0).uri);
    expect(texts[1]).toContain(entryAt(1).uri);
  });

  it.each([
    { label: 'a JSON object', stored: JSON.stringify(entryAt(0)) },
    { label: 'text that is not JSON', stored: `[${JSON.stringify(entryAt(0))}` },
    { label: 'a JSON string', stored: JSON.stringify('ws://127.0.0.1:3000') },
  ])('[lpw-11.5] shows no stored address when storage holds $label', ({ stored }) => {
    const { root } = harness({ stored });
    expect(storedButtons(root)).toHaveLength(0);
    expect(document.activeElement).toBe(field(root, 'uri'));
  });

  it('[lpw-11.5] shows no stored address when getItem answers null', () => {
    const { root } = harness({ getItem: () => null });
    expect(storedButtons(root)).toHaveLength(0);
  });

  it('[lpw-11.5] mounts with no stored address when getItem throws', () => {
    const { root } = harness({
      getItem: () => {
        throw new Error('storage blocked (test)');
      },
    });
    expect(storedButtons(root)).toHaveLength(0);
    expect(document.activeElement).toBe(field(root, 'uri'));
  });

  it('[lpw-11.5] shows a stored uri holding markup as text, creating no img', () => {
    const uri = 'wss://h/<img/src=x/onerror=alert(1)>/';
    expect(() => resolveConnectionConfig({ connection: { uri, db: DB } }, false)).not.toThrow();
    const { root } = harness({ stored: storedList({ uri, db: DB }) });
    const buttons = storedButtons(root);
    expect(buttons).toHaveLength(1);
    expect(buttons[0]!.textContent).toContain(uri);
    expect(root.querySelector('img')).toBeNull();
  });

  it('[lpw-11.5] saves an accepted address under the stored-worlds key', async () => {
    const { root, store } = harness();
    fill(root, URI, DB);
    press('Enter');
    await settle();
    expect(savedEntries(store)).toEqual([{ uri: URI, db: DB }]);
  });

  it('[lpw-11.5] puts a reopened stored address first, removing its duplicate', async () => {
    const { root, store } = harness({ stored: storedList(entryAt(0), entryAt(1), entryAt(2)) });
    storedButtons(root)[1]!.click();
    await settle();
    expect(savedEntries(store)).toEqual([entryAt(1), entryAt(0), entryAt(2)]);
  });

  it('[lpw-11.5] keeps at most 8 addresses, dropping the oldest', async () => {
    const eight = Array.from({ length: 8 }, (_, i) => entryAt(i));
    const { root, store } = harness({ stored: storedList(...eight) });
    fill(root, URI, DB);
    press('Enter');
    await settle();
    expect(savedEntries(store)).toEqual([{ uri: URI, db: DB }, ...eight.slice(0, 7)]);
  });

  it('[lpw-11.5] keeps all 8 when a full list reopens one of its own', async () => {
    const eight = Array.from({ length: 8 }, (_, i) => entryAt(i));
    const { root, store } = harness({ stored: storedList(...eight) });
    storedButtons(root)[3]!.click();
    await settle();
    expect(savedEntries(store)).toEqual([
      entryAt(3),
      entryAt(0),
      entryAt(1),
      entryAt(2),
      ...eight.slice(4),
    ]);
  });

  it('[lpw-11.5] does not count an address with the same uri but another db as a duplicate', async () => {
    const { root, store } = harness({ stored: storedList({ uri: URI, db: 'realm-a' }) });
    fill(root, URI, DB);
    press('Enter');
    await settle();
    expect(savedEntries(store)).toEqual([
      { uri: URI, db: DB },
      { uri: URI, db: 'realm-a' },
    ]);
  });
});

describe('address form: addresses with a fingerprint', () => {
  const MIDDLE_DOT = String.fromCharCode(0x00b7);
  const TLS_URI = 'wss://203.0.113.5:24000';
  const PIN = 'a1b2c3d4'.repeat(8);
  const OTHER_PIN = '0f'.repeat(32);
  const UNPINNED: WorldEntry = { uri: TLS_URI, db: DB };
  const PINNED: WorldEntry = { ...UNPINNED, fingerprint: PIN };
  const OTHER_PINNED: WorldEntry = { ...UNPINNED, fingerprint: OTHER_PIN };

  const labelOf = (...parts: readonly string[]): string => parts.join(` ${MIDDLE_DOT} `);
  const PINNED_LABEL = labelOf(TLS_URI, DB, `pinned ${PIN.slice(0, 8)}`);
  const labels = (root: HTMLElement): string[] =>
    storedButtons(root).map((b) => b.textContent ?? '');

  it('[lpw-18.3] a pasted invite opens its uri, db and fingerprint', async () => {
    const { root, openWorld } = harness();
    fill(root, JSON.stringify(PINNED), '');
    press('Enter');
    await settle();
    expect(openWorld.mock.calls).toEqual([[PINNED]]);
  });

  it('[lpw-18.3] an opened invite is stored first with its fingerprint and labelled pinned', async () => {
    const { root, store } = harness({ stored: storedList(entryAt(0)) });
    fill(root, JSON.stringify(PINNED), '');
    press('Enter');
    await settle();
    expect(savedEntries(store)).toEqual([PINNED, entryAt(0)]);
    expect(labels(root)).toEqual([PINNED_LABEL, labelOf(entryAt(0).uri, entryAt(0).db)]);
  });

  it('[lpw-18.3] a stored pinned address opens with its fingerprint', async () => {
    const { root, openWorld } = harness({ stored: storedList(PINNED) });
    storedButtons(root)[0]!.click();
    await settle();
    expect(openWorld.mock.calls).toEqual([[PINNED]]);
  });

  it('[lpw-18.3] the same uri and db with two fingerprints and with none are three addresses', async () => {
    const { root, store } = harness({ stored: storedList(UNPINNED, PINNED, OTHER_PINNED) });
    expect(labels(root)).toEqual([
      labelOf(TLS_URI, DB),
      PINNED_LABEL,
      labelOf(TLS_URI, DB, `pinned ${OTHER_PIN.slice(0, 8)}`),
    ]);
    storedButtons(root)[1]!.click();
    await settle();
    expect(savedEntries(store)).toEqual([PINNED, UNPINNED, OTHER_PINNED]);
  });

  it('[lpw-18.3] a stored address whose fingerprint is not 64 lowercase hex is dropped', () => {
    const { root } = harness({
      stored: storedList(
        { ...UNPINNED, fingerprint: PIN.toUpperCase() },
        { ...UNPINNED, fingerprint: PIN.slice(1) },
        { ...UNPINNED, fingerprint: '' },
        { ...UNPINNED, fingerprint: null },
        PINNED,
      ),
    });
    expect(labels(root)).toEqual([PINNED_LABEL]);
  });

  it('[lpw-18.4] a typed ws: address on the LAN shows the client`s reason and opens nothing', async () => {
    const uri = 'ws://192.168.1.5:3000';
    const { root, openWorld } = harness();
    fill(root, uri, DB);
    press('Enter');
    await settle();
    expect(status(root).textContent).toBe(resolverReason(uri, DB));
    expect(openWorld).not.toHaveBeenCalled();
  });
});

describe('address form: a world that asks for its password', () => {
  const PINNED: WorldEntry = {
    uri: 'wss://203.0.113.5:24000',
    db: DB,
    fingerprint: 'a1b2c3d4'.repeat(8),
  };
  const OTHER_PINNED: WorldEntry = { ...PINNED, db: 'realm-y' };
  const TYPED = 'three green frogs';
  type Why = 'required' | 'wrong' | 'locked';

  const passwordField = (root: HTMLElement): HTMLInputElement | null =>
    root.querySelector<HTMLInputElement>('input[data-field="password"]');

  const asks = (password: Why): Promise<OpenWorldResult> =>
    Promise.resolve({ ok: false, reason: 'x', password });

  /** A shell that lets in whoever sends the right password. */
  const guarded = (_entry: WorldEntry, password?: string): Promise<OpenWorldResult> =>
    password === TYPED ? Promise.resolve({ ok: true }) : asks('required');

  function type(input: HTMLInputElement, text: string): void {
    input.value = text;
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }

  /** The form after a pasted invite was answered. */
  async function joined(options: HarnessOptions = {}) {
    const page = harness({ answer: guarded, ...options });
    fill(page.root, JSON.stringify(PINNED), '');
    action(page.root, 'join').click();
    await settle();
    return page;
  }

  it('[lpw-14.10] has no password field before a world asks for one', async () => {
    const { root } = harness({ answer: guarded });
    expect(passwordField(root)).toBeNull();
    fill(root, JSON.stringify(PINNED), '');
    action(root, 'join').click();
    await settle();
    expect(passwordField(root)?.type).toBe('password');
  });

  it.each([
    { why: 'required', text: 'this world needs its password' },
    { why: 'wrong', text: "that is not the world's password" },
    { why: 'locked', text: 'too many wrong passwords: try again in ten minutes' },
  ] as const)('[lpw-14.10] shows the field and says so when the password is $why', async (row) => {
    const { root } = await joined({ answer: () => asks(row.why) });
    expect(passwordField(root)).not.toBeNull();
    expect(status(root).textContent).toBe(row.text);
  });

  it('[lpw-14.10] keeps the field and says so when the sent password is wrong', async () => {
    const { root } = await joined({
      answer: (_entry, password) => asks(password === undefined ? 'required' : 'wrong'),
    });
    type(passwordField(root)!, TYPED);
    action(root, 'join').click();
    await settle();
    expect(passwordField(root)).not.toBeNull();
    expect(status(root).textContent).toBe("that is not the world's password");
  });

  it('[lpw-14.10] the first call for an address carries no password', async () => {
    const { openWorld } = await joined();
    expect(openWorld).toHaveBeenCalledTimes(1);
    expect(openWorld.mock.calls[0]![0]).toEqual(PINNED);
    expect(openWorld.mock.calls[0]![1]).toBeUndefined();
  });

  it.each([
    { how: 'Join', submit: (root: HTMLElement) => action(root, 'join').click() },
    {
      how: 'Enter in the password field',
      submit: (root: HTMLElement) => {
        passwordField(root)!.focus();
        press('Enter');
      },
    },
  ])('[lpw-14.10] $how sends the same address with the typed password', async ({ submit }) => {
    const { root, openWorld } = await joined();
    type(passwordField(root)!, TYPED);
    submit(root);
    await settle();
    expect(openWorld).toHaveBeenCalledTimes(2);
    expect(openWorld.mock.lastCall).toEqual([PINNED, TYPED]);
  });

  it('[lpw-14.10] a refusal that asks for no password shows its reason and no field', async () => {
    const reason = 'a world is already open';
    const { root } = await joined({ answer: () => Promise.resolve({ ok: false, reason }) });
    expect(status(root).textContent).toBe(reason);
    expect(passwordField(root)).toBeNull();
  });

  it.each([
    {
      where: 'uri',
      text: JSON.stringify(OTHER_PINNED),
      next: OTHER_PINNED,
    },
    { where: 'db', text: 'realm-z', next: PINNED },
  ] as const)('[lpw-14.10] typing in the $where field drops the password and its field', async (row) => {
    const { root, openWorld } = await joined();
    type(passwordField(root)!, TYPED);
    type(field(root, row.where), row.text);
    expect(passwordField(root)).toBeNull();
    action(root, 'join').click();
    await settle();
    expect(openWorld).toHaveBeenCalledTimes(2);
    expect(openWorld.mock.lastCall![0]).toEqual(row.next);
    expect(openWorld.mock.lastCall![1]).toBeUndefined();
  });

  it('[lpw-14.10] opening a stored address drops the password and its field', async () => {
    const { root, openWorld } = await joined({
      stored: storedList(entryAt(0)),
      answer: (entry) =>
        entry.fingerprint === undefined ? Promise.resolve({ ok: true }) : asks('required'),
    });
    type(passwordField(root)!, TYPED);
    storedButtons(root)[0]!.click();
    await settle();
    expect(passwordField(root)).toBeNull();
    expect(openWorld.mock.lastCall![0]).toEqual(entryAt(0));
    expect(openWorld.mock.lastCall![1]).toBeUndefined();

    action(root, 'join').click();
    await settle();
    expect(openWorld).toHaveBeenCalledTimes(3);
    expect(openWorld.mock.lastCall![0]).toEqual(PINNED);
    expect(openWorld.mock.lastCall![1]).toBeUndefined();
  });

  // The address field still holds the first invite, so it cannot say whose password is asked for.
  it('[lpw-14.10] a stored address that asks gets an empty field and its own password', async () => {
    const { root, openWorld } = await joined({ stored: storedList(OTHER_PINNED) });
    type(passwordField(root)!, 'for the first world');
    storedButtons(root)[0]!.click();
    await settle();
    expect(openWorld.mock.lastCall![1]).toBeUndefined();
    expect(passwordField(root)?.value).toBe('');
    type(passwordField(root)!, TYPED);
    action(root, 'join').click();
    await settle();
    expect(openWorld.mock.lastCall).toEqual([OTHER_PINNED, TYPED]);
  });

  it('[lpw-14.10] stores nothing while asking, then the address without its password', async () => {
    const { root, store, setItem } = await joined();
    type(passwordField(root)!, TYPED);
    expect(setItem).not.toHaveBeenCalled();
    action(root, 'join').click();
    await settle();
    expect(savedEntries(store)).toEqual([PINNED]);
    expect(JSON.stringify(setItem.mock.calls)).not.toContain(TYPED);
  });

  it.each([
    'ArrowDown',
    'ArrowUp',
  ])('[lpw-14.10] %s reaches the password field among the other controls', async (key) => {
    const { root } = await joined();
    const controls = [
      field(root, 'uri'),
      field(root, 'db'),
      passwordField(root)!,
      action(root, 'join'),
      action(root, 'close'),
    ];
    field(root, 'uri').focus();
    const visited = new Set<Element | null>();
    for (let i = 0; i < controls.length; i += 1) {
      press(key);
      visited.add(document.activeElement);
    }
    expect(controls.map((control) => visited.has(control))).toEqual(controls.map(() => true));
    expect(document.activeElement).toBe(field(root, 'uri'));
  });

  it('[lpw-14.10] sets no style attribute while the password field is shown', async () => {
    const { root } = await joined();
    expect(passwordField(root)).not.toBeNull();
    expect(root.querySelectorAll('[style]')).toHaveLength(0);
  });
});
