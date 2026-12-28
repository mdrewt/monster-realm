// @vitest-environment happy-dom
// The page's own on-screen keyboard: a pad works it through `press` alone, and it edits the field
// it was opened over. The tests read the keyboard's DOM and the field, as a player sees them.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type ButtonEdge, VBUTTONS, type VButton } from '../input/buttons';
import { createPadKeyboard, type PadKeyboard } from './padKeyboard';

type TextField = HTMLInputElement | HTMLTextAreaElement;

const WORDS = {
  type: 'w-type',
  shift: 'w-shift',
  symbols: 'w-symbols',
  letters: 'w-letters',
  space: 'w-space',
  delete: 'w-delete',
  done: 'w-done',
  close: 'w-close',
};

const LETTERS = ['1234567890', 'qwertyuiop', "asdfghjkl'", 'zxcvbnm,.-', 'àâæçéèêëîïôœùûüÿ'];
const SYMBOLS = ['1234567890', '!?.,:;\'"', '@#$%&*+-', '=/\\|_~^`', '()[]{}<>'];

const ASCII = Array.from({ length: 0x7e - 0x20 + 1 }, (_, n) => String.fromCharCode(0x20 + n));
const FRENCH = Array.from('àâæçéèêëîïôœùûüÿÀÂÆÇÉÈÊËÎÏÔŒÙÛÜŸ');
const EMOJI = String.fromCodePoint(0x1f600);

/** What `document.hasFocus()` answers from here on. */
function windowFocus(has: boolean): { has: boolean } {
  const focus = { has };
  vi.spyOn(document, 'hasFocus').mockImplementation(() => focus.has);
  return focus;
}

interface FieldSetup {
  value?: string;
  /** The selection; the end of the text when left out. */
  start?: number;
  end?: number;
  type?: string;
  max?: number;
  textarea?: boolean;
}

/** A text field in a section of its own, focused. */
function addField(setup: FieldSetup = {}): TextField {
  const field: TextField = document.createElement(setup.textarea ? 'textarea' : 'input');
  if (field instanceof HTMLInputElement) field.type = setup.type ?? 'text';
  if (setup.max !== undefined) field.maxLength = setup.max;
  field.value = setup.value ?? '';
  const frame = document.createElement('section');
  frame.append(field);
  document.body.append(frame);
  if (setup.start !== undefined) field.setSelectionRange(setup.start, setup.end ?? setup.start);
  field.focus();
  return field;
}

/** A keyboard open over a new field; `inputs` are the `input` events that reach the field's
 *  parent, and `log` the closes and the keydowns that reach it, in order. */
function rig(setup: FieldSetup = {}) {
  const field = addField(setup);
  const frame = field.parentElement as HTMLElement;
  const inputs: string[] = [];
  const log: string[] = [];
  frame.addEventListener('input', (event) => {
    const { inputType, data } = event as InputEvent;
    inputs.push(`${inputType}:${data ?? ''}`);
  });
  const words = { ...WORDS };
  const glyphs = { of: (button: VButton): string => `g${button}` };
  const closed = vi.fn(() => {
    log.push('closed');
  });
  const keyboard = createPadKeyboard({
    words: () => words,
    glyph: (button) => glyphs.of(button),
    closed,
  });
  frame.addEventListener('keydown', (event) => {
    log.push(`${event.key} ${event.code} open=${keyboard.isOpen()} drawn=${root() !== null}`);
  });
  return { field, frame, inputs, log, words, glyphs, closed, keyboard };
}

/** `rig` with the keyboard open. */
function openRig(setup: FieldSetup = {}) {
  const made = rig(setup);
  made.keyboard.open(made.field);
  return made;
}

const root = (): HTMLElement | null => document.querySelector<HTMLElement>('.mr-keys');

const rows = (): HTMLElement[][] =>
  Array.from(document.querySelectorAll('.mr-keys-row'), (row) =>
    Array.from(row.querySelectorAll<HTMLElement>('.mr-key')),
  );

/** The keys of the rows above the last one, a string per row. */
const characterRows = (): string[] =>
  rows()
    .slice(0, -1)
    .map((row) => row.map((key) => key.dataset.key ?? '?').join(''));

function findKey(name: string): HTMLElement | undefined {
  return rows()
    .flat()
    .find((key) => key.dataset.key === name);
}

function keyNamed(name: string): HTMLElement {
  const key = findKey(name);
  if (key === undefined) throw new Error(`no key ${name} on this page`);
  return key;
}

/** The one key under the cursor. */
function cursor(): string {
  const active = document.querySelectorAll<HTMLElement>('.mr-keys .is-active');
  if (active.length !== 1) throw new Error(`${active.length} keys under the cursor`);
  return active[0].dataset.key ?? '';
}

const down = (...buttons: VButton[]): ButtonEdge[] =>
  buttons.map((button) => ({ button, down: true }));

function tap(keyboard: PadKeyboard, button: VButton): void {
  keyboard.press([
    { button, down: true },
    { button, down: false },
  ]);
}

/** Move the cursor to a key of this page with the D-pad alone. */
function walkTo(keyboard: PadKeyboard, name: string): void {
  const target = rows().findIndex((row) => row.includes(keyNamed(name)));
  const row = (): number =>
    rows().findIndex((keys) => keys.some((key) => key.classList.contains('is-active')));
  for (let n = 0; n < 10 && row() !== target; n += 1) tap(keyboard, 'Down');
  for (let n = 0; n < 20 && cursor() !== name; n += 1) tap(keyboard, 'Right');
  expect(cursor(), `the cursor walked to ${name}`).toBe(name);
}

/** Walk to a key and press A on it. */
function pressKey(keyboard: PadKeyboard, name: string): void {
  walkTo(keyboard, name);
  tap(keyboard, 'A');
}

/** Type one character with the D-pad and A, through Shift or the other page where it needs them. */
function typeCharacter(keyboard: PadKeyboard, character: string): void {
  if (character === ' ') {
    pressKey(keyboard, 'space');
    return;
  }
  const lower = character.toLowerCase();
  if (findKey(lower) === undefined) pressKey(keyboard, 'page');
  if (lower !== character) pressKey(keyboard, 'shift');
  pressKey(keyboard, character);
}

const shiftIsOn = (): boolean => keyNamed('shift').classList.contains('is-on');

const caretOf = (field: TextField): (number | null)[] => [field.selectionStart, field.selectionEnd];

beforeEach(() => {
  windowFocus(true);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(HTMLDivElement.prototype, 'offsetHeight');
  document.body.replaceChildren();
});

describe('padKeyboard: opening', () => {
  it('leaves the text, the selection and the focus of the field, and dispatches nothing at it [sws-10.1]', () => {
    const { field, keyboard, inputs, log } = rig({ value: 'abcd', start: 1, end: 3 });
    const dispatched = vi.spyOn(field, 'dispatchEvent');
    expect(keyboard.isOpen(), 'before').toBe(false);
    keyboard.open(field);
    expect(keyboard.isOpen()).toBe(true);
    expect(field.value).toBe('abcd');
    expect(caretOf(field)).toEqual([1, 3]);
    expect(document.activeElement).toBe(field);
    expect(dispatched).not.toHaveBeenCalled();
    expect([inputs, log]).toEqual([[], []]);
    tap(keyboard, 'A');
    expect(dispatched, 'control: typing dispatches').toHaveBeenCalled();
  });

  it('draws the letters page as the last child of the body, the cursor on q [sws-10.1]', () => {
    const { keyboard } = openRig();
    expect(document.querySelectorAll('.mr-keys')).toHaveLength(1);
    expect(document.body.lastElementChild).toBe(root());
    expect(root()?.getAttribute('aria-hidden')).toBe('true');
    expect(characterRows()).toEqual(LETTERS);
    expect(cursor()).toBe('q');
    expect(shiftIsOn()).toBe(false);
    keyboard.close();
    expect(root()).toBeNull();
  });

  it('names the keys of the last row and shows the glyphs of their buttons [sws-10.1]', () => {
    const { glyphs, keyboard, field } = openRig();
    const lastRow = (): string[][] =>
      (rows().at(-1) ?? []).map((key) => {
        const glyph = key.querySelector('.mr-chip-key')?.textContent ?? '';
        return [key.dataset.key ?? '', glyph, (key.textContent ?? '').replace(glyph, '').trim()];
      });
    expect(lastRow()).toEqual([
      ['shift', '', 'w-shift'],
      ['page', '', 'w-symbols'],
      ['space', 'gY', 'w-space'],
      ['left', 'gLB', '←'],
      ['right', 'gRB', '→'],
      ['delete', 'gX', 'w-delete'],
      ['done', 'gStart', 'w-done'],
      ['close', 'gB', 'w-close'],
    ]);
    const hint = document.querySelector('.mr-keys-hint');
    expect(hint?.textContent).toContain('gA');
    expect(hint?.textContent).toContain('w-type');

    keyboard.close();
    glyphs.of = (button) => (button === 'Y' ? 'gY' : '');
    keyboard.open(field);
    expect(
      lastRow()
        .map(([, glyph]) => glyph)
        .join(),
    ).toBe(',,gY,,,,,');
    expect(document.querySelectorAll('.mr-keys-row .mr-chip-key'), 'no empty chip').toHaveLength(1);
  });

  it('asks for its words at each open [sws-10.1]', () => {
    const { keyboard, words, field } = openRig();
    keyboard.close();
    words.done = 'w-fini';
    keyboard.open(field);
    expect(keyNamed('done').textContent).toContain('w-fini');
  });

  it('shows the text of a password field nowhere, opened or typed in [sws-10.1]', () => {
    const { keyboard, field } = openRig({ type: 'password', value: 'zebra' });
    expect(root()?.outerHTML).not.toContain('zebra');
    tap(keyboard, 'A');
    expect(field.value, 'control: the field holds it').toBe('zebraq');
    expect(root()?.outerHTML).not.toContain('zebra');
  });

  it.each<FieldSetup & { label: string }>([
    { label: 'a text field', type: 'text' },
    { label: 'a password field', type: 'password' },
    { label: 'an email field', type: 'email' },
    { label: 'a number field', type: 'number' },
    { label: 'a text area', textarea: true },
  ])('opens over $label [sws-10.1]', (setup) => {
    const { keyboard } = openRig(setup);
    expect(keyboard.isOpen()).toBe(true);
    expect(root()).not.toBeNull();
  });

  it.each<{ label: string; tag: string; type?: string }>([
    { label: 'a checkbox', tag: 'input', type: 'checkbox' },
    { label: 'a range', tag: 'input', type: 'range' },
    { label: 'a button', tag: 'button' },
    { label: 'a select', tag: 'select' },
    { label: 'a plain element', tag: 'div' },
  ])('does nothing over $label [sws-10.1]', ({ tag, type }) => {
    const { keyboard, closed } = rig();
    const target = document.createElement(tag);
    if (type !== undefined) target.setAttribute('type', type);
    document.body.append(target);
    target.focus();
    keyboard.open(target);
    expect(keyboard.isOpen()).toBe(false);
    expect(root()).toBeNull();
    expect(closed).not.toHaveBeenCalled();
  });

  it('opened again over the same field it goes on as it is [sws-10.1]', () => {
    const { keyboard, field, closed } = openRig();
    walkTo(keyboard, 'e');
    keyboard.open(field);
    expect(cursor()).toBe('e');
    expect(document.querySelectorAll('.mr-keys')).toHaveLength(1);
    expect(closed).not.toHaveBeenCalled();
  });
});

describe('padKeyboard: placement', () => {
  /** A field and a window of the given heights under a keyboard 200 tall. */
  function placed(top: number, bottom: number, windowHeight: number) {
    Object.defineProperty(HTMLDivElement.prototype, 'offsetHeight', {
      configurable: true,
      get: () => 200,
    });
    vi.stubGlobal('innerHeight', windowHeight);
    const box = { top, bottom };
    const made = rig();
    vi.spyOn(made.field, 'getBoundingClientRect').mockImplementation(() => {
      const height = box.bottom - box.top;
      return { ...box, x: 20, y: box.top, left: 20, right: 220, width: 200, height } as DOMRect;
    });
    made.keyboard.open(made.field);
    return { ...made, box };
  }
  const alongTop = (): boolean | undefined => root()?.classList.contains('mr-keys--top');

  it.each<[label: string, top: number, bottom: number, windowHeight: number, up: boolean]>([
    ['the bottom, clear of a field high up', 100, 121, 720, false],
    ['the top, where the bottom covers it', 600, 621, 720, true],
    ['the top, where the bottom covers a part', 500, 560, 720, true],
    ['the bottom, covering less than the top', 20, 190, 300, false],
    ['the bottom, covering as much as the top', 70, 230, 300, false],
    ['the top, covering less than the bottom', 110, 280, 300, true],
  ])('is drawn along %s [sws-10.1]', (_label, top, bottom, windowHeight, up) => {
    placed(top, bottom, windowHeight);
    expect(alongTop()).toBe(up);
  });

  it('moves at a check when the field has moved or the window has shrunk [sws-10.1]', () => {
    const { keyboard, box } = placed(100, 121, 720);
    expect(alongTop(), 'at the open').toBe(false);
    Object.assign(box, { top: 600, bottom: 621 });
    keyboard.check();
    expect(alongTop(), 'the field moved down').toBe(true);
    Object.assign(box, { top: 300, bottom: 321 });
    keyboard.check();
    expect(alongTop(), 'the field moved up').toBe(false);
    vi.stubGlobal('innerHeight', 480);
    keyboard.check();
    expect(alongTop(), 'the window shrank').toBe(true);
  });
});

describe('padKeyboard: the cursor and the pages', () => {
  // Each move: a key, a button, the key it goes to.
  it.each([
    { page: 'letters', in: 'a row', moves: 'q Right w, w Left q' },
    { page: 'letters', in: 'a row, wrapping', moves: 'q Left p, p Right q, à Left ÿ, ÿ Right à' },
    { page: 'letters', in: 'the last row', moves: 'shift Left close, close Right shift' },
    { page: 'letters', in: 'a column', moves: 'q Down a, a Up q' },
    { page: 'letters', in: 'a longer row', moves: 'x Down æ, b Down ë, n Down î, - Down ÿ' },
    { page: 'letters', in: 'a shorter row', moves: 'ë Up b, î Up n, ÿ Up -, ë Down left' },
    { page: 'letters', in: 'the top, wrapping', moves: '1 Up shift, 5 Up left, 0 Up close' },
    {
      page: 'letters',
      in: 'the bottom, wrapping',
      moves: 'left Down 5, right Down 6, close Down 0',
    },
    { page: 'symbols', in: 'a row, wrapping', moves: '( Left >, > Right (' },
    { page: 'symbols', in: 'a column', moves: '7 Down ;, ; Up 7, > Down close, @ Up !' },
  ])('the D-pad moves in $in of the $page page [sws-10.2]', ({ page, moves }) => {
    const { keyboard, field, inputs } = openRig({ value: 'ab' });
    if (page === 'symbols') pressKey(keyboard, 'page');
    const made = moves.split(', ').map((move) => {
      const [from, button] = move.split(' ');
      walkTo(keyboard, from);
      tap(keyboard, button as VButton);
      return `${from} ${button} ${cursor()}`;
    });
    expect(made).toEqual(moves.split(', '));
    expect([field.value, inputs]).toEqual(['ab', []]);
  });

  it('a held direction moves the cursor once [sws-10.2]', () => {
    const { keyboard } = openRig();
    keyboard.press(down('Right'));
    keyboard.check();
    keyboard.press([]);
    expect(cursor()).toBe('w');
  });

  it('the page key switches the page and back, the cursor staying on it [sws-10.2]', () => {
    const { keyboard, field } = openRig();
    pressKey(keyboard, 'page');
    expect(characterRows()).toEqual(SYMBOLS);
    expect(cursor()).toBe('page');
    expect(keyNamed('page').textContent).toContain('w-letters');
    expect(rows().at(-1)).toHaveLength(8);
    tap(keyboard, 'A');
    expect(characterRows()).toEqual(LETTERS);
    expect(cursor()).toBe('page');
    expect(keyNamed('page').textContent).toContain('w-symbols');
    expect(field.value).toBe('');
  });

  it('each character key shows exactly the character it types [sws-10.2]', () => {
    const { keyboard } = openRig();
    const texts = (): string[] =>
      rows()
        .slice(0, -1)
        .map((row) => row.map((key) => key.textContent).join(''));
    expect(texts()).toEqual(LETTERS);
    pressKey(keyboard, 'shift');
    expect(texts()).toEqual(LETTERS.map((row) => row.toUpperCase()));
    expect(characterRows()).toEqual(texts());
    pressKey(keyboard, 'page');
    expect(texts()).toEqual(SYMBOLS);
  });
});

describe('padKeyboard: typing and editing', () => {
  it.each([
    { label: 'every printable ASCII character', characters: ASCII, count: 95 },
    { label: 'every accented letter of French in both cases', characters: FRENCH, count: 32 },
  ])('types $label with the D-pad and A [sws-10.2]', ({ characters, count }) => {
    expect(characters).toHaveLength(count);
    const { keyboard, field, inputs } = openRig();
    for (const character of characters) typeCharacter(keyboard, character);
    expect(field.value).toBe(characters.join(''));
    expect(inputs).toEqual(characters.map((character) => `insertText:${character}`));
  });

  it.each<{
    label: string;
    button: VButton;
    from: [text: string, start: number, end: number];
    to: [text: string, caret: number];
  }>([
    { label: 'A types at the start', button: 'A', from: ['abcd', 0, 0], to: ['qabcd', 1] },
    { label: 'A types in the middle', button: 'A', from: ['abcd', 2, 2], to: ['abqcd', 3] },
    { label: 'A types at the end', button: 'A', from: ['abcd', 4, 4], to: ['abcdq', 5] },
    { label: 'A replaces a selection', button: 'A', from: ['abcd', 1, 3], to: ['aqd', 2] },
    { label: 'A replaces the whole text', button: 'A', from: ['abcd', 0, 4], to: ['q', 1] },
    { label: 'A types over the same letter', button: 'A', from: ['q', 0, 1], to: ['q', 1] },
    { label: 'Y types a space', button: 'Y', from: ['abcd', 2, 2], to: ['ab cd', 3] },
    { label: 'Y replaces a selection', button: 'Y', from: ['abcd', 1, 3], to: ['a d', 2] },
    { label: 'X deletes in the middle', button: 'X', from: ['abcd', 2, 2], to: ['acd', 1] },
    { label: 'X deletes at the end', button: 'X', from: ['abcd', 4, 4], to: ['abc', 3] },
    { label: 'X deletes a selection', button: 'X', from: ['abcd', 1, 3], to: ['ad', 1] },
    { label: 'X deletes a selection at 0', button: 'X', from: ['abcd', 0, 2], to: ['cd', 0] },
    { label: 'X deletes an emoji whole', button: 'X', from: [`a${EMOJI}b`, 3, 3], to: ['ab', 1] },
  ])('$label, with one bubbling input event [sws-10.2]', ({ button, from, to }) => {
    const [value, start, end] = from;
    const { keyboard, field, inputs } = openRig({ value, start, end });
    tap(keyboard, button);
    expect(field.value).toBe(to[0]);
    expect(caretOf(field)).toEqual([to[1], to[1]]);
    const typed: Partial<Record<VButton, string>> = { A: 'insertText:q', Y: 'insertText: ' };
    expect(inputs).toEqual([typed[button] ?? 'deleteContentBackward:']);
  });

  it.each<{
    label: string;
    button: VButton;
    from: [text: string, start: number, end: number];
    caret: number;
  }>([
    { label: 'X at the start does nothing', button: 'X', from: ['abcd', 0, 0], caret: 0 },
    { label: 'LB moves back', button: 'LB', from: ['abcd', 2, 2], caret: 1 },
    { label: 'LB stops at the start', button: 'LB', from: ['abcd', 0, 0], caret: 0 },
    { label: 'LB passes an emoji whole', button: 'LB', from: [`a${EMOJI}b`, 3, 3], caret: 1 },
    { label: 'LB collapses to the left', button: 'LB', from: ['abcd', 1, 3], caret: 1 },
    { label: 'RB moves on', button: 'RB', from: ['abcd', 2, 2], caret: 3 },
    { label: 'RB stops at the end', button: 'RB', from: ['abcd', 4, 4], caret: 4 },
    { label: 'RB passes an emoji whole', button: 'RB', from: [`a${EMOJI}b`, 1, 1], caret: 3 },
    { label: 'RB collapses to the right', button: 'RB', from: ['abcd', 1, 3], caret: 3 },
  ])('$label: the text stays, with no input event [sws-10.2]', ({ button, from, caret }) => {
    const [value, start, end] = from;
    const { keyboard, field, inputs } = openRig({ value, start, end });
    tap(keyboard, button);
    expect(field.value).toBe(value);
    expect(caretOf(field)).toEqual([caret, caret]);
    expect(inputs).toEqual([]);
  });

  it.each([
    { key: 'space', text: 'ab cd', caret: 3, events: ['insertText: '] },
    { key: 'left', text: 'abcd', caret: 1, events: [] },
    { key: 'right', text: 'abcd', caret: 3, events: [] },
    { key: 'delete', text: 'acd', caret: 1, events: ['deleteContentBackward:'] },
  ])('the $key key does what its button does [sws-10.2]', ({ key, text, caret, events }) => {
    const { keyboard, field, inputs } = openRig({ value: 'abcd', start: 2 });
    pressKey(keyboard, key);
    expect(field.value).toBe(text);
    expect(caretOf(field)).toEqual([caret, caret]);
    expect(inputs).toEqual(events);
    expect(keyboard.isOpen()).toBe(true);
  });

  it('types in a text area at its caret [sws-10.2]', () => {
    const { keyboard, field, inputs } = openRig({ textarea: true, value: 'ab\ncd', start: 3 });
    tap(keyboard, 'A');
    expect(field.value).toBe('ab\nqcd');
    expect(caretOf(field)).toEqual([4, 4]);
    expect(inputs).toEqual(['insertText:q']);
  });

  it.each<FieldSetup & { label: string; button: VButton; text: string; count: number }>([
    { label: 'a full field', max: 4, value: 'abcd', start: 2, button: 'A', text: 'abcd', count: 0 },
    { label: 'a full field, a space', max: 4, value: 'abcd', button: 'Y', text: 'abcd', count: 0 },
    {
      label: 'a full text area',
      textarea: true,
      max: 2,
      value: 'ab',
      button: 'A',
      text: 'ab',
      count: 0,
    },
    { label: 'a field of none', max: 0, button: 'A', text: '', count: 0 },
    {
      label: 'a selection in a full field',
      max: 4,
      value: 'abcd',
      start: 1,
      end: 2,
      button: 'A',
      text: 'aqcd',
      count: 1,
    },
    { label: 'one left, two typed', max: 4, value: 'abc', button: 'A', text: 'abcq', count: 1 },
    { label: 'no limit', value: 'abc', button: 'A', text: 'abcqq', count: 2 },
  ])('two presses respect maxLength: $label [sws-10.2]', ({ button, text, count, ...setup }) => {
    const { keyboard, field, inputs } = openRig(setup);
    tap(keyboard, button);
    tap(keyboard, button);
    expect(field.value).toBe(text);
    expect(inputs).toHaveLength(count);
  });

  it('a text longer than maxLength can be deleted from [sws-10.2]', () => {
    const { keyboard, field, inputs } = openRig({ max: 3, value: 'abcdef' });
    expect(field.value, 'precondition: the text is over the limit').toBe('abcdef');
    tap(keyboard, 'X');
    expect(field.value).toBe('abcde');
    expect(inputs).toEqual(['deleteContentBackward:']);
  });

  // happy-dom lays nothing out, so the widths are given here.
  it('typing and a caret move scroll the field so that the caret is in its middle [sws-10.2]', () => {
    const { keyboard, field } = openRig({ value: 'abcdefghi', start: 4 });
    Object.defineProperty(field, 'scrollWidth', { configurable: true, value: 400 });
    Object.defineProperty(field, 'clientWidth', { configurable: true, value: 100 });
    tap(keyboard, 'A');
    expect([field.value, caretOf(field)]).toEqual(['abcdqefghi', [5, 5]]);
    expect(field.scrollLeft, 'the caret after 5 of 10').toBe(150);
    tap(keyboard, 'RB');
    expect(field.scrollLeft, 'the caret after 6 of 10').toBe(190);
  });

  it('an input listener that rewrites the value keeps its text, and typing goes on [sws-10.2]', () => {
    const { keyboard, field, inputs } = openRig({ value: 'ab' });
    field.addEventListener('input', () => {
      field.value = field.value.toUpperCase();
    });
    tap(keyboard, 'A');
    expect(field.value).toBe('ABQ');
    tap(keyboard, 'A');
    expect(field.value).toBe('ABQQ');
    expect(inputs).toEqual(['insertText:q', 'insertText:q']);
    expect(keyboard.isOpen()).toBe(true);
  });

  it('an input listener that removes the field breaks nothing [sws-10.2]', () => {
    const { keyboard, field, frame, closed } = openRig();
    field.addEventListener('input', () => {
      frame.remove();
    });
    tap(keyboard, 'A');
    keyboard.check();
    expect(field.value).toBe('q');
    expect(keyboard.isOpen()).toBe(false);
    expect(closed).toHaveBeenCalledTimes(1);
  });

  it('a field with no selection API is edited at its end [sws-10.2]', () => {
    const { keyboard, field, inputs } = openRig({ type: 'email', value: 'ab' });
    expect(field.selectionStart, 'the field tells no selection').toBeNull();
    tap(keyboard, 'LB');
    tap(keyboard, 'A');
    expect(field.value).toBe('abq');
    tap(keyboard, 'RB');
    tap(keyboard, 'X');
    tap(keyboard, 'X');
    expect(field.value).toBe('a');
    expect(inputs).toEqual(['insertText:q', 'deleteContentBackward:', 'deleteContentBackward:']);
  });

  it('an edit the field does not hold as written is undone, with no input event [sws-10.2]', () => {
    const { keyboard, field, inputs } = rig({ type: 'number' });
    let held = '12';
    Object.defineProperty(field, 'value', {
      configurable: true,
      get: () => held,
      set: (value: string) => {
        held = /^\d*$/.test(value) ? value : '';
      },
    });
    keyboard.open(field);
    tap(keyboard, 'A');
    expect(field.value).toBe('12');
    expect(inputs).toEqual([]);
    pressKey(keyboard, '7');
    expect(field.value, 'control: a digit is held').toBe('127');
    expect(inputs).toEqual(['insertText:7']);
  });

  it('up edges and Select do nothing [sws-10.2]', () => {
    const { keyboard, field, inputs, log } = openRig({ value: 'abcd', start: 2 });
    keyboard.press(VBUTTONS.map((button) => ({ button, down: false })));
    tap(keyboard, 'Select');
    expect([field.value, caretOf(field)]).toEqual(['abcd', [2, 2]]);
    expect([inputs, log, cursor()]).toEqual([[], [], 'q']);
    expect(keyboard.isOpen()).toBe(true);
    keyboard.press(down('A'));
    expect(field.value, 'control: a down edge').toBe('abqcd');
  });

  it('the edges of one poll act in their order [sws-10.2]', () => {
    const { keyboard, field } = openRig();
    keyboard.press(down('A', 'Right', 'A', 'Y', 'LB', 'X'));
    expect(field.value).toBe('q ');
    expect(caretOf(field)).toEqual([1, 1]);
  });
});

describe('padKeyboard: Shift', () => {
  it('is on for one letter [sws-10.2]', () => {
    const { keyboard, field } = openRig();
    pressKey(keyboard, 'shift');
    expect(shiftIsOn()).toBe(true);
    pressKey(keyboard, 'Q');
    expect(shiftIsOn()).toBe(false);
    expect(cursor()).toBe('q');
    tap(keyboard, 'A');
    expect(field.value).toBe('Qq');
  });

  it('a capital typed over the same capital turns it off [sws-10.2]', () => {
    const { keyboard, field, inputs } = openRig({ value: 'Q', start: 0, end: 1 });
    pressKey(keyboard, 'shift');
    expect(shiftIsOn(), 'control: it is on').toBe(true);
    pressKey(keyboard, 'Q');
    expect(shiftIsOn()).toBe(false);
    expect(field.value).toBe('Q');
    expect(inputs).toEqual(['insertText:Q']);
  });

  it.each<{ label: string; act: (keyboard: PadKeyboard) => void; text: string }>([
    { label: 'a digit', act: (keyboard) => pressKey(keyboard, '7'), text: 'ab7' },
    { label: 'a symbol', act: (keyboard) => typeCharacter(keyboard, '!'), text: 'ab!' },
    { label: 'Shift again', act: (keyboard) => pressKey(keyboard, 'shift'), text: 'ab' },
  ])('$label turns it off [sws-10.2]', ({ act, text }) => {
    const { keyboard, field } = openRig({ value: 'ab' });
    pressKey(keyboard, 'shift');
    expect(shiftIsOn(), 'control: it is on').toBe(true);
    act(keyboard);
    expect(shiftIsOn()).toBe(false);
    expect(field.value).toBe(text);
  });

  it.each<{ label: string; act: (keyboard: PadKeyboard) => void; max?: number }>([
    { label: 'the Space key', act: (keyboard) => pressKey(keyboard, 'space') },
    { label: 'Y', act: (keyboard) => tap(keyboard, 'Y') },
    { label: 'X', act: (keyboard) => tap(keyboard, 'X') },
    { label: 'the Delete key', act: (keyboard) => pressKey(keyboard, 'delete') },
    { label: 'LB', act: (keyboard) => tap(keyboard, 'LB') },
    { label: 'RB', act: (keyboard) => tap(keyboard, 'RB') },
    { label: 'a switch to the symbols', act: (keyboard) => pressKey(keyboard, 'page') },
    { label: 'a character refused', act: (keyboard) => pressKey(keyboard, 'Q'), max: 4 },
  ])('$label leaves it on [sws-10.2]', ({ act, max }) => {
    const { keyboard } = openRig({ value: 'abcd', start: 2, max });
    pressKey(keyboard, 'shift');
    act(keyboard);
    expect(shiftIsOn()).toBe(true);
    if (findKey('Q') === undefined) pressKey(keyboard, 'page');
    expect(characterRows()).toEqual(LETTERS.map((row) => row.toUpperCase()));
  });
});

/** The log line of an Enter that arrives with the keyboard closed. */
const ENTER = 'Enter Enter open=false drawn=false';
/** The ways the pad closes the keyboard, and what `rig` logs of each. */
const PAD_CLOSES: { label: string; key?: string; button: VButton; log: string[] }[] = [
  { label: 'Start', button: 'Start', log: ['closed', ENTER] },
  { label: 'the Done key', key: 'done', button: 'A', log: ['closed', ENTER] },
  { label: 'B', button: 'B', log: ['closed'] },
  { label: 'the Close key', key: 'close', button: 'A', log: ['closed'] },
];

describe('padKeyboard: Done and Close', () => {
  it.each(
    PAD_CLOSES,
  )('$label closes it once, keeps the text and lets no later edge act [sws-10.3]', ({
    key,
    button,
    log: expected,
  }) => {
    const { keyboard, field, inputs, log } = openRig({ value: 'abcd', start: 2 });
    if (key !== undefined) walkTo(keyboard, key);
    keyboard.press(down(button, ...VBUTTONS, 'A', 'Start'));
    expect(log).toEqual(expected);
    expect(keyboard.isOpen()).toBe(false);
    expect(root()).toBeNull();
    keyboard.press(down('A', 'X', 'Start', 'B'));
    expect(field.value).toBe('abcd');
    expect(caretOf(field)).toEqual([2, 2]);
    expect(inputs).toEqual([]);
    expect(log, 'after more presses').toEqual(expected);
    expect(document.activeElement).toBe(field);
  });

  it('the Enter of Done bubbles and can be cancelled [sws-10.3]', () => {
    const { keyboard, field, frame } = openRig();
    const seen: Event[] = [];
    frame.addEventListener('keydown', (event) => {
      seen.push(event);
    });
    tap(keyboard, 'Start');
    expect(seen).toHaveLength(1);
    expect(seen[0]).toBeInstanceOf(KeyboardEvent);
    expect([seen[0].target, seen[0].bubbles, seen[0].cancelable]).toEqual([field, true, true]);
  });

  it('the edges before the one that closes it act [sws-10.3]', () => {
    const { keyboard, field, log } = openRig();
    keyboard.press(down('A', 'Start', 'A'));
    expect(field.value).toBe('q');
    expect(log).toEqual(['closed', ENTER]);
  });

  it('when it is not open, close, check and press do nothing [sws-10.3]', () => {
    const { keyboard, field, inputs, log } = rig({ value: 'ab' });
    const all = (): void => {
      keyboard.check();
      keyboard.press(down('A', 'Start', 'B'));
      keyboard.close();
    };
    all();
    expect([log, inputs, field.value]).toEqual([[], [], 'ab']);
    keyboard.open(field);
    keyboard.close();
    expect(log, 'control: an open one closes').toEqual(['closed']);
    all();
    expect([log, inputs, field.value]).toEqual([['closed'], [], 'ab']);
  });

  it('it opens again over another field, starting fresh [sws-10.3]', () => {
    const { keyboard, field, closed } = openRig();
    pressKey(keyboard, 'shift');
    pressKey(keyboard, 'page');
    tap(keyboard, 'B');
    const other = addField({ value: 'xy', start: 1 });
    keyboard.open(other);
    expect(keyboard.isOpen()).toBe(true);
    expect(characterRows()).toEqual(LETTERS);
    expect([cursor(), shiftIsOn()]).toEqual(['q', false]);
    tap(keyboard, 'A');
    expect([field.value, other.value]).toEqual(['', 'xqy']);
    tap(keyboard, 'B');
    expect(closed).toHaveBeenCalledTimes(2);
    keyboard.open(other);
    expect(keyboard.isOpen(), 'and over the same field').toBe(true);
  });

  it('opened over another field while it is open, it closes once and types there [sws-10.1]', () => {
    const { keyboard, field, closed } = openRig({ value: 'ab' });
    const other = addField({ value: 'xy', start: 1 });
    keyboard.open(other);
    expect(document.querySelectorAll('.mr-keys')).toHaveLength(1);
    expect(closed).toHaveBeenCalledTimes(1);
    tap(keyboard, 'A');
    expect([field.value, other.value]).toEqual(['ab', 'xqy']);
  });
});

describe('padKeyboard: a check closes it', () => {
  // The window has no focus here, so the rule about the lost focus closes nothing.
  it.each<{ label: string; act: (field: TextField, frame: HTMLElement) => void }>([
    { label: 'the field is removed', act: (field) => field.remove() },
    { label: 'the frame of the field is removed', act: (_field, frame) => frame.remove() },
    {
      label: 'the field is disabled',
      act: (field) => {
        field.disabled = true;
      },
    },
    {
      label: 'the field is read-only',
      act: (field) => {
        field.readOnly = true;
      },
    },
    { label: 'the field is not drawn', act: (field) => field.style.setProperty('display', 'none') },
    {
      label: 'the frame is not drawn',
      act: (_field, frame) => frame.style.setProperty('display', 'none'),
    },
    {
      label: 'the field is invisible',
      act: (field) => field.style.setProperty('visibility', 'hidden'),
    },
    {
      label: 'the field is collapsed',
      act: (field) => field.style.setProperty('visibility', 'collapse'),
    },
    {
      label: 'the frame is invisible',
      act: (_field, frame) => frame.style.setProperty('visibility', 'hidden'),
    },
    { label: 'the frame is inert', act: (_field, frame) => frame.setAttribute('inert', '') },
  ])('when $label, keeping the text [sws-10.3]', ({ act }) => {
    windowFocus(false);
    const { keyboard, field, frame, inputs, log } = openRig({ value: 'ab' });
    keyboard.check();
    expect(keyboard.isOpen(), 'control: the field can be typed in').toBe(true);
    act(field, frame);
    keyboard.check();
    expect(keyboard.isOpen()).toBe(false);
    expect(root()).toBeNull();
    keyboard.check();
    keyboard.press(down('A', 'Start'));
    expect([field.value, inputs, log]).toEqual(['ab', [], ['closed']]);
  });

  it.each<{ label: string; lose: (field: TextField) => void }>([
    { label: 'another field takes the focus', lose: () => addField() },
    { label: 'the field is blurred', lose: (field) => field.blur() },
  ])('when $label, once the window has the focus [sws-10.3]', ({ lose }) => {
    const focus = windowFocus(false);
    const { keyboard, field, inputs, log } = openRig({ value: 'ab' });
    lose(field);
    expect(document.activeElement).not.toBe(field);
    keyboard.check();
    expect(keyboard.isOpen(), 'the window is not in front').toBe(true);
    expect(log).toEqual([]);
    focus.has = true;
    keyboard.check();
    expect(keyboard.isOpen()).toBe(false);
    expect(root()).toBeNull();
    expect([field.value, inputs, log]).toEqual(['ab', [], ['closed']]);
  });
});

describe('padKeyboard: the pointer', () => {
  it('a click on a key types it and takes the cursor there [sws-10.2]', () => {
    const { keyboard, field, inputs } = openRig({ value: 'ab', start: 1 });
    keyNamed('7').click();
    expect(field.value).toBe('a7b');
    expect(cursor()).toBe('7');
    tap(keyboard, 'A');
    expect(field.value).toBe('a77b');
    keyNamed('space').querySelector<HTMLElement>('.mr-chip-key')?.click();
    expect(field.value, 'a click on the glyph of a key').toBe('a77 b');
    expect(cursor()).toBe('space');
    root()?.click();
    expect(field.value, 'a click between the keys').toBe('a77 b');
    expect(inputs).toHaveLength(3);
  });

  it.each([
    { key: 'done', expected: ['closed', ENTER] },
    { key: 'close', expected: ['closed'] },
  ])('a click on the $key key acts as the pad does there [sws-10.3]', ({ key, expected }) => {
    const { keyboard, field, log } = openRig({ value: 'ab' });
    keyNamed(key).click();
    expect(log).toEqual(expected);
    expect(keyboard.isOpen()).toBe(false);
    expect(root()).toBeNull();
    expect(field.value).toBe('ab');
  });

  it('a press on the keyboard, between the keys too, is prevented [sws-10.2]', () => {
    openRig();
    const prevented = (selector: string): boolean => {
      const event = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
      document.querySelector(selector)?.dispatchEvent(event);
      return event.defaultPrevented;
    };
    const parts = ['.mr-keys', '.mr-keys-hint', '.mr-keys-row', '.mr-key', '.mr-chip-key'];
    expect(parts.filter((selector) => !prevented(selector))).toEqual([]);
    expect(prevented('section'), 'control: a press beside it').toBe(false);
  });

  // happy-dom lets `focus()` land on any element, so this reads what makes a browser allow it.
  it('no element of the keyboard can take the focus [sws-10.2]', () => {
    const { field } = openRig();
    const focusable = 'a, button, input, select, textarea, summary, [tabindex], [contenteditable]';
    const parts = [root(), ...document.querySelectorAll('.mr-keys *')];
    expect(parts.length).toBeGreaterThan(50);
    expect(parts.filter((part) => part?.matches(focusable))).toEqual([]);
    expect(field.matches(focusable), 'control: the field').toBe(true);
  });
});
