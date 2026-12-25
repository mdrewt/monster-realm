// The door of a world opened to friends: who may come in from beyond loopback. The host gate
// answers `POST /v1/door` by asking it and never sends that request to the host. Under the rule
// `password` it checks a joiner's password against the salt and hash kept in the world's
// directory, and has the owner admit the joiner's identity when it is right; it relays a joiner's
// account ticket to the owner once. It counts before it works: a password is counted for its
// source and its identity before it is hashed, so guesses cannot be had for free and a flood of
// them cannot fill memory with hashes.
//
// The joiner's half is `knock`: what this shell makes of a door's answers before it opens a
// friend's world.
//
// docs/DECISIONS.md "A world opened to friends has a door the gate keeps".
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { AccessRule } from '../../launcher/src/bridge';
import { WorldRefusal } from './host';
import { sourceOf } from './hostGate';
import { isTokenShaped, tokenIdentity } from './publish';
import { PIN_REFUSED } from './tlsPin';
import {
  type KeptFile,
  keptFileRefusal,
  readForUserAlone,
  type TokenDeps,
  writeForUserAlone,
} from './worlds';

export const PASSWORD_MIN_CHARS = 8;
export const PASSWORD_MAX_CHARS = 128;
/** The largest password a door request may carry, in bytes: more is not read. */
const PASSWORD_MAX_BYTES = 1024;

/** Why `value` is not a world password, or `undefined` when it is one: a string of
 *  `PASSWORD_MIN_CHARS` to `PASSWORD_MAX_CHARS` characters (code points). */
export function passwordRefusal(value: unknown): string | undefined {
  const length = typeof value === 'string' ? [...value].length : 0;
  if (length < PASSWORD_MIN_CHARS) {
    return `give the world a password of at least ${PASSWORD_MIN_CHARS} characters`;
  }
  if (length > PASSWORD_MAX_CHARS) {
    return `give the world a password of at most ${PASSWORD_MAX_CHARS} characters`;
  }
  return undefined;
}

export interface PasswordRecord {
  readonly salt: Uint8Array;
  readonly hash: Uint8Array;
}

/** The slow hash of a password with a salt (./core `passwordHasher`). */
export type HashPassword = (password: string, salt: Uint8Array) => Promise<Uint8Array>;

const SALT_BYTES = 16;
const HASH_BYTES = 32;
const PASSWORD_FILE: KeptFile = {
  name: 'door-password',
  called: 'friends password',
  a: 'a password record',
  maxBytes: 1024,
};
const RECORD_SALT = /^(?:[0-9a-f]{2}){16,64}$/;
const RECORD_HASH = /^[0-9a-f]{64}$/;

/** Keep the salt (`deps.salt()`, 16 bytes) and hash of `password` as `<dir>/door-password`, in the
 *  place of the one there, whole or not at all, for the user alone. The file holds no password.
 *  Rejects with a `WorldRefusal` for a password `passwordRefusal` refuses, writing nothing. */
export async function keepPassword(
  dir: string,
  password: string,
  deps: { readonly tokens: TokenDeps; readonly hash: HashPassword; salt(): Uint8Array },
): Promise<void> {
  const refusal = passwordRefusal(password);
  if (refusal !== undefined) throw new WorldRefusal(refusal);
  const salt = deps.salt();
  if (salt.length !== SALT_BYTES) throw new WorldRefusal('the password could not be kept');
  let hash: Uint8Array;
  try {
    hash = await deps.hash(password, salt);
  } catch {
    throw new WorldRefusal('the password could not be kept');
  }
  if (hash.length !== HASH_BYTES) throw new WorldRefusal('the password could not be kept');
  const text = JSON.stringify({
    salt: Buffer.from(salt).toString('hex'),
    hash: Buffer.from(hash).toString('hex'),
  });
  writeForUserAlone(dir, PASSWORD_FILE, text, deps.tokens, { replace: true });
}

/** The kept record, or `undefined` when there is no file. Throws a `WorldRefusal`, quoting
 *  nothing of the file, when the file is there and cannot be used: `readForUserAlone`'s rules, or
 *  not a record. */
export function keptPassword(dir: string, tokens: TokenDeps): PasswordRecord | undefined {
  const text = readForUserAlone(dir, PASSWORD_FILE, tokens);
  if (text === undefined) return undefined;
  const record = objectOf(text);
  const salt = record?.salt;
  const hash = record?.hash;
  if (
    record === undefined ||
    Object.keys(record).length !== 2 ||
    typeof salt !== 'string' ||
    typeof hash !== 'string' ||
    !RECORD_SALT.test(salt) ||
    !RECORD_HASH.test(hash)
  ) {
    throw keptFileRefusal(PASSWORD_FILE, 'it is not a password record');
  }
  return { salt: Buffer.from(salt, 'hex'), hash: Buffer.from(hash, 'hex') };
}

/** The JSON object `text` holds, or `undefined`. */
function objectOf(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === 'object' && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

/** How many passwords the door checks, and how many tickets it takes, from one source or for one
 *  identity within `ATTEMPTS_WINDOW_MS`. */
export const ATTEMPTS_MAX = 5;
export const ATTEMPTS_WINDOW_MS = 600_000;
/** The same, from every source together. */
export const ATTEMPTS_ALL_MAX = 30;
/** How many password checks may be waiting or running at once. */
export const HASHING_MAX = 4;
/** How many owner calls may be in flight at once. */
export const OWNER_CALLS_MAX = 4;

/** How many identities' admissions the door remembers. */
const KNOWN_MAX = 256;
/** How many relayed tickets the door remembers. */
const TICKETS_MAX = 1024;
const TICKET = /^[A-Za-z0-9_-]{43}$/;
const IDENTITY = /^[0-9a-f]{64}$/;
const BEARER = 'Bearer ';

export interface DoorRequest {
  /** The remote address the request's connection was accepted from. */
  readonly address: string;
  /** The request's `Authorization` value, when it has one. */
  readonly authorization?: string;
  readonly body: string;
}

export interface DoorAnswer {
  readonly status: 200 | 400 | 401 | 403 | 429 | 503;
  /** JSON. */
  readonly body: string;
}

export interface Door {
  /** Answer one request. Never rejects. */
  answer(request: DoorRequest): Promise<DoorAnswer>;
}

/** What the door has the world's owner do. */
export interface DoorOwner {
  /** Whether `identity` holds an admission to the world. */
  admitted(identity: string): Promise<boolean>;
  /** Admit `identity`, or with `undefined` a new identity, under the rule in force. Resolves
   *  with the identity and, for a new one, its token. */
  admit(
    identity: string | undefined,
  ): Promise<{ readonly identity: string; readonly token?: string }>;
  /** Relay `ticket` through the owner's account check for `identity`, or with `undefined` for a
   *  new identity whose token it resolves with. `checked`: whether the account owns the game.
   *  Rejects when the world refuses. */
  checkAccount(
    identity: string | undefined,
    ticket: string,
  ): Promise<{ readonly checked: boolean; readonly token?: string }>;
}

export interface DoorDeps {
  /** The access rule in force. */
  rule(): AccessRule;
  /** Whether the world is open to friends now. While false every request is answered
   *  `503 {"error":"closed"}` and no owner call starts; it is read again before each owner call. */
  open(): boolean;
  /** The world's public key (PEM): a token it signed says which identity a caller is. */
  readonly publicKeyPem: string;
  /** The kept record; may throw (then no password is right). */
  password(): PasswordRecord | undefined;
  readonly hash: HashPassword;
  /** A clock that never goes back. */
  nowMs(): number;
  readonly owner: DoorOwner;
}

const said = (status: DoorAnswer['status'], body: Record<string, unknown>): DoorAnswer => ({
  status,
  body: JSON.stringify(body),
});
const refused = (status: DoorAnswer['status'], error: string): DoorAnswer =>
  said(status, { error });

const CLOSED = refused(503, 'closed');
const BUSY = refused(503, 'busy');
const BAD_REQUEST = refused(400, 'bad-request');
const LOCKED = refused(429, 'too-many-attempts');

/** What was counted: when, from which source, and for which identity when the caller had one. */
interface Attempt {
  readonly at: number;
  readonly source: string;
  readonly identity: string | undefined;
}

/** The attempts of the last `ATTEMPTS_WINDOW_MS`: never more than `ATTEMPTS_ALL_MAX` of them,
 *  since one more is refused and not kept. */
function attempts(nowMs: () => number) {
  let kept: Attempt[] = [];
  return {
    /** Whether `source`, `identity` or all sources together have used their attempts. */
    spent(source: string, identity: string | undefined): boolean {
      const now = nowMs();
      kept = kept.filter((attempt) => now - attempt.at < ATTEMPTS_WINDOW_MS);
      const of = (same: (attempt: Attempt) => boolean): number => kept.filter(same).length;
      return (
        kept.length >= ATTEMPTS_ALL_MAX ||
        of((attempt) => attempt.source === source) >= ATTEMPTS_MAX ||
        (identity !== undefined && of((attempt) => attempt.identity === identity) >= ATTEMPTS_MAX)
      );
    },
    count(source: string, identity: string | undefined): void {
      kept.push({ at: nowMs(), source, identity });
    },
  };
}

type Halted = 'closed' | 'busy' | 'failed';

/** The door of one world. Its counts, the admissions it remembers and the tickets it relayed live
 *  as long as it does.
 *
 *  Each request, in order. While the world is not open to friends: `503 closed`. A body that is
 *  not a JSON object of `password` or `ticket` (one of them at most, a string): `400
 *  bad-request`. An `authorization` that is not `Bearer` and a token the world's key signed: `401
 *  bad-token`; the token's identity is the caller's.
 *
 *  A `ticket` is counted for its source and its caller, then refused if this door relayed it
 *  before (`403 ticket-used`), then refused for a caller the rule admits already (`403
 *  already-admitted`), then relayed to the owner once: `200 {checked}` with the `token` of a new
 *  identity when the caller had none, or `403 check-refused`. Nothing the owner said about it is
 *  answered or logged.
 *
 *  Under the rule `open` everyone is admitted and no password is read. Under `password`, a caller
 *  the owner says is admitted enters unasked; with no password the answer is `401
 *  password-required`; a password is counted before it is hashed and the count is never given
 *  back, right or wrong, so each source and each identity has `ATTEMPTS_MAX` checks in
 *  `ATTEMPTS_WINDOW_MS` (`429 too-many-attempts` beyond) and at most `HASHING_MAX` run at once
 *  (`503 busy`, uncounted). A right password has the owner admit the caller: `200`, with the
 *  `token` of a new identity when the caller had none. A wrong one is `403 wrong-password`, and
 *  nothing is written or called for it. An owner call over `OWNER_CALLS_MAX` in flight is not
 *  made: `503 busy`. */
export function createDoor(deps: DoorDeps): Door {
  const passwords = attempts(deps.nowMs);
  const tickets = attempts(deps.nowMs);
  let hashing = 0;
  let calling = 0;
  /** Whether each of the last identities asked about is admitted, as the owner said or this door
   *  made it; a promise while the owner is being asked. */
  const known = new Map<string, boolean | Promise<boolean>>();
  /** A keyed digest of each ticket relayed: the door holds no ticket. */
  const relayed = new Set<string>();
  const digestKey = randomBytes(32);

  const remember = (identity: string, admitted: boolean | Promise<boolean>): void => {
    known.delete(identity);
    known.set(identity, admitted);
    const [oldest] = known.keys();
    if (known.size > KNOWN_MAX && oldest !== undefined) known.delete(oldest);
  };

  /** Start an owner call, unless the world closed or too many are in flight. */
  const start = <T>(call: () => Promise<T>): Promise<T> | 'closed' | 'busy' => {
    if (!deps.open()) return 'closed';
    if (calling >= OWNER_CALLS_MAX) return 'busy';
    calling += 1;
    return (async () => call())().finally(() => {
      calling -= 1;
    });
  };

  /** Whether the owner says `identity` is admitted: asked once, however many requests wait for
   *  the answer; an answer that did not come is asked for again. */
  const admitted = async (identity: string): Promise<boolean | Halted> => {
    const before = known.get(identity);
    const asked = before ?? start(() => deps.owner.admitted(identity));
    if (typeof asked === 'string') return asked;
    if (before === undefined) remember(identity, asked);
    try {
      const yes = (await asked) === true;
      if (known.get(identity) === asked) remember(identity, yes);
      return yes;
    } catch {
      if (known.get(identity) === asked) known.delete(identity);
      return 'failed';
    }
  };

  const UNAVAILABLE = refused(503, 'unavailable');
  const halted = (why: Halted): DoorAnswer =>
    why === 'closed' ? CLOSED : why === 'busy' ? BUSY : UNAVAILABLE;

  const relay = async (
    ticket: string,
    source: string,
    identity: string | undefined,
  ): Promise<DoorAnswer> => {
    if (!TICKET.test(ticket)) return BAD_REQUEST;
    if (tickets.spent(source, identity)) return LOCKED;
    tickets.count(source, identity);
    const digest = createHmac('sha256', digestKey).update(ticket).digest('base64');
    if (relayed.has(digest)) return refused(403, 'ticket-used');
    relayed.add(digest);
    const [oldest] = relayed;
    if (relayed.size > TICKETS_MAX && oldest !== undefined) relayed.delete(oldest);

    const ALREADY = refused(403, 'already-admitted');
    if (deps.rule() === 'open') return ALREADY;
    /** The answer to a ticket the owner was never asked about: it can be sent again. */
    const unasked = (why: Halted): DoorAnswer => {
      relayed.delete(digest);
      return halted(why);
    };
    if (identity !== undefined) {
      const inside = await admitted(identity);
      if (inside === true) return ALREADY;
      if (inside !== false) return unasked(inside);
    }
    const relaying = start(() => deps.owner.checkAccount(identity, ticket));
    if (typeof relaying === 'string') return unasked(relaying);
    try {
      const { checked, token } = await relaying;
      return said(200, {
        checked: checked === true,
        ...(identity === undefined && isTokenShaped(token) ? { token } : {}),
      });
    } catch {
      return refused(403, 'check-refused');
    }
  };

  /** Whether `password` is the world's, by the kept record. */
  const right = async (password: string): Promise<boolean> => {
    try {
      const record = deps.password();
      if (record === undefined) return false;
      const hash = Buffer.from(await deps.hash(password, record.salt));
      const kept = Buffer.from(record.hash);
      return hash.length === kept.length && timingSafeEqual(hash, kept);
    } catch {
      return false;
    }
  };

  const enter = async (
    password: string | undefined,
    source: string,
    identity: string | undefined,
  ): Promise<DoorAnswer> => {
    if (deps.rule() === 'open') return said(200, { rule: 'open', admitted: true });
    const ADMITTED = { rule: 'password', admitted: true };
    if (identity !== undefined) {
      const inside = await admitted(identity);
      if (inside === true) return said(200, ADMITTED);
      if (inside !== false) return halted(inside);
    }
    if (password === undefined) {
      return said(401, { rule: 'password', admitted: false, error: 'password-required' });
    }
    if (passwords.spent(source, identity)) return LOCKED;
    if (hashing >= HASHING_MAX) return BUSY;
    // Counted before the hash and never given back: of two requests that race for a source's
    // last check one is refused unhashed, and a holder of the password has identities made for
    // it only as fast as anyone may guess.
    passwords.count(source, identity);
    hashing += 1;
    let matched: boolean;
    try {
      matched = await right(password);
    } finally {
      hashing -= 1;
    }
    if (!matched) return refused(403, 'wrong-password');
    const admitting = start(() => deps.owner.admit(identity));
    if (typeof admitting === 'string') return halted(admitting);
    try {
      const made = await admitting;
      if (IDENTITY.test(made.identity)) remember(made.identity, true);
      return said(200, {
        ...ADMITTED,
        ...(identity === undefined && isTokenShaped(made.token) ? { token: made.token } : {}),
      });
    } catch {
      return UNAVAILABLE;
    }
  };

  const answer = async (request: DoorRequest): Promise<DoorAnswer> => {
    if (!deps.open()) return CLOSED;
    const body = objectOf(request.body);
    if (body === undefined) return BAD_REQUEST;
    const keys = Object.keys(body);
    const { password, ticket } = body;
    if (
      keys.length > 1 ||
      keys.some((key) => key !== 'password' && key !== 'ticket') ||
      keys.some((key) => typeof body[key] !== 'string') ||
      (typeof password === 'string' && Buffer.byteLength(password) > PASSWORD_MAX_BYTES)
    ) {
      return BAD_REQUEST;
    }
    let identity: string | undefined;
    if (request.authorization !== undefined) {
      const { authorization } = request;
      identity = authorization.startsWith(BEARER)
        ? tokenIdentity(authorization.slice(BEARER.length), deps.publicKeyPem)
        : undefined;
      if (typeof identity !== 'string' || !IDENTITY.test(identity)) {
        return refused(401, 'bad-token');
      }
    }
    const source = sourceOf(request.address);
    if (typeof ticket === 'string') return relay(ticket, source, identity);
    return enter(typeof password === 'string' ? password : undefined, source, identity);
  };

  return {
    answer: async (request) => {
      try {
        return await answer(request);
      } catch {
        return UNAVAILABLE;
      }
    },
  };
}

/** Send one door request: the JSON `body`, and `token` as a Bearer credential when given. */
export type DoorPost = (
  body: string,
  token: string | undefined,
) => Promise<{ readonly status: number; readonly body: string }>;

/** What a knock at a server's door came to. */
export type Knock =
  /** Admitted, or a server with no door. `token`: the credential of the identity the door made. */
  | { readonly kind: 'enter'; readonly token?: string }
  | { readonly kind: 'password'; readonly why: 'required' | 'wrong' | 'locked' }
  /** The server's certificate is not the pinned one: nothing was sent. */
  | { readonly kind: 'certificate' }
  /** The door answered and let nobody in, for a reason that is not the password: it is busy or
   *  closing (503), or it could not read the request (400). */
  | { readonly kind: 'refused' }
  /** No answer, or one that cannot be read. */
  | { readonly kind: 'away' };

/** Knock at a door with the reconnect token and the password this shell has. A token the server
 *  does not know (`401 bad-token`) is left out of one more request. `token` in an `enter` is set
 *  only when the request carried none and the answer's `token` is shaped like one. */
export async function knock(
  post: DoorPost,
  given: { readonly token?: string; readonly password?: string },
): Promise<Knock> {
  const body = JSON.stringify(given.password === undefined ? {} : { password: given.password });
  const ask = async (token: string | undefined, again: boolean): Promise<Knock> => {
    let status: number;
    let text: string;
    try {
      ({ status, body: text } = await post(body, token));
    } catch (error) {
      return error instanceof Error && error.message === PIN_REFUSED
        ? { kind: 'certificate' }
        : { kind: 'away' };
    }
    if (status === 404) return { kind: 'enter' };
    if (status === 429) return { kind: 'password', why: 'locked' };
    if (status === 503 || status === 400) return { kind: 'refused' };
    const answer = objectOf(text);
    if (status === 200 && answer?.admitted === true) {
      return token === undefined && isTokenShaped(answer.token)
        ? { kind: 'enter', token: answer.token }
        : { kind: 'enter' };
    }
    if (status === 401 && answer?.error === 'password-required') {
      return { kind: 'password', why: 'required' };
    }
    if (status === 403 && answer?.error === 'wrong-password') {
      return { kind: 'password', why: 'wrong' };
    }
    if (status === 401 && answer?.error === 'bad-token' && token !== undefined && again) {
      return ask(undefined, false);
    }
    return { kind: 'away' };
  };
  return ask(given.token, true);
}
