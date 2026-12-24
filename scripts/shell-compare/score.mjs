// The score of the choice between the shells, by the rule `docs/local-play.md` section 2 states
// ("How the choice is scored"): the criteria a figure decides are scored here from the rows and
// the sizes alone, the criteria a reading decides come scored from `results/judged.json`, and the
// totals follow by arithmetic.
//
//   node score.mjs print <rows.jsonl> <sizes.jsonl> <judged.json>
//   node score.mjs check <rows.jsonl> <sizes.jsonl> <judged.json> <record document> <decisions document>

import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { cells, checkDocument, readRows } from './record.mjs';
import { fixed, median, mib } from './stats.mjs';

/** The designs scored: a letter, a name, the shell each runs on Windows, and the words the
 *  decision's heading must begin with when that design has the highest total. */
export const ALTERNATIVES = [
  {
    key: 'E',
    name: 'Electron on every system',
    shell: 'electron',
    heading: 'The desktop shell is Electron',
  },
  {
    key: 'T',
    name: 'Tauri on every system',
    shell: 'tauri',
    heading: 'The desktop shell is Tauri',
  },
  {
    key: 'S',
    name: 'Tauri on Windows, Electron on Linux and macOS',
    shell: 'tauri',
    heading: 'The desktop shell is Tauri on Windows and Electron on Linux and macOS',
  },
];

/**
 * A figure where less is better, scored against the better of the two: 5 within a tenth of it,
 * 4 within half as much again, 3 within twice, 2 within four times, 1 beyond that or with no
 * figure at all.
 */
export function ratioScore(value, best) {
  if (value == null || best == null) return 1;
  if (best <= 0) return value <= 0 ? 5 : 1;
  const ratio = value / best;
  if (ratio <= 1.1) return 5;
  if (ratio <= 1.5) return 4;
  if (ratio <= 2) return 3;
  if (ratio <= 4) return 2;
  return 1;
}

/** The figures a criterion reads from a counted run. */
const FIGURES = {
  frame: ['frame time, 95th percentile (ms)', (row) => row.frames.p95Ms, 2],
  cpu: ['CPU of the process tree (% of one processor)', (row) => row.cpuPercentOfOneProcessor, 1],
  memory: ['memory of the process tree (MiB)', (row) => mib(row.memoryBytes), 0],
  start: ['start to first frame (ms)', (row) => row.startToFirstFrameMs, 0],
};

/** The median over a shell's counted runs under a profile of one figure; `null` with no run. */
function figure(rows, shell, profile, read) {
  const found = cells(rows).find(
    (c) => c.shell === shell && c.profile === profile && c.variant === 'default',
  );
  return found === undefined ? null : median(found.rows.map(read));
}

/** The bytes of the download of a shell's app: the sizes row labelled `<shell> app`. */
function download(sizes, shell) {
  return sizes.find((row) => row.label === `${shell} app`)?.compressedBytes ?? null;
}

/**
 * The measured criteria, each `{ id, label, weight, figures, scores }` with `figures` (as
 * printed) and `scores` by shell, and for 1 to 5 the `values` behind the figures. Criteria 1, 2, 3 and 5 are a figure under the low-end profile, 4 is the
 * download, and 6 is the mean of the four figures' scores under no cap, to the nearest whole
 * number (a half goes up).
 */
export function measuredScores(rows, sizes) {
  const shells = ['electron', 'tauri'];
  const scored = (id, label, weight, values, digits) => {
    const known = shells.map((shell) => values[shell]).filter((value) => value != null);
    const best = known.length === 0 ? null : Math.min(...known);
    return {
      id,
      label,
      weight,
      values,
      figures: Object.fromEntries(
        shells.map((shell) => [
          shell,
          values[shell] == null ? 'no figure' : fixed(values[shell], digits),
        ]),
      ),
      scores: Object.fromEntries(shells.map((shell) => [shell, ratioScore(values[shell], best)])),
    };
  };
  const under = (profile, key) =>
    Object.fromEntries(
      shells.map((shell) => [shell, figure(rows, shell, profile, FIGURES[key][1])]),
    );
  const lowEnd = (id, key, weight) =>
    scored(id, `Low-end: ${FIGURES[key][0]}`, weight, under('low-end', key), FIGURES[key][2]);
  const uncapped = Object.keys(FIGURES).map((key) =>
    scored(0, key, 0, under('unconstrained', key), FIGURES[key][2]),
  );
  const megabytes = Object.fromEntries(
    shells.map((shell) => {
      const bytes = download(sizes, shell);
      return [shell, bytes == null ? null : mib(bytes)];
    }),
  );
  return [
    lowEnd(1, 'frame', 3),
    lowEnd(2, 'cpu', 3),
    lowEnd(3, 'memory', 3),
    scored(4, 'Download: the app as one zstd level 19 stream (MiB)', 3, megabytes, 1),
    lowEnd(5, 'start', 2),
    {
      id: 6,
      label: 'No cap: the four figures of 1, 2, 3 and 5, their scores averaged',
      weight: 1,
      figures: Object.fromEntries(
        shells.map((shell) => [shell, uncapped.map((c) => c.figures[shell]).join(' / ')]),
      ),
      scores: Object.fromEntries(
        shells.map((shell) => [
          shell,
          Math.floor(uncapped.reduce((sum, c) => sum + c.scores[shell], 0) / uncapped.length + 0.5),
        ]),
      ),
    },
  ];
}

/**
 * Each design's total and the one chosen. `judged` is `[{ id, label, weight, scores }]` with
 * `scores` by design letter. The highest total is chosen; between equal totals the higher sum
 * over criteria 1 to 5, then the smaller download.
 */
export function totals(measured, judged) {
  const result = ALTERNATIVES.map((alternative) => {
    const points = [
      ...measured.map((c) => [c.id, c.weight * c.scores[alternative.shell]]),
      ...judged.map((c) => [c.id, c.weight * c.scores[alternative.key]]),
    ];
    return {
      ...alternative,
      total: points.reduce((sum, [, value]) => sum + value, 0),
      firstFive: points.filter(([id]) => id <= 5).reduce((sum, [, value]) => sum + value, 0),
      // In MiB as measured, not as printed; a design with no size sorts after every other.
      download: measured.find((c) => c.id === 4).values[alternative.shell] ?? Infinity,
    };
  });
  const highest = 5 * [...measured, ...judged].reduce((sum, c) => sum + c.weight, 0);
  const order = [...result].sort(
    (a, b) =>
      b.total - a.total ||
      b.firstFive - a.firstFive ||
      // Two designs with no size are equal here, and keep their listed order.
      (a.download === b.download ? 0 : a.download - b.download),
  );
  return { totals: result, highest, chosen: order[0] };
}

const line = (values) => `| ${values.join(' | ')} |`;

/** The score table as the record states it. */
export function scoreTable(measured, judged) {
  const { totals: sums, highest } = totals(measured, judged);
  const lines = [
    line(['Criterion', 'Weight', 'Electron', 'Tauri', ...ALTERNATIVES.map((a) => a.key)]),
    line(Array(4 + ALTERNATIVES.length).fill('---')),
  ];
  for (const c of measured) {
    lines.push(
      line([
        `${c.id}. ${c.label}`,
        String(c.weight),
        c.figures.electron,
        c.figures.tauri,
        ...ALTERNATIVES.map((a) => String(c.scores[a.shell])),
      ]),
    );
  }
  for (const c of judged) {
    lines.push(
      line([
        `${c.id}. ${c.label}`,
        String(c.weight),
        'read',
        'read',
        ...ALTERNATIVES.map((a) => String(c.scores[a.key])),
      ]),
    );
  }
  lines.push(line([`Total, of ${highest}`, '', '', '', ...sums.map((sum) => String(sum.total))]));
  return lines;
}

/** The sentence the decision states its totals in. */
export function decisionSentence(measured, judged) {
  const { totals: sums, highest } = totals(measured, judged);
  return `Of ${highest} points, ${sums.map((sum) => `${sum.name} scores ${sum.total}`).join(', ')}.`;
}

/**
 * What is wrong with a decisions document for the score: its one heading "The desktop shell is
 * …" must begin with the chosen design's words, and the entry under it must state the totals in
 * `sentence`. Returns the problems, none when the entry stands.
 */
export function decisionProblems(decisionsText, chosen, sentence) {
  const lines = decisionsText.split('\n');
  const heads = lines.flatMap((text, at) =>
    text.startsWith('## The desktop shell is ') ? [at] : [],
  );
  if (heads.length !== 1) return [`${heads.length} headings "The desktop shell is …", not one`];
  const head = lines[heads[0]].slice(3);
  const problems = [];
  if (head !== chosen.heading && !head.startsWith(`${chosen.heading};`)) {
    problems.push(`the heading is not "${chosen.heading}"`);
  }
  const next = lines.findIndex((text, at) => at > heads[0] && text.startsWith('## '));
  const entry = lines
    .slice(heads[0] + 1, next === -1 ? lines.length : next)
    .join(' ')
    .replace(/\s+/g, ' ');
  if (!entry.includes(sentence)) problems.push('the entry does not state the totals');
  return problems;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const [mode, rowsFile, sizesFile, judgedFile, record, decisions] = process.argv.slice(2);
  if (mode !== 'print' && mode !== 'check') throw new Error('usage: node score.mjs print|check …');
  const measured = measuredScores(readRows(rowsFile), readRows(sizesFile));
  const judged = JSON.parse(readFileSync(judgedFile, 'utf8'));
  const table = scoreTable(measured, judged);
  const sentence = decisionSentence(measured, judged);
  const { chosen } = totals(measured, judged);
  if (mode === 'print') {
    console.log(`${table.join('\n')}\n\n${sentence}\n\nchosen: ${chosen.name}`);
  } else {
    const problems = [
      ...checkDocument(readFileSync(record, 'utf8'), { 'the score table': table }).missing.map(
        (name) => `not whole in ${record}: ${name}`,
      ),
      ...decisionProblems(readFileSync(decisions, 'utf8'), chosen, sentence),
    ];
    for (const problem of problems) console.log(problem);
    console.log(
      `score: ${chosen.name}, ${problems.length === 0 ? 'the record and the decision agree' : 'DISAGREE'}`,
    );
    process.exitCode = problems.length === 0 ? 0 : 1;
  }
}
