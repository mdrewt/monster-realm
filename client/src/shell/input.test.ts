// @vitest-environment happy-dom
// shell/input — the keyboard, pad and pointer input paths, reached through the module. Each test
// imports it afresh (vi.resetModules + dynamic imports) with every shell module it drives in the
// same registry, so the stack, the binding tables, the held directions, the pad source, the views
// and the connection are the instances the module reads. Fakes enter only through `mountViews`
// (recording views), `mountFeedback` (a real toast element), `adoptConnection` (a link whose
// reducers record every call and whose session state and frozen flag the test sets),
// `adoptIdentity`, the port installs and the module's own three mounts; the pad enters through a
// stubbed `navigator.getGamepads`. Keys are real events dispatched from elements of a mounted
// `#game-screen` (or from outside it) to the listeners the test registers, Escape in the capture
// phase and every other key in the bubble phase.
import { afterEach, beforeEach, describe, expect, expectTypeOf, it, type Mock, vi } from 'vitest';
import { moveInputToSdk, type WasmDirection } from '../convert/convert';
import { DEFAULT_BINDINGS } from '../input/bindings';
import { dpadDir, VBUTTONS, type VButton } from '../input/buttons';
import { LONG_PRESS_MS } from '../input/longPress';
import { PAD_DEFAULT_BINDINGS } from '../input/padBindings';
import type { PointerClock, PointerSource, PointerTop } from '../input/pointerSource';
import {
  REPEAT_DELAY_MS,
  REPEAT_PERIOD_MS,
  type RouteContext,
  type RouterEffect,
} from '../input/router';
import { SHELL_CONFIG_GLOBAL, type ShellDocument } from '../net/shellDocument';
import type { StoreBattle, StoreBattleMonster } from '../net/store';
import { SHELL_HOST_GLOBAL } from '../platform/shellHost';
import type { CaptureTarget } from '../ui/controlsModel';
import type { RowOp } from '../ui/screens/profileScreen';
import { sessionPadOp } from '../ui/sessionModel';
import { createToast, type ToastChrome } from '../ui/toast';
import type { ViewHandles } from './views';

type InputModule = typeof import('./input');
type SessionModule = typeof import('./session');
type ConnLink = Parameters<SessionModule['adoptConnection']>[0];

const EXPORTS = [
  'applyRouterEffect',
  'cancelControlsCapture',
  'controlsCapture',
  'handleKeyDown',
  'handleKeyUp',
  'mountPointerSource',
  'mountWorldCanvas',
  'mountWorldPrompt',
  'padWindowFocused',
  'pointerPress',
  'pointerTop',
  'pollPad',
  'routeCtx',
  'worldCanvasEl',
];

const ME = 'a1'.repeat(32);
const OWN = 1n;
const PEER = 'b2'.repeat(32);

/** The frame clock the stubbed performance clock answers. */
const clock = { now: 1_000 };

// --- the page ----------------------------------------------------------------------------------

function el(id: string): HTMLElement {
  const found = document.getElementById(id);
  if (found === null) throw new Error(`fixture: #${id} is missing`);
  return found;
}

/** The game screen with two world canvases, a hidden frame holding a button, and a text field
 *  outside the game screen. */
function mountPage(): void {
  document.body.innerHTML =
    '<div id="game-screen">' +
    '<canvas id="world" tabindex="0"></canvas>' +
    '<canvas id="world2" tabindex="0"></canvas>' +
    '<div id="stale-frame"><button id="stale">x</button></div>' +
    '</div>' +
    '<input id="outside" type="text">';
  el('stale-frame').style.display = 'none';
}

/** Focus stranded on a control inside the hidden frame. */
function strandFocus(): void {
  el('stale').focus();
  expect(document.activeElement, 'precondition: focus is stranded in the hidden frame').toBe(
    el('stale'),
  );
}

// --- the recording link ------------------------------------------------------------------------

interface RecordingLink {
  /** What `sessionState()` answers: 'hidden', or a session terminal state. */
  state: string;
  /** What `linkFrozen()` answers. */
  frozen: boolean;
  /** Every reducer call, oldest first: its name and its argument. */
  readonly calls: (readonly [string, unknown])[];
}

function adoptRecordingLink(session: SessionModule): RecordingLink {
  const link: RecordingLink = { state: 'hidden', frozen: false, calls: [] };
  const reducers = new Proxy(
    {},
    {
      get:
        (_target, name) =>
        (args: unknown): Promise<void> => {
          link.calls.push([String(name), args]);
          return Promise.resolve();
        },
    },
  );
  session.adoptConnection({
    linkFrozen: () => link.frozen,
    live: () => ({ reducers }),
    sessionState: () => link.state,
  } as unknown as ConnLink);
  return link;
}

/** The move inputs sent, oldest first. */
const moves = (m: Loaded): unknown[] =>
  m.link.calls
    .filter(([name]) => name === 'enqueueMove')
    .map(([, args]) => (args as { readonly input: unknown }).input);

function dirOf(button: VButton): WasmDirection {
  const dir = dpadDir(button);
  if (dir === undefined) throw new Error(`fixture: ${button} is not a D-pad button`);
  return dir;
}
const NORTH = dirOf('Up');
const SOUTH = dirOf('Down');
const EAST = dirOf('Right');

/** The argument of every `releaseMove` call, oldest first. */
const releases = (m: Loaded): unknown[] =>
  m.link.calls.filter(([name]) => name === 'releaseMove').map(([, args]) => args);
const FACE_NORTH = moveInputToSdk({ Face: NORTH });

// --- the pad -----------------------------------------------------------------------------------

const padButtons: { pressed: boolean }[] = Array.from({ length: 17 }, () => ({ pressed: false }));

function installPad(): void {
  for (const b of padButtons) b.pressed = false;
  Object.defineProperty(navigator, 'getGamepads', {
    configurable: true,
    value: () => [
      {
        index: 0,
        id: 'fake-pad',
        connected: true,
        mapping: 'standard',
        buttons: padButtons,
        axes: [0, 0],
      },
    ],
  });
}

function setPad(index: number, pressed: boolean): void {
  const button = padButtons[index];
  if (button === undefined) throw new Error(`fixture: no pad button ${index}`);
  button.pressed = pressed;
}

/** The first index the default pad table binds to `button`. */
function padIndex(button: VButton): number {
  const index = PAD_DEFAULT_BINDINGS.buttons[button][0];
  if (index === undefined) throw new Error(`fixture: ${button} has no pad index`);
  return index;
}

// --- recording views ---------------------------------------------------------------------------

/** A recording view: `show` and `hide` set its `visible`; every paint is recorded. */
interface FakeView {
  visible: boolean;
  readonly show: Mock<() => void>;
  readonly hide: Mock<() => void>;
  readonly render: Mock<(vm: unknown) => void>;
  readonly setCovered: Mock<(covered: boolean) => void>;
}

function fakeView(): FakeView {
  const view: FakeView = {
    visible: false,
    show: vi.fn((): void => {
      view.visible = true;
    }),
    hide: vi.fn((): void => {
      view.visible = false;
    }),
    render: vi.fn(),
    setCovered: vi.fn(),
  };
  return view;
}

/** Controls as the shell reads it: what waits for a press (the test sets it; each paint copies the
 *  screen state's), the Cancel chip test, the prompt refresh and the strip's hint. */
interface FakeControls extends FakeView {
  capturing: CaptureTarget | null;
  chip: Element | null;
  readonly paint: Mock<(p: { readonly capturing: CaptureTarget | null }) => void>;
  readonly isCancelChip: Mock<(target: EventTarget | null) => boolean>;
  readonly refreshPrompt: Mock<() => void>;
  readonly showHint: Mock<(text: string) => void>;
}

function fakeControls(): FakeControls {
  const view: FakeControls = {
    visible: false,
    show: vi.fn((): void => {
      view.visible = true;
    }),
    hide: vi.fn((): void => {
      view.visible = false;
    }),
    render: vi.fn(),
    setCovered: vi.fn(),
    capturing: null,
    chip: null,
    paint: vi.fn((p: { readonly capturing: CaptureTarget | null }): void => {
      view.capturing = p.capturing;
    }),
    isCancelChip: vi.fn((target: EventTarget | null): boolean => target === view.chip),
    refreshPrompt: vi.fn(),
    showHint: vi.fn(),
  };
  return view;
}

/** The Monsters frame's view as the shell reads it: its outcome line and the line's clear. */
interface FakeBox extends FakeView {
  readonly feedbackLine: () => Mock<(message: string, kind: 'ok' | 'error') => boolean>;
  readonly clearOutcome: Mock<() => void>;
}

function fakeBox(line: Mock<(message: string, kind: 'ok' | 'error') => boolean>): FakeBox {
  const view: FakeBox = {
    visible: false,
    show: vi.fn((): void => {
      view.visible = true;
    }),
    hide: vi.fn((): void => {
      view.visible = false;
    }),
    render: vi.fn(),
    setCovered: vi.fn(),
    feedbackLine: () => line,
    clearOutcome: vi.fn(),
  };
  return view;
}

// --- the fresh registry ------------------------------------------------------------------------

interface Loaded {
  readonly input: InputModule;
  readonly session: SessionModule;
  readonly views: typeof import('./views');
  readonly frames: typeof import('./frames');
  readonly inputState: typeof import('./inputState');
  readonly screens: typeof import('./screens');
  readonly menu: typeof import('./menu');
  readonly controlsModel: typeof import('../ui/controlsModel');
  readonly PointerSource: typeof import('../input/pointerSource').PointerSource;
  readonly link: RecordingLink;
  readonly toast: ToastChrome;
}

/** What a key listener threw: each test that expects a throw takes its own out. */
const thrown: unknown[] = [];
const cleanups: Array<() => void> = [];

/** The keydown and keyup listeners, as the page registers them: Escape in the capture phase, every
 *  other key in the bubble phase. A throw is recorded, not lost. */
function listen(input: InputModule): void {
  const guard =
    (fn: (e: KeyboardEvent) => void) =>
    (e: KeyboardEvent): void => {
      try {
        fn(e);
      } catch (err) {
        thrown.push(err);
      }
    };
  const onEscapeCapture = guard((e) => {
    if (e.code === 'Escape') input.handleKeyDown(e);
  });
  const other = guard((e) => {
    if (e.code !== 'Escape') input.handleKeyDown(e);
  });
  const release = guard((e) => input.handleKeyUp(e));
  window.addEventListener('keydown', onEscapeCapture, true);
  window.addEventListener('keydown', other);
  window.addEventListener('keyup', release);
  cleanups.push(() => {
    window.removeEventListener('keydown', onEscapeCapture, true);
    window.removeEventListener('keydown', other);
    window.removeEventListener('keyup', release);
  });
}

async function fresh(opts: { readonly worldAccess?: boolean } = {}): Promise<Loaded> {
  vi.resetModules();
  await import('../../../client-wasm/pkg/client_wasm.js');
  const session = await import('./session');
  const views = await import('./views');
  const feedback = await import('./feedback');
  const commandPort = await import('./commandPort');
  const bf = await import('./battleFrame');
  const frames = await import('./frames');
  const inputState = await import('./inputState');
  const screens = await import('./screens');
  const menu = await import('./menu');
  const cmd = await import('./commands');
  const controlsModel = await import('../ui/controlsModel');
  const { PointerSource } = await import('../input/pointerSource');
  const input = await import('./input');
  feedback.installHintHost({
    menuOnTop: () => frames.menuPlace() === 'top',
    repaintMenu: menu.renderMenu,
  });
  menu.installMenuHost({ locale: 'en', worldAccess: opts.worldAccess ?? false });
  commandPort.installCommandPort({ dispatch: cmd.dispatch, applyStack: cmd.applyStack });
  bf.installBattlePort({
    stack: () => frames.contextStack,
    clearOutcomeEdge: frames.clearOutcomeEdge,
  });
  const toast = createToast(document, document.body);
  feedback.mountFeedback({ toastChrome: toast });
  const link = adoptRecordingLink(session);
  // The own character stands on an open tile of zone 0: the predictor sends an input only once
  // an own row has seeded it.
  const movement = await import('./movement');
  session.adoptIdentity(ME);
  session.store.upsertPlayer({
    identity: ME,
    entityId: OWN,
    name: 'me',
    online: true,
    discriminator: 1,
    leadLevel: 0,
  });
  session.store.upsertCharacter(
    {
      entityId: OWN,
      zoneId: 0,
      tileX: 1,
      tileY: 1,
      facing: 'South',
      action: 'Idle',
      moveStartedAtMs: 0n,
      ackedSeq: 0n,
      writtenAtMs: 0n,
      held: false,
    },
    performance.now(),
  );
  movement.reconcileFromStore();
  expect(movement.predictor.predicted, 'fixture: the own row seeds the predictor').toBeDefined();
  listen(input);
  return {
    input,
    session,
    views,
    frames,
    inputState,
    screens,
    menu,
    controlsModel,
    PointerSource,
    link,
    toast,
  };
}

/** The text the toast shows, or null while it is hidden. */
const toastText = (m: Loaded): string | null =>
  m.toast.root.hidden ? null : (m.toast.root.textContent ?? '');

function keyEvent(
  type: 'keydown' | 'keyup',
  code: string,
  init: KeyboardEventInit = {},
): KeyboardEvent {
  return new KeyboardEvent(type, { bubbles: true, cancelable: true, code, key: code, ...init });
}

/** A key press dispatched from `from` (the world canvas by default). */
function press(code: string, from: Element = el('world'), init: KeyboardEventInit = {}) {
  const e = keyEvent('keydown', code, init);
  from.dispatchEvent(e);
  return e;
}

/** A key release dispatched from `from` (the world canvas by default). */
function release(code: string, from: Element = el('world')): KeyboardEvent {
  const e = keyEvent('keyup', code);
  from.dispatchEvent(e);
  return e;
}

/** Controls opened through the shell's own open, with a recording view. */
function openControls(m: Loaded): FakeControls {
  const controls = fakeControls();
  m.views.mountViews({ controlsView: controls as unknown as ViewHandles['controlsView'] });
  m.screens.openControls();
  expect(m.frames.upperIds(), 'precondition: Controls is the top frame').toEqual(['controlsView']);
  return controls;
}

/** The main menu's recording view, mounted. */
function mountMenu(m: Loaded): FakeView {
  const menu = fakeView();
  m.views.mountViews({ menuView: menu as unknown as ViewHandles['menuView'] });
  return menu;
}

/** A real pointer source over the real game screen, its mouse hover mark on. Its presses go to
 *  `pressed`; `timers` is its clock (the browser's by default). */
function pointer(
  m: Loaded,
  pressed: (button: VButton) => void = () => undefined,
  timers?: PointerClock,
) {
  const screen = el('game-screen');
  const source = new m.PointerSource(
    screen,
    () => el('world'),
    {
      top: () => 'world',
      press: pressed,
      capturing: () => false,
      cancelCapture: () => undefined,
    },
    timers,
  );
  const hover = (): boolean => screen.classList.contains('mr-pointer-hover');
  screen.dispatchEvent(
    new PointerEvent('pointermove', {
      pointerType: 'mouse',
      clientX: 5,
      clientY: 1,
      bubbles: true,
    }),
  );
  expect(hover(), 'precondition: the mouse move marks hover').toBe(true);
  return { source, hover };
}

const KEY_SLOT: CaptureTarget = { row: { kind: 'button', id: 'Y' }, slot: 1 };
const PAD_CELL: CaptureTarget = { row: { kind: 'button', id: 'Up' }, slot: 'pad' };

const BATTLE_MONSTER: StoreBattleMonster = {
  speciesId: 1,
  affinity: 'Plant',
  level: 5,
  currentHp: 20,
  maxHp: 20,
  statHp: 20,
  statAttack: 5,
  statDefense: 5,
  statSpeed: 5,
  statSpAttack: 5,
  statSpDefense: 5,
  knownSkillIds: [1],
  status: null,
};

function ongoingBattle(battleId: bigint): StoreBattle {
  return {
    battleId,
    playerIdentity: ME,
    opponentIdentity: PEER,
    outcome: 'Ongoing',
    turnNumber: 1,
    sideA: { active: 0, team: [BATTLE_MONSTER] },
    sideB: { active: 0, team: [BATTLE_MONSTER] },
    partyMonsterIds: [7n],
    opponentMonsterIds: [],
    createdAtMs: 0n,
    weather: null,
  };
}

/** Every bug-bundle download, seen through `URL.createObjectURL`; the anchor click is swallowed.
 *  `restore` puts the two URL functions back. */
function watchDownloads(): {
  readonly created: Mock<(blob: Blob) => string>;
  readonly restore: () => void;
} {
  const createOwn = Object.getOwnPropertyDescriptor(URL, 'createObjectURL');
  const revokeOwn = Object.getOwnPropertyDescriptor(URL, 'revokeObjectURL');
  const created = vi.fn((_blob: Blob): string => 'blob:mr-test-1');
  Object.defineProperty(URL, 'createObjectURL', {
    configurable: true,
    writable: true,
    value: created,
  });
  Object.defineProperty(URL, 'revokeObjectURL', {
    configurable: true,
    writable: true,
    value: (): void => undefined,
  });
  vi.spyOn(HTMLElement.prototype, 'click').mockImplementation(() => undefined);
  const restore = (): void => {
    for (const [name, own] of [
      ['createObjectURL', createOwn],
      ['revokeObjectURL', revokeOwn],
    ] as const) {
      if (own === undefined) delete (URL as unknown as Record<string, unknown>)[name];
      else Object.defineProperty(URL, name, own);
    }
  };
  return { created, restore };
}

/** Let every zero-delay timer queued so far run. */
const macrotask = (): Promise<void> =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });

beforeEach(() => {
  clock.now = 1_000;
  thrown.length = 0;
  mountPage();
  installPad();
  vi.spyOn(performance, 'now').mockImplementation(() => clock.now);
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  try {
    expect(thrown, 'no key listener threw unless the test took the throw').toEqual([]);
  } finally {
    for (const undo of cleanups.splice(0)) undo();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    localStorage.clear();
    document.body.replaceChildren();
    delete (navigator as unknown as { getGamepads?: unknown }).getGamepads;
  }
});

describe('shell/input: the key, pad and pointer paths, reached through the module', () => {
  // --- 1. the surface --------------------------------------------------------------------------

  it('exports exactly the contracted names, with the contracted types', async () => {
    expectTypeOf<InputModule['routeCtx']>().toEqualTypeOf<() => RouteContext>();
    expectTypeOf<InputModule['applyRouterEffect']>().toEqualTypeOf<
      (effect: RouterEffect) => void
    >();
    expectTypeOf<InputModule['controlsCapture']>().toEqualTypeOf<() => CaptureTarget | null>();
    expectTypeOf<InputModule['cancelControlsCapture']>().toEqualTypeOf<() => void>();
    expectTypeOf<InputModule['pointerPress']>().toEqualTypeOf<(button: VButton) => void>();
    expectTypeOf<InputModule['pointerTop']>().toEqualTypeOf<() => PointerTop>();
    expectTypeOf<InputModule['worldCanvasEl']>().toEqualTypeOf<HTMLElement | null>();
    expectTypeOf<InputModule['handleKeyDown']>().toEqualTypeOf<(e: KeyboardEvent) => void>();
    expectTypeOf<InputModule['handleKeyUp']>().toEqualTypeOf<(e: KeyboardEvent) => void>();
    expectTypeOf<InputModule['pollPad']>().toEqualTypeOf<() => void>();
    expectTypeOf<InputModule['padWindowFocused']>().toEqualTypeOf<() => void>();
    expectTypeOf<InputModule['mountWorldCanvas']>().toEqualTypeOf<
      (el: HTMLElement | null) => void
    >();
    expectTypeOf<InputModule['mountPointerSource']>().toEqualTypeOf<
      (source: PointerSource) => void
    >();
    expectTypeOf<InputModule['mountWorldPrompt']>().toEqualTypeOf<(paint: () => void) => void>();
    const m = await fresh();
    expect(Object.keys(m.input).sort()).toEqual(EXPORTS);
    for (const name of EXPORTS.filter((n) => n !== 'worldCanvasEl')) {
      expect(typeof (m.input as unknown as Record<string, unknown>)[name], name).toBe('function');
    }
  });

  it('importing the module registers no store, window or document listener and writes nothing to the document', async () => {
    vi.resetModules();
    // Every module it may import loads first, so the import below evaluates the module's own scope.
    await import('../../../client-wasm/pkg/client_wasm.js');
    await import('spacetimedb');
    const session = await import('./session');
    await import('./config');
    await import('./views');
    await import('./feedback');
    await import('./commandPort');
    await import('./notices');
    await import('./battleFrame');
    await import('./frames');
    await import('./inputState');
    await import('./interact');
    await import('./movement');
    await import('./screenContext');
    await import('./menu');
    await import('./screens');
    await import('./account');
    await import('./bugReport');
    await import('./commands');
    await import('../input/bindings');
    await import('../input/buttons');
    await import('../input/glyphs');
    await import('../input/keyboardSource');
    await import('../input/pointerSource');
    await import('../input/router');
    await import('../ui/battlePolicy');
    await import('../ui/contextStack');
    await import('../ui/controlsModel');
    await import('../ui/screens/battleScreen');
    await import('../ui/screens/mainMenuScreen');
    await import('../ui/screens/optionsScreen');
    await import('../ui/sessionModel');
    // What the preloaded modules queued has run before the page is snapshot.
    await macrotask();
    const onBatch = vi.spyOn(session.store, 'onBatchApplied');
    const savedHead = document.head.innerHTML;
    document.head.innerHTML = '<meta name="sentinel">';
    document.body.innerHTML = '<p id="sentinel">x</p>';
    // One document serves the whole file and earlier tests already imported the module, so a write
    // its scope made then would already stand: strip <html>'s and <body>'s attributes (restored in
    // the finally) so this import's own write shows.
    const stripped: Array<readonly [Element, string, string]> = [];
    for (const node of [document.documentElement, document.body]) {
      for (const name of node.getAttributeNames()) {
        stripped.push([node, name, node.getAttribute(name) ?? '']);
        node.removeAttribute(name);
      }
    }
    const head = document.head.innerHTML;
    // The whole page, so an attribute on <html> or <body> counts as a write too.
    const page = document.documentElement.outerHTML;

    // Each wrapper is undone in the finally: a target that held its own addEventListener gets the
    // saved function assigned back, and one that inherited it has the wrapper deleted.
    const seen: string[] = [];
    type Adder = { addEventListener: EventTarget['addEventListener'] };
    const undo: Array<() => void> = [];
    const targets: readonly EventTarget[] = [window, document];
    for (const target of targets) {
      const hadOwn = Object.getOwnPropertyDescriptor(target, 'addEventListener') !== undefined;
      const previous = target.addEventListener;
      (target as Adder).addEventListener = (
        type: string,
        handler: EventListenerOrEventListenerObject | null,
        options?: boolean | AddEventListenerOptions,
      ): void => {
        seen.push(type);
        previous.call(target, type, handler, options);
      };
      undo.push(() => {
        if (hadOwn) (target as Adder).addEventListener = previous;
        else delete (target as unknown as { addEventListener?: unknown }).addEventListener;
      });
    }
    try {
      const probe = (): void => undefined;
      window.addEventListener('mr-probe', probe);
      window.removeEventListener('mr-probe', probe);
      expect(seen, 'precondition: the listener observer sees a probe').toEqual(['mr-probe']);
      seen.length = 0;

      await import('./input');
      // A write or a registration the module's scope deferred to a timer counts too.
      await macrotask();
      expect(seen).toEqual([]);
      expect(onBatch).not.toHaveBeenCalled();
      expect(document.body.innerHTML).toBe('<p id="sentinel">x</p>');
      expect(document.head.innerHTML).toBe(head);
      expect(document.documentElement.outerHTML).toBe(page);
    } finally {
      for (const u of undo) u();
      for (const [node, name, value] of stripped) node.setAttribute(name, value);
      document.head.innerHTML = savedHead;
    }
  });

  // --- 2. the three owner functions ------------------------------------------------------------

  it('worldCanvasEl reads null before any mount, the mounted element after, and null after a null mount', async () => {
    const m = await fresh();
    expect(m.input.worldCanvasEl).toBeNull();
    m.input.mountWorldCanvas(el('world'));
    expect(m.input.worldCanvasEl).toBe(el('world'));
    m.input.mountWorldCanvas(null);
    expect(m.input.worldCanvasEl).toBeNull();
  });

  it('a key pressed with focus stranded in a hidden frame moves focus to the mounted canvas', async () => {
    const m = await fresh();
    m.input.mountWorldCanvas(el('world'));
    strandFocus();
    press('KeyK', el('stale'));
    expect(document.activeElement).toBe(el('world'));
  });

  it('with no canvas mounted, a key pressed with focus stranded leaves focus where it was', async () => {
    await fresh();
    strandFocus();
    press('KeyK', el('stale'));
    expect(document.activeElement).toBe(el('stale'));
  });

  it('a second canvas mount takes the heal: the stranded focus goes to the newer canvas', async () => {
    const m = await fresh();
    m.input.mountWorldCanvas(el('world'));
    strandFocus();
    press('KeyK', el('stale'));
    expect(document.activeElement, 'control: the first mount takes it').toBe(el('world'));
    m.input.mountWorldCanvas(el('world2'));
    strandFocus();
    press('KeyK', el('stale'));
    expect(document.activeElement).toBe(el('world2'));
  });

  it('a pad press at the world with focus stranded moves focus to the mounted canvas, and to nothing with none mounted', async () => {
    const m = await fresh();
    strandFocus();
    setPad(padIndex('A'), true);
    m.input.pollPad();
    expect(document.activeElement, 'control: no canvas mounted, no heal').toBe(el('stale'));
    setPad(padIndex('A'), false);
    m.input.pollPad();
    m.input.mountWorldCanvas(el('world'));
    setPad(padIndex('A'), true);
    m.input.pollPad();
    expect(document.activeElement).toBe(el('world'));
  });

  it('a key press clears the mounted pointer source`s hover mark', async () => {
    const m = await fresh();
    const { source, hover } = pointer(m);
    m.input.mountPointerSource(source);
    press('KeyK');
    expect(hover()).toBe(false);
  });

  it('with no pointer source mounted, a key press leaves the hover mark', async () => {
    const m = await fresh();
    const { hover } = pointer(m);
    press('KeyK');
    expect(hover()).toBe(true);
  });

  it('a pad press under the session terminal clears the mounted source`s mark, and leaves it with none mounted', async () => {
    const m = await fresh();
    const { source, hover } = pointer(m);
    m.link.state = 'expired';
    m.input.pollPad(); // the phase change: lets everything go and returns
    setPad(padIndex('A'), true);
    m.input.pollPad();
    expect(hover(), 'control: no source mounted').toBe(true);
    setPad(padIndex('A'), false);
    m.input.pollPad();
    m.input.mountPointerSource(source);
    setPad(padIndex('A'), true);
    m.input.pollPad();
    expect(hover()).toBe(false);
  });

  it('a pad press read for a waiting Pad cell clears the mounted source`s mark', async () => {
    const m = await fresh();
    const controls = openControls(m);
    const { source, hover } = pointer(m);
    m.input.mountPointerSource(source);
    controls.capturing = PAD_CELL;
    setPad(padIndex('A'), true);
    m.input.pollPad();
    expect(m.inputState.padBindings.buttons.Up, 'the press went to the capture').toEqual(
      PAD_DEFAULT_BINDINGS.buttons.A,
    );
    expect(hover()).toBe(false);
  });

  it('with no pointer source mounted, a pad press read for a waiting Pad cell leaves the mark', async () => {
    const m = await fresh();
    const controls = openControls(m);
    const { hover } = pointer(m);
    controls.capturing = PAD_CELL;
    setPad(padIndex('A'), true);
    m.input.pollPad();
    expect(m.inputState.padBindings.buttons.Up, 'the press went to the capture').toEqual(
      PAD_DEFAULT_BINDINGS.buttons.A,
    );
    expect(hover()).toBe(true);
  });

  it('the pad`s B while a key slot waits cancels the capture and clears the mounted source`s mark', async () => {
    const m = await fresh();
    const controls = openControls(m);
    const { source, hover } = pointer(m);
    m.input.mountPointerSource(source);
    controls.capturing = KEY_SLOT;
    setPad(padIndex('B'), true);
    m.input.pollPad();
    expect(m.input.controlsCapture()).toBeNull();
    expect(toastText(m)).toBe(m.controlsModel.outcomeText({ kind: 'cancelled' }));
    expect(hover()).toBe(false);
  });

  it('with no pointer source mounted, the pad`s B while a key slot waits cancels the capture and leaves the mark', async () => {
    const m = await fresh();
    const controls = openControls(m);
    const { hover } = pointer(m);
    controls.capturing = KEY_SLOT;
    setPad(padIndex('B'), true);
    m.input.pollPad();
    expect(m.input.controlsCapture()).toBeNull();
    expect(hover()).toBe(true);
  });

  it('another pad button while a key slot waits is ignored: the slot keeps waiting', async () => {
    const m = await fresh();
    const controls = openControls(m);
    controls.capturing = KEY_SLOT;
    setPad(padIndex('A'), true);
    m.input.pollPad();
    expect(m.input.controlsCapture()).toEqual(KEY_SLOT);
    expect(toastText(m)).toBeNull();
  });

  it('a pad press at the world clears the mounted source`s mark, and leaves it with none mounted', async () => {
    const m = await fresh();
    const { source, hover } = pointer(m);
    setPad(padIndex('Up'), true);
    m.input.pollPad();
    expect(hover(), 'control: no source mounted').toBe(true);
    setPad(padIndex('Up'), false);
    m.input.pollPad();
    m.input.mountPointerSource(source);
    setPad(padIndex('Up'), true);
    m.input.pollPad();
    expect(hover()).toBe(false);
  });

  it('a pointer press runs the mounted world prompt painter once, after the press routed', async () => {
    const m = await fresh();
    const sentAtPaint: number[] = [];
    const paint = vi.fn((): void => {
      sentAtPaint.push(moves(m).length);
    });
    m.input.mountWorldPrompt(paint);
    m.input.pointerPress('Up');
    expect(paint).toHaveBeenCalledTimes(1);
    expect(sentAtPaint).toEqual([1]);
    expect(moves(m)).toEqual([FACE_NORTH]);
  });

  it('under the session terminal a pointer press routes nothing and runs no painter', async () => {
    const m = await fresh();
    const paint = vi.fn();
    m.input.mountWorldPrompt(paint);
    m.link.state = 'expired';
    m.input.pointerPress('Up');
    expect(moves(m)).toEqual([]);
    expect(paint).not.toHaveBeenCalled();
  });

  it('with no painter mounted a pointer press still routes and does not throw', async () => {
    const m = await fresh();
    expect(() => m.input.pointerPress('Up')).not.toThrow();
    expect(moves(m)).toEqual([FACE_NORTH]);
  });

  it('a painter that throws surfaces its own error', async () => {
    const m = await fresh();
    m.input.mountWorldPrompt(() => {
      throw new Error('paint failed');
    });
    expect(() => m.input.pointerPress('Up')).toThrow('paint failed');
    expect(moves(m), 'the press routed first').toEqual([FACE_NORTH]);
  });

  it('a router error is thrown as is and the painter does not run', async () => {
    const m = await fresh();
    const box = {
      clearOutcome: vi.fn((): void => {
        throw new Error('route failed');
      }),
    };
    m.views.mountViews({ boxView: box as unknown as ViewHandles['boxView'] });
    const paint = vi.fn((): void => {
      throw new Error('paint failed');
    });
    m.input.mountWorldPrompt(paint);
    expect(() => m.input.pointerPress('A')).toThrow('route failed');
    expect(paint).not.toHaveBeenCalled();
  });

  // --- 3. the keyup ----------------------------------------------------------------------------

  it('a consumed key press is nav-held until its keyup', async () => {
    const m = await fresh();
    press('ArrowUp');
    expect(m.inputState.navHeldCodes.has('ArrowUp'), 'precondition: the press was consumed').toBe(
      true,
    );
    release('ArrowUp');
    expect(m.inputState.navHeldCodes.has('ArrowUp')).toBe(false);
  });

  it('a keyup lets go the direction its key held at the world', async () => {
    const m = await fresh();
    press('ArrowUp');
    expect(m.inputState.held.isHeld(NORTH), 'precondition: the press holds North').toBe(true);
    release('ArrowUp');
    expect(m.inputState.held.isHeld(NORTH)).toBe(false);
  });

  it('a keyup syncs the stack: a frame whose view closed itself is off it after the release', async () => {
    const m = await fresh();
    const controls = openControls(m);
    controls.hide();
    expect(m.frames.upperIds(), 'precondition: nothing has synced since the close').toEqual([
      'controlsView',
    ]);
    release('KeyK');
    expect(m.frames.upperIds()).toEqual([]);
  });

  // wr261204-w.4: the keyup that lets go the last held direction sends one release_move at once.

  it('a keyup of the only held direction sends one releaseMove, at the keyup [wr261204-w.4]', async () => {
    const m = await fresh();
    press('ArrowRight');
    expect(moves(m), 'fixture: the press sent a Face').toEqual([moveInputToSdk({ Face: EAST })]);
    expect(releases(m), 'nothing released while the key is down').toEqual([]);
    release('ArrowRight');
    expect(releases(m)).toEqual([{}]);
  });

  it('a second keyup of a direction already let go sends no second releaseMove [wr261204-w.4]', async () => {
    const m = await fresh();
    press('ArrowRight');
    release('ArrowRight');
    expect(releases(m), 'fixture: the first keyup released').toHaveLength(1);
    release('ArrowRight');
    expect(releases(m)).toHaveLength(1);
  });

  it('a keyup that leaves another direction held sends no releaseMove; the last keyup sends one [wr261204-w.4]', async () => {
    const m = await fresh();
    press('ArrowRight');
    press('ArrowUp');
    release('ArrowRight');
    expect(m.inputState.held.active(), 'fixture: North is still held').toBe(NORTH);
    expect(releases(m)).toEqual([]);
    release('ArrowUp');
    expect(releases(m)).toEqual([{}]);
  });

  it('a movement keyup with no press before it sends no releaseMove [wr261204-w.4]', async () => {
    const m = await fresh();
    release('ArrowRight');
    release('ArrowUp');
    expect(releases(m)).toEqual([]);
  });

  it('a Jump pressed and released alone sends no releaseMove [wr261204-w.4]', async () => {
    const m = await fresh();
    press('Space');
    expect(moves(m), 'fixture: the press sent a Jump').toEqual([moveInputToSdk('Jump')]);
    release('Space');
    expect(releases(m)).toEqual([]);
  });

  // --- 4. the keydown --------------------------------------------------------------------------

  it('a key pressed with focus outside the game screen is neither routed nor prevented; inside it is', async () => {
    const m = await fresh();
    el('outside').focus();
    const outside = press('ArrowUp', el('outside'));
    expect(outside.defaultPrevented).toBe(false);
    expect(moves(m)).toEqual([]);
    expect(m.inputState.held.isHeld(NORTH)).toBe(false);
    const inside = press('ArrowUp');
    expect(inside.defaultPrevented, 'control: inside the game screen').toBe(true);
    expect(moves(m)).toEqual([FACE_NORTH]);
  });

  it('Escape in a focused text field outside the game screen is the browser`s: not prevented, focus stays; inside it stops typing', async () => {
    await fresh();
    const outsideField = el('outside');
    outsideField.focus();
    const outside = press('Escape', outsideField);
    expect(outside.defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(outsideField);
    const insideField = document.createElement('input');
    insideField.type = 'text';
    el('game-screen').append(insideField);
    insideField.focus();
    const inside = press('Escape', insideField);
    expect(inside.defaultPrevented, 'control: inside, Escape stops typing').toBe(true);
    expect(document.activeElement).not.toBe(insideField);
  });

  it('a keydown syncs the stack before it routes: a frame whose view closed itself no longer takes the key, which walks at the world', async () => {
    const m = await fresh();
    const controls = openControls(m);
    controls.hide();
    expect(m.frames.upperIds(), 'precondition: the closed frame is still on the stack').toEqual([
      'controlsView',
    ]);
    press('ArrowUp');
    expect(moves(m)).toEqual([FACE_NORTH]);
    expect(m.inputState.held.isHeld(NORTH)).toBe(true);
  });

  it('under the session terminal a movement key is prevented and not routed; with it hidden the key routes', async () => {
    const m = await fresh();
    m.link.state = 'expired';
    const blocked = press('ArrowUp');
    expect(blocked.defaultPrevented).toBe(true);
    expect(moves(m)).toEqual([]);
    expect(m.inputState.held.isHeld(NORTH)).toBe(false);
    release('ArrowUp');
    m.link.state = 'hidden';
    press('ArrowUp');
    expect(moves(m), 'control: the hidden terminal blocks nothing').toEqual([FACE_NORTH]);
  });

  it('under the session terminal F9 downloads nothing and is not prevented; with it hidden F9 downloads', async () => {
    const m = await fresh();
    const downloads = watchDownloads();
    try {
      m.link.state = 'expired';
      const blocked = press('F9');
      expect(blocked.defaultPrevented).toBe(false);
      expect(downloads.created).not.toHaveBeenCalled();
      m.link.state = 'hidden';
      const open = press('F9');
      expect(open.defaultPrevented, 'control: the hidden terminal blocks nothing').toBe(true);
      expect(downloads.created).toHaveBeenCalledTimes(1);
    } finally {
      downloads.restore();
    }
  });

  it('a Ctrl chord is neither prevented nor routed', async () => {
    const m = await fresh();
    const chord = press('ArrowUp', el('world'), { ctrlKey: true });
    expect(chord.defaultPrevented).toBe(false);
    expect(moves(m)).toEqual([]);
    const plain = press('ArrowUp');
    expect(plain.defaultPrevented, 'control: the same key alone').toBe(true);
    expect(moves(m)).toEqual([FACE_NORTH]);
  });

  it('a Ctrl, Alt or Meta chord on an accelerator key opens nothing and is not prevented; the bare key opens its path', async () => {
    const m = await fresh();
    m.session.adoptIdentity(ME);
    mountMenu(m);
    const controls = fakeControls();
    m.views.mountViews({ controlsView: controls as unknown as ViewHandles['controlsView'] });
    for (const modifier of [{ ctrlKey: true }, { altKey: true }, { metaKey: true }]) {
      const chord = press('KeyY', el('world'), modifier);
      expect(chord.defaultPrevented, JSON.stringify(modifier)).toBe(false);
      expect(m.frames.upperIds(), JSON.stringify(modifier)).toEqual([]);
    }
    const bare = press('KeyY');
    expect(bare.defaultPrevented, 'control: the bare key').toBe(true);
    expect(m.frames.upperIds()).toEqual(['menuView', 'controlsView']);
  });

  it('an OS repeat of a movement key is prevented and sends no second Face', async () => {
    const m = await fresh();
    press('ArrowUp');
    const repeat = press('ArrowUp', el('world'), { repeat: true });
    expect(repeat.defaultPrevented).toBe(true);
    expect(moves(m)).toEqual([FACE_NORTH]);
  });

  it('a movement key at the world sends one Face and holds its direction; a second key for it sends nothing', async () => {
    const m = await fresh();
    press('ArrowUp');
    expect(moves(m)).toEqual([FACE_NORTH]);
    expect(m.inputState.held.isHeld(NORTH)).toBe(true);
    press('KeyW');
    expect(moves(m)).toEqual([FACE_NORTH]);
    expect(m.inputState.held.isHeld(NORTH)).toBe(true);
  });

  it('a keydown whose routing throws still syncs the stack after it', async () => {
    const m = await fresh();
    const controls = openControls(m);
    // The screen ask ends the Monsters line first: this one closes Controls, then throws.
    const box = {
      clearOutcome: vi.fn((): void => {
        controls.hide();
        throw new Error('route failed');
      }),
    };
    m.views.mountViews({ boxView: box as unknown as ViewHandles['boxView'] });
    press('KeyF');
    expect(box.clearOutcome, 'precondition: the press reached the screen ask').toHaveBeenCalled();
    expect(thrown.splice(0).map((err) => (err as Error).message)).toEqual(['route failed']);
    expect(m.frames.upperIds()).toEqual([]);
  });

  it('Escape in a focused text field of a modal frame stops typing: focus goes to the next usable control, prevented and kept from the field', async () => {
    await fresh();
    const modal = document.createElement('div');
    modal.setAttribute('aria-modal', 'true');
    modal.innerHTML =
      '<input id="field" type="text"><button id="hidden-btn">h</button>' +
      '<button id="disabled-btn" disabled>d</button><button id="next-btn">n</button>';
    el('game-screen').append(modal);
    el('hidden-btn').style.display = 'none';
    const field = el('field') as HTMLInputElement;
    field.value = 'draft';
    const fieldKeys = vi.fn();
    field.addEventListener('keydown', fieldKeys);
    field.focus();
    const e = press('Escape', field);
    expect(document.activeElement).toBe(el('next-btn'));
    expect(e.defaultPrevented).toBe(true);
    expect(fieldKeys).not.toHaveBeenCalled();
    expect(field.value).toBe('draft');
  });

  it('Escape on a text field that does not hold focus is not a stop: the field still sees it', async () => {
    await fresh();
    const modal = document.createElement('div');
    modal.setAttribute('aria-modal', 'true');
    modal.innerHTML = '<input id="field" type="text"><button id="next-btn">n</button>';
    el('game-screen').append(modal);
    const field = el('field');
    const fieldKeys = vi.fn();
    field.addEventListener('keydown', fieldKeys);
    press('Escape', field);
    expect(fieldKeys).toHaveBeenCalledTimes(1);
    expect(document.activeElement).not.toBe(el('next-btn'));
  });

  it('Enter in a focused field presses A even when the table binds Enter to nothing', async () => {
    const m = await fresh();
    m.inputState.applyBindings({
      buttons: { ...DEFAULT_BINDINGS.buttons, A: ['NumpadEnter'] },
      accels: DEFAULT_BINDINGS.accels,
    });
    openControls(m);
    const field = document.createElement('input');
    field.type = 'text';
    el('game-screen').append(field);
    field.focus();
    expect(m.input.controlsCapture(), 'precondition: no slot waits').toBeNull();
    const e = press('Enter', field);
    // A on Controls' focused cell starts its capture.
    expect(m.input.controlsCapture()).not.toBeNull();
    expect(e.defaultPrevented).toBe(true);
    expect(m.inputState.navHeldCodes.has('Enter')).toBe(true);
  });

  it('F9 downloads the bug bundle and is prevented', async () => {
    await fresh();
    const downloads = watchDownloads();
    try {
      const e = press('F9');
      expect(downloads.created).toHaveBeenCalledTimes(1);
      expect(e.defaultPrevented).toBe(true);
    } finally {
      downloads.restore();
    }
  });

  it('F8 dismisses and is prevented only while the error overlay is visible', async () => {
    const m = await fresh();
    const overlay = { visible: false, dismiss: vi.fn() };
    m.views.mountViews({ errorOverlayView: overlay as unknown as ViewHandles['errorOverlayView'] });
    const hidden = press('F8');
    expect(hidden.defaultPrevented).toBe(false);
    expect(overlay.dismiss).not.toHaveBeenCalled();
    overlay.visible = true;
    const shown = press('F8');
    expect(shown.defaultPrevented).toBe(true);
    expect(overlay.dismiss).toHaveBeenCalledTimes(1);
  });

  it('an accelerator key is prevented and opens its path from the base, the menu beneath the leaf', async () => {
    const m = await fresh();
    m.session.adoptIdentity(ME);
    const menu = mountMenu(m);
    const controls = fakeControls();
    m.views.mountViews({ controlsView: controls as unknown as ViewHandles['controlsView'] });
    m.menu.openMenu();
    expect(m.frames.upperIds(), 'precondition: the menu is open').toEqual(['menuView']);
    menu.hide.mockClear();
    const e = press('KeyY');
    expect(e.defaultPrevented).toBe(true);
    expect(
      menu.hide,
      'the path starts from the base: the open menu closes first',
    ).toHaveBeenCalled();
    expect(m.frames.upperIds()).toEqual(['menuView', 'controlsView']);
  });

  it('behind the sign-in gate an accelerator key opens nothing', async () => {
    const m = await fresh({ worldAccess: true });
    m.session.adoptIdentity(ME);
    const menu = mountMenu(m);
    const controls = fakeControls();
    m.views.mountViews({ controlsView: controls as unknown as ViewHandles['controlsView'] });
    m.menu.applyWorldGate({ kind: 'sign-in-needed' });
    expect(m.menu.signInGateView(), 'precondition: the gate is up').toBeDefined();
    expect(m.frames.upperIds(), 'precondition: the gate holds the menu frame').toEqual([
      'menuView',
    ]);
    menu.hide.mockClear();
    menu.show.mockClear();
    const e = press('KeyY');
    expect(e.defaultPrevented).toBe(true);
    // The gate's frame is neither popped to the base nor opened again.
    expect(menu.hide).not.toHaveBeenCalled();
    expect(menu.show).not.toHaveBeenCalled();
    expect(m.frames.upperIds()).toEqual(['menuView']);
    expect(controls.show).not.toHaveBeenCalled();
  });

  // kills: the menu opened over a server-owned frame the pop to the base left on the stack
  it('an accelerator key over Help above a dialogue closes Help and opens no menu over the dialogue [rb-179.4]', async () => {
    const m = await fresh();
    const menu = mountMenu(m);
    const controls = fakeControls();
    const help = Object.assign(fakeView(), { paint: vi.fn() });
    const dialogue = fakeView();
    dialogue.visible = true;
    m.views.mountViews({
      controlsView: controls as unknown as ViewHandles['controlsView'],
      dialogueView: dialogue as unknown as ViewHandles['dialogueView'],
      helpView: help as unknown as ViewHandles['helpView'],
    });
    m.frames.syncStack();
    m.screens.openHelp();
    expect(m.frames.contextStack, 'fixture: Help is above the dialogue').toEqual([
      { kind: 'world' },
      { kind: 'screen', id: 'dialogueView' },
      { kind: 'screen', id: 'helpView' },
    ]);
    expect(m.session.identity, 'fixture: the player has joined').toBe(ME);
    expect(m.menu.signInGateView(), 'fixture: no gate is up').toBeUndefined();
    press('KeyY');
    expect(help.hide, 'fixture: the accelerator popped to the base').toHaveBeenCalledTimes(1);
    expect(menu.show).not.toHaveBeenCalled();
    expect(m.frames.upperIds(), 'the dialogue is the top frame').toEqual(['dialogueView']);
  });

  // --- 5. the pad ------------------------------------------------------------------------------

  it('the first poll after the terminal opens lets a held button go: it acts only once pressed again', async () => {
    const m = await fresh();
    const rows = { applyRowOp: vi.fn() };
    m.views.mountViews({ sessionView: rows as unknown as ViewHandles['sessionView'] });
    setPad(padIndex('A'), true);
    m.link.state = 'expired';
    m.input.pollPad();
    m.input.pollPad();
    expect(rows.applyRowOp, 'a press held through the change does not act').not.toHaveBeenCalled();
    setPad(padIndex('A'), false);
    m.input.pollPad();
    setPad(padIndex('A'), true);
    m.input.pollPad();
    expect(rows.applyRowOp.mock.calls).toEqual([[sessionPadOp('A')]]);
  });

  it('the first poll after the terminal closes lets the pad go: a D-pad held through it walks only once pressed again', async () => {
    const m = await fresh();
    m.link.state = 'expired';
    m.input.pollPad();
    setPad(padIndex('Up'), true);
    m.link.state = 'hidden';
    m.input.pollPad();
    m.input.pollPad();
    expect(moves(m), 'a press held through the close does not act').toEqual([]);
    setPad(padIndex('Up'), false);
    m.input.pollPad();
    setPad(padIndex('Up'), true);
    m.input.pollPad();
    expect(moves(m)).toEqual([FACE_NORTH]);
  });

  it('a pad D-pad press at the world sends one Face and holds; its release alone lets go', async () => {
    const m = await fresh();
    setPad(padIndex('Up'), true);
    m.input.pollPad();
    expect(moves(m)).toEqual([FACE_NORTH]);
    expect(m.inputState.held.isHeld(NORTH)).toBe(true);
    setPad(padIndex('Up'), false);
    m.input.pollPad();
    expect(m.inputState.held.isHeld(NORTH)).toBe(false);
  });

  it('a pad press with focus outside the game screen routes nothing and lets everything held go', async () => {
    const m = await fresh();
    press('ArrowUp');
    expect(m.inputState.held.isHeld(NORTH), 'precondition: a key holds North').toBe(true);
    el('outside').focus();
    setPad(padIndex('Down'), true);
    m.input.pollPad();
    expect(moves(m)).toEqual([FACE_NORTH]);
    expect(m.inputState.held.isHeld(SOUTH)).toBe(false);
    expect(m.inputState.held.isHeld(NORTH)).toBe(false);
  });

  it('under the terminal the pad`s D-pad and A work the session rows and B does nothing', async () => {
    const m = await fresh();
    const rows = { applyRowOp: vi.fn() };
    m.views.mountViews({ sessionView: rows as unknown as ViewHandles['sessionView'] });
    m.link.state = 'expired';
    m.input.pollPad();
    setPad(padIndex('Down'), true);
    m.input.pollPad();
    setPad(padIndex('Down'), false);
    setPad(padIndex('B'), true);
    m.input.pollPad();
    setPad(padIndex('B'), false);
    setPad(padIndex('A'), true);
    m.input.pollPad();
    expect(rows.applyRowOp.mock.calls).toEqual([[sessionPadOp('Down')], [sessionPadOp('A')]]);
    expect(moves(m)).toEqual([]);
  });

  it('under the terminal a pad press with focus outside the game screen is dropped', async () => {
    const m = await fresh();
    const rows = { applyRowOp: vi.fn() };
    m.views.mountViews({ sessionView: rows as unknown as ViewHandles['sessionView'] });
    m.link.state = 'expired';
    m.input.pollPad();
    el('outside').focus();
    setPad(padIndex('A'), true);
    m.input.pollPad();
    expect(rows.applyRowOp).not.toHaveBeenCalled();
    setPad(padIndex('A'), false);
    m.input.pollPad();
    el('world').focus();
    setPad(padIndex('A'), true);
    m.input.pollPad();
    expect(rows.applyRowOp.mock.calls, 'control: inside, the same press acts').toEqual([
      [sessionPadOp('A')],
    ]);
  });

  it('a pad accelerator runs after the poll`s edges: the D-pad walks, then the path opens', async () => {
    const m = await fresh();
    m.session.adoptIdentity(ME);
    mountMenu(m);
    const controls = fakeControls();
    m.views.mountViews({ controlsView: controls as unknown as ViewHandles['controlsView'] });
    const freeIndex = 10;
    expect(
      [
        ...Object.values(PAD_DEFAULT_BINDINGS.buttons),
        ...Object.values(PAD_DEFAULT_BINDINGS.accels),
      ].some((list) => list.includes(freeIndex)),
      'fixture: the index is unbound',
    ).toBe(false);
    m.inputState.applyPadBindings({
      buttons: PAD_DEFAULT_BINDINGS.buttons,
      accels: { ...PAD_DEFAULT_BINDINGS.accels, Y: [freeIndex] },
    });
    setPad(padIndex('Up'), true);
    setPad(freeIndex, true);
    m.input.pollPad();
    expect(moves(m)).toEqual([FACE_NORTH]);
    expect(m.frames.upperIds()).toEqual(['menuView', 'controlsView']);
  });

  // --- 6. the capture seam and the pointer -----------------------------------------------------

  it('controlsCapture is null unless Controls is the top frame and its view waits', async () => {
    const m = await fresh();
    const controls = fakeControls();
    m.views.mountViews({ controlsView: controls as unknown as ViewHandles['controlsView'] });
    controls.capturing = KEY_SLOT;
    expect(m.input.controlsCapture(), 'Controls is not on the stack').toBeNull();
    m.screens.openControls();
    controls.capturing = null;
    expect(m.input.controlsCapture(), 'nothing waits').toBeNull();
    controls.capturing = KEY_SLOT;
    expect(m.input.controlsCapture()).toEqual(KEY_SLOT);
  });

  it('cancelControlsCapture does nothing while no slot waits', async () => {
    const m = await fresh();
    const controls = openControls(m);
    const paints = controls.paint.mock.calls.length;
    m.input.cancelControlsCapture();
    expect(toastText(m)).toBeNull();
    expect(controls.paint.mock.calls.length, 'the screen was not stepped').toBe(paints);
    expect(m.frames.upperIds()).toEqual(['controlsView']);
  });

  it('cancelControlsCapture toasts the cancelled line and ends a waiting capture through the screen', async () => {
    const m = await fresh();
    const controls = openControls(m);
    controls.capturing = KEY_SLOT;
    m.input.cancelControlsCapture();
    expect(toastText(m)).toBe(m.controlsModel.outcomeText({ kind: 'cancelled' }));
    expect(m.input.controlsCapture()).toBeNull();
    expect(m.frames.upperIds()).toEqual(['controlsView']);
  });

  it('Escape pressed while a key slot waits is the capture`s: bound, prevented, never Start', async () => {
    const m = await fresh();
    const controls = openControls(m);
    controls.capturing = KEY_SLOT;
    const e = press('Escape');
    expect(e.defaultPrevented).toBe(true);
    expect(m.inputState.bindings.buttons.Y).toEqual([...DEFAULT_BINDINGS.buttons.Y, 'Escape']);
    expect(m.input.controlsCapture()).toBeNull();
    expect(m.frames.upperIds(), 'Escape did not route as Start').toEqual(['controlsView']);
  });

  it('a refused key keeps the slot waiting and shows its reason as the frame`s hint; Backspace is the capture`s too', async () => {
    const m = await fresh();
    const controls = openControls(m);
    controls.capturing = KEY_SLOT;
    // Binding B's only key to Y would leave B with none.
    const e = press('Backspace');
    expect(e.defaultPrevented).toBe(true);
    expect(m.input.controlsCapture()).toEqual(KEY_SLOT);
    expect(controls.showHint.mock.calls).toEqual([
      [m.controlsModel.outcomeText({ kind: 'refused', reason: 'protected' })],
    ]);
    expect(m.inputState.bindings.buttons.B).toEqual(DEFAULT_BINDINGS.buttons.B);
    expect(m.frames.upperIds(), 'Backspace did not route as B').toEqual(['controlsView']);
  });

  it('the Cancel chip`s own activation key is left to the chip; the same key elsewhere is captured', async () => {
    const m = await fresh();
    const controls = openControls(m);
    const chip = document.createElement('button');
    el('game-screen').append(chip);
    controls.chip = chip;
    controls.capturing = KEY_SLOT;
    const onChip = press('Enter', chip);
    expect(onChip.defaultPrevented).toBe(false);
    expect(m.input.controlsCapture()).toEqual(KEY_SLOT);
    expect(m.inputState.bindings.buttons.Y).toEqual(DEFAULT_BINDINGS.buttons.Y);
    const elsewhere = press('Enter');
    expect(elsewhere.defaultPrevented, 'control: off the chip').toBe(true);
    expect(m.inputState.bindings.buttons.Y).toEqual([...DEFAULT_BINDINGS.buttons.Y, 'Enter']);
  });

  // kills: a key a waiting Pad cell ignores, or its Escape, prevented only at the press
  it.each([
    { code: 'PageDown', after: PAD_CELL },
    { code: 'Escape', after: null },
  ])('the OS repeats of $code pressed while a Pad cell waits are prevented until its keyup [rb-179.4]', async ({
    code,
    after,
  }) => {
    const m = await fresh();
    const controls = openControls(m);
    controls.capturing = PAD_CELL;
    const repeat = (): boolean => press(code, el('world'), { repeat: true }).defaultPrevented;
    expect(repeat(), 'fixture: a repeat with no press before it is not prevented').toBe(false);
    expect(press(code).defaultPrevented, 'the press is prevented').toBe(true);
    expect(m.input.controlsCapture(), 'fixture: what waits after the press').toEqual(after);
    expect(repeat(), 'the first repeat').toBe(true);
    expect(repeat(), 'a later repeat').toBe(true);
    release(code);
    expect(repeat(), 'a repeat after the keyup').toBe(false);
  });

  it('pointerTop is world at the bare world base and frame over a screen frame', async () => {
    const m = await fresh();
    expect(m.input.pointerTop()).toBe('world');
    openControls(m);
    expect(m.input.pointerTop()).toBe('frame');
  });

  it('pointerTop is other on a battle base', async () => {
    const m = await fresh();
    m.session.adoptIdentity(ME);
    m.session.store.upsertBattle(ongoingBattle(91n));
    m.frames.syncStack();
    expect(m.frames.contextStack[0].kind, 'fixture: the base is the battle').toBe('battle');
    expect(m.input.pointerTop()).toBe('other');
  });

  it('applyRouterEffect dirDown sends one Face and holds; a second for the held direction sends nothing; dirUp lets go', async () => {
    const m = await fresh();
    m.input.applyRouterEffect({ kind: 'dirDown', dir: NORTH });
    expect(moves(m)).toEqual([FACE_NORTH]);
    expect(m.inputState.held.isHeld(NORTH)).toBe(true);
    m.input.applyRouterEffect({ kind: 'dirDown', dir: NORTH });
    expect(moves(m)).toEqual([FACE_NORTH]);
    m.input.applyRouterEffect({ kind: 'dirUp', dir: NORTH });
    expect(m.inputState.held.isHeld(NORTH)).toBe(false);
  });

  it('applyRouterEffect jump sends a Jump', async () => {
    const m = await fresh();
    m.input.applyRouterEffect({ kind: 'jump' });
    expect(moves(m)).toEqual([moveInputToSdk('Jump')]);
  });

  it('applyRouterEffect command hands the Monsters frame`s line when it is the top upper frame', async () => {
    const m = await fresh();
    const line = vi.fn((_message: string, _kind: 'ok' | 'error'): boolean => true);
    const box = fakeBox(line);
    m.views.mountViews({ boxView: box as unknown as ViewHandles['boxView'] });
    m.frames.openFrame(
      'boxView',
      m.frames.frameOpenOf(() => box),
      () => box.show(),
    );
    expect(m.frames.upperIds(), 'precondition: Monsters is on top').toEqual(['boxView']);
    m.link.frozen = true;
    m.input.applyRouterEffect({ kind: 'command', command: { kind: 'care', monsterId: 7n } });
    expect(line).toHaveBeenCalledTimes(1);
  });

  it('applyRouterEffect command hands no line with Monsters off the stack', async () => {
    const m = await fresh();
    const line = vi.fn((_message: string, _kind: 'ok' | 'error'): boolean => true);
    const box = fakeBox(line);
    m.views.mountViews({ boxView: box as unknown as ViewHandles['boxView'] });
    m.link.frozen = true;
    m.input.applyRouterEffect({ kind: 'command', command: { kind: 'care', monsterId: 7n } });
    expect(line).not.toHaveBeenCalled();
    expect(toastText(m), 'the answer went to the toast').not.toBeNull();
  });

  it('routeCtx at the bare world: world input on and no nav frame; under the terminal world input off', async () => {
    const m = await fresh();
    const bare = m.input.routeCtx();
    expect(bare.worldActive).toBe(true);
    expect(bare.nav).toBeUndefined();
    m.link.state = 'expired';
    expect(m.input.routeCtx().worldActive).toBe(false);
  });

  it('routeCtx names the menu as the nav frame on top, then covered', async () => {
    const m = await fresh();
    mountMenu(m);
    m.menu.openMenu();
    expect(m.input.routeCtx().nav).toEqual({ covered: false, now: clock.now });
    const evolution = fakeView();
    m.frames.openFrame(
      'evolutionView',
      m.frames.frameOpenOf(() => evolution),
      () => evolution.show(),
    );
    expect(m.frames.menuPlace(), 'precondition: a frame covers the menu').toBe('covered');
    expect(m.input.routeCtx().nav).toEqual({ covered: true, now: clock.now });
  });

  it('routeCtx names a nav-capable screen on top as a screen nav frame', async () => {
    const m = await fresh();
    openControls(m);
    const ctx = m.input.routeCtx();
    expect(ctx.worldActive).toBe(false);
    expect(ctx.nav).toEqual({ covered: false, now: clock.now, screen: true });
  });
});

// --- the pad and the window's focus ------------------------------------------------------------

const BROWSER_DOCUMENT: ShellDocument = {
  connection: { uri: 'ws://127.0.0.1:3000', db: 'realm-focus', kind: 'local' },
};
const DESKTOP_DOCUMENT: ShellDocument = { ...BROWSER_DOCUMENT, host: 'desktop' };

/** A fresh registry loaded under `doc`, which the page global holds until the test ends. */
async function freshUnder(doc: ShellDocument): Promise<Loaded> {
  cleanups.push(() => {
    delete (globalThis as Record<string, unknown>)[SHELL_CONFIG_GLOBAL];
  });
  (globalThis as Record<string, unknown>)[SHELL_CONFIG_GLOBAL] = doc;
  return fresh();
}

/** What `document.hasFocus()` answers from here on. */
function windowFocus(has: boolean): { has: boolean } {
  const focus = { has };
  vi.spyOn(document, 'hasFocus').mockImplementation(() => focus.has);
  return focus;
}

/** An index the default pad table leaves unbound (a stick click). */
const FREE_INDEX = 10;

/** The menu and Controls mounted, and the free pad index bound to Controls' accelerator. */
function mountMenuAndControls(m: Loaded): void {
  mountMenu(m);
  m.views.mountViews({ controlsView: fakeControls() as unknown as ViewHandles['controlsView'] });
  m.inputState.applyPadBindings({
    buttons: PAD_DEFAULT_BINDINGS.buttons,
    accels: { ...PAD_DEFAULT_BINDINGS.accels, Y: [FREE_INDEX] },
  });
}

describe('shell/input: the pad while the desktop window lacks the focus', () => {
  it.each([
    { name: 'the D-pad Up', index: padIndex('Up'), sent: [FACE_NORTH], opened: [] },
    { name: 'A', index: padIndex('A'), sent: [], opened: [] },
    { name: 'Start', index: padIndex('Start'), sent: [], opened: ['menuView'] },
    { name: 'an accelerator', index: FREE_INDEX, sent: [], opened: ['menuView', 'controlsView'] },
  ])('a press of $name in an unfocused desktop window does nothing and leaves the keycaps` source; with the focus it acts [sws-5.4]', async ({
    index,
    sent,
    opened,
  }) => {
    const m = await freshUnder(DESKTOP_DOCUMENT);
    const focus = windowFocus(false);
    mountMenuAndControls(m);
    m.input.pollPad();
    setPad(index, true);
    m.input.pollPad();
    m.input.pollPad();
    setPad(index, false);
    m.input.pollPad();
    expect(moves(m)).toEqual([]);
    expect(m.frames.upperIds()).toEqual([]);
    expect(m.inputState.lastSource).toBe('keys');

    focus.has = true;
    m.input.pollPad();
    setPad(index, true);
    m.input.pollPad();
    expect(moves(m), 'control: with the focus').toEqual(sent);
    expect(m.frames.upperIds(), 'control: with the focus').toEqual(opened);
    expect(m.inputState.lastSource, 'control: with the focus').toBe('pad');
  });

  it('a direction held on the keyboard is let go, and its release sent once, on the first unfocused frame [sws-5.4]', async () => {
    const m = await freshUnder(DESKTOP_DOCUMENT);
    const focus = windowFocus(true);
    press('ArrowRight');
    m.input.pollPad();
    expect(m.inputState.held.isHeld(EAST), 'precondition: held while focused').toBe(true);
    expect(releases(m), 'precondition: nothing released').toEqual([]);
    focus.has = false;
    m.input.pollPad();
    expect(m.inputState.held.isHeld(EAST)).toBe(false);
    expect(releases(m)).toEqual([{}]);
    m.input.pollPad();
    expect(releases(m), 'a later unfocused frame sends no second release').toEqual([{}]);
  });

  it('a direction held on the pad is let go, and its release sent once, on the first unfocused frame [sws-5.4]', async () => {
    const m = await freshUnder(DESKTOP_DOCUMENT);
    const focus = windowFocus(true);
    setPad(padIndex('Up'), true);
    m.input.pollPad();
    m.input.pollPad();
    expect(m.inputState.held.isHeld(NORTH), 'precondition: held while focused').toBe(true);
    focus.has = false;
    m.input.pollPad();
    expect(m.inputState.held.isHeld(NORTH)).toBe(false);
    expect(releases(m)).toEqual([{}]);
    setPad(padIndex('Up'), false);
    m.input.pollPad();
    expect(releases(m), 'letting the button go sends no second release').toEqual([{}]);
  });

  it('a pad press in an unfocused desktop window does not work the session terminal; with the focus it does [sws-5.4]', async () => {
    const m = await freshUnder(DESKTOP_DOCUMENT);
    const focus = windowFocus(true);
    const rows = { applyRowOp: vi.fn() };
    m.views.mountViews({ sessionView: rows as unknown as ViewHandles['sessionView'] });
    m.link.state = 'expired';
    m.input.pollPad();
    focus.has = false;
    m.input.pollPad();
    setPad(padIndex('A'), true);
    m.input.pollPad();
    setPad(padIndex('A'), false);
    m.input.pollPad();
    expect(rows.applyRowOp).not.toHaveBeenCalled();
    focus.has = true;
    m.input.pollPad();
    setPad(padIndex('A'), true);
    m.input.pollPad();
    expect(rows.applyRowOp.mock.calls, 'control: with the focus').toEqual([[sessionPadOp('A')]]);
  });

  it('a pad press in an unfocused desktop window is not taken by a waiting Pad cell of Controls; with the focus it is [sws-5.4]', async () => {
    const m = await freshUnder(DESKTOP_DOCUMENT);
    const focus = windowFocus(false);
    const controls = openControls(m);
    controls.capturing = PAD_CELL;
    m.input.pollPad();
    setPad(padIndex('A'), true);
    m.input.pollPad();
    setPad(padIndex('A'), false);
    m.input.pollPad();
    expect(m.inputState.padBindings.buttons.Up).toEqual(PAD_DEFAULT_BINDINGS.buttons.Up);
    expect(m.input.controlsCapture(), 'the cell still waits').toEqual(PAD_CELL);
    expect(m.inputState.lastSource).toBe('keys');
    focus.has = true;
    m.input.pollPad();
    setPad(padIndex('A'), true);
    m.input.pollPad();
    expect(m.inputState.padBindings.buttons.Up, 'control: with the focus').toEqual(
      PAD_DEFAULT_BINDINGS.buttons.A,
    );
  });

  it('a button pressed while the window is unfocused and still held as the focus returns acts only once released and pressed again [sws-5.4]', async () => {
    const m = await freshUnder(DESKTOP_DOCUMENT);
    const focus = windowFocus(false);
    m.input.pollPad();
    setPad(padIndex('Up'), true);
    m.input.pollPad();
    focus.has = true;
    m.input.pollPad();
    m.input.pollPad();
    expect(moves(m), 'still held: nothing').toEqual([]);
    setPad(padIndex('Up'), false);
    m.input.pollPad();
    expect(moves(m), 'its release: nothing').toEqual([]);
    setPad(padIndex('Up'), true);
    m.input.pollPad();
    expect(moves(m)).toEqual([FACE_NORTH]);
  });
});

describe('shell/input: the window gains the focus', () => {
  it('in the desktop shell a button held as the window gains the focus, with no frame while away, acts only once released and pressed again [sws-5.4]', async () => {
    const m = await freshUnder(DESKTOP_DOCUMENT);
    windowFocus(true);
    m.input.pollPad();
    setPad(padIndex('Up'), true);
    m.input.padWindowFocused();
    m.input.pollPad();
    m.input.pollPad();
    expect(moves(m), 'still held: nothing').toEqual([]);
    setPad(padIndex('Up'), false);
    m.input.pollPad();
    setPad(padIndex('Up'), true);
    m.input.pollPad();
    expect(moves(m)).toEqual([FACE_NORTH]);
  });

  it('in the desktop shell a stick pushed as the window gains the focus acts only once centred and pushed again [sws-5.4]', async () => {
    const axes = [0, 0];
    Object.defineProperty(navigator, 'getGamepads', {
      configurable: true,
      value: () => [
        {
          index: 0,
          id: 'fake-pad',
          connected: true,
          mapping: 'standard',
          buttons: padButtons,
          axes,
        },
      ],
    });
    const m = await freshUnder(DESKTOP_DOCUMENT);
    windowFocus(true);
    m.input.pollPad();
    axes[1] = -1;
    m.input.padWindowFocused();
    m.input.pollPad();
    m.input.pollPad();
    expect(moves(m), 'still pushed: nothing').toEqual([]);
    axes[1] = 0;
    m.input.pollPad();
    axes[1] = -1;
    m.input.pollPad();
    expect(moves(m)).toEqual([FACE_NORTH]);
  });

  it('in the desktop shell a key pressed after the window gains the focus and before the next frame stays held [sws-5.4]', async () => {
    const m = await freshUnder(DESKTOP_DOCUMENT);
    windowFocus(true);
    m.input.padWindowFocused();
    press('ArrowRight');
    m.input.pollPad();
    expect(m.inputState.held.isHeld(EAST)).toBe(true);
    expect(releases(m)).toEqual([]);
  });

  it('in the desktop shell a direction the pad walks with is let go, and its release sent once, as the window gains the focus [sws-5.4]', async () => {
    const m = await freshUnder(DESKTOP_DOCUMENT);
    windowFocus(true);
    setPad(padIndex('Up'), true);
    m.input.pollPad();
    m.input.pollPad();
    expect(m.inputState.held.isHeld(NORTH), 'precondition: the pad walks').toBe(true);
    expect(releases(m), 'precondition: nothing released').toEqual([]);
    m.input.padWindowFocused();
    expect(m.inputState.held.isHeld(NORTH)).toBe(false);
    expect(releases(m)).toEqual([{}]);
    m.input.pollPad();
    setPad(padIndex('Up'), false);
    m.input.pollPad();
    expect(releases(m), 'letting the button go sends no second release').toEqual([{}]);
  });

  it('in the desktop shell a direction the pad walks with as the window gains the focus walks again only once released and pressed again [sws-5.4]', async () => {
    const m = await freshUnder(DESKTOP_DOCUMENT);
    windowFocus(true);
    setPad(padIndex('Up'), true);
    m.input.pollPad();
    m.input.pollPad();
    expect(moves(m), 'precondition: the pad walks').toEqual([FACE_NORTH]);
    m.input.padWindowFocused();
    m.input.pollPad();
    m.input.pollPad();
    setPad(padIndex('Up'), false);
    m.input.pollPad();
    expect(moves(m), 'still held, then released: nothing more').toEqual([FACE_NORTH]);
    expect(m.inputState.held.isHeld(NORTH)).toBe(false);
    setPad(padIndex('Up'), true);
    m.input.pollPad();
    expect(moves(m), 'pressed again').toEqual([FACE_NORTH, FACE_NORTH]);
    expect(m.inputState.held.isHeld(NORTH)).toBe(true);
  });

  it('in the desktop shell a direction held on the keyboard is let go, and its release sent once, as the window gains the focus [sws-5.4]', async () => {
    const m = await freshUnder(DESKTOP_DOCUMENT);
    windowFocus(true);
    press('ArrowRight');
    expect(m.inputState.held.isHeld(EAST), 'precondition: the key holds East').toBe(true);
    expect(releases(m), 'precondition: nothing released').toEqual([]);
    m.input.padWindowFocused();
    expect(m.inputState.held.isHeld(EAST)).toBe(false);
    expect(releases(m)).toEqual([{}]);
    release('ArrowRight');
    m.input.pollPad();
    expect(releases(m), 'the keyup sends no second release').toEqual([{}]);
  });

  it('in a browser a direction held on the pad as the window gains the focus stays held, and its release is sent [sws-5.5]', async () => {
    const m = await freshUnder(BROWSER_DOCUMENT);
    windowFocus(false);
    setPad(padIndex('Up'), true);
    m.input.pollPad();
    m.input.padWindowFocused();
    m.input.pollPad();
    expect(m.inputState.held.isHeld(NORTH)).toBe(true);
    expect(releases(m)).toEqual([]);
    setPad(padIndex('Up'), false);
    m.input.pollPad();
    expect(m.inputState.held.isHeld(NORTH)).toBe(false);
    expect(releases(m)).toEqual([{}]);
  });
});

describe('shell/input: the pad in a browser page without the focus', () => {
  it('in an unfocused browser page a pad direction walks and its release is sent [sws-5.5]', async () => {
    const m = await freshUnder(BROWSER_DOCUMENT);
    windowFocus(false);
    setPad(padIndex('Up'), true);
    m.input.pollPad();
    m.input.pollPad();
    expect(moves(m)).toEqual([FACE_NORTH]);
    expect(m.inputState.held.isHeld(NORTH)).toBe(true);
    expect(m.inputState.lastSource).toBe('pad');
    setPad(padIndex('Up'), false);
    m.input.pollPad();
    expect(releases(m)).toEqual([{}]);
  });

  it('in an unfocused browser page Start on the pad opens the menu [sws-5.5]', async () => {
    const m = await freshUnder(BROWSER_DOCUMENT);
    windowFocus(false);
    mountMenu(m);
    setPad(padIndex('Start'), true);
    m.input.pollPad();
    expect(m.frames.upperIds()).toEqual(['menuView']);
  });
});

// --- the pad and the shell's overlay -------------------------------------------------------------

/** Puts `bridge` on the page as the shell's, until the test ends. */
function setBridge(bridge: object): void {
  cleanups.push(() => {
    delete (globalThis as Record<string, unknown>)[SHELL_HOST_GLOBAL];
  });
  (globalThis as Record<string, unknown>)[SHELL_HOST_GLOBAL] = bridge;
}

/** A bridge whose `overlayOpen()` answers what `open` holds from here on. */
function overlay(open: boolean): { open: boolean } {
  const state = { open };
  setBridge({ overlayOpen: () => state.open });
  return state;
}

/** The two pages the game runs in, each with the focus. */
const PAGES = [
  { page: 'a desktop window', doc: DESKTOP_DOCUMENT },
  { page: 'a browser page', doc: BROWSER_DOCUMENT },
];

describe('shell/input: the overlay opens', () => {
  it.each(
    PAGES,
  )('in $page a direction held on the keyboard is let go, and its release sent once, on the first frame of the open overlay [sws-6.1]', async ({
    doc,
  }) => {
    const m = await freshUnder(doc);
    windowFocus(true);
    const state = overlay(false);
    press('ArrowRight');
    m.input.pollPad();
    expect(m.inputState.held.isHeld(EAST), 'precondition: held while closed').toBe(true);
    expect(releases(m), 'precondition: nothing released').toEqual([]);
    state.open = true;
    m.input.pollPad();
    expect(m.inputState.held.isHeld(EAST)).toBe(false);
    expect(releases(m)).toEqual([{}]);
    m.input.pollPad();
    release('ArrowRight');
    expect(releases(m), 'neither a later frame nor the keyup sends a second release').toEqual([{}]);
  });

  it.each(
    PAGES,
  )('in $page a direction held on the pad is let go, and its release sent once, on the first frame of the open overlay [sws-6.1]', async ({
    doc,
  }) => {
    const m = await freshUnder(doc);
    windowFocus(true);
    const state = overlay(false);
    setPad(padIndex('Up'), true);
    m.input.pollPad();
    m.input.pollPad();
    expect(m.inputState.held.isHeld(NORTH), 'precondition: held while closed').toBe(true);
    state.open = true;
    m.input.pollPad();
    expect(m.inputState.held.isHeld(NORTH)).toBe(false);
    expect(releases(m)).toEqual([{}]);
    setPad(padIndex('Up'), false);
    m.input.pollPad();
    expect(releases(m), 'letting the button go sends no second release').toEqual([{}]);
  });
});

describe('shell/input: while the overlay is open', () => {
  it.each([
    {
      name: 'the D-pad Up',
      index: padIndex('Up'),
      doc: DESKTOP_DOCUMENT,
      sent: [FACE_NORTH],
      opened: [],
    },
    {
      name: 'the D-pad Up, in a browser page,',
      index: padIndex('Up'),
      doc: BROWSER_DOCUMENT,
      sent: [FACE_NORTH],
      opened: [],
    },
    { name: 'A', index: padIndex('A'), doc: DESKTOP_DOCUMENT, sent: [], opened: [] },
    {
      name: 'Start',
      index: padIndex('Start'),
      doc: DESKTOP_DOCUMENT,
      sent: [],
      opened: ['menuView'],
    },
    {
      name: 'an accelerator',
      index: FREE_INDEX,
      doc: DESKTOP_DOCUMENT,
      sent: [],
      opened: ['menuView', 'controlsView'],
    },
  ])('a press of $name does nothing and leaves the keycaps` source; once it is closed it acts [sws-6.2]', async ({
    index,
    doc,
    sent,
    opened,
  }) => {
    const m = await freshUnder(doc);
    windowFocus(true);
    const state = overlay(true);
    mountMenuAndControls(m);
    m.input.pollPad();
    setPad(index, true);
    m.input.pollPad();
    m.input.pollPad();
    setPad(index, false);
    m.input.pollPad();
    expect(moves(m)).toEqual([]);
    expect(m.frames.upperIds()).toEqual([]);
    expect(m.inputState.lastSource).toBe('keys');

    state.open = false;
    m.input.pollPad();
    setPad(index, true);
    m.input.pollPad();
    expect(moves(m), 'control: closed').toEqual(sent);
    expect(m.frames.upperIds(), 'control: closed').toEqual(opened);
    expect(m.inputState.lastSource, 'control: closed').toBe('pad');
  });

  it('a pad press does not work the session terminal; once the overlay is closed it does [sws-6.2]', async () => {
    const m = await freshUnder(DESKTOP_DOCUMENT);
    windowFocus(true);
    const state = overlay(false);
    const rows = { applyRowOp: vi.fn() };
    m.views.mountViews({ sessionView: rows as unknown as ViewHandles['sessionView'] });
    m.link.state = 'expired';
    m.input.pollPad();
    state.open = true;
    m.input.pollPad();
    setPad(padIndex('A'), true);
    m.input.pollPad();
    setPad(padIndex('A'), false);
    m.input.pollPad();
    expect(rows.applyRowOp).not.toHaveBeenCalled();
    state.open = false;
    m.input.pollPad();
    setPad(padIndex('A'), true);
    m.input.pollPad();
    expect(rows.applyRowOp.mock.calls, 'control: closed').toEqual([[sessionPadOp('A')]]);
  });

  it('a pad press is not taken by a waiting Pad cell of Controls; once the overlay is closed it is [sws-6.2]', async () => {
    const m = await freshUnder(DESKTOP_DOCUMENT);
    windowFocus(true);
    const state = overlay(true);
    const controls = openControls(m);
    controls.capturing = PAD_CELL;
    m.input.pollPad();
    setPad(padIndex('A'), true);
    m.input.pollPad();
    setPad(padIndex('A'), false);
    m.input.pollPad();
    expect(m.inputState.padBindings.buttons.Up).toEqual(PAD_DEFAULT_BINDINGS.buttons.Up);
    expect(m.input.controlsCapture(), 'the cell still waits').toEqual(PAD_CELL);
    expect(m.inputState.lastSource).toBe('keys');
    state.open = false;
    m.input.pollPad();
    setPad(padIndex('A'), true);
    m.input.pollPad();
    expect(m.inputState.padBindings.buttons.Up, 'control: closed').toEqual(
      PAD_DEFAULT_BINDINGS.buttons.A,
    );
  });
});

describe('shell/input: the overlay closes', () => {
  it('a button still held acts only once released and pressed again [sws-6.2]', async () => {
    const m = await freshUnder(DESKTOP_DOCUMENT);
    windowFocus(true);
    const state = overlay(true);
    m.input.pollPad();
    setPad(padIndex('Up'), true);
    m.input.pollPad();
    state.open = false;
    m.input.pollPad();
    m.input.pollPad();
    expect(moves(m), 'still held: nothing').toEqual([]);
    setPad(padIndex('Up'), false);
    m.input.pollPad();
    expect(moves(m), 'its release: nothing').toEqual([]);
    setPad(padIndex('Up'), true);
    m.input.pollPad();
    expect(moves(m)).toEqual([FACE_NORTH]);
  });

  it('a stick still pushed acts only once centred and pushed again [sws-6.2]', async () => {
    const axes = [0, 0];
    Object.defineProperty(navigator, 'getGamepads', {
      configurable: true,
      value: () => [
        {
          index: 0,
          id: 'fake-pad',
          connected: true,
          mapping: 'standard',
          buttons: padButtons,
          axes,
        },
      ],
    });
    const m = await freshUnder(DESKTOP_DOCUMENT);
    windowFocus(true);
    const state = overlay(true);
    m.input.pollPad();
    axes[1] = -1;
    m.input.pollPad();
    state.open = false;
    m.input.pollPad();
    m.input.pollPad();
    expect(moves(m), 'still pushed: nothing').toEqual([]);
    axes[1] = 0;
    m.input.pollPad();
    axes[1] = -1;
    m.input.pollPad();
    expect(moves(m)).toEqual([FACE_NORTH]);
  });

  it('a key still held does not walk, nor does an OS repeat of it; let go and pressed again it walks [sws-6.2]', async () => {
    const m = await freshUnder(DESKTOP_DOCUMENT);
    windowFocus(true);
    const state = overlay(false);
    press('ArrowRight');
    m.input.pollPad();
    expect(moves(m), 'precondition: the key press sent a move').toHaveLength(1);
    state.open = true;
    m.input.pollPad();
    state.open = false;
    m.input.pollPad();
    press('ArrowRight', el('world'), { repeat: true });
    m.input.pollPad();
    expect(m.inputState.held.isHeld(EAST), 'still held: nothing').toBe(false);
    expect(moves(m), 'still held: nothing').toHaveLength(1);
    release('ArrowRight');
    press('ArrowRight');
    m.input.pollPad();
    expect(m.inputState.held.isHeld(EAST)).toBe(true);
    expect(moves(m)).toHaveLength(2);
  });
});

describe('shell/input: a bridge that does not say the overlay is open', () => {
  it.each<{ label: string; bridge: object }>([
    { label: 'has no overlayOpen', bridge: {} },
    {
      label: 'throws',
      bridge: {
        overlayOpen: () => {
          throw new Error('refused (test)');
        },
      },
    },
    { label: 'answers 1', bridge: { overlayOpen: () => 1 } },
    { label: "answers 'true'", bridge: { overlayOpen: () => 'true' } },
    { label: 'answers a Promise of true', bridge: { overlayOpen: () => Promise.resolve(true) } },
  ])('a bridge that $label leaves the pad playing; one that answers true stops it [sws-6.3]', async ({
    bridge,
  }) => {
    const m = await freshUnder(DESKTOP_DOCUMENT);
    windowFocus(true);
    setBridge(bridge);
    setPad(padIndex('Up'), true);
    m.input.pollPad();
    m.input.pollPad();
    expect(moves(m), 'the press acts').toEqual([FACE_NORTH]);
    expect(m.inputState.held.isHeld(NORTH), 'the direction stays held').toBe(true);
    expect(releases(m)).toEqual([]);
    overlay(true);
    m.input.pollPad();
    expect(m.inputState.held.isHeld(NORTH), 'control: open').toBe(false);
  });
});

// --- the pad and the shell's keyboard ------------------------------------------------------------

const FIELD_RECT = { x: 40, y: 120, width: 320, height: 28 };
const MOVE_DOWN: RowOp = { kind: 'move', delta: 1 };
const ACTIVATE: RowOp = { kind: 'activate' };

/** A bridge whose `showKeyboard` stays unanswered until the test answers it; `more` are the
 *  bridge's other members. */
function keyboardBridge(more: object = {}) {
  let settle: (answer: unknown) => void = () => undefined;
  const showKeyboard = vi.fn(
    (_field: unknown): Promise<unknown> =>
      new Promise<unknown>((resolve) => {
        settle = resolve;
      }),
  );
  setBridge({ ...more, showKeyboard });
  const answer = async (value: unknown): Promise<void> => {
    settle(value);
    await macrotask();
  };
  return { showKeyboard, answer };
}

/** A focused text field in `parent` (the game screen by default), drawn at `FIELD_RECT`. */
function focusField(parent: HTMLElement = el('game-screen')): HTMLInputElement {
  const field = document.createElement('input');
  field.type = 'text';
  field.value = 'Kip';
  vi.spyOn(field, 'getBoundingClientRect').mockReturnValue(FIELD_RECT as DOMRect);
  parent.append(field);
  field.focus();
  expect(document.activeElement, 'fixture: the field is focused').toBe(field);
  return field;
}

/** Profile on top with a recording view that knows of no field: a button and a focused text field
 *  stand in its frame. An A that reaches the screen is an `ACTIVATE` in `ops`; `onOp` is what the
 *  screen then does. */
function openFieldScreen(m: Loaded, onOp: (op: RowOp) => void = () => undefined) {
  const frame = document.createElement('div');
  const button = document.createElement('button');
  frame.append(button);
  el('game-screen').append(frame);
  const profile = Object.assign(fakeView(), { applyRowOp: vi.fn(onOp) });
  m.frames.openFrame(
    'profileView',
    m.frames.frameOpenOf(() => profile),
    () => profile.show(),
  );
  expect(m.frames.upperIds(), 'fixture: Profile is the top frame').toEqual(['profileView']);
  const field = focusField(frame);
  const ops = (): RowOp[] => profile.applyRowOp.mock.calls.map(([op]) => op);
  return { frame, button, field, ops };
}

/** One frame with the pad button `index` down or up. */
function padFrame(m: Loaded, index: number, down: boolean): void {
  setPad(index, down);
  m.input.pollPad();
}

/** The keyboard asked for over `field` as a routed pad press asks, whatever frame is on top. */
async function askDirectly(field: HTMLElement): Promise<void> {
  const { askForKeyboard, duringPadPress } = await import('./padTyping');
  duringPadPress(() => {
    askForKeyboard(field);
  });
}

/** The frame loop's router tick: the repeats that are due. */
function tickRouter(m: Loaded): void {
  for (const effect of m.inputState.inputRouter.tick(m.input.routeCtx())) {
    m.input.applyRouterEffect(effect);
  }
}

describe('shell/input: what asks for the keyboard', () => {
  it('A on the pad with a text field focused asks once, with the field`s rectangle [sws-7.1]', async () => {
    const m = await freshUnder(DESKTOP_DOCUMENT);
    windowFocus(true);
    const { showKeyboard } = keyboardBridge();
    openFieldScreen(m);
    padFrame(m, padIndex('A'), true);
    m.input.pollPad();
    m.input.pollPad();
    expect(showKeyboard.mock.calls, 'A held over later polls too').toEqual([[FIELD_RECT]]);
  });

  it('the A that asks does not reach the screen; A off the field does [sws-7.1]', async () => {
    const m = await freshUnder(DESKTOP_DOCUMENT);
    windowFocus(true);
    const { showKeyboard, answer } = keyboardBridge();
    const { button, ops } = openFieldScreen(m);
    padFrame(m, padIndex('A'), true);
    padFrame(m, padIndex('A'), false);
    expect(ops()).toEqual([]);
    await answer('closed');
    button.focus();
    padFrame(m, padIndex('A'), true);
    expect(ops(), 'control: off the field').toEqual([ACTIVATE]);
    expect(showKeyboard, 'and that press asked nothing').toHaveBeenCalledTimes(1);
  });

  it('B on the pad with a text field focused asks nothing and closes the frame [sws-7.1]', async () => {
    const m = await freshUnder(DESKTOP_DOCUMENT);
    windowFocus(true);
    const { showKeyboard } = keyboardBridge();
    openFieldScreen(m);
    padFrame(m, padIndex('B'), true);
    expect(m.frames.upperIds()).toEqual([]);
    expect(showKeyboard).not.toHaveBeenCalled();
  });

  it('A on the pad with a text field outside the game screen focused asks nothing [sws-7.1]', async () => {
    const m = await freshUnder(DESKTOP_DOCUMENT);
    windowFocus(true);
    const { showKeyboard } = keyboardBridge();
    const { ops } = openFieldScreen(m);
    el('outside').focus();
    expect(document.activeElement, 'precondition').toBe(el('outside'));
    padFrame(m, padIndex('A'), true);
    expect(showKeyboard).not.toHaveBeenCalled();
    expect(ops()).toEqual([]);
  });

  it('Enter in the field presses A in the screen and asks nothing [sws-7.1]', async () => {
    const m = await freshUnder(DESKTOP_DOCUMENT);
    windowFocus(true);
    const { showKeyboard } = keyboardBridge();
    const { field, ops } = openFieldScreen(m);
    press('Enter', field);
    expect(ops(), 'the screen got A').toEqual([ACTIVATE]);
    expect(showKeyboard).not.toHaveBeenCalled();
  });

  it('the pointer`s A with the field focused reaches the screen and asks nothing [sws-7.1]', async () => {
    const m = await freshUnder(DESKTOP_DOCUMENT);
    windowFocus(true);
    const { showKeyboard } = keyboardBridge();
    const { ops } = openFieldScreen(m);
    m.input.pointerPress('A');
    expect(ops(), 'the screen got A').toEqual([ACTIVATE]);
    expect(showKeyboard).not.toHaveBeenCalled();
  });

  it('a field focused while A is held asks nothing, neither then nor at the release of A [sws-7.1]', async () => {
    const m = await freshUnder(DESKTOP_DOCUMENT);
    windowFocus(true);
    const { showKeyboard } = keyboardBridge();
    const { button, field } = openFieldScreen(m);
    button.focus();
    padFrame(m, padIndex('A'), true);
    field.focus();
    m.input.pollPad();
    padFrame(m, padIndex('A'), false);
    expect(showKeyboard).not.toHaveBeenCalled();
    padFrame(m, padIndex('A'), true);
    expect(showKeyboard, 'control: a press on the field').toHaveBeenCalledTimes(1);
  });

  it('A released over the field in the poll that presses another button asks nothing [sws-7.1]', async () => {
    const m = await freshUnder(DESKTOP_DOCUMENT);
    windowFocus(true);
    const { showKeyboard } = keyboardBridge();
    const { button, field, ops } = openFieldScreen(m);
    button.focus();
    padFrame(m, padIndex('A'), true);
    field.focus();
    setPad(padIndex('A'), false);
    padFrame(m, padIndex('Down'), true);
    expect(showKeyboard).not.toHaveBeenCalled();
    expect(ops()).toEqual([ACTIVATE, MOVE_DOWN]);
  });

  it('an A that opens a screen which focuses a field asks nothing; the next A asks [sws-7.1]', async () => {
    const m = await freshUnder(DESKTOP_DOCUMENT);
    windowFocus(true);
    const { showKeyboard } = keyboardBridge();
    const { button, field } = openFieldScreen(m, (op) => {
      if (op.kind === 'activate') m.screens.openControls();
    });
    const controls = fakeControls();
    controls.show.mockImplementation(() => {
      controls.visible = true;
      field.focus();
    });
    m.views.mountViews({ controlsView: controls as unknown as ViewHandles['controlsView'] });
    button.focus();
    padFrame(m, padIndex('A'), true);
    expect(m.frames.upperIds(), 'the press opened it').toEqual(['profileView', 'controlsView']);
    expect(document.activeElement, 'and it focused the field').toBe(field);
    expect(showKeyboard).not.toHaveBeenCalled();
    padFrame(m, padIndex('A'), false);
    padFrame(m, padIndex('A'), true);
    expect(showKeyboard, 'control: the next A').toHaveBeenCalledTimes(1);
  });

  it('an A read after a direction that moved the focus onto the field asks, both in one poll [sws-7.1]', async () => {
    const m = await freshUnder(DESKTOP_DOCUMENT);
    windowFocus(true);
    const { showKeyboard } = keyboardBridge();
    const screen = openFieldScreen(m, (op) => {
      if (op.kind === 'move') screen.field.focus();
    });
    screen.button.focus();
    // A poll reads its buttons by index, so the two trade places to put Down ahead of A.
    m.inputState.applyPadBindings({
      buttons: {
        ...PAD_DEFAULT_BINDINGS.buttons,
        A: PAD_DEFAULT_BINDINGS.buttons.Down,
        Down: PAD_DEFAULT_BINDINGS.buttons.A,
      },
      accels: PAD_DEFAULT_BINDINGS.accels,
    });
    setPad(padIndex('A'), true);
    setPad(padIndex('Down'), true);
    m.input.pollPad();
    expect(screen.ops()).toEqual([MOVE_DOWN]);
    expect(showKeyboard.mock.calls).toEqual([[FIELD_RECT]]);
  });

  it('a poll that holds only a release asks nothing, whatever the release reaches [sws-7.1]', async () => {
    const m = await freshUnder(DESKTOP_DOCUMENT);
    windowFocus(true);
    const { showKeyboard } = keyboardBridge();
    const { askForKeyboard } = await import('./padTyping');
    const field = focusField();
    padFrame(m, padIndex('Up'), true);
    const letGo = vi.spyOn(m.inputState.held, 'release').mockImplementation(() => {
      askForKeyboard(field);
    });
    padFrame(m, padIndex('Up'), false);
    expect(letGo, 'the release was routed').toHaveBeenCalledTimes(1);
    expect(showKeyboard).not.toHaveBeenCalled();
  });

  it('a screen a pad accelerator opens asks nothing as it opens [sws-7.1]', async () => {
    const m = await freshUnder(DESKTOP_DOCUMENT);
    windowFocus(true);
    const { showKeyboard } = keyboardBridge();
    const { askForKeyboard } = await import('./padTyping');
    const field = focusField();
    mountMenuAndControls(m);
    const controls = fakeControls();
    controls.show.mockImplementation(() => {
      controls.visible = true;
      askForKeyboard(field);
    });
    m.views.mountViews({ controlsView: controls as unknown as ViewHandles['controlsView'] });
    padFrame(m, FREE_INDEX, true);
    expect(m.frames.upperIds(), 'the accelerator opened it').toEqual(['menuView', 'controlsView']);
    expect(showKeyboard).not.toHaveBeenCalled();
  });

  // Every pad button but A, which asks, and B, which has its own test above.
  const OTHER_BUTTONS = VBUTTONS.filter((button) => button !== 'A' && button !== 'B');

  it.each(OTHER_BUTTONS)('%s with a text field focused asks nothing [sws-7.1]', async (button) => {
    const m = await freshUnder(DESKTOP_DOCUMENT);
    windowFocus(true);
    const { showKeyboard } = keyboardBridge();
    const { field } = openFieldScreen(m);
    expect(m.inputState.lastSource, 'precondition: no pad press yet').toBe('keys');
    padFrame(m, padIndex(button), true);
    expect(m.inputState.lastSource, 'the pad press was read').toBe('pad');
    expect(showKeyboard).not.toHaveBeenCalled();
    padFrame(m, padIndex(button), false);
    field.focus();
    padFrame(m, padIndex('A'), true);
    expect(showKeyboard.mock.calls, 'control: A on the same field').toEqual([[FIELD_RECT]]);
  });
});

describe('shell/input: a row whose A opens a field', () => {
  /** A screen with a button focused, whose A puts the focus on its field and then tells of the
   *  opening through a callback wired to `askForKeyboard`, as the nickname row of Monsters does. */
  async function openRowScreen(m: Loaded) {
    const { askForKeyboard } = await import('./padTyping');
    const screen = openFieldScreen(m, (op) => {
      if (op.kind !== 'activate') return;
      screen.field.focus();
      askForKeyboard(screen.field);
    });
    screen.button.focus();
    return screen;
  }

  it('opened by A on the pad it asks once, with the field`s rectangle [sws-7.1]', async () => {
    const m = await freshUnder(DESKTOP_DOCUMENT);
    windowFocus(true);
    const { showKeyboard } = keyboardBridge();
    const { ops } = await openRowScreen(m);
    padFrame(m, padIndex('A'), true);
    expect(ops(), 'the row was opened').toEqual([ACTIVATE]);
    expect(showKeyboard.mock.calls).toEqual([[FIELD_RECT]]);
  });

  it('opened by Enter it asks nothing [sws-7.1]', async () => {
    const m = await freshUnder(DESKTOP_DOCUMENT);
    windowFocus(true);
    const { showKeyboard } = keyboardBridge();
    const { ops } = await openRowScreen(m);
    press('Enter');
    expect(ops(), 'the row was opened').toEqual([ACTIVATE]);
    expect(showKeyboard).not.toHaveBeenCalled();
  });

  it('opened by the pointer it asks nothing [sws-7.1]', async () => {
    const m = await freshUnder(DESKTOP_DOCUMENT);
    windowFocus(true);
    const { showKeyboard } = keyboardBridge();
    const { ops } = await openRowScreen(m);
    m.input.pointerPress('A');
    expect(ops(), 'the row was opened').toEqual([ACTIVATE]);
    expect(showKeyboard).not.toHaveBeenCalled();
  });

  it('the poll that opened it ends there: B down in it does not close the frame [sws-7.2]', async () => {
    const m = await freshUnder(DESKTOP_DOCUMENT);
    windowFocus(true);
    const { showKeyboard } = keyboardBridge();
    await openRowScreen(m);
    setPad(padIndex('A'), true);
    setPad(padIndex('B'), true);
    m.input.pollPad();
    expect(showKeyboard).toHaveBeenCalledTimes(1);
    expect(m.frames.upperIds()).toEqual(['profileView']);
  });
});

describe('shell/input: which focused elements A asks for', () => {
  const ELEMENT_RECT = { x: 12, y: 300, width: 90, height: 22 };

  const input = (type?: string): HTMLInputElement => {
    const made = document.createElement('input');
    if (type !== undefined) made.setAttribute('type', type);
    return made;
  };

  /** Profile open, naming no field, with `made` appended to its frame beside its other field. */
  function focusAdded(m: Loaded, made: HTMLElement) {
    const screen = openFieldScreen(m);
    vi.spyOn(made, 'getBoundingClientRect').mockReturnValue(ELEMENT_RECT as DOMRect);
    screen.frame.append(made);
    made.focus();
    expect(document.activeElement, 'fixture: the element is focused').toBe(made);
    return screen;
  }

  it.each<{ name: string; make: () => HTMLElement }>([
    ...['text', 'search', 'email', 'password', 'tel', 'url', 'number'].map((type) => ({
      name: `an input of type ${type}`,
      make: () => input(type),
    })),
    { name: 'an input with no type', make: () => input() },
    { name: 'a textarea', make: () => document.createElement('textarea') },
  ])('$name added to an open screen: A asks once, with its rectangle [sws-7.8]', async ({
    make,
  }) => {
    const m = await freshUnder(DESKTOP_DOCUMENT);
    windowFocus(true);
    const { showKeyboard } = keyboardBridge();
    focusAdded(m, make());
    padFrame(m, padIndex('A'), true);
    expect(showKeyboard.mock.calls).toEqual([[ELEMENT_RECT]]);
  });

  // `once` is done to the element after it took the focus: a disabled one cannot take it.
  it.each<{ name: string; make: () => HTMLElement; once?: (made: HTMLElement) => void }>([
    {
      name: 'a read-only input',
      make: () => Object.assign(input('text'), { readOnly: true }),
    },
    {
      name: 'an input disabled while focused',
      make: () => input('text'),
      once: (made) => made.setAttribute('disabled', ''),
    },
    {
      name: 'a read-only textarea',
      make: () => Object.assign(document.createElement('textarea'), { readOnly: true }),
    },
    { name: 'a checkbox', make: () => input('checkbox') },
    { name: 'a range', make: () => input('range') },
    { name: 'an input of type button', make: () => input('button') },
    { name: 'a button', make: () => document.createElement('button') },
  ])('$name added to an open screen: A asks nothing and reaches the screen [sws-7.8]', async ({
    make,
    once,
  }) => {
    const m = await freshUnder(DESKTOP_DOCUMENT);
    windowFocus(true);
    const { showKeyboard } = keyboardBridge();
    const made = make();
    const { field, ops } = focusAdded(m, made);
    once?.(made);
    expect(document.activeElement, 'precondition: still focused').toBe(made);
    padFrame(m, padIndex('A'), true);
    expect(showKeyboard).not.toHaveBeenCalled();
    expect(ops()).toEqual([ACTIVATE]);
    padFrame(m, padIndex('A'), false);
    field.focus();
    padFrame(m, padIndex('A'), true);
    expect(showKeyboard.mock.calls, 'control: the editable field').toEqual([[FIELD_RECT]]);
  });
});

describe('shell/input: while a keyboard request is pending', () => {
  it.each<{ name: string; index: number; acted: RowOp[]; asked: number; opened: string[] }>([
    { name: 'A', index: padIndex('A'), acted: [], asked: 2, opened: ['profileView'] },
    { name: 'B', index: padIndex('B'), acted: [], asked: 1, opened: [] },
    {
      name: 'the D-pad Down',
      index: padIndex('Down'),
      acted: [MOVE_DOWN],
      asked: 1,
      opened: ['profileView'],
    },
    {
      name: 'an accelerator',
      index: FREE_INDEX,
      acted: [],
      asked: 1,
      opened: ['menuView', 'controlsView'],
    },
  ])('a press of $name does nothing and leaves the keycaps` source; once it is answered it acts [sws-7.2]', async ({
    index,
    acted,
    asked,
    opened,
  }) => {
    const m = await freshUnder(DESKTOP_DOCUMENT);
    windowFocus(true);
    const { showKeyboard, answer } = keyboardBridge();
    mountMenuAndControls(m);
    const { ops } = openFieldScreen(m);
    padFrame(m, padIndex('A'), true);
    expect(showKeyboard, 'precondition: asked').toHaveBeenCalledTimes(1);
    padFrame(m, padIndex('A'), false);
    m.inputState.noteInputSource('keys');

    padFrame(m, index, true);
    m.input.pollPad();
    padFrame(m, index, false);
    expect(ops()).toEqual([]);
    expect(m.frames.upperIds()).toEqual(['profileView']);
    expect(showKeyboard).toHaveBeenCalledTimes(1);
    expect(m.inputState.lastSource).toBe('keys');

    await answer('closed');
    m.input.pollPad();
    padFrame(m, index, true);
    expect(ops(), 'control: answered').toEqual(acted);
    expect(showKeyboard, 'control: answered, A asks again').toHaveBeenCalledTimes(asked);
    expect(m.frames.upperIds(), 'control: answered').toEqual(opened);
    expect(m.inputState.lastSource, 'control: answered').toBe('pad');
  });

  it('a pad press does not work the session terminal; once the request is answered it does [sws-7.2]', async () => {
    const m = await freshUnder(DESKTOP_DOCUMENT);
    windowFocus(true);
    const { showKeyboard, answer } = keyboardBridge();
    const rows = { applyRowOp: vi.fn() };
    m.views.mountViews({ sessionView: rows as unknown as ViewHandles['sessionView'] });
    await askDirectly(focusField());
    expect(showKeyboard, 'precondition: asked').toHaveBeenCalledTimes(1);
    m.link.state = 'expired';
    m.input.pollPad();
    m.input.pollPad();
    padFrame(m, padIndex('A'), true);
    padFrame(m, padIndex('A'), false);
    expect(rows.applyRowOp).not.toHaveBeenCalled();
    await answer('closed');
    m.input.pollPad();
    padFrame(m, padIndex('A'), true);
    expect(rows.applyRowOp.mock.calls, 'control: answered').toEqual([[sessionPadOp('A')]]);
  });

  it('a pad press is not taken by a waiting Pad cell of Controls; once the request is answered it is [sws-7.2]', async () => {
    const m = await freshUnder(DESKTOP_DOCUMENT);
    windowFocus(true);
    const { showKeyboard, answer } = keyboardBridge();
    const controls = openControls(m);
    controls.capturing = PAD_CELL;
    await askDirectly(focusField());
    expect(showKeyboard, 'precondition: asked').toHaveBeenCalledTimes(1);
    m.input.pollPad();
    padFrame(m, padIndex('A'), true);
    padFrame(m, padIndex('A'), false);
    expect(m.inputState.padBindings.buttons.Up).toEqual(PAD_DEFAULT_BINDINGS.buttons.Up);
    expect(m.input.controlsCapture(), 'the cell still waits').toEqual(PAD_CELL);
    expect(m.inputState.lastSource).toBe('keys');
    await answer('closed');
    m.input.pollPad();
    padFrame(m, padIndex('A'), true);
    expect(m.inputState.padBindings.buttons.Up, 'control: answered').toEqual(
      PAD_DEFAULT_BINDINGS.buttons.A,
    );
  });

  it('a direction held on the keyboard is let go, and its release sent once, on the first frame of the request [sws-7.2]', async () => {
    const m = await freshUnder(DESKTOP_DOCUMENT);
    windowFocus(true);
    keyboardBridge();
    press('ArrowRight');
    m.input.pollPad();
    expect(m.inputState.held.isHeld(EAST), 'precondition: held before the ask').toBe(true);
    expect(releases(m), 'precondition: nothing released').toEqual([]);
    await askDirectly(focusField());
    m.input.pollPad();
    expect(m.inputState.held.isHeld(EAST)).toBe(false);
    expect(releases(m)).toEqual([{}]);
    m.input.pollPad();
    release('ArrowRight');
    expect(releases(m), 'neither a later frame nor the keyup sends a second release').toEqual([{}]);
  });

  it('a direction held on the pad is let go, and its release sent once, on the first frame of the request [sws-7.2]', async () => {
    const m = await freshUnder(DESKTOP_DOCUMENT);
    windowFocus(true);
    keyboardBridge();
    padFrame(m, padIndex('Up'), true);
    m.input.pollPad();
    expect(m.inputState.held.isHeld(NORTH), 'precondition: held before the ask').toBe(true);
    await askDirectly(focusField());
    m.input.pollPad();
    expect(m.inputState.held.isHeld(NORTH)).toBe(false);
    expect(releases(m)).toEqual([{}]);
    padFrame(m, padIndex('Up'), false);
    expect(releases(m), 'letting the button go sends no second release').toEqual([{}]);
  });

  it('Enter in the field still presses A in the screen, and asks for no second keyboard [sws-7.2]', async () => {
    const m = await freshUnder(DESKTOP_DOCUMENT);
    windowFocus(true);
    const { showKeyboard } = keyboardBridge();
    const { field, ops } = openFieldScreen(m);
    padFrame(m, padIndex('A'), true);
    padFrame(m, padIndex('A'), false);
    expect(showKeyboard, 'precondition: asked').toHaveBeenCalledTimes(1);
    press('Enter', field);
    expect(ops()).toEqual([ACTIVATE]);
    expect(showKeyboard).toHaveBeenCalledTimes(1);
  });
});

describe('shell/input: the poll that asks for the keyboard', () => {
  it('ends there: B down in the same poll as A does not close the frame [sws-7.2]', async () => {
    const m = await freshUnder(DESKTOP_DOCUMENT);
    windowFocus(true);
    const { showKeyboard } = keyboardBridge();
    openFieldScreen(m);
    setPad(padIndex('A'), true);
    setPad(padIndex('B'), true);
    m.input.pollPad();
    expect(showKeyboard).toHaveBeenCalledTimes(1);
    expect(m.frames.upperIds()).toEqual(['profileView']);
  });

  it('ends there: an accelerator down in the same poll as A does not run [sws-7.2]', async () => {
    const m = await freshUnder(DESKTOP_DOCUMENT);
    windowFocus(true);
    const { showKeyboard } = keyboardBridge();
    mountMenuAndControls(m);
    openFieldScreen(m);
    setPad(padIndex('A'), true);
    setPad(FREE_INDEX, true);
    m.input.pollPad();
    expect(showKeyboard).toHaveBeenCalledTimes(1);
    expect(m.frames.upperIds()).toEqual(['profileView']);
  });

  it('lets go of a direction the pad held: it repeats no more, from that frame on [sws-7.2]', async () => {
    const m = await freshUnder(DESKTOP_DOCUMENT);
    windowFocus(true);
    const { showKeyboard } = keyboardBridge();
    const { ops } = openFieldScreen(m);
    padFrame(m, padIndex('Down'), true);
    clock.now += REPEAT_DELAY_MS;
    tickRouter(m);
    expect(ops(), 'precondition: the held direction repeats').toEqual([MOVE_DOWN, MOVE_DOWN]);
    clock.now += REPEAT_PERIOD_MS;
    padFrame(m, padIndex('A'), true);
    expect(showKeyboard, 'precondition: asked').toHaveBeenCalledTimes(1);
    tickRouter(m);
    expect(ops()).toEqual([MOVE_DOWN, MOVE_DOWN]);
  });
});

describe('shell/input: a keyboard request ends', () => {
  it.each([
    'closed',
    'busy',
  ])('answered %s, a fresh press acts on the next frame [sws-7.3]', async (value) => {
    const m = await freshUnder(DESKTOP_DOCUMENT);
    windowFocus(true);
    const { showKeyboard, answer } = keyboardBridge();
    const { ops } = openFieldScreen(m);
    padFrame(m, padIndex('A'), true);
    padFrame(m, padIndex('A'), false);
    expect(showKeyboard, 'precondition: asked').toHaveBeenCalledTimes(1);
    await answer(value);
    padFrame(m, padIndex('Down'), true);
    expect(ops()).toEqual([MOVE_DOWN]);
  });

  it.each([
    'closed',
    'busy',
  ])('answered %s, the A still held since the ask asks again only once released and pressed again [sws-7.3]', async (value) => {
    const m = await freshUnder(DESKTOP_DOCUMENT);
    windowFocus(true);
    const { showKeyboard, answer } = keyboardBridge();
    openFieldScreen(m);
    padFrame(m, padIndex('A'), true);
    m.input.pollPad();
    await answer(value);
    m.input.pollPad();
    m.input.pollPad();
    expect(showKeyboard, 'still held: nothing').toHaveBeenCalledTimes(1);
    padFrame(m, padIndex('A'), false);
    expect(showKeyboard, 'its release: nothing').toHaveBeenCalledTimes(1);
    padFrame(m, padIndex('A'), true);
    expect(showKeyboard).toHaveBeenCalledTimes(2);
  });

  it('a button pressed during the request and still held at the answer acts only once released and pressed again [sws-7.3]', async () => {
    const m = await freshUnder(DESKTOP_DOCUMENT);
    windowFocus(true);
    const { showKeyboard, answer } = keyboardBridge();
    const { ops } = openFieldScreen(m);
    padFrame(m, padIndex('A'), true);
    expect(showKeyboard, 'precondition: asked').toHaveBeenCalledTimes(1);
    padFrame(m, padIndex('A'), false);
    padFrame(m, padIndex('Down'), true);
    await answer('closed');
    m.input.pollPad();
    m.input.pollPad();
    padFrame(m, padIndex('Down'), false);
    expect(ops(), 'still held, then released: nothing').toEqual([]);
    padFrame(m, padIndex('Down'), true);
    expect(ops()).toEqual([MOVE_DOWN]);
  });

  it('the field loses the focus in a window that keeps it: the pad acts from the next frame, the request unanswered [sws-7.3]', async () => {
    const m = await freshUnder(DESKTOP_DOCUMENT);
    windowFocus(true);
    const { showKeyboard } = keyboardBridge();
    const { ops } = openFieldScreen(m);
    padFrame(m, padIndex('A'), true);
    expect(showKeyboard, 'precondition: asked').toHaveBeenCalledTimes(1);
    padFrame(m, padIndex('A'), false);
    el('world').focus();
    padFrame(m, padIndex('Down'), true);
    expect(ops()).toEqual([MOVE_DOWN]);
  });

  it('a focus the field lost under an open overlay ends the request: once the overlay closes the pad acts, the focus back on the field [sws-7.3]', async () => {
    const m = await freshUnder(DESKTOP_DOCUMENT);
    windowFocus(true);
    const state = { open: false };
    const { showKeyboard } = keyboardBridge({ overlayOpen: () => state.open });
    const { field, ops } = openFieldScreen(m);
    padFrame(m, padIndex('A'), true);
    expect(showKeyboard, 'precondition: asked').toHaveBeenCalledTimes(1);
    state.open = true;
    padFrame(m, padIndex('A'), false);
    el('world').focus();
    padFrame(m, padIndex('Down'), true);
    expect(ops(), 'the overlay still holds the pad').toEqual([]);
    padFrame(m, padIndex('Down'), false);
    field.focus();
    state.open = false;
    m.input.pollPad();
    padFrame(m, padIndex('Down'), true);
    expect(ops()).toEqual([MOVE_DOWN]);
  });

  it('a focus the field lost while the window lacks it ends nothing: back in front with the field focused, the pad is still paused [sws-7.3]', async () => {
    const m = await freshUnder(DESKTOP_DOCUMENT);
    const focus = windowFocus(true);
    const { answer } = keyboardBridge();
    const { field, ops } = openFieldScreen(m);
    padFrame(m, padIndex('A'), true);
    padFrame(m, padIndex('A'), false);
    focus.has = false;
    el('world').focus();
    m.input.pollPad();
    m.input.pollPad();
    field.focus();
    focus.has = true;
    m.input.pollPad();
    padFrame(m, padIndex('Down'), true);
    padFrame(m, padIndex('Down'), false);
    expect(ops()).toEqual([]);
    await answer('closed');
    padFrame(m, padIndex('Down'), true);
    expect(ops(), 'control: answered').toEqual([MOVE_DOWN]);
  });

  it('answered unavailable, the field keeps its text and its focus [sws-7.3]', async () => {
    const m = await freshUnder(DESKTOP_DOCUMENT);
    windowFocus(true);
    const { showKeyboard, answer } = keyboardBridge();
    const { field } = openFieldScreen(m);
    const text = field.value;
    padFrame(m, padIndex('A'), true);
    expect(showKeyboard, 'precondition: asked').toHaveBeenCalledTimes(1);
    await answer('unavailable');
    m.input.pollPad();
    expect(field.value).toBe(text);
    expect(document.activeElement).toBe(field);
  });
});

// --- the page's own keyboard ---------------------------------------------------------------------

/** The `data-key` of the key under the cursor of the page's own keyboard; null while it is closed. */
const keysCursor = (): string | null =>
  document.querySelector('.mr-keys .mr-key.is-active')?.getAttribute('data-key') ?? null;

/** Whether the page's own keyboard is drawn. */
const keysShown = (): boolean => document.querySelector('.mr-keys') !== null;

/** Press the pad's `button` for one frame and release it for the next. */
function padTap(m: Loaded, button: VButton): void {
  padFrame(m, padIndex(button), true);
  padFrame(m, padIndex(button), false);
}

/** The page's own keyboard opened with the pad over the field of an open screen, in a page whose
 *  shell shows none; nothing is held. The caret stands after the second letter of `Kip`. */
async function openKeys(doc: ShellDocument = BROWSER_DOCUMENT) {
  const m = await freshUnder(doc);
  const focus = windowFocus(true);
  mountMenuAndControls(m);
  const screen = openFieldScreen(m);
  padTap(m, 'A');
  expect(keysCursor(), 'precondition: the keyboard is open').toBe('q');
  screen.field.setSelectionRange(2, 2);
  return { m, focus, ...screen };
}

/** Move the cursor from `q` to the key `target` of the last row. */
function toLastRow(m: Loaded, target: 'done' | 'close'): void {
  padTap(m, 'Up');
  padTap(m, 'Up');
  padTap(m, 'Left');
  if (target === 'done') padTap(m, 'Left');
  expect(keysCursor(), 'precondition: the cursor').toBe(target);
}

describe('shell/input: a page with no keyboard to ask for', () => {
  it.each<{ name: string; bridge: object | undefined }>([
    { name: 'no bridge', bridge: undefined },
    { name: 'a bridge without showKeyboard', bridge: { overlayOpen: () => false } },
  ])('with $name, A on the field opens the page`s own keyboard at once and reaches no screen; B down in the same poll closes neither it nor the frame [sws-10.1]', async ({
    bridge,
  }) => {
    const m = await freshUnder(BROWSER_DOCUMENT);
    windowFocus(true);
    if (bridge !== undefined) setBridge(bridge);
    const { field, ops } = openFieldScreen(m);
    setPad(padIndex('A'), true);
    setPad(padIndex('B'), true);
    m.input.pollPad();
    expect(keysCursor()).toBe('q');
    m.input.pollPad();
    m.input.pollPad();
    expect(keysShown(), 'B still held').toBe(true);
    expect(field.value, 'A still held').toBe('Kip');
    expect(ops()).toEqual([]);
    expect(m.frames.upperIds()).toEqual(['profileView']);
  });

  it('in a browser page an accelerator down in the same poll as A on the field does not run [sws-10.3]', async () => {
    const m = await freshUnder(BROWSER_DOCUMENT);
    windowFocus(true);
    mountMenuAndControls(m);
    openFieldScreen(m);
    setPad(padIndex('A'), true);
    setPad(FREE_INDEX, true);
    m.input.pollPad();
    m.input.pollPad();
    expect(keysShown()).toBe(true);
    expect(m.frames.upperIds()).toEqual(['profileView']);
  });

  it('in a browser page the press after A works the keyboard on the next frame, A still held [sws-10.3]', async () => {
    const m = await freshUnder(BROWSER_DOCUMENT);
    windowFocus(true);
    const { ops } = openFieldScreen(m);
    padFrame(m, padIndex('A'), true);
    padFrame(m, padIndex('Down'), true);
    expect(keysCursor()).toBe('a');
    expect(ops()).toEqual([]);
  });

  it('in a browser page the A that opens the keyboard lets go of a direction the pad held: it repeats no more [sws-10.3]', async () => {
    const m = await freshUnder(BROWSER_DOCUMENT);
    windowFocus(true);
    const { ops } = openFieldScreen(m);
    padFrame(m, padIndex('Down'), true);
    clock.now += REPEAT_DELAY_MS;
    tickRouter(m);
    expect(ops(), 'precondition: the held direction repeats').toEqual([MOVE_DOWN, MOVE_DOWN]);
    clock.now += REPEAT_PERIOD_MS;
    padFrame(m, padIndex('A'), true);
    expect(keysShown(), 'precondition: the keyboard is open').toBe(true);
    tickRouter(m);
    expect(ops()).toEqual([MOVE_DOWN, MOVE_DOWN]);
  });

  it('in a browser page an A whose routing opens the keyboard and then throws lets go of a direction the pad held: it repeats no more [sws-10.3]', async () => {
    const m = await freshUnder(BROWSER_DOCUMENT);
    windowFocus(true);
    const { askForKeyboard } = await import('./padTyping');
    const { button, field, ops } = openFieldScreen(m);
    button.focus();
    // The screen ask ends the Monsters line first, and an error there surfaces from the poll (the
    // screen host catches one of the view).
    let opens = false;
    const box = {
      clearOutcome: (): void => {
        if (!opens) return;
        opens = false;
        field.focus();
        askForKeyboard(field);
        throw new Error('route failed');
      },
    };
    m.views.mountViews({ boxView: box as unknown as ViewHandles['boxView'] });
    padFrame(m, padIndex('Down'), true);
    clock.now += REPEAT_DELAY_MS;
    tickRouter(m);
    expect(ops(), 'precondition: the held direction repeats').toEqual([MOVE_DOWN, MOVE_DOWN]);
    opens = true;
    expect(() => padFrame(m, padIndex('A'), true)).toThrow('route failed');
    for (let frame = 0; frame < 3; frame += 1) {
      clock.now += REPEAT_DELAY_MS;
      tickRouter(m);
      m.input.pollPad();
    }
    expect(keysShown(), 'the keyboard is open').toBe(true);
    expect(ops()).toEqual([MOVE_DOWN, MOVE_DOWN]);
  });
});

describe('shell/input: what opens the page`s own keyboard', () => {
  it('answered unavailable, the keyboard is open and the next frames are its own: a fresh press moves its cursor and not the screen [sws-10.1]', async () => {
    const m = await freshUnder(DESKTOP_DOCUMENT);
    windowFocus(true);
    const { answer } = keyboardBridge();
    const { ops } = openFieldScreen(m);
    padTap(m, 'A');
    expect(keysShown(), 'unanswered').toBe(false);
    await answer('unavailable');
    m.input.pollPad();
    expect(keysCursor()).toBe('q');
    padFrame(m, padIndex('Down'), true);
    expect(keysCursor()).toBe('a');
    expect(ops()).toEqual([]);
  });

  it('answered unavailable, the A still held since the ask types only once released and pressed again [sws-10.1]', async () => {
    const m = await freshUnder(DESKTOP_DOCUMENT);
    windowFocus(true);
    const { showKeyboard, answer } = keyboardBridge();
    const { field } = openFieldScreen(m);
    padFrame(m, padIndex('A'), true);
    m.input.pollPad();
    await answer('unavailable');
    m.input.pollPad();
    m.input.pollPad();
    padFrame(m, padIndex('A'), false);
    expect(field.value, 'still held, then released').toBe('Kip');
    field.setSelectionRange(3, 3);
    padFrame(m, padIndex('A'), true);
    expect(field.value).toBe('Kipq');
    expect(showKeyboard, 'and it asks the shell nothing').toHaveBeenCalledTimes(1);
  });

  it.each([
    { name: 'alone', also: [] },
    { name: 'with B down in the same poll', also: [padIndex('B')] },
    { name: 'with the D-pad Down in the same poll', also: [padIndex('Down')] },
  ])('in a browser page a row opened by A on the pad $name opens it over the field [sws-10.1]', async ({
    also,
  }) => {
    const m = await freshUnder(BROWSER_DOCUMENT);
    windowFocus(true);
    const { askForKeyboard } = await import('./padTyping');
    const screen = openFieldScreen(m, (op) => {
      if (op.kind !== 'activate') return;
      screen.field.focus();
      askForKeyboard(screen.field);
    });
    screen.button.focus();
    setPad(padIndex('A'), true);
    for (const index of also) setPad(index, true);
    m.input.pollPad();
    m.input.pollPad();
    expect(keysCursor()).toBe('q');
    expect(screen.field.value).toBe('Kip');
    expect(screen.ops(), 'the row was opened').toEqual([ACTIVATE]);
    expect(m.frames.upperIds()).toEqual(['profileView']);
  });

  it.each<{ name: string; act: (m: Loaded, field: HTMLElement) => void }>([
    { name: 'Enter in the field', act: (_m, field) => press('Enter', field) },
    { name: 'the pointer`s A', act: (m) => m.input.pointerPress('A') },
  ])('in a browser page $name reaches the screen and opens none; A on the pad opens it [sws-10.1]', async ({
    act,
  }) => {
    const m = await freshUnder(BROWSER_DOCUMENT);
    windowFocus(true);
    const { field, ops } = openFieldScreen(m);
    act(m, field);
    m.input.pollPad();
    expect(ops()).toEqual([ACTIVATE]);
    expect(keysShown()).toBe(false);
    padFrame(m, padIndex('A'), true);
    expect(keysShown(), 'control: the pad').toBe(true);
  });
});

describe('shell/input: a press while the page`s own keyboard is open', () => {
  interface Pressed {
    /** The key under the cursor after the press; null: the press closed the keyboard. */
    readonly cursor: string | null;
    /** The field's text and caret after it, `Ki|p` before it. */
    readonly text: string;
    readonly caret: number;
  }
  const PRESSED: Record<VButton, Pressed> = {
    Up: { cursor: '1', text: 'Kip', caret: 2 },
    Down: { cursor: 'a', text: 'Kip', caret: 2 },
    Left: { cursor: 'p', text: 'Kip', caret: 2 },
    Right: { cursor: 'w', text: 'Kip', caret: 2 },
    A: { cursor: 'q', text: 'Kiqp', caret: 3 },
    B: { cursor: null, text: 'Kip', caret: 2 },
    X: { cursor: 'q', text: 'Kp', caret: 1 },
    Y: { cursor: 'q', text: 'Ki p', caret: 3 },
    LB: { cursor: 'q', text: 'Kip', caret: 1 },
    RB: { cursor: 'q', text: 'Kip', caret: 3 },
    Start: { cursor: null, text: 'Kip', caret: 2 },
    Select: { cursor: 'q', text: 'Kip', caret: 2 },
  };

  it.each(
    VBUTTONS,
  )('%s acts on the keyboard and is not routed to the screen; with the keyboard closed it is [sws-10.3]', async (button) => {
    const { m, field, button: other } = await openKeys();
    const { padKeyboard } = await import('./padTyping');
    const route = vi.spyOn(m.inputState.inputRouter, 'route');
    padTap(m, button);
    const { cursor, text, caret } = PRESSED[button];
    expect(keysCursor()).toBe(cursor);
    expect(field.value).toBe(text);
    expect(field.selectionStart).toBe(caret);
    // Done's Enter at the field is the A of the commit.
    expect(route.mock.calls.map(([edge]) => edge)).toEqual(
      button === 'Start' ? [{ button: 'A', down: true }] : [],
    );
    expect(m.frames.upperIds()).toEqual(['profileView']);

    padKeyboard.close();
    other.focus();
    route.mockClear();
    route.mockReturnValue({ consumed: false, effects: [] });
    padFrame(m, padIndex(button), true);
    expect(
      route.mock.calls.map(([edge]) => edge),
      'control: closed',
    ).toEqual([{ button, down: true }]);
  });

  it('an accelerator does nothing; once the keyboard is closed it opens its screen [sws-10.3]', async () => {
    const { m, field } = await openKeys();
    padFrame(m, FREE_INDEX, true);
    m.input.pollPad();
    padFrame(m, FREE_INDEX, false);
    expect(m.frames.upperIds()).toEqual(['profileView']);
    expect(keysCursor()).toBe('q');
    expect(field.value).toBe('Kip');
    padTap(m, 'B');
    padFrame(m, FREE_INDEX, true);
    expect(m.frames.upperIds(), 'control: closed').toEqual(['menuView', 'controlsView']);
  });

  it('an accelerator down in the poll whose B closes the keyboard does not run [sws-10.3]', async () => {
    const { m } = await openKeys();
    setPad(padIndex('B'), true);
    setPad(FREE_INDEX, true);
    m.input.pollPad();
    m.input.pollPad();
    expect(keysShown(), 'precondition: B closed it').toBe(false);
    expect(m.frames.upperIds()).toEqual(['profileView']);
    padFrame(m, FREE_INDEX, false);
    padFrame(m, FREE_INDEX, true);
    expect(m.frames.upperIds(), 'control: pressed again').toEqual(['menuView', 'controlsView']);
  });

  it('B closes the keyboard and keeps the text; still held it does nothing, pressed again it closes the frame [sws-10.3]', async () => {
    const { m, field } = await openKeys();
    padTap(m, 'A');
    padFrame(m, padIndex('B'), true);
    expect(keysShown()).toBe(false);
    m.input.pollPad();
    m.input.pollPad();
    padFrame(m, padIndex('B'), false);
    expect(m.frames.upperIds(), 'still held, then released').toEqual(['profileView']);
    expect(field.value).toBe('Kiqp');
    padFrame(m, padIndex('B'), true);
    expect(m.frames.upperIds()).toEqual([]);
  });

  it('Start closes the keyboard; still held it does nothing, pressed again it reaches the screen [sws-10.3]', async () => {
    const { m } = await openKeys();
    padFrame(m, padIndex('Start'), true);
    expect(keysShown()).toBe(false);
    m.input.pollPad();
    m.input.pollPad();
    padFrame(m, padIndex('Start'), false);
    expect(m.frames.upperIds(), 'still held, then released').toEqual(['profileView']);
    padFrame(m, padIndex('Start'), true);
    expect(m.frames.upperIds()).toEqual([]);
  });

  it('A on Close closes the keyboard; still held it does nothing, pressed again it opens it again [sws-10.3]', async () => {
    const { m, field, ops } = await openKeys();
    toLastRow(m, 'close');
    padFrame(m, padIndex('A'), true);
    expect(keysShown()).toBe(false);
    m.input.pollPad();
    m.input.pollPad();
    padFrame(m, padIndex('A'), false);
    expect(keysShown(), 'still held, then released').toBe(false);
    expect(ops()).toEqual([]);
    expect(field.value).toBe('Kip');
    padFrame(m, padIndex('A'), true);
    expect(keysCursor()).toBe('q');
  });

  it('B down in the poll whose A on Close closes the keyboard does not close the frame, until pressed again [sws-10.3]', async () => {
    const { m } = await openKeys();
    toLastRow(m, 'close');
    setPad(padIndex('A'), true);
    setPad(padIndex('B'), true);
    m.input.pollPad();
    m.input.pollPad();
    expect(keysShown()).toBe(false);
    padFrame(m, padIndex('B'), false);
    expect(m.frames.upperIds()).toEqual(['profileView']);
    padFrame(m, padIndex('B'), true);
    expect(m.frames.upperIds(), 'control: pressed again').toEqual([]);
  });

  it.each<{ name: string; index: number; prepare: (m: Loaded) => void }>([
    { name: 'Start', index: padIndex('Start'), prepare: () => undefined },
    { name: 'A on Done', index: padIndex('A'), prepare: (m) => toLastRow(m, 'done') },
  ])('$name closes the keyboard and sends the field one Enter; the screen gets that commit alone [sws-10.3]', async ({
    index,
    prepare,
  }) => {
    const { m, field, ops } = await openKeys();
    prepare(m);
    const keys: { key: string; code: string; open: boolean }[] = [];
    field.addEventListener('keydown', (e) => {
      keys.push({ key: e.key, code: e.code, open: keysShown() });
    });
    padFrame(m, index, true);
    m.input.pollPad();
    padFrame(m, index, false);
    expect(keys).toEqual([{ key: 'Enter', code: 'Enter', open: false }]);
    expect(ops()).toEqual([ACTIVATE]);
    expect(m.frames.upperIds()).toEqual(['profileView']);
    expect(keysShown()).toBe(false);
  });

  it('with A moved to another pad button, that button types and the default one does nothing [sws-10.3]', async () => {
    const m = await freshUnder(BROWSER_DOCUMENT);
    windowFocus(true);
    m.inputState.applyPadBindings({
      buttons: { ...PAD_DEFAULT_BINDINGS.buttons, A: [FREE_INDEX] },
      accels: PAD_DEFAULT_BINDINGS.accels,
    });
    const { field } = openFieldScreen(m);
    padFrame(m, FREE_INDEX, true);
    padFrame(m, FREE_INDEX, false);
    expect(keysCursor(), 'it opened the keyboard').toBe('q');
    field.setSelectionRange(3, 3);
    padFrame(m, padIndex('A'), true);
    padFrame(m, padIndex('A'), false);
    expect(field.value, 'the default A').toBe('Kip');
    padFrame(m, FREE_INDEX, true);
    expect(field.value).toBe('Kipq');
  });

  it.each<{ name: string; index: number }>([
    { name: 'a move of the cursor', index: padIndex('Down') },
    { name: 'a typed key', index: padIndex('A') },
    { name: 'a B that closes it', index: padIndex('B') },
    { name: 'a Done, whose Enter the page notes as a key,', index: padIndex('Start') },
  ])('after $name the keycaps are the pad`s [sws-10.3]', async ({ index }) => {
    const { m, field } = await openKeys();
    const noteKeys = (): void => m.inputState.noteInputSource('keys');
    window.addEventListener('keydown', noteKeys, true);
    cleanups.push(() => window.removeEventListener('keydown', noteKeys, true));
    field.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', code: 'KeyZ', bubbles: true }));
    expect(m.inputState.lastSource, 'precondition: a key was pressed last').toBe('keys');
    padFrame(m, index, true);
    expect(m.inputState.lastSource).toBe('pad');
  });

  it.each<{ name: string; index: number }>([
    { name: 'an accelerator', index: FREE_INDEX },
    { name: 'a button', index: padIndex('Down') },
  ])('$name makes the pad the source and clears the hover mark [sws-10.3]', async ({ index }) => {
    const { m } = await openKeys();
    const { source, hover } = pointer(m);
    m.input.mountPointerSource(source);
    m.inputState.noteInputSource('keys');
    m.input.pollPad();
    expect([m.inputState.lastSource, hover()], 'control: no press').toEqual(['keys', true]);
    padFrame(m, index, true);
    expect([m.inputState.lastSource, hover()]).toEqual(['pad', false]);
    expect(keysShown(), 'the keyboard is open').toBe(true);
  });

  it('a release alone leaves the source and the hover mark; the next press changes both [sws-10.3]', async () => {
    const { m } = await openKeys();
    padFrame(m, padIndex('Down'), true);
    const { source, hover } = pointer(m);
    m.input.mountPointerSource(source);
    m.inputState.noteInputSource('keys');
    padFrame(m, padIndex('Down'), false);
    expect([m.inputState.lastSource, hover()]).toEqual(['keys', true]);
    padFrame(m, padIndex('Down'), true);
    expect([m.inputState.lastSource, hover()], 'control: a press').toEqual(['pad', false]);
  });
});

describe('shell/input: the page`s own keyboard and what else holds a direction', () => {
  it.each<{ name: string; letGo: (m: Loaded) => void }>([
    {
      name: 'let go while it is open',
      letGo: (m) => padFrame(m, padIndex('Down'), false),
    },
    {
      name: 'let go after B closed it',
      letGo: (m) => {
        padTap(m, 'B');
        padFrame(m, padIndex('Down'), false);
      },
    },
  ])('a direction pressed on the pad while it is open, $name, leaves a key`s hold of it repeating [sws-10.3]', async ({
    letGo,
  }) => {
    const { m, ops } = await openKeys();
    padFrame(m, padIndex('Down'), true);
    expect(keysCursor(), 'precondition: the keyboard took the press').toBe('a');
    press('ArrowDown');
    expect(ops(), 'precondition: the key reached the screen').toEqual([MOVE_DOWN]);
    letGo(m);
    clock.now += REPEAT_DELAY_MS;
    tickRouter(m);
    expect(ops()).toEqual([MOVE_DOWN, MOVE_DOWN]);
  });
});

describe('shell/input: the field of the page`s own keyboard is lost', () => {
  it.each<{ name: string; lose: (screen: { frame: HTMLElement; field: HTMLElement }) => void }>([
    { name: 'loses the focus', lose: () => el('world').focus() },
    {
      name: 'is in a frame that is hidden',
      lose: ({ frame }) => {
        frame.style.display = 'none';
      },
    },
    { name: 'is removed', lose: ({ field }) => field.remove() },
  ])('the field $name: the keyboard closes on the next frame, a press first read in it acts nowhere and the next one acts in the screen [sws-10.3]', async ({
    lose,
  }) => {
    const { m, frame, field, ops } = await openKeys();
    m.input.pollPad();
    expect(keysShown(), 'control: a frame with the field focused').toBe(true);
    lose({ frame, field });
    padFrame(m, padIndex('Down'), true);
    expect(keysShown()).toBe(false);
    expect(field.value, 'the text is kept').toBe('Kip');
    m.input.pollPad();
    padFrame(m, padIndex('Down'), false);
    expect(ops()).toEqual([]);
    padFrame(m, padIndex('Down'), true);
    expect(ops()).toEqual([MOVE_DOWN]);
  });

  it('the field removed while the shell`s overlay is open closes the keyboard [sws-10.3]', async () => {
    const { m, field } = await openKeys(DESKTOP_DOCUMENT);
    overlay(true);
    m.input.pollPad();
    m.input.pollPad();
    expect(keysShown(), 'control: the overlay alone').toBe(true);
    field.remove();
    m.input.pollPad();
    expect(keysShown()).toBe(false);
  });
});

describe('shell/input: the page`s own keyboard while the pad is elsewhere', () => {
  it.each<{ name: string; leave: (focus: { has: boolean }) => () => void }>([
    {
      name: 'the shell`s overlay is open',
      leave: () => {
        const state = overlay(true);
        return () => {
          state.open = false;
        };
      },
    },
    {
      name: 'the desktop window lacks the focus',
      leave: (focus) => {
        focus.has = false;
        return () => {
          focus.has = true;
        };
      },
    },
  ])('it stays open and types nothing while $name; a button held through the end acts only once pressed again [sws-10.3]', async ({
    leave,
  }) => {
    const { m, focus, field, ops } = await openKeys(DESKTOP_DOCUMENT);
    const comeBack = leave(focus);
    m.input.pollPad();
    padTap(m, 'A');
    padFrame(m, padIndex('A'), true);
    expect(keysCursor()).toBe('q');
    expect(field.value).toBe('Kip');
    comeBack();
    m.input.pollPad();
    m.input.pollPad();
    padFrame(m, padIndex('A'), false);
    expect(field.value, 'still held, then released').toBe('Kip');
    expect(keysCursor()).toBe('q');
    padFrame(m, padIndex('A'), true);
    expect(field.value).toBe('Kiqp');
    expect(ops()).toEqual([]);
  });

  it('the session terminal coming up closes it, and the pad then works the terminal [sws-10.3]', async () => {
    const { m, field } = await openKeys();
    const rows = { applyRowOp: vi.fn() };
    m.views.mountViews({ sessionView: rows as unknown as ViewHandles['sessionView'] });
    m.input.pollPad();
    expect(keysShown(), 'control: no terminal').toBe(true);
    m.link.state = 'expired';
    m.input.pollPad();
    expect(keysShown()).toBe(false);
    padFrame(m, padIndex('A'), true);
    expect(rows.applyRowOp.mock.calls).toEqual([[sessionPadOp('A')]]);
    expect(field.value).toBe('Kip');
  });
});

// --- what is held as the focus goes or the overlay opens -----------------------------------------

describe('shell/input: a consumed key still down as the overlay opens', () => {
  it('its repeats are cancelled, under the overlay and after it, until it is released [rb-184 C2.3]', async () => {
    const m = await freshUnder(DESKTOP_DOCUMENT);
    windowFocus(true);
    const state = overlay(false);
    openControls(m);
    const button = document.createElement('button');
    el('game-screen').append(button);
    m.input.pollPad();
    expect(press('Enter').defaultPrevented, 'precondition: the press was consumed').toBe(true);
    state.open = true;
    m.input.pollPad();
    m.input.pollPad();
    const repeat = (): boolean => press('Enter', button, { repeat: true }).defaultPrevented;
    expect(repeat(), 'the overlay open').toBe(true);
    state.open = false;
    m.input.pollPad();
    expect(repeat(), 'the overlay closed').toBe(true);
    release('Enter', button);
    expect(repeat(), 'control: released').toBe(false);
  });

  it.each([
    'F8',
    'F9',
  ])('the repeats of a consumed %s are cancelled too [rb-184 C2.3]', async (code) => {
    const m = await freshUnder(DESKTOP_DOCUMENT);
    windowFocus(true);
    const state = overlay(false);
    const shown = { visible: true, dismiss: vi.fn() };
    m.views.mountViews({ errorOverlayView: shown as unknown as ViewHandles['errorOverlayView'] });
    m.input.pollPad();
    const downloads = watchDownloads();
    try {
      expect(press(code).defaultPrevented, 'precondition: the press was consumed').toBe(true);
      state.open = true;
      m.input.pollPad();
      expect(press(code, el('world'), { repeat: true }).defaultPrevented).toBe(true);
    } finally {
      release(code);
      downloads.restore();
    }
  });

  it('consumed while a keyboard request already holds the pad, its repeats are cancelled in a field that stops its keys and outside the game screen [rb-184 C2.3]', async () => {
    const m = await freshUnder(DESKTOP_DOCUMENT);
    windowFocus(true);
    const state = { open: false };
    const { showKeyboard } = keyboardBridge({ overlayOpen: () => state.open });
    const { field } = openFieldScreen(m);
    padFrame(m, padIndex('A'), true);
    padFrame(m, padIndex('A'), false);
    expect(showKeyboard, 'precondition: asked').toHaveBeenCalledTimes(1);
    expect(press('Enter', field).defaultPrevented, 'precondition: consumed').toBe(true);
    m.input.pollPad();
    state.open = true;
    m.input.pollPad();
    field.addEventListener('keydown', (e) => e.stopPropagation());
    const outside = document.createElement('button');
    document.body.append(outside);
    const repeats = () => ({
      field: press('Enter', field, { repeat: true }).defaultPrevented,
      outside: press('Enter', outside, { repeat: true }).defaultPrevented,
    });
    const down = repeats();
    release('Enter', outside);
    expect(down).toEqual({ field: true, outside: true });
    expect(repeats(), 'control: released').toEqual({ field: false, outside: false });
  });
});

describe('shell/input: a key a Controls capture refused, still down as the focus goes', () => {
  it('the repeats of a protected key are cancelled until it is released [rb-184 C2.3]', async () => {
    const m = await fresh();
    const { releaseOnFocusLoss } = await import('./movement');
    openControls(m).capturing = KEY_SLOT;
    // B's only key: binding it to Y would leave B with none.
    expect(press('Backspace').defaultPrevented, 'precondition: prevented').toBe(true);
    expect(m.input.controlsCapture(), 'precondition: refused').toEqual(KEY_SLOT);
    releaseOnFocusLoss();
    const repeats = () => ({
      world: press('Backspace', el('world'), { repeat: true }).defaultPrevented,
      outside: press('Backspace', el('outside'), { repeat: true }).defaultPrevented,
    });
    const down = repeats();
    release('Backspace');
    expect(down).toEqual({ world: true, outside: true });
    expect(repeats(), 'control: released').toEqual({ world: false, outside: false });
  });

  it.each([
    'Tab',
    'F5',
  ])('a reserved %s stays the browser`s, its repeats too [rb-184 C2.3]', async (code) => {
    const m = await fresh();
    const { releaseOnFocusLoss } = await import('./movement');
    openControls(m).capturing = KEY_SLOT;
    const first = press(code).defaultPrevented;
    expect(m.input.controlsCapture(), 'precondition: refused').toEqual(KEY_SLOT);
    releaseOnFocusLoss();
    const repeat = press(code, el('world'), { repeat: true }).defaultPrevented;
    release(code);
    expect({ first, repeat }).toEqual({ first: false, repeat: false });
  });
});

/** A mounted real pointer source and a touch on the world, its ring shown. `presses` are the
 *  buttons the source pressed; `longPress` passes the long-press time. */
function touchWorld(m: Loaded) {
  const presses: VButton[] = [];
  const timers = new Map<number, () => void>();
  let made = 0;
  const { source } = pointer(m, (button) => presses.push(button), {
    now: () => clock.now,
    setTimeout: (fn) => {
      made += 1;
      timers.set(made, fn);
      return made;
    },
    clearTimeout: (h) => {
      timers.delete(h);
    },
  });
  m.input.mountPointerSource(source);
  el('world').dispatchEvent(
    new PointerEvent('pointerdown', {
      pointerType: 'touch',
      pointerId: 1,
      isPrimary: true,
      clientX: 5,
      clientY: 5,
      bubbles: true,
      cancelable: true,
    }),
  );
  const rings = (): number => el('game-screen').querySelectorAll('.mr-longpress-ring').length;
  expect(rings(), 'fixture: the touch shows its ring').toBe(1);
  const longPress = (): void => {
    clock.now += LONG_PRESS_MS;
    for (const [h, fn] of [...timers]) {
      timers.delete(h);
      fn();
    }
  };
  return { presses, rings, longPress };
}

describe('shell/input: a touch as the focus goes or the overlay opens', () => {
  it('the focus lost during a touch removes its ring, and its long-press presses nothing [rb-184 C2.4]', async () => {
    const m = await fresh();
    const { releaseOnFocusLoss } = await import('./movement');
    const { presses, rings, longPress } = touchWorld(m);
    releaseOnFocusLoss();
    expect(rings()).toBe(0);
    longPress();
    expect(presses).toEqual([]);
  });

  it.each(
    PAGES,
  )('in $page the overlay opening during a touch removes its ring, and its long-press presses nothing [rb-184 C2.4]', async ({
    doc,
  }) => {
    const m = await freshUnder(doc);
    windowFocus(true);
    const state = overlay(false);
    m.input.pollPad();
    const { presses, rings, longPress } = touchWorld(m);
    m.input.pollPad();
    expect(rings(), 'precondition: a frame with the overlay closed keeps it').toBe(1);
    state.open = true;
    m.input.pollPad();
    expect(rings()).toBe(0);
    longPress();
    expect(presses).toEqual([]);
  });

  it('the overlay opening during a touch made while a keyboard request is pending removes its ring, and its long-press presses nothing [rb-184 C2.4]', async () => {
    const m = await freshUnder(DESKTOP_DOCUMENT);
    windowFocus(true);
    const state = { open: false };
    const { showKeyboard } = keyboardBridge({ overlayOpen: () => state.open });
    openFieldScreen(m);
    padFrame(m, padIndex('A'), true);
    padFrame(m, padIndex('A'), false);
    expect(showKeyboard, 'precondition: asked').toHaveBeenCalledTimes(1);
    const { presses, rings, longPress } = touchWorld(m);
    m.input.pollPad();
    expect(rings(), 'precondition: the request alone keeps it').toBe(1);
    state.open = true;
    m.input.pollPad();
    expect(rings()).toBe(0);
    longPress();
    expect(presses).toEqual([]);
  });

  it('in the desktop shell a touch as the window gains the focus keeps its ring, and its long-press presses B [rb-184 C2.4]', async () => {
    const m = await freshUnder(DESKTOP_DOCUMENT);
    windowFocus(true);
    const { presses, rings, longPress } = touchWorld(m);
    m.input.padWindowFocused();
    expect(rings()).toBe(1);
    longPress();
    expect(presses).toEqual(['B']);
  });

  it('a pointer press routes nothing while the overlay is open, and routes once it is closed [rb-184 C2.4]', async () => {
    const m = await freshUnder(DESKTOP_DOCUMENT);
    windowFocus(true);
    const state = overlay(true);
    m.input.pointerPress('Up');
    expect(moves(m)).toEqual([]);
    state.open = false;
    m.input.pointerPress('Up');
    expect(moves(m)).toEqual([FACE_NORTH]);
  });

  it('pointerTop answers other while the overlay is open, at the world and over a frame, and what is on top once it is closed [rb-184 C2.4]', async () => {
    const m = await freshUnder(DESKTOP_DOCUMENT);
    windowFocus(true);
    const state = overlay(false);
    const both = () => {
      state.open = true;
      const open = m.input.pointerTop();
      state.open = false;
      return { open, closed: m.input.pointerTop() };
    };
    expect(both(), 'the bare world').toEqual({ open: 'other', closed: 'world' });
    openFieldScreen(m);
    expect(both(), 'a frame').toEqual({ open: 'other', closed: 'frame' });
  });

  it('a hover while the overlay is open leaves the row list alive: once it is closed a hover moves the cursor [rb-184 C2.4]', async () => {
    const m = await freshUnder(DESKTOP_DOCUMENT);
    windowFocus(true);
    const state = overlay(true);
    const list = document.createElement('div');
    list.innerHTML = '<div data-nav-key="a" class="is-active"></div><div data-nav-key="b"></div>';
    const rows = [...list.children];
    const cursor = (): number => rows.findIndex((row) => row.classList.contains('is-active'));
    const { frame } = openFieldScreen(m, (op) => {
      if (op.kind !== 'move') return;
      const to = cursor() + op.delta;
      rows.forEach((row, i) => {
        row.classList.toggle('is-active', i === to);
      });
    });
    frame.setAttribute('aria-modal', 'true');
    frame.append(list);
    // Wired as main.ts wires it.
    m.input.mountPointerSource(
      new m.PointerSource(el('game-screen'), () => m.input.worldCanvasEl, {
        top: m.input.pointerTop,
        press: m.input.pointerPress,
        capturing: () => m.input.controlsCapture() !== null,
        cancelCapture: m.input.cancelControlsCapture,
      }),
    );
    const hoverSecondRow = (clientX: number): void => {
      rows[1]?.dispatchEvent(
        new PointerEvent('pointermove', { pointerType: 'mouse', clientX, bubbles: true }),
      );
    };
    hoverSecondRow(5);
    expect(cursor(), 'the overlay open').toBe(0);
    state.open = false;
    hoverSecondRow(6);
    expect(cursor(), 'the overlay closed').toBe(1);
  });
});

describe('shell/input: the poll that starts a Controls capture', () => {
  it('ends there: B down in the same poll as A does not end the capture [sws-7.2]', async () => {
    const m = await freshUnder(DESKTOP_DOCUMENT);
    windowFocus(true);
    openControls(m);
    expect(m.input.controlsCapture(), 'precondition: nothing waits').toBeNull();
    setPad(padIndex('A'), true);
    setPad(padIndex('B'), true);
    m.input.pollPad();
    expect(m.input.controlsCapture()).not.toBeNull();
  });

  it('a B pressed in that poll ends the capture only once released and pressed again [sws-7.2]', async () => {
    const m = await freshUnder(DESKTOP_DOCUMENT);
    windowFocus(true);
    openControls(m);
    setPad(padIndex('A'), true);
    setPad(padIndex('B'), true);
    m.input.pollPad();
    m.input.pollPad();
    padFrame(m, padIndex('B'), false);
    expect(m.input.controlsCapture(), 'still held, then released: nothing').not.toBeNull();
    padFrame(m, padIndex('B'), true);
    expect(m.input.controlsCapture()).toBeNull();
  });

  it('lets go of a direction the pad held: after the capture it does not repeat [sws-7.2]', async () => {
    const m = await freshUnder(DESKTOP_DOCUMENT);
    windowFocus(true);
    const controls = openControls(m);
    padFrame(m, padIndex('Down'), true);
    clock.now += REPEAT_DELAY_MS;
    controls.paint.mockClear();
    tickRouter(m);
    expect(controls.paint, 'precondition: the held direction repeats').toHaveBeenCalledTimes(1);
    padFrame(m, padIndex('A'), true);
    expect(m.input.controlsCapture(), 'precondition: the capture waits').not.toBeNull();
    m.input.cancelControlsCapture();
    controls.paint.mockClear();
    clock.now += REPEAT_DELAY_MS;
    tickRouter(m);
    expect(controls.paint).not.toHaveBeenCalled();
  });

  it('a direction pressed in that poll owes no release: letting it go leaves a key`s hold of it repeating [sws-7.2]', async () => {
    const m = await freshUnder(DESKTOP_DOCUMENT);
    windowFocus(true);
    const controls = openControls(m);
    setPad(padIndex('A'), true);
    setPad(padIndex('Down'), true);
    m.input.pollPad();
    expect(m.input.controlsCapture(), 'precondition: the capture waits').not.toBeNull();
    m.input.cancelControlsCapture();
    press('ArrowDown');
    padFrame(m, padIndex('Down'), false);
    controls.paint.mockClear();
    clock.now += REPEAT_DELAY_MS;
    tickRouter(m);
    expect(controls.paint).toHaveBeenCalledTimes(1);
  });
});
