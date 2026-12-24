// The host gate: which tokens and requests it lets through to the bundled host, and what it does
// with them on real loopback sockets.
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import * as http from 'node:http';
import * as net from 'node:net';
import type { Duplex } from 'node:stream';
import fc from 'fast-check';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  type Endpoint,
  type GateAnswer,
  type GateOptions,
  type GateWorld,
  gateAnswer,
  HOST_ISSUER,
  startGate,
  TOKEN_MAX_BYTES,
  tokenRefusal,
} from './hostGate';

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
  server.on('connection', (socket: net.Socket) => {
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
    received: () => Buffer.concat(bytes),
  };
}

interface OpenGate {
  readonly port: number;
  close(): Promise<void>;
}

async function openGate(host: Endpoint, options: Partial<GateOptions> = {}): Promise<OpenGate> {
  const port = options.port ?? (await freePort());
  const gate = await startGate({ origin: APP_ORIGIN, db: DB, host, ...options, port });
  let closing: Promise<void> | undefined;
  const close = (): Promise<void> => {
    closing ??= gate.close();
    return closing;
  };
  cleanups.push(close);
  return { port, close };
}

interface Reply {
  readonly status: number;
  readonly headers: readonly Header[];
  readonly body: string;
}

/** One whole plain request to the gate on its own connection. */
function ask(
  port: number,
  method: string,
  path: string,
  headers: http.OutgoingHttpHeaders = {},
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const request = http.request(
      {
        host: '127.0.0.1',
        port,
        method,
        path,
        agent: false,
        headers: { Host: `127.0.0.1:${port}`, Origin: APP_ORIGIN, ...headers },
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => {
          chunks.push(chunk);
        });
        response.on('error', reject);
        response.on('end', () => {
          resolve({
            status: response.statusCode ?? 0,
            headers: pairs(response.rawHeaders),
            body: Buffer.concat(chunks).toString(),
          });
        });
      },
    );
    request.on('error', reject);
    request.end();
  });
}

interface RawClient {
  readonly socket: net.Socket;
  text(): string;
  /** The bytes after the answer's head. */
  body(): Buffer;
  closed(): boolean;
}

async function connect(port: number): Promise<RawClient> {
  const socket = net.connect({ host: '127.0.0.1', port });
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
  await once(socket, 'connect');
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

async function upgraded(port: number): Promise<RawClient> {
  const client = await connect(port);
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

  /** Only timeouts are faked, so sockets stay real. `soon` advances a fake clock: do not use it. */
  function fakeTimeouts(): void {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    cleanups.push(() => {
      vi.useRealTimers();
    });
  }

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
