// @vitest-environment happy-dom
/**
 * main.remap.test.ts: the booted binding table (ctl-12, CTL12.4, CTL12.5, CTL12.7).
 *
 * The pure pieces (`parseBindings`, `loadBindings`, `captureKey`, `glyph`) are proven in their own
 * suites. This file proves the SHELL: a freshly imported main.ts reads `mr.controls` once at boot
 * and decides every key through what it read: the keyboard source (a remapped A), the accelerators
 * (a cleared one is inert), F8 and F9 (a cleared F9 downloads nothing), and the keycap glyphs (the
 * character a keydown typed on a code is learned). A corrupt or unreadable store boots with the
 * defaults and never stops the page.
 *
 * Every case dispatches real, bubbling KeyboardEvents at the real window listeners and reads only
 * what a player can see: the shown roots, `defaultPrevented`, the main menu's own paint (its title)
 * and the read-only `__game()` hook (`stack`, `navActive`).
 *
 * The A keycap in the interaction chip needs a faced candidate (the stubbed wasm interaction rule
 * answers none), so BOOT-LEARNS-KEYCAP reads the keycap the chip is built from instead: `glyph()`
 * from a fresh `import('./input/glyphs')` in the SAME module graph as the booted main.ts, after a
 * real keydown. `interactKeycap` is `glyph(bindings.buttons.A[0])`, so a learned character shows
 * there; the test picks a key whose typed character differs from the code's derived name, so the
 * learned value cannot be mistaken for the fallback.
 *
 * Harness: main.accel.test.ts's pattern, copied and trimmed (vi.resetModules + a fresh import per
 * boot, recorded window / document listeners detached in teardown, one controllable clock, a
 * controllable rAF, a stubbed wasm pkg and SDK connection, the real client/index.html shell
 * mounted first). The one delta: `boot` seeds `localStorage` (or makes its read throw) BEFORE the
 * import. Every press is a keydown and its keyup 5 ms later.
 *
 * ctl-12b (CTL12B.1, CTL12B.2) adds the Controls screen (a root menu entry since uif-15c) over the same harness: the screen
 * opened by real key presses through the menu, a capture the shell takes from the next keydown,
 * the table saved to `mr.controls` and applied at once (no reload: the keyboard source, the
 * accelerators and the A keycap read the new table on the next key or frame), a re-boot with the
 * storage kept, and typing mode (Enter in a focused field commits as A whatever the table says; an
 * IME's Escape is never an accelerator). Two harness deltas, each keeping every older case's
 * default: `boot` and `teardown` can keep the storage a previous boot wrote (`keepStorage`), and
 * the stubbed wasm interaction rule is driven by `H.interact` (default: no candidate), so
 * CTL12B-2-KEYCAP faces an NPC and reads the chip itself.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  clock,
  connectionRecordingMock,
  frame,
  mountIndexHtmlShell,
  raf,
  stubRaf,
  telemetryMock,
  wasmPkgWalkingMock,
  worldRendererMock,
} from '../test-util/mainBootHarness';
import type { WasmMoveInput } from './convert/convert';
import { parseBindings, parsePadBindings } from './input/bindingStore';
import { type Bindings, DEFAULT_BINDINGS } from './input/bindings';
import { ACCELS, type Accel, VBUTTONS, type VButton } from './input/buttons';
import { glyph } from './input/glyphs';
import { PAD_DEFAULT_BINDINGS, type PadBindings, type PadIndex } from './input/padBindings';
import { padGlyph } from './input/padGlyphs';
import type { MenuAccel } from './input/router';
import type { Connection, ConnectionOptions } from './net/connection';
import {
  type ControlsRow,
  captureKey,
  capturePrompt,
  outcomeText,
  rowLabel,
} from './ui/controlsModel';
import { t as i18nT, tf } from './ui/i18n/resolver';

const H = vi.hoisted(() => ({
  identity: 'ab'.repeat(32),
  connectOpts: null as ConnectionOptions | null,
  /** Every enqueueMove the client issued. */
  sends: [] as unknown[],
  /** Every other reducer call, oldest first. */
  calls: [] as Array<{ name: string; args: unknown }>,
  /** ctl-12b: what the stubbed wasm `interact_candidates_coded` answers (indices into the
   *  marshalled entity list). Reset to "no candidate" by every boot. */
  interact: ((..._args: unknown[]) => []) as (...args: unknown[]) => unknown,
  /** uif-13 (UIF13.3): every `WorldRenderer.resize(...)` the page issued, oldest first (the stubbed
   *  renderer records its arguments). Reset by every boot. */
  resizes: [] as unknown[][],
  /** What the connection stub's `sessionState()` answers and how many times main.ts asked it to
   *  `reconnectNow`. Both reset by every boot. */
  sessionState: 'hidden' as string,
  reconnects: 0,
}));

// ctl-12b: named fixture change: the interact export is driven by `H.interact` (default `[]`, reset
// by every boot), so CTL12B-2-KEYCAP can stand the player in front of an NPC.
vi.mock('../../client-wasm/pkg/client_wasm.js', () =>
  wasmPkgWalkingMock({ interact: (...args: unknown[]) => H.interact(...args) }),
);

// The shared recording stub, with its session state and Retry driven by `H` so a case can raise
// the session terminal and see what pressed Retry.
vi.mock('./net/connection', () => {
  const base = connectionRecordingMock(H);
  return {
    connect: (o: ConnectionOptions): Connection => {
      const stub = base.connect(o);
      return Object.assign(stub, {
        sessionState: () => H.sessionState,
        reconnectNow: () => {
          H.reconnects += 1;
        },
      }) as unknown as Connection;
    },
  };
});

vi.mock('./observability/telemetry', async (importOriginal) =>
  telemetryMock(await importOriginal<typeof import('./observability/telemetry')>()),
);

// uif-13 (named harness change, UIF13.3): the stubbed renderer records its `resize` calls into
// `H.resizes`, so "choosing a text size resizes nothing" is observable. Was: the shared stub's no-op
// `resize()`. Every other method is the shared stub's.
vi.mock('./render/world', () => {
  const { WorldRenderer: Base } = worldRendererMock();
  class WorldRenderer extends Base {
    override resize(...args: unknown[]): void {
      H.resizes.push(args);
    }
  }
  return { WorldRenderer };
});

// --- harness ------------------------------------------------------------------------------
interface Recorded {
  readonly target: EventTarget;
  readonly type: string;
  readonly handler: EventListenerOrEventListenerObject | null;
  readonly options?: boolean | AddEventListenerOptions;
}
let recorded: Recorded[] = [];
const restorers: Array<() => void> = [];

function recordListeners(target: EventTarget): void {
  const own = Object.getOwnPropertyDescriptor(target, 'addEventListener');
  const original = target.addEventListener.bind(target);
  (target as unknown as { addEventListener: typeof original }).addEventListener = (
    type: string,
    handler: EventListenerOrEventListenerObject | null,
    options?: boolean | AddEventListenerOptions,
  ) => {
    recorded.push({ target, type, handler, options });
    original(type, handler, options);
  };
  restorers.push(() => {
    if (own !== undefined) Object.defineProperty(target, 'addEventListener', own);
    else delete (target as unknown as { addEventListener?: unknown }).addEventListener;
  });
}

let opts: ConnectionOptions;
/** The clock of the next `press`: every press moves it on by 100 ms. */
let pressAt = 2000;

const STORAGE_KEY = 'mr.controls';

interface BootOptions {
  /** Written to `localStorage['mr.controls']` before main.ts is imported (absent: nothing is). */
  readonly stored?: string;
  /** Make a read of `mr.controls` throw, as a browser that denies storage does. */
  readonly readThrows?: boolean;
  /** ctl-12b: keep `localStorage` exactly as the previous boot left it (a page reload): nothing is
   *  cleared and `stored` is not written. Absent: the storage is cleared first, as before. */
  readonly keepStorage?: boolean;
}

/** Detach everything a boot installed, so the next boot starts from a clean page. `keepStorage`
 *  (ctl-12b) leaves `localStorage` as the booted page wrote it, for a re-boot that reads it. */
function teardown(o: { readonly keepStorage?: boolean } = {}): void {
  for (const r of recorded) r.target.removeEventListener(r.type, r.handler, r.options);
  recorded = [];
  while (restorers.length > 0) restorers.pop()?.();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  raf.cb = null;
  if (o.keepStorage !== true) localStorage.clear();
  // uif-13 (named harness change): a boot writes `--mr-text-step` on the document root, which outlives
  // the torn-down page; clearing it keeps every boot reading its own value, never the last one's.
  document.documentElement.style.removeProperty('--mr-text-step');
  window.history.replaceState(null, '', '/');
  document.body.replaceChildren();
}

async function boot(o: BootOptions = {}): Promise<void> {
  H.connectOpts = null;
  H.sends = [];
  H.calls = [];
  H.interact = () => [];
  H.resizes = [];
  H.sessionState = 'hidden';
  H.reconnects = 0;
  pressAt = 2000;
  clock.t = 1000;
  if (o.keepStorage !== true) {
    localStorage.clear();
    if (o.stored !== undefined) localStorage.setItem(STORAGE_KEY, o.stored);
  }
  if (o.readThrows === true) {
    const realGet = Storage.prototype.getItem;
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(function (
      this: Storage,
      key: string,
    ): string | null {
      if (key === STORAGE_KEY) throw new Error('SecurityError: storage is denied');
      return realGet.call(this, key);
    });
  }
  vi.spyOn(performance, 'now').mockImplementation(() => clock.t);
  recorded = [];
  mountIndexHtmlShell();
  recordListeners(window);
  recordListeners(document);
  stubRaf();
  vi.resetModules();
  await import('./main');
  opts = await vi.waitFor(
    () => {
      if (H.connectOpts === null) throw new Error('connect() not reached yet');
      return H.connectOpts;
    },
    { timeout: 5_000, interval: 5 },
  );
}

async function bootReady(o: BootOptions = {}): Promise<void> {
  await boot(o);
  opts.onReady(H.identity);
}

const EID = 7n;

/** Deliver one authoritative batch: the own player + character at (2, 6), every send acked. */
function server(t: number): void {
  clock.t = t;
  opts.store.upsertPlayer({
    identity: H.identity,
    entityId: EID,
    name: 'P',
    online: true,
    discriminator: 0,
    leadLevel: 0,
  });
  opts.store.upsertCharacter(
    {
      entityId: EID,
      zoneId: 0,
      tileX: 2,
      tileY: 6,
      facing: 'East',
      action: 'Idle',
      moveStartedAtMs: 0n,
      moveQueue: [] as WasmMoveInput[],
      ackedSeq: BigInt(H.sends.length),
      writtenAtMs: 0n,
      held: false,
    },
    t,
  );
  opts.store.flushBatch();
}

/** Dispatch one cancelable, bubbling key event at clock `t` on window and return it. */
function fire(
  type: 'keydown' | 'keyup',
  code: string,
  t: number,
  init: KeyboardEventInit = {},
  target: EventTarget = window,
): KeyboardEvent {
  clock.t = t;
  const event = new KeyboardEvent(type, { code, bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(event);
  return event;
}

/** A tap on the running press clock: keydown, and its keyup 5 ms later. Returns the keydown. The
 *  event is dispatched at `target` (default: the window), so a focused field can be the target. */
function press(
  code: string,
  init: KeyboardEventInit = {},
  target: EventTarget = window,
): KeyboardEvent {
  const down = fire('keydown', code, pressAt, init, target);
  fire('keyup', code, pressAt + 5, init, target);
  pressAt += 100;
  return down;
}

const errorOverlay = (): HTMLElement => byId('mr-error-overlay');
const errorOverlayShown = (): boolean => isShown(errorOverlay());
/** Raise the error overlay the way a page error does: an uncaught `error` event on the window. */
function raiseErrorOverlay(): void {
  window.dispatchEvent(new ErrorEvent('error', { message: 'boom', error: new Error('boom') }));
}

const isShown = (el: Element): boolean => {
  for (let n: Element | null = el; n instanceof HTMLElement; n = n.parentElement) {
    if (n.style.display === 'none') return false;
  }
  return true;
};
const byId = (id: string): HTMLElement => {
  const el = document.getElementById(id);
  if (el === null) throw new Error(`#${id} is not in the document`);
  return el;
};
const shownById = (id: string): boolean => isShown(byId(id));
const menuShown = (): boolean => shownById('menu-overlay');

interface FrameJson {
  readonly kind: string;
  readonly id?: string;
  readonly [key: string]: unknown;
}
interface GameHook {
  readonly stack: FrameJson[];
  readonly navActive: string | null;
}
const game = (): GameHook => (window as unknown as { __game: () => GameHook }).__game();
/** The stack as base-first names: the base kind, then each upper frame's id. */
const stackNames = (): string[] =>
  game().stack.map((f) => (f.kind === 'screen' || f.kind === 'prompt' ? (f.id as string) : f.kind));
const navActive = (): string | null => game().navActive;
const menuTitle = (): string =>
  document.querySelector('#menu-overlay .mr-frame-title')?.textContent ?? '';

/** Open the main menu by Start (Escape) and walk the cursor onto Help: A on it opens the Help screen
 *  above the menu, the one visible effect of "the menu entry under the cursor was picked".
 *  uif-15b (named intentional change, UIF15B.1): was `openMenuOnSocial`; Social is a root leaf that
 *  opens a frame (a push that would change focus and what K does next), so the pick that stayed in
 *  the menu was a group, Profile.
 *  uif-16b (named intentional change, UIF16B.1): was `openMenuOnProfile`; Profile is a root leaf too
 *  (it opens the one Profile frame), so the group whose pick stayed in the menu was Options.
 *  uif-15c (named intentional change, UIF15C.1): was `openMenuOnOptions`; Options is gone and no
 *  group remains, so a pick can only open a screen. Help is the entry whose screen is battle-safe
 *  and has no focus side effect: the pick shows as helpView on the stack. */
function openMenuOnHelp(): void {
  press('Escape');
  expect(stackNames(), 'precondition: Start opened the menu').toEqual(['world', 'menuView']);
  for (let i = 0; i < 8 && navActive() !== 'help'; i += 1) press('ArrowDown');
  expect(navActive(), 'precondition: the cursor is on Help').toBe('help');
  expect(menuTitle(), 'precondition: the menu is on its one level').toBe(i18nT('menu.title'));
}

/** The default table as plain data, for a stored table that changes a few entries. */
type Raw = { buttons: Record<string, string[]>; accels: Record<string, string[]> };
const storedTable = (change: (raw: Raw) => void): string => {
  const raw: Raw = JSON.parse(
    JSON.stringify({ buttons: DEFAULT_BINDINGS.buttons, accels: DEFAULT_BINDINGS.accels }),
  );
  change(raw);
  return JSON.stringify({ v: 1, ...raw });
};

/** Stub the two object-URL calls and the anchor click the F9 download makes, recording them. */
function recordDownloads(): { readonly urls: unknown[]; readonly clicks: HTMLAnchorElement[] } {
  const urls: unknown[] = [];
  const clicks: HTMLAnchorElement[] = [];
  const url = URL as unknown as { createObjectURL?: unknown; revokeObjectURL?: unknown };
  const prevCreate = url.createObjectURL;
  const prevRevoke = url.revokeObjectURL;
  url.createObjectURL = (blob: unknown): string => {
    urls.push(blob);
    return 'blob:mock';
  };
  url.revokeObjectURL = (): void => undefined;
  const anchor = HTMLAnchorElement.prototype as unknown as { click: () => void };
  const prevClick = anchor.click;
  anchor.click = function (this: HTMLAnchorElement): void {
    clicks.push(this);
  };
  restorers.push(() => {
    if (prevCreate === undefined) delete url.createObjectURL;
    else url.createObjectURL = prevCreate;
    if (prevRevoke === undefined) delete url.revokeObjectURL;
    else url.revokeObjectURL = prevRevoke;
    anchor.click = prevClick;
  });
  return { urls, clicks };
}

describe('main.ts booted binding table over the real shell (runtime, ctl-12)', {
  sequential: true,
}, () => {
  afterEach(() => {
    teardown();
  });

  it('CTL12-4-BOOT-LOADS: with a stored table that moves A to K, K picks the menu entry under the cursor and Enter no longer does', async () => {
    // WRONG IMPL KILLED: a boot that never reads the store (K is dead, Enter still picks), one
    // that reads it but feeds the router the DEFAULT table (Enter still picks), one that merges
    // the stored A with the default (both K and Enter pick), a pick keyed to the wrong key, and an
    // unbound Enter that is still prevented as if the router had consumed it.
    await bootReady({ stored: storedTable((raw) => (raw.buttons.A = ['KeyK'])) });
    server(1000);
    openMenuOnHelp();

    const enter = press('Enter');
    expect(enter.defaultPrevented, 'an unbound Enter is not an A press').toBe(false);
    expect(stackNames(), 'Enter picks nothing: no Help above the menu').toEqual([
      'world',
      'menuView',
    ]);
    expect(navActive()).toBe('help');
    const numpadEnter = press('NumpadEnter');
    expect(numpadEnter.defaultPrevented, 'the old alias is gone with it').toBe(false);
    expect(stackNames()).toEqual(['world', 'menuView']);

    const k = press('KeyK');
    expect(k.defaultPrevented, 'K is consumed as A').toBe(true);
    // uif-15c (named intentional change, UIF15C.1): the entry picked is Help (was Options, seen as
    // the menu title turning to the Options level): K opens helpView above the menu.
    expect(stackNames(), 'K picked Help: helpView is above the menu').toEqual([
      'world',
      'menuView',
      'helpView',
    ]);
    expect(H.calls, 'picking a menu entry sends nothing').toEqual([]);
    expect(H.sends, 'and walks nothing').toHaveLength(0);
  });

  it('CTL12-4-BOOT-CORRUPT-DEFAULTS: a corrupt stored string, and a store whose read throws, both boot with the defaults: Enter acts as A', async () => {
    // WRONG IMPL KILLED: a boot that lets JSON.parse's SyntaxError out of module scope (the page
    // never starts), one that lets a SecurityError from reading storage do the same, one that boots
    // with an empty table (Enter dead), and one that boots with the K binding of another test (the
    // module graph is rebuilt per boot, so a leaked module cell would show here).
    const scenarios: ReadonlyArray<readonly [string, BootOptions]> = [
      ['corrupt JSON', { stored: '{not json' }],
      ['a wrong-version table', { stored: JSON.stringify({ v: 9, buttons: { A: ['KeyK'] } }) }],
      ['a throwing storage read', { readThrows: true }],
    ];
    for (const [label, o] of scenarios) {
      teardown();
      await bootReady(o);
      server(1000);
      openMenuOnHelp();
      const enter = press('Enter');
      expect(enter.defaultPrevented, `${label}: Enter is consumed as A`).toBe(true);
      // uif-15c (named intentional change, UIF15C.1): the entry picked is Help (was Options, seen
      // as the Options menu title): Enter opens helpView above the menu.
      expect(stackNames(), `${label}: Enter picked Help`).toEqual([
        'world',
        'menuView',
        'helpView',
      ]);
      press('Escape'); // Start pops everything to the world
      expect(stackNames(), `${label}: Start closes the menu`).toEqual(['world']);
      const k = press('KeyK');
      expect(k.defaultPrevented, `${label}: K is not bound`).toBe(false);
    }
  });

  it('CTL12-7-BOOT-CLEARED-ACCEL-INERT: a stored table with accelerator I cleared makes KeyI do nothing (no Bag, not prevented) while J still opens the Journal, and a cleared F9 downloads no bug bundle', async () => {
    // WRONG IMPL KILLED: an accelerator decided from the DEFAULT table (a cleared key still fires),
    // a cleared entry re-defaulted at boot (the store's `[]` read as missing), a clear that
    // unbinds I but leaves it prevented (the key swallowed for nothing), a clear that kills every
    // accelerator (J is the control), and an F9 handled by a hard-coded `e.code === 'F9'` ahead of
    // the table (the bug-bundle download fires for a key the player unbound).
    const stored = storedTable((raw) => {
      raw.accels.I = [];
      raw.accels.F9 = [];
    });
    await bootReady({ stored });
    const downloads = recordDownloads();
    server(1000);

    const i = press('KeyI');
    expect(i.defaultPrevented, 'a cleared accelerator is not consumed').toBe(false);
    expect(stackNames(), 'no menu, no Bag').toEqual(['world']);
    expect(menuShown()).toBe(false);

    const f9 = press('F9');
    expect(f9.defaultPrevented, 'a cleared F9 is not consumed').toBe(false);
    expect(downloads.urls, 'a cleared F9 downloads nothing').toHaveLength(0);
    expect(downloads.clicks).toHaveLength(0);

    const j = press('KeyJ');
    expect(j.defaultPrevented, 'control: J is still an accelerator').toBe(true);
    expect(stackNames(), 'control: J opens the Journal under the menu').toEqual([
      'world',
      'menuView',
      'questLogView',
    ]);
    expect(shownById('quest-log-overlay')).toBe(true);
    press('Escape');
    expect(stackNames()).toEqual(['world']);
    server(pressAt);
    frame(pressAt + 10);
  });

  it('F9 with the default table still downloads the bug bundle, so the cleared-F9 case above is not a dead recorder', async () => {
    // WRONG IMPL KILLED: a table-routed F9 that never fires (the control for CLEARED-ACCEL-INERT),
    // and an F9 that is not consumed.
    await bootReady();
    const downloads = recordDownloads();
    server(1000);
    const f9 = press('F9');
    expect(f9.defaultPrevented, 'F9 is consumed').toBe(true);
    expect(downloads.urls, 'F9 builds one bundle').toHaveLength(1);
    expect(downloads.clicks, 'and clicks one download anchor').toHaveLength(1);
  });

  it('a remapped F9 downloads on its new key and not on the old one', async () => {
    // WRONG IMPL KILLED: F9 matched by its literal code ahead of the table (the old key still
    // downloads and the new one is dead).
    await bootReady({ stored: storedTable((raw) => (raw.accels.F9 = ['KeyG'])) });
    const downloads = recordDownloads();
    server(1000);
    const old = press('F9');
    expect(old.defaultPrevented, 'the old F9 key is free again').toBe(false);
    expect(downloads.urls).toHaveLength(0);
    const g = press('KeyG');
    expect(g.defaultPrevented, 'the new key is consumed').toBe(true);
    expect(downloads.urls, 'and downloads').toHaveLength(1);
  });

  it('CTL12-5-BOOT-LEARNS-KEYCAP: a keydown teaches the glyph the character it typed on that code, so the keycap of A bound to KeyK reads that character; a Shift-held character is not learned', async () => {
    // WRONG IMPL KILLED: a keydown that never calls learnKey (the keycap stays the derived K for a
    // layout that types T there), one that learns the Shifted character, one that learns on keyup
    // only after the table is built (a stale module graph), and a keycap read from the code instead
    // of through glyph. The typed character 't' differs from the derived name 'K', so a learned
    // value cannot be the fallback. Chosen route: glyph() from the same module graph (see the
    // header), since the chip needs a faced candidate the harness cannot provide.
    await bootReady({ stored: storedTable((raw) => (raw.buttons.A = ['KeyK'])) });
    server(1000);
    const glyphs = await import('./input/glyphs');
    expect(glyphs.glyph('KeyK'), 'before any key: derived from the code').toBe('K');
    expect(glyphs.glyph('KeyW')).toBe('W');
    expect(glyphs.glyph('Digit1')).toBe('1');

    fire('keydown', 'KeyK', pressAt, { key: 't' });
    fire('keyup', 'KeyK', pressAt + 5, { key: 't' });
    pressAt += 100;
    expect(glyphs.glyph('KeyK'), 'the keycap of A reads what the layout typed').toBe('T');
    expect(glyphs.glyph('KeyW'), 'another code is untouched').toBe('W');

    // A different layout: the key on KeyW types z; learned at the world like any other key.
    fire('keydown', 'KeyW', pressAt, { key: 'z' });
    fire('keyup', 'KeyW', pressAt + 5, { key: 'z' });
    pressAt += 100;
    expect(glyphs.glyph('KeyW')).toBe('Z');

    // Shift held: the shifted character is not the key's own, and is not learned.
    fire('keydown', 'Digit1', pressAt, { key: '!', shiftKey: true });
    fire('keyup', 'Digit1', pressAt + 5, { key: '!', shiftKey: true });
    pressAt += 100;
    expect(glyphs.glyph('Digit1'), 'a Shift-held character is ignored').toBe('1');
  });

  it('a synthetic keydown with no code or key does not throw out of the listener and raises no error', async () => {
    // WRONG IMPL KILLED: a learnKey (or table lookup) that dereferences `e.code` / `e.key` as a
    // string: a plain `new Event('keydown')` (an extension, a test driver) throws out of the
    // page's key listener, which reaches the window `error` event and the error overlay.
    await bootReady();
    server(1000);
    let pageErrors = 0;
    window.addEventListener('error', () => {
      pageErrors += 1;
    });
    expect(errorOverlayShown(), 'precondition: no error is showing').toBe(false);
    expect(() => window.dispatchEvent(new Event('keydown'))).not.toThrow();
    expect(() => window.dispatchEvent(new Event('keydown', { cancelable: true }))).not.toThrow();
    expect(pageErrors, 'the listener raised no page error').toBe(0);
    expect(errorOverlayShown(), 'and the error overlay stays hidden').toBe(false);
    expect(stackNames(), 'and nothing happened').toEqual(['world']);
    // Control: the harness does see a page error.
    raiseErrorOverlay();
    expect(pageErrors, 'control: a raised error is counted').toBe(1);
    expect(errorOverlayShown(), 'control: and shows the overlay').toBe(true);
  });

  it('F8 cleared does not dismiss the error overlay and is not consumed; with the default table F8 dismisses it', async () => {
    // WRONG IMPL KILLED: an F8 matched by its literal code ahead of the live table (a cleared F8
    // still dismisses and is prevented), and a table-routed F8 that never fires (the control).
    // Raising the overlay is practical here (an `error` event on the window shows it), so the real
    // dismissal is observed rather than only `defaultPrevented`.
    const cases: ReadonlyArray<readonly [string, BootOptions, boolean]> = [
      ['default table', {}, true],
      ['F8 cleared', { stored: storedTable((raw) => (raw.accels.F8 = [])) }, false],
    ];
    for (const [label, o, dismisses] of cases) {
      teardown();
      await bootReady(o);
      server(1000);
      raiseErrorOverlay();
      expect(errorOverlayShown(), `${label}: precondition: the overlay is visible`).toBe(true);
      const f8 = press('F8');
      expect(f8.defaultPrevented, `${label}: F8 consumed iff it dismissed`).toBe(dismisses);
      expect(errorOverlayShown(), `${label}: overlay visible after F8`).toBe(!dismisses);
    }
  });

  it('a remapped F8 dismisses the error overlay on its new key only while it is visible, and the old F8 key does nothing', async () => {
    // WRONG IMPL KILLED: F8 matched by literal code (the old key still dismisses, the new one is
    // dead), a remapped F8 that is prevented while the overlay is hidden (the key swallowed for
    // nothing), and one that never dismisses.
    await bootReady({ stored: storedTable((raw) => (raw.accels.F8 = ['KeyZ'])) });
    server(1000);
    const hidden = press('KeyZ');
    expect(hidden.defaultPrevented, 'KeyZ with no overlay is not consumed').toBe(false);
    raiseErrorOverlay();
    expect(errorOverlayShown()).toBe(true);
    const old = press('F8');
    expect(old.defaultPrevented, 'the old F8 key is free').toBe(false);
    expect(errorOverlayShown(), 'the old F8 key dismisses nothing').toBe(true);
    const z = press('KeyZ');
    expect(z.defaultPrevented, 'KeyZ dismisses and is consumed').toBe(true);
    expect(errorOverlayShown()).toBe(false);
  });

  it('a printable key bound to F9 is typed, not taken, in a text field inside the game screen; the default F9 key in that field is unchanged (left to the field)', async () => {
    // WRONG IMPL KILLED: an F9 branch placed ahead of the field-ownership test (a player typing the
    // letter they bound to F9 into the Name field downloads a bug bundle and loses the letter).
    await bootReady({ stored: storedTable((raw) => (raw.accels.F9 = ['KeyX'])) });
    const typed = recordDownloads();
    server(1000);
    press('KeyN');
    // uif-16b (named intentional change): the Name field is in the one Profile frame. Was:
    // renameView.
    expect(stackNames(), 'precondition: the Name screen is open').toEqual([
      'world',
      'menuView',
      'profileView',
    ]);
    const input = byId('rename-input') as HTMLInputElement;
    input.focus();
    expect(document.activeElement, 'precondition: the Name field has focus').toBe(input);
    const x = press('KeyX', { key: 'x' }, input);
    expect(x.defaultPrevented, 'the typed letter is left to the field').toBe(false);
    expect(typed.urls, 'no bug bundle is downloaded for a typed letter').toHaveLength(0);
    expect(typed.clicks).toHaveLength(0);

    // The unchanged baseline: with the default table, F9 in the focused Name field is not
    // prevented and downloads nothing. That is the rename view's own shield (it stops the key in
    // the bubble phase, so it never reaches the window listener), unchanged by ctl-12. The default
    // F9 at the world is covered by the "F9 with the default table still downloads" test.
    teardown();
    await bootReady();
    const live = recordDownloads();
    server(1000);
    press('KeyN');
    const field = byId('rename-input') as HTMLInputElement;
    field.focus();
    expect(document.activeElement, 'precondition: the Name field has focus').toBe(field);
    const f9 = press('F9', { key: 'F9' }, field);
    expect(f9.defaultPrevented, 'F9 in the Name field is left to the field').toBe(false);
    expect(live.urls, 'and downloads nothing').toHaveLength(0);
    expect(live.clicks).toHaveLength(0);
  });

  it('a keydown with focus outside the game screen still teaches the glyph (learning runs before every early return)', async () => {
    // WRONG IMPL KILLED: a learnKey placed after the focus-outside-the-game-screen early return (a
    // player who clicked the page chrome and then pressed keys never teaches the keycaps), or after
    // the session gate or the chord return.
    await bootReady();
    server(1000);
    const glyphs = await import('./input/glyphs');
    expect(glyphs.glyph('KeyQ'), 'precondition: derived from the code').toBe('Q');
    const outside = document.createElement('input');
    document.body.appendChild(outside);
    outside.focus();
    expect(document.activeElement, 'precondition: focus is outside the game screen').toBe(outside);
    expect(byId('game-screen').contains(outside), 'precondition: the field is outside').toBe(false);
    const e = press('KeyQ', { key: 'a' }, outside);
    expect(e.defaultPrevented, 'the page left the key to the browser').toBe(false);
    expect(glyphs.glyph('KeyQ'), 'the key was still learned').toBe('A');
  });

  it('with Start and F8 traded, Escape in the focused Name field stops typing and does not dismiss the error overlay', async () => {
    // WRONG IMPL KILLED: an F8 decision made through the live table AHEAD of the typing-mode rule
    // (CTL6B.5), so that Escape, now the F8 key, dismisses the error overlay (and returns before
    // the field is released) instead of stopping typing: focus would stay in the field. Escape is
    // routed in the capture phase, so it reaches main.ts despite the rename field's shield.
    const stored = storedTable((raw) => {
      raw.buttons.Start = ['F8', 'KeyM'];
      raw.accels.F8 = ['Escape'];
    });
    await bootReady({ stored });
    server(1000);
    press('KeyN');
    // uif-16b (named intentional change): the Name field is in the one Profile frame. Was:
    // renameView, here and in the last assertion.
    expect(stackNames(), 'precondition: the Name screen is open').toEqual([
      'world',
      'menuView',
      'profileView',
    ]);
    const input = byId('rename-input') as HTMLInputElement;
    input.focus();
    expect(document.activeElement, 'precondition: the Name field has focus').toBe(input);
    raiseErrorOverlay();
    expect(errorOverlayShown(), 'precondition: F8 has an overlay to dismiss').toBe(true);

    press('Escape', { key: 'Escape' }, input);
    expect(document.activeElement, 'typing stopped: focus left the field').not.toBe(input);
    expect(stackNames().at(-1), 'the Name screen is still open').toBe('profileView');
    expect(errorOverlayShown(), 'the error overlay was not dismissed by that Escape').toBe(true);
  });
});

// ==========================================================================================
// ctl-12b: Controls, a root menu entry since uif-15c (CTL12B.1, CTL12B.2) over the booted shell
// ==========================================================================================
//
// DOM contract (plan ctl-12b, section 2): `#controls-overlay` is the frame root; `#controls-rows`
// the nav grid, its cells `[data-nav-key]` (`${VButton}_0` / `_1` / `_pad` per button row, then
// `reset`; on Shortcuts `${Accel}_0` / `_1` / `_pad` / `_clear`, then `reset`), the cursor cell `aria-selected` and
// named by `aria-activedescendant`; `#controls-capture` (the prompt) and `#controls-cancel-btn`
// only while capturing; `#controls-feedback` the last outcome line; `#controls-question` and a
// Yes / No listbox in `#controls-rows` while Reset all asks. Every expected string is built from
// the catalog (`i18nT` / `tf`) or the shipped controlsModel helpers, in this test's own module
// graph (both default to English, so the text equals what the booted shell paints).

/** U+2026, built from its code point (never a pasted character). */
const ELLIPSIS = String.fromCharCode(0x2026);

const buttonRow = (id: VButton): ControlsRow => ({ kind: 'button', id });
const ROW_A = buttonRow('A');

/** The Buttons tab's cell keys in display order: each button's Primary, Alt then Pad, then Reset
 *  all. INTENTIONAL CHANGE (pad remap, plan "Intentional changes to existing tests"): each row
 *  holds its Pad cell. */
const BUTTON_CELLS: readonly string[] = [
  ...VBUTTONS.flatMap((b) => [`${b}_0`, `${b}_1`, `${b}_pad`]),
  'reset',
];
/** The Shortcuts tab's cell keys: each accelerator's Primary, Alt, Pad and Clear, then Reset all
 *  (the F8 and F9 Pad cells are the disabled placeholders). INTENTIONAL CHANGE (pad remap): each row
 *  holds its Pad cell. */
const SHORTCUT_CELLS: readonly string[] = [
  ...ACCELS.flatMap((a) => [`${a}_0`, `${a}_1`, `${a}_pad`, `${a}_clear`]),
  'reset',
];
const CONTROLS_STACK: readonly string[] = ['world', 'menuView', 'controlsView'];

/** Shown: present, and neither it nor an ancestor is `display:none` or `hidden`. */
const visibleNow = (id: string): boolean => {
  const el = document.getElementById(id);
  if (el === null) return false;
  for (let n: Element | null = el; n instanceof HTMLElement; n = n.parentElement) {
    if (n.style.display === 'none' || n.hidden) return false;
  }
  return true;
};
/** The Controls cursor: the `data-nav-key` of the one `aria-selected` cell in `#controls-rows`. */
const controlsActive = (): string | null => {
  const cell = document.querySelector('#controls-rows [aria-selected="true"]');
  return cell?.getAttribute('data-nav-key') ?? null;
};
const controlsCell = (key: string): HTMLElement => {
  const el = document.querySelector(`#controls-rows [data-nav-key="${key}"]`);
  if (!(el instanceof HTMLElement)) throw new Error(`#controls-rows has no cell ${key}`);
  return el;
};
const cellText = (key: string): string => controlsCell(key).textContent ?? '';
const cellKeys = (): string[] =>
  Array.from(document.querySelectorAll('#controls-rows [data-nav-key]')).map(
    (el) => el.getAttribute('data-nav-key') ?? '',
  );
/** uif-13 (UIF13.1): shown by `display:none` AND the `hidden` attribute, on the node or an ancestor (the
 *  kit's sheet and tab row use `hidden`). */
const visibleEl = (el: Element): boolean => {
  for (let n: Element | null = el; n instanceof HTMLElement; n = n.parentElement) {
    if (n.style.display === 'none' || n.hidden) return false;
  }
  return true;
};
/** uif-13 (UIF13.1): the context sheets on screen (the Reset all confirm is one). */
const shownSheets = (): HTMLElement[] =>
  Array.from(document.querySelectorAll<HTMLElement>('[data-context-sheet]')).filter(visibleEl);
/** uif-13 (UIF13.1): the shown sheet's answer keys, and its cursor row. INTENTIONAL CHANGE: while
 *  Reset all asks, the answers are the sheet's rows (`controlsActive` / `cellKeys` above read
 *  `#controls-rows`, which stays the grid with the cursor on Reset all). */
const sheetKeys = (): string[] =>
  Array.from(shownSheets()[0]?.querySelectorAll('[data-nav-key]') ?? []).map(
    (el) => el.getAttribute('data-nav-key') ?? '',
  );
const sheetActive = (): string | null =>
  shownSheets()[0]?.querySelector('[aria-selected="true"]')?.getAttribute('data-nav-key') ?? null;
/** uif-13: the root's inline custom property, '' when unset. */
const rootProp = (name: string): string => document.documentElement.style.getPropertyValue(name);
/** uif-13 (UIF13.3, UIF13.4): the raw `localStorage['mr.display']`, or null. */
const displayRaw = (): string | null => localStorage.getItem('mr.display');
/** The Controls frame's own hint strip (`#controls-feedback`). uif-4b (UIF4B.1): it carries ONLY the
 *  refused-key hint now; every other outcome line is a toast. Was: it carried every outcome line. */
const controlsFeedback = (): string => byId('controls-feedback').textContent ?? '';
/** uif-4b (UIF4B.1): the toast's visible text, '' while it is hidden. Nothing ticks the toast clock in
 *  these cases except an explicit `frame()`, so a toast stays up until the next one replaces it. */
const toastNow = (): string => {
  const el = byId('toast');
  return el.hidden ? '' : (el.textContent ?? '');
};
const statusNow = (): string => byId('status').textContent ?? '';
/** The strip is out of sight: `hidden` or `display:none` on itself or an ancestor. */
const stripGone = (): boolean => {
  for (
    let n: Element | null = byId('controls-feedback');
    n instanceof HTMLElement;
    n = n.parentElement
  ) {
    if (n.hidden || n.style.display === 'none') return true;
  }
  return false;
};
/** Whether a capture is waiting: the prompt line is shown. */
const capturing = (): boolean => visibleNow('controls-capture');
const captureText = (): string => byId('controls-capture').textContent ?? '';
/** A slot's keycap as the screen names it: its code's glyph, or the empty-slot word. */
const keycapOf = (code: string | undefined): string =>
  code === undefined ? i18nT('controls.slot.none') : glyph(code);
const primaryText = (row: ControlsRow, key: string): string =>
  tf('controls.slot.primary', { label: rowLabel(row), key });
const altText = (row: ControlsRow, key: string): string =>
  tf('controls.slot.alt', { label: rowLabel(row), key });
/** The raw `mr.controls` string, or null when nothing was saved. */
const savedRaw = (): string | null => localStorage.getItem(STORAGE_KEY);
/** The saved table as a boot reads it: `parseBindings` over the raw JSON. */
const savedTable = (): Bindings => {
  const raw = savedRaw();
  if (raw === null) throw new Error('nothing is saved in mr.controls');
  return parseBindings(JSON.parse(raw));
};
/** The default table with some rows replaced, as plain data for a `toEqual`. */
const tableWith = (
  buttons: Partial<Record<VButton, readonly string[]>>,
  accels: Partial<Record<Accel, readonly string[]>> = {},
): unknown => ({
  buttons: { ...DEFAULT_BINDINGS.buttons, ...buttons },
  accels: { ...DEFAULT_BINDINGS.accels, ...accels },
});
/** The main menu's rows as painted (each entry's title), in order. */
const menuOptionTexts = (): string[] =>
  Array.from(document.querySelectorAll('#menu-rows [role="option"]')).map(
    (o) => o.textContent ?? '',
  );

/** Start, the cursor to Controls, A (`a` is the key A is bound to): the Controls frame opens above
 *  the menu. Works on a reopen too: the menu reopens on the last entry used.
 *  uif-15c (named intentional change, UIF15C.1): Controls is a root entry; no group step. Was:
 *  Start, Down to Options, A, Down to Controls, A. */
function openControls(a = 'Enter'): void {
  press('Escape');
  expect(stackNames(), 'precondition: Start opened the menu').toEqual(['world', 'menuView']);
  for (let i = 0; i < 8 && navActive() !== 'controls'; i += 1) press('ArrowDown');
  expect(navActive(), 'precondition: the cursor is on Controls').toBe('controls');
  press(a);
  expect(stackNames(), 'precondition: Controls opened above the menu').toEqual([...CONTROLS_STACK]);
}

/** Walk the Controls cursor to `key` with the D-pad over the active tab's known grid (Buttons: three
 *  columns; Shortcuts: four), never across an edge (so wrapping never matters). Reset all sits
 *  alone in column 0 of the last row, so the column changes only outside that row. */
function controlsMoveTo(key: string): void {
  const onButtons = byId('controls-tab-buttons').getAttribute('aria-selected') === 'true';
  const cells = onButtons ? BUTTON_CELLS : SHORTCUT_CELLS;
  // INTENTIONAL CHANGE (pad remap): the grids hold the Pad column, 3 and 4 columns wide.
  const cols = onButtons ? 3 : 4;
  const place = (k: string | null): { row: number; col: number } => {
    const i = k === null ? -1 : cells.indexOf(k);
    if (i < 0) throw new Error(`Controls cursor: ${String(k)} is not a cell of this tab`);
    return { row: Math.floor(i / cols), col: i % cols };
  };
  const from = place(controlsActive());
  const to = place(key);
  const across = (): void => {
    for (let c = from.col; c < to.col; c += 1) press('ArrowRight');
    for (let c = from.col; c > to.col; c -= 1) press('ArrowLeft');
  };
  const down = (): void => {
    for (let r = from.row; r < to.row; r += 1) press('ArrowDown');
    for (let r = from.row; r > to.row; r -= 1) press('ArrowUp');
  };
  if (controlsActive() === 'reset') {
    down();
    across();
  } else {
    across();
    down();
  }
  expect(controlsActive(), `precondition: the Controls cursor is on ${key}`).toBe(key);
}

/** Move to the slot `cell` and press A there (`a`): its capture starts. */
function startCapture(cell: string, a = 'Enter'): void {
  controlsMoveTo(cell);
  press(a);
  expect(capturing(), `precondition: A on ${cell} started a capture`).toBe(true);
}

const NPC_ENTITY = 11n;
const NPC_NAME = 'guide';

/** A dialogue NPC on (3, 6), the tile the player (on (2, 6), facing East) faces, in one batch. */
function seedNpc(t: number): void {
  opts.store.upsertNpc({
    entityId: NPC_ENTITY,
    npcId: NPC_NAME,
    zoneId: 0,
    homeX: 3,
    homeY: 6,
    wanderRadius: 0,
    dialogueTreeId: 'no-such-tree',
    interaction: { kind: 'dialogue' },
  });
  opts.store.upsertCharacter(
    {
      entityId: NPC_ENTITY,
      zoneId: 0,
      tileX: 3,
      tileY: 6,
      facing: 'West',
      action: 'Idle',
      moveStartedAtMs: 0n,
      moveQueue: [] as WasmMoveInput[],
      ackedSeq: 0n,
      writtenAtMs: 0n,
      held: false,
    },
    t,
  );
  server(t);
}

/** The stubbed wasm interaction rule names the seeded NPC: it is the faced candidate. */
function faceNpcRule(): void {
  H.interact = (...args: unknown[]) => {
    const entities = args[4];
    if (!Array.isArray(entities)) return [];
    const at = entities.findIndex(
      (e: { kind?: unknown; id?: unknown }) => e.kind === 'npc' && e.id === NPC_ENTITY.toString(),
    );
    return at === -1 ? [] : [at];
  };
}

/** A server conversation with the NPC arrives (or ends), in one batch at clock `t`. */
function startConversation(t: number): void {
  opts.store.upsertConversation({
    ownerIdentity: H.identity,
    npcEntityId: NPC_ENTITY,
    currentNodeId: 'start',
  });
  server(t);
}
function endConversation(t: number): void {
  opts.store.removeConversation(H.identity);
  server(t);
}

const promptText = (): string => byId('interact-prompt').textContent ?? '';

describe('main.ts Options > Controls: capture and live rebinding over the real shell (runtime, ctl-12b)', {
  sequential: true,
}, () => {
  afterEach(() => {
    teardown();
  });

  it('CTL12B-1-BOOT-OPENS: Start, Options (its children How to play then Controls), A on Controls opens the Controls frame above the menu, with tabs Buttons (active) and Shortcuts, twelve button rows each with a Primary and an Alt slot showing the live keys and no Clear, and A on the Confirm (A) row`s Primary slot shows "Press a key for Confirm (A)..."', async () => {
    // LEGACY REPLACED (the Red): no Controls screen exists; Options holds How to play alone, so the
    // cursor cannot reach a Controls entry.
    // WRONG IMPL KILLED: a Controls leaf missing from Options or put before How to play (shipped
    // e2e specs expect How to play first), a leaf that opens nothing or opens the frame in place
    // of the menu (the menu must stay beneath it), a frame painted from the DEFAULT table instead
    // of the live one (a row showing the wrong key), a tab strip with the wrong tabs or the wrong
    // one active, a button row with a Clear cell (protected buttons can never be emptied), a
    // cursor that `aria-activedescendant` does not name, an A on a slot that starts no capture or
    // shows another row's prompt, a prompt shown before any A, and a capture start that saves.
    await bootReady();
    server(1000);

    press('Escape');
    expect(stackNames(), 'precondition: Start opened the menu').toEqual(['world', 'menuView']);
    // uif-15c (named intentional change, UIF15C.1): Options is gone; How to play and Controls are
    // adjacent root entries (after Profile, before Close). Was: Down to Options, A (entered on How
    // to play), Down to Controls, with the sub-list texts menu.options.help/controls.title.
    for (let i = 0; i < 8 && navActive() !== 'help'; i += 1) press('ArrowDown');
    expect(navActive(), 'precondition: the cursor is on the root How to play').toBe('help');
    press('ArrowDown');
    expect(navActive(), 'Down moves onto the root Controls').toBe('controls');
    const rootTexts = menuOptionTexts();
    expect(rootTexts.slice(-3), 'the root lists How to play, Controls, then Close').toEqual([
      i18nT('menu.help.title'),
      i18nT('menu.controls.title'),
      i18nT('menu.close.title'),
    ]);
    const open = press('Enter');
    expect(open.defaultPrevented, 'the A that opened Controls is consumed').toBe(true);
    expect(stackNames(), 'Controls opened ABOVE the menu').toEqual([...CONTROLS_STACK]);
    expect(visibleNow('controls-overlay'), 'the Controls frame is shown').toBe(true);
    expect(menuShown(), 'the menu stays open beneath it').toBe(true);
    expect(navActive(), 'with its cursor still on Controls').toBe('controls');
    expect(byId('controls-title').textContent).toBe(i18nT('controls.title'));

    const tabs = Array.from(document.querySelectorAll('#controls-tabs [role="tab"]'));
    // INTENTIONAL CHANGE (uif-13, UIF13.2): the strip gains the Display tab after Shortcuts. Was: two
    // tabs `['controls-tab-buttons', 'controls-tab-shortcuts']`, their two labels and
    // `['true', 'false']`. Buttons is still the tab the frame opens on.
    expect(
      tabs.map((tab) => tab.id),
      'three tabs, Buttons, Shortcuts then Display',
    ).toEqual(['controls-tab-buttons', 'controls-tab-shortcuts', 'controls-tab-display']);
    expect(tabs.map((tab) => tab.textContent)).toEqual([
      i18nT('controls.tab.buttons'),
      i18nT('controls.tab.shortcuts'),
      'Display',
    ]);
    expect(
      tabs.map((tab) => tab.getAttribute('aria-selected')),
      'Buttons is the active tab',
    ).toEqual(['true', 'false', 'false']);

    const grid = byId('controls-rows');
    expect(grid.getAttribute('role'), 'the slots are a grid').toBe('grid');
    expect(cellKeys(), 'twelve button rows (Primary, Alt, Pad), then Reset all; no Clear').toEqual([
      ...BUTTON_CELLS,
    ]);
    expect(
      grid.querySelectorAll('[role="row"]'),
      'twelve slot rows and the Reset all row',
    ).toHaveLength(13);
    for (const b of VBUTTONS) {
      const row = buttonRow(b);
      const [primary, alt] = DEFAULT_BINDINGS.buttons[b];
      expect(controlsCell(`${b}_0`).dataset.slot, `${b}: the Primary slot`).toBe('primary');
      expect(controlsCell(`${b}_1`).dataset.slot, `${b}: the Alt slot`).toBe('alt');
      expect(cellText(`${b}_0`), `${b}: Primary names the row and its key`).toBe(
        primaryText(row, keycapOf(primary)),
      );
      expect(cellText(`${b}_1`), `${b}: Alt names the row and its key (or none)`).toBe(
        altText(row, keycapOf(alt)),
      );
    }
    const selected = grid.querySelectorAll('[aria-selected="true"]');
    expect(selected, 'exactly one cell holds the cursor').toHaveLength(1);
    expect(grid.getAttribute('aria-activedescendant'), 'the grid names the cursor cell').toBe(
      (selected[0] as HTMLElement | undefined)?.id,
    );
    expect(capturing(), 'no prompt while browsing').toBe(false);
    expect(visibleNow('controls-cancel-btn'), 'no Cancel chip while browsing').toBe(false);

    controlsMoveTo('A_0');
    expect(grid.getAttribute('aria-activedescendant'), 'the moved cursor is named').toBe(
      controlsCell('A_0').id,
    );
    const a = press('Enter');
    expect(a.defaultPrevented, 'A on the slot is consumed').toBe(true);
    expect(capturing(), 'A on a slot starts capture: the prompt shows').toBe(true);
    expect(captureText(), 'the prompt names the row').toBe(capturePrompt(ROW_A));
    expect(captureText(), 'the criterion`s English prompt').toBe(
      `Press a key for Confirm (A)${ELLIPSIS}`,
    );
    expect(visibleNow('controls-cancel-btn'), 'the Cancel chip shows while capturing').toBe(true);
    expect(stackNames(), 'a capture pushes no frame').toEqual([...CONTROLS_STACK]);
    expect(savedRaw(), 'starting a capture saves nothing').toBeNull();
  });

  it('UIF4B.1 CTL12B-2-LIVE-REMAP: from the Confirm (A) Primary capture, K binds: the cell shows K, the toast is the bound line, mr.controls holds the new table, and with NO reload K acts as A (it starts a capture on the slot; in the menu it picks the entry under the cursor) while Enter is not consumed and picks nothing', async () => {
    // LEGACY REPLACED (the Red): no Controls screen; a saved table applied only after a reload
    // (`KeyboardSource` took its table at construction).
    // WRONG IMPL KILLED: a capture that saves but never swaps the live table (Enter still picks, K
    // is dead until a reload), one that swaps the router's table but leaves a stale keyboard source
    // or a stale accelerator / screen-context table, a merge that keeps Enter AND adds K, a save
    // that writes the wrong shape (`parseBindings` would fall back to the defaults), a binding at
    // the wrong slot (the Alt Numpad Enter is lost), a captured key that is not prevented, a
    // capture that never ends, and a captured K that is ALSO routed as A (it would start the next
    // capture at once).
    await bootReady();
    server(1000);
    openControls();
    startCapture('A_0');

    const k = press('KeyK', { key: 'k' });
    expect(k.defaultPrevented, 'the captured key is consumed').toBe(true);
    expect(capturing(), 'binding ends the capture').toBe(false);
    expect(stackNames(), 'the frame stays open').toEqual([...CONTROLS_STACK]);
    expect(cellText('A_0'), 'the Primary slot shows K').toBe(primaryText(ROW_A, 'K'));
    expect(cellText('A_1'), 'the Alt slot keeps Numpad Enter').toBe(
      altText(ROW_A, glyph('NumpadEnter')),
    );
    // INTENTIONAL CHANGE (uif-4b, UIF4B.1): the bound line is a toast, not the strip's text. Was:
    // `controlsFeedback()` read `#controls-feedback`.
    expect(toastNow(), 'the feedback is the bound line, on the toast').toBe(
      i18nT('controls.bound'),
    );
    expect(controlsFeedback(), 'and the strip stays empty').toBe('');
    const raw = savedRaw();
    expect(raw, 'the table was saved at once').not.toBeNull();
    expect((JSON.parse(raw ?? 'null') as { v?: unknown }).v, 'as version 1').toBe(1);
    expect(savedTable().buttons.A[0], 'A`s first key is K in storage').toBe('KeyK');
    expect(savedTable(), 'and nothing else changed').toEqual(
      tableWith({ A: ['KeyK', 'NumpadEnter'] }),
    );

    // No reload: in the Controls frame Enter is dead and K is A.
    const enter = press('Enter');
    expect(enter.defaultPrevented, 'Enter is no longer A: it is not consumed').toBe(false);
    expect(capturing(), 'and starts no capture').toBe(false);
    const kA = press('KeyK');
    expect(kA.defaultPrevented, 'K is A now').toBe(true);
    expect(capturing(), 'K on the slot starts a capture').toBe(true);
    press('KeyK'); // the slot's own key: cancel
    expect(capturing(), 'the slot`s own key cancels').toBe(false);
    expect(toastNow(), 'the cancelled line is a toast (uif-4b; was the strip)').toBe(
      i18nT('controls.cancelled'),
    );

    // No reload: in the main menu K picks the entry under the cursor and Enter does not.
    press('Escape');
    expect(stackNames(), 'Start closed everything').toEqual(['world']);
    // uif-15c (named intentional change, UIF15C.1): the entry picked is Help (was the Options
    // group): a pick shows as helpView above the menu. Was: menu title `menu.options.title`.
    openMenuOnHelp();
    const menuEnter = press('Enter');
    expect(menuEnter.defaultPrevented, 'Enter is not consumed in the menu').toBe(false);
    expect(stackNames(), 'Enter picks nothing: no Help above the menu').toEqual([
      'world',
      'menuView',
    ]);
    const menuK = press('KeyK');
    expect(menuK.defaultPrevented, 'K is consumed as A').toBe(true);
    expect(stackNames(), 'K picked Help').toEqual(['world', 'menuView', 'helpView']);
    expect(H.sends, 'nothing walked').toHaveLength(0);
  });

  it('CTL12B-2-RELOAD: after remapping A to K through the screen, a fresh boot over the storage that page wrote confirms with K and not with Enter', async () => {
    // LEGACY REPLACED (the Red): no Controls screen to remap from.
    // WRONG IMPL KILLED: a screen that writes a shape boot cannot read (a missing `v: 1`, the
    // buttons under another key: the reload falls back to the defaults and Enter picks again), a
    // save to another storage key, a save that only happens on close (never reached here: the page
    // is torn down with the frame open), and a boot that ignores the saved table.
    await bootReady();
    server(1000);
    openControls();
    startCapture('A_0');
    press('KeyK', { key: 'k' });
    expect(savedTable().buttons.A, 'precondition: the screen saved A := K').toEqual([
      'KeyK',
      'NumpadEnter',
    ]);

    teardown({ keepStorage: true }); // the page goes away; its storage stays
    await bootReady({ keepStorage: true });
    expect(savedRaw(), 'precondition: the reload kept the saved table').not.toBeNull();
    server(1000);
    // uif-15c (named intentional change, UIF15C.1): the entry picked is Help (was the Options
    // group), seen as helpView on the stack. Was: the menu title `menu.options.title`.
    openMenuOnHelp();
    const enter = press('Enter');
    expect(enter.defaultPrevented, 'after the reload Enter is not A').toBe(false);
    expect(stackNames(), 'Enter picks nothing').toEqual(['world', 'menuView']);
    const k = press('KeyK');
    expect(k.defaultPrevented, 'K is A').toBe(true);
    expect(stackNames(), 'K picks Help').toEqual(['world', 'menuView', 'helpView']);
  });

  it('CTL12B-2-KEYCAP: after the live remap the A keycap shown is K: the Controls Primary cell reads K, and on the next frame the world chip in front of an NPC reads the interact.chip text with keycap K (it read Enter before), and K is the key that talks', async () => {
    // LEGACY REPLACED (the Red): no Controls screen; the keycap followed the table read at boot.
    // WRONG IMPL KILLED: a chip whose keycap is read from a table captured at boot (it keeps
    // showing Enter after the remap until a reload), a chip memoised past the table change (the
    // text key never changes), a keycap read from the DEFAULT table, a chip that shows K while A
    // is still Enter (the talk below would come from Enter), and a remap that repaints the cell but
    // not the hint.
    await bootReady();
    faceNpcRule();
    server(1000);
    seedNpc(1010);
    frame(1020);
    const talk = i18nT('interact.verb.talk');
    expect(visibleNow('interact-prompt'), 'precondition: the chip shows in front of the NPC').toBe(
      true,
    );
    expect(promptText(), 'precondition: the chip names the default A keycap').toBe(
      tf('interact.chip', { key: glyph('Enter'), verb: talk, name: NPC_NAME }),
    );

    openControls();
    startCapture('A_0');
    press('KeyK', { key: 'k' });
    expect(cellText('A_0'), 'the Controls row`s Primary cell reads K').toBe(
      primaryText(ROW_A, 'K'),
    );
    press('Escape');
    expect(stackNames(), 'Start closed everything').toEqual(['world']);
    frame(pressAt);
    expect(visibleNow('interact-prompt'), 'the chip is back at the world').toBe(true);
    expect(promptText(), 'the next frame`s chip shows the new keycap').toBe(
      tf('interact.chip', { key: 'K', verb: talk, name: NPC_NAME }),
    );

    // The keycap is the key that acts: Enter talks to nobody, K talks to the NPC.
    const enter = press('Enter');
    expect(enter.defaultPrevented, 'Enter is not A at the world').toBe(false);
    expect(
      H.calls.filter((c) => c.name === 'talk'),
      'Enter sent no talk',
    ).toEqual([]);
    press('KeyK');
    expect(
      H.calls.filter((c) => c.name === 'talk'),
      'K talks to the faced NPC',
    ).toEqual([{ name: 'talk', args: { npcEntityId: NPC_ENTITY } }]);
  });

  it('UIF4B.1 CTL12B-2-CAPTURE-ESCAPE: while the A row`s Alt slot captures, Escape is CAPTURED, not Start: prevented, nothing closes, A`s Alt becomes Escape and Start`s Primary the displaced Numpad Enter, live; Start`s remaining key M then closes everything', async () => {
    // LEGACY REPLACED (the Red): no Controls screen; Escape was always Start (routed in the capture
    // phase before every view), so it could never be bound.
    // WRONG IMPL KILLED: a capture intercept placed after the Escape-as-Start / typing branches
    // (Escape closes the frame and the menu mid-capture), a capture-phase Escape listener that
    // bypasses the intercept, a swap that drops the displaced key (Start keeps only M) or puts it
    // on the wrong slot, a swap that is saved but not applied (Numpad Enter does not open the
    // menu), a swap line that names the wrong rows, and an Escape that is captured but not
    // prevented.
    await bootReady();
    server(1000);
    openControls();
    startCapture('A_1');
    expect(captureText(), 'precondition: the A row is capturing').toBe(capturePrompt(ROW_A));

    const esc = press('Escape', { key: 'Escape' });
    expect(esc.defaultPrevented, 'the captured Escape is consumed').toBe(true);
    expect(stackNames(), 'Escape was captured, not Start: nothing closed').toEqual([
      ...CONTROLS_STACK,
    ]);
    expect(visibleNow('controls-overlay'), 'the Controls frame is still shown').toBe(true);
    expect(menuShown(), 'and the menu beneath it').toBe(true);
    expect(capturing(), 'the swap ended the capture').toBe(false);
    expect(
      savedTable(),
      'A`s Alt is Escape, Start`s Primary is the displaced Numpad Enter',
    ).toEqual(tableWith({ A: ['Enter', 'Escape'], Start: ['NumpadEnter', 'KeyM'] }));
    expect(cellText('A_1')).toBe(altText(ROW_A, glyph('Escape')));
    expect(cellText('Start_0')).toBe(primaryText(buttonRow('Start'), glyph('NumpadEnter')));
    // INTENTIONAL CHANGE (uif-4b, UIF4B.1): the swap line is a toast. Was: the strip's text.
    expect(toastNow(), 'the swap line names both rows').toBe(
      outcomeText(
        captureKey(DEFAULT_BINDINGS, { row: ROW_A, slot: 1 }, { code: 'Escape', key: 'Escape' }),
      ),
    );

    const m = press('KeyM');
    expect(m.defaultPrevented, 'M is still Start').toBe(true);
    expect(stackNames(), 'Start`s remaining key closes everything').toEqual(['world']);
    press('NumpadEnter');
    expect(stackNames(), 'live: Start`s new Primary, Numpad Enter, opens the menu').toEqual([
      'world',
      'menuView',
    ]);
    press('KeyM');
    expect(stackNames()).toEqual(['world']);
  });

  it('UIF4B.1 pressing the capturing slot`s own key cancels: the cancelled toast, the table and the storage untouched, and A still on Enter', async () => {
    // WRONG IMPL KILLED: a capture that binds the slot's own key again (a save of an unchanged
    // table), one that ignores it and keeps waiting, a cancel that is also routed as A (it would
    // start the next capture at once), a cancel line that is the bound line, and a cancel that is
    // not prevented.
    await bootReady();
    server(1000);
    openControls();
    startCapture('A_0');
    const again = press('Enter');
    expect(again.defaultPrevented, 'the captured key is consumed').toBe(true);
    expect(capturing(), 'the slot`s own key ends the capture').toBe(false);
    // INTENTIONAL CHANGE (uif-4b, UIF4B.1): the cancelled line is a toast. Was: the strip's text.
    expect(toastNow(), 'with the cancelled line').toBe(i18nT('controls.cancelled'));
    expect(savedRaw(), 'nothing is saved').toBeNull();
    expect(cellText('A_0'), 'the slot still shows Enter').toBe(primaryText(ROW_A, glyph('Enter')));
    expect(stackNames()).toEqual([...CONTROLS_STACK]);
    press('Enter');
    expect(capturing(), 'Enter is still A: it starts the capture again').toBe(true);
  });

  it('UIF4B.1 Tab while capturing is refused with the reserved reason on the strip, is NOT prevented, and the capture keeps waiting: the next K binds', async () => {
    // WRONG IMPL KILLED: a reserved key that ends the capture, one that is bound (Tab would be a
    // game key and keyboard users lose focus movement), one that is prevented (the browser's focus
    // move is swallowed), a refusal without its reason, and a capture that stops listening after
    // a refusal.
    await bootReady();
    server(1000);
    openControls();
    startCapture('A_0');
    const tab = press('Tab', { key: 'Tab' });
    expect(tab.defaultPrevented, 'a reserved key stays the browser`s').toBe(false);
    // INTENTIONAL CHANGE (uif-4b, UIF4B.1): the refused hint stays on the Controls strip (a hint
    // kind painted on the frame's own host: visible, never on the toast or the status line), and the
    // bound line that follows is a toast. Was: both read `#controls-feedback`.
    expect(controlsFeedback(), 'the reserved reason, on the strip').toBe(
      i18nT('controls.refused.reserved'),
    );
    expect(stripGone(), 'the strip is shown').toBe(false);
    expect(toastNow(), 'not on the toast').toBe('');
    expect(statusNow(), 'nor on the status line').toBe('');
    expect(capturing(), 'the capture keeps waiting').toBe(true);
    expect(captureText(), 'for the same row').toBe(capturePrompt(ROW_A));
    expect(savedRaw(), 'nothing is saved').toBeNull();

    const k = press('KeyK', { key: 'k' });
    expect(k.defaultPrevented).toBe(true);
    expect(capturing(), 'the next key binds').toBe(false);
    expect(toastNow(), 'the bound line is a toast').toBe(i18nT('controls.bound'));
    expect(controlsFeedback(), 'the capture ended: the strip is empty').toBe('');
    expect(stripGone(), 'and hidden').toBe(true);
    expect(savedTable().buttons.A[0]).toBe('KeyK');
  });

  it('UIF4B.1 a capture that would empty a protected button is refused with its reason on the strip, changes nothing, keeps capturing (Backspace is not B there), and the row`s own key then cancels', async () => {
    // WRONG IMPL KILLED: a protected refusal that still saves or applies the half-swap (B would be
    // left with no key), one that ends the capture, one whose Backspace is routed as B (the frame
    // pops mid-capture), and a refusal shown with the reserved reason.
    await bootReady();
    server(1000);
    const rowX = buttonRow('X');
    // Fixture: X's Alt slot is empty and Backspace is B's only key, so the swap would empty B.
    expect(
      captureKey(DEFAULT_BINDINGS, { row: rowX, slot: 1 }, { code: 'Backspace', key: '' }),
      'fixture: this press is a protected refusal',
    ).toEqual({ kind: 'refused', reason: 'protected' });
    openControls();
    startCapture('X_1');
    expect(captureText(), 'precondition: the X row is capturing').toBe(capturePrompt(rowX));

    const back = press('Backspace');
    expect(back.defaultPrevented, 'a refused (not reserved) key is still consumed').toBe(true);
    // INTENTIONAL CHANGE (uif-4b, UIF4B.1): the protected refusal is a HINT on the Controls strip,
    // not a toast and not the status line. The strip is the same node as before: the text is
    // unchanged; its class, visibility and exclusivity are new.
    expect(controlsFeedback(), 'the protected reason, on the strip').toBe(
      i18nT('controls.refused.protected'),
    );
    expect(
      byId('controls-feedback').classList.contains('mr-frame-feedback'),
      'the strip class',
    ).toBe(true);
    expect(stripGone(), 'the strip is shown').toBe(false);
    expect(toastNow(), 'not on the toast').toBe('');
    expect(statusNow(), 'nor on the status line').toBe('');
    expect(capturing(), 'the capture keeps waiting').toBe(true);
    expect(stackNames(), 'Backspace was captured, not B: nothing closed').toEqual([
      ...CONTROLS_STACK,
    ]);
    expect(savedRaw(), 'nothing is saved').toBeNull();
    expect(cellText('B_0'), 'B keeps Backspace').toBe(
      primaryText(buttonRow('B'), glyph('Backspace')),
    );

    press('Space'); // X's own key: cancel
    expect(capturing(), 'the row`s own key cancels').toBe(false);
    expect(toastNow(), 'the cancelled line is a toast').toBe(i18nT('controls.cancelled'));
    expect(controlsFeedback(), 'and the refusal hint is gone with the capture').toBe('');
    press('Backspace');
    expect(stackNames(), 'B still pops Controls back to the menu').toEqual(['world', 'menuView']);
  });

  it('UIF4B.1 an OS key-repeat of the Enter that started the capture neither cancels nor binds, and shows neither a hint nor a toast; the capture keeps waiting for a fresh press', async () => {
    // WRONG IMPL KILLED: a capture intercept placed ahead of the OS-repeat branch (the held Enter's
    // first repeat, 30 ms after the press, is "the slot's own key" and cancels the capture before
    // the player can let go), and one that binds a repeat.
    await bootReady();
    server(1000);
    openControls();
    controlsMoveTo('A_0');
    fire('keydown', 'Enter', pressAt); // held: no keyup yet
    expect(capturing(), 'precondition: the press started the capture').toBe(true);
    fire('keydown', 'Enter', pressAt + 30, { repeat: true });
    fire('keydown', 'Enter', pressAt + 60, { repeat: true });
    expect(capturing(), 'the OS repeats did not end the capture').toBe(true);
    expect(controlsFeedback(), 'and wrote no strip hint').toBe('');
    expect(toastNow(), 'nor a toast (uif-4b)').toBe('');
    expect(savedRaw(), 'and saved nothing').toBeNull();
    fire('keyup', 'Enter', pressAt + 90);
    pressAt += 200;

    press('KeyK', { key: 'k' });
    expect(capturing()).toBe(false);
    expect(savedTable().buttons.A[0], 'the fresh press binds').toBe('KeyK');
  });

  it('UIF4B.1 Clear on an accelerator row (Shortcuts, reached by RB) unbinds it at once: the cleared toast, an empty slot, [] in storage, and back at the world its key opens nothing while J still does [rb-141.3]', async () => {
    // WRONG IMPL KILLED: a Clear that is saved but not applied (I still opens the Bag), one that is
    // applied but not saved, one that clears the wrong row or every row (J is the control), a Clear
    // that starts a capture instead, a cleared line naming the wrong row, and an RB that does not
    // switch to Shortcuts.
    await bootReady();
    server(1000);
    openControls();
    const rb = press('KeyE');
    expect(rb.defaultPrevented, 'RB is consumed by the frame').toBe(true);
    expect(byId('controls-tab-shortcuts').getAttribute('aria-selected'), 'RB: Shortcuts').toBe(
      'true',
    );
    expect(cellKeys(), 'every accelerator row has Primary, Alt, Pad and Clear').toEqual([
      ...SHORTCUT_CELLS,
    ]);
    controlsMoveTo('I_clear');
    const clear = press('Enter');
    expect(clear.defaultPrevented, 'A on Clear is consumed').toBe(true);
    expect(capturing(), 'Clear starts no capture').toBe(false);
    const rowI: ControlsRow = { kind: 'accel', id: 'I' };
    // INTENTIONAL CHANGE (uif-4b, UIF4B.1): the cleared line reaches the toast through the view's
    // `onOutcome` handler, and the strip stays empty. Was: the view wrote it to the strip.
    // Named intentional change (rb-141.3): the Bag has a pad row, so the line also says its pad
    // button is gone (`controls.clearedPad`). Was: `controls.cleared`.
    expect(toastNow(), 'the cleared line names the row, on the toast').toBe(
      tf('controls.clearedPad', { label: rowLabel(rowI) }),
    );
    expect(controlsFeedback(), 'and the strip stays empty').toBe('');
    expect(cellText('I_0'), 'the Primary slot is empty now').toBe(
      primaryText(rowI, keycapOf(undefined)),
    );
    expect(
      (JSON.parse(savedRaw() ?? 'null') as { accels?: { I?: unknown } }).accels?.I,
      'storage holds [] for the row',
    ).toEqual([]);
    expect(savedTable(), 'and nothing else changed').toEqual(tableWith({}, { I: [] }));

    press('Escape');
    expect(stackNames(), 'Start closed everything').toEqual(['world']);
    const i = press('KeyI');
    expect(i.defaultPrevented, 'the cleared key is not consumed').toBe(false);
    expect(stackNames(), 'and opens no Bag').toEqual(['world']);
    const j = press('KeyJ');
    expect(j.defaultPrevented, 'control: J is still an accelerator').toBe(true);
    expect(stackNames(), 'control: J opens the Journal').toEqual([
      'world',
      'menuView',
      'questLogView',
    ]);
  });

  it('UIF4B.1 Reset all asks Yes / No with the cursor on No: No changes nothing; Yes restores the defaults live and in storage and toasts the done line', async () => {
    // WRONG IMPL KILLED: a confirm that defaults to Yes (one stray A wipes a custom table), a No
    // that resets anyway, a Yes that saves the defaults but leaves the live table (K still A,
    // Enter dead), one that applies but does not save, a reset that leaves the question up, and a
    // Reset all that resets with no question at all.
    await bootReady();
    server(1000);
    openControls();
    startCapture('A_0');
    press('KeyK', { key: 'k' });
    expect(savedTable().buttons.A[0], 'precondition: A := K').toBe('KeyK');

    // INTENTIONAL CHANGE (uif-13, UIF13.1): the question is the confirm sheet's heading
    // (`#controls-sheet-title`, was `#controls-question`, retired) and Yes / No are the sheet's rows
    // (`sheetKeys` / `sheetActive`, was `cellKeys()` / `controlsActive()` over `#controls-rows`, which
    // now stays the GRID with its cursor on Reset all while the sheet asks). Every old intent is kept.
    controlsMoveTo('reset');
    expect(cellText('reset')).toBe(i18nT('controls.resetAll'));
    press('KeyK'); // A
    expect(visibleNow('controls-sheet-title'), 'Reset all asks').toBe(true);
    expect(byId('controls-sheet-title').textContent).toBe(i18nT('controls.reset.question'));
    expect(shownSheets(), 'in one sheet').toHaveLength(1);
    expect(sheetKeys(), 'the answers are Yes and No').toEqual(['yes', 'no']);
    expect(sheetActive(), 'the cursor starts on No').toBe('no');
    expect(controlsActive(), 'the grid cursor stays on Reset all').toBe('reset');
    expect(savedTable().buttons.A[0], 'asking changes nothing').toBe('KeyK');

    press('KeyK'); // A on No
    expect(visibleNow('controls-sheet-title'), 'No closes the question').toBe(false);
    expect(shownSheets(), 'and the sheet').toHaveLength(0);
    expect(savedTable(), 'No changes nothing').toEqual(tableWith({ A: ['KeyK', 'NumpadEnter'] }));
    expect(cellText('A_0'), 'the slots are back, A still on K').toBe(primaryText(ROW_A, 'K'));
    expect(controlsActive(), 'the cursor is back on Reset all').toBe('reset');

    press('KeyK'); // ask again
    expect(sheetActive(), 'again on No').toBe('no');
    press('ArrowUp');
    expect(sheetActive(), 'Up moves to Yes').toBe('yes');
    press('KeyK'); // A on Yes
    expect(visibleNow('controls-sheet-title'), 'Yes closes the question').toBe(false);
    // INTENTIONAL CHANGE (uif-4b, UIF4B.1): the reset line is a toast (the strip stays empty). Was:
    // the strip's text.
    expect(toastNow(), 'the reset line, on the toast').toBe(i18nT('controls.reset.done'));
    expect(controlsFeedback(), 'and the strip stays empty').toBe('');
    expect(savedTable(), 'storage holds the defaults').toEqual(tableWith({}));
    expect(cellText('A_0'), 'A shows Enter again').toBe(primaryText(ROW_A, glyph('Enter')));

    const k = press('KeyK');
    expect(k.defaultPrevented, 'live: K is no longer A').toBe(false);
    expect(visibleNow('controls-sheet-title'), 'K asks nothing').toBe(false);
    const enter = press('Enter');
    expect(enter.defaultPrevented, 'live: Enter is A again').toBe(true);
    expect(visibleNow('controls-sheet-title'), 'Enter on Reset all asks again').toBe(true);
  });

  it('a Controls frame closed mid-capture by a server conversation leaves no capture behind: no key is bound meanwhile, and reopened it is browsing and keys route normally', async () => {
    // WRONG IMPL KILLED: a capture flag kept by the view or the adapter across a close (the next
    // key, at the dialogue or in the reopened frame, is silently bound and saved), a capture
    // intercept that does not check the Controls frame is on top, a reopened frame that shows the
    // stale prompt or feedback, and a close that leaves the frame on the stack.
    await bootReady();
    server(1000);
    seedNpc(1010);
    openControls();
    startCapture('A_0');

    startConversation(pressAt);
    expect(stackNames(), 'the conversation closed Controls and the menu').toEqual([
      'world',
      'dialogueView',
    ]);
    expect(visibleNow('controls-overlay'), 'the Controls frame is hidden').toBe(false);
    const kAtDialogue = press('KeyK', { key: 'k' });
    expect(kAtDialogue.defaultPrevented, 'K at the dialogue is not taken').toBe(false);
    expect(savedRaw(), 'and binds nothing').toBeNull();
    endConversation(pressAt);
    expect(stackNames(), 'precondition: the conversation is over').toEqual(['world']);

    openControls();
    expect(capturing(), 'reopened, Controls is browsing').toBe(false);
    expect(visibleNow('controls-cancel-btn'), 'with no Cancel chip').toBe(false);
    expect(controlsFeedback(), 'and no stale line').toBe('');
    const before = controlsActive();
    const downKey = press('ArrowDown');
    expect(downKey.defaultPrevented, 'the D-pad is routed').toBe(true);
    expect(controlsActive(), 'and moves the cursor').not.toBe(before);
    expect(capturing()).toBe(false);
    const k = press('KeyK', { key: 'k' });
    expect(k.defaultPrevented, 'an unbound K is not taken').toBe(false);
    expect(savedRaw(), 'nothing was bound').toBeNull();
    press('Enter');
    expect(capturing(), 'A on a slot starts a fresh capture').toBe(true);
  });

  it('UIF4B.1 a save that throws still applies the table live, and the toast carries the save failure', async () => {
    // WRONG IMPL KILLED: a remap applied only when the save succeeds (a full or denied storage
    // makes remapping impossible), a save exception that escapes the key listener (the capture
    // never ends), and a failure that is silent (the player believes it was saved).
    await bootReady();
    server(1000);
    // The failure is injected by making `window.localStorage` itself answer a wrapper (the shell
    // reads it afresh per save), not by patching Storage.prototype: once a key was set directly
    // earlier in the worker, happy-dom's storage no longer routes setItem through the prototype.
    const real = window.localStorage;
    let refused = 0;
    const wrapper: Storage = {
      get length(): number {
        return real.length;
      },
      key: (i: number): string | null => real.key(i),
      getItem: (key: string): string | null => real.getItem(key),
      setItem: (key: string, value: string): void => {
        if (key === STORAGE_KEY) {
          refused += 1;
          throw new Error('QuotaExceededError: storage is full');
        }
        real.setItem(key, value);
      },
      removeItem: (key: string): void => real.removeItem(key),
      clear: (): void => real.clear(),
    };
    const ownStorage = Object.getOwnPropertyDescriptor(window, 'localStorage');
    Object.defineProperty(window, 'localStorage', { configurable: true, get: () => wrapper });
    restorers.push(() => {
      if (ownStorage !== undefined) Object.defineProperty(window, 'localStorage', ownStorage);
      else delete (window as unknown as { localStorage?: unknown }).localStorage;
    });
    expect(window.localStorage, 'precondition: the page reads the wrapper').toBe(wrapper);
    openControls();
    startCapture('A_0');
    const k = press('KeyK', { key: 'k' });
    expect(refused, 'the injected save failure really fired').toBeGreaterThanOrEqual(1);
    expect(k.defaultPrevented).toBe(true);
    expect(capturing(), 'the capture ended').toBe(false);
    // INTENTIONAL CHANGE (uif-4b, UIF4B.1): the save-failed outcome is a toast (kind
    // controls-save-failed: the bound line plus the save-failed suffix), not a strip line. Was: both
    // `toContain` reads were on `#controls-feedback`.
    expect(toastNow(), 'the outcome line').toContain(i18nT('controls.bound'));
    expect(toastNow(), 'carries the save failure').toContain(i18nT('controls.saveFailed'));
    expect(toastNow(), 'exactly the bound line, a space, the suffix').toBe(
      `${i18nT('controls.bound')} ${i18nT('controls.saveFailed')}`,
    );
    expect(controlsFeedback(), 'and the strip stays empty').toBe('');
    expect(savedRaw(), 'nothing reached storage').toBeNull();
    expect(real.getItem(STORAGE_KEY), 'nothing reached the real storage').toBeNull();
    expect(cellText('A_0'), 'the slot shows K').toBe(primaryText(ROW_A, 'K'));

    press('Escape');
    // uif-15c (named intentional change, UIF15C.1): the entry picked is Help (was the Options
    // group), seen as helpView on the stack. Was: the menu title `menu.options.title`.
    openMenuOnHelp();
    const enter = press('Enter');
    expect(enter.defaultPrevented, 'applied live: Enter is not A').toBe(false);
    expect(stackNames()).toEqual(['world', 'menuView']);
    press('KeyK');
    expect(stackNames(), 'applied live: K picks Help').toEqual(['world', 'menuView', 'helpView']);
  });

  it('typing mode is literal: with A bound to K, Enter in a focused text field inside the menu is prevented and commits as A (it picks Options), while K in that field is typed: neither prevented nor routed', async () => {
    // WRONG IMPL KILLED: a typing mode that routes Enter through the table (with A := K a nickname
    // or name could never be committed by Enter), one that lets the field's own letter K reach the
    // router as A (typing "k" picks a menu entry), and a commit that is not prevented.
    // uif-15c (named intentional change, UIF15C.1): the entry picked is Help (was the Options
    // group), seen as helpView on the stack. Was: the menu title `menu.options.title` and the
    // cursor `options`. The title's "(it picks Options)" is the old wording (kept: tags/filters).
    await bootReady({ stored: storedTable((raw) => (raw.buttons.A = ['KeyK'])) });
    server(1000);
    openMenuOnHelp();
    const field = document.createElement('input');
    field.type = 'text';
    byId('menu-overlay').appendChild(field);
    field.focus();
    expect(document.activeElement, 'precondition: the field has focus').toBe(field);

    const k = press('KeyK', { key: 'k' }, field);
    expect(k.defaultPrevented, 'K is typed: the field owns it').toBe(false);
    expect(stackNames(), 'and picks nothing').toEqual(['world', 'menuView']);
    expect(navActive(), 'nor moves the cursor').toBe('help');

    const enter = press('Enter', { key: 'Enter' }, field);
    expect(enter.defaultPrevented, 'Enter in a field commits').toBe(true);
    expect(stackNames(), 'commit = A: it picked Help').toEqual(['world', 'menuView', 'helpView']);
  });

  it('the IME guard runs before F8 / F9: with Start on M and F9 on Escape, an Escape that cancels a composition in the focused Name field downloads nothing and is not prevented; the same Escape outside a field still downloads', async () => {
    // WRONG IMPL KILLED: an F8 / F9 accelerator branch placed ahead of the IME guard (cancelling a
    // composition downloads a bug bundle and drops the draft), an IME Escape that is prevented, and
    // one that stops typing or closes the frame.
    const stored = storedTable((raw) => {
      raw.buttons.Start = ['KeyM'];
      raw.accels.F9 = ['Escape'];
    });
    await bootReady({ stored });
    const downloads = recordDownloads();
    server(1000);
    press('KeyN');
    // uif-16b (named intentional change): the Name field is in the one Profile frame. Was:
    // renameView (here and wherever this case reads the stack below).
    expect(stackNames(), 'precondition: the Name screen is open').toEqual([
      'world',
      'menuView',
      'profileView',
    ]);
    const input = byId('rename-input') as HTMLInputElement;
    input.focus();
    expect(document.activeElement, 'precondition: the Name field has focus').toBe(input);

    const ime = press('Escape', { key: 'Escape', isComposing: true, keyCode: 229 }, input);
    expect(ime.defaultPrevented, 'the IME`s Escape is left to the IME').toBe(false);
    expect(downloads.urls, 'no bug bundle is built').toHaveLength(0);
    expect(downloads.clicks, 'and none downloaded').toHaveLength(0);
    expect(stackNames(), 'nothing closed').toEqual(['world', 'menuView', 'profileView']);
    expect(document.activeElement, 'typing goes on').toBe(input);

    // Control: Escape IS the F9 key here once it is neither an IME's nor a field's.
    press('Escape', { key: 'Escape' }, input); // stops typing: focus leaves the field
    expect(document.activeElement, 'precondition: typing stopped').not.toBe(input);
    const f9 = press('Escape', { key: 'Escape' });
    expect(f9.defaultPrevented, 'control: the F9 key is consumed').toBe(true);
    expect(downloads.urls, 'control: and downloads one bundle').toHaveLength(1);
  });

  it('a direction key held down across a remap is not left held: after its release and a fresh tap at the world the character takes exactly one step, and the frame loop issues no more', async () => {
    // WRONG IMPL KILLED: an applyBindings that swaps in the new KeyboardSource without releasing
    // what was held (`releaseAllInput()` deleted, or only the keyboard source released). KeyD is
    // held from the world through the remap, so it is recorded down in the OLD source, which the
    // swap discards: the new source never reports its keyup, and the ROUTER's holder count for
    // Right stays at 1 for good. Opening the menu clears `held` but not that count, which is why
    // the key is held ACROSS the swap. The next tap then counts 2 on its press and 1 on its
    // release: the release is swallowed, no dirUp reaches `held`, and East stays held, re-issued
    // by the frame loop on every acked frame once the hold-commit delay has passed (one step per
    // frame below, versus the single step of the tap).
    await bootReady();
    server(1000);
    fire('keydown', 'KeyD', pressAt); // held: its keyup comes only after the remap
    pressAt += 100;
    expect(H.sends, 'precondition: the held key took its first step').toHaveLength(1);

    openControls();
    startCapture('A_0');
    press('KeyK', { key: 'k' });
    expect(savedTable(), 'precondition: the remap applied (A := K)').toEqual(
      tableWith({ A: ['KeyK', 'NumpadEnter'] }),
    );
    fire('keyup', 'KeyD', pressAt); // the held key is let go after the swap
    pressAt += 100;
    press('Escape');
    expect(stackNames(), 'Start closed everything').toEqual(['world']);

    let t = pressAt;
    for (let i = 0; i < 4; i += 1) {
      server(t);
      frame(t + 10);
      t += 250;
    }
    expect(H.sends, 'the released key walks no further').toHaveLength(1);

    pressAt = t;
    press('KeyD');
    expect(H.sends, 'a fresh tap takes one step').toHaveLength(2);
    t = pressAt;
    for (let i = 0; i < 8; i += 1) {
      server(t);
      frame(t + 10);
      t += 250;
    }
    expect(H.sends, 'and only one: no direction is left held').toHaveLength(2);
  });

  it('UIF4B.1 a capture takes F9 and F8 like any key: on an accelerator slot each swaps (the swap toast, the key consumed), F9 downloads no bug bundle and F8 leaves the error overlay up', async () => {
    // WRONG IMPL KILLED: a capture intercept placed below the F8 / F9 branch (F9 downloads a bug
    // bundle and the slot keeps waiting; F8 dismisses the error overlay and the slot keeps
    // waiting), and one that runs the F8 / F9 handler AND then captures (a download, or a
    // dismissed overlay, on top of the swap).
    await bootReady();
    const downloads = recordDownloads();
    server(1000);
    openControls();
    press('KeyE'); // RB: Shortcuts
    expect(byId('controls-tab-shortcuts').getAttribute('aria-selected'), 'RB: Shortcuts').toBe(
      'true',
    );

    const rowI: ControlsRow = { kind: 'accel', id: 'I' };
    const f9Swap = captureKey(DEFAULT_BINDINGS, { row: rowI, slot: 0 }, { code: 'F9', key: 'F9' });
    expect(f9Swap.kind, 'fixture: F9 on the Bag slot swaps with the bug-report row').toBe(
      'swapped',
    );
    startCapture('I_0');
    const f9 = press('F9', { key: 'F9' });
    expect(f9.defaultPrevented, 'the captured F9 is consumed').toBe(true);
    expect(downloads.urls, 'a captured F9 builds no bug bundle').toHaveLength(0);
    expect(downloads.clicks, 'and downloads nothing').toHaveLength(0);
    expect(capturing(), 'the swap ended the capture').toBe(false);
    // INTENTIONAL CHANGE (uif-4b, UIF4B.1): the swap lines are toasts. Was: the strip's text.
    expect(toastNow(), 'the swap line').toBe(outcomeText(f9Swap));
    expect(savedTable(), 'Bag on F9, the bug report on I').toEqual(
      tableWith({}, { I: ['F9'], F9: ['KeyI'] }),
    );
    expect(stackNames(), 'the frame stays open').toEqual([...CONTROLS_STACK]);

    const rowJ: ControlsRow = { kind: 'accel', id: 'J' };
    const f8Swap = captureKey(savedTable(), { row: rowJ, slot: 0 }, { code: 'F8', key: 'F8' });
    expect(f8Swap.kind, 'fixture: F8 on the Journal slot swaps with the dismiss-error row').toBe(
      'swapped',
    );
    startCapture('J_0');
    raiseErrorOverlay();
    expect(errorOverlayShown(), 'precondition: F8 has an overlay it could dismiss').toBe(true);
    const f8 = press('F8', { key: 'F8' });
    expect(f8.defaultPrevented, 'the captured F8 is consumed').toBe(true);
    expect(errorOverlayShown(), 'a captured F8 dismisses nothing').toBe(true);
    expect(capturing(), 'the swap ended the capture').toBe(false);
    expect(toastNow(), 'the swap line').toBe(outcomeText(f8Swap));
    expect(savedTable(), 'Journal on F8, dismiss-error on J').toEqual(
      tableWith({}, { I: ['F9'], F9: ['KeyI'], J: ['F8'], F8: ['KeyJ'] }),
    );
  });

  it('UIF4B.1 the Cancel chip in the booted shell: with no capture waiting its click changes nothing; during a capture it ends the capture with the cancelled toast, the table and storage untouched, and the frame stays open and browsing (B then pops it)', async () => {
    // WRONG IMPL KILLED: a chip whose onCancelCapture is wired to nothing (the pointer cancel is
    // dead: the slot keeps waiting), a cancel that pops the frame (or closes everything) instead
    // of ending the capture, a cancel that ends the capture silently or with another line, one
    // that saves, one that leaves the screen capturing behind a hidden prompt (the B below would
    // be captured, not pop), and a cancel with no capture guard (a click on the hidden chip
    // writes the line and sends B, popping the frame).
    await bootReady();
    server(1000);
    openControls();
    const chip = byId('controls-cancel-btn');

    chip.click();
    expect(stackNames(), 'no capture: the click closes nothing').toEqual([...CONTROLS_STACK]);
    expect(controlsFeedback(), 'and writes no strip hint').toBe('');
    expect(toastNow(), 'and no toast (uif-4b)').toBe('');
    expect(capturing(), 'and starts nothing').toBe(false);
    expect(savedRaw(), 'and saves nothing').toBeNull();

    startCapture('A_0');
    expect(visibleNow('controls-cancel-btn'), 'precondition: the chip shows while capturing').toBe(
      true,
    );
    chip.click();
    expect(capturing(), 'the click ended the capture').toBe(false);
    // INTENTIONAL CHANGE (uif-4b, UIF4B.1): the Cancel chip's line is a toast. Was: the strip.
    expect(toastNow(), 'with the cancelled toast').toBe(i18nT('controls.cancelled'));
    expect(controlsFeedback(), 'and an empty strip').toBe('');
    expect(visibleNow('controls-cancel-btn'), 'the chip goes with the capture').toBe(false);
    expect(savedRaw(), 'nothing is saved').toBeNull();
    expect(cellText('A_0'), 'A still shows Enter').toBe(primaryText(ROW_A, glyph('Enter')));
    expect(stackNames(), 'the frame stays open').toEqual([...CONTROLS_STACK]);
    expect(visibleNow('controls-overlay'), 'and shown').toBe(true);

    const back = press('Backspace');
    expect(back.defaultPrevented, 'B is routed, not captured').toBe(true);
    expect(stackNames(), 'browsing: B pops Controls back to the menu').toEqual([
      'world',
      'menuView',
    ]);
  });

  it('UIF4B.1 only the Cancel chip`s own activation keys are exempt from a capture: Enter and Space at the focused chip are not taken (not prevented, the slot keeps waiting, nothing saved), while the same Enter at the hint bar`s Start chip, a native button outside the dialog, is captured and swaps onto the Y slot', async () => {
    // WRONG IMPL KILLED: an exemption for EVERY focused native button (Enter on a hint chip, or on
    // any other button the player tabbed to, is silently swallowed: neither bound nor prevented;
    // the red-team's confirmed break), and no exemption at all (the chip's own Enter and Space are
    // captured: Space swaps onto the slot, and a keyboard player cannot press Cancel).
    await bootReady();
    server(1000);
    openControls();
    const rowY = buttonRow('Y');
    startCapture('Y_0');
    const chip = byId('controls-cancel-btn');
    expect(byId('game-screen').contains(chip), 'precondition: the chip is in the game screen').toBe(
      true,
    );
    chip.focus();
    expect(document.activeElement, 'precondition: the chip has focus').toBe(chip);

    const enter = press('Enter', { key: 'Enter' }, chip);
    expect(enter.defaultPrevented, 'the chip`s Enter is left to the chip').toBe(false);
    const space = press('Space', { key: ' ' }, chip);
    expect(space.defaultPrevented, 'and so is its Space').toBe(false);
    expect(capturing(), 'neither was captured: the slot keeps waiting').toBe(true);
    expect(captureText(), 'for the same row').toBe(capturePrompt(rowY));
    expect(controlsFeedback(), 'with no strip hint').toBe('');
    expect(toastNow(), 'and no toast (uif-4b)').toBe('');
    expect(savedRaw(), 'nothing is saved').toBeNull();

    const startChip = byId('chip-start');
    expect(startChip.tagName, 'precondition: the Start chip is a native button').toBe('BUTTON');
    expect(byId('game-screen').contains(startChip), 'precondition: in the game screen').toBe(true);
    expect(byId('controls-overlay').contains(startChip), 'precondition: outside the dialog').toBe(
      false,
    );
    const swap = captureKey(
      DEFAULT_BINDINGS,
      { row: rowY, slot: 0 },
      { code: 'Enter', key: 'Enter' },
    );
    expect(swap.kind, 'fixture: Enter on the Y slot swaps with A').toBe('swapped');
    const atStartChip = press('Enter', { key: 'Enter' }, startChip);
    expect(atStartChip.defaultPrevented, 'Enter at the Start chip is captured').toBe(true);
    expect(capturing(), 'and ends the capture').toBe(false);
    // INTENTIONAL CHANGE (uif-4b, UIF4B.1): the swap line is a toast. Was: the strip's text.
    expect(toastNow(), 'with the swap toast').toBe(outcomeText(swap));
    expect(savedTable(), 'Y on Enter, A on F').toEqual(
      tableWith({ Y: ['Enter'], A: ['KeyF', 'NumpadEnter'] }),
    );
    expect(stackNames(), 'nothing opened or closed').toEqual([...CONTROLS_STACK]);
  });

  it('an accelerator remapped onto a typeable key never fires from a control that owns the key: a G bound to F9 types into a focused field, a Space bound to F9 presses a focused button, a composing Enter bound to F9 stays the IME`s; each key at the window still downloads once', async () => {
    // WRONG IMPL KILLED: F8 / F9 decided before the ownership check (the letter the player bound
    // to F9 downloads a bug bundle instead of typing, a focused button's Space downloads instead
    // of pressing it, and an IME's Enter is taken mid-composition), including the variant that
    // only skips typing keys (a composing Enter is not a typing key). The controls are planted
    // directly in #game-screen, outside any view, so no view's own stopPropagation shields them:
    // only the shell's ownership rule decides.
    const plantFocused = (node: HTMLElement): void => {
      byId('game-screen').appendChild(node);
      node.focus();
      expect(document.activeElement, `precondition: the planted ${node.tagName} has focus`).toBe(
        node,
      );
    };

    // A letter bound to F9, in a focused text field.
    await bootReady({ stored: storedTable((raw) => (raw.accels.F9 = ['KeyG'])) });
    let downloads = recordDownloads();
    server(1000);
    const field = document.createElement('input');
    field.type = 'text';
    plantFocused(field);
    const typed = press('KeyG', { key: 'g' }, field);
    expect(typed.defaultPrevented, 'the letter is left to the field').toBe(false);
    expect(downloads.urls, 'the typed letter builds no bug bundle').toHaveLength(0);
    expect(downloads.clicks).toHaveLength(0);
    field.blur();
    const g = press('KeyG', { key: 'g' });
    expect(g.defaultPrevented, 'control: at the window G is the F9 key').toBe(true);
    expect(downloads.urls, 'control: and downloads once').toHaveLength(1);

    // Space bound to F9 (X keeps no key), at a focused button.
    teardown();
    await bootReady({
      stored: storedTable((raw) => {
        raw.buttons.X = [];
        raw.accels.F9 = ['Space'];
      }),
    });
    downloads = recordDownloads();
    server(1000);
    const button = document.createElement('button');
    button.type = 'button';
    plantFocused(button);
    const activated = press('Space', { key: ' ' }, button);
    expect(activated.defaultPrevented, 'the button`s Space is left to the button').toBe(false);
    expect(downloads.urls, 'pressing the button builds no bug bundle').toHaveLength(0);
    expect(downloads.clicks).toHaveLength(0);
    button.blur();
    const space = press('Space', { key: ' ' });
    expect(space.defaultPrevented, 'control: at the window Space is the F9 key').toBe(true);
    expect(downloads.urls, 'control: and downloads once').toHaveLength(1);

    // Enter bound to F9 (A on K and Numpad Enter), composing in a focused text field.
    teardown();
    await bootReady({
      stored: storedTable((raw) => {
        raw.buttons.A = ['KeyK', 'NumpadEnter'];
        raw.accels.F9 = ['Enter'];
      }),
    });
    downloads = recordDownloads();
    server(1000);
    const imeField = document.createElement('input');
    imeField.type = 'text';
    plantFocused(imeField);
    const composing = press('Enter', { key: 'Enter', isComposing: true }, imeField);
    expect(composing.defaultPrevented, 'the composing Enter is left to the IME').toBe(false);
    expect(downloads.urls, 'and builds no bug bundle').toHaveLength(0);
    expect(downloads.clicks).toHaveLength(0);
    imeField.blur();
    const enter = press('Enter', { key: 'Enter' });
    expect(enter.defaultPrevented, 'control: at the window Enter is the F9 key').toBe(true);
    expect(downloads.urls, 'control: and downloads once').toHaveLength(1);
  });
});

// ==========================================================================================
// uif-4b: the Controls outcomes through the one seam (UIF4B.1, UIF4B.4)
// ==========================================================================================
//
// A refused key is a HINT kind (`controls-refused`): it paints on the Controls frame's own strip,
// `#controls-feedback` (visible, class mr-frame-feedback), and on no other channel: never the toast,
// never `#status`. Every other Controls outcome (bound, swapped, cancelled, cleared, reset, save
// failed) is a toast. The tests above read each outcome; these two pin the exclusivity of the hint
// over a refusal sequence, and the announcement of the hint through the live region.

/** Every value written to #a11y-live's textContent from now on, oldest first (main.dispatch.test.ts's
 *  uif-4 watcher, copied: the mechanism is the same). */
function watchLive(): string[] {
  const node = byId('a11y-live');
  const writes: string[] = [];
  let proto: object | null = Object.getPrototypeOf(node);
  let accessor: PropertyDescriptor | undefined;
  while (proto !== null && accessor === undefined) {
    accessor = Object.getOwnPropertyDescriptor(proto, 'textContent');
    proto = Object.getPrototypeOf(proto);
  }
  const get = accessor?.get;
  const set = accessor?.set;
  if (get === undefined || set === undefined) throw new Error('textContent is not an accessor');
  Object.defineProperty(node, 'textContent', {
    configurable: true,
    get() {
      return get.call(this);
    },
    set(value: unknown) {
      writes.push(String(value));
      set.call(this, value);
    },
  });
  return writes;
}

describe('main.ts Controls outcomes use their feedbackPolicy channel (runtime, uif-4b)', {
  sequential: true,
}, () => {
  afterEach(() => {
    teardown();
  });

  it('UIF4B.1 a refused key is a hint on #controls-feedback only (visible, class mr-frame-feedback), each refusal replacing the last; never on #toast or #status; the capture ending empties and hides the strip', async () => {
    // WRONG IMPL KILLED: a refusal routed to the toast (a timed channel for a state the capture is
    // still in), or to the world hint on #status (painted under the open frame, z-order), or to both
    // (two copies); a strip without the shared class (it would reflow the frame body); a refusal that
    // stays standing after the capture it belongs to has ended.
    await bootReady();
    server(1000);
    openControls();
    startCapture('X_1');
    const strip = byId('controls-feedback');
    expect(strip.classList.contains('mr-frame-feedback'), 'the shared strip class').toBe(true);
    expect(controlsFeedback(), 'precondition: no hint before a refusal').toBe('');
    expect(stripGone(), 'precondition: the strip is hidden while empty').toBe(true);

    press('Tab', { key: 'Tab' });
    expect(controlsFeedback(), 'reserved: on the strip').toBe(i18nT('controls.refused.reserved'));
    expect(stripGone(), 'reserved: the strip is shown').toBe(false);
    expect(toastNow(), 'reserved: not on the toast').toBe('');
    expect(statusNow(), 'reserved: not on the status line').toBe('');

    press('Backspace');
    expect(controlsFeedback(), 'protected replaces it').toBe(i18nT('controls.refused.protected'));
    expect(stripGone(), 'protected: still shown').toBe(false);
    expect(toastNow(), 'protected: not on the toast').toBe('');
    expect(statusNow(), 'protected: not on the status line').toBe('');
    expect(capturing(), 'the capture is still waiting').toBe(true);

    press('Space'); // X's own key: the capture ends (cancelled)
    expect(capturing(), 'precondition: the capture ended').toBe(false);
    expect(controlsFeedback(), 'the capture ended: the strip is empty').toBe('');
    expect(stripGone(), 'and hidden').toBe(true);
    expect(toastNow(), 'the cancel is the toast`s').toBe(i18nT('controls.cancelled'));
  });

  it('UIF4B.4 each refused-key hint is announced through #a11y-live exactly once per show, with its own text', async () => {
    // WRONG IMPL KILLED: a hint painted on the strip but never announced (a screen-reader user hears
    // nothing while the capture keeps refusing), one announced twice (the strip's announce AND a
    // second route), and the toast route (the hint would be spoken as a toast, once, but painted
    // elsewhere). Two DISTINCT reasons are used: an identical text repeated is deduped by the live
    // region by design (R-uif-4-REPEATSAY).
    await bootReady();
    server(1000);
    openControls();
    startCapture('X_1');
    // Frames drive the live region (a write needs a frame past its 500 ms window).
    const settleLive = (): void => {
      const from = pressAt;
      for (let k = 1; k <= 30; k += 1) frame(from + k * 50);
      pressAt = from + 31 * 50;
    };
    // The overlay-open edge ("Controls") is spoken on the first frame, long before any keypress in
    // the real game; settle it BEFORE watching, or it replaces the pending hint in the coalescing
    // window.
    settleLive();
    const live = watchLive();

    press('Tab', { key: 'Tab' });
    settleLive();
    expect(
      live.filter((w) => w.includes(i18nT('controls.refused.reserved'))),
      'the reserved hint is announced once',
    ).toHaveLength(1);

    press('Backspace');
    settleLive();
    expect(
      live.filter((w) => w.includes(i18nT('controls.refused.protected'))),
      'the protected hint is announced once',
    ).toHaveLength(1);
    expect(
      live.filter((w) => w.includes(i18nT('controls.refused.reserved'))),
      'and the first is not announced again',
    ).toHaveLength(1);
  });
});

// ==========================================================================================
// uif-13: Controls on the kit, and the text-size setting (UIF13.1 - UIF13.4)
// ==========================================================================================
//
// Every case drives the real booted page by key presses (RB is KeyE, Down is ArrowDown, A is Enter,
// B is Backspace, Start is Escape) and reads what a player sees: the confirm sheet, the Display tab's
// rows and live marker, the toast, the root's inline `--mr-text-step`, and `localStorage['mr.display']`.
// The en strings are typed here; nothing is read off the catalog for the new ids.

/** Make `window.localStorage` answer a wrapper whose `getItem` and / or `setItem` throws for `key`
 *  (the shell reads `window.localStorage` afresh per access; patching Storage.prototype is not routed
 *  once a key was set directly in this worker). Records every write to `key`. */
function throwingStorage(key: string, on: { readonly get?: boolean; readonly set?: boolean }) {
  const real = window.localStorage;
  const writes: string[] = [];
  let refused = 0;
  const wrapper: Storage = {
    get length(): number {
      return real.length;
    },
    key: (i: number): string | null => real.key(i),
    getItem: (k: string): string | null => {
      if (k === key && on.get === true) throw new Error('SecurityError: storage is denied');
      return real.getItem(k);
    },
    setItem: (k: string, value: string): void => {
      if (k === key) {
        writes.push(value);
        if (on.set === true) {
          refused += 1;
          throw new Error('QuotaExceededError: storage is full');
        }
      }
      real.setItem(k, value);
    },
    removeItem: (k: string): void => real.removeItem(k),
    clear: (): void => real.clear(),
  };
  const ownStorage = Object.getOwnPropertyDescriptor(window, 'localStorage');
  Object.defineProperty(window, 'localStorage', { configurable: true, get: () => wrapper });
  restorers.push(() => {
    if (ownStorage !== undefined) Object.defineProperty(window, 'localStorage', ownStorage);
    else delete (window as unknown as { localStorage?: unknown }).localStorage;
  });
  return { real, writes, refused: (): number => refused };
}

/** RB RB from the Buttons tab: the Display tab, cursor on Normal. */
function openDisplayTab(): void {
  press('KeyE');
  press('KeyE');
  expect(
    byId('controls-tab-display').getAttribute('aria-selected'),
    'precondition: RB RB reached the Display tab',
  ).toBe('true');
}

/** The keys of the Display rows marked current. */
const currentRows = (): string[] =>
  Array.from(document.querySelectorAll('#controls-rows [data-current]')).map(
    (el) => el.getAttribute('data-nav-key') ?? '',
  );

describe('main.ts Controls on the kit and the text-size setting (runtime, uif-13)', {
  sequential: true,
}, () => {
  afterEach(() => {
    teardown();
  });

  it('UIF13.1 through real keys the Reset all confirm is one confirm sheet over the grid in the kit-tabbed frame: B closes the sheet and not the frame, writes nothing and leaves no #controls-root-yes, a reopen lands on No, and Start closes everything with no sheet left standing', async () => {
    // WRONG IMPL KILLED: the shipped swap of `#controls-rows` to a Yes/No list under
    // `#controls-question`; a bare `renderTabs` strip (no kit row); a B that pops the frame instead of
    // the confirm (the frame is lost mid-question) or that resets; a sheet that stays in the document
    // after it closes (a stale `#controls-root-yes`); a reopen on Yes; and a Start that closes the stack
    // while the sheet's root is left shown, so a reopened Controls shows the old question.
    await bootReady();
    server(1000);
    openControls();
    const bar = byId('controls-tabs').parentElement as HTMLElement;
    expect(bar.classList.contains('mr-tabbar'), 'the strip is the kit TabBar`s').toBe(true);
    expect(bar.querySelectorAll('[data-button]'), 'with its two chips').toHaveLength(2);

    controlsMoveTo('reset');
    press('Enter'); // A: Reset all asks
    expect(stackNames(), 'asking pushes no frame').toEqual([...CONTROLS_STACK]);
    expect(shownSheets(), 'exactly one sheet').toHaveLength(1);
    expect(shownSheets()[0]?.dataset.sheetVariant, 'the confirm variant').toBe('confirm');
    expect(byId('controls-sheet-title').textContent).toBe(i18nT('controls.reset.question'));
    expect(
      document.getElementById('controls-question'),
      '#controls-question is retired',
    ).toBeNull();
    expect(byId('controls-rows').getAttribute('role'), 'the grid stays under it').toBe('grid');

    const back = press('Backspace'); // B
    expect(back.defaultPrevented, 'B is routed').toBe(true);
    expect(stackNames(), 'B closed the sheet, not the frame').toEqual([...CONTROLS_STACK]);
    expect(shownSheets(), 'the sheet is gone').toHaveLength(0);
    expect(
      document.querySelectorAll('#controls-root-yes'),
      'no Yes left in the document',
    ).toHaveLength(0);
    expect(savedRaw(), 'B reset nothing and wrote nothing').toBeNull();
    expect(controlsActive(), 'the grid cursor is on Reset all').toBe('reset');

    press('Enter'); // reopen
    expect(sheetActive(), 'a reopen lands on No').toBe('no');
    press('Escape'); // Start
    expect(stackNames(), 'Start closes everything').toEqual(['world']);
    expect(shownSheets(), 'and no sheet stands').toHaveLength(0);
    expect(document.querySelectorAll('#controls-root-yes'), 'no Yes left').toHaveLength(0);
    expect(savedRaw(), 'still nothing written').toBeNull();
  });

  it('UIF13.2 the Display tab is reachable by the D-pad and A: RB RB from Buttons, three rows reading "Text size: ..." with Normal current, Down walks Normal, Large, Extra large, a fresh Down at the end wraps, and A on Large moves the current mark to it', async () => {
    // WRONG IMPL KILLED: a Display tab with no layout entry in the screen (RB RB lands back on
    // Buttons: the setting is unreachable without a pointer); rows that are not the three steps; a
    // current mark that does not follow the choice (a chosen size never shows as chosen); a list that
    // does not wrap (the nav kit's rule) or a grid (Left / Right moving it).
    await bootReady();
    server(1000);
    openControls();
    press('KeyE');
    expect(byId('controls-tab-shortcuts').getAttribute('aria-selected'), 'RB: Shortcuts').toBe(
      'true',
    );
    press('KeyE');
    expect(byId('controls-tab-display').getAttribute('aria-selected'), 'RB again: Display').toBe(
      'true',
    );
    expect(cellKeys(), 'the three steps').toEqual(['normal', 'large', 'xlarge']);
    expect(controlsActive(), 'the cursor starts on Normal').toBe('normal');
    expect(cellText('normal')).toBe('Text size: Normal (current)');
    expect(cellText('large')).toBe('Text size: Large');
    expect(cellText('xlarge')).toBe('Text size: Extra large');
    expect(currentRows(), 'Normal is the live step').toEqual(['normal']);

    press('ArrowDown');
    expect(controlsActive(), 'Down: Large').toBe('large');
    press('ArrowDown');
    expect(controlsActive(), 'Down: Extra large').toBe('xlarge');
    press('ArrowDown');
    expect(controlsActive(), 'a fresh Down at the end wraps').toBe('normal');
    press('ArrowRight');
    expect(controlsActive(), 'Right moves nothing in a list').toBe('normal');
    expect(currentRows(), 'moving the cursor never changes the live step').toEqual(['normal']);

    press('ArrowDown');
    expect(controlsActive()).toBe('large');
    const a = press('Enter');
    expect(a.defaultPrevented, 'A on a step is consumed').toBe(true);
    expect(currentRows(), 'A moved the current mark to Large').toEqual(['large']);
    expect(cellText('large')).toBe('Text size: Large (current)');
    expect(cellText('normal')).toBe('Text size: Normal');
    expect(controlsActive(), 'the cursor stays on Large').toBe('large');
    expect(stackNames(), 'choosing a size closes nothing').toEqual([...CONTROLS_STACK]);
  });

  it('UIF13.3 A on Large, Extra large and Normal sets --mr-text-step to 1.5, 2 and 1 at once (no frame flushed), saves exactly {"v":1,"textStep":...} to mr.display and toasts "Text size: <label>."; --mr-ui-scale, the root font-size, the renderer and the stage scale are never touched and mr.controls is not written', async () => {
    // WRONG IMPL KILLED: a step that waits for the next frame to apply; one that writes the root
    // font-size inline (it would mask the rem rule and break the viewport scale); one that writes
    // `--mr-ui-scale` or calls the renderer's resize (the text size would be a second scale
    // calculation); a handler that only knows 1.5 (Extra large or a return to Normal never lands); a
    // save to `mr.controls` (it would be read as a binding table); a save in another shape; a toast
    // that is not the outcome line; a cursor move that applies the step it passes over.
    await bootReady();
    server(1000);
    openControls();
    openDisplayTab();
    expect(rootProp('--mr-text-step'), 'precondition: boot applied Normal').toBe('1');
    expect(displayRaw(), 'precondition: nothing saved').toBeNull();
    press('ArrowDown');
    expect(controlsActive(), 'precondition: the cursor is on Large').toBe('large');
    expect(rootProp('--mr-text-step'), 'moving onto a step applies nothing').toBe('1');
    expect(displayRaw(), 'and saves nothing').toBeNull();
    const scaleBefore = rootProp('--mr-ui-scale');
    const resizesBefore = H.resizes.length;
    const stageBefore = (game() as unknown as { stageScale?: unknown }).stageScale;
    const untouched = (when: string): void => {
      expect(rootProp('--mr-ui-scale'), `${when}: --mr-ui-scale is untouched`).toBe(scaleBefore);
      expect(document.documentElement.style.fontSize, `${when}: no inline root font-size`).toBe('');
      expect(H.resizes.length, `${when}: the renderer was not resized`).toBe(resizesBefore);
      expect(
        (game() as unknown as { stageScale?: unknown }).stageScale,
        `${when}: the stage scale is untouched`,
      ).toBe(stageBefore);
      expect(savedRaw(), `${when}: mr.controls is not written`).toBeNull();
    };

    const large = press('Enter');
    expect(large.defaultPrevented, 'A is consumed').toBe(true);
    expect(rootProp('--mr-text-step'), 'Large applies at once').toBe('1.5');
    expect(displayRaw(), 'Large is saved').toBe('{"v":1,"textStep":"large"}');
    expect(toastNow(), 'the outcome line').toBe('Text size: Large.');
    untouched('Large');

    press('ArrowDown');
    press('Enter');
    expect(rootProp('--mr-text-step'), 'Extra large applies at once').toBe('2');
    expect(displayRaw(), 'Extra large is saved').toBe('{"v":1,"textStep":"xlarge"}');
    expect(toastNow()).toBe('Text size: Extra large.');
    untouched('Extra large');

    press('ArrowUp');
    press('ArrowUp');
    expect(controlsActive(), 'precondition: the cursor is back on Normal').toBe('normal');
    expect(rootProp('--mr-text-step'), 'walking back applies nothing').toBe('2');
    press('Enter');
    expect(rootProp('--mr-text-step'), 'Normal applies at once').toBe('1');
    expect(displayRaw(), 'Normal is saved').toBe('{"v":1,"textStep":"normal"}');
    expect(toastNow()).toBe('Text size: Normal.');
    untouched('Normal');
  });

  it('UIF13.3 when the save throws the step is still applied live and the toast carries the save failure: exactly one write was attempted, nothing reached storage, the live mark moved, and A did not throw', async () => {
    // WRONG IMPL KILLED: a step applied only when the save succeeds (a denied or full storage makes
    // the setting impossible); a save exception that escapes the key listener; a failure that is
    // silent (the player believes it is saved and loses it on reload); a save retried in a loop; a
    // live mark that waits for the save.
    await bootReady();
    server(1000);
    const storage = throwingStorage('mr.display', { set: true });
    expect(window.localStorage, 'precondition: the page reads the wrapper').not.toBe(storage.real);
    openControls();
    openDisplayTab();
    press('ArrowDown');
    expect(controlsActive(), 'precondition: the cursor is on Large').toBe('large');
    const a = press('Enter');
    expect(a.defaultPrevented, 'A is consumed and did not throw').toBe(true);
    expect(storage.refused(), 'the injected failure really fired').toBeGreaterThanOrEqual(1);
    expect(storage.writes, 'exactly one write was attempted').toEqual([
      '{"v":1,"textStep":"large"}',
    ]);
    expect(rootProp('--mr-text-step'), 'the step is applied anyway').toBe('1.5');
    expect(toastNow(), 'the line, a space, the save-failed suffix').toBe(
      `Text size: Large. ${i18nT('controls.saveFailed')}`,
    );
    expect(storage.real.getItem('mr.display'), 'nothing reached the real storage').toBeNull();
    expect(currentRows(), 'the live mark moved').toEqual(['large']);
  });

  it('UIF13.4 a saved text size is applied at boot before any frame: large reads 1.5, xlarge 2, normal and every missing, garbage, wrong-version, out-of-set or non-object value reads 1, the stored string is byte-identical afterwards, and the boot does not throw', async () => {
    // WRONG IMPL KILLED: a size applied only when a frame runs (or on the first resize), so the page
    // paints once at the wrong size; a size read after `installResizeHandler` ran; a value applied
    // only when it is not normal (a stale or absent property reads '' instead of '1'); a clamp of an
    // out-of-set step to the nearest one; a parse that trusts a prototype name or a bare string; a
    // boot that "repairs" a bad value by rewriting it or seeds a default into an empty store; a
    // parse error that escapes module scope (the page never starts). No frame is flushed anywhere
    // here: every read comes straight after the import resolved, before the first rAF callback.
    const scenarios: ReadonlyArray<readonly [string, string | null, string]> = [
      ['large', '{"v":1,"textStep":"large"}', '1.5'],
      ['xlarge', '{"v":1,"textStep":"xlarge"}', '2'],
      ['normal', '{"v":1,"textStep":"normal"}', '1'],
      ['missing', null, '1'],
      ['garbage', '{not json', '1'],
      ['an out-of-set step', '{"v":1,"textStep":"huge"}', '1'],
      ['a wrong version', '{"v":2,"textStep":"large"}', '1'],
      ['a prototype name', '{"v":1,"textStep":"constructor"}', '1'],
      ['a bare string', '"large"', '1'],
      ['an array', '["large"]', '1'],
    ];
    for (const [label, stored, expected] of scenarios) {
      teardown();
      if (stored !== null) localStorage.setItem('mr.display', stored);
      await boot({ keepStorage: true });
      expect(rootProp('--mr-text-step'), `${label}: applied before the first frame`).toBe(expected);
      expect(displayRaw(), `${label}: the boot never rewrites the stored value`).toBe(stored);
      expect(document.documentElement.style.fontSize, `${label}: no inline root font-size`).toBe(
        '',
      );
    }
    expect(scenarios, 'ANTI-VACUITY: every scenario ran').toHaveLength(10);
  });

  it('UIF13.4 a storage whose read throws boots at 1 without throwing, and no boot ever writes mr.display: not for a throwing read, not for garbage, not for an empty store', async () => {
    // WRONG IMPL KILLED: a loader that lets the SecurityError out of module scope (the page never
    // starts for a player whose browser denies storage); a boot that seeds `normal` into an empty
    // store or "corrects" garbage in place (a write on every load, and a save the player never made);
    // an apply that reads the storage twice and gets a different answer.
    const modes: ReadonlyArray<readonly [string, string | null, boolean]> = [
      ['a throwing read', null, true],
      ['garbage', '{not json', false],
      ['an empty store', null, false],
    ];
    for (const [label, stored, readThrows] of modes) {
      teardown();
      if (stored !== null) localStorage.setItem('mr.display', stored);
      const storage = throwingStorage('mr.display', { get: readThrows });
      await boot({ keepStorage: true });
      expect(rootProp('--mr-text-step'), `${label}: reads as Normal`).toBe('1');
      expect(storage.writes, `${label}: the boot wrote nothing to mr.display`).toEqual([]);
      if (!readThrows) expect(displayRaw(), `${label}: the stored value is untouched`).toBe(stored);
    }
    expect(modes, 'ANTI-VACUITY: every mode ran').toHaveLength(3);
  });
});

// ==========================================================================================
// The Pad column over the booted shell and a fake pad (the pad remap)
// ==========================================================================================
//
// main.input.test.ts's gamepad harness, copied: happy-dom ships no Gamepad API, so a case installs
// its own `navigator.getGamepads` (an own property of `navigator`, removed at teardown) answering one
// fake standard-mapping pad that is MUTATED IN PLACE between frames, as a browser may hand back one
// snapshot object. The frame loop polls the pad first in each `frame(t)`; `tick()` runs one frame on
// the press clock, so key presses and frames share one clock that only moves forward. The indices
// are the default pad table's: A 0, B 1, X 2, Y 3, LB 4, LT 6 (Party), RT 7 (the Bag), View 8
// (Select), Menu 9 (Start), LS 10, the D-pad 12 to 15, and Guide 16 (never bindable). The English
// text of the Pad cell, the pad prompt and the two pad refusals is typed here, from the plan.

interface FakePadButton {
  pressed: boolean;
}
interface FakePad {
  index: number;
  id: string;
  connected: boolean;
  mapping: string;
  buttons: FakePadButton[];
  axes: number[];
}
const makeFakePad = (): FakePad => ({
  index: 0,
  id: 'fake standard pad',
  connected: true,
  mapping: 'standard',
  buttons: Array.from({ length: 17 }, () => ({ pressed: false })),
  axes: [0, 0, 0, 0],
});
let fakePad: FakePad = makeFakePad();

/** The default pad table's indices (`PAD_DEFAULT_BINDINGS`), and Guide. */
const PADI = {
  A: 0,
  B: 1,
  X: 2,
  Y: 3,
  LB: 4,
  LT: 6,
  RT: 7,
  Select: 8,
  Start: 9,
  LS: 10,
  Up: 12,
  Down: 13,
  Guide: 16,
} as const;

/** A fresh fake pad in slot 0 of `navigator.getGamepads`, until teardown. */
function usePad(): void {
  fakePad = makeFakePad();
  Object.defineProperty(navigator, 'getGamepads', {
    value: () => [fakePad, null, null, null],
    configurable: true,
    writable: true,
  });
  restorers.push(() => {
    delete (navigator as unknown as { getGamepads?: unknown }).getGamepads;
  });
}
const padHold = (i: number): void => {
  fakePad.buttons[i].pressed = true;
};
const padLift = (i: number): void => {
  fakePad.buttons[i].pressed = false;
};
/** One frame on the press clock. */
function tick(): void {
  frame(pressAt);
  pressAt += 50;
}
/** A pad tap: pressed for one frame, released for the next. */
function padTap(i: number): void {
  padHold(i);
  tick();
  padLift(i);
  tick();
}

/** Boot, deliver the character, install the fake pad and run one frame (the pad connects). */
async function bootWithPad(o: BootOptions = {}): Promise<void> {
  await bootReady(o);
  server(1000);
  usePad();
  tick();
}

const accelRow = (id: Accel): ControlsRow => ({ kind: 'accel', id });
const ROW_X = buttonRow('X');
const ROW_Y = buttonRow('Y');
const MENU_STACK: readonly string[] = ['world', 'menuView'];
const HELP_STACK: readonly string[] = ['world', 'menuView', 'helpView'];

/** What a Pad cell reads: the plan's `${label} (pad): ${key}`. */
const padCellText = (row: ControlsRow, key: string): string => `${rowLabel(row)} (pad): ${key}`;
/** The plan's pad prompt: `Press a pad button for ${label}…`. With a `leave` pad index (the pad
 *  was the last input) the line also names the button that leaves the cell unchanged. */
const padPromptText = (row: ControlsRow, leave?: number): string =>
  `Press a pad button for ${rowLabel(row)}${ELLIPSIS}${
    leave === undefined ? '' : ` To leave it unchanged, press ${padGlyph(leave)}.`
  }`;
/** Frames and time enough for every pending live-region announcement to be written. */
function drainLive(): void {
  const from = pressAt;
  for (let k = 1; k <= 30; k += 1) frame(from + k * 50);
  pressAt = from + 31 * 50;
}
/** The key prompt while the pad pressed last: `Press a key for ${label}…` and the leave button. */
const keyPromptPadText = (row: ControlsRow, leave: number): string =>
  `Press a key for ${rowLabel(row)}${ELLIPSIS} To leave it unchanged, press ${padGlyph(leave)} on the pad.`;
const PAD_REFUSED_RESERVED = 'That button cannot be bound.';
const PAD_REFUSED_PROTECTED = 'Movement, Confirm, Back and Menu must always keep a pad button.';

/** The raw `pad` value of the saved mr.controls record (undefined when the record has none). */
const savedPadRaw = (): unknown =>
  (JSON.parse(savedRaw() ?? 'null') as { pad?: unknown } | null)?.pad;
/** The saved pad table as a boot reads it: `parsePadBindings` over the record's `pad` value. */
const savedPad = (): PadBindings => {
  if (savedRaw() === null) throw new Error('nothing is saved in mr.controls');
  return parsePadBindings(savedPadRaw());
};
/** The default pad table with some rows replaced, as plain data for a `toEqual`. */
const padTableWith = (
  buttons: Partial<Record<VButton, readonly PadIndex[]>>,
  accels: Partial<Record<MenuAccel, readonly PadIndex[]>> = {},
): unknown => ({
  buttons: { ...PAD_DEFAULT_BINDINGS.buttons, ...buttons },
  accels: { ...PAD_DEFAULT_BINDINGS.accels, ...accels },
});
/** The default pad table as the saved record writes it. */
const DEFAULT_PAD_RAW: unknown = JSON.parse(
  JSON.stringify({ buttons: PAD_DEFAULT_BINDINGS.buttons, accels: PAD_DEFAULT_BINDINGS.accels }),
);
/** A stored record: the stored keyboard table `keys` with `pad` under the pad key. */
const withPad = (keys: string, pad: unknown): string =>
  JSON.stringify({ ...(JSON.parse(keys) as object), pad });

/** Move to the Pad cell `cell` and press A there (`a`): the Pad capture of `row` starts. */
function startPadCapture(cell: string, row: ControlsRow, a = 'Enter'): void {
  controlsMoveTo(cell);
  press(a);
  expect(capturing(), `precondition: A on ${cell} started a capture`).toBe(true);
  expect(captureText(), `precondition: the pad prompt for ${cell}`).toBe(padPromptText(row));
}

/** The cancel-path walk: pad Down held moves the cursor onto A_pad, pad A (Down still held) starts
 *  its Pad capture, both are released while it waits, then `cancel` ends it. Afterwards the table
 *  is unchanged and unsaved, a second of frames moves no cursor (no direction is left held), and the
 *  next pad A starts exactly one capture, which waits. */
function cancelPathCase(cancel: () => void): void {
  openControls();
  controlsMoveTo('Right_pad');
  padHold(PADI.Down);
  tick();
  expect(controlsActive(), 'precondition: pad Down moved the cursor onto A_pad').toBe('A_pad');
  padHold(PADI.A);
  tick();
  expect(capturing(), 'precondition: pad A started the Pad capture').toBe(true);
  // Pad A started it, so the line names the button A's Pad cell shows.
  expect(captureText(), 'precondition: the pad prompt').toBe(padPromptText(ROW_A, PADI.A));
  padLift(PADI.A);
  tick();
  padLift(PADI.Down);
  tick();
  expect(capturing(), 'precondition: the two releases bound nothing').toBe(true);

  cancel();
  expect(capturing(), 'the capture ended').toBe(false);
  expect(toastNow(), 'with the cancelled line').toBe(i18nT('controls.cancelled'));
  expect(savedRaw(), 'nothing is saved').toBeNull();
  expect(cellText('A_pad'), 'A keeps button 0').toBe(padCellText(ROW_A, padGlyph(PADI.A)));
  expect(stackNames(), 'the frame stays open').toEqual([...CONTROLS_STACK]);
  expect(controlsActive(), 'the cursor is unmoved').toBe('A_pad');

  for (let i = 0; i < 20; i += 1) tick();
  expect(controlsActive(), 'a second of frames: no direction is left held').toBe('A_pad');
  expect(stackNames()).toEqual([...CONTROLS_STACK]);
  padTap(PADI.A);
  expect(capturing(), 'the next pad A starts a capture').toBe(true);
  tick();
  expect(capturing(), 'which waits: that A was not also captured').toBe(true);
  expect(captureText(), 'a pad A started it again: the line names A`s button').toBe(
    padPromptText(ROW_A, PADI.A),
  );
}

describe('main.ts Options > Controls: the Pad column over a fake pad (runtime)', {
  sequential: true,
}, () => {
  afterEach(() => {
    teardown();
  });

  it('a stored mr.controls record with no pad key, or a pad value that is not an object, boots with the pad defaults driving the pad and the stored keyboard table kept; a valid pad value in the same record drives the pad instead [gp-5.1]', async () => {
    // WRONG IMPL KILLED: a boot that reads a missing pad value as an EMPTY table (the pad presses
    // nothing), one that throws on a non-object pad value (the page never starts), one that resets
    // the keyboard table when the pad value is bad, and (the control) a boot that never reads the
    // pad value at all.
    const keysK = storedTable((raw) => {
      raw.buttons.A = ['KeyK'];
    });
    const variants: ReadonlyArray<readonly [string, string]> = [
      ['no pad key', keysK],
      ['pad is a string', withPad(keysK, 'x')],
      ['pad is a list', withPad(keysK, [3])],
      ['pad is a number', withPad(keysK, 7)],
      ['pad is null', withPad(keysK, null)],
    ];
    for (const [what, stored] of variants) {
      teardown();
      await bootWithPad({ stored });
      openMenuOnHelp();
      padTap(PADI.Y);
      expect(stackNames(), `${what}: pad button 3 is Y, it picks nothing`).toEqual([...MENU_STACK]);
      padTap(PADI.A);
      expect(stackNames(), `${what}: pad button 0 is A, it picks Help`).toEqual([...HELP_STACK]);
      press('Backspace');
      expect(stackNames(), `${what}: back to the menu`).toEqual([...MENU_STACK]);
      const enter = press('Enter');
      expect(enter.defaultPrevented, `${what}: Enter is not A`).toBe(false);
      const k = press('KeyK');
      expect(k.defaultPrevented, `${what}: K is A (the stored keyboard table)`).toBe(true);
      expect(stackNames(), `${what}: K picks Help`).toEqual([...HELP_STACK]);
    }
    expect(variants, 'ANTI-VACUITY: every variant ran').toHaveLength(5);

    // The control: a valid pad value in the same record is the pad table.
    teardown();
    await bootWithPad({ stored: withPad(keysK, { buttons: { A: [3], Y: [0] }, accels: {} }) });
    openMenuOnHelp();
    padTap(PADI.A);
    expect(stackNames(), 'control: button 0 is Y now, it picks nothing').toEqual([...MENU_STACK]);
    padTap(PADI.Y);
    expect(stackNames(), 'control: button 3 is A now, it picks Help').toEqual([...HELP_STACK]);
  }, 60_000);

  it('a pad remap through the Pad cell, then a keyboard remap through the Key cell, are both saved, and a reload over that storage plays both: pad button 3 confirms and 0 does not, K confirms and Enter does not [gp-5.4]', async () => {
    // WRONG IMPL KILLED: a pad remap applied but never saved, a keyboard save that drops the pad
    // half of the record (the pad remap is lost at the reload), a boot that reads the pad table from
    // anywhere else, and a pad remap that touches the keyboard table.
    await bootWithPad();
    openControls();
    startPadCapture('A_pad', ROW_A);
    padTap(PADI.Y);
    expect(capturing(), 'button 3 bound and ended the capture').toBe(false);
    expect(cellText('A_pad'), 'the Pad cell shows Y`s glyph').toBe(
      padCellText(ROW_A, padGlyph(PADI.Y)),
    );
    expect(cellText('Y_pad'), 'and Y`s Pad cell shows A`s').toBe(
      padCellText(ROW_Y, padGlyph(PADI.A)),
    );
    expect(savedPad(), 'the pad remap is saved').toEqual(padTableWith({ A: [3], Y: [0] }));
    expect(savedTable(), 'beside the untouched keyboard table').toEqual(tableWith({}));

    startCapture('A_0');
    press('KeyK', { key: 'k' });
    expect(savedTable(), 'the keyboard remap is saved').toEqual(
      tableWith({ A: ['KeyK', 'NumpadEnter'] }),
    );
    expect(savedPad(), 'and that save carried the pad remap').toEqual(
      padTableWith({ A: [3], Y: [0] }),
    );

    teardown({ keepStorage: true });
    await bootWithPad({ keepStorage: true });
    openMenuOnHelp();
    padTap(PADI.A);
    expect(stackNames(), 'after the reload button 0 does not confirm').toEqual([...MENU_STACK]);
    padTap(PADI.Y);
    expect(stackNames(), 'button 3 confirms').toEqual([...HELP_STACK]);
    press('Backspace');
    expect(stackNames()).toEqual([...MENU_STACK]);
    const enter = press('Enter');
    expect(enter.defaultPrevented, 'Enter does not confirm').toBe(false);
    expect(stackNames()).toEqual([...MENU_STACK]);
    press('KeyK');
    expect(stackNames(), 'K confirms').toEqual([...HELP_STACK]);
  }, 60_000);

  it('a keyboard remap through the Key cell, then a pad remap through the Pad cell, are both saved, and a reload over that storage plays both [gp-5.4]', async () => {
    // WRONG IMPL KILLED: a keyboard save that writes no pad half (or the record shape of a client
    // older than the pad remap), a pad save written with the DEFAULT keyboard table (the keyboard
    // remap is lost at the reload), and a pad capture started by a key other than the live A.
    await bootWithPad();
    openControls();
    startCapture('A_0');
    press('KeyK', { key: 'k' });
    expect(savedTable(), 'the keyboard remap is saved').toEqual(
      tableWith({ A: ['KeyK', 'NumpadEnter'] }),
    );
    expect(savedPadRaw(), 'with the live (default) pad table beside it').toEqual(DEFAULT_PAD_RAW);

    startPadCapture('A_pad', ROW_A, 'KeyK');
    padTap(PADI.Y);
    expect(capturing(), 'button 3 bound and ended the capture').toBe(false);
    expect(savedPad(), 'the pad remap is saved').toEqual(padTableWith({ A: [3], Y: [0] }));
    expect(savedTable(), 'and that save carried the keyboard remap').toEqual(
      tableWith({ A: ['KeyK', 'NumpadEnter'] }),
    );

    teardown({ keepStorage: true });
    await bootWithPad({ keepStorage: true });
    openMenuOnHelp();
    padTap(PADI.A);
    expect(stackNames(), 'after the reload button 0 does not confirm').toEqual([...MENU_STACK]);
    padTap(PADI.Y);
    expect(stackNames(), 'button 3 confirms').toEqual([...HELP_STACK]);
    press('Backspace');
    const enter = press('Enter');
    expect(enter.defaultPrevented, 'Enter does not confirm').toBe(false);
    press('KeyK');
    expect(stackNames(), 'K confirms').toEqual([...HELP_STACK]);
  }, 60_000);

  it('a Pad capture that receives another row`s pad button swaps the two rows and the toast names both; a swap that empties the other row says it has no pad button; one that would leave a protected button with no pad button is refused on the strip and keeps waiting [gp-5.5]', async () => {
    // WRONG IMPL KILLED: a capture that binds without taking the button from its holder (one pad
    // button pressing two things), an outcome line naming one row, the keyboard's "has no key" line,
    // a protected refusal that still saves (the B button would lose its only pad button) or ends the
    // capture, a refused B routed as B (the frame would pop), and an outcome off the shared seam (the
    // toast, the strip for a refusal).
    await bootWithPad();
    openControls();
    startPadCapture('X_pad', ROW_X);
    padTap(PADI.Y);
    expect(capturing(), 'button 3 swapped and ended the capture').toBe(false);
    expect(toastNow(), 'the swap line names both rows').toBe(
      tf('controls.swapped', {
        key: padGlyph(PADI.Y),
        label: rowLabel(ROW_X),
        otherKey: padGlyph(PADI.X),
        otherLabel: rowLabel(ROW_Y),
      }),
    );
    expect(toastNow(), 'the target row').toContain(rowLabel(ROW_X));
    expect(toastNow(), 'and the other row').toContain(rowLabel(ROW_Y));
    expect(cellText('X_pad')).toBe(padCellText(ROW_X, padGlyph(PADI.Y)));
    expect(cellText('Y_pad')).toBe(padCellText(ROW_Y, padGlyph(PADI.X)));
    expect(savedPad(), 'the swap is saved').toEqual(padTableWith({ X: [3], Y: [2] }));

    press('KeyE'); // RB: Shortcuts
    expect(byId('controls-tab-shortcuts').getAttribute('aria-selected'), 'RB: Shortcuts').toBe(
      'true',
    );
    const rowJ = accelRow('J');
    startPadCapture('J_pad', rowJ);
    padTap(PADI.Y); // X's button now
    expect(capturing(), 'the swap ended the capture').toBe(false);
    expect(toastNow(), 'X is left with no pad button').toBe(
      `Swapped: ${padGlyph(PADI.Y)} is now ${rowLabel(rowJ)}, ${rowLabel(ROW_X)} has no pad button`,
    );
    expect(cellText('J_pad')).toBe(padCellText(rowJ, padGlyph(PADI.Y)));
    expect(savedPad()).toEqual(padTableWith({ X: [], Y: [2] }, { J: [3] }));

    const rowStorage = accelRow('B');
    startPadCapture('B_pad', rowStorage);
    // B's button on an EMPTY Pad cell leaves the cell unchanged, so the protected
    // refusal is shown with the A button's only pad button.
    padTap(PADI.A); // the A button's only pad button
    expect(capturing(), 'the refusal keeps the capture waiting').toBe(true);
    expect(controlsFeedback(), 'the protected line, on the strip').toBe(PAD_REFUSED_PROTECTED);
    expect(stripGone(), 'the strip is shown').toBe(false);
    expect(stackNames(), 'A was captured, not routed').toEqual([...CONTROLS_STACK]);
    expect(savedPad(), 'nothing changed').toEqual(padTableWith({ X: [], Y: [2] }, { J: [3] }));
    padTap(PADI.LS);
    expect(capturing(), 'the next press binds').toBe(false);
    expect(toastNow(), 'the bound line').toBe(i18nT('controls.bound'));
    expect(controlsFeedback(), 'the refusal went with the capture').toBe('');
    expect(savedPad()).toEqual(padTableWith({ X: [], Y: [2] }, { J: [3], B: [10] }));
  }, 60_000);

  it('while a Pad cell waits every key but Escape is ignored: Enter, Numpad Enter, K, the arrows, Space, Backspace, M, I, V and F9 bind nothing, route nothing and open nothing (each prevented, the capture still waiting), Tab stays the browser`s; Escape then cancels, unchanged, and its keyup closes nothing [gp-5.6]', async () => {
    // WRONG IMPL KILLED: a Pad capture that takes a key as its binding (the key capture path with a
    // pad target), one that lets keys route (Backspace would end the capture, M or Escape close
    // Controls, I or V open a menu), F9 downloading a bug bundle mid-capture, a Tab taken from the
    // browser, an ignored key left unprevented (Space scrolls the page), an Escape routed as Start,
    // and an Escape that binds instead of cancelling.
    await bootWithPad();
    const downloads = recordDownloads();
    openControls();
    startPadCapture('X_pad', ROW_X);
    const keys = [
      'Enter',
      'NumpadEnter',
      'KeyK',
      'ArrowDown',
      'ArrowRight',
      'Space',
      'Backspace',
      'KeyM',
      'KeyI',
      'KeyV',
      'F9',
    ];
    for (const code of keys) {
      const e = press(code);
      expect(e.defaultPrevented, `${code}: prevented`).toBe(true);
      expect(capturing(), `${code}: the capture still waits`).toBe(true);
      expect(captureText(), `${code}: for the same Pad cell`).toBe(padPromptText(ROW_X));
      expect(stackNames(), `${code}: nothing opened or closed`).toEqual([...CONTROLS_STACK]);
      expect(controlsActive(), `${code}: the cursor stays`).toBe('X_pad');
      expect(controlsFeedback(), `${code}: no hint`).toBe('');
      expect(toastNow(), `${code}: no toast`).toBe('');
    }
    const tab = press('Tab', { key: 'Tab' });
    expect(tab.defaultPrevented, 'Tab stays the browser`s').toBe(false);
    expect(capturing(), 'and binds nothing').toBe(true);
    expect(savedRaw(), 'no key was bound').toBeNull();
    expect(downloads.urls, 'F9 built no bug bundle').toHaveLength(0);

    const esc = press('Escape', { key: 'Escape' });
    expect(esc.defaultPrevented, 'Escape is taken').toBe(true);
    expect(capturing(), 'Escape cancels the Pad capture').toBe(false);
    expect(toastNow(), 'with the cancelled line').toBe(i18nT('controls.cancelled'));
    expect(stackNames(), 'Escape was not Start: nothing closed').toEqual([...CONTROLS_STACK]);
    expect(savedRaw(), 'and nothing is saved').toBeNull();
    expect(cellText('X_pad'), 'X keeps button 2').toBe(padCellText(ROW_X, padGlyph(PADI.X)));
  }, 60_000);

  it('while a Pad cell waits pad LT, RT, Start, Select and a D-pad press reach no router and no accelerator: each is captured as the cell`s button, nothing opens or closes and the cursor stays [gp-5.6]', async () => {
    // WRONG IMPL KILLED: a Pad capture that polls and routes the pad as usual (LT opens Party, RT
    // the Bag, Start closes everything, Select toggles help, the D-pad moves the cursor off the
    // cell), one that captures only face buttons, and an accelerator run before the capture reads
    // the press.
    await bootWithPad();
    openControls();
    controlsMoveTo('X_pad');
    const presses = [
      ['LT', PADI.LT],
      ['RT', PADI.RT],
      ['Start', PADI.Start],
      ['Select', PADI.Select],
      ['D-pad Down', PADI.Down],
    ] as const;
    for (const [name, index] of presses) {
      press('Enter');
      expect(capturing(), `${name}: precondition: the Pad capture waits`).toBe(true);
      expect(captureText()).toBe(padPromptText(ROW_X));
      padTap(index);
      expect(stackNames(), `${name}: nothing opened or closed`).toEqual([...CONTROLS_STACK]);
      expect(controlsActive(), `${name}: the cursor stays`).toBe('X_pad');
      expect(capturing(), `${name}: captured as the binding`).toBe(false);
      expect(savedPad().buttons.X, `${name}: X is on button ${index}`).toEqual([index]);
      expect(cellText('X_pad')).toBe(padCellText(ROW_X, padGlyph(index)));
    }
  }, 60_000);

  it('while a Pad cell waits the Cancel chip`s own Enter and Space are left to the chip and its click cancels, unchanged; an Enter at the hint bar`s Start chip is ignored (prevented, nothing bound, the capture waiting) [gp-5.6]', async () => {
    // WRONG IMPL KILLED: the chip's activation keys swallowed (a keyboard player could not press
    // Cancel), an exemption for every focused native button (the Start chip's Enter would press the
    // hint bar's Start: everything closes), a key bound into the keyboard table by a Pad capture, and
    // a chip wired to nothing during a Pad capture.
    await bootWithPad();
    openControls();
    startPadCapture('A_pad', ROW_A);
    const startChip = byId('chip-start');
    expect(byId('controls-overlay').contains(startChip), 'precondition: outside the dialog').toBe(
      false,
    );
    const atStart = press('Enter', { key: 'Enter' }, startChip);
    expect(atStart.defaultPrevented, 'an Enter at another button is ignored, prevented').toBe(true);
    expect(capturing(), 'the capture still waits').toBe(true);
    expect(stackNames(), 'the Start chip was not pressed').toEqual([...CONTROLS_STACK]);
    expect(savedRaw(), 'and nothing is bound').toBeNull();

    const chip = byId('controls-cancel-btn');
    expect(visibleNow('controls-cancel-btn'), 'precondition: the chip shows').toBe(true);
    chip.focus();
    expect(document.activeElement, 'precondition: the chip has focus').toBe(chip);
    const enter = press('Enter', { key: 'Enter' }, chip);
    expect(enter.defaultPrevented, 'the chip`s Enter is left to the chip').toBe(false);
    const space = press('Space', { key: ' ' }, chip);
    expect(space.defaultPrevented, 'and its Space').toBe(false);
    expect(savedRaw(), 'neither was bound').toBeNull();

    chip.click();
    expect(capturing(), 'the chip`s activation cancels').toBe(false);
    expect(toastNow(), 'with the cancelled line').toBe(i18nT('controls.cancelled'));
    expect(savedRaw(), 'nothing is saved').toBeNull();
    expect(cellText('A_pad')).toBe(padCellText(ROW_A, padGlyph(PADI.A)));
    expect(stackNames(), 'the frame stays open').toEqual([...CONTROLS_STACK]);
  }, 60_000);

  it('ONE poll holding pad A on a Pad cell and RT opens no Bag: the capture starts and waits, neither held button is captured, and once both are released the next press binds [gp-5.6]', async () => {
    // WRONG IMPL KILLED: a poll that keeps routing after the edge that started the capture (RT's
    // Bag opens over Controls), and a capture that takes the very press that started it, or the RT
    // held with it (the same frame's buttons must be released and pressed again to be captured).
    await bootWithPad();
    openControls();
    controlsMoveTo('A_pad');
    padHold(PADI.A);
    padHold(PADI.RT);
    tick();
    expect(stackNames(), 'RT in the same poll opened no Bag').toEqual([...CONTROLS_STACK]);
    expect(capturing(), 'A started the capture').toBe(true);
    expect(captureText(), 'pad A started it: the line names A`s button').toBe(
      padPromptText(ROW_A, PADI.A),
    );
    tick();
    tick();
    expect(capturing(), 'held, neither button is captured').toBe(true);
    expect(toastNow(), 'no outcome').toBe('');
    padLift(PADI.A);
    padLift(PADI.RT);
    tick();
    expect(capturing(), 'released, the capture still waits').toBe(true);
    expect(stackNames()).toEqual([...CONTROLS_STACK]);
    expect(savedRaw(), 'nothing is saved').toBeNull();
    padTap(PADI.LS);
    expect(capturing(), 'a fresh press binds').toBe(false);
    expect(savedPad(), 'A on LS, the Bag still on RT').toEqual(padTableWith({ A: [10] }));
  }, 60_000);

  it('ONE poll holding pad A on a Key cell and RT opens no Bag: the Key capture starts and waits for a key, which then binds [gp-5.7]', async () => {
    // WRONG IMPL KILLED: the same-poll hole on a Key cell (A starts the capture, then RT's
    // accelerator in that poll opens the Bag over Controls), and a pad press that ends a Key capture.
    await bootWithPad();
    openControls();
    controlsMoveTo('A_0');
    padHold(PADI.A);
    padHold(PADI.RT);
    tick();
    expect(stackNames(), 'RT in the same poll opened no Bag').toEqual([...CONTROLS_STACK]);
    expect(capturing(), 'A started the Key capture').toBe(true);
    // Pad A started it, so the key line also names B's pad button.
    expect(captureText(), 'the key prompt').toBe(keyPromptPadText(ROW_A, PADI.B));
    padLift(PADI.A);
    padLift(PADI.RT);
    tick();
    expect(capturing(), 'released, it still waits').toBe(true);
    press('KeyK', { key: 'k' });
    expect(capturing(), 'K binds').toBe(false);
    expect(savedTable()).toEqual(tableWith({ A: ['KeyK', 'NumpadEnter'] }));
  }, 60_000);

  it('while a Key cell waits every pad press but B`s is ignored: A, Y, Start, Select, LT, RT, a D-pad press and Guide change nothing and the capture waits for a key, whose line names B`s pad button; K then binds, and the saved record carries the untouched pad table [gp-5.7] [rb-138.2]', async () => {
    // WRONG IMPL KILLED: a pad press that reaches a Key capture (A re-starting it, Start closing
    // Controls, LT or RT opening a menu), one bound into the pad table while a KEY is awaited, a
    // refusal hint for Guide on a Key capture, a B-exit that widens to every pad button, and a
    // keyboard save that drops the pad half of the record.
    // B is not in this list (it ends the capture: see the B-exit cases below), and after a pad
    // press the line names B's pad button.
    await bootWithPad();
    openControls();
    startCapture('A_0');
    expect(captureText(), 'the Enter that started it: the keyboard`s own line').toBe(
      capturePrompt(ROW_A),
    );
    const presses = [
      ['A', PADI.A],
      ['Y', PADI.Y],
      ['Start', PADI.Start],
      ['Select', PADI.Select],
      ['LT', PADI.LT],
      ['RT', PADI.RT],
      ['D-pad Down', PADI.Down],
      ['Guide', PADI.Guide],
    ] as const;
    for (const [name, index] of presses) {
      padTap(index);
      expect(capturing(), `${name}: the capture still waits`).toBe(true);
      expect(captureText(), `${name}: for a key, the pad last`).toBe(
        keyPromptPadText(ROW_A, PADI.B),
      );
      expect(stackNames(), `${name}: nothing opened or closed`).toEqual([...CONTROLS_STACK]);
      expect(controlsActive(), `${name}: the cursor stays`).toBe('A_0');
      expect(controlsFeedback(), `${name}: no hint`).toBe('');
      expect(toastNow(), `${name}: no toast`).toBe('');
      expect(savedRaw(), `${name}: nothing saved`).toBeNull();
    }
    press('KeyK', { key: 'k' });
    expect(capturing(), 'K binds').toBe(false);
    expect(savedTable()).toEqual(tableWith({ A: ['KeyK', 'NumpadEnter'] }));
    expect(savedPadRaw(), 'the record carries the untouched pad table').toEqual(DEFAULT_PAD_RAW);
  }, 60_000);

  it('a Pad capture that receives the reserved Guide button 16 keeps waiting and shows "That button cannot be bound." on the Controls strip, not as a toast; the next bindable press binds and the line goes with the capture [gp-5.8]', async () => {
    // WRONG IMPL KILLED: a reserved press that ends the capture (with nothing bound), one that binds
    // Guide, a refusal that is silent, worded as the keyboard's browser line, or routed to the toast
    // or the status line, and a hint left standing after the capture ends.
    await bootWithPad();
    openControls();
    startPadCapture('A_pad', ROW_A);
    padTap(PADI.Guide);
    expect(capturing(), 'still waiting').toBe(true);
    // The ignored Guide press is a pad press, so the line follows the pad.
    expect(captureText(), 'for the same cell').toBe(padPromptText(ROW_A, PADI.A));
    expect(controlsFeedback(), 'the refusal line, on the strip').toBe(PAD_REFUSED_RESERVED);
    expect(stripGone(), 'the strip is shown').toBe(false);
    expect(toastNow(), 'not on the toast').toBe('');
    expect(statusNow(), 'nor on the status line').toBe('');
    expect(savedRaw(), 'nothing is saved').toBeNull();
    expect(stackNames()).toEqual([...CONTROLS_STACK]);
    padTap(PADI.Y);
    expect(capturing(), 'button 3 binds').toBe(false);
    expect(controlsFeedback(), 'the capture ended: the strip is empty').toBe('');
    expect(stripGone(), 'and hidden').toBe(true);
    expect(savedPad()).toEqual(padTableWith({ A: [3], Y: [0] }));
  }, 60_000);

  it('a pad remap applied while the captured button is still held drives the game with the new table at once: frames with it held start no capture and route nothing, the old button presses its new role at once, and the held button acts only after it is released and pressed again [gp-5.9]', async () => {
    // WRONG IMPL KILLED: a rebind that does not latch the held button (button 0, now B, would pop
    // Controls on the next frame), a pad source never rebound (button 1 would still be B and pop the
    // frame, not press A), a latch that also swallows the fresh press of button 0, and a release of
    // the held button that routes.
    await bootWithPad();
    openControls();
    const rowB = buttonRow('B');
    startPadCapture('B_pad', rowB);
    padHold(PADI.A); // button 0, A's, onto B: held from here on
    tick();
    expect(capturing(), 'button 0 bound and ended the capture').toBe(false);
    expect(savedPad(), 'B on 0, A on 1').toEqual(padTableWith({ B: [0], A: [1] }));
    expect(cellText('B_pad')).toBe(padCellText(rowB, padGlyph(PADI.A)));
    for (let i = 0; i < 4; i += 1) {
      tick();
      expect(stackNames(), `held frame ${i}: button 0 routed nothing`).toEqual([...CONTROLS_STACK]);
      expect(capturing(), `held frame ${i}: no capture started`).toBe(false);
    }
    padTap(PADI.B); // button 1 is A now (button 0 still held)
    expect(capturing(), 'button 1 presses A at once: the Pad capture starts again').toBe(true);
    // A pad press started it, and B's Pad cell shows button 0.
    expect(captureText()).toBe(padPromptText(rowB, PADI.A));
    press('Escape', { key: 'Escape' });
    expect(capturing(), 'Escape cancels it').toBe(false);
    padLift(PADI.A);
    tick();
    expect(stackNames(), 'the held button`s release routes nothing').toEqual([...CONTROLS_STACK]);
    padTap(PADI.A);
    expect(stackNames(), 'pressed again, button 0 is B: Controls closes to the menu').toEqual([
      ...MENU_STACK,
    ]);
  }, 60_000);

  it('Reset all confirmed restores both the keyboard table and PAD_DEFAULT_BINDINGS, live and in mr.controls: the Pad and Key cells show the defaults, and pad button 0 and Enter are A again [gp-5.11]', async () => {
    // WRONG IMPL KILLED: a Reset all that restores the keyboard only (the pad remap survives, live
    // and on reload), one that saves the keyboard defaults beside the remapped pad table, and one that
    // saves the defaults but leaves the live pad table (button 3 would still confirm).
    await bootWithPad();
    openControls();
    startPadCapture('A_pad', ROW_A);
    padTap(PADI.Y);
    startCapture('A_0');
    press('KeyK', { key: 'k' });
    expect(savedPad(), 'precondition: the pad remap').toEqual(padTableWith({ A: [3], Y: [0] }));
    expect(savedTable(), 'precondition: the keyboard remap').toEqual(
      tableWith({ A: ['KeyK', 'NumpadEnter'] }),
    );

    controlsMoveTo('reset');
    press('KeyK'); // A: Reset all asks
    expect(sheetActive(), 'the confirm opens on No').toBe('no');
    press('ArrowUp');
    expect(sheetActive(), 'Up: Yes').toBe('yes');
    press('KeyK'); // A on Yes
    expect(toastNow(), 'the reset line').toBe(i18nT('controls.reset.done'));
    expect(JSON.parse(savedRaw() ?? 'null'), 'both default tables are saved').toEqual(
      JSON.parse(
        JSON.stringify({
          v: 1,
          buttons: DEFAULT_BINDINGS.buttons,
          accels: DEFAULT_BINDINGS.accels,
          pad: { buttons: PAD_DEFAULT_BINDINGS.buttons, accels: PAD_DEFAULT_BINDINGS.accels },
        }),
      ),
    );
    expect(cellText('A_pad'), 'A`s Pad cell shows button 0 again').toBe(
      padCellText(ROW_A, padGlyph(PADI.A)),
    );
    expect(cellText('Y_pad'), 'and Y`s shows button 3').toBe(padCellText(ROW_Y, padGlyph(PADI.Y)));
    expect(cellText('A_0'), 'A shows Enter again').toBe(primaryText(ROW_A, glyph('Enter')));

    padTap(PADI.Y);
    expect(shownSheets(), 'live: button 3 is Y again, it asks nothing').toHaveLength(0);
    padTap(PADI.A);
    expect(shownSheets(), 'live: button 0 is A again, Reset all asks').toHaveLength(1);
    press('Backspace');
    expect(shownSheets(), 'B closes the confirm').toHaveLength(0);
    const enter = press('Enter');
    expect(enter.defaultPrevented, 'live: Enter is A again').toBe(true);
    expect(shownSheets(), 'and asks').toHaveLength(1);
  }, 60_000);

  it('Escape ends a Pad capture unchanged (its keyup closes nothing); afterwards no direction held through the capture is left held and the next pad A acts exactly once [gp-5.6]', async () => {
    // WRONG IMPL KILLED: an Escape routed as Start (everything closes) or captured as a key, a held
    // pad direction whose release is lost during the capture (the cursor auto-repeats on its own
    // afterwards), and a capture start that does not latch the pressing A (the next A would start
    // a capture and be captured by it at once, cancelling it).
    await bootWithPad();
    cancelPathCase(() => {
      const esc = press('Escape', { key: 'Escape' });
      expect(esc.defaultPrevented, 'Escape is taken').toBe(true);
    });
  }, 60_000);

  it('the Cancel chip`s click ends a Pad capture unchanged; afterwards no direction is left held and the next pad A acts exactly once [gp-5.6]', async () => {
    // WRONG IMPL KILLED: a chip wired to nothing during a Pad capture, a cancel that pops the frame,
    // and the held-direction and pressing-A leaks the Escape case names.
    await bootWithPad();
    cancelPathCase(() => {
      byId('controls-cancel-btn').click();
    });
  }, 60_000);

  it('a pointer right-click (the pointer`s B) ends a Pad capture unchanged; afterwards no direction is left held and the next pad A acts exactly once [gp-5.6]', async () => {
    // WRONG IMPL KILLED: a pointer cancel that only knows Key captures (the right-click would press
    // B, which a Pad capture never receives), and the leaks the Escape case names.
    await bootWithPad();
    cancelPathCase(() => {
      const back = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 });
      byId('controls-rows').dispatchEvent(back);
      expect(back.defaultPrevented, 'the right-click is the pointer`s B').toBe(true);
    });
  }, 60_000);

  it('pressing the pad button the Pad cell already shows ends the capture unchanged (a pad-only player`s way out); afterwards no direction is left held and the next pad A acts exactly once [gp-5.5]', async () => {
    // WRONG IMPL KILLED: a capture that binds the row's own button again (a save of an unchanged
    // table), one that keeps waiting (a pad-only player could never leave the cell), a cancel whose
    // press is also routed as A (it would start the next capture at once), and the leaks the
    // Escape case names.
    await bootWithPad();
    cancelPathCase(() => {
      padTap(PADI.A);
    });
  }, 60_000);

  // ---- the pad's B button leaves a capture unchanged ----------------------------------

  it('a pad B ends a Key capture unchanged with the cancelled toast and pops nothing, however long it is held; it acts as Back again only once released and pressed again, and no held direction leaks [rb-138.1]', async () => {
    // WRONG IMPL KILLED: a pad B ignored on a Key cell (a pad-only player is stuck), one that ends
    // the capture and also pops Controls in the same poll or on a later held frame, a capture end
    // that saves, a cancel that leaves the pressing B owing a release (the next frame would route
    // it), and a start that leaves a held direction repeating after the capture ends.
    await bootWithPad();
    openControls();
    controlsMoveTo('Right_0');
    padHold(PADI.Down);
    tick();
    expect(controlsActive(), 'precondition: pad Down moved the cursor onto A_0').toBe('A_0');
    padHold(PADI.A);
    tick();
    expect(capturing(), 'precondition: pad A started the Key capture').toBe(true);
    expect(captureText(), 'precondition: pad only, so the line names B`s button').toBe(
      keyPromptPadText(ROW_A, PADI.B),
    );
    padLift(PADI.A);
    tick();
    padLift(PADI.Down);
    tick();
    expect(capturing(), 'precondition: the two releases ended nothing').toBe(true);

    padHold(PADI.B);
    tick();
    expect(capturing(), 'B ended the capture').toBe(false);
    expect(toastNow(), 'with the cancelled line').toBe(i18nT('controls.cancelled'));
    expect(savedRaw(), 'nothing is saved').toBeNull();
    expect(cellText('A_0'), 'A keeps Enter').toBe(primaryText(ROW_A, glyph('Enter')));
    expect(stackNames(), 'the frame is not popped').toEqual([...CONTROLS_STACK]);
    for (let i = 0; i < 6; i += 1) {
      tick();
      expect(stackNames(), `held frame ${i}: B routes nothing`).toEqual([...CONTROLS_STACK]);
      expect(capturing(), `held frame ${i}: no capture started`).toBe(false);
    }
    padLift(PADI.B);
    tick();
    expect(stackNames(), 'the release routes nothing').toEqual([...CONTROLS_STACK]);
    for (let i = 0; i < 20; i += 1) tick();
    expect(controlsActive(), 'a second of frames: no direction is left held').toBe('A_0');
    expect(stackNames()).toEqual([...CONTROLS_STACK]);

    padTap(PADI.A);
    expect(capturing(), 'the next pad A starts exactly one capture').toBe(true);
    tick();
    expect(capturing(), 'which waits').toBe(true);
    byId('controls-cancel-btn').click();
    expect(capturing(), 'the chip ended it').toBe(false);
    padTap(PADI.B);
    expect(stackNames(), 'pressed again, B is Back: Controls closes to the menu').toEqual([
      ...MENU_STACK,
    ]);
  }, 60_000);

  it('with B remapped (a stored pad table) only the remapped button ends a Key capture: the old index 1 waits, and the line names the new one [rb-138.1]', async () => {
    // WRONG IMPL KILLED: a hard-coded index 1 (the remapped B never leaves, the default 1 does),
    // and a B read from the default table instead of the live one.
    const stored = withPad(
      storedTable(() => {}),
      padTableWith({ B: [PADI.LS] }),
    );
    await bootWithPad({ stored });
    openControls();
    controlsMoveTo('A_0');
    padTap(PADI.A);
    expect(capturing(), 'precondition: pad A started the Key capture').toBe(true);
    expect(captureText(), 'the line names the remapped B button').toBe(
      keyPromptPadText(ROW_A, PADI.LS),
    );
    padTap(PADI.B);
    expect(capturing(), 'the old index 1 only waits').toBe(true);
    expect(stackNames(), 'and routes nothing').toEqual([...CONTROLS_STACK]);
    expect(toastNow(), 'with no outcome').toBe('');
    expect(captureText(), 'for the same line').toBe(keyPromptPadText(ROW_A, PADI.LS));
    padTap(PADI.LS);
    expect(capturing(), 'the remapped B ends it').toBe(false);
    expect(toastNow()).toBe(i18nT('controls.cancelled'));
    expect(stackNames()).toEqual([...CONTROLS_STACK]);
    expect(savedRaw(), 'the stored record is not rewritten').toBe(stored);
  }, 60_000);

  it('a pad B held in the same poll as RT ends a Key capture and opens no Bag, then and while held; a fresh RT opens the Bag [rb-138.1]', async () => {
    // WRONG IMPL KILLED: a B exit that lets the same poll's accelerator run (the Bag opens over
    // Controls), one that opens it on a later held frame, and an RT that stays dead after the exit.
    await bootWithPad();
    openControls();
    startCapture('A_0');
    padHold(PADI.B);
    padHold(PADI.RT);
    tick();
    expect(capturing(), 'B ended the capture').toBe(false);
    expect(toastNow(), 'with the cancelled line').toBe(i18nT('controls.cancelled'));
    expect(stackNames(), 'RT in the same poll opened no Bag').toEqual([...CONTROLS_STACK]);
    for (let i = 0; i < 4; i += 1) tick();
    expect(stackNames(), 'held, neither button acts').toEqual([...CONTROLS_STACK]);
    padLift(PADI.B);
    padLift(PADI.RT);
    tick();
    expect(stackNames(), 'released, nothing acts').toEqual([...CONTROLS_STACK]);
    padTap(PADI.RT);
    expect(stackNames(), 'a fresh RT opens the Bag').not.toEqual([...CONTROLS_STACK]);
  }, 60_000);

  it('a pad B pressed while focus is outside the game screen is ignored, as every pad press is: the Key capture keeps waiting; with focus back at rest the next B ends it [rb-138.1]', async () => {
    // WRONG IMPL KILLED: a B exit that skips the focus guard (a pad press while a text field outside
    // the game has focus would act on the game).
    await bootWithPad();
    openControls();
    startCapture('A_0');
    const outside = document.createElement('button');
    outside.textContent = 'outside';
    document.body.appendChild(outside);
    outside.focus();
    expect(document.activeElement, 'precondition: focus is outside').toBe(outside);
    expect(byId('game-screen').contains(outside), 'precondition: not in the game screen').toBe(
      false,
    );
    padTap(PADI.B);
    expect(capturing(), 'outside: the capture keeps waiting').toBe(true);
    expect(stackNames(), 'and nothing routes').toEqual([...CONTROLS_STACK]);
    expect(toastNow(), 'with no outcome').toBe('');
    expect(savedRaw()).toBeNull();

    outside.blur();
    document.body.focus();
    expect([document.body, null], 'precondition: focus is at rest').toContain(
      document.activeElement,
    );
    padTap(PADI.B);
    expect(capturing(), 'at rest: B ends it').toBe(false);
    expect(toastNow()).toBe(i18nT('controls.cancelled'));
    expect(stackNames()).toEqual([...CONTROLS_STACK]);
    outside.remove();
  }, 60_000);

  it('a pad B ends an EMPTY Pad cell`s capture unchanged with the cancelled toast, even held; nothing is saved, the cell stays empty and B acts as Back again only once released and pressed again [rb-138.3]', async () => {
    // WRONG IMPL KILLED: a protected refusal for B on an empty cell (the strip hint and a
    // capture that never ends), a B that is bound onto the Journal row, one that also pops Controls,
    // and a cancel that leaves the held B owing a release.
    await bootWithPad();
    openControls();
    press('KeyE'); // RB: Shortcuts
    const rowJ = accelRow('J');
    startPadCapture('J_pad', rowJ);
    padHold(PADI.B);
    tick();
    expect(capturing(), 'B ended the capture').toBe(false);
    expect(toastNow(), 'with the cancelled line').toBe(i18nT('controls.cancelled'));
    expect(controlsFeedback(), 'no refusal hint').toBe('');
    expect(savedRaw(), 'nothing is saved').toBeNull();
    expect(cellText('J_pad'), 'the cell stays empty').toBe(
      padCellText(rowJ, i18nT('controls.slot.none')),
    );
    expect(cellText('B_pad'), 'the Storage row is as it was').toBe(
      padCellText(accelRow('B'), i18nT('controls.slot.none')),
    );
    expect(stackNames(), 'the frame is not popped').toEqual([...CONTROLS_STACK]);
    for (let i = 0; i < 6; i += 1) {
      tick();
      expect(stackNames(), `held frame ${i}: B routes nothing`).toEqual([...CONTROLS_STACK]);
    }
    padLift(PADI.B);
    tick();
    expect(stackNames(), 'the release routes nothing').toEqual([...CONTROLS_STACK]);
    padTap(PADI.B);
    expect(stackNames(), 'pressed again, B is Back').toEqual([...MENU_STACK]);
  }, 60_000);

  it('with B remapped, the remapped button ends an empty Pad cell`s capture unchanged and the old index 1 binds as an ordinary free button [rb-138.3]', async () => {
    // WRONG IMPL KILLED: a hard-coded 1 on the Pad capture path, and a B read from the default
    // table.
    const stored = withPad(
      storedTable(() => {}),
      padTableWith({ B: [PADI.LS] }),
    );
    await bootWithPad({ stored });
    openControls();
    press('KeyE'); // RB: Shortcuts
    const rowJ = accelRow('J');
    startPadCapture('J_pad', rowJ);
    padTap(PADI.LS);
    expect(capturing(), 'the remapped B ended it').toBe(false);
    expect(toastNow()).toBe(i18nT('controls.cancelled'));
    expect(savedRaw(), 'nothing is saved').toBe(stored);
    startPadCapture('J_pad', rowJ);
    padTap(PADI.B); // the free old index 1
    expect(capturing(), 'the old 1 bound').toBe(false);
    expect(toastNow()).toBe(i18nT('controls.bound'));
    expect(savedPad()).toEqual(padTableWith({ B: [PADI.LS] }, { J: [PADI.B] }));
  }, 60_000);

  it('a pad B on a Pad cell that HAS a pad button swaps: X captures 1 and X is on 1, B on 2, the toast names both rows, and the frame is not popped [rb-138.4]', async () => {
    // WRONG IMPL KILLED: a B cancel that fires on every Pad cell (the swap is lost), a swap that
    // routes B (the frame pops), and a swap without its save.
    await bootWithPad();
    openControls();
    startPadCapture('X_pad', ROW_X);
    padHold(PADI.B);
    tick();
    expect(capturing(), 'B swapped and ended the capture').toBe(false);
    expect(toastNow(), 'the swap line names both rows').toBe(
      tf('controls.swapped', {
        key: padGlyph(PADI.B),
        label: rowLabel(ROW_X),
        otherKey: padGlyph(PADI.X),
        otherLabel: rowLabel(buttonRow('B')),
      }),
    );
    expect(savedPad(), 'X on 1, B on 2').toEqual(padTableWith({ X: [PADI.B], B: [PADI.X] }));
    expect(cellText('X_pad')).toBe(padCellText(ROW_X, padGlyph(PADI.B)));
    expect(cellText('B_pad')).toBe(padCellText(buttonRow('B'), padGlyph(PADI.X)));
    for (let i = 0; i < 4; i += 1) tick();
    expect(stackNames(), 'held, B routes nothing').toEqual([...CONTROLS_STACK]);
    padLift(PADI.B);
    tick();
    padTap(PADI.X);
    expect(stackNames(), 'the live B is on button 2 now: it closes Controls').toEqual([
      ...MENU_STACK,
    ]);
  }, 60_000);

  it('the waiting line of a Key cell follows the last input: the keyboard`s own line, then B`s pad button after an ignored pad press, then the keyboard`s again after a refused key [rb-138.5]', async () => {
    // WRONG IMPL KILLED: a line fixed at the capture start (the player who switches device keeps
    // the wrong line), a line that follows only presses that act, a keyboard line that names a pad
    // button.
    await bootWithPad();
    openControls();
    startCapture('A_0');
    expect(captureText(), 'keys started it: the plain line').toBe(
      `Press a key for ${rowLabel(ROW_A)}${ELLIPSIS}`,
    );
    padTap(PADI.Y);
    expect(capturing(), 'the ignored pad press left the capture waiting').toBe(true);
    expect(captureText(), 'the pad pressed last').toBe(keyPromptPadText(ROW_A, PADI.B));
    press('Tab', { key: 'Tab' });
    expect(controlsFeedback(), 'the refused key raised its hint').toBe(
      i18nT('controls.refused.reserved'),
    );
    expect(captureText(), 'the keyboard pressed last: the plain line again').toBe(
      `Press a key for ${rowLabel(ROW_A)}${ELLIPSIS}`,
    );
    padTap(PADI.Y);
    expect(captureText(), 'and the pad again').toBe(keyPromptPadText(ROW_A, PADI.B));
  }, 60_000);

  it('the waiting line of a Key cell names the remapped B button when the pad pressed last [rb-138.5]', async () => {
    // WRONG IMPL KILLED: the default 1 named for a remapped B.
    const stored = withPad(
      storedTable(() => {}),
      padTableWith({ B: [PADI.LS] }),
    );
    await bootWithPad({ stored });
    openControls();
    startCapture('A_0');
    padTap(PADI.Y);
    expect(captureText()).toBe(keyPromptPadText(ROW_A, PADI.LS));
  }, 60_000);

  it('the waiting line of a Pad cell names the button the cell shows when it has one (X: 2) and B`s button when it is empty, follows the last input both ways through an ignored key or a refused pad press, and an unchanged device leaves it [rb-138.5]', async () => {
    // WRONG IMPL KILLED: B's button named on a filled cell (pressing it would swap), the shown
    // button named on an empty one, a line fixed at the capture start, and a keyboard line that
    // names a pad button.
    await bootWithPad();
    openControls();
    controlsMoveTo('X_pad');
    padTap(PADI.A);
    expect(capturing(), 'precondition: pad A started the Pad capture').toBe(true);
    expect(captureText(), 'a filled cell: the button it shows').toBe(padPromptText(ROW_X, PADI.X));
    const e = press('KeyK');
    expect(e.defaultPrevented, 'the key is ignored, prevented').toBe(true);
    expect(capturing(), 'the capture waits').toBe(true);
    tick(); // an ignored key shows on the next frame
    expect(captureText(), 'the keyboard pressed last: the plain line').toBe(padPromptText(ROW_X));
    padTap(PADI.Guide);
    expect(capturing(), 'the refused Guide keeps it waiting').toBe(true);
    expect(controlsFeedback()).toBe(PAD_REFUSED_RESERVED);
    expect(captureText(), 'the pad pressed last').toBe(padPromptText(ROW_X, PADI.X));
    padTap(PADI.Guide);
    expect(captureText(), 'the same device again: unchanged').toBe(padPromptText(ROW_X, PADI.X));
    byId('controls-cancel-btn').click();
    expect(capturing()).toBe(false);

    press('KeyE'); // RB: Shortcuts
    const rowJ = accelRow('J');
    startPadCapture('J_pad', rowJ);
    padTap(PADI.Guide);
    expect(captureText(), 'an empty cell, the pad last: B`s button').toBe(
      padPromptText(rowJ, PADI.B),
    );
    press('Tab', { key: 'Tab' });
    tick(); // an ignored key shows on the next frame
    expect(captureText(), 'a browser-owned key switches the device').toBe(padPromptText(rowJ));
  }, 60_000);

  it('a pad press that switches the device on a Key capture announces the new waiting line once through #a11y-live, and a second pad press announces no waiting line again [rb-138.5]', async () => {
    // WRONG IMPL KILLED: a line rewritten but never spoken (a screen-reader user keeps hearing
    // the instruction of the other device), and one spoken on every pad press.
    await bootWithPad();
    openControls();
    startCapture('A_0');
    const settleLive = (): void => {
      const from = pressAt;
      for (let k = 1; k <= 30; k += 1) frame(from + k * 50);
      pressAt = from + 31 * 50;
    };
    settleLive();
    const live = watchLive();
    const line = keyPromptPadText(ROW_A, PADI.B);
    padTap(PADI.Y);
    settleLive();
    expect(
      live.filter((w) => w.includes(line)),
      'announced once',
    ).toHaveLength(1);
    padTap(PADI.Y);
    settleLive();
    expect(
      live.filter((w) => w.includes(line)),
      'not again',
    ).toHaveLength(1);
    expect(captureText()).toBe(line);
  }, 60_000);

  it('a pad B that ends a Key capture started by keys announces the cancelled line and no waiting line naming the pad; a key that binds a capture the pad started announces no plain waiting line [rb-138.5]', async () => {
    // WRONG IMPL KILLED: a waiting line refreshed and spoken for a press that ends the capture (the
    // screen reader hears an instruction for a capture that is already over).
    await bootWithPad();
    openControls();
    startCapture('A_0');
    drainLive();
    const live = watchLive();
    padHold(PADI.B);
    tick();
    padLift(PADI.B);
    tick();
    drainLive();
    expect(capturing(), 'B ended the capture').toBe(false);
    expect(
      live.filter((w) => w.includes(i18nT('controls.cancelled'))),
      'the cancelled line is spoken',
    ).not.toHaveLength(0);
    expect(
      live.filter((w) => w.includes('To leave it unchanged')),
      'no waiting line naming the pad, before or after B',
    ).toEqual([]);

    // The mirror: the pad starts a Key capture, a key binds it.
    controlsMoveTo('A_0');
    padTap(PADI.A);
    expect(capturing(), 'precondition: pad A started the Key capture').toBe(true);
    drainLive();
    const mirror = watchLive();
    press('KeyK', { key: 'k' });
    drainLive();
    expect(capturing(), 'K bound it').toBe(false);
    expect(
      mirror.filter((w) => w.includes('Press a key for')),
      'no plain waiting line is spoken for a capture the key ended',
    ).toEqual([]);
  }, 60_000);

  it('a refused Tab on a Key capture the pad started leaves the refusal hint as the last live announcement and the plain waiting line on screen [rb-138.5]', async () => {
    // WRONG IMPL KILLED: a waiting line announced after the refusal hint (the hint is replaced and
    // never heard).
    await bootWithPad();
    openControls();
    controlsMoveTo('A_0');
    padTap(PADI.A);
    expect(captureText(), 'precondition: the pad started it').toBe(keyPromptPadText(ROW_A, PADI.B));
    drainLive();
    const live = watchLive();
    press('Tab', { key: 'Tab' });
    drainLive();
    expect(live.length, 'something was announced').toBeGreaterThan(0);
    expect(live[live.length - 1], 'the last write is the refusal hint').toContain(
      i18nT('controls.refused.reserved'),
    );
    expect(captureText(), 'the keyboard pressed last: the plain line').toBe(
      `Press a key for ${rowLabel(ROW_A)}${ELLIPSIS}`,
    );
  }, 60_000);

  it('with A remapped to pad button 3, that button chooses the focused session terminal button and the default A index 0 does nothing there [rb-140.2]', async () => {
    // WRONG IMPL KILLED: a terminal that reads the pad by the default table's index 0 (the default
    // A still chooses, the remapped one does not), and one that never reads the saved pad table.
    await bootWithPad({
      stored: withPad(
        storedTable(() => undefined),
        { buttons: { A: [PADI.Y], Y: [PADI.A] }, accels: {} },
      ),
    });
    H.sessionState = 'expired';
    const expire = opts.onSessionExpired;
    if (expire === undefined) throw new Error('onSessionExpired was not wired by main.ts');
    expire();
    expect(byId('session-overlay').style.display, 'precondition: the terminal is up').toBe('block');
    expect(document.activeElement?.id, 'precondition: Retry is focused').toBe('session-retry-btn');
    tick();

    padTap(PADI.A);
    expect(H.reconnects, 'the default A index chose nothing').toBe(0);
    padTap(PADI.Y);
    expect(H.reconnects, 'the remapped button chose Retry').toBe(1);
  }, 60_000);
});

// ==========================================================================================
// Clear on a Shortcuts row unbinds its keys AND its pad button, in one save
// ==========================================================================================
//
// The Bag (accelerator I, default KeyI and pad RT) is the row the cases clear: at the world a press
// of KeyI or of RT opens the Bag (stack `world, menuView, raisingView`), and a cleared row opens
// nothing. J (KeyJ, no pad button by default) and Party (LT) are the controls that still open theirs.

const BAG_STACK: readonly string[] = ['world', 'menuView', 'raisingView'];
const RIGHT_QUOTE = String.fromCharCode(0x2019);
const ROW_BAG = accelRow('I');

/** RB from the Buttons tab: the Shortcuts tab (a no-op when it is already shown). */
function toShortcuts(): void {
  if (byId('controls-tab-shortcuts').getAttribute('aria-selected') !== 'true') press('KeyE');
  expect(
    byId('controls-tab-shortcuts').getAttribute('aria-selected'),
    'precondition: Shortcuts shows',
  ).toBe('true');
}

/** Start until nothing is open but the world. */
function toWorld(): void {
  for (let i = 0; i < 5 && stackNames().length > 1; i += 1) press('Escape');
  expect(stackNames(), 'precondition: back at the world').toEqual(['world']);
}

/** Open Controls on the Shortcuts tab, the cursor on `cell`, and press A there. */
function pressOnShortcut(cell: string): void {
  openControls();
  toShortcuts();
  controlsMoveTo(cell);
  press('Enter');
}

describe('main.ts Clear on a Shortcuts row clears its keys and its pad button (runtime)', {
  sequential: true,
}, () => {
  afterEach(() => {
    teardown();
  });

  it('Clear on the Bag saves both tables in ONE write with every other row at its default, toasts the no-key-and-no-pad-button line, empties the Primary, Alt and Pad cells, and at the world neither KeyI nor pad RT opens anything while J and LT still open theirs; a reload over that storage keeps both unbound [rb-141.1] [rb-141.2] [rb-141.3]', async () => {
    // WRONG IMPL KILLED: a Clear that empties only the keys (RT still opens the Bag), one that
    // saves the keys and the pad table in two writes, one that empties the wrong row or every row
    // (J and LT are the controls), a toast that still says only "no key", a Pad cell that keeps
    // showing RT, a pad table that is applied live but not saved (RT is back after a reload), an
    // F9 line that claims a pad button F9 never had, and an F9 Clear that rewrites the pad table.
    await bootWithPad();
    const storage = throwingStorage(STORAGE_KEY, {});
    pressOnShortcut('I_clear');
    expect(capturing(), 'Clear starts no capture').toBe(false);
    expect(storage.writes, 'exactly one write of mr.controls').toHaveLength(1);
    expect(savedTable(), 'the keys: the Bag empty, every other row at its default').toEqual(
      tableWith({}, { I: [] }),
    );
    expect(savedPad(), 'the pad table: the Bag empty, every other row at its default').toEqual(
      padTableWith({}, { I: [] }),
    );
    expect(toastNow(), 'the line says no key and no pad button').toBe(
      `${rowLabel(ROW_BAG)} has no key and no pad button now.`,
    );
    expect(toastNow()).toBe(tf('controls.clearedPad', { label: rowLabel(ROW_BAG) }));
    expect(controlsFeedback(), 'and the strip stays empty').toBe('');
    expect(cellText('I_0'), 'Primary is empty').toBe(primaryText(ROW_BAG, keycapOf(undefined)));
    expect(cellText('I_1'), 'Alt is empty').toBe(altText(ROW_BAG, keycapOf(undefined)));
    expect(cellText('I_pad'), 'Pad is empty').toBe(padCellText(ROW_BAG, keycapOf(undefined)));
    expect(cellText('V_pad'), 'Party keeps its pad button').toBe(
      padCellText(accelRow('V'), padGlyph(PADI.LT)),
    );

    toWorld();
    const i = press('KeyI');
    expect(i.defaultPrevented, 'the cleared key is not consumed').toBe(false);
    expect(stackNames(), 'KeyI opens no Bag').toEqual(['world']);
    padTap(PADI.RT);
    expect(stackNames(), 'pad RT opens no Bag').toEqual(['world']);
    press('KeyJ');
    expect(stackNames(), 'control: J opens the Journal').toEqual([
      'world',
      'menuView',
      'questLogView',
    ]);
    toWorld();
    padTap(PADI.LT);
    expect(stackNames(), 'control: LT opens Party').toEqual(['world', 'menuView', 'boxView']);
    toWorld();

    teardown({ keepStorage: true });
    await bootWithPad({ keepStorage: true });
    press('KeyI');
    expect(stackNames(), 'after a reload KeyI still opens nothing').toEqual(['world']);
    padTap(PADI.RT);
    expect(stackNames(), 'and pad RT still opens nothing').toEqual(['world']);
    press('KeyJ');
    expect(stackNames(), 'control: the reload reads the table, J still opens').toEqual([
      'world',
      'menuView',
      'questLogView',
    ]);
    toWorld();

    // F9 has no pad button: its Clear says only "no key" and leaves the pad table as it was.
    pressOnShortcut('F9_clear');
    expect(toastNow(), 'F9 says the no-key line').toBe(
      tf('controls.cleared', { label: rowLabel(accelRow('F9')) }),
    );
    expect(toastNow()).toBe(`${rowLabel(accelRow('F9'))} has no key now.`);
    expect(savedTable(), 'the F9 keys are gone beside the Bag').toEqual(
      tableWith({}, { I: [], F9: [] }),
    );
    expect(savedPad(), 'the pad table is exactly as it was').toEqual(padTableWith({}, { I: [] }));
  }, 60_000);

  it('a cleared Bag opens nothing until it is bound again: a key capture on its Primary cell and a pad capture on its Pad cell each open the Bag again, and after a second Clear Reset all restores both KeyI and RT [rb-141.2]', async () => {
    // WRONG IMPL KILLED: a Clear that leaves a ghost binding behind that blocks the rebind, a
    // rebind that cannot take the freed key or pad button, one that revives the other half as well,
    // and a Reset all that restores the keys but not the pad table (or the reverse).
    await bootWithPad();
    pressOnShortcut('I_clear');
    toWorld();
    press('KeyI');
    expect(stackNames(), 'precondition: KeyI is unbound').toEqual(['world']);
    padTap(PADI.RT);
    expect(stackNames(), 'precondition: RT is unbound').toEqual(['world']);

    openControls();
    toShortcuts();
    startCapture('I_0');
    press('KeyK', { key: 'k' });
    expect(capturing(), 'K bound and ended the capture').toBe(false);
    toWorld();
    press('KeyK', { key: 'k' });
    expect(stackNames(), 'bound again: K opens the Bag').toEqual([...BAG_STACK]);
    toWorld();
    press('KeyI');
    expect(stackNames(), 'the old key stays unbound').toEqual(['world']);
    padTap(PADI.RT);
    expect(stackNames(), 'the key rebind leaves RT dead').toEqual(['world']);

    openControls();
    toShortcuts();
    startPadCapture('I_pad', ROW_BAG);
    padTap(PADI.RT);
    expect(capturing(), 'RT bound and ended the capture').toBe(false);
    expect(cellText('I_pad'), 'the Pad cell shows RT again').toBe(
      padCellText(ROW_BAG, padGlyph(PADI.RT)),
    );
    toWorld();
    padTap(PADI.RT);
    expect(stackNames(), 'bound again: RT opens the Bag').toEqual([...BAG_STACK]);
    toWorld();
    press('KeyK', { key: 'k' });
    expect(stackNames(), 'the rebound key still opens the Bag').toEqual([...BAG_STACK]);
    toWorld();

    pressOnShortcut('I_clear');
    toWorld();
    press('KeyK', { key: 'k' });
    expect(stackNames(), 'cleared again: K opens nothing').toEqual(['world']);
    padTap(PADI.RT);
    expect(stackNames(), 'cleared again: RT opens nothing').toEqual(['world']);

    openControls();
    toShortcuts();
    controlsMoveTo('reset');
    press('Enter'); // A: Reset all asks
    expect(sheetActive(), 'the confirm opens on No').toBe('no');
    press('ArrowUp');
    press('Enter'); // A on Yes
    expect(toastNow(), 'the reset line').toBe(i18nT('controls.reset.done'));
    expect(savedPad(), 'the pad table is back to its defaults').toEqual(padTableWith({}));
    expect(savedTable(), 'and the keys').toEqual(tableWith({}));
    toWorld();
    press('KeyI');
    expect(stackNames(), 'Reset all: KeyI opens the Bag').toEqual([...BAG_STACK]);
    toWorld();
    padTap(PADI.RT);
    expect(stackNames(), 'Reset all: RT opens the Bag').toEqual([...BAG_STACK]);
  }, 60_000);

  it('in French the Clear toast says the row has no key and no pad button [rb-141.3]', async () => {
    // WRONG IMPL KILLED: a French line left as the English text or as the old "no key" copy, one
    // naming no row, and an ASCII apostrophe where the catalog writes U+2019.
    await bootWithPad();
    const i18n = await import('./ui/i18n/resolver');
    const model = await import('./ui/controlsModel');
    openControls();
    toShortcuts();
    controlsMoveTo('I_clear');
    i18n.setLocale('fr');
    try {
      press('Enter');
      expect(toastNow()).toBe(
        `${model.rowLabel(ROW_BAG)} n${RIGHT_QUOTE}a plus ni touche ni bouton de manette.`,
      );
    } finally {
      i18n.setLocale('en');
    }
  }, 60_000);

  it('when the storage refuses the save, Clear still applies both tables (KeyI and RT open nothing), attempts exactly one write, and the toast is the cleared line, a space and the save-failed suffix [rb-141.4]', async () => {
    // WRONG IMPL KILLED: a Clear applied only when the save succeeds (a full storage leaves the Bag
    // live), one that applies the keys but not the pad table, a retry that writes twice, a failed
    // save reported as a success, and a failure line that replaces the cleared line.
    await bootWithPad();
    const storage = throwingStorage(STORAGE_KEY, { set: true });
    pressOnShortcut('I_clear');
    expect(storage.writes, 'one write was attempted').toHaveLength(1);
    expect(storage.real.getItem(STORAGE_KEY), 'nothing reached storage').toBeNull();
    expect(toastNow(), 'the cleared line, a space, the suffix').toBe(
      `${tf('controls.clearedPad', { label: rowLabel(ROW_BAG) })} ${i18nT('controls.saveFailed')}`,
    );
    expect(cellText('I_0'), 'Primary is empty').toBe(primaryText(ROW_BAG, keycapOf(undefined)));
    expect(cellText('I_pad'), 'Pad is empty').toBe(padCellText(ROW_BAG, keycapOf(undefined)));
    toWorld();
    press('KeyI');
    expect(stackNames(), 'KeyI opens nothing').toEqual(['world']);
    padTap(PADI.RT);
    expect(stackNames(), 'RT opens nothing').toEqual(['world']);
    press('KeyJ');
    expect(stackNames(), 'control: J opens the Journal').toEqual([
      'world',
      'menuView',
      'questLogView',
    ]);
  }, 60_000);
});
