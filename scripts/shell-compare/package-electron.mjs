// Lay the Electron app out as a player would have it installed: Electron's own files with the
// app under `resources/app`, by the manual packaging Electron documents. No earlier step of the
// repository packages this app, and a size or a start is only like the Tauri package's when it
// is taken from this tree. Run after `just desktop-build`, on the system the package is for.
//
//   node package-electron.mjs <output directory> [repository root]
//
// The root defaults to the repository this file is in; a copy of the built outputs elsewhere (a
// directory on another system's own disk) is named instead.
//
// The tree holds the built main process and preloads, the launcher page, the client's
// production bundle, the wasm build of the shells' rules, the Steamworks binding with the
// library of this system alone, and `steam_appid.txt`. It is not an asar archive: the main
// process reads the wasm file and loads the binding's native module from disk.

import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = fileURLToPath(new URL('../../', import.meta.url));

/** The directory of the Steamworks binding that holds this system's library. */
export function bindingDirectory(platform) {
  const named = { win32: 'win64', linux: 'linux64', darwin: 'osx' }[platform];
  if (named === undefined) throw new Error(`no Steamworks binding for ${platform}`);
  return named;
}

/** Build the tree under `out` from the built outputs under `repo`; answers the app's program. */
export function packageElectron(out, repo = REPO, platform = process.platform) {
  const from = (...parts) => join(repo, ...parts);
  for (const needed of [
    from('desktop', 'node_modules', 'electron', 'dist'),
    from('desktop', 'electron', 'dist', 'main.cjs'),
    from('desktop', 'launcher', 'dist', 'index.html'),
    from('client', 'dist', 'index.html'),
    from('desktop', 'shell-core-wasm', 'pkg', 'shell_core_wasm.js'),
  ]) {
    if (!existsSync(needed))
      throw new Error(`${needed} is missing: run \`just desktop-build\` first`);
  }
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  cpSync(from('desktop', 'node_modules', 'electron', 'dist'), out, { recursive: true });
  // Electron's own sample app, which a packaged app replaces.
  rmSync(join(out, 'resources', 'default_app.asar'), { force: true });
  const app = join(out, 'resources', 'app');
  const copy = (...parts) => cpSync(from(...parts), join(app, ...parts), { recursive: true });
  copy('client', 'dist');
  copy('desktop', 'launcher', 'dist');
  copy('desktop', 'electron', 'dist');
  copy('desktop', 'electron', 'steam_appid.txt');
  copy('desktop', 'shell-core-wasm', 'pkg');
  copy('desktop', 'node_modules', 'steamworks.js');
  const binding = join(app, 'desktop', 'node_modules', 'steamworks.js', 'dist');
  for (const directory of readdirSync(binding)) {
    if (directory !== bindingDirectory(platform))
      rmSync(join(binding, directory), { recursive: true });
  }
  // The main file sits where the built app has it, so each path it reads beside itself holds.
  writeFileSync(
    join(app, 'package.json'),
    `${JSON.stringify({ name: 'monster-realm-desktop', version: '0.1.0', main: 'desktop/electron/dist/main.cjs' }, null, 2)}\n`,
  );
  const [stock, named] =
    platform === 'win32'
      ? ['electron.exe', 'monster-realm-desktop.exe']
      : ['electron', 'monster-realm-desktop'];
  renameSync(join(out, stock), join(out, named));
  return join(out, named);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const [out, repo = REPO] = process.argv.slice(2);
  if (out === undefined) {
    throw new Error('usage: node package-electron.mjs <output directory> [repository root]');
  }
  console.log(packageElectron(out, repo));
}
