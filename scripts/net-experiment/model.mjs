// The movement design's model figure beside each of a night's figures (docs/net-experiment.md,
// "The model figures"; harness specs/monster-realm-v2/movement-design.md §9 and §10). The
// stand-stills and recoils are the design's own model, the first pixel carries the 20 ms flat
// buffer, and at 30 Hz every figure is the 60 Hz one except the first pixel, 16–18 ms later.

import { POOLS } from './verdict.mjs';

const EVEN = POOLS.even;
const NINE = '§9';
const TEN = '§10';

/** [measure, row_keys, link, 60 Hz figure, section]; a figure is a number or [lo, hi]. */
const TABLE = [
  ['first_px_ms', ['press'], 'local', 41, NINE],
  ['first_px_ms', ['press'], 'c100', 239, NINE],
  ['first_px_ms', ['press'], 'c150', 338, NINE],
  ['first_px_ms', ['press'], 'u40-120', 188, NINE],
  ['first_px_ms', ['press'], 'u20-140', 181, NINE],
  ['first_px_ms', ['press'], 'c250', 539, TEN],
  ...EVEN.map((link) => ['excess_stand', ['turn', 'switch'], link, 0, NINE]),
  ['excess_stand', ['turn', 'switch'], 'u40-120', 0.12, NINE],
  ['excess_stand', ['turn', 'switch'], 'u20-140', 0.27, NINE],
  ...EVEN.map((link) => ['recoils_3px', ['press'], link, 0, NINE]),
  ['recoils_3px', ['press'], 'u40-120', 2.0, NINE],
  ['recoils_3px', ['press'], 'c250', 38, TEN],
  ...EVEN.map((link) => ['compressed_share', ['press', 'turn', 'switch'], link, 0, NINE]),
  ['compressed_share', ['press', 'turn', 'switch'], 'u40-120', [0.2, 0.34], NINE],
  ['compressed_share', ['press', 'turn', 'switch'], 'u20-140', [0.2, 0.34], NINE],
  ...[...EVEN, 'u40-120', 'u20-140'].map((link) => [
    'off_tile',
    ['press', 'turn', 'switch'],
    link,
    0,
    NINE,
  ]),
  ['withdraw_px', ['stall:held1', 'stall:rel1'], 'local', 0, NINE],
  ['withdraw_px', ['stall:held25', 'stall:lostrel'], 'local', 32, NINE],
];

const RATIO_MEASURES = new Set(['excess_stand', 'recoils_3px']);
const NOT_MODELLED = Object.freeze({ kind: 'not_modelled', source: null });

/** The model's figure for one row, link, frame rate and measure, or `not_modelled`. */
export function modelFigure({ row_key, link, rate_hz, measure }) {
  const entry = TABLE.find(([m, rows, l]) => m === measure && l === link && rows.includes(row_key));
  if (!entry) return { ...NOT_MODELLED };
  const [, , , figure, section] = entry;
  const kind = RATIO_MEASURES.has(measure) && figure !== 0 ? 'ratio' : 'difference';
  const source = `movement-design.md ${section}`;
  if (measure === 'first_px_ms' && rate_hz === 30) {
    return { kind, range: [figure + 16, figure + 18], source };
  }
  if (Array.isArray(figure)) return { kind, range: [...figure], source };
  return { kind, figure, source };
}

/** Rig against model: a ratio or a difference, both ends of a range, null when not modelled. */
export function compareToModel(value, fig) {
  if (fig.kind === 'not_modelled') return null;
  const against = (f) => (fig.kind === 'ratio' ? value / f : value - f);
  if (fig.range) return fig.range.map(against);
  return against(fig.figure);
}
