// The host gate: which tokens and requests it lets through to the bundled host, and what it does
// with them on real loopback sockets.
import { createHash, generateKeyPairSync, X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import * as http from 'node:http';
import * as https from 'node:https';
import * as net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Duplex } from 'node:stream';
import * as tls from 'node:tls';
import fc from 'fast-check';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderShellConfigScript } from '../../../client/src/net/shellDocument';
import {
  account_service_origin,
  browser_page_policy,
  content_security_policy,
  content_type,
  permissions_policy,
  referrer_policy,
} from './core';
import {
  type BeyondFace,
  type BeyondListener,
  type BeyondOptions,
  DOOR_BODY_MAX_BYTES,
  type Endpoint,
  type GateAnswer,
  type GateOptions,
  type GateWorld,
  gameOrigin,
  gateAnswer,
  HOST_ISSUER,
  isAuthority,
  PLAIN_MAX,
  PLAIN_PER_ADDRESS_MAX,
  sourceOf,
  startGate,
  TOKEN_MAX_BYTES,
  tokenRefusal,
  UPGRADED_MAX,
  UPGRADED_PER_ADDRESS_MAX,
} from './hostGate';
import { certificateFingerprint, selfSignedCertificate } from './worldCert';
import type { Door, DoorAnswer, DoorRequest } from './worldDoor';

const APP_ORIGIN = 'mr://app';
const DB = 'my-world';
const WORLD: GateWorld = { port: 40123, origin: APP_ORIGIN, db: DB };
const EXCHANGE_PATH = '/v1/identity/websocket-token';
const SUBSCRIBE_PATH = `/v1/database/${DB}/subscribe`;
const WS_KEY = 'dGhlIHNhbXBsZSBub25jZQ==';
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const SDK_PROTOCOLS = 'v3.bsatn.spacetimedb, v2.bsatn.spacetimedb';
const CHOSEN_PROTOCOL = 'v2.bsatn.spacetimedb';
const BACKSLASH = String.fromCharCode(0x5c);
const E_ACUTE = String.fromCharCode(0x00e9);
const BASE64URL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

// --- tokens -----------------------------------------------------------------------------------

const HEADER_TEXT = '{"typ":"JWT","alg":"ES256"}';
const PAYLOAD = {
  hex_identity: 'c2'.repeat(32),
  sub: '0190a5e0-0000-7000-8000-000000000000',
  iss: HOST_ISSUER,
  aud: ['spacetimedb'],
  iat: 1_766_400_000,
};
const PAYLOAD_TEXT = JSON.stringify(PAYLOAD);

const encode = (raw: string | Uint8Array): string => Buffer.from(raw).toString('base64url');

/** A three-segment token over raw payload and header text or bytes. */
const tokenOf = (
  payload: string | Uint8Array,
  header: string | Uint8Array = HEADER_TEXT,
  signature = 'c2lnbmF0dXJl',
): string => `${encode(header)}.${encode(payload)}.${signature}`;

const GOOD = tokenOf(PAYLOAD_TEXT);
const EVIL = tokenOf(JSON.stringify({ ...PAYLOAD, iss: 'https://evil.test' }));

function expectTokenRefused(token: string): void {
  const reason = tokenRefusal(token);
  expect(reason).toEqual(expect.any(String));
  expect(reason).not.toBe('');
}

/** `text` with trailing spaces until its base64url form has unused bits in the last character. */
function withSpareBits(text: string): string {
  let padded = text;
  while (Buffer.byteLength(padded) % 3 !== 1) padded += ' ';
  return padded;
}

/** The same bytes written with one unused trailing bit set. */
function nonCanonical(text: string): string {
  const segment = encode(text);
  const last = BASE64URL.indexOf(segment.slice(-1));
  const changed = segment.slice(0, -1) + BASE64URL.charAt(last + 1);
  expect(Buffer.from(changed, 'base64url').equals(Buffer.from(text))).toBe(true);
  return changed;
}

const BOM = Buffer.from([0xef, 0xbb, 0xbf]);
const withBom = (text: string): Buffer => Buffer.concat([BOM, Buffer.from(text)]);

/** A payload whose `sub` holds the byte 0xff, which no UTF-8 text holds. */
const INVALID_UTF8 = Buffer.concat([
  Buffer.from('{"iss":"localhost","sub":"'),
  Buffer.from([0xff]),
  Buffer.from('"}'),
]);

describe('tokenRefusal', () => {
  it.each([
    { label: "a token shaped like the host's own", token: GOOD },
    { label: 'any signature bytes', token: tokenOf(PAYLOAD_TEXT, HEADER_TEXT, 'x') },
    { label: 'a payload of only iss', token: tokenOf('{"iss":"localhost"}') },
    {
      label: 'a multi-byte character in the payload',
      token: tokenOf(`{"iss":"localhost","sub":"${E_ACUTE}"}`),
    },
    {
      label: 'segments with unused bits left clear',
      token: tokenOf(withSpareBits(PAYLOAD_TEXT), withSpareBits(HEADER_TEXT)),
    },
  ])('[lpw-12.4] lets through $label', ({ token }) => {
    expect(tokenRefusal(token)).toBeUndefined();
  });

  it.each([
    { label: 'an empty text', token: '' },
    { label: 'two segments', token: GOOD.split('.').slice(0, 2).join('.') },
    { label: 'four segments', token: `${GOOD}.c2ln` },
    { label: 'an empty header', token: GOOD.slice(GOOD.indexOf('.')) },
    { label: 'an empty payload', token: `${encode(HEADER_TEXT)}..c2ln` },
    { label: 'an empty signature', token: tokenOf(PAYLOAD_TEXT, HEADER_TEXT, '') },
    { label: 'padding on the signature', token: `${GOOD}=` },
    { label: 'a + in the signature', token: tokenOf(PAYLOAD_TEXT, HEADER_TEXT, 'a+b') },
    { label: 'a / in the signature', token: tokenOf(PAYLOAD_TEXT, HEADER_TEXT, 'a/b') },
    { label: 'a leading space', token: ` ${GOOD}` },
    { label: 'a trailing newline', token: `${GOOD}\n` },
    {
      label: 'padding on the payload',
      token: `${encode(HEADER_TEXT)}.${encode(withSpareBits(PAYLOAD_TEXT))}==.c2ln`,
    },
  ])('[lpw-12.4] refuses $label', ({ token }) => {
    expectTokenRefused(token);
  });

  it('[lpw-12.4] refuses a payload segment that is not canonical base64url', () => {
    const payload = nonCanonical(withSpareBits(PAYLOAD_TEXT));
    expectTokenRefused(`${encode(HEADER_TEXT)}.${payload}.c2ln`);
  });

  it('[lpw-12.4] refuses a header segment that is not canonical base64url', () => {
    const header = nonCanonical(withSpareBits(HEADER_TEXT));
    expectTokenRefused(`${header}.${encode(PAYLOAD_TEXT)}.c2ln`);
  });

  it('[lpw-12.4] lets through 4096 bytes and refuses 4097', () => {
    const start = tokenOf(PAYLOAD_TEXT, HEADER_TEXT, '');
    const largest = start + 'A'.repeat(4096 - start.length);
    expect(TOKEN_MAX_BYTES).toBe(4096);
    expect(tokenRefusal(largest)).toBeUndefined();
    expectTokenRefused(`${largest}A`);
  });

  it.each([
    { label: 'a payload that is not UTF-8', token: tokenOf(INVALID_UTF8) },
    { label: 'a payload after a byte-order mark', token: tokenOf(withBom(PAYLOAD_TEXT)) },
    {
      label: 'a header after a byte-order mark',
      token: tokenOf(PAYLOAD_TEXT, withBom(HEADER_TEXT)),
    },
    { label: 'a header that is not UTF-8', token: tokenOf(PAYLOAD_TEXT, INVALID_UTF8) },
    { label: 'a payload that is not JSON', token: tokenOf('{"iss":"localhost"') },
    { label: 'an array payload', token: tokenOf('[{"iss":"localhost"}]') },
    { label: 'a null payload', token: tokenOf('null') },
    { label: 'a string payload', token: tokenOf('"iss"') },
    { label: 'a number payload', token: tokenOf('7') },
    { label: 'a header that is not JSON', token: tokenOf(PAYLOAD_TEXT, 'ES256') },
    { label: 'an array header', token: tokenOf(PAYLOAD_TEXT, '[]') },
    { label: 'a null header', token: tokenOf(PAYLOAD_TEXT, 'null') },
    { label: 'a string header', token: tokenOf(PAYLOAD_TEXT, '"ES256"') },
  ])('[lpw-12.4] refuses $label', ({ token }) => {
    expectTokenRefused(token);
  });

  it.each([
    { label: 'iss twice, the last one right', text: '{"iss":"http://e","iss":"localhost"}' },
    {
      label: 'an escaped iss before the right one',
      text: `{"${BACKSLASH}u0069ss":"http://e","iss":"localhost"}`,
    },
    {
      label: 'a backslash anywhere',
      text: `{"iss":"localhost","sub":"a${BACKSLASH}nb"}`,
    },
    { label: 'a second iss in a nested object', text: '{"iss":"localhost","a":{"iss":"x"}}' },
    { label: 'iss only in a nested object', text: '{"a":{"iss":"localhost"}}' },
  ])('[lpw-12.4] refuses $label', ({ text }) => {
    expectTokenRefused(tokenOf(text));
  });

  it.each([
    { iss: 'localhost.evil.test' },
    { iss: 'evil.localhost' },
    { iss: 'Localhost' },
    { iss: 'http://localhost' },
    { iss: 'localhost ' },
    { iss: ' localhost' },
    { iss: '' },
    { iss: 7 },
    { iss: true },
    { iss: null },
    { iss: ['localhost'] },
    { iss: { name: 'localhost' } },
    { iss: undefined },
  ])('[lpw-12.4] refuses the issuer of %j', ({ iss }) => {
    expectTokenRefused(tokenOf(JSON.stringify({ ...PAYLOAD, iss })));
  });

  it('[lpw-12.4] refuses every payload whose iss is not the string localhost', () => {
    const issuer = fc
      .oneof(fc.string(), fc.jsonValue(), fc.constant(undefined))
      .filter((iss) => iss !== HOST_ISSUER);
    fc.assert(
      fc.property(fc.dictionary(fc.string(), fc.jsonValue()), issuer, (rest, iss) => {
        expect(tokenRefusal(tokenOf(JSON.stringify({ ...rest, iss })))).toEqual(expect.any(String));
      }),
    );
  });
});

// --- gateAnswer -------------------------------------------------------------------------------

type Header = readonly [name: string, value: string];

interface Sent {
  readonly method: string;
  readonly target: string;
  readonly upgrade: boolean;
  readonly head: number;
  readonly headers: readonly Header[];
}

const HOST: Header = ['Host', `127.0.0.1:${WORLD.port}`];
const ORIGIN: Header = ['Origin', APP_ORIGIN];
const WS_HEADERS: readonly Header[] = [
  ['Connection', 'Upgrade'],
  ['Upgrade', 'websocket'],
  ['Sec-WebSocket-Version', '13'],
  ['Sec-WebSocket-Key', WS_KEY],
  ['Sec-WebSocket-Protocol', SDK_PROTOCOLS],
];
type Headers = Readonly<Record<string, string>>;
const CORS: Headers = { 'Access-Control-Allow-Origin': APP_ORIGIN, Vary: 'Origin' };
const NO_HEADERS: Headers = {};

const PING: Sent = {
  method: 'GET',
  target: '/v1/ping',
  upgrade: false,
  head: 0,
  headers: [HOST, ORIGIN],
};
const PREFLIGHT: Sent = {
  method: 'OPTIONS',
  target: EXCHANGE_PATH,
  upgrade: false,
  head: 0,
  headers: [
    HOST,
    ORIGIN,
    ['Access-Control-Request-Method', 'POST'],
    ['Access-Control-Request-Headers', 'authorization'],
  ],
};
const EXCHANGE: Sent = {
  method: 'POST',
  target: EXCHANGE_PATH,
  upgrade: false,
  head: 0,
  headers: [HOST, ORIGIN, ['Authorization', `Bearer ${GOOD}`]],
};
const SUBSCRIBE: Sent = {
  method: 'GET',
  target: SUBSCRIBE_PATH,
  upgrade: true,
  head: 0,
  headers: [HOST, ORIGIN, ...WS_HEADERS],
};

/** The four requests that pass, and the headers of a refusal decided after Host and Origin. */
const PASSING = [
  { label: 'the ping', sent: PING, late: NO_HEADERS },
  { label: 'the preflight', sent: PREFLIGHT, late: CORS },
  { label: 'the token exchange', sent: EXCHANGE, late: CORS },
  { label: 'the subscribe upgrade', sent: SUBSCRIBE, late: NO_HEADERS },
];

const answerTo = ({ method, target, upgrade, head, headers }: Sent): GateAnswer =>
  gateAnswer(
    { method, target, upgrade, head, rawHeaders: headers.flatMap(([n, v]) => [n, v]) },
    WORLD,
  );

/** `sent` with every header called `name` replaced by one per value. */
const swap = (sent: Sent, name: string, ...values: string[]): Sent => ({
  ...sent,
  headers: [
    ...sent.headers.filter(([n]) => n.toLowerCase() !== name.toLowerCase()),
    ...values.map((value): Header => [name, value]),
  ],
});

const plus = (sent: Sent, ...headers: Header[]): Sent => ({
  ...sent,
  headers: [...sent.headers, ...headers],
});

const withQuery = (query: string): Sent => ({ ...SUBSCRIBE, target: `${SUBSCRIBE_PATH}?${query}` });

const refusal = (status: number, headers: Headers = NO_HEADERS) => ({
  kind: 'refuse',
  status,
  reason: expect.stringMatching(/./),
  headers,
});

const FORWARDED_WS = {
  Connection: 'Upgrade',
  Upgrade: 'websocket',
  'Sec-WebSocket-Version': '13',
  'Sec-WebSocket-Key': WS_KEY,
};

describe('gateAnswer, the passing answers', () => {
  const pingAnswer = {
    kind: 'forward',
    method: 'GET',
    target: '/v1/ping',
    headers: {},
    responseHeaders: {},
  };

  it("[lpw-12.1] forwards the shell's own ping, which has no Origin", () => {
    expect(answerTo(swap(PING, 'Origin'))).toEqual(pingAnswer);
  });

  it("[lpw-12.2] forwards the page's ping", () => {
    expect(answerTo(PING)).toEqual(pingAnswer);
  });

  it('[lpw-12.2] answers the preflight itself', () => {
    expect(answerTo(PREFLIGHT)).toEqual({
      kind: 'preflight',
      headers: {
        'Access-Control-Allow-Origin': APP_ORIGIN,
        'Access-Control-Allow-Methods': 'POST',
        'Access-Control-Allow-Headers': 'authorization',
        'Access-Control-Max-Age': '600',
        Vary: 'Origin',
      },
    });
  });

  it('[lpw-12.2] forwards the token exchange', () => {
    expect(answerTo(EXCHANGE)).toEqual({
      kind: 'forward',
      method: 'POST',
      target: EXCHANGE_PATH,
      headers: { Authorization: `Bearer ${GOOD}`, 'Content-Length': '0' },
      responseHeaders: CORS,
    });
  });

  it("[lpw-12.2] forwards the SDK's subscribe with its query in the order sent", () => {
    const query =
      `token=${GOOD}&compression=Gzip&connection_id=${'0a'.repeat(16)}` +
      `&session_id=${'f9'.repeat(16)}`;
    expect(answerTo(withQuery(query))).toEqual({
      kind: 'forward',
      method: 'GET',
      target: `${SUBSCRIBE_PATH}?${query}`,
      headers: { ...FORWARDED_WS, 'Sec-WebSocket-Protocol': SDK_PROTOCOLS },
      responseHeaders: {},
    });
  });

  it('[lpw-12.2] forwards a subscribe with no query and no protocol', () => {
    expect(answerTo(swap(SUBSCRIBE, 'Sec-WebSocket-Protocol'))).toEqual({
      kind: 'forward',
      method: 'GET',
      target: SUBSCRIBE_PATH,
      headers: FORWARDED_WS,
      responseHeaders: {},
    });
  });

  it.each(PASSING)('[lpw-12.2] reads the header names of $label in any letter case', ({ sent }) => {
    const plain = answerTo(sent);
    expect(plain.kind).not.toBe('refuse');
    const renamed = (change: (name: string) => string): Sent => ({
      ...sent,
      headers: sent.headers.map(([n, v]): Header => [change(n), v]),
    });
    expect(answerTo(renamed((n) => n.toLowerCase()))).toEqual(plain);
    expect(answerTo(renamed((n) => n.toUpperCase()))).toEqual(plain);
  });

  it.each(PASSING)('[lpw-12.2] sends the host none of the other headers of $label', ({ sent }) => {
    const plain = answerTo(sent);
    expect(plain.kind).not.toBe('refuse');
    expect(
      answerTo(
        plus(
          sent,
          ['Cookie', 'a=b'],
          ['X-Forwarded-For', '10.0.0.1'],
          ['User-Agent', 'test'],
          ['Sec-WebSocket-Extensions', 'permessage-deflate'],
        ),
      ),
    ).toEqual(plain);
  });
});

describe('gateAnswer, the route', () => {
  it.each([
    ['GET', '/v1/identity', false],
    ['POST', '/v1/identity', false],
    ['GET', '/v1/identity/public-key', false],
    ['GET', `/v1/database/${DB}`, false],
    ['PUT', `/v1/database/${DB}`, false],
    ['POST', '/v1/database', false],
    ['DELETE', `/v1/database/${DB}`, false],
    ['POST', `/v1/database/${DB}/sql`, false],
    ['POST', `/v1/database/${DB}/call/spawn`, false],
    ['GET', `/v1/database/${DB}/logs`, false],
    ['GET', `/v1/database/${DB}/schema`, false],
    ['GET', '/v1/database/other/subscribe', true],
    ['GET', `/v1/database/${DB}x/subscribe`, true],
    ['GET', '/v1/ping/', false],
    ['GET', '/v1/ping?x=1', false],
    ['GET', '//v1/ping', false],
    ['GET', '/V1/PING', false],
    ['GET', '/v1/ping/../identity', false],
    ['GET', '/v1/%70ing', false],
    ['GET', `http://127.0.0.1:${WORLD.port}/v1/ping`, false],
    ['OPTIONS', '*', false],
    ['GET', '/', false],
    ['GET', '', false],
    ['GET', SUBSCRIBE_PATH, false],
    ['POST', SUBSCRIBE_PATH, true],
    ['GET', `${SUBSCRIBE_PATH}/`, true],
    ['GET', `${SUBSCRIBE_PATH}/../sql`, true],
    ['GET', '/v1/ping', true],
    ['HEAD', '/v1/ping', false],
    ['get', '/v1/ping', false],
    ['POST', '/v1/ping', false],
    ['OPTIONS', '/v1/ping', false],
    ['GET', EXCHANGE_PATH, false],
    ['POST', EXCHANGE_PATH, true],
    ['OPTIONS', EXCHANGE_PATH, true],
    ['POST', `${EXCHANGE_PATH}/`, false],
    ['POST', `${EXCHANGE_PATH}?token=${EVIL}`, false],
    ['OPTIONS', `${EXCHANGE_PATH}?x=1`, false],
  ] as const)('[lpw-12.2] refuses %s %s (upgrade: %s) with 404', (method, target, upgrade) => {
    const sent: Sent = { ...SUBSCRIBE, method, target, upgrade };
    expect(answerTo(sent)).toEqual(refusal(404));
    expect(answerTo(plus(sent, ['Authorization', `Bearer ${GOOD}`]))).toEqual(refusal(404));
  });

  it('[lpw-12.2] forwards only the three checked targets, whatever is asked', () => {
    const allowed = new RegExp(
      '^(?:/v1/ping|/v1/identity/websocket-token|/v1/database/my-world/subscribe' +
        '(?:[?](?:token|compression|light|confirmed|connection_id|session_id)=[A-Za-z0-9_.-]+' +
        '(?:&(?:token|compression|light|confirmed|connection_id|session_id)=[A-Za-z0-9_.-]+)*)?)$',
    );
    const known = fc.constantFrom(
      '/v1/ping',
      EXCHANGE_PATH,
      SUBSCRIBE_PATH,
      `${SUBSCRIBE_PATH}?`,
      `${SUBSCRIBE_PATH}?light=true`,
      `${SUBSCRIBE_PATH}?token=${GOOD}`,
      '/v1/identity',
    );
    const target = fc.oneof(
      fc.string(),
      known,
      fc.tuple(known, fc.string()).map(([a, b]) => a + b),
    );
    const method = fc.oneof(fc.constantFrom('GET', 'POST', 'OPTIONS'), fc.string());
    let forwarded = 0;
    fc.assert(
      fc.property(method, target, fc.boolean(), fc.boolean(), (m, t, upgrade, authorized) => {
        const asked: Sent = { ...SUBSCRIBE, method: m, target: t, upgrade };
        const answer = answerTo(
          authorized ? plus(asked, ['Authorization', `Bearer ${GOOD}`]) : asked,
        );
        if (answer.kind !== 'forward') return;
        forwarded += 1;
        expect(answer.target).toMatch(allowed);
      }),
      {
        numRuns: 300,
        examples: [
          ['GET', '/v1/ping', false, false],
          ['POST', EXCHANGE_PATH, false, true],
          ['GET', `${SUBSCRIBE_PATH}?token=${GOOD}`, true, false],
        ],
      },
    );
    expect(forwarded).toBeGreaterThanOrEqual(3);
  });

  it('[lpw-12.2] no extra header changes what a forwarded request sends the host', () => {
    const names = [
      'Authorization',
      'Content-Length',
      'Connection',
      'Upgrade',
      'Sec-WebSocket-Version',
      'Sec-WebSocket-Key',
      'Sec-WebSocket-Protocol',
    ];
    const name = fc.oneof(
      fc.constantFrom('Cookie', 'Forwarded', 'Referer', 'Origin', 'Host', 'Content-Length'),
      fc.constantFrom(...names),
      fc.stringMatching(/^[A-Za-z-]{1,12}$/),
    );
    const extra = fc.array(fc.tuple(name, fc.string()), { maxLength: 4 });
    fc.assert(
      fc.property(fc.constantFrom(PING, EXCHANGE, SUBSCRIBE), extra, (sent, headers) => {
        const answer = answerTo(plus(sent, ...headers));
        if (answer.kind !== 'forward') return;
        expect(names).toEqual(expect.arrayContaining(Object.keys(answer.headers)));
        expect(answer).toEqual(answerTo(sent));
      }),
    );
  });
});

describe.each(PASSING)('gateAnswer, the checks on $label', ({ sent, late }) => {
  const good = `127.0.0.1:${WORLD.port}`;

  it.each([
    { label: 'localhost', hosts: [`localhost:${WORLD.port}`] },
    { label: 'another name with the right port', hosts: [`rebind.evil:${WORLD.port}`] },
    { label: 'the right address with no port', hosts: ['127.0.0.1'] },
    { label: 'another port', hosts: ['127.0.0.1:40124'] },
    { label: 'a longer port', hosts: [`${good}4`] },
    { label: 'the right one, then another', hosts: [good, `rebind.evil:${WORLD.port}`] },
    { label: 'another, then the right one', hosts: [`rebind.evil:${WORLD.port}`, good] },
    { label: 'the right one twice', hosts: [good, good] },
    { label: 'no Host', hosts: [] },
  ])('[lpw-12.3] refuses the Host: $label', ({ hosts }) => {
    expect(answerTo(swap(sent, 'Host', good)).kind).not.toBe('refuse');
    expect(answerTo(swap(sent, 'Host', ...hosts))).toEqual(refusal(403));
  });

  it.each([
    { label: 'a longer origin', origins: ['mr://app.evil'] },
    { label: 'null', origins: ['null'] },
    { label: 'an empty value', origins: [''] },
    { label: 'a trailing slash', origins: ['mr://app/'] },
    { label: 'upper case', origins: ['MR://APP'] },
    { label: 'a web page', origins: ['https://evil.test'] },
    { label: "the gate's own address", origins: [`http://${good}`] },
    { label: 'the right one, then another', origins: [APP_ORIGIN, 'https://evil.test'] },
    { label: 'another, then the right one', origins: ['https://evil.test', APP_ORIGIN] },
    { label: 'the right one twice', origins: [APP_ORIGIN, APP_ORIGIN] },
  ])('[lpw-12.3] refuses the Origin: $label', ({ origins }) => {
    expect(answerTo(swap(sent, 'Origin', APP_ORIGIN)).kind).not.toBe('refuse');
    expect(answerTo(swap(sent, 'Origin', ...origins))).toEqual(refusal(403));
  });

  it.each([
    { label: 'a Transfer-Encoding', changed: plus(sent, ['Transfer-Encoding', 'chunked']) },
    { label: 'a body length', changed: swap(sent, 'Content-Length', '5') },
    { label: 'a length spelled 00', changed: swap(sent, 'Content-Length', '00') },
    { label: 'two lengths of 0', changed: swap(sent, 'Content-Length', '0', '0') },
    { label: 'bytes past the head', changed: { ...sent, head: 1 } },
  ])('[lpw-12.2] refuses $label with 400', ({ changed }) => {
    expect(answerTo(swap(sent, 'Content-Length', '0')).kind).not.toBe('refuse');
    expect(answerTo(changed)).toEqual(refusal(400, late));
  });
});

describe('gateAnswer, a request with no Origin', () => {
  it.each([
    { label: 'the preflight', sent: PREFLIGHT },
    { label: 'the token exchange', sent: EXCHANGE },
    { label: 'the subscribe upgrade', sent: SUBSCRIBE },
  ])('[lpw-12.3] refuses $label', ({ sent }) => {
    expect(answerTo(swap(sent, 'Origin'))).toEqual(refusal(403));
  });

  it.each([
    'none',
    'cross-site',
    'same-origin',
    '',
  ])('[lpw-12.3] refuses a ping whose Sec-Fetch-Site is %j', (site) => {
    const ping = swap(PING, 'Origin');
    expect(answerTo(ping).kind).toBe('forward');
    expect(answerTo(plus(ping, ['sec-fetch-site', site]))).toEqual(refusal(403));
  });

  it("[lpw-12.3] lets through a ping with the app's Origin and a Sec-Fetch-Site", () => {
    expect(answerTo(plus(PING, ['Sec-Fetch-Site', 'cross-site'])).kind).toBe('forward');
  });
});

describe('gateAnswer, Authorization', () => {
  it.each([
    { label: 'none', values: [] },
    { label: 'two', values: [`Bearer ${GOOD}`, `Bearer ${GOOD}`] },
    { label: 'the right one, then a foreign one', values: [`Bearer ${GOOD}`, `Bearer ${EVIL}`] },
    { label: 'a lower-case scheme', values: [`bearer ${GOOD}`] },
    { label: 'two spaces', values: [`Bearer  ${GOOD}`] },
    { label: 'Basic', values: ['Basic dTpw'] },
    { label: 'the bare token', values: [GOOD] },
    { label: 'a foreign issuer', values: [`Bearer ${EVIL}`] },
    { label: 'no token', values: ['Bearer '] },
  ])('[lpw-12.4] refuses a token exchange with this Authorization: $label', ({ values }) => {
    expect(answerTo(EXCHANGE).kind).toBe('forward');
    expect(answerTo(swap(EXCHANGE, 'Authorization', ...values))).toEqual(refusal(401, CORS));
  });

  it.each([
    { label: 'the ping', sent: PING, headers: NO_HEADERS },
    { label: 'the preflight', sent: PREFLIGHT, headers: CORS },
    { label: 'the subscribe upgrade', sent: SUBSCRIBE, headers: NO_HEADERS },
  ])('[lpw-12.4] refuses any Authorization on $label', ({ sent, headers }) => {
    const value = `Bearer ${GOOD}`;
    expect(answerTo(sent).kind).not.toBe('refuse');
    expect(answerTo(plus(sent, ['Authorization', value]))).toEqual(refusal(401, headers));
    expect(answerTo(plus(sent, ['authorization', value]))).toEqual(refusal(401, headers));
  });
});

describe('gateAnswer, the subscribe query', () => {
  it.each([
    `token=${GOOD}`,
    'compression=None',
    'compression=Gzip',
    'compression=Brotli',
    'light=true',
    'light=false',
    'confirmed=true',
    'confirmed=false',
    'connection_id=0',
    `connection_id=${'f'.repeat(32)}`,
    'session_id=a',
    `session_id=${'0'.repeat(32)}`,
    `session_id=1&confirmed=true&light=true&compression=None&connection_id=2&token=${GOOD}`,
  ])('[lpw-12.2] forwards ?%s as sent', (query) => {
    expect(answerTo(withQuery(query))).toMatchObject({
      kind: 'forward',
      target: `${SUBSCRIBE_PATH}?${query}`,
    });
  });

  it.each([
    '',
    '&',
    'compression',
    'token',
    '=x',
    'compression=Gzip&',
    '&compression=Gzip',
    'compression=Gzip&&light=true',
    'x=1',
    'compression=gzip',
    'compression=',
    'compression=Gzip#x',
    'light=1',
    'light=true=1',
    'confirmed=TRUE',
    'connection_id=',
    `connection_id=${'f'.repeat(33)}`,
    'connection_id=AB',
    'connection_id=xy',
    'session_id=',
    `session_id=${'f'.repeat(33)}`,
    'session_id=0x1',
    'light=true&light=true',
    `Token=${GOOD}`,
    `%74oken=${EVIL}`,
    `token=${GOOD}&token=${EVIL}`,
    `token=${GOOD}&token=${GOOD}`,
    `token=${GOOD}&%74oken=${EVIL}`,
    `token=${GOOD}&Token=${EVIL}`,
  ])('[lpw-12.4] refuses ?%s with 400', (query) => {
    expect(answerTo(withQuery(query))).toEqual(refusal(400));
  });

  it.each([
    { label: 'a foreign issuer', token: EVIL },
    { label: 'an empty token', token: '' },
    { label: 'not a JWT', token: 'abc' },
  ])('[lpw-12.4] refuses a query token with 401: $label', ({ token }) => {
    expect(answerTo(withQuery(`token=${GOOD}&light=true`)).kind).toBe('forward');
    expect(answerTo(withQuery(`token=${token}&light=true`))).toEqual(refusal(401));
  });
});

describe('gateAnswer, the WebSocket headers', () => {
  const longest = 'a'.repeat(128);

  it.each([
    { name: 'Upgrade', value: 'WebSocket', sentOn: 'websocket' },
    { name: 'Sec-WebSocket-Protocol', value: CHOSEN_PROTOCOL, sentOn: CHOSEN_PROTOCOL },
    { name: 'Sec-WebSocket-Protocol', value: 'v3,v2', sentOn: 'v3,v2' },
    { name: 'Sec-WebSocket-Protocol', value: longest, sentOn: longest },
  ])('[lpw-12.2] forwards $name: $value', ({ name, value, sentOn }) => {
    const answer = answerTo(swap(SUBSCRIBE, name, value));
    expect(answer).toMatchObject({ kind: 'forward', headers: { [name]: sentOn } });
  });

  it.each([
    { name: 'Upgrade', values: [] },
    { name: 'Upgrade', values: ['h2c'] },
    { name: 'Upgrade', values: ['websocket', 'websocket'] },
    { name: 'Sec-WebSocket-Version', values: [] },
    { name: 'Sec-WebSocket-Version', values: ['8'] },
    { name: 'Sec-WebSocket-Version', values: ['13', '13'] },
    { name: 'Sec-WebSocket-Key', values: [] },
    { name: 'Sec-WebSocket-Key', values: [WS_KEY, WS_KEY] },
    { name: 'Sec-WebSocket-Key', values: [WS_KEY.slice(1)] },
    { name: 'Sec-WebSocket-Key', values: [WS_KEY.slice(0, 22)] },
    { name: 'Sec-WebSocket-Key', values: [`_${WS_KEY.slice(1)}`] },
    { name: 'Sec-WebSocket-Protocol', values: ['v3', 'v2'] },
    { name: 'Sec-WebSocket-Protocol', values: [''] },
    { name: 'Sec-WebSocket-Protocol', values: ['v3 v2'] },
    { name: 'Sec-WebSocket-Protocol', values: ['v3,'] },
    { name: 'Sec-WebSocket-Protocol', values: [`${longest}a`] },
  ])('[lpw-12.2] refuses $name: $values with 400', ({ name, values }) => {
    expect(answerTo(swap(SUBSCRIBE, name, ...values))).toEqual(refusal(400));
  });
});

describe('gateAnswer, the order of the checks', () => {
  it('[lpw-12.2] answers for the route, then the Host, then the body, then the token', () => {
    const token = swap(EXCHANGE, 'Authorization', `Bearer ${EVIL}`);
    const body = swap(token, 'Content-Length', '5');
    const host = swap(body, 'Host', 'rebind.evil');
    const route: Sent = { ...host, target: '/v1/identity' };
    expect(answerTo(token)).toEqual(refusal(401, CORS));
    expect(answerTo(body)).toEqual(refusal(400, CORS));
    expect(answerTo(host)).toEqual(refusal(403));
    expect(answerTo(route)).toEqual(refusal(404));
  });
});

// --- gateAnswer, for a request that arrived at the listener beyond loopback -------------------

const NO_STORE: Headers = { 'Cache-Control': 'no-store' };
const NAME = 'friends.example:40124';
const LAN_NAME = '192.168.1.20:40124';
/** A listener on port 443: a browser leaves the port out. */
const BARE_NAME = 'play.example';
const FACE: BeyondFace = {
  names: [NAME, LAN_NAME, BARE_NAME],
  files: ['assets/app.js', 'assets/game.wasm', 'index.html', 'shell-config.js'],
};
const NUL = String.fromCharCode(0);
const SCRIPT_TYPE = 'text/javascript; charset=utf-8';

const beyondTo = ({ headers, ...rest }: Sent, face: BeyondFace = FACE): GateAnswer =>
  gateAnswer({ ...rest, rawHeaders: headers.flat() }, WORLD, face);

const at = (sent: Sent, name = NAME): Sent => swap(sent, 'Host', name);

/** A browser's plain GET: it carries no Origin. */
const visit = (target: string, name = NAME): Sent => ({
  method: 'GET',
  target,
  upgrade: false,
  head: 0,
  headers: [['Host', name]],
});

const corsOf = (origin: string): Headers => ({
  'Access-Control-Allow-Origin': origin,
  Vary: 'Origin',
});

const servedHeaders = (name: string, type: string | undefined) => ({
  'Cache-Control': 'no-store',
  'Content-Security-Policy': content_security_policy(`wss://${name}`),
  'X-Content-Type-Options': 'nosniff',
  'Permissions-Policy': permissions_policy(),
  'Content-Type': type,
});

const documentFor = (name: string): string =>
  renderShellConfigScript({ connection: { uri: `wss://${name}`, db: DB, kind: 'private' } });

/** The headers of a page or document answer; anything else fails the test. */
function headersServed(answer: GateAnswer): Headers {
  if (answer.kind !== 'page' && answer.kind !== 'document') {
    throw new Error(`expected a served file, got ${JSON.stringify(answer)}`);
  }
  return answer.headers;
}

/** The directives of `policy` whose text starts with `start`. */
const directives = (policy: string | undefined, start: string): string[] =>
  (policy ?? '')
    .split(';')
    .map((directive) => directive.trim())
    .filter((directive) => directive.startsWith(start));

describe.each(PASSING)('gateAnswer beyond loopback, the checks on $label', ({ sent }) => {
  it('[lpw-18.2] decides it as the loopback listener does', () => {
    const loopback = answerTo(sent);
    const expected =
      loopback.kind === 'forward'
        ? {
            ...loopback,
            responseHeaders: expect.objectContaining({ ...loopback.responseHeaders }),
          }
        : { ...loopback, headers: expect.objectContaining({ ...loopback.headers }) };
    expect(loopback.kind).not.toBe('refuse');
    expect(beyondTo(at(sent))).toEqual(expected);
  });

  it.each(FACE.names)('[lpw-18.2] answers to the Host %s', (name) => {
    expect(beyondTo(at(sent, name)).kind).toBe(answerTo(sent).kind);
  });

  it("[lpw-18.2] refuses the loopback listener's Host unless it is one of the names", () => {
    expect(beyondTo(sent)).toEqual(refusal(403, NO_STORE));
    expect(beyondTo(sent, { ...FACE, names: [HOST[1]] }).kind).toBe(answerTo(sent).kind);
  });

  it.each([
    { label: 'another letter case', hosts: ['Friends.example:40124'] },
    { label: 'a trailing dot', hosts: ['friends.example.:40124'] },
    { label: 'userinfo', hosts: [`user@${NAME}`] },
    { label: 'another port', hosts: ['friends.example:40125'] },
    { label: 'no port', hosts: ['friends.example'] },
    { label: 'a port the name does not have', hosts: [`${BARE_NAME}:443`] },
    { label: 'the right one twice', hosts: [NAME, NAME] },
    { label: 'two of the names', hosts: [NAME, LAN_NAME] },
    { label: 'no Host', hosts: [] },
  ])('[lpw-18.2] refuses the Host: $label', ({ hosts }) => {
    expect(beyondTo(at(sent)).kind).not.toBe('refuse');
    expect(beyondTo(swap(sent, 'Host', ...hosts))).toEqual(refusal(403, NO_STORE));
  });

  it.each(FACE.names)('[lpw-18.2] accepts the Origin of the page served at %s', (name) => {
    const answer = beyondTo(swap(at(sent, name), 'Origin', `https://${name}`));
    expect(answer.kind).toBe(answerTo(sent).kind);
  });

  it.each([
    { label: 'the plaintext origin of the Host', origins: [`http://${NAME}`] },
    { label: 'another of the names', origins: [`https://${LAN_NAME}`] },
    { label: 'the right one with a path', origins: [`https://${NAME}/index.html`] },
    { label: 'the right one with a trailing slash', origins: [`https://${NAME}/`] },
    { label: 'the socket origin of the Host', origins: [`wss://${NAME}`] },
    { label: 'null', origins: ['null'] },
    { label: 'a foreign page', origins: ['https://evil.test'] },
    { label: 'both accepted ones at once', origins: [APP_ORIGIN, `https://${NAME}`] },
  ])('[lpw-18.2] refuses the Origin: $label', ({ origins }) => {
    expect(beyondTo(swap(at(sent), 'Origin', `https://${NAME}`)).kind).not.toBe('refuse');
    expect(beyondTo(swap(at(sent), 'Origin', ...origins))).toEqual(refusal(403, NO_STORE));
  });
});

describe.each(PASSING)('gateAnswer on loopback, the https origin of its Host on $label', ({
  sent,
}) => {
  it('[lpw-18.7] is refused: only the listener beyond loopback serves a page', () => {
    const fromHost = swap(sent, 'Origin', `https://${HOST[1]}`);
    expect(answerTo(fromHost)).toEqual(refusal(403));
    expect(beyondTo(fromHost, { ...FACE, names: [HOST[1]] }).kind).toBe(answerTo(sent).kind);
  });
});

describe('gateAnswer beyond loopback, what it refuses', () => {
  const route = (method: string, target: string): Sent => ({ ...PING, method, target });

  it.each([
    { label: 'an unknown route', sent: route('GET', '/v1/other'), status: 404 },
    { label: 'a new identity', sent: route('POST', '/v1/identity'), status: 404 },
    { label: 'a publish', sent: route('PUT', `/v1/database/${DB}`), status: 404 },
    { label: 'a publish with no name', sent: route('POST', '/v1/database'), status: 404 },
    { label: 'sql', sent: route('POST', `/v1/database/${DB}/sql`), status: 404 },
    { label: 'the logs', sent: route('GET', `/v1/database/${DB}/logs`), status: 404 },
    { label: 'a call', sent: route('POST', `/v1/database/${DB}/call/spawn`), status: 404 },
    { label: 'a ping with a query', sent: route('GET', '/v1/ping?x=1'), status: 404 },
    { label: 'a query token of another issuer', sent: withQuery(`token=${EVIL}`), status: 401 },
    { label: 'a bad subscribe query', sent: withQuery('light=1'), status: 400 },
    { label: 'a ping with a body', sent: plus(PING, ['Content-Length', '5']), status: 400 },
  ])('[lpw-18.2] refuses $label with $status, as on loopback', ({ sent, status }) => {
    expect(answerTo(sent)).toEqual(refusal(status));
    expect(beyondTo(at(sent))).toEqual(refusal(status, NO_STORE));
  });

  it('[lpw-18.2] forwards a ping with neither Origin nor Sec-Fetch-Site', () => {
    expect(beyondTo(swap(at(PING), 'Origin'))).toMatchObject({
      kind: 'forward',
      target: '/v1/ping',
    });
  });

  it('[lpw-18.2] refuses a ping with a Sec-Fetch-Site and no Origin', () => {
    const ping = plus(swap(at(PING), 'Origin'), ['Sec-Fetch-Site', 'same-origin']);
    expect(beyondTo(ping)).toEqual(refusal(403, NO_STORE));
  });
});

describe.each([
  { label: 'the desktop shell', origin: APP_ORIGIN },
  { label: 'the page the gate served', origin: `https://${NAME}` },
])('gateAnswer beyond loopback, CORS for $label', ({ origin }) => {
  const from = (sent: Sent): Sent => swap(at(sent), 'Origin', origin);

  it('[lpw-18.2] names its own Origin on the token exchange', () => {
    expect(beyondTo(from(EXCHANGE))).toMatchObject({
      kind: 'forward',
      responseHeaders: corsOf(origin),
    });
  });

  it('[lpw-18.2] names its own Origin on the preflight', () => {
    expect(beyondTo(from(PREFLIGHT))).toMatchObject({
      kind: 'preflight',
      headers: corsOf(origin),
    });
  });

  it("[lpw-18.2] names its own Origin when it refuses another issuer's token", () => {
    const evil = swap(from(EXCHANGE), 'Authorization', `Bearer ${EVIL}`);
    expect(beyondTo(evil)).toEqual(refusal(401, { ...NO_STORE, ...corsOf(origin) }));
  });
});

describe('gateAnswer beyond loopback, the shell document', () => {
  it.each(FACE.names)("[lpw-18.7] names the gate's own wss: origin at %s", (name) => {
    expect(beyondTo(visit('/shell-config.js', name))).toEqual({
      kind: 'document',
      body: documentFor(name),
      headers: servedHeaders(name, SCRIPT_TYPE),
    });
  });

  it('[lpw-18.7] is generated when the bundle lists no such file', () => {
    const face = { ...FACE, files: ['index.html'] };
    expect(beyondTo(visit('/shell-config.js'), face)).toMatchObject({
      kind: 'document',
      body: documentFor(NAME),
    });
  });

  it('[lpw-18.7] is answered whatever the query', () => {
    expect(beyondTo(visit('/shell-config.js?v=1'))).toEqual(beyondTo(visit('/shell-config.js')));
    expect(beyondTo(visit('/shell-config.js?v=1')).kind).toBe('document');
  });
});

describe('gateAnswer beyond loopback, the page', () => {
  it.each([
    { target: '/', file: 'index.html' },
    { target: '/?invite=1', file: 'index.html' },
    { target: '/index.html', file: 'index.html' },
    { target: '/assets/app.js', file: 'assets/app.js' },
    { target: '/assets/app.js?v=1', file: 'assets/app.js' },
    { target: '/assets/app.js?a=/../b?c', file: 'assets/app.js' },
    { target: '/assets/game.wasm', file: 'assets/game.wasm' },
  ])('[lpw-18.7] serves $file for $target', ({ target, file }) => {
    expect(beyondTo(visit(target))).toEqual({
      kind: 'page',
      file,
      headers: servedHeaders(NAME, content_type(file)),
    });
  });

  it.each([
    '/',
    '/assets/app.js',
    '/shell-config.js',
  ])('[lpw-18.7] serves %s whatever its Origin', (target) => {
    const plain = beyondTo(visit(target));
    expect(headersServed(plain)).toMatchObject(NO_STORE);
    for (const origin of [`https://${NAME}`, 'https://evil.test']) {
      expect(beyondTo(plus(visit(target), ['Origin', origin]))).toEqual(plain);
    }
  });

  it.each([
    '/',
    '/assets/app.js',
    '/shell-config.js',
  ])('[lpw-18.7] refuses %s for a Host that is not one of the names', (target) => {
    expect(headersServed(beyondTo(visit(target)))).toMatchObject(NO_STORE);
    expect(beyondTo(visit(target, 'rebind.evil:40124'))).toEqual(refusal(403, NO_STORE));
  });

  describe.each(['/', '/assets/app.js', '/shell-config.js'])('at %s', (target) => {
    it.each([
      { label: 'a POST', changes: { method: 'POST' } },
      { label: 'a HEAD', changes: { method: 'HEAD' } },
      { label: 'an OPTIONS', changes: { method: 'OPTIONS' } },
      { label: 'an upgrade', changes: { upgrade: true } },
    ])('[lpw-18.7] refuses $label with 404', ({ changes }) => {
      expect(beyondTo({ ...visit(target), ...changes })).toEqual(refusal(404, NO_STORE));
    });

    it.each([
      { label: 'a body length', header: ['Content-Length', '5'] as const },
      { label: 'a Transfer-Encoding', header: ['Transfer-Encoding', 'chunked'] as const },
    ])('[lpw-18.7] refuses $label with 400', ({ header }) => {
      const empty = plus(visit(target), ['Content-Length', '0']);
      expect(headersServed(beyondTo(empty))).toMatchObject(NO_STORE);
      expect(beyondTo(plus(visit(target), header))).toEqual(refusal(400, NO_STORE));
    });
  });

  it.each([
    '/missing.js',
    '/../index.html',
    '/%2e%2e/x',
    '/assets/../index.html',
    '/assets/%2e%2e%2findex.html',
    '//index.html',
    `/assets${BACKSLASH}app.js`,
    '/index.html/',
    '/shell-config.js/',
    '/%73hell-config.js',
    'https://evil/',
    `https://${NAME}/index.html`,
    'index.html',
    '',
    `/index.html${NUL}`,
    '/index.html ',
    ' /index.html',
  ])('[lpw-18.7] names no file for the target %j', (target) => {
    expect(beyondTo(visit(target))).toEqual(refusal(404, NO_STORE));
  });

  it('[lpw-18.7] serves only a listed file, under exactly its own name', () => {
    const face: BeyondFace = { ...FACE, files: ['../secret', ...FACE.files] };
    const known = fc.constantFrom(
      '/',
      '/../secret',
      '/assets/',
      ...face.files.map((file) => `/${file}`),
    );
    const target = fc.oneof(
      fc.string(),
      fc.string().map((text) => `/${text}`),
      known,
      fc.tuple(known, fc.string()).map(([a, b]) => a + b),
      fc.tuple(known, fc.string()).map(([a, b]) => `${a}?${b}`),
    );
    let pages = 0;
    fc.assert(
      fc.property(target, (asked) => {
        const answer = beyondTo(visit(asked), face);
        if (answer.kind !== 'page') return;
        pages += 1;
        expect(face.files).toContain(answer.file);
        const path = asked.split('?')[0];
        expect(path === '/' ? '/index.html' : path).toBe(`/${answer.file}`);
      }),
      { numRuns: 300, examples: [['/'], ['/assets/app.js?v=1'], ['/../secret']] },
    );
    expect(pages).toBeGreaterThanOrEqual(2);
  });
});

describe.each([
  '/',
  '/assets/app.js',
  '/shell-config.js',
])('the headers beyond loopback of %s', (target) => {
  it('[lpw-18.8] forbid keeping it', () => {
    expect(headersServed(beyondTo(visit(target)))['Cache-Control']).toBe('no-store');
  });

  it('[lpw-18.8] allow a worker from blob: and nowhere else', () => {
    const policy = headersServed(beyondTo(visit(target)))['Content-Security-Policy'];
    expect(directives(policy, 'worker-src')).toEqual(['worker-src blob:']);
  });

  it.each(FACE.names)('[lpw-18.8] allow connections to %s and no other origin', (name) => {
    const policy = headersServed(beyondTo(visit(target, name)))['Content-Security-Policy'];
    const [connect, ...others] = directives(policy, 'connect-src');
    expect(others).toEqual([]);
    expect(connect?.split(/\s+/).slice(1).sort()).toEqual(
      ["'self'", `https://${name}`, `wss://${name}`].sort(),
    );
  });
});

// --- startGate, over real loopback sockets ----------------------------------------------------

const cleanups: (() => void | Promise<void>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const soon = (check: () => void): Promise<void> =>
  vi.waitFor(check, { timeout: 3_000, interval: 5 });

function listen(server: net.Server, port = 0, address = '127.0.0.1'): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, address, () => {
      server.off('error', reject);
      resolve();
    });
  });
}

const portOf = (server: net.Server): number => (server.address() as net.AddressInfo).port;

const stop = (server: net.Server): Promise<void> =>
  new Promise((resolve) => {
    server.close(() => resolve());
  });

async function freePort(): Promise<number> {
  const server = net.createServer();
  await listen(server);
  const port = portOf(server);
  await stop(server);
  return port;
}

interface Seen {
  readonly method: string | undefined;
  readonly url: string | undefined;
  readonly headers: readonly Header[];
}

interface Upstream {
  readonly endpoint: Endpoint;
  readonly requests: readonly Seen[];
  readonly upgrades: readonly Seen[];
  /** The connections to it that are open now. */
  readonly open: ReadonlySet<net.Socket>;
  /** How many connections were ever made to it. */
  connections(): number;
  /** Every byte that arrived after an upgrade request. */
  received(): Buffer;
}

interface UpstreamScript {
  readonly onRequest?: (request: http.IncomingMessage, response: http.ServerResponse) => void;
  readonly onUpgrade?: (request: http.IncomingMessage, socket: Duplex) => void;
}

const pairs = (raw: readonly string[]): Header[] =>
  raw.flatMap((name, i): Header[] => (i % 2 === 0 ? [[name.toLowerCase(), raw[i + 1] ?? '']] : []));

const valuesOf = (headers: readonly Header[], name: string): string[] =>
  headers.filter(([n]) => n === name).map(([, v]) => v);

/** The headers the gate chose: all but those the HTTP client writes by itself, sorted by name. */
const chosen = (seen: Seen | undefined, ...own: string[]): Header[] =>
  (seen?.headers ?? []).filter(([n]) => !own.includes(n)).sort(([a], [b]) => (a < b ? -1 : 1));

const acceptOf = (key: string): string =>
  createHash('sha1')
    .update(key + WS_GUID)
    .digest('base64');

const switching = (request: http.IncomingMessage, ...lines: string[]): string =>
  [
    'HTTP/1.1 101 Switching Protocols',
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Accept: ${acceptOf(request.headers['sec-websocket-key'] ?? '')}`,
    ...lines,
    '',
    '',
  ].join('\r\n');

function answerRequest(request: http.IncomingMessage, response: http.ServerResponse): void {
  response.writeHead(200, {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
    'Set-Cookie': 'host=1',
    'X-Host-Detail': 'internal',
  });
  response.end(`{"asked":"${request.url}"}`);
}

function echoUpgrade(request: http.IncomingMessage, socket: Duplex): void {
  socket.write(switching(request, `Sec-WebSocket-Protocol: ${CHOSEN_PROTOCOL}`));
  socket.on('data', (chunk: Buffer) => {
    socket.write(chunk);
  });
}

/** A stand-in for the bundled host that records everything that reaches it. */
async function standInHost(script: UpstreamScript = {}): Promise<Upstream> {
  const requests: Seen[] = [];
  const upgrades: Seen[] = [];
  const bytes: Buffer[] = [];
  const open = new Set<net.Socket>();
  const seen = ({ method, url, rawHeaders }: http.IncomingMessage): Seen => ({
    method,
    url,
    headers: pairs(rawHeaders),
  });
  const server = http.createServer((request, response) => {
    requests.push(seen(request));
    (script.onRequest ?? answerRequest)(request, response);
  });
  let connections = 0;
  server.on('connection', (socket: net.Socket) => {
    connections += 1;
    open.add(socket);
    socket.on('error', () => undefined);
    socket.on('close', () => {
      open.delete(socket);
    });
  });
  server.on('upgrade', (request: http.IncomingMessage, socket: Duplex, head: Buffer) => {
    upgrades.push(seen(request));
    if (head.length > 0) bytes.push(head);
    socket.on('data', (chunk: Buffer) => {
      bytes.push(chunk);
    });
    socket.on('end', () => {
      socket.end();
    });
    (script.onUpgrade ?? echoUpgrade)(request, socket);
  });
  await listen(server);
  cleanups.push(async () => {
    const stopped = stop(server);
    for (const socket of open) socket.destroy();
    await stopped;
  });
  return {
    endpoint: { address: '127.0.0.1', port: portOf(server) },
    requests,
    upgrades,
    open,
    connections: () => connections,
    received: () => Buffer.concat(bytes),
  };
}

interface OpenGate {
  readonly port: number;
  close(): Promise<void>;
  listenBeyond(options: BeyondOptions): Promise<BeyondListener>;
}

async function openGate(
  host: GateOptions['host'],
  options: Partial<GateOptions> = {},
): Promise<OpenGate> {
  const port = options.port ?? (await freePort());
  const gate = await startGate({ origin: APP_ORIGIN, db: DB, host, ...options, port });
  let closing: Promise<void> | undefined;
  const close = (): Promise<void> => {
    closing ??= gate.close();
    return closing;
  };
  cleanups.push(close);
  return { port, close, listenBeyond: (beyond) => gate.listenBeyond(beyond) };
}

interface Reply {
  readonly status: number;
  readonly headers: readonly Header[];
  readonly body: string;
  readonly bytes: Buffer;
}

/** Send `request`, which has no body, and give its whole answer. */
function replyTo(request: http.ClientRequest): Promise<Reply> {
  return new Promise((resolve, reject) => {
    request.on('response', (response) => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => {
        chunks.push(chunk);
      });
      response.on('error', reject);
      response.on('end', () => {
        const bytes = Buffer.concat(chunks);
        resolve({
          status: response.statusCode ?? 0,
          headers: pairs(response.rawHeaders),
          body: bytes.toString(),
          bytes,
        });
      });
    });
    request.on('error', reject);
    request.end();
  });
}

/** One whole plain request to the gate on its own connection. */
const ask = (
  port: number,
  method: string,
  path: string,
  headers: http.OutgoingHttpHeaders = {},
): Promise<Reply> =>
  replyTo(
    http.request({
      host: '127.0.0.1',
      port,
      method,
      path,
      agent: false,
      headers: { Host: `127.0.0.1:${port}`, Origin: APP_ORIGIN, ...headers },
    }),
  );

interface RawClient<S extends net.Socket = net.Socket> {
  readonly socket: S;
  text(): string;
  /** The bytes after the answer's head. */
  body(): Buffer;
  closed(): boolean;
}

const connect = (port: number): Promise<RawClient> =>
  recorded(net.connect({ host: '127.0.0.1', port }), 'connect');

/** `socket` once it has emitted `ready`, with everything it receives. */
async function recorded<S extends net.Socket>(socket: S, ready: string): Promise<RawClient<S>> {
  const chunks: Buffer[] = [];
  let closed = false;
  socket.on('data', (chunk: Buffer) => {
    chunks.push(chunk);
  });
  socket.on('close', () => {
    closed = true;
  });
  cleanups.push(() => {
    socket.destroy();
  });
  await once(socket, ready);
  socket.on('error', () => undefined);
  const all = () => Buffer.concat(chunks);
  return {
    socket,
    text: () => all().toString('latin1'),
    body: () => {
      const end = all().indexOf('\r\n\r\n');
      return end < 0 ? Buffer.alloc(0) : all().subarray(end + 4);
    },
    closed: () => closed,
  };
}

const wire = (method: string, target: string, headers: readonly Header[]): string =>
  `${method} ${target} HTTP/1.1\r\n${headers.map(([n, v]) => `${n}: ${v}\r\n`).join('')}\r\n`;

const upgradeText = (port: number, query = '', origin = APP_ORIGIN): string =>
  wire('GET', SUBSCRIBE_PATH + query, [
    ['Host', `127.0.0.1:${port}`],
    ['Origin', origin],
    ...WS_HEADERS,
    ['Cookie', 'a=b'],
    ['X-Forwarded-For', '10.0.0.1'],
    ['Sec-WebSocket-Extensions', 'permessage-deflate'],
  ]);

const replyHeaders = (client: RawClient): Header[] =>
  (client.text().split('\r\n\r\n')[0] ?? '')
    .split('\r\n')
    .slice(1)
    .map((line): Header => {
      const colon = line.indexOf(':');
      return [line.slice(0, colon).toLowerCase(), line.slice(colon + 1).trim()];
    });

async function upgraded(port: number, open = connect): Promise<RawClient> {
  const client = await open(port);
  client.socket.write(upgradeText(port));
  await soon(() => {
    expect(client.text()).toMatch(/^HTTP\/1\.1 101 [\s\S]*\r\n\r\n/);
  });
  return client;
}

describe('startGate, plain requests', () => {
  it('[lpw-12.1] forwards a ping and answers with what the host said', async () => {
    const host = await standInHost();
    const gate = await openGate(host.endpoint);
    const reply = await ask(gate.port, 'GET', '/v1/ping', { Cookie: 'a=b' });
    expect(reply.status).toBe(200);
    expect(reply.body).toBe('{"asked":"/v1/ping"}');
    expect(valuesOf(reply.headers, 'content-type')).toEqual(['application/json']);
    expect(host.requests).toHaveLength(1);
    expect(host.requests[0]).toMatchObject({ method: 'GET', url: '/v1/ping' });
    expect(chosen(host.requests[0], 'host', 'connection')).toEqual([]);
  });

  it("[lpw-12.1] answers with the host's status when it is not 200", async () => {
    const host = await standInHost({
      onRequest: (_request, response) => {
        response.writeHead(503).end('starting');
      },
    });
    const gate = await openGate(host.endpoint);
    expect(await ask(gate.port, 'GET', '/v1/ping')).toMatchObject({
      status: 503,
      body: 'starting',
    });
  });

  it('[lpw-12.2] sends the host only the checked headers of a token exchange', async () => {
    const host = await standInHost();
    const gate = await openGate(host.endpoint);
    const reply = await ask(gate.port, 'POST', EXCHANGE_PATH, {
      Authorization: `Bearer ${GOOD}`,
      Cookie: 'a=b',
      'X-Forwarded-For': '10.0.0.1',
    });
    expect(reply.status).toBe(200);
    expect(host.requests).toHaveLength(1);
    expect(host.requests[0]).toMatchObject({ method: 'POST', url: EXCHANGE_PATH });
    expect(chosen(host.requests[0], 'host', 'connection')).toEqual([
      ['authorization', `Bearer ${GOOD}`],
      ['content-length', '0'],
    ]);
  });

  it("[lpw-12.2] answers a token exchange with the app's CORS header, not the host's", async () => {
    const host = await standInHost();
    const gate = await openGate(host.endpoint);
    const reply = await ask(gate.port, 'POST', EXCHANGE_PATH, { Authorization: `Bearer ${GOOD}` });
    expect(reply.body).toBe(`{"asked":"${EXCHANGE_PATH}"}`);
    expect(valuesOf(reply.headers, 'access-control-allow-origin')).toEqual([APP_ORIGIN]);
    expect(valuesOf(reply.headers, 'vary')).toEqual(['Origin']);
    expect(valuesOf(reply.headers, 'content-type')).toEqual(['application/json']);
    expect(valuesOf(reply.headers, 'set-cookie')).toEqual([]);
    expect(valuesOf(reply.headers, 'x-host-detail')).toEqual([]);
  });

  it('[lpw-12.2] answers the preflight without asking the host', async () => {
    const host = await standInHost();
    const gate = await openGate(host.endpoint);
    const reply = await ask(gate.port, 'OPTIONS', EXCHANGE_PATH, {
      'Access-Control-Request-Method': 'POST',
      'Access-Control-Request-Headers': 'authorization',
    });
    expect(reply.status).toBe(204);
    expect(valuesOf(reply.headers, 'access-control-allow-origin')).toEqual([APP_ORIGIN]);
    expect(valuesOf(reply.headers, 'access-control-allow-methods')).toEqual(['POST']);
    expect(valuesOf(reply.headers, 'access-control-allow-headers')).toEqual(['authorization']);
    expect(valuesOf(reply.headers, 'access-control-max-age')).toEqual(['600']);
    expect(host.requests).toEqual([]);
  });

  it.each([
    { method: 'POST', path: '/v1/identity' },
    { method: 'GET', path: '/v1/identity/public-key' },
    { method: 'PUT', path: `/v1/database/${DB}` },
    { method: 'POST', path: `/v1/database/${DB}/sql` },
    { method: 'POST', path: `/v1/database/${DB}/call/spawn` },
    { method: 'GET', path: `/v1/database/${DB}/logs?follow=true` },
    { method: 'GET', path: SUBSCRIBE_PATH },
  ])('[lpw-12.2] refuses $method $path and sends the host nothing', async ({ method, path }) => {
    const host = await standInHost();
    const gate = await openGate(host.endpoint);
    expect((await ask(gate.port, method, path)).status).toBe(404);
    expect(host.requests).toEqual([]);
    expect((await ask(gate.port, 'GET', '/v1/ping')).status).toBe(200);
    expect(host.requests).toHaveLength(1);
  });

  it('[lpw-12.2] closes the connection of a refused request', async () => {
    const host = await standInHost();
    const gate = await openGate(host.endpoint);
    const client = await connect(gate.port);
    client.socket.write(
      wire('GET', `http://127.0.0.1:${gate.port}/v1/ping`, [['Host', `127.0.0.1:${gate.port}`]]),
    );
    await soon(() => {
      expect(client.closed()).toBe(true);
    });
    expect(client.text()).toMatch(/^HTTP\/1\.1 404 /);
    expect(valuesOf(replyHeaders(client), 'connection')).toEqual(['close']);
    expect(host.requests).toEqual([]);
  });

  it('[lpw-12.3] refuses a second Host header behind the right one', async () => {
    const host = await standInHost();
    const gate = await openGate(host.endpoint);
    const client = await connect(gate.port);
    client.socket.write(
      wire('GET', '/v1/ping', [
        ['Host', `127.0.0.1:${gate.port}`],
        ['Host', `rebind.evil:${gate.port}`],
      ]),
    );
    await soon(() => {
      expect(client.closed()).toBe(true);
    });
    expect(client.text()).toMatch(/^HTTP\/1\.1 403 /);
    expect(host.requests).toEqual([]);
  });

  it("[lpw-12.4] refuses a foreign issuer's token and lets the page read the status", async () => {
    const host = await standInHost();
    const gate = await openGate(host.endpoint);
    const reply = await ask(gate.port, 'POST', EXCHANGE_PATH, { Authorization: `Bearer ${EVIL}` });
    expect(reply.status).toBe(401);
    expect(valuesOf(reply.headers, 'access-control-allow-origin')).toEqual([APP_ORIGIN]);
    expect(host.requests).toEqual([]);
  });

  it('[lpw-12.1] answers 502 when nothing listens at the host', async () => {
    const gate = await openGate({ address: '127.0.0.1', port: await freePort() });
    expect((await ask(gate.port, 'GET', '/v1/ping')).status).toBe(502);
  });
});

describe('startGate, WebSocket upgrades', () => {
  it('[lpw-12.2] sends the host exactly the checked upgrade', async () => {
    const host = await standInHost();
    const gate = await openGate(host.endpoint);
    const client = await connect(gate.port);
    const query = `?token=${GOOD}&compression=Gzip`;
    client.socket.write(upgradeText(gate.port, query));
    await soon(() => {
      expect(host.upgrades).toHaveLength(1);
    });
    expect(host.upgrades[0]).toMatchObject({ method: 'GET', url: SUBSCRIBE_PATH + query });
    expect(chosen(host.upgrades[0], 'host')).toEqual([
      ['connection', 'Upgrade'],
      ['sec-websocket-key', WS_KEY],
      ['sec-websocket-protocol', SDK_PROTOCOLS],
      ['sec-websocket-version', '13'],
      ['upgrade', 'websocket'],
    ]);
  });

  it("[lpw-12.2] answers 101 with the host's accept key and protocol", async () => {
    const host = await standInHost();
    const gate = await openGate(host.endpoint);
    const headers = replyHeaders(await upgraded(gate.port));
    expect(valuesOf(headers, 'sec-websocket-accept')).toEqual([acceptOf(WS_KEY)]);
    expect(valuesOf(headers, 'sec-websocket-protocol')).toEqual([CHOSEN_PROTOCOL]);
  });

  it('[lpw-12.2] carries bytes both ways unchanged', async () => {
    const host = await standInHost();
    const gate = await openGate(host.endpoint);
    const client = await upgraded(gate.port);
    const bytes = Buffer.from(Array.from({ length: 4096 }, (_, i) => (i * 7) % 256));
    client.socket.write(bytes);
    await soon(() => {
      expect(client.body().length).toBe(bytes.length);
    });
    expect(host.received().equals(bytes)).toBe(true);
    expect(client.body().equals(bytes)).toBe(true);
  });

  it('[lpw-12.2] delivers the bytes the host sent together with its 101', async () => {
    const host = await standInHost({
      onUpgrade: (request, socket) => {
        socket.write(`${switching(request)}first-frame`);
      },
    });
    const gate = await openGate(host.endpoint);
    const client = await upgraded(gate.port);
    await soon(() => {
      expect(client.body().toString()).toBe('first-frame');
    });
    expect(valuesOf(replyHeaders(client), 'sec-websocket-protocol')).toEqual([]);
  });

  it.each([
    'https://evil.test',
    'mr://app.evil',
  ])('[lpw-12.3] refuses an upgrade from %s', async (origin) => {
    const host = await standInHost();
    const gate = await openGate(host.endpoint);
    const client = await connect(gate.port);
    client.socket.write(upgradeText(gate.port, '', origin));
    await soon(() => {
      expect(client.closed()).toBe(true);
    });
    expect(client.text()).toMatch(/^HTTP\/1\.1 403 /);
    expect(host.upgrades).toEqual([]);
    expect(host.requests).toEqual([]);
    await upgraded(gate.port);
    expect(host.upgrades).toHaveLength(1);
  });

  it("[lpw-12.4] refuses an upgrade with a foreign issuer's token", async () => {
    const host = await standInHost();
    const gate = await openGate(host.endpoint);
    const client = await connect(gate.port);
    client.socket.write(upgradeText(gate.port, `?token=${EVIL}`));
    await soon(() => {
      expect(client.closed()).toBe(true);
    });
    expect(client.text()).toMatch(/^HTTP\/1\.1 401 /);
    expect(host.upgrades).toEqual([]);
    expect(host.requests).toEqual([]);
  });

  it('[lpw-12.2] sends the host no later byte of an upgrade the host refuses', async () => {
    let refuse: () => void = () => undefined;
    let released = false;
    const host = await standInHost({
      onUpgrade: (_request, socket) => {
        socket.on('close', () => {
          released = true;
        });
        refuse = () => {
          socket.end('HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
        };
      },
    });
    const gate = await openGate(host.endpoint);
    const client = await connect(gate.port);
    client.socket.write(upgradeText(gate.port));
    await soon(() => {
      expect(host.upgrades).toHaveLength(1);
    });
    client.socket.write('POST /v1/identity HTTP/1.1\r\n\r\n');
    // A whole request through the same gate: it has read the bytes above by the time this answers.
    expect((await ask(gate.port, 'GET', '/v1/ping')).status).toBe(200);
    refuse();
    await soon(() => {
      expect(client.closed()).toBe(true);
      expect(released).toBe(true);
    });
    expect(client.text()).toMatch(/^HTTP\/1\.1 401 /);
    expect(host.received().toString()).toBe('');
  });

  it('[lpw-12.1] answers an upgrade with 502 when nothing listens at the host', async () => {
    const gate = await openGate({ address: '127.0.0.1', port: await freePort() });
    const client = await connect(gate.port);
    client.socket.write(upgradeText(gate.port));
    await soon(() => {
      expect(client.closed()).toBe(true);
    });
    expect(client.text()).toMatch(/^HTTP\/1\.1 502 /);
  });
});

describe('startGate, a host that is asked for at each request', () => {
  it('[lpw-50.2] forwards each request to the host named then', async () => {
    const [first, second] = [await standInHost(), await standInHost()];
    let current = first.endpoint;
    const gate = await openGate(() => current);
    expect((await ask(gate.port, 'GET', '/v1/ping')).status).toBe(200);
    expect([first.connections(), second.connections()]).toEqual([1, 0]);
    current = second.endpoint;
    expect((await ask(gate.port, 'GET', '/v1/ping')).status).toBe(200);
    await upgraded(gate.port);
    expect([second.requests.length, second.upgrades.length]).toEqual([1, 1]);
    expect(first.connections()).toBe(1);
  });

  it.each<{ label: string; send: (port: number) => Promise<string> }>([
    {
      label: 'a ping',
      send: async (port) => String((await ask(port, 'GET', '/v1/ping')).status),
    },
    {
      label: 'a token exchange',
      send: async (port) => {
        const authorized = { Authorization: `Bearer ${GOOD}` };
        return String((await ask(port, 'POST', EXCHANGE_PATH, authorized)).status);
      },
    },
    {
      label: 'an upgrade',
      send: async (port) => {
        const client = await connect(port);
        client.socket.write(upgradeText(port));
        await soon(() => {
          expect(client.closed()).toBe(true);
        });
        return client.text().split(' ')[1] ?? '';
      },
    },
  ])('[lpw-50.2] answers $label with 502 while none is named', async ({ send }) => {
    const host = await standInHost();
    let current: Endpoint | undefined = host.endpoint;
    const gate = await openGate(() => current);
    expect((await ask(gate.port, 'GET', '/v1/ping')).status).toBe(200);
    current = undefined;
    expect(await send(gate.port)).toBe('502');
    expect(host.connections()).toBe(1);
  });
});

describe('startGate, a client that resets its connection', () => {
  async function expectReleased(host: Upstream, gate: OpenGate, client: RawClient): Promise<void> {
    expect(host.open.size).toBe(1);
    client.socket.resetAndDestroy();
    await soon(() => {
      expect(host.open.size).toBe(0);
    });
    expect((await ask(gate.port, 'GET', '/v1/ping')).status).toBe(200);
  }

  it('[lpw-12.2] releases the host after the upgrade', async () => {
    const host = await standInHost();
    const gate = await openGate(host.endpoint);
    await expectReleased(host, gate, await upgraded(gate.port));
  });

  it('[lpw-12.2] releases the host while the upgrade is unanswered', async () => {
    const host = await standInHost({ onUpgrade: () => undefined });
    const gate = await openGate(host.endpoint);
    const client = await connect(gate.port);
    client.socket.write(upgradeText(gate.port));
    await soon(() => {
      expect(host.upgrades).toHaveLength(1);
    });
    await expectReleased(host, gate, client);
  });

  it('[lpw-12.2] releases the host while a plain request is unanswered', async () => {
    let asked = 0;
    const host = await standInHost({
      onRequest: (request, response) => {
        asked += 1;
        if (asked > 1) answerRequest(request, response);
      },
    });
    const gate = await openGate(host.endpoint);
    const client = await connect(gate.port);
    client.socket.write(wire('GET', '/v1/ping', [['Host', `127.0.0.1:${gate.port}`]]));
    await soon(() => {
      expect(host.requests).toHaveLength(1);
    });
    await expectReleased(host, gate, client);
  });
});

describe('startGate, listening and closing', () => {
  it('[lpw-12.5] close() ends upgraded connections on both sides and frees the port', async () => {
    const host = await standInHost();
    const gate = await openGate(host.endpoint);
    const client = await upgraded(gate.port);
    expect(client.closed()).toBe(false);
    await gate.close();
    await soon(() => {
      expect(client.closed()).toBe(true);
      expect(host.open.size).toBe(0);
    });
    const next = net.createServer();
    await listen(next, gate.port);
    await stop(next);
  });

  it('[lpw-12.5] close() ends a connection that has asked nothing yet', async () => {
    const host = await standInHost();
    const gate = await openGate(host.endpoint);
    const client = await connect(gate.port);
    await gate.close();
    await soon(() => {
      expect(client.closed()).toBe(true);
    });
  });

  it('[lpw-12.6] rejects with EADDRINUSE while another program holds the port', async () => {
    const host = await standInHost();
    const holder = net.createServer();
    await listen(holder);
    const port = portOf(holder);
    try {
      await expect(openGate(host.endpoint, { port })).rejects.toMatchObject({
        code: 'EADDRINUSE',
      });
    } finally {
      await stop(holder);
    }
    const gate = await openGate(host.endpoint, { port });
    expect((await ask(gate.port, 'GET', '/v1/ping')).status).toBe(200);
  });

  // Binding another loopback address on the same port fails when the gate holds every address.
  it.skipIf(process.platform !== 'linux')(
    '[lpw-12.2] listens on 127.0.0.1 and no other address',
    async () => {
      const host = await standInHost();
      const gate = await openGate(host.endpoint);
      expect((await ask(gate.port, 'GET', '/v1/ping')).status).toBe(200);
      const other = net.createServer();
      await listen(other, gate.port, '127.0.0.2');
      await stop(other);
    },
  );

  it.each([
    { label: 'an empty db', options: { db: '' } },
    { label: 'a db with a space', options: { db: 'my world' } },
    { label: 'a db with a slash', options: { db: 'a/b' } },
    { label: 'a db of 65 characters', options: { db: 'a'.repeat(65) } },
    { label: 'an empty origin', options: { origin: '' } },
    { label: 'port 0', options: { port: 0 } },
    { label: 'port 65536', options: { port: 65_536 } },
    { label: 'port -1', options: { port: -1 } },
  ])('[lpw-12.2] refuses to start with $label', async ({ options }) => {
    const host = await standInHost();
    await expect(openGate(host.endpoint, options)).rejects.toBeInstanceOf(Error);
  });

  it('[lpw-12.2] starts with a db of 64 characters', async () => {
    const host = await standInHost();
    const gate = await openGate(host.endpoint, { db: 'a'.repeat(64) });
    expect((await ask(gate.port, 'GET', '/v1/ping')).status).toBe(200);
  });
});

describe('startGate, a client that does not wait its turn', () => {
  const pageWire = (port: number, method: string, target: string, ...more: Header[]): string =>
    wire(method, target, [['Host', `127.0.0.1:${port}`], ['Origin', APP_ORIGIN], ...more]);

  /** Write `text` in one piece, wait until the connection is gone, and give the host back once a
   *  whole later ping has passed: what the connection sent the host has arrived by then. */
  async function dropped(text: (port: number) => string): Promise<Upstream> {
    // The host holds its answers until then, so no answer is what closes the connection.
    let gone = false;
    const host = await standInHost({
      onRequest: (request, response) => {
        if (gone) answerRequest(request, response);
      },
    });
    const gate = await openGate(host.endpoint);
    const client = await connect(gate.port);
    client.socket.write(text(gate.port));
    await soon(() => {
      expect(client.closed()).toBe(true);
    });
    gone = true;
    expect((await ask(gate.port, 'GET', '/v1/ping')).status).toBe(200);
    return host;
  }

  it('[lpw-12.2] drops a connection that sends a token exchange behind a ping', async () => {
    const host = await dropped(
      (port) =>
        pageWire(port, 'GET', '/v1/ping') +
        pageWire(port, 'POST', EXCHANGE_PATH, ['Authorization', `Bearer ${GOOD}`]),
    );
    expect(host.requests.map(({ url }) => url)).not.toContain(EXCHANGE_PATH);
    // The later ping, and at most the first request of the dropped connection.
    expect(host.requests.length).toBeLessThanOrEqual(2);
  });

  it('[lpw-12.2] drops a connection that sends an upgrade behind a ping', async () => {
    const host = await dropped((port) => pageWire(port, 'GET', '/v1/ping') + upgradeText(port));
    expect(host.upgrades).toEqual([]);
  });

  it('[lpw-12.2] sends the host nothing of a good request behind a refused one', async () => {
    const host = await dropped(
      (port) => pageWire(port, 'POST', '/v1/identity') + pageWire(port, 'GET', '/v1/ping'),
    );
    // The later ping alone.
    expect(host.requests).toHaveLength(1);
  });

  it('[lpw-12.2] refuses an upgrade the host accepts when bytes came before the 101', async () => {
    let accept: () => void = () => undefined;
    let released = false;
    const host = await standInHost({
      onUpgrade: (request, socket) => {
        socket.on('close', () => {
          released = true;
        });
        accept = () => {
          socket.write(switching(request));
        };
      },
    });
    const gate = await openGate(host.endpoint);
    const client = await connect(gate.port);
    client.socket.write(upgradeText(gate.port));
    await soon(() => {
      expect(host.upgrades).toHaveLength(1);
    });
    client.socket.write('x');
    // A whole request through the same gate: it has read the byte above by the time this answers.
    expect((await ask(gate.port, 'GET', '/v1/ping')).status).toBe(200);
    accept();
    await soon(() => {
      expect(client.closed()).toBe(true);
      expect(released).toBe(true);
    });
    expect(client.text()).toMatch(/^HTTP\/1\.1 400 /);
    expect(host.received().toString()).toBe('');
  });

  it('[lpw-12.2] closes a refused upgrade whose client never ends its side', async () => {
    const host = await standInHost();
    const gate = await openGate(host.endpoint);
    const socket = net.connect({ host: '127.0.0.1', port: gate.port, allowHalfOpen: true });
    cleanups.push(() => {
      socket.destroy();
    });
    let text = '';
    let closed = false;
    socket.on('data', (chunk: Buffer) => {
      text += chunk.toString('latin1');
    });
    socket.on('error', () => undefined);
    socket.on('close', () => {
      closed = true;
    });
    socket.write(upgradeText(gate.port, '', 'https://evil.test'));
    await soon(() => {
      expect(text).toMatch(/^HTTP\/1\.1 403 [\s\S]*\r\n\r\n/);
    });
    socket.pause();
    // A half-open client learns that the other end is gone only when a write fails.
    await soon(() => {
      socket.write('x');
      expect(closed).toBe(true);
    });
    expect(host.upgrades).toEqual([]);
  });
});

/** Only timeouts are faked, so sockets stay real. `soon` advances a fake clock: do not use it. */
function fakeTimeouts(): void {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  cleanups.push(() => {
    vi.useRealTimers();
  });
}

describe('startGate, the limits on what the host answers', () => {
  /** The largest answer body the gate carries. */
  const LARGEST_BODY = 65_536;
  /** How long the host may take to answer. */
  const ANSWER_LIMIT_MS = 10_000;

  const gateBeforeBody = async (length: number): Promise<OpenGate> => {
    const host = await standInHost({
      onRequest: (_request, response) => {
        response.writeHead(203).end('x'.repeat(length));
      },
    });
    return openGate(host.endpoint);
  };

  it('[lpw-12.2] answers 502 and none of a body over the limit', async () => {
    const gate = await gateBeforeBody(LARGEST_BODY + 1);
    const reply = await ask(gate.port, 'GET', '/v1/ping');
    expect(reply.status).toBe(502);
    expect(reply.body.includes('x')).toBe(false);
  });

  it('[lpw-12.2] carries a body of exactly the limit whole', async () => {
    const gate = await gateBeforeBody(LARGEST_BODY);
    const reply = await ask(gate.port, 'GET', '/v1/ping');
    expect(reply.status).toBe(203);
    expect(reply.body === 'x'.repeat(LARGEST_BODY)).toBe(true);
  });

  it('[lpw-12.2] answers 502 when the host leaves a request unanswered for 10 s', async () => {
    let arrive: () => void = () => undefined;
    const arrived = new Promise<void>((resolve) => {
      arrive = resolve;
    });
    let requests = 0;
    const host = await standInHost({
      onRequest: (request, response) => {
        requests += 1;
        if (requests === 1) arrive();
        else answerRequest(request, response);
      },
    });
    const gate = await openGate(host.endpoint);
    fakeTimeouts();
    let answered = false;
    const reply = ask(gate.port, 'GET', '/v1/ping').finally(() => {
      answered = true;
    });
    await arrived;
    vi.advanceTimersByTime(ANSWER_LIMIT_MS - 1);
    // A whole other request: an early 502 has arrived by the time this answers.
    expect((await ask(gate.port, 'GET', '/v1/ping')).status).toBe(200);
    expect(answered).toBe(false);
    vi.advanceTimersByTime(1);
    expect((await reply).status).toBe(502);
  });

  it('[lpw-12.2] answers 502 when the host leaves an upgrade unanswered for 10 s', async () => {
    let arrive: () => void = () => undefined;
    const arrived = new Promise<void>((resolve) => {
      arrive = resolve;
    });
    const host = await standInHost({ onUpgrade: () => arrive() });
    const gate = await openGate(host.endpoint);
    const client = await connect(gate.port);
    const closed = new Promise<void>((resolve) => {
      client.socket.once('close', () => resolve());
    });
    fakeTimeouts();
    client.socket.write(upgradeText(gate.port));
    await arrived;
    vi.advanceTimersByTime(ANSWER_LIMIT_MS - 1);
    // A whole other request: an early 502 has arrived by the time this answers.
    expect((await ask(gate.port, 'GET', '/v1/ping')).status).toBe(200);
    expect(client.text()).toBe('');
    vi.advanceTimersByTime(1);
    await closed;
    expect(client.text()).toMatch(/^HTTP\/1\.1 502 /);
  });
});

describe('startGate, a status the host should not send', () => {
  /** A host that answers its nth connection with the nth text, whatever is asked. */
  async function rawHost(...answers: string[]): Promise<Endpoint> {
    const sockets = new Set<net.Socket>();
    const server = net.createServer((socket) => {
      sockets.add(socket);
      socket.on('error', () => undefined);
      socket.once('data', () => {
        socket.end(answers.shift() ?? '');
      });
    });
    await listen(server);
    cleanups.push(async () => {
      const stopped = stop(server);
      for (const socket of sockets) socket.destroy();
      await stopped;
    });
    return { address: '127.0.0.1', port: portOf(server) };
  }

  const statusText = (status: string, body: string): string =>
    `HTTP/1.1 ${status} Odd\r\nContent-Length: ${body.length}\r\n\r\n${body}`;

  it.each(['099', '600'])('answers a ping with 502 when the host says %s', async (status) => {
    const gate = await openGate(await rawHost(statusText(status, 'odd'), statusText('200', 'ok')));
    expect(await ask(gate.port, 'GET', '/v1/ping')).toMatchObject({ status: 502, body: '' });
    expect(await ask(gate.port, 'GET', '/v1/ping')).toMatchObject({ status: 200, body: 'ok' });
  });

  it.each([
    '099',
    '600',
  ])('lets the page read the 502 when the host answers its token with %s', async (status) => {
    const gate = await openGate(await rawHost(statusText(status, 'odd'), statusText('200', 'ok')));
    const authorized = { Authorization: `Bearer ${GOOD}` };
    const reply = await ask(gate.port, 'POST', EXCHANGE_PATH, authorized);
    expect(reply).toMatchObject({ status: 502, body: '' });
    expect(valuesOf(reply.headers, 'access-control-allow-origin')).toEqual([APP_ORIGIN]);
    expect(valuesOf(reply.headers, 'vary')).toEqual(['Origin']);
    const next = await ask(gate.port, 'POST', EXCHANGE_PATH, authorized);
    expect(next).toMatchObject({ status: 200, body: 'ok' });
  });

  it('passes on 599, the last status it carries', async () => {
    const gate = await openGate(await rawHost(statusText('599', 'odd')));
    expect(await ask(gate.port, 'GET', '/v1/ping')).toMatchObject({ status: 599, body: 'odd' });
  });
});

describe('startGate, how a joined upgrade ends', () => {
  interface HalfOpenClient {
    readonly socket: net.Socket;
    ended(): boolean;
    closed(): boolean;
  }

  /** A client whose upgrade was joined and that never ends its own side. It learns that the
   *  gate's socket is gone only when a write fails. */
  async function joinedHalfOpen(port: number): Promise<HalfOpenClient> {
    const socket = net.connect({ host: '127.0.0.1', port, allowHalfOpen: true });
    cleanups.push(() => {
      socket.destroy();
    });
    let text = '';
    let ended = false;
    let closed = false;
    socket.on('data', (chunk: Buffer) => {
      text += chunk.toString('latin1');
    });
    socket.on('error', () => undefined);
    socket.on('end', () => {
      ended = true;
    });
    socket.on('close', () => {
      closed = true;
    });
    socket.write(upgradeText(port));
    await soon(() => {
      expect(text).toMatch(/^HTTP\/1\.1 101 [\s\S]*\r\n\r\n/);
    });
    return { socket, ended: () => ended, closed: () => closed };
  }

  it('delivers all the host wrote before it ended to a client that reads late', async () => {
    // More than the system buffers for a client that does not read.
    const payload = Buffer.alloc(
      8 * 1024 * 1024,
      Buffer.from(Array.from({ length: 251 }, (_, i) => i)),
    );
    let finish: () => void = () => undefined;
    const host = await standInHost({
      onUpgrade: (request, socket) => {
        socket.write(switching(request));
        finish = () => {
          socket.end(payload);
        };
      },
    });
    const gate = await openGate(host.endpoint);
    const client = await upgraded(gate.port);
    let ended = false;
    client.socket.once('end', () => {
      ended = true;
    });
    client.socket.pause();
    finish();
    // A whole other request: the gate has begun to carry the bytes by the time this answers.
    expect((await ask(gate.port, 'GET', '/v1/ping')).status).toBe(200);
    expect(ended).toBe(false);
    client.socket.resume();
    await soon(() => {
      expect(ended).toBe(true);
    });
    const body = client.body();
    expect(body.length).toBe(payload.length);
    expect(body.equals(payload)).toBe(true);
  });

  it('closes a client that never ends its side after the host ended', async () => {
    let finish: () => void = () => undefined;
    const host = await standInHost({
      onUpgrade: (request, socket) => {
        socket.write(switching(request));
        finish = () => {
          socket.end();
        };
      },
    });
    const gate = await openGate(host.endpoint);
    const client = await joinedHalfOpen(gate.port);
    finish();
    await soon(() => {
      expect(client.ended()).toBe(true);
    });
    await soon(() => {
      client.socket.write('x');
      expect(client.closed()).toBe(true);
    });
  });

  it('closes the client at once when the host resets its connection', async () => {
    const host = await standInHost();
    const gate = await openGate(host.endpoint);
    const client = await joinedHalfOpen(gate.port);
    // The clock stands still, so nothing that waits for a timeout can close the client.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    cleanups.push(() => {
      vi.useRealTimers();
    });
    expect(host.open.size).toBe(1);
    for (const socket of host.open) socket.resetAndDestroy();
    // A client that stays open fails by the test's own time limit; the cleanup then ends the loop.
    while (!client.closed()) {
      client.socket.write('x');
      await new Promise((resolve) => {
        setImmediate(resolve);
      });
    }
    expect(client.closed()).toBe(true);
  });
});

// --- listenBeyond: the TLS listener, on 127.0.0.1 here ----------------------------------------

interface Pair {
  readonly certPem: string;
  readonly keyPem: string;
}

function newPair(): Pair {
  const keyPem = generateKeyPairSync('ec', {
    namedCurve: 'P-256',
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  }).privateKey;
  return { keyPem, certPem: selfSignedCertificate(keyPem) };
}

let made: Pair | undefined;
/** The world's pair, made once for the file. */
function worldPair(): Pair {
  made ??= newPair();
  return made;
}

const INDEX_HTML = '<!doctype html><title>world</title>';
/** Longer than the largest answer the gate carries from the host. */
const APP_JS = `export const text = '${'0123456789'.repeat(30_000)}';`;
const GAME_WASM = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
const MARKER = 'the-document-on-disk';

function bundle(): BeyondOptions['page'] {
  const dir = mkdtempSync(join(tmpdir(), 'mr-gate-page-'));
  cleanups.push(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  mkdirSync(join(dir, 'assets'));
  writeFileSync(join(dir, 'index.html'), INDEX_HTML);
  writeFileSync(join(dir, 'assets', 'app.js'), APP_JS);
  writeFileSync(join(dir, 'assets', 'game.wasm'), GAME_WASM);
  writeFileSync(join(dir, 'shell-config.js'), MARKER);
  return { dir, files: FACE.files };
}

async function beyondOptions(): Promise<BeyondOptions> {
  const port = await freePort();
  return {
    address: '127.0.0.1',
    port,
    names: [`127.0.0.1:${port}`],
    ...worldPair(),
    page: bundle(),
  };
}

interface OpenBeyond {
  readonly gate: OpenGate;
  readonly listener: BeyondListener;
  readonly port: number;
  readonly name: string;
  readonly dir: string;
}

async function openBeyond(host: Endpoint, served?: BeyondOptions['page']): Promise<OpenBeyond> {
  const gate = await openGate(host);
  const options = await beyondOptions();
  const page = served ?? options.page;
  const listener = await gate.listenBeyond({ ...options, page });
  const { port } = options;
  return { gate, listener, port, name: `127.0.0.1:${port}`, dir: page.dir };
}

/** One whole request over TLS on its own connection, with no Origin unless one is given. */
const askTls = (
  port: number,
  path: string,
  headers: http.OutgoingHttpHeaders = {},
  options: https.RequestOptions = {},
): Promise<Reply> =>
  replyTo(
    https.request({
      host: '127.0.0.1',
      port,
      path,
      agent: false,
      rejectUnauthorized: false,
      headers: { Host: `127.0.0.1:${port}`, ...headers },
      ...options,
    }),
  );

const connectTls = (port: number): Promise<RawClient<tls.TLSSocket>> =>
  recorded(tls.connect({ host: '127.0.0.1', port, rejectUnauthorized: false }), 'secureConnect');

const expectNoListener = (port: number): Promise<void> =>
  expect(connect(port)).rejects.toMatchObject({ code: 'ECONNREFUSED' });

async function expectEcho(client: RawClient, text: string): Promise<void> {
  client.socket.write(text);
  await soon(() => {
    expect(client.body().toString()).toBe(text);
  });
}

describe('listenBeyond, the TLS handshake', () => {
  it("[lpw-18.2] presents the world's certificate over TLS 1.3", async () => {
    const host = await standInHost();
    const { port } = await openBeyond(host.endpoint);
    const { certPem } = worldPair();
    const { socket } = await connectTls(port);
    const peer = socket.getPeerX509Certificate();
    expect(socket.getProtocol()).toBe('TLSv1.3');
    expect(peer?.raw.equals(new X509Certificate(certPem).raw)).toBe(true);
    const spki = peer?.publicKey.export({ type: 'spki', format: 'der' }) ?? '';
    expect(certificateFingerprint(certPem)).toBe(createHash('sha256').update(spki).digest('hex'));
  });

  it('[lpw-18.2] refuses a client that offers at most TLS 1.2', async () => {
    const host = await standInHost();
    const { port } = await openBeyond(host.endpoint);
    await expect(askTls(port, '/v1/ping', {}, { maxVersion: 'TLSv1.2' })).rejects.toThrow();
    expect(host.requests).toEqual([]);
    expect((await askTls(port, '/v1/ping')).status).toBe(200);
    expect(host.requests).toHaveLength(1);
  });

  it('[lpw-18.2] a plaintext request gets no byte', async () => {
    const host = await standInHost();
    const { port, name } = await openBeyond(host.endpoint);
    const client = await connect(port);
    client.socket.write(wire('GET', '/v1/ping', [['Host', name]]));
    await soon(() => {
      expect(client.closed()).toBe(true);
    });
    expect(client.text()).toBe('');
    expect(host.requests).toEqual([]);
    expect((await askTls(port, '/v1/ping')).status).toBe(200);
    expect(host.requests).toHaveLength(1);
  });

  it.each([
    { label: 'a malformed head', text: 'not http\r\n\r\n' },
    {
      label: 'an oversized header',
      text: `GET /v1/ping HTTP/1.1\r\nX-Long: ${'a'.repeat(100_000)}\r\n\r\n`,
    },
  ])('[lpw-18.2] drops a connection that sends $label, unanswered', async ({ text }) => {
    const host = await standInHost();
    const { port } = await openBeyond(host.endpoint);
    const client = await connectTls(port);
    client.socket.write(text);
    await soon(() => {
      expect(client.closed()).toBe(true);
    });
    expect(client.text()).toBe('');
    expect(host.requests).toEqual([]);
  });
});

describe('listenBeyond, a certificate that replaces the one it had', () => {
  const printOf = (certPem: string): string => new X509Certificate(certPem).fingerprint256;

  /** The certificate a new connection is shown. */
  async function shown(port: number): Promise<string | undefined> {
    const { socket } = await connectTls(port);
    return socket.getPeerX509Certificate()?.fingerprint256;
  }

  it('[lpw-48.1] is shown to a new connection, which is served', async () => {
    const host = await standInHost();
    const { listener, port } = await openBeyond(host.endpoint);
    expect(await shown(port)).toBe(printOf(worldPair().certPem));
    const next = newPair();
    listener.recertify(next.certPem, next.keyPem);
    expect(await shown(port)).toBe(printOf(next.certPem));
    expect((await askTls(port, '/v1/ping')).status).toBe(200);
  });

  it('[lpw-48.1] may be over the key it had', async () => {
    const host = await standInHost();
    const { listener, port } = await openBeyond(host.endpoint);
    const { certPem: before, keyPem } = worldPair();
    const certPem = selfSignedCertificate(keyPem);
    expect(printOf(certPem)).not.toBe(printOf(before));
    listener.recertify(certPem, keyPem);
    expect(await shown(port)).toBe(printOf(certPem));
  });

  it('[lpw-48.1] leaves a connection made before it to send its request', async () => {
    const host = await standInHost();
    const { listener, port, name } = await openBeyond(host.endpoint);
    const client = await connectTls(port);
    const next = newPair();
    listener.recertify(next.certPem, next.keyPem);
    client.socket.write(wire('GET', '/v1/ping', [['Host', name]]));
    await soon(() => {
      expect(client.text()).toMatch(/^HTTP\/1\.1 200 /);
    });
  });

  it('[lpw-48.1] leaves an upgraded connection open', async () => {
    const host = await standInHost();
    const { listener, port } = await openBeyond(host.endpoint);
    const friend = await upgraded(port, connectTls);
    const next = newPair();
    listener.recertify(next.certPem, next.keyPem);
    await expectEcho(friend, 'still-here');
    expect(friend.closed()).toBe(false);
  });

  it('[lpw-48.1] is not served to a client that offers at most TLS 1.2', async () => {
    const host = await standInHost();
    const { listener, port } = await openBeyond(host.endpoint);
    const next = newPair();
    listener.recertify(next.certPem, next.keyPem);
    await expect(askTls(port, '/v1/ping', {}, { maxVersion: 'TLSv1.2' })).rejects.toThrow();
    expect(host.requests).toEqual([]);
    expect((await askTls(port, '/v1/ping')).status).toBe(200);
  });

  /** A certificate's block that holds none. */
  const NO_CERT = '-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n';

  it.each<{ label: string; change: (good: Pair) => Partial<Pair> }>([
    { label: "another key's certificate", change: () => ({ certPem: newPair().certPem }) },
    { label: 'an empty certificate', change: () => ({ certPem: '' }) },
    { label: 'an empty key', change: () => ({ keyPem: '' }) },
    { label: 'text that holds no certificate', change: () => ({ certPem: 'some text' }) },
    {
      label: 'a chain that makes no TLS 1.3 server',
      change: ({ certPem }) => ({ certPem: `${certPem}${NO_CERT}` }),
    },
  ])('[lpw-48.1] is refused as $label, and the one it had is still served', async ({ change }) => {
    const host = await standInHost();
    const { listener, port } = await openBeyond(host.endpoint);
    const good = newPair();
    const { certPem, keyPem } = { ...good, ...change(good) };
    expect(() => listener.recertify(certPem, keyPem)).toThrow();
    expect(await shown(port)).toBe(printOf(worldPair().certPem));
    expect((await askTls(port, '/v1/ping')).status).toBe(200);
    // The same pair, whole, is taken.
    listener.recertify(good.certPem, good.keyPem);
    expect(await shown(port)).toBe(printOf(good.certPem));
  });

  it('[lpw-48.1] is refused once the listener is closed', async () => {
    const host = await standInHost();
    const { listener } = await openBeyond(host.endpoint);
    const next = newPair();
    listener.recertify(next.certPem, next.keyPem);
    await listener.close();
    expect(() => listener.recertify(next.certPem, next.keyPem)).toThrow();
  });
});

describe('listenBeyond, the requests it carries', () => {
  it.each([
    { label: "the app's page", originOf: () => APP_ORIGIN },
    { label: 'the page it served', originOf: (name: string) => `https://${name}` },
  ])('[lpw-18.2] carries an upgrade from $label both ways', async ({ originOf }) => {
    const host = await standInHost();
    const { port, name } = await openBeyond(host.endpoint);
    const client = await connectTls(port);
    client.socket.write(upgradeText(port, '', originOf(name)));
    await soon(() => {
      expect(client.text()).toMatch(/^HTTP\/1\.1 101 [\s\S]*\r\n\r\n/);
    });
    await expectEcho(client, 'over-tls');
    expect(host.received().toString()).toBe('over-tls');
  });

  it('[lpw-18.2] refuses an upgrade from a foreign Origin', async () => {
    const host = await standInHost();
    const { port } = await openBeyond(host.endpoint);
    const client = await connectTls(port);
    client.socket.write(upgradeText(port, '', 'https://evil.test'));
    await soon(() => {
      expect(client.closed()).toBe(true);
    });
    expect(client.text()).toMatch(/^HTTP\/1\.1 403 /);
    expect(valuesOf(replyHeaders(client), 'cache-control')).toEqual(['no-store']);
    expect(host.upgrades).toEqual([]);
  });

  it.each([
    { method: 'POST', path: '/v1/identity' },
    { method: 'POST', path: `/v1/database/${DB}/sql` },
  ])('[lpw-18.2] refuses $method $path and sends the host nothing', async ({ method, path }) => {
    const host = await standInHost();
    const { port } = await openBeyond(host.endpoint);
    expect((await askTls(port, path, { Origin: APP_ORIGIN }, { method })).status).toBe(404);
    expect(host.requests).toEqual([]);
  });

  it('[lpw-18.2] answers a request with no Host with its own refusal, then closes', async () => {
    const host = await standInHost();
    const { port } = await openBeyond(host.endpoint);
    const client = await connectTls(port);
    client.socket.write(wire('GET', '/', []));
    await soon(() => {
      expect(client.closed()).toBe(true);
    });
    expect(client.text()).toMatch(/^HTTP\/1\.1 403 /);
    expect(valuesOf(replyHeaders(client), 'cache-control')).toEqual(['no-store']);
    expect(valuesOf(replyHeaders(client), 'connection')).toEqual(['close']);
    expect(client.body().length).toBe(0);
  });

  it.each([
    '100-continue',
    'something-else',
  ])('[lpw-18.2] drops a token exchange that expects %s, unanswered', async (expectation) => {
    const host = await standInHost();
    const { port, name } = await openBeyond(host.endpoint);
    const exchange = async (...more: Header[]): Promise<string> => {
      const client = await connectTls(port);
      client.socket.write(
        wire('POST', EXCHANGE_PATH, [
          ['Host', name],
          ['Origin', APP_ORIGIN],
          ['Authorization', `Bearer ${GOOD}`],
          ['Content-Length', '0'],
          ...more,
        ]),
      );
      await soon(() => {
        expect(client.closed()).toBe(true);
      });
      return client.text();
    };
    expect(await exchange(['Expect', expectation])).toBe('');
    expect(host.requests).toEqual([]);
    expect(await exchange()).toMatch(/^HTTP\/1\.1 200 /);
  });
});

describe('listenBeyond, the time a connection has', () => {
  /** For the handshake, and for a whole request head after it. */
  const LIMIT_MS = 10_000;
  /** For the reader of a page file to take a further piece of it. */
  const PAGE_LIMIT_MS = 30_000;
  const realSetTimeout = setTimeout;

  /** Wait until `check` holds with the faked clock standing still. */
  async function until(check: () => boolean): Promise<void> {
    const end = performance.now() + 3_000;
    while (!check()) {
      expect(performance.now()).toBeLessThan(end);
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
    }
  }

  /** A whole other connection, which asks the host nothing: what the gate got from the
   *  connections before it, and any close it began, has taken effect by the time this answers. */
  async function settled(port: number): Promise<void> {
    expect((await askTls(port, '/')).status).toBe(200);
  }

  async function expectDroppedAtLimit(port: number, client: RawClient): Promise<void> {
    await settled(port);
    vi.advanceTimersByTime(LIMIT_MS - 1);
    await settled(port);
    expect(client.closed()).toBe(false);
    vi.advanceTimersByTime(1);
    await until(client.closed);
    expect(client.text()).toBe('');
  }

  it.each([
    { label: 'nothing', bytes: [] },
    { label: 'part of a ClientHello', bytes: [0x16, 0x03, 0x01] },
  ])('[lpw-18.2] drops a connection that sent $label for 10 s, unanswered', async ({ bytes }) => {
    const host = await standInHost();
    const { port } = await openBeyond(host.endpoint);
    fakeTimeouts();
    const client = await connect(port);
    if (bytes.length > 0) client.socket.write(Buffer.from(bytes));
    await expectDroppedAtLimit(port, client);
  });

  it.each([
    { label: 'nothing', head: '' },
    { label: 'half a request head', head: 'GET / HTTP/1.1\r\nHost: 127.0.0.1\r\n' },
  ])('[lpw-18.2] drops a connection that sent $label 10 s after its handshake', async ({
    head,
  }) => {
    const host = await standInHost();
    const { port } = await openBeyond(host.endpoint);
    fakeTimeouts();
    const client = await connectTls(port);
    if (head !== '') client.socket.write(head);
    await expectDroppedAtLimit(port, client);
  });

  it('[lpw-18.2] lets a request sent 6 s after the handshake wait on its host', async () => {
    let arrived = false;
    let answer: () => void = () => undefined;
    const host = await standInHost({
      onRequest: (request, response) => {
        arrived = true;
        answer = () => {
          answerRequest(request, response);
        };
      },
    });
    const { port, name } = await openBeyond(host.endpoint);
    fakeTimeouts();
    const client = await connectTls(port);
    await settled(port);
    vi.advanceTimersByTime(6_000);
    client.socket.write(wire('GET', '/v1/ping', [['Host', name]]));
    await until(() => arrived);
    // Past both limits of the connection, and still inside the time the host has to answer.
    vi.advanceTimersByTime(LIMIT_MS - 1);
    answer();
    await until(client.closed);
    expect(client.text()).toMatch(/^HTTP\/1\.1 200 /);
  });

  it('[lpw-18.2] leaves an upgraded connection open past every limit', async () => {
    const host = await standInHost();
    const { port } = await openBeyond(host.endpoint);
    fakeTimeouts();
    const client = await connectTls(port);
    client.socket.write(upgradeText(port));
    await until(() => client.text().includes('\r\n\r\n'));
    expect(client.text()).toMatch(/^HTTP\/1\.1 101 /);
    vi.advanceTimersByTime(3 * LIMIT_MS);
    vi.useRealTimers();
    await expectEcho(client, 'still-here');
  });

  /** More than the system buffers for a client that does not read. */
  const BIG_FILE_BYTES = 64 * 1024 * 1024;

  /** A client that asked for a file of BIG_FILE_BYTES and stopped reading at its first bytes. The
   *  faked clock has not moved since the connection opened. */
  async function stalledReader(): Promise<{ port: number; client: RawClient }> {
    const page = bundle();
    writeFileSync(join(page.dir, 'assets', 'big.js'), Buffer.alloc(BIG_FILE_BYTES, ' '));
    const host = await standInHost();
    const { port, name } = await openBeyond(host.endpoint, {
      dir: page.dir,
      files: [...page.files, 'assets/big.js'],
    });
    fakeTimeouts();
    const client = await connectTls(port);
    client.socket.once('data', () => {
      client.socket.pause();
    });
    client.socket.write(wire('GET', '/assets/big.js', [['Host', name]]));
    await until(() => client.text() !== '');
    expect(client.text()).toMatch(/^HTTP\/1\.1 200 /);
    // The gate reads on until the buffers are full: real time lets it come to a stop.
    await new Promise<void>((resolve) => {
      realSetTimeout(resolve, 200);
    });
    return { port, client };
  }

  it('[lpw-18.2] drops a reader that takes nothing of a page file for 30 s', async () => {
    const { port, client } = await stalledReader();
    vi.advanceTimersByTime(PAGE_LIMIT_MS);
    await settled(port);
    // A paused socket does not see its close.
    client.socket.resume();
    await until(client.closed);
    expect(client.body().length).toBeLessThan(BIG_FILE_BYTES / 2);
  });

  it('[lpw-18.2] sends the whole page file to a reader that pauses for just under 30 s', async () => {
    const { client } = await stalledReader();
    const closed = new Promise<void>((resolve) => {
      client.socket.once('close', () => resolve());
    });
    vi.advanceTimersByTime(PAGE_LIMIT_MS - 1);
    // The clock stands still from here, so no limit can end the connection while it reads.
    client.socket.resume();
    await closed;
    expect(client.body().length).toBe(BIG_FILE_BYTES);
  }, 15_000);

  it('[lpw-14.3] closes a connection with no whole request head 10 s after its handshake', async () => {
    const host = await standInHost();
    const { port, name } = await openWithDoor(host.endpoint, fakeDoor().door);
    fakeTimeouts();
    const client = await connectTls(port);
    client.socket.write(`POST /v1/door HTTP/1.1\r\nHost: ${name}\r\n`);
    await expectDroppedAtLimit(port, client);
  });

  it('[lpw-14.6] drops a door request whose body has not all come 10 s after its head', async () => {
    const host = await standInHost();
    const { door, requests } = fakeDoor();
    const { port, name } = await openWithDoor(host.endpoint, door);
    fakeTimeouts();
    const client = await connectTls(port);
    client.socket.write(`${doorHead(name, 40)}{"password":`);
    await expectDroppedAtLimit(port, client);
    expect(requests).toEqual([]);
  });
});

describe('listenBeyond, the files it opens', () => {
  const linkIt = it.skipIf(process.platform === 'win32');
  const SCRIPT = 'export const kept = "off the page";';

  /** A bundle directory holding only its index, and the directory it is in. */
  function layOut(): { outer: string; dir: string } {
    const outer = mkdtempSync(join(tmpdir(), 'mr-gate-files-'));
    cleanups.push(() => {
      rmSync(outer, { recursive: true, force: true });
    });
    const dir = join(outer, 'page');
    mkdirSync(dir);
    writeFileSync(join(dir, 'index.html'), INDEX_HTML);
    return { outer, dir };
  }

  const openPage = async (dir: string, ...files: string[]): Promise<number> => {
    const host = await standInHost();
    return (await openBeyond(host.endpoint, { dir, files: ['index.html', ...files] })).port;
  };

  async function expectNotServed(port: number, path: string): Promise<void> {
    const reply = await askTls(port, path);
    expect(reply.status).toBe(404);
    expect(valuesOf(reply.headers, 'cache-control')).toEqual(['no-store']);
    expect(reply.body).toBe('');
    expect((await askTls(port, '/')).body).toBe(INDEX_HTML);
  }

  linkIt.each([
    { label: 'outside the bundle', inside: false },
    { label: 'inside the bundle', inside: true },
  ])('[lpw-18.7] answers 404 for a listed link to a file $label', async ({ inside }) => {
    const { outer, dir } = layOut();
    const target = join(inside ? dir : outer, 'target.js');
    writeFileSync(target, SCRIPT);
    symlinkSync(target, join(dir, 'link.js'));
    expect(readFileSync(join(dir, 'link.js'), 'utf8')).toBe(SCRIPT);
    await expectNotServed(await openPage(dir, 'link.js'), '/link.js');
  });

  linkIt.each([
    { label: 'outside the bundle', inside: false },
    { label: 'inside the bundle', inside: true },
  ])(
    '[lpw-18.7] answers 404 for a listed file under a link to a directory $label',
    async ({ inside }) => {
      const { outer, dir } = layOut();
      const target = join(inside ? dir : outer, 'target');
      mkdirSync(target);
      writeFileSync(join(target, 'a.js'), SCRIPT);
      symlinkSync(target, join(dir, 'assets'));
      expect(readFileSync(join(dir, 'assets', 'a.js'), 'utf8')).toBe(SCRIPT);
      await expectNotServed(await openPage(dir, 'assets/a.js'), '/assets/a.js');
    },
  );

  it('[lpw-18.7] answers 404 for a listed name that is a directory', async () => {
    const { dir } = layOut();
    mkdirSync(join(dir, 'folder.js'));
    await expectNotServed(await openPage(dir, 'folder.js'), '/folder.js');
  });

  it('[lpw-18.7] answers 404 for a listed file that was never there', async () => {
    const { dir } = layOut();
    await expectNotServed(await openPage(dir, 'absent.js'), '/absent.js');
  });

  linkIt('[lpw-18.7] serves a bundle whose own directory is given by a link', async () => {
    const { outer, dir } = layOut();
    writeFileSync(join(dir, 'app.js'), SCRIPT);
    symlinkSync(dir, join(outer, 'link'));
    const reply = await askTls(await openPage(join(outer, 'link'), 'app.js'), '/app.js');
    expect(reply.status).toBe(200);
    expect(reply.body).toBe(SCRIPT);
  });

  it.each([
    '/../outside.js',
    '/%2e%2e/outside.js',
    '/..%2foutside.js',
    '/../page-beside/a.js',
  ])('[lpw-18.7] answers 404 for %s when the list names files outside the bundle', async (target) => {
    const { outer, dir } = layOut();
    writeFileSync(join(outer, 'outside.js'), SCRIPT);
    // Its path starts with the text of the bundle's own.
    mkdirSync(join(outer, 'page-beside'));
    writeFileSync(join(outer, 'page-beside', 'a.js'), SCRIPT);
    const port = await openPage(dir, '../outside.js', '../page-beside/a.js');
    const client = await connectTls(port);
    client.socket.write(wire('GET', target, [['Host', `127.0.0.1:${port}`]]));
    await soon(() => {
      expect(client.closed()).toBe(true);
    });
    expect(client.text()).toMatch(/^HTTP\/1\.1 404 /);
    expect(client.body().length).toBe(0);
  });
});

describe('listenBeyond, the page', () => {
  it.each([
    { path: '/', bytes: Buffer.from(INDEX_HTML), type: content_type('index.html') },
    { path: '/assets/app.js', bytes: Buffer.from(APP_JS), type: content_type('app.js') },
    { path: '/assets/game.wasm', bytes: GAME_WASM, type: 'application/wasm' },
  ])('[lpw-18.7] serves the bytes of $path', async ({ path, bytes, type }) => {
    const host = await standInHost();
    const { port } = await openBeyond(host.endpoint);
    const reply = await askTls(port, path);
    expect(reply.status).toBe(200);
    expect(reply.bytes.equals(bytes)).toBe(true);
    expect(valuesOf(reply.headers, 'content-type')).toEqual([type]);
    expect(host.requests).toEqual([]);
  });

  it('[lpw-18.7] serves the generated shell document, not the one on disk', async () => {
    const host = await standInHost();
    const { port, name } = await openBeyond(host.endpoint);
    const reply = await askTls(port, '/shell-config.js');
    expect(reply.status).toBe(200);
    expect(reply.body).toBe(documentFor(name));
    expect(valuesOf(reply.headers, 'content-type')).toEqual([SCRIPT_TYPE]);
  });

  it('[lpw-18.7] answers 404 for a file removed since it started', async () => {
    const host = await standInHost();
    const { port, dir } = await openBeyond(host.endpoint);
    expect((await askTls(port, '/assets/app.js')).status).toBe(200);
    rmSync(join(dir, 'assets', 'app.js'));
    const reply = await askTls(port, '/assets/app.js');
    expect(reply.status).toBe(404);
    expect(valuesOf(reply.headers, 'cache-control')).toEqual(['no-store']);
    expect((await askTls(port, '/')).status).toBe(200);
  });

  it.each([
    '/',
    '/assets/app.js',
    '/shell-config.js',
  ])('[lpw-18.8] sends the content security policy with %s', async (path) => {
    const host = await standInHost();
    const { port, name } = await openBeyond(host.endpoint);
    const reply = await askTls(port, path);
    const policies = valuesOf(reply.headers, 'content-security-policy');
    expect(policies).toEqual([content_security_policy(`wss://${name}`)]);
    expect(directives(policies[0], 'worker-src')).toEqual(['worker-src blob:']);
  });

  it.each([
    { path: '/', status: 200, headers: {} },
    { path: '/assets/app.js', status: 200, headers: {} },
    { path: '/assets/game.wasm', status: 200, headers: {} },
    { path: '/shell-config.js', status: 200, headers: {} },
    { path: '/v1/ping', status: 200, headers: {} },
    { path: '/missing.js', status: 404, headers: {} },
    { path: '/', status: 403, headers: { Host: 'rebind.evil' } },
  ])('[lpw-18.8] sends no-store with the $status of $path', async ({ path, status, headers }) => {
    const host = await standInHost();
    const { port } = await openBeyond(host.endpoint);
    const reply = await askTls(port, path, headers);
    expect(reply.status).toBe(status);
    expect(valuesOf(reply.headers, 'cache-control')).toEqual(['no-store']);
  });

  it('[lpw-18.8] sends no-store with the 502 of a host that does not answer', async () => {
    const { port } = await openBeyond({ address: '127.0.0.1', port: await freePort() });
    const reply = await askTls(port, '/v1/ping');
    expect(reply.status).toBe(502);
    expect(valuesOf(reply.headers, 'cache-control')).toEqual(['no-store']);
  });
});

describe('listenBeyond, beside the loopback listener', () => {
  it('[lpw-18.2] leaves the loopback listener plaintext only', async () => {
    const host = await standInHost();
    const { gate, port } = await openBeyond(host.endpoint);
    expect((await askTls(port, '/v1/ping')).status).toBe(200);
    await expect(connectTls(gate.port)).rejects.toThrow();
    expect((await ask(gate.port, 'GET', '/v1/ping')).status).toBe(200);
  });

  it('[lpw-18.7] refuses the https origin of its own Host on loopback', async () => {
    const host = await standInHost();
    const { gate, port, name } = await openBeyond(host.endpoint);
    const origin = `https://127.0.0.1:${gate.port}`;
    expect((await ask(gate.port, 'GET', '/v1/ping', { Origin: origin })).status).toBe(403);
    expect(host.requests).toEqual([]);
    expect((await askTls(port, '/v1/ping', { Origin: `https://${name}` })).status).toBe(200);
  });

  it.each(['/', '/shell-config.js'])('[lpw-18.2] serves no %s on loopback', async (path) => {
    const host = await standInHost();
    const { gate, port } = await openBeyond(host.endpoint);
    expect((await askTls(port, path)).status).toBe(200);
    expect((await ask(gate.port, 'GET', path)).status).toBe(404);
  });

  it('[lpw-18.2] its close() ends what came in over TLS and nothing else', async () => {
    const host = await standInHost();
    const { gate, listener, port } = await openBeyond(host.endpoint);
    const local = await upgraded(gate.port);
    const friend = await upgraded(port, connectTls);
    const idle = await connectTls(port);
    expect(host.open.size).toBe(2);
    await listener.close();
    await soon(() => {
      expect(friend.closed()).toBe(true);
      expect(idle.closed()).toBe(true);
      expect(host.open.size).toBe(1);
    });
    await expectNoListener(port);
    await expectEcho(local, 'still-here');
    expect(local.closed()).toBe(false);
    expect((await ask(gate.port, 'GET', '/v1/ping')).status).toBe(200);
  });

  it("[lpw-18.2] the gate's close() ends both listeners", async () => {
    const host = await standInHost();
    const { gate, port } = await openBeyond(host.endpoint);
    const local = await upgraded(gate.port);
    const friend = await upgraded(port, connectTls);
    await gate.close();
    await soon(() => {
      expect(local.closed()).toBe(true);
      expect(friend.closed()).toBe(true);
      expect(host.open.size).toBe(0);
    });
    await expectNoListener(port);
    await expectNoListener(gate.port);
  });

  it("[lpw-18.2] the gate's close() leaves no listener that was still opening", async () => {
    const host = await standInHost();
    const gate = await openGate(host.endpoint);
    const options = await beyondOptions();
    await Promise.allSettled([gate.listenBeyond(options), gate.close()]);
    await expectNoListener(options.port);
  });
});

describe('listenBeyond, what it refuses to open', () => {
  type Change = (options: BeyondOptions) => Partial<BeyondOptions>;

  it.each<{ label: string; change: Change }>([
    { label: 'no names', change: () => ({ names: [] }) },
    {
      label: 'an upper-case letter in a name',
      change: ({ port }) => ({ names: [`Friends.example:${port}`] }),
    },
    { label: 'a path in a name', change: ({ names }) => ({ names: [`${names[0]}/x`] }) },
    { label: 'a scheme in a name', change: ({ names }) => ({ names: [`https://${names[0]}`] }) },
    { label: 'a name that ends in :443', change: () => ({ names: ['friends.example:443'] }) },
    { label: 'a name with port 0', change: () => ({ names: ['friends.example:0'] }) },
    {
      label: 'a bad name behind a good one',
      change: ({ names }) => ({ names: [...names, 'Friends.example'] }),
    },
    { label: 'port 0', change: () => ({ port: 0 }) },
    { label: 'port 65536', change: () => ({ port: 65_536 }) },
    { label: "another key's certificate", change: () => ({ certPem: newPair().certPem }) },
  ])('[lpw-18.2] rejects $label and opens nothing', async ({ change }) => {
    const host = await standInHost();
    const gate = await openGate(host.endpoint);
    const good = await beyondOptions();
    await expect(gate.listenBeyond({ ...good, ...change(good) })).rejects.toBeInstanceOf(Error);
    await expectNoListener(good.port);
    await gate.listenBeyond(good);
    expect((await askTls(good.port, '/v1/ping')).status).toBe(200);
  });

  it.each([
    'localhost',
    '::',
    '::1',
    '',
    ' 127.0.0.1',
    '127.0.0.1 ',
    '127.1',
    '0x7f.0.0.1',
    '256.0.0.1',
  ])('[lpw-18.2] rejects the address "%s", opens nothing and can listen after', async (address) => {
    const host = await standInHost();
    const gate = await openGate(host.endpoint);
    const good = await beyondOptions();
    await expect(gate.listenBeyond({ ...good, address })).rejects.toMatchObject({
      message: 'cannot listen beyond loopback: not an IPv4 address',
    });
    await expectNoListener(good.port);
    await gate.listenBeyond(good);
    expect((await askTls(good.port, '/v1/ping')).status).toBe(200);
  });

  it('[lpw-18.2] rejects a port in use with EADDRINUSE and can listen on another after', async () => {
    const holder = net.createServer();
    await listen(holder);
    cleanups.push(() => stop(holder));
    const host = await standInHost();
    const gate = await openGate(host.endpoint);
    const good = await beyondOptions();
    await expect(gate.listenBeyond({ ...good, port: portOf(holder) })).rejects.toMatchObject({
      code: 'EADDRINUSE',
    });
    await gate.listenBeyond(good);
    expect((await askTls(good.port, '/v1/ping')).status).toBe(200);
  });

  const bodyLines = (pem: string): string[] =>
    pem.split('\n').filter((line) => line !== '' && !line.startsWith('-----'));

  it.each<{ label: string; change: Change }>([
    { label: "another key's certificate", change: () => ({ certPem: newPair().certPem }) },
    {
      label: 'a damaged key',
      // The first bytes of the key's DER: what is left is no structure at all.
      change: ({ keyPem }) => ({ keyPem: keyPem.replace(/\nM.{3}/, '\nAAAA') }),
    },
    {
      label: 'a key cut short',
      change: ({ keyPem }) => ({ keyPem: keyPem.replace(/\n[^\n]+\n-----END/, '\n-----END') }),
    },
  ])('[lpw-18.2] rejects $label with a message that holds nothing of the key', async ({
    change,
  }) => {
    const host = await standInHost();
    const gate = await openGate(host.endpoint);
    const good = await beyondOptions();
    const given = { ...good, ...change(good) };
    const failure: unknown = await gate.listenBeyond(given).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(Error);
    const { message } = failure as Error;
    const lines = bodyLines(given.keyPem);
    expect(lines.length).toBeGreaterThan(1);
    expect(lines.filter((line) => message.includes(line))).toEqual([]);
  });

  it('[lpw-18.2] rejects a second listener until the first is closed', async () => {
    const host = await standInHost();
    const { gate, listener, port } = await openBeyond(host.endpoint);
    const second = await beyondOptions();
    await expect(gate.listenBeyond(second)).rejects.toBeInstanceOf(Error);
    await expectNoListener(second.port);
    expect((await askTls(port, '/v1/ping')).status).toBe(200);
    await listener.close();
    await gate.listenBeyond(second);
    expect((await askTls(second.port, '/v1/ping')).status).toBe(200);
  });

  it('[lpw-18.2] rejects a second listener while the first is opening', async () => {
    const host = await standInHost();
    const gate = await openGate(host.endpoint);
    const first = await beyondOptions();
    const second = await beyondOptions();
    const results = await Promise.allSettled([gate.listenBeyond(first), gate.listenBeyond(second)]);
    expect(results.map(({ status }) => status)).toEqual(['fulfilled', 'rejected']);
    await expectNoListener(second.port);
  });

  it('[lpw-18.2] rejects once the gate is closed', async () => {
    const host = await standInHost();
    const gate = await openGate(host.endpoint);
    const options = await beyondOptions();
    await gate.close();
    await expect(gate.listenBeyond(options)).rejects.toBeInstanceOf(Error);
    await expectNoListener(options.port);
  });
});

// --- the door of a world opened to friends ------------------------------------------------------

describe('sourceOf', () => {
  it.each([
    { address: '1.2.3.4', source: '1.2.3.4' },
    { address: '::ffff:1.2.3.4', source: '1.2.3.4' },
    { address: '::FFFF:1.2.3.4', source: '1.2.3.4' },
    { address: 'FE80::AB', source: 'fe80::ab' },
    { address: '::1', source: '::1' },
    { address: undefined, source: '' },
  ])('[lpw-14.6] counts $address as "$source"', ({ address, source }) => {
    expect(sourceOf(address)).toBe(source);
  });
});

const DOOR_PATH = '/v1/door';
const DOOR_FACE: BeyondFace = { ...FACE, door: true };
/** The shell's own request: neither header a browser adds. */
const DOOR: Sent = {
  method: 'POST',
  target: DOOR_PATH,
  upgrade: false,
  head: 0,
  headers: [
    ['Host', NAME],
    ['Content-Type', 'application/json'],
    ['Content-Length', '2'],
  ],
};

const doorTo = (sent: Sent): GateAnswer => beyondTo(sent, DOOR_FACE);
const refusedAs = (status: number) => ({ kind: 'refuse', status, headers: NO_STORE });

describe('gateAnswer beyond loopback, the door', () => {
  it("[lpw-14.6] is answered for the shell's own request", () => {
    expect(doorTo(DOOR)).toEqual({
      kind: 'door',
      authorization: undefined,
      headers: { ...NO_STORE, 'Content-Type': 'application/json' },
    });
  });

  it('[lpw-14.6] is given the Authorization value', () => {
    const sent = plus(DOOR, ['Authorization', `Bearer ${GOOD}`]);
    expect(doorTo(sent)).toMatchObject({ kind: 'door', authorization: `Bearer ${GOOD}` });
  });

  it.each([APP_ORIGIN, `https://${NAME}`])('[lpw-14.6] is answered for a page at %s', (origin) => {
    const sent = plus(DOOR, ['Origin', origin], ['Sec-Fetch-Site', 'cross-site']);
    expect(doorTo(sent).kind).toBe('door');
  });

  it('[lpw-14.6] is not there on a listener with none', () => {
    expect(doorTo(DOOR).kind).toBe('door');
    expect(beyondTo(DOOR)).toMatchObject(refusedAs(404));
    expect(beyondTo(DOOR, { ...FACE, door: false })).toMatchObject(refusedAs(404));
  });

  it('[lpw-14.6] is not there on loopback', () => {
    const local = swap(DOOR, 'Host', HOST[1]);
    expect(beyondTo(local, { ...DOOR_FACE, names: [HOST[1]] }).kind).toBe('door');
    expect(answerTo(local)).toEqual(refusal(404));
    expect(answerTo(plus(local, ORIGIN))).toEqual(refusal(404));
  });

  it.each<{ label: string; change: Partial<Sent> }>([
    { label: 'a GET', change: { method: 'GET' } },
    { label: 'an OPTIONS', change: { method: 'OPTIONS' } },
    { label: 'an upgrade', change: { method: 'GET', upgrade: true } },
    { label: 'a query', change: { target: `${DOOR_PATH}?a=b` } },
    { label: 'a trailing slash', change: { target: `${DOOR_PATH}/` } },
  ])('[lpw-14.6] is not named by $label', ({ change }) => {
    expect(doorTo(DOOR).kind).toBe('door');
    expect(doorTo({ ...DOOR, ...change })).toMatchObject(refusedAs(404));
  });

  it.each<{ label: string; status: number; sent: Sent }>([
    { label: 'another Host', status: 403, sent: swap(DOOR, 'Host', 'rebind.evil') },
    { label: 'no Host', status: 403, sent: swap(DOOR, 'Host') },
    { label: 'a foreign Origin', status: 403, sent: plus(DOOR, ['Origin', 'https://evil.test']) },
    { label: 'the Origin null', status: 403, sent: plus(DOOR, ['Origin', 'null']) },
    { label: 'two Origins', status: 403, sent: swap(DOOR, 'Origin', APP_ORIGIN, APP_ORIGIN) },
    {
      label: 'a Sec-Fetch-Site and no Origin',
      status: 403,
      sent: plus(DOOR, ['Sec-Fetch-Site', 'same-origin']),
    },
    { label: 'no Content-Length', status: 400, sent: swap(DOOR, 'Content-Length') },
    { label: 'two Content-Lengths', status: 400, sent: swap(DOOR, 'Content-Length', '2', '2') },
    { label: 'a signed Content-Length', status: 400, sent: swap(DOOR, 'Content-Length', '+2') },
    { label: 'a hex Content-Length', status: 400, sent: swap(DOOR, 'Content-Length', '0x2') },
    { label: 'an empty Content-Length', status: 400, sent: swap(DOOR, 'Content-Length', '') },
    {
      label: 'a Content-Length over the limit',
      status: 400,
      sent: swap(DOOR, 'Content-Length', String(DOOR_BODY_MAX_BYTES + 1)),
    },
    {
      label: 'a Transfer-Encoding',
      status: 400,
      sent: plus(DOOR, ['Transfer-Encoding', 'chunked']),
    },
    { label: 'no Content-Type', status: 400, sent: swap(DOOR, 'Content-Type') },
    { label: 'a form Content-Type', status: 400, sent: swap(DOOR, 'Content-Type', 'text/plain') },
    {
      label: 'two Content-Types',
      status: 400,
      sent: swap(DOOR, 'Content-Type', 'application/json', 'application/json'),
    },
    {
      label: 'two Authorizations',
      status: 401,
      sent: swap(DOOR, 'Authorization', `Bearer ${GOOD}`, `Bearer ${GOOD}`),
    },
    {
      label: 'an Authorization that is not Bearer',
      status: 401,
      sent: swap(DOOR, 'Authorization', `Basic ${GOOD}`),
    },
    {
      label: "another issuer's token",
      status: 401,
      sent: swap(DOOR, 'Authorization', `Bearer ${EVIL}`),
    },
  ])('[lpw-14.6] refuses $label with $status', ({ status, sent }) => {
    expect(doorTo(DOOR).kind).toBe('door');
    expect(doorTo(sent)).toMatchObject(refusedAs(status));
  });

  it('[lpw-14.6] takes a body of exactly 2048 bytes', () => {
    expect(DOOR_BODY_MAX_BYTES).toBe(2048);
    expect(doorTo(swap(DOOR, 'Content-Length', '2048')).kind).toBe('door');
  });
});

/** A door that records what it is asked and answers `answer`. */
function fakeDoor(
  answer: DoorAnswer | 'never' = { status: 200, body: '{"rule":"open","admitted":true}' },
): { door: Door; requests: DoorRequest[] } {
  const requests: DoorRequest[] = [];
  return {
    requests,
    door: {
      answer: (request) => {
        requests.push(request);
        return answer === 'never' ? new Promise(() => undefined) : Promise.resolve(answer);
      },
    },
  };
}

interface FriendsListener {
  readonly gate: OpenGate;
  readonly listener: BeyondListener;
  readonly port: number;
  readonly name: string;
  readonly options: BeyondOptions;
}

async function openWithDoor(host: Endpoint, door: Door): Promise<FriendsListener> {
  const gate = await openGate(host);
  const options: BeyondOptions = { ...(await beyondOptions()), door };
  const listener = await gate.listenBeyond(options);
  return { gate, listener, port: options.port, name: `127.0.0.1:${options.port}`, options };
}

const doorHead = (name: string, length: number): string =>
  wire('POST', DOOR_PATH, [
    ['Host', name],
    ['Content-Type', 'application/json'],
    ['Content-Length', String(length)],
  ]);

function postDoor(
  port: number,
  body: string,
  headers: http.OutgoingHttpHeaders = {},
): Promise<Reply> {
  const request = https.request({
    host: '127.0.0.1',
    port,
    method: 'POST',
    path: DOOR_PATH,
    agent: false,
    rejectUnauthorized: false,
    headers: {
      Host: `127.0.0.1:${port}`,
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(body),
      ...headers,
    },
  });
  request.write(body);
  return replyTo(request);
}

describe('listenBeyond, the door', () => {
  it('[lpw-14.6] asks the door and carries its answer, and the host hears nothing', async () => {
    const host = await standInHost();
    const { door, requests } = fakeDoor({ status: 403, body: '{"error":"wrong-password"}' });
    const { port } = await openWithDoor(host.endpoint, door);
    const body = JSON.stringify({ password: `caf${E_ACUTE} by the harbour` });
    const reply = await postDoor(port, body, { Authorization: `Bearer ${GOOD}` });
    expect(requests).toEqual([{ address: '127.0.0.1', authorization: `Bearer ${GOOD}`, body }]);
    expect(reply.status).toBe(403);
    expect(reply.body).toBe('{"error":"wrong-password"}');
    expect(valuesOf(reply.headers, 'cache-control')).toEqual(['no-store']);
    expect(valuesOf(reply.headers, 'content-type')).toEqual(['application/json']);
    expect(valuesOf(reply.headers, 'connection')).toEqual(['close']);
    expect(host.requests).toEqual([]);
  });

  it('[lpw-14.6] gives the door the whole of a body that comes in pieces', async () => {
    const host = await standInHost();
    const { door, requests } = fakeDoor();
    const { port, name } = await openWithDoor(host.endpoint, door);
    const body = '{"password":"seven lamps"}';
    const client = await connectTls(port);
    client.socket.write(doorHead(name, body.length));
    client.socket.write(body.slice(0, 9));
    // A whole other exchange: the pieces so far have reached the gate by now.
    expect((await askTls(port, '/')).status).toBe(200);
    expect(requests).toEqual([]);
    client.socket.write(body.slice(9));
    await soon(() => {
      expect(client.closed()).toBe(true);
    });
    expect(client.text()).toMatch(/^HTTP\/1\.1 200 /);
    expect(requests.map((request) => request.body)).toEqual([body]);
  });

  it('[lpw-14.6] answers 404 on a listener that was given no door', async () => {
    const host = await standInHost();
    const { port } = await openBeyond(host.endpoint);
    expect((await postDoor(port, '{}')).status).toBe(404);
    expect(host.requests).toEqual([]);
    const other = await openWithDoor(host.endpoint, fakeDoor().door);
    expect((await postDoor(other.port, '{}')).status).toBe(200);
  });

  it.each([
    { label: 'an unlisted route', status: 404, path: '/v1/identity', headers: {} },
    {
      label: 'a foreign Origin on the token route',
      status: 403,
      path: EXCHANGE_PATH,
      headers: { Origin: 'https://evil.test', Authorization: `Bearer ${GOOD}` },
    },
    {
      label: "another issuer's token",
      status: 401,
      path: EXCHANGE_PATH,
      headers: { Authorization: `Bearer ${EVIL}` },
    },
  ])('[lpw-14.2] beside a door, refuses $label with $status as loopback does', async ({
    status,
    path,
    headers,
  }) => {
    const host = await standInHost();
    const { gate, port } = await openWithDoor(host.endpoint, fakeDoor().door);
    expect((await postDoor(port, '{}')).status).toBe(200);
    const sent = { Origin: APP_ORIGIN, 'Content-Length': '0', ...headers };
    expect((await askTls(port, path, sent, { method: 'POST' })).status).toBe(status);
    expect((await ask(gate.port, 'POST', path, sent)).status).toBe(status);
    expect(host.requests).toEqual([]);
  });
});

// --- how many connections come in beyond loopback -------------------------------------------------

/** Connect over TLS from another of this machine's loopback addresses (all of 127/8 on Linux). */
const connectTlsFrom =
  (localAddress: string) =>
  (port: number): Promise<RawClient<tls.TLSSocket>> => {
    const socket = net.connect({ host: '127.0.0.1', port, localAddress });
    return recorded(tls.connect({ socket, rejectUnauthorized: false }), 'secureConnect');
  };

/** `count` upgrades carried over TLS, opened one after the other. */
async function carriedUpgrades(
  port: number,
  count: number,
  open = connectTls,
): Promise<RawClient[]> {
  const clients: RawClient[] = [];
  for (let i = 0; i < count; i += 1) clients.push(await upgraded(port, open));
  return clients;
}

async function expectUpgradeRefused(port: number, open = connectTls): Promise<void> {
  const client = await open(port);
  client.socket.write(upgradeText(port));
  await soon(() => {
    expect(client.closed()).toBe(true);
  });
  expect(client.text()).toMatch(/^HTTP\/1\.1 503 /);
}

/** `count` TCP connections that send nothing. */
async function idleConnections(port: number, count: number): Promise<RawClient[]> {
  const clients: RawClient[] = [];
  for (let i = 0; i < count; i += 1) clients.push(await connect(port));
  return clients;
}

async function expectClosedUnanswered(client: RawClient): Promise<void> {
  await soon(() => {
    expect(client.closed()).toBe(true);
  });
  expect(client.text()).toBe('');
}

const closedOf = (clients: readonly RawClient[]): number =>
  clients.filter((client) => client.closed()).length;

describe('listenBeyond, how many connections it holds', () => {
  /** How many connections a browser opens to one HTTP/1.1 host at a time. */
  const BROWSER_CONNECTIONS = 6;

  it('[lpw-14.3] the caps: 32 upgraded, 4 from one address, and room for a browser', () => {
    expect(UPGRADED_MAX).toBe(32);
    expect(UPGRADED_PER_ADDRESS_MAX).toBe(4);
    expect(PLAIN_PER_ADDRESS_MAX).toBeGreaterThan(BROWSER_CONNECTIONS);
    expect(PLAIN_MAX).toBeGreaterThan(PLAIN_PER_ADDRESS_MAX);
  });

  it('[lpw-14.3] refuses a fifth upgrade from one address until one of the four ends', async () => {
    const host = await standInHost();
    const { port } = await openBeyond(host.endpoint);
    const four = await carriedUpgrades(port, UPGRADED_PER_ADDRESS_MAX);
    await expectUpgradeRefused(port);
    expect(host.upgrades).toHaveLength(UPGRADED_PER_ADDRESS_MAX);
    expect(closedOf(four)).toBe(0);
    four[0]?.socket.destroy();
    await soon(() => {
      expect(host.open.size).toBe(UPGRADED_PER_ADDRESS_MAX - 1);
    });
    const next = await upgraded(port, connectTls);
    await expectEcho(next, 'carried');
  });

  it('[lpw-14.3] carries four of forty upgrades sent at once from one address', async () => {
    // The host answers none, so an upgrade counted only once it is accepted would let all through.
    const host = await standInHost({ onUpgrade: () => undefined });
    const { port } = await openBeyond(host.endpoint);
    const flood = 40;
    let ended = 0;
    for (let i = 0; i < flood; i += 1) {
      const socket = tls.connect({ host: '127.0.0.1', port, rejectUnauthorized: false });
      cleanups.push(() => {
        socket.destroy();
      });
      socket.on('error', () => undefined);
      socket.on('close', () => {
        ended += 1;
      });
      socket.on('secureConnect', () => {
        socket.write(upgradeText(port));
      });
      socket.resume();
    }
    await vi.waitFor(
      () => {
        expect(ended).toBe(flood - UPGRADED_PER_ADDRESS_MAX);
        expect(host.upgrades).toHaveLength(UPGRADED_PER_ADDRESS_MAX);
      },
      { timeout: 8_000, interval: 20 },
    );
  }, 15_000);

  it.skipIf(process.platform !== 'linux')(
    '[lpw-14.3] refuses the 33rd upgrade, from an address that has none',
    async () => {
      const host = await standInHost();
      const { port } = await openBeyond(host.endpoint);
      const addresses = UPGRADED_MAX / UPGRADED_PER_ADDRESS_MAX;
      const held: RawClient[] = [];
      for (let i = 0; i < addresses; i += 1) {
        const open = connectTlsFrom(`127.0.0.${10 + i}`);
        held.push(...(await carriedUpgrades(port, UPGRADED_PER_ADDRESS_MAX, open)));
      }
      const newcomer = connectTlsFrom('127.0.0.99');
      await expectUpgradeRefused(port, newcomer);
      expect(host.upgrades).toHaveLength(UPGRADED_MAX);
      expect(closedOf(held)).toBe(0);
      held[0]?.socket.destroy();
      await soon(() => {
        expect(host.open.size).toBe(UPGRADED_MAX - 1);
      });
      await expectEcho(await upgraded(port, newcomer), 'carried');
    },
    30_000,
  );

  it('[lpw-14.3] puts no cap on the loopback listener', async () => {
    const host = await standInHost();
    const { gate, port } = await openBeyond(host.endpoint);
    await carriedUpgrades(port, UPGRADED_PER_ADDRESS_MAX);
    await expectUpgradeRefused(port);
    const local: RawClient[] = [];
    for (let i = 0; i <= UPGRADED_PER_ADDRESS_MAX; i += 1) local.push(await upgraded(gate.port));
    expect(closedOf(local)).toBe(0);
  });

  it('[lpw-14.3] closes one idle connection too many from one address, unanswered', async () => {
    const host = await standInHost();
    const { port } = await openBeyond(host.endpoint);
    const idle = await idleConnections(port, PLAIN_PER_ADDRESS_MAX);
    await expectClosedUnanswered(await connect(port));
    expect(closedOf(idle)).toBe(0);
    await expect(askTls(port, '/')).rejects.toThrow();
    idle[0]?.socket.destroy();
    // The gate may accept the next one before it reads that this one ended.
    await vi.waitFor(
      async () => {
        expect((await askTls(port, '/')).status).toBe(200);
      },
      { timeout: 3_000, interval: 20 },
    );
  });

  it.skipIf(process.platform !== 'linux')(
    '[lpw-14.3] closes one idle connection too many from all addresses together',
    async () => {
      const host = await standInHost();
      const { port } = await openBeyond(host.endpoint);
      const idle: RawClient[] = [];
      for (let i = 0; i < PLAIN_MAX; i += 1) {
        const localAddress = `127.0.0.${10 + Math.floor(i / PLAIN_PER_ADDRESS_MAX)}`;
        const socket = net.connect({ host: '127.0.0.1', port, localAddress });
        idle.push(await recorded(socket, 'connect'));
      }
      await expectClosedUnanswered(await connect(port));
      expect(closedOf(idle)).toBe(0);
    },
    15_000,
  );

  it('[lpw-14.3] counts a carried upgrade no longer among the others', async () => {
    const host = await standInHost();
    const { port } = await openBeyond(host.endpoint);
    const four = await carriedUpgrades(port, UPGRADED_PER_ADDRESS_MAX);
    const idle = await idleConnections(port, PLAIN_PER_ADDRESS_MAX);
    await expectClosedUnanswered(await connect(port));
    expect(closedOf([...four, ...idle])).toBe(0);
  });
});

describe('listenBeyond, closing the world to friends', () => {
  it("[lpw-14.4] ends all that came in that way and leaves the host's own player", async () => {
    const host = await standInHost();
    const { door, requests } = fakeDoor('never');
    const { gate, listener, port, name } = await openWithDoor(host.endpoint, door);
    const local = await upgraded(gate.port);
    const friends = await carriedUpgrades(port, 2);
    const idle = await connect(port);
    const shaken = await connectTls(port);
    const asking = await connectTls(port);
    asking.socket.write(`${doorHead(name, 2)}{}`);
    await soon(() => {
      expect(requests).toHaveLength(1);
    });
    const came = [...friends, idle, shaken, asking];
    expect(closedOf(came)).toBe(0);
    await listener.close();
    await soon(() => {
      expect(closedOf(came)).toBe(came.length);
      expect(host.open.size).toBe(1);
    });
    expect(asking.text()).toBe('');
    await expectNoListener(port);
    await expectEcho(local, 'still-playing');
    expect(local.closed()).toBe(false);
  });

  it('[lpw-14.4] can be opened again on its port, its caps empty', async () => {
    const host = await standInHost();
    const { gate, listener, port, options } = await openWithDoor(host.endpoint, fakeDoor().door);
    const before = await carriedUpgrades(port, UPGRADED_PER_ADDRESS_MAX);
    const idle = await idleConnections(port, PLAIN_PER_ADDRESS_MAX);
    await expectClosedUnanswered(await connect(port));
    await listener.close();
    await soon(() => {
      expect(closedOf([...before, ...idle])).toBe(before.length + idle.length);
    });
    await gate.listenBeyond(options);
    expect((await postDoor(port, '{}')).status).toBe(200);
    await carriedUpgrades(port, UPGRADED_PER_ADDRESS_MAX);
    await expectUpgradeRefused(port);
  });
});

// --- the names a world is reached by ------------------------------------------------------------

describe('gameOrigin', () => {
  it("[lpw-17.1] is the origin of a desktop shell's game page", () => {
    expect(gameOrigin()).toBe('mr://app');
  });
});

describe('isAuthority', () => {
  it.each([
    'play.example.org',
    'play.example.org:21000',
    '203.0.113.7:21000',
  ])('[lpw-17.1] accepts %s', (name) => {
    expect(isAuthority(name)).toBe(true);
  });

  it.each([
    { label: 'an upper-case letter', name: 'Play.example.org' },
    { label: 'the port a browser leaves out', name: 'play.example.org:443' },
    { label: 'a path', name: 'play.example.org/world' },
    { label: 'a space', name: 'play example.org' },
    { label: 'userinfo', name: 'user@play.example.org' },
    { label: 'nothing', name: '' },
  ])('[lpw-17.1] refuses a name with $label', ({ name }) => {
    expect(isAuthority(name)).toBe(false);
  });
});

describe('listenBeyond, a second name', () => {
  const SECOND = 'play.example.org:21000';

  /** A listener that answers to its own address and to SECOND. */
  async function openWithTwoNames(host: Endpoint): Promise<{ port: number; first: string }> {
    const gate = await openGate(host);
    const options = await beyondOptions();
    const first = `127.0.0.1:${options.port}`;
    await gate.listenBeyond({ ...options, names: [first, SECOND] });
    return { port: options.port, first };
  }

  it('[lpw-17.1] is answered as the first is', async () => {
    const host = await standInHost();
    const { port, first } = await openWithTwoNames(host.endpoint);
    const replies = [
      await askTls(port, '/v1/ping', { Host: first }),
      await askTls(port, '/v1/ping', { Host: SECOND }),
    ];
    const answer = { status: 200, body: '{"asked":"/v1/ping"}' };
    expect(replies.map(({ status, body }) => ({ status, body }))).toEqual([answer, answer]);
    expect(host.requests).toHaveLength(2);
  });

  it('[lpw-17.1] is the address its page connects to', async () => {
    const host = await standInHost();
    const { port } = await openWithTwoNames(host.endpoint);
    const reply = await askTls(port, '/shell-config.js', { Host: SECOND });
    expect(reply.status).toBe(200);
    expect(reply.body).toBe(documentFor(SECOND));
  });

  it('[lpw-17.1] leaves a third refused with 403', async () => {
    const host = await standInHost();
    const { port } = await openWithTwoNames(host.endpoint);
    const reply = await askTls(port, '/v1/ping', { Host: 'other.example.org:21000' });
    expect(reply.status).toBe(403);
    expect(host.requests).toEqual([]);
    expect((await askTls(port, '/v1/ping', { Host: SECOND })).status).toBe(200);
  });
});

// --- the account service the page signs a browser in at -----------------------------------------

const SERVICE = 'https://auth.example.com';
const LOCAL_SERVICE = 'http://localhost:4455';
const BOUND: BeyondFace = { ...FACE, accountService: SERVICE };
const RETURN_PATH = '/bind-return';
const HTML_TYPE = 'text/html; charset=utf-8';

const boundHeaders = (name: string, type: string | undefined, service = SERVICE) => ({
  ...servedHeaders(name, type),
  'Content-Security-Policy': browser_page_policy(`wss://${name}`, service),
  'Referrer-Policy': referrer_policy(service),
});

const boundTo = (sent: Sent): GateAnswer => beyondTo(sent, BOUND);

describe.each([
  { service: SERVICE, referrer: 'strict-origin-when-cross-origin' },
  { service: LOCAL_SERVICE, referrer: 'origin' },
])('gateAnswer beyond loopback, with the account service $service', ({ service, referrer }) => {
  const face: BeyondFace = { ...FACE, accountService: service };

  it.each([
    { target: '/', file: 'index.html' },
    { target: '/assets/app.js', file: 'assets/app.js' },
  ])('serves $target with its two policies acs-17.6', ({ target, file }) => {
    expect(beyondTo(visit(target), face)).toEqual({
      kind: 'page',
      file,
      headers: boundHeaders(NAME, content_type(file), service),
    });
  });

  it('serves the shell document with its two policies acs-17.6', () => {
    expect(beyondTo(visit('/shell-config.js'), face)).toEqual({
      kind: 'document',
      body: documentFor(NAME),
      headers: boundHeaders(NAME, SCRIPT_TYPE, service),
    });
  });

  it.each([
    RETURN_PATH,
    `${RETURN_PATH}?a=1`,
  ])('serves the client page itself at %s, with no redirect acs-17.6', (target) => {
    expect(beyondTo(visit(target), face)).toEqual({
      kind: 'page',
      file: 'index.html',
      headers: boundHeaders(NAME, HTML_TYPE, service),
    });
  });

  it.each([
    '/',
    '/shell-config.js',
    RETURN_PATH,
  ])('sends %s with a Referrer-Policy that discloses the origin acs-17.6', (target) => {
    expect(headersServed(beyondTo(visit(target), face))['Referrer-Policy']).toBe(referrer);
  });

  it.each([
    '/',
    '/shell-config.js',
    RETURN_PATH,
  ])('names exactly that service in the policy of %s acs-17.6', (target) => {
    const policy = headersServed(beyondTo(visit(target), face))['Content-Security-Policy'];
    expect(directives(policy, 'connect-src')).toEqual([
      `connect-src 'self' wss://${NAME} https://${NAME} ${service}`,
    ]);
    expect(directives(policy, 'form-action')).toEqual([
      `form-action ${service} https://steamcommunity.com`,
    ]);
  });
});

describe('gateAnswer beyond loopback, /bind-return', () => {
  it.each(FACE.names)('names the world at %s in its policy acs-17.6', (name) => {
    expect(headersServed(boundTo(visit(RETURN_PATH, name)))).toEqual(boundHeaders(name, HTML_TYPE));
  });

  it('is served whatever its Origin acs-17.6', () => {
    const plain = boundTo(visit(RETURN_PATH));
    expect(plain.kind).toBe('page');
    for (const origin of [`https://${NAME}`, SERVICE]) {
      expect(boundTo(plus(visit(RETURN_PATH), ['Origin', origin]))).toEqual(plain);
    }
  });

  it('is not there when the build names no account service acs-17.6', () => {
    expect(boundTo(visit(RETURN_PATH)).kind).toBe('page');
    for (const target of [RETURN_PATH, `${RETURN_PATH}?a=1`]) {
      expect(beyondTo(visit(target))).toEqual({
        ...refusal(404, NO_STORE),
        reason: 'not a request the gate forwards',
      });
    }
  });

  it('is not there when the bundle lists no index.html acs-17.6', () => {
    expect(boundTo(visit(RETURN_PATH)).kind).toBe('page');
    const files = FACE.files.filter((file) => file !== 'index.html');
    expect(beyondTo(visit(RETURN_PATH), { ...BOUND, files })).toEqual(refusal(404, NO_STORE));
  });

  it.each<{ label: string; change: Partial<Sent> }>([
    { label: 'a final slash', change: { target: `${RETURN_PATH}/` } },
    { label: 'a path below it', change: { target: `${RETURN_PATH}/x` } },
    { label: 'another letter case', change: { target: '/Bind-Return' } },
    { label: 'a POST', change: { method: 'POST' } },
    { label: 'an upgrade', change: { upgrade: true } },
  ])('is not named by $label acs-17.6', ({ change }) => {
    expect(boundTo(visit(RETURN_PATH)).kind).toBe('page');
    expect(boundTo({ ...visit(RETURN_PATH), ...change })).toEqual(refusal(404, NO_STORE));
  });

  it.each<{ label: string; status: number; header: Header }>([
    { label: 'a body length', status: 400, header: ['Content-Length', '5'] },
    { label: 'a Transfer-Encoding', status: 400, header: ['Transfer-Encoding', 'chunked'] },
    { label: 'an Authorization', status: 401, header: ['Authorization', `Bearer ${GOOD}`] },
  ])('refuses $label with $status acs-17.6', ({ status, header }) => {
    expect(boundTo(plus(visit(RETURN_PATH), ['Content-Length', '0'])).kind).toBe('page');
    expect(boundTo(plus(visit(RETURN_PATH), header))).toEqual(refusal(status, NO_STORE));
  });

  it('is refused for a Host that is not one of the names acs-17.6', () => {
    expect(boundTo(visit(RETURN_PATH)).kind).toBe('page');
    expect(boundTo(visit(RETURN_PATH, 'rebind.evil:40124'))).toEqual(refusal(403, NO_STORE));
  });

  it('is not there on loopback acs-17.6', () => {
    const local = visit(RETURN_PATH, HOST[1]);
    expect(beyondTo(local, { ...BOUND, names: [HOST[1]] }).kind).toBe('page');
    expect(answerTo(local)).toEqual(refusal(404));
    expect(answerTo(plus(local, ORIGIN))).toEqual(refusal(404));
  });
});

describe('gateAnswer beyond loopback, what an account service leaves as it is', () => {
  it.each<{ label: string; kind: GateAnswer['kind']; sent: Sent }>([
    { label: 'the ping', kind: 'forward', sent: at(PING) },
    { label: 'the preflight', kind: 'preflight', sent: at(PREFLIGHT) },
    { label: 'the token exchange', kind: 'forward', sent: at(EXCHANGE) },
    { label: 'the subscribe upgrade', kind: 'forward', sent: at(SUBSCRIBE) },
    { label: 'the door', kind: 'door', sent: DOOR },
    { label: 'an unknown target', kind: 'refuse', sent: visit('/missing.js') },
    { label: 'a foreign Host', kind: 'refuse', sent: visit('/', 'rebind.evil') },
  ])('answers $label the same acs-17.6', ({ kind, sent }) => {
    const face = { ...DOOR_FACE, accountService: SERVICE };
    expect(headersServed(beyondTo(visit('/'), face))).toHaveProperty('Referrer-Policy');
    const answer = beyondTo(sent, face);
    expect(answer.kind).toBe(kind);
    expect(answer).toEqual(doorTo(sent));
    expect(answer).not.toHaveProperty('headers.Referrer-Policy');
    expect(answer).not.toHaveProperty('responseHeaders.Referrer-Policy');
  });

  it.each([
    '/',
    '/assets/app.js',
    '/shell-config.js',
  ])('sends %s as before when the build names none acs-17.6', (target) => {
    const type = target === '/' ? HTML_TYPE : SCRIPT_TYPE;
    expect(headersServed(boundTo(visit(target)))).toEqual(boundHeaders(NAME, type));
    expect(headersServed(beyondTo(visit(target)))).toEqual(servedHeaders(NAME, type));
  });
});

describe('listenBeyond, with an account service', () => {
  /** A listener whose page signs a browser in at SERVICE. */
  async function openBound(host: Endpoint): Promise<{ gate: OpenGate; port: number }> {
    const gate = await openGate(host);
    const options = await beyondOptions();
    await gate.listenBeyond({ ...options, accountService: SERVICE });
    return { gate, port: options.port };
  }

  it('serves the bytes of index.html at /bind-return with the two policies acs-17.6', async () => {
    const host = await standInHost();
    const { port } = await openBound(host.endpoint);
    const reply = await askTls(port, RETURN_PATH);
    expect(reply.status).toBe(200);
    expect(reply.body).toBe(INDEX_HTML);
    expect(valuesOf(reply.headers, 'location')).toEqual([]);
    expect(valuesOf(reply.headers, 'content-security-policy')).toEqual([
      browser_page_policy(`wss://127.0.0.1:${port}`, SERVICE),
    ]);
    expect(valuesOf(reply.headers, 'referrer-policy')).toEqual([referrer_policy(SERVICE)]);
    expect(host.requests).toEqual([]);
  });

  it('leaves the loopback listener as it was acs-17.6', async () => {
    const host = await standInHost();
    const { gate, port } = await openBound(host.endpoint);
    expect((await askTls(port, RETURN_PATH)).status).toBe(200);
    const replies = [
      await ask(gate.port, 'GET', RETURN_PATH),
      await ask(gate.port, 'GET', '/'),
      await ask(gate.port, 'GET', '/v1/ping'),
    ];
    expect(replies.map(({ status }) => status)).toEqual([404, 404, 200]);
    expect(replies.flatMap(({ headers }) => valuesOf(headers, 'referrer-policy'))).toEqual([]);
  });

  /** The rules' reason for refusing `issuer`. */
  function reasonFor(issuer: string): string {
    try {
      account_service_origin(issuer);
    } catch (error) {
      return (error as Error).message;
    }
    throw new Error('expected the account service to be refused');
  }

  it.each([
    'http://example.com',
    'https://a.example/path',
  ])('rejects %s with the reason and opens nothing acs-17.6', async (accountService) => {
    const host = await standInHost();
    const gate = await openGate(host.endpoint);
    const good = await beyondOptions();
    await expect(gate.listenBeyond({ ...good, accountService })).rejects.toThrow(
      reasonFor(accountService),
    );
    await expectNoListener(good.port);
    await gate.listenBeyond({ ...good, accountService: SERVICE });
    expect((await askTls(good.port, RETURN_PATH)).status).toBe(200);
  });
});
