// rb-142 C1.1: the e2e global setup refuses a dev_reducers publish to a non-loopback server or
// to the playtest database, before any `spacetime publish` runs.
import { execSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import globalSetup, { assertDevPublishTarget } from '../e2e/global-setup';

vi.mock('node:child_process', () => ({ execSync: vi.fn() }));

const DEV_WASM = '/tmp/dev.wasm';
const DB = 'monster-realm';
const ENV_NAMES = ['STDB_SERVER', 'VITE_STDB_DB', 'MR_DEV_MODULE_WASM', 'MR_PLAYTEST_DB'] as const;
let saved: Record<string, string | undefined> = {};

beforeEach(() => {
  saved = {};
  for (const name of ENV_NAMES) {
    saved[name] = process.env[name];
    delete process.env[name];
  }
  vi.mocked(execSync).mockClear();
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
    globalSetup();
    expect(execSync).toHaveBeenCalledTimes(1);
    const command = String(vi.mocked(execSync).mock.calls[0]?.[0]);
    expect(command).toContain(`--bin-path "${DEV_WASM}"`);
    expect(command).toContain('-s http://127.0.0.1:3000');
  });

  it('rb-142 C1.1 globalSetup leaves the non-dev publish to any target unaffected', () => {
    process.env.STDB_SERVER = 'maincloud';
    process.env.VITE_STDB_DB = 'monster-realm-playtest';
    globalSetup();
    expect(execSync).toHaveBeenCalledTimes(1);
    expect(String(vi.mocked(execSync).mock.calls[0]?.[0])).toContain(
      '--module-path ../server-module',
    );
  });
});
