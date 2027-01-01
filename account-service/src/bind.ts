import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { deriveBindName } from './bindName.ts';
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
import type { SignInStep } from './interactions/router.ts';
import { addressLimitKey, createRateLimiter } from './rateLimit.ts';
import { errorClass, mediaType, readBody, type TicketIssuer } from './worldTicket.ts';

export const BIND_PATH = '/bind';
export const BIND_REDEEM_PATH = '/bind/redeem';
/** The one path of a server's origin a bind sends the browser back to. */
export const BIND_RETURN_PATH = '/bind-return';
/** How long a bind may take from its start to Continue or Cancel. */
export const BIND_TTL_SECONDS = 600;
/** How long a code is good for, from Continue to its redemption. */
export const BIND_CODE_TTL_SECONDS = 60;
/** Binds that may be started within `BIND_TTL_SECONDS`, from every address together. */
export const MAX_PENDING_BINDS = 20_000;
/** How many of those one source address may start. */
export const MAX_PENDING_BINDS_PER_ADDRESS = 600;
export const MAX_BIND_BODY_BYTES = 8192;
export const MAX_REDEEM_BODY_BYTES = 1024;

const FORM_TYPE = 'application/x-www-form-urlencoded';
/** As the provider's handler bounds a request target: Steam's reply is about 1,100 characters. */
const MAX_TARGET_LENGTH = 2048;
const RANDOM_BYTES = 32;
/** 32 random bytes, and a SHA-256, as unpadded base64url. */
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;
const PAGE_ROUTE = /^\/bind\/([A-Za-z0-9_-]{43})(\/steam|\/consent)?$/;
/** On the answer to a body over its limit, and on a redemption's answer to a body it does not
 * read: the connection is not reused. */
const UNREAD = { connection: 'close' } as const;

type Headers = Readonly<Record<string, string>>;

/** What a request is answered with, decided apart from the response it is written to. */
interface Answer {
  readonly status: number;
  readonly headers: Headers;
  readonly body: string;
}

/** What a bind's cookie holds: everything about the bind until Continue or Cancel. */
interface BindCookie {
  readonly id: string;
  readonly returnAddress: string;
  readonly db: string;
  readonly challenge: string;
  /** The epoch second the bind ends at. */
  readonly expiresAt: number;
  /** The account that signed in, once one has. */
  readonly account?: string;
}

/** What memory holds about a bind that is spent or signed in through Steam, until it expires. */
interface BindRecord {
  spent: boolean;
  /**
   * The account a reply of Steam's signed in, and the SHA-256 of that reply's query: a second
   * load of the same reply goes the same way on.
   */
  signedIn?: { readonly account: string; readonly reply: string };
  /**
   * Where Continue or Cancel sent the browser: repeated until `until` to a second press by
   * `account`, the one that answered.
   */
  answered?:
    | { readonly account: string; readonly location: string; readonly until: number }
    | undefined;
}

/** A reply of Steam's that is being decided, by the SHA-256 of its query. */
interface SteamDecision {
  readonly reply: string;
  readonly answer: Promise<Answer>;
}

/** What a code stands for until it is redeemed or `expiresAt` comes. */
interface CodeRecord {
  readonly account: string;
  readonly name: string;
  readonly returnAddress: string;
  readonly challenge: string;
  readonly expiresAt: number;
  /** A redemption that proved the code is waiting for its ticket. */
  redeeming: boolean;
}

export interface BindRoutesOptions {
  /** The issuer: the routes answer under its host, and its origin is the pages' own. */
  readonly issuer: string;
  /** The profile's sign-in step, the one the authorization request runs. */
  readonly signIn: SignInStep;
  /** Hands out the ticket of a redemption: the issuer `POST /ticket` uses, so one limit counts both. */
  readonly issueTicket: TicketIssuer;
  /** A request's source address, or undefined when it cannot be known. */
  readonly sourceAddress: (req: IncomingMessage) => string | undefined;
  /** Whether a loopback `return` over `http:` is taken: the `local-dev` profile alone. */
  readonly loopback: boolean;
  /** Receives the one line a failure of the service writes. */
  readonly log: (line: string) => void;
  /** Whole epoch seconds; default the system clock. The only clock the routes read. */
  readonly now?: () => number;
  /** Binds that may be started within `BIND_TTL_SECONDS`; default `MAX_PENDING_BINDS`. */
  readonly maxPendingBinds?: number;
  /** How many of those one source address may start; default `MAX_PENDING_BINDS_PER_ADDRESS`. */
  readonly maxPendingBindsPerAddress?: number;
}

/**
 * The handler of a browser's bind: a page that a friends server's gate serves sends the browser
 * here, the player signs in and consents on this origin, and the page redeems the one-use code
 * the browser is sent back with for a ticket that names the address it was sent back to. It
 * returns true when the request is for one of its routes (it will be answered) and false, having
 * touched nothing, when it is not: another `Host`, a target over 2,048 characters, or any other
 * path. It never throws, and nothing it starts rejects.
 *
 * The sign-in is the profile's step, called directly and never through the OpenID provider: a
 * bind starts no session and issues no ID token, authorization code or refresh token.
 *
 * `POST /bind` starts a bind from a form of `return`, `db` and `challenge`. Checked in this
 * order, the first failure answering on a page with no redirect, no cookie and nothing counted:
 * the method; a top-level navigation, where the browser says how the request was made; the form
 * media type; a known source address; the body's size; exactly those three fields, once each;
 * `deriveBindName` of `return` and `db`; an `Origin` header equal to `return`; a `challenge` of
 * 43 base64url characters; the cap of the source address; the cap of all addresses. The caps are
 * the bind's own. An accepted start answers `303` to `/bind/<id>` with the bind's cookie.
 *
 * The cookie `_bind_<id>` is the bind until Continue or Cancel: signed, `HttpOnly`, host-only,
 * `SameSite=Lax`, on the path `/bind/<id>`, holding `return`, `db`, `challenge`, the expiry and,
 * once signed in, the account. A request without a cookie whose signature, id and expiry hold,
 * or for a bind that is spent, gets the ended page and asks the sign-in step nothing.
 *
 * `/bind/<id>` is the bind's page: the password form and its post, a redirect to Steam when
 * Steam is the only step, and the consent once signed in. `/bind/<id>/steam` is where Steam
 * sends the browser back; one reply is decided per bind at a time, and a reply that is refused
 * or that Steam gives no answer about ends the bind. A second load of the same reply, while it is
 * decided or when it is the last that signed the bind in, gets that reply's answer; no other
 * request is signed in by it. An account that does not own the game ends on the step's own page.
 *
 * `POST /bind/<id>/consent` takes `answer`, `continue` or `cancel`, from a signed-in bind once:
 * the bind is spent, and the browser is sent to `<return>/bind-return` with `#code=<code>` or
 * `#error=access_denied`. A second press within the code's life, by the account that answered,
 * is sent to the same address.
 * Nothing is sent to `return` until this answer.
 *
 * `POST /bind/redeem` takes a form of `code` and `verifier` and reads no cookie. A code is
 * redeemed once, within `BIND_CODE_TTL_SECONDS`, by a request whose verifier's SHA-256 is the
 * bind's challenge and whose `Origin` is the bind's `return`; anything else is one fixed `403`
 * that leaves the code as it was. The ticket is made then, by `issueTicket`: an account at its
 * limit gets `429` and keeps its code, and a failure of the service spends it. Only the answers
 * to a proven redemption are readable from another origin, and only from the bind's.
 *
 * Until Continue a bind is in its cookie alone. Memory holds, until a bind's expiry, that it is
 * spent and the account a Steam reply signed in; and for a code's life, the account, the name,
 * `return`, the challenge and where the browser was sent. A timer drops each when its time has
 * passed. None of it is stored or logged: the only line written here says that the service
 * failed, with the time and the error's class.
 */
export function createBindRoutes(
  options: BindRoutesOptions,
): (req: IncomingMessage, res: ServerResponse) => boolean {
  const { signIn, issueTicket, sourceAddress, loopback, log } = options;
  const issuer = new URL(options.issuer);
  const { host, origin } = issuer;
  const secure = issuer.protocol === 'https:';
  const now = options.now ?? (() => Math.floor(Date.now() / 1000));
  const password =
    signIn.kind === 'password'
      ? signIn
      : signIn.kind === 'password-and-steam'
        ? signIn.password
        : undefined;
  const steam =
    signIn.kind === 'steam' ? signIn : signIn.kind === 'password' ? undefined : signIn.steam;

  const cookieKey = randomBytes(RANDOM_BYTES);
  const stateKey = randomBytes(RANDOM_BYTES);
  const binds = new Map<string, BindRecord>();
  const codes = new Map<string, CodeRecord>();
  const deciding = new Map<string, SteamDecision>();

  const started = createRateLimiter({
    limit: options.maxPendingBinds ?? MAX_PENDING_BINDS,
    windowSeconds: BIND_TTL_SECONDS,
    now,
  });
  // A start is counted here only once the cap on every address has room for it, so this holds
  // no more live starts than that cap and needs no bound on its keys.
  const startedFrom = createRateLimiter({
    limit: options.maxPendingBindsPerAddress ?? MAX_PENDING_BINDS_PER_ADDRESS,
    windowSeconds: BIND_TTL_SECONDS,
    now,
  });

  const bindPath = (id: string): string => `${BIND_PATH}/${id}`;
  const cookieName = (id: string): string => `_bind_${id}`;
  const cookieAttributes = (id: string, maxAge: number): string =>
    `Path=${bindPath(id)}; Max-Age=${maxAge}; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`;
  const signature = (name: string, payload: string): Buffer =>
    createHmac('sha256', cookieKey).update(`${name}=${payload}`).digest();

  /** The `Set-Cookie` that holds `cookie`; its bind has time left. */
  const setCookie = (cookie: BindCookie): Headers => {
    const name = cookieName(cookie.id);
    const payload = Buffer.from(JSON.stringify(cookie)).toString('base64url');
    const value = `${payload}.${signature(name, payload).toString('base64url')}`;
    return {
      'set-cookie': `${name}=${value}; ${cookieAttributes(cookie.id, cookie.expiresAt - now())}`,
    };
  };
  const clearCookie = (id: string): Headers => ({
    'set-cookie': `${cookieName(id)}=; ${cookieAttributes(id, 0)}`,
  });

  /** The bind `id`'s cookie on a request: the first whose signature, id and expiry hold. */
  const cookieOf = (req: IncomingMessage, id: string): BindCookie | undefined => {
    const name = cookieName(id);
    for (const pair of (req.headers.cookie ?? '').split(';')) {
      const equals = pair.indexOf('=');
      if (equals === -1 || pair.slice(0, equals).trim() !== name) continue;
      const value = pair.slice(equals + 1).trim();
      const dot = value.indexOf('.');
      if (dot === -1) continue;
      const payload = value.slice(0, dot);
      const given = Buffer.from(value.slice(dot + 1), 'base64url');
      const expected = signature(name, payload);
      if (given.length !== expected.length || !timingSafeEqual(given, expected)) continue;
      // Only this service signs a payload, so a signed one is a cookie it wrote.
      const cookie = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as BindCookie;
      if (cookie.id === id && now() < cookie.expiresAt) return cookie;
    }
    return undefined;
  };
  /** The cookie of a bind that can still go on: `cookieOf`, and the bind is not spent. */
  const liveCookie = (req: IncomingMessage, id: string): BindCookie | undefined =>
    binds.get(id)?.spent === true ? undefined : cookieOf(req, id);
  const over = (cookie: BindCookie): boolean =>
    now() >= cookie.expiresAt || binds.get(cookie.id)?.spent === true;

  /** Runs `drop` once the epoch second `at` has passed; the process does not stay up for it. */
  const dropAfter = (at: number, drop: () => void): void => {
    setTimeout(drop, Math.max(0, at - now() + 1) * 1000).unref();
  };

  /** What memory holds about `cookie`'s bind, made when there is nothing yet. */
  const recordOf = (cookie: BindCookie): BindRecord => {
    // The timer holds the id alone, not the cookie's account and addresses.
    const { id, expiresAt } = cookie;
    let record = binds.get(id);
    if (record === undefined) {
      record = { spent: false };
      binds.set(id, record);
      dropAfter(expiresAt, () => binds.delete(id));
    }
    return record;
  };

  /** What Steam's reply for the bind `id` must match: where it comes back to, and its state. */
  const expectedOf = (id: string): { readonly returnTo: string; readonly state: string } => {
    const state = createHmac('sha256', stateKey).update(id).digest('base64url');
    return { returnTo: `${origin}${bindPath(id)}/steam?state=${state}`, state };
  };

  const page = (status: number, html: string, headers: Headers = {}): Answer => ({
    status,
    headers: { ...BIND_PAGE_HEADERS, ...headers },
    body: html,
  });
  const refusal = (status: number, reason: BindRefusal, headers: Headers = {}): Answer =>
    page(status, bindRefusedPage(reason), headers);
  const ended = (headers: Headers = {}): Answer => page(400, bindEndedPage(), headers);
  const redirect = (location: string, headers: Headers = {}): Answer => ({
    status: 303,
    headers: {
      location,
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'content-length': '0',
      ...headers,
    },
    body: '',
  });
  const json = (status: number, body: object, headers: Headers = {}): Answer => ({
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      vary: 'origin',
      ...headers,
    },
    body: JSON.stringify(body),
  });

  /** The body of a post of at most `maxBytes`, or the answer to one that has none to give. */
  const bodyOf = async (
    req: IncomingMessage,
    maxBytes: number,
    tooLarge: Answer,
  ): Promise<string | { readonly answer: Answer | undefined }> => {
    const body = await readBody(req, maxBytes);
    if (body === 'gone') return { answer: undefined };
    if (body === 'too-large') return { answer: tooLarge };
    return body;
  };

  const form = (id: string, notice?: 'refused' | 'locked' | 'busy'): string =>
    signInPage({
      action: bindPath(id),
      steam: steam?.loginUrl(expectedOf(id).returnTo),
      notice,
    });

  /** The way on for a bind that has just signed in as `account`, unless it ended meanwhile. */
  const signedIn = (cookie: BindCookie, account: string): Answer =>
    over(cookie) ? ended() : redirect(bindPath(cookie.id), setCookie({ ...cookie, account }));

  const answerStart = async (req: IncomingMessage): Promise<Answer | undefined> => {
    if (req.method !== 'POST') return refusal(405, 'request', { allow: 'POST' });
    // A browser says how it made the request: a page's own fetch, or a frame, starts no bind.
    const mode = req.headers['sec-fetch-mode'];
    const destination = req.headers['sec-fetch-dest'];
    if (
      (mode !== undefined && mode !== 'navigate') ||
      (destination !== undefined && destination !== 'document')
    ) {
      return refusal(400, 'request');
    }
    if (mediaType(req) !== FORM_TYPE) return refusal(415, 'request');
    const address = sourceAddress(req);
    if (address === undefined) return refusal(400, 'request');
    const body = await bodyOf(req, MAX_BIND_BODY_BYTES, refusal(413, 'request', UNREAD));
    if (typeof body !== 'string') return body.answer;
    const fields = exactFields(body, ['return', 'db', 'challenge']);
    if (fields === undefined) return refusal(400, 'request');
    const [returnAddress, db, challenge] = fields;

    const named = deriveBindName(returnAddress, db, { loopback });
    if (named.kind === 'refused')
      return refusal(400, named.reason === 'db' ? 'request' : 'address');
    // In a browser, the address the consent shows is then the page the player just left.
    if (req.headers.origin !== returnAddress) return refusal(403, 'origin');
    if (!TOKEN.test(challenge)) return refusal(400, 'request');

    // Nothing is awaited from here on, so no other start falls between the read of an address's
    // share and the two takes; and a refused start takes nothing, so a flood one cap refuses
    // does not fill the other.
    const source = addressLimitKey(address);
    const wait = startedFrom.retryAfter(source);
    if (wait > 0) return refusal(429, 'busy', { 'retry-after': String(wait) });
    if (!started.take('bind')) return refusal(503, 'busy');
    startedFrom.take(source);

    const id = randomBytes(RANDOM_BYTES).toString('base64url');
    const expiresAt = now() + BIND_TTL_SECONDS;
    return redirect(bindPath(id), setCookie({ id, returnAddress, db, challenge, expiresAt }));
  };

  const answerPage = async (req: IncomingMessage, id: string): Promise<Answer | undefined> => {
    if (req.method === 'POST' && password !== undefined) {
      if (req.headers.origin !== origin) return refusal(403, 'origin');
      if (mediaType(req) !== FORM_TYPE) return refusal(415, 'request');
      // The step counts an attempt against its source: one it cannot count is not checked.
      const address = sourceAddress(req);
      if (address === undefined) return refusal(400, 'request');
      const cookie = liveCookie(req, id);
      if (cookie === undefined) return ended();
      // A second post of a sign-in that has succeeded (a double click): the same way on.
      if (cookie.account !== undefined) return redirect(bindPath(id));
      const body = await bodyOf(req, MAX_BIND_BODY_BYTES, refusal(413, 'request', UNREAD));
      if (typeof body !== 'string') return body.answer;
      // The body may have been long in coming: a bind that ended meanwhile asks the step nothing.
      if (over(cookie)) return ended();
      const fields = new URLSearchParams(body);
      const emails = fields.getAll('email');
      const passwords = fields.getAll('password');
      if (emails.length !== 1 || passwords.length !== 1) return refusal(400, 'request');

      const outcome = await password.attempt(emails[0] ?? '', passwords[0] ?? '', address);
      switch (outcome.kind) {
        case 'signed-in':
          return signedIn(cookie, outcome.sub);
        case 'not-owned':
          return page(403, notOwnedPage());
        case 'refused':
          return page(400, form(id, 'refused'));
        case 'locked':
          return page(429, form(id, 'locked'));
        case 'busy':
          return page(503, form(id, 'busy'));
      }
    }
    if (req.method !== 'GET') {
      return refusal(405, 'request', { allow: password === undefined ? 'GET' : 'GET, POST' });
    }
    const cookie = liveCookie(req, id);
    if (cookie === undefined) return ended();
    if (cookie.account === undefined) {
      if (steam !== undefined && password === undefined) {
        return redirect(steam.loginUrl(expectedOf(id).returnTo));
      }
      return page(200, form(id));
    }
    const named = deriveBindName(cookie.returnAddress, cookie.db, { loopback });
    if (named.kind === 'refused') return ended();
    return page(
      200,
      bindConsentPage({
        action: `${bindPath(id)}/consent`,
        address: named.address,
        database: cookie.db,
      }),
    );
  };

  /**
   * Decides one reply of Steam's for `cookie`'s bind, which is live and not signed in: `query` is
   * the reply, and `reply` its SHA-256.
   */
  const decideSteamReply = async (
    step: NonNullable<typeof steam>,
    cookie: BindCookie,
    query: string,
    reply: string,
  ): Promise<Answer> => {
    const outcome = await step.complete(new URLSearchParams(query), expectedOf(cookie.id));
    switch (outcome.kind) {
      case 'signed-in':
        if (over(cookie)) return ended();
        recordOf(cookie).signedIn = { account: outcome.sub, reply };
        return signedIn(cookie, outcome.sub);
      case 'not-owned':
        return page(403, notOwnedPage());
      case 'refused':
        recordOf(cookie).spent = true;
        return ended(clearCookie(cookie.id));
      case 'unavailable':
        recordOf(cookie).spent = true;
        return page(503, unavailablePage(), clearCookie(cookie.id));
    }
  };

  const answerSteamReply = async (
    step: NonNullable<typeof steam>,
    req: IncomingMessage,
    id: string,
    query: string,
  ): Promise<Answer | undefined> => {
    if (req.method !== 'GET') return refusal(405, 'request', { allow: 'GET' });
    // A bind's cookie from before its sign-in is not a secret of the player who signed in: the
    // reply is. So a decision made for one reply is given only to a request that brings that reply.
    const reply = createHash('sha256').update(query).digest('base64url');
    for (;;) {
      const cookie = liveCookie(req, id);
      if (cookie === undefined) return ended();
      if (cookie.account !== undefined) return signedIn(cookie, cookie.account);
      // Steam vouches for a reply once: a second load of one that signed in goes the same way on.
      const first = binds.get(id)?.signedIn;
      if (first !== undefined && sameText(first.reply, reply)) {
        return signedIn(cookie, first.account);
      }
      const current = deciding.get(id);
      if (current === undefined) {
        const answer = decideSteamReply(step, cookie, query, reply).finally(() => {
          deciding.delete(id);
        });
        deciding.set(id, { reply, answer });
        return answer;
      }
      if (sameText(current.reply, reply)) return current.answer;
      // Another reply is being decided for this bind: this one waits for that, and is decided
      // after it unless that ended the bind.
      await current.answer.catch(() => undefined);
    }
  };

  const answerConsent = async (req: IncomingMessage, id: string): Promise<Answer | undefined> => {
    if (req.method !== 'POST') return refusal(405, 'request', { allow: 'POST' });
    if (req.headers.origin !== origin) return refusal(403, 'origin');
    if (mediaType(req) !== FORM_TYPE) return refusal(415, 'request');
    const body = await bodyOf(req, MAX_BIND_BODY_BYTES, refusal(413, 'request', UNREAD));
    if (typeof body !== 'string') return body.answer;
    const answer = exactFields(body, ['answer'])?.[0];
    if (answer !== 'continue' && answer !== 'cancel') return refusal(400, 'request');

    // Nothing is awaited from here on: of several presses at once, one spends the bind.
    const cookie = cookieOf(req, id);
    if (cookie?.account === undefined) return ended();
    const record = recordOf(cookie);
    if (record.spent) {
      // A second press of an answered bind (a double click): where the first one went. Another
      // account signed in to this bind is not told where, as that address may hold a code.
      const first = record.answered;
      if (first === undefined || first.account !== cookie.account || now() >= first.until) {
        return ended();
      }
      return redirect(first.location, clearCookie(id));
    }
    const named = deriveBindName(cookie.returnAddress, cookie.db, { loopback });
    if (named.kind === 'refused') return ended();
    const until = now() + BIND_CODE_TTL_SECONDS;
    const code = randomBytes(RANDOM_BYTES).toString('base64url');
    let fragment = 'error=access_denied';
    if (answer === 'continue') {
      codes.set(code, {
        account: cookie.account,
        name: named.name,
        returnAddress: cookie.returnAddress,
        challenge: cookie.challenge,
        expiresAt: until,
        redeeming: false,
      });
      fragment = `code=${code}`;
    }
    const location = `${cookie.returnAddress}${BIND_RETURN_PATH}#${fragment}`;
    record.spent = true;
    record.answered = { account: cookie.account, location, until };
    dropAfter(until, () => {
      codes.delete(code);
      record.answered = undefined;
    });
    return redirect(location, clearCookie(id));
  };

  const answerRedeem = async (req: IncomingMessage): Promise<Answer | undefined> => {
    if (req.method !== 'POST') {
      return json(405, { error: 'method_not_allowed' }, { allow: 'POST', ...UNREAD });
    }
    const invalid = { error: 'invalid_request' };
    if (mediaType(req) !== FORM_TYPE) return json(415, invalid, UNREAD);
    const body = await bodyOf(req, MAX_REDEEM_BODY_BYTES, json(413, invalid, UNREAD));
    if (typeof body !== 'string') return body.answer;
    const fields = exactFields(body, ['code', 'verifier']);
    if (fields === undefined) return json(400, invalid);
    const [code, verifier] = fields;
    if (!TOKEN.test(code) || !VERIFIER.test(verifier)) return json(400, invalid);

    // One answer for every way a redemption is not the bind's own: it says nothing about the
    // code, and the code is left as it was, so nobody who saw a code can burn it.
    const held = codes.get(code);
    if (
      held === undefined ||
      held.redeeming ||
      now() >= held.expiresAt ||
      !sameText(createHash('sha256').update(verifier).digest('base64url'), held.challenge) ||
      req.headers.origin !== held.returnAddress
    ) {
      return json(403, { error: 'code_refused' });
    }
    // Taken before the ticket is awaited: of two redemptions at once, one goes on.
    held.redeeming = true;
    // The page that proved the bind reads its answer, and no other origin does.
    const proven = {
      'access-control-allow-origin': held.returnAddress,
      'access-control-expose-headers': 'retry-after',
    };
    // Were this to throw, the code would stay taken: refused until its time has passed.
    const issued = await issueTicket(held.account, held.name);
    switch (issued.kind) {
      case 'ticket':
        codes.delete(code);
        return json(200, { ticket: issued.ticket }, proven);
      case 'rate-limited':
        held.redeeming = false;
        return json(
          429,
          { error: 'rate_limited' },
          { ...proven, 'retry-after': String(issued.retryAfter) },
        );
      case 'failed':
        codes.delete(code);
        return json(500, { error: 'server_error' }, proven);
    }
  };

  /** Logs a failure of the service; a log that cannot be written changes nothing about the answer. */
  const logFailure = (error: unknown): void => {
    try {
      const at = new Date(now() * 1000).toISOString();
      log(`account-service: bind failed at=${at} error=${errorClass(error)}`);
    } catch {
      // the answer is a 500 either way
    }
  };

  return (req, res) => {
    const target = req.url ?? '';
    if (req.headers.host?.toLowerCase() !== host || target.length > MAX_TARGET_LENGTH) return false;
    let answering: Promise<Answer | undefined>;
    let failed: Answer = refusal(500, 'failed');
    if (target === BIND_PATH) {
      answering = answerStart(req);
    } else if (target === BIND_REDEEM_PATH) {
      answering = answerRedeem(req);
      failed = json(500, { error: 'server_error' });
    } else {
      const mark = target.indexOf('?');
      const route = PAGE_ROUTE.exec(mark === -1 ? target : target.slice(0, mark));
      const id = route?.[1];
      if (id === undefined) return false;
      if (route?.[2] === '/steam') {
        if (steam === undefined) return false;
        answering = answerSteamReply(steam, req, id, mark === -1 ? '' : target.slice(mark + 1));
      } else if (mark !== -1) {
        return false;
      } else {
        answering = route?.[2] === '/consent' ? answerConsent(req, id) : answerPage(req, id);
      }
    }
    answering
      .catch((error: unknown) => {
        logFailure(error);
        return failed;
      })
      .then((answer) => {
        // A sender that went away mid-body gets no answer.
        if (answer === undefined) return;
        res.writeHead(answer.status, answer.headers);
        res.end(answer.body);
      })
      .catch(() => {
        res.destroy();
      });
    return true;
  };
}

/** The values of `names` in `body`, a form that holds each of them once and no other field. */
function exactFields<const Names extends readonly string[]>(
  body: string,
  names: Names,
): { readonly [Index in keyof Names]: string } | undefined {
  const fields = new URLSearchParams(body);
  if ([...fields.keys()].length !== names.length) return undefined;
  const values = names.map((name) => fields.getAll(name));
  if (!values.every((given) => given.length === 1)) return undefined;
  return values.map((given) => given[0]) as { readonly [Index in keyof Names]: string };
}

/** Whether two texts are equal, in a time that does not depend on where they differ. */
function sameText(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}
