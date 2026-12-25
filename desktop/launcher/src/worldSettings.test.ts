// @vitest-environment happy-dom
// The launcher's friends panel: who may join is chosen before anything opens, one request at a
// time, the invite while the world is open to friends, and the settings again once it is closed.
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FriendsBridge, FriendsRequest, FriendsResult, FriendsStatus } from './bridge';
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

interface MountOptions {
  readonly settings?: FriendsStatus;
  readonly status?: () => Promise<FriendsResult>;
  readonly open?: () => Promise<FriendsResult>;
  readonly close?: () => Promise<FriendsResult>;
  readonly copyInvite?: () => Promise<boolean>;
  readonly back?: () => void;
}

/** Drain the microtask queue so a settled bridge answer has been applied. */
async function settle(): Promise<void> {
  for (let i = 0; i < 30; i += 1) await Promise.resolve();
}

/** Mounted over a fake shell, with the first status on the page. */
async function shown(options: MountOptions = {}) {
  const hosted = vi.fn(() => Promise.resolve(null));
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
  const friends: FriendsBridge = { hosted, status, open, close, copyInvite };
  const root = document.createElement('div');
  document.body.appendChild(root);
  const mounted = mountWorldSettings(root, {
    friends,
    world: WORLD,
    ...(options.back === undefined ? {} : { back: options.back }),
  });
  await settle();
  return { root, mounted, hosted, status, open, close, copyInvite };
}

type Action = 'open-friends' | 'copy-invite' | 'close-friends' | 'back';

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
