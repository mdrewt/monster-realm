// Bundle the Electron app's main process and its two preloads to electron/dist as CommonJS. A
// sandboxed preload can require nothing but `electron`, so each is one file. The wasm build of
// shell-core and steamworks.js stay outside the bundle: the first reads its `.wasm` beside
// itself, the second loads a native module.
//
// The module a world is created with is an input of this build, named by its hash:
// `--module=<wasm> --module-sha256=<hex> --module-profile=<world|test>` copies that file to
// dist/module/module.wasm and records its hash, its profile and this build's release ordinal in
// dist/module/module.json, after checking that the file has that hash and says it is that
// profile. With no `--module` the app embeds none, and a module an earlier build left is removed:
// nothing stands in for a module that was not named.
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { build } from 'esbuild';

const here = (path) => fileURLToPath(new URL(path, import.meta.url));

/** Which release this build is, counted from 1. The app refuses to open a world a build with a
 *  greater ordinal published last; one from a build with a lower or equal ordinal it upgrades
 *  when the module differs. Every release of the newest release line raises it by one in its own
 *  commit, whatever the release changed; a fix released on an older line keeps that line's
 *  number. It is never lowered. docs/DECISIONS.md "A world's upgrade is undone from a copy, by
 *  one file's say". */
const RELEASE_ORDINAL = 1;

const refuse = (why) => {
  console.error(`desktop build: ${why}`);
  process.exit(1);
};

const { values: named } = parseArgs({
  options: {
    module: { type: 'string' },
    'module-sha256': { type: 'string' },
    'module-profile': { type: 'string' },
  },
});
const moduleDir = here('./dist/module');
/** The checked module, written last of all: a build that fails leaves none beside the app. */
let embed;
rmSync(moduleDir, { recursive: true, force: true });
if (named.module === undefined) {
  if (named['module-sha256'] !== undefined || named['module-profile'] !== undefined) {
    refuse('a module hash or profile was given with no --module');
  }
  console.log('desktop build: no module embedded; this app can create and open no world');
} else {
  const sha256 = named['module-sha256'];
  const profile = named['module-profile'];
  if (sha256 === undefined || !/^[0-9a-f]{64}$/.test(sha256)) {
    refuse('--module needs --module-sha256=<64 lowercase hex>');
  }
  if (profile !== 'world' && profile !== 'test') {
    refuse('--module needs --module-profile=world or --module-profile=test');
  }
  let bytes;
  let sections;
  try {
    bytes = readFileSync(named.module);
    sections = WebAssembly.Module.customSections(new WebAssembly.Module(bytes), 'mr_build_profile');
  } catch (error) {
    refuse(`${named.module} cannot be read as a WebAssembly module: ${error.message}`);
  }
  const actual = createHash('sha256').update(bytes).digest('hex');
  if (actual !== sha256) refuse(`${named.module} has the SHA-256 ${actual}, not ${sha256}`);
  const said = sections.length === 1 ? Buffer.from(sections[0]).toString('utf8').split('\n') : [];
  if (said[0] !== `profile=${profile}`) {
    refuse(
      `${named.module} says ${JSON.stringify(said[0] ?? 'nothing')} of its profile, not profile=${profile}`,
    );
  }
  embed = { bytes, sha256, profile };
}

const shared = {
  outdir: here('./dist'),
  outExtension: { '.js': '.cjs' },
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node22',
  logLevel: 'info',
};

await build({
  ...shared,
  entryPoints: { main: here('./src/main.ts') },
  external: ['electron', 'steamworks.js'],
  // `core.ts` resolves the wasm package from its own address, which a CommonJS bundle has only
  // as `__filename`.
  define: { 'import.meta.url': '__mrFileUrl' },
  banner: { js: "const __mrFileUrl = require('node:url').pathToFileURL(__filename).href;" },
});

// No banner: the sandbox gives a preload `electron` and no Node module.
await build({
  ...shared,
  entryPoints: {
    gamePreload: here('./src/gamePreload.ts'),
    launcherPreload: here('./src/launcherPreload.ts'),
  },
  external: ['electron'],
});

if (embed !== undefined) {
  mkdirSync(moduleDir, { recursive: true });
  writeFileSync(`${moduleDir}/module.wasm`, embed.bytes);
  writeFileSync(
    `${moduleDir}/module.json`,
    `${JSON.stringify({ sha256: embed.sha256, profile: embed.profile, ordinal: RELEASE_ORDINAL })}\n`,
  );
  console.log(
    `desktop build: embedded the ${embed.profile} module ${embed.sha256} as release ${RELEASE_ORDINAL}`,
  );
}
