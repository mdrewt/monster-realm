// np-a.9's held-walk rule: the server-dated held-step log, which steps are late, which late step
// explains a failed stream check, and the text of a repeated setup and of an immediate failure.
import { describe, expect, it } from 'vitest';
import {
  explainingStep,
  formatHeldSteps,
  type HeldStep,
  heldSteps,
  isLateStep,
  repeatRecord,
  type StampedRow,
  type StreamCheck,
  type StreamFault,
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

function fault(
  check: StreamCheck,
  tiles: number[],
  message = `PRECONDITION: ${check}`,
): StreamFault {
  return { check, tiles, message };
}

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
    it(`${check}: a late step on a named tile explains it, not a late step on another tile [wr261204-np1.1]`, () => {
      const steps = [ms(3, 150), ms(4, 300), ms(5, 250)];
      expect(explainingStep(fault(check, [5]), steps)).toBe(steps[2]);
    });

    it(`${check}: a late step only on another tile explains nothing [wr261204-np1.1]`, () => {
      expect(explainingStep(fault(check, [4]), [ms(3, 300), ms(4, 150)])).toBeUndefined();
    });

    it(`${check}: an on-time step on a named tile explains nothing [wr261204-np1.1]`, () => {
      expect(explainingStep(fault(check, [4]), [ms(3, 150), ms(4, 199)])).toBeUndefined();
    });

    it(`${check}: an on-end step on a named tile explains it [wr261204-np1.1]`, () => {
      const steps = [ms(3, 150), onEnd(4)];
      expect(explainingStep(fault(check, [4]), steps)).toBe(steps[1]);
    });

    it(`${check}: an unknown step on a named tile explains it [wr261204-np1.1]`, () => {
      const steps = [ms(3, 150), unknown(4)];
      expect(explainingStep(fault(check, [4]), steps)).toBe(steps[1]);
    });

    it(`${check}: no named tiles explains nothing [wr261204-np1.1]`, () => {
      expect(explainingStep(fault(check, []), [ms(3, 300), onEnd(4), unknown(5)])).toBeUndefined();
    });

    it(`${check}: returns the first explaining step in walk order [wr261204-np1.1]`, () => {
      const steps = [ms(3, 250), ms(4, 150), ms(5, 300)];
      expect(explainingStep(fault(check, [5, 3]), steps)).toBe(steps[0]);
    });
  }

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

describe('repeatRecord', () => {
  it('records the setup, the check`s message and the held-step log [wr261204-np1.2]', () => {
    const f = fault('missed-two-ticks', [5], 'PRECONDITION: a step missed two ticks (gaps 600 ms)');
    expect(repeatRecord(2, f, [ms(3, 150), ms(5, 300)])).toBe(
      'setup 2: PRECONDITION: a step missed two ticks (gaps 600 ms); held steps 3@150 5@300',
    );
  });

  it('records (none) for a walk with no held steps [wr261204-np1.2]', () => {
    const f = fault('inconclusive', [], 'INCONCLUSIVE: released early');
    expect(repeatRecord(1, f, [])).toBe('setup 1: INCONCLUSIVE: released early; held steps (none)');
  });
});

describe('streamFailure', () => {
  const f = fault('consecutive-ticks', [4], 'PRECONDITION: two changes on consecutive ticks');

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
