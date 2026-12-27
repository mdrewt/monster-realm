// @vitest-environment happy-dom
// The launcher's pad keys over the real launcher pages: the arrows and Escape as the keyboard gives
// them, A on the focused control, no world deleted from the pad, and no press taken while the
// window lacks the focus.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { VButton } from '../../../client/src/input/buttons';
import type { PadLike } from '../../../client/src/input/gamepadSource';
import { PAD_DEFAULT_BINDINGS } from '../../../client/src/input/padBindings';
import { mountAddressForm, STORED_WORLDS_KEY } from './addressForm';
import type {
  FriendsBridge,
  FriendsRequest,
  FriendsResult,
  FriendsStatus,
  OpenWorldResult,
  TelemetryResult,
  WorldSummary,
  WorldsBridge,
} from './bridge';
import { mountOfficialEntry } from './officialEntry';
import { createPadKeys, mountPadKeys } from './padKeys';
import type { WorldEntry } from './worldEntry';
import { mountWorldList } from './worldList';
import { mountWorldSettings } from './worldSettings';

const DELETE_LINE = 'Deleting a world needs a mouse or a keyboard.';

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

const STORED: WorldEntry = { uri: 'ws://127.0.0.1:3000', db: 'realm-x' };
const TYPED: WorldEntry = { uri: 'ws://127.0.0.1:3001', db: 'realm-y' };
const ADDRESSES = ['192.0.2.10', '198.51.100.20', '203.0.113.30'];

/** Every control the launcher's pages show, by a short name. */
const CONTROLS = {
  fern: `button[data-world="${FERN.id}"]`,
  fernDelete: `button[data-delete="${FERN.id}"]`,
  fernFriends: `button[data-friends="${FERN.id}"]`,
  moss: `button[data-world="${MOSS.id}"]`,
  mossDelete: `button[data-delete="${MOSS.id}"]`,
  mossFriends: `button[data-friends="${MOSS.id}"]`,
  newWorld: 'input[data-new-world]',
  create: 'button[data-action="create-world"]',
  uri: 'input[data-field="uri"]',
  db: 'input[data-field="db"]',
  join: 'button[data-action="join"]',
  close: 'button[data-action="close"]',
  stored: 'button[data-stored]',
  official: 'button[data-action="official"]',
  ruleOpen: 'input[type="radio"][value="open"]',
  ruleGuarded: 'input[type="radio"][value="password"]',
  hostField: 'input[data-password]',
  address: 'select[data-address]',
  openFriends: 'button[data-action="open-friends"]',
  back: 'button[data-action="back"]',
  telemetry: 'input[data-telemetry-toggle]',
} as const;
type ControlName = keyof typeof CONTROLS;
const CONTROL_NAMES = Object.keys(CONTROLS) as ControlName[];

/** The start page's controls in document order. */
const START_ORDER: readonly ControlName[] = [
  'fern',
  'fernDelete',
  'fernFriends',
  'moss',
  'mossDelete',
  'mossFriends',
  'newWorld',
  'create',
  'uri',
  'db',
  'join',
  'close',
  'stored',
  'official',
];
/** The friends panel's controls in document order. */
const PANEL_ORDER: readonly ControlName[] = [
  'ruleOpen',
  'ruleGuarded',
  'hostField',
  'address',
  'openFriends',
  'back',
  'telemetry',
];

const at = <T extends HTMLElement = HTMLElement>(name: ControlName): T =>
  document.querySelector<T>(CONTROLS[name])!;

/** The name of the control that has the focus; `none` on the body. */
function focused(): ControlName | 'none' | 'unknown' {
  const active = document.activeElement;
  if (active === null || active === document.body) return 'none';
  return CONTROL_NAMES.find((name) => active.matches(CONTROLS[name])) ?? 'unknown';
}

const startPage = (): HTMLElement => document.querySelector<HTMLElement>('#start')!;
const padLines = (): HTMLElement[] => [
  ...document.querySelectorAll<HTMLElement>('[data-pad-status]'),
];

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
  for (let i = 0; i < 40; i += 1) await Promise.resolve();
}

interface PageOptions {
  readonly openHosted?: () => Promise<OpenWorldResult>;
  readonly openOfficial?: () => Promise<OpenWorldResult>;
  readonly telemetry?: (id: string, on?: boolean) => Promise<TelemetryResult>;
  readonly addresses?: readonly string[];
}

/** The launcher's start page over a fake shell, with a world's Friends button showing its panel in
 *  the place of the start page. The focus is on the first world. */
async function launcherPage(options: PageOptions = {}) {
  const accept = (): Promise<OpenWorldResult> => Promise.resolve({ ok: true });
  const status: FriendsStatus = {
    access: null,
    passwordSet: false,
    addresses: options.addresses ?? ADDRESSES,
    open: null,
  };
  const answer = (): Promise<FriendsResult> => Promise.resolve({ ok: true, status });
  const friends = {
    hosted: vi.fn(() => Promise.resolve(null)),
    status: vi.fn((_id: string) => answer()),
    open: vi.fn((_id: string, _request: FriendsRequest) => answer()),
    close: vi.fn(answer),
    copyInvite: vi.fn(() => Promise.resolve(true)),
  } satisfies FriendsBridge;
  const open = vi.fn((_id: string) => (options.openHosted ?? accept)());
  const create = vi.fn((_name: string) => accept());
  const remove = vi.fn((_id: string) => accept());
  const telemetry = vi.fn(
    options.telemetry ??
      ((_id: string, on?: boolean): Promise<TelemetryResult> =>
        Promise.resolve({ ok: true, on: on ?? false })),
  );
  const worlds: WorldsBridge = {
    list: () => Promise.resolve([FERN, MOSS]),
    open,
    create,
    remove,
  };
  const openWorld = vi.fn((_entry: WorldEntry, _typed?: string) => accept());
  const openOfficial = vi.fn(options.openOfficial ?? accept);
  const close = vi.fn((): void => undefined);

  document.body.innerHTML =
    '<h1>Monster Realm</h1><section id="friends"></section><div id="start">' +
    '<section id="worlds"></section><h2>Join a world</h2><main id="launcher"></main>' +
    '<section id="official"></section></div>';
  const section = (id: string): HTMLElement => document.querySelector<HTMLElement>(`#${id}`)!;
  mountAddressForm(section('launcher'), {
    openWorld,
    storage: {
      getItem: (key) => (key === STORED_WORLDS_KEY ? JSON.stringify([STORED]) : null),
      setItem: () => undefined,
    },
    close,
  });
  mountOfficialEntry(section('official'), {
    official: { offered: () => Promise.resolve(true), open: openOfficial },
  });
  mountWorldList(section('worlds'), {
    worlds,
    close,
    formatTime: String,
    friends: (world) => {
      startPage().hidden = true;
      mountWorldSettings(section('friends'), {
        friends,
        world,
        back: () => {
          section('friends').replaceChildren();
          startPage().hidden = false;
        },
        telemetry: (on) => telemetry(world.id, on),
      });
    },
  });
  await settle();
  return { friends, open, create, remove, telemetry, openWorld, openOfficial, close };
}

/** The friends panel of the first world, shown by its Friends button. The focus stays on that
 *  button, inside the hidden start page. */
async function friendsPanel(options: PageOptions = {}) {
  const page = await launcherPage(options);
  at('fernFriends').focus();
  at('fernFriends').click();
  await settle();
  return page;
}

const BUTTON_COUNT = 17;

/** A pad with the standard mapping and nothing held. */
function fakePad(index = 0) {
  return {
    index,
    id: `pad-${index}`,
    connected: true,
    mapping: 'standard',
    buttons: Array.from({ length: BUTTON_COUNT }, () => ({ pressed: false })),
    axes: [0, 0, 0, 0],
  };
}
type FakePad = ReturnType<typeof fakePad>;

const padIndex = (button: VButton): number => PAD_DEFAULT_BINDINGS.buttons[button][0];

function setButton(pad: FakePad, button: VButton, down: boolean): void {
  pad.buttons[padIndex(button)].pressed = down;
}

/** How many reads after the pad keys are made act on nothing. */
const SETTLING_READS = 30;

/** Run `read` once for each settling read. */
function settlingReads(read: () => void): void {
  for (let i = 0; i < SETTLING_READS; i += 1) read();
}

interface RigOptions {
  /** How many reads the rig makes before it is handed over: every settling read by default. */
  readonly reads?: number;
  /** The first of those reads at which the browser lists the pad. */
  readonly listedFrom?: number;
  /** Whether the overlay is open, as the launcher's bridge says; left out, there is no verb. */
  readonly overlayOpen?: () => boolean;
}

/** Pad keys over one pad, past their settling reads; each change is followed by one frame. */
function padRig(
  pad: FakePad = fakePad(),
  { reads = SETTLING_READS, listedFrom = 1, overlayOpen }: RigOptions = {},
) {
  let pads: readonly (PadLike | null)[] = [];
  const keys = createPadKeys({ doc: document, getPads: () => pads, overlayOpen });
  for (let read = 1; read <= reads; read += 1) {
    if (read === listedFrom) pads = [pad];
    keys.poll();
  }
  const hold = (button: VButton): void => {
    setButton(pad, button, true);
    keys.poll();
  };
  const letGo = (button: VButton): void => {
    setButton(pad, button, false);
    keys.poll();
  };
  const press = (button: VButton): void => {
    hold(button);
    letGo(button);
  };
  const stick = (x: number, y: number): void => {
    pad.axes[0] = x;
    pad.axes[1] = y;
    keys.poll();
  };
  return { pad, keys, hold, letGo, press, stick };
}

/** The control focused after each of `count` presses of `button`. */
function walk(press: (button: VButton) => void, button: VButton, count: number) {
  return Array.from({ length: count }, () => {
    press(button);
    return focused();
  });
}

/** `order` as a walk forwards from its first control gives it, round to the first again. */
const forwards = (order: readonly ControlName[]): ControlName[] => [...order.slice(1), order[0]];
/** `order` as a walk backwards from its first control gives it, round to the first again. */
const backwards = (order: readonly ControlName[]): ControlName[] => [...order].reverse();

/** A real arrow key on whatever has the focus. */
function key(name: 'ArrowDown' | 'ArrowUp'): void {
  document.activeElement?.dispatchEvent(
    new KeyboardEvent('keydown', { key: name, code: name, bubbles: true, cancelable: true }),
  );
}

let inFront = true;

beforeEach(() => {
  inFront = true;
  vi.spyOn(document, 'hasFocus').mockImplementation(() => inFront);
});

afterEach(() => {
  (document.activeElement as HTMLElement | null)?.blur();
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

describe('pad keys: moving the focus', () => {
  it.each([
    { button: 'Down', order: ['moss', 'newWorld', 'create', 'fern'] },
    { button: 'Up', order: ['create', 'newWorld', 'moss', 'fern'] },
  ] as const)('$button walks the worlds, the name field and Create, wrapping [sws-5.1]', async ({
    button,
    order,
  }) => {
    await launcherPage();
    const { press } = padRig();
    expect(focused()).toBe('fern');
    expect(walk(press, button, order.length)).toEqual(order);
  });

  it.each([
    { button: 'Down', order: ['db', 'join', 'close', 'stored', 'uri'] },
    { button: 'Up', order: ['stored', 'close', 'join', 'db', 'uri'] },
  ] as const)('$button walks the address form, wrapping [sws-5.1]', async ({ button, order }) => {
    await launcherPage();
    const { press } = padRig();
    at('uri').focus();
    expect(walk(press, button, order.length)).toEqual(order);
  });

  it.each([
    { button: 'Down', arrow: 'ArrowDown' },
    { button: 'Up', arrow: 'ArrowUp' },
  ] as const)('$button moves as $arrow does from every control the lists hold [sws-5.1]', async ({
    button,
    arrow,
  }) => {
    await launcherPage();
    const { press } = padRig();
    const from = START_ORDER.filter((name) => name !== 'official');
    const landings = (move: () => void) =>
      from.map((name) => {
        at(name).focus();
        move();
        return `${name} -> ${focused()}`;
      });
    const byKey = landings(() => key(arrow));
    expect(landings(() => press(button))).toEqual(byKey);
  });

  it.each([
    { button: 'Down', to: 'fern' },
    { button: 'Up', to: 'stored' },
  ] as const)('$button steps on from the official button, whose section takes no arrow [sws-5.1]', async ({
    button,
    to,
  }) => {
    await launcherPage();
    const { press } = padRig();
    at('official').focus();
    press(button);
    expect(focused()).toBe(to);
  });

  it('Right walks every control of the page in document order, wrapping [sws-5.1]', async () => {
    await launcherPage();
    const { press } = padRig();
    expect(walk(press, 'Right', START_ORDER.length)).toEqual(forwards(START_ORDER));
  });

  it('Left walks every control of the page backwards, wrapping [sws-5.1]', async () => {
    await launcherPage();
    const { press } = padRig();
    expect(walk(press, 'Left', START_ORDER.length)).toEqual(backwards(START_ORDER));
  });

  it.each([
    { button: 'Down', expected: forwards(PANEL_ORDER) },
    { button: 'Right', expected: forwards(PANEL_ORDER) },
    { button: 'Up', expected: backwards(PANEL_ORDER) },
    { button: 'Left', expected: backwards(PANEL_ORDER) },
  ] as const)('$button walks only the friends panel while the start page is hidden [sws-5.1]', async ({
    button,
    expected,
  }) => {
    await friendsPanel();
    const { press } = padRig();
    at('ruleOpen').focus();
    expect(walk(press, button, PANEL_ORDER.length)).toEqual(expected);
  });

  it.each([
    { button: 'Down', to: 'ruleOpen' },
    { button: 'Up', to: 'telemetry' },
    { button: 'Right', to: 'ruleOpen' },
    { button: 'Left', to: 'telemetry' },
  ] as const)('$button leaves a control of the hidden start page for a shown one [sws-5.1]', async ({
    button,
    to,
  }) => {
    await friendsPanel();
    const { press } = padRig();
    expect(focused()).toBe('fernFriends');
    press(button);
    expect(focused()).toBe(to);
  });

  it('skips the official button while its request is pending [sws-5.1]', async () => {
    const answer = held<OpenWorldResult>();
    await launcherPage({ openOfficial: () => answer.promise });
    const { press } = padRig();
    at('official').click();
    at('stored').focus();
    press('Right');
    expect(focused()).toBe('fern');
    answer.resolve({ ok: true });
    await settle();
    at('stored').focus();
    press('Right');
    expect(focused()).toBe('official');
  });

  it('skips the telemetry box until the shell has answered [sws-5.1]', async () => {
    const answer = held<TelemetryResult>();
    await friendsPanel({ telemetry: () => answer.promise });
    const { press } = padRig();
    at('back').focus();
    press('Down');
    expect(focused()).toBe('ruleOpen');
    answer.resolve({ ok: true, on: false });
    await settle();
    at('back').focus();
    press('Down');
    expect(focused()).toBe('telemetry');
  });

  it.each([
    { button: 'Down', to: 'fern' },
    { button: 'Right', to: 'fern' },
    { button: 'Up', to: 'official' },
    { button: 'Left', to: 'official' },
  ] as const)('$button from the page itself goes to its $to control [sws-5.1]', async ({
    button,
    to,
  }) => {
    await launcherPage();
    const { press } = padRig();
    (document.activeElement as HTMLElement).blur();
    expect(focused()).toBe('none');
    press(button);
    expect(focused()).toBe(to);
  });

  it('the left stick moves the focus as the D-pad does [sws-5.1]', async () => {
    await launcherPage();
    const { stick } = padRig();
    const pushed = ([x, y]: readonly [number, number]) => {
      stick(x, y);
      stick(0, 0);
      return focused();
    };
    const pushes = [
      [0, 1],
      [1, 0],
      [-1, 0],
      [0, -1],
    ] as const;
    expect(pushes.map(pushed)).toEqual(['moss', 'mossDelete', 'moss', 'fern']);
  });

  it('does nothing on a page with no control, and moves once one is shown [sws-5.1]', () => {
    const { press } = padRig();
    for (const button of ['Up', 'Down', 'Left', 'Right', 'A', 'B'] as const) {
      expect(() => press(button)).not.toThrow();
      expect(focused()).toBe('none');
    }
    const control = document.createElement('button');
    document.body.append(control);
    press('Down');
    expect(document.activeElement).toBe(control);
  });

  it.each([
    { button: 'Down', to: 'moss' },
    { button: 'Right', to: 'fernDelete' },
  ] as const)('$button held for many frames moves the focus once [sws-5.1]', async ({
    button,
    to,
  }) => {
    await launcherPage();
    const { keys, hold } = padRig();
    hold(button);
    for (let i = 0; i < 120; i += 1) keys.poll();
    expect(focused()).toBe(to);
  });
});

describe('pad keys: A on the focused control', () => {
  it('opens the focused world once, as A is let go and not before [sws-5.2]', async () => {
    const { open } = await launcherPage();
    const { keys, hold, letGo } = padRig();
    at('moss').focus();
    hold('A');
    for (let i = 0; i < 10; i += 1) keys.poll();
    expect(open).not.toHaveBeenCalled();
    letGo('A');
    keys.poll();
    await settle();
    expect(open.mock.calls).toEqual([[MOSS.id]]);
  });

  it('shows the friends settings from a Friends button [sws-5.2]', async () => {
    const { friends } = await launcherPage();
    const { press } = padRig();
    at('mossFriends').focus();
    press('A');
    await settle();
    expect(friends.status.mock.calls).toEqual([[MOSS.id]]);
    expect(startPage().hidden).toBe(true);
  });

  it('joins the typed address once from Join [sws-5.2]', async () => {
    const { openWorld } = await launcherPage();
    const { press } = padRig();
    at<HTMLInputElement>('uri').value = TYPED.uri;
    at<HTMLInputElement>('db').value = TYPED.db;
    at('join').focus();
    press('A');
    await settle();
    expect(openWorld.mock.calls).toEqual([[TYPED]]);
  });

  it('turns the telemetry box on once [sws-5.2]', async () => {
    const { telemetry } = await friendsPanel();
    const { press } = padRig();
    at('telemetry').focus();
    press('A');
    await settle();
    expect(telemetry.mock.calls.filter(([, on]) => on !== undefined)).toEqual([[FERN.id, true]]);
    expect(at<HTMLInputElement>('telemetry').checked).toBe(true);
  });

  it('checks the focused radio [sws-5.2]', async () => {
    await friendsPanel();
    const { press } = padRig();
    at('ruleGuarded').focus();
    press('A');
    expect(at<HTMLInputElement>('ruleGuarded').checked).toBe(true);
    expect(at<HTMLInputElement>('ruleOpen').checked).toBe(false);
  });

  it('takes the next option of the focused list, the first after the last [sws-5.2]', async () => {
    await friendsPanel();
    const { press } = padRig();
    const select = at<HTMLSelectElement>('address');
    select.focus();
    expect(select.value).toBe(ADDRESSES[0]);
    const taken = ADDRESSES.map(() => {
      press('A');
      return select.value;
    });
    expect(taken).toEqual([ADDRESSES[1], ADDRESSES[2], ADDRESSES[0]]);
  });

  it('tells the page of each option it takes [sws-5.2]', async () => {
    await friendsPanel();
    const { press } = padRig();
    const heard: string[] = [];
    const body = document.querySelector<HTMLElement>('#friends')!;
    for (const type of ['input', 'change']) {
      body.addEventListener(type, () => {
        heard.push(`${type} ${at<HTMLSelectElement>('address').value}`);
      });
    }
    at('address').focus();
    press('A');
    expect(heard.sort()).toEqual([`change ${ADDRESSES[1]}`, `input ${ADDRESSES[1]}`]);
  });

  it('leaves a list with one option alone [sws-5.2]', async () => {
    await friendsPanel({ addresses: [ADDRESSES[0]] });
    const { press } = padRig();
    const heard = vi.fn();
    const select = at<HTMLSelectElement>('address');
    select.addEventListener('input', heard);
    select.addEventListener('change', heard);
    select.focus();
    press('A');
    expect(select.value).toBe(ADDRESSES[0]);
    expect(heard).not.toHaveBeenCalled();
  });

  it.each([
    'uri',
    'newWorld',
  ] as const)('does nothing on the text field %s [sws-5.2]', async (name) => {
    const { openWorld, create } = await launcherPage();
    const { press } = padRig();
    at<HTMLInputElement>('uri').value = TYPED.uri;
    at<HTMLInputElement>('db').value = TYPED.db;
    at<HTMLInputElement>('newWorld').value = 'Dew Point';
    const field = at<HTMLInputElement>(name);
    const text = field.value;
    field.focus();
    press('A');
    await settle();
    expect(openWorld).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
    expect(field.value).toBe(text);
    expect(focused()).toBe(name);
  });

  it('does nothing on a focused control that is disabled [sws-5.2]', async () => {
    await friendsPanel();
    const { press } = padRig();
    const select = at<HTMLSelectElement>('address');
    select.focus();
    select.disabled = true;
    press('A');
    expect(select.value).toBe(ADDRESSES[0]);
    select.disabled = false;
    press('A');
    expect(select.value).toBe(ADDRESSES[1]);
  });

  it.each([
    {
      change: 'disabled',
      apply: () => {
        at<HTMLSelectElement>('address').disabled = true;
      },
    },
    {
      change: 'hidden',
      apply: () => {
        document.querySelector<HTMLElement>('#friends')!.hidden = true;
      },
    },
  ])('does nothing on a control $change before A is let go [sws-5.2]', async ({ apply }) => {
    await friendsPanel();
    const { hold, letGo } = padRig();
    at('address').focus();
    hold('A');
    apply();
    letGo('A');
    expect(at<HTMLSelectElement>('address').value).toBe(ADDRESSES[0]);
  });

  it('presses nothing when the focus moves before A is let go [sws-5.2]', async () => {
    const { open } = await launcherPage();
    const { hold, letGo, press } = padRig();
    hold('A');
    at('moss').focus();
    letGo('A');
    await settle();
    expect(open).not.toHaveBeenCalled();
    press('A');
    expect(open.mock.calls).toEqual([[MOSS.id]]);
  });

  it('opens nothing when the list is made anew before A is let go [sws-5.2]', async () => {
    const { open, create } = await launcherPage();
    const { hold, letGo, press } = padRig();
    at('moss').focus();
    const armed = at('moss');
    hold('A');
    at('create').click();
    await settle();
    expect(create).toHaveBeenCalledTimes(1);
    expect(focused()).toBe('moss');
    expect(at('moss') === armed).toBe(false);
    letGo('A');
    await settle();
    expect(open).not.toHaveBeenCalled();
    press('A');
    expect(open.mock.calls).toEqual([[MOSS.id]]);
  });

  it('two pads that both hold A give one press [sws-5.2]', async () => {
    await friendsPanel();
    const pads = [fakePad(0), fakePad(1)];
    const keys = createPadKeys({ doc: document, getPads: () => pads });
    settlingReads(() => keys.poll());
    const select = at<HTMLSelectElement>('address');
    select.focus();
    for (const down of [true, false]) {
      for (const pad of pads) {
        setButton(pad, 'A', down);
        keys.poll();
      }
    }
    expect(select.value).toBe(ADDRESSES[1]);
  });
});

describe('pad keys: B as Escape', () => {
  it.each([
    'uri',
    'moss',
  ] as const)('closes once from %s, as B is let go [sws-5.2]', async (name) => {
    const { close } = await launcherPage();
    const { hold, letGo } = padRig();
    at(name).focus();
    hold('B');
    expect(close).not.toHaveBeenCalled();
    letGo('B');
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('closes nothing from the world list while a world is opening [sws-5.2]', async () => {
    const answer = held<OpenWorldResult>();
    const { open, close } = await launcherPage({ openHosted: () => answer.promise });
    const { press } = padRig();
    press('A');
    expect(open).toHaveBeenCalledTimes(1);
    press('B');
    expect(close).not.toHaveBeenCalled();
    answer.resolve({ ok: true });
    await settle();
    press('B');
    expect(close).toHaveBeenCalledTimes(1);
  });

  it.each([
    { where: 'on the panel', focus: () => at('back').focus() },
    { where: 'left on the hidden start page', focus: () => at('fernFriends').focus() },
  ])('does nothing in the friends panel with the focus $where [sws-5.2]', async ({ focus }) => {
    const { close } = await friendsPanel();
    const { press } = padRig();
    focus();
    press('B');
    expect(close).not.toHaveBeenCalled();
    expect(startPage().hidden).toBe(true);
    expect(at('back')).not.toBeNull();
  });
});

describe('pad keys: Delete', () => {
  it('asks for no removal and says what deleting needs, after that world [sws-5.3]', async () => {
    const { remove } = await launcherPage();
    const { press } = padRig();
    at('fernDelete').focus();
    press('A');
    await settle();
    expect(remove).not.toHaveBeenCalled();
    expect(padLines()).toHaveLength(1);
    const line = padLines()[0];
    expect(line.getAttribute('role')).toBe('alert');
    expect(line.textContent).toBe(DELETE_LINE);
    const row = at('fern').closest('[data-world-row]');
    expect(line.previousElementSibling === row).toBe(true);
  });

  it.each([
    'Down',
    'A',
    'B',
    'X',
  ] as const)('the next press, of %s, takes the line away [sws-5.3]', async (button) => {
    await launcherPage();
    const { press, hold } = padRig();
    at('fernDelete').focus();
    press('A');
    expect(padLines()).toHaveLength(1);
    hold(button);
    expect(padLines()).toHaveLength(0);
  });

  it('no button on any control asks for a removal or types Enter or Delete [sws-5.3]', async () => {
    const typed = new Set<string>();
    const listen = (event: KeyboardEvent): void => {
      typed.add(event.key);
    };
    document.addEventListener('keydown', listen, true);
    try {
      for (const name of [...START_ORDER, ...PANEL_ORDER]) {
        for (let index = 0; index < BUTTON_COUNT; index += 1) {
          const page = await (PANEL_ORDER.includes(name) ? friendsPanel() : launcherPage());
          const { pad, keys } = padRig();
          at(name).focus();
          for (const down of [true, false]) {
            pad.buttons[index].pressed = down;
            keys.poll();
          }
          await settle();
          expect(page.remove, `${name}, button ${index}`).not.toHaveBeenCalled();
        }
      }
    } finally {
      document.removeEventListener('keydown', listen, true);
    }
    expect([...typed].sort()).toEqual(['ArrowDown', 'ArrowUp', 'Escape']);
  }, 60_000);
});

type Page = Awaited<ReturnType<typeof launcherPage>>;

/** A press of each kind on the first world, and how often it has acted. */
const PRESSES: { button: VButton; acted: (page: Page) => number }[] = [
  { button: 'Down', acted: () => (focused() === 'moss' ? 1 : 0) },
  { button: 'A', acted: (page: Page) => page.open.mock.calls.length },
  { button: 'B', acted: (page: Page) => page.close.mock.calls.length },
];

describe('pad keys: a window without the focus', () => {
  it.each(PRESSES)('$button does nothing there, and acts once the focus is back [sws-5.4]', async ({
    button,
    acted,
  }) => {
    const page = await launcherPage();
    const { press } = padRig();
    inFront = false;
    press(button);
    expect(acted(page)).toBe(0);
    inFront = true;
    press(button);
    expect(acted(page)).toBe(1);
  });

  it.each(
    PRESSES,
  )('$button pressed there and held as the focus returns acts only once pressed again [sws-5.4]', async ({
    button,
    acted,
  }) => {
    const page = await launcherPage();
    const { keys, hold, letGo, press } = padRig();
    inFront = false;
    hold(button);
    inFront = true;
    keys.poll();
    expect(acted(page)).toBe(0);
    letGo(button);
    expect(acted(page)).toBe(0);
    press(button);
    expect(acted(page)).toBe(1);
  });

  it.each(
    PRESSES,
  )('$button held as the window gains the focus, no frame run while away, acts only once pressed again [sws-5.4]', async ({
    button,
    acted,
  }) => {
    const page = await launcherPage();
    const { pad, keys, letGo, press } = padRig();
    setButton(pad, button, true);
    keys.windowFocused();
    keys.poll();
    expect(acted(page)).toBe(0);
    letGo(button);
    expect(acted(page)).toBe(0);
    press(button);
    expect(acted(page)).toBe(1);
  });

  it('A held as the focus leaves opens nothing when it is let go after the return [sws-5.4]', async () => {
    const { open } = await launcherPage();
    const { keys, hold, letGo } = padRig();
    hold('A');
    inFront = false;
    keys.poll();
    inFront = true;
    keys.poll();
    letGo('A');
    expect(open).not.toHaveBeenCalled();
  });

  it.each(
    PRESSES,
  )('$button already held as the launcher opens acts only once pressed again [sws-5.4]', async ({
    button,
    acted,
  }) => {
    const page = await launcherPage();
    const pad = fakePad();
    setButton(pad, button, true);
    const { keys, letGo, press } = padRig(pad);
    keys.poll();
    expect(acted(page)).toBe(0);
    letGo(button);
    expect(acted(page)).toBe(0);
    press(button);
    expect(acted(page)).toBe(1);
  });

  it.each(
    PRESSES,
  )('$button held on a pad the browser lists only from the sixth read acts only once pressed again [sws-5.4]', async ({
    button,
    acted,
  }) => {
    const page = await launcherPage();
    const pad = fakePad();
    setButton(pad, button, true);
    const { keys, letGo, press } = padRig(pad, { listedFrom: 6 });
    keys.poll();
    expect(acted(page)).toBe(0);
    letGo(button);
    expect(acted(page)).toBe(0);
    press(button);
    expect(acted(page)).toBe(1);
  });

  it.each(
    PRESSES,
  )('$button first pressed on read 30 does nothing, nor does its release; pressed again it acts [sws-5.4]', async ({
    button,
    acted,
  }) => {
    const page = await launcherPage();
    const { hold, letGo, press } = padRig(fakePad(), { reads: 29 });
    hold(button);
    expect(acted(page)).toBe(0);
    letGo(button);
    expect(acted(page)).toBe(0);
    press(button);
    expect(acted(page)).toBe(1);
  });

  it.each(PRESSES)('$button first pressed on read 31 acts [sws-5.4]', async ({ button, acted }) => {
    const page = await launcherPage();
    const { press } = padRig(fakePad(), { reads: 30 });
    press(button);
    expect(acted(page)).toBe(1);
  });

  it('reads made without the focus count among the first 30: a press on read 31 acts [sws-5.4]', async () => {
    await launcherPage();
    inFront = false;
    const { press } = padRig(fakePad(), { reads: 30 });
    inFront = true;
    press('Down');
    expect(focused()).toBe('moss');
  });
});

describe('pad keys: while the overlay is open', () => {
  /** What Right does on the first world, beside the presses of the other kinds. */
  const RIGHT: (typeof PRESSES)[number] = {
    button: 'Right',
    acted: () => (focused() === 'fernDelete' ? 1 : 0),
  };

  it.each([
    ...PRESSES,
    RIGHT,
  ])('$button does nothing, and acts once the overlay is closed [sws-6.2]', async ({
    button,
    acted,
  }) => {
    const page = await launcherPage();
    let open = false;
    const { press } = padRig(fakePad(), { overlayOpen: () => open });
    open = true;
    press(button);
    expect(focused()).toBe('fern');
    expect(acted(page)).toBe(0);
    open = false;
    press(button);
    expect(acted(page)).toBe(1);
  });

  it.each([
    ...PRESSES,
    RIGHT,
  ])('$button first pressed on a later read of the open overlay does nothing [sws-6.2]', async ({
    button,
    acted,
  }) => {
    const page = await launcherPage();
    let open = false;
    const { keys, press } = padRig(fakePad(), { overlayOpen: () => open });
    open = true;
    keys.poll();
    keys.poll();
    press(button);
    expect(focused()).toBe('fern');
    expect(acted(page)).toBe(0);
    open = false;
    press(button);
    expect(acted(page), 'control: closed').toBe(1);
  });

  it.each(
    PRESSES,
  )('$button held as the overlay closes acts only once released and pressed again [sws-6.2]', async ({
    button,
    acted,
  }) => {
    const page = await launcherPage();
    let open = true;
    const { keys, hold, letGo, press } = padRig(fakePad(), { overlayOpen: () => open });
    hold(button);
    open = false;
    keys.poll();
    expect(acted(page)).toBe(0);
    letGo(button);
    expect(acted(page), 'its release').toBe(0);
    press(button);
    expect(acted(page)).toBe(1);
  });

  it('A held from before the overlay opened opens nothing when it is let go after the close [sws-6.2]', async () => {
    const { open: openWorld } = await launcherPage();
    let open = false;
    const { keys, hold, letGo, press } = padRig(fakePad(), { overlayOpen: () => open });
    hold('A');
    open = true;
    keys.poll();
    open = false;
    keys.poll();
    letGo('A');
    expect(openWorld).not.toHaveBeenCalled();
    press('A');
    expect(openWorld.mock.calls, 'pressed again').toEqual([[FERN.id]]);
  });

  it('reads made while it is open count among the first 30: a press on read 31 acts [sws-6.2]', async () => {
    await launcherPage();
    let open = true;
    const { press } = padRig(fakePad(), { reads: 30, overlayOpen: () => open });
    open = false;
    press('Down');
    expect(focused()).toBe('moss');
  });

  it.each<{ label: string; member: unknown }>([
    { label: 'missing', member: undefined },
    {
      label: 'one that throws',
      member: () => {
        throw new Error('refused (test)');
      },
    },
    { label: 'one that answers 1', member: () => 1 },
    { label: 'one that answers a Promise of true', member: () => Promise.resolve(true) },
  ])('with a member that is $label the pad acts; with one that answers true it does not [sws-6.3]', async ({
    member,
  }) => {
    const { overlayReason } = await import('../../../client/src/platform/overlay');
    await launcherPage();
    let verb = member;
    const { press } = padRig(fakePad(), { overlayOpen: overlayReason(() => verb) });
    press('Down');
    expect(focused()).toBe('moss');
    verb = () => true;
    press('Up');
    expect(focused(), 'control: open').toBe('moss');
  });
});

describe('pad keys: what the console is told', () => {
  it('pads that cannot be read on any read are reported once, and no read throws', () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const failure = new Error('no pads (test)');
    const keys = createPadKeys({
      doc: document,
      getPads: () => {
        throw failure;
      },
    });
    for (let i = 0; i < SETTLING_READS + 5; i += 1) expect(() => keys.poll()).not.toThrow();
    expect(logged).toHaveBeenCalledTimes(1);
    expect(logged.mock.calls[0]).toHaveLength(2);
    expect(logged.mock.calls[0][0]).toBe('[pad]');
    expect(logged.mock.calls[0][1]).toBe(failure);
  });

  it('pads that stop being readable after the settling reads act on nothing and are reported once', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { open } = await launcherPage();
    const pad = fakePad();
    const failure = new Error('no pads (test)');
    let readable = true;
    const keys = createPadKeys({
      doc: document,
      getPads: () => {
        if (!readable) throw failure;
        return [pad];
      },
    });
    settlingReads(() => keys.poll());
    expect(logged).not.toHaveBeenCalled();
    readable = false;
    for (const button of ['Down', 'A'] as const) {
      for (const down of [true, false]) {
        setButton(pad, button, down);
        expect(() => keys.poll()).not.toThrow();
      }
    }
    expect(focused()).toBe('fern');
    expect(open).not.toHaveBeenCalled();
    expect(logged).toHaveBeenCalledTimes(1);
    expect(logged.mock.calls[0][0]).toBe('[pad]');
    expect(logged.mock.calls[0][1]).toBe(failure);
  });

  it('a run whose pads can be read writes nothing to the console', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { open } = await launcherPage();
    const { press } = padRig();
    press('Down');
    expect(focused()).toBe('moss');
    press('A');
    expect(open.mock.calls).toEqual([[MOSS.id]]);
    await settle();
    expect(error).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
  });
});

interface PadNavigator {
  getGamepads?: () => readonly (PadLike | null)[];
}

/** Takes each listener a stand-in window put on the page's window off it again. */
const unlisten: (() => void)[] = [];

afterEach(() => {
  for (const off of unlisten.splice(0)) off();
});

/** A window that records its frame callbacks; `frame()` runs the one that waits. Its listeners go
 *  on the page's own window, so an event at an element reaches them as the DOM delivers it. */
function standInWindow(pad: FakePad = fakePad()) {
  const waiting: FrameRequestCallback[] = [];
  const getGamepads = vi.fn(function (this: unknown): readonly (PadLike | null)[] {
    // A browser refuses the call without its navigator.
    if (this !== navigator) throw new TypeError('Illegal invocation');
    return [pad];
  });
  const navigator: PadNavigator = { getGamepads };
  const win = {
    document,
    navigator,
    addEventListener: (
      type: string,
      listener: EventListener,
      options?: boolean | AddEventListenerOptions,
    ): void => {
      window.addEventListener(type, listener, options);
      unlisten.push(() => window.removeEventListener(type, listener, options));
    },
    requestAnimationFrame: (callback: FrameRequestCallback): number => waiting.push(callback),
  } as unknown as Window;
  const frame = (): void => {
    const callback = waiting.shift();
    if (callback === undefined) throw new Error('no frame was requested');
    callback(0);
  };
  const set = (button: VButton, down: boolean): void => {
    setButton(pad, button, down);
    frame();
  };
  const press = (button: VButton): void => {
    set(button, true);
    set(button, false);
  };
  const gainFocus = (): void => {
    window.dispatchEvent(new Event('focus'));
  };
  return { win, pad, navigator, getGamepads, waiting, frame, set, press, gainFocus };
}

describe('pad keys: mounted on a window', () => {
  it('reads the pad once in each frame and asks for the next [sws-5.1]', async () => {
    await launcherPage();
    const { win, getGamepads, waiting, frame, press } = standInWindow();
    mountPadKeys(win);
    expect(waiting).toHaveLength(1);
    settlingReads(() => {
      const reads = getGamepads.mock.calls.length;
      frame();
      expect(getGamepads.mock.calls.length - reads).toBe(1);
      expect(waiting).toHaveLength(1);
    });
    press('Down');
    expect(focused()).toBe('moss');
  });

  it('runs its frames with no pad support, and takes a pad that appears later [sws-5.1]', async () => {
    await launcherPage();
    const { win, navigator, getGamepads, waiting, frame, press } = standInWindow();
    delete navigator.getGamepads;
    mountPadKeys(win);
    expect(frame).not.toThrow();
    expect(waiting).toHaveLength(1);
    navigator.getGamepads = getGamepads;
    settlingReads(frame);
    press('Down');
    expect(focused()).toBe('moss');
  });

  it('keeps asking for frames after one that throws [sws-5.1]', async () => {
    await launcherPage();
    const { win, waiting, frame, press } = standInWindow();
    mountPadKeys(win);
    settlingReads(frame);
    vi.mocked(document.hasFocus).mockImplementationOnce(() => {
      throw new Error('no answer (test)');
    });
    try {
      frame();
    } catch {
      // Whether the error leaves the frame is not what is asked here.
    }
    expect(waiting).toHaveLength(1);
    press('Down');
    expect(focused()).toBe('moss');
  });

  it.each(PRESSES)('a focus event on the window lets go of $button held then [sws-5.4]', async ({
    button,
    acted,
  }) => {
    const page = await launcherPage();
    const { win, pad, frame, set, press, gainFocus } = standInWindow();
    mountPadKeys(win);
    settlingReads(frame);
    setButton(pad, button, true);
    gainFocus();
    frame();
    set(button, false);
    expect(acted(page)).toBe(0);
    press(button);
    expect(acted(page)).toBe(1);
  });

  it('a focus event at a control lets go of nothing: A held on it opens its world once [sws-5.4]', async () => {
    const { open } = await launcherPage();
    const { win, frame, set } = standInWindow();
    mountPadKeys(win);
    settlingReads(frame);
    set('A', true);
    at('fern').dispatchEvent(new Event('focus'));
    set('A', false);
    expect(open.mock.calls).toEqual([[FERN.id]]);
  });

  it('the focus moving to another control lets go of nothing: B held then closes once [sws-5.4]', async () => {
    const { close } = await launcherPage();
    const { win, frame, set } = standInWindow();
    mountPadKeys(win);
    settlingReads(frame);
    set('B', true);
    at('moss').focus();
    set('B', false);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('acts on no press while the overlay it was given is open, and acts once it is closed [sws-6.2]', async () => {
    await launcherPage();
    const { win, frame, press } = standInWindow();
    let open = true;
    mountPadKeys(win, () => open);
    settlingReads(frame);
    press('Down');
    expect(focused()).toBe('fern');
    open = false;
    press('Down');
    expect(focused()).toBe('moss');
  });
});
