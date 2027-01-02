// A certificate for a world's domain name or public IPv4 address, from a certificate authority,
// over ACME (RFC 8555; an address: RFC 8738).
//
// The certificate is ordered for the world's own key (./worldCert), so a renewal changes the
// certificate and never the key: the fingerprint in every invite and the world's `spki:` name
// hold. The account the authority knows the server by has a key of its own, kept beside the
// certificate in `<world>/tls/acme/` for the user alone; nothing there is in a backup.
//
// Three layers, each given the one below it: `order` speaks the protocol for one certificate,
// every effect through `AcmeDeps`; a certifier (`createCertifier`) decides when an order is
// placed, keeps what it got and says what the world may be told; `nodeAcmeDeps` is the real
// transport and the real answerer of the authority's challenge (http-01). The answerer is the one
// thing of a served world that answers beyond loopback without the gate: it is open only while an
// authorization is pending, and gives the one token's answer and nothing else.
//
// docs/DECISIONS.md "The standalone server certifies its domain over ACME with its own client"
// and "The standalone server certifies a public IPv4 address, in one spelling, and no other kind
// of address".
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  type KeyObject,
  sign,
  X509Certificate,
} from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync } from 'node:fs';
import * as http from 'node:http';
import * as https from 'node:https';
import type { Socket } from 'node:net';
import { join } from 'node:path';
import { createSecureContext } from 'node:tls';
import { messageOf, WorldRefusal } from './host';
import { ECDSA_SHA256, ensureWorldCert, p256Key, sequence, tlv } from './worldCert';
import {
  type KeptFile,
  keptFileRefusal,
  RECORD_MAX_BYTES,
  readForUserAlone,
  recordOf,
  type TokenDeps,
  type WorldFiles,
  writeForUserAlone,
} from './worlds';

/** Let's Encrypt's production directory: the authority when the host names none. */
export const LETS_ENCRYPT = 'https://acme-v02.api.letsencrypt.org/directory';
/** How long one order may take before it is given up (a failure). */
export const ORDER_LIMIT_MS = 120_000;
/** The longest one wait between two looks at an authorization or an order. */
export const POLL_MAX_MS = 10_000;
/** After n failed asks in a row the authority is not asked again for
 *  RETRY_FIRST_MS * 2^(n-1): 15 min, 30 min, 1 h and so on, to the longest wait there is:
 *  RETRY_MAX_MS (24 h), or for a certificate that lives under 20 days one part in
 *  RETRY_LIFE_SHARE of its life, and never under RETRY_FIRST_MS. A certificate of 160 hours is
 *  asked for every 8 h at the least, so the 53 h between its renewal falling due and its expiry
 *  hold eleven asks. */
export const RETRY_FIRST_MS = 900_000;
export const RETRY_MAX_MS = 86_400_000;
export const RETRY_LIFE_SHARE = 20;
/** After a certificate was issued the authority is not asked again for
 *  min(ISSUED_WAIT_MAX_MS, a third of that certificate's life). */
export const ISSUED_WAIT_MAX_MS = 3_600_000;
/** The renewal loop's next wake is never sooner than WAKE_MIN_MS and never later than
 *  WAKE_MAX_MS, so a clock that jumps is read again within a minute. */
export const WAKE_MIN_MS = 1_000;
export const WAKE_MAX_MS = 60_000;

const POLL_MIN_MS = 250;
const POLL_DEFAULT_MS = 1_000;
/** How often one request is sent again for a nonce the authority calls stale. */
const NONCE_RESENDS = 3;
/** How much of the authority's own words one message holds. */
const WORDS_MAX = 200;
const USER_AGENT = 'monster-realm-server';
const PROBLEM = 'urn:ietf:params:acme:error:';
const BAD_NONCE = `${PROBLEM}badNonce`;
/** The problems that say no to the name itself. */
const REFUSING: ReadonlySet<string> = new Set(
  ['rejectedIdentifier', 'caa', 'unauthorized'].map((type) => `${PROBLEM}${type}`),
);
const NONCE = /^[A-Za-z0-9_-]{1,1024}$/;
const CHALLENGE_TOKEN = /^[A-Za-z0-9_-]{1,512}$/;
const CHALLENGE_PATH = '/.well-known/acme-challenge/';
const GIVEN_UP = 'the order was given up';

/** What a certificate is ordered for: a domain name (`dns`), or an IPv4 address in the one
 *  spelling `addressRefusal` accepts (`ip`). */
export interface Identifier {
  readonly type: 'dns' | 'ip';
  readonly value: string;
}

const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const DIGITS = /^[0-9]+$/;

/** What a name that is no domain name is told. */
export const NOT_A_DOMAIN = '--domain takes a domain name in lower case, such as play.example.org';

/** Why `name` is not a domain name the command certifies; `undefined` when it is one: lower-case
 *  ASCII, at most 253 characters, two or more labels of `[a-z0-9-]` (1 to 63 characters, no
 *  hyphen at either end), the last not all digits. So no address literal, no single-label name,
 *  no trailing dot, no wildcard, no port. Never throws. */
export function domainRefusal(name: string): string | undefined {
  if (typeof name !== 'string' || name.length > 253) return NOT_A_DOMAIN;
  const labels = name.split('.');
  if (labels.length < 2 || !labels.every((label) => LABEL.test(label))) return NOT_A_DOMAIN;
  return DIGITS.test(labels[labels.length - 1]) ? NOT_A_DOMAIN : undefined;
}

/** What an address that is no IPv4 address is told, and one the internet does not reach. */
export const NOT_AN_ADDRESS =
  '--public-address takes an IPv4 address: four numbers from 0 to 255 with dots between, and no leading zero';
export const NOT_PUBLIC =
  '--public-address takes an address the internet reaches: a private, shared, loopback, link-local, documentation, multicast or reserved address is given no certificate';
/** The longest life a certificate for an address may have: 7 days, the most a short-lived
 *  certificate is given (Let's Encrypt's live 160 hours). An address can change hands, so its
 *  name is never listed under one validation for longer. */
export const ADDRESS_LIFE_MAX_MS = 604_800_000;

const NUMBER = '(?:0|[1-9][0-9]{0,2})';
const IPV4 = new RegExp(`^${NUMBER}(?:\\.${NUMBER}){3}$`);

/** The four numbers of `address` when it is an IPv4 address in its one spelling: decimal, dots
 *  between, no leading zero. */
function ipv4Bytes(address: unknown): number[] | undefined {
  if (typeof address !== 'string' || !IPV4.test(address)) return undefined;
  const bytes = address.split('.').map(Number);
  return bytes.every((byte) => byte <= 255) ? bytes : undefined;
}

/** `bytes` as one number from 0 to 2^32 - 1. */
const numberOf = (bytes: readonly number[]): number =>
  bytes.reduce((sum, byte) => sum * 256 + byte, 0);

/** The blocks no certificate is asked for: every block of the IANA IPv4 special-purpose address
 *  registry, multicast (224.0.0.0/4) and what is reserved above it (240.0.0.0/4). That is more
 *  than the addresses the internet does not reach: the registry's anycast blocks
 *  (192.31.196.0/24, 192.52.193.0/24, 192.175.48.0/24) are no server's own address either, and
 *  Let's Encrypt refuses the whole registry. */
const UNCERTIFIED = [
  '0.0.0.0/8',
  '10.0.0.0/8',
  '100.64.0.0/10',
  '127.0.0.0/8',
  '169.254.0.0/16',
  '172.16.0.0/12',
  '192.0.0.0/24',
  '192.0.2.0/24',
  '192.31.196.0/24',
  '192.52.193.0/24',
  '192.88.99.0/24',
  '192.168.0.0/16',
  '192.175.48.0/24',
  '198.18.0.0/15',
  '198.51.100.0/24',
  '203.0.113.0/24',
  '224.0.0.0/4',
  '240.0.0.0/4',
].map((block) => {
  const [first, prefix] = block.split('/');
  return { first: numberOf(first.split('.').map(Number)), size: 2 ** (32 - Number(prefix)) };
});

/** Why `address` is not an address the command certifies; `undefined` when it is one: an IPv4
 *  address written as four decimal numbers with dots between and no leading zero, outside every
 *  block of `UNCERTIFIED`. So no IPv6 address in any spelling, no octal, hexadecimal or short
 *  form, no port and no brackets. Never throws. */
export function addressRefusal(address: string): string | undefined {
  const bytes = ipv4Bytes(address);
  if (bytes === undefined) return NOT_AN_ADDRESS;
  const at = numberOf(bytes);
  return UNCERTIFIED.some(({ first, size }) => at >= first && at < first + size)
    ? NOT_PUBLIC
    : undefined;
}

/** One request the challenge answerer received. `host` is the Host header as sent. */
export interface ChallengeRequest {
  readonly method: string;
  readonly target: string;
  readonly host: string | undefined;
}

/** What the answerer sends for `request` while the challenge `pending` is open: the key
 *  authorization, for a `GET` of exactly the token's path whose Host is the name (a domain or
 *  an IPv4 address), in any case, with or without a port. `undefined`, which the answerer sends
 *  as a 404 with no body, for anything else. */
export function challengeAnswer(
  request: ChallengeRequest,
  pending: { readonly name: string; readonly token: string; readonly keyAuthorization: string },
): string | undefined {
  if (request.method !== 'GET' || request.target !== `${CHALLENGE_PATH}${pending.token}`) {
    return undefined;
  }
  if (typeof request.host !== 'string') return undefined;
  const host = request.host.toLowerCase().replace(/:[0-9]{1,5}$/, '');
  return host === pending.name ? pending.keyAuthorization : undefined;
}

/** Whether `leaf` is a certificate for `identifier`: its subjectAltName has a DNS entry equal to
 *  the domain, in any letter case as a browser compares them, or an IP address entry equal to the
 *  address. A wildcard does not count, nor a common name, nor a DNS entry that spells an address. */
function isFor(leaf: X509Certificate, { type, value }: Identifier): boolean {
  if (type === 'dns') {
    return leaf.checkHost(value, { wildcards: false, subject: 'never' }) !== undefined;
  }
  return ipv4Bytes(value) !== undefined && leaf.checkIP(value) !== undefined;
}

/** Why the dates of `leaf` are not those of a certificate for a `type` at `nowMs`: dates that
 *  cannot be read, or that end before they begin; for an address, a life over
 *  `ADDRESS_LIFE_MAX_MS` or a beginning more than that ahead of now. So the name of an address is
 *  never listed for longer than one short certificate allows, whatever an authority issues. */
function datesRefusal(
  leaf: X509Certificate,
  type: Identifier['type'],
  nowMs: number,
): string | undefined {
  const from = leaf.validFromDate.getTime();
  const life = leaf.validToDate.getTime() - from;
  if (!(life >= 0)) return 'its dates cannot be read';
  if (type === 'dns') return undefined;
  if (life > ADDRESS_LIFE_MAX_MS) return 'it lives longer than a certificate for an address may';
  if (from - nowMs > ADDRESS_LIFE_MAX_MS) {
    return 'it begins too far ahead for a certificate for an address';
  }
  return undefined;
}

/** Why the certificate file text `certPem` (its first certificate is the leaf) is not one to
 *  serve for `identifier` with the key `keyPem` at the wall-clock time `nowMs`; `undefined` when
 *  it is. Refused: text of more bytes than a record kept in the world's directory is read back
 *  with (./worlds `recordOf`); text with no PEM certificate; a leaf over another key; a leaf
 *  that is not for the identifier (`isFor`); a leaf with dates a certificate for its kind of
 *  identifier may not have (`datesRefusal`); a leaf that has expired; a pair the listener's TLS 1.3
 *  server cannot be made from (./hostGate `listenBeyond`). A leaf that is not valid yet is
 *  served: the authority's clock may run ahead. Never throws, and quotes neither the key nor the
 *  certificate. */
export function certificateRefusal(
  certPem: string,
  expected: { readonly identifier: Identifier; readonly keyPem: string; readonly nowMs: number },
): string | undefined {
  const { identifier, keyPem, nowMs } = expected;
  if (Buffer.byteLength(certPem) > RECORD_MAX_BYTES) return 'it is too large to keep';
  let leaf: X509Certificate;
  try {
    leaf = new X509Certificate(certPem);
  } catch {
    return 'it is not a PEM certificate';
  }
  let pair = false;
  try {
    pair = leaf.checkPrivateKey(createPrivateKey(keyPem));
  } catch {
    // A key the certificate cannot be checked against is not its key.
  }
  if (!pair) return "it is not for the world's key";
  if (!isFor(leaf, identifier)) return `it is not for ${identifier.value}`;
  const dates = datesRefusal(leaf, identifier.type, nowMs);
  if (dates !== undefined) return dates;
  if (leaf.validToDate.getTime() <= nowMs) return 'it has expired';
  try {
    createSecureContext({ cert: certPem, key: keyPem, minVersion: 'TLSv1.3' });
  } catch (error) {
    return `it cannot be served (${words(messageOf(error))})`;
  }
  return undefined;
}

/** One HTTPS request to the authority. */
export interface AcmeAsk {
  readonly method: 'GET' | 'HEAD' | 'POST';
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: string;
  readonly signal: AbortSignal;
}

export interface AcmeAnswer {
  readonly status: number;
  /** Header names in lower case. */
  readonly headers: Readonly<Record<string, string | undefined>>;
  readonly body: string;
}

export interface Answerer {
  /** Stop answering and destroy every connection. Never rejects. */
  close(): Promise<void>;
}

/** Every effect of an order. */
export interface AcmeDeps {
  /** Rejects when no whole answer came (unreachable, cut off, too slow, too large) or `signal`
   *  aborted. */
  request(ask: AcmeAsk): Promise<AcmeAnswer>;
  /** Answer the challenge on `address:port`: each request is given to `answer`, and `undefined`
   *  from it is a 404. Rejects when it cannot listen there. */
  listen(
    address: string,
    port: number,
    answer: (request: ChallengeRequest) => string | undefined,
  ): Promise<Answerer>;
  /** Run `run` after `ms` unless the returned function is called first. */
  timer(ms: number, run: () => void): () => void;
}

/** Why an order gave no certificate. `refused` is true when the authority said no to this name:
 *  an authorization or the order turned `invalid` (a validation it could not complete counts: an
 *  address that changed hands looks like that), or a problem of type `rejectedIdentifier`, `caa`
 *  or `unauthorized`. Everything else is a failure: the authority unreachable, an answer the
 *  protocol does not allow, a 5xx, a rate limit, an order given up. The message is for the host:
 *  one line of printable ASCII, with at most 200 characters of the authority's own words, and
 *  nothing of a key, a signature or a request. `terms` is the address of the authority's terms,
 *  when the order that failed had registered a new account and the directory names one. */
export class AcmeError extends Error {
  readonly refused: boolean;
  readonly terms?: string;

  constructor(message: string, refused = false, terms?: string) {
    super(message);
    this.name = 'AcmeError';
    this.refused = refused;
    if (terms !== undefined) this.terms = terms;
  }
}

export interface OrderRequest {
  /** The authority's directory URL (https). */
  readonly directory: string;
  readonly identifier: Identifier;
  /** The authority's profile to ask for; with none the order names none. */
  readonly profile?: string;
  /** The ACME account's private key, and the private key the certificate is for (PEM, EC). */
  readonly accountKeyPem: string;
  readonly keyPem: string;
  /** Where the challenge is answered. */
  readonly address: string;
  readonly port: number;
  /** Aborting it ends the order: `order` rejects, having closed the answerer. */
  readonly signal: AbortSignal;
}

export interface Issued {
  /** The certificate chain exactly as the authority sent it; `order` does not check it. */
  readonly certPem: string;
  /** The address of the authority's terms, when this order registered a new account and the
   *  directory names one. */
  readonly terms?: string;
}

/** `text` as one line of printable ASCII, at most `WORDS_MAX` characters. */
function words(text: unknown): string {
  return String(text)
    .replace(/[^\x20-\x7e]+/g, ' ')
    .trim()
    .slice(0, WORDS_MAX);
}

const base64url = (data: string | Uint8Array): string => Buffer.from(data).toString('base64url');

type Json = Readonly<Record<string, unknown>>;

/** `text` as a JSON object, or `undefined`. */
function jsonObject(text: string): Json | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === 'object' && value !== null && !Array.isArray(value)
      ? (value as Json)
      : undefined;
  } catch {
    return undefined;
  }
}

/** The authority's own words in a problem document: its type and detail. */
function problemWords(problem: unknown): string {
  if (typeof problem !== 'object' || problem === null) return '';
  const { type, detail } = problem as { type?: unknown; detail?: unknown };
  return words([type, detail].filter((part) => typeof part === 'string').join(': '));
}

/** The error for an answer outside 2xx to `what`. */
function refusedAnswer(what: string, answer: AcmeAnswer): AcmeError {
  const problem = jsonObject(answer.body);
  const said = problemWords(problem);
  return new AcmeError(
    `the certificate authority answered ${what} with ${answer.status}${said === '' ? '' : ` (${said})`}`,
    typeof problem?.type === 'string' && REFUSING.has(problem.type),
  );
}

const OFF_PROTOCOL = 'the certificate authority gave an answer the protocol does not allow';

/** `value` when it is an `https:` address. */
function httpsAddress(value: unknown): string {
  if (typeof value !== 'string') throw new AcmeError(OFF_PROTOCOL);
  try {
    if (new URL(value).protocol === 'https:') return value;
  } catch {
    // Not an address at all.
  }
  throw new AcmeError('the certificate authority named an address that is not https');
}

/** The wait before the next look, from the last look's `retry-after`. */
function pollMs(answer: AcmeAnswer): number {
  const header = answer.headers['retry-after'];
  if (typeof header !== 'string' || !/^[0-9]{1,9}$/.test(header)) return POLL_DEFAULT_MS;
  return Math.min(POLL_MAX_MS, Math.max(POLL_MIN_MS, Number(header) * 1000));
}

/** The public key of `key` as the JWK ACME signs under, its members in the order its thumbprint
 *  is taken over (RFC 7638). */
function publicJwk(key: KeyObject): Json {
  const { crv, kty, x, y } = createPublicKey(key).export({ format: 'jwk' });
  return { crv, kty, x, y };
}

/** `identifier` as a GeneralName of a subjectAltName. */
function generalName({ type, value }: Identifier): Buffer {
  switch (type) {
    case 'dns':
      return tlv(0x82, Buffer.from(value, 'ascii'));
    case 'ip': {
      const bytes = ipv4Bytes(value);
      if (bytes === undefined) throw new AcmeError(NOT_AN_ADDRESS);
      return tlv(0x87, Buffer.from(bytes));
    }
  }
}

/** `subjectAltName` (2.5.29.17) and PKCS#9 `extensionRequest` (1.2.840.113549.1.9.14). */
const SUBJECT_ALT_NAME = tlv(0x06, Buffer.from('551d11', 'hex'));
const EXTENSION_REQUEST = tlv(0x06, Buffer.from('2a864886f70d01090e', 'hex'));

/** A PKCS#10 certification request (DER) signed by the EC key `keyPem`: its public key, an empty
 *  subject and one subjectAltName, `identifier`. */
function certificateRequest(keyPem: string, identifier: Identifier): Buffer {
  const key = createPrivateKey(keyPem);
  const altNames = sequence(SUBJECT_ALT_NAME, tlv(0x04, sequence(generalName(identifier))));
  const info = sequence(
    tlv(0x02, Buffer.from([0])),
    sequence(),
    createPublicKey(key).export({ type: 'spki', format: 'der' }),
    tlv(0xa0, sequence(EXTENSION_REQUEST, tlv(0x31, sequence(altNames)))),
  );
  return sequence(info, ECDSA_SHA256, tlv(0x03, Buffer.from([0]), sign('sha256', info, key)));
}

/** Place one order (RFC 8555) for `request.identifier` and resolve with the certificate; reject
 *  with an `AcmeError`. An address `addressRefusal` refuses is rejected with that refusal before
 *  any request.
 *
 *  It reads the directory, takes a nonce, registers the account key (agreeing to the authority's
 *  terms; a key the authority knows gets its account back), places the order, and for each
 *  authorization that is `pending` answers its `http-01` challenge: the answerer listens on
 *  `address:port` from just before the authority is told the answer is ready until the
 *  authorization is `valid` or `invalid`, and gives `challengeAnswer` and nothing else. An
 *  authorization that is `valid` already starts no answerer. Then it sends the request for
 *  `keyPem`'s certificate, waits for the order to be `valid` and fetches the chain.
 *
 *  Every POST is signed by the account key (ES256, the URL and a nonce used once in its
 *  protected header). A request the authority refuses for its nonce is sent again with the
 *  nonce of that answer, at most 3 times. Between two looks at an authorization or an order it
 *  waits the answer's `retry-after` seconds (1 to 9 digits), else 1 s; never over `POLL_MAX_MS`,
 *  never under 250 ms.
 *
 *  Whatever happens, an answerer that was started is closed by the time this settles, and no request
 *  is made after `signal` aborts. It checks nothing of the certificate it is given. An order that
 *  fails after it registered a new account rejects with the terms' address (`AcmeError.terms`). */
export async function order(deps: AcmeDeps, request: OrderRequest): Promise<Issued> {
  const { identifier } = request;
  const unfit = identifier.type === 'ip' ? addressRefusal(identifier.value) : undefined;
  if (unfit !== undefined) throw new AcmeError(unfit);
  const open = new Set<Answerer>();
  const learnt: { terms?: string } = {};
  try {
    const account = await signedIn(deps, request, learnt);
    const certPem = await certificateFor(account, deps, request, open);
    return { certPem, ...(learnt.terms === undefined ? {} : { terms: learnt.terms }) };
  } catch (error) {
    const known =
      error instanceof AcmeError
        ? error
        : new AcmeError(`the order could not be made (${words(messageOf(error))})`);
    throw learnt.terms === undefined
      ? known
      : new AcmeError(known.message, known.refused, learnt.terms);
  } finally {
    for (const answerer of open) await answerer.close().catch(() => undefined);
  }
}

/** The JSON object `answer` holds. */
function objectIn(answer: AcmeAnswer): Json {
  const value = jsonObject(answer.body);
  if (value === undefined) throw new AcmeError(OFF_PROTOCOL);
  return value;
}

/** `answer` when it is a 2xx to `what`. */
function accepted(what: string, answer: AcmeAnswer): AcmeAnswer {
  if (answer.status < 200 || answer.status > 299) throw refusedAnswer(what, answer);
  return answer;
}

/** The authority's reason among the problems of an object that turned `invalid`. */
function reasonIn(errors: readonly unknown[]): string {
  const said = errors.map(problemWords).find((text) => text !== '');
  return said === undefined ? '' : ` (${said})`;
}

/** The requests of one order, none made once its signal aborted. */
interface Wire {
  /** Throws once the order was given up. */
  live(): void;
  send(
    method: AcmeAsk['method'],
    url: string,
    headers?: Readonly<Record<string, string>>,
    body?: string,
  ): Promise<AcmeAnswer>;
  /** Resolves after `ms`; rejects at once when the order is given up. */
  wait(ms: number): Promise<void>;
}

function wireOf(deps: AcmeDeps, signal: AbortSignal): Wire {
  const live = (): void => {
    if (signal.aborted) throw new AcmeError(GIVEN_UP);
  };
  return {
    live,
    send: async (method, url, headers = {}, body) => {
      live();
      let answer: AcmeAnswer;
      try {
        answer = await deps.request({
          method,
          url,
          headers: { 'user-agent': USER_AGENT, ...headers },
          ...(body === undefined ? {} : { body }),
          signal,
        });
      } catch (error) {
        live();
        throw new AcmeError(
          `the certificate authority could not be reached (${words(messageOf(error))})`,
        );
      }
      live();
      return answer;
    },
    wait: (ms) =>
      new Promise((resolve, reject) => {
        if (signal.aborted) {
          reject(new AcmeError(GIVEN_UP));
          return;
        }
        const ended = (): void => {
          cancel();
          reject(new AcmeError(GIVEN_UP));
        };
        const cancel = deps.timer(ms, () => {
          signal.removeEventListener('abort', ended);
          resolve();
        });
        signal.addEventListener('abort', ended, { once: true });
      }),
  };
}

/** The account of one order, registered with the authority. */
interface Account extends Wire {
  /** The thumbprint of the account's key (RFC 7638), which a key authorization ends with. */
  readonly thumbprint: string;
  readonly newOrder: string;
  /** POST `payload` to `url`, signed by the account's key; with no payload, a POST-as-GET.
   *  Rejects for an answer outside 2xx, naming the request as `what`. */
  post(
    what: string,
    url: string,
    payload?: unknown,
    headers?: Readonly<Record<string, string>>,
  ): Promise<AcmeAnswer>;
}

/** Read the directory and register the account key. `learnt.terms` is set as soon as the
 *  authority made a new account under a directory that names its terms. */
async function signedIn(
  deps: AcmeDeps,
  request: OrderRequest,
  learnt: { terms?: string },
): Promise<Account> {
  const key = createPrivateKey(request.accountKeyPem);
  const jwk = publicJwk(key);
  const thumbprint = base64url(createHash('sha256').update(JSON.stringify(jwk)).digest());
  const wire = wireOf(deps, request.signal);

  const directory = objectIn(
    accepted('for its directory', await wire.send('GET', request.directory)),
  );
  const newNonce = httpsAddress(directory.newNonce);
  const newAccount = httpsAddress(directory.newAccount);
  const newOrder = httpsAddress(directory.newOrder);

  let nonce: string | undefined;
  let kid: string | undefined;
  const keep = (answer: AcmeAnswer): void => {
    const given = answer.headers['replay-nonce'];
    nonce = typeof given === 'string' && NONCE.test(given) ? given : undefined;
  };
  const post: Account['post'] = async (what, url, payload, headers = {}) => {
    for (let resends = 0; ; resends += 1) {
      if (nonce === undefined) {
        keep(accepted('for a nonce', await wire.send('HEAD', newNonce)));
        if (nonce === undefined) throw new AcmeError(OFF_PROTOCOL);
      }
      const header = base64url(
        JSON.stringify({ alg: 'ES256', nonce, url, ...(kid === undefined ? { jwk } : { kid }) }),
      );
      nonce = undefined;
      const body = payload === undefined ? '' : base64url(JSON.stringify(payload));
      const signature = base64url(
        sign('sha256', Buffer.from(`${header}.${body}`), { key, dsaEncoding: 'ieee-p1363' }),
      );
      const answer = await wire.send(
        'POST',
        url,
        { 'content-type': 'application/jose+json', ...headers },
        JSON.stringify({ protected: header, payload: body, signature }),
      );
      keep(answer);
      const stale = answer.status === 400 && jsonObject(answer.body)?.type === BAD_NONCE;
      if (!stale || resends >= NONCE_RESENDS) return accepted(what, answer);
    }
  };

  const registered = await post('the account', newAccount, { termsOfServiceAgreed: true });
  const { termsOfService } = (directory.meta ?? {}) as { termsOfService?: unknown };
  if (registered.status === 201 && typeof termsOfService === 'string') {
    learnt.terms = words(termsOfService);
  }
  kid = httpsAddress(registered.headers.location);
  return { ...wire, thumbprint, newOrder, post };
}

/** The refusal for an authorization that is `invalid`. */
function unconfirmed(identifier: Identifier, authorization: Json): AcmeError {
  const challenges = Array.isArray(authorization.challenges) ? authorization.challenges : [];
  const reason = reasonIn((challenges as { error?: unknown }[]).map((offered) => offered?.error));
  return new AcmeError(
    `the certificate authority could not confirm ${identifier.value} is this server${reason}`,
    true,
  );
}

/** Have the authority hold the authorization at `url` valid, answering its challenge if it
 *  asks. An answerer it starts is in `open` until the authorization has settled, and is closed
 *  then. */
async function authorized(
  account: Account,
  deps: AcmeDeps,
  request: OrderRequest,
  open: Set<Answerer>,
  url: string,
): Promise<void> {
  const { identifier } = request;
  let look = await account.post('for an authorization', url);
  let authorization = objectIn(look);
  const named = authorization.identifier as Partial<Identifier> | undefined;
  if (named?.type !== identifier.type || named.value !== identifier.value) {
    throw new AcmeError('the certificate authority asked to authorize another name');
  }
  if (authorization.status === 'valid') return;
  if (authorization.status === 'invalid') throw unconfirmed(identifier, authorization);
  if (authorization.status !== 'pending') throw new AcmeError(OFF_PROTOCOL);
  const challenges = Array.isArray(authorization.challenges) ? authorization.challenges : [];
  const challenge = (challenges as Json[]).find((offered) => offered?.type === 'http-01');
  if (challenge === undefined) {
    throw new AcmeError('the certificate authority offers no http-01 challenge for this name');
  }
  const challengeUrl = httpsAddress(challenge.url);
  const { token } = challenge;
  if (typeof token !== 'string' || !CHALLENGE_TOKEN.test(token)) {
    throw new AcmeError(OFF_PROTOCOL);
  }
  const pending = {
    name: identifier.value,
    token,
    keyAuthorization: `${token}.${account.thumbprint}`,
  };
  account.live();
  let answerer: Answerer;
  try {
    answerer = await deps.listen(request.address, request.port, (asked) =>
      challengeAnswer(asked, pending),
    );
  } catch (error) {
    throw new AcmeError(
      `the challenge cannot be answered on ${request.address}:${request.port} (${words(messageOf(error))})`,
    );
  }
  open.add(answerer);
  await account.post('the answer to its challenge', challengeUrl, {});
  for (let first = true; ; first = false) {
    if (!first) await account.wait(pollMs(look));
    look = await account.post('for an authorization', url);
    authorization = objectIn(look);
    if (authorization.status === 'valid') break;
    if (authorization.status === 'invalid') throw unconfirmed(identifier, authorization);
    if (authorization.status !== 'pending' && authorization.status !== 'processing') {
      throw new AcmeError(OFF_PROTOCOL);
    }
  }
  open.delete(answerer);
  await answerer.close();
}

/** Order the certificate, have each authorization held valid, send the certificate request and
 *  fetch the chain. */
async function certificateFor(
  account: Account,
  deps: AcmeDeps,
  request: OrderRequest,
  open: Set<Answerer>,
): Promise<string> {
  const { identifier } = request;
  const ordered = await account.post('the order', account.newOrder, {
    identifiers: [{ type: identifier.type, value: identifier.value }],
    ...(request.profile === undefined ? {} : { profile: request.profile }),
  });
  const orderUrl = httpsAddress(ordered.headers.location);
  const begun = objectIn(ordered);
  const orderRefused = (state: Json): AcmeError =>
    new AcmeError(`the certificate authority refused the order${reasonIn([state.error])}`, true);
  if (begun.status === 'invalid') throw orderRefused(begun);
  if (!Array.isArray(begun.authorizations)) throw new AcmeError(OFF_PROTOCOL);
  const finalize = httpsAddress(begun.finalize);
  for (const url of begun.authorizations.map(httpsAddress)) {
    await authorized(account, deps, request, open, url);
  }

  const csr = base64url(certificateRequest(request.keyPem, identifier));
  let look = await account.post('the certificate request', finalize, { csr });
  let state = objectIn(look);
  for (let first = true; state.status !== 'valid'; first = false) {
    if (state.status === 'invalid') throw orderRefused(state);
    if (state.status !== 'processing') throw new AcmeError(OFF_PROTOCOL);
    if (!first) await account.wait(pollMs(look));
    look = await account.post('for the order', orderUrl);
    state = objectIn(look);
  }
  const chain = await account.post(
    'for the certificate',
    httpsAddress(state.certificate),
    undefined,
    { accept: 'application/pem-certificate-chain' },
  );
  return chain.body;
}

/** What a certifier is asked to keep certified. */
export interface CertifyRequest {
  /** The world's directory: its key is `<dir>/tls/key.pem` (./worldCert `ensureWorldCert`). */
  readonly dir: string;
  readonly directory: string;
  readonly identifier: Identifier;
  readonly profile?: string;
  /** Where the authority's challenge is answered. */
  readonly address: string;
  readonly port: number;
}

export interface CertifierDeps {
  /** One order: `order` over the real transport. */
  order(request: OrderRequest): Promise<Issued>;
  readonly tokens: TokenDeps;
  readonly files: WorldFiles;
  /** The wall clock. */
  nowMs(): number;
  /** Run `run` after `ms` unless the returned function is called first. */
  timer(ms: number, run: () => void): () => void;
  say(line: string): void;
  warn(line: string): void;
}

export interface Certified {
  readonly certPem: string;
  readonly keyPem: string;
  /** Whether the world is to list the name the certificate is for. */
  readonly named: boolean;
}

export interface CertifierHooks {
  /** Serve this certificate from now on. May throw. */
  serve(certPem: string, keyPem: string): void;
  /** Tell the world whether it lists the name. Rejects when the world was not told. Never
   *  called while an earlier call is under way. */
  name(listed: boolean): Promise<void>;
}

export interface Certifier {
  /** The certificate to serve now: the one kept in `<dir>/tls/acme/` for this authority and
   *  name when it can be served and has not expired (no order is placed, not even for one that
   *  is due: the loop renews it), else one order's. Rejects with a `WorldRefusal`, serving
   *  nothing, when the world's key or the account's cannot be used, when the last ask counts as
   *  failed and is less than `RETRY_FIRST_MS` old, and when the order gives no certificate to
   *  serve. One it gives that cannot be written is served all the same, with a warning. */
  start(): Promise<Certified>;
  /** Keep the certificate current from now on, once `start` resolved. It wakes at least every
   *  `WAKE_MAX_MS`. A wake has the world told whether it lists the name (it does while the
   *  certificate has not expired and the authority's last word on the name was not a refusal),
   *  and places an order when the certificate is due (two thirds of its life gone), none is in
   *  flight and the spacing allows one. A renewed certificate is kept and served at once; one
   *  that was not renewed leaves the certificate held being served. A renewal and a refusal
   *  have the world told as well. The world is told one call at a time, and no wake and no
   *  order waits for its answer: all the tellings that fall due before the world has answered
   *  one are made as one call once it has, which says what holds then. An expiry is warned as a
   *  wake finds it, and the name's end once the world has answered the telling that took it off.
   *  Nothing it does throws: each fault is warned. */
  keep(hooks: CertifierHooks): void;
  /** Stop at once: no timer stays armed, an order in flight is given up, and nothing is served,
   *  named, said or warned for what settles afterwards. Resolves once the order given up, a wake
   *  that was running (it may be writing the record) and any hook that was have settled. Safe to
   *  call at any time, and more than once. */
  stop(): Promise<void>;
}

const ACCOUNT: KeptFile = {
  name: 'account.pem',
  called: 'ACME account key',
  a: 'a key',
  maxBytes: 8192,
};

/** What is recorded of the asks made of one authority for one name. `askedAt` is the wall-clock
 *  time of the last order placed, written before its first request. */
interface Asks {
  readonly directory: string;
  readonly name: string;
  readonly askedAt: number;
  readonly failures: number;
  readonly refused: boolean;
}

/** The record in `text` when it is one of `directory` and `name`. */
function asksOf(text: string | undefined, directory: string, name: string): Asks | undefined {
  const value = text === undefined ? undefined : jsonObject(text);
  if (value === undefined || value.directory !== directory || value.name !== name) return undefined;
  const { askedAt, failures, refused } = value;
  if (typeof askedAt !== 'number' || !Number.isFinite(askedAt)) return undefined;
  if (typeof failures !== 'number' || !Number.isInteger(failures) || failures < 0) return undefined;
  if (typeof refused !== 'boolean') return undefined;
  return { directory, name, askedAt, failures, refused };
}

/** A certificate held, and the wall-clock times its life runs between. */
interface Held {
  readonly certPem: string;
  readonly from: number;
  readonly to: number;
}

function heldOf(certPem: string): Held {
  const leaf = new X509Certificate(certPem);
  return { certPem, from: leaf.validFromDate.getTime(), to: leaf.validToDate.getTime() };
}

/** When a certificate is due for renewal: two thirds of its life gone. */
const dueAt = ({ from, to }: Held): number => from + Math.floor(((to - from) * 2) / 3);

/** A certificate that falls due within one part in this of its life of being asked for is due too
 *  soon: under a right clock it has two thirds of its life before it. */
const TOO_SOON_LIFE_SHARE = 10;

/** `<dir>/tls/acme`, a real directory for the user alone, made when it is missing. */
function keptDirectory(dir: string): string {
  const path = join(dir, 'tls', 'acme');
  const found = lstatSync(path, { throwIfNoEntry: false });
  if (found === undefined) {
    mkdirSync(path, { mode: 0o700 });
    chmodSync(path, 0o700);
  } else if (!found.isDirectory()) {
    throw keptFileRefusal(ACCOUNT, 'tls/acme is not a directory');
  }
  return path;
}

/** The account's key in `kept`, made when there is none. A key that cannot be used is refused,
 *  never replaced: the authority knows the account by it. */
function accountKey(kept: string, tokens: TokenDeps): string {
  const stored = readForUserAlone(kept, ACCOUNT, tokens);
  if (stored !== undefined) {
    if (p256Key(stored) === undefined) throw keptFileRefusal(ACCOUNT, 'it is not a key');
    return stored;
  }
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const keyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  writeForUserAlone(kept, ACCOUNT, keyPem, tokens);
  return keyPem;
}

const day = (ms: number): string => new Date(ms).toISOString();
const minutes = (ms: number): number => Math.max(1, Math.ceil(ms / 60_000));

/** A certifier of `request.identifier` for the world in `request.dir`.
 *
 *  It keeps three files in `<dir>/tls/acme/`: `account.pem` (the account's key, for the user
 *  alone), `cert.pem` (the chain last issued) and `state.json` (the asks made of this authority
 *  for this name). What is kept for another authority or name counts as absent.
 *
 *  The spacing of its asks, by the wall clock: an order is recorded before its first request, as
 *  a failure until it gives a certificate; when that cannot be written it is not placed and
 *  nothing is counted. After n failed asks in a row the next is no sooner than
 *  `min(RETRY_MAX_MS, max(RETRY_FIRST_MS, life / RETRY_LIFE_SHARE), RETRY_FIRST_MS * 2^(n-1))`
 *  after the last, `life` being the held certificate's; after a certificate, no sooner
 *  than `min(ISSUED_WAIT_MAX_MS, a third of its life)`; for a certificate that was due already
 *  when it was asked for, or within a tenth of its life (which is warned), half of what was left
 *  of its life then, no less than that and no more than `RETRY_MAX_MS`. A start with no
 *  certificate to serve waits `RETRY_FIRST_MS` at most. A record made at a time the clock has
 *  since gone back behind counts from now. One order is given `ORDER_LIMIT_MS`. An order ended by
 *  `stop` stays counted as a failure, and a certificate it still gives is kept. An order whose
 *  certificate or record could not be written afterwards counts as a failure for the next start.
 *
 *  An order that registered a new account has the address of the authority's terms said. */
export function createCertifier(deps: CertifierDeps, request: CertifyRequest): Certifier {
  const { identifier, directory } = request;
  const name = identifier.value;
  let stopped = false;
  let stopping: Promise<void> | undefined;
  let keyPem = '';
  let kept = '';
  let asks: Asks | undefined;
  let held: Held | undefined;
  let hooks: CertifierHooks | undefined;
  let cancelWake: () => void = () => undefined;
  let giveUp: () => void = () => undefined;
  /** The certificate whose expiry was said, and the one whose name was said to be off the world. */
  let expirySaid: Held | undefined;
  let unlistedSaid: Held | undefined;
  /** What `stop` waits for: a start, a wake, an order in flight, hooks that are running. */
  const inFlight = new Set<Promise<unknown>>();
  let ordering = false;

  const tracked = <T>(work: Promise<T>): Promise<T> => {
    const settled = work.then(
      () => undefined,
      () => undefined,
    );
    inFlight.add(settled);
    void settled.then(() => inFlight.delete(settled));
    return work;
  };
  const certPath = (): string => join(kept, 'cert.pem');
  const statePath = (): string => join(kept, 'state.json');
  /** `next` is what holds from now on, whether or not it can be written. */
  const record = async (next: Asks): Promise<void> => {
    asks = next;
    await deps.files.writeWhole(statePath(), JSON.stringify(next));
  };
  const warn = (line: string): void => {
    if (!stopped) deps.warn(line);
  };
  /** A record made after `now`, by a clock that has since gone back, counts from now. */
  const settleClock = async (now: number): Promise<void> => {
    if (asks !== undefined && asks.askedAt > now) await record({ ...asks, askedAt: now });
  };
  const sayTerms = (terms: string | undefined): void => {
    if (stopped || terms === undefined) return;
    const option = identifier.type === 'ip' ? '--public-address' : '--domain';
    deps.say(`the certificate authority's terms, which using ${option} accepts: ${terms}`);
  };

  /** One order, recorded before it is made as an ask that failed; resolves with a certificate
   *  that can be served. An order `stop` ends stays on record: the authority may have counted it. */
  const asked = async (): Promise<Issued> => {
    const accountKeyPem = accountKey(kept, deps.tokens);
    const before = asks;
    const controller = new AbortController();
    giveUp = () => controller.abort();
    let cancelLimit: () => void = () => undefined;
    try {
      // A certificate kept for another authority or name must not come to stand beside this
      // record.
      if (before === undefined) await deps.files.removeTree(certPath());
      await record({
        directory,
        name,
        askedAt: deps.nowMs(),
        failures: (before?.failures ?? 0) + 1,
        refused: before?.refused ?? false,
      }).catch((error: unknown) => {
        // Nothing was asked of the authority.
        asks = before;
        throw error;
      });
      if (stopped) throw new AcmeError(GIVEN_UP);
      cancelLimit = deps.timer(ORDER_LIMIT_MS, giveUp);
      const issued = await deps.order({
        directory,
        identifier,
        ...(request.profile === undefined ? {} : { profile: request.profile }),
        accountKeyPem,
        keyPem,
        address: request.address,
        port: request.port,
        signal: controller.signal,
      });
      const refusal = certificateRefusal(issued.certPem, {
        identifier,
        keyPem,
        nowMs: deps.nowMs(),
      });
      if (refusal !== undefined) {
        throw new AcmeError(
          `the certificate the authority gave cannot be used: ${refusal}`,
          false,
          issued.terms,
        );
      }
      return issued;
    } catch (error) {
      if (error instanceof AcmeError && error.refused && asks !== undefined) {
        await record({ ...asks, refused: true }).catch(() => undefined);
      }
      throw error;
    } finally {
      cancelLimit();
      giveUp = () => undefined;
    }
  };

  /** Keep `issued`, and resolve with it as the certificate to hold: one that cannot be written is
   *  still the one to serve, until the next start asks again. */
  const keepIssued = async (issued: Issued): Promise<Held> => {
    const cleared = asks === undefined ? undefined : { ...asks, failures: 0, refused: false };
    // The authority's answer holds whether or not the files can be written.
    asks = cleared;
    try {
      await deps.files.writeWhole(certPath(), issued.certPem);
      if (cleared !== undefined) await record(cleared);
    } catch (error) {
      warn(`the certificate for ${name} could not be kept: ${words(messageOf(error))}`);
    }
    return heldOf(issued.certPem);
  };

  /** What every telling waits for: the one before it. */
  let telling: Promise<void> = Promise.resolve();
  let tellingDue = false;
  /** Tell the world whether it lists the name, one call at a time: a telling that falls due
   *  while one is under way is made after it, once, and says what holds then. Nothing waits for
   *  a telling but `stop`: a world that is slow to answer holds up no order and no wake. */
  const tell = (): void => {
    if (tellingDue) return;
    tellingDue = true;
    telling = telling
      .catch(() => undefined)
      .then(async () => {
        tellingDue = false;
        const told = held;
        if (stopped || hooks === undefined || told === undefined) return;
        const expired = deps.nowMs() >= told.to;
        try {
          await hooks.name(!expired && asks?.refused !== true);
        } catch (error) {
          warn(`the world was not told its names: ${words(messageOf(error))}`);
          return;
        }
        // A certificate renewed meanwhile has its name put back by the next telling.
        if (!expired || held !== told || unlistedSaid === told) return;
        unlistedSaid = told;
        warn(`the world no longer lists ${name}`);
      });
    void tracked(telling);
  };

  const renew = async (): Promise<void> => {
    try {
      const issued = await asked();
      sayTerms(issued.terms);
      const next = await keepIssued(issued);
      if (stopped) return;
      held = next;
      try {
        hooks?.serve(issued.certPem, keyPem);
      } catch (error) {
        warn(
          `the renewed certificate for ${name} is kept and not served, which a restart does: ${words(messageOf(error))}`,
        );
      }
      deps.say(`certificate for ${name} renewed, valid until ${day(next.to)}`);
      warnOfClock(next);
      tell();
    } catch (error) {
      if (stopped) return;
      if (error instanceof AcmeError) sayTerms(error.terms);
      warn(`the certificate for ${name} was not renewed: ${messageOf(error)}`);
      if (error instanceof AcmeError && error.refused) tell();
    } finally {
      ordering = false;
    }
  };

  /** Whether `certificate` was due when it was asked for, or is within a tenth of its life of then:
   *  this computer's clock is far ahead, or the authority gave the dates of the one before again. */
  const dueTooSoon = (certificate: Held, made: Asks): boolean =>
    made.failures === 0 &&
    made.askedAt >= dueAt(certificate) - (certificate.to - certificate.from) / TOO_SOON_LIFE_SHARE;

  /** How long after an ask the next may follow. */
  const spacing = (certificate: Held, made: Asks): number => {
    const life = certificate.to - certificate.from;
    if (made.failures >= 1) {
      const longest = Math.max(RETRY_FIRST_MS, Math.floor(life / RETRY_LIFE_SHARE));
      return Math.min(RETRY_MAX_MS, longest, RETRY_FIRST_MS * 2 ** (made.failures - 1));
    }
    const usual = Math.min(ISSUED_WAIT_MAX_MS, Math.floor(life / 3));
    if (!dueTooSoon(certificate, made)) return usual;
    // Asking at the usual spacing would ask for as long as the clock is wrong.
    const left = Math.floor((certificate.to - made.askedAt) / 2);
    return Math.min(RETRY_MAX_MS, Math.max(usual, left));
  };
  const warnOfClock = (certificate: Held): void => {
    if (asks === undefined || !dueTooSoon(certificate, asks)) return;
    warn(
      `the certificate for ${name} is due for renewal too soon after it was issued: is this computer's clock right? The next is asked for in ${minutes(spacing(certificate, asks))} minutes at the earliest`,
    );
  };
  /** The earliest wall-clock time the next order may be placed. */
  const allowedAt = (certificate: Held, made: Asks): number =>
    made.askedAt + spacing(certificate, made);

  /** Arm the next wake: at the next time something could change (the certificate due or
   *  expired, an order allowed), at once when an order could be placed now. */
  const arm = (): void => {
    if (stopped || held === undefined) return;
    const now = deps.nowMs();
    const due = dueAt(held);
    const times = [due, held.to];
    if (asks !== undefined && now >= due && !ordering) {
      times.push(Math.max(allowedAt(held, asks), now + WAKE_MIN_MS));
    }
    const next = times
      .filter((time) => time > now)
      .reduce((soonest, time) => Math.min(soonest, time), now + WAKE_MAX_MS);
    cancelWake = deps.timer(Math.min(WAKE_MAX_MS, Math.max(WAKE_MIN_MS, next - now)), () => {
      void tracked(wake());
    });
  };

  const wake = async (): Promise<void> => {
    try {
      if (stopped || held === undefined) return;
      const now = deps.nowMs();
      // An order in flight writes the record itself.
      if (!ordering) {
        await settleClock(now).catch((error: unknown) => {
          warn(`the certificate's record could not be written: ${words(messageOf(error))}`);
        });
      }
      if (now >= held.to && expirySaid !== held) {
        expirySaid = held;
        warn(`the certificate for ${name} has expired and is still served`);
      }
      tell();
      if (stopped || ordering || asks === undefined) return;
      if (now >= dueAt(held) && deps.nowMs() >= allowedAt(held, asks)) {
        ordering = true;
        void tracked(renew());
      }
    } catch (error) {
      warn(`the certificate for ${name} was not looked after: ${words(messageOf(error))}`);
    } finally {
      arm();
    }
  };

  const started = async (): Promise<Certified> => {
    keyPem = ensureWorldCert(request.dir, deps.tokens).keyPem;
    kept = keptDirectory(request.dir);
    asks = asksOf(recordOf(statePath()), directory, name);
    const now = deps.nowMs();
    const certPem = asks === undefined ? undefined : recordOf(certPath());
    if (
      asks !== undefined &&
      certPem !== undefined &&
      certificateRefusal(certPem, { identifier, keyPem, nowMs: now }) === undefined
    ) {
      held = heldOf(certPem);
      return { certPem, keyPem, named: !asks.refused };
    }
    await settleClock(now);
    if (asks !== undefined && asks.failures >= 1 && now < asks.askedAt + RETRY_FIRST_MS) {
      throw new WorldRefusal(
        `the certificate authority was asked for a certificate for ${name} ${minutes(now - asks.askedAt)} minutes ago and none is kept; it can be asked again in ${minutes(asks.askedAt + RETRY_FIRST_MS - now)} minutes`,
      );
    }
    const issued = await asked().catch((error: unknown) => {
      if (error instanceof AcmeError) sayTerms(error.terms);
      throw error;
    });
    sayTerms(issued.terms);
    held = await keepIssued(issued);
    if (!stopped) deps.say(`certificate for ${name} issued, valid until ${day(held.to)}`);
    warnOfClock(held);
    return { certPem: issued.certPem, keyPem, named: true };
  };

  return {
    start: () =>
      tracked(
        (async () => {
          if (stopped) throw new WorldRefusal(GIVEN_UP);
          try {
            return await started();
          } catch (error) {
            if (error instanceof WorldRefusal) throw error;
            throw new WorldRefusal(`no certificate for ${name}: ${messageOf(error)}`);
          }
        })(),
      ),
    keep: (given) => {
      if (stopped || held === undefined || hooks !== undefined) return;
      hooks = given;
      arm();
    },
    stop: () => {
      stopping ??= (async () => {
        stopped = true;
        cancelWake();
        giveUp();
        while (inFlight.size > 0) await Promise.all([...inFlight]);
      })();
      return stopping;
    },
  };
}

/** How long the authority has to answer one request, whole. */
const REQUEST_MS = 30_000;
/** More than a directory, an order or a certificate chain holds. */
const ANSWER_MAX_BYTES = 262_144;
/** The connections the challenge answerer holds. One more drops the oldest of the address that
 *  holds the most, so an address that floods pushes out its own and not the authority's. */
const ANSWERER_MAX = 16;
/** How long one connection to the answerer lasts, whatever it sends. */
const EXCHANGE_MS = 5_000;

function nodeRequest({ method, url, headers, body, signal }: AcmeAsk): Promise<AcmeAnswer> {
  return new Promise((resolve, reject) => {
    let target: URL;
    try {
      target = new URL(url);
    } catch {
      reject(new Error('not an address'));
      return;
    }
    if (target.protocol !== 'https:') {
      reject(new Error('not an https: address'));
      return;
    }
    let settled = false;
    const fail = (error: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(limit);
      reject(error);
    };
    const sent = https.request(
      target,
      {
        method,
        headers: {
          ...headers,
          ...(body === undefined ? {} : { 'content-length': Buffer.byteLength(body) }),
        },
        agent: false,
        signal,
        // Whatever the environment says: the authority is always checked.
        rejectUnauthorized: true,
      },
      (response) => {
        const chunks: Buffer[] = [];
        let size = 0;
        response.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > ANSWER_MAX_BYTES) sent.destroy(new Error('its answer is too large'));
          else chunks.push(chunk);
        });
        response.on('error', fail);
        response.on('end', () => {
          if (settled || !response.complete) return;
          settled = true;
          clearTimeout(limit);
          const flat: Record<string, string | undefined> = {};
          for (const [key, value] of Object.entries(response.headers)) {
            flat[key] = Array.isArray(value) ? value[0] : value;
          }
          resolve({
            status: response.statusCode ?? 0,
            headers: flat,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    const limit = setTimeout(
      () => sent.destroy(new Error(`no whole answer in ${REQUEST_MS / 1000} seconds`)),
      REQUEST_MS,
    );
    sent.on('error', fail);
    // Whatever else a connection that ended early gave rise to, the request closes.
    sent.on('close', () => fail(new Error('its answer was cut off')));
    sent.end(body);
  });
}

/** Take out of `sockets` (oldest first, not empty) the oldest among those whose remote address
 *  holds the most of them. */
function crowded(sockets: Socket[]): Socket {
  const held = new Map<string | undefined, number>();
  for (const { remoteAddress } of sockets) {
    held.set(remoteAddress, (held.get(remoteAddress) ?? 0) + 1);
  }
  const most = Math.max(...held.values());
  const at = sockets.findIndex(({ remoteAddress }) => held.get(remoteAddress) === most);
  return sockets.splice(at, 1)[0];
}

function nodeListen(
  address: string,
  port: number,
  answer: (request: ChallengeRequest) => string | undefined,
): Promise<Answerer> {
  return new Promise((resolve, reject) => {
    /** The connections held, oldest first. */
    const sockets: Socket[] = [];
    // A request with no Host is `answer`'s to refuse, as every other.
    const server = http.createServer({ requireHostHeader: false }, (request, response) => {
      const body = answer({
        method: request.method ?? '',
        target: request.url ?? '',
        host: request.headers.host,
      });
      if (body === undefined) {
        response.writeHead(404, { connection: 'close', 'content-length': 0 }).end();
        return;
      }
      response
        .writeHead(200, {
          connection: 'close',
          'content-type': 'application/octet-stream',
          'content-length': Buffer.byteLength(body),
        })
        .end(body);
    });
    server.on('connection', (socket) => {
      if (sockets.length >= ANSWERER_MAX) crowded(sockets).destroy();
      sockets.push(socket);
      const limit = setTimeout(() => socket.destroy(), EXCHANGE_MS);
      socket.on('error', () => undefined);
      socket.once('close', () => {
        clearTimeout(limit);
        const at = sockets.indexOf(socket);
        if (at !== -1) sockets.splice(at, 1);
      });
    });
    // What Node would answer by itself gets no answer at all.
    const drop = (_request: unknown, socket: { destroy(): unknown }): void => {
      socket.destroy();
    };
    server.on('checkContinue', (request) => request.socket.destroy());
    server.on('checkExpectation', (request) => request.socket.destroy());
    server.on('clientError', drop);
    server.on('upgrade', drop);
    server.on('connect', drop);
    server.once('error', reject);
    server.listen(port, address, () => {
      server.off('error', reject);
      server.on('error', () => undefined);
      resolve({
        close: () =>
          new Promise((closed) => {
            server.close(() => closed());
            for (const socket of [...sockets]) socket.destroy();
          }),
      });
    });
  });
}

/** The real transport and answerer. A request is an `https:` one, its certificate checked
 *  against the system's authorities (and `NODE_EXTRA_CA_CERTS`), with 30 s for its whole answer
 *  of at most 256 KiB; no redirect is followed. The answerer holds at most 16 connections (one
 *  more drops the oldest of the address holding the most), gives each 5 s, and sends nothing
 *  Node would send by itself. */
export function nodeAcmeDeps(): AcmeDeps {
  return {
    request: nodeRequest,
    listen: nodeListen,
    timer: (ms, run) => {
      const timer = setTimeout(run, ms);
      return () => clearTimeout(timer);
    },
  };
}
