// @vitest-environment happy-dom
// Pad typing: a pad press, and nothing else, asks a shell for its keyboard over a field; the
// request is pending until the shell answers or the field loses the focus while its window keeps
// it. The game's own instance is imported afresh per test, so no request outlives its test.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FieldRect, KeyboardAnswer } from '../platform/keyboard';
import { SHELL_HOST_GLOBAL } from '../platform/shellHost';
import { createPadTyping } from './padTyping';

const RECT: FieldRect = Object.freeze({ x: 26, y: 133, width: 177, height: 21 });
const OTHER_RECT: FieldRect = Object.freeze({ x: 40, y: 300, width: 90, height: 18 });

/** A promise the test settles by hand. */
function deferred() {
  let resolve: (answer: KeyboardAnswer) => void = () => undefined;
  let reject: (reason: unknown) => void = () => undefined;
  const promise = new Promise<KeyboardAnswer>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

type Request = ReturnType<typeof deferred>;

/** One macrotask turn: every microtask has run. */
function nextTurn(): Promise<void> {
  return new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
}

/** What `document.hasFocus()` answers from here on. */
function windowFocus(has: boolean): { has: boolean } {
  const focus = { has };
  vi.spyOn(document, 'hasFocus').mockImplementation(() => focus.has);
  return focus;
}

/** A field of the page, drawn at `rect`. */
function addField(rect: FieldRect = RECT): HTMLInputElement {
  const field = document.createElement('input');
  const box = { ...rect, left: rect.x, top: rect.y, right: rect.x + rect.width };
  vi.spyOn(field, 'getBoundingClientRect').mockReturnValue({
    ...box,
    bottom: rect.y + rect.height,
  } as DOMRect);
  document.body.append(field);
  return field;
}

/** Pad typing over a shell whose every answer the test gives by hand. */
function rig() {
  const asked: Request[] = [];
  const show = vi.fn((_field: FieldRect): Promise<KeyboardAnswer> | undefined => {
    const request = deferred();
    asked.push(request);
    return request.promise;
  });
  const typing = createPadTyping(show);
  const field = addField();
  field.focus();
  const padAsks = (target: HTMLElement): void => {
    typing.duringPadPress(() => {
      typing.askForKeyboard(target);
    });
  };
  return { asked, show, typing, field, padAsks };
}

/** The ways a shell ends a request. */
const ENDS: { label: string; end: (request: Request) => void }[] = [
  { label: 'the answer closed', end: (request) => request.resolve('closed') },
  { label: 'the answer unavailable', end: (request) => request.resolve('unavailable') },
  { label: 'the answer busy', end: (request) => request.resolve('busy') },
  { label: 'a rejection', end: (request) => request.reject(new Error('refused (test)')) },
];

beforeEach(() => {
  windowFocus(true);
});

afterEach(() => {
  vi.restoreAllMocks();
  document.body.replaceChildren();
  delete (globalThis as Record<string, unknown>)[SHELL_HOST_GLOBAL];
});

describe('createPadTyping: what asks', () => {
  it('a pad press asks once, with the rectangle of the field [sws-7.1]', () => {
    const { show, typing, field, padAsks } = rig();
    expect(typing.pending(), 'before').toBe(false);
    padAsks(field);
    expect(show.mock.calls).toEqual([[{ x: 26, y: 133, width: 177, height: 21 }]]);
  });

  it('outside a pad press nothing is asked and nothing is pending [sws-7.1]', () => {
    const { show, typing, field } = rig();
    typing.askForKeyboard(field);
    expect(show).not.toHaveBeenCalled();
    expect(typing.pending()).toBe(false);
  });

  it('once the pad press is routed an ask does nothing, until the next one [sws-7.1]', () => {
    const { show, typing, field, padAsks } = rig();
    typing.duringPadPress(() => undefined);
    typing.askForKeyboard(field);
    expect(show).not.toHaveBeenCalled();
    expect(typing.pending()).toBe(false);
    padAsks(field);
    expect(show, 'control: a pad press').toHaveBeenCalledTimes(1);
  });

  it('a routing that throws lets the error through, and an ask after it does nothing [sws-7.1]', () => {
    const { show, typing, field } = rig();
    const boom = new Error('routing failed (test)');
    let caught: unknown;
    try {
      typing.duringPadPress(() => {
        throw boom;
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBe(boom);
    typing.askForKeyboard(field);
    expect(show).not.toHaveBeenCalled();
    expect(typing.pending()).toBe(false);
  });

  it('duringPadPress runs the routing once and answers what it answers [sws-7.1]', () => {
    const { typing } = rig();
    const answer = { routed: true };
    const route = vi.fn(() => answer);
    expect(typing.duringPadPress(route)).toBe(answer);
    expect(route).toHaveBeenCalledTimes(1);
  });
});

describe('createPadTyping: while a request is pending', () => {
  it('is pending from the ask until the shell answers [sws-7.2]', async () => {
    const { asked, typing, field, padAsks } = rig();
    padAsks(field);
    expect(typing.pending(), 'at once').toBe(true);
    await nextTurn();
    expect(typing.pending(), 'still unanswered').toBe(true);
    asked[0].resolve('closed');
    await nextTurn();
    expect(typing.pending(), 'answered').toBe(false);
  });

  it('is pending already for the rest of the pad press that asked [sws-7.2]', () => {
    const { typing, field } = rig();
    const pending = typing.duringPadPress(() => {
      typing.askForKeyboard(field);
      return typing.pending();
    });
    expect(pending).toBe(true);
  });

  it('a second ask for the same field does not reach the shell [sws-7.2]', () => {
    const { show, typing, field, padAsks } = rig();
    padAsks(field);
    padAsks(field);
    expect(show).toHaveBeenCalledTimes(1);
    expect(typing.pending()).toBe(true);
  });

  it('a second ask for another field does not reach the shell [sws-7.2]', async () => {
    const { asked, show, typing, field, padAsks } = rig();
    const other = addField(OTHER_RECT);
    padAsks(field);
    padAsks(other);
    expect(show).toHaveBeenCalledTimes(1);
    expect(typing.pending(), 'the first is still the one pending').toBe(true);
    asked[0].resolve('closed');
    await nextTurn();
    expect(typing.pending()).toBe(false);
  });
});

describe('createPadTyping: how a request ends', () => {
  it.each(ENDS)('$label ends it, and the next pad press asks again [sws-7.3]', async ({ end }) => {
    const { asked, show, typing, field, padAsks } = rig();
    padAsks(field);
    expect(typing.pending()).toBe(true);
    end(asked[0]);
    await nextTurn();
    expect(typing.pending()).toBe(false);
    padAsks(field);
    expect(show).toHaveBeenCalledTimes(2);
    expect(typing.pending()).toBe(true);
  });

  it.each<{ label: string; lose: (field: HTMLElement) => void }>([
    { label: 'another field takes the focus', lose: () => addField(OTHER_RECT).focus() },
    { label: 'the field is blurred', lose: (field) => field.blur() },
    { label: 'the field is removed', lose: (field) => field.remove() },
  ])('it ends when $label while the window has the focus [sws-7.3]', ({ lose }) => {
    const { typing, field, padAsks } = rig();
    padAsks(field);
    expect(typing.pending()).toBe(true);
    lose(field);
    expect(typing.pending()).toBe(false);
  });

  it('a request given up stays ended when the focus returns to its field [sws-7.3]', () => {
    const { show, typing, field, padAsks } = rig();
    padAsks(field);
    addField(OTHER_RECT).focus();
    expect(typing.pending()).toBe(false);
    field.focus();
    expect(typing.pending()).toBe(false);
    padAsks(field);
    expect(show, 'a pad press asks again').toHaveBeenCalledTimes(2);
  });

  it('a pad press on another field that took the focus asks at once [sws-7.3]', () => {
    const { show, typing, field, padAsks } = rig();
    padAsks(field);
    const other = addField(OTHER_RECT);
    other.focus();
    padAsks(other);
    expect(show.mock.calls).toEqual([[{ ...RECT }], [{ ...OTHER_RECT }]]);
    expect(typing.pending()).toBe(true);
  });

  it.each(ENDS)('$label to a request given up does not end a newer one [sws-7.3]', async ({
    end,
  }) => {
    const { asked, typing, field, padAsks } = rig();
    padAsks(field);
    const other = addField(OTHER_RECT);
    other.focus();
    expect(typing.pending(), 'given up').toBe(false);
    padAsks(other);
    expect(asked).toHaveLength(2);
    end(asked[0]);
    await nextTurn();
    expect(typing.pending(), 'the newer one').toBe(true);
    end(asked[1]);
    await nextTurn();
    expect(typing.pending(), 'control: its own answer').toBe(false);
  });

  it('it stays pending while the window lacks the focus, and after it returns to the field [sws-7.3]', () => {
    const { typing, field, padAsks } = rig();
    const focus = windowFocus(true);
    padAsks(field);
    focus.has = false;
    expect(typing.pending(), 'the field holds the focus').toBe(true);
    field.blur();
    expect(typing.pending(), 'nothing holds it').toBe(true);
    const other = addField(OTHER_RECT);
    other.focus();
    expect(typing.pending(), 'another field holds it').toBe(true);
    field.focus();
    focus.has = true;
    expect(typing.pending(), 'the window is back, on the field').toBe(true);
    other.focus();
    expect(typing.pending(), 'control: the window keeps the focus').toBe(false);
  });

  it('the shell`s answer ends it while the window lacks the focus [sws-7.3]', async () => {
    const { asked, typing, field, padAsks } = rig();
    const focus = windowFocus(true);
    padAsks(field);
    focus.has = false;
    asked[0].resolve('closed');
    await nextTurn();
    expect(typing.pending()).toBe(false);
  });
});

describe('createPadTyping: where no keyboard is shown', () => {
  it('nothing is pending, at once, when no shell offers a keyboard [sws-7.2]', () => {
    const show = vi.fn((_field: FieldRect): Promise<KeyboardAnswer> | undefined => undefined);
    const typing = createPadTyping(show);
    const field = addField();
    field.focus();
    const pending = typing.duringPadPress(() => {
      typing.askForKeyboard(field);
      return typing.pending();
    });
    expect(pending, 'in the pad press').toBe(false);
    expect(typing.pending(), 'after it').toBe(false);
    typing.duringPadPress(() => {
      typing.askForKeyboard(field);
    });
    expect(show, 'the next pad press asks again').toHaveBeenCalledTimes(2);
  });

  it('nothing is pending, and nothing throws, when asking the shell throws [sws-7.2]', () => {
    const show = vi.fn((_field: FieldRect): Promise<KeyboardAnswer> | undefined => {
      throw new Error('refused (test)');
    });
    const typing = createPadTyping(show);
    const field = addField();
    field.focus();
    expect(() => {
      typing.duringPadPress(() => {
        typing.askForKeyboard(field);
      });
    }).not.toThrow();
    expect(show).toHaveBeenCalledTimes(1);
    expect(typing.pending()).toBe(false);
  });

  it.each(ENDS)('the text of the field is as it was after $label [sws-7.3]', async ({ end }) => {
    const { asked, field, padAsks } = rig();
    field.value = 'Ada';
    padAsks(field);
    expect(field.value, 'asked').toBe('Ada');
    end(asked[0]);
    await nextTurn();
    expect(field.value, 'answered').toBe('Ada');
  });
});

describe('the game`s pad typing, over the page global', () => {
  /** The module afresh, with a focused field and a pad press that asks for it. */
  async function game() {
    vi.resetModules();
    const m = await import('./padTyping');
    const field = addField();
    field.focus();
    const padAsks = (): void => {
      m.duringPadPress(() => {
        m.askForKeyboard(field);
      });
    };
    return { m, field, padAsks };
  }

  const setBridge = (bridge: unknown): void => {
    (globalThis as Record<string, unknown>)[SHELL_HOST_GLOBAL] = bridge;
  };

  it('leaves nothing pending in a browser, which has no bridge [sws-7.2]', async () => {
    const { m, field, padAsks } = await game();
    field.value = 'Ada';
    padAsks();
    expect(m.keyboardPending()).toBe(false);
    expect(field.value).toBe('Ada');
  });

  it.each([
    { label: 'without the verb', bridge: { saveFile: () => 'saved' } },
    { label: 'whose verb is not a function', bridge: { showKeyboard: 'closed' } },
  ])('leaves nothing pending with a bridge $label [sws-7.2]', async ({ bridge }) => {
    setBridge(bridge);
    const { m, padAsks } = await game();
    padAsks();
    expect(m.keyboardPending()).toBe(false);
  });

  it('asks the bridge with the four numbers, pending until it answers [sws-7.1]', async () => {
    const request = deferred();
    const showKeyboard = vi.fn((_field: object) => request.promise);
    setBridge({ showKeyboard });
    const { m, field, padAsks } = await game();
    m.askForKeyboard(field);
    expect(showKeyboard, 'no pad press').not.toHaveBeenCalled();
    padAsks();
    expect(showKeyboard.mock.calls).toEqual([[{ x: 26, y: 133, width: 177, height: 21 }]]);
    expect(m.keyboardPending()).toBe(true);
    request.resolve('closed');
    await nextTurn();
    expect(m.keyboardPending()).toBe(false);
  });

  it('reads the bridge at each ask: one that appears later is asked [sws-7.1]', async () => {
    const { m, padAsks } = await game();
    padAsks();
    expect(m.keyboardPending(), 'no bridge yet').toBe(false);
    const request = deferred();
    const showKeyboard = vi.fn((_field: object) => request.promise);
    setBridge({ showKeyboard });
    padAsks();
    expect(showKeyboard).toHaveBeenCalledTimes(1);
    expect(m.keyboardPending()).toBe(true);
  });
});
