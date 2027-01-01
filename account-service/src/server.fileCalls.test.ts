import { generateKeyPairSync } from 'node:crypto';
import * as fs from 'node:fs';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { HOSTED_DEV_ISSUER } from './config.ts';
import { generateHandleKey, generateSigningKey } from './keys.ts';
import { startServer } from './server.ts';

// Every function of the two modules keeps its real behaviour and records its calls.
vi.mock('node:fs', { spy: true });
vi.mock('node:fs/promises', { spy: true });

const LEFTOVER_NAME = 'attestation-keys.json';
const ORIGINS = { 'local-dev': 'http://localhost:4455', 'hosted-dev': HOSTED_DEV_ISSUER } as const;
type DevProfile = keyof typeof ORIGINS;
const PROFILES: readonly DevProfile[] = ['local-dev', 'hosted-dev'];

let root = '';

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'acs-calls-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** Every function of `node:fs`, of its `promises` and of `node:fs/promises`, by name. */
function fileFunctions(): ReadonlyArray<readonly [string, unknown]> {
  return [
    ...Object.entries(fs),
    ...Object.entries(fs.promises).map(([name, value]) => [`promises.${name}`, value] as const),
    ...Object.entries(fsPromises).map(([name, value]) => [`promises.${name}`, value] as const),
  ];
}

/** The recorded file calls with an argument, a path or a path's bytes, that holds `fragment`. */
function callsNaming(fragment: string): string[] {
  const seen: string[] = [];
  const scanned = new Set<unknown>();
  for (const [name, value] of fileFunctions()) {
    if (!vi.isMockFunction(value) || scanned.has(value)) continue;
    scanned.add(value);
    for (const args of value.mock.calls as ReadonlyArray<readonly unknown[]>) {
      for (const arg of args) {
        if (typeof arg !== 'string' && !(arg instanceof URL) && !Buffer.isBuffer(arg)) continue;
        if (String(arg).includes(fragment)) seen.push(`${name}(${String(arg)})`);
      }
    }
  }
  return seen;
}

function writeOwnerOnly(path: string, value: unknown): void {
  writeFileSync(path, JSON.stringify(value), { mode: 0o600 });
  chmodSync(path, 0o600);
}

function writeLeftover(dir: string, profile: DevProfile): void {
  const jwk = generateKeyPairSync('ed25519').privateKey.export({ format: 'jwk' });
  writeOwnerOnly(join(dir, LEFTOVER_NAME), {
    profile,
    keys: [{ ...jwk, alg: 'Ed25519', use: 'sig', kid: 'leftover-key' }],
  });
}

/** Gives `dir` the two key files hosted-dev needs; local-dev makes its own. */
function writeNeededKeyFiles(dir: string, profile: DevProfile): void {
  if (profile === 'local-dev') return;
  writeOwnerOnly(join(dir, 'keys.json'), { profile, keys: [generateSigningKey()] });
  writeOwnerOnly(join(dir, 'handle-keys.json'), { profile, keys: [generateHandleKey()] });
}

function discoveryIssuer(url: string, host: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const req = request(
      `${url}/.well-known/openid-configuration`,
      { headers: { host }, agent: false },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => {
          chunks.push(chunk);
        });
        res.on('end', () => {
          try {
            const json = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { issuer?: unknown };
            resolve(json.issuer);
          } catch (error) {
            reject(error);
          }
        });
        res.on('error', reject);
      },
    );
    req.on('error', reject);
    req.end();
  });
}

/** The status of a JSON `POST` with no token. */
function postStatus(url: string, host: string, path: string, body: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const headers = {
      host,
      'content-type': 'application/json',
      'content-length': String(Buffer.byteLength(body)),
    };
    const req = request(`${url}${path}`, { method: 'POST', headers, agent: false }, (res) => {
      res.resume();
      res.on('end', () => {
        resolve(res.statusCode ?? 0);
      });
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(body);
  });
}

/**
 * Records the file calls of one start, `whileServing`, three answered requests (discovery,
 * `/ticket` and `/world/check`) and the close. A start that is refused is part of the outcome, so a
 * failure shows the calls made before it.
 */
async function recordedRun(
  profile: DevProfile,
  env: Readonly<Record<string, string>>,
  whileServing: () => void = () => {},
): Promise<string> {
  for (const read of [fs.readFileSync, fs.promises.readFile, fsPromises.readFile]) {
    expect(vi.isMockFunction(read)).toBe(true);
  }
  vi.clearAllMocks();
  try {
    const server = await startServer(
      { MR_ACCOUNT_PROFILE: profile, MR_ACCOUNT_PORT: '0', ...env },
      () => {},
    );
    try {
      whileServing();
      const { host } = new URL(ORIGINS[profile]);
      const issuer = await discoveryIssuer(server.url, host);
      const ticket = await postStatus(server.url, host, '/ticket', '{}');
      const check = await postStatus(server.url, host, '/world/check', '{}');
      return `served ${String(issuer)}, /ticket ${ticket}, /world/check ${check}`;
    } finally {
      await server.close();
    }
  } catch (error) {
    return `failed: ${String(error)}`;
  }
}

/** The run served, its calls named both key files of `keyDir`, and none named the leftover file. */
function expectOnlyNeededFiles(profile: DevProfile, outcome: string, keyDir: string): void {
  expect({ outcome, calls: callsNaming(LEFTOVER_NAME) }).toEqual({
    outcome: `served ${ORIGINS[profile]}, /ticket 401, /world/check 400`,
    calls: [],
  });
  expect(callsNaming(join(keyDir, 'keys.json')).length).toBeGreaterThan(0);
  expect(callsNaming(join(keyDir, 'handle-keys.json')).length).toBeGreaterThan(0);
}

describe('the file calls of a start, the requests it answers and the close', () => {
  test.each(
    PROFILES,
  )('on %s they name the login and handle key files and never a leftover attestation-keys.json acs-15.2', async (profile) => {
    writeNeededKeyFiles(root, profile);
    writeLeftover(root, profile);
    const outcome = await recordedRun(profile, { MR_ACCOUNT_DATA_DIR: root });
    expectOnlyNeededFiles(profile, outcome, root);
  });

  test.each(
    PROFILES,
  )('on %s with MR_ACCOUNT_KEY_FILE in another directory they never name a leftover attestation-keys.json in either acs-15.2', async (profile) => {
    const keyDir = join(root, 'keys');
    const dataDir = join(root, 'data');
    for (const dir of [keyDir, dataDir]) {
      mkdirSync(dir, { mode: 0o700 });
      writeLeftover(dir, profile);
    }
    writeNeededKeyFiles(keyDir, profile);
    const outcome = await recordedRun(profile, {
      MR_ACCOUNT_DATA_DIR: dataDir,
      MR_ACCOUNT_KEY_FILE: join(keyDir, 'keys.json'),
    });
    expectOnlyNeededFiles(profile, outcome, keyDir);
  });

  test.each(
    PROFILES,
  )('on %s the timed purge of expired records names no leftover attestation-keys.json, and the file is left as it is acs-15.2', async (profile) => {
    writeNeededKeyFiles(root, profile);
    writeLeftover(root, profile);
    const leftover = join(root, LEFTOVER_NAME);
    const state = () => ({
      bytes: readFileSync(leftover).toString('base64'),
      mode: statSync(leftover).mode,
    });
    const before = state();
    let timers = 0;
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      const outcome = await recordedRun(profile, { MR_ACCOUNT_DATA_DIR: root }, () => {
        timers = vi.getTimerCount();
        vi.advanceTimersByTime(60_000);
        vi.advanceTimersByTime(60_000);
      });
      expectOnlyNeededFiles(profile, outcome, root);
    } finally {
      vi.useRealTimers();
    }
    // The control: the service had a timer for the advance to fire.
    expect(timers).toBeGreaterThan(0);
    expect(state()).toEqual(before);
  });

  test('on hosted-dev with no leftover file they never name attestation-keys.json acs-15.2', async () => {
    writeNeededKeyFiles(root, 'hosted-dev');
    const outcome = await recordedRun('hosted-dev', { MR_ACCOUNT_DATA_DIR: root });
    expectOnlyNeededFiles('hosted-dev', outcome, root);
  });
});
