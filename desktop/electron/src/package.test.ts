// The Electron app's package: what packageElectron lays out and refuses, over a made-up
// repository, and the two commands that call it (build.mjs and the measuring kit's script).
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { bindingDirectory, packageElectron } from '../package.mjs';

const REPO = fileURLToPath(new URL('../../../', import.meta.url));
const ELECTRON = 'desktop/node_modules/electron/dist';
const DIST = 'desktop/electron/dist';
const STEAM = 'desktop/node_modules/steamworks.js';
const LICENCE_NAME = 'SpacetimeDB-LICENSE.txt';
const LICENCE = `desktop/electron/licenses/${LICENCE_NAME}`;
const HOST_NAME = 'spacetimedb-standalone';
const MODULE_WASM = `${DIST}/module/module.wasm`;
const MODULE_JSON = `${DIST}/module/module.json`;
const MODULE_SHA256 = 'ab'.repeat(32);
const MODULE_TEXT = JSON.stringify({ sha256: MODULE_SHA256, profile: 'test', ordinal: 1 });
const CHILD_MS = 30_000;

/** The app's own files, each at the same place in the repository and in the package. */
const APP_FILES = [
  `${DIST}/main.cjs`,
  `${DIST}/gamePreload.cjs`,
  `${DIST}/launcherPreload.cjs`,
  'desktop/electron/steam_appid.txt',
  'desktop/launcher/dist/index.html',
  'client/dist/index.html',
  'desktop/shell-core-wasm/pkg/shell_core_wasm.js',
  'desktop/shell-core-wasm/pkg/shell_core_wasm_bg.wasm',
  `${STEAM}/package.json`,
  `${STEAM}/index.js`,
];

/** The Steam binding's files of each system. */
const STEAM_FILES = {
  linux: [
    `${STEAM}/dist/linux64/steamworksjs.linux-x64-gnu.node`,
    `${STEAM}/dist/linux64/libsteam_api.so`,
  ],
  win32: [
    `${STEAM}/dist/win64/steamworksjs.win32-x64-msvc.node`,
    `${STEAM}/dist/win64/steam_api64.dll`,
  ],
  darwin: [`${STEAM}/dist/osx/libsteam_api.dylib`],
};

const made: string[] = [];

afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function scratch(name: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), `${name}-`)));
  made.push(dir);
  return dir;
}

/** Write `content` at `file` under `root`, making the directories on the way. */
function put(root: string, file: string, content: string): string {
  const path = join(root, file);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  return path;
}

const text = (...parts: string[]): string => readFileSync(join(...parts), 'utf8');

/** Every path under `root`: a directory, a link with its target, or a file's mode and text. */
function tree(root: string, under = ''): Record<string, string> {
  const found: Record<string, string> = {};
  for (const name of readdirSync(join(root, under))) {
    const at = join(under, name);
    const stat = lstatSync(join(root, at));
    if (stat.isSymbolicLink()) found[at] = `link to ${readlinkSync(join(root, at))}`;
    else if (stat.isDirectory()) Object.assign(found, { [at]: 'directory' }, tree(root, at));
    else found[at] = `${(stat.mode & 0o777).toString(8)} ${text(root, at)}`;
  }
  return found;
}

/** A made-up repository holding the built outputs, a file holding its own path by default. */
function builtRepo({ leaveOut }: { leaveOut?: string } = {}): string {
  const repo = scratch('mr-repo');
  put(repo, `${ELECTRON}/electron`, 'stock program');
  put(repo, `${ELECTRON}/resources/default_app.asar`, 'sample app');
  put(repo, `${ELECTRON}/libffmpeg.so`, 'library');
  for (const file of [
    ...APP_FILES,
    ...Object.values(STEAM_FILES).flat(),
    MODULE_WASM,
    LICENCE,
    `${DIST}/server.cjs`,
  ]) {
    put(repo, file, file);
  }
  put(repo, MODULE_JSON, MODULE_TEXT);
  for (const system of ['win64', 'linux64', 'osx']) {
    put(repo, `${STEAM}/dist/${system}/x`, system);
  }
  if (leaveOut !== undefined) rmSync(join(repo, leaveOut));
  return repo;
}

/** The same repository with Electron's Windows program in place of the Linux one. */
function windowsRepo(): string {
  const repo = builtRepo();
  renameSync(join(repo, ELECTRON, 'electron'), join(repo, ELECTRON, 'electron.exe'));
  return repo;
}

/** A host binary outside the repository, with no execute bit. */
function hostFile(name = HOST_NAME): string {
  const host = put(scratch('mr-host'), name, 'the named host');
  chmodSync(host, 0o644);
  return host;
}

const outDir = (name = 'out'): string => join(scratch('mr-package'), name);

/** Leave an earlier package at `out`, which a new one replaces. */
function earlierPackage(out: string): string {
  put(out, 'monster-realm-desktop', 'earlier program');
  put(out, 'resources/app/stale.txt', 'stale');
  return out;
}

const appOf = (out: string): string => join(out, 'resources', 'app');
const hostDirOf = (out: string): string => join(appOf(out), DIST, 'host');

function expectHost(path: string, content = 'the named host'): void {
  const stat = lstatSync(path);
  expect(stat.isFile()).toBe(true);
  expect(stat.mode & 0o777).toBe(0o755);
  expect(text(path)).toBe(content);
}

/** The message `run` refuses with. */
function refusal(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    return error instanceof Error ? error.message : `not an Error: ${error}`;
  }
  return 'it was not refused';
}

describe('bindingDirectory', () => {
  it('names the Steamworks library directory of each system', () => {
    expect(bindingDirectory('win32')).toBe('win64');
    expect(bindingDirectory('linux')).toBe('linux64');
    expect(bindingDirectory('darwin')).toBe('osx');
  });

  it('refuses another system', () => {
    expect(() => bindingDirectory('freebsd')).toThrow();
  });
});

describe('packageElectron', () => {
  it('answers the renamed program and lays the app under resources/app', () => {
    const repo = builtRepo();
    const out = outDir();
    const program = packageElectron(out, repo, 'linux');
    expect(program).toBe(join(out, 'monster-realm-desktop'));
    expect(text(program)).toBe('stock program');
    expect(existsSync(join(out, 'electron'))).toBe(false);
    expect(text(out, 'libffmpeg.so')).toBe('library');
    const manifest = JSON.parse(text(appOf(out), 'package.json')) as { main: string };
    expect(manifest.main).toBe('desktop/electron/dist/main.cjs');
    for (const file of [...APP_FILES, ...STEAM_FILES.linux]) {
      expect(text(appOf(out), file)).toBe(file);
    }
  });

  it('drops the sample app and keeps only this system binding', () => {
    const out = outDir();
    packageElectron(out, builtRepo(), 'linux');
    expect(existsSync(join(out, 'resources', 'default_app.asar'))).toBe(false);
    const binding = join(appOf(out), STEAM, 'dist');
    expect(readdirSync(binding)).toEqual(['linux64']);
    expect(text(binding, 'linux64', 'x')).toBe('linux64');
  });

  it('refuses a repository missing a built output, naming just desktop-build', () => {
    const repo = builtRepo({ leaveOut: 'client/dist/index.html' });
    expect(() => packageElectron(outDir(), repo, 'linux')).toThrow(/just desktop-build/);
  });

  it('[rb-193.1] ships the named host as an executable regular file', () => {
    const host = hostFile();
    const out = outDir();
    packageElectron(out, builtRepo(), 'linux', host);
    expectHost(join(hostDirOf(out), HOST_NAME));
    expect(lstatSync(host).mode & 0o777).toBe(0o644);
  });

  it('[rb-193.1] ships the file behind a host named by a link', () => {
    const host = hostFile('real-host');
    const link = join(scratch('mr-link'), HOST_NAME);
    symlinkSync(host, link);
    const out = outDir();
    packageElectron(out, builtRepo(), 'linux', link);
    expectHost(join(hostDirOf(out), HOST_NAME));
  });

  it.each(['link', 'file'])('[rb-193.1] ships the named host when dist/host holds a %s', (kind) => {
    const repo = builtRepo();
    const other = hostFile('other-host');
    writeFileSync(other, 'another host');
    const placed = put(repo, `${DIST}/host/${HOST_NAME}`, 'another host');
    put(repo, `${DIST}/host/stray.txt`, 'stray');
    if (kind === 'link') {
      rmSync(placed);
      symlinkSync(other, placed);
    }
    const before = [tree(repo), tree(dirname(other))];
    const out = outDir();
    packageElectron(out, repo, 'linux', hostFile());
    expectHost(join(hostDirOf(out), HOST_NAME));
    expect(readdirSync(hostDirOf(out)).sort()).toEqual([LICENCE_NAME, HOST_NAME].sort());
    expect([tree(repo), tree(dirname(other))]).toEqual(before);
  });

  it('[rb-193.1] takes of the built bundles the app, its preloads and the module alone', () => {
    const repo = builtRepo();
    put(repo, `${DIST}/stray.txt`, 'stray');
    const out = outDir();
    packageElectron(out, repo, 'linux', hostFile());
    const dist = join(appOf(out), DIST);
    expect(readdirSync(dist).sort()).toEqual(
      ['gamePreload.cjs', 'host', 'launcherPreload.cjs', 'main.cjs', 'module'].sort(),
    );
    expect(text(appOf(out), MODULE_JSON)).toBe(MODULE_TEXT);
    expect(text(appOf(out), MODULE_WASM)).toBe(MODULE_WASM);
  });

  it('[rb-193.1] gives the program and the host their Windows names on win32', () => {
    const out = outDir();
    const program = packageElectron(out, windowsRepo(), 'win32', hostFile(`${HOST_NAME}.exe`));
    expect(program).toBe(join(out, 'monster-realm-desktop.exe'));
    expect(text(program)).toBe('stock program');
    expect(existsSync(join(out, 'electron.exe'))).toBe(false);
    expect(readdirSync(hostDirOf(out)).sort()).toEqual([LICENCE_NAME, `${HOST_NAME}.exe`].sort());
    expect(text(hostDirOf(out), `${HOST_NAME}.exe`)).toBe('the named host');
    expect(readdirSync(join(appOf(out), STEAM, 'dist'))).toEqual(['win64']);
  });

  it('[rb-193.1] ships linked parts as files and leaves what they link to alone', () => {
    const repo = builtRepo();
    const elsewhere = scratch('mr-elsewhere');
    for (const [part, name] of [
      ['client/dist', 'page'],
      [STEAM, 'steam'],
    ]) {
      renameSync(join(repo, part), join(elsewhere, name));
      symlinkSync(join(elsewhere, name), join(repo, part));
    }
    const shared = put(elsewhere, 'shared.js', 'shared');
    symlinkSync(shared, join(elsewhere, 'page', 'linked.js'));
    const before = tree(elsewhere);
    const out = outDir();
    packageElectron(out, repo, 'linux', hostFile());
    const links = Object.entries(tree(out)).filter(([, what]) => what.startsWith('link to '));
    expect(links).toEqual([]);
    expect(text(appOf(out), 'client/dist/index.html')).toBe('client/dist/index.html');
    expect(text(appOf(out), 'client/dist/linked.js')).toBe('shared');
    expect(text(appOf(out), STEAM, 'index.js')).toBe(`${STEAM}/index.js`);
    expect(readdirSync(join(appOf(out), STEAM, 'dist'))).toEqual(['linux64']);
    expect(tree(elsewhere)).toEqual(before);
  });

  it('[rb-193.1] replaces an earlier package whole and leaves nothing beside it', () => {
    const repo = builtRepo();
    const host = hostFile();
    const fresh = outDir();
    packageElectron(fresh, repo, 'linux', host);
    const out = earlierPackage(outDir());
    put(`${out}.partial`, 'left-over.txt', 'of a run that was stopped');
    packageElectron(out, repo, 'linux', host);
    expect(tree(out)).toEqual(tree(fresh));
    expect(readdirSync(dirname(out))).toEqual([basename(out)]);
  });

  it('[rb-193.1] packages twice into a directory named with a trailing slash', () => {
    const repo = builtRepo();
    const host = hostFile();
    const fresh = outDir();
    packageElectron(fresh, repo, 'linux', host);
    const out = outDir();
    packageElectron(`${out}/`, repo, 'linux', host);
    expect(tree(out)).toEqual(tree(fresh));
    put(out, 'resources/app/stale.txt', 'stale');
    packageElectron(`${out}/`, repo, 'linux', host);
    // The whole tree is compared, so a `.partial` left inside it shows too.
    expect(tree(out)).toEqual(tree(fresh));
    expect(readdirSync(dirname(out))).toEqual([basename(out)]);
  });

  it('[rb-193.1] takes a host from the earlier package it replaces', () => {
    const repo = builtRepo();
    const out = outDir();
    packageElectron(out, repo, 'linux', hostFile());
    packageElectron(out, repo, 'linux', join(hostDirOf(out), HOST_NAME));
    expectHost(join(hostDirOf(out), HOST_NAME));
  });

  it('[rb-193.1] with no host ships none and no licence, and copies the module', () => {
    const repo = builtRepo({ leaveOut: LICENCE });
    put(repo, `${DIST}/host/${HOST_NAME}`, 'another host');
    const out = outDir();
    packageElectron(out, repo, 'linux');
    expect(Object.keys(tree(out)).filter((path) => /LICENSE|spacetimedb/.test(path))).toEqual([]);
    expect(readdirSync(join(appOf(out), DIST)).sort()).toEqual(
      ['gamePreload.cjs', 'launcherPreload.cjs', 'main.cjs', 'module'].sort(),
    );
    expect(text(appOf(out), MODULE_WASM)).toBe(MODULE_WASM);
  });

  it('[rb-193.1] with no host packages an app that embeds no module', () => {
    const repo = builtRepo();
    rmSync(join(repo, DIST, 'module'), { recursive: true });
    const out = outDir();
    packageElectron(out, repo, 'linux');
    expect(readdirSync(join(appOf(out), DIST)).sort()).toEqual(
      ['gamePreload.cjs', 'launcherPreload.cjs', 'main.cjs'].sort(),
    );
  });

  const BUILD = ['just desktop-build'];
  const NO_MODULE = ['embeds no module', 'just desktop-package'];
  const MISSING: [platform: string, part: string, words: string[]][] = [
    ['linux', `${ELECTRON}/electron`, BUILD],
    ['win32', `${ELECTRON}/electron.exe`, BUILD],
    ...[...APP_FILES, ...STEAM_FILES.linux].map((part): [string, string, string[]] => [
      'linux',
      part,
      BUILD,
    ]),
    ...STEAM_FILES.win32.map((part): [string, string, string[]] => ['win32', part, BUILD]),
    ...STEAM_FILES.darwin.map((part): [string, string, string[]] => ['darwin', part, BUILD]),
    ['linux', MODULE_JSON, NO_MODULE],
    ['linux', MODULE_WASM, NO_MODULE],
    ['linux', LICENCE, []],
  ];

  it.each(MISSING)('[rb-193.2] on %s refuses a build without %s', (platform, part, words) => {
    const repo = platform === 'win32' ? windowsRepo() : builtRepo();
    rmSync(join(repo, part));
    const out = earlierPackage(outDir());
    const before = tree(dirname(out));
    const message = refusal(() => packageElectron(out, repo, platform, hostFile()));
    for (const word of [join(repo, part), ...words]) expect(message).toContain(word);
    expect(tree(dirname(out))).toEqual(before);
  });

  it.each(['missing', 'a directory'])('[rb-193.2] refuses a host that is %s', (kind) => {
    const host = join(scratch('mr-host'), HOST_NAME);
    if (kind === 'a directory') mkdirSync(host);
    const out = earlierPackage(outDir());
    const before = tree(dirname(out));
    const message = refusal(() => packageElectron(out, builtRepo(), 'linux', host));
    expect(message).toContain(host);
    expect(message).toContain('is missing');
    expect(tree(dirname(out))).toEqual(before);
  });

  it('[rb-193.2] refuses a system with no Steam binding', () => {
    const out = earlierPackage(outDir());
    const before = tree(dirname(out));
    expect(refusal(() => packageElectron(out, builtRepo(), 'freebsd', hostFile()))).toContain(
      'freebsd',
    );
    expect(tree(dirname(out))).toEqual(before);
  });

  it('[rb-193.2] leaves the earlier package when the layout fails half-way', () => {
    const repo = builtRepo();
    // The app has to go under `resources`, which a file in its place does not allow.
    rmSync(join(repo, ELECTRON, 'resources'), { recursive: true });
    put(repo, `${ELECTRON}/resources`, 'not a directory');
    const out = earlierPackage(outDir());
    const before = tree(out);
    expect(() => packageElectron(out, repo, 'linux', hostFile())).toThrow();
    expect(tree(out)).toEqual(before);
  });

  it('[rb-193.4] puts the committed licence text beside the host', () => {
    const repo = builtRepo();
    copyFileSync(join(REPO, LICENCE), join(repo, LICENCE));
    const out = outDir();
    packageElectron(out, repo, 'linux', hostFile());
    expect(readFileSync(join(hostDirOf(out), LICENCE_NAME))).toEqual(
      readFileSync(join(REPO, LICENCE)),
    );
  });
});

describe('the committed licence', () => {
  it('[rb-193.4] is that of the SpacetimeDB version this repository pins', () => {
    const pinned = /^SPACETIME_VERSION=(\S+)$/m.exec(text(REPO, 'scripts/ci-tools.sh'))?.[1];
    expect(pinned).toMatch(/^\d+\.\d+\.\d+$/);
    const work = /^Licensed Work:.*$/m.exec(text(REPO, LICENCE))?.[0] ?? '';
    const words = work.split(/\s+/).map((word) => word.replace(/^v/, ''));
    expect(
      words,
      `${LICENCE} is not the licence of SpacetimeDB ${pinned}: fetch LICENSE.txt at the tag ` +
        `v${pinned} of clockworklabs/SpacetimeDB and commit it unchanged`,
    ).toContain(pinned);
  });
});

/** The made-up repository with this one's build script, and the two packages that it imports. */
function buildRepo(): string {
  const repo = builtRepo();
  for (const file of ['desktop/electron/build.mjs', 'desktop/electron/package.mjs', LICENCE]) {
    copyFileSync(join(REPO, file), join(repo, file));
  }
  for (const name of ['esbuild', 'vite']) {
    const at = join('desktop', 'node_modules', name);
    symlinkSync(realpathSync(join(REPO, at)), join(repo, at));
  }
  return repo;
}

const node = (script: string, ...args: string[]) =>
  spawnSync(process.execPath, [script, ...args], {
    cwd: tmpdir(),
    encoding: 'utf8',
    timeout: CHILD_MS - 5_000,
  });

const build = (repo: string, ...args: string[]) =>
  node(join(repo, 'desktop/electron/build.mjs'), ...args);

describe('build.mjs', () => {
  it(
    '[rb-193.1] leaves the desktop package in the named directory and says so',
    () => {
      const repo = buildRepo();
      const out = outDir('monster-realm-desktop');
      const run = build(repo, `--desktop-package=${out}`, `--host=${hostFile()}`);
      expect(run.status, run.stderr).toBe(0);
      expect(run.stdout.split('\n')).toContain(
        `desktop build: desktop package in ${out}, with the test module ${MODULE_SHA256}`,
      );
      expect(text(out, 'monster-realm-desktop')).toBe('stock program');
      expect(text(appOf(out), `${DIST}/main.cjs`)).toBe(`${DIST}/main.cjs`);
      expectHost(join(hostDirOf(out), HOST_NAME));
      expect(readdirSync(dirname(out))).toEqual(['monster-realm-desktop']);
    },
    CHILD_MS,
  );

  it.each<[what: string, args: (desktop: string, server: string, host: string) => string[]]>([
    ['a desktop package with no host', (desktop) => [`--desktop-package=${desktop}`]],
    [
      'a directory of another name',
      (desktop, _server, host) => [
        `--desktop-package=${join(dirname(desktop), 'other')}`,
        `--host=${host}`,
      ],
    ],
    [
      'a server package in a directory of another name',
      (_desktop, server, host) => [
        `--server-package=${join(dirname(server), 'other')}`,
        `--host=${host}`,
      ],
    ],
    [
      'a desktop package in the directory of the server package',
      (_desktop, server, host) => [`--desktop-package=${server}`, `--host=${host}`],
    ],
    [
      'a server package in the directory of the desktop package',
      (desktop, _server, host) => [`--server-package=${desktop}`, `--host=${host}`],
    ],
    [
      'both packages at once',
      (desktop, server, host) => [
        `--desktop-package=${desktop}`,
        `--server-package=${server}`,
        `--host=${host}`,
      ],
    ],
    ['a host with no package', (_desktop, _server, host) => [`--host=${host}`]],
  ])(
    '[rb-193.2] refuses %s and leaves what is there',
    (_what, argsOf) => {
      const repo = buildRepo();
      const dir = scratch('mr-package');
      const [desktop, server] = ['monster-realm-desktop', 'monster-realm-server'].map((name) =>
        earlierPackage(join(dir, name)),
      );
      earlierPackage(join(dir, 'other'));
      const before = [tree(dir), tree(repo)];
      const run = build(repo, ...argsOf(desktop, server, hostFile()));
      expect(run.status, run.stderr).toBe(1);
      expect(run.stderr).toMatch(/^desktop build: /);
      expect([tree(dir), tree(repo)]).toEqual(before);
    },
    CHILD_MS,
  );

  it.each([
    ['desktop', `${DIST}/main.cjs`],
    ['server', LICENCE],
    ['server', 'desktop/shell-core-wasm/pkg/shell_core_wasm_bg.wasm'],
    ['server', 'a host that is a file'],
  ])(
    '[rb-193.2] refuses a %s package without %s and leaves the earlier one',
    (kind, part) => {
      const repo = buildRepo();
      const host = hostFile();
      const missing = part === 'a host that is a file' ? host : join(repo, part);
      rmSync(missing);
      // A directory stands where the host should be.
      if (missing === host) mkdirSync(host);
      const out = earlierPackage(outDir(`monster-realm-${kind}`));
      const before = tree(dirname(out));
      const run = build(repo, `--${kind}-package=${out}`, `--host=${host}`);
      expect(run.status, run.stderr).toBe(1);
      expect(run.stderr).toMatch(/^desktop build: /);
      expect(run.stderr).toContain(`${missing} is missing`);
      expect(tree(dirname(out))).toEqual(before);
    },
    CHILD_MS,
  );

  it(
    '[rb-193.4] puts the committed licence text beside the host of the server package',
    () => {
      const out = outDir('monster-realm-server');
      const run = build(buildRepo(), `--server-package=${out}`, `--host=${hostFile()}`);
      expect(run.status, run.stderr).toBe(0);
      const hostDir = join(out, 'lib', 'server', 'host');
      expect(readdirSync(hostDir).sort()).toEqual([LICENCE_NAME, HOST_NAME].sort());
      expectHost(join(hostDir, HOST_NAME));
      expect(readFileSync(join(hostDir, LICENCE_NAME))).toEqual(readFileSync(join(REPO, LICENCE)));
    },
    CHILD_MS,
  );
});

describe("the measuring kit's package-electron.mjs", () => {
  const SCRIPT = join(REPO, 'scripts', 'shell-compare', 'package-electron.mjs');

  it(
    '[rb-193.1] prints the program of a package with no host, made from the named repository',
    () => {
      const out = outDir();
      const run = node(SCRIPT, out, builtRepo());
      expect(run.status, run.stderr).toBe(0);
      expect(run.stdout.trim()).toBe(join(out, 'monster-realm-desktop'));
      expect(text(out, 'monster-realm-desktop')).toBe('stock program');
      expect(existsSync(hostDirOf(out))).toBe(false);
    },
    CHILD_MS,
  );

  it(
    '[rb-193.1] shows its usage when it is given no directory',
    () => {
      const run = node(SCRIPT);
      expect(run.status).not.toBe(0);
      expect(run.stderr).toContain('usage:');
    },
    CHILD_MS,
  );
});
