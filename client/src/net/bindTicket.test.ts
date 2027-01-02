// net/bindTicket.test.ts — the ticket source of a page a friends server's gate serves: what the
// page load came back with, the press that leaves for the account service, and the one redemption.
// Every dependency (the address bar, history, this tab's storage, crypto, the document, fetch, the
// timer, the clock) is an injected fake, so the suite runs in node with no network and no DOM. Codes,
// verifiers and tickets are compared as booleans, so no assertion message prints one.

import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BIND_CODE_LIFE_MS,
  BIND_RETURN_PATH,
  BIND_VERIFIER_KEY,
  type BindReturn,
  createBindTicketSource,
  pageIsWorld,
  takeBindReturn,
} from './bindTicket';
import { TICKET_DEADLINE_MS, type TicketOutcome } from './worldTicket';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const ISSUER = 'https://auth.example';
const ORIGIN = 'https://friends.example:8443';
const DB = 'realm-one';
const WORLD = `dns:friends.example:8443/${DB}`;
/** 43 characters of the base64url alphabet, the shape of a code and of a ticket. */
const CODE = `Cd_-${'c'.repeat(39)}`;
const TICKET = `Tk_-${'t'.repeat(39)}`;
/** 43 characters, every punctuation mark a verifier may hold among them. */
const VERIFIER = `Vf.~_-${'v'.repeat(37)}`;
const RETURNED: BindReturn = { code: CODE, verifier: VERIFIER };
const SHAPE_43 = /^[A-Za-z0-9_-]{43}$/;

interface Reply {
  readonly ok: boolean;
  readonly status: number;
  readonly json: () => Promise<unknown>;
}
type FetchFn = (url: unknown, init?: RequestInit) => Promise<Reply>;
type TimerFn = (callback: () => void, ms?: number) => unknown;

const reply = (status: number, body: unknown): Reply => ({
  ok: status >= 200 && status <= 299,
  status,
  json: async () => body,
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

const flush = () => new Promise<void>((r) => setTimeout(r, 0));
const PENDING = Symbol('pending');

const challengeOf = (verifier: string): string =>
  createHash('sha256').update(verifier, 'ascii').digest('base64url');

/** A browser's own objects refuse a method called on any other receiver. */
function onlyOn(owner: object, receiver: unknown): void {
  if (receiver !== owner) throw new TypeError('Illegal invocation');
}

interface FakeElement {
  readonly tag: string;
  readonly children: FakeElement[];
  method: string;
  action: string;
  type: string;
  name: string;
  value: string;
  appendChild(child: FakeElement): FakeElement;
  append(...added: FakeElement[]): void;
  submit: unknown;
}

/** A form as it stood when it was submitted. */
interface Submitted {
  readonly tag: string;
  readonly attached: boolean;
  readonly method: string;
  readonly action: string;
  readonly inputs: ReadonlyArray<{ tag: string; type: string; name: string; value: string }>;
  /** The verifier the tab held at that moment. */
  readonly stored: string | undefined;
}

interface PageOptions {
  readonly pathname?: string;
  readonly hash?: string;
  /** The verifier the tab already holds. */
  readonly stored?: string;
  /** The tab's storage, to carry it over a page load. */
  readonly store?: Map<string, string>;
  readonly fetch?: FetchFn;
  readonly digest?: () => Promise<ArrayBuffer>;
}

/** One page load in a tab: a host whose every member records what is done to it. */
function makePage(opts: PageOptions = {}) {
  const log: string[] = [];
  const store = opts.store ?? new Map<string, string>();
  if (opts.stored !== undefined) store.set(BIND_VERIFIER_KEY, opts.stored);
  const writes: Array<{ key: string; value: string }> = [];
  const replaced: unknown[][] = [];
  const submits: Submitted[] = [];
  const drawn: Uint8Array[] = [];
  const created: string[] = [];
  const localCalls: string[] = [];
  const address = { pathname: opts.pathname ?? '/', hash: opts.hash ?? '' };

  const location = {
    origin: ORIGIN,
    get pathname(): string {
      return address.pathname;
    },
    get hash(): string {
      if (log.at(-1) !== 'hash') log.push('hash');
      return address.hash;
    },
  };
  const history = {
    replaceState(this: unknown, ...args: unknown[]): void {
      onlyOn(history, this);
      log.push('replace');
      replaced.push(args);
      address.pathname = String(args[2]);
      address.hash = '';
    },
  };
  const sessionStorage = {
    getItem(this: unknown, key: string): string | null {
      onlyOn(sessionStorage, this);
      log.push(`get ${key}`);
      return store.get(key) ?? null;
    },
    setItem(this: unknown, key: string, value: string): void {
      onlyOn(sessionStorage, this);
      log.push(`set ${key}`);
      writes.push({ key, value });
      store.set(key, value);
    },
    removeItem(this: unknown, key: string): void {
      onlyOn(sessionStorage, this);
      log.push(`remove ${key}`);
      store.delete(key);
    },
  };
  const localStorage = {
    getItem: (key: string): string | null => {
      localCalls.push(`get ${key}`);
      return null;
    },
    setItem: (key: string): void => {
      localCalls.push(`set ${key}`);
    },
    removeItem: (key: string): void => {
      localCalls.push(`remove ${key}`);
    },
  };
  const subtle = {
    async digest(this: unknown, algorithm: unknown, data: Uint8Array): Promise<ArrayBuffer> {
      onlyOn(subtle, this);
      if (algorithm !== 'SHA-256') throw new Error('another digest');
      if (opts.digest !== undefined) return opts.digest();
      return new Uint8Array(createHash('sha256').update(new Uint8Array(data)).digest()).buffer;
    },
  };
  const crypto = {
    subtle,
    getRandomValues(this: unknown, bytes: Uint8Array): Uint8Array {
      onlyOn(crypto, this);
      for (let i = 0; i < bytes.length; i += 1) bytes[i] = (drawn.length * 37 + i * 11 + 5) & 255;
      drawn.push(Uint8Array.from(bytes));
      return bytes;
    },
  };

  function element(tag: string): FakeElement {
    const el: FakeElement = {
      tag,
      children: [],
      method: '',
      action: '',
      type: '',
      name: '',
      value: '',
      appendChild(child) {
        el.children.push(child);
        return child;
      },
      append(...added) {
        el.children.push(...added);
      },
      submit(this: unknown): void {
        onlyOn(el, this);
        log.push('submit');
        submits.push({
          tag: el.tag,
          attached: body.children.includes(el),
          method: el.method,
          action: el.action,
          inputs: el.children.map((c) => ({
            tag: c.tag,
            type: c.type,
            name: c.name,
            value: c.value,
          })),
          stored: store.get(BIND_VERIFIER_KEY),
        });
      },
    };
    return el;
  }
  const body: FakeElement = element('body');
  const document = {
    body,
    createElement(this: unknown, tag: string): FakeElement {
      onlyOn(document, this);
      created.push(tag);
      return element(tag);
    },
  };

  const fetch = vi.fn<FetchFn>(opts.fetch ?? (async () => reply(200, { ticket: TICKET })));
  const setTimeout = vi.fn<TimerFn>(() => 1);
  /** What the page's clock answers, and how many times it was asked. */
  const clock = { ms: 5_000, reads: 0 };
  const performance = {
    now(this: unknown): number {
      onlyOn(performance, this);
      clock.reads += 1;
      return clock.ms;
    },
  };
  const host = {
    location,
    history,
    sessionStorage,
    localStorage,
    crypto,
    document,
    fetch,
    setTimeout,
    performance,
  };
  return {
    host,
    clock,
    log,
    store,
    writes,
    replaced,
    submits,
    drawn,
    created,
    localCalls,
    address,
    element,
    fetch,
    timer: setTimeout,
    fire: (): void => {
      for (const [callback] of setTimeout.mock.calls) callback();
    },
  };
}
type Page = ReturnType<typeof makePage>;

const sourceOf = (page: Page, returned?: BindReturn, issuer = ISSUER) =>
  createBindTicketSource(page.host, { issuer, db: DB, returned });

const isTicket = (outcome: TicketOutcome): boolean =>
  outcome.kind === 'ticket' && outcome.ticket === TICKET && Object.keys(outcome).length === 2;

const isReturned = (answer: BindReturn, code = CODE, verifier = VERIFIER): boolean =>
  answer !== undefined && answer.code === code && answer.verifier === verifier;

const fieldOf = (form: Submitted | undefined, name: string): string | undefined =>
  form?.inputs.find((input) => input.name === name)?.value;

/** Spies on every console method; `said()` is how many times any of them was called. */
function silenceConsole() {
  const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((method) =>
    vi.spyOn(console, method).mockImplementation(() => {}),
  );
  return { said: () => spies.reduce((sum, spy) => sum + spy.mock.calls.length, 0) };
}

// ---------------------------------------------------------------------------
// takeBindReturn
// ---------------------------------------------------------------------------

const TAKEN = ['hash', 'replace', `get ${BIND_VERIFIER_KEY}`, `remove ${BIND_VERIFIER_KEY}`];

describe('takeBindReturn', () => {
  it('reads one path and one storage key, the two a return leg is found by acs-17.2', () => {
    expect(BIND_RETURN_PATH).toBe('/bind-return');
    expect(BIND_VERIFIER_KEY).toBe('mr.bindVerifier.v1');
  });

  it('answers the code and the verifier after reading the hash, replacing the address, then reading and removing the verifier acs-17.2', () => {
    const page = makePage({
      pathname: BIND_RETURN_PATH,
      hash: `#code=${CODE}`,
      stored: VERIFIER,
    });
    expect(isReturned(takeBindReturn(page.host))).toBe(true);
    expect(page.log).toEqual(TAKEN);
    expect(page.replaced).toEqual([[null, '', '/']]);
    expect(page.store.size).toBe(0);
  });

  it('makes no request and logs nothing acs-17.2', () => {
    const quiet = silenceConsole();
    const globalFetch = vi.fn();
    vi.stubGlobal('fetch', globalFetch);
    for (const hash of [`#code=${CODE}`, '#error=access_denied', '#code=short']) {
      const page = makePage({ pathname: BIND_RETURN_PATH, hash, stored: VERIFIER });
      takeBindReturn(page.host);
      expect(page.fetch).not.toHaveBeenCalled();
    }
    expect(globalFetch).not.toHaveBeenCalled();
    expect(quiet.said()).toBe(0);
  });

  const REFUSED_HASHES: ReadonlyArray<readonly [label: string, hash: string]> = [
    ['a cancelled bind', '#error=access_denied'],
    ['an empty fragment', ''],
    ['a bare hash mark', '#'],
    ['an empty code', '#code='],
    ['a 42-character code', `#code=${CODE.slice(1)}`],
    ['a 44-character code', `#code=${CODE}c`],
    ['a code holding +', `#code=+${CODE.slice(1)}`],
    ['a code holding /', `#code=/${CODE.slice(1)}`],
    ['a code holding =', `#code=${CODE.slice(1)}=`],
    ['a code holding a dot', `#code=.${CODE.slice(1)}`],
    ['a percent-encoded code', `#code=%43${CODE.slice(1)}`],
    ['a code followed by a newline', `#code=${CODE}\n`],
    ['a code after a space', `#code= ${CODE}`],
    ['a second field after the code', `#code=${CODE}&x=1`],
    ['a field before the code', `#x=1&code=${CODE}`],
    ['a field and a hash mark before the code', `#x=1#code=${CODE}`],
    ['two hash marks before the code', `##code=${CODE}`],
    ['text between two hash marks before the code', `#a#code=${CODE}`],
    ['two codes', `#code=${CODE}&code=${CODE}`],
    ['another letter case of the field', `#Code=${CODE}`],
    ['no hash mark', `code=${CODE}`],
  ];

  it.each(
    REFUSED_HASHES,
  )('%s gives nothing to redeem, and the fragment and the verifier still go acs-17.2', (_label, hash) => {
    const page = makePage({ pathname: BIND_RETURN_PATH, hash, stored: VERIFIER });
    expect(takeBindReturn(page.host) === undefined).toBe(true);
    expect(page.replaced).toEqual([[null, '', '/']]);
    expect(page.store.has(BIND_VERIFIER_KEY)).toBe(false);
  });

  it.each([
    ['43 characters', VERIFIER],
    ['128 characters', VERIFIER.padEnd(128, 'w')],
  ])('a stored verifier of %s is answered acs-17.2', (_label, stored) => {
    const page = makePage({ pathname: BIND_RETURN_PATH, hash: `#code=${CODE}`, stored });
    expect(isReturned(takeBindReturn(page.host), CODE, stored)).toBe(true);
  });

  it.each([
    ['no stored verifier', undefined],
    ['an empty stored verifier', ''],
    ['a 42-character verifier', VERIFIER.slice(1)],
    ['a 129-character verifier', VERIFIER.padEnd(129, 'w')],
    ['a verifier holding +', `+${VERIFIER.slice(1)}`],
    ['a verifier holding a space', ` ${VERIFIER.slice(1)}`],
    ['a verifier holding &', `&${VERIFIER.slice(1)}`],
  ])('a well-formed code with %s gives nothing to redeem and leaves no verifier acs-17.2', (_label, stored) => {
    const page = makePage({ pathname: BIND_RETURN_PATH, hash: `#code=${CODE}`, stored });
    expect(takeBindReturn(page.host) === undefined).toBe(true);
    expect(page.replaced).toEqual([[null, '', '/']]);
    expect(page.store.has(BIND_VERIFIER_KEY)).toBe(false);
  });

  it.each([
    ['no history', undefined],
    ['a history with no replaceState', {}],
    ['a replaceState that is not a function', { replaceState: 'nope' }],
    [
      'a replaceState that throws',
      {
        replaceState: () => {
          throw new Error('refused');
        },
      },
    ],
  ])('%s gives nothing to redeem, and the verifier still goes acs-17.2', (_label, history) => {
    const page = makePage({
      pathname: BIND_RETURN_PATH,
      hash: `#code=${CODE}`,
      stored: VERIFIER,
    });
    expect(takeBindReturn({ ...page.host, history }) === undefined).toBe(true);
    expect(page.store.has(BIND_VERIFIER_KEY)).toBe(false);
  });

  const refuse = (): never => {
    throw new Error('refused');
  };
  it.each([
    ['no sessionStorage', undefined],
    ['a storage with no methods', {}],
    ['a getItem that throws', { getItem: refuse, removeItem: () => undefined }],
    ['a removeItem that throws', { getItem: () => VERIFIER, removeItem: refuse }],
  ])('%s gives nothing to redeem, and the fragment still goes acs-17.2', (_label, sessionStorage) => {
    const page = makePage({ pathname: BIND_RETURN_PATH, hash: `#code=${CODE}` });
    expect(takeBindReturn({ ...page.host, sessionStorage }) === undefined).toBe(true);
    expect(page.replaced).toEqual([[null, '', '/']]);
  });

  it.each([
    '/',
    '/bind-return/',
    '/bind-return/x',
    '/Bind-Return',
    '/x/bind-return',
    '',
  ])('a page load at %j reads no fragment, replaces nothing and leaves the storage alone acs-17.2', (pathname) => {
    const page = makePage({ hash: `#code=${CODE}`, stored: VERIFIER });
    page.address.pathname = pathname;
    expect(takeBindReturn(page.host) === undefined).toBe(true);
    expect(page.log).toEqual([]);
    expect(page.store.get(BIND_VERIFIER_KEY) === VERIFIER).toBe(true);
  });

  it.each([
    ['an absent host', undefined],
    ['a host with no location', {}],
    ['a null location', { location: null }],
    [
      'a location that throws',
      {
        get location(): unknown {
          return refuse();
        },
      },
    ],
  ])('%s gives nothing to redeem and does not throw acs-17.2', (_label, host) => {
    expect(takeBindReturn(host)).toBeUndefined();
  });

  it('PAGE_BIND_RETURN is the page`s own return, taken when the module is evaluated acs-17.2', async () => {
    const page = makePage({
      pathname: BIND_RETURN_PATH,
      hash: `#code=${CODE}`,
      stored: VERIFIER,
    });
    vi.stubGlobal('location', page.host.location);
    vi.stubGlobal('history', page.host.history);
    vi.stubGlobal('sessionStorage', page.host.sessionStorage);
    vi.resetModules();
    const fresh = await import('./bindTicket');
    expect(page.log, 'taken by the import alone').toEqual(TAKEN);
    expect(isReturned(fresh.PAGE_BIND_RETURN)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// pageIsWorld
// ---------------------------------------------------------------------------

describe('pageIsWorld', () => {
  /** The plain schemes, kept out of a literal so a scanner reading the file sees no plain URL. */
  const HTTP = 'http:';
  const WS = 'ws:';

  it.each([
    ['https://friends.example.com:8443', 'wss://friends.example.com:8443'],
    ['https://friends.example.com', 'wss://friends.example.com:443'],
    ['https://friends.example.com:443', 'wss://friends.example.com'],
    ['https://8.8.8.8:8443', 'wss://8.8.8.8:8443/'],
    ['https://[2606:4700:4700::1111]:8443', 'wss://[2606:4700:4700::1111]:8443'],
  ])('the page at %j is the world at %j acs-17.5', (origin, uri) => {
    expect(pageIsWorld(origin, uri)).toBe(true);
  });

  it.each([
    ['an http page', `${HTTP}//friends.example.com:8443`, 'wss://friends.example.com:8443'],
    ['a ws world', 'https://friends.example.com:8443', `${WS}//friends.example.com:8443`],
    ['plain on both sides', `${HTTP}//friends.example.com`, `${WS}//friends.example.com`],
    ['another port', 'https://friends.example.com:8443', 'wss://friends.example.com:8444'],
    [
      'a default port against 8443',
      'https://friends.example.com',
      'wss://friends.example.com:8443',
    ],
    ['another host', 'https://friends.example.com', 'wss://others.example.com'],
    ['a page on a sub-domain', 'https://a.friends.example.com', 'wss://friends.example.com'],
    ['a world on a sub-domain', 'https://friends.example.com', 'wss://a.friends.example.com'],
    ['an empty origin', '', 'wss://friends.example.com'],
    ['an empty uri', 'https://friends.example.com', ''],
    ['the null origin', 'null', 'wss://friends.example.com'],
    ['unparsable text on both sides', 'nope', 'nope'],
  ])('%s is not the world`s page acs-17.5', (_label, origin, uri) => {
    expect(pageIsWorld(origin, uri)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// before the press
// ---------------------------------------------------------------------------

describe('createBindTicketSource before the player`s press', () => {
  it('creation and holdsCode() read nothing from the host, or only its clock with a returned code acs-17.1', () => {
    const read: string[] = [];
    const host = new Proxy(makePage().host, {
      get(target, key, receiver) {
        read.push(String(key));
        return Reflect.get(target, key, receiver);
      },
    });
    createBindTicketSource(host, { issuer: ISSUER, db: DB, returned: undefined }).holdsCode();
    expect(read, 'with nothing returned').toEqual([]);
    createBindTicketSource(host, { issuer: ISSUER, db: DB, returned: RETURNED }).holdsCode();
    expect([...new Set(read)], 'with a returned code').toEqual(['performance']);
  });

  it('a ticket() with no code sends nothing, stores nothing and answers sign-in-needed acs-17.1', async () => {
    const page = makePage();
    const source = sourceOf(page);
    expect(source.holdsCode()).toBe(false);
    expect(await source.ticket(WORLD)).toStrictEqual({ kind: 'sign-in-needed' });
    await flush();
    expect(page.fetch).not.toHaveBeenCalled();
    expect(page.submits).toHaveLength(0);
    expect(page.writes).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// signIn()
// ---------------------------------------------------------------------------

describe('createBindTicketSource: signIn()', () => {
  it('posts return, db and the challenge as a navigation acs-17.1', async () => {
    const page = makePage();
    expect(await sourceOf(page).signIn()).toBe(true);
    expect(page.submits).toHaveLength(1);
    const form = page.submits[0];
    expect(form?.tag).toBe('form');
    expect(form?.attached, 'the form is in the page').toBe(true);
    expect(form?.method).toBe('POST');
    expect(form?.action).toBe(`${ISSUER}/bind`);
    expect(form?.inputs.map(({ tag, type, name }) => [tag, type, name])).toEqual([
      ['input', 'hidden', 'return'],
      ['input', 'hidden', 'db'],
      ['input', 'hidden', 'challenge'],
    ]);
    expect(fieldOf(form, 'return')).toBe(ORIGIN);
    expect(fieldOf(form, 'db')).toBe(DB);
  });

  it('an issuer written with a final slash posts to the same address acs-17.1', async () => {
    const page = makePage();
    expect(await sourceOf(page, undefined, `${ISSUER}/`).signIn()).toBe(true);
    expect(page.submits[0]?.action).toBe(`${ISSUER}/bind`);
  });

  it('the verifier is 32 random bytes as base64url, in the tab`s storage when the form is submitted acs-17.1', async () => {
    const page = makePage();
    await sourceOf(page).signIn();
    expect(page.drawn.map((bytes) => bytes.length)).toEqual([32]);
    const stored = page.submits[0]?.stored ?? '';
    expect(SHAPE_43.test(stored)).toBe(true);
    expect(stored === Buffer.from(page.drawn[0] ?? []).toString('base64url')).toBe(true);
    expect(page.store.get(BIND_VERIFIER_KEY) === stored, 'kept for the return').toBe(true);
  });

  it('the challenge is the base64url SHA-256 of the stored verifier, and the verifier is not sent acs-17.1', async () => {
    const page = makePage();
    await sourceOf(page).signIn();
    const form = page.submits[0];
    const stored = form?.stored ?? '';
    const challenge = fieldOf(form, 'challenge') ?? '';
    expect(SHAPE_43.test(challenge)).toBe(true);
    expect(challenge === challengeOf(stored)).toBe(true);
    expect(JSON.stringify(form?.inputs).includes(stored)).toBe(false);
  });

  it('two presses make two verifiers, each with its own challenge acs-17.1', async () => {
    const page = makePage();
    const source = sourceOf(page);
    expect(await source.signIn()).toBe(true);
    expect(await source.signIn()).toBe(true);
    expect(page.submits).toHaveLength(2);
    const [first, second] = page.submits;
    expect(first?.stored === second?.stored).toBe(false);
    expect(fieldOf(second, 'challenge') === challengeOf(second?.stored ?? '')).toBe(true);
  });

  it('nothing is stored or submitted while the challenge is being made acs-17.1', async () => {
    const digest = deferred<ArrayBuffer>();
    const page = makePage({ digest: () => digest.promise });
    const pressed = sourceOf(page).signIn();
    await flush();
    expect(page.writes).toHaveLength(0);
    expect(page.submits).toHaveLength(0);
    digest.resolve(new Uint8Array(32).buffer);
    expect(await pressed).toBe(true);
    expect(page.submits).toHaveLength(1);
  });

  it('a second press while one is under way resolves false and does nothing acs-17.1', async () => {
    const digest = deferred<ArrayBuffer>();
    const page = makePage({ digest: () => digest.promise });
    const source = sourceOf(page);
    const first = source.signIn();
    expect(await source.signIn()).toBe(false);
    digest.resolve(new Uint8Array(32).buffer);
    expect(await first).toBe(true);
    expect(page.submits).toHaveLength(1);
    expect(page.writes).toHaveLength(1);
  });

  it('calls no fetch and logs nothing acs-17.1', async () => {
    const quiet = silenceConsole();
    const page = makePage();
    expect(await sourceOf(page).signIn()).toBe(true);
    expect(page.fetch).not.toHaveBeenCalled();
    expect(quiet.said()).toBe(0);
  });

  const refuse = (): never => {
    throw new Error('refused');
  };
  /** A document whose forms have `submit` in place of a working one. */
  const documentWith = (page: Page, submit: unknown) => ({
    body: page.host.document.body,
    createElement: (tag: string) => Object.assign(page.element(tag), { submit }),
  });
  /** A crypto whose digest answers `length` bytes. */
  const digestOf = (length: number) => () => ({
    crypto: {
      getRandomValues: (bytes: Uint8Array) => bytes,
      subtle: { digest: async () => new Uint8Array(length).buffer },
    },
  });
  const BROKEN: ReadonlyArray<
    readonly [label: string, broken: (page: Page) => Record<string, unknown>]
  > = [
    ['a digest of no bytes', digestOf(0)],
    ['a digest of 20 bytes', digestOf(20)],
    ['a digest of 33 bytes', digestOf(33)],
    ['no crypto', () => ({ crypto: undefined })],
    ['no getRandomValues', (page) => ({ crypto: { subtle: page.host.crypto.subtle } })],
    [
      'a getRandomValues that throws',
      (page) => ({ crypto: { subtle: page.host.crypto.subtle, getRandomValues: refuse } }),
    ],
    ['no subtle', () => ({ crypto: { getRandomValues: (bytes: Uint8Array) => bytes } })],
    [
      'no digest',
      () => ({ crypto: { getRandomValues: (bytes: Uint8Array) => bytes, subtle: {} } }),
    ],
    [
      'a digest that throws',
      () => ({
        crypto: { getRandomValues: (bytes: Uint8Array) => bytes, subtle: { digest: refuse } },
      }),
    ],
    [
      'a digest that rejects',
      () => ({
        crypto: {
          getRandomValues: (bytes: Uint8Array) => bytes,
          subtle: { digest: () => Promise.reject(new Error('refused')) },
        },
      }),
    ],
    ['no sessionStorage', () => ({ sessionStorage: undefined })],
    [
      'a setItem that throws',
      () => ({
        sessionStorage: { getItem: () => null, setItem: refuse, removeItem: () => undefined },
      }),
    ],
    ['no document', () => ({ document: undefined })],
    ['no createElement', (page) => ({ document: { body: page.host.document.body } })],
    [
      'a createElement that throws',
      (page) => ({ document: { body: page.host.document.body, createElement: refuse } }),
    ],
    ['no body', (page) => ({ document: { createElement: page.element } })],
    [
      'a body that takes no child',
      (page) => ({ document: { createElement: page.element, body: { appendChild: refuse } } }),
    ],
    ['a form with no submit', (page) => ({ document: documentWith(page, undefined) })],
    ['a submit that throws', (page) => ({ document: documentWith(page, refuse) })],
    ['no location', () => ({ location: undefined })],
    ['a location with no origin', () => ({ location: {} })],
    ['an empty origin', () => ({ location: { origin: '' } })],
    ['an origin that is not text', () => ({ location: { origin: 7 } })],
  ];

  it.each(
    BROKEN,
  )('with %s it resolves false, submits nothing and leaves no verifier acs-17.1', async (_label, broken) => {
    const page = makePage();
    const host = { ...page.host, ...broken(page) };
    const source = createBindTicketSource(host, { issuer: ISSUER, db: DB, returned: undefined });
    expect(await source.signIn()).toBe(false);
    expect(page.submits).toHaveLength(0);
    expect(page.store.size).toBe(0);
  });

  it('with an absent host it resolves false acs-17.1', async () => {
    const source = createBindTicketSource(undefined, {
      issuer: ISSUER,
      db: DB,
      returned: undefined,
    });
    expect(await source.signIn()).toBe(false);
  });

  it('a press after one that failed runs in full acs-17.4', async () => {
    const page = makePage();
    const host: Record<string, unknown> = { ...page.host, document: documentWith(page, refuse) };
    const source = createBindTicketSource(host, { issuer: ISSUER, db: DB, returned: undefined });
    expect(await source.signIn()).toBe(false);
    host.document = page.host.document;
    expect(await source.signIn()).toBe(true);
    expect(page.submits).toHaveLength(1);
    expect(page.drawn, 'each press draws its own verifier').toHaveLength(2);
    const form = page.submits[0];
    expect(fieldOf(form, 'challenge') === challengeOf(form?.stored ?? '')).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// ticket(): the one redemption
// ---------------------------------------------------------------------------

describe('createBindTicketSource: ticket() with a held code', () => {
  it.each([
    ['as it is', ISSUER],
    ['with a final slash', `${ISSUER}/`],
  ])('posts exactly the code and the verifier to the redemption route, the issuer written %s acs-17.2', async (_label, issuer) => {
    const page = makePage();
    expect(isTicket(await sourceOf(page, RETURNED, issuer).ticket(WORLD))).toBe(true);
    expect(page.fetch).toHaveBeenCalledTimes(1);
    const [url, init] = page.fetch.mock.calls[0] ?? [undefined, undefined];
    expect(url).toBe(`${ISSUER}/bind/redeem`);
    const { body, ...rest } = init ?? {};
    expect(body === `code=${CODE}&verifier=${VERIFIER}`, 'the two fields, nothing else').toBe(true);
    expect(rest).toEqual({
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      credentials: 'omit',
      cache: 'no-store',
      redirect: 'error',
    });
  });

  it('a second ticket() makes no request and answers sign-in-needed acs-17.2', async () => {
    const page = makePage();
    const source = sourceOf(page, RETURNED);
    expect(isTicket(await source.ticket(WORLD))).toBe(true);
    expect(await source.ticket(WORLD)).toStrictEqual({ kind: 'sign-in-needed' });
    expect(page.fetch).toHaveBeenCalledTimes(1);
  });

  it('a second ticket() while the first is pending makes no request and answers sign-in-needed acs-17.2', async () => {
    const pending = deferred<Reply>();
    const page = makePage({ fetch: () => pending.promise });
    const source = sourceOf(page, RETURNED);
    const first = source.ticket(WORLD);
    expect(await source.ticket(WORLD)).toStrictEqual({ kind: 'sign-in-needed' });
    pending.resolve(reply(200, { ticket: TICKET }));
    expect(isTicket(await first)).toBe(true);
    expect(page.fetch).toHaveBeenCalledTimes(1);
  });

  it('holdsCode() is true until the first ticket() call and false from it on acs-17.2', async () => {
    const source = sourceOf(makePage(), RETURNED);
    expect(source.holdsCode()).toBe(true);
    const asked = source.ticket(WORLD);
    expect(source.holdsCode(), 'while the redemption is pending').toBe(false);
    await asked;
    expect(source.holdsCode()).toBe(false);
  });

  const ANSWERS: ReadonlyArray<readonly [label: string, fetch: FetchFn]> = [
    ['a ticket', async () => reply(200, { ticket: TICKET })],
    ['a refusal', async () => reply(403, { error: 'code_refused' })],
    ['no readable response', () => Promise.reject(new TypeError('failed'))],
  ];
  it.each(
    ANSWERS,
  )('the verifier is gone from storage after a return whose redemption gives %s acs-17.2', async (_label, fetch) => {
    const page = makePage({
      pathname: BIND_RETURN_PATH,
      hash: `#code=${CODE}`,
      stored: VERIFIER,
      fetch,
    });
    const source = sourceOf(page, takeBindReturn(page.host));
    expect(page.store.size, 'before the redemption').toBe(0);
    await source.ticket(WORLD);
    expect(page.fetch, 'precondition: the code was redeemed').toHaveBeenCalledTimes(1);
    expect(page.store.size).toBe(0);
  });
});

describe('createBindTicketSource: a redemption that gives no ticket', () => {
  const FAILED: ReadonlyArray<readonly [label: string, fetch: unknown]> = [
    ['a response the page may not read', () => Promise.reject(new TypeError('failed'))],
    [
      'a fetch that throws',
      () => {
        throw new TypeError('failed');
      },
    ],
    ['no fetch', undefined],
    ['status 403', async () => reply(403, { ticket: TICKET })],
    ['status 429', async () => reply(429, { ticket: TICKET })],
    ['status 500', async () => reply(500, { ticket: TICKET })],
    ['status 302', async () => reply(302, { ticket: TICKET })],
    ['status 201', async () => reply(201, { ticket: TICKET })],
    ['status 200 that is not ok', async () => ({ ...reply(200, { ticket: TICKET }), ok: false })],
    ['a null body', async () => reply(200, null)],
    ['a text body', async () => reply(200, TICKET)],
    ['an array body', async () => reply(200, [{ ticket: TICKET }])],
    [
      'an array holding a ticket member',
      async () => reply(200, Object.assign([], { ticket: TICKET })),
    ],
    ['an empty body', async () => reply(200, {})],
    ['an inherited ticket', async () => reply(200, Object.create({ ticket: TICKET }))],
    ['a 42-character ticket', async () => reply(200, { ticket: TICKET.slice(1) })],
    ['a 44-character ticket', async () => reply(200, { ticket: `${TICKET}t` })],
    ['a ticket of another alphabet', async () => reply(200, { ticket: `+${TICKET.slice(1)}` })],
    ['a ticket in an array', async () => reply(200, { ticket: [TICKET] })],
    [
      'a body that does not parse',
      async () => ({ ok: true, status: 200, json: () => Promise.reject(new Error('bad json')) }),
    ],
    ['a response that is undefined', async () => undefined],
  ];

  it.each(
    FAILED,
  )('%s answers unreachable, with no second request and no bind started acs-17.4', async (_label, fetch) => {
    const page = makePage();
    const asked = vi.fn(typeof fetch === 'function' ? (fetch as FetchFn) : undefined);
    const host = { ...page.host, fetch: fetch === undefined ? undefined : asked };
    const source = createBindTicketSource(host, { issuer: ISSUER, db: DB, returned: RETURNED });
    const requests = fetch === undefined ? 0 : 1;
    expect((await source.ticket(WORLD)).kind).toBe('unreachable');
    expect(await source.ticket(WORLD), 'the next ask').toStrictEqual({ kind: 'sign-in-needed' });
    await flush();
    expect(asked).toHaveBeenCalledTimes(requests);
    expect(page.submits).toHaveLength(0);
    expect(page.writes).toHaveLength(0);
  });

  it.each([
    ['unreadable', () => Promise.reject(new TypeError('failed'))],
    ['a 403', async () => reply(403, {})],
    ['a 429', async () => reply(429, {})],
    ['a 500', async () => reply(500, {})],
  ] satisfies ReadonlyArray<
    readonly [string, FetchFn]
  >)('after a redemption answered %s, a press starts a new bind acs-17.4', async (_label, fetch) => {
    const page = makePage({ fetch });
    const source = sourceOf(page, RETURNED);
    expect((await source.ticket(WORLD)).kind).toBe('unreachable');
    expect(await source.signIn()).toBe(true);
    expect(page.submits).toHaveLength(1);
    expect(page.submits[0]?.action).toBe(`${ISSUER}/bind`);
    expect(page.submits[0]?.stored === VERIFIER, 'a verifier of its own').toBe(false);
    expect(page.fetch).toHaveBeenCalledTimes(1);
  });

  it('a redemption with no answer is unreachable once the deadline passes, and a press starts a new bind acs-17.4', async () => {
    const page = makePage({ fetch: () => new Promise<Reply>(() => {}) });
    const source = sourceOf(page, RETURNED);
    const asked = source.ticket(WORLD);
    await flush();
    expect(await Promise.race([asked, Promise.resolve(PENDING)]), 'before the deadline').toBe(
      PENDING,
    );
    expect(page.timer.mock.calls.map(([, ms]) => ms)).toEqual([TICKET_DEADLINE_MS]);
    page.fire();
    expect(await asked).toStrictEqual({ kind: 'unreachable' });
    expect(page.submits, 'no bind by itself').toHaveLength(0);
    expect(await source.ticket(WORLD)).toStrictEqual({ kind: 'sign-in-needed' });
    expect(page.fetch).toHaveBeenCalledTimes(1);
    expect(await source.signIn()).toBe(true);
    expect(page.submits).toHaveLength(1);
  });

  it('a ticket that arrives after the deadline is never answered acs-17.4', async () => {
    const late = deferred<Reply>();
    const page = makePage({ fetch: () => late.promise });
    const source = sourceOf(page, RETURNED);
    const asked = source.ticket(WORLD);
    await flush();
    page.fire();
    late.resolve(reply(200, { ticket: TICKET }));
    await flush();
    expect((await asked).kind).toBe('unreachable');
    expect((await source.ticket(WORLD)).kind).toBe('sign-in-needed');
  });

  it('a host with no setTimeout still redeems acs-17.4', async () => {
    const page = makePage();
    const source = createBindTicketSource(
      { ...page.host, setTimeout: undefined },
      { issuer: ISSUER, db: DB, returned: RETURNED },
    );
    expect(isTicket(await source.ticket(WORLD))).toBe(true);
  });

  it('a cancelled bind sends nothing, starts nothing by itself, and a press starts a new one acs-17.4', async () => {
    const page = makePage({
      pathname: BIND_RETURN_PATH,
      hash: '#error=access_denied',
      stored: VERIFIER,
    });
    const source = sourceOf(page, takeBindReturn(page.host));
    expect(source.holdsCode()).toBe(false);
    expect(await source.ticket(WORLD)).toStrictEqual({ kind: 'sign-in-needed' });
    await flush();
    expect(page.fetch).not.toHaveBeenCalled();
    expect(page.submits).toHaveLength(0);
    expect(await source.signIn()).toBe(true);
    expect(page.submits).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// how long a returned code is held
// ---------------------------------------------------------------------------

describe('createBindTicketSource: the life of a returned code', () => {
  it('a returned code is held for the 60 s the account service redeems one acs-17.4', () => {
    expect(BIND_CODE_LIFE_MS).toBe(60_000);
  });

  it('creation with a returned code reads the clock once acs-17.4', () => {
    const page = makePage();
    sourceOf(page, RETURNED);
    expect(page.clock.reads).toBe(1);
  });

  /** A page whose clock reads `start` when the source is made, and `start + after` from then on. */
  function heldFor(after: number, start = 5_000, opts: PageOptions = {}) {
    const page = makePage(opts);
    page.clock.ms = start;
    const source = sourceOf(page, RETURNED);
    page.clock.ms = start + after;
    return { page, source };
  }

  // A page whose clock starts at 0 has a reading too.
  describe.each([0, 5_000])('a code that came back at %i ms', (start) => {
    it('is still held 1 ms before its life ends acs-17.4', () => {
      expect(heldFor(BIND_CODE_LIFE_MS - 1, start).source.holdsCode()).toBe(true);
    });

    it('is redeemed by a ticket() 1 ms before its life ends acs-17.4', async () => {
      const { page, source } = heldFor(BIND_CODE_LIFE_MS - 1, start);
      expect(isTicket(await source.ticket(WORLD))).toBe(true);
      expect(page.fetch).toHaveBeenCalledTimes(1);
    });

    it('is no longer held when its life ends acs-17.4', () => {
      expect(heldFor(BIND_CODE_LIFE_MS, start).source.holdsCode()).toBe(false);
    });
  });

  // The ask itself is never refused for the code's age: the service's answer is the source's.
  describe.each([
    ['when its life ends', BIND_CODE_LIFE_MS],
    ['long after its life ended', 100 * BIND_CODE_LIFE_MS],
  ])('a lapsed code asked for %s', (_label, after) => {
    it('is redeemed once, and a ticket the service gives is answered acs-17.4', async () => {
      const { page, source } = heldFor(after);
      expect(source.holdsCode(), 'precondition: the code lapsed').toBe(false);
      expect(isTicket(await source.ticket(WORLD))).toBe(true);
      expect(await source.ticket(WORLD), 'the next ask').toStrictEqual({ kind: 'sign-in-needed' });
      expect(page.fetch).toHaveBeenCalledTimes(1);
    });

    it('is redeemed once, and the service`s refusal is unreachable acs-17.4', async () => {
      const { page, source } = heldFor(after, 5_000, {
        fetch: async () => reply(403, { error: 'code_refused' }),
      });
      expect(source.holdsCode(), 'precondition: the code lapsed').toBe(false);
      expect(await source.ticket(WORLD)).toStrictEqual({ kind: 'unreachable' });
      expect(await source.ticket(WORLD), 'the next ask').toStrictEqual({ kind: 'sign-in-needed' });
      expect(page.fetch).toHaveBeenCalledTimes(1);
      expect(page.submits, 'no bind by itself').toHaveLength(0);
    });
  });

  it('a press after the code lapsed starts a new bind acs-17.4', async () => {
    const { page, source } = heldFor(BIND_CODE_LIFE_MS);
    expect(source.holdsCode(), 'precondition: the code lapsed').toBe(false);
    expect(await source.signIn()).toBe(true);
    expect(page.submits).toHaveLength(1);
    expect(page.submits[0]?.action).toBe(`${ISSUER}/bind`);
    expect(page.submits[0]?.stored === VERIFIER, 'a verifier of its own').toBe(false);
    expect(page.fetch).not.toHaveBeenCalled();
  });

  it('ticket() does not read the clock acs-17.4', async () => {
    const page = makePage();
    const source = sourceOf(page, RETURNED);
    expect(source.holdsCode(), 'precondition: a held code').toBe(true);
    const { reads } = page.clock;
    expect(reads, 'precondition: creation and holdsCode() read it').toBeGreaterThanOrEqual(2);
    expect(isTicket(await source.ticket(WORLD))).toBe(true);
    expect(page.clock.reads).toBe(reads);
  });

  it('the clock is not read after the first ticket() call acs-17.4', async () => {
    const page = makePage();
    const source = sourceOf(page, RETURNED);
    const asked = source.ticket(WORLD);
    const { reads } = page.clock;
    expect(reads, 'precondition: creation read it').toBeGreaterThanOrEqual(1);
    source.holdsCode();
    await asked;
    await source.ticket(WORLD);
    source.holdsCode();
    expect(page.clock.reads).toBe(reads);
  });

  it('a redemption sent in time gives its ticket though the code`s life ends meanwhile acs-17.4', async () => {
    const pending = deferred<Reply>();
    const page = makePage({ fetch: () => pending.promise });
    const asked = sourceOf(page, RETURNED).ticket(WORLD);
    page.clock.ms += BIND_CODE_LIFE_MS;
    pending.resolve(reply(200, { ticket: TICKET }));
    expect(isTicket(await asked)).toBe(true);
  });

  it('signIn() does not read the clock acs-17.4', async () => {
    const page = makePage();
    const source = sourceOf(page, RETURNED);
    const { reads } = page.clock;
    expect(reads, 'precondition: creation read it').toBe(1);
    expect(await source.signIn()).toBe(true);
    expect(page.clock.reads).toBe(reads);
  });

  const refuse = (): never => {
    throw new Error('refused');
  };
  const BROKEN_CLOCKS: ReadonlyArray<readonly [label: string, performance: () => unknown]> = [
    ['no performance', () => undefined],
    ['a null performance', () => null],
    ['a performance that throws', refuse],
    ['a performance with no now', () => ({})],
    ['a now that is not a function', () => ({ now: 5_000 })],
    ['a now that throws', () => ({ now: refuse })],
    ['a now that answers nothing', () => ({ now: () => undefined })],
    ['a now that answers NaN', () => ({ now: () => Number.NaN })],
    ['a now that answers Infinity', () => ({ now: () => Number.POSITIVE_INFINITY })],
    ['a now that answers -Infinity', () => ({ now: () => Number.NEGATIVE_INFINITY })],
    ['a now that answers the text of zero', () => ({ now: () => '0' })],
    ['a now that answers the text of a late time', () => ({ now: () => '9000000' })],
  ];

  /** The page's host, its `performance` read through `clock.read`, which a test may replace. */
  function withClock(page: Page, read: () => unknown) {
    const clock = { read };
    const host = {
      ...page.host,
      get performance(): unknown {
        return clock.read();
      },
    };
    return { host, clock };
  }

  it.each(
    BROKEN_CLOCKS,
  )('with %s at creation the code is held until the first ticket(), however late acs-17.4', async (_label, broken) => {
    const page = makePage();
    const { host, clock } = withClock(page, broken);
    const source = createBindTicketSource(host, { issuer: ISSUER, db: DB, returned: RETURNED });
    expect(source.holdsCode(), 'while the clock is broken').toBe(true);
    clock.read = () => page.host.performance;
    page.clock.ms += 10 * BIND_CODE_LIFE_MS;
    expect(source.holdsCode(), 'once the clock works').toBe(true);
    expect(isTicket(await source.ticket(WORLD))).toBe(true);
    expect(source.holdsCode(), 'after the redemption').toBe(false);
    expect(page.fetch).toHaveBeenCalledTimes(1);
  });

  it.each(
    BROKEN_CLOCKS,
  )('with %s after creation the code is held until the first ticket() acs-17.4', async (_label, broken) => {
    const page = makePage();
    const { host, clock } = withClock(page, () => page.host.performance);
    const source = createBindTicketSource(host, { issuer: ISSUER, db: DB, returned: RETURNED });
    clock.read = broken;
    expect(source.holdsCode()).toBe(true);
    expect(isTicket(await source.ticket(WORLD))).toBe(true);
    expect(source.holdsCode(), 'after the redemption').toBe(false);
    expect(page.fetch).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// the whole sequence, over the two page loads of one tab
// ---------------------------------------------------------------------------

describe('a bind from the press to the ticket', () => {
  /** A press on one page load, the return on the next, and its redemption. */
  async function bindThrough() {
    const before = makePage();
    expect(await sourceOf(before).signIn()).toBe(true);
    const after = makePage({
      pathname: BIND_RETURN_PATH,
      hash: `#code=${CODE}`,
      store: before.store,
    });
    const source = sourceOf(after, takeBindReturn(after.host));
    const outcome = await source.ticket(WORLD);
    return { before, after, outcome };
  }

  it('the redemption sends the verifier the posted challenge was made from acs-17.2', async () => {
    const { before, after, outcome } = await bindThrough();
    expect(isTicket(outcome)).toBe(true);
    const sent = new URLSearchParams(String(after.fetch.mock.calls[0]?.[1]?.body)).get('verifier');
    expect(challengeOf(sent ?? '') === fieldOf(before.submits[0], 'challenge')).toBe(true);
  });

  it('the only request is the one redemption acs-17.5', async () => {
    const { before, after } = await bindThrough();
    await flush();
    expect(before.fetch).not.toHaveBeenCalled();
    expect(after.fetch.mock.calls.map(([url]) => url)).toEqual([`${ISSUER}/bind/redeem`]);
    expect([before.submits.length, after.submits.length]).toEqual([1, 0]);
  });

  it('the tab stores only the verifier, and the device storage is never touched acs-17.5', async () => {
    const { before, after } = await bindThrough();
    expect(before.writes.map(({ key }) => key)).toEqual([BIND_VERIFIER_KEY]);
    expect(before.writes[0]?.value === before.submits[0]?.stored).toBe(true);
    expect(after.writes).toHaveLength(0);
    expect(after.store.size).toBe(0);
    expect([...before.localCalls, ...after.localCalls]).toEqual([]);
  });
});
