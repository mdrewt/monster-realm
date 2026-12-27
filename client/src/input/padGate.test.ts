/**
 * padGate.test.ts: the gate asked before each pad read whether the pad is elsewhere, and whether
 * that has just begun. Pure, node env: each reason is a function the test answers for.
 */
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { createPadGate } from './padGate';

const HERE = { elsewhere: false, began: false };
const BEGAN = { elsewhere: true, began: true };
const STILL_AWAY = { elsewhere: true, began: false };

/** One reason and the answer the test gives for it. */
function reason(holds: boolean): { holds: boolean; readonly ask: () => boolean } {
  const state = { holds, ask: (): boolean => state.holds };
  return state;
}

describe('createPadGate', () => {
  it('with no reason the pad is never elsewhere [sws-5.4]', () => {
    const gate = createPadGate([]);
    expect([gate.read(), gate.read()]).toEqual([HERE, HERE]);
  });

  it('with one reason the pad is elsewhere exactly while the reason holds [sws-5.4]', () => {
    const away = reason(false);
    const gate = createPadGate([away.ask]);
    const seen = [false, true, true, false, true].map((holds) => {
      away.holds = holds;
      return gate.read().elsewhere;
    });
    expect(seen).toEqual([false, true, true, false, true]);
  });

  it('a pause begins on the first read that finds a reason holding, and again after each gap [sws-5.4]', () => {
    const away = reason(false);
    const gate = createPadGate([away.ask]);
    const seen = [false, true, true, false, true].map((holds) => {
      away.holds = holds;
      return gate.read().began;
    });
    expect(seen).toEqual([false, true, false, false, true]);
  });

  it('a reason that holds at the very first read begins a pause there [sws-5.4]', () => {
    const gate = createPadGate([reason(true).ask]);
    expect([gate.read(), gate.read()]).toEqual([BEGAN, STILL_AWAY]);
  });

  it('with two reasons the pad is elsewhere while either holds [sws-5.4]', () => {
    const first = reason(true);
    const second = reason(false);
    const gate = createPadGate([first.ask, second.ask]);
    expect(gate.read().elsewhere, 'the first alone').toBe(true);
    second.holds = true;
    expect(gate.read().elsewhere, 'both').toBe(true);
    first.holds = false;
    expect(gate.read().elsewhere, 'the second alone').toBe(true);
    second.holds = false;
    expect(gate.read().elsewhere, 'neither').toBe(false);
  });

  it('one reason taking over from another without a gap begins no second pause [sws-5.4]', () => {
    const first = reason(true);
    const second = reason(false);
    const gate = createPadGate([first.ask, second.ask]);
    expect(gate.read()).toEqual(BEGAN);
    first.holds = false;
    second.holds = true;
    expect(gate.read()).toEqual(STILL_AWAY);
  });

  it('two gates over the same reason each begin their own pause [sws-5.4]', () => {
    const away = reason(true);
    const one = createPadGate([away.ask]);
    const other = createPadGate([away.ask]);
    expect([one.read(), one.read()]).toEqual([BEGAN, STILL_AWAY]);
    expect(other.read()).toEqual(BEGAN);
  });

  it('over any answers, elsewhere is any reason holding and began is its rising edge [sws-5.4]', () => {
    // Up to four reasons, and each read's answers to all of them.
    const answers = fc.integer({ min: 0, max: 4 }).chain((count) =>
      fc.record({
        count: fc.constant(count),
        reads: fc.array(fc.array(fc.boolean(), { minLength: count, maxLength: count }), {
          minLength: 1,
          maxLength: 30,
        }),
      }),
    );
    fc.assert(
      fc.property(answers, ({ count, reads }) => {
        let now: readonly boolean[] = [];
        const gate = createPadGate(Array.from({ length: count }, (_, i) => () => now[i] === true));
        let before = false;
        for (const read of reads) {
          now = read;
          const elsewhere = read.includes(true);
          expect(gate.read()).toEqual({ elsewhere, began: elsewhere && !before });
          before = elsewhere;
        }
      }),
      { seed: 505 },
    );
  });
});
