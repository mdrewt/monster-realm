// @vitest-environment happy-dom
// ui/menuView.test.ts — ctl-5 (CTL5.1, CTL5.4): the THIN main-menu DOM shell.
//
// The view now only paints a view model from `screens/mainMenuScreen.ts` through the ctl-4 kit
// (`createFrame` side panel, `renderNav`, `renderFeedback`) and forwards ONE input:
// `onInput({ kind: 'pick', key })` from a delegated click. It owns no key handling (the router
// drives the menu), no hover and no markup parsing. Contract pinned here:
//
//   new MenuView({ onInput })      resolves #menu-overlay, #menu-rows, #menu-heading and
//                                  #menu-back-hint (throws on a missing one); builds a `side`
//                                  frame inside #menu-overlay (right-hand panel, margin-left auto)
//                                  and moves #menu-rows into its body; hides the old heading and
//                                  back hint. Constructing again over the same markup REUSES the
//                                  frame (plan A9).
//   render(vm)                     title + breadcrumb, nav rows (ids `{frameId}-root-{key}`),
//                                  feedback line.
//   show() / hide()                edge-guarded openOverlayA11y('menuView') / unguarded close.
//   setCovered(b)                  visibility hidden while a child screen is above (plan A1).
//
// RETIRED TEST IDS -> reason -> survivor:
//   MV-RENDER-01/02/03/04/05      the old `{heading, rows, backHint}` view model with `data-menu-*`
//                                 rows and `${glyph} — ${title}` text is deleted; survivors:
//                                 CTL5-1-SIDE-PANEL, MV-RENDER-REPLACES, MV-A11Y-OPTION-01.
//   MV-RENDER-06                  survives as MV-RENDER-XSS (labels are literal text; A11).
//   MV-INPUT-01/02/03/04/05       `{kind:'click', index}` / `{kind:'hover'}` and the disabled-row
//                                 emission are deleted (no hover, no disabled entries, picks carry
//                                 the nav KEY); survivors: MV-INPUT-PICK (one delegated click,
//                                 survives re-render, ignores the list's own padding, no hover).
//   MV-OPENS-WITH-NO-LAUNCHER-IN-DOM  survives as MV-OPENS-WITH-NO-LAUNCHER (new view model).
//   MV-NO-INNERHTML (source scan) forbidden check shape; its property survives as the behaviour
//                                 test MV-RENDER-XSS (a label and a title containing markup render
//                                 as literal text, no elements injected).
//   MV-A11Y-LISTBOX-01            the role is now written by the kit on render, not by the
//                                 constructor; survivor: MV-A11Y-LISTBOX (role + IDREF to the
//                                 frame title after render).
//   MV-A11Y-OPTION-01             survives as MV-A11Y-OPTION-01 (roles, aria-selected, no tabindex
//                                 on a row); the non-bubbling per-row keydown probe moves to
//                                 MV-NO-KEYDOWN.
//   MV-A11Y-OPTIONID-01, MV-A11Y-ACTIVEDESC-01/02, MV-A11Y-ACTIVEDESC-LEVEL-01
//                                 the `menu-option-<level>-<index>` ids are replaced by the kit's
//                                 `{frame}-root-{key}` ids; survivor: MV-A11Y-ACTIVEDESC (tracks the
//                                 cursor, resolves to a live option, changes value when the level
//                                 changes: the P1 defect's property).
//   MV-A11Y-OPEN-ARIA-01, -OPEN-FOCUS-01, -CLOSE-FOCUS-01, -CLOSE-UNGUARDED-01,
//   MV-A11Y-VISIBLE-READS-DOM-01, -REOPEN-EDGE-01
//                                 unchanged contract (show/hide keep the edge-guarded open and the
//                                 unguarded close); kept under the same ids with the new view model.
//   MV-KEYNAV-OWNS-01 / MV-KEYNAV-BUBBLES-01 / MV-KEYNAV-HIDDEN-01 / MV-KEYNAV-EFFECT-INERT-01
//                                 none: the old keydown/hover/glyph contract is deleted by CTL5.2
//                                 (the router is the only key driver; `menuStep` is gone).
//                                 MV-KEYNAV-BUBBLES-01's "the view consumes nothing" half survives
//                                 as MV-NO-KEYDOWN.
//   MV-KEYDOWN-PAIRED-SOURCE, MV-SOURCE-SSOT-01, MV-NO-FOCUS-CALL
//                                 source-text scans (forbidden check shape) of a keydown listener,
//                                 `menuKeyInput(` and `.focus(` that no longer exist; the
//                                 behaviours survive as MV-NO-KEYDOWN, MV-A11Y-LISTBOX (IDREF read
//                                 off the live title) and MV-A11Y-OPEN-FOCUS-01 / -REOPEN-EDGE-01
//                                 (focus moves only through overlayA11y).
//   MV-VIS-01/02/03, MV-CTOR-01..05
//                                 survive unchanged in intent (MV-VIS-03 now also keeps the frame).
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stripComments } from '../../test-util/stripComments';
import { PointerSource } from '../input/pointerSource';
import { t } from './a11yCopy';
import { MENU_ENTRIES } from './menuModel';
import { MenuView } from './menuView';
import { EMPTY_NAV_MEMORY, list, navInit } from './nav';
import { closeOverlayA11y, openOverlayA11y } from './overlayA11y';
import { OVERLAY_A11Y, OVERLAY_IDS, type OverlayId } from './overlayRegistry';
import { mainMenuStep, menuViewModel, openMainMenu } from './screens/mainMenuScreen';

// MECHANISM oracle: records every call AND calls through to the real implementation.
vi.mock('./overlayA11y', { spy: true });

type Vm = ReturnType<typeof menuViewModel>;

const OVERLAY_ID = 'menu-overlay';
const OUTSIDE_SENTINEL_ID = 'ctl5-outside-sentinel';

const rootVm = (): Vm => menuViewModel(openMainMenu(EMPTY_NAV_MEMORY));
// uif-15b (UIF15B.1, named intentional change): Social is a root leaf now, so the sub-list these
// fixtures render is Profile (three rows: name, account, privacy), frame id 'menuProfile'.
// Was: the Social sub-list (trades, challenges, rankings) under 'menuSocial'.
// uif-16b (UIF16B.1, named intentional change): Profile is a root leaf too, so the sub-list these
// fixtures render was Options, the only group left (two rows: help, controls).
// uif-15c (named intentional change, UIF15C.1): Options is gone, so NO real view model has a
// sub-list, a breadcrumb or a second frame id any more. The view's crumb / own-ids / title-follows-
// the-frame path is still the view's contract (MenuViewModel is unchanged), so these fixtures
// render a HAND-BUILT two-row view model under a made-up frame id 'menuSub' with a 'Menu'
// breadcrumb. Was: `mainMenuPick(open, 'options').state` under 'menuOptions'. The fixture names
// keep `profile` only where renaming them would touch every case.
const subVm = (): Vm => {
  const layout = list([
    { key: 'help', enabled: true },
    { key: 'controls', enabled: true },
  ]);
  return {
    frameId: 'menuSub',
    title: 'Sub-list',
    crumbs: ['Menu'],
    layout,
    nav: navInit(layout, undefined),
    labels: { help: 'How to Play', controls: 'Controls' },
    feedback: { kind: 'none' },
  };
};
const profileVm = (): Vm => subVm();

const ROOT_KEYS = MENU_ENTRIES.map((e) => e.key);
// uif-15c (named intentional change, UIF15C.1): Options is replaced by How to Play + Controls.
// Was: [..., 'Profile', 'Options', 'Close'].
const ROOT_LABELS = [
  'Monsters',
  'Inventory',
  'Journal',
  'Social',
  'Profile',
  'How to Play',
  'Controls',
  'Close',
];

/** ONE REAL macrotask boundary (the deferred focus is a real `setTimeout(0)`). */
async function flushMacrotask(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

function teardown(): void {
  // ctl-7a: `help-hint` is retired from index.html; the fixture sentinels are the hint-bar chips.
  for (const id of [
    OVERLAY_ID,
    'menu-launcher',
    'chip-start',
    'chip-select',
    OUTSIDE_SENTINEL_ID,
  ]) {
    document.getElementById(id)?.remove();
  }
}

/** Mount the shell the way client/index.html ships it. `omit` drops one child for the throw paths. */
function mountMenuOverlay(omit?: 'menu-heading' | 'menu-rows' | 'menu-back-hint'): HTMLElement {
  teardown();
  const overlay = document.createElement('div');
  overlay.id = OVERLAY_ID;
  overlay.style.display = 'none';
  // Sentinels: show()/hide()/setCovered() must not clobber unrelated inline styles.
  overlay.style.zIndex = '100';
  overlay.setAttribute('role', 'dialog');
  overlay.setAttribute('aria-modal', 'true');
  if (omit !== 'menu-heading') {
    const heading = document.createElement('div');
    heading.id = 'menu-heading';
    overlay.appendChild(heading);
  }
  if (omit !== 'menu-rows') {
    const rows = document.createElement('ul');
    rows.id = 'menu-rows';
    rows.setAttribute('tabindex', '0');
    overlay.appendChild(rows);
  }
  if (omit !== 'menu-back-hint') {
    const hint = document.createElement('div');
    hint.id = 'menu-back-hint';
    overlay.appendChild(hint);
  }
  document.body.appendChild(overlay);
  return overlay;
}

beforeEach(async () => {
  for (const id of OVERLAY_IDS) closeOverlayA11y(id, null);
  await flushMacrotask();
  document.body.replaceChildren();
  vi.clearAllMocks();
});

afterEach(async () => {
  for (const id of OVERLAY_IDS) closeOverlayA11y(id, null);
  await flushMacrotask();
});

const rowsEl = (): HTMLElement => document.getElementById('menu-rows') as HTMLElement;
const optionEls = (): HTMLElement[] =>
  Array.from(rowsEl().querySelectorAll<HTMLElement>('[role="option"]'));
const frameEl = (): HTMLElement => document.querySelector('.mr-frame') as HTMLElement;
const titleEl = (): HTMLElement => frameEl().querySelector('.mr-frame-title') as HTMLElement;
const crumbTexts = (): string[] =>
  Array.from(frameEl().querySelectorAll('.mr-frame-crumb')).map((c) => c.textContent ?? '');
const feedbackEl = (): HTMLElement => frameEl().querySelector('.mr-frame-feedback') as HTMLElement;

function newView(): { view: MenuView; onInput: ReturnType<typeof vi.fn> } {
  const onInput = vi.fn();
  return { view: new MenuView({ onInput }), onInput };
}

// ===========================================================================
// construction
// ===========================================================================

describe('MenuView — construction', () => {
  afterEach(() => {
    teardown();
  });

  it('MV-CTOR-01: throws when #menu-overlay is absent', () => {
    // WRONG IMPL KILLED: a shell that stores a null overlay and fails later from a window listener.
    teardown();
    expect(() => new MenuView({ onInput: vi.fn() })).toThrow();
  });

  it('MV-CTOR-02: throws when #menu-heading is absent', () => {
    mountMenuOverlay('menu-heading');
    expect(() => new MenuView({ onInput: vi.fn() })).toThrow();
  });

  it('MV-CTOR-03: throws when #menu-rows is absent', () => {
    mountMenuOverlay('menu-rows');
    expect(() => new MenuView({ onInput: vi.fn() })).toThrow();
  });

  it('MV-CTOR-04: throws when #menu-back-hint is absent', () => {
    mountMenuOverlay('menu-back-hint');
    expect(() => new MenuView({ onInput: vi.fn() })).toThrow();
  });

  it('MV-CTOR-05: MenuView takes exactly one (callbacks) parameter', () => {
    // WRONG IMPL KILLED: a shell that wires its own store or main.ts imports for input handling.
    expect(MenuView.length).toBe(1);
  });

  it('CTL5-1-SIDE-PANEL: the menu is one `side` frame in the overlay holding the nav list, titled Menu with no breadcrumb, listing every entry; a view model with a breadcrumb renders under it with its own ids; the old heading and back hint are hidden', () => {
    // WRONG IMPL KILLED: a menu still painted as the full-screen bare list (no frame, no title
    // bar), a frame of another size, a frame that is not pushed to the right-hand side, the nav
    // container left outside the frame body (the registry anchor must stay the single tab stop),
    // the English back-hint and heading elements still visible (B11), a root list that misses
    // Close or is out of order, a sub-list without the Menu breadcrumb, nav ids shared across
    // levels, and a title that does not follow the level.
    const overlay = mountMenuOverlay();
    const heading = document.getElementById('menu-heading') as HTMLElement;
    const hint = document.getElementById('menu-back-hint') as HTMLElement;
    const { view } = newView();

    const frames = overlay.querySelectorAll('.mr-frame');
    expect(frames.length, 'exactly one frame').toBe(1);
    const frame = frames[0] as HTMLElement;
    expect(frame.parentElement, 'inside the overlay').toBe(overlay);
    expect(frame.classList.contains('mr-frame--side'), 'the side-panel size').toBe(true);
    expect(frame.dataset.size).toBe('side');
    expect(frame.style.marginLeft, 'pushed to the right-hand side').toBe('auto');
    expect(frame.querySelector('.mr-frame-body'), 'the frame has a body').not.toBeNull();
    expect(rowsEl().parentElement, 'the nav container lives in the frame body').toBe(
      frame.querySelector('.mr-frame-body'),
    );
    expect(heading.hasAttribute('hidden'), 'the old heading is hidden').toBe(true);
    expect(hint.hasAttribute('hidden'), 'the old back hint is hidden').toBe(true);

    view.render(rootVm());
    expect(titleEl().textContent).toBe('Menu');
    expect(titleEl().id).toBe('menu-title');
    expect(crumbTexts(), 'no breadcrumb at the root').toEqual([]);
    expect(optionEls().map((o) => o.id)).toEqual(ROOT_KEYS.map((k) => `menu-root-${k}`));
    expect(optionEls().map((o) => o.textContent)).toEqual(ROOT_LABELS);
    expect(rowsEl().getAttribute('aria-activedescendant')).toBe('menu-root-monsters');

    // uif-15c (named intentional change): the fixture is the hand-built subVm. Was: Options
    // ('Options', 'menuOptions-root-help', 'How to play').
    view.render(profileVm());
    expect(titleEl().textContent, 'the title follows the view model').toBe('Sub-list');
    expect(crumbTexts(), 'breadcrumb Menu then the title').toEqual(['Menu']);
    expect(optionEls().map((o) => o.id)).toEqual(['menuSub-root-help', 'menuSub-root-controls']);
    expect(optionEls().map((o) => o.textContent)).toEqual(['How to Play', 'Controls']);
    expect(overlay.querySelectorAll('.mr-frame').length, 'still one frame').toBe(1);
  });

  it('constructing a second view over the same shared markup reuses the frame instead of building another (plan A9)', () => {
    // WRONG IMPL KILLED: a constructor that always builds a frame (the wiring tests construct the
    // view repeatedly over one shared shell, so a second frame would appear and #menu-rows would
    // be moved into it, leaving the first frame empty).
    const overlay = mountMenuOverlay();
    newView();
    const second = newView();
    expect(overlay.querySelectorAll('.mr-frame').length, 'one frame after two constructions').toBe(
      1,
    );
    second.view.render(rootVm());
    expect(rowsEl().closest('.mr-frame')).toBe(frameEl());
    expect(titleEl().textContent).toBe('Menu');
    expect(optionEls().length).toBe(ROOT_KEYS.length);
  });

  it('UIF15C.1 the real root paints exactly the root entries as [id^="menu-root-"] rows in order, Close last, and no id, key or label names Options', () => {
    // WRONG IMPL KILLED: an Options row kept beside How to Play / Controls (an extra row, or an
    // 'Options' label); help / controls painted under a second frame id (a 'menuOptions-*' id);
    // Close not last; a root entry left unpainted.
    mountMenuOverlay();
    const { view } = newView();
    view.render(rootVm());
    const rows = Array.from(document.querySelectorAll<HTMLElement>('[id^="menu-root-"]'));
    expect(rows.map((r) => r.id)).toEqual(ROOT_KEYS.map((k) => `menu-root-${k}`));
    expect(rows.length, 'every root row is painted').toBe(ROOT_KEYS.length);
    expect(rows[rows.length - 1]?.id, 'Close is last').toBe('menu-root-close');
    expect(rows.map((r) => r.textContent)).toEqual(ROOT_LABELS);
    for (const el of Array.from(document.querySelectorAll<HTMLElement>('[id]'))) {
      expect(/options/i.test(el.id), `no id names options: ${el.id}`).toBe(false);
    }
    for (const el of rows) {
      expect(/options/i.test(el.dataset.navKey ?? ''), `no nav key names options`).toBe(false);
      expect(/options/i.test(el.textContent ?? ''), `no label names Options`).toBe(false);
    }
    expect(rowsEl().getAttribute('aria-activedescendant')).toBe('menu-root-monsters');
  });
});

// ===========================================================================
// uif-5 (UIF5.4): the wheel over the real menu, through the REAL PointerSource
// ===========================================================================

describe('MenuView — uif-5 wheel', () => {
  /** The menu overlay inside a #game-screen with a real PointerSource at the top frame. */
  function mountWithPointer(): { press: ReturnType<typeof vi.fn>; view: MenuView } {
    const overlay = mountMenuOverlay();
    const screen = document.createElement('div');
    screen.id = 'game-screen';
    document.body.appendChild(screen);
    screen.appendChild(overlay);
    const { view } = newView();
    view.show();
    view.render(rootVm());
    const press = vi.fn();
    new PointerSource(
      screen,
      () => null,
      {
        top: () => 'frame',
        press,
        capturing: () => false,
        cancelCapture: () => undefined,
      },
      { now: () => 0, setTimeout: () => 0, clearTimeout: () => undefined },
    );
    return { press, view };
  }

  const wheelOn = (el: Element, deltaY: number): WheelEvent => {
    const e = new WheelEvent('wheel', { deltaY, deltaMode: 0, bubbles: true, cancelable: true });
    el.dispatchEvent(e);
    return e;
  };

  it('UIF5.4 MENU-WHEEL-ROWS: a wheel over the menu rows (#menu-rows is data-pointer-own, which owns clicks only) is prevented and presses Down per notch, Up for a negative delta', () => {
    // WRONG IMPL KILLED: a wheel that honors data-pointer-own (the menu, the most used list, could
    // not be wheeled); a wheel that presses nothing or does not prevent the page scroll.
    const { press } = mountWithPointer();
    expect(rowsEl().hasAttribute('data-pointer-own')).toBe(true);
    const down = wheelOn(optionEls()[2] as HTMLElement, 100);
    expect(down.defaultPrevented).toBe(true);
    expect(press.mock.calls).toEqual([['Down']]);
    expect(wheelOn(rowsEl(), -100).defaultPrevented).toBe(true);
    expect(press.mock.calls).toEqual([['Down'], ['Up']]);
  });

  it('UIF5.4 MENU-WHEEL-NON-ROWS: a wheel over a part of the menu frame that holds no nav rows (the title) is not prevented and presses nothing', () => {
    // WRONG IMPL KILLED: a wheel hijacked over prose-like regions of a frame. (Help's Introduction
    // and Journal prose views are not reachable from this file's fixtures; the frame title is the
    // nearest no-rows region of the real menu.)
    const { press } = mountWithPointer();
    const e = wheelOn(titleEl(), 300);
    expect(e.defaultPrevented).toBe(false);
    expect(press).not.toHaveBeenCalled();
  });
});

// ===========================================================================
// visibility and the covered state
// ===========================================================================

describe('MenuView — visibility', () => {
  beforeEach(() => {
    mountMenuOverlay();
  });

  afterEach(() => {
    teardown();
  });

  it('MV-VIS-01: visible is false at construction', () => {
    // WRONG IMPL KILLED: a shell that shows itself in the constructor (it would occlude the
    // world from the first frame, before the player has even joined).
    expect(newView().view.visible).toBe(false);
  });

  it('MV-VIS-02: show() then hide() flips `visible` and writes ONLY style.display', () => {
    // WRONG IMPL KILLED: a no-op show/hide, a `visible` getter that does not read the DOM, and a
    // write of the whole style attribute (which would drop the overlay's inline z-index).
    const { view } = newView();
    const overlay = document.getElementById(OVERLAY_ID) as HTMLElement;
    view.show();
    expect(view.visible).toBe(true);
    expect(overlay.style.display).not.toBe('none');
    expect(overlay.style.zIndex, 'show() must not clobber the other inline styles').toBe('100');
    view.hide();
    expect(view.visible).toBe(false);
    expect(overlay.style.display).toBe('none');
    expect(overlay.style.zIndex, 'hide() must not clobber the other inline styles').toBe('100');
  });

  it('MV-VIS-03: hide() keeps the frame, the nav list and its rows — a later render still paints', () => {
    // WRONG IMPL KILLED: a hide() that empties or rebuilds the overlay, so a later render() would
    // write into detached nodes and paint nothing, forever.
    const { view } = newView();
    view.show();
    view.render(rootVm());
    view.hide();
    expect(document.querySelectorAll('.mr-frame').length).toBe(1);
    expect(rowsEl().closest('.mr-frame')).toBe(frameEl());
    expect(optionEls().length).toBe(ROOT_KEYS.length);
    view.render(profileVm());
    // uif-16b (named intentional change): 3 -> 2, the sub-list fixture (help, controls).
    expect(optionEls().length, 'a render after hide still paints').toBe(2);
  });

  it('setCovered hides the overlay without un-showing it: visibility hidden while a child screen is above, restored after, and no other inline style is touched (plan A1)', () => {
    // WRONG IMPL KILLED: a z-index based cover (an in-flow child shell would still paint under the
    // fixed menu), a cover that flips display (the menu would read as closed and the stack mirror
    // would pop it), a cover that is not undone, and one that overwrites the z-index sentinel.
    const { view } = newView();
    const overlay = document.getElementById(OVERLAY_ID) as HTMLElement;
    view.show();
    view.render(rootVm());

    view.setCovered(true);
    expect(overlay.style.visibility).toBe('hidden');
    expect(view.visible, 'covered is not closed').toBe(true);
    expect(overlay.style.display).not.toBe('none');
    expect(overlay.style.zIndex).toBe('100');
    view.setCovered(true);
    expect(overlay.style.visibility, 'covering twice stays covered').toBe('hidden');

    view.setCovered(false);
    expect(overlay.style.visibility, 'uncovering restores it').toBe('');
    expect(view.visible).toBe(true);
    expect(overlay.style.zIndex).toBe('100');
  });
});

// ===========================================================================
// render
// ===========================================================================

describe('MenuView — render', () => {
  beforeEach(() => {
    mountMenuOverlay();
  });

  afterEach(() => {
    teardown();
  });

  it('MV-RENDER-REPLACES: a re-render replaces the rows of the previous level — no stale rows, no growth', () => {
    // WRONG IMPL KILLED: an append-instead-of-replace list (every cursor move would grow it), and
    // a sub-list that leaves the root's rows behind.
    const { view } = newView();
    view.render(rootVm());
    expect(optionEls().length, 'the root paints every row').toBe(ROOT_KEYS.length);
    view.render(profileVm());
    // uif-16b (named intentional change): the sub-list fixture; 3 -> 2 rows.
    expect(optionEls().map((o) => o.dataset.navKey)).toEqual(['help', 'controls']);
    expect(rowsEl().children.length, 'no stale node survives').toBe(2);
    view.render(rootVm());
    expect(rowsEl().children.length).toBe(ROOT_KEYS.length);
    view.render(rootVm());
    expect(rowsEl().children.length, 'the same render twice does not grow it').toBe(
      ROOT_KEYS.length,
    );
  });

  it('UIF15A.1 the root rows paint Monsters, Inventory, Journal, Social, Profile, How to Play, Controls, Close with the unchanged nav keys, and Inventaire / Fermer in fr', async () => {
    // uif-15c (named intentional change, UIF15C.1): Options -> How to Play + Controls; fr 'Options'
    // -> 'Comment jouer' + 'Commandes'. Was: [..., 'Profile', 'Options', 'Close'].
    // WRONG IMPL KILLED: a painted row still reading Bag / Sac; a relabel that changes the nav key
    // or row order (the Inventory row keeps id menu-root-bag).
    const { view } = newView();
    view.render(rootVm());
    expect(optionEls().map((o) => o.textContent)).toEqual([
      'Monsters',
      'Inventory',
      'Journal',
      'Social',
      'Profile',
      'How to Play',
      'Controls',
      'Close',
    ]);
    expect(optionEls().map((o) => o.dataset.navKey)).toEqual(ROOT_KEYS);
    const { setLocale } = await import('./i18n/resolver');
    setLocale('fr');
    try {
      view.render(rootVm());
      expect(optionEls().map((o) => o.textContent)).toEqual([
        'Monstres',
        'Inventaire',
        'Journal',
        'Social',
        'Profil',
        'Comment jouer',
        'Commandes',
        'Fermer',
      ]);
    } finally {
      setLocale('en');
    }
  });

  it('MV-RENDER-XSS: a label or a title containing markup renders as literal text — no element is injected (ADR-0135)', () => {
    // WRONG IMPL KILLED: `innerHTML` (or any markup-parsing sink) for a label or the title; the
    // old source scan's property, as a behaviour. Catalog text is static today, but a later
    // entry may interpolate a player-controlled name.
    const { view } = newView();
    const malicious = '<b>bold</b><img src=x onerror=alert(1)><script>bad()</script>';
    const vm = rootVm();
    view.render({
      ...vm,
      title: '<i>title</i>',
      labels: { ...vm.labels, monsters: malicious },
    });
    const overlay = document.getElementById(OVERLAY_ID) as HTMLElement;
    for (const tag of ['b', 'i', 'img', 'script']) {
      expect(overlay.querySelector(tag), `no <${tag}> was injected`).toBeNull();
    }
    expect((document.getElementById('menu-root-monsters') as HTMLElement).textContent).toBe(
      malicious,
    );
    expect(titleEl().textContent).toBe('<i>title</i>');
  });

  it('MV-A11Y-LISTBOX: after a render #menu-rows is a listbox named by the frame title element (IDREF read off the live title), and the name follows the level', () => {
    // WRONG IMPL KILLED: a list with no role, an aria-label with a frozen literal (the name would
    // say Menu inside Social), an IDREF that dangles (a hard-coded id for an element that is not
    // the title), and a container that is not the single tab stop.
    const { view } = newView();
    view.render(rootVm());
    const rows = rowsEl();
    expect(rows.getAttribute('role')).toBe('listbox');
    expect(rows.getAttribute('tabindex'), 'the container is the one tab stop').toBe('0');
    const labelledBy = rows.getAttribute('aria-labelledby');
    expect(labelledBy, 'named by IDREF').not.toBeNull();
    expect(document.getElementById(labelledBy ?? ''), 'resolves to the live title').toBe(titleEl());
    expect(titleEl().textContent).toBe('Menu');

    view.render(profileVm());
    expect(
      document.getElementById(rows.getAttribute('aria-labelledby') ?? ''),
      'still the live title, now naming the sub-list',
    ).toBe(titleEl());
    // uif-15c (named intentional change): the sub-list fixture is the hand-built subVm. Was 'Options'.
    expect(titleEl().textContent).toBe('Sub-list');
  });

  it('MV-A11Y-OPTION-01: every row is role="option" with an explicit aria-selected (exactly one true), no aria-disabled, and never a tabindex', () => {
    // WRONG IMPL KILLED: rows left as bare nodes inside a listbox (no options exposed), an absent
    // aria-selected on unselected rows, aria-disabled="false" noise, and a tabindex on a row (a
    // mouse-focusable row is destroyed by the next render and orphans focus to <body>).
    const { view } = newView();
    view.render(rootVm());
    const options = optionEls();
    expect(options.length).toBe(ROOT_KEYS.length);
    for (const option of options) {
      expect(option.hasAttribute('tabindex'), `${option.id}: no tabindex`).toBe(false);
      expect(option.hasAttribute('aria-disabled'), `${option.id}: nothing is disabled`).toBe(false);
      expect(['true', 'false']).toContain(option.getAttribute('aria-selected'));
    }
    expect(
      options.filter((o) => o.getAttribute('aria-selected') === 'true').map((o) => o.id),
    ).toEqual(['menu-root-monsters']);
  });

  it('MV-A11Y-ACTIVEDESC: aria-activedescendant tracks the cursor across renders, resolves to a live selected option inside the list, and changes value when the level changes', () => {
    // WRONG IMPL KILLED: a set-once pointer (the cursor moves, the announcement does not), a
    // pointer that names a node the render replaced, and the P1 defect: the same value at two
    // levels (a descent that announces nothing).
    const { view } = newView();
    const start = openMainMenu(EMPTY_NAV_MEMORY);
    view.render(menuViewModel(start));
    const first = rowsEl().getAttribute('aria-activedescendant');
    expect(first).toBe('menu-root-monsters');

    const moved = mainMenuStep(start, { button: 'Down', repeat: false }).state;
    view.render(menuViewModel(moved));
    const second = rowsEl().getAttribute('aria-activedescendant');
    expect(second, 'the pointer follows the cursor').toBe('menu-root-bag');
    const el = document.getElementById(second ?? '');
    expect(el, 'resolves to a live element').not.toBeNull();
    expect(rowsEl().contains(el), 'inside the list').toBe(true);
    expect(el?.getAttribute('aria-selected')).toBe('true');
    expect(el?.textContent).toBe('Inventory');

    view.render(profileVm());
    const inGroup = rowsEl().getAttribute('aria-activedescendant');
    // uif-15c (named intentional change): the fixture is the hand-built subVm. Was: Options
    // ('menuOptions-root-help'), then B from it landed on 'menu-root-options'; no real B pops a
    // level now, so the return is the root view model again with the cursor still on Inventory.
    expect(inGroup, 'a frame change changes the pointer value').toBe('menuSub-root-help');
    expect(inGroup).not.toBe(second);
    expect(document.getElementById(inGroup ?? '')?.getAttribute('aria-selected')).toBe('true');

    view.render(menuViewModel(moved));
    expect(rowsEl().getAttribute('aria-activedescendant'), 'back on the root cursor').toBe(
      'menu-root-bag',
    );
  });

  it("CTL5-4-FEEDBACK-LINE: the feedback line shows the view model's feedback text with its kind, is replaced by the next one, empties when there is none, and is not a live region", () => {
    // WRONG IMPL KILLED: a frame whose feedback line is never painted (Y would do nothing
    // visible), text appended instead of replaced, a stale line after a move (the view model says
    // none), a feedback line that is an aria-live region (it would double-announce with
    // #a11y-live), and text painted as markup.
    const { view } = newView();
    const vm = rootVm();
    expect(feedbackEl().textContent, 'nothing before any feedback').toBe('');

    view.render({
      ...vm,
      feedback: { kind: 'info', text: 'Review your quests and their progress.' },
    });
    expect(feedbackEl().textContent).toBe('Review your quests and their progress.');
    expect(feedbackEl().dataset.feedback).toBe('info');
    expect(feedbackEl().hasAttribute('aria-live'), 'not a live region').toBe(false);

    view.render({
      ...vm,
      feedback: { kind: 'info', text: 'Close the menu and return to the world.' },
    });
    expect(feedbackEl().textContent, 'replaced, not appended').toBe(
      'Close the menu and return to the world.',
    );

    view.render({ ...vm, feedback: { kind: 'info', text: '<b>x</b>' } });
    expect(feedbackEl().querySelector('b'), 'literal text').toBeNull();
    expect(feedbackEl().textContent).toBe('<b>x</b>');

    view.render(vm);
    expect(feedbackEl().textContent, 'cleared when the view model has none').toBe('');
    expect(feedbackEl().hasAttribute('data-feedback')).toBe(false);

    // End to end through the reducer: Y on Journal paints its catalog description.
    const onJournal = mainMenuStep(
      mainMenuStep(openMainMenu(EMPTY_NAV_MEMORY), { button: 'Down', repeat: false }).state,
      { button: 'Down', repeat: false },
    ).state;
    const asked = mainMenuStep(onJournal, { button: 'Y', repeat: false }).state;
    view.render(menuViewModel(asked));
    expect(feedbackEl().textContent).toBe('Review your quests and their progress.');
    view.render(menuViewModel(mainMenuStep(asked, { button: 'Down', repeat: false }).state));
    expect(feedbackEl().textContent, 'a move clears it').toBe('');
  });
});

// ===========================================================================
// uif-3 (UIF3.6): the hint slot is gone, the menu frame is visibly unchanged
// ===========================================================================
//
// Named intentional change: the frame the menu builds (and the re-find a second MenuView runs over the
// same markup) no longer carries the dead hint slot; createFrame now also builds a tab bar between the
// title bar and the body, which the menu never shows (it has no tabs layout), so nothing visible moves.

describe('MenuView — uif-3 frame anatomy', () => {
  beforeEach(() => {
    mountMenuOverlay();
  });

  afterEach(() => {
    teardown();
  });

  it('UIF3.6 a second MenuView over the same markup re-finds the chrome: no nested frame, no hint element, and the re-found frame still titles and paints feedback', () => {
    // WRONG IMPLS KILLED: a re-find that still queries .mr-frame-hints (a null part, or a throw
    // once the element is gone); a re-find that misses the tab bar or the feedback line (the
    // second view would write into nothing); a second frame built instead of re-found; the
    // re-found frame wired to the first view's stale parts.
    const overlay = document.getElementById(OVERLAY_ID) as HTMLElement;
    newView();
    const second = newView();
    const third = newView();
    expect(overlay.querySelectorAll('.mr-frame').length, 'one frame after three views').toBe(1);
    expect(overlay.querySelector('.mr-frame-hints'), 'no hint element').toBeNull();

    third.view.render({ ...rootVm(), feedback: { kind: 'info', text: 'Review it.' } });
    expect(titleEl().textContent).toBe('Menu');
    expect(titleEl().id).toBe('menu-title');
    expect(feedbackEl().textContent).toBe('Review it.');
    expect(feedbackEl().dataset.feedback).toBe('info');
    expect(feedbackEl().hidden).toBe(false);

    second.view.render(profileVm());
    // uif-15c (named intentional change): the sub-list fixture is the hand-built subVm. Was 'Options'.
    expect(titleEl().textContent).toBe('Sub-list');
    expect(crumbTexts()).toEqual(['Menu']);
    expect(feedbackEl().hidden, 'the none state hides the line again').toBe(true);
    expect(feedbackEl().textContent).toBe('');
    expect(rowsEl().closest('.mr-frame')).toBe(frameEl());
    // uif-16b (named intentional change): 3 -> 2, the sub-list fixture is Options (help, controls).
    expect(optionEls().length).toBe(2);
  });

  it('UIF3.6 the menu frame holds the title bar, a hidden tab bar, the body and the feedback line, with no hint element; the title bar holds only the title and the breadcrumb', () => {
    // WRONG IMPLS KILLED: a leftover fifth child (the hint div); a visible tab bar in the menu (its
    // two LB/RB chips would paint on a screen with no tabs, so something visible moved); the tab
    // bar left inside the title bar.
    const { view } = newView();
    view.render(rootVm());
    const frame = frameEl();
    const kids = Array.from(frame.children) as HTMLElement[];
    expect(kids.length).toBe(4);
    expect(kids[0]?.classList.contains('mr-frame-titlebar')).toBe(true);
    expect(kids[1]?.classList.contains('mr-frame-tabs')).toBe(true);
    expect(kids[2]?.classList.contains('mr-frame-body')).toBe(true);
    expect(kids[3]?.classList.contains('mr-frame-feedback')).toBe(true);
    expect(kids[1]?.hasAttribute('hidden'), 'no tabs in the menu: the bar stays hidden').toBe(true);
    expect(frame.querySelector('.mr-frame-tabstrip')?.children.length).toBe(0);
    expect(frame.querySelector('.mr-frame-hints')).toBeNull();
    const titlebar = kids[0] as HTMLElement;
    expect(Array.from(titlebar.children).map((c) => c.className)).toEqual([
      'mr-frame-title',
      'mr-frame-breadcrumb',
    ]);
    // a sub-list render keeps the bar hidden too
    view.render(profileVm());
    expect(kids[1]?.hasAttribute('hidden')).toBe(true);
  });

  it('UIF3.6 menuView.ts no longer names hintSlot or mr-frame-hints outside comments', () => {
    // WRONG IMPLS KILLED: the FrameChrome literal in the re-find still listing the member (a type
    // error once FrameChrome drops it, and the source is the only place that shows it).
    const src = readFileSync(
      path.join(path.dirname(fileURLToPath(import.meta.url)), 'menuView.ts'),
      'utf8',
    );
    const code = stripComments(src);
    expect(code.length).toBeGreaterThan(500);
    expect(code).toContain('menuFrame');
    expect(code).not.toContain('hintSlot');
    expect(code).not.toContain('mr-frame-hints');
  });
});

// ===========================================================================
// input: one delegated click, no keys, no hover
// ===========================================================================

describe('MenuView — input', () => {
  beforeEach(() => {
    mountMenuOverlay();
  });

  afterEach(() => {
    teardown();
  });

  it('MV-INPUT-PICK: a click on an entry emits {kind:"pick", key} for THAT entry once, also from a node inside it, survives re-renders without extra emissions, and a click on the list itself or a hover emits nothing', () => {
    // WRONG IMPL KILLED: a click that emits the cursor entry instead of the clicked one, an
    // emission carrying an index or the DOM id instead of the nav key, per-row listeners attached
    // in render() (N emissions per click after N renders), a handler that reads only the event
    // target (a click on an inner node is lost), a hover that picks (a mouse sweep would open
    // every screen it crosses), and a bogus pick for a click on the padding.
    const { view, onInput } = newView();
    view.render(rootVm());
    view.render(profileVm());
    view.render(rootVm());

    (document.getElementById('menu-root-journal') as HTMLElement).dispatchEvent(
      new MouseEvent('click', { bubbles: true }),
    );
    expect(onInput, 'exactly one emission after three renders').toHaveBeenCalledTimes(1);
    expect(onInput).toHaveBeenCalledWith({ kind: 'pick', key: 'journal' });

    onInput.mockClear();
    const option = document.getElementById('menu-root-close') as HTMLElement;
    const inner = document.createElement('span');
    option.appendChild(inner);
    inner.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(onInput, 'a click inside an entry picks the entry').toHaveBeenCalledWith({
      kind: 'pick',
      key: 'close',
    });
    expect(onInput).toHaveBeenCalledTimes(1);

    onInput.mockClear();
    rowsEl().dispatchEvent(new MouseEvent('click', { bubbles: true }));
    (document.getElementById('menu-root-bag') as HTMLElement).dispatchEvent(
      new MouseEvent('mouseover', { bubbles: true }),
    );
    expect(onInput, 'padding clicks and hovers emit nothing').not.toHaveBeenCalled();

    // uif-15c (named intentional change): the sub-list fixture is the hand-built subVm; its last
    // row is Controls. Was: 'menuOptions-root-controls'.
    view.render(profileVm());
    (document.getElementById('menuSub-root-controls') as HTMLElement).dispatchEvent(
      new MouseEvent('click', { bubbles: true }),
    );
    expect(onInput).toHaveBeenCalledWith({ kind: 'pick', key: 'controls' });
    expect(onInput).toHaveBeenCalledTimes(1);
  });

  it('CTL15-2-MENU-OWNS-CLICK: #menu-rows carries data-pointer-own, so with the #game-screen pointer dispatcher attached one click on a row emits exactly one pick and no button press', async () => {
    // WRONG IMPL KILLED (ctl-15, plan REVISION 1 click rule 6): a menu without the
    // data-pointer-own mark (the dispatcher would ALSO seek + A on the row: the menu's own pick
    // plus a press, so the entry opens twice or the cursor's entry opens instead); a view that
    // dropped its row click (the row would then do nothing at all, since the dispatcher leaves
    // owned rows alone). The pointer module is imported lazily so the rest of this file stays
    // independent of it.
    const overlay = document.getElementById(OVERLAY_ID) as HTMLElement;
    const gameScreen = document.createElement('div');
    gameScreen.id = 'game-screen';
    document.body.appendChild(gameScreen);
    gameScreen.appendChild(overlay);
    const { view, onInput } = newView();
    view.render(rootVm());
    expect(rowsEl().hasAttribute('data-pointer-own'), '#menu-rows is owned by the view').toBe(true);

    const { PointerSource } = await import('../input/pointerSource');
    const press = vi.fn();
    const source = new PointerSource(gameScreen, () => null, {
      top: () => 'frame',
      press,
      capturing: () => false,
      cancelCapture: vi.fn(),
    });
    expect(source).toBeInstanceOf(PointerSource);

    (document.getElementById('menu-root-journal') as HTMLElement).dispatchEvent(
      new MouseEvent('click', { bubbles: true, cancelable: true }),
    );
    expect(onInput, 'one pick').toHaveBeenCalledTimes(1);
    expect(onInput).toHaveBeenCalledWith({ kind: 'pick', key: 'journal' });
    expect(press, 'and no press from the dispatcher').not.toHaveBeenCalled();
  });

  it('MV-NO-KEYDOWN: the view owns no keys — a keydown on the list emits nothing, is not prevented, and still reaches window', () => {
    // WRONG IMPL KILLED: a second key path in the view (the router is the only driver; a view
    // listener would double-step every press), and one that swallows Escape, Enter or Backspace
    // before shell/input.ts's ladder sees them.
    const { view, onInput } = newView();
    view.show();
    view.render(rootVm());
    const winSpy = vi.fn();
    window.addEventListener('keydown', winSpy);
    try {
      for (const code of ['ArrowDown', 'ArrowUp', 'KeyS', 'Enter', 'Escape', 'Backspace']) {
        winSpy.mockClear();
        const e = new KeyboardEvent('keydown', { code, bubbles: true, cancelable: true });
        rowsEl().dispatchEvent(e);
        expect(e.defaultPrevented, `${code} is not prevented by the view`).toBe(false);
        expect(winSpy, `${code} reaches window`).toHaveBeenCalledTimes(1);
      }
      expect(onInput, 'no key becomes an input').not.toHaveBeenCalled();
    } finally {
      window.removeEventListener('keydown', winSpy);
    }
  });

  it('MV-OPENS-WITH-NO-LAUNCHER: show() and render() paint with no launcher and no help hint in the document', () => {
    // WRONG IMPL KILLED: a shell that resolves or requires #menu-launcher / #chip-start (KeyM is
    // the zero-DOM front door). ctl-7a: the chip replaced #help-hint as the sentinel id.
    expect(document.getElementById('menu-launcher'), 'fixture has no launcher').toBeNull();
    expect(document.getElementById('chip-start'), 'fixture has no Start chip').toBeNull();
    const { view } = newView();
    view.show();
    view.render(rootVm());
    expect(view.visible).toBe(true);
    expect(optionEls().map((o) => o.textContent)).toEqual(ROOT_LABELS);
  });
});

// ===========================================================================
// overlayA11y wiring on the show/hide edge (unchanged contract)
// ===========================================================================

const META = OVERLAY_A11Y.menuView;
const MENU_ID: OverlayId = 'menuView';

describe('MenuView — overlay a11y wiring on the show/hide edge', () => {
  beforeEach(() => {
    mountMenuOverlay();
  });

  afterEach(() => {
    teardown();
  });

  function outsideSentinel(): HTMLButtonElement {
    const btn = document.createElement('button');
    btn.id = OUTSIDE_SENTINEL_ID;
    btn.textContent = 'outside';
    document.body.appendChild(btn);
    return btn;
  }

  it('MV-A11Y-OPEN-ARIA-01: the first show() from a display:none shell labels the root from OVERLAY_A11Y / t() and delegates to openOverlayA11y', () => {
    // WRONG IMPL KILLED: a bare `display = ""` show(), a copy-pasted wrong OverlayId, and an
    // attribute-only cheat with no trap, return target or timer (the spy is the mechanism oracle).
    const overlay = document.getElementById(OVERLAY_ID) as HTMLElement;
    expect(overlay.hasAttribute('aria-label'), 'no shell ships an aria-label').toBe(false);
    const { view } = newView();
    expect(overlay.hasAttribute('aria-label'), 'the constructor opens nothing').toBe(false);
    view.show();
    expect(overlay.getAttribute('role')).toBe(META.role);
    expect(overlay.getAttribute('aria-modal')).toBe('true');
    expect(overlay.getAttribute('aria-label')).toBe(t(META.labelKey));
    expect(vi.mocked(openOverlayA11y)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(openOverlayA11y)).toHaveBeenCalledWith(MENU_ID, overlay);
  });

  it('MV-A11Y-OPEN-FOCUS-01: focus is NOT moved synchronously by show() and IS on the registry anchor one macrotask later', async () => {
    // WRONG IMPL KILLED: a synchronous focus (the KeyM that opened the menu lands in it), focus on
    // the frame or the first row instead of the anchor (#menu-rows, now inside the frame body).
    const target = document.querySelector<HTMLElement>(META.initialFocusSelector);
    expect(target, 'the registry anchor is in the document').not.toBeNull();
    const { view } = newView();
    view.show();
    expect(document.activeElement).not.toBe(target);
    await flushMacrotask();
    expect(document.activeElement).toBe(target);
    expect(target, 'the anchor is the nav container').toBe(rowsEl());
  });

  it('MV-A11Y-CLOSE-FOCUS-01: hide() strips the ARIA modal claim and hands focus back to the pre-overlay element', async () => {
    // WRONG IMPL KILLED: a bare `display = "none"` hide() (the overlay keeps announcing itself as
    // a dialog while invisible and focus is stranded).
    const overlay = document.getElementById(OVERLAY_ID) as HTMLElement;
    const outside = outsideSentinel();
    outside.focus();
    const { view } = newView();
    view.show();
    await flushMacrotask();
    expect(document.activeElement).toBe(rowsEl());
    view.hide();
    expect(document.activeElement).toBe(outside);
    expect(overlay.hasAttribute('aria-modal')).toBe(false);
    expect(overlay.hasAttribute('role')).toBe(false);
    expect(overlay.hasAttribute('aria-label')).toBe(false);
    expect(vi.mocked(closeOverlayA11y)).toHaveBeenCalledWith(MENU_ID, null);
  });

  it('MV-A11Y-CLOSE-UNGUARDED-01: hide() calls the close unconditionally — on a never-shown view, on a repeat hide, and after a real open/close cycle', () => {
    // WRONG IMPL KILLED: an edge-guarded hide() (a desynced record would never heal) and a
    // close-once latch.
    const { view } = newView();
    expect(vi.isMockFunction(closeOverlayA11y), 'the overlayA11y spy is installed').toBe(true);
    expect(vi.mocked(closeOverlayA11y)).toHaveBeenCalledTimes(0);
    view.hide();
    expect(vi.mocked(closeOverlayA11y)).toHaveBeenCalledTimes(1);
    view.hide();
    expect(vi.mocked(closeOverlayA11y)).toHaveBeenCalledTimes(2);
    view.show();
    view.hide();
    view.hide();
    expect(vi.mocked(closeOverlayA11y)).toHaveBeenCalledTimes(4);
    expect(vi.mocked(closeOverlayA11y)).toHaveBeenLastCalledWith(MENU_ID, null);
  });

  it('MV-A11Y-VISIBLE-READS-DOM-01: `visible` reads the live DOM, not a private boolean', () => {
    // WRONG IMPL KILLED: a flag-backed getter (main.ts reads `menuView?.visible` in its guards,
    // and a force-hide can write style.display directly).
    const overlay = document.getElementById(OVERLAY_ID) as HTMLElement;
    const { view } = newView();
    view.show();
    expect(view.visible).toBe(true);
    overlay.style.display = 'none';
    expect(view.visible).toBe(false);
    overlay.style.display = '';
    expect(view.visible).toBe(true);
  });

  it('MV-A11Y-REOPEN-EDGE-01: show() on an already-visible overlay does not re-open, and neither does render() or setCovered() — no re-opened record, no yanked focus', async () => {
    // WRONG IMPL KILLED: an unguarded show(), an open parked inside render() (it runs on every
    // cursor move), and a setCovered() that opens or closes the record.
    const outside = outsideSentinel();
    const { view } = newView();
    view.show();
    await flushMacrotask();
    expect(document.activeElement).toBe(rowsEl());
    expect(vi.mocked(openOverlayA11y)).toHaveBeenCalledTimes(1);
    outside.focus();

    view.show();
    await flushMacrotask();
    expect(document.activeElement, 'a repeat show() does not re-run the deferred focus').toBe(
      outside,
    );
    expect(vi.mocked(openOverlayA11y)).toHaveBeenCalledTimes(1);

    view.render(rootVm());
    view.render(profileVm());
    view.setCovered(true);
    view.setCovered(false);
    await flushMacrotask();
    expect(vi.mocked(openOverlayA11y), 'render and setCovered never open').toHaveBeenCalledTimes(1);
    expect(vi.mocked(closeOverlayA11y), 'nor close').not.toHaveBeenCalled();
    // CHANGED (ctl-5 review): uncovering used to leave focus alone. In a real browser the pop's own
    // focus move runs while the menu is still `visibility:hidden` and is refused, so focus sits on
    // <body> or in the closed child; uncovering therefore returns it to the nav container (the
    // focus is outside the overlay here, so it moves to #menu-rows). It is still a plain focus
    // call: no open/close record, and a repeat show() above did not re-run the deferred focus.
    expect(document.activeElement, 'uncovering returns focus to the list').toBe(rowsEl());
  });

  it('MV-A11Y-UNCOVER-FOCUS-01: uncovering moves focus to #menu-rows when focus is on <body> or on an element outside the overlay', async () => {
    // WRONG IMPL KILLED: a setCovered(false) that only clears the visibility (focus stranded on
    // <body> / the closed child after a child screen pops), and one that focuses on every call.
    const outside = outsideSentinel();
    const { view } = newView();
    view.show();
    await flushMacrotask();

    outside.focus();
    expect(document.activeElement).toBe(outside);
    view.setCovered(true);
    view.setCovered(false);
    expect(document.activeElement, 'from an element outside the overlay').toBe(rowsEl());

    (document.activeElement as HTMLElement).blur();
    expect(document.activeElement, 'focus is parked on <body>').toBe(document.body);
    view.setCovered(true);
    view.setCovered(false);
    expect(document.activeElement, 'from <body>').toBe(rowsEl());
  });

  it('MV-A11Y-UNCOVER-INSIDE-01: uncovering leaves focus where it is when it is already inside the overlay', async () => {
    // WRONG IMPL KILLED: an unconditional `rows.focus()` on uncover (it would yank focus off a
    // control the user is already on inside the menu).
    const overlay = document.getElementById(OVERLAY_ID) as HTMLElement;
    const inner = document.createElement('button');
    inner.textContent = 'inside';
    overlay.appendChild(inner);
    const { view } = newView();
    view.show();
    await flushMacrotask();
    inner.focus();
    expect(document.activeElement).toBe(inner);
    view.setCovered(true);
    view.setCovered(false);
    expect(document.activeElement).toBe(inner);
  });

  it('MV-A11Y-UNCOVER-NOT-COVERED-01: setCovered(false) when the menu was not covered never moves focus', async () => {
    // WRONG IMPL KILLED: a setCovered(false) that focuses the list on every call rather than only
    // on the covered -> uncovered edge (it would run on every uncovered syncStack).
    const outside = outsideSentinel();
    const { view } = newView();
    view.show();
    await flushMacrotask();
    outside.focus();
    view.setCovered(false);
    expect(document.activeElement, 'never covered').toBe(outside);
    view.setCovered(false);
    expect(document.activeElement, 'still never covered').toBe(outside);
    // Covering itself does not move focus either.
    view.setCovered(true);
    expect(document.activeElement, 'covering moves nothing').toBe(outside);
  });

  it('CTL11A-MENU-UNCOVER-HIDDEN: setCovered(false) on a menu that was covered and then hidden moves no focus into it (its list is never focused) and still clears the covered state, so the next show() paints an ordinary uncovered menu; uncovering a SHOWN menu still puts focus on the list', async () => {
    // WRONG IMPL KILLED: today's `setCovered`, which has no visibility guard: it focuses `#menu-rows`
    // when a covered menu is uncovered while hidden (focus would land inside a `display: none`
    // subtree: a browser refuses it, and focus sits on <body> or in the frame just closed, so every
    // key is dead until the player clicks the page); a guard that returns BEFORE the visibility
    // write (the menu stays `visibility: hidden`, so the next show() opens an invisible menu); a
    // guard that is "never focus on uncover" (the shown case below: focus stranded on <body> after
    // a child screen pops, MV-A11Y-UNCOVER-FOCUS-01); and a guard keyed to the covered flag rather
    // than the display (the shown, covered menu would not be focused either). The `focus` spy is the
    // mechanism oracle, so the cases hold in an engine that does focus a hidden node and in one that
    // refuses.
    const overlay = document.getElementById(OVERLAY_ID) as HTMLElement;
    const outside = outsideSentinel();
    const { view } = newView();
    view.show();
    await flushMacrotask();
    const focusSpy = vi.spyOn(rowsEl(), 'focus');

    // Control: a SHOWN menu uncovered puts focus on the list (and the spy sees the call).
    outside.focus();
    view.setCovered(true);
    expect(overlay.style.visibility, 'control: covered').toBe('hidden');
    view.setCovered(false);
    expect(focusSpy, 'control: the shown menu focuses its list once').toHaveBeenCalledTimes(1);
    expect(document.activeElement, 'control: focus is on the list').toBe(rowsEl());

    // The case: covered, then hidden, then uncovered while hidden.
    focusSpy.mockClear();
    outside.focus();
    view.setCovered(true);
    view.hide();
    expect(view.visible, 'precondition: the menu is hidden').toBe(false);
    expect(overlay.style.visibility, 'precondition: it is still marked covered').toBe('hidden');
    const parked = document.activeElement;
    expect(overlay.contains(parked), 'precondition: focus is outside the hidden menu').toBe(false);

    view.setCovered(false);
    expect(focusSpy, 'a hidden menu`s list is never focused').not.toHaveBeenCalled();
    expect(document.activeElement, 'focus stays where it was').toBe(parked);
    expect(overlay.contains(document.activeElement), 'and is not inside the menu').toBe(false);
    expect(overlay.style.visibility, 'the covered state is cleared').toBe('');
    expect(view.visible, 'uncovering does not show it').toBe(false);

    // The next show() is an ordinary open: visible, uncovered, focus on its list a macrotask later.
    view.show();
    expect(view.visible).toBe(true);
    expect(overlay.style.visibility, 'the reopened menu is not left covered').toBe('');
    await flushMacrotask();
    expect(document.activeElement, 'the ordinary open focus lands on the list').toBe(rowsEl());

    // And it is no longer covered: uncovering it again is the "never covered" no-op.
    focusSpy.mockClear();
    outside.focus();
    view.setCovered(false);
    expect(focusSpy, 'an uncovered menu is not refocused').not.toHaveBeenCalled();
    expect(document.activeElement).toBe(outside);
  });
});

// ===========================================================================
// the gate's text field and the notice line
// ===========================================================================

const LABEL = 'Field label';
/** What the player types: the spaces at its ends are part of it. */
const TYPED = `  ${['open', 'sesame'].join(' ')} `;
const MARKUP = '<img src=x onerror=1>';

const entryBox = (): HTMLElement => document.getElementById('menu-entry') as HTMLElement;
const entryLabel = (): HTMLElement => document.getElementById('menu-entry-label') as HTMLElement;
const entryField = (): HTMLInputElement =>
  document.getElementById('menu-entry-input') as HTMLInputElement;
const noticeEl = (): HTMLElement => document.getElementById('menu-notice') as HTMLElement;

/** A gate's view model with one row and no field. */
const gateVm = (): Vm => {
  const layout = list([{ key: 'door', enabled: true }]);
  return {
    frameId: 'menu',
    title: 'Gate',
    crumbs: [],
    layout,
    nav: navInit(layout, undefined),
    labels: { door: 'Gate row' },
    feedback: { kind: 'info', text: 'Gate line' },
  };
};
/** The same view model asking for a text. */
const entryVm = (label = LABEL): Vm => ({ ...gateVm(), entry: { label, row: 'door' } });

describe('MenuView — the gate`s text field', () => {
  beforeEach(() => {
    mountMenuOverlay();
    vi.useFakeTimers();
  });

  afterEach(() => {
    closeOverlayA11y(MENU_ID, null);
    vi.useRealTimers();
    teardown();
  });

  /** An open menu showing the field, its opening focus settled. */
  function openWithField(): ReturnType<typeof newView> {
    const made = newView();
    made.view.render(entryVm());
    made.view.show();
    vi.runAllTimers();
    return made;
  }

  /** Dispatch a real keydown on `target`. */
  function keydown(target: HTMLElement, init: KeyboardEventInit): KeyboardEvent {
    const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
    target.dispatchEvent(event);
    return event;
  }

  it('construction builds a hidden labelled password field in the frame body, ahead of the rows acs-18.1', () => {
    newView();
    const body = frameEl().querySelector('.mr-frame-body') as HTMLElement;
    const ids = Array.from(body.children).map((el) => el.id);
    expect(ids).toContain('menu-entry');
    expect(ids.indexOf('menu-entry')).toBeLessThan(ids.indexOf('menu-rows'));
    expect(entryBox().hasAttribute('hidden')).toBe(true);
    expect(entryBox().contains(entryLabel())).toBe(true);
    expect(entryBox().contains(entryField())).toBe(true);
    expect(entryLabel().tagName).toBe('LABEL');
    expect(entryLabel().getAttribute('for')).toBe('menu-entry-input');
    expect(entryField().tagName).toBe('INPUT');
    expect(
      ['type', 'autocomplete', 'autocapitalize', 'spellcheck', 'maxlength'].map((name) =>
        entryField().getAttribute(name),
      ),
    ).toEqual(['password', 'off', 'off', 'false', '256']);
  });

  it('a second view over the same document builds no second field and reads the one there is acs-18.1', () => {
    newView();
    const { view } = newView();
    for (const id of ['menu-entry', 'menu-entry-label', 'menu-entry-input']) {
      expect(document.querySelectorAll(`[id="${id}"]`).length, id).toBe(1);
    }
    view.render(entryVm());
    expect(entryBox().hidden).toBe(false);
    entryField().value = TYPED;
    expect(view.takeEntry()).toBe(TYPED);
  });

  it('render shows the field under its label when the view model asks for one, and hides it when it does not acs-18.1', () => {
    const { view } = newView();
    view.render(entryVm());
    expect(entryBox().hidden).toBe(false);
    expect(entryLabel().textContent).toBe(LABEL);
    view.render(gateVm());
    expect(entryBox().hidden).toBe(true);
  });

  it('a label holding markup is painted as text acs-18.1', () => {
    const { view } = newView();
    view.render(entryVm(MARKUP));
    expect(entryLabel().textContent).toBe(MARKUP);
    expect(entryBox().querySelector('img')).toBeNull();
  });

  it('a field that goes from shown to hidden is emptied acs-18.3', () => {
    const { view } = newView();
    view.render(entryVm());
    entryField().value = TYPED;
    view.render(gateVm());
    expect(entryField().value).toBe('');
  });

  it('a field that appears while the menu is visible takes focus acs-18.1', () => {
    const { view } = newView();
    view.render(gateVm());
    view.show();
    vi.runAllTimers();
    expect(document.activeElement, 'precondition: focus is on the rows').toBe(rowsEl());
    view.render(entryVm());
    expect(document.activeElement).toBe(entryField());
  });

  it('a field that appears while the menu is hidden takes no focus acs-18.1', () => {
    const { view } = newView();
    view.render(entryVm());
    vi.runAllTimers();
    expect(entryBox().hidden, 'precondition: the field is shown').toBe(false);
    expect(document.activeElement).toBe(document.body);
  });

  it('a re-render with the field still shown keeps the typed text and leaves focus where it is acs-18.1', () => {
    const { view } = openWithField();
    entryField().value = TYPED;
    view.render(entryVm());
    expect(entryField().value).toBe(TYPED);
    expect(document.activeElement, 'focus in the field stays there').toBe(entryField());
    rowsEl().focus();
    view.render(entryVm());
    expect(entryField().value).toBe(TYPED);
    expect(document.activeElement, 'focus on the rows stays there').toBe(rowsEl());
  });

  it('show() puts focus in a shown field and the overlay`s deferred focus leaves it there acs-18.1', () => {
    const { view } = newView();
    view.render(entryVm());
    view.show();
    expect(document.activeElement).toBe(entryField());
    vi.runAllTimers();
    expect(document.activeElement, 'after the deferred focus').toBe(entryField());
  });

  it('a repeat show() of a visible menu moves no focus acs-18.1', () => {
    const { view } = openWithField();
    expect(document.activeElement, 'precondition: the open focused the field').toBe(entryField());
    rowsEl().focus();
    view.show();
    vi.runAllTimers();
    expect(document.activeElement).toBe(rowsEl());
  });

  it('show() with no field moves focus to the rows, deferred acs-18.1', () => {
    const { view } = newView();
    view.render(gateVm());
    view.show();
    expect(document.activeElement).toBe(document.body);
    vi.runAllTimers();
    expect(document.activeElement).toBe(rowsEl());
    expect(entryBox().hidden).toBe(true);
  });

  it('hide() empties the field acs-18.3', () => {
    const { view } = openWithField();
    entryField().value = TYPED;
    view.hide();
    expect(entryField().value).toBe('');
  });

  it('takeEntry answers the text exactly as typed acs-18.1', () => {
    const { view } = openWithField();
    entryField().value = TYPED;
    expect(view.takeEntry()).toBe(TYPED);
  });

  it('takeEntry empties the field, so a second take answers nothing acs-18.3', () => {
    const { view } = openWithField();
    entryField().value = TYPED;
    view.takeEntry();
    expect(entryField().value).toBe('');
    expect(view.takeEntry()).toBe('');
  });

  it('takeEntry answers nothing while the field is hidden acs-18.3', () => {
    const { view } = newView();
    view.render(gateVm());
    entryField().value = TYPED;
    expect(view.takeEntry()).toBe('');
  });

  it('focusEntry focuses a shown field and does nothing for a hidden one acs-18.1', () => {
    const { view } = openWithField();
    rowsEl().focus();
    view.focusEntry();
    expect(document.activeElement).toBe(entryField());
    view.render(gateVm());
    rowsEl().focus();
    view.focusEntry();
    expect(document.activeElement).toBe(rowsEl());
  });

  /** A control inside the menu or beside it that holds focus. */
  function focusedButton(parent: HTMLElement): HTMLButtonElement {
    const button = document.createElement('button');
    button.id = OUTSIDE_SENTINEL_ID;
    parent.appendChild(button);
    button.focus();
    expect(document.activeElement, 'precondition: the button holds focus').toBe(button);
    return button;
  }

  it('a field that hides while it holds focus hands focus to the rows acs-18.2', () => {
    const { view } = openWithField();
    expect(document.activeElement, 'precondition: focus is in the field').toBe(entryField());
    view.render(gateVm());
    expect(document.activeElement).toBe(rowsEl());
  });

  it('a field that hides while focus is elsewhere moves no focus acs-18.2', () => {
    const { view } = openWithField();
    const button = focusedButton(document.getElementById(OVERLAY_ID) as HTMLElement);
    view.render(gateVm());
    expect(document.activeElement, 'control: holds with and without the move').toBe(button);
  });

  it('uncovering a gate that shows its field returns focus to the field acs-18.2', () => {
    const { view } = openWithField();
    focusedButton(document.body);
    view.setCovered(true);
    view.setCovered(false);
    expect(document.activeElement).toBe(entryField());
  });

  it.each<readonly [string, () => () => void]>([
    [
      'show()',
      () => {
        const { view } = newView();
        view.render(entryVm());
        return () => view.show();
      },
    ],
    [
      'the render that shows the field',
      () => {
        const { view } = newView();
        view.render(gateVm());
        view.show();
        vi.runAllTimers();
        return () => view.render(entryVm());
      },
    ],
    [
      'focusEntry()',
      () => {
        const { view } = openWithField();
        rowsEl().focus();
        return () => view.focusEntry();
      },
    ],
    [
      'uncovering',
      () => {
        const { view } = openWithField();
        focusedButton(document.body);
        view.setCovered(true);
        return () => view.setCovered(false);
      },
    ],
  ])('%s focuses the field without scrolling to it acs-18.2', (_name, arrange) => {
    const act = arrange();
    const focus = vi.spyOn(entryField(), 'focus');
    act();
    expect(focus).toHaveBeenCalled();
    for (const args of focus.mock.calls) expect(args).toEqual([{ preventScroll: true }]);
  });

  it('after Enter, a take and a hide the typed text is nowhere in the document acs-18.3', () => {
    const { view } = openWithField();
    const word = TYPED.trim();
    entryField().value = TYPED;
    keydown(entryField(), { code: 'Enter', key: 'Enter' });
    expect(view.takeEntry(), 'precondition: the text was taken').toBe(TYPED);
    view.hide();
    expect(
      document.documentElement.outerHTML.includes(word),
      'control: holds unless the view copies the text',
    ).toBe(false);
    const attributes = [entryBox(), ...Array.from(entryBox().querySelectorAll('*'))].flatMap((el) =>
      el.getAttributeNames().map((name) => el.getAttribute(name) ?? ''),
    );
    expect(attributes.length, 'precondition: attributes were read').toBeGreaterThan(0);
    expect(
      attributes.some((value) => value.includes(word)),
      'control: nor in an attribute',
    ).toBe(false);
  });

  it('no keydown on the field reaches a window listener acs-18.1', () => {
    openWithField();
    const heard = vi.fn();
    window.addEventListener('keydown', heard);
    try {
      keydown(rowsEl(), { code: 'KeyM', key: 'm' });
      expect(heard, 'control: a key on the rows reaches window').toHaveBeenCalledTimes(1);
      heard.mockClear();
      const keys: ReadonlyArray<readonly [string, string]> = [
        ['KeyA', 'a'],
        ['KeyM', 'm'],
        ['KeyW', 'w'],
        ['Enter', 'Enter'],
        ['NumpadEnter', 'Enter'],
        ['Escape', 'Escape'],
        ['ArrowUp', 'ArrowUp'],
        ['ArrowDown', 'ArrowDown'],
        ['ArrowLeft', 'ArrowLeft'],
        ['ArrowRight', 'ArrowRight'],
      ];
      for (const [code, key] of keys) keydown(entryField(), { code, key });
      keydown(entryField(), { code: 'Enter', key: 'Enter', repeat: true });
      keydown(entryField(), { code: 'Enter', key: 'Enter', isComposing: true });
      expect(heard).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener('keydown', heard);
    }
  });

  it.each([
    'Enter',
    'NumpadEnter',
  ])('%s in the field picks the field`s row once acs-18.1', (code) => {
    const { onInput } = openWithField();
    const event = keydown(entryField(), { code, key: 'Enter' });
    expect(onInput.mock.calls).toEqual([[{ kind: 'pick', key: 'door' }]]);
    expect(event.defaultPrevented).toBe(true);
  });

  it('Enter picks the row the view model names for the field acs-18.1', () => {
    const { view, onInput } = openWithField();
    view.render({ ...gateVm(), entry: { label: LABEL, row: 'other-row' } });
    keydown(entryField(), { code: 'Enter', key: 'Enter' });
    expect(onInput.mock.calls).toEqual([[{ kind: 'pick', key: 'other-row' }]]);
  });

  it.each<readonly [string, KeyboardEventInit]>([
    ['a held Enter', { code: 'Enter', key: 'Enter', repeat: true }],
    ['a composing Enter', { code: 'Enter', key: 'Enter', isComposing: true }],
    ['a letter', { code: 'KeyA', key: 'a' }],
  ])('%s in the field picks nothing acs-18.1', (_name, init) => {
    const { onInput } = openWithField();
    keydown(entryField(), init);
    expect(onInput).not.toHaveBeenCalled();
    keydown(entryField(), { code: 'Enter', key: 'Enter' });
    expect(onInput, 'control: a plain Enter picks').toHaveBeenCalledTimes(1);
  });

  it('a letter typed in the field is not prevented acs-18.1', () => {
    openWithField();
    expect(keydown(entryField(), { code: 'KeyA', key: 'a' }).defaultPrevented).toBe(false);
  });

  it('the typed text is never handed to onInput and Enter leaves it in the field acs-18.3', () => {
    const { onInput } = openWithField();
    entryField().value = TYPED;
    keydown(entryField(), { code: 'KeyA', key: 'a' });
    keydown(entryField(), { code: 'Enter', key: 'Enter' });
    expect(onInput).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(onInput.mock.calls)).not.toContain(TYPED.trim());
    expect(entryField().value).toBe(TYPED);
  });

  describe('with the console watched', () => {
    const METHODS = ['log', 'info', 'warn', 'error', 'debug'] as const;

    beforeEach(() => {
      for (const method of METHODS) vi.spyOn(console, method).mockImplementation(() => {});
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('typing, Enter, a take and a hide write nothing to the console acs-18.3', () => {
      const { view } = openWithField();
      entryField().value = TYPED;
      keydown(entryField(), { code: 'Enter', key: 'Enter' });
      expect(view.takeEntry()).toBe(TYPED);
      entryField().value = TYPED;
      view.hide();
      expect(entryField().value).toBe('');
      for (const method of METHODS) expect(console[method], method).not.toHaveBeenCalled();
    });
  });
});

describe('MenuView — the notice line', () => {
  const NOTICE = 'Notice text';

  beforeEach(() => {
    mountMenuOverlay();
  });

  afterEach(() => {
    teardown();
  });

  it('construction builds one hidden notice line in the frame body after the rows, also for a second view acs-18.5', () => {
    newView();
    newView();
    expect(document.querySelectorAll('[id="menu-notice"]').length).toBe(1);
    const body = frameEl().querySelector('.mr-frame-body') as HTMLElement;
    const ids = Array.from(body.children).map((el) => el.id);
    expect(ids.indexOf('menu-notice')).toBeGreaterThan(ids.indexOf('menu-rows'));
    expect(noticeEl().tagName).toBe('P');
    expect(noticeEl().hasAttribute('hidden')).toBe(true);
  });

  it('a notice shows beside the feedback line, each with its own text acs-18.5', () => {
    const { view } = newView();
    view.render({ ...gateVm(), notice: NOTICE });
    expect(noticeEl().hidden).toBe(false);
    expect(noticeEl().textContent).toBe(NOTICE);
    expect(feedbackEl().textContent).toBe('Gate line');
    view.render({ ...gateVm(), feedback: { kind: 'none' }, notice: NOTICE });
    expect(noticeEl().textContent, 'the notice stays without a feedback line').toBe(NOTICE);
    expect(feedbackEl().textContent).toBe('');
  });

  it('a notice holding markup is painted as text acs-18.5', () => {
    const { view } = newView();
    view.render({ ...gateVm(), notice: MARKUP });
    expect(noticeEl().textContent).toBe(MARKUP);
    expect(noticeEl().querySelector('img')).toBeNull();
  });

  it.each<readonly [string, string | undefined]>([
    ['undefined', undefined],
    ['empty', ''],
  ])('a notice that is %s hides and empties the line acs-18.5', (_name, notice) => {
    const { view } = newView();
    view.render({ ...gateVm(), notice: NOTICE });
    expect(noticeEl().hidden, 'precondition: the notice shows').toBe(false);
    view.render({ ...gateVm(), notice });
    expect(noticeEl().hidden).toBe(true);
    expect(noticeEl().textContent).toBe('');
    expect(feedbackEl().textContent, 'the feedback line stays').toBe('Gate line');
  });
});
