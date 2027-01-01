import { createHash } from 'node:crypto';
import {
  Agent,
  createServer,
  type IncomingHttpHeaders,
  type IncomingMessage,
  request,
  type Server,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, type Mock, onTestFinished, vi } from 'vitest';
import {
  BIND_CODE_TTL_SECONDS,
  BIND_TTL_SECONDS,
  createBindRoutes,
  MAX_BIND_BODY_BYTES,
  MAX_PENDING_BINDS,
  MAX_PENDING_BINDS_PER_ADDRESS,
} from './bind.ts';
import {
  BIND_PAGE_HEADERS,
  type BindRefusal,
  bindConsentPage,
  bindEndedPage,
  bindRefusedPage,
  notOwnedPage,
  signInPage,
  unavailablePage,
} from './interactions/pages.ts';
import type {
  PasswordStep,
  SignInOutcome,
  SignInStep,
  SteamSignInOutcome,
  SteamStep,
} from './interactions/router.ts';
import type { TicketIssuer } from './worldTicket.ts';

// The pages of a bind over HTTP, from its start to Continue or Cancel, through `createBindRoutes`
// on a real server, with scripted sign-in steps and a clock the tests move.

const ISSUER = 'https://auth.example.test';
const RETURN = 'https://friends.example.com:8443';
const DB = 'world-1';
const OTHER_RETURN = 'https://second.example.org:9443';
const OTHER_DB = 'arena';
const RETURN_HOSTS = ['friends.example.com', 'second.example.org'];
const VERIFIER = 'v'.repeat(43);
const CHALLENGE = createHash('sha256').update(VERIFIER).digest('base64url');
const FORM_TYPE = 'application/x-www-form-urlencoded';
const SOURCE_HEADER = 'x-test-source';
const ADDRESS = '203.0.113.7';
const SECOND_ADDRESS = '203.0.113.8';
const THIRD_ADDRESS = '203.0.113.9';
const EMAIL = 'player@example.com';
const TYPED = ['correct', 'horse', 'battery'].join('-');
const SIGNED_IN = { kind: 'signed-in', sub: 'dev:11111111-1111-4111-8111-111111111111' } as const;
const OTHER_SIGNED_IN = {
  kind: 'signed-in',
  sub: 'dev:22222222-2222-4222-8222-222222222222',
} as const;
const STEAM_SIGNED_IN = { kind: 'signed-in', sub: 'steam:76561197960287930' } as const;
const OTHER_STEAM_SIGNED_IN = { kind: 'signed-in', sub: 'steam:76561197960287931' } as const;
const STEAM_QUERY = 'openid.mode=id_res&openid.sig=abc%2Bd%3D';
const OTHER_STEAM_QUERY = 'openid.mode=id_res&openid.sig=other';
const CONTINUED = /^https:\/\/friends\.example\.com:8443\/bind-return#code=[A-Za-z0-9_-]{43}$/;
const T0 = 1_800_000_000;

let clock = T0;
const servers: Server[] = [];
const harnesses: Harness[] = [];

beforeEach(() => {
  clock = T0;
});

afterEach(async () => {
  vi.useRealTimers();
  const used = harnesses.splice(0);
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
    });
  }
  // No ticket is asked for and no line written but those a test takes out itself.
  for (const h of used) {
    expect(h.issueTicket).not.toHaveBeenCalled();
    expect(h.lines).toEqual([]);
  }
});

// ---- fakes ----

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
}

function deferred<T>(): Deferred<T> {
  let settle: ((value: T) => void) | undefined;
  const promise = new Promise<T>((resolve) => {
    settle = resolve;
  });
  return {
    promise,
    resolve(value) {
      settle?.(value);
    },
  };
}

interface Tally {
  hit(): void;
  /** Resolves once `hit` has been called `count` times in all. */
  reached(count: number): Promise<void>;
}

function tally(): Tally {
  let hits = 0;
  const waiters: Array<{ readonly count: number; readonly resolve: () => void }> = [];
  return {
    hit() {
      hits += 1;
      for (const waiter of waiters) {
        if (waiter.count <= hits) waiter.resolve();
      }
    },
    reached(count) {
      if (hits >= count) return Promise.resolve();
      return new Promise<void>((resolve) => {
        waiters.push({ count, resolve });
      });
    },
  };
}

interface FakePassword extends PasswordStep {
  /** The email, the password and the source address of each attempt. */
  readonly attempts: Array<readonly [string, string, string]>;
  readonly script: Array<SignInOutcome | Promise<SignInOutcome> | Error>;
  readonly called: Tally;
}

function fakePassword(): FakePassword {
  const attempts: FakePassword['attempts'] = [];
  const script: FakePassword['script'] = [];
  const called = tally();
  return {
    kind: 'password',
    attempts,
    script,
    called,
    attempt(email, password, address) {
      attempts.push([email, password, address]);
      called.hit();
      const next = script.shift() ?? { kind: 'refused' };
      return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
    },
    account() {
      return Promise.resolve(undefined);
    },
  };
}

interface Completion {
  /** The reply's pairs, in order. */
  readonly pairs: ReadonlyArray<readonly [string, string]>;
  readonly expected: { readonly returnTo: string; readonly state: string };
}

interface FakeSteam extends SteamStep {
  readonly loginUrls: string[];
  readonly completions: Completion[];
  readonly script: Array<SteamSignInOutcome | Promise<SteamSignInOutcome> | Error>;
  readonly called: Tally;
}

function steamLoginFor(returnTo: string): string {
  return `https://steam.example.test/login?for=${encodeURIComponent(returnTo)}`;
}

function fakeSteam(): FakeSteam {
  const loginUrls: string[] = [];
  const completions: Completion[] = [];
  const script: FakeSteam['script'] = [];
  const called = tally();
  return {
    kind: 'steam',
    loginUrls,
    completions,
    script,
    called,
    loginUrl(returnTo) {
      loginUrls.push(returnTo);
      return steamLoginFor(returnTo);
    },
    complete(reply, expected) {
      completions.push({
        pairs: [...reply.entries()],
        expected: { returnTo: expected.returnTo, state: expected.state },
      });
      called.hit();
      const next = script.shift() ?? { kind: 'refused' };
      return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
    },
    account() {
      return Promise.resolve(undefined);
    },
  };
}

// ---- the server ----

interface HarnessOptions {
  readonly issuer?: string;
  readonly step?: SignInStep['kind'];
  readonly loopback?: boolean;
  readonly caps?: {
    readonly maxPendingBinds?: number;
    readonly maxPendingBindsPerAddress?: number;
  };
  /** The routes' clock; default `clock`. */
  readonly now?: () => number;
}

interface Harness {
  readonly port: number;
  readonly host: string;
  readonly password: FakePassword;
  readonly steam: FakeSteam;
  readonly issueTicket: Mock<TicketIssuer>;
  readonly lines: string[];
  /** Requests the bind's routes took. */
  readonly taken: Tally;
  /** The headers already set on each answer the routes left to the next handler. */
  readonly left: string[][];
}

async function harness(options: HarnessOptions = {}): Promise<Harness> {
  const issuer = options.issuer ?? ISSUER;
  const password = fakePassword();
  const steam = fakeSteam();
  const steps: Record<SignInStep['kind'], SignInStep> = {
    password,
    steam,
    'password-and-steam': {
      kind: 'password-and-steam',
      password,
      steam,
      account: () => Promise.resolve(undefined),
    },
  };
  const issueTicket = vi.fn<TicketIssuer>(() => Promise.resolve({ kind: 'failed' }));
  const lines: string[] = [];
  const taken = tally();
  const left: string[][] = [];
  const route = createBindRoutes({
    issuer,
    signIn: steps[options.step ?? 'password'],
    issueTicket,
    sourceAddress: (req) => {
      const value = req.headers[SOURCE_HEADER];
      return typeof value === 'string' ? value : undefined;
    },
    loopback: options.loopback ?? false,
    log: (line) => {
      lines.push(line);
    },
    now: options.now ?? (() => clock),
    ...options.caps,
  });
  const server = createServer((req, res) => {
    if (route(req, res)) {
      taken.hit();
      return;
    }
    left.push(res.getHeaderNames());
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
    });
    req.on('end', () => {
      res.writeHead(418, { 'content-type': 'text/plain' });
      res.end(`fallback:${Buffer.concat(chunks).toString('utf8')}`);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      resolve();
    });
  });
  servers.push(server);
  const made: Harness = {
    port: (server.address() as AddressInfo).port,
    host: new URL(issuer).host,
    password,
    steam,
    issueTicket,
    lines,
    taken,
    left,
  };
  harnesses.push(made);
  return made;
}

// ---- requests ----

interface Call {
  readonly method: string;
  readonly path: string;
  readonly headers: Record<string, string>;
  readonly body?: string;
  /** Sent without a content length. */
  readonly chunked?: boolean;
  /** The source address the service reads; `null` is a request whose address is unknown. */
  readonly source?: string | null;
}

interface Reply {
  readonly status: number;
  readonly headers: IncomingHttpHeaders;
  readonly body: string;
}

function send(h: Harness, call: Call): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { host: h.host, ...call.headers };
    const source = call.source === undefined ? ADDRESS : call.source;
    if (source !== null) headers[SOURCE_HEADER] = source;
    if (call.body !== undefined && call.chunked !== true) {
      headers['content-length'] = String(Buffer.byteLength(call.body));
    }
    // A keep-alive agent, so a `connection: close` on an answer is the route's and not ours.
    const agent = new Agent({ keepAlive: true });
    let answered = false;
    const req = request(
      { host: '127.0.0.1', port: h.port, path: call.path, method: call.method, headers, agent },
      (res) => {
        answered = true;
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => {
          chunks.push(chunk);
        });
        res.on('end', () => {
          agent.destroy();
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
        res.on('error', reject);
      },
    );
    req.on('error', (error) => {
      // A server that answers before the body is sent may close while it is still being written.
      if (!answered) {
        agent.destroy();
        reject(error);
      }
    });
    if (call.body !== undefined) req.write(call.body);
    req.end();
  });
}

/** Sends a call's headers and half its body; the function it gives sends the rest. */
function sendHalf(h: Harness, cookie: string, call: Call): () => Promise<Reply> {
  const body = call.body ?? '';
  const half = body.length >> 1;
  const headers = {
    host: h.host,
    [SOURCE_HEADER]: ADDRESS,
    cookie,
    'content-length': String(Buffer.byteLength(body)),
    ...call.headers,
  };
  const { method, path } = call;
  const req = request({ host: '127.0.0.1', port: h.port, path, method, headers, agent: false });
  const reply = new Promise<Reply>((resolve, reject) => {
    req.on('error', reject);
    req.on('response', (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => {
        chunks.push(chunk);
      });
      res.on('end', () => {
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        });
      });
      res.on('error', reject);
    });
  });
  // A test that fails before it sends the rest leaves this for nobody to await.
  reply.catch(() => undefined);
  req.write(body.slice(0, half));
  return () => {
    req.end(body.slice(half));
    return reply;
  };
}

type Fields = ReadonlyArray<readonly [string, string]>;

function form(fields: Fields): string {
  const pairs = fields.map(([name, value]): [string, string] => [name, value]);
  return new URLSearchParams(pairs).toString();
}

function startFields(returnAddress = RETURN, db = DB, challenge = CHALLENGE): Fields {
  return [
    ['return', returnAddress],
    ['db', db],
    ['challenge', challenge],
  ];
}

/** A start the service accepts. */
function goodStart(returnAddress = RETURN, db = DB): Call {
  return {
    method: 'POST',
    path: '/bind',
    headers: { 'content-type': FORM_TYPE, origin: returnAddress },
    body: form(startFields(returnAddress, db)),
  };
}

function page(id: string): Call {
  return { method: 'GET', path: `/bind/${id}`, headers: {} };
}

function passwordPost(id: string): Call {
  return {
    method: 'POST',
    path: `/bind/${id}`,
    headers: { 'content-type': FORM_TYPE, origin: ISSUER },
    body: form([
      ['email', EMAIL],
      ['password', TYPED],
    ]),
  };
}

function consentPost(id: string, answer: 'continue' | 'cancel' = 'continue'): Call {
  return {
    method: 'POST',
    path: `/bind/${id}/consent`,
    headers: { 'content-type': FORM_TYPE, origin: ISSUER },
    body: form([['answer', answer]]),
  };
}

/** Steam's reply to a sign-in that `loginUrl` sent out with `returnTo`. */
function steamReply(returnTo: string): Call {
  return { method: 'GET', path: `${returnTo.slice(ISSUER.length)}&${STEAM_QUERY}`, headers: {} };
}

/** A reply for the same bind with another query. */
function otherSteamReply(returnTo: string): Call {
  const path = `${returnTo.slice(ISSUER.length)}&${OTHER_STEAM_QUERY}`;
  return { method: 'GET', path, headers: {} };
}

/** Redeems the code a Continue sent the browser back with, as the server's page does. */
function redeem(h: Harness, continued: Reply): Promise<Reply> {
  const location = continued.headers.location ?? '';
  expect(location).toMatch(CONTINUED);
  return send(h, {
    method: 'POST',
    path: '/bind/redeem',
    headers: { 'content-type': FORM_TYPE, origin: RETURN },
    body: form([
      ['code', location.slice(location.indexOf('#code=') + '#code='.length)],
      ['verifier', VERIFIER],
    ]),
  });
}

/** The accounts a ticket is asked for when the code of a Continue is redeemed. */
async function redeemedAccounts(h: Harness, continued: Reply): Promise<string[]> {
  h.issueTicket.mockResolvedValueOnce({ kind: 'ticket', ticket: 't'.repeat(43) });
  expect((await redeem(h, continued)).status).toBe(200);
  const accounts = h.issueTicket.mock.calls.map(([account]) => account);
  h.issueTicket.mockClear();
  return accounts;
}

function withHeaders(call: Call, headers: Record<string, string>): Call {
  return { ...call, headers: { ...call.headers, ...headers } };
}

function withoutHeader(call: Call, name: string): Call {
  const headers = Object.fromEntries(Object.entries(call.headers).filter(([key]) => key !== name));
  return { ...call, headers };
}

function withFields(call: Call, fields: Fields): Call {
  return { ...call, body: form(fields) };
}

/** The call with one more field, its body `bytes` long. */
function padded(call: Call, bytes: number): Call {
  const head = `${call.body ?? ''}&pad=`;
  return { ...call, body: head + 'x'.repeat(bytes - head.length) };
}

// ---- a browser ----

interface Cookie {
  readonly name: string;
  readonly value: string;
  readonly path: string;
}

interface Jar {
  cookies: Cookie[];
}

function newJar(): Jar {
  return { cookies: [] };
}

function copyOf(jar: Jar): Jar {
  return { cookies: [...jar.cookies] };
}

interface SetCookie {
  readonly name: string;
  readonly value: string;
  /** Lower-cased names; an attribute without a value holds `''`. */
  readonly attributes: Record<string, string>;
}

function setCookies(reply: Reply): SetCookie[] {
  return (reply.headers['set-cookie'] ?? []).map((line) => {
    const [pair = '', ...rest] = line.split(';').map((part) => part.trim());
    const eq = pair.indexOf('=');
    const attributes: Record<string, string> = {};
    for (const attribute of rest) {
      const at = attribute.indexOf('=');
      const name = at < 0 ? attribute : attribute.slice(0, at);
      attributes[name.toLowerCase()] = at < 0 ? '' : attribute.slice(at + 1);
    }
    return { name: pair.slice(0, eq), value: pair.slice(eq + 1), attributes };
  });
}

function absorb(jar: Jar, reply: Reply): void {
  for (const { name, value, attributes } of setCookies(reply)) {
    const path = attributes.path ?? '/';
    jar.cookies = jar.cookies.filter((c) => !(c.name === name && c.path === path));
    const ended = attributes['max-age'] !== undefined && Number(attributes['max-age']) <= 0;
    if (!ended) jar.cookies.push({ name, value, path });
  }
}

function cookiesFor(jar: Jar, target: string): string {
  const path = target.split('?')[0] ?? target;
  return jar.cookies
    .filter((c) => path === c.path || path.startsWith(c.path === '/' ? '/' : `${c.path}/`))
    .map((c) => `${c.name}=${c.value}`)
    .join('; ');
}

function cookieValueOf(jar: Jar, id: string): string {
  const held = jar.cookies.find((c) => c.name === `_bind_${id}`);
  expect(held, 'the bind has a cookie in this jar').toBeDefined();
  return held!.value;
}

/** Sends a call with the given cookie header, and holds the answer to what every answer keeps to. */
async function present(h: Harness, cookie: string, call: Call): Promise<Reply> {
  const reply = await send(h, cookie === '' ? call : withHeaders(call, { cookie }));
  const cookies = setCookies(reply);
  expect(cookies.length).toBeLessThanOrEqual(1);
  for (const { name } of cookies) expect(name).toMatch(/^_bind_[A-Za-z0-9_-]{43}$/);
  if (!call.path.endsWith('/consent')) {
    for (const host of RETURN_HOSTS) {
      expect(decodeURIComponent(reply.headers.location ?? '')).not.toContain(host);
      // The consent page alone names the server.
      if (!reply.body.includes('name="answer"')) expect(reply.body).not.toContain(host);
    }
  }
  return reply;
}

async function visit(h: Harness, jar: Jar, call: Call): Promise<Reply> {
  const reply = await present(h, cookiesFor(jar, call.path), call);
  absorb(jar, reply);
  return reply;
}

function idOf(reply: Reply): string {
  const match = /^\/bind\/([A-Za-z0-9_-]{43})$/.exec(reply.headers.location ?? '');
  expect(match, 'a redirect to the bind').not.toBeNull();
  return match![1]!;
}

async function startBind(h: Harness, jar: Jar, returnAddress = RETURN, db = DB): Promise<string> {
  const reply = await visit(h, jar, goodStart(returnAddress, db));
  expect(reply.status).toBe(303);
  return idOf(reply);
}

async function signInByPassword(h: Harness, jar: Jar, id: string): Promise<void> {
  h.password.script.push(SIGNED_IN);
  expectRedirect(await visit(h, jar, passwordPost(id)), `/bind/${id}`);
}

/** Opens the bind's page and gives the address Steam is asked to come back to. */
async function sentToSteam(h: Harness, jar: Jar, id: string): Promise<string> {
  await visit(h, jar, page(id));
  const returnTo = h.steam.loginUrls.at(-1);
  expect(returnTo, 'the page asks for a login address').toBeDefined();
  return returnTo!;
}

interface SignedIn {
  readonly id: string;
  readonly jar: Jar;
  /** The browser as it stands before the sign-in. */
  readonly before: Jar;
}

async function signedInBind(h: Harness): Promise<SignedIn> {
  const jar = newJar();
  const id = await startBind(h, jar);
  const before = copyOf(jar);
  await signInByPassword(h, jar, id);
  return { id, jar, before };
}

// ---- expectations ----

const TRANSPORT = new Set([
  'connection',
  'content-length',
  'date',
  'keep-alive',
  'transfer-encoding',
]);

function contentHeaders(reply: Reply): Record<string, unknown> {
  return Object.fromEntries(Object.entries(reply.headers).filter(([name]) => !TRANSPORT.has(name)));
}

/** One page of the service, with the headers of a bind's page and no others. */
function expectPage(
  reply: Reply,
  status: number,
  body: string,
  extra: Record<string, unknown> = {},
): void {
  expect(reply.status).toBe(status);
  expect(reply.body).toBe(body);
  const fixed = Object.fromEntries(
    Object.entries(BIND_PAGE_HEADERS).map(([name, value]) => [name.toLowerCase(), value]),
  );
  expect(contentHeaders(reply)).toEqual({ ...fixed, ...extra });
}

function expectEnded(reply: Reply): void {
  expectPage(reply, 400, bindEndedPage());
}

function expectRedirect(reply: Reply, location: string): void {
  expect(reply.status).toBe(303);
  expect(reply.headers.location).toBe(location);
  expect(reply.headers['cache-control']).toBe('no-store');
}

function expectCookie(reply: Reply, id: string, maxAge: string, secure = true): SetCookie {
  const cookies = setCookies(reply);
  expect(cookies).toHaveLength(1);
  expect(cookies[0]!.name).toBe(`_bind_${id}`);
  const { samesite, ...attributes } = cookies[0]!.attributes;
  expect(samesite?.toLowerCase()).toBe('lax');
  expect(attributes).toEqual({
    path: `/bind/${id}`,
    'max-age': maxAge,
    httponly: '',
    ...(secure ? { secure: '' } : {}),
  });
  return cookies[0]!;
}

function expectCleared(reply: Reply, id: string): void {
  const cookies = setCookies(reply);
  expect(cookies).toHaveLength(1);
  expect(cookies[0]!.name).toBe(`_bind_${id}`);
  expect(cookies[0]!.attributes.path).toBe(`/bind/${id}`);
  expect(cookies[0]!.attributes['max-age']).toBe('0');
}

function expectStepsUntouched(h: Harness): void {
  expect(h.password.attempts).toEqual([]);
  expect(h.steam.loginUrls).toEqual([]);
  expect(h.steam.completions).toEqual([]);
}

function consentPageOf(id: string, address = 'friends.example.com:8443', database = DB): string {
  return bindConsentPage({ action: `/bind/${id}/consent`, address, database });
}

// ---- the start ----

interface Refusal {
  readonly name: string;
  readonly change: (good: Call) => Call;
  readonly status: number;
  readonly reason: BindRefusal;
}

const address = (name: string, returnAddress: string): Refusal => ({
  name: `whose return is ${name}`,
  // Its own Origin, so the address alone is at fault.
  change: () => goodStart(returnAddress),
  status: 400,
  reason: 'address',
});

const fields = (name: string, list: Fields): Refusal => ({
  name,
  change: (good) => withFields(good, list),
  status: 400,
  reason: 'request',
});

const header = (
  name: string,
  headers: Record<string, string>,
  status: number,
  reason: BindRefusal,
): Refusal => ({ name, change: (good) => withHeaders(good, headers), status, reason });

const START_REFUSALS: readonly Refusal[] = [
  header('made by a cors fetch', { 'sec-fetch-mode': 'cors' }, 400, 'request'),
  header('made by a no-cors fetch', { 'sec-fetch-mode': 'no-cors' }, 400, 'request'),
  header('made by a frame', { 'sec-fetch-dest': 'iframe' }, 400, 'request'),
  header('with an empty destination', { 'sec-fetch-dest': 'empty' }, 400, 'request'),
  header('made by a same-origin fetch', { 'sec-fetch-mode': 'same-origin' }, 400, 'request'),
  header('made as a web socket', { 'sec-fetch-mode': 'websocket' }, 400, 'request'),
  header('made by an object element', { 'sec-fetch-dest': 'object' }, 400, 'request'),
  header('made by a frame of a frameset', { 'sec-fetch-dest': 'frame' }, 400, 'request'),
  {
    name: 'without a media type',
    change: (good) => withoutHeader(good, 'content-type'),
    status: 415,
    reason: 'request',
  },
  header('sent as JSON', { 'content-type': 'application/json' }, 415, 'request'),
  header('sent as text', { 'content-type': 'text/plain' }, 415, 'request'),
  {
    name: 'from an unknown source address',
    change: (good) => ({ ...good, source: null }),
    status: 400,
    reason: 'request',
  },
  {
    name: 'from an unknown source address with a body over the limit',
    change: (good) => ({ ...padded(good, MAX_BIND_BODY_BYTES + 1), source: null }),
    status: 400,
    reason: 'request',
  },
  {
    name: 'with a body one byte over the limit',
    change: (good) => padded(good, MAX_BIND_BODY_BYTES + 1),
    status: 413,
    reason: 'request',
  },
  {
    name: 'with a body over the limit and no stated length',
    change: (good) => ({ ...padded(good, MAX_BIND_BODY_BYTES + 1), chunked: true }),
    status: 413,
    reason: 'request',
  },
  {
    name: 'with an unknown field in a body exactly at the limit',
    change: (good) => padded(good, MAX_BIND_BODY_BYTES),
    status: 400,
    reason: 'request',
  },
  ...[0, 1, 2].flatMap((index) => {
    const good = startFields();
    const [name] = good[index]!;
    return [
      fields(
        `without ${name}`,
        good.filter((_field, at) => at !== index),
      ),
      fields(`with two of ${name}`, [...good, good[index]!]),
    ];
  }),
  fields('with a field of another name', [...startFields(), ['nonce', 'x']]),
  address('one with a path', `${RETURN}/join`),
  address('one with a closing slash', `${RETURN}/`),
  address('in upper case', 'https://FRIENDS.example.com:8443'),
  address('one with its default port written', 'https://friends.example.com:443'),
  address('plain http', 'http://friends.example.com:8443'),
  address('a private IPv4 address', 'https://192.168.1.10:8443'),
  address('an IPv4-mapped IPv6 address', 'https://[::ffff:808:808]:8443'),
  address('a unique local IPv6 address', 'https://[fd00::1]:8443'),
  address('a single label', 'https://friends:8443'),
  address('a name under lan', 'https://server.lan:8443'),
  address('a name under onion', 'https://x.onion:8443'),
  address('a name with a closing dot', 'https://friends.example.com.:8443'),
  address('on port 0', 'https://friends.example.com:0'),
  fields('with a slash in db', startFields(RETURN, 'world/1')),
  fields('with an empty db', startFields(RETURN, '')),
  fields('whose name is over its length', startFields(RETURN, 'w'.repeat(512))),
  {
    name: 'without an Origin',
    change: (good) => withoutHeader(good, 'origin'),
    status: 403,
    reason: 'origin',
  },
  header('whose Origin is null', { origin: 'null' }, 403, 'origin'),
  header('from another origin', { origin: 'https://other.example.com:8443' }, 403, 'origin'),
  header('from another port', { origin: 'https://friends.example.com:8444' }, 403, 'origin'),
  header('from the service itself', { origin: ISSUER }, 403, 'origin'),
  header(
    'whose Origin is in upper case',
    { origin: 'https://FRIENDS.EXAMPLE.COM:8443' },
    403,
    'origin',
  ),
  {
    name: 'from another origin with a malformed challenge',
    change: (good) =>
      withHeaders(withFields(good, startFields(RETURN, DB, 'a'.repeat(42))), {
        origin: OTHER_RETURN,
      }),
    status: 403,
    reason: 'origin',
  },
  fields('with a 42 character challenge', startFields(RETURN, DB, 'a'.repeat(42))),
  fields('with a 44 character challenge', startFields(RETURN, DB, 'a'.repeat(44))),
  fields('with a + in the challenge', startFields(RETURN, DB, `${'a'.repeat(42)}+`)),
];

describe('a start that is refused', () => {
  it.each(
    START_REFUSALS,
  )('a start $name gets a page of the service and counts for nothing acs-16.1', async ({
    change,
    status,
    reason,
  }) => {
    const h = await harness({
      step: 'password-and-steam',
      caps: { maxPendingBinds: 1, maxPendingBindsPerAddress: 1 },
    });
    const reply = await send(h, change(goodStart()));
    expectPage(reply, status, bindRefusedPage(reason));
    expectStepsUntouched(h);
    // The address's one start, and the service's one, are both still there.
    expect((await send(h, goodStart())).status).toBe(303);
  });

  it.each([
    'GET',
    'HEAD',
    'PUT',
    'OPTIONS',
  ])('a %s of the start is refused and counts for nothing acs-16.1', async (method) => {
    const h = await harness({ caps: { maxPendingBinds: 1, maxPendingBindsPerAddress: 1 } });
    const reply = await send(h, { method, path: '/bind', headers: { origin: RETURN } });
    expectPage(reply, 405, method === 'HEAD' ? '' : bindRefusedPage('request'), { allow: 'POST' });
    expectStepsUntouched(h);
    expect((await send(h, goodStart())).status).toBe(303);
  });

  it('a start with too long a body also closes the connection acs-16.1', async () => {
    const h = await harness();
    const reply = await send(h, padded(goodStart(), MAX_BIND_BODY_BYTES + 1));
    expect(reply.status).toBe(413);
    expect(reply.headers.connection).toBe('close');
  });

  it('a refusal cannot be framed, stored or reached by its opener acs-16.1', async () => {
    const h = await harness();
    const { headers } = await send(h, withHeaders(goodStart(), { origin: 'null' }));
    expect(headers['cross-origin-opener-policy']).toBe('same-origin');
    expect(headers['x-frame-options']).toBe('DENY');
    expect(headers['cache-control']).toBe('no-store');
    expect(headers['content-security-policy']).toContain("frame-ancestors 'none'");
  });
});

const LOOPBACK_RETURNS = ['http://localhost:3000', 'http://127.0.0.1:3000', 'http://[::1]:3000'];

describe('a loopback return', () => {
  it.each(LOOPBACK_RETURNS)('%s starts a bind on the local profile acs-16.1', async (spelling) => {
    const h = await harness({ loopback: true });
    const reply = await send(h, goodStart(spelling));
    expect(reply.status).toBe(303);
    expectCookie(reply, idOf(reply), '600');
  });

  it.each(LOOPBACK_RETURNS)('%s is refused on every other profile acs-16.1', async (spelling) => {
    const h = await harness({ loopback: false });
    expectPage(await send(h, goodStart(spelling)), 400, bindRefusedPage('address'));
  });

  it.each([
    'http://192.168.1.10:3000',
    'http://friends.example.com:3000',
    'https://192.168.1.10:3000',
  ])('%s is refused on the local profile too acs-16.1', async (other) => {
    const h = await harness({ loopback: true });
    expectPage(await send(h, goodStart(other)), 400, bindRefusedPage('address'));
  });
});

describe('a request that is not for the bind', () => {
  it.each([
    { name: 'the start with a query', change: { path: '/bind?x=1' } },
    { name: 'the start with a closing slash', change: { path: '/bind/' } },
    { name: 'a longer word', change: { path: '/binds' } },
    { name: 'a 42 character id', change: { path: `/bind/${'a'.repeat(42)}` } },
    { name: 'a 44 character id', change: { path: `/bind/${'a'.repeat(44)}` } },
    { name: 'the page with a query', change: { path: `/bind/${'a'.repeat(43)}?x` } },
    { name: 'the consent with a query', change: { path: `/bind/${'a'.repeat(43)}/consent?x` } },
    { name: 'a path below the consent', change: { path: `/bind/${'a'.repeat(43)}/consent/x` } },
    { name: 'another host', change: { headers: { ...goodStart().headers, host: 'example.test' } } },
  ])('$name goes to the next handler, body unread and no header set acs-16.1', async ({
    change,
  }) => {
    const h = await harness({ caps: { maxPendingBindsPerAddress: 1 } });
    const call = { ...goodStart(), ...change };
    const reply = await send(h, call);
    expect(reply.status).toBe(418);
    expect(reply.body).toBe(`fallback:${call.body}`);
    expect(contentHeaders(reply)).toEqual({ 'content-type': 'text/plain' });
    expect(h.left).toEqual([[]]);
    expect((await send(h, goodStart())).status).toBe(303);
  });

  it('a target over 2048 characters goes to the next handler, one of 2048 does not acs-16.1', async () => {
    const h = await harness({ step: 'steam' });
    const jar = newJar();
    const id = await startBind(h, jar);
    const reply = steamReply(await sentToSteam(h, jar, id));
    const head = `${reply.path}&pad=`;
    const ofLength = (length: number): Call => ({
      ...reply,
      path: head + 'x'.repeat(length - head.length),
    });
    expect((await visit(h, jar, ofLength(2049))).status).toBe(418);
    expect(h.left).toEqual([[]]);
    expect(h.steam.completions).toEqual([]);
    h.steam.script.push({ kind: 'not-owned' });
    expect((await visit(h, jar, ofLength(2048))).status).toBe(403);
    expect(h.steam.completions).toHaveLength(1);
  });
});

describe('a start that is accepted', () => {
  it('goes to the page of its own bind with one cookie for that path alone acs-16.1', async () => {
    const h = await harness({ step: 'password-and-steam' });
    const reply = await present(h, '', goodStart());
    const id = idOf(reply);
    expectRedirect(reply, `/bind/${id}`);
    const { value } = expectCookie(reply, id, '600');
    expect(value).not.toBe('');
    expect(decodeURIComponent(value)).not.toContain('friends.example.com');
    expectStepsUntouched(h);
  });

  it('marks the cookie Secure only when the service is on https acs-16.1', async () => {
    const h = await harness({ issuer: 'http://localhost:4455' });
    const reply = await send(h, goodStart());
    expect(reply.status).toBe(303);
    expectCookie(reply, idOf(reply), '600', false);
  });

  it('gives every bind an id of its own acs-16.1', async () => {
    const h = await harness();
    const ids = [await startBind(h, newJar()), await startBind(h, newJar())];
    expect(new Set(ids).size).toBe(2);
  });

  it.each([
    { name: 'saying it is a top-level navigation', mode: 'navigate', dest: 'document' },
    { name: 'stating its mode alone', mode: 'navigate', dest: undefined },
    { name: 'stating its destination alone', mode: undefined, dest: 'document' },
  ])('takes a start $name acs-16.1', async ({ mode, dest }) => {
    const h = await harness();
    const call = withHeaders(goodStart(), {
      ...(mode === undefined ? {} : { 'sec-fetch-mode': mode }),
      ...(dest === undefined ? {} : { 'sec-fetch-dest': dest }),
    });
    expect((await send(h, call)).status).toBe(303);
  });

  it('takes the form type with a charset, and the host in upper case acs-16.1', async () => {
    const h = await harness();
    const typed = withHeaders(goodStart(), { 'content-type': `${FORM_TYPE}; charset=UTF-8` });
    expect((await send(h, typed)).status).toBe(303);
    const hosted = withHeaders(goodStart(), { host: 'AUTH.example.test' });
    expect((await send(h, hosted)).status).toBe(303);
  });
});

// ---- the sign-in by password ----

interface PostRefusal {
  readonly name: string;
  readonly change: (good: Call) => Call;
  readonly status: number;
  readonly body: () => string;
}

const refusedAs = (reason: BindRefusal) => () => bindRefusedPage(reason);

/** What both of the service's own forms refuse before they read a field. */
const OWN_FORM_REFUSALS: readonly PostRefusal[] = [
  {
    name: 'without an Origin',
    change: (good) => withoutHeader(good, 'origin'),
    status: 403,
    body: refusedAs('origin'),
  },
  ...['null', RETURN, `${ISSUER}:8443`, 'http://auth.example.test'].map((origin) => ({
    name: `whose Origin is ${origin}`,
    change: (good: Call) => withHeaders(good, { origin }),
    status: 403,
    body: refusedAs('origin'),
  })),
  {
    name: 'without a media type',
    change: (good) => withoutHeader(good, 'content-type'),
    status: 415,
    body: refusedAs('request'),
  },
  {
    name: 'sent as text',
    change: (good) => withHeaders(good, { 'content-type': 'text/plain' }),
    status: 415,
    body: refusedAs('request'),
  },
  {
    name: 'with a body one byte over the limit',
    change: (good) => padded(good, MAX_BIND_BODY_BYTES + 1),
    status: 413,
    body: refusedAs('request'),
  },
];

const fieldsRefused = (name: string, list: Fields): PostRefusal => ({
  name,
  change: (good) => withFields(good, list),
  status: 400,
  body: refusedAs('request'),
});

const PASSWORD_REFUSALS: readonly PostRefusal[] = [
  ...OWN_FORM_REFUSALS,
  {
    name: 'from an unknown source address',
    change: (good) => ({ ...good, source: null }),
    status: 400,
    body: refusedAs('request'),
  },
  fieldsRefused('with two emails', [
    ['email', EMAIL],
    ['email', EMAIL],
    ['password', TYPED],
  ]),
  fieldsRefused('with two passwords', [
    ['email', EMAIL],
    ['password', TYPED],
    ['password', TYPED],
  ]),
  fieldsRefused('without an email', [['password', TYPED]]),
  fieldsRefused('without a password', [['email', EMAIL]]),
];

describe('signing in by password', () => {
  it('the page of a new bind is the form that posts to it acs-16.3', async () => {
    const h = await harness();
    const jar = newJar();
    const id = await startBind(h, jar);
    expectPage(await visit(h, jar, page(id)), 200, signInPage({ action: `/bind/${id}` }));
    expectStepsUntouched(h);
  });

  it.each(
    PASSWORD_REFUSALS,
  )('a password post $name checks no password and leaves the bind live acs-16.3', async ({
    change,
    status,
    body,
  }) => {
    const h = await harness();
    const jar = newJar();
    const id = await startBind(h, jar);
    expectPage(await visit(h, jar, change(passwordPost(id))), status, body());
    expect(h.password.attempts).toEqual([]);
    await signInByPassword(h, jar, id);
  });

  it('a password post without the cookie of the bind checks no password acs-16.3', async () => {
    const h = await harness();
    const jar = newJar();
    const id = await startBind(h, jar);
    expectEnded(await present(h, '', passwordPost(id)));
    expect(h.password.attempts).toEqual([]);
    await signInByPassword(h, jar, id);
  });

  it('a body exactly at the limit is read, its unknown field ignored acs-16.3', async () => {
    const h = await harness();
    const jar = newJar();
    const id = await startBind(h, jar);
    h.password.script.push(SIGNED_IN);
    const reply = await visit(h, jar, padded(passwordPost(id), MAX_BIND_BODY_BYTES));
    expectRedirect(reply, `/bind/${id}`);
    expect(h.password.attempts).toEqual([[EMAIL, TYPED, ADDRESS]]);
  });

  it('the step is asked once, with the email, the password and the source address acs-16.3', async () => {
    const h = await harness();
    const jar = newJar();
    const id = await startBind(h, jar);
    h.password.script.push(SIGNED_IN);
    await visit(h, jar, { ...passwordPost(id), source: SECOND_ADDRESS });
    expect(h.password.attempts).toEqual([[EMAIL, TYPED, SECOND_ADDRESS]]);
  });

  it.each([
    { kind: 'refused', status: 400 },
    { kind: 'locked', status: 429 },
    { kind: 'busy', status: 503 },
  ] as const)('a $kind password shows the form with its notice and leaves the bind live acs-16.3', async ({
    kind,
    status,
  }) => {
    const h = await harness();
    const jar = newJar();
    const id = await startBind(h, jar);
    h.password.script.push({ kind });
    const reply = await visit(h, jar, passwordPost(id));
    expectPage(reply, status, signInPage({ action: `/bind/${id}`, notice: kind }));
    await signInByPassword(h, jar, id);
    expectPage(await visit(h, jar, page(id)), 200, consentPageOf(id));
  });

  it('an account without the game gets that page, and another can still sign in acs-16.3', async () => {
    const h = await harness();
    const jar = newJar();
    const id = await startBind(h, jar);
    h.password.script.push({ kind: 'not-owned' });
    expectPage(await visit(h, jar, passwordPost(id)), 403, notOwnedPage());
    await signInByPassword(h, jar, id);
    expectPage(await visit(h, jar, page(id)), 200, consentPageOf(id));
  });

  it('a sign-in goes back to the bind with a new cookie that ends when the first does acs-16.3', async () => {
    const h = await harness();
    const jar = newJar();
    const id = await startBind(h, jar);
    const first = cookieValueOf(jar, id);
    clock += 100;
    h.password.script.push(SIGNED_IN);
    const reply = await visit(h, jar, passwordPost(id));
    expectRedirect(reply, `/bind/${id}`);
    expect(expectCookie(reply, id, '500').value).not.toBe(first);
  });

  it('a signed-in bind asks for consent, naming the address and the database acs-16.3', async () => {
    const h = await harness();
    const { id, jar } = await signedInBind(h);
    const reply = await visit(h, jar, page(id));
    expectPage(reply, 200, consentPageOf(id, 'friends.example.com:8443', DB));
  });

  it('the consent names the default port of a return without one acs-16.3', async () => {
    const h = await harness();
    const jar = newJar();
    const id = await startBind(h, jar, 'https://friends.example.com');
    await signInByPassword(h, jar, id);
    const reply = await visit(h, jar, page(id));
    expectPage(reply, 200, consentPageOf(id, 'friends.example.com:443'));
  });

  it('a second password post of a signed-in bind asks the step nothing acs-16.3', async () => {
    const h = await harness();
    const { id, jar } = await signedInBind(h);
    expectRedirect(await visit(h, jar, passwordPost(id)), `/bind/${id}`);
    expect(h.password.attempts).toHaveLength(1);
  });

  it('a password-only service leaves the path of a Steam reply to the next handler acs-16.3', async () => {
    const h = await harness();
    const jar = newJar();
    const id = await startBind(h, jar);
    const call = { method: 'GET', path: `/bind/${id}/steam?state=x`, headers: {} };
    expect((await visit(h, jar, call)).status).toBe(418);
  });
});

// ---- the sign-in through Steam ----

interface SentToSteam {
  readonly id: string;
  readonly jar: Jar;
  readonly returnTo: string;
}

async function steamBind(h: Harness): Promise<SentToSteam> {
  const jar = newJar();
  const id = await startBind(h, jar);
  const returnTo = await sentToSteam(h, jar, id);
  return { id, jar, returnTo };
}

describe('signing in through Steam', () => {
  it('the page of a new bind goes to Steam, to come back to this bind acs-16.3', async () => {
    const h = await harness({ step: 'steam' });
    const jar = newJar();
    const id = await startBind(h, jar);
    const reply = await visit(h, jar, page(id));
    expect(h.steam.loginUrls).toHaveLength(1);
    const returnTo = h.steam.loginUrls[0]!;
    expectRedirect(reply, steamLoginFor(returnTo));
    const head = `${ISSUER}/bind/${id}/steam?state=`;
    expect(returnTo.slice(0, head.length)).toBe(head);
    expect(returnTo.slice(head.length)).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it('the state of one bind is not the state of another acs-16.3', async () => {
    const h = await harness({ step: 'steam' });
    const states = [await steamBind(h), await steamBind(h)].map(({ returnTo }) =>
      new URL(returnTo).searchParams.get('state'),
    );
    expect(new Set(states).size).toBe(2);
  });

  it('a reply is decided on its query, the address it was sent with and the state acs-16.3', async () => {
    const h = await harness({ step: 'steam' });
    const { jar, returnTo } = await steamBind(h);
    const state = new URL(returnTo).searchParams.get('state')!;
    h.steam.script.push(STEAM_SIGNED_IN);
    await visit(h, jar, steamReply(returnTo));
    expect(h.steam.completions).toEqual([
      {
        pairs: [
          ['state', state],
          ['openid.mode', 'id_res'],
          ['openid.sig', 'abc+d='],
        ],
        expected: { returnTo, state },
      },
    ]);
  });

  it('a reply that signs in leads to the consent, with the same expiry acs-16.3', async () => {
    const h = await harness({ step: 'steam' });
    const { id, jar, returnTo } = await steamBind(h);
    clock += 100;
    h.steam.script.push(STEAM_SIGNED_IN);
    const reply = await visit(h, jar, steamReply(returnTo));
    expectRedirect(reply, `/bind/${id}`);
    expectCookie(reply, id, '500');
    expectPage(await visit(h, jar, page(id)), 200, consentPageOf(id));
  });

  it('a player without the game gets that page, and another reply can still sign in acs-16.3', async () => {
    const h = await harness({ step: 'steam' });
    const { id, jar, returnTo } = await steamBind(h);
    h.steam.script.push({ kind: 'not-owned' }, STEAM_SIGNED_IN);
    expectPage(await visit(h, jar, steamReply(returnTo)), 403, notOwnedPage());
    expectRedirect(await visit(h, jar, steamReply(returnTo)), `/bind/${id}`);
    expectPage(await visit(h, jar, page(id)), 200, consentPageOf(id));
  });

  it.each([
    { kind: 'refused', status: 400, body: () => bindEndedPage() },
    { kind: 'unavailable', status: 503, body: () => unavailablePage() },
  ] as const)('a reply that is $kind ends the bind, and Steam is not asked again acs-16.3', async ({
    kind,
    status,
    body,
  }) => {
    const h = await harness({ step: 'password-and-steam' });
    const { id, jar, returnTo } = await steamBind(h);
    const old = copyOf(jar);
    h.steam.script.push({ kind }, STEAM_SIGNED_IN);
    const reply = await visit(h, jar, steamReply(returnTo));
    expectPage(reply, status, body(), { 'set-cookie': reply.headers['set-cookie'] });
    expectCleared(reply, id);

    const asked = h.steam.loginUrls.length;
    expectEnded(await visit(h, old, steamReply(returnTo)));
    expectEnded(await visit(h, old, page(id)));
    expectEnded(await visit(h, old, passwordPost(id)));
    expect(h.steam.completions).toHaveLength(1);
    expect(h.steam.loginUrls).toHaveLength(asked);
    expect(h.password.attempts).toEqual([]);
  });

  it.each([
    { name: 'the signed-in cookie', stale: false },
    { name: 'the cookie from before the sign-in', stale: true },
  ])('a second load of a good reply with $name goes on without asking Steam acs-16.3', async ({
    stale,
  }) => {
    const h = await harness({ step: 'steam' });
    const { id, jar, returnTo } = await steamBind(h);
    const old = copyOf(jar);
    h.steam.script.push(STEAM_SIGNED_IN);
    await visit(h, jar, steamReply(returnTo));
    clock += 30;
    const browser = stale ? old : jar;
    const again = await visit(h, browser, steamReply(returnTo));
    expectRedirect(again, `/bind/${id}`);
    expectCookie(again, id, '570');
    expect(h.steam.completions).toHaveLength(1);
    expectPage(await visit(h, browser, page(id)), 200, consentPageOf(id));
  });

  it.each<SteamSignInOutcome>([
    STEAM_SIGNED_IN,
    { kind: 'not-owned' },
    { kind: 'refused' },
    { kind: 'unavailable' },
  ])('two replies at once ask Steam once and get one answer: $kind acs-16.3', async (outcome) => {
    const h = await harness({ step: 'steam' });
    const { jar, returnTo } = await steamBind(h);
    const decision = deferred<SteamSignInOutcome>();
    h.steam.script.push(decision.promise);
    const first = visit(h, copyOf(jar), steamReply(returnTo));
    await h.steam.called.reached(1);
    const second = visit(h, copyOf(jar), steamReply(returnTo));
    // The start, the page and both replies.
    await h.taken.reached(4);
    decision.resolve(outcome);
    const [one, two] = await Promise.all([first, second]);
    expect(h.steam.completions).toHaveLength(1);
    expect(two.status).toBe(one.status);
    expect(two.body).toBe(one.body);
    expect(contentHeaders(two)).toEqual(contentHeaders(one));
    expect(one.status).toBe(
      { 'signed-in': 303, 'not-owned': 403, refused: 400, unavailable: 503 }[outcome.kind],
    );
  });

  it('a reply without the cookie of the bind asks Steam nothing and ends nothing acs-16.3', async () => {
    const h = await harness({ step: 'steam' });
    const { id, jar, returnTo } = await steamBind(h);
    expectEnded(await present(h, '', steamReply(returnTo)));
    expect(h.steam.completions).toEqual([]);
    h.steam.script.push(STEAM_SIGNED_IN);
    expectRedirect(await visit(h, jar, steamReply(returnTo)), `/bind/${id}`);
  });
});

/** Resolves once what is ready to run has run. */
function settled(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

interface OtherReply {
  readonly id: string;
  /** The browser that holds a copy of the cookie from before the sign-in. */
  readonly before: Jar;
  /** That browser once it has the answer to the other reply. */
  readonly after: Jar;
  readonly reply: Reply;
}

/**
 * Signs a bind in through Steam and brings another reply with the cookie from before the sign-in:
 * while the first reply is being decided, or once it has signed in. `outcome` is what the step
 * says about it.
 */
async function bringOtherReply(
  h: Harness,
  during: boolean,
  outcome: SteamSignInOutcome,
): Promise<OtherReply> {
  const { id, jar, returnTo } = await steamBind(h);
  const before = copyOf(jar);
  const after = copyOf(jar);
  const decision = deferred<SteamSignInOutcome>();
  h.steam.script.push(decision.promise, outcome);
  const first = visit(h, jar, steamReply(returnTo));
  await h.steam.called.reached(1);
  let other: Promise<Reply> | undefined;
  if (during) {
    other = visit(h, after, otherSteamReply(returnTo));
    // The start, the page and both replies.
    await h.taken.reached(4);
    await settled();
    expect(h.steam.completions).toHaveLength(1);
  }
  decision.resolve(STEAM_SIGNED_IN);
  expectRedirect(await first, `/bind/${id}`);
  const reply = await (other ?? visit(h, after, otherSteamReply(returnTo)));
  expect(h.steam.completions).toHaveLength(2);
  expect(h.steam.completions[1]!.pairs).toContainEqual(['openid.sig', 'other']);
  return { id, before, after, reply };
}

describe('another reply than the one that signs the bind in', () => {
  const ORDERS = [
    { name: 'sent after the sign-in', during: false },
    { name: 'sent while the first is decided', during: true },
  ];

  it.each(ORDERS)('$name and refused, gets no cookie and no code acs-16.3', async ({ during }) => {
    const h = await harness({ step: 'steam' });
    const { id, before, reply } = await bringOtherReply(h, during, { kind: 'refused' });
    expectPage(reply, 400, bindEndedPage(), { 'set-cookie': reply.headers['set-cookie'] });
    expectCleared(reply, id);
    expect(setCookies(reply)[0]!.value).toBe('');
    expectEnded(await visit(h, before, consentPost(id)));
  });

  it.each(ORDERS)('$name, signs in the account it stands for acs-16.3', async ({ during }) => {
    const h = await harness({ step: 'steam' });
    const { id, after, reply } = await bringOtherReply(h, during, OTHER_STEAM_SIGNED_IN);
    expectRedirect(reply, `/bind/${id}`);
    const continued = await visit(h, after, consentPost(id));
    expect(await redeemedAccounts(h, continued)).toEqual([OTHER_STEAM_SIGNED_IN.sub]);
  });

  it('is asked of Steam after a first one that failed acs-16.3', async () => {
    const h = await harness({ step: 'steam' });
    const { id, jar, returnTo } = await steamBind(h);
    const decision = Promise.withResolvers<SteamSignInOutcome>();
    h.steam.script.push(decision.promise, STEAM_SIGNED_IN);
    const first = visit(h, copyOf(jar), steamReply(returnTo));
    await h.steam.called.reached(1);
    const other = visit(h, jar, otherSteamReply(returnTo));
    await h.taken.reached(4);
    decision.reject(new TypeError('no answer'));
    expect((await first).status).toBe(500);
    expectRedirect(await other, `/bind/${id}`);
    expect(h.steam.completions).toHaveLength(2);
    expect(h.lines.splice(0)).toHaveLength(1);
  });

  it('asks Steam nothing when the first one ended the bind acs-16.3', async () => {
    const h = await harness({ step: 'steam' });
    const { jar, returnTo } = await steamBind(h);
    const decision = deferred<SteamSignInOutcome>();
    h.steam.script.push(decision.promise, STEAM_SIGNED_IN);
    const first = visit(h, copyOf(jar), steamReply(returnTo));
    await h.steam.called.reached(1);
    const other = visit(h, copyOf(jar), otherSteamReply(returnTo));
    await h.taken.reached(4);
    decision.resolve({ kind: 'refused' });
    expect((await first).status).toBe(400);
    expectEnded(await other);
    expect(h.steam.completions).toHaveLength(1);
  });

  it('is decided alone when two of them wait for the first acs-16.3', async () => {
    const h = await harness({ step: 'steam' });
    const { jar, returnTo } = await steamBind(h);
    const decisions = [deferred<SteamSignInOutcome>(), deferred<SteamSignInOutcome>()];
    h.steam.script.push(...decisions.map(({ promise }) => promise), { kind: 'not-owned' });
    const third = { ...steamReply(returnTo), path: `${steamReply(returnTo).path}&x=3` };
    const replies = [visit(h, copyOf(jar), steamReply(returnTo))];
    await h.steam.called.reached(1);
    replies.push(visit(h, copyOf(jar), otherSteamReply(returnTo)), visit(h, copyOf(jar), third));
    await h.taken.reached(5);
    decisions[0]!.resolve({ kind: 'not-owned' });
    await h.steam.called.reached(2);
    await settled();
    expect(h.steam.completions).toHaveLength(2);
    decisions[1]!.resolve({ kind: 'not-owned' });
    for (const reply of await Promise.all(replies)) expectPage(reply, 403, notOwnedPage());
    expect(h.steam.completions).toHaveLength(3);
  });

  it.each([
    { name: 'in another order', query: 'openid.sig=abc%2Bd%3D&openid.mode=id_res' },
    { name: 'with a value in upper case', query: 'openid.mode=id_res&openid.sig=ABC%2Bd%3D' },
    { name: 'escaped in lower case', query: 'openid.mode=id_res&openid.sig=abc%2bd%3d' },
  ])('is the same query $name, and Steam is asked about it acs-16.3', async ({ query }) => {
    const h = await harness({ step: 'steam' });
    const { jar, returnTo } = await steamBind(h);
    const before = copyOf(jar);
    h.steam.script.push(STEAM_SIGNED_IN, { kind: 'not-owned' });
    expect((await visit(h, jar, steamReply(returnTo))).status).toBe(303);
    const path = `${returnTo.slice(ISSUER.length)}&${query}`;
    const reply = await visit(h, before, { method: 'GET', path, headers: {} });
    expectPage(reply, 403, notOwnedPage());
    expect(h.steam.completions).toHaveLength(2);
  });

  it('is the one remembered once it signs in, for a second load of it acs-16.3', async () => {
    const h = await harness({ step: 'steam' });
    const { id, before } = await bringOtherReply(h, false, OTHER_STEAM_SIGNED_IN);
    const returnTo = h.steam.loginUrls.at(-1)!;
    expectRedirect(await visit(h, before, otherSteamReply(returnTo)), `/bind/${id}`);
    expect(h.steam.completions).toHaveLength(2);
    const continued = await visit(h, before, consentPost(id));
    expect(await redeemedAccounts(h, continued)).toEqual([OTHER_STEAM_SIGNED_IN.sub]);
  });

  it('leaves the first to be asked of Steam again once it signs in acs-16.3', async () => {
    const h = await harness({ step: 'steam' });
    const { before } = await bringOtherReply(h, false, OTHER_STEAM_SIGNED_IN);
    const returnTo = h.steam.loginUrls.at(-1)!;
    h.steam.script.push({ kind: 'not-owned' });
    expectPage(await visit(h, before, steamReply(returnTo)), 403, notOwnedPage());
    expect(h.steam.completions).toHaveLength(3);
  });
});

describe('a service with both steps', () => {
  it('a bind signed in by password asks Steam about no reply acs-16.3', async () => {
    const h = await harness({ step: 'password-and-steam' });
    const { id, jar, returnTo } = await steamBind(h);
    await signInByPassword(h, jar, id);
    for (const call of [steamReply(returnTo), otherSteamReply(returnTo)]) {
      expectRedirect(await visit(h, jar, call), `/bind/${id}`);
    }
    expect(h.steam.completions).toEqual([]);
    const continued = await visit(h, jar, consentPost(id));
    expect(await redeemedAccounts(h, continued)).toEqual([SIGNED_IN.sub]);
  });

  it('the form of a bind carries the Steam link acs-16.3', async () => {
    const h = await harness({ step: 'password-and-steam' });
    const jar = newJar();
    const id = await startBind(h, jar);
    const reply = await visit(h, jar, page(id));
    const steam = steamLoginFor(h.steam.loginUrls[0]!);
    expectPage(reply, 200, signInPage({ action: `/bind/${id}`, steam }));
  });

  it('a wrong password keeps the Steam link beside the notice acs-16.3', async () => {
    const h = await harness({ step: 'password-and-steam' });
    const { id, jar, returnTo } = await steamBind(h);
    h.password.script.push({ kind: 'refused' });
    const reply = await visit(h, jar, passwordPost(id));
    const steam = steamLoginFor(returnTo);
    expectPage(reply, 400, signInPage({ action: `/bind/${id}`, notice: 'refused', steam }));
  });

  it('a Steam reply signs in beside the password form acs-16.3', async () => {
    const h = await harness({ step: 'password-and-steam' });
    const { id, jar, returnTo } = await steamBind(h);
    h.steam.script.push(STEAM_SIGNED_IN);
    expectRedirect(await visit(h, jar, steamReply(returnTo)), `/bind/${id}`);
    expectPage(await visit(h, jar, page(id)), 200, consentPageOf(id));
    expect(h.password.attempts).toEqual([]);
  });
});

describe('a sign-in step that fails', () => {
  it.each([
    'password',
    'steam',
  ] as const)('the %s step rejecting is the failed page and one line without its message', async (step) => {
    const h = await harness({ step });
    const jar = newJar();
    const id = await startBind(h, jar);
    const failure = new TypeError(`${RETURN} ${DB} ${CHALLENGE}`);
    let call = passwordPost(id);
    if (step === 'steam') call = steamReply(await sentToSteam(h, jar, id));
    h.password.script.push(failure);
    h.steam.script.push(failure);
    const reply = await visit(h, jar, call);
    expect(reply.status).toBe(500);
    expect(reply.body).toBe(bindRefusedPage('failed'));
    expect(reply.headers.location).toBeUndefined();
    const lines = h.lines.splice(0);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^account-service: bind failed at=\S+ error=TypeError$/);
  });
});

describe('a ticket issuer that rejects', () => {
  it('is a 500 and one line without its message, and the code stays refused acs-16.4', async () => {
    const h = await harness();
    const { id, jar } = await signedInBind(h);
    const continued = await visit(h, jar, consentPost(id));
    h.issueTicket.mockRejectedValueOnce(new TypeError(`${RETURN} ${DB} ${CHALLENGE}`));
    const failed = await redeem(h, continued);
    expect(failed.status).toBe(500);
    expect(JSON.parse(failed.body)).toEqual({ error: 'server_error' });
    const again = await redeem(h, continued);
    expect(again.status).toBe(403);
    expect(JSON.parse(again.body)).toEqual({ error: 'code_refused' });
    expect(h.issueTicket).toHaveBeenCalledTimes(1);
    h.issueTicket.mockClear();
    const lines = h.lines.splice(0);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^account-service: bind failed at=\S+ error=TypeError$/);
  });
});

// ---- methods ----

describe('a method a page does not take', () => {
  it.each([
    { route: 'the page', suffix: '', step: 'password', allow: 'GET, POST', also: [] },
    {
      route: 'the page without a password',
      suffix: '',
      step: 'steam',
      allow: 'GET',
      also: ['POST'],
    },
    {
      route: 'the Steam reply',
      suffix: '/steam?state=x',
      step: 'steam',
      allow: 'GET',
      also: ['POST'],
    },
    { route: 'the consent', suffix: '/consent', step: 'password', allow: 'POST', also: ['GET'] },
  ] as const)('$route answers 405 and names what it takes acs-16.3', async ({
    suffix,
    step,
    allow,
    also,
  }) => {
    const h = await harness({ step });
    const jar = newJar();
    const id = await startBind(h, jar);
    for (const method of ['HEAD', 'PUT', 'OPTIONS', ...also]) {
      const call = { method, path: `/bind/${id}${suffix}`, headers: { origin: ISSUER } };
      const body = method === 'HEAD' ? '' : bindRefusedPage('request');
      expectPage(await visit(h, jar, call), 405, body, { allow });
    }
    expectStepsUntouched(h);
  });
});

// ---- the consent ----

const CONSENT_REFUSALS: readonly PostRefusal[] = [
  ...OWN_FORM_REFUSALS,
  {
    name: 'with an unknown field in a body exactly at the limit',
    change: (good) => padded(good, MAX_BIND_BODY_BYTES),
    status: 400,
    body: refusedAs('request'),
  },
  fieldsRefused('without an answer', []),
  fieldsRefused('with two answers', [
    ['answer', 'continue'],
    ['answer', 'continue'],
  ]),
  fieldsRefused('with another answer', [['answer', 'yes']]),
  fieldsRefused('with a field of another name', [
    ['answer', 'continue'],
    ['return', OTHER_RETURN],
  ]),
];

describe('the consent', () => {
  it.each(
    CONSENT_REFUSALS,
  )('a consent $name sends the player nowhere and leaves the bind live acs-16.3', async ({
    change,
    status,
    body,
  }) => {
    const h = await harness();
    const { id, jar } = await signedInBind(h);
    expectPage(await visit(h, jar, change(consentPost(id))), status, body());
    const reply = await visit(h, jar, consentPost(id));
    expect(reply.status).toBe(303);
    expect(reply.headers.location).toMatch(CONTINUED);
  });

  it('Continue goes to the server with a code and clears the cookie acs-16.3', async () => {
    const h = await harness();
    const { id, jar } = await signedInBind(h);
    const reply = await visit(h, jar, consentPost(id));
    expect(reply.status).toBe(303);
    expect(reply.headers.location).toMatch(CONTINUED);
    expect(reply.headers['cache-control']).toBe('no-store');
    expectCleared(reply, id);
  });

  it('Cancel goes to the server with a refusal and clears the cookie acs-16.3', async () => {
    const h = await harness();
    const { id, jar } = await signedInBind(h);
    const reply = await visit(h, jar, consentPost(id, 'cancel'));
    expectRedirect(reply, 'https://friends.example.com:8443/bind-return#error=access_denied');
    expectCleared(reply, id);
  });

  it('a bind signed in through Steam continues the same way acs-16.3', async () => {
    const h = await harness({ step: 'steam' });
    const { id, jar, returnTo } = await steamBind(h);
    h.steam.script.push(STEAM_SIGNED_IN);
    await visit(h, jar, steamReply(returnTo));
    const reply = await visit(h, jar, consentPost(id));
    expect(reply.status).toBe(303);
    expect(reply.headers.location).toMatch(CONTINUED);
  });

  it.each([
    'continue',
    'cancel',
  ] as const)('%s before signing in sends nothing to the server, and the bind stays live acs-16.3', async (answer) => {
    const h = await harness();
    const jar = newJar();
    const id = await startBind(h, jar);
    expectEnded(await visit(h, jar, consentPost(id, answer)));
    await signInByPassword(h, jar, id);
    expectPage(await visit(h, jar, page(id)), 200, consentPageOf(id));
  });
});

// ---- one code for a bind ----

describe('a bind that is over', () => {
  it('a second Continue within 60 seconds gets the first answer again acs-16.6', async () => {
    const h = await harness();
    const { id, jar } = await signedInBind(h);
    const old = copyOf(jar);
    const first = await visit(h, jar, consentPost(id));
    expect(first.headers.location).toMatch(CONTINUED);
    clock += 59;
    expectRedirect(await visit(h, copyOf(old), consentPost(id)), first.headers.location!);
  });

  it('a second Continue clears the cookie too acs-16.6', async () => {
    const h = await harness();
    const { id, jar } = await signedInBind(h);
    const first = await visit(h, copyOf(jar), consentPost(id));
    const again = await visit(h, jar, consentPost(id));
    expectRedirect(again, first.headers.location!);
    expectCleared(again, id);
  });

  it('two Continue presses give one code at most while the clock moves at every read acs-16.6', async () => {
    let ticking = false;
    const h = await harness({
      now: () => {
        const at = clock;
        if (ticking) clock += 1;
        return at;
      },
    });
    const around = (second: number): number[] =>
      Array.from({ length: 16 }, (_unused, n) => second - 10 + n);
    // When the two presses come, in seconds of the bind; undefined is straight after the first.
    const presses: ReadonlyArray<readonly [number, number | undefined]> = [
      ...around(BIND_TTL_SECONDS).map((at) => [at, undefined] as const),
      ...around(BIND_TTL_SECONDS).map((at) => [100, at] as const),
      ...around(BIND_TTL_SECONDS).map((at) => [560, at] as const),
      ...around(100 + BIND_CODE_TTL_SECONDS).map((at) => [100, at] as const),
    ];
    let repeated = 0;
    let base = T0;
    for (const [first, second] of presses) {
      clock = base;
      const { id, jar } = await signedInBind(h);
      ticking = true;
      clock = base + first;
      const one = await visit(h, copyOf(jar), consentPost(id));
      if (second !== undefined) clock = base + second;
      const two = await visit(h, copyOf(jar), consentPost(id));
      ticking = false;
      for (const reply of [one, two]) {
        if (reply.status === 303) expect(reply.headers.location).toMatch(CONTINUED);
        else expectEnded(reply);
      }
      if (two.status === 303) {
        expect(two.headers.location, `pressed at ${first} and ${second}`).toBe(
          one.headers.location,
        );
        repeated += 1;
      }
      base += 10 * BIND_TTL_SECONDS;
    }
    expect(repeated).toBeGreaterThan(0);
  });

  it('a second Continue 60 seconds after the first gets no code acs-16.6', async () => {
    const h = await harness();
    const { id, jar } = await signedInBind(h);
    const old = copyOf(jar);
    expect((await visit(h, jar, consentPost(id))).headers.location).toMatch(CONTINUED);
    clock += 60;
    expectEnded(await visit(h, old, consentPost(id)));
  });

  it.each([
    ['continue', 'cancel'],
    ['cancel', 'continue'],
  ] as const)('after %s, %s repeats the first answer acs-16.6', async (one, two) => {
    const h = await harness();
    const { id, jar } = await signedInBind(h);
    const old = copyOf(jar);
    const first = await visit(h, jar, consentPost(id, one));
    expect(first.status).toBe(303);
    expectRedirect(await visit(h, old, consentPost(id, two)), first.headers.location!);
  });

  it('several Continue posts at once give one code acs-16.6', async () => {
    const h = await harness();
    const { id, jar } = await signedInBind(h);
    const replies = await Promise.all(
      Array.from({ length: 5 }, () => visit(h, copyOf(jar), consentPost(id))),
    );
    for (const reply of replies) expect(reply.headers.location).toMatch(CONTINUED);
    expect(new Set(replies.map((reply) => reply.headers.location)).size).toBe(1);
  });

  it.each([
    { name: 'its signed-in cookie', early: false },
    { name: 'its cookie from before the sign-in', early: true },
  ])('a continued bind cannot be opened or signed in to with $name acs-16.6', async ({ early }) => {
    const h = await harness();
    const { id, jar, before } = await signedInBind(h);
    const old = early ? before : copyOf(jar);
    expect((await visit(h, jar, consentPost(id))).status).toBe(303);
    expectEnded(await visit(h, old, page(id)));
    expectEnded(await visit(h, old, passwordPost(id)));
    expect(h.password.attempts).toHaveLength(1);
  });

  it('the cookie from before the sign-in gets no repeat of the code acs-16.6', async () => {
    const h = await harness();
    const { id, jar, before } = await signedInBind(h);
    expect((await visit(h, jar, consentPost(id))).status).toBe(303);
    expectEnded(await visit(h, before, consentPost(id)));
  });

  it('a continued bind is not opened again by a second load of its Steam reply acs-16.6', async () => {
    const h = await harness({ step: 'steam' });
    const { id, jar, returnTo } = await steamBind(h);
    const old = copyOf(jar);
    h.steam.script.push(STEAM_SIGNED_IN, STEAM_SIGNED_IN);
    await visit(h, jar, steamReply(returnTo));
    expect((await visit(h, jar, consentPost(id))).status).toBe(303);
    expectEnded(await visit(h, old, steamReply(returnTo)));
    expect(h.steam.completions).toHaveLength(1);
  });

  it('a password still being checked when the bind is continued signs nobody in acs-16.6', async () => {
    const h = await harness();
    const jar = newJar();
    const id = await startBind(h, jar);
    const slow = deferred<SignInOutcome>();
    h.password.script.push(slow.promise);
    const waiting = visit(h, copyOf(jar), passwordPost(id));
    await h.password.called.reached(1);
    await signInByPassword(h, jar, id);
    expect((await visit(h, jar, consentPost(id))).status).toBe(303);
    slow.resolve(SIGNED_IN);
    expectEnded(await waiting);
  });

  it.each([
    'continue',
    'cancel',
  ] as const)('a password half sent when %s ends the bind is not checked acs-16.6', async (answer) => {
    const h = await harness();
    const jar = newJar();
    const id = await startBind(h, jar);
    const call = passwordPost(id);
    const sendRest = sendHalf(h, cookiesFor(jar, call.path), call);
    // The start and the half-sent post.
    await h.taken.reached(2);
    await signInByPassword(h, jar, id);
    expect((await visit(h, jar, consentPost(id, answer))).status).toBe(303);
    expectEnded(await sendRest());
    // The one that signed in on the other connection.
    expect(h.password.attempts).toHaveLength(1);
  });
});

// ---- two accounts signed in to one bind ----

interface Player {
  readonly jar: Jar;
  readonly sub: string;
}

interface SharedBind {
  readonly id: string;
  readonly players: Readonly<Record<'A' | 'B', Player>>;
}

/** One bind in two browsers, each signed in to it with an account of its own. */
async function sharedBind(h: Harness, step: 'password' | 'steam'): Promise<SharedBind> {
  const jar = newJar();
  const id = await startBind(h, jar);
  const a = copyOf(jar);
  const b = copyOf(jar);
  if (step === 'password') {
    h.password.script.push(SIGNED_IN, OTHER_SIGNED_IN);
    expectRedirect(await visit(h, a, passwordPost(id)), `/bind/${id}`);
    expectRedirect(await visit(h, b, passwordPost(id)), `/bind/${id}`);
    return {
      id,
      players: { A: { jar: a, sub: SIGNED_IN.sub }, B: { jar: b, sub: OTHER_SIGNED_IN.sub } },
    };
  }
  const returnTo = await sentToSteam(h, jar, id);
  h.steam.script.push(STEAM_SIGNED_IN, OTHER_STEAM_SIGNED_IN);
  expectRedirect(await visit(h, a, steamReply(returnTo)), `/bind/${id}`);
  expectRedirect(await visit(h, b, otherSteamReply(returnTo)), `/bind/${id}`);
  return {
    id,
    players: {
      A: { jar: a, sub: STEAM_SIGNED_IN.sub },
      B: { jar: b, sub: OTHER_STEAM_SIGNED_IN.sub },
    },
  };
}

describe('a bind two accounts are signed in to', () => {
  const ORDERS = [
    { first: 'A', second: 'B' },
    { first: 'B', second: 'A' },
  ] as const;
  const PRESSES = (['password', 'steam'] as const).flatMap((step) =>
    ORDERS.flatMap((order) =>
      (['continue', 'cancel'] as const).map((answer) => ({ step, ...order, answer })),
    ),
  );

  it.each(
    PRESSES,
  )('by $step: $first continued, so $second pressing $answer gets no address acs-16.6', async ({
    step,
    first,
    second,
    answer,
  }) => {
    const h = await harness({ step });
    const { id, players } = await sharedBind(h, step);
    const winner = players[first];
    const other = players[second];
    // The other could have answered too, had it been first.
    expectPage(await visit(h, other.jar, page(id)), 200, consentPageOf(id));
    const continued = await visit(h, copyOf(winner.jar), consentPost(id));
    expect(continued.headers.location).toMatch(CONTINUED);
    clock += 59;
    expectEnded(await visit(h, other.jar, consentPost(id, answer)));
    // The one that answered is still told, and the one code there is stands for it.
    const again = await visit(h, winner.jar, consentPost(id));
    expectRedirect(again, continued.headers.location!);
    expect(await redeemedAccounts(h, again)).toEqual([winner.sub]);
  });

  it.each(ORDERS)('$first cancelled, so $second gets no code acs-16.6', async ({
    first,
    second,
  }) => {
    const h = await harness();
    const { id, players } = await sharedBind(h, 'password');
    expect((await visit(h, players[first].jar, consentPost(id, 'cancel'))).status).toBe(303);
    expectEnded(await visit(h, players[second].jar, consentPost(id)));
  });
});

// ---- a cookie of another bind, changed or expired ----

/** Another character of the cookie's alphabet at `index`. */
function changedAt(value: string, index: number): string {
  const other = value[index] === 'A' ? 'B' : 'A';
  return value.slice(0, index) + other + value.slice(index + 1);
}

describe('a cookie that is not good for the bind', () => {
  it.each([
    { name: 'under the name of the bind it is sent to', renamed: true },
    { name: 'under its own name', renamed: false },
  ])('the cookie of one bind is refused on every path of another, $name acs-16.6', async ({
    renamed,
  }) => {
    const h = await harness({ step: 'password-and-steam' });
    const a = await signedInBind(h);
    const b = await steamBind(h);
    const value = cookieValueOf(a.jar, a.id);
    const cookie = `_bind_${renamed ? b.id : a.id}=${value}`;
    for (const call of [
      page(b.id),
      passwordPost(b.id),
      steamReply(b.returnTo),
      consentPost(b.id),
      consentPost(b.id, 'cancel'),
    ]) {
      expectEnded(await present(h, cookie, call));
    }
    expect(h.password.attempts).toHaveLength(1);
    expect(h.steam.completions).toEqual([]);
    // Both binds go on as they stood.
    expectPage(await visit(h, a.jar, page(a.id)), 200, consentPageOf(a.id));
    await signInByPassword(h, b.jar, b.id);
  });

  it.each<{ readonly name: string; readonly change: (value: string) => string }>([
    { name: 'its first character changed', change: (v) => changedAt(v, 0) },
    {
      name: 'a character a third in changed',
      change: (v) => changedAt(v, Math.floor(v.length / 3)),
    },
    { name: 'its middle character changed', change: (v) => changedAt(v, v.length >> 1) },
    { name: 'a character near its end changed', change: (v) => changedAt(v, v.length - 5) },
    { name: 'its last character cut', change: (v) => v.slice(0, -1) },
    { name: 'half of it cut', change: (v) => v.slice(0, v.length >> 1) },
    { name: 'nothing in it', change: () => '' },
  ])('a cookie with $name is refused and the whole one still works acs-16.6', async ({
    change,
  }) => {
    const h = await harness();
    const { id, jar } = await signedInBind(h);
    const cookie = `_bind_${id}=${change(cookieValueOf(jar, id))}`;
    for (const call of [page(id), passwordPost(id), consentPost(id)]) {
      expectEnded(await present(h, cookie, call));
    }
    expect(h.password.attempts).toHaveLength(1);
    expect((await visit(h, jar, consentPost(id))).headers.location).toMatch(CONTINUED);
  });

  it('a cookie another start of the service signed is refused acs-16.6', async () => {
    const first = await harness();
    const second = await harness();
    const { id, jar } = await signedInBind(first);
    expectEnded(await visit(second, copyOf(jar), page(id)));
    expectEnded(await visit(second, copyOf(jar), consentPost(id)));
    expect((await visit(first, jar, page(id))).status).toBe(200);
  });

  it('a good cookie is found behind a bad one of the same name acs-16.6', async () => {
    const h = await harness();
    const { id, jar } = await signedInBind(h);
    const good = `_bind_${id}=${cookieValueOf(jar, id)}`;
    const reply = await present(h, `_bind_${id}=bad; ${good}`, page(id));
    expectPage(reply, 200, consentPageOf(id));
  });

  it('a good cookie is found behind a wrongly signed one of the same name acs-16.6', async () => {
    const h = await harness();
    const { id, jar } = await signedInBind(h);
    const good = cookieValueOf(jar, id);
    const bad = changedAt(good, good.length - 5);
    expect(bad).toContain('.');
    const reply = await present(h, `_bind_${id}=${bad}; _bind_${id}=${good}`, page(id));
    expectPage(reply, 200, consentPageOf(id));
  });
});

describe('a bind past its 600 seconds', () => {
  it('is over on every route, whatever the sign-in did, and asks no step acs-16.6', async () => {
    const h = await harness({ step: 'password-and-steam' });
    const fresh = await steamBind(h);
    const signed = await signedInBind(h);
    const viaSteam = await steamBind(h);
    clock += 300;
    h.steam.script.push(STEAM_SIGNED_IN);
    await visit(h, viaSteam.jar, steamReply(viaSteam.returnTo));
    const asked = h.steam.loginUrls.length;
    clock = T0 + 600;
    for (const [jar, call] of [
      [fresh.jar, page(fresh.id)],
      [fresh.jar, passwordPost(fresh.id)],
      [fresh.jar, steamReply(fresh.returnTo)],
      [signed.jar, page(signed.id)],
      [signed.jar, consentPost(signed.id)],
      [signed.jar, consentPost(signed.id, 'cancel')],
      [viaSteam.jar, page(viaSteam.id)],
      [viaSteam.jar, steamReply(viaSteam.returnTo)],
      [viaSteam.jar, consentPost(viaSteam.id)],
    ] as const) {
      expectEnded(await visit(h, copyOf(jar), call));
    }
    expect(h.password.attempts).toHaveLength(1);
    expect(h.steam.completions).toHaveLength(1);
    expect(h.steam.loginUrls).toHaveLength(asked);
  });

  it('is still live a second earlier acs-16.6', async () => {
    const h = await harness();
    const { id, jar } = await signedInBind(h);
    clock = T0 + 599;
    expectPage(await visit(h, jar, page(id)), 200, consentPageOf(id));
    expect((await visit(h, jar, consentPost(id))).headers.location).toMatch(CONTINUED);
  });

  it('a password whose last byte comes after the bind ran out is not checked acs-16.6', async () => {
    const h = await harness();
    const jar = newJar();
    const id = await startBind(h, jar);
    const call = passwordPost(id);
    const sendRest = sendHalf(h, cookiesFor(jar, call.path), call);
    await h.taken.reached(2);
    clock = T0 + 600;
    expectEnded(await sendRest());
    expect(h.password.attempts).toEqual([]);
  });

  it('a password whose last byte comes in the last second is checked acs-16.6', async () => {
    const h = await harness();
    const jar = newJar();
    const id = await startBind(h, jar);
    const call = passwordPost(id);
    const sendRest = sendHalf(h, cookiesFor(jar, call.path), call);
    await h.taken.reached(2);
    clock = T0 + 599;
    h.password.script.push(SIGNED_IN);
    expectRedirect(await sendRest(), `/bind/${id}`);
    expect(h.password.attempts).toEqual([[EMAIL, TYPED, ADDRESS]]);
  });

  it('a timer forgets the account of its Steam reply, though the clock stands still acs-16.6', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const h = await harness({ step: 'steam' });
    const { id, jar, returnTo } = await steamBind(h);
    h.steam.script.push(STEAM_SIGNED_IN, { kind: 'not-owned' });
    await visit(h, copyOf(jar), steamReply(returnTo));
    vi.advanceTimersByTime(599_000);
    expectRedirect(await visit(h, copyOf(jar), steamReply(returnTo)), `/bind/${id}`);
    expect(h.steam.completions).toHaveLength(1);
    vi.advanceTimersByTime(2_000);
    expectPage(await visit(h, copyOf(jar), steamReply(returnTo)), 403, notOwnedPage());
    expect(h.steam.completions).toHaveLength(2);
  });

  it('a timer forgets a late Steam sign-in with its bind, not 600 s later acs-16.6', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const h = await harness({ step: 'steam' });
    const { id, jar, returnTo } = await steamBind(h);
    clock = T0 + 500;
    h.steam.script.push(STEAM_SIGNED_IN, { kind: 'not-owned' });
    await visit(h, copyOf(jar), steamReply(returnTo));
    vi.advanceTimersByTime(99_000);
    expectRedirect(await visit(h, copyOf(jar), steamReply(returnTo)), `/bind/${id}`);
    expect(h.steam.completions).toHaveLength(1);
    vi.advanceTimersByTime(2_000);
    expectPage(await visit(h, copyOf(jar), steamReply(returnTo)), 403, notOwnedPage());
    expect(h.steam.completions).toHaveLength(2);
  });

  it('the timer of one bind leaves another spent acs-16.6', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const h = await harness();
    const early = await signedInBind(h);
    clock = T0 + 100;
    expect((await visit(h, early.jar, consentPost(early.id))).status).toBe(303);
    const late = await signedInBind(h);
    expect((await visit(h, copyOf(late.jar), consentPost(late.id))).status).toBe(303);
    // The records go 501 s and 601 s from here.
    vi.advanceTimersByTime(500_000);
    const waiting = vi.getTimerCount();
    vi.advanceTimersByTime(2_000);
    expect(vi.getTimerCount()).toBe(waiting - 1);
    expectEnded(await visit(h, late.jar, consentPost(late.id)));
  });

  it('a Steam reply refused after the bind ran out sets no negative timer acs-16.6', async () => {
    const h = await harness({ step: 'steam' });
    const { jar, returnTo } = await steamBind(h);
    const slow = deferred<SteamSignInOutcome>();
    h.steam.script.push(slow.promise);
    const waiting = visit(h, jar, steamReply(returnTo));
    await h.steam.called.reached(1);
    clock = T0 + 700;
    const timers = vi.spyOn(globalThis, 'setTimeout');
    onTestFinished(() => {
      timers.mockRestore();
    });
    slow.resolve({ kind: 'refused' });
    expect((await waiting).status).toBe(400);
    const delays = timers.mock.calls.map(([, delay]) => delay ?? 0);
    expect(delays).toContain(0);
    expect(Math.min(...delays)).toBe(0);
  });

  it('a password checked until the bind ran out gives no cookie acs-16.6', async () => {
    const h = await harness();
    const jar = newJar();
    const id = await startBind(h, jar);
    const slow = deferred<SignInOutcome>();
    h.password.script.push(slow.promise);
    const waiting = visit(h, jar, passwordPost(id));
    await h.password.called.reached(1);
    clock = T0 + 600;
    slow.resolve(SIGNED_IN);
    expectEnded(await waiting);
  });

  it('a password checked until the last second gives a cookie for that second acs-16.6', async () => {
    const h = await harness();
    const jar = newJar();
    const id = await startBind(h, jar);
    const slow = deferred<SignInOutcome>();
    h.password.script.push(slow.promise);
    const waiting = visit(h, jar, passwordPost(id));
    await h.password.called.reached(1);
    clock = T0 + 599;
    slow.resolve(SIGNED_IN);
    expectCookie(await waiting, id, '1');
  });

  it('a Steam reply decided after the bind ran out leaves nothing to continue acs-16.6', async () => {
    const h = await harness({ step: 'steam' });
    const { id, jar, returnTo } = await steamBind(h);
    const old = copyOf(jar);
    const slow = deferred<SteamSignInOutcome>();
    h.steam.script.push(slow.promise);
    const waiting = visit(h, jar, steamReply(returnTo));
    await h.steam.called.reached(1);
    clock = T0 + 600;
    slow.resolve(STEAM_SIGNED_IN);
    const reply = await waiting;
    for (const { attributes } of setCookies(reply)) expect(attributes['max-age']).toBe('0');
    for (const browser of [jar, old]) expectEnded(await visit(h, browser, consentPost(id)));
  });
});

describe('two binds in one browser', () => {
  it('each shows its own server, goes back to it, and leaves the other live acs-16.6', async () => {
    const h = await harness();
    const jar = newJar();
    const a = await startBind(h, jar);
    const b = await startBind(h, jar, OTHER_RETURN, OTHER_DB);
    await signInByPassword(h, jar, b);
    // Signing in to one signs in to that one alone.
    expectPage(await visit(h, jar, page(a)), 200, signInPage({ action: `/bind/${a}` }));
    await signInByPassword(h, jar, a);
    const consentOfA = consentPageOf(a);
    expectPage(await visit(h, jar, page(a)), 200, consentOfA);
    expectPage(
      await visit(h, jar, page(b)),
      200,
      consentPageOf(b, 'second.example.org:9443', OTHER_DB),
    );

    const second = (await visit(h, jar, consentPost(b))).headers.location ?? '';
    expect(second).toMatch(
      /^https:\/\/second\.example\.org:9443\/bind-return#code=[A-Za-z0-9_-]{43}$/,
    );
    expectPage(await visit(h, jar, page(a)), 200, consentOfA);
    const first = (await visit(h, jar, consentPost(a))).headers.location ?? '';
    expect(first).toMatch(CONTINUED);
    expect(first.split('#code=')[1]).not.toBe(second.split('#code=')[1]);
  });
});

// ---- the caps ----

function startFrom(source: string): Call {
  return { ...goodStart(), source };
}

function expectBusyAddress(reply: Reply): void {
  const retryAfter = reply.headers['retry-after'] ?? '';
  expectPage(reply, 429, bindRefusedPage('busy'), { 'retry-after': retryAfter });
  expect(retryAfter).toMatch(/^[1-9][0-9]*$/);
  expect(Number(retryAfter)).toBeLessThanOrEqual(600);
}

/** The status of a start given to the handler itself, without a socket. */
function startDirectly(
  route: ReturnType<typeof createBindRoutes>,
  source: string,
): Promise<number> {
  const { method, path: url, headers: sent, body = '' } = goodStart();
  const headers = { ...sent, host: new URL(ISSUER).host, [SOURCE_HEADER]: source };
  const req = Object.assign(Readable.from([Buffer.from(body)]), { method, url, headers });
  return new Promise((resolve, reject) => {
    let status = 0;
    const res = {
      writeHead(code: number) {
        status = code;
      },
      end() {
        resolve(status);
      },
      destroy() {
        reject(new Error('the answer could not be written'));
      },
    };
    const taken = route(req as unknown as IncomingMessage, res as unknown as ServerResponse);
    if (!taken) reject(new Error('the start is not for the bind'));
  });
}

describe('the caps on binds started', () => {
  it('without a cap given, all addresses together have the stated 20,000 acs-16.8', async () => {
    const route = createBindRoutes({
      issuer: ISSUER,
      signIn: fakePassword(),
      issueTicket: () => Promise.resolve({ kind: 'failed' }),
      sourceAddress: (req) => String(req.headers[SOURCE_HEADER]),
      loopback: false,
      log: () => undefined,
      now: () => clock,
    });
    const statuses = new Set<number>();
    for (let begun = 0; begun < MAX_PENDING_BINDS; begun += 200) {
      const source = `198.51.100.${Math.floor(begun / MAX_PENDING_BINDS_PER_ADDRESS)}`;
      const batch = Array.from({ length: 200 }, () => startDirectly(route, source));
      for (const status of await Promise.all(batch)) statuses.add(status);
    }
    expect(statuses).toEqual(new Set([303]));
    expect(await startDirectly(route, ADDRESS)).toBe(503);
  }, 60_000);

  it('an address at its cap is told the seconds left of its window acs-16.8', async () => {
    const h = await harness({ caps: { maxPendingBindsPerAddress: 1 } });
    expect((await send(h, startFrom(ADDRESS))).status).toBe(303);
    clock = T0 + 100;
    const reply = await send(h, startFrom(ADDRESS));
    expectPage(reply, 429, bindRefusedPage('busy'), { 'retry-after': '500' });
  });

  it('the limits are the ones stated acs-16.8', () => {
    expect(MAX_PENDING_BINDS).toBe(20000);
    expect(MAX_PENDING_BINDS_PER_ADDRESS).toBe(600);
    expect(BIND_TTL_SECONDS).toBe(600);
    expect(BIND_CODE_TTL_SECONDS).toBe(60);
    expect(MAX_BIND_BODY_BYTES).toBe(8192);
  });

  it('an address past its cap starts no more, another address still does acs-16.8', async () => {
    const h = await harness({ caps: { maxPendingBindsPerAddress: 2 } });
    for (let n = 0; n < 2; n += 1) expect((await send(h, startFrom(ADDRESS))).status).toBe(303);
    expectBusyAddress(await send(h, startFrom(ADDRESS)));
    expect((await send(h, startFrom(SECOND_ADDRESS))).status).toBe(303);
    expectStepsUntouched(h);
  });

  it('the IPv6 addresses of one /64 count as one acs-16.8', async () => {
    const h = await harness({ caps: { maxPendingBindsPerAddress: 2 } });
    expect((await send(h, startFrom('2001:db8:1:2::1'))).status).toBe(303);
    expect((await send(h, startFrom('2001:db8:1:2:ffff::9'))).status).toBe(303);
    expectBusyAddress(await send(h, startFrom('2001:db8:1:2:aaaa:bbbb:cccc:dddd')));
    expect((await send(h, startFrom('2001:db8:1:3::1'))).status).toBe(303);
  });

  it('without a cap given, one address has the stated 600 acs-16.8', async () => {
    const h = await harness();
    for (let batch = 0; batch < 12; batch += 1) {
      const replies = await Promise.all(
        Array.from({ length: 50 }, () => send(h, startFrom(ADDRESS))),
      );
      expect(new Set(replies.map((reply) => reply.status))).toEqual(new Set([303]));
    }
    expectBusyAddress(await send(h, startFrom(ADDRESS)));
  }, 30_000);

  it('an address can start again once its 600 seconds have passed acs-16.8', async () => {
    const h = await harness({ caps: { maxPendingBindsPerAddress: 1 } });
    expect((await send(h, startFrom(ADDRESS))).status).toBe(303);
    clock = T0 + 599;
    expectBusyAddress(await send(h, startFrom(ADDRESS)));
    clock = T0 + 601;
    expect((await send(h, startFrom(ADDRESS))).status).toBe(303);
  });

  it('a bind that is over still counts as started acs-16.8', async () => {
    const h = await harness({ caps: { maxPendingBindsPerAddress: 1 } });
    const { id, jar } = await signedInBind(h);
    expect((await visit(h, jar, consentPost(id, 'cancel'))).status).toBe(303);
    expectBusyAddress(await send(h, startFrom(ADDRESS)));
  });

  it('past the cap on all binds a new address starts none, and it is not counted acs-16.8', async () => {
    const h = await harness({ caps: { maxPendingBinds: 2, maxPendingBindsPerAddress: 1 } });
    expect((await send(h, startFrom(ADDRESS))).status).toBe(303);
    expect((await send(h, startFrom(SECOND_ADDRESS))).status).toBe(303);
    clock = T0 + 300;
    expectPage(await send(h, startFrom(THIRD_ADDRESS)), 503, bindRefusedPage('busy'));
    // The first two have passed; a count kept for the third address would refuse it here.
    clock = T0 + 601;
    expect((await send(h, startFrom(THIRD_ADDRESS))).status).toBe(303);
  });

  it('a start refused for its address takes nothing from the cap on all acs-16.8', async () => {
    const h = await harness({ caps: { maxPendingBinds: 2, maxPendingBindsPerAddress: 1 } });
    expect((await send(h, startFrom(ADDRESS))).status).toBe(303);
    for (let n = 0; n < 3; n += 1) expectBusyAddress(await send(h, startFrom(ADDRESS)));
    expect((await send(h, startFrom(SECOND_ADDRESS))).status).toBe(303);
  });

  it('a bind already started goes on to its end while the caps are full acs-16.8', async () => {
    const h = await harness({ caps: { maxPendingBinds: 1, maxPendingBindsPerAddress: 1 } });
    const jar = newJar();
    const id = await startBind(h, jar);
    expectBusyAddress(await send(h, startFrom(ADDRESS)));
    await signInByPassword(h, jar, id);
    expect((await visit(h, jar, consentPost(id))).headers.location).toMatch(CONTINUED);
  });
});
