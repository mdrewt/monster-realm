// A world's certificate for a domain name: what is refused before an authority is asked, one order
// against a scripted authority, the certifier that keeps the certificate current, and the real
// transport and answerer, over sockets of loopback. No test here reaches beyond loopback or waits
// on a real timer; only the transport's read the wall clock, for the dates of a certificate.
import { execFileSync, spawnSync } from 'node:child_process';
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign,
  verify,
  X509Certificate,
} from 'node:crypto';
import { once } from 'node:events';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from 'node:http';
import * as https from 'node:https';
import { type AddressInfo, connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Duplex } from 'node:stream';
import { getCACertificates, setDefaultCACertificates } from 'node:tls';
import fc from 'fast-check';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  type AcmeAnswer,
  type AcmeAsk,
  type AcmeDeps,
  AcmeError,
  ADDRESS_LIFE_MAX_MS,
  addressRefusal,
  type CertifierHooks,
  type CertifyRequest,
  type ChallengeRequest,
  certificateRefusal,
  challengeAnswer,
  createCertifier,
  domainRefusal,
  type Identifier,
  ISSUED_WAIT_MAX_MS,
  type Issued,
  NOT_AN_ADDRESS,
  NOT_PUBLIC,
  nodeAcmeDeps,
  ORDER_LIMIT_MS,
  type OrderRequest,
  order,
  POLL_MAX_MS,
  RETRY_FIRST_MS,
  RETRY_LIFE_SHARE,
  RETRY_MAX_MS,
  WAKE_MAX_MS,
  WAKE_MIN_MS,
} from './acme';
import { WorldRefusal } from './host';
import { ensureWorldCert } from './worldCert';
import { nodeTokenDeps, nodeWorldFiles, type TokenDeps, type WorldFiles } from './worlds';

const POSIX = process.platform !== 'win32';
const posixIt = it.skipIf(!POSIX);

const TOKENS: TokenDeps = POSIX
  ? {
      platform: process.platform,
      run: () => {
        throw new Error('no command is needed here');
      },
    }
  : nodeTokenDeps();

const NAME = 'play.example.org';
const OTHER_NAME = 'other.example.org';
const IDENTIFIER: Identifier = { type: 'dns', value: NAME };
/** The address a world is certified for, and one it is not. Nothing here connects to either. */
const PUBLIC = '8.8.8.8';
const OTHER_PUBLIC = '8.8.4.4';
const IP_IDENTIFIER: Identifier = { type: 'ip', value: PUBLIC };

const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function temporaryDirectory(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'mr-acme-')));
  cleanups.push(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

const newKey = (): string =>
  generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
    .privateKey.export({ type: 'pkcs8', format: 'pem' })
    .toString();

const spkiPemOf = (keyPem: string): string =>
  createPublicKey(keyPem).export({ type: 'spki', format: 'pem' }).toString();

/** The lines of a PEM text; its last may be a few characters that any words hold. */
const keyLines = (pem: string): string[] =>
  pem.split('\n').filter((line) => line.length >= 8 && !line.startsWith('-----'));

/** `text` holds no line of the PEM text `pem`. */
function expectNoKey(text: string, pem: string): void {
  const lines = keyLines(pem);
  expect(lines.length).toBeGreaterThan(0);
  expect(lines.filter((line) => text.includes(line))).toEqual([]);
}

const nextTurn = (): Promise<void> =>
  new Promise((resolve) => {
    setImmediate(resolve);
  });

const eventually = (check: () => void): Promise<void> =>
  vi.waitFor(check, { interval: 1, timeout: 4_000 });

// --- a certificate with the dates a test needs ----------------------------------------------

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** The life of the certificate `mint` makes unless told otherwise, and when it is due. */
const FROM = Date.UTC(2026, 11, 1);
const DUE = FROM + 20 * DAY;
const END = FROM + 30 * DAY;

function tlv(tag: number, ...parts: readonly Uint8Array[]): Buffer {
  const body = Buffer.concat(parts);
  const { length } = body;
  const size =
    length < 0x80 ? [length] : length < 0x100 ? [0x81, length] : [0x82, length >> 8, length & 0xff];
  return Buffer.concat([Buffer.from([tag, ...size]), body]);
}
const sequence = (...parts: readonly Uint8Array[]): Buffer => tlv(0x30, ...parts);
const oid = (hex: string): Buffer => tlv(0x06, Buffer.from(hex, 'hex'));
const ECDSA_SHA256 = sequence(oid('2a8648ce3d040302'));
const named = (commonName: string): Buffer =>
  sequence(tlv(0x31, sequence(oid('550403'), tlv(0x0c, Buffer.from(commonName)))));

/** The entries of a subjectAltName: a dNSName, and an iPAddress of an IPv4 address. */
const dnsEntry = (name: string): Buffer => tlv(0x82, Buffer.from(name, 'ascii'));
const ipEntry = (address: string): Buffer => tlv(0x87, Buffer.from(address.split('.').map(Number)));

/** A date as DER's UTCTime: YYMMDDHHMMSSZ, or the text given, whether or not it is a date. */
const utcTime = (at: number | string): Buffer => {
  const text =
    typeof at === 'string'
      ? at
      : `${new Date(at).toISOString().replace(/[-:T]/g, '').slice(2, 14)}Z`;
  return tlv(0x17, Buffer.from(text, 'ascii'));
};

interface Minted {
  readonly name?: string;
  readonly from?: number;
  readonly to?: number;
  /** The text of a date as it is written, instead of `from` or `to`. */
  readonly fromText?: string;
  readonly toText?: string;
  /** The entries of the subjectAltName instead of `name`; with none there is no such extension. */
  readonly altNames?: readonly Buffer[];
  readonly commonName?: string;
}

/** A self-signed certificate over `keyPem`, for one DNS name unless told otherwise, valid from
 *  `from` to `to`. openssl's `-days` gives neither a chosen first second nor a life of hours. */
function mint(
  keyPem: string,
  {
    name = NAME,
    from = FROM,
    to = END,
    fromText,
    toText,
    altNames = [dnsEntry(name)],
    commonName = 'test',
  }: Minted = {},
): string {
  const key = createPrivateKey(keyPem);
  const serial = randomBytes(16);
  serial[0] = (serial[0] & 0x7f) | 0x01;
  const altName = sequence(oid('551d11'), tlv(0x04, sequence(...altNames)));
  const body = sequence(
    tlv(0xa0, tlv(0x02, Buffer.from([2]))),
    tlv(0x02, serial),
    ECDSA_SHA256,
    named(commonName),
    sequence(utcTime(fromText ?? from), utcTime(toText ?? to)),
    named(commonName),
    createPublicKey(key).export({ type: 'spki', format: 'der' }),
    ...(altNames.length === 0 ? [] : [tlv(0xa3, sequence(altName))]),
  );
  const signature = tlv(0x03, Buffer.from([0]), sign('sha256', body, key));
  const text = sequence(body, ECDSA_SHA256, signature).toString('base64');
  const lines = text.match(/.{1,64}/g) ?? [];
  return `-----BEGIN CERTIFICATE-----\n${lines.join('\n')}\n-----END CERTIFICATE-----\n`;
}

/** The life of a `shortlived` certificate, and when the one valid from `FROM` is due and ends. */
const ADDRESS_LIFE = 160 * HOUR;
const ADDRESS_DUE = FROM + 106 * HOUR + 40 * MINUTE;
const ADDRESS_END = FROM + ADDRESS_LIFE;

/** A certificate over `keyPem` for the public address, of 160 hours unless told otherwise. */
const mintAddress = (keyPem: string, over: Minted = {}): string =>
  mint(keyPem, {
    altNames: [ipEntry(PUBLIC)],
    to: (over.from ?? FROM) + ADDRESS_LIFE,
    ...over,
  });

/** The most a kept certificate file may hold and still be read back. */
const KEPT_MAX_BYTES = 65_536;

/** `leaf` followed by further certificates, `bytes` long in all (line ends make up the rest). */
function chainOf(leaf: string, bytes: number): string {
  const further = mint(newKey(), { name: OTHER_NAME });
  const count = Math.floor((bytes - leaf.length) / further.length);
  return `${leaf}${further.repeat(count)}`.padEnd(bytes, '\n');
}

// --------------------------------------------------------------------------------------------

describe('domainRefusal', () => {
  /** A name of `last` characters more than three labels of 63 and their dots. */
  const long = (last: number): string =>
    `${'a'.repeat(63)}.${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(last)}`;

  it.each([
    NAME,
    'example.org',
    'a.b',
    'a.b.c.d.e',
    '123.example.org',
    'my-world.example.org',
    'xn--bcher-kva.example',
    'example.a1',
    'example.1a',
    `${'a'.repeat(63)}.org`,
  ])('[lpw-48.1] accepts %s', (name) => {
    expect(domainRefusal(name)).toBeUndefined();
  });

  it('[lpw-48.1] accepts a name of 253 characters and refuses one of 254', () => {
    expect(long(61)).toHaveLength(253);
    expect(domainRefusal(long(61))).toBeUndefined();
    expect(domainRefusal(long(62))).toMatch(/^--domain takes a domain name/);
  });

  it.each([
    { label: 'an upper-case letter', name: 'Play.example.org' },
    { label: 'a single label', name: 'localhost' },
    { label: 'an IPv4 address', name: '192.168.1.20' },
    { label: 'an IPv6 address', name: '2001:db8::1' },
    { label: 'an IPv6 address in brackets', name: '[2001:db8::1]' },
    { label: 'a trailing dot', name: 'play.example.org.' },
    { label: 'a wildcard', name: '*.example.org' },
    { label: 'a port', name: 'play.example.org:443' },
    { label: 'a scheme', name: 'https://play.example.org' },
    { label: 'a path', name: 'play.example.org/world' },
    { label: 'an empty label', name: 'play..example.org' },
    { label: 'an empty first label', name: '.example.org' },
    { label: 'a hyphen at the start of a label', name: '-play.example.org' },
    { label: 'a hyphen at the end of a label', name: 'play-.example.org' },
    { label: 'a hyphen at the end of the last label', name: 'play.example-' },
    { label: 'a label of 64 characters', name: `${'a'.repeat(64)}.org` },
    { label: 'a last label of digits', name: 'example.123' },
    { label: 'an underscore', name: 'my_world.example.org' },
    { label: 'a space', name: 'play example.org' },
    { label: 'a line break at the end', name: 'play.example.org\n' },
    { label: 'nothing', name: '' },
  ])('[lpw-48.1] refuses $label', ({ name }) => {
    expect(domainRefusal(name)).toMatch(/^--domain takes a domain name/);
  });

  it.each([
    { label: 'undefined', value: undefined },
    { label: 'null', value: null },
    { label: 'a number', value: 5.5 },
    { label: 'an object', value: {} },
    { label: 'a list of one name', value: [NAME] },
  ])('[lpw-48.1] refuses $label', ({ value }) => {
    expect(domainRefusal(value as unknown as string)).toMatch(/^--domain takes a domain name/);
  });

  it('[lpw-48.1] never throws, and accepts only lower-case ASCII names', () => {
    const tried = fc.oneof(
      fc.string(),
      fc.anything(),
      fc.stringMatching(/^[a-cX-Z0-2.:*_-]{1,12}$/),
    );
    fc.assert(
      fc.property(tried, (value) => {
        const refusal = domainRefusal(value as string);
        if (refusal !== undefined) return;
        const name = value as string;
        expect(typeof name).toBe('string');
        expect(name).toBe(name.toLowerCase());
        expect(name).toMatch(/^[a-z0-9.-]+$/);
      }),
    );
  });

  it('[lpw-48.1] accepts every name built from good labels', () => {
    const label = fc.stringMatching(/^[a-z0-9]([a-z0-9-]{0,8}[a-z0-9])?$/);
    fc.assert(
      fc.property(fc.array(label, { minLength: 1, maxLength: 5 }), (labels) => {
        expect(domainRefusal([...labels, 'org'].join('.'))).toBeUndefined();
      }),
    );
  });
});

describe('addressRefusal', () => {
  const FULL_WIDTH_EIGHT = String.fromCodePoint(0xff18);

  it.each([
    { label: 'nothing', address: '' },
    { label: 'three numbers', address: '8.8.8' },
    { label: 'five numbers', address: '8.8.8.8.8' },
    { label: 'an empty number', address: '8..8.8' },
    { label: 'a leading zero in the first number', address: '08.8.8.8' },
    { label: 'a leading zero in the last number', address: '8.8.8.08' },
    { label: 'a number of two zeros', address: '8.8.8.00' },
    { label: 'a number over 255', address: '8.8.8.256' },
    { label: 'a number of four digits', address: '8.8.8.1000' },
    { label: 'a hexadecimal number', address: '0x8.8.8.8' },
    { label: 'a signed number', address: '8.8.8.+8' },
    { label: 'a short form', address: '8.8.2056' },
    { label: 'one number', address: '134744072' },
    { label: 'a trailing dot', address: '8.8.8.8.' },
    { label: 'a leading dot', address: '.8.8.8.8' },
    { label: 'a space before', address: ' 8.8.8.8' },
    { label: 'a space after', address: '8.8.8.8 ' },
    { label: 'a line break at the end', address: '8.8.8.8\n' },
    { label: 'a port', address: '8.8.8.8:443' },
    { label: 'brackets', address: '[8.8.8.8]' },
    { label: 'a prefix length', address: '8.8.8.8/32' },
    { label: 'a full-width digit', address: `${FULL_WIDTH_EIGHT}.8.8.8` },
    { label: 'the IPv6 loopback address', address: '::1' },
    { label: 'an IPv6 address', address: '2606:4700:4700::1111' },
    { label: 'an IPv6 address in brackets', address: '[2606:4700:4700::1111]' },
    { label: 'an IPv4-mapped IPv6 address', address: '::ffff:8.8.8.8' },
    { label: 'an IPv4-compatible IPv6 address', address: '::8.8.8.8' },
    { label: 'a NAT64 address', address: '64:ff9b::808:808' },
    { label: 'an IPv6 address with a zone', address: 'fe80::1%eth0' },
    { label: 'a domain name', address: NAME },
  ])('[lpw-49.3] refuses $label as no address', ({ address }) => {
    expect(addressRefusal(address)).toBe(NOT_AN_ADDRESS);
  });

  it.each([
    { label: 'undefined', value: undefined },
    { label: 'null', value: null },
    { label: 'a number', value: 134_744_072 },
    { label: 'an object', value: {} },
    { label: 'an object with no prototype', value: Object.create(null) as object },
    { label: 'a list of one address', value: [PUBLIC] },
  ])('[lpw-49.3] refuses $label as no address, and does not throw', ({ value }) => {
    expect(addressRefusal(value as unknown as string)).toBe(NOT_AN_ADDRESS);
  });

  // The first and last address of each block. 224.0.0.0/4 and 240.0.0.0/4 touch.
  it.each([
    { block: '0.0.0.0/8', first: '0.0.0.0', last: '0.255.255.255' },
    { block: '10.0.0.0/8', first: '10.0.0.0', last: '10.255.255.255' },
    { block: '100.64.0.0/10', first: '100.64.0.0', last: '100.127.255.255' },
    { block: '127.0.0.0/8', first: '127.0.0.0', last: '127.255.255.255' },
    { block: '169.254.0.0/16', first: '169.254.0.0', last: '169.254.255.255' },
    { block: '172.16.0.0/12', first: '172.16.0.0', last: '172.31.255.255' },
    { block: '192.0.0.0/24', first: '192.0.0.0', last: '192.0.0.255' },
    { block: '192.0.2.0/24', first: '192.0.2.0', last: '192.0.2.255' },
    { block: '192.31.196.0/24', first: '192.31.196.0', last: '192.31.196.255' },
    { block: '192.52.193.0/24', first: '192.52.193.0', last: '192.52.193.255' },
    { block: '192.88.99.0/24', first: '192.88.99.0', last: '192.88.99.255' },
    { block: '192.168.0.0/16', first: '192.168.0.0', last: '192.168.255.255' },
    { block: '192.175.48.0/24', first: '192.175.48.0', last: '192.175.48.255' },
    { block: '198.18.0.0/15', first: '198.18.0.0', last: '198.19.255.255' },
    { block: '198.51.100.0/24', first: '198.51.100.0', last: '198.51.100.255' },
    { block: '203.0.113.0/24', first: '203.0.113.0', last: '203.0.113.255' },
    { block: '224.0.0.0/4', first: '224.0.0.0', last: '239.255.255.255' },
    { block: '240.0.0.0/4', first: '240.0.0.0', last: '255.255.255.255' },
  ])('[lpw-49.3] refuses the first and the last address of $block', ({ first, last }) => {
    expect(addressRefusal(first)).toBe(NOT_PUBLIC);
    expect(addressRefusal(last)).toBe(NOT_PUBLIC);
  });

  it.each([
    { block: '0.0.0.0/8', outside: ['1.0.0.0'] },
    { block: '10.0.0.0/8', outside: ['9.255.255.255', '11.0.0.0'] },
    { block: '100.64.0.0/10', outside: ['100.63.255.255', '100.128.0.0'] },
    { block: '127.0.0.0/8', outside: ['126.255.255.255', '128.0.0.0'] },
    { block: '169.254.0.0/16', outside: ['169.253.255.255', '169.255.0.0'] },
    { block: '172.16.0.0/12', outside: ['172.15.255.255', '172.32.0.0'] },
    { block: '192.0.0.0/24', outside: ['191.255.255.255', '192.0.1.0'] },
    { block: '192.0.2.0/24', outside: ['192.0.1.255', '192.0.3.0'] },
    { block: '192.31.196.0/24', outside: ['192.31.195.255', '192.31.197.0'] },
    { block: '192.52.193.0/24', outside: ['192.52.192.255', '192.52.194.0'] },
    { block: '192.88.99.0/24', outside: ['192.88.98.255', '192.88.100.0'] },
    { block: '192.168.0.0/16', outside: ['192.167.255.255', '192.169.0.0'] },
    { block: '192.175.48.0/24', outside: ['192.175.47.255', '192.175.49.0'] },
    { block: '198.18.0.0/15', outside: ['198.17.255.255', '198.20.0.0'] },
    { block: '198.51.100.0/24', outside: ['198.51.99.255', '198.51.101.0'] },
    { block: '203.0.113.0/24', outside: ['203.0.112.255', '203.0.114.0'] },
    { block: '224.0.0.0/4', outside: ['223.255.255.255'] },
  ])('[lpw-49.3] accepts the addresses beside $block', ({ outside }) => {
    expect(outside.filter((address) => addressRefusal(address) !== undefined)).toEqual([]);
  });

  it.each([
    PUBLIC,
    OTHER_PUBLIC,
    '1.1.1.1',
    '8.0.0.8',
    '128.0.0.1',
    '200.100.50.25',
  ])('[lpw-49.3] accepts %s', (address) => {
    expect(addressRefusal(address)).toBeUndefined();
  });

  it('[lpw-49.3] never throws, and accepts only four plain numbers', () => {
    const tried = fc.oneof(fc.string(), fc.anything(), fc.stringMatching(/^[0-9.:x ]{1,15}$/));
    fc.assert(
      fc.property(tried, (value) => {
        if (addressRefusal(value as string) !== undefined) return;
        const parts = (value as string).split('.');
        expect(parts).toHaveLength(4);
        expect(parts.map((part) => String(Number(part)))).toEqual(parts);
        expect(parts.every((part) => Number(part) <= 255)).toBe(true);
      }),
    );
  });
});

describe('challengeAnswer, for an address', () => {
  const PENDING = { name: PUBLIC, token: 'the-Token_1', keyAuthorization: 'the-Token_1.thumb' };
  const target = `/.well-known/acme-challenge/${PENDING.token}`;

  it.each([
    PUBLIC,
    `${PUBLIC}:5002`,
  ])('[lpw-49.1] gives the key authorization to the host %s', (host) => {
    expect(challengeAnswer({ method: 'GET', target, host }, PENDING)).toBe(
      PENDING.keyAuthorization,
    );
  });

  it.each([
    { label: 'another address', host: OTHER_PUBLIC },
    { label: 'the address in brackets', host: `[${PUBLIC}]` },
    { label: 'the address with a trailing dot', host: `${PUBLIC}.` },
    { label: 'no host', host: undefined },
  ])('[lpw-49.1] gives nothing for $label', ({ host }) => {
    expect(challengeAnswer({ method: 'GET', target, host }, PENDING)).toBeUndefined();
  });
});

describe('certificateRefusal, for an address', () => {
  const KEY = newKey();
  const judge = (certPem: string, nowMs = FROM) =>
    certificateRefusal(certPem, { identifier: IP_IDENTIFIER, keyPem: KEY, nowMs });

  it('[lpw-49.2] passes a certificate for the address over the key', () => {
    expect(judge(mintAddress(KEY))).toBeUndefined();
  });

  it('[lpw-49.2] passes a certificate that holds the address beside other names', () => {
    const altNames = [dnsEntry(NAME), ipEntry(OTHER_PUBLIC), ipEntry(PUBLIC)];
    expect(judge(mintAddress(KEY, { altNames }))).toBeUndefined();
  });

  it.each([
    { label: 'another address', altNames: [ipEntry(OTHER_PUBLIC)] },
    { label: 'an address that begins with it', altNames: [ipEntry('8.8.8.80')] },
    {
      label: 'the IPv6 address it maps to',
      altNames: [tlv(0x87, Buffer.from(`${'00'.repeat(10)}ffff08080808`, 'hex'))],
    },
    { label: 'a DNS name that spells it', altNames: [dnsEntry(PUBLIC)] },
    {
      label: 'a DNS name that spells an entry for it',
      altNames: [dnsEntry(`a, IP Address:${PUBLIC}, b`)],
    },
    { label: 'no name but a common name that spells it', altNames: [], commonName: PUBLIC },
  ])('[lpw-49.2] refuses a certificate for $label', ({ altNames, commonName }) => {
    expect(judge(mintAddress(KEY, { altNames, commonName }))).toBe(`it is not for ${PUBLIC}`);
  });

  it('[lpw-49.2] refuses a certificate over another key', () => {
    expect(judge(mintAddress(newKey()))).toBe("it is not for the world's key");
  });

  it('[lpw-49.2] passes a life of exactly 7 days and refuses one a second longer', () => {
    expect(ADDRESS_LIFE_MAX_MS).toBe(7 * DAY);
    expect(judge(mintAddress(KEY, { to: FROM + 7 * DAY }))).toBeUndefined();
    expect(judge(mintAddress(KEY, { to: FROM + 7 * DAY + 1_000 }))).toBe(
      'it lives longer than a certificate for an address may',
    );
  });

  it('[lpw-49.2] passes a certificate until its last moment and refuses it from there', () => {
    const cert = mintAddress(KEY);
    expect(judge(cert, ADDRESS_END - 1)).toBeUndefined();
    expect(judge(cert, ADDRESS_END)).toBe('it has expired');
  });

  // Node's OpenSSL is expected to parse a certificate without reading its dates, so the refusal
  // is of the dates, not `it is not a PEM certificate`.
  it.each([
    { label: 'first', over: { fromText: '261301000000Z' } },
    { label: 'last', over: { toText: '261301000000Z' } },
  ])('[lpw-49.2] refuses a certificate whose $label date is of month 13', ({ over }) => {
    expect(judge(mintAddress(KEY, over))).toBe('its dates cannot be read');
  });

  it('[lpw-49.2] refuses a certificate that begins after it ends', () => {
    const cert = mintAddress(KEY, { from: FROM + 2 * HOUR, to: FROM + HOUR });
    expect(judge(cert)).toBe('its dates cannot be read');
  });

  it('[lpw-49.2] passes a certificate that begins in 7 days and refuses one a second later', () => {
    const begins = FROM + 7 * DAY;
    expect(judge(mintAddress(KEY, { from: begins }))).toBeUndefined();
    expect(judge(mintAddress(KEY, { from: begins + 1_000 }))).toBe(
      'it begins too far ahead for a certificate for an address',
    );
  });

  it('[lpw-49.2] holds no certificate for a domain to the life or beginning of one', () => {
    const cert = mint(KEY, { from: FROM + 30 * DAY, to: FROM + 120 * DAY });
    const expected = { identifier: IDENTIFIER, keyPem: KEY, nowMs: FROM };
    expect(certificateRefusal(cert, expected)).toBeUndefined();
  });

  it.each([
    { value: 'a.example.org', altNames: [ipEntry(PUBLIC)] },
    { value: '::1', altNames: [tlv(0x87, Buffer.from(`${'00'.repeat(15)}01`, 'hex'))] },
  ])('[lpw-49.2] refuses, and does not throw, for the address $value', ({ value, altNames }) => {
    const expected = { identifier: { type: 'ip', value }, keyPem: KEY, nowMs: FROM } as const;
    expect(certificateRefusal(mintAddress(KEY, { altNames }), expected)).toBe(
      `it is not for ${value}`,
    );
  });
});

describe('challengeAnswer', () => {
  const PENDING = { name: NAME, token: 'the-Token_1', keyAuthorization: 'the-Token_1.thumb' };
  const ASKED: ChallengeRequest = {
    method: 'GET',
    target: `/.well-known/acme-challenge/${PENDING.token}`,
    host: NAME,
  };

  it.each([
    { label: 'as named', host: NAME },
    { label: 'with a port', host: `${NAME}:80` },
    { label: 'in upper case', host: NAME.toUpperCase() },
    { label: 'in upper case with a port', host: `${NAME.toUpperCase()}:5002` },
  ])('[lpw-48.1] gives the key authorization to the host $label', ({ host }) => {
    expect(challengeAnswer({ ...ASKED, host }, PENDING)).toBe(PENDING.keyAuthorization);
  });

  it.each<{ label: string; request: Partial<ChallengeRequest> }>([
    { label: 'a HEAD', request: { method: 'HEAD' } },
    { label: 'a POST', request: { method: 'POST' } },
    { label: 'the root', request: { target: '/' } },
    { label: 'the path with no token', request: { target: '/.well-known/acme-challenge/' } },
    { label: 'another token', request: { target: '/.well-known/acme-challenge/another' } },
    { label: 'part of the token', request: { target: ASKED.target.slice(0, -1) } },
    { label: 'the token in another case', request: { target: ASKED.target.toLowerCase() } },
    { label: 'a longer token', request: { target: `${ASKED.target}2` } },
    { label: 'a longer path', request: { target: `${ASKED.target}/more` } },
    { label: 'a query', request: { target: `${ASKED.target}?a=1` } },
    { label: 'a path before it', request: { target: `/world${ASKED.target}` } },
    { label: 'another host', request: { host: OTHER_NAME } },
    { label: 'a host that begins with the name', request: { host: `${NAME}.example.net` } },
    { label: 'a host that ends with the name', request: { host: `a.${NAME}` } },
    { label: 'a port that is no number', request: { host: `${NAME}:evil` } },
    { label: 'a colon and no port', request: { host: `${NAME}:` } },
    { label: 'a port of six digits', request: { host: `${NAME}:123456` } },
    { label: 'two ports', request: { host: `${NAME}:80:80` } },
    { label: 'an empty host', request: { host: '' } },
    { label: 'no host', request: { host: undefined } },
  ])('[lpw-48.2] gives nothing for $label', ({ request }) => {
    expect(challengeAnswer({ ...ASKED, ...request }, PENDING)).toBeUndefined();
  });
});

describe('certificateRefusal', () => {
  const KEY = newKey();

  /** A certificate openssl makes over `keyPem`, valid 30 days from now. */
  function opensslCertificate(keyPem: string, altNames?: string, commonName = 'test'): string {
    const dir = temporaryDirectory();
    const [key, cert] = [join(dir, 'key.pem'), join(dir, 'cert.pem')];
    writeFileSync(key, keyPem, { mode: 0o600 });
    execFileSync(
      'openssl',
      [
        ...['req', '-x509', '-new', '-key', key, '-subj', `/CN=${commonName}`, '-days', '30'],
        ...(altNames === undefined ? [] : ['-addext', `subjectAltName=${altNames}`]),
        ...['-out', cert],
      ],
      { stdio: 'pipe' },
    );
    return readFileSync(cert, 'utf8');
  }

  const datesOf = (certPem: string): { from: number; to: number } => {
    const { validFromDate, validToDate } = new X509Certificate(certPem);
    return { from: validFromDate.getTime(), to: validToDate.getTime() };
  };

  /** Judged in its first second unless `nowMs` says otherwise. */
  const judge = (certPem: string, keyPem = KEY, nowMs = datesOf(certPem).from) =>
    certificateRefusal(certPem, { identifier: IDENTIFIER, keyPem, nowMs });

  /** Refused, in words that quote neither file. */
  function expectRefused(refusal: string | undefined, certPem: string, keyPem = KEY): void {
    expect(typeof refusal).toBe('string');
    expect(refusal).not.toBe('');
    expectNoKey(refusal ?? '', keyPem);
    if (certPem.includes('BEGIN CERTIFICATE')) expectNoKey(refusal ?? '', certPem);
  }

  it('[lpw-48.1] passes a certificate for the name over the key', () => {
    expect(judge(opensslCertificate(KEY, `DNS:${NAME}`))).toBeUndefined();
  });

  it('[lpw-48.1] passes a certificate that holds the name beside another', () => {
    expect(judge(opensslCertificate(KEY, `DNS:${OTHER_NAME},DNS:${NAME}`))).toBeUndefined();
  });

  it('[lpw-48.1] refuses a certificate over another key', () => {
    const cert = opensslCertificate(newKey(), `DNS:${NAME}`);
    expectRefused(judge(cert), cert);
  });

  it.each([
    { label: 'another name', altNames: `DNS:${OTHER_NAME}` },
    { label: 'a wildcard that covers the name', altNames: 'DNS:*.example.org' },
    { label: 'the parent of the name', altNames: 'DNS:example.org' },
    { label: 'a name below the name', altNames: `DNS:a.${NAME}` },
    { label: 'the name as an e-mail host only', altNames: `email:host@${NAME}` },
  ])('[lpw-48.1] refuses a certificate for $label', ({ altNames }) => {
    const cert = opensslCertificate(KEY, altNames);
    expectRefused(judge(cert), cert);
  });

  it('[lpw-48.1] refuses a certificate with the name as its common name alone', () => {
    const cert = opensslCertificate(KEY, undefined, NAME);
    expectRefused(judge(cert), cert);
  });

  it('[lpw-48.1] passes a certificate until its last moment and refuses it from there', () => {
    const cert = opensslCertificate(KEY, `DNS:${NAME}`);
    const { to } = datesOf(cert);
    expect(judge(cert, KEY, to - 1)).toBeUndefined();
    expectRefused(judge(cert, KEY, to), cert);
    expectRefused(judge(cert, KEY, to + DAY), cert);
  });

  it('[lpw-48.1] passes a certificate that is not valid yet', () => {
    const cert = opensslCertificate(KEY, `DNS:${NAME}`);
    expect(judge(cert, KEY, datesOf(cert).from - DAY)).toBeUndefined();
  });

  it('[lpw-48.1] judges a chain by its first certificate', () => {
    const leaf = opensslCertificate(KEY, `DNS:${NAME}`);
    const issuer = opensslCertificate(newKey(), `DNS:${OTHER_NAME}`);
    expect(judge(`${leaf}${issuer}`)).toBeUndefined();
    expectRefused(judge(`${issuer}${leaf}`), `${issuer}${leaf}`);
  });

  it('[lpw-48.1] refuses a chain no TLS server can be made from', () => {
    const leaf = opensslCertificate(KEY, `DNS:${NAME}`);
    const none = '-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n';
    expectRefused(judge(`${leaf}${none}`), leaf);
  });

  it('[lpw-48.1] passes a chain of 65 536 bytes', () => {
    const chain = chainOf(mint(KEY), KEPT_MAX_BYTES);
    expect(Buffer.byteLength(chain)).toBe(KEPT_MAX_BYTES);
    expect(judge(chain)).toBeUndefined();
  });

  it('[lpw-48.2] refuses a chain of one byte more as too large', () => {
    const chain = chainOf(mint(KEY), KEPT_MAX_BYTES + 1);
    expectRefused(judge(chain), chain);
    expect(judge(chain)).toContain('too large');
  });

  it('[lpw-48.2] counts the bytes of a chain, not its characters', () => {
    const accents = String.fromCharCode(0xe9).repeat(KEPT_MAX_BYTES / 2);
    expect(judge(`${mint(KEY)}${accents}\n`)).toContain('too large');
  });

  it.each([
    { label: 'nothing', text: '' },
    { label: 'words', text: 'not a certificate' },
    { label: 'the key', text: KEY },
  ])('[lpw-48.1] refuses $label', ({ text }) => {
    expectRefused(judge(text, KEY, FROM), text);
  });

  it('[lpw-48.1] refuses, and does not throw, when the key is none', () => {
    const cert = opensslCertificate(KEY, `DNS:${NAME}`);
    expectRefused(judge(cert, 'not a key'), cert);
  });

  /** The text of one name that spells an entry for the domain. */
  const SPELLED = `a, DNS:${NAME}, b`;

  it.each([
    { label: 'a DNS name', entry: dnsEntry(SPELLED) },
    { label: 'an e-mail address', entry: tlv(0x81, Buffer.from(SPELLED, 'ascii')) },
    { label: 'a URI', entry: tlv(0x86, Buffer.from(SPELLED, 'ascii')) },
  ])('[rb-194.3] refuses $label whose text spells an entry for the name', ({ entry }) => {
    expect(judge(mint(KEY, { altNames: [entry] }))).toBe(`it is not for ${NAME}`);
  });

  it('[rb-194.3] passes the name itself beside an entry whose text spells it', () => {
    const altNames = [dnsEntry(SPELLED), dnsEntry(NAME)];
    expect(judge(mint(KEY, { altNames }))).toBeUndefined();
  });

  it('[rb-194.3] passes the name in capitals', () => {
    expect(judge(mint(KEY, { name: NAME.toUpperCase() }))).toBeUndefined();
  });

  // At FROM none of these has expired; at END the expiry rule applies as well.
  it.each([
    { label: 'whose first date is of month 13', over: { fromText: '261301000000Z' } },
    { label: 'whose last date is of month 13', over: { toText: '261301000000Z' } },
    { label: 'that ends before it begins', over: { from: FROM + 2 * HOUR, to: FROM + HOUR } },
  ])('[rb-194.3] refuses the dates of a certificate $label', ({ over }) => {
    const cert = mint(KEY, over);
    expect(judge(cert, KEY, FROM)).toBe('its dates cannot be read');
    expect(judge(cert, KEY, END)).toBe('its dates cannot be read');
  });

  it('[rb-194.3] passes a certificate that ends the moment it begins', () => {
    const cert = mint(KEY, { from: FROM + HOUR, to: FROM + HOUR });
    expect(judge(cert, KEY, FROM)).toBeUndefined();
  });
});

// --- one order ------------------------------------------------------------------------------

const ACCOUNT_KEY = newKey();
const WORLD_KEY = newKey();
const CHALLENGE = 'evaGxfADs6pSRb2LAv9IZf17Dt3juxGJ-PCt92wr-oA';
const ADDRESS = '127.44.0.9';
const PORT = 5002;
const TERMS = 'https://ca.test/terms/v3';
/** Not a certificate: `order` hands on what it was sent, unchecked. */
const CHAIN = 'the chain,\r\n\n  exactly as sent \n\n';

const PATHS = {
  directory: '/directory',
  nonce: '/new-nonce',
  account: '/new-account',
  order: '/new-order',
  authorization: '/authorization/1',
  challenge: '/challenge/1',
  finalize: '/finalize/1',
  poll: '/order/1',
  certificate: '/certificate/1',
} as const;
type Step = keyof typeof PATHS;
const STEPS = Object.keys(PATHS) as Step[];

const at = (path: string): string => `https://ca.test${path}`;
const ACCOUNT_URL = at('/account/7');

/** A script's change to an answer; what it leaves out is the usual answer's. */
interface Reply {
  readonly status?: number;
  readonly headers?: Readonly<Record<string, string | undefined>>;
  readonly json?: unknown;
  readonly body?: string;
}
type Script = Partial<
  Record<Step, (look: number, ask: AcmeAsk) => Reply | undefined | Promise<Reply>>
>;

const directoryBody = (over: object = {}): object => ({
  newNonce: at(PATHS.nonce),
  newAccount: at(PATHS.account),
  newOrder: at(PATHS.order),
  meta: { termsOfService: TERMS },
  ...over,
});
const orderBody = (over: object = {}): object => ({
  status: 'pending',
  identifiers: [IDENTIFIER],
  authorizations: [at(PATHS.authorization)],
  finalize: at(PATHS.finalize),
  ...over,
});
const httpChallenge = (over: object = {}): object => ({
  type: 'http-01',
  url: at(PATHS.challenge),
  token: CHALLENGE,
  status: 'pending',
  ...over,
});
const DNS_CHALLENGE = {
  type: 'dns-01',
  url: at('/challenge/dns'),
  token: 'another-token',
  status: 'pending',
};
const authorizationBody = (over: object = {}): object => ({
  status: 'pending',
  identifier: IDENTIFIER,
  challenges: [DNS_CHALLENGE, httpChallenge()],
  ...over,
});
const PROBLEM = 'urn:ietf:params:acme:error:';
const problem = (status: number, type: string, detail = 'the reason'): Reply => ({
  status,
  headers: { 'content-type': 'application/problem+json' },
  json: { type: `${PROBLEM}${type}`, detail, status },
});

interface Jws {
  readonly protected: string;
  readonly payload: string;
  readonly signature: string;
}
const jwsOf = (ask: AcmeAsk): Jws => JSON.parse(ask.body ?? '') as Jws;
const decoded = (part: string): Record<string, unknown> =>
  JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as Record<string, unknown>;
const headerOf = (ask: AcmeAsk, name: string): string | undefined =>
  Object.entries(ask.headers).find(([key]) => key.toLowerCase() === name)?.[1];

interface OrderRigOptions {
  readonly request?: Partial<OrderRequest>;
  readonly listen?: () => Promise<void>;
  /** Leave every wait unfinished. */
  readonly holdWaits?: boolean;
}

/** An authority that plays the protocol as `script` changes it, and what an order did to it. */
function orderRig(script: Script = {}, options: OrderRigOptions = {}) {
  const asks: AcmeAsk[] = [];
  const nonces: string[] = [];
  /** Requests, waits and the answerer's life, in the order they happened. */
  const timeline: string[] = [];
  const answers: ((request: ChallengeRequest) => string | undefined)[] = [];
  const looks = new Map<Step, number>();
  let open = 0;

  const usual = (step: Step): Reply => {
    switch (step) {
      case 'directory':
        return { json: directoryBody() };
      case 'nonce':
        return { body: '' };
      case 'account':
        return { status: 201, headers: { location: ACCOUNT_URL }, json: { status: 'valid' } };
      case 'order':
        return { status: 201, headers: { location: at(PATHS.poll) }, json: orderBody() };
      case 'authorization': {
        const status = looks.has('challenge') ? 'valid' : 'pending';
        return { json: authorizationBody({ status }) };
      }
      case 'challenge':
        return { json: httpChallenge({ status: 'processing' }) };
      case 'finalize':
        return { json: orderBody({ status: 'processing' }) };
      case 'poll':
        return { json: orderBody({ status: 'valid', certificate: at(PATHS.certificate) }) };
      case 'certificate':
        return { body: CHAIN };
    }
  };

  const deps: AcmeDeps = {
    request: async (ask): Promise<AcmeAnswer> => {
      asks.push(ask);
      const { pathname } = new URL(ask.url);
      timeline.push(`${ask.method} ${pathname}`);
      if (asks.length > 60) throw new Error('the order never ends (test)');
      const step = STEPS.find((candidate) => ask.url === at(PATHS[candidate]));
      if (step === undefined) throw new Error(`no such address (test): ${ask.url}`);
      const look = (looks.get(step) ?? 0) + 1;
      looks.set(step, look);
      const plain = usual(step);
      const reply = (await script[step]?.(look, ask)) ?? {};
      const nonce = `nonce-${asks.length}`;
      nonces.push(nonce);
      const content = reply.body === undefined && reply.json === undefined ? plain : reply;
      return {
        status: reply.status ?? plain.status ?? 200,
        headers: { 'replay-nonce': nonce, ...plain.headers, ...reply.headers },
        body: content.body ?? JSON.stringify(content.json),
      };
    },
    listen: async (address, port, answer) => {
      await options.listen?.();
      open += 1;
      answers.push(answer);
      timeline.push(`listen ${address}:${port}`);
      return {
        close: async () => {
          await nextTurn();
          open -= 1;
          timeline.push('close');
        },
      };
    },
    timer: (ms, run) => {
      let live = true;
      timeline.push(`wait ${ms}`);
      if (options.holdWaits !== true) {
        setImmediate(() => {
          if (live) run();
        });
      }
      return () => {
        live = false;
      };
    },
  };
  const request: OrderRequest = {
    directory: at(PATHS.directory),
    identifier: IDENTIFIER,
    accountKeyPem: ACCOUNT_KEY,
    keyPem: WORLD_KEY,
    address: ADDRESS,
    port: PORT,
    signal: new AbortController().signal,
    ...options.request,
  };

  const place = (): Promise<Issued> => order(deps, request);
  const to = (step: Step): AcmeAsk[] => asks.filter(({ url }) => url === at(PATHS[step]));

  /** The error the order rejects with: every answerer closed by then, and nothing of a key, a
   *  signature or a request's body in its one line. */
  const failed = async (work: Promise<Issued> = place()): Promise<AcmeError> => {
    const error: unknown = await work.then(
      () => undefined,
      (reason: unknown) => reason,
    );
    expect(error).toBeInstanceOf(AcmeError);
    expect(open).toBe(0);
    const { message } = error as AcmeError;
    expect(message).toMatch(/^[\x20-\x7e]+$/);
    expectNoKey(message, ACCOUNT_KEY);
    expectNoKey(message, WORLD_KEY);
    const signed = asks.filter(({ method }) => method === 'POST').map(jwsOf);
    const sent = signed.flatMap((jws) => [jws.protected, jws.signature]);
    expect(sent.filter((text) => message.includes(text))).toEqual([]);
    return error as AcmeError;
  };

  return {
    asks,
    nonces,
    timeline,
    answers,
    place,
    to,
    failed,
    open: () => open,
    steps: () => timeline.filter((entry) => !entry.startsWith('wait')),
  };
}

describe('order, the requests', () => {
  it('[lpw-48.1] goes through the protocol, answering the challenge while it is open', async () => {
    const { place, steps, open } = orderRig();
    await place();
    expect(steps()).toEqual([
      'GET /directory',
      'HEAD /new-nonce',
      'POST /new-account',
      'POST /new-order',
      'POST /authorization/1',
      `listen ${ADDRESS}:${PORT}`,
      'POST /challenge/1',
      'POST /authorization/1',
      'close',
      'POST /finalize/1',
      'POST /order/1',
      'POST /certificate/1',
    ]);
    expect(open()).toBe(0);
  });

  it('[lpw-48.1] resolves with the certificate exactly as it was sent', async () => {
    expect((await orderRig().place()).certPem).toBe(CHAIN);
  });

  it('[lpw-48.1] names a user agent in every request', async () => {
    const { asks, place } = orderRig();
    await place();
    expect(asks).toHaveLength(10);
    for (const ask of asks) expect(headerOf(ask, 'user-agent')).toMatch(/\S/);
  });

  it('[lpw-48.1] posts JOSE and asks for a PEM chain', async () => {
    const { asks, place, to } = orderRig();
    await place();
    const posts = asks.filter(({ method }) => method === 'POST');
    expect(posts).toHaveLength(8);
    for (const ask of posts) expect(headerOf(ask, 'content-type')).toBe('application/jose+json');
    expect(headerOf(to('certificate')[0], 'accept')).toBe('application/pem-certificate-chain');
  });

  it('[lpw-48.1] signs with the key to register, and by the account from then on', async () => {
    const { asks, nonces, place } = orderRig();
    await place();
    const { crv, kty, x, y } = createPublicKey(ACCOUNT_KEY).export({ format: 'jwk' });
    asks.forEach((ask, index) => {
      if (ask.method !== 'POST') return;
      const signer =
        ask.url === at(PATHS.account) ? { jwk: { crv, kty, x, y } } : { kid: ACCOUNT_URL };
      expect(decoded(jwsOf(ask).protected)).toEqual({
        alg: 'ES256',
        nonce: nonces[index - 1],
        url: ask.url,
        ...signer,
      });
    });
  });

  it("[lpw-48.1] signs every post with the account's key", async () => {
    const { asks, place } = orderRig();
    await place();
    const key = createPublicKey(ACCOUNT_KEY);
    for (const ask of asks.filter(({ method }) => method === 'POST')) {
      const jws = jwsOf(ask);
      expect(Object.keys(jws).sort()).toEqual(['payload', 'protected', 'signature']);
      expect(`${jws.protected}${jws.payload}${jws.signature}`).toMatch(/^[A-Za-z0-9_-]+$/);
      const signature = Buffer.from(jws.signature, 'base64url');
      expect(signature).toHaveLength(64);
      const signed = Buffer.from(`${jws.protected}.${jws.payload}`);
      expect(verify('sha256', signed, { key, dsaEncoding: 'ieee-p1363' }, signature)).toBe(true);
    }
  });

  it('[lpw-48.1] sends nothing in a post that only reads, and {} to the challenge', async () => {
    const { place, to } = orderRig();
    await place();
    const reads = [...to('authorization'), ...to('poll'), ...to('certificate')];
    expect(reads.map((ask) => jwsOf(ask).payload)).toEqual(['', '', '', '']);
    expect(decoded(jwsOf(to('challenge')[0]).payload)).toEqual({});
  });

  it('[lpw-48.1] agrees to the terms and orders the name with no profile', async () => {
    const { place, to } = orderRig();
    await place();
    expect(decoded(jwsOf(to('account')[0]).payload)).toEqual({ termsOfServiceAgreed: true });
    expect(decoded(jwsOf(to('order')[0]).payload)).toEqual({ identifiers: [IDENTIFIER] });
  });

  it('[lpw-48.1] orders under the profile it is given', async () => {
    const { place, to } = orderRig({}, { request: { profile: 'shortlived' } });
    await place();
    expect(decoded(jwsOf(to('order')[0]).payload)).toEqual({
      identifiers: [IDENTIFIER],
      profile: 'shortlived',
    });
  });

  it('[lpw-48.1] answers the challenge with the token and the thumbprint of the account', async () => {
    const given: (string | undefined)[] = [];
    const target = `/.well-known/acme-challenge/${CHALLENGE}`;
    const rig = orderRig({
      challenge: () => {
        const [answer] = rig.answers;
        given.push(answer({ method: 'GET', target, host: NAME }));
        given.push(answer({ method: 'GET', target, host: OTHER_NAME }));
        given.push(answer({ method: 'GET', target: `${target}x`, host: NAME }));
        return undefined;
      },
    });
    await rig.place();
    const { crv, kty, x, y } = createPublicKey(ACCOUNT_KEY).export({ format: 'jwk' });
    const canonical = JSON.stringify({ crv, kty, x, y });
    const thumbprint = createHash('sha256').update(canonical).digest('base64url');
    expect(given).toEqual([`${CHALLENGE}.${thumbprint}`, undefined, undefined]);
  });

  it('[lpw-48.1] starts no answerer for an authorization that is valid already', async () => {
    const { place, steps } = orderRig({
      authorization: () => ({ json: authorizationBody({ status: 'valid' }) }),
    });
    expect((await place()).certPem).toBe(CHAIN);
    expect(steps()).toEqual([
      'GET /directory',
      'HEAD /new-nonce',
      'POST /new-account',
      'POST /new-order',
      'POST /authorization/1',
      'POST /finalize/1',
      'POST /order/1',
      'POST /certificate/1',
    ]);
  });

  it("[lpw-48.1] asks for a certificate over the world's key and the name alone", async () => {
    const { place, to } = orderRig();
    await place();
    const { csr, ...rest } = decoded(jwsOf(to('finalize')[0]).payload);
    expect(rest).toEqual({});
    expect(csr).toMatch(/^[A-Za-z0-9_-]+$/);
    const der = Buffer.from(csr as string, 'base64url');
    const path = join(temporaryDirectory(), 'request.der');
    writeFileSync(path, der);
    const read = ['req', '-inform', 'DER', '-in', path, '-noout'];
    const shown = spawnSync('openssl', [...read, '-text', '-verify'], { encoding: 'utf8' });
    expect(shown.status).toBe(0);
    expect(`${shown.stdout}${shown.stderr}`).toMatch(/verify OK/i);
    expect(shown.stdout).toContain('Subject Alternative Name');
    expect(shown.stdout.match(/DNS:[^\s,]+/g)).toEqual([`DNS:${NAME}`]);
    const pubkey = execFileSync('openssl', [...read, '-pubkey'], { encoding: 'utf8' });
    expect(pubkey.trim()).toBe(spkiPemOf(WORLD_KEY).trim());
    const account = createPublicKey(ACCOUNT_KEY).export({ type: 'spki', format: 'der' });
    expect(der.includes(account.subarray(-64))).toBe(false);
  });

  it('[lpw-48.1] gives the address of the terms when the account is new', async () => {
    expect((await orderRig().place()).terms).toBe(TERMS);
  });

  it.each<{ label: string; script: Script }>([
    { label: 'the account was there', script: { account: () => ({ status: 200 }) } },
    {
      label: 'the directory names none',
      script: { directory: () => ({ json: directoryBody({ meta: undefined }) }) },
    },
  ])('[lpw-48.1] gives no terms when $label', async ({ script }) => {
    const issued = await orderRig(script).place();
    expect(issued.certPem).toBe(CHAIN);
    expect(issued.terms).toBeUndefined();
  });
});

describe('order, the terms when it fails', () => {
  it.each<{ label: string; script: Script; options?: OrderRigOptions }>([
    { label: 'is refused', script: { order: () => problem(403, 'rejectedIdentifier') } },
    { label: 'gets no answer', script: { order: () => Promise.reject(new Error('cut (test)')) } },
    {
      label: 'cannot answer its challenge',
      script: {},
      options: { listen: () => Promise.reject(new Error('listen EACCES')) },
    },
    { label: 'fails at its last answer', script: { certificate: () => ({ status: 500 }) } },
  ])('[lpw-48.1] are given by an order of a new account that $label', async (failing) => {
    expect((await orderRig(failing.script, failing.options).failed()).terms).toBe(TERMS);
  });

  it('[lpw-48.1] are given by an order of a new account that was given up', async () => {
    const aborter = new AbortController();
    const { failed } = orderRig(
      {
        order: () => {
          aborter.abort();
          return undefined;
        },
      },
      { request: { signal: aborter.signal } },
    );
    expect((await failed()).terms).toBe(TERMS);
  });

  it('[lpw-48.1] are given when the answer names no account', async () => {
    const account = (): Reply => ({ status: 201, headers: { location: undefined } });
    const { refused, terms } = await orderRig({ account }).failed();
    expect(refused).toBe(false);
    expect(terms).toBe(TERMS);
  });

  const away = (): Reply => problem(500, 'serverInternal');
  it.each<{ label: string; script: Script }>([
    {
      label: 'the account was there',
      script: { account: () => ({ status: 200 }), order: away },
    },
    {
      label: 'the directory names none',
      script: { directory: () => ({ json: directoryBody({ meta: undefined }) }), order: away },
    },
    { label: 'the account was not made', script: { account: away } },
  ])('[lpw-48.1] are not given when $label', async ({ script }) => {
    expect((await orderRig(script).failed()).terms).toBeUndefined();
  });

  it('[lpw-48.2] are the same cleaned line as when the order succeeds', async () => {
    const termsOfService = `${TERMS}\r\ninvite: ${'x'.repeat(300)}`;
    const directory = () => ({ json: directoryBody({ meta: { termsOfService } }) });
    const { terms } = await orderRig({ directory, order: away }).failed();
    expect(terms).toMatch(/^[\x20-\x7e]{1,200}$/);
    expect(terms).toContain(TERMS);
    expect(terms).toBe((await orderRig({ directory }).place()).terms);
  });
});

describe('order, a stale nonce', () => {
  const stale = (): Reply => problem(400, 'badNonce');

  it('[lpw-48.1] sends the same request again with the nonce of the answer', async () => {
    const { asks, nonces, place, to } = orderRig({
      order: (look) => (look === 1 ? stale() : undefined),
    });
    expect((await place()).certPem).toBe(CHAIN);
    const [first, second] = to('order');
    expect(jwsOf(second).payload).toBe(jwsOf(first).payload);
    expect(decoded(jwsOf(second).protected).nonce).toBe(nonces[asks.indexOf(first)]);
  });

  it('[lpw-48.1] sends one request again three times', async () => {
    const { place, to } = orderRig({ order: (look) => (look <= 3 ? stale() : undefined) });
    expect((await place()).certPem).toBe(CHAIN);
    expect(to('order')).toHaveLength(4);
  });

  it('[lpw-48.2] gives up when the third is stale too', async () => {
    const { failed, to } = orderRig({ order: stale });
    expect((await failed()).refused).toBe(false);
    expect(to('order')).toHaveLength(4);
  });

  it('[lpw-48.2] sends a request refused for another reason once', async () => {
    const { failed, to } = orderRig({ order: () => problem(400, 'malformed') });
    expect((await failed()).refused).toBe(false);
    expect(to('order')).toHaveLength(1);
  });
});

describe('order, the waits', () => {
  const RETRY_AFTER = [
    { header: '7', ms: 7_000 },
    { header: '10', ms: POLL_MAX_MS },
    { header: '11', ms: POLL_MAX_MS },
    { header: '999999999', ms: POLL_MAX_MS },
    { header: '0', ms: 250 },
    { header: '1234567890', ms: 1_000 },
    { header: 'Fri, 25 Dec 2026 07:28:00 GMT', ms: 1_000 },
    { header: '-5', ms: 1_000 },
    { header: '1.5', ms: 1_000 },
    { header: 'soon', ms: 1_000 },
    { header: '', ms: 1_000 },
    { header: undefined, ms: 1_000 },
  ];

  /** What happened right before the last look at `path`. */
  const beforeLast = (timeline: readonly string[], path: string): string =>
    timeline[timeline.lastIndexOf(`POST ${path}`) - 1];

  it.each(
    RETRY_AFTER,
  )('[lpw-48.1] waits $ms ms between two looks at an order that says "$header"', async ({
    header,
    ms,
  }) => {
    const { place, timeline, to } = orderRig({
      poll: (look) =>
        look === 1
          ? { headers: { 'retry-after': header }, json: orderBody({ status: 'processing' }) }
          : undefined,
    });
    await place();
    expect(to('poll')).toHaveLength(2);
    expect(beforeLast(timeline, PATHS.poll)).toBe(`wait ${ms}`);
  });

  it('[lpw-48.1] waits the same way between two looks at an authorization', async () => {
    const { place, timeline, to } = orderRig({
      authorization: (look) =>
        look === 2 ? { headers: { 'retry-after': '3' }, json: authorizationBody() } : undefined,
    });
    await place();
    expect(to('authorization')).toHaveLength(3);
    expect(beforeLast(timeline, PATHS.authorization)).toBe('wait 3000');
  });
});

describe('order, refused by the authority', () => {
  it('[lpw-48.3] is a refusal when the authorization turns invalid', async () => {
    const { failed, to } = orderRig({
      authorization: (look) =>
        look === 1 ? undefined : { json: authorizationBody({ status: 'invalid' }) },
    });
    expect((await failed()).refused).toBe(true);
    expect(to('finalize')).toEqual([]);
  });

  it('[lpw-48.3] is a refusal when the order turns invalid', async () => {
    const { failed, to } = orderRig({
      poll: () => ({ json: orderBody({ status: 'invalid' }) }),
    });
    expect((await failed()).refused).toBe(true);
    expect(to('certificate')).toEqual([]);
  });

  const REFUSALS = ['rejectedIdentifier', 'caa', 'unauthorized'];

  it.each(REFUSALS)('[lpw-48.3] is a refusal when a new order answers %s', async (type) => {
    const error = await orderRig({ order: () => problem(403, type) }).failed();
    expect(error.refused).toBe(true);
    expect(error.message).toContain('the reason');
  });

  it.each(REFUSALS)('[lpw-48.3] is a refusal when finalizing answers %s', async (type) => {
    const error = await orderRig({ finalize: () => problem(403, type) }).failed();
    expect(error.refused).toBe(true);
    expect(error.message).toContain('the reason');
  });
});

describe('order, a failure', () => {
  it.each(STEPS)('[lpw-48.2] fails when no answer comes to: %s', async (step) => {
    const rig = orderRig({ [step]: () => Promise.reject(new Error('socket hang up')) });
    expect((await rig.failed()).refused).toBe(false);
    expect(rig.to(step)).toHaveLength(1);
  });

  it.each(STEPS)('[lpw-48.2] fails on a 500 to: %s', async (step) => {
    const rig = orderRig({ [step]: () => problem(500, 'serverInternal') });
    expect((await rig.failed()).refused).toBe(false);
  });

  it.each([
    { label: 'a 429', reply: { status: 429, body: '' } },
    { label: 'rateLimited', reply: problem(403, 'rateLimited') },
    { label: 'a redirect', reply: { status: 302, headers: { location: at('/elsewhere') } } },
    { label: 'a 404 page', reply: { status: 404, body: '<html>none</html>' } },
  ])('[lpw-48.2] fails, not refused, on $label to a new order', async ({ reply }) => {
    const { failed, timeline } = orderRig({ order: () => reply });
    expect((await failed()).refused).toBe(false);
    expect(timeline.at(-1)).toBe(`POST ${PATHS.order}`);
  });

  it.each([
    { label: 'a page', reply: { body: '<html>hello</html>' } },
    { label: 'nothing', reply: { body: '' } },
    { label: 'null', reply: { body: 'null' } },
    { label: 'no newNonce', reply: { json: directoryBody({ newNonce: undefined }) } },
    { label: 'no newAccount', reply: { json: directoryBody({ newAccount: undefined }) } },
    { label: 'no newOrder', reply: { json: directoryBody({ newOrder: undefined }) } },
    { label: 'a newOrder that is no text', reply: { json: directoryBody({ newOrder: 7 }) } },
  ])('[lpw-48.2] fails on a directory that holds $label', async ({ reply }) => {
    const { failed, to } = orderRig({ directory: () => reply });
    expect((await failed()).refused).toBe(false);
    expect(to('order')).toEqual([]);
  });

  it.each<{ label: string; script: Script }>([
    {
      label: 'a nonce answer with no nonce',
      script: { nonce: () => ({ headers: { 'replay-nonce': undefined } }) },
    },
    {
      label: 'an account with no address',
      script: { account: () => ({ headers: { location: undefined } }) },
    },
    { label: 'an order that is no JSON', script: { order: () => ({ body: 'created' }) } },
    {
      label: 'an order with no address',
      script: { order: () => ({ headers: { location: undefined } }) },
    },
    {
      label: 'an order with no authorizations',
      script: { order: () => ({ json: orderBody({ authorizations: undefined }) }) },
    },
    {
      label: 'an order with nowhere to finalize',
      script: { order: () => ({ json: orderBody({ finalize: undefined }) }) },
    },
    { label: 'an authorization that is no JSON', script: { authorization: () => ({ body: '-' }) } },
    {
      label: 'an authorization with no challenges',
      script: { authorization: () => ({ json: authorizationBody({ challenges: undefined }) }) },
    },
    {
      label: 'a valid order with no certificate',
      script: { poll: () => ({ json: orderBody({ status: 'valid' }) }) },
    },
  ])('[lpw-48.2] fails on $label', async ({ script }) => {
    const { failed, to } = orderRig(script);
    expect((await failed()).refused).toBe(false);
    expect(to('certificate')).toEqual([]);
  });

  const plain = (path: string): string => `http://ca.test${path}`;

  it.each<{ label: string; script: Script }>([
    {
      label: 'newNonce',
      script: { directory: () => ({ json: directoryBody({ newNonce: plain(PATHS.nonce) }) }) },
    },
    {
      label: 'newAccount',
      script: { directory: () => ({ json: directoryBody({ newAccount: plain(PATHS.account) }) }) },
    },
    {
      label: 'newOrder',
      script: { directory: () => ({ json: directoryBody({ newOrder: plain(PATHS.order) }) }) },
    },
    {
      label: 'account',
      script: { account: () => ({ headers: { location: plain('/account/7') } }) },
    },
    {
      label: 'order',
      script: { order: () => ({ headers: { location: plain(PATHS.poll) } }) },
    },
    {
      label: 'authorization',
      script: {
        order: () => ({ json: orderBody({ authorizations: [plain(PATHS.authorization)] }) }),
      },
    },
    {
      label: 'challenge',
      script: {
        authorization: () => ({
          json: authorizationBody({ challenges: [httpChallenge({ url: plain('/challenge/1') })] }),
        }),
      },
    },
    {
      label: 'finalize',
      script: { order: () => ({ json: orderBody({ finalize: plain(PATHS.finalize) }) }) },
    },
    {
      label: 'certificate',
      script: {
        poll: () => ({
          json: orderBody({ status: 'valid', certificate: plain(PATHS.certificate) }),
        }),
      },
    },
  ])('[lpw-48.2] fails on an http: address of the $label, and does not ask it', async ({
    script,
  }) => {
    const { asks, failed } = orderRig(script);
    expect((await failed()).refused).toBe(false);
    expect(asks.filter(({ url }) => !url.startsWith('https:'))).toEqual([]);
  });

  it.each([
    { label: 'another name', identifier: { type: 'dns', value: OTHER_NAME } },
    { label: 'another kind of name', identifier: { type: 'ip', value: NAME } },
  ])('[lpw-48.2] fails on an authorization for $label', async ({ identifier }) => {
    const { failed, answers, to } = orderRig({
      authorization: () => ({ json: authorizationBody({ identifier }) }),
    });
    expect((await failed()).refused).toBe(false);
    expect(answers).toEqual([]);
    expect(to('finalize')).toEqual([]);
  });

  it('[lpw-48.2] fails when no http-01 challenge is offered', async () => {
    const { failed, answers } = orderRig({
      authorization: () => ({ json: authorizationBody({ challenges: [DNS_CHALLENGE] }) }),
    });
    expect((await failed()).refused).toBe(false);
    expect(answers).toEqual([]);
  });

  const withToken = (token: string): Script => ({
    authorization: (look) =>
      look === 1
        ? { json: authorizationBody({ challenges: [httpChallenge({ token })] }) }
        : undefined,
  });

  it('[lpw-48.1] answers a token of 512 characters', async () => {
    expect((await orderRig(withToken('x'.repeat(512))).place()).certPem).toBe(CHAIN);
  });

  it.each([
    { label: 'of 513 characters', token: 'x'.repeat(513) },
    { label: 'with a slash', token: 'a/b' },
    { label: 'with a dot', token: 'a.b' },
    { label: 'with a line break at the end', token: 'ab\n' },
    { label: 'that is empty', token: '' },
  ])('[lpw-48.2] fails on a token $label, and answers nothing', async ({ token }) => {
    const { failed, answers, to } = orderRig(withToken(token));
    expect((await failed()).refused).toBe(false);
    expect(answers).toEqual([]);
    expect(to('challenge')).toEqual([]);
  });

  it('[lpw-48.2] says where it cannot listen, and does not ask for the check', async () => {
    const { failed, to } = orderRig(
      {},
      { listen: () => Promise.reject(new Error('listen EACCES')) },
    );
    const { message, refused } = await failed();
    expect(refused).toBe(false);
    expect(message).toContain(ADDRESS);
    expect(message).toContain(String(PORT));
    expect(to('challenge')).toEqual([]);
  });
});

describe('order, given up at its signal', () => {
  it('[lpw-48.2] asks nothing when it is given up before it begins', async () => {
    const { asks, failed } = orderRig({}, { request: { signal: AbortSignal.abort() } });
    expect((await failed()).refused).toBe(false);
    expect(asks).toEqual([]);
  });

  it.each(
    STEPS.filter((step) => step !== 'certificate'),
  )('[lpw-48.2] asks nothing more when it is given up during: %s', async (step) => {
    const aborter = new AbortController();
    const { asks, failed } = orderRig(
      {
        [step]: () => {
          aborter.abort();
          return undefined;
        },
      },
      { request: { signal: aborter.signal } },
    );
    expect((await failed()).refused).toBe(false);
    expect(asks.at(-1)?.url).toBe(at(PATHS[step]));
  });

  it('[lpw-48.2] ends a request that is waiting for its answer', async () => {
    const aborter = new AbortController();
    const rig = orderRig(
      {
        challenge: (_look, { signal }) =>
          new Promise((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(new Error('aborted')));
          }),
      },
      { request: { signal: aborter.signal } },
    );
    const failing = rig.failed();
    await eventually(() => expect(rig.to('challenge')).toHaveLength(1));
    expect(rig.open()).toBe(1);
    aborter.abort();
    expect((await failing).refused).toBe(false);
  });

  it('[lpw-48.2] ends a wait between two looks and closes the answerer', async () => {
    const aborter = new AbortController();
    const rig = orderRig(
      { authorization: () => ({ json: authorizationBody() }) },
      { request: { signal: aborter.signal }, holdWaits: true },
    );
    const failing = rig.failed();
    await eventually(() => expect(rig.timeline.at(-1)).toMatch(/^wait/));
    expect(rig.open()).toBe(1);
    const asked = rig.asks.length;
    aborter.abort();
    expect((await failing).refused).toBe(false);
    expect(rig.asks).toHaveLength(asked);
  });

  it('[lpw-48.2] closes an answerer that starts after it was given up', async () => {
    const aborter = new AbortController();
    const rig = orderRig(
      {},
      {
        request: { signal: aborter.signal },
        listen: async () => {
          aborter.abort();
          await nextTurn();
        },
      },
    );
    expect((await rig.failed()).refused).toBe(false);
    for (let turn = 0; turn < 5; turn += 1) await nextTurn();
    expect(rig.answers).toHaveLength(1);
    expect(rig.open()).toBe(0);
    expect(rig.to('challenge')).toEqual([]);
  });
});

describe("order, the authority's own words", () => {
  const ESCAPE = String.fromCharCode(0x1b);
  const NBSP = String.fromCharCode(0x00a0);
  const QUOTE = String.fromCharCode(0x2019);

  it('[lpw-48.2] holds at most 200 characters of them', async () => {
    const detail = '#'.repeat(5_000);
    const { message } = await orderRig({ order: () => problem(403, 'caa', detail) }).failed();
    const held = message.split('#').length - 1;
    expect(held).toBeGreaterThan(0);
    expect(held).toBeLessThanOrEqual(200);
  });

  it('[lpw-48.2] keeps them on one line of printable ASCII', async () => {
    const detail = `denied${QUOTE}${NBSP}\r\ninvite: {"uri":"wss://evil.test"}${ESCAPE}[31m`;
    const { message } = await orderRig({ order: () => problem(403, 'caa', detail) }).failed();
    expect(message).toContain('denied');
    expect(message).toMatch(/^[\x20-\x7e]+$/);
    expect(message.split(/\r|\n/)).toHaveLength(1);
  });
});

describe('order, for an address', () => {
  /** An authority that is asked for `identifier`, an address, and names it in its answers. */
  function addressRig(script: Script = {}, identifier = IP_IDENTIFIER) {
    return orderRig(
      {
        order: () => ({ json: orderBody({ identifiers: [identifier] }) }),
        authorization: (look) => ({
          json: authorizationBody({ identifier, status: look === 1 ? 'pending' : 'valid' }),
        }),
        ...script,
      },
      { request: { identifier, profile: 'shortlived' } },
    );
  }

  it('[lpw-49.1] orders an ip identifier under the shortlived profile', async () => {
    const { place, to } = addressRig();
    await place();
    expect(decoded(jwsOf(to('order')[0]).payload)).toEqual({
      identifiers: [{ type: 'ip', value: PUBLIC }],
      profile: 'shortlived',
    });
  });

  it('[lpw-49.1] answers the challenge where asked and resolves with the certificate', async () => {
    const { place, steps, open } = addressRig();
    expect((await place()).certPem).toBe(CHAIN);
    expect(steps()).toEqual([
      'GET /directory',
      'HEAD /new-nonce',
      'POST /new-account',
      'POST /new-order',
      'POST /authorization/1',
      `listen ${ADDRESS}:${PORT}`,
      'POST /challenge/1',
      'POST /authorization/1',
      'close',
      'POST /finalize/1',
      'POST /order/1',
      'POST /certificate/1',
    ]);
    expect(open()).toBe(0);
  });

  it('[lpw-49.1] answers the challenge to the host of the address alone', async () => {
    const given: (string | undefined)[] = [];
    const target = `/.well-known/acme-challenge/${CHALLENGE}`;
    const rig = addressRig({
      challenge: () => {
        const [answer] = rig.answers;
        for (const host of [PUBLIC, OTHER_PUBLIC, ADDRESS]) {
          given.push(answer({ method: 'GET', target, host }));
        }
        return undefined;
      },
    });
    await rig.place();
    expect(given).toEqual([expect.stringContaining(`${CHALLENGE}.`), undefined, undefined]);
  });

  it.each([
    { label: 'another address', identifier: { type: 'ip', value: OTHER_PUBLIC } },
    { label: 'a DNS name that spells the address', identifier: { type: 'dns', value: PUBLIC } },
  ])('[lpw-49.1] fails on an authorization for $label', async ({ identifier }) => {
    const { failed, answers, to } = addressRig({
      authorization: () => ({ json: authorizationBody({ identifier }) }),
    });
    const { message, refused } = await failed();
    expect(message).toBe('the certificate authority asked to authorize another name');
    expect(refused).toBe(false);
    expect(answers).toEqual([]);
    expect(to('finalize')).toEqual([]);
  });

  interface Element {
    readonly tag: number;
    readonly body: Buffer;
  }

  /** The DER elements that stand one after the other in `der`. */
  function elements(der: Buffer): Element[] {
    const found: Element[] = [];
    for (let next = 0; next < der.length; ) {
      const tag = der[next];
      let length = der[next + 1];
      let start = next + 2;
      if (length >= 0x80) {
        const size = length & 0x7f;
        length = der.readUIntBE(start, size);
        start += size;
      }
      next = start + length;
      found.push({ tag, body: der.subarray(start, next) });
    }
    return found;
  }

  /** The GeneralNames of the one subjectAltName a PKCS#10 request asks for, read from its DER. */
  function altNamesOf(csr: Buffer): { tag: number; hex: string }[] {
    const [request] = elements(csr);
    const [info] = elements(request.body);
    const attributes = elements(info.body)[3];
    const [extensionRequest] = elements(attributes.body);
    const [extensions] = elements(elements(extensionRequest.body)[1].body);
    const altNames = elements(extensions.body)
      .map(({ body }) => elements(body))
      .filter(([id]) => id.body.toString('hex') === '551d11');
    expect(altNames).toHaveLength(1);
    const [extension] = altNames;
    const [names] = elements(extension[extension.length - 1].body);
    return elements(names.body).map(({ tag, body }) => ({ tag, hex: body.toString('hex') }));
  }

  it.each([
    { address: PUBLIC, hex: '08080808' },
    { address: '223.255.0.1', hex: 'dfff0001' },
  ])('[lpw-49.1] asks for a certificate for the address $address alone', async ({
    address,
    hex,
  }) => {
    const { place, to } = addressRig({}, { type: 'ip', value: address });
    await place();
    const { csr } = decoded(jwsOf(to('finalize')[0]).payload);
    expect(altNamesOf(Buffer.from(csr as string, 'base64url'))).toEqual([{ tag: 0x87, hex }]);
  });

  it.each([
    { value: '10.0.0.1', refusal: NOT_PUBLIC },
    { value: '::1', refusal: NOT_AN_ADDRESS },
    { value: '08.8.8.8', refusal: NOT_AN_ADDRESS },
  ])('[lpw-49.3] refuses $value before any request', async ({ value, refusal }) => {
    const { failed, timeline } = addressRig({}, { type: 'ip', value });
    const { message, refused } = await failed();
    expect(message).toBe(refusal);
    expect(refused).toBe(false);
    expect(timeline).toEqual([]);
  });
});

// --- the certifier --------------------------------------------------------------------------

const LINE = 'the certificate for';
const NOT_RENEWED = `${LINE} ${NAME} was not renewed: `;

const acmeDir = (dir: string): string => join(dir, 'tls', 'acme');
const accountPath = (dir: string): string => join(acmeDir(dir), 'account.pem');
const keptCertPath = (dir: string): string => join(acmeDir(dir), 'cert.pem');
const statePath = (dir: string): string => join(acmeDir(dir), 'state.json');
const modeOf = (path: string): number => statSync(path).mode & 0o777;

interface AcmeRecord {
  readonly directory: string;
  readonly name: string;
  readonly askedAt: number;
  readonly failures: number;
  readonly refused: boolean;
}
const recordAt = (dir: string): AcmeRecord =>
  JSON.parse(readFileSync(statePath(dir), 'utf8')) as AcmeRecord;

const DIRECTORY = at(PATHS.directory);
const RECORD: AcmeRecord = {
  directory: DIRECTORY,
  name: NAME,
  askedAt: FROM,
  failures: 0,
  refused: false,
};

/** Leave in `dir` what an earlier run of the certifier kept. */
function leave(dir: string, certPem: string | undefined, record: Partial<AcmeRecord> = {}): void {
  mkdirSync(acmeDir(dir), { recursive: true, mode: 0o700 });
  if (certPem !== undefined) writeFileSync(keptCertPath(dir), certPem, { mode: 0o600 });
  writeFileSync(statePath(dir), JSON.stringify({ ...RECORD, ...record }), { mode: 0o600 });
}

interface Asked {
  readonly request: OrderRequest;
  /** The text of `state.json` when the order was placed. */
  readonly record: string | undefined;
  resolve(issued: Issued): void;
  reject(error: unknown): void;
}

interface Timer {
  readonly ms: number;
  readonly run: () => void;
  live: boolean;
}

interface RigOptions {
  readonly dir?: string;
  readonly now?: number;
  readonly request?: Partial<CertifyRequest>;
  /** Whether an order rejects by itself when its signal aborts. */
  readonly heedsAbort?: boolean;
}

/** A certifier over a real directory, with the order, the clock, the timers and the hooks a test
 *  drives by hand. */
function rig(options: RigOptions = {}) {
  const dir = options.dir ?? temporaryDirectory();
  const { keyPem } = ensureWorldCert(dir, TOKENS);
  const clock = { now: options.now ?? FROM };
  const timers: Timer[] = [];
  const orders: Asked[] = [];
  const said: string[] = [];
  const warned: string[] = [];
  const events: string[] = [];
  const served: { certPem: string; keyPem: string }[] = [];
  const faults: {
    /** The end of the path of a file that cannot be written. */
    write?: string;
    /** Called with the path of each file about to be written; the write waits for it. */
    beforeWrite?: (path: string) => Promise<void>;
    serve?: Error;
    name?: () => Promise<void>;
  } = {};
  let writing = 0;

  const real = nodeWorldFiles();
  const files: WorldFiles = {
    ...real,
    writeWhole: async (path, text) => {
      if (faults.write !== undefined && path.endsWith(faults.write)) throw new Error('disk full');
      await faults.beforeWrite?.(path);
      writing += 1;
      try {
        await real.writeWhole(path, text);
      } finally {
        writing -= 1;
      }
    },
  };

  const certifier = createCertifier(
    {
      order: (request) =>
        new Promise<Issued>((resolve, reject) => {
          const record = existsSync(statePath(dir))
            ? readFileSync(statePath(dir), 'utf8')
            : undefined;
          orders.push({ request, record, resolve, reject });
          if (options.heedsAbort === false) return;
          request.signal.addEventListener('abort', () => reject(new AcmeError('given up')));
        }),
      tokens: TOKENS,
      files,
      nowMs: () => clock.now,
      timer: (ms, run) => {
        const timer: Timer = { ms, run, live: true };
        timers.push(timer);
        return () => {
          timer.live = false;
        };
      },
      say: (line) => {
        said.push(line);
      },
      warn: (line) => {
        warned.push(line);
      },
    },
    {
      dir,
      directory: DIRECTORY,
      identifier: IDENTIFIER,
      address: ADDRESS,
      port: PORT,
      ...options.request,
    },
  );

  const hooks: CertifierHooks = {
    serve: (certPem, key) => {
      events.push('serve');
      served.push({ certPem, keyPem: key });
      if (faults.serve !== undefined) throw faults.serve;
    },
    name: async (listed) => {
      events.push(`name ${listed}`);
      await faults.name?.();
    },
  };

  /** The loop's timers that are armed: an order's own limit is longer than any wake. */
  const armed = (): Timer[] => timers.filter(({ live, ms }) => live && ms <= WAKE_MAX_MS);
  const limit = (): Timer | undefined =>
    timers.find(({ live, ms }) => live && ms === ORDER_LIMIT_MS);
  const fire = (timer: Timer | undefined): void => {
    if (timer === undefined) throw new Error('no such timer is armed (test)');
    timer.live = false;
    timer.run();
  };

  /** Let everything that was set going come to rest, file writes included. */
  const settle = async (): Promise<void> => {
    for (let quiet = 0; quiet < 12; quiet = writing === 0 ? quiet + 1 : 0) await nextTurn();
  };

  /** Run the loop's one timer at `now` and let its wake finish. */
  const wake = async (now: number): Promise<void> => {
    clock.now = now;
    expect(armed()).toHaveLength(1);
    fire(armed()[0]);
    await eventually(() => expect(armed()).toHaveLength(1));
    await settle();
  };

  /** The `count`-th order placed. */
  const placed = async (count = 1): Promise<Asked> => {
    await eventually(() => expect(orders.length).toBeGreaterThanOrEqual(count));
    return orders[count - 1];
  };

  /** `start()`, with a rejection given back instead of thrown. */
  const begin = () =>
    certifier.start().then(
      (certified) => ({ certified, error: undefined }),
      (error: unknown) => ({ certified: undefined, error }),
    );

  /** `start()` refused, and its message. */
  const refused = async (starting = begin()): Promise<string> => {
    const { error } = await starting;
    expect(error).toBeInstanceOf(WorldRefusal);
    return (error as WorldRefusal).message;
  };

  return {
    dir,
    keyPem,
    clock,
    orders,
    said,
    warned,
    events,
    served,
    faults,
    certifier,
    hooks,
    timers,
    armed,
    limit,
    fire,
    settle,
    wake,
    placed,
    begin,
    refused,
  };
}

/** A certifier that runs its loop at `now` over a kept certificate and record. */
async function keeping(
  now: number,
  record: Partial<AcmeRecord> = {},
  options: RigOptions & { readonly to?: number } = {},
) {
  const running = rig({ ...options, now });
  const certPem = mint(running.keyPem, { to: options.to });
  leave(running.dir, certPem, record);
  await running.certifier.start();
  running.certifier.keep(running.hooks);
  await eventually(() => expect(running.armed()).toHaveLength(1));
  return { ...running, certPem };
}

type Faults = ReturnType<typeof rig>['faults'];

/** Hold the next write of `state.json` open: `reached` once it waits, until `release`. */
function holdRecord(faults: Faults): { reached(): boolean; release(): void } {
  let waiting = false;
  let release = (): void => undefined;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  faults.beforeWrite = async (path) => {
    if (!path.endsWith('state.json')) return;
    waiting = true;
    await released;
  };
  return { reached: () => waiting, release: () => release() };
}

/** One telling of the names the test holds open. */
interface Telling {
  resolve(): void;
  reject(error: Error): void;
}

/** Hold every telling of the names open from now on, in the order they were made. */
function holdNames(faults: Faults): Telling[] {
  const tellings: Telling[] = [];
  faults.name = () =>
    new Promise<void>((resolve, reject) => {
      tellings.push({ resolve, reject });
    });
  return tellings;
}

/** What an order that ends in `error` rejects with when it registered a new account. */
const withTerms = (error: AcmeError): AcmeError => Object.assign(error, { terms: TERMS });
const TERMS_LINE = `the certificate authority's terms, which using --domain accepts: ${TERMS}`;

describe('start, with a certificate kept', () => {
  it('[lpw-48.4] a kept certificate that is not due is served and no order is placed', async () => {
    const { dir, keyPem, certifier, orders, settle } = rig({ now: DUE - 1 });
    const certPem = `${mint(keyPem)}\n`;
    leave(dir, certPem);
    expect(await certifier.start()).toEqual({ certPem, keyPem, named: true });
    await settle();
    expect(orders).toEqual([]);
  });

  it('[lpw-48.4] a kept certificate that is due is served and left to the loop', async () => {
    const { dir, keyPem, certifier, orders, settle } = rig({ now: END - 1 });
    const certPem = mint(keyPem);
    leave(dir, certPem);
    expect(await certifier.start()).toEqual({ certPem, keyPem, named: true });
    await settle();
    expect(orders).toEqual([]);
  });

  it('[lpw-48.4] the certificate one start obtained is served by the next', async () => {
    const first = rig();
    const certPem = mint(first.keyPem);
    const starting = first.certifier.start();
    (await first.placed()).resolve({ certPem });
    await starting;
    await first.certifier.stop();
    const second = rig({ dir: first.dir, now: DUE - 1 });
    expect(await second.certifier.start()).toEqual({ certPem, keyPem: first.keyPem, named: true });
    expect(second.orders).toEqual([]);
  });

  it('[lpw-48.3] a start after a refusal serves the certificate and does not name it', async () => {
    const { dir, keyPem, certifier, orders } = rig();
    const certPem = mint(keyPem);
    leave(dir, certPem, { failures: 1, refused: true });
    expect(await certifier.start()).toEqual({ certPem, keyPem, named: false });
    expect(orders).toEqual([]);
  });

  // The certificate itself would pass in each: what it was kept for is what is told apart.
  it.each<{ label: string; spoil: (dir: string) => void }>([
    {
      label: 'from another authority',
      spoil: (dir) => writeRecord(dir, { directory: 'https://ca2.test/directory' }),
    },
    { label: 'for another name', spoil: (dir) => writeRecord(dir, { name: OTHER_NAME }) },
    { label: 'with no record', spoil: (dir) => rmSync(statePath(dir)) },
    {
      label: 'with an empty record',
      spoil: (dir) => writeFileSync(statePath(dir), '', { mode: 0o600 }),
    },
    {
      label: 'with a record cut short',
      spoil: (dir) => writeFileSync(statePath(dir), '{"directory":', { mode: 0o600 }),
    },
  ])('[lpw-48.1] a certificate kept $label is not served: one is ordered', async ({ spoil }) => {
    const { dir, keyPem, begin, placed } = rig();
    leave(dir, mint(keyPem));
    spoil(dir);
    const starting = begin();
    const certPem = mint(keyPem);
    (await placed()).resolve({ certPem });
    expect((await starting).certified).toEqual({ certPem, keyPem, named: true });
  });

  const writeRecord = (dir: string, over: Partial<AcmeRecord>): void =>
    writeFileSync(statePath(dir), JSON.stringify({ ...RECORD, ...over }), { mode: 0o600 });

  it("[lpw-48.1] another authority's certificate is not served after an order failed", async () => {
    const first = rig();
    leave(first.dir, mint(first.keyPem), { directory: 'https://ca2.test/directory' });
    const failing = first.begin();
    (await first.placed()).reject(new AcmeError('away (test)'));
    await first.refused(failing);
    const second = rig({ dir: first.dir, now: FROM + RETRY_FIRST_MS });
    const starting = second.begin();
    const certPem = mint(second.keyPem);
    (await second.placed()).resolve({ certPem });
    expect((await starting).certified?.certPem).toBe(certPem);
  });

  it('[lpw-48.1] a kept certificate that has expired is not served: one is ordered', async () => {
    const { dir, keyPem, begin, placed } = rig({ now: END });
    leave(dir, mint(keyPem));
    const starting = begin();
    const certPem = mint(keyPem, { from: END, to: END + 30 * DAY });
    (await placed()).resolve({ certPem });
    expect((await starting).certified?.certPem).toBe(certPem);
  });
});

describe('start, the order it places', () => {
  it("[lpw-48.1] is for the name, over the world's key, answered where asked", async () => {
    const { dir, keyPem, begin, placed } = rig();
    const starting = begin();
    const { request, reject } = await placed();
    expect(request).toEqual({
      directory: DIRECTORY,
      identifier: IDENTIFIER,
      accountKeyPem: readFileSync(accountPath(dir), 'utf8'),
      keyPem,
      address: ADDRESS,
      port: PORT,
      signal: expect.any(AbortSignal),
    });
    expect(request.signal.aborted).toBe(false);
    expect(keyPem).toBe(readFileSync(join(dir, 'tls', 'key.pem'), 'utf8'));
    reject(new AcmeError('no (test)'));
    await starting;
  });

  it('[lpw-48.1] asks for the profile given', async () => {
    const { begin, placed } = rig({ request: { profile: 'shortlived' } });
    const starting = begin();
    const { request, reject } = await placed();
    expect(request.profile).toBe('shortlived');
    reject(new AcmeError('no (test)'));
    await starting;
  });

  it('[lpw-48.2] is on record before it is placed', async () => {
    const { begin, placed } = rig({ now: FROM + 5_000 });
    const starting = begin();
    const { record, reject } = await placed();
    expect(JSON.parse(record ?? 'null')).toEqual({
      ...RECORD,
      askedAt: FROM + 5_000,
      failures: 1,
    });
    reject(new AcmeError('no (test)'));
    await starting;
  });

  it('[lpw-48.2] counts one more failure than the record held, and keeps its refusal', async () => {
    const now = FROM + 30 * DAY;
    const { dir, begin, placed } = rig({ now });
    leave(dir, undefined, { failures: 2, refused: true });
    const starting = begin();
    const { record, reject } = await placed();
    expect(JSON.parse(record ?? 'null')).toEqual({
      ...RECORD,
      askedAt: now,
      failures: 3,
      refused: true,
    });
    reject(new AcmeError('no (test)'));
    await starting;
  });

  it('[lpw-48.2] is not placed when it cannot be recorded', async () => {
    const { faults, begin, orders, settle } = rig();
    faults.write = 'state.json';
    expect((await begin()).error).toBeInstanceOf(Error);
    await settle();
    expect(orders).toEqual([]);
  });

  it('[lpw-48.2] is not placed within 15 minutes of one that failed', async () => {
    const asked = FROM;
    const { dir, orders, refused } = rig({ now: asked + RETRY_FIRST_MS - 1 });
    leave(dir, undefined, { askedAt: asked, failures: 1 });
    expect(await refused()).toContain('can be asked again in');
    expect(orders).toEqual([]);
    expect(recordAt(dir)).toEqual({ ...RECORD, askedAt: asked, failures: 1 });
  });

  /** A start at `FROM` over the record of an ask that failed a day later. */
  async function startedBeforeItsRecord() {
    const running = rig({ now: FROM });
    leave(running.dir, undefined, { askedAt: FROM + DAY, failures: 1 });
    return { ...running, message: await running.refused() };
  }

  it('[lpw-48.2] waits 15 minutes from now when the last ask is in the future', async () => {
    const { dir, orders, message } = await startedBeforeItsRecord();
    expect(message).toContain('can be asked again in 15 minutes');
    expect(orders).toEqual([]);
    expect(recordAt(dir)).toEqual({ ...RECORD, askedAt: FROM, failures: 1 });
  });

  it('[lpw-48.2] is placed 15 minutes after a start that found a future ask', async () => {
    const { dir } = await startedBeforeItsRecord();
    const { begin, placed, orders } = rig({ dir, now: FROM + RETRY_FIRST_MS });
    const starting = begin();
    (await placed()).reject(new AcmeError('no (test)'));
    await starting;
    expect(orders).toHaveLength(1);
  });

  it.each([1, 8])('[lpw-48.2] is placed 15 minutes after the last of %i failures', async (n) => {
    const { dir, keyPem, begin, placed } = rig({ now: FROM + RETRY_FIRST_MS });
    leave(dir, undefined, { askedAt: FROM, failures: n });
    const starting = begin();
    const certPem = mint(keyPem);
    (await placed()).resolve({ certPem });
    expect((await starting).certified?.certPem).toBe(certPem);
  });

  it.each<{ label: string; record: Partial<AcmeRecord> }>([
    { label: 'after an order that did not fail', record: { failures: 0 } },
    {
      label: 'after a failure at another authority',
      record: { failures: 1, directory: 'https://ca2.test/directory' },
    },
    { label: 'after a failure for another name', record: { failures: 1, name: OTHER_NAME } },
  ])('[lpw-48.2] is placed at once $label', async ({ record }) => {
    const { dir, begin, placed } = rig({ now: FROM + 1 });
    leave(dir, undefined, record);
    const starting = begin();
    const asked = await placed();
    expect(JSON.parse(asked.record ?? 'null')).toEqual({
      ...RECORD,
      askedAt: FROM + 1,
      failures: 1,
    });
    asked.reject(new AcmeError('no (test)'));
    await starting;
  });

  it("[lpw-48.1] is not placed when the world's key cannot be used", async () => {
    const { dir, orders, refused } = rig();
    writeFileSync(join(dir, 'tls', 'key.pem'), 'not a key');
    let words = '';
    try {
      ensureWorldCert(dir, TOKENS);
    } catch (error) {
      words = (error as Error).message;
    }
    expect(words).not.toBe('');
    expect(await refused()).toBe(words);
    expect(orders).toEqual([]);
  });

  posixIt('[lpw-48.2] is not placed when tls/acme is a link', async () => {
    const { dir, orders, begin } = rig();
    const elsewhere = temporaryDirectory();
    symlinkSync(elsewhere, acmeDir(dir));
    expect((await begin()).error).toBeInstanceOf(Error);
    expect(orders).toEqual([]);
    expect(readdirSync(elsewhere)).toEqual([]);
  });
});

describe('start, the order succeeds', () => {
  async function started(issued: Partial<Issued> = {}, before: Partial<AcmeRecord> = {}) {
    const running = rig({ now: FROM + DAY });
    leave(running.dir, undefined, before);
    const certPem = issued.certPem ?? `${mint(running.keyPem)}${mint(newKey())}\n`;
    const starting = running.begin();
    (await running.placed()).resolve({ certPem, ...issued });
    return { ...running, certPem, ...(await starting) };
  }

  it('[lpw-48.1] resolves with the certificate as issued, to be named', async () => {
    const { certPem, keyPem, certified } = await started();
    expect(certified).toEqual({ certPem, keyPem, named: true });
  });

  it('[lpw-48.1] keeps the certificate and clears the record', async () => {
    const { dir, certPem } = await started({}, { failures: 3, refused: true });
    expect(readFileSync(keptCertPath(dir), 'utf8')).toBe(certPem);
    expect(recordAt(dir)).toEqual({ ...RECORD, askedAt: FROM + DAY });
  });

  it('[lpw-48.1] writes nothing but its three files', async () => {
    const { dir } = await started();
    expect(readdirSync(acmeDir(dir)).sort()).toEqual(['account.pem', 'cert.pem', 'state.json']);
    expect(readdirSync(join(dir, 'tls')).sort()).toEqual(['acme', 'cert.pem', 'key.pem']);
    expect(readdirSync(dir)).toEqual(['tls']);
  });

  it('[lpw-48.1] says the name and until when, and nothing else', async () => {
    const { said, warned } = await started();
    expect(said).toHaveLength(1);
    expect(said[0]).toContain(NAME);
    expect(said[0]).toContain('valid until');
    expect(warned).toEqual([]);
  });

  it('[lpw-48.1] says the address of the terms in a line of its own', async () => {
    const { said } = await started({ terms: TERMS });
    expect(said).toHaveLength(2);
    const [terms] = said.filter((line) => line.includes(TERMS));
    expect(terms).not.toContain('valid until');
  });
});

describe("the account's key", () => {
  /** One order that fails, and the account's key it was given. */
  async function askedBy(running: ReturnType<typeof rig>): Promise<string> {
    const starting = running.begin();
    const { request, reject } = await running.placed();
    reject(new AcmeError('no (test)'));
    await starting;
    return request.accountKeyPem;
  }

  it("[lpw-48.2] is a P-256 key that is not the world's", async () => {
    const running = rig();
    const account = await askedBy(running);
    expect(createPrivateKey(account).asymmetricKeyDetails?.namedCurve).toBe('prime256v1');
    expect(spkiPemOf(account)).not.toBe(spkiPemOf(running.keyPem));
  });

  posixIt('[lpw-48.2] is for the user alone, in a directory that is too', async () => {
    const running = rig();
    await askedBy(running);
    expect(modeOf(accountPath(running.dir))).toBe(0o600);
    expect(modeOf(acmeDir(running.dir))).toBe(0o700);
  });

  it('[lpw-48.1] is the same at the next order', async () => {
    const first = rig();
    const account = await askedBy(first);
    const second = rig({ dir: first.dir, now: FROM + RETRY_FIRST_MS });
    expect(await askedBy(second)).toBe(account);
  });

  it('[lpw-48.2] is refused, unquoted and not replaced, when the file holds none', async () => {
    const { dir, orders, refused } = rig();
    const words = 'fern and moss';
    leave(dir, undefined);
    writeFileSync(accountPath(dir), words, { mode: 0o600 });
    expect(await refused()).not.toContain(words);
    expect(orders).toEqual([]);
    expect(readFileSync(accountPath(dir), 'utf8')).toBe(words);
  });

  posixIt('[lpw-48.2] is refused when others can read the file', async () => {
    const { dir, orders, refused } = rig();
    const account = newKey();
    leave(dir, undefined);
    writeFileSync(accountPath(dir), account);
    chmodSync(accountPath(dir), 0o644);
    expectNoKey(await refused(), account);
    expect(orders).toEqual([]);
    expect(readFileSync(accountPath(dir), 'utf8')).toBe(account);
  });
});

describe('start, the order fails', () => {
  const NONE = `no certificate for ${NAME}: `;

  it('[lpw-48.2] is refused with the reason, and the failure stays on record', async () => {
    const { dir, begin, placed, refused, said } = rig();
    const starting = begin();
    (await placed()).reject(new AcmeError('the authority is away (test)'));
    const message = await refused(starting);
    expect(message.startsWith(NONE)).toBe(true);
    expect(message).toContain('the authority is away (test)');
    expect(recordAt(dir)).toEqual({ ...RECORD, failures: 1 });
    expect(existsSync(keptCertPath(dir))).toBe(false);
    expect(said).toEqual([]);
  });

  it('[lpw-48.3] a refusal by the authority is recorded as one', async () => {
    const { dir, begin, placed, refused } = rig();
    const starting = begin();
    (await placed()).reject(new AcmeError('not this name (test)', true));
    const message = await refused(starting);
    expect(message.startsWith(NONE)).toBe(true);
    expect(message).toContain('not this name (test)');
    expect(recordAt(dir)).toEqual({ ...RECORD, failures: 1, refused: true });
  });

  it.each([
    { label: 'for another name', make: (key: string) => mint(key, { name: OTHER_NAME }) },
    { label: 'over another key', make: (_key: string) => mint(newKey()) },
    { label: 'that has expired', make: (key: string) => mint(key, { from: FROM - DAY, to: FROM }) },
    { label: 'that is none', make: (_key: string) => 'not a certificate' },
  ])('[lpw-48.2] a certificate $label is a failure, and is not kept', async ({ make }) => {
    const { dir, keyPem, begin, placed, refused } = rig();
    const starting = begin();
    (await placed()).resolve({ certPem: make(keyPem) });
    expect((await refused(starting)).startsWith(NONE)).toBe(true);
    expect(recordAt(dir)).toEqual({ ...RECORD, failures: 1 });
    expect(existsSync(keptCertPath(dir))).toBe(false);
  });

  it('[lpw-48.2] a chain too large to keep is a failure, and is not kept', async () => {
    const { dir, keyPem, begin, placed, refused } = rig();
    const starting = begin();
    (await placed()).resolve({ certPem: chainOf(mint(keyPem), KEPT_MAX_BYTES + 1) });
    const message = await refused(starting);
    expect(message.startsWith(NONE)).toBe(true);
    expect(message).toContain('cannot be used');
    expect(message).toContain('too large');
    expect(recordAt(dir)).toEqual({ ...RECORD, failures: 1 });
    expect(existsSync(keptCertPath(dir))).toBe(false);
  });

  it('[lpw-48.2] an order that takes too long is given up', async () => {
    const { dir, begin, placed, refused, limit, fire } = rig();
    const starting = begin();
    const { request } = await placed();
    await eventually(() => expect(limit()).toBeDefined());
    expect(request.signal.aborted).toBe(false);
    fire(limit());
    expect(request.signal.aborted).toBe(true);
    expect((await refused(starting)).startsWith(NONE)).toBe(true);
    expect(recordAt(dir)).toEqual({ ...RECORD, failures: 1 });
  });

  it('[lpw-48.1] says the address of the terms, and is refused as before', async () => {
    const { begin, placed, refused, said } = rig();
    const starting = begin();
    (await placed()).reject(withTerms(new AcmeError('the authority is away (test)')));
    const message = await refused(starting);
    expect(message.startsWith(NONE)).toBe(true);
    expect(message).toContain('the authority is away (test)');
    expect(said).toEqual([TERMS_LINE]);
  });

  it('[lpw-48.1] says the address of the terms beside a certificate it cannot use', async () => {
    const { begin, placed, refused, said } = rig();
    const starting = begin();
    (await placed()).resolve({ certPem: mint(newKey()), terms: TERMS });
    expect((await refused(starting)).startsWith(NONE)).toBe(true);
    expect(said).toEqual([TERMS_LINE]);
  });
});

describe('start, what the order gave cannot be written', () => {
  /** A first start at `FROM` whose order gave a certificate, with one of its files unwritable. */
  async function unkept(write: string, terms?: string) {
    const running = rig();
    // A record that cannot be written places no order, so its fault begins after that.
    if (write !== 'state.json') running.faults.write = write;
    const starting = running.begin();
    const asked = await running.placed();
    running.faults.write = write;
    const certPem = mint(running.keyPem);
    asked.resolve({ certPem, ...(terms === undefined ? {} : { terms }) });
    return { ...running, certPem, ...(await starting) };
  }

  const FILES = [
    { label: 'certificate', write: 'cert.pem' },
    { label: 'record', write: 'state.json' },
  ];

  it.each(FILES)('[lpw-48.1] says the address of the terms when its $label cannot be kept', async ({
    write,
  }) => {
    const { certified, certPem, keyPem, said } = await unkept(write, TERMS);
    expect(certified).toEqual({ certPem, keyPem, named: true });
    expect(said.filter((line) => line === TERMS_LINE)).toHaveLength(1);
  });

  it.each(FILES)('[rb-194.2] serves and names it without its $label', async ({ write }) => {
    const { certified, certPem, keyPem } = await unkept(write);
    expect(certified).toEqual({ certPem, keyPem, named: true });
  });

  it.each(FILES)('[rb-194.2] warns once that the $label is unwritten', async ({ write }) => {
    const { warned, said } = await unkept(write);
    expect(warned).toEqual([`${LINE} ${NAME} could not be kept: disk full`]);
    expect(said).toHaveLength(1);
    expect(said[0]).toContain('issued, valid until');
  });

  it.each(FILES)('[rb-194.2] is looked after without its $label', async ({ write }) => {
    const running = await unkept(write);
    const { certifier, hooks, faults, wake, orders, events } = running;
    faults.write = undefined;
    certifier.keep(hooks);
    await wake(DUE - 1);
    expect(events).toEqual(['name true']);
    expect(orders).toHaveLength(1);
    await wake(DUE);
    expect(orders).toHaveLength(2);
  });

  it('[rb-194.2] lets no start ask again within 15 minutes, and says none is kept', async () => {
    const { dir, certifier } = await unkept('cert.pem');
    await certifier.stop();
    const { refused, orders } = rig({ dir, now: FROM + RETRY_FIRST_MS - 1 });
    const message = await refused();
    expect(message).toContain('none is kept');
    expect(message).toContain('can be asked again in');
    expect(orders).toEqual([]);
  });

  it('[rb-194.2] lets a start ask again after 15 minutes', async () => {
    const { dir, certifier } = await unkept('cert.pem');
    await certifier.stop();
    const { begin, placed, keyPem } = rig({ dir, now: FROM + RETRY_FIRST_MS });
    const starting = begin();
    const certPem = mint(keyPem);
    (await placed()).resolve({ certPem });
    expect((await starting).certified?.certPem).toBe(certPem);
  });
});

describe('keep, when it wakes', () => {
  it.each<{ label: string; now: number; record?: Partial<AcmeRecord>; ms: number }>([
    { label: 'nothing is near', now: FROM + DAY, ms: WAKE_MAX_MS },
    { label: 'the certificate is due in 30 s', now: DUE - 30_000, ms: 30_000 },
    { label: 'the certificate is due in 10 ms', now: DUE - 10, ms: WAKE_MIN_MS },
    { label: 'the certificate is due already', now: DUE + HOUR, ms: WAKE_MIN_MS },
    {
      label: 'the authority can be asked again in 20 s',
      now: DUE + HOUR,
      record: { failures: 1, askedAt: DUE + HOUR + 20_000 - RETRY_FIRST_MS },
      ms: 20_000,
    },
    {
      label: 'the certificate expires in 5 s',
      now: END - 5_000,
      record: { failures: 8, askedAt: END - HOUR },
      ms: 5_000,
    },
  ])('[lpw-48.1] waits $ms ms when $label', async ({ now, record, ms }) => {
    const { armed, events } = await keeping(now, record);
    expect(armed().map((timer) => timer.ms)).toEqual([ms]);
    expect(events).toEqual([]);
  });

  it('[lpw-48.3] tells the world its name at each wake, and orders nothing before due', async () => {
    const { wake, events, orders, said, warned } = await keeping(FROM + DAY);
    await wake(FROM + 2 * DAY);
    await wake(DUE - 1);
    expect(events).toEqual(['name true', 'name true']);
    expect(orders).toEqual([]);
    expect([...said, ...warned]).toEqual([]);
  });

  it('[lpw-48.1] places one order from the moment the certificate is due', async () => {
    const { dir, wake, orders, keyPem } = await keeping(DUE - 1);
    await wake(DUE);
    expect(orders).toHaveLength(1);
    const [{ request, record }] = orders;
    expect(request).toMatchObject({ directory: DIRECTORY, identifier: IDENTIFIER, keyPem });
    expect(request.accountKeyPem).toBe(readFileSync(accountPath(dir), 'utf8'));
    expect(JSON.parse(record ?? 'null')).toEqual({ ...RECORD, askedAt: DUE, failures: 1 });
  });

  it('[lpw-48.1] places no second order while one is in flight', async () => {
    const { wake, orders, events } = await keeping(DUE - 1);
    await wake(DUE);
    await wake(DUE + DAY);
    await wake(DUE + 2 * DAY);
    expect(orders).toHaveLength(1);
    expect(events).toEqual(['name true', 'name true', 'name true']);
  });

  it('[lpw-48.2] leaves the record of an order in flight alone when the clock goes back', async () => {
    const { dir, keyPem, wake, placed, settle } = await keeping(DUE - 1);
    await wake(DUE);
    const asked = await placed();
    await wake(DUE - HOUR);
    expect(readFileSync(statePath(dir), 'utf8')).toBe(asked.record);
    asked.resolve({ certPem: mint(keyPem, { from: DUE, to: DUE + 60 * DAY }) });
    await settle();
    expect(recordAt(dir)).toEqual({ ...RECORD, askedAt: DUE });
  });
});

describe('keep, a renewal', () => {
  const RENEWED = { from: DUE, to: DUE + 60 * DAY };

  it('[lpw-48.1] says the address of the terms of an account it made anew, once', async () => {
    const { keyPem, wake, placed, settle, said, warned } = await keeping(DUE - 1);
    await wake(DUE);
    (await placed()).resolve({ certPem: mint(keyPem, RENEWED), terms: TERMS });
    await settle();
    expect(said.filter((line) => line === TERMS_LINE)).toHaveLength(1);
    expect(said.filter((line) => line.includes('renewed'))).toHaveLength(1);
    expect(said).toHaveLength(2);
    expect(warned).toEqual([]);
  });

  async function renewed() {
    const running = await keeping(DUE - 1);
    await running.wake(DUE);
    const newPem = mint(running.keyPem, RENEWED);
    (await running.placed()).resolve({ certPem: newPem });
    await eventually(() => expect(running.events).toHaveLength(3));
    await running.settle();
    return { ...running, newPem };
  }

  it('[lpw-48.1] serves the new certificate, then names it, without another wake', async () => {
    const { events, served, newPem, keyPem } = await renewed();
    expect(events).toEqual(['name true', 'serve', 'name true']);
    expect(served).toEqual([{ certPem: newPem, keyPem }]);
  });

  it('[lpw-48.1] keeps the new certificate, clears the record and says so', async () => {
    const { dir, newPem, said, warned } = await renewed();
    expect(readFileSync(keptCertPath(dir), 'utf8')).toBe(newPem);
    expect(recordAt(dir)).toEqual({ ...RECORD, askedAt: DUE });
    const lines = said.filter((line) => line.includes('renewed'));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(NAME);
    expect(warned).toEqual([]);
  });

  it("[lpw-48.1] goes by the new certificate's dates from then on", async () => {
    const { wake, orders, events, warned } = await renewed();
    await wake(END + DAY);
    expect(events.at(-1)).toBe('name true');
    expect(warned).toEqual([]);
    await wake(DUE + 40 * DAY - 1);
    expect(orders).toHaveLength(1);
    await wake(DUE + 40 * DAY);
    expect(orders).toHaveLength(2);
  });

  it('[lpw-48.4] is what the next start serves', async () => {
    const { dir, newPem, keyPem, certifier } = await renewed();
    await certifier.stop();
    const next = rig({ dir, now: END + DAY });
    expect(await next.certifier.start()).toEqual({ certPem: newPem, keyPem, named: true });
    expect(next.orders).toEqual([]);
  });

  // Each falls due within its wait, so the spacing alone holds the next order back, and over a
  // tenth of its life after it was asked for, so the spacing is the usual one.
  it.each([
    {
      label: 'an hour',
      // 6 hours, due 40 minutes after it was asked for.
      life: { from: DUE - 200 * MINUTE, to: DUE + 160 * MINUTE },
      wait: ISSUED_WAIT_MAX_MS,
    },
    {
      label: "a third of a short certificate's life",
      // 2 hours, due 20 minutes after it was asked for.
      life: { from: DUE - 60 * MINUTE, to: DUE + 60 * MINUTE },
      wait: 40 * MINUTE,
    },
  ])('[lpw-48.2] is followed by no order for $label', async ({ life, wait }) => {
    const { wake, placed, orders, keyPem, settle, warned } = await keeping(DUE - 1);
    await wake(DUE);
    (await placed()).resolve({ certPem: mint(keyPem, life) });
    await settle();
    await wake(DUE + wait - 1);
    expect(orders).toHaveLength(1);
    await wake(DUE + wait);
    expect(orders).toHaveLength(2);
    expect(warned).toEqual([]);
  });
});

describe('a certificate that is due too soon after it is issued', () => {
  /** 90 days, of which 70 are gone by this computer's clock. */
  const LIFE = { from: FROM, to: FROM + 90 * DAY };
  const LATE = FROM + 70 * DAY;

  /** No order until a day after the one asked at `LATE`, and then one. */
  async function expectNextADayLater({ wake, orders }: ReturnType<typeof rig>): Promise<void> {
    const before = orders.length;
    for (const now of [LATE + HOUR, LATE + 2 * HOUR, LATE + RETRY_MAX_MS - 1]) {
      await wake(now);
      expect(orders, `${(now - LATE) / HOUR} hours later`).toHaveLength(before);
    }
    await wake(LATE + RETRY_MAX_MS);
    expect(orders).toHaveLength(before + 1);
  }

  function expectWarnedOfTheClock(warned: readonly string[]): void {
    expect(warned).toHaveLength(1);
    expect(warned[0]).toContain(NAME);
    expect(warned[0]).toContain('clock');
  }

  /** A renewal at `LATE` that gave the dates of the certificate held again. */
  async function renewed() {
    const running = await keeping(LATE, {}, { to: LIFE.to });
    await running.wake(LATE);
    const newPem = mint(running.keyPem, LIFE);
    (await running.placed()).resolve({ certPem: newPem });
    await running.settle();
    return { ...running, newPem };
  }

  it('[lpw-48.1] is served, kept and named by a renewal as any other', async () => {
    const { dir, keyPem, newPem, events, served, said } = await renewed();
    expect(events).toEqual(['name true', 'serve', 'name true']);
    expect(served).toEqual([{ certPem: newPem, keyPem }]);
    expect(readFileSync(keptCertPath(dir), 'utf8')).toBe(newPem);
    expect(recordAt(dir)).toEqual({ ...RECORD, askedAt: LATE });
    expect(said.filter((line) => line.includes('renewed'))).toHaveLength(1);
  });

  it('[lpw-48.2] is warned of once by a renewal, naming the clock', async () => {
    const { wake, warned } = await renewed();
    expectWarnedOfTheClock(warned);
    await wake(LATE + MINUTE);
    expect(warned).toHaveLength(1);
  });

  it('[lpw-48.2] is followed by no order for a day after a renewal', async () => {
    await expectNextADayLater(await renewed());
  });

  it('[lpw-48.2] is one whose due time is the very time it was asked for', async () => {
    const { wake, placed, settle, keyPem, orders, warned } = await keeping(DUE - 1);
    await wake(DUE);
    (await placed()).resolve({ certPem: mint(keyPem) });
    await settle();
    expectWarnedOfTheClock(warned);
    await wake(DUE + ISSUED_WAIT_MAX_MS);
    expect(orders).toHaveLength(1);
  });

  /** A first start at `now` whose order gave a certificate of `life`. */
  async function begun(life = LIFE, now = LATE) {
    const running = rig({ now });
    const starting = running.begin();
    const certPem = mint(running.keyPem, life);
    (await running.placed()).resolve({ certPem });
    return { ...running, certPem, ...(await starting) };
  }

  it('[lpw-48.1] is what a start resolves with, warned of once', async () => {
    const { certPem, keyPem, certified, warned } = await begun();
    expect(certified).toEqual({ certPem, keyPem, named: true });
    expectWarnedOfTheClock(warned);
  });

  it('[lpw-48.2] is followed by no order for a day after a start', async () => {
    const running = await begun();
    running.certifier.keep(running.hooks);
    await expectNextADayLater(running);
  });

  it('[lpw-48.2] is followed by no order for that day when the server starts again', async () => {
    const { dir, certifier } = await begun();
    await certifier.stop();
    const again = rig({ dir, now: LATE + MINUTE });
    await again.certifier.start();
    again.certifier.keep(again.hooks);
    await expectNextADayLater(again);
  });

  /** A day's certificate, asked for with 7 of its hours left. */
  const SHORT = { from: FROM, to: FROM + DAY };
  const SHORT_ASKED = FROM + 17 * HOUR;
  const SHORT_NEXT = SHORT_ASKED + 3.5 * HOUR;

  /** No order a millisecond before `next`, and one then. */
  async function expectNextAt({ wake, orders }: ReturnType<typeof rig>, next: number) {
    const before = orders.length;
    await wake(next - 1);
    expect(orders).toHaveLength(before);
    await wake(next);
    expect(orders).toHaveLength(before + 1);
  }

  it('[lpw-48.2] is followed by an order when half of what was left of it is gone', async () => {
    const running = await begun(SHORT, SHORT_ASKED);
    running.certifier.keep(running.hooks);
    await expectNextAt(running, SHORT_NEXT);
  });

  it('[lpw-48.2] is warned of once when it is short, naming the clock', async () => {
    const { certifier, hooks, wake, warned } = await begun(SHORT, SHORT_ASKED);
    expectWarnedOfTheClock(warned);
    certifier.keep(hooks);
    await wake(SHORT_ASKED + MINUTE);
    expect(warned).toHaveLength(1);
  });

  it('[lpw-48.2] is followed by no order sooner than any other, however short', async () => {
    const asked = FROM + 60 * MINUTE;
    const running = await begun({ from: FROM, to: FROM + 90 * MINUTE }, asked);
    running.certifier.keep(running.hooks);
    await expectNextAt(running, asked + 30 * MINUTE);
  });

  it('[lpw-48.2] is followed by an order at the same time when the server starts again', async () => {
    const { dir, certifier } = await begun(SHORT, SHORT_ASKED);
    await certifier.stop();
    const again = rig({ dir, now: SHORT_ASKED + 5 * MINUTE });
    await again.certifier.start();
    again.certifier.keep(again.hooks);
    await expectNextAt(again, SHORT_NEXT);
  });

  /** The day's certificate asked for a tenth of its life before it is due: the next order waits
   *  for half of the 624 minutes left of it then, which is past the time it is due. */
  const SHORT_DUE = FROM + 16 * HOUR;
  const NEAR_ASKED = SHORT_DUE - 144 * MINUTE;
  const NEAR_NEXT = NEAR_ASKED + 312 * MINUTE;

  /** No order just after the certificate asked for at `NEAR_ASKED` is due; one at `NEAR_NEXT`. */
  async function expectHeldBack(running: ReturnType<typeof rig>): Promise<void> {
    const before = running.orders.length;
    await running.wake(SHORT_DUE + 1);
    expect(running.orders).toHaveLength(before);
    await expectNextAt(running, NEAR_NEXT);
  }

  it.each([
    { label: '30 days', life: { from: FROM, to: END }, asked: DUE - 3 * DAY },
    { label: 'a day', life: SHORT, asked: NEAR_ASKED },
  ])('[rb-194.4] warns of the clock from a tenth of $label before due', async ({ life, asked }) => {
    expectWarnedOfTheClock((await begun(life, asked)).warned);
    expect((await begun(life, asked - 1)).warned).toEqual([]);
  });

  it('[rb-194.4] says it is due too soon, and the earliest time of the next order', async () => {
    const { warned } = await begun(SHORT, NEAR_ASKED);
    expect(warned).toEqual([
      `${LINE} ${NAME} is due for renewal too soon after it was issued: is this computer's clock right? The next is asked for in 312 minutes at the earliest`,
    ]);
  });

  it('[rb-194.4] holds the next order back after a start, and warns no more', async () => {
    const running = await begun(SHORT, NEAR_ASKED);
    running.certifier.keep(running.hooks);
    await expectHeldBack(running);
    expectWarnedOfTheClock(running.warned);
  });

  it('[rb-194.4] asks at the due time when asked for a moment earlier than that', async () => {
    const running = await begun(SHORT, NEAR_ASKED - 1);
    running.certifier.keep(running.hooks);
    await expectNextAt(running, SHORT_DUE);
  });

  it('[rb-194.4] holds the next order back after a renewal, and warns once', async () => {
    // The certificate held lives 20 hours, so it is due 13 h 20 min after FROM: before NEAR_ASKED.
    const running = await keeping(NEAR_ASKED, {}, { to: FROM + 20 * HOUR });
    await running.wake(NEAR_ASKED);
    (await running.placed()).resolve({ certPem: mint(running.keyPem, SHORT) });
    await running.settle();
    expectWarnedOfTheClock(running.warned);
    await expectHeldBack(running);
    expect(running.warned).toHaveLength(1);
  });

  it('[rb-194.4] holds the next order back when the server starts again', async () => {
    const { dir, certifier } = await begun(SHORT, NEAR_ASKED);
    await certifier.stop();
    const again = rig({ dir, now: NEAR_ASKED + MINUTE });
    await again.certifier.start();
    again.certifier.keep(again.hooks);
    await expectHeldBack(again);
  });

  it('[rb-194.4] holds the next order back for a day at the most', async () => {
    const asked = FROM + 60 * DAY - HOUR;
    const running = await begun(LIFE, asked);
    running.certifier.keep(running.hooks);
    await expectNextAt(running, asked + RETRY_MAX_MS);
  });
});

describe('keep, a renewal that fails', () => {
  it('[lpw-48.2] warns with the reason and leaves what is served', async () => {
    const { dir, certPem, wake, placed, settle, events, warned, said } = await keeping(DUE - 1);
    await wake(DUE);
    (await placed()).reject(new AcmeError('the authority is away (test)'));
    await settle();
    expect(warned).toHaveLength(1);
    expect(warned[0].startsWith(NOT_RENEWED)).toBe(true);
    expect(warned[0]).toContain('the authority is away (test)');
    expect(events).toEqual(['name true']);
    expect(said).toEqual([]);
    expect(readFileSync(keptCertPath(dir), 'utf8')).toBe(certPem);
    expect(recordAt(dir)).toEqual({ ...RECORD, askedAt: DUE, failures: 1 });
    await wake(DUE + MINUTE);
    expect(events).toEqual(['name true', 'name true']);
  });

  it.each([
    { label: 'fails', refused: false },
    { label: 'is refused', refused: true },
  ])('[lpw-48.1] says the address of the terms once when it $label', async ({ refused }) => {
    const { wake, placed, settle, said, warned } = await keeping(DUE - 1);
    await wake(DUE);
    (await placed()).reject(withTerms(new AcmeError('no (test)', refused)));
    await settle();
    expect(said).toEqual([TERMS_LINE]);
    expect(warned).toHaveLength(1);
    expect(warned[0].startsWith(NOT_RENEWED)).toBe(true);
  });

  it.each([
    { label: 'for another name', make: (key: string) => mint(key, { name: OTHER_NAME }) },
    { label: 'over another key', make: (_key: string) => mint(newKey()) },
    { label: 'too large to keep', make: (key: string) => chainOf(mint(key), KEPT_MAX_BYTES + 1) },
  ])('[lpw-48.2] serves no certificate $label', async ({ make }) => {
    const { dir, certPem, keyPem, wake, placed, settle, served, warned } = await keeping(DUE - 1);
    await wake(DUE);
    (await placed()).resolve({ certPem: make(keyPem) });
    await settle();
    expect(served).toEqual([]);
    expect(warned).toHaveLength(1);
    expect(warned[0].startsWith(NOT_RENEWED)).toBe(true);
    expect(readFileSync(keptCertPath(dir), 'utf8')).toBe(certPem);
    expect(recordAt(dir)).toEqual({ ...RECORD, askedAt: DUE, failures: 1 });
  });

  it('[lpw-48.2] asks again after 15 minutes, then twice as long each time, to a day', async () => {
    const { wake, placed, orders, settle } = await keeping(DUE - 1);
    const minutes = [15, 30, 60, 120, 240, 480, 960, 1440, 1440];
    expect(minutes[0] * MINUTE).toBe(RETRY_FIRST_MS);
    expect(minutes[8] * MINUTE).toBe(RETRY_MAX_MS);
    let asked = DUE;
    await wake(asked);
    for (const [index, wait] of minutes.entries()) {
      (await placed(index + 1)).reject(new AcmeError('away (test)'));
      await settle();
      asked += wait * MINUTE;
      await wake(asked - 1);
      expect(orders, `before ${wait} minutes`).toHaveLength(index + 1);
      await wake(asked);
      expect(orders, `after ${wait} minutes`).toHaveLength(index + 2);
    }
  }, 20_000);

  it('[lpw-48.2] gives up an order that takes too long', async () => {
    const { wake, placed, settle, limit, fire, warned, served } = await keeping(DUE - 1);
    await wake(DUE);
    const { request } = await placed();
    fire(limit());
    expect(request.signal.aborted).toBe(true);
    await settle();
    expect(warned).toHaveLength(1);
    expect(warned[0].startsWith(NOT_RENEWED)).toBe(true);
    expect(served).toEqual([]);
  });

  it('[lpw-48.2] counts from now when the last ask is in the future', async () => {
    const { dir, wake, orders } = await keeping(DUE, { askedAt: DUE + 5 * DAY, failures: 1 });
    await wake(DUE);
    expect(recordAt(dir)).toEqual({ ...RECORD, askedAt: DUE, failures: 1 });
    await wake(DUE + RETRY_FIRST_MS - 1);
    expect(orders).toEqual([]);
    expect(recordAt(dir).askedAt).toBe(DUE);
    await wake(DUE + RETRY_FIRST_MS);
    expect(orders).toHaveLength(1);
  });
});

describe('keep, the name', () => {
  async function refusedRenewal() {
    const running = await keeping(DUE - 1);
    await running.wake(DUE);
    (await running.placed()).reject(new AcmeError('not this name (test)', true));
    await running.settle();
    return running;
  }

  it('[lpw-48.3] is withdrawn at once when the authority refuses, and stays so', async () => {
    const { dir, certPem, wake, events, warned } = await refusedRenewal();
    expect(events).toEqual(['name true', 'name false']);
    expect(warned).toHaveLength(1);
    expect(warned[0].startsWith(NOT_RENEWED)).toBe(true);
    expect(warned[0]).toContain('not this name (test)');
    expect(recordAt(dir)).toEqual({ ...RECORD, askedAt: DUE, failures: 1, refused: true });
    expect(readFileSync(keptCertPath(dir), 'utf8')).toBe(certPem);
    await wake(DUE + MINUTE);
    expect(events).toEqual(['name true', 'name false', 'name false']);
  });

  it('[lpw-48.3] stays withdrawn through a failure that is no refusal', async () => {
    const { dir, wake, placed, settle, events } = await refusedRenewal();
    await wake(DUE + RETRY_FIRST_MS);
    (await placed(2)).reject(new AcmeError('away (test)'));
    await settle();
    expect(recordAt(dir).refused).toBe(true);
    await wake(DUE + RETRY_FIRST_MS + MINUTE);
    expect(events.slice(1).filter((event) => event !== 'name false')).toEqual([]);
  });

  it('[lpw-48.3] is given back when a later order succeeds', async () => {
    const { dir, keyPem, wake, placed, settle, events } = await refusedRenewal();
    await wake(DUE + RETRY_FIRST_MS);
    (await placed(2)).resolve({ certPem: mint(keyPem, { from: DUE, to: DUE + 60 * DAY }) });
    await settle();
    expect(events.slice(-2)).toEqual(['serve', 'name true']);
    expect(recordAt(dir).refused).toBe(false);
    await wake(DUE + DAY);
    expect(events.at(-1)).toBe('name true');
  });

  it('[lpw-48.3] is withdrawn from the moment the certificate expires, warned once', async () => {
    const waiting = { askedAt: END - 1, failures: 1 };
    const { wake, events, warned, served } = await keeping(END - 1, waiting);
    await wake(END - 1);
    expect(events).toEqual(['name true']);
    expect(warned).toEqual([]);
    await wake(END);
    await wake(END + MINUTE);
    expect(events).toEqual(['name true', 'name false', 'name false']);
    expect(warned.filter((line) => line.includes('has expired'))).toHaveLength(1);
    expect(served).toEqual([]);
  });

  it('[lpw-48.3] is given back when an expired certificate is renewed', async () => {
    const waiting = { askedAt: END - RETRY_FIRST_MS, failures: 1 };
    const { keyPem, wake, placed, settle, events } = await keeping(END - 1, waiting);
    await wake(END);
    (await placed()).resolve({ certPem: mint(keyPem, { from: END, to: END + 30 * DAY }) });
    await settle();
    expect(events).toEqual(['name false', 'serve', 'name true']);
  });

  it('[lpw-48.3] is told again at the next wake when the world was not told', async () => {
    const { wake, faults, events, warned } = await keeping(FROM + DAY);
    faults.name = () => Promise.reject(new Error('the host is busy (test)'));
    await wake(FROM + DAY + MINUTE);
    expect(events).toEqual(['name true']);
    expect(warned).toHaveLength(1);
    faults.name = undefined;
    await wake(FROM + DAY + 2 * MINUTE);
    expect(events).toEqual(['name true', 'name true']);
    expect(warned).toHaveLength(1);
  });
});

describe('keep, the name is told one call at a time', () => {
  const NEXT_END = DUE + 60 * DAY;

  /** A renewal in flight, and the telling of the next wake, at `now`, held open. */
  async function telling(now: number) {
    const running = await keeping(DUE - 1);
    await running.wake(DUE);
    const asked = await running.placed();
    const tellings = holdNames(running.faults);
    running.clock.now = now;
    running.fire(running.armed()[0]);
    await eventually(() => expect(tellings).toHaveLength(1));
    return { ...running, asked, tellings };
  }

  it('[lpw-48.3] gives the name back only once its withdrawal has ended', async () => {
    const { asked, tellings, keyPem, events, settle } = await telling(END);
    asked.resolve({ certPem: mint(keyPem, { from: END, to: END + 30 * DAY }) });
    await eventually(() => expect(events).toContain('serve'));
    await settle();
    expect(events).toEqual(['name true', 'name false', 'serve']);
    tellings[0].resolve();
    await eventually(() => expect(tellings).toHaveLength(2));
    tellings[1].resolve();
    await settle();
    expect(events).toEqual(['name true', 'name false', 'serve', 'name true']);
  });

  it.each([
    { label: 'was taken', taken: true },
    { label: 'was not taken', taken: false },
  ])('[lpw-48.3] withdraws the name once the telling before $label', async ({ taken }) => {
    const { asked, tellings, events, warned, settle } = await telling(DUE + MINUTE);
    asked.reject(new AcmeError('not this name (test)', true));
    await eventually(() => expect(warned).toHaveLength(1));
    await settle();
    expect(events).toEqual(['name true', 'name true']);
    if (taken) tellings[0].resolve();
    else tellings[0].reject(new Error('the host is busy (test)'));
    await eventually(() => expect(tellings).toHaveLength(2));
    expect(events).toEqual(['name true', 'name true', 'name false']);
    tellings[1].resolve();
    await settle();
  });

  it('[lpw-48.3] tells what holds when the call is made, not when it fell due', async () => {
    const { asked, tellings, keyPem, clock, events, settle } = await telling(DUE + MINUTE);
    asked.resolve({ certPem: mint(keyPem, { from: DUE, to: NEXT_END }) });
    await eventually(() => expect(events).toContain('serve'));
    await settle();
    clock.now = NEXT_END;
    tellings[0].resolve();
    await eventually(() => expect(tellings).toHaveLength(2));
    expect(events).toEqual(['name true', 'name true', 'serve', 'name false']);
    tellings[1].resolve();
    await settle();
  });

  it('[lpw-48.3] makes one call for all that fell due while one was open', async () => {
    const running = await keeping(FROM + DAY);
    const { armed, fire, clock, settle, events, faults, orders } = running;
    const tellings = holdNames(faults);
    fire(armed()[0]);
    await eventually(() => expect(tellings).toHaveLength(1));
    await settle();
    for (let count = 0; count < 3; count += 1) {
      clock.now += MINUTE;
      fire(armed()[0]);
      await settle();
    }
    expect(events).toEqual(['name true']);
    tellings[0].resolve();
    await eventually(() => expect(tellings).toHaveLength(2));
    tellings[1].resolve();
    await settle();
    expect(events).toEqual(['name true', 'name true']);
    expect(orders).toEqual([]);
  });

  it('[lpw-48.2] never makes the call that was waiting when it was stopped', async () => {
    const { asked, tellings, keyPem, events, settle, certifier } = await telling(DUE + MINUTE);
    asked.resolve({ certPem: mint(keyPem, { from: DUE, to: NEXT_END }) });
    await eventually(() => expect(events).toContain('serve'));
    await settle();
    const stopping = certifier.stop();
    tellings[0].resolve();
    await settle();
    expect(events).toEqual(['name true', 'name true', 'serve']);
    await stopping;
  });
});

describe('keep, what is said of an expiry', () => {
  const EXPIRED = `${LINE} ${NAME} has expired and is still served`;
  const WITHDRAWN = `the world no longer lists ${NAME}`;

  /** The loop a millisecond before the expiry, over an ask that holds back every order of a test
   *  that does not say otherwise. */
  async function expiring(record: Partial<AcmeRecord> = {}) {
    const running = await keeping(END - 1, { askedAt: END - 1, failures: 1, ...record });
    /** Run the wake at `now` with its telling left open. */
    const wakeOpen = async (now: number): Promise<void> => {
      running.clock.now = now;
      running.fire(running.armed()[0]);
      await running.settle();
    };
    return { ...running, wakeOpen };
  }

  it('[rb-194.5] says the name is gone once the world has answered, and both once', async () => {
    const { wakeOpen, wake, faults, settle, warned } = await expiring();
    const tellings = holdNames(faults);
    await wakeOpen(END);
    expect(tellings).toHaveLength(1);
    expect(warned).toEqual([EXPIRED]);
    tellings[0].resolve();
    await settle();
    expect(warned).toEqual([EXPIRED, WITHDRAWN]);
    faults.name = undefined;
    await wake(END + MINUTE);
    expect(warned).toEqual([EXPIRED, WITHDRAWN]);
  });

  it('[rb-194.5] does not say the name is gone until a telling succeeds', async () => {
    const { wake, faults, warned } = await expiring();
    faults.name = () => Promise.reject(new Error('the host is busy (test)'));
    await wake(END);
    expect(warned).toContain(EXPIRED);
    expect(warned).not.toContain(WITHDRAWN);
    faults.name = undefined;
    await wake(END + MINUTE);
    await wake(END + 2 * MINUTE);
    expect(warned.filter((line) => line === WITHDRAWN)).toHaveLength(1);
    expect(warned.filter((line) => line === EXPIRED)).toHaveLength(1);
  });

  it('[rb-194.5] does not take the answer to a listing for a withdrawal', async () => {
    const { wakeOpen, faults, settle, events, warned } = await expiring();
    const tellings = holdNames(faults);
    await wakeOpen(END - 1);
    await wakeOpen(END);
    tellings[0].resolve();
    await eventually(() => expect(tellings).toHaveLength(2));
    await settle();
    expect(events).toEqual(['name true', 'name false']);
    expect(warned).toEqual([EXPIRED]);
    tellings[1].resolve();
    await settle();
    expect(warned).toEqual([EXPIRED, WITHDRAWN]);
  });

  it('[rb-194.5] says both at the expiry of a name a refusal withdrew before', async () => {
    const { wake, events, warned } = await expiring({ refused: true });
    await wake(END - 1);
    expect(events).toEqual(['name false']);
    expect(warned).toEqual([]);
    await wake(END);
    await wake(END + MINUTE);
    expect(warned).toEqual([EXPIRED, WITHDRAWN]);
  });

  it('[rb-194.5] does not count a withdrawal made before the expiry', async () => {
    const { wakeOpen, faults, clock, settle, events, warned } = await expiring({ refused: true });
    const tellings = holdNames(faults);
    await wakeOpen(END - 1);
    expect(events).toEqual(['name false']);
    clock.now = END;
    tellings[0].resolve();
    await settle();
    expect(warned).toEqual([]);
    await wakeOpen(END);
    expect(warned).toEqual([EXPIRED]);
    tellings[1].resolve();
    await settle();
    expect(warned).toEqual([EXPIRED, WITHDRAWN]);
  });

  it('[rb-194.5] never says the name is gone when a renewal gives it back', async () => {
    const allowed = { askedAt: END - RETRY_FIRST_MS };
    const { wakeOpen, faults, placed, keyPem, settle, events, warned } = await expiring(allowed);
    const tellings = holdNames(faults);
    await wakeOpen(END);
    (await placed()).resolve({ certPem: mint(keyPem, { from: END, to: END + 30 * DAY }) });
    await eventually(() => expect(events).toContain('serve'));
    await settle();
    tellings[0].resolve();
    await eventually(() => expect(tellings).toHaveLength(2));
    tellings[1].resolve();
    await settle();
    expect(events).toEqual(['name false', 'serve', 'name true']);
    expect(warned).toEqual([EXPIRED]);
  });

  it('[rb-194.5] never says the name is gone after a stop', async () => {
    const { wakeOpen, faults, certifier, settle, warned } = await expiring();
    const tellings = holdNames(faults);
    await wakeOpen(END);
    const stopping = certifier.stop();
    tellings[0].resolve();
    await stopping;
    await settle();
    expect(warned).toEqual([EXPIRED]);
  });

  it('[rb-194.5] does not say the name is gone when the clock went back and it is listed', async () => {
    const { wakeOpen, wake, faults, clock, settle, events, warned } = await expiring();
    const tellings = holdNames(faults);
    await wakeOpen(END - 1);
    await wakeOpen(END);
    clock.now = END - 1;
    tellings[0].resolve();
    await eventually(() => expect(tellings).toHaveLength(2));
    tellings[1].resolve();
    await settle();
    expect(events).toEqual(['name true', 'name true']);
    expect(warned).toEqual([EXPIRED]);
    faults.name = undefined;
    await wake(END);
    expect(warned).toEqual([EXPIRED, WITHDRAWN]);
  });
});

describe('keep, a telling the world is slow to answer', () => {
  type Running = Awaited<ReturnType<typeof keeping>>;

  /** Hold every telling open from now on, and count those that are open at once. */
  function holdAndCount({ faults }: Running) {
    const tellings = holdNames(faults);
    const hold = faults.name;
    let open = 0;
    let most = 0;
    faults.name = async () => {
      open += 1;
      most = Math.max(most, open);
      try {
        await hold?.();
      } finally {
        open -= 1;
      }
    };
    return { tellings, open: () => open, most: () => most };
  }

  /** The telling of the wake at `now`, held open. */
  async function slowWake(before: number, now: number) {
    const running = await keeping(before);
    const names = holdAndCount(running);
    running.clock.now = now;
    running.fire(running.armed()[0]);
    await eventually(() => expect(names.tellings).toHaveLength(1));
    return { ...running, ...names };
  }

  /** The first renewal's order, in flight since DUE, and every telling from then on held open. */
  async function slowRenewal() {
    const running = await keeping(DUE - 1);
    await running.wake(DUE);
    const asked = await running.placed();
    return { ...running, asked, ...holdAndCount(running) };
  }

  /** Settle the tellings a test leaves open, and end the certifier with its order. */
  async function end({ certifier }: Running, tellings: readonly Telling[]): Promise<void> {
    const stopping = certifier.stop();
    for (const telling of tellings) telling.resolve();
    await stopping;
  }

  it('[ci-fix-20261226T1710.1] places the order that is due while the telling is open', async () => {
    const running = await slowWake(DUE - 1, DUE);
    const { placed, orders, events, tellings, open } = running;
    await placed();
    expect(orders).toHaveLength(1);
    expect(open()).toBe(1);
    expect(events).toEqual(['name true']);
    await end(running, tellings);
  });

  it('[ci-fix-20261226T1710.2] arms the next wake while the telling is open', async () => {
    const running = await slowWake(FROM + DAY, FROM + DAY);
    const { armed, fire, clock, settle, events, tellings, open } = running;
    await settle();
    expect(armed()).toHaveLength(1);
    clock.now += MINUTE;
    fire(armed()[0]);
    await settle();
    expect(armed()).toHaveLength(1);
    expect(open()).toBe(1);
    expect(events).toEqual(['name true']);
    await end(running, tellings);
  });

  it('[ci-fix-20261226T1710.2] warns of the expiry while the telling is open and an order is in flight', async () => {
    const running = await slowWake(DUE - 1, DUE);
    const { armed, fire, clock, placed, settle, orders, warned, events, tellings, open } = running;
    await eventually(() => expect(armed()).toHaveLength(1));
    await placed();
    clock.now = END;
    fire(armed()[0]);
    await settle();
    expect(warned.filter((line) => line.includes('has expired'))).toHaveLength(1);
    expect(open()).toBe(1);
    expect(events).toEqual(['name true']);
    expect(orders).toHaveLength(1);
    expect(armed()).toHaveLength(1);
    await end(running, tellings);
  });

  it('[ci-fix-20261226T1710.3] places the next order while the telling after a refused renewal is open', async () => {
    const running = await slowRenewal();
    const { asked, armed, fire, clock, placed, settle, orders, events, tellings, open } = running;
    asked.reject(new AcmeError('not this name (test)', true));
    await eventually(() => expect(tellings).toHaveLength(1));
    await settle();
    clock.now = DUE + RETRY_FIRST_MS;
    fire(armed()[0]);
    await placed(2);
    expect(orders).toHaveLength(2);
    expect(open()).toBe(1);
    expect(events).toEqual(['name true', 'name false']);
    await end(running, tellings);
  });

  it('[ci-fix-20261226T1710.3] places the next order while the telling after a renewal is open', async () => {
    const running = await slowRenewal();
    const { asked, keyPem, armed, fire, clock, placed, settle, orders, events } = running;
    asked.resolve({ certPem: mint(keyPem, { from: DUE, to: DUE + 3 * DAY }) });
    await eventually(() => expect(running.tellings).toHaveLength(1));
    await settle();
    // Two thirds of the three days are gone, so it is due; the ask at DUE gave a certificate, so
    // the next is allowed from ISSUED_WAIT_MAX_MS (less than a third of the life) after it.
    clock.now = DUE + 2 * DAY;
    fire(armed()[0]);
    await placed(2);
    expect(orders).toHaveLength(2);
    expect(running.open()).toBe(1);
    expect(events).toEqual(['name true', 'serve', 'name true']);
    await end(running, running.tellings);
  });

  it('[ci-fix-20261226T1710.4] never has two tellings open, and makes the one that fell due once, after the open one', async () => {
    const running = await slowWake(DUE - 1, DUE);
    const { armed, fire, clock, placed, settle, events, warned, tellings, open, most } = running;
    const wakeAgain = async (): Promise<void> => {
      clock.now += MINUTE;
      fire(armed()[0]);
      await settle();
      expect(events).toEqual(['name true']);
    };
    await settle();
    await wakeAgain();
    await wakeAgain();
    (await placed()).reject(new AcmeError('not this name (test)', true));
    await eventually(() => expect(warned).toHaveLength(1));
    await settle();
    await wakeAgain();
    expect(open()).toBe(1);
    tellings[0].resolve();
    await eventually(() => expect(tellings).toHaveLength(2));
    await settle();
    expect(events).toEqual(['name true', 'name false']);
    tellings[1].resolve();
    await settle();
    expect(events).toEqual(['name true', 'name false']);
    expect(open()).toBe(0);
    expect(most()).toBe(1);
    await end(running, tellings);
  });
});

describe('keep, a fault it goes on after', () => {
  it.each([
    { label: 'the certificate', write: 'cert.pem' },
    { label: 'the record', write: 'state.json' },
    // Every path ends in nothing.
    { label: 'either file', write: '' },
  ])('[lpw-48.3] the name given back stays when a renewal cannot write: $label', async (fault) => {
    const refusedBefore = { failures: 1, refused: true, askedAt: DUE - DAY };
    const running = await keeping(DUE - 1, refusedBefore);
    const { keyPem, wake, placed, settle, faults, events, warned } = running;
    await wake(DUE);
    const asked = await placed();
    faults.write = fault.write;
    asked.resolve({ certPem: mint(keyPem, { from: DUE, to: DUE + 60 * DAY }) });
    await settle();
    expect(warned.length).toBeGreaterThan(0);
    expect(events).toEqual(['name false', 'serve', 'name true']);
    await wake(DUE + MINUTE);
    expect(events).toEqual(['name false', 'serve', 'name true', 'name true']);
  });

  it('[lpw-48.3] a refusal that cannot be recorded still withdraws the name', async () => {
    const { wake, placed, settle, faults, events } = await keeping(DUE - 1);
    await wake(DUE);
    const asked = await placed();
    faults.write = 'state.json';
    asked.reject(new AcmeError('not this name (test)', true));
    await settle();
    expect(events).toEqual(['name true', 'name false']);
    await wake(DUE + MINUTE);
    expect(events).toEqual(['name true', 'name false', 'name false']);
  });

  it('[lpw-48.2] a certificate the listener does not take is warned', async () => {
    const { keyPem, wake, placed, settle, faults, warned, events } = await keeping(DUE - 1);
    faults.serve = new Error('no server (test)');
    await wake(DUE);
    (await placed()).resolve({ certPem: mint(keyPem, { from: DUE, to: DUE + 60 * DAY }) });
    await settle();
    expect(events).toContain('serve');
    expect(warned.length).toBeGreaterThan(0);
    const before = events.length;
    await wake(DUE + MINUTE);
    expect(events.length).toBeGreaterThan(before);
  });

  it('[lpw-48.2] a record that cannot be written is warned and places no order', async () => {
    const { wake, placed, faults, warned, orders } = await keeping(DUE - 1);
    faults.write = 'state.json';
    await wake(DUE);
    expect(orders).toEqual([]);
    expect(warned.length).toBeGreaterThan(0);
    faults.write = undefined;
    await wake(DUE + RETRY_FIRST_MS);
    await placed();
    expect(orders).toHaveLength(1);
  });

  it('[lpw-48.2] a record that could not be written is no ask: the next wake orders', async () => {
    const { wake, faults, orders } = await keeping(DUE - 1);
    faults.write = 'state.json';
    await wake(DUE);
    expect(orders).toEqual([]);
    faults.write = undefined;
    await wake(DUE + MINUTE);
    expect(orders).toHaveLength(1);
    const counted = { ...RECORD, askedAt: DUE + MINUTE, failures: 1 };
    expect(JSON.parse(orders[0].record ?? 'null')).toEqual(counted);
  });

  it('[lpw-48.2] nine records that could not be written hold back no order', async () => {
    const { wake, faults, orders } = await keeping(DUE - 1);
    faults.write = 'state.json';
    let now = DUE;
    await wake(now);
    for (let count = 0; count < 8; count += 1) {
      now += Math.min(RETRY_MAX_MS, RETRY_FIRST_MS * 2 ** count);
      await wake(now);
    }
    expect(orders).toEqual([]);
    faults.write = undefined;
    await wake(now + MINUTE);
    expect(orders).toHaveLength(1);
  });
});

describe('stop', () => {
  it('[lpw-48.2] ends the order of a start at once, and the start with it', async () => {
    const { certifier, begin, placed, said, warned } = rig();
    const starting = begin();
    const { request } = await placed();
    const stopping = certifier.stop();
    expect(request.signal.aborted).toBe(true);
    expect((await starting).error).toBeInstanceOf(Error);
    await stopping;
    expect([...said, ...warned]).toEqual([]);
  });

  it('[lpw-48.2] cancels the timer at once', async () => {
    const { certifier, armed } = await keeping(FROM + DAY);
    const stopping = certifier.stop();
    expect(armed()).toEqual([]);
    await stopping;
    expect(armed()).toEqual([]);
  });

  /** Stopped with a renewal in flight that does not heed its signal. */
  async function stoppedInFlight() {
    const running = await keeping(DUE - 1, {}, { heedsAbort: false });
    await running.wake(DUE);
    const asked = await running.placed();
    let done = false;
    const stopping = running.certifier.stop().then(() => {
      done = true;
    });
    expect(asked.request.signal.aborted).toBe(true);
    await running.settle();
    return { ...running, asked, stopping, done: () => done };
  }

  it('[lpw-48.2] waits for the order it gave up', async () => {
    const { asked, stopping, done } = await stoppedInFlight();
    expect(done()).toBe(false);
    asked.reject(new AcmeError('given up (test)', true));
    await stopping;
  });

  it.each([
    { label: 'gives a certificate', certificate: true },
    { label: 'is refused', certificate: false },
  ])('[lpw-48.2] nothing is heard of an order that $label afterwards', async ({ certificate }) => {
    const running = await stoppedInFlight();
    const { asked, stopping, settle, keyPem, events, said, warned, armed } = running;
    if (certificate) {
      asked.resolve({ certPem: mint(keyPem, { from: DUE, to: DUE + 60 * DAY }), terms: TERMS });
    } else asked.reject(new AcmeError('not this name (test)', true));
    await stopping;
    await settle();
    expect(events).toEqual(['name true']);
    expect([...said, ...warned]).toEqual([]);
    expect(armed()).toEqual([]);
  });

  it.each([
    { label: 'told', told: true },
    { label: 'not told', told: false },
  ])('[lpw-48.2] [ci-fix-20261226T1710.5] stop waits for the open telling and gives up the order placed beside it, silent when the world was $label', async ({
    told,
  }) => {
    const running = await keeping(DUE - 1);
    const { certifier, faults, armed, fire, clock, placed, settle, events, orders } = running;
    const tellings = holdNames(faults);
    clock.now = DUE;
    fire(armed()[0]);
    const { request } = await placed();
    expect(tellings).toHaveLength(1);
    let done = false;
    const stopping = certifier.stop().then(() => {
      done = true;
    });
    expect(request.signal.aborted).toBe(true);
    await settle();
    expect(done).toBe(false);
    if (told) tellings[0].resolve();
    else tellings[0].reject(new Error('cut off (test)'));
    await stopping;
    await settle();
    expect([...running.said, ...running.warned]).toEqual([]);
    expect(orders).toHaveLength(1);
    expect(armed()).toEqual([]);
    expect(events).toEqual(['name true']);
  });

  it('[ci-fix-20261226T1710.5] stop waits for a telling made after an earlier one was answered', async () => {
    const running = await keeping(FROM + DAY);
    const { certifier, faults, armed, fire, clock, settle, events, orders } = running;
    const tellings = holdNames(faults);
    fire(armed()[0]);
    await eventually(() => expect(tellings).toHaveLength(1));
    tellings[0].resolve();
    await settle();
    clock.now += MINUTE;
    fire(armed()[0]);
    await eventually(() => expect(tellings).toHaveLength(2));
    let done = false;
    const stopping = certifier.stop().then(() => {
      done = true;
    });
    await settle();
    expect(done).toBe(false);
    tellings[1].resolve();
    await stopping;
    expect(done).toBe(true);
    await settle();
    expect(events).toEqual(['name true', 'name true']);
    expect([...running.said, ...running.warned]).toEqual([]);
    expect(armed()).toEqual([]);
    expect(orders).toEqual([]);
  });

  const live = ({ timers }: ReturnType<typeof rig>): Timer[] =>
    timers.filter((timer) => timer.live);

  it('[lpw-48.2] places no order when a start is stopped while its record is written', async () => {
    const running = rig();
    const { certifier, faults, begin, orders, settle } = running;
    const { reached, release } = holdRecord(faults);
    const starting = begin();
    await eventually(() => expect(reached()).toBe(true));
    const stopping = certifier.stop();
    release();
    await settle();
    expect(orders).toEqual([]);
    expect(live(running)).toEqual([]);
    expect((await starting).error).toBeInstanceOf(Error);
    await expect(stopping).resolves.toBeUndefined();
  });

  it('[lpw-48.2] places no order when a wake is stopped while its record is written', async () => {
    const running = await keeping(DUE - 1);
    const { certifier, faults, armed, fire, clock, orders, settle } = running;
    const { reached, release } = holdRecord(faults);
    clock.now = DUE;
    fire(armed()[0]);
    await eventually(() => expect(reached()).toBe(true));
    const stopping = certifier.stop();
    release();
    await settle();
    expect(orders).toEqual([]);
    expect(live(running)).toEqual([]);
    await expect(stopping).resolves.toBeUndefined();
  });

  it('[ci-fix-20261226T1710.6] places no order when a wake is stopped while the record of a clock gone back is written', async () => {
    const running = await keeping(DUE, { askedAt: DUE + HOUR, failures: 1 });
    const { dir, certifier, faults, armed, fire, clock, orders, events, settle } = running;
    const { reached, release } = holdRecord(faults);
    fire(armed()[0]);
    await eventually(() => expect(reached()).toBe(true));
    const stopping = certifier.stop();
    // The certificate is due since DUE. The corrected record counts one failed ask at DUE, so the
    // next is allowed RETRY_FIRST_MS later: the time it is when the write ends.
    clock.now = DUE + RETRY_FIRST_MS;
    release();
    await settle();
    expect(orders).toEqual([]);
    // An ask is recorded before its order is placed: the record is the corrected one alone.
    expect(recordAt(dir)).toEqual({ ...RECORD, askedAt: DUE, failures: 1 });
    expect(events).toEqual([]);
    expect(live(running)).toEqual([]);
    await expect(stopping).resolves.toBeUndefined();
  });

  it.each([
    { label: 'is done', fails: false },
    { label: 'fails', fails: true },
  ])("[rb-194.6] waits until a wake's write of the record $label", async ({ fails }) => {
    const future = { askedAt: FROM + 2 * DAY };
    const { dir, certifier, faults, armed, fire, settle, warned } = await keeping(
      FROM + DAY,
      future,
    );
    const { reached, release } = holdRecord(faults);
    const hold = faults.beforeWrite;
    faults.beforeWrite = async (path) => {
      await hold?.(path);
      if (fails && path.endsWith('state.json')) throw new Error('disk full');
    };
    fire(armed()[0]);
    await eventually(() => expect(reached()).toBe(true));
    let done = false;
    const stopping = certifier.stop().then(() => {
      done = true;
    });
    await settle();
    expect(done).toBe(false);
    release();
    await stopping;
    expect(recordAt(dir).askedAt).toBe(fails ? future.askedAt : FROM + DAY);
    expect(warned).toEqual([]);
  });

  /** A first order asked at `FROM` and ended by a stop a minute later. */
  async function stoppedStart() {
    const running = rig();
    const starting = running.begin();
    await running.placed();
    running.clock.now = FROM + MINUTE;
    const stopping = running.certifier.stop();
    await starting;
    await stopping;
    return running;
  }

  it('[lpw-48.2] leaves the order of a start on record as an ask that failed', async () => {
    const { dir } = await stoppedStart();
    expect(existsSync(statePath(dir))).toBe(true);
    expect(recordAt(dir)).toEqual({ ...RECORD, askedAt: FROM, failures: 1 });
  });

  it('[lpw-48.2] lets no start ask again within 15 minutes of the order it ended', async () => {
    const { dir } = await stoppedStart();
    const { refused, orders } = rig({ dir, now: FROM + RETRY_FIRST_MS - 1 });
    expect(await refused()).toContain('can be asked again in');
    expect(orders).toEqual([]);
  });

  it.each([0, 2])('[lpw-48.2] counts a renewal it ended after %i failures', async (failures) => {
    const before = { failures, askedAt: DUE - DAY };
    const { dir, certifier, wake, placed } = await keeping(DUE - 1, before);
    await wake(DUE);
    await placed();
    await certifier.stop();
    expect(recordAt(dir)).toEqual({ ...RECORD, askedAt: DUE, failures: failures + 1 });
  });

  it('[lpw-48.2] keeps the certificate of a renewal that ends after it, in silence', async () => {
    const running = await stoppedInFlight();
    const { dir, asked, stopping, settle, keyPem, events, said, warned } = running;
    const certPem = mint(keyPem, { from: DUE, to: DUE + 60 * DAY });
    asked.resolve({ certPem });
    await stopping;
    await settle();
    expect(readFileSync(keptCertPath(dir), 'utf8')).toBe(certPem);
    expect(recordAt(dir)).toEqual({ ...RECORD, askedAt: DUE });
    expect(events).toEqual(['name true']);
    expect([...said, ...warned]).toEqual([]);
    expect(live(running)).toEqual([]);
  });

  it('[lpw-48.2] keeps no certificate it cannot use, and counts the failure', async () => {
    const { dir, certPem, asked, stopping, keyPem } = await stoppedInFlight();
    asked.resolve({ certPem: mint(keyPem, { name: OTHER_NAME }) });
    await stopping;
    expect(readFileSync(keptCertPath(dir), 'utf8')).toBe(certPem);
    expect(recordAt(dir)).toEqual({ ...RECORD, askedAt: DUE, failures: 1 });
  });

  it('[lpw-48.2] keeps the certificate of a start that ends after it, in silence', async () => {
    const running = rig({ heedsAbort: false });
    const { dir, keyPem, certifier, begin, placed, said, warned } = running;
    const starting = begin();
    const asked = await placed();
    const stopping = certifier.stop();
    const certPem = mint(keyPem);
    asked.resolve({ certPem, terms: TERMS });
    await starting;
    await stopping;
    expect(readFileSync(keptCertPath(dir), 'utf8')).toBe(certPem);
    expect(recordAt(dir)).toEqual(RECORD);
    expect([...said, ...warned]).toEqual([]);
    expect(live(running)).toEqual([]);
  });

  it('[lpw-48.2] says no terms of an order that fails after it', async () => {
    const { asked, stopping, settle, said, warned } = await stoppedInFlight();
    asked.reject(withTerms(new AcmeError('given up (test)')));
    await stopping;
    await settle();
    expect([...said, ...warned]).toEqual([]);
  });

  it('[lpw-48.2] can be asked for before a start, and twice', async () => {
    const { certifier } = rig();
    await expect(certifier.stop()).resolves.toBeUndefined();
    await expect(certifier.stop()).resolves.toBeUndefined();
  });

  it('[lpw-48.2] leaves nothing for a keep that comes after it', async () => {
    const { dir, keyPem, certifier, hooks, timers, settle, events } = rig();
    leave(dir, mint(keyPem));
    await certifier.start();
    await certifier.stop();
    certifier.keep(hooks);
    await settle();
    expect(timers.filter(({ live }) => live)).toEqual([]);
    expect(events).toEqual([]);
  });
});

describe('what the certifier tells the host', () => {
  it('[lpw-48.2] holds neither key, from the first order through a renewal', async () => {
    const running = rig();
    const { dir, keyPem, certifier, hooks, armed, wake, placed, settle, said, warned } = running;
    const starting = certifier.start();
    (await placed()).resolve({ certPem: mint(keyPem), terms: TERMS });
    await starting;
    certifier.keep(hooks);
    await eventually(() => expect(armed()).toHaveLength(1));
    await wake(DUE);
    (await placed(2)).resolve({ certPem: mint(newKey()) });
    await settle();
    await wake(DUE + RETRY_FIRST_MS);
    (await placed(3)).resolve({ certPem: mint(keyPem, { from: DUE, to: DUE + 60 * DAY }) });
    await settle();
    expect(said).toHaveLength(3);
    expect(warned).toHaveLength(1);
    const lines = [...said, ...warned].join('\n');
    expectNoKey(lines, keyPem);
    expectNoKey(lines, readFileSync(accountPath(dir), 'utf8'));
  });
});

// --- the certifier of an address ------------------------------------------------------------

const ADDRESS_REQUEST: Partial<CertifyRequest> = {
  identifier: IP_IDENTIFIER,
  profile: 'shortlived',
};
const ADDRESS_RECORD: AcmeRecord = { ...RECORD, name: PUBLIC };
const ADDRESS_NOT_RENEWED = `${LINE} ${PUBLIC} was not renewed: `;

/** A certifier of the address that runs its loop at `now` over a certificate kept from `FROM`. */
async function keepingAddress(
  now: number,
  record: Partial<AcmeRecord> = {},
  life: number = ADDRESS_LIFE,
) {
  const running = rig({ now, request: ADDRESS_REQUEST });
  const certPem = mintAddress(running.keyPem, { to: FROM + life });
  leave(running.dir, certPem, { name: PUBLIC, ...record });
  await running.certifier.start();
  running.certifier.keep(running.hooks);
  await eventually(() => expect(running.armed()).toHaveLength(1));
  return { ...running, certPem };
}

describe('start, for an address', () => {
  async function started(issued: Partial<Issued> = {}) {
    const running = rig({ request: ADDRESS_REQUEST });
    const starting = running.begin();
    const { request, resolve } = await running.placed();
    const certPem = mintAddress(running.keyPem);
    resolve({ certPem, ...issued });
    return { ...running, request, certPem, ...(await starting) };
  }

  it('[lpw-49.1] orders the address under its profile, answered where asked', async () => {
    const { dir, keyPem, request } = await started();
    expect(request).toEqual({
      directory: DIRECTORY,
      identifier: { type: 'ip', value: PUBLIC },
      profile: 'shortlived',
      accountKeyPem: readFileSync(accountPath(dir), 'utf8'),
      keyPem,
      address: ADDRESS,
      port: PORT,
      signal: expect.any(AbortSignal),
    });
  });

  it('[lpw-49.1] resolves with the certificate, and says the address and until when', async () => {
    const { certified, certPem, keyPem, said, warned } = await started();
    expect(certified).toEqual({ certPem, keyPem, named: true });
    expect(said).toHaveLength(1);
    expect(said[0]).toContain(PUBLIC);
    expect(said[0]).toContain('valid until');
    expect(warned).toEqual([]);
  });

  it('[lpw-49.1] keeps the certificate and a record under the address', async () => {
    const { dir, certPem } = await started();
    expect(readFileSync(keptCertPath(dir), 'utf8')).toBe(certPem);
    expect(recordAt(dir)).toEqual(ADDRESS_RECORD);
    expect(readdirSync(acmeDir(dir)).sort()).toEqual(['account.pem', 'cert.pem', 'state.json']);
  });

  it('[lpw-49.1] says which option accepts the terms', async () => {
    const { said } = await started({ terms: TERMS });
    expect(said).toContain(
      `the certificate authority's terms, which using --public-address accepts: ${TERMS}`,
    );
  });

  it('[lpw-49.1] the certificate one start obtained is served by the next', async () => {
    const { dir, certPem, keyPem, certifier } = await started();
    await certifier.stop();
    const next = rig({ dir, now: ADDRESS_END - 1, request: ADDRESS_REQUEST });
    expect(await next.certifier.start()).toEqual({ certPem, keyPem, named: true });
    await next.settle();
    expect(next.orders).toEqual([]);
  });
});

describe('keep, for an address', () => {
  it('[lpw-49.1] renews at two thirds of 160 hours, serves the new one and names it', async () => {
    const running = await keepingAddress(ADDRESS_DUE - HOUR);
    const { dir, keyPem, wake, placed, settle, orders, events, served, said, warned } = running;
    await wake(ADDRESS_DUE - 1);
    expect(orders).toEqual([]);
    await wake(ADDRESS_DUE);
    const { request, resolve } = await placed();
    expect(request.identifier).toEqual(IP_IDENTIFIER);
    expect(request.profile).toBe('shortlived');
    const newPem = mintAddress(keyPem, { from: ADDRESS_DUE });
    resolve({ certPem: newPem });
    await settle();
    expect(events).toEqual(['name true', 'name true', 'serve', 'name true']);
    expect(served).toEqual([{ certPem: newPem, keyPem }]);
    expect(readFileSync(keptCertPath(dir), 'utf8')).toBe(newPem);
    expect(said).toHaveLength(1);
    expect(said[0]).toContain(PUBLIC);
    expect(said[0]).toContain('renewed');
    expect(warned).toEqual([]);
  });

  it.each([
    {
      label: 'for another address',
      over: { altNames: [ipEntry(OTHER_PUBLIC)] },
    },
    { label: 'that lives too long', over: { to: ADDRESS_DUE + ADDRESS_LIFE_MAX_MS + 1_000 } },
  ])('[lpw-49.2] serves no certificate $label', async ({ over }) => {
    const { dir, certPem, keyPem, wake, placed, settle, served, warned } =
      await keepingAddress(ADDRESS_DUE);
    await wake(ADDRESS_DUE);
    (await placed()).resolve({ certPem: mintAddress(keyPem, { from: ADDRESS_DUE, ...over }) });
    await settle();
    expect(served).toEqual([]);
    expect(warned).toHaveLength(1);
    expect(warned[0].startsWith(ADDRESS_NOT_RENEWED)).toBe(true);
    expect(readFileSync(keptCertPath(dir), 'utf8')).toBe(certPem);
  });

  async function refusedRenewal() {
    const running = await keepingAddress(ADDRESS_DUE);
    await running.wake(ADDRESS_DUE);
    (await running.placed()).reject(new AcmeError('not this address (test)', true));
    await running.settle();
    return running;
  }

  it('[lpw-49.2] withdraws the name when a renewal is refused, the certificate unexpired', async () => {
    const { dir, events, warned, served, certPem } = await refusedRenewal();
    expect(events).toEqual(['name true', 'name false']);
    expect(warned).toEqual([`${ADDRESS_NOT_RENEWED}not this address (test)`]);
    expect(served).toEqual([]);
    expect(readFileSync(keptCertPath(dir), 'utf8')).toBe(certPem);
    expect(recordAt(dir)).toEqual({
      ...ADDRESS_RECORD,
      askedAt: ADDRESS_DUE,
      failures: 1,
      refused: true,
    });
  });

  it('[lpw-49.2] gives the name back when a later renewal succeeds', async () => {
    const { keyPem, wake, placed, settle, events } = await refusedRenewal();
    await wake(ADDRESS_DUE + RETRY_FIRST_MS);
    (await placed(2)).resolve({ certPem: mintAddress(keyPem, { from: ADDRESS_DUE }) });
    await settle();
    expect(events).toEqual(['name true', 'name false', 'name false', 'serve', 'name true']);
  });

  it('[lpw-49.2] withdraws the name when the certificate expires, and says so once', async () => {
    const waiting = { askedAt: ADDRESS_END - 1, failures: 1 };
    const { wake, events, warned, served } = await keepingAddress(ADDRESS_END - 1, waiting);
    await wake(ADDRESS_END - 1);
    expect(events).toEqual(['name true']);
    expect(warned).toEqual([]);
    await wake(ADDRESS_END);
    await wake(ADDRESS_END + MINUTE);
    expect(events).toEqual(['name true', 'name false', 'name false']);
    expect(warned).toEqual([
      `${LINE} ${PUBLIC} has expired and is still served`,
      `the world no longer lists ${PUBLIC}`,
    ]);
    expect(served).toEqual([]);
  });
});

describe('keep, the asks that fail within the life of a short certificate', () => {
  /** When each ask is placed, in minutes after a 160-hour certificate is due. */
  const ASKS = [0, 15, 45, 105, 225, 465, 945, 1425, 1905, 2385, 2865];

  it('[lpw-49.1] are eleven, never more than a twentieth of the life apart', async () => {
    expect(ADDRESS_LIFE / RETRY_LIFE_SHARE).toBe((ASKS[10] - ASKS[9]) * MINUTE);
    const { wake, placed, orders, settle } = await keepingAddress(ADDRESS_DUE - HOUR);
    for (const [index, after] of ASKS.entries()) {
      await wake(ADDRESS_DUE + after * MINUTE - 1);
      expect(orders, `before ${after} minutes`).toHaveLength(index);
      await wake(ADDRESS_DUE + after * MINUTE);
      expect(orders, `after ${after} minutes`).toHaveLength(index + 1);
      (await placed(index + 1)).reject(new AcmeError('away (test)'));
      await settle();
    }
    await wake(ADDRESS_END - 1);
    expect(orders).toHaveLength(ASKS.length);
  }, 20_000);

  it('[lpw-49.1] end with one that succeeds, served and named', async () => {
    const waiting = { askedAt: ADDRESS_DUE + ASKS[9] * MINUTE, failures: 10 };
    const last = ADDRESS_DUE + ASKS[10] * MINUTE;
    const running = await keepingAddress(last - 1, waiting);
    const { dir, keyPem, wake, placed, settle, orders, events, served } = running;
    await wake(last - 1);
    expect(orders).toEqual([]);
    await wake(last);
    const newPem = mintAddress(keyPem, { from: last });
    (await placed()).resolve({ certPem: newPem });
    await settle();
    expect(served).toEqual([{ certPem: newPem, keyPem }]);
    expect(events.slice(-2)).toEqual(['serve', 'name true']);
    expect(recordAt(dir)).toEqual({ ...ADDRESS_RECORD, askedAt: last });
  });

  it('[lpw-49.1] are never less than 15 minutes apart, however short the life', async () => {
    const due = FROM + 2 * HOUR;
    const { wake, orders } = await keepingAddress(due, { askedAt: due, failures: 2 }, 3 * HOUR);
    await wake(due + RETRY_FIRST_MS - 1);
    expect(orders).toEqual([]);
    await wake(due + RETRY_FIRST_MS);
    expect(orders).toHaveLength(1);
  });
});

// --- the real transport and answerer --------------------------------------------------------

describe('nodeAcmeDeps, the answerer', () => {
  const LOOPBACK = '127.0.0.1';
  const EXCHANGE_MS = 5_000;
  const HELD_MAX = 16;
  const BODY = `${CHALLENGE}.thumbprint`;
  const ASK = `GET /asked HTTP/1.1\r\nHost: ${NAME}\r\n\r\n`;

  /** Let the sockets of this process take what was sent to them. */
  const flush = async (turns = 50): Promise<void> => {
    for (let turn = 0; turn < turns; turn += 1) await nextTurn();
  };

  async function freePort(): Promise<number> {
    const server = createServer();
    server.listen(0, LOOPBACK);
    await once(server, 'listening');
    const { port } = server.address() as AddressInfo;
    server.close();
    await once(server, 'close');
    return port;
  }

  /** The answerer on a free port, giving `body` to every request. The limits of its connections
   *  pass only when the test advances them. */
  async function answering(body?: string) {
    const port = await freePort();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    cleanups.push(() => {
      vi.useRealTimers();
    });
    const asked: ChallengeRequest[] = [];
    const answerer = await nodeAcmeDeps().listen(LOOPBACK, port, (request) => {
      asked.push(request);
      return body;
    });
    cleanups.push(() => {
      void answerer.close();
    });

    /** A connection to it from the address `from`; `ended` gives all it was sent once it is
     *  closed. */
    const dial = async (from = LOOPBACK) => {
      const socket = connect({ host: LOOPBACK, port, localAddress: from });
      cleanups.push(() => {
        socket.destroy();
      });
      let got = '';
      let open = true;
      socket.on('data', (chunk) => {
        got += chunk.toString('latin1');
      });
      // A reset ends the connection as an orderly close does.
      socket.on('error', () => undefined);
      const ended = new Promise<string>((resolve) => {
        socket.on('close', () => {
          open = false;
          resolve(got);
        });
      });
      await once(socket, 'connect');
      return { write: (text: string) => socket.write(text), ended, open: () => open };
    };

    /** Everything it sends for `text`. */
    const exchange = async (text: string): Promise<string> => {
      const { write, ended } = await dial();
      write(text);
      return ended;
    };

    /** Wait until it holds `count` connections: each has the timer of its limit. */
    const holding = async (count: number): Promise<void> => {
      for (let turn = 0; vi.getTimerCount() < count && turn < 10_000; turn += 1) await nextTurn();
      expect(vi.getTimerCount()).toBe(count);
    };

    return { port, asked, answerer, dial, exchange, holding };
  }

  /** An HTTP answer in its parts, header names in lower case. */
  function parts(text: string) {
    const end = text.indexOf('\r\n\r\n');
    const [status, ...lines] = text.slice(0, end).split('\r\n');
    const headers: Record<string, string> = {};
    for (const line of lines) {
      const colon = line.indexOf(':');
      headers[line.slice(0, colon).toLowerCase()] = line.slice(colon + 1).trim();
    }
    return { status, headers, body: text.slice(end + 4) };
  }

  it.each<{ label: string; text: string; request: ChallengeRequest }>([
    {
      label: 'a query and a host in mixed case with a port',
      text: 'GET /a/%41?b=1&c HTTP/1.1\r\nHost: Play.Example.org:80\r\n\r\n',
      request: { method: 'GET', target: '/a/%41?b=1&c', host: 'Play.Example.org:80' },
    },
    {
      label: 'a whole address and another method',
      text: `POST http://${NAME}/a HTTP/1.1\r\nHost: ${NAME}\r\nContent-Length: 0\r\n\r\n`,
      request: { method: 'POST', target: `http://${NAME}/a`, host: NAME },
    },
    {
      label: 'no host',
      text: 'GET /a HTTP/1.1\r\n\r\n',
      request: { method: 'GET', target: '/a', host: undefined },
    },
  ])('[lpw-48.2] is asked with the request as sent: $label', async ({ text, request }) => {
    const { asked, exchange } = await answering();
    await exchange(text);
    expect(asked).toEqual([request]);
  });

  it('[lpw-48.1] sends the answer it is given and closes the connection', async () => {
    const { exchange } = await answering(BODY);
    const { status, headers, body } = parts(await exchange(ASK));
    expect(status).toMatch(/^HTTP\/1\.1 200 /);
    expect(headers).toMatchObject({
      'content-type': 'application/octet-stream',
      'content-length': String(BODY.length),
      connection: 'close',
    });
    expect(body).toBe(BODY);
  });

  it('[lpw-48.2] sends a 404 with no body when it is given none', async () => {
    const { exchange } = await answering();
    const { status, headers, body } = parts(await exchange(ASK));
    expect(status).toMatch(/^HTTP\/1\.1 404 /);
    expect(headers).toMatchObject({ 'content-length': '0', connection: 'close' });
    expect(body).toBe('');
  });

  const asking = (...headers: readonly string[]): string =>
    `${['GET /asked HTTP/1.1', `Host: ${NAME}`, ...headers].join('\r\n')}\r\n\r\n`;
  it.each([
    { label: 'an upgrade', text: asking('Connection: Upgrade', 'Upgrade: websocket') },
    { label: 'a CONNECT', text: `CONNECT ${NAME}:443 HTTP/1.1\r\nHost: ${NAME}:443\r\n\r\n` },
    { label: 'Expect: 100-continue', text: asking('Expect: 100-continue') },
    { label: 'another Expect', text: asking('Expect: a-reply') },
    { label: 'what is no request', text: 'NOT HTTP\r\n\r\n' },
  ])('[lpw-48.2] sends nothing and closes on $label', async ({ text }) => {
    const { asked, exchange } = await answering(BODY);
    expect(await exchange(text)).toBe('');
    expect(asked).toEqual([]);
  });

  it.each([
    { label: 'sends nothing', sent: [] },
    { label: 'never ends its request', sent: ['GET /asked HTTP/1.1\r\n', `Host: ${NAME}\r\n`] },
  ])('[lpw-48.2] closes a connection that $label after 5 s', async ({ sent }) => {
    const { asked, dial, holding } = await answering(BODY);
    const { write, ended, open } = await dial();
    await holding(1);
    for (const text of sent) {
      write(text);
      await flush();
      vi.advanceTimersByTime(1_000);
    }
    vi.advanceTimersByTime(EXCHANGE_MS - 1 - sent.length * 1_000);
    await flush();
    expect(open()).toBe(true);
    vi.advanceTimersByTime(1);
    expect(await ended).toBe('');
    expect(asked).toEqual([]);
  });

  it('[lpw-48.2] drops the oldest of 16 connections for one more, which it answers', async () => {
    const { dial, exchange, holding } = await answering(BODY);
    const clients: Awaited<ReturnType<typeof dial>>[] = [];
    while (clients.length < HELD_MAX) {
      clients.push(await dial());
      await holding(clients.length);
    }
    expect(clients.filter(({ open }) => open())).toHaveLength(HELD_MAX);
    expect(parts(await exchange(ASK)).body).toBe(BODY);
    await clients[0].ended;
    await flush();
    expect(clients.map(({ open }) => open())).toEqual(clients.map((_client, index) => index > 0));
  });

  it('[lpw-48.2] holds at most 16 of 40 connections made at once', async () => {
    const { dial } = await answering(BODY);
    const clients = await Promise.all(Array.from({ length: 40 }, () => dial()));
    await flush(500);
    const open = clients.filter((client) => client.open()).length;
    expect(open).toBeGreaterThan(0);
    expect(open).toBeLessThanOrEqual(HELD_MAX);
  });

  /** Another address of loopback, which only Linux gives without being told to. */
  const linuxIt = it.skipIf(process.platform !== 'linux');
  const AUTHORITY = '127.0.0.2';
  const THIRD = '127.0.0.3';

  linuxIt('[lpw-48.2] drops for 16 newer ones their own oldest, not another address', async () => {
    const { dial, holding } = await answering(BODY);
    const authority = await dial(AUTHORITY);
    await holding(1);
    const crowd: Awaited<ReturnType<typeof dial>>[] = [];
    while (crowd.length < HELD_MAX - 1) {
      crowd.push(await dial());
      await holding(crowd.length + 1);
    }
    crowd.push(await dial());
    await flush();
    authority.write(ASK);
    const { status, body } = parts(await authority.ended);
    expect(status).toMatch(/^HTTP\/1\.1 200 /);
    expect(body).toBe(BODY);
    expect(crowd.map(({ open }) => open())).toEqual(crowd.map((_client, index) => index > 0));
  });

  linuxIt('[lpw-48.2] answers an address while another floods it', async () => {
    const { dial, holding } = await answering(BODY);
    const authority = await dial(AUTHORITY);
    await holding(1);
    const crowd = await Promise.all(Array.from({ length: 40 }, () => dial()));
    await flush(500);
    const open = [authority, ...crowd].filter((client) => client.open()).length;
    expect(open).toBeLessThanOrEqual(HELD_MAX);
    authority.write(ASK);
    expect(parts(await authority.ended).body).toBe(BODY);
  });

  linuxIt('[lpw-48.2] answers an address while two others flood it', async () => {
    const { dial, holding } = await answering(BODY);
    const authority = await dial(AUTHORITY);
    await holding(1);
    for (let count = 0; count < 12; count += 1) {
      await dial();
      await dial(THIRD);
    }
    await flush();
    authority.write(ASK);
    expect(parts(await authority.ended).body).toBe(BODY);
  });

  linuxIt('[lpw-48.2] drops the oldest of all when each is from its own address', async () => {
    const { dial, holding } = await answering(BODY);
    const clients: Awaited<ReturnType<typeof dial>>[] = [];
    while (clients.length < HELD_MAX) {
      clients.push(await dial(`127.0.0.${clients.length + 2}`));
      await holding(clients.length);
    }
    const newest = await dial(`127.0.0.${HELD_MAX + 2}`);
    newest.write(ASK);
    expect(parts(await newest.ended).body).toBe(BODY);
    await clients[0].ended;
    await flush();
    expect(clients.map(({ open }) => open())).toEqual(clients.map((_client, index) => index > 0));
  });

  it('[lpw-48.2] closes with its connections, and its port answers no more', async () => {
    const { port, answerer, dial, holding } = await answering(BODY);
    const [idle, asking] = [await dial(), await dial()];
    asking.write('GET /asked HTTP/1.1\r\n');
    await holding(2);
    await answerer.close();
    expect(await Promise.all([idle.ended, asking.ended])).toEqual(['', '']);
    const socket = connect(port, LOOPBACK);
    await expect(once(socket, 'connect')).rejects.toMatchObject({ code: 'ECONNREFUSED' });
  });

  it('[lpw-48.2] is refused a port that is taken', async () => {
    const { port } = await answering();
    const second = nodeAcmeDeps().listen(LOOPBACK, port, () => undefined);
    await expect(second).rejects.toMatchObject({ code: 'EADDRINUSE' });
  });
});

describe('nodeAcmeDeps, a request', () => {
  it.each([
    { label: 'plain http', url: 'http://127.0.0.1:1/x', reason: 'not an https: address' },
    { label: 'no address', url: 'nonsense', reason: 'not an address' },
  ])('[lpw-48.2] is not made to $label', async ({ url, reason }) => {
    const { signal } = new AbortController();
    const made = nodeAcmeDeps().request({ method: 'GET', url, headers: {}, signal });
    await expect(made).rejects.toThrow(reason);
  });

  const REQUEST_MS = 30_000;
  const ANSWER_MAX_BYTES = 262_144;

  /** Have this process trust `certPem` beside its usual authorities until the test ends. */
  function trust(certPem: string): void {
    const usual = getCACertificates('default');
    cleanups.push(() => {
      setDefaultCACertificates(usual);
    });
    setDefaultCACertificates([...usual, certPem]);
  }

  /** A TLS server on loopback, asked as `localhost`, with a certificate for `name`. */
  async function serving(
    handler: (request: IncomingMessage, response: ServerResponse) => void,
    { name = 'localhost', trusted = true }: { name?: string; trusted?: boolean } = {},
  ) {
    const key = newKey();
    const cert = mint(key, { name, from: Date.now() - HOUR, to: Date.now() + DAY });
    if (trusted) trust(cert);
    const asked: string[] = [];
    let arrive = (): void => undefined;
    const arrived = new Promise<void>((resolve) => {
      arrive = resolve;
    });
    const server = https.createServer({ key, cert }, (request, response) => {
      asked.push(`${request.method} ${request.url}`);
      arrive();
      handler(request, response);
    });
    const sockets: Duplex[] = [];
    server.on('connection', (socket) => {
      sockets.push(socket);
    });
    cleanups.push(() => {
      server.close();
      for (const socket of sockets) socket.destroy();
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { port } = server.address() as AddressInfo;
    const ask = (signal = new AbortController().signal): Promise<AcmeAnswer> =>
      nodeAcmeDeps().request({
        method: 'GET',
        url: `https://localhost:${port}/asked`,
        headers: {},
        signal,
      });
    return { asked, arrived, ask };
  }

  const silent = (): void => undefined;

  it('[lpw-48.1] resolves with the status, the headers in lower case and the body', async () => {
    const { asked, ask } = await serving((_request, response) => {
      response.writeHead(201, { 'Replay-Nonce': 'Nonce-1', 'X-Mixed-Case': 'Kept' });
      response.end('{"a":1}');
    });
    const { status, headers, body } = await ask();
    expect(status).toBe(201);
    expect(headers).toMatchObject({ 'replay-nonce': 'Nonce-1', 'x-mixed-case': 'Kept' });
    expect(body).toBe('{"a":1}');
    expect(asked).toEqual(['GET /asked']);
  });

  it.each([
    {
      label: 'no authority vouches for',
      options: { trusted: false },
      code: 'DEPTH_ZERO_SELF_SIGNED_CERT',
    },
    {
      label: 'is for another name',
      options: { name: 'other.test' },
      code: 'ERR_TLS_CERT_ALTNAME_INVALID',
    },
  ])('[lpw-48.2] is not sent to a server whose certificate $label', async ({ options, code }) => {
    const { asked, ask } = await serving((_request, response) => {
      response.end('taken');
    }, options);
    await expect(ask()).rejects.toMatchObject({ code });
    expect(asked).toEqual([]);
  });

  it.each<{ label: string; headers: OutgoingHttpHeaders }>([
    { label: 'of a stated length', headers: { 'content-length': 100 } },
    { label: 'in chunks', headers: { 'transfer-encoding': 'chunked' } },
  ])('[lpw-48.2] rejects soon when an answer $label is cut off', async ({ headers }) => {
    const { asked, ask } = await serving((_request, response) => {
      response.writeHead(200, headers);
      response.write('ten bytes.', () => {
        response.socket?.end();
      });
    });
    await expect(ask()).rejects.toThrow();
    expect(asked).toEqual(['GET /asked']);
  });

  it('[lpw-48.2] takes an answer of 256 KiB', async () => {
    const { ask } = await serving((_request, response) => {
      response.end('x'.repeat(ANSWER_MAX_BYTES));
    });
    expect((await ask()).body.length).toBe(ANSWER_MAX_BYTES);
  });

  it('[lpw-48.2] rejects an answer of one byte more than 256 KiB', async () => {
    const { ask } = await serving((_request, response) => {
      response.end('x'.repeat(ANSWER_MAX_BYTES + 1));
    });
    await expect(ask()).rejects.toThrow();
  });

  it('[lpw-48.2] gives a server that never answers 30 s', async () => {
    const { arrived, ask } = await serving(silent);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    cleanups.push(() => {
      vi.useRealTimers();
    });
    let outcome = 'none';
    const made = ask().then(
      () => {
        outcome = 'answered';
      },
      () => {
        outcome = 'rejected';
      },
    );
    await arrived;
    vi.advanceTimersByTime(REQUEST_MS - 1);
    for (let turn = 0; turn < 50; turn += 1) await nextTurn();
    expect(outcome).toBe('none');
    vi.advanceTimersByTime(1);
    await made;
    expect(outcome).toBe('rejected');
  });

  it('[lpw-48.2] rejects at once when it is given up', async () => {
    const { arrived, ask } = await serving(silent);
    const aborter = new AbortController();
    const rejected = expect(ask(aborter.signal)).rejects.toThrow();
    await arrived;
    aborter.abort();
    await rejected;
  });

  /** Hold every timer made from now on until the test ends, so that they can be counted. */
  function holdTimers(): void {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    cleanups.push(() => {
      vi.useRealTimers();
    });
  }

  const outcomeOf = (made: Promise<AcmeAnswer>): Promise<string> =>
    made.then(
      () => 'answered',
      () => 'rejected',
    );

  it.each<{
    label: string;
    trusted: boolean;
    handler: (request: IncomingMessage, response: ServerResponse) => void;
    outcome: string;
  }>([
    {
      label: 'it is answered whole',
      trusted: true,
      handler: (_request, response) => {
        response.end('whole');
      },
      outcome: 'answered',
    },
    {
      label: 'its answer is cut off',
      trusted: true,
      handler: (_request, response) => {
        response.writeHead(200, { 'content-length': 100 });
        response.write('ten bytes.', () => {
          response.socket?.end();
        });
      },
      outcome: 'rejected',
    },
    {
      label: 'no authority vouches for the server',
      trusted: false,
      handler: silent,
      outcome: 'rejected',
    },
  ])('[lpw-48.2] leaves no timer when $label', async ({ trusted, handler, outcome }) => {
    const { ask } = await serving(handler, { trusted });
    holdTimers();
    const settled = outcomeOf(ask());
    expect(vi.getTimerCount()).toBe(1);
    expect(await settled).toBe(outcome);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('[lpw-48.2] leaves no timer when it is given up', async () => {
    const { arrived, ask } = await serving(silent);
    holdTimers();
    const aborter = new AbortController();
    const settled = outcomeOf(ask(aborter.signal));
    await arrived;
    expect(vi.getTimerCount()).toBe(1);
    aborter.abort();
    expect(await settled).toBe('rejected');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('[lpw-48.2] follows no redirect', async () => {
    const { asked, ask } = await serving((request, response) => {
      if (request.url === '/asked') response.writeHead(302, { location: '/elsewhere' });
      response.end();
    });
    const { status, headers } = await ask();
    expect(status).toBe(302);
    expect(headers.location).toBe('/elsewhere');
    expect(asked).toEqual(['GET /asked']);
  });
});
