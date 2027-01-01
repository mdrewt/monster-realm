import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type IncomingHttpHeaders, request } from 'node:http';
import { type AddressInfo, connect } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { createLocalJWKSet, type JSONWebKeySet, jwtVerify } from 'jose';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { type SteamStub, startSteamStub } from '../test-util/steamStub.ts';
import { ID_TOKEN_CLAIMS } from './claims.ts';
import { ConfigError, HOSTED_DEV_ISSUER } from './config.ts';
import { denyList, steamAccounts } from './denyList.ts';
import { PASSWORD_FAILURE_LIMIT } from './interactions/devPassword.ts';
import {
  bindConsentPage,
  bindRefusedPage,
  notOwnedPage,
  signInPage,
} from './interactions/pages.ts';
import { generateHandleKey, generateSigningKey, HANDLE_KEY_FILE_NAME } from './keys.ts';
import { MAX_PENDING_SIGN_INS_PER_ADDRESS } from './provider.ts';
import { type RunningServer, startServer, steamEntitlement } from './server.ts';
import { parseSteamId, type SteamId } from './steam/ownership.ts';
import { createSteamWebApi } from './steam/webApi.ts';
import { type AccountStore, openAccountStore } from './store/sqliteAdapter.ts';

const ACCOUNT_SERVICE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const REPO_ROOT = resolve(ACCOUNT_SERVICE_DIR, '..');
const POSIX = process.platform !== 'win32';
const LOCAL_HOST_HEADER = 'localhost:4455';
const START_LINE =
  /^account-service: profile=(\S+) issuer=(\S+) listening=(\S+) kids=([A-Za-z0-9_-]+(?:,[A-Za-z0-9_-]+)*)$/m;

type Env = Record<string, string | undefined>;

interface Exit {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly error?: Error;
}

interface Tracked {
  readonly child: ChildProcess;
  readonly group: boolean;
  readonly output: { stdout: string; stderr: string };
  readonly exit: Promise<Exit>;
}

let root = '';
const servers: RunningServer[] = [];
const children: Tracked[] = [];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'acs1-'));
});

afterEach(async () => {
  for (const server of servers.splice(0)) {
    try {
      await server.close();
    } catch {
      // the test already closed it
    }
  }
  for (const tracked of children.splice(0)) {
    if (tracked.child.exitCode === null && tracked.child.signalCode === null) {
      signal(tracked, 'SIGKILL');
    }
    await tracked.exit;
  }
  rmSync(root, { recursive: true, force: true });
});

function childEnv(settings: Env): Env {
  // Never spread process.env: a developer's own MR_* variables must not change the result.
  return { PATH: process.env.PATH, HOME: process.env.HOME ?? root, ...settings };
}

function track(command: string, args: string[], cwd: string, env: Env, group: boolean): Tracked {
  const child = spawn(command, args, {
    cwd,
    env,
    detached: group,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const output = { stdout: '', stderr: '' };
  child.stdout.on('data', (chunk: Buffer) => {
    output.stdout += chunk.toString('utf8');
  });
  child.stderr.on('data', (chunk: Buffer) => {
    output.stderr += chunk.toString('utf8');
  });
  const exit = new Promise<Exit>((resolveExit) => {
    child.once('error', (error) => {
      resolveExit({ code: null, signal: null, error });
    });
    child.once('close', (code, sig) => {
      resolveExit({ code, signal: sig });
    });
  });
  const tracked: Tracked = { child, group, output, exit };
  children.push(tracked);
  return tracked;
}

function signal(tracked: Tracked, name: NodeJS.Signals): void {
  const pid = tracked.child.pid;
  if (pid === undefined) return;
  try {
    // A grouped child (the just recipe) is signalled as a terminal would: the whole group.
    if (tracked.group) process.kill(-pid, name);
    else tracked.child.kill(name);
  } catch {
    // already gone
  }
}

function waitForStdout(tracked: Tracked, pattern: RegExp): Promise<RegExpExecArray> {
  return new Promise((resolveMatch, reject) => {
    function check(): boolean {
      const match = pattern.exec(tracked.output.stdout);
      if (match === null) return false;
      tracked.child.stdout?.off('data', onData);
      resolveMatch(match);
      return true;
    }
    function onData(): void {
      check();
    }
    if (check()) return;
    tracked.child.stdout?.on('data', onData);
    tracked.exit.then((result) => {
      if (!check()) {
        reject(
          new Error(
            `exited (${String(result.code)}, ${String(result.signal)}, ${String(result.error)}) before ${pattern}; stderr: ${tracked.output.stderr}`,
          ),
        );
      }
    });
  });
}

function getJson(
  port: number,
  path: string,
  host: string,
): Promise<{ status: number; json: Record<string, unknown> }> {
  return new Promise((resolveReply, reject) => {
    const req = request(
      { host: '127.0.0.1', port, path, headers: { host }, agent: false },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => {
          chunks.push(chunk);
        });
        res.on('end', () => {
          try {
            resolveReply({
              status: res.statusCode ?? 0,
              json: JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>,
            });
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

function connectOutcome(port: number): Promise<'connected' | 'refused'> {
  return new Promise((resolveOutcome, reject) => {
    const socket = connect(port, '127.0.0.1');
    socket.once('connect', () => {
      socket.destroy();
      resolveOutcome('connected');
    });
    socket.once('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'ECONNREFUSED') resolveOutcome('refused');
      else reject(error);
    });
  });
}

function portOf(url: string): number {
  const match = /^http:\/\/127\.0\.0\.1:(\d+)$/.exec(url);
  expect(match, url).not.toBeNull();
  return Number(match![1]);
}

interface PublicKey {
  readonly kid: string;
  readonly x: string;
  readonly y: string;
}

async function publishedKeys(port: number, host = LOCAL_HOST_HEADER): Promise<PublicKey[]> {
  const reply = await getJson(port, '/jwks', host);
  expect(reply.status).toBe(200);
  return (reply.json.keys as PublicKey[]).map(({ kid, x, y }) => ({ kid, x, y }));
}

function localEnv(dataDir: string): Env {
  return { MR_ACCOUNT_PROFILE: 'local-dev', MR_ACCOUNT_DATA_DIR: dataDir, MR_ACCOUNT_PORT: '0' };
}

async function start(env: Env, lines: string[] = []): Promise<RunningServer> {
  const server = await startServer(env, (line) => {
    lines.push(line);
  });
  servers.push(server);
  return server;
}

describe('startServer, in process', () => {
  test('serves local discovery and its generated keys, logs one start line, and closes', async () => {
    const dataDir = join(root, 'data');
    const lines: string[] = [];
    const server = await start(localEnv(dataDir), lines);
    const port = portOf(server.url);
    expect(port).toBeGreaterThan(0);
    expect(server.config.profile).toBe('local-dev');
    expect(server.config.dataDir).toBe(dataDir);

    const discovery = await getJson(port, '/.well-known/openid-configuration', LOCAL_HOST_HEADER);
    expect(discovery.status).toBe(200);
    expect(discovery.json.issuer).toBe('http://localhost:4455');
    expect(discovery.json.jwks_uri).toBe('http://localhost:4455/jwks');
    const keys = await publishedKeys(port);
    expect(keys.length).toBeGreaterThan(0);

    expect(lines).toHaveLength(1);
    const line = START_LINE.exec(lines[0]!);
    expect(line, lines[0]).not.toBeNull();
    expect(line![1]).toBe('local-dev');
    expect(line![2]).toBe('http://localhost:4455');
    expect(line![3]).toBe(server.url);
    expect(line![4]!.split(',')).toEqual(keys.map((key) => key.kid));

    const stored = JSON.parse(readFileSync(join(dataDir, 'keys.json'), 'utf8')) as {
      keys: PublicKey[];
    };
    expect(stored.keys.map(({ kid, x, y }) => ({ kid, x, y }))).toEqual(keys);

    await expect(server.close()).resolves.toBeUndefined();
    expect(await connectOutcome(port)).toBe('refused');
  });

  test('a second start on the same data directory serves the same keys and keeps the key file', async () => {
    const dataDir = join(root, 'data');
    const first = await start(localEnv(dataDir));
    const firstKeys = await publishedKeys(portOf(first.url));
    const bytes = readFileSync(join(dataDir, 'keys.json'));
    await first.close();

    const second = await start(localEnv(dataDir));
    expect(await publishedKeys(portOf(second.url))).toEqual(firstKeys);
    expect(readFileSync(join(dataDir, 'keys.json')).equals(bytes)).toBe(true);
  });

  test('the data directory and everything in it are owner-only', async () => {
    const dataDir = join(root, 'data');
    const server = await start(localEnv(dataDir));
    await publishedKeys(portOf(server.url));
    if (!POSIX) return;
    expect(statSync(dataDir).mode & 0o777).toBe(0o700);
    expect(statSync(join(dataDir, 'keys.json')).mode & 0o077).toBe(0);
    expect(statSync(join(dataDir, 'account.sqlite')).mode & 0o077).toBe(0);
    for (const name of readdirSync(dataDir)) {
      expect(statSync(join(dataDir, name)).mode & 0o077, name).toBe(0);
    }
  });

  test('the server itself creates an absent data directory owner-only when the key file lives elsewhere', async () => {
    const dataDir = join(root, 'data');
    const keyDir = join(root, 'elsewhere');
    const keyFile = join(keyDir, 'keys.json');
    const server = await start({ ...localEnv(dataDir), MR_ACCOUNT_KEY_FILE: keyFile });
    await publishedKeys(portOf(server.url));
    expect(existsSync(dataDir)).toBe(true);
    expect(existsSync(keyFile)).toBe(true);
    expect(existsSync(join(dataDir, 'keys.json'))).toBe(false);
    if (!POSIX) return;
    expect(statSync(dataDir).mode & 0o777).toBe(0o700);
    expect(statSync(join(dataDir, 'account.sqlite')).mode & 0o077).toBe(0);
  });

  test('hosted-dev starts on a key file the operator provided and serves the hosted issuer', async () => {
    const dataDir = join(root, 'hosted');
    mkdirSync(dataDir, { mode: 0o700 });
    const key = generateSigningKey();
    const keyFile = join(dataDir, 'keys.json');
    writeFileSync(keyFile, JSON.stringify({ profile: 'hosted-dev', keys: [key] }), { mode: 0o600 });
    chmodSync(keyFile, 0o600);
    writeHandleKeyFile(join(dataDir, HANDLE_KEY_FILE_NAME), 'hosted-dev');
    const lines: string[] = [];
    const server = await start(
      { MR_ACCOUNT_PROFILE: 'hosted-dev', MR_ACCOUNT_DATA_DIR: dataDir, MR_ACCOUNT_PORT: '0' },
      lines,
    );
    const port = portOf(server.url);
    const host = new URL(HOSTED_DEV_ISSUER).host;
    const discovery = await getJson(port, '/.well-known/openid-configuration', host);
    expect(discovery.json.issuer).toBe(HOSTED_DEV_ISSUER);
    expect(await publishedKeys(port, host)).toEqual([{ kid: key.kid, x: key.x, y: key.y }]);
    expect(START_LINE.exec(lines[0] ?? '')?.[4]).toBe(key.kid);
  });
});

describe('startServer refuses before anything is written or listening', () => {
  const refusals: ReadonlyArray<readonly [string, (dataDir: string) => Env, string]> = [
    [
      'production with dev-password sign-in',
      (dataDir) => ({
        MR_ACCOUNT_PROFILE: 'production',
        MR_ACCOUNT_ISSUER: 'https://accounts.example.com',
        MR_ACCOUNT_DATA_DIR: dataDir,
        MR_ACCOUNT_SIGN_IN: 'dev-password',
        MR_ACCOUNT_HANDLE_KEY_FILE: join(root, 'handle', 'handle-keys.json'),
        MR_ACCOUNT_PORT: '0',
      }),
      'MR_ACCOUNT_SIGN_IN',
    ],
    [
      'production with an http issuer',
      (dataDir) => ({
        MR_ACCOUNT_PROFILE: 'production',
        MR_ACCOUNT_ISSUER: 'http://accounts.example.com',
        MR_ACCOUNT_DATA_DIR: dataDir,
        MR_ACCOUNT_PORT: '0',
      }),
      'MR_ACCOUNT_ISSUER',
    ],
    [
      'local-dev with a Steam publisher key',
      (dataDir) => ({
        ...localEnv(dataDir),
        MR_STEAM_PUBLISHER_KEY: 'INTERNAL_SECRET_publisher_key',
      }),
      'MR_STEAM_PUBLISHER_KEY',
    ],
    [
      'hosted-dev with no key file',
      (dataDir) => ({
        MR_ACCOUNT_PROFILE: 'hosted-dev',
        MR_ACCOUNT_DATA_DIR: dataDir,
        MR_ACCOUNT_PORT: '0',
      }),
      'MR_ACCOUNT_KEY_FILE',
    ],
    [
      'production with valid settings, since there is no external signer',
      (dataDir) => ({
        MR_ACCOUNT_PROFILE: 'production',
        MR_ACCOUNT_ISSUER: 'https://accounts.example.com',
        MR_ACCOUNT_DATA_DIR: dataDir,
        MR_ACCOUNT_HANDLE_KEY_FILE: productionHandleKeyFile(),
        MR_ACCOUNT_PORT: '0',
      }),
      'MR_ACCOUNT_PROFILE',
    ],
  ];

  async function refusal(env: Env, lines: string[]): Promise<unknown> {
    try {
      await start(env, lines);
    } catch (error) {
      return error;
    }
    return undefined;
  }

  test.each(
    refusals,
  )('%s is refused naming the setting, and the data directory is never created', async (_name, build, setting) => {
    const dataDir = join(root, 'data');
    const lines: string[] = [];
    const error = await refusal(build(dataDir), lines);
    expect(error).toBeInstanceOf(ConfigError);
    expect((error as ConfigError).setting).toBe(setting);
    expect((error as ConfigError).message).toContain(setting);
    expect((error as ConfigError).message).not.toContain('INTERNAL_SECRET_');
    expect(existsSync(dataDir)).toBe(false);
    expect(lines).toEqual([]);
  });

  test('hosted-dev with an existing data directory but no key file writes nothing into it', async () => {
    const dataDir = join(root, 'data');
    mkdirSync(dataDir, { mode: 0o700 });
    const error = await refusal(
      { MR_ACCOUNT_PROFILE: 'hosted-dev', MR_ACCOUNT_DATA_DIR: dataDir, MR_ACCOUNT_PORT: '0' },
      [],
    );
    expect(error).toBeInstanceOf(ConfigError);
    expect((error as ConfigError).setting).toBe('MR_ACCOUNT_KEY_FILE');
    expect(readdirSync(dataDir)).toEqual([]);
  });
});

describe('the entry file, as a process', () => {
  test('a production env carrying a dev-only setting exits 1 naming it on stderr', async () => {
    const dataDir = join(root, 'data');
    const proc = track(
      process.execPath,
      ['src/server.ts'],
      ACCOUNT_SERVICE_DIR,
      childEnv({
        MR_ACCOUNT_PROFILE: 'production',
        MR_ACCOUNT_ISSUER: 'https://accounts.example.com',
        MR_ACCOUNT_DATA_DIR: dataDir,
        MR_ACCOUNT_SIGN_IN: 'dev-password',
        MR_ACCOUNT_HANDLE_KEY_FILE: join(root, 'handle', 'handle-keys.json'),
        MR_ACCOUNT_PORT: '0',
      }),
      false,
    );
    const result = await proc.exit;
    expect(result.error).toBeUndefined();
    expect(result.code, proc.output.stderr).toBe(1);
    expect(proc.output.stderr).toContain('account-service: refusing to start');
    expect(proc.output.stderr).toContain('MR_ACCOUNT_SIGN_IN');
    expect(proc.output.stdout).not.toContain('listening=');
    expect(existsSync(dataDir)).toBe(false);
  });

  test('a valid local env starts, prints the start line, and exits 0 on SIGTERM', async () => {
    const dataDir = join(root, 'data');
    const proc = track(
      process.execPath,
      ['src/server.ts'],
      ACCOUNT_SERVICE_DIR,
      childEnv(localEnv(dataDir)),
      false,
    );
    const line = await waitForStdout(proc, START_LINE);
    const port = portOf(line[3]!);
    const discovery = await getJson(port, '/.well-known/openid-configuration', LOCAL_HOST_HEADER);
    expect(discovery.json.issuer).toBe('http://localhost:4455');
    signal(proc, 'SIGTERM');
    const result = await proc.exit;
    expect(result.code, proc.output.stderr).toBe(0);
    expect(await connectOutcome(port)).toBe('refused');
  });
});

describe('just account-dev', () => {
  async function runRecipe(dataDir: string): Promise<{ line: RegExpExecArray; keys: PublicKey[] }> {
    const proc = track(
      'just',
      ['--no-deps', 'account-dev'],
      REPO_ROOT,
      childEnv({ MR_ACCOUNT_DATA_DIR: dataDir, MR_ACCOUNT_PORT: '0' }),
      true,
    );
    const line = await waitForStdout(proc, START_LINE);
    const port = portOf(line[3]!);
    const discovery = await getJson(port, '/.well-known/openid-configuration', LOCAL_HOST_HEADER);
    expect(discovery.status).toBe(200);
    expect(discovery.json.issuer).toBe('http://localhost:4455');
    const keys = await publishedKeys(port);
    signal(proc, 'SIGTERM');
    await proc.exit;
    return { line, keys };
  }

  test('serves local discovery with keys it generated, and a second run reuses them', async () => {
    const dataDir = join(root, 'data');
    const first = await runRecipe(dataDir);
    expect(first.line[1]).toBe('local-dev');
    expect(first.line[2]).toBe('http://localhost:4455');
    expect(first.line[4]!.split(',')).toEqual(first.keys.map((key) => key.kid));
    expect(first.keys.length).toBeGreaterThan(0);
    const stored = JSON.parse(readFileSync(join(dataDir, 'keys.json'), 'utf8')) as {
      profile: string;
      keys: PublicKey[];
    };
    expect(stored.profile).toBe('local-dev');
    expect(stored.keys.map(({ kid, x, y }) => ({ kid, x, y }))).toEqual(first.keys);

    const second = await runRecipe(dataDir);
    expect(second.keys).toEqual(first.keys);
  });
});

interface FlowReply {
  readonly status: number;
  readonly headers: IncomingHttpHeaders;
  readonly body: string;
}

function flowSend(
  port: number,
  method: string,
  path: string,
  headers: Record<string, string>,
  body?: string,
): Promise<FlowReply> {
  return new Promise((resolveReply, reject) => {
    const all = { ...headers };
    if (body !== undefined) all['content-length'] = String(Buffer.byteLength(body));
    const req = request(
      { host: '127.0.0.1', port, path, method, headers: all, agent: false },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => {
          chunks.push(chunk);
        });
        res.on('end', () => {
          resolveReply({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
        res.on('error', reject);
      },
    );
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

interface FlowCookie {
  readonly name: string;
  readonly value: string;
  readonly path: string;
}

/** A cookie jar that sends each cookie only to a path its `Path` covers. */
function flowBrowser(port: number) {
  let cookies: FlowCookie[] = [];
  const covers = (cookiePath: string, path: string): boolean =>
    cookiePath === '/' ||
    path === cookiePath ||
    path.startsWith(cookiePath.endsWith('/') ? cookiePath : `${cookiePath}/`);
  return async (
    method: string,
    target: string,
    extra: Record<string, string> = {},
    body?: string,
  ): Promise<FlowReply> => {
    const path = target.split('?')[0] ?? target;
    const cookie = cookies
      .filter((c) => covers(c.path, path))
      .map((c) => `${c.name}=${c.value}`)
      .join('; ');
    const headers: Record<string, string> = { host: LOCAL_HOST_HEADER, ...extra };
    if (cookie !== '') headers.cookie = cookie;
    const reply = await flowSend(port, method, target, headers, body);
    for (const line of reply.headers['set-cookie'] ?? []) {
      const [pair = '', ...attributes] = line.split(';').map((part) => part.trim());
      const eq = pair.indexOf('=');
      if (eq <= 0) continue;
      const name = pair.slice(0, eq);
      const value = pair.slice(eq + 1);
      const pathAttribute = attributes.find((a) => a.toLowerCase().startsWith('path='));
      const cookiePath = pathAttribute === undefined ? '/' : pathAttribute.slice('path='.length);
      const expired = attributes.some(
        (a) => a.toLowerCase().startsWith('expires=') && Date.parse(a.slice(8)) <= Date.now(),
      );
      cookies = cookies.filter((c) => !(c.name === name && c.path === cookiePath));
      if (!expired && value !== '') cookies.push({ name, value, path: cookiePath });
    }
    return reply;
  };
}

describe('a local-dev server with a client and an account made by the admin command', () => {
  test('serves the sign-in form and completes a sign-in to an ID token for that account', async () => {
    const { runAdmin } = await import('./admin/cli.ts');
    const dataDir = join(root, 'data');
    const adminEnv: Env = { MR_ACCOUNT_PROFILE: 'local-dev', MR_ACCOUNT_DATA_DIR: dataDir };
    const out: string[] = [];
    const err: string[] = [];
    const io = {
      out: (line: string) => {
        out.push(line);
      },
      err: (line: string) => {
        err.push(line);
      },
    };
    const clientId = 'monster-realm';
    const redirectUri = 'http://localhost:5290/';
    expect(await runAdmin(['set-client', clientId, redirectUri], adminEnv, io)).toBe(0);
    expect(await runAdmin(['create-account', 'Server.Test@Example.com'], adminEnv, io)).toBe(0);
    expect(err).toEqual([]);
    const printed = new Map(
      out.map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]),
    );
    const password = printed.get('password');
    const sub = printed.get('sub');
    expect(password).toEqual(expect.any(String));
    expect(sub).toEqual(expect.any(String));
    expect(printed.get('email')).toBe('server.test@example.com');

    const server = await start(localEnv(dataDir));
    const port = portOf(server.url);
    const browse = flowBrowser(port);

    const verifier = randomBytes(32).toString('base64url');
    const query = new URLSearchParams({
      response_type: 'code',
      client_id: clientId,
      redirect_uri: redirectUri,
      scope: 'openid',
      state: 'server-test',
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
    });
    const started = await browse('GET', `/auth?${query}`);
    expect(started.status, started.body).toBe(303);
    const interaction = new URL(String(started.headers.location), 'http://localhost:4455');
    expect(interaction.pathname).toMatch(/^\/interaction\/[^/]+$/);

    const form = await browse('GET', interaction.pathname);
    expect(form.status).toBe(200);
    expect(String(form.headers['content-type'])).toMatch(/^text\/html/);
    expect(form.body).toContain(`action="${interaction.pathname}"`);
    expect(form.body).toContain('name="email"');
    expect(form.body).toContain('name="password"');

    const posted = await browse(
      'POST',
      interaction.pathname,
      { origin: 'http://localhost:4455', 'content-type': 'application/x-www-form-urlencoded' },
      new URLSearchParams({ email: 'server.test@example.com', password: password! }).toString(),
    );
    expect(posted.status, posted.body).toBe(303);
    const resume = new URL(String(posted.headers.location));
    const back = await browse('GET', resume.pathname);
    expect(back.status, back.body).toBe(303);
    const redirect = new URL(String(back.headers.location));
    expect(`${redirect.origin}${redirect.pathname}`).toBe(redirectUri);
    expect(redirect.searchParams.get('state')).toBe('server-test');
    const code = redirect.searchParams.get('code');
    expect(code).toEqual(expect.any(String));

    const exchanged = await flowSend(
      port,
      'POST',
      '/token',
      { host: LOCAL_HOST_HEADER, 'content-type': 'application/x-www-form-urlencoded' },
      new URLSearchParams({
        grant_type: 'authorization_code',
        code: code!,
        code_verifier: verifier,
        client_id: clientId,
        redirect_uri: redirectUri,
      }).toString(),
    );
    expect(exchanged.status, exchanged.body).toBe(200);
    const tokens = JSON.parse(exchanged.body) as Record<string, unknown>;
    expect(tokens.refresh_token).toEqual(expect.any(String));
    const payload = JSON.parse(
      Buffer.from(String(tokens.id_token).split('.')[1] ?? '', 'base64url').toString('utf8'),
    ) as Record<string, unknown>;
    expect(payload.iss).toBe('http://localhost:4455');
    expect(payload.aud).toBe(clientId);
    expect(payload.sub).toBe(sub);
    expect(payload.mr_ent).toEqual(['base-game']);
  });
});

// ---- an account signed in to a server of startServer ----

const CLIENT_ID = 'monster-realm';
const REDIRECT_URI = 'http://localhost:5290/';
const HOSTED_HOST_HEADER = new URL(HOSTED_DEV_ISSUER).host;
const WORLD = 'dns:play.example.com:3000/c200a1b2c3d4';
const NONCE = 'n-9d2c7e4a1f';

/** A cookie jar, as `flowBrowser`, for a server answering as `host`. */
function hostBrowser(port: number, host: string) {
  let cookies: FlowCookie[] = [];
  const covers = (cookiePath: string, path: string): boolean =>
    cookiePath === '/' ||
    path === cookiePath ||
    path.startsWith(cookiePath.endsWith('/') ? cookiePath : `${cookiePath}/`);
  return async (
    method: string,
    target: string,
    extra: Record<string, string> = {},
    body?: string,
  ): Promise<FlowReply> => {
    const path = target.split('?')[0] ?? target;
    const cookie = cookies
      .filter((c) => covers(c.path, path))
      .map((c) => `${c.name}=${c.value}`)
      .join('; ');
    const headers: Record<string, string> = { host, ...extra };
    if (cookie !== '') headers.cookie = cookie;
    const reply = await flowSend(port, method, target, headers, body);
    for (const line of reply.headers['set-cookie'] ?? []) {
      const [pair = '', ...attributes] = line.split(';').map((part) => part.trim());
      const eq = pair.indexOf('=');
      if (eq <= 0) continue;
      const name = pair.slice(0, eq);
      const value = pair.slice(eq + 1);
      const pathAttribute = attributes.find((a) => a.toLowerCase().startsWith('path='));
      const cookiePath = pathAttribute === undefined ? '/' : pathAttribute.slice('path='.length);
      cookies = cookies.filter((c) => !(c.name === name && c.path === cookiePath));
      if (value !== '') cookies.push({ name, value, path: cookiePath });
    }
    return reply;
  };
}

async function admin(env: Env, argv: string[]): Promise<Map<string, string>> {
  const { runAdmin } = await import('./admin/cli.ts');
  const out: string[] = [];
  const err: string[] = [];
  const code = await runAdmin(argv, env, {
    out: (line) => {
      out.push(line);
    },
    err: (line) => {
      err.push(line);
    },
  });
  expect(code, err.join('\n')).toBe(0);
  return new Map(
    out.map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]),
  );
}

/** A full sign-in by authorization code and PKCE; returns the ID token. */
async function signInToIdToken(options: {
  readonly port: number;
  readonly host: string;
  readonly origin: string;
  readonly email: string;
  readonly password: string;
}): Promise<string> {
  const browse = hostBrowser(options.port, options.host);
  const verifier = randomBytes(32).toString('base64url');
  const query = new URLSearchParams({
    response_type: 'code',
    client_id: CLIENT_ID,
    redirect_uri: REDIRECT_URI,
    scope: 'openid',
    state: 'sign-in-test',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
  });
  const started = await browse('GET', `/auth?${query}`);
  expect(started.status, started.body).toBe(303);
  const interaction = new URL(String(started.headers.location), options.origin);
  const form = await browse('GET', interaction.pathname);
  expect(form.status, form.body).toBe(200);
  const posted = await browse(
    'POST',
    interaction.pathname,
    { origin: options.origin, 'content-type': 'application/x-www-form-urlencoded' },
    new URLSearchParams({ email: options.email, password: options.password }).toString(),
  );
  expect(posted.status, posted.body).toBe(303);
  const back = await browse('GET', new URL(String(posted.headers.location)).pathname);
  expect(back.status, back.body).toBe(303);
  const code = new URL(String(back.headers.location)).searchParams.get('code');
  expect(code).toEqual(expect.any(String));
  const exchanged = await flowSend(
    options.port,
    'POST',
    '/token',
    { host: options.host, 'content-type': 'application/x-www-form-urlencoded' },
    new URLSearchParams({
      grant_type: 'authorization_code',
      code: code!,
      code_verifier: verifier,
      client_id: CLIENT_ID,
      redirect_uri: REDIRECT_URI,
    }).toString(),
  );
  expect(exchanged.status, exchanged.body).toBe(200);
  const idToken = (JSON.parse(exchanged.body) as Record<string, unknown>).id_token;
  expect(idToken).toEqual(expect.any(String));
  return idToken as string;
}

function claimsOf(jwt: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(jwt.split('.')[1] ?? '', 'base64url').toString('utf8')) as Record<
    string,
    unknown
  >;
}

interface SignedInLocal {
  readonly server: RunningServer;
  readonly port: number;
  readonly dataDir: string;
  readonly adminEnv: Env;
  readonly email: string;
  readonly sub: string;
  readonly idToken: string;
}

/** A local-dev server, a client and an account made by the admin command, and its ID token. */
async function signedInLocal(lines: string[] = []): Promise<SignedInLocal> {
  const dataDir = join(root, 'data');
  const adminEnv: Env = { MR_ACCOUNT_PROFILE: 'local-dev', MR_ACCOUNT_DATA_DIR: dataDir };
  const email = 'signed.in@example.com';
  await admin(adminEnv, ['set-client', CLIENT_ID, REDIRECT_URI]);
  const made = await admin(adminEnv, ['create-account', email]);
  const server = await start(localEnv(dataDir), lines);
  const port = portOf(server.url);
  const idToken = await signInToIdToken({
    port,
    host: LOCAL_HOST_HEADER,
    origin: 'http://localhost:4455',
    email,
    password: made.get('password')!,
  });
  const sub = made.get('sub')!;
  expect(claimsOf(idToken).sub).toBe(sub);
  return { server, port, dataDir, adminEnv, email, sub, idToken };
}

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolveListen) => {
    probe.listen(0, '127.0.0.1', () => {
      resolveListen();
    });
  });
  const { port } = probe.address() as AddressInfo;
  await new Promise<void>((resolveClose) => {
    probe.close(() => {
      resolveClose();
    });
  });
  return port;
}

function writeOwnerOnly(path: string, content: string): void {
  writeFileSync(path, content, { mode: 0o600 });
  chmodSync(path, 0o600);
}

// ---- the world ticket routes, served by startServer ----

const TICKET_NAME = 'dns:NAMEMARK-t4Wq8Ze1Lc.example:3000/NAMEMARK-0b7d2e91';
const WORLD_ID = createHash('sha256').update('acs14 server world').digest('hex');
const FORGED_ADDRESS = '203.0.113.66';
const PEER_ADDRESS = '127.0.0.1';
const LOCAL_IPV4_CHECK_HOST = 'ipv4.localhost:4455';
const LOCAL_IPV6_CHECK_HOST = 'ipv6.localhost:4455';
const HANDLE_SETTING = 'MR_ACCOUNT_HANDLE_KEY_FILE';

type HandleKey = ReturnType<typeof generateHandleKey>;

/** Writes a handle key file of one new key marked for `profile`, and returns that key. */
function writeHandleKeyFile(path: string, profile: string, mode = 0o600): HandleKey {
  const key = generateHandleKey();
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, JSON.stringify({ profile, keys: [key] }), { mode });
  chmodSync(path, mode);
  return key;
}

/** A valid production handle key file outside any data directory; returns its path. */
function productionHandleKeyFile(): string {
  const path = join(root, 'handle', HANDLE_KEY_FILE_NAME);
  writeHandleKeyFile(path, 'production');
  return path;
}

function postJson(
  port: number,
  path: string,
  body: unknown,
  extra: Record<string, string> = {},
): Promise<FlowReply> {
  return flowSend(
    port,
    'POST',
    path,
    { host: LOCAL_HOST_HEADER, 'content-type': 'application/json', ...extra },
    typeof body === 'string' ? body : JSON.stringify(body),
  );
}

function bodyOf(reply: FlowReply): Record<string, unknown> {
  return JSON.parse(reply.body) as Record<string, unknown>;
}

async function ticketFor(port: number, idToken: string, host = LOCAL_HOST_HEADER): Promise<string> {
  const reply = await postJson(
    port,
    '/ticket',
    { world: TICKET_NAME },
    { host, authorization: `Bearer ${idToken}` },
  );
  expect(reply.status, reply.body).toBe(200);
  const json = bodyOf(reply);
  expect(Object.keys(json)).toEqual(['ticket']);
  expect(json.ticket).toMatch(/^[A-Za-z0-9_-]{43}$/);
  return json.ticket as string;
}

function redeemTicket(
  port: number,
  ticket: string,
  extra: Record<string, string> = {},
): Promise<FlowReply> {
  return postJson(port, '/world/check', { ticket, names: [TICKET_NAME], world: WORLD_ID }, extra);
}

function checkHandleAt(
  port: number,
  handle: string,
  extra: Record<string, string> = {},
): Promise<FlowReply> {
  return postJson(port, '/world/check', { handle, world: WORLD_ID }, extra);
}

/** A redemption's answer: exactly handle, entitled, address and name. */
function redeemedIn(reply: FlowReply): Record<string, unknown> {
  expect(reply.status, reply.body).toBe(200);
  const json = bodyOf(reply);
  expect(Object.keys(json).sort()).toEqual(['address', 'entitled', 'handle', 'name']);
  expect(json.handle).toEqual(expect.any(String));
  return json;
}

async function startRefusal(env: Env, lines: string[]): Promise<unknown> {
  try {
    await start(env, lines);
  } catch (error) {
    return error;
  }
  return undefined;
}

/** Bytes of the database and any journal beside it. */
function databaseBytes(dataDir: string): Buffer {
  const files = readdirSync(dataDir).filter((name) => name.startsWith('account.sqlite'));
  expect(files).toContain('account.sqlite');
  return Buffer.concat(files.map((name) => readFileSync(join(dataDir, name))));
}

/** Writes a hosted-dev login key file, and no other file, into `dataDir`. */
function hostedLoginKeyFile(dataDir: string): void {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  writeOwnerOnly(
    join(dataDir, 'keys.json'),
    JSON.stringify({ profile: 'hosted-dev', keys: [generateSigningKey()] }),
  );
}

describe('the world ticket routes served by startServer', () => {
  test('on local-dev a real ID token gets a ticket a world redeems for handle, entitled, address and name, and the handle checks back acs-14.2', async () => {
    const local = await signedInLocal();
    const ticket = await ticketFor(local.port, local.idToken);
    const answer = redeemedIn(await redeemTicket(local.port, ticket));
    expect(answer).toMatchObject({ entitled: true, address: PEER_ADDRESS, name: TICKET_NAME });
    const checked = await checkHandleAt(local.port, String(answer.handle));
    expect(checked.status, checked.body).toBe(200);
    expect(bodyOf(checked)).toEqual({
      handle: answer.handle,
      entitled: true,
      address: PEER_ADDRESS,
    });
    const again = await redeemTicket(local.port, ticket);
    expect(again.status).toBe(403);
    expect(Object.keys(bodyOf(again))).toEqual(['error']);
  });

  test('the check is answered under the ipv4. and ipv6. names of the issuer, and /ticket is not acs-14.2', async () => {
    const local = await signedInLocal();
    const ticket = await ticketFor(local.port, local.idToken);
    const answer = redeemedIn(
      await redeemTicket(local.port, ticket, { host: LOCAL_IPV4_CHECK_HOST }),
    );
    const checked = await checkHandleAt(local.port, String(answer.handle), {
      host: LOCAL_IPV6_CHECK_HOST,
    });
    expect(checked.status, checked.body).toBe(200);
    expect(bodyOf(checked).handle).toBe(answer.handle);
    const misplaced = await postJson(
      local.port,
      '/ticket',
      { world: TICKET_NAME },
      { host: LOCAL_IPV4_CHECK_HOST, authorization: `Bearer ${local.idToken}` },
    );
    expect(misplaced.status).toBe(421);
    expect(misplaced.body).not.toContain('"ticket"');
  });

  test('a ticket is issued to an account that is not entitled, and its redemption answers entitled false with a handle acs-14.1', async () => {
    const local = await signedInLocal();
    await admin(local.adminEnv, ['set-entitlement', local.email, 'not-entitled']);
    const ticket = await ticketFor(local.port, local.idToken);
    const answer = redeemedIn(await redeemTicket(local.port, ticket));
    expect(answer.entitled).toBe(false);
    expect(answer.name).toBe(TICKET_NAME);
  });

  test('no ticket is issued without a valid ID token: none, or one changed after signing acs-14.1', async () => {
    const lines: string[] = [];
    const local = await signedInLocal(lines);
    const [header, payload, signature] = local.idToken.split('.');
    const signedClaims = JSON.parse(
      Buffer.from(payload ?? '', 'base64url').toString('utf8'),
    ) as Record<string, unknown>;
    const otherSub = Buffer.from(
      JSON.stringify({ ...signedClaims, sub: 'dev:00000000-0000-4000-8000-000000000000' }),
    ).toString('base64url');
    const refusals: ReadonlyArray<readonly [string, Record<string, string>]> = [
      ['no token', {}],
      ['a changed token', { authorization: `Bearer ${header}.${otherSub}.${signature}` }],
      ['a token under another scheme', { authorization: `Basic ${local.idToken}` }],
    ];
    for (const [name, extra] of refusals) {
      const reply = await postJson(local.port, '/ticket', { world: TICKET_NAME }, extra);
      expect(reply.status, name).toBe(401);
      expect(reply.headers['www-authenticate'], name).toBe('Bearer');
      expect(Object.keys(bodyOf(reply)), name).toEqual(['error']);
    }
    expect(lines).toHaveLength(1);
  });

  test('with no trusted proxy set a forged X-Forwarded-For is ignored: the address is the peer acs-14.2', async () => {
    const local = await signedInLocal();
    const forged = { 'x-forwarded-for': FORGED_ADDRESS };
    const ticket = await ticketFor(local.port, local.idToken);
    const answer = redeemedIn(await redeemTicket(local.port, ticket, forged));
    expect(answer.address).toBe(PEER_ADDRESS);
    const checked = await checkHandleAt(local.port, String(answer.handle), forged);
    expect(bodyOf(checked).address).toBe(PEER_ADDRESS);
  });

  test('the log gains one line with the sub per ticket issued and redeemed, none per handle check, and never a world, name, handle, ticket or address acs-14.8', async () => {
    const lines: string[] = [];
    const local = await signedInLocal(lines);
    expect(lines).toHaveLength(1);
    const forged = { 'x-forwarded-for': FORGED_ADDRESS };

    const ticket = await ticketFor(local.port, local.idToken);
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain(local.sub);
    const answer = redeemedIn(await redeemTicket(local.port, ticket, forged));
    expect(lines).toHaveLength(3);
    expect(lines[2]).toContain(local.sub);
    const handle = String(answer.handle);
    expect((await checkHandleAt(local.port, handle, forged)).status).toBe(200);
    expect((await checkHandleAt(local.port, `${handle}A`, forged)).status).toBe(200);

    const refused: ReadonlyArray<readonly [string, Promise<FlowReply>]> = [
      ['a ticket with no token', postJson(local.port, '/ticket', { world: TICKET_NAME })],
      ['a spent ticket', redeemTicket(local.port, ticket, forged)],
      [
        'a check with a member more',
        postJson(local.port, '/world/check', { handle, world: WORLD_ID, x: TICKET_NAME }),
      ],
    ];
    for (const [name, pending] of refused) {
      expect((await pending).status, name).not.toBe(200);
    }
    expect(lines).toHaveLength(3);

    const dot = handle.indexOf('.');
    const secrets = [
      ticket,
      handle,
      handle.slice(dot + 1),
      local.idToken,
      ...local.idToken.split('.'),
      WORLD_ID,
      WORLD_ID.slice(0, 16),
      FORGED_ADDRESS,
      PEER_ADDRESS,
    ];
    // The start line names the address the server listens on; every line after it is checked.
    for (const line of lines.slice(1)) {
      expect(line).not.toContain('NAMEMARK');
      for (const secret of secrets) expect(line).not.toContain(secret);
    }
  });

  test('the log keeps its one start line, gains one line with the sub and time for a ticket issued and none for a ticket request refused, and never a world or a token acs-14.8', async () => {
    const lines: string[] = [];
    const local = await signedInLocal(lines);
    expect(lines).toHaveLength(1);
    expect(START_LINE.exec(lines[0]!), lines[0]).not.toBeNull();

    const ticket = await ticketFor(local.port, local.idToken);
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain(local.sub);
    expect(lines[1]).toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/);

    const good = { authorization: `Bearer ${local.idToken}` };
    const named = { world: TICKET_NAME };
    const refusals: ReadonlyArray<readonly [string, number, () => Promise<FlowReply>]> = [
      ['no token', 401, () => postJson(local.port, '/ticket', named)],
      [
        'a wrong content type',
        415,
        () => postJson(local.port, '/ticket', named, { ...good, 'content-type': 'text/plain' }),
      ],
      [
        'a member more',
        400,
        () => postJson(local.port, '/ticket', { ...named, x: TICKET_NAME }, good),
      ],
      [
        'a world with a space',
        400,
        () => postJson(local.port, '/ticket', { world: `${TICKET_NAME} x` }, good),
      ],
      [
        'GET',
        405,
        () => flowSend(local.port, 'GET', '/ticket', { host: LOCAL_HOST_HEADER, ...good }),
      ],
      [
        'another Host',
        421,
        () => postJson(local.port, '/ticket', named, { ...good, host: 'example.com' }),
      ],
    ];
    for (const [name, status, send] of refusals) {
      expect((await send()).status, name).toBe(status);
    }
    expect(lines).toHaveLength(2);
    for (const line of lines) {
      expect(line).not.toContain('NAMEMARK');
      expect(line).not.toContain(ticket);
      expect(line).not.toContain(local.idToken);
      for (const part of local.idToken.split('.')) expect(line).not.toContain(part);
    }
  });

  test('a cleared entitlement is seen at the next check: the handle answers entitled true, and false after the admin command clears it acs-14.4', async () => {
    const local = await signedInLocal();
    const ticket = await ticketFor(local.port, local.idToken);
    const handle = String(redeemedIn(await redeemTicket(local.port, ticket)).handle);
    const entitled = await checkHandleAt(local.port, handle);
    expect(entitled.status, entitled.body).toBe(200);
    expect(bodyOf(entitled)).toEqual({ handle, entitled: true, address: PEER_ADDRESS });
    await admin(local.adminEnv, ['set-entitlement', local.email, 'not-entitled']);
    const cleared = await checkHandleAt(local.port, handle);
    expect(cleared.status, cleared.body).toBe(200);
    expect(bodyOf(cleared)).toEqual({ handle, entitled: false, address: PEER_ADDRESS });
  });

  test('the database file holds no ticket text, issued or spent acs-14.8', async () => {
    const local = await signedInLocal();
    const spent = await ticketFor(local.port, local.idToken);
    const kept = await ticketFor(local.port, local.idToken);
    redeemedIn(await redeemTicket(local.port, spent));
    const bytes = databaseBytes(local.dataDir);
    // The control: the live ticket's record reached the file.
    const keptId = createHash('sha256').update(kept).digest('base64url');
    expect(bytes.includes(Buffer.from(keptId))).toBe(true);
    expect(bytes.includes(Buffer.from(spent))).toBe(false);
    expect(bytes.includes(Buffer.from(kept))).toBe(false);
  });

  test('local-dev writes an owner-only handle key file beside the login key file, and a restart answers the same handle', async () => {
    const local = await signedInLocal();
    const handleFile = join(local.dataDir, HANDLE_KEY_FILE_NAME);
    expect(existsSync(handleFile)).toBe(true);
    const bytes = readFileSync(handleFile);
    const ticket = await ticketFor(local.port, local.idToken);
    const handle = String(redeemedIn(await redeemTicket(local.port, ticket)).handle);
    await local.server.close();

    const again = await start(localEnv(local.dataDir));
    const checked = await checkHandleAt(portOf(again.url), handle);
    expect(checked.status, checked.body).toBe(200);
    expect(bodyOf(checked)).toEqual({ handle, entitled: true, address: PEER_ADDRESS });
    expect(readFileSync(handleFile).equals(bytes)).toBe(true);
    if (POSIX) expect(statSync(handleFile).mode & 0o077).toBe(0);
  });

  test('local-dev with the login key file elsewhere writes its handle key file beside that file', async () => {
    const dataDir = join(root, 'data');
    const keyDir = join(root, 'elsewhere');
    const server = await start({
      ...localEnv(dataDir),
      MR_ACCOUNT_KEY_FILE: join(keyDir, 'keys.json'),
    });
    await publishedKeys(portOf(server.url));
    expect(existsSync(join(keyDir, HANDLE_KEY_FILE_NAME))).toBe(true);
    expect(existsSync(join(dataDir, HANDLE_KEY_FILE_NAME))).toBe(false);
  });
});

describe('the handle key file at start', () => {
  test('hosted-dev with its login key file and no handle key file is refused naming the setting, writing and listening on nothing', async () => {
    const dataDir = join(root, 'hosted');
    hostedLoginKeyFile(dataDir);
    const port = await freePort();
    const lines: string[] = [];
    const error = await startRefusal(
      {
        MR_ACCOUNT_PROFILE: 'hosted-dev',
        MR_ACCOUNT_DATA_DIR: dataDir,
        MR_ACCOUNT_PORT: String(port),
      },
      lines,
    );
    expect(error).toBeInstanceOf(ConfigError);
    expect((error as ConfigError).setting).toBe(HANDLE_SETTING);
    expect((error as ConfigError).message).toContain(HANDLE_SETTING);
    expect((error as ConfigError).message).not.toContain(LEFTOVER_NAME);
    expect(readdirSync(dataDir)).toEqual(['keys.json']);
    expect(lines).toEqual([]);
    expect(await connectOutcome(port)).toBe('refused');
  });

  test.each([
    ['group can read', 'hosted-dev', 0o640],
    ['others can read', 'hosted-dev', 0o604],
    ['marked local-dev', 'local-dev', 0o600],
    ['marked production', 'production', 0o600],
  ] as ReadonlyArray<
    readonly [string, string, number]
  >)('hosted-dev refuses a handle key file that %s, naming the setting and no part of its key', async (_name, profile, mode) => {
    if (!POSIX && mode !== 0o600) return;
    const dataDir = join(root, 'hosted');
    hostedLoginKeyFile(dataDir);
    const key = writeHandleKeyFile(join(dataDir, HANDLE_KEY_FILE_NAME), profile, mode);
    const lines: string[] = [];
    const error = await startRefusal(
      { MR_ACCOUNT_PROFILE: 'hosted-dev', MR_ACCOUNT_DATA_DIR: dataDir, MR_ACCOUNT_PORT: '0' },
      lines,
    );
    expect(error).toBeInstanceOf(ConfigError);
    expect((error as ConfigError).setting).toBe(HANDLE_SETTING);
    expect((error as ConfigError).message).not.toContain(key.k);
    expect((error as ConfigError).message).not.toContain(key.k.slice(0, 16));
    expect(lines).toEqual([]);
  });

  test("hosted-dev with MR_ACCOUNT_HANDLE_KEY_FILE elsewhere starts, leaves that file as it is, and seals under that file's key", async () => {
    const { createHandleCodec } = await import('./worldHandle.ts');
    const dataDir = join(root, 'hosted');
    hostedLoginKeyFile(dataDir);
    const handleFile = join(root, 'handle-elsewhere', 'hosted-handle.json');
    const key = writeHandleKeyFile(handleFile, 'hosted-dev');
    const bytes = readFileSync(handleFile);
    const env: Env = {
      MR_ACCOUNT_PROFILE: 'hosted-dev',
      MR_ACCOUNT_DATA_DIR: dataDir,
      MR_ACCOUNT_HANDLE_KEY_FILE: handleFile,
    };
    const email = 'hosted.ticket@example.com';
    await admin(env, ['set-client', CLIENT_ID, REDIRECT_URI]);
    const made = await admin(env, ['create-account', email]);
    const server = await start({ ...env, MR_ACCOUNT_PORT: '0' });
    const port = portOf(server.url);
    const idToken = await signInToIdToken({
      port,
      host: HOSTED_HOST_HEADER,
      origin: HOSTED_DEV_ISSUER,
      email,
      password: made.get('password')!,
    });
    const ticket = await ticketFor(port, idToken, HOSTED_HOST_HEADER);
    const answer = redeemedIn(
      await redeemTicket(port, ticket, { host: `ipv4.${HOSTED_HOST_HEADER}` }),
    );
    expect(answer.entitled).toBe(true);
    expect(createHandleCodec({ keys: [key] }).open(String(answer.handle))).toEqual({
      account: made.get('sub'),
      world: WORLD_ID,
    });
    expect(readFileSync(handleFile).equals(bytes)).toBe(true);
    expect(readdirSync(dataDir)).not.toContain(HANDLE_KEY_FILE_NAME);
  });

  function productionEnv(dataDir: string, port: number, extra: Env = {}): Env {
    return {
      MR_ACCOUNT_PROFILE: 'production',
      MR_ACCOUNT_ISSUER: 'https://accounts.example.com',
      MR_ACCOUNT_DATA_DIR: dataDir,
      MR_ACCOUNT_PORT: String(port),
      ...extra,
    };
  }

  interface ProductionRefusal {
    readonly name: string;
    /** The handle key setting to start with; `written` collects the key text of any file made. */
    readonly setting: (written: string[]) => Env;
    readonly posixOnly?: boolean;
  }

  const PRODUCTION_REFUSALS: readonly ProductionRefusal[] = [
    { name: 'unset', setting: () => ({}) },
    { name: 'empty', setting: () => ({ [HANDLE_SETTING]: '' }) },
    {
      name: 'naming a path with no file',
      setting: () => ({ [HANDLE_SETTING]: join(root, 'absent', 'handle-keys.json') }),
    },
    {
      name: 'a relative path',
      setting: () => ({ [HANDLE_SETTING]: 'HANDLEPATHMARK/handle-keys.json' }),
    },
    {
      name: 'a path through ..',
      setting: () => ({ [HANDLE_SETTING]: `${root}/x/../HANDLEPATHMARK.json` }),
    },
    {
      name: 'naming a file marked hosted-dev',
      setting: (written) => {
        const path = join(root, 'handle', 'handle-keys.json');
        written.push(writeHandleKeyFile(path, 'hosted-dev').k);
        return { [HANDLE_SETTING]: path };
      },
    },
    {
      name: 'naming a production file that group can read',
      setting: (written) => {
        const path = join(root, 'handle', 'handle-keys.json');
        written.push(writeHandleKeyFile(path, 'production', 0o640).k);
        return { [HANDLE_SETTING]: path };
      },
      posixOnly: true,
    },
  ];

  test.each(
    PRODUCTION_REFUSALS,
  )('production with the handle key setting $name is refused naming it and never its value, writing and listening on nothing acs-14.9', async ({
    setting,
    posixOnly = false,
  }) => {
    if (posixOnly && !POSIX) return;
    const dataDir = join(root, 'data');
    const port = await freePort();
    const written: string[] = [];
    const lines: string[] = [];
    const error = await startRefusal(productionEnv(dataDir, port, setting(written)), lines);
    expect(error).toBeInstanceOf(ConfigError);
    expect((error as ConfigError).setting).toBe(HANDLE_SETTING);
    const message = (error as ConfigError).message;
    expect(message).toContain(HANDLE_SETTING);
    expect(message).not.toContain('HANDLEPATHMARK');
    for (const k of written) {
      expect(message).not.toContain(k);
      expect(message).not.toContain(k.slice(0, 16));
    }
    expect(existsSync(dataDir)).toBe(false);
    expect(existsSync(join(root, 'absent'))).toBe(false);
    expect(lines).toEqual([]);
    expect(await connectOutcome(port)).toBe('refused');
  });

  test('production with a valid handle key file goes on to the refusal of the profile, since this build holds no external signer acs-14.9', async () => {
    const dataDir = join(root, 'data');
    const handleFile = productionHandleKeyFile();
    const bytes = readFileSync(handleFile);
    const lines: string[] = [];
    const error = await startRefusal(
      productionEnv(dataDir, 0, { [HANDLE_SETTING]: handleFile }),
      lines,
    );
    expect(error).toBeInstanceOf(ConfigError);
    expect((error as ConfigError).setting).toBe('MR_ACCOUNT_PROFILE');
    expect(readFileSync(handleFile).equals(bytes)).toBe(true);
    expect(existsSync(dataDir)).toBe(false);
    expect(lines).toEqual([]);
  });

  test('the entry file refuses a production env with no handle key setting: it exits 1 and names the setting on stderr acs-14.9', async () => {
    const dataDir = join(root, 'data');
    const proc = track(
      process.execPath,
      ['src/server.ts'],
      ACCOUNT_SERVICE_DIR,
      childEnv({
        MR_ACCOUNT_PROFILE: 'production',
        MR_ACCOUNT_ISSUER: 'https://accounts.example.com',
        MR_ACCOUNT_DATA_DIR: dataDir,
        MR_ACCOUNT_PORT: '0',
      }),
      false,
    );
    const result = await proc.exit;
    expect(result.error).toBeUndefined();
    expect(result.code, proc.output.stderr).toBe(1);
    expect(proc.output.stderr).toContain(HANDLE_SETTING);
    expect(proc.output.stdout).not.toContain('listening=');
    expect(existsSync(dataDir)).toBe(false);
  });
});

describe('a local-dev start whose handle key path is unusable', () => {
  test('a symbolic link at the handle key path that points at nothing refuses the start, naming the setting, writing and listening on nothing', async () => {
    if (!POSIX) return;
    const dataDir = join(root, 'data');
    mkdirSync(dataDir, { mode: 0o700 });
    const target = join(dataDir, 'nowhere.json');
    const link = join(dataDir, HANDLE_KEY_FILE_NAME);
    symlinkSync(target, link);
    const port = await freePort();
    const lines: string[] = [];
    const error = await startRefusal(
      { ...localEnv(dataDir), MR_ACCOUNT_PORT: String(port) },
      lines,
    );
    expect(error).toBeInstanceOf(ConfigError);
    expect((error as ConfigError).setting).toBe(HANDLE_SETTING);
    expect((error as ConfigError).message).toContain(HANDLE_SETTING);
    expect(readdirSync(dataDir)).toEqual([HANDLE_KEY_FILE_NAME]);
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(existsSync(target)).toBe(false);
    expect(lines).toEqual([]);
    expect(await connectOutcome(port)).toBe('refused');
  });

  test('MR_ACCOUNT_HANDLE_KEY_FILE naming the default login key file refuses the start, naming the setting, writing and listening on nothing', async () => {
    const dataDir = join(root, 'data');
    mkdirSync(dataDir, { mode: 0o700 });
    const port = await freePort();
    const lines: string[] = [];
    const error = await startRefusal(
      {
        ...localEnv(dataDir),
        MR_ACCOUNT_PORT: String(port),
        [HANDLE_SETTING]: join(dataDir, 'keys.json'),
      },
      lines,
    );
    expect(error).toBeInstanceOf(ConfigError);
    expect((error as ConfigError).setting).toBe(HANDLE_SETTING);
    expect(readdirSync(dataDir)).toEqual([]);
    expect(lines).toEqual([]);
    expect(await connectOutcome(port)).toBe('refused');
  });

  test('MR_ACCOUNT_HANDLE_KEY_FILE naming a set login key file refuses the start and creates neither directory', async () => {
    const dataDir = join(root, 'data');
    const keyFile = join(root, 'keys-elsewhere', 'keys.json');
    const port = await freePort();
    const lines: string[] = [];
    const error = await startRefusal(
      {
        ...localEnv(dataDir),
        MR_ACCOUNT_PORT: String(port),
        MR_ACCOUNT_KEY_FILE: keyFile,
        [HANDLE_SETTING]: keyFile,
      },
      lines,
    );
    expect(error).toBeInstanceOf(ConfigError);
    expect((error as ConfigError).setting).toBe(HANDLE_SETTING);
    expect(existsSync(dataDir)).toBe(false);
    expect(existsSync(dirname(keyFile))).toBe(false);
    expect(lines).toEqual([]);
    expect(await connectOutcome(port)).toBe('refused');
  });
});

// ---- a path the service does not serve, and a file it does not use ----

/** A path the service has never served, as long as `/attest`. */
const NEVER_SERVED_PATH = '/absent';
const LEFTOVER_NAME = 'attestation-keys.json';
const DATABASE_NAME = 'account.sqlite';
const ATTEST_BODY = JSON.stringify({ world: WORLD, nonce: NONCE });

const DEV_ORIGINS = {
  'local-dev': 'http://localhost:4455',
  'hosted-dev': HOSTED_DEV_ISSUER,
} as const;
type DevProfile = keyof typeof DEV_ORIGINS;
const DEV_PROFILE_NAMES: readonly DevProfile[] = ['local-dev', 'hosted-dev'];

/**
 * Sends one request to the control path and the same one to `/attest`, and expects the two
 * answers to be equal: status, every header but `date`, and body. Returns the one to `/attest`.
 */
async function sameAsNeverServed(
  send: (path: string) => Promise<FlowReply>,
  name = '',
): Promise<FlowReply> {
  const described = (reply: FlowReply) => ({
    status: reply.status,
    headers: describingHeaders(reply),
    body: reply.body,
  });
  const control = await send(NEVER_SERVED_PATH);
  const reply = await send('/attest');
  expect(described(reply), name).toEqual(described(control));
  return reply;
}

/** The service's answer to a path it does not serve, with no header that opens it to a page. */
function expectNotServed(reply: FlowReply, name = ''): void {
  expect(reply.status, name).toBe(404);
  expect(reply.headers['content-type'], name).toBe('text/plain; charset=utf-8');
  expect(reply.body, name).toBe('Not Found');
  expect(
    Object.keys(reply.headers).filter((header) => header.startsWith('access-control-')),
    name,
  ).toEqual([]);
}

/** A POST whose body goes in chunks, with no Content-Length. */
function postInChunks(port: number, path: string, chunks: readonly string[]): Promise<FlowReply> {
  return new Promise((resolveReply, reject) => {
    const req = request(
      {
        host: '127.0.0.1',
        port,
        path,
        method: 'POST',
        headers: {
          host: LOCAL_HOST_HEADER,
          'content-type': 'application/json',
          'transfer-encoding': 'chunked',
        },
        agent: false,
      },
      (res) => {
        const received: Buffer[] = [];
        res.on('data', (chunk: Buffer) => {
          received.push(chunk);
        });
        res.on('end', () => {
          resolveReply({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(received).toString('utf8'),
          });
        });
        res.on('error', reject);
      },
    );
    req.on('error', reject);
    for (const chunk of chunks) req.write(chunk);
    req.end();
  });
}

/** Writes a login key file and a handle key file for `profile` into `dir`; returns the login key. */
function devKeyFiles(dir: string, profile: DevProfile): ReturnType<typeof generateSigningKey> {
  const key = generateSigningKey();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeOwnerOnly(join(dir, 'keys.json'), JSON.stringify({ profile, keys: [key] }));
  writeHandleKeyFile(join(dir, HANDLE_KEY_FILE_NAME), profile);
  return key;
}

/** The text of a well-formed key file of one new Ed25519 key. */
function ed25519KeyFile(profile: string, kid = 'leftover-key'): string {
  const jwk = generateKeyPairSync('ed25519').privateKey.export({ format: 'jwk' });
  return JSON.stringify({ profile, keys: [{ ...jwk, alg: 'Ed25519', use: 'sig', kid }] });
}

/** What is at `path`, links not followed: its kind, identity, mode and content. */
function entryAt(path: string): Record<string, unknown> {
  const stat = lstatSync(path);
  const mode = stat.mode & 0o777;
  const entry = { mode, ino: stat.ino, mtimeMs: stat.mtimeMs };
  if (stat.isSymbolicLink()) return { ...entry, kind: 'link', target: readlinkSync(path) };
  if (stat.isDirectory()) {
    const held = readdirSync(path)
      .sort()
      .map((name) => [name, entryAt(join(path, name))]);
    return { ...entry, kind: 'directory', held };
  }
  if (!stat.isFile()) return { ...entry, kind: stat.isFIFO() ? 'fifo' : 'other' };
  // A file of mode 0000 is opened up for the read alone.
  if (mode === 0) chmodSync(path, 0o600);
  const sha256 = createHash('sha256').update(readFileSync(path)).digest('hex');
  if (mode === 0) chmodSync(path, 0);
  return { ...entry, kind: 'file', size: stat.size, sha256 };
}

async function expectDiscovery(port: number, profile: DevProfile): Promise<void> {
  const origin = DEV_ORIGINS[profile];
  const discovery = await getJson(port, '/.well-known/openid-configuration', new URL(origin).host);
  expect(discovery.status).toBe(200);
  expect(discovery.json.issuer).toBe(origin);
}

/**
 * A client and an account made by the admin command, a server on `dataDir`, a sign-in, a ticket
 * and its two checks. Returns the server, still running.
 */
async function signInAndJoin(dataDir: string, profile: DevProfile): Promise<RunningServer> {
  const env: Env = { MR_ACCOUNT_PROFILE: profile, MR_ACCOUNT_DATA_DIR: dataDir };
  const origin = DEV_ORIGINS[profile];
  const { host } = new URL(origin);
  const email = 'joins@example.com';
  await admin(env, ['set-client', CLIENT_ID, REDIRECT_URI]);
  const made = await admin(env, ['create-account', email]);
  const server = await start({ ...env, MR_ACCOUNT_PORT: '0' });
  const port = portOf(server.url);
  const idToken = await signInToIdToken({
    port,
    host,
    origin,
    email,
    password: made.get('password')!,
  });
  const ticket = await ticketFor(port, idToken, host);
  const answer = redeemedIn(await redeemTicket(port, ticket, { host }));
  expect(answer).toMatchObject({ entitled: true, address: PEER_ADDRESS, name: TICKET_NAME });
  const { handle } = answer;
  const checked = await checkHandleAt(port, String(handle), { host });
  expect(checked.status, checked.body).toBe(200);
  expect(bodyOf(checked)).toEqual({ handle, entitled: true, address: PEER_ADDRESS });
  return server;
}

describe('POST /attest is answered as a path the service does not serve', () => {
  test.each([
    ['POST', ATTEST_BODY],
    ['GET', undefined],
    ['OPTIONS', undefined],
    ['PUT', ATTEST_BODY],
    ['DELETE', undefined],
    ['PATCH', ATTEST_BODY],
  ] as ReadonlyArray<
    readonly [string, string | undefined]
  >)('%s /attest gets the 404 of a path never served acs-15.1', async (method, body) => {
    const port = portOf((await start(localEnv(join(root, 'data')))).url);
    const reply = await sameAsNeverServed((path) =>
      flowSend(
        port,
        method,
        path,
        { host: LOCAL_HOST_HEADER, 'content-type': 'application/json' },
        body,
      ),
    );
    expectNotServed(reply);
  });

  test('HEAD /attest gets the bodiless 404 of a path never served acs-15.1', async () => {
    const port = portOf((await start(localEnv(join(root, 'data')))).url);
    const reply = await sameAsNeverServed((path) =>
      flowSend(port, 'HEAD', path, { host: LOCAL_HOST_HEADER }),
    );
    expect(reply.status).toBe(404);
    expect(reply.body).toBe('');
  });

  test("an entitled account's real ID token with a world and a nonce gets that 404, and nothing is logged or written acs-15.1", async () => {
    const lines: string[] = [];
    const local = await signedInLocal(lines);
    // The name, mode, time and bytes of every file there, the database's included.
    const before = entryAt(local.dataDir);
    const reply = await sameAsNeverServed((path) =>
      postJson(local.port, path, ATTEST_BODY, { authorization: `Bearer ${local.idToken}` }),
    );
    expectNotServed(reply);
    expect(reply.body).not.toContain('attestation');
    expect(lines).toHaveLength(1);
    expect(entryAt(local.dataDir)).toEqual(before);
    // The control: the same token is good for a ticket.
    await ticketFor(local.port, local.idToken);
  });

  test('a CORS preflight of /attest gets that 404 and no access-control header acs-15.1', async () => {
    const port = portOf((await start(localEnv(join(root, 'data')))).url);
    const reply = await sameAsNeverServed((path) =>
      flowSend(port, 'OPTIONS', path, {
        host: LOCAL_HOST_HEADER,
        origin: 'https://example.com',
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'authorization, content-type',
      }),
    );
    expectNotServed(reply);
  });

  test('a body of over 1024 bytes sent to /attest gets that 404 acs-15.1', async () => {
    const port = portOf((await start(localEnv(join(root, 'data')))).url);
    const body = JSON.stringify({ world: WORLD, nonce: 'n'.repeat(1025) });
    expectNotServed(await sameAsNeverServed((path) => postJson(port, path, body)));
  });

  test('a body sent to /attest in chunks with no Content-Length gets that 404 acs-15.1', async () => {
    const port = portOf((await start(localEnv(join(root, 'data')))).url);
    const chunks = [ATTEST_BODY.slice(0, 10), ATTEST_BODY.slice(10)];
    expectNotServed(await sameAsNeverServed((path) => postInChunks(port, path, chunks)));
  });

  test.each([
    '?x=1',
    '/',
  ])('/attest%s gets the 404 of a path never served with the same ending acs-15.1', async (ending) => {
    const port = portOf((await start(localEnv(join(root, 'data')))).url);
    expectNotServed(
      await sameAsNeverServed((path) => postJson(port, `${path}${ending}`, ATTEST_BODY)),
    );
  });

  test("under another Host and under the issuer's ipv4. and ipv6. names /attest gets the 421 of a path never served there, a real ID token or not acs-15.1", async () => {
    const local = await signedInLocal();
    const authorization = `Bearer ${local.idToken}`;
    for (const host of [
      'example.com',
      'evil.example',
      LOCAL_IPV4_CHECK_HOST,
      LOCAL_IPV6_CHECK_HOST,
    ]) {
      const replies = [
        await sameAsNeverServed(
          (path) => postJson(local.port, path, ATTEST_BODY, { host, authorization }),
          `POST ${host}`,
        ),
        await sameAsNeverServed(
          (path) => postJson(local.port, path, ATTEST_BODY, { host }),
          `POST with no token ${host}`,
        ),
        await sameAsNeverServed(
          (path) => flowSend(local.port, 'OPTIONS', path, { host }),
          `OPTIONS ${host}`,
        ),
      ];
      for (const reply of replies) {
        expect(reply.status, host).toBe(421);
        expect(reply.body, host).toBe('this server answers only as http://localhost:4455\n');
      }
    }
  });

  test('on hosted-dev /attest gets the answer of a path never served, 404 under the hosted host and 421 under its ipv4. and ipv6. names, a real ID token or not acs-15.1', async () => {
    const dataDir = join(root, 'hosted');
    devKeyFiles(dataDir, 'hosted-dev');
    const env: Env = { MR_ACCOUNT_PROFILE: 'hosted-dev', MR_ACCOUNT_DATA_DIR: dataDir };
    const email = 'hosted.attest@example.com';
    await admin(env, ['set-client', CLIENT_ID, REDIRECT_URI]);
    const made = await admin(env, ['create-account', email]);
    const lines: string[] = [];
    const server = await start({ ...env, MR_ACCOUNT_PORT: '0' }, lines);
    const port = portOf(server.url);
    const host = HOSTED_HOST_HEADER;
    const idToken = await signInToIdToken({
      port,
      host,
      origin: HOSTED_DEV_ISSUER,
      email,
      password: made.get('password')!,
    });
    const signedIn = { authorization: `Bearer ${idToken}` };

    const cases: ReadonlyArray<readonly [string, string, Record<string, string>]> = [
      ['POST', 'POST', {}],
      ['POST with a token', 'POST', signedIn],
      ['GET', 'GET', {}],
      ['GET with a token', 'GET', signedIn],
      ['OPTIONS', 'OPTIONS', {}],
      ['HEAD', 'HEAD', {}],
    ];
    const compared = (at: string, name: string, method: string, extra: Record<string, string>) =>
      sameAsNeverServed(
        (path) =>
          method === 'POST'
            ? postJson(port, path, ATTEST_BODY, { host: at, ...extra })
            : flowSend(port, method, path, { host: at, ...extra }),
        `${name} ${at}`,
      );
    for (const [name, method, extra] of cases) {
      const reply = await compared(host, name, method, extra);
      if (method === 'HEAD') {
        expect(reply.status, name).toBe(404);
        expect(reply.body, name).toBe('');
      } else {
        expectNotServed(reply, name);
      }
    }
    for (const at of [`ipv4.${host}`, `ipv6.${host}`]) {
      for (const [name, method, extra] of cases) {
        const reply = await compared(at, name, method, extra);
        expect(reply.status, `${name} ${at}`).toBe(421);
      }
    }
    expect(lines).toHaveLength(1);
    // The control: the same token is good for a ticket.
    await ticketFor(port, idToken, host);
  });
});

describe('the service starts without an attestation key and leaves a leftover file alone', () => {
  test('hosted-dev with its login and handle key files alone starts, serves discovery and the login key, and makes no other key file acs-15.2', async () => {
    const dataDir = join(root, 'hosted');
    const key = devKeyFiles(dataDir, 'hosted-dev');
    const lines: string[] = [];
    const server = await start(
      { MR_ACCOUNT_PROFILE: 'hosted-dev', MR_ACCOUNT_DATA_DIR: dataDir, MR_ACCOUNT_PORT: '0' },
      lines,
    );
    const port = portOf(server.url);
    await expectDiscovery(port, 'hosted-dev');
    expect(await publishedKeys(port, HOSTED_HOST_HEADER)).toEqual([
      { kid: key.kid, x: key.x, y: key.y },
    ]);
    expect(lines).toHaveLength(1);
    expect(START_LINE.exec(lines[0] ?? '')?.[4]).toBe(key.kid);
    await server.close();
    expect(readdirSync(dataDir).sort()).toEqual([DATABASE_NAME, HANDLE_KEY_FILE_NAME, 'keys.json']);
  });

  test('hosted-dev with MR_ACCOUNT_KEY_FILE naming a login key file called attestation-keys.json starts, publishes exactly its key and leaves the file as it is acs-15.2', async () => {
    const dataDir = join(root, 'hosted');
    const keyDir = join(root, 'keys');
    const keyFile = join(keyDir, LEFTOVER_NAME);
    const key = generateSigningKey();
    mkdirSync(keyDir, { mode: 0o700 });
    writeOwnerOnly(keyFile, JSON.stringify({ profile: 'hosted-dev', keys: [key] }));
    writeHandleKeyFile(join(keyDir, HANDLE_KEY_FILE_NAME), 'hosted-dev');
    const before = entryAt(keyFile);
    const server = await start({
      MR_ACCOUNT_PROFILE: 'hosted-dev',
      MR_ACCOUNT_DATA_DIR: dataDir,
      MR_ACCOUNT_KEY_FILE: keyFile,
      MR_ACCOUNT_PORT: '0',
    });
    expect(await publishedKeys(portOf(server.url), HOSTED_HOST_HEADER)).toEqual([
      { kid: key.kid, x: key.x, y: key.y },
    ]);
    await server.close();
    expect(entryAt(keyFile)).toEqual(before);
  });

  test('hosted-dev with its handle key setting naming a handle key file called attestation-keys.json starts and leaves the file as it is acs-15.2', async () => {
    const dataDir = join(root, 'hosted');
    hostedLoginKeyFile(dataDir);
    const handleFile = join(root, 'handle', LEFTOVER_NAME);
    writeHandleKeyFile(handleFile, 'hosted-dev');
    const before = entryAt(handleFile);
    const server = await start({
      MR_ACCOUNT_PROFILE: 'hosted-dev',
      MR_ACCOUNT_DATA_DIR: dataDir,
      [HANDLE_SETTING]: handleFile,
      MR_ACCOUNT_PORT: '0',
    });
    await expectDiscovery(portOf(server.url), 'hosted-dev');
    await server.close();
    expect(entryAt(handleFile)).toEqual(before);
  });

  test('hosted-dev refused for its handle key file creates no data directory and writes nothing beside the login key file acs-15.2', async () => {
    const dataDir = join(root, 'not-yet', 'data');
    const keyDir = join(root, 'keys');
    mkdirSync(keyDir, { mode: 0o700 });
    const keyFile = join(keyDir, 'login.json');
    writeOwnerOnly(
      keyFile,
      JSON.stringify({ profile: 'hosted-dev', keys: [generateSigningKey()] }),
    );
    const lines: string[] = [];
    const error = await startRefusal(
      {
        MR_ACCOUNT_PROFILE: 'hosted-dev',
        MR_ACCOUNT_DATA_DIR: dataDir,
        MR_ACCOUNT_KEY_FILE: keyFile,
        MR_ACCOUNT_PORT: '0',
      },
      lines,
    );
    expect(error).toBeInstanceOf(ConfigError);
    expect((error as ConfigError).setting).toBe(HANDLE_SETTING);
    expect(existsSync(dataDir)).toBe(false);
    expect(existsSync(join(root, 'not-yet'))).toBe(false);
    expect(readdirSync(keyDir)).toEqual(['login.json']);
    expect(lines).toEqual([]);
  });

  // A start that blocks reading a FIFO freezes the thread, so the runner's timeout could never fire.
  // A writer that opens the FIFO every 2 seconds lets such a read end, and leaves a mark when it
  // found a reader: the row fails instead of hanging. With no reader the writer waits in its open,
  // and the cleanup of the tracked processes ends it.
  const FIFO_WRITER = 'while sleep 2; do { : > "$2"; printf x; } > "$1"; done';
  const fifoReadMark = (): string => join(root, 'fifo-was-read');

  interface Leftover {
    readonly name: string;
    readonly posixOnly?: boolean;
    /** Whether the row signs in and joins a world too. */
    readonly joins?: boolean;
    /** Puts the entry at `path`, beside the two key files of `profile`. */
    readonly put: (path: string, profile: DevProfile, loginKid: string) => void;
  }

  const LEFTOVERS: readonly Leftover[] = [
    {
      name: 'a well-formed file',
      joins: true,
      put: (path, profile) => writeOwnerOnly(path, ed25519KeyFile(profile)),
    },
    {
      name: 'a file that is not JSON',
      joins: true,
      put: (path) => writeOwnerOnly(path, 'not JSON'),
    },
    { name: 'an empty file', put: (path) => writeOwnerOnly(path, '') },
    {
      name: 'a file marked for another profile',
      put: (path, profile) =>
        writeOwnerOnly(path, ed25519KeyFile(profile === 'local-dev' ? 'hosted-dev' : 'local-dev')),
    },
    {
      name: 'a file of 65537 bytes',
      put: (path, profile) => writeOwnerOnly(path, ed25519KeyFile(profile).padEnd(65_537)),
    },
    {
      name: 'a file whose key has the kid of the login key',
      put: (path, profile, loginKid) => writeOwnerOnly(path, ed25519KeyFile(profile, loginKid)),
    },
    {
      name: 'a file of mode 0644',
      posixOnly: true,
      put: (path, profile) => {
        writeOwnerOnly(path, ed25519KeyFile(profile));
        chmodSync(path, 0o644);
      },
    },
    {
      name: 'a file of mode 0000',
      posixOnly: true,
      put: (path, profile) => {
        writeOwnerOnly(path, ed25519KeyFile(profile));
        chmodSync(path, 0);
      },
    },
    { name: 'an empty directory', joins: true, put: (path) => mkdirSync(path, { mode: 0o700 }) },
    {
      name: 'a directory with a file in it',
      put: (path, profile) => {
        mkdirSync(path, { mode: 0o700 });
        writeOwnerOnly(join(path, 'held.json'), ed25519KeyFile(profile));
      },
    },
    {
      name: 'a symbolic link that points at nothing',
      posixOnly: true,
      joins: true,
      put: (path) => symlinkSync(join(dirname(path), 'nowhere.json'), path),
    },
    {
      name: 'a symbolic link to the login key file',
      posixOnly: true,
      put: (path) => symlinkSync(join(dirname(path), 'keys.json'), path),
    },
    {
      name: 'a symbolic link to the handle key file',
      posixOnly: true,
      put: (path) => symlinkSync(join(dirname(path), HANDLE_KEY_FILE_NAME), path),
    },
    {
      name: 'a FIFO',
      posixOnly: true,
      put: (path) => {
        execFileSync('mkfifo', [path]);
        track('sh', ['-c', FIFO_WRITER, 'sh', path, fifoReadMark()], root, childEnv({}), true);
      },
    },
  ];

  test.each(
    DEV_PROFILE_NAMES.flatMap((profile) => LEFTOVERS.map((leftover) => ({ profile, ...leftover }))),
  )('on $profile $name at attestation-keys.json does not stop the start, and is left as it is acs-15.2', async ({
    profile,
    put,
    posixOnly = false,
    joins = false,
  }) => {
    if (posixOnly && !POSIX) return;
    const dir = join(root, 'data');
    const key = devKeyFiles(dir, profile);
    put(join(dir, LEFTOVER_NAME), profile, key.kid);
    const held = [LEFTOVER_NAME, HANDLE_KEY_FILE_NAME, 'keys.json'];
    const before = held.map((name) => entryAt(join(dir, name)));
    const server = joins
      ? await signInAndJoin(dir, profile)
      : await start({
          MR_ACCOUNT_PROFILE: profile,
          MR_ACCOUNT_DATA_DIR: dir,
          MR_ACCOUNT_PORT: '0',
        });
    await expectDiscovery(portOf(server.url), profile);
    await server.close();
    expect(existsSync(fifoReadMark())).toBe(false);
    expect(held.map((name) => entryAt(join(dir, name)))).toEqual(before);
    expect(readdirSync(dir).sort()).toEqual([DATABASE_NAME, ...held].sort());
  });

  test.each(
    DEV_PROFILE_NAMES,
  )('on %s with MR_ACCOUNT_KEY_FILE in another directory, a leftover file there and one in the data directory are both left as they are acs-15.2', async (profile) => {
    const dataDir = join(root, 'data');
    const keyDir = join(root, 'keys');
    devKeyFiles(keyDir, profile);
    mkdirSync(dataDir, { mode: 0o700 });
    const leftovers = [join(dataDir, LEFTOVER_NAME), join(keyDir, LEFTOVER_NAME)];
    for (const path of leftovers) writeOwnerOnly(path, ed25519KeyFile(profile));
    const before = leftovers.map(entryAt);
    const server = await start({
      MR_ACCOUNT_PROFILE: profile,
      MR_ACCOUNT_DATA_DIR: dataDir,
      MR_ACCOUNT_KEY_FILE: join(keyDir, 'keys.json'),
      MR_ACCOUNT_PORT: '0',
    });
    await expectDiscovery(portOf(server.url), profile);
    await server.close();
    expect(leftovers.map(entryAt)).toEqual(before);
    expect(readdirSync(dataDir).sort()).toEqual([DATABASE_NAME, LEFTOVER_NAME]);
    expect(readdirSync(keyDir).sort()).toEqual([LEFTOVER_NAME, HANDLE_KEY_FILE_NAME, 'keys.json']);
  });

  test('hosted-dev with a leftover attestation-keys.json and no handle key file is refused naming MR_ACCOUNT_HANDLE_KEY_FILE, and the file is left as it is acs-15.2', async () => {
    const dataDir = join(root, 'hosted');
    hostedLoginKeyFile(dataDir);
    const leftover = join(dataDir, LEFTOVER_NAME);
    writeOwnerOnly(leftover, ed25519KeyFile('hosted-dev'));
    const before = entryAt(leftover);
    const lines: string[] = [];
    const error = await startRefusal(
      { MR_ACCOUNT_PROFILE: 'hosted-dev', MR_ACCOUNT_DATA_DIR: dataDir, MR_ACCOUNT_PORT: '0' },
      lines,
    );
    expect(error).toBeInstanceOf(ConfigError);
    expect((error as ConfigError).setting).toBe('MR_ACCOUNT_HANDLE_KEY_FILE');
    expect(entryAt(leftover)).toEqual(before);
    expect(readdirSync(dataDir).sort()).toEqual([LEFTOVER_NAME, 'keys.json']);
    expect(lines).toEqual([]);
  });

  test('production with a leftover attestation-keys.json beside its handle key file is refused exactly as without it, writing nothing acs-15.2', async () => {
    const dataDir = join(root, 'data');
    const handleFile = productionHandleKeyFile();
    const env: Env = {
      MR_ACCOUNT_PROFILE: 'production',
      MR_ACCOUNT_ISSUER: 'https://accounts.example.com',
      MR_ACCOUNT_DATA_DIR: dataDir,
      [HANDLE_SETTING]: handleFile,
      MR_ACCOUNT_PORT: '0',
    };
    const lines: string[] = [];
    const without = await startRefusal(env, lines);
    const leftover = join(dirname(handleFile), LEFTOVER_NAME);
    writeOwnerOnly(leftover, ed25519KeyFile('production'));
    const before = entryAt(leftover);
    const beside = await startRefusal(env, lines);
    expect(without).toBeInstanceOf(ConfigError);
    expect(beside).toBeInstanceOf(ConfigError);
    expect((beside as ConfigError).setting).toBe('MR_ACCOUNT_PROFILE');
    expect((without as ConfigError).setting).toBe('MR_ACCOUNT_PROFILE');
    expect((beside as ConfigError).message).toBe((without as ConfigError).message);
    expect(entryAt(leftover)).toEqual(before);
    expect(readdirSync(dirname(handleFile)).sort()).toEqual([LEFTOVER_NAME, HANDLE_KEY_FILE_NAME]);
    expect(existsSync(dataDir)).toBe(false);
    expect(lines).toEqual([]);
  });

  test('a local-dev start on an empty data directory makes its login key file, its handle key file and its database alone, before and after a ticket is issued and redeemed acs-15.2', async () => {
    const made = ['account.sqlite', 'handle-keys.json', 'keys.json'];
    const fresh = join(root, 'fresh');
    await start(localEnv(fresh));
    expect(readdirSync(fresh).sort()).toEqual(made);
    const local = await signedInLocal();
    expect(readdirSync(local.dataDir).sort()).toEqual(made);
    redeemedIn(await redeemTicket(local.port, await ticketFor(local.port, local.idToken)));
    expect(readdirSync(local.dataDir).sort()).toEqual(made);
    expect(readdirSync(fresh).sort()).toEqual(made);
  });
});

// ---- the Steam ticket grant, served by startServer ----

const STEAM_GRANT = 'urn:monster-realm:steam-ticket';
const STEAM_IDENTITY = 'monster-realm-account';
const AUTHENTICATE_PATH = '/ISteamUserAuth/AuthenticateUserTicket/v1/';
const stubs: SteamStub[] = [];

afterEach(async () => {
  for (const stub of stubs.splice(0)) await stub.close();
});

/** A Steam fake for one test, closed after it. */
async function steamStub(): Promise<SteamStub> {
  const stub = await startSteamStub();
  stubs.push(stub);
  return stub;
}

/** A local-dev env with Steam as app 480 and the fake's key. */
function steamEnv(dataDir: string, stub: SteamStub, extra: Env = {}): Env {
  return {
    ...localEnv(dataDir),
    MR_STEAM_APP_ID: '480',
    MR_STEAM_WEB_API_KEY: stub.key,
    ...extra,
  };
}

/** `startServer` with the test's Steam fake as Steam's origin; the server is closed after the test. */
async function startWithSteam(
  env: Env,
  stub: SteamStub,
  lines: string[] = [],
): Promise<RunningServer> {
  const server = await startServer(
    env,
    (line) => {
      lines.push(line);
    },
    { steamBaseUrl: stub.url },
  );
  servers.push(server);
  return server;
}

interface SteamLocal {
  readonly stub: SteamStub;
  readonly port: number;
  readonly adminEnv: Env;
}

/**
 * A fresh Steam fake and a local-dev server that checks Steam as app 480 against it, with the
 * client made by the admin command. `extra` adds settings to the server's env.
 */
async function steamLocal(extra: Env = {}, lines: string[] = []): Promise<SteamLocal> {
  const dataDir = join(root, 'steam');
  const adminEnv: Env = { MR_ACCOUNT_PROFILE: 'local-dev', MR_ACCOUNT_DATA_DIR: dataDir };
  await admin(adminEnv, ['set-client', CLIENT_ID, REDIRECT_URI]);
  const stub = await steamStub();
  const server = await startWithSteam(steamEnv(dataDir, stub, extra), stub, lines);
  return { stub, port: portOf(server.url), adminEnv };
}

/** One exchange at the token endpoint: `headers` and `params` add to the request. */
function exchange(
  port: number,
  ticket: string,
  headers: Record<string, string> = {},
  params: Record<string, string> = {},
): Promise<FlowReply> {
  return flowSend(
    port,
    'POST',
    '/token',
    { host: LOCAL_HOST_HEADER, 'content-type': 'application/x-www-form-urlencoded', ...headers },
    new URLSearchParams({
      grant_type: STEAM_GRANT,
      client_id: CLIENT_ID,
      steam_ticket: ticket,
      ...params,
    }).toString(),
  );
}

function forwardedFor(address: string): Record<string, string> {
  return { 'x-forwarded-for': address };
}

function setSteamEntitlement(
  adminEnv: Env,
  steamId: string,
  flag: 'entitled' | 'not-entitled',
): Promise<Map<string, string>> {
  return admin(adminEnv, ['set-entitlement', `steam:${steamId}`, flag]);
}

/** A ticket the fake never issued, of a live ticket's length in hex: Steam is asked and says no. */
function unissuedTicket(): string {
  return randomBytes(234).toString('hex');
}

/** The ID token of a `200` whose body is exactly `{ id_token, expires_in }`. */
function issuedIn(reply: FlowReply, name = ''): string {
  expect(reply.status, `${name} ${reply.body}`).toBe(200);
  const json = bodyOf(reply);
  expect(Object.keys(json).sort(), name).toEqual(['expires_in', 'id_token']);
  expect(json.expires_in, name).toBe(3600);
  expect(json.id_token, name).toEqual(expect.any(String));
  return json.id_token as string;
}

/** The refusal of a ticket: `400`, `invalid_grant` and a description, nothing else. */
function expectRefused(reply: FlowReply, name = ''): void {
  expect(reply.status, `${name} ${reply.body}`).toBe(400);
  const json = bodyOf(reply);
  expect(Object.keys(json).sort(), name).toEqual(['error', 'error_description']);
  expect(json.error, name).toBe('invalid_grant');
  expect(json.error_description, name).toEqual(expect.any(String));
}

/** An answer of the service that is no ticket refusal: `status`, an `error` not invalid_grant. */
function expectServiceRefusal(reply: FlowReply, status: number, name = ''): void {
  expect(reply.status, `${name} ${reply.body}`).toBe(status);
  const json = bodyOf(reply);
  expect(json.error, name).toEqual(expect.any(String));
  expect(json.error, name).not.toBe('invalid_grant');
  expect(json, name).not.toHaveProperty('id_token');
}

/** A `429` whose `retry-after` is whole seconds, at least 1 and at most the window. */
function expectLimited(reply: FlowReply, windowSeconds: number, name = ''): void {
  expectServiceRefusal(reply, 429, name);
  const retryAfter = String(reply.headers['retry-after']);
  expect(retryAfter, name).toMatch(/^[1-9][0-9]*$/);
  expect(Number(retryAfter), name).toBeLessThanOrEqual(windowSeconds);
}

/** Every header of an answer but `date`. */
function describingHeaders(reply: FlowReply): Record<string, unknown> {
  return Object.fromEntries(Object.entries(reply.headers).filter(([name]) => name !== 'date'));
}

async function discoveryWith(
  port: number,
  headers: Record<string, string> = {},
): Promise<Record<string, unknown>> {
  const reply = await flowSend(port, 'GET', '/.well-known/openid-configuration', {
    host: LOCAL_HOST_HEADER,
    ...headers,
  });
  expect(reply.status, reply.body).toBe(200);
  return bodyOf(reply);
}

describe('the Steam ticket grant served by startServer', () => {
  test('a SteamID the admin command entitled exchanges a ticket for an ID token that verifies under /jwks, with exactly the named claims and sub steam:<id> acs-9.1', async () => {
    const local = await steamLocal();
    const steamId = '76561198000000001';
    await setSteamEntitlement(local.adminEnv, steamId, 'entitled');
    const ticket = local.stub.issueTicket(steamId, 'monster-realm-account');
    const reply = await exchange(local.port, ticket);
    const idToken = issuedIn(reply);
    expect(reply.headers['cache-control']).toBe('no-store');

    const served = await getJson(local.port, '/jwks', LOCAL_HOST_HEADER);
    expect(served.status).toBe(200);
    const verified = await jwtVerify(
      idToken,
      createLocalJWKSet(served.json as unknown as JSONWebKeySet),
      { issuer: 'http://localhost:4455', audience: CLIENT_ID, algorithms: ['ES256'] },
    );
    expect(Object.keys(verified.payload).sort()).toEqual([...ID_TOKEN_CLAIMS].sort());
    expect(verified.payload.sub).toBe('steam:76561198000000001');
    expect(verified.payload.iss).toBe('http://localhost:4455');
    expect(verified.payload.aud).toBe(CLIENT_ID);
    expect(verified.payload.mr_ent).toEqual(['base-game']);
    expect(verified.payload.exp! - verified.payload.iat!).toBe(3600);
    expect((served.json.keys as PublicKey[]).map((key) => key.kid)).toContain(
      verified.protectedHeader.kid,
    );

    // Steam is asked once, with the ticket as sent and the service's identity; a dev profile
    // never asks Steam about ownership.
    expect(local.stub.requests).toHaveLength(1);
    const [asked] = local.stub.requests;
    expect(asked!.path).toBe(AUTHENTICATE_PATH);
    expect(asked!.query.get('ticket')).toBe(ticket);
    expect(asked!.query.get('identity')).toBe('monster-realm-account');
  });

  test('a ticket in the other letter case is the same ticket and issues for the same sub acs-9.1', async () => {
    const local = await steamLocal();
    const steamId = '76561198000000002';
    await setSteamEntitlement(local.adminEnv, steamId, 'entitled');
    const ticket = local.stub.issueTicket(steamId, STEAM_IDENTITY);
    const upper = claimsOf(issuedIn(await exchange(local.port, ticket.toUpperCase())));
    expect(upper.sub).toBe('steam:76561198000000002');
  });

  test('no flag, a not-entitled flag, an entitled flag then denied, another identity, a ticket Steam never issued and one not hex all get one identical invalid_grant answer, and nothing is issued acs-9.2', async () => {
    const lines: string[] = [];
    const local = await steamLocal({}, lines);
    const noFlag = '76561198000000011';
    const notEntitled = '76561198000000012';
    const denied = '76561198000000013';
    const otherIdentity = '76561198000000014';
    await setSteamEntitlement(local.adminEnv, notEntitled, 'not-entitled');
    await setSteamEntitlement(local.adminEnv, denied, 'entitled');
    await admin(local.adminEnv, ['deny', `steam:${denied}`]);
    await setSteamEntitlement(local.adminEnv, otherIdentity, 'entitled');

    const causes: ReadonlyArray<readonly [string, string]> = [
      ['no flag', local.stub.issueTicket(noFlag, STEAM_IDENTITY)],
      ['flagged not-entitled', local.stub.issueTicket(notEntitled, STEAM_IDENTITY)],
      ['entitled and denied', local.stub.issueTicket(denied, STEAM_IDENTITY)],
      ['issued for another identity', local.stub.issueTicket(otherIdentity, 'another-identity')],
      ['never issued by Steam', unissuedTicket()],
      ['not hex', `${randomBytes(16).toString('hex')}zz`],
    ];
    const replies: FlowReply[] = [];
    for (const [name, ticket] of causes) {
      const reply = await exchange(local.port, ticket);
      expectRefused(reply, name);
      replies.push(reply);
    }
    const first = replies[0]!;
    for (const [index, reply] of replies.entries()) {
      const name = causes[index]![0];
      expect(reply.body, name).toBe(first.body);
      expect(describingHeaders(reply), name).toEqual(describingHeaders(first));
    }
    expect(lines).toHaveLength(1);

    // The control: the player refused for the identity is entitled, and its own ticket issues.
    const control = claimsOf(
      issuedIn(await exchange(local.port, local.stub.issueTicket(otherIdentity, STEAM_IDENTITY))),
    );
    expect(control.sub).toBe('steam:76561198000000014');
  });

  test('deny refuses at the next exchange and allow after it issues again, on the same ticket acs-9.2', async () => {
    const local = await steamLocal();
    const steamId = '76561198000000021';
    await setSteamEntitlement(local.adminEnv, steamId, 'entitled');
    const ticket = local.stub.issueTicket(steamId, STEAM_IDENTITY);
    issuedIn(await exchange(local.port, ticket), 'entitled');
    await admin(local.adminEnv, ['deny', `steam:${steamId}`]);
    expectRefused(await exchange(local.port, ticket), 'denied');
    await admin(local.adminEnv, ['allow', `steam:${steamId}`]);
    const allowed = claimsOf(issuedIn(await exchange(local.port, ticket), 'allowed'));
    expect(allowed.sub).toBe('steam:76561198000000021');
  });

  test('set-entitlement entitled after a refusal issues at the next exchange, and not-entitled refuses again acs-9.2', async () => {
    const local = await steamLocal();
    const steamId = '76561198000000022';
    const ticket = local.stub.issueTicket(steamId, STEAM_IDENTITY);
    expectRefused(await exchange(local.port, ticket), 'no flag');
    await setSteamEntitlement(local.adminEnv, steamId, 'entitled');
    const entitled = claimsOf(issuedIn(await exchange(local.port, ticket), 'entitled'));
    expect(entitled.sub).toBe('steam:76561198000000022');
    await setSteamEntitlement(local.adminEnv, steamId, 'not-entitled');
    expectRefused(await exchange(local.port, ticket), 'not-entitled');
  });

  test('a ticket that issued once is refused when Steam rejects it at the next exchange acs-9.2', async () => {
    const local = await steamLocal();
    const steamId = '76561198000000023';
    await setSteamEntitlement(local.adminEnv, steamId, 'entitled');
    const ticket = local.stub.issueTicket(steamId, STEAM_IDENTITY);
    issuedIn(await exchange(local.port, ticket));
    local.stub.respondNext('AuthenticateUserTicket', {
      kind: 'body',
      body: JSON.stringify({
        response: { error: { errorcode: 3, errordesc: 'Invalid parameter' } },
      }),
    });
    const before = local.stub.requests.length;
    expectRefused(await exchange(local.port, ticket));
    expect(local.stub.requests.length).toBe(before + 1);
  });

  test('with a trusted proxy the 61st exchange from one forwarded address is 429 with nothing sent to Steam, while another forwarded address is answered acs-9.3', async () => {
    const local = await steamLocal({ MR_ACCOUNT_TRUSTED_PROXY: '127.0.0.1' });
    const ticket = unissuedTicket();
    // The proxy appends the caller's address: the last entry is the source, whatever precedes it.
    for (let i = 0; i < 60; i += 1) {
      expectRefused(
        await exchange(local.port, ticket, forwardedFor(`198.51.100.${i}, 203.0.113.10`)),
        `exchange ${i + 1}`,
      );
    }
    expect(local.stub.requests).toHaveLength(60);
    expectLimited(
      await exchange(local.port, ticket, forwardedFor('198.51.100.200, 203.0.113.10')),
      60,
    );
    expectLimited(await exchange(local.port, unissuedTicket(), forwardedFor('203.0.113.10')), 60);
    expect(local.stub.requests).toHaveLength(60);

    const steamId = '76561198000000031';
    await setSteamEntitlement(local.adminEnv, steamId, 'entitled');
    const other = await exchange(
      local.port,
      local.stub.issueTicket(steamId, STEAM_IDENTITY),
      forwardedFor('203.0.113.20'),
    );
    expect(claimsOf(issuedIn(other)).sub).toBe('steam:76561198000000031');
    expect(local.stub.requests).toHaveLength(61);
  });

  test('with no trusted proxy a changed X-Forwarded-For does not escape the address window acs-9.3', async () => {
    const local = await steamLocal();
    const ticket = unissuedTicket();
    for (let i = 0; i < 60; i += 1) {
      expectRefused(
        await exchange(local.port, ticket, forwardedFor(`203.0.113.${i}`)),
        `exchange ${i + 1}`,
      );
    }
    expect(local.stub.requests).toHaveLength(60);
    expectLimited(await exchange(local.port, ticket, forwardedFor('203.0.113.250')), 60);
    expectLimited(await exchange(local.port, unissuedTicket()), 60);
    expect(local.stub.requests).toHaveLength(60);
  });

  test("the 31st exchange of one SteamID's ticket is 429 with nothing sent to Steam, from any address and in either letter case acs-9.3", async () => {
    const local = await steamLocal({ MR_ACCOUNT_TRUSTED_PROXY: '127.0.0.1' });
    const steamId = '76561198000000041';
    await setSteamEntitlement(local.adminEnv, steamId, 'entitled');
    const ticket = local.stub.issueTicket(steamId, STEAM_IDENTITY);
    for (let i = 0; i < 30; i += 1) {
      issuedIn(
        await exchange(local.port, ticket, forwardedFor(`203.0.113.${i}`)),
        `exchange ${i + 1}`,
      );
    }
    const sent = local.stub.requests.length;
    expectLimited(await exchange(local.port, ticket, forwardedFor('203.0.113.200')), 3600);
    expectLimited(
      await exchange(local.port, ticket.toUpperCase(), forwardedFor('203.0.113.201')),
      3600,
    );
    expect(local.stub.requests.length).toBe(sent);

    // The window is the SteamID's own: another player is still answered.
    const otherId = '76561198000000042';
    await setSteamEntitlement(local.adminEnv, otherId, 'entitled');
    const other = await exchange(
      local.port,
      local.stub.issueTicket(otherId, STEAM_IDENTITY),
      forwardedFor('203.0.113.202'),
    );
    expect(claimsOf(issuedIn(other)).sub).toBe('steam:76561198000000042');
  });

  test('thirty refusals of a player who is not entitled fill that SteamID window too, and a flag set after it does not reopen it acs-9.3', async () => {
    const local = await steamLocal();
    const steamId = '76561198000000043';
    const ticket = local.stub.issueTicket(steamId, STEAM_IDENTITY);
    for (let i = 0; i < 30; i += 1) {
      expectRefused(await exchange(local.port, ticket), `exchange ${i + 1}`);
    }
    const sent = local.stub.requests.length;
    expectLimited(await exchange(local.port, ticket), 3600);
    await setSteamEntitlement(local.adminEnv, steamId, 'entitled');
    expectLimited(await exchange(local.port, ticket), 3600);
    expect(local.stub.requests.length).toBe(sent);
  });

  test('tickets Steam never issued, sent with a steamid parameter naming a player, never spend that player window acs-9.3', async () => {
    const local = await steamLocal();
    const steamId = '76561198000000044';
    await setSteamEntitlement(local.adminEnv, steamId, 'entitled');
    for (let i = 0; i < 30; i += 1) {
      expectRefused(
        await exchange(local.port, unissuedTicket(), {}, { steamid: steamId }),
        `exchange ${i + 1}`,
      );
    }
    const real = await exchange(local.port, local.stub.issueTicket(steamId, STEAM_IDENTITY));
    expect(claimsOf(issuedIn(real)).sub).toBe('steam:76561198000000044');
  });

  test('35 parallel exchanges of one SteamID issue exactly 30 tokens and limit the other 5 acs-9.3', async () => {
    const local = await steamLocal();
    const steamId = '76561198000000045';
    await setSteamEntitlement(local.adminEnv, steamId, 'entitled');
    const ticket = local.stub.issueTicket(steamId, STEAM_IDENTITY);
    const replies = await Promise.all(
      Array.from({ length: 35 }, () => exchange(local.port, ticket)),
    );
    const issued = replies.filter((reply) => reply.status === 200);
    const limited = replies.filter((reply) => reply.status === 429);
    expect(issued).toHaveLength(30);
    expect(limited).toHaveLength(5);
    for (const reply of issued) issuedIn(reply);
    for (const reply of limited) expectLimited(reply, 3600);
  });

  test('without MR_STEAM_APP_ID the token endpoint answers unsupported_grant_type and discovery does not list the grant', async () => {
    const dataDir = join(root, 'data');
    await admin({ MR_ACCOUNT_PROFILE: 'local-dev', MR_ACCOUNT_DATA_DIR: dataDir }, [
      'set-client',
      CLIENT_ID,
      REDIRECT_URI,
    ]);
    const server = await start(localEnv(dataDir));
    const port = portOf(server.url);
    const reply = await exchange(port, unissuedTicket());
    expect(reply.status, reply.body).toBe(400);
    expect(bodyOf(reply).error).toBe('unsupported_grant_type');
    expect(bodyOf(reply)).not.toHaveProperty('id_token');
    const discovery = await discoveryWith(port);
    expect(discovery.grant_types_supported).toEqual(expect.any(Array));
    expect(discovery.grant_types_supported).not.toContain('urn:monster-realm:steam-ticket');
  });

  test('with Steam configured discovery lists the grant and names the issuer under forged forwarding headers', async () => {
    const local = await steamLocal({ MR_ACCOUNT_TRUSTED_PROXY: '127.0.0.1' });
    const plain = await discoveryWith(local.port);
    expect(plain.grant_types_supported).toContain('urn:monster-realm:steam-ticket');
    const forged = await discoveryWith(local.port, {
      'x-forwarded-host': 'evil.example',
      'x-forwarded-proto': 'https',
      'x-forwarded-for': '203.0.113.9',
    });
    expect(forged.issuer).toBe('http://localhost:4455');
    expect(forged.token_endpoint).toBe('http://localhost:4455/token');
    expect(forged.jwks_uri).toBe('http://localhost:4455/jwks');
    expect(forged.grant_types_supported).toContain('urn:monster-realm:steam-ticket');
  });

  test('MR_STEAM_APP_ID 480 with no Web API key starts and offers the grant, and every exchange answers 503 with nothing sent to Steam', async () => {
    const dataDir = join(root, 'steam');
    const adminEnv: Env = { MR_ACCOUNT_PROFILE: 'local-dev', MR_ACCOUNT_DATA_DIR: dataDir };
    await admin(adminEnv, ['set-client', CLIENT_ID, REDIRECT_URI]);
    const steamId = '76561198000000051';
    await setSteamEntitlement(adminEnv, steamId, 'entitled');
    const stub = await steamStub();
    const server = await startWithSteam({ ...localEnv(dataDir), MR_STEAM_APP_ID: '480' }, stub);
    const port = portOf(server.url);
    expect((await discoveryWith(port)).grant_types_supported).toContain(
      'urn:monster-realm:steam-ticket',
    );
    expectServiceRefusal(await exchange(port, stub.issueTicket(steamId, STEAM_IDENTITY)), 503);
    expectServiceRefusal(await exchange(port, unissuedTicket()), 503);
    expect(stub.requests).toHaveLength(0);
  });

  test('a Web API key with a space refuses the start naming MR_STEAM_WEB_API_KEY and never its value, writing and listening on nothing', async () => {
    const dataDir = join(root, 'steam');
    const stub = await steamStub();
    const parts = [randomBytes(12).toString('hex'), randomBytes(12).toString('hex')];
    const spaced = parts.join(' ');
    const port = await freePort();
    const lines: string[] = [];
    let error: unknown;
    try {
      await startWithSteam(
        {
          ...localEnv(dataDir),
          MR_ACCOUNT_PORT: String(port),
          MR_STEAM_APP_ID: '480',
          MR_STEAM_WEB_API_KEY: spaced,
        },
        stub,
        lines,
      );
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(ConfigError);
    expect((error as ConfigError).setting).toBe('MR_STEAM_WEB_API_KEY');
    for (const part of parts) expect((error as ConfigError).message).not.toContain(part);
    expect(existsSync(dataDir)).toBe(false);
    expect(lines).toEqual([]);
    expect(await connectOutcome(port)).toBe('refused');
    expect(stub.requests).toHaveLength(0);
  });

  test('across a run that issues, refuses, fails and limits, the log holds the start line, one line with the sub and time per token, one Steam failure line, and no ticket, key or address', async () => {
    const lines: string[] = [];
    const local = await steamLocal({ MR_ACCOUNT_TRUSTED_PROXY: '127.0.0.1' }, lines);
    const from = forwardedFor('203.0.113.77');
    const startedAt = Math.floor(Date.now() / 1000);
    const steamId = '76561198000000061';
    const notEntitled = '76561198000000062';
    await setSteamEntitlement(local.adminEnv, steamId, 'entitled');
    const ticket = local.stub.issueTicket(steamId, STEAM_IDENTITY);
    const unissued = unissuedTicket();
    const notEntitledTicket = local.stub.issueTicket(notEntitled, STEAM_IDENTITY);
    const otherIdentityTicket = local.stub.issueTicket(steamId, 'another-identity');

    local.stub.respondNext('AuthenticateUserTicket', { kind: 'status', status: 500 });
    expectServiceRefusal(await exchange(local.port, ticket, from), 503, 'Steam failed');
    const idTokens: string[] = [];
    idTokens.push(issuedIn(await exchange(local.port, ticket.toUpperCase(), from)));
    for (let i = 1; i < 30; i += 1) {
      idTokens.push(issuedIn(await exchange(local.port, ticket, from), `exchange ${i + 1}`));
    }
    expectRefused(await exchange(local.port, unissued, from), 'never issued');
    expectRefused(await exchange(local.port, notEntitledTicket, from), 'not entitled');
    expectRefused(await exchange(local.port, otherIdentityTicket, from), 'another identity');
    expectLimited(await exchange(local.port, ticket, from), 3600);
    const endedAt = Math.floor(Date.now() / 1000);

    expect(START_LINE.exec(lines[0] ?? ''), lines[0]).not.toBeNull();
    const after = lines.slice(1);
    const tokenLines = after.filter((line) => line.includes('steam:76561198000000061'));
    expect(tokenLines).toHaveLength(30);
    expect(after).toHaveLength(31);
    for (const line of tokenLines) {
      const time = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/.exec(line);
      expect(time, line).not.toBeNull();
      const seconds = Date.parse(time![0]) / 1000;
      expect(seconds, line).toBeGreaterThanOrEqual(startedAt);
      expect(seconds, line).toBeLessThanOrEqual(endedAt);
    }

    const tickets = [ticket, unissued, notEntitledTicket, otherIdentityTicket];
    const secrets = [
      local.stub.key,
      '203.0.113.77',
      ...tickets.flatMap((t) => [t, t.toUpperCase(), t.slice(0, 32), t.slice(0, 32).toUpperCase()]),
      ...idTokens.map((token) => token.split('.')[2] ?? token),
    ];
    for (const line of lines) {
      for (const secret of secrets) expect(line).not.toContain(secret);
    }
    // The start line names the address the server listens on; every line after it is checked.
    for (const line of after) expect(line).not.toContain('127.0.0.1');
  });
});

// ---- the entitlement decision startServer wires for the grant ----

const PRODUCTION_APP_ID = 2_000_000;
const OWNERSHIP_PATH = '/ISteamUser/CheckAppOwnership/v4/';
const ENTITLED_PLAYER = parseSteamId('76561198000000101')!;
const LENDER = parseSteamId('76561198000000102')!;

interface EntitlementRig {
  readonly stub: SteamStub;
  readonly decide: (steamId: SteamId) => Promise<unknown>;
  readonly deny: ReturnType<typeof denyList>;
  readonly accounts: ReturnType<typeof steamAccounts>;
}

describe('the entitlement decision startServer wires for the grant', () => {
  const stores: AccountStore[] = [];

  afterEach(() => {
    for (const store of stores.splice(0)) store.close();
  });

  /** A Steam fake answering as a game of its own, and a production client of it. */
  async function productionSteam() {
    const stub = await startSteamStub({ appId: PRODUCTION_APP_ID });
    stubs.push(stub);
    const steam = createSteamWebApi({
      config: { profile: 'production', steam: { appId: PRODUCTION_APP_ID } },
      env: { MR_STEAM_PUBLISHER_KEY: stub.key },
      log: () => undefined,
      baseUrl: stub.url,
    });
    return { stub, steam };
  }

  /** A Steam fake answering as app 480, and a client of it under a dev profile. */
  async function devSteam(profile: 'local-dev' | 'hosted-dev') {
    const stub = await startSteamStub();
    stubs.push(stub);
    const steam = createSteamWebApi({
      config: { profile, steam: { appId: 480 } },
      env: { MR_STEAM_WEB_API_KEY: stub.key },
      log: () => undefined,
      baseUrl: stub.url,
    });
    return { stub, steam };
  }

  function rigOf(
    profile: 'local-dev' | 'hosted-dev' | 'production',
    steam: { readonly stub: SteamStub; readonly steam: ReturnType<typeof createSteamWebApi> },
  ): EntitlementRig {
    const store = openAccountStore(':memory:');
    stores.push(store);
    return {
      stub: steam.stub,
      decide: steamEntitlement(profile, store.adapter, steam.steam),
      deny: denyList(store.adapter),
      accounts: steamAccounts(store.adapter),
    };
  }

  function ownershipAsks(rig: EntitlementRig): string[] {
    return rig.stub.requests
      .filter((sent) => sent.path === OWNERSHIP_PATH)
      .map((sent) => sent.query.get('steamid') ?? '');
  }

  function owns(steamId: SteamId, holder: SteamId = steamId) {
    return { ownsapp: true, permanent: true, sitelicense: false, ownersteamid: holder };
  }

  test('on production a player flagged entitled whom Steam reports not owning the game is not entitled', async () => {
    const rig = rigOf('production', await productionSteam());
    await rig.accounts.setEntitled(ENTITLED_PLAYER, true);
    expect(await rig.decide(ENTITLED_PLAYER)).toEqual({ entitled: false, reason: 'not-owned' });
    expect(ownershipAsks(rig)).toEqual([ENTITLED_PLAYER]);
  });

  test('on production a player with no flag whom Steam reports owning the game is entitled', async () => {
    const rig = rigOf('production', await productionSteam());
    rig.stub.setOwnership(ENTITLED_PLAYER, owns(ENTITLED_PLAYER));
    expect(await rig.decide(ENTITLED_PLAYER)).toEqual({ entitled: true });
    expect(ownershipAsks(rig)).toEqual([ENTITLED_PLAYER]);
  });

  test('on production a borrowed licence is not entitled, a flag set entitled beside it', async () => {
    const rig = rigOf('production', await productionSteam());
    await rig.accounts.setEntitled(ENTITLED_PLAYER, true);
    rig.stub.setOwnership(ENTITLED_PLAYER, owns(ENTITLED_PLAYER, LENDER));
    expect(await rig.decide(ENTITLED_PLAYER)).toEqual({ entitled: false, reason: 'not-owned' });
    expect(ownershipAsks(rig)).toEqual([ENTITLED_PLAYER]);
  });

  test('on production a player on the deny-list whom Steam reports owning the game is denied and Steam is not asked', async () => {
    const rig = rigOf('production', await productionSteam());
    rig.stub.setOwnership(ENTITLED_PLAYER, owns(ENTITLED_PLAYER));
    await rig.deny.add(ENTITLED_PLAYER);
    expect(await rig.decide(ENTITLED_PLAYER)).toEqual({ entitled: false, reason: 'denied' });
    expect(ownershipAsks(rig)).toEqual([]);
  });

  test('on production Steam failing to answer is unavailable, a flag set entitled beside it', async () => {
    const rig = rigOf('production', await productionSteam());
    await rig.accounts.setEntitled(ENTITLED_PLAYER, true);
    rig.stub.setOwnership(ENTITLED_PLAYER, owns(ENTITLED_PLAYER));
    rig.stub.respondNext('CheckAppOwnership', { kind: 'status', status: 500 });
    const decision = await rig.decide(ENTITLED_PLAYER);
    expect(decision).toMatchObject({ entitled: false, reason: 'unavailable' });
    expect((decision as { readonly error?: unknown }).error).toBeInstanceOf(Error);
    expect(ownershipAsks(rig)).toEqual([ENTITLED_PLAYER]);
  });

  const DEV_PROFILES = ['local-dev', 'hosted-dev'] as const;

  test.each(DEV_PROFILES)('on %s a player flagged entitled is entitled', async (profile) => {
    const rig = rigOf(profile, await devSteam(profile));
    await rig.accounts.setEntitled(ENTITLED_PLAYER, true);
    expect(await rig.decide(ENTITLED_PLAYER)).toEqual({ entitled: true });
    expect(ownershipAsks(rig)).toEqual([]);
  });

  // A Steam client that can ask, and a fake that answers "owns it": only the flag may decide.
  test.each(
    DEV_PROFILES,
  )('on %s the flag decides and no CheckAppOwnership request is sent, whatever Steam would answer', async (profile) => {
    const rig = rigOf(profile, await productionSteam());
    rig.stub.setOwnership(ENTITLED_PLAYER, owns(ENTITLED_PLAYER));
    expect(await rig.decide(ENTITLED_PLAYER)).toEqual({ entitled: false, reason: 'not-owned' });
    await rig.accounts.setEntitled(ENTITLED_PLAYER, false);
    expect(await rig.decide(ENTITLED_PLAYER)).toEqual({ entitled: false, reason: 'not-owned' });
    await rig.accounts.setEntitled(ENTITLED_PLAYER, true);
    rig.stub.setOwnership(ENTITLED_PLAYER, owns(ENTITLED_PLAYER, LENDER));
    expect(await rig.decide(ENTITLED_PLAYER)).toEqual({ entitled: true });
    expect(ownershipAsks(rig)).toEqual([]);
  });

  test.each(DEV_PROFILES)('on %s the deny-list wins over a flag set entitled', async (profile) => {
    const rig = rigOf(profile, await devSteam(profile));
    await rig.accounts.setEntitled(ENTITLED_PLAYER, true);
    await rig.deny.add(ENTITLED_PLAYER);
    expect(await rig.decide(ENTITLED_PLAYER)).toEqual({ entitled: false, reason: 'denied' });
    expect(ownershipAsks(rig)).toEqual([]);
  });
});

// ---- the browser's Steam sign-in, served by startServer ----

const OPENID_NS = 'http://specs.openid.net/auth/2.0';
const IDENTIFIER_SELECT = 'http://specs.openid.net/auth/2.0/identifier_select';
const LOCAL_ORIGIN = 'http://localhost:4455';
const OPENID_LOGIN_PATH = '/openid/login';
const STEAM_STATE = /^[A-Za-z0-9_-]{43}$/;
const LOGIN_PARAMETERS = [
  'openid.claimed_id',
  'openid.identity',
  'openid.mode',
  'openid.ns',
  'openid.realm',
  'openid.return_to',
];

interface BrowserSignIn {
  readonly browse: ReturnType<typeof flowBrowser>;
  readonly verifier: string;
  /** `/interaction/<uid>`. */
  readonly path: string;
  readonly uid: string;
  /** The answer to the first GET of the step's page. */
  readonly page: FlowReply;
}

/** An authorization request with PKCE from a fresh browser, and a GET of its step's page. */
async function openBrowserSignIn(port: number): Promise<BrowserSignIn> {
  const browse = flowBrowser(port);
  const verifier = randomBytes(32).toString('base64url');
  const query = new URLSearchParams({
    response_type: 'code',
    client_id: CLIENT_ID,
    redirect_uri: REDIRECT_URI,
    scope: 'openid',
    state: 'steam-browser',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
  });
  const started = await browse('GET', `/auth?${query}`);
  expect(started.status, started.body).toBe(303);
  const path = new URL(String(started.headers.location), LOCAL_ORIGIN).pathname;
  const match = /^\/interaction\/([A-Za-z0-9_-]+)$/.exec(path);
  expect(match, path).not.toBeNull();
  const page = await browse('GET', path);
  return { browse, verifier, path, uid: match![1]!, page };
}

function htmlUnescaped(text: string): string {
  return text
    .replace(/&#x([0-9a-f]+);/gi, (_match, hex: string) =>
      String.fromCodePoint(Number.parseInt(hex, 16)),
    )
    .replace(/&#(\d+);/g, (_match, decimal: string) => String.fromCodePoint(Number(decimal)))
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

/** The `href` of every `<a` element of a page, HTML-unescaped. */
function linksOf(html: string): string[] {
  return (html.match(/<a\b[^>]*>/gi) ?? []).map((tag) => {
    const href = /\shref\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(tag);
    expect(href, tag).not.toBeNull();
    return htmlUnescaped(href![1] ?? href![2] ?? '');
  });
}

/** The one link of a `200` step page. */
function steamLinkOf(page: FlowReply): string {
  expect(page.status, page.body).toBe(200);
  const links = linksOf(page.body);
  expect(links).toHaveLength(1);
  return links[0]!;
}

/** Steam's reply for `steamId` to the page's link, loaded at the callback in the same browser. */
async function steamCallback(
  local: SteamLocal,
  signIn: BrowserSignIn,
  steamId: string,
): Promise<FlowReply> {
  const reply = new URL(local.stub.openIdReply(steamLinkOf(signIn.page), steamId));
  expect(reply.origin).toBe(LOCAL_ORIGIN);
  return signIn.browse('GET', `${reply.pathname}${reply.search}`);
}

/** From a `303` to the resume: the resume, its code and the code's exchange; the token answer. */
async function browserTokens(
  port: number,
  signIn: BrowserSignIn,
  toResume: FlowReply,
): Promise<Record<string, unknown>> {
  expect(toResume.status, toResume.body).toBe(303);
  expect(toResume.headers.location).toBe(`${LOCAL_ORIGIN}/auth/${signIn.uid}`);
  const back = await signIn.browse('GET', `/auth/${signIn.uid}`);
  expect(back.status, back.body).toBe(303);
  const redirect = new URL(String(back.headers.location));
  expect(`${redirect.origin}${redirect.pathname}`).toBe(REDIRECT_URI);
  expect(redirect.searchParams.get('state')).toBe('steam-browser');
  const code = redirect.searchParams.get('code');
  expect(code).toEqual(expect.any(String));
  const exchanged = await flowSend(
    port,
    'POST',
    '/token',
    { host: LOCAL_HOST_HEADER, 'content-type': 'application/x-www-form-urlencoded' },
    new URLSearchParams({
      grant_type: 'authorization_code',
      code: code!,
      code_verifier: signIn.verifier,
      client_id: CLIENT_ID,
      redirect_uri: REDIRECT_URI,
    }).toString(),
  );
  expect(exchanged.status, exchanged.body).toBe(200);
  const tokens = bodyOf(exchanged);
  expect(tokens.id_token).toEqual(expect.any(String));
  expect(tokens.refresh_token).toEqual(expect.any(String));
  return tokens;
}

/** A whole browser sign-in through Steam for `steamId`; the token answer. */
async function steamBrowserTokens(
  local: SteamLocal,
  steamId: string,
): Promise<Record<string, unknown>> {
  const signIn = await openBrowserSignIn(local.port);
  return browserTokens(local.port, signIn, await steamCallback(local, signIn, steamId));
}

function refreshWith(port: number, refreshToken: unknown): Promise<FlowReply> {
  return flowSend(
    port,
    'POST',
    '/token',
    { host: LOCAL_HOST_HEADER, 'content-type': 'application/x-www-form-urlencoded' },
    new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: String(refreshToken),
      client_id: CLIENT_ID,
    }).toString(),
  );
}

function expectRefreshRefused(reply: FlowReply, name = ''): void {
  expect(reply.status, `${name} ${reply.body}`).toBe(400);
  const json = bodyOf(reply);
  expect(json.error, name).toBe('invalid_grant');
  expect(json, name).not.toHaveProperty('id_token');
  expect(json, name).not.toHaveProperty('refresh_token');
}

function requestsTo(stub: SteamStub, path: string): SteamStub['requests'] {
  return stub.requests.filter((sent) => sent.path === path);
}

/** A local-dev server with no Steam setting, and the client made by the admin command. */
async function localWithoutSteam(): Promise<number> {
  const dataDir = join(root, 'data');
  await admin({ MR_ACCOUNT_PROFILE: 'local-dev', MR_ACCOUNT_DATA_DIR: dataDir }, [
    'set-client',
    CLIENT_ID,
    REDIRECT_URI,
  ]);
  return portOf((await start(localEnv(dataDir))).url);
}

describe('the browser Steam sign-in served by startServer', () => {
  test('without MR_STEAM_APP_ID the step page is exactly the password form alone, with no link acs-10.5', async () => {
    const port = await localWithoutSteam();
    const signIn = await openBrowserSignIn(port);
    expect(signIn.page.status).toBe(200);
    expect(signIn.page.body).toBe(signInPage({ action: signIn.path }));
    expect(linksOf(signIn.page.body)).toEqual([]);
  });

  test('without MR_STEAM_APP_ID the Steam callback of a live sign-in is 404 acs-10.5', async () => {
    const port = await localWithoutSteam();
    const signIn = await openBrowserSignIn(port);
    const reply = await signIn.browse('GET', `${signIn.path}/steam?state=x&openid.mode=id_res`);
    expect(reply.status).toBe(404);
  });

  test("with MR_STEAM_APP_ID 480 the step page is the password form with exactly one link, to the stub's Steam login address for our callback and our realm acs-10.5", async () => {
    const local = await steamLocal();
    const signIn = await openBrowserSignIn(local.port);
    expect(signIn.page.status).toBe(200);
    expect(String(signIn.page.headers['content-type'])).toMatch(/^text\/html/);
    expect(signIn.page.body).toContain(`action="${signIn.path}"`);
    expect(signIn.page.body).toContain('name="email"');
    expect(signIn.page.body).toContain('name="password"');
    const link = new URL(steamLinkOf(signIn.page));
    expect(`${link.origin}${link.pathname}`).toBe(local.stub.openIdEndpoint);
    expect([...link.searchParams.keys()].sort()).toEqual(LOGIN_PARAMETERS);
    expect(link.searchParams.get('openid.ns')).toBe(OPENID_NS);
    expect(link.searchParams.get('openid.mode')).toBe('checkid_setup');
    expect(link.searchParams.get('openid.identity')).toBe(IDENTIFIER_SELECT);
    expect(link.searchParams.get('openid.claimed_id')).toBe(IDENTIFIER_SELECT);
    expect(link.searchParams.get('openid.realm')).toBe(LOCAL_ORIGIN);
    const returnTo = link.searchParams.get('openid.return_to') ?? '';
    const prefix = `${LOCAL_ORIGIN}/interaction/${signIn.uid}/steam?state=`;
    expect(returnTo.slice(0, prefix.length)).toBe(prefix);
    expect(returnTo.slice(prefix.length)).toMatch(STEAM_STATE);
    expect(local.stub.requests).toEqual([]);
  });

  test('with MR_STEAM_APP_ID 480 the password sign-in beside the link still completes for its account acs-10.5', async () => {
    const local = await steamLocal();
    const email = 'beside.steam@example.com';
    const made = await admin(local.adminEnv, ['create-account', email]);
    const signIn = await openBrowserSignIn(local.port);
    expect(linksOf(signIn.page.body)).toHaveLength(1);
    const posted = await signIn.browse(
      'POST',
      signIn.path,
      { origin: LOCAL_ORIGIN, 'content-type': 'application/x-www-form-urlencoded' },
      new URLSearchParams({ email, password: made.get('password')! }).toString(),
    );
    const tokens = await browserTokens(local.port, signIn, posted);
    expect(claimsOf(String(tokens.id_token)).sub).toBe(made.get('sub'));
    expect(local.stub.requests).toEqual([]);
  });

  test('a SteamID the admin command entitled signs in through the browser to an ID token that verifies under /jwks, with exactly the named claims and sub steam:<id> acs-10.1', async () => {
    const local = await steamLocal();
    const steamId = '76561198000000301';
    await setSteamEntitlement(local.adminEnv, steamId, 'entitled');
    const tokens = await steamBrowserTokens(local, steamId);
    const served = await getJson(local.port, '/jwks', LOCAL_HOST_HEADER);
    expect(served.status).toBe(200);
    const verified = await jwtVerify(
      String(tokens.id_token),
      createLocalJWKSet(served.json as unknown as JSONWebKeySet),
      { issuer: 'http://localhost:4455', audience: CLIENT_ID, algorithms: ['ES256'] },
    );
    expect(Object.keys(verified.payload).sort()).toEqual([...ID_TOKEN_CLAIMS].sort());
    expect(verified.payload.sub).toBe('steam:76561198000000301');
    expect(verified.payload.mr_ent).toEqual(['base-game']);
    expect(verified.payload.exp! - verified.payload.iat!).toBe(3600);
  });

  test('a browser sign-in sends Steam one check_authentication and never asks it about ownership or a ticket acs-10.5', async () => {
    const local = await steamLocal();
    const steamId = '76561198000000302';
    await setSteamEntitlement(local.adminEnv, steamId, 'entitled');
    local.stub.setOwnership(steamId, {
      ownsapp: true,
      permanent: true,
      sitelicense: false,
      ownersteamid: steamId,
    });
    await steamBrowserTokens(local, steamId);
    const checks = requestsTo(local.stub, OPENID_LOGIN_PATH);
    expect(checks).toHaveLength(1);
    expect(checks[0]!.method).toBe('POST');
    expect(local.stub.requests).toHaveLength(1);
  });

  test('the same SteamID gets ID tokens with the same sub through the ticket grant and through the browser acs-10.4', async () => {
    const local = await steamLocal();
    const steamId = '76561198000000303';
    await setSteamEntitlement(local.adminEnv, steamId, 'entitled');
    const browser = claimsOf(String((await steamBrowserTokens(local, steamId)).id_token));
    const ticket = claimsOf(
      issuedIn(await exchange(local.port, local.stub.issueTicket(steamId, STEAM_IDENTITY))),
    );
    expect(browser.sub).toBe('steam:76561198000000303');
    expect(ticket.sub).toBe(browser.sub);
  });

  test('a SteamID with no flag gets the not-owned page and no code, though Steam reports it owns the game, and Steam is never asked about ownership acs-10.5', async () => {
    const local = await steamLocal();
    const steamId = '76561198000000304';
    local.stub.setOwnership(steamId, {
      ownsapp: true,
      permanent: true,
      sitelicense: false,
      ownersteamid: steamId,
    });
    const signIn = await openBrowserSignIn(local.port);
    const callback = await steamCallback(local, signIn, steamId);
    expect(callback.status, callback.body).toBe(403);
    expect(callback.body).toBe(notOwnedPage());
    const resumed = await signIn.browse('GET', `/auth/${signIn.uid}`);
    const location = resumed.headers.location;
    if (location !== undefined) {
      expect(new URL(String(location), LOCAL_ORIGIN).searchParams.has('code')).toBe(false);
    }
    expect(requestsTo(local.stub, OPENID_LOGIN_PATH)).toHaveLength(1);
    expect(requestsTo(local.stub, OWNERSHIP_PATH)).toEqual([]);
  });

  const NOT_ENTITLED: ReadonlyArray<
    readonly [string, (adminEnv: Env, steamId: string) => Promise<unknown>]
  > = [
    [
      'a SteamID flagged not-entitled',
      (adminEnv, steamId) => setSteamEntitlement(adminEnv, steamId, 'not-entitled'),
    ],
    [
      'an entitled SteamID on the deny-list',
      async (adminEnv, steamId) => {
        await setSteamEntitlement(adminEnv, steamId, 'entitled');
        await admin(adminEnv, ['deny', `steam:${steamId}`]);
      },
    ],
  ];

  test.each(
    NOT_ENTITLED,
  )('%s gets the not-owned page, and the resume gives no code acs-10.3', async (_name, setUp) => {
    const local = await steamLocal();
    const steamId = '76561198000000305';
    await setUp(local.adminEnv, steamId);
    const signIn = await openBrowserSignIn(local.port);
    const callback = await steamCallback(local, signIn, steamId);
    expect(callback.status, callback.body).toBe(403);
    expect(callback.body).toBe(notOwnedPage());
    const resumed = await signIn.browse('GET', `/auth/${signIn.uid}`);
    const location = resumed.headers.location;
    if (location !== undefined) {
      expect(new URL(String(location), LOCAL_ORIGIN).searchParams.has('code')).toBe(false);
    }
  });

  const REVOCATIONS: ReadonlyArray<
    readonly [
      string,
      string,
      (adminEnv: Env, steamId: string) => Promise<unknown>,
      (adminEnv: Env, steamId: string) => Promise<unknown>,
    ]
  > = [
    [
      'set-entitlement not-entitled',
      'set-entitlement entitled',
      (adminEnv, steamId) => setSteamEntitlement(adminEnv, steamId, 'not-entitled'),
      (adminEnv, steamId) => setSteamEntitlement(adminEnv, steamId, 'entitled'),
    ],
    [
      'deny',
      'allow',
      (adminEnv, steamId) => admin(adminEnv, ['deny', `steam:${steamId}`]),
      (adminEnv, steamId) => admin(adminEnv, ['allow', `steam:${steamId}`]),
    ],
  ];

  test.each(
    REVOCATIONS,
  )('after a browser sign-in, %s makes the next refresh fail, and %s after it revives nothing of that chain acs-10.3', async (_revokeName, _restoreName, revoke, restore) => {
    const local = await steamLocal();
    const steamId = '76561198000000306';
    await setSteamEntitlement(local.adminEnv, steamId, 'entitled');
    const tokens = await steamBrowserTokens(local, steamId);
    const rotated = await refreshWith(local.port, tokens.refresh_token);
    expect(rotated.status, rotated.body).toBe(200);
    const next = bodyOf(rotated);
    expect(claimsOf(String(next.id_token)).sub).toBe('steam:76561198000000306');
    expect(next.refresh_token).toEqual(expect.any(String));

    await revoke(local.adminEnv, steamId);
    expectRefreshRefused(await refreshWith(local.port, next.refresh_token), 'revoked');
    await restore(local.adminEnv, steamId);
    expectRefreshRefused(await refreshWith(local.port, next.refresh_token), 'restored');
    expectRefreshRefused(await refreshWith(local.port, tokens.refresh_token), 'spent');
  });

  test('MR_STEAM_APP_ID 480 with no Web API key still signs an entitled SteamID in through the browser', async () => {
    const dataDir = join(root, 'steam');
    const adminEnv: Env = { MR_ACCOUNT_PROFILE: 'local-dev', MR_ACCOUNT_DATA_DIR: dataDir };
    await admin(adminEnv, ['set-client', CLIENT_ID, REDIRECT_URI]);
    const steamId = '76561198000000307';
    await setSteamEntitlement(adminEnv, steamId, 'entitled');
    const stub = await steamStub();
    const server = await startWithSteam({ ...localEnv(dataDir), MR_STEAM_APP_ID: '480' }, stub);
    const local: SteamLocal = { stub, port: portOf(server.url), adminEnv };
    const tokens = await steamBrowserTokens(local, steamId);
    expect(claimsOf(String(tokens.id_token)).sub).toBe('steam:76561198000000307');
  });

  test("a browser Steam sign-in's ID token gets a world ticket for its steam: sub, and a check of its handle answers entitled false once the flag is cleared", async () => {
    const lines: string[] = [];
    const local = await steamLocal({}, lines);
    const steamId = '76561198000000308';
    await setSteamEntitlement(local.adminEnv, steamId, 'entitled');
    const idToken = String((await steamBrowserTokens(local, steamId)).id_token);
    const before = lines.length;
    const ticket = await ticketFor(local.port, idToken);
    const answer = redeemedIn(await redeemTicket(local.port, ticket));
    expect(answer.entitled).toBe(true);
    // The line of the issue and the line of the redemption each name whose ticket it is.
    const ticketLines = lines.slice(before);
    expect(ticketLines).toHaveLength(2);
    for (const line of ticketLines) expect(line).toContain('sub=steam:76561198000000308 ');

    const handle = String(answer.handle);
    expect(bodyOf(await checkHandleAt(local.port, handle)).entitled).toBe(true);
    await setSteamEntitlement(local.adminEnv, steamId, 'not-entitled');
    const cleared = await checkHandleAt(local.port, handle);
    expect(cleared.status, cleared.body).toBe(200);
    expect(bodyOf(cleared)).toEqual({ handle, entitled: false, address: PEER_ADDRESS });
  });
});

const PROXIED: Env = { MR_ACCOUNT_TRUSTED_PROXY: '127.0.0.1' };
const FORM_POST_HEADERS = {
  origin: LOCAL_ORIGIN,
  'content-type': 'application/x-www-form-urlencoded',
};

/** A local-dev server without Steam, a client and one account per email made by the admin command. */
async function localAccounts(
  settings: Env,
  emails: readonly string[],
): Promise<{ port: number; passwords: string[] }> {
  const dataDir = join(root, 'data');
  const adminEnv: Env = { MR_ACCOUNT_PROFILE: 'local-dev', MR_ACCOUNT_DATA_DIR: dataDir };
  await admin(adminEnv, ['set-client', CLIENT_ID, REDIRECT_URI]);
  const passwords: string[] = [];
  for (const email of emails) {
    const made = await admin(adminEnv, ['create-account', email]);
    passwords.push(made.get('password')!);
  }
  const server = await start({ ...localEnv(dataDir), ...settings });
  return { port: portOf(server.url), passwords };
}

function sourceAuthQuery(): string {
  const verifier = randomBytes(32).toString('base64url');
  return new URLSearchParams({
    response_type: 'code',
    client_id: CLIENT_ID,
    redirect_uri: REDIRECT_URI,
    scope: 'openid',
    state: 'source-test',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
  }).toString();
}

/**
 * A fresh browser that starts a sign-in and loads its form, each request carrying `headers`. It
 * answers a function that posts the form, with `headers` unless the post names its own.
 */
async function formSignIn(
  port: number,
  headers: Record<string, string>,
): Promise<
  (email: string, password: string, postHeaders?: Record<string, string>) => Promise<FlowReply>
> {
  const browse = hostBrowser(port, LOCAL_HOST_HEADER);
  const started = await browse('GET', `/auth?${sourceAuthQuery()}`, headers);
  expect(started.status, started.body).toBe(303);
  const path = new URL(String(started.headers.location), LOCAL_ORIGIN).pathname;
  const form = await browse('GET', path, headers);
  expect(form.status, form.body).toBe(200);
  return (email, password, postHeaders = headers) =>
    browse(
      'POST',
      path,
      { ...FORM_POST_HEADERS, ...postHeaders },
      new URLSearchParams({ email, password }).toString(),
    );
}

function authorizationFrom(port: number, headers: Record<string, string>): Promise<FlowReply> {
  return flowSend(port, 'GET', `/auth?${sourceAuthQuery()}`, {
    host: LOCAL_HOST_HEADER,
    ...headers,
  });
}

describe('the source address startServer gives the sign-in on a local-dev server without Steam', () => {
  test('behind the trusted proxy the failure lock counts the address the proxy wrote [wr261204-c.X4]', async () => {
    const email = 'source.lock@example.com';
    const { port, passwords } = await localAccounts(PROXIED, [email]);
    const right = passwords[0]!;
    const first = await formSignIn(port, forwardedFor('203.0.113.7'));
    for (let i = 0; i < PASSWORD_FAILURE_LIMIT; i += 1) {
      const wrong = await first(email, `wrong-${i}`);
      expect(wrong.status, wrong.body).toBe(400);
    }
    const locked = await first(email, right);
    expect(locked.status, locked.body).toBe(429);

    const second = await formSignIn(port, forwardedFor('198.51.100.4'));
    const signedIn = await second(email, right);
    expect(signedIn.status, signedIn.body).toBe(303);
  });

  test('behind the trusted proxy the share of sign-ins started counts the address the proxy wrote [wr261204-c.X4]', async () => {
    expect(MAX_PENDING_SIGN_INS_PER_ADDRESS).toBe(600);
    const { port } = await localAccounts(PROXIED, []);
    for (let i = 0; i < MAX_PENDING_SIGN_INS_PER_ADDRESS; i += 1) {
      const started = await authorizationFrom(port, forwardedFor('203.0.113.7'));
      expect(started.status, `start ${i} ${started.body}`).toBe(303);
    }
    const over = await authorizationFrom(port, forwardedFor('203.0.113.7'));
    expect(over.status, over.body).toBe(429);
    expect(String(over.headers['content-type'])).toMatch(/^text\/plain/);
    expect(over.body).toMatch(/^rate_limited/);
    expect(String(over.headers['retry-after'])).toMatch(/^[1-9][0-9]*$/);
    expect(over.headers.location).toBeUndefined();

    const other = await authorizationFrom(port, forwardedFor('198.51.100.4'));
    expect(other.status, other.body).toBe(303);
  }, 120_000);

  test('behind the trusted proxy an authorization request the proxy wrote no address for is 400 invalid_request [wr261204-c.X4]', async () => {
    const { port } = await localAccounts(PROXIED, []);
    const reply = await authorizationFrom(port, {});
    expect(reply.status, reply.body).toBe(400);
    expect(reply.body).toMatch(/^invalid_request/);
    expect(reply.headers.location).toBeUndefined();
    expect(reply.headers['set-cookie']).toBeUndefined();
  });

  test('with no trusted proxy set a forged x-forwarded-for is not read: the lock counts the one peer [wr261204-c.X4]', async () => {
    const email = 'source.peer@example.com';
    const otherEmail = 'source.other@example.com';
    const { port, passwords } = await localAccounts({}, [email, otherEmail]);
    const browser = await formSignIn(port, forwardedFor('203.0.113.7'));
    for (let i = 0; i < PASSWORD_FAILURE_LIMIT; i += 1) {
      const wrong = await browser(email, `wrong-${i}`);
      expect(wrong.status, wrong.body).toBe(400);
    }
    const locked = await browser(email, passwords[0]!, forwardedFor('198.51.100.4'));
    expect(locked.status, locked.body).toBe(429);

    const control = await formSignIn(port, forwardedFor('198.51.100.4'));
    const signedIn = await control(otherEmail, passwords[1]!);
    expect(signedIn.status, signedIn.body).toBe(303);
  });
});

// ---- the browser bind, served by startServer ----

const FORM_TYPE = 'application/x-www-form-urlencoded';
const BIND_DATABASE = 'zq9-world_7';
// Below the ports a system hands out, so it is never the port of a server of the test.
const BIND_RETURN = 'http://127.0.0.1:18431';
const BIND_NAME = `ip:127.0.0.1:18431/${BIND_DATABASE}`;
const LOOPBACK_RETURNS = ['http://localhost:3000', 'http://127.0.0.1:3000', 'http://[::1]:3000'];
const LOGIN_MODELS = [
  'Session',
  'Grant',
  'AuthorizationCode',
  'RefreshToken',
  'AccessToken',
  'Interaction',
];

interface BindAccount {
  readonly email: string;
  readonly password: string;
  readonly sub: string;
}

interface BindService {
  readonly port: number;
  readonly origin: string;
  readonly dataDir: string;
  readonly accounts: readonly BindAccount[];
}

interface OpenBind {
  readonly browse: ReturnType<typeof hostBrowser>;
  /** Every answer the bind's browser got, in order. */
  readonly replies: FlowReply[];
  readonly verifier: string;
  readonly challenge: string;
  readonly id: string;
  /** `/bind/<id>`. */
  readonly path: string;
}

/** A server of `profile` without Steam, the game's client, and one account per flag list. */
async function bindService(
  options: {
    readonly profile?: DevProfile;
    readonly lines?: string[];
    readonly accounts?: ReadonlyArray<readonly string[]>;
  } = {},
): Promise<BindService> {
  const profile = options.profile ?? 'local-dev';
  const dataDir = join(root, 'bind');
  if (profile === 'hosted-dev') devKeyFiles(dataDir, profile);
  const env: Env = { MR_ACCOUNT_PROFILE: profile, MR_ACCOUNT_DATA_DIR: dataDir };
  await admin(env, ['set-client', CLIENT_ID, REDIRECT_URI]);
  const accounts: BindAccount[] = [];
  for (const flags of options.accounts ?? [[]]) {
    const email = `binds.${accounts.length}@example.com`;
    const made = await admin(env, ['create-account', email, ...flags]);
    accounts.push({ email, password: made.get('password')!, sub: made.get('sub')! });
  }
  const server = await start({ ...env, MR_ACCOUNT_PORT: '0' }, options.lines);
  return { port: portOf(server.url), origin: DEV_ORIGINS[profile], dataDir, accounts };
}

function bindSecret(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
}

function bindForm(returnAddress: string, challenge: string, db = BIND_DATABASE): string {
  return new URLSearchParams({ return: returnAddress, db, challenge }).toString();
}

/** The form post a server's page at `returnAddress` makes, from no browser in particular. */
function postBind(
  port: number,
  returnAddress: string,
  headers: Record<string, string> = {},
  form = bindForm(returnAddress, bindSecret().challenge),
): Promise<FlowReply> {
  return flowSend(
    port,
    'POST',
    '/bind',
    { host: LOCAL_HOST_HEADER, origin: returnAddress, 'content-type': FORM_TYPE, ...headers },
    form,
  );
}

/** The path `/bind/<id>` an accepted start sends the browser to, on the service itself. */
function bindPathIn(reply: FlowReply, origin: string, name = ''): string {
  expect(reply.status, `${name} ${reply.body}`).toBe(303);
  const to = new URL(String(reply.headers.location), origin);
  expect(to.href, name).toBe(`${origin}${to.pathname}`);
  expect(to.pathname, name).toMatch(/^\/bind\/[A-Za-z0-9_-]{43}$/);
  return to.pathname;
}

/** Starts a bind in a fresh browser. */
async function openBind(
  port: number,
  returnAddress: string,
  origin: string = LOCAL_ORIGIN,
): Promise<OpenBind> {
  const jar = hostBrowser(port, new URL(origin).host);
  const replies: FlowReply[] = [];
  const browse: OpenBind['browse'] = async (...sent) => {
    const reply = await jar(...sent);
    replies.push(reply);
    return reply;
  };
  const { verifier, challenge } = bindSecret();
  const started = await browse(
    'POST',
    '/bind',
    { origin: returnAddress, 'content-type': FORM_TYPE },
    bindForm(returnAddress, challenge),
  );
  const path = bindPathIn(started, origin);
  return { browse, replies, verifier, challenge, path, id: path.slice('/bind/'.length) };
}

/** Loads the bind's form and posts `account` to it; the answer to the post. */
async function postBindSignIn(
  bind: OpenBind,
  account: BindAccount,
  origin: string = LOCAL_ORIGIN,
): Promise<FlowReply> {
  const form = await bind.browse('GET', bind.path);
  expect(form.status, form.body).toBe(200);
  expect(form.body).toBe(signInPage({ action: bind.path }));
  return bind.browse(
    'POST',
    bind.path,
    { origin, 'content-type': FORM_TYPE },
    new URLSearchParams({ email: account.email, password: account.password }).toString(),
  );
}

/** Signs the bind in by password and loads the page that follows. */
async function bindConsent(
  bind: OpenBind,
  account: BindAccount,
  origin: string = LOCAL_ORIGIN,
): Promise<FlowReply> {
  const posted = await postBindSignIn(bind, account, origin);
  expect(bindPathIn(posted, origin)).toBe(bind.path);
  const consent = await bind.browse('GET', bind.path);
  expect(consent.status, consent.body).toBe(200);
  return consent;
}

function pressBind(
  bind: OpenBind,
  answer: 'continue' | 'cancel',
  origin: string = LOCAL_ORIGIN,
): Promise<FlowReply> {
  return bind.browse(
    'POST',
    `${bind.path}/consent`,
    { origin, 'content-type': FORM_TYPE },
    new URLSearchParams({ answer }).toString(),
  );
}

/** The one-use code of the redirect Continue answers. */
function bindCodeIn(reply: FlowReply, returnAddress: string): string {
  expect(reply.status, reply.body).toBe(303);
  const location = String(reply.headers.location);
  const prefix = `${returnAddress}/bind-return#code=`;
  expect(location.slice(0, prefix.length)).toBe(prefix);
  const code = location.slice(prefix.length);
  expect(code).toMatch(/^[A-Za-z0-9_-]{43}$/);
  return code;
}

/** The redemption a page at `returnAddress` posts; it carries no cookie. */
async function redeemBind(
  port: number,
  bind: OpenBind,
  code: string,
  returnAddress: string,
  origin: string = LOCAL_ORIGIN,
  verifier = bind.verifier,
): Promise<FlowReply> {
  const reply = await flowSend(
    port,
    'POST',
    '/bind/redeem',
    { host: new URL(origin).host, origin: returnAddress, 'content-type': FORM_TYPE },
    new URLSearchParams({ code, verifier }).toString(),
  );
  bind.replies.push(reply);
  return reply;
}

function bindTicketIn(reply: FlowReply): string {
  expect(reply.status, reply.body).toBe(200);
  const json = bodyOf(reply);
  expect(Object.keys(json)).toEqual(['ticket']);
  expect(json.ticket).toMatch(/^[A-Za-z0-9_-]{43}$/);
  return json.ticket as string;
}

/** What a world that answers to `name` and to one other name is told for `ticket`. */
async function checkBindTicket(
  port: number,
  ticket: string,
  name: string,
  origin: string = LOCAL_ORIGIN,
): Promise<Record<string, unknown>> {
  return redeemedIn(
    await postJson(
      port,
      '/world/check',
      { ticket, names: [TICKET_NAME, name], world: WORLD_ID },
      { host: new URL(origin).host },
    ),
  );
}

/** A whole bind by password, from its start to its ticket. */
async function bindToTicket(
  service: BindService,
  returnAddress: string = BIND_RETURN,
  account: BindAccount = service.accounts[0]!,
): Promise<{ bind: OpenBind; code: string; ticket: string }> {
  const { port, origin } = service;
  const bind = await openBind(port, returnAddress, origin);
  await bindConsent(bind, account, origin);
  const code = bindCodeIn(await pressBind(bind, 'continue', origin), returnAddress);
  const ticket = bindTicketIn(await redeemBind(port, bind, code, returnAddress, origin));
  return { bind, code, ticket };
}

/** The names of the cookies that `replies` set. */
function cookieNamesSet(replies: readonly FlowReply[]): string[] {
  return replies.flatMap((reply) =>
    (reply.headers['set-cookie'] ?? []).map((line) => line.slice(0, line.indexOf('='))),
  );
}

/** Every JWT-shaped value of `text`: three dotted segments, the first a JSON object with `alg`. */
function jwtsIn(text: string): string[] {
  return text.split(/[^A-Za-z0-9_.-]+/).flatMap((run) => {
    const parts = run.split('.');
    return parts.flatMap((part, i) => {
      if (part === '' || i + 2 >= parts.length) return [];
      try {
        const header: unknown = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
        if (typeof header !== 'object' || header === null || !('alg' in header)) return [];
      } catch {
        return [];
      }
      return [parts.slice(i, i + 3).join('.')];
    });
  });
}

/** The bind's answers set the bind's own cookie and no other, and carry no JWT. */
function expectNoLoginAnswered(bind: OpenBind): void {
  const names = cookieNamesSet(bind.replies);
  expect(names.length).toBeGreaterThan(0);
  expect([...new Set(names)]).toEqual([`_bind_${bind.id}`]);
  for (const { headers, body } of bind.replies) {
    expect(jwtsIn(`${JSON.stringify(headers)}\n${body}`)).toEqual([]);
  }
}

interface StoredRecord {
  readonly model: string;
  readonly id: string;
  readonly payload: string;
}

/** The records a running service's database holds. */
function storedRecords(dataDir: string): StoredRecord[] {
  const db = new DatabaseSync(join(dataDir, DATABASE_NAME), { readOnly: true });
  try {
    return db
      .prepare('SELECT model, id, payload FROM oidc_record ORDER BY model, id')
      .all() as unknown as StoredRecord[];
  } finally {
    db.close();
  }
}

function loginModelsStored(dataDir: string): string[] {
  const held = new Set(storedRecords(dataDir).map((record) => record.model));
  return LOGIN_MODELS.filter((model) => held.has(model));
}

/** A page of the bind's own that sends the browser nowhere and leaves it no cookie. */
function expectBindRefused(
  reply: FlowReply,
  status: number,
  reason: Parameters<typeof bindRefusedPage>[0],
): void {
  expect(reply.status, reply.body).toBe(status);
  expect(reply.headers['content-type']).toBe('text/html; charset=utf-8');
  expect(reply.body).toBe(bindRefusedPage(reason));
  expect(reply.headers.location).toBeUndefined();
  expect(reply.headers['set-cookie']).toBeUndefined();
}

function expectRetryWithin(reply: FlowReply, seconds: number): void {
  const retryAfter = String(reply.headers['retry-after']);
  expect(retryAfter).toMatch(/^[1-9][0-9]*$/);
  expect(Number(retryAfter)).toBeLessThanOrEqual(seconds);
}

describe('the browser bind', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  test.each([
    ['an address', BIND_RETURN, BIND_NAME],
    ['localhost', 'http://localhost:18432', `dns:localhost:18432/${BIND_DATABASE}`],
  ])('on local-dev a bind back to %s ends in a ticket that a world check answers for the account under the derived name acs-16.4', async (_what, returnAddress, name) => {
    const lines: string[] = [];
    const service = await bindService({ lines });
    const { ticket } = await bindToTicket(service, returnAddress);
    const answer = await checkBindTicket(service.port, ticket, name);
    expect(answer).toMatchObject({ entitled: true, address: PEER_ADDRESS, name });
    // The line of the issue and the line of the check each name the account that signed in.
    expect(lines).toHaveLength(3);
    for (const line of lines.slice(1)) expect(line).toContain(`sub=${service.accounts[0]!.sub} `);
  });

  test('on hosted-dev a bind back to a public https address ends in a ticket for its derived name acs-16.4', async () => {
    const service = await bindService({ profile: 'hosted-dev' });
    const { ticket } = await bindToTicket(service, 'https://friends.example.com:8443');
    const name = `dns:friends.example.com:8443/${BIND_DATABASE}`;
    const answer = await checkBindTicket(service.port, ticket, name, service.origin);
    expect(answer).toMatchObject({ entitled: true, name });
  });

  test("an account has one handle in a world, by a bind and by the game's own sign-in, and another account another acs-16.4", async () => {
    const service = await bindService({ accounts: [[], []] });
    const { port, origin } = service;
    const [account, bystander] = service.accounts;
    const idToken = await signInToIdToken({
      port,
      host: LOCAL_HOST_HEADER,
      origin,
      email: account!.email,
      password: account!.password,
    });
    const game = redeemedIn(await redeemTicket(port, await ticketFor(port, idToken)));
    const bound = await bindToTicket(service, BIND_RETURN, account);
    const other = await bindToTicket(service, BIND_RETURN, bystander);
    expect((await checkBindTicket(port, bound.ticket, BIND_NAME)).handle).toBe(game.handle);
    expect((await checkBindTicket(port, other.ticket, BIND_NAME)).handle).not.toBe(game.handle);
  });

  test('the page after the sign-in shows the address and the database, and no answer names the return address before Continue acs-16.3', async () => {
    const service = await bindService();
    const bind = await openBind(service.port, BIND_RETURN);
    const consent = await bindConsent(bind, service.accounts[0]!);
    expect(consent.body).toBe(
      bindConsentPage({
        action: `${bind.path}/consent`,
        address: '127.0.0.1:18431',
        database: BIND_DATABASE,
      }),
    );
    expect(consent.body).toContain('127.0.0.1:18431');
    expect(consent.body).toContain(BIND_DATABASE);
    expect(bind.replies).toHaveLength(4);
    for (const reply of bind.replies) {
      expect(String(reply.headers.location ?? '')).not.toContain('127.0.0.1:18431');
      expect(reply.body).not.toContain(BIND_RETURN);
    }
    bindCodeIn(await pressBind(bind, 'continue'), BIND_RETURN);
  });

  test('a whole bind sets no cookie but its own and answers no JWT acs-16.3', async () => {
    const service = await bindService();
    const { bind } = await bindToTicket(service);
    expect(bind.replies).toHaveLength(6);
    expectNoLoginAnswered(bind);
    // The control: an ID token is a value this test would find.
    const { email, password } = service.accounts[0]!;
    const idToken = await signInToIdToken({
      port: service.port,
      host: LOCAL_HOST_HEADER,
      origin: LOCAL_ORIGIN,
      email,
      password,
    });
    expect(jwtsIn(JSON.stringify({ id_token: idToken }))).toEqual([idToken]);
  });

  test("a whole bind adds the ticket's record to the store and nothing else, no session, grant, code or token acs-16.3", async () => {
    const service = await bindService();
    const before = storedRecords(service.dataDir);
    await bindToTicket(service);
    const after = storedRecords(service.dataDir);
    expect(after.filter((record) => record.model !== 'WorldTicket')).toEqual(before);
    expect(after.filter((record) => record.model === 'WorldTicket')).toHaveLength(1);
    expect(loginModelsStored(service.dataDir)).toEqual([]);
    // The control: the game's own sign-in leaves such records where this test looks.
    const { email, password } = service.accounts[0]!;
    await signInToIdToken({
      port: service.port,
      host: LOCAL_HOST_HEADER,
      origin: LOCAL_ORIGIN,
      email,
      password,
    });
    expect(loginModelsStored(service.dataDir)).toContain('Grant');
  });

  test('an account that is not entitled gets the not-owned page, no way on and nothing issued acs-16.3', async () => {
    const lines: string[] = [];
    const service = await bindService({ lines, accounts: [['--not-entitled']] });
    const before = storedRecords(service.dataDir);
    const bind = await openBind(service.port, BIND_RETURN);
    const posted = await postBindSignIn(bind, service.accounts[0]!);
    expect(posted.status, posted.body).toBe(403);
    expect(posted.body).toBe(notOwnedPage());
    expect(posted.headers.location).toBeUndefined();

    // The bind is still not signed in: its page is the form, and Continue gives no redirect.
    const page = await bind.browse('GET', bind.path);
    expect(page.body).toBe(signInPage({ action: bind.path }));
    const pressed = await pressBind(bind, 'continue');
    expect(pressed.status, pressed.body).toBe(400);
    expect(pressed.headers.location).toBeUndefined();
    expect(storedRecords(service.dataDir)).toEqual(before);
    expect(lines).toHaveLength(1);
  });

  test('a bind signed in through Steam asks Steam once, issues no login, and its ticket answers for the steam: account acs-16.3', async () => {
    const lines: string[] = [];
    const local = await steamLocal({}, lines);
    const steamId = '76561198000000401';
    await setSteamEntitlement(local.adminEnv, steamId, 'entitled');
    const bind = await openBind(local.port, BIND_RETURN);
    const form = await bind.browse('GET', bind.path);
    const link = steamLinkOf(form);
    expect(form.body).toBe(signInPage({ action: bind.path, steam: link }));

    const reply = new URL(local.stub.openIdReply(link, steamId));
    expect(`${reply.origin}${reply.pathname}`).toBe(`${LOCAL_ORIGIN}${bind.path}/steam`);
    const back = await bind.browse('GET', `${reply.pathname}${reply.search}`);
    expect(bindPathIn(back, LOCAL_ORIGIN)).toBe(bind.path);
    const consent = await bind.browse('GET', bind.path);
    expect(consent.body).toBe(
      bindConsentPage({
        action: `${bind.path}/consent`,
        address: '127.0.0.1:18431',
        database: BIND_DATABASE,
      }),
    );
    const code = bindCodeIn(await pressBind(bind, 'continue'), BIND_RETURN);
    const ticket = bindTicketIn(await redeemBind(local.port, bind, code, BIND_RETURN));
    const answer = await checkBindTicket(local.port, ticket, BIND_NAME);
    expect(answer).toMatchObject({ entitled: true, name: BIND_NAME });
    expect(lines).toHaveLength(3);
    for (const line of lines.slice(1)) expect(line).toContain('sub=steam:76561198000000401 ');

    expect(local.stub.requests).toHaveLength(1);
    const [asked] = requestsTo(local.stub, OPENID_LOGIN_PATH);
    expect(asked?.method).toBe('POST');
    expect(new URLSearchParams(asked?.body).get('openid.mode')).toBe('check_authentication');
    expectNoLoginAnswered(bind);
    expect(loginModelsStored(String(local.adminEnv.MR_ACCOUNT_DATA_DIR))).toEqual([]);
  });

  test.each(
    LOOPBACK_RETURNS,
  )('on hosted-dev a bind back to %s is refused on a page acs-16.1', async (returnAddress) => {
    const { port } = await bindService({ profile: 'hosted-dev', accounts: [] });
    const reply = await postBind(port, returnAddress, { host: HOSTED_HOST_HEADER });
    expectBindRefused(reply, 400, 'address');
  });

  test('on hosted-dev a bind back to a public https address starts acs-16.1', async () => {
    const { port } = await bindService({ profile: 'hosted-dev', accounts: [] });
    const reply = await postBind(port, 'https://friends.example.com:8443', {
      host: HOSTED_HOST_HEADER,
    });
    const path = bindPathIn(reply, HOSTED_DEV_ISSUER);
    expect(cookieNamesSet([reply])).toEqual([`_bind_${path.slice('/bind/'.length)}`]);
  });

  test('on local-dev a bind back to each of the three loopback spellings starts acs-16.1', async () => {
    const { port } = await bindService({ accounts: [] });
    for (const returnAddress of LOOPBACK_RETURNS) {
      bindPathIn(await postBind(port, returnAddress), LOCAL_ORIGIN, returnAddress);
    }
  });

  test.each(
    DEV_PROFILE_NAMES,
  )('on %s a GET of the start is refused on a page acs-16.1', async (profile) => {
    const { port, origin } = await bindService({ profile, accounts: [] });
    const reply = await flowSend(port, 'GET', '/bind', { host: new URL(origin).host });
    expectBindRefused(reply, 405, 'request');
    expect(reply.headers.allow).toBe('POST');
  });

  test("under another Host, and under the issuer's ipv4. name, the start is not served acs-16.1", async () => {
    const { port } = await bindService({ accounts: [] });
    for (const host of ['example.com', LOCAL_IPV4_CHECK_HOST]) {
      const reply = await postBind(port, BIND_RETURN, { host });
      expect(reply.status, host).toBe(421);
      expect(reply.body, host).toBe('this server answers only as http://localhost:4455\n');
      expect(reply.headers['set-cookie'], host).toBeUndefined();
      expect(reply.headers.location, host).toBeUndefined();
    }
    bindPathIn(await postBind(port, BIND_RETURN), LOCAL_ORIGIN, 'the control');
  });

  /** Starts the service refuses, each for a reason of its own. */
  async function refuseStarts(port: number, challenge: string): Promise<void> {
    const form = bindForm(BIND_RETURN, challenge);
    const other = 'https://refused.example.com:9443';
    const refusals: ReadonlyArray<readonly [string, number, Promise<FlowReply>]> = [
      ['another origin', 403, postBind(port, BIND_RETURN, { origin: other }, form)],
      ['a private address', 400, postBind(port, 'https://10.20.30.40:9443')],
      [
        'a database with a slash',
        400,
        postBind(port, BIND_RETURN, {}, bindForm(BIND_RETURN, challenge, `${BIND_DATABASE}/x`)),
      ],
      ['a long challenge', 400, postBind(port, BIND_RETURN, {}, `${form}A`)],
      [
        'a body of another type',
        415,
        postBind(port, BIND_RETURN, { 'content-type': 'text/plain' }),
      ],
    ];
    for (const [name, status, pending] of refusals) {
      expect((await pending).status, name).toBe(status);
    }
  }

  async function cancelBind(service: BindService): Promise<OpenBind> {
    const bind = await openBind(service.port, BIND_RETURN);
    await bindConsent(bind, service.accounts[0]!);
    const cancelled = await pressBind(bind, 'cancel');
    expect(cancelled.status, cancelled.body).toBe(303);
    expect(cancelled.headers.location).toBe(`${BIND_RETURN}/bind-return#error=access_denied`);
    return bind;
  }

  test('refused, cancelled and redeemed binds log one line, the ticket, with no value of a bind in it, and nothing to the console acs-16.7', async () => {
    const lines: string[] = [];
    const service = await bindService({ lines });
    const consoles = (['log', 'info', 'warn', 'error', 'debug'] as const).map((method) =>
      vi.spyOn(console, method).mockImplementation(() => {}),
    );
    await refuseStarts(service.port, bindSecret().challenge);
    const cancelled = await cancelBind(service);

    const { port } = service;
    const bind = await openBind(port, BIND_RETURN);
    await bindConsent(bind, service.accounts[0]!);
    const code = bindCodeIn(await pressBind(bind, 'continue'), BIND_RETURN);
    const wrong = bindSecret().verifier;
    const refused = await redeemBind(port, bind, code, BIND_RETURN, LOCAL_ORIGIN, wrong);
    expect(refused.status, refused.body).toBe(403);
    expect(lines).toHaveLength(1);
    const ticket = bindTicketIn(await redeemBind(port, bind, code, BIND_RETURN));

    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain(`ticket sub=${service.accounts[0]!.sub} `);
    const secrets = [
      '127.0.0.1:18431',
      'refused.example.com',
      '10.20.30.40',
      BIND_DATABASE,
      bind.challenge,
      bind.verifier,
      cancelled.challenge,
      wrong,
      code,
      ticket,
    ];
    for (const secret of secrets) expect(lines.join('\n')).not.toContain(secret);
    for (const spy of consoles) expect(spy).not.toHaveBeenCalled();
  });

  test('refused, cancelled and continued binds write nothing to the database acs-16.7', async () => {
    const service = await bindService();
    const before = storedRecords(service.dataDir);
    const refusedChallenge = bindSecret().challenge;
    await refuseStarts(service.port, refusedChallenge);
    const cancelled = await cancelBind(service);
    const bind = await openBind(service.port, BIND_RETURN);
    await bindConsent(bind, service.accounts[0]!);
    const code = bindCodeIn(await pressBind(bind, 'continue'), BIND_RETURN);

    expect(storedRecords(service.dataDir)).toEqual(before);
    const bytes = databaseBytes(service.dataDir);
    // The control: a record of this database is a value the bytes show.
    expect(bytes.includes(Buffer.from(service.accounts[0]!.email))).toBe(true);
    for (const secret of [
      '127.0.0.1:18431',
      BIND_DATABASE,
      refusedChallenge,
      cancelled.challenge,
      bind.challenge,
      bind.verifier,
      code,
    ]) {
      expect(bytes.includes(Buffer.from(secret)), secret).toBe(false);
    }
  });

  test("the derived name is in the unspent ticket's record alone, and in none once the ticket is spent acs-16.7", async () => {
    const service = await bindService();
    const { bind, code, ticket } = await bindToTicket(service);
    const naming = () =>
      storedRecords(service.dataDir)
        .filter((record) => JSON.stringify(record).includes(BIND_DATABASE))
        .map((record) => record.model);
    expect(naming()).toEqual(['WorldTicket']);
    const bytes = databaseBytes(service.dataDir);
    expect(bytes.includes(Buffer.from(BIND_NAME))).toBe(true);
    for (const secret of [BIND_RETURN, bind.challenge, bind.verifier, code, ticket]) {
      expect(bytes.includes(Buffer.from(secret)), secret).toBe(false);
    }
    await checkBindTicket(service.port, ticket, BIND_NAME);
    expect(naming()).toEqual([]);
  });

  test('after 600 binds from one address the next is refused, and a sign-in for the game still starts and shows its form acs-16.8', async () => {
    const { port } = await bindService({ accounts: [] });
    const form = bindForm(BIND_RETURN, bindSecret().challenge);
    for (let i = 0; i < 600; i += 1) {
      const started = await postBind(port, BIND_RETURN, {}, form);
      expect(started.status, `start ${i} ${started.body}`).toBe(303);
    }
    const over = await postBind(port, BIND_RETURN, {}, form);
    expectBindRefused(over, 429, 'busy');
    expectRetryWithin(over, 600);

    const game = await openBrowserSignIn(port);
    expect(game.page.status).toBe(200);
    expect(game.page.body).toBe(signInPage({ action: game.path }));
  }, 120_000);

  test('a bind still starts from an address at its cap on sign-ins for the game acs-16.8', async () => {
    const { port } = await bindService({ accounts: [] });
    for (let i = 0; i < MAX_PENDING_SIGN_INS_PER_ADDRESS; i += 1) {
      const started = await authorizationFrom(port, {});
      expect(started.status, `start ${i} ${started.body}`).toBe(303);
    }
    expect((await authorizationFrom(port, {})).status).toBe(429);
    bindPathIn(await postBind(port, BIND_RETURN), LOCAL_ORIGIN);
  }, 120_000);

  /** An ID token of the service's first account, and a bind of that account holding its code. */
  async function signedInTwice(
    service: BindService,
  ): Promise<{ idToken: string; bind: OpenBind; code: string }> {
    const account = service.accounts[0]!;
    const { port, origin } = service;
    const idToken = await signInToIdToken({
      port,
      host: LOCAL_HOST_HEADER,
      origin,
      email: account.email,
      password: account.password,
    });
    const bind = await openBind(port, BIND_RETURN);
    await bindConsent(bind, account);
    return { idToken, bind, code: bindCodeIn(await pressBind(bind, 'continue'), BIND_RETURN) };
  }

  test('an account that took 10 tickets for the game is refused at the redemption, and another account is not acs-16.8', async () => {
    const service = await bindService({ accounts: [[], []] });
    const { idToken, bind, code } = await signedInTwice(service);
    for (let i = 0; i < 10; i += 1) await ticketFor(service.port, idToken);
    const refused = await redeemBind(service.port, bind, code, BIND_RETURN);
    expect(refused.status, refused.body).toBe(429);
    expect(bodyOf(refused)).toEqual({ error: 'rate_limited' });
    expectRetryWithin(refused, 60);
    await bindToTicket(service, BIND_RETURN, service.accounts[1]);
  });

  test("a bind's ticket counts among the 10 an account gets for the game acs-16.8", async () => {
    const service = await bindService();
    const { idToken, bind, code } = await signedInTwice(service);
    bindTicketIn(await redeemBind(service.port, bind, code, BIND_RETURN));
    for (let i = 0; i < 9; i += 1) await ticketFor(service.port, idToken);
    const over = await postJson(
      service.port,
      '/ticket',
      { world: TICKET_NAME },
      { authorization: `Bearer ${idToken}` },
    );
    expect(over.status, over.body).toBe(429);
    expect(bodyOf(over)).toEqual({ error: 'rate_limited' });
  });
});
