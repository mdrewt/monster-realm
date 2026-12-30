// The worlds this shell lists: their files, the owner token, the steps of a creation, an upgrade
// and a restore, the admission of the shell's own player, and the removal of a world.
import { execFileSync, spawn } from 'node:child_process';
import { createHash, generateKeyPairSync, type KeyObject, sign } from 'node:crypto';
import { once } from 'node:events';
import {
  appendFileSync,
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
import * as net from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CHROMIUM_RESTRICTED, WorldRefusal } from './host';
import type { Endpoint } from './hostGate';
import { type OwnerSession, PublishRefusal } from './publish';
import { ensureWorldCert, type WorldCert, withWorldCert } from './worldCert';
import {
  type AccessRule,
  admitPlayer,
  assertBuildHosts,
  CANNOT_OPEN,
  CopyRefusal,
  type CreateDeps,
  changeRule,
  chromiumRefusesPort,
  createWorldDirectory,
  type EmbeddedModule,
  embeddedModule,
  inTurn,
  type KeptFile,
  LISTED_OPEN_LIMIT_MS,
  listWorlds,
  nameWorld,
  newerRefusal,
  newerRefusalAt,
  nodeCreateDeps,
  nodeTokenDeps,
  nodeWorldFiles,
  type PrepareDeps,
  parseWorldState,
  putBack,
  readForUserAlone,
  readOwnerToken,
  recordAccess,
  recordTelemetry,
  removeWorld,
  ruleInForce,
  type TokenDeps,
  touchPlayed,
  WORLD_ID,
  type WorldFiles,
  type WorldPaths,
  type WorldState,
  withOwner,
  worldNameRefusal,
  worldSteps,
  writeForUserAlone,
  writeOwnerToken,
} from './worlds';

const FAULTS = vi.hoisted(() => ({
  /** The path a look at (`lstatSync`) fails, and the code it fails with. */
  lstat: undefined as { readonly path: string; readonly code: string } | undefined,
}));

/** The real file system, but for the one fault a test sets. */
vi.mock('node:fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs')>();
  const lstat = (...args: Parameters<typeof real.lstatSync>) => {
    const fault = FAULTS.lstat;
    if (fault !== undefined && args[0] === fault.path) {
      throw Object.assign(new Error(`${fault.code}: lstat '${fault.path}'`), { code: fault.code });
    }
    return real.lstatSync(...args);
  };
  return { ...real, lstatSync: lstat as typeof real.lstatSync };
});

const POSIX = process.platform !== 'win32';
const posixIt = it.skipIf(!POSIX);
const ID = '0123456789abcdef';
const OTHER_ID = 'fedcba9876543210';
const PORT = 23_456;
const INTERNAL_PORT = 40_123;
const NOW = 1_790_000_123_456;
const HOST_AT: Endpoint = { address: '127.0.0.1', port: INTERNAL_PORT };
const REASON = 'the host answered 530: only the owner may do this';

const cleanups: (() => void | Promise<void>)[] = [];

afterEach(async () => {
  FAULTS.lstat = undefined;
  vi.unstubAllEnvs();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function temporaryDirectory(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'mr-worlds-')));
  cleanups.push(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

// --- tokens and modules -----------------------------------------------------------------------

const base64url = (value: object): string =>
  Buffer.from(JSON.stringify(value)).toString('base64url');

function mint(key: KeyObject, identity: string): string {
  const signed = `${base64url({ typ: 'JWT', alg: 'ES256' })}.${base64url({
    hex_identity: identity,
    sub: identity.slice(0, 8),
    iss: 'localhost',
    aud: ['spacetimedb'],
    iat: Math.floor(NOW / 1000),
  })}`;
  const signature = sign('sha256', Buffer.from(signed), { key, dsaEncoding: 'ieee-p1363' });
  return `${signed}.${signature.toString('base64url')}`;
}

const worldKey = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const otherKey = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const PEM = worldKey.publicKey.export({ type: 'spki', format: 'pem' }).toString();
const OWNER = '11'.repeat(32);
const PLAYER = '22'.repeat(32);
const SECOND_PLAYER = '33'.repeat(32);
/** The token on file in a world that was created earlier. */
const OWNER_TOKEN = mint(worldKey.privateKey, OWNER);
/** The token a session's first request got. */
const MINTED_TOKEN = mint(worldKey.privateKey, '44'.repeat(32));
const PLAYER_TOKEN = mint(worldKey.privateKey, PLAYER);
const SECOND_TOKEN = mint(worldKey.privateKey, SECOND_PLAYER);
const FOREIGN_TOKEN = mint(otherKey.privateKey, PLAYER);

const SECRETS = [OWNER_TOKEN, MINTED_TOKEN, PLAYER_TOKEN, SECOND_TOKEN, FOREIGN_TOKEN].flatMap(
  (token) => [token, token.split('.')[2]],
);

function expectNoSecret(text: string): void {
  expect(SECRETS.filter((secret) => text.includes(secret))).toEqual([]);
}

const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

function moduleOf(text: string, ordinal: number): EmbeddedModule {
  const bytes = Buffer.from(text);
  return { sha256: sha256(bytes), ordinal, bytes: () => bytes };
}

const OLD = moduleOf('the old module', 6);
const NEW = moduleOf('the new module', 7);

/** JSON values that are no release ordinal: only a safe integer of at least 1 is one. */
const BAD_ORDINALS = [
  { label: 'zero', json: '0' },
  { label: 'a negative number', json: '-1' },
  { label: 'a fraction', json: '1.5' },
  { label: 'a number past the safe integers', json: '9007199254740992' },
  { label: 'a number past every double', json: '1e999' },
  { label: 'text', json: '"3"' },
  { label: 'null', json: 'null' },
  { label: 'a boolean', json: 'true' },
];

// --- files ------------------------------------------------------------------------------------

/** Every entry under `root` with its content, so two trees compare byte for byte. */
function tree(root: string): Record<string, string> {
  const found: Record<string, string> = {};
  const walk = (path: string, name: string): void => {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) found[name] = `link ${readlinkSync(path)}`;
    else if (stat.isDirectory()) {
      found[name] = 'directory';
      for (const entry of readdirSync(path).sort()) walk(join(path, entry), `${name}/${entry}`);
    } else found[name] = `file ${readFileSync(path).toString('base64')}`;
  };
  walk(root, '.');
  return found;
}

function expectNoSecretUnder(root: string): void {
  for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) expectNoSecret(readFileSync(join(entry.parentPath, entry.name), 'latin1'));
  }
}

const modeOf = (path: string): number => statSync(path).mode & 0o777;

interface Fixture {
  readonly paths: WorldPaths;
  readonly id: string;
  readonly dir: string;
  readonly data: string;
  readonly backup: string;
}

function fixtureAt(paths: WorldPaths, id: string): Fixture {
  const dir = join(paths.worlds, id);
  return { paths, id, dir, data: join(dir, 'data'), backup: join(paths.backups, id) };
}

/** Roots under a new directory; not made yet. */
function newPaths(): WorldPaths {
  const root = temporaryDirectory();
  return { worlds: join(root, 'worlds'), backups: join(root, 'world-backups') };
}

/** A created world with data whose module is `state.module`, its keys and its owner token. */
function makeWorld(
  state: Partial<WorldState> = {},
  paths: WorldPaths = newPaths(),
  id: string = ID,
): Fixture {
  const world = fixtureAt(paths, id);
  const whole: WorldState = { name: 'My world', module: OLD.sha256, lastPlayed: 1_000, ...state };
  mkdirSync(paths.backups, { recursive: true });
  mkdirSync(join(world.data, 'replicas', '1'), { recursive: true });
  mkdirSync(join(world.data, 'replicas', 'empty'));
  mkdirSync(join(world.dir, 'keys'));
  writeFileSync(join(world.dir, 'world.json'), JSON.stringify({ db: `world-${id}`, port: PORT }));
  writeFileSync(join(world.dir, 'state.json'), JSON.stringify(whole));
  writeFileSync(join(world.dir, 'keys', 'id_ecdsa.pub'), PEM);
  writeFileSync(join(world.dir, 'owner-token'), OWNER_TOKEN, { mode: 0o600 });
  writeFileSync(join(world.data, 'program-bytes'), whole.module ?? '');
  writeFileSync(join(world.data, 'replicas', '1', 'log'), Buffer.from([0, 255, 13, 10, 128]));
  return world;
}

function makeBackup(world: Fixture, text = 'the last backup'): void {
  mkdirSync(world.backup, { recursive: true });
  writeFileSync(join(world.backup, 'last-backup'), text);
}

const stateOf = (world: Fixture): WorldState =>
  JSON.parse(readFileSync(join(world.dir, 'state.json'), 'utf8')) as WorldState;

const programOf = (world: Fixture): string =>
  readFileSync(join(world.data, 'program-bytes'), 'utf8');

// --- the host, its owner session and an open --------------------------------------------------

type CallName =
  | 'createDatabase'
  | 'upgradeDatabase'
  | 'syncContent'
  | 'setAccess'
  | 'ruleInForce'
  | 'nameWorld';

interface Call {
  readonly name: CallName;
  readonly db: string;
  readonly token: string;
  readonly wasm?: string;
  readonly rule?: AccessRule;
  readonly admit?: readonly string[];
  readonly names?: readonly string[];
}

interface FakeHost {
  readonly calls: Call[];
  readonly opened: { readonly host: Endpoint; readonly pem: string }[];
  readonly session: PrepareDeps['session'];
  closed(): number;
}

/** A host whose publishes write the module's hash into the world's data, as the real one does. */
function fakeHost(
  world: Fixture,
  options: {
    readonly refuse?: CallName;
    /** This call does not settle until the session is closed. */
    readonly hang?: CallName;
    /** Sees each call before it takes effect. */
    readonly onCall?: (call: Call) => void;
    /** The rule the host says it holds, whatever it was told. */
    readonly holds?: AccessRule | 'allowlist';
  } = {},
): FakeHost {
  const calls: Call[] = [];
  let held: AccessRule = 'open';
  const opened: { host: Endpoint; pem: string }[] = [];
  let closed = 0;
  let endHang: () => void = () => undefined;
  const answer = async (call: Call, effect: () => void = () => undefined): Promise<void> => {
    calls.push(call);
    options.onCall?.(call);
    if (options.hang === call.name) {
      await new Promise<void>((_, reject) => {
        endHang = () => reject(new PublishRefusal('the connection was closed'));
      });
    }
    effect();
    if (options.refuse === call.name) throw new PublishRefusal(REASON);
  };
  const publish = (wasm: Uint8Array) => (): void => {
    writeFileSync(join(world.data, 'program-bytes'), sha256(wasm));
  };
  const text = (wasm: Uint8Array): string => Buffer.from(wasm).toString('utf8');
  const session: OwnerSession = {
    minted: { identity: '44'.repeat(32), token: MINTED_TOKEN },
    createDatabase: (db, token, wasm) =>
      answer({ name: 'createDatabase', db, token, wasm: text(wasm) }, publish(wasm)),
    upgradeDatabase: (db, token, wasm) =>
      answer({ name: 'upgradeDatabase', db, token, wasm: text(wasm) }, publish(wasm)),
    syncContent: (db, token) => answer({ name: 'syncContent', db, token }),
    setAccess: (db, token, rule, admit) =>
      answer({ name: 'setAccess', db, token, rule, admit }, () => {
        held = rule;
      }),
    ruleInForce: async (db, token) => {
      await answer({ name: 'ruleInForce', db, token });
      return options.holds ?? held;
    },
    holdsAdmission: async () => false,
    liveIdentities: async () => [],
    checkAccountFor: async () => false,
    nameWorld: (db, token, names) => answer({ name: 'nameWorld', db, token, names }),
    close: () => {
      closed += 1;
      endHang();
    },
  };
  return {
    calls,
    opened,
    session: async (host, pem) => {
      opened.push({ host, pem });
      return session;
    },
    closed: () => closed,
  };
}

const TOKENS: TokenDeps = POSIX
  ? {
      platform: process.platform,
      run: () => {
        throw new Error('no command is needed here');
      },
    }
  : nodeTokenDeps();

function prepareDeps(
  embedded: EmbeddedModule,
  host: Pick<FakeHost, 'session'>,
  files: WorldFiles = nodeWorldFiles(),
): PrepareDeps {
  return {
    files,
    tokens: TOKENS,
    module: () => embedded,
    nowMs: () => NOW,
    session: host.session,
  };
}

/** What starting a host does to the world's directory: keys if there are none, and writes. */
function startHost(world: Fixture): void {
  mkdirSync(world.data, { recursive: true });
  appendFileSync(join(world.data, 'host.log'), 'started\n');
  const keys = join(world.dir, 'keys');
  if (existsSync(keys)) return;
  mkdirSync(keys);
  writeFileSync(join(keys, 'id_ecdsa.pub'), PEM);
}

/** Open `world` the way `openWorld` runs its steps. */
async function open(world: Fixture, deps: PrepareDeps): Promise<void> {
  const steps = worldSteps(world.paths, world.id, deps);
  await steps.beforeHost?.();
  startHost(world);
  await steps.withHost?.(HOST_AT);
}

const openClean = (world: Fixture, embedded: EmbeddedModule): Promise<void> =>
  open(world, prepareDeps(embedded, fakeHost(world)));

const beforeHost = async (world: Fixture, deps: PrepareDeps): Promise<void> => {
  await worldSteps(world.paths, world.id, deps).beforeHost?.();
};

const failureOf = (work: Promise<unknown>): Promise<unknown> =>
  work.then(
    () => undefined,
    (error: unknown) => error,
  );

/** The message of the `WorldRefusal` that `work` rejects with; it holds no token. */
async function refusalOf(work: Promise<unknown>): Promise<string> {
  const failure = await failureOf(work);
  expect(failure).toBeInstanceOf(WorldRefusal);
  const { message } = failure as WorldRefusal;
  expect(message).not.toBe('');
  expectNoSecret(message);
  return message;
}

/** The same for a call that throws. */
function thrownRefusal(work: () => unknown): string {
  let failure: unknown;
  try {
    work();
  } catch (error) {
    failure = error;
  }
  expect(failure).toBeInstanceOf(WorldRefusal);
  const { message } = failure as WorldRefusal;
  expect(message).not.toBe('');
  expectNoSecret(message);
  return message;
}

/** A world whose upgrade to `NEW` was refused at `sync_content`, and its data before that. */
async function refusedUpgrade(
  state: Partial<WorldState> = {},
): Promise<{ world: Fixture; before: Record<string, string> }> {
  const world = makeWorld(state);
  const before = tree(world.data);
  await refusalOf(open(world, prepareDeps(NEW, fakeHost(world, { refuse: 'syncContent' }))));
  return { world, before };
}

// --- names, ports, state ----------------------------------------------------------------------

describe('worldNameRefusal', () => {
  it.each([
    { label: 'one character', name: 'a' },
    { label: '40 characters', name: 'a'.repeat(40) },
    { label: '40 characters between spaces', name: `  ${'a'.repeat(40)}  ` },
    { label: 'letters beyond ASCII and spaces', name: `Zo${String.fromCharCode(0xeb)} & co` },
    { label: 'a heart with its variation selector', name: String.fromCharCode(0x2764, 0xfe0f) },
    { label: 'a letter with a combining accent', name: `e${String.fromCharCode(0x301)}` },
    { label: 'a Hangul syllable', name: String.fromCharCode(0xac00) },
    { label: 'a blank letter between two letters', name: `a${String.fromCharCode(0x3164)}b` },
    { label: 'a whole surrogate pair', name: String.fromCodePoint(0x1f30d) },
  ])('[lpw-13.1] accepts $label', ({ name }) => {
    expect(worldNameRefusal(name)).toBeUndefined();
  });

  it.each([
    { label: 'an empty name', name: '' },
    { label: 'whitespace only', name: '   ' },
    { label: '41 characters', name: 'a'.repeat(41) },
    { label: 'a control character', name: `a${String.fromCharCode(7)}b` },
    { label: 'a line break', name: 'a\nb' },
    { label: 'a C1 control character', name: `a${String.fromCharCode(0x85)}b` },
    { label: 'a bidi override', name: `a${String.fromCharCode(0x202e)}b` },
    { label: 'a zero-width space', name: `a${String.fromCharCode(0x200b)}b` },
    { label: 'a line separator', name: `a${String.fromCharCode(0x2028)}b` },
    { label: 'a paragraph separator', name: `a${String.fromCharCode(0x2029)}b` },
    { label: 'a number', name: 7 },
    { label: 'null', name: null },
    { label: 'undefined', name: undefined },
    { label: 'an array', name: ['a'] },
  ])('[lpw-13.1] says why $label is no name', ({ name }) => {
    expect(worldNameRefusal(name)).toEqual(expect.stringMatching(/./));
  });

  it.each([
    { label: 'the first half of a surrogate pair', codes: [0x61, 0xd800] },
    { label: 'the second half of a surrogate pair', codes: [0xdc00, 0x61] },
    { label: 'only U+115F', codes: [0x115f] },
    { label: 'only U+1160', codes: [0x1160] },
    { label: 'only U+3164', codes: [0x3164] },
    { label: 'only U+FFA0', codes: [0xffa0] },
    { label: 'only U+2800', codes: [0x2800] },
    { label: 'only a combining accent', codes: [0x301] },
    { label: 'only a variation selector', codes: [0xfe0f] },
    { label: 'only a grapheme joiner', codes: [0x34f] },
    { label: 'only two blank letters around a space', codes: [0x3164, 0x20, 0x3164] },
  ])('[lpw-13.1] refuses a name holding $label as one that cannot be shown', ({ codes }) => {
    const refusal = worldNameRefusal(String.fromCharCode(...codes));
    expect(refusal).toBe("a world's name may hold only characters that can be shown");
  });
});

describe('chromiumRefusesPort', () => {
  it.each([
    1719, 1720, 1723, 2049, 3659, 4045, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6697,
    10_080,
  ])('[lpw-13.1] port %i is refused', (port) => {
    expect(chromiumRefusesPort(port)).toBe(true);
  });

  it.each([
    2048, 2050, 5059, 5062, 5999, 6001, 6664, 6670, 6698, 8080, 10_079, 10_081, 20_000, 32_767,
  ])('[lpw-13.1] port %i is allowed', (port) => {
    expect(chromiumRefusesPort(port)).toBe(false);
  });
});

describe('parseWorldState', () => {
  const HASH = 'a0'.repeat(32);
  const LEAST = { name: 'My world', module: null, lastPlayed: null };

  it.each([
    { label: 'a new world', state: LEAST },
    { label: 'a played world', state: { name: 'w', module: HASH, lastPlayed: 5 } },
    { label: 'time zero', state: { ...LEAST, lastPlayed: 0 } },
    { label: 'the largest time', state: { ...LEAST, lastPlayed: Number.MAX_SAFE_INTEGER } },
    { label: 'an upgrade under way', state: { ...LEAST, module: HASH, upgrading: HASH } },
    { label: 'a player', state: { ...LEAST, player: HASH } },
    { label: 'every key', state: { ...LEAST, module: HASH, upgrading: HASH, player: HASH } },
    {
      label: 'an upgrade under way from a recorded release',
      state: { ...LEAST, module: HASH, ordinal: 3, upgrading: HASH },
    },
  ])('[lpw-13.3] reads $label', ({ state }) => {
    expect(parseWorldState(JSON.stringify(state))).toEqual(state);
  });

  it.each([
    { label: 'no name', state: { module: null, lastPlayed: null } },
    { label: 'no module', state: { name: 'w', lastPlayed: null } },
    { label: 'no lastPlayed', state: { name: 'w', module: null } },
    { label: 'an extra key', state: { ...LEAST, token: 'x' } },
    {
      label: 'an extra key beside an ordinal',
      state: { ...LEAST, module: HASH, ordinal: 3, token: 'x' },
    },
    { label: 'a numeric name', state: { ...LEAST, name: 7 } },
    { label: 'a refused name', state: { ...LEAST, name: 'a'.repeat(41) } },
    { label: 'a numeric module', state: { ...LEAST, module: 7 } },
    { label: 'a module of 63 digits', state: { ...LEAST, module: HASH.slice(1) } },
    { label: 'a module of 65 digits', state: { ...LEAST, module: `${HASH}0` } },
    { label: 'an uppercase module', state: { ...LEAST, module: HASH.toUpperCase() } },
    { label: 'a negative time', state: { ...LEAST, lastPlayed: -1 } },
    { label: 'a fractional time', state: { ...LEAST, lastPlayed: 1.5 } },
    { label: 'a time past the safe integers', state: { ...LEAST, lastPlayed: 2 ** 53 } },
    { label: 'a time as text', state: { ...LEAST, lastPlayed: '5' } },
    { label: 'a null upgrading', state: { ...LEAST, upgrading: null } },
    { label: 'an uppercase upgrading', state: { ...LEAST, upgrading: HASH.toUpperCase() } },
    { label: 'a null player', state: { ...LEAST, player: null } },
    { label: 'a player of 63 digits', state: { ...LEAST, player: HASH.slice(1) } },
    { label: 'an array', state: [] },
    { label: 'null', state: null },
  ])('[lpw-13.3] refuses $label', ({ state }) => {
    expect(parseWorldState(JSON.stringify(state))).toBeUndefined();
  });

  it.each(['', '{', 'My world'])('[lpw-13.3] refuses the text %j', (text) => {
    expect(parseWorldState(text)).toBeUndefined();
  });

  it.each(['open', 'password'])('[lpw-14.8] reads the choice %s', (access) => {
    expect(parseWorldState(JSON.stringify({ ...LEAST, access }))).toEqual({ ...LEAST, access });
  });

  it.each(['allowlist', 'Open', '', null, 1])('[lpw-14.8] refuses the choice %j', (access) => {
    expect(parseWorldState(JSON.stringify({ ...LEAST, access }))).toBeUndefined();
  });

  it('[lpw-16.3] reads a state with no telemetry as one with none', () => {
    expect(parseWorldState(JSON.stringify(LEAST))).toStrictEqual(LEAST);
  });

  it('[lpw-16.3] reads telemetry on', () => {
    const state = { ...LEAST, telemetry: 'on' };
    expect(parseWorldState(JSON.stringify(state))).toStrictEqual(state);
  });

  it.each([
    { label: 'the text off', telemetry: 'off' },
    { label: 'upper case', telemetry: 'ON' },
    { label: 'a trailing space', telemetry: 'on ' },
    { label: 'empty text', telemetry: '' },
    { label: 'true', telemetry: true },
    { label: 'false', telemetry: false },
    { label: 'a number', telemetry: 1 },
    { label: 'null', telemetry: null },
    { label: 'a list', telemetry: ['on'] },
    { label: 'an object', telemetry: { on: 1 } },
  ])('[lpw-16.3] refuses a state whose telemetry is $label', ({ telemetry }) => {
    expect(parseWorldState(JSON.stringify({ ...LEAST, telemetry }))).toBeUndefined();
  });

  it.each([
    1,
    Number.MAX_SAFE_INTEGER,
  ])('[wr261225-a.2] reads the release ordinal %i', (ordinal) => {
    const state = { ...LEAST, module: HASH, ordinal };
    expect(parseWorldState(JSON.stringify(state))).toStrictEqual(state);
  });

  it.each(BAD_ORDINALS)('[wr261225-a.2] refuses a release ordinal that is $label', ({ json }) => {
    const text = `{"name":"w","module":"${HASH}","lastPlayed":null,"ordinal":${json}}`;
    expect(parseWorldState(text)).toBeUndefined();
  });

  it('[wr261225-a.3] reads a state with no release ordinal as one with none', () => {
    const state = { ...LEAST, module: HASH };
    expect(parseWorldState(JSON.stringify(state))).toStrictEqual(state);
  });
});

// --- making a world's directory ---------------------------------------------------------------

describe('createWorldDirectory', () => {
  const deps = (over: Partial<CreateDeps> = {}): CreateDeps => ({
    randomId: () => ID,
    randomPort: () => PORT,
    portFree: async () => true,
    internalPort: async () => INTERNAL_PORT,
    ...over,
  });
  /** Draws `ports` in turn, then the last one for ever. */
  const drawing = (...ports: number[]): (() => number) => {
    let next = 0;
    return () => ports[Math.min(next++, ports.length - 1)];
  };
  const madeIn = (paths: WorldPaths): string[] =>
    existsSync(paths.worlds) ? readdirSync(paths.worlds) : [];
  const portOf = (paths: WorldPaths, id = ID): unknown =>
    (JSON.parse(readFileSync(join(paths.worlds, id, 'world.json'), 'utf8')) as { port: unknown })
      .port;

  it('[lpw-13.1] makes the directory with the world file and the state of a new world', async () => {
    const paths = newPaths();
    await expect(createWorldDirectory(paths, '  My world ', deps())).resolves.toBe(ID);
    const world = fixtureAt(paths, ID);
    expect(readdirSync(world.dir).sort()).toEqual(['state.json', 'world.json']);
    expect(JSON.parse(readFileSync(join(world.dir, 'world.json'), 'utf8'))).toEqual({
      db: `world-${ID}`,
      port: PORT,
      internalPort: INTERNAL_PORT,
    });
    expect(stateOf(world)).toEqual({ name: 'My world', module: null, lastPlayed: null });
  });

  it('[lpw-16.3] makes a world with telemetry off, beside one that has it on', async () => {
    const paths = newPaths();
    const other = makeWorld({ telemetry: 'on' }, paths, OTHER_ID);
    await createWorldDirectory(paths, 'My world', deps({ randomPort: () => 23_457 }));
    expect(stateOf(fixtureAt(paths, ID))).not.toHaveProperty('telemetry');
    expect(stateOf(other).telemetry).toBe('on');
  });

  it("[lpw-50.1] asks for an internal port that is not the world's own", async () => {
    const internalPort = vi.fn(async (_except: readonly number[]) => INTERNAL_PORT);
    await createWorldDirectory(newPaths(), 'My world', deps({ internalPort }));
    expect(internalPort.mock.calls).toEqual([[[PORT]]]);
  });

  it('[lpw-50.1] refuses, leaving no directory, when no internal port is to be had', async () => {
    const paths = newPaths();
    const internalPort = async (): Promise<number> => {
      throw new Error('listen EMFILE (test)');
    };
    await refusalOf(createWorldDirectory(paths, 'My world', deps({ internalPort })));
    expect(madeIn(paths)).toEqual([]);
  });

  it('[lpw-50.1] nodeCreateDeps gives a free internal port other than the ones ruled out', async () => {
    const { internalPort, portFree } = nodeCreateDeps();
    // Every listed port is ruled out, so one given all the same shows whichever is drawn.
    const ruledOut = [...CHROMIUM_RESTRICTED];
    const port = await internalPort(ruledOut);
    expect(ruledOut).not.toContain(port);
    expect(await portFree(port)).toBe(true);
  });

  posixIt('[lpw-13.1] makes the directory and both roots for the user alone', async () => {
    const paths = newPaths();
    await createWorldDirectory(paths, 'My world', deps());
    expect([paths.worlds, paths.backups, join(paths.worlds, ID)].map(modeOf)).toEqual([
      0o700, 0o700, 0o700,
    ]);
  });

  it('[lpw-13.1] draws the port from 20000 to 32767', async () => {
    const randomPort = vi.fn(() => PORT);
    await createWorldDirectory(newPaths(), 'My world', deps({ randomPort }));
    expect(randomPort.mock.calls).toEqual([[20_000, 32_767]]);
  });

  it('[lpw-13.1] draws again when Chromium refuses the port', async () => {
    const paths = newPaths();
    await createWorldDirectory(paths, 'My world', deps({ randomPort: drawing(6000, PORT) }));
    expect(portOf(paths)).toBe(PORT);
  });

  it('[lpw-13.1] draws again when another listed world has the port', async () => {
    const paths = newPaths();
    makeWorld({}, paths, OTHER_ID);
    await createWorldDirectory(paths, 'My world', deps({ randomPort: drawing(PORT, 23_457) }));
    expect(portOf(paths)).toBe(23_457);
  });

  it('[lpw-13.1] draws again when the port is taken now', async () => {
    const paths = newPaths();
    const portFree = async (port: number): Promise<boolean> => port !== PORT;
    await createWorldDirectory(
      paths,
      'My world',
      deps({ randomPort: drawing(PORT, 23_457), portFree }),
    );
    expect(portOf(paths)).toBe(23_457);
  });

  it('[lpw-13.1] uses the 64th draw', async () => {
    const paths = newPaths();
    const randomPort = drawing(...Array<number>(63).fill(6000), PORT);
    await createWorldDirectory(paths, 'My world', deps({ randomPort }));
    expect(portOf(paths)).toBe(PORT);
  });

  it('[lpw-13.1] refuses after 64 draws and leaves no directory', async () => {
    const paths = newPaths();
    const randomPort = vi.fn(() => PORT);
    await refusalOf(
      createWorldDirectory(paths, 'My world', deps({ randomPort, portFree: async () => false })),
    );
    expect(randomPort).toHaveBeenCalledTimes(64);
    expect(madeIn(paths)).toEqual([]);
  });

  it.each([
    '',
    '  ',
    'a'.repeat(41),
    'a\nb',
  ])('[lpw-13.1] refuses the name %j and leaves no directory', async (name) => {
    const paths = newPaths();
    await refusalOf(createWorldDirectory(paths, name, deps()));
    expect(madeIn(paths)).toEqual([]);
  });

  it.each([
    '',
    '..',
    '../escape',
    ID.toUpperCase(),
    ID.slice(1),
    `${ID}0`,
  ])('[lpw-13.1] refuses the drawn id %j and leaves no directory', async (id) => {
    const paths = newPaths();
    await refusalOf(createWorldDirectory(paths, 'My world', deps({ randomId: () => id })));
    expect(madeIn(paths)).toEqual([]);
    expect(existsSync(join(paths.worlds, '..', 'escape'))).toBe(false);
  });

  it('[lpw-13.1] refuses an id a world already has and leaves that world as it was', async () => {
    const world = makeWorld();
    const before = tree(world.dir);
    await refusalOf(
      createWorldDirectory(world.paths, 'Another', deps({ randomPort: () => 23_457 })),
    );
    expect(tree(world.dir)).toEqual(before);
  });

  it('[lpw-13.1] nodeCreateDeps draws world ids, a new one each time', () => {
    const { randomId } = nodeCreateDeps();
    const ids = [randomId(), randomId(), randomId()];
    expect(ids.filter((id) => !WORLD_ID.test(id))).toEqual([]);
    expect(new Set(ids).size).toBe(3);
  });

  it('[lpw-13.1] nodeCreateDeps draws whole ports inside the range', () => {
    const { randomPort } = nodeCreateDeps();
    const ports = Array.from({ length: 200 }, () => randomPort(20_000, 20_003));
    expect(
      ports.filter((port) => !Number.isInteger(port) || port < 20_000 || port > 20_003),
    ).toEqual([]);
  });

  it('[lpw-13.1] nodeCreateDeps says whether a loopback port can be bound', async () => {
    const { portFree } = nodeCreateDeps();
    const server = net.createServer();
    const { port } = await new Promise<net.AddressInfo>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve(server.address() as net.AddressInfo));
    });
    const whileHeld = await portFree(port);
    await new Promise((resolve) => {
      server.close(resolve);
    });
    expect(whileHeld).toBe(false);
    await expect(portFree(port)).resolves.toBe(true);
  });
});

// --- the owner token --------------------------------------------------------------------------

describe('the owner token file', () => {
  posixIt('[lpw-13.1] is written for the user alone, with no scratch file left', () => {
    const dir = temporaryDirectory();
    writeOwnerToken(dir, OWNER_TOKEN, TOKENS);
    expect(readdirSync(dir)).toEqual(['owner-token']);
    expect(modeOf(join(dir, 'owner-token'))).toBe(0o600);
    expect(readOwnerToken(dir, TOKENS)).toBe(OWNER_TOKEN);
  });

  it('[lpw-13.1] is never written over an existing one', () => {
    const dir = temporaryDirectory();
    writeFileSync(join(dir, 'owner-token'), OWNER_TOKEN, { mode: 0o600 });
    const before = tree(dir);
    let failure: unknown;
    try {
      writeOwnerToken(dir, MINTED_TOKEN, TOKENS);
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(Error);
    expectNoSecret((failure as Error).message);
    expect(tree(dir)).toEqual(before);
  });

  posixIt('[lpw-13.1] is never written through or over a link', () => {
    const dir = temporaryDirectory();
    const target = join(temporaryDirectory(), 'elsewhere');
    symlinkSync(target, join(dir, 'owner-token'));
    expect(() => writeOwnerToken(dir, OWNER_TOKEN, TOKENS)).toThrow(/./);
    expect(existsSync(target)).toBe(false);
    expect(lstatSync(join(dir, 'owner-token')).isSymbolicLink()).toBe(true);
  });

  it('[lpw-13.1] reads as undefined when there is none', () => {
    expect(readOwnerToken(temporaryDirectory(), TOKENS)).toBeUndefined();
  });

  posixIt('[lpw-13.1] is refused when it is a link to a good one', () => {
    const dir = temporaryDirectory();
    const elsewhere = temporaryDirectory();
    writeOwnerToken(elsewhere, OWNER_TOKEN, TOKENS);
    symlinkSync(join(elsewhere, 'owner-token'), join(dir, 'owner-token'));
    thrownRefusal(() => readOwnerToken(dir, TOKENS));
  });

  it('[lpw-13.1] is refused when it is a directory', () => {
    const dir = temporaryDirectory();
    mkdirSync(join(dir, 'owner-token'), { mode: 0o700 });
    thrownRefusal(() => readOwnerToken(dir, TOKENS));
  });

  posixIt.each([0o640, 0o620, 0o610, 0o604, 0o602, 0o601])(
    '[lpw-13.1] is refused with a group or other permission bit (mode %i)',
    (mode) => {
      const dir = temporaryDirectory();
      writeOwnerToken(dir, OWNER_TOKEN, TOKENS);
      chmodSync(join(dir, 'owner-token'), mode);
      thrownRefusal(() => readOwnerToken(dir, TOKENS));
    },
  );

  it.each([
    { label: 'plain words', text: 'hunter2 is the word' },
    { label: 'two segments', text: 'hunter2.payload' },
    { label: 'four segments', text: 'hunter2.a.b.c' },
    { label: 'an empty segment', text: 'hunter2..signature' },
    { label: 'nothing', text: '' },
  ])('[lpw-13.1] is refused, unquoted, when it holds $label', ({ text }) => {
    const dir = temporaryDirectory();
    writeFileSync(join(dir, 'owner-token'), text, { mode: 0o600 });
    expect(thrownRefusal(() => readOwnerToken(dir, TOKENS))).not.toContain('hunter2');
  });

  posixIt('[lpw-13.1] is refused as no plain file when it is a link to a good one', () => {
    const dir = temporaryDirectory();
    const elsewhere = temporaryDirectory();
    writeOwnerToken(elsewhere, OWNER_TOKEN, TOKENS);
    symlinkSync(join(elsewhere, 'owner-token'), join(dir, 'owner-token'));
    expect(thrownRefusal(() => readOwnerToken(dir, TOKENS))).toContain('it is not a plain file');
  });

  posixIt('[lpw-13.1] is refused while another user owns it', () => {
    const dir = temporaryDirectory();
    writeOwnerToken(dir, OWNER_TOKEN, TOKENS);
    const { uid } = statSync(join(dir, 'owner-token'));
    const getuid = vi.spyOn(process, 'getuid').mockReturnValue(uid + 1);
    try {
      expect(thrownRefusal(() => readOwnerToken(dir, TOKENS))).toContain(
        'another user owns the file',
      );
    } finally {
      getuid.mockRestore();
    }
    expect(readOwnerToken(dir, TOKENS)).toBe(OWNER_TOKEN);
  });

  it('[lpw-13.1] is read from a file of 8192 bytes and refused from a larger one', () => {
    const dir = temporaryDirectory();
    const file = join(dir, 'owner-token');
    writeFileSync(file, OWNER_TOKEN.padEnd(8192), { mode: 0o600 });
    expect(readOwnerToken(dir, TOKENS)).toBe(OWNER_TOKEN);
    writeFileSync(file, OWNER_TOKEN.padEnd(8193));
    expect(thrownRefusal(() => readOwnerToken(dir, TOKENS))).toContain('it is not a token');
  });

  it.each([
    'EACCES',
    'EIO',
    'ELOOP',
  ])('[lpw-18.1] is refused, not absent, when a look at it fails with %s', (code) => {
    const dir = temporaryDirectory();
    writeOwnerToken(dir, OWNER_TOKEN, TOKENS);
    FAULTS.lstat = { path: join(dir, 'owner-token'), code };
    const message = thrownRefusal(() => readOwnerToken(dir, TOKENS));
    expect(message.startsWith("the world's owner token cannot be used: ")).toBe(true);
    expect(message).not.toContain(dir);
    FAULTS.lstat = undefined;
    expect(readOwnerToken(dir, TOKENS)).toBe(OWNER_TOKEN);
  });

  it('[lpw-18.1] is absent when a look at it fails with ENOENT', () => {
    const dir = temporaryDirectory();
    writeOwnerToken(dir, OWNER_TOKEN, TOKENS);
    FAULTS.lstat = { path: join(dir, 'owner-token'), code: 'ENOENT' };
    expect(readOwnerToken(dir, TOKENS)).toBeUndefined();
  });
});

describe('the owner token file on Windows', () => {
  const SID = 'S-1-5-21-1111-2222-3333-1001';
  const WHOAMI = `"DESKTOP\\Smith, J","${SID}"\r\n`;

  interface Run {
    readonly program: string;
    readonly command: string;
    readonly args: readonly string[];
  }

  function windows(
    dir: string,
    answer: (program: string, args: readonly string[]) => string,
  ): {
    deps: TokenDeps;
    runs: Run[];
    atIcacls: { size: number; inDirectory: boolean; finalExists: boolean }[];
  } {
    vi.stubEnv('SystemRoot', 'D:\\WinRoot');
    vi.stubEnv('SYSTEMROOT', 'D:\\WinRoot');
    const runs: Run[] = [];
    const atIcacls: { size: number; inDirectory: boolean; finalExists: boolean }[] = [];
    const deps: TokenDeps = {
      platform: 'win32',
      run: (command, args) => {
        const program = (command.split(/[\\/]/).at(-1) ?? '').toLowerCase().replace(/\.exe$/, '');
        runs.push({ program, command, args: [...args] });
        if (program === 'icacls') {
          atIcacls.push({
            size: statSync(args[0]).size,
            inDirectory: dirname(args[0]) === dir && basename(args[0]) !== 'owner-token',
            finalExists: existsSync(join(dir, 'owner-token')),
          });
        }
        return answer(program, args);
      },
    };
    return { deps, runs, atIcacls };
  }

  const answers = (program: string): string => (program === 'whoami' ? WHOAMI : '');

  it('[lpw-13.1] is closed to others while it is still empty, then written', () => {
    const dir = temporaryDirectory();
    const { deps, atIcacls } = windows(dir, answers);
    writeOwnerToken(dir, OWNER_TOKEN, deps);
    const stillEmpty = { size: 0, inDirectory: true, finalExists: false };
    expect(atIcacls).toEqual([stillEmpty, stillEmpty]);
    expect(readdirSync(dir)).toEqual(['owner-token']);
    expect(readOwnerToken(dir, deps)).toBe(OWNER_TOKEN);
  });

  it("[lpw-13.1] grants the file to the user's SID alone", () => {
    const dir = temporaryDirectory();
    const { deps, runs } = windows(dir, answers);
    writeOwnerToken(dir, OWNER_TOKEN, deps);
    expect(runs.map(({ program }) => program)).toEqual(['whoami', 'icacls', 'icacls']);
    expect(runs[0].args).toEqual(['/user', '/fo', 'csv', '/nh']);
    expect(runs[1].args.slice(1)).toEqual(['/reset']);
    expect(runs[2].args.slice(1)).toEqual(['/inheritance:r', '/grant:r', `*${SID}:F`]);
    expect(runs[2].args[0]).toBe(runs[1].args[0]);
  });

  it('[lpw-13.1] runs every command from the System32 directory', () => {
    const dir = temporaryDirectory();
    const { deps, runs } = windows(dir, answers);
    writeOwnerToken(dir, OWNER_TOKEN, deps);
    expect(runs).toHaveLength(3);
    for (const { command } of runs) {
      expect(command).toMatch(/^D:\\WinRoot[\\/]System32[\\/](?:whoami|icacls)(?:\.exe)?$/i);
    }
  });

  it('[lpw-13.1] gives the token to no command', () => {
    const dir = temporaryDirectory();
    const { deps, runs } = windows(dir, answers);
    writeOwnerToken(dir, OWNER_TOKEN, deps);
    expect(runs).toHaveLength(3);
    expectNoSecret(JSON.stringify(runs));
  });

  it.each([
    ['whoami', '/user'],
    ['icacls', '/reset'],
    ['icacls', '/grant:r'],
  ])('[lpw-13.1] leaves no file when %s %s fails', (failing, flag) => {
    const dir = temporaryDirectory();
    const { deps } = windows(dir, (program, args) => {
      if (program === failing && args.includes(flag)) throw new Error('Access is denied.');
      return answers(program);
    });
    let failure: unknown;
    try {
      writeOwnerToken(dir, OWNER_TOKEN, deps);
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(Error);
    expectNoSecret((failure as Error).message);
    expect(readdirSync(dir)).toEqual([]);
  });

  it('[lpw-13.1] leaves no file when whoami names no SID', () => {
    const dir = temporaryDirectory();
    const { deps } = windows(dir, () => 'ERROR\r\n');
    expect(() => writeOwnerToken(dir, OWNER_TOKEN, deps)).toThrow(/./);
    expect(readdirSync(dir)).toEqual([]);
  });

  it('[lpw-13.1] is read without a check of the POSIX mode bits', () => {
    const dir = temporaryDirectory();
    writeFileSync(join(dir, 'owner-token'), OWNER_TOKEN);
    chmodSync(join(dir, 'owner-token'), 0o644);
    expect(readOwnerToken(dir, windows(dir, answers).deps)).toBe(OWNER_TOKEN);
  });
});

// --- the embedded module ----------------------------------------------------------------------

describe('embeddedModule', () => {
  const WASM = Buffer.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]);

  function moduleDirectory(description: string | undefined, wasm?: Uint8Array): string {
    const dir = temporaryDirectory();
    if (description !== undefined) writeFileSync(join(dir, 'module.json'), description);
    if (wasm !== undefined) writeFileSync(join(dir, 'module.wasm'), wasm);
    return dir;
  }

  it('[lpw-13.1] gives the bytes whose hash module.json names', () => {
    const description = JSON.stringify({ sha256: sha256(WASM), profile: 'world', ordinal: 1 });
    const embedded = embeddedModule(moduleDirectory(description, WASM));
    expect(embedded.sha256).toBe(sha256(WASM));
    expect(Buffer.from(embedded.bytes()).equals(WASM)).toBe(true);
  });

  it('[lpw-13.1] refuses bytes of another hash', () => {
    const description = JSON.stringify({ sha256: sha256(WASM), profile: 'world', ordinal: 1 });
    const embedded = embeddedModule(moduleDirectory(description, Buffer.from('other')));
    thrownRefusal(() => embedded.bytes());
  });

  it('[lpw-13.1] refuses a build that embeds none', () => {
    thrownRefusal(() => embeddedModule(moduleDirectory(undefined)));
    thrownRefusal(() => embeddedModule(join(temporaryDirectory(), 'absent')));
  });

  it('[lpw-13.1] refuses a description with no module beside it', () => {
    const description = JSON.stringify({ sha256: sha256(WASM), profile: 'world', ordinal: 1 });
    const embedded = embeddedModule(moduleDirectory(description));
    thrownRefusal(() => embedded.bytes());
  });

  it.each([
    { label: 'text that is not JSON', text: '{' },
    { label: 'null', text: 'null' },
    { label: 'no hash', text: '{"profile":"world","ordinal":1}' },
    { label: 'no profile', text: JSON.stringify({ sha256: sha256(WASM), ordinal: 1 }) },
    {
      label: 'a hash of 63 digits',
      text: JSON.stringify({ sha256: sha256(WASM).slice(1), profile: 'world', ordinal: 1 }),
    },
    { label: 'a numeric hash', text: '{"sha256":7,"profile":"world","ordinal":1}' },
    {
      label: 'a numeric profile',
      text: JSON.stringify({ sha256: sha256(WASM), profile: 7, ordinal: 1 }),
    },
  ])('[lpw-13.1] refuses a module.json holding $label', ({ text }) => {
    thrownRefusal(() => embeddedModule(moduleDirectory(text, WASM)));
  });

  it.each([
    1,
    Number.MAX_SAFE_INTEGER,
  ])('[wr261225-a.2] gives the release ordinal %i module.json names', (ordinal) => {
    const description = JSON.stringify({ sha256: sha256(WASM), profile: 'world', ordinal });
    expect(embeddedModule(moduleDirectory(description, WASM)).ordinal).toBe(ordinal);
  });

  it('[wr261225-a.2] refuses a module.json with no release ordinal', () => {
    const description = JSON.stringify({ sha256: sha256(WASM), profile: 'world' });
    thrownRefusal(() => embeddedModule(moduleDirectory(description, WASM)));
  });

  it.each(BAD_ORDINALS)('[wr261225-a.2] refuses a module.json whose release ordinal is $label', ({
    json,
  }) => {
    const description = `{"sha256":"${sha256(WASM)}","profile":"world","ordinal":${json}}`;
    thrownRefusal(() => embeddedModule(moduleDirectory(description, WASM)));
  });
});

// --- creation ---------------------------------------------------------------------------------

describe('the steps of a creation', () => {
  /** A directory just made by `createWorldDirectory`: no data, no keys, no token. */
  async function newWorld(): Promise<Fixture> {
    const paths = newPaths();
    const id = await createWorldDirectory(paths, 'My world', {
      randomId: () => ID,
      randomPort: () => PORT,
      portFree: async () => true,
      internalPort: async () => INTERNAL_PORT,
    });
    return fixtureAt(paths, id);
  }

  it("[lpw-13.1] publishes the embedded module and syncs its content with the session's token", async () => {
    const world = await newWorld();
    const host = fakeHost(world);
    await open(world, prepareDeps(NEW, host));
    const db = `world-${ID}`;
    expect(host.calls).toEqual([
      { name: 'createDatabase', db, token: MINTED_TOKEN, wasm: 'the new module' },
      { name: 'syncContent', db, token: MINTED_TOKEN },
    ]);
  });

  it("[lpw-13.1] opens one session, with the host and the text of the world's public key", async () => {
    const world = await newWorld();
    const host = fakeHost(world);
    await open(world, prepareDeps(NEW, host));
    expect(host.opened).toEqual([{ host: HOST_AT, pem: PEM }]);
  });

  it('[lpw-13.1] has the owner token on disk before the database is asked for', async () => {
    const world = await newWorld();
    const seen: (string | undefined)[] = [];
    const host = fakeHost(world, {
      onCall: () => {
        seen.push(readOwnerToken(world.dir, TOKENS));
      },
    });
    await open(world, prepareDeps(NEW, host));
    expect(seen).toEqual([MINTED_TOKEN, MINTED_TOKEN]);
  });

  it('[lpw-13.1] records the module only once the content is synced', async () => {
    const world = await newWorld();
    const seen: (string | null)[] = [];
    const host = fakeHost(world, {
      onCall: () => {
        seen.push(stateOf(world).module);
      },
    });
    await open(world, prepareDeps(NEW, host));
    expect(seen).toEqual([null, null]);
    expect(stateOf(world)).toEqual({
      name: 'My world',
      module: NEW.sha256,
      ordinal: NEW.ordinal,
      lastPlayed: null,
    });
  });

  it('[wr261225-a.2] records the module and its release ordinal in one write', async () => {
    const world = await newWorld();
    const { files, states } = recordedStates();
    await open(world, prepareDeps(NEW, fakeHost(world), files));
    expect(stateOf(world)).toEqual({
      name: 'My world',
      module: NEW.sha256,
      ordinal: NEW.ordinal,
      lastPlayed: null,
    });
    expect(states.at(-1)).toEqual(stateOf(world));
    expect(mispaired(states)).toEqual([]);
  });

  it('[lpw-13.1] uses the token on file, not a new one, when a creation is taken up again', async () => {
    const world = makeWorld({ module: null });
    const host = fakeHost(world);
    await open(world, prepareDeps(NEW, host));
    expect(host.calls.map(({ name, token }) => [name, token])).toEqual([
      ['createDatabase', OWNER_TOKEN],
      ['syncContent', OWNER_TOKEN],
    ]);
    expect(readOwnerToken(world.dir, TOKENS)).toBe(OWNER_TOKEN);
  });

  it('[lpw-13.1] removes the data of an unfinished creation before the host starts', async () => {
    const world = makeWorld({ module: null });
    await beforeHost(world, prepareDeps(NEW, fakeHost(world)));
    expect(readdirSync(world.dir).sort()).toEqual([
      'keys',
      'owner-token',
      'state.json',
      'world.json',
    ]);
  });

  /** What a world's `keys/` may hold when its host was stopped while it made its pair. */
  const KEY_SETS = [
    { held: 'the public key alone', files: ['id_ecdsa.pub'] },
    { held: 'the private key alone', files: ['id_ecdsa'] },
    { held: 'both keys', files: ['id_ecdsa', 'id_ecdsa.pub'] },
  ];

  /** `makeWorld` with `files` in its `keys/`, and a certificate key and a door password. */
  function worldWithKeys(files: readonly string[], state: Partial<WorldState>): Fixture {
    const world = makeWorld(state);
    const keys = join(world.dir, 'keys');
    rmSync(join(keys, 'id_ecdsa.pub'));
    for (const name of files) {
      writeFileSync(join(keys, name), name === 'id_ecdsa.pub' ? PEM : 'the private half');
    }
    expect(readdirSync(keys).sort(), 'PRECONDITION: the keys held').toEqual(files);
    mkdirSync(join(world.dir, 'tls'));
    writeFileSync(join(world.dir, 'tls', 'key.pem'), "the certificate's key");
    writeFileSync(join(world.dir, 'door-password'), 'what the door asks for');
    return world;
  }

  const tokenPath = (world: Fixture): string => join(world.dir, 'owner-token');

  /** `tree(world.dir)` without the directories `names` and all they hold. */
  const treeWithout = (world: Fixture, ...names: readonly string[]): Record<string, string> =>
    Object.fromEntries(
      Object.entries(tree(world.dir)).filter(([path]) => !names.includes(path.split('/')[1] ?? '')),
    );

  /** With no recorded module, only `data/` goes: `keys/` and the rest stay byte for byte. */
  async function expectKeysKept(world: Fixture): Promise<void> {
    const kept = treeWithout(world, 'data');
    await expect(beforeHost(world, prepareDeps(NEW, fakeHost(world)))).resolves.toBeUndefined();
    expect(tree(world.dir)).toEqual(kept);
  }

  it.each(
    KEY_SETS,
  )('removes keys/ holding $held with the data, and nothing else, with no module and no owner token [rb-172.1]', async ({
    files,
  }) => {
    const world = worldWithKeys(files, { module: null });
    rmSync(tokenPath(world));
    const kept = treeWithout(world, 'data', 'keys');
    await beforeHost(world, prepareDeps(NEW, fakeHost(world)));
    expect(tree(world.dir)).toEqual(kept);
  });

  it('removes keys/ of a world with no module, no owner token and no data [rb-172.1]', async () => {
    const world = worldWithKeys(['id_ecdsa.pub'], { module: null });
    rmSync(tokenPath(world));
    rmSync(world.data, { recursive: true });
    const kept = treeWithout(world, 'keys');
    await beforeHost(world, prepareDeps(NEW, fakeHost(world)));
    expect(tree(world.dir)).toEqual(kept);
  });

  it.each(KEY_SETS)('keeps keys/ holding $held with a usable owner token [rb-172.1]', async ({
    files,
  }) => {
    const world = worldWithKeys(files, { module: null });
    expect(readOwnerToken(world.dir, TOKENS), 'PRECONDITION: a token').toBe(OWNER_TOKEN);
    await expectKeysKept(world);
  });

  it('keeps keys/ with a token file of other text [rb-172.1]', async () => {
    const world = worldWithKeys(['id_ecdsa', 'id_ecdsa.pub'], { module: null });
    writeFileSync(tokenPath(world), 'some text');
    await expectKeysKept(world);
  });

  posixIt('keeps keys/ with an owner token others can read [rb-172.1]', async () => {
    const world = worldWithKeys(['id_ecdsa', 'id_ecdsa.pub'], { module: null });
    chmodSync(tokenPath(world), 0o644);
    await expectKeysKept(world);
  });

  posixIt('keeps keys/ with a dangling link for an owner token [rb-172.1]', async () => {
    const world = worldWithKeys(['id_ecdsa', 'id_ecdsa.pub'], { module: null });
    rmSync(tokenPath(world));
    symlinkSync(join(world.paths.worlds, 'nowhere'), tokenPath(world));
    await expectKeysKept(world);
  });

  it('keeps keys/ with a directory for an owner token [rb-172.1]', async () => {
    const world = worldWithKeys(['id_ecdsa', 'id_ecdsa.pub'], { module: null });
    rmSync(tokenPath(world));
    mkdirSync(tokenPath(world));
    await expectKeysKept(world);
  });

  it.each(['EACCES', 'EIO'])('keeps keys/ when a token look gives %s [rb-172.1]', async (code) => {
    const world = worldWithKeys(['id_ecdsa', 'id_ecdsa.pub'], { module: null });
    const kept = treeWithout(world, 'data');
    FAULTS.lstat = { path: tokenPath(world), code };
    await expect(beforeHost(world, prepareDeps(NEW, fakeHost(world)))).resolves.toBeUndefined();
    FAULTS.lstat = undefined;
    expect(tree(world.dir)).toEqual(kept);
  });

  it('rejects with the failure of a removal of keys/ [rb-172.1]', async () => {
    const world = worldWithKeys(['id_ecdsa.pub'], { module: null });
    rmSync(tokenPath(world));
    const real = nodeWorldFiles();
    const failure = new Error('keys/ is held open');
    const files: WorldFiles = {
      ...real,
      removeTree: async (path) => {
        if (path === join(world.dir, 'keys')) throw failure;
        await real.removeTree(path);
      },
    };
    expect(await failureOf(beforeHost(world, prepareDeps(NEW, fakeHost(world), files)))).toBe(
      failure,
    );
  });

  it.each(KEY_SETS)('keeps keys/ holding $held with a recorded module [rb-172.1]', async ({
    files,
  }) => {
    const world = worldWithKeys(files, { module: NEW.sha256 });
    const before = tree(world.dir);
    await beforeHost(world, prepareDeps(NEW, fakeHost(world)));
    expect(tree(world.dir)).toEqual(before);
  });

  it.each(
    KEY_SETS,
  )('keeps keys/ holding $held with a recorded module and no owner token [rb-172.1]', async ({
    files,
  }) => {
    const world = worldWithKeys(files, { module: NEW.sha256 });
    rmSync(tokenPath(world));
    const before = tree(world.dir);
    await beforeHost(world, prepareDeps(NEW, fakeHost(world)));
    expect(tree(world.dir)).toEqual(before);
  });

  it("keeps keys/ and all else when a later release's world is refused [rb-172.1]", async () => {
    const world = worldWithKeys(['id_ecdsa.pub'], { module: null, ordinal: NEW.ordinal + 1 });
    rmSync(tokenPath(world));
    const before = tree(world.dir);
    const message = await refusalOf(beforeHost(world, prepareDeps(NEW, fakeHost(world))));
    expect(message).toContain(CANNOT_OPEN);
    expect(tree(world.dir)).toEqual(before);
  });

  it.each([
    'createDatabase',
    'syncContent',
  ] as const)('[lpw-13.1] a refused %s is told and leaves the creation unfinished', async (refuse) => {
    const world = await newWorld();
    const host = fakeHost(world, { refuse });
    const message = await refusalOf(open(world, prepareDeps(NEW, host)));
    expect(message).toBe(`the world could not be created: ${REASON}`);
    expect(stateOf(world)).toEqual({ name: 'My world', module: null, lastPlayed: null });
    expect(host.calls.at(-1)?.name).toBe(refuse);
  });

  it('[lpw-13.1] sends nothing when the owner token cannot be kept from others', async () => {
    const world = await newWorld();
    const host = fakeHost(world);
    const tokens: TokenDeps = {
      platform: 'win32',
      run: () => {
        throw new Error('Access is denied.');
      },
    };
    await refusalOf(open(world, { ...prepareDeps(NEW, host), tokens }));
    expect(host.calls).toEqual([]);
    expect(existsSync(join(world.dir, 'owner-token'))).toBe(false);
  });

  it('[lpw-13.1] a session that cannot be opened is a refusal that writes no token', async () => {
    const world = await newWorld();
    const session = async (): Promise<OwnerSession> => {
      throw new PublishRefusal("another program answers at the host's address");
    };
    await refusalOf(open(world, prepareDeps(NEW, { session })));
    expect(existsSync(join(world.dir, 'owner-token'))).toBe(false);
    expect(stateOf(world).module).toBeNull();
  });

  it('[lpw-13.1] publishes nothing when the embedded bytes are not the named module', async () => {
    const world = await newWorld();
    const host = fakeHost(world);
    const bytes = (): Uint8Array => {
      throw new WorldRefusal('the embedded module is damaged');
    };
    const damaged = { sha256: NEW.sha256, ordinal: NEW.ordinal, bytes };
    await refusalOf(open(world, prepareDeps(damaged, host)));
    expect(host.calls).toEqual([]);
    expect(stateOf(world).module).toBeNull();
  });

  it('[lpw-13.1] abort closes the session a request is waiting on', async () => {
    const world = await newWorld();
    const host = fakeHost(world, { hang: 'createDatabase' });
    const steps = worldSteps(world.paths, world.id, prepareDeps(NEW, host));
    await steps.beforeHost?.();
    startHost(world);
    const refused = refusalOf(Promise.resolve(steps.withHost?.(HOST_AT)));
    await vi.waitFor(() => expect(host.calls).toHaveLength(1), { timeout: 3_000, interval: 5 });
    expect(host.closed()).toBe(0);
    steps.abort?.();
    await refused;
    expect(host.closed()).toBeGreaterThanOrEqual(1);
  });

  it('[lpw-13.1] a creation ended at any step is finished by the next open', async () => {
    const steps = await endAtEveryStep(
      async () => ({ world: makeWorld({ module: null }), before: {} }),
      async ({ world }) => {
        await openClean(world, NEW);
        expect(stateOf(world).module).toBe(NEW.sha256);
        expect(programOf(world)).toBe(NEW.sha256);
      },
    );
    expect(steps).toBeGreaterThanOrEqual(4);
  }, 30_000);
});

// --- admitting the shell's own player ---------------------------------------------------------

describe('admitPlayer', () => {
  const admit = (
    world: Fixture,
    host: Pick<FakeHost, 'session'>,
    candidates: readonly unknown[],
  ): Promise<string | undefined> =>
    admitPlayer(world.paths, world.id, HOST_AT, candidates, prepareDeps(OLD, host));

  it("[lpw-13.1] admits the first candidate the world's key signed, as the owner", async () => {
    const world = makeWorld();
    const host = fakeHost(world);
    const candidates = [42, null, { token: PLAYER_TOKEN }, 'a.b.c', PLAYER_TOKEN, SECOND_TOKEN];
    await expect(admit(world, host, candidates)).resolves.toBe(PLAYER);
    expect(host.opened).toEqual([{ host: HOST_AT, pem: PEM }]);
    expect(host.calls).toEqual([
      {
        name: 'setAccess',
        db: `world-${ID}`,
        token: OWNER_TOKEN,
        rule: 'open',
        admit: [PLAYER],
      },
    ]);
  });

  it('[lpw-13.1] records the player once the host has admitted it, and keeps the rest', async () => {
    const world = makeWorld();
    const before = stateOf(world);
    const seen: WorldState[] = [];
    const host = fakeHost(world, {
      onCall: () => {
        seen.push(stateOf(world));
      },
    });
    await admit(world, host, [PLAYER_TOKEN]);
    expect(seen).toEqual([before]);
    expect(stateOf(world)).toEqual({ ...before, player: PLAYER });
  });

  it('[lpw-13.1] skips a token another key signed', async () => {
    const world = makeWorld();
    const host = fakeHost(world);
    await expect(admit(world, host, [FOREIGN_TOKEN, SECOND_TOKEN])).resolves.toBe(SECOND_PLAYER);
    expect(host.calls.map(({ rule, admit }) => [rule, admit])).toEqual([['open', [SECOND_PLAYER]]]);
  });

  it('[lpw-13.1] reads the 16th candidate', async () => {
    const world = makeWorld();
    const candidates = [...Array<string>(15).fill('a.b.c'), PLAYER_TOKEN];
    await expect(admit(world, fakeHost(world), candidates)).resolves.toBe(PLAYER);
  });

  it('[lpw-13.1] does not read a 17th candidate', async () => {
    const world = makeWorld();
    const host = fakeHost(world);
    const candidates = [...Array<string>(16).fill('a.b.c'), PLAYER_TOKEN];
    await expect(admit(world, host, candidates)).resolves.toBeUndefined();
    expect(host.opened).toEqual([]);
  });

  it('[lpw-13.1] sends nothing and records nothing when no candidate is a player', async () => {
    const world = makeWorld();
    const before = tree(world.dir);
    const host = fakeHost(world);
    await expect(admit(world, host, [FOREIGN_TOKEN, 'words', 7])).resolves.toBeUndefined();
    expect(host.opened).toEqual([]);
    expect(tree(world.dir)).toEqual(before);
  });

  it('[lpw-13.1] sends nothing for the player the world already records', async () => {
    const world = makeWorld({ player: PLAYER });
    const before = tree(world.dir);
    const host = fakeHost(world);
    await expect(admit(world, host, [PLAYER_TOKEN])).resolves.toBe(PLAYER);
    expect(host.opened).toEqual([]);
    expect(tree(world.dir)).toEqual(before);
  });

  it('[lpw-13.1] admits and records a player other than the recorded one', async () => {
    const world = makeWorld({ player: PLAYER });
    const host = fakeHost(world);
    await expect(admit(world, host, [SECOND_TOKEN])).resolves.toBe(SECOND_PLAYER);
    expect(host.calls.map(({ rule, admit }) => [rule, admit])).toEqual([['open', [SECOND_PLAYER]]]);
    expect(stateOf(world).player).toBe(SECOND_PLAYER);
  });

  it('[lpw-13.1] rejects and admits nobody when the owner token is missing', async () => {
    const world = makeWorld();
    rmSync(join(world.dir, 'owner-token'));
    const before = tree(world.dir);
    const host = fakeHost(world);
    await refusalOf(admit(world, host, [PLAYER_TOKEN]));
    expect(host.calls).toEqual([]);
    expect(tree(world.dir)).toEqual(before);
  });

  it('[lpw-13.1] rejects and records nothing when the host refuses', async () => {
    const world = makeWorld();
    const before = tree(world.dir);
    const failure = await failureOf(
      admit(world, fakeHost(world, { refuse: 'setAccess' }), [PLAYER_TOKEN]),
    );
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toContain(REASON);
    expectNoSecret((failure as Error).message);
    expect(tree(world.dir)).toEqual(before);
  });
});

// --- the token stays in the world's directory -------------------------------------------------

describe('where the owner token is not', () => {
  it('[lpw-13.2] no file of the backups holds it after an upgrade', async () => {
    const world = makeWorld();
    await openClean(world, NEW);
    expect(existsSync(join(world.backup, 'program-bytes'))).toBe(true);
    expectNoSecretUnder(world.paths.backups);
  });

  it('[lpw-13.2] no file of the backups holds it after a refused upgrade and its restore', async () => {
    const { world } = await refusedUpgrade();
    expect(existsSync(join(world.backup, 'program-bytes'))).toBe(true);
    expectNoSecretUnder(world.paths.backups);
    await refusalOf(openClean(world, NEW));
    expect(existsSync(join(world.backup, 'program-bytes'))).toBe(true);
    expectNoSecretUnder(world.paths.backups);
  });

  it('[lpw-13.2] a listed world is its id, name, last-played time and readability alone', () => {
    const world = makeWorld({ player: PLAYER, upgrading: NEW.sha256 });
    expect(listWorlds(world.paths)).toStrictEqual([
      { id: ID, name: 'My world', lastPlayed: 1_000, readable: true },
    ]);
  });
});

// --- the list ---------------------------------------------------------------------------------

describe('listWorlds', () => {
  const idOf = (digit: string): string => digit.repeat(16);

  it('[lpw-13.3] is empty with no worlds directory', () => {
    expect(listWorlds(newPaths())).toEqual([]);
  });

  it('[lpw-13.3] lists the last played first, then the never played by name, then by id', () => {
    const paths = newPaths();
    makeWorld({ name: 'Beta', lastPlayed: null }, paths, idOf('1'));
    makeWorld({ name: 'Zeta', lastPlayed: 100 }, paths, idOf('2'));
    makeWorld({ name: 'Alpha', lastPlayed: null }, paths, idOf('b'));
    makeWorld({ name: 'Alpha', lastPlayed: null }, paths, idOf('a'));
    makeWorld({ name: 'Aaa', lastPlayed: 99 }, paths, idOf('3'));
    makeWorld({ name: 'Zzz', lastPlayed: 1_000 }, paths, idOf('4'));
    expect(listWorlds(paths).map(({ id, name, lastPlayed }) => [id, name, lastPlayed])).toEqual([
      [idOf('4'), 'Zzz', 1_000],
      [idOf('2'), 'Zeta', 100],
      [idOf('3'), 'Aaa', 99],
      [idOf('a'), 'Alpha', null],
      [idOf('b'), 'Alpha', null],
      [idOf('1'), 'Beta', null],
    ]);
  });

  it('[lpw-13.3] lists no file and no directory of another name', () => {
    const paths = newPaths();
    makeWorld({}, paths, ID);
    for (const name of ['notes', 'A'.repeat(16), 'a'.repeat(15), 'a'.repeat(17), 'g'.repeat(16)]) {
      cpSync(join(paths.worlds, ID), join(paths.worlds, name), { recursive: true });
    }
    writeFileSync(join(paths.worlds, OTHER_ID), 'a file');
    expect(listWorlds(paths).map(({ id }) => id)).toEqual([ID]);
  });

  posixIt('[lpw-13.3] lists no link to a world', () => {
    const paths = newPaths();
    const world = makeWorld({}, paths, ID);
    symlinkSync(world.dir, join(paths.worlds, OTHER_ID));
    expect(listWorlds(paths).map(({ id }) => id)).toEqual([ID]);
  });

  it.each([
    { file: 'state.json', text: undefined },
    { file: 'state.json', text: '{' },
    { file: 'state.json', text: '{"name":"My world"}' },
    { file: 'world.json', text: undefined },
    { file: 'world.json', text: '{' },
    { file: 'world.json', text: '{"db":"w","port":1}' },
  ])('[lpw-13.3] lists a world whose $file holds $text by its id, unreadable', ({ file, text }) => {
    const world = makeWorld();
    if (text === undefined) rmSync(join(world.dir, file));
    else writeFileSync(join(world.dir, file), text);
    expect(listWorlds(world.paths)).toStrictEqual([
      { id: ID, name: ID, lastPlayed: null, readable: false },
    ]);
  });

  it('[lpw-13.3] an unreadable world hides no other', () => {
    const paths = newPaths();
    makeWorld({}, paths, OTHER_ID);
    rmSync(join(makeWorld({}, paths, ID).dir, 'state.json'));
    expect(listWorlds(paths).map(({ id, readable }) => [id, readable])).toEqual([
      [OTHER_ID, true],
      [ID, false],
    ]);
  });
});

describe('touchPlayed', () => {
  it('[lpw-13.3] records when the world was opened and keeps its other fields', async () => {
    const world = makeWorld({ player: PLAYER });
    const before = stateOf(world);
    await touchPlayed(world.paths, world.id, NOW, nodeWorldFiles());
    expect(stateOf(world)).toEqual({ ...before, lastPlayed: NOW });
  });
});

describe('recordTelemetry', () => {
  const record = (world: Fixture, on: boolean, files = nodeWorldFiles()): Promise<void> =>
    recordTelemetry(world.paths, world.id, on, files);
  const PLAYED: Partial<WorldState> = {
    ordinal: OLD.ordinal,
    player: PLAYER,
    access: 'password',
  };

  it('[lpw-16.3] turns telemetry on and keeps the other fields', async () => {
    const world = makeWorld(PLAYED);
    const before = stateOf(world);
    await record(world, true);
    expect(stateOf(world)).toStrictEqual({ ...before, telemetry: 'on' });
  });

  it('[lpw-16.3] turns telemetry off again and keeps the other fields', async () => {
    const world = makeWorld(PLAYED);
    const before = stateOf(world);
    await record(world, true);
    await record(world, false);
    expect(stateOf(world)).toStrictEqual(before);
  });

  it.each([true, false])('[lpw-16.3] set to %s, leaves every other world as it was', async (on) => {
    const paths = newPaths();
    const world = makeWorld(on ? {} : { telemetry: 'on' }, paths, ID);
    const other = makeWorld(on ? {} : { telemetry: 'on' }, paths, OTHER_ID);
    const before = tree(other.dir);
    await record(world, on);
    expect(stateOf(world).telemetry).toBe(on ? 'on' : undefined);
    expect(tree(other.dir)).toEqual(before);
  });

  it.each([
    { label: 'before', order: ['telemetry', 'played', 'access'] },
    { label: 'between', order: ['played', 'telemetry', 'access'] },
    { label: 'after', order: ['played', 'access', 'telemetry'] },
  ])('[lpw-16.3] asked $label other records in the same moment, undoes none', async ({ order }) => {
    const world = makeWorld();
    const before = stateOf(world);
    const files = nodeWorldFiles();
    const works: Record<string, () => Promise<void>> = {
      telemetry: () => record(world, true),
      played: () => touchPlayed(world.paths, world.id, NOW, files),
      access: () => recordAccess(world.paths, world.id, 'password', files),
    };
    await Promise.all(order.map((name) => works[name]()));
    expect(stateOf(world)).toStrictEqual({
      ...before,
      lastPlayed: NOW,
      access: 'password',
      telemetry: 'on',
    });
  });

  it.each([
    { label: 'whose state cannot be read', id: ID },
    { label: 'that is not there', id: OTHER_ID },
  ])('[lpw-16.3] rejects for a world $label and writes nothing', async ({ id }) => {
    const paths = newPaths();
    writeFileSync(join(makeWorld({}, paths, ID).dir, 'state.json'), '{');
    const before = tree(paths.worlds);
    const { files, ops } = notedFiles();
    expect(await failureOf(recordTelemetry(paths, id, true, files))).toBeInstanceOf(Error);
    expect(ops).toEqual([]);
    expect(tree(paths.worlds)).toEqual(before);
  });
});

describe('what leaves the telemetry setting alone', () => {
  const STORED: readonly { stored: string; setting: Partial<WorldState> }[] = [
    { stored: 'on', setting: { telemetry: 'on' } },
    { stored: 'off', setting: {} },
  ];
  const WRITES: readonly {
    label: string;
    state?: Partial<WorldState>;
    run(world: Fixture, files: WorldFiles): Promise<unknown>;
  }[] = [
    {
      label: 'touchPlayed',
      run: ({ paths, id }, files) => touchPlayed(paths, id, NOW, files),
    },
    {
      label: 'recordAccess',
      run: ({ paths, id }, files) => recordAccess(paths, id, 'password', files),
    },
    {
      label: 'an admission',
      run: (world, files) =>
        admitPlayer(
          world.paths,
          world.id,
          HOST_AT,
          [PLAYER_TOKEN],
          prepareDeps(OLD, fakeHost(world), files),
        ),
    },
    {
      label: 'the open that creates the database',
      state: { module: null },
      run: (world, files) => open(world, prepareDeps(NEW, fakeHost(world), files)),
    },
    {
      label: 'an upgrade',
      run: (world, files) => open(world, prepareDeps(NEW, fakeHost(world), files)),
    },
    {
      label: 'a refused upgrade and its restore',
      run: async (world, files) => {
        const refusing = fakeHost(world, { refuse: 'syncContent' });
        await refusalOf(open(world, prepareDeps(NEW, refusing, files)));
        await refusalOf(beforeHost(world, prepareDeps(NEW, fakeHost(world), files)));
      },
    },
  ];

  it.each(
    WRITES.flatMap((write) => STORED.map((stored) => ({ ...write, ...stored }))),
  )('[lpw-16.3] $label keeps telemetry $stored in every state it writes', async ({
    state,
    setting,
    run,
  }) => {
    const world = makeWorld({ ...state, ...setting });
    const { files, states } = recordedStates();
    await run(world, files);
    expect(states.length).toBeGreaterThan(0);
    for (const written of [...states, stateOf(world)]) {
      expect(Object.hasOwn(written, 'telemetry')).toBe(Object.hasOwn(setting, 'telemetry'));
      expect(written.telemetry).toBe(setting.telemetry);
    }
  });
});

// --- upgrade ----------------------------------------------------------------------------------

/** `nodeWorldFiles` with every call noted. */
function notedFiles(): { files: WorldFiles; ops: string[] } {
  const real = nodeWorldFiles();
  const ops: string[] = [];
  return {
    ops,
    files: {
      copyTree: (from, to) => {
        ops.push(`copyTree ${from} ${to}`);
        return real.copyTree(from, to);
      },
      rename: (from, to) => {
        ops.push(`rename ${from} ${to}`);
        return real.rename(from, to);
      },
      removeTree: (path) => {
        ops.push(`removeTree ${path}`);
        return real.removeTree(path);
      },
      writeWhole: (path, text) => {
        ops.push(`writeWhole ${path}`);
        return real.writeWhole(path, text);
      },
    },
  };
}

/** `nodeWorldFiles` with every state written to a `state.json` noted. */
function recordedStates(): { files: WorldFiles; states: WorldState[] } {
  const real = nodeWorldFiles();
  const states: WorldState[] = [];
  return {
    states,
    files: {
      ...real,
      writeWhole: (path, text) => {
        if (basename(path) === 'state.json') states.push(JSON.parse(text) as WorldState);
        return real.writeWhole(path, text);
      },
    },
  };
}

const ORDINAL_OF: Readonly<Record<string, number>> = {
  [OLD.sha256]: OLD.ordinal,
  [NEW.sha256]: NEW.ordinal,
};

/** The states whose ordinal is not that of their module's build; none belongs to no module. */
const mispaired = (states: readonly WorldState[]): WorldState[] =>
  states.filter(({ module, ordinal }) => ordinal !== ORDINAL_OF[module ?? '']);

describe('the steps of an upgrade', () => {
  it('[lpw-13.4] copies the whole data before the host starts, and changes nothing else', async () => {
    const world = makeWorld();
    const before = tree(world.dir);
    await beforeHost(world, prepareDeps(NEW, fakeHost(world)));
    expect(tree(world.backup)).toEqual(tree(world.data));
    expect(tree(world.dir)).toEqual(before);
    expect(readdirSync(world.paths.backups)).toEqual([ID]);
  });

  it('[lpw-13.4] replaces the backup of the last upgrade', async () => {
    const world = makeWorld();
    makeBackup(world);
    await beforeHost(world, prepareDeps(NEW, fakeHost(world)));
    expect(tree(world.backup)).toEqual(tree(world.data));
  });

  it('[lpw-13.4] takes nothing from a copy that was cut short', async () => {
    const world = makeWorld();
    mkdirSync(`${world.backup}.partial`);
    writeFileSync(join(`${world.backup}.partial`, 'half'), 'half');
    await beforeHost(world, prepareDeps(NEW, fakeHost(world)));
    expect(tree(world.backup)).toEqual(tree(world.data));
    expect(existsSync(`${world.backup}.partial`)).toBe(false);
  });

  it('[lpw-13.4] makes the copy when the directory of the backups is gone', async () => {
    const world = makeWorld();
    rmSync(world.paths.backups, { recursive: true });
    await beforeHost(world, prepareDeps(NEW, fakeHost(world)));
    expect(tree(world.backup)).toEqual(tree(world.data));
  });

  posixIt('[lpw-13.4] makes the directory of the backups for the user alone', async () => {
    const world = makeWorld();
    rmSync(world.paths.backups, { recursive: true });
    await beforeHost(world, prepareDeps(NEW, fakeHost(world)));
    expect(modeOf(world.paths.backups)).toBe(0o700);
  });

  it('[lpw-13.4] publishes the embedded module and syncs its content as the owner', async () => {
    const world = makeWorld();
    const host = fakeHost(world);
    await open(world, prepareDeps(NEW, host));
    const db = `world-${ID}`;
    expect(host.opened).toEqual([{ host: HOST_AT, pem: PEM }]);
    expect(host.calls).toEqual([
      { name: 'upgradeDatabase', db, token: OWNER_TOKEN, wasm: 'the new module' },
      { name: 'syncContent', db, token: OWNER_TOKEN },
    ]);
  });

  it('[lpw-13.4] marks the upgrade on disk before the publish and until the content is synced', async () => {
    const world = makeWorld();
    const seen: WorldState[] = [];
    const host = fakeHost(world, {
      onCall: () => {
        seen.push(stateOf(world));
      },
    });
    const marked = { ...stateOf(world), upgrading: NEW.sha256 };
    await open(world, prepareDeps(NEW, host));
    expect(seen).toEqual([marked, marked]);
  });

  it('[lpw-13.4] records the new module, drops the mark and keeps the other fields', async () => {
    const world = makeWorld({ player: PLAYER });
    const before = stateOf(world);
    await openClean(world, NEW);
    expect(stateOf(world)).toEqual({ ...before, module: NEW.sha256, ordinal: NEW.ordinal });
  });

  it('[lpw-13.4] keeps the backup of the old data after the upgrade', async () => {
    const world = makeWorld();
    const before = tree(world.data);
    await openClean(world, NEW);
    expect(tree(world.backup)).toEqual(before);
  });

  it('[lpw-13.4] does nothing when the recorded module is the embedded one', async () => {
    const world = makeWorld();
    makeBackup(world);
    const backups = tree(world.paths.backups);
    const host = fakeHost(world);
    const { files, ops } = notedFiles();
    const steps = worldSteps(world.paths, world.id, prepareDeps(OLD, host, files));
    const before = tree(world.dir);
    await steps.beforeHost?.();
    await steps.withHost?.(HOST_AT);
    expect(ops).toEqual([]);
    expect(host.opened).toEqual([]);
    expect(tree(world.dir)).toEqual(before);
    expect(tree(world.paths.backups)).toEqual(backups);
  });

  it('[lpw-13.4] sends nothing and marks nothing when the embedded bytes are damaged', async () => {
    const world = makeWorld();
    const before = stateOf(world);
    const host = fakeHost(world);
    const bytes = (): Uint8Array => {
      throw new WorldRefusal('the embedded module is damaged');
    };
    const damaged = { sha256: NEW.sha256, ordinal: NEW.ordinal, bytes };
    await refusalOf(open(world, prepareDeps(damaged, host)));
    expect(host.calls).toEqual([]);
    expect(stateOf(world)).toEqual(before);
  });

  it('[lpw-13.4] touches nothing in a build that embeds no module', async () => {
    const world = makeWorld();
    const before = tree(world.dir);
    const module = (): EmbeddedModule => {
      throw new WorldRefusal('this build embeds no module');
    };
    await refusalOf(beforeHost(world, { ...prepareDeps(NEW, fakeHost(world)), module }));
    expect(tree(world.dir)).toEqual(before);
    expect(readdirSync(world.paths.backups)).toEqual([]);
  });

  it('[lpw-13.4] refuses without its owner token and takes no new one for it', async () => {
    const world = makeWorld();
    rmSync(join(world.dir, 'owner-token'));
    const host = fakeHost(world);
    await refusalOf(open(world, prepareDeps(NEW, host)));
    expect(host.calls).toEqual([]);
    expect(existsSync(join(world.dir, 'owner-token'))).toBe(false);
  });
});

// --- a refused or interrupted upgrade ---------------------------------------------------------

const diskFull = (): Error =>
  Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });

/** Files on a disk that fills up in the middle of a copy. */
const fullDisk = (): WorldFiles => ({
  ...nodeWorldFiles(),
  copyTree: async (_from, to) => {
    mkdirSync(to, { recursive: true });
    writeFileSync(join(to, 'half'), 'half');
    throw diskFull();
  },
});

describe('a refused upgrade', () => {
  it.each([
    { refuse: 'upgradeDatabase' as const, asked: ['upgradeDatabase'] },
    { refuse: 'syncContent' as const, asked: ['upgradeDatabase', 'syncContent'] },
  ])('[lpw-13.5] a refused $refuse tells the player and leaves the upgrade marked', async ({
    refuse,
    asked,
  }) => {
    const world = makeWorld();
    const before = stateOf(world);
    const host = fakeHost(world, { refuse });
    const message = await refusalOf(open(world, prepareDeps(NEW, host)));
    expect(message.startsWith(CANNOT_OPEN)).toBe(true);
    expect(host.calls.map(({ name }) => name)).toEqual(asked);
    expect(stateOf(world)).toEqual({ ...before, upgrading: NEW.sha256 });
  });

  it.each([
    'upgradeDatabase',
    'syncContent',
  ] as const)('[lpw-13.5] the open after a refused %s restores the data and the old module, and says so', async (refuse) => {
    const world = makeWorld({ player: PLAYER });
    const data = tree(world.data);
    const state = stateOf(world);
    await refusalOf(open(world, prepareDeps(NEW, fakeHost(world, { refuse }))));
    expect(tree(world.data)).not.toEqual(data);
    const host = fakeHost(world);
    const message = await refusalOf(beforeHost(world, prepareDeps(NEW, host)));
    expect(message.startsWith(CANNOT_OPEN)).toBe(true);
    expect(tree(world.data)).toEqual(data);
    expect(stateOf(world)).toEqual(state);
    expect(host.opened).toEqual([]);
  });

  it('[lpw-13.5] a restore keeps the backup and leaves none of its working directories', async () => {
    const { world, before } = await refusedUpgrade();
    await refusalOf(beforeHost(world, prepareDeps(NEW, fakeHost(world))));
    expect(tree(world.backup)).toEqual(before);
    expect(readdirSync(world.dir).sort()).toEqual([
      'data',
      'keys',
      'owner-token',
      'state.json',
      'world.json',
    ]);
  });

  it('[lpw-13.5] a restore takes nothing from an earlier restore that was cut short', async () => {
    const { world, before } = await refusedUpgrade();
    for (const name of ['data.restoring', 'data.failed']) {
      mkdirSync(join(world.dir, name));
      writeFileSync(join(world.dir, name, 'half'), 'half');
    }
    await refusalOf(beforeHost(world, prepareDeps(NEW, fakeHost(world))));
    expect(tree(world.data)).toEqual(before);
    expect(existsSync(join(world.dir, 'data.restoring'))).toBe(false);
    expect(existsSync(join(world.dir, 'data.failed'))).toBe(false);
  });

  it('[lpw-13.5] the open after a restore tries the upgrade again', async () => {
    const { world } = await refusedUpgrade();
    await refusalOf(openClean(world, NEW));
    await openClean(world, NEW);
    expect(programOf(world)).toBe(NEW.sha256);
    expect(stateOf(world)).toEqual({
      name: 'My world',
      module: NEW.sha256,
      ordinal: NEW.ordinal,
      lastPlayed: 1_000,
    });
  });

  it('[lpw-13.5] the build whose module the world has restores it and opens it', async () => {
    const { world, before } = await refusedUpgrade();
    const host = fakeHost(world);
    const steps = worldSteps(world.paths, world.id, prepareDeps(OLD, host));
    await steps.beforeHost?.();
    expect(tree(world.data)).toEqual(before);
    startHost(world);
    await steps.withHost?.(HOST_AT);
    expect(host.opened).toEqual([]);
    expect(stateOf(world)).toEqual({ name: 'My world', module: OLD.sha256, lastPlayed: 1_000 });
  });

  it('[lpw-13.5] a full disk during the copy refuses and leaves data, state and last backup', async () => {
    const world = makeWorld();
    makeBackup(world);
    const before = tree(world.dir);
    const backups = tree(world.paths.backups);
    await refusalOf(beforeHost(world, prepareDeps(NEW, fakeHost(world), fullDisk())));
    expect(tree(world.dir)).toEqual(before);
    expect(tree(world.paths.backups)).toEqual(backups);
  });

  it('[lpw-13.5] a full disk during the restore refuses and leaves data and mark', async () => {
    const { world } = await refusedUpgrade();
    const data = tree(world.data);
    const state = stateOf(world);
    await refusalOf(beforeHost(world, prepareDeps(NEW, fakeHost(world), fullDisk())));
    expect(tree(world.data)).toEqual(data);
    expect(stateOf(world)).toEqual(state);
  });

  it('[lpw-13.5] a restore a full disk stopped is done by the next open', async () => {
    const { world, before } = await refusedUpgrade();
    await refusalOf(beforeHost(world, prepareDeps(NEW, fakeHost(world), fullDisk())));
    const message = await refusalOf(beforeHost(world, prepareDeps(NEW, fakeHost(world))));
    expect(message.startsWith(CANNOT_OPEN)).toBe(true);
    expect(tree(world.data)).toEqual(before);
    expect(stateOf(world).upgrading).toBeUndefined();
  });

  it('[lpw-13.5] a marked upgrade with no backup refuses and touches nothing', async () => {
    const world = makeWorld({ upgrading: NEW.sha256 });
    const before = tree(world.dir);
    await refusalOf(beforeHost(world, prepareDeps(NEW, fakeHost(world))));
    expect(tree(world.dir)).toEqual(before);
  });

  it.each([
    { label: 'the embedded module', embedded: OLD },
    { label: 'another module', embedded: NEW },
  ])('[lpw-13.5] a world of $label without its data is refused', async ({ embedded }) => {
    const world = makeWorld();
    rmSync(world.data, { recursive: true });
    const before = tree(world.dir);
    await refusalOf(beforeHost(world, prepareDeps(embedded, fakeHost(world))));
    expect(tree(world.dir)).toEqual(before);
  });

  posixIt('[lpw-13.5] a link in the data refuses the copy and leaves no partial one', async () => {
    const world = makeWorld();
    const outside = join(temporaryDirectory(), 'outside');
    writeFileSync(outside, 'outside');
    symlinkSync(outside, join(world.data, 'link'));
    const before = tree(world.dir);
    await refusalOf(beforeHost(world, prepareDeps(NEW, fakeHost(world))));
    expect(tree(world.dir)).toEqual(before);
    expect(readdirSync(world.paths.backups)).toEqual([]);
  });

  it.each([
    { file: 'state.json', text: undefined },
    { file: 'state.json', text: '{' },
    { file: 'world.json', text: undefined },
    { file: 'world.json', text: '{' },
  ])('[lpw-13.5] $file holding $text refuses and touches nothing', async ({ file, text }) => {
    const world = makeWorld();
    if (text === undefined) rmSync(join(world.dir, file));
    else writeFileSync(join(world.dir, file), text);
    const before = tree(world.dir);
    await refusalOf(beforeHost(world, prepareDeps(NEW, fakeHost(world))));
    expect(tree(world.dir)).toEqual(before);
    expect(readdirSync(world.paths.backups)).toEqual([]);
  });

  it('[lpw-13.5] a creation, an upgrade and an admission ask the host for four things only', async () => {
    const world = makeWorld({ module: null });
    const host = fakeHost(world);
    await open(world, prepareDeps(OLD, host));
    await open(world, prepareDeps(NEW, host));
    await admitPlayer(world.paths, world.id, HOST_AT, [PLAYER_TOKEN], prepareDeps(NEW, host));
    expect(host.calls.map(({ name }) => name)).toEqual([
      'createDatabase',
      'syncContent',
      'upgradeDatabase',
      'syncContent',
      'setAccess',
    ]);
  });
});

// --- the order of releases --------------------------------------------------------------------

describe('a world last played on a newer version of the game', () => {
  /** What `NEW` leaves in the state of a world it published. */
  const PLAYED_ON_NEW = { module: NEW.sha256, ordinal: NEW.ordinal };

  /** A world in `state` with an earlier backup. */
  function worldWithBackup(state: Partial<WorldState>): Fixture {
    const world = makeWorld(state);
    makeBackup(world);
    return world;
  }

  /** `OLD` refuses `world` before its host starts, with no file operation, no session and every
   *  file of the worlds and of the backups as it was. `prepared` may wrap the steps. */
  async function expectRefusedUntouched(
    world: Fixture,
    prepared: (steps: ReturnType<typeof worldSteps>) => ReturnType<typeof worldSteps> = (steps) =>
      steps,
  ): Promise<void> {
    const before = [tree(world.paths.worlds), tree(world.paths.backups)];
    const host = fakeHost(world);
    const { files, ops } = notedFiles();
    const steps = prepared(worldSteps(world.paths, world.id, prepareDeps(OLD, host, files)));
    const message = await refusalOf(Promise.resolve(steps.beforeHost?.()));
    expect(message.startsWith(`${CANNOT_OPEN}: `)).toBe(true);
    expect(message).toMatch(/last played on a newer version of the game/);
    expect(ops).toEqual([]);
    expect(host.opened).toEqual([]);
    expect(host.calls).toEqual([]);
    expect([tree(world.paths.worlds), tree(world.paths.backups)]).toEqual(before);
  }

  it.each([
    { label: 'another module', state: PLAYED_ON_NEW },
    { label: "this build's module", state: { module: OLD.sha256, ordinal: OLD.ordinal + 1 } },
    { label: 'an unfinished upgrade', state: { ...PLAYED_ON_NEW, upgrading: 'c3'.repeat(32) } },
    {
      label: 'the largest ordinal',
      state: { module: NEW.sha256, ordinal: Number.MAX_SAFE_INTEGER },
    },
  ])('[wr261225-a.1] is refused and left as it was with $label', async ({ state }) => {
    await expectRefusedUntouched(worldWithBackup(state));
  });

  it('[wr261225-a.1] is refused with the leftovers of a restore still there', async () => {
    const world = worldWithBackup(PLAYED_ON_NEW);
    for (const name of ['data.restoring', 'data.failed']) {
      mkdirSync(join(world.dir, name));
      writeFileSync(join(world.dir, name, 'half'), 'half');
    }
    await expectRefusedUntouched(world);
  });

  // As a shell that died between the two renames of a restore leaves it.
  it('[wr261225-a.1] is refused with no data directory, in the middle of a restore', async () => {
    const world = worldWithBackup({ ...PLAYED_ON_NEW, upgrading: 'c3'.repeat(32) });
    cpSync(world.backup, join(world.dir, 'data.restoring'), { recursive: true });
    renameSync(world.data, join(world.dir, 'data.failed'));
    await expectRefusedUntouched(world);
    expect(existsSync(world.data)).toBe(false);
  });

  it('[wr261225-a.1] is refused when it was never published', async () => {
    const world = worldWithBackup({ module: null, ordinal: OLD.ordinal + 1 });
    await expectRefusedUntouched(world);
    expect(existsSync(world.data)).toBe(true);
  });

  it('[wr261225-a.1] is refused with its certificate left as it was', async () => {
    const world = worldWithBackup(PLAYED_ON_NEW);
    ensureWorldCert(world.dir, TOKENS);
    const report = vi.fn((_message: string): void => undefined);
    await expectRefusedUntouched(world, (steps) => withWorldCert(world.dir, steps, TOKENS, report));
    expect(report).not.toHaveBeenCalled();
  });

  it('[wr261225-a.1] still opens, once refused, on the version it was last played on', async () => {
    const world = worldWithBackup(PLAYED_ON_NEW);
    await expectRefusedUntouched(world);
    const host = fakeHost(world);
    await open(world, prepareDeps(NEW, host));
    expect(host.opened).toEqual([]);
  });

  it('[wr261225-a.1] is listed by its name once refused, and can be removed', async () => {
    const world = worldWithBackup(PLAYED_ON_NEW);
    await expectRefusedUntouched(world);
    expect(listWorlds(world.paths)).toStrictEqual([
      { id: ID, name: 'My world', lastPlayed: 1_000, readable: true },
    ]);
    await removeWorld(world.paths, world.id, nodeWorldFiles());
    expect(readdirSync(world.paths.worlds)).toEqual([]);
    expect(readdirSync(world.paths.backups)).toEqual([]);
  });

  /** What `newerRefusal` answers in the build of `module`, having changed no world or backup. */
  function askedOnly(
    { paths }: Fixture,
    id: string,
    module: () => EmbeddedModule = () => OLD,
  ): string | undefined {
    const before = [tree(paths.worlds), tree(paths.backups)];
    const answer = newerRefusal(paths, id, module);
    expect([tree(paths.worlds), tree(paths.backups)]).toEqual(before);
    return answer;
  }

  it.each([
    { label: 'another module', state: PLAYED_ON_NEW },
    { label: "this build's module", state: { module: OLD.sha256, ordinal: OLD.ordinal + 1 } },
    { label: 'an unfinished upgrade', state: { ...PLAYED_ON_NEW, upgrading: 'c3'.repeat(32) } },
    {
      label: 'the largest ordinal',
      state: { module: NEW.sha256, ordinal: Number.MAX_SAFE_INTEGER },
    },
  ])("[wr261225-a.5] is told ahead of the opening in the opening's words with $label", async ({
    state,
  }) => {
    const world = worldWithBackup(state);
    const answer = askedOnly(world, world.id);
    expect(answer?.startsWith(`${CANNOT_OPEN}: `)).toBe(true);
    expect(answer).toMatch(/last played on a newer version of the game/);
    expect(answer).toBe(await refusalOf(beforeHost(world, prepareDeps(OLD, fakeHost(world)))));
  });

  it('[wr261225-a.5] gains no certificate when told', () => {
    const world = worldWithBackup(PLAYED_ON_NEW);
    expect(askedOnly(world, world.id)).toBeDefined();
    expect(existsSync(join(world.dir, 'tls'))).toBe(false);
  });

  it.each([
    {
      label: 'a record',
      text: JSON.stringify({ pid: 4_242, executable: '/x/host', startedAt: 'boot:1' }),
    },
    { label: 'garbage', text: '{' },
  ])('[wr261225-a.5] keeps a host.json holding $label when told', ({ text }) => {
    const world = worldWithBackup(PLAYED_ON_NEW);
    writeFileSync(join(world.dir, 'host.json'), text);
    expect(askedOnly(world, world.id)).toBeDefined();
    expect(readFileSync(join(world.dir, 'host.json'), 'utf8')).toBe(text);
  });

  it.each([
    { label: 'the same ordinal', state: { module: NEW.sha256, ordinal: OLD.ordinal } },
    { label: 'a lower ordinal', state: { module: NEW.sha256, ordinal: OLD.ordinal - 1 } },
    { label: 'no ordinal', state: { module: NEW.sha256 } },
  ])('[wr261225-a.5] is not what a world with $label is', ({ state }) => {
    const world = worldWithBackup(state);
    expect(askedOnly(world, world.id)).toBeUndefined();
  });

  it.each([
    { label: 'missing', text: undefined },
    { label: 'not JSON', text: '{' },
    ...BAD_ORDINALS.map(({ label, json }) => ({
      label: `one whose ordinal is ${label}`,
      text: `{"name":"w","module":"${NEW.sha256}","lastPlayed":null,"ordinal":${json}}`,
    })),
  ])('[wr261225-a.5] is not said of a world whose state.json is $label', ({ text }) => {
    const world = worldWithBackup(PLAYED_ON_NEW);
    const path = join(world.dir, 'state.json');
    if (text === undefined) rmSync(path);
    else writeFileSync(path, text);
    expect(askedOnly(world, world.id)).toBeUndefined();
  });

  it('[wr261225-a.5] is not said of an id with no directory beside such a world', () => {
    const world = worldWithBackup(PLAYED_ON_NEW);
    expect(askedOnly(world, OTHER_ID)).toBeUndefined();
  });

  it('[wr261225-a.5] is not said by a build whose own module cannot be read', () => {
    const world = worldWithBackup(PLAYED_ON_NEW);
    const module = (): EmbeddedModule => {
      throw new WorldRefusal('this build embeds no module');
    };
    expect(askedOnly(world, world.id, module)).toBeUndefined();
  });
});

describe('the release ordinal on record', () => {
  it('[wr261225-a.2] stays that of the old module, with it, until the upgrade ends', async () => {
    const world = makeWorld({ ordinal: OLD.ordinal });
    const before = stateOf(world);
    const seen: WorldState[] = [];
    const host = fakeHost(world, {
      onCall: ({ name }) => {
        if (name === 'upgradeDatabase') seen.push(stateOf(world));
      },
    });
    const { files, states } = recordedStates();
    await open(world, prepareDeps(NEW, host, files));
    expect(seen).toEqual([{ ...before, upgrading: NEW.sha256 }]);
    expect(stateOf(world)).toEqual({ ...before, module: NEW.sha256, ordinal: NEW.ordinal });
    expect(states.at(-1)).toEqual(stateOf(world));
    expect(mispaired(states)).toEqual([]);
  });

  it('[wr261225-a.2] stays that of the old module after a refused upgrade', async () => {
    const world = makeWorld({ ordinal: OLD.ordinal });
    const before = stateOf(world);
    const host = fakeHost(world, { refuse: 'upgradeDatabase' });
    await refusalOf(open(world, prepareDeps(NEW, host)));
    expect(stateOf(world)).toEqual({ ...before, upgrading: NEW.sha256 });
  });

  it('[wr261225-a.2] is that of the data a restore put back', async () => {
    const { world, before } = await refusedUpgrade({ ordinal: OLD.ordinal });
    await refusalOf(beforeHost(world, prepareDeps(NEW, fakeHost(world))));
    expect(tree(world.data)).toEqual(before);
    expect(stateOf(world)).toEqual({
      name: 'My world',
      module: OLD.sha256,
      ordinal: OLD.ordinal,
      lastPlayed: 1_000,
    });
  });

  it.each([
    {
      label: 'touchPlayed',
      changed: { lastPlayed: NOW },
      rewrite: async ({ paths, id }: Fixture): Promise<void> => {
        await touchPlayed(paths, id, NOW, nodeWorldFiles());
      },
    },
    {
      label: 'recordAccess',
      changed: { access: 'password' },
      rewrite: async ({ paths, id }: Fixture): Promise<void> => {
        await recordAccess(paths, id, 'password', nodeWorldFiles());
      },
    },
    {
      label: 'admitPlayer',
      changed: { player: PLAYER },
      rewrite: async (world: Fixture): Promise<void> => {
        const deps = prepareDeps(OLD, fakeHost(world));
        await admitPlayer(world.paths, world.id, HOST_AT, [PLAYER_TOKEN], deps);
      },
    },
  ])('[wr261225-a.2] is kept by $label', async ({ changed, rewrite }) => {
    const world = makeWorld({ ordinal: OLD.ordinal });
    const before = stateOf(world);
    await rewrite(world);
    expect(stateOf(world)).toEqual({ ...before, ...changed });
  });

  /** Opening a world in `state` with `embedded` copies its data, marks it, publishes, syncs and
   *  records the module with its ordinal. */
  async function expectUpgraded(
    state: Partial<WorldState>,
    embedded: EmbeddedModule,
  ): Promise<void> {
    const world = makeWorld(state);
    makeBackup(world);
    const before = stateOf(world);
    const data = tree(world.data);
    const seen: WorldState[] = [];
    const host = fakeHost(world, {
      onCall: () => {
        seen.push(stateOf(world));
      },
    });
    await open(world, prepareDeps(embedded, host));
    expect(tree(world.backup)).toEqual(data);
    const owner = { db: `world-${ID}`, token: OWNER_TOKEN };
    const wasm = Buffer.from(embedded.bytes()).toString('utf8');
    expect(host.calls).toEqual([
      { name: 'upgradeDatabase', ...owner, wasm },
      { name: 'syncContent', ...owner },
    ]);
    const marked = { ...before, upgrading: embedded.sha256 };
    expect(seen).toEqual([marked, marked]);
    expect(stateOf(world)).toEqual({
      ...before,
      module: embedded.sha256,
      ordinal: embedded.ordinal,
    });
  }

  it('[wr261225-a.3] a world with none is upgraded by a build of the lowest', async () => {
    await expectUpgraded({}, moduleOf('the new module', 1));
  });

  it.each([
    { label: 'none', state: {} },
    { label: 'a lower one', state: { ordinal: OLD.ordinal - 1 } },
  ])("[wr261225-a.3] a world with $label and this build's module opens with nothing written", async ({
    state,
  }) => {
    const world = makeWorld(state);
    const text = readFileSync(join(world.dir, 'state.json'));
    const host = fakeHost(world);
    const { files, ops } = notedFiles();
    await open(world, prepareDeps(OLD, host, files));
    expect(ops).toEqual([]);
    expect(host.opened).toEqual([]);
    expect(host.calls).toEqual([]);
    expect(readFileSync(join(world.dir, 'state.json'))).toEqual(text);
  });

  it.each([
    { label: 'the same', ordinal: NEW.ordinal },
    { label: 'a lower', ordinal: OLD.ordinal },
  ])('[wr261225-a.4] a world with $label ordinal and another module is upgraded', async ({
    ordinal,
  }) => {
    await expectUpgraded({ ordinal }, NEW);
  });
});

// --- the world's certificate ------------------------------------------------------------------

describe("[lpw-18.1] a world's certificate", () => {
  const pairOf = (world: Fixture): Record<string, string> => tree(join(world.dir, 'tls'));

  /** Fails when a file under `root` is a key file or holds a line of the key's PEM body. */
  function expectNoKeyUnder(root: string, { keyPem }: WorldCert): void {
    const lines = keyPem.split('\n').filter((line) => line !== '' && !line.startsWith('-----'));
    expect(lines.length).toBeGreaterThan(0);
    for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
      expect(entry.name).not.toBe('key.pem');
      if (!entry.isFile()) continue;
      const text = readFileSync(join(entry.parentPath, entry.name), 'latin1');
      expect(lines.filter((line) => text.includes(line))).toEqual([]);
    }
  }

  /** A world with its pair whose upgrade to `NEW` was refused, and the pair before that. */
  async function refusedWithPair(): Promise<{
    world: Fixture;
    pair: WorldCert;
    before: Record<string, string>;
  }> {
    const world = makeWorld();
    const pair = ensureWorldCert(world.dir, TOKENS);
    const before = pairOf(world);
    await refusalOf(open(world, prepareDeps(NEW, fakeHost(world, { refuse: 'syncContent' }))));
    return { world, pair, before };
  }

  it('[lpw-18.1] is made by the open that creates the world, before its host starts', async () => {
    const paths = newPaths();
    const id = await createWorldDirectory(paths, 'My world', {
      randomId: () => ID,
      randomPort: () => PORT,
      portFree: async () => true,
      internalPort: async () => INTERNAL_PORT,
    });
    const world = fixtureAt(paths, id);
    const report = vi.fn((_message: string): void => undefined);
    const steps = withWorldCert(
      world.dir,
      worldSteps(paths, id, prepareDeps(NEW, fakeHost(world))),
      TOKENS,
      report,
    );
    await steps.beforeHost?.();
    const made = pairOf(world);
    expect(Object.keys(made)).toEqual(['.', './cert.pem', './key.pem']);
    startHost(world);
    await steps.withHost?.(HOST_AT);
    expect(stateOf(world).module).toBe(NEW.sha256);
    expect(pairOf(world)).toEqual(made);
    expect(report).not.toHaveBeenCalled();
  });

  it('[lpw-18.1] is byte for byte the same after an upgrade', async () => {
    const world = makeWorld();
    const pair = ensureWorldCert(world.dir, TOKENS);
    const before = pairOf(world);
    await openClean(world, NEW);
    expect(stateOf(world).module).toBe(NEW.sha256);
    expect(pairOf(world)).toEqual(before);
    expect(ensureWorldCert(world.dir, TOKENS)).toEqual(pair);
  });

  it('[lpw-18.1] is byte for byte the same after a restore from the backup', async () => {
    const { world, pair, before } = await refusedWithPair();
    await refusalOf(beforeHost(world, prepareDeps(NEW, fakeHost(world))));
    expect(stateOf(world).upgrading).toBeUndefined();
    expect(programOf(world)).toBe(OLD.sha256);
    expect(pairOf(world)).toEqual(before);
    expect(ensureWorldCert(world.dir, TOKENS)).toEqual(pair);
  });

  it('[lpw-18.1] has no key in the backups after an upgrade', async () => {
    const world = makeWorld();
    const pair = ensureWorldCert(world.dir, TOKENS);
    await openClean(world, NEW);
    expect(existsSync(join(world.backup, 'program-bytes'))).toBe(true);
    expectNoKeyUnder(world.paths.backups, pair);
  });

  it('[lpw-18.1] has no key in the backups after a restore', async () => {
    const { world, pair } = await refusedWithPair();
    await refusalOf(beforeHost(world, prepareDeps(NEW, fakeHost(world))));
    expect(existsSync(join(world.backup, 'program-bytes'))).toBe(true);
    expectNoKeyUnder(world.paths.backups, pair);
  });
});

describe('nameWorld', () => {
  const OTHER_FINGERPRINT = 'b2'.repeat(32);

  /** A world with its certificate, not named yet. */
  function certified(): { world: Fixture; fingerprint: string; named: string } {
    const world = makeWorld();
    const { fingerprint } = ensureWorldCert(world.dir, TOKENS);
    return { world, fingerprint, named: join(world.dir, 'tls', 'named') };
  }

  const name = (
    world: Fixture,
    host: Pick<FakeHost, 'session'>,
    fingerprint: string,
  ): Promise<void> =>
    nameWorld(world.paths, world.id, HOST_AT, fingerprint, prepareDeps(OLD, host));

  it('names the world by its certificate and database, as the owner, in one session', async () => {
    const { world, fingerprint } = certified();
    const host = fakeHost(world);
    await name(world, host, fingerprint);
    const db = `world-${ID}`;
    expect(host.opened).toEqual([{ host: HOST_AT, pem: PEM }]);
    expect(host.calls).toEqual([
      { name: 'nameWorld', db, token: OWNER_TOKEN, names: [`spki:${fingerprint}/${db}`] },
    ]);
    expect(host.closed()).toBe(1);
  });

  it('records exactly the fingerprint and changes no other file', async () => {
    const { world, fingerprint, named } = certified();
    const before = tree(world.dir);
    await name(world, fakeHost(world), fingerprint);
    expect(readFileSync(named, 'utf8')).toBe(fingerprint);
    const { './tls/named': _named, ...rest } = tree(world.dir);
    expect(rest).toEqual(before);
  });

  it('records nothing before the host has taken the name', async () => {
    const { world, fingerprint, named } = certified();
    const seen: boolean[] = [];
    const host = fakeHost(world, {
      onCall: () => {
        seen.push(existsSync(named));
      },
    });
    await name(world, host, fingerprint);
    expect(seen).toEqual([false]);
  });

  it('opens no session when the fingerprint is already on record', async () => {
    const { world, fingerprint, named } = certified();
    writeFileSync(named, fingerprint);
    const before = tree(world.dir);
    const host = fakeHost(world);
    await name(world, host, fingerprint);
    expect(host.opened).toEqual([]);
    expect(tree(world.dir)).toEqual(before);
  });

  it('sends again when another fingerprint is on record, and replaces it', async () => {
    const { world, fingerprint, named } = certified();
    writeFileSync(named, OTHER_FINGERPRINT);
    const host = fakeHost(world);
    await name(world, host, fingerprint);
    expect(host.calls.map(({ names }) => names)).toEqual([[`spki:${fingerprint}/world-${ID}`]]);
    expect(readFileSync(named, 'utf8')).toBe(fingerprint);
  });

  it('refuses without the owner token, sending and recording nothing', async () => {
    const { world, fingerprint } = certified();
    rmSync(join(world.dir, 'owner-token'));
    const before = tree(world.dir);
    const host = fakeHost(world);
    await refusalOf(name(world, host, fingerprint));
    expect(host.calls).toEqual([]);
    expect(tree(world.dir)).toEqual(before);
  });

  it('rejects, closes the session and records nothing when the host refuses', async () => {
    const { world, fingerprint } = certified();
    const before = tree(world.dir);
    const host = fakeHost(world, { refuse: 'nameWorld' });
    const failure = await failureOf(name(world, host, fingerprint));
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toContain(REASON);
    expectNoSecret((failure as Error).message);
    expect(host.closed()).toBe(1);
    expect(tree(world.dir)).toEqual(before);
  });

  const SECOND = `dns:play.example.org:443/world-${ID}`;
  const THIRD = `dns:play.example.org:8443/world-${ID}`;

  const nameWith = (
    world: Fixture,
    host: Pick<FakeHost, 'session'>,
    fingerprint: string,
    more: readonly string[],
    files?: WorldFiles,
  ): Promise<void> =>
    nameWorld(world.paths, world.id, HOST_AT, fingerprint, prepareDeps(OLD, host, files), more);

  const sent = (host: FakeHost): unknown[] => host.calls.map(({ names }) => names);

  it('[lpw-48.3] sends further names after the spki: name, in one call', async () => {
    const { world, fingerprint } = certified();
    const host = fakeHost(world);
    await nameWith(world, host, fingerprint, [SECOND, THIRD]);
    expect(sent(host)).toEqual([[`spki:${fingerprint}/world-${ID}`, SECOND, THIRD]]);
    expect(host.opened).toHaveLength(1);
    expect(host.closed()).toBe(1);
  });

  it.each([
    { more: [SECOND] },
    { more: [SECOND, THIRD] },
  ])('[lpw-48.3] records each further name on a line of its own: $more', async ({ more }) => {
    const { world, fingerprint, named } = certified();
    await nameWith(world, fakeHost(world), fingerprint, more);
    expect(readFileSync(named, 'utf8')).toBe([fingerprint, ...more].join('\n'));
  });

  it('[lpw-48.3] opens no session when the same names are on record', async () => {
    const { world, fingerprint, named } = certified();
    writeFileSync(named, `${fingerprint}\n${SECOND}`);
    const before = tree(world.dir);
    const host = fakeHost(world);
    await nameWith(world, host, fingerprint, [SECOND]);
    expect(host.opened).toEqual([]);
    expect(tree(world.dir)).toEqual(before);
  });

  it('[lpw-48.3] sends again when another further name is on record', async () => {
    const { world, fingerprint, named } = certified();
    writeFileSync(named, `${fingerprint}\n${SECOND}`);
    const host = fakeHost(world);
    await nameWith(world, host, fingerprint, [THIRD]);
    expect(sent(host)).toEqual([[`spki:${fingerprint}/world-${ID}`, THIRD]]);
    expect(readFileSync(named, 'utf8')).toBe(`${fingerprint}\n${THIRD}`);
  });

  it('[lpw-48.3] takes a further name back by naming the world with none', async () => {
    const { world, fingerprint, named } = certified();
    await nameWith(world, fakeHost(world), fingerprint, [SECOND]);
    const host = fakeHost(world);
    await name(world, host, fingerprint);
    expect(sent(host)).toEqual([[`spki:${fingerprint}/world-${ID}`]]);
    expect(readFileSync(named, 'utf8')).toBe(fingerprint);
  });

  it('[lpw-48.3] has no record while the host is told a further name', async () => {
    const { world, fingerprint, named } = certified();
    writeFileSync(named, fingerprint);
    const seen: boolean[] = [];
    const host = fakeHost(world, {
      onCall: () => {
        seen.push(existsSync(named));
      },
    });
    await nameWith(world, host, fingerprint, [SECOND]);
    expect(seen).toEqual([false]);
  });

  it('[lpw-48.3] leaves no record when the host refuses a further name', async () => {
    const { world, fingerprint, named } = certified();
    writeFileSync(named, fingerprint);
    const host = fakeHost(world, { refuse: 'nameWorld' });
    expect(await failureOf(nameWith(world, host, fingerprint, [SECOND]))).toBeInstanceOf(Error);
    expect(sent(host)).toHaveLength(1);
    expect(existsSync(named)).toBe(false);
  });

  it('[lpw-48.3] sends its set after a further name that was taken and not recorded', async () => {
    const { world, fingerprint, named } = certified();
    writeFileSync(named, fingerprint);
    const files: WorldFiles = {
      ...nodeWorldFiles(),
      writeWhole: async () => {
        throw new Error('disk full (test)');
      },
    };
    const taken = fakeHost(world);
    await failureOf(nameWith(world, taken, fingerprint, [SECOND], files));
    expect(sent(taken)).toHaveLength(1);
    const host = fakeHost(world);
    await name(world, host, fingerprint);
    expect(sent(host)).toEqual([[`spki:${fingerprint}/world-${ID}`]]);
    expect(readFileSync(named, 'utf8')).toBe(fingerprint);
  });

  it('[lpw-48.3] has no record while the host is told to take a further name back', async () => {
    const { world, fingerprint, named } = certified();
    writeFileSync(named, `${fingerprint}\n${SECOND}`);
    const seen: boolean[] = [];
    const host = fakeHost(world, {
      onCall: () => {
        seen.push(existsSync(named));
      },
    });
    await name(world, host, fingerprint);
    expect(seen).toEqual([false]);
  });

  it('[lpw-48.3] leaves no record when the host refuses to take a further name back', async () => {
    const { world, fingerprint, named } = certified();
    writeFileSync(named, `${fingerprint}\n${SECOND}`);
    const host = fakeHost(world, { refuse: 'nameWorld' });
    expect(await failureOf(name(world, host, fingerprint))).toBeInstanceOf(Error);
    expect(sent(host)).toHaveLength(1);
    expect(existsSync(named)).toBe(false);
  });

  it('[lpw-48.3] takes a further name back after the host refused to once', async () => {
    const { world, fingerprint, named } = certified();
    writeFileSync(named, `${fingerprint}\n${SECOND}`);
    await failureOf(name(world, fakeHost(world, { refuse: 'nameWorld' }), fingerprint));
    const host = fakeHost(world);
    await name(world, host, fingerprint);
    expect(sent(host)).toEqual([[`spki:${fingerprint}/world-${ID}`]]);
    expect(readFileSync(named, 'utf8')).toBe(fingerprint);
  });

  it('[lpw-48.3] keeps a record of a fingerprint alone when the host refuses another', async () => {
    const { world, fingerprint, named } = certified();
    writeFileSync(named, OTHER_FINGERPRINT);
    const host = fakeHost(world, { refuse: 'nameWorld' });
    expect(await failureOf(name(world, host, fingerprint))).toBeInstanceOf(Error);
    expect(sent(host)).toHaveLength(1);
    expect(readFileSync(named, 'utf8')).toBe(OTHER_FINGERPRINT);
  });
});

// --- the shell dies at any step ---------------------------------------------------------------

interface Life {
  readonly files: WorldFiles;
  readonly session: PrepareDeps['session'];
  died(): boolean;
}

/** A shell that dies in the middle of its `last`-th change and changes nothing after it. */
function shellThatDies(world: Fixture, last: number): Life {
  const real = nodeWorldFiles();
  const host = fakeHost(world);
  let count = 0;
  const change = async (whole: () => Promise<void>, torn: () => void): Promise<void> => {
    count += 1;
    if (count < last) return whole();
    if (count === last) torn();
    throw new Error('the shell died');
  };
  const nothing = (): void => undefined;
  return {
    died: () => count >= last,
    files: {
      copyTree: (from, to) =>
        change(
          () => real.copyTree(from, to),
          () => {
            mkdirSync(to, { recursive: true });
            writeFileSync(join(to, 'program-bytes'), 'half');
          },
        ),
      rename: (from, to) => change(() => real.rename(from, to), nothing),
      removeTree: (path) =>
        change(
          () => real.removeTree(path),
          () => {
            if (!existsSync(path)) return;
            const first = readdirSync(path).sort()[0];
            if (first !== undefined) rmSync(join(path, first), { recursive: true });
          },
        ),
      writeWhole: (path, text) => change(() => real.writeWhole(path, text), nothing),
    },
    session: async (at, pem) => {
      if (count >= last) throw new Error('the shell died');
      const session = await host.session(at, pem);
      const publish = (wasm: Uint8Array) => (): void => {
        writeFileSync(join(world.data, 'program-bytes'), sha256(wasm));
      };
      return {
        ...session,
        createDatabase: (db, token, wasm) =>
          change(() => session.createDatabase(db, token, wasm), publish(wasm)),
        upgradeDatabase: (db, token, wasm) =>
          change(() => session.upgradeDatabase(db, token, wasm), publish(wasm)),
        syncContent: (db, token) => change(() => session.syncContent(db, token), nothing),
      };
    },
  };
}

interface Prepared {
  readonly world: Fixture;
  readonly before: Record<string, string>;
}

/** Open a freshly prepared world to `NEW` with a shell that dies at its 1st, 2nd, … change, and
 *  `check` each; resolves with how many changes an open that lived made. */
async function endAtEveryStep(
  prepare: () => Promise<Prepared>,
  check: (prepared: Prepared) => Promise<void>,
): Promise<number> {
  for (let last = 1; last <= 60; last++) {
    const prepared = await prepare();
    const life = shellThatDies(prepared.world, last);
    const failure = await failureOf(open(prepared.world, prepareDeps(NEW, life, life.files)));
    if (!life.died()) return last - 1;
    expect(failure).toBeInstanceOf(Error);
    await check(prepared);
  }
  throw new Error('no open ran to its end');
}

/** An unmarked world has the data of the module on record as the shell dies; the next open either
 *  restores and refuses, or opens with data and record of one module. */
async function expectPaired({ world, before }: Prepared): Promise<void> {
  expectNoSecretUnder(world.paths.backups);
  const marked = stateOf(world).upgrading !== undefined;
  if (!marked) expect(programOf(world)).toBe(stateOf(world).module);
  const failure = await failureOf(openClean(world, NEW));
  expectNoSecretUnder(world.paths.backups);
  expect(stateOf(world).upgrading).toBeUndefined();
  if (marked) {
    expect(failure).toBeInstanceOf(WorldRefusal);
    expect((failure as WorldRefusal).message.startsWith(CANNOT_OPEN)).toBe(true);
    expect(tree(world.data)).toEqual(before);
    expect(stateOf(world).module).toBe(OLD.sha256);
  } else {
    expect(failure).toBeUndefined();
    expect(stateOf(world).module).toBe(NEW.sha256);
    expect(programOf(world)).toBe(NEW.sha256);
  }
}

describe('a shell that dies', () => {
  it('[lpw-13.5] at any step of an upgrade never pairs one module with the data of the other', async () => {
    const steps = await endAtEveryStep(async () => {
      const world = makeWorld();
      makeBackup(world);
      return { world, before: tree(world.data) };
    }, expectPaired);
    // Copy, old backup, rename, mark, publish, sync, commit.
    expect(steps).toBeGreaterThanOrEqual(7);
  }, 30_000);

  it('[lpw-13.5] at any step of a restore never pairs one module with the data of the other', async () => {
    const steps = await endAtEveryStep(() => refusedUpgrade(), expectPaired);
    // Copy, both renames, the state, the failed data.
    expect(steps).toBeGreaterThanOrEqual(5);
  }, 30_000);
});

// --- file operations --------------------------------------------------------------------------

describe('nodeWorldFiles', () => {
  it('[lpw-13.5] copies files and directories byte for byte', async () => {
    const root = temporaryDirectory();
    const from = join(root, 'from');
    mkdirSync(join(from, 'a', 'empty'), { recursive: true });
    writeFileSync(join(from, 'a', 'bytes'), Buffer.from([0, 255, 128, 10, 13]));
    writeFileSync(join(from, 'nothing'), '');
    await nodeWorldFiles().copyTree(from, join(root, 'to'));
    expect(tree(join(root, 'to'))).toEqual(tree(from));
  });

  posixIt.each([
    { label: 'a file', target: 'file' },
    { label: 'a directory', target: 'directory' },
    { label: 'nothing', target: 'absent' },
  ])('[lpw-13.5] refuses to copy a tree with a link to $label', async ({ target }) => {
    const root = temporaryDirectory();
    writeFileSync(join(root, 'file'), 'outside');
    mkdirSync(join(root, 'directory'));
    mkdirSync(join(root, 'from', 'deep'), { recursive: true });
    symlinkSync(join(root, target), join(root, 'from', 'deep', 'link'));
    await expect(
      nodeWorldFiles().copyTree(join(root, 'from'), join(root, 'to')),
    ).rejects.toBeInstanceOf(Error);
  });

  posixIt('[lpw-13.5] refuses to copy a tree with a socket', async () => {
    const root = temporaryDirectory();
    mkdirSync(join(root, 'from'));
    const server = net.createServer();
    await new Promise<void>((resolve) => {
      server.listen(join(root, 'from', 'socket'), resolve);
    });
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
        }),
    );
    await expect(
      nodeWorldFiles().copyTree(join(root, 'from'), join(root, 'to')),
    ).rejects.toBeInstanceOf(Error);
  });

  it('[lpw-13.5] renames a tree', async () => {
    const root = temporaryDirectory();
    mkdirSync(join(root, 'from'));
    writeFileSync(join(root, 'from', 'file'), 'text');
    const before = tree(join(root, 'from'));
    await nodeWorldFiles().rename(join(root, 'from'), join(root, 'to'));
    expect(tree(join(root, 'to'))).toEqual(before);
    expect(readdirSync(root)).toEqual(['to']);
  });

  it('[lpw-13.5] replaces a file and leaves no scratch file', async () => {
    const root = temporaryDirectory();
    writeFileSync(join(root, 'state.json'), 'a longer text than the next');
    await nodeWorldFiles().writeWhole(join(root, 'state.json'), 'new');
    expect(readFileSync(join(root, 'state.json'), 'utf8')).toBe('new');
    expect(readdirSync(root)).toEqual(['state.json']);
  });

  posixIt('[lpw-13.5] replaces a link rather than write through it', async () => {
    const root = temporaryDirectory();
    const outside = join(temporaryDirectory(), 'outside');
    writeFileSync(outside, 'outside');
    symlinkSync(outside, join(root, 'state.json'));
    await nodeWorldFiles().writeWhole(join(root, 'state.json'), 'new');
    expect(readFileSync(outside, 'utf8')).toBe('outside');
    expect(lstatSync(join(root, 'state.json')).isFile()).toBe(true);
  });

  it('[lpw-13.6] removes a tree, and an absent one is no error', async () => {
    const root = temporaryDirectory();
    mkdirSync(join(root, 'gone', 'deep'), { recursive: true });
    writeFileSync(join(root, 'gone', 'deep', 'file'), 'text');
    writeFileSync(join(root, 'kept'), 'text');
    await nodeWorldFiles().removeTree(join(root, 'gone'));
    await nodeWorldFiles().removeTree(join(root, 'gone'));
    expect(readdirSync(root)).toEqual(['kept']);
  });

  posixIt('[lpw-13.6] removes a link and not what it points to', async () => {
    const root = temporaryDirectory();
    const outside = temporaryDirectory();
    writeFileSync(join(outside, 'file'), 'outside');
    symlinkSync(outside, join(root, 'link'));
    await nodeWorldFiles().removeTree(join(root, 'link'));
    expect(readdirSync(root)).toEqual([]);
    expect(readdirSync(outside)).toEqual(['file']);
  });
});

// --- delete -----------------------------------------------------------------------------------

describe('removeWorld', () => {
  /** A world with a backup and a partial backup. */
  function worldWithBackups(paths: WorldPaths = newPaths(), id: string = ID): Fixture {
    const world = makeWorld({}, paths, id);
    makeBackup(world);
    mkdirSync(`${world.backup}.partial`);
    writeFileSync(join(`${world.backup}.partial`, 'half'), 'half');
    return world;
  }

  it('[lpw-13.6] removes the world, its backup and its partial backup', async () => {
    const world = worldWithBackups();
    await removeWorld(world.paths, world.id, nodeWorldFiles());
    expect(readdirSync(world.paths.worlds)).toEqual([]);
    expect(readdirSync(world.paths.backups)).toEqual([]);
  });

  it('[lpw-13.6] removes a world that has no backup', async () => {
    const world = makeWorld();
    await removeWorld(world.paths, world.id, nodeWorldFiles());
    expect(readdirSync(world.paths.worlds)).toEqual([]);
  });

  it('[lpw-13.6] changes nothing of another world', async () => {
    const world = worldWithBackups();
    const other = worldWithBackups(world.paths, OTHER_ID);
    const parts = [other.dir, other.backup, `${other.backup}.partial`];
    const before = parts.map(tree);
    await removeWorld(world.paths, world.id, nodeWorldFiles());
    expect(parts.map(tree)).toEqual(before);
    expect(readdirSync(world.paths.worlds)).toEqual([OTHER_ID]);
    expect(readdirSync(world.paths.backups).sort()).toEqual([OTHER_ID, `${OTHER_ID}.partial`]);
  });

  it.each([
    '',
    '.',
    '..',
    'a/b',
    '../worlds',
    'A'.repeat(16),
    'a'.repeat(15),
    'a'.repeat(17),
  ])('[lpw-13.6] refuses %j, which is no world id, and removes nothing', async (id) => {
    const { paths } = worldWithBackups();
    // The directory is there, so only the check of the id stands in the way.
    mkdirSync(join(paths.worlds, id), { recursive: true });
    const before = tree(dirname(paths.worlds));
    await refusalOf(removeWorld(paths, id, nodeWorldFiles()));
    expect(tree(dirname(paths.worlds))).toEqual(before);
  });

  it('[lpw-13.6] refuses a world that is not there and keeps what has its name', async () => {
    const world = worldWithBackups();
    rmSync(world.dir, { recursive: true });
    const before = tree(world.paths.backups);
    await refusalOf(removeWorld(world.paths, world.id, nodeWorldFiles()));
    expect(tree(world.paths.backups)).toEqual(before);
  });

  posixIt('[lpw-13.6] refuses a link in the place of a world and removes nothing', async () => {
    const world = worldWithBackups();
    const elsewhere = makeWorld({}, newPaths(), ID);
    rmSync(world.dir, { recursive: true });
    symlinkSync(elsewhere.dir, world.dir);
    const target = tree(elsewhere.dir);
    const before = tree(dirname(world.paths.worlds));
    await refusalOf(removeWorld(world.paths, world.id, nodeWorldFiles()));
    expect(tree(elsewhere.dir)).toEqual(target);
    expect(tree(dirname(world.paths.worlds))).toEqual(before);
  });

  posixIt('[lpw-13.6] removes a world when the worlds directory is reached by a link', async () => {
    const world = worldWithBackups();
    const link = join(temporaryDirectory(), 'worlds');
    symlinkSync(world.paths.worlds, link);
    await removeWorld({ ...world.paths, worlds: link }, world.id, nodeWorldFiles());
    expect(readdirSync(world.paths.worlds)).toEqual([]);
  });

  posixIt.each(['', '.partial'])(
    '[lpw-13.6] unlinks a link at <backups>/<id>%s and keeps its target',
    async (suffix) => {
      const world = makeWorld();
      const outside = temporaryDirectory();
      writeFileSync(join(outside, 'file'), 'outside');
      symlinkSync(outside, `${world.backup}${suffix}`);
      await removeWorld(world.paths, world.id, nodeWorldFiles());
      expect(readdirSync(world.paths.backups)).toEqual([]);
      expect(readdirSync(outside)).toEqual(['file']);
    },
  );

  posixIt("[lpw-13.6] keeps what links inside the world's directory point to", async () => {
    const world = makeWorld();
    const outside = temporaryDirectory();
    mkdirSync(join(outside, 'directory'));
    writeFileSync(join(outside, 'directory', 'file'), 'outside');
    symlinkSync(join(outside, 'directory'), join(world.dir, 'to-directory'));
    symlinkSync(join(outside, 'directory', 'file'), join(world.data, 'to-file'));
    const before = tree(outside);
    await removeWorld(world.paths, world.id, nodeWorldFiles());
    expect(existsSync(world.dir)).toBe(false);
    expect(tree(outside)).toEqual(before);
  });

  it.each([
    { label: 'partial backup cannot be removed', stuckAt: 'removeTree 1' },
    { label: 'backup cannot be renamed', stuckAt: 'rename 1' },
    { label: 'renamed backup cannot be removed', stuckAt: 'removeTree 2' },
  ])('[lpw-13.6] a world whose $label stays listed and unchanged', async ({ stuckAt }) => {
    const world = worldWithBackups();
    const partial = `${world.backup}.partial`;
    const before = tree(world.dir);
    const real = nodeWorldFiles();
    const asked: string[] = [];
    let removals = 0;
    let renames = 0;
    const step = (name: string): void => {
      asked.push(name);
      if (name === stuckAt) throw new Error('the directory is in use');
    };
    const stuck: WorldFiles = {
      ...real,
      removeTree: async (path) => {
        if (path === partial) step(`removeTree ${++removals}`);
        await real.removeTree(path);
      },
      rename: async (from, to) => {
        if (from === world.backup && to === partial) step(`rename ${++renames}`);
        await real.rename(from, to);
      },
    };
    expect(await failureOf(removeWorld(world.paths, world.id, stuck))).toBeInstanceOf(Error);
    expect(asked.at(-1)).toBe(stuckAt);
    expect(tree(world.dir)).toEqual(before);
    expect(listWorlds(world.paths).map(({ id }) => id)).toEqual([ID]);
  });

  it('[lpw-13.6] never removes the backup under its own name, and leaves nothing of it', async () => {
    const world = worldWithBackups();
    const { files, ops } = notedFiles();
    await removeWorld(world.paths, world.id, files);
    expect(ops).toContain(`rename ${world.backup} ${world.backup}.partial`);
    expect(ops).not.toContain(`removeTree ${world.backup}`);
    expect(readdirSync(world.paths.backups)).toEqual([]);
  });

  it('[lpw-13.6] a world whose own removal was cut short cannot be opened, only removed again', async () => {
    const world = makeWorld();
    const real = nodeWorldFiles();
    let torn = 0;
    const cutShort: WorldFiles = {
      ...real,
      removeTree: async (path) => {
        if (path !== world.dir) return real.removeTree(path);
        rmSync(join(world.data, 'program-bytes'));
        torn += 1;
        throw new Error('the shell died');
      },
    };
    expect(await failureOf(removeWorld(world.paths, world.id, cutShort))).toBeInstanceOf(Error);
    expect(torn).toBe(1);
    expect(listWorlds(world.paths).map(({ id, readable }) => [id, readable])).toEqual([
      [ID, false],
    ]);
    const host = fakeHost(world);
    // The embedded module is the one on record, so only the unreadable state stops the open.
    await refusalOf(beforeHost(world, prepareDeps(OLD, host)));
    expect(host.opened).toEqual([]);
    await removeWorld(world.paths, world.id, real);
    expect(readdirSync(world.paths.worlds)).toEqual([]);
  });

  it('[lpw-13.5] a removal cut short in the backup never has the rest of it restored', async () => {
    const { world } = await refusedUpgrade();
    const before = tree(world.dir);
    const real = nodeWorldFiles();
    let torn = 0;
    const cutShort: WorldFiles = {
      ...real,
      // Whichever name the copy has when its removal starts, one child goes and then the shell dies.
      removeTree: async (path) => {
        if (dirname(path) !== world.paths.backups || !existsSync(path)) {
          return real.removeTree(path);
        }
        rmSync(join(path, readdirSync(path).sort()[0]), { recursive: true });
        torn += 1;
        throw new Error('the shell died');
      },
    };
    expect(await failureOf(removeWorld(world.paths, world.id, cutShort))).toBeInstanceOf(Error);
    expect(torn).toBe(1);
    const message = await refusalOf(beforeHost(world, prepareDeps(NEW, fakeHost(world))));
    expect(message.startsWith(CANNOT_OPEN)).toBe(true);
    expect(message).toContain('backup copy is missing');
    expect(tree(world.dir)).toEqual(before);
  });
});

// --- one open: one module, and an end while the session is opening ----------------------------

describe('the steps of one open', () => {
  it('[lpw-13.4] use the module read before the host started, and a later open the new one', async () => {
    const world = makeWorld();
    const host = fakeHost(world);
    let embedded = OLD;
    const deps: PrepareDeps = { ...prepareDeps(OLD, host), module: () => embedded };
    const stateText = (): string => readFileSync(join(world.dir, 'state.json'), 'utf8');
    const before = stateText();
    const steps = worldSteps(world.paths, world.id, deps);
    await steps.beforeHost?.();
    startHost(world);
    embedded = NEW;
    await steps.withHost?.(HOST_AT);
    expect(host.opened).toEqual([]);
    expect(stateText()).toBe(before);
    expect(readdirSync(world.paths.backups)).toEqual([]);

    const data = tree(world.data);
    await open(world, deps);
    expect(tree(world.backup)).toEqual(data);
    expect(host.calls.map(({ name }) => name)).toEqual(['upgradeDatabase', 'syncContent']);
    expect(stateOf(world).module).toBe(NEW.sha256);
  });

  /** Abort an open of `world` to `NEW` while its session is opening, then let the session open. */
  async function abortWhileOpening(world: Fixture): Promise<void> {
    const host = fakeHost(world);
    let finishOpening: () => void = () => undefined;
    const opening = new Promise<void>((resolve) => {
      finishOpening = resolve;
    });
    const session: PrepareDeps['session'] = async (at, pem) => {
      const opened = await host.session(at, pem);
      await opening;
      return opened;
    };
    const state = readFileSync(join(world.dir, 'state.json'), 'utf8');
    const steps = worldSteps(world.paths, world.id, prepareDeps(NEW, { session }));
    await steps.beforeHost?.();
    startHost(world);
    const refused = refusalOf(Promise.resolve(steps.withHost?.(HOST_AT)));
    await vi.waitFor(() => expect(host.opened).toHaveLength(1), { timeout: 3_000, interval: 5 });
    steps.abort?.();
    finishOpening();
    await refused;
    expect(host.closed()).toBeGreaterThanOrEqual(1);
    expect(host.calls).toEqual([]);
    expect(readFileSync(join(world.dir, 'state.json'), 'utf8')).toBe(state);
  }

  it('[lpw-13.1] abort while the session is opening ends a creation with nothing sent or kept', async () => {
    const world = makeWorld({ module: null });
    rmSync(join(world.dir, 'owner-token'));
    await abortWhileOpening(world);
    expect(existsSync(join(world.dir, 'owner-token'))).toBe(false);
  });

  it('[lpw-13.4] abort while the session is opening ends an upgrade with nothing sent or marked', async () => {
    await abortWhileOpening(makeWorld());
  });
});

// --- one call at a time, naming the rule in force ----------------------------------------------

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

/** Let everything that waits on nothing outside run. */
async function settle(): Promise<void> {
  for (let i = 0; i < 20; i += 1) {
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  }
}

const refusedWith = (message: string) => async (): Promise<never> => {
  throw new Error(message);
};

describe('inTurn', () => {
  it('[lpw-14.8] starts a second work only once the first has settled', async () => {
    const dir = temporaryDirectory();
    const first = waiting();
    const order: string[] = [];
    const one = inTurn(dir, async () => {
      order.push('first starts');
      await first.promise;
      order.push('first ends');
    });
    const two = inTurn(dir, async () => {
      order.push('second starts');
    });
    await settle();
    expect(order).toEqual(['first starts']);
    first.resolve();
    await Promise.all([one, two]);
    expect(order).toEqual(['first starts', 'first ends', 'second starts']);
  });

  it('[lpw-14.8] runs three works in call order', async () => {
    const dir = temporaryDirectory();
    const first = waiting();
    const order: number[] = [];
    const works = [
      inTurn(dir, async () => {
        await first.promise;
        order.push(1);
      }),
      inTurn(dir, async () => {
        await settle();
        order.push(2);
      }),
      inTurn(dir, async () => {
        order.push(3);
      }),
    ];
    first.resolve();
    await Promise.all(works);
    expect(order).toEqual([1, 2, 3]);
  });

  it('[lpw-14.8] a rejection reaches its own caller and the next work still runs', async () => {
    const dir = temporaryDirectory();
    const refused = failureOf(inTurn(dir, refusedWith('the first failed (test)')));
    const next = inTurn(dir, async () => 'the second ran');
    expect(await refused).toEqual(new Error('the first failed (test)'));
    expect(await next).toBe('the second ran');
  });

  it('[lpw-14.8] a work on one directory does not wait for one on another', async () => {
    const first = waiting();
    const held = inTurn(temporaryDirectory(), () => first.promise);
    expect(await inTurn(temporaryDirectory(), async () => 7)).toBe(7);
    first.resolve();
    await held;
  });
});

describe('withOwner', () => {
  const DB = `world-${ID}`;

  it("[lpw-14.8] hands over the world's database and owner token, then closes the session", async () => {
    const world = makeWorld();
    const host = fakeHost(world);
    const seen: unknown[] = [];
    const answer = await withOwner(
      world.paths,
      world.id,
      HOST_AT,
      prepareDeps(OLD, host),
      async (session, db, token) => {
        seen.push(db, token, host.closed());
        await session.syncContent(db, token);
        return 'done';
      },
    );
    expect(answer).toBe('done');
    expect(seen).toEqual([DB, OWNER_TOKEN, 0]);
    expect(host.opened).toEqual([{ host: HOST_AT, pem: PEM }]);
    expect(host.calls).toEqual([{ name: 'syncContent', db: DB, token: OWNER_TOKEN }]);
    expect(host.closed()).toBe(1);
  });

  it('[lpw-14.8] closes the session when the work rejects, and says why', async () => {
    const world = makeWorld();
    const host = fakeHost(world);
    const failure = await failureOf(
      withOwner(
        world.paths,
        world.id,
        HOST_AT,
        prepareDeps(OLD, host),
        refusedWith('the work failed (test)'),
      ),
    );
    expect((failure as Error).message).toContain('the work failed (test)');
    expect(host.closed()).toBe(1);
  });

  it('[lpw-14.8] refuses without the owner token and does no work', async () => {
    const world = makeWorld();
    rmSync(join(world.dir, 'owner-token'));
    const work = vi.fn(async (): Promise<void> => undefined);
    await refusalOf(
      withOwner(world.paths, world.id, HOST_AT, prepareDeps(OLD, fakeHost(world)), work),
    );
    expect(work).not.toHaveBeenCalled();
  });
});

describe('the rule in force', () => {
  const change = (
    world: Fixture,
    host: Pick<FakeHost, 'session'>,
    rule: AccessRule,
    admit: readonly string[] = [],
  ): Promise<void> =>
    changeRule(world.paths, world.id, HOST_AT, rule, admit, prepareDeps(OLD, host));
  const admit = (
    world: Fixture,
    host: Pick<FakeHost, 'session'>,
    token: string = PLAYER_TOKEN,
  ): Promise<string | undefined> =>
    admitPlayer(world.paths, world.id, HOST_AT, [token], prepareDeps(OLD, host));

  interface HeldCall {
    readonly rule: AccessRule;
    readonly admit: readonly string[];
    finish(): void;
    fail(): void;
  }

  /** A host whose every `set_world_access` waits for the test to finish it. */
  function heldHost(world: Fixture) {
    const calls: HeldCall[] = [];
    let inFlight = 0;
    let most = 0;
    let rule: AccessRule = 'open';
    const host = fakeHost(world);
    const session: PrepareDeps['session'] = async (at, pem) => ({
      ...(await host.session(at, pem)),
      setAccess: (_db, _token, named, admitted) =>
        new Promise<void>((resolve, reject) => {
          inFlight += 1;
          most = Math.max(most, inFlight);
          calls.push({
            rule: named,
            admit: admitted,
            finish: () => {
              inFlight -= 1;
              rule = named;
              resolve();
            },
            fail: () => {
              inFlight -= 1;
              reject(new PublishRefusal(REASON));
            },
          });
        }),
      ruleInForce: async () => rule,
    });
    return {
      calls,
      session,
      most: () => most,
      /** The rule the world holds. */
      rule: () => rule,
      named: () => calls.map((call) => call.rule),
      sent: (count: number) =>
        vi.waitFor(() => expect(calls).toHaveLength(count), { timeout: 3_000, interval: 5 }),
    };
  }

  it('[lpw-14.8] is open for a world never told one, and then what it was told', async () => {
    const world = makeWorld();
    const host = fakeHost(world);
    expect(ruleInForce(world.dir)).toBe('open');
    await change(world, host, 'password');
    expect(ruleInForce(world.dir)).toBe('password');
    await change(world, host, 'open');
    expect(ruleInForce(world.dir)).toBe('open');
  });

  it('[lpw-14.8] of one world is not that of another', async () => {
    const paths = newPaths();
    const world = makeWorld({}, paths, ID);
    const other = makeWorld({}, paths, OTHER_ID);
    await change(world, fakeHost(world), 'password');
    expect(ruleInForce(other.dir)).toBe('open');
  });

  it('[lpw-14.8] is told to the world as its owner, then read back', async () => {
    const world = makeWorld();
    const host = fakeHost(world);
    await change(world, host, 'password', [PLAYER]);
    const call = { db: `world-${ID}`, token: OWNER_TOKEN };
    expect(host.calls).toEqual([
      { name: 'setAccess', ...call, rule: 'password', admit: [PLAYER] },
      { name: 'ruleInForce', ...call },
    ]);
  });

  it.each([
    'open',
    'allowlist',
  ] as const)('[lpw-14.8] a change to password the host answers with %s is refused', async (holds) => {
    const world = makeWorld();
    await refusalOf(change(world, fakeHost(world, { holds }), 'password'));
  });

  it('[lpw-14.8] is what an admission names', async () => {
    const world = makeWorld();
    const host = fakeHost(world);
    await change(world, host, 'password');
    await admit(world, host);
    expect(host.calls.at(-1)).toMatchObject({
      name: 'setAccess',
      rule: 'password',
      admit: [PLAYER],
    });
  });

  it('[lpw-14.8] a change waits for the admission before it, and the world ends on it', async () => {
    const world = makeWorld();
    const host = heldHost(world);
    const admitted = admit(world, host);
    await host.sent(1);
    const changed = change(world, host, 'password');
    await settle();
    expect(host.named()).toEqual(['open']);
    host.calls[0].finish();
    await host.sent(2);
    host.calls[1].finish();
    await Promise.all([admitted, changed]);
    expect(host.named()).toEqual(['open', 'password']);
    expect(host.rule()).toBe('password');
  });

  it('[lpw-14.8] an admission waits for the change before it and names the new rule', async () => {
    const world = makeWorld();
    const host = heldHost(world);
    const changed = change(world, host, 'password');
    await host.sent(1);
    const admitted = admit(world, host);
    await settle();
    expect(host.calls).toHaveLength(1);
    host.calls[0].finish();
    await host.sent(2);
    host.calls[1].finish();
    await Promise.all([admitted, changed]);
    expect(host.calls[1]).toMatchObject({ rule: 'password', admit: [PLAYER] });
  });

  it('[lpw-14.8] two admissions and a change started together reach the host one at a time', async () => {
    const world = makeWorld();
    const host = heldHost(world);
    const works = [
      admit(world, host),
      change(world, host, 'password'),
      admit(world, host, SECOND_TOKEN),
    ];
    for (let count = 1; count <= 3; count += 1) {
      await host.sent(count);
      await settle();
      host.calls[count - 1].finish();
    }
    await Promise.all(works);
    expect(host.most()).toBe(1);
    const named = host.named();
    const from = named.indexOf('password');
    expect(from).toBeGreaterThanOrEqual(0);
    expect(new Set(named.slice(from))).toEqual(new Set(['password']));
    expect(host.calls.flatMap((call) => call.admit).sort()).toEqual([PLAYER, SECOND_PLAYER]);
    expect(host.rule()).toBe('password');
  });

  it('[lpw-14.8] a refused change does not hold up the next admission', async () => {
    const world = makeWorld();
    const host = heldHost(world);
    const changed = failureOf(change(world, host, 'password'));
    const admitted = admit(world, host);
    await host.sent(1);
    host.calls[0].fail();
    expect(await changed).toBeInstanceOf(Error);
    await host.sent(2);
    host.calls[1].finish();
    expect(await admitted).toBe(PLAYER);
  });

  it('[lpw-14.8] touchPlayed waits its turn and keeps what the work before it wrote', async () => {
    const world = makeWorld();
    const before = stateOf(world);
    const first = waiting();
    const held = inTurn(world.dir, async () => {
      await first.promise;
      writeFileSync(
        join(world.dir, 'state.json'),
        JSON.stringify({ ...before, access: 'password' }),
      );
    });
    const { files, ops } = notedFiles();
    const touched = touchPlayed(world.paths, world.id, NOW, files);
    await settle();
    expect(ops).toEqual([]);
    first.resolve();
    await Promise.all([held, touched]);
    expect(stateOf(world)).toEqual({ ...before, access: 'password', lastPlayed: NOW });
  });

  it('[lpw-14.8] an admission writes its record in the turn of its call', async () => {
    const world = makeWorld();
    const before = stateOf(world);
    const writing = waiting();
    const reached = waiting();
    const real = nodeWorldFiles();
    const slow: WorldFiles = {
      ...real,
      writeWhole: async (path, text) => {
        reached.resolve();
        await writing.promise;
        await real.writeWhole(path, text);
      },
    };
    const admitted = admitPlayer(
      world.paths,
      world.id,
      HOST_AT,
      [PLAYER_TOKEN],
      prepareDeps(OLD, fakeHost(world), slow),
    );
    await reached.promise;
    const { files, ops } = notedFiles();
    const touched = touchPlayed(world.paths, world.id, NOW, files);
    await settle();
    expect(ops).toEqual([]);
    writing.resolve();
    await Promise.all([admitted, touched]);
    expect(stateOf(world)).toEqual({ ...before, player: PLAYER, lastPlayed: NOW });
  });

  // --- the next open ---

  const accessCalls = (host: FakeHost): Call[] =>
    host.calls.filter(({ name }) => name === 'setAccess');

  it('[lpw-14.8] a world left on password is told open before its page may load', async () => {
    const world = makeWorld({ access: 'password' });
    const host = heldHost(world);
    let opened = false;
    const opening = open(world, prepareDeps(OLD, host)).then(() => {
      opened = true;
    });
    await host.sent(1);
    await settle();
    expect(opened).toBe(false);
    expect(host.calls[0]).toMatchObject({ rule: 'open', admit: [] });
    host.calls[0].finish();
    await opening;
    expect(host.calls).toHaveLength(1);
    expect(stateOf(world).access).toBe('password');
  });

  it("[lpw-14.8] a world left on password is told open after its upgrade's publish", async () => {
    const world = makeWorld({ access: 'password' });
    const host = fakeHost(world);
    await open(world, prepareDeps(NEW, host));
    expect(host.calls.map(({ name }) => name).slice(0, 3)).toEqual([
      'upgradeDatabase',
      'syncContent',
      'setAccess',
    ]);
    expect(accessCalls(host).map(({ rule }) => rule)).toEqual(['open']);
  });

  it('[lpw-14.8] an admission after the next open names open again', async () => {
    const world = makeWorld({ access: 'password' });
    const host = fakeHost(world);
    await change(world, host, 'password');
    await open(world, prepareDeps(OLD, host));
    expect(ruleInForce(world.dir)).toBe('open');
    await admit(world, host);
    expect(accessCalls(host).map(({ rule }) => rule)).toEqual(['password', 'open', 'open']);
  });

  it.each([
    { label: 'open', access: 'open' as const },
    { label: 'no choice', access: undefined },
  ])('[lpw-14.8] a world with $label is told no rule when it opens', async ({ access }) => {
    const world = makeWorld(access === undefined ? {} : { access });
    const host = fakeHost(world);
    await open(world, prepareDeps(OLD, host));
    expect(accessCalls(host)).toEqual([]);
  });

  it('[lpw-14.8] a world that cannot be told open does not open', async () => {
    const world = makeWorld({ access: 'password' });
    const host = fakeHost(world, { refuse: 'setAccess' });
    const failure = await failureOf(open(world, prepareDeps(OLD, host)));
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toContain(REASON);
  });
});

describe('writeForUserAlone', () => {
  const KEPT: KeptFile = { name: 'kept', called: 'kept text', a: 'a text', maxBytes: 100 };

  /** A directory whose kept file holds `old`. */
  function kept(): string {
    const dir = temporaryDirectory();
    writeForUserAlone(dir, KEPT, 'old', TOKENS);
    return dir;
  }

  it('[lpw-14.6] with replace puts the new text in the place of the old', () => {
    const dir = kept();
    writeForUserAlone(dir, KEPT, 'new', TOKENS, { replace: true });
    expect(readForUserAlone(dir, KEPT, TOKENS)).toBe('new');
    expect(readdirSync(dir)).toEqual(['kept']);
  });

  posixIt('[lpw-14.6] with replace leaves a file for the user alone, whatever it replaced', () => {
    const dir = kept();
    chmodSync(join(dir, 'kept'), 0o644);
    writeForUserAlone(dir, KEPT, 'new', TOKENS, { replace: true });
    expect(modeOf(join(dir, 'kept'))).toBe(0o600);
  });

  it('[lpw-14.6] with replace keeps the old file when the new one cannot be closed to others', () => {
    const dir = kept();
    const failing: TokenDeps = {
      platform: 'win32',
      run: () => {
        throw new Error('Access is denied.');
      },
    };
    thrownRefusal(() => writeForUserAlone(dir, KEPT, 'new', failing, { replace: true }));
    expect(readFileSync(join(dir, 'kept'), 'utf8')).toBe('old');
    expect(readdirSync(dir)).toEqual(['kept']);
  });

  it.each([
    { label: 'no options', options: undefined },
    { label: 'replace false', options: { replace: false } },
  ])('[lpw-14.6] with $label refuses a file that is there', ({ options }) => {
    const dir = kept();
    thrownRefusal(() => writeForUserAlone(dir, KEPT, 'new', TOKENS, options));
    expect(readFileSync(join(dir, 'kept'), 'utf8')).toBe('old');
  });
});

// --- what may stand in the place of a world's records -----------------------------------------

describe("a world's records", () => {
  const RECORD_MAX_BYTES = 65_536;
  const UNREADABLE = [{ id: ID, name: ID, lastPlayed: null, readable: false }];

  /** Pad `file`, still valid JSON, to `size` bytes. */
  function padTo(world: Fixture, file: string, size: number): void {
    const path = join(world.dir, file);
    writeFileSync(path, readFileSync(path, 'utf8').padEnd(size));
    expect(statSync(path).size).toBe(size);
  }

  const REPLACED = ['state.json', 'world.json'].flatMap((file) => [
    {
      file,
      label: 'a link to a good one',
      replace: (world: Fixture): void => {
        const elsewhere = join(temporaryDirectory(), file);
        cpSync(join(world.dir, file), elsewhere);
        rmSync(join(world.dir, file));
        symlinkSync(elsewhere, join(world.dir, file));
      },
    },
    {
      file,
      label: 'a directory',
      replace: (world: Fixture): void => {
        rmSync(join(world.dir, file));
        mkdirSync(join(world.dir, file));
      },
    },
    {
      file,
      label: 'a good one of 65537 bytes',
      replace: (world: Fixture): void => padTo(world, file, RECORD_MAX_BYTES + 1),
    },
  ]);

  posixIt.each(REPLACED)('[lpw-13.3] $file that is $label is listed unreadable', ({ replace }) => {
    const world = makeWorld();
    replace(world);
    expect(listWorlds(world.paths)).toStrictEqual(UNREADABLE);
  });

  posixIt.each(REPLACED)(
    '[lpw-13.4] $file that is $label refuses the open',
    async ({ replace }) => {
      const world = makeWorld();
      replace(world);
      // The embedded module is the one on record, so only the record stops the open.
      await refusalOf(beforeHost(world, prepareDeps(OLD, fakeHost(world))));
    },
  );

  const READABLE = ['state.json', 'world.json'].flatMap((file) => [
    { file, label: 'of ordinary size', prepare: (): void => undefined },
    {
      file,
      label: 'of 65536 bytes',
      prepare: (world: Fixture): void => padTo(world, file, RECORD_MAX_BYTES),
    },
  ]);

  it.each(READABLE)('[lpw-13.3] a plain $file $label is listed readable', ({ prepare }) => {
    const world = makeWorld();
    prepare(world);
    expect(listWorlds(world.paths)).toStrictEqual([
      { id: ID, name: 'My world', lastPlayed: 1_000, readable: true },
    ]);
  });

  it.each(READABLE)('[lpw-13.4] a plain $file $label lets the open go on', async ({ prepare }) => {
    const world = makeWorld();
    prepare(world);
    await expect(beforeHost(world, prepareDeps(OLD, fakeHost(world)))).resolves.toBeUndefined();
  });

  /** Put a pipe nobody writes to in the place of `file`. A blocked open stops this whole thread,
   *  its timers with it, so after 2 s another process says so and frees the pipe. Returns whether
   *  that was needed. */
  function pipeAt(world: Fixture, file: string): () => boolean {
    const path = join(world.dir, file);
    const waited = join(temporaryDirectory(), 'waited');
    rmSync(path);
    execFileSync('mkfifo', [path]);
    const script = `
      const { closeSync, openSync, writeFileSync } = require('node:fs');
      const [path, waited] = process.argv.slice(1);
      process.stdin.resume().on('end', () => process.exit());
      setTimeout(() => {
        writeFileSync(waited, '');
        setInterval(() => closeSync(openSync(path, 'r+')), 50);
      }, 2_000);
    `;
    const child = spawn(process.execPath, ['-e', script, path, waited], {
      stdio: ['pipe', 'ignore', 'ignore'],
    });
    cleanups.push(async () => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const gone = once(child, 'exit');
      child.kill('SIGKILL');
      await gone;
    });
    return () => existsSync(waited);
  }

  posixIt.each(['state.json', 'world.json'])(
    '[lpw-13.3] a pipe in the place of %s is listed unreadable without waiting on it',
    (file) => {
      const world = makeWorld();
      const waited = pipeAt(world, file);
      const listed = listWorlds(world.paths);
      expect(waited()).toBe(false);
      expect(listed).toStrictEqual(UNREADABLE);
    },
    10_000,
  );

  posixIt.each(['state.json', 'world.json'])(
    '[lpw-13.4] a pipe in the place of %s refuses the open without waiting on it',
    async (file) => {
      const world = makeWorld();
      const waited = pipeAt(world, file);
      await refusalOf(beforeHost(world, prepareDeps(OLD, fakeHost(world))));
      expect(waited()).toBe(false);
    },
    10_000,
  );
});

// --- what a world's own command asks as well ----------------------------------------------------

/** `tree` with each entry's inode and the time it last changed: a rewrite of the same bytes
 *  shows. */
function entriesOf(root: string): Record<string, string> {
  const found: Record<string, string> = {};
  for (const [name, content] of Object.entries(tree(root))) {
    const { ino, mtimeNs } = lstatSync(join(root, name), { bigint: true });
    found[name] = `${ino} ${mtimeNs} ${content}`;
  }
  return found;
}

describe('LISTED_OPEN_LIMIT_MS', () => {
  it('[lpw-17.1] is 300 seconds', () => {
    expect(LISTED_OPEN_LIMIT_MS).toBe(300_000);
  });
});

describe('assertBuildHosts', () => {
  const NO_HOST = 'this build has no host to run a world with';

  /** The path of a file where a build has its host. */
  function hostBinary(): string {
    const path = join(temporaryDirectory(), 'host');
    writeFileSync(path, 'a program');
    return path;
  }

  it('[lpw-17.1] lets a build through once it has read its module', () => {
    const bytes = vi.fn(() => NEW.bytes());
    expect(assertBuildHosts(hostBinary(), () => ({ ...NEW, bytes }))).toBeUndefined();
    expect(bytes).toHaveBeenCalled();
  });

  it('[lpw-17.1] refuses a build with no host binary', () => {
    const missing = join(temporaryDirectory(), 'host');
    const message = thrownRefusal(() => assertBuildHosts(missing, () => NEW));
    expect(message.startsWith(NO_HOST)).toBe(true);
  });

  it('[lpw-17.1] refuses a build that embeds no module, in its own words', () => {
    const empty = temporaryDirectory();
    const words = thrownRefusal(() => embeddedModule(empty));
    expect(thrownRefusal(() => assertBuildHosts(hostBinary(), () => embeddedModule(empty)))).toBe(
      words,
    );
  });

  it('[lpw-17.1] refuses a build whose module is not the one on record, in its own words', () => {
    const dir = temporaryDirectory();
    const description = { sha256: NEW.sha256, profile: 'world', ordinal: NEW.ordinal };
    writeFileSync(join(dir, 'module.json'), JSON.stringify(description));
    writeFileSync(join(dir, 'module.wasm'), OLD.bytes());
    const words = thrownRefusal(() => embeddedModule(dir).bytes());
    expect(thrownRefusal(() => assertBuildHosts(hostBinary(), () => embeddedModule(dir)))).toBe(
      words,
    );
  });
});

describe('newerRefusalAt', () => {
  const ON_NEW: WorldState = {
    name: 'My world',
    module: NEW.sha256,
    ordinal: NEW.ordinal,
    lastPlayed: 1_000,
  };

  /** A directory under no worlds root that holds only a `state.json`, or nothing. */
  function copyWith(text: string | undefined): string {
    const dir = join(temporaryDirectory(), 'a copy');
    mkdirSync(dir);
    if (text !== undefined) writeFileSync(join(dir, 'state.json'), text);
    return dir;
  }

  /** What it answers of `dir` in the build of `module`, having changed no entry there. */
  function askedOnly(dir: string, module: () => EmbeddedModule = () => OLD): string | undefined {
    const before = entriesOf(dir);
    const answer = newerRefusalAt(dir, module);
    expect(entriesOf(dir)).toEqual(before);
    return answer;
  }

  it('[lpw-17.2] says of a copy from a newer build what is said of such a world', () => {
    const world = makeWorld(ON_NEW);
    const answer = askedOnly(copyWith(JSON.stringify(ON_NEW)));
    expect(answer?.startsWith(`${CANNOT_OPEN}: `)).toBe(true);
    expect(answer).toBe(newerRefusal(world.paths, world.id, () => OLD));
  });

  it.each([
    { label: 'a newer build', state: ON_NEW, refused: true },
    { label: 'this build', state: { ...ON_NEW, ordinal: OLD.ordinal }, refused: false },
  ])('[lpw-17.2] equals newerRefusal for a listed world of $label', ({ state, refused }) => {
    const world = makeWorld(state);
    const answer = askedOnly(world.dir);
    expect(answer !== undefined).toBe(refused);
    expect(answer).toBe(newerRefusal(world.paths, world.id, () => OLD));
  });

  it.each([
    { label: 'the same ordinal', ordinal: OLD.ordinal },
    { label: 'a lower ordinal', ordinal: OLD.ordinal - 1 },
    { label: 'no ordinal', ordinal: undefined },
  ])('[lpw-17.2] says nothing of a copy with $label', ({ ordinal }) => {
    expect(askedOnly(copyWith(JSON.stringify({ ...ON_NEW, ordinal })))).toBeUndefined();
  });

  it.each([
    { label: 'missing', text: undefined },
    { label: 'not JSON', text: '{' },
  ])('[lpw-17.2] says nothing of a copy whose state.json is $label', ({ text }) => {
    expect(askedOnly(copyWith(text))).toBeUndefined();
  });

  it('[lpw-17.2] says nothing in a build whose own module cannot be read', () => {
    const module = (): EmbeddedModule => {
      throw new WorldRefusal('this build embeds no module');
    };
    expect(askedOnly(copyWith(JSON.stringify(ON_NEW)), module)).toBeUndefined();
  });
});

describe('putBack', () => {
  interface Restorable {
    readonly world: Fixture;
    /** The copy to put in the place of the world's data. */
    readonly from: string;
    /** The state to record. */
    readonly state: WorldState;
  }

  function restorable(): Restorable {
    const world = makeWorld({ access: 'password', player: PLAYER });
    const from = join(temporaryDirectory(), 'copy');
    mkdirSync(join(from, 'replicas', '2'), { recursive: true });
    mkdirSync(join(from, 'replicas', 'bare'));
    writeFileSync(join(from, 'program-bytes'), NEW.sha256);
    writeFileSync(join(from, 'replicas', '2', 'log'), Buffer.from([128, 10, 13, 255, 0]));
    const state: WorldState = {
      name: 'Another name',
      module: NEW.sha256,
      ordinal: NEW.ordinal,
      lastPlayed: 2_000,
    };
    return { world, from, state };
  }

  const partOf = ({ dir }: Fixture, name: string): string => join(dir, name);

  /** The world has the copy's data and the state, and neither working directory. */
  function expectPutBack({ world, from, state }: Restorable): void {
    expect(tree(world.data)).toEqual(tree(from));
    expect(readFileSync(partOf(world, 'state.json'), 'utf8')).toBe(JSON.stringify(state));
    expect(readdirSync(world.dir).sort()).toEqual([
      'data',
      'keys',
      'owner-token',
      'state.json',
      'world.json',
    ]);
  }

  it.each([
    { label: 'in the place of the data there', present: true },
    { label: 'where there is no data', present: false },
  ])('[lpw-17.2] puts the copy $label and records the state', async ({ present }) => {
    const given = restorable();
    const { world, from, state } = given;
    if (!present) rmSync(world.data, { recursive: true });
    const kept = ['keys', 'owner-token', 'world.json'].map((name) => partOf(world, name));
    const before = [from, ...kept].map(entriesOf);
    await putBack(world.dir, from, state, nodeWorldFiles());
    expectPutBack(given);
    expect([from, ...kept].map(entriesOf)).toEqual(before);
  });

  it.each([
    { label: 'with data there', present: true },
    { label: 'with no data there', present: false },
  ])('[lpw-17.2] takes its file steps in order $label', async ({ present }) => {
    const { world, from, state } = restorable();
    if (!present) rmSync(world.data, { recursive: true });
    const { files, ops } = notedFiles();
    await putBack(world.dir, from, state, files);
    const [restoring, failed] = ['data.restoring', 'data.failed'].map((name) =>
      partOf(world, name),
    );
    expect(ops).toEqual([
      `removeTree ${restoring}`,
      `removeTree ${failed}`,
      `copyTree ${from} ${restoring}`,
      ...(present ? [`rename ${world.data} ${failed}`] : []),
      `rename ${restoring} ${world.data}`,
      `writeWhole ${partOf(world, 'state.json')}`,
      `removeTree ${failed}`,
    ]);
  });

  it('[lpw-17.2] a copy that fails is a CopyRefusal that leaves data and state as they were', async () => {
    const { world, from, state } = restorable();
    const kept = [from, world.data, partOf(world, 'state.json')];
    const before = kept.map(entriesOf);
    const failure = await failureOf(putBack(world.dir, from, state, fullDisk()));
    expect(failure).toBeInstanceOf(CopyRefusal);
    expect((failure as CopyRefusal).message).toBe(diskFull().message);
    expect(kept.map(entriesOf)).toEqual(before);
    expect(existsSync(partOf(world, 'data.restoring'))).toBe(false);
  });

  it.each([
    'removeTree',
    'rename',
    'writeWhole',
  ] as const)('[lpw-17.2] a %s that fails is told as it is', async (step) => {
    const { world, from, state } = restorable();
    const error = diskFull();
    const files: WorldFiles = {
      ...nodeWorldFiles(),
      [step]: async (): Promise<void> => {
        throw error;
      },
    };
    expect(await failureOf(putBack(world.dir, from, state, files))).toBe(error);
  });

  it('[lpw-17.2] cut at any file step, is completed by a second one from the same copy', async () => {
    let steps: number | undefined;
    for (let last = 1; steps === undefined && last <= 20; last += 1) {
      const given = restorable();
      const { world, from, state } = given;
      const before = entriesOf(from);
      const life = shellThatDies(world, last);
      const failure = await failureOf(putBack(world.dir, from, state, life.files));
      expect(entriesOf(from)).toEqual(before);
      if (life.died()) {
        expect(failure).toBeInstanceOf(Error);
        await putBack(world.dir, from, state, nodeWorldFiles());
        expect(entriesOf(from)).toEqual(before);
      } else {
        expect(failure).toBeUndefined();
        steps = last - 1;
      }
      expectPutBack(given);
    }
    // Two removals, the copy, both renames, the state, the replaced data.
    expect(steps).toBe(7);
  }, 30_000);
});
