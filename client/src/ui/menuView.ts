// ui/menuView.ts — thin DOM shell for the main menu (design §5, CTL5.1). It paints
// `menuViewModel(state)` from `screens/mainMenuScreen.ts` into one `side` frame of the ctl-4 kit
// (`frame.ts` chrome, `navRender.ts` list) inside the legacy `#menu-overlay` root, and decides
// nothing: keys reach the menu only through the input router, and a click on an entry is
// forwarded as `{kind: 'pick', key}` (the pointer source skips `[data-pointer-own]`, ctl-15).
//
// `#menu-overlay` stays the overlay root (its id, inline style and `display:none` contract are
// frozen), and `#menu-rows` stays its `initialFocusSelector` and the single tab stop: it moves
// into the frame body and becomes the nav container. `#menu-heading` and `#menu-back-hint` are
// hidden — the frame title replaces the heading, and the English back hints are gone (B11).
//
// The only inline style writes are `display` (show/hide), `visibility` (covered by a child) and
// the frame's `margin-left` (the right-hand panel); every ARIA, initial-focus and trap write on
// the open/close edge belongs to `overlayA11y`. Text reaches the DOM through `textContent` only.
//
// A gate can ask for a text (`vm.entry`: a server's password). The view owns that one field,
// `#menu-entry-input`, above the rows, under the name field's rules (ui/renameView.ts): its own
// keydown stops every key before the window's bubble listener, Enter presses the row the gate
// names for it, and the field is emptied when it is taken, hidden or the menu closes. What is
// typed leaves the view only through `takeEntry()`. `#menu-notice` is a standing line under the
// rows, beside the frame's feedback line.
import { createFrame, type FrameChrome, renderFeedback, setFrameTitle } from './frame';
import { renderNav } from './navRender';
import { closeOverlayA11y, openOverlayA11y } from './overlayA11y';
import type { MenuViewModel } from './screens/mainMenuScreen';

export type MenuPointerInput = { readonly kind: 'pick'; readonly key: string };

export interface MenuViewCallbacks {
  readonly onInput: (input: MenuPointerInput) => void;
}

function required(id: string): HTMLElement {
  const el = document.getElementById(id);
  if (el === null) throw new Error(`${id} element not found in DOM`);
  return el;
}

/** The frame around `#menu-rows`, built once per document: a second view over the same markup
 *  (tests construct several) re-finds the chrome instead of nesting another frame. */
function menuFrame(overlay: HTMLElement, rows: HTMLElement): FrameChrome {
  const root = rows.closest<HTMLElement>('.mr-frame');
  if (root !== null && overlay.contains(root)) {
    const part = (className: string): HTMLElement =>
      root.querySelector(`.${className}`) as HTMLElement;
    return {
      id: 'menu',
      root,
      titleEl: part('mr-frame-title'),
      breadcrumb: part('mr-frame-breadcrumb'),
      tabBar: part('mr-frame-tabs'),
      tabStrip: part('mr-frame-tabstrip'),
      body: part('mr-frame-body'),
      feedback: part('mr-frame-feedback'),
    };
  }
  const frame = createFrame(document, { id: 'menu', size: 'side' });
  frame.root.style.marginLeft = 'auto';
  frame.body.appendChild(rows);
  overlay.appendChild(frame.root);
  return frame;
}

/** The longest text the gate's field takes, in UTF-16 units. */
const ENTRY_MAX_LENGTH = 256;

interface EntryParts {
  readonly box: HTMLElement;
  readonly label: HTMLElement;
  readonly field: HTMLInputElement;
  readonly notice: HTMLElement;
}

/** The gate's field ahead of `rows` and the notice line after them, built once per document: a
 *  second view over the same markup re-finds them. */
function entryParts(rows: HTMLElement): EntryParts {
  const found = document.getElementById('menu-entry');
  if (found !== null) {
    return {
      box: found,
      label: required('menu-entry-label'),
      field: required('menu-entry-input') as HTMLInputElement,
      notice: required('menu-notice'),
    };
  }
  const box = document.createElement('div');
  box.id = 'menu-entry';
  box.className = 'mr-gate-entry';
  box.hidden = true;
  const label = document.createElement('label');
  label.id = 'menu-entry-label';
  label.htmlFor = 'menu-entry-input';
  const field = document.createElement('input');
  field.id = 'menu-entry-input';
  field.type = 'password';
  field.autocomplete = 'off';
  field.setAttribute('autocapitalize', 'off');
  field.setAttribute('spellcheck', 'false');
  field.maxLength = ENTRY_MAX_LENGTH;
  box.append(label, field);
  rows.before(box);
  const notice = document.createElement('p');
  notice.id = 'menu-notice';
  notice.className = 'mr-gate-notice';
  notice.hidden = true;
  rows.after(notice);
  return { box, label, field, notice };
}

export class MenuView {
  readonly #overlay: HTMLElement;
  readonly #rows: HTMLElement;
  readonly #frame: FrameChrome;
  readonly #entry: EntryParts;
  /** The row Enter in the field presses; `undefined` while the field is hidden. */
  #entryRow: string | undefined;

  constructor(callbacks: MenuViewCallbacks) {
    this.#overlay = required('menu-overlay');
    const heading = required('menu-heading');
    this.#rows = required('menu-rows');
    const backHint = required('menu-back-hint');
    heading.hidden = true;
    backHint.hidden = true;
    this.#frame = menuFrame(this.#overlay, this.#rows);

    // ONE delegated listener on the persistent container: rows are diffed by key, so per-row
    // listeners would leak or double up across renders. A pick already moves the cursor and
    // activates, so the #game-screen pointer source (ctl-15) leaves these clicks to the view:
    // `data-pointer-own` keeps a row click from being dispatched twice. Hover still seeks.
    this.#rows.setAttribute('data-pointer-own', '');
    this.#rows.addEventListener('click', (e) => {
      const item =
        e.target instanceof Element ? e.target.closest<HTMLElement>('[data-nav-key]') : null;
      const key = item?.dataset.navKey;
      if (key !== undefined && this.#rows.contains(item)) callbacks.onInput({ kind: 'pick', key });
    });

    this.#entry = entryParts(this.#rows);
    // No key typed in the field reaches the window's bubble listener (movement, letter hotkeys).
    // Enter presses the gate's row; a held Enter and one that ends an IME composition do not.
    this.#entry.field.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.code !== 'Enter' && e.code !== 'NumpadEnter') return;
      if (e.isComposing || e.repeat || this.#entryRow === undefined) return;
      e.preventDefault();
      callbacks.onInput({ kind: 'pick', key: this.#entryRow });
    });
  }

  get visible(): boolean {
    return this.#overlay.style.display !== 'none';
  }

  show(): void {
    // Only the hidden->visible EDGE opens: a repeat open would re-schedule the deferred focus.
    const wasVisible = this.visible;
    this.#overlay.style.display = '';
    if (!wasVisible) {
      openOverlayA11y('menuView', this.#overlay);
      // A gate that asks for a text opens with the caret in its field: the overlay's deferred
      // focus leaves a focus that is already inside the frame where it is.
      this.focusEntry();
    }
  }

  hide(): void {
    this.#overlay.style.display = 'none';
    this.#entry.field.value = '';
    // Unguarded: a close with no open record is a no-op, and closing on every hide heals a record
    // that ever drifted from the DOM.
    closeOverlayA11y('menuView', null);
  }

  /** A child screen sits above the menu: stop painting the menu (its shell is the top layer,
   *  above every child shell, so a painted menu would cover them) while it stays open beneath.
   *  On uncover, focus returns to the gate's field when one is shown, else to the list: the pop's
   *  own focus move ran while the menu was still `visibility: hidden`, which a browser refuses,
   *  so focus would otherwise sit on `<body>` or in the closed child. A menu closed while covered
   *  takes no focus: its list is not on screen. */
  setCovered(covered: boolean): void {
    const wasCovered = this.#overlay.style.visibility === 'hidden';
    this.#overlay.style.visibility = covered ? 'hidden' : '';
    if (wasCovered && !covered && this.visible && !this.#overlay.contains(document.activeElement)) {
      if (this.#entry.box.hidden) this.#rows.focus();
      else this.focusEntry();
    }
  }

  render(vm: MenuViewModel): void {
    setFrameTitle(this.#frame, vm.title, vm.crumbs);
    renderNav(this.#rows, vm.layout, vm.nav, {
      frame: vm.frameId,
      fill: (el, item) => {
        el.textContent = vm.labels[item.key] ?? '';
      },
      labelledBy: this.#frame.titleEl.id,
    });
    renderFeedback(this.#frame, vm.feedback);
    this.#renderEntry(vm.entry);
    const notice = vm.notice ?? '';
    this.#entry.notice.textContent = notice;
    this.#entry.notice.hidden = notice === '';
  }

  #renderEntry(entry: MenuViewModel['entry']): void {
    const { box, label, field } = this.#entry;
    const wasShown = !box.hidden;
    this.#entryRow = entry?.row;
    if (entry === undefined) {
      // A field that goes away with the focus in it hands the focus to the rows: a hidden
      // control cannot keep it, and the frame's Tab trap starts from inside the frame.
      const heldFocus = document.activeElement === field;
      box.hidden = true;
      if (wasShown) field.value = '';
      if (heldFocus) this.#rows.focus();
      return;
    }
    box.hidden = false;
    label.textContent = entry.label;
    if (!wasShown && this.visible) this.focusEntry();
  }

  /** The text in the gate's field exactly as typed, and the field is emptied. `''` while the
   *  field is hidden. */
  takeEntry(): string {
    if (this.#entry.box.hidden) return '';
    const typed = this.#entry.field.value;
    this.#entry.field.value = '';
    return typed;
  }

  /** Put focus in the gate's field when it is shown, without scrolling the frame to it. */
  focusEntry(): void {
    if (!this.#entry.box.hidden) this.#entry.field.focus({ preventScroll: true });
  }
}
