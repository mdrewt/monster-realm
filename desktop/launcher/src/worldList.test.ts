// @vitest-environment happy-dom
// The launcher's world list: every world the shell lists with its last-played time, keyboard
// movement and activation, one request at a time, and removal of exactly the world asked for once
// the player has confirmed it in the page.
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { OpenWorldResult, WorldSummary, WorldsBridge } from './bridge';
import { createFrames, topFrame } from './frames';
import { mountWorldList } from './worldList';

const DOT = String.fromCharCode(0x00b7);
const ELLIPSIS = String.fromCharCode(0x2026);
const SHELL_SILENT = 'the shell did not answer';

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

const formatTime = (ms: number): string => `time(${ms})`;

/** One for the file, as a page has one: its listeners stay on the window. */
const frames = createFrames(document);

interface Held<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
}

function held<T>(): Held<T> {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/** Drain the microtask queue so a settled bridge answer has been applied. */
async function settle(): Promise<void> {
  for (let i = 0; i < 30; i += 1) await Promise.resolve();
}

type Answer = (argument: string) => Promise<OpenWorldResult>;

interface MountOptions {
  readonly worlds?: readonly WorldSummary[];
  readonly list?: () => Promise<WorldSummary[]>;
  readonly open?: Answer;
  readonly create?: Answer;
  readonly remove?: Answer;
  readonly friends?: (world: WorldSummary) => void;
}

/** Options whose one action `what` is answered by `answer`. */
function answering(what: 'open' | 'create' | 'remove', answer: Answer): MountOptions {
  if (what === 'open') return { open: answer };
  return what === 'create' ? { create: answer } : { remove: answer };
}

/** Mount over a fake shell whose `listing` the test may change behind the page. */
function mount(options: MountOptions = {}) {
  const listing: WorldSummary[] = [...(options.worlds ?? [FERN, MOSS])];
  const accept: Answer = () => Promise.resolve({ ok: true });
  const list = vi.fn(options.list ?? (() => Promise.resolve([...listing])));
  const open = vi.fn(options.open ?? accept);
  const create = vi.fn(
    options.create ??
      ((name: string): Promise<OpenWorldResult> => {
        listing.push({ id: NEW_ID, name, lastPlayed: null, readable: true });
        return Promise.resolve({ ok: true });
      }),
  );
  const remove = vi.fn(
    options.remove ??
      ((id: string): Promise<OpenWorldResult> => {
        const at = listing.findIndex((world) => world.id === id);
        if (at !== -1) listing.splice(at, 1);
        return Promise.resolve({ ok: true });
      }),
  );
  const close = vi.fn((): void => undefined);
  const worlds: WorldsBridge = { list, open, create, remove };
  const root = document.createElement('div');
  document.body.appendChild(root);
  const mounted = mountWorldList(root, {
    worlds,
    close,
    formatTime,
    frames,
    ...(options.friends === undefined ? {} : { friends: options.friends }),
  });
  return { root, mounted, listing, list, open, create, remove, close };
}

/** Mounted, with the first list on the page. */
async function shown(options: MountOptions = {}) {
  const page = mount(options);
  await settle();
  return page;
}

type Page = ReturnType<typeof mount>;

function worldButton(root: HTMLElement, id: string): HTMLButtonElement {
  return root.querySelector<HTMLButtonElement>(`[data-world-list] button[data-world="${id}"]`)!;
}

function deleteButton(root: HTMLElement, id: string): HTMLButtonElement {
  return root.querySelector<HTMLButtonElement>(`[data-world-list] button[data-delete="${id}"]`)!;
}

function nameField(root: HTMLElement): HTMLInputElement {
  return root.querySelector<HTMLInputElement>('input[data-new-world]')!;
}

function createButton(root: HTMLElement): HTMLButtonElement {
  return root.querySelector<HTMLButtonElement>('button[data-action="create-world"]')!;
}

function status(root: HTMLElement): HTMLElement {
  return root.querySelector<HTMLElement>('p[data-world-status]')!;
}

function shownIds(root: HTMLElement): (string | undefined)[] {
  return Array.from(
    root.querySelectorAll<HTMLButtonElement>('[data-world-list] button[data-world]'),
  ).map((control) => control.dataset.world);
}

/** Dispatch a real keydown on whatever has the focus; the event tells whether it was prevented. */
function press(key: string): KeyboardEvent {
  const target = document.activeElement;
  if (target === null) throw new Error('nothing has the focus');
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
  target.dispatchEvent(event);
  return event;
}

function expectNothingAsked(page: Page): void {
  expect(page.open).not.toHaveBeenCalled();
  expect(page.create).not.toHaveBeenCalled();
  expect(page.remove).not.toHaveBeenCalled();
}

/** Choose `action` in the open question; nothing when none is open. */
function answer(action: 'cancel-delete' | 'confirm-delete'): void {
  topFrame(document)?.querySelector<HTMLButtonElement>(`button[data-action="${action}"]`)?.click();
}

/** Ask for one of the three actions the way a player does, confirming a removal. */
function ask(page: Page, what: 'open' | 'create' | 'remove'): void {
  if (what === 'open') {
    worldButton(page.root, FERN.id).click();
  } else if (what === 'create') {
    nameField(page.root).value = 'Dew Point';
    createButton(page.root).click();
  } else {
    deleteButton(page.root, FERN.id).click();
    answer('confirm-delete');
  }
}

/** A text field or button outside the list, as the address form has. */
function outside(tag: 'input' | 'button', value = ''): HTMLElement {
  const control = document.createElement(tag);
  if (control instanceof HTMLInputElement) {
    control.type = 'text';
    control.value = value;
  }
  document.body.appendChild(control);
  control.focus();
  return control;
}

afterEach(async () => {
  answer('cancel-delete');
  await settle();
  (document.activeElement as HTMLElement | null)?.blur();
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

describe('world list: what is shown', () => {
  it('[lpw-13.3] lists every world the bridge lists, in its order', async () => {
    const { root } = await shown({ worlds: [MOSS, BROKEN, FERN] });
    expect(shownIds(root)).toEqual([MOSS.id, BROKEN.id, FERN.id]);
  });

  it('[lpw-13.3] shows a played world with its name and formatted last-played time', async () => {
    const { root } = await shown();
    expect(worldButton(root, FERN.id).textContent).toBe(
      `${FERN.name} ${DOT} last played ${formatTime(1_766_400_000_000)}`,
    );
  });

  it('[lpw-13.3] shows a world last played at time 0 as played', async () => {
    const { root } = await shown({ worlds: [{ ...FERN, lastPlayed: 0 }] });
    expect(worldButton(root, FERN.id).textContent).toBe(
      `${FERN.name} ${DOT} last played ${formatTime(0)}`,
    );
  });

  it('[lpw-13.3] shows a world nobody has opened as never played', async () => {
    const { root } = await shown();
    expect(worldButton(root, MOSS.id).textContent).toBe(`${MOSS.name} ${DOT} never played`);
  });

  it('[lpw-13.3] shows an unreadable world by its id, as one that cannot be read', async () => {
    const { root } = await shown({ worlds: [BROKEN] });
    expect(worldButton(root, BROKEN.id).textContent).toBe(`${BROKEN.id} ${DOT} cannot be read`);
  });

  it('[lpw-13.3] writes a name holding markup as text, creating no element', async () => {
    const name = '<img src=x onerror=alert(1)>';
    const { root } = await shown({ worlds: [{ ...MOSS, name }] });
    expect(worldButton(root, MOSS.id).textContent).toBe(`${name} ${DOT} never played`);
    expect(root.querySelector('img')).toBeNull();
  });

  it('[lpw-13.3] gives each world a Delete button named for that world', async () => {
    const { root } = await shown();
    for (const world of [FERN, MOSS]) {
      expect(deleteButton(root, world.id).textContent).toBe('Delete');
      expect(deleteButton(root, world.id).getAttribute('aria-label')).toBe(`Delete ${world.name}`);
    }
  });

  it('[lpw-13.3] has the heading, the named and bounded name field and Create world', async () => {
    const { root } = await shown({ worlds: [] });
    expect(root.querySelector('h2')?.textContent).toBe('Your worlds');
    expect(nameField(root).getAttribute('aria-label')).toBe('New world name');
    expect(nameField(root).getAttribute('maxlength')).toBe('40');
    expect(createButton(root).textContent).toBe('Create world');
  });

  it('[lpw-13.3] has an empty alert status line', async () => {
    const { root } = await shown();
    expect(status(root).getAttribute('role')).toBe('alert');
    expect(status(root).textContent).toBe('');
  });

  it('[lpw-13.3] says the shell did not answer when the first list rejects', async () => {
    const { root } = await shown({ list: () => Promise.reject(new Error('ipc gone (test)')) });
    expect(status(root).textContent).toBe(SHELL_SILENT);
    expect(shownIds(root)).toEqual([]);
  });
});

describe('world list: keys', () => {
  it('[lpw-13.3] ArrowDown moves through the worlds, the name field and Create, then wraps', async () => {
    const { root } = await shown();
    worldButton(root, FERN.id).focus();
    for (const expected of [
      worldButton(root, MOSS.id),
      nameField(root),
      createButton(root),
      worldButton(root, FERN.id),
    ]) {
      expect(press('ArrowDown').defaultPrevented).toBe(true);
      expect(document.activeElement).toBe(expected);
    }
  });

  it('[lpw-13.3] ArrowUp moves in the reverse order, wrapping from the first world', async () => {
    const { root } = await shown();
    worldButton(root, FERN.id).focus();
    for (const expected of [
      createButton(root),
      nameField(root),
      worldButton(root, MOSS.id),
      worldButton(root, FERN.id),
    ]) {
      expect(press('ArrowUp').defaultPrevented).toBe(true);
      expect(document.activeElement).toBe(expected);
    }
  });

  it('[lpw-13.3] arrows move between the name field and Create when there is no world', async () => {
    const { root } = await shown({ worlds: [] });
    nameField(root).focus();
    press('ArrowUp');
    expect(document.activeElement).toBe(createButton(root));
    press('ArrowDown');
    expect(document.activeElement).toBe(nameField(root));
  });

  it('[lpw-13.3] Enter on a world opens that world once, its default click prevented', async () => {
    const page = await shown();
    worldButton(page.root, MOSS.id).focus();
    expect(press('Enter').defaultPrevented).toBe(true);
    await settle();
    expect(page.open.mock.calls).toEqual([[MOSS.id]]);
    expect(page.create).not.toHaveBeenCalled();
    expect(page.remove).not.toHaveBeenCalled();
  });

  it('[lpw-13.3] a click on a world opens that world', async () => {
    const page = await shown();
    worldButton(page.root, MOSS.id).click();
    await settle();
    expect(page.open.mock.calls).toEqual([[MOSS.id]]);
  });

  it.each([
    { label: 'the name field', target: nameField },
    { label: 'Create', target: createButton },
  ])('[lpw-13.3] Enter on $label creates a world with the trimmed name, once', async (row) => {
    const page = await shown();
    nameField(page.root).value = '  Dew Point ';
    row.target(page.root).focus();
    expect(press('Enter').defaultPrevented).toBe(true);
    await settle();
    expect(page.create.mock.calls).toEqual([['Dew Point']]);
    expect(page.open).not.toHaveBeenCalled();
  });

  it('[lpw-13.3] a click on Create creates a world with the typed name', async () => {
    const page = await shown();
    ask(page, 'create');
    await settle();
    expect(page.create.mock.calls).toEqual([['Dew Point']]);
  });

  it.each([
    { label: 'a world', target: (root: HTMLElement) => worldButton(root, FERN.id) },
    { label: 'a delete button', target: (root: HTMLElement) => deleteButton(root, FERN.id) },
    { label: 'the name field', target: nameField },
    { label: 'Create', target: createButton },
  ])('[lpw-13.3] Escape on $label closes and asks nothing', async (row) => {
    const page = await shown();
    nameField(page.root).value = 'Dew Point';
    row.target(page.root).focus();
    press('Escape');
    await settle();
    expect(page.close).toHaveBeenCalledTimes(1);
    expectNothingAsked(page);
  });
});

describe('world list: the first focus', () => {
  it('[lpw-13.3] the first world takes the focus from body when the first list arrives', async () => {
    const first = held<WorldSummary[]>();
    const { root } = mount({ list: () => first.promise });
    await settle();
    expect(document.activeElement).toBe(document.body);
    first.resolve([FERN, MOSS]);
    await settle();
    expect(document.activeElement).toBe(worldButton(root, FERN.id));
  });

  it('[lpw-13.3] the first world takes the focus from an empty text field', async () => {
    outside('input');
    const { root } = await shown();
    expect(document.activeElement).toBe(worldButton(root, FERN.id));
  });

  it('[lpw-13.3] the focus stays in another field that already holds text', async () => {
    const field = outside('input', 'ws://127.0.0.1:3000');
    const { root } = await shown();
    expect(shownIds(root)).toEqual([FERN.id, MOSS.id]);
    expect(document.activeElement).toBe(field);
  });

  it('[lpw-13.3] the focus stays in the name field when a name is typed before the list', async () => {
    const first = held<WorldSummary[]>();
    const { root } = mount({ list: () => first.promise });
    nameField(root).focus();
    nameField(root).value = 'Dew';
    first.resolve([FERN, MOSS]);
    await settle();
    expect(shownIds(root)).toEqual([FERN.id, MOSS.id]);
    expect(document.activeElement).toBe(nameField(root));
    expect(nameField(root).value).toBe('Dew');
  });

  it('[lpw-13.3] the focus stays on a button elsewhere on the page', async () => {
    const control = outside('button');
    const { root } = await shown();
    expect(shownIds(root)).toEqual([FERN.id, MOSS.id]);
    expect(document.activeElement).toBe(control);
  });

  it('[lpw-13.3] the focus does not move when there is no world', async () => {
    const field = outside('input');
    const { list } = await shown({ worlds: [] });
    expect(list).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(field);
  });

  it('[lpw-13.3] a later list does not take the focus from the empty name field', async () => {
    const page = await shown({
      worlds: [],
      create: () => Promise.resolve({ ok: false, reason: 'no name (test)' }),
    });
    nameField(page.root).focus();
    page.listing.push(FERN);
    press('Enter');
    await settle();
    expect(shownIds(page.root)).toEqual([FERN.id]);
    expect(document.activeElement).toBe(nameField(page.root));
  });
});

describe('world list: a call in progress and its result', () => {
  it.each([
    { what: 'open', text: `Opening ${FERN.name}${ELLIPSIS}` },
    { what: 'create', text: `Creating Dew Point${ELLIPSIS}` },
    { what: 'remove', text: `Deleting ${FERN.name}${ELLIPSIS}` },
  ] as const)('[lpw-13.3] says what it is doing while $what is pending', async ({ what, text }) => {
    const call = held<OpenWorldResult>();
    const page = await shown(answering(what, () => call.promise));
    ask(page, what);
    await settle();
    expect(status(page.root).textContent).toBe(text);
  });

  it.each([
    'open',
    'create',
    'remove',
  ] as const)('[lpw-13.3] ignores every other action while %s is pending, then accepts again', async (what) => {
    const call = held<OpenWorldResult>();
    const page = await shown(answering(what, () => call.promise));
    const calls = () =>
      page.open.mock.calls.length + page.create.mock.calls.length + page.remove.mock.calls.length;
    ask(page, what);
    await settle();
    expect(calls()).toBe(1);
    ask(page, 'open');
    ask(page, 'create');
    ask(page, 'remove');
    worldButton(page.root, MOSS.id).focus();
    press('Enter');
    press('Delete');
    nameField(page.root).focus();
    press('Enter');
    await settle();
    expect(calls()).toBe(1);

    call.resolve({ ok: false, reason: 'not now (test)' });
    await settle();
    worldButton(page.root, MOSS.id).click();
    await settle();
    expect(calls()).toBe(2);
    expect(page.open.mock.lastCall).toEqual([MOSS.id]);
  });

  it.each([
    'open',
    'create',
    'remove',
  ] as const)('[lpw-13.3] shows the reason %s was refused, and the list read again', async (what) => {
    const reason = `refused <b>${what}</b> (test)`;
    const page = await shown(answering(what, () => Promise.resolve({ ok: false, reason })));
    page.listing.push(BROKEN);
    ask(page, what);
    await settle();
    expect(status(page.root).textContent).toBe(reason);
    expect(page.root.querySelector('b')).toBeNull();
    expect(shownIds(page.root)).toEqual([FERN.id, MOSS.id, BROKEN.id]);
  });

  it.each([
    'open',
    'create',
    'remove',
  ] as const)('[lpw-13.3] says the shell did not answer when %s rejects, and lists again', async (what) => {
    const page = await shown(answering(what, () => Promise.reject(new Error('ipc gone (test)'))));
    page.listing.push(BROKEN);
    ask(page, what);
    await settle();
    expect(status(page.root).textContent).toBe(SHELL_SILENT);
    expect(shownIds(page.root)).toEqual([FERN.id, MOSS.id, BROKEN.id]);
  });

  it("[lpw-13.3] shows the shell's reason when an empty name is refused", async () => {
    const reason = 'a world needs a name (test)';
    const page = await shown({ create: () => Promise.resolve({ ok: false, reason }) });
    nameField(page.root).focus();
    press('Enter');
    await settle();
    expect(status(page.root).textContent).toBe(reason);
  });

  it('[lpw-13.3] shows a created world and clears the status', async () => {
    const page = await shown();
    ask(page, 'create');
    await settle();
    expect(shownIds(page.root)).toEqual([FERN.id, MOSS.id, NEW_ID]);
    expect(worldButton(page.root, NEW_ID).textContent).toBe(`Dew Point ${DOT} never played`);
    expect(status(page.root).textContent).toBe('');
  });

  it('[lpw-13.3] shows the new last-played time after a world was opened', async () => {
    const page = await shown({ worlds: [MOSS] });
    page.open.mockImplementation(() => {
      page.listing.splice(0, 1, { ...MOSS, lastPlayed: 42 });
      return Promise.resolve({ ok: true });
    });
    worldButton(page.root, MOSS.id).click();
    await settle();
    expect(worldButton(page.root, MOSS.id).textContent).toBe(
      `${MOSS.name} ${DOT} last played ${formatTime(42)}`,
    );
    expect(status(page.root).textContent).toBe('');
  });
});

describe('world list: deleting', () => {
  it('[lpw-13.6] the Delete key on a world asks for the removal of that world, once', async () => {
    const page = await shown();
    worldButton(page.root, MOSS.id).focus();
    press('Delete');
    answer('confirm-delete');
    await settle();
    expect(page.remove.mock.calls).toEqual([[MOSS.id]]);
    expect(page.open).not.toHaveBeenCalled();
  });

  it('[lpw-13.6] Enter on a delete button asks for that removal once and opens nothing', async () => {
    const page = await shown();
    deleteButton(page.root, MOSS.id).focus();
    expect(press('Enter').defaultPrevented).toBe(true);
    answer('confirm-delete');
    await settle();
    expect(page.remove.mock.calls).toEqual([[MOSS.id]]);
    expect(page.open).not.toHaveBeenCalled();
  });

  it('[lpw-13.6] a click on a delete button asks for that removal once and opens nothing', async () => {
    const page = await shown();
    deleteButton(page.root, MOSS.id).click();
    answer('confirm-delete');
    await settle();
    expect(page.remove.mock.calls).toEqual([[MOSS.id]]);
    expect(page.open).not.toHaveBeenCalled();
  });

  it('[lpw-13.6] the Delete key in the name field is left to the field', async () => {
    const page = await shown();
    nameField(page.root).focus();
    expect(press('Delete').defaultPrevented).toBe(false);
    await settle();
    expect(topFrame(document)).toBeNull();
    expectNothingAsked(page);
  });

  it('[lpw-13.6] a cancelled removal keeps the row and shows the reason', async () => {
    const page = await shown();
    deleteButton(page.root, MOSS.id).click();
    answer('cancel-delete');
    await settle();
    expect(shownIds(page.root)).toEqual([FERN.id, MOSS.id]);
    expect(status(page.root).textContent).toBe('cancelled');
  });

  it('[lpw-13.6] a removed world leaves the list and the other world stays', async () => {
    const page = await shown();
    deleteButton(page.root, FERN.id).click();
    answer('confirm-delete');
    await settle();
    expect(shownIds(page.root)).toEqual([MOSS.id]);
    expect(deleteButton(page.root, FERN.id)).toBeNull();
    expect(status(page.root).textContent).toBe('');
  });
});

describe('world list: the question before a removal', () => {
  /** Each way to ask for a removal: the control it starts from, and the press. */
  const WAYS = [
    {
      way: 'a click on Delete',
      from: deleteButton,
      go: () => (document.activeElement as HTMLElement).click(),
    },
    { way: 'Enter on Delete', from: deleteButton, go: () => press('Enter') },
    { way: 'the Delete key on a world', from: worldButton, go: () => press('Delete') },
  ] as const;

  it.each(
    WAYS,
  )('$way asks about that world first, with the focus on Cancel [rb-198.1]', async (row) => {
    const page = await shown();
    row.from(page.root, MOSS.id).focus();
    row.go();
    await settle();
    const question = topFrame(document)!;
    expect(question.querySelector('h2')?.textContent).toContain(MOSS.name);
    expect((document.activeElement as HTMLElement).dataset.action).toBe('cancel-delete');
    expect(question.contains(document.activeElement)).toBe(true);
    expectNothingAsked(page);
  });

  it.each([
    { world: FERN, played: `It was last played ${formatTime(1_766_400_000_000)}.` },
    { world: { ...FERN, lastPlayed: 0 }, played: `It was last played ${formatTime(0)}.` },
    { world: MOSS, played: 'It has never been played.' },
  ])('names the world, its id and what is lost: $played [rb-198.1]', async ({ world, played }) => {
    const page = await shown({ worlds: [world] });
    deleteButton(page.root, world.id).click();
    const question = topFrame(document)!;
    expect(question.querySelector('h2')?.textContent).toBe(`Delete the world "${world.name}"?`);
    expect(question.querySelector('p')?.textContent).toBe(
      `${played} Its saved game is removed from this computer and cannot be brought back. (World ${world.id})`,
    );
    expect(Array.from(question.querySelectorAll('button')).map((b) => b.textContent)).toEqual([
      'Cancel',
      'Delete',
    ]);
  });

  it('confirming removes the world asked about after the list has changed [rb-198.2]', async () => {
    const again = held<WorldSummary[]>();
    const page = await shown({
      worlds: [FERN, MOSS, BROKEN],
      open: () => Promise.resolve({ ok: false, reason: 'not now (test)' }),
    });
    page.list.mockImplementationOnce(() => again.promise);
    worldButton(page.root, FERN.id).click();
    await settle();
    deleteButton(page.root, MOSS.id).click();
    again.resolve([MOSS, BROKEN, FERN]);
    await settle();
    expect(shownIds(page.root)).toEqual([MOSS.id, BROKEN.id, FERN.id]);
    answer('confirm-delete');
    await settle();
    expect(page.remove.mock.calls).toEqual([[MOSS.id]]);
  });

  it.each(
    WAYS.flatMap((row) => [
      { ...row, end: 'Cancel', cancel: () => answer('cancel-delete') },
      { ...row, end: 'Escape', cancel: () => press('Escape') },
    ]),
  )('$end after $way removes nothing and gives the focus back [rb-198.3]', async (row) => {
    const page = await shown();
    const origin = row.from(page.root, MOSS.id);
    origin.focus();
    row.go();
    expect(topFrame(document)).not.toBeNull();
    row.cancel();
    await settle();
    expect(topFrame(document)).toBeNull();
    expectNothingAsked(page);
    expect(page.close).not.toHaveBeenCalled();
    expect(status(page.root).textContent).toBe('cancelled');
    expect(document.activeElement).toBe(origin);
  });

  it.each(WAYS)('$way asks nothing while a call is pending [rb-198.4]', async (row) => {
    const call = held<OpenWorldResult>();
    const page = await shown({ open: () => call.promise });
    ask(page, 'open');
    await settle();
    row.from(page.root, MOSS.id).focus();
    row.go();
    await settle();
    expect(topFrame(document)).toBeNull();

    call.resolve({ ok: true });
    await settle();
    expect(topFrame(document)).toBeNull();
    row.from(page.root, MOSS.id).focus();
    row.go();
    expect(topFrame(document)).not.toBeNull();
  });
});

describe('world list: when the first list is in', () => {
  it('`listed` resolves once the worlds are shown and the first has the focus [rb-198.5]', async () => {
    const first = held<WorldSummary[]>();
    const { root, mounted } = mount({ list: () => first.promise });
    let focusedThen: Element | null = null;
    const listed = mounted.listed.then(() => {
      focusedThen = document.activeElement;
    });
    await settle();
    expect(focusedThen).toBeNull();
    first.resolve([FERN, MOSS]);
    await listed;
    expect(focusedThen).toBe(worldButton(root, FERN.id));
  });

  it('`listed` resolves when the first list is refused [rb-198.5]', async () => {
    const { root, mounted } = mount({ list: () => Promise.reject(new Error('ipc gone (test)')) });
    await mounted.listed;
    expect(status(root).textContent).toBe(SHELL_SILENT);
  });
});

describe('world list: the focus after the list is read again', () => {
  const refuse: Answer = () => Promise.resolve({ ok: false, reason: 'not now (test)' });

  /** The focus is on `control`, and `control` is on the page. */
  function expectFocusOn(control: HTMLElement): void {
    expect(document.activeElement).toBe(control);
    expect(control.isConnected).toBe(true);
  }

  // A world listed before it moves the focused one down, so its old position is not enough.
  it("[lpw-13.3] stays on a world's button when that world is still listed", async () => {
    const page = await shown({ open: refuse });
    worldButton(page.root, MOSS.id).focus();
    page.listing.unshift(BROKEN);
    press('Enter');
    await settle();
    expect(shownIds(page.root)).toEqual([BROKEN.id, FERN.id, MOSS.id]);
    expectFocusOn(worldButton(page.root, MOSS.id));
  });

  it("[lpw-13.3] stays on a world's delete button when that world is still listed", async () => {
    const page = await shown({ remove: refuse });
    deleteButton(page.root, MOSS.id).focus();
    page.listing.unshift(BROKEN);
    press('Enter');
    answer('confirm-delete');
    await settle();
    expect(shownIds(page.root)).toEqual([BROKEN.id, FERN.id, MOSS.id]);
    expectFocusOn(deleteButton(page.root, MOSS.id));
  });

  it.each([
    { label: "the removed world's button", target: worldButton, key: 'Delete' },
    { label: "the removed world's delete button", target: deleteButton, key: 'Enter' },
  ])('[lpw-13.3] goes from $label to the world now in its place', async ({ target, key }) => {
    const page = await shown({ worlds: [FERN, MOSS, BROKEN] });
    target(page.root, MOSS.id).focus();
    press(key);
    answer('confirm-delete');
    await settle();
    expect(shownIds(page.root)).toEqual([FERN.id, BROKEN.id]);
    expectFocusOn(worldButton(page.root, BROKEN.id));
  });

  it('[lpw-13.3] goes to the new last world when the last world is removed', async () => {
    const page = await shown({ worlds: [FERN, MOSS, BROKEN] });
    worldButton(page.root, BROKEN.id).focus();
    press('Delete');
    answer('confirm-delete');
    await settle();
    expect(shownIds(page.root)).toEqual([FERN.id, MOSS.id]);
    expectFocusOn(worldButton(page.root, MOSS.id));
  });

  it('[lpw-13.3] goes to the name field when the only world is removed', async () => {
    const page = await shown({ worlds: [FERN] });
    worldButton(page.root, FERN.id).focus();
    press('Delete');
    answer('confirm-delete');
    await settle();
    expect(shownIds(page.root)).toEqual([]);
    expectFocusOn(nameField(page.root));
  });

  it.each([
    { label: 'the name field holding text', target: nameField },
    { label: 'Create', target: createButton },
  ])('[lpw-13.3] does not move from $label', async ({ target }) => {
    const page = await shown({ create: refuse });
    nameField(page.root).value = 'Dew Point';
    target(page.root).focus();
    page.listing.push(BROKEN);
    press('Enter');
    await settle();
    expect(shownIds(page.root)).toEqual([FERN.id, MOSS.id, BROKEN.id]);
    expectFocusOn(target(page.root));
  });
});

describe('world list: closing while a call is in progress', () => {
  const ACTIONS = ['open', 'create', 'remove'] as const;
  const RESULTS: readonly { result: string; answer: () => Promise<OpenWorldResult> }[] = [
    { result: 'succeeds', answer: () => Promise.resolve({ ok: true }) },
    { result: 'is refused', answer: () => Promise.resolve({ ok: false, reason: 'no (test)' }) },
    { result: 'rejects', answer: () => Promise.reject(new Error('ipc gone (test)')) },
  ];

  it.each(
    ACTIONS.flatMap((what) => RESULTS.map((row) => ({ what, ...row }))),
  )('[lpw-13.3] is busy from the call to $what until it $result', async ({ what, answer }) => {
    const gate = held<void>();
    const page = await shown(answering(what, () => gate.promise.then(answer)));
    expect(page.mounted.busy()).toBe(false);
    ask(page, what);
    // A removal is called for once the question's answer has arrived.
    if (what === 'remove') await settle();
    expect(page.mounted.busy()).toBe(true);
    await settle();
    expect(page.mounted.busy()).toBe(true);
    gate.resolve();
    await settle();
    expect(page.mounted.busy()).toBe(false);
  });

  it.each(
    ACTIONS,
  )('[lpw-13.3] Escape closes only once the call to %s has settled', async (what) => {
    const call = held<OpenWorldResult>();
    const page = await shown(answering(what, () => call.promise));
    ask(page, what);
    await settle();
    const controls = [
      worldButton(page.root, FERN.id),
      nameField(page.root),
      createButton(page.root),
    ];
    for (const control of controls) {
      control.focus();
      expect(document.activeElement).toBe(control);
      press('Escape');
      expect(page.close).not.toHaveBeenCalled();
    }

    call.resolve({ ok: false, reason: 'not now (test)' });
    await settle();
    expect(page.close).not.toHaveBeenCalled();
    worldButton(page.root, FERN.id).focus();
    press('Escape');
    expect(page.close).toHaveBeenCalledTimes(1);
  });
});

describe('world list: the way to the friends settings', () => {
  const friendsButton = (root: HTMLElement, id: string): HTMLButtonElement | null =>
    root.querySelector<HTMLButtonElement>(`[data-world-list] button[data-friends="${id}"]`);

  /** Mounted with a `friends` function that records the worlds it is given. */
  async function withFriends(worlds: readonly WorldSummary[] = [FERN, MOSS]) {
    const friends = vi.fn((_world: WorldSummary): void => undefined);
    return { friends, ...(await shown({ worlds, friends })) };
  }

  it('[lpw-14.1] gives each readable world a Friends button, and an unreadable one none', async () => {
    const { root } = await withFriends([FERN, BROKEN, MOSS]);
    expect(friendsButton(root, FERN.id)?.textContent).toBe(`Friends${ELLIPSIS}`);
    expect(friendsButton(root, MOSS.id)?.textContent).toBe(`Friends${ELLIPSIS}`);
    expect(friendsButton(root, BROKEN.id)).toBeNull();
  });

  it('[lpw-14.1] a click on Friends hands over that world and asks the shell nothing', async () => {
    const page = await withFriends();
    friendsButton(page.root, MOSS.id)!.click();
    await settle();
    expect(page.friends.mock.calls).toEqual([[MOSS]]);
    expectNothingAsked(page);
    expect(page.list).toHaveBeenCalledTimes(1);
  });

  it('[lpw-14.1] Enter on Friends hands over that world once, its default click prevented', async () => {
    const page = await withFriends();
    friendsButton(page.root, MOSS.id)!.focus();
    expect(press('Enter').defaultPrevented).toBe(true);
    await settle();
    expect(page.friends.mock.calls).toEqual([[MOSS]]);
    expectNothingAsked(page);
  });

  it('[lpw-14.1] the arrow keys pass over the Friends buttons, which Tab reaches', async () => {
    const { root } = await withFriends();
    for (const world of [FERN, MOSS]) {
      expect(friendsButton(root, world.id)).not.toBeNull();
      expect(friendsButton(root, world.id)?.getAttribute('tabindex')).not.toBe('-1');
    }
    const order = [
      worldButton(root, FERN.id),
      worldButton(root, MOSS.id),
      nameField(root),
      createButton(root),
    ];
    order[0]!.focus();
    for (const expected of [...order.slice(1), order[0]]) {
      press('ArrowDown');
      expect(document.activeElement).toBe(expected);
    }
    for (const expected of [...order].reverse()) {
      press('ArrowUp');
      expect(document.activeElement).toBe(expected);
    }
  });

  it('[lpw-14.1] each row holds only its two buttons when there is no friends function', async () => {
    const { root } = await shown();
    const rows = Array.from(root.querySelectorAll('[data-world-row]'));
    expect(rows.map((row) => Array.from(row.querySelectorAll('button')))).toEqual(
      [FERN, MOSS].map((world) => [worldButton(root, world.id), deleteButton(root, world.id)]),
    );
  });
});
