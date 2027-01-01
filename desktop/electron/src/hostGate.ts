// The host gate: the one listener a page reaches when this shell hosts a world. It listens on the
// world's loopback port, lets through the pinned SDK's connection requests and a ping, and sends
// the bundled host a request it wrote itself from the parts it checked. The host answers any
// Origin and looks up the keys of whatever issuer a token names, so nothing reaches it unchecked.
//
// A world opened to friends gets a second listener of the same gate beyond loopback
// (`listenBeyond`): TLS 1.3 only, with the world's own certificate, under the same rules, and
// serving the client page to a browser. It holds a bounded number of connections, and it alone
// answers the world's door (./worldDoor), which the gate asks itself and never sends to the host.
// Where the build names an account service, its pages carry a policy under which a browser can
// sign in there, and it serves the page again at the path a sign-in comes back to.
// The host itself never listens beyond loopback.
//
// These rules are TypeScript because the gate runs only where Node does: docs/DECISIONS.md "The
// host gate is the only door to a bundled host" and "Private servers carry their own encryption".
import { createPrivateKey, X509Certificate } from 'node:crypto';
import { constants, realpathSync } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import * as http from 'node:http';
import * as https from 'node:https';
import { isIPv4, type Socket } from 'node:net';
import { join, sep } from 'node:path';
import type { Duplex } from 'node:stream';
import { renderShellConfigScript } from '../../../client/src/net/shellDocument';
import {
  account_service_origin,
  browser_page_policy,
  content_security_policy,
  content_type,
  game_scheme,
  permissions_policy,
  referrer_policy,
  served_file,
  world_origin,
} from './core';
import { APP_HOST } from './origin';
import type { Door } from './worldDoor';

/** The largest token the gate reads, in bytes. */
export const TOKEN_MAX_BYTES = 4096;
/** The issuer a bundled host's own tokens name. */
export const HOST_ISSUER = 'localhost';

/** How long the gate waits for the host's answer before it answers 502 itself. */
const HOST_ANSWER_MS = 10_000;
/** The largest answer body the gate carries back from a plain request. */
const ANSWER_MAX_BYTES = 65_536;
/** How long a socket the gate has ended may stay open for its peer to read what was written. */
const LINGER_MS = 1_000;

/** A database name the gate writes into a route. */
export const DB_NAME = /^[A-Za-z0-9_-]{1,64}$/;
const TOKEN_SEGMENT = /^[A-Za-z0-9_-]+$/;
const ISS_KEY = '"iss"';
const TOKEN_TARGET = '/v1/identity/websocket-token';
const DOOR_TARGET = '/v1/door';
/** The largest body a door request may declare, in bytes. */
export const DOOR_BODY_MAX_BYTES = 2048;
const DOOR_LENGTH = /^[0-9]{1,4}$/;

/** How many connections the listener beyond loopback carries to the host as upgrades at once:
 *  from all addresses, and from one. */
export const UPGRADED_MAX = 32;
export const UPGRADED_PER_ADDRESS_MAX = 4;
/** How many other connections it holds at once (handshakes, page loads, door requests): from all
 *  addresses, and from one. One browser loading the page opens six. */
export const PLAIN_MAX = 64;
export const PLAIN_PER_ADDRESS_MAX = 16;

const MAPPED_IPV4 = /^::ffff:([0-9.]+)$/;

/** The source an address counts as: an IPv4-mapped IPv6 address is its IPv4 address, so one
 *  machine is one source however its address is written; anything else is itself, lower case. */
export function sourceOf(address: string | undefined): string {
  const lower = (address ?? '').toLowerCase();
  const mapped = MAPPED_IPV4.exec(lower)?.[1];
  return mapped !== undefined && isIPv4(mapped) ? mapped : lower;
}
const WS_KEY = /^[A-Za-z0-9+/]{22}==$/;
const WS_PROTOCOLS = /^[A-Za-z0-9.]+(?:, ?[A-Za-z0-9.]+)*$/;
const WS_PROTOCOLS_MAX_CHARS = 128;
const BOOLEAN = /^(?:true|false)$/;
const HEX_ID = /^[0-9a-f]{1,32}$/;
/** The values the gate lets through for each subscribe parameter but `token`. */
const QUERY_VALUES: ReadonlyMap<string, RegExp> = new Map([
  ['compression', /^(?:None|Gzip|Brotli)$/],
  ['light', BOOLEAN],
  ['confirmed', BOOLEAN],
  ['connection_id', HEX_ID],
  ['session_id', HEX_ID],
]);

const strictUtf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** The text of a token segment, or `undefined` unless it is canonical base64url of UTF-8. */
function segmentText(segment: string): string | undefined {
  const bytes = Buffer.from(segment, 'base64url');
  if (bytes.toString('base64url') !== segment) return undefined;
  try {
    return strictUtf8.decode(bytes);
  } catch {
    return undefined;
  }
}

/** The JSON object `text` holds, or `undefined`. */
function jsonObject(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text);
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
    return value as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

/** Why the gate refuses `token` (a non-empty reason), or `undefined` when it lets it through.
 *
 *  The gate reads the issuer the way the strictest reader would: one spelling of each segment, no
 *  escape that could spell `iss` another way, and no second `iss` for a parser that keeps the
 *  first where this one keeps the last. The signature is the host's to verify. */
export function tokenRefusal(token: string): string | undefined {
  if (Buffer.byteLength(token) > TOKEN_MAX_BYTES) return 'the token is too long';
  const segments = token.split('.');
  const [header, payload] = segments;
  if (
    segments.length !== 3 ||
    header === undefined ||
    payload === undefined ||
    !segments.every((segment) => TOKEN_SEGMENT.test(segment))
  ) {
    return 'the token is not three base64url segments';
  }
  const headerText = segmentText(header);
  const payloadText = segmentText(payload);
  if (headerText === undefined || payloadText === undefined) {
    return 'a token segment is not canonical base64url of UTF-8 text';
  }
  const claims = jsonObject(payloadText);
  if (jsonObject(headerText) === undefined || claims === undefined) {
    return 'a token segment is not a JSON object';
  }
  if (payloadText.includes('\\')) return 'the token payload holds an escape';
  if (payloadText.split(ISS_KEY).length !== 2)
    return 'the token payload does not name its issuer exactly once';
  if (!Object.hasOwn(claims, 'iss') || claims.iss !== HOST_ISSUER) {
    return 'the token names another issuer';
  }
  return undefined;
}

/** Where a host listens: a loopback address and a port. */
export interface Endpoint {
  readonly address: string;
  readonly port: number;
}

export interface GateWorld {
  /** The world's fixed loopback port: the gate's own. */
  readonly port: number;
  /** The game page's origin under this shell. */
  readonly origin: string;
  readonly db: string;
}

export interface GateRequest {
  readonly method: string;
  /** The request target as sent (path and query), undecoded. */
  readonly target: string;
  /** Whether it arrived as an HTTP upgrade. */
  readonly upgrade: boolean;
  /** How many bytes arrived past the request's head (an upgrade's `head`); 0 otherwise. */
  readonly head: number;
  /** Node's `rawHeaders`: name, value, name, value. */
  readonly rawHeaders: readonly string[];
}

type Headers = Readonly<Record<string, string>>;

export type GateAnswer =
  | {
      readonly kind: 'refuse';
      readonly status: 400 | 401 | 403 | 404;
      readonly reason: string;
      /** Headers of the refusal: empty except on the token route once Host and Origin passed. */
      readonly headers: Headers;
    }
  | { readonly kind: 'preflight'; readonly headers: Headers }
  | {
      readonly kind: 'forward';
      readonly method: 'GET' | 'POST';
      /** Written again from the parts the gate checked. */
      readonly target: string;
      /** Every header of the request the gate sends the host: nothing else is sent. */
      readonly headers: Headers;
      /** Headers the gate adds to the host's answer. */
      readonly responseHeaders: Headers;
    }
  /** Send the file `file` of the client bundle: one of the listener's `files`. */
  | { readonly kind: 'page'; readonly file: string; readonly headers: Headers }
  /** Send `body`, the script that sets the shell document, in the place of `/shell-config.js`. */
  | { readonly kind: 'document'; readonly body: string; readonly headers: Headers }
  /** Ask the world's door with the request's body and this `Authorization` value (none, or one
   *  `Bearer` token the issuer rule lets through), and send its answer with `headers`. */
  | {
      readonly kind: 'door';
      readonly authorization: string | undefined;
      readonly headers: Headers;
    };

/** The listener a request arrived at, when it is not the loopback one. */
export interface BeyondFace {
  /** Every authority this listener answers to, as a browser writes it in `Host`: `host:port`, or
   *  `host` alone on port 443. Each is one `listenBeyond` accepts. */
  readonly names: readonly string[];
  /** The names of the client bundle's files (`listBundleFiles`). */
  readonly files: readonly string[];
  /** Whether this listener has a door to ask. */
  readonly door?: boolean;
  /** The account service this build's page signs a browser in at, as `account_service_origin`
   *  writes it; absent: the build names none. */
  readonly accountService?: string;
}

type Refusal = Extract<GateAnswer, { kind: 'refuse' }>;

const refuse = (status: Refusal['status'], reason: string, headers: Headers = {}): Refusal => ({
  kind: 'refuse',
  status,
  reason,
  headers,
});

type Route =
  | { readonly name: 'ping' | 'preflight' | 'token' | 'document' | 'door' }
  | { readonly name: 'subscribe'; readonly path: string; readonly query: string | undefined }
  | { readonly name: 'page'; readonly file: string };

const DOCUMENT_FILE = 'shell-config.js';
/** The one path the account service sends a browser back to after a sign-in. */
const RETURN_PATH = '/bind-return';
const NO_STORE: Headers = { 'Cache-Control': 'no-store' };

/** The route of a request only the listener beyond loopback answers: a `POST` to the door when it
 *  has one, or a plain `GET` of the shell document or of a file of the bundle, by the target up to
 *  its query, nothing decoded. Where the build names an account service, the path a sign-in comes
 *  back to is the page itself, what `/` serves. */
function servedRoute(
  { method, target, upgrade }: GateRequest,
  { files, door, accountService }: BeyondFace,
): Route | undefined {
  if (upgrade) return undefined;
  if (door === true && method === 'POST' && target === DOOR_TARGET) return { name: 'door' };
  if (method !== 'GET') return undefined;
  const query = target.indexOf('?');
  const path = query < 0 ? target : target.slice(0, query);
  if (path === `/${DOCUMENT_FILE}`) return { name: 'document' };
  const asked = accountService !== undefined && path === RETURN_PATH ? '/' : path;
  const file = files[served_file(asked, [...files]) ?? -1];
  return file === undefined ? undefined : { name: 'page', file };
}

/** The route a request names: method, target and upgrade together, nothing decoded. */
function routeOf({ method, target, upgrade }: GateRequest, db: string): Route | undefined {
  if (!upgrade) {
    if (method === 'GET' && target === '/v1/ping') return { name: 'ping' };
    if (method === 'OPTIONS' && target === TOKEN_TARGET) return { name: 'preflight' };
    if (method === 'POST' && target === TOKEN_TARGET) return { name: 'token' };
    return undefined;
  }
  const path = `/v1/database/${db}/subscribe`;
  if (method !== 'GET') return undefined;
  if (target === path) return { name: 'subscribe', path, query: undefined };
  if (target.startsWith(`${path}?`)) {
    return { name: 'subscribe', path, query: target.slice(path.length + 1) };
  }
  return undefined;
}

/** The subscribe query written again from its checked pairs, or why it is refused. */
function checkedQuery(query: string): string | Refusal {
  const seen = new Set<string>();
  for (const pair of query.split('&')) {
    const equals = pair.indexOf('=');
    if (equals < 0) return refuse(400, 'a query parameter has no value');
    const name = pair.slice(0, equals);
    const value = pair.slice(equals + 1);
    const allowed = QUERY_VALUES.get(name);
    if (name !== 'token' && allowed === undefined) {
      return refuse(400, 'a query parameter is not one the SDK sends');
    }
    if (seen.has(name)) return refuse(400, 'a query parameter is given twice');
    seen.add(name);
    if (allowed === undefined) {
      const reason = tokenRefusal(value);
      if (reason !== undefined) return refuse(401, reason);
    } else if (!allowed.test(value)) {
      return refuse(400, `the ${name} parameter has a value the SDK does not send`);
    }
  }
  return query;
}

/** What the gate does with `request` for `world`. Pure.
 *
 *  `beyond` is given for a request that arrived at the listener beyond loopback. The rules are
 *  the loopback ones, with these differences. The `Host` must be one of the listener's names.
 *  The `Origin` may also be `https://<Host>`: the page this listener served. Two routes are
 *  added, which a browser's navigation asks with no `Origin`: `/shell-config.js`, answered with a
 *  document naming `wss://<Host>` and no fingerprint (a browser checks none), and the bundle's
 *  files. A listener with a door adds `POST /v1/door`, from the game page or, like the shell's
 *  own ping, with neither header a browser adds: its body is JSON of a declared length up to
 *  `DOOR_BODY_MAX_BYTES`, and a token it carries passes the issuer rule. Every answer there
 *  forbids keeping it. A face that names an account service answers `GET /bind-return` with the
 *  page, and sends the document and every page under the policy that lets a browser sign in at
 *  that service, with the `Referrer-Policy` under which the sign-in's post carries the page's
 *  origin. */
export function gateAnswer(
  request: GateRequest,
  world: GateWorld,
  beyond?: BeyondFace,
): GateAnswer {
  const answer = decided(request, world, beyond);
  if (beyond === undefined) return answer;
  return answer.kind === 'forward'
    ? { ...answer, responseHeaders: { ...answer.responseHeaders, ...NO_STORE } }
    : { ...answer, headers: { ...answer.headers, ...NO_STORE } };
}

function decided(
  request: GateRequest,
  world: GateWorld,
  beyond: BeyondFace | undefined,
): GateAnswer {
  const route =
    routeOf(request, world.db) ?? (beyond === undefined ? undefined : servedRoute(request, beyond));
  if (route === undefined) return refuse(404, 'not a request the gate forwards');

  const valuesOf = (name: string): string[] =>
    request.rawHeaders.filter(
      (_, i) => i % 2 === 1 && request.rawHeaders[i - 1]?.toLowerCase() === name,
    );
  const only = (name: string): string | undefined => {
    const values = valuesOf(name);
    return values.length === 1 ? values[0] : undefined;
  };

  const host = only('host');
  const atGate =
    host !== undefined &&
    (beyond === undefined ? host === `127.0.0.1:${world.port}` : beyond.names.includes(host));
  if (!atGate) return refuse(403, 'the Host is not the gate');
  const served = route.name === 'page' || route.name === 'document';
  // The shell's own ping and knock are not a page's requests: they carry neither header a
  // browser adds.
  const own =
    (route.name === 'ping' || route.name === 'door') &&
    valuesOf('origin').length === 0 &&
    valuesOf('sec-fetch-site').length === 0;
  const origin = only('origin');
  const fromPage =
    origin === world.origin || (beyond !== undefined && origin === `https://${host}`);
  if (!served && !own && !fromPage) return refuse(403, 'the Origin is not the game page');

  // From here a refusal on the token route carries the CORS header, so the page reads its status.
  const cors: Headers = {
    'Access-Control-Allow-Origin': fromPage && origin !== undefined ? origin : world.origin,
    Vary: 'Origin',
  };
  const late: Headers = route.name === 'token' || route.name === 'preflight' ? cors : {};

  const lengths = valuesOf('content-length');
  const authorizations = valuesOf('authorization');
  if (route.name === 'door') {
    const [length] = lengths;
    if (
      valuesOf('transfer-encoding').length > 0 ||
      lengths.length !== 1 ||
      length === undefined ||
      !DOOR_LENGTH.test(length) ||
      Number(length) > DOOR_BODY_MAX_BYTES ||
      only('content-type') !== 'application/json'
    ) {
      return refuse(400, 'not a door request: a JSON body of a declared length');
    }
    const [authorization] = authorizations;
    if (
      authorizations.length > 1 ||
      (authorization !== undefined &&
        (!authorization.startsWith('Bearer ') ||
          tokenRefusal(authorization.slice('Bearer '.length)) !== undefined))
    ) {
      return refuse(401, 'the door takes no token, or one Bearer token of this host');
    }
    return { kind: 'door', authorization, headers: { 'Content-Type': 'application/json' } };
  }
  if (
    valuesOf('transfer-encoding').length > 0 ||
    lengths.length > 1 ||
    lengths.some((length) => length !== '0') ||
    request.head > 0
  ) {
    return refuse(400, 'the request carries a body', late);
  }

  if (route.name === 'token') {
    const [authorization] = authorizations;
    if (authorizations.length !== 1 || authorization?.startsWith('Bearer ') !== true) {
      return refuse(401, 'the token exchange needs one Bearer token', late);
    }
    const token = authorization.slice('Bearer '.length);
    const reason = tokenRefusal(token);
    if (reason !== undefined) return refuse(401, reason, late);
    return {
      kind: 'forward',
      method: 'POST',
      target: TOKEN_TARGET,
      headers: { Authorization: `Bearer ${token}`, 'Content-Length': '0' },
      responseHeaders: cors,
    };
  }
  if (authorizations.length > 0) {
    return refuse(401, 'an Authorization header on a request that takes none', late);
  }

  if (route.name === 'ping') {
    return { kind: 'forward', method: 'GET', target: '/v1/ping', headers: {}, responseHeaders: {} };
  }
  if (route.name === 'page' || route.name === 'document') {
    const uri = `wss://${host}`;
    const file = route.name === 'page' ? route.file : DOCUMENT_FILE;
    const service = beyond?.accountService;
    const headers: Headers = {
      'Content-Security-Policy':
        service === undefined ? content_security_policy(uri) : browser_page_policy(uri, service),
      ...(service === undefined ? {} : { 'Referrer-Policy': referrer_policy(service) }),
      'X-Content-Type-Options': 'nosniff',
      'Permissions-Policy': permissions_policy(),
      'Content-Type': content_type(file) ?? 'application/octet-stream',
    };
    if (route.name === 'page') return { kind: 'page', file, headers };
    const connection = { uri, db: world.db, kind: 'private' as const };
    return { kind: 'document', body: renderShellConfigScript({ connection }), headers };
  }
  if (route.name !== 'subscribe') {
    return {
      kind: 'preflight',
      headers: {
        ...cors,
        'Access-Control-Allow-Methods': 'POST',
        'Access-Control-Allow-Headers': 'authorization',
        'Access-Control-Max-Age': '600',
      },
    };
  }

  const query = route.query === undefined ? undefined : checkedQuery(route.query);
  if (typeof query === 'object') return query;

  const key = only('sec-websocket-key');
  const protocols = valuesOf('sec-websocket-protocol');
  const [protocol] = protocols;
  if (
    only('upgrade')?.toLowerCase() !== 'websocket' ||
    only('sec-websocket-version') !== '13' ||
    key === undefined ||
    !WS_KEY.test(key) ||
    protocols.length > 1 ||
    (protocol !== undefined &&
      (!WS_PROTOCOLS.test(protocol) || protocol.length > WS_PROTOCOLS_MAX_CHARS))
  ) {
    return refuse(400, 'not the WebSocket upgrade the SDK sends');
  }
  return {
    kind: 'forward',
    method: 'GET',
    target: query === undefined ? route.path : `${route.path}?${query}`,
    headers: {
      Connection: 'Upgrade',
      Upgrade: 'websocket',
      'Sec-WebSocket-Version': '13',
      'Sec-WebSocket-Key': key,
      ...(protocol === undefined ? {} : { 'Sec-WebSocket-Protocol': protocol }),
    },
    responseHeaders: {},
  };
}

export interface GateOptions extends GateWorld {
  /** Where the host listens. A function is asked at every request the gate would forward; while it
   *  gives `undefined` the request is answered 502 and no connection is made. */
  readonly host: Endpoint | (() => Endpoint | undefined);
}

export interface Gate {
  /** Stop listening and destroy every socket the gate holds, upgraded ones included. */
  close(): Promise<void>;
}

export interface BeyondOptions {
  /** The IPv4 address of the interface to listen on. */
  readonly address: string;
  readonly port: number;
  /** `BeyondFace.names`: at least one. */
  readonly names: readonly string[];
  /** The certificate to serve and its private key (./openToFriends `ServedDeps`). */
  readonly certPem: string;
  readonly keyPem: string;
  /** The client bundle a browser is served: its directory and `listBundleFiles` of it. */
  readonly page: { readonly dir: string; readonly files: readonly string[] };
  /** The world's door: with it the listener answers `POST /v1/door` by asking it. */
  readonly door?: Door;
  /** `BeyondFace.accountService`, as the build names it. */
  readonly accountService?: string;
}

export interface BeyondListener {
  /** Stop listening and destroy every socket that came in this way, upgraded ones included. The
   *  loopback listener and its sockets stay. */
  close(): Promise<void>;
  /** Serve `certPem` with `keyPem` to every connection made from now on, under the listener's
   *  own TLS settings; connections already made stay as they are. Throws, still serving the
   *  certificate it had, when `certPem` holds no certificate, when it is not the key's, when no
   *  TLS 1.3 server can be made from the pair, and once the listener is closed. */
  recertify(certPem: string, keyPem: string): void;
}

export interface HostGate extends Gate {
  /** Listen on `address:port` as well: TLS 1.3 with `certPem` (then what `recertify` gave) and
   *  nothing else, the requests decided by `gateAnswer` with this listener's names and files, a
   *  request with no `Host` among them. A connection that completes no TLS 1.3 handshake gets no
   *  HTTP byte.
   *  Dropped with no answer: a connection 10 s old with no handshake done, one that has sent no
   *  whole request head 10 s after its handshake, one whose head Node cannot read, one whose
   *  HTTP/1.1 request, not an upgrade, has an `Expect` header, and a door request whose declared
   *  body has not all arrived 10 s after its head. Dropped part-way: a page file's reader that
   *  no further piece of the file could be sent to for 30 s.
   *
   *  It holds at most `PLAIN_MAX` connections that are not carried upgrades, `PLAIN_PER_ADDRESS_MAX`
   *  from one source (`sourceOf`): one accepted beyond that is closed with no byte written. It
   *  carries at most `UPGRADED_MAX` upgrades to the host, `UPGRADED_PER_ADDRESS_MAX` from one
   *  source: a place is taken before the host is asked and kept until the connection closes, and
   *  an upgrade with no place is answered 503.
   *
   *  Rejects, listening nowhere, for an `address` that is not an IPv4 address; an empty `names`; a
   *  name that is not a lower-case `host[:port]` as a browser writes it (so none ending in
   *  `:443`); a port outside 1 to 65535; a certificate that is not the key's; an account service
   *  the shell's rules refuse; a second listener while one is open or opening; and once the gate
   *  is closed. */
  listenBeyond(options: BeyondOptions): Promise<BeyondListener>;
}

const asked = (request: http.IncomingMessage, upgrade: boolean, head: number): GateRequest => ({
  method: request.method ?? '',
  target: request.url ?? '',
  upgrade,
  head,
  rawHeaders: request.rawHeaders,
});

/** End `socket` after `last` and what is already queued for it; a peer that does not read it in
 *  time is cut off. */
function endSoon(socket: Duplex, last?: string): void {
  if (socket.destroyed) return;
  socket.end(last);
  const linger = setTimeout(() => socket.destroy(), LINGER_MS);
  socket.once('close', () => clearTimeout(linger));
}

/** The host's status as the gate passes it on: one no answer can carry is a 502. */
const carried = (status: number | undefined): number =>
  status !== undefined && status >= 200 && status <= 599 ? status : 502;

/** Answer an upgrade the gate does not carry with a bare status, then close its socket. */
function refuseUpgrade(socket: Duplex, status: number, headers: Headers): void {
  // Reading what the client still sends lets the close arrive as an end, not a reset that could
  // cost the client the status line.
  socket.resume();
  const lines = Object.entries(headers).map(([name, value]) => `${name}: ${value}\r\n`);
  endSoon(
    socket,
    `HTTP/1.1 ${status} ${http.STATUS_CODES[status] ?? ''}\r\n${lines.join('')}Connection: close\r\nContent-Length: 0\r\n\r\n`,
  );
}

const validPort = (port: number): boolean => Number.isInteger(port) && port >= 1 && port <= 65_535;

/** The game page's origin under a desktop shell: the origin a gate is given, by the shell that
 *  hosts a world and by a world served with no shell alike, since a friend's shell sends it. */
export function gameOrigin(): string {
  return `${game_scheme()}://${APP_HOST}`;
}

/** Whether `name` is an authority as a browser writes it in `Host` for a `wss:` page. */
export function isAuthority(name: string): boolean {
  if (typeof name !== 'string' || name.endsWith(':443')) return false;
  try {
    return world_origin(`wss://${name}`) === `wss://${name}`;
  } catch {
    return false;
  }
}

/** The bundle file `file` under `root` (a real path), open for reading, or `undefined` unless it
 *  is a plain file inside `root` that no link leads to. */
async function pageFile(
  root: string,
  file: string,
): Promise<{ handle: Awaited<ReturnType<typeof open>>; size: number } | undefined> {
  const path = join(root, ...file.split('/'));
  try {
    if (!path.startsWith(root + sep) || (await realpath(path)) !== path) return undefined;
    const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const found = await handle.stat();
    if (found.isFile()) return { handle, size: found.size };
    await handle.close();
  } catch {
    // Not there: the answer is a 404.
  }
  return undefined;
}

/** How long a connection beyond loopback has for its TLS handshake, then for a whole request
 *  head. */
const HEAD_MS = 10_000;
/** How long a page file waits for its reader to take the next piece of it (64 KiB): longer than
 *  HEAD_MS, so a slow line that is still reading is not cut off. */
const PAGE_IDLE_MS = 30_000;

/** What the listener beyond loopback serves TLS with: one certificate, TLS 1.3 and nothing
 *  older. Throws when `certPem` holds no certificate or it is not `keyPem`'s. */
function tlsSettings(
  certPem: string,
  keyPem: string,
): { readonly key: string; readonly cert: string; readonly minVersion: 'TLSv1.3' } {
  if (!new X509Certificate(certPem).checkPrivateKey(createPrivateKey(keyPem))) {
    throw new Error("the certificate is not the key's");
  }
  return { key: keyPem, cert: certPem, minVersion: 'TLSv1.3' };
}

/** The TLS server `given` asks for, listening nowhere yet, and the real path of the page's
 *  directory. Throws for options the listener beyond loopback does not open with. `names` is the
 *  caller's own copy of `given.names`. */
function securedServer(
  given: BeyondOptions,
  names: readonly string[],
): { readonly secure: https.Server; readonly root: string } {
  if (names.length === 0 || !names.every(isAuthority)) throw new Error('not a list of names');
  if (!isIPv4(given.address)) throw new Error('not an IPv4 address');
  if (!validPort(given.port)) throw new Error(`not a port: ${given.port}`);
  const root = realpathSync.native(given.page.dir);
  const secure = https.createServer({
    ...tlsSettings(given.certPem, given.keyPem),
    // A request with no Host is the gate's to refuse, as every other.
    requireHostHeader: false,
  });
  return { secure, root };
}

/** One connection beyond loopback, as it is counted. */
interface Counted {
  readonly address: string;
  readonly source: string;
  upgraded: boolean;
  closed: boolean;
}

interface ConnectionCounts {
  /** Count a connection just accepted from `address` among the plain ones; `undefined`, counting
   *  nothing, when there is no place. */
  readonly take: (address: string) => Counted | undefined;
  /** Know `counted` by `socket`, the one that shook hands. */
  readonly handOver: (socket: Duplex, counted: Counted) => void;
  /** The remote address `socket`'s connection was accepted from. */
  readonly addressOf: (socket: Duplex) => string;
  /** Count `socket`'s connection among the upgraded ones instead; false when there is no place. */
  readonly carry: (socket: Duplex) => boolean;
  /** Stop counting `counted`: called once, at its connection's close. */
  readonly release: (counted: Counted) => void;
}

/** The counts of one listener's connections. Every connection is counted from its accept to its
 *  close, by the source it came from: among the plain ones until the gate starts to carry its
 *  upgrade, among the upgraded ones after. */
function connectionCounts(): ConnectionCounts {
  const counts = { plain: new Map<string, number>(), upgraded: new Map<string, number>() };
  const totals = { plain: 0, upgraded: 0 };
  const count = (kind: 'plain' | 'upgraded', source: string, by: 1 | -1): void => {
    const now = (counts[kind].get(source) ?? 0) + by;
    if (now > 0) counts[kind].set(source, now);
    else counts[kind].delete(source);
    totals[kind] += by;
  };
  const full = (kind: 'plain' | 'upgraded', source: string, all: number, one: number): boolean =>
    totals[kind] >= all || (counts[kind].get(source) ?? 0) >= one;
  const accepted = new WeakMap<Duplex, Counted>();
  return {
    take: (address) => {
      const source = sourceOf(address);
      if (full('plain', source, PLAIN_MAX, PLAIN_PER_ADDRESS_MAX)) return undefined;
      count('plain', source, 1);
      return { address, source, upgraded: false, closed: false };
    },
    handOver: (socket, counted) => {
      accepted.set(socket, counted);
    },
    addressOf: (socket) => accepted.get(socket)?.address ?? '',
    carry: (socket) => {
      const counted = accepted.get(socket);
      if (counted === undefined || counted.closed || counted.upgraded) return false;
      if (full('upgraded', counted.source, UPGRADED_MAX, UPGRADED_PER_ADDRESS_MAX)) return false;
      count('plain', counted.source, -1);
      counted.upgraded = true;
      count('upgraded', counted.source, 1);
      return true;
    },
    release: (counted) => {
      counted.closed = true;
      count(counted.upgraded ? 'upgraded' : 'plain', counted.source, -1);
    },
  };
}

/** Drop what `secure` accepts beyond its places in `counts`, what does not finish its handshake
 *  and then send a whole request head in time, and what Node would answer by itself. */
function limitConnections(secure: https.Server, counts: ConnectionCounts): void {
  // A request Node would answer by itself (a head it cannot read, one too large, one that asks
  // leave to send its body) is dropped.
  secure.on('clientError', (_error, socket) => socket.destroy());
  secure.on('checkContinue', (request) => request.socket.destroy());
  secure.on('checkExpectation', (request) => request.socket.destroy());
  // A connection has HEAD_MS to finish its handshake, and HEAD_MS more to send one whole
  // request head. The first limit is kept by the connection's two ends: the socket that shook
  // hands is another object than the one that connected.
  const endsOf = (socket: Socket): string =>
    `${socket.remoteAddress} ${socket.remotePort} ${socket.localAddress} ${socket.localPort}`;
  const opening = new Map<string, { readonly slow: NodeJS.Timeout; readonly counted: Counted }>();
  secure.on('connection', (socket) => {
    const address = (socket as Socket).remoteAddress ?? '';
    const counted = counts.take(address);
    if (counted === undefined) {
      socket.destroy();
      return;
    }
    const ends = endsOf(socket as Socket);
    const forget = (): void => {
      if (opening.get(ends)?.slow === slow) opening.delete(ends);
    };
    const slow = setTimeout(() => {
      forget();
      socket.destroy();
    }, HEAD_MS);
    opening.set(ends, { slow, counted });
    socket.once('close', () => {
      clearTimeout(slow);
      forget();
      counts.release(counted);
    });
  });
  const waiting = new WeakMap<Duplex, NodeJS.Timeout>();
  secure.on('secureConnection', (socket) => {
    const ends = endsOf(socket);
    const shaken = opening.get(ends);
    opening.delete(ends);
    if (shaken === undefined) {
      // No accept is known for it: nothing counts it, so nothing is served on it.
      socket.destroy();
      return;
    }
    clearTimeout(shaken.slow);
    counts.handOver(socket, shaken.counted);
    const slow = setTimeout(() => socket.destroy(), HEAD_MS);
    waiting.set(socket, slow);
    socket.once('close', () => clearTimeout(slow));
  });
  const arrived = (socket: Duplex): void => clearTimeout(waiting.get(socket));
  secure.prependListener('request', (request) => arrived(request.socket));
  secure.prependListener('upgrade', (_request, socket) => arrived(socket));
}

/** Listen on `127.0.0.1:<port>` and forward to `host`. Rejects with an error whose `code` is
 *  `'EADDRINUSE'` when the port is taken; rejects with an `Error` for a `db` outside
 *  `^[A-Za-z0-9_-]{1,64}$`, an origin that is empty or not printable ASCII, or a port outside 1
 *  to 65535. */
export function startGate(options: GateOptions): Promise<HostGate> {
  const { port, origin, db } = options;
  const hostNow = (): Endpoint | undefined =>
    typeof options.host === 'function' ? options.host() : options.host;
  const world: GateWorld = { port, origin, db };
  if (!DB_NAME.test(db)) return Promise.reject(new Error(`not a database name: ${db}`));
  if (!/^[\x21-\x7e]+$/.test(origin)) return Promise.reject(new Error('not an origin'));
  if (!validPort(port)) return Promise.reject(new Error(`not a port: ${port}`));

  type Held = Set<{ destroy(): unknown }>;

  /** What the listener beyond loopback gives `serve`. */
  interface Beyond {
    readonly face: BeyondFace;
    /** The real path of the bundle it serves. */
    readonly root: string;
    readonly door: Door | undefined;
    /** The remote address `socket`'s connection was accepted from. */
    addressOf(socket: Duplex): string;
    /** Count `socket`'s connection among the carried upgrades; false when there is no place. */
    carry(socket: Duplex): boolean;
  }

  /** Have `server` answer as the gate. `held` gets every socket and pending request that came in
   *  through it, so closing the listener can end them all; `beyond` is given for the listener
   *  beyond loopback. */
  const serve = (server: http.Server, held: Held, beyond?: Beyond): void => {
    const hold = <T extends Duplex | http.ClientRequest>(item: T): T => {
      held.add(item);
      item.once('close', () => held.delete(item));
      return item;
    };
    const ask = (
      host: Endpoint,
      answer: Extract<GateAnswer, { kind: 'forward' }>,
    ): http.ClientRequest =>
      hold(
        http.request({
          host: host.address,
          port: host.port,
          method: answer.method,
          path: answer.target,
          headers: answer.headers,
          agent: false,
        }),
      );

    server.on('connection', hold);

    // One request a connection. Every answer closes its connection, so a second request on one is
    // not the SDK's: the connection is dropped, and nothing queues up behind an unanswered request.
    const served = new WeakSet<Duplex>();
    const first = (socket: Duplex): boolean => {
      if (served.has(socket)) {
        socket.destroy();
        return false;
      }
      served.add(socket);
      return true;
    };

    server.on('request', (request, response) => {
      if (!first(request.socket)) return;
      const answer = gateAnswer(asked(request, false, 0), world, beyond?.face);
      if (answer.kind === 'preflight') {
        response.writeHead(204, { ...answer.headers, Connection: 'close' }).end();
        return;
      }
      let answered = false;
      const reply = (status: number, headers: Headers, body: Buffer = Buffer.alloc(0)): void => {
        if (answered) return;
        answered = true;
        response
          .writeHead(status, { ...headers, Connection: 'close', 'Content-Length': body.length })
          .end(body);
      };
      if (answer.kind === 'refuse') {
        reply(answer.status, answer.headers);
        return;
      }
      if (answer.kind === 'document') {
        reply(200, answer.headers, Buffer.from(answer.body));
        return;
      }
      if (answer.kind === 'door') {
        const door = beyond?.door;
        if (door === undefined) {
          reply(404, NO_STORE);
          return;
        }
        // The body is read whole before the door is asked. Node carries no more of it than was
        // declared; what a client sends past it is a second request, which drops the connection.
        const declared = Number(request.headers['content-length']);
        const chunks: Buffer[] = [];
        const slow = setTimeout(() => request.socket.destroy(), HEAD_MS);
        response.on('close', () => clearTimeout(slow));
        request.on('error', () => undefined);
        request.on('data', (chunk: Buffer) => chunks.push(chunk));
        request.on('end', () => {
          clearTimeout(slow);
          const body = Buffer.concat(chunks);
          if (body.length !== declared) {
            request.socket.destroy();
            return;
          }
          void door
            .answer({
              address: beyond?.addressOf(request.socket) ?? '',
              authorization: answer.authorization,
              body: body.toString('utf8'),
            })
            .then(
              (said) => {
                if (!response.destroyed) reply(said.status, answer.headers, Buffer.from(said.body));
              },
              () => request.socket.destroy(),
            );
        });
        return;
      }
      if (answer.kind === 'page') {
        // Streamed: a bundle file is larger than anything the gate holds whole.
        void pageFile(beyond?.root ?? '', answer.file).then((found) => {
          if (found === undefined) {
            reply(404, NO_STORE);
            return;
          }
          if (response.destroyed) {
            void found.handle.close();
            return;
          }
          answered = true;
          const bytes = found.handle.createReadStream();
          bytes.on('error', () => response.destroy());
          // A connection that no further piece of the file could be sent on for PAGE_IDLE_MS
          // is dropped and its file closed: the next piece is read only once the one before
          // it left for the socket.
          let idle: NodeJS.Timeout | undefined;
          const moved = (): void => {
            clearTimeout(idle);
            idle = setTimeout(() => request.socket.destroy(), PAGE_IDLE_MS);
          };
          bytes.on('data', moved);
          moved();
          response.on('close', () => {
            clearTimeout(idle);
            bytes.destroy();
          });
          response.writeHead(200, {
            ...answer.headers,
            Connection: 'close',
            'Content-Length': found.size,
          });
          bytes.pipe(response);
        });
        return;
      }
      const host = hostNow();
      if (host === undefined) {
        reply(502, answer.responseHeaders);
        return;
      }
      const upstream = ask(host, answer);
      const late = setTimeout(() => {
        reply(502, answer.responseHeaders);
        upstream.destroy();
      }, HOST_ANSWER_MS);
      upstream.on('error', () => reply(502, answer.responseHeaders));
      upstream.on('response', (hostResponse) => {
        const chunks: Buffer[] = [];
        let size = 0;
        hostResponse.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > ANSWER_MAX_BYTES) {
            reply(502, answer.responseHeaders);
            upstream.destroy();
          } else chunks.push(chunk);
        });
        hostResponse.on('end', () => {
          // Of the host's headers only the content type is carried: its `Access-Control-Allow-Origin: *`
          // would let any page read the answer.
          const type = hostResponse.headers['content-type'];
          const status = carried(hostResponse.statusCode);
          if (status !== hostResponse.statusCode) reply(502, answer.responseHeaders);
          else {
            reply(
              status,
              {
                ...(type === undefined ? {} : { 'Content-Type': type }),
                ...answer.responseHeaders,
              },
              Buffer.concat(chunks),
            );
          }
        });
        hostResponse.on('error', () => undefined);
        hostResponse.on('close', () => reply(502, answer.responseHeaders));
      });
      response.on('close', () => {
        answered = true;
        clearTimeout(late);
        upstream.destroy();
      });
      upstream.end();
    });

    server.on('upgrade', (request, socket, head) => {
      socket.on('error', () => undefined);
      if (!first(socket)) return;
      const answer = gateAnswer(asked(request, true, head.length), world, beyond?.face);
      const refusedWith: Headers = beyond === undefined ? {} : NO_STORE;
      if (answer.kind !== 'forward') {
        refuseUpgrade(socket, answer.kind === 'refuse' ? answer.status : 404, refusedWith);
        return;
      }
      const host = hostNow();
      if (host === undefined) {
        refuseUpgrade(socket, 502, refusedWith);
        return;
      }
      // The upgrade takes its place among the carried ones now, before the host is asked, so
      // upgrades that arrive together cannot all pass a count the host's answers would make.
      if (beyond !== undefined && !beyond.carry(socket)) {
        refuseUpgrade(socket, 503, refusedWith);
        return;
      }
      // A WebSocket client sends nothing until it has the 101. Bytes that arrive earlier are read
      // and dropped, and the upgrade is then refused: they never reach the host.
      let early = false;
      const drop = (): void => {
        early = true;
      };
      socket.on('data', drop);

      const upstream = ask(host, answer);
      let settled = false;
      const fail = (status: number): void => {
        if (settled) return;
        settled = true;
        upstream.destroy();
        refuseUpgrade(socket, status, refusedWith);
      };
      const late = setTimeout(() => fail(502), HOST_ANSWER_MS);
      upstream.on('error', () => fail(502));
      upstream.on('response', (hostResponse) => fail(carried(hostResponse.statusCode)));
      upstream.on('upgrade', (hostResponse, hostSocket, hostHead) => {
        hold(hostSocket);
        hostSocket.on('error', () => undefined);
        const accept = hostResponse.headers['sec-websocket-accept'];
        const protocol = hostResponse.headers['sec-websocket-protocol'];
        if (settled || early || accept === undefined) {
          hostSocket.destroy();
          fail(early ? 400 : 502);
          return;
        }
        settled = true;
        clearTimeout(late);
        socket.off('data', drop);
        socket.write(
          [
            'HTTP/1.1 101 Switching Protocols',
            'Upgrade: websocket',
            'Connection: Upgrade',
            `Sec-WebSocket-Accept: ${accept}`,
            ...(protocol === undefined ? [] : [`Sec-WebSocket-Protocol: ${protocol}`]),
            '',
            '',
          ].join('\r\n'),
        );
        if (hostHead.length > 0) socket.write(hostHead);
        hostSocket.pipe(socket);
        socket.pipe(hostSocket);
        // A host that closed in order has its last bytes delivered; one that failed is cut off.
        hostSocket.once('close', (failed: boolean) => {
          if (failed) socket.destroy();
          else endSoon(socket);
        });
        socket.once('close', () => hostSocket.destroy());
      });
      socket.once('close', () => {
        settled = true;
        clearTimeout(late);
        upstream.destroy();
      });
      upstream.end();
    });
  };

  /** Close `server` and everything that came in through it. */
  const shut = (server: http.Server, held: Held): Promise<void> =>
    new Promise<void>((closed) => {
      server.close(() => closed());
      for (const item of held) item.destroy();
    });

  let closing: Promise<void> | undefined;
  // The listener beyond loopback that is open or opening: claimed before anything is awaited.
  let beyond: BeyondListener | undefined;

  const listenBeyond = (given: BeyondOptions): Promise<BeyondListener> => {
    if (closing !== undefined) return Promise.reject(new Error('the gate is closed'));
    if (beyond !== undefined) {
      return Promise.reject(new Error('the gate already listens beyond loopback'));
    }
    const names = [...given.names];
    let made: ReturnType<typeof securedServer>;
    let accountService: string | undefined;
    try {
      if (given.accountService !== undefined) {
        accountService = account_service_origin(given.accountService);
      }
      made = securedServer(given, names);
    } catch (error) {
      // Never the key: only what `securedServer` said, or the name of what Node could not read.
      return Promise.reject(
        new Error(`cannot listen beyond loopback: ${error instanceof Error ? error.message : ''}`),
      );
    }
    const { secure, root } = made;
    const counts = connectionCounts();
    const held: Held = new Set();
    serve(secure, held, {
      face: {
        names,
        files: [...given.page.files],
        door: given.door !== undefined,
        ...(accountService === undefined ? {} : { accountService }),
      },
      root,
      door: given.door,
      addressOf: counts.addressOf,
      carry: counts.carry,
    });
    limitConnections(secure, counts);

    let stopping: Promise<void> | undefined;
    // Set while the listener is opening: a server closed before it listens never says so.
    let giveUp: ((error: Error) => void) | undefined;
    const listener: BeyondListener = {
      close: () => {
        giveUp?.(new Error('the gate was closed'));
        stopping ??= shut(secure, held).then(() => {
          if (beyond === listener) beyond = undefined;
        });
        return stopping;
      },
      recertify: (certPem, keyPem) => {
        if (stopping !== undefined) throw new Error('the listener is closed');
        // Node puts a context in use only once it is whole: one that cannot be made changes
        // nothing.
        secure.setSecureContext(tlsSettings(certPem, keyPem));
      },
    };
    beyond = listener;
    return new Promise((resolve, reject) => {
      giveUp = (error) => {
        giveUp = undefined;
        if (beyond === listener) beyond = undefined;
        reject(error);
      };
      secure.once('error', (error) => giveUp?.(error));
      secure.listen(given.port, given.address, () => {
        giveUp = undefined;
        // A failed accept must not end the shell while it holds a running host.
        secure.on('error', () => undefined);
        resolve(listener);
      });
    });
  };

  const server = http.createServer();
  const held: Held = new Set();
  serve(server, held);

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      server.off('error', reject);
      // A failed accept must not end the shell while it holds a running host.
      server.on('error', () => undefined);
      resolve({
        close: () => {
          closing ??= Promise.all([shut(server, held), beyond?.close()]).then(() => undefined);
          return closing;
        },
        listenBeyond,
      });
    });
  });
}
