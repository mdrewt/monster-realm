// The e2e global setup refuses a dev_reducers publish to a non-loopback server or
// to the playtest database, before any `spacetime publish` runs.
import { execSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { bareLoopbackAdvice } from '../../scripts/local-host-login.mjs';
import globalSetup, { assertDevPublishTarget } from '../e2e/global-setup';

vi.mock('node:child_process', () => ({ execSync: vi.fn() }));

const DEV_WASM = '/tmp/dev.wasm';
const DB = 'monster-realm';
const ENV_NAMES = [
  'STDB_SERVER',
  'VITE_STDB_DB',
  'MR_DEV_MODULE_WASM',
  'MR_PLAYTEST_DB',
  'XDG_CONFIG_HOME',
] as const;
let saved: Record<string, string | undefined> = {};

// What the login helper prints for the loopback host on :3000: that host's config home.
const HOST_HOME = '/st/monster-realm/127.0.0.1_3000';
const LOOPBACK = 'http://127.0.0.1:3000';
// The CLI's refusal of a publish to a database another identity owns (spacetime 2.16.1).
const OWNER_REFUSAL = `Error: Pre-publish check failed with status 403 Forbidden: c200${'b'.repeat(60)} is not authorized to perform action on database c200${'a'.repeat(60)}`;

// The command line of each execSync call, in order.
const commands = (): string[] => vi.mocked(execSync).mock.calls.map((c) => String(c[0]));

// The login helper answers with the host's home; every other command with `other(command)`,
// recording the XDG_CONFIG_HOME it ran under.
function fakeExec(
  other: (command: string) => string = () => 'published\n',
): (string | undefined)[] {
  const seen: (string | undefined)[] = [];
  vi.mocked(execSync).mockImplementation(((command: string) => {
    seen.push(process.env.XDG_CONFIG_HOME);
    if (command.includes('local-host-login.mjs')) return `${HOST_HOME}\n`;
    return other(command);
  }) as unknown as typeof execSync);
  return seen;
}

beforeEach(() => {
  saved = {};
  for (const name of ENV_NAMES) {
    saved[name] = process.env[name];
    delete process.env[name];
  }
  vi.mocked(execSync).mockReset();
});

afterEach(() => {
  for (const name of ENV_NAMES) {
    const value = saved[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

// The thrown Error's message, or a failure when nothing (or a non-Error) was thrown.
function refusal(run: () => void): string {
  try {
    run();
  } catch (e) {
    expect(e).toBeInstanceOf(Error);
    return (e as Error).message;
  }
  throw new Error('expected a refusal, but nothing was thrown');
}

describe('assertDevPublishTarget', () => {
  it.each([
    'maincloud',
    'https://maincloud.spacetimedb.com',
    'http://10.0.0.5:3000',
    'http://127.0.0.1.example.com:3000',
    'http://localhost.example.com',
    'http://evil.example.com/127.0.0.1',
    'http://user@127.0.0.1:3000',
    'locals',
    'ftp://127.0.0.1',
    'localhost:',
    '127x0x0x1',
  ])('rb-142 C1.1 refuses a dev publish to the non-loopback server %s, naming the target', (server) => {
    const message = refusal(() => assertDevPublishTarget(server, DB, DEV_WASM));
    expect(message).toContain(server);
    expect(message).toContain(DB);
  });

  it.each([
    ['local', 'monster-realm-playtest'],
    ['127.0.0.1', 'monster-realm-playtest'],
    ['local', 'Monster-Realm-Playtest'],
    ['127.0.0.1', 'Monster-Realm-Playtest'],
  ])('rb-142 C1.1 refuses a dev publish on %s to the default playtest db %s', (server, db) => {
    const message = refusal(() => assertDevPublishTarget(server, db, DEV_WASM));
    expect(message).toContain(db);
    expect(message).toContain(server);
  });

  it('rb-142 C1.1 refuses a dev publish to an overridden playtest db and allows the default db then', () => {
    const message = refusal(() =>
      assertDevPublishTarget('local', 'my-playtest', DEV_WASM, 'my-playtest'),
    );
    expect(message).toContain('my-playtest');
    expect(() => assertDevPublishTarget('local', DB, DEV_WASM, 'my-playtest')).not.toThrow();
  });

  it.each([
    ['monster-realm-playtest', 'my-playtest'],
    ['my-playtest', 'My-Playtest'],
    ['My-Playtest', 'my-playtest'],
    ['x-playtest', '  x-playtest  '],
  ])('rb-142 C1.1 refuses the default playtest db and a case-variant or padded override (db %s, playtestDb %j)', (db, playtestDb) => {
    expect(refusal(() => assertDevPublishTarget('local', db, DEV_WASM, playtestDb))).toContain(db);
  });

  it('rb-142 C1.1 allows the dev db when the playtest override is empty', () => {
    expect(typeof assertDevPublishTarget).toBe('function');
    expect(() => assertDevPublishTarget('local', DB, DEV_WASM, '')).not.toThrow();
  });

  it.each([
    'local',
    '127.0.0.1',
    'localhost:3000',
    'http://127.0.0.1:3000',
    'https://localhost:3000/',
    'HTTP://LOCALHOST:3000',
    'LOCALHOST',
  ])('rb-142 C1.1 allows a dev publish to the loopback server %s', (server) => {
    // A function exists to call: a missing export must not read as "allowed".
    expect(typeof assertDevPublishTarget).toBe('function');
    expect(() => assertDevPublishTarget(server, DB, DEV_WASM)).not.toThrow();
    expect(() => assertDevPublishTarget(server, 'monster-realm-shard-2', DEV_WASM)).not.toThrow();
  });

  it('rb-142 C1.1 never refuses a non-dev publish, even to maincloud and the playtest db', () => {
    expect(typeof assertDevPublishTarget).toBe('function');
    expect(() =>
      assertDevPublishTarget('maincloud', 'monster-realm-playtest', undefined),
    ).not.toThrow();
  });
});

describe('globalSetup', () => {
  it('rb-142 C1.1 globalSetup refuses a dev publish to maincloud before publishing', () => {
    process.env.MR_DEV_MODULE_WASM = DEV_WASM;
    process.env.STDB_SERVER = 'maincloud';
    expect(refusal(() => globalSetup())).toContain('maincloud');
    expect(execSync).not.toHaveBeenCalled();
  });

  it('rb-142 C1.1 globalSetup refuses a dev publish to the default playtest db before publishing', () => {
    process.env.MR_DEV_MODULE_WASM = DEV_WASM;
    process.env.STDB_SERVER = 'http://127.0.0.1:3000';
    process.env.VITE_STDB_DB = 'monster-realm-playtest';
    expect(refusal(() => globalSetup())).toContain('monster-realm-playtest');
    expect(execSync).not.toHaveBeenCalled();
  });

  it('rb-142 C1.1 globalSetup refuses a dev publish to the MR_PLAYTEST_DB db before publishing', () => {
    process.env.MR_DEV_MODULE_WASM = DEV_WASM;
    process.env.MR_PLAYTEST_DB = 'custom-playtest';
    process.env.VITE_STDB_DB = 'custom-playtest';
    expect(refusal(() => globalSetup())).toContain('custom-playtest');
    expect(execSync).not.toHaveBeenCalled();
  });

  it('rb-142 C1.1 globalSetup refuses the default playtest db even when MR_PLAYTEST_DB names another', () => {
    process.env.MR_DEV_MODULE_WASM = DEV_WASM;
    process.env.STDB_SERVER = 'local';
    process.env.MR_PLAYTEST_DB = 'other-playtest';
    process.env.VITE_STDB_DB = 'monster-realm-playtest';
    expect(refusal(() => globalSetup())).toContain('monster-realm-playtest');
    expect(execSync).not.toHaveBeenCalled();
  });

  it('rb-142 C1.1 globalSetup treats an empty MR_PLAYTEST_DB as the default playtest db', () => {
    process.env.MR_DEV_MODULE_WASM = DEV_WASM;
    process.env.STDB_SERVER = 'local';
    process.env.MR_PLAYTEST_DB = '';
    process.env.VITE_STDB_DB = 'monster-realm-playtest';
    expect(refusal(() => globalSetup())).toContain('monster-realm-playtest');
    expect(execSync).not.toHaveBeenCalled();
  });

  it('rb-142 C1.1 globalSetup publishes the dev wasm to a loopback server once', () => {
    process.env.MR_DEV_MODULE_WASM = DEV_WASM;
    process.env.STDB_SERVER = 'http://127.0.0.1:3000';
    fakeExec();
    globalSetup();
    // The login, then the one publish.
    expect(execSync).toHaveBeenCalledTimes(2);
    const publishes = commands().filter((c) => c.includes('spacetime publish'));
    expect(publishes).toHaveLength(1);
    const command = String(publishes[0]);
    expect(command).toContain(`--bin-path "${DEV_WASM}"`);
    expect(command).toContain('-s http://127.0.0.1:3000');
  });

  it('rb-142 C1.1 globalSetup leaves the non-dev publish to any target unaffected', () => {
    process.env.STDB_SERVER = 'maincloud';
    process.env.VITE_STDB_DB = 'monster-realm-playtest';
    fakeExec();
    globalSetup();
    expect(execSync).toHaveBeenCalledTimes(1);
    expect(String(vi.mocked(execSync).mock.calls[0]?.[0])).toContain(
      '--module-path ../server-module',
    );
  });
});

describe('globalSetup on a loopback host', () => {
  it.each([
    [LOOPBACK, `node ../scripts/local-host-login.mjs ${LOOPBACK}`],
    ['local', 'node ../scripts/local-host-login.mjs local'],
  ])('[rb-166.3] logs in to %s before it publishes', (server, login) => {
    process.env.STDB_SERVER = server;
    fakeExec();
    globalSetup();
    expect(execSync).toHaveBeenCalledTimes(2);
    expect(commands()[0]).toBe(login);
    expect(commands()[1]).toContain('spacetime publish');
    expect(commands()[1]).toContain(`-s ${server}`);
  });

  it('[rb-166.3] the publish runs under the per-host config, which the specs inherit', () => {
    process.env.STDB_SERVER = LOOPBACK;
    process.env.XDG_CONFIG_HOME = '/operator/xdg';
    const seen = fakeExec();
    globalSetup();
    expect(seen).toEqual(['/operator/xdg', HOST_HOME]);
    expect(process.env.XDG_CONFIG_HOME).toBe(HOST_HOME);
    // No command names a config: the environment carries it.
    expect(commands()[1]).not.toContain('--config-path');
  });

  it('[rb-166.3] a non-loopback server publishes once on the operator login', () => {
    process.env.STDB_SERVER = 'maincloud';
    process.env.XDG_CONFIG_HOME = '/operator/xdg';
    const seen = fakeExec();
    globalSetup();
    expect(execSync).toHaveBeenCalledTimes(1);
    expect(commands()[0]).toContain('spacetime publish');
    expect(seen).toEqual(['/operator/xdg']);
    expect(process.env.XDG_CONFIG_HOME).toBe('/operator/xdg');
  });

  it.each([
    '127.0.0.1',
    '127.0.0.1:3000',
    'LOCALHOST',
    'localhost:3000/',
  ])('[rb-166.3] refuses the bare loopback server %s with the advice to name it local or by URL, before any command', (server) => {
    process.env.MR_DEV_MODULE_WASM = DEV_WASM;
    process.env.STDB_SERVER = server;
    fakeExec();
    const message = refusal(() => globalSetup());
    expect(message).toMatch(/\blocal\b/);
    expect(message).toContain('http://');
    expect(execSync).not.toHaveBeenCalled();
  });

  it.each([
    '127.0.0.1:3000',
    'LOCALHOST',
    '127.0.0.1',
    'localhost:3000/',
  ])('[rb-166.3] refuses the bare loopback server %s for a non-dev publish too, before any command', (server) => {
    process.env.STDB_SERVER = server;
    fakeExec();
    const message = refusal(() => globalSetup());
    expect(message).toMatch(/\blocal\b/);
    expect(message).toContain('http://');
    expect(execSync).not.toHaveBeenCalled();
  });

  it.each([
    '127.0.0.1:3000/x',
    'localhost/anything',
  ])('[rb-166.3] refuses the bare loopback server with a path %s with the advice to name it local or by URL, before any command', (server) => {
    process.env.STDB_SERVER = server;
    fakeExec();
    const message = refusal(() => globalSetup());
    expect(message).toMatch(/\blocal\b/);
    expect(message).toContain('http://');
    expect(execSync).not.toHaveBeenCalled();
  });

  it.each([
    'http://127.0.0.2:3000',
    'http://0.0.0.0:3000',
  ])('[wr261204-lh1.2] refuses the loopback spelling %s with its advice, before any command', (server) => {
    process.env.STDB_SERVER = server;
    fakeExec();
    const advice = bareLoopbackAdvice(server);
    expect(advice).not.toBeNull();
    expect(advice).toContain('http://127.0.0.1:3000');
    expect(refusal(() => globalSetup())).toBe(`STDB_SERVER: ${advice}`);
    expect(execSync).not.toHaveBeenCalled();
  });

  it('[rb-166.3] an empty answer from the login helper is refused before any publish', () => {
    process.env.STDB_SERVER = LOOPBACK;
    vi.mocked(execSync).mockImplementation(((command: string) =>
      command.includes('local-host-login.mjs')
        ? '\n'
        : 'published\n') as unknown as typeof execSync);
    refusal(() => globalSetup());
    expect(execSync).toHaveBeenCalledTimes(1);
    expect(commands().filter((c) => c.includes('spacetime publish'))).toEqual([]);
  });

  it('[rb-166.3] a published module output reaches stdout once', () => {
    process.env.STDB_SERVER = LOOPBACK;
    const mark = 'rb166-publish-output-mark';
    // A child's stdout: inherited, it reaches this process's stdout; piped, it is returned.
    fakeExec((command) => {
      const options = vi.mocked(execSync).mock.calls.find((c) => String(c[0]) === command)?.[1];
      if (stdoutOf(options) === 'inherit') {
        process.stdout.write(`${mark}\n`);
        return null as unknown as string;
      }
      return `${mark}\n`;
    });
    const written: string[] = [];
    const spy = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: unknown) => {
      written.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);
    try {
      globalSetup();
    } finally {
      spy.mockRestore();
    }
    expect(written.join('').split(mark).length - 1).toBe(1);
  });
});

// What a child's stdout is under these execSync options: `inherit`, `pipe` (the default), ...
function stdoutOf(options: unknown): unknown {
  const stdio = (options as { stdio?: unknown } | undefined)?.stdio ?? 'pipe';
  return Array.isArray(stdio) ? (stdio[1] ?? 'pipe') : stdio;
}

// The publish runs for real against a stand-in `spacetime` first on PATH, which prints
// $MR_FAKE_PUBLISH_OUT on stderr and exits $MR_FAKE_PUBLISH_EXIT; the login helper is answered
// with the host's home. TMPDIR is a scratch directory.
describe('globalSetup publishing through a stand-in spacetime', () => {
  const SAVED = ['PATH', 'TMPDIR', 'MR_FAKE_PUBLISH_OUT', 'MR_FAKE_PUBLISH_EXIT'] as const;
  let kept: Record<string, string | undefined> = {};
  let scratch = '';
  let tmp = '';

  beforeEach(async () => {
    kept = {};
    for (const name of SAVED) kept[name] = process.env[name];
    scratch = mkdtempSync(join(tmpdir(), 'rb166-setup-'));
    const bin = join(scratch, 'bin');
    tmp = join(scratch, 'tmp');
    mkdirSync(bin);
    mkdirSync(tmp);
    const fake = join(bin, 'spacetime');
    writeFileSync(
      fake,
      '#!/bin/sh\nprintf \'%s\\n\' "$MR_FAKE_PUBLISH_OUT" >&2\nexit "${MR_FAKE_PUBLISH_EXIT:-0}"\n',
    );
    chmodSync(fake, 0o755);
    process.env.PATH = `${bin}${delimiter}${process.env.PATH ?? ''}`;
    process.env.TMPDIR = tmp;
    process.env.STDB_SERVER = LOOPBACK;
    process.env.VITE_STDB_DB = 'rb166-owned-db';
    const actual = await vi.importActual<typeof import('node:child_process')>('node:child_process');
    type Options = Parameters<typeof actual.execSync>[1];
    vi.mocked(execSync).mockImplementation(((command: string, options?: Options) =>
      command.includes('local-host-login.mjs')
        ? `${HOST_HOME}\n`
        : actual.execSync(command, options)) as unknown as typeof execSync);
  });

  afterEach(() => {
    for (const name of SAVED) {
      const value = kept[name];
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(scratch, { recursive: true, force: true });
  });

  const publishOptions = (): unknown =>
    vi.mocked(execSync).mock.calls.find((c) => !String(c[0]).includes('local-host-login.mjs'))?.[1];

  it('[rb-166.3] streams the publish output: the publish child writes to the inherited stdout', () => {
    process.env.MR_FAKE_PUBLISH_OUT = 'Build finished.';
    process.env.MR_FAKE_PUBLISH_EXIT = '0';
    globalSetup();
    expect(stdoutOf(publishOptions())).toBe('inherit');
  });

  it('[rb-166.5] a publish refused by the database owner fails naming the database, with no retry', () => {
    process.env.MR_FAKE_PUBLISH_OUT = OWNER_REFUSAL;
    process.env.MR_FAKE_PUBLISH_EXIT = '1';
    const message = refusal(() => globalSetup());
    expect(message).toContain('rb166-owned-db');
    expect(message).toContain('has another owner');
    expect(execSync).toHaveBeenCalledTimes(2);
  });

  it('[rb-166.5] a publish failing for another reason is not reported as another owner', () => {
    process.env.MR_FAKE_PUBLISH_OUT =
      'Error: error sending request for url (http://127.0.0.1:3000/v1/database)';
    process.env.MR_FAKE_PUBLISH_EXIT = '1';
    expect(refusal(() => globalSetup())).not.toContain('has another owner');
    expect(execSync).toHaveBeenCalledTimes(2);
  });

  it('[rb-166.3] the captured publish output leaves no file behind, published or refused', () => {
    process.env.MR_FAKE_PUBLISH_OUT = 'Build finished.';
    process.env.MR_FAKE_PUBLISH_EXIT = '0';
    globalSetup();
    expect(readdirSync(tmp)).toEqual([]);
    process.env.MR_FAKE_PUBLISH_OUT = OWNER_REFUSAL;
    process.env.MR_FAKE_PUBLISH_EXIT = '1';
    refusal(() => globalSetup());
    expect(readdirSync(tmp)).toEqual([]);
  });
});
