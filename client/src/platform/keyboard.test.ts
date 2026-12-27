// The keyboard port: what a page asks a shell's on-screen keyboard with and how it reads the
// answer, over a bridge that may lack the verb, lie, throw or reject; and the preload's half,
// which sends four finite numbers or nothing and knows whether a request is with the shell.
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FieldRect } from './keyboard';
import { keyboardRequests, showKeyboard } from './keyboard';
import { SHELL_HOST_GLOBAL } from './shellHost';

const KEYS = ['x', 'y', 'width', 'height'] as const;
const FIELD: FieldRect = Object.freeze({ x: 26, y: 133, width: 177, height: 21 });

const boom = (): never => {
  throw new Error('refused (test)');
};

function setBridge(bridge: unknown): void {
  (globalThis as Record<string, unknown>)[SHELL_HOST_GLOBAL] = bridge;
}

/** A promise the test settles by hand. */
function deferred() {
  let resolve: (answer: unknown) => void = () => undefined;
  let reject: (reason: unknown) => void = () => undefined;
  const promise = new Promise<unknown>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

/** One macrotask turn: every microtask has run. */
function nextTurn(): Promise<void> {
  return new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
}

/** Answers that are neither `'closed'` nor `'busy'`. */
const OTHER_ANSWERS: { label: string; answer: unknown }[] = [
  { label: "'unavailable'", answer: 'unavailable' },
  { label: 'true', answer: true },
  { label: 'undefined', answer: undefined },
  { label: 'null', answer: null },
  { label: "'CLOSED'", answer: 'CLOSED' },
  { label: "'BUSY'", answer: 'BUSY' },
  { label: "' busy'", answer: ' busy' },
  { label: 'an object', answer: { answer: 'closed' } },
];

afterEach(() => {
  delete (globalThis as Record<string, unknown>)[SHELL_HOST_GLOBAL];
});

describe('showKeyboard: what crosses to the shell', () => {
  it('calls the member once with a new object of the four members and nothing else [sws-7.1]', async () => {
    const member = vi.fn((_field: object) => 'closed');
    setBridge({ showKeyboard: member });
    const field = { ...FIELD, value: 'Ada' };
    await showKeyboard(field);
    expect(member).toHaveBeenCalledTimes(1);
    expect(member.mock.calls[0]).toHaveLength(1);
    const sent = member.mock.calls[0][0];
    expect(sent).not.toBe(field);
    expect(Reflect.ownKeys(sent).sort()).toEqual([...KEYS].sort());
    expect(sent).toEqual({ x: 26, y: 133, width: 177, height: 21 });
  });

  it('sends as own members what the field inherits, as a DOMRect does [sws-7.1]', async () => {
    const member = vi.fn((_field: object) => 'closed');
    setBridge({ showKeyboard: member });
    await showKeyboard(Object.create(FIELD) as FieldRect);
    expect(member).toHaveBeenCalledTimes(1);
    const sent = member.mock.calls[0][0];
    expect(Reflect.ownKeys(sent).sort()).toEqual([...KEYS].sort());
    expect(sent).toEqual({ x: 26, y: 133, width: 177, height: 21 });
  });

  it('reads the bridge at each call: one that appears later is asked [sws-7.1]', async () => {
    expect(await showKeyboard(FIELD)).toBe('unavailable');
    const member = vi.fn((_field: object) => 'closed');
    setBridge({ showKeyboard: member });
    expect(await showKeyboard(FIELD)).toBe('closed');
    expect(member).toHaveBeenCalledTimes(1);
  });
});

describe('showKeyboard: what the shell answers', () => {
  it.each([
    { label: "'closed'", member: () => 'closed' },
    { label: "a promise of 'closed'", member: () => Promise.resolve('closed') },
  ])('resolves closed when the member answers $label [sws-7.3]', async ({ member }) => {
    setBridge({ showKeyboard: member });
    expect(await showKeyboard(FIELD)).toBe('closed');
  });

  it.each([
    { label: "'busy'", member: () => 'busy' },
    { label: "a promise of 'busy'", member: () => Promise.resolve('busy') },
  ])('resolves busy when the member answers $label [sws-7.4]', async ({ member }) => {
    setBridge({ showKeyboard: member });
    expect(await showKeyboard(FIELD)).toBe('busy');
  });

  it('resolves unavailable with no bridge, as in a browser [sws-7.3]', async () => {
    expect(await showKeyboard(FIELD)).toBe('unavailable');
  });

  it.each([
    { label: 'without the member', bridge: { saveFile: () => 'closed' } },
    { label: 'whose member is not a function', bridge: { showKeyboard: 'closed' } },
  ])('resolves unavailable with a bridge $label [sws-7.3]', async ({ bridge }) => {
    setBridge(bridge);
    expect(await showKeyboard(FIELD)).toBe('unavailable');
  });

  it.each(OTHER_ANSWERS)('resolves unavailable for the answer $label [sws-7.3]', async ({
    answer,
  }) => {
    setBridge({ showKeyboard: () => answer });
    expect(await showKeyboard(FIELD), 'answered at once').toBe('unavailable');
    setBridge({ showKeyboard: () => Promise.resolve(answer) });
    expect(await showKeyboard(FIELD), 'answered by a promise').toBe('unavailable');
  });

  it.each([
    { label: 'throws', member: boom },
    { label: 'rejects', member: () => Promise.reject(new Error('refused (test)')) },
  ])('resolves unavailable when the member $label [sws-7.3]', async ({ member }) => {
    setBridge({ showKeyboard: member });
    let answer: Promise<unknown> | undefined;
    expect(() => {
      answer = showKeyboard(FIELD);
    }).not.toThrow();
    expect(await answer).toBe('unavailable');
  });
});

/** The field without its member `key`. */
function without(key: string): object {
  return Object.fromEntries(Object.entries(FIELD).filter(([name]) => name !== key));
}

const REFUSED_FIELDS: { label: string; field: unknown }[] = [
  { label: 'null', field: null },
  { label: 'undefined', field: undefined },
  { label: 'a string', field: '26,133,177,21' },
  { label: 'an array of the four numbers', field: [26, 133, 177, 21] },
  { label: 'an empty object', field: {} },
  ...KEYS.flatMap((key) => [
    { label: `an object without ${key}`, field: without(key) },
    {
      label: `an object that only inherits ${key}`,
      field: Object.assign(Object.create({ [key]: FIELD[key] }) as object, without(key)),
    },
    { label: `an object whose ${key} is a numeric string`, field: { ...FIELD, [key]: '26' } },
    { label: `an object whose ${key} is NaN`, field: { ...FIELD, [key]: Number.NaN } },
    {
      label: `an object whose ${key} is Infinity`,
      field: { ...FIELD, [key]: Number.POSITIVE_INFINITY },
    },
    {
      label: `an object whose ${key} is -Infinity`,
      field: { ...FIELD, [key]: Number.NEGATIVE_INFINITY },
    },
  ]),
];

describe('keyboardRequests: what is sent to the shell', () => {
  it.each(REFUSED_FIELDS)('sends nothing and answers unavailable for $label [sws-7.4]', async ({
    field,
  }) => {
    const ask = vi.fn((..._numbers: number[]): unknown => 'closed');
    const requests = keyboardRequests(ask);
    const answer = requests.show(field);
    expect(requests.pending()).toBe(false);
    expect(await answer).toBe('unavailable');
    expect(ask).not.toHaveBeenCalled();
    expect(requests.pending()).toBe(false);
  });

  it('asks once with the four numbers in order, and no other member of the field [sws-7.4]', async () => {
    const ask = vi.fn((..._numbers: number[]): unknown => 'closed');
    // Listed in another order, so the order sent is the port's own.
    const field = { value: 'Ada', height: 21, width: 177, y: 133, x: 26 };
    await keyboardRequests(ask).show(field);
    expect(ask.mock.calls).toEqual([[26, 133, 177, 21]]);
  });

  it('sends zero, a fraction and a negative number: any finite one crosses [sws-7.4]', async () => {
    const ask = vi.fn((..._numbers: number[]): unknown => 'closed');
    const field = { x: 0, y: -4.5, width: 100001, height: 0 };
    expect(await keyboardRequests(ask).show(field)).toBe('closed');
    expect(ask.mock.calls).toEqual([[0, -4.5, 100001, 0]]);
  });
});

describe('keyboardRequests: the answer', () => {
  it.each([
    { label: "'closed'", ask: () => 'closed' },
    { label: "a promise of 'closed'", ask: () => Promise.resolve('closed') },
  ])('resolves closed when the shell answers $label [sws-7.3]', async ({ ask }) => {
    expect(await keyboardRequests(ask).show(FIELD)).toBe('closed');
  });

  it.each([
    { label: "'busy'", ask: () => 'busy' },
    { label: "a promise of 'busy'", ask: () => Promise.resolve('busy') },
  ])('resolves busy when the shell answers $label [sws-7.4]', async ({ ask }) => {
    expect(await keyboardRequests(ask).show(FIELD)).toBe('busy');
  });

  it.each(OTHER_ANSWERS)('resolves unavailable when the shell answers $label [sws-7.4]', async ({
    answer,
  }) => {
    expect(await keyboardRequests(() => answer).show(FIELD), 'at once').toBe('unavailable');
    const later = keyboardRequests(() => Promise.resolve(answer));
    expect(await later.show(FIELD), 'by a promise').toBe('unavailable');
  });

  it('resolves unavailable when the shell rejects [sws-7.4]', async () => {
    const requests = keyboardRequests(() => Promise.reject(new Error('refused (test)')));
    expect(await requests.show(FIELD)).toBe('unavailable');
  });

  it('resolves unavailable, with nothing pending, when asking throws [sws-7.4]', async () => {
    const requests = keyboardRequests(boom);
    let answer: Promise<unknown> | undefined;
    expect(() => {
      answer = requests.show(FIELD);
    }).not.toThrow();
    expect(await answer).toBe('unavailable');
    expect(requests.pending()).toBe(false);
  });
});

/** Requests whose every ask the test settles by hand, in `asked` in the order they were made. */
function heldRequests() {
  const asked: ReturnType<typeof deferred>[] = [];
  const requests = keyboardRequests(() => {
    const request = deferred();
    asked.push(request);
    return request.promise;
  });
  return { asked, requests };
}

describe('keyboardRequests: whether a request is pending', () => {
  it('is pending from the call until the shell answers [sws-7.2]', async () => {
    const { asked, requests } = heldRequests();
    expect(requests.pending(), 'before').toBe(false);
    void requests.show(FIELD);
    expect(requests.pending(), 'at once').toBe(true);
    await nextTurn();
    expect(requests.pending(), 'still unanswered').toBe(true);
    asked[0].resolve('closed');
    await nextTurn();
    expect(requests.pending(), 'answered').toBe(false);
  });

  it('is pending no more once the shell rejects [sws-7.2]', async () => {
    const { asked, requests } = heldRequests();
    void requests.show(FIELD);
    expect(requests.pending()).toBe(true);
    asked[0].reject(new Error('refused (test)'));
    await nextTurn();
    expect(requests.pending()).toBe(false);
  });

  it.each([
    { order: 'the older first', first: 0, last: 1 },
    { order: 'the newer first', first: 1, last: 0 },
  ])('two in flight are pending until both are answered, $order [sws-7.2]', async ({
    first,
    last,
  }) => {
    const { asked, requests } = heldRequests();
    void requests.show(FIELD);
    void requests.show(FIELD);
    expect(asked).toHaveLength(2);
    asked[first].resolve('closed');
    await nextTurn();
    expect(requests.pending(), 'one left').toBe(true);
    asked[last].resolve('closed');
    await nextTurn();
    expect(requests.pending(), 'none left').toBe(false);
  });

  it('a rejection ends its own request only [sws-7.2]', async () => {
    const { asked, requests } = heldRequests();
    void requests.show(FIELD);
    void requests.show(FIELD);
    expect(asked).toHaveLength(2);
    asked[0].reject(new Error('refused (test)'));
    await nextTurn();
    expect(requests.pending(), 'one left').toBe(true);
    asked[1].reject(new Error('refused (test)'));
    await nextTurn();
    expect(requests.pending(), 'none left').toBe(false);
  });

  it('a refused field leaves an earlier request pending [sws-7.2]', async () => {
    const { asked, requests } = heldRequests();
    void requests.show(FIELD);
    expect(await requests.show(null)).toBe('unavailable');
    expect(requests.pending()).toBe(true);
    asked[0].resolve('closed');
    await nextTurn();
    expect(requests.pending()).toBe(false);
  });
});
