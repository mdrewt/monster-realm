// The owner's requests to a bundled host: which tokens count as the host's, what is sent and in
// which order, what a refusal says, and the one connection it all rides on.
import { createHmac, generateKeyPairSync, type KeyObject, sign } from 'node:crypto';
import { once } from 'node:events';
import * as http from 'node:http';
import type * as net from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AccessRule } from '../../launcher/src/bridge';
import type { Endpoint } from './hostGate';
import {
  type Connect,
  type HostAnswer,
  type HostRequest,
  nodeConnect,
  type OwnerSession,
  openOwnerSession,
  PublishRefusal,
  tokenIdentity,
  tokenIssuedAt,
} from './publish';

const cleanups: (() => void | Promise<void>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

// --- tokens as a host signs them ---------------------------------------------------------------

const KEYS = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const OTHER_KEYS = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const PEM = KEYS.publicKey.export({ type: 'spki', format: 'pem' }).toString();

const IDENTITY = 'c2ab'.repeat(16);
const OWNER = 'c2cd'.repeat(16);
const PLAYER = 'c2ef'.repeat(16);
const NOW_S = 1_800_000_000;
const NOW_MS = NOW_S * 1000;

const HEADER = { alg: 'ES256', typ: 'JWT' };
const CLAIMS = {
  hex_identity: IDENTITY,
  sub: 'a-subject',
  iss: 'localhost',
  aud: ['spacetimedb'],
  iat: NOW_S,
};

const base64url = (text: string): string => Buffer.from(text).toString('base64url');
const json = (value: unknown): string => base64url(JSON.stringify(value));

/** `<head>.<body>` with the ES256 signature of exactly that text. */
function signedText(
  head: string,
  body: string,
  key: KeyObject = KEYS.privateKey,
  dsaEncoding: 'ieee-p1363' | 'der' = 'ieee-p1363',
): string {
  const text = `${head}.${body}`;
  return `${text}.${sign('sha256', Buffer.from(text), { key, dsaEncoding }).toString('base64url')}`;
}

const signed = (claims: unknown, header: unknown = HEADER, key?: KeyObject): string =>
  signedText(json(header), json(claims), key);

/** A token of the key whose payload is `size` bytes long. */
function tokenWithPayloadOf(size: number): string {
  const bare = JSON.stringify({ ...CLAIMS, pad: '' }).length;
  return signed({ ...CLAIMS, pad: 'x'.repeat(size - bare) });
}

const MINTED_TOKEN = signed(CLAIMS);
const OWNER_TOKEN = signed({ ...CLAIMS, hex_identity: OWNER, sub: 'the-owner' });

const segment = (token: string, index: number): string => token.split('.')[index] ?? '';

function hs256(): string {
  const text = `${json({ ...HEADER, alg: 'HS256' })}.${json(CLAIMS)}`;
  return `${text}.${createHmac('sha256', PEM).update(text).digest('base64url')}`;
}

/** The same token with its signature in the other base64 alphabet, where the two differ. */
function plainBase64Signature(): string {
  for (;;) {
    const token = signed(CLAIMS);
    const signature = segment(token, 2);
    if (!/[-_]/.test(signature)) continue;
    const plain = signature.replaceAll('-', '+').replaceAll('_', '/');
    return `${segment(token, 0)}.${segment(token, 1)}.${plain}`;
  }
}

const without = (claim: keyof typeof CLAIMS): Record<string, unknown> =>
  Object.fromEntries(Object.entries(CLAIMS).filter(([name]) => name !== claim));

describe('tokenIdentity and tokenIssuedAt', () => {
  it("[lpw-13.1] read the identity and the time of a token of the world's key", () => {
    expect(tokenIdentity(MINTED_TOKEN, PEM)).toBe(IDENTITY);
    expect(tokenIssuedAt(MINTED_TOKEN, PEM)).toBe(NOW_S);
  });

  it('[lpw-13.1] accept a token of 4096 bytes and refuse a longer one', () => {
    const longest = tokenWithPayloadOf(2979);
    const tooLong = tokenWithPayloadOf(2980);
    expect(Buffer.byteLength(longest)).toBe(4096);
    expect(Buffer.byteLength(tooLong)).toBeGreaterThan(4096);
    expect(tokenIdentity(longest, PEM)).toBe(IDENTITY);
    expect(tokenIdentity(tooLong, PEM)).toBeUndefined();
    expect(tokenIssuedAt(tooLong, PEM)).toBeUndefined();
  });

  it.each([
    { label: 'signed by another key', token: signed(CLAIMS, HEADER, OTHER_KEYS.privateKey) },
    {
      label: 'whose payload was changed',
      token: `${segment(MINTED_TOKEN, 0)}.${json({ ...CLAIMS, hex_identity: OWNER })}.${segment(MINTED_TOKEN, 2)}`,
    },
    {
      label: 'of alg none with no signature',
      token: `${json({ ...HEADER, alg: 'none' })}.${json(CLAIMS)}.`,
    },
    {
      label: 'of alg none with a good signature',
      token: signed(CLAIMS, { ...HEADER, alg: 'none' }),
    },
    { label: 'of alg HS256 keyed with the public key', token: hs256() },
    {
      label: 'of alg HS256 with a good ES256 signature',
      token: signed(CLAIMS, { ...HEADER, alg: 'HS256' }),
    },
    { label: 'whose header names no alg', token: signed(CLAIMS, { typ: 'JWT' }) },
    {
      label: 'with a DER signature',
      token: signedText(json(HEADER), json(CLAIMS), KEYS.privateKey, 'der'),
    },
    { label: 'of another issuer', token: signed({ ...CLAIMS, iss: 'https://localhost' }) },
    { label: 'with a list of issuers', token: signed({ ...CLAIMS, iss: ['localhost'] }) },
    { label: 'with no issuer', token: signed(without('iss')) },
    { label: 'with no hex_identity', token: signed(without('hex_identity')) },
    {
      label: 'whose hex_identity has 63 digits',
      token: signed({ ...CLAIMS, hex_identity: IDENTITY.slice(1) }),
    },
    {
      label: 'whose hex_identity has 65 digits',
      token: signed({ ...CLAIMS, hex_identity: `${IDENTITY}a` }),
    },
    {
      label: 'whose hex_identity is not hex',
      token: signed({ ...CLAIMS, hex_identity: 'g'.repeat(64) }),
    },
    {
      label: 'whose hex_identity is uppercase',
      token: signed({ ...CLAIMS, hex_identity: IDENTITY.toUpperCase() }),
    },
    {
      label: 'whose hex_identity is a list',
      token: signed({ ...CLAIMS, hex_identity: [IDENTITY] }),
    },
    { label: 'of two segments', token: `${segment(MINTED_TOKEN, 0)}.${segment(MINTED_TOKEN, 1)}` },
    { label: 'of four segments', token: `${MINTED_TOKEN}.${segment(MINTED_TOKEN, 2)}` },
    { label: 'padded with =', token: `${MINTED_TOKEN}=` },
    { label: 'ending in a line break', token: `${MINTED_TOKEN}\n` },
    { label: 'signed over a padded payload', token: signedText(json(HEADER), `${json(CLAIMS)}=`) },
    { label: 'whose signature is in plain base64', token: plainBase64Signature() },
    { label: 'whose payload is null', token: signed(null) },
    { label: 'whose header is null', token: signed(CLAIMS, null) },
    { label: 'whose payload is not JSON', token: signedText(json(HEADER), base64url('{"iss"')) },
    { label: 'whose header is not JSON', token: signedText(base64url('ES256'), json(CLAIMS)) },
    { label: 'that is empty', token: '' },
  ])('[lpw-13.1] refuse a token $label', ({ token }) => {
    expect(tokenIdentity(token, PEM)).toBeUndefined();
    expect(tokenIssuedAt(token, PEM)).toBeUndefined();
  });

  it.each([
    { label: 'undefined', value: undefined },
    { label: 'null', value: null },
    { label: 'a number', value: 7 },
    { label: 'an object', value: {} },
    { label: 'a list holding a token', value: [MINTED_TOKEN] },
  ])('[lpw-13.1] refuse $label in place of a token', ({ value }) => {
    expect(tokenIdentity(value as unknown as string, PEM)).toBeUndefined();
    expect(tokenIssuedAt(value as unknown as string, PEM)).toBeUndefined();
  });

  it.each([
    { label: 'empty', pem: '' },
    { label: 'plain words', pem: 'not a key' },
    { label: 'cut short', pem: PEM.slice(0, 60) },
    {
      label: 'a PEM of nonsense',
      pem: '-----BEGIN PUBLIC KEY-----\nMFkwEwYH\n-----END PUBLIC KEY-----\n',
    },
  ])('[lpw-13.1] refuse every token when the key text is $label', ({ pem }) => {
    expect(tokenIdentity(MINTED_TOKEN, pem)).toBeUndefined();
    expect(tokenIssuedAt(MINTED_TOKEN, pem)).toBeUndefined();
  });

  it.each([
    { label: 'missing', claims: without('iat') },
    { label: 'a string', claims: { ...CLAIMS, iat: String(NOW_S) } },
  ])('[lpw-13.1] give no time when iat is $label', ({ claims }) => {
    expect(tokenIssuedAt(signed(claims), PEM)).toBeUndefined();
  });
});

// --- a session over a fake connection ----------------------------------------------------------

const HOST: Endpoint = { address: '127.44.5.6', port: 40123 };
const DB = 'world-0011223344556677';
const WASM = Uint8Array.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0xff, 0x80]);
const PLAN_TOKEN = `0x${'5c'.repeat(32)}`;
const PLAN = { AutoMigrate: { break_clients: true, token: PLAN_TOKEN, migrate_plan: 'a plan' } };

const IDENTITY_PATH = '/v1/identity';
const DB_PATH = `/v1/database/${DB}`;
const PRE_PUBLISH_PATH = `${DB_PATH}/pre_publish`;
const UPGRADE_PATH = `${DB_PATH}?policy=BreakClients&token=${PLAN_TOKEN}`;
const SYNC_PATH = `${DB_PATH}/call/sync_content`;
const ADMIT_PATH = `${DB_PATH}/call/set_world_access`;
const NAMES_PATH = `${DB_PATH}/call/set_world_names`;
const SQL_PATH = `${DB_PATH}/sql`;
const CHECK_PATH = `${DB_PATH}/call/check_account_for`;
const NAME = `spki:${'a1'.repeat(32)}/${DB}`;
/** A stand-in for a joiner's ticket: 43 base64url characters. */
const TICKET = 'Tk-1_'.padEnd(43, 'x');

const ok = (value: unknown): HostAnswer => ({ status: 200, body: JSON.stringify(value) });
const MINT = ok({ identity: IDENTITY, token: MINTED_TOKEN });

/** The host's answer to `SELECT rule FROM world_access`, its rule a sum of `variants`. */
const ruleRows = (
  rows: unknown,
  variants: readonly string[] = ['open', 'password', 'allowlist'],
): HostAnswer =>
  ok([
    {
      schema: {
        elements: [
          {
            name: { some: 'rule' },
            algebraic_type: {
              Sum: {
                variants: variants.map((name) => ({
                  name: { some: name },
                  algebraic_type: { Product: { elements: [] } },
                })),
              },
            },
          },
        ],
      },
      rows,
      total_duration_micros: 7,
    },
  ]);

/** The host's answer to a query for identities. */
const identityRows = (...identities: readonly string[]): HostAnswer =>
  ok([
    {
      schema: { elements: [{ name: { some: 'identity' }, algebraic_type: {} }] },
      rows: identities.map((identity) => [[`0x${identity}`]]),
      total_duration_micros: 7,
    },
  ]);

interface FakeHost {
  readonly connect: Connect;
  readonly opened: readonly Endpoint[];
  readonly sent: readonly HostRequest[];
  closes(): number;
}

/** A host that answers as the real one does, but for the paths `answers` replaces. */
function fakeHost(answers: Record<string, () => Promise<HostAnswer>> = {}): FakeHost {
  const opened: Endpoint[] = [];
  const sent: HostRequest[] = [];
  let closes = 0;
  return {
    opened,
    sent,
    closes: () => closes,
    connect: (host) => {
      opened.push(host);
      return {
        send: async (request) => {
          sent.push(request);
          const replaced = answers[request.path];
          if (replaced !== undefined) return replaced();
          if (request.path === IDENTITY_PATH) return MINT;
          if (request.path.endsWith('/pre_publish')) return ok(PLAN);
          if (request.path.endsWith('/sql')) return ruleRows([]);
          if (request.path.endsWith('/call/check_account_for')) return ok([0, true]);
          return ok({ Success: { op: 'created' } });
        },
        close: () => {
          closes += 1;
        },
      };
    },
  };
}

const openOn = (host: FakeHost, nowMs = NOW_MS): Promise<OwnerSession> =>
  openOwnerSession(host.connect, HOST, PEM, () => nowMs);

/** What the player is told; fails unless `promise` rejected with a `PublishRefusal`. */
async function refusalOf(promise: Promise<unknown>): Promise<string> {
  const outcome: unknown = await promise.then(
    () => 'it was accepted',
    (error: unknown) => error,
  );
  if (!(outcome instanceof PublishRefusal)) {
    throw new Error(`expected a PublishRefusal, got ${String(outcome)}`);
  }
  expect(outcome.message.trim()).not.toBe('');
  return outcome.message;
}

/** A request with its header names in lower case and its body as hex. */
function shown(request: HostRequest | undefined): unknown {
  if (request === undefined) return undefined;
  const { method, path, headers = {}, body } = request;
  return {
    method,
    path,
    headers: Object.fromEntries(
      Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value]),
    ),
    body: typeof body === 'string' ? hex(Buffer.from(body)) : hex(body ?? new Uint8Array()),
  };
}

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString('hex');

const asOwner = (method: string, path: string, type: string, body: Uint8Array): unknown => ({
  method,
  path,
  headers: { authorization: `Bearer ${OWNER_TOKEN}`, 'content-type': type },
  body: hex(body),
});

function expectNoToken(message: string, token: string): void {
  expect(message).not.toContain(token);
  for (const index of [0, 1, 2]) expect(message).not.toContain(segment(token, index));
}

const ANOTHER_PROGRAM = "another program answers at the host's address";

describe('openOwnerSession', () => {
  it('[lpw-13.1] first asks for an identity, giving no credential', async () => {
    const host = fakeHost();
    const session = await openOn(host);
    expect(host.opened).toEqual([HOST]);
    expect(host.sent).toHaveLength(1);
    const [first] = host.sent;
    expect(first?.method).toBe('POST');
    expect(first?.path).toBe(IDENTITY_PATH);
    const names = Object.keys(first?.headers ?? {}).map((name) => name.toLowerCase());
    expect(names).not.toContain('authorization');
    expect(session.minted).toEqual({ identity: IDENTITY, token: MINTED_TOKEN });
    expect(host.closes()).toBe(0);
  });

  it('[lpw-13.1] accepts a token of exactly 5 seconds ago', async () => {
    const token = signed({ ...CLAIMS, iat: NOW_S - 5 });
    const host = fakeHost({ [IDENTITY_PATH]: async () => ok({ identity: IDENTITY, token }) });
    expect((await openOn(host)).minted).toEqual({ identity: IDENTITY, token });
  });

  it('[lpw-13.1] accepts a token of exactly 5 seconds ahead', async () => {
    const token = signed({ ...CLAIMS, iat: NOW_S + 5 });
    const host = fakeHost({ [IDENTITY_PATH]: async () => ok({ identity: IDENTITY, token }) });
    expect((await openOn(host)).minted).toEqual({ identity: IDENTITY, token });
  });

  const MARKER = 'squirrel';
  const imposter = (value: Record<string, unknown>): HostAnswer => ok({ ...value, note: MARKER });
  const mint = (claims: unknown, key?: KeyObject): HostAnswer =>
    imposter({ identity: IDENTITY, token: signed(claims, HEADER, key) });

  it.each([
    { label: 'a token of another key', answer: mint(CLAIMS, OTHER_KEYS.privateKey) },
    { label: 'a token of 6 seconds ago', answer: mint({ ...CLAIMS, iat: NOW_S - 6 }) },
    { label: 'a token of 6 seconds ahead', answer: mint({ ...CLAIMS, iat: NOW_S + 6 }) },
    { label: 'a token with no time', answer: mint(without('iat')) },
    {
      label: "an identity that is not the token's",
      answer: imposter({ identity: OWNER, token: MINTED_TOKEN }),
    },
    { label: 'a token with no identity beside it', answer: imposter({ token: MINTED_TOKEN }) },
    { label: 'no token', answer: imposter({ identity: IDENTITY }) },
    { label: 'a token that is a number', answer: imposter({ identity: IDENTITY, token: 7 }) },
    {
      label: 'a good token with a 201',
      answer: { ...imposter({ identity: IDENTITY, token: MINTED_TOKEN }), status: 201 },
    },
    {
      label: 'a good token with a 500',
      answer: { ...imposter({ identity: IDENTITY, token: MINTED_TOKEN }), status: 500 },
    },
    {
      label: 'text that is not JSON',
      answer: { status: 200, body: `${MARKER} ${MINTED_TOKEN}` },
    },
    { label: 'null', answer: ok(null) },
    { label: 'a list', answer: ok([MARKER, MINTED_TOKEN]) },
    { label: 'nothing', answer: { status: 200, body: '' } },
  ])('[lpw-13.1] refuses a host that answers $label', async ({ answer }) => {
    const host = fakeHost({ [IDENTITY_PATH]: async () => answer });
    const message = await refusalOf(openOn(host));
    expect(message).toContain(ANOTHER_PROGRAM);
    expect(message).not.toContain(MARKER);
    expect(message).not.toContain('eyJ');
    expect(host.closes()).toBeGreaterThan(0);
    expect(host.sent).toHaveLength(1);
  });

  it('[lpw-13.1] says a host did not answer, and does not call it another program', async () => {
    const host = fakeHost({
      [IDENTITY_PATH]: async () => {
        throw new Error('connect ECONNREFUSED (test)');
      },
    });
    expect(await refusalOf(openOn(host))).not.toContain(ANOTHER_PROGRAM);
    expect(host.closes()).toBeGreaterThan(0);
  });

  it('[lpw-13.1] sends every request on one connection, and close() ends it', async () => {
    const host = fakeHost();
    const session = await openOn(host);
    await session.createDatabase(DB, OWNER_TOKEN, WASM);
    await session.syncContent(DB, OWNER_TOKEN);
    expect(host.opened).toHaveLength(1);
    expect(host.closes()).toBe(0);
    session.close();
    expect(host.closes()).toBe(1);
  });
});

describe('the requests of an owner session', () => {
  it('[lpw-13.1] createDatabase puts the module as the owner', async () => {
    const host = fakeHost();
    await (await openOn(host)).createDatabase(DB, OWNER_TOKEN, WASM);
    expect(host.sent.slice(1).map(shown)).toEqual([
      asOwner('PUT', DB_PATH, 'application/wasm', WASM),
    ]);
  });

  it('[lpw-13.1] syncContent calls sync_content as the owner', async () => {
    const host = fakeHost();
    await (await openOn(host)).syncContent(DB, OWNER_TOKEN);
    expect(host.sent.slice(1).map(shown)).toEqual([
      asOwner('POST', SYNC_PATH, 'application/json', Buffer.from('[]')),
    ]);
  });

  it('[lpw-13.1] setAccess adds the identity through set_world_access', async () => {
    const host = fakeHost();
    await (await openOn(host)).setAccess(DB, OWNER_TOKEN, 'open', [PLAYER]);
    expect(host.sent.slice(1).map(shown)).toEqual([
      asOwner(
        'POST',
        ADMIT_PATH,
        'application/json',
        Buffer.from(`[{"open":[]},[["0x${PLAYER}"]]]`),
      ),
    ]);
  });

  it('nameWorld gives the names through set_world_names as the owner', async () => {
    const host = fakeHost();
    await (await openOn(host)).nameWorld(DB, OWNER_TOKEN, [NAME, 'ip:192.0.2.1:24000']);
    expect(host.sent.slice(1).map(shown)).toEqual([
      asOwner(
        'POST',
        NAMES_PATH,
        'application/json',
        Buffer.from(`[["${NAME}","ip:192.0.2.1:24000"]]`),
      ),
    ]);
  });

  it('[lpw-13.4] upgradeDatabase asks for the plan, then publishes with its token', async () => {
    const host = fakeHost();
    await (await openOn(host)).upgradeDatabase(DB, OWNER_TOKEN, WASM);
    expect(host.sent.slice(1).map(shown)).toEqual([
      asOwner('POST', PRE_PUBLISH_PATH, 'application/wasm', WASM),
      asOwner('PUT', UPGRADE_PATH, 'application/wasm', WASM),
    ]);
  });

  // The host prints the token's hash without its leading zeros.
  it.each([
    { label: '63 digits', planToken: `0x${PLAN_TOKEN.slice(3)}` },
    { label: 'one digit', planToken: '0x7' },
    { label: '64 digits', planToken: PLAN_TOKEN },
  ])('[lpw-13.4] upgradeDatabase sends back a token of $label as the host gave it', async ({
    planToken,
  }) => {
    const plan = { AutoMigrate: { ...PLAN.AutoMigrate, token: planToken } };
    const host = fakeHost({ [PRE_PUBLISH_PATH]: async () => ok(plan) });
    await (await openOn(host)).upgradeDatabase(DB, OWNER_TOKEN, WASM);
    expect(host.sent.slice(1).map(shown)).toEqual([
      asOwner('POST', PRE_PUBLISH_PATH, 'application/wasm', WASM),
      asOwner('PUT', `${DB_PATH}?policy=BreakClients&token=${planToken}`, 'application/wasm', WASM),
    ]);
  });

  it.each([
    { label: 'a 403', answer: { ...ok(PLAN), status: 403 } },
    { label: 'a 201', answer: { ...ok(PLAN), status: 201 } },
    { label: 'text that is not JSON', answer: { status: 200, body: `plan ${PLAN_TOKEN}` } },
    { label: 'null', answer: ok(null) },
    {
      label: 'a plan only a person can carry out',
      answer: ok({ ManualMigrate: PLAN.AutoMigrate }),
    },
    { label: 'a token outside a plan', answer: ok({ token: PLAN_TOKEN }) },
    { label: 'an empty plan', answer: ok({ AutoMigrate: null }) },
    { label: 'a plan with no token', answer: ok({ AutoMigrate: { break_clients: false } }) },
    { label: 'a numeric token', answer: ok({ AutoMigrate: { token: 7 } }) },
    { label: 'a token of no digit', answer: ok({ AutoMigrate: { token: '0x' } }) },
    { label: 'a token of 65 digits', answer: ok({ AutoMigrate: { token: `${PLAN_TOKEN}c` } }) },
    {
      label: 'a token with an uppercase digit',
      answer: ok({ AutoMigrate: { token: `${PLAN_TOKEN.slice(0, -1)}C` } }),
    },
    {
      label: 'a token with a letter that is not hex',
      answer: ok({ AutoMigrate: { token: `${PLAN_TOKEN.slice(0, -1)}g` } }),
    },
    { label: 'a token with no 0x', answer: ok({ AutoMigrate: { token: PLAN_TOKEN.slice(2) } }) },
    {
      label: 'a token that adds a parameter',
      answer: ok({ AutoMigrate: { token: `${PLAN_TOKEN}&clear=true` } }),
    },
  ])('[lpw-13.4] upgradeDatabase publishes nothing when the host answers $label', async ({
    answer,
  }) => {
    const host = fakeHost({ [PRE_PUBLISH_PATH]: async () => answer });
    const session = await openOn(host);
    await refusalOf(session.upgradeDatabase(DB, OWNER_TOKEN, WASM));
    expect(host.sent.slice(1).map(({ method, path }) => [method, path])).toEqual([
      ['POST', PRE_PUBLISH_PATH],
    ]);
  });

  it.each([
    'clear',
    'delete',
    DB,
  ])('[lpw-13.5] nothing sent for the database %s asks for its data to go', async (db) => {
    const host = fakeHost();
    const session = await openOn(host);
    await session.createDatabase(db, OWNER_TOKEN, WASM);
    await session.upgradeDatabase(db, OWNER_TOKEN, WASM);
    await session.syncContent(db, OWNER_TOKEN);
    await session.setAccess(db, OWNER_TOKEN, 'open', [PLAYER]);
    expect(host.sent).toHaveLength(6);
    for (const { path } of host.sent) {
      const { pathname, search } = new URL(path, 'http://host');
      // The database's own segment is the only one that may hold its name.
      const rest = pathname.split('/').filter((_, i) => i !== 3);
      expect(`${rest.join('/')}${search}`).not.toMatch(/clear|delete/i);
    }
  });

  it('[lpw-13.2] no path or query holds a token', async () => {
    const host = fakeHost();
    const session = await openOn(host);
    await session.createDatabase(DB, OWNER_TOKEN, WASM);
    await session.upgradeDatabase(DB, OWNER_TOKEN, WASM);
    await session.syncContent(DB, OWNER_TOKEN);
    await session.setAccess(DB, OWNER_TOKEN, 'open', [PLAYER]);
    expect(host.sent).toHaveLength(6);
    for (const { path } of host.sent) {
      expectNoToken(path, OWNER_TOKEN);
      expectNoToken(path, MINTED_TOKEN);
    }
  });
});

// --- arguments a session refuses ---------------------------------------------------------------

type Call = (session: OwnerSession, db: string, token: string) => Promise<unknown>;

const METHODS: readonly { readonly tag: string; readonly name: string; readonly call: Call }[] = [
  {
    tag: 'lpw-13.1',
    name: 'createDatabase',
    call: (s, db, token) => s.createDatabase(db, token, WASM),
  },
  {
    tag: 'lpw-13.1',
    name: 'upgradeDatabase',
    call: (s, db, token) => s.upgradeDatabase(db, token, WASM),
  },
  { tag: 'lpw-13.1', name: 'syncContent', call: (s, db, token) => s.syncContent(db, token) },
  {
    tag: 'lpw-13.1',
    name: 'setAccess',
    call: (s, db, token) => s.setAccess(db, token, 'open', [PLAYER]),
  },
  { tag: 'lpw-13.1', name: 'nameWorld', call: (s, db, token) => s.nameWorld(db, token, [NAME]) },
  { tag: 'lpw-14.6', name: 'ruleInForce', call: (s, db, token) => s.ruleInForce(db, token) },
  {
    tag: 'lpw-14.6',
    name: 'holdsAdmission',
    call: (s, db, token) => s.holdsAdmission(db, token, PLAYER),
  },
  { tag: 'lpw-14.6', name: 'liveIdentities', call: (s, db, token) => s.liveIdentities(db, token) },
  {
    tag: 'lpw-14.7',
    name: 'checkAccountFor',
    call: (s, db, token) => s.checkAccountFor(db, token, PLAYER, TICKET),
  },
];

const LONGEST_TOKEN = `a.b.${'c'.repeat(4092)}`;

describe.each(METHODS)('the arguments of $name', ({ tag, call }) => {
  it.each([
    '',
    'my world',
    '../w',
    'w/x',
    'w?clear=true',
    'w%2f',
    'a'.repeat(65),
  ])(`[${tag}] sends nothing for the database name %j`, async (db) => {
    const host = fakeHost();
    const session = await openOn(host);
    await refusalOf(call(session, db, OWNER_TOKEN));
    expect(host.sent).toHaveLength(1);
  });

  it.each([
    { label: 'empty', token: '' },
    { label: 'of two segments', token: 'a.b' },
    { label: 'of four segments', token: 'a.b.c.d' },
    { label: 'with an empty segment', token: 'a..c' },
    { label: 'with a space', token: 'a.b.c d' },
    { label: 'that adds a header', token: 'a.b.c\r\nX-Other: 1' },
    { label: 'with padding', token: 'a.b.cc==' },
    { label: 'of 4097 bytes', token: `${LONGEST_TOKEN}c` },
  ])(`[${tag}] sends nothing for a token $label`, async ({ token }) => {
    const host = fakeHost();
    const session = await openOn(host);
    const message = await refusalOf(call(session, DB, token));
    if (token !== '') expect(message).not.toContain(token);
    expect(host.sent).toHaveLength(1);
  });

  it(`[${tag}] accepts the longest name and the longest token`, async () => {
    const host = fakeHost();
    const session = await openOn(host);
    await call(session, 'a'.repeat(64), LONGEST_TOKEN);
    expect(host.sent.length).toBeGreaterThan(1);
  });
});

describe('the identities setAccess takes', () => {
  it.each([
    '',
    PLAYER.slice(1),
    `${PLAYER}a`,
    PLAYER.toUpperCase(),
    `0x${PLAYER}`,
    'g'.repeat(64),
  ])('[lpw-13.1] sends nothing for %j', async (identity) => {
    const host = fakeHost();
    const session = await openOn(host);
    await refusalOf(session.setAccess(DB, OWNER_TOKEN, 'open', [identity]));
    expect(host.sent).toHaveLength(1);
  });
});

describe('the names nameWorld takes', () => {
  it.each([
    { label: 'an empty name', names: [''] },
    { label: 'a name of 257 characters', names: ['a'.repeat(257)] },
    { label: 'a name with a space', names: ['a b'] },
    { label: 'a name ending in a line break', names: ['a\n'] },
    { label: 'a name with DEL', names: [`a${String.fromCharCode(0x7f)}`] },
    { label: 'a name beyond ASCII', names: [`a${String.fromCharCode(0xe9)}`] },
    { label: 'a numeric name', names: [7] },
    { label: 'a bad name after a good one', names: [NAME, 'a b'] },
    { label: 'a bare name', names: NAME },
    { label: 'null', names: null },
    { label: 'an object', names: { 0: NAME, length: 1 } },
  ])('sends nothing for $label', async ({ names }) => {
    const host = fakeHost();
    const session = await openOn(host);
    await refusalOf(session.nameWorld(DB, OWNER_TOKEN, names as unknown as string[]));
    expect(host.sent).toHaveLength(1);
  });

  it('sends the first and the last visible character and a name of 256', async () => {
    const names = ['!', '~', 'a'.repeat(256)];
    const host = fakeHost();
    await (await openOn(host)).nameWorld(DB, OWNER_TOKEN, names);
    expect(host.sent.at(-1)?.body).toBe(JSON.stringify([names]));
  });
});

// --- what a refusal says -----------------------------------------------------------------------

/** Each request a session sends as the owner: the call that sends it, and its path. */
const REQUESTS: readonly {
  readonly tag: string;
  readonly name: string;
  readonly call: (session: OwnerSession) => Promise<void>;
  readonly path: string;
}[] = [
  {
    tag: 'lpw-13.1',
    name: 'the publish of a creation',
    call: (s) => s.createDatabase(DB, OWNER_TOKEN, WASM),
    path: DB_PATH,
  },
  {
    tag: 'lpw-13.4',
    name: 'the plan of an upgrade',
    call: (s) => s.upgradeDatabase(DB, OWNER_TOKEN, WASM),
    path: PRE_PUBLISH_PATH,
  },
  {
    tag: 'lpw-13.4',
    name: 'the publish of an upgrade',
    call: (s) => s.upgradeDatabase(DB, OWNER_TOKEN, WASM),
    path: UPGRADE_PATH,
  },
  {
    tag: 'lpw-13.1',
    name: 'sync_content',
    call: (s) => s.syncContent(DB, OWNER_TOKEN),
    path: SYNC_PATH,
  },
  {
    tag: 'lpw-13.1',
    name: 'set_world_access',
    call: (s) => s.setAccess(DB, OWNER_TOKEN, 'open', [PLAYER]),
    path: ADMIT_PATH,
  },
  {
    tag: 'lpw-13.1',
    name: 'set_world_names',
    call: (s) => s.nameWorld(DB, OWNER_TOKEN, [NAME]),
    path: NAMES_PATH,
  },
];

const [ESC, BEL, NUL, DEL, CSI] = [0x1b, 0x07, 0x00, 0x7f, 0x9b].map((code) =>
  String.fromCharCode(code),
);

describe.each(REQUESTS)('a refusal of $name', ({ tag, call, path }) => {
  async function messageFor(answer: () => Promise<HostAnswer>): Promise<string> {
    const host = fakeHost({ [path]: answer });
    const message = await refusalOf(call(await openOn(host)));
    expect(host.sent.at(-1)?.path).toBe(path);
    return message;
  }
  const messageOfBody = (body: string): Promise<string> =>
    messageFor(async () => ({ status: 500, body }));

  it.each([
    201, 400, 403, 530,
  ])(`[${tag}] names the status %i and what the host said`, async (status) => {
    const message = await messageFor(async () => ({ status, body: 'ownership required' }));
    expect(message).toContain(String(status));
    expect(message).toContain('ownership required');
  });

  it(`[${tag}] is told when the connection fails, without the token`, async () => {
    const message = await messageFor(async () => {
      throw new Error(`write ECONNRESET Authorization: Bearer ${OWNER_TOKEN}`);
    });
    expectNoToken(message, OWNER_TOKEN);
  });

  it.each([
    { label: 'the header', body: `{"error":"Authorization: Bearer ${OWNER_TOKEN}"}` },
    { label: 'the bare token', body: OWNER_TOKEN },
    { label: 'the token twice', body: `${OWNER_TOKEN} and ${OWNER_TOKEN}` },
    {
      label: 'the token with a control character inside',
      body: `${OWNER_TOKEN.slice(0, 60)}${NUL}${OWNER_TOKEN.slice(60)}`,
    },
  ])('[lpw-13.2] shows [token] when the host echoes $label', async ({ body }) => {
    const message = await messageOfBody(body);
    expectNoToken(message, OWNER_TOKEN);
    expect(message).toContain('[token]');
  });

  it('[lpw-13.2] shows [token] for a token that is not one of the session', async () => {
    const stranger = signed({ ...CLAIMS, hex_identity: PLAYER, sub: 'a-stranger' });
    const message = await messageOfBody(`before ${stranger} after`);
    expect(message).toContain('before [token] after');
    expectNoToken(message, stranger);
  });

  // The token begins with "e": one of its characters left after the padding would show as "Ze".
  it.each([
    200, 290, 297, 299,
  ])('[lpw-13.2] leaves no part of a token that starts at character %i', async (before) => {
    const message = await messageOfBody(`${'Z'.repeat(before)}${OWNER_TOKEN}`);
    expect(message).toContain('ZZZ');
    expect(message).not.toMatch(/Ze/);
    expectNoToken(message, OWNER_TOKEN);
  });

  it('[lpw-13.2] holds at most 300 characters of a long answer', async () => {
    const message = await messageOfBody('Z'.repeat(5_000));
    const kept = message.split('Z').length - 1;
    expect(kept).toBeGreaterThan(0);
    expect(kept).toBeLessThanOrEqual(300);
  });

  it('[lpw-13.2] holds no control character of the answer', async () => {
    const message = await messageOfBody(`own${ESC}er${BEL}ship${DEL} req${CSI}uired${NUL}`);
    expect(message).toContain('ownership required');
    for (const control of [ESC, BEL, DEL, CSI, NUL]) expect(message).not.toContain(control);
  });
});

describe('a refusal, its step', () => {
  it('[lpw-13.1] tells a refused publish, sync_content and set_world_access apart', async () => {
    const said = async (path: string, call: (s: OwnerSession) => Promise<void>): Promise<string> =>
      refusalOf(call(await openOn(fakeHost({ [path]: async () => ({ status: 403, body: '' }) }))));
    const messages = [
      await said(DB_PATH, (s) => s.createDatabase(DB, OWNER_TOKEN, WASM)),
      await said(SYNC_PATH, (s) => s.syncContent(DB, OWNER_TOKEN)),
      await said(ADMIT_PATH, (s) => s.setAccess(DB, OWNER_TOKEN, 'open', [PLAYER])),
    ];
    expect(new Set(messages).size).toBe(3);
  });

  it('a refused nameWorld names its step and shows neither token', async () => {
    const body = `${OWNER_TOKEN} and ${MINTED_TOKEN}`;
    const host = fakeHost({ [NAMES_PATH]: async () => ({ status: 530, body }) });
    const message = await refusalOf((await openOn(host)).nameWorld(DB, OWNER_TOKEN, [NAME]));
    expect(message.startsWith('naming the world:')).toBe(true);
    expectNoToken(message, OWNER_TOKEN);
    expectNoToken(message, MINTED_TOKEN);
  });

  it('[lpw-13.2] quotes no unreadable plan through a parser message', async () => {
    const host = fakeHost({ [PRE_PUBLISH_PATH]: async () => ({ status: 200, body: OWNER_TOKEN }) });
    const session = await openOn(host);
    const message = await refusalOf(session.upgradeDatabase(DB, OWNER_TOKEN, WASM));
    expect(message).not.toContain('eyJ');
  });
});

// --- the access rule, admissions and the ticket ------------------------------------------------

/** What a refused call sent after the session's proof. */
async function sentByRefused(call: (session: OwnerSession) => Promise<unknown>): Promise<number> {
  const host = fakeHost();
  const session = await openOn(host);
  await refusalOf(call(session));
  return host.sent.length - 1;
}

/** The one request `call` sent, as the owner, whatever content type it named. */
async function askedOf(
  host: FakeHost,
  call: (session: OwnerSession) => Promise<unknown>,
): Promise<{ method: string; path: string; authorization: unknown; body: unknown }> {
  await call(await openOn(host));
  expect(host.sent).toHaveLength(2);
  const sent = host.sent[1];
  if (sent === undefined) throw new Error('nothing was sent');
  const headers = Object.entries(sent.headers ?? {});
  return {
    method: sent.method,
    path: sent.path,
    authorization: headers.find(([name]) => name.toLowerCase() === 'authorization')?.[1],
    body: Buffer.from(sent.body ?? '').toString(),
  };
}

const NOT_IDENTITIES = [
  { label: 'empty text', identity: '' },
  { label: '63 digits', identity: PLAYER.slice(1) },
  { label: '65 digits', identity: `${PLAYER}a` },
  { label: 'uppercase digits', identity: PLAYER.toUpperCase() },
  { label: 'a 0x in front', identity: `0x${PLAYER}` },
  { label: 'a quote and a space', identity: `${PLAYER.slice(3)}' o` },
];

describe('setAccess', () => {
  it('[lpw-14.8] names the password rule and every identity it admits', async () => {
    const host = fakeHost();
    await (await openOn(host)).setAccess(DB, OWNER_TOKEN, 'password', [PLAYER, IDENTITY]);
    expect(host.sent.slice(1).map(shown)).toEqual([
      asOwner(
        'POST',
        ADMIT_PATH,
        'application/json',
        Buffer.from(`[{"password":[]},[["0x${PLAYER}"],["0x${IDENTITY}"]]]`),
      ),
    ]);
  });

  it('[lpw-14.8] names the open rule and admits nobody for an empty list', async () => {
    const host = fakeHost();
    await (await openOn(host)).setAccess(DB, OWNER_TOKEN, 'open', []);
    expect(host.sent.at(-1)?.body).toBe('[{"open":[]},[]]');
  });

  it.each([
    { label: 'allowlist', rule: 'allowlist' },
    { label: 'empty text', rule: '' },
    { label: 'a capital letter', rule: 'Open' },
    { label: 'an object', rule: { open: [] } },
    { label: 'null', rule: null },
  ])('[lpw-14.8] sends nothing for a rule that is $label', async ({ rule }) => {
    const sent = await sentByRefused((s) =>
      s.setAccess(DB, OWNER_TOKEN, rule as unknown as AccessRule, [PLAYER]),
    );
    expect(sent).toBe(0);
  });

  it.each(NOT_IDENTITIES)('[lpw-14.8] sends nothing for a second identity of $label', async ({
    identity,
  }) => {
    const sent = await sentByRefused((s) =>
      s.setAccess(DB, OWNER_TOKEN, 'password', [PLAYER, identity]),
    );
    expect(sent).toBe(0);
  });
});

describe('ruleInForce', () => {
  const ruleOf = async (answer: HostAnswer): Promise<string> =>
    (await openOn(fakeHost({ [SQL_PATH]: async () => answer }))).ruleInForce(DB, OWNER_TOKEN);

  it('[lpw-14.6] asks for the rule over SQL as the owner', async () => {
    expect(await askedOf(fakeHost(), (s) => s.ruleInForce(DB, OWNER_TOKEN))).toEqual({
      method: 'POST',
      path: SQL_PATH,
      authorization: `Bearer ${OWNER_TOKEN}`,
      body: 'SELECT rule FROM world_access',
    });
  });

  it.each([
    { label: 'no row', rows: [], rule: 'open' },
    { label: 'variant 0', rows: [[[0, []]]], rule: 'open' },
    { label: 'variant 1', rows: [[[1, []]]], rule: 'password' },
    { label: 'variant 2', rows: [[[2, []]]], rule: 'allowlist' },
  ])('[lpw-14.6] reads $label as $rule', async ({ rows, rule }) => {
    expect(await ruleOf(ruleRows(rows))).toBe(rule);
  });

  it.each([
    { index: 0, rule: 'allowlist' },
    { index: 1, rule: 'open' },
    { index: 2, rule: 'password' },
  ])("[lpw-14.6] reads variant $index by the answer's own schema", async ({ index, rule }) => {
    const answer = ruleRows([[[index, []]]], ['allowlist', 'open', 'password']);
    expect(await ruleOf(answer)).toBe(rule);
  });

  const good = ruleRows([[[1, []]]]);
  it.each([
    { label: 'an index past the variants', answer: ruleRows([[[3, []]]]) },
    { label: 'a negative index', answer: ruleRows([[[-1, []]]]) },
    { label: 'an index that is text', answer: ruleRows([[['1', []]]]) },
    { label: 'a cell that is no list', answer: ruleRows([[1]]) },
    { label: 'rows that are no list', answer: ruleRows('none') },
    { label: 'a rule of another name', answer: ruleRows([[[0, []]]], ['closed']) },
    { label: 'no schema', answer: ok([{ rows: [[[1, []]]] }]) },
    { label: 'no statement', answer: ok([]) },
    { label: 'an object', answer: ok({}) },
    { label: 'null', answer: ok(null) },
    { label: 'text that is not JSON', answer: { status: 200, body: 'password' } },
    { label: 'nothing', answer: { status: 200, body: '' } },
    { label: 'a good answer with a 500', answer: { ...good, status: 500 } },
    { label: 'a good answer with a 401', answer: { ...good, status: 401 } },
  ])('[lpw-14.6] refuses $label', async ({ answer }) => {
    await refusalOf(ruleOf(answer));
  });
});

describe('holdsAdmission', () => {
  it('[lpw-14.6] asks for the row of the identity as the owner', async () => {
    const asked = await askedOf(fakeHost(), (s) => s.holdsAdmission(DB, OWNER_TOKEN, PLAYER));
    expect(asked).toMatchObject({
      method: 'POST',
      path: SQL_PATH,
      authorization: `Bearer ${OWNER_TOKEN}`,
    });
    expect(asked.body).toContain('world_admission');
    expect(asked.body).toMatch(new RegExp(`\\b0x${PLAYER}\\b`));
  });

  it.each([
    { label: 'a row', answer: identityRows(PLAYER), holds: true },
    { label: 'no row', answer: identityRows(), holds: false },
  ])('[lpw-14.6] is $holds for $label', async ({ answer, holds }) => {
    const session = await openOn(fakeHost({ [SQL_PATH]: async () => answer }));
    expect(await session.holdsAdmission(DB, OWNER_TOKEN, PLAYER)).toBe(holds);
  });

  it.each(NOT_IDENTITIES)('[lpw-14.6] sends nothing for an identity of $label', async ({
    identity,
  }) => {
    expect(await sentByRefused((s) => s.holdsAdmission(DB, OWNER_TOKEN, identity))).toBe(0);
  });
});

describe('liveIdentities', () => {
  it('[lpw-14.6] asks for the live connections as the owner', async () => {
    expect(await askedOf(fakeHost(), (s) => s.liveIdentities(DB, OWNER_TOKEN))).toEqual({
      method: 'POST',
      path: SQL_PATH,
      authorization: `Bearer ${OWNER_TOKEN}`,
      body: 'SELECT identity FROM player_session',
    });
  });

  it('[lpw-14.6] names each identity once, without its 0x', async () => {
    const answer = identityRows(PLAYER, OWNER, PLAYER);
    const session = await openOn(fakeHost({ [SQL_PATH]: async () => answer }));
    const live = await session.liveIdentities(DB, OWNER_TOKEN);
    expect([...live].sort()).toEqual([OWNER, PLAYER].sort());
  });

  it('[lpw-14.6] is empty when nobody is connected', async () => {
    const session = await openOn(fakeHost({ [SQL_PATH]: async () => identityRows() }));
    expect(await session.liveIdentities(DB, OWNER_TOKEN)).toEqual([]);
  });
});

describe.each([
  { name: 'ruleInForce', call: (s: OwnerSession) => s.ruleInForce(DB, OWNER_TOKEN) },
  { name: 'holdsAdmission', call: (s: OwnerSession) => s.holdsAdmission(DB, OWNER_TOKEN, PLAYER) },
  { name: 'liveIdentities', call: (s: OwnerSession) => s.liveIdentities(DB, OWNER_TOKEN) },
])('a refused query of $name', ({ call }) => {
  it.each([
    {
      label: 'an answer of 500 that echoes it',
      answer: async (): Promise<HostAnswer> => ({ status: 500, body: `Bearer ${OWNER_TOKEN}` }),
    },
    {
      label: 'a lost connection that echoes it',
      answer: async (): Promise<HostAnswer> => {
        throw new Error(`write ECONNRESET Authorization: Bearer ${OWNER_TOKEN}`);
      },
    },
  ])('[lpw-14.6] shows no token after $label', async ({ answer }) => {
    const session = await openOn(fakeHost({ [SQL_PATH]: answer }));
    expectNoToken(await refusalOf(call(session)), OWNER_TOKEN);
  });
});

describe('checkAccountFor', () => {
  const HANDLE = 'h_abc123';
  const checkOn = async (answer: () => Promise<HostAnswer>): Promise<boolean> =>
    (await openOn(fakeHost({ [CHECK_PATH]: answer }))).checkAccountFor(
      DB,
      OWNER_TOKEN,
      PLAYER,
      TICKET,
    );

  it('[lpw-14.7] relays the ticket for the identity through check_account_for', async () => {
    const host = fakeHost();
    await (await openOn(host)).checkAccountFor(DB, OWNER_TOKEN, PLAYER, TICKET);
    expect(host.sent.slice(1).map(shown)).toEqual([
      asOwner('POST', CHECK_PATH, 'application/json', Buffer.from(`[["0x${PLAYER}"],"${TICKET}"]`)),
    ]);
  });

  it.each([true, false])('[lpw-14.7] resolves with the %s the module answered', async (checked) => {
    expect(await checkOn(async () => ok([0, checked]))).toBe(checked);
  });

  it.each([
    {
      label: 'the module refuses',
      answer: async (): Promise<HostAnswer> =>
        ok([1, `some reason holding ${TICKET} and handle ${HANDLE}`]),
    },
    {
      label: 'the host answers 500',
      answer: async (): Promise<HostAnswer> => ({
        status: 500,
        body: `some reason holding ${TICKET} and handle ${HANDLE} ${OWNER_TOKEN}`,
      }),
    },
    {
      label: 'the answer is not JSON',
      answer: async (): Promise<HostAnswer> => ({
        status: 200,
        body: `some reason holding ${TICKET} and handle ${HANDLE}`,
      }),
    },
    {
      label: 'the connection fails',
      answer: async (): Promise<HostAnswer> => {
        throw new Error(`some reason holding ${TICKET} and handle ${HANDLE} ${OWNER_TOKEN}`);
      },
    },
  ])('[lpw-14.7] rejects, quoting nothing, when $label', async ({ answer }) => {
    const message = await refusalOf(checkOn(answer));
    expect(message).not.toContain(TICKET);
    expect(message).not.toContain(HANDLE);
    expect(message).not.toContain('some reason');
    expectNoToken(message, OWNER_TOKEN);
  });

  it.each([
    { label: 'no bool', value: [0] },
    { label: 'a bool as text', value: [0, 'true'] },
    { label: 'a third variant', value: [2, true] },
    { label: 'a bare bool', value: true },
    { label: 'null', value: null },
  ])('[lpw-14.7] rejects an answer of $label', async ({ value }) => {
    await refusalOf(checkOn(async () => ok(value)));
  });
});

// --- the real connection -----------------------------------------------------------------------

interface Received {
  readonly method: string | undefined;
  readonly url: string | undefined;
  readonly headers: http.IncomingHttpHeaders;
  readonly body: Buffer;
}

interface RealHost {
  readonly endpoint: Endpoint;
  /** Every TCP connection the server accepted. */
  readonly sockets: readonly net.Socket[];
  readonly received: readonly Received[];
  /** Stop listening; resolves once every connection has ended. */
  stop(): Promise<void>;
}

async function serve(answer: (response: http.ServerResponse) => void): Promise<RealHost> {
  const sockets: net.Socket[] = [];
  const received: Received[] = [];
  const server = http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const { method, url, headers } = request;
      received.push({ method, url, headers, body: Buffer.concat(chunks) });
      answer(response);
    });
  });
  server.on('connection', (socket) => {
    socket.on('error', () => undefined);
    sockets.push(socket);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const stop = (): Promise<void> =>
    new Promise((resolve) => {
      server.close(() => resolve());
    });
  cleanups.push(async () => {
    const stopped = stop();
    server.closeAllConnections();
    await stopped;
  });
  const { port } = server.address() as net.AddressInfo;
  return { endpoint: { address: '127.0.0.1', port }, sockets, received, stop };
}

function connectTo(host: RealHost): ReturnType<Connect> {
  const connection = nodeConnect()(host.endpoint);
  cleanups.push(() => connection.close());
  return connection;
}

const PING: HostRequest = { method: 'GET', path: '/v1/ping' };
const WITH_CREDENTIAL: HostRequest = {
  method: 'POST',
  path: '/secret',
  headers: { Authorization: `Bearer ${OWNER_TOKEN}` },
  body: '[]',
};
const MIB = 1_048_576;

describe('nodeConnect', () => {
  it('[lpw-13.1] sends two requests on one TCP connection', async () => {
    const host = await serve((response) => {
      response.end('hello');
    });
    const connection = connectTo(host);
    expect(await connection.send(PING)).toEqual({ status: 200, body: 'hello' });
    expect(await connection.send(PING)).toEqual({ status: 200, body: 'hello' });
    expect(host.received).toHaveLength(2);
    expect(host.sockets).toHaveLength(1);
  });

  it.each([
    {
      label: 'is destroyed',
      drop: async (socket: net.Socket): Promise<void> => {
        socket.destroy();
      },
    },
    {
      // The server's side closes only once the client has ended its own: the client knows.
      label: 'has ended on both sides',
      drop: async (socket: net.Socket): Promise<void> => {
        const closed = once(socket, 'close');
        socket.end();
        await closed;
      },
    },
  ])('[lpw-13.1] sends nothing more once its connection $label', async ({ drop }) => {
    const host = await serve((response) => {
      response.end('hello');
    });
    const connection = connectTo(host);
    await connection.send(PING);
    const [socket] = host.sockets;
    if (socket === undefined) throw new Error('the server saw no connection');
    await drop(socket);
    await expect(connection.send(WITH_CREDENTIAL)).rejects.toThrow();
    await expect(connection.send(WITH_CREDENTIAL)).rejects.toThrow();
    connection.close();
    await host.stop();
    expect(host.received.map(({ url }) => url)).toEqual([PING.path]);
  });

  it('[lpw-13.1] a session sends no owner token after its proven connection ended', async () => {
    const host = await serve((response) => {
      response.setHeader('Connection', 'close');
      response.end(MINT.body);
    });
    const session = await openOwnerSession(nodeConnect(), host.endpoint, PEM, () => NOW_MS);
    cleanups.push(() => session.close());
    await refusalOf(session.createDatabase(DB, OWNER_TOKEN, WASM));
    session.close();
    await host.stop();
    expect(host.received.map(({ url }) => url)).toEqual([IDENTITY_PATH]);
    expect(host.received[0]?.headers.authorization).toBeUndefined();
  });

  it('[lpw-13.1] close() ends a request in flight', async () => {
    const host = await serve(() => undefined);
    const connection = connectTo(host);
    const ended = expect(connection.send(PING)).rejects.toThrow();
    await vi.waitFor(
      () => {
        expect(host.received).toHaveLength(1);
      },
      { timeout: 3_000, interval: 5 },
    );
    connection.close();
    await ended;
  });

  it('[lpw-13.1] sends nothing after close()', async () => {
    const host = await serve((response) => {
      response.end('hello');
    });
    const connection = connectTo(host);
    await connection.send(PING);
    connection.close();
    await expect(connection.send(WITH_CREDENTIAL)).rejects.toThrow();
    await host.stop();
    expect(host.received).toHaveLength(1);
  });

  it('[lpw-13.1] rejects when nothing listens', async () => {
    const host = await serve(() => undefined);
    await host.stop();
    await expect(connectTo(host).send(PING)).rejects.toThrow();
  });

  it.each([MIB + 1, 2 * MIB])('[lpw-13.1] refuses an answer of %i bytes', async (size) => {
    const host = await serve((response) => {
      response.end('x'.repeat(size));
    });
    await expect(connectTo(host).send(PING)).rejects.toThrow();
  });

  it('[lpw-13.1] reads an answer of exactly 1 MiB whole', async () => {
    const host = await serve((response) => {
      response.end('x'.repeat(MIB));
    });
    const { status, body } = await connectTo(host).send(PING);
    expect(status).toBe(200);
    expect(body === 'x'.repeat(MIB)).toBe(true);
  });

  it('[lpw-13.1] answers a status that is not 200 with its body', async () => {
    const host = await serve((response) => {
      response.writeHead(530).end('ownership required');
    });
    expect(await connectTo(host).send(PING)).toEqual({ status: 530, body: 'ownership required' });
  });

  const E_ACUTE = String.fromCharCode(0xe9);
  // A view into a larger buffer: the bytes around it must not be sent.
  const AROUND = Uint8Array.from({ length: 300 }, (_, i) => i % 256);

  it.each([
    { label: 'a string', body: `["${E_ACUTE}"]`, sent: Buffer.from(`["${E_ACUTE}"]`) },
    { label: 'bytes', body: AROUND.subarray(20, 290), sent: Buffer.from(AROUND.slice(20, 290)) },
  ])('[lpw-13.1] delivers $label whole, with the headers and path given', async ({
    body,
    sent,
  }) => {
    const host = await serve((response) => {
      response.end();
    });
    await connectTo(host).send({
      method: 'PUT',
      path: UPGRADE_PATH,
      headers: { Authorization: `Bearer ${OWNER_TOKEN}`, 'Content-Type': 'application/wasm' },
      body,
    });
    const [request] = host.received;
    expect(request?.method).toBe('PUT');
    expect(request?.url).toBe(UPGRADE_PATH);
    expect(request?.headers.authorization).toBe(`Bearer ${OWNER_TOKEN}`);
    expect(request?.headers['content-type']).toBe('application/wasm');
    expect(request?.body.equals(sent)).toBe(true);
  });
});
