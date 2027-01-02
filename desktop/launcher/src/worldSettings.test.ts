// @vitest-environment happy-dom
// The launcher's friends panel: who may join is chosen before anything opens, one request at a
// time, the invite while the world is open to friends, and the settings again once it is closed.
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  FriendsBridge,
  FriendsRequest,
  FriendsResult,
  FriendsStatus,
  TelemetryResult,
} from './bridge';
import { mountWorldSettings } from './worldSettings';

const WORLD = { id: '00000000000000a1', name: 'Fern Hollow' };
const ADDRESS = '192.0.2.10';
const OTHER_ADDRESS = '198.51.100.20';
const TYPED = 'three green frogs';
const INVITE = JSON.stringify({
  uri: `wss://${ADDRESS}:24000`,
  db: `world-${WORLD.id}`,
  fingerprint: 'a1b2c3d4'.repeat(8),
});

const CHOOSE_FIRST = 'choose who may join first: Open or Password';
const PASSWORD_NEEDED = 'give the world a password of at least 8 characters';
const SHELL_SILENT = 'the shell did not answer';
const BAD_CERTIFICATE =
  "this world cannot be opened to friends: the world's certificate key cannot be used: it is not a key";

/** A world whose host has not chosen a rule yet. */
const UNCHOSEN: FriendsStatus = {
  access: null,
  passwordSet: false,
  addresses: [ADDRESS, OTHER_ADDRESS],
  open: null,
};
const PASSWORD_KEPT: FriendsStatus = { ...UNCHOSEN, access: 'password', passwordSet: true };
const OPENED: FriendsStatus = { ...PASSWORD_KEPT, open: { address: ADDRESS, invite: INVITE } };

const answered = (status: FriendsStatus): Promise<FriendsResult> =>
  Promise.resolve({ ok: true, status });
const refused = (reason: string): Promise<FriendsResult> => Promise.resolve({ ok: false, reason });
const gone = (): Promise<never> => Promise.reject(new Error('ipc gone (test)'));

/** The world the shell says is being played. */
type Hosted = Awaited<ReturnType<FriendsBridge['hosted']>>;

interface MountOptions {
  readonly settings?: FriendsStatus;
  /** The world being played, asked at each call; left out, there is none. */
  readonly hosted?: () => Promise<Hosted>;
  readonly showGame?: () => Promise<void>;
  readonly status?: () => Promise<FriendsResult>;
  readonly open?: () => Promise<FriendsResult>;
  readonly close?: () => Promise<FriendsResult>;
  readonly copyInvite?: () => Promise<boolean>;
  readonly back?: () => void;
  readonly telemetry?: (on?: boolean) => Promise<TelemetryResult>;
}

/** Drain the microtask queue so a settled bridge answer has been applied. */
async function settle(): Promise<void> {
  for (let i = 0; i < 30; i += 1) await Promise.resolve();
}

/** Mounted over a fake shell, with the first status on the page. */
async function shown(options: MountOptions = {}) {
  const hosted = vi.fn(
    (): Promise<Hosted> =>
      options.hosted === undefined ? Promise.resolve(null) : options.hosted(),
  );
  const status = vi.fn(
    (_id: string): Promise<FriendsResult> =>
      options.status === undefined ? answered(options.settings ?? UNCHOSEN) : options.status(),
  );
  const open = vi.fn(
    (_id: string, _request: FriendsRequest): Promise<FriendsResult> =>
      options.open === undefined ? answered(OPENED) : options.open(),
  );
  const close = vi.fn(options.close ?? (() => answered(PASSWORD_KEPT)));
  const copyInvite = vi.fn(options.copyInvite ?? (() => Promise.resolve(true)));
  const showGame = vi.fn(options.showGame ?? (() => Promise.resolve()));
  const friends: FriendsBridge = { hosted, status, open, close, copyInvite, showGame };
  const root = document.createElement('div');
  document.body.appendChild(root);
  const mounted = mountWorldSettings(root, {
    friends,
    world: WORLD,
    ...(options.back === undefined ? {} : { back: options.back }),
    ...(options.telemetry === undefined ? {} : { telemetry: options.telemetry }),
  });
  await settle();
  return { root, mounted, hosted, status, open, close, copyInvite, showGame };
}

type Action = 'open-friends' | 'copy-invite' | 'close-friends' | 'back' | 'show-game';

const action = (root: HTMLElement, name: Action): HTMLButtonElement | null =>
  root.querySelector<HTMLButtonElement>(`button[data-action="${name}"]`);

const radio = (root: HTMLElement, value: 'open' | 'password'): HTMLInputElement =>
  root.querySelector<HTMLInputElement>(`input[type="radio"][name="access"][value="${value}"]`)!;

const passwordField = (root: HTMLElement): HTMLInputElement =>
  root.querySelector<HTMLInputElement>('input[data-password]')!;

const addressSelect = (root: HTMLElement): HTMLSelectElement =>
  root.querySelector<HTMLSelectElement>('select[data-address]')!;

const invite = (root: HTMLElement): HTMLTextAreaElement | null =>
  root.querySelector<HTMLTextAreaElement>('textarea[data-invite]');

const statusLine = (root: HTMLElement): HTMLElement =>
  root.querySelector<HTMLElement>('p[data-friends-status]')!;

function changed(control: HTMLElement): void {
  control.dispatchEvent(new Event('input', { bubbles: true }));
  control.dispatchEvent(new Event('change', { bubbles: true }));
}

function chooseAddress(root: HTMLElement, address: string): void {
  addressSelect(root).value = address;
  changed(addressSelect(root));
}

function typePassword(root: HTMLElement, text: string): void {
  passwordField(root).value = text;
  changed(passwordField(root));
}

async function pressed(root: HTMLElement, name: Action): Promise<void> {
  action(root, name)!.click();
  await settle();
}

afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('world settings: choosing who may join', () => {
  it('[lpw-14.1] asks for the status of its own world and checks no rule before a choice', async () => {
    const { root, status } = await shown();
    expect(status.mock.calls).toEqual([[WORLD.id]]);
    expect(radio(root, 'open').checked).toBe(false);
    expect(radio(root, 'password').checked).toBe(false);
  });

  it('[lpw-14.1] opening with no rule chosen calls nothing and asks for the choice', async () => {
    const page = await shown();
    page.hosted.mockClear();
    await pressed(page.root, 'open-friends');
    expect(statusLine(page.root).textContent).toBe(CHOOSE_FIRST);
    expect(statusLine(page.root).getAttribute('role')).toBe('alert');
    expect(page.status).toHaveBeenCalledTimes(1);
    for (const call of [page.hosted, page.open, page.close, page.copyInvite]) {
      expect(call).not.toHaveBeenCalled();
    }
  });

  it('[lpw-14.1] sends Open and the chosen address once, with no password', async () => {
    const { root, open } = await shown();
    radio(root, 'open').click();
    chooseAddress(root, OTHER_ADDRESS);
    await pressed(root, 'open-friends');
    expect(open.mock.calls).toStrictEqual([[WORLD.id, { access: 'open', address: OTHER_ADDRESS }]]);
  });

  it('[lpw-14.1] offers one option for each address of the status', async () => {
    const { root } = await shown();
    expect(Array.from(addressSelect(root).options).map((option) => option.value)).toEqual([
      ADDRESS,
      OTHER_ADDRESS,
    ]);
  });

  it.each([
    'open',
    'password',
  ] as const)('[lpw-14.1] checks the stored choice %s', async (access) => {
    const { root } = await shown({ settings: { ...PASSWORD_KEPT, access } });
    expect(radio(root, 'open').checked).toBe(access === 'open');
    expect(radio(root, 'password').checked).toBe(access === 'password');
  });

  it('[lpw-14.1] an empty field sends no password when the world has one', async () => {
    const { root, open } = await shown({ settings: PASSWORD_KEPT });
    chooseAddress(root, ADDRESS);
    await pressed(root, 'open-friends');
    expect(open.mock.calls).toStrictEqual([[WORLD.id, { access: 'password', address: ADDRESS }]]);
  });

  it('[lpw-14.1] sends a typed password', async () => {
    const { root, open } = await shown({ settings: PASSWORD_KEPT });
    chooseAddress(root, ADDRESS);
    typePassword(root, TYPED);
    await pressed(root, 'open-friends');
    expect(open.mock.calls).toEqual([
      [WORLD.id, { access: 'password', address: ADDRESS, password: TYPED }],
    ]);
  });

  it('[lpw-14.1] Password with an empty field and none kept calls nothing and asks for one', async () => {
    const { root, open } = await shown();
    radio(root, 'password').click();
    await pressed(root, 'open-friends');
    expect(statusLine(root).textContent).toBe(PASSWORD_NEEDED);
    expect(open).not.toHaveBeenCalled();
  });

  it('[lpw-14.1] hides what is typed in the password field', async () => {
    const { root } = await shown();
    expect(passwordField(root).type).toBe('password');
  });
});

describe('world settings: Back', () => {
  it('[lpw-14.1] Back calls the function it was given', async () => {
    const back = vi.fn((): void => undefined);
    const { root } = await shown({ back });
    await pressed(root, 'back');
    expect(back).toHaveBeenCalledTimes(1);
  });

  it('[lpw-14.1] has no Back button when it was given no way back', async () => {
    const { root } = await shown();
    expect(action(root, 'open-friends')).not.toBeNull();
    expect(action(root, 'back')).toBeNull();
  });
});

describe('world settings: open to friends', () => {
  function expectInviteShown(root: HTMLElement): void {
    expect(invite(root)?.value).toBe(INVITE);
    expect(invite(root)?.readOnly).toBe(true);
    expect(action(root, 'open-friends')).toBeNull();
  }

  it('[lpw-14.5] shows the read-only invite in place of the open button once opened', async () => {
    const { root } = await shown({ settings: PASSWORD_KEPT });
    expect(invite(root)).toBeNull();
    await pressed(root, 'open-friends');
    expectInviteShown(root);
  });

  it('[lpw-14.5] shows the invite at once for a world that is already open', async () => {
    const { root, open } = await shown({ settings: OPENED });
    expectInviteShown(root);
    expect(open).not.toHaveBeenCalled();
  });

  it('[lpw-14.5] Copy invite asks the shell to copy it', async () => {
    const { root, copyInvite } = await shown({ settings: OPENED });
    await pressed(root, 'copy-invite');
    expect(copyInvite).toHaveBeenCalledTimes(1);
  });

  it('[lpw-14.4] closing calls the shell once and shows the settings with the stored choice', async () => {
    const { root, close } = await shown({ settings: OPENED });
    await pressed(root, 'close-friends');
    expect(close).toHaveBeenCalledTimes(1);
    expect(invite(root)).toBeNull();
    expect(action(root, 'open-friends')).not.toBeNull();
    expect(radio(root, 'password').checked).toBe(true);
    expect(radio(root, 'open').checked).toBe(false);
  });

  it('[lpw-14.4] says why the shell refused to close', async () => {
    const reason = 'refused (test)';
    const { root } = await shown({ settings: OPENED, close: () => refused(reason) });
    await pressed(root, 'close-friends');
    expect(statusLine(root).textContent).toBe(reason);
  });
});

describe('world settings: refusals', () => {
  it('[lpw-14.9] shows why the world cannot be opened, keeping the settings and no invite', async () => {
    const { root } = await shown({ settings: PASSWORD_KEPT, open: () => refused(BAD_CERTIFICATE) });
    await pressed(root, 'open-friends');
    expect(statusLine(root).textContent).toBe(BAD_CERTIFICATE);
    expect(action(root, 'open-friends')).not.toBeNull();
    expect(radio(root, 'password').checked).toBe(true);
    expect(invite(root)).toBeNull();
  });

  it('[lpw-14.9] writes a reason holding markup as text, creating no element', async () => {
    const reason = 'refused <b>x</b> (test)';
    const { root } = await shown({ settings: PASSWORD_KEPT, open: () => refused(reason) });
    await pressed(root, 'open-friends');
    expect(statusLine(root).textContent).toBe(reason);
    expect(root.querySelector('b')).toBeNull();
  });

  it('[lpw-14.9] shows why the first status was refused', async () => {
    const reason = 'no such world';
    const { root } = await shown({ status: () => refused(reason) });
    expect(statusLine(root).textContent).toBe(reason);
  });

  it('[lpw-14.9] says the shell did not answer when the first status rejects', async () => {
    const { root } = await shown({ status: gone });
    expect(statusLine(root).textContent).toBe(SHELL_SILENT);
  });

  const REJECTIONS: readonly { name: Action; options: MountOptions }[] = [
    { name: 'open-friends', options: { settings: PASSWORD_KEPT, open: gone } },
    { name: 'close-friends', options: { settings: OPENED, close: gone } },
    { name: 'copy-invite', options: { settings: OPENED, copyInvite: gone } },
  ];
  it.each(
    REJECTIONS,
  )('[lpw-14.9] says the shell did not answer when the call of $name rejects', async (row) => {
    const { root } = await shown(row.options);
    await pressed(root, row.name);
    expect(statusLine(root).textContent).toBe(SHELL_SILENT);
  });
});

describe('world settings: one call at a time', () => {
  it('[lpw-14.1] ignores a second press while opening, then accepts again', async () => {
    let release: (result: FriendsResult) => void = () => undefined;
    const { root, mounted, open } = await shown({
      settings: PASSWORD_KEPT,
      open: () =>
        new Promise<FriendsResult>((resolve) => {
          release = resolve;
        }),
    });
    expect(mounted.busy()).toBe(false);
    action(root, 'open-friends')!.click();
    expect(mounted.busy()).toBe(true);
    action(root, 'open-friends')?.click();
    await settle();
    action(root, 'open-friends')?.click();
    expect(open).toHaveBeenCalledTimes(1);
    expect(mounted.busy()).toBe(true);

    release({ ok: false, reason: 'not now (test)' });
    await settle();
    expect(mounted.busy()).toBe(false);
    await pressed(root, 'open-friends');
    expect(open).toHaveBeenCalledTimes(2);
  });

  it('[lpw-14.1] is not busy after a call that rejected', async () => {
    const { root, mounted } = await shown({ settings: PASSWORD_KEPT, open: gone });
    action(root, 'open-friends')!.click();
    expect(mounted.busy()).toBe(true);
    await settle();
    expect(mounted.busy()).toBe(false);
  });
});

describe('world settings: back to the game', () => {
  const POLL_MS = 500;
  const playing = (): Promise<Hosted> => Promise.resolve(WORLD);

  /** Whether the panel's one button back to the game is shown. */
  function offered(root: HTMLElement): boolean {
    expect(root.querySelectorAll('button[data-action="show-game"]')).toHaveLength(1);
    return !action(root, 'show-game')!.hasAttribute('hidden');
  }

  /** An opening that waits for `release`. */
  function pendingOpen() {
    let release: (result: FriendsResult) => void = () => undefined;
    const open = (): Promise<FriendsResult> =>
      new Promise<FriendsResult>((resolve) => {
        release = resolve;
      });
    return { open, release: (result: FriendsResult): void => release(result) };
  }

  it.each([
    {
      label: 'its world is played, closed to friends',
      world: { ...WORLD, name: 'Renamed (test)' },
      settings: UNCHOSEN,
      expected: true,
    },
    {
      label: 'its world is played, open to friends',
      world: WORLD,
      settings: OPENED,
      expected: true,
    },
    { label: 'no world is played', world: null, settings: UNCHOSEN, expected: false },
    {
      label: 'another world of that name is played',
      world: { ...WORLD, id: '00000000000000b2' },
      settings: UNCHOSEN,
      expected: false,
    },
  ])('the button is shown: $expected, when $label [rb-197.3]', async ({
    world,
    settings,
    expected,
  }) => {
    const { root } = await shown({ settings, hosted: () => Promise.resolve(world) });
    expect(offered(root)).toBe(expected);
    expect(action(root, 'show-game')!.textContent).toBe('Back to the game');
  });

  it('the button is hidden until the shell first answers that this world is played [rb-197.3]', async () => {
    let answer: (played: Hosted) => void = () => undefined;
    const firstAnswer = new Promise<Hosted>((resolve) => {
      answer = resolve;
    });
    const { root, hosted } = await shown({ hosted: () => firstAnswer });
    expect(hosted).toHaveBeenCalled();
    expect(offered(root)).toBe(false);
    answer(WORLD);
    await settle();
    expect(offered(root)).toBe(true);
  });

  it.each([
    { label: 'settings', settings: UNCHOSEN },
    { label: 'invite', settings: OPENED },
  ])('the button stands between the $label and the telemetry section [rb-197.3]', async ({
    settings,
  }) => {
    const { root } = await shown({
      settings,
      hosted: playing,
      telemetry: () => Promise.resolve({ ok: true, on: false }),
    });
    const parts = ['[data-friends-body]', '[data-action="show-game"]', 'section[data-telemetry]'];
    const found = Array.from(root.querySelectorAll(parts.join(', ')));
    expect(found.map((el) => parts.find((part) => el.matches(part)))).toEqual(parts);
    expect(found[0].contains(found[1])).toBe(false);
  });

  const CALLS: { label: string; name: Action; options: MountOptions }[] = [
    { label: 'answered', name: 'open-friends', options: { settings: PASSWORD_KEPT } },
    {
      label: 'refused',
      name: 'open-friends',
      options: { settings: PASSWORD_KEPT, open: () => refused('x') },
    },
    { label: 'rejected', name: 'open-friends', options: { settings: PASSWORD_KEPT, open: gone } },
    { label: 'answered', name: 'close-friends', options: { settings: OPENED } },
    {
      label: 'refused',
      name: 'close-friends',
      options: { settings: OPENED, close: () => refused('x') },
    },
    { label: 'rejected', name: 'close-friends', options: { settings: OPENED, close: gone } },
  ];
  it.each(CALLS)('the button follows the world played after $name is $label [rb-197.3]', async ({
    name,
    options,
  }) => {
    // An opening may have started the world, and a closing may find it gone.
    const before = name === 'open-friends' ? null : WORLD;
    let now: Hosted = before;
    const { root } = await shown({ ...options, hosted: () => Promise.resolve(now) });
    expect(offered(root)).toBe(before !== null);
    now = before === null ? WORLD : null;
    await pressed(root, name);
    expect(offered(root)).toBe(before === null);
  });

  it('the button appears within 500 ms of the world starting, while it still opens [rb-197.3]', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    let now: Hosted = null;
    const { open } = pendingOpen();
    const { root } = await shown({
      settings: PASSWORD_KEPT,
      open,
      hosted: () => Promise.resolve(now),
    });
    await pressed(root, 'open-friends');
    // The first look finds no world yet.
    vi.advanceTimersByTime(POLL_MS);
    await settle();
    expect(offered(root)).toBe(false);
    now = WORLD;
    vi.advanceTimersByTime(POLL_MS);
    await settle();
    expect(offered(root)).toBe(true);
  });

  it('the shell is asked every 500 ms while an opening is pending and not after it [rb-197.3]', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const opening = pendingOpen();
    const { root, hosted } = await shown({ settings: PASSWORD_KEPT, open: opening.open });
    await pressed(root, 'open-friends');
    hosted.mockClear();
    vi.advanceTimersByTime(POLL_MS - 1);
    expect(hosted).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(hosted).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(POLL_MS);
    expect(hosted).toHaveBeenCalledTimes(2);
    opening.release({ ok: true, status: OPENED });
    await settle();
    expect(hosted, 'once it has opened').toHaveBeenCalledTimes(3);
    vi.advanceTimersByTime(10 * POLL_MS);
    expect(hosted, 'later').toHaveBeenCalledTimes(3);
  });

  it.each([
    { label: 'shown', first: WORLD },
    { label: 'hidden', first: null },
  ])('a $label button stays so when the shell does not say what is played [rb-197.3]', async ({
    label,
    first,
  }) => {
    let answers = true;
    const { root, hosted } = await shown({
      settings: PASSWORD_KEPT,
      hosted: () => (answers ? Promise.resolve(first) : gone()),
    });
    answers = false;
    hosted.mockClear();
    await pressed(root, 'open-friends');
    expect(hosted).toHaveBeenCalled();
    expect(offered(root)).toBe(label === 'shown');
  });

  it('a press asks for the game alone, is no pending call and keeps the invite [rb-197.3]', async () => {
    const page = await shown({
      settings: OPENED,
      hosted: playing,
      showGame: () => new Promise<void>(() => undefined),
    });
    const others = [page.hosted, page.status, page.open, page.close, page.copyInvite];
    for (const call of others) call.mockClear();
    action(page.root, 'show-game')!.click();
    expect(page.showGame.mock.calls).toStrictEqual([[]]);
    expect(page.mounted.busy()).toBe(false);
    await settle();
    for (const call of others) expect(call).not.toHaveBeenCalled();
    expect(invite(page.root)?.value).toBe(INVITE);
  });

  it('a press shows the game at once while an opening is pending [rb-197.3]', async () => {
    const opening = pendingOpen();
    const { root, mounted, showGame } = await shown({
      settings: PASSWORD_KEPT,
      hosted: playing,
      open: opening.open,
    });
    await pressed(root, 'open-friends');
    action(root, 'show-game')!.click();
    expect(showGame).toHaveBeenCalledTimes(1);
    await settle();
    expect(mounted.busy()).toBe(true);
    opening.release({ ok: true, status: OPENED });
    await settle();
    expect(invite(root)?.value).toBe(INVITE);
  });

  it('a press says so when the shell did not answer [rb-197.3]', async () => {
    const { root } = await shown({ hosted: playing, showGame: gone });
    await pressed(root, 'show-game');
    expect(statusLine(root).textContent).toBe(SHELL_SILENT);
  });
});

describe('world settings: telemetry', () => {
  const REASON = 'not now (test)';
  const notNow = (): Promise<TelemetryResult> => Promise.resolve({ ok: false, reason: REASON });

  interface HeldAnswer {
    readonly promise: Promise<TelemetryResult>;
    answer(result: TelemetryResult): void;
  }

  function heldAnswer(): HeldAnswer {
    let answer: (result: TelemetryResult) => void = () => undefined;
    const promise = new Promise<TelemetryResult>((resolve) => {
      answer = resolve;
    });
    return { promise, answer };
  }

  /** A shell that keeps the world's setting and answers with it; `sets` answers each set instead,
   *  in turn, while there are any. */
  function telemetryShell(stored: boolean, ...sets: (() => Promise<TelemetryResult>)[]) {
    let held = stored;
    return vi.fn((on?: boolean): Promise<TelemetryResult> => {
      const instead = on === undefined ? undefined : sets.shift();
      if (instead !== undefined) return instead();
      held = on ?? held;
      return Promise.resolve({ ok: true, on: held });
    });
  }

  const setsOf = (telemetry: ReturnType<typeof telemetryShell>): unknown[][] =>
    telemetry.mock.calls.filter((call) => call.length > 0);

  const toggle = (root: HTMLElement): HTMLInputElement =>
    root.querySelector<HTMLInputElement>(
      'section[data-telemetry] label input[type="checkbox"][data-telemetry-toggle]',
    )!;

  const note = (root: HTMLElement): HTMLElement =>
    root.querySelector<HTMLElement>('section[data-telemetry] p[data-telemetry-note]')!;

  const shownBox = (root: HTMLElement): { checked: boolean; disabled: boolean } => ({
    checked: toggle(root).checked,
    disabled: toggle(root).disabled,
  });

  it('[lpw-16.3] has no telemetry section in a shell that offers no setting', async () => {
    const { root } = await shown();
    expect(action(root, 'open-friends')).not.toBeNull();
    expect(root.querySelector('[data-telemetry]')).toBeNull();
    expect(root.querySelector('[data-telemetry-toggle]')).toBeNull();
    expect(root.querySelector('[data-telemetry-note]')).toBeNull();
  });

  it('[lpw-16.3] the box is unchecked and disabled until the shell says what is stored', async () => {
    const reading = heldAnswer();
    const { root } = await shown({ telemetry: () => reading.promise });
    expect(shownBox(root)).toEqual({ checked: false, disabled: true });
    reading.answer({ ok: true, on: true });
    await settle();
    expect(shownBox(root)).toEqual({ checked: true, disabled: false });
  });

  it.each([true, false])('[lpw-16.3] shows the stored setting %s', async (on) => {
    const { root } = await shown({ telemetry: telemetryShell(on) });
    expect(shownBox(root)).toEqual({ checked: on, disabled: false });
  });

  it('[lpw-16.3] says a change takes effect the next time the world is opened', async () => {
    const { root } = await shown({ telemetry: telemetryShell(false) });
    expect(note(root).textContent).toContain('next time');
  });

  it.each([
    { label: 'refused', read: notNow, why: REASON },
    { label: 'not answered', read: gone, why: SHELL_SILENT },
  ])('[lpw-16.3] a read that is $label leaves the box disabled and says why', async ({
    read,
    why,
  }) => {
    const { root } = await shown({ telemetry: read });
    expect(shownBox(root)).toEqual({ checked: false, disabled: true });
    expect(note(root).textContent).toContain(why);
  });

  it('[lpw-16.3] a friends call does not enable a box whose setting was never read', async () => {
    const { root } = await shown({
      settings: PASSWORD_KEPT,
      telemetry: () => Promise.resolve({ ok: false, reason: REASON }),
    });
    await pressed(root, 'open-friends');
    expect(invite(root)).not.toBeNull();
    expect(shownBox(root)).toEqual({ checked: false, disabled: true });
  });

  it('[lpw-16.3] asks once with no argument and sets nothing without a change of the box', async () => {
    const telemetry = telemetryShell(true);
    const { root } = await shown({ settings: PASSWORD_KEPT, telemetry });
    await pressed(root, 'open-friends');
    await pressed(root, 'copy-invite');
    await pressed(root, 'close-friends');
    expect(toggle(root).checked).toBe(true);
    expect(telemetry.mock.calls).toStrictEqual([[]]);
  });

  it.each([true, false])('[lpw-16.3] a change to %s is sent once and shown', async (on) => {
    const telemetry = telemetryShell(!on);
    const { root } = await shown({ telemetry });
    toggle(root).click();
    await settle();
    expect(setsOf(telemetry)).toStrictEqual([[on]]);
    expect(shownBox(root)).toEqual({ checked: on, disabled: false });
  });

  it('[lpw-16.3] is busy, its box disabled, until a change is answered', async () => {
    const setting = heldAnswer();
    const { root, mounted } = await shown({
      telemetry: telemetryShell(false, () => setting.promise),
    });
    expect(mounted.busy()).toBe(false);
    toggle(root).click();
    expect(mounted.busy()).toBe(true);
    expect(toggle(root).disabled).toBe(true);
    setting.answer({ ok: true, on: true });
    await settle();
    expect(mounted.busy()).toBe(false);
    expect(shownBox(root)).toEqual({ checked: true, disabled: false });
  });

  it('[lpw-16.3] the friends buttons do nothing while a change is pending, then work', async () => {
    const setting = heldAnswer();
    const { root, open } = await shown({
      settings: PASSWORD_KEPT,
      telemetry: telemetryShell(false, () => setting.promise),
    });
    toggle(root).click();
    await pressed(root, 'open-friends');
    expect(open).not.toHaveBeenCalled();
    setting.answer({ ok: true, on: true });
    await settle();
    await pressed(root, 'open-friends');
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('[lpw-16.3] the box is disabled and sets nothing while a friends call is pending', async () => {
    let release: (result: FriendsResult) => void = () => undefined;
    const telemetry = telemetryShell(true);
    const { root } = await shown({
      settings: PASSWORD_KEPT,
      open: () =>
        new Promise<FriendsResult>((resolve) => {
          release = resolve;
        }),
      telemetry,
    });
    await pressed(root, 'open-friends');
    expect(shownBox(root)).toEqual({ checked: true, disabled: true });
    changed(toggle(root));
    expect(setsOf(telemetry)).toEqual([]);
    release({ ok: true, status: OPENED });
    await settle();
    expect(shownBox(root)).toEqual({ checked: true, disabled: false });
  });

  it("[lpw-16.3] shows the shell's answer, not the click", async () => {
    const telemetry = telemetryShell(false, () => Promise.resolve({ ok: true, on: false }));
    const { root } = await shown({ telemetry });
    toggle(root).click();
    await settle();
    expect(setsOf(telemetry)).toStrictEqual([[true]]);
    expect(shownBox(root)).toEqual({ checked: false, disabled: false });
  });

  it.each([
    { label: 'a refused', set: notNow, why: REASON },
    { label: 'an unanswered', set: gone, why: SHELL_SILENT },
  ])('[lpw-16.3] $label change shows the stored setting again and says why', async ({
    set,
    why,
  }) => {
    for (const stored of [true, false]) {
      const { root, mounted } = await shown({ telemetry: telemetryShell(stored, set) });
      toggle(root).click();
      await settle();
      expect(shownBox(root)).toEqual({ checked: stored, disabled: false });
      expect(statusLine(root).textContent).toBe(why);
      expect(mounted.busy()).toBe(false);
    }
  });

  it('[lpw-16.3] a refused change goes back to the last answer, not to the first', async () => {
    const telemetry = telemetryShell(
      false,
      () => Promise.resolve({ ok: true, on: true }),
      () => Promise.resolve({ ok: false, reason: REASON }),
    );
    const { root } = await shown({ telemetry });
    toggle(root).click();
    await settle();
    toggle(root).click();
    await settle();
    expect(setsOf(telemetry)).toStrictEqual([[true], [false]]);
    expect(toggle(root).checked).toBe(true);
  });

  it('[lpw-16.3] a second change while one is pending is not sent and does not stay shown', async () => {
    const setting = heldAnswer();
    const telemetry = telemetryShell(false, () => setting.promise);
    const { root } = await shown({ telemetry });
    toggle(root).click();
    toggle(root).click();
    toggle(root).checked = false;
    changed(toggle(root));
    await settle();
    expect(setsOf(telemetry)).toStrictEqual([[true]]);
    setting.answer({ ok: true, on: true });
    await settle();
    expect(shownBox(root)).toEqual({ checked: true, disabled: false });
    expect(setsOf(telemetry)).toStrictEqual([[true]]);
  });

  it('[lpw-16.3] the section stays, with its setting, from settings to invite and back', async () => {
    const { root } = await shown({ settings: PASSWORD_KEPT, telemetry: telemetryShell(true) });
    await pressed(root, 'open-friends');
    expect(invite(root)).not.toBeNull();
    expect(shownBox(root)).toEqual({ checked: true, disabled: false });
    await pressed(root, 'close-friends');
    expect(invite(root)).toBeNull();
    expect(shownBox(root)).toEqual({ checked: true, disabled: false });
    expect(root.querySelectorAll('section[data-telemetry]')).toHaveLength(1);
  });
});

describe('world settings: the content security policy', () => {
  it('[lpw-14.1] sets no style attribute on the settings, before or after a refusal', async () => {
    const { root } = await shown();
    expect(action(root, 'open-friends')).not.toBeNull();
    expect(root.querySelectorAll('[style]')).toHaveLength(0);
    await pressed(root, 'open-friends');
    expect(root.querySelectorAll('[style]')).toHaveLength(0);
  });

  it('[lpw-14.5] sets no style attribute while the invite is shown', async () => {
    const { root } = await shown({ settings: OPENED });
    expect(invite(root)).not.toBeNull();
    expect(root.querySelectorAll('[style]')).toHaveLength(0);
  });
});
