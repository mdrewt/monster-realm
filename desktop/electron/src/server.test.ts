// A world served without a shell: what refuses a start with nothing touched, the order of an
// opening, what a stop leaves, and a world's backup and its restore, cut at every step. The modules
// underneath are the real ones; the host's process, its gate and its owner session are fakes.
import { createHash, generateKeyPairSync, type KeyObject, sign } from 'node:crypto';
import {
  type BigIntStats,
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
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  type Certified,
  type Certifier,
  type CertifierHooks,
  type CertifyRequest,
  domainRefusal,
  LETS_ENCRYPT,
  NOT_AN_ADDRESS,
  NOT_PUBLIC,
} from './acme';
import { type HostChild, type HostDeps, type ProcessIdentity, WorldRefusal } from './host';
import type { BeyondOptions, Endpoint, GateOptions, HostGate } from './hostGate';
import { CHOOSE_ACCESS } from './openToFriends';
import { type OwnerSession, PublishRefusal } from './publish';
import {
  backup,
  createWorld,
  restore,
  type ServeOptions,
  type ServerDeps,
  type Serving,
  StopRefusal,
  serve,
} from './server';
import { certificateFingerprint, selfSignedCertificate } from './worldCert';
import { passwordRefusal } from './worldDoor';
import {
  type AccessRule,
  CANNOT_OPEN,
  type EmbeddedModule,
  newerRefusal,
  nodeTokenDeps,
  nodeWorldFiles,
  type TokenDeps,
  type WorldFiles,
  type WorldPaths,
  type WorldState,
} from './worlds';

const POSIX = process.platform !== 'win32';
const posixIt = it.skipIf(!POSIX);
const ID = '0123456789abcdef';
const OTHER_ID = 'fedcba9876543210';
const DB = `world-${ID}`;
const NAME = 'My world';
const PORT = 23_456;
const NOW = 1_790_000_123_456;
const ORIGIN = 'mr://app';
const LOOPBACK = '127.0.0.1';
/** The first internal port the fake dependencies give; the others follow it. */
const INTERNAL_PORT = 40_123;
const ADDRESS = '192.168.1.20';
const OTHER_ADDRESS = '10.0.0.5';
const RECORDED_PID = 4242;
const STRAY_PID = 4343;
const CERT_AT = '/etc/ours/fullchain.pem';
const KEY_AT = '/etc/ours/key.pem';
const NO_WORLD = 'no such world';
const NO_MODULE = 'this build embeds no module (test)';
/** What a host types at the unseen question; made here so no scan takes them for a credential. */
const PHRASE = ['velvet', 'quasar', '0417'].join('-');
const OTHER_PHRASE = ['copper', 'lantern', '9925'].join('-');
/** One character short of a password. */
const SHORT = 'zq7-vk2';

const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function temporaryDirectory(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'mr-server-')));
  cleanups.push(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

// --- keys, tokens and modules -----------------------------------------------------------------

const worldKey = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const otherKey = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const pemOf = (key: KeyObject): string => key.export({ type: 'pkcs8', format: 'pem' }).toString();
const PUBLIC_PEM = worldKey.publicKey.export({ type: 'spki', format: 'pem' }).toString();
const PRIVATE_PEM = pemOf(worldKey.privateKey);
const OWNER = '11'.repeat(32);
const PLAYER = '22'.repeat(32);

function mint(key: KeyObject, identity: string, sub = identity.slice(0, 8)): string {
  const part = (value: object): string => Buffer.from(JSON.stringify(value)).toString('base64url');
  const text = `${part({ typ: 'JWT', alg: 'ES256' })}.${part({
    hex_identity: identity,
    sub,
    iss: 'localhost',
    aud: ['spacetimedb'],
    iat: Math.floor(NOW / 1000),
  })}`;
  const signature = sign('sha256', Buffer.from(text), { key, dsaEncoding: 'ieee-p1363' });
  return `${text}.${signature.toString('base64url')}`;
}

const OWNER_TOKEN = mint(worldKey.privateKey, OWNER);
const FOREIGN_TOKEN = mint(otherKey.privateKey, OWNER);

const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

function moduleOf(text: string, ordinal: number): EmbeddedModule {
  const bytes = Buffer.from(text);
  return { sha256: sha256(bytes), ordinal, bytes: () => bytes };
}

const OLD = moduleOf('the old module', 6);
const NEW = moduleOf('the new module', 7);
/** The ordinal of a release later than either. */
const LATER = 8;

const noModule = (): EmbeddedModule => {
  throw new WorldRefusal(NO_MODULE);
};

const TOKENS: TokenDeps = POSIX
  ? {
      platform: process.platform,
      run: () => {
        throw new Error('no command is needed here');
      },
    }
  : nodeTokenDeps();

// --- files ------------------------------------------------------------------------------------

/** `described` of every entry under `root`, `root` itself among them. */
function entries(
  root: string,
  described: (content: string, stat: BigIntStats) => string,
): Record<string, string> {
  const found: Record<string, string> = {};
  const walk = (path: string, name: string): void => {
    const stat = lstatSync(path, { bigint: true });
    if (stat.isSymbolicLink()) found[name] = described(`link ${readlinkSync(path)}`, stat);
    else if (stat.isDirectory()) {
      found[name] = described('directory', stat);
      for (const entry of readdirSync(path).sort()) walk(join(path, entry), `${name}/${entry}`);
    } else found[name] = described(`file ${readFileSync(path).toString('base64')}`, stat);
  };
  walk(root, '.');
  return found;
}

/** Every entry with its bytes: two trees with the same content compare equal. */
const tree = (root: string): Record<string, string> => entries(root, (content) => content);

/** Every entry with its bytes, inode and modification time: a rewrite of the same bytes shows. */
const snapshot = (root: string): Record<string, string> =>
  entries(root, (content, stat) => `${stat.ino} ${stat.mtimeNs} ${content}`);

const without = (found: Record<string, string>, ...names: string[]): Record<string, string> =>
  Object.fromEntries(Object.entries(found).filter(([name]) => !names.includes(name)));

const only = (found: Record<string, string>, ...roots: string[]): Record<string, string> =>
  Object.fromEntries(
    Object.entries(found).filter(([name]) =>
      roots.some((root) => name === root || name.startsWith(`${root}/`)),
    ),
  );

/** The files under `root` whose bytes hold `text`. */
function filesHolding(root: string, text: string): string[] {
  const wanted = Buffer.from(text).toString('latin1');
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .filter((path) => readFileSync(path, 'latin1').includes(wanted));
}

const stateIn = (dir: string): WorldState =>
  JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')) as WorldState;

/** Write the JSON file at `path` again with `change` over it; an `undefined` value drops a key. */
function editJson(path: string, change: Record<string, unknown>): void {
  const before = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
  writeFileSync(path, JSON.stringify({ ...before, ...change }));
}

/** What a backup keeps of a state. */
const keptOf = ({ name, module, ordinal, lastPlayed }: WorldState) => ({
  name,
  module,
  ordinal,
  lastPlayed,
});

// --- the rig ----------------------------------------------------------------------------------

interface Waiting {
  readonly promise: Promise<void>;
  resolve(): void;
}

function waiting(): Waiting {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const turn = (): Promise<void> =>
  new Promise((resolve) => {
    setImmediate(resolve);
  });

/** Let everything that waits on nothing outside run. */
async function settle(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await turn();
}

const soon = (check: () => void): Promise<void> =>
  vi.waitFor(check, { timeout: 3_000, interval: 5 });

/** What the fakes answer; a test replaces the parts it is about. */
interface Script {
  build: () => EmbeddedModule;
  addresses: string[];
  /** The files `read` can read. */
  readonly readable: Map<string, string>;
  readonly processes: Map<number, ProcessIdentity>;
  /** The loopback ports other programs hold. */
  readonly held: Set<number>;
  askAccess: () => Promise<string | undefined>;
  askPassword: () => Promise<string | undefined>;
  /** Awaited by each ping of the host before it answers. */
  hostPing: () => Promise<void>;
  /** Runs once a gate holds its port. */
  gateStarted: () => void;
  /** What a gate told to close waits for before it gives up its port. */
  gateClosing: Promise<void> | undefined;
  /** Awaited by each `listenBeyond` before it listens. */
  listening: () => Promise<void>;
  /** Owner calls that wait on a promise, by name; the close of their session ends the wait, and
   *  so does the exit of the host, which takes the connection with it. */
  readonly holds: Map<string, Promise<void>>;
  /** Owner calls that fail, by name. */
  readonly failing: Map<string, Error>;
  /** The rule the host says it holds, whatever it was told. */
  answers: AccessRule | undefined;
  /** Makes the certifier of a domain; it throws until a test sets one. */
  certifier: (request: CertifyRequest) => Certifier;
}

interface Timer {
  readonly ms: number;
  readonly run: () => void;
  cancelled: boolean;
}

interface Child extends HostChild {
  /** The `address:port` it was told to listen at. */
  readonly at: string;
  exit(text: string): void;
  hasExited(): boolean;
}

interface Rig {
  readonly root: string;
  readonly paths: WorldPaths;
  /** The directory of the world `ID`. */
  readonly dir: string;
  readonly binary: string;
  /** A directory for backups, and one backup's path in it. */
  readonly shelf: string;
  readonly kept: string;
  readonly deps: ServerDeps;
  readonly script: Script;
  /** What was done through the dependencies, in order. */
  readonly log: (readonly unknown[])[];
  readonly said: string[];
  readonly warned: string[];
  readonly timers: Timer[];
  readonly children: Child[];
  calls(name: string): (readonly unknown[])[];
  /** Where `name` first stands in the log; fails when it is not there. */
  first(name: string): number;
  listeners(): number;
  portsHeld(): number;
  forget(): void;
  /** Have the `at`-th file step from here fail part-way; with `dead`, every later one too. */
  cutAt(at: number, dead: boolean): void;
  wasCut(): boolean;
  mend(): void;
}

function rigAt(root: string): Rig {
  const paths: WorldPaths = { worlds: join(root, 'worlds'), backups: join(root, 'world-backups') };
  const binary = join(root, 'bin', 'spacetimedb-standalone');
  const shelf = join(root, 'shelf');
  mkdirSync(dirname(binary), { recursive: true });
  mkdirSync(shelf, { recursive: true });
  writeFileSync(binary, 'a host');

  const log: (readonly unknown[])[] = [];
  const said: string[] = [];
  const warned: string[] = [];
  const timers: Timer[] = [];
  const children: Child[] = [];
  /** The gates that are open, by port. */
  const ports = new Map<number, GateOptions>();
  let listeners = 0;
  let rule: AccessRule = 'open';
  const script: Script = {
    build: () => NEW,
    addresses: [ADDRESS],
    readable: new Map(),
    processes: new Map(),
    held: new Set(),
    askAccess: async () => undefined,
    askPassword: async () => undefined,
    hostPing: async () => undefined,
    gateStarted: () => undefined,
    gateClosing: undefined,
    listening: async () => undefined,
    holds: new Map(),
    failing: new Map(),
    answers: undefined,
    certifier: () => {
      throw new Error('no certifier is needed here');
    },
  };

  const spawn = (given: string, args: readonly string[]): HostChild => {
    log.push(['spawn', given, args]);
    const pid = 700 + children.length;
    const data = args[args.indexOf('--data-dir') + 1];
    const keys = args[args.indexOf('--jwt-key-dir') + 1];
    if (!existsSync(keys)) {
      mkdirSync(keys);
      writeFileSync(join(keys, 'id_ecdsa'), PRIVATE_PEM, { mode: 0o600 });
      writeFileSync(join(keys, 'id_ecdsa.pub'), PUBLIC_PEM);
    }
    mkdirSync(join(data, 'replicas', '1'), { recursive: true });
    mkdirSync(join(data, 'replicas', 'empty'), { recursive: true });
    writeFileSync(join(data, 'replicas', '1', 'log'), Buffer.from([0, 255, 13, 10, 128]));
    writeFileSync(join(data, 'spacetime.pid'), String(pid));
    script.processes.set(pid, { executable: given, startedAt: `boot:${pid}` });
    let exited = false;
    let tell: (text: string) => void = () => undefined;
    const child: Child = {
      pid,
      at: args[args.indexOf('--listen-addr') + 1],
      exited: new Promise<string>((resolve) => {
        tell = resolve;
      }),
      kill: (signal) => {
        log.push(['child.kill', signal]);
        child.exit(`stopped by ${signal}`);
      },
      exit: (text) => {
        exited = true;
        script.processes.delete(pid);
        tell(text);
      },
      hasExited: () => exited,
    };
    children.push(child);
    return child;
  };

  const startGate = async (options: Parameters<HostDeps['startGate']>[0]): Promise<HostGate> => {
    log.push(['startGate', options]);
    if (ports.has(options.port)) {
      throw Object.assign(new Error('taken'), { code: 'EADDRINUSE' });
    }
    ports.set(options.port, options);
    script.gateStarted();
    let closed = false;
    return {
      close: async () => {
        if (closed) return;
        closed = true;
        log.push(['gate.close']);
        if (script.gateClosing !== undefined) await script.gateClosing;
        ports.delete(options.port);
      },
      listenBeyond: async (given) => {
        log.push(['listenBeyond', given]);
        await script.listening();
        listeners += 1;
        let shut = false;
        return {
          close: async () => {
            if (shut) return;
            shut = true;
            log.push(['listener.close']);
            listeners -= 1;
          },
          recertify: (certPem, keyPem) => {
            log.push(['recertify', certPem, keyPem]);
          },
        };
      },
    };
  };

  const session = async (): Promise<OwnerSession> => {
    let cutOff: (error: Error) => void = () => undefined;
    const closed = new Promise<never>((_, reject) => {
      cutOff = reject;
    });
    closed.catch(() => undefined);
    void children.at(-1)?.exited.then(() => {
      cutOff(new PublishRefusal('the connection to the host was lost'));
    });
    const call = async (
      name: string,
      args: readonly unknown[],
      effect: () => void = () => undefined,
    ): Promise<void> => {
      log.push([name, ...args]);
      const held = script.holds.get(name);
      if (held !== undefined) await Promise.race([held, closed]);
      const failure = script.failing.get(name);
      if (failure !== undefined) throw failure;
      effect();
    };
    const publish = (db: string, wasm: Uint8Array) => (): void => {
      const data = join(paths.worlds, db.slice('world-'.length), 'data');
      writeFileSync(join(data, 'program-bytes'), sha256(wasm));
    };
    return {
      minted: { identity: OWNER, token: OWNER_TOKEN },
      createDatabase: (db, token, wasm) => call('createDatabase', [db, token], publish(db, wasm)),
      upgradeDatabase: (db, token, wasm) => call('upgradeDatabase', [db, token], publish(db, wasm)),
      syncContent: (db, token) => call('syncContent', [db, token]),
      setAccess: (db, token, named, admit) =>
        call('setAccess', [db, token, named, [...admit]], () => {
          rule = named;
        }),
      ruleInForce: async (db, token) => {
        await call('ruleInForce', [db, token]);
        return script.answers ?? rule;
      },
      holdsAdmission: async () => false,
      liveIdentities: async () => [],
      checkAccountFor: async () => false,
      nameWorld: (db, token, names) => call('nameWorld', [db, token, [...names]]),
      close: () => {
        log.push(['session.close']);
        cutOff(new PublishRefusal('the connection was closed'));
      },
    };
  };

  let steps = 0;
  let cut: { readonly at: number; readonly dead: boolean } | undefined;
  let wasCut = false;
  const real = nodeWorldFiles();
  const step = async (
    entry: readonly unknown[],
    work: () => Promise<void>,
    partly: () => void = () => undefined,
  ): Promise<void> => {
    log.push(entry);
    steps += 1;
    if (cut !== undefined && (steps === cut.at || (cut.dead && steps > cut.at))) {
      if (steps === cut.at) partly();
      wasCut = true;
      throw new Error('cut (test)');
    }
    await work();
  };
  const files: WorldFiles = {
    copyTree: (from, to) =>
      step(
        ['copyTree', from, to],
        () => real.copyTree(from, to),
        () => {
          mkdirSync(to);
        },
      ),
    rename: (from, to) => step(['rename', from, to], () => real.rename(from, to)),
    removeTree: (path) => step(['removeTree', path], () => real.removeTree(path)),
    writeWhole: (path, text) => step(['writeWhole', path], () => real.writeWhole(path, text)),
  };

  const portFree = async (port: number): Promise<boolean> =>
    !script.held.has(port) &&
    !children.some((child) => child.at === `${LOOPBACK}:${port}` && !child.hasExited());

  const internalPort = async (except: readonly number[]): Promise<number> => {
    let port = INTERNAL_PORT;
    while (except.includes(port) || !(await portFree(port))) port += 1;
    return port;
  };

  /** Fails unless the last host spawned listens at `endpoint`. */
  const reach = (endpoint: Endpoint): void => {
    const child = children.at(-1);
    if (child?.at !== `${endpoint.address}:${endpoint.port}`) {
      throw new Error('connect ECONNREFUSED (test)');
    }
  };

  const host: HostDeps = {
    spawn,
    identify: async (pid) => script.processes.get(pid),
    kill: (pid, signal) => {
      log.push(['kill', pid, signal]);
      script.processes.delete(pid);
    },
    portFree,
    internalPort,
    startGate,
    exchange: async (endpoint, token) => {
      reach(endpoint);
      const claims = Buffer.from(token.split('.')[1] ?? '', 'base64url').toString();
      const { sub } = JSON.parse(claims) as { sub: string };
      const answer = { token: mint(worldKey.privateKey, OWNER, sub) };
      return { status: 200, body: JSON.stringify(answer) };
    },
    get: async (endpoint, path) => {
      log.push(['get', endpoint, path]);
      const gate = ports.get(endpoint.port);
      if (gate !== undefined) {
        const to = typeof gate.host === 'function' ? gate.host() : gate.host;
        return { status: to === undefined ? 502 : 200, body: '' };
      }
      reach(endpoint);
      if (path === '/v1/identity/public-key') return { status: 200, body: PUBLIC_PEM };
      await script.hostPing();
      return { status: 200, body: '' };
    },
    sleep: turn,
  };

  const deps: ServerDeps = {
    paths,
    binary,
    origin: ORIGIN,
    host,
    prepare: {
      files,
      tokens: TOKENS,
      module: () => script.build(),
      nowMs: () => NOW,
      session,
    },
    create: {
      randomId: () => ID,
      randomPort: () => PORT,
      portFree: async () => true,
      internalPort,
    },
    hash: async (typed, salt) =>
      new Uint8Array(createHash('sha256').update(salt).update(typed).digest()),
    salt: () => new Uint8Array(16).fill(9),
    nowMs: () => 5_000,
    page: { dir: join(root, 'page'), files: ['index.html'] },
    addresses: () => [...script.addresses],
    read: (path) => {
      log.push(['read', path]);
      const text = script.readable.get(path);
      if (text === undefined) throw new Error('ENOENT (test)');
      return text;
    },
    askAccess: () => {
      log.push(['askAccess']);
      return script.askAccess();
    },
    askPassword: () => {
      log.push(['askPassword']);
      return script.askPassword();
    },
    say: (line) => {
      said.push(line);
    },
    warn: (line) => {
      warned.push(line);
    },
    timer: (ms, run) => {
      const timer: Timer = { ms, run, cancelled: false };
      timers.push(timer);
      return () => {
        timer.cancelled = true;
      };
    },
    certifier: (request) => {
      log.push(['certifier', request]);
      return script.certifier(request);
    },
  };

  return {
    root,
    paths,
    dir: join(paths.worlds, ID),
    binary,
    shelf,
    kept: join(shelf, 'first'),
    deps,
    script,
    log,
    said,
    warned,
    timers,
    children,
    calls: (name) => log.filter(([called]) => called === name),
    first: (name) => {
      const at = log.findIndex(([called]) => called === name);
      expect(at, `${name} was called`).toBeGreaterThanOrEqual(0);
      return at;
    },
    listeners: () => listeners,
    portsHeld: () => ports.size,
    forget: () => {
      for (const list of [log, said, warned, timers]) list.length = 0;
    },
    cutAt: (at, dead) => {
      steps = 0;
      wasCut = false;
      cut = { at, dead };
    },
    wasCut: () => wasCut,
    mend: () => {
      cut = undefined;
    },
  };
}

const rig = (): Rig => rigAt(temporaryDirectory());

/** The modes of the files a world keeps for its user alone, whatever a copy made of them. */
function closeToOthers(dir: string): void {
  for (const name of ['owner-token', 'door-password', 'tls/key.pem', 'keys/id_ecdsa']) {
    const path = join(dir, name);
    if (existsSync(path)) chmodSync(path, 0o600);
  }
}

/** A rig over a copy of the files of `source`, with its build. */
function copyOf(source: Rig): Rig {
  const root = temporaryDirectory();
  cpSync(source.root, root, { recursive: true });
  const copy = rigAt(root);
  closeToOthers(copy.dir);
  copy.script.build = source.script.build;
  return copy;
}

function start(r: Rig, options: ServeOptions, id = ID): Serving {
  const serving = serve(r.deps, id, options);
  serving.opened.catch(() => undefined);
  return serving;
}

/** The dependencies of `r` with `change` over its file steps. */
const withFiles = (r: Rig, change: Partial<WorldFiles>): ServerDeps => ({
  ...r.deps,
  prepare: { ...r.deps.prepare, files: { ...r.deps.prepare.files, ...change } },
});

/** A rig whose world was created, served once with `options` and stopped by `build`. */
async function playedWorld(
  options: ServeOptions = { access: 'open' },
  build: EmbeddedModule = NEW,
): Promise<Rig> {
  const r = rig();
  r.script.build = () => build;
  await createWorld(r.deps, NAME);
  const serving = start(r, options);
  await serving.opened;
  await serving.stop();
  r.forget();
  return r;
}

/** A rig whose world was created and never started. */
async function newWorld(): Promise<Rig> {
  const r = rig();
  await createWorld(r.deps, NAME);
  r.forget();
  return r;
}

/** The world of `playedWorld`, served under `password` with `PHRASE`. */
async function guardedWorld(): Promise<Rig> {
  const r = rig();
  r.script.askPassword = async () => PHRASE;
  await createWorld(r.deps, NAME);
  const serving = start(r, { access: 'password' });
  await serving.opened;
  await serving.stop();
  r.forget();
  return r;
}

const failureOf = (work: Promise<unknown>): Promise<unknown> =>
  work.then(
    () => undefined,
    (error: unknown) => error,
  );

/** The message of the `WorldRefusal` that `work` rejects with; it holds nothing kept unseen. */
async function refusalOf(work: Promise<unknown>): Promise<string> {
  const failure = await failureOf(work);
  expect(failure).toBeInstanceOf(WorldRefusal);
  const { message } = failure as WorldRefusal;
  expect(message.trim()).not.toBe('');
  for (const unseen of [OWNER_TOKEN, PHRASE, OTHER_PHRASE, SHORT]) {
    expect(message).not.toContain(unseen);
  }
  return message;
}

function expectNothingStarted(r: Rig): void {
  for (const name of ['startGate', 'spawn', 'kill', 'child.kill', 'listenBeyond']) {
    expect(r.calls(name), name).toEqual([]);
  }
}

/** The message `work` is refused with, having held, started, signalled and written nothing. */
async function refusedUntouched(r: Rig, work: () => Promise<unknown>): Promise<string> {
  const before = snapshot(r.root);
  r.forget();
  const message = await refusalOf(work());
  expectNothingStarted(r);
  expect(snapshot(r.root)).toEqual(before);
  return message;
}

const refusedServe = (r: Rig, options: ServeOptions, id = ID): Promise<string> =>
  refusedUntouched(r, async () => {
    const serving = start(r, options, id);
    try {
      await serving.opened;
    } finally {
      await serving.ended;
    }
  });

/** No listener, no gate and no host is left, and no record of one. */
function expectAllStopped(r: Rig): void {
  expect(r.listeners()).toBe(0);
  expect(r.portsHeld()).toBe(0);
  expect(r.children.filter((child) => !child.hasExited())).toEqual([]);
  expect(existsSync(join(r.dir, 'host.json'))).toBe(false);
}

/** What the one `listenBeyond` was given. */
function listened(r: Rig): BeyondOptions {
  const calls = r.calls('listenBeyond');
  expect(calls).toHaveLength(1);
  return calls[0][1] as BeyondOptions;
}

/** Leave the record of a host of the world that still runs. */
function leaveHost(r: Rig): void {
  const identity = { executable: r.binary, startedAt: 'boot:100' };
  r.script.processes.set(RECORDED_PID, identity);
  writeFileSync(join(r.dir, 'host.json'), JSON.stringify({ pid: RECORDED_PID, ...identity }));
}

const BAD_IDS = ['../x', '', ID.slice(1), `${ID}0`, ID.toUpperCase()];

/** Put a whole world where the id `../x` would lead. */
function plantBeside(r: Rig): void {
  cpSync(r.dir, join(r.root, 'x'), { recursive: true });
  closeToOthers(join(r.root, 'x'));
}

// --- creating ---------------------------------------------------------------------------------

describe('createWorld', () => {
  it('[lpw-17.1] makes the directory of a new world and starts nothing', async () => {
    const r = rig();
    const id = await createWorld(r.deps, NAME);
    expect(id).toMatch(/^[0-9a-f]{16}$/);
    expect(readdirSync(join(r.paths.worlds, id)).sort()).toEqual(['state.json', 'world.json']);
    expect(stateIn(join(r.paths.worlds, id))).toStrictEqual({
      name: NAME,
      module: null,
      lastPlayed: null,
    });
    expectNothingStarted(r);
  });

  it('[lpw-17.1] makes no world with a build that has no host', async () => {
    const r = rig();
    rmSync(r.binary);
    const message = await refusedUntouched(r, () => createWorld(r.deps, NAME));
    expect(message).toMatch(/^this build has no host to run a world with/);
  });

  it('[lpw-17.1] makes no world with a build that has no module', async () => {
    const r = rig();
    r.script.build = noModule;
    expect(await refusedUntouched(r, () => createWorld(r.deps, NAME))).toBe(NO_MODULE);
  });

  it("[lpw-17.1] makes no world when the build's module is not the recorded one", async () => {
    const r = rig();
    r.script.build = () => ({ ...NEW, bytes: () => noModule().bytes() });
    expect(await refusedUntouched(r, () => createWorld(r.deps, NAME))).toBe(NO_MODULE);
  });
});

// --- serving ----------------------------------------------------------------------------------

describe('serve, an opening', () => {
  it('[lpw-17.1] creates the database, loads the content and records the build', async () => {
    const r = rig();
    await createWorld(r.deps, NAME);
    await start(r, { access: 'open' }).opened;
    expect(stateIn(r.dir)).toStrictEqual({
      name: NAME,
      module: NEW.sha256,
      ordinal: 7,
      lastPlayed: NOW,
      access: 'open',
    });
    expect(r.calls('createDatabase')).toEqual([['createDatabase', DB, OWNER_TOKEN]]);
    expect(r.first('createDatabase')).toBeLessThan(r.first('syncContent'));
    expect(readFileSync(join(r.dir, 'owner-token'), 'utf8')).toBe(OWNER_TOKEN);
  });

  posixIt('[lpw-17.1] keeps the owner token for the user alone', async () => {
    const r = await playedWorld();
    expect(statSync(join(r.dir, 'owner-token')).mode & 0o777).toBe(0o600);
  });

  it("[lpw-17.1] starts the gate on the world's port with the page's origin", async () => {
    const r = rig();
    await createWorld(r.deps, NAME);
    await start(r, { access: 'open' }).opened;
    expect(r.calls('startGate')).toEqual([
      ['startGate', { port: PORT, origin: ORIGIN, db: DB, host: expect.any(Function) }],
    ]);
    expect(r.calls('spawn').map(([, binary]) => binary)).toEqual([r.binary]);
  });

  it('[lpw-17.1] listens beyond loopback once, after the world took the rule', async () => {
    const r = rig();
    await createWorld(r.deps, NAME);
    await start(r, { access: 'open' }).opened;
    expect(listened(r)).toMatchObject({ address: ADDRESS, port: PORT, page: r.deps.page });
    expect(r.calls('setAccess')).toEqual([['setAccess', DB, OWNER_TOKEN, 'open', []]]);
    expect(r.first('setAccess')).toBeLessThan(r.first('ruleInForce'));
    expect(r.first('ruleInForce')).toBeLessThan(r.first('listenBeyond'));
  });

  it('[lpw-17.1] makes the key and certificate and tells the world its name once', async () => {
    const r = rig();
    await createWorld(r.deps, NAME);
    const { fingerprint } = await start(r, { access: 'open' }).opened;
    expect(existsSync(join(r.dir, 'tls', 'key.pem'))).toBe(true);
    const certPem = readFileSync(join(r.dir, 'tls', 'cert.pem'), 'utf8');
    expect(certificateFingerprint(certPem)).toBe(fingerprint);
    await soon(() => {
      expect(r.calls('nameWorld')).toEqual([
        ['nameWorld', DB, OWNER_TOKEN, [`spki:${fingerprint}/${DB}`]],
      ]);
    });
  });

  it('[lpw-17.1] says where the world is open, and resolves with it', async () => {
    const r = rig();
    await createWorld(r.deps, NAME);
    const served = await start(r, { access: 'open' }).opened;
    const { fingerprint } = served;
    expect(fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(served).toEqual({
      address: ADDRESS,
      port: PORT,
      invite: expect.any(String),
      fingerprint,
    });
    expect(JSON.parse(served.invite)).toEqual({
      uri: `wss://${ADDRESS}:${PORT}`,
      db: DB,
      fingerprint,
    });
    expect(r.said).toEqual([
      `serving world ${ID} (${NAME}) on ${ADDRESS}:${PORT}`,
      `invite: ${served.invite}`,
      `fingerprint: ${fingerprint}`,
    ]);
    expect(r.warned).toEqual([]);
  });

  it('[lpw-17.1] copies the data of a world on another module and upgrades it', async () => {
    const r = await playedWorld({ access: 'open' }, OLD);
    const before = tree(join(r.dir, 'data'));
    r.script.build = () => NEW;
    await start(r, {}).opened;
    expect(tree(join(r.paths.backups, ID))).toEqual(before);
    expect(r.calls('upgradeDatabase')).toEqual([['upgradeDatabase', DB, OWNER_TOKEN]]);
    expect(r.calls('createDatabase')).toEqual([]);
    const state = stateIn(r.dir);
    expect(state).toMatchObject({ module: NEW.sha256, ordinal: 7 });
    expect(state).not.toHaveProperty('upgrading');
  });

  it('[lpw-17.1] opens, with a warning, a world that could not be told its name', async () => {
    const r = rig();
    await createWorld(r.deps, NAME);
    r.script.failing.set('nameWorld', new PublishRefusal('naming refused (test)'));
    await start(r, { access: 'open' }).opened;
    expect(r.listeners()).toBe(1);
    expect(r.warned).toEqual([expect.stringContaining('naming refused (test)')]);
  });

  it('[lpw-17.1] opens, with a warning, a world whose time could not be recorded', async () => {
    const r = rig();
    await createWorld(r.deps, NAME);
    const { files } = r.deps.prepare;
    const writeWhole: WorldFiles['writeWhole'] = async (path, text) => {
      if (text.includes(`"lastPlayed":${NOW}`)) throw new Error('disk full (test)');
      await files.writeWhole(path, text);
    };
    const prepare = { ...r.deps.prepare, files: { ...files, writeWhole } };
    await serve({ ...r.deps, prepare }, ID, { access: 'open' }).opened;
    expect(r.listeners()).toBe(1);
    expect(r.warned).toEqual([expect.stringContaining('disk full (test)')]);
  });
});

const worldFileOf = (dir: string): string => readFileSync(join(dir, 'world.json'), 'utf8');

/** Where each host was told to listen, in order. */
const listenedAt = (r: Rig): string[] => r.children.map(({ at }) => at);

const FIXED = `${LOOPBACK}:${INTERNAL_PORT}`;

describe('serve, the internal port of its host', () => {
  it("[lpw-50.1] is the one in the world's file at every start", async () => {
    const r = await newWorld();
    expect(JSON.parse(worldFileOf(r.dir))).toEqual({
      db: DB,
      port: PORT,
      internalPort: INTERNAL_PORT,
    });
    for (let i = 0; i < 2; i += 1) {
      const serving = start(r, { access: 'open' });
      await serving.opened;
      await serving.stop();
    }
    expect(listenedAt(r)).toEqual([FIXED, FIXED]);
  });

  it('[lpw-50.2] is another while a program holds it, and the record stays', async () => {
    const r = await newWorld();
    const before = worldFileOf(r.dir);
    r.script.held.add(INTERNAL_PORT);
    await start(r, { access: 'open' }).opened;
    expect(r.listeners()).toBe(1);
    expect(listenedAt(r)).toEqual([`${LOOPBACK}:${INTERNAL_PORT + 1}`]);
    expect(r.calls('kill')).toEqual([]);
    expect(worldFileOf(r.dir)).toBe(before);
  });

  it('[lpw-50.3] is given to a world that has none', async () => {
    const r = await playedWorld();
    editJson(join(r.dir, 'world.json'), { internalPort: undefined });
    const program = readFileSync(join(r.dir, 'data', 'program-bytes'), 'utf8');
    await start(r, {}).opened;
    expect(JSON.parse(worldFileOf(r.dir))).toEqual({
      db: DB,
      port: PORT,
      internalPort: INTERNAL_PORT,
    });
    expect(r.children.at(-1)?.at).toBe(FIXED);
    expect(readFileSync(join(r.dir, 'data', 'program-bytes'), 'utf8')).toBe(program);
    expect(r.calls('createDatabase')).toEqual([]);
    expect(r.calls('upgradeDatabase')).toEqual([]);
  });
});

describe('serve, what refuses a start', () => {
  it('[lpw-17.1] leaves a world of a newer build as it is', async () => {
    const r = await playedWorld();
    editJson(join(r.dir, 'state.json'), { ordinal: LATER, access: undefined });
    const newer = newerRefusal(r.paths, ID, r.deps.prepare.module);
    expect(newer).toContain(CANNOT_OPEN);
    expect(await refusedServe(r, {})).toBe(newer);
    expect(r.calls('askAccess')).toEqual([]);
  });

  it('[lpw-17.1] leaves the running host of a world of a newer build', async () => {
    const r = await playedWorld();
    editJson(join(r.dir, 'state.json'), { ordinal: LATER });
    leaveHost(r);
    expect(await refusedServe(r, { access: 'open' })).toContain(CANNOT_OPEN);
    expect(r.script.processes.has(RECORDED_PID)).toBe(true);
    expect(existsSync(join(r.dir, 'host.json'))).toBe(true);
  });

  it.each([
    { question: 'askAccess', options: {}, answer: 'open' },
    { question: 'askPassword', options: { access: 'password' }, answer: PHRASE },
  ] as const)('[lpw-17.1] leaves a world a newer build recorded while $question waited', async ({
    question,
    options,
    answer,
  }) => {
    const r = await playedWorld();
    editJson(join(r.dir, 'state.json'), { access: undefined });
    let recorded: Record<string, string> = {};
    r.script[question] = async () => {
      editJson(join(r.dir, 'state.json'), { ordinal: LATER });
      recorded = snapshot(r.root);
      return answer;
    };
    const message = await refusalOf(start(r, options).opened);
    expect(r.calls(question)).toHaveLength(1);
    expect(message).toContain(CANNOT_OPEN);
    expect(message).toBe(newerRefusal(r.paths, ID, r.deps.prepare.module));
    expectNothingStarted(r);
    expect(snapshot(r.root)).toEqual(recorded);
  });

  it.each(BAD_IDS)('[lpw-17.1] knows no world %j', async (id) => {
    const r = await playedWorld();
    plantBeside(r);
    expect(await refusedServe(r, { access: 'open' }, id)).toBe(NO_WORLD);
  });

  it('[lpw-17.1] refuses with a build that has no host', async () => {
    const r = await playedWorld();
    rmSync(r.binary);
    const message = await refusedServe(r, { access: 'open' });
    expect(message).toMatch(/^this build has no host to run a world with/);
  });

  it('[lpw-17.1] refuses with a build that has no module', async () => {
    const r = await playedWorld();
    r.script.build = noModule;
    expect(await refusedServe(r, { access: 'open' })).toBe(NO_MODULE);
  });

  it.each([
    { label: 'cannot be read', spoil: (r: Rig) => writeFileSync(join(r.dir, 'state.json'), '{') },
    { label: 'is gone', spoil: (r: Rig) => rmSync(join(r.dir, 'state.json')) },
    { label: 'has no directory', spoil: (r: Rig) => rmSync(r.dir, { recursive: true }) },
  ])('[lpw-17.1] refuses a world whose state $label', async ({ spoil }) => {
    const r = await playedWorld();
    spoil(r);
    expect(await refusedServe(r, { access: 'open' })).toContain('state.json');
  });

  it('[lpw-17.1] refuses a second start of a world that is open, and leaves the first', async () => {
    const r = await playedWorld();
    const serving = start(r, {});
    await serving.opened;
    let ended = false;
    void serving.ended.then(() => {
      ended = true;
    });
    const before = snapshot(r.root);
    r.forget();
    const second = start(r, {});
    expect(await refusalOf(second.opened)).toContain(String(PORT));
    await second.ended;
    await settle();
    expect(r.calls('startGate')).toHaveLength(1);
    for (const name of ['spawn', 'kill', 'child.kill', 'gate.close', 'listener.close']) {
      expect(r.calls(name), name).toEqual([]);
    }
    expect(r.listeners()).toBe(1);
    expect(ended).toBe(false);
    expect(snapshot(r.root)).toEqual(before);
  });
});

describe('serve, an opening that fails', () => {
  it('[lpw-17.1] gives up on an opening after 300 seconds', async () => {
    const r = rig();
    await createWorld(r.deps, NAME);
    const answer = waiting();
    r.script.hostPing = () => answer.promise;
    const serving = start(r, { access: 'open' });
    await soon(() => {
      expect(r.calls('get')).not.toEqual([]);
    });
    expect(r.timers.map(({ ms, cancelled }) => ({ ms, cancelled }))).toEqual([
      { ms: 300_000, cancelled: false },
    ]);
    r.timers[0].run();
    answer.resolve();
    expect(await refusalOf(serving.opened)).toContain('300 seconds');
    expectAllStopped(r);
    expect(r.calls('child.kill')).toEqual([['child.kill', 'SIGTERM']]);
    expect(r.calls('listenBeyond')).toEqual([]);
    expect(r.said).toEqual([]);
  });

  it('[lpw-17.1] gives up after 300 seconds on a listener that does not open', async () => {
    const r = await playedWorld();
    const listen = waiting();
    r.script.listening = () => listen.promise;
    const serving = start(r, {});
    await soon(() => {
      expect(r.calls('listenBeyond')).toHaveLength(1);
    });
    expect(r.timers[0]).toMatchObject({ ms: 300_000, cancelled: false });
    r.timers[0].run();
    listen.resolve();
    expect(await refusalOf(serving.opened)).toContain('300 seconds');
    expectAllStopped(r);
    expect(r.said).toEqual([]);
  });

  it('[lpw-17.1] gives up after 300 seconds on a host that never answers the rule', async () => {
    const r = await playedWorld();
    r.script.holds.set('setAccess', new Promise(() => undefined));
    const serving = start(r, {});
    await soon(() => {
      expect(r.calls('setAccess')).toHaveLength(1);
    });
    let ended = false;
    void serving.ended.then(() => {
      ended = true;
    });
    r.timers[0].run();
    await soon(() => {
      expect(ended, 'the opening ended without the answer to setAccess').toBe(true);
    });
    expect(await refusalOf(serving.opened)).toContain('300 seconds');
    expectAllStopped(r);
  }, 10_000);

  it('[lpw-17.1] counts no time once the world is open', async () => {
    const r = await playedWorld();
    await start(r, {}).opened;
    expect(r.timers.map(({ ms, cancelled }) => ({ ms, cancelled }))).toEqual([
      { ms: 300_000, cancelled: true },
    ]);
  });

  it('[lpw-17.1] stops the gate and the host when the listener cannot open', async () => {
    const r = await playedWorld();
    r.script.listening = async () => {
      throw new Error('listen EADDRNOTAVAIL (test)');
    };
    const serving = start(r, {});
    expect(await refusalOf(serving.opened)).toContain('listen EADDRNOTAVAIL (test)');
    expectAllStopped(r);
    expect(r.calls('child.kill')).toEqual([['child.kill', 'SIGTERM']]);
    expect(r.calls('gate.close')).toHaveLength(1);
    expect(r.timers.every(({ cancelled }) => cancelled)).toBe(true);
    expect(r.said).toEqual([]);
    await serving.ended;
  });
});

// --- the certificate, the name and the address ------------------------------------------------

interface Pair {
  readonly certPem: string;
  readonly keyPem: string;
}

function newPair(): Pair {
  const keyPem = pemOf(generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey);
  return { certPem: selfSignedCertificate(keyPem), keyPem };
}

/** A pair whose certificate is followed by a block that holds none. */
function unservedPair(): Pair {
  const { certPem, keyPem } = newPair();
  const block = '-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n';
  return { certPem: `${certPem}${block}`, keyPem };
}

/** Put `pair` where `GIVEN` names it. */
function give(r: Rig, { certPem, keyPem }: Pair): void {
  r.script.readable.set(CERT_AT, certPem);
  r.script.readable.set(KEY_AT, keyPem);
}

const GIVEN: ServeOptions = { cert: CERT_AT, key: KEY_AT };

describe('serve, the certificate', () => {
  it("[lpw-17.5] serves the world's own certificate and prints its fingerprint", async () => {
    const r = await playedWorld();
    const { invite, fingerprint } = await start(r, {}).opened;
    const certPem = readFileSync(join(r.dir, 'tls', 'cert.pem'), 'utf8');
    const keyPem = readFileSync(join(r.dir, 'tls', 'key.pem'), 'utf8');
    expect(listened(r)).toMatchObject({ certPem, keyPem });
    expect(fingerprint).toBe(certificateFingerprint(certPem));
    expect(JSON.parse(invite)).toMatchObject({ fingerprint });
    expect(r.said).toContain(`fingerprint: ${fingerprint}`);
    expect(r.calls('read')).toEqual([]);
  });

  it('[lpw-17.5] serves the given certificate as it was read, each file once', async () => {
    const r = await playedWorld();
    const pair = newPair();
    const chain = `${pair.certPem}${newPair().certPem}`;
    give(r, { ...pair, certPem: chain });
    await start(r, GIVEN).opened;
    const { certPem, keyPem } = listened(r);
    expect(certPem).toBe(chain);
    expect(keyPem).toBe(pair.keyPem);
    expect(r.calls('read')).toEqual([
      ['read', CERT_AT],
      ['read', KEY_AT],
    ]);
  });

  it('[lpw-17.5] prints no fingerprint for a given certificate under open', async () => {
    const r = await playedWorld();
    give(r, newPair());
    const { invite, fingerprint } = await start(r, GIVEN).opened;
    expect(fingerprint).toBeUndefined();
    expect(JSON.parse(invite)).toEqual({ uri: `wss://${ADDRESS}:${PORT}`, db: DB });
    expect(r.said).toEqual([
      `serving world ${ID} (${NAME}) on ${ADDRESS}:${PORT}`,
      `invite: ${invite}`,
    ]);
  });

  it("[lpw-17.5] prints the given certificate's fingerprint under password", async () => {
    const r = await guardedWorld();
    const pair = newPair();
    give(r, pair);
    const { invite, fingerprint } = await start(r, GIVEN).opened;
    expect(fingerprint).toBe(certificateFingerprint(pair.certPem));
    expect(JSON.parse(invite)).toMatchObject({ fingerprint });
    expect(r.said.at(-1)).toBe(`fingerprint: ${fingerprint}`);
  });

  it("[lpw-17.5] serves a given certificate though the world's own cannot be made", async () => {
    const r = await playedWorld();
    rmSync(join(r.dir, 'tls'), { recursive: true });
    writeFileSync(join(r.dir, 'tls'), 'a file');
    const pair = newPair();
    give(r, pair);
    await start(r, GIVEN).opened;
    expect(listened(r)).toMatchObject(pair);
    expect(r.warned).toHaveLength(1);
    expect(r.calls('nameWorld')).toEqual([]);
  });

  it.each([
    { label: 'a certificate alone', options: { cert: CERT_AT } },
    { label: 'a key alone', options: { key: KEY_AT } },
  ])('[lpw-17.5] refuses $label', async ({ options }) => {
    const r = await playedWorld();
    give(r, newPair());
    const message = await refusedServe(r, options);
    expect(message).toContain('--cert');
    expect(message).toContain('--key');
  });

  it.each([
    {
      label: 'a certificate file that cannot be read',
      spoil: (r: Rig) => r.script.readable.delete(CERT_AT),
      says: ['cannot be read', CERT_AT],
    },
    {
      label: 'a key file that cannot be read',
      spoil: (r: Rig) => r.script.readable.delete(KEY_AT),
      says: ['cannot be read', KEY_AT],
    },
    {
      label: 'a certificate file that holds none',
      spoil: (r: Rig) => r.script.readable.set(CERT_AT, 'some text'),
      says: ['does not hold a PEM certificate', CERT_AT],
    },
    {
      label: 'a certificate over another key',
      spoil: (r: Rig) => r.script.readable.set(CERT_AT, newPair().certPem),
      says: ['is not for the key'],
    },
    {
      label: 'a certificate that makes no TLS 1.3 server',
      spoil: (r: Rig) => give(r, unservedPair()),
      says: ['cannot be served', CERT_AT],
    },
  ])('[lpw-17.5] refuses $label, asking nothing', async ({ spoil, says }) => {
    const r = await playedWorld();
    editJson(join(r.dir, 'state.json'), { access: undefined });
    give(r, newPair());
    spoil(r);
    const message = await refusedServe(r, GIVEN);
    for (const text of says) expect(message).toContain(text);
    expect(r.calls('askAccess')).toEqual([]);
  });

  it('[lpw-17.5] a start refused for its certificate leaves the choice of who may join', async () => {
    const r = await guardedWorld();
    expect(stateIn(r.dir)).toMatchObject({ access: 'password' });
    give(r, unservedPair());
    const options: ServeOptions = { ...GIVEN, access: 'open' };
    expect(await refusedServe(r, options)).toContain('cannot be served');
    expect(stateIn(r.dir)).toMatchObject({ access: 'password' });
    // The same start with a certificate that serves does change it.
    give(r, newPair());
    await start(r, options).opened;
    expect(stateIn(r.dir)).toMatchObject({ access: 'open' });
  });
});

describe('serve, the name friends dial', () => {
  it.each([
    { name: 'play.example.org', dialled: `play.example.org:${PORT}` },
    { name: 'play.example.org:443', dialled: 'play.example.org' },
    { name: 'play.example.org:8443', dialled: 'play.example.org:8443' },
  ])('[lpw-17.5] $name is dialled as $dialled', async ({ name, dialled }) => {
    const r = await playedWorld();
    const { invite } = await start(r, { name }).opened;
    expect(listened(r).names).toEqual([`${ADDRESS}:${PORT}`, dialled]);
    expect(JSON.parse(invite)).toMatchObject({ uri: `wss://${dialled}` });
  });

  it.each([
    'Play.Example.org',
    'a b',
    'a/b',
    'user@host',
  ])('[lpw-17.5] refuses the name %j', async (name) => {
    const r = await playedWorld();
    expect(await refusedServe(r, { name })).toContain('--name');
  });
});

describe('serve, the address', () => {
  it('[lpw-17.5] listens on the address it is given', async () => {
    const r = await playedWorld();
    r.script.addresses = [OTHER_ADDRESS, ADDRESS];
    const { address } = await start(r, { address: OTHER_ADDRESS }).opened;
    expect(address).toBe(OTHER_ADDRESS);
    expect(listened(r)).toMatchObject({
      address: OTHER_ADDRESS,
      names: [`${OTHER_ADDRESS}:${PORT}`],
    });
  });

  it('[lpw-17.5] names every address when there are several and none is given', async () => {
    const r = await playedWorld();
    r.script.addresses = [OTHER_ADDRESS, ADDRESS];
    const message = await refusedServe(r, {});
    for (const text of ['--address', OTHER_ADDRESS, ADDRESS]) expect(message).toContain(text);
  });

  it("[lpw-17.5] refuses an address that is not this computer's", async () => {
    const r = await playedWorld();
    expect(await refusedServe(r, { address: '192.168.1.99' })).toBe(
      "choose one of this computer's addresses to listen on",
    );
  });

  it('[lpw-17.5] refuses on a computer with no address', async () => {
    const r = await playedWorld();
    r.script.addresses = [];
    expect(await refusedServe(r, {})).toContain('no address');
  });
});

// --- who may join, and the password -----------------------------------------------------------

describe('serve, who may join', () => {
  it.each([
    { answer: 'Open', rule: 'open' },
    { answer: ' open ', rule: 'open' },
    { answer: 'PASSWORD', rule: 'password' },
  ])('[lpw-17.7] takes the answer $answer before it starts anything', async ({ answer, rule }) => {
    const r = rig();
    await createWorld(r.deps, NAME);
    r.script.askAccess = async () => answer;
    r.script.askPassword = async () => PHRASE;
    await start(r, {}).opened;
    expect(r.calls('askAccess')).toHaveLength(1);
    expect(r.first('askAccess')).toBeLessThan(r.first('startGate'));
    expect(r.calls('setAccess')).toEqual([['setAccess', DB, OWNER_TOKEN, rule, []]]);
    expect(stateIn(r.dir).access).toBe(rule);
  });

  it.each([
    'maybe',
    '',
    'allowlist',
    undefined,
  ])('[lpw-17.7] starts nothing for the answer %j', async (answer) => {
    const r = rig();
    await createWorld(r.deps, NAME);
    r.script.askAccess = async () => answer;
    expect(await refusedServe(r, {})).toBe(CHOOSE_ACCESS);
    expect(r.calls('askAccess')).toHaveLength(1);
    expect(r.calls('askPassword')).toEqual([]);
  });

  it('[lpw-17.7] does not ask when the rule is given', async () => {
    const r = rig();
    await createWorld(r.deps, NAME);
    await start(r, { access: 'Open' }).opened;
    expect(r.calls('askAccess')).toEqual([]);
    expect(stateIn(r.dir).access).toBe('open');
  });

  it('[lpw-17.7] does not ask when the rule is recorded', async () => {
    const r = await playedWorld();
    await start(r, {}).opened;
    expect(r.calls('askAccess')).toEqual([]);
    expect(r.listeners()).toBe(1);
  });

  it('[lpw-17.7] refuses a given rule it does not know, asking nothing', async () => {
    const r = await playedWorld();
    expect(await refusedServe(r, { access: 'maybe' })).toBe(CHOOSE_ACCESS);
    expect(r.calls('askAccess')).toEqual([]);
  });

  it('[lpw-17.7] never listens for a world that did not take the rule', async () => {
    const r = await guardedWorld();
    r.script.answers = 'open';
    await refusalOf(start(r, {}).opened);
    expect(r.calls('setAccess').at(-1)).toEqual(['setAccess', DB, OWNER_TOKEN, 'password', []]);
    expect(r.calls('listenBeyond')).toEqual([]);
    expectAllStopped(r);
  });
});

const recordIn = (r: Rig): string => readFileSync(join(r.dir, 'door-password'), 'utf8');

/** Every run of 6 characters in `text`. */
const piecesOf = (text: string): string[] =>
  Array.from({ length: text.length - 5 }, (_, i) => text.slice(i, i + 6));

describe('serve, the password', () => {
  it('[lpw-17.7] asks once, before it starts anything, and admits nobody', async () => {
    const r = rig();
    await createWorld(r.deps, NAME);
    r.script.askPassword = async () => PHRASE;
    await start(r, { access: 'password' }).opened;
    expect(r.calls('askPassword')).toHaveLength(1);
    expect(r.first('askPassword')).toBeLessThan(r.first('startGate'));
    expect(r.calls('setAccess')).toEqual([['setAccess', DB, OWNER_TOKEN, 'password', []]]);
  });

  it('[lpw-17.7] keeps a record that shows no part of the password', async () => {
    const r = await guardedWorld();
    const record = recordIn(r);
    expect(piecesOf(PHRASE).filter((piece) => record.includes(piece))).toEqual([]);
  });

  it('[lpw-17.7] lets in whoever has the password that was typed, and nobody else', async () => {
    const r = await guardedWorld();
    await start(r, {}).opened;
    const { door } = listened(r);
    const knock = (typed: string) =>
      door?.answer({ address: '192.168.1.77', body: JSON.stringify({ password: typed }) });
    expect(await knock(OTHER_PHRASE)).toMatchObject({ status: 403 });
    expect(await knock(PHRASE)).toMatchObject({ status: 200 });
  });

  it('[lpw-17.7] asks nothing when the choice and the password are kept', async () => {
    const r = await guardedWorld();
    const record = recordIn(r);
    await start(r, {}).opened;
    expect(r.calls('askAccess')).toEqual([]);
    expect(r.calls('askPassword')).toEqual([]);
    expect(r.calls('setAccess').at(-1)).toEqual(['setAccess', DB, OWNER_TOKEN, 'password', []]);
    expect(recordIn(r)).toBe(record);
  });

  it('[lpw-17.7] asks for a new password when it is told to', async () => {
    const r = await guardedWorld();
    const record = recordIn(r);
    r.script.askPassword = async () => OTHER_PHRASE;
    await start(r, { newPassword: true }).opened;
    expect(r.calls('askPassword')).toHaveLength(1);
    expect(recordIn(r)).not.toBe(record);
  });

  it.each([
    { label: 'given', world: guardedWorld, options: { access: 'open' } },
    { label: 'recorded', world: playedWorld, options: {} },
    { label: 'answered', world: newWorld, options: {} },
  ])('[lpw-17.7] asks for no new password under an open that is $label', async ({
    world,
    options,
  }) => {
    const r = await world();
    r.script.askAccess = async () => 'open';
    r.script.askPassword = async () => OTHER_PHRASE;
    const message = await refusedServe(r, { ...options, newPassword: true });
    expect(message).toContain('--new-password');
    expect(r.calls('askPassword')).toEqual([]);
  });

  it.each([
    { label: 'one of 7 characters', typed: SHORT },
    { label: 'no answer', typed: undefined },
  ])('[lpw-17.7] starts nothing for $label', async ({ typed }) => {
    const r = rig();
    await createWorld(r.deps, NAME);
    r.script.askPassword = async () => typed;
    expect(await refusedServe(r, { access: 'password' })).toBe(passwordRefusal(typed));
  });

  it('[lpw-17.7] a refused new password leaves the kept one', async () => {
    const r = await guardedWorld();
    r.script.askPassword = async () => SHORT;
    expect(await refusedServe(r, { newPassword: true })).toBe(passwordRefusal(SHORT));
  });

  it('[lpw-17.7] shows the password on no line, in no argument and in no file', async () => {
    const r = rig();
    r.script.build = () => OLD;
    r.script.askPassword = async () => PHRASE;
    r.script.failing.set('nameWorld', new PublishRefusal('naming refused (test)'));
    await createWorld(r.deps, NAME);
    const first = start(r, { access: 'password' });
    await first.opened;
    await first.stop();
    // An upgrade, so the backups root holds a copy.
    r.script.build = () => NEW;
    r.script.listening = async () => {
      throw new Error('listen EADDRNOTAVAIL (test)');
    };
    const message = await refusalOf(start(r, { newPassword: true }).opened);
    expect(message).not.toContain(PHRASE);
    expect(r.said).not.toEqual([]);
    expect(r.warned).not.toEqual([]);
    expect(r.calls('spawn')).toHaveLength(2);
    const shown = [...r.said, ...r.warned, JSON.stringify(r.calls('spawn'))];
    expect(shown.filter((text) => text.includes(PHRASE))).toEqual([]);
    expect(filesHolding(r.paths.worlds, PHRASE)).toEqual([]);
    expect(readdirSync(r.paths.backups)).toEqual([ID]);
    expect(filesHolding(r.paths.backups, PHRASE)).toEqual([]);
  });
});

// --- stopping ---------------------------------------------------------------------------------

/** What was stopped, in order. */
const stops = (r: Rig): unknown[] =>
  r.log
    .map(([name]) => name)
    .filter((name) => ['listener.close', 'gate.close', 'child.kill'].includes(String(name)));

describe('serve, a stop', () => {
  it('[lpw-17.8] closes the listener, then the gate, then stops the host', async () => {
    const r = await playedWorld();
    const serving = start(r, {});
    await serving.opened;
    await serving.stop();
    await serving.ended;
    expect(stops(r)).toEqual(['listener.close', 'gate.close', 'child.kill']);
    expect(r.calls('child.kill')).toEqual([['child.kill', 'SIGTERM']]);
    expectAllStopped(r);
  });

  it('[lpw-17.8] leaves a world the next start opens, asking nothing', async () => {
    const r = await guardedWorld();
    const serving = start(r, {});
    await serving.opened;
    await serving.stop();
    r.forget();
    await start(r, {}).opened;
    expect(r.listeners()).toBe(1);
    expect(r.calls('askAccess')).toEqual([]);
    expect(r.calls('askPassword')).toEqual([]);
  });

  it.each([
    { call: 'upgradeDatabase', world: () => playedWorld({ access: 'open' }, OLD) },
    {
      call: 'createDatabase',
      world: async () => {
        const r = rig();
        await createWorld(r.deps, NAME);
        return r;
      },
    },
  ])('[lpw-17.8] waits for $call to finish, and the next start opens', async ({ call, world }) => {
    const r = await world();
    r.script.build = () => NEW;
    r.forget();
    const publish = waiting();
    r.script.holds.set(call, publish.promise);
    const serving = start(r, { access: 'open' });
    await soon(() => {
      expect(r.calls(call)).toHaveLength(1);
    });
    let ended = false;
    void serving.ended.then(() => {
      ended = true;
    });
    const stopped = serving.stop();
    await settle();
    expect(ended).toBe(false);
    expect(r.calls('session.close')).toEqual([]);
    expect(stops(r)).toEqual([]);
    publish.resolve();
    await stopped;
    await refusalOf(serving.opened);
    expectAllStopped(r);
    expect(r.calls('listenBeyond')).toEqual([]);
    const state = stateIn(r.dir);
    expect(state).toMatchObject({ module: NEW.sha256, ordinal: 7 });
    expect(state).not.toHaveProperty('upgrading');
    r.forget();
    await start(r, { access: 'open' }).opened;
    expect(r.calls(call)).toEqual([]);
    expect(r.listeners()).toBe(1);
  });

  it('[lpw-17.8] ends an opening whose host has not answered', async () => {
    const r = await playedWorld();
    const answer = waiting();
    r.script.hostPing = () => answer.promise;
    const serving = start(r, {});
    await soon(() => {
      expect(r.calls('get')).not.toEqual([]);
    });
    const stopped = serving.stop();
    answer.resolve();
    await refusalOf(serving.opened);
    await stopped;
    expect(r.calls('listenBeyond')).toEqual([]);
    expectAllStopped(r);
  });

  it('[lpw-17.8] ends an opening whose listener is still opening', async () => {
    const r = await playedWorld();
    const listen = waiting();
    r.script.listening = () => listen.promise;
    const serving = start(r, {});
    await soon(() => {
      expect(r.calls('listenBeyond')).toHaveLength(1);
    });
    const stopped = serving.stop();
    listen.resolve();
    await refusalOf(serving.opened);
    await stopped;
    expectAllStopped(r);
    expect(r.said).toEqual([]);
  });

  it.each([
    { question: 'askAccess', options: {}, answer: 'open' },
    { question: 'askPassword', options: { access: 'password' }, answer: PHRASE },
  ] as const)('[lpw-17.8] starts nothing once $question answers after a stop', async ({
    question,
    options,
    answer,
  }) => {
    const r = rig();
    await createWorld(r.deps, NAME);
    const before = snapshot(r.root);
    const typed = waiting();
    r.script[question] = () => typed.promise.then(() => answer);
    const serving = start(r, options);
    await soon(() => {
      expect(r.calls(question)).toHaveLength(1);
    });
    const stopped = serving.stop();
    typed.resolve();
    await refusalOf(serving.opened);
    await stopped;
    await settle();
    expectNothingStarted(r);
    expect(snapshot(r.root)).toEqual(before);
  });

  it('[lpw-17.8] does not wait for the answer to a question', async () => {
    const r = rig();
    await createWorld(r.deps, NAME);
    r.script.askAccess = () => new Promise(() => undefined);
    const serving = start(r, {});
    await soon(() => {
      expect(r.calls('askAccess')).toHaveLength(1);
    });
    await serving.stop();
    await refusalOf(serving.opened);
    expectNothingStarted(r);
  });

  it.each([
    'setAccess',
    'ruleInForce',
  ])('[lpw-17.8] does not wait for a host that never answers %s', async (call) => {
    const r = await playedWorld();
    r.script.holds.set(call, new Promise(() => undefined));
    const serving = start(r, {});
    await soon(() => {
      expect(r.calls(call)).toHaveLength(1);
    });
    const done = { stopped: false, ended: false };
    void serving.stop().then(() => {
      done.stopped = true;
    });
    void serving.ended.then(() => {
      done.ended = true;
    });
    await soon(() => {
      expect(done, `the stop finished without the answer to ${call}`).toEqual({
        stopped: true,
        ended: true,
      });
    });
    expect(await failureOf(serving.opened)).toBeInstanceOf(StopRefusal);
    expect(r.calls('child.kill')).toEqual([['child.kill', 'SIGTERM']]);
    expect(r.calls('listenBeyond')).toEqual([]);
    expectAllStopped(r);
  }, 10_000);

  it.each([
    {
      label: 'at a question',
      world: newWorld,
      options: {},
      hold: (r: Rig, held: Promise<void>) => {
        r.script.askAccess = () => held.then(() => 'open');
      },
      reached: 'askAccess',
    },
    {
      label: 'while the host starts',
      world: playedWorld,
      options: {},
      hold: (r: Rig, held: Promise<void>) => {
        r.script.hostPing = () => held;
      },
      reached: 'get',
    },
    {
      label: 'that waited for a publish which succeeded',
      world: newWorld,
      options: { access: 'open' },
      hold: (r: Rig, held: Promise<void>) => {
        r.script.holds.set('createDatabase', held);
      },
      reached: 'createDatabase',
    },
  ])('[lpw-17.8] a stop $label is why the opening ended', async ({
    world,
    options,
    hold,
    reached,
  }) => {
    const r = await world();
    const held = waiting();
    hold(r, held.promise);
    const serving = start(r, options);
    await soon(() => {
      expect(r.calls(reached)).not.toEqual([]);
    });
    const stopped = serving.stop();
    held.resolve();
    expect(await failureOf(serving.opened)).toBeInstanceOf(StopRefusal);
    await stopped;
  });

  it.each([
    { call: 'createDatabase', world: newWorld },
    { call: 'upgradeDatabase', world: () => playedWorld({ access: 'open' }, OLD) },
  ])('[lpw-17.8] a $call that fails while a stop waits for it is why the opening ended', async ({
    call,
    world,
  }) => {
    const r = await world();
    r.script.build = () => NEW;
    const held = waiting();
    r.script.holds.set(call, held.promise);
    r.script.failing.set(call, new PublishRefusal('publishing refused (test)'));
    const serving = start(r, { access: 'open' });
    await soon(() => {
      expect(r.calls(call)).toHaveLength(1);
    });
    const stopped = serving.stop();
    held.resolve();
    expect(await refusalOf(serving.opened)).toContain('publishing refused (test)');
    expect(await failureOf(serving.opened)).not.toBeInstanceOf(StopRefusal);
    await stopped;
    expectAllStopped(r);
  });

  it.each([
    { label: 'while a stop is asked for', stopping: true },
    { label: 'with no stop asked', stopping: false },
  ])('[lpw-17.8] a copy ahead of an upgrade that fails $label is why the opening ended', async ({
    stopping,
  }) => {
    const r = await playedWorld({ access: 'open' }, OLD);
    r.script.build = () => NEW;
    const before = only(snapshot(r.dir), './data', './state.json');
    let copies = 0;
    const copyTree: WorldFiles['copyTree'] = async () => {
      copies += 1;
      if (stopping) {
        void serving.stop();
        await settle();
      }
      throw new Error('disk full (test)');
    };
    const files = { ...r.deps.prepare.files, copyTree };
    const prepare = { ...r.deps.prepare, files };
    const serving: Serving = serve({ ...r.deps, prepare }, ID, {});
    const message = await refusalOf(serving.opened);
    expect(copies).toBe(1);
    expect(message).toContain('could not be copied before its upgrade');
    expect(message).toContain('disk full (test)');
    expect(await failureOf(serving.opened)).not.toBeInstanceOf(StopRefusal);
    await serving.ended;
    expectAllStopped(r);
    expect(only(snapshot(r.dir), './data', './state.json')).toEqual(before);
  });

  it('[lpw-17.8] the limit of an opening is no stop', async () => {
    const r = await playedWorld();
    const answer = waiting();
    r.script.hostPing = () => answer.promise;
    const serving = start(r, {});
    await soon(() => {
      expect(r.calls('get')).not.toEqual([]);
    });
    r.timers[0].run();
    answer.resolve();
    expect(await refusalOf(serving.opened)).toContain('300 seconds');
    expect(await failureOf(serving.opened)).not.toBeInstanceOf(StopRefusal);
  });

  it.each([
    {
      label: 'whose listener could not start',
      fail: (r: Rig) => {
        r.script.listening = async () => {
          throw new Error('listen EADDRNOTAVAIL (test)');
        };
      },
      says: 'listen EADDRNOTAVAIL (test)',
    },
    {
      label: 'whose host exited before it answered',
      fail: (r: Rig) => {
        r.script.hostPing = async () => {
          r.children.at(-1)?.exit('exit code 101 (test)');
          throw new Error('connect ECONNREFUSED (test)');
        };
      },
      says: 'exit code 101 (test)',
    },
  ])('[lpw-17.8] a stop while an opening $label closes is not why it ended', async ({
    fail,
    says,
  }) => {
    const r = await playedWorld();
    const closing = waiting();
    r.script.gateClosing = closing.promise;
    fail(r);
    const serving = start(r, {});
    let settled = false;
    void failureOf(serving.opened).then(() => {
      settled = true;
    });
    await soon(() => {
      expect(r.calls('gate.close')).toHaveLength(1);
    });
    await settle();
    expect(settled, 'the opening is over before the stop').toBe(false);
    const stopped = serving.stop();
    await settle();
    closing.resolve();
    expect(await refusalOf(serving.opened)).toContain(says);
    expect(await failureOf(serving.opened)).not.toBeInstanceOf(StopRefusal);
    await stopped;
    await serving.ended;
    expectAllStopped(r);
  });

  it('[lpw-17.8] a refusal with no stop asked is no stop', async () => {
    const r = await playedWorld();
    const failure = await failureOf(start(r, { access: 'maybe' }).opened);
    expect(failure).toBeInstanceOf(WorldRefusal);
    expect(failure).not.toBeInstanceOf(StopRefusal);
  });

  it('[lpw-17.8] stops everything once however often it is told to', async () => {
    const r = await playedWorld();
    const serving = start(r, {});
    await serving.opened;
    await Promise.all([serving.stop(), serving.stop()]);
    await serving.stop();
    expect(stops(r)).toEqual(['listener.close', 'gate.close', 'child.kill']);
    expectAllStopped(r);
  });

  it('[lpw-17.8] closes the listener and ends when the host exits by itself', async () => {
    const r = await playedWorld();
    const serving = start(r, {});
    await serving.opened;
    expect(r.listeners()).toBe(1);
    r.children.at(-1)?.exit('exit code 101');
    await serving.ended;
    expectAllStopped(r);
    expect(r.calls('child.kill')).toEqual([]);
  });
});

/** Fails, ahead of the runner's own limit, when `work` does not resolve by itself. */
async function resolvesSoon(work: Promise<void>, what: string): Promise<void> {
  let done = false;
  void work.then(() => {
    done = true;
  });
  await soon(() => {
    expect(done, what).toBe(true);
  });
}

const PUBLISHES = [
  { call: 'createDatabase', world: newWorld },
  { call: 'upgradeDatabase', world: () => playedWorld({ access: 'open' }, OLD) },
];

/** A serving whose publish `call` the host never answers. */
async function heldAtPublish(
  call: string,
  world: () => Promise<Rig>,
): Promise<{ r: Rig; serving: Serving }> {
  const r = await world();
  r.script.build = () => NEW;
  r.script.holds.set(call, new Promise(() => undefined));
  const serving = start(r, { access: 'open' });
  await soon(() => {
    expect(r.calls(call)).toHaveLength(1);
  });
  return { r, serving };
}

describe('serve, an abort', () => {
  it.each(PUBLISHES)('[lpw-17.8] does not wait for $call to finish', async ({ call, world }) => {
    const { r, serving } = await heldAtPublish(call, world);
    await resolvesSoon(serving.abort(), 'the abort resolved without the publish');
    await resolvesSoon(serving.ended, 'the serving ended without the publish');
    await refusalOf(serving.opened);
    expect(r.calls('child.kill')).toEqual([['child.kill', 'SIGTERM']]);
    expect(r.calls('listenBeyond')).toEqual([]);
    expectAllStopped(r);
  }, 10_000);

  it.each(PUBLISHES)('[lpw-17.8] cuts $call while a stop waits for it', async ({ call, world }) => {
    const { r, serving } = await heldAtPublish(call, world);
    const stopped = serving.stop();
    await settle();
    expect(stops(r), 'the stop waits').toEqual([]);
    await resolvesSoon(serving.abort(), 'the abort resolved without the publish');
    await resolvesSoon(stopped, 'the stop resolved once the publish was cut');
    await resolvesSoon(serving.ended, 'the serving ended without the publish');
    await refusalOf(serving.opened);
    expectAllStopped(r);
  }, 10_000);

  it('[lpw-17.8] does not wait for the answer to a question', async () => {
    const r = await newWorld();
    r.script.askAccess = () => new Promise(() => undefined);
    const serving = start(r, {});
    await soon(() => {
      expect(r.calls('askAccess')).toHaveLength(1);
    });
    await resolvesSoon(serving.abort(), 'the abort resolved without the answer');
    await refusalOf(serving.opened);
    expectNothingStarted(r);
  });

  it('[lpw-17.8] of an open world closes the listener, then the gate, then stops the host', async () => {
    const r = await playedWorld();
    const serving = start(r, {});
    await serving.opened;
    await serving.abort();
    await serving.ended;
    expect(stops(r)).toEqual(['listener.close', 'gate.close', 'child.kill']);
    expectAllStopped(r);
  });

  it('[lpw-17.8] resolves only once the serving has ended', async () => {
    const r = await playedWorld();
    const serving = start(r, {});
    await serving.opened;
    const closing = waiting();
    r.script.gateClosing = closing.promise;
    let resolved = false;
    const aborted = serving.abort().then(() => {
      resolved = true;
    });
    await soon(() => {
      expect(r.calls('gate.close')).toHaveLength(1);
    });
    await settle();
    expect(resolved).toBe(false);
    closing.resolve();
    await aborted;
    expectAllStopped(r);
  });

  it.each([
    { label: 'before a stop', order: ['abort', 'stop', 'abort'] },
    { label: 'after a stop', order: ['stop', 'abort', 'abort'] },
  ] as const)('[lpw-17.8] stops everything once when asked $label', async ({ order }) => {
    const r = await playedWorld();
    const serving = start(r, {});
    await serving.opened;
    await Promise.all(order.map((how) => serving[how]()));
    expect(stops(r)).toEqual(['listener.close', 'gate.close', 'child.kill']);
    expectAllStopped(r);
  });

  it.each([
    { label: 'a stop', end: (_r: Rig, serving: Serving) => void serving.stop() },
    { label: 'the exit of its host', end: (r: Rig) => r.children.at(-1)?.exit('exit code 101') },
  ])('[lpw-17.8] after a serving ended by $label resolves and stops nothing more', async ({
    end,
  }) => {
    const r = await playedWorld();
    const serving = start(r, {});
    await serving.opened;
    end(r, serving);
    await serving.ended;
    const before = stops(r);
    await resolvesSoon(serving.abort(), 'the abort resolved');
    expect(stops(r)).toEqual(before);
  });
});

/** The steps of an opening between its host's answer and the world's opening to friends: how to
 *  hold one on `held`, the name it has in the log, and what must not follow it. */
const LAST_STEPS = [
  {
    label: 'the time served is written',
    reached: 'touchPlayed',
    hold: (r: Rig, held: Promise<void>): ServerDeps => {
      const { files } = r.deps.prepare;
      return withFiles(r, {
        writeWhole: async (path, text) => {
          const touched =
            path === join(r.dir, 'state.json') &&
            (JSON.parse(text) as WorldState).lastPlayed === NOW;
          if (touched) {
            r.log.push(['touchPlayed']);
            await held;
          }
          await files.writeWhole(path, text);
        },
      });
    },
    later: ['nameWorld', 'setAccess', 'listenBeyond'],
  },
  {
    label: 'the world is told its name',
    reached: 'nameWorld',
    hold: (r: Rig, held: Promise<void>): ServerDeps => {
      r.script.holds.set('nameWorld', held);
      return r.deps;
    },
    later: ['setAccess', 'listenBeyond'],
  },
];

/** A first opening held at one of `LAST_STEPS`. */
async function heldAtLastStep({
  hold,
  reached,
}: (typeof LAST_STEPS)[number]): Promise<{ r: Rig; serving: Serving; held: Waiting }> {
  const r = await newWorld();
  const held = waiting();
  const serving = serve(hold(r, held.promise), ID, { access: 'open' });
  await soon(() => {
    expect(r.calls(reached)).toHaveLength(1);
  });
  return { r, serving, held };
}

/** Nothing of the opening went on: no call in `later`, no rule on record, nothing running. */
function expectWentNoFurther(r: Rig, later: readonly string[]): void {
  for (const name of later) expect(r.calls(name), name).toEqual([]);
  expect(stateIn(r.dir)).not.toHaveProperty('access');
  expect(r.said).toEqual([]);
  expectAllStopped(r);
}

describe('serve, held at its last steps before friends', () => {
  it.each(LAST_STEPS)('[lpw-17.8] opens once $label', async (step) => {
    const { r, serving, held } = await heldAtLastStep(step);
    held.resolve();
    await serving.opened;
    expect(r.listeners()).toBe(1);
    expect(stateIn(r.dir)).toMatchObject({ access: 'open' });
  });

  it.each(
    LAST_STEPS,
  )('[lpw-17.8] goes no further when its limit passes while $label', async (step) => {
    const { r, serving, held } = await heldAtLastStep(step);
    r.timers[0].run();
    await settle();
    held.resolve();
    expect(await refusalOf(serving.opened)).toBe('it did not open within 300 seconds');
    await serving.ended;
    expectWentNoFurther(r, step.later);
  });

  it.each(
    LAST_STEPS,
  )('[lpw-17.8] goes no further when it is aborted while $label', async (step) => {
    const { r, serving, held } = await heldAtLastStep(step);
    const aborted = serving.abort();
    await settle();
    held.resolve();
    await refusalOf(serving.opened);
    await aborted;
    expectWentNoFurther(r, step.later);
  });

  // The write of the time served alone: the host's exit ends the other step's wait by itself.
  const [timeServed] = LAST_STEPS;

  it.each([
    'stop',
    'abort',
  ] as const)('[lpw-17.8] a %s stays unresolved while the step it ended is held', async (how) => {
    const { r, serving, held } = await heldAtLastStep(timeServed);
    const settled: string[] = [];
    void serving.ended.then(() => settled.push('ended'));
    const told = serving[how]().then(() => settled.push(how));
    await soon(() => {
      expect(r.calls('child.kill')).toHaveLength(1);
    });
    await settle();
    // Only the held step is left to wait for.
    expectAllStopped(r);
    expect(settled).toEqual([]);
    held.resolve();
    await told;
  });

  it.each([
    'stop',
    'abort',
  ] as const)('[lpw-17.8] a %s resolves after the serving has ended', async (how) => {
    const { serving, held } = await heldAtLastStep(timeServed);
    const settled: string[] = [];
    void serving.ended.then(() => settled.push('ended'));
    const told = serving[how]().then(() => settled.push(how));
    await settle();
    held.resolve();
    await told;
    expect(settled).toEqual(['ended', how]);
  });
});

// --- a domain name certified over ACME ----------------------------------------------------------

const DOMAIN = 'play.example.org';
const AUTHORITY = 'https://ca.example.org/directory';
const NOT_BOTH = 'give --domain, or --cert and --key, not both';
const WITH_DOMAIN = '--acme-directory and --challenge-port go with --domain or --public-address';
const NAME_IS_DOMAIN = '--name must be the domain given to --domain, with or without a port';
const HTTPS_ONLY = '--acme-directory takes an https: address';
const PORT_RANGE = '--challenge-port takes a port from 1 to 65535';
const OWN_PORT = "--challenge-port must not be the world's own port";
const TOO_LONG = "--domain is too long to be a world's name";
/** The longest name a world lists. */
const WORLD_NAME_MAX = 256;
/** A domain under which the world `ID` on its own port is listed by a name of `length`. */
function domainNamedBy(length: number): string {
  const labels = ['a', 'b', 'c'].map((letter) => letter.repeat(63)).join('.');
  const last = length - `dns:${labels}.:${PORT}/${DB}`.length;
  return `${labels}.${'d'.repeat(last)}`;
}
/** What a host might put in an address; made here so no scan takes it for a credential. */
const LOGIN = ['someone', 'fern-moss'].join(':');

/** Give `r` a certifier whose pair is over the world's own key. `start` is awaited before it
 *  resolves with that pair, and a stop ends that wait; `stopping` is awaited by each stop. */
function certifying(
  r: Rig,
  script: {
    readonly named?: boolean;
    readonly start?: () => Promise<void>;
    readonly stopping?: () => Promise<void>;
  } = {},
): { readonly given: Certified[]; readonly hooks: CertifierHooks[] } {
  const given: Certified[] = [];
  const hooks: CertifierHooks[] = [];
  r.script.certifier = () => {
    let cut: () => void = () => undefined;
    const stopped = new Promise<never>((_, reject) => {
      cut = () => reject(new WorldRefusal('the order was given up (test)'));
    });
    stopped.catch(() => undefined);
    return {
      start: async () => {
        r.log.push(['certifier.start']);
        await Promise.race([script.start?.() ?? Promise.resolve(), stopped]);
        const keyPem = readFileSync(join(r.dir, 'tls', 'key.pem'), 'utf8');
        const pair = {
          certPem: selfSignedCertificate(keyPem),
          keyPem,
          named: script.named ?? true,
        };
        given.push(pair);
        return pair;
      },
      keep: (told) => {
        r.log.push(['certifier.keep', r.listeners()]);
        hooks.push(told);
      },
      stop: async () => {
        r.log.push(['certifier.stop']);
        cut();
        await script.stopping?.();
      },
    };
  };
  return { given, hooks };
}

/** The fingerprint of the world's own certificate. */
const ownFingerprint = (r: Rig): string => {
  const own = certificateFingerprint(readFileSync(join(r.dir, 'tls', 'cert.pem'), 'utf8'));
  if (own === undefined) throw new Error('the world has no certificate');
  return own;
};

/** The sets of names the world was told, in order. */
const namesTold = (r: Rig): unknown[] => r.calls('nameWorld').map(([, , , names]) => names);

/** The message a start with `options` is refused with, having made no certifier either. */
async function refusedDomain(options: ServeOptions): Promise<string> {
  const r = await playedWorld();
  certifying(r);
  give(r, newPair());
  const message = await refusedServe(r, options);
  expect(r.calls('certifier')).toEqual([]);
  return message;
}

/** A serving of `r` under the domain whose certifier has not resolved. */
async function heldAtCertifier(r: Rig, options: ServeOptions = {}): Promise<Serving> {
  const serving = start(r, { domain: DOMAIN, ...options });
  await soon(() => {
    expect(r.calls('certifier.start')).toHaveLength(1);
  });
  return serving;
}

const never = (): Promise<void> => new Promise(() => undefined);

describe('serve, options of a domain it refuses before anything starts', () => {
  it.each([
    { label: 'a certificate and a key', options: GIVEN },
    { label: 'a certificate alone', options: { cert: CERT_AT } },
    { label: 'a key alone', options: { key: KEY_AT } },
  ])('[lpw-48.2] refuses a domain with $label', async ({ options }) => {
    expect(await refusedDomain({ domain: DOMAIN, ...options })).toBe(NOT_BOTH);
  });

  it.each([
    { label: '--acme-directory', options: { acmeDirectory: AUTHORITY } },
    { label: '--challenge-port', options: { challengePort: '8080' } },
  ])('[lpw-48.2] refuses $label without a domain', async ({ options }) => {
    expect(await refusedDomain(options)).toBe(WITH_DOMAIN);
  });

  it.each([
    'localhost',
    'Play.example.org',
    ADDRESS,
    `${DOMAIN}:443`,
  ])('[lpw-48.2] refuses the domain %j', async (domain) => {
    const message = await refusedDomain({ domain });
    expect(message).toMatch(/^--domain takes a domain name/);
    expect(message).toBe(domainRefusal(domain));
  });

  it.each([
    'other.example.org',
    'other.example.org:8443',
    `sub.${DOMAIN}`,
    `${DOMAIN}.example.net:443`,
  ])('[lpw-48.2] refuses the name %s, which is not the domain', async (name) => {
    expect(await refusedDomain({ domain: DOMAIN, name })).toBe(NAME_IS_DOMAIN);
  });

  it.each([
    'http://ca.example.org/directory',
    'ca.example.org/directory',
    'file:///etc/directory',
  ])('[lpw-48.2] refuses the directory %s', async (acmeDirectory) => {
    expect(await refusedDomain({ domain: DOMAIN, acmeDirectory })).toBe(HTTPS_ONLY);
  });

  it.each([
    { label: 'a user name and a password', login: LOGIN },
    { label: 'a user name alone', login: LOGIN.split(':')[0] },
    { label: 'a password alone', login: ':pw' },
  ])('[lpw-48.2] refuses a directory that carries $label, repeating none of it', async ({
    login,
  }) => {
    const r = await playedWorld();
    certifying(r);
    const acmeDirectory = `https://${login}@ca.example.org/directory`;
    const message = await refusedServe(r, { domain: DOMAIN, acmeDirectory });
    expect(message).toBe(HTTPS_ONLY);
    expect(r.calls('certifier')).toEqual([]);
    expect([...r.said, ...r.warned].filter((line) => line.includes(login))).toEqual([]);
  });

  it.each([
    '0',
    '65536',
    '-1',
    '80a',
    '0x50',
    '8.5',
    '',
  ])('[lpw-48.2] refuses the challenge port %j', async (challengePort) => {
    expect(await refusedDomain({ domain: DOMAIN, challengePort })).toBe(PORT_RANGE);
  });

  it("[lpw-48.2] refuses the world's own port for the challenge", async () => {
    expect(await refusedDomain({ domain: DOMAIN, challengePort: String(PORT) })).toBe(OWN_PORT);
  });

  it("[lpw-48.3] refuses a domain that makes the world's name 257 characters", async () => {
    const domain = domainNamedBy(WORLD_NAME_MAX + 1);
    expect(domainRefusal(domain)).toBeUndefined();
    expect(await refusedDomain({ domain })).toBe(TOO_LONG);
  });
});

describe('serve, the certifier it asks', () => {
  it("[lpw-48.1] asks Let's Encrypt, answering on port 80, when the host names neither", async () => {
    const r = await playedWorld();
    certifying(r);
    await start(r, { domain: DOMAIN }).opened;
    expect(r.calls('certifier')).toEqual([
      [
        'certifier',
        {
          dir: r.dir,
          directory: LETS_ENCRYPT,
          identifier: { type: 'dns', value: DOMAIN },
          address: ADDRESS,
          port: 80,
        },
      ],
    ]);
    expect(r.calls('certifier.start')).toHaveLength(1);
  });

  it('[lpw-48.1] asks the given authority and answers on the given address and port', async () => {
    const r = await playedWorld();
    r.script.addresses = [ADDRESS, OTHER_ADDRESS];
    certifying(r);
    await start(r, {
      domain: DOMAIN,
      acmeDirectory: AUTHORITY,
      challengePort: '8080',
      address: OTHER_ADDRESS,
    }).opened;
    expect(r.calls('certifier')).toEqual([
      [
        'certifier',
        {
          dir: r.dir,
          directory: AUTHORITY,
          identifier: { type: 'dns', value: DOMAIN },
          address: OTHER_ADDRESS,
          port: 8080,
        },
      ],
    ]);
  });

  it.each([
    { challengePort: '1', port: 1 },
    { challengePort: '65535', port: 65_535 },
  ])('[lpw-48.1] takes the challenge port $challengePort', async ({ challengePort, port }) => {
    const r = await playedWorld();
    certifying(r);
    await start(r, { domain: DOMAIN, challengePort }).opened;
    expect(r.calls('certifier').map(([, request]) => request)).toMatchObject([{ port }]);
  });

  it('[lpw-48.1] is never made without a domain', async () => {
    const r = await playedWorld();
    await start(r, {}).opened;
    expect(r.listeners()).toBe(1);
    expect(r.calls('certifier')).toEqual([]);
  });

  it('[lpw-48.1] is started only once the host has opened', async () => {
    const r = await playedWorld();
    certifying(r);
    await start(r, { domain: DOMAIN }).opened;
    const throughGate = r.log.findIndex(
      ([name, at]) => name === 'get' && (at as Endpoint).port === PORT,
    );
    expect(throughGate).toBeGreaterThanOrEqual(0);
    expect(r.first('certifier.start')).toBeGreaterThan(throughGate);
  });

  it('[lpw-48.2] nothing listens beyond loopback until it has a certificate', async () => {
    const r = await playedWorld();
    const issued = waiting();
    certifying(r, { start: () => issued.promise });
    const serving = await heldAtCertifier(r);
    await settle();
    expect(r.calls('listenBeyond')).toEqual([]);
    expect(r.calls('nameWorld')).toEqual([]);
    expect(r.said).toEqual([]);
    issued.resolve();
    await serving.opened;
    expect(r.listeners()).toBe(1);
  });

  it('[lpw-48.2] is not made for a world that has no key of its own', async () => {
    const r = await playedWorld();
    certifying(r);
    rmSync(join(r.dir, 'tls'), { recursive: true });
    writeFileSync(join(r.dir, 'tls'), 'a file');
    const serving = start(r, { domain: DOMAIN });
    await refusalOf(serving.opened);
    await serving.ended;
    expect(r.calls('certifier')).toEqual([]);
    expect(r.calls('listenBeyond')).toEqual([]);
    expectAllStopped(r);
  });
});

describe('serve, under a domain', () => {
  it("[lpw-48.1] listens with the certifier's pair", async () => {
    const r = await playedWorld();
    const { given } = certifying(r);
    await start(r, { domain: DOMAIN }).opened;
    const { certPem, keyPem } = listened(r);
    expect(given.map((pair) => [pair.certPem, pair.keyPem])).toEqual([[certPem, keyPem]]);
  });

  it.each([
    { label: 'no name', options: {}, dialled: `${DOMAIN}:${PORT}`, port: PORT },
    {
      label: 'the bare domain',
      options: { name: DOMAIN },
      dialled: `${DOMAIN}:${PORT}`,
      port: PORT,
    },
    {
      label: 'port 8443',
      options: { name: `${DOMAIN}:8443` },
      dialled: `${DOMAIN}:8443`,
      port: 8443,
    },
    { label: 'port 443', options: { name: `${DOMAIN}:443` }, dialled: DOMAIN, port: 443 },
  ])('[lpw-48.3] with $label is dialled as $dialled and named with port $port', async ({
    options,
    dialled,
    port,
  }) => {
    const r = await playedWorld();
    certifying(r);
    const { invite } = await start(r, { domain: DOMAIN, ...options }).opened;
    expect(listened(r).names).toEqual([`${ADDRESS}:${PORT}`, dialled]);
    expect(JSON.parse(invite)).toMatchObject({ uri: `wss://${dialled}` });
    expect(namesTold(r)).toEqual([
      [`spki:${ownFingerprint(r)}/${DB}`, `dns:${DOMAIN}:${port}/${DB}`],
    ]);
  });

  it("[lpw-48.3] takes a domain that makes the world's name 256 characters", async () => {
    const r = await playedWorld();
    certifying(r);
    const domain = domainNamedBy(WORLD_NAME_MAX);
    const listed = `dns:${domain}:${PORT}/${DB}`;
    expect(listed).toHaveLength(WORLD_NAME_MAX);
    await start(r, { domain }).opened;
    expect(r.calls('certifier.start')).toHaveLength(1);
    expect(namesTold(r)).toEqual([[`spki:${ownFingerprint(r)}/${DB}`, listed]]);
  });

  it('[lpw-48.3] tells the world its spki: name alone when the certifier lists none', async () => {
    const r = await newWorld();
    certifying(r, { named: false });
    await start(r, { domain: DOMAIN, access: 'open' }).opened;
    expect(namesTold(r)).toEqual([[`spki:${ownFingerprint(r)}/${DB}`]]);
  });

  it.each([
    'open',
    'password',
  ])("[lpw-48.1] gives the world's fingerprint under %s", async (access) => {
    const r = await newWorld();
    r.script.askPassword = async () => PHRASE;
    certifying(r);
    const { invite, fingerprint } = await start(r, { domain: DOMAIN, access }).opened;
    expect(fingerprint).toBe(ownFingerprint(r));
    expect(JSON.parse(invite)).toEqual({ uri: `wss://${DOMAIN}:${PORT}`, db: DB, fingerprint });
    expect(r.said).toContain(`fingerprint: ${fingerprint}`);
  });

  it('[lpw-48.2] does not open when no certificate can be had, and says why', async () => {
    const r = await playedWorld();
    const why = `no certificate for ${DOMAIN}: the authority cannot be reached (test)`;
    certifying(r, {
      start: async () => {
        throw new WorldRefusal(why);
      },
    });
    const serving = start(r, { domain: DOMAIN });
    expect(await refusalOf(serving.opened)).toBe(why);
    await serving.ended;
    expect(r.calls('listenBeyond')).toEqual([]);
    expect(r.calls('certifier.keep')).toEqual([]);
    expect(r.calls('child.kill')).toEqual([['child.kill', 'SIGTERM']]);
    expectAllStopped(r);
  });
});

describe('serve, a certificate kept while the world is open', () => {
  it('[lpw-48.1] is kept from when the world is open, by one call', async () => {
    const r = await playedWorld();
    certifying(r);
    await start(r, { domain: DOMAIN }).opened;
    await soon(() => {
      expect(r.calls('certifier.keep')).not.toEqual([]);
    });
    await settle();
    // One listener was open when it was called.
    expect(r.calls('certifier.keep')).toEqual([['certifier.keep', 1]]);
  });

  /** An open world's certifier hooks, with the log emptied. */
  async function kept(r: Rig, options: ServeOptions = {}): Promise<CertifierHooks> {
    const { hooks } = certifying(r);
    await start(r, { domain: DOMAIN, ...options }).opened;
    await soon(() => {
      expect(hooks).toHaveLength(1);
    });
    r.forget();
    return hooks[0];
  }

  it('[lpw-48.1] a renewed certificate reaches the open listener', async () => {
    const r = await playedWorld();
    const hooks = await kept(r);
    const { certPem, keyPem } = newPair();
    hooks.serve(certPem, keyPem);
    expect(r.calls('recertify')).toEqual([['recertify', certPem, keyPem]]);
    expect(r.calls('listener.close')).toEqual([]);
    expect(r.calls('listenBeyond')).toEqual([]);
  });

  it('[lpw-48.3] the world loses its dns: name and gets it back', async () => {
    const r = await playedWorld();
    const hooks = await kept(r, { name: `${DOMAIN}:443` });
    await hooks.name(false);
    await hooks.name(true);
    const spki = `spki:${ownFingerprint(r)}/${DB}`;
    expect(namesTold(r)).toEqual([[spki], [spki, `dns:${DOMAIN}:443/${DB}`]]);
  });

  it('[lpw-48.3] the certifier hears that the world could not be told', async () => {
    const r = await playedWorld();
    const hooks = await kept(r);
    r.script.failing.set('nameWorld', new PublishRefusal('naming refused (test)'));
    await expect(hooks.name(false)).rejects.toThrow('naming refused (test)');
    r.script.failing.clear();
    await expect(hooks.name(false)).resolves.toBeUndefined();
  });
});

const CERTIFIED_ENDS: readonly {
  readonly label: string;
  /** Whether the certifier has no certificate yet. */
  readonly pending: boolean;
  readonly end: (r: Rig, serving: Serving) => void;
}[] = [
  { label: 'a stop', pending: false, end: (_r, serving) => void serving.stop() },
  { label: 'an abort', pending: false, end: (_r, serving) => void serving.abort() },
  {
    label: 'the exit of its host',
    pending: false,
    end: (r) => {
      r.children.at(-1)?.exit('exit code 101');
    },
  },
  {
    label: 'the limit of its opening',
    pending: true,
    end: (r) => {
      r.timers[0].run();
    },
  },
];

describe('serve, the end of a certified serving', () => {
  it.each(
    CERTIFIED_ENDS,
  )('[lpw-48.2] by $label waits for the certifier to stop, then closes the gate', async ({
    pending,
    end,
  }) => {
    const r = await playedWorld();
    const stopping = waiting();
    certifying(r, {
      stopping: () => stopping.promise,
      ...(pending ? { start: never } : {}),
    });
    const serving = await heldAtCertifier(r);
    if (!pending) await serving.opened;
    end(r, serving);
    await soon(() => {
      expect(r.calls('certifier.stop')).not.toEqual([]);
    });
    await settle();
    expect(r.calls('gate.close')).toEqual([]);
    expect(r.calls('child.kill')).toEqual([]);
    stopping.resolve();
    await serving.ended;
    expect(r.calls('gate.close')).toHaveLength(1);
    expectAllStopped(r);
  });

  it('[lpw-48.2] by a stop closes the listener once the certifier has stopped', async () => {
    const r = await playedWorld();
    certifying(r, {
      stopping: async () => {
        await settle();
        r.log.push(['certifier.stopped']);
      },
    });
    const serving = start(r, { domain: DOMAIN });
    await serving.opened;
    await serving.stop();
    expect(r.first('listener.close')).toBeGreaterThan(r.first('certifier.stopped'));
  });

  it('[lpw-48.2] by a stop leaves behind a telling the host never answers', async () => {
    const r = await playedWorld();
    let telling: Promise<void> = Promise.resolve();
    // As the real certifier does, its stop waits for the hook that is running.
    const { hooks } = certifying(r, { stopping: () => telling.catch(() => undefined) });
    const serving = start(r, { domain: DOMAIN });
    await serving.opened;
    expect(hooks).toHaveLength(1);
    const told = r.calls('nameWorld').length;
    r.script.holds.set('nameWorld', never());
    telling = hooks[0].name(false);
    const failure = failureOf(telling);
    await soon(() => {
      expect(r.calls('nameWorld')).toHaveLength(told + 1);
    });
    await resolvesSoon(serving.stop(), 'the stop finished without the answer of the host');
    expect(await failure).toBeInstanceOf(WorldRefusal);
    expectAllStopped(r);
  });

  it.each([
    'stop',
    'abort',
  ] as const)('[lpw-48.2] a %s while the certificate is ordered ends the opening', async (how) => {
    const r = await playedWorld();
    certifying(r, { start: never });
    const serving = await heldAtCertifier(r);
    await serving[how]();
    expect(await failureOf(serving.opened)).toBeInstanceOf(StopRefusal);
    expect(r.calls('certifier.stop')).not.toEqual([]);
    expect(r.calls('certifier.keep')).toEqual([]);
    expect(r.calls('listenBeyond')).toEqual([]);
    expectAllStopped(r);
  });

  it('[lpw-49.1] a stop while the listener opens under a certificate ends the opening with nothing said', async () => {
    const r = await playedWorld();
    const stopping = waiting();
    const listen = waiting();
    certifying(r, { stopping: () => stopping.promise });
    r.script.listening = () => listen.promise;
    const serving = start(r, { domain: DOMAIN });
    await soon(() => {
      expect(r.calls('listenBeyond')).toHaveLength(1);
    });
    const stopped = serving.stop();
    await soon(() => {
      expect(r.calls('certifier.stop')).not.toEqual([]);
    });
    // The listener opens while the stop still waits for the certifier.
    listen.resolve();
    await settle();
    expect(r.listeners()).toBe(1);
    expect(r.said).toEqual([]);
    expect(r.calls('certifier.keep')).toEqual([]);
    stopping.resolve();
    expect(await failureOf(serving.opened)).toBeInstanceOf(StopRefusal);
    await stopped;
    expect(r.said).toEqual([]);
    expect(r.calls('certifier.keep')).toEqual([]);
    expectAllStopped(r);
  });
});

// --- a world that could not be told its names ---------------------------------------------------

const TOLD = 'this world was told its name';
const UNTOLD = 'naming refused (test)';
const OPEN_ENDS = CERTIFIED_ENDS.filter(({ pending }) => !pending);

describe('serve, a world that could not be told its names', () => {
  /** The timers a test has run: the rig does not mark them. */
  const ran = new WeakSet<Timer>();

  const armed = (r: Rig): Timer[] =>
    r.timers.filter((timer) => !timer.cancelled && !ran.has(timer));

  /** Resolves with the one timer that is armed, due within a minute. */
  async function nextTelling(r: Rig): Promise<Timer> {
    await soon(() => {
      expect(armed(r), 'one timer is armed').toHaveLength(1);
    });
    const [timer] = armed(r);
    expect(timer.ms).toBeLessThanOrEqual(60_000);
    return timer;
  }

  /** Run the armed timer. */
  async function tick(r: Rig): Promise<void> {
    const timer = await nextTelling(r);
    ran.add(timer);
    timer.run();
  }

  async function toldTimes(r: Rig, times: number): Promise<void> {
    await soon(() => {
      expect(r.calls('nameWorld')).toHaveLength(times);
    });
  }

  const toldLines = (r: Rig): string[] => r.said.filter((line) => line === TOLD);

  const refuseNames = (r: Rig): void => {
    r.script.failing.set('nameWorld', new PublishRefusal(UNTOLD));
  };

  /** An open world whose start could not tell it its name. `writes` counts its writes of
   *  `tls/named`, the last step of a telling that was answered; each waits for `held`. */
  async function untold(held: Promise<void> = Promise.resolve()) {
    const r = await newWorld();
    refuseNames(r);
    const writes = { begun: 0, done: 0 };
    const { files } = r.deps.prepare;
    const deps = withFiles(r, {
      writeWhole: async (path, text) => {
        if (path !== join(r.dir, 'tls', 'named')) return files.writeWhole(path, text);
        writes.begun += 1;
        await held;
        await files.writeWhole(path, text);
        writes.done += 1;
      },
    });
    const serving = serve(deps, ID, { access: 'open' });
    await serving.opened;
    return { r, serving, writes };
  }

  it('[rb-194.1] is told again within each minute while it refuses', async () => {
    const { r } = await untold();
    for (const times of [2, 3, 4]) {
      await tick(r);
      await toldTimes(r, times);
      await settle();
      expect(r.calls('nameWorld')).toHaveLength(times);
    }
    await nextTelling(r);
    const own = [`spki:${ownFingerprint(r)}/${DB}`];
    expect(namesTold(r)).toEqual([own, own, own, own]);
  });

  it('[rb-194.1] is warned of once, however often it refuses', async () => {
    const { r } = await untold();
    await tick(r);
    await toldTimes(r, 2);
    await tick(r);
    await toldTimes(r, 3);
    await settle();
    expect(r.warned).toEqual([expect.stringContaining(UNTOLD)]);
    expect(toldLines(r)).toEqual([]);
  });

  it('[rb-194.1] is told no more once it has answered, which is said once', async () => {
    const { r } = await untold();
    r.script.failing.clear();
    await tick(r);
    await soon(() => {
      expect(toldLines(r)).toHaveLength(1);
      expect(armed(r)).toEqual([]);
    });
    await settle();
    expect(armed(r)).toEqual([]);
    expect(toldLines(r)).toHaveLength(1);
    expect(r.calls('nameWorld')).toHaveLength(2);
  });

  it('[rb-194.1] loses the dns: name of an earlier start under a domain', async () => {
    const r = await newWorld();
    certifying(r);
    const before = start(r, { domain: DOMAIN, access: 'open' });
    await before.opened;
    await before.stop();
    const spki = `spki:${ownFingerprint(r)}/${DB}`;
    expect(namesTold(r)).toEqual([[spki, `dns:${DOMAIN}:${PORT}/${DB}`]]);
    r.forget();
    refuseNames(r);
    await start(r, {}).opened;
    r.script.failing.clear();
    await tick(r);
    await soon(() => {
      expect(toldLines(r)).toHaveLength(1);
    });
    expect(namesTold(r)).toEqual([[spki], [spki]]);
  });

  it('[rb-194.1] is told again while an earlier telling is unanswered', async () => {
    const { r, writes } = await untold();
    r.script.failing.clear();
    const slow = waiting();
    r.script.holds.set('nameWorld', slow.promise);
    await tick(r);
    await toldTimes(r, 2);
    r.script.holds.clear();
    await tick(r);
    await toldTimes(r, 3);
    await soon(() => {
      expect(toldLines(r)).toHaveLength(1);
      expect(armed(r)).toEqual([]);
    });
    expect(writes.done).toBe(1);
    // The earlier telling succeeds late, to its last write, and changes nothing.
    slow.resolve();
    await soon(() => {
      expect(writes.done).toBe(2);
    });
    await settle();
    expect(toldLines(r)).toHaveLength(1);
    expect(armed(r)).toEqual([]);
    expect(r.warned).toHaveLength(1);
  });

  it('[rb-194.1] is told under a given certificate once its own key can be used', async () => {
    const r = await playedWorld();
    const keyAt = join(r.dir, 'tls', 'key.pem');
    const keyPem = readFileSync(keyAt, 'utf8');
    rmSync(join(r.dir, 'tls', 'named'));
    writeFileSync(keyAt, 'not a key');
    give(r, newPair());
    await start(r, GIVEN).opened;
    await tick(r);
    await nextTelling(r);
    await settle();
    expect(r.calls('nameWorld')).toEqual([]);
    writeFileSync(keyAt, keyPem);
    await tick(r);
    await soon(() => {
      expect(toldLines(r)).toHaveLength(1);
      expect(armed(r)).toEqual([]);
    });
    expect(namesTold(r)).toEqual([[`spki:${ownFingerprint(r)}/${DB}`]]);
    expect(r.warned).toHaveLength(1);
  });

  it.each(OPEN_ENDS)('[rb-194.1] leaves no timer after $label', async ({ end }) => {
    const { r, serving } = await untold();
    await nextTelling(r);
    end(r, serving);
    await serving.ended;
    await settle();
    expect(armed(r)).toEqual([]);
    expect(r.calls('nameWorld')).toHaveLength(1);
  });

  it.each(OPEN_ENDS)('[rb-194.1] leaves an unanswered telling behind at $label', async ({
    end,
  }) => {
    const { r, serving } = await untold();
    r.script.failing.clear();
    r.script.holds.set('nameWorld', never());
    await tick(r);
    await toldTimes(r, 2);
    await nextTelling(r);
    end(r, serving);
    await resolvesSoon(serving.ended, 'the serving ended without the answer of the host');
    await settle();
    expect(armed(r)).toEqual([]);
    expect(r.calls('nameWorld')).toHaveLength(2);
    expect(r.warned).toHaveLength(1);
    expect(toldLines(r)).toEqual([]);
    expectAllStopped(r);
  });

  it.each([
    'stop',
    'abort',
  ] as const)('[rb-194.1] says nothing of a telling that succeeds during a %s', async (how) => {
    const writing = waiting();
    const { r, serving, writes } = await untold(writing.promise);
    r.script.failing.clear();
    await tick(r);
    await soon(() => {
      expect(writes.begun).toBe(1);
    });
    const closing = waiting();
    r.script.gateClosing = closing.promise;
    const ended = serving[how]();
    await soon(() => {
      expect(r.calls('gate.close')).toHaveLength(1);
    });
    // The world has answered: the telling succeeds once its write is done.
    writing.resolve();
    await soon(() => {
      expect(writes.done).toBe(1);
    });
    await settle();
    closing.resolve();
    await ended;
    await settle();
    expect(toldLines(r)).toEqual([]);
    expect(r.warned).toHaveLength(1);
    expect(armed(r)).toEqual([]);
  });

  it.each([
    'stop',
    'abort',
  ] as const)('[rb-194.1] arms no timer when a %s ends the telling of the start', async (how) => {
    const r = await newWorld();
    r.script.holds.set('nameWorld', never());
    const serving = start(r, { access: 'open' });
    await toldTimes(r, 1);
    await resolvesSoon(serving[how](), `the ${how} finished without the answer of the host`);
    await refusalOf(serving.opened);
    await settle();
    expect(armed(r)).toEqual([]);
    expect(r.calls('nameWorld')).toHaveLength(1);
  });

  it('[rb-194.1] leaves no timer when a stop ends the opening after the telling failed', async () => {
    const r = await newWorld();
    refuseNames(r);
    const listen = waiting();
    r.script.listening = () => listen.promise;
    const serving = start(r, { access: 'open' });
    await soon(() => {
      expect(r.calls('listenBeyond')).toHaveLength(1);
    });
    const stopped = serving.stop();
    listen.resolve();
    await refusalOf(serving.opened);
    await stopped;
    await settle();
    expect(armed(r)).toEqual([]);
  });

  it('[rb-194.1] is left to the certifier when one runs', async () => {
    const r = await newWorld();
    certifying(r);
    refuseNames(r);
    await start(r, { domain: DOMAIN, access: 'open' }).opened;
    await settle();
    expect(r.calls('certifier.keep')).toHaveLength(1);
    expect(r.warned).toEqual([expect.stringContaining(UNTOLD)]);
    expect(armed(r)).toEqual([]);
  });

  it('[rb-194.1] a world told its name at once is told once', async () => {
    const r = await newWorld();
    await start(r, { access: 'open' }).opened;
    await settle();
    expect(r.calls('nameWorld')).toHaveLength(1);
    expect(armed(r)).toEqual([]);
  });
});

// --- a public address certified over ACME -------------------------------------------------------

const PUBLIC_ADDRESS = '8.8.8.8';
const OTHER_PUBLIC_ADDRESS = '8.8.4.4';
const DOMAIN_AND_ADDRESS = 'give --domain or --public-address, not both';
const ADDRESS_OR_PAIR = 'give --public-address, or --cert and --key, not both';
const NAME_IS_ADDRESS =
  '--name must be the address given to --public-address, with or without a port';
const FULL_WIDTH_EIGHT = String.fromCodePoint(0xff18);

/** What `r` said of where a browser joins. */
const browserLines = (r: Rig): string[] => r.said.filter((line) => line.startsWith('browser:'));

describe('serve, options of a public address it refuses before anything starts', () => {
  it.each([
    '',
    'localhost',
    DOMAIN,
    '8.8.8',
    '8.8.8.8.8',
    '8.8.8.8.',
    '08.8.8.8',
    '8.8.8.256',
    '0x8.8.8.8',
    '134744072',
    ' 8.8.8.8',
    '8.8.8.8\n',
    `${FULL_WIDTH_EIGHT}.8.8.8`,
    '8.8.8.8:443',
    '[8.8.8.8]',
    '::1',
    '2606:4700:4700::1111',
    '[2606:4700:4700::1111]',
    '::ffff:8.8.8.8',
    '64:ff9b::808:808',
    'fe80::1%eth0',
  ])('[lpw-49.3] refuses %j, which is no IPv4 address', async (publicAddress) => {
    expect(await refusedDomain({ publicAddress })).toBe(NOT_AN_ADDRESS);
  });

  it.each([
    '0.0.0.0',
    '10.1.2.3',
    '100.64.0.1',
    '127.0.0.1',
    '169.254.169.254',
    '172.16.0.1',
    '192.0.0.1',
    '192.0.2.1',
    '192.31.196.1',
    '192.52.193.1',
    '192.88.99.1',
    '192.168.1.20',
    '192.175.48.1',
    '198.18.0.1',
    '198.51.100.1',
    '203.0.113.1',
    '224.0.0.1',
    '255.255.255.255',
  ])('[lpw-49.3] refuses %s, which the internet does not reach', async (publicAddress) => {
    expect(await refusedDomain({ publicAddress })).toBe(NOT_PUBLIC);
  });

  it.each([
    { label: 'a domain', domain: DOMAIN, publicAddress: PUBLIC_ADDRESS },
    { label: 'a domain, neither of them usable', domain: 'localhost', publicAddress: '::1' },
  ])('[lpw-49.3] refuses an address with $label', async ({ domain, publicAddress }) => {
    expect(await refusedDomain({ domain, publicAddress })).toBe(DOMAIN_AND_ADDRESS);
  });

  it.each([
    { label: 'an empty address with a domain', domain: DOMAIN, publicAddress: '' },
    { label: 'an address with an empty domain', domain: '', publicAddress: PUBLIC_ADDRESS },
  ])('[lpw-49.3] refuses $label', async ({ domain, publicAddress }) => {
    expect(await refusedDomain({ domain, publicAddress })).toBe(DOMAIN_AND_ADDRESS);
  });

  it.each([
    { label: 'a certificate and a key', options: GIVEN },
    { label: 'a certificate alone', options: { cert: CERT_AT } },
    { label: 'a key alone', options: { key: KEY_AT } },
  ])('[lpw-49.3] refuses an address with $label', async ({ options }) => {
    const message = await refusedDomain({ publicAddress: PUBLIC_ADDRESS, ...options });
    expect(message).toBe(ADDRESS_OR_PAIR);
  });

  it.each([
    DOMAIN,
    OTHER_PUBLIC_ADDRESS,
    `${OTHER_PUBLIC_ADDRESS}:${PORT}`,
    `${PUBLIC_ADDRESS}0`,
    `1${PUBLIC_ADDRESS}`,
    `${PUBLIC_ADDRESS}.example.org:443`,
    `${PUBLIC_ADDRESS}:https`,
  ])('[lpw-49.3] refuses the name %s, which is not the address', async (name) => {
    expect(await refusedDomain({ publicAddress: PUBLIC_ADDRESS, name })).toBe(NAME_IS_ADDRESS);
  });

  it.each([
    'http://ca.example.org/directory',
    'ca.example.org/directory',
    `https://${LOGIN}@ca.example.org/directory`,
  ])('[lpw-49.3] refuses the directory %s for an address', async (acmeDirectory) => {
    const message = await refusedDomain({ publicAddress: PUBLIC_ADDRESS, acmeDirectory });
    expect(message).toBe(HTTPS_ONLY);
  });

  it.each([
    '0',
    '65536',
    '80a',
    '',
  ])('[lpw-49.3] refuses the challenge port %j for an address', async (challengePort) => {
    const message = await refusedDomain({ publicAddress: PUBLIC_ADDRESS, challengePort });
    expect(message).toBe(PORT_RANGE);
  });

  it("[lpw-49.3] refuses the world's own port for the challenge of an address", async () => {
    const options = { publicAddress: PUBLIC_ADDRESS, challengePort: String(PORT) };
    expect(await refusedDomain(options)).toBe(OWN_PORT);
  });
});

describe('serve, the certifier it asks for a public address', () => {
  it("[lpw-49.1] asks Let's Encrypt for a short-lived certificate of the address", async () => {
    const r = await playedWorld();
    certifying(r);
    await start(r, { publicAddress: PUBLIC_ADDRESS }).opened;
    // Strict: `identifier` and `profile` are what the order is placed with.
    expect(r.calls('certifier')).toStrictEqual([
      [
        'certifier',
        {
          dir: r.dir,
          directory: LETS_ENCRYPT,
          identifier: { type: 'ip', value: PUBLIC_ADDRESS },
          profile: 'shortlived',
          address: ADDRESS,
          port: 80,
        },
      ],
    ]);
    expect(r.calls('certifier.start')).toHaveLength(1);
  });

  it('[lpw-49.1] asks the given authority for the address, answering where it is told', async () => {
    const r = await playedWorld();
    r.script.addresses = [ADDRESS, OTHER_ADDRESS];
    certifying(r);
    await start(r, {
      publicAddress: PUBLIC_ADDRESS,
      acmeDirectory: AUTHORITY,
      challengePort: '8080',
      address: OTHER_ADDRESS,
    }).opened;
    expect(r.calls('certifier')).toStrictEqual([
      [
        'certifier',
        {
          dir: r.dir,
          directory: AUTHORITY,
          identifier: { type: 'ip', value: PUBLIC_ADDRESS },
          profile: 'shortlived',
          address: OTHER_ADDRESS,
          port: 8080,
        },
      ],
    ]);
  });

  it('[lpw-49.1] asks for no address in a world that has no key of its own', async () => {
    const r = await playedWorld();
    certifying(r);
    rmSync(join(r.dir, 'tls'), { recursive: true });
    writeFileSync(join(r.dir, 'tls'), 'a file');
    const serving = start(r, { publicAddress: PUBLIC_ADDRESS });
    expect(await refusalOf(serving.opened)).toBe('this world has no key of its own to certify');
    await serving.ended;
    expect(r.calls('certifier')).toEqual([]);
    expect(r.calls('listenBeyond')).toEqual([]);
    expectAllStopped(r);
  });

  it('[lpw-49.1] is started for an address only once the host has opened', async () => {
    const r = await playedWorld();
    certifying(r);
    await start(r, { publicAddress: PUBLIC_ADDRESS }).opened;
    const throughGate = r.log.findIndex(
      ([name, at]) => name === 'get' && (at as Endpoint).port === PORT,
    );
    expect(throughGate).toBeGreaterThanOrEqual(0);
    expect(r.first('certifier.start')).toBeGreaterThan(throughGate);
  });
});

/** The names an address may be dialled by, and what each makes of the invite and the world's. */
const ADDRESS_NAMES: readonly {
  readonly label: string;
  readonly options: ServeOptions;
  readonly dialled: string;
  readonly port: number;
}[] = [
  { label: 'no name', options: {}, dialled: `${PUBLIC_ADDRESS}:${PORT}`, port: PORT },
  {
    label: 'the bare address',
    options: { name: PUBLIC_ADDRESS },
    dialled: `${PUBLIC_ADDRESS}:${PORT}`,
    port: PORT,
  },
  {
    label: 'port 8443',
    options: { name: `${PUBLIC_ADDRESS}:8443` },
    dialled: `${PUBLIC_ADDRESS}:8443`,
    port: 8443,
  },
  {
    label: 'port 443',
    options: { name: `${PUBLIC_ADDRESS}:443` },
    dialled: PUBLIC_ADDRESS,
    port: 443,
  },
];

describe('serve, under a public address', () => {
  it("[lpw-49.1] listens with the certifier's pair for the address", async () => {
    const r = await playedWorld();
    const { given } = certifying(r);
    await start(r, { publicAddress: PUBLIC_ADDRESS }).opened;
    const { certPem, keyPem } = listened(r);
    expect(given.map((pair) => [pair.certPem, pair.keyPem])).toEqual([[certPem, keyPem]]);
  });

  it.each(ADDRESS_NAMES)('[lpw-49.1] an address with $label is dialled as $dialled', async ({
    options,
    dialled,
  }) => {
    const r = await playedWorld();
    certifying(r);
    const { invite } = await start(r, { publicAddress: PUBLIC_ADDRESS, ...options }).opened;
    expect(listened(r).names).toEqual([`${ADDRESS}:${PORT}`, dialled]);
    expect(JSON.parse(invite)).toEqual({
      uri: `wss://${dialled}`,
      db: DB,
      fingerprint: ownFingerprint(r),
    });
  });

  it.each(
    ADDRESS_NAMES,
  )('[lpw-49.1] an address with $label says where a browser joins, after the invite', async ({
    options,
    dialled,
  }) => {
    const r = await playedWorld();
    certifying(r);
    const serving = start(r, { publicAddress: PUBLIC_ADDRESS, ...options });
    const { invite, fingerprint } = await serving.opened;
    expect(r.said).toEqual([
      `serving world ${ID} (${NAME}) on ${ADDRESS}:${PORT}`,
      `invite: ${invite}`,
      `fingerprint: ${fingerprint}`,
      `browser: https://${dialled}/`,
    ]);
  });

  it.each([
    { label: 'a domain', options: { domain: DOMAIN } },
    { label: 'a given certificate', options: GIVEN },
    { label: 'an address as its name alone', options: { name: `${PUBLIC_ADDRESS}:8443` } },
    { label: 'no option', options: {} },
  ])('[lpw-49.1] says no browser line with $label', async ({ options }) => {
    const r = await playedWorld();
    certifying(r);
    give(r, newPair());
    const { invite } = await start(r, options).opened;
    expect(r.said).toContain(`invite: ${invite}`);
    expect(browserLines(r)).toEqual([]);
  });

  it.each(ADDRESS_NAMES)('[lpw-49.2] an address with $label is listed with port $port', async ({
    options,
    port,
  }) => {
    const r = await playedWorld();
    certifying(r);
    await start(r, { publicAddress: PUBLIC_ADDRESS, ...options }).opened;
    expect(namesTold(r)).toEqual([
      [`spki:${ownFingerprint(r)}/${DB}`, `ip:${PUBLIC_ADDRESS}:${port}/${DB}`],
    ]);
  });

  it('[lpw-49.2] tells the world no ip: name when the certifier lists none', async () => {
    const r = await newWorld();
    certifying(r, { named: false });
    await start(r, { publicAddress: PUBLIC_ADDRESS, access: 'open' }).opened;
    expect(namesTold(r)).toEqual([[`spki:${ownFingerprint(r)}/${DB}`]]);
  });

  /** The certifier hooks of a world open under the address, with the log emptied. */
  async function keptForAddress(r: Rig, options: ServeOptions = {}): Promise<CertifierHooks> {
    const { hooks } = certifying(r);
    await start(r, { publicAddress: PUBLIC_ADDRESS, ...options }).opened;
    await soon(() => {
      expect(hooks).toHaveLength(1);
    });
    r.forget();
    return hooks[0];
  }

  it('[lpw-49.1] a renewed certificate of the address reaches the open listener', async () => {
    const r = await playedWorld();
    const hooks = await keptForAddress(r);
    const { certPem, keyPem } = newPair();
    hooks.serve(certPem, keyPem);
    expect(r.calls('recertify')).toEqual([['recertify', certPem, keyPem]]);
    expect(r.calls('listener.close')).toEqual([]);
    expectNothingStarted(r);
  });

  it.each(
    ADDRESS_NAMES,
  )('[lpw-49.2] an address with $label loses its ip: name and gets it back', async ({
    options,
    port,
  }) => {
    const r = await playedWorld();
    const hooks = await keptForAddress(r, options);
    const spki = `spki:${ownFingerprint(r)}/${DB}`;
    await hooks.name(false);
    expect(namesTold(r)).toEqual([[spki]]);
    await hooks.name(true);
    expect(namesTold(r)).toEqual([[spki], [spki, `ip:${PUBLIC_ADDRESS}:${port}/${DB}`]]);
  });

  it.each([
    'stop',
    'abort',
  ] as const)('[lpw-49.1] a %s while the certificate of the address is ordered ends the opening', async (how) => {
    const r = await playedWorld();
    certifying(r, { start: never });
    const serving = start(r, { publicAddress: PUBLIC_ADDRESS });
    await soon(() => {
      expect(r.calls('certifier.start')).toHaveLength(1);
    });
    await serving[how]();
    expect(await failureOf(serving.opened)).toBeInstanceOf(StopRefusal);
    expect(r.calls('certifier.stop')).not.toEqual([]);
    expect(r.calls('certifier.keep')).toEqual([]);
    expect(r.calls('listenBeyond')).toEqual([]);
    expect(r.said).toEqual([]);
    expectAllStopped(r);
  });

  // The exit of the host: the gate then closes by itself, unless it waits for the certifier.
  it('[lpw-49.1] the end of its host stops the certifier of the address before the gate', async () => {
    const r = await playedWorld();
    const stopping = waiting();
    certifying(r, { stopping: () => stopping.promise });
    const serving = start(r, { publicAddress: PUBLIC_ADDRESS });
    await serving.opened;
    r.children.at(-1)?.exit('exit code 101');
    await soon(() => {
      expect(r.calls('certifier.stop')).not.toEqual([]);
    });
    await settle();
    expect(r.calls('gate.close')).toEqual([]);
    stopping.resolve();
    await serving.ended;
    expect(r.calls('gate.close')).toHaveLength(1);
    expectAllStopped(r);
  });
});

// --- backing up -------------------------------------------------------------------------------

const refusedBackup = (r: Rig, to = r.kept, id = ID): Promise<string> =>
  refusedUntouched(r, () => backup(r.deps, id, to));

describe('backup', () => {
  it("[lpw-17.2] holds the world's data, its file and its state, and nothing else", async () => {
    const r = await guardedWorld();
    writeFileSync(join(r.dir, 'data', 'spacetime.pid'), '1');
    await backup(r.deps, ID, r.kept);
    expect(readdirSync(r.kept).sort()).toEqual(['data', 'state.json', 'world.json']);
    expect(tree(join(r.kept, 'data'))).toEqual(
      without(tree(join(r.dir, 'data')), './spacetime.pid'),
    );
    expect(readFileSync(join(r.kept, 'world.json'), 'utf8')).toBe(
      readFileSync(join(r.dir, 'world.json'), 'utf8'),
    );
    expect(readdirSync(r.shelf)).toEqual(['first']);
  });

  it('[lpw-17.2] keeps four things of the state, whatever else it holds', async () => {
    const r = await guardedWorld();
    editJson(join(r.dir, 'state.json'), { player: PLAYER });
    expect(stateIn(r.dir)).toMatchObject({ access: 'password', player: PLAYER });
    await backup(r.deps, ID, r.kept);
    expect(stateIn(r.kept)).toStrictEqual({
      name: NAME,
      module: NEW.sha256,
      ordinal: 7,
      lastPlayed: NOW,
    });
  });

  it('[lpw-17.2] keeps three things of a state that has no ordinal', async () => {
    const r = await playedWorld();
    editJson(join(r.dir, 'state.json'), { ordinal: undefined });
    await backup(r.deps, ID, r.kept);
    expect(stateIn(r.kept)).toStrictEqual({ name: NAME, module: NEW.sha256, lastPlayed: NOW });
  });

  it('[lpw-17.2] holds no credential of the world', async () => {
    const r = await guardedWorld();
    await backup(r.deps, ID, r.kept);
    const { hash } = JSON.parse(recordIn(r)) as { hash: string };
    const keyPem = readFileSync(join(r.dir, 'tls', 'key.pem'), 'utf8');
    const lines = [keyPem, PRIVATE_PEM].map((pem) => pem.split('\n')[1]);
    for (const unseen of [OWNER_TOKEN, hash, ...lines]) {
      expect(filesHolding(r.dir, unseen)).toHaveLength(1);
      expect(filesHolding(r.kept, unseen)).toEqual([]);
    }
  });

  posixIt('[lpw-17.2] is for the user alone', async () => {
    const r = await playedWorld();
    await backup(r.deps, ID, r.kept);
    expect(statSync(r.kept).mode & 0o777).toBe(0o700);
  });

  it('[lpw-17.2] holds the port while it copies, and leaves the world as it was', async () => {
    const r = await playedWorld();
    const before = snapshot(r.dir);
    await backup(r.deps, ID, r.kept);
    expect(r.calls('startGate')).toHaveLength(1);
    expect(r.first('startGate')).toBeLessThan(r.first('copyTree'));
    expect(r.first('copyTree')).toBeLessThan(r.first('gate.close'));
    expect(r.portsHeld()).toBe(0);
    expect(r.calls('spawn')).toEqual([]);
    expect(snapshot(r.dir)).toEqual(before);
  });

  it('[lpw-17.2] stops a host a killed command left before it copies', async () => {
    const r = await playedWorld();
    leaveHost(r);
    await backup(r.deps, ID, r.kept);
    expect(r.calls('kill')).toEqual([['kill', RECORDED_PID, 'SIGTERM']]);
    expect(r.first('kill')).toBeLessThan(r.first('copyTree'));
    expect(existsSync(join(r.kept, 'state.json'))).toBe(true);
  });

  it('[lpw-17.2] refuses beside a host nothing recorded', async () => {
    const r = await playedWorld();
    writeFileSync(join(r.dir, 'data', 'spacetime.pid'), String(STRAY_PID));
    r.script.processes.set(STRAY_PID, { executable: r.binary, startedAt: 'boot:50' });
    const before = snapshot(r.root);
    expect(await refusalOf(backup(r.deps, ID, r.kept))).toContain(String(STRAY_PID));
    expect(r.calls('kill')).toEqual([]);
    expect(r.portsHeld()).toBe(0);
    expect(snapshot(r.root)).toEqual(before);
  });

  it('[lpw-17.2] refuses a world that is being served, copying nothing', async () => {
    const r = await playedWorld();
    await start(r, {}).opened;
    const before = snapshot(r.root);
    r.forget();
    expect(await refusalOf(backup(r.deps, ID, r.kept))).toContain(String(PORT));
    expect(r.calls('kill')).toEqual([]);
    expect(r.calls('child.kill')).toEqual([]);
    expect(r.listeners()).toBe(1);
    expect(snapshot(r.root)).toEqual(before);
  });

  it('[lpw-17.2] refuses a world a newer build recorded while the port was taken', async () => {
    const r = await playedWorld();
    r.script.gateStarted = () => editJson(join(r.dir, 'state.json'), { ordinal: LATER });
    expect(await refusalOf(backup(r.deps, ID, r.kept))).toContain(CANNOT_OPEN);
    expect(readdirSync(r.shelf)).toEqual([]);
    expect(r.portsHeld()).toBe(0);
  });

  it.each(BAD_IDS)('[lpw-17.2] knows no world %j', async (id) => {
    const r = await playedWorld();
    plantBeside(r);
    expect(await refusedBackup(r, r.kept, id)).toBe(NO_WORLD);
  });

  it.each([
    {
      label: 'with no record of a module in the build',
      spoil: (r: Rig) => {
        r.script.build = noModule;
      },
      says: NO_MODULE,
    },
    {
      label: 'of a world whose state cannot be read',
      spoil: (r: Rig) => writeFileSync(join(r.dir, 'state.json'), '{'),
      says: 'state.json',
    },
    {
      label: 'of a world of a newer build',
      spoil: (r: Rig) => editJson(join(r.dir, 'state.json'), { ordinal: LATER }),
      says: CANNOT_OPEN,
    },
    {
      label: 'of a world that was never started',
      spoil: (r: Rig) => editJson(join(r.dir, 'state.json'), { module: null, ordinal: undefined }),
      says: /start/,
    },
    {
      label: 'of a world with an unfinished upgrade',
      spoil: (r: Rig) => editJson(join(r.dir, 'state.json'), { upgrading: OLD.sha256 }),
      says: /start/,
    },
    {
      label: 'over a directory',
      spoil: (r: Rig) => mkdirSync(r.kept),
      says: 'already there',
    },
    {
      label: 'over a file',
      spoil: (r: Rig) => writeFileSync(r.kept, 'mine'),
      says: 'already there',
    },
    {
      label: 'beside an unfinished one, which it names',
      spoil: (r: Rig) => mkdirSync(`${r.kept}.partial`),
      says: 'first.partial',
    },
  ])('[lpw-17.2] refuses a backup $label', async ({ spoil, says }) => {
    const r = await playedWorld();
    spoil(r);
    expect(await refusedBackup(r)).toMatch(says);
  });

  it.each([
    { label: "the worlds' root", to: (r: Rig) => join(r.paths.worlds, 'copy') },
    { label: 'a world', to: (r: Rig) => join(r.dir, 'copy') },
    { label: 'the root of the upgrade copies', to: (r: Rig) => join(r.paths.backups, 'copy') },
    {
      label: "the worlds' root by way of ..",
      to: (r: Rig) => `${r.shelf}/../worlds/copy`,
    },
  ])('[lpw-17.2] refuses a backup inside $label', async ({ to }) => {
    const r = await playedWorld();
    await refusedBackup(r, to(r));
  });

  posixIt("[lpw-17.2] refuses a backup through a link into the worlds' root", async () => {
    const r = await playedWorld();
    symlinkSync(r.paths.worlds, join(r.shelf, 'link'));
    await refusedBackup(r, join(r.shelf, 'link', 'copy'));
  });

  it('[lpw-17.2] refuses an id ahead of a state that cannot be read', async () => {
    const r = await playedWorld();
    plantBeside(r);
    writeFileSync(join(r.root, 'x', 'state.json'), '{');
    expect(await refusedBackup(r, r.kept, '../x')).toBe(NO_WORLD);
  });

  it('[lpw-17.2] refuses a build with no module ahead of a state that cannot be read', async () => {
    const r = await playedWorld();
    writeFileSync(join(r.dir, 'state.json'), '{');
    r.script.build = noModule;
    expect(await refusedBackup(r)).toBe(NO_MODULE);
  });

  it('[lpw-17.2] refuses a world of a newer build ahead of a backup already there', async () => {
    const r = await playedWorld();
    editJson(join(r.dir, 'state.json'), { ordinal: LATER });
    mkdirSync(r.kept);
    expect(await refusedBackup(r)).toContain(CANNOT_OPEN);
  });

  it.each([
    { label: 'that goes on after it', dead: false },
    { label: 'that dies there', dead: true },
  ])('[lpw-17.2] a step that fails in a command $label leaves no backup', async ({ dead }) => {
    const source = await playedWorld();
    let at = 1;
    for (; at <= 40; at += 1) {
      const r = copyOf(source);
      const before = snapshot(r.dir);
      r.cutAt(at, dead);
      const failure = await failureOf(backup(r.deps, ID, r.kept));
      if (!r.wasCut()) {
        expect(failure).toBeUndefined();
        break;
      }
      expect(failure, `step ${at}`).toBeInstanceOf(Error);
      expect(existsSync(r.kept), `step ${at}`).toBe(false);
      expect(snapshot(r.dir), `step ${at}`).toEqual(before);
      expect(r.calls('gate.close'), `step ${at}`).toHaveLength(1);
    }
    // At least the copy itself was cut.
    expect(at).toBeGreaterThan(1);
    expect(at).toBeLessThanOrEqual(40);
  }, 30_000);

  it.each([
    { label: 'copy', step: 'copyTree' },
    { label: 'write', step: 'writeWhole' },
    { label: 'rename', step: 'rename' },
  ])('[lpw-17.2] a $label that fails is told, and no part of the backup stays', async ({
    step,
  }) => {
    const r = await playedWorld();
    const at = await stepOf(step, r, (copy) => backup(copy.deps, ID, copy.kept));
    const before = snapshot(r.dir);
    r.cutAt(at, false);
    expect(await refusalOf(backup(r.deps, ID, r.kept))).toContain('cut (test)');
    expect(existsSync(r.kept)).toBe(false);
    expect(existsSync(`${r.kept}.partial`)).toBe(false);
    expect(snapshot(r.dir)).toEqual(before);
    expect(r.portsHeld()).toBe(0);
  });
});

// --- restoring --------------------------------------------------------------------------------

/** A world with a backup at `kept`, played on since by the next build. */
async function backedUp(): Promise<Rig> {
  const r = await playedWorld({ access: 'open' }, OLD);
  await backup(r.deps, ID, r.kept);
  r.script.build = () => NEW;
  const data = join(r.dir, 'data');
  writeFileSync(join(data, 'program-bytes'), NEW.sha256);
  writeFileSync(join(data, 'later-row'), 'made since');
  rmSync(join(data, 'replicas', '1', 'log'));
  writeFileSync(
    join(r.dir, 'state.json'),
    JSON.stringify({
      name: 'A later name',
      module: NEW.sha256,
      ordinal: 7,
      lastPlayed: NOW + 5,
      player: PLAYER,
      access: 'password',
    }),
  );
  r.forget();
  return r;
}

/** Another computer: the backup of `source` and a directory with its credentials alone. */
function elsewhere(source: Rig): Rig {
  const r = rig();
  r.script.build = () => OLD;
  mkdirSync(r.dir, { recursive: true });
  for (const name of ['keys', 'owner-token', 'tls']) {
    cpSync(join(source.dir, name), join(r.dir, name), { recursive: true });
  }
  closeToOthers(r.dir);
  cpSync(source.kept, r.kept, { recursive: true });
  return r;
}

const refusedRestore = (r: Rig, id = ID): Promise<string> =>
  refusedUntouched(r, () => restore(r.deps, id, r.kept));

describe('restore, over the world it was made from', () => {
  it('[lpw-17.2] puts back every byte of the data and nothing made since', async () => {
    const r = await backedUp();
    const before = snapshot(r.kept);
    expect(tree(join(r.dir, 'data'))).not.toEqual(tree(join(r.kept, 'data')));
    await restore(r.deps, ID, r.kept);
    expect(tree(join(r.dir, 'data'))).toEqual(tree(join(r.kept, 'data')));
    expect(snapshot(r.kept)).toEqual(before);
  });

  it("[lpw-17.2] takes the backup's state and keeps the choice and the player", async () => {
    const r = await backedUp();
    await restore(r.deps, ID, r.kept);
    expect(stateIn(r.dir)).toStrictEqual({
      name: NAME,
      module: OLD.sha256,
      ordinal: 6,
      lastPlayed: NOW,
      player: PLAYER,
      access: 'password',
    });
  });

  it('[lpw-17.2] touches no credential and leaves nothing behind', async () => {
    const r = await backedUp();
    const kept = ['./world.json', './owner-token', './keys', './tls/key.pem', './tls/cert.pem'];
    const before = only(snapshot(r.dir), ...kept);
    expect(existsSync(join(r.dir, 'tls', 'named'))).toBe(true);
    await restore(r.deps, ID, r.kept);
    expect(only(snapshot(r.dir), ...kept)).toEqual(before);
    expect(existsSync(join(r.dir, 'tls', 'named'))).toBe(false);
    expect(readdirSync(r.dir).sort()).toEqual([
      'data',
      'keys',
      'owner-token',
      'state.json',
      'tls',
      'world.json',
    ]);
    expect(r.warned).toEqual([]);
  });

  it('[lpw-17.2] holds the port while it changes the data', async () => {
    const r = await backedUp();
    await restore(r.deps, ID, r.kept);
    expect(r.calls('startGate')).toHaveLength(1);
    expect(r.first('startGate')).toBeLessThan(r.first('copyTree'));
    expect(r.first('copyTree')).toBeLessThan(r.first('gate.close'));
    expect(r.portsHeld()).toBe(0);
    expect(r.calls('spawn')).toEqual([]);
  });

  it('[lpw-17.2] keeps the choice and the player on disk once the port is held', async () => {
    const r = await backedUp();
    const joined = { access: 'open', player: '33'.repeat(32) };
    expect(stateIn(r.dir)).not.toMatchObject({ access: joined.access });
    r.script.gateStarted = () => editJson(join(r.dir, 'state.json'), joined);
    await restore(r.deps, ID, r.kept);
    expect(stateIn(r.dir)).toMatchObject({ module: OLD.sha256, ...joined });
  });

  it('[lpw-17.2] refuses a world a newer build recorded while the port was taken', async () => {
    const r = await backedUp();
    let recorded: Record<string, string> = {};
    r.script.gateStarted = () => {
      editJson(join(r.dir, 'state.json'), { ordinal: LATER });
      recorded = snapshot(r.root);
    };
    expect(await refusalOf(restore(r.deps, ID, r.kept))).toContain(CANNOT_OPEN);
    expect(r.calls('startGate')).toHaveLength(1);
    expect(snapshot(r.root)).toEqual(recorded);
    expect(r.portsHeld()).toBe(0);
  });

  it('[lpw-17.2] warns when the certificate key is missing, and restores', async () => {
    const r = await backedUp();
    rmSync(join(r.dir, 'tls'), { recursive: true });
    await restore(r.deps, ID, r.kept);
    expect(r.warned).toEqual([expect.stringContaining('tls/key.pem')]);
    expect(tree(join(r.dir, 'data'))).toEqual(tree(join(r.kept, 'data')));
  });

  it('[lpw-17.2] refuses a world that is being served, changing nothing', async () => {
    const r = await playedWorld();
    await backup(r.deps, ID, r.kept);
    await start(r, {}).opened;
    const before = snapshot(r.root);
    r.forget();
    expect(await refusalOf(restore(r.deps, ID, r.kept))).toContain(String(PORT));
    expect(r.calls('kill')).toEqual([]);
    expect(r.calls('child.kill')).toEqual([]);
    expect(r.listeners()).toBe(1);
    expect(snapshot(r.root)).toEqual(before);
  });
});

describe('restore, into a directory that holds the credentials alone', () => {
  it("[lpw-17.2] makes the world of the backup's files", async () => {
    const r = elsewhere(await backedUp());
    await restore(r.deps, ID, r.kept);
    expect(readFileSync(join(r.dir, 'world.json'), 'utf8')).toBe(
      readFileSync(join(r.kept, 'world.json'), 'utf8'),
    );
    expect(tree(join(r.dir, 'data'))).toEqual(tree(join(r.kept, 'data')));
    expect(stateIn(r.dir)).toStrictEqual({
      name: NAME,
      module: OLD.sha256,
      ordinal: 6,
      lastPlayed: NOW,
    });
    expect(r.calls('startGate')).toHaveLength(1);
  });

  it('[lpw-17.2] the restored world opens with its data as it is, and is told its name', async () => {
    const r = elsewhere(await backedUp());
    await restore(r.deps, ID, r.kept);
    r.forget();
    await start(r, { access: 'open' }).opened;
    expect(r.calls('createDatabase')).toEqual([]);
    expect(r.calls('upgradeDatabase')).toEqual([]);
    await soon(() => {
      expect(r.calls('nameWorld')).toHaveLength(1);
    });
  });
});

describe('a backup and its restore, the internal port', () => {
  it.each([
    { label: 'that has one', change: {} },
    { label: 'that has none', change: { internalPort: undefined } },
  ])('[lpw-50.3] of a world $label make a world that starts', async ({ change }) => {
    const source = await playedWorld({ access: 'open' }, OLD);
    editJson(join(source.dir, 'world.json'), change);
    const file = worldFileOf(source.dir);
    await backup(source.deps, ID, source.kept);
    expect(worldFileOf(source.kept)).toBe(file);
    const r = elsewhere(source);
    await restore(r.deps, ID, r.kept);
    expect(worldFileOf(r.dir)).toBe(file);
    await start(r, { access: 'open' }).opened;
    expect(r.listeners()).toBe(1);
    expect(JSON.parse(worldFileOf(r.dir))).toEqual({
      db: DB,
      port: PORT,
      internalPort: INTERNAL_PORT,
    });
    expect(listenedAt(r)).toEqual([FIXED]);
  });

  it.each([
    { label: 'has none', change: { internalPort: undefined } },
    { label: 'has another', change: { internalPort: INTERNAL_PORT + 9 } },
  ])("[lpw-50.3] stay the directory's own when the backup $label", async ({ change }) => {
    const r = await backedUp();
    const file = worldFileOf(r.dir);
    editJson(join(r.kept, 'world.json'), change);
    expect(worldFileOf(r.kept)).not.toBe(file);
    await restore(r.deps, ID, r.kept);
    expect(worldFileOf(r.dir)).toBe(file);
  });
});

describe('restore, what refuses it', () => {
  it.each(BAD_IDS)('[lpw-17.2] knows no world %j', async (id) => {
    const r = await backedUp();
    plantBeside(r);
    expect(await refusedRestore(r, id)).toBe(NO_WORLD);
  });

  it.each([
    {
      label: 'with no record of a module in the build',
      spoil: (r: Rig) => {
        r.script.build = noModule;
      },
      says: NO_MODULE,
    },
    {
      label: 'from nothing',
      spoil: (r: Rig) => rmSync(r.kept, { recursive: true }),
      says: 'not a backup',
    },
    {
      label: 'from a backup with no state',
      spoil: (r: Rig) => rmSync(join(r.kept, 'state.json')),
      says: 'not a backup',
    },
    {
      label: 'from a backup whose state cannot be read',
      spoil: (r: Rig) => writeFileSync(join(r.kept, 'state.json'), '{'),
      says: 'not a backup',
    },
    {
      label: 'from a backup with no world file',
      spoil: (r: Rig) => rmSync(join(r.kept, 'world.json')),
      says: 'not a backup',
    },
    {
      label: 'from a backup whose world file cannot be read',
      spoil: (r: Rig) => writeFileSync(join(r.kept, 'world.json'), '{'),
      says: 'not a backup',
    },
    {
      label: 'from a backup with no data',
      spoil: (r: Rig) => rmSync(join(r.kept, 'data'), { recursive: true }),
      says: 'not a backup',
    },
    {
      label: 'from a backup whose data is a file',
      spoil: (r: Rig) => {
        rmSync(join(r.kept, 'data'), { recursive: true });
        writeFileSync(join(r.kept, 'data'), 'a file');
      },
      says: 'not a backup',
    },
    {
      label: 'from a backup with no module',
      spoil: (r: Rig) => editJson(join(r.kept, 'state.json'), { module: null, ordinal: undefined }),
      says: 'never started',
    },
    {
      label: 'from a backup with an unfinished upgrade',
      spoil: (r: Rig) => editJson(join(r.kept, 'state.json'), { upgrading: NEW.sha256 }),
      says: 'did not finish',
    },
    {
      label: 'from a backup of a newer build',
      spoil: (r: Rig) => editJson(join(r.kept, 'state.json'), { ordinal: LATER }),
      says: CANNOT_OPEN,
    },
    {
      label: 'into no directory',
      spoil: (r: Rig) => rmSync(r.dir, { recursive: true }),
      says: /credentials/i,
    },
    {
      label: 'over a state that cannot be read',
      spoil: (r: Rig) => writeFileSync(join(r.dir, 'state.json'), '{'),
      says: 'state.json',
    },
    {
      label: 'over a world of a newer build',
      spoil: (r: Rig) => editJson(join(r.dir, 'state.json'), { ordinal: LATER }),
      says: CANNOT_OPEN,
    },
    {
      label: 'with no private key',
      spoil: (r: Rig) => rmSync(join(r.dir, 'keys', 'id_ecdsa')),
      says: 'keys',
    },
    {
      label: 'with no public key',
      spoil: (r: Rig) => rmSync(join(r.dir, 'keys', 'id_ecdsa.pub')),
      says: 'keys',
    },
    {
      label: 'with no owner token',
      spoil: (r: Rig) => rmSync(join(r.dir, 'owner-token')),
      says: 'owner token',
    },
    {
      label: 'with an owner token that is no token',
      spoil: (r: Rig) => writeFileSync(join(r.dir, 'owner-token'), 'some text'),
      says: 'owner token',
    },
    {
      label: 'with an owner token another key signed',
      spoil: (r: Rig) => writeFileSync(join(r.dir, 'owner-token'), FOREIGN_TOKEN),
      says: 'owner token',
    },
    {
      label: "over another world's file",
      spoil: (r: Rig) => editJson(join(r.dir, 'world.json'), { db: `world-${OTHER_ID}` }),
      says: 'another world',
    },
    {
      label: "from another world's backup into a directory with no world file",
      spoil: (r: Rig) => {
        rmSync(join(r.dir, 'world.json'));
        editJson(join(r.kept, 'world.json'), { db: `world-${OTHER_ID}` });
      },
      says: 'another world',
    },
  ])('[lpw-17.2] refuses a restore $label', async ({ spoil, says }) => {
    const r = await backedUp();
    spoil(r);
    expect(await refusedRestore(r)).toMatch(says);
  });

  it('[lpw-17.2] leaves the running host of a world of a newer build', async () => {
    const r = await backedUp();
    editJson(join(r.dir, 'state.json'), { ordinal: LATER });
    leaveHost(r);
    expect(await refusedRestore(r)).toContain(CANNOT_OPEN);
    expect(r.script.processes.has(RECORDED_PID)).toBe(true);
  });

  it('[lpw-17.2] refuses a backup of a newer build ahead of a missing directory', async () => {
    const r = await backedUp();
    editJson(join(r.kept, 'state.json'), { ordinal: LATER });
    rmSync(r.dir, { recursive: true });
    expect(await refusedRestore(r)).toContain(CANNOT_OPEN);
  });

  it('[lpw-17.2] refuses a missing key ahead of a missing owner token', async () => {
    const r = await backedUp();
    rmSync(join(r.dir, 'keys'), { recursive: true });
    rmSync(join(r.dir, 'owner-token'));
    const message = await refusedRestore(r);
    expect(message).toContain('keys');
    expect(message).not.toContain('owner token');
  });
});

/** What a finished restore leaves, but for the choice and the player: a second restore keeps them
 *  only when the cut of the first left the state that holds them. */
const endOf = (r: Rig) => ({
  files: without(tree(r.dir), './state.json'),
  state: keptOf(stateIn(r.dir)),
});

/** The world's own entries as `snapshot` has them: all but the copy a restore makes beside its
 *  data, and the directory itself, whose time that copy changes. */
const ownEntries = (r: Rig): Record<string, string> =>
  Object.fromEntries(
    Object.entries(snapshot(r.dir)).filter(
      ([name]) => name !== '.' && !/^\.\/data\.restoring(\/|$)/.test(name),
    ),
  );

const FILE_STEPS = ['copyTree', 'rename', 'removeTree', 'writeWhole'];

/** Which file step of `work`, done whole on a copy of `source`, is its first `name`, counted
 *  from 1. */
async function stepOf(
  name: string,
  source: Rig,
  work: (copy: Rig) => Promise<unknown>,
): Promise<number> {
  const r = copyOf(source);
  await work(r);
  const steps = r.log.map(([called]) => String(called)).filter((one) => FILE_STEPS.includes(one));
  expect(steps).toContain(name);
  return steps.indexOf(name) + 1;
}

/** Which file step of a restore of `source` is its copy, counted from 1. */
const copyStepOf = (source: Rig): Promise<number> =>
  stepOf('copyTree', source, (r) => restore(r.deps, ID, r.kept));

/** Open the world of `backedUp` as it was before a restore: on its later data, not upgraded. */
async function expectLaterWorldOpens(r: Rig): Promise<void> {
  r.forget();
  await start(r, { access: 'open' }).opened;
  expect(r.listeners()).toBe(1);
  expect(r.calls('createDatabase')).toEqual([]);
  expect(r.calls('upgradeDatabase')).toEqual([]);
  expect(stateIn(r.dir)).toMatchObject({ name: 'A later name', module: NEW.sha256, ordinal: 7 });
  expect(readFileSync(join(r.dir, 'data', 'later-row'), 'utf8')).toBe('made since');
}

describe('restore, whose copy cannot be made', () => {
  it('[lpw-17.2] leaves the world as it was, and it opens', async () => {
    const r = await backedUp();
    const at = await copyStepOf(r);
    const before = ownEntries(r);
    const kept = snapshot(r.kept);
    r.cutAt(at, false);
    const message = await refusalOf(restore(r.deps, ID, r.kept));
    r.mend();
    expect(message).toContain('cut (test)');
    expect(message).toContain('were not changed');
    expect(ownEntries(r)).toEqual(before);
    expect(existsSync(join(r.dir, 'data.restoring'))).toBe(false);
    expect(snapshot(r.kept)).toEqual(kept);
    expect(r.portsHeld()).toBe(0);
    await expectLaterWorldOpens(r);
  });

  it('[lpw-17.2] leaves a part copy at most, which the next start removes', async () => {
    const r = await backedUp();
    const at = await copyStepOf(r);
    const before = ownEntries(r);
    r.cutAt(at, true);
    await refusalOf(restore(r.deps, ID, r.kept));
    r.mend();
    expect(ownEntries(r)).toEqual(before);
    expect(existsSync(join(r.dir, 'data.restoring'))).toBe(true);
    expect(r.portsHeld()).toBe(0);
    await expectLaterWorldOpens(r);
    expect(existsSync(join(r.dir, 'data.restoring'))).toBe(false);
  });

  it.each([
    { label: 'a new directory', into: elsewhere },
    {
      label: 'a directory a cut restore left with no state',
      into: (played: Rig): Rig => {
        rmSync(join(played.dir, 'state.json'));
        return played;
      },
    },
  ])('[lpw-17.2] into $label, does not say a world was left as it was', async ({ into }) => {
    const r = into(await backedUp());
    const at = await copyStepOf(r);
    r.cutAt(at, false);
    const message = await refusalOf(restore(r.deps, ID, r.kept));
    expect(message).toContain('cut (test)');
    expect(message).not.toContain('were not changed');
    expect(r.portsHeld()).toBe(0);
  });

  it('[lpw-17.2] puts back the data that a restore cut between its renames set aside', async () => {
    const r = await backedUp();
    const data = join(r.dir, 'data');
    const later = tree(data);
    const kept = snapshot(r.kept);
    const aside = await stepOf('rename', r, (copy) => restore(copy.deps, ID, copy.kept));
    r.cutAt(aside + 1, true);
    await refusalOf(restore(r.deps, ID, r.kept));
    r.mend();
    expect(existsSync(data)).toBe(false);
    expect(tree(join(r.dir, 'data.failed'))).toEqual(later);
    expect(existsSync(join(r.dir, 'state.json'))).toBe(false);

    const copyTree: WorldFiles['copyTree'] = async () => {
      throw new Error('disk full (test)');
    };
    const files = { ...r.deps.prepare.files, copyTree };
    const deps = { ...r.deps, prepare: { ...r.deps.prepare, files } };
    const message = await refusalOf(restore(deps, ID, r.kept));
    expect(message).toContain('disk full (test)');
    expect(message).not.toContain('were not changed');
    expect(existsSync(data), 'the data is in place').toBe(true);
    expect(tree(data)).toEqual(later);
    expect(existsSync(join(r.dir, 'state.json'))).toBe(false);
    expect(snapshot(r.kept)).toEqual(kept);
    expect(r.portsHeld()).toBe(0);
  });

  it('[lpw-17.2] leaves what an upgrade set aside out of place beside a state', async () => {
    const r = await backedUp();
    const [data, state] = [join(r.dir, 'data'), join(r.dir, 'state.json')];
    renameSync(data, join(r.dir, 'data.failed'));
    editJson(state, { module: OLD.sha256, ordinal: OLD.ordinal, upgrading: NEW.sha256 });
    const before = readFileSync(state, 'utf8');
    const deps = withFiles(r, {
      copyTree: async () => {
        throw new Error('disk full (test)');
      },
    });
    const message = await refusalOf(restore(deps, ID, r.kept));
    expect(message).toContain('the backup could not be copied (disk full (test))');
    expect(message).toContain("; the world's data and state were not changed");
    expect(r.calls('rename')).toEqual([]);
    expect(existsSync(data)).toBe(false);
    expect(readFileSync(state, 'utf8')).toBe(before);
    expect(r.portsHeld()).toBe(0);
  });

  it.each([
    'data.restoring',
    'data.failed',
  ])('[lpw-17.2] a leftover %s that cannot be removed is not told as a failed copy', async (name) => {
    const r = await backedUp();
    const leftover = join(r.dir, name);
    mkdirSync(leftover);
    const { files } = r.deps.prepare;
    const deps = withFiles(r, {
      removeTree: async (path) => {
        if (path === leftover) throw new Error('resource busy (test)');
        await files.removeTree(path);
      },
    });
    expect(await refusalOf(restore(deps, ID, r.kept))).toBe('resource busy (test)');
    expect(r.calls('copyTree')).toEqual([]);
    expect(r.portsHeld()).toBe(0);
  });
});

describe('restore, cut at every step', () => {
  it.each([
    { label: 'over the world, going on after the step', fresh: false, dead: false, least: 7 },
    { label: 'over the world, dying at the step', fresh: false, dead: true, least: 7 },
    { label: 'into a new directory, going on after the step', fresh: true, dead: false, least: 6 },
    { label: 'into a new directory, dying at the step', fresh: true, dead: true, least: 6 },
  ])('[lpw-17.2] $label: no start opens part of it, and a second one ends it', async ({
    fresh,
    dead,
    least,
  }) => {
    const played = await backedUp();
    const source = fresh ? elsewhere(played) : played;
    const whole = copyOf(source);
    await restore(whole.deps, ID, whole.kept);
    const end = endOf(whole);

    let at = 1;
    for (; at <= 40; at += 1) {
      const r = copyOf(source);
      const before = ownEntries(r);
      const kept = snapshot(r.kept);
      r.cutAt(at, dead);
      const failure = await failureOf(restore(r.deps, ID, r.kept));
      if (!r.wasCut()) {
        expect(failure).toBeUndefined();
        break;
      }
      r.mend();
      const where = `step ${at}`;
      expect(r.portsHeld(), where).toBe(0);
      expect(snapshot(r.kept), where).toEqual(kept);
      if (failure === undefined) expect(endOf(r), where).toEqual(end);
      if (!existsSync(join(r.dir, 'state.json'))) {
        // Nothing is started, and every file of the cut restore stays where it is.
        expect(await refusedServe(r, { access: 'open' }), where).toContain('state.json');
      } else if (!isDeepStrictEqual(ownEntries(r), before)) {
        // A state is there beside the data it describes: the world is as it was, or it is the
        // backup's.
        expect(tree(join(r.dir, 'data')), where).toEqual(tree(join(r.kept, 'data')));
        expect(keptOf(stateIn(r.dir)), where).toEqual(end.state);
      }
      await restore(r.deps, ID, r.kept);
      expect(endOf(r), where).toEqual(end);
      expect(snapshot(r.kept), where).toEqual(kept);
    }
    expect(at).toBeGreaterThan(least);
    expect(at).toBeLessThanOrEqual(40);
  }, 60_000);
});
