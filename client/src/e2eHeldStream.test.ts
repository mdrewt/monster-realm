// np-a.9's held-walk rule: the server-dated held-step log, which steps are late, which late step
// explains a failed stream check, and the text of a repeated setup and of an immediate failure.
import { describe, expect, it } from 'vitest';
import {
  explainingStep,
  firstTileDrawnIdle,
  formatGap,
  formatHeldSteps,
  gapEndingAt,
  type HeldStep,
  heldSteps,
  isExplained,
  isLateStep,
  repeatRecord,
  type StampedRow,
  type StreamCheck,
  type StreamFault,
  type StreamGap,
  streamFailure,
  TILE_CHECKS,
} from '../e2e/heldStream';

/** U+2264, the `≤` of a `<tile>@≤50` entry. */
const LE = String.fromCharCode(0x2264);

function row(tileX: number, action: string, moveStartedAt: number, writtenAt: number): StampedRow {
  return {
    tileX,
    action,
    moveStartedAtMs: String(moveStartedAt),
    writtenAtMs: String(writtenAt),
  };
}

/**
 * A walk from x=1: the step off the start onto 2 (slot 1000..1200), the Idle row on 2 written at
 * 1200 + idleLag, then the step onto 3 whose slot starts d ms after 1200, the end of 2's slot.
 */
function twoSteps(d: number, idleLag = 0): StampedRow[] {
  return [
    row(2, 'Walking', 1000, 1003),
    row(2, 'Idle', 1000, 1200 + idleLag),
    row(3, 'Walking', 1200 + d, 1200 + d + 3),
  ];
}

const ms = (tile: number, lateMs: number): HeldStep => ({ tile, kind: 'ms', lateMs });
const onEnd = (tile: number): HeldStep => ({ tile, kind: 'onEnd' });
const unknown = (tile: number): HeldStep => ({ tile, kind: 'unknown' });

function gap(startTile: number, endTile: number, gapMs = 200, endAtMs = 11138): StreamGap {
  return { startTile, endTile, ms: gapMs, endAtMs };
}

function fault(
  check: StreamCheck,
  gaps: StreamGap[],
  message = `PRECONDITION: ${check}`,
): StreamFault {
  return { check, gaps, message };
}

/** The walk of master CI's red np-a.9 run: the tiles its watcher held and when it first held each. */
const CI_TILES = [1, 2, 3, 4, 5, 6, 7];
const CI_ARRIVALS = [9972, 10305, 10938, 11138, 11522, 11921, 12338];
/** The first line of that run's failed check. */
const CI_MESSAGE =
  'PRECONDITION: two position changes on consecutive ticks at or before the release ' +
  '(gaps 200 ms ending at 4@11138; arrivals 1@9972 2@10305 3@10938 4@11138 5@11522 6@11921 7@12338)';

const NO_TILE_CHECKS: StreamCheck[] = [
  'idle-rows',
  'two-steps-apart',
  'not-three-steps-apart',
  'inconclusive',
];

describe('heldSteps', () => {
  // d = 100 <= 150: arrival d + 50 = 150 after the Idle row's tick (written at the slot end).
  it('dates an on-time step d + ALLOW_MS after the Idle row when d <= LATE_STEP_SPAN_MS - ALLOW_MS [wr261204-np1.1]', () => {
    expect(heldSteps(twoSteps(100), 1)).toEqual([ms(3, 150)]);
  });

  // d = 150 is the first branch's top: 150 + 50 = 200.
  it('dates a step exactly SERVER_STEP_MS after the Idle row at the first branch`s top [wr261204-np1.1]', () => {
    expect(heldSteps(twoSteps(150), 1)).toEqual([ms(3, 200)]);
  });

  // d = 200, midway branch: (200 + 250) / 2 = 225.
  it('dates a late step in the midway branch as (d + LATE_STEP_SPAN_MS + ALLOW_MS) / 2 [wr261204-np1.1]', () => {
    expect(heldSteps(twoSteps(200), 1)).toEqual([ms(3, 225)]);
  });

  // d = 151, midway branch: (151 + 250) / 2 = 200.5, rounded to 201.
  it('rounds a midway-branch arrival to whole ms [wr261204-np1.1]', () => {
    expect(heldSteps(twoSteps(151), 1)).toEqual([ms(3, 201)]);
  });

  // d = 300 >= 250: the arrival is d.
  it('dates a late step past LATE_STEP_SPAN_MS + ALLOW_MS as d [wr261204-np1.1]', () => {
    expect(heldSteps(twoSteps(300), 1)).toEqual([ms(3, 300)]);
  });

  // Idle row written 13 ms after the slot end: 1200 + (100 + 50) - 1213 = 137.
  it('measures the arrival from the tick that wrote the Idle row, not the slot end [wr261204-np1.1]', () => {
    expect(heldSteps(twoSteps(100, 13), 1)).toEqual([ms(3, 137)]);
  });

  // Two Idle rows on 2 (written 1200 and 1400); step onto 3 at d = 300: 1200 + 300 - 1200 = 300.
  it('measures from the first Idle row the watcher drew on the tile [wr261204-np1.1]', () => {
    const rows = [
      row(2, 'Walking', 1000, 1003),
      row(2, 'Idle', 1000, 1200),
      row(2, 'Idle', 1000, 1400),
      row(3, 'Walking', 1500, 1503),
    ];
    expect(heldSteps(rows, 1)).toEqual([ms(3, 300)]);
  });

  it('shows a step whose slot starts on the previous slot`s end as on-end [wr261204-np1.1]', () => {
    expect(heldSteps(twoSteps(0), 1)).toEqual([onEnd(3)]);
  });

  it('shows a step whose slot starts before the previous slot`s end as on-end [wr261204-np1.1]', () => {
    expect(heldSteps(twoSteps(-20), 1)).toEqual([onEnd(3)]);
  });

  it('shows a step from a tile with no Idle row drawn as unknown [wr261204-np1.1]', () => {
    const rows = [
      row(2, 'Walking', 1000, 1003),
      row(2, 'Walking', 1000, 1200),
      row(3, 'Walking', 1300, 1303),
    ];
    expect(heldSteps(rows, 1)).toEqual([unknown(3)]);
  });

  /** A walk onto tile 1 (slot 800..1000), its Idle row at 1000, then a step onto 2 at d = 100. */
  const offTileOne = (): StampedRow[] => [
    row(1, 'Walking', 800, 803),
    row(1, 'Idle', 800, 1000),
    row(2, 'Walking', 1100, 1103),
  ];

  it('leaves out the step off the start tile [wr261204-np1.1]', () => {
    expect(heldSteps(offTileOne(), 1)).toEqual([]);
  });

  // Positive control: the same rows from a start elsewhere list the step onto 2:
  // 1000 + (100 + 50) - 1000 = 150.
  it('lists the step off tile 1 when the walk starts elsewhere [wr261204-np1.1]', () => {
    expect(heldSteps(offTileOne(), 5)).toEqual([ms(2, 150)]);
  });

  // The middle row repeats the Idle row's writtenAtMs, so it is that row: dropped. Counted, it
  // would be a step onto 3 at d = 50 (100); dropped, the step is the next row, d = 100 (150).
  it('counts consecutive rows with the same writtenAtMs once, keeping the first [wr261204-np1.1]', () => {
    const rows = [
      row(2, 'Walking', 1000, 1003),
      row(2, 'Idle', 1000, 1200),
      row(3, 'Walking', 1250, 1200),
      row(3, 'Walking', 1300, 1303),
    ];
    expect(heldSteps(rows, 1)).toEqual([ms(3, 150)]);
  });

  it('reads the same log when each row is drawn by several frames [wr261204-np1.1]', () => {
    const once = twoSteps(200);
    const repeated = once.flatMap((r) => [r, { ...r }, { ...r }]);
    expect(heldSteps(repeated, 1)).toEqual([ms(3, 225)]);
  });

  it('skips frames with no row [wr261204-np1.1]', () => {
    const [a, b, c] = twoSteps(300) as [StampedRow, StampedRow, StampedRow];
    expect(heldSteps([null, a, null, b, null, null, c, null], 1)).toEqual([ms(3, 300)]);
  });

  // 3: d = 100 -> 150; 4: d = 300 -> 300; 5: d = 0 -> on-end; 6: no Idle row on 5 -> unknown;
  // 7: d = 200 -> 225.
  it('lists every held step after the first in walk order [wr261204-np1.1]', () => {
    const rows = [
      row(2, 'Walking', 1000, 1003),
      row(2, 'Idle', 1000, 1200),
      row(3, 'Walking', 1300, 1303),
      row(3, 'Idle', 1300, 1500),
      row(4, 'Walking', 1800, 1803),
      row(4, 'Idle', 1800, 2000),
      row(5, 'Walking', 2000, 2003),
      row(6, 'Walking', 2300, 2303),
      row(6, 'Idle', 2300, 2500),
      row(7, 'Walking', 2700, 2703),
    ];
    expect(heldSteps(rows, 1)).toEqual([ms(3, 150), ms(4, 300), onEnd(5), unknown(6), ms(7, 225)]);
  });

  it('lists nothing for no rows [wr261204-np1.1]', () => {
    expect(heldSteps([], 1)).toEqual([]);
    expect(heldSteps([null, null], 1)).toEqual([]);
  });
});

describe('formatHeldSteps', () => {
  it('writes <tile>@<ms>, <tile>@<=50 and <tile>@? space-joined [wr261204-np1.1]', () => {
    expect(formatHeldSteps([ms(3, 150), ms(4, 300), onEnd(5), unknown(6), ms(7, 225)])).toBe(
      `3@150 4@300 5@${LE}50 6@? 7@225`,
    );
  });

  it('writes the empty string for no steps [wr261204-np1.1]', () => {
    expect(formatHeldSteps([])).toBe('');
  });
});

describe('isLateStep', () => {
  it('is false for a step 199 ms after its tick [wr261204-np1.1]', () => {
    expect(isLateStep(ms(3, 199))).toBe(false);
  });

  it('is true for a step SERVER_STEP_MS after its tick [wr261204-np1.1]', () => {
    expect(isLateStep(ms(3, 200))).toBe(true);
  });

  it('is true for an on-end step [wr261204-np1.1]', () => {
    expect(isLateStep(onEnd(3))).toBe(true);
  });

  it('is true for an unknown step [wr261204-np1.1]', () => {
    expect(isLateStep(unknown(3))).toBe(true);
  });
});

describe('explainingStep', () => {
  it('names the missed-two-ticks and consecutive-tick checks as the checks that name tiles [wr261204-np1.1]', () => {
    expect([...TILE_CHECKS].sort()).toEqual(['consecutive-ticks', 'missed-two-ticks']);
  });

  for (const check of ['missed-two-ticks', 'consecutive-ticks'] as const) {
    it(`${check}: an on-time step on a named tile explains nothing [wr261204-np1.1]`, () => {
      expect(explainingStep(fault(check, [gap(3, 4)]), [ms(3, 150), ms(4, 199)])).toBeUndefined();
    });

    it(`${check}: an on-end step on a named tile explains it [wr261204-np1.1]`, () => {
      const steps = [ms(3, 150), onEnd(4)];
      expect(explainingStep(fault(check, [gap(3, 4)]), steps)).toBe(steps[1]);
    });

    it(`${check}: an unknown step on a named tile explains it [wr261204-np1.1]`, () => {
      const steps = [ms(3, 150), unknown(4)];
      expect(explainingStep(fault(check, [gap(3, 4)]), steps)).toBe(steps[1]);
    });

    it(`${check}: no named tiles explains nothing [wr261204-np1.1]`, () => {
      expect(explainingStep(fault(check, []), [ms(3, 300), onEnd(4), unknown(5)])).toBeUndefined();
    });

    it(`${check}: returns the first explaining step in walk order [wr261204-np1.1]`, () => {
      const steps = [ms(3, 250), ms(4, 150), ms(5, 300)];
      expect(explainingStep(fault(check, [gap(4, 5), gap(2, 3)]), steps)).toBe(steps[0]);
    });

    it(`${check}: the answer does not change with the tiles its message names [ci-fix-20261226T2204.4]`, () => {
      const steps = [ms(3, 150), ms(4, 250), ms(5, 150), ms(6, 300)];
      for (const message of [
        'PRECONDITION: x',
        'PRECONDITION: x (gaps 200 ms ending at 4@11138)',
        'PRECONDITION: x (gaps 200 ms ending at 6@11921)',
      ]) {
        expect(explainingStep(fault(check, [gap(3, 4)], message), steps), message).toBe(steps[1]);
      }
    });

    it(`${check}: a gap named only in the message explains nothing [ci-fix-20261226T2204.4]`, () => {
      const f = fault(check, [], 'PRECONDITION: x (gaps 200 ms ending at 4@11138)');
      expect(explainingStep(f, [ms(3, 300), ms(4, 300)])).toBeUndefined();
    });
  }

  it('missed-two-ticks: a late step on a named tile explains it, not a late step on another tile [wr261204-np1.1]', () => {
    const steps = [ms(3, 150), ms(4, 300), ms(5, 250)];
    expect(explainingStep(fault('missed-two-ticks', [gap(4, 5, 600)]), steps)).toBe(steps[2]);
  });

  it('consecutive-ticks: a late step on a named tile explains it, not a late step on another tile [wr261204-np1.1]', () => {
    const steps = [ms(3, 300), ms(4, 150), ms(5, 250)];
    expect(explainingStep(fault('consecutive-ticks', [gap(4, 5)]), steps)).toBe(steps[2]);
  });

  it('missed-two-ticks: a late step only on another tile explains nothing [wr261204-np1.1] [ci-fix-20261226T2204.2]', () => {
    const f = fault('missed-two-ticks', [gap(3, 4, 600)]);
    expect(explainingStep(f, [ms(3, 300), ms(4, 150)])).toBeUndefined();
  });

  it('consecutive-ticks: a late step only on another tile, before the gap, explains nothing [wr261204-np1.1] [ci-fix-20261226T2204.3]', () => {
    const f = fault('consecutive-ticks', [gap(4, 5)]);
    expect(explainingStep(f, [ms(3, 300), ms(4, 150), ms(5, 150)])).toBeUndefined();
  });

  for (const check of NO_TILE_CHECKS) {
    it(`${check}: the first late step anywhere explains it [wr261204-np1.1]`, () => {
      const steps = [ms(3, 150), ms(4, 220), unknown(5)];
      expect(explainingStep(fault(check, []), steps)).toBe(steps[1]);
    });

    it(`${check}: an on-end step anywhere explains it [wr261204-np1.1]`, () => {
      const steps = [ms(3, 150), onEnd(4)];
      expect(explainingStep(fault(check, []), steps)).toBe(steps[1]);
    });

    it(`${check}: every step on time explains nothing [wr261204-np1.1]`, () => {
      expect(explainingStep(fault(check, []), [ms(3, 150), ms(4, 199)])).toBeUndefined();
    });

    it(`${check}: no steps explains nothing [wr261204-np1.1]`, () => {
      expect(explainingStep(fault(check, []), [])).toBeUndefined();
    });
  }
});

describe('explainingStep: a short gap (consecutive-ticks)', () => {
  const explain = (gaps: StreamGap[], steps: HeldStep[]): HeldStep | undefined =>
    explainingStep(fault('consecutive-ticks', gaps), steps);

  it('the late step on the starting tile explains the gap of the red CI run [ci-fix-20261226T2204.1]', () => {
    const steps = [ms(3, 200), ms(4, 142), ms(5, 167), ms(6, 178), ms(7, 160)];
    const f = fault('consecutive-ticks', [gapEndingAt(CI_TILES, CI_ARRIVALS, 3)], CI_MESSAGE);
    expect(explainingStep(f, steps)).toBe(steps[0]);
  });

  it('a late step on the ending tile only explains it [ci-fix-20261226T2204.1]', () => {
    const steps = [ms(3, 150), ms(4, 250)];
    expect(explain([gap(3, 4)], steps)).toBe(steps[1]);
  });

  it('with late steps on both tiles, the first in walk order explains it [ci-fix-20261226T2204.1]', () => {
    const steps = [ms(3, 200), ms(4, 250)];
    expect(explain([gap(3, 4)], steps)).toBe(steps[0]);
  });

  it('an on-end step on the starting tile explains it [ci-fix-20261226T2204.1]', () => {
    const steps = [onEnd(3), ms(4, 150)];
    expect(explain([gap(3, 4)], steps)).toBe(steps[0]);
  });

  it('an unknown step on the starting tile explains it [ci-fix-20261226T2204.1]', () => {
    const steps = [unknown(3), ms(4, 150)];
    expect(explain([gap(3, 4)], steps)).toBe(steps[0]);
  });

  it('a late step on the starting tile explains a gap that skips a tile [ci-fix-20261226T2204.1]', () => {
    const steps = [ms(3, 200), ms(5, 150)];
    expect(explain([gap(3, 5)], steps)).toBe(steps[0]);
  });

  it('two gaps each with a late step of their own are explained by the first in walk order [ci-fix-20261226T2204.1]', () => {
    const steps = [ms(3, 200), ms(4, 100), ms(5, 100), ms(6, 100), ms(7, 250)];
    expect(explain([gap(3, 4), gap(6, 7)], steps)).toBe(steps[0]);
  });

  it('one gap explained by its ending tile and the next by its starting tile are both explained [ci-fix-20261226T2204.1]', () => {
    const steps = [ms(3, 100), ms(4, 250), ms(5, 250), ms(6, 100)];
    expect(explain([gap(3, 4), gap(5, 6)], steps)).toBe(steps[1]);
  });

  it('one late step that ends a gap and starts the next explains both [ci-fix-20261226T2204.1]', () => {
    const steps = [ms(3, 100), ms(4, 250), ms(5, 100)];
    expect(explain([gap(3, 4), gap(4, 5)], steps)).toBe(steps[1]);
  });

  it('steps 199 ms after their ticks on both tiles explain nothing [ci-fix-20261226T2204.3]', () => {
    expect(explain([gap(3, 4)], [ms(3, 199), ms(4, 199)])).toBeUndefined();
  });

  it('a late step only after the gap explains nothing [ci-fix-20261226T2204.3]', () => {
    expect(explain([gap(3, 4)], [ms(3, 150), ms(4, 150), ms(5, 300)])).toBeUndefined();
  });

  it('a late step on a tile the gap skips explains nothing [ci-fix-20261226T2204.3]', () => {
    expect(explain([gap(3, 5)], [ms(3, 150), ms(4, 300), ms(5, 150)])).toBeUndefined();
  });

  it('a late step only between two gaps explains nothing [ci-fix-20261226T2204.3]', () => {
    const steps = [ms(3, 100), ms(4, 100), ms(5, 300), ms(6, 100), ms(7, 100)];
    expect(explain([gap(3, 4), gap(6, 7)], steps)).toBeUndefined();
  });

  it('two gaps of which only the first has a late step are not explained [ci-fix-20261226T2204.3]', () => {
    const steps = [ms(3, 200), ms(4, 98), ms(5, 100), ms(6, 101)];
    expect(explain([gap(3, 4), gap(5, 6)], steps)).toBeUndefined();
  });

  it('two gaps of which only the second has a late step are not explained [ci-fix-20261226T2204.3]', () => {
    const steps = [ms(3, 100), ms(4, 100), ms(5, 250), ms(6, 100)];
    expect(explain([gap(3, 4), gap(5, 6)], steps)).toBeUndefined();
  });

  it('three gaps of which only the first two have a late step are not explained [ci-fix-20261226T2204.3]', () => {
    const steps = [ms(3, 250), ms(4, 100), ms(5, 250), ms(6, 100), ms(7, 100), ms(8, 100)];
    expect(explain([gap(3, 4), gap(5, 6), gap(7, 8)], steps)).toBeUndefined();
  });

  it('a late step on the start of the first of two adjoining gaps does not explain the second [ci-fix-20261226T2204.3]', () => {
    const steps = [ms(3, 250), ms(4, 100), ms(5, 100)];
    expect(explain([gap(3, 4), gap(4, 5)], steps)).toBeUndefined();
  });
});

describe('explainingStep: a long gap (missed-two-ticks)', () => {
  const explain = (gaps: StreamGap[], steps: HeldStep[]): HeldStep | undefined =>
    explainingStep(fault('missed-two-ticks', gaps), steps);

  it('a step SERVER_STEP_MS after its tick on the starting tile only explains nothing [ci-fix-20261226T2204.2]', () => {
    expect(explain([gap(3, 4, 600)], [ms(3, 200), ms(4, 142)])).toBeUndefined();
  });

  it('a late step on the ending tile explains it [ci-fix-20261226T2204.2]', () => {
    const steps = [ms(3, 150), ms(4, 247)];
    expect(explain([gap(3, 4, 600)], steps)).toBe(steps[1]);
  });

  it('an on-end step on the starting tile only explains nothing [ci-fix-20261226T2204.2]', () => {
    expect(explain([gap(3, 4, 600)], [onEnd(3), ms(4, 150)])).toBeUndefined();
  });

  it('an unknown step on the starting tile only explains nothing [ci-fix-20261226T2204.2]', () => {
    expect(explain([gap(3, 4, 600)], [unknown(3), ms(4, 150)])).toBeUndefined();
  });

  it('with late steps on both tiles, the one on the ending tile explains it [ci-fix-20261226T2204.2]', () => {
    const steps = [ms(3, 200), ms(4, 247)];
    expect(explain([gap(3, 4, 600)], steps)).toBe(steps[1]);
  });

  it('a late step on the ending tile of one of two gaps explains the fault [ci-fix-20261226T2204.2]', () => {
    const steps = [ms(3, 100), ms(4, 100), ms(5, 100), ms(6, 250)];
    expect(explain([gap(3, 4, 600), gap(5, 6, 600)], steps)).toBe(steps[3]);
  });

  it('a late step on the ending tile of the first of two gaps only explains the fault [ci-fix-20261226T2204.2]', () => {
    const steps = [ms(3, 100), ms(4, 250), ms(5, 100), ms(6, 100)];
    expect(explain([gap(3, 4, 600), gap(5, 6, 600)], steps)).toBe(steps[1]);
  });

  it('a late step on a tile the gap skips explains nothing [ci-fix-20261226T2204.2]', () => {
    expect(explain([gap(3, 5, 600)], [ms(4, 300), ms(5, 150)])).toBeUndefined();
  });

  it('a late step only after the gap explains nothing [ci-fix-20261226T2204.2]', () => {
    expect(explain([gap(3, 4, 600)], [ms(4, 150), ms(5, 300)])).toBeUndefined();
  });
});

describe('gapEndingAt', () => {
  it('reads the tiles, length and end of the gap that ends at a change [ci-fix-20261226T2204.4]', () => {
    expect(gapEndingAt(CI_TILES, CI_ARRIVALS, 3)).toEqual({
      startTile: 3,
      endTile: 4,
      ms: 200,
      endAtMs: 11138,
    });
    expect(gapEndingAt(CI_TILES, CI_ARRIVALS, 2)).toEqual({
      startTile: 2,
      endTile: 3,
      ms: 633,
      endAtMs: 10938,
    });
  });

  it('starts a gap that skips a tile on the tile the watcher held before it [ci-fix-20261226T2204.4]', () => {
    expect(gapEndingAt([1, 2, 3, 5], [0, 400, 800, 1000], 3)).toEqual({
      startTile: 3,
      endTile: 5,
      ms: 200,
      endAtMs: 1000,
    });
  });

  it('does not round its times [ci-fix-20261226T2204.4]', () => {
    expect(gapEndingAt([1, 2, 3], [0, 100.25, 300.75], 2)).toEqual({
      startTile: 2,
      endTile: 3,
      ms: 200.5,
      endAtMs: 300.75,
    });
  });
});

describe('formatGap', () => {
  it('names the gap`s length, ending tile and end [ci-fix-20261226T2204.4]', () => {
    expect(formatGap(gap(3, 4, 200, 11138))).toBe('200 ms ending at 4@11138');
  });

  it('rounds the length and the end to whole ms [ci-fix-20261226T2204.4]', () => {
    expect(formatGap(gap(3, 4, 200.4, 11137.6))).toBe('200 ms ending at 4@11138');
  });

  it('rounds a length just above the half up [ci-fix-20261226T2204.4]', () => {
    expect(formatGap(gap(3, 4, 200.6, 11138))).toBe('201 ms ending at 4@11138');
  });

  it('rounds an end just below the half down [ci-fix-20261226T2204.4]', () => {
    expect(formatGap(gap(3, 4, 200, 11137.4))).toBe('200 ms ending at 4@11137');
  });

  it('names the ending tile of a gap that skips a tile [ci-fix-20261226T2204.4]', () => {
    expect(formatGap(gap(3, 5, 200, 11138))).toBe('200 ms ending at 5@11138');
  });
});

describe('repeatRecord', () => {
  it('records the setup, the check`s message and the held-step log [wr261204-np1.2]', () => {
    const f = fault(
      'missed-two-ticks',
      [gap(4, 5, 600)],
      'PRECONDITION: a step missed two ticks (gaps 600 ms)',
    );
    expect(repeatRecord(2, f, [ms(3, 150), ms(5, 300)])).toBe(
      'setup 2: PRECONDITION: a step missed two ticks (gaps 600 ms); held steps 3@150 5@300',
    );
  });

  it('records (none) for a walk with no held steps [wr261204-np1.2]', () => {
    const f = fault('inconclusive', [], 'INCONCLUSIVE: released early');
    expect(repeatRecord(1, f, [])).toBe('setup 1: INCONCLUSIVE: released early; held steps (none)');
  });

  it('names the first tile drawn Idle when a short gap starts on it [rb-187 C2.2]', () => {
    const f = fault('consecutive-ticks', [gap(4, 5), gap(2, 3)], 'PRECONDITION: x');
    expect(repeatRecord(1, f, [ms(3, 150), ms(5, 250)], 2)).toBe(
      'setup 1: PRECONDITION: x; held steps 3@150 5@250; tile 2 first drawn Idle',
    );
  });

  it('leaves the first tile out when no short gap starts on it [rb-187 C2.2]', () => {
    const f = fault('consecutive-ticks', [gap(1, 2), gap(4, 5)], 'PRECONDITION: x');
    expect(repeatRecord(1, f, [ms(5, 250)], 2)).toBe('setup 1: PRECONDITION: x; held steps 5@250');
  });

  it('leaves the first tile out when it was not first drawn Idle [rb-187 C2.2]', () => {
    const f = fault('consecutive-ticks', [gap(2, 3)], 'PRECONDITION: x');
    expect(repeatRecord(1, f, [ms(3, 250)], undefined)).toBe(
      'setup 1: PRECONDITION: x; held steps 3@250',
    );
  });

  it('leaves the first tile out of a missed-two-ticks record [rb-187 C2.2]', () => {
    const f = fault('missed-two-ticks', [gap(2, 3, 600)], 'PRECONDITION: x');
    expect(repeatRecord(1, f, [ms(3, 250)], 2)).toBe('setup 1: PRECONDITION: x; held steps 3@250');
  });
});

describe('firstTileDrawnIdle', () => {
  const frame = (tileX: number, action: string) => ({ tileX, action });

  it('names the tile next to the start tile when its first frame is Idle [rb-187 C2.2]', () => {
    const frames = [frame(1, 'Idle'), frame(2, 'Idle'), frame(3, 'Walking')];
    expect(firstTileDrawnIdle(frames, 1)).toBe(2);
  });

  it('names no tile when the first frame off the start tile is Walking, Idle after it [rb-187 C2.2]', () => {
    const frames = [frame(1, 'Idle'), frame(2, 'Walking'), frame(2, 'Idle'), frame(3, 'Idle')];
    expect(firstTileDrawnIdle(frames, 1)).toBeUndefined();
  });

  it('names no tile when the first frame off the start tile is neither Idle nor Walking [rb-187 C2.2]', () => {
    expect(firstTileDrawnIdle([frame(1, 'Idle'), frame(2, 'Jumping')], 1)).toBeUndefined();
  });

  it('names no tile when the first frame off the start tile skips a tile [rb-187 C2.2]', () => {
    expect(firstTileDrawnIdle([frame(1, 'Idle'), frame(3, 'Idle')], 1)).toBeUndefined();
  });

  it('names the tile west of the start tile on a walk west [rb-187 C2.2]', () => {
    expect(firstTileDrawnIdle([frame(7, 'Idle'), frame(6, 'Idle')], 7)).toBe(6);
  });

  it('names no tile when a walk west skips a tile [rb-187 C2.2]', () => {
    expect(firstTileDrawnIdle([frame(7, 'Idle'), frame(5, 'Idle')], 7)).toBeUndefined();
  });

  it('reads past start-tile frames of either action [rb-187 C2.2]', () => {
    const start = [frame(1, 'Idle'), frame(1, 'Walking'), frame(1, 'Idle'), frame(1, 'Walking')];
    expect(firstTileDrawnIdle([...start, frame(2, 'Idle')], 1)).toBe(2);
    expect(firstTileDrawnIdle([...start, frame(2, 'Walking')], 1)).toBeUndefined();
  });

  it('names no tile when no frame leaves the start tile [rb-187 C2.2]', () => {
    expect(firstTileDrawnIdle([frame(1, 'Idle'), frame(1, 'Walking')], 1)).toBeUndefined();
    expect(firstTileDrawnIdle([], 1)).toBeUndefined();
  });
});

describe('isExplained', () => {
  const ON_TIME = [ms(3, 150), ms(4, 150), ms(5, 150)];
  const short = (...gaps: StreamGap[]): StreamFault => fault('consecutive-ticks', gaps);

  it('counts a short gap starting on the first tile drawn Idle as explained with no late step [rb-187 C2.2]', () => {
    expect(isExplained(short(gap(2, 3)), ON_TIME, 2)).toBe(true);
  });

  it('does not count the same gap as explained when the tile was not first drawn Idle [rb-187 C2.2]', () => {
    expect(isExplained(short(gap(2, 3)), ON_TIME, undefined)).toBe(false);
  });

  it('a late step explains the same gap when the tile was not first drawn Idle [rb-187 C2.2]', () => {
    expect(isExplained(short(gap(2, 3)), [ms(3, 250), ms(4, 150)], undefined)).toBe(true);
  });

  it('a second short gap with no late step leaves the fault unexplained, in either order [rb-187 C2.2]', () => {
    expect(isExplained(short(gap(2, 3), gap(4, 5)), ON_TIME, 2)).toBe(false);
    expect(isExplained(short(gap(4, 5), gap(2, 3)), ON_TIME, 2)).toBe(false);
  });

  it('a second short gap adjoining the first still needs its own late step [rb-187 C2.2]', () => {
    expect(isExplained(short(gap(2, 3), gap(3, 4)), ON_TIME, 2)).toBe(false);
  });

  it('a second short gap with a late step on its starting tile is explained [rb-187 C2.2]', () => {
    const steps = [ms(3, 150), ms(4, 200), ms(5, 150)];
    expect(isExplained(short(gap(2, 3), gap(4, 5)), steps, 2)).toBe(true);
  });

  it('a second short gap with a late step on its ending tile is explained [rb-187 C2.2]', () => {
    const steps = [ms(3, 150), ms(4, 150), ms(5, 200)];
    expect(isExplained(short(gap(2, 3), gap(4, 5)), steps, 2)).toBe(true);
  });

  it('a late step on neither tile of the second short gap does not explain it [rb-187 C2.2]', () => {
    const steps = [ms(3, 250), ms(4, 150), ms(5, 150)];
    expect(isExplained(short(gap(2, 3), gap(4, 5)), steps, 2)).toBe(false);
  });

  it('a late step for one of two remaining short gaps leaves the fault unexplained [rb-187 C2.2]', () => {
    const steps = [ms(3, 150), ms(4, 250), ms(5, 150), ms(6, 150), ms(7, 150)];
    expect(isExplained(short(gap(2, 3), gap(4, 5), gap(6, 7)), steps, 2)).toBe(false);
  });

  it('does not count a short gap ending on the first tile drawn Idle as explained [rb-187 C2.2]', () => {
    expect(isExplained(short(gap(1, 2)), ON_TIME, 2)).toBe(false);
  });

  it('a short gap elsewhere is explained by its own late step only [rb-187 C2.2]', () => {
    expect(isExplained(short(gap(3, 4)), ON_TIME, 2)).toBe(false);
    expect(isExplained(short(gap(3, 4)), [ms(3, 200), ms(4, 150)], 2)).toBe(true);
  });

  it('a consecutive-ticks fault with no named gaps is not explained [rb-187 C2.2]', () => {
    expect(isExplained(short(), [ms(3, 300)], 2)).toBe(false);
  });

  it('missed-two-ticks: a gap starting on the first tile drawn Idle needs a late step on its ending tile [rb-187 C2.2]', () => {
    const f = fault('missed-two-ticks', [gap(2, 3, 600)]);
    expect(isExplained(f, ON_TIME, 2)).toBe(false);
    expect(isExplained(f, [ms(3, 250)], 2)).toBe(true);
  });

  it('missed-two-ticks: a late step on the ending tile of one of two gaps explains the fault [rb-187 C2.2]', () => {
    const f = fault('missed-two-ticks', [gap(3, 4, 600), gap(5, 6, 600)]);
    expect(isExplained(f, [ms(4, 150), ms(6, 250)], 2)).toBe(true);
  });

  for (const check of NO_TILE_CHECKS) {
    it(`${check}: needs a late step anywhere, whatever the first tile drawn Idle [rb-187 C2.2]`, () => {
      expect(isExplained(fault(check, []), ON_TIME, 2)).toBe(false);
      expect(isExplained(fault(check, []), [ms(3, 150), ms(4, 250)], 2)).toBe(true);
    });
  }

  // Slot 1000..1200 on 2, step onto 3 at d = 100: 150 ms after the Idle row, on time. The gap is
  // 200 ms, one tick.
  it('explains the short gap of a walk from its frames only when tile 2 is first drawn Idle [rb-187 C2.2]', () => {
    const start = row(1, 'Idle', 0, 500);
    const [walking, idle, next] = twoSteps(100) as [StampedRow, StampedRow, StampedRow];
    const f = short(gapEndingAt([1, 2, 3], [800, 1210, 1410], 2));
    const judge = (rows: StampedRow[]): boolean =>
      isExplained(f, heldSteps(rows, 1), firstTileDrawnIdle(rows, 1));
    expect(judge([start, idle, next])).toBe(true);
    expect(judge([start, walking, idle, next])).toBe(false);
  });
});

describe('streamFailure', () => {
  const f = fault(
    'consecutive-ticks',
    [gap(3, 4)],
    'PRECONDITION: two changes on consecutive ticks',
  );

  it('fails the red CI run`s fault with every step on time, with its log and the earlier setup [ci-fix-20261226T2204.3]', () => {
    const steps = [ms(3, 150), ms(4, 142), ms(5, 167), ms(6, 178), ms(7, 160)];
    const ciFault = fault('consecutive-ticks', [gap(3, 4)], CI_MESSAGE);
    expect(explainingStep(ciFault, steps)).toBeUndefined();
    expect(streamFailure(2, ciFault, steps, ['setup 1: PRECONDITION: x; held steps 3@250'])).toBe(
      `STREAM: setup 2 failed a stream check that no late step explains: ${CI_MESSAGE}` +
        '; held steps 3@150 4@142 5@167 6@178 7@160' +
        '; earlier setups repeated: setup 1: PRECONDITION: x; held steps 3@250',
    );
  });

  it('fails with the setup, the check`s message and the held-step log [wr261204-np1.1]', () => {
    expect(streamFailure(1, f, [ms(3, 150), ms(4, 199)], [])).toBe(
      'STREAM: setup 1 failed a stream check that no late step explains: ' +
        'PRECONDITION: two changes on consecutive ticks; held steps 3@150 4@199',
    );
  });

  it('writes (none) for a walk with no held steps [wr261204-np1.1]', () => {
    expect(streamFailure(2, f, [], [])).toBe(
      'STREAM: setup 2 failed a stream check that no late step explains: ' +
        'PRECONDITION: two changes on consecutive ticks; held steps (none)',
    );
  });

  it('appends the records of earlier repeated setups [wr261204-np1.1]', () => {
    const earlier = [
      `setup 1: PRECONDITION: x; held steps 3@250 4@${LE}50`,
      'setup 2: INCONCLUSIVE: y; held steps (none)',
    ];
    expect(streamFailure(3, f, [ms(3, 150)], earlier)).toBe(
      'STREAM: setup 3 failed a stream check that no late step explains: ' +
        'PRECONDITION: two changes on consecutive ticks; held steps 3@150' +
        `; earlier setups repeated: setup 1: PRECONDITION: x; held steps 3@250 4@${LE}50` +
        '; setup 2: INCONCLUSIVE: y; held steps (none)',
    );
  });
});
