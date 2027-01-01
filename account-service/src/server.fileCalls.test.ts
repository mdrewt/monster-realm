import { generateKeyPairSync } from 'node:crypto';
import * as fs from 'node:fs';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { HOSTED_DEV_ISSUER } from './config.ts';
import { generateHandleKey, generateSigningKey } from './keys.ts';
import { startServer } from './server.ts';

// Every function of the module keeps its real behaviour and records its calls.
vi.mock('node:fs', { spy: true });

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

/** The recorded `node:fs` calls with an argument, a path or a path's bytes, that holds `fragment`. */
function callsNaming(fragment: string): string[] {
  const seen: string[] = [];
  for (const [name, value] of Object.entries(fs) as ReadonlyArray<readonly [string, unknown]>) {
    if (!vi.isMockFunction(value)) continue;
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

/**
 * Records the file calls of one start, one answered request and the close. A start that is
 * refused is part of the outcome, so a failure shows the calls made before it.
 */
async function recordedRun(
  profile: DevProfile,
  env: Readonly<Record<string, string>>,
): Promise<string> {
  vi.clearAllMocks();
  try {
    const server = await startServer(
      { MR_ACCOUNT_PROFILE: profile, MR_ACCOUNT_PORT: '0', ...env },
      () => {},
    );
    try {
      const issuer = await discoveryIssuer(server.url, new URL(ORIGINS[profile]).host);
      return `served ${String(issuer)}`;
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
    outcome: `served ${ORIGINS[profile]}`,
    calls: [],
  });
  expect(callsNaming(join(keyDir, 'keys.json')).length).toBeGreaterThan(0);
  expect(callsNaming(join(keyDir, 'handle-keys.json')).length).toBeGreaterThan(0);
}

describe('the file calls of a start, a request and the close', () => {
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

  test('on hosted-dev with no leftover file they never name attestation-keys.json acs-15.2', async () => {
    writeNeededKeyFiles(root, 'hosted-dev');
    const outcome = await recordedRun('hosted-dev', { MR_ACCOUNT_DATA_DIR: root });
    expectOnlyNeededFiles('hosted-dev', outcome, root);
  });
});
