// From the rows `measure.mjs` wrote to the tables `docs/local-play.md` states: one summary table
// per system (each cell a median with its spread over the usable runs), the per-run table behind
// it, and the facts each start read of its backend, its windows and the client's flows. The
// document's tables are this file's output, so the same rows always give the same record.
//
//   node record.mjs print <rows.jsonl>...            the tables, as Markdown
//   node record.mjs slim <rows.jsonl>                the rows as kept under results/
//   node record.mjs check <document> <rows.jsonl>... every table line is in the document

import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { cell, fixed, mib } from './stats.mjs';

/** A row the comparison counts: the start finished and nobody used the desk during it. */
export const usable = (row) => row.error === undefined && row.disturbed !== true;

/** The rows of a `.jsonl` file. */
export function readRows(file) {
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

/** What a row keeps under results/: its figures and facts, without paths, process ids or
 *  command lines. */
export function slim(row) {
  const {
    machine,
    gpu,
    processes,
    windows,
    steam,
    steamAfter,
    charactersAtStart,
    charactersAtEnd,
    ...rest
  } = row;
  return {
    ...rest,
    variant: variantOf(row),
    machine: machine && {
      cpu: machine.cpu,
      logicalProcessors: machine.logicalProcessors,
      memoryBytes: machine.memoryBytes,
    },
    gpu: gpu && { browser: gpu.browser, devices: gpu.devices, featureStatus: gpu.featureStatus },
    processes: (processes ?? []).map((p) => ({
      name: p.name.split(' ')[0],
      role: p.role,
      memoryBytes: p.memoryBytes,
    })),
    windowClasses: (windows ?? [])
      .filter((w) => w.visible)
      .map((w) => w.class)
      .sort(),
    steamRunning: steam?.running ?? null,
  };
}

/** The name of the browser-argument set a row ran under, from its label (`shell-variant-…`). */
export function variantOf(row) {
  return row.variant ?? (row.label.endsWith('-first') ? 'first' : row.label.split('-')[1]);
}

const SHELL_NAMES = { electron: 'Electron', tauri: 'Tauri' };

/** A column's heading: the shell, its variant unless it is the default, and the profile. */
function heading(shell, variant, profile) {
  return `${SHELL_NAMES[shell]}${variant === 'default' ? '' : ` (${variant})`}, ${profile}`;
}

/** The measures of the summary table, in order: a label, how a row gives the value, decimals. */
export const MEASURES = [
  ['Frame time, median (ms)', (row) => row.frames.medianMs, 2],
  ['Frame time, 95th percentile (ms)', (row) => row.frames.p95Ms, 2],
  ['Longest frame (ms)', (row) => row.frames.maxMs, 1],
  ['Frames longer than 33.3 ms', (row) => row.frames.over33Ms, 0],
  ['Frames a second', (row) => row.frames.framesPerSecond, 1],
  ['CPU, whole process tree (% of one processor)', (row) => row.cpuPercentOfOneProcessor, 1],
  ["CPU, the game page's main thread (% of one processor)", (row) => row.pageThreadPercent, 1],
  ['Memory, whole process tree (MiB)', (row) => mib(row.memoryBytes), 0],
  [
    'Memory committed, whole process tree (MiB)',
    (row) => (row.commitBytes == null ? undefined : mib(row.commitBytes)),
    0,
  ],
  ['Peak memory, whole process tree (MiB)', (row) => mib(row.peakBytes), 0],
  ['Start to the launcher painted (ms)', (row) => row.startToLauncherPaintMs, 0],
  ['Join pressed to the game page painted (ms)', (row) => row.joinToGamePaintMs, 0],
  ['Start to first frame: the two above (ms)', (row) => row.startToFirstFrameMs, 0],
  ['Join pressed to the server holding the player (ms)', (row) => row.joinToPlayerRowMs, 0],
];

/** The cells of a set of rows: `{ shell, variant, profile, rows }` in first-seen order, first
 *  starts apart. */
export function cells(rows) {
  const found = new Map();
  for (const row of rows.filter(usable)) {
    const variant = variantOf(row);
    if (variant === 'first') continue;
    const key = `${row.shell}|${variant}|${row.profile}`;
    if (!found.has(key))
      found.set(key, { shell: row.shell, variant, profile: row.profile, rows: [] });
    found.get(key).rows.push(row);
  }
  return [...found.values()];
}

const line = (values) => `| ${values.join(' | ')} |`;

/** The summary table: a row per measure, a column per cell, each "median (lowest to highest)". */
export function summaryTable(rows) {
  const columns = cells(rows);
  const lines = [
    line([
      'Measure',
      ...columns.map((c) => `${heading(c.shell, c.variant, c.profile)} (${c.rows.length} runs)`),
    ]),
    line(['---', ...columns.map(() => '---')]),
  ];
  for (const [label, read, digits] of MEASURES) {
    const values = columns.map((c) => c.rows.map(read));
    if (values.every((list) => list.some((value) => value === undefined || value === null)))
      continue;
    lines.push(
      line([
        label,
        ...values.map((list) =>
          list.some((value) => value == null) ? 'not read' : cell(list, digits),
        ),
      ]),
    );
  }
  return lines;
}

/** The per-run table: a row per usable start, first starts included. */
export function runTable(rows) {
  const lines = [
    line([
      'Start',
      'Frame median (ms)',
      'Frame 95th (ms)',
      'Longest (ms)',
      'Over 33.3 ms',
      'CPU (%)',
      'Memory (MiB)',
      'Committed (MiB)',
      'Peak (MiB)',
      'Launcher painted (ms)',
      'Game painted (ms)',
      'Player held (ms)',
    ]),
    line(Array(12).fill('---')),
  ];
  for (const row of rows.filter(usable)) {
    lines.push(
      line([
        row.label,
        fixed(row.frames.medianMs, 2),
        fixed(row.frames.p95Ms, 2),
        fixed(row.frames.maxMs, 1),
        String(row.frames.over33Ms),
        fixed(row.cpuPercentOfOneProcessor, 1),
        fixed(mib(row.memoryBytes), 0),
        row.commitBytes == null ? 'not read' : fixed(mib(row.commitBytes), 0),
        fixed(mib(row.peakBytes), 0),
        fixed(row.startToLauncherPaintMs, 0),
        fixed(row.joinToGamePaintMs, 0),
        fixed(row.joinToPlayerRowMs, 0),
      ]),
    );
  }
  return lines;
}

const distinct = (values) =>
  [...new Set(values.map((value) => (value == null ? 'not read' : String(value))))].join('; ');

/** What each cell's starts read of where the page draws: one row per cell. */
export function backendTable(rows) {
  const lines = [
    line([
      'Cell',
      'Browser',
      'WebGL 2 renderer the page reads',
      'GPU compositing',
      'GPU rasterization',
      "Processes holding Steam's overlay module",
      'Windows of the app',
    ]),
    line(Array(7).fill('---')),
  ];
  for (const c of cells(rows)) {
    lines.push(
      line([
        heading(c.shell, c.variant, c.profile),
        distinct(c.rows.map((row) => row.gpu?.browser)),
        distinct(c.rows.map((row) => row.page.renderer)),
        distinct(c.rows.map((row) => row.gpu?.featureStatus?.gpu_compositing)),
        distinct(c.rows.map((row) => row.gpu?.featureStatus?.rasterization)),
        distinct(c.rows.map((row) => row.overlayModuleIn)),
        distinct(c.rows.map((row) => (row.windowClasses ?? []).join(', ') || null)),
      ]),
    );
  }
  return lines;
}

const count = (rows, test) => `${rows.filter(test).length} of ${rows.length}`;

/** The client's flows under each shell, over every usable start of it: one row per shell. */
export function flowTable(rows) {
  const lines = [
    line([
      'Shell',
      'Joined, the server holding one player',
      'The walk moved the character',
      'Menu opens on Escape',
      'Menu closes on Escape',
      'Still connected after the walk',
      'Identities over its starts',
      'Exited by itself when its windows closed',
    ]),
    line(Array(8).fill('---')),
  ];
  for (const shell of [...new Set(rows.map((row) => row.shell))]) {
    const mine = rows.filter((row) => row.shell === shell && usable(row));
    lines.push(
      line([
        SHELL_NAMES[shell],
        count(mine, (row) => row.playersOnline === 1),
        count(mine, (row) => new Set(row.tilesSeen).size > 1),
        count(mine, (row) => row.menuShownBefore === false && row.menuOpensOnEscape === true),
        count(mine, (row) => row.menuClosesOnEscape === true),
        count(mine, (row) => row.playerOnlineAtEnd === true),
        String(new Set(mine.map((row) => row.identity)).size),
        mine.every((row) => row.exitedByItself == null)
          ? 'not read'
          : count(mine, (row) => row.exitedByItself === true),
      ]),
    );
  }
  return lines;
}

/** Every table of a system's rows, each under the name the document gives it. */
export function tables(rows) {
  return {
    summary: summaryTable(rows),
    runs: runTable(rows),
    backend: backendTable(rows),
    flows: flowTable(rows),
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const [mode, ...files] = process.argv.slice(2);
  if (mode === 'print') {
    for (const file of files) {
      console.log(`\n<!-- ${file} -->`);
      for (const [name, lines] of Object.entries(tables(readRows(file))))
        console.log(`\n${name}\n\n${lines.join('\n')}`);
    }
  } else if (mode === 'slim') {
    for (const row of readRows(files[0])) console.log(JSON.stringify(slim(row)));
  } else if (mode === 'check') {
    const [document, ...rowFiles] = files;
    const text = new Set(
      readFileSync(document, 'utf8')
        .split('\n')
        .map((l) => l.trim()),
    );
    let present = 0;
    const missing = [];
    for (const file of rowFiles) {
      for (const lines of Object.values(tables(readRows(file)))) {
        for (const tableLine of lines) {
          if (text.has(tableLine)) present++;
          else missing.push(`${file}: ${tableLine}`);
        }
      }
    }
    for (const lost of missing) console.log(`not in ${document}: ${lost}`);
    console.log(
      `record: ${present} table lines of ${rowFiles.length} row files, ${missing.length === 0 && present > 0 ? 'all present' : 'MISMATCH'}`,
    );
    process.exitCode = missing.length === 0 && present > 0 ? 0 : 1;
  } else {
    throw new Error('usage: node record.mjs print|slim|check …');
  }
}
