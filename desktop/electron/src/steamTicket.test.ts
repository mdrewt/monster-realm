// The exchange of a Steam ticket for an account token, and the session that holds the token: who
// is asked and when, what is answered while a failure is held, and the renewal before expiry.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SteamTicket } from './steam';
import {
  createAccountSession,
  type ExchangeDeps,
  type ExchangeOutcome,
  type ExchangeResponse,
  exchangeTicket,
} from './steamTicket';

const HOUR_MS = 3_600_000;

/** Every line any session logged in the running test. */
let logged: string[] = [];

beforeEach(() => {
  logged = [];
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  // No test's session may log a ticket (each hex holds abcde) or a token (each ends .bbb.ccc).
  expect(logged.filter((line) => /abcde|\.bbb\.ccc/i.test(line))).toEqual([]);
});

const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

/** What `promise` resolved with so far. */
function watch<T>(promise: Promise<T>): { value: T | undefined } {
  const seen: { value: T | undefined } = { value: undefined };
  void promise.then((value) => {
    seen.value = value;
  });
  return seen;
}

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
}

function deferred<T>(): Deferred<T> {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((yes) => {
    resolve = yes;
  });
  return { promise, resolve };
}

const never = <T>(): Promise<T> => new Promise<T>(() => undefined);

// --- exchangeTicket ---------------------------------------------------------------------------

describe('exchangeTicket', () => {
  const TICKET_HEX = '0abcde01';
  const TOKEN = 'aaa.bbb.ccc';
  const GOOD = { id_token: TOKEN, expires_in: 3600 };

  function response(status: number, body: string, headers: Record<string, string> = {}) {
    const text = vi.fn(async (): Promise<string> => body);
    const answer: ExchangeResponse = { status, headers: new Headers(headers), text };
    return { answer, text };
  }

  function ask(fetch: ExchangeDeps['fetch']): Promise<ExchangeOutcome> {
    const deps: ExchangeDeps = { issuer: 'http://localhost:4455', clientId: 'mr-shell', fetch };
    return exchangeTicket(deps, TICKET_HEX);
  }

  const answered = (status: number, body: string, headers?: Record<string, string>) =>
    ask(async () => response(status, body, headers).answer);

  it('[acs-12.1] posts the ticket as a form to the token endpoint, following no redirect', async () => {
    const fetch = vi.fn<ExchangeDeps['fetch']>(
      async () => response(200, JSON.stringify(GOOD)).answer,
    );
    const clientId = 'mr shell&x=1';
    await exchangeTicket({ issuer: 'http://localhost:4455', clientId, fetch }, TICKET_HEX);
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe('http://localhost:4455/token');
    expect(init.method).toBe('POST');
    expect(init.redirect).toBe('error');
    expect(new Headers({ ...init.headers }).get('content-type')).toBe(
      'application/x-www-form-urlencoded',
    );
    expect([...new URLSearchParams(init.body)].sort()).toEqual([
      ['client_id', clientId],
      ['grant_type', 'urn:monster-realm:steam-ticket'],
      ['steam_ticket', TICKET_HEX],
    ]);
  });

  it.each([
    { seconds: 600, ms: 600_000 },
    { seconds: 86_400, ms: 86_400_000 },
  ])('[acs-12.1] answers the token with its life of $seconds s', async ({ seconds, ms }) => {
    expect(await answered(200, JSON.stringify({ ...GOOD, expires_in: seconds }))).toEqual({
      kind: 'token',
      token: TOKEN,
      expiresInMs: ms,
    });
  });

  it.each([
    { label: 'no JSON', body: 'aaa.bbb.ccc' },
    { label: 'an empty body', body: '' },
    { label: 'null', body: 'null' },
    { label: 'a list holding the answer', body: JSON.stringify([GOOD]) },
    { label: 'no id_token', body: '{"expires_in":3600}' },
    { label: 'a numeric id_token', body: JSON.stringify({ ...GOOD, id_token: 7 }) },
    { label: 'a token of two parts', body: JSON.stringify({ ...GOOD, id_token: 'aaa.bbb' }) },
    { label: 'a token of four parts', body: JSON.stringify({ ...GOOD, id_token: 'a.b.c.d' }) },
    { label: 'a token with an empty part', body: JSON.stringify({ ...GOOD, id_token: 'a..c' }) },
    { label: 'a padded token', body: JSON.stringify({ ...GOOD, id_token: 'a.b.cc=' }) },
    { label: 'a token and a newline', body: JSON.stringify({ ...GOOD, id_token: `${TOKEN}\n` }) },
    { label: 'no life', body: JSON.stringify({ id_token: TOKEN }) },
    { label: 'a life as text', body: JSON.stringify({ ...GOOD, expires_in: '3600' }) },
    { label: 'a life of 599 s', body: JSON.stringify({ ...GOOD, expires_in: 599 }) },
    { label: 'a life of 86 401 s', body: JSON.stringify({ ...GOOD, expires_in: 86_401 }) },
    { label: 'a life in part seconds', body: JSON.stringify({ ...GOOD, expires_in: 3600.5 }) },
  ])('[acs-12.2] takes $label at 200 for no usable answer', async ({ body }) => {
    expect(await answered(200, body)).toEqual({ kind: 'unavailable', status: 200 });
  });

  it('[acs-12.2] takes a token of 8192 characters and none longer', async () => {
    const longest = `${'a'.repeat(8188)}.b.c`;
    expect(longest).toHaveLength(8192);
    expect(await answered(200, JSON.stringify({ ...GOOD, id_token: longest }))).toMatchObject({
      kind: 'token',
      token: longest,
    });
    expect(await answered(200, JSON.stringify({ ...GOOD, id_token: `a${longest}` }))).toEqual({
      kind: 'unavailable',
      status: 200,
    });
  });

  it('[acs-12.2] takes a body of 16 384 characters and none longer', async () => {
    const body = JSON.stringify(GOOD);
    expect(await answered(200, body.padEnd(16_384))).toMatchObject({ kind: 'token' });
    expect(await answered(200, body.padEnd(16_385))).toEqual({ kind: 'unavailable', status: 200 });
  });

  it('[acs-12.2] answers refused for a 400 naming invalid_grant', async () => {
    const body = JSON.stringify({ error: 'invalid_grant', error_description: 'x' });
    expect(await answered(400, body)).toEqual({ kind: 'refused' });
  });

  it.each([
    { label: 'another error', body: '{"error":"invalid_request"}' },
    { label: 'no error', body: '{}' },
    { label: 'the error in a list', body: '{"error":["invalid_grant"]}' },
    { label: 'the error alone', body: '"invalid_grant"' },
    { label: 'null', body: 'null' },
    { label: 'no JSON', body: '<p>invalid_grant</p>' },
  ])('[acs-12.2] a 400 with $label refuses nobody', async ({ body }) => {
    expect(await answered(400, body)).toEqual({ kind: 'unavailable', status: 400 });
  });

  it.each([
    { header: '1', ms: 1_000 },
    { header: '3600', ms: 3_600_000 },
  ])('[acs-12.2] a 429 passes on a Retry-After of $header s', async ({ header, ms }) => {
    expect(await answered(429, '', { 'Retry-After': header })).toEqual({
      kind: 'unavailable',
      status: 429,
      retryAfterMs: ms,
    });
  });

  it.each([
    '0',
    '3601',
    '-5',
    '1.5',
    '1e2',
    '0x10',
    'soon',
    'Wed, 21 Oct 2026 07:28:00 GMT',
    undefined,
  ])('[acs-12.2] a 429 with the Retry-After %j names no wait', async (header) => {
    const headers: Record<string, string> = header === undefined ? {} : { 'Retry-After': header };
    expect(await answered(429, '', headers)).toEqual({ kind: 'unavailable', status: 429 });
  });

  it.each([
    201, 401, 403, 404, 500, 503,
  ])('[acs-12.2] answers unavailable for a %i and does not read its body', async (status) => {
    const { answer, text } = response(status, JSON.stringify(GOOD), { 'Retry-After': '5' });
    expect(await ask(async () => answer)).toEqual({ kind: 'unavailable', status });
    expect(text).not.toHaveBeenCalled();
  });

  it.each([
    { label: 'rejects', fetch: () => Promise.reject(new Error('offline (test)')) },
    {
      label: 'throws',
      fetch: (): Promise<ExchangeResponse> => {
        throw new Error('bad address (test)');
      },
    },
  ])('[acs-12.2] answers unavailable when the request $label', async ({ fetch }) => {
    expect(await ask(fetch)).toEqual({ kind: 'unavailable' });
  });

  it('[acs-12.2] answers unavailable when the body cannot be read', async () => {
    const { answer, text } = response(200, '');
    text.mockRejectedValue(new Error('cut off (test)'));
    expect(await ask(async () => answer)).toMatchObject({ kind: 'unavailable' });
  });

  it.each([
    { label: 'the request', stuck: (): Promise<ExchangeResponse> => never() },
    {
      label: 'the body',
      stuck: async (): Promise<ExchangeResponse> => ({
        ...response(200, '').answer,
        text: () => never(),
      }),
    },
  ])('[acs-12.2] gives up on $label after 15 s and aborts it', async ({ stuck }) => {
    const fetch = vi.fn<ExchangeDeps['fetch']>(stuck);
    const seen = watch(ask(fetch));
    await pass(14_999);
    const signal = fetch.mock.calls[0]![1].signal;
    expect(signal.aborted).toBe(false);
    expect(seen.value).toBeUndefined();
    await pass(1);
    expect(signal.aborted).toBe(true);
    expect(seen.value).toEqual({ kind: 'unavailable' });
  });

  it('[acs-12.1] aborts nothing once it has an outcome', async () => {
    const fetch = vi.fn<ExchangeDeps['fetch']>(
      async () => response(200, JSON.stringify(GOOD)).answer,
    );
    await ask(fetch);
    await pass(60_000);
    expect(fetch.mock.calls[0]![1].signal.aborted).toBe(false);
  });
});

// --- createAccountSession ---------------------------------------------------------------------

const tokenNamed = (n: number): string => `aaa${n}.bbb.ccc`;
const issued = (n: number, expiresInMs = HOUR_MS): ExchangeOutcome => ({
  kind: 'token',
  token: tokenNamed(n),
  expiresInMs,
});
const held = (n: number) => ({ kind: 'token', token: tokenNamed(n) });
const REFUSED: ExchangeOutcome = { kind: 'refused' };
const UNAVAILABLE: ExchangeOutcome = { kind: 'unavailable', status: 503 };

/** A Steam ticket whose hex is `hexOf(n)`. */
function ticketNumber(n: number) {
  const cancel = vi.fn((): void => undefined);
  const ticket: SteamTicket = { getBytes: () => new Uint8Array([0x0a, 0xbc, 0xde, n]), cancel };
  return { ticket, cancel };
}
const hexOf = (n: number): string => `0abcde0${n}`;

/** A session whose exchanges answer `outcomes` in turn, the last one again and again, and whose
 *  Steam gives tickets 1, 2, 3, … */
function rig(...outcomes: readonly (ExchangeOutcome | Promise<ExchangeOutcome>)[]) {
  const clock = { skew: 0 };
  const cancels: (() => void)[] = [];
  const lines: string[] = [];
  let next = 0;
  const steam = vi.fn(async (): Promise<SteamTicket | undefined> => {
    const { ticket, cancel } = ticketNumber(cancels.length + 1);
    cancels.push(cancel);
    return ticket;
  });
  const exchange = vi.fn(async (_hex: string): Promise<ExchangeOutcome> => {
    const outcome = outcomes[Math.min(next, outcomes.length - 1)];
    next += 1;
    if (outcome === undefined) throw new Error('no exchange was expected (test)');
    return outcome;
  });
  const session = createAccountSession({
    steamTicket: steam,
    exchange,
    now: () => Date.now() + clock.skew,
    log: (line) => {
      lines.push(line);
      logged.push(line);
    },
  });
  return {
    session,
    steam,
    exchange,
    cancels,
    lines,
    clock,
    steamCalls: () => steam.mock.calls.length,
    exchanges: () => exchange.mock.calls.length,
  };
}

describe('account session: signing in', () => {
  it('[acs-12.1] exchanges the lower-case hex of the ticket and answers the token alone', async () => {
    const r = rig(issued(1));
    r.steam.mockResolvedValueOnce({
      getBytes: () => new Uint8Array([0x00, 0x0a, 0xbc, 0xde, 0xff]),
      cancel: () => undefined,
    });
    expect(await r.session.token()).toStrictEqual(held(1));
    expect(r.exchange.mock.calls).toEqual([['000abcdeff']]);
  });

  it('[acs-12.1] cancels the ticket once the exchange has settled, and not before', async () => {
    const answer = deferred<ExchangeOutcome>();
    const r = rig(answer.promise);
    const call = r.session.token();
    await pass(1_000);
    expect(r.exchanges()).toBe(1);
    expect(r.cancels[0]).not.toHaveBeenCalled();
    answer.resolve(issued(1));
    await call;
    await pass(0);
    expect(r.cancels[0]).toHaveBeenCalledTimes(1);
  });

  it.each([
    { label: 'refused', outcome: () => REFUSED },
    { label: 'unavailable', outcome: () => UNAVAILABLE },
    {
      label: 'a rejection',
      outcome: (): Promise<ExchangeOutcome> => Promise.reject(new Error('lost (test)')),
    },
  ])('[acs-12.2] cancels the ticket exactly once after $label', async ({ outcome }) => {
    const r = rig();
    r.exchange.mockImplementation(async () => outcome());
    await r.session.token();
    await pass(0);
    expect(r.cancels).toHaveLength(1);
    expect(r.cancels[0]).toHaveBeenCalledTimes(1);
  });

  it('[acs-12.2] answers unavailable, and holds it, when the exchange rejects', async () => {
    const r = rig();
    r.exchange.mockRejectedValue(new Error('lost (test)'));
    expect(await r.session.token()).toEqual({ kind: 'unavailable' });
    expect(await r.session.token()).toEqual({ kind: 'unavailable' });
    expect(r.exchanges()).toBe(1);
  });

  it.each([
    { label: 'gives no ticket', steam: async (): Promise<undefined> => undefined },
    {
      label: 'fails',
      steam: (): Promise<undefined> => Promise.reject(new Error('no steam (test)')),
    },
  ])('[acs-12.2] says Steam is not running when it $label, and asks it again at once', async ({
    steam,
  }) => {
    const r = rig(issued(1));
    r.steam.mockImplementationOnce(steam);
    expect(await r.session.token()).toEqual({ kind: 'steam-not-running' });
    expect(r.exchanges()).toBe(0);
    expect(await r.session.token()).toEqual(held(1));
    expect(r.steamCalls()).toBe(2);
  });

  it('[acs-12.1] signs in once for calls made together and answers them alike', async () => {
    const steam = deferred<SteamTicket | undefined>();
    const answer = deferred<ExchangeOutcome>();
    const r = rig(answer.promise);
    r.steam.mockReturnValueOnce(steam.promise);
    const first = r.session.token();
    const second = r.session.token();
    steam.resolve(ticketNumber(1).ticket);
    await pass(0);
    const third = r.session.token();
    answer.resolve(issued(1));
    expect(await Promise.all([first, second, third])).toEqual([held(1), held(1), held(1)]);
    expect([r.steamCalls(), r.exchanges()]).toEqual([1, 1]);
  });
});

describe('account session: the held token', () => {
  /** A session holding token 1, which has `left` ms to live and no renewal armed. */
  async function holding(left: number, ...later: readonly ExchangeOutcome[]) {
    const r = rig(issued(1), ...later);
    await r.session.token();
    r.session.release();
    await pass(HOUR_MS - left);
    expect(r.steamCalls()).toBe(1);
    return r;
  }

  it('[acs-12.1] answers a token with more than 300 s left without asking anyone', async () => {
    const r = await holding(300_001, issued(2));
    expect(await r.session.token()).toEqual(held(1));
    expect([r.steamCalls(), r.exchanges()]).toEqual([1, 1]);
  });

  it('[acs-12.1] replaces a token with 300 s left', async () => {
    const r = await holding(300_000, issued(2));
    expect(await r.session.token()).toEqual(held(2));
    expect(await r.session.token()).toEqual(held(2));
    expect(r.exchange.mock.calls).toEqual([[hexOf(1)], [hexOf(2)]]);
  });

  it.each([
    { label: 'refused', outcome: REFUSED },
    { label: 'unavailable', outcome: UNAVAILABLE },
  ])('[acs-12.2] keeps answering a live token when its renewal is $label', async ({ outcome }) => {
    const r = await holding(200_000, outcome);
    expect(await r.session.token()).toEqual(held(1));
    expect(r.exchanges()).toBe(2);
    expect(await r.session.token()).toEqual(held(1));
    expect(r.exchanges()).toBe(2);
  });

  it('[acs-12.2] keeps answering a live token when a renewal gets no answer in 25 s', async () => {
    const r = await holding(200_000);
    r.exchange.mockImplementation(() => never());
    const seen = watch(r.session.token());
    await pass(25_000);
    expect(seen.value).toEqual(held(1));
  });

  it('[acs-12.2] answers a token with more than 30 s left though Steam is gone', async () => {
    const r = await holding(30_001);
    r.steam.mockResolvedValue(undefined);
    expect(await r.session.token()).toEqual(held(1));
  });

  it('[acs-12.2] answers no token that has 30 s left', async () => {
    const r = await holding(30_000);
    r.steam.mockResolvedValue(undefined);
    expect(await r.session.token()).toEqual({ kind: 'steam-not-running' });
  });
});

describe('account session: holds', () => {
  /** With no token held: a failure just answered is held for exactly `ms`, then asked again. */
  async function expectHeldFor(r: ReturnType<typeof rig>, ms: number): Promise<void> {
    const asked = [r.steamCalls(), r.exchanges()];
    await pass(ms - 1);
    await r.session.token();
    expect([r.steamCalls(), r.exchanges()], `held for ${ms} ms`).toEqual(asked);
    await pass(1);
    await r.session.token();
    expect(r.exchanges(), `asked again after ${ms} ms`).toBe(asked[1]! + 1);
  }

  it('[acs-12.2] answers a refusal for 150 s, then asks again', async () => {
    const r = rig(REFUSED, issued(1));
    expect(await r.session.token()).toStrictEqual({ kind: 'refused' });
    await pass(149_999);
    expect(await r.session.token()).toStrictEqual({ kind: 'refused' });
    expect([r.steamCalls(), r.exchanges()]).toEqual([1, 1]);
    await pass(1);
    expect(await r.session.token()).toEqual(held(1));
  });

  it('[acs-12.2] answers an unavailable service for 1 s, naming no status', async () => {
    const r = rig(UNAVAILABLE, issued(1));
    expect(await r.session.token()).toStrictEqual({ kind: 'unavailable' });
    await pass(999);
    expect(await r.session.token()).toStrictEqual({ kind: 'unavailable' });
    expect([r.steamCalls(), r.exchanges()]).toEqual([1, 1]);
    await pass(1);
    expect(await r.session.token()).toEqual(held(1));
  });

  it('[acs-12.2] doubles the wait while the service stays unavailable, up to 300 s', async () => {
    const r = rig(UNAVAILABLE);
    await r.session.token();
    for (const ms of [
      1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 64_000, 128_000, 256_000, 300_000, 300_000,
    ]) {
      await expectHeldFor(r, ms);
    }
  });

  it('[acs-12.2] waits as long as the service asked', async () => {
    const r = rig({ kind: 'unavailable', status: 429, retryAfterMs: 7_000 }, UNAVAILABLE);
    await r.session.token();
    await expectHeldFor(r, 7_000);
  });

  it('[acs-12.2] a refusal ends the run of doubled waits', async () => {
    const r = rig(UNAVAILABLE, UNAVAILABLE, REFUSED, UNAVAILABLE);
    await r.session.token();
    for (const ms of [1_000, 2_000, 150_000, 1_000]) await expectHeldFor(r, ms);
  });

  it('[acs-12.2] a token ends the run of doubled waits', async () => {
    const r = rig(UNAVAILABLE, UNAVAILABLE, issued(1), UNAVAILABLE);
    await r.session.token();
    for (const ms of [1_000, 2_000]) await expectHeldFor(r, ms);
    r.session.release();
    await pass(HOUR_MS);
    expect(await r.session.token()).toEqual({ kind: 'unavailable' });
    await expectHeldFor(r, 1_000);
  });

  it('[acs-12.2] a clock set back before the hold began ends the hold', async () => {
    const r = rig(REFUSED, issued(1));
    await r.session.token();
    r.clock.skew = -1;
    expect(await r.session.token()).toEqual(held(1));
  });
});

describe('account session: the 25 s limit', () => {
  it.each([
    {
      label: 'Steam',
      stick: (r: ReturnType<typeof rig>) => r.steam.mockImplementationOnce(() => never()),
    },
    {
      label: 'the exchange',
      stick: (r: ReturnType<typeof rig>) => r.exchange.mockImplementationOnce(() => never()),
    },
  ])('[acs-12.2] gives up on $label after 25 s, holds that for 1 s, then signs in', async ({
    stick,
  }) => {
    const r = rig(issued(1));
    stick(r);
    const seen = watch(r.session.token());
    await pass(24_999);
    expect(seen.value).toBeUndefined();
    await pass(1);
    expect(seen.value).toEqual({ kind: 'unavailable' });
    await pass(999);
    expect(await r.session.token()).toEqual({ kind: 'unavailable' });
    expect(r.steamCalls()).toBe(1);
    await pass(1);
    expect(await r.session.token()).toEqual(held(1));
    expect(r.steamCalls()).toBe(2);
  });

  it('[acs-12.2] counts a sign-in that ran out of time in the run of doubled waits', async () => {
    const r = rig(UNAVAILABLE);
    r.steam.mockImplementationOnce(() => never());
    const first = r.session.token();
    await pass(25_000);
    await first;
    await pass(1_000);
    await r.session.token();
    expect(r.exchanges()).toBe(1);
    await pass(1_999);
    await r.session.token();
    expect(r.exchanges()).toBe(1);
    await pass(1);
    await r.session.token();
    expect(r.exchanges()).toBe(2);
  });

  it('[acs-12.2] cancels a ticket that comes too late and never exchanges it', async () => {
    const late = deferred<SteamTicket | undefined>();
    const { ticket, cancel } = ticketNumber(9);
    const r = rig(issued(1));
    r.steam.mockReturnValueOnce(late.promise);
    const first = r.session.token();
    await pass(26_000);
    expect(await first).toEqual({ kind: 'unavailable' });
    late.resolve(ticket);
    await pass(0);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(r.exchanges()).toBe(0);
    expect(await r.session.token()).toEqual(held(1));
    expect(r.exchange.mock.calls).toEqual([[hexOf(1)]]);
  });
});

describe('account session: renewal', () => {
  const LEAD_MS = 300_000;

  /** A session whose token 1 has just reached 300 s of life left, renewed by itself. */
  async function atLead(...outcomes: readonly (ExchangeOutcome | Promise<ExchangeOutcome>)[]) {
    const r = rig(issued(1), ...outcomes);
    await r.session.token();
    await pass(HOUR_MS - LEAD_MS);
    expect(r.steamCalls()).toBe(2);
    return r;
  }

  it('[acs-12.3] exchanges a fresh ticket by itself 300 s before the token expires', async () => {
    const r = rig(issued(1), issued(2));
    await r.session.token();
    await pass(HOUR_MS - 300_001);
    expect(r.steamCalls()).toBe(1);
    await pass(1);
    expect(r.exchange.mock.calls).toEqual([[hexOf(1)], [hexOf(2)]]);
    expect(await r.session.token()).toEqual(held(2));
    expect(r.steamCalls()).toBe(2);
  });

  it('[acs-12.3] renews the renewed token before that one expires', async () => {
    const r = await atLead(issued(2, 2 * HOUR_MS), issued(3));
    await pass(2 * HOUR_MS - 300_001);
    expect(r.steamCalls()).toBe(2);
    await pass(1);
    expect(r.steamCalls()).toBe(3);
    expect(await r.session.token()).toEqual(held(3));
  });

  it('[acs-12.3] counts the life of a token from when its exchange settled', async () => {
    const answer = deferred<ExchangeOutcome>();
    const r = rig(answer.promise, issued(2));
    const call = r.session.token();
    await pass(10_000);
    answer.resolve(issued(1));
    await call;
    await pass(HOUR_MS - 300_001);
    expect(r.steamCalls()).toBe(1);
    await pass(1);
    expect(r.steamCalls()).toBe(2);
  });

  it('[acs-12.3] arms one timer however often the token is asked for', async () => {
    const r = rig(issued(1));
    for (let i = 0; i < 4; i += 1) await r.session.token();
    await pass(25_000);
    await r.session.token();
    expect(vi.getTimerCount()).toBe(1);
  });

  it('[acs-12.3] a call during a renewal joins it and answers the new token', async () => {
    const answer = deferred<ExchangeOutcome>();
    const r = await atLead(answer.promise);
    const call = r.session.token();
    answer.resolve(issued(2));
    expect(await call).toEqual(held(2));
    expect([r.steamCalls(), r.exchanges()]).toEqual([2, 2]);
  });

  it('[acs-12.3] after an unavailable renewal keeps the token and tries again in 1 s', async () => {
    const r = await atLead(UNAVAILABLE, issued(2));
    expect(await r.session.token()).toEqual(held(1));
    await pass(999);
    expect(r.exchanges()).toBe(2);
    await pass(1);
    expect(r.exchanges()).toBe(3);
    expect(await r.session.token()).toEqual(held(2));
  });

  it('[acs-12.3] arms the next renewal after one that succeeded at its second try', async () => {
    const r = await atLead(UNAVAILABLE, issued(2), issued(3));
    await pass(1_000);
    expect(r.exchanges()).toBe(3);
    await pass(HOUR_MS - 300_001);
    expect(r.exchanges()).toBe(3);
    await pass(1);
    expect(r.exchanges()).toBe(4);
  });

  it('[acs-12.3] after a refused renewal tries again in 150 s, and stops once the token is dead', async () => {
    const r = await atLead(REFUSED);
    await pass(149_999);
    expect(r.exchanges()).toBe(2);
    await pass(1);
    expect(r.exchanges()).toBe(3);
    expect(await r.session.token()).toEqual(held(1));
    await pass(HOUR_MS);
    expect(r.exchanges()).toBe(3);
  });

  it('[acs-12.3] asks an absent Steam again 10 s later and renews once it is back', async () => {
    const r = rig(issued(1), issued(2));
    await r.session.token();
    r.steam.mockResolvedValueOnce(undefined);
    await pass(HOUR_MS - LEAD_MS + 9_999);
    expect(r.steamCalls()).toBe(2);
    await pass(1);
    expect(r.steamCalls()).toBe(3);
    expect(await r.session.token()).toEqual(held(2));
  });

  // Tries come at 300 s left and every 10 s after; the last with more than 30 s left is at 40 s.
  it('[acs-12.3] stops asking an absent Steam once the token is dead', async () => {
    const r = rig(issued(1));
    await r.session.token();
    r.steam.mockResolvedValue(undefined);
    await pass(2 * HOUR_MS);
    expect(r.steamCalls()).toBe(1 + 1 + 26);
  });

  it('[acs-12.3] renews nothing after release', async () => {
    const r = rig(issued(1));
    await r.session.token();
    r.session.release();
    await pass(2 * HOUR_MS);
    expect(r.steamCalls()).toBe(1);
  });

  it('[acs-12.3] release ends the tries after a failed renewal', async () => {
    const r = await atLead(UNAVAILABLE);
    r.session.release();
    await pass(LEAD_MS);
    expect(r.steamCalls()).toBe(2);
  });

  it('[acs-12.3] a sign-in in flight at release arms no renewal', async () => {
    const answer = deferred<ExchangeOutcome>();
    const r = rig(answer.promise);
    const call = r.session.token();
    await pass(0);
    r.session.release();
    answer.resolve(issued(1));
    expect(await call).toEqual(held(1));
    await pass(2 * HOUR_MS);
    expect(r.steamCalls()).toBe(1);
  });

  it('[acs-12.3] a sign-in in flight at release leaves its token held', async () => {
    const answer = deferred<ExchangeOutcome>();
    const r = rig(answer.promise);
    const call = r.session.token();
    await pass(0);
    r.session.release();
    answer.resolve(issued(1));
    await call;
    expect(await r.session.token()).toEqual(held(1));
    expect(r.steamCalls()).toBe(1);
  });

  it.each([
    { label: 'fails', outcome: UNAVAILABLE },
    { label: 'succeeds', outcome: issued(2) },
  ])('[acs-12.3] a renewal in flight at release that $label starts no other', async ({
    outcome,
  }) => {
    const answer = deferred<ExchangeOutcome>();
    const r = await atLead(answer.promise);
    r.session.release();
    answer.resolve(outcome);
    await pass(2 * HOUR_MS);
    expect(r.steamCalls()).toBe(2);
  });

  it('[acs-12.3] the next call after release arms the renewal of the held token', async () => {
    const r = rig(issued(1), issued(2));
    await r.session.token();
    r.session.release();
    await pass(1_000);
    expect(await r.session.token()).toEqual(held(1));
    await pass(HOUR_MS - 1_000 - 300_001);
    expect(r.steamCalls()).toBe(1);
    await pass(1);
    expect(r.steamCalls()).toBe(2);
  });

  it('[acs-12.3] a call after release that joins the sign-in in flight arms its renewal', async () => {
    const answer = deferred<ExchangeOutcome>();
    const r = rig(answer.promise, issued(2));
    const first = r.session.token();
    await pass(0);
    r.session.release();
    const second = r.session.token();
    answer.resolve(issued(1));
    expect(await Promise.all([first, second])).toEqual([held(1), held(1)]);
    await pass(HOUR_MS - LEAD_MS);
    expect(r.steamCalls()).toBe(2);
  });
});

describe('account session: the log', () => {
  it.each([
    { label: 'refused', outcome: REFUSED, parts: ['refused'] },
    { label: 'unavailable with its status', outcome: UNAVAILABLE, parts: ['unavailable', '503'] },
    {
      label: 'unavailable without one',
      outcome: { kind: 'unavailable' } satisfies ExchangeOutcome,
      parts: ['unavailable'],
    },
  ])('[acs-12.2] logs one line for an exchange that was $label', async ({ outcome, parts }) => {
    const r = rig(outcome);
    await r.session.token();
    await r.session.token();
    expect(r.lines).toHaveLength(1);
    for (const part of parts) expect(r.lines[0]).toContain(part);
  });

  it('[acs-12.2] logs one line per failed exchange', async () => {
    const r = rig(UNAVAILABLE, REFUSED);
    await r.session.token();
    await pass(1_000);
    await r.session.token();
    expect(r.lines).toEqual([
      expect.stringContaining('unavailable'),
      expect.stringContaining('refused'),
    ]);
  });

  it('[acs-12.2] keeps the ticket and the token of a failure out of the log', async () => {
    const r = rig();
    r.exchange.mockImplementation(async (hex) => {
      throw new Error(`could not exchange ${hex} for ${tokenNamed(1)} (test)`);
    });
    await r.session.token();
    expect(r.lines).toHaveLength(1);
    expect(r.lines[0]).not.toContain(hexOf(1));
    expect(r.lines[0]).not.toContain(tokenNamed(1));
  });

  it('[acs-12.1] logs nothing for a token or for an absent Steam', async () => {
    const r = rig(issued(1));
    r.steam.mockResolvedValueOnce(undefined);
    expect(await r.session.token()).toEqual({ kind: 'steam-not-running' });
    expect(await r.session.token()).toEqual(held(1));
    expect(r.lines).toEqual([]);
  });
});
