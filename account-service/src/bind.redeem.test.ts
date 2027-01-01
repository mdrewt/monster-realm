import { createHash, createPrivateKey, randomBytes, sign } from 'node:crypto';
import {
  Agent,
  createServer,
  type IncomingHttpHeaders,
  type IncomingMessage,
  request,
  type Server,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { BIND_PATH, BIND_REDEEM_PATH, createBindRoutes } from './bind.ts';
import {
  bindConsentPage,
  bindEndedPage,
  bindRefusedPage,
  signInPage,
} from './interactions/pages.ts';
import type { Account, PasswordStep, SignInOutcome } from './interactions/router.ts';
import { generateHandleKey, generateSigningKey, type SigningJwk } from './keys.ts';
import { type AccountStore, openAccountStore } from './store/sqliteAdapter.ts';
import { createHandleCodec } from './worldHandle.ts';
import {
  createTicketIssuer,
  createWorldRoutes,
  createWorldTickets,
  TICKET_PATH,
  WORLD_CHECK_PATH,
  type WorldTickets,
} from './worldTicket.ts';

// The redemption of a bind's code over real HTTP: the world routes and the bind routes on one
// server, with one ticket issuer and one real store. The password step, the account lookup, the
// source address, the log and the clock are fakes this file controls.

const ISSUER = 'http://localhost:4455';
const HOST = 'localhost:4455';
const SUB = 'dev:1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed';
/** An account that does not own the game now. */
const SUB2 = 'dev:0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';
const T0 = 1_600_000_000;
const WORLD = createHash('sha256').update('a world').digest('hex');
const ADDRESS = '198.51.100.7';
/** The request header this file's fake source address reads. */
const SOURCE_HEADER = 'x-test-source';
const FORM_TYPE = 'application/x-www-form-urlencoded';
const TOKEN_TEXT = /^[A-Za-z0-9_-]{43}$/;

const DB = 'c200a1b2c3d4e5f6';
const RETURN = 'https://friends.example.com:8443';
const NAME = 'dns:friends.example.com:8443/c200a1b2c3d4e5f6';
const VERIFIER = digest('the verifier of a page');
const OTHER_VERIFIER = digest('the verifier of another page');

let clock = T0;

/** SHA-256 as unpadded base64url: a verifier's challenge, and the id a ticket is kept under. */
function digest(text: string): string {
  return createHash('sha256').update(text).digest('base64url');
}

function iso(seconds: number): string {
  return new Date(seconds * 1000).toISOString();
}

// ---- the harness ----

interface Reply {
  readonly status: number;
  readonly headers: IncomingHttpHeaders;
  readonly body: string;
}

interface Call {
  readonly method?: string;
  readonly path: string;
  /** The source address the fake reports; null sends none, so the address is unknown. */
  readonly source?: string | null;
  readonly headers: Record<string, string>;
  readonly body?: string;
  /** Sends the body with no `Content-Length`. */
  readonly chunked?: boolean;
}

interface Write {
  readonly op: string;
  readonly model: string;
  readonly id: string;
  readonly payload?: unknown;
  readonly expiresIn?: number;
}

interface Harness {
  readonly port: number;
  readonly login: SigningJwk;
  readonly store: AccountStore;
  readonly lines: string[];
  readonly writes: Write[];
  readonly state: {
    /** What the password step answers. */
    attempt: () => Promise<SignInOutcome>;
    /** When set, awaited before a ticket is issued: a rejection fails the issue. */
    beforeIssue: (() => Promise<void>) | undefined;
  };
}

const servers: Server[] = [];
const stores: AccountStore[] = [];

beforeEach(() => {
  clock = T0;
});

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const server of servers.splice(0)) {
    await new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => {
        resolve();
      });
    });
  }
  for (const store of stores.splice(0)) store.close();
});

async function harness(
  caps: { maxPendingBinds?: number; maxPendingBindsPerAddress?: number } = {},
): Promise<Harness> {
  const now = (): number => clock;
  const store = openAccountStore(':memory:', now);
  stores.push(store);
  const login = generateSigningKey();
  const accounts = new Map<string, Account>([
    [SUB, { sub: SUB, entitled: true }],
    [SUB2, { sub: SUB2, entitled: false }],
  ]);
  const lines: string[] = [];
  const writes: Write[] = [];
  const state: Harness['state'] = {
    attempt: () => Promise.resolve({ kind: 'refused' }),
    beforeIssue: undefined,
  };
  const stored = createWorldTickets({
    adapter: (model) => {
      const inner = store.adapter(model);
      return {
        ...inner,
        upsert: (id, payload, expiresIn) => {
          writes.push({ op: 'upsert', model, id, payload, expiresIn });
          return inner.upsert(id, payload, expiresIn);
        },
        upsertIf: (id, payload, version) => {
          writes.push({ op: 'upsertIf', model, id, payload });
          return inner.upsertIf(id, payload, version);
        },
        consume: (id) => {
          writes.push({ op: 'consume', model, id });
          return inner.consume(id);
        },
        destroy: (id) => {
          writes.push({ op: 'destroy', model, id });
          return inner.destroy(id);
        },
      };
    },
    take: (model, id) => {
      writes.push({ op: 'take', model, id });
      return store.take(model, id);
    },
  });
  const tickets: WorldTickets = {
    issue: async (account, world) => {
      await state.beforeIssue?.();
      return stored.issue(account, world);
    },
    spend: (ticket) => stored.spend(ticket),
  };
  const account = (sub: string): Promise<Account | undefined> => Promise.resolve(accounts.get(sub));
  const signIn: PasswordStep = { kind: 'password', attempt: () => state.attempt(), account };
  const sourceAddress = (req: IncomingMessage): string | undefined => {
    const value = req.headers[SOURCE_HEADER];
    return typeof value === 'string' ? value : undefined;
  };
  const log = (line: string): void => {
    lines.push(line);
  };
  const issueTicket = createTicketIssuer({ tickets, log, now });
  const worldRoutes = createWorldRoutes({
    issuer: ISSUER,
    loginKeys: { keys: [login] },
    tickets,
    handles: createHandleCodec({ keys: [generateHandleKey()] }),
    account,
    sourceAddress,
    log,
    now,
    issueTicket,
  });
  const bindRoutes = createBindRoutes({
    issuer: ISSUER,
    signIn,
    issueTicket,
    sourceAddress,
    loopback: false,
    log,
    now,
    ...caps,
  });
  const server = createServer((req, res) => {
    if (worldRoutes(req, res) || bindRoutes(req, res)) return;
    res.writeHead(418, { 'content-type': 'text/plain' });
    res.end('fallback');
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      resolve();
    });
  });
  servers.push(server);
  return { port: (server.address() as AddressInfo).port, login, store, lines, writes, state };
}

function send(h: Harness, call: Call): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { host: HOST, ...call.headers };
    const source = call.source === undefined ? ADDRESS : call.source;
    if (source !== null) headers[SOURCE_HEADER] = source;
    if (call.body !== undefined && call.chunked !== true) {
      headers['content-length'] = String(Buffer.byteLength(call.body));
    }
    const agent = new Agent({ keepAlive: true });
    let answered = false;
    const req = request(
      {
        host: '127.0.0.1',
        port: h.port,
        path: call.path,
        method: call.method ?? 'POST',
        headers,
        agent,
      },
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

// ---- a bind, up to its code ----

type Fields = ReadonlyArray<readonly [string, string]>;

function form(fields: Fields): string {
  const pairs = fields.map(([name, value]): [string, string] => [name, value]);
  return new URLSearchParams(pairs).toString();
}

interface Bind {
  readonly returnAddress: string;
  readonly db: string;
  readonly verifier: string;
  readonly sub: string;
}

const BIND: Bind = { returnAddress: RETURN, db: DB, verifier: VERIFIER, sub: SUB };

/** The start as a browser sends it from the server's page. */
function startCall(bind: Bind = BIND): Call {
  return {
    path: BIND_PATH,
    headers: {
      origin: bind.returnAddress,
      'content-type': FORM_TYPE,
      'sec-fetch-mode': 'navigate',
      'sec-fetch-dest': 'document',
    },
    body: form([
      ['return', bind.returnAddress],
      ['db', bind.db],
      ['challenge', digest(bind.verifier)],
    ]),
  };
}

/** A browser's place in a bind: the bind's page and the cookie it holds for it. */
interface Visit {
  readonly bind: Bind;
  readonly path: string;
  readonly cookie: string;
}

/** The one cookie an answer sets, as the browser sends it back. */
function cookieOf(reply: Reply): string {
  const set = reply.headers['set-cookie'] ?? [];
  expect(set).toHaveLength(1);
  return set[0].split(';', 1)[0];
}

function cookieValueOf(cookie: string): string {
  return cookie.slice(cookie.indexOf('=') + 1);
}

async function start(h: Harness, bind: Bind = BIND): Promise<Visit> {
  const reply = await send(h, startCall(bind));
  expect(reply.status, reply.body).toBe(303);
  const path = String(reply.headers.location);
  expect(path).toMatch(/^\/bind\/[A-Za-z0-9_-]{43}$/);
  return { bind, path, cookie: cookieOf(reply) };
}

function show(h: Harness, visit: Visit): Promise<Reply> {
  return send(h, { method: 'GET', path: visit.path, headers: { cookie: visit.cookie } });
}

function postPassword(h: Harness, visit: Visit): Promise<Reply> {
  return send(h, {
    path: visit.path,
    headers: { origin: ISSUER, 'content-type': FORM_TYPE, cookie: visit.cookie },
    body: form([
      ['email', 'player@example.com'],
      ['password', 'pw'],
    ]),
  });
}

async function signIn(h: Harness, visit: Visit): Promise<Visit> {
  h.state.attempt = () => Promise.resolve({ kind: 'signed-in', sub: visit.bind.sub });
  const reply = await postPassword(h, visit);
  expect(reply.status, reply.body).toBe(303);
  expect(reply.headers.location).toBe(visit.path);
  return { ...visit, cookie: cookieOf(reply) };
}

function press(h: Harness, visit: Visit, answer: 'continue' | 'cancel'): Promise<Reply> {
  return send(h, {
    path: `${visit.path}/consent`,
    headers: { origin: ISSUER, 'content-type': FORM_TYPE, cookie: visit.cookie },
    body: form([['answer', answer]]),
  });
}

/** Presses Continue and reads the code from where the browser is sent. */
async function codeAfter(h: Harness, visit: Visit): Promise<string> {
  const reply = await press(h, visit, 'continue');
  expect(reply.status, reply.body).toBe(303);
  const before = `${visit.bind.returnAddress}/bind-return#code=`;
  const location = String(reply.headers.location);
  expect(location.slice(0, before.length)).toBe(before);
  const code = location.slice(before.length);
  expect(code).toMatch(TOKEN_TEXT);
  return code;
}

/** A whole bind, from its start to its code. */
async function codeFor(h: Harness, bind: Bind = BIND): Promise<string> {
  return codeAfter(h, await signIn(h, await start(h, bind)));
}

// ---- the redemption and the world's check ----

interface Redemption {
  readonly code: string;
  readonly verifier: string;
  /** The `Origin` header; null sends none. */
  readonly origin: string | null;
}

/** The redemption the bind's own page makes: a form post with its `Origin` and no cookie. */
function right(code: string, bind: Bind = BIND): Redemption {
  return { code, verifier: bind.verifier, origin: bind.returnAddress };
}

function redeemCall({ code, verifier, origin }: Redemption): Call {
  return {
    path: BIND_REDEEM_PATH,
    headers: { 'content-type': FORM_TYPE, ...(origin === null ? {} : { origin }) },
    body: form([
      ['code', code],
      ['verifier', verifier],
    ]),
  };
}

function redeem(h: Harness, redemption: Redemption): Promise<Reply> {
  return send(h, redeemCall(redemption));
}

function check(h: Harness, body: object): Promise<Reply> {
  return send(h, {
    path: WORLD_CHECK_PATH,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

/** `POST /ticket` with a login token this file signs for `sub`. */
function askTicket(h: Harness, sub: string): Promise<Reply> {
  const segment = (value: object): string =>
    Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
  const payload = { iss: ISSUER, sub, aud: 'monster-realm', iat: clock, exp: clock + 3600 };
  const input = `${segment({ alg: 'ES256', kid: h.login.kid })}.${segment(payload)}`;
  const key = createPrivateKey({ key: { ...h.login }, format: 'jwk' });
  const signature = sign('sha256', Buffer.from(input, 'ascii'), { key, dsaEncoding: 'ieee-p1363' });
  return send(h, {
    path: TICKET_PATH,
    headers: {
      authorization: `Bearer ${input}.${signature.toString('base64url')}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ world: 'dns:play.example.com:443/official' }),
  });
}

async function takeTickets(h: Harness, sub: string, count: number): Promise<void> {
  for (let i = 1; i <= count; i += 1) {
    const reply = await askTicket(h, sub);
    expect(reply.status, `ticket ${i}: ${reply.body}`).toBe(200);
  }
}

// ---- answers ----

function corsNames(reply: Reply): string[] {
  return Object.keys(reply.headers).filter((name) => name.startsWith('access-control-'));
}

function expectJsonAnswer(reply: Reply, status: number): void {
  expect(reply.status, reply.body).toBe(status);
  expect(String(reply.headers['content-type'])).toMatch(/^application\/json\b/);
  expect(reply.headers['cache-control']).toBe('no-store');
  expect(reply.headers['x-content-type-options']).toBe('nosniff');
  expect(String(reply.headers.vary).toLowerCase().split(/, */)).toContain('origin');
  expect(reply.headers['set-cookie']).toBeUndefined();
  expect(reply.headers.location).toBeUndefined();
}

/** An answer the bind's own page, and no other, can read. */
function expectReadableBy(reply: Reply, origin: string): void {
  expect(reply.headers['access-control-allow-origin']).toBe(origin);
  const exposed = String(reply.headers['access-control-expose-headers']);
  expect(exposed.toLowerCase().split(/, */)).toContain('retry-after');
  expect(reply.headers['access-control-allow-credentials']).toBeUndefined();
}

function expectTicket(reply: Reply, origin: string = RETURN): string {
  expectJsonAnswer(reply, 200);
  expectReadableBy(reply, origin);
  const json = JSON.parse(reply.body) as Record<string, unknown>;
  expect(Object.keys(json)).toEqual(['ticket']);
  expect(json.ticket).toMatch(TOKEN_TEXT);
  return String(json.ticket);
}

/** A refusal no page can read. */
function expectRefused(reply: Reply, status: number, error: string): void {
  expectJsonAnswer(reply, status);
  expect(JSON.parse(reply.body)).toEqual({ error });
  expect(corsNames(reply)).toEqual([]);
}

function expectCodeRefused(reply: Reply): void {
  expectRefused(reply, 403, 'code_refused');
}

function expectRateLimited(reply: Reply, origin: string = RETURN): number {
  expectJsonAnswer(reply, 429);
  expectReadableBy(reply, origin);
  expect(JSON.parse(reply.body)).toEqual({ error: 'rate_limited' });
  const value = String(reply.headers['retry-after']);
  expect(value).toMatch(/^[1-9]\d*$/);
  return Number(value);
}

function expectFailed(reply: Reply): void {
  expectJsonAnswer(reply, 500);
  expectReadableBy(reply, RETURN);
  expect(JSON.parse(reply.body)).toEqual({ error: 'server_error' });
}

/** Everything a caller can see of an answer but when it came. */
function visible(reply: Reply): object {
  const headers = Object.entries(reply.headers).filter(([name]) => name !== 'date');
  return { status: reply.status, body: reply.body, headers: Object.fromEntries(headers) };
}

// ---- what a redemption gets ----

describe('a code redeemed with its verifier from its origin', () => {
  test('answers one ticket, readable by the bind origin alone acs-16.4', async () => {
    const h = await harness();
    expectTicket(await redeem(h, right(await codeFor(h))));
  });

  const ADDRESSES: ReadonlyArray<readonly [string, string, string]> = [
    ['a domain with a port', RETURN, NAME],
    [
      'a domain on the default port',
      'https://friends.example.com',
      'dns:friends.example.com:443/c200a1b2c3d4e5f6',
    ],
    ['an IPv4 address', 'https://8.8.4.4:8443', 'ip:8.8.4.4:8443/c200a1b2c3d4e5f6'],
    [
      'an IPv6 address',
      'https://[2606:4700:4700::1111]:8443',
      'ip:[2606:4700:4700::1111]:8443/c200a1b2c3d4e5f6',
    ],
  ];

  test.each(
    ADDRESSES,
  )('for %s, the world check answers the account under the derived name acs-16.4', async (_title, returnAddress, name) => {
    const h = await harness();
    const bind = { ...BIND, returnAddress };
    const ticket = expectTicket(
      await redeem(h, right(await codeFor(h, bind), bind)),
      returnAddress,
    );
    const names = ['spki:Zm9v/c200a1b2c3d4e5f6', name];
    const checked = await check(h, { ticket, names, world: WORLD });
    expect(checked.status, checked.body).toBe(200);
    const answer = JSON.parse(checked.body) as Record<string, unknown>;
    expect(answer).toEqual({ handle: expect.any(String), entitled: true, address: ADDRESS, name });
    const again = await check(h, { handle: answer.handle, world: WORLD });
    expect(again.status, again.body).toBe(200);
    expect(JSON.parse(again.body)).toEqual({
      handle: answer.handle,
      entitled: true,
      address: ADDRESS,
    });
  });

  test('the world check answers for the account that signed in, which may not own the game acs-16.4', async () => {
    const h = await harness();
    const owner = expectTicket(await redeem(h, right(await codeFor(h))));
    const bind = { ...BIND, sub: SUB2 };
    const other = expectTicket(await redeem(h, right(await codeFor(h, bind), bind)));
    const entitled = async (ticket: string): Promise<unknown> => {
      const reply = await check(h, { ticket, names: [NAME], world: WORLD });
      expect(reply.status, reply.body).toBe(200);
      return (JSON.parse(reply.body) as Record<string, unknown>).entitled;
    };
    expect(await entitled(other)).toBe(false);
    expect(await entitled(owner)).toBe(true);
    expect(h.lines.slice(-2)).toEqual([
      `account-service: world-check sub=${SUB2} at=${iso(T0)}`,
      `account-service: world-check sub=${SUB} at=${iso(T0)}`,
    ]);
  });

  test('a check that does not name the derived name is the fixed 403 acs-16.4', async () => {
    const h = await harness();
    const ticket = expectTicket(await redeem(h, right(await codeFor(h))));
    const names = [
      'dns:friends.example.com:8443/another-db',
      'dns:friends.example.com:443/c200a1b2c3d4e5f6',
      'dns:example.com:8443/c200a1b2c3d4e5f6',
    ];
    const reply = await check(h, { ticket, names, world: WORLD });
    expect(reply.status, reply.body).toBe(403);
    expect(JSON.parse(reply.body)).toEqual({ error: 'ticket_refused' });
  });

  test('a second redemption gets no ticket acs-16.4', async () => {
    const h = await harness();
    const code = await codeFor(h);
    expectTicket(await redeem(h, right(code)));
    const writes = h.writes.length;
    const lines = h.lines.length;
    expectCodeRefused(await redeem(h, right(code)));
    expect(h.writes).toHaveLength(writes);
    expect(h.lines).toHaveLength(lines);
  });

  test('a code is good 59 s after Continue and refused at 60 s acs-16.4', async () => {
    const h = await harness();
    const first = await codeFor(h);
    const second = await codeFor(h, { ...BIND, verifier: OTHER_VERIFIER });
    clock = T0 + 59;
    expectTicket(await redeem(h, right(first)));
    clock = T0 + 60;
    const writes = h.writes.length;
    expectCodeRefused(await redeem(h, { ...right(second), verifier: OTHER_VERIFIER }));
    expect(h.writes).toHaveLength(writes);
  });

  test('a code made in the last second of its bind is good past the end of the bind acs-16.4', async () => {
    const h = await harness();
    const visit = await signIn(h, await start(h));
    clock = T0 + 599;
    const code = await codeAfter(h, visit);
    clock = T0 + 599 + 59;
    expectTicket(await redeem(h, right(code)));
  });

  test('the ticket lives 60 s from the redemption, not from Continue acs-16.4', async () => {
    const h = await harness();
    const codes = [await codeFor(h), await codeFor(h)];
    clock = T0 + 59;
    const tickets: string[] = [];
    for (const code of codes) tickets.push(expectTicket(await redeem(h, right(code))));
    const ask = (ticket: string): Promise<Reply> =>
      check(h, { ticket, names: [NAME], world: WORLD });
    clock = T0 + 59 + 59;
    expect((await ask(tickets[0])).status).toBe(200);
    clock = T0 + 59 + 60;
    expect((await ask(tickets[1])).status).toBe(403);
  });

  test('of two right redemptions sent at once one gets a ticket acs-16.4', async () => {
    const h = await harness();
    const code = await codeFor(h);
    const replies = await Promise.all([redeem(h, right(code)), redeem(h, right(code))]);
    const [ticket, refused] = replies.sort((a, b) => a.status - b.status);
    expectTicket(ticket);
    expectCodeRefused(refused);
    expect(h.writes).toHaveLength(1);
  });

  test('a code is taken while its ticket is still being made acs-16.4', async () => {
    const h = await harness();
    const code = await codeFor(h);
    const begun = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    h.state.beforeIssue = () => {
      begun.resolve();
      return release.promise;
    };
    const first = redeem(h, right(code));
    await begun.promise;
    expectCodeRefused(await redeem(h, right(code)));
    release.resolve();
    expectTicket(await first);
    expect(h.writes).toHaveLength(1);
  });

  test('takes the media type with the charset a browser adds acs-16.4', async () => {
    const h = await harness();
    const call = redeemCall(right(await codeFor(h)));
    const headers = { ...call.headers, 'content-type': `${FORM_TYPE};charset=UTF-8` };
    expectTicket(await send(h, { ...call, headers }));
  });

  test('takes a verifier of 128 characters with every mark a verifier may hold acs-16.4', async () => {
    const h = await harness();
    const verifier = '._~-'.padEnd(128, 'aZ09');
    expect(verifier).toHaveLength(128);
    const bind = { ...BIND, verifier };
    expectTicket(await redeem(h, right(await codeFor(h, bind), bind)));
  });
});

// ---- a redemption that is not the right one ----

const WRONG: ReadonlyArray<readonly [string, Partial<Redemption>]> = [
  ['another verifier', { verifier: OTHER_VERIFIER }],
  ['another origin', { origin: 'https://other.example.com:8443' }],
  ['the same host on another port', { origin: 'https://friends.example.com:9443' }],
  ['the same host on the default port', { origin: 'https://friends.example.com' }],
  ['the same host and port over http', { origin: 'http://friends.example.com:8443' }],
  ["the service's own origin", { origin: ISSUER }],
  ['no Origin', { origin: null }],
  ['the Origin null', { origin: 'null' }],
];

/** Each is the right redemption with one thing of the request changed. */
const MALFORMED: ReadonlyArray<
  readonly [string, number, string, (call: Call, code: string) => Call]
> = [
  ['a GET', 405, 'method_not_allowed', (call) => ({ ...call, method: 'GET' })],
  ['an OPTIONS', 405, 'method_not_allowed', (call) => ({ ...call, method: 'OPTIONS' })],
  [
    'a JSON media type',
    415,
    'invalid_request',
    (call) => ({ ...call, headers: { ...call.headers, 'content-type': 'application/json' } }),
  ],
  [
    'a multipart media type',
    415,
    'invalid_request',
    (call) => ({
      ...call,
      headers: { ...call.headers, 'content-type': 'multipart/form-data; boundary=x' },
    }),
  ],
  ['a body of 1025 bytes', 413, 'invalid_request', (call) => paddedTo(call, 1025)],
  [
    'a body of 1025 bytes that does not say its length',
    413,
    'invalid_request',
    (call) => ({ ...paddedTo(call, 1025), chunked: true }),
  ],
  ['an extra field in 1024 bytes', 400, 'invalid_request', (call) => paddedTo(call, 1024)],
  ['no code', 400, 'invalid_request', (call) => fields(call, [['verifier', VERIFIER]])],
  [
    'two codes',
    400,
    'invalid_request',
    (call, code) => ({ ...call, body: `${call.body}&code=${code}` }),
  ],
  [
    'a code of 42 characters',
    400,
    'invalid_request',
    (call, code) =>
      fields(call, [
        ['code', code.slice(0, 42)],
        ['verifier', VERIFIER],
      ]),
  ],
  ['no verifier', 400, 'invalid_request', (call, code) => fields(call, [['code', code]])],
  [
    'two verifiers',
    400,
    'invalid_request',
    (call) => ({ ...call, body: `${call.body}&verifier=${VERIFIER}` }),
  ],
  ['a verifier of 42 characters', 400, 'invalid_request', withVerifier(VERIFIER.slice(0, 42))],
  ['a verifier of 129 characters', 400, 'invalid_request', withVerifier('a'.repeat(129))],
  ['a verifier with a plus', 400, 'invalid_request', withVerifier(`${VERIFIER}+`)],
];

function fields(call: Call, all: Fields): Call {
  return { ...call, body: form(all) };
}

function withVerifier(verifier: string): (call: Call, code: string) => Call {
  return (call, code) =>
    fields(call, [
      ['code', code],
      ['verifier', verifier],
    ]);
}

/** The call with one more field, which makes its body exactly `total` bytes. */
function paddedTo(call: Call, total: number): Call {
  const body = `${call.body}&more=`;
  return { ...call, body: body.padEnd(total, 'x') };
}

describe('a redemption with another verifier or from another origin', () => {
  test.each(
    WRONG,
  )('%s is refused as a code that never existed, and the code stays good acs-16.5', async (_title, change) => {
    const h = await harness();
    const spent = await codeFor(h);
    expectTicket(await redeem(h, right(spent)));
    const code = await codeFor(h);
    const writes = h.writes.length;

    const refused = await redeem(h, { ...right(code), ...change });
    expectCodeRefused(refused);
    const unknown = await redeem(h, right(randomBytes(32).toString('base64url')));
    expect(visible(refused)).toEqual(visible(unknown));
    expect(visible(refused)).toEqual(visible(await redeem(h, right(spent))));
    expect(h.writes).toHaveLength(writes);

    expectTicket(await redeem(h, right(code)));
  });

  test("one bind's code is refused to another bind's page, and both stay good acs-16.5", async () => {
    const h = await harness();
    const other: Bind = {
      ...BIND,
      returnAddress: 'https://other.example.com:8443',
      verifier: OTHER_VERIFIER,
    };
    const code = await codeFor(h);
    const otherCode = await codeFor(h, other);
    expectCodeRefused(await redeem(h, right(code, other)));
    expectCodeRefused(await redeem(h, right(otherCode)));
    expectTicket(await redeem(h, right(code)));
    expectTicket(await redeem(h, right(otherCode, other)), other.returnAddress);
  });

  test("the bind's cookie gives a wrong verifier nothing acs-16.5", async () => {
    const h = await harness();
    const visit = await signIn(h, await start(h));
    const code = await codeAfter(h, visit);
    const call = redeemCall({ ...right(code), verifier: OTHER_VERIFIER });
    const headers = { ...call.headers, cookie: visit.cookie };
    expectCodeRefused(await send(h, { ...call, headers }));
    expectTicket(await redeem(h, right(code)));
  });
});

describe('a request that is not a redemption', () => {
  test.each(
    MALFORMED,
  )('%s is %i %s, and the code stays good acs-16.5', async (_title, status, error, change) => {
    const h = await harness();
    const code = await codeFor(h);
    const reply = await send(h, change(redeemCall(right(code)), code));
    expectRefused(reply, status, error);
    if (status === 405) expect(reply.headers.allow).toBe('POST');
    expect(h.writes).toEqual([]);
    expectTicket(await redeem(h, right(code)));
  });

  // Here the bind's challenge is the malformed verifier's own, so its shape alone refuses it.
  test.each([
    ['of 42 characters', VERIFIER.slice(0, 42)],
    ['of 129 characters', 'a'.repeat(129)],
    ['with a plus', `${VERIFIER}+`],
  ])('a verifier %s is refused though the challenge is its own acs-16.5', async (_title, verifier) => {
    const h = await harness();
    const bind = { ...BIND, verifier };
    const code = await codeFor(h, bind);
    expectRefused(await redeem(h, right(code, bind)), 400, 'invalid_request');
    expect(h.writes).toEqual([]);
  });
});

// ---- the account's ticket limit ----

describe('a redemption under the ticket limit of its account', () => {
  test('is refused after 10 tickets in a minute, and its code redeems once there is room acs-16.8', async () => {
    const h = await harness();
    await takeTickets(h, SUB, 10);
    clock = T0 + 30;
    const code = await codeFor(h);
    const writes = h.writes.length;
    expect(expectRateLimited(await redeem(h, right(code)))).toBe(30);
    clock = T0 + 59;
    expect(expectRateLimited(await redeem(h, right(code)))).toBe(1);
    expect(h.writes).toHaveLength(writes);
    clock = T0 + 60;
    expectTicket(await redeem(h, right(code)));
  });

  test('a rate-limited redemption does not lengthen the life of its code acs-16.8', async () => {
    const h = await harness();
    await takeTickets(h, SUB, 10);
    const code = await codeFor(h);
    clock = T0 + 59;
    expectRateLimited(await redeem(h, right(code)));
    clock = T0 + 60;
    expectCodeRefused(await redeem(h, right(code)));
  });

  test('tickets from redemptions count against the ticket route acs-16.8', async () => {
    const h = await harness();
    for (let i = 0; i < 3; i += 1) expectTicket(await redeem(h, right(await codeFor(h))));
    await takeTickets(h, SUB, 7);
    const refused = await askTicket(h, SUB);
    expect(refused.status, refused.body).toBe(429);
    expect(JSON.parse(refused.body)).toEqual({ error: 'rate_limited' });
    expectRateLimited(await redeem(h, right(await codeFor(h))));
  });

  test("another account's redemption is not affected acs-16.8", async () => {
    const h = await harness();
    await takeTickets(h, SUB, 10);
    expectRateLimited(await redeem(h, right(await codeFor(h))));
    const bind = { ...BIND, sub: SUB2 };
    expectTicket(await redeem(h, right(await codeFor(h, bind), bind)));
  });

  test('refused redemptions take nothing from the limit acs-16.8', async () => {
    const h = await harness();
    const code = await codeFor(h);
    for (let i = 0; i < 11; i += 1) {
      expectCodeRefused(await redeem(h, { ...right(code), verifier: OTHER_VERIFIER }));
    }
    await takeTickets(h, SUB, 9);
    expectTicket(await redeem(h, right(code)));
  });

  test('a ticket that cannot be made is a 500 that spends the code and not the limit acs-16.8', async () => {
    const h = await harness();
    const code = await codeFor(h);
    h.state.beforeIssue = () =>
      Promise.reject(new TypeError(`cannot keep ${code} ${VERIFIER} ${RETURN}`));
    expectFailed(await redeem(h, right(code)));
    h.state.beforeIssue = undefined;
    expectCodeRefused(await redeem(h, right(code)));
    expect(h.writes).toEqual([]);
    await takeTickets(h, SUB, 10);
    expect((await askTicket(h, SUB)).status).toBe(429);
  });
});

// ---- what a bind logs and stores ----

function watchConsole(): ReadonlyArray<{ readonly mock: { readonly calls: unknown[][] } }> {
  return [
    vi.spyOn(console, 'log'),
    vi.spyOn(console, 'info'),
    vi.spyOn(console, 'warn'),
    vi.spyOn(console, 'error'),
    vi.spyOn(console, 'debug'),
  ];
}

function expectSilent(watched: ReturnType<typeof watchConsole>): void {
  expect(watched.flatMap((spy) => spy.mock.calls)).toEqual([]);
}

/** What no line may hold of `bind`, with whatever else the caller names. */
function expectHoldsNone(text: string, bind: Bind, ...more: string[]): void {
  const hidden = [
    bind.returnAddress,
    new URL(bind.returnAddress).hostname,
    bind.db,
    bind.verifier,
    digest(bind.verifier),
    ...more,
  ];
  for (const value of hidden) expect(text).not.toContain(value);
}

const TICKET_LINE = `account-service: ticket sub=${SUB} at=${iso(T0)}`;

function startWith(bind: Partial<Bind>): Call {
  return startCall({ ...BIND, ...bind });
}

function startHeaders(headers: Record<string, string>): Call {
  const call = startCall();
  return { ...call, headers: { ...call.headers, ...headers } };
}

const REFUSED_STARTS: ReadonlyArray<readonly [string, number, Call]> = [
  ['a GET', 405, { ...startCall(), method: 'GET' }],
  ['a fetch of a page', 400, startHeaders({ 'sec-fetch-mode': 'cors' })],
  ['a JSON media type', 415, startHeaders({ 'content-type': 'application/json' })],
  ['an unknown source address', 400, { ...startCall(), source: null }],
  ['a body over its bytes', 413, paddedTo(startCall(), 8193)],
  ['an extra field', 400, paddedTo(startCall(), 1024)],
  ['a return over http', 400, startWith({ returnAddress: 'http://friends.example.com:8443' })],
  ['a name under no public suffix', 400, startWith({ returnAddress: 'https://friends.lan:8443' })],
  ['a private address', 400, startWith({ returnAddress: 'https://10.0.0.1:8443' })],
  ['a database with a slash', 400, startWith({ db: `${DB}/x` })],
  ['another Origin', 403, startHeaders({ origin: 'https://other.example.com' })],
  [
    'a short challenge',
    400,
    {
      ...startCall(),
      body: form([
        ['return', RETURN],
        ['db', DB],
        ['challenge', digest(VERIFIER).slice(0, 42)],
      ]),
    },
  ],
];

describe('what a bind logs', () => {
  test.each(
    REFUSED_STARTS,
  )('a start refused for %s writes no line acs-16.7', async (_title, status, call) => {
    const watched = watchConsole();
    const h = await harness();
    const reply = await send(h, call);
    expect(reply.status).toBe(status);
    expect(h.lines).toEqual([]);
    expect(h.writes).toEqual([]);
    expectSilent(watched);
  });

  test.each([
    ['one source address', { maxPendingBindsPerAddress: 1 }, 429],
    ['all together', { maxPendingBinds: 1 }, 503],
  ])('a start past the cap of %s writes no line acs-16.7', async (_title, caps, status) => {
    const watched = watchConsole();
    const h = await harness(caps);
    await start(h);
    expect((await send(h, startCall())).status).toBe(status);
    expect(h.lines).toEqual([]);
    expectSilent(watched);
  });

  test('a whole bind, its sign-ins refused and its end, writes the ticket line alone acs-16.7', async () => {
    const watched = watchConsole();
    const h = await harness();
    const begun = await start(h);
    expect((await show(h, begun)).body).toBe(signInPage({ action: begun.path }));
    const outcomes: ReadonlyArray<readonly [SignInOutcome, number]> = [
      [{ kind: 'refused' }, 400],
      [{ kind: 'not-owned' }, 403],
      [{ kind: 'locked' }, 429],
      [{ kind: 'busy' }, 503],
    ];
    for (const [outcome, status] of outcomes) {
      h.state.attempt = () => Promise.resolve(outcome);
      expect((await postPassword(h, begun)).status).toBe(status);
    }
    const visit = await signIn(h, begun);
    expect((await show(h, visit)).body).toBe(
      bindConsentPage({
        action: `${visit.path}/consent`,
        address: 'friends.example.com:8443',
        database: DB,
      }),
    );
    const code = await codeAfter(h, visit);
    expect((await show(h, visit)).body).toBe(bindEndedPage());
    expect(h.lines).toEqual([]);
    const ticket = expectTicket(await redeem(h, right(code)));
    expectCodeRefused(await redeem(h, right(code)));
    expect(h.lines).toEqual([TICKET_LINE]);
    const cookies = [cookieValueOf(begun.cookie), cookieValueOf(visit.cookie)];
    expectHoldsNone(h.lines.join('\n'), BIND, NAME, code, ticket, ...cookies);
    expectSilent(watched);
  });

  test('a cancelled bind writes no line acs-16.7', async () => {
    const watched = watchConsole();
    const h = await harness();
    const reply = await press(h, await signIn(h, await start(h)), 'cancel');
    expect(reply.headers.location).toBe(`${RETURN}/bind-return#error=access_denied`);
    expect(h.lines).toEqual([]);
    expect(h.writes).toEqual([]);
    expectSilent(watched);
  });

  test('every refused redemption writes no line acs-16.7', async () => {
    const watched = watchConsole();
    const h = await harness();
    const code = await codeFor(h);
    for (const [title, change] of WRONG) {
      expect((await redeem(h, { ...right(code), ...change })).status, title).toBe(403);
    }
    for (const [title, status, , change] of MALFORMED) {
      const reply = await send(h, change(redeemCall(right(code)), code));
      expect(reply.status, title).toBe(status);
    }
    clock = T0 + 60;
    expectCodeRefused(await redeem(h, right(code)));
    expect(h.lines).toEqual([]);
    expect(h.writes).toEqual([]);
    expectSilent(watched);
  });

  test('a rate-limited redemption writes no line acs-16.7', async () => {
    const watched = watchConsole();
    const h = await harness();
    await takeTickets(h, SUB, 10);
    const lines = [...h.lines];
    expectRateLimited(await redeem(h, right(await codeFor(h))));
    expect(h.lines).toEqual(lines);
    expectSilent(watched);
  });

  test('a ticket that cannot be made writes the class of its error and no more acs-16.7', async () => {
    const watched = watchConsole();
    const h = await harness();
    const code = await codeFor(h);
    h.state.beforeIssue = () =>
      Promise.reject(new TypeError(`cannot keep ${code} ${VERIFIER} ${RETURN} ${NAME}`));
    expectFailed(await redeem(h, right(code)));
    expect(h.lines).toEqual([
      `account-service: ticket failed sub=${SUB} at=${iso(T0)} step=store error=TypeError`,
    ]);
    expectHoldsNone(h.lines.join('\n'), BIND, NAME, code);
    expectSilent(watched);
  });

  test.each([
    ['rejects', (error: Error): Promise<SignInOutcome> => Promise.reject(error)],
    [
      'throws',
      (error: Error): Promise<SignInOutcome> => {
        throw error;
      },
    ],
  ])('a sign-in step that %s is a 500 page and one line of its class acs-16.7', async (_title, fail) => {
    const watched = watchConsole();
    const h = await harness();
    const visit = await start(h);
    const message = `cannot sign in for ${RETURN} ${DB} ${digest(VERIFIER)} ${visit.cookie}`;
    h.state.attempt = () => fail(new RangeError(message));
    const reply = await postPassword(h, visit);
    expect(reply.status).toBe(500);
    expect(reply.body).toBe(bindRefusedPage('failed'));
    expect(reply.headers.location).toBeUndefined();
    expect(h.lines).toEqual([`account-service: bind failed at=${iso(T0)} error=RangeError`]);
    expectHoldsNone(h.lines.join('\n'), BIND, NAME, cookieValueOf(visit.cookie));
    expectSilent(watched);
  });
});

describe('what a bind keeps in memory after Continue', () => {
  test('a timer drops the code after its 60 s, though the clock stands still acs-16.4', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const h = await harness();
    const first = await codeFor(h);
    const second = await codeFor(h);
    vi.advanceTimersByTime(59_000);
    expectTicket(await redeem(h, right(first)));
    vi.advanceTimersByTime(2_000);
    expectCodeRefused(await redeem(h, right(second)));
  });

  test('a timer drops where the browser was sent, though the clock stands still acs-16.6', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const h = await harness();
    const visit = await signIn(h, await start(h));
    const code = await codeAfter(h, visit);
    vi.advanceTimersByTime(59_000);
    expect(await codeAfter(h, visit)).toBe(code);
    vi.advanceTimersByTime(2_000);
    const reply = await press(h, visit, 'continue');
    expect(reply.status).toBe(400);
    expect(reply.body).toBe(bindEndedPage());
  });

  test('the timer of one code leaves another good acs-16.4', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const h = await harness();
    const first = await codeFor(h);
    vi.advanceTimersByTime(30_000);
    const second = await codeFor(h);
    vi.advanceTimersByTime(32_000);
    expectCodeRefused(await redeem(h, right(first)));
    expectTicket(await redeem(h, right(second)));
  });

  test('its timers do not keep the process up acs-16.6', async () => {
    const h = await harness();
    const visit = await signIn(h, await start(h));
    const spy = vi.spyOn(globalThis, 'setTimeout');
    await codeAfter(h, visit);
    const held = spy.mock.results.map(({ value }) => (value as NodeJS.Timeout).hasRef());
    // One for the bind's record, one for its code.
    expect(held).toEqual([false, false]);
  });
});

describe('what a bind stores', () => {
  test("its one write is the ticket's record, at the redemption acs-16.7", async () => {
    const h = await harness();
    const begun = await start(h);
    const visit = await signIn(h, begun);
    await show(h, visit);
    const code = await codeAfter(h, visit);
    expectCodeRefused(await redeem(h, { ...right(code), verifier: OTHER_VERIFIER }));
    expect(h.writes).toEqual([]);

    const ticket = expectTicket(await redeem(h, right(code)));
    expectCodeRefused(await redeem(h, right(code)));
    const id = digest(ticket);
    const payload = { account: SUB, world: NAME };
    expect(h.writes).toEqual([{ op: 'upsert', model: 'WorldTicket', id, payload, expiresIn: 60 }]);

    const record = await h.store.adapter('WorldTicket').find(id);
    expect(record).toEqual(payload);
    const dump = JSON.stringify([h.writes, record]);
    const hidden = [RETURN, digest(VERIFIER), VERIFIER, code, ticket];
    for (const value of [...hidden, cookieValueOf(begun.cookie), cookieValueOf(visit.cookie)]) {
      expect(dump).not.toContain(value);
    }
  });
});
