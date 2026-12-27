// The pad in the launcher. The pages read keys only, so the pad is turned into what they already
// handle: Up and Down are the arrow keys, B is Escape, A presses the focused control, and Left and
// Right walk every control of the page, which is also what Up and Down do where a page leaves the
// arrow key alone. The pad is read through the client's own pad source with the default pad table
// (the launcher is another origin and cannot read the player's saved one), once per animation
// frame, and only while the launcher's window is in front and the shell's overlay is closed: the
// game's window can stand beside it, and one press must act in one of them; an open overlay takes
// the pad for itself.

import type { ButtonEdge } from '../../../client/src/input/buttons';
import { GamepadSource, type PadLike } from '../../../client/src/input/gamepadSource';
import { createPadGate } from '../../../client/src/input/padGate';

export interface PadKeysDeps {
  readonly doc: Document;
  /** The pads as `navigator.getGamepads()` answers them. */
  readonly getPads: () => readonly (PadLike | null)[];
  /** Whether the shell's overlay is open over the window, asked at each read. A page whose shell
   *  has no overlay gives none. */
  readonly overlayOpen?: () => boolean;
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

/** How many reads after the pad keys are made act on nothing: about half a second of frames. A
 *  browser may list a pad to a new page only some reads after the first, and a button held since
 *  before the page existed (the game's window closed with B down) would read as pressed then. */
const SETTLE_READS = 30;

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
 * takes its next option (after the last, the first), and a text field is left alone. A world's
 * Delete button is not clicked: a line beside its row says what deleting needs, until the next
 * press of a button the pad table binds. B, as it is let go, is a `keydown` of Escape at the
 * focused element.
 *
 * While the page does not have the focus, or the shell's overlay is open, no press acts.
 * Everything held is let go on each of the first `SETTLE_READS` reads, on each read without the
 * focus or with the overlay open, and when the window gains the focus (`windowFocused`), so a
 * button the pad source sees down at any of those moments acts only once released and pressed
 * again, and its release does nothing. A pad that goes away with a button down has let go of it:
 * its A presses and its B is Escape.
 */
export function createPadKeys({ doc, getPads, overlayOpen = () => false }: PadKeysDeps): PadKeys {
  const source = new GamepadSource(getPads, undefined, {
    onError: (err) => console.error('[pad]', err),
  });
  const gate = createPadGate([() => !doc.hasFocus(), overlayOpen]);
  /** The control A went down on, until A is let go. */
  let armed: Control | null = null;
  /** The reads still to come that act on nothing. */
  let settling = SETTLE_READS;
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

  const press = (control: Control): void => {
    if (control instanceof HTMLButtonElement) {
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

  /** Read the pad and owe nothing for what it holds: the source emits no edge for a button or a
   *  stick direction held now until it is released and pressed again. */
  const letGo = (): void => {
    source.poll();
    source.releaseAll();
  };

  return {
    poll: () => {
      if (settling > 0 || gate.read().elsewhere) {
        settling = Math.max(0, settling - 1);
        letGo();
        return;
      }
      const { edges } = source.poll();
      if (edges.some((edge) => edge.down)) line.remove();
      for (const edge of edges) act(edge);
    },
    windowFocused: letGo,
  };
}

/** The pad keys of `win`: its page, the pads `win.navigator` lists at each read (none where it has
 *  no Gamepad API), the shell's word on its overlay where it gives one (`overlayOpen`), a `focus`
 *  listener on `win`, and one read per animation frame. The frame is asked for again even when a
 *  read throws. */
export function mountPadKeys(win: Window, overlayOpen?: () => boolean): void {
  const keys = createPadKeys({
    doc: win.document,
    getPads: () => win.navigator.getGamepads?.() ?? [],
    ...(overlayOpen === undefined ? {} : { overlayOpen }),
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
