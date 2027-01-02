// @vitest-environment happy-dom
/**
 * main.worldAccount.test.ts: the booted client hands a single-player world or a friends server a
 * ticket source only when the page can name the world, shows the world's account gate in the menu
 * frame when it has that source, and puts the gate's word on the status line when it has none.
 *
 * Every case boots the REAL main.ts over the real client/index.html shell, under a shell document
 * on the page global, with the build's world ticket issuer stubbed in `import.meta.env` or left
 * out. The connection is the recording one: it captures the options main.ts hands `connect()`,
 * counts `checkIn()` and `startSignIn()`, and a case drives the lifecycle through those options'
 * callbacks (`onReady`, `onWorldGate`) and by putting the own player row into the store. `fetch`
 * is a spy on the page global. The last describe runs on the real `connect()` instead, over a faked
 * SDK builder whose rows and answers the case supplies.
 *
 * Harness: main.signInGate.test.ts's boot and frame readers, and main.targetKindGate.test.ts's
 * shell document and stubbed env (vi.resetModules and a fresh import per boot, the recorded
 * window / document listeners detached in teardown).
 */
import { inspect } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clock,
  connectionRecordingMock,
  frame,
  mountIndexHtmlShell,
  raf,
  stubRaf,
  telemetryMock,
  wasmPkgWalkingMock,
  worldRendererMock,
} from '../test-util/mainBootHarness';
import { BIND_RETURN_PATH, BIND_VERIFIER_KEY, type BindTicketSource } from './net/bindTicket';
import type { Connection, ConnectionOptions } from './net/connection';
import { oidcFlowStorageKey } from './net/oidc';
import { SHELL_CONFIG_GLOBAL, type ShellDocument } from './net/shellDocument';
import type { StoreBattleMonster, StoreMonsterPub } from './net/store';
import type { WorldGateEvent } from './net/worldTicket';
import { SHELL_HOST_GLOBAL } from './platform/shellHost';

const H = vi.hoisted(() => ({
  identity: 'cd'.repeat(32),
  connectOpts: null as ConnectionOptions | null,
  sends: [] as unknown[],
  calls: [] as Array<{ name: string; args: unknown }>,
  /** How many times the connection is asked to start a claim sign-in. */
  signIns: 0,
  /** How many times the connection is asked to check the account in again. */
  checkIns: 0,
  /** How many OIDC clients the page built, and how many return legs it had them read. */
  oidcClients: 0,
  returnLegs: 0,
  /** The address bar's replacements and the `connect()` call, in order. */
  order: [] as string[],
  /** What the page gave each knock it asked the connection for; `undefined`: no password. */
  knocks: [] as Array<string | undefined>,
  /** Whether `connect()` reports its first knock to the world's gate before it returns. */
  asksInConnect: false,
  /** The REAL `connect`, put here before a boot that runs on it; null: the recording connection. */
  realConnect: null as ((opts: ConnectionOptions) => Connection) | null,
  realConn: null as Connection | null,
  /** Every connection the real `connect()` built through the faked SDK builder, in order. */
  sdkBuilds: [] as SdkBuild[],
}));

type SdkCallback = (...args: unknown[]) => void;
/** A table of a built connection: its cached rows and the callbacks registered on it. */
interface SdkTable {
  rows: unknown[];
  readonly insert: SdkCallback[];
  readonly delete: SdkCallback[];
}
/** One connection the real `connect()` built. */
interface SdkBuild {
  conn?: unknown;
  onConnect?: SdkCallback;
  onDisconnect?: SdkCallback;
  readonly subs: Array<{ query?: unknown; onApplied?: SdkCallback }>;
  readonly tables: Record<string, SdkTable | undefined>;
  /** Every reducer call, in order. */
  readonly calls: Array<{ name: string; args: unknown }>;
  /** How the test answers each `unbindWorldAccount` call; every other reducer resolves at once. */
  readonly unbinds: Array<{ resolve: () => void; reject: (err: unknown) => void }>;
  /** What each `checkAccount` call was given; each is answered with an account that owns the game. */
  readonly checks: unknown[];
}

/** A reducer refusal as the SDK raises it. */
function senderError(message: string): Error {
  const err = new Error(message);
  err.name = 'SenderError';
  return err;
}

// The tactics exports let a battle show its deploy and results panels (the rules port refuses a pkg
// that misses any of them): a small map, three deploy slots, no options.
vi.mock('../../client-wasm/pkg/client_wasm.js', () => ({
  ...wasmPkgWalkingMock({ interact: () => [] }),
  allow_ms: () => 50,
  held_ttl_ms: () => 1_000,
  tactics_map: () => ({
    width: 7,
    height: 5,
    tiles: [],
    spawn_a: [
      { x: 0, y: 0 },
      { x: 1, y: 0 },
      { x: 2, y: 0 },
    ],
    spawn_b: [],
  }),
  tactics_fresh_budget: () => ({ ap: 6, strides_used: 0, attacks: 0, last: null }),
  tactics_unit: (row: unknown) => row,
  tactics_targets: () => ({ Ok: [] }),
  tactics_path: () => ({ Err: 'Unreachable' }),
  tactics_disengage: () => ({ Ok: false }),
  tactics_flank: () => false,
  tactics_forecast: () => ({}),
  tactics_recruit_odds: () => ({ Err: { UnknownUnit: { id: 0 } } }),
  tactics_ai_plan: () => [],
  tactics_recruit_targets: () => [],
  tactics_is_exhausted: () => false,
  tactics_plan: (start: unknown, entries: readonly unknown[]) => ({
    Ok: { costs: entries.map(() => 0), total: 0, remaining: start, guard_on_end: false },
  }),
  tactics_overlays: () => ({
    reach1: [],
    reach2: [],
    range: [],
    aoe: [],
    danger: [],
    shield: [],
    intents: [],
  }),
  tactics_tuning: () => ({ surge_start_round: 11, wild_round_cap: 37, autopass_forfeit: 4 }),
  tactics_next_initiative: () => [],
  tactics_deploy_slots: () => 3,
}));

// The connection: capture the options; every reducer records its call and resolves at once;
// startSignIn and checkIn are counted on H. While H.realConnect is set, the real connect() instead.
vi.mock('./net/connection', () => {
  const recording = connectionRecordingMock(H);
  return {
    connect: (opts: ConnectionOptions): Connection => {
      H.order.push('connect');
      if (H.realConnect !== null) {
        H.connectOpts = opts;
        H.realConn = H.realConnect(opts);
        return H.realConn;
      }
      const stub = recording.connect(opts) as unknown as Record<string, unknown>;
      if (H.asksInConnect) opts.onWorldGate?.({ kind: 'door-asked' });
      return {
        ...stub,
        knock: (password?: string) => {
          H.knocks.push(password);
        },
        startSignIn: () => {
          H.signIns += 1;
        },
        checkIn: () => {
          H.checkIns += 1;
        },
        join: () => undefined,
      } as unknown as Connection;
    },
  };
});

// The SDK's DbConnection builder for the real connect(): a server that runs the booted client's
// protocol and content.
vi.mock('./module_bindings', () => ({
  DbConnection: {
    builder: () => {
      const build: SdkBuild = {
        subs: [],
        tables: {
          moduleInfo: {
            rows: [{ id: 0, protocol: 1, minClientProtocol: 1 }],
            insert: [],
            delete: [],
          },
          config: {
            rows: [
              {
                id: 0,
                contentVersion: 1,
                ownerIdentity: { toHexString: (): string => 'ef'.repeat(32) },
              },
            ],
            insert: [],
            delete: [],
          },
        },
        calls: [],
        unbinds: [],
        checks: [],
      };
      H.sdkBuilds.push(build);
      const tableNamed = (name: string) => {
        const table = build.tables[name] ?? { rows: [], insert: [], delete: [] };
        build.tables[name] = table;
        return {
          iter: () => [...table.rows][Symbol.iterator](),
          count: () => table.rows.length,
          onInsert: (cb: SdkCallback) => {
            table.insert.push(cb);
          },
          onUpdate: () => undefined,
          onDelete: (cb: SdkCallback) => {
            table.delete.push(cb);
          },
        };
      };
      const conn = {
        db: new Proxy({}, { get: (_t, name) => tableNamed(String(name)) }),
        reducers: new Proxy(
          {},
          {
            get: (_t, name) => (args: unknown) => {
              build.calls.push({ name: String(name), args });
              if (name !== 'unbindWorldAccount') return Promise.resolve();
              return new Promise<void>((resolve, reject) => {
                build.unbinds.push({ resolve, reject });
              });
            },
          },
        ),
        procedures: {
          checkAccount: (args: unknown) => {
            build.checks.push(args);
            return Promise.resolve({ ok: true });
          },
        },
        subscriptionBuilder: () => {
          const sub: SdkBuild['subs'][number] = {};
          const builder = {
            onApplied: (cb: SdkCallback) => {
              sub.onApplied = cb;
              return builder;
            },
            onError: () => builder,
            subscribe: (query: unknown) => {
              sub.query = query;
              build.subs.push(sub);
              return { isActive: () => true, unsubscribe: () => undefined };
            },
          };
          return builder;
        },
        disconnect: () => undefined,
      };
      build.conn = conn;
      const b = {
        withUri: () => b,
        withDatabaseName: () => b,
        withConfirmedReads: () => b,
        withToken: () => b,
        onConnect: (cb: SdkCallback) => {
          build.onConnect = cb;
          return b;
        },
        onConnectError: () => b,
        onDisconnect: (cb: SdkCallback) => {
          build.onDisconnect = cb;
          return b;
        },
        build: () => conn,
      };
      return b;
    },
  },
}));

// The real OIDC client, counted.
vi.mock('./net/oidc', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./net/oidc')>();
  return {
    ...actual,
    createOidcClient: (...args: Parameters<typeof actual.createOidcClient>) => {
      H.oidcClients += 1;
      const client = actual.createOidcClient(...args);
      return {
        ...client,
        consumeReturnLeg: () => {
          H.returnLegs += 1;
          return client.consumeReturnLeg();
        },
      };
    },
  };
});

vi.mock('./observability/telemetry', async (importOriginal) =>
  telemetryMock(await importOriginal<typeof import('./observability/telemetry')>()),
);

vi.mock('./render/world', () => worldRendererMock());

// --- the build and the targets -----------------------------------------------------------------

const TICKET_ISSUER = 'https://auth.example.test';
const LOOPBACK_URI = 'ws://127.0.0.1:3000';
const DB = 'world-a';
const FINGERPRINT = 'AbCd_-0123';
const MOVED_AT_MS = 1_700_000_000_000;

/** A single-player world on loopback whose document carries the certificate fingerprint. */
const LOCAL_DOC: ShellDocument = {
  connection: { uri: LOOPBACK_URI, db: DB, kind: 'local', fingerprint: FINGERPRINT },
};
const DESKTOP_LOCAL_DOC: ShellDocument = { ...LOCAL_DOC, host: 'desktop' };
const PRIVATE_LOOPBACK_DOC: ShellDocument = {
  connection: { uri: LOOPBACK_URI, db: DB, kind: 'private' },
};
const PRIVATE_WSS_DOC: ShellDocument = {
  connection: { uri: 'wss://play.example.test/', db: DB, kind: 'private' },
};
/** The origin a page served by the gate of PRIVATE_WSS_DOC's world has. */
const WORLD_ORIGIN = 'https://play.example.test';
function operatedDoc(kind: 'official' | 'test'): ShellDocument {
  return { connection: { uri: 'wss://gate.example:4443/', db: DB, kind } };
}

// --- harness ----------------------------------------------------------------------------------
interface Recorded {
  readonly target: EventTarget;
  readonly type: string;
  readonly handler: EventListenerOrEventListenerObject | null;
  readonly options?: boolean | AddEventListenerOptions;
}
let recorded: Recorded[] = [];
const restorers: Array<() => void> = [];

function recordListeners(target: EventTarget): void {
  const own = Object.getOwnPropertyDescriptor(target, 'addEventListener');
  const original = target.addEventListener.bind(target);
  (target as unknown as { addEventListener: typeof original }).addEventListener = (
    type: string,
    handler: EventListenerOrEventListenerObject | null,
    options?: boolean | AddEventListenerOptions,
  ) => {
    recorded.push({ target, type, handler, options });
    original(type, handler, options);
  };
  restorers.push(() => {
    if (own !== undefined) Object.defineProperty(target, 'addEventListener', own);
    else delete (target as unknown as { addEventListener?: unknown }).addEventListener;
  });
}

function drainPendingWork(): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });
}

const HOME_URL = window.location.href;
/** Put the page at `url`, another origin included: `history` alone cannot change the origin. */
function pageAt(url: string): void {
  (globalThis as unknown as { happyDOM: { setURL(url: string): void } }).happyDOM.setURL(url);
  expect(window.location.origin, 'precondition: the page`s origin').toBe(new URL(url).origin);
}

interface BootEnv {
  /** VITE_MR_WORLD_TICKET_ISSUER set to TICKET_ISSUER; left out when false. */
  readonly issuer: boolean;
}
const WITH_ISSUER: BootEnv = { issuer: true };
const NO_ISSUER: BootEnv = { issuer: false };

/** Boot a fresh main.ts under `doc` with `env`, the page at `url`, and return the options it
 *  handed `connect()` once the work started before that call has settled. */
async function boot(doc: ShellDocument, env: BootEnv, url = '/'): Promise<ConnectionOptions> {
  (globalThis as Record<string, unknown>)[SHELL_CONFIG_GLOBAL] = doc;
  if (env.issuer) {
    vi.stubEnv('VITE_MR_WORLD_TICKET_ISSUER', TICKET_ISSUER);
  } else {
    expect(
      import.meta.env.VITE_MR_WORLD_TICKET_ISSUER,
      'precondition: the issuer is unset',
    ).toBeUndefined();
  }
  clock.t = 1000;
  vi.spyOn(performance, 'now').mockImplementation(() => clock.t);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  recorded = [];
  window.history.replaceState(null, '', url);
  mountIndexHtmlShell();
  recordListeners(window);
  recordListeners(document);
  stubRaf();
  vi.resetModules();
  await import('./main');
  const opts = await vi.waitFor(
    () => {
      if (H.connectOpts === null) throw new Error('connect() not reached yet');
      return H.connectOpts;
    },
    { timeout: 5_000, interval: 5 },
  );
  expect(opts.uri, 'precondition: the boot took the case`s document').toBe(doc.connection.uri);
  expect(opts.db, 'precondition: the boot took the case`s db').toBe(doc.connection.db);
  await drainPendingWork();
  return opts;
}

/** The resolver main.ts resolves through: the same module registry as the last boot. */
function resolver(): Promise<typeof import('./ui/i18n/resolver')> {
  return import('./ui/i18n/resolver');
}

beforeEach(() => {
  H.connectOpts = null;
  H.sends = [];
  H.calls = [];
  H.signIns = 0;
  H.checkIns = 0;
  H.oidcClients = 0;
  H.returnLegs = 0;
  H.order = [];
  H.knocks = [];
  H.asksInConnect = false;
});

afterEach(() => {
  delete (globalThis as Record<string, unknown>)[SHELL_CONFIG_GLOBAL];
  vi.unstubAllEnvs();
  for (const r of recorded) r.target.removeEventListener(r.type, r.handler, r.options);
  recorded = [];
  while (restorers.length > 0) restorers.pop()?.();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  raf.cb = null;
  pageAt(HOME_URL);
  window.history.replaceState(null, '', '/');
  sessionStorage.clear();
  localStorage.clear();
  document.body.replaceChildren();
});

// --- what the player sees -----------------------------------------------------------------------

function isShown(node: Element): boolean {
  for (let n: Element | null = node; n instanceof HTMLElement; n = n.parentElement) {
    if (n.style.display === 'none') return false;
  }
  return true;
}
const menuShown = (): boolean => {
  const found = document.getElementById('menu-overlay');
  return found !== null && isShown(found);
};
const frameTitle = (): string =>
  document.querySelector('#menu-overlay .mr-frame-title')?.textContent ?? '';
const frameLine = (): string =>
  document.querySelector('#menu-overlay .mr-frame-feedback')?.textContent ?? '';
const rowEls = (): HTMLElement[] =>
  Array.from(document.querySelectorAll<HTMLElement>('#menu-rows [data-nav-key]'));
const rowKeys = (): string[] => rowEls().map((row) => row.dataset.navKey ?? '');
const rowTexts = (): string[] => rowEls().map((row) => row.textContent ?? '');
const statusText = (): string => document.getElementById('status')?.textContent ?? '';

function tap(code: string): void {
  clock.t += 100;
  window.dispatchEvent(new KeyboardEvent('keydown', { code, bubbles: true, cancelable: true }));
  clock.t += 5;
  window.dispatchEvent(new KeyboardEvent('keyup', { code, bubbles: true, cancelable: true }));
}

/** Hand main.ts one world gate event through the callback it gave `connect()`. */
function worldGate(opts: ConnectionOptions, event: WorldGateEvent): void {
  const report = opts.onWorldGate;
  if (report === undefined) throw new Error('main() hands connect() no onWorldGate');
  report(event);
}

/** One authoritative batch holding the own player and character, every move sent so far answered. */
function joinWorld(opts: ConnectionOptions): void {
  clock.t += 100;
  opts.store.upsertPlayer({
    identity: H.identity,
    entityId: 7n,
    name: 'P',
    online: true,
    discriminator: 0,
    leadLevel: 0,
  });
  opts.store.upsertCharacter(
    {
      entityId: 7n,
      zoneId: 0,
      tileX: 2,
      tileY: 2,
      facing: 'East',
      action: 'Idle',
      moveStartedAtMs: 0n,
      ackedSeq: BigInt(H.sends.length),
      writtenAtMs: 0n,
      held: false,
    },
    clock.t,
  );
  opts.store.flushBatch();
}

/** The moved time as the page formats it, in the locale the page negotiated. */
async function pageTime(ms: number): Promise<string> {
  const { currentLocale } = await resolver();
  return new Intl.DateTimeFormat(currentLocale(), {
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(new Date(ms));
}

// --- what connect() is handed -------------------------------------------------------------------

describe('the booted client hands connect() a world ticket source only for a world the page can name', () => {
  it('a local loopback document with a fingerprint and the issuer set hands connect() the spki world name, a ticket source, sign-in off and desktop false [lpw-24.1]', async () => {
    const opts = await boot(LOCAL_DOC, WITH_ISSUER);
    expect(opts.world?.name).toBe(`spki:${FINGERPRINT}/${DB}`);
    expect(typeof opts.world?.tickets.ticket, 'the source answers tickets').toBe('function');
    expect(typeof opts.world?.tickets.signIn, 'the source starts a sign-in').toBe('function');
    expect(opts.signIn).toBe('off');
    expect(opts.desktop).toBe(false);
  });

  it('the same document with host desktop hands connect() desktop true and no world [lpw-24.7]', async () => {
    const opts = await boot(DESKTOP_LOCAL_DOC, WITH_ISSUER);
    expect(opts.desktop).toBe(true);
    expect(opts.world).toBeUndefined();
  });

  it('the local document with no issuer value hands connect() no world [lpw-24.8]', async () => {
    const opts = await boot(LOCAL_DOC, NO_ISSUER);
    expect(opts.world).toBeUndefined();
  });

  it('a private document over ws on loopback hands connect() no world, though the issuer is set [lpw-24.1]', async () => {
    const opts = await boot(PRIVATE_LOOPBACK_DOC, WITH_ISSUER);
    expect(opts.world).toBeUndefined();
  });

  it('a private document over wss, on the world`s own page, hands connect() the dns world name with the default port [lpw-24.1]', async () => {
    pageAt(WORLD_ORIGIN);
    const opts = await boot(PRIVATE_WSS_DOC, WITH_ISSUER);
    expect(opts.world?.name).toBe(`dns:play.example.test:443/${DB}`);
  });

  for (const kind of ['official', 'test'] as const) {
    it(`a ${kind} document with the issuer set hands connect() no world [lpw-24.8]`, async () => {
      const opts = await boot(operatedDoc(kind), WITH_ISSUER);
      expect(opts.world).toBeUndefined();
    });
  }
});

// --- no request at boot -------------------------------------------------------------------------

describe('the booted page asks the account service nothing at boot', () => {
  it('a local page with the issuer set, an OIDC return leg in the URL and a stored flow makes no request through boot and the first snapshot [lpw-24.2]', async () => {
    const flow = oidcFlowStorageKey(LOOPBACK_URI, DB);
    sessionStorage.setItem(`${flow}|state`, 'y');
    sessionStorage.setItem(`${flow}|verifier`, 'lpw24-pkce-verifier');
    const fetchSpy = vi.fn((_url: unknown, _init?: unknown) =>
      Promise.resolve({ ok: false, status: 503, json: () => Promise.resolve({}) }),
    );
    vi.stubGlobal('fetch', fetchSpy);
    const opts = await boot(LOCAL_DOC, WITH_ISSUER, '/?code=x&state=y');
    expect(opts.world?.name, 'precondition: the page built the world source').toBe(
      `spki:${FINGERPRINT}/${DB}`,
    );
    expect(fetchSpy.mock.calls, 'no request through boot').toEqual([]);
    opts.onReady(H.identity);
    await drainPendingWork();
    expect(fetchSpy.mock.calls, 'no request after the first snapshot').toEqual([]);
  });

  for (const kind of ['official', 'test'] as const) {
    it(`a ${kind} page with the issuer set makes no request through boot and the first snapshot [lpw-24.8]`, async () => {
      const fetchSpy = vi.fn((_url: unknown, _init?: unknown) =>
        Promise.resolve({ ok: false, status: 503, json: () => Promise.resolve({}) }),
      );
      vi.stubGlobal('fetch', fetchSpy);
      const opts = await boot(operatedDoc(kind), WITH_ISSUER);
      expect(fetchSpy.mock.calls, 'no request through boot').toEqual([]);
      opts.onReady(H.identity);
      await drainPendingWork();
      expect(fetchSpy.mock.calls, 'no request after the first snapshot').toEqual([]);
    });
  }
});

// --- the gate, with a source ------------------------------------------------------------------

describe('the world account gate in the menu frame, with a ticket source', () => {
  it('an unreachable report shows the check title, the first-visit line and one Try again row [lpw-24.3]', async () => {
    const opts = await boot(LOCAL_DOC, WITH_ISSUER);
    const { t } = await resolver();
    opts.onReady(H.identity);
    worldGate(opts, { kind: 'unreachable' });
    expect(menuShown(), 'the menu frame is shown').toBe(true);
    expect(frameTitle()).toBe(t('world.gate.check.title'));
    expect(frameLine()).toBe(t('world.gate.unreachable.body'));
    expect(rowKeys()).toEqual(['signIn']);
    expect(rowTexts()).toEqual([t('world.gate.retry.row')]);
  });

  it('Enter on the Try again row checks the account in once and starts no claim sign-in [lpw-24.3]', async () => {
    const opts = await boot(LOCAL_DOC, WITH_ISSUER);
    opts.onReady(H.identity);
    worldGate(opts, { kind: 'unreachable' });
    expect(menuShown(), 'precondition: the gate is up').toBe(true);
    tap('Enter');
    expect(H.checkIns).toBe(1);
    expect(H.signIns).toBe(0);
  });

  it('a not-entitled report shows the not-owned title and body with the Sign in again row then the store row [lpw-24.4]', async () => {
    const opts = await boot(LOCAL_DOC, WITH_ISSUER);
    const { t } = await resolver();
    opts.onReady(H.identity);
    worldGate(opts, { kind: 'not-entitled' });
    expect(menuShown(), 'the menu frame is shown').toBe(true);
    expect(frameTitle()).toBe(t('claim.gate.notOwned.title'));
    expect(frameLine()).toBe(t('claim.gate.notOwned.body'));
    expect(rowKeys()).toEqual(['signIn', 'store']);
    expect(rowTexts()).toEqual([t('world.gate.again.row'), t('claim.gate.store.title')]);
  });

  it('a click on the Sign in again row of the not-owned gate checks the account in once and starts no claim sign-in [lpw-24.4]', async () => {
    const opts = await boot(LOCAL_DOC, WITH_ISSUER);
    opts.onReady(H.identity);
    worldGate(opts, { kind: 'not-entitled' });
    const row = rowEls().find((el) => el.dataset.navKey === 'signIn');
    if (row === undefined) throw new Error('no Sign in again row to click');
    row.click();
    expect(H.checkIns).toBe(1);
    expect(H.signIns).toBe(0);
  });

  it('a moved report shows the moved title and the moved line with the time in the page locale, with one Sign in again row [lpw-24.5]', async () => {
    const opts = await boot(LOCAL_DOC, WITH_ISSUER);
    const { t, tf } = await resolver();
    opts.onReady(H.identity);
    worldGate(opts, { kind: 'moved', movedAtMs: MOVED_AT_MS });
    expect(menuShown(), 'the menu frame is shown').toBe(true);
    expect(frameTitle()).toBe(t('world.gate.moved.title'));
    expect(frameLine()).toBe(tf('world.gate.moved.body', { time: await pageTime(MOVED_AT_MS) }));
    expect(rowKeys()).toEqual(['signIn']);
    expect(rowTexts()).toEqual([t('world.gate.again.row')]);
  });

  it('Enter on the Sign in again row of the moved gate checks the account in once [lpw-24.5]', async () => {
    const opts = await boot(LOCAL_DOC, WITH_ISSUER);
    opts.onReady(H.identity);
    worldGate(opts, { kind: 'moved', movedAtMs: MOVED_AT_MS });
    expect(menuShown(), 'precondition: the gate is up').toBe(true);
    tap('Enter');
    expect(H.checkIns).toBe(1);
    expect(H.signIns).toBe(0);
  });

  it('an entitled report lowers a raised gate [lpw-24.1]', async () => {
    const opts = await boot(LOCAL_DOC, WITH_ISSUER);
    opts.onReady(H.identity);
    worldGate(opts, { kind: 'unreachable' });
    expect(menuShown(), 'precondition: the gate is up').toBe(true);
    worldGate(opts, { kind: 'entitled' });
    expect(menuShown()).toBe(false);
  });

  it('the own player row arriving lowers an unreachable gate [lpw-24.5]', async () => {
    const opts = await boot(LOCAL_DOC, WITH_ISSUER);
    opts.onReady(H.identity);
    worldGate(opts, { kind: 'unreachable' });
    expect(menuShown(), 'precondition: the gate is up').toBe(true);
    joinWorld(opts);
    expect(menuShown()).toBe(false);
  });

  it('the own player row arriving leaves a moved gate up [lpw-24.5]', async () => {
    const opts = await boot(LOCAL_DOC, WITH_ISSUER);
    const { t } = await resolver();
    opts.onReady(H.identity);
    worldGate(opts, { kind: 'moved', movedAtMs: MOVED_AT_MS });
    expect(menuShown(), 'precondition: the gate is up').toBe(true);
    joinWorld(opts);
    expect(menuShown()).toBe(true);
    expect(frameTitle()).toBe(t('world.gate.moved.title'));
  });

  // B on the gate puts the stays line in the frame; showing the gate afresh puts its own line back.
  it('two batches holding the own player row leave the shown moved gate as it stands: the stays line B put up stays [lpw-24.5]', async () => {
    const opts = await boot(LOCAL_DOC, WITH_ISSUER);
    const { t } = await resolver();
    opts.onReady(H.identity);
    worldGate(opts, { kind: 'moved', movedAtMs: MOVED_AT_MS });
    tap('Backspace');
    expect(frameLine(), 'precondition: B shows the stays line').toBe(t('claim.gate.stays'));
    joinWorld(opts);
    expect(frameLine(), 'after the first batch').toBe(t('claim.gate.stays'));
    joinWorld(opts);
    expect(frameLine(), 'after the second batch').toBe(t('claim.gate.stays'));
    expect(menuShown()).toBe(true);
    expect(frameTitle()).toBe(t('world.gate.moved.title'));
  });

  it('the same batch on an unreachable gate showing the stays line lowers the gate [lpw-24.5]', async () => {
    const opts = await boot(LOCAL_DOC, WITH_ISSUER);
    const { t } = await resolver();
    opts.onReady(H.identity);
    worldGate(opts, { kind: 'unreachable' });
    tap('Backspace');
    expect(frameLine(), 'precondition: B shows the stays line').toBe(t('claim.gate.stays'));
    joinWorld(opts);
    expect(menuShown()).toBe(false);
  });
});

// --- the gate raised on a player who is in the world ----------------------------------------------

describe('the world account gate raised on a player who is in the world', () => {
  const BATTLE_ID = 101n;
  const NPC_ENTITY = 11n;
  const BATTLE_MONSTER: StoreBattleMonster = {
    speciesId: 1,
    affinity: 'Neutral',
    level: 5,
    currentHp: 20,
    maxHp: 20,
    statHp: 20,
    statAttack: 5,
    statDefense: 5,
    statSpeed: 5,
    statSpAttack: 5,
    statSpDefense: 5,
    knownSkillIds: [1],
    status: null,
  };

  /** Run `count` frames of 50 ms. */
  function frames(count: number): void {
    for (let i = 0; i < count; i += 1) frame(clock.t + 50);
  }
  /** Longer than the results stay up on their own. */
  const FOUR_SECONDS = 80;

  /** Boot with a ticket source and the own player in the world. */
  async function bootInWorld(): Promise<ConnectionOptions> {
    const opts = await boot(LOCAL_DOC, WITH_ISSUER);
    opts.onReady(H.identity);
    joinWorld(opts);
    frames(4);
    expect(menuShown(), 'precondition: the player is in the world').toBe(false);
    return opts;
  }

  /** One batch: the player's wild battle, being deployed or won. */
  function putBattle(opts: ConnectionOptions, state: 'deploying' | 'won'): void {
    const won = state === 'won';
    opts.store.upsertMonster({
      monsterId: 1n,
      ownerIdentity: H.identity,
      speciesId: 1,
      nickname: 'm1',
      level: 5,
      xp: 0,
      currentHp: 20,
      statHp: 20,
      statAttack: 5,
      statDefense: 5,
      statSpeed: 5,
      statSpAttack: 5,
      statSpDefense: 5,
      partySlot: 0,
      tier: 0,
      essence: {} as StoreMonsterPub['essence'],
      trustTier: 'Unknown' as StoreMonsterPub['trustTier'],
      qualityTimeTier: 0,
      nutritionPct: 0,
      lastCareAtMs: 0n,
    });
    opts.store.upsertBattle({
      battleId: BATTLE_ID,
      playerIdentity: H.identity,
      opponentIdentity: '0'.repeat(64),
      outcome: won ? 'SideAWins' : 'Ongoing',
      turnNumber: 1,
      sideA: { active: 0, team: [BATTLE_MONSTER] },
      sideB: { active: 0, team: [BATTLE_MONSTER] },
      partyMonsterIds: [1n],
      opponentMonsterIds: [],
      createdAtMs: 0n,
      weather: null,
    });
    opts.store.reconcileTacticalBattlesFromView([
      {
        battleId: BATTLE_ID,
        kind: 'Wild',
        format: 1,
        mapId: 13,
        contentVersion: 1,
        phase: won ? 'Finished' : 'Deploying',
        round: won ? 1 : 0,
        initiative: [],
        turnIdx: 0,
        turnState: { kind: 'NotActive' },
        tiePrioritySide: 'A',
        pendingPadMs: 0,
        attackDamageDealtA: 0,
        attackDamageDealtB: 0,
      },
    ]);
    joinWorld(opts);
  }
  const battleShown = (): boolean =>
    Array.from(document.querySelectorAll('[data-testid="battle-title"]')).some(isShown);
  const resultsShown = (): boolean =>
    Array.from(document.querySelectorAll('#app .tactics-results')).some(isShown);

  /** One batch: a conversation with an NPC one tile east of the player. */
  function startConversation(opts: ConnectionOptions): void {
    opts.store.upsertNpc({
      entityId: NPC_ENTITY,
      npcId: 'guide',
      zoneId: 0,
      homeX: 3,
      homeY: 2,
      wanderRadius: 0,
      dialogueTreeId: 'no-such-tree',
      interaction: { kind: 'dialogue' },
    });
    opts.store.upsertCharacter(
      {
        entityId: NPC_ENTITY,
        zoneId: 0,
        tileX: 3,
        tileY: 2,
        facing: 'South',
        action: 'Idle',
        moveStartedAtMs: 0n,
        ackedSeq: 0n,
        writtenAtMs: 0n,
        held: false,
      },
      clock.t,
    );
    opts.store.upsertConversation({
      ownerIdentity: H.identity,
      npcEntityId: NPC_ENTITY,
      currentNodeId: 'start',
    });
    joinWorld(opts);
  }
  /** One batch in which the server has ended the conversation. */
  function endConversation(opts: ConnectionOptions): void {
    opts.store.removeConversation(H.identity);
    joinWorld(opts);
  }
  const dialogueShown = (): boolean => {
    const found = document.getElementById('dialogue-overlay');
    return found !== null && isShown(found);
  };
  const dismissals = (): unknown[] => H.calls.filter((c) => c.name === 'dismissDialogue');

  const notOwnedUp = (): boolean => {
    const overlay = document.getElementById('menu-overlay');
    return (
      menuShown() &&
      overlay !== null &&
      !overlay.hasAttribute('inert') &&
      overlay.style.visibility !== 'hidden'
    );
  };
  type TextKey = Parameters<Awaited<ReturnType<typeof resolver>>['t']>[0];
  /** The gate (the not-owned one unless `title` names another) is what the player sees, and Enter on
   *  its first row checks the account in. */
  async function expectGateTakesPresses(
    step: string,
    title: TextKey = 'claim.gate.notOwned.title',
  ): Promise<void> {
    const { t } = await resolver();
    expect(menuShown(), `${step}: the gate is shown`).toBe(true);
    expect(frameTitle(), `${step}: its title`).toBe(t(title));
    expect(notOwnedUp(), `${step}: neither inert nor hidden`).toBe(true);
    const before = H.checkIns;
    tap('Enter');
    expect(H.checkIns - before, `${step}: Enter checks the account in`).toBe(1);
  }

  // WRONG IMPL KILLED: the first batch that holds the own player row lowering the gate.
  it('a not-entitled report stays up over the batches that hold the own player, with its title and line rb-190.1', async () => {
    const opts = await bootInWorld();
    const { t } = await resolver();
    worldGate(opts, { kind: 'not-entitled' });
    for (let i = 0; i < 2; i += 1) {
      joinWorld(opts);
      frames(4);
    }
    expect(menuShown()).toBe(true);
    expect(frameTitle()).toBe(t('claim.gate.notOwned.title'));
    expect(frameLine()).toBe(t('claim.gate.notOwned.body'));
    await expectGateTakesPresses('after two batches');
  });

  // WRONG IMPL KILLED: the battle's end closing the menu frame, or its results covering the gate.
  it('a gate raised over a battle stays on top as the battle ends, its results beneath rb-190.1', async () => {
    const opts = await bootInWorld();
    putBattle(opts, 'deploying');
    frames(4);
    expect(battleShown(), 'precondition: the battle is on screen').toBe(true);
    worldGate(opts, { kind: 'not-entitled' });
    joinWorld(opts);
    frames(4);
    expect(notOwnedUp(), 'over the battle').toBe(true);
    putBattle(opts, 'won');
    frames(FOUR_SECONDS);
    expect(resultsShown(), 'the results wait beneath').toBe(true);
    await expectGateTakesPresses('after the battle');
  });

  // WRONG IMPL KILLED: a battle that starts closing the gate or making it inert.
  it('a battle that starts and ends under the gate leaves it on top rb-190.1', async () => {
    const opts = await bootInWorld();
    worldGate(opts, { kind: 'not-entitled' });
    putBattle(opts, 'deploying');
    frames(4);
    await expectGateTakesPresses('in the battle');
    putBattle(opts, 'won');
    frames(4);
    await expectGateTakesPresses('after the battle');
  });

  // WRONG IMPL KILLED: a frame held for the not-owned phase alone.
  it.each<readonly [string, string, readonly WorldGateEvent[], TextKey]>([
    ['moved', 'rb-190.3', [{ kind: 'moved', movedAtMs: MOVED_AT_MS }], 'world.gate.moved.title'],
    [
      'not-owned then unreachable',
      'rb-190.1',
      [{ kind: 'not-entitled' }, { kind: 'unreachable' }],
      'world.gate.check.title',
    ],
  ])('a battle that starts and ends under a %s gate leaves it on top %s', async (_name, _criterion, events, title) => {
    const opts = await bootInWorld();
    for (const event of events) worldGate(opts, event);
    putBattle(opts, 'deploying');
    frames(4);
    await expectGateTakesPresses('in the battle', title);
    putBattle(opts, 'won');
    frames(4);
    await expectGateTakesPresses('after the battle', title);
  });

  // WRONG IMPL KILLED: the gate opening by continuing past the results the player has not read.
  it('a gate raised over shown results leaves them for after it rb-190.1', async () => {
    const opts = await bootInWorld();
    putBattle(opts, 'deploying');
    frames(4);
    putBattle(opts, 'won');
    frames(4);
    expect(resultsShown(), 'precondition: the results are on screen').toBe(true);
    worldGate(opts, { kind: 'not-entitled' });
    joinWorld(opts);
    frames(FOUR_SECONDS);
    await expectGateTakesPresses('over the results');
    worldGate(opts, { kind: 'entitled' });
    expect(menuShown(), 'the gate is down').toBe(false);
    expect(resultsShown(), 'the results are still there').toBe(true);
  });

  // WRONG IMPL KILLED: the gate ending the conversation at the server, or going with it.
  it('a gate raised in a conversation sends no dismissal and outlasts it rb-190.1', async () => {
    const opts = await bootInWorld();
    startConversation(opts);
    frames(4);
    expect(dialogueShown(), 'precondition: the conversation is on screen').toBe(true);
    worldGate(opts, { kind: 'not-entitled' });
    joinWorld(opts);
    frames(4);
    expect(dismissals()).toEqual([]);
    expect(dialogueShown(), 'the conversation is still there').toBe(true);
    await expectGateTakesPresses('in the conversation');
    endConversation(opts);
    frames(4);
    await expectGateTakesPresses('after the conversation');
  });

  // WRONG IMPL KILLED: a dialogue that opens over the gate and takes its presses.
  it('a conversation that starts under the gate leaves it on top and is not dismissed rb-190.1', async () => {
    const opts = await bootInWorld();
    worldGate(opts, { kind: 'not-entitled' });
    startConversation(opts);
    frames(4);
    await expectGateTakesPresses('in the conversation');
    expect(dismissals()).toEqual([]);
  });

  // WRONG IMPL KILLED: a hold forgotten with the connection that reported it.
  it('a gate that is up stays up through a reconnect and the batch that brings the player back rb-190.1', async () => {
    const opts = await bootInWorld();
    worldGate(opts, { kind: 'not-entitled' });
    opts.store.reset();
    opts.onReconnect(H.identity);
    joinWorld(opts);
    frames(4);
    await expectGateTakesPresses('after the reconnect');
  });

  // WRONG IMPL KILLED: a gate that leaves the walk running, or a batch that lets it run on.
  it('a direction held as the gate comes up sends no further move, and neither does a new press rb-190.4', async () => {
    const opts = await bootInWorld();
    const key = (type: 'keydown' | 'keyup'): void => {
      const init = { code: 'KeyD', bubbles: true, cancelable: true };
      window.dispatchEvent(new KeyboardEvent(type, init));
    };
    key('keydown');
    for (let i = 0; i < 20 && H.sends.length === 0; i += 1) frames(1);
    expect(H.sends.length, 'control: the held key walks').toBeGreaterThan(0);
    worldGate(opts, { kind: 'not-entitled' });
    const before = H.sends.length;
    for (let i = 0; i < 6; i += 1) {
      joinWorld(opts);
      frames(10);
    }
    expect(H.sends.length, 'the held key').toBe(before);
    key('keyup');
    frames(2);
    key('keydown');
    joinWorld(opts);
    frames(10);
    key('keyup');
    expect(H.sends.length, 'a new press').toBe(before);
  });

  // WRONG IMPL KILLED: the gate lost with the battle, the world taking presses again.
  it('a press after a battle under the gate has ended sends no move rb-190.4', async () => {
    const opts = await bootInWorld();
    tap('KeyD');
    frames(4);
    expect(H.sends.length, 'control: a press walks before the gate').toBeGreaterThan(0);
    joinWorld(opts);
    frames(20);
    worldGate(opts, { kind: 'not-entitled' });
    const before = H.sends.length;
    putBattle(opts, 'deploying');
    frames(4);
    putBattle(opts, 'won');
    frames(FOUR_SECONDS);
    for (const code of ['KeyD', 'KeyS', 'KeyA', 'KeyW']) {
      tap(code);
      joinWorld(opts);
      frames(4);
    }
    expect(H.sends.length).toBe(before);
  });

  // WRONG IMPL KILLED: a walk that goes on beneath the gate, or that the scene's end starts again.
  it.each<
    readonly [
      string,
      (opts: ConnectionOptions) => void,
      () => boolean,
      (opts: ConnectionOptions) => void,
    ]
  >([
    [
      'over a battle',
      (opts) => putBattle(opts, 'deploying'),
      battleShown,
      (opts) => putBattle(opts, 'won'),
    ],
    ['in a conversation', startConversation, dialogueShown, endConversation],
  ])('with the gate raised %s a held direction and a new press send no move, to its end and after rb-190.4', async (_name, start, shown, end) => {
    const opts = await bootInWorld();
    const key = (type: 'keydown' | 'keyup'): void => {
      const init = { code: 'KeyS', bubbles: true, cancelable: true };
      window.dispatchEvent(new KeyboardEvent(type, init));
    };
    key('keydown');
    for (let i = 0; i < 20 && H.sends.length === 0; i += 1) frames(1);
    expect(H.sends.length, 'control: the held key walks').toBeGreaterThan(0);
    start(opts);
    frames(4);
    expect(shown(), 'precondition: the scene is on screen').toBe(true);
    worldGate(opts, { kind: 'not-entitled' });
    const before = H.sends.length;
    for (let i = 0; i < 3; i += 1) {
      joinWorld(opts);
      frames(10);
    }
    expect(H.sends.length, 'the held key').toBe(before);
    key('keyup');
    frames(2);
    key('keydown');
    joinWorld(opts);
    frames(10);
    expect(H.sends.length, 'a new press').toBe(before);
    end(opts);
    frames(FOUR_SECONDS);
    key('keyup');
    expect(H.sends.length, 'the key still held as the scene ends').toBe(before);
    expect(notOwnedUp(), 'the gate is still up').toBe(true);
  });

  // WRONG IMPL KILLED: a gate held for good, and one that goes down on a batch instead.
  it('an entitled report lowers the gate and the player walks again rb-190.2', async () => {
    const opts = await bootInWorld();
    worldGate(opts, { kind: 'not-entitled' });
    joinWorld(opts);
    tap('KeyD');
    frames(4);
    expect(menuShown(), 'up until the report').toBe(true);
    expect(H.sends, 'no move behind the gate').toEqual([]);
    worldGate(opts, { kind: 'entitled' });
    expect(menuShown()).toBe(false);
    frames(4);
    tap('KeyD');
    frames(4);
    expect(H.sends.length).toBeGreaterThan(0);
  });

  // WRONG IMPL KILLED: a moved gate that a batch lowers, or that an entitled report leaves up.
  it('a moved report shows the moved title and stays through a batch, and an entitled report lowers it rb-190.3', async () => {
    const opts = await bootInWorld();
    const { t } = await resolver();
    worldGate(opts, { kind: 'moved', movedAtMs: MOVED_AT_MS });
    joinWorld(opts);
    frames(4);
    expect(menuShown()).toBe(true);
    expect(frameTitle()).toBe(t('world.gate.moved.title'));
    worldGate(opts, { kind: 'entitled' });
    expect(menuShown()).toBe(false);
  });
});

// --- no source: the status line -----------------------------------------------------------------

describe('the world account gate with no ticket source', () => {
  it('a moved report opens no frame and puts the moved line on the status line [lpw-24.5]', async () => {
    const opts = await boot(LOCAL_DOC, NO_ISSUER);
    const { tf } = await resolver();
    opts.onReady(H.identity);
    worldGate(opts, { kind: 'moved', movedAtMs: MOVED_AT_MS });
    expect(menuShown(), 'no frame').toBe(false);
    expect(statusText()).toBe(tf('world.gate.moved.body', { time: await pageTime(MOVED_AT_MS) }));
  });

  it('an unreachable report opens no frame and puts the first-visit line on the status line [lpw-24.3]', async () => {
    const opts = await boot(LOCAL_DOC, NO_ISSUER);
    const { t } = await resolver();
    opts.onReady(H.identity);
    worldGate(opts, { kind: 'unreachable' });
    expect(menuShown(), 'no frame').toBe(false);
    expect(statusText()).toBe(t('world.gate.unreachable.body'));
  });
});

// --- the desktop shell's source ------------------------------------------------------------------

describe('the booted client and the shell bridge`s worldTicket', () => {
  const TICKET = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJ0123-_Z';
  const FLOW = oidcFlowStorageKey(LOOPBACK_URI, DB);

  /** The page of the shell's own world, as the shell writes it: no fingerprint. */
  const SHELL_LOCAL_DOC: ShellDocument = {
    connection: { uri: LOOPBACK_URI, db: DB, kind: 'local' },
    host: 'desktop',
  };
  const SHELL_PRIVATE_DOC: ShellDocument = { ...PRIVATE_WSS_DOC, host: 'desktop' };

  const ticketVerb = () =>
    vi.fn((..._args: unknown[]): unknown => Promise.resolve({ kind: 'ticket', ticket: TICKET }));

  function setBridge(bridge: Record<string, unknown>): void {
    (globalThis as Record<string, unknown>)[SHELL_HOST_GLOBAL] = bridge;
  }

  /** A sign-in's return leg: the page URL to boot at, its stored half put in the tab. */
  function storeReturnLeg(): string {
    sessionStorage.setItem(`${FLOW}|state`, 'y');
    sessionStorage.setItem(`${FLOW}|verifier`, 'rb176-pkce-verifier');
    return '/?code=x&state=y';
  }

  function stubFetch() {
    const fetchSpy = vi.fn((_url: unknown, _init?: unknown) =>
      Promise.resolve({ ok: false, status: 503, json: () => Promise.resolve({}) }),
    );
    vi.stubGlobal('fetch', fetchSpy);
    return fetchSpy;
  }

  afterEach(() => {
    delete (globalThis as Record<string, unknown>)[SHELL_HOST_GLOBAL];
  });

  it.each([
    ['the shell`s own local world', SHELL_LOCAL_DOC],
    ['a private world over wss', SHELL_PRIVATE_DOC],
    [
      'a private world opened under a pin',
      {
        connection: { ...PRIVATE_WSS_DOC.connection, fingerprint: FINGERPRINT },
        host: 'desktop',
      } satisfies ShellDocument,
    ],
  ])('[rb-176.1] in the shell, %s hands connect() a source that answers the bridge`s ticket, and no world name', async (_label, doc) => {
    const worldTicket = ticketVerb();
    setBridge({ worldTicket });
    const opts = await boot(doc, NO_ISSUER);
    expect(opts.desktop, 'precondition: the page is the shell`s').toBe(true);
    expect(opts.world?.name).toBe('');
    expect(await opts.world?.tickets.ticket('anything')).toStrictEqual({
      kind: 'ticket',
      ticket: TICKET,
    });
    expect(worldTicket).toHaveBeenCalledTimes(1);
  });

  it('[rb-176.2] the bridge`s verb is not called at boot, and an ask for any world calls it with no argument', async () => {
    const worldTicket = ticketVerb();
    setBridge({ worldTicket });
    const opts = await boot(SHELL_LOCAL_DOC, NO_ISSUER);
    expect(worldTicket, 'no ask at boot').not.toHaveBeenCalled();
    await opts.world?.tickets.ticket('anything');
    expect(worldTicket.mock.calls).toEqual([[]]);
  });

  it('[rb-176.1] in the shell with the ticket issuer set too, the source is the shell`s and no OIDC client runs: a return leg in the URL stays unread', async () => {
    const fetchSpy = stubFetch();
    const url = storeReturnLeg();
    const worldTicket = ticketVerb();
    setBridge({ worldTicket });
    const opts = await boot(SHELL_LOCAL_DOC, WITH_ISSUER, url);
    expect(await opts.world?.tickets.ticket('anything')).toStrictEqual({
      kind: 'ticket',
      ticket: TICKET,
    });
    expect(worldTicket).toHaveBeenCalledTimes(1);
    expect(fetchSpy.mock.calls).toEqual([]);
    expect(window.location.search).toBe('?code=x&state=y');
    expect(sessionStorage.getItem(`${FLOW}|state`)).toBe('y');
  });

  it('[rb-176.1] in the shell, a bridge with no worldTicket hands connect() no world, though it holds the other verbs', async () => {
    setBridge({ openExternal: () => undefined, accountToken: () => ({ kind: 'none' }) });
    const opts = await boot(SHELL_LOCAL_DOC, WITH_ISSUER);
    expect(opts.desktop, 'precondition: the page is the shell`s').toBe(true);
    expect(opts.world).toBeUndefined();
  });

  it('[rb-176.2] an official page in the shell hands connect() no world, though the bridge holds worldTicket beside the accountToken it uses', async () => {
    const worldTicket = ticketVerb();
    const accountToken = (): unknown => ({ kind: 'none' });
    setBridge({ worldTicket, accountToken });
    const opts = await boot({ ...operatedDoc('official'), host: 'desktop' }, WITH_ISSUER);
    expect(opts.shellAccount, 'precondition: the bridge was read').toBe(accountToken);
    expect(opts.world).toBeUndefined();
    expect(worldTicket).not.toHaveBeenCalled();
  });

  it('[rb-176.2] a browser page ignores a worldTicket on the global: with no issuer it hands connect() no world', async () => {
    const worldTicket = ticketVerb();
    setBridge({ worldTicket });
    const opts = await boot(LOCAL_DOC, NO_ISSUER);
    expect(opts.world).toBeUndefined();
    expect(worldTicket).not.toHaveBeenCalled();
  });

  it('[rb-176.2] a browser page ignores a worldTicket on the global: with the issuer set its source is the page`s own, which reads the return leg', async () => {
    stubFetch();
    const url = storeReturnLeg();
    const worldTicket = ticketVerb();
    setBridge({ worldTicket });
    const opts = await boot(LOCAL_DOC, WITH_ISSUER, url);
    expect(opts.world?.name).toBe(`spki:${FINGERPRINT}/${DB}`);
    expect(window.location.search, 'the page`s OIDC client took the return leg').toBe('');
    expect(sessionStorage.getItem(`${FLOW}|state`)).toBeNull();
    expect(await opts.world?.tickets.ticket('anything')).toStrictEqual({ kind: 'unreachable' });
    expect(worldTicket).not.toHaveBeenCalled();
  });

  for (const event of [
    { kind: 'refused', reason: '' },
    { kind: 'unreachable' },
  ] as const satisfies readonly WorldGateEvent[]) {
    it(`[rb-176.3] in the shell with the bridge's worldTicket, a report of ${event.kind} shows the gate with one Try again row, and Enter on it checks the account in once`, async () => {
      setBridge({ worldTicket: ticketVerb() });
      const opts = await boot(SHELL_LOCAL_DOC, NO_ISSUER);
      const { t } = await resolver();
      opts.onReady(H.identity);
      worldGate(opts, event);
      expect(menuShown(), 'the menu frame is shown').toBe(true);
      expect(frameTitle()).toBe(t('world.gate.check.title'));
      expect(rowTexts()).toEqual([t('world.gate.retry.row')]);
      tap('Enter');
      expect(H.checkIns).toBe(1);
      expect(H.signIns).toBe(0);
    });
  }
});

// --- a friends server's own page in a browser ------------------------------------------------------

describe('a browser on the page a friends server serves', () => {
  /** 43 characters each, the shapes of a code, a verifier and a ticket. */
  const CODE = `Cd_-${'c'.repeat(39)}`;
  const VERIFIER = `Vf.~_-${'v'.repeat(37)}`;
  const TICKET = `Tk_-${'t'.repeat(39)}`;
  const PRIVATE_FLOW = oidcFlowStorageKey(PRIVATE_WSS_DOC.connection.uri, DB);

  function stubFetch() {
    const fetchSpy = vi.fn((_url: unknown, _init?: unknown) =>
      Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ ticket: TICKET }),
      }),
    );
    vi.stubGlobal('fetch', fetchSpy);
    return fetchSpy;
  }

  interface Submitted {
    readonly action: string | null;
    readonly fields: ReadonlyArray<readonly [string, string]>;
  }
  /** Records each form the page submits, as it stands then; nothing leaves. */
  function recordSubmits(): Submitted[] {
    const submits: Submitted[] = [];
    vi.spyOn(HTMLFormElement.prototype, 'submit').mockImplementation(() => {
      const form = Array.from(document.querySelectorAll('form')).at(-1);
      submits.push({
        action: form?.getAttribute('action') ?? null,
        fields: Array.from(form?.querySelectorAll('input') ?? []).map((i) => [i.name, i.value]),
      });
    });
    return submits;
  }

  /** The source connect() was handed. */
  function bindSource(opts: ConnectionOptions): BindTicketSource {
    const tickets = opts.world?.tickets;
    if (tickets === undefined) throw new Error('main() hands connect() no world');
    return tickets as BindTicketSource;
  }

  /** The page load a finished bind comes back with; `stored`: this tab holds its verifier. */
  function bootReturned(stored = true): Promise<ConnectionOptions> {
    pageAt(WORLD_ORIGIN);
    if (stored) sessionStorage.setItem(BIND_VERIFIER_KEY, VERIFIER);
    return boot(PRIVATE_WSS_DOC, WITH_ISSUER, `${BIND_RETURN_PATH}#code=${CODE}`);
  }

  function stubOidcEnv(): void {
    vi.stubEnv('VITE_MR_OIDC_ISSUER', 'https://id.example.test');
    vi.stubEnv('VITE_MR_OIDC_CLIENT_ID', 'client-a');
    vi.stubEnv('VITE_MR_OIDC_REDIRECT_URI', `${WORLD_ORIGIN}/`);
  }

  afterEach(() => {
    delete (globalThis as Record<string, unknown>)[SHELL_HOST_GLOBAL];
  });

  // --- before and at the press

  it('sends the account service nothing and keeps no verifier through boot and the first snapshot acs-17.1', async () => {
    const fetchSpy = stubFetch();
    const submits = recordSubmits();
    pageAt(WORLD_ORIGIN);
    const opts = await boot(PRIVATE_WSS_DOC, WITH_ISSUER);
    expect(bindSource(opts).holdsCode(), 'precondition: the bind source').toBe(false);
    opts.onReady(H.identity);
    await drainPendingWork();
    expect(fetchSpy.mock.calls).toEqual([]);
    expect(submits).toHaveLength(0);
    expect(sessionStorage.getItem(BIND_VERIFIER_KEY) === null).toBe(true);
  });

  it('the source`s sign-in posts the page`s origin and the world`s database to the build`s account service acs-17.1', async () => {
    const fetchSpy = stubFetch();
    const submits = recordSubmits();
    pageAt(WORLD_ORIGIN);
    const opts = await boot(PRIVATE_WSS_DOC, WITH_ISSUER);
    expect(await bindSource(opts).signIn()).toBe(true);
    expect(submits).toHaveLength(1);
    expect(submits[0]?.action).toBe(`${TICKET_ISSUER}/bind`);
    expect(submits[0]?.fields.map(([name]) => name)).toEqual(['return', 'db', 'challenge']);
    expect(submits[0]?.fields.slice(0, 2)).toEqual([
      ['return', WORLD_ORIGIN],
      ['db', DB],
    ]);
    expect(fetchSpy.mock.calls).toEqual([]);
  });

  // --- the return

  it('a return takes the fragment off the address before connect(), and the source holds the code acs-17.2', async () => {
    const fetchSpy = stubFetch();
    const { history } = window;
    const replaceState = history.replaceState.bind(history);
    vi.spyOn(history, 'replaceState').mockImplementation((data, unused, url) => {
      H.order.push(
        String(url).startsWith(BIND_RETURN_PATH) ? 'arrived' : JSON.stringify([data, unused, url]),
      );
      replaceState(data, unused, url);
    });
    const opts = await bootReturned();
    expect(H.order).toEqual(['arrived', JSON.stringify([null, '', '/']), 'connect']);
    expect(window.location.hash === '').toBe(true);
    expect(window.location.pathname).toBe('/');
    expect(sessionStorage.getItem(BIND_VERIFIER_KEY) === null).toBe(true);
    expect(bindSource(opts).holdsCode()).toBe(true);
    expect(fetchSpy.mock.calls).toEqual([]);
  });

  it('the returned code is redeemed once, at the build`s account service acs-17.2', async () => {
    const fetchSpy = stubFetch();
    const source = bindSource(await bootReturned());
    const first = await source.ticket('');
    expect(first.kind === 'ticket' && first.ticket === TICKET).toBe(true);
    expect(await source.ticket('')).toStrictEqual({ kind: 'sign-in-needed' });
    expect(fetchSpy.mock.calls.map(([url]) => url)).toEqual([`${TICKET_ISSUER}/bind/redeem`]);
  });

  it('a return in a tab that started no bind holds no code acs-17.2', async () => {
    const opts = await bootReturned(false);
    expect(bindSource(opts).holdsCode()).toBe(false);
    expect(window.location.hash === '').toBe(true);
  });

  // --- the world's gate and a held code

  for (const event of [
    { kind: 'not-entitled' },
    { kind: 'moved', movedAtMs: MOVED_AT_MS },
  ] as const satisfies readonly WorldGateEvent[]) {
    it(`a report of ${event.kind} while a code is held shows the gate and checks the account in once, starting no sign-in acs-17.4`, async () => {
      const submits = recordSubmits();
      const opts = await bootReturned();
      const signIn = vi.spyOn(bindSource(opts), 'signIn');
      opts.onReady(H.identity);
      worldGate(opts, event);
      expect(menuShown(), 'the gate is shown').toBe(true);
      expect(H.checkIns).toBe(1);
      expect(signIn).not.toHaveBeenCalled();
      expect(H.signIns).toBe(0);
      expect(submits).toHaveLength(0);
    });

    it(`a report of ${event.kind} once this identity has joined shows the gate and checks nothing in, though a code is held acs-17.4`, async () => {
      const opts = await bootReturned();
      opts.onReady(H.identity);
      joinWorld(opts);
      expect(bindSource(opts).holdsCode(), 'precondition: a held code').toBe(true);
      worldGate(opts, event);
      expect(menuShown(), 'the gate is shown').toBe(true);
      expect(H.checkIns).toBe(0);
    });

    // A dropped link empties the store, and the gate may report before the own row is back.
    it(`a report of ${event.kind} after a reconnect of an identity that had joined checks nothing in, though a code is held acs-17.4`, async () => {
      const opts = await bootReturned();
      opts.onReady(H.identity);
      joinWorld(opts);
      opts.store.reset();
      opts.onReconnect(H.identity);
      expect(opts.store.player(H.identity), 'precondition: no own row').toBeUndefined();
      expect(bindSource(opts).holdsCode(), 'precondition: a held code').toBe(true);
      worldGate(opts, event);
      expect(H.checkIns).toBe(0);
    });

    it(`a report of ${event.kind} after a batch with another player's row alone checks the account in once while a code is held acs-17.4`, async () => {
      const opts = await bootReturned();
      opts.onReady(H.identity);
      opts.store.upsertPlayer({
        identity: 'ab'.repeat(32),
        entityId: 8n,
        name: 'Q',
        online: true,
        discriminator: 0,
        leadLevel: 0,
      });
      opts.store.flushBatch();
      expect(bindSource(opts).holdsCode(), 'precondition: a held code').toBe(true);
      worldGate(opts, event);
      expect(H.checkIns).toBe(1);
    });

    it(`a report of ${event.kind} once the code is spent checks nothing in acs-17.4`, async () => {
      stubFetch();
      const opts = await bootReturned();
      await bindSource(opts).ticket('');
      opts.onReady(H.identity);
      worldGate(opts, event);
      expect(H.checkIns).toBe(0);
    });

    it(`a report of ${event.kind} on a page that came back with no code checks nothing in acs-17.4`, async () => {
      pageAt(WORLD_ORIGIN);
      const opts = await boot(PRIVATE_WSS_DOC, WITH_ISSUER);
      expect(bindSource(opts).holdsCode(), 'precondition: the bind source').toBe(false);
      opts.onReady(H.identity);
      worldGate(opts, event);
      expect(H.checkIns).toBe(0);
    });

    for (const [source, env] of [
      ['the OIDC source', WITH_ISSUER],
      ['no source', NO_ISSUER],
    ] as const) {
      it(`a report of ${event.kind} on a local page with ${source} checks nothing in acs-17.4`, async () => {
        const opts = await boot(LOCAL_DOC, env);
        opts.onReady(H.identity);
        worldGate(opts, event);
        expect(H.checkIns).toBe(0);
      });
    }
  }

  it('a press on the moved gate checks the account in once after this identity has joined, while a code is held acs-17.4', async () => {
    const opts = await bootReturned();
    opts.onReady(H.identity);
    joinWorld(opts);
    expect(bindSource(opts).holdsCode(), 'precondition: a held code').toBe(true);
    worldGate(opts, { kind: 'moved', movedAtMs: MOVED_AT_MS });
    expect(menuShown(), 'precondition: the gate is up').toBe(true);
    const before = H.checkIns;
    tap('Enter');
    expect(H.checkIns - before).toBe(1);
  });

  for (const event of [
    { kind: 'entitled' },
    { kind: 'sign-in-needed' },
    { kind: 'unreachable' },
    { kind: 'refused', reason: '' },
  ] as const satisfies readonly WorldGateEvent[]) {
    it(`a report of ${event.kind} while a code is held checks nothing in acs-17.4`, async () => {
      const opts = await bootReturned();
      expect(bindSource(opts).holdsCode(), 'precondition: a held code').toBe(true);
      opts.onReady(H.identity);
      worldGate(opts, event);
      expect(H.checkIns).toBe(0);
    });
  }

  for (const kind of ['sign-in-needed', 'unreachable'] as const) {
    it(`a report of ${kind} shows the gate with a way to sign in, and starts no bind until the press acs-17.4`, async () => {
      const submits = recordSubmits();
      pageAt(WORLD_ORIGIN);
      const opts = await boot(PRIVATE_WSS_DOC, WITH_ISSUER);
      opts.onReady(H.identity);
      worldGate(opts, { kind });
      await drainPendingWork();
      expect(menuShown(), 'the gate is shown').toBe(true);
      expect(rowKeys()).toContain('signIn');
      expect(H.checkIns).toBe(0);
      expect(submits).toHaveLength(0);
      tap('Enter');
      expect(H.checkIns).toBe(1);
    });
  }

  // --- which source a page gets

  for (const oidcNamed of [false, true]) {
    it(`on the world's own origin the page gets the bind source and builds no OIDC client, the OIDC names ${oidcNamed ? 'set' : 'unset'} acs-17.5`, async () => {
      if (oidcNamed) stubOidcEnv();
      const fetchSpy = stubFetch();
      sessionStorage.setItem(`${PRIVATE_FLOW}|state`, 'y');
      sessionStorage.setItem(`${PRIVATE_FLOW}|verifier`, 'acs17-pkce');
      pageAt(WORLD_ORIGIN);
      const opts = await boot(PRIVATE_WSS_DOC, WITH_ISSUER, '/?code=x&state=y');
      expect(opts.world?.name).toBe(`dns:play.example.test:443/${DB}`);
      expect(bindSource(opts).holdsCode()).toBe(false);
      expect([H.oidcClients, H.returnLegs]).toEqual([0, 0]);
      expect(window.location.search, 'the OIDC return leg stays unread').toBe('?code=x&state=y');
      expect(sessionStorage.getItem(`${PRIVATE_FLOW}|state`)).toBe('y');
      expect(fetchSpy.mock.calls).toEqual([]);
    });

    it(`on another origin the page gets no source, no gate frame and no OIDC client, the OIDC names ${oidcNamed ? 'set' : 'unset'} acs-17.5`, async () => {
      if (oidcNamed) stubOidcEnv();
      const fetchSpy = stubFetch();
      pageAt('https://other.example.test');
      const opts = await boot(PRIVATE_WSS_DOC, WITH_ISSUER, '/?code=x&state=y');
      const { t } = await resolver();
      expect(opts.world).toBeUndefined();
      expect([H.oidcClients, H.returnLegs]).toEqual([0, 0]);
      expect(window.location.search, 'the OIDC return leg stays unread').toBe('?code=x&state=y');
      opts.onReady(H.identity);
      worldGate(opts, { kind: 'unreachable' });
      expect(menuShown(), 'no frame').toBe(false);
      // A first visit to a friends server: the host notice stands beside the gate's line.
      expect(statusText()).toBe(
        `${t('world.gate.unreachable.body')} ${t('chrome.status.privateHostNotice')}`,
      );
      expect(fetchSpy.mock.calls).toEqual([]);
    });
  }

  it.each([
    'http://play.example.test',
    'https://play.example.test:8443',
    'https://www.play.example.test',
  ])('a page at %s is not the world`s own and gets no source acs-17.5', async (origin) => {
    pageAt(origin);
    const opts = await boot(PRIVATE_WSS_DOC, WITH_ISSUER);
    expect(opts.world).toBeUndefined();
    expect(H.oidcClients).toBe(0);
  });

  it('with no account service named, the world`s own page gets no source acs-17.5', async () => {
    pageAt(WORLD_ORIGIN);
    const opts = await boot(PRIVATE_WSS_DOC, NO_ISSUER);
    expect(opts.world).toBeUndefined();
    expect(H.oidcClients).toBe(0);
  });

  it('a local page in a browser keeps the source that signs in by OIDC acs-17.5', async () => {
    const opts = await boot(LOCAL_DOC, WITH_ISSUER);
    expect(opts.world?.name).toBe(`spki:${FINGERPRINT}/${DB}`);
    expect('holdsCode' in bindSource(opts)).toBe(false);
    expect([H.oidcClients, H.returnLegs]).toEqual([1, 1]);
  });

  it('a private page in the desktop shell keeps the shell`s source acs-17.5', async () => {
    const worldTicket = vi.fn(() => Promise.resolve({ kind: 'ticket', ticket: TICKET }));
    (globalThis as Record<string, unknown>)[SHELL_HOST_GLOBAL] = { worldTicket };
    pageAt(WORLD_ORIGIN);
    const opts = await boot({ ...PRIVATE_WSS_DOC, host: 'desktop' }, WITH_ISSUER);
    expect(opts.world?.name).toBe('');
    expect((await bindSource(opts).ticket('')).kind).toBe('ticket');
    expect(worldTicket).toHaveBeenCalledTimes(1);
    expect(H.oidcClients).toBe(0);
  });
});

// --- the door of a friends server --------------------------------------------------------------------

describe('a browser at the door of a friends server', () => {
  const TYPED = ['open', 'sesame'].join(' ');
  const ELLIPSIS = String.fromCharCode(0x2026);
  const TITLE = 'Server password';
  const ASKING = `Asking the server${ELLIPSIS}`;
  const LINES = {
    required: 'This server has a password. Type it to come in.',
    wrong: 'That password is not right. Try again.',
    locked: 'Too many tries. Wait a few minutes, then try again.',
    busy: 'The server is busy. Try again in a moment.',
    closed: 'This server is closed to friends right now.',
    refused: 'The server could not let you in. Try again.',
    away: 'The server did not answer. Try again.',
  } as const;
  const WITH_FIELD = ['required', 'wrong', 'locked'] as const;
  const WITHOUT_FIELD = ['busy', 'closed', 'refused', 'away'] as const;

  /** The page PRIVATE_WSS_DOC's own gate serves, booted in a browser. */
  function bootAtDoor(env: BootEnv = WITH_ISSUER): Promise<ConnectionOptions> {
    pageAt(WORLD_ORIGIN);
    return boot(PRIVATE_WSS_DOC, env);
  }

  function byId(id: string): HTMLElement {
    const node = document.getElementById(id);
    if (node === null) throw new Error(`#${id} is not in the document`);
    return node;
  }
  const field = (): HTMLInputElement => byId('menu-entry-input') as HTMLInputElement;

  function typeIn(text: string): void {
    field().value = text;
    field().dispatchEvent(new Event('input', { bubbles: true }));
  }
  function pressEnterInField(): void {
    clock.t += 100;
    field().dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Enter',
        code: 'Enter',
        bubbles: true,
        cancelable: true,
      }),
    );
  }

  /** A fetch that answers every request as a door does for `status` and `body`. */
  function stubDoor(status: number, body: Record<string, unknown>) {
    const fetchSpy = vi.fn((_url: unknown, _init?: unknown) =>
      Promise.resolve({
        ok: status === 200,
        status,
        text: () => Promise.resolve(JSON.stringify(body)),
        json: () => Promise.resolve(body),
      }),
    );
    vi.stubGlobal('fetch', fetchSpy);
    return fetchSpy;
  }

  function doorOf(opts: ConnectionOptions): NonNullable<ConnectionOptions['door']> {
    if (opts.door === undefined) throw new Error('main() hands connect() no door');
    return opts.door;
  }

  afterEach(() => {
    delete (globalThis as Record<string, unknown>)[SHELL_HOST_GLOBAL];
  });

  // --- which page knocks

  for (const [label, env] of [
    ['names an account service', WITH_ISSUER],
    ['names no account service', NO_ISSUER],
  ] as const) {
    it(`the world's own page hands connect() a door in a build that ${label} acs-18.1`, async () => {
      const opts = await bootAtDoor(env);
      expect(typeof opts.door).toBe('function');
    });
  }

  it.each([
    [
      'the desktop shell on the same document',
      { ...PRIVATE_WSS_DOC, host: 'desktop' } as ShellDocument,
      WORLD_ORIGIN,
    ],
    [
      'a local world on its own secure page',
      {
        connection: { uri: 'wss://127.0.0.1:4443/', db: DB, kind: 'local' },
      } as ShellDocument,
      'https://127.0.0.1:4443',
    ],
    ['an official server', operatedDoc('official'), 'https://gate.example:4443'],
    ['a test server', operatedDoc('test'), 'https://gate.example:4443'],
    ['a private world over ws', PRIVATE_LOOPBACK_DOC, 'http://127.0.0.1:3000'],
    ['a private world on another host', PRIVATE_WSS_DOC, 'https://other.example.test'],
    ['a private world on another port', PRIVATE_WSS_DOC, 'https://play.example.test:8443'],
  ])('%s hands connect() no door acs-18.4', async (_label, doc, origin) => {
    pageAt(origin);
    const opts = await boot(doc, WITH_ISSUER);
    expect(opts.door).toBeUndefined();
  });

  // --- what a knock sends

  it('a knock sends the password once, to the door of the page`s own origin, and answers what the door said acs-18.3', async () => {
    const fetchSpy = stubDoor(403, {
      rule: 'password',
      admitted: false,
      error: 'wrong-password',
    });
    const opts = await bootAtDoor();
    expect(fetchSpy, 'precondition: no request of the boot').not.toHaveBeenCalled();
    expect(await doorOf(opts)({ password: TYPED })).toEqual({ kind: 'password', why: 'wrong' });
    expect(fetchSpy.mock.calls.map(([url]) => url)).toEqual(['https://play.example.test/v1/door']);
    expect(fetchSpy.mock.calls[0]?.[1]).toMatchObject({
      method: 'POST',
      body: JSON.stringify({ password: TYPED }),
      redirect: 'error',
      credentials: 'omit',
    });
  });

  it('a page back from a sign-in knocks at its own door alone and keeps its code acs-18.4', async () => {
    const fetchSpy = stubDoor(200, { rule: 'password', admitted: true });
    pageAt(WORLD_ORIGIN);
    sessionStorage.setItem(BIND_VERIFIER_KEY, `Vf.~_-${'v'.repeat(37)}`);
    const opts = await boot(
      PRIVATE_WSS_DOC,
      WITH_ISSUER,
      `${BIND_RETURN_PATH}#code=Cd_-${'c'.repeat(39)}`,
    );
    const source = opts.world?.tickets as BindTicketSource | undefined;
    expect(source?.holdsCode(), 'the code waits after boot').toBe(true);
    expect(await doorOf(opts)({})).toEqual({ kind: 'enter' });
    expect(fetchSpy.mock.calls.map(([url]) => url)).toEqual(['https://play.example.test/v1/door']);
    expect(source?.holdsCode(), 'and after the knock').toBe(true);
  });

  // --- the prompt, before any join

  it('a door that wants a password raises the prompt before any join: the title, the line, the field and one Enter row acs-18.1', async () => {
    const opts = await bootAtDoor();
    worldGate(opts, { kind: 'door', why: 'required' });
    expect(menuShown(), 'the menu frame is shown').toBe(true);
    expect(frameTitle()).toBe(TITLE);
    expect(frameLine()).toBe(LINES.required);
    expect(byId('menu-entry').hidden).toBe(false);
    expect(byId('menu-entry-label').textContent).toBe('Password');
    expect(rowTexts()).toEqual(['Enter']);
  });

  for (const why of ['wrong', 'locked'] as const) {
    it(`a door that answers ${why} says so and keeps the field for another try acs-18.2`, async () => {
      const opts = await bootAtDoor();
      worldGate(opts, { kind: 'door', why });
      expect(menuShown(), 'the menu frame is shown').toBe(true);
      expect(frameTitle()).toBe(TITLE);
      expect(frameLine()).toBe(LINES[why]);
      expect(byId('menu-entry').hidden).toBe(false);
      expect(byId('menu-entry-label').textContent).toBe('Password');
      expect(rowTexts()).toEqual(['Enter']);
    });
  }

  for (const why of WITHOUT_FIELD) {
    it(`a door that answers ${why} says so with no field and one Try again row acs-18.2`, async () => {
      const opts = await bootAtDoor();
      worldGate(opts, { kind: 'door', why });
      expect(menuShown(), 'the menu frame is shown').toBe(true);
      expect(frameTitle()).toBe(TITLE);
      expect(frameLine()).toBe(LINES[why]);
      expect(byId('menu-entry').hidden).toBe(true);
      expect(rowTexts()).toEqual(['Try again']);
    });
  }

  it('a build that names no account service shows the same prompt for every answer acs-18.2', async () => {
    const opts = await bootAtDoor(NO_ISSUER);
    for (const why of [...WITH_FIELD, ...WITHOUT_FIELD]) {
      const asks = (WITH_FIELD as readonly string[]).includes(why);
      worldGate(opts, { kind: 'door', why });
      expect(menuShown(), `${why}: the menu frame is shown`).toBe(true);
      expect(frameTitle(), why).toBe(TITLE);
      expect(frameLine(), why).toBe(LINES[why]);
      expect(byId('menu-entry').hidden, `${why}: the field`).toBe(!asks);
      expect(rowTexts(), why).toEqual([asks ? 'Enter' : 'Try again']);
    }
  });

  // --- the player's press

  it('Enter in the field knocks once with the text typed and empties the field acs-18.1', async () => {
    const opts = await bootAtDoor();
    worldGate(opts, { kind: 'door', why: 'required' });
    typeIn(TYPED);
    pressEnterInField();
    expect(H.knocks).toEqual([TYPED]);
    expect(field().value).toBe('');
  });

  it('a click on the Enter row knocks once with the text typed and empties the field acs-18.1', async () => {
    const opts = await bootAtDoor();
    worldGate(opts, { kind: 'door', why: 'required' });
    typeIn(TYPED);
    rowEls()[0]?.click();
    expect(H.knocks).toEqual([TYPED]);
    expect(field().value).toBe('');
  });

  it('the typed password reaches no storage, no console and no text on the page acs-18.3', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((level) =>
      vi.spyOn(console, level).mockImplementation(() => {}),
    );
    const opts = await bootAtDoor();
    worldGate(opts, { kind: 'door', why: 'required' });
    typeIn(TYPED);
    pressEnterInField();
    expect(H.knocks, 'precondition: the password went to the connection').toEqual([TYPED]);
    worldGate(opts, { kind: 'door-asked' });
    worldGate(opts, { kind: 'door', why: 'wrong' });
    for (let i = 0; i < 4; i += 1) frame(clock.t + 600);

    for (const area of [localStorage, sessionStorage]) {
      for (let i = 0; i < area.length; i += 1) {
        const key = area.key(i) ?? '';
        expect(`${key} ${area.getItem(key)}`).not.toContain(TYPED);
      }
    }
    for (const spy of spies) {
      expect(inspect(spy.mock.calls, { depth: 8, breakLength: Infinity })).not.toContain(TYPED);
    }
    const spoken = byId('a11y-live').textContent ?? '';
    expect(spoken, 'precondition: the live region spoke').not.toBe('');
    expect(spoken).not.toContain(TYPED);
    expect(statusText()).not.toContain(TYPED);
    expect(byId('menu-overlay').textContent).not.toContain(TYPED);
  });

  it('Enter in an empty field sends nothing and gives the field focus acs-18.2', async () => {
    const opts = await bootAtDoor();
    worldGate(opts, { kind: 'door', why: 'required' });
    field().blur();
    expect(document.activeElement, 'precondition: focus is elsewhere').not.toBe(field());
    pressEnterInField();
    expect(H.knocks).toEqual([]);
    expect(document.activeElement).toBe(field());
  });

  it('Enter on the Try again row knocks once with no password acs-18.2', async () => {
    const opts = await bootAtDoor();
    worldGate(opts, { kind: 'door', why: 'away' });
    expect(H.knocks, 'nothing before the press').toEqual([]);
    tap('Enter');
    expect(H.knocks).toEqual([undefined]);
  });

  // --- a knock in flight

  it('a press while a knock is in flight sends nothing and the field keeps its text acs-18.2', async () => {
    const opts = await bootAtDoor();
    worldGate(opts, { kind: 'door', why: 'required' });
    worldGate(opts, { kind: 'door-asked' });
    expect(frameLine()).toBe(ASKING);
    typeIn(TYPED);
    pressEnterInField();
    expect(H.knocks).toEqual([]);
    expect(field().value).toBe(TYPED);
  });

  it('the answer to a knock in flight shows its own line with the field still there acs-18.2', async () => {
    const opts = await bootAtDoor();
    worldGate(opts, { kind: 'door', why: 'required' });
    worldGate(opts, { kind: 'door-asked' });
    expect(frameLine(), 'precondition: asking').toBe(ASKING);
    worldGate(opts, { kind: 'door', why: 'wrong' });
    expect(frameLine()).toBe(LINES.wrong);
    expect(byId('menu-entry').hidden).toBe(false);
  });

  // --- after the pass

  it('a pass takes the prompt down acs-18.1', async () => {
    const opts = await bootAtDoor();
    worldGate(opts, { kind: 'door', why: 'required' });
    expect(menuShown(), 'precondition: the prompt is up').toBe(true);
    worldGate(opts, { kind: 'door-asked' });
    worldGate(opts, { kind: 'door-passed' });
    expect(menuShown()).toBe(false);
  });

  it('after the pass, a world that needs a sign-in shows its account check with no password field acs-18.1', async () => {
    const opts = await bootAtDoor();
    worldGate(opts, { kind: 'door', why: 'required' });
    worldGate(opts, { kind: 'door-asked' });
    worldGate(opts, { kind: 'door-passed' });
    worldGate(opts, { kind: 'sign-in-needed' });
    opts.onReady(H.identity);
    const { t } = await resolver();
    expect(menuShown(), 'the gate is shown').toBe(true);
    expect(frameTitle()).toBe(t('claim.gate.signIn.title'));
    expect(frameLine()).toBe(t('world.gate.signIn.body'));
    expect(rowKeys()).toEqual(['signIn']);
    expect(byId('menu-entry').hidden).toBe(true);
  });

  // --- a gate that fails to paint

  // A time that is not a number makes the moved gate's own view throw.
  it('a gate event that fails to show does not throw at the connection and is reported once as a paint error acs-18.2', async () => {
    const opts = await bootAtDoor();
    const { errorRing } = await import('./shell/feedback');
    opts.onReady(H.identity);
    const before = errorRing.snapshot().length;
    expect(() => worldGate(opts, { kind: 'moved', movedAtMs: Number.NaN })).not.toThrow();
    const logged = vi
      .mocked(console.error)
      .mock.calls.filter(([first]) => first === '[screen] paint error');
    expect(logged).toHaveLength(1);
    expect((logged[0]?.[1] as Error | undefined)?.name).toBe('RangeError');
    const added = errorRing.snapshot().slice(before);
    expect(added).toHaveLength(1);
    expect(added[0]?.message.startsWith('screen paint: ')).toBe(true);
  });

  // --- the first knock

  it('a connection that reports its first knock before connect() returns leaves a page whose prompt works acs-18.1', async () => {
    H.asksInConnect = true;
    const opts = await bootAtDoor();
    expect(raf.cb, 'the boot went on to arm the frame loop').not.toBeNull();
    expect(menuShown(), 'a first knock shows nothing by itself').toBe(false);
    worldGate(opts, { kind: 'door', why: 'required' });
    typeIn(TYPED);
    pressEnterInField();
    expect(H.knocks).toEqual([TYPED]);
  });
});

// --- a player who leaves a world for good, over the real connection ----------------------------------

describe('a player who asks the world to remove them', () => {
  const TICKET = 't'.repeat(43);
  /** The page the desktop shell opens for its own world: its bridge answers tickets. */
  const SHELL_DOC: ShellDocument = {
    connection: { uri: LOOPBACK_URI, db: DB, kind: 'local' },
    host: 'desktop',
  };
  const ACCOUNT = 'myWorldAccount';
  const idOf = (hex: string) => ({ toHexString: (): string => hex });
  const accountRow = (hex: string, entitled = true) => ({
    handle: 'handle',
    identity: idOf(hex),
    entitled,
    checkedAtMs: 0n,
    isHost: false,
  });
  const playerRow = (hex: string, entityId: bigint) => ({
    identity: idOf(hex),
    entityId,
    name: 'P',
    online: true,
    discriminator: 0,
    leadLevel: 0,
  });
  const OTHER = 'ef'.repeat(32);
  const OWN_ACCOUNT = accountRow(H.identity);
  const OWN_PLAYER = playerRow(H.identity, 7n);

  const ticketVerb = () =>
    vi.fn((): unknown => Promise.resolve({ kind: 'ticket', ticket: TICKET }));
  let worldTicket = ticketVerb();

  beforeEach(() => {
    H.sdkBuilds = [];
    worldTicket = ticketVerb();
  });
  afterEach(() => {
    // Ends the connection while its listeners are attached: no timer of it outlives the case.
    window.dispatchEvent(new Event('pagehide'));
    H.realConnect = null;
    H.realConn = null;
    delete (globalThis as Record<string, unknown>)[SHELL_HOST_GLOBAL];
  });

  function buildAt(index: number): SdkBuild {
    const build = H.sdkBuilds[index];
    if (build === undefined) throw new Error(`no connection ${index} was built`);
    return build;
  }
  function tableOf(b: SdkBuild, name: string): SdkTable {
    const table = b.tables[name] ?? { rows: [], insert: [], delete: [] };
    b.tables[name] = table;
    return table;
  }

  /** Connection `b` opens, passes the server checks, and its snapshot of `rows` applies. */
  async function snapshot(b: SdkBuild, rows: Record<string, unknown[]>): Promise<void> {
    const apply = (is: (query: unknown) => boolean): void => {
      const sub = b.subs.find((s) => is(s.query));
      if (sub?.onApplied === undefined) throw new Error('a subscription was not opened');
      sub.onApplied({});
    };
    b.onConnect?.(b.conn, idOf(H.identity), 'rb195-anon');
    apply((query) => query === 'SELECT * FROM module_info');
    apply((query) => query === 'SELECT * FROM config');
    for (const [name, list] of Object.entries(rows)) tableOf(b, name).rows = [...list];
    apply(Array.isArray);
    for (const [name, list] of Object.entries(rows)) {
      for (const row of list) for (const cb of tableOf(b, name).insert) cb({}, row);
    }
    await drainPendingWork();
  }

  /** One transaction that leaves each named table holding the given rows. */
  async function transact(b: SdkBuild, rows: Record<string, unknown[]>): Promise<void> {
    const before = new Map(Object.keys(rows).map((name) => [name, tableOf(b, name).rows]));
    for (const [name, list] of Object.entries(rows)) tableOf(b, name).rows = [...list];
    for (const [name, list] of Object.entries(rows)) {
      const was = before.get(name) ?? [];
      const table = tableOf(b, name);
      for (const row of was.filter((r) => !list.includes(r))) {
        for (const cb of table.delete) cb({}, row);
      }
      for (const row of list.filter((r) => !was.includes(r))) {
        for (const cb of table.insert) cb({}, row);
      }
    }
    await drainPendingWork();
  }

  const callsTo = (name: string): unknown[] =>
    H.sdkBuilds.flatMap((b) => b.calls.filter((c) => c.name === name).map((c) => c.args));
  const checks = (): unknown[] => H.sdkBuilds.flatMap((b) => b.checks);

  function frames(count = 4): void {
    for (let i = 0; i < count; i += 1) frame(clock.t + 50);
  }

  /** Boot toward `doc` with the real connection, the own player in the world. */
  async function enter(doc: ShellDocument, account: unknown[] = [OWN_ACCOUNT]): Promise<SdkBuild> {
    const actual = await vi.importActual<typeof import('./net/connection')>('./net/connection');
    H.realConnect = actual.connect;
    if (doc.host === 'desktop') {
      (globalThis as Record<string, unknown>)[SHELL_HOST_GLOBAL] = { worldTicket };
    }
    await boot(doc, NO_ISSUER);
    const b = buildAt(0);
    await snapshot(b, { [ACCOUNT]: account });
    expect(callsTo('joinGame'), 'precondition: joined once').toHaveLength(1);
    await transact(b, { player: [OWN_PLAYER] });
    frames();
    return b;
  }

  /** The link drops and the next connection's snapshot holds `rows`. */
  async function reconnect(rows: Record<string, unknown[]>): Promise<SdkBuild> {
    const from = H.sdkBuilds.length;
    buildAt(from - 1).onDisconnect?.();
    H.realConn?.reconnectNow();
    await drainPendingWork();
    const next = buildAt(from);
    await snapshot(next, rows);
    frames();
    return next;
  }

  function byId(id: string): HTMLElement {
    const node = document.getElementById(id);
    if (node === null) throw new Error(`#${id} is not in the document`);
    return node;
  }
  const shown = (id: string): boolean => isShown(byId(id));
  const press = (id: string): void => {
    byId(id).focus();
    byId(id).click();
  };
  const profileShown = (): boolean => !['', 'none'].includes(byId('profile-overlay').style.display);

  function openPrivacy(): void {
    if (!profileShown()) tap('KeyC');
    expect(profileShown(), 'precondition: Profile is open').toBe(true);
    expect(shown('privacy-delete-btn'), 'precondition: its Privacy section shows').toBe(true);
  }
  function arm(): void {
    openPrivacy();
    press('privacy-unbind-btn');
    expect(shown('privacy-unbind-confirm-btn'), 'precondition: the confirm is armed').toBe(true);
  }

  // --- the control

  it.each([
    ['a single-player world', LOCAL_DOC],
    ['a friends server', PRIVATE_LOOPBACK_DOC],
  ])('on %s the control shows while the world holds the own account row, and no longer rb-195.1', async (_name, doc) => {
    const b = await enter(doc);
    const { t } = await resolver();
    openPrivacy();
    expect(shown('privacy-unbind-btn')).toBe(true);
    expect(byId('privacy-unbind-btn').textContent).toBe(t('privacy.action.unbind'));
    await transact(b, { [ACCOUNT]: [accountRow(OTHER)] });
    expect(shown('privacy-unbind-btn'), 'only another player`s row is left').toBe(false);
  });

  it('a player the world says does not own the game has the control rb-195.1', async () => {
    await enter(LOCAL_DOC, [accountRow(H.identity, false)]);
    openPrivacy();
    expect(shown('privacy-unbind-btn')).toBe(true);
  });

  it('an official server shows no control, even beside an own account row rb-195.1', async () => {
    const b = await enter(operatedDoc('official'), [OWN_ACCOUNT]);
    openPrivacy();
    expect(shown('privacy-unbind-btn')).toBe(false);
    await transact(b, { player: [OWN_PLAYER, playerRow(OTHER, 8n)] });
    expect(shown('privacy-unbind-btn'), 'after another batch').toBe(false);
  });

  // --- the confirmation

  it('a press sends nothing, says what is lost and puts the focus on Keep rb-195.2', async () => {
    await enter(LOCAL_DOC);
    const { t } = await resolver();
    arm();
    expect(callsTo('unbindWorldAccount')).toEqual([]);
    expect(shown('privacy-unbind-prompt')).toBe(true);
    expect(byId('privacy-unbind-prompt').textContent).toBe(t('privacy.unbind.prompt'));
    expect(document.activeElement?.id).toBe('privacy-unbind-keep-btn');
  });

  it.each<readonly [string, () => unknown]>([
    ['Keep', () => press('privacy-unbind-keep-btn')],
    ['B', () => tap('Backspace')],
    ['the Close row', () => press('profile-close-btn')],
    ['a reconnect', () => reconnect({ [ACCOUNT]: [OWN_ACCOUNT], player: [OWN_PLAYER] })],
  ])('%s disarms the confirmation rb-195.2', async (_name, leave) => {
    await enter(LOCAL_DOC);
    arm();
    await leave();
    openPrivacy();
    expect(shown('privacy-unbind-btn'), 'the control is still there').toBe(true);
    expect(shown('privacy-unbind-prompt')).toBe(false);
    expect(shown('privacy-unbind-confirm-btn')).toBe(false);
    press('privacy-unbind-confirm-btn');
    expect(callsTo('unbindWorldAccount'), 'a press on the old confirm').toEqual([]);
  });

  // --- the call

  it('the confirm calls the world once, and no other request starts until it answers rb-195.3', async () => {
    const b = await enter(LOCAL_DOC);
    arm();
    press('privacy-unbind-confirm-btn');
    expect(callsTo('unbindWorldAccount')).toEqual([{}]);
    press('privacy-unbind-confirm-btn');
    press('privacy-unbind-btn');
    press('privacy-unbind-confirm-btn');
    press('privacy-export-btn');
    await drainPendingWork();
    expect(callsTo('unbindWorldAccount'), 'after more presses').toEqual([{}]);
    expect(callsTo('requestDataExport'), 'an export beside it').toEqual([]);
    b.unbinds[0]?.reject(senderError('refused-sentinel'));
    await drainPendingWork();
    press('privacy-export-btn');
    expect(callsTo('requestDataExport'), 'control: once answered, it is sent').toEqual([{}]);
  });

  it('with the link down the confirm sends nothing, says so and stays armed rb-195.3', async () => {
    const b = await enter(LOCAL_DOC);
    const { t } = await resolver();
    arm();
    b.onDisconnect?.();
    press('privacy-unbind-confirm-btn');
    await drainPendingWork();
    expect(callsTo('unbindWorldAccount')).toEqual([]);
    expect(byId('privacy-notice').textContent).toBe(t('privacy.notice.disconnected'));
    expect(shown('privacy-unbind-confirm-btn')).toBe(true);
  });

  it('a refusal shows in the section and leaves the player in the world with no gate rb-195.4', async () => {
    const b = await enter(SHELL_DOC);
    const { t } = await resolver();
    arm();
    press('privacy-unbind-confirm-btn');
    b.unbinds[0]?.reject(senderError('refused-sentinel'));
    await drainPendingWork();
    expect(shown('privacy-notice')).toBe(true);
    expect(byId('privacy-notice').textContent).toBe('unbind-world-account: refused-sentinel');
    expect(profileShown(), 'Profile stays open').toBe(true);
    await transact(b, { player: [OWN_PLAYER, playerRow(OTHER, 8n)] });
    // The menu Profile opened from stays beneath it; a gate would close Profile and take that frame.
    expect(profileShown(), 'Profile is still open after a batch').toBe(true);
    expect(frameTitle(), 'the ordinary menu, no gate').toBe(t('menu.title'));
  });

  // --- after the answer

  /** The player confirmed on `b` and the world answered; its rows have not left yet. */
  async function beRemoved(b: SdkBuild): Promise<void> {
    arm();
    press('privacy-unbind-confirm-btn');
    const [call] = b.unbinds;
    if (call === undefined) throw new Error('the confirm called nothing');
    call.resolve();
    await drainPendingWork();
  }
  async function expectRemovedGate(step: string): Promise<void> {
    const { t } = await resolver();
    expect(menuShown(), `${step}: the gate is shown`).toBe(true);
    expect(frameTitle(), `${step}: its title`).toBe(t('world.gate.removed.title'));
    expect(frameLine(), `${step}: its line`).toBe(t('world.gate.removed.body'));
    expect(rowTexts(), `${step}: its row`).toEqual([t('world.gate.removed.row')]);
  }

  it('the answer closes Profile and shows the gate, and a batch that still holds the own player leaves it rb-195.5', async () => {
    const b = await enter(SHELL_DOC);
    await beRemoved(b);
    expect(profileShown()).toBe(false);
    await expectRemovedGate('after the answer');
    await transact(b, { player: [OWN_PLAYER, playerRow(OTHER, 8n)] });
    frames();
    await expectRemovedGate('with the own player still there');
  });

  it('a dropped link and a new snapshot keep the gate and send no join and no check rb-195.5', async () => {
    const b = await enter(SHELL_DOC);
    await beRemoved(b);
    await transact(b, { [ACCOUNT]: [], player: [] });
    const joined = callsTo('joinGame').length;
    await reconnect({});
    await expectRemovedGate('after the reconnect');
    expect(callsTo('joinGame')).toHaveLength(joined);
    expect(worldTicket).not.toHaveBeenCalled();
    expect(checks()).toEqual([]);
  });

  it('Enter on the gate`s row checks the account once, joins once and lowers the gate rb-195.5', async () => {
    const b = await enter(SHELL_DOC);
    await beRemoved(b);
    await transact(b, { [ACCOUNT]: [], player: [] });
    const next = await reconnect({});
    await expectRemovedGate('precondition');
    const joined = callsTo('joinGame').length;
    tap('Enter');
    await drainPendingWork();
    expect(worldTicket).toHaveBeenCalledTimes(1);
    expect(checks()).toEqual([{ ticket: TICKET }]);
    expect(callsTo('joinGame').slice(joined)).toEqual([{ name: '' }]);
    expect(menuShown(), 'the accepted account lowers the gate').toBe(false);
    await transact(next, { [ACCOUNT]: [OWN_ACCOUNT], player: [OWN_PLAYER] });
    frames();
    expect(menuShown(), 'in the world again').toBe(false);
  });

  it('a page with no ticket source closes Profile, says it on the status line and joins no more after a reconnect rb-195.5', async () => {
    const b = await enter(LOCAL_DOC);
    const { t } = await resolver();
    await beRemoved(b);
    expect(profileShown()).toBe(false);
    expect(menuShown(), 'no frame').toBe(false);
    expect(statusText()).toBe(t('world.gate.removed.body'));
    await transact(b, { [ACCOUNT]: [], player: [] });
    const joined = callsTo('joinGame').length;
    await reconnect({});
    expect(callsTo('joinGame')).toHaveLength(joined);
    expect(menuShown(), 'no frame after the reconnect').toBe(false);
    expect(statusText(), 'after the reconnect').toBe(t('world.gate.removed.body'));
  });
});
