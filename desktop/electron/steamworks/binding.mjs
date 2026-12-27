// The Steam binding the Electron app loads on Linux x64 and Windows x64 is the project's own build
// of steamworks.js: its source at one pinned commit with `binding.patch` applied, built with the
// source's own lock file and put where `require('steamworks.js')` finds the binary, in place of
// the one the npm package ships. The patch adds Steam's `GameOverlayActivated` callback to the
// binding's list, makes the callback pump do nothing while there is no Steam client, and makes
// the closure that reports the floating keyboard's dismissal ignore a receiver that has gone
// (docs/DECISIONS.md, "The Steam overlay's state comes from Steam's callback, through the
// project's own build of the binding"). Every other platform keeps the published binary. Steam's
// own library beside the binary stays the package's.
//
// A stamp beside the installed binary names the commit, the patch and the binary by hash; the
// binary is this checkout's build while all three match. `npm ci` brings the published binary
// back without a stamp, and a stamp does not match a patch or commit that changed after it.
//
// A finished build is kept outside the repository, in `CACHE`, under the commit and the patch's
// hash, with the lock file it was built from; every checkout with that commit and patch installs
// it from there. Nothing else is in that name: a build kept there is not made again for another
// toolchain or other build flags. The source is fetched and built in a scratch directory of the
// system's temporary directory, which is removed afterwards: cargo refuses a crate under this
// repository's workspace, and nothing fetched or built enters the tree.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));

/** The repository's root. */
export const ROOT = resolve(HERE, '..', '..', '..');

/** What the build fetches: one commit, by its full hash, never a branch or a tag. It is the
 *  commit of the binding's release 0.4.0, the version `desktop/package.json` installs. */
export const SOURCE = {
  url: 'https://github.com/ceifa/steamworks.js',
  commit: 'fa6c6af2a40dc3923f88d41c2912aa041dfffc6f',
};

/** The patch the source is built with. */
export const PATCH = join(HERE, 'binding.patch');

/** Where finished builds are kept, outside every checkout. */
export const CACHE = join(homedir(), '.cache', 'mr-steamworks');

const mainOf = (root) => join(root, 'desktop', 'electron', 'dist', 'main.cjs');

/** The Electron app's main-process bundle, whose `require('steamworks.js')` is the load path. */
export const MAIN = mainOf(ROOT);

const TARGETS = new Map([
  [
    'linux-x64',
    {
      folder: 'linux64',
      file: 'steamworksjs.linux-x64-gnu.node',
      library: 'libsteamworksjs.so',
      // The binary of the published 0.4.0 package. One with this hash is kept before it is
      // replaced, as what the load check is shown to fail on.
      published: '3d242b5905749b5ddee87e5754582b15c9f6dda4f28103524e57a5e682f28b24',
    },
  ],
  [
    'win32-x64',
    {
      folder: 'win64',
      file: 'steamworksjs.win32-x64-msvc.node',
      library: 'steamworksjs.dll',
    },
  ],
]);

/** The build of ours for a platform: the package's folder and file name for its binary, and the
 *  library cargo leaves. `undefined` where the app keeps the published binary. */
export function target(platform, arch) {
  return TARGETS.get(`${platform}-${arch}`);
}

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const hashOf = (path) => sha256(readFileSync(path));

/** What `require('steamworks.js')` in the bundle at `main` loads: the package's entry, the
 *  binary that entry requires on this platform, and the stamp beside it. `main` need not exist. */
export function loaded(main = MAIN, platform = process.platform, arch = process.arch) {
  const built = target(platform, arch);
  if (built === undefined) {
    throw new Error(`the project builds no Steam binding for ${platform} ${arch}`);
  }
  let entry;
  try {
    entry = createRequire(main).resolve('steamworks.js');
  } catch {
    throw new Error(
      `steamworks.js is not installed where ${main} loads it: run \`just desktop-install\``,
    );
  }
  const binary = join(dirname(entry), 'dist', built.folder, built.file);
  return { entry, binary, stamp: `${binary}.mr-build.json` };
}

/** Where the build of `commit` with the patch of hash `patchHash` is kept. */
const keyDir = (cache, commit, patchHash) =>
  join(cache, `${commit.slice(0, 12)}-${patchHash.slice(0, 12)}`);

/** Where the lock file of the build for a commit and patch is kept: what `cargo audit` reads. */
export function lockFile({ source = SOURCE, patch = PATCH, cache = CACHE } = {}) {
  return join(keyDir(cache, source.commit, hashOf(patch)), 'Cargo.lock');
}

/** Copy `from` to `to`, which appears whole or not at all, also after a power cut. */
function place(from, to) {
  mkdirSync(dirname(to), { recursive: true });
  const part = `${to}.${process.pid}.part`;
  copyFileSync(from, part);
  const file = openSync(part, 'r+');
  try {
    fsyncSync(file);
  } finally {
    closeSync(file);
  }
  renameSync(part, to);
}

/** Whether the stamp names `ours` and the binary that is there. A missing or unreadable stamp or
 *  binary is not current. */
function isCurrent(binary, stamp, ours) {
  try {
    const said = JSON.parse(readFileSync(stamp, 'utf8'));
    return (
      said?.commit === ours.commit && said.patch === ours.patch && said.binary === hashOf(binary)
    );
  } catch {
    return false;
  }
}

// The variables by which git is told which repository it is in (`git rev-parse
// --local-env-vars`). A hook or `git rebase --exec` sets them, and git would then fetch into the
// repository they name instead of the scratch one.
const GIT_LOCAL = [
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_CONFIG',
  'GIT_CONFIG_PARAMETERS',
  'GIT_CONFIG_COUNT',
  'GIT_OBJECT_DIRECTORY',
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_IMPLICIT_WORK_TREE',
  'GIT_GRAFT_FILE',
  'GIT_INDEX_FILE',
  'GIT_NO_REPLACE_OBJECTS',
  'GIT_REPLACE_REF_BASE',
  'GIT_PREFIX',
  'GIT_SHALLOW_FILE',
  'GIT_COMMON_DIR',
];
// The Steamworks SDK the binding's Steam crate links, when set; the build links the SDK that
// crate carries.
const CARGO_FOREIGN = ['STEAM_SDK_LOCATION'];

const environmentWithout = (names) =>
  Object.fromEntries(Object.entries(process.env).filter(([name]) => !names.includes(name)));

function run(tool, args, options) {
  const done = spawnSync(tool, args, { ...options, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (done.error) throw new Error(`${tool} could not be run: ${done.error.message}`);
  return done;
}

const lastLines = (text, count) => text.trimEnd().split('\n').slice(-count).join('\n');

/** Fetch the commit, apply the patch (`patchBytes`, read from `patch`) and build, in a scratch
 *  directory; leave the source's lock file and then the library in `dir`. The scratch directory
 *  goes either way. */
function build({ root, source, patch, patchBytes, dir, built }) {
  const scratch = mkdtempSync(join(tmpdir(), 'mr-steamworks-build-'));
  try {
    const src = join(scratch, 'src');
    mkdirSync(src);
    // The bytes the build is named by are the bytes applied, whatever happens to the file.
    const applied = join(scratch, 'binding.patch');
    writeFileSync(applied, patchBytes);
    const env = environmentWithout(GIT_LOCAL);
    const git = (why, ...args) => {
      const done = run('git', args, { cwd: src, env });
      if (done.status !== 0) throw new Error(`${why}: ${done.stderr.trim()}`);
      return done.stdout.trim();
    };
    const pinned = `${source.url} at ${source.commit}`;
    git(`no repository could be made in ${src}`, 'init', '-q');
    // The patch is LF, and so must the files it is applied to be, whatever this machine's git
    // does to line endings.
    git(`no repository could be made in ${src}`, 'config', 'core.autocrlf', 'false');
    const unfetched = `the pinned source could not be fetched (${pinned})`;
    git(unfetched, 'fetch', '-q', '--depth', '1', source.url, source.commit);
    git(unfetched, 'checkout', '-q', '--detach', 'FETCH_HEAD');
    const head = git(unfetched, 'rev-parse', 'HEAD');
    if (head !== source.commit) {
      throw new Error(
        `${source.url} gave ${head} for ${source.commit}, which is not the pinned commit: the pin is a full commit hash`,
      );
    }
    git(`the patch ${patch} does not apply to ${pinned}`, 'apply', '--whitespace=nowarn', applied);

    const command = [
      'build',
      '--release',
      '--locked',
      '--manifest-path',
      join(src, 'Cargo.toml'),
      '--target-dir',
      join(scratch, 'target'),
    ];
    // Run from the repository's root, so its toolchain pin applies.
    const cargo = run('cargo', command, { cwd: root, env: environmentWithout(CARGO_FOREIGN) });
    if (cargo.status !== 0) {
      throw new Error(
        `the build failed (cargo ${command.slice(0, 3).join(' ')}, status ${cargo.status}):\n${lastLines(cargo.stderr, 60)}`,
      );
    }
    const library = join(scratch, 'target', 'release', built.library);
    if (!existsSync(library)) throw new Error(`the build left no library at ${library}`);
    place(join(src, 'Cargo.lock'), join(dir, 'Cargo.lock'));
    // Last: the library's presence is what says this build is finished.
    place(library, join(dir, built.file));
  } finally {
    rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

/**
 * Make this checkout's build the binary the app loads. `root` is the repository: cargo runs there
 * and the package must be inside it. Answers `{ outcome: 'unsupported' }` on a platform with no
 * build of ours, `{ outcome: 'current', binary }` when the stamp is valid (nothing is run), and
 * `{ outcome: 'installed', binary, built }` otherwise, `built` saying whether git and cargo ran
 * or the cache already held the library.
 *
 * A binary that is not current is taken out of the load path before anything is fetched or
 * built, so a run that then throws (the fetch, the patch, the build, the cache) leaves the
 * package with no binary: `require('steamworks.js')` then fails, which the app takes as no
 * Steam, and neither the published binary nor an older build stands in for this one. Two
 * refusals come before that and touch nothing: a package linked from outside `root`, which is
 * another checkout's, and a patch that cannot be read. A binary the system will not delete (on
 * Windows, one a running app has loaded) fails the run where it is.
 */
export function install({
  root = ROOT,
  main = mainOf(root),
  source = SOURCE,
  patch = PATCH,
  cache = CACHE,
  platform = process.platform,
  arch = process.arch,
} = {}) {
  const built = target(platform, arch);
  if (built === undefined) return { outcome: 'unsupported' };
  const { entry, binary, stamp } = loaded(main, platform, arch);
  if (!entry.startsWith(realpathSync(root) + sep)) {
    throw new Error(
      `${dirname(entry)} is outside ${root}: the package is linked from another checkout, whose Steam binding this would replace`,
    );
  }
  const patchBytes = readFileSync(patch);
  const ours = { commit: source.commit, patch: sha256(patchBytes) };
  if (isCurrent(binary, stamp, ours)) return { outcome: 'current', binary };

  rmSync(stamp, { force: true });
  if (existsSync(binary)) {
    try {
      if (hashOf(binary) === built.published) place(binary, join(cache, 'published', built.file));
    } finally {
      // Also when the copy could not be kept: the binary goes whatever else fails.
      rmSync(binary);
    }
  }
  const dir = keyDir(cache, ours.commit, ours.patch);
  const library = join(dir, built.file);
  const toBuild = !existsSync(library);
  if (toBuild) build({ root, source, patch, patchBytes, dir, built });
  place(library, binary);
  writeFileSync(stamp, `${JSON.stringify({ ...ours, binary: hashOf(binary) })}\n`);
  return { outcome: 'installed', binary, built: toBuild };
}

/** The verdict on what the load check saw with no Steam client running: one line per failure,
 *  none when the binding is the patched build. `callbacks` are the names the binding lists and
 *  `init` is `'threw'` or `'returned'`. */
export function judge({ callbacks, init }) {
  const failures = [];
  if (!callbacks.includes('GameOverlayActivated')) {
    failures.push('GameOverlayActivated is not among the callbacks');
  }
  if (init !== 'threw') {
    failures.push('init returned: a Steam client is running, and this check needs none');
  }
  return failures;
}
