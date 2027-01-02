import { type ChildProcess, execFile, spawn, spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync, randomBytes, X509Certificate } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { type AddressInfo, connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  type Browser,
  chromium,
  expect,
  type Page,
  type Request as PageRequest,
  test,
} from '@playwright/test';
import type { BeyondListener, HostGate } from '../../desktop/electron/src/hostGate';
import type { Door } from '../../desktop/electron/src/worldDoor';
import { t, tf } from '../src/ui/i18n/resolver';
import { assertDevPublishTarget } from './global-setup';

// browser-bind.spec.ts: a browser that opened a friends server's page by its address signs in at
// the account service, comes back to that page with a ticket for that address, and hands the
// ticket to the world. One flow runs in a world open to everyone; in the other the world has a
// password, which the page asks for before it connects and does not ask for after the sign-in.
// The flow in the open world also holds back the client's chunks and its wasm at the return, and
// shows that the page's entry script alone takes the code off the address; at its end it opens the
// return twice more with a part of the client that cannot load, and the code leaves the address
// there too.
//
// THE RIG lives in this file and starts everything in `beforeAll`:
//   1. the suite's module, published with its data deleted to a database of the rig's own,
//      `<VITE_STDB_DB>-browser-bind`: the artefact MR_DEV_MODULE_WASM names, refused unless its
//      build profile is `test`, or without that variable an `open_join` build of server-module;
//   2. the account service (`local-dev` profile) on port 4455 with a data directory of this run,
//      and one dev account that owns the game; the rig refuses to start when anything answers on
//      that port;
//   3. the gate's rules as wasm (`just desktop-wasm`), which the gate's modules load when they are
//      imported: they are imported after the recipe, inside `beforeAll`;
//   4. a production build of the client that names the account service and the rig's database, in
//      a directory of this run;
//   5. the door of the world: the desktop shell's own, with a password made for this run. Its
//      owner is the `spacetime` CLI, which published the database and so owns the world. A test
//      sets the rule, `open` or `password`, in the world and at the door together, and puts
//      `open` back;
//   6. the gate, in this process, in front of the rig's database, listening with TLS under a
//      public-looking name and asking that door;
//   7. a Chromium that maps that name to loopback and trusts the one key the gate serves.
// Nothing starts at import.
//
// The database has its own name because the page is a production build, which refuses the
// development database's name `monster-realm`: the name of the suite's database in CI.
//
// The suite's module names an account service on the internet, and the rig's world has no name:
// `check_account` refuses before it sends anything, so the page does not join and the ticket is
// not spent. Both tests show the world's refusal on the page, and the one in the open world asks
// the local service about the ticket itself. The rig gives the world no name: with one, the module would call the internet.
//
// No failure message holds a password, a token, a code, a verifier or a ticket.

interface RigChild {
  readonly label: string;
  readonly proc: ChildProcess;
  output: string;
  ended: string | undefined;
}

interface DevAccount {
  readonly email: string;
  readonly password: string;
  readonly sub: string;
}

type RigRule = 'open' | 'password';

interface RigDoor {
  readonly door: Door;
  /** Put the world and its door under `rule`. */
  setRule(rule: RigRule): Promise<void>;
  /** Move the door's clock one attempts window ahead, so one visit's tries never count against
   *  the next. */
  newVisit(): void;
  close(): Promise<void>;
}

/** One request of a page, as the password flow keeps it. Never put in a failure message whole. */
interface SeenRequest {
  readonly method: string;
  readonly url: string;
  readonly body: string;
  readonly authorized: boolean;
}

interface Rig {
  readonly browser: Browser;
  readonly service: RigChild;
  readonly door: RigDoor;
  readonly account: DevAccount;
  /** The page's `host:port`. */
  readonly authority: string;
  /** The page's origin. */
  readonly origin: string;
  readonly server: string;
  readonly db: string;
}

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const CLIENT_DIR = join(REPO_ROOT, 'client');
const ACCOUNT_DIR = join(REPO_ROOT, 'account-service');

const SERVICE_PORT = 4455;
const SERVICE_ORIGIN = `http://localhost:${SERVICE_PORT}`;
const DISCOVERY_URL = `${SERVICE_ORIGIN}/.well-known/openid-configuration`;
const BIND_URL = `${SERVICE_ORIGIN}/bind`;
const REDEEM_URL = `${SERVICE_ORIGIN}/bind/redeem`;
const PAGE_HOST = 'bind-e2e.example.com';
const VERIFIER_KEY = 'mr.bindVerifier.v1';
/** The word the rig's world asks for, made for this run. */
const DOOR_WORD = randomBytes(9).toString('base64url');
/** The refusal of `check_account` in a world without a name (server-module account_checks.rs). */
const WORLD_UNNAMED = 'this world has no name to check an account under';
/** 32 bytes as unpadded base64url: a challenge, and a ticket. */
const TOKEN_SHAPE = /^[A-Za-z0-9_-]{43}$/;
/** The prefixes of the keys the client keeps credentials under. */
const CREDENTIAL_KEY_PREFIXES: readonly string[] = [
  'mr.authToken.v1',
  'mr.authKind.v1',
  'mr.oidcFlow.v1',
  'mr.claimCode.v1',
  VERIFIER_KEY,
];

/** How much of a child's output is kept for an error message. */
const OUTPUT_KEPT = 6_000;

const children = new Set<RigChild>();
/** Values that are replaced in everything this file reports. */
const hidden = new Set<string>();
let exitHandlerInstalled = false;

/** `text` with the held secrets, `password=` lines and anything shaped like a JWT replaced. */
function redact(text: string): string {
  let shown = text;
  for (const value of hidden) shown = shown.replaceAll(value, '(hidden)');
  return shown
    .replace(/^password=.*$/gm, 'password=(hidden)')
    .replace(/#code=[A-Za-z0-9_-]+/g, '#code=(hidden)')
    .replace(/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g, '(token hidden)');
}

/** The last part of `text`, redacted. */
function tail(text: string): string {
  return redact(text).slice(-OUTPUT_KEPT);
}

/** Run a command to its end without a shell; throw naming it, its status and its output tail. */
function run(
  label: string,
  command: string,
  args: readonly string[],
  options: { readonly cwd: string; readonly env?: NodeJS.ProcessEnv; readonly timeoutMs: number },
): string {
  const result = spawnSync(command, [...args], {
    cwd: options.cwd,
    env: options.env ?? process.env,
    encoding: 'utf8',
    timeout: options.timeoutMs,
    maxBuffer: 256 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const stdout = result.stdout ?? '';
  const output = `${stdout}\n${result.stderr ?? ''}`;
  const shown = `\`${command} ${args.join(' ')}\` (in ${options.cwd})`;
  if (result.error !== undefined) {
    throw new Error(
      `${label}: ${shown} did not run to its end: ${result.error.message}\n${tail(output)}`,
    );
  }
  if (result.status !== 0) {
    const how = result.status === null ? `signal ${result.signal}` : `status ${result.status}`;
    throw new Error(`${label}: ${shown} ended with ${how}\n${tail(output)}`);
  }
  return stdout;
}

/** Start a long-lived child in its own process group, keeping the tail of its output. */
function startChild(
  label: string,
  command: string,
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): RigChild {
  const proc = spawn(command, [...args], {
    cwd,
    env,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const child: RigChild = { label, proc, output: '', ended: undefined };
  const keep = (chunk: Buffer): void => {
    child.output = (child.output + chunk.toString('utf8')).slice(-OUTPUT_KEPT);
  };
  proc.stdout?.on('data', keep);
  proc.stderr?.on('data', keep);
  proc.on('error', (err) => {
    child.ended ??= `failed to start: ${err.message}`;
  });
  proc.on('exit', (code, signal) => {
    child.ended ??= code === null ? `ended by signal ${signal}` : `exited with status ${code}`;
  });
  children.add(child);
  return child;
}

/** Send `signal` to the process group led by `pid`; a group that has ended is left alone. */
function signalGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch {
    // The group has ended.
  }
}

/** Stop a child's whole process group: SIGTERM, up to five seconds, then SIGKILL. */
async function stopChild(child: RigChild): Promise<void> {
  const pid = child.proc.pid;
  children.delete(child);
  if (pid === undefined) return;
  signalGroup(pid, 'SIGTERM');
  const until = Date.now() + 5_000;
  // e2e-lint-ok: polls for the end of a child process the rig started; there is no page to wait on
  while (child.ended === undefined && Date.now() < until) await sleep(100);
  signalGroup(pid, 'SIGKILL');
}

/** At process exit, kill every child group still running. */
function installExitHandler(): void {
  if (exitHandlerInstalled) return;
  exitHandlerInstalled = true;
  process.on('exit', () => {
    for (const child of children) {
      if (child.proc.pid !== undefined) signalGroup(child.proc.pid, 'SIGKILL');
    }
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((done) => {
    // e2e-lint-ok: the pause between two polls of a process or a port of the rig, not of a page
    setTimeout(done, ms);
  });
}

/** Throw, naming the port, when something already accepts a connection on it. */
async function refuseTakenPort(port: number, what: string): Promise<void> {
  for (const host of ['127.0.0.1', '::1']) {
    const open = await new Promise<boolean>((done) => {
      const socket = connect({ host, port });
      const answer = (value: boolean): void => {
        socket.destroy();
        done(value);
      };
      socket.setTimeout(1_000);
      socket.once('connect', () => answer(true));
      socket.once('error', () => answer(false));
      socket.once('timeout', () => answer(false));
    });
    if (open) {
      throw new Error(
        `port ${port} already answers on ${host}: the rig starts ${what} there and takes no running one; stop whatever listens on ${port}`,
      );
    }
  }
}

/** Two different free ports of 127.0.0.1. */
async function twoFreePorts(): Promise<readonly [number, number]> {
  const open = (): Promise<ReturnType<typeof createServer>> =>
    new Promise((done, fail) => {
      const server = createServer();
      server.once('error', fail);
      server.listen(0, '127.0.0.1', () => done(server));
    });
  const first = await open();
  const second = await open();
  const ports = [
    (first.address() as AddressInfo).port,
    (second.address() as AddressInfo).port,
  ] as const;
  for (const server of [first, second]) {
    await new Promise<void>((done) => {
      server.close(() => done());
    });
  }
  return ports;
}

/** Wait until `url` answers 200 and `accept` takes the answer, while `child` is alive. */
async function waitReady(
  child: RigChild,
  url: string,
  timeoutMs: number,
  accept: (res: Response) => Promise<void>,
): Promise<void> {
  const until = Date.now() + timeoutMs;
  let last = 'no answer yet';
  while (Date.now() < until) {
    if (child.ended !== undefined) {
      throw new Error(
        `${child.label} ${child.ended} before ${url} answered\n${tail(child.output)}`,
      );
    }
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(2_000) });
      if (res.status === 200) {
        await accept(res);
        return;
      }
      last = `status ${res.status}`;
    } catch (err) {
      last = (err as Error).message;
    }
    // e2e-lint-ok: polls the port of a server the rig started; there is no page to wait on
    await sleep(250);
  }
  throw new Error(
    `${child.label}: ${url} did not answer 200 within ${timeoutMs} ms (last: ${last})\n${tail(child.output)}`,
  );
}

/** The account service's environment: the inherited one without any account-service setting,
 *  then the profile and the data directory. */
function serviceEnv(dataDir: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(process.env)) {
    const upper = name.trim().toUpperCase();
    if (upper.startsWith('MR_ACCOUNT_') || upper.startsWith('MR_STEAM_')) continue;
    env[name] = value;
  }
  env.MR_ACCOUNT_PROFILE = 'local-dev';
  env.MR_ACCOUNT_DATA_DIR = dataDir;
  return env;
}

/** Make a dev account that owns the game; its generated password is held and never printed. */
function createAccount(email: string, dataDir: string): DevAccount {
  const label = `create-account ${email}`;
  const out = run(label, process.execPath, ['src/admin/cli.ts', 'create-account', email], {
    cwd: ACCOUNT_DIR,
    env: serviceEnv(dataDir),
    timeoutMs: 60_000,
  });
  const lines = out.split('\n').map((line) => line.trim());
  const printed = (name: string): string => {
    const line = lines.find((l) => l.startsWith(`${name}=`));
    const value = line?.slice(name.length + 1) ?? '';
    if (value === '') throw new Error(`${label}: no ${name} line in its output\n${tail(out)}`);
    return value;
  };
  if (printed('entitled') !== 'true') {
    throw new Error(`${label}: the account does not own the game\n${tail(out)}`);
  }
  const password = printed(['pass', 'word'].join(''));
  hidden.add(password);
  return { email, password, sub: printed('sub') };
}

/** The rig's own database and the SpacetimeDB host it is on, from the environment of the run. */
function rigTarget(): {
  readonly server: string;
  readonly db: string;
  readonly host: { readonly address: string; readonly port: number };
} {
  const server = process.env.STDB_SERVER?.trim() || 'local';
  const suiteDb = process.env.VITE_STDB_DB?.trim() || 'monster-realm';
  if (!/^[A-Za-z0-9][A-Za-z0-9:/._-]*$/.test(server)) {
    throw new Error('STDB_SERVER contains characters outside [A-Za-z0-9:/._-]');
  }
  if (!/^[A-Za-z0-9_][A-Za-z0-9_-]*$/.test(suiteDb)) {
    throw new Error('VITE_STDB_DB contains characters outside [A-Za-z0-9_-]');
  }
  const db = `${suiteDb}-browser-bind`;
  // e2e-lint-ok: the address the spacetime CLI's nickname `local` stands for, used only for it
  const url = new URL(server === 'local' ? 'http://127.0.0.1:3000' : server);
  if (url.protocol !== 'http:') {
    throw new Error('STDB_SERVER is neither `local` nor an http:// address the gate can reach');
  }
  return { server, db, host: { address: url.hostname, port: Number(url.port || '80') } };
}

/** Throw unless the module artefact at `path` carries the build profile the flow needs, `test`. */
function refuseWrongModule(path: string): void {
  let said: string | undefined;
  let unread = '';
  try {
    const artefact = new WebAssembly.Module(readFileSync(resolve(CLIENT_DIR, path)));
    const sections = WebAssembly.Module.customSections(artefact, 'mr_build_profile');
    if (sections.length === 1) {
      said = Buffer.from(sections[0] as ArrayBuffer)
        .toString('utf8')
        .split('\n')[0];
    }
  } catch (err) {
    unread = ` (it cannot be read as a WebAssembly module: ${(err as Error).message})`;
  }
  if (said === 'profile=test') return;
  const shown = said === undefined ? 'nothing' : JSON.stringify(said);
  throw new Error(
    `MR_DEV_MODULE_WASM: ${path} says ${shown} of its profile${unread}, ` +
      'and this flow needs profile=test. `just ci` leaves a `default` build at ' +
      '`target/wasm32-unknown-unknown/release/monster_realm_module.wasm`; ' +
      'build the right one with `cargo build -p monster-realm-module --release ' +
      '--target wasm32-unknown-unknown --features dev_reducers`',
  );
}

/** Publish the suite's module to the rig's database `db`, deleting the data it holds. */
function publishModule(server: string, db: string): void {
  const wasm = process.env.MR_DEV_MODULE_WASM;
  if (wasm === '') {
    throw new Error('MR_DEV_MODULE_WASM is set but empty: unset it or point it at the dev wasm');
  }
  if (wasm !== undefined) {
    refuseWrongModule(wasm);
    assertDevPublishTarget(server, db, wasm, process.env.MR_PLAYTEST_DB);
  }
  const source =
    wasm === undefined
      ? ['--module-path', '../server-module', '--build-options=--features open_join']
      : ['--bin-path', wasm];
  run(
    'module publish',
    'spacetime',
    ['publish', '-s', server, ...source, '--delete-data', '-y', db],
    // Without an artefact the publish is a cargo release build as well.
    { cwd: CLIENT_DIR, timeoutMs: wasm === undefined ? 900_000 : 180_000 },
  );
}

/** A `spacetime sql` table as column to cell records. */
function tableRows(stdout: string, label: string): Record<string, string>[] {
  const lines = stdout.split('\n').filter((l) => l.trim().length > 0);
  const header = lines.shift();
  const separator = lines.shift();
  if (header === undefined || separator === undefined || !/^[-+]+$/.test(separator.trim())) {
    throw new Error(`${label}: unrecognised spacetime sql table: ${stdout.slice(0, 300)}`);
  }
  const cols = header.split('|').map((c) => c.trim());
  return lines.map((line) => {
    const cells = line.split('|').map((c) => c.trim());
    return Object.fromEntries(cols.map((c, i) => [c, cells[i] ?? '']));
  });
}

/** An identity as lowercase hex without a `0x`. */
function bareHex(identity: string): string {
  const lower = identity.trim().toLowerCase();
  return lower.startsWith('0x') ? lower.slice(2) : lower;
}

/** The shell's door of the world `db`, whose owner acts through the `spacetime` CLI. Every call is
 *  asynchronous: the gate runs in this process. */
async function rigDoor(
  server: string,
  db: string,
  host: { readonly address: string; readonly port: number },
): Promise<RigDoor> {
  const { createDoor, ATTEMPTS_WINDOW_MS } = await import('../../desktop/electron/src/worldDoor');
  const { passwordHasher } = await import('../../desktop/electron/src/core');
  const hostUrl = `http://${host.address}:${host.port}`;
  const publicKeyPem = await (
    await fetch(`${hostUrl}/v1/identity/public-key`, { signal: AbortSignal.timeout(10_000) })
  ).text();
  const hasher = passwordHasher();
  const salt = randomBytes(16);
  const record = { salt, hash: await hasher.hash(DOOR_WORD, salt) };
  let rule: RigRule = 'open';
  let ahead = 0;
  const cli = (...args: string[]) =>
    promisify(execFile)('spacetime', [...args], {
      cwd: CLIENT_DIR,
      timeout: 15_000,
      encoding: 'utf8',
    });
  const setAccess = (next: RigRule, admit: readonly string[]) =>
    cli(
      'call',
      '-s',
      server,
      db,
      'set_world_access',
      JSON.stringify({ [next]: [] }),
      JSON.stringify(admit.map((identity) => [`0x${identity}`])),
    );
  const door = createDoor({
    rule: () => rule,
    open: () => true,
    publicKeyPem,
    password: () => record,
    hash: (word, withSalt) => hasher.hash(word, withSalt),
    nowMs: () => performance.now() + ahead,
    owner: {
      admitted: async (identity) => {
        const { stdout } = await cli('sql', '-s', server, db, 'SELECT * FROM world_admission');
        return tableRows(stdout, 'the door: admissions').some(
          (row) => bareHex(row.identity ?? '') === identity,
        );
      },
      admit: async (identity) => {
        if (identity !== undefined) {
          await setAccess(rule, [identity]);
          return { identity };
        }
        const made = (await (
          await fetch(`${hostUrl}/v1/identity`, {
            method: 'POST',
            signal: AbortSignal.timeout(10_000),
          })
        ).json()) as { identity?: unknown; token?: unknown };
        const who = bareHex(String(made.identity ?? ''));
        const token = String(made.token ?? '');
        if (token !== '') hidden.add(token);
        await setAccess(rule, [who]);
        return { identity: who, token };
      },
      checkAccount: () => Promise.reject(new Error('the rig relays no ticket')),
    },
  });
  return {
    door,
    setRule: async (next) => {
      await setAccess(next, []);
      rule = next;
    },
    newVisit: () => {
      ahead += ATTEMPTS_WINDOW_MS;
    },
    close: () => hasher.close(),
  };
}

/** Where the page's storage holds one of `words` or `token`; the answer quotes none of them. */
function storedSecrets(
  page: Page,
  words: readonly string[],
  token: string,
  tokenKey: string,
): Promise<{
  readonly device: boolean;
  readonly deviceCredentialKeys: number;
  readonly tabWords: boolean;
  readonly tabTokenAtItsKey: boolean;
  readonly tabTokenElsewhere: boolean;
}> {
  return page.evaluate(
    (given) => {
      const entries = (area: Storage): string[][] =>
        Object.keys(area).map((key) => [key, area.getItem(key) ?? '']);
      const holds = (entry: string[], values: readonly string[]): boolean =>
        entry.some((text) => values.some((value) => text.includes(value)));
      const device = entries(window.localStorage);
      const tab = entries(window.sessionStorage);
      return {
        device: device.some((entry) => holds(entry, [...given.words, given.token])),
        deviceCredentialKeys: device.filter(([key]) =>
          given.prefixes.some((prefix) => (key ?? '').startsWith(prefix)),
        ).length,
        tabWords: tab.some((entry) => holds(entry, given.words)),
        tabTokenAtItsKey: window.sessionStorage.getItem(given.tokenKey) === given.token,
        tabTokenElsewhere: tab.some(
          (entry) => entry[0] !== given.tokenKey && holds(entry, [given.token]),
        ),
      };
    },
    { words, token, tokenKey, prefixes: CREDENTIAL_KEY_PREFIXES },
  );
}

/** Whether `identity` has a `player` row. Asynchronous: the gate runs in this process. */
async function hasPlayer(rig: Rig, identity: string, label: string): Promise<boolean> {
  const { stdout } = await promisify(execFile)(
    'spacetime',
    ['sql', '-s', rig.server, rig.db, 'SELECT * FROM player'],
    { cwd: CLIENT_DIR, timeout: 15_000, encoding: 'utf8' },
  );
  return tableRows(stdout, label).some((row) => bareHex(row.identity ?? '') === identity);
}

/** The identity a SpacetimeDB token names. */
function identityOf(token: string): string {
  const claims = JSON.parse(
    Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8'),
  ) as { hex_identity?: unknown };
  return bareHex(String(claims.hex_identity ?? ''));
}

/** A value of the page's sessionStorage. */
function sessionValue(page: Page, key: string): Promise<string | null> {
  return page.evaluate((k) => window.sessionStorage.getItem(k), key);
}

/** The page's scripts and wasm that `holdAssets` keeps waiting. */
interface HeldAssets {
  /** How many chunks, and how many wasm files, the page has asked for. */
  chunks(): number;
  wasm(): number;
  /** Let the chunks, or the wasm, be answered from now on. */
  releaseChunks(): void;
  releaseWasm(): void;
  /** Remove the route and let everything go. */
  end(): Promise<void>;
}

/** Hold back every script of `origin`'s `/assets/` but the one at the path `entry`, and every
 *  wasm. */
async function holdAssets(page: Page, origin: string, entry: string): Promise<HeldAssets> {
  const barrier = () => {
    let open = (): void => undefined;
    const opened = new Promise<void>((done) => {
      open = () => done();
    });
    return { opened, open, asked: 0 };
  };
  const chunks = barrier();
  const wasm = barrier();
  await page.route(
    (url) =>
      url.origin === origin &&
      url.pathname.startsWith('/assets/') &&
      (url.pathname.endsWith('.wasm') || (url.pathname.endsWith('.js') && url.pathname !== entry)),
    async (route, request) => {
      const part = new URL(request.url()).pathname.endsWith('.wasm') ? wasm : chunks;
      part.asked += 1;
      await part.opened;
      await route.continue();
    },
  );
  return {
    chunks: () => chunks.asked,
    wasm: () => wasm.asked,
    releaseChunks: () => chunks.open(),
    releaseWasm: () => wasm.open(),
    end: async () => {
      // First the route: a handler whose request is gone by now then fails in silence.
      await page.unrouteAll({ behavior: 'ignoreErrors' });
      chunks.open();
      wasm.open();
    },
  };
}

/** Whether the page's address is the root of `origin`, with no query and no fragment. */
function atBareRoot(page: Page, origin: string): Promise<boolean> {
  return page.evaluate(
    (o) =>
      window.location.origin === o &&
      window.location.pathname === '/' &&
      !/[?#]/.test(window.location.href),
    origin,
  );
}

/** The origin of `url`, or '' when it has none to read. */
function originOf(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return '';
  }
}

/** The origin of the document `request` was sent from, or '' while its frame has none. */
function senderOrigin(request: PageRequest): string {
  try {
    return originOf(request.frame().url());
  } catch {
    return '';
  }
}

/** Run `work`; a failure names `step` and holds the service's redacted output. */
async function atStep<T>(step: string, service: RigChild, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (err) {
    throw new Error(
      `${step}: ${redact((err as Error).message)}\nthe account service's output:\n${tail(service.output)}`,
    );
  }
}

test.describe('a browser on a page that a friends server serves', () => {
  let rig: Rig | undefined;
  let browser: Browser | undefined;
  let service: RigChild | undefined;
  let gate: HostGate | undefined;
  let listener: BeyondListener | undefined;
  let door: RigDoor | undefined;
  const directories: string[] = [];

  const freshDirectory = (name: string): string => {
    const dir = mkdtempSync(join(tmpdir(), name));
    directories.push(dir);
    return dir;
  };

  test.beforeAll(async () => {
    // Covers the sum of the bounds below, with the publish that builds the module.
    test.setTimeout(2_200_000);
    installExitHandler();
    hidden.add(DOOR_WORD);
    const { server, db, host } = rigTarget();
    await refuseTakenPort(SERVICE_PORT, 'its own account service');
    publishModule(server, db);

    run('account install', 'just', ['account-install'], { cwd: REPO_ROOT, timeoutMs: 300_000 });
    const dataDir = freshDirectory('mr-browser-bind-accounts-');
    service = startChild(
      'the account service',
      process.execPath,
      ['src/server.ts'],
      ACCOUNT_DIR,
      serviceEnv(dataDir),
    );
    await waitReady(service, DISCOVERY_URL, 60_000, async (res) => {
      const doc = (await res.json()) as { issuer?: unknown };
      if (doc.issuer !== SERVICE_ORIGIN) {
        throw new Error(`the issuer on port ${SERVICE_PORT} is not the rig's own`);
      }
    });
    const account = createAccount(
      `owner-${randomBytes(6).toString('hex')}@browser-bind.test`,
      dataDir,
    );

    run('gate rules', 'just', ['desktop-wasm'], { cwd: REPO_ROOT, timeoutMs: 480_000 });
    const { startGate, gameOrigin } = await import('../../desktop/electron/src/hostGate');
    const { listBundleFiles } = await import('../../desktop/electron/src/bundleFiles');
    const { selfSignedCertificate } = await import('../../desktop/electron/src/worldCert');

    const dir = freshDirectory('mr-browser-bind-page-');
    run('client build', 'npx', ['vite', 'build', '--outDir', dir, '--emptyOutDir'], {
      cwd: CLIENT_DIR,
      env: {
        ...process.env,
        NODE_ENV: 'production',
        VITE_MR_WORLD_TICKET_ISSUER: SERVICE_ORIGIN,
        VITE_STDB_DB: db,
      },
      timeoutMs: 180_000,
    });
    if (!existsSync(join(dir, 'index.html'))) {
      throw new Error('client build: no index.html after the build');
    }

    const keyPem = generateKeyPairSync('ec', {
      namedCurve: 'P-256',
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    }).privateKey;
    const certPem = selfSignedCertificate(keyPem);
    const [loopbackPort, pagePort] = await twoFreePorts();
    const authority = `${PAGE_HOST}:${pagePort}`;
    door = await rigDoor(server, db, host);
    gate = await startGate({ port: loopbackPort, origin: gameOrigin(), db, host });
    listener = await gate.listenBeyond({
      address: '127.0.0.1',
      port: pagePort,
      names: [authority],
      certPem,
      keyPem,
      page: { dir, files: listBundleFiles(dir) },
      accountService: SERVICE_ORIGIN,
      door: door.door,
    });

    const spki = createHash('sha256')
      .update(new X509Certificate(certPem).publicKey.export({ type: 'spki', format: 'der' }))
      .digest('base64');
    browser = await chromium.launch({
      args: [
        `--host-resolver-rules=MAP ${PAGE_HOST} 127.0.0.1`,
        `--ignore-certificate-errors-spki-list=${spki}`,
      ],
    });
    rig = {
      browser,
      service,
      door,
      account,
      authority,
      origin: `https://${authority}`,
      server,
      db,
    };
  });

  test.afterAll(async () => {
    test.setTimeout(60_000);
    await browser?.close();
    await listener?.close();
    await gate?.close();
    await door?.close();
    if (service !== undefined) await stopChild(service);
    for (const dir of directories) rmSync(dir, { recursive: true, force: true });
  });

  test('signs in at the account service and comes back to the page with a ticket for that account under the address of the page acs-17.7 acs-19.1 acs-19.2', async () => {
    test.setTimeout(360_000);
    if (rig === undefined) throw new Error('the rig did not start (see beforeAll)');
    const r = rig;
    const { service: child } = r;
    let identity: string | undefined;
    let holding: HeldAssets | undefined;
    const context = await r.browser.newContext({ locale: 'en-US' });
    try {
      // What documents of the page's origin sent to the service, as method and path. The hops of
      // a redirect are the service's own answers, not requests of the page.
      const sent: string[] = [];
      context.on('request', (request) => {
        if (originOf(request.url()) !== SERVICE_ORIGIN || request.redirectedFrom() !== null) return;
        if (senderOrigin(request) !== r.origin && request.headers().origin !== r.origin) return;
        const { pathname, search } = new URL(request.url());
        sent.push(`${request.method()} ${pathname}${search === '' ? '' : '?(query)'}`);
      });
      const page = await context.newPage();
      let knocks = 0;
      page.on('request', (request) => {
        if (request.url() === `${r.origin}/v1/door`) knocks += 1;
      });

      // Step 1: the page is up at the world's gate, and nothing has started.
      await atStep('step 1, opening the page', child, () =>
        page.goto(`${r.origin}/`, { timeout: 30_000 }),
      );
      const title = page.locator('#menu-overlay .mr-frame-title');
      const signInTitle = title.filter({ hasText: t('claim.gate.signIn.title') });
      await expect(signInTitle, 'step 1: the gate asks for a sign-in').toBeVisible({
        timeout: 30_000,
      });
      // The first join of a server on a device shows the host notice beside the gate's own line.
      const line = page.locator('#menu-overlay .mr-frame-feedback');
      await expect(line, 'step 1: the line is the sentence of the gate').toHaveText(
        t('world.gate.signIn.body'),
      );
      await expect(
        page.locator('#menu-overlay #menu-notice'),
        'step 1: the notice says what the host can read',
      ).toHaveText(t('chrome.status.privateHostNotice'));
      const rows = page.locator('#menu-overlay #menu-rows [data-nav-key]');
      await expect(rows, 'step 1: the gate has one row').toHaveCount(1);
      await expect(rows, 'step 1: the row signs in').toContainText(t('world.gate.signIn.row'));
      const tokenKey = `mr.authToken.v1|${encodeURIComponent(`wss://${r.authority}`)}|${r.db}`;
      await atStep('step 1, the token of the tab', child, () =>
        page.waitForFunction((k) => window.sessionStorage.getItem(k) !== null, tokenKey, {
          timeout: 15_000,
        }),
      );
      const token = (await sessionValue(page, tokenKey)) ?? '';
      hidden.add(token);
      identity = identityOf(token);
      const own = identity;
      expect(own, 'step 1: the token names an identity').toMatch(/^[0-9a-f]{64}$/);
      expect(
        await hasPlayer(r, own, 'step 1: players'),
        'step 1: no player before the sign-in',
      ).toBe(false);
      expect(
        (await sessionValue(page, VERIFIER_KEY)) === null,
        'step 1: no verifier is kept before the press',
      ).toBe(true);
      expect(sent, 'step 1: nothing went to the account service before the press').toEqual([]);
      // Read from the served text: the running client adds preload links to its own document.
      const served = await atStep('step 1, the document as it is served', child, () =>
        page.evaluate(async () => {
          const html = await (await fetch('/')).text();
          const doc = new DOMParser().parseFromString(html, 'text/html');
          return {
            modules: Array.from(
              doc.querySelectorAll('script[type="module"]'),
              (script) => script.getAttribute('src') ?? '',
            ),
            preloads: doc.querySelectorAll('link[rel="modulepreload"]').length,
          };
        }),
      );
      expect(served.modules, 'step 1: the document names one module script').toEqual([
        expect.stringMatching(/^\/assets\/[^/]+\.js$/),
      ]);
      const [entryPath = ''] = served.modules;
      // Soft, so that a document with preloads still goes on to show what the return does.
      expect.soft(served.preloads, 'step 1: the document preloads no chunk').toBe(0);

      // Step 2: the press leaves by a form post of exactly three fields.
      const [start] = await atStep('step 2, the press leaves for the account service', child, () =>
        Promise.all([
          page.waitForRequest((request) => request.isNavigationRequest(), { timeout: 15_000 }),
          page.keyboard.press('Enter'),
        ]),
      );
      expect(
        `${start.method()} ${start.url()}`,
        'step 2: the next navigation posts to the bind',
      ).toBe(`POST ${BIND_URL}`);
      const form = new URLSearchParams(start.postData() ?? '');
      expect([...form.keys()].sort(), 'step 2: the fields of the form').toEqual([
        'challenge',
        'db',
        'return',
      ]);
      expect(form.get('return'), 'step 2: return is the origin of the page').toBe(r.origin);
      expect(form.get('db'), 'step 2: db is the database').toBe(r.db);
      expect(
        TOKEN_SHAPE.test(form.get('challenge') ?? ''),
        'step 2: the challenge is 43 base64url characters',
      ).toBe(true);

      // Step 3: the player signs in and consents at the service.
      await atStep('step 3, signing in at the account service', child, async () => {
        await page.waitForURL((url) => url.origin === SERVICE_ORIGIN, { timeout: 15_000 });
        await page.locator('#email').fill(r.account.email, { timeout: 15_000 });
        await page.locator('#password').fill(r.account.password, { timeout: 15_000 });
        await page.getByRole('button', { name: 'Sign in', exact: true }).click({ timeout: 15_000 });
      });
      await expect(
        page.locator('strong'),
        'step 3: the consent names the address of the page and the database',
      ).toHaveText([r.authority, r.db], { timeout: 15_000 });

      // Still step 3: the page comes back while its chunks, and then its wasm, have no answer. The
      // entry script alone takes the return, and the client has not started.
      const held = await holdAssets(page, r.origin, entryPath);
      holding = held;
      const knocksBefore = knocks;
      const expectReturnTaken = async (when: string): Promise<void> => {
        await expect
          .poll(() => atBareRoot(page, r.origin), {
            message: `step 3: ${when}, the page is at its root with no query and no fragment`,
            timeout: 10_000,
          })
          .toBe(true);
        expect(
          (await sessionValue(page, VERIFIER_KEY)) === null,
          `step 3: ${when}, the verifier is gone from the tab`,
        ).toBe(true);
        expect(sent, `step 3: ${when}, only the start went to the account service`).toEqual([
          'POST /bind',
        ]);
        expect(knocks - knocksBefore, `step 3: ${when}, the page has not asked the door`).toBe(0);
      };
      // The page's load waits for what is held, so the press does not wait for it.
      await atStep('step 3, Continue', child, () =>
        page
          .getByRole('button', { name: 'Continue', exact: true })
          .click({ timeout: 15_000, noWaitAfter: true }),
      );
      await expect
        .poll(() => held.chunks() > 0, {
          message: 'step 3: the page that came back asks for a chunk',
          timeout: 20_000,
        })
        .toBe(true);
      await expectReturnTaken('with no chunk answered');
      held.releaseChunks();
      await expect
        .poll(() => held.wasm() > 0, {
          message: 'step 3: the page that came back asks for the wasm',
          timeout: 20_000,
        })
        .toBe(true);
      await expectReturnTaken('with the wasm not answered');
      const [redeemed] = await atStep('step 3, the wasm and the redemption', child, () =>
        Promise.all([
          page.waitForResponse(
            (res) => res.url() === REDEEM_URL && res.request().method() === 'POST',
            { timeout: 30_000 },
          ),
          held.releaseWasm(),
        ]),
      );

      // Step 4: the page is back with a ticket, and the return left nothing behind.
      expect(redeemed.status(), 'step 4: the code is redeemed').toBe(200);
      expect(knocks > knocksBefore, 'step 4: the client that started asked the door').toBe(true);
      const answer = await atStep(
        'step 4, the body of the redemption',
        child,
        async () => (await redeemed.json()) as { ticket?: unknown },
      );
      const ticket = typeof answer.ticket === 'string' ? answer.ticket : '';
      if (ticket !== '') hidden.add(ticket);
      expect(TOKEN_SHAPE.test(ticket), 'step 4: the answer holds a ticket').toBe(true);
      const at = await page.evaluate(() => ({
        origin: window.location.origin,
        path: window.location.pathname,
        bare: !/[?#]/.test(window.location.href),
      }));
      expect(at, 'step 4: the page is at its root with no query and no fragment').toEqual({
        origin: r.origin,
        path: '/',
        bare: true,
      });
      expect(
        (await sessionValue(page, VERIFIER_KEY)) === null,
        'step 4: the verifier is gone from the tab',
      ).toBe(true);
      expect(
        (await sessionValue(page, tokenKey)) === token,
        'step 4: the tab kept its own token',
      ).toBe(true);
      const kept = await page.evaluate(
        (prefixes) =>
          Object.keys(window.localStorage).filter((key) => prefixes.some((p) => key.startsWith(p))),
        CREDENTIAL_KEY_PREFIXES,
      );
      expect(kept, 'step 4: no credential key on the device').toEqual([]);

      // Step 5: the page handed the ticket to the world on the tab's connection, and shows the
      // world's answer. Only `check_account` gives this reason, and the page calls it only with a
      // ticket. The world has no name, so it refuses and the tab's identity does not join.
      await expect(line, 'step 5: the line is the answer of the world').toHaveText(
        tf('world.gate.refused.body', { reason: WORLD_UNNAMED }),
        { timeout: 20_000 },
      );
      await expect(title, 'step 5: the gate is at the account check').toHaveText(
        t('world.gate.check.title'),
      );
      await expect(rows, 'step 5: the gate has one row').toHaveCount(1);
      await expect(rows, 'step 5: the row tries again').toContainText(t('world.gate.retry.row'));
      expect(
        await hasPlayer(r, own, 'step 5: players'),
        'step 5: a refused check makes no player',
      ).toBe(false);

      // Step 6: the page sent the service the start and the redemption, and nothing else.
      expect(sent, 'step 6: what the page sent to the account service').toEqual([
        'POST /bind',
        'POST /bind/redeem',
      ]);

      // Step 7: the service answers the ticket for that account under the address of the page.
      const name = `dns:${r.authority}/${r.db}`;
      const check = await atStep('step 7, asking the account service', child, () =>
        fetch(`${SERVICE_ORIGIN}/world/check`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ticket, names: [name], world: randomBytes(32).toString('hex') }),
          signal: AbortSignal.timeout(10_000),
        }),
      );
      expect(check.status, 'step 7: the service takes the ticket').toBe(200);
      const checked = (await check.json()) as { entitled?: unknown; name?: unknown };
      expect(
        { entitled: checked.entitled, name: checked.name },
        'step 7: the account owns the game, under the name of the page',
      ).toEqual({ entitled: true, name });
      await expect
        .poll(
          () => child.output.includes(`account-service: world-check sub=${r.account.sub} at=`),
          {
            message: 'step 7: the service checked the account that signed in',
            timeout: 5_000,
          },
        )
        .toBe(true);

      // Step 8: a return to a page whose client cannot start leaves no code in the address. Each
      // page loads one document, so its init script stores the verifier once.
      for (const { missing, lost } of [
        { missing: 'the wasm', lost: (path: string) => path.endsWith('.wasm') },
        {
          missing: 'every chunk but the entry',
          lost: (path: string) => path.endsWith('.js') && path !== entryPath,
        },
      ]) {
        const at = `step 8, without ${missing}`;
        const code = randomBytes(32).toString('base64url');
        const verifier = randomBytes(32).toString('base64url');
        hidden.add(code);
        hidden.add(verifier);
        const visit = await context.newPage();
        const messages: string[] = [];
        visit.on('console', (message) => {
          messages.push(message.text());
        });
        let uncaught = 0;
        visit.on('pageerror', (error) => {
          uncaught += 1;
          messages.push(`${error.message}\n${error.stack ?? ''}`);
        });
        let asked = 0;
        visit.on('request', (request) => {
          if (originOf(request.url()) === SERVICE_ORIGIN) asked += 1;
        });
        let aborted = 0;
        await visit.route(
          (url) =>
            url.origin === r.origin && url.pathname.startsWith('/assets/') && lost(url.pathname),
          async (route) => {
            aborted += 1;
            await route.abort();
          },
        );
        await visit.addInitScript(
          ([key, value]) => {
            window.sessionStorage.setItem(key, value);
          },
          [VERIFIER_KEY, verifier] as const,
        );
        await atStep(`${at}, opening the return`, child, () =>
          visit.goto(`${r.origin}/bind-return#code=${code}`, {
            timeout: 30_000,
            waitUntil: 'commit',
          }),
        );
        await expect
          .poll(() => aborted > 0, {
            message: `${at}: the page asked for what cannot load`,
            timeout: 20_000,
          })
          .toBe(true);
        await expect
          .poll(() => atBareRoot(visit, r.origin), {
            message: `${at}: the page is at its root with no query and no fragment`,
            timeout: 10_000,
          })
          .toBe(true);
        expect(
          (await sessionValue(visit, VERIFIER_KEY)) === null,
          `${at}: the verifier is gone from the tab`,
        ).toBe(true);
        // The failed start is an uncaught error of the page, so the checks below follow the failure.
        // The browser's own console line for a failed request can come earlier and does not count.
        await expect
          .poll(() => uncaught > 0, {
            message: `${at}: the page reports the failed start`,
            timeout: 10_000,
          })
          .toBe(true);
        await expect(
          visit.locator('#menu-overlay'),
          `${at}: the client did not start`,
        ).not.toBeVisible();
        expect(
          messages.some((text) => text.includes(code) || text.includes(verifier)),
          `${at}: no message of the page holds the code or the verifier`,
        ).toBe(false);
        expect(asked, `${at}: nothing went to the account service`).toBe(0);
        await visit.close();
      }
    } finally {
      await holding?.end();
      await context.close();
      if (identity !== undefined) {
        const gone = identity;
        await expect
          .poll(() => hasPlayer(r, gone, 'after the test: players'), {
            message: 'after the test: the closed browser leaves no player behind',
            timeout: 15_000,
          })
          .toBe(false);
      }
    }
  });

  test('asks for the password of the world, lets the identity the door admitted reach the sign-in, and comes back from it with no password asked acs-18.1', async () => {
    test.setTimeout(240_000);
    if (rig === undefined) throw new Error('the rig did not start (see beforeAll)');
    const r = rig;
    const { service: child } = r;
    const wrongWord = randomBytes(9).toString('base64url');
    hidden.add(wrongWord);
    const words = [DOOR_WORD, wrongWord];
    const holdsWord = (text: string): boolean => words.some((word) => text.includes(word));
    let identity: string | undefined;
    const context = await r.browser.newContext({ locale: 'en-US' });
    try {
      r.door.newVisit();
      await atStep('before the test, the rule password', child, () => r.door.setRule('password'));
      const seen: SeenRequest[] = [];
      context.on('request', (request) => {
        seen.push({
          method: request.method(),
          url: request.url(),
          body: request.postData() ?? '',
          authorized: request.headers().authorization !== undefined,
        });
      });
      const page = await context.newPage();
      const sockets: string[] = [];
      page.on('websocket', (socket) => {
        sockets.push(socket.url());
      });
      const messages: string[] = [];
      page.on('console', (message) => {
        messages.push(message.text());
      });
      const doorUrl = `${r.origin}/v1/door`;
      /** The door's requests among `requests`, without their bodies. */
      const knocks = (requests: readonly SeenRequest[]) =>
        requests
          .filter((request) => request.url === doorUrl)
          .map(({ method, body, authorized }) => ({ method, bare: body === '{}', authorized }));

      // Step 1: the page asks for the password before it opens a connection.
      await atStep('step 1, opening the page', child, () =>
        page.goto(`${r.origin}/`, { timeout: 30_000 }),
      );
      const title = page.locator('#menu-overlay .mr-frame-title');
      const line = page.locator('#menu-overlay .mr-frame-feedback');
      const rows = page.locator('#menu-overlay #menu-rows [data-nav-key]');
      const notice = page.locator('#menu-overlay #menu-notice');
      const entry = page.locator('#menu-overlay #menu-entry');
      const field = page.locator('#menu-overlay #menu-entry-input');
      await expect(title, 'step 1: the gate asks for the password').toHaveText(
        t('world.gate.door.title'),
        { timeout: 30_000 },
      );
      await expect(line, 'step 1: the line says the server has a password').toHaveText(
        t('world.gate.door.required.body'),
      );
      await expect(field, 'step 1: the field is shown').toBeVisible();
      await expect(field, 'step 1: the field has the focus').toBeFocused();
      await expect(rows, 'step 1: the gate has one row').toHaveCount(1);
      await expect(rows, 'step 1: the row sends the password').toContainText(
        t('world.gate.door.enter.row'),
      );
      await expect(notice, 'step 1: the notice says what the host can read').toBeVisible();
      await expect(notice, 'step 1: the notice says what the host can read').toHaveText(
        t('chrome.status.privateHostNotice'),
      );
      const tokenKey = `mr.authToken.v1|${encodeURIComponent(`wss://${r.authority}`)}|${r.db}`;
      expect(
        (await sessionValue(page, tokenKey)) === null,
        'step 1: the tab holds no token before the password',
      ).toBe(true);
      expect(sockets.length, 'step 1: no socket is opened before the password').toBe(0);
      expect(knocks(seen), 'step 1: one knock, with no password and no token').toEqual([
        { method: 'POST', bare: true, authorized: false },
      ]);

      // Step 2: a wrong word is refused, and the field is empty for the next one.
      await atStep('step 2, typing a wrong word', child, async () => {
        await page.keyboard.type(wrongWord);
        await page.keyboard.press('Enter');
      });
      await expect(line, 'step 2: the line says the password is wrong').toHaveText(
        t('world.gate.door.wrong.body'),
        { timeout: 20_000 },
      );
      // Compared as a boolean: a matcher on the value would print what the field holds.
      await expect
        .poll(async () => (await field.inputValue()) === '', {
          message: 'step 2: the field is empty',
          timeout: 5_000,
        })
        .toBe(true);
      await expect(field, 'step 2: the field has the focus').toBeFocused();
      expect(
        (await sessionValue(page, tokenKey)) === null,
        'step 2: the tab holds no token after a wrong password',
      ).toBe(true);
      expect(sockets.length, 'step 2: no socket is opened after a wrong password').toBe(0);

      // Step 3: the right word lets the tab in, as far as the sign-in of the world.
      await atStep('step 3, typing the right word', child, async () => {
        await page.keyboard.type(DOOR_WORD);
        await page.keyboard.press('Enter');
      });
      await expect(title, 'step 3: the gate asks for a sign-in').toHaveText(
        t('claim.gate.signIn.title'),
        { timeout: 45_000 },
      );
      await expect(line, 'step 3: the line is the sentence of the gate').toHaveText(
        t('world.gate.signIn.body'),
      );
      await expect(notice, 'step 3: the notice is still shown').toBeVisible();
      await expect(notice, 'step 3: the notice still says what the host can read').toHaveText(
        t('chrome.status.privateHostNotice'),
      );
      await expect(entry, 'step 3: the field is gone').toBeHidden();
      await expect(rows, 'step 3: the gate has one row').toHaveCount(1);
      await expect(rows, 'step 3: the row signs in').toContainText(t('world.gate.signIn.row'));
      const token = (await sessionValue(page, tokenKey)) ?? '';
      expect(token !== '', 'step 3: the tab holds a token').toBe(true);
      hidden.add(token);
      identity = identityOf(token);
      const own = identity;
      expect(own, 'step 3: the token names an identity').toMatch(/^[0-9a-f]{64}$/);
      expect(
        await hasPlayer(r, own, 'step 3: players'),
        'step 3: no player before the sign-in',
      ).toBe(false);

      const expectSecretsKept = async (step: string): Promise<void> => {
        const carried = seen.filter((request) => holdsWord(request.body));
        expect(
          words.map((word) => carried.some((request) => request.body.includes(word))),
          `${step}: both words are among the recorded requests`,
        ).toEqual([true, true]);
        expect(
          carried.every((request) => request.url === doorUrl),
          `${step}: a password went to the door of the page's origin alone`,
        ).toBe(true);
        expect(
          [...seen.map((request) => request.url), ...sockets].some(holdsWord),
          `${step}: no address holds a password`,
        ).toBe(false);
        expect(
          messages.some((text) => holdsWord(text) || text.includes(token)),
          `${step}: no console message holds a password or the token`,
        ).toBe(false);
        expect(
          await storedSecrets(page, words, token, tokenKey),
          `${step}: the token is under its key in the tab, and nothing else is kept`,
        ).toEqual({
          device: false,
          deviceCredentialKeys: 0,
          tabWords: false,
          tabTokenAtItsKey: true,
          tabTokenElsewhere: false,
        });
      };
      await expectSecretsKept('step 3');
      const admittedAt = seen.length;

      // Step 4: the player signs in and consents at the service.
      const [start] = await atStep('step 4, the press leaves for the account service', child, () =>
        Promise.all([
          page.waitForRequest((request) => request.isNavigationRequest(), { timeout: 15_000 }),
          page.keyboard.press('Enter'),
        ]),
      );
      expect(
        `${start.method()} ${start.url()}`,
        'step 4: the next navigation posts to the bind',
      ).toBe(`POST ${BIND_URL}`);
      await atStep('step 4, signing in at the account service', child, async () => {
        await page.waitForURL((url) => url.origin === SERVICE_ORIGIN, { timeout: 15_000 });
        await page.locator('#email').fill(r.account.email, { timeout: 15_000 });
        await page.locator('#password').fill(r.account.password, { timeout: 15_000 });
        await page.getByRole('button', { name: 'Sign in', exact: true }).click({ timeout: 15_000 });
      });
      await expect(
        page.locator('strong'),
        'step 4: the consent names the address of the page and the database',
      ).toHaveText([r.authority, r.db], { timeout: 15_000 });
      const [redeemed] = await atStep('step 4, Continue and the redemption', child, () =>
        Promise.all([
          page.waitForResponse(
            (res) => res.url() === REDEEM_URL && res.request().method() === 'POST',
            { timeout: 30_000 },
          ),
          page.getByRole('button', { name: 'Continue', exact: true }).click({ timeout: 15_000 }),
        ]),
      );
      expect(redeemed.status(), 'step 4: the code is redeemed').toBe(200);
      const answer = await atStep(
        'step 4, the body of the redemption',
        child,
        async () => (await redeemed.json()) as { ticket?: unknown },
      );
      if (typeof answer.ticket === 'string' && answer.ticket !== '') hidden.add(answer.ticket);

      // Step 5: the page is back, the door knew the tab's token, and the world answered the ticket.
      await expect(line, 'step 5: the line is the answer of the world').toHaveText(
        tf('world.gate.refused.body', { reason: WORLD_UNNAMED }),
        { timeout: 20_000 },
      );
      await expect(title, 'step 5: the gate is at the account check').toHaveText(
        t('world.gate.check.title'),
      );
      await expect(entry, 'step 5: no password is asked').toBeHidden();
      const at = await page.evaluate(() => ({
        origin: window.location.origin,
        path: window.location.pathname,
        bare: !/[?#]/.test(window.location.href),
      }));
      expect(at, 'step 5: the page is at its root with no query and no fragment').toEqual({
        origin: r.origin,
        path: '/',
        bare: true,
      });
      // The press of step 4 left the page, so a knock after it is one of the page that came back.
      expect(
        knocks(seen.slice(admittedAt)),
        'step 5: the page that came back knocked once, with the token and no password',
      ).toEqual([{ method: 'POST', bare: true, authorized: true }]);
      expect(
        seen.slice(admittedAt).some((request) => holdsWord(request.body)),
        'step 5: no password is sent after the door let the tab in',
      ).toBe(false);
      await expectSecretsKept('step 5');
    } finally {
      await context.close();
      await r.door.setRule('open');
      if (identity !== undefined) {
        const gone = identity;
        await expect
          .poll(() => hasPlayer(r, gone, 'after the test: players'), {
            message: 'after the test: the closed browser leaves no player behind',
            timeout: 15_000,
          })
          .toBe(false);
      }
    }
  });
});
