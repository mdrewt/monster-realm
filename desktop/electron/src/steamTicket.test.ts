// The exchange of a Steam ticket for an account token, and the session that holds the token: who
// is asked and when, what is answered while a failure is held, and the renewal before expiry.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AccountTokenResult } from '../../launcher/src/bridge';
import type { SteamTicket } from './steam';
import {
  boundedFetch,
  createAccountSession,
  type ExchangeDeps,
  type ExchangeOutcome,
  type ExchangeResponse,
  exchangeTicket,
  keepSignedIn,
  requestWorldTicket,
  type WorldTicketOutcome,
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

const utf8 = (text: string) => new TextEncoder().encode(text);

/** A response body whose pull `n` gives `chunk(n)` and whose end is `undefined`; a throw is a read
 *  error. It buffers nothing ahead, so each pull is one read. */
function source(chunk: (n: number) => Uint8Array | undefined) {
  const pulled = vi.fn();
  const cancel = vi.fn(async (): Promise<void> => undefined);
  const body = new ReadableStream<Uint8Array>(
    {
      pull: (controller: ReadableStreamDefaultController<Uint8Array>) => {
        const next = chunk(pulled.mock.calls.length);
        pulled();
        if (next === undefined) controller.close();
        else controller.enqueue(next);
      },
      cancel,
    },
    { highWaterMark: 0 },
  );
  return { body, pulled, cancel };
}
const chunks = (...list: readonly Uint8Array[]) => source((n) => list[n]);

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

  it('[acs-12.1] takes a token through boundedFetch', async () => {
    const { body } = chunks(utf8(JSON.stringify(GOOD)));
    expect(await ask(boundedFetch(async () => new Response(body, { status: 200 })))).toEqual({
      kind: 'token',
      token: TOKEN,
      expiresInMs: HOUR_MS,
    });
  });

  it('[acs-12.2] takes a body of 16 385 bytes through boundedFetch for no usable answer', async () => {
    const { body, cancel } = chunks(utf8(JSON.stringify(GOOD).padEnd(16_385)));
    expect(await ask(boundedFetch(async () => new Response(body, { status: 200 })))).toEqual({
      kind: 'unavailable',
      status: 200,
    });
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it.each<{ status: number; headers: Record<string, string>; outcome: ExchangeOutcome }>([
    { status: 302, headers: {}, outcome: { kind: 'unavailable', status: 302 } },
    { status: 500, headers: {}, outcome: { kind: 'unavailable', status: 500 } },
    { status: 503, headers: {}, outcome: { kind: 'unavailable', status: 503 } },
    { status: 429, headers: {}, outcome: { kind: 'unavailable', status: 429 } },
    {
      status: 429,
      headers: { 'Retry-After': '7' },
      outcome: { kind: 'unavailable', status: 429, retryAfterMs: 7_000 },
    },
  ])('[acs-12.2] cancels the body of a $status with the headers $headers unread', async ({
    status,
    headers,
    outcome,
  }) => {
    const { body, pulled, cancel } = chunks(utf8(JSON.stringify(GOOD)));
    const fetch = boundedFetch(async () => new Response(body, { status, headers }));
    expect(await ask(fetch)).toEqual(outcome);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(pulled).not.toHaveBeenCalled();
  });
});

// --- boundedFetch -----------------------------------------------------------------------------

describe('boundedFetch', () => {
  const URL_ASKED = 'http://localhost:4455/token';
  const INIT: Parameters<ExchangeDeps['fetch']>[1] = {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain' },
    body: 'x=1',
    redirect: 'error',
    signal: new AbortController().signal,
  };
  const EURO = String.fromCodePoint(0x20ac);

  const answerWith = (body: ReadableStream<Uint8Array> | null): Promise<ExchangeResponse> =>
    boundedFetch(async () => new Response(body, { status: 200 }))(URL_ASKED, INIT);

  it('[acs-12.1] passes the request on as it is and answers the status and headers', async () => {
    const fetch = vi.fn<Parameters<typeof boundedFetch>[0]>(
      async () => new Response(null, { status: 429, headers: { 'Retry-After': '7' } }),
    );
    const answer = await boundedFetch(fetch)(URL_ASKED, INIT);
    expect(fetch.mock.calls).toEqual([[URL_ASKED, INIT]]);
    expect(fetch.mock.calls[0]![1].signal).toBe(INIT.signal);
    expect(answer.status).toBe(429);
    expect(answer.headers.get('retry-after')).toBe('7');
  });

  it.each([
    { label: 'no body', list: undefined, text: '' },
    { label: 'a body in two chunks', list: [utf8('ab'), utf8('cd')], text: 'abcd' },
    {
      label: 'a character split across two chunks',
      list: [utf8(`a${EURO}b`).slice(0, 2), utf8(`a${EURO}b`).slice(2)],
      text: `a${EURO}b`,
    },
    {
      label: 'exactly 16 384 bytes',
      list: [utf8('a'.repeat(16_000)), utf8('b'.repeat(384))],
      text: 'a'.repeat(16_000) + 'b'.repeat(384),
    },
  ])('[acs-12.1] reads the whole text of $label', async ({ list, text }) => {
    const answer = await answerWith(list === undefined ? null : chunks(...list).body);
    expect(await answer.text()).toBe(text);
  });

  it('[acs-12.2] counts the limit in bytes, not characters', async () => {
    const { body, cancel } = chunks(utf8(EURO.repeat(5_462)));
    const answer = await answerWith(body);
    await expect(answer.text()).rejects.toThrow();
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it('[acs-12.2] stops reading a body that goes on for ever, and cancels it', async () => {
    const { body, pulled, cancel } = source(() => new Uint8Array(4_096).fill(97));
    const answer = await answerWith(body);
    await expect(answer.text()).rejects.toThrow();
    await pass(1_000);
    expect(pulled.mock.calls.length).toBeLessThanOrEqual(6);
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it('[acs-12.2] rejects when the body breaks off', async () => {
    const { body } = source((n) => {
      if (n === 1) throw new Error('cut off (test)');
      return utf8('{');
    });
    const answer = await answerWith(body);
    await expect(answer.text()).rejects.toThrow('cut off (test)');
  });

  it('[acs-12.2] reads nothing before the text is asked for', async () => {
    const { body, pulled } = chunks(utf8('ab'));
    const answer = await answerWith(body);
    await pass(1_000);
    expect(pulled).not.toHaveBeenCalled();
    expect(await answer.text()).toBe('ab');
  });

  it('[acs-12.2] discard cancels the body unread, and a cancel that fails harms nothing', async () => {
    const { body, pulled, cancel } = chunks(utf8('ab'));
    cancel.mockRejectedValue(new Error('no cancel (test)'));
    const answer = await answerWith(body);
    expect(() => answer.discard?.()).not.toThrow();
    await pass(0);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(pulled).not.toHaveBeenCalled();
  });

  it('[acs-12.2] discard does nothing for an answer with no body', async () => {
    const answer = await answerWith(null);
    expect(answer.discard).toBeTypeOf('function');
    expect(() => answer.discard?.()).not.toThrow();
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
/** Nothing answered at all. */
const UNREACHED: ExchangeOutcome = { kind: 'unavailable' };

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

  it('[acs-12.2] doubles the wait while nothing answers, up to 30 s', async () => {
    const r = rig(UNREACHED);
    await r.session.token();
    for (const ms of [1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000]) {
      await expectHeldFor(r, ms);
    }
  });

  it('[acs-12.2] waits as long as it was asked to, though no status came', async () => {
    const r = rig({ kind: 'unavailable', retryAfterMs: 90_000 });
    await r.session.token();
    await expectHeldFor(r, 90_000);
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

  it('[acs-12.2] holds a run of sign-ins that ran out of time for at most 30 s', async () => {
    const r = rig();
    r.exchange.mockImplementation(() => never());
    let signIns = 0;
    for (const ms of [1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000]) {
      const seen = watch(r.session.token());
      await pass(25_000);
      signIns += 1;
      expect(seen.value).toEqual({ kind: 'unavailable' });
      await pass(ms - 1);
      expect(await r.session.token()).toEqual({ kind: 'unavailable' });
      expect(r.exchanges(), `held for ${ms} ms`).toBe(signIns);
      await pass(1);
    }
  });

  /** A sign-in given up at 25 s whose ticket came at 19 s and whose exchange answers `outcome` at
   *  33 s. Every later exchange issues token 1. */
  async function lateAnswer(outcome: ExchangeOutcome) {
    const ticketCame = deferred<SteamTicket | undefined>();
    const answer = deferred<ExchangeOutcome>();
    const { ticket, cancel } = ticketNumber(9);
    const r = rig(issued(1));
    r.steam.mockReturnValueOnce(ticketCame.promise);
    r.exchange.mockReturnValueOnce(answer.promise);
    const seen = watch(r.session.token());
    await pass(19_000);
    ticketCame.resolve(ticket);
    await pass(5_999);
    expect(seen.value, 'before 25 s').toBeUndefined();
    await pass(1);
    expect(seen.value, 'at 25 s').toEqual({ kind: 'unavailable' });
    await pass(8_000);
    answer.resolve(outcome);
    await pass(0);
    expect(r.exchange.mock.calls).toEqual([[hexOf(9)]]);
    return { r, cancel };
  }

  it('[acs-12.2] holds a refusal that comes after the limit for 150 s from then', async () => {
    const { r } = await lateAnswer(REFUSED);
    expect(await r.session.token()).toEqual({ kind: 'refused' });
    await pass(149_999);
    expect(await r.session.token()).toEqual({ kind: 'refused' });
    expect([r.steamCalls(), r.exchanges()]).toEqual([1, 1]);
    await pass(1);
    expect(await r.session.token()).toEqual(held(1));
    expect([r.steamCalls(), r.exchanges()]).toEqual([2, 2]);
  });

  it('[acs-12.2] logs a refusal that comes after the limit once', async () => {
    const { r } = await lateAnswer(REFUSED);
    await r.session.token();
    expect(r.lines.filter((line) => line === 'account sign-in: refused')).toHaveLength(1);
  });

  it.each<{ label: string; outcome: ExchangeOutcome }>([
    { label: 'token', outcome: issued(9) },
    {
      label: 'unavailable',
      outcome: { kind: 'unavailable', status: 503, retryAfterMs: 60_000 },
    },
  ])('[acs-12.2] drops the outcome $label that comes after the limit', async ({ outcome }) => {
    const { r } = await lateAnswer(outcome);
    expect(await r.session.token()).toEqual(held(1));
    expect(r.exchanges()).toBe(2);
  });

  it.each<{ label: string; outcome: ExchangeOutcome }>([
    { label: 'refused', outcome: REFUSED },
    { label: 'token', outcome: issued(9) },
    { label: 'unavailable', outcome: UNAVAILABLE },
  ])('[acs-12.2] cancels the ticket once when $label comes after the limit', async ({
    outcome,
  }) => {
    const { cancel } = await lateAnswer(outcome);
    expect(cancel).toHaveBeenCalledTimes(1);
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

  /** Move the session's clock by `ms`; the time left on each timer stays as it is. */
  const shiftClock = (ms: number) => vi.setSystemTime(Date.now() + ms);

  // Token 1's timer has 100 s to go when token 2, of 600 s, replaces it.
  it('[acs-12.3] renews a new token on its own time, not on that of the one it replaced', async () => {
    const r = rig(issued(1), issued(2, 600_000), issued(3));
    await r.session.token();
    await pass(HOUR_MS - LEAD_MS - 100_000);
    shiftClock(150_000);
    expect(await r.session.token()).toEqual(held(2));
    expect(vi.getTimerCount()).toBe(1);
    await pass(299_999);
    expect(r.exchanges()).toBe(2);
    await pass(1);
    expect(r.exchanges()).toBe(3);
  });

  it.each([
    { label: 'keeps a token when the clock is set back to its issue', back: 10_000, n: 1 },
    { label: 'signs in again when the clock is set back past its issue', back: 10_001, n: 2 },
  ])('[acs-12.3] $label', async ({ back, n }) => {
    const r = rig(issued(1), issued(2));
    await r.session.token();
    await pass(10_000);
    shiftClock(-back);
    expect(await r.session.token()).toEqual(held(n));
    expect(r.exchanges()).toBe(n);
  });

  it('[acs-12.3] does not fall back on a token issued after the time the clock now shows', async () => {
    const r = rig(issued(1), REFUSED);
    await r.session.token();
    shiftClock(-1);
    expect(await r.session.token()).toEqual({ kind: 'refused' });
  });

  it('[acs-12.3] a call after the clock ran ahead sets the renewal from the clock', async () => {
    const r = rig(issued(1), issued(2));
    await r.session.token();
    await pass(600_000);
    shiftClock(1_800_000);
    expect(await r.session.token()).toEqual(held(1));
    expect(r.exchanges()).toBe(1);
    await pass(899_999);
    expect(r.exchanges()).toBe(1);
    await pass(1);
    expect(r.exchanges()).toBe(2);
    expect(await r.session.token()).toEqual(held(2));
  });

  it('[acs-12.3] a call inside a hold sets the next try from the clock too', async () => {
    const r = await atLead(REFUSED, issued(2));
    await pass(50_000);
    shiftClock(60_000);
    expect(await r.session.token()).toEqual(held(1));
    expect(r.exchanges()).toBe(2);
    await pass(39_999);
    expect(r.exchanges()).toBe(2);
    await pass(1);
    expect(r.exchanges()).toBe(3);
  });

  it('[acs-12.3] calls after the clock ran ahead leave one timer', async () => {
    const r = rig(issued(1));
    await r.session.token();
    shiftClock(1_800_000);
    for (let i = 0; i < 3; i += 1) await r.session.token();
    expect(vi.getTimerCount()).toBe(1);
  });

  it('[acs-12.3] release during a sign-in leaves no timer until the next call', async () => {
    const answer = deferred<ExchangeOutcome>();
    const r = rig(answer.promise);
    const call = r.session.token();
    await pass(0);
    r.session.release();
    answer.resolve(issued(1));
    await call;
    expect(vi.getTimerCount()).toBe(0);
    await pass(HOUR_MS / 2);
    expect(await r.session.token()).toEqual(held(1));
    expect(r.exchanges()).toBe(1);
    expect(vi.getTimerCount()).toBe(1);
  });

  it('[acs-12.3] asks nothing at any second of the hold after a refused renewal', async () => {
    const r = await atLead(REFUSED, issued(2));
    for (let second = 1; second < 150; second += 1) {
      await pass(1_000);
      expect(r.exchanges(), `after ${second} s`).toBe(2);
    }
    await pass(1_000);
    expect(r.exchanges()).toBe(3);
  });

  // The clock goes back 50 s inside the hold, so the timer set for its end fires 50 s early.
  it('[acs-12.3] a renewal timer that fires inside a hold waits for the end of the hold', async () => {
    const r = await atLead(REFUSED, issued(2));
    await pass(100_000);
    shiftClock(-50_000);
    await pass(99_999);
    expect(r.exchanges()).toBe(2);
    await pass(1);
    expect(r.exchanges()).toBe(3);
  });
});

describe('keepSignedIn', () => {
  /** A window that hands its `closed` listeners to the test. */
  function fakeWindow() {
    const listeners: (() => void)[] = [];
    const once = vi.fn((_event: 'closed', listener: () => void): void => {
      listeners.push(listener);
    });
    const close = (): void => {
      for (const listener of listeners) listener();
    };
    return { win: { once }, once, close };
  }

  it('[acs-12.3] asks for the token at once and releases when the window closes, not before', async () => {
    const session = {
      token: vi.fn(async (): Promise<AccountTokenResult> => ({ kind: 'none' })),
      release: vi.fn((): void => undefined),
    };
    const { win, once, close } = fakeWindow();
    keepSignedIn(session, win);
    expect(session.token).toHaveBeenCalledTimes(1);
    expect(once.mock.calls).toEqual([['closed', expect.any(Function)]]);
    await pass(1_000);
    expect(session.release).not.toHaveBeenCalled();
    close();
    expect(session.release).toHaveBeenCalledTimes(1);
    expect(session.token).toHaveBeenCalledTimes(1);
  });

  it('[acs-12.3] renews while the window is open and never after it closed', async () => {
    const r = rig(issued(1), issued(2));
    const { win, close } = fakeWindow();
    keepSignedIn(r.session, win);
    await pass(HOUR_MS - 300_000);
    expect(r.exchanges(), 'renewed while open').toBe(2);
    close();
    await pass(2 * HOUR_MS);
    expect(r.exchanges()).toBe(2);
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

// --- requestWorldTicket -----------------------------------------------------------------------

describe('requestWorldTicket (rb-176)', () => {
  const ISSUER = 'http://localhost:4455';
  const ID_TOKEN = 'aaa.bbb.ccc';
  const WORLD = `spki:${'a1'.repeat(32)}/mr-desktop-e2e`;
  /** 43 characters, `_` and `-` among them. */
  const TICKET = `${'t'.repeat(41)}_-`;
  const GOOD = JSON.stringify({ ticket: TICKET });

  function response(status: number, body: string, headers: Record<string, string> = {}) {
    const text = vi.fn(async (): Promise<string> => body);
    const discard = vi.fn((): void => undefined);
    const answer: ExchangeResponse = { status, headers: new Headers(headers), text, discard };
    return { answer, text, discard };
  }

  const ask = (fetch: ExchangeDeps['fetch']): Promise<WorldTicketOutcome> =>
    requestWorldTicket({ issuer: ISSUER, fetch }, ID_TOKEN, WORLD);

  const answered = (status: number, body: string, headers?: Record<string, string>) =>
    ask(async () => response(status, body, headers).answer);

  it('[rb-176.1] posts the name of the world once to the ticket endpoint, following no redirect', async () => {
    const fetch = vi.fn<ExchangeDeps['fetch']>(async () => response(200, GOOD).answer);
    await ask(fetch);
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe('http://localhost:4455/ticket');
    expect(init.method).toBe('POST');
    expect(init.redirect).toBe('error');
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(init.headers).toEqual({
      Authorization: `Bearer ${ID_TOKEN}`,
      'Content-Type': 'application/json',
    });
    expect(init.body).toBe(`{"world":"${WORLD}"}`);
  });

  it('[rb-176.1] answers the ticket of a 200 and nothing beside it', async () => {
    const body = JSON.stringify({ ticket: TICKET, expires_in: 60, id_token: ID_TOKEN });
    expect(await answered(200, body)).toStrictEqual({ kind: 'ticket', ticket: TICKET });
  });

  it.each([
    { label: 'no JSON', body: TICKET },
    { label: 'an empty body', body: '' },
    { label: 'null', body: 'null' },
    { label: 'the ticket alone', body: JSON.stringify(TICKET) },
    { label: 'a list holding the answer', body: `[${GOOD}]` },
    { label: 'no ticket', body: '{}' },
    { label: 'a null ticket', body: '{"ticket":null}' },
    { label: 'a numeric ticket', body: '{"ticket":7}' },
    { label: 'a list holding a ticket', body: JSON.stringify({ ticket: [TICKET] }) },
    { label: 'an empty ticket', body: '{"ticket":""}' },
    { label: 'a ticket of 42 characters', body: JSON.stringify({ ticket: 't'.repeat(42) }) },
    { label: 'a ticket of 44 characters', body: JSON.stringify({ ticket: 't'.repeat(44) }) },
    { label: 'a ticket holding a +', body: JSON.stringify({ ticket: `${'t'.repeat(42)}+` }) },
    { label: 'a ticket holding a /', body: JSON.stringify({ ticket: `${'t'.repeat(42)}/` }) },
    { label: 'a padded ticket', body: JSON.stringify({ ticket: `${'t'.repeat(42)}=` }) },
    { label: 'a ticket and a newline', body: JSON.stringify({ ticket: `${TICKET}\n` }) },
  ])('[rb-176.1] takes $label at 200 for no ticket', async ({ body }) => {
    expect(await answered(200, body)).toStrictEqual({ kind: 'unavailable' });
  });

  it('[rb-176.3] says the token was refused for a 401, giving up its body unread', async () => {
    const { answer, text, discard } = response(401, GOOD, { 'Retry-After': '5' });
    expect(await ask(async () => answer)).toStrictEqual({ kind: 'token-refused' });
    expect(text).not.toHaveBeenCalled();
    expect(discard).toHaveBeenCalledTimes(1);
  });

  it('[rb-176.3] says the token was refused for a 401 that has no discard', async () => {
    const { text } = response(401, '');
    const answer: ExchangeResponse = { status: 401, headers: new Headers(), text };
    expect(await ask(async () => answer)).toStrictEqual({ kind: 'token-refused' });
  });

  it.each([
    { header: '1', ms: 1_000 },
    { header: '3600', ms: 3_600_000 },
  ])('[rb-176.3] a 429 passes on a Retry-After of $header s', async ({ header, ms }) => {
    expect(await answered(429, '', { 'Retry-After': header })).toStrictEqual({
      kind: 'unavailable',
      retryAfterMs: ms,
    });
  });

  it.each([
    '0',
    '3601',
    '-5',
    '1.5',
    '1e2',
    'soon',
    'Wed, 21 Oct 2026 07:28:00 GMT',
    undefined,
  ])('[rb-176.3] a 429 with the Retry-After %j names no wait', async (header) => {
    const headers: Record<string, string> = header === undefined ? {} : { 'Retry-After': header };
    expect(await answered(429, '', headers)).toStrictEqual({ kind: 'unavailable' });
  });

  it.each([
    201, 302, 400, 403, 404, 500, 503,
  ])('[rb-176.3] answers unavailable, naming no wait, for a %i that holds a ticket', async (status) => {
    expect(await answered(status, GOOD, { 'Retry-After': '5' })).toStrictEqual({
      kind: 'unavailable',
    });
  });

  it.each([
    {
      label: 'rejects',
      fetch: (): Promise<ExchangeResponse> => Promise.reject(new Error(`lost ${ID_TOKEN} (test)`)),
    },
    {
      label: 'throws',
      fetch: (): Promise<ExchangeResponse> => {
        throw new Error(`bad header Bearer ${ID_TOKEN} (test)`);
      },
    },
  ])('[rb-176.2] answers a plain unavailable when the request $label naming the token', async ({
    fetch,
  }) => {
    expect(await ask(fetch)).toStrictEqual({ kind: 'unavailable' });
  });

  it('[rb-176.2] answers a plain unavailable when reading the body fails naming the token', async () => {
    const { answer, text } = response(200, '');
    text.mockRejectedValue(new Error(`cut off ${ID_TOKEN} (test)`));
    expect(await ask(async () => answer)).toStrictEqual({ kind: 'unavailable' });
  });

  it('[rb-176.2] sends the token in the Authorization header and nowhere else', async () => {
    const fetch = vi.fn<ExchangeDeps['fetch']>(async () => response(200, GOOD).answer);
    await ask(fetch);
    const [url, init] = fetch.mock.calls[0]!;
    const { Authorization, ...headers } = init.headers;
    expect(Authorization).toBe(`Bearer ${ID_TOKEN}`);
    expect(JSON.stringify([url, init.method, headers, init.body])).not.toContain(ID_TOKEN);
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
  ])('[rb-176.3] gives up on $label after 15 s and aborts it', async ({ stuck }) => {
    const fetch = vi.fn<ExchangeDeps['fetch']>(stuck);
    const seen = watch(ask(fetch));
    await pass(14_999);
    const signal = fetch.mock.calls[0]![1].signal;
    expect(signal.aborted).toBe(false);
    expect(seen.value).toBeUndefined();
    await pass(1);
    expect(signal.aborted).toBe(true);
    expect(seen.value).toStrictEqual({ kind: 'unavailable' });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('[rb-176.1] aborts nothing once it has an outcome', async () => {
    const fetch = vi.fn<ExchangeDeps['fetch']>(async () => response(200, GOOD).answer);
    await ask(fetch);
    await pass(60_000);
    expect(fetch.mock.calls[0]![1].signal.aborted).toBe(false);
  });

  describe('the console', () => {
    const METHODS = ['log', 'info', 'warn', 'error', 'debug'] as const;
    const spyOnConsole = () =>
      METHODS.map((method) => vi.spyOn(console, method).mockImplementation(() => undefined));
    let spies: ReturnType<typeof spyOnConsole> = [];

    beforeEach(() => {
      spies = spyOnConsole();
    });
    afterEach(() => {
      for (const spy of spies) spy.mockRestore();
    });

    const lost = (): Error => new Error(`lost Bearer ${ID_TOKEN} (test)`);
    const CASES: readonly {
      label: string;
      fetch: ExchangeDeps['fetch'];
      outcome: WorldTicketOutcome;
    }[] = [
      {
        label: 'a ticket',
        fetch: async () => response(200, GOOD).answer,
        outcome: { kind: 'ticket', ticket: TICKET },
      },
      {
        label: 'a refused token',
        fetch: async () => response(401, GOOD).answer,
        outcome: { kind: 'token-refused' },
      },
      {
        label: 'a 429 that names a wait',
        fetch: async () => response(429, GOOD, { 'Retry-After': '5' }).answer,
        outcome: { kind: 'unavailable', retryAfterMs: 5_000 },
      },
      {
        label: 'a 429 that names no wait',
        fetch: async () => response(429, GOOD).answer,
        outcome: { kind: 'unavailable' },
      },
      {
        label: 'a 500',
        fetch: async () => response(500, GOOD).answer,
        outcome: { kind: 'unavailable' },
      },
      {
        label: 'a 200 that is no JSON',
        fetch: async () => response(200, `${ID_TOKEN} ${TICKET}`).answer,
        outcome: { kind: 'unavailable' },
      },
      {
        label: 'a 200 whose ticket is malformed',
        fetch: async () => response(200, JSON.stringify({ ticket: `${TICKET}=` })).answer,
        outcome: { kind: 'unavailable' },
      },
      {
        label: 'a request that rejects naming the token',
        fetch: (): Promise<never> => Promise.reject(lost()),
        outcome: { kind: 'unavailable' },
      },
      {
        label: 'a body that rejects naming the token',
        fetch: async () => ({
          ...response(200, '').answer,
          text: (): Promise<never> => Promise.reject(lost()),
        }),
        outcome: { kind: 'unavailable' },
      },
      {
        label: 'a request given up at the limit, whose abort names the token',
        fetch: (_url, init) =>
          new Promise((_resolve, reject) => {
            init.signal.addEventListener('abort', () => reject(lost()));
          }),
        outcome: { kind: 'unavailable' },
      },
    ];

    it.each(CASES)('[rb-176.2] prints nothing for $label', async ({ fetch, outcome }) => {
      const seen = watch(ask(fetch));
      await pass(15_000);
      expect(seen.value).toStrictEqual(outcome);
      expect(spies.flatMap((spy) => spy.mock.calls)).toEqual([]);
    });
  });
});

// --- AccountSession.forget--------------------------------------------------------------------

describe('account session: forget (rb-176)', () => {
  /** How long after one honoured `forget` the next is not honoured. */
  const FORGET_GAP_MS = 150_000;

  /** A session that holds token 1. */
  async function signedIn(...later: readonly (ExchangeOutcome | Promise<ExchangeOutcome>)[]) {
    const r = rig(issued(1), ...later);
    expect(await r.session.token()).toEqual(held(1));
    return r;
  }

  /** A session holding token 1 whose renewal by itself has just begun, 300 s before its end. */
  async function renewing(...outcomes: readonly (ExchangeOutcome | Promise<ExchangeOutcome>)[]) {
    const r = await signedIn(...outcomes);
    await pass(HOUR_MS - 300_000);
    expect(r.exchanges()).toBe(2);
    return r;
  }

  it('[rb-176.3] signs in again for the call after the held token was forgotten', async () => {
    const r = await signedIn(issued(2));
    r.session.forget(tokenNamed(1));
    expect(await r.session.token()).toEqual(held(2));
    expect(r.exchange.mock.calls).toEqual([[hexOf(1)], [hexOf(2)]]);
    expect(r.steamCalls()).toBe(2);
  });

  it('[rb-176.3] forgetting asks nobody by itself', async () => {
    const r = await signedIn(issued(2));
    r.session.forget(tokenNamed(1));
    await pass(1_000);
    expect([r.steamCalls(), r.exchanges()]).toEqual([1, 1]);
  });

  it.each([
    { label: 'another token', token: tokenNamed(9) },
    { label: 'empty text', token: '' },
    { label: 'the start of the held token', token: tokenNamed(1).slice(0, -1) },
  ])('[rb-176.3] forgetting $label leaves the held one', async ({ token }) => {
    const r = await signedIn(issued(2));
    r.session.forget(token);
    expect(await r.session.token()).toEqual(held(1));
    expect(r.steamCalls()).toBe(1);
  });

  it('[rb-176.3] forgetting a token that is not held does not use up the one forget', async () => {
    const r = await signedIn(issued(2));
    r.session.forget(tokenNamed(9));
    r.session.forget(tokenNamed(1));
    expect(await r.session.token()).toEqual(held(2));
  });

  it('[rb-176.3] forgets one token in any 150 s, then another', async () => {
    const r = await signedIn(issued(2), issued(3));
    r.session.forget(tokenNamed(1));
    expect(await r.session.token()).toEqual(held(2));
    await pass(FORGET_GAP_MS - 1);
    r.session.forget(tokenNamed(2));
    expect(await r.session.token(), 'inside 150 s').toEqual(held(2));
    expect(r.exchanges()).toBe(2);
    await pass(1);
    r.session.forget(tokenNamed(2));
    expect(await r.session.token(), 'after 150 s').toEqual(held(3));
    expect(r.exchanges()).toBe(3);
  });

  it('[rb-176.3] a forget that was not honoured does not put off the next', async () => {
    const r = await signedIn(issued(2), issued(3));
    r.session.forget(tokenNamed(1));
    await r.session.token();
    await pass(FORGET_GAP_MS / 2);
    r.session.forget(tokenNamed(2));
    await pass(FORGET_GAP_MS / 2);
    r.session.forget(tokenNamed(2));
    expect(await r.session.token()).toEqual(held(3));
  });

  it.each([
    { label: 'refused', outcome: REFUSED, ms: 150_000 },
    { label: 'unavailable', outcome: UNAVAILABLE, ms: 1_000 },
  ])('[rb-176.3] forgetting ends no hold: $label is answered until it is over', async ({
    label,
    outcome,
    ms,
  }) => {
    const r = await renewing(outcome, issued(2));
    expect(await r.session.token(), 'before').toEqual(held(1));
    r.session.forget(tokenNamed(1));
    expect(await r.session.token()).toStrictEqual({ kind: label });
    await pass(ms - 1);
    expect(await r.session.token()).toStrictEqual({ kind: label });
    expect([r.steamCalls(), r.exchanges()]).toEqual([2, 2]);
    await pass(1);
    expect(await r.session.token()).toEqual(held(2));
    expect(r.exchanges()).toBe(3);
  });

  it('[rb-176.3] leaves a renewal in flight alone, and its token is held', async () => {
    const answer = deferred<ExchangeOutcome>();
    const r = await renewing(answer.promise);
    r.session.forget(tokenNamed(1));
    const call = r.session.token();
    await pass(1_000);
    expect(r.cancels[1]).not.toHaveBeenCalled();
    answer.resolve(issued(2));
    expect(await call).toEqual(held(2));
    expect(await r.session.token()).toEqual(held(2));
    expect([r.steamCalls(), r.exchanges()]).toEqual([2, 2]);
  });

  it('[rb-176.3] does not fall back on a token forgotten during a renewal that failed', async () => {
    const answer = deferred<ExchangeOutcome>();
    const r = await renewing(answer.promise);
    r.session.forget(tokenNamed(1));
    const call = r.session.token();
    answer.resolve(UNAVAILABLE);
    expect(await call).toStrictEqual({ kind: 'unavailable' });
  });

  it('[rb-176.2] forgetting logs nothing, honoured or not', async () => {
    const r = await signedIn(issued(2));
    r.session.forget(tokenNamed(9));
    r.session.forget(tokenNamed(1));
    await r.session.token();
    r.session.forget(tokenNamed(2));
    expect(r.lines).toEqual([]);
  });
});
