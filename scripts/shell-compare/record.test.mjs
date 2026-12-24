import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  attemptsTable,
  backendTable,
  cells,
  checkDocument,
  FIRST_MEASURES,
  flowTable,
  MEASURES,
  missingCells,
  purposeOf,
  runTable,
  sizeTable,
  slim,
  summaryTable,
  tables,
  usable,
  variantOf,
} from './record.mjs';

const MIB = 2 ** 20;

/** A usable row as measure.mjs writes it: an Electron run under no cap unless patched. */
function makeRow(patch = {}) {
  const { frames, page, ...rest } = patch;
  return {
    label: 'electron-default-unconstrained-1',
    shell: 'electron',
    profile: 'unconstrained',
    frames: {
      medianMs: 16.5,
      p95Ms: 20.25,
      maxMs: 41,
      over33Ms: 1,
      framesPerSecond: 59.5,
      ...frames,
    },
    cpuPercentOfOneProcessor: 55.5,
    cpuMsPerFrame: 9.25,
    memoryBytes: 100 * MIB,
    commitBytes: 200 * MIB,
    peakBytes: 300 * MIB,
    startToLauncherPaintMs: 500,
    joinToGamePaintMs: 700,
    startToFirstFrameMs: 1200,
    joinToPlayerRowMs: 250,
    page: { renderer: 'ANGLE (test)', visibility: 'visible', ...page },
    gpu: null,
    tilesSeen: ['4,4', '4,5'],
    playersOnline: 1,
    menuShownBefore: false,
    menuOpensOnEscape: true,
    menuClosesOnEscape: true,
    playerOnlineAtEnd: true,
    identity: 'id-a',
    ...rest,
  };
}

/** The label of the one measure that reads `value` from a row carrying `patch`. */
function measureLabel(patch, value) {
  const probe = makeRow(patch);
  const found = MEASURES.filter(([, read]) => read(probe) === value);
  assert.equal(found.length, 1);
  return found[0][0];
}

const frameMedianLabel = () => measureLabel({ frames: { medianMs: 4321.25 } }, 4321.25);
const pageThreadLabel = () => measureLabel({ pageThreadPercent: 4321.25 }, 4321.25);
const lineOf = (lines, label) => lines.filter((l) => l.startsWith(`| ${label} |`));
const firstColumn = (lines) => lines.slice(2).map((l) => l.split(' | ')[0].slice(2));

// ---------------------------------------------------------------- usable

test('usable is true for a finished row with the optional fields absent', () => {
  const row = makeRow();
  for (const name of [
    'capsApplied',
    'windowInFront',
    'visibleAtWindowEnd',
    'memoryUnread',
    'disturbed',
  ]) {
    assert.equal(Object.hasOwn(row, name), false, name);
  }
  assert.equal(usable(row), true);
});

test('usable is true with every optional field at its good value', () => {
  assert.equal(
    usable(
      makeRow({
        capsApplied: true,
        windowInFront: true,
        visibleAtWindowEnd: true,
        memoryUnread: 0,
        disturbed: false,
      }),
    ),
    true,
  );
});

test('usable is false for a row holding an error', () => {
  assert.equal(usable(makeRow({ error: 'the desk is in use' })), false);
});

test('usable is false for a disturbed row', () => {
  assert.equal(usable(makeRow({ disturbed: true })), false);
});

test('usable is false when the caps were not applied', () => {
  assert.equal(usable(makeRow({ capsApplied: false })), false);
});

test('usable is false when the window was not in front', () => {
  assert.equal(usable(makeRow({ windowInFront: false })), false);
});

test('usable is false when the page was not visible', () => {
  assert.equal(usable(makeRow({ page: { visibility: 'hidden' } })), false);
});

test('usable is false for a row with no page facts', () => {
  const row = makeRow();
  delete row.page;
  assert.equal(usable(row), false);
});

test('usable is false when the page was not visible at the end of the window', () => {
  assert.equal(usable(makeRow({ visibleAtWindowEnd: false })), false);
});

test('usable is false unless the server held exactly one player', () => {
  assert.equal(usable(makeRow({ playersOnline: 2 })), false);
  assert.equal(usable(makeRow({ playersOnline: 0 })), false);
  const row = makeRow();
  delete row.playersOnline;
  assert.equal(usable(row), false);
});

test('usable is false when a process memory was left unread', () => {
  assert.equal(usable(makeRow({ memoryUnread: 1 })), false);
});

// ---------------------------------------------------------------- variantOf, purposeOf

test('variantOf reads the row variant whole, hyphens included', () => {
  assert.equal(
    variantOf({ label: 'electron-low-power-gpu-low-end-1', variant: 'low-power-gpu' }),
    'low-power-gpu',
  );
});

test('variantOf is default for a row with no variant, whatever its label', () => {
  assert.equal(variantOf({ label: 'electron-vulkan-low-end-2' }), 'default');
});

test('purposeOf is run for a row with no purpose and the row purpose otherwise', () => {
  assert.equal(purposeOf({ label: 'x' }), 'run');
  assert.equal(purposeOf({ label: 'x', purpose: 'first' }), 'first');
  assert.equal(purposeOf({ label: 'x', purpose: 'warmup' }), 'warmup');
});

// ---------------------------------------------------------------- cells

test('cells groups usable rows by shell, variant and profile in first-seen order', () => {
  const e1 = makeRow({ label: 'e1' });
  const t1 = makeRow({ label: 't1', shell: 'tauri' });
  const l1 = makeRow({ label: 'l1', profile: 'low-end' });
  const v1 = makeRow({ label: 'v1', profile: 'low-end', variant: 'low-power-gpu' });
  const e2 = makeRow({ label: 'e2' });
  assert.deepEqual(cells([e1, t1, l1, v1, e2]), [
    { shell: 'electron', variant: 'default', profile: 'unconstrained', rows: [e1, e2] },
    { shell: 'tauri', variant: 'default', profile: 'unconstrained', rows: [t1] },
    { shell: 'electron', variant: 'default', profile: 'low-end', rows: [l1] },
    { shell: 'electron', variant: 'low-power-gpu', profile: 'low-end', rows: [v1] },
  ]);
});

test('cells leaves out first, warm-up and probe starts by default', () => {
  const e1 = makeRow({ label: 'e1' });
  const rows = [
    makeRow({ label: 'f', purpose: 'first' }),
    makeRow({ label: 'w', purpose: 'warmup' }),
    makeRow({ label: 'p', purpose: 'probe' }),
    e1,
  ];
  assert.deepEqual(cells(rows), [
    { shell: 'electron', variant: 'default', profile: 'unconstrained', rows: [e1] },
  ]);
});

test('cells of purpose first gives only the first starts', () => {
  const f1 = makeRow({ label: 'f1', purpose: 'first', profile: 'low-end' });
  const f2 = makeRow({ label: 'f2', purpose: 'first', profile: 'low-end' });
  const rows = [makeRow({ label: 'e1' }), f1, makeRow({ label: 'w', purpose: 'warmup' }), f2];
  assert.deepEqual(cells(rows, 'first'), [
    { shell: 'electron', variant: 'default', profile: 'low-end', rows: [f1, f2] },
  ]);
});

test('cells leaves out rows the comparison does not count', () => {
  const kept = makeRow({ label: 'kept' });
  const rows = [
    makeRow({ label: 'a', error: 'gone' }),
    makeRow({ label: 'b', disturbed: true }),
    makeRow({ label: 'c', capsApplied: false }),
    kept,
    makeRow({ label: 'd', shell: 'tauri', windowInFront: false }),
  ];
  assert.deepEqual(cells(rows), [
    { shell: 'electron', variant: 'default', profile: 'unconstrained', rows: [kept] },
  ]);
});

test('cells refuses counted rows that mix Steam signed in with Steam not signed in', () => {
  const rows = [makeRow({ label: 'a', steamSignedIn: true }), makeRow({ label: 'b' })];
  assert.throws(() => cells(rows));
  const falseToo = [
    makeRow({ label: 'a', steamSignedIn: true }),
    makeRow({ label: 'b', steamSignedIn: false }),
  ];
  assert.throws(() => cells(falseToo));
});

test('cells accepts rows that are all signed in or all not signed in', () => {
  const signed = [
    makeRow({ label: 'a', steamSignedIn: true }),
    makeRow({ label: 'b', steamSignedIn: true }),
  ];
  assert.equal(cells(signed)[0].rows.length, 2);
  const unsigned = [makeRow({ label: 'a', steamSignedIn: false }), makeRow({ label: 'b' })];
  assert.equal(cells(unsigned)[0].rows.length, 2);
});

test('cells looks for the Steam mix only among the counted rows of the purpose', () => {
  const rows = [
    makeRow({ label: 'a' }),
    makeRow({ label: 'b', steamSignedIn: true, error: 'gone' }),
    makeRow({ label: 'c', steamSignedIn: true, purpose: 'first' }),
  ];
  assert.equal(cells(rows)[0].rows.length, 1);
  assert.equal(cells(rows, 'first')[0].rows.length, 1);
});

// ---------------------------------------------------------------- summaryTable

test('summaryTable heads each column with its shell, profile and run count', () => {
  const lines = summaryTable([
    makeRow({ label: 'a' }),
    makeRow({ label: 'b' }),
    makeRow({ label: 'c', shell: 'tauri', profile: 'low-end' }),
  ]);
  assert.equal(
    lines[0],
    '| Measure | Electron, unconstrained (2 runs) | Tauri, low-end (1 runs) |',
  );
  assert.equal(lines[1], '| --- | --- | --- |');
});

test('summaryTable names a non-default variant in its column heading', () => {
  const lines = summaryTable([makeRow({ profile: 'low-end', variant: 'low-power-gpu' })]);
  assert.equal(lines[0], '| Measure | Electron (low-power-gpu), low-end (1 runs) |');
});

test('summaryTable counts only the usable rows of purpose run', () => {
  const lines = summaryTable([
    makeRow({ label: 'f', purpose: 'first' }),
    makeRow({ label: 'w', purpose: 'warmup' }),
    makeRow({ label: 'p', purpose: 'probe' }),
    makeRow({ label: 'ok' }),
    makeRow({ label: 'e', error: 'gone' }),
    makeRow({ label: 'd', disturbed: true }),
    makeRow({ label: 'c', capsApplied: false }),
  ]);
  assert.equal(lines[0], '| Measure | Electron, unconstrained (1 runs) |');
});

test('summaryTable gives each cell the median and spread of its own rows', () => {
  const lines = summaryTable([
    makeRow({ label: 'a', frames: { medianMs: 10 } }),
    makeRow({ label: 'b', frames: { medianMs: 20 } }),
  ]);
  assert.deepEqual(lineOf(lines, frameMedianLabel()), [
    `| ${frameMedianLabel()} | 15.00 (10.00 to 20.00) |`,
  ]);
});

test('summaryTable keeps two profiles of one shell in separate columns', () => {
  const lines = summaryTable([
    makeRow({ label: 'a', frames: { medianMs: 10 } }),
    makeRow({ label: 'b', profile: 'low-end', frames: { medianMs: 30 } }),
    makeRow({ label: 'c', frames: { medianMs: 12 } }),
  ]);
  assert.equal(
    lines[0],
    '| Measure | Electron, unconstrained (2 runs) | Electron, low-end (1 runs) |',
  );
  assert.deepEqual(lineOf(lines, frameMedianLabel()), [
    `| ${frameMedianLabel()} | 11.00 (10.00 to 12.00) | 30.00 (30.00 to 30.00) |`,
  ]);
});

test('summaryTable states the CPU time a frame of the process tree at two decimals', () => {
  const label = measureLabel({ cpuMsPerFrame: 4321.25 }, 4321.25);
  const lines = summaryTable([
    makeRow({ label: 'a', cpuMsPerFrame: 9 }),
    makeRow({ label: 'b', cpuMsPerFrame: 10 }),
  ]);
  assert.deepEqual(lineOf(lines, label), [`| ${label} | 9.50 (9.00 to 10.00) |`]);
});

test('summaryTable has one line per measure when every column gives every measure', () => {
  const lines = summaryTable([
    makeRow({ label: 'a', pageThreadPercent: 12 }),
    makeRow({ label: 'b', shell: 'tauri', pageThreadPercent: 8 }),
  ]);
  assert.equal(lines.length, 2 + MEASURES.length);
});

test('summaryTable leaves out a measure no column gives', () => {
  const lines = summaryTable([makeRow({ label: 'a' }), makeRow({ label: 'b', shell: 'tauri' })]);
  assert.deepEqual(lineOf(lines, pageThreadLabel()), []);
  assert.equal(lineOf(lines, frameMedianLabel()).length, 1);
  assert.equal(lines.length, 2 + MEASURES.length - 1);
});

test('summaryTable leaves out committed memory when every row has it null', () => {
  const lines = summaryTable([
    makeRow({ label: 'a', commitBytes: null, pageThreadPercent: 3 }),
    makeRow({ label: 'b', shell: 'tauri', commitBytes: null, pageThreadPercent: 4 }),
  ]);
  const committed = measureLabel({ commitBytes: 7 * MIB }, 7);
  assert.deepEqual(lineOf(lines, committed), []);
  assert.equal(lines.length, 2 + MEASURES.length - 1);
});

test('summaryTable prints not read for a column missing a measure another column has', () => {
  const lines = summaryTable([
    makeRow({ label: 'a', pageThreadPercent: 12 }),
    makeRow({ label: 'b', shell: 'tauri' }),
  ]);
  assert.deepEqual(lineOf(lines, pageThreadLabel()), [
    `| ${pageThreadLabel()} | 12.0 (12.0 to 12.0) | not read |`,
  ]);
});

test('FIRST_MEASURES are the last four measures', () => {
  assert.equal(FIRST_MEASURES.length, 4);
  assert.deepEqual(FIRST_MEASURES, MEASURES.slice(-4));
});

test('summaryTable of the first starts reads only the first starts, over the first measures', () => {
  const rows = [
    makeRow({ label: 'r', shell: 'tauri', profile: 'low-end', startToFirstFrameMs: 9000 }),
    makeRow({
      label: 'f1',
      shell: 'tauri',
      profile: 'low-end',
      purpose: 'first',
      startToFirstFrameMs: 1000,
    }),
    makeRow({
      label: 'f2',
      shell: 'tauri',
      profile: 'low-end',
      purpose: 'first',
      startToFirstFrameMs: 3000,
    }),
  ];
  const lines = summaryTable(rows, 'first', FIRST_MEASURES);
  assert.equal(lines[0], '| Measure | Tauri, low-end (2 runs) |');
  assert.equal(lines.length, 2 + 4);
  assert.deepEqual(
    lines.slice(2).map((l) => l.split(' | ')[0].slice(2)),
    FIRST_MEASURES.map(([label]) => label),
  );
  const start = measureLabel({ startToFirstFrameMs: 4321.25 }, 4321.25);
  assert.deepEqual(lineOf(lines, start), [`| ${start} | 2000 (1000 to 3000) |`]);
});

// ---------------------------------------------------------------- runTable

test('runTable has a line per usable run or first start in input order', () => {
  const lines = runTable([
    makeRow({ label: 'first-1', purpose: 'first' }),
    makeRow({ label: 'broken', error: 'gone' }),
    makeRow({ label: 'tauri-low', shell: 'tauri', profile: 'low-end' }),
    makeRow({ label: 'warm', purpose: 'warmup' }),
    makeRow({ label: 'disturbed', disturbed: true }),
    makeRow({ label: 'probe', purpose: 'probe' }),
    makeRow({ label: 'hidden', page: { visibility: 'hidden' } }),
    makeRow({ label: 'run-3' }),
  ]);
  assert.deepEqual(firstColumn(lines), ['first-1', 'tauri-low', 'run-3']);
});

test('runTable prints one row with its figures at their decimals', () => {
  const lines = runTable([makeRow({ label: 'electron-first-unconstrained-1', purpose: 'first' })]);
  // 100, 200, 300 MiB of memory, committed and peak
  assert.equal(
    lines[2],
    '| electron-first-unconstrained-1 | 16.50 | 20.25 | 41.0 | 1 | 55.5 | 100 | 200 | 300 | 500 | 700 | 250 |',
  );
});

test('runTable prints not read for a row with no committed memory', () => {
  const lines = runTable([makeRow({ label: 'tauri-1', shell: 'tauri', commitBytes: null })]);
  assert.equal(
    lines[2],
    '| tauri-1 | 16.50 | 20.25 | 41.0 | 1 | 55.5 | 100 | not read | 300 | 500 | 700 | 250 |',
  );
});

// ---------------------------------------------------------------- backendTable

test('backendTable lists each cell once with the distinct values its run rows read', () => {
  const gpu = {
    browser: 'Chrome/130',
    featureStatus: { gpu_compositing: 'enabled', rasterization: 'enabled' },
  };
  const lines = backendTable([
    makeRow({ label: 'f', purpose: 'first', page: { renderer: 'C' } }),
    makeRow({
      label: 'a',
      page: { renderer: 'A' },
      gpu,
      overlayModuleIn: 'none',
      windowClasses: ['W1', 'W2'],
    }),
    makeRow({ label: 'b', page: { renderer: 'B' }, overlayModuleIn: 'none' }),
    makeRow({
      label: 'c',
      page: { renderer: 'A' },
      gpu,
      overlayModuleIn: 'none',
      windowClasses: ['W1', 'W2'],
    }),
  ]);
  assert.equal(lines.length, 2 + 1);
  assert.equal(
    lines[2],
    '| Electron, unconstrained | Chrome/130; not read | A; B | enabled; not read | enabled; not read | none | W1, W2; not read |',
  );
});

test('backendTable reads the sorted classes of the visible windows when a row has no window classes', () => {
  const lines = backendTable([
    makeRow({
      windows: [
        { class: 'Zed', visible: true },
        { class: 'Hidden', visible: false },
        { class: 'Alpha', visible: true },
      ],
    }),
  ]);
  assert.equal(lines[2].endsWith('| Alpha, Zed |'), true, lines[2]);
});

test('backendTable prefers the row window classes over its windows', () => {
  const lines = backendTable([
    makeRow({ windowClasses: ['W9'], windows: [{ class: 'Alpha', visible: true }] }),
  ]);
  assert.equal(lines[2].endsWith('| W9 |'), true, lines[2]);
});

test('backendTable gives a line per cell, each profile apart', () => {
  const lines = backendTable([
    makeRow({ label: 'a' }),
    makeRow({ label: 'b', shell: 'tauri', profile: 'low-end' }),
    makeRow({ label: 'c', profile: 'low-end', error: 'gone' }),
  ]);
  assert.deepEqual(firstColumn(lines), ['Electron, unconstrained', 'Tauri, low-end']);
});

// ---------------------------------------------------------------- flowTable

test('flowTable counts each flow over the usable run and first starts of each shell', () => {
  const lines = flowTable([
    makeRow({ label: 'a', purpose: 'first' }),
    makeRow({ label: 'b', identity: 'id-b', exitedByItself: true }),
    makeRow({
      label: 'c',
      profile: 'low-end',
      tilesSeen: ['5,5', '5,5'],
      menuShownBefore: true,
      menuClosesOnEscape: false,
      playerOnlineAtEnd: false,
      exitedByItself: false,
    }),
    makeRow({ label: 'd', error: 'gone', identity: 'id-c' }),
    makeRow({ label: 'w', purpose: 'warmup', identity: 'id-w', playerOnlineAtEnd: false }),
    makeRow({ label: 't', shell: 'tauri', purpose: 'first', identity: 'id-t' }),
  ]);
  // electron counted: a, b, c. moved, menu opens, menu closes, online: a and b. identities id-a,
  // id-b. exited by itself: b alone
  assert.deepEqual(lines.slice(2), [
    '| Electron | 3 of 3 | 2 of 3 | 2 of 3 | 2 of 3 | 2 of 3 | 2 | 1 of 3 |',
    '| Tauri | 1 of 1 | 1 of 1 | 1 of 1 | 1 of 1 | 1 of 1 | 1 | not read |',
  ]);
});

test('flowTable leaves out disturbed rows from the counts', () => {
  const lines = flowTable([
    makeRow({ label: 'a', shell: 'tauri', playerOnlineAtEnd: false }),
    makeRow({ label: 'b', shell: 'tauri', disturbed: true }),
  ]);
  assert.deepEqual(lines.slice(2), [
    '| Tauri | 1 of 1 | 1 of 1 | 1 of 1 | 1 of 1 | 0 of 1 | 1 | not read |',
  ]);
});

// ---------------------------------------------------------------- attemptsTable

test('attemptsTable counts the starts made, counted, failed and set aside of each cell', () => {
  const lines = attemptsTable([
    makeRow({ label: 'ok' }),
    makeRow({ label: 'first', purpose: 'first' }),
    makeRow({ label: 'broken', error: 'gone' }),
    makeRow({ label: 'capped', shell: 'tauri', profile: 'low-end', capsApplied: false }),
    makeRow({ label: 'busy', disturbed: true }),
    makeRow({ label: 'warm', purpose: 'warmup' }),
    makeRow({ label: 'probe', purpose: 'probe', error: 'gone' }),
  ]);
  assert.deepEqual(lines.slice(2), [
    '| Electron, unconstrained | 3 | 1 | 1 | 1 |',
    '| Electron, unconstrained, first start | 1 | 1 | 0 | 0 |',
    '| Tauri, low-end | 1 | 0 | 0 | 1 |',
  ]);
});

test('attemptsTable counts a failed start that was also disturbed once, as failed', () => {
  const lines = attemptsTable([makeRow({ error: 'gone', disturbed: true })]);
  assert.deepEqual(lines.slice(2), ['| Electron, unconstrained | 1 | 0 | 1 | 0 |']);
});

test('attemptsTable keeps a variant apart under its own heading', () => {
  const lines = attemptsTable([
    makeRow({ label: 'a' }),
    makeRow({ label: 'b', variant: 'low-power-gpu' }),
  ]);
  assert.deepEqual(lines.slice(2), [
    '| Electron, unconstrained | 1 | 1 | 0 | 0 |',
    '| Electron (low-power-gpu), unconstrained | 1 | 1 | 0 | 0 |',
  ]);
});

// ---------------------------------------------------------------- sizeTable

test('sizeTable prints a line per size with bytes and MiB at one decimal', () => {
  const lines = sizeTable([
    { label: 'electron app', files: 3, bytes: 1.5 * MIB, compressedBytes: 0.5 * MIB },
  ]);
  assert.equal(lines.length, 3);
  assert.equal(lines[2], '| electron app | 3 | 1572864 | 1.5 | 524288 | 0.5 |');
});

test('sizeTable prints not read in both compressed columns when compression was not read', () => {
  const lines = sizeTable([{ label: 'tauri app', files: 1, bytes: MIB, compressedBytes: null }]);
  assert.equal(lines[2], '| tauri app | 1 | 1048576 | 1.0 | not read | not read |');
});

// ---------------------------------------------------------------- tables

test('tables of size rows gives the size table alone', () => {
  const rows = [
    { label: 'electron app', files: 3, bytes: 3 * MIB, compressedBytes: MIB },
    { label: 'tauri app', files: 1, bytes: MIB, compressedBytes: null },
  ];
  assert.deepEqual(tables(rows), { sizes: sizeTable(rows) });
});

test('tables of comparison rows with no usable first start leaves the first table out', () => {
  const rows = [makeRow({ label: 'f', purpose: 'first', error: 'gone' }), makeRow({ label: 'a' })];
  const all = tables(rows);
  assert.deepEqual(Object.keys(all), ['summary', 'runs', 'backend', 'flows', 'attempts']);
  assert.deepEqual(all.summary, summaryTable(rows));
  assert.deepEqual(all.runs, runTable(rows));
  assert.deepEqual(all.backend, backendTable(rows));
  assert.deepEqual(all.flows, flowTable(rows));
  assert.deepEqual(all.attempts, attemptsTable(rows));
});

test('tables of comparison rows with a usable first start adds the first table', () => {
  const rows = [makeRow({ label: 'f', purpose: 'first' }), makeRow({ label: 'a' })];
  const all = tables(rows);
  assert.deepEqual(Object.keys(all), ['summary', 'first', 'runs', 'backend', 'flows', 'attempts']);
  assert.deepEqual(all.first, summaryTable(rows, 'first', FIRST_MEASURES));
});

test('tables treats a set holding one shell row as comparison rows', () => {
  const rows = [{ label: 'electron app', files: 1, bytes: MIB, compressedBytes: null }, makeRow()];
  assert.equal(Object.hasOwn(tables(rows), 'sizes'), false);
});

// ---------------------------------------------------------------- missingCells

const allFour = () => [
  makeRow({ label: 'a' }),
  makeRow({ label: 'b', profile: 'low-end' }),
  makeRow({ label: 'c', shell: 'tauri' }),
  makeRow({ label: 'd', shell: 'tauri', profile: 'low-end' }),
];

test('missingCells is empty when every shell has a counted run under every profile', () => {
  assert.deepEqual(missingCells(allFour()), []);
});

test('missingCells names every cell of an empty set in order', () => {
  assert.deepEqual(missingCells([]), [
    'Electron, unconstrained',
    'Electron, low-end',
    'Tauri, unconstrained',
    'Tauri, low-end',
  ]);
});

test('missingCells names a cell held only by another variant, a first start or an uncounted row', () => {
  const [a, b, c] = allFour();
  assert.deepEqual(
    missingCells([a, b, c, makeRow({ shell: 'tauri', profile: 'low-end', variant: 'vulkan' })]),
    ['Tauri, low-end'],
  );
  assert.deepEqual(
    missingCells([a, b, c, makeRow({ shell: 'tauri', profile: 'low-end', purpose: 'first' })]),
    ['Tauri, low-end'],
  );
  assert.deepEqual(
    missingCells([a, b, c, makeRow({ shell: 'tauri', profile: 'low-end', disturbed: true })]),
    ['Tauri, low-end'],
  );
});

// ---------------------------------------------------------------- checkDocument

const TABLES = { one: ['| x |', '| y |'], two: ['| p |', '| q |', '| r |'] };

test('checkDocument finds tables whose lines stand together in order, trimmed', () => {
  const text = ['# Record', '', '  | x |', '| y |  ', '', 'text', '| p |', '| q |', '| r |'].join(
    '\n',
  );
  assert.deepEqual(checkDocument(text, TABLES), { present: 5, missing: [] });
});

test('checkDocument misses a table whose lines are scattered', () => {
  const text = ['| x |', '', '| y |', '| p |', '| q |', '| r |'].join('\n');
  assert.deepEqual(checkDocument(text, TABLES), { present: 3, missing: ['one'] });
});

test('checkDocument misses a table whose lines are out of order', () => {
  const text = ['| x |', '| y |', '| q |', '| p |', '| r |'].join('\n');
  assert.deepEqual(checkDocument(text, TABLES), { present: 2, missing: ['two'] });
});

test('checkDocument misses a table with one line changed', () => {
  const text = ['| x |', '| y |', '| p |', '| q2 |', '| r |'].join('\n');
  assert.deepEqual(checkDocument(text, TABLES), { present: 2, missing: ['two'] });
});

// ---------------------------------------------------------------- slim

test('slim keeps the figures, the variant, purpose and Steam fact, and the error', () => {
  const row = makeRow({
    label: 'electron-low-power-gpu-low-end-2',
    variant: 'low-power-gpu',
    purpose: 'first',
    steamSignedIn: true,
    error: 'gone',
  });
  const kept = slim(row);
  assert.equal(kept.label, 'electron-low-power-gpu-low-end-2');
  assert.equal(kept.variant, 'low-power-gpu');
  assert.equal(kept.purpose, 'first');
  assert.equal(kept.steamSignedIn, true);
  assert.equal(kept.error, 'gone');
  assert.deepEqual(kept.frames, row.frames);
  assert.equal(kept.cpuMsPerFrame, 9.25);
  assert.equal(kept.cpuPercentOfOneProcessor, 55.5);
  assert.equal(kept.memoryBytes, 100 * MIB);
  assert.equal(kept.startToFirstFrameMs, 1200);
});

test('slim drops the machine system and GPUs, Steam, windows, handles and unknown fields', () => {
  const kept = slim(
    makeRow({
      machine: {
        cpu: 'Some CPU',
        logicalProcessors: 8,
        memoryBytes: 16 * 1024 * MIB,
        os: 'Linux version 6 (someone@host)',
        gpus: ['GPU'],
      },
      steam: { running: true, path: 'C:\\Steam' },
      windows: [{ handle: 99, class: 'W1', visible: true, title: 'Monster Realm' }],
      charactersAtStart: 3,
      gameWindowHandle: 1234,
      somethingNew: 'C:\\Users\\someone',
    }),
  );
  assert.deepEqual(kept.machine, {
    cpu: 'Some CPU',
    logicalProcessors: 8,
    memoryBytes: 16 * 1024 * MIB,
  });
  for (const name of [
    'steam',
    'windows',
    'charactersAtStart',
    'gameWindowHandle',
    'somethingNew',
  ]) {
    assert.equal(Object.hasOwn(kept, name), false, name);
  }
  assert.deepEqual(kept.windowClasses, ['W1']);
});

test('slim drops the GPU command line', () => {
  const kept = slim(
    makeRow({
      gpu: {
        browser: 'Chrome/130',
        devices: [],
        featureStatus: { rasterization: 'enabled' },
        commandLine: 'C:\\Users\\someone\\electron.exe --type=gpu',
      },
    }),
  );
  assert.equal(kept.gpu.commandLine, undefined);
  assert.equal(kept.gpu.browser, 'Chrome/130');
});

test('slim reduces each process to the first word of its name, its role and memory', () => {
  const kept = slim(
    makeRow({
      processes: [
        {
          pid: 4242,
          name: 'electron --type=gpu-process',
          role: 'gpu-process',
          memoryBytes: 5 * MIB,
          workingSetBytes: 9 * MIB,
          commitBytes: 7 * MIB,
        },
        { pid: 17, name: 'monster-realm-desktop', role: 'main', memoryBytes: 3 * MIB },
      ],
    }),
  );
  assert.deepEqual(kept.processes, [
    { name: 'electron', role: 'gpu-process', memoryBytes: 5 * MIB },
    { name: 'monster-realm-desktop', role: 'main', memoryBytes: 3 * MIB },
  ]);
});
