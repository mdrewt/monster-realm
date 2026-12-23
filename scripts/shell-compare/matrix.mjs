// The run plan of the comparison: every cell (a shell under a profile, with the browser
// arguments of a backend where one is measured) started `--runs` times, the cells taken in turn
// so that whatever drifts on the machine drifts under each alike. Each start is its own
// `measure.mjs` process with its own row in `<out>/rows.jsonl`. A start refused because the desk
// is in use leaves a row holding that error and is tried again later.
//
//   node matrix.mjs --out <dir> --electron <app> [--electron-arg <dir>] --tauri <app> \
//     [--runs 5] [--profiles unconstrained,low-end] [--cell electron:vulkan=--use-angle=vulkan]

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const MEASURE = fileURLToPath(new URL('./measure.mjs', import.meta.url));

/**
 * The starts of a plan, in order: one first start per shell on a fresh profile directory (the
 * address typed), then `runs` rounds over every cell with the address taken from the launcher's
 * list. `extraCells` are `{ shell, name, profile, browserArgs }`: a shell under other browser
 * arguments, under the one profile it names or under each.
 */
export function planStarts({ shells, profiles, runs, extraCells = [] }) {
  const cells = [];
  for (const profile of profiles) {
    for (const shell of shells) cells.push({ shell, profile, variant: 'default', browserArgs: [] });
    for (const extra of extraCells) {
      if (extra.profile !== undefined && extra.profile !== profile) continue;
      cells.push({
        shell: extra.shell,
        profile,
        variant: extra.name,
        browserArgs: extra.browserArgs,
      });
    }
  }
  const starts = shells.map((shell) => ({
    label: `${shell}-first`,
    shell,
    profile: 'unconstrained',
    variant: 'default',
    browserArgs: [],
    first: true,
  }));
  for (let run = 1; run <= runs; run++) {
    // Each round turns the order by one, so no cell is always first after a pause.
    const turned = cells.map((_cell, index) => cells[(index + run - 1) % cells.length]);
    for (const cell of turned) {
      starts.push({
        label: `${cell.shell}-${cell.variant}-${cell.profile}-${run}`,
        ...cell,
        first: false,
      });
    }
  }
  return starts;
}

/** A row the comparison counts: the start finished and nobody used the desk during it. */
export const usable = (row) => row.error === undefined && row.disturbed !== true;

/** `shell:name=arg arg` or `shell:name@profile=arg arg` as an extra cell. */
export function parseCell(text) {
  const match = /^(electron|tauri):([a-z0-9-]+)(?:@([a-z0-9-]+))?=(.+)$/.exec(text);
  if (match === null)
    throw new Error(`not a cell: ${JSON.stringify(text)} (shell:name[@profile]=arguments)`);
  return {
    shell: match[1],
    name: match[2],
    // `@profile` keeps the cell to that profile; without it the cell runs under each.
    profile: match[3],
    browserArgs: match[4].split(' ').filter(Boolean),
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const { values: options } = parseArgs({
    options: {
      out: { type: 'string' },
      electron: { type: 'string' },
      'electron-arg': { type: 'string', multiple: true, default: [] },
      tauri: { type: 'string' },
      runs: { type: 'string', default: '5' },
      profiles: { type: 'string', default: 'unconstrained,low-end' },
      cell: { type: 'string', multiple: true, default: [] },
      seconds: { type: 'string', default: '60' },
      server: { type: 'string', default: 'ws://127.0.0.1:3961' },
      database: { type: 'string', default: 'mr-shell-compare' },
      'desk-wait-minutes': { type: 'string', default: '30' },
    },
  });
  if (options.out === undefined) throw new Error('--out is required');
  const apps = { electron: options.electron, tauri: options.tauri };
  const shells = Object.keys(apps).filter((shell) => apps[shell] !== undefined);
  const starts = planStarts({
    shells,
    profiles: options.profiles.split(','),
    runs: Number(options.runs),
    extraCells: options.cell.map(parseCell),
  });
  const rowsFile = join(options.out, 'rows.jsonl');
  const done = () =>
    existsSync(rowsFile)
      ? readFileSync(rowsFile, 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line))
      : [];
  for (const start of starts) {
    // A plan stopped part-way picks up where it stopped.
    if (done().some((row) => row.label === start.label && usable(row))) continue;
    const args = [
      MEASURE,
      '--shell',
      start.shell,
      '--exe',
      apps[start.shell],
      ...(start.shell === 'electron'
        ? options['electron-arg'].flatMap((arg) => ['--arg', arg])
        : []),
      ...start.browserArgs.flatMap((arg) => ['--browser-arg', arg]),
      '--profile',
      start.profile,
      '--data-dir',
      // One profile directory per shell, so every later start finds the stored address.
      join(options.out, 'profiles', start.shell),
      ...(start.first ? [] : ['--stored-address']),
      '--seconds',
      options.seconds,
      '--server',
      options.server,
      '--database',
      options.database,
      '--label',
      start.label,
      '--out',
      rowsFile,
      '--shots',
      join(options.out, 'shots'),
    ];
    const giveUpAt = Date.now() + 60_000 * Number(options['desk-wait-minutes']);
    for (;;) {
      const before = done().length;
      const result = spawnSync(process.execPath, args, { stdio: 'inherit' });
      const rows = done();
      const row = rows.length > before ? rows[rows.length - 1] : undefined;
      if (result.status === 0 && row?.disturbed !== true) break;
      const deskTaken = row?.disturbed === true || row?.error?.startsWith('the desk is in use');
      if (deskTaken && Date.now() < giveUpAt) {
        await new Promise((resolve) => setTimeout(resolve, 30_000));
        continue;
      }
      console.error(`${start.label}: ${row?.error ?? `measure.mjs exited with ${result.status}`}`);
      process.exitCode = 1;
      break;
    }
    if (process.exitCode === 1) break;
  }
}
