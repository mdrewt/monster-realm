// @vitest-environment happy-dom
/**
 * main.sessionTerminal.test.ts: Retry and Continue as guest work on the session terminal.
 *
 * Every case boots the REAL main.ts over the real client/index.html shell and the REAL `connect()`
 * (wrapped only to keep the handle it returns) over a faked SDK builder. The page is a tab that has
 * signed in, on a server with sign-in on; the OIDC client's `renewOrExchange` is the test's: each
 * call is one entry of `H.asks`, pending until the test answers it. A guest token is stored, so a
 * guest build is told from an account build by the exact token it carries. The fake clock covers
 * setTimeout, the connection's backoff and watchdog, from before the boot. No frame runs.
 */
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from 'vitest';
import {
  mountIndexHtmlShell,
  raf,
  stubRaf,
  telemetryMock,
  wasmPkgWalkingMock,
  worldRendererMock,
} from '../test-util/mainBootHarness';
import { createAuthTokenGate, writeAuthKind } from './net/authToken';
import type { Connection, ConnectionOptions } from './net/connection';
import type { RenewalOutcome } from './net/credentialDecision';
import { SHELL_CONFIG_GLOBAL, type ShellDocument } from './net/shellDocument';
import { RECONNECT_ATTEMPT_TIMEOUT_MS, reconnectDelayMs } from './prediction/reconnectPolicy';
import { CATALOG_EN } from './ui/i18n/catalog.en';

type SdkCallback = (...args: unknown[]) => void;
/** One subscribe call on a built connection. */
interface SdkSub {
  query: unknown;
  onApplied?: SdkCallback;
}
/** One DbConnection the real `connect()` built through the faked SDK builder. */
interface SdkBuild {
  token: unknown;
  readonly conn: unknown;
  /** Every subscribe, in order: the protocol check, the content check, the base set. */
  readonly subs: SdkSub[];
  onConnect?: SdkCallback;
  onDisconnect?: SdkCallback;
}

const H = vi.hoisted(() => ({
  /** The handle the real `connect()` returned to main.ts. */
  handle: null as Connection | null,
  /** Every credential ask, oldest first: calling an entry answers it. */
  asks: [] as Array<(outcome: RenewalOutcome) => void>,
  builds: [] as SdkBuild[],
}));

vi.mock('../../client-wasm/pkg/client_wasm.js', () => wasmPkgWalkingMock({ interact: () => [] }));

vi.mock('./net/connection', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./net/connection')>();
  return {
    ...actual,
    connect: (opts: ConnectionOptions): Connection => {
      H.handle = actual.connect(opts);
      return H.handle;
    },
  };
});

vi.mock('./net/oidc', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./net/oidc')>()),
  createOidcClient: () => ({
    consumeReturnLeg: () => false,
    beginSignIn: () => Promise.resolve({ kind: 'transient-error' }),
    renewOrExchange: () =>
      new Promise<RenewalOutcome>((resolve) => {
        H.asks.push(resolve);
      }),
  }),
}));

vi.mock('./module_bindings', () => {
  /** A cached table over `rows`; never a thenable, so an awaited one cannot hang. */
  const table = (rows: unknown[]) =>
    new Proxy(
      {},
      {
        get: (_t, k) => {
          if (k === 'then') return undefined;
          return k === 'iter' ? () => rows[Symbol.iterator]() : () => undefined;
        },
      },
    );
  /** A server of protocol 1 and content 1, the numbers the booted client carries. */
  const tables: Record<string, unknown> = {
    moduleInfo: table([{ id: 0, protocol: 1, minClientProtocol: 1 }]),
    config: table([{ id: 0, contentVersion: 1 }]),
  };
  const empty = table([]);
  return {
    DbConnection: {
      builder: () => {
        const subs: SdkSub[] = [];
        const conn = {
          db: new Proxy({}, { get: (_t, k) => tables[String(k)] ?? empty }),
          reducers: new Proxy({}, { get: () => () => Promise.resolve() }),
          disconnect: () => undefined,
          subscriptionBuilder: () => {
            const sub: SdkSub = { query: undefined };
            const builder = {
              onApplied: (cb: SdkCallback) => {
                sub.onApplied = cb;
                return builder;
              },
              onError: () => builder,
              subscribe: (query: unknown) => {
                sub.query = query;
                subs.push(sub);
                return { isActive: () => true, unsubscribe: () => undefined };
              },
            };
            return builder;
          },
        };
        const rec: SdkBuild = { token: 'UNSET', conn, subs };
        H.builds.push(rec);
        const b = {
          withUri: () => b,
          withDatabaseName: () => b,
          withConfirmedReads: () => b,
          withToken: (token: unknown) => {
            rec.token = token;
            return b;
          },
          onConnect: (cb: SdkCallback) => {
            rec.onConnect = cb;
            return b;
          },
          onConnectError: () => b,
          onDisconnect: (cb: SdkCallback) => {
            rec.onDisconnect = cb;
            return b;
          },
          build: () => conn,
        };
        return b;
      },
    },
  };
});

vi.mock('./observability/telemetry', async (importOriginal) =>
  telemetryMock(await importOriginal<typeof import('./observability/telemetry')>()),
);

vi.mock('./render/world', () => worldRendererMock());

const URI = 'wss://auth-gate.example:4443/';
const DB = 'realm-session';
const DOC: ShellDocument = { connection: { uri: URI, db: DB, kind: 'test' } };
const GUEST_TOKEN = 'stored-guest-token';
const ACCOUNT_TOKEN = 'account-jwt';
const OK: RenewalOutcome = { kind: 'ok', token: ACCOUNT_TOKEN };

const RETRY = 'session-retry-btn';
const CONTINUE = 'session-continue-btn';
const YES = 'session-continue-confirm-btn';
const NO = 'session-continue-cancel-btn';

interface Terminal {
  readonly terminal: 'expired' | 'unreachable';
  /** The ask's outcome that raises it. */
  readonly outcome: RenewalOutcome;
  readonly title: string;
}
const EXPIRED: Terminal = {
  terminal: 'expired',
  outcome: { kind: 'no-session' },
  title: CATALOG_EN['chrome.session.expired.title'],
};
const UNREACHABLE: Terminal = {
  terminal: 'unreachable',
  outcome: { kind: 'transient-error' },
  title: CATALOG_EN['chrome.session.unreachable.title'],
};

/** The listeners main.ts and `connect()` put on window and document, for teardown to detach. */
let listened: Array<{
  readonly target: EventTarget;
  readonly spy: MockInstance<EventTarget['addEventListener']>;
}> = [];
const listenOn = (target: EventTarget) => ({ target, spy: vi.spyOn(target, 'addEventListener') });

const settle = () => vi.advanceTimersByTimeAsync(0);

const byId = (id: string): HTMLElement => {
  const node = document.getElementById(id);
  if (node === null) throw new Error(`#${id} is not in the document`);
  return node;
};
const overlayDisplay = (): string => byId('session-overlay').style.display;
const isShown = (id: string): boolean => byId(id).style.display !== 'none';
const buildTokens = (): unknown[] => H.builds.map((b) => b.token);

function linkFrozen(): boolean {
  if (H.handle === null) throw new Error('connect() was not called');
  return H.handle.linkFrozen();
}

/** Click a button of the terminal that is on screen, and let the attempt it starts run. */
async function press(id: string): Promise<void> {
  expect(isShown(id), `#${id} is on screen`).toBe(true);
  byId(id).click();
  await settle();
}

/** Answer the newest credential ask. */
async function answer(outcome: RenewalOutcome): Promise<void> {
  H.asks[H.asks.length - 1](outcome);
  await settle();
}

function expectTerminalUp(t: Terminal, when: string): void {
  expect(overlayDisplay(), `${when}: the terminal is up`).toBe('block');
  expect(byId('session-title').textContent, `${when}: its title`).toBe(t.title);
}

function expectTerminalClosed(when: string): void {
  expect(overlayDisplay(), `${when}: the terminal is closed`).toBe('none');
  expect(linkFrozen(), `${when}: the link is connected`).toBe(false);
}

function expectNoDisconnectedLine(): void {
  expect(byId('session-feedback').textContent, 'no disconnected line').toBe('');
  expect(isShown('session-feedback'), 'the feedback line is hidden').toBe(false);
}

/** Boot a fresh main.ts. Resolves with the cold start's one credential ask pending. */
async function boot(): Promise<void> {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  vi.stubEnv('VITE_MR_OIDC_ISSUER', 'https://auth.example/');
  vi.stubEnv('VITE_MR_OIDC_CLIENT_ID', 'session-terminal-client');
  (globalThis as Record<string, unknown>)[SHELL_CONFIG_GLOBAL] = DOC;
  writeAuthKind(globalThis, URI, DB, 'account');
  createAuthTokenGate(URI, DB, globalThis, 'tab').onConnected(GUEST_TOKEN);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  mountIndexHtmlShell();
  listened = [listenOn(window), listenOn(document)];
  stubRaf();
  vi.resetModules();
  await import('./main');
  await vi.waitFor(
    () => {
      if (raf.cb === null) throw new Error('the frame loop is not armed yet');
    },
    { timeout: 5_000, interval: 5 },
  );
  expect(H.asks, 'precondition: the cold start asked once').toHaveLength(1);
}

/** Boot into terminal `t`, over a frozen link and with nothing built. Returns the asks so far. */
async function bootToTerminal(t: Terminal): Promise<number> {
  await boot();
  await answer(t.outcome);
  if (t.terminal === 'unreachable') {
    // One silent answer is retried on the first rung of the backoff; the second raises it.
    await vi.advanceTimersByTimeAsync(reconnectDelayMs(1));
    await answer(t.outcome);
  }
  expectTerminalUp(t, 'precondition');
  expect(linkFrozen(), 'precondition: the link is frozen').toBe(true);
  expect(H.builds, 'precondition: nothing is built').toHaveLength(0);
  return H.asks.length;
}

/** Build `b`'s socket opens and both server checks admit; its base set waits for its snapshot. */
function open(b: SdkBuild): void {
  b.onConnect?.(b.conn, { toHexString: () => 'cd'.repeat(32) }, b.token);
  b.subs[0]?.onApplied?.({});
  b.subs[1]?.onApplied?.({});
  expect(b.subs, 'the two checks and the base set').toHaveLength(3);
  expect(Array.isArray(b.subs[2].query), 'the base set opened').toBe(true);
}
/** Build `b`'s base subscription applies. */
function applyBase(b: SdkBuild): void {
  b.subs[2].onApplied?.({});
}

beforeEach(() => {
  H.handle = null;
  H.asks = [];
  H.builds = [];
  sessionStorage.clear();
  localStorage.clear();
});

afterEach(() => {
  window.dispatchEvent(new Event('pagehide'));
  vi.useRealTimers();
  for (const { target, spy } of listened) {
    for (const call of spy.mock.calls) target.removeEventListener(...call);
  }
  listened = [];
  delete (globalThis as Record<string, unknown>)[SHELL_CONFIG_GLOBAL];
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  raf.cb = null;
  document.body.replaceChildren();
  sessionStorage.clear();
  localStorage.clear();
});

describe.each([EXPIRED, UNREACHABLE])('the $terminal session terminal over a frozen link', (t) => {
  it('Retry starts exactly one more credential ask and shows no disconnected line [rb-180 C1.1]', async () => {
    const asks = await bootToTerminal(t);
    await press(RETRY);
    expect(H.asks, 'one more ask').toHaveLength(asks + 1);
    expectNoDisconnectedLine();
  }, 30_000);

  it('two Retries before the first answer make one ask, whose token builds exactly one connection [rb-180 C1.1]', async () => {
    const asks = await bootToTerminal(t);
    await press(RETRY);
    await press(RETRY);
    expect(H.asks, 'one ask for the two').toHaveLength(asks + 1);
    await answer(OK);
    expect(buildTokens()).toEqual([ACCOUNT_TOKEN]);
  }, 30_000);

  it('Continue alone and No start nothing; Continue then Yes makes exactly one guest build and no ask [rb-180 C1.2]', async () => {
    const asks = await bootToTerminal(t);
    for (const id of [CONTINUE, NO]) {
      await press(id);
      await vi.advanceTimersByTimeAsync(RECONNECT_ATTEMPT_TIMEOUT_MS);
      expect(H.asks, `after #${id}: no ask`).toHaveLength(asks);
      expect(H.builds, `after #${id}: no build`).toHaveLength(0);
    }
    await press(CONTINUE);
    await press(YES);
    expect(buildTokens(), 'one build, with the stored guest token').toEqual([GUEST_TOKEN]);
    expect(H.asks, 'the guest attempt asks for no credential').toHaveLength(asks);
    expectNoDisconnectedLine();
  }, 30_000);

  it('a Retry answered with the same outcome while Yes and No show goes back to Retry and Continue and builds nothing; Continue then Yes makes one guest build [rb-180 C1.2]', async () => {
    const asks = await bootToTerminal(t);
    await press(RETRY);
    expect(H.asks, 'precondition: the Retry is asking').toHaveLength(asks + 1);
    await press(CONTINUE);
    expect([isShown(YES), isShown(NO)], 'precondition: Yes and No show').toEqual([true, true]);
    await answer(t.outcome);
    expectTerminalUp(t, 'after the answer');
    expect([isShown(RETRY), isShown(CONTINUE)], 'Retry and Continue show').toEqual([true, true]);
    expect([isShown(YES), isShown(NO)], 'Yes and No do not').toEqual([false, false]);
    expect(H.builds, 'the answer builds nothing').toHaveLength(0);
    expectNoDisconnectedLine();
    await press(CONTINUE);
    await press(YES);
    expect(buildTokens(), 'one build, with the stored guest token').toEqual([GUEST_TOKEN]);
    expect(H.asks, 'no further ask').toHaveLength(asks + 1);
  }, 30_000);

  it('a Retry that gets a token keeps the terminal up until its base subscription applies, then closes it [rb-180 C1.3]', async () => {
    await bootToTerminal(t);
    await press(RETRY);
    await answer(OK);
    expect(buildTokens(), 'precondition: the account build').toEqual([ACCOUNT_TOKEN]);
    open(H.builds[0]);
    expectTerminalUp(t, 'before the apply');
    applyBase(H.builds[0]);
    expectTerminalClosed('after the apply');
  }, 30_000);

  it('Continue then Yes keeps the terminal up until the guest build applies, then closes it [rb-180 C1.3]', async () => {
    await bootToTerminal(t);
    await press(CONTINUE);
    await press(YES);
    expect(buildTokens(), 'precondition: the guest build').toEqual([GUEST_TOKEN]);
    open(H.builds[0]);
    expectTerminalUp(t, 'before the apply');
    applyBase(H.builds[0]);
    expectTerminalClosed('after the apply');
  }, 30_000);

  it('a Retry that finds the same outcome keeps the terminal up, and a second Retry asks once more and closes it when it connects [rb-180 C1.3]', async () => {
    const asks = await bootToTerminal(t);
    await press(RETRY);
    expect(H.asks, 'the first Retry asked').toHaveLength(asks + 1);
    await answer(t.outcome);
    expectTerminalUp(t, 'after the same outcome');
    expectNoDisconnectedLine();
    await press(RETRY);
    expect(H.asks, 'the second Retry asked once more').toHaveLength(asks + 2);
    await answer(OK);
    expect(buildTokens()).toEqual([ACCOUNT_TOKEN]);
    open(H.builds[0]);
    applyBase(H.builds[0]);
    expectTerminalClosed('after the second Retry connects');
  }, 30_000);
});

describe('the session terminal raised in the middle of a session', () => {
  it('a page whose link dropped and whose reconnect found no session: a Retry that connects closes the terminal [rb-180 C1.3]', async () => {
    await boot();
    await answer(OK);
    open(H.builds[0]);
    applyBase(H.builds[0]);
    expectTerminalClosed('precondition: the first connection');
    H.builds[0].onDisconnect?.();
    await vi.advanceTimersByTimeAsync(reconnectDelayMs(0));
    expect(H.asks, 'precondition: the reconnect asked').toHaveLength(2);
    await answer(EXPIRED.outcome);
    expectTerminalUp(EXPIRED, 'precondition');
    expect(linkFrozen(), 'precondition: the link is frozen').toBe(true);

    await press(RETRY);
    expect(H.asks, 'the Retry asked').toHaveLength(3);
    await answer(OK);
    expect(buildTokens()).toEqual([ACCOUNT_TOKEN, ACCOUNT_TOKEN]);
    open(H.builds[1]);
    applyBase(H.builds[1]);
    expectTerminalClosed('after the Retry connects');
  }, 30_000);
});
