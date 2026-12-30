// The bundled host: the files of a world directory, how a process is identified, and the order in
// which a world is opened, refused and closed.
import { type ChildProcess, spawn } from 'node:child_process';
import { generateKeyPairSync, type KeyObject, sign, verify } from 'node:crypto';
import { once } from 'node:events';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import * as http from 'node:http';
import * as net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import fc from 'fast-check';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveConnectionConfig } from '../../../client/src/net/connectionConfig';
import * as core from './core';
import {
  CHROMIUM_RESTRICTED,
  freeInternalPort,
  type HostChild,
  type HostDeps,
  hostArguments,
  hostConfig,
  hostedAddress,
  INTERNAL_PORTS,
  identifyProcess,
  linuxIdentity,
  localDocument,
  macIdentity,
  nodeHostDeps,
  type OpeningWorld,
  type OpenSteps,
  openWorld,
  type ProcDeps,
  type ProcessIdentity,
  parseHostRecord,
  parseWorld,
  procExiting,
  procStartTime,
  takeWorld,
  unrecordedHost,
  type WindowsDeps,
  type World,
  WorldRefusal,
  windowsIdentity,
  windowsProcess,
  worldUri,
} from './host';
import type { Endpoint, GateOptions } from './hostGate';

const HOST_AT = { address: '127.0.0.1', port: 40123 };
/** A world made before internal ports were recorded. */
const EARLIER_WORLD: World = { db: 'my-world', port: 40999 };
const WORLD: World = { ...EARLIER_WORLD, internalPort: HOST_AT.port };
/** The ports the fake `internalPort` gives, in order. */
const ALTERNATIVES = [40201, 40202, 40203, 40204];
const ALTERNATIVE_AT = { address: '127.0.0.1', port: ALTERNATIVES[0] };
const ORIGIN = 'mr://app';
const BINARY = '/opt/game/spacetimedb-standalone';
const GATE_AT = { address: '127.0.0.1', port: WORLD.port };
const PING = '/v1/ping';
const PUBLIC_KEY = '/v1/identity/public-key';
const NOT_THE_HOST = "another program answers at the host's address";
const NO_ANSWER = 'the host did not answer in time';
const FRESH_CONFIG = '[module-http]\nenabled = true\n';

const cleanups: (() => void | Promise<void>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function temporaryDirectory(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'mr-host-')));
  cleanups.push(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

const soon = (check: () => void): Promise<void> =>
  vi.waitFor(check, { timeout: 3_000, interval: 5 });

// --- the world's key and the tokens it signs --------------------------------------------------

const worldKey = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const otherKey = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const PEM = worldKey.publicKey.export({ type: 'spki', format: 'pem' }).toString().trim();

/** The two key files a host writes into a world that has none. */
function writeKeys(dir: string): void {
  const keys = join(dir, 'keys');
  mkdirSync(keys, { recursive: true });
  const privatePem = worldKey.privateKey.export({ type: 'pkcs8', format: 'pem' });
  writeFileSync(join(keys, 'id_ecdsa'), privatePem, { mode: 0o600 });
  writeFileSync(join(keys, 'id_ecdsa.pub'), `${PEM}\n`);
}

function signed(key: KeyObject, claims: object): string {
  const part = (value: object): string => Buffer.from(JSON.stringify(value)).toString('base64url');
  const text = `${part({ typ: 'JWT', alg: 'ES256' })}.${part(claims)}`;
  const signature = sign('sha256', Buffer.from(text), { key, dsaEncoding: 'ieee-p1363' });
  return `${text}.${signature.toString('base64url')}`;
}

/** Whether the world's key signed `token`. */
function signedByWorld(token: string): boolean {
  const [header, payload, signature = ''] = token.split('.');
  return verify(
    'sha256',
    Buffer.from(`${header}.${payload}`),
    { key: worldKey.publicKey, dsaEncoding: 'ieee-p1363' },
    Buffer.from(signature, 'base64url'),
  );
}

/** Part `index` of a token: 0 is its header, 1 its claims. */
const partOf = (token: string, index: number): Record<string, unknown> =>
  JSON.parse(Buffer.from(token.split('.')[index] ?? '', 'base64url').toString()) as Record<
    string,
    unknown
  >;

/** The claims a host answers a token of `sub` with. */
const hostClaims = (sub: unknown): object => ({
  hex_identity: 'c2'.repeat(32),
  sub,
  iss: 'localhost',
  aud: [],
  iat: 1_790_000_000,
  exp: 1_790_000_060,
});

// --- the world file ---------------------------------------------------------------------------

describe('parseWorld', () => {
  it.each([
    { db: 'my-world', port: 40999 },
    { db: 'A_z-9', port: 1024 },
    { db: 'w', port: 65_535 },
    { db: 'a'.repeat(64), port: 40999 },
  ])('[lpw-12.1] reads the world %j', (world) => {
    expect(parseWorld(JSON.stringify(world))).toEqual(world);
  });

  it.each([
    { label: 'an extra key', text: '{"db":"w","port":40999,"host":"x"}' },
    { label: 'no db', text: '{"port":40999}' },
    { label: 'no port', text: '{"db":"w"}' },
    { label: 'a numeric db', text: '{"db":7,"port":40999}' },
    { label: 'a string port', text: '{"db":"w","port":"40999"}' },
    { label: 'an empty db', text: '{"db":"","port":40999}' },
    { label: 'a db with a space', text: '{"db":"my world","port":40999}' },
    { label: 'a db with a slash', text: '{"db":"../w","port":40999}' },
    { label: 'a db of 65 characters', text: `{"db":"${'a'.repeat(65)}","port":40999}` },
    { label: 'port 1023', text: '{"db":"w","port":1023}' },
    { label: 'port 65536', text: '{"db":"w","port":65536}' },
    { label: 'a fractional port', text: '{"db":"w","port":40999.5}' },
    { label: 'an array', text: '[]' },
    { label: 'null', text: 'null' },
    { label: 'a string', text: '"w"' },
    { label: 'text that is not JSON', text: '{"db":"w","port":40999' },
    { label: 'an empty file', text: '' },
  ])('[lpw-12.1] refuses $label', ({ text }) => {
    expect(() => parseWorld(text)).toThrow(/./);
  });

  it.each([1024, 65_535])('[lpw-50.3] reads a world with the internal port %i', (internalPort) => {
    const world = { db: 'w', port: 40999, internalPort };
    expect(parseWorld(JSON.stringify(world))).toEqual(world);
  });

  it.each([
    { label: 'internal port 1023', world: { db: 'w', port: 40999, internalPort: 1023 } },
    { label: 'internal port 65536', world: { db: 'w', port: 40999, internalPort: 65_536 } },
    { label: 'a fractional internal port', world: { db: 'w', port: 40999, internalPort: 6679.5 } },
    { label: 'an internal port as text', world: { db: 'w', port: 40999, internalPort: '6679' } },
    { label: 'a null internal port', world: { db: 'w', port: 40999, internalPort: null } },
    { label: 'an internal port and no port', world: { db: 'w', internalPort: 6679 } },
    {
      label: 'an extra key beside an internal port',
      world: { db: 'w', port: 40999, internalPort: 6679, host: 'x' },
    },
  ])('[lpw-50.3] refuses $label', ({ world }) => {
    expect(() => parseWorld(JSON.stringify(world))).toThrow(/./);
  });
});

describe('the address and document of a hosted world', () => {
  it('[lpw-12.1] the page dials the port of the gate', () => {
    expect(worldUri(WORLD)).toBe('ws://127.0.0.1:40999');
  });

  it('[lpw-12.1] the document names the local world in the desktop shell', () => {
    expect(localDocument(WORLD)).toBe(
      '{"connection":{"uri":"ws://127.0.0.1:40999","db":"my-world","kind":"local"},' +
        '"host":"desktop"}',
    );
  });

  it('[lpw-12.1] the client of a production build accepts the document', () => {
    expect(resolveConnectionConfig(JSON.parse(localDocument(WORLD)), false)).toMatchObject({
      uri: worldUri(WORLD),
      db: WORLD.db,
      kind: 'local',
      desktop: true,
    });
  });

  it('[lpw-16.4] the document of a world with telemetry off says nothing of it', () => {
    expect(localDocument(WORLD, false)).toBe(
      '{"connection":{"uri":"ws://127.0.0.1:40999","db":"my-world","kind":"local"},' +
        '"host":"desktop"}',
    );
  });

  it('[lpw-16.4] the document of a world with telemetry on says so', () => {
    expect(localDocument(WORLD, true)).toBe(
      '{"connection":{"uri":"ws://127.0.0.1:40999","db":"my-world","kind":"local",' +
        '"telemetry":"on"},"host":"desktop"}',
    );
  });

  it.each([true, false])('[lpw-16.4] the client reads telemetry %s from the document', (on) => {
    const document: unknown = JSON.parse(localDocument(WORLD, on));
    expect(resolveConnectionConfig(document, false)).toMatchObject({
      uri: worldUri(WORLD),
      db: WORLD.db,
      kind: 'local',
      telemetry: on,
      desktop: true,
    });
  });
});

describe('hostedAddress', () => {
  const ENDPOINT = 'https://telemetry.example.org:4318';
  const REFUSED_ENDPOINT = 'https://a;x';
  const URI = worldUri(WORLD);

  /** The sources of the policy's `connect-src`. */
  const connectSources = (policy: string): string[] =>
    policy
      .split(';')
      .map((directive) => directive.trim().split(' '))
      .filter(([name]) => name === 'connect-src')
      .flatMap(([, ...sources]) => sources);

  it("[lpw-16.4] a world with telemetry on may reach the build's endpoint", () => {
    const address = hostedAddress(WORLD, true, ENDPOINT);
    expect(address).toStrictEqual({
      documentJson: localDocument(WORLD, true),
      policy: core.content_security_policy(URI, ENDPOINT),
      uri: URI,
    });
    expect(connectSources(address.policy)).toContain(ENDPOINT);
  });

  it('[lpw-16.4] the endpoint is all that telemetry adds to the policy', () => {
    const { policy } = hostedAddress(WORLD, true, ENDPOINT);
    expect(policy.split(ENDPOINT)).toHaveLength(2);
    expect(policy.replace(` ${ENDPOINT}`, '')).toBe(core.content_security_policy(URI));
  });

  it.each([
    { label: 'telemetry off and an endpoint', telemetry: false, endpoint: ENDPOINT },
    { label: 'telemetry on and no endpoint', telemetry: true, endpoint: '' },
    { label: 'telemetry off and no endpoint', telemetry: false, endpoint: '' },
  ])('[lpw-16.4] with $label the policy names no telemetry origin', ({ telemetry, endpoint }) => {
    const address = hostedAddress(WORLD, telemetry, endpoint);
    expect(address).toStrictEqual({
      documentJson: localDocument(WORLD, telemetry),
      policy: core.content_security_policy(URI),
      uri: URI,
    });
    expect(address.policy).not.toContain(ENDPOINT);
    expect(connectSources(address.policy).filter((source) => source.startsWith('https:'))).toEqual(
      [],
    );
  });

  it('[lpw-16.4] a world with telemetry on is not opened for a refused endpoint', () => {
    expect(hostedAddress(WORLD, true, ENDPOINT).uri).toBe(URI);
    expect(() => hostedAddress(WORLD, true, REFUSED_ENDPOINT)).toThrow(/./);
  });

  it('[lpw-16.4] a refused endpoint does not matter to a world with telemetry off', () => {
    expect(hostedAddress(WORLD, false, REFUSED_ENDPOINT).policy).toBe(
      core.content_security_policy(URI),
    );
  });
});

describe('hostArguments', () => {
  it("[lpw-12.1] keeps the host's files in the world directory and names its address", () => {
    expect(hostArguments('/worlds/one', HOST_AT)).toEqual([
      'start',
      '--data-dir',
      join('/worlds/one', 'data'),
      '--jwt-key-dir',
      join('/worlds/one', 'keys'),
      '--listen-addr',
      '127.0.0.1:40123',
      '--non-interactive',
    ]);
  });
});

// --- config.toml ------------------------------------------------------------------------------

interface ConfigParts {
  readonly headers: number;
  /** The uncommented `enabled` lines of the module HTTP table. */
  readonly enabled: readonly string[];
  /** Every other line, in order. */
  readonly rest: readonly string[];
}

function configParts(text: string): ConfigParts {
  const enabled: string[] = [];
  const rest: string[] = [];
  let headers = 0;
  let inside = false;
  for (const line of text.split('\n')) {
    if (line.startsWith('[')) {
      inside = line === '[module-http]';
      if (inside) headers += 1;
    }
    if (inside && /^enabled\s*=/.test(line)) enabled.push(line);
    else rest.push(line);
  }
  return { headers, enabled, rest };
}

const toText = (lines: readonly string[]): string => lines.map((line) => `${line}\n`).join('');

describe('hostConfig', () => {
  it('[lpw-12.1] writes the module HTTP table when there is no file', () => {
    expect(hostConfig(undefined)).toBe(FRESH_CONFIG);
  });

  it('[lpw-12.1] turns module HTTP on in the default file and keeps its other lines', () => {
    const existing = toText([
      '# The host configuration.',
      '[module-http]',
      '# Whether modules may send HTTP requests.',
      '# enabled = true',
      '',
      '[logs]',
      'level = "error"',
    ]);
    const parts = configParts(hostConfig(existing));
    expect(parts.enabled).toEqual(['enabled = true']);
    expect(parts.headers).toBe(1);
    expect(parts.rest).toEqual(existing.split('\n'));
  });

  it('[lpw-12.1] replaces enabled = false in the module HTTP table only', () => {
    expect(
      hostConfig(
        '[logs]\nenabled = false\n\n[module-http]\nenabled = false\n[x]\nenabled = false\n',
      ),
    ).toBe('[logs]\nenabled = false\n\n[module-http]\nenabled = true\n[x]\nenabled = false\n');
  });

  it('[lpw-12.1] leaves a file that already has it on unchanged', () => {
    const text = '[logs]\nlevel = "error"\n[module-http]\nenabled = true\n[x]\na = 1\n';
    expect(hostConfig(text)).toBe(text);
  });

  it('[lpw-12.1] appends the table to a file without one', () => {
    const text = '# [module-http]\n[logs]\nenabled = false\n';
    expect(hostConfig(text)).toBe(`${text}\n${FRESH_CONFIG}`);
  });

  it('[lpw-12.1] gives one table with one enabled line, and nothing more a second time', () => {
    const plain = fc.constantFrom('', '# enabled = true', '# note', 'level = "info"', 'a = 1');
    const other = fc.oneof(plain, fc.constantFrom('[logs]', 'enabled = false', '# [module-http]'));
    const inTable = fc.oneof(plain, fc.constantFrom('enabled = false', 'enabled = true'));
    const tail = fc.oneof(
      fc.constant<string[]>([]),
      fc.array(other, { maxLength: 4 }).map((lines) => ['[after]', ...lines]),
    );
    const table = fc.option(fc.array(inTable, { maxLength: 5 }), { nil: undefined });
    fc.assert(
      fc.property(fc.array(other, { maxLength: 5 }), table, tail, (before, inside, after) => {
        const middle = inside === undefined ? [] : ['[module-http]', ...inside];
        const existing = toText([...before, ...middle, ...after]);
        const result = hostConfig(existing);
        const parts = configParts(result);
        expect(parts.headers).toBe(1);
        expect(parts.enabled).toEqual(['enabled = true']);
        if (inside === undefined) expect(result).toBe(`${existing}\n${FRESH_CONFIG}`);
        else expect(parts.rest).toEqual(configParts(existing).rest);
        expect(hostConfig(result)).toBe(result);
      }),
    );
  });
});

// --- the record and process identities --------------------------------------------------------

describe('parseHostRecord', () => {
  const record = { pid: 4242, executable: '/opt/game/host', startedAt: 'boot:99' };

  it('[lpw-12.5] reads a record', () => {
    expect(parseHostRecord(JSON.stringify(record))).toEqual(record);
  });

  it.each([
    { label: 'pid 0', value: { ...record, pid: 0 } },
    { label: 'a negative pid', value: { ...record, pid: -1 } },
    { label: 'a fractional pid', value: { ...record, pid: 1.5 } },
    { label: 'a string pid', value: { ...record, pid: '4242' } },
    { label: 'no pid', value: { executable: 'a', startedAt: 'b' } },
    { label: 'an empty executable', value: { ...record, executable: '' } },
    { label: 'a numeric executable', value: { ...record, executable: 1 } },
    { label: 'no executable', value: { pid: 1, startedAt: 'b' } },
    { label: 'an empty start time', value: { ...record, startedAt: '' } },
    { label: 'a numeric start time', value: { ...record, startedAt: 99 } },
    { label: 'no start time', value: { pid: 1, executable: 'a' } },
    { label: 'an extra key', value: { ...record, extra: 1 } },
    { label: 'an array', value: [record] },
    { label: 'null', value: null },
  ])('[lpw-12.5] refuses $label', ({ value }) => {
    expect(parseHostRecord(JSON.stringify(value))).toBeUndefined();
  });

  it.each(['', '{', 'pid'])('[lpw-12.5] refuses the text %j', (text) => {
    expect(parseHostRecord(text)).toBeUndefined();
  });
});

describe('procStartTime', () => {
  // Field n (4 and up) of the text holds 1000 + n.
  const stat = (name: string, last: number): string =>
    `4242 (${name}) S ${Array.from({ length: last - 3 }, (_, i) => 1004 + i).join(' ')}\n`;

  it.each([
    'host',
    'my host',
    'a) S 1 2 (b',
    ')',
  ])('[lpw-12.5] reads field 22 of a process named %j', (name) => {
    expect(procStartTime(stat(name, 52))).toBe('1022');
  });

  it.each([
    { label: 'an empty text', text: '' },
    { label: 'a text with no command name', text: '4242' },
    { label: 'a text that ends at field 21', text: stat('host', 21) },
  ])('[lpw-12.5] answers undefined for $label', ({ text }) => {
    expect(procStartTime(text)).toBeUndefined();
  });
});

describe('procExiting', () => {
  interface StatFields {
    readonly name?: string;
    readonly state: string;
    readonly flags: number | string;
    readonly threads: number | string;
  }
  // A line of 52 fields: the ones given, and 0 in the others.
  const stat = ({ name = 'host', state, flags, threads }: StatFields): string => {
    const fields = Array.from({ length: 50 }, () => '0');
    fields[3 - 3] = state;
    fields[9 - 3] = String(flags);
    fields[20 - 3] = String(threads);
    return `4242 (${name}) ${fields.join(' ')}\n`;
  };
  const upToField = (last: number, text: string): string =>
    text.split(' ').slice(0, last).join(' ');

  const running = { state: 'S', flags: 4_194_560, threads: 76 };
  const exiting = { state: 'R', flags: 4_194_564, threads: 76 };
  const zombie = { state: 'Z', flags: 4_227_340, threads: 46 };

  it.each([
    { label: 'a running host', fields: running, expected: false },
    { label: 'a host whose main thread runs its exit', fields: exiting, expected: true },
    { label: 'a zombie with 46 threads', fields: zombie, expected: true },
    { label: 'a zombie with 2 threads', fields: { ...zombie, threads: 2 }, expected: true },
    { label: 'a zombie with 1 thread', fields: { ...zombie, threads: 1 }, expected: false },
    {
      label: 'a kernel thread',
      fields: { state: 'I', flags: 69_238_880, threads: 1 },
      expected: false,
    },
  ])('answers $expected for $label', ({ fields, expected }) => {
    expect(procExiting(stat(fields))).toBe(expected);
  });

  it.each(['my host', 'a) Z 1 2 3', ')'])('reads the fields after the command name %j', (name) => {
    expect(procExiting(stat({ name, ...running }))).toBe(false);
    expect(procExiting(stat({ name, ...exiting }))).toBe(true);
    expect(procExiting(stat({ name, ...zombie }))).toBe(true);
  });

  it.each([
    { label: 'an empty text', text: '' },
    { label: 'a text with no command name', text: stat(zombie).replace('4242 (host) ', '') },
    { label: 'a text that ends at the command name', text: '4242 (host)' },
    { label: 'a text that ends before the flags', text: upToField(8, stat(exiting)) },
    { label: 'a zombie that ends before the threads', text: upToField(19, stat(zombie)) },
    { label: 'flags that are not a number', text: stat({ ...exiting, flags: '4x' }) },
    { label: 'threads that are not a number', text: stat({ ...zombie, threads: '46x' }) },
  ])('answers false for $label', ({ text }) => {
    expect(procExiting(text)).toBe(false);
  });

  const anyFlags = fc.nat({ max: 0xffff_ffff });
  const anyThreads = fc.integer({ min: 1, max: 100_000 });

  it('goes by the exiting flag while the main thread is not a zombie', () => {
    const state = fc.constantFrom('R', 'S', 'D', 'I', 'T', 't', 'P');
    fc.assert(
      fc.property(state, anyFlags, anyThreads, (letter, flags, threads) => {
        const text = stat({ state: letter, flags, threads });
        expect(procExiting(text)).toBe((flags & 0x4) !== 0);
      }),
    );
  });

  it('goes by the thread count once the main thread is a zombie', () => {
    const count = fc.oneof(fc.constantFrom(1, 2), anyThreads);
    fc.assert(
      fc.property(fc.constantFrom('Z', 'X'), anyFlags, count, (letter, flags, threads) => {
        const text = stat({ state: letter, flags, threads });
        expect(procExiting(text)).toBe(threads > 1);
      }),
    );
  });
});

describe('windowsIdentity', () => {
  it('[lpw-12.5] reads the path and the creation time', () => {
    expect(windowsIdentity('C:\\My Games\\host.exe\r\n639022320500000000\r\n')).toEqual({
      executable: 'C:\\My Games\\host.exe',
      startedAt: '639022320500000000',
    });
  });

  it.each([
    '',
    '\r\n',
    'C:\\host.exe\r\n',
    '\r\n639022320500000000\r\n',
    'C:\\host.exe\r\n1\r\n2\r\n',
  ])('[lpw-12.5] answers undefined for %j', (stdout) => {
    expect(windowsIdentity(stdout)).toBeUndefined();
  });
});

describe('macIdentity', () => {
  it('[lpw-12.5] reads the start time and an executable path with spaces', () => {
    expect(macIdentity('Thu Dec 24 13:00:50 2026 /Applications/My Game.app/host\n')).toEqual({
      executable: '/Applications/My Game.app/host',
      startedAt: 'Thu Dec 24 13:00:50 2026',
    });
  });

  it.each([
    '',
    '\n',
    'Thu Dec 24 13:00:50 2026\n',
    'Thu Dec 24\n',
  ])('[lpw-12.5] answers undefined for %j', (stdout) => {
    expect(macIdentity(stdout)).toBeUndefined();
  });
});

const LINUX = process.platform === 'linux';

/** A child running `binary`, killed after the test. */
async function running(binary: string, args: readonly string[]): Promise<ChildProcess> {
  const child = spawn(binary, args, { stdio: 'ignore' });
  cleanups.push(() => {
    child.kill('SIGKILL');
  });
  await once(child, 'spawn');
  return child;
}

const pidOf = (child: ChildProcess): number => {
  if (child.pid === undefined) throw new Error('the child has no pid');
  return child.pid;
};

/** The arguments that keep a Node process running. */
const IDLE = ['-e', 'setInterval(() => {}, 1000)'];

describe.skipIf(!LINUX)('identifyProcess on this system', () => {
  it('[lpw-12.5] names the executable and start time of a running process', async () => {
    const pid = pidOf(await running(process.execPath, IDLE));
    const identity = await identifyProcess(pid);
    expect(identity).toEqual({
      executable: realpathSync(process.execPath),
      startedAt: expect.stringMatching(/^[^:]+:[0-9]+$/),
    });
    expect(await identifyProcess(pid)).toEqual(identity);
  });

  it('[lpw-12.5] answers undefined once the process has ended', async () => {
    const child = await running(process.execPath, IDLE);
    const pid = pidOf(child);
    expect(await identifyProcess(pid)).toBeDefined();
    const exited = once(child, 'exit');
    child.kill('SIGKILL');
    await exited;
    expect(await identifyProcess(pid)).toBeUndefined();
  });

  it('[lpw-12.5] answers undefined for a pid no process has', async () => {
    expect(await identifyProcess(2 ** 22 + 12_345)).toBeUndefined();
  });

  it('[lpw-12.5] names the same executable after its file was removed', async () => {
    const binary = join(temporaryDirectory(), 'sleep');
    copyFileSync('/bin/sleep', binary);
    const pid = pidOf(await running(binary, ['30']));
    const before = await identifyProcess(pid);
    expect(before?.executable).toBe(binary);
    rmSync(binary);
    expect(await identifyProcess(pid)).toEqual(before);
  });
});

// This user's id is asked of the system, which has none on Windows.
describe.skipIf(!LINUX)('linuxIdentity', () => {
  const PID = 4243;
  const OURS = 1000;
  const OTHER = 2000;
  const IDENTITY: ProcessIdentity = { executable: BINARY, startedAt: 'b007-1d:5150' };

  /** The text a read gives, or the code it fails with. */
  type Given = string | { readonly code: string };

  /** What the reads of one round give. */
  interface Round {
    readonly exe: Given;
    readonly stat: Given;
    readonly bootId: Given;
    /** The two reads that follow a failed one. */
    readonly statAgain: Given;
    readonly status: Given;
  }

  const statText = (state: string, flags: number, threads: number): string => {
    const fields = Array.from({ length: 50 }, () => '0');
    fields[3 - 3] = state;
    fields[9 - 3] = String(flags);
    fields[20 - 3] = String(threads);
    fields[22 - 3] = '5150';
    return `${PID} (my host) ${fields.join(' ')}\n`;
  };
  const RUNNING = statText('S', 4_194_560, 76);
  const EXITING = statText('R', 4_194_564, 76);
  const ZOMBIE_WITH_THREADS = statText('Z', 4_227_340, 2);

  const statusText = (
    real: number,
    effective: number,
    saved: number,
    files: number,
    name = 'my host',
  ): string =>
    [
      `Name:\t${name}`,
      `Pid:\t${PID}`,
      `Uid:\t${real}\t${effective}\t${saved}\t${files}`,
      `Gid:\t${OTHER}\t${OTHER}\t${OTHER}\t${OTHER}`,
      'Threads:\t76',
      '',
    ].join('\n');
  const THEIRS = statusText(OTHER, OTHER, OTHER, OTHER);

  const HEALTHY: Round = {
    exe: BINARY,
    stat: RUNNING,
    bootId: 'b007-1d\n',
    statAgain: RUNNING,
    status: statusText(OURS, OURS, OURS, OURS),
  };

  interface Proc {
    readonly deps: ProcDeps;
    readonly sleeps: readonly number[];
    readonly lines: readonly string[];
  }

  /** A system whose nth round, counted from 0, differs from a healthy one by `answers(n)`. */
  function proc(answers: (round: number) => Partial<Round>): Proc {
    const euid = vi.spyOn(process, 'geteuid').mockReturnValue(OURS);
    cleanups.push(() => {
      euid.mockRestore();
    });
    const sleeps: number[] = [];
    const lines: string[] = [];
    let failed = false;
    const read = async (path: string): Promise<string> => {
      const round: Round = { ...HEALTHY, ...answers(sleeps.length) };
      const given = new Map<string, Given>([
        [`/proc/${PID}/exe`, round.exe],
        [`/proc/${PID}/stat`, failed ? round.statAgain : round.stat],
        [`/proc/${PID}/status`, round.status],
        ['/proc/sys/kernel/random/boot_id', round.bootId],
      ]).get(path);
      if (given === undefined) throw new Error(`no answer for ${path} (test)`);
      // The reads begun together all come before the first of them fails.
      await Promise.resolve();
      if (typeof given === 'string') return given;
      failed = true;
      throw Object.assign(new Error('the read failed (test)'), { code: given.code });
    };
    const deps: ProcDeps = {
      readLink: read,
      readText: read,
      sleep: async (ms) => {
        if (sleeps.length === 1000) throw new Error('it never gives up (test)');
        sleeps.push(ms);
        failed = false;
      },
      log: (line) => {
        lines.push(line);
      },
    };
    return { deps, sleeps, lines };
  }

  /** `answers` in the first round and a healthy system from then on. */
  const atFirst =
    (answers: Partial<Round>) =>
    (round: number): Partial<Round> =>
      round === 0 ? answers : {};

  const ALL_SLEEPS = Array.from({ length: 200 }, () => 10);

  it.each<{ label: string; answers: Partial<Round> }>([
    { label: 'the link is refused', answers: { exe: { code: 'EACCES' } } },
    { label: 'the link is missing', answers: { exe: { code: 'ENOENT' } } },
    { label: 'the stat text cannot be read', answers: { stat: { code: 'EMFILE' } } },
    { label: 'the boot id cannot be read', answers: { bootId: { code: 'EMFILE' } } },
  ])('[rb-183.C1.3] reads a running process again when $label once', async ({ answers }) => {
    const { deps, sleeps, lines } = proc(atFirst(answers));
    expect(await linuxIdentity(PID, deps)).toEqual(IDENTITY);
    expect(sleeps).toEqual([10]);
    expect(lines).toEqual([]);
  });

  it.each<{ label: string; answers: Partial<Round> }>([
    { label: 'the second stat read', answers: { statAgain: { code: 'EMFILE' } } },
    { label: 'the status read', answers: { status: { code: 'EMFILE' } } },
  ])('[rb-183.C1.3] reads again when $label finds no free descriptor', async ({ answers }) => {
    const { deps, sleeps, lines } = proc(atFirst({ exe: { code: 'EMFILE' }, ...answers }));
    expect(await linuxIdentity(PID, deps)).toEqual(IDENTITY);
    expect(sleeps).toEqual([10]);
    expect(lines).toEqual([]);
  });

  it('[rb-183.C1.3] reads again for a process whose filesystem uid alone is not ours', async () => {
    const status = statusText(OURS, OURS, OURS, OTHER);
    const { deps, sleeps } = proc(atFirst({ exe: { code: 'EACCES' }, status }));
    expect(await linuxIdentity(PID, deps)).toEqual(IDENTITY);
    expect(sleeps).toEqual([10]);
  });

  it('[rb-183.C1.3] reads again for a process of ours whose name reads as a Uid line', async () => {
    const status = statusText(OURS, OURS, OURS, OURS, 'Uid:\t0 0 0');
    const { deps, sleeps } = proc(atFirst({ exe: { code: 'EACCES' }, status }));
    expect(await linuxIdentity(PID, deps)).toEqual(IDENTITY);
    expect(sleeps).toEqual([10]);
  });

  it('[rb-183.C1.3] names a process whose reads succeed after the last wait', async () => {
    const { deps, sleeps, lines } = proc((round) =>
      round < 200 ? { exe: { code: 'EACCES' } } : {},
    );
    expect(await linuxIdentity(PID, deps)).toEqual(IDENTITY);
    expect(sleeps).toEqual(ALL_SLEEPS);
    expect(lines).toEqual([]);
  });

  it.each<{ label: string; answers: Partial<Round>; code: string }>([
    {
      label: 'the link of a running process',
      answers: { exe: { code: 'EACCES' } },
      code: 'EACCES',
    },
    { label: 'the stat text', answers: { stat: { code: 'EIO' } }, code: 'EIO' },
    { label: 'the boot id', answers: { bootId: { code: 'EIO' } }, code: 'EIO' },
    {
      label: 'the link of an exiting process',
      answers: { exe: { code: 'ENOENT' }, statAgain: EXITING },
      code: 'ENOENT',
    },
  ])('[rb-183.C1.3] gives up on $label after 200 waits and logs one line', async (failing) => {
    const { deps, sleeps, lines } = proc(() => failing.answers);
    expect(await linuxIdentity(PID, deps)).toBeUndefined();
    expect(sleeps).toEqual(ALL_SLEEPS);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(String(PID));
    expect(lines[0]).toContain(failing.code);
  });

  it.each<{ label: string; answers: Partial<Round> }>([
    { label: 'second stat read', answers: { statAgain: { code: 'EMFILE' } } },
    { label: 'status read', answers: { status: { code: 'EMFILE' } } },
  ])("[rb-183.C1.3] logs the failed read's code, not that of the $label", async ({ answers }) => {
    const { deps, lines } = proc(() => ({ exe: { code: 'EACCES' }, ...answers }));
    expect(await linuxIdentity(PID, deps)).toBeUndefined();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('EACCES');
    expect(lines[0]).not.toContain('EMFILE');
  });

  it.each([
    { label: 'whose main thread runs its exit', exiting: EXITING },
    { label: 'that is a zombie with 2 threads', exiting: ZOMBIE_WITH_THREADS },
  ])('[rb-183.C1.3] waits until a process $label has gone', async ({ exiting }) => {
    const { deps, sleeps, lines } = proc((round) => ({
      exe: { code: 'ENOENT' },
      statAgain: round < 3 ? exiting : { code: 'ENOENT' },
    }));
    expect(await linuxIdentity(PID, deps)).toBeUndefined();
    expect(sleeps).toEqual([10, 10, 10]);
    expect(lines).toEqual([]);
  });

  it.each<{ label: string; answers: Partial<Round> }>([
    { label: 'that is gone (ENOENT)', answers: { statAgain: { code: 'ENOENT' } } },
    { label: 'that is gone (ESRCH)', answers: { statAgain: { code: 'ESRCH' } } },
    { label: 'gone before its status is read (ENOENT)', answers: { status: { code: 'ENOENT' } } },
    { label: 'gone before its status is read (ESRCH)', answers: { status: { code: 'ESRCH' } } },
    { label: 'whose stat is hidden (EACCES)', answers: { statAgain: { code: 'EACCES' } } },
    { label: 'whose stat is hidden (EPERM)', answers: { statAgain: { code: 'EPERM' } } },
    { label: 'whose status is hidden (EACCES)', answers: { status: { code: 'EACCES' } } },
    { label: 'whose status is hidden (EPERM)', answers: { status: { code: 'EPERM' } } },
    { label: 'that is an uncollected zombie', answers: { statAgain: statText('Z', 4_227_340, 1) } },
    { label: 'that is dead (X)', answers: { statAgain: statText('X', 4_227_340, 1) } },
    {
      label: 'whose real uid alone is not ours',
      answers: { status: statusText(OTHER, OURS, OURS, OURS) },
    },
    {
      label: 'whose effective uid alone is not ours',
      answers: { status: statusText(OURS, OTHER, OURS, OURS) },
    },
    {
      label: 'whose saved uid alone is not ours',
      answers: { status: statusText(OURS, OURS, OTHER, OURS) },
    },
    {
      label: "of another user's that is exiting",
      answers: { statAgain: EXITING, status: THEIRS },
    },
    {
      label: "of another user's that is a zombie with 2 threads",
      answers: { statAgain: ZOMBIE_WITH_THREADS, status: THEIRS },
    },
  ])('[rb-183.C1.3] answers undefined at once for a process $label', async ({ answers }) => {
    const { deps, sleeps, lines } = proc(() => ({ exe: { code: 'EACCES' }, ...answers }));
    expect(await linuxIdentity(PID, deps)).toBeUndefined();
    expect(sleeps).toEqual([]);
    expect(lines).toEqual([]);
  });
});

describe('windowsProcess', () => {
  const PID = 4243;
  const TWO_LINES = 'C:\\My Games\\host.exe\r\n639022320500000000\r\n';

  interface Queries {
    readonly deps: WindowsDeps;
    readonly queries: readonly { readonly path: string; readonly args: readonly string[] }[];
  }

  /** A system whose query prints `text`, with the processes `living` until it was run and `left`
   *  from then on. */
  function windows(
    text: string | undefined,
    living: readonly number[],
    left: readonly number[] = living,
  ): Queries {
    const queries: { path: string; args: readonly string[] }[] = [];
    const deps: WindowsDeps = {
      query: async (path, args) => {
        queries.push({ path, args });
        return text;
      },
      alive: (pid) => (queries.length === 0 ? living : left).includes(pid),
    };
    return { deps, queries };
  }

  it.each([
    { label: 'a drive path', root: 'D:\\WinRoot', used: 'D:\\WinRoot' },
    { label: 'not set', root: undefined, used: 'C:\\Windows' },
    { label: 'empty', root: '', used: 'C:\\Windows' },
    { label: 'a bare name', root: 'WinRoot', used: 'C:\\Windows' },
    { label: 'a relative path', root: '..\\WinRoot', used: 'C:\\Windows' },
    { label: "relative to a drive's directory", root: 'D:WinRoot', used: 'C:\\Windows' },
  ])('[rb-183.C1.1] runs PowerShell from $used when SystemRoot is $label', async (given) => {
    cleanups.push(() => {
      vi.unstubAllEnvs();
    });
    vi.stubEnv('SystemRoot', given.root);
    vi.stubEnv('SYSTEMROOT', given.root);
    const { deps, queries } = windows(TWO_LINES, [PID]);
    await windowsProcess(PID, deps);
    expect(queries.map(({ path }) => path)).toEqual([
      `${given.used}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`,
    ]);
    expect(queries[0]?.args.join(' ')).toMatch(new RegExp(`\\b${PID}\\b`));
  });

  it('[rb-183.C1.1] names the process the query printed', async () => {
    const { deps } = windows(TWO_LINES, [PID]);
    expect(await windowsProcess(PID, deps)).toEqual({
      executable: 'C:\\My Games\\host.exe',
      startedAt: '639022320500000000',
    });
  });

  it('[rb-183.C1.1] answers undefined when the query worked and found no process', async () => {
    const { deps } = windows('', [PID]);
    expect(await windowsProcess(PID, deps)).toBeUndefined();
  });

  it('[rb-183.C1.1] answers undefined, running no query, for a pid no process holds', async () => {
    const { deps, queries } = windows(TWO_LINES, [PID + 1]);
    expect(await windowsProcess(PID, deps)).toBeUndefined();
    expect(queries).toEqual([]);
  });

  it('[rb-183.C1.1] answers undefined when the query failed and the process went meanwhile', async () => {
    const { deps, queries } = windows(undefined, [PID, PID + 1], [PID + 1]);
    expect(await windowsProcess(PID, deps)).toBeUndefined();
    expect(queries).toHaveLength(1);
  });

  it('[rb-183.C1.1] rejects, naming the pid, when the query failed for a live process', async () => {
    const { deps } = windows(undefined, [PID]);
    await expect(windowsProcess(PID, deps)).rejects.toThrow(String(PID));
  });

  it.each([
    2 ** 31,
    2 ** 32,
  ])('[rb-183.C1.1] answers undefined, asking nothing, for the pid %d', async (pid) => {
    const { deps, queries } = windows(TWO_LINES, [pid]);
    const alive = vi.fn(deps.alive);
    expect(await windowsProcess(pid, { ...deps, alive })).toBeUndefined();
    expect(alive).not.toHaveBeenCalled();
    expect(queries).toEqual([]);
  });

  it('[rb-183.C1.1] names the process of the highest pid, 2147483647', async () => {
    const pid = 2 ** 31 - 1;
    const { deps } = windows(TWO_LINES, [pid]);
    expect((await windowsProcess(pid, deps))?.executable).toBe('C:\\My Games\\host.exe');
  });
});

/** Whether pid 1 is a process this user may not signal. */
const INIT_IS_ANOTHERS =
  LINUX &&
  process.geteuid?.() !== 0 &&
  statSync('/proc/1', { throwIfNoEntry: false })?.uid !== process.geteuid?.();

// PowerShell cannot run here, so every query fails and the real look at the process decides.
describe.skipIf(!LINUX)('windowsProcess on this system', () => {
  it('[rb-183.C1.1] rejects for a process that runs', async () => {
    const pid = pidOf(await running(process.execPath, IDLE));
    await expect(windowsProcess(pid)).rejects.toThrow(String(pid));
  });

  it('[rb-183.C1.1] answers undefined for a process that has exited', async () => {
    const child = await running(process.execPath, IDLE);
    const exited = once(child, 'exit');
    child.kill('SIGKILL');
    await exited;
    expect(await windowsProcess(pidOf(child))).toBeUndefined();
  });

  it.skipIf(!INIT_IS_ANOTHERS)(
    "[rb-183.C1.1] rejects for another user's process that runs",
    async () => {
      await expect(windowsProcess(1)).rejects.toThrow('process 1 ');
    },
  );
});

// --- openWorld over fake dependencies ---------------------------------------------------------

interface Answer {
  readonly status: number;
  readonly body: string;
}

const OK: Answer = { status: 200, body: '' };
const KEY_ANSWER: Answer = { status: 200, body: PEM };
const refuseConnection = async (): Promise<Answer> => {
  throw new Error('connect ECONNREFUSED (test)');
};

/** The answer that carries `token`. */
const tokenAnswer = (token: string): Answer => ({ status: 200, body: JSON.stringify({ token }) });

/** What the world's own host answers a token with. */
const genuineAnswer = async (token: string): Promise<Answer> =>
  signedByWorld(token)
    ? tokenAnswer(signed(worldKey.privateKey, hostClaims(partOf(token, 1).sub)))
    : { status: 401, body: 'invalid token' };

const RECORDED_PID = 4242;
const CHILD_PID = 777;
const RECORDED: ProcessIdentity = { executable: BINARY, startedAt: 'boot:100' };
/** The nth child a rig spawns, counted from 0, has the pid `CHILD_PID + n`. */
const childIdentity = (n: number): ProcessIdentity => ({
  executable: BINARY,
  startedAt: `boot:${900 + n}`,
});
const CHILD = childIdentity(0);
const RECORD_TEXT = JSON.stringify({ pid: RECORDED_PID, ...RECORDED });

/** What a host that cannot bind its port exits with. */
const takenText = (port: number): string =>
  `exit code 1: Error: Port ${port} is already in use. Please free up the port or specify a different port with --listen-addr.`;

interface FakeChild extends HostChild {
  /** Where it was told to listen. */
  readonly at: Endpoint;
  exit(text: string): void;
  hasExited(): boolean;
}

/** A program that is no child of the shell and holds a port. */
interface Program {
  ping(): Promise<Answer>;
  publicKey(): Promise<Answer>;
  exchange(token: string): Promise<Answer>;
}

const SILENT: Program = {
  ping: refuseConnection,
  publicKey: refuseConnection,
  exchange: refuseConnection,
};

/** What the fake dependencies answer; a test replaces the parts it is about. */
interface Script {
  /** The pid of the first child; `undefined` when the binary cannot be started. */
  childPid: number | undefined;
  /** The processes `identify` can name. */
  readonly processes: Map<number, ProcessIdentity>;
  /** The other programs of this computer, by port. */
  readonly programs: Map<number, Program>;
  /** What the children give as `started`; absent when `undefined`. */
  started: Promise<void> | undefined;
  /** Whether the spawned host writes its key files. */
  writesKey: boolean;
  startGate: () => Promise<void>;
  portFree: (port: number) => Promise<boolean>;
  internalPort: (except: readonly number[]) => Promise<number>;
  /** The host's answer to the nth ping, counted from 1. */
  hostPing: (n: number) => Promise<Answer>;
  publicKey: () => Promise<Answer>;
  exchange: (token: string) => Promise<Answer>;
  gatePing: () => Promise<Answer>;
  onSpawn: () => void;
  onChildSignal: (signal: string, child: FakeChild) => void;
  onKill: (pid: number, signal: string) => void;
  onSleep: () => void;
  /** What each `sleep` waits for beyond its one turn of the event loop; a test that holds it
   *  decides when polls pass. */
  slept: () => Promise<void>;
}

interface Rig {
  readonly dir: string;
  readonly deps: HostDeps;
  readonly script: Script;
  /** The last child spawned. */
  readonly child: FakeChild;
  readonly children: readonly FakeChild[];
  /** Every dependency call in order, `sleep` left out. */
  readonly log: readonly (readonly unknown[])[];
  readonly sleeps: readonly number[];
  /** Every token sent to the host's token route. */
  readonly tokens: readonly string[];
  calls(name: string): (readonly unknown[])[];
  /** How often a child was spawned while another ran. */
  overlaps(): number;
  /** Where the last gate forwards to now. */
  gateHost(): Endpoint | undefined;
  /** The text of `host.json`, or `undefined` when there is none. */
  record(): string | undefined;
}

function rig(worldText: string | undefined = JSON.stringify(WORLD)): Rig {
  const dir = temporaryDirectory();
  if (worldText !== undefined) writeFileSync(join(dir, 'world.json'), worldText);
  const log: (readonly unknown[])[] = [];
  const sleeps: number[] = [];
  const tokens: string[] = [];
  const children: FakeChild[] = [];
  let pings = 0;
  let overlaps = 0;
  let gateOptions: GateOptions | undefined;
  const script: Script = {
    childPid: CHILD_PID,
    processes: new Map([0, 1, 2, 3].map((n) => [CHILD_PID + n, childIdentity(n)])),
    programs: new Map(),
    started: undefined,
    writesKey: true,
    startGate: async () => undefined,
    portFree: async (port) =>
      !script.programs.has(port) &&
      !children.some((child) => child.at.port === port && !child.hasExited()),
    internalPort: async (except) => {
      const port = ALTERNATIVES.find((one) => !except.includes(one) && !script.programs.has(one));
      if (port === undefined) throw new Error('no port is left (test)');
      return port;
    },
    hostPing: async () => OK,
    publicKey: async () => KEY_ANSWER,
    exchange: genuineAnswer,
    gatePing: async () => OK,
    onSpawn: () => undefined,
    onChildSignal: (signal, child) => child.exit(`stopped by ${signal}`),
    onKill: () => undefined,
    onSleep: () => undefined,
    slept: async () => undefined,
  };
  const newChild = (args: readonly string[]): FakeChild => {
    const [address = '', port] = (args[args.indexOf('--listen-addr') + 1] ?? '').split(':');
    const pid = script.childPid === undefined ? undefined : script.childPid + children.length;
    let exited = false;
    let settle: (text: string) => void = () => undefined;
    const child: FakeChild = {
      pid,
      at: { address, port: Number(port) },
      ...(script.started === undefined ? {} : { started: script.started }),
      exited: new Promise<string>((resolve) => {
        settle = resolve;
      }),
      kill: (signal) => {
        log.push(['child.kill', signal]);
        script.onChildSignal(signal, child);
      },
      exit: (text) => {
        exited = true;
        settle(text);
      },
      hasExited: () => exited,
    };
    return child;
  };
  const lastChild = (): FakeChild => {
    const child = children.at(-1);
    if (child === undefined) throw new Error('no child was spawned');
    return child;
  };
  const gateHost = (): Endpoint | undefined => {
    if (typeof gateOptions?.host !== 'function') throw new Error('the gate has no host function');
    return gateOptions.host();
  };
  /** What listens at `endpoint` beside the gate: another program, or the last child. */
  const programAt = (endpoint: Endpoint): Program => {
    const program = script.programs.get(endpoint.port);
    if (program !== undefined) return program;
    const at = children.at(-1)?.at;
    if (at?.address !== endpoint.address || at.port !== endpoint.port) return SILENT;
    return {
      ping: () => {
        pings += 1;
        return script.hostPing(pings);
      },
      publicKey: () => script.publicKey(),
      exchange: (token) => script.exchange(token),
    };
  };
  const deps: HostDeps = {
    spawn: (binary, args) => {
      log.push(['spawn', binary, args]);
      if (children.some((child) => !child.hasExited())) overlaps += 1;
      const child = newChild(args);
      children.push(child);
      if (script.writesKey && !existsSync(join(dir, 'keys', 'id_ecdsa'))) writeKeys(dir);
      script.onSpawn();
      return child;
    },
    identify: async (pid) => {
      log.push(['identify', pid]);
      return script.processes.get(pid);
    },
    kill: (pid, signal) => {
      log.push(['kill', pid, signal]);
      script.onKill(pid, signal);
    },
    portFree: (port) => {
      log.push(['portFree', port]);
      return script.portFree(port);
    },
    internalPort: (except) => {
      log.push(['internalPort', [...except]]);
      return script.internalPort(except);
    },
    startGate: async (options) => {
      log.push(['startGate', options]);
      await script.startGate();
      gateOptions = options;
      return {
        close: async () => {
          log.push(['gate.close']);
        },
      };
    },
    get: async (endpoint, path) => {
      log.push(['get', endpoint, path]);
      if (endpoint.port === GATE_AT.port) {
        return gateHost() === undefined ? { status: 502, body: '' } : script.gatePing();
      }
      const program = programAt(endpoint);
      return path === PUBLIC_KEY ? program.publicKey() : program.ping();
    },
    exchange: async (host, token) => {
      log.push(['exchange', host]);
      tokens.push(token);
      return programAt(host).exchange(token);
    },
    sleep: async (ms) => {
      sleeps.push(ms);
      script.onSleep();
      await new Promise((resolve) => {
        setImmediate(resolve);
      });
      await script.slept();
    },
  };
  const recordPath = join(dir, 'host.json');
  return {
    dir,
    deps,
    script,
    get child() {
      return lastChild();
    },
    children,
    log,
    sleeps,
    tokens,
    calls: (name) => log.filter(([called]) => called === name),
    overlaps: () => overlaps,
    gateHost,
    record: () => (existsSync(recordPath) ? readFileSync(recordPath, 'utf8') : undefined),
  };
}

/** A rig whose directory holds the record of an earlier host that is still running. */
function rigWithRecordedHost(): Rig {
  const r = rig();
  writeFileSync(join(r.dir, 'host.json'), RECORD_TEXT);
  r.script.processes.set(RECORDED_PID, RECORDED);
  return r;
}

/** The dependencies of `r`, with an `identify` that rejects for `pid` while `failing()`. */
const identifyFails = (r: Rig, pid: number, failing: () => boolean = () => true): HostDeps => ({
  ...r.deps,
  identify: async (asked) => {
    if (asked === pid && failing()) throw new Error(`process ${pid} was not looked up (test)`);
    return r.deps.identify(asked);
  },
});

function open(
  r: Rig,
  { deps = r.deps, steps }: { readonly deps?: HostDeps; readonly steps?: OpenSteps } = {},
): OpeningWorld {
  const opening = openWorld(r.dir, BINARY, ORIGIN, deps, steps);
  opening.opened.catch(() => undefined);
  return opening;
}

/** The address each child was told to listen at, in order. */
const listenedAt = (r: Rig): Endpoint[] => r.children.map(({ at }) => at);

const worldText = (r: Rig): string => readFileSync(join(r.dir, 'world.json'), 'utf8');

/** What the player is told; fails unless `opened` rejected with a `WorldRefusal`. */
async function refusalMessage(opening: OpeningWorld): Promise<string> {
  const outcome: unknown = await opening.opened.then(
    () => 'the world opened',
    (error: unknown) => error,
  );
  if (!(outcome instanceof WorldRefusal)) {
    throw new Error(`expected a WorldRefusal, got ${String(outcome)}`);
  }
  expect(outcome.message.trim()).not.toBe('');
  return outcome.message;
}

/** Once `ended` resolves: the gate closed once, the child told to stop, no child left, no record. */
async function expectStopped(r: Rig, opening: OpeningWorld): Promise<void> {
  await opening.ended;
  expect(r.calls('gate.close')).toHaveLength(1);
  expect(r.calls('child.kill')[0]).toEqual(['child.kill', 'SIGTERM']);
  expect(r.child.hasExited()).toBe(true);
  expect(r.children.filter((child) => !child.hasExited())).toEqual([]);
  expect(r.record()).toBeUndefined();
}

describe('openWorld, opening', () => {
  it('[lpw-12.1] opens only after the ping through the gate answered', async () => {
    const r = rig();
    let answerGate: (answer: Answer) => void = () => undefined;
    const held = new Promise<Answer>((resolve) => {
      answerGate = resolve;
    });
    r.script.gatePing = () => held;
    r.script.hostPing = async (n) => {
      if (n === 1) throw new Error('connect ECONNREFUSED (test)');
      return n === 2 ? { status: 503, body: '' } : OK;
    };
    const opening = open(r);
    let opened = false;
    opening.opened.then(
      () => {
        opened = true;
      },
      () => undefined,
    );
    await soon(() => {
      expect(r.log.at(-1)).toEqual(['get', GATE_AT, PING]);
    });
    for (let i = 0; i < 5; i++) await r.deps.sleep(0);
    expect(opened).toBe(false);
    answerGate(OK);
    expect(await opening.opened).toEqual(WORLD);
    expect(r.log.filter(([name]) => name !== 'identify')).toEqual([
      ['startGate', { port: WORLD.port, origin: ORIGIN, db: WORLD.db, host: expect.any(Function) }],
      ['portFree', HOST_AT.port],
      ['spawn', BINARY, hostArguments(r.dir, HOST_AT)],
      ['get', HOST_AT, PING],
      ['get', HOST_AT, PING],
      ['get', HOST_AT, PING],
      ['get', HOST_AT, PUBLIC_KEY],
      ['exchange', HOST_AT],
      ['get', GATE_AT, PING],
    ]);
  });

  it('[lpw-12.1] writes the host configuration before it starts the host', async () => {
    const r = rig();
    const path = join(r.dir, 'data', 'config.toml');
    let atSpawn: string | undefined;
    r.script.onSpawn = () => {
      atSpawn = readFileSync(path, 'utf8');
    };
    await open(r).opened;
    expect(atSpawn).toBe(FRESH_CONFIG);
  });

  it('[lpw-12.1] keeps the settings of an existing configuration', async () => {
    const r = rig();
    const path = join(r.dir, 'data', 'config.toml');
    const existing = '[logs]\nlevel = "error"\n';
    mkdirSync(join(r.dir, 'data'));
    writeFileSync(path, existing);
    await open(r).opened;
    expect(readFileSync(path, 'utf8')).toBe(hostConfig(existing));
  });

  it('[lpw-12.1] refuses with the exit text when the child exits while starting', async () => {
    const r = rig();
    r.script.hostPing = async (n) => {
      if (n === 3) r.child.exit('exit code 1: no such data directory');
      return refuseConnection();
    };
    const opening = open(r);
    expect(await refusalMessage(opening)).toContain('exit code 1: no such data directory');
    await opening.ended;
    expect(r.calls('gate.close')).toHaveLength(1);
    expect(r.record()).toBeUndefined();
  });

  it.each([
    { label: 'another key', publicKey: async () => ({ status: 200, body: 'another key' }) },
    { label: 'the key with a 404', publicKey: async () => ({ status: 404, body: PEM }) },
    { label: 'nothing', publicKey: refuseConnection },
  ])('[lpw-12.1] refuses when the key route answers $label', async ({ publicKey }) => {
    const r = rig();
    r.script.publicKey = publicKey;
    const opening = open(r);
    expect(await refusalMessage(opening)).toBe(NOT_THE_HOST);
    await expectStopped(r, opening);
    expect(r.calls('get')).not.toContainEqual(['get', GATE_AT, PING]);
  });

  it('[lpw-12.1] refuses when the world holds no key file to compare', async () => {
    const r = rig();
    r.script.writesKey = false;
    const opening = open(r);
    await refusalMessage(opening);
    await expectStopped(r, opening);
  });

  it('[lpw-12.1] refuses when the child has exited though the key answered', async () => {
    const r = rig();
    r.script.publicKey = async () => {
      r.child.exit('exit code 1');
      return KEY_ANSWER;
    };
    const opening = open(r);
    await refusalMessage(opening);
    await opening.ended;
    expect(r.calls('gate.close')).toHaveLength(1);
    expect(r.record()).toBeUndefined();
  });

  it.each([
    { label: 'answers 404', gatePing: async () => ({ status: 404, body: '' }) },
    { label: 'rejects', gatePing: refuseConnection },
  ])('[lpw-12.1] refuses when the ping through the gate $label', async ({ gatePing }) => {
    const r = rig();
    r.script.gatePing = gatePing;
    const opening = open(r);
    await refusalMessage(opening);
    await expectStopped(r, opening);
  });

  it('[lpw-12.1] gives up on a host that never answers after 1500 polls', async () => {
    const r = rig();
    r.script.hostPing = refuseConnection;
    const opening = open(r);
    await refusalMessage(opening);
    await expectStopped(r, opening);
    expect(r.calls('get')).toHaveLength(1500);
  });

  it.each([
    { label: 'missing', text: undefined },
    { label: 'not JSON', text: '{' },
    { label: 'without a port', text: '{"db":"my-world"}' },
  ])('[lpw-12.1] refuses a world whose file is $label and calls nothing', async ({ text }) => {
    const r = rig(text ?? '');
    if (text === undefined) rmSync(join(r.dir, 'world.json'));
    const opening = open(r);
    await refusalMessage(opening);
    await opening.ended;
    expect(r.log).toEqual([]);
  });

  it('[lpw-12.1] refuses when the gate cannot start and starts no host', async () => {
    const r = rig();
    r.script.startGate = async () => {
      throw new Error('listen EACCES (test)');
    };
    const opening = open(r);
    await refusalMessage(opening);
    await opening.ended;
    expect(r.calls('spawn')).toEqual([]);
  });

  it('[lpw-12.1] refuses when the binary cannot be started', async () => {
    const r = rig();
    r.script.childPid = undefined;
    r.script.hostPing = refuseConnection;
    r.script.onSpawn = () => {
      r.child.exit('spawn ENOENT');
    };
    const opening = open(r);
    expect(await refusalMessage(opening)).toContain('spawn ENOENT');
    await opening.ended;
    expect(r.calls('gate.close')).toHaveLength(1);
    expect(r.calls('identify')).toEqual([]);
    expect(r.record()).toBeUndefined();
  });
});

describe('openWorld, a child that does not run the host program yet', () => {
  /** Open with a child whose `started` is pending, until the opening has waited 5 polls on it.
   *  Every later poll is held until `release`. */
  async function openPending(
    r: Rig,
  ): Promise<{ opening: OpeningWorld; start: () => void; release: () => void }> {
    let start: () => void = () => undefined;
    r.script.started = new Promise((resolve) => {
      start = resolve;
    });
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    r.script.slept = async () => {
      if (r.sleeps.length > 5) await held;
    };
    const opening = open(r);
    await soon(() => {
      expect(r.calls('spawn')).toHaveLength(1);
      expect(r.sleeps).toHaveLength(6);
    });
    expect(r.calls('identify')).toEqual([]);
    expect(r.record()).toBeUndefined();
    return { opening, start, release };
  }

  it('records the identity the child has once it runs the host program [rb-178.1]', async () => {
    const r = rig();
    r.script.processes.set(CHILD_PID, { ...CHILD, executable: '/opt/game/electron' });
    const { opening, start } = await openPending(r);
    r.script.processes.set(CHILD_PID, CHILD);
    start();
    await opening.opened;
    expect(parseHostRecord(r.record() ?? '')).toEqual({ pid: CHILD_PID, ...CHILD });
  });

  it('close() before the child runs the host program ends the opening and stops it [rb-178.1]', async () => {
    const r = rig();
    const { opening } = await openPending(r);
    const closing = opening.close();
    expect(await refusalMessage(opening)).toBe('the world was closed while it was opening');
    await closing;
    await expectStopped(r, opening);
  });

  it('refuses with the exit text of a child that never ran the host program [rb-178.1]', async () => {
    const r = rig();
    const { opening } = await openPending(r);
    r.child.exit('exit code 1: gone early');
    expect(await refusalMessage(opening)).toContain('exit code 1: gone early');
    await opening.ended;
    expect(r.record()).toBeUndefined();
  });

  it('refuses and stops a child that never runs the host program [rb-178.1]', async () => {
    const r = rig();
    const { opening, release } = await openPending(r);
    let recorded = false;
    let polls = 0;
    r.script.onChildSignal = (signal, child) => {
      recorded = r.record() !== undefined;
      polls = r.sleeps.length;
      child.exit(`stopped by ${signal}`);
    };
    release();
    expect(await refusalMessage(opening)).toBe(NO_ANSWER);
    await expectStopped(r, opening);
    expect(r.calls('identify')).toEqual([]);
    expect(recorded).toBe(false);
    expect(polls).toBe(1500);
  });
});

describe('openWorld, closing', () => {
  it('[lpw-12.5] close() stops the gate and the host and removes the record', async () => {
    const r = rig();
    const opening = open(r);
    await opening.opened;
    expect(r.record()).toBeDefined();
    expect(r.calls('child.kill')).toEqual([]);
    expect(r.calls('gate.close')).toEqual([]);
    await opening.close();
    await expectStopped(r, opening);
    expect(r.calls('child.kill')).toHaveLength(1);
  });

  it('[lpw-12.5] keeps the record and stays open-ended until the host has exited', async () => {
    const r = rig();
    const opening = open(r);
    await opening.opened;
    let ended = false;
    opening.ended.then(() => {
      ended = true;
    });
    let polls = 0;
    let atExit: { readonly recorded: boolean; readonly ended: boolean } | undefined;
    r.script.onChildSignal = () => undefined;
    r.script.onSleep = () => {
      polls += 1;
      if (polls !== 5) return;
      atExit = { recorded: r.record() !== undefined, ended };
      r.child.exit('stopped');
    };
    await opening.close();
    expect(atExit).toEqual({ recorded: true, ended: false });
    await expectStopped(r, opening);
  });

  it('[lpw-12.5] a second close() stops nothing again', async () => {
    const r = rig();
    const opening = open(r);
    await opening.opened;
    await Promise.all([opening.close(), opening.close()]);
    await opening.close();
    await opening.ended;
    expect(r.calls('child.kill')).toEqual([['child.kill', 'SIGTERM']]);
    expect(r.calls('gate.close')).toHaveLength(1);
  });

  it('[lpw-12.5] close() kills a host that ignores SIGTERM', async () => {
    const r = rig();
    const opening = open(r);
    await opening.opened;
    r.script.onChildSignal = (signal) => {
      if (signal === 'SIGKILL') r.child.exit('killed');
    };
    const before = r.sleeps.length;
    await opening.close();
    await expectStopped(r, opening);
    expect(r.calls('child.kill')).toEqual([
      ['child.kill', 'SIGTERM'],
      ['child.kill', 'SIGKILL'],
    ]);
    expect(r.sleeps.length - before).toBeGreaterThanOrEqual(99);
  });

  it('[lpw-12.5] close() while the host is starting ends the opening', async () => {
    const r = rig();
    let closing: Promise<void> | undefined;
    r.script.hostPing = async (n) => {
      if (n === 3) closing = opening.close();
      return refuseConnection();
    };
    const opening = open(r);
    await refusalMessage(opening);
    await closing;
    await expectStopped(r, opening);
    expect(r.calls('get').length).toBeLessThan(10);
  });

  it('[lpw-12.5] close() while the host is being spawned still stops it', async () => {
    const r = rig();
    r.script.onSpawn = () => {
      opening.close();
    };
    const opening = open(r);
    await refusalMessage(opening);
    await expectStopped(r, opening);
  });

  it('[lpw-12.5] close() while the gate is starting closes it and starts no host', async () => {
    const r = rig();
    let startGate: () => void = () => undefined;
    r.script.startGate = () =>
      new Promise((resolve) => {
        startGate = () => resolve();
      });
    const opening = open(r);
    await soon(() => {
      expect(r.calls('startGate')).toHaveLength(1);
    });
    const closing = opening.close();
    startGate();
    await refusalMessage(opening);
    await closing;
    await opening.ended;
    expect(r.calls('gate.close')).toHaveLength(1);
    expect(r.calls('spawn')).toEqual([]);
  });

  it('[lpw-12.5] a host that exits by itself closes the gate and removes the record', async () => {
    const r = rig();
    const opening = open(r);
    await opening.opened;
    expect(r.record()).toBeDefined();
    r.child.exit('exit code 101');
    await opening.ended;
    expect(r.calls('gate.close')).toHaveLength(1);
    expect(r.record()).toBeUndefined();
    await opening.close();
    expect(r.calls('gate.close')).toHaveLength(1);
  });
});

describe('openWorld, the recorded host', () => {
  it('[lpw-12.5] stops a recorded host that still runs before it starts its own', async () => {
    const r = rigWithRecordedHost();
    let polls = 0;
    r.script.onSleep = () => {
      polls += 1;
      if (polls === 3) r.script.processes.delete(RECORDED_PID);
    };
    let runningAtSpawn = true;
    r.script.onSpawn = () => {
      runningAtSpawn = r.script.processes.has(RECORDED_PID);
    };
    expect(await open(r).opened).toEqual(WORLD);
    expect(r.calls('kill')).toEqual([['kill', RECORDED_PID, 'SIGTERM']]);
    expect(runningAtSpawn).toBe(false);
    expect(parseHostRecord(r.record() ?? '')).toEqual({ pid: CHILD_PID, ...CHILD });
  });

  it('[lpw-12.5] counts a recorded pid that another process took over as stopped', async () => {
    const r = rigWithRecordedHost();
    r.script.onKill = () => {
      r.script.processes.set(RECORDED_PID, { ...RECORDED, startedAt: 'boot:800' });
    };
    expect(await open(r).opened).toEqual(WORLD);
    expect(r.calls('kill')).toEqual([['kill', RECORDED_PID, 'SIGTERM']]);
  });

  it('[lpw-12.5] kills a recorded host that survives SIGTERM', async () => {
    const r = rigWithRecordedHost();
    r.script.onKill = (pid, signal) => {
      if (signal === 'SIGKILL') r.script.processes.delete(pid);
    };
    expect(await open(r).opened).toEqual(WORLD);
    expect(r.calls('kill')).toEqual([
      ['kill', RECORDED_PID, 'SIGTERM'],
      ['kill', RECORDED_PID, 'SIGKILL'],
    ]);
  });

  it('[lpw-12.5] refuses, keeping the record, when a recorded host cannot be stopped', async () => {
    const r = rigWithRecordedHost();
    const opening = open(r);
    await refusalMessage(opening);
    await opening.ended;
    expect(r.calls('kill')).toEqual([
      ['kill', RECORDED_PID, 'SIGTERM'],
      ['kill', RECORDED_PID, 'SIGKILL'],
    ]);
    expect(r.calls('spawn')).toEqual([]);
    expect(r.calls('gate.close')).toHaveLength(1);
    expect(r.record()).toBe(RECORD_TEXT);
  });

  it.each([
    {
      label: 'whose pid runs another executable',
      text: RECORD_TEXT,
      process: { ...RECORDED, executable: '/usr/bin/editor' },
    },
    {
      label: 'whose pid started at another time',
      text: RECORD_TEXT,
      process: { ...RECORDED, startedAt: 'boot:101' },
    },
    {
      label: 'whose pid no process has, or this system cannot name',
      text: RECORD_TEXT,
      process: undefined,
    },
    {
      label: 'that is not a record, though its pid runs',
      text: JSON.stringify({ pid: String(RECORDED_PID), ...RECORDED }),
      process: RECORDED,
    },
    { label: 'that is not JSON', text: '{"pid":4242', process: RECORDED },
  ])('[lpw-12.5] stops no process for a record $label', async ({ text, process: running }) => {
    const r = rig();
    writeFileSync(join(r.dir, 'host.json'), text);
    if (running !== undefined) r.script.processes.set(RECORDED_PID, running);
    let atSpawn: string | undefined = 'not spawned';
    r.script.onSpawn = () => {
      atSpawn = r.record();
    };
    expect(await open(r).opened).toEqual(WORLD);
    expect(r.calls('kill')).toEqual([]);
    expect(atSpawn).toBeUndefined();
  });

  it('[lpw-12.5] records the host it started', async () => {
    const r = rig();
    await open(r).opened;
    expect(parseHostRecord(r.record() ?? '')).toEqual({ pid: CHILD_PID, ...CHILD });
  });

  it('[lpw-12.5] writes no record for a host this system cannot identify', async () => {
    const r = rig();
    r.script.processes.clear();
    expect(await open(r).opened).toEqual(WORLD);
    expect(r.record()).toBeUndefined();
  });

  it('[rb-183.C1.1] refuses, touching nothing, when the recorded host cannot be looked up', async () => {
    const r = rigWithRecordedHost();
    const opening = open(r, { deps: identifyFails(r, RECORDED_PID) });
    await refusalMessage(opening);
    await opening.ended;
    expect(r.calls('kill')).toEqual([]);
    expect(r.calls('spawn')).toEqual([]);
    expect(r.record()).toBe(RECORD_TEXT);
  });

  it('[rb-183.C1.1] does not take a stopping host for gone when it cannot be looked up', async () => {
    const r = rigWithRecordedHost();
    const told = (): boolean => r.calls('kill').length > 0;
    const opening = open(r, { deps: identifyFails(r, RECORDED_PID, told) });
    await refusalMessage(opening);
    await opening.ended;
    expect(r.calls('spawn')).toEqual([]);
    expect(r.record()).toBe(RECORD_TEXT);
  });

  it('[rb-183.C1.1] opens with no record when its own new host cannot be looked up', async () => {
    const r = rig();
    const opening = open(r, { deps: identifyFails(r, CHILD_PID) });
    expect(await opening.opened).toEqual(WORLD);
    expect(r.record()).toBeUndefined();
  });
});

describe('openWorld, a lookup of its new host that never answers', () => {
  /** The dependencies of `r`, with an `identify` that stays pending for the new host for good;
   *  `meanwhile` runs once it was asked. */
  const identifyStalls = (r: Rig, meanwhile: () => void): HostDeps => ({
    ...r.deps,
    identify: (pid) => {
      if (pid !== CHILD_PID) return r.deps.identify(pid);
      setImmediate(meanwhile);
      return new Promise(() => undefined);
    },
  });

  it.each([
    { label: 'stops at SIGTERM', stopsAt: 'SIGTERM' },
    { label: 'stops only at SIGKILL', stopsAt: 'SIGKILL' },
  ])('[rb-183.C1.1] close() meanwhile ends the opening of a host that $label', async ({
    stopsAt,
  }) => {
    const r = rig();
    r.script.onChildSignal = (signal, child) => {
      if (signal === stopsAt) child.exit(`stopped by ${signal}`);
    };
    let closing: Promise<void> | undefined;
    const deps = identifyStalls(r, () => {
      closing = opening.close();
    });
    const opening = open(r, { deps });
    await refusalMessage(opening);
    expect(closing).toBeDefined();
    await closing;
    await expectStopped(r, opening);
  });

  it('[rb-183.C1.1] refuses with what the host said when it exits meanwhile', async () => {
    const r = rig();
    const exitText = 'exit code 1: gone early';
    const opening = open(r, { deps: identifyStalls(r, () => r.child.exit(exitText)) });
    expect(await refusalMessage(opening)).toContain(exitText);
    await opening.ended;
    expect(r.calls('gate.close')).toHaveLength(1);
    expect(r.record()).toBeUndefined();
  });
});

describe('openWorld, a taken port', () => {
  it("[lpw-12.6] names the world's port when it is taken and starts nothing", async () => {
    const r = rigWithRecordedHost();
    r.script.startGate = async () => {
      throw Object.assign(new Error('taken'), { code: 'EADDRINUSE' });
    };
    const opening = open(r);
    expect(await refusalMessage(opening)).toContain(String(WORLD.port));
    await opening.ended;
    expect(r.log.map(([name]) => name)).toEqual(['startGate']);
    expect(r.record()).toBe(RECORD_TEXT);
    expect(existsSync(join(r.dir, 'data'))).toBe(false);
  });
});

// --- the host's own port ----------------------------------------------------------------------

describe('openWorld, the internal port', () => {
  it('[lpw-50.1] starts the host at the recorded port of 127.0.0.1 at every open', async () => {
    const r = rig();
    for (let i = 0; i < 2; i++) {
      const opening = open(r);
      expect(await opening.opened).toEqual(WORLD);
      await opening.close();
    }
    expect(listenedAt(r)).toEqual([HOST_AT, HOST_AT]);
    expect(r.calls('internalPort')).toEqual([]);
  });

  it('[lpw-50.5] asks for the port once the recorded host is gone, and starts on it', async () => {
    const r = rigWithRecordedHost();
    r.script.portFree = async () => !r.script.processes.has(RECORDED_PID);
    let polls = 0;
    r.script.onSleep = () => {
      polls += 1;
      if (polls === 3) r.script.processes.delete(RECORDED_PID);
    };
    expect(await open(r).opened).toEqual(WORLD);
    expect(r.calls('kill')).toEqual([['kill', RECORDED_PID, 'SIGTERM']]);
    expect(listenedAt(r)).toEqual([HOST_AT]);
    expect(r.calls('internalPort')).toEqual([]);
  });

  it('[lpw-50.2] opens on another port beside a program that holds it, changing neither', async () => {
    const text = `{ "db": "${WORLD.db}", "port": ${WORLD.port}, "internalPort": ${HOST_AT.port} }\n`;
    const r = rig(text);
    r.script.programs.set(HOST_AT.port, SILENT);
    expect(await open(r).opened).toEqual(WORLD);
    expect(listenedAt(r)).toEqual([ALTERNATIVE_AT]);
    expect(r.calls('internalPort')).toEqual([['internalPort', [HOST_AT.port]]]);
    expect(r.gateHost()).toEqual(ALTERNATIVE_AT);
    expect(r.calls('kill')).toEqual([]);
    expect(r.calls('child.kill')).toEqual([]);
    expect(worldText(r)).toBe(text);
  });

  it('[lpw-50.2] tries the recorded port first at the open after an alternative', async () => {
    const r = rig();
    r.script.programs.set(HOST_AT.port, SILENT);
    const first = open(r);
    await first.opened;
    await first.close();
    r.script.programs.clear();
    await open(r).opened;
    expect(listenedAt(r)).toEqual([ALTERNATIVE_AT, HOST_AT]);
  });

  it.each([
    { label: 'says the port is in use', text: takenText(HOST_AT.port), held: false },
    {
      label: 'says the address is in use',
      text: 'exit code 1: Error: Address already in use (os error 98)',
      held: false,
    },
    { label: 'says nothing, its port held', text: 'exit code 1', held: true },
  ])('[lpw-50.2] starts another host when the first exits and $label', async ({ text, held }) => {
    const r = rig();
    r.script.onSpawn = () => {
      if (r.children.length > 1) return;
      if (held) r.script.programs.set(HOST_AT.port, SILENT);
      r.child.exit(text);
    };
    expect(await open(r).opened).toEqual(WORLD);
    expect(listenedAt(r)).toEqual([HOST_AT, ALTERNATIVE_AT]);
    expect(r.calls('internalPort')).toEqual([['internalPort', [HOST_AT.port]]]);
    expect(r.overlaps()).toBe(0);
    expect(worldText(r)).toBe(JSON.stringify(WORLD));
  });

  it('[lpw-50.2] records only the host that runs', async () => {
    const r = rig();
    let atExit: string | undefined;
    let atSecond: string | undefined = 'no second host';
    r.script.onSpawn = () => {
      if (r.children.length === 1) r.script.programs.set(HOST_AT.port, SILENT);
      else atSecond = r.record();
    };
    let polls = 0;
    r.script.onSleep = () => {
      polls += 1;
      if (polls !== 3) return;
      atExit = r.record();
      r.child.exit(takenText(HOST_AT.port));
    };
    await open(r).opened;
    expect(parseHostRecord(atExit ?? '')).toEqual({ pid: CHILD_PID, ...CHILD });
    expect(atSecond).toBeUndefined();
    expect(parseHostRecord(r.record() ?? '')).toEqual({ pid: CHILD_PID + 1, ...childIdentity(1) });
  });

  it('[lpw-50.2] refuses after four hosts that found their port taken, and leaves nothing', async () => {
    const r = rig();
    r.script.onSpawn = () => r.child.exit(takenText(r.child.at.port));
    const opening = open(r);
    const message = await refusalMessage(opening);
    expect(message).toContain('other programs took each of the 4 ports');
    expect(message).toContain(takenText(ALTERNATIVES[2]));
    await opening.ended;
    const tried = [HOST_AT.port, ...ALTERNATIVES.slice(0, 3)];
    expect(listenedAt(r).map(({ port }) => port)).toEqual(tried);
    expect(r.calls('internalPort')).toEqual(
      [1, 2, 3].map((count) => ['internalPort', tried.slice(0, count)]),
    );
    expect(r.overlaps()).toBe(0);
    expect(r.calls('gate.close')).toHaveLength(1);
    expect(r.record()).toBeUndefined();
  });

  it.each([
    { label: 'stops for another reason', pid: CHILD_PID, text: 'exit code 1: no such directory' },
    { label: 'cannot be started', pid: undefined, text: 'spawn ENOENT' },
  ])('[lpw-50.2] starts no other host when the first $label', async ({ pid, text }) => {
    const r = rig();
    r.script.childPid = pid;
    r.script.onSpawn = () => r.child.exit(text);
    const opening = open(r);
    expect(await refusalMessage(opening)).toContain(text);
    await opening.ended;
    expect(listenedAt(r)).toEqual([HOST_AT]);
    expect(r.calls('gate.close')).toHaveLength(1);
    expect(r.record()).toBeUndefined();
  });
});

describe('openWorld, a world with no internal port on record', () => {
  /** Every file under `dir` but its world file, with its text. */
  const otherFiles = (dir: string): Record<string, string> =>
    Object.fromEntries(
      readdirSync(dir, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile() && entry.name !== 'world.json')
        .map((entry) => join(entry.parentPath, entry.name))
        .map((path) => [path, readFileSync(path, 'utf8')]),
    );

  it('[lpw-50.3] is given one, changing nothing else, and keeps it', async () => {
    const r = rig(JSON.stringify(EARLIER_WORLD));
    writeKeys(r.dir);
    writeConfig(r, FRESH_CONFIG);
    writeFileSync(join(r.dir, 'data', 'program-bytes'), 'the module');
    writeFileSync(join(r.dir, 'state.json'), '{"name":"w"}');
    const before = otherFiles(r.dir);
    const given = { ...EARLIER_WORLD, internalPort: ALTERNATIVE_AT.port };
    for (let i = 0; i < 2; i++) {
      const opening = open(r);
      expect(await opening.opened).toEqual(given);
      await opening.close();
      expect(JSON.parse(worldText(r))).toEqual(given);
      expect(otherFiles(r.dir)).toEqual(before);
    }
    expect(r.calls('internalPort')).toEqual([['internalPort', [WORLD.port]]]);
    expect(listenedAt(r)).toEqual([ALTERNATIVE_AT, ALTERNATIVE_AT]);
  });

  it.each<{ label: string; arrange: (r: Rig) => OpenSteps }>([
    {
      label: 'beforeHost refuses',
      arrange: () => ({
        beforeHost: async () => {
          throw new WorldRefusal('this build cannot (test)');
        },
      }),
    },
    {
      label: "the world's own port is taken",
      arrange: (r) => {
        r.script.startGate = async () => {
          throw Object.assign(new Error('taken'), { code: 'EADDRINUSE' });
        };
        return {};
      },
    },
  ])('[lpw-50.3] is left as it was when $label', async ({ arrange }) => {
    const r = rig(JSON.stringify(EARLIER_WORLD));
    const opening = open(r, { steps: arrange(r) });
    await refusalMessage(opening);
    await opening.ended;
    expect(worldText(r)).toBe(JSON.stringify(EARLIER_WORLD));
    expect(r.calls('internalPort')).toEqual([]);
  });
});

describe('openWorld, who is taken for the host', () => {
  it("[lpw-50.2] asks with a new token of the world's key each time", async () => {
    const r = rig();
    for (let i = 0; i < 2; i++) {
      const opening = open(r);
      await opening.opened;
      await opening.close();
    }
    expect(r.tokens).toHaveLength(2);
    for (const token of r.tokens) {
      expect(signedByWorld(token)).toBe(true);
      expect(partOf(token, 0)).toMatchObject({ alg: 'ES256' });
      expect(partOf(token, 1)).toStrictEqual({
        sub: expect.stringMatching(/./),
        iss: 'localhost',
        aud: [],
        iat: 0,
      });
    }
    expect(new Set(r.tokens.map((token) => partOf(token, 1).sub)).size).toBe(2);
  });

  it('[lpw-50.2] gives the gate the host from its answer to its exit', async () => {
    const r = rig();
    let before: unknown = 'not asked';
    r.script.exchange = (token) => {
      before = r.gateHost();
      return genuineAnswer(token);
    };
    const opening = open(r);
    await opening.opened;
    expect(before).toBeUndefined();
    expect(r.gateHost()).toEqual(HOST_AT);
    r.child.exit('exit code 101');
    await opening.ended;
    expect(r.gateHost()).toBeUndefined();
  });

  /** Another program that answers a ping, and the world's own public key unless told otherwise. */
  const impostor = (
    exchange: Program['exchange'],
    publicKey: Program['publicKey'] = async () => KEY_ANSWER,
  ): Program => ({ ping: async () => OK, publicKey, exchange });

  const OLDER_TOKEN = signed(worldKey.privateKey, hostClaims('an older sub'));
  const IMPOSTORS = [
    { label: 'does not answer the challenge', program: impostor(refuseConnection) },
    { label: 'echoes the token', program: impostor(async (token) => tokenAnswer(token)) },
    { label: 'replays an older token', program: impostor(async () => tokenAnswer(OLDER_TOKEN)) },
    {
      label: 'signs with another key',
      program: impostor(async (token) =>
        tokenAnswer(signed(otherKey.privateKey, hostClaims(partOf(token, 1).sub))),
      ),
    },
    {
      label: 'gives another public key',
      program: impostor(genuineAnswer, async () => ({ status: 200, body: 'another key' })),
    },
    {
      label: 'answers the challenge with a 500',
      program: impostor(async (token) => ({ ...(await genuineAnswer(token)), status: 500 })),
    },
  ];

  it.each(
    IMPOSTORS,
  )('[lpw-50.2] is not a program that $label, and the world opens elsewhere', async ({
    program,
  }) => {
    const r = rig();
    r.script.onSpawn = () => {
      if (r.children.length === 1) r.script.programs.set(HOST_AT.port, program);
    };
    const gateHosts: unknown[] = [];
    r.script.onSleep = () => {
      if (r.children.length > 1) return;
      gateHosts.push(r.gateHost());
      if (gateHosts.length === 3) r.child.exit(takenText(HOST_AT.port));
    };
    const withHost = vi.fn(async (_host: Endpoint) => undefined);
    expect(await open(r, { steps: { withHost } }).opened).toEqual(WORLD);
    expect(gateHosts).toEqual([undefined, undefined, undefined]);
    expect(listenedAt(r)).toEqual([HOST_AT, ALTERNATIVE_AT]);
    expect(withHost.mock.calls).toEqual([[ALTERNATIVE_AT]]);
    expect(r.gateHost()).toEqual(ALTERNATIVE_AT);
    // One ping through the gate, and it is the last thing that was asked.
    expect(r.calls('get').filter(([, at]) => (at as Endpoint).port === GATE_AT.port)).toHaveLength(
      1,
    );
    expect(r.log.at(-1)).toEqual(['get', GATE_AT, PING]);
  });

  it('[lpw-50.2] waits past 200 answers of another program for its host to exit', async () => {
    const r = rig();
    let pings = 0;
    r.script.onSpawn = () => {
      if (r.children.length > 1) return;
      r.script.programs.set(HOST_AT.port, {
        ...impostor(refuseConnection),
        ping: async () => {
          pings += 1;
          if (pings === 1000) r.child.exit(takenText(HOST_AT.port));
          return OK;
        },
      });
    };
    expect(await open(r).opened).toEqual(WORLD);
    expect(pings).toBe(1000);
    expect(listenedAt(r)).toEqual([HOST_AT, ALTERNATIVE_AT]);
    expect(r.gateHost()).toEqual(ALTERNATIVE_AT);
  });

  it.each([
    { label: 'every ping', answers: () => true, message: NOT_THE_HOST },
    { label: 'only the last ping', answers: (n: number) => n === 1500, message: NOT_THE_HOST },
    { label: 'all but the last ping', answers: (n: number) => n < 1500, message: NO_ANSWER },
  ])('[lpw-50.2] refuses after 1500 polls beside a host that stays when another program answers $label', async ({
    answers,
    message,
  }) => {
    const r = rig();
    let pings = 0;
    r.script.onSpawn = () => {
      r.script.programs.set(HOST_AT.port, {
        ...impostor(refuseConnection),
        ping: async () => {
          pings += 1;
          return answers(pings) ? OK : refuseConnection();
        },
      });
    };
    const withHost = vi.fn(async () => undefined);
    const opening = open(r, { steps: { withHost } });
    expect(await refusalMessage(opening)).toBe(message);
    await expectStopped(r, opening);
    expect(pings).toBe(1500);
    expect(withHost).not.toHaveBeenCalled();
    expect(r.children).toHaveLength(1);
  });

  it.each<{ label: string; arrange: (r: Rig, exit: () => void) => OpenSteps }>([
    {
      label: 'while it answers the challenge',
      arrange: (r, exit) => {
        r.script.exchange = (token) => {
          exit();
          return genuineAnswer(token);
        };
        return {};
      },
    },
    {
      label: 'after it answered the challenge',
      arrange: (_r, exit) => ({ withHost: async () => exit() }),
    },
    {
      label: 'during the ping through the gate',
      arrange: (r, exit) => {
        r.script.gatePing = async () => {
          exit();
          return OK;
        };
        return {};
      },
    },
  ])('[lpw-50.2] refuses a host that exits $label', async ({ arrange }) => {
    const r = rig();
    const steps = arrange(r, () => r.child.exit('exit code 101'));
    const opening = open(r, { steps });
    await refusalMessage(opening);
    await opening.ended;
    expect(r.children).toHaveLength(1);
    expect(r.calls('gate.close')).toHaveLength(1);
    expect(r.gateHost()).toBeUndefined();
    expect(r.record()).toBeUndefined();
  });
});

describe('openWorld, closed while it looks for a port or its host', () => {
  /** Have the first child find its port taken. */
  const firstPortTaken = (r: Rig, onSecond: () => void = () => undefined): void => {
    r.script.onSpawn = () => {
      if (r.children.length === 1) r.child.exit(takenText(HOST_AT.port));
      else onSecond();
    };
  };

  it.each<{ label: string; arrange: (r: Rig, close: () => void) => void }>([
    {
      label: 'after the first host exited',
      arrange: (r, close) => {
        firstPortTaken(r);
        const { internalPort } = r.script;
        r.script.internalPort = (except) => {
          close();
          return internalPort(except);
        };
      },
    },
    { label: 'as the second host starts', arrange: (r, close) => firstPortTaken(r, close) },
    {
      label: 'while the host answers the challenge',
      arrange: (r, close) => {
        r.script.exchange = (token) => {
          close();
          return genuineAnswer(token);
        };
      },
    },
  ])('[lpw-50.2] close() $label leaves no host and no record', async ({ arrange }) => {
    const r = rig();
    let closing: Promise<void> | undefined;
    arrange(r, () => {
      closing = opening.close();
    });
    const opening = open(r);
    await refusalMessage(opening);
    expect(closing).toBeDefined();
    await closing;
    expect(r.children.filter((child) => !child.hasExited())).toEqual([]);
    expect(r.record()).toBeUndefined();
    expect(r.calls('gate.close')).toHaveLength(1);
  });

  it('[lpw-50.2] close() while another port is chosen starts no other host', async () => {
    const r = rig();
    firstPortTaken(r);
    const { internalPort } = r.script;
    let closing: Promise<void> | undefined;
    r.script.internalPort = (except) => {
      closing = opening.close();
      return internalPort(except);
    };
    const opening = open(r);
    await refusalMessage(opening);
    expect(closing).toBeDefined();
    await closing;
    expect(listenedAt(r)).toEqual([HOST_AT]);
    expect(r.record()).toBeUndefined();
  });
});

describe('openWorld, a program on the port that never answers', () => {
  const REQUESTS: { label: string; request: keyof Program }[] = [
    { label: 'the ping', request: 'ping' },
    { label: 'the public key', request: 'publicKey' },
    { label: 'the challenge', request: 'exchange' },
  ];

  /** Put a program on the first child's port that leaves `request` pending for good, and run
   *  `meanwhile` once it was asked. */
  const stallAt = (r: Rig, request: keyof Program, meanwhile: () => void): void => {
    r.script.onSpawn = () => {
      if (r.children.length > 1) return;
      r.script.programs.set(HOST_AT.port, {
        ping: async () => OK,
        publicKey: async () => KEY_ANSWER,
        exchange: genuineAnswer,
        [request]: () => {
          setImmediate(meanwhile);
          return new Promise<Answer>(() => undefined);
        },
      });
    };
  };

  it.each(
    REQUESTS,
  )('[lpw-50.2] opens elsewhere once the host exits while $label is pending', async ({
    request,
  }) => {
    const r = rig();
    const exit = vi.fn(() => r.child.exit(takenText(HOST_AT.port)));
    stallAt(r, request, exit);
    expect(await open(r).opened).toEqual(WORLD);
    expect(exit).toHaveBeenCalledTimes(1);
    expect(listenedAt(r)).toEqual([HOST_AT, ALTERNATIVE_AT]);
    expect(r.gateHost()).toEqual(ALTERNATIVE_AT);
  });

  it.each(REQUESTS)('[lpw-50.2] close() while $label is pending ends the opening', async ({
    request,
  }) => {
    const r = rig();
    let closing: Promise<void> | undefined;
    stallAt(r, request, () => {
      closing = opening.close();
    });
    const opening = open(r);
    await refusalMessage(opening);
    expect(closing).toBeDefined();
    await closing;
    await expectStopped(r, opening);
    expect(r.children).toHaveLength(1);
  });
});

describe('openWorld, a private key it cannot use', () => {
  it.each([
    { label: 'is missing', spoil: (path: string): void => rmSync(path) },
    { label: 'is not a key', spoil: (path: string): void => writeFileSync(path, 'not a key') },
  ])('[lpw-50.2] refuses at the first poll that needs the key when it $label', async ({
    spoil,
  }) => {
    const r = rig();
    r.script.onSpawn = () => spoil(join(r.dir, 'keys', 'id_ecdsa'));
    const opening = open(r);
    expect(await refusalMessage(opening)).toBe(
      "this world's private key (keys/id_ecdsa) cannot be used",
    );
    await expectStopped(r, opening);
    expect(r.calls('get')).toEqual([
      ['get', HOST_AT, PING],
      ['get', HOST_AT, PUBLIC_KEY],
    ]);
    expect(r.calls('exchange')).toEqual([]);
    expect(r.children).toHaveLength(1);
  });
});

describe('freeInternalPort', () => {
  /** The ports it goes through before any other. */
  const listed = (): number[] => [...INTERNAL_PORTS];

  interface Asked {
    readonly start?: number;
    readonly free?: (port: number) => boolean;
    /** What `anyPort` draws, in turn. */
    readonly draws?: readonly number[];
    readonly except?: readonly number[];
  }

  async function ask({ start = 0, free = () => true, draws = [], except = [] }: Asked) {
    const probed: number[] = [];
    const left = [...draws];
    const randomBelow = vi.fn((_n: number) => start);
    const deps = {
      portFree: async (port: number) => {
        probed.push(port);
        return free(port);
      },
      anyPort: async () => {
        const port = left.shift();
        if (port === undefined) throw new Error('no draw is left (test)');
        return port;
      },
      randomBelow,
    };
    return { port: await freeInternalPort(deps, except), probed, randomBelow };
  }

  it('[lpw-50.1] begins at a drawn one of the ports a browser refuses', async () => {
    const { port, randomBelow } = await ask({ start: 5 });
    expect(port).toBe(listed()[5]);
    expect(randomBelow.mock.calls).toEqual([[listed().length]]);
  });

  it('[lpw-50.1] goes on past the last to the first until one is free', async () => {
    const ports = listed();
    const start = ports.length - 1;
    const { port, probed } = await ask({ start, free: (one) => one === ports[2] });
    expect(port).toBe(ports[2]);
    expect(probed).toEqual([ports[start], ports[0], ports[1], ports[2]]);
  });

  it('[lpw-50.2] skips the ports it is told to', async () => {
    const ports = listed();
    const { port } = await ask({ start: 3, except: [ports[3], ports[4]] });
    expect(port).toBe(ports[5]);
  });

  it('[lpw-50.2] takes any port once every listed one is taken, but none it must not', async () => {
    const result = await ask({ free: () => false, draws: [40001, 40001, 40002], except: [40001] });
    expect(result.port).toBe(40002);
    expect(result.probed.filter((port) => port < 1024)).toEqual([]);
    expect(result.probed).toEqual(expect.arrayContaining(listed()));
  });

  it('[lpw-50.4] never tries 4190 or 6679, which the Chromium in our Electron connects to', async () => {
    const open = [4190, 6679];
    const { port, probed } = await ask({ free: (one) => open.includes(one), draws: [40001] });
    expect(port).toBe(40001);
    expect(probed.filter((one) => open.includes(one))).toEqual([]);
    // Another browser may refuse them, so they stay ruled out for a world's own port.
    expect([...CHROMIUM_RESTRICTED]).toEqual(expect.arrayContaining(open));
  });
});

// --- the real dependencies --------------------------------------------------------------------

const listen = (server: net.Server, port: number, address: string): Promise<void> =>
  new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, address, () => {
      server.off('error', reject);
      resolve();
    });
  });

const stop = (server: net.Server): Promise<void> =>
  new Promise((resolve) => {
    server.close(() => resolve());
  });

describe.skipIf(!LINUX)('nodeHostDeps on this system', () => {
  it('[lpw-12.1] a missing binary gives a child with no pid that has ended', async () => {
    const child = nodeHostDeps().spawn(join(temporaryDirectory(), 'missing'), []);
    expect(child.pid).toBeUndefined();
    expect(await child.exited).not.toBe('');
  });

  it('[lpw-12.1] an exit is told with its code and what the child wrote to stderr', async () => {
    const child = nodeHostDeps().spawn(process.execPath, [
      '-e',
      'process.stderr.write("boom"); process.exit(3)',
    ]);
    expect(child.pid).toEqual(expect.any(Number));
    const text = await child.exited;
    expect(text).toContain('3');
    expect(text).toContain('boom');
  });

  it('[lpw-12.5] kill() ends the child, and the exit is told with its signal', async () => {
    const child = nodeHostDeps().spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)']);
    cleanups.push(() => {
      child.kill('SIGKILL');
    });
    child.kill('SIGTERM');
    expect(await child.exited).toContain('SIGTERM');
  });

  it('kill() ends a child that runs its program, and the exit is told with its signal [rb-178.1]', async () => {
    const child = nodeHostDeps().spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)']);
    cleanups.push(() => {
      child.kill('SIGKILL');
    });
    expect(child.started).toBeInstanceOf(Promise);
    await child.started;
    child.kill('SIGTERM');
    expect(await child.exited).toContain('SIGTERM');
  });

  it('[lpw-50.2] portFree() says whether a port of 127.0.0.1 can be listened on', async () => {
    const { portFree } = nodeHostDeps();
    const holder = net.createServer();
    await listen(holder, 0, '127.0.0.1');
    const { port } = holder.address() as net.AddressInfo;
    const whileHeld = await portFree(port);
    await stop(holder);
    expect(whileHeld).toBe(false);
    expect(await portFree(port)).toBe(true);
  });

  it('[lpw-50.1] internalPort() gives a listed port while one is free on this computer', async () => {
    const { portFree, internalPort } = nodeHostDeps();
    const free = await Promise.all(INTERNAL_PORTS.map(portFree));
    const port = await internalPort([]);
    expect(await portFree(port)).toBe(true);
    if (free.includes(true)) expect(INTERNAL_PORTS).toContain(port);
    expect(await internalPort([port])).not.toBe(port);
  });

  it('[lpw-50.2] internalPort() gives another free port when it may take no listed one', async () => {
    const { portFree, internalPort } = nodeHostDeps();
    const port = await internalPort(INTERNAL_PORTS);
    expect(INTERNAL_PORTS).not.toContain(port);
    expect(await portFree(port)).toBe(true);
  });

  it('[lpw-50.2] exchange() posts the token and answers the status and body', async () => {
    const seen: unknown[] = [];
    const server = http.createServer((request, response) => {
      seen.push([request.method, request.url, request.headers.authorization]);
      response.writeHead(418).end('an answer');
    });
    await listen(server, 0, '127.0.0.1');
    cleanups.push(async () => {
      const stopped = stop(server);
      server.closeAllConnections();
      await stopped;
    });
    const { port } = server.address() as net.AddressInfo;
    const reply = await nodeHostDeps().exchange({ address: '127.0.0.1', port }, 'a.b.c');
    expect(reply).toEqual({ status: 418, body: 'an answer' });
    expect(seen).toEqual([['POST', '/v1/identity/websocket-token', 'Bearer a.b.c']]);
  });

  it('[lpw-12.1] get() answers the status and body', async () => {
    const server = http.createServer((request, response) => {
      response.writeHead(418).end(`asked ${request.url}`);
    });
    await listen(server, 0, '127.0.0.1');
    cleanups.push(async () => {
      const stopped = stop(server);
      server.closeAllConnections();
      await stopped;
    });
    const { port } = server.address() as net.AddressInfo;
    expect(await nodeHostDeps().get({ address: '127.0.0.1', port }, PING)).toEqual({
      status: 418,
      body: `asked ${PING}`,
    });
  });

  it('[lpw-12.1] get() rejects when nothing listens', async () => {
    const server = net.createServer();
    await listen(server, 0, '127.0.0.1');
    const { port } = server.address() as net.AddressInfo;
    await stop(server);
    await expect(nodeHostDeps().get({ address: '127.0.0.1', port }, PING)).rejects.toThrow();
  });

  it('[lpw-50.2] exchange() rejects when nothing listens', async () => {
    const server = net.createServer();
    await listen(server, 0, '127.0.0.1');
    const { port } = server.address() as net.AddressInfo;
    await stop(server);
    const asked = nodeHostDeps().exchange({ address: '127.0.0.1', port }, 'a.b.c');
    await expect(asked).rejects.toThrow();
  });
});

describe.skipIf(!LINUX)('nodeHostDeps on this system, the program it starts', () => {
  const SHELL = '/bin/sh';

  /** Start `binary`; the child is ended with the test. */
  function spawned(binary: string, args: readonly string[]): HostChild {
    const child = nodeHostDeps().spawn(binary, args);
    cleanups.push(async () => {
      child.kill('SIGKILL');
      await child.exited;
    });
    return child;
  }

  /** Wait until `child` runs its own program; fails when it does not say so. */
  async function untilStarted(child: HostChild): Promise<void> {
    expect(child.started, 'the child says when it runs its program').toBeInstanceOf(Promise);
    await child.started;
  }

  it('the pid runs the program itself once started, with exactly its arguments [rb-178.1]', async () => {
    // The shell stops itself, so it stays without a child of its own.
    const args = ['-c', 'kill -STOP $$', 'name', '--data-dir', '/x y', '--version', '-e', '--', ''];
    const child = spawned(SHELL, args);
    const { pid } = child;
    if (pid === undefined) throw new Error('the shell did not start');
    await untilStarted(child);
    expect(child.pid).toBe(pid);
    expect((await identifyProcess(pid))?.executable).toBe(realpathSync(SHELL));
    // A stopped shell has its arguments in place.
    await soon(() => {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      expect(stat.charAt(stat.lastIndexOf(') ') + 2)).toBe('T');
    });
    // Each argument ends in a NUL.
    const line = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').slice(0, -1);
    expect(line).toEqual([SHELL, ...args]);
  });

  it("the program has the caller's environment without what makes Electron run as Node [rb-178.1]", async () => {
    cleanups.push(() => {
      vi.unstubAllEnvs();
    });
    vi.stubEnv('ELECTRON_RUN_AS_NODE', '1');
    vi.stubEnv('NODE_OPTIONS', '--no-warnings');
    vi.stubEnv('MR_HOST_TEST', 'kept');
    const shown = ['ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS', 'MR_HOST_TEST'].map(
      (name) => `\${${name}-unset}`,
    );
    const child = spawned(SHELL, ['-c', `echo "${shown.join(' ')}" >&2`]);
    expect(await child.exited).toBe('exit code 0: unset unset kept');
  });

  it('an exit tells nothing but what the program wrote [rb-178.1]', async () => {
    const child = spawned(SHELL, ['-c', 'printf boom >&2; exit 3']);
    expect(await child.exited).toBe('exit code 3: boom');
  });

  it('a program that exits at once has started all the same [rb-178.1]', async () => {
    const child = spawned(SHELL, ['-c', 'exit 0']);
    await untilStarted(child);
    expect(await child.exited).toBe('exit code 0');
  });

  it.each([
    { label: 'missing', make: () => undefined },
    {
      label: 'not executable',
      make: (path: string) => {
        copyFileSync(realpathSync(SHELL), path);
        chmodSync(path, 0o644);
      },
    },
    { label: 'a directory', make: (path: string) => mkdirSync(path) },
  ])('a binary that is $label has no pid and is told as not started [rb-178.1]', async ({
    make,
  }) => {
    const binary = join(temporaryDirectory(), 'host');
    make(binary);
    const child = spawned(binary, []);
    expect(child.pid).toBeUndefined();
    await child.started;
    expect(await child.exited).toContain('could not be started');
  });
});

describe.skipIf(!LINUX)('nodeHostDeps on this system, what it lets through', () => {
  /** The largest answer body `get` reads. */
  const LARGEST_BODY = 65_536;

  async function serve(answer: (response: http.ServerResponse) => void): Promise<Endpoint> {
    const server = http.createServer((_request, response) => answer(response));
    await listen(server, 0, '127.0.0.1');
    cleanups.push(async () => {
      const stopped = stop(server);
      server.closeAllConnections();
      await stopped;
    });
    return { address: '127.0.0.1', port: (server.address() as net.AddressInfo).port };
  }

  it('[lpw-12.1] tells no control character the child wrote, but line breaks and tabs', async () => {
    const [ESC, BEL, DEL, CSI] = [0x1b, 0x07, 0x7f, 0x9b].map((code) => String.fromCharCode(code));
    const words = 'boom\tok\nline2';
    const written = `${ESC}]0;TITLE${BEL}${ESC}[2J${CSI}m${DEL}${words}`;
    const child = nodeHostDeps().spawn(process.execPath, [
      '-e',
      `process.stderr.write(${JSON.stringify(written)}); process.exit(3)`,
    ]);
    const text = await child.exited;
    expect(text).toContain(words);
    expect(text).toContain('3');
    const controls = Array.from(text, (character) => character.charCodeAt(0)).filter(
      (code) => (code < 0x20 && code !== 0x09 && code !== 0x0a) || (code >= 0x7f && code <= 0x9f),
    );
    expect(controls).toEqual([]);
  });

  // The time limit is part of the test: exchange() gives up after 2 s.
  it('[lpw-50.2] exchange() rejects when a listener never answers', async () => {
    const endpoint = await serve(() => undefined);
    await expect(nodeHostDeps().exchange(endpoint, 'a.b.c')).rejects.toThrow();
  }, 4_000);

  it('[lpw-12.1] get() rejects when a listener never answers', async () => {
    const endpoint = await serve(() => undefined);
    await expect(nodeHostDeps().get(endpoint, PING)).rejects.toThrow();
  }, 10_000);

  it('[lpw-12.1] get() rejects an answer over the limit', async () => {
    const endpoint = await serve((response) => {
      response.end('x'.repeat(LARGEST_BODY + 1));
    });
    await expect(nodeHostDeps().get(endpoint, PING)).rejects.toThrow();
  });

  it('[lpw-12.1] get() answers a body of exactly the limit whole', async () => {
    const endpoint = await serve((response) => {
      response.end('x'.repeat(LARGEST_BODY));
    });
    const { status, body } = await nodeHostDeps().get(endpoint, PING);
    expect(status).toBe(200);
    expect(body === 'x'.repeat(LARGEST_BODY)).toBe(true);
  });
});

// --- hosts, files and gates that do not behave ------------------------------------------------

describe('hostConfig, other spellings', () => {
  it.each([
    '["module-http"]',
    "['module-http']",
  ])('[lpw-12.1] takes %s for the module HTTP table', (header) => {
    expect(hostConfig(`${header}\nenabled = false\n`)).toBe(`${header}\nenabled = true\n`);
  });

  it.each(['"enabled"', "'enabled'"])('[lpw-12.1] replaces a line that sets %s', (name) => {
    expect(hostConfig(`[module-http]\n${name} = false\n`)).toBe(FRESH_CONFIG);
  });

  it.each([
    'module-http.enabled = false',
    '  module-http.enabled = false',
    '"module-http".enabled = false',
    'module-http = { enabled = false }',
    "  'module-http' = { enabled = false }",
  ])('[lpw-12.1] refuses a file that holds %j', (line) => {
    expect(() => hostConfig(`${line}\n[logs]\nlevel = "error"\n`)).toThrow(Error);
  });

  it('[lpw-12.1] takes a commented module-http line for a comment', () => {
    const text = '# module-http = x\n';
    expect(hostConfig(text)).toBe(`${text}\n${FRESH_CONFIG}`);
  });

  it.each([
    'module-http.a = 1',
    'module-http = { enabled = false }',
  ])('takes %j inside another table for a key of that table', (line) => {
    const text = `[x]\n${line}\n`;
    expect(hostConfig(text)).toBe(`${text}\n${FRESH_CONFIG}`);
  });

  it('[lpw-12.1] ends the module HTTP table at an array of tables', () => {
    expect(hostConfig('[module-http]\nenabled = false\n[[x]]\nenabled = false\n')).toBe(
      '[module-http]\nenabled = true\n[[x]]\nenabled = false\n',
    );
  });
});

/** Put `text` in the world's config.toml before the open, and answer its path. */
function writeConfig(r: Rig, text: string): string {
  const path = join(r.dir, 'data', 'config.toml');
  mkdirSync(join(r.dir, 'data'));
  writeFileSync(path, text);
  return path;
}

describe('openWorld, the files it writes', () => {
  it('[lpw-12.1] refuses a configuration it cannot turn on, and leaves it as it was', async () => {
    const r = rig();
    const text = 'module-http.enabled = false\n';
    const path = writeConfig(r, text);
    const opening = open(r);
    expect(await refusalMessage(opening)).toContain('module-http');
    await opening.ended;
    expect(readFileSync(path, 'utf8')).toBe(text);
    expect(r.calls('spawn')).toEqual([]);
    expect(r.calls('gate.close')).toHaveLength(1);
  });

  it.skipIf(process.platform === 'win32')(
    '[lpw-12.1] does not touch a configuration that is already right',
    async () => {
      const r = rig();
      const path = writeConfig(r, `[logs]\nlevel = "error"\n\n${FRESH_CONFIG}`);
      // A time long past, so a rewrite in place shows as well as a replaced file.
      utimesSync(path, 1_000, 1_000);
      const before = statSync(path);
      await open(r).opened;
      const after = statSync(path);
      expect(after.ino).toBe(before.ino);
      expect(after.mtimeMs).toBe(before.mtimeMs);
    },
  );

  it.skipIf(process.platform === 'win32')(
    '[lpw-12.1] replaces a linked configuration and leaves the file it named',
    async () => {
      const r = rig();
      const text = '[logs]\nlevel = "error"\n';
      const victim = join(temporaryDirectory(), 'victim');
      writeFileSync(victim, text);
      const path = join(r.dir, 'data', 'config.toml');
      mkdirSync(join(r.dir, 'data'));
      symlinkSync(victim, path);
      await open(r).opened;
      expect(readFileSync(victim, 'utf8')).toBe(text);
      expect(lstatSync(path).isSymbolicLink()).toBe(false);
      expect(readFileSync(path, 'utf8')).toBe(hostConfig(text));
    },
  );

  it.skipIf(process.platform === 'win32')(
    '[lpw-12.5] writes the record past a link at its scratch name',
    async () => {
      const r = rig();
      const victim = join(temporaryDirectory(), 'victim');
      writeFileSync(victim, 'untouched');
      symlinkSync(victim, join(r.dir, 'host.json.tmp'));
      await open(r).opened;
      expect(readFileSync(victim, 'utf8')).toBe('untouched');
      expect(parseHostRecord(r.record() ?? '')).toEqual({ pid: CHILD_PID, ...CHILD });
    },
  );
});

describe('openWorld, a host or a gate that misbehaves', () => {
  it.each([
    { label: 'empty', text: '' },
    { label: 'only whitespace', text: ' \n' },
  ])('[lpw-12.1] refuses a key file that is $label though the answer matches', async ({ text }) => {
    const r = rig();
    r.script.onSpawn = () => {
      writeFileSync(join(r.dir, 'keys', 'id_ecdsa.pub'), text);
    };
    r.script.publicKey = async () => OK;
    const opening = open(r);
    await refusalMessage(opening);
    await expectStopped(r, opening);
  });

  it('[lpw-12.5] keeps the record of a host that outlives both signals', async () => {
    const r = rig();
    const opening = open(r);
    await opening.opened;
    r.script.onChildSignal = () => undefined;
    const before = r.sleeps.length;
    await opening.close();
    expect(r.calls('child.kill')).toEqual([
      ['child.kill', 'SIGTERM'],
      ['child.kill', 'SIGKILL'],
    ]);
    // 100 looks for each signal, with or without a wait after the last.
    expect(r.sleeps.length - before).toBeGreaterThanOrEqual(198);
    expect(r.calls('gate.close')).toHaveLength(1);
    expect(parseHostRecord(r.record() ?? '')).toEqual({ pid: CHILD_PID, ...CHILD });
  });

  it('[lpw-12.5] writes no record for a host that exits while it is identified', async () => {
    const r = rig();
    const exitText = 'exit code 1: gone early';
    let atClose: string | undefined = 'the gate was not closed';
    const deps: HostDeps = {
      ...r.deps,
      // The lookup still answers, and at once: only the exit keeps the record from being written.
      identify: (pid) => {
        r.child.exit(exitText);
        return r.deps.identify(pid);
      },
      startGate: async (options) => {
        const gate = await r.deps.startGate(options);
        return {
          close: () => {
            atClose = r.record();
            return gate.close();
          },
        };
      },
    };
    const opening = open(r, { deps });
    expect(await refusalMessage(opening)).toContain(exitText);
    await opening.ended;
    expect(r.calls('identify')).toEqual([['identify', CHILD_PID]]);
    // Read before the cleanup, which would remove a record that was written.
    expect(atClose).toBeUndefined();
    expect(r.record()).toBeUndefined();
  });

  it('[lpw-12.5] close() ends the wait for a recorded host that does not go', async () => {
    const r = rigWithRecordedHost();
    let closing: Promise<void> | undefined;
    r.script.onSleep = () => {
      closing ??= opening.close();
    };
    const opening = open(r);
    await refusalMessage(opening);
    await closing;
    await opening.ended;
    expect(r.calls('kill')).toEqual([['kill', RECORDED_PID, 'SIGTERM']]);
    expect(r.calls('identify').length).toBeLessThan(10);
    expect(r.calls('spawn')).toEqual([]);
    expect(r.calls('gate.close')).toHaveLength(1);
    expect(r.record()).toBe(RECORD_TEXT);
  });

  it('[lpw-12.5] stops the host though the gate fails to close', async () => {
    const r = rig();
    const deps: HostDeps = {
      ...r.deps,
      startGate: async (options) => {
        await r.deps.startGate(options);
        return {
          close: async () => {
            throw new Error('the gate did not close (test)');
          },
        };
      },
    };
    const opening = open(r, { deps });
    await opening.opened;
    await opening.close();
    await opening.ended;
    expect(r.calls('child.kill')).toEqual([['child.kill', 'SIGTERM']]);
    expect(r.child.hasExited()).toBe(true);
    expect(r.record()).toBeUndefined();
  });
});

describe('openWorld, close() tells the host at once', () => {
  const CLOSED = 'the world was closed while it was opening';
  const TERM = ['child.kill', 'SIGTERM'];
  const KILL = ['child.kill', 'SIGKILL'];

  /** Let whatever is ready to run do so. */
  async function turns(r: Rig): Promise<void> {
    for (let i = 0; i < 5; i++) await r.deps.sleep(0);
  }

  /** The rig's dependencies with a gate that has not closed until `letClose` is called. */
  function slowGate(r: Rig): { readonly deps: HostDeps; readonly letClose: () => void } {
    let letClose: () => void = () => undefined;
    const closed = new Promise<void>((resolve) => {
      letClose = resolve;
    });
    const deps: HostDeps = {
      ...r.deps,
      startGate: async (options) => {
        const gate = await r.deps.startGate(options);
        return {
          close: async () => {
            await gate.close();
            await closed;
          },
        };
      },
    };
    return { deps, letClose };
  }

  it('[ci-fix-20261227T1016.2] close() of an open world closes the gate, then signals the host, before it returns', async () => {
    const r = rig();
    const opening = open(r);
    await opening.opened;
    const before = r.log.length;
    const closing = opening.close();
    expect(r.log.slice(before)).toEqual([['gate.close'], TERM]);
    await closing;
    await expectStopped(r, opening);
  });

  it('[ci-fix-20261227T1016.2] stops the host while the gate has not closed, and ends once it has', async () => {
    const r = rig();
    const { deps, letClose } = slowGate(r);
    const opening = open(r, { deps });
    await opening.opened;
    expect(r.record()).toBeDefined();
    let ended = false;
    opening.ended.then(() => {
      ended = true;
    });
    const closing = opening.close();
    expect(r.calls('child.kill')).toEqual([TERM]);
    await soon(() => {
      expect(r.record()).toBeUndefined();
    });
    await turns(r);
    expect(ended).toBe(false);
    letClose();
    await closing;
    await expectStopped(r, opening);
    expect(r.calls('child.kill')).toEqual([TERM]);
  });

  it('[ci-fix-20261227T1016.2] ends only once the gate has closed though the record cannot be removed', async () => {
    const r = rig();
    const { deps, letClose } = slowGate(r);
    const opening = open(r, { deps });
    await opening.opened;
    // A directory that is not empty, in the record's place, makes its removal throw.
    const recordPath = join(r.dir, 'host.json');
    rmSync(recordPath);
    mkdirSync(recordPath);
    writeFileSync(join(recordPath, 'kept'), '');
    let ended = false;
    opening.ended.then(() => {
      ended = true;
    });
    const closing = opening.close();
    await turns(r);
    expect(r.child.hasExited()).toBe(true);
    expect(ended).toBe(false);
    letClose();
    await closing;
    await opening.ended;
    expect(r.calls('gate.close')).toHaveLength(1);
    expect(existsSync(join(recordPath, 'kept')), 'PRECONDITION: it was not removed').toBe(true);
  });

  it('[ci-fix-20261227T1016.2] kills a host that ignores SIGTERM while the gate has not closed', async () => {
    const r = rig();
    const { deps, letClose } = slowGate(r);
    const opening = open(r, { deps });
    await opening.opened;
    const before = r.sleeps.length;
    let looks = 0;
    r.script.onChildSignal = (signal) => {
      if (signal === 'SIGKILL') looks = r.sleeps.length - before;
    };
    const closing = opening.close();
    expect(r.calls('child.kill')).toEqual([TERM]);
    await soon(() => {
      expect(r.calls('child.kill')).toEqual([TERM, KILL]);
    });
    expect(looks).toBeGreaterThanOrEqual(99);
    letClose();
    await closing;
  });

  it('[ci-fix-20261227T1016.2] an opening closed before its host was started ends only once the gate has closed', async () => {
    const r = rig();
    const { deps, letClose } = slowGate(r);
    let settle: () => void = () => undefined;
    let running = false;
    const opening = open(r, {
      deps,
      steps: {
        beforeHost: () => {
          running = true;
          return new Promise<void>((resolve) => {
            settle = resolve;
          });
        },
      },
    });
    await soon(() => {
      expect(running).toBe(true);
    });
    let ended = false;
    opening.ended.then(() => {
      ended = true;
    });
    const closing = opening.close();
    settle();
    expect(await refusalMessage(opening)).toBe(CLOSED);
    await turns(r);
    expect(r.calls('gate.close')).toHaveLength(1);
    expect(ended).toBe(false);
    letClose();
    await closing;
    expect(r.calls('spawn')).toEqual([]);
    expect(r.calls('child.kill')).toEqual([]);
  });

  it.each([
    {
      label: 'rejects',
      fail: (): Promise<void> => Promise.reject(new Error('the gate did not close (test)')),
    },
    {
      label: 'throws at the call',
      fail: (): Promise<void> => {
        throw new Error('the gate did not close (test)');
      },
    },
  ])('[ci-fix-20261227T1016.2] stops the host at once and ends, with no unhandled rejection, when the close of the gate $label', async ({
    fail,
  }) => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    cleanups.push(() => {
      process.off('unhandledRejection', onUnhandled);
    });
    const r = rig();
    // The host exits in a later turn: a rejection nothing handles is reported between turns.
    r.script.onChildSignal = (signal, child) => {
      setImmediate(() => child.exit(`stopped by ${signal}`));
    };
    const deps: HostDeps = {
      ...r.deps,
      startGate: async (options) => {
        const gate = await r.deps.startGate(options);
        return {
          close: () => {
            void gate.close();
            return fail();
          },
        };
      },
    };
    const opening = open(r, { deps });
    await opening.opened;
    const closing = opening.close();
    expect(r.calls('child.kill')).toEqual([TERM]);
    await closing;
    await turns(r);
    expect(unhandled).toEqual([]);
    await expectStopped(r, opening);
  });

  it('[ci-fix-20261227T1016.2] sends a host that ignores SIGTERM one SIGTERM, then SIGKILL, though close() is called twice during withHost', async () => {
    const r = rig();
    r.script.onChildSignal = (signal, child) => {
      if (signal === 'SIGKILL') child.exit(`stopped by ${signal}`);
    };
    let settle: () => void = () => undefined;
    let running = false;
    const opening = open(r, {
      steps: {
        withHost: () => {
          running = true;
          return new Promise<void>((resolve) => {
            settle = resolve;
          });
        },
      },
    });
    await soon(() => {
      expect(running).toBe(true);
    });
    const closing = opening.close();
    void opening.close();
    settle();
    expect(await refusalMessage(opening)).toBe(CLOSED);
    await closing;
    await expectStopped(r, opening);
    expect(r.calls('child.kill')).toEqual([TERM, KILL]);
  });

  it.each([
    { label: 'resolves', error: undefined, refusal: CLOSED },
    { label: 'rejects', error: new Error('cut (test)'), refusal: expect.any(String) },
  ])('[ci-fix-20261227T1016.2] close() during withHost signals the host at once and only once, and refuses once the step $label', async ({
    error,
    refusal,
  }) => {
    const r = rig();
    let settle: () => void = () => undefined;
    let running = false;
    const opening = open(r, {
      steps: {
        withHost: () => {
          running = true;
          return new Promise((resolve, reject) => {
            settle = () => (error === undefined ? resolve() : reject(error));
          });
        },
        abort: vi.fn(),
      },
    });
    let refused = false;
    opening.opened.catch(() => {
      refused = true;
    });
    await soon(() => {
      expect(running).toBe(true);
    });
    const closing = opening.close();
    expect(r.calls('child.kill')).toEqual([TERM]);
    await turns(r);
    expect(refused).toBe(false);
    settle();
    expect(await refusalMessage(opening)).toEqual(refusal);
    await closing;
    await expectStopped(r, opening);
    expect(r.calls('child.kill')).toEqual([TERM]);
  });

  it('[ci-fix-20261227T1016.2] close() before the host has answered signals it at once and only once', async () => {
    const r = rig();
    // The first ping stays pending, so no poll passes before the close.
    r.script.hostPing = () => new Promise(() => undefined);
    const opening = open(r);
    await soon(() => {
      expect(r.calls('get')).toEqual([['get', HOST_AT, PING]]);
    });
    const closing = opening.close();
    expect(r.calls('child.kill')).toEqual([TERM]);
    expect(await refusalMessage(opening)).toBe(CLOSED);
    await closing;
    await expectStopped(r, opening);
    expect(r.calls('child.kill')).toEqual([TERM]);
  });

  it.each([
    200, 502,
  ])('[ci-fix-20261227T1016.2] close() during the ping through the gate signals the host at once and only once, and refuses as closed when the ping answers %i', async (status) => {
    const r = rig();
    let answerGate: (answer: Answer) => void = () => undefined;
    const answer = new Promise<Answer>((resolve) => {
      answerGate = resolve;
    });
    r.script.gatePing = () => answer;
    const opening = open(r);
    await soon(() => {
      expect(r.log.at(-1)).toEqual(['get', GATE_AT, PING]);
    });
    const closing = opening.close();
    expect(r.calls('child.kill')).toEqual([TERM]);
    answerGate({ status, body: '' });
    expect(await refusalMessage(opening)).toBe(CLOSED);
    await closing;
    await expectStopped(r, opening);
    expect(r.calls('child.kill')).toEqual([TERM]);
  });
});

describe('a listener that does not answer the request as asked', () => {
  const SWITCHING =
    'HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n';

  /** A loopback listener that does `answer` to a connection once a request arrives on it. */
  async function rawListener(answer: (socket: net.Socket) => void): Promise<Endpoint> {
    const sockets = new Set<net.Socket>();
    const server = net.createServer((socket) => {
      sockets.add(socket);
      socket.on('error', () => undefined);
      socket.once('data', () => answer(socket));
    });
    await listen(server, 0, '127.0.0.1');
    cleanups.push(async () => {
      const stopped = stop(server);
      for (const socket of sockets) socket.destroy();
      await stopped;
    });
    return { address: '127.0.0.1', port: (server.address() as net.AddressInfo).port };
  }

  const switchProtocols = (socket: net.Socket): void => {
    socket.write(SWITCHING);
  };

  // The time limit is part of the test: get() gives up after 2 s at the latest.
  it.each([
    { label: 'switches protocols', answer: switchProtocols },
    {
      label: 'closes the connection',
      answer: (socket: net.Socket): void => {
        socket.end();
      },
    },
  ])('get() rejects when the listener $label', async ({ answer }) => {
    const endpoint = await rawListener(answer);
    await expect(nodeHostDeps().get(endpoint, PING)).rejects.toThrow();
  }, 3_000);

  it('openWorld() refuses and stops the host when a ping is answered with a 101', async () => {
    const endpoint = await rawListener(switchProtocols);
    const r = rig();
    // One ping over a real socket; the others fail at once, so the polls end quickly.
    r.script.hostPing = (n) => (n === 1 ? nodeHostDeps().get(endpoint, PING) : refuseConnection());
    const opening = open(r);
    await refusalMessage(opening);
    await expectStopped(r, opening);
  });
});

describe('openWorld, a configuration it cannot read', () => {
  // The superuser reads a file whatever its mode, and Windows has no such mode.
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'refuses, and leaves the file as it was',
    async () => {
      const r = rig();
      const text = '[logs]\nlevel = "error"\n';
      const path = writeConfig(r, text);
      chmodSync(path, 0o000);
      try {
        const opening = open(r);
        expect(await refusalMessage(opening)).toMatch(/config\.toml cannot be read/);
        await opening.ended;
        expect(statSync(path).mode & 0o777).toBe(0);
      } finally {
        chmodSync(path, 0o600);
      }
      expect(readFileSync(path, 'utf8')).toBe(text);
      expect(existsSync(`${path}.tmp`)).toBe(false);
      expect(r.calls('spawn')).toEqual([]);
      expect(r.calls('gate.close')).toHaveLength(1);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'puts a file in place of a link that names nothing',
    async () => {
      const r = rig();
      const missing = join(temporaryDirectory(), 'missing');
      const path = join(r.dir, 'data', 'config.toml');
      mkdirSync(join(r.dir, 'data'));
      symlinkSync(missing, path);
      await open(r).opened;
      expect(lstatSync(path).isSymbolicLink()).toBe(false);
      expect(readFileSync(path, 'utf8')).toBe(FRESH_CONFIG);
      expect(existsSync(missing)).toBe(false);
    },
  );
});

// --- the steps of a listed world, and a world taken to be changed ------------------------------

describe('the steps and the taking of a listed world', () => {
  const STRAY_PID = 555;
  const STANDALONE: ProcessIdentity = {
    executable: '/opt/old/spacetimedb-standalone',
    startedAt: 'boot:50',
  };
  const EDITOR: ProcessIdentity = { executable: '/usr/bin/editor', startedAt: 'boot:60' };

  const openWith = (r: Rig, steps: OpenSteps): OpeningWorld => open(r, { steps });

  const names = (r: Rig): unknown[] => r.log.map(([name]) => name);

  /** Let whatever is ready to run do so. */
  async function turns(r: Rig): Promise<void> {
    for (let i = 0; i < 5; i++) await r.deps.sleep(0);
  }

  function writePid(dir: string, text: string): void {
    mkdirSync(join(dir, 'data'), { recursive: true });
    writeFileSync(join(dir, 'data', 'spacetime.pid'), text);
  }

  /** A rig whose data directory names `identity` as the process that runs its host. */
  function rigWithPidFile(identity: ProcessIdentity, r: Rig = rig()): Rig {
    writePid(r.dir, String(STRAY_PID));
    r.script.processes.set(STRAY_PID, identity);
    return r;
  }

  /** A recorded host that goes when it is told to. */
  function rigWithObedientHost(): Rig {
    const r = rigWithRecordedHost();
    r.script.onKill = (pid) => {
      r.script.processes.delete(pid);
    };
    return r;
  }

  /** A promise a test settles when it wants to. */
  function held(): {
    readonly promise: Promise<void>;
    resolve(): void;
    reject(error: Error): void;
  } {
    let resolve: () => void = () => undefined;
    let reject: (error: Error) => void = () => undefined;
    const promise = new Promise<void>((yes, no) => {
      resolve = yes;
      reject = no;
    });
    return { promise, resolve: () => resolve(), reject: (error) => reject(error) };
  }

  describe('openWorld with steps', () => {
    it('[lpw-13.4] runs beforeHost with the port held, the old host gone and no data made', async () => {
      const r = rigWithObedientHost();
      let seen: unknown;
      const opening = openWith(r, {
        beforeHost: async () => {
          await turns(r);
          seen = {
            gateStarted: names(r).includes('startGate'),
            gateClosed: names(r).includes('gate.close'),
            oldHostRuns: r.script.processes.has(RECORDED_PID),
            record: r.record(),
            data: existsSync(join(r.dir, 'data')),
            spawned: names(r).includes('spawn'),
          };
        },
      });
      expect(await opening.opened).toEqual(WORLD);
      expect(seen).toEqual({
        gateStarted: true,
        gateClosed: false,
        oldHostRuns: false,
        record: undefined,
        data: false,
        spawned: false,
      });
      expect(r.calls('spawn')).toHaveLength(1);
    });

    it('[lpw-13.4] writes the host configuration over the data beforeHost leaves', async () => {
      const r = rig();
      const before = '[logs]\nlevel = "error"\n';
      const after = '[logs]\nlevel = "warn"\n';
      const path = writeConfig(r, before);
      let seen: string | undefined;
      await openWith(r, {
        beforeHost: async () => {
          seen = readFileSync(path, 'utf8');
          writeFileSync(path, after);
        },
      }).opened;
      expect(seen).toBe(before);
      expect(readFileSync(path, 'utf8')).toBe(hostConfig(after));
    });

    it('[lpw-13.4] runs withHost once the host has proved its key, with its address', async () => {
      const r = rig();
      const given: Endpoint[] = [];
      let last: unknown;
      await openWith(r, {
        withHost: async (host) => {
          given.push(host);
          last = r.log.at(-1);
        },
      }).opened;
      expect(given).toEqual([HOST_AT]);
      expect(last).toEqual(['exchange', HOST_AT]);
      expect(r.log.at(-1)).toEqual(['get', GATE_AT, PING]);
    });

    it('[lpw-13.4] neither pings through the gate nor opens while withHost runs', async () => {
      const r = rig();
      const work = held();
      let running = false;
      const opening = openWith(r, {
        withHost: () => {
          running = true;
          return work.promise;
        },
      });
      let opened = false;
      opening.opened.then(
        () => {
          opened = true;
        },
        () => undefined,
      );
      await soon(() => {
        expect(running).toBe(true);
      });
      await turns(r);
      expect(opened).toBe(false);
      expect(r.calls('get')).not.toContainEqual(['get', GATE_AT, PING]);
      work.resolve();
      expect(await opening.opened).toEqual(WORLD);
    });

    it('[lpw-13.4] does not run withHost for a host that answers another key', async () => {
      const r = rig();
      r.script.publicKey = async () => ({ status: 200, body: 'another key' });
      const withHost = vi.fn(async () => undefined);
      const opening = openWith(r, { withHost });
      await refusalMessage(opening);
      await expectStopped(r, opening);
      expect(withHost).not.toHaveBeenCalled();
    });

    it('[lpw-13.4] looks for no unrecorded host when it is given no steps', async () => {
      const r = rigWithPidFile(STANDALONE);
      expect(await open(r).opened).toEqual(WORLD);
      expect(r.calls('identify')).toEqual([['identify', CHILD_PID]]);
    });

    it.each([
      { label: 'a WorldRefusal', error: new WorldRefusal('this build cannot (test)') },
      { label: 'another error', error: new Error('disk full (test)') },
    ])('[lpw-13.5] beforeHost rejecting with $label refuses with its message', async ({
      error,
    }) => {
      const r = rig();
      const opening = openWith(r, {
        beforeHost: async () => {
          throw error;
        },
      });
      expect(await refusalMessage(opening)).toBe(error.message);
      await opening.ended;
      expect(r.calls('spawn')).toEqual([]);
      expect(r.calls('gate.close')).toHaveLength(1);
      expect(r.record()).toBeUndefined();
    });

    it.each([
      { label: 'a WorldRefusal', error: new WorldRefusal('this build cannot (test)') },
      { label: 'another error', error: new Error('publish refused (test)') },
    ])('[lpw-13.5] withHost rejecting with $label refuses and stops the host', async ({
      error,
    }) => {
      const r = rig();
      let recorded = false;
      const opening = openWith(r, {
        withHost: async () => {
          recorded = r.record() !== undefined;
          throw error;
        },
      });
      expect(await refusalMessage(opening)).toBe(error.message);
      await expectStopped(r, opening);
      expect(recorded).toBe(true);
      expect(r.calls('get')).not.toContainEqual(['get', GATE_AT, PING]);
    });

    it.each([
      { label: 'resolves', settle: (work: ReturnType<typeof held>) => work.resolve() },
      {
        label: 'rejects',
        settle: (work: ReturnType<typeof held>) => work.reject(new Error('cut (test)')),
      },
    ])('[lpw-13.5] close() during withHost aborts it and refuses once it $label', async ({
      settle,
    }) => {
      const r = rig();
      const work = held();
      const abort = vi.fn();
      let running = false;
      const opening = openWith(r, {
        withHost: () => {
          running = true;
          return work.promise;
        },
        abort,
      });
      let refused = false;
      opening.opened.catch(() => {
        refused = true;
      });
      await soon(() => {
        expect(running).toBe(true);
      });
      expect(abort).not.toHaveBeenCalled();
      const closing = opening.close();
      expect(abort).toHaveBeenCalled();
      await turns(r);
      expect(refused).toBe(false);
      settle(work);
      await refusalMessage(opening);
      await closing;
      await expectStopped(r, opening);
    });

    it('[lpw-13.5] close() during beforeHost aborts it and starts no host', async () => {
      const r = rig();
      const work = held();
      let running = false;
      const opening = openWith(r, {
        beforeHost: () => {
          running = true;
          return work.promise;
        },
        abort: () => work.resolve(),
      });
      await soon(() => {
        expect(running).toBe(true);
      });
      await opening.close();
      await refusalMessage(opening);
      expect(r.calls('spawn')).toEqual([]);
      expect(r.calls('gate.close')).toHaveLength(1);
    });

    it('[lpw-13.6] refuses, naming it, beside a host this shell did not record', async () => {
      const r = rigWithPidFile(STANDALONE, rigWithObedientHost());
      const beforeHost = vi.fn(async () => undefined);
      const opening = openWith(r, { beforeHost });
      expect(await refusalMessage(opening)).toContain(String(STRAY_PID));
      await opening.ended;
      // The recorded host was stopped first; the other is not this shell's to signal.
      expect(r.calls('kill')).toEqual([['kill', RECORDED_PID, 'SIGTERM']]);
      expect(beforeHost).not.toHaveBeenCalled();
      expect(r.calls('spawn')).toEqual([]);
      expect(r.calls('gate.close')).toHaveLength(1);
    });

    it('[lpw-13.6] opens when the process of the pid file was the recorded host', async () => {
      const r = rigWithObedientHost();
      writePid(r.dir, String(RECORDED_PID));
      const beforeHost = vi.fn(async () => undefined);
      expect(await openWith(r, { beforeHost }).opened).toEqual(WORLD);
      expect(beforeHost).toHaveBeenCalledTimes(1);
    });
  });

  describe('unrecordedHost', () => {
    const identify =
      (identity: ProcessIdentity | undefined): HostDeps['identify'] =>
      async () =>
        identity;

    it('[lpw-13.6] finds none without a pid file', async () => {
      const dir = temporaryDirectory();
      expect(await unrecordedHost(dir, { identify: identify(STANDALONE) })).toBeUndefined();
    });

    it.each([
      '',
      'host',
      '555x',
      '-5',
      '0',
      '5.5',
    ])('[lpw-13.6] finds none in a pid file that reads %j', async (text) => {
      const dir = temporaryDirectory();
      writePid(dir, text);
      expect(await unrecordedHost(dir, { identify: identify(STANDALONE) })).toBeUndefined();
    });

    it.each([
      '/opt/old/spacetimedb-standalone',
      'C:\\Games\\Realm\\spacetimedb-standalone.exe',
    ])('[lpw-13.6] finds the process that runs %s', async (executable) => {
      const dir = temporaryDirectory();
      writePid(dir, String(STRAY_PID));
      const asked: number[] = [];
      const deps = {
        identify: async (pid: number) => {
          asked.push(pid);
          return { executable, startedAt: 'boot:50' };
        },
      };
      expect(await unrecordedHost(dir, deps)).toBe(STRAY_PID);
      expect(new Set(asked)).toEqual(new Set([STRAY_PID]));
    });

    it.each([
      '/usr/bin/editor',
      '/opt/spacetimedb-standalone/editor',
      '/opt/my-spacetimedb-standalone',
      '/opt/spacetimedb-standalone-log',
    ])('[lpw-13.6] takes a process that runs %s for no host', async (executable) => {
      const dir = temporaryDirectory();
      writePid(dir, String(STRAY_PID));
      const deps = { identify: identify({ executable, startedAt: 'boot:50' }) };
      expect(await unrecordedHost(dir, deps)).toBeUndefined();
    });

    it('[lpw-13.6] finds none when no process has the pid', async () => {
      const dir = temporaryDirectory();
      writePid(dir, String(STRAY_PID));
      expect(await unrecordedHost(dir, { identify: identify(undefined) })).toBeUndefined();
    });
  });

  describe('takeWorld', () => {
    const take = (r: Rig, deps: HostDeps = r.deps): Promise<() => Promise<void>> =>
      takeWorld(r.dir, ORIGIN, deps);

    /** Fails unless `takeWorld` rejected with a `WorldRefusal`. */
    async function refusedTake(r: Rig, deps?: HostDeps): Promise<void> {
      const outcome: unknown = await take(r, deps).then(
        () => 'the world was taken',
        (error: unknown) => error,
      );
      if (!(outcome instanceof WorldRefusal)) {
        throw new Error(`expected a WorldRefusal, got ${String(outcome)}`);
      }
      expect(outcome.message.trim()).not.toBe('');
    }

    it("[lpw-13.6] holds the world's port until it is released, once", async () => {
      const r = rig();
      const release = await take(r);
      expect(r.calls('startGate')).toEqual([
        [
          'startGate',
          { port: WORLD.port, origin: ORIGIN, db: WORLD.db, host: expect.any(Function) },
        ],
      ]);
      await turns(r);
      expect(r.calls('gate.close')).toEqual([]);
      await release();
      expect(r.calls('gate.close')).toHaveLength(1);
      await release();
      expect(r.calls('gate.close')).toHaveLength(1);
      expect(r.calls('spawn')).toEqual([]);
    });

    it('[lpw-50.1] looks for no internal port, and its gate forwards to nothing', async () => {
      const r = rigWithObedientHost();
      await take(r);
      expect(r.gateHost()).toBeUndefined();
      for (const name of ['portFree', 'internalPort', 'exchange']) {
        expect(r.calls(name), name).toEqual([]);
      }
    });

    it('[lpw-13.6] leaves the host of a world whose port is held alone', async () => {
      const r = rigWithObedientHost();
      r.script.startGate = async () => {
        throw Object.assign(new Error('taken'), { code: 'EADDRINUSE' });
      };
      await refusedTake(r);
      expect(r.calls('kill')).toEqual([]);
      expect(r.record()).toBe(RECORD_TEXT);
    });

    it('[lpw-13.6] stops the recorded host once it holds the port', async () => {
      const r = rigWithObedientHost();
      await take(r);
      expect(r.calls('kill')).toEqual([['kill', RECORDED_PID, 'SIGTERM']]);
      expect(names(r).indexOf('startGate')).toBeLessThan(names(r).indexOf('kill'));
      expect(r.record()).toBeUndefined();
      expect(r.calls('gate.close')).toEqual([]);
    });

    it('[lpw-13.6] waits until the recorded host has gone', async () => {
      const r = rigWithRecordedHost();
      let polls = 0;
      r.script.onSleep = () => {
        polls += 1;
        if (polls === 3) r.script.processes.delete(RECORDED_PID);
      };
      await take(r);
      expect(r.script.processes.has(RECORDED_PID)).toBe(false);
      expect(r.calls('kill')).toEqual([['kill', RECORDED_PID, 'SIGTERM']]);
    });

    it('[lpw-13.6] signals no other process that came to hold the recorded pid', async () => {
      const r = rigWithObedientHost();
      r.script.processes.set(RECORDED_PID, { ...RECORDED, startedAt: 'boot:101' });
      await take(r);
      expect(r.calls('kill')).toEqual([]);
      expect(r.record()).toBeUndefined();
    });

    it('[lpw-13.6] refuses and lets the port go when the recorded host stays', async () => {
      const r = rigWithRecordedHost();
      await refusedTake(r);
      expect(r.calls('kill')).toEqual([
        ['kill', RECORDED_PID, 'SIGTERM'],
        ['kill', RECORDED_PID, 'SIGKILL'],
      ]);
      expect(r.record()).toBe(RECORD_TEXT);
      expect(r.calls('gate.close')).toHaveLength(1);
    });

    it('[rb-183.C1.1] refuses, touching nothing, when the recorded host cannot be looked up', async () => {
      const r = rigWithRecordedHost();
      await refusedTake(r, identifyFails(r, RECORDED_PID));
      expect(r.calls('kill')).toEqual([]);
      expect(r.calls('spawn')).toEqual([]);
      expect(r.record()).toBe(RECORD_TEXT);
      expect(r.calls('gate.close')).toHaveLength(1);
    });

    it('[lpw-13.6] refuses and lets the port go beside a host it did not record', async () => {
      const r = rigWithPidFile(STANDALONE, rigWithObedientHost());
      await refusedTake(r);
      expect(r.calls('kill')).toEqual([['kill', RECORDED_PID, 'SIGTERM']]);
      expect(r.calls('gate.close')).toHaveLength(1);
    });

    it('[lpw-13.6] takes a world whose pid file names another program', async () => {
      const r = rigWithPidFile(EDITOR);
      await take(r);
      expect(r.calls('kill')).toEqual([]);
      expect(r.calls('gate.close')).toEqual([]);
    });

    describe.each([
      { label: 'no world file', text: undefined },
      { label: 'a world file that is not JSON', text: '{' },
    ])('with $label', ({ text }) => {
      function spoil(r: Rig): Rig {
        const path = join(r.dir, 'world.json');
        if (text === undefined) rmSync(path);
        else writeFileSync(path, text);
        return r;
      }

      it('[lpw-13.6] holds no port and still stops the recorded host', async () => {
        const r = spoil(rigWithObedientHost());
        const release = await take(r);
        expect(r.calls('startGate')).toEqual([]);
        expect(r.calls('kill')).toEqual([['kill', RECORDED_PID, 'SIGTERM']]);
        expect(r.record()).toBeUndefined();
        await release();
        await release();
        expect(r.calls('gate.close')).toEqual([]);
      });

      it('[lpw-13.6] still refuses beside a host it did not record', async () => {
        const r = spoil(rigWithPidFile(STANDALONE));
        await refusedTake(r);
        expect(r.calls('startGate')).toEqual([]);
      });
    });
  });
});
