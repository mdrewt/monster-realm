import { execFileSync, spawn } from 'node:child_process';
import {
  createHash,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
  X509Certificate,
} from 'node:crypto';
import { once as emitted } from 'node:events';
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { type AddressInfo, connect as netConnect } from 'node:net';
import { networkInterfaces, tmpdir } from 'node:os';
import { basename, dirname, join, relative } from 'node:path';
import { type SecureVersion, connect as tlsConnect } from 'node:tls';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';
import { shellDriver } from './driver';

// server.spec.ts: the standalone server package, run by plain `node` from a copy outside the
// repository and seen from outside: what the command prints, its exit codes, sockets to this
// computer's own network address, the files under its directory, /proc, and SQL asked of the
// world's host as its owner.
//
// Each group keeps one directory of worlds. Its tests run in order, and everything a test started
// is ended after it. Linux only (/proc). No fixed sleep: every wait polls a predicate with a bound.

/** This computer's first IPv4 address beyond loopback: the one the worlds are opened on. */
const LAN =
  Object.values(networkInterfaces())
    .flatMap((list) => list ?? [])
    .find(({ family, internal }) => family === 'IPv4' && !internal)?.address ?? '';

test.skip(shellDriver().shell !== 'electron', 'the server package is tested once, with Electron');
test.skip(process.platform !== 'linux', 'these tests read /proc');
test.skip(LAN === '', 'this computer has no network address beyond loopback');

const REPO = fileURLToPath(new URL('../../', import.meta.url));
const BUILT = join(REPO, 'desktop', 'dist', 'monster-realm-server');
const SCRIPT = 'monster-realm-server.cjs';
const SAID = 'monster-realm-server: ';
const CHOOSE_FIRST = 'choose who may join first: Open or Password';
/** The origin of the game page in a friend's desktop app. */
const GAME_ORIGIN = 'mr://app';
/** A recorded module hash that is no build's. */
const OTHER_MODULE = '0'.repeat(64);
const HEX_64 = /^[0-9a-f]{64}$/;

/** What the worlds' hosts type as the password, and what a stranger guesses. */
const PHRASE = ['amber', 'fern', 'delta', 'owl'].join('-');
const GUESS = ['bracken', 'moss', 'heron'].join('-');

const EXIT_REFUSED = 1;
const EXIT_USAGE = 64;

const TEST_MS = 180_000;
/** How long a world may take to open. */
const OPEN_MS = 20_000;
/** How long a command that was told to stop, or that does one thing, may take to exit. */
const EXIT_MS = 20_000;
/** The same of a command that fails while a publish is held: well inside the 30 s it gives its
 *  host to stop. */
const FAULT_EXIT_MS = 15_000;
/** How long one request or connection may take. */
const REQUEST_MS = 15_000;
/** How long an orphaned host must outlive its command to count as one. */
const ORPHAN_MS = 1_000;
/** How far apart the two reads of an idle world are. */
const IDLE_MS = 2_000;
/** Tables of an idle world that may change by themselves, and tables there are to compare. */
const SET_ASIDE_MAX = 5;
const COMPARED_MIN = 10;

interface Endpoint {
  readonly address: string;
  readonly port: number;
}

interface Answer {
  readonly status: number;
  readonly body: string;
}

interface Exit {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
}

/** One run of the command: the leader of a process group of its own. */
interface Run {
  readonly pid: number;
  stdout(): string;
  stderr(): string;
  /** How it ended, once it has and all it printed was read. */
  exit(): Exit | undefined;
}

interface World {
  readonly root: string;
  readonly id: string;
  readonly name: string;
  readonly dir: string;
  /** The host's data directory: only a host of this world has it on its command line. */
  readonly data: string;
  readonly db: string;
  readonly port: number;
  /** Where it listens for friends, and its gate on loopback. */
  readonly beyond: Endpoint;
  readonly gate: Endpoint;
}

interface Serving {
  readonly run: Run;
  /** The invite as printed. */
  readonly invite: string;
}

let base: string | undefined;
const runs: Run[] = [];

function testBase(): string {
  if (base === undefined) throw new Error('the test directory was not made');
  return base;
}

const packageDir = (): string => join(testBase(), 'package');
const freshDir = (name: string): string => mkdtempSync(join(testBase(), `${name}-`));

// --- Waiting --------------------------------------------------------------------------------

/** Wait until `check` holds; `what` says, on a timeout, what did not happen. */
async function until(
  check: () => boolean | Promise<boolean>,
  ms: number,
  what: () => string,
): Promise<void> {
  try {
    await expect.poll(async () => check(), { timeout: ms, intervals: [20] }).toBe(true);
  } catch (error) {
    throw new Error(`within ${ms} ms: ${what()}`, { cause: error });
  }
}

/** Let pending I/O run between two looks. */
function yieldTurn(): Promise<void> {
  return new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
}

// --- Processes ------------------------------------------------------------------------------

/** What `read` gives, or `undefined` when the file or process went away. */
function unlessGone<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === 'ENOENT' || code === 'ESRCH') return undefined;
    throw error;
  }
}

function commandLine(pid: number): string[] {
  try {
    return readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0');
  } catch {
    // A process that ended, or one this user may not read.
    return [];
  }
}

/** Every process whose command line holds `text`. */
function processesHolding(text: string): number[] {
  return readdirSync('/proc')
    .filter((name) => /^\d+$/.test(name))
    .map(Number)
    .filter((pid) => commandLine(pid).some((arg) => arg.includes(text)));
}

/** The state and process group of `pid`, or `undefined` when there is no such process. */
function procState(pid: number): { state: string; group: number } | undefined {
  const stat = unlessGone(() => readFileSync(`/proc/${pid}/stat`, 'utf8'));
  if (stat === undefined) return undefined;
  const [state = '', , group = ''] = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  return { state, group: Number(group) };
}

/** Whether `pid` runs: an exited process nobody has reaped yet does not. */
function isAlive(pid: number): boolean {
  const state = procState(pid)?.state;
  return state !== undefined && state !== 'Z' && state !== 'X';
}

function killIfThere(pid: number): void {
  try {
    process.kill(pid, 'SIGKILL');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
  }
}

const hostsOf = (world: World): number[] => processesHolding(world.data);

/** The one host of `world`. */
function hostOf(world: World): number {
  const [pid, ...others] = hostsOf(world);
  if (pid === undefined || others.length > 0) {
    throw new Error(`the world has ${pid === undefined ? 0 : others.length + 1} hosts, not one`);
  }
  return pid;
}

/** Where the host of `world` listens, from its command line. */
function hostEndpoint(world: World): Endpoint {
  const args = commandLine(hostOf(world));
  const match = /^(127\.0\.0\.1):(\d+)$/.exec(args[args.indexOf('--listen-addr') + 1] ?? '');
  if (match === null) throw new Error(`the host names no address on 127.0.0.1: ${args.join(' ')}`);
  return { address: match[1] ?? '', port: Number(match[2]) };
}

/** The paths and sockets `pid` holds open. */
const openFiles = (pid: number): string[] =>
  (unlessGone(() => readdirSync(`/proc/${pid}/fd`)) ?? []).flatMap(
    (fd) => unlessGone(() => readlinkSync(`/proc/${pid}/fd/${fd}`)) ?? [],
  );

/** The file the host `pid` writes its stderr to. */
const hostLog = (pid: number): string => readlinkSync(`/proc/${pid}/fd/2`);

/** Remove the directory of a host's stderr file, which only the command that started it removes. */
function forgetHostLog(log: string | undefined): void {
  if (log !== undefined && basename(dirname(log)).startsWith('mr-host-')) {
    rmSync(dirname(log), { recursive: true, force: true });
  }
}

interface Listener extends Endpoint {
  readonly socket: string;
}

/** Every TCP listener of this computer. An IPv6 address is left as the kernel writes it. */
function listeners(): Listener[] {
  return ['tcp', 'tcp6'].flatMap((table) =>
    (unlessGone(() => readFileSync(`/proc/net/${table}`, 'utf8')) ?? '')
      .split('\n')
      .slice(1)
      .map((line) => line.trim().split(/\s+/))
      .filter((fields) => fields[3] === '0A')
      .map((fields) => {
        const [hex = '', port = ''] = (fields[1] ?? '').split(':');
        const address = table === 'tcp' ? Buffer.from(hex, 'hex').reverse().join('.') : `[${hex}]`;
        return { address, port: Number.parseInt(port, 16), socket: `socket:[${fields[9]}]` };
      }),
  );
}

const isLoopback = ({ address }: Endpoint): boolean => address.startsWith('127.');

/** Where the process `pid` listens. */
function listenersOf(pid: number): Endpoint[] {
  const held = new Set(openFiles(pid));
  return listeners()
    .filter(({ socket }) => held.has(socket))
    .map(({ address, port }) => ({ address, port }));
}

// --- The command ----------------------------------------------------------------------------

/** How the test's ends of the command's pipes differ from the usual. */
interface Pipes {
  /** Nobody reads its stdout: the reading end is closed before this turn of the test ends. */
  readonly unread?: boolean;
  /** The same of its stderr. */
  readonly errorsUnread?: boolean;
  /** Its stdin stays open after `input`, as a terminal nobody types at. */
  readonly inputOpen?: boolean;
}

/** Run the package's command on the worlds under `root`, `input` its whole standard input and
 *  `nodeArgs` Node's own arguments. Its environment is a path and an empty home, and it runs
 *  outside the repository. */
function command(
  root: string,
  args: readonly string[],
  input = '',
  pipes: Pipes = {},
  nodeArgs: readonly string[] = [],
): Run {
  const line = [...nodeArgs, join(packageDir(), SCRIPT), '--dir', root, ...args];
  const child = spawn(process.execPath, line, {
    stdio: ['pipe', 'pipe', 'pipe'],
    cwd: testBase(),
    env: { PATH: process.env.PATH, HOME: join(testBase(), 'home') },
    detached: true,
  });
  if (child.pid === undefined) throw new Error('the command did not start');
  let [stdout, stderr] = ['', ''];
  let exit: Exit | undefined;
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    stdout += chunk;
  });
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
    stderr += chunk;
  });
  child.on('close', (code, signal) => {
    exit = { code, signal, stdout, stderr };
  });
  // A command that ends without reading its input breaks the pipe.
  child.stdin.on('error', () => undefined);
  if (pipes.inputOpen === true) child.stdin.write(input);
  else child.stdin.end(input);
  // Closes this end's descriptor at once, the only one there is.
  if (pipes.unread === true) child.stdout.destroy();
  if (pipes.errorsUnread === true) child.stderr.destroy();
  const run: Run = {
    pid: child.pid,
    stdout: () => stdout,
    stderr: () => stderr,
    exit: () => exit,
  };
  runs.push(run);
  return run;
}

/** Wait until `run` has exited, for `ms` at most. */
async function exited(run: Run, ms = EXIT_MS): Promise<Exit> {
  const printed = (): string => `stdout: ${run.stdout()} stderr: ${run.stderr()}`;
  await until(
    () => run.exit() !== undefined,
    ms,
    () => `the command exits. ${printed()}`,
  );
  const exit = run.exit();
  if (exit === undefined) throw new Error('the command has not exited');
  return exit;
}

/** Run the command to its exit. */
const once = (root: string, args: readonly string[], input = ''): Promise<Exit> =>
  exited(command(root, args, input));

/** Look again and again until `run` has exited, at least once. */
async function watched(run: Run, look: () => void): Promise<Exit> {
  const end = Date.now() + EXIT_MS;
  do {
    look();
    if (Date.now() > end) throw new Error(`the command still runs. stderr: ${run.stderr()}`);
    await yieldTurn();
  } while (run.exit() === undefined);
  return exited(run);
}

/** The rest of the whole line of `run`'s output that starts with `<label>: `. */
const printedAs = (run: Run, label: string): string | undefined =>
  run
    .stdout()
    .split('\n')
    .slice(0, -1)
    .find((line) => line.startsWith(`${label}: `))
    ?.slice(label.length + 2);

const startArguments = (world: World, options: readonly string[]): string[] => [
  'start',
  world.id,
  '--address',
  LAN,
  ...options,
];

/** Start `world` and wait for its invite; a command that exits first fails with what it said. */
const serve = (world: World, options: readonly string[], input = ''): Promise<Serving> =>
  opened(command(world.root, startArguments(world, options), input));

/** Wait for the invite a start prints; a command that exits first fails with what it said. */
async function opened(run: Run): Promise<Serving> {
  await until(
    () => printedAs(run, 'invite') !== undefined || run.exit() !== undefined,
    OPEN_MS,
    () => `the world opens. stderr: ${run.stderr()}`,
  );
  const invite = printedAs(run, 'invite');
  if (invite === undefined) throw new Error(`the world did not open: ${run.stderr()}`);
  return { run, invite };
}

const serveOpen = (world: World): Promise<Serving> => serve(world, ['--access', 'open']);

/** Tell a serving command to stop and wait for it. */
async function stop({ run }: Serving): Promise<void> {
  process.kill(run.pid, 'SIGTERM');
  const exit = await exited(run);
  expect(exit.code, `the command stops when told to. stderr: ${exit.stderr}`).toBe(0);
}

async function create(root: string, name: string): Promise<World> {
  const exit = await once(root, ['create', name]);
  const id = /^created world ([0-9a-f]{16})\n$/.exec(exit.stdout)?.[1];
  if (id === undefined) throw new Error(`no world was created: ${exit.stdout}${exit.stderr}`);
  return worldAt(root, id, name);
}

function worldAt(root: string, id: string, name: string): World {
  const dir = join(root, 'worlds', id);
  const { db, port } = JSON.parse(readFileSync(join(dir, 'world.json'), 'utf8')) as {
    db: string;
    port: number;
  };
  return {
    root,
    id,
    name,
    dir,
    data: join(dir, 'data'),
    db,
    port,
    beyond: { address: LAN, port },
    gate: { address: '127.0.0.1', port },
  };
}

const worldFile = ({ dir }: World): string => join(dir, 'world.json');

/** Where `world.json` says the host of `world` listens. */
function fixedEndpoint(world: World): Endpoint {
  const { internalPort } = JSON.parse(readFileSync(worldFile(world), 'utf8')) as {
    internalPort?: unknown;
  };
  if (typeof internalPort !== 'number') throw new Error('world.json records no internal port');
  return { address: '127.0.0.1', port: internalPort };
}

function expectRefused(exit: Exit, ...reasons: readonly string[]): void {
  expect(exit.code, exit.stderr).toBe(EXIT_REFUSED);
  for (const text of [SAID, ...reasons]) expect(exit.stderr).toContain(text);
}

/** The world is served nowhere: neither listener is there and no process works on its root. */
async function expectNotServed(world: World): Promise<void> {
  expect(await tcpAnswer(world.beyond), 'beyond loopback').toBe('ECONNREFUSED');
  expect(await tcpAnswer(world.gate), 'loopback').toBe('ECONNREFUSED');
  expect(processesHolding(world.root), 'processes that hold the root').toEqual([]);
}

/** End everything a test started, whatever state it left it in. */
async function endAll(): Promise<void> {
  for (const run of runs.splice(0)) if (run.exit() === undefined) killIfThere(-run.pid);
  const left = (): number[] => processesHolding(testBase());
  await until(
    () => {
      const found = left();
      for (const pid of found) {
        let log: string | undefined;
        try {
          log = hostLog(pid);
        } catch {
          // A process that is ending shows no open file.
        }
        killIfThere(pid);
        forgetHostLog(log);
      }
      return found.length === 0;
    },
    EXIT_MS,
    () => `the processes ${left().join(', ')} end`,
  );
}

// --- Files ----------------------------------------------------------------------------------

interface WorldState {
  readonly module: string | null;
  readonly ordinal?: number;
  readonly access?: string;
}

const statePath = ({ dir }: World): string => join(dir, 'state.json');
const readState = (world: World): WorldState =>
  JSON.parse(readFileSync(statePath(world), 'utf8')) as WorldState;

/** What the package's build recorded of the module it embeds. */
const embedded = (): { sha256: string; ordinal: number } =>
  JSON.parse(
    readFileSync(join(packageDir(), 'lib', 'server', 'module', 'module.json'), 'utf8'),
  ) as { sha256: string; ordinal: number };

const digest = (path: string): string =>
  createHash('sha256').update(readFileSync(path)).digest('hex');

/** `dir` and every entry under it by relative path: a file's bytes, and each entry's inode and
 *  modification time, so a rewrite with the same bytes shows. */
function snapshot(dir: string): Record<string, string> {
  const names = ['.', ...readdirSync(dir, { recursive: true, encoding: 'utf8' }).sort()];
  return Object.fromEntries(
    names.map((name) => {
      const path = join(dir, name);
      const { ino, mtimeNs } = lstatSync(path, { bigint: true });
      const bytes = lstatSync(path).isFile() ? digest(path) : 'no file';
      return [name, `${bytes} ${ino} ${mtimeNs}`];
    }),
  );
}

/** Every file under `dir` by relative path, as its SHA-256. */
function filesIn(dir: string): Record<string, string> {
  const names = readdirSync(dir, { recursive: true, encoding: 'utf8' }).sort();
  return Object.fromEntries(
    names
      .filter((name) => lstatSync(join(dir, name)).isFile())
      .map((name) => [name, digest(join(dir, name))]),
  );
}

/** The files under `dir` whose bytes hold one of `texts`, by relative path. A file that goes away
 *  during the walk of a served world is passed over. */
function filesHolding(dir: string, ...texts: readonly string[]): string[] {
  const found: string[] = [];
  const walk = (at: string): void => {
    for (const entry of unlessGone(() => readdirSync(at, { withFileTypes: true })) ?? []) {
      const path = join(at, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile()) {
        const bytes = unlessGone(() => readFileSync(path));
        if (texts.some((text) => bytes?.includes(text))) found.push(relative(dir, path));
      }
    }
  };
  walk(dir);
  return found.sort();
}

/** The lines of a PEM file between its header and its footer. */
const pemBody = (path: string): string[] =>
  readFileSync(path, 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('-'));

/** SHA-256 of a certificate's public key, lowercase hex. */
function fingerprintOf(certificate: X509Certificate): string {
  const spki = certificate.publicKey.export({ type: 'spki', format: 'der' });
  return createHash('sha256').update(spki).digest('hex');
}

const certificateAt = (path: string): X509Certificate => new X509Certificate(readFileSync(path));
const worldCertificate = ({ dir }: World): X509Certificate =>
  certificateAt(join(dir, 'tls', 'cert.pem'));

// --- The world's address, from this computer's network --------------------------------------

const authority = ({ address, port }: Endpoint): string => `${address}:${port}`;

/** What a TCP connection to `to` gets: `connected`, or the code it failed with. */
function tcpAnswer({ address, port }: Endpoint): Promise<string> {
  return new Promise((resolve) => {
    const socket = netConnect(port, address, () => {
      resolve('connected');
      socket.destroy();
    });
    socket.setTimeout(REQUEST_MS, () => {
      resolve('no answer');
      socket.destroy();
    });
    socket.on('error', (error: NodeJS.ErrnoException) => resolve(error.code ?? error.message));
  });
}

/** Everything `to` sends a plain TCP client that writes `text`, once the connection has ended. */
function plainAnswer({ address, port }: Endpoint, text: string): Promise<string> {
  return new Promise((resolve, reject) => {
    let connected = false;
    let got = '';
    const socket = netConnect(port, address, () => {
      connected = true;
      socket.write(text);
    });
    const late = setTimeout(() => {
      reject(new Error(`the connection is still open after ${REQUEST_MS} ms`));
      socket.destroy();
    }, REQUEST_MS);
    socket.on('data', (chunk) => {
      got += chunk.toString('latin1');
    });
    // A reset ends the connection as an orderly close does.
    socket.on('error', () => undefined);
    socket.on('close', () => {
      clearTimeout(late);
      if (connected) resolve(got);
      else reject(new Error(`no connection to ${address}:${port}`));
    });
  });
}

/** The protocol and certificate of a handshake with `to`, or `refused`. */
function handshake(
  { address, port }: Endpoint,
  maxVersion: SecureVersion = 'TLSv1.3',
): Promise<{ protocol: string; certificate: X509Certificate } | 'refused' | 'no answer'> {
  return new Promise((resolve) => {
    const socket = tlsConnect({
      host: address,
      port,
      rejectUnauthorized: false,
      minVersion: 'TLSv1.2',
      maxVersion,
    });
    socket.setTimeout(REQUEST_MS, () => {
      resolve('no answer');
      socket.destroy();
    });
    socket.once('secureConnect', () => {
      resolve({
        protocol: socket.getProtocol() ?? '',
        certificate: new X509Certificate(socket.getPeerCertificate().raw),
      });
      socket.destroy();
    });
    socket.on('error', () => resolve('refused'));
  });
}

/** The certificate `to` shows in a TLS 1.3 handshake. */
async function shownCertificate(to: Endpoint): Promise<X509Certificate> {
  const answer = await handshake(to);
  if (typeof answer === 'string') throw new Error(`the handshake with ${authority(to)}: ${answer}`);
  expect(answer.protocol).toBe('TLSv1.3');
  return answer.certificate;
}

interface Asked {
  readonly method: string;
  readonly path: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
}

/** One HTTP request, over TLS (whatever the certificate) when `tls`. */
function ask(
  { address, port }: Endpoint,
  { method, path, headers = {}, body }: Asked,
  tls = false,
): Promise<Answer> {
  const options = { host: address, port, method, path, headers: { ...headers }, agent: false };
  return new Promise((resolve, reject) => {
    const asked = tls
      ? httpsRequest({ ...options, rejectUnauthorized: false })
      : httpRequest(options);
    asked.on('response', (response) => {
      let text = '';
      response.setEncoding('utf8');
      response.on('data', (chunk: string) => {
        text += chunk;
      });
      response.on('error', reject);
      response.on('end', () => resolve({ status: response.statusCode ?? 0, body: text }));
    });
    asked.on('error', reject);
    asked.setTimeout(REQUEST_MS, () => {
      asked.destroy(new Error(`${method} ${path}: no answer within ${REQUEST_MS} ms`));
    });
    asked.end(body);
  });
}

const PING: Asked = { method: 'GET', path: '/v1/ping' };

/** The status of a ping through the gate on loopback. */
const gatePing = async (world: World): Promise<number> => (await ask(world.gate, PING)).status;

/** The status of a ping beyond loopback under the name `host`. */
const pingAs = async (world: World, host: string): Promise<number> =>
  (await ask(world.beyond, { ...PING, headers: { Host: host } }, true)).status;

/** Knock at the door of `world`: with `phrase` when it is given, as the holder of `token` when
 *  that is. */
function knock(world: World, given: { phrase?: string; token?: string }): Promise<Answer> {
  const body = JSON.stringify(given.phrase === undefined ? {} : { password: given.phrase });
  return ask(
    world.beyond,
    {
      method: 'POST',
      path: '/v1/door',
      headers: {
        Host: authority(world.beyond),
        'Content-Type': 'application/json',
        'Content-Length': String(Buffer.byteLength(body)),
        ...(given.token === undefined ? {} : { Authorization: `Bearer ${given.token}` }),
      },
      body,
    },
    true,
  );
}

/** Knock with the right phrase and return the token of the identity the door made. */
async function admittedByPhrase(world: World): Promise<string> {
  const answer = await knock(world, { phrase: PHRASE });
  expect(answer.status, `the right password: ${answer.body}`).toBe(200);
  const said = JSON.parse(answer.body) as { admitted?: unknown; token?: unknown };
  expect(said.admitted).toBe(true);
  if (typeof said.token !== 'string') throw new Error('the door gave no token');
  return said.token;
}

/** Knock with `token` alone and see it admitted. */
async function expectAdmittedByToken(world: World, token: string): Promise<void> {
  const answer = await knock(world, { token });
  expect(answer.status, `the token alone: ${answer.body}`).toBe(200);
  expect(JSON.parse(answer.body)).toMatchObject({ admitted: true });
}

/** The status a WebSocket upgrade of the world's database gets beyond loopback from `origin`. */
function upgradeStatus({ beyond, db }: World, origin: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const asked = httpsRequest({
      host: beyond.address,
      port: beyond.port,
      method: 'GET',
      path: `/v1/database/${db}/subscribe`,
      rejectUnauthorized: false,
      agent: false,
      headers: {
        Host: authority(beyond),
        Origin: origin,
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': randomBytes(16).toString('base64'),
        'Sec-WebSocket-Protocol': 'v2.bsatn.spacetimedb',
      },
    });
    asked.on('upgrade', (response, socket) => {
      socket.on('error', () => undefined);
      socket.destroy();
      resolve(response.statusCode ?? 0);
    });
    asked.on('response', (response) => {
      response.on('error', () => undefined);
      response.resume();
      resolve(response.statusCode ?? 0);
    });
    asked.on('error', reject);
    asked.setTimeout(REQUEST_MS, () => {
      asked.destroy(new Error(`the upgrade: no answer within ${REQUEST_MS} ms`));
    });
    asked.end();
  });
}

// --- The world's host, asked as its owner ---------------------------------------------------

const ownerToken = ({ dir }: World): string =>
  readFileSync(join(dir, 'owner-token'), 'utf8').trim();

/** The body of a 200 answer of the world's own host to its owner. */
async function askedAsOwner(world: World, asked: Asked): Promise<unknown> {
  const headers = { Authorization: `Bearer ${ownerToken(world)}` };
  const answer = await ask(hostEndpoint(world), { ...asked, headers });
  if (answer.status !== 200) {
    throw new Error(`${asked.body ?? asked.path}: HTTP ${answer.status} ${answer.body}`);
  }
  return JSON.parse(answer.body);
}

async function rowsOf(world: World, table: string): Promise<unknown[][]> {
  const results = await askedAsOwner(world, {
    method: 'POST',
    path: `/v1/database/${world.db}/sql`,
    body: `SELECT * FROM ${table}`,
  });
  const [result] = results as { rows: unknown[][] }[];
  if (result === undefined) throw new Error(`${table}: no result`);
  return result.rows;
}

/** Every table of the world's database, its rows as sorted JSON. */
async function everyTable(world: World): Promise<Map<string, string[]>> {
  const { tables } = (await askedAsOwner(world, {
    method: 'GET',
    path: `/v1/database/${world.db}/schema?version=9`,
  })) as { tables: { name: string }[] };
  const read = new Map<string, string[]>();
  for (const { name } of tables) {
    const rows = await rowsOf(world, name);
    read.set(name, rows.map((row) => JSON.stringify(row)).sort());
  }
  return read;
}

/** The identity a host's token names. */
function identityOf(token: string): string {
  const payload = Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8');
  const { hex_identity: identity } = JSON.parse(payload) as { hex_identity: string };
  expect(identity).toMatch(HEX_64);
  return identity;
}

/** A token of a host's own shape whose payload names `iss`; its signature is not a real one. */
function jwtNaming(iss: unknown): string {
  const encoded = (part: unknown): string =>
    Buffer.from(JSON.stringify(part)).toString('base64url');
  const payload = {
    hex_identity: 'c2'.repeat(32),
    sub: randomUUID(),
    iss,
    aud: ['spacetimedb'],
    iat: Math.floor(Date.now() / 1000),
  };
  return [encoded({ typ: 'JWT', alg: 'ES256' }), encoded(payload), 'A'.repeat(86)].join('.');
}

/** Exchange `token` at `to`, as the game page in a desktop app does. */
const exchange = (to: Endpoint, token: string, tls = false): Promise<Answer> =>
  ask(
    to,
    {
      method: 'POST',
      path: '/v1/identity/websocket-token',
      headers: { Origin: GAME_ORIGIN, Authorization: `Bearer ${token}` },
    },
    tls,
  );

// --- Hooks ----------------------------------------------------------------------------------

test.beforeAll(() => {
  test.setTimeout(TEST_MS);
  if (!existsSync(join(BUILT, SCRIPT))) {
    throw new Error(`the server package is not built at ${BUILT}: just server-package open_join`);
  }
  base = realpathSync(mkdtempSync(join(tmpdir(), 'mr-server-e2e-')));
  mkdirSync(join(base, 'home'));
  cpSync(BUILT, packageDir(), { recursive: true });
});

test.afterEach(async () => {
  if (base !== undefined) await endAll();
});

test.afterAll(async () => {
  test.setTimeout(TEST_MS);
  if (base === undefined) return;
  await endAll();
  rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  base = undefined;
});

// --- Tests ----------------------------------------------------------------------------------

test.describe('one world created, started and upgraded, in order', () => {
  test.describe.configure({ mode: 'serial', timeout: TEST_MS });
  let made: World | undefined;

  async function world(): Promise<World> {
    made ??= await create(freshDir('open'), 'Fern Hollow');
    return made;
  }

  /** The world, stopped, once this build's module has been published in it. */
  async function playedWorld(): Promise<World> {
    const played = await world();
    if (readState(played).module === null) await stop(await serveOpen(played));
    return played;
  }

  test('[lpw-17.1] create makes a world for the user alone, prints its id and starts nothing', async () => {
    const root = freshDir('open');
    const exit = await once(root, ['create', 'Fern Hollow']);
    expect(exit.code, exit.stderr).toBe(0);
    expect(exit.stdout).toMatch(/^created world [0-9a-f]{16}\n$/);
    const ids = readdirSync(join(root, 'worlds'));
    expect(exit.stdout).toBe(`created world ${ids.join()}\n`);

    made = worldAt(root, ids.join(), 'Fern Hollow');
    expect(statSync(made.dir).mode & 0o777).toBe(0o700);
    expect(readdirSync(made.dir).sort()).toEqual(['state.json', 'world.json']);
    expect(readState(made)).toEqual({ name: 'Fern Hollow', module: null, lastPlayed: null });
    expect(processesHolding(root)).toEqual([]);
  });

  test('[lpw-17.1] start prints where the world is served, its invite and its fingerprint', async () => {
    const served = await world();
    const { run, invite } = await serveOpen(served);
    const { fingerprint } = JSON.parse(invite) as { fingerprint: string };
    const lines = [
      `serving world ${served.id} (${served.name}) on ${authority(served.beyond)}`,
      `invite: ${invite}`,
      `fingerprint: ${fingerprint}`,
    ];
    await expect.poll(run.stdout, { timeout: EXIT_MS }).toBe(`${lines.join('\n')}\n`);
    await stop({ run, invite });
  });

  test("[lpw-17.1] the first start publishes the build's module and keeps the owner token for the user alone", async () => {
    const played = await create(freshDir('first'), 'Fern Hollow');
    const serving = await serveOpen(played);
    const { sha256, ordinal } = embedded();
    expect(sha256).toMatch(HEX_64);
    expect(readState(played)).toMatchObject({ module: sha256, ordinal });
    expect(statSync(join(played.dir, 'owner-token')).mode & 0o777).toBe(0o600);
    await stop(serving);
  });

  test('[lpw-17.1] a served world listens beyond loopback at the given address alone, its host on loopback', async () => {
    const served = await world();
    const { run } = await serveOpen(served);
    expect(await gatePing(served), 'the gate on loopback').toBe(200);

    const host = hostOf(served);
    expect(basename(readlinkSync(`/proc/${host}/exe`))).toBe('spacetimedb-standalone');
    expect(listenersOf(host), 'the host').toContainEqual(hostEndpoint(served));
    expect(listenersOf(run.pid), 'the command').toContainEqual(served.gate);
    const beyond = [...listenersOf(run.pid), ...listenersOf(host)].filter((at) => !isLoopback(at));
    expect(beyond, 'listeners beyond loopback').toEqual([served.beyond]);
  });

  test("[lpw-17.1] the listener beyond loopback answers its own name and the gate's routes alone", async () => {
    const served = await world();
    await serveOpen(served);
    expect(await pingAs(served, authority(served.beyond)), 'its own name').toBe(200);
    expect(await pingAs(served, `other.test:${served.port}`), 'another name').toBe(403);
    const headers = { Host: authority(served.beyond) };
    const unlisted = { method: 'POST', path: '/v1/identity', headers };
    expect((await ask(served.beyond, unlisted, true)).status, 'a route it lacks').toBe(404);
  });

  test('[lpw-17.1] a token of another issuer never reaches the host, on loopback or beyond', async () => {
    const served = await world();
    await serveOpen(served);
    // The other issuer: it records the path of every lookup it receives.
    const lookups: string[] = [];
    const issuer = createServer((request, response) => {
      lookups.push(request.url ?? '');
      response.writeHead(404).end();
    });
    try {
      issuer.listen(0, '127.0.0.1');
      await emitted(issuer, 'listening');
      const origin = `http://127.0.0.1:${(issuer.address() as AddressInfo).port}`;
      const marker = `lpw17-gate-${randomUUID()}`;
      // Each issuer's path names its listener and token, so a lookup says which one got through.
      const bad = [
        ['another-issuer', (iss: string) => jwtNaming(iss)],
        ['issuer-no-string', (iss: string) => jwtNaming([iss])],
      ] as const;
      const gates = [
        ['gate-on-loopback', served.gate, false],
        ['listener-beyond-loopback', served.beyond, true],
      ] as const;
      for (const [listener, to, tls] of gates) {
        for (const [label, tokenOf] of bad) {
          const token = tokenOf(`${origin}/${marker}-${listener}-${label}`);
          const answer = await exchange(to, token, tls);
          expect(answer.status, `${listener}, ${label}: ${answer.body}`).toBe(401);
        }
        const own = await exchange(to, ownerToken(served), tls);
        expect(own.status, `${listener}, a token of the world's own host`).toBe(200);
      }

      const direct = `lpw17-direct-${randomUUID()}`;
      const answer = await exchange(hostEndpoint(served), jwtNaming(`${origin}/${direct}`));
      await until(
        () => lookups.some((path) => path.includes(direct)),
        REQUEST_MS,
        () =>
          `the host looks up the issuer of a token sent straight to it (${direct}). It answered ${answer.status} ${answer.body}; lookups received: ${lookups.join(', ')}`,
      );
      // The gates answered before the direct token was sent, so a lookup of theirs came before its.
      expect(
        lookups.filter((path) => path.includes(marker)),
        'lookups of issuers named to the gate on loopback or the listener beyond it',
      ).toEqual([]);
    } finally {
      issuer.close();
      issuer.closeAllConnections();
    }
  });

  test("[lpw-17.1] a WebSocket is carried for the served page and a friend's app and refused to any other page", async () => {
    const served = await world();
    await serveOpen(served);
    const page = `https://${authority(served.beyond)}`;
    expect(await upgradeStatus(served, page), 'the page it serves').toBe(101);
    expect(await upgradeStatus(served, GAME_ORIGIN), "a friend's app").toBe(101);
    expect(await upgradeStatus(served, 'https://evil.example'), 'another page').toBe(403);
  });

  test('[lpw-17.1] a world on another module is upgraded at its start, its data copied first', async () => {
    const played = await playedWorld();
    const copy = join(played.root, 'world-backups', played.id);
    expect(existsSync(copy), 'PRECONDITION: there is no copy yet').toBe(false);
    const { sha256, ordinal } = embedded();
    const old = { ...readState(played), module: OTHER_MODULE };
    writeFileSync(statePath(played), JSON.stringify(old));

    await stop(await serveOpen(played));
    expect(readState(played)).toMatchObject({ module: sha256, ordinal });
    expect(readState(played)).not.toHaveProperty('upgrading');
    expect(readdirSync(copy).length, 'entries of the copy').toBeGreaterThan(0);
  });

  test('[lpw-17.1] a world last played on a newer build is refused with nothing in it touched and no host run', async () => {
    const played = await playedWorld();
    const original = readFileSync(statePath(played), 'utf8');
    const newer = { ...readState(played), ordinal: embedded().ordinal + 1 };
    writeFileSync(statePath(played), JSON.stringify(newer));
    try {
      const before = snapshot(played.dir);
      const run = command(played.root, startArguments(played, ['--access', 'open']));
      const exit = await watched(run, () => {
        expect(hostsOf(played), 'hosts of the world').toEqual([]);
      });
      expectRefused(exit, 'newer version');
      expect(processesHolding(played.root)).toEqual([]);
      expect(snapshot(played.dir), "the world's directory").toEqual(before);
    } finally {
      writeFileSync(statePath(played), original);
    }
  });

  test('[lpw-17.1] a second start of a served world is refused and leaves the first serving', async () => {
    const served = await world();
    const { run } = await serveOpen(served);
    const host = hostOf(served);
    const second = await once(served.root, startArguments(served, ['--access', 'open']));
    expectRefused(second);
    expect(second.stderr).toMatch(new RegExp(`port ${served.port}|already open`));

    expect(run.exit(), 'the first command runs').toBeUndefined();
    expect(hostOf(served), 'the same host').toBe(host);
    expect(await gatePing(served)).toBe(200);
    const certificate = await shownCertificate(served.beyond);
    expect(fingerprintOf(certificate)).toBe(fingerprintOf(worldCertificate(served)));
  });

  test('[lpw-17.1] a host left behind by a killed command is stopped by the next start', async () => {
    const served = await world();
    const { run } = await serveOpen(served);
    const orphan = hostOf(served);
    const log = hostLog(orphan);
    try {
      expect(procState(orphan)?.group, "the host's process group").not.toBe(run.pid);
      process.kill(run.pid, 'SIGKILL');
      await exited(run);
      const end = Date.now() + ORPHAN_MS;
      await until(
        () => {
          if (!isAlive(orphan)) throw new Error('PRECONDITION: the host died with its command');
          return Date.now() >= end;
        },
        EXIT_MS,
        () => 'the host outlives its command',
      );

      await serveOpen(served);
      expect(isAlive(orphan), 'the leftover host').toBe(false);
      expect(hostOf(served), 'the host of the new start').not.toBe(orphan);
      expect(await gatePing(served)).toBe(200);
    } finally {
      forgetHostLog(log);
    }
  });

  test('[lpw-50.1] create records an internal port beside the name and the port', async () => {
    const created = await create(freshDir('internal'), 'Fern Hollow');
    expect(JSON.parse(readFileSync(worldFile(created), 'utf8'))).toEqual({
      db: created.db,
      port: created.port,
      internalPort: expect.any(Number),
    });
  });

  test('[lpw-50.1] every start has the host on 127.0.0.1 at the port create recorded', async () => {
    const served = await world();
    const fixed = fixedEndpoint(served);
    const before = readFileSync(worldFile(served), 'utf8');
    for (const start of ['one start', 'the next']) {
      const serving = await serveOpen(served);
      expect(hostEndpoint(served), start).toEqual(fixed);
      await stop(serving);
      expect(readFileSync(worldFile(served), 'utf8'), `${start}, world.json`).toBe(before);
    }
  });

  test('[lpw-50.2] a world whose internal port another program holds is served with its host on another port', async () => {
    const played = await playedWorld();
    const fixed = fixedEndpoint(played);
    const before = readFileSync(worldFile(played), 'utf8');
    // It holds the port before the start, so the host goes elsewhere and nothing is asked of it.
    const key = readFileSync(join(played.dir, 'keys', 'id_ecdsa.pub'), 'utf8');
    const credentials: string[] = [];
    const holder = createServer(({ url, headers }, response) => {
      if (headers.authorization !== undefined) credentials.push(headers.authorization);
      response.end(url === '/v1/identity/public-key' ? key : '');
    });
    try {
      holder.listen(fixed.port, fixed.address);
      await emitted(holder, 'listening');
      const serving = await serveOpen(played);
      expect(hostEndpoint(played).port, 'the port of this start').not.toBe(fixed.port);
      expect(await gatePing(played), 'the world is served').toBe(200);
      await stop(serving);

      expect((await ask(fixed, PING)).status, 'the other program answers').toBe(200);
      expect(credentials, 'credentials it was sent').toEqual([]);
      expect(readFileSync(worldFile(played), 'utf8'), 'world.json').toBe(before);
    } finally {
      holder.close();
      holder.closeAllConnections();
    }
  });

  test('[lpw-17.1] the package runs with nothing from the repository', async () => {
    const served = await world();
    const { run } = await serveOpen(served);
    const args = commandLine(run.pid);
    expect(args, 'the script it runs').toContain(join(packageDir(), SCRIPT));
    const maps = readFileSync(`/proc/${run.pid}/maps`, 'utf8').split('\n');
    const mapped = maps.map((line) => line.slice(Math.max(line.indexOf('/'), 0)));
    const paths = [...args, ...mapped, ...openFiles(run.pid)];
    expect(
      paths.filter((path) => path.startsWith(REPO)),
      'paths in the repository',
    ).toEqual([]);
    expect(readlinkSync(`/proc/${hostOf(served)}/exe`), 'the host binary').toBe(
      join(packageDir(), 'lib', 'server', 'host', 'spacetimedb-standalone'),
    );
  });
});

const P256 = ['ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1'];

/** Make a key, an EC one unless `kind` says otherwise to `openssl req -newkey`, and a self-signed
 *  certificate over it for `name`. */
function ownPair(name: string, kind: readonly string[] = P256): { cert: string; key: string } {
  const dir = freshDir('pair');
  const [cert, key] = [join(dir, 'cert.pem'), join(dir, 'key.pem')];
  execFileSync(
    'openssl',
    [
      ...['req', '-x509', '-newkey', ...kind, '-nodes'],
      ...['-keyout', key, '-out', cert, '-days', '2', '-subj', `/CN=${name}`],
      ...['-addext', `subjectAltName=DNS:${name}`],
    ],
    { stdio: 'pipe' },
  );
  return { cert, key };
}

/** A certificate and its own key that parse and that no TLS listener serves: an RSA key too short,
 *  or, from an openssl that makes no such key, a chain whose second certificate is none. */
function unservablePair(name: string): { cert: string; key: string } {
  try {
    return ownPair(name, ['rsa:1024']);
  } catch {
    const { cert, key } = ownPair(name);
    const body = Buffer.from('not a certificate').toString('base64');
    const block = `-----BEGIN CERTIFICATE-----\n${body}\n-----END CERTIFICATE-----\n`;
    writeFileSync(cert, `${readFileSync(cert, 'utf8')}${block}`);
    return { cert, key };
  }
}

test.describe('the certificate a world is served with, one world in order', () => {
  test.describe.configure({ mode: 'serial', timeout: TEST_MS });
  const NAME = 'mr-e2e.test';
  let made: World | undefined;

  async function world(): Promise<World> {
    made ??= await create(freshDir('certificate'), 'Moss Gate');
    return made;
  }

  test("[lpw-17.5] with no certificate given the invite carries the fingerprint of the world's own, which is served", async () => {
    const served = await world();
    const serving = await serveOpen(served);
    const fingerprint = fingerprintOf(worldCertificate(served));
    expect(JSON.parse(serving.invite)).toEqual({
      uri: `wss://${authority(served.beyond)}`,
      db: served.db,
      fingerprint,
    });
    await expect
      .poll(() => printedAs(serving.run, 'fingerprint'), { timeout: EXIT_MS })
      .toBe(fingerprint);
    expect(fingerprintOf(await shownCertificate(served.beyond)), 'served').toBe(fingerprint);
    await stop(serving);
  });

  test('[lpw-17.5] a second start prints the same fingerprint', async () => {
    const served = await world();
    const first = await serveOpen(served);
    await stop(first);
    const second = await serveOpen(served);
    expect(second.invite).toBe(first.invite);
    await stop(second);
    expect(printedAs(first.run, 'fingerprint')).toMatch(HEX_64);
    expect(printedAs(second.run, 'fingerprint')).toBe(printedAs(first.run, 'fingerprint'));
  });

  test('[lpw-17.5] a client that speaks plain HTTP beyond loopback gets no HTTP answer', async () => {
    const served = await world();
    await serveOpen(served);
    const request = `GET /v1/ping HTTP/1.1\r\nHost: ${authority(served.beyond)}\r\n\r\n`;
    expect(await plainAnswer(served.gate, request), 'the gate on loopback').toContain('HTTP/1.1');
    expect(await plainAnswer(served.beyond, request), 'beyond loopback').not.toContain('HTTP/');
  });

  test('[lpw-17.5] a client that speaks nothing newer than TLS 1.2 is refused', async () => {
    const served = await world();
    await serveOpen(served);
    expect(await handshake(served.beyond, 'TLSv1.2')).toBe('refused');
    await shownCertificate(served.beyond);
  });

  test("[lpw-17.5] the host's own certificate is served under its name, with no fingerprint in the invite", async () => {
    const served = await world();
    const { cert, key } = ownPair(NAME);
    const options = ['--cert', cert, '--key', key, '--name', NAME, '--access', 'open'];
    const serving = await serve(served, options);

    const shown = (await shownCertificate(served.beyond)).raw.toString('hex');
    expect(shown, 'the certificate given').toBe(certificateAt(cert).raw.toString('hex'));
    expect(shown, "the world's own").not.toBe(worldCertificate(served).raw.toString('hex'));
    expect(JSON.parse(serving.invite)).toEqual({
      uri: `wss://${NAME}:${served.port}`,
      db: served.db,
    });
    expect(await pingAs(served, `${NAME}:${served.port}`), 'a ping by that name').toBe(200);
    await stop(serving);
    expect(printedAs(serving.run, 'fingerprint')).toBeUndefined();
  });

  /** Start the world with `options`, which name a certificate that cannot be used. */
  async function expectCertificateRefused(
    options: readonly string[],
    ...reasons: readonly string[]
  ): Promise<void> {
    const served = await world();
    const exit = await once(served.root, startArguments(served, [...options, '--access', 'open']));
    expectRefused(exit, ...reasons);
    await expectNotServed(served);
  }

  test('[lpw-17.5] a certificate given with the key of another is refused, and nothing is served', async () => {
    const { cert } = ownPair(NAME);
    const { key } = ownPair(NAME);
    await expectCertificateRefused(['--cert', cert, '--key', key], 'is not for the key');
  });

  test('[lpw-17.5] a certificate file that is missing is refused, and nothing is served', async () => {
    const { cert, key } = ownPair(NAME);
    const missing = `${cert}.missing`;
    await expectCertificateRefused(['--cert', missing, '--key', key], 'cannot be read', missing);
  });

  test('[lpw-17.5] a certificate given with no key is refused, and nothing is served', async () => {
    const { cert } = ownPair(NAME);
    await expectCertificateRefused(['--cert', cert], '--cert', '--key');
  });

  test('[lpw-17.5] a certificate no TLS listener serves is refused before anything starts, and the recorded rule stays', async () => {
    const world = await create(freshDir('unservable'), 'Moss Gate');
    await stop(await serve(world, [], `Password\n${PHRASE}\n`));
    expect(readState(world).access, 'PRECONDITION: the recorded rule').toBe('password');
    const before = snapshot(world.dir);

    const { cert, key } = unservablePair(NAME);
    const options = ['--access', 'open', '--cert', cert, '--key', key, '--name', NAME];
    const run = command(world.root, startArguments(world, options));
    const printed = (): string => `stdout: ${run.stdout()} stderr: ${run.stderr()}`;
    const exit = await watched(run, () => {
      expect(hostsOf(world), `hosts of the world. ${printed()}`).toEqual([]);
    });
    expect(exit.code, printed()).toBe(EXIT_REFUSED);
    expect(exit.stderr, printed()).toMatch(
      new RegExp(`^${SAID}[^\\n]*cannot be served[^\\n]*\\n$`),
    );
    expect(readState(world).access, `the recorded rule. ${printed()}`).toBe('password');
    expect(snapshot(world.dir), `the world's directory. ${printed()}`).toEqual(before);
    await expectNotServed(world);
  });
});

test.describe('who may join, one root in order', () => {
  test.describe.configure({ mode: 'serial', timeout: TEST_MS });
  /** What the host answers to the two questions. */
  const ANSWERS = `Password\n${PHRASE}\n`;
  let root: string | undefined;
  let guarded: World | undefined;

  function worldsRoot(): string {
    root ??= freshDir('asked');
    return root;
  }

  /** A stopped world whose host has answered both questions once. */
  async function guardedWorld(): Promise<World> {
    if (guarded === undefined) {
      const world = await create(worldsRoot(), 'Heron Marsh');
      await stop(await serve(world, [], ANSWERS));
      guarded = world;
    }
    return guarded;
  }

  test('[lpw-17.7] a world with no rule chosen and nobody to ask is refused, and nothing ever listens', async () => {
    const world = await create(worldsRoot(), 'Heron Marsh');
    const run = command(world.root, startArguments(world, []));
    const exit = await watched(run, () => {
      const beyond = listeners().filter((at) => at.port === world.port && !isLoopback(at));
      expect(beyond, 'listeners beyond loopback').toEqual([]);
      expect(hostsOf(world), 'hosts of the world').toEqual([]);
    });
    expectRefused(exit, CHOOSE_FIRST);
    expect(readState(world), 'no choice is recorded').not.toHaveProperty('access');
    await expectNotServed(world);
  });

  test('[lpw-17.7] a rule and a password given over standard input guard the door', async () => {
    const world = await create(worldsRoot(), 'Heron Marsh');
    const serving = await serve(world, [], ANSWERS);
    expect(readState(world).access).toBe('password');
    const token = await admittedByPhrase(world);
    const wrong = await knock(world, { phrase: GUESS });
    expect(wrong.status).toBe(403);
    expect(JSON.parse(wrong.body)).toEqual({ error: 'wrong-password' });
    expect((await knock(world, {})).status, 'neither password nor token').toBe(401);
    await expectAdmittedByToken(world, token);
    await stop(serving);
    guarded = world;
  });

  test('[lpw-17.7] the password is in no process argument, environment, output or file', async () => {
    const world = await create(worldsRoot(), 'Heron Marsh');
    const serving = await serve(world, [], ANSWERS);
    await admittedByPhrase(world);
    const host = hostOf(world);
    for (const pid of [serving.run.pid, host]) {
      for (const file of ['cmdline', 'environ']) {
        const text = readFileSync(`/proc/${pid}/${file}`, 'utf8');
        expect(text.length, `PRECONDITION: ${file} of ${pid} can be read`).toBeGreaterThan(0);
        expect(text.includes(PHRASE), `${file} of ${pid}`).toBe(false);
      }
    }
    expect(readFileSync(hostLog(host), 'utf8').includes(PHRASE), "the host's stderr").toBe(false);
    expect(filesHolding(worldsRoot(), PHRASE), 'files while it is served').toEqual([]);

    await stop(serving);
    expect(filesHolding(worldsRoot(), PHRASE), 'files once it stopped').toEqual([]);
    expect(filesHolding(world.dir, world.db), 'the search reads files').toContain('world.json');
    expect(serving.run.stdout().includes(PHRASE), 'stdout').toBe(false);
    expect(serving.run.stderr().includes(PHRASE), 'stderr').toBe(false);
  });

  test('[lpw-17.7] a later start asks nothing and keeps the rule and the password', async () => {
    const world = await guardedWorld();
    await serve(world, []);
    expect((await knock(world, {})).status, 'the door asks for a password').toBe(401);
    await admittedByPhrase(world);
  });

  test('[lpw-17.7] a password on the command line is no option, and it is not repeated', async () => {
    const world = await guardedWorld();
    const usage = await once(world.root, []);
    expect(usage.code, 'no command').toBe(EXIT_USAGE);
    expect(usage.stderr).toContain('--access');
    for (const typed of [['--password', PHRASE], [`--password=${PHRASE}`]]) {
      const exit = await once(world.root, startArguments(world, typed));
      expect(exit.code).toBe(EXIT_USAGE);
      expect(exit.stderr).toBe(usage.stderr);
      expect(`${exit.stdout}${exit.stderr}`.includes(PHRASE), 'the output').toBe(false);
    }
  });

  test('[lpw-17.7] a new password for a world open to anyone is refused with nothing asked or served', async () => {
    const world = await create(freshDir('open-new'), 'Heron Marsh');
    const before = snapshot(world.dir);
    const args = startArguments(world, ['--access', 'open', '--new-password']);
    // Its input stays open and silent, so a command that waits for an answer does not exit.
    const run = command(world.root, args, '', { inputOpen: true });
    const exit = await watched(run, () => {
      expect(hostsOf(world), `hosts of the world. stderr: ${run.stderr()}`).toEqual([]);
    });
    const printed = `stdout: ${exit.stdout} stderr: ${exit.stderr}`;
    expect(exit.code, printed).toBe(EXIT_REFUSED);
    // The refusal is the one line there is: no question comes before it.
    expect(exit.stderr, printed).toMatch(new RegExp(`^${SAID}[^\\n]*--new-password[^\\n]*\\n$`));
    expect(exit.stdout, printed).toBe('');
    expect(snapshot(world.dir), "the world's directory").toEqual(before);
    await expectNotServed(world);
  });
});

test.describe('stopping, one world in order', () => {
  test.describe.configure({ mode: 'serial', timeout: TEST_MS });
  let made: World | undefined;

  const STOPS: readonly (readonly [how: string, send: (run: Run) => void])[] = [
    ['SIGTERM', ({ pid }) => process.kill(pid, 'SIGTERM')],
    ["a terminal's Ctrl-C", ({ pid }) => process.kill(-pid, 'SIGINT')],
    ['SIGHUP', ({ pid }) => process.kill(pid, 'SIGHUP')],
    ['SIGQUIT', ({ pid }) => process.kill(pid, 'SIGQUIT')],
  ];

  for (const [how, send] of STOPS) {
    test(`[lpw-17.8] ${how} stops the gate, the host and the command, and the world opens again`, async () => {
      made ??= await create(freshDir('stopped'), 'Owl Ridge');
      const world = made;
      const { run, invite } = await serveOpen(world);
      const host = hostOf(world);
      expect(existsSync(join(world.dir, 'host.json')), 'PRECONDITION: a record').toBe(true);

      send(run);
      const exit = await exited(run);
      expect(exit.code, exit.stderr).toBe(0);
      expect(exit.stdout.endsWith(`\nworld ${world.id} stopped\n`), exit.stdout).toBe(true);
      expect(isAlive(host), 'the host runs').toBe(false);
      expect(existsSync(join(world.dir, 'host.json')), "the host's record").toBe(false);
      await expectNotServed(world);

      expect((await serveOpen(world)).invite, 'the invite of the next start').toBe(invite);
    });
  }

  test('[lpw-17.8] the host leads a process group of its own, apart from the command', async () => {
    const world = await create(freshDir('grouped'), 'Owl Ridge');
    const serving = await serveOpen(world);
    const { run } = serving;
    const printed = `stdout: ${run.stdout()} stderr: ${run.stderr()}`;
    const host = hostOf(world);
    const group = procState(host)?.group;
    const commandGroup = procState(run.pid)?.group;
    expect(commandGroup, `PRECONDITION: the command leads its group. ${printed}`).toBe(run.pid);
    expect(group, `the host's process group. ${printed}`).toBe(host);
    expect(group, `the command's process group. ${printed}`).not.toBe(commandGroup);
    await stop(serving);
  });

  test('[lpw-17.8] a fault of the command while it serves is said without a stack, stops the host and exits 1', async () => {
    const world = await create(freshDir('faulted'), 'Owl Ridge');
    const marker = 'the fault this test raised';
    const preload = join(freshDir('fault'), 'fault.cjs');
    writeFileSync(
      preload,
      `process.on('SIGUSR2', () => { throw new Error(${JSON.stringify(marker)}); });\n`,
    );
    const args = startArguments(world, ['--access', 'open']);
    const { run } = await opened(command(world.root, args, '', {}, ['--require', preload]));
    expect(run.stdout(), 'PRECONDITION: the world is served').toContain(
      `serving world ${world.id}`,
    );
    expect(isAlive(hostOf(world)), 'PRECONDITION: its host runs').toBe(true);

    process.kill(run.pid, 'SIGUSR2');
    const exit = await exited(run);
    const printed = `stdout: ${exit.stdout} stderr: ${exit.stderr}`;
    expect({ code: exit.code, signal: exit.signal }, printed).toEqual({ code: 1, signal: null });
    expect(exit.stderr.split('\n'), printed).toContain(`${SAID}${marker}`);
    expect(exit.stderr, `no stack. ${printed}`).not.toMatch(/^[ \t]+at /m);
    expect(hostsOf(world), `hosts of the world. ${printed}`).toEqual([]);
    await expectNotServed(world);

    const next = await serveOpen(world);
    expect(await gatePing(world), `the next start. ${printed}`).toBe(200);
    await stop(next);
  });

  test('[lpw-17.8] a SIGTERM during the first opening leaves nothing running and a world the next start opens', async () => {
    const world = await create(freshDir('cut-short'), 'Owl Ridge');
    const run = command(world.root, startArguments(world, ['--access', 'open']));
    await until(
      () => hostsOf(world).length > 0 || run.exit() !== undefined,
      OPEN_MS,
      () => `the host starts. stderr: ${run.stderr()}`,
    );
    expect(run.exit(), 'PRECONDITION: the command is opening the world').toBeUndefined();
    expect(run.stdout(), 'PRECONDITION: the world is not open yet').toBe('');
    process.kill(run.pid, 'SIGTERM');
    const exit = await exited(run);
    const printed = `stdout: ${exit.stdout} stderr: ${exit.stderr}`;
    expect({ code: exit.code, signal: exit.signal }, printed).toEqual({ code: 0, signal: null });
    // The whole output: no `serving` line comes before it.
    expect(exit.stdout, printed).toBe(`world ${world.id} stopped\n`);
    await expectNotServed(world);

    await serveOpen(world);
    expect(await gatePing(world)).toBe(200);
  });

  test('a first start that finds half a key pair makes a new pair and serves the world [rb-172.1]', async () => {
    const world = await create(freshDir('half-pair'), 'Owl Ridge');
    const keys = join(world.dir, 'keys');
    const publicPath = join(keys, 'id_ecdsa.pub');
    const planted = generateKeyPairSync('ec', { namedCurve: 'P-256' })
      .publicKey.export({ type: 'spki', format: 'pem' })
      .toString();
    mkdirSync(keys, { mode: 0o700 });
    writeFileSync(publicPath, planted);
    expect(readState(world).module, 'PRECONDITION: no recorded module').toBeNull();
    expect(readdirSync(world.dir), 'PRECONDITION: no owner token').not.toContain('owner-token');

    await serveOpen(world);
    expect(await gatePing(world)).toBe(200);
    expect(readdirSync(keys)).toEqual(expect.arrayContaining(['id_ecdsa', 'id_ecdsa.pub']));
    expect(readFileSync(publicPath, 'utf8')).not.toBe(planted);
  });

  test('[lpw-17.8] a start whose output nobody reads any more stops the world and exits as if told to', async () => {
    const world = await create(freshDir('unread'), 'Owl Ridge');
    const args = startArguments(world, ['--access', 'open']);
    const run = command(world.root, args, '', { unread: true });
    await until(
      () => readState(world).module !== null || run.exit() !== undefined,
      OPEN_MS,
      () => `the module is published. stderr: ${run.stderr()}`,
    );
    const exit = await exited(run);
    const printed = `stdout: ${exit.stdout} stderr: ${exit.stderr}`;
    expect({ code: exit.code, signal: exit.signal }, printed).toEqual({ code: 0, signal: null });
    expect(readState(world).module, `the opening got to its end. ${printed}`).not.toBeNull();
    expect(hostsOf(world), `hosts of the world. ${printed}`).toEqual([]);
    await expectNotServed(world);

    await serveOpen(world);
    expect(await gatePing(world)).toBe(200);
  });

  /** A script Node loads ahead of the command: `lines`, in which `mark(name)` makes a file that
   *  `marked(name)` sees. */
  function preloading(...lines: readonly string[]): {
    readonly nodeArgs: readonly string[];
    marked(name: string): boolean;
  } {
    const dir = freshDir('preload');
    const script = join(dir, 'preload.cjs');
    const mark = [
      "const { writeFileSync } = require('node:fs');",
      "const { join } = require('node:path');",
      "const mark = (name) => writeFileSync(join(__dirname, name + '.mark'), '');",
    ];
    writeFileSync(script, `${[...mark, ...lines].join('\n')}\n`);
    return {
      nodeArgs: ['--require', script],
      marked: (name) => existsSync(join(dir, `${name}.mark`)),
    };
  }

  /** Lines of a preload: the command's PUT of its module is never sent, stays in `held` and is
   *  marked `held`. Destroying it fails it as a lost connection does. */
  const HOLD_PUBLISH = `
const http = require('node:http');
const { request } = http;
let held;
http.request = (...args) => {
  const asked = request(...args);
  const { method, path } = args[0];
  if (method === 'PUT' && path.startsWith('/v1/database/')) {
    asked.end = () => {
      held = asked;
      mark('held');
      return asked;
    };
  }
  return asked;
};`;

  /** A line of a preload: SIGUSR2 raises an error nothing catches. */
  const faultOnSignal = (message: string): string =>
    `process.on('SIGUSR2', () => { throw new Error(${JSON.stringify(message)}); });`;

  /** Start `world` for the first time under a preload of HOLD_PUBLISH and `line`; resolves once
   *  its publish is held, with the pid of its host. */
  async function publishHeld(world: World, line: string): Promise<{ run: Run; host: number }> {
    const { nodeArgs, marked } = preloading(HOLD_PUBLISH, line);
    const run = command(world.root, startArguments(world, ['--access', 'open']), '', {}, nodeArgs);
    await until(
      () => marked('held') || run.exit() !== undefined,
      OPEN_MS,
      () => `the publish is held. stderr: ${run.stderr()}`,
    );
    expect(run.exit(), `PRECONDITION: the command runs. ${run.stderr()}`).toBeUndefined();
    return { run, host: hostOf(world) };
  }

  test('[lpw-17.8] a fault during a publish that never finishes stops the host at once and exits 1', async () => {
    const world = await create(freshDir('fault-held'), 'Owl Ridge');
    const message = 'the fault raised beside a publish';
    const { run, host } = await publishHeld(world, faultOnSignal(message));

    process.kill(run.pid, 'SIGUSR2');
    const exit = await exited(run, FAULT_EXIT_MS);
    const printed = `stdout: ${exit.stdout} stderr: ${exit.stderr}`;
    expect({ code: exit.code, signal: exit.signal }, printed).toEqual({ code: 1, signal: null });
    expect(exit.stderr.split('\n'), printed).toContain(`${SAID}${message}`);
    expect(exit.stdout, printed).not.toContain('stopped');
    expect(isAlive(host), `the host runs. ${printed}`).toBe(false);
    await expectNotServed(world);

    await serveOpen(world);
    expect(await gatePing(world), 'the next start').toBe(200);
  });

  test('[lpw-17.8] a SIGTERM that follows a fault does not make the command say the world stopped', async () => {
    const world = await create(freshDir('fault-signal'), 'Owl Ridge');
    const message = 'the fault raised ahead of a signal';
    // The monitor runs once the error is raised and before the command handles it.
    const { nodeArgs, marked } = preloading(
      faultOnSignal(message),
      "process.on('uncaughtExceptionMonitor', () => process.kill(process.pid, 'SIGTERM'));",
      "process.on('SIGTERM', () => mark('signalled'));",
    );
    const args = startArguments(world, ['--access', 'open']);
    const { run } = await opened(command(world.root, args, '', {}, nodeArgs));
    const host = hostOf(world);

    process.kill(run.pid, 'SIGUSR2');
    const exit = await exited(run);
    const printed = `stdout: ${exit.stdout} stderr: ${exit.stderr}`;
    expect(marked('signalled'), `PRECONDITION: the SIGTERM came before the exit.${printed}`).toBe(
      true,
    );
    expect({ code: exit.code, signal: exit.signal }, printed).toEqual({ code: 1, signal: null });
    expect(exit.stderr.split('\n'), printed).toContain(`${SAID}${message}`);
    expect(exit.stdout, printed).not.toContain('stopped');
    expect(isAlive(host), `the host runs. ${printed}`).toBe(false);
    await expectNotServed(world);
  });

  test('[lpw-17.8] a creation that fails while a SIGTERM waits for it is said, and the command exits 1', async () => {
    const world = await create(freshDir('failed-step'), 'Owl Ridge');
    const reason = 'the publish this test failed';
    // The command's own listener has run, and its stop waits, by the time the publish fails.
    const { run, host } = await publishHeld(
      world,
      `process.on('SIGTERM', () => setImmediate(() => held.destroy(new Error('${reason}'))));`,
    );

    process.kill(run.pid, 'SIGTERM');
    const exit = await exited(run);
    const printed = `stdout: ${exit.stdout} stderr: ${exit.stderr}`;
    expect({ code: exit.code, signal: exit.signal }, printed).toEqual({ code: 1, signal: null });
    const said = new RegExp(`^${SAID}the world could not be created: [^\\n]*${reason}`, 'm');
    expect(exit.stderr, printed).toMatch(said);
    expect(exit.stdout, printed).not.toContain('stopped');
    expect(isAlive(host), `the host runs. ${printed}`).toBe(false);
    await expectNotServed(world);
  });

  test('[lpw-17.8] a start whose error output alone nobody reads stops at its first question', async () => {
    const world = await create(freshDir('errors-unread'), 'Owl Ridge');
    // Its input stays open and silent, so only the question it cannot write ends the command.
    const pipes = { errorsUnread: true, inputOpen: true };
    const run = command(world.root, startArguments(world, []), '', pipes);
    const exit = await watched(run, () => {
      expect(hostsOf(world), `hosts of the world. stdout: ${run.stdout()}`).toEqual([]);
    });
    const printed = `stdout: ${exit.stdout}`;
    expect({ code: exit.code, signal: exit.signal }, printed).toEqual({ code: 0, signal: null });
    // The whole output: no `serving` line comes before it.
    expect(exit.stdout, printed).toBe(`world ${world.id} stopped\n`);
    await expectNotServed(world);
  });
});

test.describe('one world backed up and restored elsewhere, in order', () => {
  test.describe.configure({ mode: 'serial', timeout: TEST_MS });

  /** What the first test leaves for the others. */
  let kept:
    | {
        readonly world: World;
        readonly invite: string;
        /** The tokens of the friends the door admitted. */
        readonly tokens: readonly string[];
        /** The compared tables and their rows. */
        readonly rows: ReadonlyMap<string, readonly string[]>;
        /** Where the backup goes. */
        readonly to: string;
      }
    | undefined;
  let restored: World | undefined;

  function original(): NonNullable<typeof kept> {
    if (kept === undefined) throw new Error('PRECONDITION: the world was not read');
    return kept;
  }

  /** A new root whose directory of `world` holds the credentials of the original alone. */
  function besideCredentials(world: World): { root: string; dir: string } {
    const root = freshDir('restored');
    const dir = join(root, 'worlds', world.id);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    for (const name of ['keys', 'owner-token', 'tls', 'door-password']) {
      cpSync(join(world.dir, name), join(dir, name), { recursive: true });
    }
    chmodSync(join(dir, 'owner-token'), 0o600);
    return { root, dir };
  }

  /** The compared tables of the served `world` hold the rows read from the original. */
  async function expectEveryRow(world: World): Promise<void> {
    const { rows } = original();
    const read = await everyTable(world);
    const compared = new Map([...read].filter(([name]) => rows.has(name)));
    expect(Object.fromEntries(compared)).toEqual(Object.fromEntries(rows));
  }

  /** `world.json` as the server wrote it before there was an internal port. */
  const beforeInternalPort = ({ db, port }: World): string => JSON.stringify({ db, port });

  /** The served `world` has recorded an internal port beside the name and port it had, and its
   *  host listens there. */
  function expectInternalPortRecorded(world: World): void {
    expect(JSON.parse(readFileSync(worldFile(world), 'utf8'))).toEqual({
      db: world.db,
      port: world.port,
      internalPort: expect.any(Number),
    });
    expect(hostEndpoint(world), 'where the host listens').toEqual(fixedEndpoint(world));
  }

  test("[lpw-17.2] every table of a guarded world can be read as its owner, its friends' admissions among them", async () => {
    const world = await create(freshDir('original'), 'Delta Quay');
    const serving = await serve(world, [], `Password\n${PHRASE}\n`);
    const tokens = [
      await admittedByPhrase(world),
      await admittedByPhrase(world),
      await admittedByPhrase(world),
    ];

    const first = await everyTable(world);
    const mark = Date.now() + IDLE_MS;
    await until(
      () => Date.now() >= mark,
      2 * IDLE_MS,
      () => 'the clock passes the mark',
    );
    const second = await everyTable(world);
    expect([...second.keys()], 'the tables').toEqual([...first.keys()]);
    const same = (name: string): boolean =>
      JSON.stringify(first.get(name)) === JSON.stringify(second.get(name));
    const aside = [...first.keys()].filter((name) => !same(name));
    test.info().annotations.push({ type: 'set aside', description: aside.join(', ') });
    expect(aside.length, `set aside: ${aside.join(', ')}`).toBeLessThanOrEqual(SET_ASIDE_MAX);

    const rows = new Map([...second].filter(([name]) => !aside.includes(name)));
    expect(rows.size, 'compared tables').toBeGreaterThanOrEqual(COMPARED_MIN);
    const guarding = [...first.keys()].filter((name) => /access|admi/.test(name));
    expect(guarding).toEqual(expect.arrayContaining(['world_access', 'world_admission']));
    expect([...rows.keys()]).toEqual(expect.arrayContaining(guarding));
    const admissions = (rows.get('world_admission') ?? []).join('\n');
    for (const token of tokens) expect(admissions).toContain(identityOf(token));

    await stop(serving);
    kept = { world, invite: serving.invite, tokens, rows, to: join(freshDir('backups'), 'copy') };
  });

  test("[lpw-17.2] a backup holds the world's data and records and none of its credentials", async () => {
    const { world, to } = original();
    const exit = await once(world.root, ['backup', world.id, to]);
    expect(exit.code, exit.stderr).toBe(0);
    expect(exit.stdout).toBe(`backed up world ${world.id} to ${to}\n`);
    expect(readdirSync(to).sort()).toEqual(['data', 'state.json', 'world.json']);

    const { hash } = JSON.parse(readFileSync(join(world.dir, 'door-password'), 'utf8')) as {
      hash: string;
    };
    const secrets = [
      ownerToken(world),
      ...pemBody(join(world.dir, 'tls', 'key.pem')),
      ...pemBody(join(world.dir, 'keys', 'id_ecdsa')),
      hash,
      PHRASE,
    ];
    for (const text of secrets) expect(text.length, 'something to look for').toBeGreaterThan(7);
    expect(filesHolding(world.dir, ...secrets), 'where the world keeps them').toEqual([
      'door-password',
      'keys/id_ecdsa',
      'owner-token',
      'tls/key.pem',
    ]);
    expect(filesHolding(to, ...secrets), 'files of the backup').toEqual([]);
  });

  test('[lpw-17.2] a second backup to the same place is refused and leaves the first as it was', async () => {
    const { world, to } = original();
    const before = snapshot(to);
    expectRefused(await once(world.root, ['backup', world.id, to]));
    expect(snapshot(to)).toEqual(before);
  });

  test('[lpw-17.2] a world that is being served is not backed up', async () => {
    const { world } = original();
    const serving = await serve(world, []);
    const parent = freshDir('backups');
    expectRefused(await once(world.root, ['backup', world.id, join(parent, 'copy')]));
    expect(readdirSync(parent), 'what was written').toEqual([]);
    expect(await gatePing(world), 'the world is still served').toBe(200);
    await stop(serving);
  });

  test('[lpw-17.2] a restore beside the credentials alone puts back the data byte for byte', async () => {
    const { world, to } = original();
    const { root, dir } = besideCredentials(world);
    const exit = await once(root, ['restore', world.id, to]);
    expect(exit.code, exit.stderr).toBe(0);
    expect(exit.stdout).toBe(`restored world ${world.id} from ${to}\n`);
    const replicas = filesIn(join(to, 'data', 'replicas'));
    expect(Object.keys(replicas).length, 'files in the backup').toBeGreaterThan(0);
    expect(filesIn(join(dir, 'data', 'replicas'))).toEqual(replicas);
    restored = worldAt(root, world.id, world.name);
  });

  test('[lpw-17.2] the restored world opens with every row, admits its friends and has the same invite', async () => {
    const { invite, tokens } = original();
    if (restored === undefined) throw new Error('PRECONDITION: the world was not restored');
    const serving = await serve(restored, ['--access', 'password']);
    await expectEveryRow(restored);
    for (const token of tokens) await expectAdmittedByToken(restored, token);
    expect(JSON.parse(serving.invite)).toEqual(JSON.parse(invite));
  });

  test('[lpw-50.3] a start of a world with no internal port on file records one and keeps its data, name and port', async () => {
    const { world, invite } = original();
    writeFileSync(worldFile(world), beforeInternalPort(world));
    const serving = await serve(world, []);
    expectInternalPortRecorded(world);
    await expectEveryRow(world);
    expect(JSON.parse(serving.invite)).toEqual(JSON.parse(invite));
  });

  test('[lpw-50.3] a backup with no internal port on file, restored beside the credentials alone, starts with its data', async () => {
    const { world, to } = original();
    const old = join(freshDir('backups'), 'old');
    cpSync(to, old, { recursive: true });
    writeFileSync(worldFile({ ...world, dir: old }), beforeInternalPort(world));
    const { root } = besideCredentials(world);
    const exit = await once(root, ['restore', world.id, old]);
    expect(exit.code, exit.stderr).toBe(0);

    const again = worldAt(root, world.id, world.name);
    await serve(again, ['--access', 'password']);
    expectInternalPortRecorded(again);
    await expectEveryRow(again);
  });

  test('[lpw-17.2] a restore into a directory without the credentials is refused and writes nothing', async () => {
    const { world, to } = original();
    const root = freshDir('bare');
    const dir = join(root, 'worlds', world.id);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    expectRefused(await once(root, ['restore', world.id, to]), 'keys');
    expect(readdirSync(dir)).toEqual([]);
  });

  test('[lpw-17.2] a restore that cannot copy the backup leaves the world as it was and openable', async () => {
    test.skip(process.getuid?.() === 0, 'root reads a file of mode 000');
    const world = await create(freshDir('uncopied'), 'Delta Quay');
    await stop(await serveOpen(world));
    const to = join(freshDir('uncopied-backup'), 'copy');
    const backedUp = await once(world.root, ['backup', world.id, to]);
    expect(backedUp.code, `PRECONDITION: a backup. ${backedUp.stderr}`).toBe(0);

    const replicas = join(to, 'data', 'replicas');
    const deep = Object.keys(filesIn(replicas)).at(-1);
    if (deep === undefined) throw new Error('PRECONDITION: the backup holds no replica file');
    const unreadable = join(replicas, deep);
    const { mode } = statSync(unreadable);
    const [entries, files] = [readdirSync(world.dir).sort(), filesIn(world.dir)];
    expect(Object.keys(files), 'PRECONDITION: what is compared').toEqual(
      expect.arrayContaining(['state.json', join('data', 'replicas', deep)]),
    );
    chmodSync(unreadable, 0o000);
    try {
      const exit = await once(world.root, ['restore', world.id, to]);
      const printed = `stdout: ${exit.stdout} stderr: ${exit.stderr}`;
      expect(exit.code, printed).toBe(EXIT_REFUSED);
      expect(exit.stderr, printed).toMatch(
        new RegExp(`^${SAID}[^\\n]*were not changed[^\\n]*\\n$`),
      );
      expect(existsSync(join(world.dir, 'data.restoring')), `a part copy. ${printed}`).toBe(false);
      expect(readdirSync(world.dir).sort(), `the entries. ${printed}`).toEqual(entries);
      expect(filesIn(world.dir), `the files. ${printed}`).toEqual(files);
    } finally {
      chmodSync(unreadable, mode & 0o777);
    }

    await serveOpen(world);
    expect(await gatePing(world)).toBe(200);
  });
});
