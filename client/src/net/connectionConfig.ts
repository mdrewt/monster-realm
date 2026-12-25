// net/connectionConfig.ts — the one place that decides which SpacetimeDB server and database the
// client joins, from the shell document the page's host supplied (`net/shellDocument.ts`).
//
// PURE. The document and `isDev` are passed in (no `import.meta`, no global read), so it is unit
// testable without a build and `vite.config.ts` can import it. Reject, never clamp: a document
// that is present but wrong throws in every build, and no default ever stands in for it.

import {
  SHELL_CONFIG_GLOBAL,
  SHELL_CONFIG_SCRIPT,
  TARGET_KINDS,
  type TargetKind,
} from './shellDocument';

/** The local dev loop's target: SpacetimeDB at 127.0.0.1:3000, database `monster-realm`. */
const DEV_URI = 'ws://127.0.0.1:3000';
const DEV_DB = 'monster-realm';

export interface ResolvedConnection {
  readonly uri: string;
  readonly db: string;
  readonly kind: TargetKind;
  /** The fingerprint of the world's certificate key, when the document carries one. */
  readonly fingerprint: string | undefined;
  /** Whether the document says the page runs in the desktop shell. */
  readonly desktop: boolean;
}

type Fields = Record<PropertyKey, unknown>;

/** The error for one refusal. `subject` is the page global or a dotted field path; `reason`
 *  states the rule and never carries a value from the document (a `uri` may hold credentials). */
const refusal = (subject: string, reason: string): Error =>
  new Error(`shell document: ${subject} ${reason}`);

/** A non-null, non-array object. The prototype is not inspected: a null-prototype object and one
 *  from another realm are documents too. */
const isObject = (v: unknown): v is Fields =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** Throw when `obj` has an own key outside `allowed`; symbol and non-enumerable keys count. */
function refuseUnknownKeys(obj: Fields, allowed: readonly string[], subject: string): void {
  for (const key of Reflect.ownKeys(obj)) {
    if (typeof key !== 'string' || !allowed.includes(key)) {
      const name = JSON.stringify(String(key).slice(0, 32));
      throw refusal(subject, `has an unknown key ${name}`);
    }
  }
}

/** True when `s` holds a space or an ASCII control character (U+0000 to U+0020, U+007F). */
function hasAsciiControlOrSpace(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return true;
  }
  return false;
}

// `ws` or `wss`, `://`, an authority holding no `/`, `\`, `?`, `#` or `@`, then optionally a
// path that ends in `/` and holds no `?` or `#`.
const WS_URL = /^wss?:\/\/[^/\\?#@]+(?:\/(?:[^?#]*\/)?)?$/i;

// A `.` or `..` path segment, a dot optionally spelled `%2e`; the URL parser also reads a
// backslash as a segment separator.
const DOT_SEGMENT = /[/\\](?:\.|%2e){1,2}[/\\]/i;

/**
 * Whether `uri` is a WebSocket URL whose path the SDK dials as written. The SDK resolves
 * `v1/database/<db>/subscribe` relative to the `uri`, while this client keys the reconnect token
 * and the claim code on the raw string, so a string that names one endpoint and dials another
 * is refused: userinfo, a query or a fragment (even empty), a backslash in the authority, a path
 * whose last segment lacks its `/` (the SDK would drop that segment), a `.` or `..` segment (the
 * parser resolves it away), and any space or ASCII control character (the parser deletes or
 * strips some). Nothing is canonicalized: two spellings the parser reads as one host or path
 * (letter case, a default port, a backslash for `/` in the path) are accepted and are two
 * different keys.
 */
function isWsUrl(uri: string): boolean {
  if (!WS_URL.test(uri) || DOT_SEGMENT.test(uri) || hasAsciiControlOrSpace(uri)) return false;
  try {
    new URL(uri); // refuses a host or port the parser cannot read
    return true;
  } catch {
    return false;
  }
}

/** The own string field `key` of `connection`, read once and trimmed. */
function stringField(connection: Fields, key: 'uri' | 'db'): string {
  const subject = `connection.${key}`;
  if (!Object.hasOwn(connection, key)) throw refusal(subject, 'is missing');
  const raw = connection[key];
  if (typeof raw !== 'string') throw refusal(subject, 'must be a string');
  return raw.trim();
}

// A dotted IPv4 address as the URL parser writes one.
const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/;

/** Whether `host`, as the URL parser spells a hostname, is this machine: `localhost`, `[::1]` or
 *  an IPv4 address in 127.0.0.0/8. The same rule as `worldTicket.ts`'s `isLoopback`. */
export const isLoopbackHost = (host: string): boolean =>
  host === 'localhost' || host === '[::1]' || (IPV4.test(host) && host.startsWith('127.'));

function uriOf(connection: Fields): string {
  const uri = stringField(connection, 'uri');
  if (!isWsUrl(uri)) {
    throw refusal(
      'connection.uri',
      'must be an absolute ws: or wss: URL with no userinfo, query, fragment or whitespace; ' +
        'a path, if it has one, must end in "/" and hold no "." or ".." segment',
    );
  }
  // Read from the parsed URL, as the browser will dial it: the scheme in any letter case, the
  // host in the parser's one spelling of it.
  const { protocol, hostname } = new URL(uri);
  if (protocol === 'ws:' && !isLoopbackHost(hostname)) {
    throw refusal(
      'connection.uri',
      'must be wss: unless its host is a loopback address; a ws: connection is not encrypted',
    );
  }
  return uri;
}

// The database name becomes a URL path segment unescaped (the SDK opens
// `<uri>v1/database/<db>/subscribe`), so the charset is what keeps it one segment.
const DB_NAME = /^[A-Za-z0-9_-]+$/;

function dbOf(connection: Fields, isDev: boolean): string {
  const db = stringField(connection, 'db');
  if (!DB_NAME.test(db)) throw refusal('connection.db', 'must match [A-Za-z0-9_-]+');
  if (!isDev && db.toLowerCase() === DEV_DB) {
    throw refusal(
      'connection.db',
      `is the development database "${DEV_DB}", which a production build refuses`,
    );
  }
  return db;
}

function kindOf(connection: Fields, isDev: boolean): TargetKind {
  // A document that names no kind gets the most restricted one in a production build, so
  // nothing keyed on the kind is granted by omission.
  if (!Object.hasOwn(connection, 'kind')) return isDev ? 'test' : 'private';
  const raw = connection.kind;
  const kind = TARGET_KINDS.find((k) => k === raw);
  if (kind === undefined) {
    throw refusal('connection.kind', `must be one of ${TARGET_KINDS.join(', ')}`);
  }
  return kind;
}

// What the invite prints for the world's certificate key: one unbroken run a name can carry.
const FINGERPRINT = /^[A-Za-z0-9_-]{1,128}$/;

/** The own `connection.fingerprint`, read once and not trimmed; `undefined` when absent. */
function fingerprintOf(connection: Fields): string | undefined {
  if (!Object.hasOwn(connection, 'fingerprint')) return undefined;
  const raw = connection.fingerprint;
  if (typeof raw !== 'string') throw refusal('connection.fingerprint', 'must be a string');
  if (!FINGERPRINT.test(raw)) {
    throw refusal(
      'connection.fingerprint',
      'must be 1 to 128 characters of A-Z, a-z, 0-9, "-" or "_"',
    );
  }
  return raw;
}

/** Whether the document's own `host`, read once, says the page runs in the desktop shell. */
function desktopOf(doc: Fields): boolean {
  if (!Object.hasOwn(doc, 'host')) return false;
  if (doc.host !== 'desktop') throw refusal('host', 'must be "desktop"');
  return true;
}

/**
 * Resolve the connection target from the shell document `doc` (`readShellDocument`'s result).
 *
 * Absent (`undefined`): a development build joins the local dev target as kind `test`; a
 * production build throws, because it has no server of its own to assume.
 *
 * Present: `doc` must be an object holding `connection` and optionally `host` and nothing else;
 * `connection` an object holding `uri`, `db` and optionally `kind` and `fingerprint` and nothing
 * else, each an own property read once. `uri` must pass `isWsUrl` and, unless its host is a
 * loopback address (`localhost`, `[::1]`, an IPv4 address in 127.0.0.0/8), be `wss:`: nothing
 * a player types or is sent travels unencrypted to another machine; `db` must match
 * `[A-Za-z0-9_-]+`; `kind` must be one of `TARGET_KINDS`; `fingerprint` must be 1 to 128
 * characters of `[A-Za-z0-9_-]`; `host` must be `'desktop'`, which the desktop shell writes and a
 * browser page's document leaves out. Both are accepted with every kind. A production build also
 * refuses the development database in any letter case: a misconfiguration guard by name, so a
 * released client never writes into the dev loop's data.
 *
 * The returned `uri` and `db` are the document's strings trimmed and otherwise unchanged (no
 * case folding, no slash or port normalization): the reconnect token and the claim code are
 * keyed by these exact strings.
 */
export function resolveConnectionConfig(doc: unknown, isDev: boolean): ResolvedConnection {
  if (doc === undefined) {
    if (isDev) {
      return { uri: DEV_URI, db: DEV_DB, kind: 'test', fingerprint: undefined, desktop: false };
    }
    throw refusal(
      SHELL_CONFIG_GLOBAL,
      `is not set: the page must load /${SHELL_CONFIG_SCRIPT}, or its host must set the ` +
        'global, before the client module runs',
    );
  }
  if (!isObject(doc)) throw refusal(SHELL_CONFIG_GLOBAL, 'must be an object');
  refuseUnknownKeys(doc, ['connection', 'host'], SHELL_CONFIG_GLOBAL);
  if (!Object.hasOwn(doc, 'connection')) throw refusal('connection', 'is missing');
  const connection = doc.connection;
  if (!isObject(connection)) throw refusal('connection', 'must be an object');
  refuseUnknownKeys(connection, ['uri', 'db', 'kind', 'fingerprint'], 'connection');
  return {
    uri: uriOf(connection),
    db: dbOf(connection, isDev),
    kind: kindOf(connection, isDev),
    fingerprint: fingerprintOf(connection),
    desktop: desktopOf(doc),
  };
}
