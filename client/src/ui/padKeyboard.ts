// ui/padKeyboard — an on-screen keyboard of the page's own, on which a pad types into a text field
// where no shell draws one. The focus stays in the field while it is open: no key of it can take
// the focus, and a real keyboard goes on typing. The pointer can press its keys too.
//
// The caller owns the pad. It hands `press` the pad's edges ahead of whatever else reads them,
// calls `check` on every animation frame, and lets go of the pad in `closed`, so the press that
// closed the keyboard acts nowhere else. Two bundles import this module, so it imports no shell
// module, no store and no catalog: the caller hands it the words and the button glyphs it shows.
// At import it touches no document.

import type { ButtonEdge, VButton } from '../input/buttons';
import { isEditableTextField } from '../input/router';

/** The words on the keyboard. */
export interface PadKeyboardWords {
  /** What A does to the key under the cursor. */
  readonly type: string;
  readonly shift: string;
  /** The key that leads to the page of symbols, and the one that leads back. */
  readonly symbols: string;
  readonly letters: string;
  readonly space: string;
  readonly delete: string;
  readonly done: string;
  readonly close: string;
}

export interface PadKeyboardDeps {
  /** Asked at each open. */
  words(): PadKeyboardWords;
  /** The glyph of a button in the caller's pad table; '' when it has none. */
  glyph(button: VButton): string;
  /** Called at each close, whatever closed it, before the Enter of a Done. */
  closed(): void;
}

export interface PadKeyboard {
  isOpen(): boolean;
  /** Open over an editable text field (`isEditableTextField`), which holds the focus. Any other
   *  element is ignored, and so is the field it is open over. */
  open(field: HTMLElement): void;
  /** Close it and keep the text. */
  close(): void;
  /** Once per animation frame, whoever holds the pad: close it when its field can take no typing,
   *  and keep it clear of the field. */
  check(): void;
  /** The edges of one read of the pad, in order. A release does nothing, and neither does any edge
   *  after the one that closed the keyboard. */
  press(edges: readonly ButtonEdge[]): void;
}

type TextField = HTMLInputElement | HTMLTextAreaElement;
type Action = 'shift' | 'page' | 'space' | 'left' | 'right' | 'delete' | 'done' | 'close';

/** The rows of characters of each page. Both pages have the same number of rows, so a switch does
 *  not change the keyboard's height. */
const PAGES = {
  letters: ['1234567890', 'qwertyuiop', "asdfghjkl'", 'zxcvbnm,.-', 'àâæçéèêëîïôœùûüÿ'],
  symbols: ['1234567890', '!?.,:;\'"', '@#$%&*+-', '=/\\|_~^`', '()[]{}<>'],
} as const;

/** The last row of either page, and the button that does the same from any key. */
const ACTIONS: readonly { readonly action: Action; readonly button?: VButton }[] = [
  { action: 'shift' },
  { action: 'page' },
  { action: 'space', button: 'Y' },
  { action: 'left', button: 'LB' },
  { action: 'right', button: 'RB' },
  { action: 'delete', button: 'X' },
  { action: 'done', button: 'Start' },
  { action: 'close', button: 'B' },
];

const isTextField = (el: HTMLElement): el is TextField => isEditableTextField(el);

const HIDDEN: ReadonlySet<string> = new Set(['hidden', 'collapse']);

/** Whether `field` is drawn where the player can use it. */
function shown(field: HTMLElement): boolean {
  if (HIDDEN.has(getComputedStyle(field).visibility)) return false;
  for (let el: HTMLElement | null = field; el !== null; el = el.parentElement) {
    if (getComputedStyle(el).display === 'none') return false;
  }
  return field.closest('[inert]') === null;
}

/** Whether typing can still go to `field`. A window without the focus takes it from no field. */
function typeable(field: TextField): boolean {
  if (!field.isConnected || !isEditableTextField(field) || !shown(field)) return false;
  return !document.hasFocus() || document.activeElement === field;
}

/** The field's selection. A type with no selection API (email, number) is edited at its end. */
function selectionOf(field: TextField): readonly [number, number] {
  const end = field.value.length;
  return [field.selectionStart ?? end, field.selectionEnd ?? end];
}

/** Put the caret at `at` and bring it into view, which a browser does for real typing only. */
function moveCaret(field: TextField, at: number): void {
  if (field.selectionStart !== null) field.setSelectionRange(at, at);
  const share = field.value.length === 0 ? 0 : at / field.value.length;
  field.scrollLeft = field.scrollWidth * share - field.clientWidth / 2;
}

/** Replace `from` to `to` of the field's text with `text`, as typing or a deletion does. False, and
 *  the text as it was, when the result is longer than the field takes or is not what it holds. */
function edit(field: TextField, from: number, to: number, text: string): boolean {
  const before = field.value;
  const after = before.slice(0, from) + text + before.slice(to);
  if (after === before && text === '') return false;
  if (text !== '' && field.maxLength >= 0 && after.length > field.maxLength) return false;
  field.value = after;
  if (field.value !== after) {
    field.value = before;
    return false;
  }
  moveCaret(field, from + text.length);
  field.dispatchEvent(
    new InputEvent('input', {
      bubbles: true,
      ...(text === ''
        ? { inputType: 'deleteContentBackward' }
        : { inputType: 'insertText', data: text }),
    }),
  );
  return true;
}

/** The length of the code point that ends at `at`, or that starts there: an emoji is two units. */
const pointBefore = (text: string, at: number): number =>
  at >= 2 && (text.codePointAt(at - 2) ?? 0) > 0xffff ? 2 : Math.min(at, 1);
const pointAfter = (text: string, at: number): number =>
  (text.codePointAt(at) ?? 0) > 0xffff ? 2 : Math.min(text.length - at, 1);

function span(className: string, text: string): HTMLElement {
  const el = document.createElement('span');
  el.className = className;
  el.textContent = text;
  return el;
}

/** One opening of the keyboard. */
interface Session {
  readonly field: TextField;
  readonly root: HTMLElement;
  readonly words: PadKeyboardWords;
  page: keyof typeof PAGES;
  shift: boolean;
  row: number;
  col: number;
}

export function createPadKeyboard(deps: PadKeyboardDeps): PadKeyboard {
  let session: Session | null = null;

  /** The keys of row `row`: characters as they type now, or the actions of the last row. */
  const rowKeys = (s: Session, row: number): readonly string[] => {
    const chars: string | undefined = PAGES[s.page][row];
    if (chars === undefined) return ACTIONS.map(({ action }) => action);
    return [...(s.shift ? chars.toUpperCase() : chars)];
  };

  const label = (s: Session, action: Action): string => {
    switch (action) {
      case 'page':
        return s.page === 'letters' ? s.words.symbols : s.words.letters;
      case 'left':
        return '←';
      case 'right':
        return '→';
      default:
        return s.words[action];
    }
  };

  /** Fill `el` with a button's glyph, where it has one, and `word`. */
  const worded = (el: HTMLElement, button: VButton | undefined, word: string): void => {
    const glyph = button === undefined ? '' : deps.glyph(button);
    if (glyph !== '') el.append(span('mr-chip-key', glyph), ' ');
    el.append(word);
  };

  const keyEl = (s: Session, row: number, col: number, name: string): HTMLElement => {
    const el = span('mr-key', '');
    el.dataset.key = name;
    const action = row === PAGES[s.page].length ? ACTIONS[col] : undefined;
    if (action === undefined) el.textContent = name;
    else {
      worded(el, action.button, label(s, action.action));
      el.classList.toggle('is-on', action.action === 'shift' && s.shift);
    }
    el.classList.toggle('is-active', row === s.row && col === s.col);
    return el;
  };

  const paint = (s: Session): void => {
    const hint = document.createElement('div');
    hint.className = 'mr-keys-hint';
    worded(hint, 'A', s.words.type);
    const rows = Array.from({ length: PAGES[s.page].length + 1 }, (_, row) => {
      const el = document.createElement('div');
      el.className = 'mr-keys-row';
      el.append(...rowKeys(s, row).map((name, col) => keyEl(s, row, col, name)));
      return el;
    });
    s.root.replaceChildren(hint, ...rows);
  };

  /** Along the bottom, or along the top where the field would be covered and is covered less. */
  const place = (s: Session): void => {
    const { top, bottom } = s.field.getBoundingClientRect();
    const height = s.root.offsetHeight;
    const underBottom = bottom - (window.innerHeight - height);
    s.root.classList.toggle('mr-keys--top', underBottom > 0 && height - top < underBottom);
  };

  const close = (): void => {
    if (session === null) return;
    session.root.remove();
    session = null;
    deps.closed();
  };

  const moveTo = (s: Session, row: number, col: number): void => {
    s.row = row;
    s.col = col;
  };

  /** Up or Down: the key at the same share of the width in the row above or below. */
  const moveRow = (s: Session, by: 1 | -1): void => {
    const count = PAGES[s.page].length + 1;
    const row = (s.row + by + count) % count;
    const from = rowKeys(s, s.row).length;
    moveTo(s, row, Math.floor(((s.col + 0.5) / from) * rowKeys(s, row).length));
  };

  const moveCol = (s: Session, by: 1 | -1): void => {
    const count = rowKeys(s, s.row).length;
    moveTo(s, s.row, (s.col + by + count) % count);
  };

  const stepCaret = ({ field }: Session, by: 1 | -1): void => {
    const [from, to] = selectionOf(field);
    if (from !== to) moveCaret(field, by < 0 ? from : to);
    else if (by < 0) moveCaret(field, from - pointBefore(field.value, from));
    else moveCaret(field, to + pointAfter(field.value, to));
  };

  const act = (s: Session, action: Action): void => {
    const [from, to] = selectionOf(s.field);
    switch (action) {
      case 'shift':
        s.shift = !s.shift;
        break;
      case 'page':
        s.page = s.page === 'letters' ? 'symbols' : 'letters';
        break;
      case 'space':
        edit(s.field, from, to, ' ');
        break;
      case 'left':
        stepCaret(s, -1);
        break;
      case 'right':
        stepCaret(s, 1);
        break;
      case 'delete':
        edit(s.field, from === to ? from - pointBefore(s.field.value, from) : from, to, '');
        break;
      case 'done':
        close();
        // The Enter a player types: each view commits its field on it.
        s.field.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: 'Enter',
            code: 'Enter',
            bubbles: true,
            cancelable: true,
          }),
        );
        break;
      case 'close':
        close();
        break;
      default:
        action satisfies never;
    }
  };

  /** The key under the cursor. A character that was typed uses up Shift. */
  const pressKey = (s: Session): void => {
    const action = s.row === PAGES[s.page].length ? ACTIONS[s.col] : undefined;
    if (action !== undefined) {
      act(s, action.action);
      return;
    }
    const [from, to] = selectionOf(s.field);
    if (edit(s.field, from, to, rowKeys(s, s.row)[s.col] ?? '')) s.shift = false;
  };

  const pressButton = (s: Session, button: VButton): void => {
    switch (button) {
      case 'Up':
        moveRow(s, -1);
        break;
      case 'Down':
        moveRow(s, 1);
        break;
      case 'Left':
        moveCol(s, -1);
        break;
      case 'Right':
        moveCol(s, 1);
        break;
      case 'A':
        pressKey(s);
        break;
      default: {
        const bound = ACTIONS.find((key) => key.button === button);
        if (bound !== undefined) act(s, bound.action);
      }
    }
  };

  const clicked = (s: Session, target: EventTarget | null): void => {
    const key = target instanceof Element ? target.closest('.mr-key') : null;
    const row = key?.parentElement;
    if (session !== s || key === null || row === null || row === undefined) return;
    const rows = [...s.root.querySelectorAll('.mr-keys-row')];
    moveTo(s, rows.indexOf(row), [...row.children].indexOf(key));
    pressKey(s);
    if (session === s) paint(s);
  };

  return {
    isOpen: () => session !== null,
    open: (field) => {
      if (session?.field === field || !isTextField(field)) return;
      close();
      const root = document.createElement('div');
      root.className = 'mr-keys';
      // For a pad and the pointer: nothing in it takes the focus, and the field is what is read.
      root.setAttribute('aria-hidden', 'true');
      const opened: Session = {
        field,
        root,
        words: deps.words(),
        page: 'letters',
        shift: false,
        row: 1,
        col: 0,
      };
      // A press of the pointer moves the focus as its mousedown's default.
      root.addEventListener('mousedown', (e) => e.preventDefault());
      root.addEventListener('click', (e) => clicked(opened, e.target));
      session = opened;
      paint(opened);
      document.body.append(root);
      place(opened);
    },
    close,
    check: () => {
      if (session === null) return;
      if (typeable(session.field)) place(session);
      else close();
    },
    press: (edges) => {
      const s = session;
      if (s === null) return;
      for (const { button, down } of edges) {
        if (down) pressButton(s, button);
        if (session !== s) return;
      }
      paint(s);
    },
  };
}
