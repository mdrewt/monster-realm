// The Electron app as a player has it installed: Electron's own files with the app under
// `resources/app`, by the manual packaging Electron documents. `packageElectron` is the one
// layout of that tree. `just desktop-package` calls it through build.mjs with the host a packaged
// app runs its worlds with; the measuring kit (scripts/shell-compare/package-electron.mjs) calls
// it with none.
//
// Every part sits where the built app has it, because the main process finds each by its place
// beside itself. The tree is not an asar archive: the main process reads the wasm file and loads
// the Steam binding's native module from disk.

import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = fileURLToPath(new URL('../../', import.meta.url));

/** The Steamworks binding's directory for each system, and the files it must hold: Steam's library
 *  and, but for macOS, whose file is named by its processor, the native module. */
const BINDINGS = {
  win32: { directory: 'win64', files: ['steamworksjs.win32-x64-msvc.node', 'steam_api64.dll'] },
  linux: { directory: 'linux64', files: ['steamworksjs.linux-x64-gnu.node', 'libsteam_api.so'] },
  darwin: { directory: 'osx', files: ['libsteam_api.dylib'] },
};

/** The directory of the Steamworks binding that holds this system's library. */
export function bindingDirectory(platform) {
  const named = BINDINGS[platform]?.directory;
  if (named === undefined) throw new Error(`no Steamworks binding for ${platform}`);
  return named;
}

/** Whether `path` is a regular file, or a link to one. */
const isFile = (path) => statSync(path, { throwIfNoEntry: false })?.isFile() === true;

/** Copy `host` to `<dir>/<name>` as an executable regular file, its licence text beside it. */
export function placeHost(host, dir, name, licence) {
  mkdirSync(dir, { recursive: true });
  copyFileSync(host, join(dir, name));
  chmodSync(join(dir, name), 0o755);
  copyFileSync(licence, join(dir, 'SpacetimeDB-LICENSE.txt'));
}

/** Lay the app out under `out` from the built outputs under `repo`, and answer the path of its
 *  program. With a `host` the app can run worlds, so the build must embed a module too. Throws,
 *  naming the part, when one is missing; `out` is replaced only once the whole tree is laid out. */
export function packageElectron(out, repo = REPO, platform = process.platform, host = undefined) {
  const suffix = platform === 'win32' ? '.exe' : '';
  const binding = bindingDirectory(platform);
  const from = (path) => join(repo, path);
  const need = (paths, why) => {
    for (const path of paths) if (!isFile(path)) throw new Error(`${path} is missing${why}`);
  };
  const ELECTRON = 'desktop/node_modules/electron/dist';
  const STEAM = 'desktop/node_modules/steamworks.js';
  // Not the whole directory: it also holds the server command, and a host a test put there.
  const bundles = ['main', 'gamePreload', 'launcherPreload'].map(
    (name) => `desktop/electron/dist/${name}.cjs`,
  );
  const module = 'desktop/electron/dist/module';
  const licence = from('desktop/electron/licenses/SpacetimeDB-LICENSE.txt');
  need(
    [
      `${ELECTRON}/electron${suffix}`,
      ...bundles,
      'desktop/electron/steam_appid.txt',
      'desktop/launcher/dist/index.html',
      'client/dist/index.html',
      'desktop/shell-core-wasm/pkg/shell_core_wasm.js',
      'desktop/shell-core-wasm/pkg/shell_core_wasm_bg.wasm',
      `${STEAM}/package.json`,
      `${STEAM}/index.js`,
      ...BINDINGS[platform].files.map((file) => `${STEAM}/dist/${binding}/${file}`),
    ].map(from),
    ': run `just desktop-build` first',
  );
  if (host !== undefined) {
    need(
      [from(`${module}/module.json`), from(`${module}/module.wasm`)],
      ': the build embeds no module; build it with one (`just desktop-package`)',
    );
    need([licence, host], '');
  }

  const target = resolve(out);
  const partial = `${target}.partial`;
  rmSync(partial, { recursive: true, force: true });
  // Links are followed, so that the tree holds its own files wherever a part came from. Without a
  // filter Node 24 follows the source's own link and copies one further down as a link.
  const copy = (source, to) =>
    cpSync(source, to, { recursive: true, dereference: true, filter: () => true });
  copy(from(ELECTRON), partial);
  // Electron's own sample app, which a packaged app replaces.
  rmSync(join(partial, 'resources', 'default_app.asar'), { force: true });
  const app = join(partial, 'resources', 'app');
  for (const part of [
    'client/dist',
    'desktop/launcher/dist',
    ...bundles,
    ...(existsSync(from(module)) ? [module] : []),
    'desktop/electron/steam_appid.txt',
    'desktop/shell-core-wasm/pkg',
    STEAM,
  ]) {
    copy(from(part), join(app, part));
  }
  const libraries = join(app, STEAM, 'dist');
  for (const directory of readdirSync(libraries)) {
    if (directory !== binding) rmSync(join(libraries, directory), { recursive: true });
  }
  if (host !== undefined) {
    const name = `spacetimedb-standalone${suffix}`;
    placeHost(host, join(app, 'desktop/electron/dist/host'), name, licence);
  }
  // The main file sits where the built app has it, so each path it reads beside itself holds.
  writeFileSync(
    join(app, 'package.json'),
    `${JSON.stringify({ name: 'monster-realm-desktop', version: '0.1.0', main: bundles[0] }, null, 2)}\n`,
  );
  const program = `monster-realm-desktop${suffix}`;
  renameSync(join(partial, `electron${suffix}`), join(partial, program));
  rmSync(target, { recursive: true, force: true });
  renameSync(partial, target);
  return join(target, program);
}
