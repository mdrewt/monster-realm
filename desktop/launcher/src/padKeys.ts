// The pad in the launcher. The pages read keys only, so the pad is turned into what they already
// handle: Up and Down are the arrow keys, B is Escape, A presses the focused control, and Left and
// Right walk every control of the page, which is also what Up and Down do where a page leaves the
// arrow key alone. A on a text field asks the shell for its on-screen keyboard, and where the shell
// draws none the page's own opens (`client/src/ui/padKeyboard.ts`). The pad is read through the
// client's own pad source with the default pad table (the launcher is another origin and cannot
// read the player's saved one), once per animation frame. Its presses act only while the launcher's
// window is in front, no keyboard of the shell's is asked for and the shell's overlay is closed:
// the game's window can stand beside it, and one press must act in one of them; the shell's
// keyboard and an open overlay take the pad for themselves.

import type { ButtonEdge } from '../../../client/src/input/buttons';
import { GamepadSource, type PadLike } from '../../../client/src/input/gamepadSource';
import { createPadGate } from '../../../client/src/input/padGate';
import { isEditableTextField } from '../../../client/src/input/router';
import type { FieldRect, KeyboardAnswer } from '../../../client/src/platform/keyboard';
import { createPadKeyboard, type PadKeyboardWords } from '../../../client/src/ui/padKeyboard';

export interface PadKeysDeps {
  readonly doc: Document;
  /** The pads as `navigator.getGamepads()` answers them. */
  readonly getPads: () => readonly (PadLike | null)[];
  /** Whether the shell's overlay is open over the window, asked at each read. A page whose shell
   *  has no overlay gives none. */
  readonly overlayOpen?: () => boolean;
  /** Ask the shell for its keyboard over a rectangle of the page. A page whose shell offers none
   *  gives none. */
  readonly showKeyboard?: (field: FieldRect) => Promise<KeyboardAnswer>;
}

export interface PadKeys {
  /** One read of the pad: called once per animation frame. */
  poll(): void;
  /** The window gained the focus: everything held is let go. */
  windowFocused(): void;
}

type Control = HTMLButtonElement | HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;

const CONTROLS = 'button, input, select, textarea';

/** What the launcher says when A is let go on a world's Delete button. The shell asks before it
 *  deletes a world in a box of the operating system's, which a pad cannot answer. */
const DELETE_NEEDS = 'Deleting a world needs a mouse or a keyboard.';

/** How many reads act on nothing after the pad keys are made and after a keyboard of the shell's:
 *  about half a second of frames. A browser may list a pad to a new page only some reads after the
 *  first, and again to a page whose pad Steam had taken, and a button held since before (the game's
 *  window closed with B down, or Steam's keyboard) would read as pressed then. */
const SETTLE_READS = 30;

/** The words on the page's own keyboard. */
const KEYBOARD_WORDS: PadKeyboardWords = {
  type: 'Type',
  shift: 'Shift',
  symbols: 'Symbols',
  letters: 'Letters',
  space: 'Space',
  delete: 'Delete',
  done: 'Done',
  close: 'Close',
};

/**
 * The pad keys of the page `deps.doc`.
 *
 * Up and Down, as they are pressed: a `keydown` of that arrow at the focused element, so the page
 * moves the focus as it does for the key; where no listener prevents it, the focus takes the
 * generic step. Left and Right, as they are pressed: the generic step, to the previous or the next
 * control of the page that is shown and enabled, wrapping at the ends. One press is one move.
 *
 * A acts as it is let go, on the control it was pressed on, and only if that control still has the
 * focus and is still shown and enabled: a button, a checkbox or a radio is clicked once, a list
 * takes its next option (after the last, the first), and an editable text field gets a keyboard
 * (below). A world's Delete button is not clicked: a line beside its row says what deleting needs,
 * until the next press of a button the pad table binds. B, as it is let go, is a `keydown` of
 * Escape at the focused element.
 *
 * The keyboard is the shell's where `showKeyboard` answers for one: it is handed the field's
 * rectangle, and the request is pending until the answer, or until a read finds that the field has
 * lost the focus while the window has it. The request is then given up, and its answer opens nothing.
 * On `'unavailable'`, a rejection or a throw, and at once with no `showKeyboard`, the page's own
 * keyboard opens over the field, if the field still has the focus. `'closed'` and `'busy'` open
 * nothing. While the page's own keyboard is open every press is its own. The read that asks for a
 * keyboard, opens one or closes one ends there, with everything held let go.
 *
 * While the page does not have the focus, a request is pending, or the shell's overlay is open, no
 * press acts. After an answer of `'closed'` or `'busy'`, to a request given up too, neither does one
 * on the `SETTLE_READS` reads from the first at which none of the three holds. Everything held is let
 * go on each read where no press acts, on each of the first `SETTLE_READS` reads, as `'unavailable'`
 * arrives, and when the window gains the focus (`windowFocused`), so a button the pad source sees
 * down at any of those moments acts only once released and pressed again, and its release does
 * nothing. A pad that goes away with a button down has let go of it: its A presses and its B is
 * Escape.
 */
export function createPadKeys({
  doc,
  getPads,
  overlayOpen = () => false,
  showKeyboard,
}: PadKeysDeps): PadKeys {
  const source = new GamepadSource(getPads, undefined, {
    onError: (err) => console.error('[pad]', err),
  });
  /** The field of the pending request for the shell's keyboard; `null`: none is pending. */
  let asked: { readonly field: HTMLElement } | null = null;
  /** A pad reason. The gate asks it only while the window has the focus, so a focus that is not on
   *  the field has left it. */
  const keyboardPending = (): boolean => {
    if (asked !== null && doc.activeElement !== asked.field) asked = null;
    return asked !== null;
  };
  const gate = createPadGate([() => !doc.hasFocus(), keyboardPending, overlayOpen]);
  /** The control A went down on, until A is let go. */
  let armed: Control | null = null;
  /** The reads still to come that act on nothing. */
  let settling = SETTLE_READS;
  /** A keyboard of the shell's may have taken the pad: it settles once it is this window's again. */
  let settleNext = false;
  const line = doc.createElement('p');
  line.dataset.padStatus = '';
  line.setAttribute('role', 'alert');
  line.textContent = DELETE_NEEDS;

  const shown = (el: Element): boolean => el.closest('[hidden]') === null;

  /** The page's controls that are shown and enabled, in document order. */
  const controls = (): Control[] =>
    [...doc.querySelectorAll<Control>(CONTROLS)].filter((el) => !el.disabled && shown(el));

  /** The one of `controls()` that has the focus. */
  const focusedControl = (): Control | null =>
    controls().find((control) => control === doc.activeElement) ?? null;

  /** Dispatch a `keydown` of `key` at the focused element, or at the body when that element is
   *  hidden or there is none; false when a listener prevented it. */
  const keydown = (key: 'ArrowUp' | 'ArrowDown' | 'Escape'): boolean => {
    const focused = doc.activeElement;
    const target = focused !== null && shown(focused) ? focused : doc.body;
    return target.dispatchEvent(
      new KeyboardEvent('keydown', { key, code: key, bubbles: true, cancelable: true }),
    );
  };

  const step = (by: 1 | -1): void => {
    const order = controls();
    const at = order.indexOf(doc.activeElement as Control);
    const from = at === -1 ? (by === 1 ? -1 : 0) : at;
    order[(from + by + order.length) % order.length]?.focus();
  };

  /** Read the pad and owe nothing for what it holds: the source emits no edge for a button or a
   *  stick direction held now until it is released and pressed again. */
  const letGo = (): void => {
    source.poll();
    source.releaseAll();
  };

  const keyboard = createPadKeyboard({
    words: () => KEYBOARD_WORDS,
    // The default table binds each button the keyboard shows to the pad's button of that name; the
    // one named Start is labelled Menu.
    glyph: (button) => (button === 'Start' ? 'Menu' : button),
    closed: letGo,
  });

  const askForKeyboard = (field: HTMLElement): void => {
    if (showKeyboard === undefined) {
      keyboard.open(field);
      return;
    }
    const request = { field };
    asked = request;
    const ended = (answer: KeyboardAnswer): void => {
      const shown = answer !== 'unavailable';
      if (shown) settleNext = true;
      if (asked !== request) return;
      asked = null;
      if (shown) return;
      letGo();
      if (doc.activeElement === field) keyboard.open(field);
    };
    const { x, y, width, height } = field.getBoundingClientRect();
    // Asked inside the promise, so a verb that throws is a rejection.
    new Promise<KeyboardAnswer>((answer) => {
      answer(showKeyboard({ x, y, width, height }));
    }).then(ended, () => ended('unavailable'));
  };

  const press = (control: Control): void => {
    if (isEditableTextField(control)) {
      askForKeyboard(control);
    } else if (control instanceof HTMLButtonElement) {
      if (control.dataset.delete === undefined) control.click();
      else (control.closest('[data-world-row]') ?? control).after(line);
    } else if (control instanceof HTMLInputElement) {
      if (control.type === 'checkbox' || control.type === 'radio') control.click();
    } else if (control instanceof HTMLSelectElement && control.options.length > 1) {
      control.selectedIndex = (control.selectedIndex + 1) % control.options.length;
      control.dispatchEvent(new Event('input', { bubbles: true }));
      control.dispatchEvent(new Event('change', { bubbles: true }));
    }
  };

  const act = ({ button, down }: ButtonEdge): void => {
    switch (button) {
      case 'Up':
        if (down && keydown('ArrowUp')) step(-1);
        break;
      case 'Down':
        if (down && keydown('ArrowDown')) step(1);
        break;
      case 'Left':
        if (down) step(-1);
        break;
      case 'Right':
        if (down) step(1);
        break;
      case 'A': {
        if (down) {
          armed = focusedControl();
          break;
        }
        const control = armed;
        armed = null;
        if (control !== null && control === focusedControl()) press(control);
        break;
      }
      case 'B':
        if (!down) keydown('Escape');
        break;
      default:
        break;
    }
  };

  return {
    poll: () => {
      // First, whoever holds the pad: a field that can take no typing closes its keyboard.
      keyboard.check();
      const { elsewhere } = gate.read();
      if (settleNext && !elsewhere) {
        settleNext = false;
        settling = SETTLE_READS;
      }
      if (settling > 0 || elsewhere) {
        settling = Math.max(0, settling - 1);
        letGo();
        return;
      }
      const { edges } = source.poll();
      if (edges.some((edge) => edge.down)) line.remove();
      if (keyboard.isOpen()) {
        keyboard.press(edges);
        return;
      }
      for (const edge of edges) {
        act(edge);
        if (asked !== null || keyboard.isOpen()) {
          source.releaseAll();
          return;
        }
      }
    },
    windowFocused: letGo,
  };
}

/** The pad keys of `win`: its page, the pads `win.navigator` lists at each read (none where it has
 *  no Gamepad API), the shell's word on its overlay (`overlayOpen`) and its keyboard
 *  (`showKeyboard`) where it gives them, a `focus` listener on `win`, and one read per animation
 *  frame. The frame is asked for again even when a read throws. */
export function mountPadKeys(
  win: Window,
  overlayOpen?: () => boolean,
  showKeyboard?: PadKeysDeps['showKeyboard'],
): void {
  const keys = createPadKeys({
    doc: win.document,
    getPads: () => win.navigator.getGamepads?.() ?? [],
    overlayOpen,
    showKeyboard,
  });
  win.addEventListener('focus', () => keys.windowFocused());
  const frame = (): void => {
    try {
      keys.poll();
    } finally {
      win.requestAnimationFrame(frame);
    }
  };
  win.requestAnimationFrame(frame);
}
