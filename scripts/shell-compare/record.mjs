// From the rows `measure.mjs` wrote to the tables `docs/local-play.md` states: one summary table
// per system (each cell a median with its spread over the counted runs), the first starts, the
// per-run table behind them, what each start read of its backend, its windows and the client's
// flows, and how many starts each cell made and counted. The document's tables are this file's
// output, so the same rows always give the same record.
//
//   node record.mjs print <rows.jsonl>...            the tables, as Markdown
//   node record.mjs slim <rows.jsonl>                the rows as kept under results/
//   node record.mjs check <document> <rows.jsonl>... every table stands whole in the document

import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { cell, fixed, mib } from './stats.mjs';

/**
 * A row the comparison counts: the start finished, nobody used the desk during it, its caps were
 * the profile's, its window was in front and its page visible from the first frame of the window
 * to the last, the server held its player alone, and every process's memory was read.
 */
export const usable = (row) =>
  row.error === undefined &&
  row.disturbed !== true &&
  row.capsApplied !== false &&
  row.windowInFront !== false &&
  row.page?.visibility === 'visible' &&
  row.visibleAtWindowEnd !== false &&
  row.playersOnline === 1 &&
  !(row.memoryUnread > 0);

/** The rows of a `.jsonl` file. */
export function readRows(file) {
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

/** The fields a row keeps under results/ as they are: figures and facts, with no path, process
 *  id, window handle or command line among them. */
const KEPT = [
  'label',
  'shell',
  'platform',
  'profile',
  'variant',
  'purpose',
  'browserArgs',
  'storedAddress',
  'steamSignedIn',
  'capsApplied',
  'startToLauncherPaintMs',
  'joinToGamePaintMs',
  'joinToPlayerRowMs',
  'startToFirstFrameMs',
  'playersOnline',
  'identity',
  'windowInFront',
  'page',
  'overlayModuleIn',
  'vulkanModuleIn',
  'windowSeconds',
  'frames',
  'cpuPercentOfOneProcessor',
  'cpuPercentByJobAccounting',
  'cpuMsPerFrame',
  'pageThreadPercent',
  'pageScriptPercent',
  'memoryBytes',
  'workingSetBytes',
  'commitBytes',
  'peakBytes',
  'memoryUnread',
  'effectiveProcessors',
  'visibleAtWindowEnd',
  'tilesSeen',
  'playerOnlineAtEnd',
  'disturbed',
  'menuShownBefore',
  'menuOpensOnEscape',
  'menuClosesOnEscape',
  'overlayClickAccepted',
  'overlayKeysAccepted',
  'overlayCloseKeysAccepted',
  'overlayFramesWhileOpen',
  'overlayOpened',
  'overlayForegroundClass',
  'overlayClosed',
  'exitedByItself',
  'flowError',
  'error',
];

/** The window classes a row's visible windows have, sorted. */
const windowClasses = (row) =>
  row.windowClasses ??
  (row.windows ?? [])
    .filter((w) => w.visible)
    .map((w) => w.class)
    .sort();

/** What a row keeps under results/: the fields `KEPT` names, and of the machine, the browser's
 *  GPU report, the processes and the windows only what names no path, id or command line. */
export function slim(row) {
  const kept = {};
  for (const name of KEPT) if (row[name] !== undefined) kept[name] = row[name];
  const { machine, gpu, processes } = row;
  return {
    ...kept,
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
    windowClasses: windowClasses(row),
  };
}

/** The name of the browser-argument set a row ran under. */
export const variantOf = (row) => row.variant ?? 'default';

/** What a start was for: `run` unless the row says otherwise. */
export const purposeOf = (row) => row.purpose ?? 'run';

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
  ['CPU time a frame, whole process tree (ms)', (row) => row.cpuMsPerFrame, 2],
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

/** The measures of a first start: the last four of `MEASURES`, which a short walk leaves whole. */
export const FIRST_MEASURES = MEASURES.slice(-4);

/**
 * The cells of a set of rows: `{ shell, variant, profile, rows }` in first-seen order, over the
 * counted rows of one purpose. Rows read with Steam signed in and rows read without it are
 * different conditions: a set holding both is refused.
 */
export function cells(rows, purpose = 'run') {
  const found = new Map();
  const counted = rows.filter((row) => usable(row) && purposeOf(row) === purpose);
  if (new Set(counted.map((row) => row.steamSignedIn === true)).size > 1) {
    throw new Error('rows with Steam signed in and rows without it in one set');
  }
  for (const row of counted) {
    const variant = variantOf(row);
    const key = `${row.shell}|${variant}|${row.profile}`;
    if (!found.has(key))
      found.set(key, { shell: row.shell, variant, profile: row.profile, rows: [] });
    found.get(key).rows.push(row);
  }
  return [...found.values()];
}

const line = (values) => `| ${values.join(' | ')} |`;

/** The summary table: a row per measure, a column per cell, each "median (lowest to highest)". */
export function summaryTable(rows, purpose = 'run', measures = MEASURES) {
  const columns = cells(rows, purpose);
  const lines = [
    line([
      'Measure',
      ...columns.map((c) => `${heading(c.shell, c.variant, c.profile)} (${c.rows.length} runs)`),
    ]),
    line(['---', ...columns.map(() => '---')]),
  ];
  for (const [label, read, digits] of measures) {
    const values = columns.map((c) => c.rows.map(read));
    // A measure no column gives a single value of is left out.
    if (values.every((list) => list.every((value) => value === undefined || value === null)))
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

/** The per-run table: a row per counted start, first starts included. */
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
  for (const row of rows.filter((r) => usable(r) && ['run', 'first'].includes(purposeOf(r)))) {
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
        distinct(c.rows.map((row) => windowClasses(row).join(', ') || null)),
      ]),
    );
  }
  return lines;
}

const count = (rows, test) => `${rows.filter(test).length} of ${rows.length}`;

/** The client's flows under each shell, over every counted start of it: one row per shell. */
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
  const counted = rows.filter((row) => usable(row) && ['run', 'first'].includes(purposeOf(row)));
  for (const shell of [...new Set(counted.map((row) => row.shell))]) {
    const mine = counted.filter((row) => row.shell === shell);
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

/**
 * How many starts each cell made and how many the tables count: a start that failed (a frozen
 * page, a refused join) or was set aside (the desk in use, a cap not applied, a window not in
 * front) is left out of every figure, and shows here.
 */
export function attemptsTable(rows) {
  const lines = [
    line(['Cell', 'Starts made', 'Counted', 'Failed', 'Set aside']),
    line(Array(5).fill('---')),
  ];
  const found = new Map();
  for (const row of rows) {
    const purpose = purposeOf(row);
    if (purpose !== 'run' && purpose !== 'first') continue;
    const name = `${heading(row.shell, variantOf(row), row.profile)}${purpose === 'first' ? ', first start' : ''}`;
    if (!found.has(name)) found.set(name, []);
    found.get(name).push(row);
  }
  for (const [name, mine] of found) {
    const failed = mine.filter((row) => row.error !== undefined).length;
    const counted = mine.filter(usable).length;
    lines.push(
      line([
        name,
        String(mine.length),
        String(counted),
        String(failed),
        String(mine.length - counted - failed),
      ]),
    );
  }
  return lines;
}

/** The sizes `sizes.mjs` wrote, a row per measured path. */
export function sizeTable(rows) {
  const lines = [
    line(['What', 'Files', 'Bytes', 'MiB', 'As one zstd level 19 stream (bytes)', 'MiB']),
    line(Array(6).fill('---')),
  ];
  for (const row of rows) {
    lines.push(
      line([
        row.label,
        String(row.files),
        String(row.bytes),
        fixed(mib(row.bytes), 1),
        row.compressedBytes == null ? 'not read' : String(row.compressedBytes),
        row.compressedBytes == null ? 'not read' : fixed(mib(row.compressedBytes), 1),
      ]),
    );
  }
  return lines;
}

/** Every table of a file's rows, each under the name the document gives it: the sizes of a file
 *  `sizes.mjs` wrote, the comparison's tables of a file `measure.mjs` wrote. */
export function tables(rows) {
  if (rows.length > 0 && rows.every((row) => row.shell === undefined && row.bytes !== undefined)) {
    return { sizes: sizeTable(rows) };
  }
  return {
    summary: summaryTable(rows),
    ...(cells(rows, 'first').length > 0
      ? { first: summaryTable(rows, 'first', FIRST_MEASURES) }
      : {}),
    runs: runTable(rows),
    backend: backendTable(rows),
    flows: flowTable(rows),
    attempts: attemptsTable(rows),
  };
}

/** The cells a comparison's rows must hold: each shell under each profile, default arguments. */
export function missingCells(rows) {
  const have = new Set(
    cells(rows)
      .filter((c) => c.variant === 'default')
      .map((c) => `${c.shell}|${c.profile}`),
  );
  const missing = [];
  for (const shell of Object.keys(SHELL_NAMES)) {
    for (const profile of ['unconstrained', 'low-end']) {
      if (!have.has(`${shell}|${profile}`)) missing.push(`${SHELL_NAMES[shell]}, ${profile}`);
    }
  }
  return missing;
}

/**
 * Whether a document states every table: each must stand in it whole, its lines one after
 * another in order. `tablesByName` maps a name to a table's lines. Returns the count of lines
 * found so and the names of the tables not found.
 */
export function checkDocument(documentText, tablesByName) {
  const text = documentText.split('\n').map((l) => l.trim());
  let present = 0;
  const missing = [];
  for (const [name, lines] of Object.entries(tablesByName)) {
    const whole = text.some(
      (first, at) => first === lines[0] && lines.every((l, index) => text[at + index] === l),
    );
    if (whole) present += lines.length;
    else missing.push(name);
  }
  return { present, missing };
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
    const byName = {};
    const problems = [];
    for (const file of rowFiles) {
      const rows = readRows(file);
      const mine = tables(rows);
      for (const [name, lines] of Object.entries(mine)) byName[`${file}: ${name}`] = lines;
      if (mine.sizes === undefined) {
        for (const cellName of missingCells(rows))
          problems.push(`${file}: no counted run of ${cellName}`);
      }
    }
    const { present, missing } = checkDocument(readFileSync(document, 'utf8'), byName);
    for (const name of missing) problems.push(`not whole in ${document}: ${name}`);
    for (const problem of problems) console.log(problem);
    const good = problems.length === 0 && present > 0;
    console.log(
      `record: ${present} table lines of ${rowFiles.length} row files, ${good ? 'all present' : 'MISMATCH'}`,
    );
    process.exitCode = good ? 0 : 1;
  } else {
    throw new Error('usage: node record.mjs print|slim|check …');
  }
}
