// The keyboard port: asking the shell for its on-screen keyboard (Steam's) over a text field, for
// a player who holds only a pad. A browser tab has no shell to ask, so there the answer is always
// `'unavailable'`.
//
// Two halves. A page asks through `showKeyboard`, which reads the shell bridge of the page global
// at each call. A desktop preload builds the bridge's member from `keyboardRequests`, which lets
// nothing but four finite numbers through to the shell's process and says whether a request of
// its window is with the shell now.
//
// PURE apart from the page global `showKeyboard` reads at each call: no listener is registered at
// import, and nothing here imports a shell module, so the desktop preloads import it.

import { readShellHost } from './shellHost';

/**
 * What a shell answers a request for its keyboard. `closed`: the shell took the request and it has
 * ended. `unavailable`: the shell drew none, or none that it had heard of by its limit. `busy`: an
 * earlier request is pending or the shell's overlay is open, so a keyboard of the shell's may still
 * be drawn.
 */
export type KeyboardAnswer = 'closed' | 'unavailable' | 'busy';

/** A field's rectangle in CSS pixels of the page, from the top left of its viewport. */
export interface FieldRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** `answer` when it is one of the two a shell gives besides `'unavailable'`, else that. */
function answerOf(answer: unknown): KeyboardAnswer {
  return answer === 'closed' || answer === 'busy' ? answer : 'unavailable';
}

/**
 * Ask the shell for its keyboard over `field`. The bridge's member is called with a new object
 * that holds the four numbers and nothing else of `field`. With no such member (a browser, a
 * shell that offers no keyboard), a member that throws, a promise that rejects and every answer
 * but `'closed'` and `'busy'`, the answer is `'unavailable'`. It never throws and never rejects.
 */
export async function showKeyboard(field: FieldRect): Promise<KeyboardAnswer> {
  try {
    const bridged = readShellHost(globalThis).showKeyboard;
    if (bridged === undefined) return 'unavailable';
    const { x, y, width, height } = field;
    return answerOf(await bridged({ x, y, width, height }));
  } catch {
    return 'unavailable';
  }
}

export interface KeyboardRequests {
  /** The bridge's member: what a page calls. It never rejects. */
  show(field: unknown): Promise<KeyboardAnswer>;
  /** Whether a request of this window is with the shell now. */
  pending(): boolean;
}

/** The own member `key` of `field` when it is a finite number. */
function ownFinite(field: object, key: string): number | undefined {
  const member: unknown = Object.hasOwn(field, key)
    ? (field as Record<string, unknown>)[key]
    : undefined;
  return typeof member === 'number' && Number.isFinite(member) ? member : undefined;
}

/**
 * What a preload builds its `showKeyboard` member from. `ask` sends the shell's process four
 * numbers and answers what it answered. A `field` that is not an object with the four own finite
 * numbers `x`, `y`, `width` and `height` is answered `'unavailable'` and nothing is sent: the
 * shell checks what does arrive again. `pending()` holds from each `ask` until its answer has
 * settled either way. An answer other than `'closed'` and `'busy'`, a rejection and an `ask` that
 * throws are `'unavailable'`.
 */
export function keyboardRequests(
  ask: (x: number, y: number, width: number, height: number) => unknown,
): KeyboardRequests {
  let inFlight = 0;
  return {
    pending: () => inFlight > 0,
    show: async (field) => {
      if (typeof field !== 'object' || field === null) return 'unavailable';
      const x = ownFinite(field, 'x');
      const y = ownFinite(field, 'y');
      const width = ownFinite(field, 'width');
      const height = ownFinite(field, 'height');
      if (x === undefined || y === undefined || width === undefined || height === undefined) {
        return 'unavailable';
      }
      inFlight += 1;
      try {
        return answerOf(await ask(x, y, width, height));
      } catch {
        return 'unavailable';
      } finally {
        inFlight -= 1;
      }
    },
  };
}
