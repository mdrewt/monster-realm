// Lay the Electron app out as a player would have it installed, for the kit to measure: a size or
// a start is only like the Tauri package's when it is taken from that tree. The layout is the
// shipped package's (desktop/electron/package.mjs), with no host beside the app. Run after
// `just desktop-build`, on the system the package is for.
//
//   node package-electron.mjs <output directory> [repository root]
//
// The root defaults to the repository this file is in; a copy of the built outputs elsewhere (a
// directory on another system's own disk) is named instead.

import { packageElectron } from '../../desktop/electron/package.mjs';

const [out, repo] = process.argv.slice(2);
if (out === undefined) {
  throw new Error('usage: node package-electron.mjs <output directory> [repository root]');
}
console.log(packageElectron(out, repo));
