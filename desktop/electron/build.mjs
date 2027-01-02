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
//
// Every build also bundles the standalone server command (src/serverCli.ts) to dist/server.cjs,
// and fails if anything it imports reaches `electron` or `steamworks.js`: the command runs under
// plain Node. `--server-package=<dir> --host=<spacetimedb-standalone>` builds nothing: it puts
// what the last build left, the host binary with its licence, the client's production bundle and
// the rules crate's wasm build together in <dir> as the server package (docs/hosting.md), and
// refuses when that build embedded no module or a part is missing. `--desktop-package=<dir>
// --host=<spacetimedb-standalone>` does the same for the Electron app, laid out as installed
// (package.mjs).
//
// The telemetry endpoint is the client build's own value, `VITE_MR_OTLP_ENDPOINT`, read as that
// build reads it (the environment, then the client's `.env` files), so the page and its policy
// name one endpoint. The main process is built with it (`__MR_OTLP_ENDPOINT__`, `""` for none)
// and names its origin in the policy of a world whose player turned telemetry on. A value the
// shell's rules refuse, or one they read as another origin than the client posts to, fails the
// build.
//
// The account service a browser signs in at, when it opened a friends server by its address, is
// the client build's own value too, `VITE_MR_WORLD_TICKET_ISSUER`, read the same way. The main
// process and the server command are built with its origin (`__MR_WORLD_TICKET_ISSUER__`, `""`
// for none), and the listener a world opens to friends names it in the policy of the pages it
// serves. A value the shell's rules refuse, or one that is not written as its own origin, fails
// the build. It must be the service the embedded module asks about an account, which this build
// cannot check.
//
// The official server is named by four environment variables, all or none: `MR_OFFICIAL_URI` and
// `MR_OFFICIAL_DB` (where its game is), `MR_OFFICIAL_ISSUER` (the account service's origin) and
// `MR_OFFICIAL_CLIENT_ID` (this app's client id there). The main process is built with them
// (`__MR_OFFICIAL__`, `null` for none), and no page or client bundle supplies them: the game page
// is handed the address and the database in its document, and nothing of the account service.
// With none the app offers no official server. A part missing, an address the shell's rules
// refuse, an issuer that is not an `https:` origin (or `http:` on this computer) and a malformed
// client id fail the build.
//
// The account service that issues a world's one-use ticket is named by two more, both or neither:
// `MR_WORLD_ISSUER` (its origin) and `MR_WORLD_CLIENT_ID` (this app's client id there), checked
// as the official server's pair is. It must be the service the embedded module asks about an
// account, which this build cannot check: the module does not say. The main process is built with
// them (`__MR_WORLDS__`, `null` for none) and the game window's preload with whether there are
// any (`__MR_WORLD_TICKETS__`): with none no page is offered a ticket. The app holds one sign-in,
// so a build that names an official server too must name the same service for both.
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { build } from 'esbuild';
import { loadEnv } from 'vite';
import { packageElectron, placeHost } from './package.mjs';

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
    'server-package': { type: 'string' },
    'desktop-package': { type: 'string' },
    host: { type: 'string' },
  },
});
const moduleDir = here('./dist/module');

/** The server package in `dir`: the command's file at its top, and under `lib/server` the bundle
 *  with the module, the host and the page at the places the command looks for them beside itself
 *  (src/serverCli.ts). The rules crate's wasm build sits where the bundle resolves it from: two
 *  directories above the bundle (src/core.ts). */
function assembleServerPackage(dir, host) {
  const parts = {
    bundle: here('./dist/server.cjs'),
    module: moduleDir,
    host,
    page: here('../../client/dist'),
    rules: here('../shell-core-wasm/pkg'),
    licence: here('./licenses/SpacetimeDB-LICENSE.txt'),
  };
  for (const part of [parts.bundle, `${moduleDir}/module.json`, `${moduleDir}/module.wasm`]) {
    if (!existsSync(part)) {
      refuse(`${part} is missing: build with a module first (just server-package)`);
    }
  }
  for (const part of [
    parts.host,
    parts.licence,
    `${parts.page}/index.html`,
    `${parts.rules}/shell_core_wasm.js`,
    `${parts.rules}/shell_core_wasm_bg.wasm`,
  ]) {
    if (!statSync(part, { throwIfNoEntry: false })?.isFile()) refuse(`${part} is missing`);
  }
  const lib = join(dir, 'lib', 'server');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(lib, { recursive: true });
  copyFileSync(parts.bundle, join(lib, 'server.cjs'));
  cpSync(parts.module, join(lib, 'module'), { recursive: true });
  placeHost(host, join(lib, 'host'), basename(host), parts.licence);
  cpSync(parts.page, join(lib, 'page'), { recursive: true });
  cpSync(parts.rules, join(dir, 'shell-core-wasm', 'pkg'), { recursive: true });
  writeFileSync(join(dir, 'monster-realm-server.cjs'), "require('./lib/server/server.cjs');\n");
}

/** The Electron app laid out in `dir` as installed, with the host beside it. */
function assembleDesktopPackage(dir, host) {
  try {
    packageElectron(dir, undefined, undefined, host);
  } catch (error) {
    refuse(error instanceof Error ? error.message : String(error));
  }
}

const packages = { server: assembleServerPackage, desktop: assembleDesktopPackage };
const [kind, other] = Object.keys(packages).filter((k) => named[`${k}-package`] !== undefined);
if (other !== undefined) refuse('--server-package and --desktop-package are given one at a time');
if (kind !== undefined) {
  const dir = named[`${kind}-package`];
  if (named.host === undefined) {
    refuse(`--${kind}-package needs --host=<the spacetimedb-standalone binary>`);
  }
  // What is in the directory is replaced, so it is one of that name and no other.
  if (basename(dir) !== `monster-realm-${kind}`) {
    refuse(`--${kind}-package takes a directory named monster-realm-${kind}`);
  }
  packages[kind](dir, named.host);
  const { sha256, profile } = JSON.parse(readFileSync(`${moduleDir}/module.json`, 'utf8'));
  console.log(`desktop build: ${kind} package in ${dir}, with the ${profile} module ${sha256}`);
  process.exit(0);
}
if (named.host !== undefined) {
  refuse('--host was given with no --server-package and no --desktop-package');
}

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

/** The telemetry endpoint the client's production build was given; `''`: none. */
function telemetryEndpoint() {
  const named = loadEnv('production', here('../../client'), 'VITE_').VITE_MR_OTLP_ENDPOINT;
  const endpoint = (named ?? '').trim();
  if (endpoint === '') return '';
  // The same package the main process loads: one rule for the build and for the policy.
  const core = createRequire(import.meta.url)('../shell-core-wasm/pkg/shell_core_wasm.js');
  let origin;
  try {
    origin = core.telemetry_origin(endpoint);
  } catch (error) {
    refuse(`VITE_MR_OTLP_ENDPOINT is refused: ${error instanceof Error ? error.message : error}`);
  }
  let posted;
  try {
    posted = new URL(endpoint).origin;
  } catch {
    // Left undefined: no origin is equal to it.
  }
  if (posted !== origin) {
    refuse(
      posted === undefined
        ? 'VITE_MR_OTLP_ENDPOINT is no address the client can post to'
        : `VITE_MR_OTLP_ENDPOINT must be written as the origin the client posts to, ${posted}`,
    );
  }
  return endpoint;
}

/** The origin of the account service the client's production build signs a browser in at;
 *  `''`: none. */
function worldTicketIssuer() {
  // Read as the client reads it, untrimmed: the page posts to exactly this text.
  const issuer =
    loadEnv('production', here('../../client'), 'VITE_').VITE_MR_WORLD_TICKET_ISSUER ?? '';
  if (issuer === '') return '';
  // The same package the main process loads: one rule for the build and for the policy.
  const core = createRequire(import.meta.url)('../shell-core-wasm/pkg/shell_core_wasm.js');
  let origin;
  try {
    origin = core.account_service_origin(issuer);
  } catch (error) {
    refuse(
      `VITE_MR_WORLD_TICKET_ISSUER is refused: ${error instanceof Error ? error.message : error}`,
    );
  }
  // The page posts to the text it was built with, so that text must be the origin itself.
  if (issuer !== origin && issuer !== `${origin}/`) {
    refuse(
      `VITE_MR_WORLD_TICKET_ISSUER must be written as the origin the page posts to, ${origin}`,
    );
  }
  return origin;
}

/** Refuse an account service's origin or client id the app cannot sign in at. */
function checkAccountService(issuerName, issuer, clientIdName, clientId) {
  let parsed;
  try {
    parsed = new URL(issuer);
  } catch {
    // Left undefined: refused below.
  }
  const local = parsed?.hostname === 'localhost' || parsed?.hostname === '127.0.0.1';
  const reached = parsed?.protocol === 'https:' || (parsed?.protocol === 'http:' && local);
  if (parsed === undefined || parsed.origin !== issuer || !reached || parsed.port === '0') {
    refuse(
      `${issuerName} must be an origin as a URL parser writes it, https:// or http:// on localhost or 127.0.0.1, and not on port 0`,
    );
  }
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(clientId)) {
    refuse(`${clientIdName} must be 1 to 64 letters, digits, dots, hyphens and underscores`);
  }
}

/** The official server this build names; `null`: none. */
function officialServer() {
  const names = [
    'MR_OFFICIAL_URI',
    'MR_OFFICIAL_DB',
    'MR_OFFICIAL_ISSUER',
    'MR_OFFICIAL_CLIENT_ID',
  ];
  const given = names.map((name) => (process.env[name] ?? '').trim());
  const missing = names.filter((_name, index) => given[index] === '');
  if (missing.length === names.length) return null;
  if (missing.length > 0) {
    refuse(`the official server is named in part: set ${missing.join(' and ')} too, or none`);
  }
  const [uri, db, issuer, clientId] = given;
  const core = createRequire(import.meta.url)('../shell-core-wasm/pkg/shell_core_wasm.js');
  try {
    core.official_document(uri, db);
  } catch (error) {
    refuse(
      `MR_OFFICIAL_URI or MR_OFFICIAL_DB is refused: ${error instanceof Error ? error.message : error}`,
    );
  }
  checkAccountService('MR_OFFICIAL_ISSUER', issuer, 'MR_OFFICIAL_CLIENT_ID', clientId);
  return { uri, db, issuer, clientId };
}

/** The account service this build names for worlds' tickets; `null`: none. */
function worldService(official) {
  const names = ['MR_WORLD_ISSUER', 'MR_WORLD_CLIENT_ID'];
  const [issuer, clientId] = names.map((name) => (process.env[name] ?? '').trim());
  if (issuer === '' && clientId === '') return null;
  if (issuer === '' || clientId === '') {
    refuse(
      `the account service for worlds is named in part: set ${issuer === '' ? names[0] : names[1]} too, or neither`,
    );
  }
  checkAccountService(names[0], issuer, names[1], clientId);
  if (official !== null && (official.issuer !== issuer || official.clientId !== clientId)) {
    refuse(
      'MR_WORLD_ISSUER and MR_WORLD_CLIENT_ID must equal MR_OFFICIAL_ISSUER and MR_OFFICIAL_CLIENT_ID: the app holds one sign-in',
    );
  }
  return { issuer, clientId };
}

const official = officialServer();
console.log(
  official === null
    ? 'desktop build: no official server named; the launcher offers none'
    : `desktop build: the official server is ${official.uri} (${official.db}), signed in at ${official.issuer}`,
);
const worlds = worldService(official);
console.log(
  worlds === null
    ? 'desktop build: no account service named for worlds; no page is offered a ticket'
    : `desktop build: a world's ticket is asked for at ${worlds.issuer}, which must be the account service the embedded module asks`,
);

const ticketIssuer = worldTicketIssuer();
if (ticketIssuer === '') {
  console.log(
    'desktop build: the client names no account service for a browser; a world opened to friends serves no sign-in',
  );
} else {
  console.log(
    `desktop build: a browser that opens a friends server signs in at ${ticketIssuer}${
      ticketIssuer.startsWith('http://')
        ? ', which is on this computer: a browser on another machine cannot sign in there'
        : ''
    }`,
  );
}

const common = {
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node22',
  logLevel: 'info',
};
const shared = { ...common, outdir: here('./dist'), outExtension: { '.js': '.cjs' } };

await build({
  ...shared,
  entryPoints: { main: here('./src/main.ts') },
  external: ['electron', 'steamworks.js'],
  // `core.ts` resolves the wasm package from its own address, which a CommonJS bundle has only
  // as `__filename`.
  define: {
    'import.meta.url': '__mrFileUrl',
    __MR_OTLP_ENDPOINT__: JSON.stringify(telemetryEndpoint()),
    __MR_OFFICIAL__: JSON.stringify(official),
    __MR_WORLDS__: JSON.stringify(worlds),
    __MR_WORLD_TICKET_ISSUER__: JSON.stringify(ticketIssuer),
  },
  banner: { js: "const __mrFileUrl = require('node:url').pathToFileURL(__filename).href;" },
});

// The server command: the same rules as the main process, and nothing of a shell's windows.
await build({
  ...common,
  stdin: {
    contents: "import { run } from './src/serverCli.ts';\nrun();\n",
    resolveDir: here('.'),
    sourcefile: 'server-entry.ts',
    loader: 'ts',
  },
  outfile: here('./dist/server.cjs'),
  define: {
    'import.meta.url': '__mrFileUrl',
    __MR_WORLD_TICKET_ISSUER__: JSON.stringify(ticketIssuer),
  },
  banner: { js: "const __mrFileUrl = require('node:url').pathToFileURL(__filename).href;" },
  plugins: [
    {
      name: 'no-shell-imports',
      setup(bundle) {
        bundle.onResolve({ filter: /^(electron|steamworks\.js)(\/|$)/ }, ({ path, importer }) => ({
          errors: [{ text: `the server command must not import ${path} (from ${importer})` }],
        }));
      },
    },
  ],
});

// No banner: the sandbox gives a preload `electron` and no Node module.
await build({
  ...shared,
  entryPoints: {
    gamePreload: here('./src/gamePreload.ts'),
    launcherPreload: here('./src/launcherPreload.ts'),
  },
  external: ['electron'],
  define: { __MR_WORLD_TICKETS__: JSON.stringify(worlds !== null) },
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
