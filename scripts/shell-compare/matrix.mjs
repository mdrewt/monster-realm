// The run plan of the comparison: every cell (a shell under a profile, with the browser
// arguments of a backend where one is measured) started `--runs` times, the cells taken in turn
// so that whatever drifts on the machine drifts under each alike; before them a warm-up start of
// each shell (not counted) and `--first-runs` first starts of each shell under each profile, each
// on an empty profile directory. Each start is its own `measure.mjs` process with its own row in
// `<out>/rows.jsonl`. A start refused because the desk is in use leaves a row holding that error
// and is tried again later.
//
//   node matrix.mjs --out <dir> --electron <app> [--electron-arg <dir>] --tauri <app> \
//     [--runs 5] [--first-runs 3] [--profiles unconstrained,low-end] \
//     [--cell electron:vulkan=--use-angle=vulkan]

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { usable } from './record.mjs';

const MEASURE = fileURLToPath(new URL('./measure.mjs', import.meta.url));
// The longest a start may take before it is stopped: its walk, its waits and its flows.
const START_TIMEOUT_MS = 6 * 60_000;

/**
 * The starts of a plan, in order. Each is `{ label, shell, profile, variant, browserArgs,
 * purpose, dataDir, storedAddress, short }`:
 *
 * - a `warmup` of each shell under each of its argument sets: it leaves the address in that
 *   set's profile directory (`dataDir`, one per shell and argument set, so no set starts on
 *   another's caches) and takes the server's first join, which no counted start then pays;
 * - `firstRuns` `first` starts of each shell under each profile, each on a directory of its own
 *   with the address typed, the shells taking turns to go first;
 * - `runs` rounds of `run` starts over every cell, the address taken from the launcher's list.
 *
 * `extraCells` are `{ shell, name, profile, browserArgs }`: a shell under other browser
 * arguments, under the one profile it names or under each. `short` starts walk for ten seconds.
 */
export function planStarts({ shells, profiles, runs, firstRuns = 1, extraCells = [] }) {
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
  const starts = [];
  const warmed = new Set();
  for (const cell of cells) {
    const dataDir = `${cell.shell}-${cell.variant}`;
    if (warmed.has(dataDir)) continue;
    warmed.add(dataDir);
    starts.push({
      ...cell,
      label: `${dataDir}-warmup`,
      profile: 'unconstrained',
      purpose: 'warmup',
      dataDir,
      storedAddress: false,
      short: true,
    });
  }
  for (let run = 1; run <= firstRuns; run++) {
    for (const profile of profiles) {
      for (let turn = 0; turn < shells.length; turn++) {
        const shell = shells[(turn + run - 1) % shells.length];
        const label = `${shell}-first-${profile}-${run}`;
        starts.push({
          label,
          shell,
          profile,
          variant: 'default',
          browserArgs: [],
          purpose: 'first',
          dataDir: label,
          storedAddress: false,
          short: true,
        });
      }
    }
  }
  for (let run = 1; run <= runs; run++) {
    // Each round turns the order by one, so no cell is always first after a pause.
    const turned = cells.map((_cell, index) => cells[(index + run - 1) % cells.length]);
    for (const cell of turned) {
      starts.push({
        ...cell,
        label: `${cell.shell}-${cell.variant}-${cell.profile}-${run}`,
        purpose: 'run',
        dataDir: `${cell.shell}-${cell.variant}`,
        storedAddress: true,
        short: false,
      });
    }
  }
  return starts;
}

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
      'first-runs': { type: 'string', default: '3' },
      profiles: { type: 'string', default: 'unconstrained,low-end' },
      cell: { type: 'string', multiple: true, default: [] },
      seconds: { type: 'string', default: '60' },
      server: { type: 'string', default: 'ws://127.0.0.1:3961' },
      database: { type: 'string', default: 'mr-shell-compare' },
      'desk-wait-minutes': { type: 'string', default: '30' },
      'desk-idle-seconds': { type: 'string', default: '90' },
    },
  });
  if (options.out === undefined) throw new Error('--out is required');
  const apps = { electron: options.electron, tauri: options.tauri };
  const shells = Object.keys(apps).filter((shell) => apps[shell] !== undefined);
  const starts = planStarts({
    shells,
    profiles: options.profiles.split(','),
    runs: Number(options.runs),
    firstRuns: Number(options['first-runs']),
    extraCells: options.cell.map(parseCell),
  });
  const rowsFile = join(options.out, 'rows.jsonl');
  // The rows written so far. A start stopped mid-write leaves a torn last line, which is no row.
  const done = () =>
    existsSync(rowsFile)
      ? readFileSync(rowsFile, 'utf8')
          .split('\n')
          .filter(Boolean)
          .flatMap((line) => {
            try {
              return [JSON.parse(line)];
            } catch {
              return [];
            }
          })
      : [];
  let failedInARow = 0;
  // How long the desk must be still before a start: long before the first and after any start a
  // person at the desk stopped, short while one start follows another untouched.
  let deskIdleSeconds = options['desk-idle-seconds'];
  for (const start of starts) {
    // A plan stopped part-way picks up where it stopped.
    if (done().some((row) => row.label === start.label && usable(row))) continue;
    const args = [
      MEASURE,
      '--shell',
      start.shell,
      '--exe',
      apps[start.shell],
      ...(start.shell === 'electron' ? options['electron-arg'].map((arg) => `--arg=${arg}`) : []),
      // As one word each: an argument that begins with a dash is not taken as a value otherwise.
      ...start.browserArgs.map((arg) => `--browser-arg=${arg}`),
      '--profile',
      start.profile,
      '--variant',
      start.variant,
      '--purpose',
      start.purpose,
      '--data-dir',
      join(options.out, 'profiles', start.dataDir),
      ...(start.storedAddress ? ['--stored-address'] : []),
      '--seconds',
      start.short ? '10' : options.seconds,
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
      const result = spawnSync(
        process.execPath,
        [...args, '--desk-idle-seconds', deskIdleSeconds],
        {
          stdio: 'inherit',
          timeout: START_TIMEOUT_MS,
        },
      );
      const rows = done();
      const row = rows.length > before ? rows[rows.length - 1] : undefined;
      if (result.status === 0 && row !== undefined && usable(row)) {
        failedInARow = 0;
        deskIdleSeconds = '5';
        break;
      }
      deskIdleSeconds = options['desk-idle-seconds'];
      const deskTaken = row?.disturbed === true || row?.error?.startsWith('the desk is in use');
      if (deskTaken && Date.now() < giveUpAt) {
        await new Promise((resolve) => setTimeout(resolve, 30_000));
        continue;
      }
      console.error(
        `${start.label}: ${row?.error ?? (row === undefined ? `measure.mjs exited with ${result.status}` : 'the row is not one the comparison counts')}`,
      );
      process.exitCode = 1;
      failedInARow++;
      break;
    }
    // One start failing leaves the others to run; three in a row is the machine, not a start.
    if (failedInARow >= 3) break;
  }
}
