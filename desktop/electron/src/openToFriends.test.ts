// Opening a world to friends and closing it again: what refuses it, the order of an opening, the
// invite, the end of an opening that is closed part-way, and the owner calls behind the door.
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { type NetworkInterfaceInfo, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FriendsRequest, FriendsStatus } from '../../launcher/src/bridge';
import { worldEntryFromText } from '../../launcher/src/worldEntry';
import { pinned_document } from './core';
import { WorldRefusal } from './host';
import type { BeyondOptions, Endpoint, HostGate } from './hostGate';
import {
  createFriends,
  doorOwner,
  type Friends,
  type FriendsDeps,
  friendsSettings,
  inviteText,
  lanAddresses,
  NO_FRIENDS_WINDOW,
  openRefusal,
  passwordKept,
  requestRefusal,
} from './openToFriends';
import type { OwnerSession } from './publish';
import { certificateFingerprint, ensureWorldCert, selfSignedCertificate } from './worldCert';
import { type DoorAnswer, type HashPassword, keepPassword, keptPassword } from './worldDoor';
import {
  type AccessRule,
  CANNOT_OPEN,
  changeRule,
  type EmbeddedModule,
  inTurn,
  newerRefusal,
  nodeTokenDeps,
  nodeWorldFiles,
  type PrepareDeps,
  type TokenDeps,
  type WorldPaths,
  type WorldState,
} from './worlds';

const ID = '0123456789abcdef';
const DB = `world-${ID}`;
const PORT = 23_456;
const NOW = 1_790_000_123_456;
const HOST_AT: Endpoint = { address: '127.44.5.6', port: 40_123 };
const ADDRESS = '192.168.1.20';
const OTHER_ADDRESS = '10.0.0.5';
const ADDRESSES = [OTHER_ADDRESS, ADDRESS];
const CHOOSE = 'choose who may join first: Open or Password';
const NO_CERTIFICATE = 'this world cannot be opened to friends: ';
const CLOSED_MEANWHILE = 'the world was closed to friends while it was opening';
/** Words that pass, and do not pass, the door; made here so no scan takes them for a credential. */
const RIGHT = Array<string>(4).fill('fern').join(' ');
const WRONG = Array<string>(4).fill('moss').join(' ');
const TICKET = 'Tk-1_'.padEnd(43, 'x');

const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

// --- a world on disk --------------------------------------------------------------------------

const worldKey = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const PEM = worldKey.publicKey.export({ type: 'spki', format: 'pem' }).toString();
const OWNER = '11'.repeat(32);
const PLAYER = '22'.repeat(32);
const JOINER = '33'.repeat(32);
const MINTED = '44'.repeat(32);

function mint(identity: string): string {
  const base64url = (value: object): string =>
    Buffer.from(JSON.stringify(value)).toString('base64url');
  const text = `${base64url({ typ: 'JWT', alg: 'ES256' })}.${base64url({
    hex_identity: identity,
    sub: identity.slice(0, 8),
    iss: 'localhost',
    aud: ['spacetimedb'],
    iat: Math.floor(NOW / 1000),
  })}`;
  const signature = sign('sha256', Buffer.from(text), {
    key: worldKey.privateKey,
    dsaEncoding: 'ieee-p1363',
  });
  return `${text}.${signature.toString('base64url')}`;
}

const OWNER_TOKEN = mint(OWNER);
const MINTED_TOKEN = mint(MINTED);

const TOKENS: TokenDeps =
  process.platform === 'win32'
    ? nodeTokenDeps()
    : {
        platform: process.platform,
        run: () => {
          throw new Error('no command is needed here');
        },
      };

interface Fixture {
  readonly paths: WorldPaths;
  readonly dir: string;
}

function makeWorld(state: Partial<WorldState> = {}): Fixture {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'mr-friends-')));
  cleanups.push(() => {
    rmSync(root, { recursive: true, force: true });
  });
  const paths = { worlds: join(root, 'worlds'), backups: join(root, 'world-backups') };
  const dir = join(paths.worlds, ID);
  mkdirSync(join(dir, 'keys'), { recursive: true });
  const whole: WorldState = {
    name: 'My world',
    module: 'a0'.repeat(32),
    lastPlayed: 1_000,
    ...state,
  };
  writeFileSync(join(dir, 'world.json'), JSON.stringify({ db: DB, port: PORT }));
  writeFileSync(join(dir, 'state.json'), JSON.stringify(whole));
  writeFileSync(join(dir, 'keys', 'id_ecdsa.pub'), PEM);
  writeFileSync(join(dir, 'owner-token'), OWNER_TOKEN, { mode: 0o600 });
  return { paths, dir };
}

const stateOf = (world: Fixture): WorldState =>
  JSON.parse(readFileSync(join(world.dir, 'state.json'), 'utf8')) as WorldState;

/** Make the world's certificate one `ensureWorldCert` refuses, and return its reason. */
function spoilCertificate(world: Fixture): string {
  writeFileSync(join(world.dir, 'tls'), 'a file');
  return certificateRefusal(world);
}

function certificateRefusal(world: Fixture): string {
  try {
    ensureWorldCert(world.dir, TOKENS);
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error('expected the certificate to be refused');
}

// --- the host, the gate and what a test holds -------------------------------------------------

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

const soon = (check: () => void): Promise<void> =>
  vi.waitFor(check, { timeout: 3_000, interval: 5 });

const hash: HashPassword = async (password, salt) =>
  new Uint8Array(createHash('sha256').update(salt).update(password).digest());

interface RigOptions {
  /** Awaited by each `set_world_access` once it was sent. */
  readonly telling?: () => Promise<void>;
  /** Awaited by each `listenBeyond` before it listens. */
  readonly listening?: () => Promise<void>;
  /** Awaited by each close of a listener before it has closed. */
  readonly closing?: () => Promise<void>;
  /** The rule the host says it holds, whatever it was told. */
  readonly holds?: AccessRule;
  readonly live?: readonly string[];
  /** Awaited by each question who is connected before it is answered. */
  readonly counting?: () => Promise<void>;
  readonly admitted?: readonly string[];
  readonly checked?: boolean;
  /** When the own player's admission is over; over already when not given. */
  readonly joined?: Promise<void>;
  /** Whether the friends window is there; it is when not given. */
  readonly beside?: () => boolean;
  /** The build's module; it cannot be read when not given. */
  readonly module?: () => EmbeddedModule;
  /** Served with no player and no window: neither `joined` nor `beside` is given. */
  readonly alone?: boolean;
  /** The host's own certificate and key. */
  readonly certificate?: { readonly certPem: string; readonly keyPem: string };
  /** The authority friends dial. */
  readonly dialled?: string;
}

interface Told {
  readonly db: string;
  readonly token: string;
  readonly rule: AccessRule;
  readonly admit: readonly string[];
}

function rigFor(world: Fixture, options: RigOptions = {}) {
  /** What happened outside the shell, in order. */
  const events: string[] = [];
  const told: Told[] = [];
  const checks: { readonly identity: string; readonly ticket: string }[] = [];
  const asked: BeyondOptions[] = [];
  let rule: AccessRule = 'open';
  let listeners = 0;
  let salts = 0;
  let sessions = 0;
  const session: OwnerSession = {
    minted: { identity: MINTED, token: MINTED_TOKEN },
    createDatabase: async () => undefined,
    upgradeDatabase: async () => undefined,
    syncContent: async () => undefined,
    nameWorld: async () => undefined,
    setAccess: async (db, token, named, admit) => {
      events.push(`told ${named}`);
      told.push({ db, token, rule: named, admit });
      await options.telling?.();
      rule = named;
    },
    ruleInForce: async () => {
      events.push('read back');
      return options.holds ?? rule;
    },
    holdsAdmission: async (_db, _token, identity) =>
      (options.admitted ?? []).includes(identity) ||
      told.some(({ admit }) => admit.includes(identity)),
    liveIdentities: async () => {
      await options.counting?.();
      return [...(options.live ?? [])];
    },
    checkAccountFor: async (_db, _token, identity, ticket) => {
      checks.push({ identity, ticket });
      return options.checked ?? true;
    },
    close: () => undefined,
  };
  const prepare: PrepareDeps = {
    files: nodeWorldFiles(),
    tokens: TOKENS,
    module:
      options.module ??
      (() => {
        throw new WorldRefusal('no module is needed here');
      }),
    nowMs: () => NOW,
    session: async () => {
      sessions += 1;
      return session;
    },
  };
  const gate: Pick<HostGate, 'listenBeyond'> = {
    listenBeyond: async (given) => {
      asked.push(given);
      events.push('listens');
      await options.listening?.();
      listeners += 1;
      let closed = false;
      return {
        close: async () => {
          if (closed) return;
          closed = true;
          await options.closing?.();
          listeners -= 1;
          events.push('listener closed');
        },
        recertify: () => undefined,
      };
    },
  };
  const page = { dir: world.dir, files: ['index.html'] };
  /** What an opening needs with no window beside it. */
  const deps = {
    paths: world.paths,
    id: ID,
    host: HOST_AT,
    gate,
    prepare,
    hash,
    salt: () => {
      salts += 1;
      return new Uint8Array(16).fill(salts);
    },
    nowMs: () => NOW,
    page,
    addresses: () => [...ADDRESSES],
    ...(options.certificate === undefined ? {} : { certificate: options.certificate }),
    ...(options.dialled === undefined ? {} : { dialled: options.dialled }),
  };
  const friends: Friends =
    options.alone === true
      ? createFriends(deps)
      : createFriends({
          ...deps,
          joined: options.joined ?? Promise.resolve(),
          beside: options.beside ?? (() => true),
        });
  return {
    friends,
    deps,
    prepare,
    events,
    told,
    checks,
    asked,
    page,
    listeners: () => listeners,
    /** How many owner sessions were opened. */
    sessions: () => sessions,
  };
}

/** No owner was called, nothing listened, and the world's files are as `before` with no password
 *  record. */
function expectNothingDone(world: Fixture, r: ReturnType<typeof rigFor>, before: WorldState): void {
  expect(r.sessions()).toBe(0);
  expect(r.events).toEqual([]);
  expect(stateOf(world)).toEqual(before);
  expect(keptPassword(world.dir, TOKENS)).toBeUndefined();
}

const OPEN: FriendsRequest = { access: 'open', address: ADDRESS };
const WITH_PASSWORD: FriendsRequest = { access: 'password', address: ADDRESS, password: RIGHT };
const NO_PASSWORD: FriendsRequest = { access: 'password', address: ADDRESS };

/** The message of the `WorldRefusal` that `work` rejects with; it shows neither token nor
 *  password. */
async function refusalOf(work: Promise<unknown>): Promise<string> {
  const failure: unknown = await work.then(
    () => undefined,
    (error: unknown) => error,
  );
  expect(failure).toBeInstanceOf(WorldRefusal);
  const { message } = failure as WorldRefusal;
  expect(message).not.toBe('');
  for (const secret of [OWNER_TOKEN, MINTED_TOKEN, RIGHT]) expect(message).not.toContain(secret);
  return message;
}

const keepRight = (world: Fixture): Promise<void> =>
  keepPassword(world.dir, RIGHT, {
    tokens: TOKENS,
    hash,
    salt: () => new Uint8Array(16).fill(9),
  });

// --- the invite and the addresses -------------------------------------------------------------

describe('inviteText', () => {
  const PIN = 'a1'.repeat(32);

  it('[lpw-14.5] is text the address form accepts, with the address, the world and the pin', () => {
    expect(worldEntryFromText(inviteText(ADDRESS, PORT, DB, PIN))).toEqual({
      ok: true,
      entry: { uri: `wss://${ADDRESS}:${PORT}`, db: DB, fingerprint: PIN },
    });
  });

  it('[lpw-14.5] opens as a world of kind private', () => {
    const read = worldEntryFromText(inviteText(ADDRESS, PORT, DB, PIN));
    if (!read.ok) throw new Error(read.reason);
    const { uri, db, fingerprint = '' } = read.entry;
    const { connection } = JSON.parse(pinned_document(uri, db, fingerprint)) as {
      connection: unknown;
    };
    expect(connection).toEqual({ uri, db, fingerprint, kind: 'private' });
  });
});

describe('lanAddresses', () => {
  const v4 = (address: string, internal = false): NetworkInterfaceInfo => ({
    address,
    netmask: '255.255.255.0',
    family: 'IPv4',
    mac: '00:00:00:00:00:00',
    internal,
    cidr: `${address}/24`,
  });
  const v6: NetworkInterfaceInfo = {
    address: 'fd00::20',
    netmask: 'ffff:ffff:ffff:ffff::',
    family: 'IPv6',
    mac: '00:00:00:00:00:00',
    internal: false,
    cidr: 'fd00::20/64',
    scopeid: 0,
  };

  it('[lpw-14.5] lists each IPv4 address a friend could reach once, sorted', () => {
    const interfaces = {
      lo: [v4('127.0.0.1', true)],
      eth0: [v6, v4(ADDRESS)],
      inner: [v4('172.17.0.1', true)],
      wlan0: [v4(OTHER_ADDRESS), v4(ADDRESS)],
      gone: undefined,
    };
    expect(lanAddresses(interfaces)).toEqual([OTHER_ADDRESS, ADDRESS]);
  });

  it('[lpw-14.5] is empty for a computer on no network', () => {
    expect(lanAddresses({ lo: [v4('127.0.0.1', true)] })).toEqual([]);
  });
});

// --- what refuses an opening ------------------------------------------------------------------

const NO_CHOICE = [
  { label: 'missing', request: { address: ADDRESS } },
  { label: 'null', request: { access: null, address: ADDRESS } },
  { label: 'allowlist', request: { access: 'allowlist', address: ADDRESS } },
] as unknown as readonly { readonly label: string; readonly request: FriendsRequest }[];

describe('openRefusal', () => {
  /** The module of the build that is asked. */
  const BUILD: EmbeddedModule = {
    sha256: 'b0'.repeat(32),
    ordinal: 7,
    bytes: () => {
      throw new Error('no bytes are needed here');
    },
  };
  const refusal = (
    world: Fixture,
    request: FriendsRequest,
    module: () => EmbeddedModule = () => BUILD,
  ): string | undefined =>
    openRefusal(world.paths, ID, request, { tokens: TOKENS, module }, ADDRESSES);

  it.each(NO_CHOICE)('[lpw-14.1] asks the host to choose when access is $label', ({ request }) => {
    expect(refusal(makeWorld(), request)).toBe(CHOOSE);
  });

  it('[lpw-14.1] asks for the choice before it looks at anything else', () => {
    const world = makeWorld();
    spoilCertificate(world);
    const [{ request }] = NO_CHOICE;
    expect(refusal(world, { ...request, address: '203.0.113.9' })).toBe(CHOOSE);
  });

  it('[lpw-14.2] refuses nothing of a good open or password request', () => {
    const world = makeWorld();
    expect(refusal(world, OPEN)).toBeUndefined();
    expect(refusal(world, WITH_PASSWORD)).toBeUndefined();
  });

  it.each([
    '203.0.113.9',
    '0.0.0.0',
    '127.0.0.1',
    '',
  ])("[lpw-14.2] refuses the address %j, which is not one of this computer's", (address) => {
    expect(refusal(makeWorld(), { access: 'open', address })).toEqual(expect.stringMatching(/\S/));
  });

  it('[lpw-14.2] wants a password for the rule password until one is kept', async () => {
    const world = makeWorld();
    expect(refusal(world, NO_PASSWORD)).toEqual(expect.stringMatching(/\S/));
    await keepRight(world);
    expect(refusal(world, NO_PASSWORD)).toBeUndefined();
  });

  it('[lpw-14.2] refuses a password that is too short, even with one kept', async () => {
    const world = makeWorld();
    await keepRight(world);
    expect(refusal(world, { ...NO_PASSWORD, password: RIGHT.slice(0, 7) })).toEqual(
      expect.stringMatching(/\S/),
    );
  });

  it('[lpw-14.9] says why the certificate cannot be made', () => {
    const world = makeWorld();
    const reason = spoilCertificate(world);
    expect(refusal(world, OPEN)).toBe(`${NO_CERTIFICATE}${reason}`);
  });

  it('[lpw-14.9] says why a certificate whose key is gone cannot be used', () => {
    const world = makeWorld();
    ensureWorldCert(world.dir, TOKENS);
    rmSync(join(world.dir, 'tls', 'key.pem'));
    expect(refusal(world, OPEN)).toBe(`${NO_CERTIFICATE}${certificateRefusal(world)}`);
  });

  it('[lpw-14.9] tells of the certificate before the password', () => {
    const world = makeWorld();
    spoilCertificate(world);
    expect(refusal(world, NO_PASSWORD)?.startsWith(NO_CERTIFICATE)).toBe(true);
  });

  /** A world last played on the release after `BUILD`'s; it has no certificate. */
  const newerWorld = (): Fixture => makeWorld({ ordinal: BUILD.ordinal + 1 });

  /** Every entry of the world's directory, with the bytes of each file. */
  function filesOf(world: Fixture): Record<string, string> {
    const found: Record<string, string> = {};
    for (const entry of readdirSync(world.dir, { recursive: true, withFileTypes: true })) {
      const path = join(entry.parentPath, entry.name);
      found[path] = entry.isFile() ? readFileSync(path).toString('base64') : 'directory';
    }
    return found;
  }

  /** What `refusal` answers, having changed nothing of the world. */
  function untouchedRefusal(world: Fixture, request: FriendsRequest): string | undefined {
    const before = filesOf(world);
    const answer = refusal(world, request);
    expect(filesOf(world)).toEqual(before);
    return answer;
  }

  /** `request` is refused in the words for a world of a later release, and changes nothing. */
  function expectNewer(world: Fixture, request: FriendsRequest): void {
    const answer = untouchedRefusal(world, request);
    expect(answer?.startsWith(`${CANNOT_OPEN}: `)).toBe(true);
    expect(answer).toMatch(/last played on a newer version of the game/);
    expect(answer).toBe(newerRefusal(world.paths, ID, () => BUILD));
  }

  function expectCertificateMade(world: Fixture): void {
    for (const name of ['key.pem', 'cert.pem']) {
      expect(existsSync(join(world.dir, 'tls', name))).toBe(true);
    }
  }

  it('[wr261225-a.5] refuses a world of a newer version and makes it no certificate', () => {
    const world = newerWorld();
    expectNewer(world, OPEN);
    expect(existsSync(join(world.dir, 'tls'))).toBe(false);
  });

  it.each([
    {
      label: 'a file in place of tls',
      spoil: (world: Fixture): void => {
        spoilCertificate(world);
      },
    },
    {
      label: 'a certificate whose key is gone',
      spoil: (world: Fixture): void => {
        ensureWorldCert(world.dir, TOKENS);
        rmSync(join(world.dir, 'tls', 'key.pem'));
      },
    },
    {
      label: 'a key file that holds no key',
      spoil: (world: Fixture): void => {
        ensureWorldCert(world.dir, TOKENS);
        writeFileSync(join(world.dir, 'tls', 'key.pem'), 'not one');
      },
    },
    {
      label: 'a key whose certificate is gone',
      spoil: (world: Fixture): void => {
        ensureWorldCert(world.dir, TOKENS);
        rmSync(join(world.dir, 'tls', 'cert.pem'));
      },
    },
  ])('[wr261225-a.5] tells of the newer version, not of $label', ({ spoil }) => {
    const world = newerWorld();
    spoil(world);
    expectNewer(world, OPEN);
  });

  it('[wr261225-a.5] asks for the choice before it tells of the newer version', () => {
    const [{ request }] = NO_CHOICE;
    expect(untouchedRefusal(newerWorld(), request)).toBe(CHOOSE);
  });

  it('[wr261225-a.5] refuses the address before it tells of the newer version', () => {
    const request: FriendsRequest = { access: 'open', address: '203.0.113.9' };
    const answer = untouchedRefusal(newerWorld(), request);
    expect(answer).toEqual(expect.stringMatching(/\S/));
    expect(answer).toBe(refusal(makeWorld(), request));
  });

  it.each([
    { label: 'one given', request: WITH_PASSWORD },
    { label: 'none given and none kept', request: NO_PASSWORD },
  ])('[wr261225-a.5] tells of the newer version under password with $label', ({ request }) => {
    expectNewer(newerWorld(), request);
  });

  it.each([
    { label: 'the same ordinal', state: { ordinal: BUILD.ordinal } },
    { label: 'a lower ordinal', state: { ordinal: BUILD.ordinal - 1 } },
    { label: 'no ordinal', state: {} },
  ])('[wr261225-a.5] makes the certificate of a world with $label', ({ state }) => {
    const world = makeWorld(state);
    expect(refusal(world, OPEN)).toBeUndefined();
    expectCertificateMade(world);
  });

  it('[wr261225-a.5] leaves a state.json that cannot be read to the opening', () => {
    const world = newerWorld();
    writeFileSync(join(world.dir, 'state.json'), '{');
    expect(refusal(world, OPEN)).toBeUndefined();
    expectCertificateMade(world);
  });

  it("[wr261225-a.5] leaves a build's module that cannot be read to the opening", () => {
    const world = newerWorld();
    const module = (): EmbeddedModule => {
      throw new WorldRefusal('this build embeds no module');
    };
    expect(refusal(world, OPEN, module)).toBeUndefined();
    expectCertificateMade(world);
  });
});

describe('friendsSettings', () => {
  const settings = (world: Fixture) => friendsSettings(world.paths, ID, TOKENS, ADDRESSES);

  it('[lpw-14.1] names no choice for a world whose host never made one', () => {
    expect(settings(makeWorld())).toEqual({
      access: null,
      passwordSet: false,
      addresses: ADDRESSES,
      open: null,
    });
  });

  it('[lpw-14.1] names the choice an opening stored, and that a password is kept', async () => {
    const world = makeWorld({ player: PLAYER });
    await rigFor(world).friends.open(WITH_PASSWORD);
    expect(settings(world)).toEqual({
      access: 'password',
      passwordSet: true,
      addresses: ADDRESSES,
      open: null,
    });
  });
});

// --- opening ----------------------------------------------------------------------------------

describe('Friends.open', () => {
  it.each(NO_CHOICE)('[lpw-14.1] opens nothing when access is $label', async ({ request }) => {
    const r = rigFor(makeWorld({ player: PLAYER }));
    expect(await refusalOf(r.friends.open(request))).toBe(CHOOSE);
    expect(r.events).toEqual([]);
    expect(r.friends.status().open).toBeNull();
  });

  it('[lpw-14.2] tells the world the rule, reads it back, and only then listens', async () => {
    const r = rigFor(makeWorld());
    await r.friends.open(OPEN);
    expect(r.events).toEqual(['told open', 'read back', 'listens']);
    expect(r.told[0]).toMatchObject({ db: DB, token: OWNER_TOKEN, rule: 'open' });
  });

  it("[lpw-14.2] listens on the chosen address with the world's port, name and certificate", async () => {
    const world = makeWorld();
    const { certPem, keyPem } = ensureWorldCert(world.dir, TOKENS);
    const r = rigFor(world);
    await r.friends.open(OPEN);
    expect(r.asked).toHaveLength(1);
    expect(r.asked[0]).toMatchObject({
      address: ADDRESS,
      port: PORT,
      names: [`${ADDRESS}:${PORT}`],
      certPem,
      keyPem,
      page: r.page,
    });
    expect(r.asked[0].door).toBeDefined();
  });

  it("[lpw-14.2] opens nothing on an address that is not this computer's", async () => {
    const r = rigFor(makeWorld());
    await refusalOf(r.friends.open({ access: 'open', address: '203.0.113.9' }));
    expect(r.events).toEqual([]);
  });

  it("[lpw-14.5] answers with the invite of the address and the world's certificate", async () => {
    const world = makeWorld();
    const r = rigFor(world);
    const answer = await r.friends.open(OPEN);
    const fingerprint = certificateFingerprint(
      readFileSync(join(world.dir, 'tls', 'cert.pem'), 'utf8'),
    );
    if (fingerprint === undefined) throw new Error('the world has no certificate');
    expect(answer.open).toEqual({
      address: ADDRESS,
      invite: inviteText(ADDRESS, PORT, DB, fingerprint),
    });
    expect(r.friends.status()).toEqual(answer);
  });

  it('[lpw-14.2] with a password keeps its record, not its text', async () => {
    const world = makeWorld({ player: PLAYER });
    await rigFor(world).friends.open(WITH_PASSWORD);
    const record = keptPassword(world.dir, TOKENS);
    if (record === undefined) throw new Error('no password was kept');
    expect(Buffer.from(record.hash)).toEqual(Buffer.from(await hash(RIGHT, record.salt)));
    expect(readFileSync(join(world.dir, 'door-password'), 'utf8')).not.toContain(RIGHT);
  });

  it('[lpw-14.8] under password names the rule and the own player before it listens', async () => {
    const world = makeWorld({ player: PLAYER });
    const before = stateOf(world);
    const r = rigFor(world, { live: [PLAYER] });
    await r.friends.open(WITH_PASSWORD);
    expect(r.told).toEqual([{ db: DB, token: OWNER_TOKEN, rule: 'password', admit: [PLAYER] }]);
    expect(r.events).toEqual(['told password', 'read back', 'listens']);
    expect(stateOf(world)).toEqual({ ...before, access: 'password' });
  });

  it('[lpw-14.2] with a kept password and none given opens and keeps the record', async () => {
    const world = makeWorld({ player: PLAYER });
    await keepRight(world);
    const before = readFileSync(join(world.dir, 'door-password'));
    const r = rigFor(world);
    await r.friends.open(NO_PASSWORD);
    expect(r.listeners()).toBe(1);
    expect(readFileSync(join(world.dir, 'door-password'))).toEqual(before);
  });

  it.each([
    { label: 'a short one', request: { ...NO_PASSWORD, password: RIGHT.slice(0, 7) } },
    { label: 'none given and none kept', request: NO_PASSWORD },
  ])('[lpw-14.2] refuses a password that is $label before any call', async ({ request }) => {
    const world = makeWorld({ player: PLAYER });
    const r = rigFor(world);
    await refusalOf(r.friends.open(request));
    expect(r.events).toEqual([]);
    expect(keptPassword(world.dir, TOKENS)).toBeUndefined();
  });

  it('[lpw-14.8] under password waits for the own player to have joined', async () => {
    const r = rigFor(makeWorld());
    expect(await refusalOf(r.friends.open(WITH_PASSWORD))).toContain(
      "this world's own player has not joined yet",
    );
    expect(r.events).toEqual([]);
  });

  it('[lpw-14.8] under password waits for other players to have left', async () => {
    const r = rigFor(makeWorld({ player: PLAYER }), { live: [PLAYER, JOINER] });
    expect(await refusalOf(r.friends.open(WITH_PASSWORD))).toContain('players are still leaving');
    expect(r.events).toEqual([]);
  });

  it('[lpw-14.8] never listens when the world does not hold the rule it was told', async () => {
    const r = rigFor(makeWorld({ player: PLAYER }), { holds: 'open' });
    await refusalOf(r.friends.open(WITH_PASSWORD));
    expect(r.told[0]?.rule).toBe('password');
    expect(r.asked).toEqual([]);
    expect(r.friends.status().open).toBeNull();
  });

  it("[lpw-14.8] waits its turn among the changes of the world's record", async () => {
    const world = makeWorld();
    const before = stateOf(world);
    const first = waiting();
    const turn = inTurn(world.dir, async () => {
      await first.promise;
      writeFileSync(join(world.dir, 'state.json'), JSON.stringify({ ...before, player: JOINER }));
    });
    const r = rigFor(world);
    const opening = r.friends.open(OPEN);
    await settle();
    expect(r.events).toEqual([]);
    expect(stateOf(world)).toEqual(before);
    first.resolve();
    await Promise.all([turn, opening]);
    expect(stateOf(world)).toEqual({ ...before, player: JOINER, access: 'open' });
  });

  it('[lpw-14.9] listens nowhere and says why when the certificate cannot be made', async () => {
    const world = makeWorld();
    const reason = spoilCertificate(world);
    const r = rigFor(world);
    expect(await refusalOf(r.friends.open(OPEN))).toBe(`${NO_CERTIFICATE}${reason}`);
    expect(r.events).toEqual([]);
  });

  it('[wr261225-a.5] refuses a world newer than its own build, and opens one that is not', async () => {
    const build: EmbeddedModule = {
      sha256: 'b0'.repeat(32),
      ordinal: 7,
      bytes: () => {
        throw new Error('no bytes are needed here');
      },
    };
    const world = makeWorld({ ordinal: build.ordinal + 1 });
    const before = stateOf(world);
    const r = rigFor(world, { module: () => build });
    const words = await refusalOf(r.friends.open(OPEN));
    expect(words.startsWith(`${CANNOT_OPEN}: `)).toBe(true);
    expect(words).toMatch(/last played on a newer version of the game/);
    expectNothingDone(world, r, before);
    expect(existsSync(join(world.dir, 'tls'))).toBe(false);

    const same: WorldState = { ...before, ordinal: build.ordinal };
    writeFileSync(join(world.dir, 'state.json'), JSON.stringify(same));
    await r.friends.open(OPEN);
    expect(r.listeners()).toBe(1);
  });

  it('[lpw-14.2] a listener that cannot open is told, and the world can be opened again', async () => {
    let tries = 0;
    const r = rigFor(makeWorld(), {
      listening: async () => {
        tries += 1;
        if (tries === 1) throw new Error('the port is taken (test)');
      },
    });
    expect(await refusalOf(r.friends.open(OPEN))).toContain('the port is taken (test)');
    expect(r.friends.status().open).toBeNull();
    await r.friends.open(OPEN);
    expect(r.listeners()).toBe(1);
  });

  it('[lpw-14.2] a second opening is refused while the first runs and once it is open', async () => {
    const told = waiting();
    const r = rigFor(makeWorld(), { telling: () => told.promise });
    const first = r.friends.open(OPEN);
    await refusalOf(r.friends.open(OPEN));
    told.resolve();
    await first;
    await refusalOf(r.friends.open(OPEN));
    expect(r.asked).toHaveLength(1);
    expect(r.friends.status().open).not.toBeNull();
  });

  it('[lpw-14.8] under password opens beside the own player and the owner, who may stay', async () => {
    const r = rigFor(makeWorld({ player: PLAYER }), { live: [PLAYER, OWNER] });
    await r.friends.open(WITH_PASSWORD);
    expect(r.told.map(({ admit }) => admit)).toEqual([[PLAYER]]);
    expect(r.listeners()).toBe(1);
  });

  it('[lpw-14.8] under password waits for a third beside the own player and the owner', async () => {
    const r = rigFor(makeWorld({ player: PLAYER }), { live: [PLAYER, OWNER, JOINER] });
    expect(await refusalOf(r.friends.open(WITH_PASSWORD))).toContain('players are still leaving');
    expect(r.events).toEqual([]);
  });

  it('[lpw-14.4] closes the listener it made when the opening then fails', async () => {
    const world = makeWorld();
    const file = join(world.dir, 'state.json');
    let whole: string | undefined;
    const r = rigFor(world, {
      listening: async () => {
        if (whole !== undefined) return;
        whole = readFileSync(file, 'utf8');
        writeFileSync(file, 'not a state');
      },
    });
    await refusalOf(r.friends.open(OPEN));
    expect(r.asked).toHaveLength(1);
    expect(r.listeners()).toBe(0);
    writeFileSync(file, whole ?? '');
    expect(r.friends.status().open).toBeNull();
    await r.friends.open(OPEN);
    expect(r.listeners()).toBe(1);
  });
});

describe('Friends.open, the choice it records', () => {
  it('[lpw-14.8] says password before the world is told password', async () => {
    const world = makeWorld({ player: PLAYER, access: 'open' });
    const recorded: unknown[] = [];
    const r = rigFor(world, {
      telling: async () => {
        recorded.push(stateOf(world).access);
      },
    });
    await r.friends.open(WITH_PASSWORD);
    expect(recorded).toEqual(['password']);
  });

  it('[lpw-14.8] says open only once the world took the rule open', async () => {
    const world = makeWorld({ access: 'password' });
    const recorded: unknown[] = [];
    const r = rigFor(world, {
      telling: async () => {
        recorded.push(stateOf(world).access);
      },
    });
    await r.friends.open(OPEN);
    expect(recorded).toEqual(['password']);
    expect(stateOf(world).access).toBe('open');
  });

  it.each<{ label: string; options: RigOptions }>([
    {
      label: 'cannot be told open',
      options: {
        telling: async () => {
          throw new Error('no answer (test)');
        },
      },
    },
    { label: 'answers that it still holds password', options: { holds: 'password' } },
  ])('[lpw-14.8] still says password when the world $label', async ({ options }) => {
    const world = makeWorld({ access: 'password' });
    const r = rigFor(world, options);
    await refusalOf(r.friends.open(OPEN));
    expect(r.told.map(({ rule }) => rule)).toEqual(['open']);
    expect(stateOf(world).access).toBe('password');
  });

  it('[lpw-14.8] still says password when closed while the world is told open', async () => {
    const world = makeWorld({ access: 'password' });
    const telling = waiting();
    const r = rigFor(world, { telling: () => telling.promise });
    const refused = refusalOf(r.friends.open(OPEN));
    await soon(() => expect(r.told).toHaveLength(1));
    const close = r.friends.close();
    telling.resolve();
    expect(await refused).toBe(CLOSED_MEANWHILE);
    await close;
    expect(stateOf(world).access).toBe('password');
  });
});

describe('Friends.open, before the own player has joined', () => {
  it('[lpw-14.8] under password does nothing until then, and names who joined meanwhile', async () => {
    const world = makeWorld();
    const before = stateOf(world);
    const joined = waiting();
    const r = rigFor(world, { joined: joined.promise });
    const opening = r.friends.open(WITH_PASSWORD);
    // Its outcome is read below; a refusal before that must not count as unhandled.
    opening.catch(() => undefined);
    await settle();
    expectNothingDone(world, r, before);

    writeFileSync(join(world.dir, 'state.json'), JSON.stringify({ ...before, player: PLAYER }));
    joined.resolve();
    expect((await opening).open).not.toBeNull();
    expect(r.told).toEqual([{ db: DB, token: OWNER_TOKEN, rule: 'password', admit: [PLAYER] }]);
  });

  it('[lpw-14.8] under open does not wait', async () => {
    const r = rigFor(makeWorld(), { joined: waiting().promise });
    expect((await r.friends.open(OPEN)).open).not.toBeNull();
    expect(r.listeners()).toBe(1);
  });

  it('[lpw-14.4] a close ends the wait, though nobody ever joins', async () => {
    const world = makeWorld({ player: PLAYER });
    const before = stateOf(world);
    const r = rigFor(world, { joined: waiting().promise });
    const refused = refusalOf(r.friends.open(WITH_PASSWORD));
    await settle();
    await r.friends.close();
    expect(await refused).toBe(CLOSED_MEANWHILE);
    expectNothingDone(world, r, before);
    await r.friends.open(OPEN);
    expect(r.listeners()).toBe(1);
  });

  it('[lpw-14.4] an opening closed while it waited does nothing once the player joins', async () => {
    const world = makeWorld({ player: PLAYER });
    const before = stateOf(world);
    const joined = waiting();
    const r = rigFor(world, { joined: joined.promise });
    const refused = refusalOf(r.friends.open(WITH_PASSWORD));
    await settle();
    await r.friends.close();
    joined.resolve();
    await refused;
    await settle();
    expectNothingDone(world, r, before);
  });
});

describe('Friends.open, beside its friends window', () => {
  it.each([
    { access: 'open', request: OPEN },
    { access: 'password', request: WITH_PASSWORD },
  ])('[lpw-14.4] is refused without one, and works with one: $access', async ({ request }) => {
    const world = makeWorld({ player: PLAYER });
    const before = stateOf(world);
    let beside = false;
    const r = rigFor(world, { beside: () => beside });
    expect(await refusalOf(r.friends.open(request))).toBe(NO_FRIENDS_WINDOW);
    expectNothingDone(world, r, before);
    expect(r.friends.status().open).toBeNull();
    beside = true;
    await r.friends.open(request);
    expect(r.listeners()).toBe(1);
  });

  it('[lpw-14.4] does nothing when the window went while it waited for the player', async () => {
    const world = makeWorld({ player: PLAYER });
    const before = stateOf(world);
    const joined = waiting();
    let beside = true;
    const r = rigFor(world, { joined: joined.promise, beside: () => beside });
    const refused = refusalOf(r.friends.open(WITH_PASSWORD));
    await settle();
    beside = false;
    joined.resolve();
    expect(await refused).toBe(CLOSED_MEANWHILE);
    expectNothingDone(world, r, before);
    expect(r.friends.status().open).toBeNull();
  });

  it('[lpw-14.4] never listens when the window went while the world was told its rule', async () => {
    let beside = true;
    const r = rigFor(makeWorld(), {
      beside: () => beside,
      telling: async () => {
        beside = false;
      },
    });
    expect(await refusalOf(r.friends.open(OPEN))).toBe(CLOSED_MEANWHILE);
    expect(r.told).toHaveLength(1);
    expect(r.asked).toEqual([]);
    expect(r.friends.status().open).toBeNull();
  });

  it('[lpw-14.4] closes the listener when the window went while it was made', async () => {
    let beside = true;
    const r = rigFor(makeWorld(), {
      beside: () => beside,
      listening: async () => {
        beside = false;
      },
    });
    expect(await refusalOf(r.friends.open(OPEN))).toBe(CLOSED_MEANWHILE);
    expect(r.asked).toHaveLength(1);
    expect(r.listeners()).toBe(0);
    expect(r.friends.status().open).toBeNull();
  });
});

// --- closing ----------------------------------------------------------------------------------

describe('Friends.close', () => {
  it('[lpw-14.4] closes the listener, and the world can be opened again', async () => {
    const r = rigFor(makeWorld());
    await r.friends.open(OPEN);
    await r.friends.close();
    expect(r.listeners()).toBe(0);
    expect(r.friends.status().open).toBeNull();
    await r.friends.open(OPEN);
    expect(r.asked).toHaveLength(2);
    expect(r.listeners()).toBe(1);
  });

  it('[lpw-14.4] resolves only once the listener has closed', async () => {
    const closing = waiting();
    const r = rigFor(makeWorld(), { closing: () => closing.promise });
    await r.friends.open(OPEN);
    let closed = false;
    const close = r.friends.close().then(() => {
      closed = true;
    });
    await settle();
    expect(closed).toBe(false);
    closing.resolve();
    await close;
    expect(r.listeners()).toBe(0);
  });

  it('[lpw-14.4] resolves with nothing open', async () => {
    const r = rigFor(makeWorld());
    await expect(r.friends.close()).resolves.toBeUndefined();
    expect(r.events).toEqual([]);
  });

  it.each([
    { label: 'no password is kept', kept: false },
    { label: 'another record is kept', kept: true },
  ])('[lpw-14.4] while the owner is asked who is connected changes nothing: $label', async ({
    kept,
  }) => {
    const world = makeWorld({ player: PLAYER });
    if (kept) await keepRight(world);
    const before = { state: stateOf(world), record: keptPassword(world.dir, TOKENS) };
    const asking = waiting();
    const answer = waiting();
    const r = rigFor(world, {
      live: [PLAYER],
      counting: () => {
        asking.resolve();
        return answer.promise;
      },
    });
    const refused = refusalOf(r.friends.open(WITH_PASSWORD));
    await asking.promise;
    const close = r.friends.close();
    answer.resolve();
    expect(await refused).toBe(CLOSED_MEANWHILE);
    await close;
    expect(keptPassword(world.dir, TOKENS)).toEqual(before.record);
    expect(stateOf(world)).toEqual(before.state);
    expect(r.events).toEqual([]);
  });

  it('[lpw-14.4] ends an opening that is still telling the world its rule', async () => {
    const told = waiting();
    const r = rigFor(makeWorld(), { telling: () => told.promise });
    const refused = refusalOf(r.friends.open(OPEN));
    await soon(() => expect(r.told).toHaveLength(1));
    const close = r.friends.close().then(() => r.listeners());
    await settle();
    told.resolve();
    await refused;
    expect(await close).toBe(0);
    await settle();
    expect(r.listeners()).toBe(0);
    expect(r.friends.status().open).toBeNull();
  });

  it('[lpw-14.4] closes the listener an opening was still making, before it resolves', async () => {
    const listening = waiting();
    const r = rigFor(makeWorld(), { listening: () => listening.promise });
    const refused = refusalOf(r.friends.open(OPEN));
    await soon(() => expect(r.asked).toHaveLength(1));
    const close = r.friends.close().then(() => {
      r.events.push('close resolved');
    });
    await settle();
    listening.resolve();
    await Promise.all([refused, close]);
    expect(r.events.slice(-2)).toEqual(['listener closed', 'close resolved']);
    expect(r.listeners()).toBe(0);
    expect(r.friends.status().open).toBeNull();
  });
});

// --- the door the listener is given -----------------------------------------------------------

describe('the door of an open world', () => {
  type Rig = ReturnType<typeof rigFor>;

  /** What the door the last listener was given answers a joiner who sends `password`. */
  async function knock(r: Rig, password: string): Promise<DoorAnswer> {
    const door = r.asked.at(-1)?.door;
    if (door === undefined) throw new Error('the listener was given no door');
    return door.answer({ address: '192.168.1.50', body: JSON.stringify({ password }) });
  }

  it('[lpw-14.6] admits a joiner with the right password under the rule password', async () => {
    const r = rigFor(makeWorld({ player: PLAYER }));
    await r.friends.open(WITH_PASSWORD);
    const { status, body } = await knock(r, RIGHT);
    expect(status).toBe(200);
    expect(JSON.parse(body)).toEqual({ rule: 'password', admitted: true, token: MINTED_TOKEN });
    expect(r.told.at(-1)).toEqual({
      db: DB,
      token: OWNER_TOKEN,
      rule: 'password',
      admit: [MINTED],
    });
  });

  it('[lpw-14.6] admits nobody for a wrong password', async () => {
    const r = rigFor(makeWorld({ player: PLAYER }));
    await r.friends.open(WITH_PASSWORD);
    expect((await knock(r, WRONG)).status).toBe(403);
    expect(r.told).toHaveLength(1);
  });

  it('[lpw-14.6] still counts the wrong passwords of before a close and a reopening', async () => {
    const r = rigFor(makeWorld({ player: PLAYER }));
    await r.friends.open(WITH_PASSWORD);
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      expect((await knock(r, WRONG)).status).toBe(403);
    }
    await r.friends.close();
    await r.friends.open(NO_PASSWORD);
    expect((await knock(r, RIGHT)).status).toBe(429);
  });

  it('[lpw-14.4] answers that it is closed once the world is closed to friends', async () => {
    const r = rigFor(makeWorld());
    await r.friends.open(OPEN);
    expect((await knock(r, RIGHT)).status).toBe(200);
    await r.friends.close();
    const { status, body } = await knock(r, RIGHT);
    expect(status).toBe(503);
    expect(JSON.parse(body)).toEqual({ error: 'closed' });
  });
});

describe('doorOwner', () => {
  const ownerOf = (world: Fixture, options: RigOptions = {}) => {
    const r = rigFor(world, options);
    return { ...r, owner: doorOwner(world.paths, ID, HOST_AT, r.prepare) };
  };

  it('[lpw-14.8] an admission waits for a rule change before it and names the new rule', async () => {
    const world = makeWorld();
    const first = waiting();
    const r = ownerOf(world, { telling: () => first.promise });
    const changed = changeRule(world.paths, ID, HOST_AT, 'password', [], r.prepare);
    await soon(() => expect(r.told).toHaveLength(1));
    const admitted = r.owner.admit(JOINER);
    await settle();
    expect(r.told).toHaveLength(1);
    first.resolve();
    await changed;
    expect(await admitted).toEqual({ identity: JOINER });
    expect(r.told.slice(1)).toEqual([
      { db: DB, token: OWNER_TOKEN, rule: 'password', admit: [JOINER] },
    ]);
  });

  it('[lpw-14.8] an admission names open for a world never told another rule', async () => {
    const r = ownerOf(makeWorld());
    await r.owner.admit(JOINER);
    expect(r.told.map(({ rule }) => rule)).toEqual(['open']);
  });

  it('[lpw-14.6] admits a new identity when given none, and gives its token', async () => {
    const r = ownerOf(makeWorld());
    expect(await r.owner.admit(undefined)).toEqual({ identity: MINTED, token: MINTED_TOKEN });
    expect(r.told.map(({ admit }) => admit)).toEqual([[MINTED]]);
  });

  it('[lpw-14.6] asks the world who is admitted', async () => {
    const { owner } = ownerOf(makeWorld(), { admitted: [JOINER] });
    expect(await owner.admitted(JOINER)).toBe(true);
    expect(await owner.admitted(PLAYER)).toBe(false);
  });

  it('[lpw-14.7] relays a ticket for a new identity when given none, and gives its token', async () => {
    const r = ownerOf(makeWorld());
    expect(await r.owner.checkAccount(undefined, TICKET)).toEqual({
      checked: true,
      token: MINTED_TOKEN,
    });
    expect(r.checks).toEqual([{ identity: MINTED, ticket: TICKET }]);
  });

  it('[lpw-14.7] relays a ticket for the identity it was given, with no token', async () => {
    const r = ownerOf(makeWorld(), { checked: false });
    expect(await r.owner.checkAccount(JOINER, TICKET)).toEqual({ checked: false });
    expect(r.checks).toEqual([{ identity: JOINER, ticket: TICKET }]);
  });
});

// --- a world served with no player and no window ------------------------------------------------

const NOT_AN_ADDRESS = "choose one of this computer's addresses to listen on";
const STILL_LEAVING = 'players are still leaving; try again in a moment';

const aloneFor = (world: Fixture, options: RigOptions = {}): ReturnType<typeof rigFor> =>
  rigFor(world, { ...options, alone: true });

/** The host's own key, and a chain file whose first certificate is over it. */
function ownPair(): { readonly certPem: string; readonly keyPem: string } {
  const newKey = (): string =>
    generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
      .privateKey.export({ type: 'pkcs8', format: 'pem' })
      .toString();
  const keyPem = newKey();
  return {
    keyPem,
    certPem: `${selfSignedCertificate(keyPem)}${selfSignedCertificate(newKey())}`,
  };
}

/** What the invite of an open world holds. */
function inviteOf(answer: FriendsStatus): unknown {
  if (answer.open === null) throw new Error('the world is not open to friends');
  return JSON.parse(answer.open.invite) as unknown;
}

const certMade = (world: Fixture): boolean => existsSync(join(world.dir, 'tls'));

describe('requestRefusal', () => {
  it.each(NO_CHOICE)('[lpw-17.7] asks the host to choose when access is $label', ({ request }) => {
    expect(requestRefusal(request, ADDRESSES)).toBe(CHOOSE);
  });

  it('[lpw-17.7] asks for the choice before it looks at the address', () => {
    const [{ request }] = NO_CHOICE;
    expect(requestRefusal({ ...request, address: '203.0.113.9' }, ADDRESSES)).toBe(CHOOSE);
  });

  it.each(['open', 'password'] as const)('[lpw-17.7] wants a listed address under %s', (access) => {
    expect(requestRefusal({ access, address: ADDRESS }, ADDRESSES)).toBeUndefined();
    expect(requestRefusal({ access, address: '203.0.113.9' }, ADDRESSES)).toBe(NOT_AN_ADDRESS);
    expect(requestRefusal({ access, address: ADDRESS }, [])).toBe(NOT_AN_ADDRESS);
  });
});

describe('passwordKept', () => {
  it('[lpw-17.7] is true once a password is kept', async () => {
    const world = makeWorld();
    expect(passwordKept(world.dir, TOKENS)).toBe(false);
    await keepRight(world);
    expect(passwordKept(world.dir, TOKENS)).toBe(true);
  });

  it('[lpw-17.7] is false for a record that cannot be used', async () => {
    const world = makeWorld();
    await keepRight(world);
    writeFileSync(join(world.dir, 'door-password'), '{');
    expect(passwordKept(world.dir, TOKENS)).toBe(false);
  });
});

describe("openRefusal, with the host's own certificate", () => {
  /** The module of the build that is asked. */
  const BUILD: EmbeddedModule = {
    sha256: 'b0'.repeat(32),
    ordinal: 7,
    bytes: () => {
      throw new Error('no bytes are needed here');
    },
  };
  const refusal = (world: Fixture, request: FriendsRequest, given = true): string | undefined =>
    openRefusal(
      world.paths,
      ID,
      request,
      { tokens: TOKENS, module: () => BUILD },
      ADDRESSES,
      given,
    );

  /** Every entry of the world's directory: its bytes, its inode and when it last changed. */
  function entriesOf(world: Fixture): Record<string, string> {
    const names = ['.', ...readdirSync(world.dir, { recursive: true, encoding: 'utf8' })];
    return Object.fromEntries(
      names.map((name) => {
        const path = join(world.dir, name);
        const stat = lstatSync(path, { bigint: true });
        const text = stat.isFile() ? readFileSync(path).toString('base64') : 'directory';
        return [name, `${stat.ino} ${stat.mtimeNs} ${text}`];
      }),
    );
  }

  /** What is answered of `request`, having changed nothing of the world. */
  function untouchedRefusal(world: Fixture, request: FriendsRequest): string | undefined {
    const before = entriesOf(world);
    const answer = refusal(world, request);
    expect(entriesOf(world)).toEqual(before);
    return answer;
  }

  it.each([
    { access: 'open', request: OPEN },
    { access: 'password', request: WITH_PASSWORD },
  ])('[lpw-17.5] makes the world no certificate under $access', ({ request }) => {
    const world = makeWorld();
    expect(untouchedRefusal(world, request)).toBeUndefined();
    expect(certMade(world)).toBe(false);
    expect(refusal(world, request, false)).toBeUndefined();
    expect(certMade(world)).toBe(true);
  });

  it("[lpw-17.5] does not refuse for the world's own damaged key", () => {
    const world = makeWorld();
    ensureWorldCert(world.dir, TOKENS);
    writeFileSync(join(world.dir, 'tls', 'key.pem'), 'not one');
    expect(untouchedRefusal(world, OPEN)).toBeUndefined();
    expect(refusal(world, OPEN, false)).toBe(`${NO_CERTIFICATE}${certificateRefusal(world)}`);
  });

  it('[lpw-17.5] refuses a world of a newer version', () => {
    const world = makeWorld({ ordinal: BUILD.ordinal + 1 });
    const answer = untouchedRefusal(world, OPEN);
    expect(answer?.startsWith(`${CANNOT_OPEN}: `)).toBe(true);
    expect(answer).toBe(newerRefusal(world.paths, ID, () => BUILD));
  });

  it('[lpw-17.5] refuses no choice and a foreign address in their own words', () => {
    const [{ request }] = NO_CHOICE;
    expect(untouchedRefusal(makeWorld(), request)).toBe(CHOOSE);
    const foreign: FriendsRequest = { access: 'open', address: '203.0.113.9' };
    expect(untouchedRefusal(makeWorld(), foreign)).toBe(NOT_AN_ADDRESS);
  });

  it.each([
    { label: 'none given and none kept', request: NO_PASSWORD },
    { label: 'a short one', request: { ...NO_PASSWORD, password: RIGHT.slice(0, 7) } },
  ])('[lpw-17.5] refuses a password that is $label as without one', ({ request }) => {
    const answer = untouchedRefusal(makeWorld(), request);
    expect(answer).toEqual(expect.stringMatching(/\S/));
    expect(answer).toBe(refusal(makeWorld(), request, false));
  });

  it('[lpw-17.5] takes the password that is kept', async () => {
    const world = makeWorld();
    await keepRight(world);
    expect(untouchedRefusal(world, NO_PASSWORD)).toBeUndefined();
  });
});

describe('inviteText with no fingerprint', () => {
  it('[lpw-17.5] is the address and the world alone, as the address form accepts it', () => {
    const text = inviteText(ADDRESS, PORT, DB);
    const entry = { uri: `wss://${ADDRESS}:${PORT}`, db: DB };
    expect(JSON.parse(text)).toStrictEqual(entry);
    expect(worldEntryFromText(text)).toStrictEqual({ ok: true, entry });
  });
});

describe('Friends.open with no player and no window, under open', () => {
  it('[lpw-17.1] tells the world the rule, reads it back, listens and records it', async () => {
    const world = makeWorld();
    const before = stateOf(world);
    const r = aloneFor(world);
    const answer = await r.friends.open(OPEN);
    expect(r.events).toEqual(['told open', 'read back', 'listens']);
    expect(r.told).toEqual([{ db: DB, token: OWNER_TOKEN, rule: 'open', admit: [] }]);
    expect(stateOf(world)).toEqual({ ...before, access: 'open' });
    expect(r.friends.status()).toEqual(answer);
  });

  it('[lpw-17.1] opens beside whoever is connected', async () => {
    const r = aloneFor(makeWorld(), { live: [JOINER] });
    await r.friends.open(OPEN);
    expect(r.listeners()).toBe(1);
  });

  it('[lpw-17.1] closed while the world is told its rule, never listens', async () => {
    const telling = waiting();
    const r = aloneFor(makeWorld(), { telling: () => telling.promise });
    const refused = refusalOf(r.friends.open(OPEN));
    await soon(() => expect(r.told).toHaveLength(1));
    const close = r.friends.close();
    telling.resolve();
    expect(await refused).toBe(CLOSED_MEANWHILE);
    await close;
    await settle();
    expect(r.asked).toEqual([]);
    expect(r.friends.status().open).toBeNull();
  });

  it('[lpw-17.1] closed while it starts to listen, leaves no listener', async () => {
    const listening = waiting();
    const r = aloneFor(makeWorld(), { listening: () => listening.promise });
    const refused = refusalOf(r.friends.open(OPEN));
    await soon(() => expect(r.asked).toHaveLength(1));
    const close = r.friends.close();
    listening.resolve();
    expect(await refused).toBe(CLOSED_MEANWHILE);
    await close;
    expect(r.listeners()).toBe(0);
  });
});

describe('Friends.open with no player and no window, under password', () => {
  it.each(NO_CHOICE)('[lpw-17.7] opens nothing when access is $label', async ({ request }) => {
    const world = makeWorld();
    const before = stateOf(world);
    const r = aloneFor(world);
    expect(await refusalOf(r.friends.open(request))).toBe(CHOOSE);
    expectNothingDone(world, r, before);
  });

  it('[lpw-17.7] admits nobody when no player is on record, and then listens', async () => {
    const world = makeWorld();
    const before = stateOf(world);
    const r = aloneFor(world);
    await r.friends.open(WITH_PASSWORD);
    expect(r.told).toEqual([{ db: DB, token: OWNER_TOKEN, rule: 'password', admit: [] }]);
    expect(r.events).toEqual(['told password', 'read back', 'listens']);
    expect(stateOf(world)).toEqual({ ...before, access: 'password' });
  });

  it('[lpw-17.7] keeps the password as its record, not its text', async () => {
    const world = makeWorld();
    await aloneFor(world).friends.open(WITH_PASSWORD);
    const record = keptPassword(world.dir, TOKENS);
    if (record === undefined) throw new Error('no password was kept');
    expect(Buffer.from(record.hash)).toEqual(Buffer.from(await hash(RIGHT, record.salt)));
    expect(readFileSync(join(world.dir, 'door-password'), 'utf8')).not.toContain(RIGHT);
  });

  it('[lpw-17.7] opens with the password that is kept', async () => {
    const world = makeWorld();
    await keepRight(world);
    const before = readFileSync(join(world.dir, 'door-password'));
    const r = aloneFor(world);
    await r.friends.open(NO_PASSWORD);
    expect(r.listeners()).toBe(1);
    expect(readFileSync(join(world.dir, 'door-password'))).toEqual(before);
  });

  it('[lpw-17.7] opens nothing with no password given and none kept', async () => {
    const world = makeWorld();
    const before = stateOf(world);
    const r = aloneFor(world);
    const words = openRefusal(makeWorld().paths, ID, NO_PASSWORD, r.prepare, ADDRESSES);
    expect(await refusalOf(r.friends.open(NO_PASSWORD))).toBe(words);
    expectNothingDone(world, r, before);
  });

  it('[lpw-17.7] admits the player on record, who may be connected', async () => {
    const r = aloneFor(makeWorld({ player: PLAYER }), { live: [PLAYER] });
    await r.friends.open(WITH_PASSWORD);
    expect(r.told.map(({ rule, admit }) => [rule, admit])).toEqual([['password', [PLAYER]]]);
    expect(r.listeners()).toBe(1);
  });

  it('[lpw-17.7] opens beside the owner, who may stay', async () => {
    const r = aloneFor(makeWorld(), { live: [OWNER] });
    await r.friends.open(WITH_PASSWORD);
    expect(r.told.map(({ admit }) => admit)).toEqual([[]]);
    expect(r.listeners()).toBe(1);
  });

  it.each([
    { label: 'no player is on record', state: {}, others: [OWNER] },
    { label: 'the player on record is there', state: { player: PLAYER }, others: [OWNER, PLAYER] },
  ])('[lpw-17.7] waits for a stranger to leave while $label', async ({ state, others }) => {
    const live = [...others, JOINER];
    const r = aloneFor(makeWorld(state), { live });
    expect(await refusalOf(r.friends.open(WITH_PASSWORD))).toBe(STILL_LEAVING);
    expect(r.events).toEqual([]);
    expect(r.asked).toEqual([]);
    live.pop();
    await r.friends.open(WITH_PASSWORD);
    expect(r.listeners()).toBe(1);
  });

  it('[lpw-17.7] never listens when the world does not hold the rule it was told', async () => {
    const r = aloneFor(makeWorld(), { holds: 'open' });
    await refusalOf(r.friends.open(WITH_PASSWORD));
    expect(r.told.map(({ rule }) => rule)).toEqual(['password']);
    expect(r.asked).toEqual([]);
  });

  it('[lpw-17.7] closed while it asks who is connected, changes nothing', async () => {
    const world = makeWorld();
    const before = stateOf(world);
    const asking = waiting();
    const answer = waiting();
    const r = aloneFor(world, {
      counting: () => {
        asking.resolve();
        return answer.promise;
      },
    });
    const refused = refusalOf(r.friends.open(WITH_PASSWORD));
    // An opening that ends before it asks is told by its refusal.
    await Promise.race([asking.promise, refused]);
    const close = r.friends.close();
    answer.resolve();
    expect(await refused).toBe(CLOSED_MEANWHILE);
    await close;
    expect(r.events).toEqual([]);
    expect(stateOf(world)).toEqual(before);
    expect(keptPassword(world.dir, TOKENS)).toBeUndefined();
  });
});

describe("Friends.open with the host's own certificate", () => {
  it('[lpw-17.5] serves the pair byte for byte and makes the world none', async () => {
    const world = makeWorld();
    const certificate = ownPair();
    const r = aloneFor(world, { certificate });
    await r.friends.open(OPEN);
    expect(r.asked).toHaveLength(1);
    expect(r.asked[0].certPem).toBe(certificate.certPem);
    expect(r.asked[0].keyPem).toBe(certificate.keyPem);
    expect(certMade(world)).toBe(false);
  });

  it("[lpw-17.5] opens a world whose own key is damaged, and leaves that key's file", async () => {
    const world = makeWorld();
    ensureWorldCert(world.dir, TOKENS);
    const path = join(world.dir, 'tls', 'key.pem');
    writeFileSync(path, 'not one');
    const certificate = ownPair();
    const r = aloneFor(world, { certificate });
    await r.friends.open(OPEN);
    expect(r.asked.map(({ certPem }) => certPem)).toEqual([certificate.certPem]);
    expect(readFileSync(path, 'utf8')).toBe('not one');
  });

  it('[lpw-17.5] under open gives an invite with no fingerprint', async () => {
    const r = aloneFor(makeWorld(), { certificate: ownPair() });
    const answer = await r.friends.open(OPEN);
    expect(inviteOf(answer)).toStrictEqual({ uri: `wss://${ADDRESS}:${PORT}`, db: DB });
  });

  it("[lpw-17.5] under password gives an invite with that certificate's fingerprint", async () => {
    const world = makeWorld();
    const certificate = ownPair();
    const fingerprint = certificateFingerprint(certificate.certPem);
    expect(fingerprint).toMatch(/^[0-9a-f]{64}$/);
    const answer = await aloneFor(world, { certificate }).friends.open(WITH_PASSWORD);
    expect(inviteOf(answer)).toStrictEqual({
      uri: `wss://${ADDRESS}:${PORT}`,
      db: DB,
      fingerprint,
    });
    expect(certMade(world)).toBe(false);
  });
});

describe("Friends.open with a certificate over the world's own key", () => {
  const overWorldKey = () => ({ ...ownPair(), worldKey: true as const });

  it.each([
    { access: 'open', request: OPEN },
    { access: 'password', request: WITH_PASSWORD },
  ])('[lpw-48.1] gives its fingerprint in the invite under $access', async ({ request }) => {
    const certificate = overWorldKey();
    const fingerprint = certificateFingerprint(certificate.certPem);
    expect(fingerprint).toMatch(/^[0-9a-f]{64}$/);
    const answer = await aloneFor(makeWorld(), { certificate }).friends.open(request);
    expect(inviteOf(answer)).toStrictEqual({
      uri: `wss://${ADDRESS}:${PORT}`,
      db: DB,
      fingerprint,
    });
  });

  it('[lpw-48.1] listens with that pair byte for byte and makes the world none', async () => {
    const world = makeWorld();
    const certificate = overWorldKey();
    const { certPem, keyPem } = certificate;
    const r = aloneFor(world, { certificate });
    await r.friends.open(OPEN);
    expect(r.asked.map((given) => [given.certPem, given.keyPem])).toEqual([[certPem, keyPem]]);
    expect(certMade(world)).toBe(false);
  });

  it("[lpw-48.1] does not read the world's own pair", async () => {
    const world = makeWorld();
    ensureWorldCert(world.dir, TOKENS);
    const path = join(world.dir, 'tls', 'key.pem');
    writeFileSync(path, 'not one');
    const certificate = overWorldKey();
    const r = aloneFor(world, { certificate });
    await r.friends.open(OPEN);
    expect(r.asked.map(({ certPem }) => certPem)).toEqual([certificate.certPem]);
    expect(readFileSync(path, 'utf8')).toBe('not one');
  });
});

describe('Friends.open with a name friends dial', () => {
  const LISTENED = `${ADDRESS}:${PORT}`;

  it.each([
    {
      label: 'a name and a port',
      dialled: 'play.example.org:21000',
      names: [LISTENED, 'play.example.org:21000'],
    },
    { label: 'a bare name', dialled: 'play.example.org', names: [LISTENED, 'play.example.org'] },
    { label: 'the address listened on', dialled: LISTENED, names: [LISTENED] },
  ])('[lpw-17.5] answers to it and gives it in the invite: $label', async ({ dialled, names }) => {
    const world = makeWorld();
    const r = aloneFor(world, { dialled });
    const answer = await r.friends.open(OPEN);
    const { fingerprint } = ensureWorldCert(world.dir, TOKENS);
    expect(r.asked).toHaveLength(1);
    expect(r.asked[0]).toMatchObject({ address: ADDRESS, port: PORT });
    expect(r.asked[0].names).toEqual(names);
    expect(inviteOf(answer)).toStrictEqual({ uri: `wss://${dialled}`, db: DB, fingerprint });
  });
});

describe('Friends.open, the account service the build names', () => {
  const SERVICE = 'https://auth.example.com';

  /** Make `service` the one this build names, until the test ends. */
  function buildNames(service: string): void {
    vi.stubGlobal('__MR_WORLD_TICKET_ISSUER__', service);
    cleanups.push(() => {
      vi.unstubAllGlobals();
    });
  }

  it.each([
    { label: 'the shell', rig: rigFor },
    { label: 'a world served alone', rig: aloneFor },
  ])('is given to the listener of $label acs-17.6', async ({ rig }) => {
    buildNames(SERVICE);
    const r = rig(makeWorld());
    await r.friends.open(OPEN);
    expect(r.asked.map(({ accountService }) => accountService)).toEqual([SERVICE]);
  });

  it.each([
    { label: 'the empty text', none: () => buildNames('') },
    { label: 'nothing at all', none: () => undefined },
  ])('is none when the build defines $label acs-17.6', async ({ none }) => {
    none();
    const r = rigFor(makeWorld());
    await r.friends.open(OPEN);
    await r.friends.close();
    buildNames(SERVICE);
    await r.friends.open(OPEN);
    expect(r.asked.map(({ accountService }) => accountService)).toEqual([undefined, SERVICE]);
  });

  it('is read at each opening, not before acs-17.6', async () => {
    const other = 'http://localhost:4455';
    const r = rigFor(makeWorld());
    for (const service of [SERVICE, other]) {
      buildNames(service);
      await r.friends.open(OPEN);
      await r.friends.close();
    }
    expect(r.asked.map(({ accountService }) => accountService)).toEqual([SERVICE, other]);
  });

  it('changes nothing else the listener is given acs-17.6', async () => {
    const r = rigFor(makeWorld());
    await r.friends.open(OPEN);
    await r.friends.close();
    buildNames(SERVICE);
    await r.friends.open(OPEN);
    const [before, after] = r.asked;
    expect(after).toEqual({ ...before, accountService: SERVICE });
  });
});

describe('FriendsDeps, as the shell gives them', () => {
  it('[lpw-17.1] opens only beside the friends window it was given', async () => {
    const { deps, listeners } = aloneFor(makeWorld());
    let beside = false;
    const shell: FriendsDeps = { ...deps, joined: Promise.resolve(), beside: () => beside };
    const friends = createFriends(shell);
    expect(await refusalOf(friends.open(OPEN))).toBe(NO_FRIENDS_WINDOW);
    expect(listeners()).toBe(0);
    beside = true;
    await friends.open(OPEN);
    expect(listeners()).toBe(1);
  });
});
