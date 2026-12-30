// Steam's on-screen keyboard for a page's text field: the check behind the bridge's
// `showKeyboard`. A page sends a field's rectangle in CSS pixels; the handler checks the four
// numbers, converts them to the pixels Steam counts in, and asks Steam for its floating keyboard
// in single-line mode. One request is pending at a time, across every page that asks.
//
// Steam's own answer is no usable end (docs/local-play.md section 2, "Steam's floating keyboard
// over the game's page"): its promise is not known to settle at every closing, and it rejects
// while the keyboard is still drawn. Nor does it say that Steam draws nothing for a call it
// accepted. The overlay tells both: Steam reports it open when it draws the keyboard and closed when
// that has gone. So a request ends at the first of four things: Steam's promise resolving, a short
// wait with no overlay reported open, the open overlay reported closed, and a bound.

import type { KeyboardAnswer } from '../../../client/src/platform/keyboard';
import type { SteamClient } from './steam';

/** How long after a call Steam accepted the overlay may take to be reported open; with no report by
 *  then Steam has drawn nothing. A drawn keyboard's report came 16, 44, 65 and 75 ms after the app's
 *  four calls, and 4 to 79 ms after the probes' 335 (docs/local-play.md section 2; one Windows
 *  machine, no Steam Deck). A binding that reports no overlay (the published one, which macOS keeps)
 *  makes a drawn keyboard read as undrawn, and Steam is then asked once in a run; the project's own
 *  build reports it (../steamworks). */
export const KEYBOARD_DRAWN_WAIT_MS = 1_000;

/** How long a request may stay pending under an open overlay with no answer of Steam's. It is there
 *  so that a closing nothing reports cannot hold a request for the rest of the run. A keyboard still
 *  drawn when it passes reads to the page as gone, but the page's pause goes on until the overlay is
 *  reported closed or the pointer presses (`client/src/platform/overlay.ts`), and this handler
 *  answers `'busy'` until the overlay is reported closed. */
export const KEYBOARD_BOUND_MS = 120_000;

/** The largest coordinate, in CSS pixels, a page may send. */
const FIELD_MAX = 100_000;
/** The binding takes 32-bit integers. */
const INT32_MAX = 2_147_483_647;
/** The binding's `FloatingGamepadTextInputMode.SingleLine`: Enter closes the keyboard. */
const SINGLE_LINE = 0;

const inRange = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= FIELD_MAX;

/**
 * `showKeyboard`: asks Steam for its floating keyboard over a field. In this order, and without
 * calling Steam, it answers
 *
 * - `'unavailable'` to a caller that is not `trusted`, and to anything but four finite numbers
 *   from 0 to 100000;
 * - `'busy'` while an earlier request is pending, or while the overlay was last reported open:
 *   Steam's keyboard may be drawn, and a page must not draw a keyboard of its own over it;
 * - `'unavailable'` once a request has ended because Steam drew nothing for it, until the overlay is
 *   next reported open;
 * - `'unavailable'` while the app holds no Steam client, while the asking page's `scale` (its
 *   device pixels per CSS pixel) cannot be read, and for a rectangle that leaves 32 bits once it is
 *   in device pixels.
 *
 * Otherwise Steam is asked once, with each number multiplied by the scale and rounded, and the
 * request is pending. A call that throws, and a promise that resolves anything but `true` (Steam
 * declined), answer `'unavailable'`. A promise that resolves `true` (the keyboard was shown and
 * has gone) answers `'closed'`, and `dismissed` is then told, so the overlay's pause ends with the
 * request and does not wait for Steam's own report that the overlay closed. With no overlay
 * reported open by `KEYBOARD_DRAWN_WAIT_MS` after the call, the answer is `'unavailable'`. Once it
 * was reported open, the overlay reported closed and `KEYBOARD_BOUND_MS` after the call answer
 * `'closed'` too; a report of closed with none of open before it ends nothing. A promise that
 * rejects ends nothing: a second call of Steam's rejects the first while the keyboard stays up. The
 * promise of a request that has ended does nothing. The handler never rejects.
 */
export function showKeyboardHandler(deps: {
  /** Steam's utilities of the client the app holds, or `undefined` while it holds none. */
  steam(): SteamClient['utils'] | undefined;
  /** Called once, as the handler is built, with the listener every report of the overlay's state
   *  is to reach. */
  overlay(listener: (open: boolean) => void): void;
  /** Steam said the keyboard has gone: every window is to read the overlay as closed. */
  dismissed(): void;
}): (
  trusted: boolean,
  scale: () => number,
  x: unknown,
  y: unknown,
  width: unknown,
  height: unknown,
) => Promise<KeyboardAnswer> {
  /** Ends the pending request with an answer; `undefined`: none is pending. */
  let end: ((answer: KeyboardAnswer) => void) | undefined;
  let overlayOpen = false;
  /** The last request ended with nothing drawn, and the overlay has not been reported open since. */
  let undrawn = false;
  deps.overlay((open) => {
    const wasOpen = overlayOpen;
    overlayOpen = open === true;
    if (overlayOpen) undrawn = false;
    else if (wasOpen) end?.('closed');
  });
  return async (trusted, scale, x, y, width, height) => {
    if (!trusted || !inRange(x) || !inRange(y) || !inRange(width) || !inRange(height)) {
      return 'unavailable';
    }
    if (end !== undefined || overlayOpen) return 'busy';
    if (undrawn) return 'unavailable';
    let shown: Promise<boolean>;
    try {
      const steam = deps.steam();
      if (steam === undefined) return 'unavailable';
      const ratio = scale();
      if (!Number.isFinite(ratio) || ratio <= 0) return 'unavailable';
      const pixels = [x, y, width, height].map((value) => Math.round(value * ratio));
      if (pixels.some((value) => value > INT32_MAX)) return 'unavailable';
      const [left = 0, top = 0, wide = 0, high = 0] = pixels;
      shown = steam.showFloatingGamepadTextInput(SINGLE_LINE, left, top, wide, high);
    } catch {
      return 'unavailable';
    }
    return new Promise<KeyboardAnswer>((answer) => {
      const ending = (how: KeyboardAnswer): void => {
        if (end !== ending) return;
        end = undefined;
        clearTimeout(drawnWait);
        clearTimeout(bound);
        answer(how);
      };
      const drawnWait = setTimeout(() => {
        // The overlay was closed at the call: open now, it was reported open since.
        if (overlayOpen) return;
        undrawn = true;
        ending('unavailable');
      }, KEYBOARD_DRAWN_WAIT_MS);
      const bound = setTimeout(() => ending('closed'), KEYBOARD_BOUND_MS);
      end = ending;
      shown.then(
        (gone) => {
          const pending = end === ending;
          ending(gone === true ? 'closed' : 'unavailable');
          if (!pending || gone !== true) return;
          try {
            deps.dismissed();
          } catch {
            // The windows' state is the signal's to keep; the caller has its answer.
          }
        },
        () => undefined,
      );
    });
  };
}
