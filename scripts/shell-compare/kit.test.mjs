import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import zlib from 'node:zlib';
import { parseCell, planStarts } from './matrix.mjs';
import { bindingDirectory, packageElectron } from './package-electron.mjs';
import { pageOrigins } from './page.mjs';
import { capsHeld, scopeProperties } from './platform-linux.mjs';
import { jobCaps, quoteArg } from './platform-win.mjs';
import { decodePng, pictureDifference } from './png.mjs';
import { PROFILES } from './profiles.mjs';
import { compressedBytes, filesUnder, measurePath } from './sizes.mjs';

const scratch = (name) => fs.mkdtempSync(path.join(os.tmpdir(), `${name}-`));

/** Write `content` at `parts` under `root`, making the directories on the way. */
function put(root, parts, content) {
  const file = path.join(root, ...parts);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
}

// ---------------------------------------------------------------- matrix.mjs

const cellKey = (start) => `${start.shell}|${start.variant}|${start.profile}`;
const TWO_BY_TWO = { shells: ['electron', 'tauri'], profiles: ['unconstrained', 'low-end'] };

test('planStarts begins with one warm-up per shell and argument set, uncapped and short', () => {
  const starts = planStarts({
    ...TWO_BY_TWO,
    runs: 1,
    extraCells: [
      {
        shell: 'electron',
        name: 'vulkan',
        profile: undefined,
        browserArgs: ['--use-angle=vulkan'],
      },
    ],
  });
  assert.deepEqual(starts.slice(0, 3), [
    {
      label: 'electron-default-warmup',
      shell: 'electron',
      profile: 'unconstrained',
      variant: 'default',
      browserArgs: [],
      purpose: 'warmup',
      dataDir: 'electron-default',
      storedAddress: false,
      short: true,
    },
    {
      label: 'tauri-default-warmup',
      shell: 'tauri',
      profile: 'unconstrained',
      variant: 'default',
      browserArgs: [],
      purpose: 'warmup',
      dataDir: 'tauri-default',
      storedAddress: false,
      short: true,
    },
    {
      label: 'electron-vulkan-warmup',
      shell: 'electron',
      profile: 'unconstrained',
      variant: 'vulkan',
      browserArgs: ['--use-angle=vulkan'],
      purpose: 'warmup',
      dataDir: 'electron-vulkan',
      storedAddress: false,
      short: true,
    },
  ]);
  assert.equal(starts.filter((s) => s.purpose === 'warmup').length, 3);
});

test('planStarts takes first starts per round, profile and shell, the shells turning each round', () => {
  const starts = planStarts({ ...TWO_BY_TWO, runs: 0, firstRuns: 2 });
  const firsts = starts.slice(2);
  assert.deepEqual(
    firsts.map((s) => s.label),
    [
      'electron-first-unconstrained-1',
      'tauri-first-unconstrained-1',
      'electron-first-low-end-1',
      'tauri-first-low-end-1',
      'tauri-first-unconstrained-2',
      'electron-first-unconstrained-2',
      'tauri-first-low-end-2',
      'electron-first-low-end-2',
    ],
  );
});

test('planStarts gives each first start its own directory, a typed address and a short walk', () => {
  const starts = planStarts({ ...TWO_BY_TWO, runs: 0, firstRuns: 1 });
  assert.deepEqual(starts[4], {
    label: 'electron-first-low-end-1',
    shell: 'electron',
    profile: 'low-end',
    variant: 'default',
    browserArgs: [],
    purpose: 'first',
    dataDir: 'electron-first-low-end-1',
    storedAddress: false,
    short: true,
  });
  for (const start of starts.slice(2)) {
    assert.equal(start.purpose, 'first');
    assert.equal(start.dataDir, start.label);
    assert.equal(start.storedAddress, false);
    assert.equal(start.short, true);
  }
});

test('planStarts takes one round of first starts by default', () => {
  const starts = planStarts({ shells: ['tauri'], profiles: ['unconstrained'], runs: 0 });
  assert.deepEqual(
    starts.map((s) => s.label),
    ['tauri-default-warmup', 'tauri-first-unconstrained-1'],
  );
});

test('planStarts orders warm-ups, first starts, then runs with the cells turned by one each round', () => {
  const starts = planStarts({ ...TWO_BY_TWO, runs: 2 });
  assert.deepEqual(
    starts.map((s) => s.label),
    [
      'electron-default-warmup',
      'tauri-default-warmup',
      'electron-first-unconstrained-1',
      'tauri-first-unconstrained-1',
      'electron-first-low-end-1',
      'tauri-first-low-end-1',
      'electron-default-unconstrained-1',
      'tauri-default-unconstrained-1',
      'electron-default-low-end-1',
      'tauri-default-low-end-1',
      'tauri-default-unconstrained-2',
      'electron-default-low-end-2',
      'tauri-default-low-end-2',
      'electron-default-unconstrained-2',
    ],
  );
});

test('planStarts runs each counted start on its argument set directory with the stored address', () => {
  const starts = planStarts({ ...TWO_BY_TWO, runs: 1 });
  assert.deepEqual(starts[8], {
    label: 'electron-default-low-end-1',
    shell: 'electron',
    profile: 'low-end',
    variant: 'default',
    browserArgs: [],
    purpose: 'run',
    dataDir: 'electron-default',
    storedAddress: true,
    short: false,
  });
  for (const start of starts.slice(6)) {
    assert.equal(start.purpose, 'run');
    assert.equal(start.dataDir, `${start.shell}-${start.variant}`);
    assert.equal(start.storedAddress, true);
    assert.equal(start.short, false);
  }
});

test('planStarts holds every cell exactly once in every round, extra cells included', () => {
  const runs = 9;
  const starts = planStarts({
    ...TWO_BY_TWO,
    runs,
    extraCells: [
      {
        shell: 'electron',
        name: 'vulkan',
        profile: undefined,
        browserArgs: ['--use-angle=vulkan'],
      },
      { shell: 'tauri', name: 'igpu', profile: 'low-end', browserArgs: ['--a'] },
    ],
  });
  // per profile: 2 default cells + vulkan; low-end also igpu -> 3 + 4 = 7 cells
  const expected = [
    'electron|default|unconstrained',
    'tauri|default|unconstrained',
    'electron|vulkan|unconstrained',
    'electron|default|low-end',
    'tauri|default|low-end',
    'electron|vulkan|low-end',
    'tauri|igpu|low-end',
  ].sort();
  // 4 warm-ups (electron-default, tauri-default, electron-vulkan, tauri-igpu), 2 x 2 first starts
  const before = 4 + 4;
  assert.equal(starts.length, before + runs * 7);
  for (let run = 1; run <= runs; run++) {
    const round = starts.slice(before + (run - 1) * 7, before + run * 7);
    assert.deepEqual(round.map(cellKey).sort(), expected);
    for (const start of round) {
      assert.equal(start.label, `${start.shell}-${start.variant}-${start.profile}-${run}`);
      assert.equal(start.purpose, 'run');
    }
  }
});

test('planStarts starts round r at cell index r - 1', () => {
  const starts = planStarts({
    ...TWO_BY_TWO,
    runs: 3,
    extraCells: [{ shell: 'electron', name: 'vulkan', profile: undefined, browserArgs: [] }],
  });
  // cells: e-def-unc, t-def-unc, e-vulkan-unc, e-def-low, t-def-low, e-vulkan-low (6)
  // before them: 3 warm-ups and 4 first starts
  const before = 7;
  assert.equal(starts[before].label, 'electron-default-unconstrained-1');
  assert.equal(starts[before + 6].label, 'tauri-default-unconstrained-2');
  assert.equal(starts[before + 12].label, 'electron-vulkan-unconstrained-3');
  assert.equal(starts[before + 17].label, 'tauri-default-unconstrained-3');
});

test('planStarts gives every start a unique label', () => {
  const starts = planStarts({
    ...TWO_BY_TWO,
    runs: 5,
    firstRuns: 3,
    extraCells: [
      { shell: 'electron', name: 'vulkan', profile: undefined, browserArgs: [] },
      { shell: 'tauri', name: 'igpu', profile: 'low-end', browserArgs: [] },
    ],
  });
  assert.equal(new Set(starts.map((s) => s.label)).size, starts.length);
});

test('planStarts keeps an extra cell that names a profile to that profile, with its own warm-up and directory', () => {
  const starts = planStarts({
    shells: ['tauri'],
    profiles: ['unconstrained', 'low-end'],
    runs: 2,
    extraCells: [{ shell: 'tauri', name: 'igpu', profile: 'low-end', browserArgs: ['--a'] }],
  });
  const igpu = starts.filter((s) => s.variant === 'igpu');
  assert.deepEqual(
    igpu.map((s) => [s.label, s.purpose, s.profile, s.dataDir]),
    [
      ['tauri-igpu-warmup', 'warmup', 'unconstrained', 'tauri-igpu'],
      ['tauri-igpu-low-end-1', 'run', 'low-end', 'tauri-igpu'],
      ['tauri-igpu-low-end-2', 'run', 'low-end', 'tauri-igpu'],
    ],
  );
  for (const start of igpu) assert.deepEqual(start.browserArgs, ['--a']);
});

test('parseCell reads a cell under every profile', () => {
  assert.deepEqual(parseCell('electron:vulkan=--use-angle=vulkan'), {
    shell: 'electron',
    name: 'vulkan',
    profile: undefined,
    browserArgs: ['--use-angle=vulkan'],
  });
});

test('parseCell reads a cell kept to one profile with several arguments', () => {
  assert.deepEqual(parseCell('tauri:igpu@low-end=--a --b'), {
    shell: 'tauri',
    name: 'igpu',
    profile: 'low-end',
    browserArgs: ['--a', '--b'],
  });
});

test('parseCell refuses text that is not a cell', () => {
  for (const text of [
    '',
    'firefox:x=--a',
    'electron:vulkan',
    'electron:=--a',
    'electron-vulkan=--a',
  ]) {
    assert.throws(() => parseCell(text), Error, text);
  }
});

// ---------------------------------------------------------------- platform-win.mjs

test('quoteArg leaves an argument with no space or quote as it is', () => {
  assert.equal(quoteArg('--use-angle=vulkan'), '--use-angle=vulkan');
  assert.equal(quoteArg('C:\\dir\\'), 'C:\\dir\\');
});

test('quoteArg wraps an argument holding whitespace in double quotes', () => {
  assert.equal(quoteArg('C:\\Program Files\\app.exe'), '"C:\\Program Files\\app.exe"');
  assert.equal(quoteArg('a\tb'), '"a\tb"');
});

test('quoteArg quotes an empty argument as two double quotes', () => {
  assert.equal(quoteArg(''), '""');
});

test('quoteArg escapes inner double quotes with a backslash', () => {
  assert.equal(quoteArg('say "hi"'), '"say \\"hi\\""');
  assert.equal(quoteArg('a"b'), '"a\\"b"');
});

test('quoteArg doubles trailing backslashes inside the quotes', () => {
  // a b\  ->  "a b\\"  (so the closing quote is not escaped)
  assert.equal(quoteArg('a b\\'), '"a b\\\\"');
});

test('quoteArg doubles backslashes before an inner quote', () => {
  // a\"b  ->  "a\\\"b"  (2n + 1 backslashes then the quote read back as a\"b)
  assert.equal(quoteArg('a\\"b'), '"a\\\\\\"b"');
});

test('jobCaps caps four processors at a quarter share on a 32-processor machine', () => {
  // affinity 0b1111 = 15; rate 10000 * 0.25 * 4 / 32 = 312.5 -> 313
  assert.deepEqual(jobCaps({ processors: [0, 1, 2, 3], cpuShareOfProcessors: 0.25 }, 32), {
    affinity: '15',
    cpuRate: 313,
    memoryBytes: 0,
  });
});

test('jobCaps takes the rate over the whole machine and carries the memory cap', () => {
  // affinity 0b101 = 5; rate 10000 * 0.5 * 2 / 8 = 1250
  assert.deepEqual(
    jobCaps({ processors: [0, 2], cpuShareOfProcessors: 0.5, memoryBytes: 2 * 1024 ** 3 }, 8),
    { affinity: '5', cpuRate: 1250, memoryBytes: 2147483648 },
  );
});

test('jobCaps of a profile with no cap is all zeros', () => {
  assert.deepEqual(jobCaps({}, 8), { affinity: '0', cpuRate: 0, memoryBytes: 0 });
});

test('jobCaps sets processor 40 in the affinity mask without losing precision', () => {
  assert.equal(jobCaps({ processors: [40] }, 64).affinity, (2 ** 40).toString());
});

test('jobCaps refuses a processor the machine does not have', () => {
  assert.equal(jobCaps({ processors: [7] }, 8).affinity, '128');
  assert.throws(() => jobCaps({ processors: [8] }, 8));
});

// ---------------------------------------------------------------- platform-linux.mjs

test('scopeProperties names the processors, a quota scaled by their count and the memory cap', () => {
  // 100 * 0.5 * 4 = 200 %
  assert.deepEqual(
    scopeProperties({
      processors: [0, 1, 2, 3],
      cpuShareOfProcessors: 0.5,
      memoryBytes: 1073741824,
    }),
    ['AllowedCPUs=0,1,2,3', 'CPUQuota=200%', 'MemoryMax=1073741824', 'MemorySwapMax=0'],
  );
});

test('scopeProperties rounds the quota to a whole percent', () => {
  // 100 * 0.333 * 2 = 66.6 -> 67
  assert.deepEqual(scopeProperties({ processors: [2, 5], cpuShareOfProcessors: 0.333 }), [
    'AllowedCPUs=2,5',
    'CPUQuota=67%',
  ]);
});

test('scopeProperties of a profile with no cap is empty', () => {
  assert.deepEqual(scopeProperties({}), []);
});

test('scopeProperties of a memory-only profile caps memory and swap alone', () => {
  assert.deepEqual(scopeProperties({ memoryBytes: 4096 }), ['MemoryMax=4096', 'MemorySwapMax=0']);
});

const LOW_END = PROFILES['low-end'];
const UNCONSTRAINED = PROFILES.unconstrained;

/** A cgroup's files as `capsHeld` reads them: the text of a file, `null` for one absent. */
const cgroup = (files) => (name) => files[name] ?? null;

/** The files of a scope holding the low-end caps, each as the kernel writes it. */
const lowEndFiles = (patch = {}) => ({
  'cpuset.cpus.effective': '0-3\n',
  'cpu.max': '100000 100000\n',
  'memory.max': '1073741824\n',
  ...patch,
});

test('capsHeld holds the low-end caps when the cgroup names them', () => {
  assert.equal(capsHeld(LOW_END, cgroup(lowEndFiles()), []), true);
});

test('capsHeld reads the processors of the cpuset in each of its forms', () => {
  for (const effective of ['0,1,2,3\n', '0-1,2-3\n', '0-3']) {
    assert.equal(
      capsHeld(LOW_END, cgroup(lowEndFiles({ 'cpuset.cpus.effective': effective })), []),
      true,
      effective,
    );
  }
});

test('capsHeld refuses a cpuset that names other processors when no process list holds', () => {
  for (const effective of ['0-4\n', '0-2\n', '1-4\n', '0-7\n']) {
    assert.equal(
      capsHeld(LOW_END, cgroup(lowEndFiles({ 'cpuset.cpus.effective': effective })), []),
      false,
      effective,
    );
  }
});

test('capsHeld takes every process list in place of an absent cpuset', () => {
  const files = lowEndFiles({ 'cpuset.cpus.effective': null });
  assert.equal(capsHeld(LOW_END, cgroup(files), ['0-3', '0,1,2,3']), true);
  assert.equal(capsHeld(LOW_END, cgroup(files), ['0-3', '0-7']), false);
  assert.equal(capsHeld(LOW_END, cgroup(files), []), false);
});

test('capsHeld takes every process list when the cpuset names other processors', () => {
  const files = lowEndFiles({ 'cpuset.cpus.effective': '0-7\n' });
  assert.equal(capsHeld(LOW_END, cgroup(files), ['0-3', '0-3']), true);
  assert.equal(capsHeld(LOW_END, cgroup(files), ['0-3', '0-2']), false);
});

test('capsHeld refuses a CPU quota other than the share of the processors', () => {
  for (const max of ['200000 100000\n', '50000 100000\n', 'max 100000\n', '100600 100000\n']) {
    assert.equal(capsHeld(LOW_END, cgroup(lowEndFiles({ 'cpu.max': max })), []), false, max);
  }
});

test('capsHeld compares the CPU quota as a rounded percentage', () => {
  // 100400 / 100000 = 100.4 % -> 100, the share of 0.25 over four processors
  assert.equal(capsHeld(LOW_END, cgroup(lowEndFiles({ 'cpu.max': '100400 100000\n' })), []), true);
  assert.equal(capsHeld(LOW_END, cgroup(lowEndFiles({ 'cpu.max': '25000 25000\n' })), []), true);
});

test('capsHeld refuses a memory cap other than the profile cap', () => {
  for (const memory of ['max\n', '1073741823\n', '2147483648\n']) {
    assert.equal(
      capsHeld(LOW_END, cgroup(lowEndFiles({ 'memory.max': memory })), []),
      false,
      memory,
    );
  }
});

test('capsHeld holds an uncapped profile when the quota and memory are max', () => {
  const files = {
    'cpuset.cpus.effective': '0-1\n',
    'cpu.max': 'max 100000\n',
    'memory.max': 'max\n',
  };
  assert.equal(capsHeld(UNCONSTRAINED, cgroup(files), []), true);
});

test('capsHeld refuses an uncapped profile under a CPU quota or a memory cap', () => {
  const quota = { 'cpu.max': '100000 100000\n', 'memory.max': 'max\n' };
  assert.equal(capsHeld(UNCONSTRAINED, cgroup(quota), []), false);
  const memory = { 'cpu.max': 'max 100000\n', 'memory.max': '1073741824\n' };
  assert.equal(capsHeld(UNCONSTRAINED, cgroup(memory), []), false);
});

// ---------------------------------------------------------------- page.mjs

test('pageOrigins of Electron are the same on every system', () => {
  const electron = { launcher: 'mr-shell://app', game: 'mr://app' };
  assert.deepEqual(pageOrigins('electron', 'windows'), electron);
  assert.deepEqual(pageOrigins('electron', 'linux'), electron);
});

test('pageOrigins of Tauri on Windows are http localhost hosts', () => {
  assert.deepEqual(pageOrigins('tauri', 'windows'), {
    launcher: 'http://mr-shell.localhost',
    game: 'http://mr.localhost',
  });
});

test('pageOrigins of Tauri elsewhere are custom schemes on localhost', () => {
  const other = { launcher: 'mr-shell://localhost', game: 'mr://localhost' };
  assert.deepEqual(pageOrigins('tauri', 'linux'), other);
  assert.deepEqual(pageOrigins('tauri', 'darwin'), other);
});

test('pageOrigins refuses another shell', () => {
  assert.throws(() => pageOrigins('firefox', 'linux'));
});

// ---------------------------------------------------------------- png.mjs

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function chunk(type, data) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 'latin1');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(zlib.crc32(Buffer.concat([Buffer.from(type, 'latin1'), data])), 0);
  return Buffer.concat([head, data, crc]);
}

/** A PNG of `lines` (each `[filter, ...bytes]`), its data split over `parts` IDAT chunks. */
function makePng({ width, height, colourType = 2, depth = 8, interlace = 0, lines, parts = 1 }) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = depth;
  ihdr[9] = colourType;
  ihdr[12] = interlace;
  const compressed = zlib.deflateSync(Buffer.from(lines.flat()));
  const size = Math.ceil(compressed.length / parts);
  const idats = [];
  for (let at = 0; at < compressed.length; at += size) {
    idats.push(chunk('IDAT', compressed.subarray(at, at + size)));
  }
  return Buffer.concat([
    PNG_SIGNATURE,
    chunk('IHDR', ihdr),
    ...idats,
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

test('decodePng reads an unfiltered RGB image', () => {
  const image = decodePng(makePng({ width: 2, height: 1, lines: [[0, 10, 20, 30, 40, 50, 60]] }));
  assert.equal(image.width, 2);
  assert.equal(image.height, 1);
  assert.equal(image.channels, 3);
  assert.deepEqual([...image.pixels], [10, 20, 30, 40, 50, 60]);
});

test('decodePng undoes the Sub filter from the pixel to the left, wrapping at 256', () => {
  // second pixel: 10+5, 20+5, (30+250) & 255 = 24
  const image = decodePng(makePng({ width: 2, height: 1, lines: [[1, 10, 20, 30, 5, 5, 250]] }));
  assert.deepEqual([...image.pixels], [10, 20, 30, 15, 25, 24]);
});

test('decodePng undoes the Up filter, with nothing above the first row', () => {
  const image = decodePng(
    makePng({
      width: 2,
      height: 2,
      lines: [
        [2, 10, 20, 30, 40, 50, 60],
        [2, 1, 2, 3, 4, 5, 6],
      ],
    }),
  );
  assert.deepEqual([...image.pixels], [10, 20, 30, 40, 50, 60, 11, 22, 33, 44, 55, 66]);
});

test('decodePng undoes the Average filter with the floor of left plus up over two', () => {
  // row 1 pixel 0: floor(up / 2) = 50, 25, 3 -> +1 = 51, 26, 4
  // row 1 pixel 1: floor((51+20)/2) = 35, floor((26+30)/2) = 28, floor((4+40)/2) = 22 -> +2
  const image = decodePng(
    makePng({
      width: 2,
      height: 2,
      lines: [
        [0, 100, 50, 7, 20, 30, 40],
        [3, 1, 1, 1, 2, 2, 2],
      ],
    }),
  );
  assert.deepEqual([...image.pixels].slice(6), [51, 26, 4, 37, 30, 24]);
});

test('decodePng undoes the Paeth filter taking left, up and up-left with ties in that order', () => {
  // row 0: up-left pixel (50, 50, 50), up pixel (60, 30, 40)
  // row 1 pixel 0: left = up-left = 0, so up (50) is predicted: 236 + 50 = 30, 10 + 50 = 60
  // row 1 pixel 1, raw 1 each, a = left, b = up, c = up-left, p = a + b - c:
  //   R: a 30 b 60 c 50, p 40: |p-a| 10, |p-b| 20, |p-c| 10 -> tie a/c, a wins: 30 + 1 = 31
  //   G: a 60 b 30 c 50, p 40: 20, 10, 10 -> tie b/c, b wins: 30 + 1 = 31
  //   B: a 60 b 40 c 50, p 50: 10, 10, 0 -> c: 50 + 1 = 51
  const image = decodePng(
    makePng({
      width: 2,
      height: 2,
      lines: [
        [0, 50, 50, 50, 60, 30, 40],
        [4, 236, 10, 10, 1, 1, 1],
      ],
    }),
  );
  assert.deepEqual([...image.pixels].slice(6), [30, 60, 60, 31, 31, 51]);
});

test('decodePng reads an RGBA image, filtering over four channels', () => {
  const image = decodePng(
    makePng({ width: 2, height: 1, colourType: 6, lines: [[1, 10, 20, 30, 255, 1, 2, 3, 0]] }),
  );
  assert.equal(image.channels, 4);
  assert.deepEqual([...image.pixels], [10, 20, 30, 255, 11, 22, 33, 255]);
});

test('decodePng joins the data of several IDAT chunks', () => {
  const lines = [
    [0, 1, 2, 3, 4, 5, 6],
    [0, 7, 8, 9, 10, 11, 12],
  ];
  const image = decodePng(makePng({ width: 2, height: 2, lines, parts: 3 }));
  assert.deepEqual([...image.pixels], [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
});

test('decodePng refuses bytes that are not a PNG', () => {
  assert.throws(() => decodePng(Buffer.from('GIF89a and some more bytes')));
});

test('decodePng refuses a bit depth other than 8', () => {
  assert.throws(() =>
    decodePng(makePng({ width: 1, height: 1, depth: 16, lines: [[0, 0, 0, 0, 0, 0, 0]] })),
  );
});

test('decodePng refuses a colour type other than RGB or RGBA', () => {
  for (const colourType of [0, 3, 4]) {
    assert.throws(
      () => decodePng(makePng({ width: 1, height: 1, colourType, lines: [[0, 0]] })),
      Error,
      `colour type ${colourType}`,
    );
  }
});

test('decodePng refuses an interlaced image', () => {
  assert.throws(() =>
    decodePng(makePng({ width: 1, height: 1, interlace: 1, lines: [[0, 1, 2, 3]] })),
  );
});

const picture = (width, height, channels, bytes) => ({
  width,
  height,
  channels,
  pixels: Buffer.from(bytes),
});

test('pictureDifference of identical pictures is zero', () => {
  const a = picture(2, 1, 3, [1, 2, 3, 4, 5, 6]);
  assert.deepEqual(pictureDifference(a, picture(2, 1, 3, [1, 2, 3, 4, 5, 6])), {
    meanPerChannel: 0,
    changedShare: 0,
  });
});

test('pictureDifference compares RGB across channel counts and ignores alpha', () => {
  const a = picture(2, 1, 3, [0, 0, 0, 10, 20, 30]);
  const b = picture(2, 1, 4, [0, 0, 0, 99, 13, 20, 30, 0]);
  // only pixel 1 differs, by 3 in red: 3 / (3 channels * 2 pixels) = 0.5; 1 of 2 pixels
  assert.deepEqual(pictureDifference(a, b), { meanPerChannel: 0.5, changedShare: 0.5 });
});

test('pictureDifference counts no change when only alpha differs', () => {
  const a = picture(1, 2, 4, [5, 6, 7, 255, 8, 9, 10, 255]);
  const b = picture(1, 2, 4, [5, 6, 7, 0, 8, 9, 10, 1]);
  assert.deepEqual(pictureDifference(a, b), { meanPerChannel: 0, changedShare: 0 });
});

test('pictureDifference averages the difference over every channel and pixel', () => {
  // pixel 0: |0-255| * 3 = 765; pixel 1: 0 -> 765 / 6 = 127.5; 1 of 2 pixels changed
  const a = picture(2, 1, 3, [0, 0, 0, 9, 9, 9]);
  const b = picture(2, 1, 3, [255, 255, 255, 9, 9, 9]);
  assert.deepEqual(pictureDifference(a, b), { meanPerChannel: 127.5, changedShare: 0.5 });
});

test('pictureDifference is null when the sizes differ', () => {
  const wide = picture(2, 1, 3, [0, 0, 0, 0, 0, 0]);
  const tall = picture(1, 2, 3, [0, 0, 0, 0, 0, 0]);
  assert.equal(pictureDifference(wide, tall), null);
  assert.equal(pictureDifference(wide, picture(3, 1, 3, Array(9).fill(0))), null);
});

// ---------------------------------------------------------------- sizes.mjs

/** Bytes from a seeded linear congruential generator: deterministic and incompressible. */
function noise(length, seed) {
  const out = Buffer.alloc(length);
  let state = seed >>> 0;
  for (let i = 0; i < length; i++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    out[i] = state >>> 24;
  }
  return out;
}

test('filesUnder of a plain file is that file with its size', () => {
  const dir = scratch('mr-sizes');
  const file = put(dir, ['one.bin'], Buffer.alloc(7));
  assert.deepEqual(filesUnder(file), [{ file, bytes: 7 }]);
});

test('filesUnder lists every plain file under a directory in name order at each level', () => {
  const dir = scratch('mr-sizes');
  put(dir, ['b.txt'], 'bbb');
  put(dir, ['sub', 'd.txt'], 'dddd');
  put(dir, ['a.txt'], 'aaaaa');
  put(dir, ['sub', 'c.txt'], 'cc');
  put(dir, ['z.txt'], 'z');
  assert.deepEqual(filesUnder(dir), [
    { file: path.join(dir, 'a.txt'), bytes: 5 },
    { file: path.join(dir, 'b.txt'), bytes: 3 },
    { file: path.join(dir, 'sub', 'c.txt'), bytes: 2 },
    { file: path.join(dir, 'sub', 'd.txt'), bytes: 4 },
    { file: path.join(dir, 'z.txt'), bytes: 1 },
  ]);
});

test('filesUnder does not follow symbolic links to files or directories', () => {
  const dir = scratch('mr-sizes');
  put(dir, ['real', 'f.txt'], 'ffff');
  fs.symlinkSync(path.join(dir, 'real', 'f.txt'), path.join(dir, 'file-link'));
  fs.symlinkSync(path.join(dir, 'real'), path.join(dir, 'dir-link'));
  assert.deepEqual(filesUnder(dir), [{ file: path.join(dir, 'real', 'f.txt'), bytes: 4 }]);
});

test('compressedBytes shrinks highly repetitive content', async () => {
  const dir = scratch('mr-sizes');
  const file = put(dir, ['same.txt'], Buffer.alloc(100_000, 'a'));
  const bytes = await compressedBytes([{ file, bytes: 100_000 }]);
  assert.ok(bytes > 0, `${bytes}`);
  assert.ok(bytes < 1000, `${bytes}`);
});

test('compressedBytes compresses the files as one stream, so a repeated file costs little', async () => {
  const dir = scratch('mr-sizes');
  const content = noise(64 * 1024, 46);
  const first = put(dir, ['first.bin'], content);
  const second = put(dir, ['second.bin'], content);
  const one = await compressedBytes([{ file: first, bytes: content.length }]);
  const both = await compressedBytes([
    { file: first, bytes: content.length },
    { file: second, bytes: content.length },
  ]);
  // the noise itself does not compress, so two separate streams would be about twice one
  assert.ok(one > 60_000, `${one}`);
  assert.ok(both < one + 2000, `${both} against ${one}`);
});

test('compressedBytes of no files resolves to a small number', async () => {
  const bytes = await compressedBytes([]);
  assert.equal(Number.isInteger(bytes), true);
  assert.ok(bytes >= 0 && bytes < 100, `${bytes}`);
});

test('measurePath without compression counts the files and bytes and leaves compression null', async () => {
  const dir = scratch('mr-sizes');
  put(dir, ['a.bin'], Buffer.alloc(10));
  put(dir, ['deep', 'b.bin'], Buffer.alloc(32));
  assert.deepEqual(await measurePath('tree', dir, { compress: false }), {
    label: 'tree',
    path: dir,
    files: 2,
    bytes: 42,
    compressedBytes: null,
  });
});

test('measurePath with compression adds the compressed size', async () => {
  const dir = scratch('mr-sizes');
  put(dir, ['a.bin'], Buffer.alloc(50_000, 'x'));
  const measured = await measurePath('app', dir, { compress: true });
  assert.equal(measured.label, 'app');
  assert.equal(measured.files, 1);
  assert.equal(measured.bytes, 50_000);
  assert.ok(measured.compressedBytes > 0 && measured.compressedBytes < 50_000);
});

// ---------------------------------------------------------------- package-electron.mjs

test('bindingDirectory names the Steamworks library directory of each system', () => {
  assert.equal(bindingDirectory('win32'), 'win64');
  assert.equal(bindingDirectory('linux'), 'linux64');
  assert.equal(bindingDirectory('darwin'), 'osx');
});

test('bindingDirectory refuses another system', () => {
  assert.throws(() => bindingDirectory('freebsd'));
});

const APP_FILES = [
  ['desktop', 'electron', 'dist', 'main.cjs'],
  ['desktop', 'electron', 'steam_appid.txt'],
  ['desktop', 'launcher', 'dist', 'index.html'],
  ['client', 'dist', 'index.html'],
  ['desktop', 'shell-core-wasm', 'pkg', 'shell_core_wasm.js'],
];

/** A made-up repository holding the built outputs, each file holding its own path. */
function builtRepo({ leaveOut } = {}) {
  const repo = scratch('mr-repo');
  const electron = ['desktop', 'node_modules', 'electron', 'dist'];
  put(repo, [...electron, 'electron'], 'stock program');
  put(repo, [...electron, 'resources', 'default_app.asar'], 'sample app');
  put(repo, [...electron, 'libffmpeg.so'], 'library');
  for (const parts of APP_FILES) {
    if (parts.join('/') !== leaveOut) put(repo, parts, parts.join('/'));
  }
  for (const system of ['win64', 'linux64', 'osx']) {
    put(repo, ['desktop', 'node_modules', 'steamworks.js', 'dist', system, 'x'], system);
  }
  return repo;
}

test('packageElectron answers the renamed program and lays the app under resources/app', () => {
  const repo = builtRepo();
  const out = path.join(scratch('mr-package'), 'out');
  const program = packageElectron(out, repo, 'linux');
  assert.equal(program, path.join(out, 'monster-realm-desktop'));
  assert.equal(fs.readFileSync(program, 'utf8'), 'stock program');
  assert.equal(fs.existsSync(path.join(out, 'electron')), false);
  assert.equal(fs.readFileSync(path.join(out, 'libffmpeg.so'), 'utf8'), 'library');
  const app = path.join(out, 'resources', 'app');
  const manifest = JSON.parse(fs.readFileSync(path.join(app, 'package.json'), 'utf8'));
  assert.equal(manifest.main, 'desktop/electron/dist/main.cjs');
  for (const parts of APP_FILES) {
    assert.equal(fs.readFileSync(path.join(app, ...parts), 'utf8'), parts.join('/'));
  }
});

test('packageElectron drops the sample app and keeps only this system binding', () => {
  const repo = builtRepo();
  const out = path.join(scratch('mr-package'), 'out');
  packageElectron(out, repo, 'linux');
  assert.equal(fs.existsSync(path.join(out, 'resources', 'default_app.asar')), false);
  const binding = path.join(
    out,
    'resources',
    'app',
    'desktop',
    'node_modules',
    'steamworks.js',
    'dist',
  );
  assert.deepEqual(fs.readdirSync(binding), ['linux64']);
  assert.equal(fs.readFileSync(path.join(binding, 'linux64', 'x'), 'utf8'), 'linux64');
});

test('packageElectron refuses a repository missing a built output, naming just desktop-build', () => {
  const repo = builtRepo({ leaveOut: 'client/dist/index.html' });
  const out = path.join(scratch('mr-package'), 'out');
  assert.throws(() => packageElectron(out, repo, 'linux'), /just desktop-build/);
});
