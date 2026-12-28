// @vitest-environment happy-dom
// The overlay's state as a page reads it: what a preload answers from the state its window was
// created with, the shell's messages and the page's own presses, and the pad reason over a bridge
// that may lack the verb, lie or throw.
import { afterEach, describe, expect, it } from 'vitest';
import { overlayOpen, overlayReason, watchOverlay } from './overlay';
import { SHELL_HOST_GLOBAL } from './shellHost';

/** A watch over the page's window, with the shell's messages in the test's hand. */
function watch(open: boolean) {
  const listeners: ((message: unknown) => void)[] = [];
  const answer = watchOverlay({
    open,
    told: (listener) => {
      listeners.push(listener);
    },
    presses: window,
  });
  const tell = (message: unknown): void => {
    expect(listeners, 'the watch listens once, at once').toHaveLength(1);
    listeners[0](message);
  };
  return { answer, tell };
}

const keydown = (repeat = false): Event =>
  new KeyboardEvent('keydown', { code: 'KeyD', key: 'd', repeat, bubbles: true });
const pointerdown = (): Event => new PointerEvent('pointerdown', { bubbles: true });

afterEach(() => {
  document.body.replaceChildren();
  delete (globalThis as Record<string, unknown>)[SHELL_HOST_GLOBAL];
});

describe('watchOverlay: what the shell tells', () => {
  it.each([
    true,
    false,
  ])('answers the created state %s before anything is heard [sws-6.5]', (open) => {
    expect(watch(open).answer()).toBe(open);
  });

  it('a message true opens it, and a message false closes it [sws-6.5]', () => {
    const { answer, tell } = watch(false);
    tell(true);
    expect(answer()).toBe(true);
    tell(false);
    expect(answer()).toBe(false);
  });

  it.each([
    { label: '1', message: 1 },
    { label: "'true'", message: 'true' },
    { label: 'undefined', message: undefined },
    { label: 'an object', message: { open: true } },
  ])('a message that is $label is taken as closed [sws-6.3]', ({ message }) => {
    const { answer, tell } = watch(true);
    tell(message);
    expect(answer()).toBe(false);
  });
});

describe('watchOverlay: the page`s own presses', () => {
  it.each([
    { name: 'a key press', event: () => keydown() },
    { name: 'a pointer press', event: pointerdown },
  ])('$name while open closes it until it is next told that it opened [sws-6.4]', ({ event }) => {
    const { answer, tell } = watch(false);
    tell(true);
    window.dispatchEvent(event());
    expect(answer()).toBe(false);
    expect(answer(), 'it stays closed').toBe(false);
    tell(true);
    expect(answer(), 'told again').toBe(true);
  });

  it.each([
    { name: 'a key press', event: () => keydown(), other: pointerdown },
    { name: 'a pointer press', event: pointerdown, other: () => keydown() },
  ])('$name closes it each time it opens, and so does the other kind after it [sws-6.4]', ({
    event,
    other,
  }) => {
    const { answer, tell } = watch(false);
    tell(true);
    window.dispatchEvent(event());
    expect(answer(), 'first press').toBe(false);
    tell(true);
    expect(answer(), 'told a second time').toBe(true);
    window.dispatchEvent(event());
    expect(answer(), 'the same kind again').toBe(false);
    tell(true);
    expect(answer(), 'told a third time').toBe(true);
    window.dispatchEvent(other());
    expect(answer(), 'the other kind').toBe(false);
  });

  it('a press closes the state the window was created with [sws-6.4]', () => {
    const { answer } = watch(true);
    window.dispatchEvent(keydown());
    expect(answer()).toBe(false);
  });

  it.each([
    { name: 'an OS repeat of a held key', event: () => keydown(true) },
    { name: 'a keyup', event: () => new KeyboardEvent('keyup', { code: 'KeyD', bubbles: true }) },
    {
      name: 'a keypress',
      event: () => new KeyboardEvent('keypress', { code: 'KeyD', bubbles: true }),
    },
    { name: 'a pointerup', event: () => new PointerEvent('pointerup', { bubbles: true }) },
    { name: 'a mousemove', event: () => new MouseEvent('mousemove', { bubbles: true }) },
  ])('$name is no press: it stays open, and a key press closes it [sws-6.4]', ({ event }) => {
    const { answer } = watch(true);
    window.dispatchEvent(event());
    expect(answer()).toBe(true);
    window.dispatchEvent(keydown());
    expect(answer(), 'control').toBe(false);
  });

  it.each([
    { name: 'a key press', event: () => keydown(), type: 'keydown', capture: false },
    { name: 'a key press', event: () => keydown(), type: 'keydown', capture: true },
    { name: 'a pointer press', event: pointerdown, type: 'pointerdown', capture: false },
    { name: 'a pointer press', event: pointerdown, type: 'pointerdown', capture: true },
  ])('$name is heard though a page listener (capture $capture) stops it [sws-6.4]', ({
    event,
    type,
    capture,
  }) => {
    const { answer } = watch(true);
    const parent = document.createElement('div');
    const child = document.createElement('button');
    parent.append(child);
    document.body.append(parent);
    parent.addEventListener(type, (e) => e.stopPropagation(), capture);
    child.dispatchEvent(event());
    expect(answer()).toBe(false);
  });

  it('a press while closed leaves it closed [sws-6.4]', () => {
    const { answer } = watch(false);
    window.dispatchEvent(keydown());
    window.dispatchEvent(pointerdown());
    expect(answer()).toBe(false);
  });
});

const boom = (): never => {
  throw new Error('refused (test)');
};

describe('overlayReason', () => {
  it('holds while the member answers true, asked anew each time [sws-6.3]', () => {
    let open = false;
    const reason = overlayReason(() => () => open);
    expect(reason()).toBe(false);
    open = true;
    expect(reason()).toBe(true);
    open = false;
    expect(reason()).toBe(false);
  });

  it('sees a member that appears later [sws-6.3]', () => {
    let member: unknown;
    const reason = overlayReason(() => member);
    expect(reason()).toBe(false);
    member = () => true;
    expect(reason()).toBe(true);
  });

  it.each<{ label: string; verb: () => unknown }>([
    { label: 'there is no member', verb: () => undefined },
    { label: 'the member is true itself', verb: () => true },
    { label: 'reading the member throws', verb: boom },
    { label: 'the member throws', verb: () => boom },
    { label: 'it answers false', verb: () => () => false },
    { label: 'it answers 1', verb: () => () => 1 },
    { label: "it answers 'true'", verb: () => () => 'true' },
    { label: 'it answers an object', verb: () => () => ({}) },
    { label: 'it answers null', verb: () => () => null },
    { label: 'it answers a Promise of true', verb: () => () => Promise.resolve(true) },
  ])('does not hold when $label [sws-6.3]', ({ verb }) => {
    expect(overlayReason(verb)()).toBe(false);
  });

  it('does not hold for a rejected Promise, whose rejection is not left unhandled [sws-6.3]', async () => {
    const unhandled: unknown[] = [];
    const listener = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', listener);
    try {
      const reason = overlayReason(() => () => Promise.reject(new Error('refused (test)')));
      expect(reason()).toBe(false);
      // Node reports an unhandled rejection before the next macrotask.
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', listener);
    }
  });
});

describe('overlayOpen', () => {
  const setBridge = (bridge: unknown): void => {
    (globalThis as Record<string, unknown>)[SHELL_HOST_GLOBAL] = bridge;
  };

  it('is false with no bridge, and follows a bridge that appears later [sws-6.3]', () => {
    expect(overlayOpen()).toBe(false);
    let open = true;
    setBridge({ overlayOpen: () => open });
    expect(overlayOpen()).toBe(true);
    open = false;
    expect(overlayOpen()).toBe(false);
  });

  it('is false for a bridge without the member [sws-6.3]', () => {
    setBridge({ saveFile: () => 'saved' });
    expect(overlayOpen()).toBe(false);
  });

  it('is false for a bridge whose member cannot be read [sws-6.3]', () => {
    setBridge(Object.defineProperty({}, 'overlayOpen', { get: boom, enumerable: true }));
    expect(overlayOpen()).toBe(false);
  });
});

describe('watchOverlay: while a keyboard request is pending', () => {
  /** A watch created open, whose keyboard request is pending until the test says otherwise. */
  function watchTyping(open = true, pending = true) {
    const listeners: ((message: unknown) => void)[] = [];
    const request = { pending };
    const answer = watchOverlay({
      open,
      told: (listener) => {
        listeners.push(listener);
      },
      presses: window,
      typing: () => request.pending,
    });
    const tell = (message: unknown): void => {
      expect(listeners, 'the watch listens once, at once').toHaveLength(1);
      listeners[0](message);
    };
    return { answer, tell, request };
  }

  it('a key press leaves it open, each time [sws-7.2]', () => {
    const { answer } = watchTyping();
    window.dispatchEvent(keydown());
    expect(answer(), 'first key').toBe(true);
    window.dispatchEvent(keydown());
    expect(answer(), 'second key').toBe(true);
  });

  it('a pointer press closes it [sws-7.2]', () => {
    const { answer } = watchTyping();
    window.dispatchEvent(pointerdown());
    expect(answer()).toBe(false);
  });

  it('whether a request is pending is asked at each key press [sws-7.2]', () => {
    const { answer, tell, request } = watchTyping();
    window.dispatchEvent(keydown());
    expect(answer(), 'pending').toBe(true);
    request.pending = false;
    expect(answer(), 'the end of the request is no press').toBe(true);
    window.dispatchEvent(keydown());
    expect(answer(), 'pending no more').toBe(false);
    tell(true);
    request.pending = true;
    window.dispatchEvent(keydown());
    expect(answer(), 'pending again').toBe(true);
  });

  it('a message false still closes it, and a message true opens it again [sws-7.2]', () => {
    const { answer, tell } = watchTyping();
    tell(false);
    expect(answer()).toBe(false);
    window.dispatchEvent(keydown());
    expect(answer(), 'a key press does not open it').toBe(false);
    tell(true);
    expect(answer()).toBe(true);
    window.dispatchEvent(keydown());
    expect(answer(), 'open again, still typing').toBe(true);
  });

  it('a watch told of no keyboard closes on a key press, as before [sws-7.2]', () => {
    const { answer } = watch(true);
    window.dispatchEvent(keydown());
    expect(answer()).toBe(false);
  });

  /** An overlay told open while a request was pending, whose request then ended with no report. */
  function watchPastTheBound() {
    const watched = watchTyping(false, true);
    watched.tell(true);
    watched.request.pending = false;
    return watched;
  }

  it('an overlay that opened for the keyboard stays open at every key after its request ended [sws-10.5]', () => {
    const { answer } = watchPastTheBound();
    expect(answer(), 'the end of the request').toBe(true);
    window.dispatchEvent(keydown());
    expect(answer(), 'first key').toBe(true);
    window.dispatchEvent(keydown(true));
    window.dispatchEvent(keydown());
    expect(answer(), 'later keys').toBe(true);
  });

  it.each<{ name: string; close: (tell: (message: unknown) => void) => void }>([
    { name: 'a pointer press', close: () => window.dispatchEvent(pointerdown()) },
    { name: 'a message false', close: (tell) => tell(false) },
    { name: 'a message undefined', close: (tell) => tell(undefined) },
    { name: "a message 'true'", close: (tell) => tell('true') },
  ])('$name closes the keyboard`s overlay after its request ended, and a key closes the next opening [sws-10.5]', ({
    close,
  }) => {
    const { answer, tell } = watchPastTheBound();
    window.dispatchEvent(keydown());
    expect(answer(), 'a key leaves it open').toBe(true);
    close(tell);
    expect(answer(), 'closed').toBe(false);
    tell(true);
    expect(answer(), 'the next opening').toBe(true);
    window.dispatchEvent(keydown());
    expect(answer(), 'a key closes the next opening').toBe(false);
  });

  it('a second message true after the request ended leaves it the keyboard`s [sws-10.5]', () => {
    const { answer, tell } = watchPastTheBound();
    tell(true);
    window.dispatchEvent(keydown());
    expect(answer(), 'a key').toBe(true);
    window.dispatchEvent(pointerdown());
    expect(answer(), 'control: a pointer press').toBe(false);
  });

  it('a second message true while a request is pending makes an open overlay the keyboard`s [sws-10.5]', () => {
    const { answer, tell, request } = watchTyping(false, false);
    tell(true);
    request.pending = true;
    tell(true);
    request.pending = false;
    window.dispatchEvent(keydown());
    expect(answer()).toBe(true);
  });

  it('an overlay that opened with no request pending closes on a key once a later request has ended [sws-10.5]', () => {
    const { answer, tell, request } = watchTyping(false, false);
    tell(true);
    request.pending = true;
    window.dispatchEvent(keydown());
    expect(answer(), 'a key while the request is pending').toBe(true);
    request.pending = false;
    window.dispatchEvent(keydown(true));
    expect(answer(), 'an OS repeat is no press').toBe(true);
    window.dispatchEvent(keydown());
    expect(answer(), 'a key after it').toBe(false);
  });

  it('a request that ended before the overlay opened does not make that opening the keyboard`s [sws-10.5]', () => {
    const { answer, tell, request } = watchTyping(false, true);
    window.dispatchEvent(keydown());
    expect(answer(), 'a pending request opens nothing').toBe(false);
    request.pending = false;
    tell(true);
    expect(answer(), 'told open').toBe(true);
    window.dispatchEvent(keydown());
    expect(answer(), 'a key').toBe(false);
  });
});
