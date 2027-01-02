// net/worldDoor.test.ts — the door of a friends server as the page meets it: what one answer means,
// the one request the page's post makes, and the pass that holds the page back until it is let in.
// Every dependency (fetch, the address bar, the timer, the gate's report) is an injected fake, so the
// suite runs in node with no network, no DOM and no real wait.

import { inspect } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createDoorPass,
  DOOR_DEADLINE_MS,
  DOOR_PATH,
  DOOR_TOKEN_MAX_BYTES,
  type DoorHost,
  type DoorOutcome,
  type DoorPass,
  type DoorPassDeps,
  type DoorPost,
  isTokenShaped,
  knockAt,
  pageDoorPost,
} from './worldDoor';
import type { DoorWhy, WorldGateEvent } from './worldTicket';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const ORIGIN = 'https://friends.example:8443';
const RIGHT = ['open', 'sesame', 'please'].join(' ');
const WRONG = ['open', 'barley', 'please'].join(' ');
/** The token the tab holds, and the one the door gives a new identity. */
const HELD = ['aaa', 'bbb', 'ccc'].join('.');
const MINTED = ['ddd', 'e-e', 'f_f'].join('.');

interface Answer {
  readonly status: number;
  readonly body: string;
}

const said = (status: number, body: unknown): Answer => ({ status, body: JSON.stringify(body) });

const REQUIRED = said(401, { rule: 'password', admitted: false, error: 'password-required' });
const WRONG_PASSWORD = said(403, { error: 'wrong-password' });
const LOCKED = said(429, { error: 'too-many-attempts' });
const BUSY = said(503, { error: 'busy' });
const CLOSED = said(503, { error: 'closed' });
const BAD_TOKEN = said(401, { error: 'bad-token' });
const ADMITTED = said(200, { rule: 'password', admitted: true });
const ADMITTED_NEW = said(200, { rule: 'password', admitted: true, token: MINTED });

/** A post that gives `answers` in turn: an Error rejects. */
function postOf(...answers: (Answer | Error)[]) {
  const queue = [...answers];
  return vi.fn<DoorPost>(async () => {
    const answer = queue.shift();
    if (answer === undefined) throw new Error('one request too many (test)');
    if (answer instanceof Error) throw answer;
    return answer;
  });
}

/** Everything that can run without a timer or a promise a test holds has run. */
async function settle(): Promise<void> {
  for (let i = 0; i < 30; i += 1) await Promise.resolve();
}

/** How `promise` stands once queued work has run. */
async function fate(promise: Promise<unknown>): Promise<'pending' | 'resolved' | 'rejected'> {
  let stands: 'pending' | 'resolved' | 'rejected' = 'pending';
  promise.then(
    () => {
      stands = 'resolved';
    },
    () => {
      stands = 'rejected';
    },
  );
  await settle();
  return stands;
}

const CONSOLE = ['log', 'info', 'warn', 'error', 'debug'] as const;

/** Watch every console method and both storage areas through each test of the calling describe. */
function watchLeaks(): { logged(): number; stored(): number } {
  let logged = 0;
  let stored = 0;
  const area = {
    getItem: () => null,
    setItem: () => {
      stored += 1;
    },
  };
  beforeEach(() => {
    logged = 0;
    stored = 0;
    vi.stubGlobal('localStorage', area);
    vi.stubGlobal('sessionStorage', area);
    for (const method of CONSOLE) {
      vi.spyOn(console, method).mockImplementation(() => {
        logged += 1;
      });
    }
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });
  return { logged: () => logged, stored: () => stored };
}

// ---------------------------------------------------------------------------
// The door's constants and a token's shape
// ---------------------------------------------------------------------------

describe('the door a page knocks at', () => {
  it('is at /v1/door acs-18.3', () => {
    expect(DOOR_PATH).toBe('/v1/door');
  });

  it('has 15 seconds to answer acs-18.2', () => {
    expect(DOOR_DEADLINE_MS).toBe(15_000);
  });

  it('gives tokens of at most 4096 bytes acs-18.1', () => {
    expect(DOOR_TOKEN_MAX_BYTES).toBe(4096);
  });
});

describe('isTokenShaped', () => {
  it.each([
    { label: 'three short segments', value: HELD },
    { label: 'every kind of base64url character', value: ['aZ09-_', '-', '_'].join('.') },
    { label: 'exactly 4096 bytes', value: `${'a'.repeat(4092)}.b.c` },
  ])('takes $label acs-18.1', ({ value }) => {
    expect(isTokenShaped(value)).toBe(true);
  });

  it.each<{ label: string; value: unknown }>([
    { label: '4097 bytes', value: `${'a'.repeat(4093)}.b.c` },
    { label: 'one segment', value: 'aaa' },
    { label: 'two segments', value: 'aaa.bbb' },
    { label: 'four segments', value: 'aaa.bbb.ccc.ddd' },
    { label: 'an empty first segment', value: '.bbb.ccc' },
    { label: 'an empty middle segment', value: 'aaa..ccc' },
    { label: 'an empty last segment', value: 'aaa.bbb.' },
    { label: 'the empty string', value: '' },
    { label: 'a plus sign', value: 'a+a.bbb.ccc' },
    { label: 'a slash', value: 'aaa.b/b.ccc' },
    { label: 'padding', value: 'aaa.bbb.cc=' },
    { label: 'a space', value: 'aaa.bbb.c c' },
    { label: 'a trailing newline', value: `${HELD}\n` },
    { label: 'a letter outside ASCII', value: `aa${String.fromCharCode(0xe9)}.bbb.ccc` },
    { label: 'undefined', value: undefined },
    { label: 'null', value: null },
    { label: 'a number', value: 7 },
    { label: 'a list holding a token', value: [HELD] },
    { label: 'an object', value: { token: HELD } },
  ])('refuses $label acs-18.1', ({ value }) => {
    expect(isTokenShaped(value)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// knockAt
// ---------------------------------------------------------------------------

describe('knockAt', () => {
  it('sends the password in the body, with no token when the tab holds none acs-18.1', async () => {
    const post = postOf(ADMITTED_NEW);
    await knockAt(post, { password: RIGHT });
    expect(post).toHaveBeenCalledTimes(1);
    const [body, token] = post.mock.calls[0] ?? [];
    expect(body).toBe(JSON.stringify({ password: RIGHT }));
    expect(token).toBeUndefined();
  });

  it('sends an empty object and the tab`s token when no password is given acs-18.4', async () => {
    const post = postOf(ADMITTED);
    await knockAt(post, { token: HELD });
    expect(post.mock.calls).toEqual([['{}', HELD]]);
  });

  it('sends the tab`s token beside the password acs-18.1', async () => {
    const post = postOf(ADMITTED);
    await knockAt(post, { token: HELD, password: RIGHT });
    expect(post.mock.calls).toEqual([[JSON.stringify({ password: RIGHT }), HELD]]);
  });

  it('enters with the token of the identity the door made for a right password acs-18.1', async () => {
    expect(await knockAt(postOf(ADMITTED_NEW), { password: RIGHT })).toEqual({
      kind: 'enter',
      token: MINTED,
    });
  });

  it('enters and takes no other token when it sent one acs-18.4', async () => {
    const post = postOf(ADMITTED_NEW);
    expect(await knockAt(post, { token: HELD })).toEqual({ kind: 'enter' });
    expect(post).toHaveBeenCalledTimes(1);
  });

  it.each<{ label: string; token: unknown }>([
    { label: 'not shaped like one', token: 'not a token' },
    { label: 'one byte too long', token: `${'a'.repeat(4093)}.b.c` },
    { label: 'a number', token: 7 },
    { label: 'null', token: null },
  ])('enters without a token that is $label acs-18.1', async ({ token }) => {
    const post = postOf(said(200, { rule: 'password', admitted: true, token }));
    expect(await knockAt(post, { password: RIGHT })).toEqual({ kind: 'enter' });
  });

  it('enters an open world acs-18.4', async () => {
    const post = postOf(said(200, { rule: 'open', admitted: true }));
    expect(await knockAt(post, {})).toEqual({ kind: 'enter' });
    expect(post).toHaveBeenCalledTimes(1);
  });

  it.each([
    { label: 'an empty 404', answer: { status: 404, body: '' } },
    { label: 'an HTML 404', answer: { status: 404, body: '<html>' } },
    { label: 'a JSON 404', answer: said(404, { error: 'closed' }) },
  ])('enters a server with no door, $label acs-18.4', async ({ answer }) => {
    const post = postOf(answer);
    expect(await knockAt(post, {})).toEqual({ kind: 'enter' });
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('says a password is required acs-18.1', async () => {
    const post = postOf(REQUIRED);
    expect(await knockAt(post, {})).toEqual({ kind: 'password', why: 'required' });
    expect(post).toHaveBeenCalledTimes(1);
  });

  it.each<{ label: string; answer: Answer; outcome: DoorOutcome }>([
    {
      label: 'the password is wrong',
      answer: WRONG_PASSWORD,
      outcome: { kind: 'password', why: 'wrong' },
    },
    {
      label: 'there were too many attempts',
      answer: LOCKED,
      outcome: { kind: 'password', why: 'locked' },
    },
    {
      label: 'there were too many attempts, for a 429 that is not JSON',
      answer: { status: 429, body: '<html>' },
      outcome: { kind: 'password', why: 'locked' },
    },
    { label: 'the door is busy', answer: BUSY, outcome: { kind: 'refused', why: 'busy' } },
    { label: 'the world is closed', answer: CLOSED, outcome: { kind: 'refused', why: 'closed' } },
    {
      label: 'the door refused, for an unavailable 503',
      answer: said(503, { error: 'unavailable' }),
      outcome: { kind: 'refused', why: 'other' },
    },
    {
      label: 'the door refused, for a 503 that is not JSON',
      answer: { status: 503, body: '<html>' },
      outcome: { kind: 'refused', why: 'other' },
    },
    {
      label: 'the door refused, for an empty 503',
      answer: { status: 503, body: '' },
      outcome: { kind: 'refused', why: 'other' },
    },
    {
      label: 'the door refused, for a 503 that is null',
      answer: said(503, null),
      outcome: { kind: 'refused', why: 'other' },
    },
    {
      label: 'the door refused, for a 503 that is a list',
      answer: said(503, ['closed']),
      outcome: { kind: 'refused', why: 'other' },
    },
    {
      label: 'the door refused, for a bad-request 400',
      answer: said(400, { error: 'bad-request' }),
      outcome: { kind: 'refused', why: 'other' },
    },
    {
      label: 'the door refused, for a 400 that names closed',
      answer: said(400, { error: 'closed' }),
      outcome: { kind: 'refused', why: 'other' },
    },
    {
      label: 'the door refused, for an empty 400',
      answer: { status: 400, body: '' },
      outcome: { kind: 'refused', why: 'other' },
    },
  ])('says, asking once, that $label acs-18.2', async ({ answer, outcome }) => {
    const post = postOf(answer);
    expect(await knockAt(post, { token: HELD, password: WRONG })).toEqual(outcome);
    expect(post).toHaveBeenCalledTimes(1);
  });

  it.each<{ label: string; answer: Answer }>([
    { label: 'a 200 that is not JSON', answer: { status: 200, body: '<html>' } },
    { label: 'an empty 200', answer: { status: 200, body: '' } },
    { label: 'a 200 that is a list', answer: said(200, [{ admitted: true }]) },
    { label: 'a 200 that is null', answer: said(200, null) },
    { label: 'a 200 that is a number', answer: said(200, 7) },
    { label: 'a 200 that is true', answer: said(200, true) },
    { label: 'a 200 with admitted as text', answer: said(200, { admitted: 'true' }) },
    { label: 'a 200 with admitted as 1', answer: said(200, { admitted: 1 }) },
    { label: 'a 200 not admitted', answer: said(200, { admitted: false, token: MINTED }) },
    { label: 'a 200 that says nothing', answer: said(200, {}) },
    { label: 'a 401 that is not JSON', answer: { status: 401, body: '<html>' } },
    { label: 'a 401 that is null', answer: said(401, null) },
    { label: 'a 401 with another error', answer: said(401, { error: 'wrong-password' }) },
    { label: 'a 403 that is not JSON', answer: { status: 403, body: '' } },
    { label: 'a 403 with another error', answer: said(403, { error: 'password-required' }) },
    { label: 'a 403 that names a bad token', answer: said(403, { error: 'bad-token' }) },
    { label: 'a 500', answer: said(500, { admitted: true }) },
    { label: 'a 502 page', answer: { status: 502, body: '<html>' } },
    { label: 'a 201', answer: said(201, { admitted: true }) },
  ])('says the server is away, asking once, for $label acs-18.2', async ({ answer }) => {
    const post = postOf(answer);
    expect(await knockAt(post, { token: HELD, password: RIGHT })).toEqual({ kind: 'away' });
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('asks once more, with the same body and no token, when the door does not know the token acs-18.1', async () => {
    const post = postOf(BAD_TOKEN, ADMITTED_NEW);
    const outcome = await knockAt(post, { token: HELD, password: RIGHT });
    expect(outcome).toEqual({ kind: 'enter', token: MINTED });
    const body = JSON.stringify({ password: RIGHT });
    expect(post.mock.calls.map(([sent, token]) => ({ sent, token }))).toEqual([
      { sent: body, token: HELD },
      { sent: body, token: undefined },
    ]);
  });

  it.each<{ label: string; answer: Answer | Error; outcome: DoorOutcome }>([
    { label: 'required', answer: REQUIRED, outcome: { kind: 'password', why: 'required' } },
    { label: 'wrong', answer: WRONG_PASSWORD, outcome: { kind: 'password', why: 'wrong' } },
    { label: 'locked', answer: LOCKED, outcome: { kind: 'password', why: 'locked' } },
    { label: 'busy', answer: BUSY, outcome: { kind: 'refused', why: 'busy' } },
    { label: 'closed', answer: CLOSED, outcome: { kind: 'refused', why: 'closed' } },
    { label: 'a second bad token', answer: BAD_TOKEN, outcome: { kind: 'away' } },
    { label: 'no answer', answer: new Error('gone (test)'), outcome: { kind: 'away' } },
  ])('reads the second answer as the first, and never asks a third time: $label acs-18.2', async ({
    answer,
    outcome,
  }) => {
    const post = postOf(BAD_TOKEN, answer, ADMITTED_NEW);
    expect(await knockAt(post, { token: HELD })).toEqual(outcome);
    expect(post).toHaveBeenCalledTimes(2);
  });

  it('asks once for a bad token when it sent none acs-18.2', async () => {
    const post = postOf(BAD_TOKEN, ADMITTED);
    expect(await knockAt(post, { password: RIGHT })).toEqual({ kind: 'away' });
    expect(post).toHaveBeenCalledTimes(1);
  });

  it.each<{ label: string; post: DoorPost }>([
    { label: 'rejects', post: () => Promise.reject(new Error('unreachable (test)')) },
    { label: 'rejects with no reason', post: () => Promise.reject(undefined) },
    {
      label: 'throws',
      post: () => {
        throw new Error('no fetch (test)');
      },
    },
    { label: 'answers nothing', post: async () => undefined as unknown as Answer },
    {
      label: 'answers a 200 with no body',
      post: async () => ({ status: 200 }) as unknown as Answer,
    },
  ])('says the server is away when the post $label acs-18.2', async ({ post }) => {
    expect(await knockAt(post, { password: RIGHT })).toEqual({ kind: 'away' });
  });

  describe('logs and stores nothing', () => {
    const leaks = watchLeaks();

    it.each<{ label: string; post: () => DoorPost; kind: DoorOutcome['kind'] }>([
      { label: 'the door lets the tab in', post: () => postOf(ADMITTED_NEW), kind: 'enter' },
      { label: 'a password is required', post: () => postOf(REQUIRED), kind: 'password' },
      { label: 'the password is wrong', post: () => postOf(WRONG_PASSWORD), kind: 'password' },
      { label: 'there were too many attempts', post: () => postOf(LOCKED), kind: 'password' },
      { label: 'the door is busy', post: () => postOf(BUSY), kind: 'refused' },
      { label: 'the world is closed', post: () => postOf(CLOSED), kind: 'refused' },
      {
        label: 'the door refuses, echoing the password',
        post: () => postOf(said(400, { error: RIGHT })),
        kind: 'refused',
      },
      {
        label: 'the answer echoes the password unreadably',
        post: () => postOf({ status: 200, body: `<html>${RIGHT}` }),
        kind: 'away',
      },
      {
        label: 'the post rejects with the password in its message',
        post: () => postOf(new Error(`failed: ${RIGHT}`)),
        kind: 'away',
      },
      {
        label: 'the post throws with the password in its message',
        post: () => () => {
          throw new Error(`failed: ${RIGHT}`);
        },
        kind: 'away',
      },
    ])('when $label acs-18.3', async ({ post, kind }) => {
      const outcome = await knockAt(post(), { password: RIGHT });
      expect(outcome.kind).toBe(kind);
      expect(JSON.stringify(outcome).includes(RIGHT)).toBe(false);
      expect(leaks.logged()).toBe(0);
      expect(leaks.stored()).toBe(0);
    });

    it('when the door does not know the tab`s token acs-18.3', async () => {
      const outcome = await knockAt(postOf(BAD_TOKEN, ADMITTED_NEW), {
        token: HELD,
        password: RIGHT,
      });
      expect(outcome.kind).toBe('enter');
      expect(leaks.logged()).toBe(0);
      expect(leaks.stored()).toBe(0);
    });
  });
});

// ---------------------------------------------------------------------------
// pageDoorPost
// ---------------------------------------------------------------------------

type FetchFn = (...args: unknown[]) => Promise<unknown>;
type TimerFn = (callback: () => void, ms?: number) => unknown;

const BODY = JSON.stringify({ password: RIGHT });

const reply = (status: unknown, body: string) => ({ status, text: async () => body });

/** A page at ORIGIN whose fetch is `fetchImpl` and whose timers fire only through `fire`. */
function pageOf(fetchImpl: FetchFn = async () => reply(200, '{}')) {
  const fetch = vi.fn<FetchFn>(fetchImpl);
  const timer = vi.fn<TimerFn>(() => 1);
  const host: DoorHost = { fetch, location: { origin: ORIGIN }, setTimeout: timer };
  const fire = (): void => {
    for (const [callback] of timer.mock.calls) callback();
  };
  return { host, fetch, timer, fire };
}

const never = (): Promise<never> => new Promise<never>(() => {});

describe('pageDoorPost', () => {
  it('makes one request, to the door of the page`s own origin, with the token as a Bearer credential acs-18.3', async () => {
    const page = pageOf();
    await pageDoorPost(page.host)(BODY, HELD);
    expect(page.fetch.mock.calls).toStrictEqual([
      [
        'https://friends.example:8443/v1/door',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${HELD}` },
          body: BODY,
          credentials: 'omit',
          cache: 'no-store',
          redirect: 'error',
        },
      ],
    ]);
  });

  it('sends no credential when the tab holds no token acs-18.3', async () => {
    const page = pageOf();
    await pageDoorPost(page.host)(BODY, undefined);
    expect(page.fetch.mock.calls).toStrictEqual([
      [
        'https://friends.example:8443/v1/door',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: BODY,
          credentials: 'omit',
          cache: 'no-store',
          redirect: 'error',
        },
      ],
    ]);
  });

  it('answers the status and the text it was given, a refusal included acs-18.1', async () => {
    const page = pageOf(async () => reply(403, WRONG_PASSWORD.body));
    expect(await pageDoorPost(page.host)(BODY, undefined)).toEqual(WRONG_PASSWORD);
  });

  it.each([
    'https://friends.example',
    'https://203.0.113.5:24000',
    'https://[2001:db8::1]:8443',
  ])('reaches the door of %s acs-18.3', async (origin) => {
    const page = pageOf();
    await pageDoorPost({ ...page.host, location: { origin } })(BODY, undefined);
    expect(page.fetch.mock.calls.map(([address]) => address)).toEqual([`${origin}/v1/door`]);
  });

  it.each<{ label: string; location: unknown }>([
    { label: 'a plain http origin', location: { origin: 'http://friends.example:8443' } },
    { label: 'an opaque origin', location: { origin: 'null' } },
    { label: 'an origin with a path', location: { origin: `${ORIGIN}/other` } },
    { label: 'an origin with a closing slash', location: { origin: `${ORIGIN}/` } },
    { label: 'an origin with no authority', location: { origin: 'https://' } },
    { label: 'an empty origin', location: { origin: '' } },
    { label: 'a file origin', location: { origin: 'file://' } },
    { label: 'an origin that is a number', location: { origin: 7 } },
    { label: 'an origin that is a list', location: { origin: [ORIGIN] } },
    { label: 'a location with no origin', location: {} },
    { label: 'a null location', location: null },
    { label: 'no location', location: undefined },
  ])('sends the password nowhere from $label acs-18.3', async ({ location }) => {
    const page = pageOf();
    expect(await fate(pageDoorPost({ ...page.host, location })(BODY, HELD))).toBe('rejected');
    expect(page.fetch).not.toHaveBeenCalled();
  });

  it('rejects with no host acs-18.2', async () => {
    expect(await fate(pageDoorPost(undefined)(BODY, undefined))).toBe('rejected');
  });

  it.each<{ label: string; fetch: unknown }>([
    { label: 'there is no fetch', fetch: undefined },
    { label: 'fetch is not a function', fetch: 'fetch' },
    { label: 'fetch rejects', fetch: () => Promise.reject(new TypeError('failed (test)')) },
    {
      label: 'fetch throws',
      fetch: () => {
        throw new TypeError('blocked (test)');
      },
    },
    { label: 'the status is text', fetch: async () => reply('200', '{}') },
    { label: 'there is no status', fetch: async () => reply(undefined, '{}') },
    { label: 'fetch answers nothing', fetch: async () => undefined },
    {
      label: 'the body cannot be read',
      fetch: async () => ({ status: 200, text: () => Promise.reject(new Error('cut (test)')) }),
    },
  ])('rejects when $label acs-18.2', async ({ fetch }) => {
    const { host } = pageOf();
    expect(await fate(pageDoorPost({ ...host, fetch })(BODY, undefined))).toBe('rejected');
  });

  it('gives one fixed reason for every failure of fetch, with nothing of fetch`s own error in it acs-18.3', async () => {
    const leak = `failed: ${RIGHT} ${HELD}`;
    const fetches: unknown[] = [
      undefined,
      () => Promise.reject(new TypeError(leak)),
      () => Promise.reject(leak),
      () => {
        throw new TypeError(leak);
      },
      async () => ({ status: 200, text: () => Promise.reject(new Error(leak)) }),
    ];
    const reasons: unknown[] = [];
    for (const fetch of fetches) {
      const { host } = pageOf();
      await pageDoorPost({ ...host, fetch })(BODY, HELD).catch((reason: unknown) => {
        reasons.push(reason);
      });
    }
    expect(reasons, 'precondition: every post rejected').toHaveLength(fetches.length);
    expect(
      reasons.every((reason) => reason instanceof Error),
      'control: each reason is an Error',
    ).toBe(true);
    const texts = new Set(reasons.map((reason) => (reason as Error).message));
    expect(texts.size, 'control: one text, whatever fetch failed with').toBe(1);
    const told = inspect(reasons, { depth: 8 });
    expect(
      [RIGHT, HELD, leak].some((text) => told.includes(text)),
      'control: no reason holds the password or the token',
    ).toBe(false);
  });

  it.each<{ label: string; fetch: FetchFn }>([
    { label: 'a request that never answers', fetch: never },
    { label: 'a body that never ends', fetch: async () => ({ status: 200, text: never }) },
  ])('gives up after 15 seconds on $label acs-18.2', async ({ fetch }) => {
    const page = pageOf(fetch);
    const posted = pageDoorPost(page.host)(BODY, undefined);
    expect(await fate(posted)).toBe('pending');
    expect(page.timer.mock.calls.map(([, ms]) => ms)).toEqual([15_000]);
    page.fire();
    expect(await fate(posted)).toBe('rejected');
    expect(page.fetch).toHaveBeenCalledTimes(1);
  });

  it('keeps an answer that came before the deadline acs-18.1', async () => {
    const page = pageOf(async () => reply(200, ADMITTED.body));
    const posted = pageDoorPost(page.host)(BODY, undefined);
    expect(await fate(posted)).toBe('resolved');
    page.fire();
    expect(await posted).toEqual(ADMITTED);
  });

  it('answers on a host with no timer acs-18.1', async () => {
    const { host } = pageOf(async () => reply(200, ADMITTED.body));
    const posted = pageDoorPost({ fetch: host.fetch, location: host.location })(BODY, undefined);
    expect(await posted).toEqual(ADMITTED);
  });

  it('makes a knock whose deadline passes say the server is away acs-18.2', async () => {
    const page = pageOf(never);
    const outcome = knockAt(pageDoorPost(page.host), { token: HELD, password: RIGHT });
    expect(await fate(outcome)).toBe('pending');
    page.fire();
    expect(await outcome).toEqual({ kind: 'away' });
    expect(page.fetch).toHaveBeenCalledTimes(1);
  });

  describe('logs and stores nothing', () => {
    const leaks = watchLeaks();

    it.each<{ label: string; fetch: unknown; ends: 'resolved' | 'rejected' }>([
      {
        label: 'the door answers with a token',
        fetch: async () => reply(200, ADMITTED_NEW.body),
        ends: 'resolved',
      },
      {
        label: 'the door refuses',
        fetch: async () => reply(403, WRONG_PASSWORD.body),
        ends: 'resolved',
      },
      {
        label: 'fetch rejects with the password and the token in its message',
        fetch: () => Promise.reject(new TypeError(`failed: ${RIGHT} ${HELD}`)),
        ends: 'rejected',
      },
      {
        label: 'fetch throws with the password in its message',
        fetch: () => {
          throw new TypeError(`failed: ${RIGHT}`);
        },
        ends: 'rejected',
      },
      {
        label: 'the status is not a number',
        fetch: async () => reply(RIGHT, ''),
        ends: 'rejected',
      },
      { label: 'there is no fetch', fetch: undefined, ends: 'rejected' },
    ])('when $label acs-18.3', async ({ fetch, ends }) => {
      const { host } = pageOf();
      expect(await fate(pageDoorPost({ ...host, fetch })(BODY, HELD))).toBe(ends);
      expect(leaks.logged()).toBe(0);
      expect(leaks.stored()).toBe(0);
    });

    it('when the deadline passes acs-18.3', async () => {
      const page = pageOf(never);
      const posted = pageDoorPost(page.host)(BODY, HELD);
      await settle();
      page.fire();
      expect(await fate(posted)).toBe('rejected');
      expect(leaks.logged()).toBe(0);
      expect(leaks.stored()).toBe(0);
    });
  });
});

// ---------------------------------------------------------------------------
// createDoorPass
// ---------------------------------------------------------------------------

type Step = readonly ['report', WorldGateEvent] | readonly ['keep', string] | readonly ['enter'];

const ASKED: Step = ['report', { kind: 'door-asked' }];
const PASSED: Step = ['report', { kind: 'door-passed' }];

/** A knock that gives `outcomes` in turn. */
function answering(...outcomes: DoorOutcome[]): DoorPassDeps['knock'] {
  const queue = [...outcomes];
  return async () => {
    const outcome = queue.shift();
    if (outcome === undefined) throw new Error('one knock too many (test)');
    return outcome;
  };
}

/** A pass whose dependencies record each call in order. `onStep` runs inside each of them. */
function passOf(
  knockImpl: DoorPassDeps['knock'],
  opts: { token?: () => string | undefined; onStep?: (step: Step) => void } = {},
) {
  const steps: Step[] = [];
  const step = (made: Step): void => {
    steps.push(made);
    opts.onStep?.(made);
  };
  const knock = vi.fn<DoorPassDeps['knock']>(knockImpl);
  const pass: DoorPass = createDoorPass({
    knock,
    token: opts.token ?? (() => undefined),
    keep: (token) => step(['keep', token]),
    report: (event) => step(['report', event]),
    enter: () => step(['enter']),
  });
  return { pass, knock, steps, given: () => knock.mock.calls.map(([sent]) => sent) };
}

/** Every outcome that lets nobody in, with what the gate is told. */
const KEPT_OUT: ReadonlyArray<{ outcome: DoorOutcome; why: DoorWhy }> = [
  { outcome: { kind: 'password', why: 'required' }, why: 'required' },
  { outcome: { kind: 'password', why: 'wrong' }, why: 'wrong' },
  { outcome: { kind: 'password', why: 'locked' }, why: 'locked' },
  { outcome: { kind: 'refused', why: 'busy' }, why: 'busy' },
  { outcome: { kind: 'refused', why: 'closed' }, why: 'closed' },
  { outcome: { kind: 'refused', why: 'other' }, why: 'refused' },
  { outcome: { kind: 'away' }, why: 'away' },
];

/** A knock that fails outright, each way it can. */
const FAILING: ReadonlyArray<{ label: string; knock: DoorPassDeps['knock'] }> = [
  { label: 'rejects', knock: () => Promise.reject(new Error(`failed: ${RIGHT}`)) },
  {
    label: 'throws',
    knock: () => {
      throw new Error(`failed: ${RIGHT}`);
    },
  },
];

describe('createDoorPass', () => {
  it('does nothing until it is told to knock acs-18.4', async () => {
    const { pass, knock, steps } = passOf(answering({ kind: 'enter' }));
    await settle();
    expect(knock).not.toHaveBeenCalled();
    expect(steps).toEqual([]);
    expect(pass.passed()).toBe(false);
  });

  it('tells the gate it asks before the door answers acs-18.1', async () => {
    const { pass, steps } = passOf(never);
    pass.knock(RIGHT);
    await settle();
    expect(steps).toEqual([ASKED]);
    expect(pass.passed()).toBe(false);
  });

  it('lets in a tab the door knows, keeping no token acs-18.4', async () => {
    const { pass, steps } = passOf(answering({ kind: 'enter' }));
    pass.knock();
    await settle();
    expect(steps).toEqual([ASKED, PASSED, ['enter']]);
    expect(pass.passed()).toBe(true);
  });

  it('keeps the token the door gave before it lets the tab in acs-18.1', async () => {
    const { pass, steps } = passOf(answering({ kind: 'enter', token: MINTED }));
    pass.knock(RIGHT);
    await settle();
    expect(steps).toEqual([ASKED, ['keep', MINTED], PASSED, ['enter']]);
    expect(pass.passed()).toBe(true);
  });

  it('counts as passed by the time the gate is lowered and the tab enters acs-18.1', async () => {
    const seen: [string, boolean][] = [];
    const made: DoorPass[] = [];
    const { pass } = passOf(answering({ kind: 'enter' }), {
      onStep: (step) => {
        const passed = made[0]?.passed() === true;
        seen.push([step[0] === 'report' ? step[1].kind : step[0], passed]);
      },
    });
    made.push(pass);
    pass.knock();
    await settle();
    expect(seen).toEqual([
      ['door-asked', false],
      ['door-passed', true],
      ['enter', true],
    ]);
  });

  it.each(KEPT_OUT)('tells the gate $why, and lets nobody in acs-18.2', async ({
    outcome,
    why,
  }) => {
    const { pass, steps } = passOf(answering(outcome));
    pass.knock(WRONG);
    await settle();
    expect(steps).toEqual([ASKED, ['report', { kind: 'door', why }]]);
    expect(pass.passed()).toBe(false);
  });

  it.each(FAILING)('tells the gate the server is away when the knock $label acs-18.2', async ({
    knock,
  }) => {
    const { pass, steps } = passOf(knock);
    pass.knock(RIGHT);
    await settle();
    expect(steps).toEqual([ASKED, ['report', { kind: 'door', why: 'away' }]]);
    expect(pass.passed()).toBe(false);
  });

  it('knocks with the tab`s token and the password, leaving out what there is none of acs-18.1', async () => {
    const away: DoorOutcome = { kind: 'away' };
    const tokens = [undefined, HELD, undefined, MINTED];
    const { pass, given } = passOf(answering(away, away, away, away), {
      token: () => tokens.shift(),
    });
    for (const typed of [undefined, undefined, RIGHT, RIGHT]) {
      pass.knock(typed);
      await settle();
    }
    expect(given()).toStrictEqual([
      {},
      { token: HELD },
      { password: RIGHT },
      { token: MINTED, password: RIGHT },
    ]);
  });

  it('does nothing for a second press while the door is being asked acs-18.2', async () => {
    const pending: ((outcome: DoorOutcome) => void)[] = [];
    const { pass, knock, steps } = passOf(
      () =>
        new Promise<DoorOutcome>((resolve) => {
          pending.push(resolve);
        }),
    );
    pass.knock(WRONG);
    await settle();
    pass.knock(RIGHT);
    await settle();
    expect(knock).toHaveBeenCalledTimes(1);
    expect(steps).toEqual([ASKED]);
    pending[0]?.({ kind: 'password', why: 'wrong' });
    await settle();
    pass.knock(RIGHT);
    await settle();
    expect(knock, 'the press after the answer knocks').toHaveBeenCalledTimes(2);
  });

  it('enters once for a late answer, however often it was pressed meanwhile acs-18.1', async () => {
    const pending: ((outcome: DoorOutcome) => void)[] = [];
    const { pass, steps } = passOf(
      () =>
        new Promise<DoorOutcome>((resolve) => {
          pending.push(resolve);
        }),
    );
    pass.knock(RIGHT);
    pass.knock(RIGHT);
    await settle();
    pass.knock(RIGHT);
    for (const resolve of pending) resolve({ kind: 'enter', token: MINTED });
    await settle();
    expect(steps).toEqual([ASKED, ['keep', MINTED], PASSED, ['enter']]);
  });

  it('does nothing once the door let the tab in acs-18.4', async () => {
    const { pass, knock, steps } = passOf(answering({ kind: 'enter' }, { kind: 'away' }));
    pass.knock();
    await settle();
    const before = [...steps];
    pass.knock(RIGHT);
    await settle();
    expect(knock).toHaveBeenCalledTimes(1);
    expect(steps).toEqual(before);
    expect(pass.passed()).toBe(true);
  });

  it.each(KEPT_OUT)('does not knock again by itself within an hour of $why acs-18.2', async ({
    outcome,
  }) => {
    vi.useFakeTimers();
    const { pass, knock } = passOf(async () => outcome);
    pass.knock(WRONG);
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(knock).toHaveBeenCalledTimes(1);
    pass.knock(WRONG);
    await settle();
    expect(knock, 'the player`s press knocks').toHaveBeenCalledTimes(2);
  });

  it.each(
    FAILING,
  )('does not knock again by itself within an hour of a knock that $label acs-18.2', async ({
    knock: failing,
  }) => {
    vi.useFakeTimers();
    const { pass, knock } = passOf(failing);
    pass.knock(WRONG);
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(knock).toHaveBeenCalledTimes(1);
    pass.knock(WRONG);
    await settle();
    expect(knock, 'the player`s press knocks').toHaveBeenCalledTimes(2);
  });

  it.each<{ label: string; outcome: DoorOutcome; breaks: (step: Step) => boolean }>([
    {
      label: 'the report that it asks',
      outcome: { kind: 'away' },
      breaks: (step) => step[0] === 'report' && step[1].kind === 'door-asked',
    },
    {
      label: 'the report of the answer',
      outcome: { kind: 'password', why: 'wrong' },
      breaks: (step) => step[0] === 'report' && step[1].kind === 'door',
    },
    {
      label: 'keeping the token',
      outcome: { kind: 'enter', token: MINTED },
      breaks: (step) => step[0] === 'keep',
    },
  ])('still knocks at the next press after $label threw acs-18.2', async ({ outcome, breaks }) => {
    let broken = true;
    const { pass, knock } = passOf(async () => outcome, {
      onStep: (step) => {
        if (broken && breaks(step)) throw new Error('broken (test)');
      },
    });
    try {
      pass.knock(WRONG);
    } catch {
      // Whether the throw reaches the caller is not this test's matter.
    }
    await settle();
    broken = false;
    const before = knock.mock.calls.length;
    pass.knock(RIGHT);
    await settle();
    expect(knock.mock.calls.length - before).toBe(1);
  });

  it('stays passed when entering threw acs-18.1', async () => {
    const { pass, knock, steps } = passOf(async () => ({ kind: 'enter' }), {
      onStep: (step) => {
        if (step[0] === 'enter') throw new Error('broken (test)');
      },
    });
    pass.knock();
    await settle();
    expect(pass.passed()).toBe(true);
    pass.knock();
    await settle();
    expect(knock).toHaveBeenCalledTimes(1);
    expect(steps).toEqual([ASKED, PASSED, ['enter']]);
  });

  it('enters once and stays passed when the report of the pass threw acs-18.1', async () => {
    const { pass, knock, steps } = passOf(async () => ({ kind: 'enter', token: MINTED }), {
      onStep: (step) => {
        if (step[0] === 'report' && step[1].kind === 'door-passed') {
          throw new Error('broken (test)');
        }
      },
    });
    pass.knock(RIGHT);
    await settle();
    expect(steps).toEqual([ASKED, ['keep', MINTED], PASSED, ['enter']]);
    expect(pass.passed()).toBe(true);
    pass.knock(RIGHT);
    await settle();
    expect(knock, 'a press after the pass knocks at nothing').toHaveBeenCalledTimes(1);
    expect(steps.filter((step) => step[0] === 'enter')).toHaveLength(1);
  });

  it.each<{ label: string; outcome: DoorOutcome | 'throws'; breaks: readonly string[] }>([
    { label: 'the report that it asks', outcome: { kind: 'away' }, breaks: ['door-asked'] },
    { label: 'reading the token', outcome: { kind: 'away' }, breaks: ['token'] },
    { label: 'the knock itself', outcome: 'throws', breaks: [] },
    { label: 'keeping the token', outcome: { kind: 'enter', token: MINTED }, breaks: ['keep'] },
    { label: 'the report of the answer', outcome: { kind: 'away' }, breaks: ['door'] },
    { label: 'the report of the pass', outcome: { kind: 'enter' }, breaks: ['door-passed'] },
    { label: 'entering', outcome: { kind: 'enter' }, breaks: ['enter'] },
    {
      label: 'the report of the pass, and entering,',
      outcome: { kind: 'enter' },
      breaks: ['door-passed', 'enter'],
    },
  ])('a knock neither throws nor leaves a rejected promise when $label threw acs-18.1', async ({
    outcome,
    breaks,
  }) => {
    let broke = 0;
    const fail = (): never => {
      broke += 1;
      throw new Error('broken (test)');
    };
    const { pass } = passOf(() => (outcome === 'throws' ? fail() : Promise.resolve(outcome)), {
      token: () => (breaks.includes('token') ? fail() : undefined),
      onStep: (step) => {
        if (breaks.includes(step[0] === 'report' ? step[1].kind : step[0])) fail();
      },
    });
    const unhandled: unknown[] = [];
    const listener = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', listener);
    try {
      expect(() => pass.knock(RIGHT), 'control: holds with and without the entry').not.toThrow();
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
    } finally {
      process.off('unhandledRejection', listener);
    }
    expect(broke, 'precondition: each dependency named threw').toBe(Math.max(1, breaks.length));
    expect(unhandled, 'control: holds with and without the entry').toEqual([]);
  });

  describe('logs and stores nothing, and tells the gate no password or token', () => {
    const leaks = watchLeaks();

    const ROWS: ReadonlyArray<{ label: string; knock: DoorPassDeps['knock']; last: string }> = [
      {
        label: 'lets the tab in with a token',
        knock: async () => ({ kind: 'enter', token: MINTED }),
        last: 'door-passed',
      },
      {
        label: 'lets the tab in with none',
        knock: async () => ({ kind: 'enter' }),
        last: 'door-passed',
      },
      ...KEPT_OUT.map(({ outcome, why }) => ({
        label: `says ${why}`,
        knock: async () => outcome,
        last: 'door',
      })),
      ...FAILING.map(({ label, knock }) => ({
        label: `${label} with the password in the message`,
        knock,
        last: 'door',
      })),
    ];

    it.each(ROWS)('when the knock $label acs-18.3', async ({ knock, last }) => {
      const { pass, steps } = passOf(knock, { token: () => HELD });
      pass.knock(RIGHT);
      await settle();
      const reports = steps.flatMap((step) => (step[0] === 'report' ? [step[1]] : []));
      expect(reports.at(-1)?.kind).toBe(last);
      const told = JSON.stringify(reports);
      expect([RIGHT, HELD, MINTED].some((text) => told.includes(text))).toBe(false);
      expect(leaks.logged()).toBe(0);
      expect(leaks.stored()).toBe(0);
    });
  });
});
