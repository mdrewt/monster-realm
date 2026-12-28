// shell/padTyping — a pad asks the shell for its on-screen keyboard over a text field, and the
// pad is the keyboard's until the shell answers. `shell/input.ts` routes each pad press inside
// `duringPadPress` and asks for a focused text field itself; a view whose row opens a field asks
// through `askForKeyboard` as the row opens. Only a pad press asks: a key or a pointer press that
// reaches the same code runs outside `duringPadPress`. The pending request is one reason of the
// game's pad gate (`keyboardPending`).
//
// Module scope declares the game's one instance. At import it registers no listener and reads
// neither the document nor the page global: both are read at each call.

import { type FieldRect, type KeyboardAnswer, showKeyboard } from '../platform/keyboard';
import { readShellHost } from '../platform/shellHost';

/** Ask a shell for its keyboard over a rectangle. `undefined`: no shell offers one (a browser),
 *  and nothing was asked. */
export type AskShell = (field: FieldRect) => Promise<KeyboardAnswer> | undefined;

export interface PadTyping {
  /** Run `route`, the routing of a pad press, and answer what it answers. */
  duringPadPress<T>(route: () => T): T;
  /** Ask for the keyboard over `field`. It asks only inside `duringPadPress` and only while no
   *  request is pending, and never throws. */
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
 */
export function createPadTyping(show: AskShell): PadTyping {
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
      try {
        const { x, y, width, height } = field.getBoundingClientRect();
        const answer = show({ x, y, width, height });
        if (answer === undefined) return;
        const request = { field };
        asked = request;
        const ended = (): void => {
          if (asked === request) asked = null;
        };
        answer.then(ended, ended);
      } catch {
        // A shell that cannot be asked shows no keyboard: the pad stays the page's.
      }
    },
    pending,
  };
}

/** The game's: the page port, asked only where the bridge of the page global holds the verb. */
export const {
  duringPadPress,
  askForKeyboard,
  pending: keyboardPending,
}: PadTyping = createPadTyping((field) =>
  readShellHost(globalThis).showKeyboard === undefined ? undefined : showKeyboard(field),
);
