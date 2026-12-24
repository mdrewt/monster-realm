import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  decisionProblems,
  decisionSentence,
  measuredScores,
  ratioScore,
  scoreTable,
  totals,
} from './score.mjs';

const MIB = 2 ** 20;

// ---------------------------------------------------------------- ratioScore

test('ratioScore scores each band with its upper bound included', () => {
  for (const [value, best, score] of [
    [10, 10, 5],
    [5, 10, 5],
    [11, 10, 5],
    [11.01, 10, 4],
    [15, 10, 4],
    [15.01, 10, 3],
    [20, 10, 3],
    [20.01, 10, 2],
    [40, 10, 2],
    [40.01, 10, 1],
    [1000, 10, 1],
  ]) {
    assert.equal(ratioScore(value, best), score, `${value} against ${best}`);
  }
});

test('ratioScore of no figure is 1', () => {
  assert.equal(ratioScore(null, 10), 1);
  assert.equal(ratioScore(undefined, 10), 1);
});

// ---------------------------------------------------------------- measuredScores

/** A counted run of `shell` under `profile` with the four figures the score reads. */
function runRow(shell, profile, { p95, cpu, memMiB, start }, patch = {}) {
  return {
    label: `${shell}-default-${profile}-1`,
    shell,
    profile,
    frames: { medianMs: 8, p95Ms: p95, maxMs: 60, over33Ms: 0, framesPerSecond: 60 },
    cpuPercentOfOneProcessor: cpu,
    memoryBytes: memMiB * MIB,
    startToFirstFrameMs: start,
    page: { visibility: 'visible' },
    playersOnline: 1,
    ...patch,
  };
}

const LOW_END_ROWS = () => [
  runRow('electron', 'low-end', { p95: 10, cpu: 50, memMiB: 100, start: 1000 }),
  runRow('electron', 'low-end', { p95: 14, cpu: 70, memMiB: 300, start: 3000 }),
  runRow('tauri', 'low-end', { p95: 20, cpu: 30, memMiB: 1000, start: 1500 }),
  runRow('tauri', 'low-end', { p95: 28, cpu: 30, memMiB: 1000, start: 1500 }),
];

const UNCAPPED_ROWS = () => [
  runRow('electron', 'unconstrained', { p95: 10, cpu: 10, memMiB: 500, start: 3000 }),
  runRow('tauri', 'unconstrained', { p95: 10, cpu: 50, memMiB: 100, start: 1000 }),
];

// a bystander row labelled like the app comes first, so a loose label match picks it
const SIZES = () => [
  { label: 'electron app unpacked', files: 9, bytes: 9 * MIB, compressedBytes: MIB },
  { label: 'electron app', files: 9, bytes: 300 * MIB, compressedBytes: 100 * MIB },
  { label: 'tauri app', files: 1, bytes: 30 * MIB, compressedBytes: 10 * MIB },
];

// low-end medians: electron p95 12, CPU 60, memory 200 MiB, start 2000; tauri 24, 30, 1000, 1500.
// download 100 MiB against 10. Uncapped scores: electron 5, 5, 1, 2 (mean 3.25 -> 3); tauri 5,
// 1, 5, 5 (mean 4).
const EXPECTED = [
  {
    id: 1,
    weight: 3,
    figures: { electron: '12.00', tauri: '24.00' },
    scores: { electron: 5, tauri: 3 },
  },
  {
    id: 2,
    weight: 3,
    figures: { electron: '60.0', tauri: '30.0' },
    scores: { electron: 3, tauri: 5 },
  },
  {
    id: 3,
    weight: 3,
    figures: { electron: '200', tauri: '1000' },
    scores: { electron: 5, tauri: 1 },
  },
  {
    id: 4,
    weight: 3,
    figures: { electron: '100.0', tauri: '10.0' },
    scores: { electron: 1, tauri: 5 },
  },
  {
    id: 5,
    weight: 2,
    figures: { electron: '2000', tauri: '1500' },
    scores: { electron: 4, tauri: 5 },
  },
  { id: 6, weight: 1, scores: { electron: 3, tauri: 4 } },
];

/** A criterion as the tests compare it: criterion 6's figures are a summary, left out. */
const shape = ({ id, weight, figures, scores }) =>
  id === 6 ? { id, weight, scores } : { id, weight, figures, scores };

test('measuredScores scores the six criteria from the medians and the download', () => {
  const measured = measuredScores([...LOW_END_ROWS(), ...UNCAPPED_ROWS()], SIZES());
  assert.deepEqual(measured.map(shape), EXPECTED);
  for (const c of measured) assert.equal(typeof c.label === 'string' && c.label.length > 0, true);
});

test('measuredScores leaves out rows of another variant, another purpose or not counted', () => {
  const huge = { p95: 1000, cpu: 900, memMiB: 9000, start: 90000 };
  const tiny = { p95: 1, cpu: 1, memMiB: 1, start: 1 };
  const rows = [
    ...LOW_END_ROWS(),
    ...UNCAPPED_ROWS(),
    runRow('electron', 'low-end', huge, { variant: 'vulkan' }),
    runRow('electron', 'low-end', huge, { purpose: 'first' }),
    runRow('electron', 'low-end', huge, { purpose: 'warmup' }),
    runRow('electron', 'low-end', huge, { disturbed: true }),
    runRow('tauri', 'low-end', tiny, { capsApplied: false }),
    runRow('tauri', 'unconstrained', huge, { variant: 'vulkan' }),
    runRow('electron', 'unconstrained', huge, { error: 'gone' }),
  ];
  assert.deepEqual(measuredScores(rows, SIZES()).map(shape), EXPECTED);
});

test('measuredScores scores 1 with no figure for a shell with no counted runs or no size', () => {
  const rows = [...LOW_END_ROWS().filter((row) => row.shell === 'electron'), ...UNCAPPED_ROWS()];
  const sizes = SIZES().filter((row) => row.label !== 'tauri app');
  const measured = measuredScores(rows, sizes);
  for (const id of [1, 2, 3, 4, 5]) {
    const c = measured.find((m) => m.id === id);
    assert.equal(c.figures.tauri, 'no figure', `criterion ${id}`);
    assert.deepEqual(c.scores, { electron: 5, tauri: 1 }, `criterion ${id}`);
  }
});

test('measuredScores carries the values behind the figures, the download in unrounded MiB', () => {
  const sizes = SIZES().map((row) =>
    row.label === 'tauri app' ? { ...row, compressedBytes: 10 * MIB + MIB / 32 } : row,
  );
  const rows = [...LOW_END_ROWS().filter((row) => row.shell === 'electron'), ...UNCAPPED_ROWS()];
  const measured = measuredScores(rows, sizes);
  const size = measured.find((m) => m.id === 4);
  assert.equal(size.figures.tauri, '10.0');
  assert.deepEqual(size.values, { electron: 100, tauri: 10.03125 });
  assert.deepEqual(measured.find((m) => m.id === 1).values, { electron: 12, tauri: null });
});

test('measuredScores scores both shells 1 under a profile neither ran', () => {
  const measured = measuredScores(UNCAPPED_ROWS(), SIZES());
  const frame = measured.find((m) => m.id === 1);
  assert.deepEqual(frame.figures, { electron: 'no figure', tauri: 'no figure' });
  assert.deepEqual(frame.scores, { electron: 1, tauri: 1 });
});

test('measuredScores rounds a half of the uncapped mean up', () => {
  // electron 5, 1, 1, 3: a mean of 2.5 -> 3; tauri the best of each, 5
  const rows = [
    runRow('electron', 'unconstrained', { p95: 10, cpu: 50, memMiB: 500, start: 2000 }),
    runRow('tauri', 'unconstrained', { p95: 10, cpu: 10, memMiB: 100, start: 1000 }),
  ];
  const sixth = measuredScores(rows, SIZES()).find((m) => m.id === 6);
  assert.deepEqual(sixth.scores, { electron: 3, tauri: 5 });
});

// ---------------------------------------------------------------- totals

/** A measured criterion with a score, a printed figure and the value behind it per shell. */
const criterion = (
  id,
  weight,
  [electron, tauri],
  figures = ['1.0', '1.0'],
  values = [null, null],
) => ({
  id,
  label: `criterion ${id}`,
  weight,
  values: { electron: values[0], tauri: values[1] },
  figures: { electron: figures[0], tauri: figures[1] },
  scores: { electron, tauri },
});

/** Criterion 4 with its download values in MiB, each printed to one decimal. */
const download = (scores, values) =>
  criterion(
    4,
    3,
    scores,
    values.map((value) => (value == null ? 'no figure' : value.toFixed(1))),
    values,
  );

const judgedCriterion = (id, weight, scores) => ({ id, label: `judged ${id}`, weight, scores });

const MEASURED = [
  criterion(1, 3, [5, 3], ['12.00', '24.00'], [12, 24]),
  download([1, 5], [100, 10]),
  criterion(6, 1, [3, 4], ['x', 'y']),
];
const JUDGED = [judgedCriterion(7, 2, { E: 2, T: 4, S: 5 })];

test('totals adds each design weighted scores, Tauri designs taking Tauri measured scores', () => {
  const { totals: designs, highest } = totals(MEASURED, JUDGED);
  assert.deepEqual(
    designs.map(({ key, shell, total, firstFive, download }) => ({
      key,
      shell,
      total,
      firstFive,
      download,
    })),
    [
      { key: 'E', shell: 'electron', total: 25, firstFive: 18, download: 100 },
      { key: 'T', shell: 'tauri', total: 36, firstFive: 24, download: 10 },
      { key: 'S', shell: 'tauri', total: 38, firstFive: 24, download: 10 },
    ],
  );
  assert.equal(highest, 5 * (3 + 3 + 1 + 2));
});

test('totals chooses the highest total', () => {
  const { totals: designs, chosen } = totals(MEASURED, JUDGED);
  assert.equal(chosen.key, 'S');
  assert.deepEqual(chosen, designs[2]);
});

test('totals breaks a tie on the total by the higher sum over criteria 1 to 5', () => {
  // electron 9 + 12 + 15 = 36 with 21 in 1 to 5; tauri 15 + 12 + 9 = 36 with 27; electron's
  // download is the smaller
  const measured = [criterion(1, 3, [3, 5]), download([4, 4], [50, 60])];
  const judged = [judgedCriterion(7, 3, { E: 5, T: 3, S: 1 })];
  const { totals: designs, chosen } = totals(measured, judged);
  assert.equal(designs[0].total, designs[1].total);
  assert.equal(chosen.key, 'T');
});

/** Electron and Tauri equal on the total and on criteria 1 to 5, the split design behind. */
const tiedOn = (values) => [criterion(1, 3, [4, 4]), download([3, 3], values)];
const TIED_JUDGED = [judgedCriterion(7, 2, { E: 3, T: 3, S: 1 })];

test('totals breaks a tie on the total and on criteria 1 to 5 by the smaller download', () => {
  assert.equal(totals(tiedOn([80, 20]), TIED_JUDGED).chosen.key, 'T');
  assert.equal(totals(tiedOn([20, 80]), TIED_JUDGED).chosen.key, 'E');
});

test('totals breaks the download tie on the value, not the figure printed to one decimal', () => {
  const later = tiedOn([20.04, 20.01]);
  assert.equal(later[1].figures.electron, later[1].figures.tauri);
  assert.equal(totals(later, TIED_JUDGED).chosen.key, 'T');
  assert.equal(totals(tiedOn([20.01, 20.04]), TIED_JUDGED).chosen.key, 'E');
});

test('totals puts a design with no download size behind one with a size', () => {
  assert.equal(totals(tiedOn([null, 80]), TIED_JUDGED).chosen.key, 'T');
  assert.equal(totals(tiedOn([80, null]), TIED_JUDGED).chosen.key, 'E');
});

// ---------------------------------------------------------------- scoreTable, decisionSentence

test('scoreTable states a line per criterion and the totals out of the highest', () => {
  const lines = scoreTable(MEASURED, JUDGED);
  assert.equal(lines[0].split('|').length - 2, 7);
  assert.equal(lines[1], '| --- | --- | --- | --- | --- | --- | --- |');
  assert.deepEqual(lines.slice(2), [
    '| 1. criterion 1 | 3 | 12.00 | 24.00 | 5 | 3 | 3 |',
    '| 4. criterion 4 | 3 | 100.0 | 10.0 | 1 | 5 | 5 |',
    '| 6. criterion 6 | 1 | x | y | 3 | 4 | 4 |',
    '| 7. judged 7 | 2 | read | read | 2 | 4 | 5 |',
    '| Total, of 45 |  |  |  | 25 | 36 | 38 |',
  ]);
});

test('decisionSentence states each design total out of the highest', () => {
  const [e, t, s] = totals(MEASURED, JUDGED).totals;
  assert.equal(
    decisionSentence(MEASURED, JUDGED),
    `Of 45 points, ${e.name} scores 25, ${t.name} scores 36, ${s.name} scores 38.`,
  );
});

// ---------------------------------------------------------------- decisionProblems

const [ELECTRON, TAURI, SPLIT] = totals(MEASURED, JUDGED).totals;
const SENTENCE = decisionSentence(MEASURED, JUDGED);

/** A decisions document with the shell entry under `heading` between two other entries. */
function decisions(heading, body, after = 'Another decision.') {
  return [
    '# Decisions',
    '',
    '## The launcher keeps a list of worlds',
    '',
    'Earlier text.',
    '',
    `## ${heading}`,
    '',
    ...body,
    '',
    '## The world list is local',
    '',
    after,
    '',
  ].join('\n');
}

test('decisionProblems accepts the chosen heading with the sentence in its entry', () => {
  const text = decisions(TAURI.heading, ['The figures decided it.', SENTENCE, 'More reasons.']);
  assert.deepEqual(decisionProblems(text, TAURI, SENTENCE), []);
});

test('decisionProblems accepts the chosen heading followed by a semicolon and more words', () => {
  const text = decisions(`${TAURI.heading}; the score chose it`, [SENTENCE]);
  assert.deepEqual(decisionProblems(text, TAURI, SENTENCE), []);
});

test('decisionProblems refuses a heading naming another shell', () => {
  const text = decisions(ELECTRON.heading, [SENTENCE]);
  assert.equal(decisionProblems(text, TAURI, SENTENCE).length, 1);
});

test('decisionProblems does not take the split design heading for the Tauri heading', () => {
  const text = decisions(SPLIT.heading, [SENTENCE]);
  assert.equal(decisionProblems(text, TAURI, SENTENCE).length, 1);
  assert.deepEqual(decisionProblems(text, SPLIT, SENTENCE), []);
});

test('decisionProblems refuses two shell headings', () => {
  const text = `${decisions(TAURI.heading, [SENTENCE])}\n## ${TAURI.heading}\n\n${SENTENCE}\n`;
  assert.notDeepEqual(decisionProblems(text, TAURI, SENTENCE), []);
});

test('decisionProblems refuses a document with no shell heading', () => {
  const text = decisions('The window opens centred', [SENTENCE]);
  assert.notDeepEqual(decisionProblems(text, TAURI, SENTENCE), []);
});

test('decisionProblems refuses an entry that does not state the sentence', () => {
  const text = decisions(TAURI.heading, ['The figures decided it.']);
  assert.equal(decisionProblems(text, TAURI, SENTENCE).length, 1);
});

test('decisionProblems accepts the sentence wrapped over two lines', () => {
  const wrapped = SENTENCE.replace(' scores ', ' scores\n  ');
  assert.notEqual(wrapped, SENTENCE);
  const text = decisions(TAURI.heading, [wrapped]);
  assert.deepEqual(decisionProblems(text, TAURI, SENTENCE), []);
});

test('decisionProblems refuses the sentence when it stands only under another heading', () => {
  const text = decisions(TAURI.heading, ['The figures decided it.'], SENTENCE);
  assert.equal(decisionProblems(text, TAURI, SENTENCE).length, 1);
});
