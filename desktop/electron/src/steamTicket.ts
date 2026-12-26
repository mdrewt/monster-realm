// The exchange of a Steam ticket for the player's account token, and the session that holds the
// token: one sign-in at a time, failures held so the account service is not asked in a loop, and
// a fresh token before the held one expires. The same service is asked for a world's one-use
// ticket with that token. Neither a ticket nor a token is ever logged.
import type { AccountTokenResult } from '../../launcher/src/bridge';
import type { SteamTicket } from './steam';

/** The account service's grant type for a Steam ticket. */
const STEAM_TICKET_GRANT = 'urn:monster-realm:steam-ticket';
/** How long one request to the account service may take. */
const EXCHANGE_LIMIT_MS = 15_000;
/** How long one sign-in (Steam's ticket, then the exchange) may take. */
const SIGN_IN_LIMIT_MS = 25_000;
/** How long before a token expires its replacement is asked for. */
const RENEW_LEAD_MS = 300_000;
/** The shortest and longest token life the shell takes from the account service. */
const MIN_TOKEN_LIFE_S = 600;
const MAX_TOKEN_LIFE_S = 86_400;
/** How long a refusal is answered again without asking: a refused exchange counts against the
 *  player's hourly limit at the account service. */
const REFUSED_HOLD_MS = 150_000;
/** The first wait after an exchange with no usable answer; doubled for each one in a row, up to
 *  the longer limit when the service answered and the shorter when nothing answered at all (the
 *  player is offline, and should be signed in soon after that ends). */
const UNAVAILABLE_HOLD_MS = 1_000;
const UNAVAILABLE_HOLD_MAX_MS = 300_000;
const UNREACHED_HOLD_MAX_MS = 30_000;
/** A token with no more than this left to live is not handed out. */
const LIVE_MARGIN_MS = 30_000;
/** How long after Steam gave no ticket a renewal asks it again. */
const STEAM_RETRY_MS = 10_000;

const BODY_MAX_CHARS = 16_384;
const TOKEN_MAX_CHARS = 8192;
const TOKEN_SHAPE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const RETRY_AFTER_MAX_S = 3600;
/** A world's ticket: 32 random bytes as unpadded base64url. */
const WORLD_TICKET_SHAPE = /^[A-Za-z0-9_-]{43}$/;
const STATUS_UNAUTHORIZED = 401;

export type ExchangeOutcome =
  | { readonly kind: 'token'; readonly token: string; readonly expiresInMs: number }
  | { readonly kind: 'refused' }
  | { readonly kind: 'unavailable'; readonly status?: number; readonly retryAfterMs?: number };

/** The part of a `fetch` response the exchange reads. */
export interface ExchangeResponse {
  readonly status: number;
  readonly headers: { get(name: string): string | null };
  text(): Promise<string>;
  /** Give up a body the exchange does not read. */
  discard?(): void;
}

export interface ExchangeDeps {
  /** The account service's origin, with no final slash. */
  readonly issuer: string;
  readonly clientId: string;
  fetch(
    url: string,
    init: {
      readonly method: 'POST';
      readonly headers: Readonly<Record<string, string>>;
      readonly body: string;
      readonly redirect: 'error';
      readonly signal: AbortSignal;
    },
  ): Promise<ExchangeResponse>;
}

/** The members of a JSON object's text, or `undefined` for any other text. */
function jsonObject(text: string): Record<string, unknown> | undefined {
  if (text.length > BODY_MAX_CHARS) return undefined;
  try {
    const value: unknown = JSON.parse(text);
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
    return value as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

function issuedToken(body: string): ExchangeOutcome {
  const answer = jsonObject(body);
  const token = answer !== undefined && Object.hasOwn(answer, 'id_token') ? answer.id_token : '';
  const life = answer !== undefined && Object.hasOwn(answer, 'expires_in') ? answer.expires_in : 0;
  const shaped =
    typeof token === 'string' && token.length <= TOKEN_MAX_CHARS && TOKEN_SHAPE.test(token);
  const lasting =
    typeof life === 'number' &&
    Number.isInteger(life) &&
    life >= MIN_TOKEN_LIFE_S &&
    life <= MAX_TOKEN_LIFE_S;
  if (!shaped || !lasting) return { kind: 'unavailable', status: 200 };
  return { kind: 'token', token, expiresInMs: life * 1000 };
}

function retryAfterMs(header: string | null): number | undefined {
  if (header === null || !/^[0-9]{1,4}$/.test(header)) return undefined;
  const seconds = Number(header);
  return seconds >= 1 && seconds <= RETRY_AFTER_MAX_S ? seconds * 1000 : undefined;
}

async function askForToken(
  deps: ExchangeDeps,
  ticketHex: string,
  signal: AbortSignal,
): Promise<ExchangeOutcome> {
  let response: ExchangeResponse;
  try {
    response = await deps.fetch(`${deps.issuer}/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: STEAM_TICKET_GRANT,
        client_id: deps.clientId,
        steam_ticket: ticketHex,
      }).toString(),
      redirect: 'error',
      signal,
    });
  } catch {
    return { kind: 'unavailable' };
  }
  const status = response.status;
  if (status !== 200 && status !== 400) {
    response.discard?.();
    const wait = status === 429 ? retryAfterMs(response.headers.get('retry-after')) : undefined;
    return wait === undefined
      ? { kind: 'unavailable', status }
      : { kind: 'unavailable', status, retryAfterMs: wait };
  }
  let body: string;
  try {
    body = await response.text();
  } catch {
    return { kind: 'unavailable', status };
  }
  if (status === 200) return issuedToken(body);
  const answer = jsonObject(body);
  const refused =
    answer !== undefined && Object.hasOwn(answer, 'error') && answer.error === 'invalid_grant';
  return refused ? { kind: 'refused' } : { kind: 'unavailable', status };
}

/** `ask` with `EXCHANGE_LIMIT_MS` to answer in: past that its request is aborted and the answer
 *  is `late`. */
async function withinLimit<T>(ask: (signal: AbortSignal) => Promise<T>, late: T): Promise<T> {
  const abort = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<T>((resolve) => {
    timer = setTimeout(() => {
      abort.abort();
      resolve(late);
    }, EXCHANGE_LIMIT_MS);
  });
  try {
    return await Promise.race([ask(abort.signal), limit]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Exchange a Steam ticket (hex) for an account token at `<issuer>/token`. One request, no
 * redirect followed, given up and aborted after `EXCHANGE_LIMIT_MS`. A 400 naming `invalid_grant`
 * is `refused` (the service gives every refusal that one answer); every other answer that is not
 * a well-formed token is `unavailable`. It never rejects.
 */
export function exchangeTicket(deps: ExchangeDeps, ticketHex: string): Promise<ExchangeOutcome> {
  return withinLimit((signal) => askForToken(deps, ticketHex, signal), { kind: 'unavailable' });
}

export type WorldTicketOutcome =
  | { readonly kind: 'ticket'; readonly ticket: string }
  /** The account service does not take the token. */
  | { readonly kind: 'token-refused' }
  | { readonly kind: 'unavailable'; readonly retryAfterMs?: number };

async function askForWorldTicket(
  deps: Pick<ExchangeDeps, 'issuer' | 'fetch'>,
  idToken: string,
  world: string,
  signal: AbortSignal,
): Promise<WorldTicketOutcome> {
  try {
    const response = await deps.fetch(`${deps.issuer}/ticket`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${idToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ world }),
      redirect: 'error',
      signal,
    });
    const status = response.status;
    if (status !== 200) {
      response.discard?.();
      if (status === STATUS_UNAUTHORIZED) return { kind: 'token-refused' };
      const wait = status === 429 ? retryAfterMs(response.headers.get('retry-after')) : undefined;
      return wait === undefined
        ? { kind: 'unavailable' }
        : { kind: 'unavailable', retryAfterMs: wait };
    }
    const answer = jsonObject(await response.text());
    const ticket = answer !== undefined && Object.hasOwn(answer, 'ticket') ? answer.ticket : '';
    return typeof ticket === 'string' && WORLD_TICKET_SHAPE.test(ticket)
      ? { kind: 'ticket', ticket }
      : { kind: 'unavailable' };
  } catch {
    // What was thrown may name the request, whose header holds the token: none of it is kept.
    return { kind: 'unavailable' };
  }
}

/**
 * Ask the account service for a one-use ticket for the world named `world`, as the player
 * `idToken` signs in: one `POST <issuer>/ticket` with the token as its bearer credential and
 * `{"world"}` as its body, no redirect followed, given up and aborted after `EXCHANGE_LIMIT_MS`.
 * A 401 is `token-refused`; every other answer that is not a well-formed ticket is `unavailable`,
 * with the wait a 429 named. The token goes into that one request and nowhere else. It never
 * rejects.
 */
export function requestWorldTicket(
  deps: Pick<ExchangeDeps, 'issuer' | 'fetch'>,
  idToken: string,
  world: string,
): Promise<WorldTicketOutcome> {
  return withinLimit((signal) => askForWorldTicket(deps, idToken, world, signal), {
    kind: 'unavailable',
  });
}

/** The part of a `fetch` response `boundedFetch` reads. */
interface FetchedResponse {
  readonly status: number;
  readonly headers: { get(name: string): string | null };
  readonly body: ReadableStream<Uint8Array> | null;
}

/** The text of `body`, read no further than `BODY_MAX_CHARS` bytes: a longer body is cancelled
 *  and the read rejects. */
async function boundedText(body: ReadableStream<Uint8Array> | null): Promise<string> {
  if (body === null) return '';
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    bytes += value.byteLength;
    if (bytes > BODY_MAX_CHARS) {
      void reader.cancel().catch(() => undefined);
      throw new Error('the answer is too long');
    }
    text += decoder.decode(value, { stream: true });
  }
}

/**
 * `fetch` as the exchange asks through it: a body is read as it arrives and given up once it is
 * longer than the exchange reads, so no answer of any size is held in memory whole, and a body the
 * exchange does not read is cancelled, which frees its connection.
 */
export function boundedFetch(
  fetch: (url: string, init: Parameters<ExchangeDeps['fetch']>[1]) => Promise<FetchedResponse>,
): ExchangeDeps['fetch'] {
  return async (url, init) => {
    const response = await fetch(url, init);
    return {
      status: response.status,
      headers: response.headers,
      text: () => boundedText(response.body),
      discard: () => void response.body?.cancel().catch(() => undefined),
    };
  };
}

/** The player's account token, signed in for and kept fresh. One session serves the app: the
 *  token is kept, in this process's memory alone, until it expires or the app ends. */
export interface AccountSession {
  /** The held token, or the outcome of a sign-in. Never rejects. */
  token(): Promise<AccountTokenResult>;
  /** Stop renewing: the window is gone. A later `token()` call starts it again. */
  release(): void;
  /** The account service did not take `token`: when it is the held one it is dropped, so the
   *  next `token()` signs in again. */
  forget(token: string): void;
}

type SignIn = ExchangeOutcome | { readonly kind: 'steam-not-running' };

interface Hold {
  readonly kind: 'refused' | 'unavailable';
  readonly from: number;
  readonly ms: number;
}

function cancel(ticket: SteamTicket): void {
  try {
    ticket.cancel();
  } catch {
    // A ticket Steam has already dropped has nothing to cancel.
  }
}

/**
 * A session that signs the player in through Steam and keeps the token fresh.
 *
 * A sign-in asks Steam for a ticket, exchanges it, and cancels the ticket once the exchange has
 * settled; one runs at a time and is given up after `SIGN_IN_LIMIT_MS` (an answer that comes
 * later is dropped, except a refusal, which is held as any refusal is). A token is answered while more than `LIVE_MARGIN_MS` of its life is left,
 * and a live token is answered whatever a later sign-in said. A failed exchange is held: until
 * the hold ends the same failure is answered with no request (`REFUSED_HOLD_MS` for a refusal;
 * for no usable answer the wait the service named, else `UNAVAILABLE_HOLD_MS` doubled per
 * failure in a row up to `UNAVAILABLE_HOLD_MAX_MS`, or `UNREACHED_HOLD_MAX_MS` when no answer
 * came at all). Steam giving no ticket is not held.
 *
 * While a token is held and the session is not released, one timer asks for its replacement
 * `RENEW_LEAD_MS` before it expires, and again when a failure's hold ends, for as long as the
 * held token is live. Each `token()` call sets that timer again from the clock, so a clock that
 * ran ahead of it (the machine slept) is caught up with at the page's next ask.
 *
 * `forget` drops the held token at most once in any `REFUSED_HOLD_MS` (a clock set back to before
 * the last time allows it again): each one costs a sign-in, which the account service counts. A
 * hold and a sign-in in flight are left as they are.
 */
export function createAccountSession(deps: {
  steamTicket(): Promise<SteamTicket | undefined>;
  exchange(ticketHex: string): Promise<ExchangeOutcome>;
  now(): number;
  log(line: string): void;
}): AccountSession {
  let held:
    | { readonly token: string; readonly issuedAt: number; readonly expiresAt: number }
    | undefined;
  let hold: Hold | undefined;
  let unavailableRun = 0;
  let steamRetryAt: number | undefined;
  let flight: Promise<SignIn> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let released = false;
  let forgotAt: number | undefined;

  // A clock set back to before a token was issued, or before a hold began, ends it: its end
  // cannot be told from such a clock.
  const lifeLeft = (now: number): number =>
    held === undefined || now < held.issuedAt ? 0 : held.expiresAt - now;
  const live = (now: number): boolean => lifeLeft(now) > LIVE_MARGIN_MS;
  const holding = (now: number): boolean =>
    hold !== undefined && now >= hold.from && now - hold.from < hold.ms;

  /** One ticket and its exchange. A ticket that arrives once `over()` is true is not exchanged. */
  async function ticketForToken(over: () => boolean): Promise<SignIn> {
    let ticket: SteamTicket | undefined;
    try {
      ticket = await deps.steamTicket();
    } catch {
      ticket = undefined;
    }
    if (ticket === undefined) return { kind: 'steam-not-running' };
    try {
      if (over()) return { kind: 'unavailable' };
      return await deps.exchange(Buffer.from(ticket.getBytes()).toString('hex'));
    } catch {
      return { kind: 'unavailable' };
    } finally {
      cancel(ticket);
    }
  }

  function holdRefusal(now: number): void {
    hold = { kind: 'refused', from: now, ms: REFUSED_HOLD_MS };
    unavailableRun = 0;
    deps.log('account sign-in: refused');
  }

  function settle(outcome: SignIn, timedOut: boolean): void {
    const now = deps.now();
    steamRetryAt = undefined;
    if (outcome.kind === 'token') {
      held = { token: outcome.token, issuedAt: now, expiresAt: now + outcome.expiresInMs };
      hold = undefined;
      unavailableRun = 0;
    } else if (outcome.kind === 'refused') {
      holdRefusal(now);
    } else if (outcome.kind === 'unavailable') {
      const doubled = UNAVAILABLE_HOLD_MS * 2 ** Math.min(unavailableRun, 30);
      const longest =
        outcome.status === undefined ? UNREACHED_HOLD_MAX_MS : UNAVAILABLE_HOLD_MAX_MS;
      const ms = outcome.retryAfterMs ?? Math.min(doubled, longest);
      hold = { kind: 'unavailable', from: now, ms };
      unavailableRun += 1;
      const why = timedOut ? ' (no answer in time)' : '';
      const status = outcome.status === undefined ? '' : ` (status ${outcome.status})`;
      deps.log(`account sign-in: unavailable${status}${why}`);
    } else {
      steamRetryAt = now + STEAM_RETRY_MS;
    }
  }

  function signIn(): Promise<SignIn> {
    let over = false;
    let limitTimer: ReturnType<typeof setTimeout> | undefined;
    const limit = new Promise<SignIn>((resolve) => {
      limitTimer = setTimeout(() => {
        over = true;
        resolve({ kind: 'unavailable' });
      }, SIGN_IN_LIMIT_MS);
    });
    const work = ticketForToken(() => over);
    const run = Promise.race([work, limit]).then((outcome) => {
      clearTimeout(limitTimer);
      flight = undefined;
      settle(outcome, over);
      arm();
      return outcome;
    });
    flight = run;
    // The account service counted a refusal whenever it is heard of, so one that comes after the
    // limit is held too.
    void work.then((late) => {
      if (!over || late.kind !== 'refused') return;
      holdRefusal(deps.now());
      arm();
    });
    return run;
  }

  /** Set the one renewal timer for the held token from the clock as it reads now. */
  function arm(): void {
    const now = deps.now();
    clearTimeout(timer);
    timer = undefined;
    if (released || flight !== undefined || !live(now)) return;
    let at = (held?.expiresAt ?? now) - RENEW_LEAD_MS;
    if (hold !== undefined && holding(now)) at = Math.max(at, hold.from + hold.ms);
    if (steamRetryAt !== undefined) at = Math.max(at, steamRetryAt);
    timer = setTimeout(renew, Math.max(0, at - now));
  }

  function renew(): void {
    timer = undefined;
    const now = deps.now();
    if (released || flight !== undefined || !live(now)) return;
    if (holding(now)) arm();
    else void signIn();
  }

  function answer(outcome: SignIn | Hold): AccountTokenResult {
    if (outcome.kind === 'token') return { kind: 'token', token: outcome.token };
    if (held !== undefined && live(deps.now())) return { kind: 'token', token: held.token };
    return { kind: outcome.kind };
  }

  return {
    async token() {
      released = false;
      const now = deps.now();
      if (held !== undefined && lifeLeft(now) > RENEW_LEAD_MS) {
        arm();
        return { kind: 'token', token: held.token };
      }
      if (flight === undefined && hold !== undefined && holding(now)) {
        arm();
        return answer(hold);
      }
      const outcome = await (flight ?? signIn());
      arm();
      return answer(outcome);
    },
    release() {
      released = true;
      clearTimeout(timer);
      timer = undefined;
    },
    forget(token) {
      if (held?.token !== token) return;
      const now = deps.now();
      if (forgotAt !== undefined && now >= forgotAt && now - forgotAt < REFUSED_HOLD_MS) return;
      forgotAt = now;
      held = undefined;
      arm();
    },
  };
}

/**
 * Sign the player in for a window opened on the official server: the token is asked for at once,
 * so it is there when the page asks, and it is renewed until the window closes.
 */
export function keepSignedIn(
  session: Pick<AccountSession, 'token' | 'release'>,
  window: { once(event: 'closed', listener: () => void): unknown },
): void {
  void session.token();
  window.once('closed', () => session.release());
}
