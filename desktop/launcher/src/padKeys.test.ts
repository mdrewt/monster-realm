// @vitest-environment happy-dom
// The launcher's pad keys over the real launcher pages: the arrows and Escape as the keyboard gives
// them, A on the focused control, the frames of the page (the delete question, a message), no press
// taken while the window lacks the focus, and the keyboard A asks for on a text field: the shell's,
// else the page's own.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VBUTTONS, type VButton } from '../../../client/src/input/buttons';
import type { PadLike } from '../../../client/src/input/gamepadSource';
import { PAD_DEFAULT_BINDINGS } from '../../../client/src/input/padBindings';
import { padGlyph } from '../../../client/src/input/padGlyphs';
import type { FieldRect, KeyboardAnswer } from '../../../client/src/platform/keyboard';
import { t } from '../../../client/src/ui/i18n/resolver';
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
import { createFrames, type FrameSpec, topFrame } from './frames';
import { mountOfficialEntry } from './officialEntry';
import { createPadKeys, mountPadKeys } from './padKeys';
import type { WorldEntry } from './worldEntry';
import { mountWorldList } from './worldList';
import { mountWorldSettings } from './worldSettings';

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
  doorField: 'input[data-field="password"]',
  join: 'button[data-action="join"]',
  close: 'button[data-action="close"]',
  stored: 'button[data-stored]',
  official: 'button[data-action="official"]',
  ruleOpen: 'input[type="radio"][value="open"]',
  ruleGuarded: 'input[type="radio"][value="password"]',
  hostField: 'input[data-password]',
  address: 'select[data-address]',
  openFriends: 'button[data-action="open-friends"]',
  invite: 'textarea[data-invite]',
  back: 'button[data-action="back"]',
  showGame: 'button[data-action="show-game"]',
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
/** The same while the panel's world is being played. */
const PLAYED_PANEL_ORDER: readonly ControlName[] = [
  'ruleOpen',
  'ruleGuarded',
  'hostField',
  'address',
  'openFriends',
  'back',
  'showGame',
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

/** The page's frames: one for the whole file, as the launcher has one for its page. */
const frames = createFrames(document);

/** Close every open frame by its first choice, so that none outlives its page. */
function closeFrames(): void {
  for (let i = 0; i < 5; i += 1) topFrame(document)?.querySelector('button')?.click();
}

/** The `data-action` of the focused button. */
const focusedAction = (): string | undefined =>
  (document.activeElement as HTMLElement | null)?.dataset.action;

interface Held<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(reason: unknown): void;
}

function held<T>(): Held<T> {
  let resolve: (value: T) => void = () => undefined;
  let reject: (reason: unknown) => void = () => undefined;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

/** Drain the microtask queue so a settled bridge answer has been applied. */
async function settle(): Promise<void> {
  for (let i = 0; i < 40; i += 1) await Promise.resolve();
}

interface PageOptions {
  readonly openHosted?: () => Promise<OpenWorldResult>;
  readonly openOfficial?: () => Promise<OpenWorldResult>;
  /** What the shell answers the address form. */
  readonly openWorld?: () => Promise<OpenWorldResult>;
  readonly telemetry?: (id: string, on?: boolean) => Promise<TelemetryResult>;
  readonly addresses?: readonly string[];
  /** The invite of a world that is open to friends; left out, it is closed to them. */
  readonly invite?: string;
  /** The world being played; left out, there is none. */
  readonly hosted?: WorldSummary;
}

/** The launcher's start page over a fake shell, with a world's Friends button showing its panel in
 *  the place of the start page. The focus is on the first world. */
async function launcherPage(options: PageOptions = {}) {
  const accept = (): Promise<OpenWorldResult> => Promise.resolve({ ok: true });
  const status: FriendsStatus = {
    access: null,
    passwordSet: false,
    addresses: options.addresses ?? ADDRESSES,
    open: options.invite === undefined ? null : { address: ADDRESSES[0], invite: options.invite },
  };
  const answer = (): Promise<FriendsResult> => Promise.resolve({ ok: true, status });
  const friends = {
    hosted: vi.fn(() => Promise.resolve(options.hosted ?? null)),
    status: vi.fn((_id: string) => answer()),
    open: vi.fn((_id: string, _request: FriendsRequest) => answer()),
    close: vi.fn(answer),
    copyInvite: vi.fn(() => Promise.resolve(true)),
    showGame: vi.fn(() => Promise.resolve()),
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
  const openWorld = vi.fn((_entry: WorldEntry, _typed?: string) => (options.openWorld ?? accept)());
  const openOfficial = vi.fn(options.openOfficial ?? accept);
  const close = vi.fn((): void => undefined);

  closeFrames();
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
    frames,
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

/** How many reads act on nothing after the pad keys are made, and after a keyboard of the shell's. */
const SETTLING_READS = 30;

/** Run `read` once for each settling read, or `count` times. */
function settlingReads(read: () => void, count = SETTLING_READS): void {
  for (let i = 0; i < count; i += 1) read();
}

interface RigOptions {
  /** How many reads the rig makes before it is handed over: every settling read by default. */
  readonly reads?: number;
  /** The first of those reads at which the browser lists the pad. */
  readonly listedFrom?: number;
  /** Whether the overlay is open, as the launcher's bridge says; left out, there is no verb. */
  readonly overlayOpen?: () => boolean;
  /** The shell's keyboard, as the launcher's bridge asks for it; left out, there is no verb. */
  readonly showKeyboard?: (field: FieldRect) => Promise<KeyboardAnswer>;
}

/** Pad keys over one pad, past their settling reads; each change is followed by one frame. */
function padRig(
  pad: FakePad = fakePad(),
  { reads = SETTLING_READS, listedFrom = 1, overlayOpen, showKeyboard }: RigOptions = {},
) {
  let pads: readonly (PadLike | null)[] = [];
  const keys = createPadKeys({ doc: document, getPads: () => pads, overlayOpen, showKeyboard });
  /** The pads the browser lists from the next read on. */
  const list = (...listed: FakePad[]): void => {
    pads = listed;
  };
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
  return { pad, keys, list, hold, letGo, press, stick };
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

/** The text fields a player can type in. */
const TEXT_FIELDS = ['newWorld', 'uri', 'db', 'doorField', 'hostField'] as const;
type TextFieldName = (typeof TEXT_FIELDS)[number];
const PASSWORD_FIELDS = ['doorField', 'hostField'] as const;

/** Where `pageWithField` says its field is drawn. */
const RECT: FieldRect = { x: 26.5, y: 133, width: 177, height: 21 };

/** The page that shows the text field `name`, which has the focus. */
async function pageWithField(name: TextFieldName) {
  const why = 'required';
  const needsPassword: OpenWorldResult = {
    ok: false,
    reason: 'no password (test)',
    password: why,
  };
  const page = await (name === 'hostField'
    ? friendsPanel()
    : launcherPage(
        name === 'doorField' ? { openWorld: () => Promise.resolve(needsPassword) } : {},
      ));
  if (name === 'doorField') {
    at('stored').click();
    await settle();
    page.openWorld.mockClear();
  }
  const field = at<HTMLInputElement>(name);
  field.focus();
  vi.spyOn(field, 'getBoundingClientRect').mockReturnValue(
    new DOMRect(RECT.x, RECT.y, RECT.width, RECT.height),
  );
  return { ...page, field };
}

/** A shell's keyboard whose answers the test gives: `asks[n]` is request number `n`. */
function shellKeyboard() {
  const asks: Held<KeyboardAnswer>[] = [];
  const show = vi.fn((_field: FieldRect): Promise<KeyboardAnswer> => {
    const ask = held<KeyboardAnswer>();
    asks.push(ask);
    return ask.promise;
  });
  return { show, asks };
}

/** A request for the shell's keyboard over the field `name`, not yet answered. */
async function askedOn(name: TextFieldName, options: RigOptions = {}) {
  const page = await pageWithField(name);
  const shell = shellKeyboard();
  const rig = padRig(fakePad(), { ...options, showKeyboard: shell.show });
  rig.press('A');
  expect(shell.show).toHaveBeenCalledTimes(1);
  return { ...page, ...shell, ...rig };
}

/** Whether the page's own keyboard is drawn. */
const keyboardOpen = (): boolean => document.querySelector('.mr-keys') !== null;

/** The key of the page's keyboard the pad is on. */
const cursor = (): string | undefined =>
  document.querySelector<HTMLElement>('.mr-keys .is-active')?.dataset.key;

/** The page's own keyboard, opened with A over the field `name` in a shell that has none. */
async function typingOn(name: TextFieldName, options: RigOptions = {}) {
  const page = await pageWithField(name);
  const rig = padRig(fakePad(), options);
  rig.press('A');
  expect(keyboardOpen()).toBe(true);
  return { ...page, ...rig };
}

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
  closeFrames();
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

  it('does nothing on the read-only invite [sws-5.2]', async () => {
    await friendsPanel({ invite: 'an invite (test)' });
    const { show } = shellKeyboard();
    const { press } = padRig(fakePad(), { showKeyboard: show });
    at('invite').focus();
    press('A');
    await settle();
    expect(show).not.toHaveBeenCalled();
    expect(keyboardOpen()).toBe(false);
    expect(at<HTMLTextAreaElement>('invite').value).toBe('an invite (test)');
    expect(focused()).toBe('invite');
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

describe('pad keys: the button back to the game', () => {
  it.each([
    { button: 'Right', expected: forwards(PLAYED_PANEL_ORDER) },
    { button: 'Left', expected: backwards(PLAYED_PANEL_ORDER) },
  ] as const)('$button reaches it in document order while the world is played [rb-197.3]', async ({
    button,
    expected,
  }) => {
    await friendsPanel({ hosted: FERN });
    const { press } = padRig();
    at('ruleOpen').focus();
    expect(walk(press, button, PLAYED_PANEL_ORDER.length)).toEqual(expected);
  });

  it('a walk skips it while the world is not played [rb-197.3]', async () => {
    await friendsPanel({ hosted: MOSS });
    const { press } = padRig();
    expect(at('showGame')).not.toBeNull();
    at('back').focus();
    press('Right');
    expect(focused()).toBe('telemetry');
  });

  it('A presses it once, as it is let go [rb-197.3]', async () => {
    const { friends } = await friendsPanel({ hosted: FERN });
    const { keys, hold, letGo } = padRig();
    at('showGame').focus();
    hold('A');
    keys.poll();
    expect(friends.showGame).not.toHaveBeenCalled();
    letGo('A');
    keys.poll();
    expect(friends.showGame).toHaveBeenCalledTimes(1);
  });

  it('A held as the window gains the focus presses nothing when it is let go [rb-197.3]', async () => {
    const { friends } = await friendsPanel({ hosted: FERN });
    const { pad, keys, letGo, press } = padRig();
    at('showGame').focus();
    setButton(pad, 'A', true);
    keys.windowFocused();
    keys.poll();
    letGo('A');
    expect(friends.showGame).not.toHaveBeenCalled();
    press('A');
    expect(friends.showGame, 'control: pressed again').toHaveBeenCalledTimes(1);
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
  /** The question about the second world, opened with A on its Delete button. */
  async function askedAboutMoss() {
    const page = await launcherPage();
    const rig = padRig();
    at('mossDelete').focus();
    rig.press('A');
    await settle();
    expect(topFrame(document)).not.toBeNull();
    return { ...page, ...rig };
  }

  it('A opens the question about that world, on Cancel, and asks the shell nothing [rb-198.1]', async () => {
    const { remove } = await askedAboutMoss();
    const title = topFrame(document)?.querySelector('h2')?.textContent;
    expect(title).toContain(MOSS.name);
    expect(title).not.toContain(FERN.name);
    expect(focusedAction()).toBe('cancel-delete');
    expect(remove).not.toHaveBeenCalled();
  });

  it('Right, then A, deletes that world once and no other [rb-198.2]', async () => {
    const { remove, press } = await askedAboutMoss();
    press('Right');
    expect(focusedAction()).toBe('confirm-delete');
    press('A');
    await settle();
    expect(remove.mock.calls).toEqual([[MOSS.id]]);
    expect(topFrame(document)).toBeNull();
  });

  it.each([
    'A',
    'B',
  ] as const)('%s on Cancel closes the question, deletes nothing and leaves the launcher open [rb-198.3]', async (button) => {
    const { remove, close, press } = await askedAboutMoss();
    press(button);
    await settle();
    expect(topFrame(document)).toBeNull();
    expect(remove).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
    expect(focused()).toBe('mossDelete');
    press('B');
    expect(close, 'control: B with no question').toHaveBeenCalledTimes(1);
  });

  it('one press of any button on any control asks for no removal and types no Enter or Delete [sws-5.3] [rb-198.3]', async () => {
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

describe('pad keys: while a frame is open', () => {
  const MESSAGE: FrameSpec = {
    title: 'The world closed (test)',
    text: 'its process ended (test)',
    choices: [{ action: 'close-message', label: 'Close' }],
  };
  const closeButton = (): HTMLButtonElement =>
    document.querySelector<HTMLButtonElement>('button[data-action="close-message"]')!;

  /** Show a message; what it returns counts how often it was closed. */
  function showMessage() {
    const closed = vi.fn();
    void frames.show(MESSAGE).then(closed);
    return closed;
  }

  /** The question about the first world, by a click on its Delete button. */
  async function question() {
    const page = await launcherPage();
    const rig = padRig();
    at('fernDelete').focus();
    at('fernDelete').click();
    rig.keys.poll();
    return { ...page, ...rig };
  }

  it.each([
    'Up',
    'Down',
    'Left',
    'Right',
  ] as const)('%s walks the buttons of the frame alone, wrapping [rb-198.6]', async (button) => {
    const { press } = await question();
    const walked = Array.from({ length: 3 }, () => {
      press(button);
      return focusedAction();
    });
    expect(walked).toEqual(['confirm-delete', 'cancel-delete', 'confirm-delete']);
  });

  it.each([
    'Up',
    'Down',
    'Left',
    'Right',
  ] as const)('%s with the focus on the body goes to a button of the frame [rb-198.6]', async (button) => {
    const { press } = await question();
    (document.activeElement as HTMLElement).blur();
    expect(focused()).toBe('none');
    press(button);
    expect(['cancel-delete', 'confirm-delete']).toContain(focusedAction());
  });

  it.each([
    { button: 'A', seen: true },
    { button: 'A', seen: false },
    { button: 'B', seen: true },
    { button: 'B', seen: false },
  ] as const)('$button held since before a message opened closes nothing when it is let go, read before it: $seen [rb-198.5]', async ({
    button,
    seen,
  }) => {
    const { open, close } = await launcherPage();
    const { pad, keys, letGo, press } = padRig();
    setButton(pad, button, true);
    if (seen) keys.poll();
    const closed = showMessage();
    keys.poll();
    letGo(button);
    await settle();
    expect(closed).not.toHaveBeenCalled();
    expect(topFrame(document)).not.toBeNull();
    expect(open).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
    press(button);
    await settle();
    expect(closed, 'control: pressed again').toHaveBeenCalledTimes(1);
  });

  it('A on the Close of a message closes it once and opens no world behind it [rb-198.5]', async () => {
    const { open } = await launcherPage();
    const { keys, press } = padRig();
    const closed = showMessage();
    keys.poll();
    press('A');
    keys.poll();
    await settle();
    expect(closed.mock.calls).toEqual([['close-message']]);
    expect(topFrame(document)).toBeNull();
    expect(open).not.toHaveBeenCalled();
    press('A');
    expect(open.mock.calls, 'control: pressed again').toEqual([[FERN.id]]);
  });

  it.each(
    PRESSES,
  )('$button held as a message closes acts behind it only once pressed again [rb-198.6]', async ({
    button,
    acted,
  }) => {
    const page = await launcherPage();
    const { pad, keys, letGo, press } = padRig();
    showMessage();
    keys.poll();
    setButton(pad, button, true);
    closeButton().click();
    await settle();
    expect(focused()).toBe('fern');
    keys.poll();
    expect(acted(page)).toBe(0);
    letGo(button);
    expect(acted(page), 'its release').toBe(0);
    press(button);
    expect(acted(page)).toBe(1);
  });

  it.each([
    { where: 'in front', front: true },
    { where: 'without the focus', front: false },
  ])('a frame closes the page`s own keyboard and keeps the text, in a window $where [rb-198.6]', async ({
    front,
  }) => {
    const { field, keys, press } = await typingOn('uri');
    press('A');
    expect(field.value).toBe('q');
    inFront = front;
    showMessage();
    keys.poll();
    expect(keyboardOpen()).toBe(false);
    expect(field.value).toBe('q');
    expect(topFrame(document)).not.toBeNull();
  });
});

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

describe('pad keys: A on a text field asks the shell for its keyboard', () => {
  it.each(
    TEXT_FIELDS,
  )('asks once over %s as A is let go, with its four numbers and nothing else [sws-8.1] [sws-8.2]', async (name) => {
    const { field, create, openWorld, friends } = await pageWithField(name);
    const { show } = shellKeyboard();
    const { keys, hold, letGo } = padRig(fakePad(), { showKeyboard: show });
    field.value = 'Dew Point';
    hold('A');
    keys.poll();
    expect(show).not.toHaveBeenCalled();
    letGo('A');
    keys.poll();
    await settle();
    expect(show.mock.calls).toStrictEqual([[RECT]]);
    expect(keyboardOpen()).toBe(false);
    expect(field.value).toBe('Dew Point');
    expect(focused()).toBe(name);
    expect(create).not.toHaveBeenCalled();
    expect(openWorld).not.toHaveBeenCalled();
    expect(friends.open).not.toHaveBeenCalled();
  });

  it('asks nothing when the focus moves to another field before A is let go [sws-8.1]', async () => {
    await pageWithField('uri');
    const { show } = shellKeyboard();
    const { hold, letGo, press } = padRig(fakePad(), { showKeyboard: show });
    hold('A');
    at('db').focus();
    letGo('A');
    expect(show).not.toHaveBeenCalled();
    press('A');
    expect(show, 'control: pressed there').toHaveBeenCalledTimes(1);
  });

  it.each(
    VBUTTONS,
  )('%s acts nowhere while the request is pending, on a later read too [sws-8.1]', async (button) => {
    const { show, close, openWorld, keys, press } = await askedOn('uri');
    const heard = vi.fn();
    startPage().addEventListener('keydown', heard);
    press(button);
    keys.poll();
    keys.poll();
    press(button);
    await settle();
    expect(focused()).toBe('uri');
    expect(show).toHaveBeenCalledTimes(1);
    expect(keyboardOpen()).toBe(false);
    expect(heard).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
    expect(openWorld).not.toHaveBeenCalled();
  });

  it('stays pending through a window without the focus [sws-8.1]', async () => {
    const { asks, keys, press } = await askedOn('uri');
    inFront = false;
    press('Down');
    inFront = true;
    keys.windowFocused();
    press('Down');
    expect(focused()).toBe('uri');
    asks[0].resolve('unavailable');
    await settle();
    expect(keyboardOpen()).toBe(true);
  });

  it('is given up when the focus leaves the field: the pad acts, and a late answer opens nothing [sws-8.1]', async () => {
    const { asks, keys, press } = await askedOn('uri');
    at('moss').focus();
    keys.poll();
    press('Down');
    expect(focused()).toBe('newWorld');
    at('uri').focus();
    asks[0].resolve('unavailable');
    await settle();
    expect(keyboardOpen()).toBe(false);
  });

  it('is not given up while the window lacks the focus, wherever the focus is [sws-8.1]', async () => {
    const { asks, keys, press } = await askedOn('uri');
    inFront = false;
    at('moss').focus();
    keys.poll();
    at('uri').focus();
    inFront = true;
    press('Down');
    expect(focused()).toBe('uri');
    asks[0].resolve('unavailable');
    await settle();
    expect(keyboardOpen()).toBe(true);
  });

  it('is given up as the window gains the focus with the focus off the field [sws-8.1]', async () => {
    const { keys, press } = await askedOn('uri');
    inFront = false;
    at('moss').focus();
    keys.poll();
    inFront = true;
    keys.poll();
    press('Down');
    expect(focused()).toBe('newWorld');
  });

  it('is given up when the focus leaves the field under an open overlay [sws-8.1]', async () => {
    let open = false;
    const { asks, keys } = await askedOn('uri', { overlayOpen: () => open });
    open = true;
    at('db').focus();
    keys.poll();
    at('uri').focus();
    asks[0].resolve('unavailable');
    await settle();
    expect(keyboardOpen()).toBe(false);
  });

  it.each<{ label: string; end: (ask: Held<KeyboardAnswer>) => void }>([
    { label: 'answer of unavailable', end: (ask) => ask.resolve('unavailable') },
    { label: 'rejection', end: (ask) => ask.reject(new Error('refused (test)')) },
  ])('a press on the read after the late $label of a request given up acts [sws-8.1]', async ({
    end,
  }) => {
    const { asks, keys, press } = await askedOn('uri');
    at('moss').focus();
    keys.poll();
    end(asks[0]);
    await settle();
    press('Down');
    expect(focused()).toBe('newWorld');
  });

  it.each<{ label: string; end: (ask: Held<KeyboardAnswer>) => void }>([
    { label: 'answer of unavailable', end: (ask) => ask.resolve('unavailable') },
    { label: 'answer of closed', end: (ask) => ask.resolve('closed') },
    { label: 'answer of busy', end: (ask) => ask.resolve('busy') },
    { label: 'rejection', end: (ask) => ask.reject(new Error('refused (test)')) },
  ])('the late $label of a request given up ends no later one [sws-8.1]', async ({ end }) => {
    const { show, asks, keys, press } = await askedOn('uri');
    at('db').focus();
    keys.poll();
    press('A');
    expect(show).toHaveBeenCalledTimes(2);
    end(asks[0]);
    await settle();
    expect(keyboardOpen()).toBe(false);
    press('Down');
    expect(focused(), 'the second is pending').toBe('db');
    asks[1].resolve('unavailable');
    await settle();
    expect(keyboardOpen()).toBe(true);
  });
});

/** The shells that draw no keyboard. */
const NO_SHELL_KEYBOARD: { label: string; showKeyboard: RigOptions['showKeyboard'] }[] = [
  { label: 'answers unavailable', showKeyboard: () => Promise.resolve('unavailable') },
  {
    label: 'rejects',
    showKeyboard: () => Promise.reject(new Error('refused (test)')),
  },
  {
    label: 'throws',
    showKeyboard: () => {
      throw new Error('refused (test)');
    },
  },
  { label: 'is missing', showKeyboard: undefined },
];

describe('pad keys: how a request for the shell`s keyboard ends', () => {
  it.each(
    NO_SHELL_KEYBOARD,
  )('the page`s own keyboard opens when the verb $label, and takes the next press [sws-8.1]', async ({
    showKeyboard,
  }) => {
    const { field } = await pageWithField('db');
    const { press } = padRig(fakePad(), { showKeyboard });
    press('A');
    await settle();
    expect(keyboardOpen()).toBe(true);
    expect(cursor()).toBe('q');
    press('Right');
    expect(cursor()).toBe('w');
    press('A');
    expect(field.value).toBe('w');
    expect(focused()).toBe('db');
  });

  it('with no verb the page`s keyboard opens in the read that lets go of A, not before [sws-8.1]', async () => {
    await pageWithField('uri');
    const { hold, letGo } = padRig();
    hold('A');
    expect(keyboardOpen()).toBe(false);
    letGo('A');
    expect(keyboardOpen()).toBe(true);
  });

  it.each([
    { where: 'in front', front: true },
    { where: 'without the focus', front: false },
  ])('unavailable opens nothing once the focus has left the field, in a window $where [sws-8.1]', async ({
    front,
  }) => {
    const { asks, keys } = await askedOn('uri');
    inFront = front;
    at('db').focus();
    asks[0].resolve('unavailable');
    await settle();
    keys.poll();
    expect(keyboardOpen()).toBe(false);
  });

  it('B pressed since the last read is no press on the keyboard that unavailable opens [sws-8.1]', async () => {
    const { pad, asks, keys, press, letGo } = await askedOn('uri');
    setButton(pad, 'B', true);
    asks[0].resolve('unavailable');
    await settle();
    keys.poll();
    expect(keyboardOpen()).toBe(true);
    letGo('B');
    press('B');
    expect(keyboardOpen(), 'control: pressed again').toBe(false);
  });

  it('A held as unavailable opens the keyboard types nothing, nor does its release [sws-8.1]', async () => {
    const { field, asks, keys, hold, letGo, press } = await askedOn('uri');
    hold('A');
    asks[0].resolve('unavailable');
    await settle();
    keys.poll();
    letGo('A');
    expect(keyboardOpen()).toBe(true);
    expect(field.value).toBe('');
    press('A');
    expect(field.value, 'control: pressed again').toBe('q');
  });

  describe.each(['closed', 'busy'] as const)('on the answer %s', (answer) => {
    it('nothing opens and the text stays [sws-8.1]', async () => {
      const { field, show, asks, keys } = await askedOn('uri');
      field.value = 'Dew Point';
      asks[0].resolve(answer);
      await settle();
      settlingReads(() => keys.poll());
      expect(keyboardOpen()).toBe(false);
      expect(field.value).toBe('Dew Point');
      expect(show).toHaveBeenCalledTimes(1);
    });

    it('B pressed since the last read and still held closes nothing when it is let go [sws-8.1]', async () => {
      const { pad, close, asks, keys, letGo, press } = await askedOn('uri');
      setButton(pad, 'B', true);
      asks[0].resolve(answer);
      await settle();
      settlingReads(() => keys.poll(), SETTLING_READS + 5);
      letGo('B');
      expect(close).not.toHaveBeenCalled();
      press('B');
      expect(close, 'control: pressed again').toHaveBeenCalledTimes(1);
    });

    it('B down on a pad listed again 20 reads later closes nothing when it is let go [sws-8.1]', async () => {
      const { pad, close, asks, keys, list, letGo, press } = await askedOn('uri');
      list();
      keys.poll();
      asks[0].resolve(answer);
      await settle();
      settlingReads(() => keys.poll(), 20);
      setButton(pad, 'B', true);
      list(pad);
      settlingReads(() => keys.poll(), 15);
      letGo('B');
      expect(close).not.toHaveBeenCalled();
      press('B');
      expect(close, 'control: pressed again').toHaveBeenCalledTimes(1);
    });

    it('a press on read 30 after it does nothing, nor does its release [sws-8.1]', async () => {
      const { asks, keys, press } = await askedOn('uri');
      asks[0].resolve(answer);
      await settle();
      settlingReads(() => keys.poll(), SETTLING_READS - 1);
      press('Down');
      expect(focused()).toBe('uri');
      press('Down');
      expect(focused(), 'control: pressed again').toBe('db');
    });

    it('a press on read 31 after it acts [sws-8.1]', async () => {
      const { asks, keys, press } = await askedOn('uri');
      asks[0].resolve(answer);
      await settle();
      settlingReads(() => keys.poll());
      press('Down');
      expect(focused()).toBe('db');
    });

    /** The answer given under an open overlay, and more than the settling reads made under it. The
     *  browser lists no pad meanwhile when `listed` is false. */
    async function answeredUnderOverlay(listed: boolean) {
      let open = false;
      const asked = await askedOn('uri', { overlayOpen: () => open });
      open = true;
      if (!listed) asked.list();
      asked.keys.poll();
      asked.asks[0].resolve(answer);
      await settle();
      settlingReads(() => asked.keys.poll(), SETTLING_READS + 5);
      const closeOverlay = (): void => {
        open = false;
      };
      return { ...asked, closeOverlay };
    }

    it('B down on a pad listed again 20 reads after the overlay closed closes nothing when it is let go [sws-8.1]', async () => {
      const { pad, close, keys, list, letGo, press, closeOverlay } =
        await answeredUnderOverlay(false);
      closeOverlay();
      settlingReads(() => keys.poll(), 20);
      setButton(pad, 'B', true);
      list(pad);
      settlingReads(() => keys.poll(), 15);
      letGo('B');
      expect(close).not.toHaveBeenCalled();
      press('B');
      expect(close, 'control: pressed again').toHaveBeenCalledTimes(1);
    });

    it('a press on read 30 after the overlay closed does nothing, nor does its release [sws-8.1]', async () => {
      const { keys, press, closeOverlay } = await answeredUnderOverlay(true);
      closeOverlay();
      settlingReads(() => keys.poll(), SETTLING_READS - 1);
      press('Down');
      expect(focused()).toBe('uri');
      press('Down');
      expect(focused(), 'control: pressed again').toBe('db');
    });

    it('a press on read 31 after the overlay closed acts [sws-8.1]', async () => {
      const { keys, press, closeOverlay } = await answeredUnderOverlay(true);
      closeOverlay();
      settlingReads(() => keys.poll());
      press('Down');
      expect(focused()).toBe('db');
    });

    it('late, to a request given up: B down on a pad listed again 5 reads later closes nothing when it is let go [sws-8.1]', async () => {
      const { pad, close, asks, keys, list, letGo, press } = await askedOn('uri');
      at('moss').focus();
      list();
      keys.poll();
      asks[0].resolve(answer);
      await settle();
      settlingReads(() => keys.poll(), 5);
      setButton(pad, 'B', true);
      list(pad);
      settlingReads(() => keys.poll());
      letGo('B');
      expect(close).not.toHaveBeenCalled();
      press('B');
      expect(close, 'control: pressed again').toHaveBeenCalledTimes(1);
    });
  });
});

describe('pad keys: the read that lets go of A on a text field ends there', () => {
  /** Another change of a button in that read, on the pad that holds A (0) or on a second one. */
  const CHANGES: { change: string; on: 0 | 1; button: VButton; down: boolean }[] = [
    { change: 'Down pressed', on: 0, button: 'Down', down: true },
    { change: 'Down pressed on a second pad', on: 1, button: 'Down', down: true },
    { change: 'B let go', on: 0, button: 'B', down: false },
    { change: 'B let go on a second pad', on: 1, button: 'B', down: false },
  ];

  /** A held on the address field, then let go in one read with the other change. */
  async function changedInOneRead(
    { on, button, down }: (typeof CHANGES)[number],
    options: RigOptions = {},
  ) {
    const page = await pageWithField('uri');
    const pads = [fakePad(0), fakePad(1)];
    const rig = padRig(pads[0], options);
    rig.list(...pads);
    rig.keys.poll();
    setButton(pads[on], button, !down);
    rig.hold('A');
    setButton(pads[on], button, down);
    rig.letGo('A');
    return { ...page, ...rig };
  }

  it.each(CHANGES)('$change as the shell is asked acts nowhere [sws-8.1]', async (change) => {
    const { show } = shellKeyboard();
    const { close, keys } = await changedInOneRead(change, { showKeyboard: show });
    keys.poll();
    expect(show).toHaveBeenCalledTimes(1);
    expect(focused()).toBe('uri');
    expect(close).not.toHaveBeenCalled();
  });

  it.each(
    CHANGES,
  )('$change as the page`s keyboard opens acts nowhere [sws-8.1]', async (change) => {
    const { close, keys } = await changedInOneRead(change);
    keys.poll();
    expect(keyboardOpen()).toBe(true);
    expect(cursor()).toBe('q');
    expect(focused()).toBe('uri');
    expect(close).not.toHaveBeenCalled();
  });

  it('a button held as the page`s keyboard opens acts once released and pressed again [sws-8.1]', async () => {
    const { letGo, press } = await changedInOneRead(CHANGES[0]);
    letGo('Down');
    expect(cursor()).toBe('q');
    press('Down');
    expect(cursor()).toBe('a');
  });

  it('the stick pushed as the page`s keyboard opens moves its cursor only once centred and pushed again [sws-8.1]', async () => {
    await pageWithField('uri');
    const { pad, keys, hold, letGo, stick } = padRig();
    hold('A');
    pad.axes[1] = 1;
    letGo('A');
    keys.poll();
    expect(keyboardOpen()).toBe(true);
    expect(cursor()).toBe('q');
    stick(1, 1);
    stick(1, 0);
    expect(cursor(), 'rolled to the right').toBe('q');
    stick(0, 0);
    stick(1, 0);
    expect(cursor(), 'centred, then pushed').toBe('w');
    expect(focused()).toBe('uri');
  });
});

describe('pad keys: while the page`s own keyboard is open', () => {
  it.each(TEXT_FIELDS)('the pad types in and deletes from %s [sws-8.1]', async (name) => {
    const { field, hold, letGo, press } = await typingOn(name);
    hold('A');
    expect(field.value).toBe('q');
    letGo('A');
    expect(field.value, 'its release').toBe('q');
    press('Y');
    press('Right');
    press('A');
    expect(field.value).toBe('q w');
    press('X');
    expect(field.value).toBe('q ');
    expect(focused()).toBe(name);
  });

  it.each([
    { button: 'Up', to: '1' },
    { button: 'Down', to: 'a' },
    { button: 'Left', to: 'p' },
    { button: 'Right', to: 'w' },
  ] as const)('$button moves over its keys and not the focus [sws-8.1]', async ({ button, to }) => {
    const { press } = await typingOn('uri');
    const heard = vi.fn();
    startPage().addEventListener('keydown', heard);
    press(button);
    expect(cursor()).toBe(to);
    expect(focused()).toBe('uri');
    expect(heard).not.toHaveBeenCalled();
  });

  it('B closes it, keeps the text and is no Escape; the next B is [sws-8.1]', async () => {
    const { field, close, hold, letGo, press } = await typingOn('uri');
    press('A');
    hold('B');
    expect(keyboardOpen()).toBe(false);
    expect(field.value).toBe('q');
    letGo('B');
    expect(close).not.toHaveBeenCalled();
    press('B');
    expect(close).toHaveBeenCalledTimes(1);
    expect(focused()).toBe('uri');
  });

  it('Start closes it and creates the typed world once [sws-8.1]', async () => {
    const { create, hold, letGo, press } = await typingOn('newWorld');
    press('A');
    hold('Start');
    expect(keyboardOpen()).toBe(false);
    expect(create.mock.calls).toEqual([['q']]);
    await settle();
    letGo('Start');
    await settle();
    expect(create, 'its release').toHaveBeenCalledTimes(1);
    expect(keyboardOpen()).toBe(false);
  });

  it.each([
    'uri',
    'db',
  ] as const)('Start on %s joins the typed address once [sws-8.1]', async (name) => {
    const { openWorld, hold, letGo } = await typingOn(name);
    at<HTMLInputElement>('uri').value = TYPED.uri;
    at<HTMLInputElement>('db').value = TYPED.db;
    hold('Start');
    expect(keyboardOpen()).toBe(false);
    expect(openWorld.mock.calls).toEqual([[TYPED]]);
    await settle();
    letGo('Start');
    await settle();
    expect(openWorld, 'its release').toHaveBeenCalledTimes(1);
  });

  it('Start on the server password joins that server with it once [sws-8.1]', async () => {
    const { openWorld, press } = await typingOn('doorField');
    press('A');
    press('Start');
    await settle();
    expect(openWorld.mock.calls).toEqual([[STORED, 'q']]);
  });

  it('Start on the friends password closes it, keeps the text and opens nothing to friends [sws-8.1]', async () => {
    const { field, friends, hold, letGo, press } = await typingOn('hostField');
    // With a rule chosen and a password typed, the panel's own button would open the world.
    at<HTMLInputElement>('ruleGuarded').checked = true;
    press('A');
    hold('Start');
    await settle();
    expect(keyboardOpen()).toBe(false);
    expect(field.value).toBe('q');
    expect(friends.open).not.toHaveBeenCalled();
    letGo('Start');
    await settle();
    expect(friends.open, 'its release').not.toHaveBeenCalled();
  });

  it('an A in the read where the focus has left the field closes it and types nothing [sws-8.1]', async () => {
    const { field, hold, letGo } = await typingOn('uri');
    at('db').focus();
    hold('A');
    expect(keyboardOpen()).toBe(false);
    letGo('A');
    expect(keyboardOpen(), 'its release').toBe(false);
    expect([field.value, at<HTMLInputElement>('db').value]).toEqual(['', '']);
  });

  it.each([
    { change: 'removed', front: true, apply: (panel: HTMLElement) => panel.replaceChildren() },
    { change: 'removed', front: false, apply: (panel: HTMLElement) => panel.replaceChildren() },
    {
      change: 'hidden',
      front: true,
      // The rule a browser gives the hidden attribute, which the test's DOM does not.
      apply: (panel: HTMLElement) => {
        panel.hidden = true;
        panel.style.display = 'none';
      },
    },
    {
      change: 'hidden',
      front: false,
      apply: (panel: HTMLElement) => {
        panel.hidden = true;
        panel.style.display = 'none';
      },
    },
  ])('it closes when its panel is $change, the window in front: $front [sws-8.1]', async ({
    front,
    apply,
  }) => {
    const { keys } = await typingOn('hostField');
    inFront = front;
    keys.poll();
    expect(keyboardOpen(), 'control: shown').toBe(true);
    apply(document.querySelector<HTMLElement>('#friends')!);
    keys.poll();
    expect(keyboardOpen()).toBe(false);
  });

  it.each([
    'the overlay is open',
    'the window lacks the focus',
  ] as const)('the pad does nothing on it while %s, and it stays open [sws-8.1]', async (reason) => {
    let away = false;
    const overlayOpen = (): boolean => reason === 'the overlay is open' && away;
    const { field, press } = await typingOn('uri', { overlayOpen });
    const leave = (on: boolean): void => {
      away = on;
      inFront = !(reason === 'the window lacks the focus' && on);
    };
    leave(true);
    for (const button of ['A', 'Right', 'B', 'Start'] as const) press(button);
    expect(keyboardOpen()).toBe(true);
    expect(cursor()).toBe('q');
    expect(field.value).toBe('');
    leave(false);
    press('A');
    expect(field.value, 'control: back').toBe('q');
  });

  it('shows the words of the game`s catalog and the glyphs of the default pad table [sws-8.1]', async () => {
    await typingOn('newWorld');
    const glyphOf = (el: Element | null): string =>
      el?.querySelector('.mr-chip-key')?.textContent ?? '';
    const wordOf = (el: Element | null): string =>
      (el?.textContent ?? '').slice(glyphOf(el).length).trim();
    const keyNamed = (name: string) =>
      document.querySelector<HTMLElement>(`.mr-keys [data-key="${name}"]`);
    const hint = document.querySelector('.mr-keys-hint');
    const glyph = (button: VButton): string => padGlyph(padIndex(button));

    expect([glyphOf(hint), wordOf(hint)]).toEqual([glyph('A'), t('pad.keys.type')]);
    const words = {
      shift: t('pad.keys.shift'),
      page: t('pad.keys.symbols'),
      space: t('pad.keys.space'),
      delete: t('pad.keys.delete'),
      done: t('chrome.chip.done'),
      close: t('chrome.chip.close'),
    };
    for (const [name, word] of Object.entries(words)) {
      expect(wordOf(keyNamed(name)), name).toBe(word);
    }
    const glyphs = {
      space: glyph('Y'),
      left: glyph('LB'),
      right: glyph('RB'),
      delete: glyph('X'),
      done: glyph('Start'),
      close: glyph('B'),
    };
    for (const [name, expected] of Object.entries(glyphs)) {
      expect(glyphOf(keyNamed(name)), name).toBe(expected);
    }
    keyNamed('page')?.click();
    expect(wordOf(keyNamed('page')), 'on the symbols').toBe(t('pad.keys.letters'));
  });
});

describe('pad keys: what is typed stays in its field', () => {
  /** A text that no key, label or world of the page holds. */
  const TYPED_TEXT = 'zq7#zq7';

  /** Every element but `field` whose text, value or attributes hold that text. */
  function leaks(field: Element): string[] {
    const holds = (el: Element): boolean =>
      [
        el.textContent ?? '',
        String((el as HTMLInputElement).value ?? ''),
        ...Array.from(el.attributes, (attribute) => attribute.value),
      ].some((text) => text.includes(TYPED_TEXT));
    return [...document.querySelectorAll('*')]
      .filter((el) => el !== field && holds(el))
      .map((el) => el.outerHTML);
  }

  it.each(
    PASSWORD_FIELDS,
  )('typing on the page`s keyboard shows %s nowhere but masked in the field [sws-8.2]', async (name) => {
    const { field, press } = await typingOn(name);
    field.value = TYPED_TEXT;
    for (const button of ['A', 'Down', 'A', 'B'] as const) {
      press(button);
      expect(leaks(field), `after ${button}`).toEqual([]);
      expect(field.type).toBe('password');
    }
    expect(field.value).toHaveLength(TYPED_TEXT.length + 2);
    expect(keyboardOpen()).toBe(false);
  });

  it.each(
    TEXT_FIELDS,
  )('typing in %s writes nothing to the console, whatever the verb does [sws-8.2]', async (name) => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((method) =>
      vi.spyOn(console, method).mockImplementation(() => {}),
    );
    for (const { label, showKeyboard } of NO_SHELL_KEYBOARD) {
      const { field } = await pageWithField(name);
      const { press } = padRig(fakePad(), { showKeyboard });
      press('A');
      await settle();
      press('A');
      press('B');
      expect(field.value, `the verb ${label}`).toBe('q');
    }
    expect(spies.flatMap((spy) => spy.mock.calls)).toEqual([]);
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

  it('asks for the shell`s keyboard through the verb it was given [sws-8.1]', async () => {
    await pageWithField('uri');
    const { win, frame, press } = standInWindow();
    const { show } = shellKeyboard();
    mountPadKeys(win, () => false, show);
    settlingReads(frame);
    press('A');
    expect(show.mock.calls).toStrictEqual([[RECT]]);
    expect(keyboardOpen()).toBe(false);
  });

  it('opens the page`s own keyboard when it was given no verb [sws-8.1]', async () => {
    const { field } = await pageWithField('uri');
    const { win, frame, press } = standInWindow();
    mountPadKeys(win);
    settlingReads(frame);
    press('A');
    expect(keyboardOpen()).toBe(true);
    press('A');
    expect(field.value).toBe('q');
  });
});
