// model.mjs: the movement design's model figure for a row, link, frame rate and measure, and the
// rig-to-model comparison (ratio or difference, against both ends of a range).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compareToModel, modelFigure } from './model.mjs';

const near = (got, want, tol, msg) =>
  assert.ok(Math.abs(got - want) <= tol, `${msg ?? ''} got ${got}, want ${want} (± ${tol})`);

const SEC9 = 'movement-design.md §9';
const SEC10 = 'movement-design.md §10';

const ROW_KEYS = [
  'press',
  'turn',
  'switch',
  'tap',
  'door-walk',
  'x2.3',
  'stall:held1',
  'stall:rel1',
  'stall:turn1',
  'stall:held25',
  'stall:lostrel',
  'door:warp',
  'door:house',
  'encounter:wild',
  'encounter:none',
  'crowd:1',
  'crowd:3',
];
const LINKS = ['local', 'c100', 'c150', 'c250', 'u40-120', 'u20-140'];
const RATES = [60, 30];
const MEASURE_NAMES = [
  'excess_stand',
  'first_px_ms',
  'recoils_3px',
  'compressed_share',
  'off_tile',
  'lead_outside',
  'withdraw_px',
  'withdraw_start_ms',
];

const fig = (row_key, link, rate_hz, measure) => modelFigure({ row_key, link, rate_hz, measure });

/** Checks a scalar model figure: kind, value, no range, and the section its source names. */
function assertScalar(got, kind, figure, section, label) {
  assert.equal(got.kind, kind, `${label} kind`);
  assert.equal(got.figure, figure, `${label} figure`);
  assert.equal(got.range, undefined, `${label} has no range`);
  assert.equal(typeof got.source, 'string', `${label} source is a string`);
  assert.ok(got.source.startsWith(section), `${label} source ${got.source} starts with ${section}`);
}

/** Checks a range model figure: kind, both ends, no scalar, and the section its source names. */
function assertRange(got, kind, range, section, label) {
  assert.equal(got.kind, kind, `${label} kind`);
  assert.deepEqual(got.range, range, `${label} range`);
  assert.equal(got.figure, undefined, `${label} has no scalar figure`);
  assert.equal(typeof got.source, 'string', `${label} source is a string`);
  assert.ok(got.source.startsWith(section), `${label} source ${got.source} starts with ${section}`);
}

function assertNotModelled(got, label) {
  assert.deepEqual(got, { kind: 'not_modelled', source: null }, label);
}

/**
 * The model table written as literals: the expected answer for one combination, or null when the
 * combination is not modelled.
 */
function expectedFigure(row_key, link, rate_hz, measure) {
  const even = ['local', 'c100', 'c150'];
  const uneven = ['u40-120', 'u20-140'];
  const straight = ['press', 'turn', 'switch'];
  if (measure === 'first_px_ms' && row_key === 'press') {
    const at60 = { local: 41, c100: 239, c150: 338, 'u40-120': 188, 'u20-140': 181, c250: 539 };
    const at30 = {
      local: [57, 59],
      c100: [255, 257],
      c150: [354, 356],
      'u40-120': [204, 206],
      'u20-140': [197, 199],
      c250: [555, 557],
    };
    const section = link === 'c250' ? SEC10 : SEC9;
    return rate_hz === 60
      ? { kind: 'difference', figure: at60[link], section }
      : { kind: 'difference', range: at30[link], section };
  }
  if (measure === 'excess_stand' && (row_key === 'turn' || row_key === 'switch')) {
    if (even.includes(link)) return { kind: 'difference', figure: 0, section: SEC9 };
    if (link === 'u40-120') return { kind: 'ratio', figure: 0.12, section: SEC9 };
    if (link === 'u20-140') return { kind: 'ratio', figure: 0.27, section: SEC9 };
    return null;
  }
  if (measure === 'recoils_3px' && row_key === 'press') {
    if (even.includes(link)) return { kind: 'difference', figure: 0, section: SEC9 };
    if (link === 'u40-120') return { kind: 'ratio', figure: 2.0, section: SEC9 };
    if (link === 'c250') return { kind: 'ratio', figure: 38, section: SEC10 };
    return null;
  }
  if (measure === 'compressed_share' && straight.includes(row_key)) {
    if (even.includes(link)) return { kind: 'difference', figure: 0, section: SEC9 };
    if (uneven.includes(link)) return { kind: 'difference', range: [0.2, 0.34], section: SEC9 };
    return null;
  }
  if (measure === 'off_tile' && straight.includes(row_key)) {
    if (even.includes(link) || uneven.includes(link)) {
      return { kind: 'difference', figure: 0, section: SEC9 };
    }
    return null;
  }
  if (measure === 'withdraw_px' && link === 'local') {
    const px = { 'stall:held1': 0, 'stall:rel1': 0, 'stall:held25': 32, 'stall:lostrel': 32 };
    if (row_key in px) return { kind: 'difference', figure: px[row_key], section: SEC9 };
    return null;
  }
  return null;
}

test('first pixel on the press row at 60 Hz is the section 9 figure plus the 20 ms buffer [wr261204-z1a.2]', () => {
  const want = { local: 41, c100: 239, c150: 338, 'u40-120': 188, 'u20-140': 181 };
  for (const [link, figure] of Object.entries(want)) {
    assertScalar(fig('press', link, 60, 'first_px_ms'), 'difference', figure, SEC9, link);
  }
});

test('first pixel on the press row at 60 Hz on c250 is 539 ms from section 10 [wr261204-z1a.2]', () => {
  assertScalar(fig('press', 'c250', 60, 'first_px_ms'), 'difference', 539, SEC10, 'c250');
});

test('first pixel on the press row at 30 Hz is the range 16 to 18 ms after the 60 Hz figure [wr261204-z1a.2]', () => {
  const want = {
    local: [57, 59],
    c100: [255, 257],
    c150: [354, 356],
    'u40-120': [204, 206],
    'u20-140': [197, 199],
  };
  for (const [link, range] of Object.entries(want)) {
    assertRange(fig('press', link, 30, 'first_px_ms'), 'difference', range, SEC9, link);
  }
  assertRange(fig('press', 'c250', 30, 'first_px_ms'), 'difference', [555, 557], SEC10, 'c250');
});

test('excess stand-stills on turn and switch are 0 as a difference on even links at both rates [wr261204-z1a.2]', () => {
  for (const row of ['turn', 'switch']) {
    for (const link of ['local', 'c100', 'c150']) {
      for (const rate of RATES) {
        assertScalar(
          fig(row, link, rate, 'excess_stand'),
          'difference',
          0,
          SEC9,
          `${row} ${link} ${rate}`,
        );
      }
    }
  }
});

test('excess stand-stills on turn and switch are ratios 0.12 and 0.27 on uneven links at both rates [wr261204-z1a.2]', () => {
  for (const row of ['turn', 'switch']) {
    for (const rate of RATES) {
      assertScalar(
        fig(row, 'u40-120', rate, 'excess_stand'),
        'ratio',
        0.12,
        SEC9,
        `${row} u40-120 ${rate}`,
      );
      assertScalar(
        fig(row, 'u20-140', rate, 'excess_stand'),
        'ratio',
        0.27,
        SEC9,
        `${row} u20-140 ${rate}`,
      );
    }
  }
});

test('recoils on the press row are 0 as a difference on even links at both rates [wr261204-z1a.2]', () => {
  for (const link of ['local', 'c100', 'c150']) {
    for (const rate of RATES) {
      assertScalar(
        fig('press', link, rate, 'recoils_3px'),
        'difference',
        0,
        SEC9,
        `${link} ${rate}`,
      );
    }
  }
});

test('recoils on the press row are ratio 2.0 on u40-120 from section 9 at both rates [wr261204-z1a.2]', () => {
  for (const rate of RATES) {
    assertScalar(fig('press', 'u40-120', rate, 'recoils_3px'), 'ratio', 2.0, SEC9, `${rate}`);
  }
});

test('recoils on the press row are ratio 38 on c250 from section 10 at both rates [wr261204-z1a.2]', () => {
  for (const rate of RATES) {
    assertScalar(fig('press', 'c250', rate, 'recoils_3px'), 'ratio', 38, SEC10, `${rate}`);
  }
});

test('compressed share on press, turn and switch is 0 on even links at both rates [wr261204-z1a.2]', () => {
  for (const row of ['press', 'turn', 'switch']) {
    for (const link of ['local', 'c100', 'c150']) {
      for (const rate of RATES) {
        assertScalar(
          fig(row, link, rate, 'compressed_share'),
          'difference',
          0,
          SEC9,
          `${row} ${link} ${rate}`,
        );
      }
    }
  }
});

test('compressed share on press, turn and switch is the range 0.20 to 0.34 on uneven links at both rates [wr261204-z1a.2]', () => {
  for (const row of ['press', 'turn', 'switch']) {
    for (const link of ['u40-120', 'u20-140']) {
      for (const rate of RATES) {
        assertRange(
          fig(row, link, rate, 'compressed_share'),
          'difference',
          [0.2, 0.34],
          SEC9,
          `${row} ${link} ${rate}`,
        );
      }
    }
  }
});

test('off tile on press, turn and switch is 0 on every link but c250 at both rates [wr261204-z1a.2]', () => {
  for (const row of ['press', 'turn', 'switch']) {
    for (const link of ['local', 'c100', 'c150', 'u40-120', 'u20-140']) {
      for (const rate of RATES) {
        assertScalar(
          fig(row, link, rate, 'off_tile'),
          'difference',
          0,
          SEC9,
          `${row} ${link} ${rate}`,
        );
      }
    }
    for (const rate of RATES) {
      assertNotModelled(fig(row, 'c250', rate, 'off_tile'), `${row} c250 ${rate}`);
    }
  }
});

test('withdrawal on the local stall rows is 0, 0, 32 and 32 px at both rates [wr261204-z1a.2]', () => {
  const want = { 'stall:held1': 0, 'stall:rel1': 0, 'stall:held25': 32, 'stall:lostrel': 32 };
  for (const [row, px] of Object.entries(want)) {
    for (const rate of RATES) {
      assertScalar(
        fig(row, 'local', rate, 'withdraw_px'),
        'difference',
        px,
        SEC9,
        `${row} ${rate}`,
      );
    }
  }
});

test('withdrawal on a stall row off the local link is not modelled [wr261204-z1a.2]', () => {
  assertScalar(
    fig('stall:held25', 'local', 60, 'withdraw_px'),
    'difference',
    32,
    SEC9,
    'local control',
  );
  for (const link of ['c100', 'c150', 'c250', 'u40-120', 'u20-140']) {
    assertNotModelled(fig('stall:held25', link, 60, 'withdraw_px'), link);
  }
});

test('recoils on turn and switch and on press at u20-140 are not modelled [wr261204-z1a.2]', () => {
  for (const row of ['turn', 'switch']) {
    for (const link of LINKS) {
      assertNotModelled(fig(row, link, 60, 'recoils_3px'), `${row} ${link}`);
    }
  }
  for (const rate of RATES) {
    assertNotModelled(fig('press', 'u20-140', rate, 'recoils_3px'), `press u20-140 ${rate}`);
  }
});

test('excess stand-stills on c250 and on the tap, door-walk and stall rows are not modelled [wr261204-z1a.2]', () => {
  assertNotModelled(fig('turn', 'c250', 60, 'excess_stand'), 'turn c250');
  assertNotModelled(fig('switch', 'c250', 30, 'excess_stand'), 'switch c250');
  for (const row of ['tap', 'door-walk', 'stall:held1', 'stall:held25', 'stall:lostrel']) {
    assertNotModelled(fig(row, 'local', 60, 'excess_stand'), row);
  }
});

test('lead outside and withdrawal start are not modelled on any row or link [wr261204-z1a.2]', () => {
  for (const row of ROW_KEYS) {
    for (const link of LINKS) {
      assertNotModelled(fig(row, link, 60, 'lead_outside'), `lead_outside ${row} ${link}`);
      assertNotModelled(
        fig(row, link, 30, 'withdraw_start_ms'),
        `withdraw_start_ms ${row} ${link}`,
      );
    }
  }
});

test('every measure on the tap, door-walk, x2.3, door, encounter, crowd and turn1 rows is not modelled [wr261204-z1a.2]', () => {
  const rows = [
    'tap',
    'door-walk',
    'x2.3',
    'door:warp',
    'encounter:wild',
    'crowd:1',
    'crowd:3',
    'stall:turn1',
  ];
  for (const row of rows) {
    for (const measure of MEASURE_NAMES) {
      assertNotModelled(fig(row, 'local', 60, measure), `${row} ${measure} local`);
      assertNotModelled(fig(row, 'u40-120', 30, measure), `${row} ${measure} u40-120`);
    }
  }
});

test('first pixel on any row but press is not modelled [wr261204-z1a.2]', () => {
  assertScalar(fig('press', 'local', 60, 'first_px_ms'), 'difference', 41, SEC9, 'press control');
  for (const row of ROW_KEYS.filter((r) => r !== 'press')) {
    assertNotModelled(fig(row, 'local', 60, 'first_px_ms'), row);
  }
});

test('every combination of row, link, rate and measure answers as the model table gives it [wr261204-z1a.2]', () => {
  let modelled = 0;
  for (const row of ROW_KEYS) {
    for (const link of LINKS) {
      for (const rate of RATES) {
        for (const measure of MEASURE_NAMES) {
          const label = `${row} ${link} ${rate} ${measure}`;
          let got;
          assert.doesNotThrow(() => {
            got = fig(row, link, rate, measure);
          }, label);
          const want = expectedFigure(row, link, rate, measure);
          if (want === null) {
            assertNotModelled(got, label);
          } else if ('range' in want) {
            modelled += 1;
            assertRange(got, want.kind, want.range, want.section, label);
          } else {
            modelled += 1;
            assertScalar(got, want.kind, want.figure, want.section, label);
          }
        }
      }
    }
  }
  // 6 first-pixel links, 10 excess, 5 recoil, 15 compressed, 15 off-tile, 4 withdrawal: 55 per rate.
  assert.equal(modelled, 110);
});

test('compareToModel gives value over figure for a ratio [wr261204-z1a.2]', () => {
  assert.equal(compareToModel(0.24, { kind: 'ratio', figure: 0.12, source: SEC9 }), 2);
  assert.equal(compareToModel(76, { kind: 'ratio', figure: 38, source: SEC10 }), 2);
  assert.equal(compareToModel(3, { kind: 'ratio', figure: 2.0, source: SEC9 }), 1.5);
});

test('compareToModel gives value less figure for a difference [wr261204-z1a.2]', () => {
  assert.equal(compareToModel(250, { kind: 'difference', figure: 239, source: SEC9 }), 11);
  assert.equal(compareToModel(30, { kind: 'difference', figure: 32, source: SEC9 }), -2);
  assert.equal(compareToModel(0.05, { kind: 'difference', figure: 0, source: SEC9 }), 0.05);
});

test('compareToModel compares a range against both ends, low end first [wr261204-z1a.2]', () => {
  assert.deepEqual(
    compareToModel(60, { kind: 'difference', range: [57, 59], source: SEC9 }),
    [3, 1],
  );
  const share = compareToModel(0.3, { kind: 'difference', range: [0.2, 0.34], source: SEC9 });
  assert.equal(share.length, 2);
  near(share[0], 0.1, 1e-12, 'low end');
  near(share[1], -0.04, 1e-12, 'high end');
  assert.deepEqual(compareToModel(8, { kind: 'ratio', range: [2, 4], source: SEC9 }), [4, 2]);
});

test('compareToModel gives null for a figure that is not modelled [wr261204-z1a.2]', () => {
  assert.equal(compareToModel(5, { kind: 'not_modelled', source: null }), null);
});

test('compareToModel on the figures modelFigure returns: 30 Hz first pixel and an uneven stand-still [wr261204-z1a.2]', () => {
  assert.deepEqual(compareToModel(260, fig('press', 'c100', 30, 'first_px_ms')), [5, 3]);
  assert.equal(compareToModel(0.24, fig('turn', 'u40-120', 60, 'excess_stand')), 2);
  assert.equal(compareToModel(1, fig('press', 'local', 60, 'recoils_3px')), 1);
  assert.equal(compareToModel(1, fig('tap', 'local', 60, 'recoils_3px')), null);
});
