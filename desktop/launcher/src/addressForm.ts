// The address form: the launcher page's screen for joining a world. Two fields, Join, Close and a
// button per address opened before, and a password field once a world asks for its password. It
// runs under the launcher's content security policy, so it sets no `style` attribute and writes
// every string as text.

import type { OpenWorldResult } from './bridge';
import { type WorldEntry, worldEntryFromText, worldEntryFromValue } from './worldEntry';

export interface AddressFormDeps {
  /** Open `entry`, with the password its world asked for when the player typed one. */
  readonly openWorld: (entry: WorldEntry, password?: string) => Promise<OpenWorldResult>;
  readonly storage: Pick<Storage, 'getItem' | 'setItem'>;
  readonly close: () => void;
}

/** Where the page keeps the addresses it has opened: a JSON array of `{ uri, db }`, each with the
 *  `fingerprint` its invite gave, most recent first. */
export const STORED_WORLDS_KEY = 'mr.launcher.worlds.v1';

/** How many opened addresses are kept. */
const MAX_STORED = 8;

const sameEntry = (a: WorldEntry, b: WorldEntry): boolean =>
  a.uri === b.uri && a.db === b.db && a.fingerprint === b.fingerprint;

/** How many characters of a fingerprint a stored address shows: enough to tell two invites to
 *  one address apart. */
const SHOWN_PIN_CHARS = 8;

const labelOf = ({ uri, db, fingerprint }: WorldEntry): string =>
  [
    uri,
    db,
    ...(fingerprint === undefined ? [] : [`pinned ${fingerprint.slice(0, SHOWN_PIN_CHARS)}`]),
  ].join(' · ');

/** The stored addresses the address check still accepts; anything else is dropped. */
function readStored(storage: AddressFormDeps['storage']): WorldEntry[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(storage.getItem(STORED_WORLDS_KEY) ?? 'null');
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const entries: WorldEntry[] = [];
  for (const item of parsed) {
    const result = worldEntryFromValue(item);
    if (result.ok && !entries.some((kept) => sameEntry(kept, result.entry))) {
      entries.push(result.entry);
    }
  }
  return entries.slice(0, MAX_STORED);
}

/** What the status line says of each answer about a world's password. */
const PASSWORD_SAID = {
  required: 'this world needs its password',
  wrong: "that is not the world's password",
  locked: 'too many wrong passwords: try again in ten minutes',
} as const;

function field(doc: Document, name: 'uri' | 'db' | 'password', label: string): HTMLLabelElement {
  const wrapper = doc.createElement('label');
  wrapper.htmlFor = `launcher-${name}`;
  wrapper.textContent = label;
  const input = doc.createElement('input');
  input.id = wrapper.htmlFor;
  input.type = name === 'password' ? 'password' : 'text';
  input.dataset.field = name;
  input.setAttribute('aria-label', label);
  input.spellcheck = false;
  input.autocomplete = 'off';
  wrapper.append(input);
  return wrapper;
}

function button(doc: Document, label: string): HTMLButtonElement {
  const control = doc.createElement('button');
  control.type = 'button';
  control.textContent = label;
  return control;
}

/**
 * Build the form inside `root` and give the address field the focus.
 *
 * Keys: ArrowDown and ArrowUp move the focus through the fields, Join, Close and the stored
 * buttons, wrapping; Enter submits from a field or Join and activates Close or a stored button;
 * Escape closes. A refused address shows its reason in the status line and opens nothing. An
 * address the shell opened is saved first in the stored list, without any password.
 *
 * A world that asks for its password gets a password field, which belongs to the address that
 * asked: Join sends that address again with what was typed. Typing in the address or world-name
 * field, and opening a stored address, take the field and its text away.
 */
export function mountAddressForm(root: HTMLElement, deps: AddressFormDeps): void {
  const doc = root.ownerDocument;
  const uriLabel = field(doc, 'uri', 'Server address');
  const dbLabel = field(doc, 'db', 'World name');
  const passwordLabel = field(doc, 'password', 'World password');
  const uri = uriLabel.querySelector('input') as HTMLInputElement;
  const db = dbLabel.querySelector('input') as HTMLInputElement;
  const password = passwordLabel.querySelector('input') as HTMLInputElement;
  const join = button(doc, 'Join');
  join.dataset.action = 'join';
  const close = button(doc, 'Close');
  close.dataset.action = 'close';
  const status = doc.createElement('p');
  status.dataset.status = '';
  status.setAttribute('role', 'alert');
  const storedList = doc.createElement('div');
  storedList.dataset.storedList = '';

  let stored = readStored(deps.storage);
  let pending = false;

  /** The address the password field was shown for; `undefined` while it is not shown. */
  let asked: WorldEntry | undefined;
  /** Counts what the player did to the address since the form was made. */
  let changes = 0;

  const forget = (): void => {
    asked = undefined;
    changes += 1;
    password.value = '';
    passwordLabel.remove();
  };

  const ask = (entry: WorldEntry): void => {
    if (asked === undefined || !sameEntry(asked, entry)) password.value = '';
    asked = entry;
    if (passwordLabel.isConnected) return;
    dbLabel.after(passwordLabel);
    password.focus();
  };

  const open = (entry: WorldEntry, typed?: string): void => {
    if (pending) return;
    pending = true;
    status.textContent = '';
    const at = changes;
    (typed === undefined ? deps.openWorld(entry) : deps.openWorld(entry, typed)).then(
      (result) => {
        pending = false;
        if (!result.ok) {
          const about = result.password;
          status.textContent = about === undefined ? result.reason : PASSWORD_SAID[about];
          // An answer about an address the player has since left asks for nothing.
          if (about !== undefined && at === changes) ask(entry);
          return;
        }
        if (at === changes) forget();
        stored = [entry, ...stored.filter((kept) => !sameEntry(kept, entry))].slice(0, MAX_STORED);
        try {
          deps.storage.setItem(STORED_WORLDS_KEY, JSON.stringify(stored));
        } catch {
          // A blocked storage area keeps no list; the world is open all the same.
        }
        renderStored();
      },
      () => {
        pending = false;
        status.textContent = 'the shell did not answer';
      },
    );
  };

  function renderStored(): void {
    storedList.replaceChildren(
      ...stored.map((entry) => {
        const control = button(doc, labelOf(entry));
        control.dataset.stored = '';
        control.addEventListener('click', () => {
          if (pending) return;
          forget();
          open(entry);
        });
        return control;
      }),
    );
  }

  const submit = (): void => {
    if (pending) return;
    if (asked !== undefined) {
      open(asked, password.value === '' ? undefined : password.value);
      return;
    }
    const typed = uri.value.trim();
    const result = typed.startsWith('{')
      ? worldEntryFromText(typed)
      : worldEntryFromValue({ uri: uri.value, db: db.value });
    if (!result.ok) {
      status.textContent = result.reason;
      return;
    }
    open(result.entry);
  };

  const controls = (): HTMLElement[] => [
    uri,
    db,
    ...(passwordLabel.isConnected ? [password] : []),
    join,
    close,
    ...storedList.querySelectorAll<HTMLElement>('button'),
  ];

  join.addEventListener('click', submit);
  for (const input of [uri, db]) input.addEventListener('input', forget);
  close.addEventListener('click', () => deps.close());
  root.addEventListener('keydown', (event) => {
    const order = controls();
    const at = order.indexOf(doc.activeElement as HTMLElement);
    switch (event.key) {
      case 'ArrowDown':
      case 'ArrowUp': {
        event.preventDefault();
        const step = event.key === 'ArrowDown' ? 1 : -1;
        const from = at === -1 ? (step === 1 ? -1 : 0) : at;
        order[(from + step + order.length) % order.length]?.focus();
        break;
      }
      case 'Enter': {
        const focused = order[at];
        if (focused === undefined) break;
        // Prevented: a button would otherwise also take its own click from this key.
        event.preventDefault();
        if (focused === uri || focused === db || focused === password) submit();
        else focused.click();
        break;
      }
      case 'Escape':
        event.preventDefault();
        deps.close();
        break;
    }
  });

  renderStored();
  root.replaceChildren(uriLabel, dbLabel, join, close, status, storedList);
  uri.focus();
}
