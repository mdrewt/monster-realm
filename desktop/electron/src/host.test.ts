// The bundled host: the files of a world directory, how a process is identified, and the order in
// which a world is opened, refused and closed.
import { type ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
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
import {
  type HostChild,
  type HostDeps,
  hostArguments,
  hostConfig,
  identifyProcess,
  localDocument,
  macIdentity,
  nodeHostDeps,
  type OpeningWorld,
  type OpenSteps,
  openWorld,
  type ProcessIdentity,
  parseHostRecord,
  parseWorld,
  procExiting,
  procStartTime,
  takeWorld,
  unrecordedHost,
  type World,
  WorldRefusal,
  windowsIdentity,
  worldUri,
} from './host';
import type { Endpoint } from './hostGate';

const WORLD: World = { db: 'my-world', port: 40999 };
const ORIGIN = 'mr://app';
const BINARY = '/opt/game/spacetimedb-standalone';
const HOST_AT = { address: '127.44.5.6', port: 40123 };
const GATE_AT = { address: '127.0.0.1', port: WORLD.port };
const PING = '/v1/ping';
const PUBLIC_KEY = '/v1/identity/public-key';
const PEM = '-----BEGIN PUBLIC KEY-----\nMFkwEwYH\n-----END PUBLIC KEY-----';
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
      '127.44.5.6:40123',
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

describe.skipIf(!LINUX)('identifyProcess on this system', () => {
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

  const IDLE = ['-e', 'setInterval(() => {}, 1000)'];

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

const RECORDED_PID = 4242;
const CHILD_PID = 777;
const RECORDED: ProcessIdentity = { executable: BINARY, startedAt: 'boot:100' };
const CHILD: ProcessIdentity = { executable: BINARY, startedAt: 'boot:900' };
const RECORD_TEXT = JSON.stringify({ pid: RECORDED_PID, ...RECORDED });

interface FakeChild extends HostChild {
  exit(text: string): void;
  hasExited(): boolean;
}

/** What the fake dependencies answer; a test replaces the parts it is about. */
interface Script {
  childPid: number | undefined;
  /** The processes `identify` can name. */
  readonly processes: Map<number, ProcessIdentity>;
  /** Whether the spawned host writes its public key file. */
  writesKey: boolean;
  startGate: () => Promise<void>;
  /** The host's answer to the nth ping, counted from 1. */
  hostPing: (n: number) => Promise<Answer>;
  publicKey: () => Promise<Answer>;
  gatePing: () => Promise<Answer>;
  onSpawn: () => void;
  onChildSignal: (signal: string) => void;
  onKill: (pid: number, signal: string) => void;
  onSleep: () => void;
}

interface Rig {
  readonly dir: string;
  readonly deps: HostDeps;
  readonly script: Script;
  readonly child: FakeChild;
  /** Every dependency call in order, `sleep` left out. */
  readonly log: readonly (readonly unknown[])[];
  readonly sleeps: readonly number[];
  calls(name: string): (readonly unknown[])[];
  /** The text of `host.json`, or `undefined` when there is none. */
  record(): string | undefined;
}

function rig(worldText: string | undefined = JSON.stringify(WORLD)): Rig {
  const dir = temporaryDirectory();
  if (worldText !== undefined) writeFileSync(join(dir, 'world.json'), worldText);
  const log: (readonly unknown[])[] = [];
  const sleeps: number[] = [];
  let pings = 0;
  let exited = false;
  let settle: (text: string) => void = () => undefined;
  const exit = (text: string): void => {
    exited = true;
    settle(text);
  };
  const script: Script = {
    childPid: CHILD_PID,
    processes: new Map([[CHILD_PID, CHILD]]),
    writesKey: true,
    startGate: async () => undefined,
    hostPing: async () => OK,
    publicKey: async () => KEY_ANSWER,
    gatePing: async () => OK,
    onSpawn: () => undefined,
    onChildSignal: (signal) => exit(`stopped by ${signal}`),
    onKill: () => undefined,
    onSleep: () => undefined,
  };
  const child: FakeChild = {
    get pid() {
      return script.childPid;
    },
    exited: new Promise<string>((resolve) => {
      settle = resolve;
    }),
    kill: (signal) => {
      log.push(['child.kill', signal]);
      script.onChildSignal(signal);
    },
    exit,
    hasExited: () => exited,
  };
  const deps: HostDeps = {
    spawn: (binary, args) => {
      log.push(['spawn', binary, args]);
      if (script.writesKey) {
        mkdirSync(join(dir, 'keys'), { recursive: true });
        writeFileSync(join(dir, 'keys', 'id_ecdsa.pub'), `${PEM}\n`);
      }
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
    freeEndpoint: async () => {
      log.push(['freeEndpoint']);
      return HOST_AT;
    },
    startGate: async (options) => {
      log.push(['startGate', options]);
      await script.startGate();
      return {
        close: async () => {
          log.push(['gate.close']);
        },
      };
    },
    get: async (endpoint, path) => {
      log.push(['get', endpoint, path]);
      if (endpoint.address === GATE_AT.address) return script.gatePing();
      if (path === PUBLIC_KEY) return script.publicKey();
      pings += 1;
      return script.hostPing(pings);
    },
    sleep: async (ms) => {
      sleeps.push(ms);
      script.onSleep();
      await new Promise((resolve) => {
        setImmediate(resolve);
      });
    },
  };
  const recordPath = join(dir, 'host.json');
  return {
    dir,
    deps,
    script,
    child,
    log,
    sleeps,
    calls: (name) => log.filter(([called]) => called === name),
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

function open(r: Rig): OpeningWorld {
  const opening = openWorld(r.dir, BINARY, ORIGIN, r.deps);
  opening.opened.catch(() => undefined);
  return opening;
}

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

/** Once `ended` resolves: the gate closed once, the child told to stop and gone, no record. */
async function expectStopped(r: Rig, opening: OpeningWorld): Promise<void> {
  await opening.ended;
  expect(r.calls('gate.close')).toHaveLength(1);
  expect(r.calls('child.kill')[0]).toEqual(['child.kill', 'SIGTERM']);
  expect(r.child.hasExited()).toBe(true);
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
      ['freeEndpoint'],
      ['startGate', { port: WORLD.port, origin: ORIGIN, db: WORLD.db, host: HOST_AT }],
      ['spawn', BINARY, hostArguments(r.dir, HOST_AT)],
      ['get', HOST_AT, PING],
      ['get', HOST_AT, PING],
      ['get', HOST_AT, PING],
      ['get', HOST_AT, PUBLIC_KEY],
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
    await refusalMessage(opening);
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
    expect(r.log.map(([name]) => name)).toEqual(['freeEndpoint', 'startGate']);
    expect(r.record()).toBe(RECORD_TEXT);
    expect(existsSync(join(r.dir, 'data'))).toBe(false);
  });

  it("[lpw-12.6] says why when the host's own port is taken, and leaves nothing", async () => {
    const r = rig();
    const text = 'exit code 1: Error: Port 40123 is already in use';
    r.script.hostPing = refuseConnection;
    r.script.onSpawn = () => {
      r.child.exit(text);
    };
    const opening = open(r);
    expect(await refusalMessage(opening)).toContain(text);
    await opening.ended;
    expect(r.calls('gate.close')).toHaveLength(1);
    expect(r.record()).toBeUndefined();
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

  it('[lpw-12.6] freeEndpoint() names a loopback address and port that can be bound', async () => {
    const { address, port } = await nodeHostDeps().freeEndpoint();
    expect(address).toMatch(/^127\./);
    const server = net.createServer();
    await listen(server, port, address);
    await stop(server);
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

  it('[lpw-12.6] freeEndpoint() draws an address anew, and never 127.0.0.1', async () => {
    const deps = nodeHostDeps();
    const draws = await Promise.all(Array.from({ length: 20 }, () => deps.freeEndpoint()));
    const addresses = new Set(draws.map(({ address }) => address));
    expect(addresses).not.toContain('127.0.0.1');
    expect(addresses.size).toBeGreaterThan(1);
  });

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
      identify: async (pid) => {
        r.child.exit(exitText);
        await r.deps.sleep(0);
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
    const opening = open({ ...r, deps });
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
      startGate: async () => ({
        close: async () => {
          throw new Error('the gate did not close (test)');
        },
      }),
    };
    const opening = open({ ...r, deps });
    await opening.opened;
    await opening.close();
    await opening.ended;
    expect(r.calls('child.kill')).toEqual([['child.kill', 'SIGTERM']]);
    expect(r.child.hasExited()).toBe(true);
    expect(r.record()).toBeUndefined();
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

  function openWith(r: Rig, steps: OpenSteps): OpeningWorld {
    const opening = openWorld(r.dir, BINARY, ORIGIN, r.deps, steps);
    opening.opened.catch(() => undefined);
    return opening;
  }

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

    it('[lpw-13.4] runs withHost after the key check, with the address of the host', async () => {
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
      expect(last).toEqual(['get', HOST_AT, PUBLIC_KEY]);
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
    const take = (r: Rig): Promise<() => Promise<void>> => takeWorld(r.dir, ORIGIN, r.deps);

    /** Fails unless `takeWorld` rejected with a `WorldRefusal`. */
    async function refusedTake(r: Rig): Promise<void> {
      const outcome: unknown = await take(r).then(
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
        ['startGate', { port: WORLD.port, origin: ORIGIN, db: WORLD.db, host: HOST_AT }],
      ]);
      await turns(r);
      expect(r.calls('gate.close')).toEqual([]);
      await release();
      expect(r.calls('gate.close')).toHaveLength(1);
      await release();
      expect(r.calls('gate.close')).toHaveLength(1);
      expect(r.calls('spawn')).toEqual([]);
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
