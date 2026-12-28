// shell/padTyping — typing with a pad. A pad asks the shell for its on-screen keyboard over a text
// field, and the pad is that keyboard's until the shell answers; where no shell draws one, the
// page's own opens over the field (`padKeyboard`, ui/padKeyboard.ts). `shell/input.ts` routes each
// pad press inside `duringPadPress` and asks for a focused text field itself; a view whose row
// opens a field asks through `askForKeyboard` as the row opens. Only a pad press asks: a key or a
// pointer press that reaches the same code runs outside `duringPadPress`. The pending request is
// one reason of the game's pad gate (`keyboardPending`); while the page's own keyboard is open,
// `shell/input.ts` hands it every edge of the pad.
//
// Module scope declares the game's one instance of each. At import it registers no listener and
// reads neither the document nor the page global: both are read at each call.

import { padGlyph } from '../input/padGlyphs';
import { type FieldRect, type KeyboardAnswer, showKeyboard } from '../platform/keyboard';
import { readShellHost } from '../platform/shellHost';
import { t } from '../ui/i18n/resolver';
import { createPadKeyboard, type PadKeyboard } from '../ui/padKeyboard';
import { pad, padBindings } from './inputState';

/** Ask a shell for its keyboard over a rectangle. `undefined`: no shell offers one (a browser),
 *  and nothing was asked. */
export type AskShell = (field: FieldRect) => Promise<KeyboardAnswer> | undefined;

export interface PadTyping {
  /** Run `route`, the routing of a pad press, and answer what it answers. */
  duringPadPress<T>(route: () => T): T;
  /** Ask for a keyboard over `field`. It asks only inside `duringPadPress` and only while no
   *  request is pending, and a shell that throws is one that shows none. */
  askForKeyboard(field: HTMLElement): void;
  /** A pad reason (`input/padGate.ts`): whether the request asked last is still pending. */
  pending(): boolean;
}

/**
 * Pad typing over `show`. A request is pending from the ask that `show` answered with a promise
 * until that promise settles either way, or until a `pending()` call finds that the field has
 * lost the focus while the page's window has it: the request is then given up for good, and its
 * late answer ends no later request. While the window has no focus the request stays pending
 * whatever holds the focus.
 *
 * `typeHere` opens the page's own keyboard over the field, with no request pending: at once when
 * `show` asked no shell or threw; and at an answer of `'unavailable'` or a rejection, if the
 * request was not given up and the field still holds the focus. `'closed'` and `'busy'` open
 * nothing: the shell took a request, so its keyboard may have been shown or still be drawn.
 */
export function createPadTyping(show: AskShell, typeHere: (field: HTMLElement) => void): PadTyping {
  let routing = false;
  /** The field of the pending request; `null`: none is pending. */
  let asked: { readonly field: HTMLElement } | null = null;
  const pending = (): boolean => {
    if (asked === null) return false;
    if (document.hasFocus() && document.activeElement !== asked.field) asked = null;
    return asked !== null;
  };
  return {
    duringPadPress: (route) => {
      const before = routing;
      routing = true;
      try {
        return route();
      } finally {
        routing = before;
      }
    },
    askForKeyboard: (field) => {
      if (!routing || pending()) return;
      let answer: Promise<KeyboardAnswer> | undefined;
      try {
        const { x, y, width, height } = field.getBoundingClientRect();
        answer = show({ x, y, width, height });
      } catch {
        // A shell that cannot be asked shows no keyboard.
      }
      if (answer === undefined) {
        typeHere(field);
        return;
      }
      const request = { field };
      asked = request;
      const ended = (how: KeyboardAnswer): void => {
        if (asked !== request) return;
        asked = null;
        if (how === 'unavailable' && document.activeElement === field) typeHere(field);
      };
      answer.then(ended, () => ended('unavailable'));
    },
    pending,
  };
}

/** Read the pad and owe nothing for what it holds: each held button and stick direction acts only
 *  once released and pressed again. */
export const letGoOfPad = (): void => {
  pad.poll();
  pad.releaseAll();
};

/** The page's own keyboard. Its glyphs are the player's pad table's, whatever was pressed last: a
 *  key types into the field and works none of its buttons. */
export const padKeyboard: PadKeyboard = createPadKeyboard({
  words: () => ({
    type: t('pad.keys.type'),
    shift: t('pad.keys.shift'),
    symbols: t('pad.keys.symbols'),
    letters: t('pad.keys.letters'),
    space: t('pad.keys.space'),
    delete: t('pad.keys.delete'),
    done: t('chrome.chip.done'),
    close: t('chrome.chip.close'),
  }),
  glyph: (button) => {
    const i = padBindings.buttons[button][0];
    return i === undefined ? '' : padGlyph(i);
  },
  closed: letGoOfPad,
});

/** The game's: the page port, asked only where the bridge of the page global holds the verb. */
export const {
  duringPadPress,
  askForKeyboard,
  pending: keyboardPending,
}: PadTyping = createPadTyping(
  (field) =>
    readShellHost(globalThis).showKeyboard === undefined ? undefined : showKeyboard(field),
  padKeyboard.open,
);
