// The overlay port: whether an overlay of the shell's (Steam's) is over this window, taking the
// player's keys and pad. A browser tab has no such overlay, so there the answer is always false.
//
// The shell tells each window the overlay's state; the window's preload keeps the newest
// (`watchOverlay`) and answers the bridge's `overlayOpen` from it. A page reads that member through
// `overlayReason`, as one reason its pad gate (`input/padGate.ts`) asks at every read.
//
// PURE apart from the page global `overlayOpen` reads at each call: no listener is registered at
// import, and nothing here imports a shell module, so the desktop preloads import it.

import { readShellHost } from './shellHost';

export interface OverlayWatchDeps {
  /** The state the window was created with. */
  readonly open: boolean;
  /** Called once, at once, with the listener the shell's messages reach. */
  readonly told: (listener: (open: unknown) => void) => void;
  /** Where the page's presses are heard: a preload passes `window`. */
  readonly presses: Pick<EventTarget, 'addEventListener'>;
  /** Whether a keyboard request of this window is with the shell (`platform/keyboard.ts`
   *  `keyboardRequests`), asked at each key press and each time the shell says the overlay is
   *  open. Absent: never. */
  readonly typing?: () => boolean;
}

/**
 * What a preload answers `overlayOpen()` with: the state its window was created with, then the
 * newest the shell told it. Only a message that is exactly `true` says open.
 *
 * A key press or a pointer press the page gets closes it until the shell next says it opened: an
 * open overlay takes the keys and the pointer, so a press that reaches the page means the overlay
 * has gone, whether or not the shell heard of it. A `keydown` that is an OS repeat is no press (a
 * key held since before the overlay opened may still repeat), and neither is a `keypress`: the
 * Shift+Tab that opens Steam's overlay reaches the page as one for Tab. Both listeners are
 * registered for the capture phase, so no listener of the page's can hide a press.
 *
 * While `typing()` holds, a key press closes nothing: Steam reports its on-screen keyboard as an
 * open overlay, and what that keyboard types reaches the page as key presses. An overlay that was
 * told open while `typing()` held is taken for that keyboard (Steam does not say which of the two
 * opened), which can outlast the request it was drawn for (the shell gives a request up after a
 * bound): no key press closes it, until the shell says it closed. A pointer press closes it either
 * way: a click on that keyboard's keys goes to the page and takes the focus from the field.
 */
export function watchOverlay({
  open: created,
  told,
  presses,
  typing,
}: OverlayWatchDeps): () => boolean {
  let open = created;
  /** The open overlay is taken for the keyboard a request of this window asked for. */
  let keyboard = false;
  told((message) => {
    open = message === true;
    keyboard = open && (keyboard || typing?.() === true);
  });
  const pressed = (): void => {
    open = false;
    keyboard = false;
  };
  presses.addEventListener(
    'keydown',
    (event) => {
      if (!(event as KeyboardEvent).repeat && !keyboard && typing?.() !== true) pressed();
    },
    true,
  );
  presses.addEventListener('pointerdown', pressed, true);
  return () => open;
}

/**
 * A pad reason over a bridge's `overlayOpen` member, which `verb()` gives at every ask: it holds
 * only while that member is a function that, called with no receiver, answers exactly `true`. No
 * member, a `verb` or a member that throws, and every other answer are a closed overlay.
 */
export function overlayReason(verb: () => unknown): () => boolean {
  return () => {
    try {
      const member = verb();
      if (typeof member !== 'function') return false;
      const answer: unknown = member();
      // A promise nobody awaits would report its rejection as unhandled at every ask.
      if (answer instanceof Promise) answer.catch(() => undefined);
      return answer === true;
    } catch {
      return false;
    }
  };
}

/** The game page's reason, over the shell bridge of the page global. False in a browser. */
export const overlayOpen: () => boolean = overlayReason(
  () => readShellHost(globalThis).overlayOpen,
);
