import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes, X509Certificate } from 'node:crypto';
import { createSocket } from 'node:dgram';
import { once as emitted } from 'node:events';
import {
  cpSync,
  existsSync,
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
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import {
  type AddressInfo,
  createServer,
  connect as netConnect,
  type Server,
  type Socket,
} from 'node:net';
import { networkInterfaces, tmpdir } from 'node:os';
import { basename, dirname, join, relative } from 'node:path';
import {
  type ConnectionOptions,
  checkServerIdentity,
  createServer as createTlsServer,
  type SecureVersion,
  type TLSSocket,
  connect as tlsConnect,
} from 'node:tls';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';
import { shellDriver } from './driver';

// acme.spec.ts: the standalone server package certifying its own domain name or public address with
// Pebble, Let's Encrypt's ACME test server, and seen from outside: what the command prints, its exit
// code, TLS sockets to this computer's own network address, the files under the world's directory,
// and SQL asked of the world's host as its owner.
//
// Each test has its own authority (Pebble, or a TLS server of the test where the authority must
// misbehave) and world, and ends everything it started. No name leaves this computer: Pebble asks a
// DNS answerer of the test, and for an address it issues without dialling it. Linux only (/proc).
// No fixed sleep: every wait polls a predicate with a bound.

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
const PEBBLE_IMAGE =
  'ghcr.io/letsencrypt/pebble:2.10.3@sha256:0c81f05db371f436c97fb894bd6d2ab8fc9c8e2ce40f8bef8a8e15941bcd75ef';
/** A loopback address nothing listens on: a name that resolves to it fails its challenge. */
const NOWHERE = '127.0.0.2';
/** The public address the worlds are certified for. Nothing connects to it. */
const PUBLIC = '8.8.8.8';
/** Ports of this computer that other work uses. */
const RESERVED_PORTS = [3970, 5470, 5471, 5472, 5473, 5474, 5475, 5476, 5477, 9470];

const EXIT_REFUSED = 1;

const TEST_MS = 180_000;
/** How long the one-time setup may take, the pull of Pebble's image included. */
const SETUP_MS = 300_000;
/** How long one docker command may take, a pull included. */
const DOCKER_MS = 180_000;
/** How long a world may take to open or be refused, one order with the authority included. */
const OPEN_MS = 40_000;
/** How long a command that was told to stop, or that does one thing, may take to exit. */
const EXIT_MS = 20_000;
/** How long a start told to stop while the authority owes it an answer may take to exit. */
const CUT_SHORT_MS = 15_000;
/** How long one request or connection may take. */
const REQUEST_MS = 15_000;
/** How long Pebble may take to answer its first request. */
const PEBBLE_MS = 10_000;
/** How long the renewal, or the expiry, of a BRIEF certificate may take to show. */
const RENEW_MS = 30_000;
/** The same of a certificate that lives longer than BRIEF. */
const LATE_RENEW_MS = 60_000;
/** How far apart the looks of a wait for a renewal are. */
const LOOK_MS = 200;

/** Certificate lives, in seconds; a renewal is due after two thirds. */
const BRIEF = 15;
/** Leaves seconds between a refused renewal and the certificate's end. */
const SHORT = 30;
/** Leaves time to start the command again between the two. */
const RESTARTABLE = 60;
const LONG = 7_776_000;
/** 160 hours: long, and within what a certificate for an address may live. */
const SHORTLIVED = 576_000;

/** What the command says of an address it does not certify. */
const NOT_AN_ADDRESS =
  '--public-address takes an IPv4 address: four numbers from 0 to 255 with dots between, and no leading zero';
const NOT_PUBLIC =
  '--public-address takes an address the internet reaches: a private, shared, loopback, link-local, documentation, multicast or reserved address is given no certificate';

test.describe.configure({ timeout: TEST_MS });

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

/** Where the command asks for a certificate and answers the challenge. */
interface Authority {
  readonly directory: string;
  readonly challengePort: number;
}

interface Pebble extends Authority {
  /** The root (PEM) of the certificates its first process issues. A restarted one issues from
   *  another root, which this does not give. */
  readonly root: string;
  /** Have every name resolve to `address` from now on. */
  pointAt(address: string): void;
  /** Kill it: the authority cannot be reached until a restart. */
  stop(): Promise<void>;
  /** Replace it with a new process at the same addresses, which holds no authorization, and wait
   *  until that answers. */
  restart(): Promise<void>;
}

let base: string | undefined;
const runs: Run[] = [];
/** What closes the DNS answerers of the test. */
const closers: (() => void)[] = [];

function testBase(): string {
  if (base === undefined) throw new Error('the test directory was not made');
  return base;
}

const packageDir = (): string => join(testBase(), 'package');
const pebbleDir = (): string => join(testBase(), 'pebble');
const freshDir = (name: string): string => mkdtempSync(join(testBase(), `${name}-`));

// --- Waiting --------------------------------------------------------------------------------

/** Wait until `check` holds, looking every `every` ms; `what` says, on a timeout, what did not
 *  happen. */
async function until(
  check: () => boolean | Promise<boolean>,
  ms: number,
  what: () => string,
  every = 20,
): Promise<void> {
  try {
    await expect.poll(async () => check(), { timeout: ms, intervals: [every] }).toBe(true);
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

function killIfThere(pid: number): void {
  try {
    process.kill(pid, 'SIGKILL');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
  }
}

/** The one host of `world`. */
function hostOf(world: World): number {
  const [pid, ...others] = processesHolding(world.data);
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

/** Run the package's command on the worlds under `root`, with no input. Its environment is a path,
 *  an empty home and `env`, and it runs outside the repository. */
function command(
  root: string,
  args: readonly string[],
  env: Readonly<Record<string, string>> = {},
): Run {
  const child = spawn(process.execPath, [join(packageDir(), SCRIPT), '--dir', root, ...args], {
    stdio: ['pipe', 'pipe', 'pipe'],
    cwd: testBase(),
    env: { PATH: process.env.PATH, HOME: join(testBase(), 'home'), ...env },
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
  child.stdin.end();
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
const once = (root: string, args: readonly string[]): Promise<Exit> => exited(command(root, args));

/** Look again and again until `run`, a start that is refused, has exited, at least once. */
async function watched(run: Run, look: () => void): Promise<Exit> {
  const end = Date.now() + OPEN_MS;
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

/** Start `world` with no domain name and wait for its invite. */
const serveOpen = (world: World): Promise<Serving> =>
  opened(command(world.root, startArguments(world, ['--access', 'open'])));

/** Run a start of `world` under what `naming` names, certified by `authority`. */
const startCertified = (world: World, naming: readonly string[], authority: Authority): Run =>
  command(
    world.root,
    startArguments(world, [
      ...['--access', 'open', ...naming],
      ...['--acme-directory', authority.directory],
      ...['--challenge-port', String(authority.challengePort)],
    ]),
    { NODE_EXTRA_CA_CERTS: minicaPath() },
  );

/** Run a start of `world` under `domain`, certified by `authority`. */
const startUnder = (world: World, domain: string, authority: Authority): Run =>
  startCertified(world, ['--domain', domain], authority);

/** Start `world` under `domain` and wait for its invite. */
const serveUnder = (world: World, domain: string, authority: Authority): Promise<Serving> =>
  opened(startUnder(world, domain, authority));

/** Run a start of `world` under the public address `address`, certified by `authority`. */
const startAt = (world: World, address: string, authority: Authority): Run =>
  startCertified(world, ['--public-address', address], authority);

/** Start `world` under `address` and wait for its invite. */
const serveAt = (world: World, address: string, authority: Authority): Promise<Serving> =>
  opened(startAt(world, address, authority));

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

/** Wait for a start of `world` to be refused, its port never listened on beyond loopback. */
async function neverServed(world: World, run: Run): Promise<Exit> {
  const exit = await watched(run, () => {
    const beyond = listeners().filter((at) => at.port === world.port && !isLoopback(at));
    expect(beyond, 'listeners beyond loopback').toEqual([]);
  });
  await expectNotServed(world);
  return exit;
}

/** End everything a test started, whatever state it left it in: the commands, their hosts and
 *  Pebble, whose command lines all hold the test directory. */
async function endAll(): Promise<void> {
  for (const close of closers.splice(0)) close();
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

const worldCertificate = ({ dir }: World): X509Certificate =>
  new X509Certificate(readFileSync(join(dir, 'tls', 'cert.pem')));

const acmePath = ({ dir }: World, name: string): string => join(dir, 'tls', 'acme', name);

/** What the command keeps of its asks. */
const acmeState = (world: World): { askedAt: number; refused: boolean } =>
  JSON.parse(readFileSync(acmePath(world, 'state.json'), 'utf8')) as {
    askedAt: number;
    refused: boolean;
  };

/** When `certificate` expires, in wall-clock ms. */
const expiryOf = (certificate: X509Certificate): number => Date.parse(certificate.validTo);

// --- The world's address, from this computer's network --------------------------------------

const authorityOf = ({ address, port }: Endpoint): string => `${address}:${port}`;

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

/** Plain HTTP under `name`, a domain or an address, gets no HTTP answer beyond loopback. */
async function expectNoPlaintext(world: World, name: string): Promise<void> {
  const request = `GET /v1/ping HTTP/1.1\r\nHost: ${name}:${world.port}\r\n\r\n`;
  expect(await plainAnswer(world.beyond, request), 'plain HTTP').not.toContain('HTTP/');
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
  if (typeof answer === 'string') {
    throw new Error(`the handshake with ${authorityOf(to)}: ${answer}`);
  }
  expect(answer.protocol).toBe('TLSv1.3');
  return answer.certificate;
}

/** A TLS connection to `world` that trusts `root` alone and expects the server `expected` says;
 *  rejects when the certificate shown does not verify. */
function trusting(
  world: World,
  root: string,
  expected: Pick<ConnectionOptions, 'servername' | 'checkServerIdentity'>,
): Promise<TLSSocket> {
  return new Promise((resolve, reject) => {
    const socket = tlsConnect({
      host: world.beyond.address,
      port: world.beyond.port,
      ...expected,
      ca: root,
      rejectUnauthorized: true,
    });
    const late = setTimeout(() => {
      socket.destroy(new Error(`no handshake within ${REQUEST_MS} ms`));
    }, REQUEST_MS);
    socket.once('secureConnect', () => {
      clearTimeout(late);
      resolve(socket);
    });
    // Stays for the connection's life: one the listener drops while it is idle is no crash.
    socket.on('error', (error) => {
      clearTimeout(late);
      reject(error);
    });
  });
}

/** The connection a browser at `domain` makes. */
const secured = (world: World, domain: string, root: string): Promise<TLSSocket> =>
  trusting(world, root, { servername: domain });

const certificateOf = (socket: TLSSocket): X509Certificate =>
  new X509Certificate(socket.getPeerCertificate().raw);

/** The certificate `world` shows such a browser. */
async function verifiedCertificate(
  world: World,
  domain: string,
  root: string,
): Promise<X509Certificate> {
  const socket = await secured(world, domain, root);
  const certificate = certificateOf(socket);
  socket.destroy();
  return certificate;
}

/** The certificate `world` shows a browser at `address`, which sends no server name. */
async function verifiedCertificateAt(
  world: World,
  address: string,
  root: string,
): Promise<X509Certificate> {
  const socket = await trusting(world, root, {
    checkServerIdentity: (_dialled, certificate) => checkServerIdentity(address, certificate),
  });
  const certificate = certificateOf(socket);
  socket.destroy();
  return certificate;
}

/** Everything the listener sends over `socket` for a GET of its page, once the connection ends. */
function pageOver(socket: TLSSocket, host: string): Promise<string> {
  return new Promise((resolve, reject) => {
    let got = '';
    const late = setTimeout(() => {
      reject(new Error(`the page did not end within ${REQUEST_MS} ms`));
      socket.destroy();
    }, REQUEST_MS);
    socket.on('data', (chunk: Buffer) => {
      got += chunk.toString('latin1');
    });
    socket.on('close', () => {
      clearTimeout(late);
      resolve(got);
    });
    socket.write(`GET / HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`);
  });
}

/** Wait until `world` shows another certificate than `first`, and return it. */
async function renewedFrom(
  world: World,
  run: Run,
  first: X509Certificate,
): Promise<X509Certificate> {
  let shown = first;
  await until(
    async () => {
      shown = await shownCertificate(world.beyond);
      return shown.serialNumber !== first.serialNumber;
    },
    RENEW_MS,
    () => `the certificate is renewed. stdout: ${run.stdout()} stderr: ${run.stderr()}`,
    LOOK_MS,
  );
  return shown;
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

/** The status of a ping through the gate on loopback. */
const gatePing = async (world: World): Promise<number> =>
  (await ask(world.gate, { method: 'GET', path: '/v1/ping' })).status;

/** The status a WebSocket upgrade of the world's database gets beyond loopback at the name `host`
 *  from the page it serves there. */
function upgradeStatus({ beyond, db }: World, host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const asked = httpsRequest({
      host: beyond.address,
      port: beyond.port,
      method: 'GET',
      path: `/v1/database/${db}/subscribe`,
      rejectUnauthorized: false,
      agent: false,
      headers: {
        Host: host,
        Origin: `https://${host}`,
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

/** The names the world lists, sorted. */
const listedNames = async (world: World): Promise<string[]> =>
  (await rowsOf(world, 'world_name')).map(([name]) => String(name)).sort();

const keyName = (world: World): string =>
  `spki:${fingerprintOf(worldCertificate(world))}/${world.db}`;
const domainName = (world: World, domain: string): string =>
  `dns:${domain}:${world.port}/${world.db}`;
const bothNames = (world: World, domain: string): string[] =>
  [keyName(world), domainName(world, domain)].sort();
const keyAndAddressNames = (world: World, address: string): string[] =>
  [keyName(world), `ip:${address}:${world.port}/${world.db}`].sort();

/** Wait until the world lists the name of its key and no other; resolves with the time it did. */
async function untilKeyNameAlone(world: World, run: Run, ms: number): Promise<number> {
  const alone = JSON.stringify([keyName(world)]);
  let listed: string[] = [];
  await until(
    async () => {
      listed = await listedNames(world);
      return JSON.stringify(listed) === alone;
    },
    ms,
    () => {
      const exit = run.exit();
      const state =
        exit === undefined
          ? 'the command still runs'
          : `the command exited with code ${exit.code}, signal ${exit.signal}`;
      return `the world lists its key's name alone, not ${listed.join(', ')}. stderr: ${run.stderr()} stdout: ${run.stdout()} ${state}`;
    },
    LOOK_MS,
  );
  return Date.now();
}

// --- The certificate authority ----------------------------------------------------------------

/** The root that signed Pebble's own HTTPS certificate. */
const minicaPath = (): string => join(pebbleDir(), 'test', 'certs', 'pebble.minica.pem');

/** Copy Pebble and its test certificates out of its image. */
function takePebble(): void {
  const docker = (...args: readonly string[]): string =>
    execFileSync('docker', args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: DOCKER_MS,
    }).trim();
  mkdirSync(pebbleDir());
  const container = docker('create', PEBBLE_IMAGE);
  try {
    docker('cp', `${container}:/app`, join(pebbleDir(), 'pebble'));
    docker('cp', `${container}:/test`, join(pebbleDir(), 'test'));
  } finally {
    docker('rm', container);
  }
}

/** `count` different ports nothing listens on. */
async function freePorts(count: number): Promise<number[]> {
  const servers: Server[] = [];
  const ports: number[] = [];
  try {
    while (ports.length < count) {
      const server = createServer();
      servers.push(server);
      server.listen(0, '0.0.0.0');
      await emitted(server, 'listening');
      const { port } = server.address() as AddressInfo;
      if (!RESERVED_PORTS.includes(port)) ports.push(port);
    }
  } finally {
    for (const server of servers) {
      server.close();
      await emitted(server, 'close');
    }
  }
  return ports;
}

/** The DNS answer to `query`: `address` for an A question, no record for any other. */
function dnsAnswer(query: Buffer, address: string): Buffer {
  let at = 12;
  while (query.readUInt8(at) !== 0) at += query.readUInt8(at) + 1;
  at += 1;
  const isA = query.readUInt16BE(at) === 1;
  const head = Buffer.alloc(12);
  query.copy(head, 0, 0, 2);
  head.writeUInt16BE(0x8580, 2);
  head.writeUInt16BE(1, 4);
  head.writeUInt16BE(isA ? 1 : 0, 6);
  const parts = [head, query.subarray(12, at + 4)];
  if (isA) {
    const record = Buffer.alloc(16);
    record.writeUInt16BE(0xc00c, 0);
    record.writeUInt16BE(1, 2);
    record.writeUInt16BE(1, 4);
    record.writeUInt32BE(0, 6);
    record.writeUInt16BE(4, 10);
    for (const [index, byte] of address.split('.').entries()) {
      record.writeUInt8(Number(byte), 12 + index);
    }
    parts.push(record);
  }
  return Buffer.concat(parts);
}

/** Answer DNS over TCP and UDP on one loopback port, every name with the address last pointed at. */
async function startDns(first: string): Promise<{ port: number; pointAt(address: string): void }> {
  let address = first;
  const tcp = createServer((socket) => {
    let got = Buffer.alloc(0);
    socket.on('error', () => undefined);
    socket.on('data', (chunk: Buffer) => {
      got = Buffer.concat([got, chunk]);
      while (got.length >= 2 && got.length >= 2 + got.readUInt16BE(0)) {
        const end = 2 + got.readUInt16BE(0);
        const answer = dnsAnswer(got.subarray(2, end), address);
        got = Buffer.from(got.subarray(end));
        const length = Buffer.alloc(2);
        length.writeUInt16BE(answer.length);
        socket.write(Buffer.concat([length, answer]));
      }
    });
  });
  closers.push(() => tcp.close());
  tcp.listen(0, '127.0.0.1');
  await emitted(tcp, 'listening');
  const { port } = tcp.address() as AddressInfo;

  const udp = createSocket('udp4');
  closers.push(() => udp.close());
  udp.on('message', (query, from) => udp.send(dnsAnswer(query, address), from.port, from.address));
  udp.bind(port, '127.0.0.1');
  await emitted(udp, 'listening');
  return {
    port,
    pointAt: (next) => {
      address = next;
    },
  };
}

/** The body of a 200 answer of Pebble's. */
function pebbleSays(port: number, path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const asked = httpsRequest({
      host: 'localhost',
      port,
      path,
      ca: readFileSync(minicaPath()),
      agent: false,
      headers: { 'User-Agent': 'acme-e2e' },
    });
    asked.on('response', (response) => {
      let text = '';
      response.setEncoding('utf8');
      response.on('data', (chunk: string) => {
        text += chunk;
      });
      response.on('error', reject);
      response.on('end', () => {
        if (response.statusCode === 200) resolve(text);
        else reject(new Error(`Pebble's ${path}: HTTP ${response.statusCode} ${text}`));
      });
    });
    asked.on('error', reject);
    asked.setTimeout(REQUEST_MS, () => {
      asked.destroy(new Error(`Pebble's ${path}: no answer within ${REQUEST_MS} ms`));
    });
    asked.end();
  });
}

interface PebbleOptions {
  /** Issue without dialling what an order names. */
  readonly alwaysValid?: boolean;
  /** Offer the profile `shortlived` too, whose certificates live this many seconds. */
  readonly shortlived?: number;
}

/** Start a Pebble whose certificates live `validityPeriod` seconds and to which every name
 *  resolves to `address`. */
async function startPebble(
  validityPeriod: number,
  address = LAN,
  { alwaysValid = false, shortlived }: PebbleOptions = {},
): Promise<Pebble> {
  const dns = await startDns(address);
  const [api, management, challengePort, tlsPort] = await freePorts(4);
  const own = join(pebbleDir(), 'test', 'certs', 'localhost');
  const config = join(freshDir('authority'), 'config.json');
  writeFileSync(
    config,
    JSON.stringify({
      pebble: {
        listenAddress: `127.0.0.1:${api}`,
        managementListenAddress: `127.0.0.1:${management}`,
        certificate: join(own, 'cert.pem'),
        privateKey: join(own, 'key.pem'),
        httpPort: challengePort,
        tlsPort,
        ocspResponderURL: '',
        externalAccountBindingRequired: false,
        retryAfter: { authz: 1, order: 1 },
        keyAlgorithm: 'ecdsa',
        profiles: {
          default: { description: 'test', validityPeriod },
          ...(shortlived === undefined
            ? {}
            : { shortlived: { description: 'test', validityPeriod: shortlived } }),
        },
      },
    }),
  );
  /** Start a process on the config and wait until it answers. */
  const launch = async () => {
    const child = spawn(
      join(pebbleDir(), 'pebble'),
      ['-config', config, '-dnsserver', `127.0.0.1:${dns.port}`],
      {
        cwd: testBase(),
        env: {
          PATH: process.env.PATH,
          PEBBLE_VA_NOSLEEP: '1',
          // At 0 Pebble still reuses a valid authorization for about 1 later order in 100, and no
          // value means never: a test that needs a later order refused must not ask this process.
          PEBBLE_AUTHZREUSE: '0',
          ...(alwaysValid ? { PEBBLE_VA_ALWAYS_VALID: '1' } : {}),
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    let log = '';
    const note = (chunk: unknown): void => {
      log += String(chunk);
    };
    child.stdout.on('data', note);
    child.stderr.on('data', note);
    child.on('error', note);
    await until(
      () =>
        pebbleSays(api, '/dir').then(
          () => true,
          () => false,
        ),
      PEBBLE_MS,
      () => `Pebble answers. It printed: ${log}`,
      LOOK_MS,
    );
    return child;
  };
  let current = await launch();
  const kill = async (): Promise<void> => {
    if (current.exitCode !== null || current.signalCode !== null) return;
    const gone = emitted(current, 'exit');
    current.kill('SIGKILL');
    await gone;
  };
  return {
    directory: `https://localhost:${api}/dir`,
    challengePort,
    root: await pebbleSays(management, '/roots/0'),
    pointAt: dns.pointAt,
    stop: kill,
    restart: async () => {
      await kill();
      current = await launch();
    },
  };
}

/** Start a Pebble that certifies any address: for `shortlived` seconds under the profile of that
 *  name, and for LONG under its other one. */
const startAddressPebble = (shortlived: number): Promise<Pebble> =>
  startPebble(LONG, LAN, { alwaysValid: true, shortlived });

interface FakeAuthority extends Authority {
  /** How many connections were made to it. */
  connections(): number;
  /** When its last whole request arrived, in wall-clock ms. */
  askedAt(): number | undefined;
}

/** An authority on 127.0.0.1 that shows Pebble's own certificate and does `answer` with each
 *  connection a whole request arrived on, and nothing else. It listens on `at`, or on a free port. */
async function startFake(answer: (socket: TLSSocket) => void, at?: number): Promise<FakeAuthority> {
  const [free, challengePort] = await freePorts(2);
  const port = at ?? free;
  const own = join(pebbleDir(), 'test', 'certs', 'localhost');
  const held = new Set<Socket>();
  let connections = 0;
  let askedAt: number | undefined;
  const server = createTlsServer(
    { cert: readFileSync(join(own, 'cert.pem')), key: readFileSync(join(own, 'key.pem')) },
    (socket) => {
      let got = '';
      socket.on('error', () => undefined);
      socket.on('data', (chunk: Buffer) => {
        got += chunk.toString('latin1');
        if (!got.endsWith('\r\n\r\n')) return;
        askedAt = Date.now();
        answer(socket);
      });
    },
  );
  server.on('tlsClientError', () => undefined);
  server.on('connection', (socket: Socket) => {
    connections += 1;
    held.add(socket);
    socket.on('error', () => undefined);
    socket.on('close', () => held.delete(socket));
  });
  closers.push(() => {
    server.close();
    for (const socket of held) socket.destroy();
  });
  server.listen(port, '127.0.0.1');
  await emitted(server, 'listening');
  return {
    directory: `https://localhost:${port}/dir`,
    challengePort,
    connections: () => connections,
    askedAt: () => askedAt,
  };
}

// --- Hooks ----------------------------------------------------------------------------------

test.beforeAll(() => {
  test.setTimeout(SETUP_MS);
  if (!existsSync(join(BUILT, SCRIPT))) {
    throw new Error(`the server package is not built at ${BUILT}: just server-package open_join`);
  }
  base = realpathSync(mkdtempSync(join(tmpdir(), 'mr-acme-e2e-')));
  mkdirSync(join(base, 'home'));
  cpSync(BUILT, packageDir(), { recursive: true });
  takePebble();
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

test('[lpw-48.1] a start with a domain prints its invite and serves a certificate the authority issued over the key of the world', async () => {
  const domain = 'fern.friends.test';
  const pebble = await startPebble(LONG);
  const world = await create(freshDir('issued'), 'Fern Hollow');
  const { run, invite } = await serveUnder(world, domain, pebble);

  const fingerprint = fingerprintOf(worldCertificate(world));
  expect(JSON.parse(invite)).toEqual({
    uri: `wss://${domain}:${world.port}`,
    db: world.db,
    fingerprint,
  });
  const before = run.stdout().split('\n');
  const issued = before.findIndex((line) => line.includes(domain) && line.includes('valid until'));
  const serving = before.findIndex((line) => line.startsWith(`serving world ${world.id} `));
  expect(issued, `the line on the certificate. ${run.stdout()}`).toBeGreaterThanOrEqual(0);
  expect(issued, 'comes before the world is served').toBeLessThan(serving);

  const served = await verifiedCertificate(world, domain, pebble.root);
  expect(served.subjectAltName).toBe(`DNS:${domain}`);
  expect(fingerprintOf(served)).toBe(fingerprint);
});

test('[lpw-48.1] the page and the WebSocket are both served under the domain', async () => {
  const domain = 'moss.friends.test';
  const pebble = await startPebble(LONG);
  const world = await create(freshDir('page'), 'Moss Gate');
  await serveUnder(world, domain, pebble);

  const host = `${domain}:${world.port}`;
  const page = await ask(world.beyond, { method: 'GET', path: '/', headers: { Host: host } }, true);
  expect(page.status, page.body).toBe(200);
  expect(page.body).toMatch(/<!doctype html>/i);
  expect(await upgradeStatus(world, host), 'the WebSocket').toBe(101);
});

test('[lpw-48.1] the certificate is renewed by the same process over the same key', async () => {
  const domain = 'heron.friends.test';
  const pebble = await startPebble(BRIEF);
  const world = await create(freshDir('renewed'), 'Heron Marsh');
  const { run, invite } = await serveUnder(world, domain, pebble);
  const host = hostOf(world);
  const first = await shownCertificate(world.beyond);

  await renewedFrom(world, run, first);
  const renewed = await verifiedCertificate(world, domain, pebble.root);
  expect(renewed.subjectAltName).toBe(`DNS:${domain}`);
  const { fingerprint } = JSON.parse(invite) as { fingerprint: string };
  expect(fingerprintOf(renewed), 'the key of the invite').toBe(fingerprint);
  await until(
    () =>
      run
        .stdout()
        .split('\n')
        .some((line) => line.includes(domain) && line.includes('renewed')),
    EXIT_MS,
    () => `the renewal is said. stdout: ${run.stdout()}`,
  );
  expect(run.exit(), 'the command runs').toBeUndefined();
  expect(hostOf(world), 'the same host').toBe(host);
});

test('[lpw-48.1] a connection made before a renewal still carries a request after it', async () => {
  const domain = 'owl.friends.test';
  const pebble = await startPebble(BRIEF);
  const world = await create(freshDir('carried'), 'Owl Ridge');
  const { run } = await serveUnder(world, domain, pebble);
  const first = await shownCertificate(world.beyond);

  // The listener drops a connection that asks nothing for 10 s, so each look replaces the held one.
  let held = await secured(world, domain, pebble.root);
  expect(certificateOf(held).serialNumber, 'PRECONDITION').toBe(first.serialNumber);
  await until(
    async () => {
      const next = await secured(world, domain, pebble.root);
      if (certificateOf(next).serialNumber !== first.serialNumber) {
        next.destroy();
        return true;
      }
      held.destroy();
      held = next;
      return false;
    },
    RENEW_MS,
    () => `the certificate is renewed. stderr: ${run.stderr()}`,
    LOOK_MS,
  );
  const page = await pageOver(held, `${domain}:${world.port}`);
  expect(page.slice(0, 80)).toMatch(/^HTTP\/1\.1 200 /);
});

test('[lpw-48.1] after a renewal TLS 1.2 is still refused and plain HTTP still gets no answer', async () => {
  const domain = 'delta.friends.test';
  const pebble = await startPebble(BRIEF);
  const world = await create(freshDir('strict'), 'Delta Quay');
  const { run } = await serveUnder(world, domain, pebble);
  await renewedFrom(world, run, await shownCertificate(world.beyond));

  expect(await handshake(world.beyond, 'TLSv1.2')).toBe('refused');
  await expectNoPlaintext(world, domain);
  // The positive control: TLS 1.3 is answered.
  await shownCertificate(world.beyond);
});

test('[lpw-48.1] once the world is open nothing answers the challenge and it alone listens beyond loopback', async () => {
  const domain = 'amber.friends.test';
  const pebble = await startPebble(LONG);
  const world = await create(freshDir('answerer'), 'Amber Fen');
  const { run } = await serveUnder(world, domain, pebble);

  const answerer = { address: LAN, port: pebble.challengePort };
  expect(await tcpAnswer(answerer), 'the port of the challenge').toBe('ECONNREFUSED');
  const beyond = listenersOf(run.pid).filter((at) => !isLoopback(at));
  expect(beyond, 'listeners beyond loopback').toEqual([world.beyond]);
});

test('[lpw-48.2] a first start whose authority cannot be reached is refused and the world opens without a domain', async () => {
  const domain = 'fern.unreached.test';
  const [closed, challengePort] = await freePorts(2);
  const nobody = { directory: `https://localhost:${closed}/dir`, challengePort };
  const world = await create(freshDir('unreached'), 'Fern Hollow');

  const exit = await neverServed(world, startUnder(world, domain, nobody));
  expectRefused(exit, `no certificate for ${domain}`);

  const serving = await serveOpen(world);
  expect(await gatePing(world), 'the start without a domain').toBe(200);
  await stop(serving);
});

test('[lpw-48.2] a first order the authority refuses ends the start with its reason and nothing served', async () => {
  const domain = 'moss.refused.test';
  const pebble = await startPebble(LONG, NOWHERE);
  const world = await create(freshDir('refused'), 'Moss Gate');

  const exit = await neverServed(world, startUnder(world, domain, pebble));
  expectRefused(exit, `no certificate for ${domain}: `);
  // Pebble's words: the problem's type, or its detail, which names the address it dialled.
  expect(exit.stderr).toMatch(/error:connection|connection refused|127\.0\.0\.2/);
  expect(existsSync(acmePath(world, 'cert.pem')), 'a kept certificate').toBe(false);
});

test('[lpw-48.2] a second start soon after a refusal is refused without asking the authority', async () => {
  const domain = 'heron.refused.test';
  const pebble = await startPebble(LONG, NOWHERE);
  const world = await create(freshDir('spaced'), 'Heron Marsh');
  const first = await neverServed(world, startUnder(world, domain, pebble));
  expectRefused(first, `no certificate for ${domain}`);
  const { askedAt } = acmeState(world);
  expect(askedAt, 'PRECONDITION: the ask is recorded').toBeGreaterThan(0);

  // From here an order would succeed.
  pebble.pointAt(LAN);
  const second = await neverServed(world, startUnder(world, domain, pebble));
  expectRefused(second, 'can be asked again in');
  expect(acmeState(world).askedAt, 'the last ask').toBe(askedAt);
});

test('[lpw-48.2] a renewal that fails is logged and the first certificate stays served with no plaintext', async () => {
  const domain = 'owl.failing.test';
  const pebble = await startPebble(BRIEF);
  const world = await create(freshDir('failing'), 'Owl Ridge');
  const { run } = await serveUnder(world, domain, pebble);
  const first = await shownCertificate(world.beyond);
  await pebble.stop();

  await until(
    () => run.stderr().includes(`${SAID}the certificate for ${domain} was not renewed: `),
    RENEW_MS,
    () => `the failure is logged. stderr: ${run.stderr()}`,
    LOOK_MS,
  );
  expect((await shownCertificate(world.beyond)).serialNumber).toBe(first.serialNumber);
  await expectNoPlaintext(world, domain);
  expect(run.exit(), 'the command runs').toBeUndefined();
});

test('[lpw-48.2] the key of the world and the key of the account are in no other file, output or backup', async () => {
  const domain = 'delta.keys.test';
  const pebble = await startPebble(LONG);
  const world = await create(freshDir('keys'), 'Delta Quay');
  const serving = await serveUnder(world, domain, pebble);
  await stop(serving);

  const worldKey = pemBody(join(world.dir, 'tls', 'key.pem'));
  const accountKey = pemBody(acmePath(world, 'account.pem'));
  const keys = [...worldKey, ...accountKey];
  for (const line of keys) expect(line.length, 'something to look for').toBeGreaterThan(7);
  expect(filesHolding(world.dir, ...worldKey)).toEqual(['tls/key.pem']);
  expect(filesHolding(world.dir, ...accountKey)).toEqual(['tls/acme/account.pem']);
  const { run } = serving;
  for (const line of keys) {
    expect(run.stdout().includes(line), 'a key in stdout').toBe(false);
    expect(run.stderr().includes(line), 'a key in stderr').toBe(false);
  }
  expect(statSync(acmePath(world, 'account.pem')).mode & 0o777, 'account.pem').toBe(0o600);
  expect(statSync(join(world.dir, 'tls', 'acme')).mode & 0o777, 'tls/acme').toBe(0o700);

  const to = join(freshDir('backups'), 'copy');
  const backup = await once(world.root, ['backup', world.id, to]);
  expect(backup.code, backup.stderr).toBe(0);
  expect(readdirSync(to), 'the backup').toContain('world.json');
  expect(readdirSync(to), 'the backup').not.toContain('tls');
  expect(filesHolding(to, ...keys), 'files of the backup').toEqual([]);
});

test('[lpw-48.2] a first start whose authority cuts its answer short is refused soon after', async () => {
  const domain = 'fern.cut.test';
  const authority = await startFake((socket) => {
    const head = ['HTTP/1.1 200 OK', 'content-type: application/json', 'content-length: 100'];
    socket.end(`${head.join('\r\n')}\r\n\r\n{"newNonce`);
  });
  const world = await create(freshDir('cut'), 'Fern Hollow');

  const exit = await neverServed(world, startUnder(world, domain, authority));
  const asked = authority.askedAt();
  if (asked === undefined) throw new Error(`the authority was not asked. ${exit.stderr}`);
  expect(Date.now() - asked, 'from the short answer to the exit').toBeLessThan(EXIT_MS);
  expectRefused(exit, `no certificate for ${domain}`, 'could not be reached');
});

test('[lpw-48.2] a start stopped while the authority owes it an answer counts as an ask the next start waits for', async () => {
  const domain = 'moss.stopped.test';
  const authority = await startFake(() => undefined);
  const world = await create(freshDir('stopped'), 'Moss Gate');
  const run = startUnder(world, domain, authority);
  await until(
    () => authority.askedAt() !== undefined || run.exit() !== undefined,
    OPEN_MS,
    () => `the authority is asked. stderr: ${run.stderr()}`,
  );
  expect(run.exit(), 'PRECONDITION: the command waits for its answer').toBeUndefined();

  process.kill(run.pid, 'SIGTERM');
  const exit = await exited(run, CUT_SHORT_MS);
  expect({ code: exit.code, signal: exit.signal }, exit.stderr).toEqual({ code: 0, signal: null });

  const connections = authority.connections();
  const second = await neverServed(world, startUnder(world, domain, authority));
  expectRefused(second, 'can be asked again in');
  expect(authority.connections(), 'connections to the authority').toBe(connections);
});

test('[lpw-48.3] with a certificate held the world lists the name of its domain beside the name of its key', async () => {
  const domain = 'fern.named.test';
  const pebble = await startPebble(LONG);
  const world = await create(freshDir('named'), 'Fern Hollow');
  await serveUnder(world, domain, pebble);

  expect(await listedNames(world)).toEqual(bothNames(world, domain));
  expect(readFileSync(join(world.dir, 'tls', 'named'), 'utf8')).toBe(
    `${fingerprintOf(worldCertificate(world))}\n${domainName(world, domain)}`,
  );
});

test('[lpw-48.3] a renewal the authority refuses removes the name of the domain before the certificate expires', async () => {
  const domain = 'moss.named.test';
  const pebble = await startPebble(SHORT);
  const world = await create(freshDir('withdrawn'), 'Moss Gate');
  const { run } = await serveUnder(world, domain, pebble);
  const first = await shownCertificate(world.beyond);
  expect(await listedNames(world), 'PRECONDITION').toEqual(bothNames(world, domain));

  pebble.pointAt(NOWHERE);
  await pebble.restart();
  const removedAt = await untilKeyNameAlone(world, run, LATE_RENEW_MS);
  expect(removedAt, 'removed for the refusal, not the expiry').toBeLessThan(expiryOf(first));
  expect(acmeState(world).refused, 'the refusal is recorded').toBe(true);
  expect((await shownCertificate(world.beyond)).serialNumber).toBe(first.serialNumber);
});

test('[lpw-48.3] a start after a refused renewal serves the certificate and still leaves the domain out', async () => {
  const domain = 'heron.named.test';
  const pebble = await startPebble(RESTARTABLE);
  const world = await create(freshDir('still-refused'), 'Heron Marsh');
  const serving = await serveUnder(world, domain, pebble);
  const first = await shownCertificate(world.beyond);
  pebble.pointAt(NOWHERE);
  await pebble.restart();
  await untilKeyNameAlone(world, serving.run, LATE_RENEW_MS);
  await stop(serving);

  await serveUnder(world, domain, pebble);
  const names = await listedNames(world);
  expect(Date.now(), 'PRECONDITION: unexpired').toBeLessThan(expiryOf(first));
  expect(names).toEqual([keyName(world)]);
  expect((await shownCertificate(world.beyond)).serialNumber).toBe(first.serialNumber);
});

test('[lpw-48.3] a certificate that expires takes the name of the domain with it and never gives way to plaintext', async () => {
  const domain = 'owl.named.test';
  const pebble = await startPebble(BRIEF);
  const world = await create(freshDir('expired'), 'Owl Ridge');
  const { run } = await serveUnder(world, domain, pebble);
  const first = await shownCertificate(world.beyond);
  expect(await listedNames(world), 'PRECONDITION').toEqual(bothNames(world, domain));
  await pebble.stop();

  const removedAt = await untilKeyNameAlone(world, run, RENEW_MS);
  expect(removedAt, 'kept until the expiry').toBeGreaterThanOrEqual(expiryOf(first));
  await until(
    () => run.stderr().includes('has expired'),
    EXIT_MS,
    () => `the expiry is logged. stderr: ${run.stderr()}`,
  );
  expect((await shownCertificate(world.beyond)).serialNumber).toBe(first.serialNumber);
  await expectNoPlaintext(world, domain);
});

test('[lpw-48.3] a start without a domain tells the world the name of its key alone', async () => {
  const domain = 'delta.named.test';
  const pebble = await startPebble(LONG);
  const world = await create(freshDir('undomained'), 'Delta Quay');
  const serving = await serveUnder(world, domain, pebble);
  expect(await listedNames(world), 'PRECONDITION').toEqual(bothNames(world, domain));
  await stop(serving);

  await serveOpen(world);
  expect(await listedNames(world)).toEqual([keyName(world)]);
  expect(readFileSync(join(world.dir, 'tls', 'named'), 'utf8')).toBe(
    fingerprintOf(worldCertificate(world)),
  );
});

test('[lpw-48.4] a start while the certificate is not due serves it again and places no order', async () => {
  const domain = 'fern.again.test';
  const pebble = await startPebble(LONG);
  const world = await create(freshDir('again'), 'Fern Hollow');
  const serving = await serveUnder(world, domain, pebble);
  const first = await shownCertificate(world.beyond);
  await stop(serving);
  const { askedAt } = acmeState(world);
  const kept = readFileSync(acmePath(world, 'cert.pem'), 'utf8');
  // From here an order could not succeed.
  await pebble.stop();

  const again = await serveUnder(world, domain, pebble);
  expect(again.invite).toBe(serving.invite);
  const served = await verifiedCertificate(world, domain, pebble.root);
  expect(served.serialNumber).toBe(first.serialNumber);
  expect(acmeState(world).askedAt, 'the last ask').toBe(askedAt);
  expect(readFileSync(acmePath(world, 'cert.pem'), 'utf8')).toBe(kept);
  expect(await listedNames(world)).toEqual(bothNames(world, domain));
});

test('[lpw-49.1] a start with a public address prints its invite and the address for a browser, and serves a short-lived certificate the authority issued for the address over the key of the world', async () => {
  const pebble = await startAddressPebble(SHORTLIVED);
  const world = await create(freshDir('address-issued'), 'Cedar Hollow');
  const { run, invite } = await serveAt(world, PUBLIC, pebble);

  const fingerprint = fingerprintOf(worldCertificate(world));
  expect(JSON.parse(invite)).toEqual({
    uri: `wss://${PUBLIC}:${world.port}`,
    db: world.db,
    fingerprint,
  });
  await until(
    () => printedAs(run, 'browser') !== undefined,
    EXIT_MS,
    () => `the address for a browser is said. stdout: ${run.stdout()}`,
  );
  expect(printedAs(run, 'browser')).toBe(`https://${PUBLIC}:${world.port}/`);
  const lines = run.stdout().split('\n');
  const order = [
    lines.findIndex((line) => line.includes(PUBLIC) && line.includes('valid until')),
    lines.findIndex((line) => line.startsWith(`serving world ${world.id} `)),
    ...['invite: ', 'fingerprint: ', 'browser: '].map((label) =>
      lines.findIndex((line) => line.startsWith(label)),
    ),
  ];
  expect(order, `every line is there. ${run.stdout()}`).not.toContain(-1);
  expect(order, `the lines are in order. ${run.stdout()}`).toEqual(
    [...order].sort((a, b) => a - b),
  );

  const served = await verifiedCertificateAt(world, PUBLIC, pebble.root);
  expect(served.subjectAltName).toBe(`IP Address:${PUBLIC}`);
  expect(fingerprintOf(served)).toBe(fingerprint);
  // Only the profile `shortlived` gives this life. Pebble may count its ends a second apart.
  const life = expiryOf(served) - Date.parse(served.validFrom);
  expect(Math.abs(life - SHORTLIVED * 1000), `a life of ${life} ms`).toBeLessThanOrEqual(5_000);
});

test('[lpw-49.1] the page and the WebSocket are both served under the address', async () => {
  const pebble = await startAddressPebble(SHORTLIVED);
  const world = await create(freshDir('address-page'), 'Birch Gate');
  await serveAt(world, PUBLIC, pebble);

  const host = `${PUBLIC}:${world.port}`;
  const page = await ask(world.beyond, { method: 'GET', path: '/', headers: { Host: host } }, true);
  expect(page.status, page.body).toBe(200);
  expect(page.body).toMatch(/<!doctype html>/i);
  expect(await upgradeStatus(world, host), 'the WebSocket').toBe(101);
});

test('[lpw-49.1] the certificate for the address is renewed by the same process over the same key', async () => {
  const pebble = await startAddressPebble(BRIEF);
  const world = await create(freshDir('address-renewed'), 'Wren Marsh');
  const { run, invite } = await serveAt(world, PUBLIC, pebble);
  const host = hostOf(world);
  const first = await shownCertificate(world.beyond);

  await renewedFrom(world, run, first);
  const renewed = await verifiedCertificateAt(world, PUBLIC, pebble.root);
  expect(renewed.serialNumber, 'another certificate').not.toBe(first.serialNumber);
  expect(renewed.subjectAltName).toBe(`IP Address:${PUBLIC}`);
  const { fingerprint } = JSON.parse(invite) as { fingerprint: string };
  expect(fingerprintOf(renewed), 'the key of the invite').toBe(fingerprint);
  await until(
    () =>
      run
        .stdout()
        .split('\n')
        .some((line) => line.includes(PUBLIC) && line.includes('renewed')),
    EXIT_MS,
    () => `the renewal is said. stdout: ${run.stdout()}`,
  );
  expect(run.exit(), 'the command runs').toBeUndefined();
  expect(hostOf(world), 'the same host').toBe(host);
});

test('[lpw-49.1] a start while the certificate for the address is not due serves it again and places no order', async () => {
  const pebble = await startAddressPebble(SHORTLIVED);
  const world = await create(freshDir('address-again'), 'Cedar Hollow');
  const serving = await serveAt(world, PUBLIC, pebble);
  const first = await shownCertificate(world.beyond);
  await stop(serving);
  const { askedAt } = acmeState(world);
  const kept = readFileSync(acmePath(world, 'cert.pem'), 'utf8');
  // From here an order could not succeed.
  await pebble.stop();

  const again = await serveAt(world, PUBLIC, pebble);
  expect(again.invite).toBe(serving.invite);
  const served = await verifiedCertificateAt(world, PUBLIC, pebble.root);
  expect(served.serialNumber).toBe(first.serialNumber);
  expect(acmeState(world).askedAt, 'the last ask').toBe(askedAt);
  expect(readFileSync(acmePath(world, 'cert.pem'), 'utf8')).toBe(kept);
  expect(await listedNames(world)).toEqual(keyAndAddressNames(world, PUBLIC));
});

test('[lpw-49.2] with a certificate held the world lists the name of its address beside the name of its key', async () => {
  const pebble = await startAddressPebble(SHORTLIVED);
  const world = await create(freshDir('address-named'), 'Cedar Hollow');
  await serveAt(world, PUBLIC, pebble);

  expect(await listedNames(world)).toEqual(keyAndAddressNames(world, PUBLIC));
});

test('[lpw-49.2] a renewal the authority refuses removes the name of the address before the certificate expires', async () => {
  const pebble = await startAddressPebble(SHORT);
  const world = await create(freshDir('address-withdrawn'), 'Birch Gate');
  const { run } = await serveAt(world, PUBLIC, pebble);
  const first = await shownCertificate(world.beyond);
  expect(await listedNames(world), 'PRECONDITION').toEqual(keyAndAddressNames(world, PUBLIC));

  // An authority that refuses the address takes Pebble's place at the same directory.
  await pebble.stop();
  const problem = JSON.stringify({
    type: 'urn:ietf:params:acme:error:rejectedIdentifier',
    detail: 'no certificates for this address',
  });
  const head = [
    'HTTP/1.1 403 Forbidden',
    'content-type: application/problem+json',
    `content-length: ${Buffer.byteLength(problem)}`,
    'connection: close',
  ];
  await startFake(
    (socket) => socket.end(`${head.join('\r\n')}\r\n\r\n${problem}`),
    Number(new URL(pebble.directory).port),
  );
  const removedAt = await untilKeyNameAlone(world, run, LATE_RENEW_MS);
  expect(removedAt, 'removed for the refusal, not the expiry').toBeLessThan(expiryOf(first));
  expect(acmeState(world).refused, 'the refusal is recorded').toBe(true);
  expect((await shownCertificate(world.beyond)).serialNumber).toBe(first.serialNumber);
});

test('[lpw-49.2] a certificate for the address that expires takes the name with it and never gives way to plaintext', async () => {
  const pebble = await startAddressPebble(BRIEF);
  const world = await create(freshDir('address-expired'), 'Lark Ridge');
  const { run } = await serveAt(world, PUBLIC, pebble);
  const first = await shownCertificate(world.beyond);
  expect(await listedNames(world), 'PRECONDITION').toEqual(keyAndAddressNames(world, PUBLIC));
  await pebble.stop();

  const removedAt = await untilKeyNameAlone(world, run, RENEW_MS);
  expect(removedAt, 'kept until the expiry').toBeGreaterThanOrEqual(expiryOf(first));
  const expired = `the certificate for ${PUBLIC} has expired and is still served`;
  const withdrawn = `the world no longer lists ${PUBLIC}`;
  await until(
    () =>
      run.stderr().includes(`${SAID}${expired}\n`) &&
      run.stderr().includes(`${SAID}${withdrawn}\n`),
    EXIT_MS,
    () => `the expiry is logged. stderr: ${run.stderr()}`,
  );
  expect((await shownCertificate(world.beyond)).serialNumber).toBe(first.serialNumber);
  await expectNoPlaintext(world, PUBLIC);
});

/** A start of `world` under each of `addresses` is refused with `reason`, the authority never hears
 *  of it and nothing is kept; the world then opens and lists the name of its key alone. */
async function expectNoneCertified(
  world: World,
  addresses: readonly string[],
  reason: string,
): Promise<void> {
  const authority = await startFake((socket) => socket.destroy());
  for (const address of addresses) {
    await test.step(address, async () => {
      const exit = await neverServed(world, startAt(world, address, authority));
      expectRefused(exit, `${SAID}${reason}`);
      expect(authority.connections(), 'connections to the authority').toBe(0);
      expect(existsSync(join(world.dir, 'tls', 'acme')), 'tls/acme').toBe(false);
    });
  }
  await serveOpen(world);
  expect(await listedNames(world)).toEqual([keyName(world)]);
}

test('[lpw-49.3] a private, a shared and a documentation address are each refused before the authority hears of them and nothing is kept', async () => {
  const world = await create(freshDir('address-private'), 'Wren Marsh');
  const addresses = ['192.168.1.10', '10.0.0.1', '100.64.0.1', '203.0.113.5'];
  await expectNoneCertified(world, addresses, NOT_PUBLIC);
});

test('[lpw-49.3] an IPv6 address is refused before the authority hears of it and nothing is kept', async () => {
  const world = await create(freshDir('address-ipv6'), 'Lark Ridge');
  await expectNoneCertified(world, ['2606:4700:4700::1111'], NOT_AN_ADDRESS);
});
