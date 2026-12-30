// showKeyboardHandler: which requests reach Steam's on-screen keyboard, what Steam is asked, and
// how the one pending request ends.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SteamClient } from './steam';
import { KEYBOARD_BOUND_MS, KEYBOARD_DRAWN_WAIT_MS, showKeyboardHandler } from './steamKeyboard';

type SteamUtils = SteamClient['utils'];
type Rect = readonly [x: unknown, y: unknown, width: unknown, height: unknown];

const FIELD: Rect = [26, 133, 177, 21];
const POSITIONS = ['x', 'y', 'width', 'height'].map((name, index) => ({ name, index }));

/** `rect` with the member at `index` replaced by `value`. */
function replaced(rect: Rect, index: number, value: unknown): Rect {
  return rect.map((member, at) => (at === index ? value : member)) as unknown as Rect;
}

const boom = (): never => {
  throw new Error('gone (test)');
};

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
/** Let every promise already settled reach its callers. */
const settled = () => pass(0);

interface Caller {
  /** What the caller was answered; `undefined` while it waits. */
  answer: string | undefined;
}

/** One call of Steam's keyboard, settled by hand. */
interface SteamCall {
  resolve(value: boolean): void;
  reject(reason: unknown): void;
}

/** Every way Steam's promise can settle. */
const SETTLINGS: { label: string; settle: (call: SteamCall) => void }[] = [
  { label: 'resolves true', settle: (call) => call.resolve(true) },
  { label: 'resolves false', settle: (call) => call.resolve(false) },
  { label: 'rejects', settle: (call) => call.reject(new Error('replaced (test)')) },
];

/** The handler over a Steam whose calls the test settles, at one device pixel per CSS pixel. */
function rig() {
  const steamCalls: SteamCall[] = [];
  const show = vi.fn(
    (_mode: number, _x: number, _y: number, _width: number, _height: number): Promise<boolean> =>
      new Promise<boolean>((resolve, reject) => {
        steamCalls.push({ resolve, reject });
      }),
  );
  const steam = vi.fn((): SteamUtils | undefined => ({ showFloatingGamepadTextInput: show }));
  const scale = vi.fn((): number => 1);
  const dismissed = vi.fn((): void => undefined);
  let listener: ((open: boolean) => void) | undefined;
  const overlay = vi.fn((joined: (open: boolean) => void): void => {
    listener = joined;
  });
  const handler = showKeyboardHandler({ steam, overlay, dismissed });
  return {
    show,
    steam,
    scale,
    overlay,
    dismissed,
    /** `askerScale` is the asking window's; the rig's own when left out. */
    ask(rect: Rect = FIELD, trusted = true, askerScale: () => number = scale): Caller {
      const caller: Caller = { answer: undefined };
      const [x, y, width, height] = rect;
      void handler(trusted, askerScale, x, y, width, height).then(
        (answer) => {
          caller.answer = answer;
        },
        () => {
          caller.answer = 'rejected';
        },
      );
      return caller;
    },
    /** Steam's call number `nth`, from 0. */
    steamCall(nth: number): SteamCall {
      const call = steamCalls[nth];
      if (call === undefined) throw new Error(`Steam was not called ${nth + 1} times (test)`);
      return call;
    },
    /** Steam reports its overlay open or closed. */
    report(open: boolean): void {
      if (listener === undefined) throw new Error('no listener joined the overlay (test)');
      listener(open);
    },
  };
}

type Rig = ReturnType<typeof rig>;

/** Ask once more: Steam is called `times` times in all, and the new request is pending. */
async function expectAcceptsNext(r: Rig, times: number): Promise<Caller> {
  const next = r.ask();
  await settled();
  expect(r.show).toHaveBeenCalledTimes(times);
  expect(next.answer).toBeUndefined();
  return next;
}

describe('steam keyboard: requests refused', () => {
  it('refuses an untrusted caller, and takes the same request from a trusted one [sws-7.4]', async () => {
    const r = rig();
    const untrusted = r.ask(FIELD, false);
    await settled();
    expect(untrusted.answer).toBe('unavailable');
    expect(r.show).not.toHaveBeenCalled();
    await expectAcceptsNext(r, 1);
  });

  const refusedValues: { label: string; value: unknown }[] = [
    { label: 'a numeric string', value: '26' },
    { label: 'null', value: null },
    { label: 'undefined', value: undefined },
    { label: 'NaN', value: Number.NaN },
    { label: 'Infinity', value: Number.POSITIVE_INFINITY },
    { label: '-Infinity', value: Number.NEGATIVE_INFINITY },
    { label: '-1', value: -1 },
    { label: '-0.001', value: -0.001 },
    { label: '100000.001', value: 100000.001 },
    { label: 'a Number object', value: Object(26) },
    { label: 'an object', value: {} },
    { label: 'a bigint', value: 26n },
  ];

  it.each(
    refusedValues.flatMap(({ label, value }) =>
      POSITIONS.map(({ name, index }) => ({ label, value, name, index })),
    ),
  )('refuses $label as $name, and takes the next good request [sws-7.4]', async ({
    value,
    index,
  }) => {
    const r = rig();
    const refused = r.ask(replaced(FIELD, index, value));
    await settled();
    expect(refused.answer).toBe('unavailable');
    expect(r.show).not.toHaveBeenCalled();
    await expectAcceptsNext(r, 1);
  });

  it.each([0, 100000])('takes four numbers at the end of the range, %d [sws-7.4]', async (end) => {
    const r = rig();
    const caller = r.ask([end, end, end, end]);
    await settled();
    expect(r.show.mock.calls).toEqual([[0, end, end, end, end]]);
    expect(caller.answer).toBeUndefined();
  });

  it('answers busy to a second request while the first is pending [sws-7.4]', async () => {
    const r = rig();
    const first = r.ask();
    const second = r.ask();
    await settled();
    expect(second.answer).toBe('busy');
    expect(first.answer).toBeUndefined();
    expect(r.show).toHaveBeenCalledTimes(1);
  });

  it('answers busy to a second request after the first one`s promise rejected [sws-7.4]', async () => {
    const r = rig();
    const first = r.ask();
    r.steamCall(0).reject(new Error('replaced (test)'));
    await settled();
    const second = r.ask();
    await settled();
    expect(second.answer).toBe('busy');
    expect(first.answer).toBeUndefined();
    expect(r.show).toHaveBeenCalledTimes(1);
  });

  it('listens to the overlay once, as it is built [sws-7.4]', async () => {
    const r = rig();
    expect(r.overlay).toHaveBeenCalledTimes(1);
    r.ask();
    r.report(true);
    r.report(false);
    await settled();
    await expectAcceptsNext(r, 2);
    expect(r.overlay).toHaveBeenCalledTimes(1);
  });
});

describe('steam keyboard: Steam absent or unwilling', () => {
  it.each<{ label: string; answer: () => undefined }>([
    { label: 'there is no Steam client', answer: () => undefined },
    { label: 'asking for the client throws', answer: boom },
  ])('answers unavailable when $label, and asks for it again next time [sws-7.4]', async ({
    answer,
  }) => {
    const r = rig();
    r.steam.mockImplementationOnce(answer);
    const caller = r.ask();
    await settled();
    expect(caller.answer).toBe('unavailable');
    expect(r.show).not.toHaveBeenCalled();
    await expectAcceptsNext(r, 1);
  });

  it('answers unavailable when Steam`s call throws, and leaves nothing pending [sws-7.3]', async () => {
    const r = rig();
    r.show.mockImplementationOnce(boom);
    const caller = r.ask();
    await settled();
    expect(caller.answer).toBe('unavailable');
    expect(r.dismissed).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    await expectAcceptsNext(r, 2);
  });

  it.each([
    false,
    undefined,
    1,
  ])('answers unavailable when Steam answers %s, and leaves nothing pending [sws-7.3]', async (value) => {
    const r = rig();
    const caller = r.ask();
    r.steamCall(0).resolve(value as unknown as boolean);
    await settled();
    expect(caller.answer).toBe('unavailable');
    expect(r.dismissed).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    await expectAcceptsNext(r, 2);
  });

  it.each<{ label: string; answer: () => number }>([
    { label: 'throws', answer: boom },
    { label: 'is NaN', answer: () => Number.NaN },
    { label: 'is 0', answer: () => 0 },
    { label: 'is -1', answer: () => -1 },
    { label: 'is Infinity', answer: () => Number.POSITIVE_INFINITY },
  ])('answers unavailable without calling Steam when the scale $label [sws-7.4]', async ({
    answer,
  }) => {
    const r = rig();
    r.scale.mockImplementationOnce(answer);
    const caller = r.ask();
    await settled();
    expect(caller.answer).toBe('unavailable');
    expect(r.show).not.toHaveBeenCalled();
    await expectAcceptsNext(r, 1);
  });

  it.each(
    POSITIONS,
  )('answers unavailable without calling Steam when $name leaves 32 bits once scaled [sws-7.4]', async ({
    index,
  }) => {
    const r = rig();
    r.scale.mockReturnValueOnce(30000);
    const caller = r.ask(replaced([0, 0, 0, 0], index, 100000));
    await settled();
    expect(caller.answer).toBe('unavailable');
    expect(r.show).not.toHaveBeenCalled();
    await expectAcceptsNext(r, 1);
  });

  it('takes the largest 32-bit product, and refuses one above it [sws-7.4]', async () => {
    const largest = 2147483647;
    const r = rig();
    r.scale.mockReturnValueOnce(largest + 1);
    const above = r.ask([1, 0, 0, 0]);
    await settled();
    expect(above.answer).toBe('unavailable');
    expect(r.show).not.toHaveBeenCalled();
    r.scale.mockReturnValueOnce(largest);
    r.ask([1, 0, 0, 0]);
    expect(r.show.mock.calls).toEqual([[0, largest, 0, 0, 0]]);
  });
});

describe('steam keyboard: what Steam is asked', () => {
  it.each<{ scale: number; rect: Rect; pixels: number[] }>([
    { scale: 1, rect: [26, 133, 177, 21], pixels: [26, 133, 177, 21] },
    { scale: 1.5, rect: [26, 133, 177, 21], pixels: [39, 200, 266, 32] },
    { scale: 1.25, rect: [26, 133, 177, 21], pixels: [33, 166, 221, 26] },
    { scale: 1, rect: [26.4, 133.6, 177.4, 21.6], pixels: [26, 134, 177, 22] },
    { scale: 0.5, rect: [26, 134, 178, 22], pixels: [13, 67, 89, 11] },
  ])('asks once for one line over the rectangle $rect in the pixels of scale $scale [sws-7.1]', async ({
    scale,
    rect,
    pixels,
  }) => {
    const r = rig();
    r.scale.mockReturnValue(scale);
    r.ask(rect);
    await settled();
    expect(r.show.mock.calls).toEqual([[0, ...pixels]]);
  });

  it('reads the scale at each request [sws-7.1]', async () => {
    const r = rig();
    r.ask([10, 20, 30, 40]);
    r.report(true);
    r.report(false);
    await settled();
    r.scale.mockReturnValue(2);
    r.ask([10, 20, 30, 40]);
    expect(r.show.mock.calls).toEqual([
      [0, 10, 20, 30, 40],
      [0, 20, 40, 60, 80],
    ]);
  });
});

describe('steam keyboard: two windows that ask', () => {
  it('gives each asker the pixels of its own scale [sws-8.1]', async () => {
    const r = rig();
    r.ask([10, 20, 30, 40], true, () => 1.5);
    r.report(true);
    r.report(false);
    await settled();
    r.ask([10, 20, 30, 40], true, () => 2);
    expect(r.show.mock.calls).toEqual([
      [0, 15, 30, 45, 60],
      [0, 20, 40, 60, 80],
    ]);
  });

  it('answers busy to the second while the first is pending, and does not read its scale [sws-8.1]', async () => {
    const r = rig();
    const scale = vi.fn(() => 2);
    const first = r.ask([10, 20, 30, 40], true, () => 1.5);
    const second = r.ask([10, 20, 30, 40], true, scale);
    await settled();
    expect(second.answer).toBe('busy');
    expect(first.answer).toBeUndefined();
    expect(scale).not.toHaveBeenCalled();
    expect(r.show.mock.calls).toEqual([[0, 15, 30, 45, 60]]);
  });

  it('reads the scale of a request it takes once [sws-8.1]', async () => {
    const scale = vi.fn(() => 2);
    rig().ask(FIELD, true, scale);
    await settled();
    expect(scale).toHaveBeenCalledTimes(1);
  });

  it.each<{ label: string; ask: (r: Rig, scale: () => number) => Caller; answer: string }>([
    {
      label: 'an untrusted caller',
      ask: (r, scale) => r.ask(FIELD, false, scale),
      answer: 'unavailable',
    },
    {
      label: 'a refused rectangle',
      ask: (r, scale) => r.ask(replaced(FIELD, 0, -1), true, scale),
      answer: 'unavailable',
    },
    {
      label: 'a request made under an open overlay',
      ask: (r, scale) => {
        r.report(true);
        return r.ask(FIELD, true, scale);
      },
      answer: 'busy',
    },
    {
      label: 'a request made while there is no Steam client',
      ask: (r, scale) => {
        r.steam.mockReturnValue(undefined);
        return r.ask(FIELD, true, scale);
      },
      answer: 'unavailable',
    },
  ])('does not read the scale of $label [sws-8.1]', async ({ ask, answer }) => {
    const scale = vi.fn(() => 2);
    const caller = ask(rig(), scale);
    await settled();
    expect(caller.answer).toBe(answer);
    expect(scale).not.toHaveBeenCalled();
  });
});

describe('steam keyboard: how a pending request ends', () => {
  it('ends when Steam says the keyboard was shown and has gone, and says so once [sws-7.3]', async () => {
    const r = rig();
    const caller = r.ask();
    await settled();
    expect(caller.answer).toBeUndefined();
    expect(r.dismissed).not.toHaveBeenCalled();
    r.steamCall(0).resolve(true);
    await settled();
    expect(caller.answer).toBe('closed');
    expect(r.dismissed).toHaveBeenCalledTimes(1);
    await expectAcceptsNext(r, 2);
  });

  it('has ended before it says the keyboard has gone [sws-7.3]', async () => {
    const r = rig();
    const inner: Caller[] = [];
    r.dismissed.mockImplementationOnce(() => {
      inner.push(r.ask());
    });
    const caller = r.ask();
    r.steamCall(0).resolve(true);
    await settled();
    expect(caller.answer).toBe('closed');
    expect(r.show).toHaveBeenCalledTimes(2);
    expect(inner).toEqual([{ answer: undefined }]);
  });

  it('answers closed when telling that the keyboard has gone throws [sws-7.3]', async () => {
    const r = rig();
    r.dismissed.mockImplementationOnce(boom);
    const caller = r.ask();
    r.steamCall(0).resolve(true);
    await settled();
    expect(caller.answer).toBe('closed');
    await expectAcceptsNext(r, 2);
  });

  it('stays pending when the overlay opens and ends when it closes [sws-7.3]', async () => {
    const r = rig();
    const caller = r.ask();
    r.report(true);
    await settled();
    expect(caller.answer).toBeUndefined();
    r.report(false);
    await settled();
    expect(caller.answer).toBe('closed');
    expect(r.dismissed).not.toHaveBeenCalled();
    await expectAcceptsNext(r, 2);
  });

  it('ends at the bound and not a millisecond before [sws-7.3]', async () => {
    const r = rig();
    const caller = r.ask();
    r.report(true);
    await pass(KEYBOARD_BOUND_MS - 1);
    expect(caller.answer).toBeUndefined();
    await pass(1);
    expect(caller.answer).toBe('closed');
    expect(r.dismissed).not.toHaveBeenCalled();
    r.report(false);
    await expectAcceptsNext(r, 2);
  });

  it.each<{ label: string; end: (r: Rig) => void }>([
    { label: 'Steam`s answer', end: (r) => r.steamCall(0).resolve(true) },
    { label: 'the closed overlay', end: (r) => r.report(false) },
  ])('gives the next request a bound of its own after $label [sws-7.3]', async ({ end }) => {
    const r = rig();
    // As in the app, where every listener of the overlay hears it.
    r.dismissed.mockImplementation(() => r.report(false));
    r.ask();
    r.report(true);
    await pass(KEYBOARD_BOUND_MS / 2);
    end(r);
    await settled();
    expect(vi.getTimerCount()).toBe(0);
    const next = await expectAcceptsNext(r, 2);
    r.report(true);
    await pass(KEYBOARD_BOUND_MS - 1);
    expect(next.answer).toBeUndefined();
    await pass(1);
    expect(next.answer).toBe('closed');
  });

  it('stays pending when Steam`s promise rejects, until the overlay closes [sws-7.3]', async () => {
    const r = rig();
    const caller = r.ask();
    r.report(true);
    r.steamCall(0).reject(new Error('replaced (test)'));
    await settled();
    expect(caller.answer).toBeUndefined();
    r.report(false);
    await settled();
    expect(caller.answer).toBe('closed');
    expect(r.dismissed).not.toHaveBeenCalled();
    await expectAcceptsNext(r, 2);
  });

  it('counts the bound from the call when Steam`s promise rejects later [sws-7.3]', async () => {
    const r = rig();
    const caller = r.ask();
    r.report(true);
    await pass(1000);
    r.steamCall(0).reject(new Error('replaced (test)'));
    await pass(KEYBOARD_BOUND_MS - 1001);
    expect(caller.answer).toBeUndefined();
    await pass(1);
    expect(caller.answer).toBe('closed');
    expect(r.dismissed).not.toHaveBeenCalled();
    r.report(false);
    await expectAcceptsNext(r, 2);
  });

  it.each(
    SETTLINGS,
  )('keeps the second request pending when the ended one`s promise $label [sws-7.3]', async ({
    settle,
  }) => {
    const r = rig();
    const first = r.ask();
    r.report(true);
    r.report(false);
    await settled();
    const second = await expectAcceptsNext(r, 2);
    settle(r.steamCall(0));
    await settled();
    expect(first.answer).toBe('closed');
    expect(second.answer).toBeUndefined();
    expect(r.dismissed).not.toHaveBeenCalled();
    r.steamCall(1).resolve(true);
    await settled();
    expect(second.answer).toBe('closed');
    expect(r.dismissed).toHaveBeenCalledTimes(1);
  });

  it('forgets a closed overlay reported while nothing is pending [sws-7.3]', async () => {
    const r = rig();
    r.report(false);
    const caller = await expectAcceptsNext(r, 1);
    r.report(true);
    r.report(false);
    await settled();
    expect(caller.answer).toBe('closed');
  });
});

describe('steam keyboard: accepted and not drawn', () => {
  /** A handler whose first request ended because no overlay was reported open. */
  async function undrawn(): Promise<{ r: Rig; first: Caller }> {
    const r = rig();
    const first = r.ask();
    await pass(KEYBOARD_DRAWN_WAIT_MS);
    expect(first.answer).toBe('unavailable');
    return { r, first };
  }

  it('waits one second for the keyboard to be drawn [rb-185.1]', () => {
    expect(KEYBOARD_DRAWN_WAIT_MS).toBe(1000);
  });

  it.each<{ label: string; before?: boolean[]; after: (r: Rig) => void }>([
    { label: 'nothing is reported', after: () => undefined },
    {
      label: 'Steam`s promise rejects',
      after: (r) => r.steamCall(0).reject(new Error('replaced (test)')),
    },
    { label: 'the overlay is reported closed alone', after: (r) => r.report(false) },
    {
      label: 'the overlay opened and closed before the call, and is reported closed after it',
      before: [true, false],
      after: (r) => r.report(false),
    },
  ])('answers unavailable at the wait and not a millisecond before when $label [rb-185.1]', async ({
    before = [],
    after,
  }) => {
    const r = rig();
    for (const open of before) r.report(open);
    const caller = r.ask();
    after(r);
    await pass(KEYBOARD_DRAWN_WAIT_MS - 1);
    expect(caller.answer).toBeUndefined();
    await pass(1);
    expect(caller.answer).toBe('unavailable');
    expect(vi.getTimerCount()).toBe(0);
    expect(r.dismissed).not.toHaveBeenCalled();
  });

  it.each<{ label: string; reports: boolean[] }>([
    { label: 'nothing more is reported', reports: [] },
    { label: 'the overlay is reported closed alone', reports: [false] },
  ])('answers the next request unavailable at once, without Steam, when $label [rb-185.2]', async ({
    reports,
  }) => {
    const { r } = await undrawn();
    for (const open of reports) r.report(open);
    const next = r.ask();
    await settled();
    expect(next.answer).toBe('unavailable');
    expect(r.show).toHaveBeenCalledTimes(1);
    expect(r.scale).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('answers another window unavailable without reading its scale [rb-185.2]', async () => {
    const { r } = await undrawn();
    const scale = vi.fn(() => 2);
    const other = r.ask(FIELD, true, scale);
    await settled();
    expect(other.answer).toBe('unavailable');
    expect(scale).not.toHaveBeenCalled();
    expect(r.show).toHaveBeenCalledTimes(1);
  });

  it('answers busy once the overlay opens, and asks and waits again once it closes [rb-185.2]', async () => {
    const { r } = await undrawn();
    r.report(true);
    const under = r.ask();
    await settled();
    expect(under.answer).toBe('busy');
    expect(r.show).toHaveBeenCalledTimes(1);
    r.report(false);
    const next = await expectAcceptsNext(r, 2);
    await pass(KEYBOARD_DRAWN_WAIT_MS - 1);
    expect(next.answer).toBeUndefined();
    await pass(1);
    expect(next.answer).toBe('unavailable');
  });

  it.each(
    SETTLINGS,
  )('goes on answering unavailable when the ended request`s promise $label [rb-185.2]', async ({
    settle,
  }) => {
    const { r } = await undrawn();
    settle(r.steamCall(0));
    await settled();
    expect(r.dismissed).not.toHaveBeenCalled();
    const next = r.ask();
    await settled();
    expect(next.answer).toBe('unavailable');
    expect(r.show).toHaveBeenCalledTimes(1);
  });

  it.each(
    SETTLINGS,
  )('keeps a newer request pending when the ended one`s promise $label [rb-185.2]', async ({
    settle,
  }) => {
    const { r, first } = await undrawn();
    r.report(true);
    r.report(false);
    const newer = await expectAcceptsNext(r, 2);
    settle(r.steamCall(0));
    await settled();
    expect(newer.answer).toBeUndefined();
    expect(first.answer).toBe('unavailable');
    expect(r.dismissed).not.toHaveBeenCalled();
  });
});

describe('steam keyboard: drawn since the call', () => {
  it.each<{ label: string; end: (r: Rig) => void; dismissals: number }>([
    { label: 'Steam`s answer', end: (r) => r.steamCall(0).resolve(true), dismissals: 1 },
    { label: 'the closed overlay', end: (r) => r.report(false), dismissals: 0 },
  ])('stays pending past the wait when the overlay opened within it, until $label [rb-185.3]', async ({
    end,
    dismissals,
  }) => {
    const r = rig();
    const caller = r.ask();
    await pass(KEYBOARD_DRAWN_WAIT_MS - 1);
    r.report(true);
    await pass(KEYBOARD_DRAWN_WAIT_MS);
    expect(caller.answer).toBeUndefined();
    end(r);
    await settled();
    expect(caller.answer).toBe('closed');
    expect(r.dismissed).toHaveBeenCalledTimes(dismissals);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('counts the bound from the call and not from the open overlay [rb-185.3]', async () => {
    const r = rig();
    const caller = r.ask();
    await pass(KEYBOARD_DRAWN_WAIT_MS - 1);
    r.report(true);
    await pass(KEYBOARD_BOUND_MS - KEYBOARD_DRAWN_WAIT_MS);
    expect(caller.answer).toBeUndefined();
    await pass(1);
    expect(caller.answer).toBe('closed');
  });

  it('counts an overlay reported open before Steam`s call returns [rb-185.3]', async () => {
    const r = rig();
    r.show.mockImplementationOnce(() => {
      r.report(true);
      return new Promise<boolean>(() => undefined);
    });
    const caller = r.ask();
    await pass(KEYBOARD_DRAWN_WAIT_MS);
    expect(caller.answer).toBeUndefined();
    r.report(false);
    await settled();
    expect(caller.answer).toBe('closed');
  });
});

describe('steam keyboard: while Steam may be drawing a keyboard', () => {
  const REFUSED: { label: string; rect: Rect; trusted: boolean }[] = [
    { label: 'a malformed request', rect: replaced(FIELD, 0, -1), trusted: true },
    { label: 'an untrusted request', rect: FIELD, trusted: false },
  ];

  it.each(
    REFUSED,
  )('answers unavailable to $label while another is pending, and leaves that one pending [sws-7.4]', async ({
    rect,
    trusted,
  }) => {
    const r = rig();
    const first = r.ask();
    const refused = r.ask(rect, trusted);
    await settled();
    expect(refused.answer).toBe('unavailable');
    expect(r.show).toHaveBeenCalledTimes(1);
    expect(first.answer).toBeUndefined();
    r.steamCall(0).resolve(true);
    await settled();
    expect(first.answer).toBe('closed');
  });

  it.each(REFUSED)('answers unavailable to $label while the overlay is open [sws-7.4]', async ({
    rect,
    trusted,
  }) => {
    const r = rig();
    r.report(true);
    const refused = r.ask(rect, trusted);
    await settled();
    expect(refused.answer).toBe('unavailable');
    expect(r.show).not.toHaveBeenCalled();
  });

  it('reaches Steam before the overlay has reported anything [sws-7.4]', async () => {
    await expectAcceptsNext(rig(), 1);
  });

  it.each([
    { label: 'open', reports: [true] },
    { label: 'closed and then open', reports: [false, true] },
  ])('answers busy once the overlay reported $label, until it reports closed [sws-7.4]', async ({
    reports,
  }) => {
    const r = rig();
    for (const open of reports) r.report(open);
    const caller = r.ask();
    await settled();
    expect(caller.answer).toBe('busy');
    expect(r.show).not.toHaveBeenCalled();
    expect(vi.getTimerCount(), 'nothing is pending').toBe(0);
    r.report(false);
    await expectAcceptsNext(r, 1);
  });

  it('answers busy after a request ended at the bound under an open overlay, until it closes [sws-7.4]', async () => {
    const r = rig();
    const first = r.ask();
    r.report(true);
    await pass(KEYBOARD_BOUND_MS);
    expect(first.answer).toBe('closed');
    const second = r.ask();
    await settled();
    expect(second.answer).toBe('busy');
    expect(r.show).toHaveBeenCalledTimes(1);
    r.report(false);
    await expectAcceptsNext(r, 2);
  });

  it('takes the next request once the dismissal has reported the overlay closed [sws-7.4]', async () => {
    const r = rig();
    // As in the app, where every listener of the overlay hears it.
    r.dismissed.mockImplementation(() => r.report(false));
    const first = r.ask();
    r.report(true);
    r.steamCall(0).resolve(true);
    await settled();
    expect(first.answer).toBe('closed');
    expect(r.dismissed).toHaveBeenCalledTimes(1);
    await expectAcceptsNext(r, 2);
  });

  it.each<{ label: string; fail: (r: Rig) => void }>([
    { label: 'the Steam client has gone', fail: (r) => r.steam.mockReturnValue(undefined) },
    { label: 'the scale is no longer a number', fail: (r) => r.scale.mockReturnValue(Number.NaN) },
  ])('answers busy, not unavailable, while pending when $label [sws-7.4]', async ({ fail }) => {
    const r = rig();
    const first = r.ask();
    fail(r);
    const second = r.ask();
    await settled();
    expect(second.answer).toBe('busy');
    expect(first.answer).toBeUndefined();
    expect(r.show).toHaveBeenCalledTimes(1);
  });
});
