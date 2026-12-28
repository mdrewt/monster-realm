// @vitest-environment happy-dom
// Pad typing: a pad press, and nothing else, asks a shell for its keyboard over a field; the
// request is pending until the shell answers or the field loses the focus while its window keeps
// it. A shell that shows none leaves the field to the page's own keyboard. The game's own instance
// is imported afresh per test, so neither a request nor an open keyboard outlives its test.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PAD_DEFAULT_BINDINGS } from '../input/padBindings';
import { padGlyph } from '../input/padGlyphs';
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

/** Pad typing over a shell whose every answer the test gives by hand. `typeHere` records the fields
 *  handed to the page's own keyboard, `pendingThen` whether a request was pending at each call. */
function rig() {
  const asked: Request[] = [];
  const show = vi.fn((_field: FieldRect): Promise<KeyboardAnswer> | undefined => {
    const request = deferred();
    asked.push(request);
    return request.promise;
  });
  const pendingThen: boolean[] = [];
  const typeHere = vi.fn((_field: HTMLElement): void => {
    pendingThen.push(typing.pending());
  });
  const typing = createPadTyping(show, typeHere);
  const field = addField();
  field.focus();
  const padAsks = (target: HTMLElement): void => {
    typing.duringPadPress(() => {
      typing.askForKeyboard(target);
    });
  };
  return { asked, show, typing, typeHere, pendingThen, field, padAsks };
}

interface End {
  readonly label: string;
  readonly end: (request: Request) => void;
}

/** The ways a shell ends a request for which it showed no keyboard. */
const NOT_SHOWN: End[] = [
  { label: 'the answer unavailable', end: (request) => request.resolve('unavailable') },
  { label: 'a rejection', end: (request) => request.reject(new Error('refused (test)')) },
];

/** The answers of a shell whose keyboard was shown, or may still be. */
const SHOWN: End[] = [
  { label: 'the answer closed', end: (request) => request.resolve('closed') },
  { label: 'the answer busy', end: (request) => request.resolve('busy') },
];

/** The ways a shell ends a request. */
const ENDS: End[] = [...SHOWN, ...NOT_SHOWN];

beforeEach(() => {
  windowFocus(true);
});

afterEach(() => {
  vi.restoreAllMocks();
  document.body.replaceChildren();
  localStorage.clear();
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
    const typing = createPadTyping(show, () => undefined);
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
    const typing = createPadTyping(show, () => undefined);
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

describe('createPadTyping: a field left to the page`s own keyboard', () => {
  it.each<{ label: string; show: (field: FieldRect) => undefined }>([
    { label: 'answers nothing', show: () => undefined },
    {
      label: 'throws',
      show: () => {
        throw new Error('refused (test)');
      },
    },
  ])('a shell that $label hands the field over once, inside the pad press, with nothing pending [sws-10.1]', ({
    show,
  }) => {
    const pendingThen: boolean[] = [];
    const typeHere = vi.fn((_field: HTMLElement): void => {
      pendingThen.push(typing.pending());
    });
    const typing = createPadTyping(show, typeHere);
    const field = addField();
    field.focus();
    const callsInside = typing.duringPadPress(() => {
      typing.askForKeyboard(field);
      return typeHere.mock.calls.length;
    });
    expect(callsInside, 'inside the pad press').toBe(1);
    expect(typeHere.mock.calls).toEqual([[field]]);
    expect(typeHere.mock.calls[0][0], 'the very field').toBe(field);
    expect(pendingThen).toEqual([false]);
  });

  it.each(NOT_SHOWN)('$label hands the field over once, with nothing pending [sws-10.1]', async ({
    end,
  }) => {
    const { asked, typeHere, pendingThen, field, padAsks } = rig();
    padAsks(field);
    await nextTurn();
    expect(typeHere, 'unanswered').not.toHaveBeenCalled();
    end(asked[0]);
    await nextTurn();
    expect(typeHere).toHaveBeenCalledTimes(1);
    expect(typeHere.mock.calls[0][0]).toBe(field);
    expect(pendingThen).toEqual([false]);
  });

  it.each(SHOWN)('$label hands nothing over [sws-10.1]', async ({ end }) => {
    const { asked, typing, typeHere, field, padAsks } = rig();
    padAsks(field);
    end(asked[0]);
    await nextTurn();
    expect(typing.pending(), 'precondition: answered').toBe(false);
    expect(typeHere).not.toHaveBeenCalled();
    padAsks(field);
    asked[1].resolve('unavailable');
    await nextTurn();
    expect(typeHere, 'control: unavailable').toHaveBeenCalledTimes(1);
  });

  it.each(
    NOT_SHOWN,
  )('$label hands nothing over once another field holds the focus [sws-10.1]', async ({ end }) => {
    const { asked, typeHere, field, padAsks } = rig();
    padAsks(field);
    const other = addField(OTHER_RECT);
    other.focus();
    end(asked[0]);
    await nextTurn();
    expect(typeHere).not.toHaveBeenCalled();
    padAsks(other);
    end(asked[1]);
    await nextTurn();
    expect(typeHere.mock.calls.length, 'control: the focused field').toBe(1);
    expect(typeHere.mock.calls[0][0]).toBe(other);
  });

  it('unavailable hands nothing over when the field lost the focus in a window that lacks it [sws-10.1]', async () => {
    const { asked, typeHere, field, padAsks } = rig();
    const focus = windowFocus(true);
    padAsks(field);
    focus.has = false;
    field.blur();
    asked[0].resolve('unavailable');
    await nextTurn();
    expect(typeHere).not.toHaveBeenCalled();
    field.focus();
    padAsks(field);
    asked[1].resolve('unavailable');
    await nextTurn();
    expect(typeHere, 'control: the field focused').toHaveBeenCalledTimes(1);
  });

  it('unavailable hands the field over while the window lacks the focus and the field keeps it [sws-10.1]', async () => {
    const { asked, typeHere, field, padAsks } = rig();
    const focus = windowFocus(true);
    padAsks(field);
    focus.has = false;
    asked[0].resolve('unavailable');
    await nextTurn();
    expect(typeHere).toHaveBeenCalledTimes(1);
  });

  it.each(
    NOT_SHOWN,
  )('$label to a request given up hands nothing over, the focus back on its field [sws-10.1]', async ({
    end,
  }) => {
    const { asked, typing, typeHere, field, padAsks } = rig();
    padAsks(field);
    addField(OTHER_RECT).focus();
    expect(typing.pending(), 'precondition: given up').toBe(false);
    field.focus();
    end(asked[0]);
    await nextTurn();
    expect(typeHere).not.toHaveBeenCalled();
    padAsks(field);
    end(asked[1]);
    await nextTurn();
    expect(typeHere, 'control: a request still pending').toHaveBeenCalledTimes(1);
  });

  it.each(
    NOT_SHOWN,
  )('$label to a request given up hands nothing over while a newer one for the same field is pending [sws-10.1]', async ({
    end,
  }) => {
    const { asked, typing, typeHere, field, padAsks } = rig();
    padAsks(field);
    addField(OTHER_RECT).focus();
    expect(typing.pending(), 'precondition: given up').toBe(false);
    field.focus();
    padAsks(field);
    end(asked[0]);
    await nextTurn();
    expect(typeHere).not.toHaveBeenCalled();
    expect(typing.pending(), 'the newer one').toBe(true);
    end(asked[1]);
    await nextTurn();
    expect(typeHere, 'control: its own answer').toHaveBeenCalledTimes(1);
  });

  it('an ask outside a pad press hands nothing over [sws-10.1]', () => {
    const typeHere = vi.fn((_field: HTMLElement): void => undefined);
    const typing = createPadTyping(() => undefined, typeHere);
    const field = addField();
    field.focus();
    typing.askForKeyboard(field);
    expect(typeHere).not.toHaveBeenCalled();
    typing.duringPadPress(() => {
      typing.askForKeyboard(field);
    });
    expect(typeHere, 'control: a pad press').toHaveBeenCalledTimes(1);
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

  it.each<{ label: string; bridge: object | undefined }>([
    { label: 'no bridge', bridge: undefined },
    { label: 'a bridge without the verb', bridge: { saveFile: () => 'saved' } },
    {
      label: 'a verb that answers unavailable',
      bridge: { showKeyboard: () => Promise.resolve('unavailable') },
    },
    {
      label: 'a verb that rejects',
      bridge: { showKeyboard: () => Promise.reject(new Error('refused (test)')) },
    },
    {
      label: 'a verb that throws',
      bridge: {
        showKeyboard: () => {
          throw new Error('refused (test)');
        },
      },
    },
  ])('$label: the page`s own keyboard opens, the text of the field as it was [sws-10.1]', async ({
    bridge,
  }) => {
    if (bridge !== undefined) setBridge(bridge);
    const { m, field, padAsks } = await game();
    field.value = 'Ada';
    expect(m.padKeyboard.isOpen(), 'before').toBe(false);
    padAsks();
    await nextTurn();
    expect(m.padKeyboard.isOpen()).toBe(true);
    expect(field.value).toBe('Ada');
    expect(document.activeElement, 'the field keeps the focus').toBe(field);
    expect(m.keyboardPending()).toBe(false);
  });

  it.each([
    'closed',
    'busy',
  ])('a verb that answers %s opens no keyboard of the page`s [sws-10.1]', async (answer) => {
    setBridge({ showKeyboard: () => Promise.resolve(answer) });
    const { m, padAsks } = await game();
    padAsks();
    await nextTurn();
    expect(m.keyboardPending(), 'precondition: answered').toBe(false);
    expect(m.padKeyboard.isOpen()).toBe(false);
    setBridge({ showKeyboard: () => Promise.resolve('unavailable') });
    padAsks();
    await nextTurn();
    expect(m.padKeyboard.isOpen(), 'control: unavailable').toBe(true);
  });

  /** The key of the open keyboard that `data-key` names. */
  function keyNamed(name: string): HTMLElement {
    const key = document.querySelector<HTMLElement>(`.mr-key[data-key="${name}"]`);
    if (key === null) throw new Error(`no key ${name}`);
    return key;
  }

  /** The glyph the key shows, or null. */
  const glyphOf = (name: string): string | null =>
    keyNamed(name).querySelector('.mr-chip-key')?.textContent ?? null;

  const hintText = (): string => document.querySelector('.mr-keys-hint')?.textContent ?? '';

  it.each([
    'en',
    'fr',
  ])('its words are the catalog`s, in the current locale %s [sws-10.1]', async (locale) => {
    const { padAsks } = await game();
    const { setLocale, t } = await import('../ui/i18n/resolver');
    setLocale(locale);
    padAsks();
    expect(hintText()).toContain(t('pad.keys.type'));
    expect(keyNamed('shift').textContent).toContain(t('pad.keys.shift'));
    expect(keyNamed('space').textContent).toContain(t('pad.keys.space'));
    expect(keyNamed('delete').textContent).toContain(t('pad.keys.delete'));
    expect(keyNamed('done').textContent).toContain(t('chrome.chip.done'));
    expect(keyNamed('close').textContent).toContain(t('chrome.chip.close'));
    expect(keyNamed('page').textContent, 'on the letters').toContain(t('pad.keys.symbols'));
    keyNamed('page').click();
    expect(keyNamed('page').textContent, 'on the symbols').toContain(t('pad.keys.letters'));
  });

  it('its glyphs are the pad`s, the last press a key`s [sws-10.1]', async () => {
    const { padAsks } = await game();
    const { noteInputSource } = await import('./inputState');
    noteInputSource('keys');
    padAsks();
    expect(hintText()).toContain(padGlyph(0));
    expect(['space', 'left', 'right', 'delete', 'done', 'close'].map(glyphOf)).toEqual(
      [3, 4, 5, 2, 9, 1].map(padGlyph),
    );
  });

  it('its glyphs follow a changed pad table, and a button with no binding shows none [sws-10.1]', async () => {
    const { padAsks } = await game();
    const { applyPadBindings } = await import('./inputState');
    applyPadBindings({
      buttons: { ...PAD_DEFAULT_BINDINGS.buttons, A: [10], Y: [11], X: [] },
      accels: PAD_DEFAULT_BINDINGS.accels,
    });
    padAsks();
    expect(hintText()).toContain(padGlyph(10));
    expect(glyphOf('space')).toBe(padGlyph(11));
    expect(glyphOf('delete')).toBeNull();
    expect(glyphOf('close'), 'control: a button left as it is').toBe(padGlyph(1));
  });
});
