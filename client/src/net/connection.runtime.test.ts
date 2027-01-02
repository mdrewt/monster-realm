// @vitest-environment happy-dom
/**
 * connection.runtime.test.ts: drives the REAL connect() through each credential decision with
 * the SDK's DbConnection builder and the OIDC client mocked, and asserts what actually reaches
 * the builder (withToken), what is persisted, and how the retry ladder behaves.
 *
 * Replaces the connection.ts text pins (ledger CT-src-net-connection#credential-wiring).
 * credentialDecision.ts's pure logic has its own tests; this file covers its WIRING in connect().
 */
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  type Mock,
  type MockInstance,
  vi,
} from 'vitest';
import { baseBatchQueries } from '../../test-util/baseBatch';
import {
  RECONNECT_ATTEMPT_TIMEOUT_MS,
  RECONNECT_BASE_DELAY_MS,
} from '../prediction/reconnectPolicy';
import {
  authKindStorageKey,
  createAuthTokenGate,
  reconnectKey,
  wasEverAuthenticated,
  writeAuthKind,
} from './authToken';
import { claimCode } from './claimCode';
import { type ConnectionOptions, connect } from './connection';
import type { RenewalOutcome, SignInMode } from './credentialDecision';
import { oidcFlowStorageKey } from './oidc';
import { AuthoritativeStore } from './store';
import { OWNER_VIEWS, type OwnerView } from './viewReconcile';
import type { DoorOutcome } from './worldDoor';
import {
  APPLY_TIMEOUT_MS,
  INITIAL_SCOPE,
  LINGER_MS,
  PREFETCH_TILES,
  syncScope,
  wantedZones,
} from './worldScope';
import {
  createShellTicketSource,
  type TicketOutcome,
  type TicketSource,
  type WorldGateEvent,
} from './worldTicket';

type Cb = (...args: unknown[]) => void;
/** One `subscriptionBuilder().subscribe(...)` call on the connection handed to onConnect. */
interface SubRec {
  /** The base set's string list, one world-scope set's string list, the protocol gate's string,
   *  or the content check's string. */
  query: readonly string[] | string | undefined;
  onApplied?: Cb;
  onError?: Cb;
  /** What the handle's `isActive()` answers; a test sets it when it applies the set. */
  active: boolean;
  unsubscribes: number;
}
/** One builder method call: its name and the exact arguments it received. */
interface BuilderCall {
  method: string;
  args: unknown[];
}
interface BuildRec {
  token: unknown;
  /** Every builder method called on this build, in call order, `build` included (recorded before
   *  `build` throws). */
  readonly calls: BuilderCall[];
  onConnect?: Cb;
  onConnectError?: Cb;
  onDisconnect?: Cb;
  onApplied?: Cb;
  readonly joinGame: ReturnType<typeof vi.fn>;
  readonly completeGuestClaim: ReturnType<typeof vi.fn>;
  readonly startGuestClaim: ReturnType<typeof vi.fn>;
  /** `procedures.checkAccount` of this build, the same function on the built connection and on
   *  the one handed to onConnect (default: resolves `{ ok: true }`). */
  readonly checkAccount: ReturnType<typeof vi.fn>;
  /** `reducers.unbindWorldAccount` of this build, on either connection object (default:
   *  resolves). */
  readonly unbindWorldAccount: ReturnType<typeof vi.fn>;
  /** Every `onInsert` handler registered on this build's `my_world_move` view, from either
   *  connection object and under either accessor spelling. */
  readonly moveInserts: Cb[];
  /** The insert and delete handlers registered on this build's two world views, from either
   *  connection object and under either accessor spelling. */
  readonly worldRows: Record<
    'myWorldAccount' | 'myWorldMove',
    { readonly insert: Cb[]; readonly delete: Cb[] }
  >;
  /** Every subscribe call, in order: the base set first. The protocol gate and the content check
   *  are not among them. */
  readonly subs: SubRec[];
  readonly disconnect: ReturnType<typeof vi.fn>;
  /** The query strings handed to the applied-snapshot subscription (conn0's builder). */
  queries?: readonly string[];
  /**
   * This build's own SDK cache by table name, read by its `db` before `H.viewRows`. Additive:
   * undefined by default, so every build reads `H.viewRows`.
   */
  viewRows?: Record<string, unknown[]>;
  /**
   * The `module_info` subscribes (the protocol gate) on the connection handed to onConnect,
   * recorded apart from `subs`. Unless `holdGate`, the harness applies each, over this build's
   * `moduleInfo` cache, as soon as the onConnect that opened it returns (the real SDK's answer
   * arrives a round trip later).
   */
  readonly gate: SubRec[];
  /** Leave this build's gate unanswered, for the test to apply or fail by hand. */
  holdGate: boolean;
  /** This build's `module_info` cache (default: one row that admits protocol 1). */
  readonly moduleInfo: ModuleInfoFake;
  /**
   * The `config` subscribes (the content check) on the connection handed to onConnect, recorded
   * apart from `gate` and `subs`. Unless `holdContentGate`, the harness applies each, over this
   * build's `config` cache, as soon as the `module_info` applied callback that opened it returns.
   */
  readonly contentGate: SubRec[];
  /** Leave this build's content gate unanswered, for the test to apply or fail by hand. */
  holdContentGate: boolean;
  /** This build's `config` cache (default: one row of content version 1). */
  readonly config: ConfigFake;
  /** What this build's `db.moveEvent.count()` answers, on either connection object (default 0n,
   *  a bigint as the SDK's `count()` returns). */
  moveEventCount: bigint;
}
interface ConfigRow {
  id: number;
  contentVersion: number;
  ownerIdentity: unknown;
}
/** The SDK's `db.config` of one build: its cached rows, whether reading it throws, and the row
 *  handlers registered on it. The same table on the built connection and on conn0. */
interface ConfigFake {
  rows: ConfigRow[];
  iterThrows: boolean;
  /** How many times the cache was read. */
  reads: number;
  readonly insert: Cb[];
  readonly update: Cb[];
  readonly delete: Cb[];
  readonly table: Record<string, (...args: unknown[]) => unknown>;
}
interface ModuleInfoRow {
  id: number;
  protocol: number;
  minClientProtocol: number;
}
/** The SDK's `db.moduleInfo` of one build: its cached rows, whether reading it throws, and the
 *  row handlers registered on it. The same table on the built connection and on conn0. */
interface ModuleInfoFake {
  rows: ModuleInfoRow[];
  iterThrows: boolean;
  /** How many times the cache was read. */
  reads: number;
  readonly insert: Cb[];
  readonly update: Cb[];
  readonly delete: Cb[];
  readonly table: Record<string, (...args: unknown[]) => unknown>;
}

/** The one query the protocol gate subscribes. */
const MODULE_INFO_QUERY = 'SELECT * FROM module_info';
/** The one query the content check subscribes. */
const CONFIG_QUERY = 'SELECT * FROM config';

const H = vi.hoisted(() => ({
  builds: [] as BuildRec[],
  renew: null as null | (() => Promise<RenewalOutcome>),
  renewCalls: 0,
  /** What the next build's startGuestClaim returns (default: resolves). */
  startGuestClaimImpl: null as null | (() => Promise<void>),
  beginSignIn: null as unknown as Mock<() => Promise<{ kind: string }>>,
  /** Per-table SDK cache contents (`conn.db.<name>.iter()`) and registered row callbacks. */
  viewRows: {} as Record<string, unknown[]>,
  rowCbs: {} as Record<string, Cb[]>,
  /**
   * qf-15: the same registrations as `rowCbs`, split by event and including onUpdate (which
   * `rowCbs` never records), so a test can hand each handler the arguments the SDK would: `(ctx,
   * row)` for insert and delete, `(ctx, oldRow, row)` for update. Additive: `rowCbs` is untouched.
   */
  rowEvents: {} as Record<string, { insert: Cb[]; update: Cb[]; delete: Cb[] }>,
  /**
   * When true, the builder's `build()` throws synchronously (a malformed URI, an SDK version
   * check), after the build was recorded in `builds`. Additive: false by default, reset in every
   * `beforeEach`.
   */
  builderThrows: false,
  /**
   * When a string, the next registration of a row handler on a table of a built connection (the
   * wiring that follows `build()` returning it) throws an Error with this message, once, and the
   * field goes back to null. Null by default.
   */
  wireThrows: null as null | string,
  /**
   * How many times each table's `iter()` (an SDK cache read) was called, by table name. Additive:
   * counting changes nothing `iter()` returns; reset by the describes that read it.
   */
  iterCalls: {} as Record<string, number>,
  /**
   * How many OIDC clients connect() constructed (the `./oidc` mock counts each createOidcClient
   * call); reset by the describes that read it.
   */
  oidcClients: 0,
  /**
   * When true the `./oidc` mock hands back the REAL createOidcClient's client, so its URL, storage
   * and fetch effects are what a test observes. False by default.
   */
  realOidc: false,
}));

vi.mock('../module_bindings', () => {
  const eventOf = new Map<string | symbol, 'insert' | 'update' | 'delete'>([
    ['onInsert', 'insert'],
    ['onUpdate', 'update'],
    ['onDelete', 'delete'],
  ]);
  const tableFor = (accessor: string, rec: BuildRec) => {
    // The two world views answer under either accessor spelling the bindings export.
    const name =
      accessor === 'my_world_account'
        ? 'myWorldAccount'
        : accessor === 'my_world_move'
          ? 'myWorldMove'
          : accessor;
    return new Proxy(
      {},
      {
        get: (_t, k) => {
          if (k === 'iter') {
            return () => {
              H.iterCalls[name] = (H.iterCalls[name] ?? 0) + 1;
              return (rec.viewRows?.[name] ?? H.viewRows[name] ?? [])[Symbol.iterator]();
            };
          }
          if (name === 'moveEvent' && k === 'count') return () => rec.moveEventCount;
          return (cb: Cb) => {
            const wireThrows = H.wireThrows;
            if (wireThrows !== null && eventOf.has(k)) {
              H.wireThrows = null;
              throw new Error(wireThrows);
            }
            if (name === 'myWorldMove' && k === 'onInsert') rec.moveInserts.push(cb);
            if (k === 'onInsert' || k === 'onDelete') {
              H.rowCbs[name] = [...(H.rowCbs[name] ?? []), cb];
            }
            const event = eventOf.get(k);
            if (event !== undefined) {
              let events = H.rowEvents[name];
              if (events === undefined) {
                events = { insert: [], update: [], delete: [] };
                H.rowEvents[name] = events;
              }
              events[event].push(cb);
              if ((name === 'myWorldAccount' || name === 'myWorldMove') && event !== 'update') {
                rec.worldRows[name][event].push(cb);
              }
            }
          };
        },
      },
    );
  };
  return {
    DbConnection: {
      builder: () => {
        // The build's `module_info` cache, one admitting row by default; the same table
        // whichever connection object (the built one, or the one handed to onConnect) reads it,
        // and never counted in H.iterCalls / H.rowEvents.
        const mi: ModuleInfoFake = {
          rows: [{ id: 0, protocol: 1, minClientProtocol: 1 }],
          iterThrows: false,
          reads: 0,
          insert: [],
          update: [],
          delete: [],
          table: {},
        };
        Object.assign(mi.table, {
          iter: () => {
            mi.reads += 1;
            if (mi.iterThrows) throw new Error('module_info cache read failed');
            return [...mi.rows][Symbol.iterator]();
          },
          count: () => mi.rows.length,
          onInsert: (cb: Cb) => {
            mi.insert.push(cb);
          },
          onUpdate: (cb: Cb) => {
            mi.update.push(cb);
          },
          onDelete: (cb: Cb) => {
            mi.delete.push(cb);
          },
          removeOnInsert: () => undefined,
          removeOnUpdate: () => undefined,
          removeOnDelete: () => undefined,
        });
        // The build's `config` cache, one row of content version 1 by default (what makeOpts'
        // client is built with); the same table on both connection objects, and never counted in
        // H.iterCalls / H.rowEvents.
        const cfg: ConfigFake = {
          rows: [
            { id: 0, contentVersion: 1, ownerIdentity: { toHexString: () => 'ee'.repeat(32) } },
          ],
          iterThrows: false,
          reads: 0,
          insert: [],
          update: [],
          delete: [],
          table: {},
        };
        Object.assign(cfg.table, {
          iter: () => {
            cfg.reads += 1;
            if (cfg.iterThrows) throw new Error('config cache read failed');
            return [...cfg.rows][Symbol.iterator]();
          },
          count: () => cfg.rows.length,
          onInsert: (cb: Cb) => {
            cfg.insert.push(cb);
          },
          onUpdate: (cb: Cb) => {
            cfg.update.push(cb);
          },
          onDelete: (cb: Cb) => {
            cfg.delete.push(cb);
          },
          removeOnInsert: () => undefined,
          removeOnUpdate: () => undefined,
          removeOnDelete: () => undefined,
        });
        const rec: BuildRec = {
          token: 'UNSET',
          calls: [],
          joinGame: vi.fn(() => Promise.resolve()),
          completeGuestClaim: vi.fn(() => Promise.resolve()),
          startGuestClaim: vi.fn(() => (H.startGuestClaimImpl ?? (() => Promise.resolve()))()),
          checkAccount: vi.fn(() => Promise.resolve({ ok: true })),
          unbindWorldAccount: vi.fn(() => Promise.resolve()),
          moveInserts: [],
          worldRows: {
            myWorldAccount: { insert: [], delete: [] },
            myWorldMove: { insert: [], delete: [] },
          },
          subs: [],
          disconnect: vi.fn(),
          gate: [],
          holdGate: false,
          moduleInfo: mi,
          contentGate: [],
          holdContentGate: false,
          config: cfg,
          moveEventCount: 0n,
        };
        H.builds.push(rec);
        const sub = {
          onApplied: (cb: Cb) => {
            rec.onApplied = cb;
            return sub;
          },
          onError: () => sub,
          subscribe: () => sub,
        };
        const isModuleInfo = (name: string): boolean =>
          name === 'moduleInfo' || name === 'module_info';
        const conn = {
          db: new Proxy(
            {},
            {
              get: (_t, name) =>
                String(name) === 'config'
                  ? cfg.table
                  : isModuleInfo(String(name))
                    ? mi.table
                    : tableFor(String(name), rec),
            },
          ),
          reducers: {
            joinGame: rec.joinGame,
            completeGuestClaim: rec.completeGuestClaim,
            startGuestClaim: rec.startGuestClaim,
            unbindWorldAccount: rec.unbindWorldAccount,
          },
          procedures: { checkAccount: rec.checkAccount },
          subscriptionBuilder: () => sub,
          // The same function as on the connection handed to onConnect: in the SDK the built
          // connection and that one are the same object.
          disconnect: rec.disconnect,
        };
        const record = (method: string, args: unknown[]): void => {
          rec.calls.push({ method, args });
        };
        const b = {
          withUri: (...args: unknown[]) => {
            record('withUri', args);
            return b;
          },
          withDatabaseName: (...args: unknown[]) => {
            record('withDatabaseName', args);
            return b;
          },
          withConfirmedReads: (...args: unknown[]) => {
            record('withConfirmedReads', args);
            return b;
          },
          withToken: (...args: unknown[]) => {
            record('withToken', args);
            rec.token = args[0];
            return b;
          },
          // Unless the build holds it, the harness applies every `module_info` set this
          // onConnect opened, over the cache, as soon as it returns (the real SDK's answer
          // arrives a round trip later), so an existing onConnect-then-applied sequence drives an
          // admitted build.
          onConnect: (cb: Cb) => {
            record('onConnect', [cb]);
            rec.onConnect = (...args: unknown[]) => {
              const before = rec.gate.length;
              cb(...args);
              if (rec.holdGate) return;
              for (const gate of rec.gate.slice(before)) {
                gate.active = true;
                gate.onApplied?.({});
              }
            };
            return b;
          },
          onConnectError: (cb: Cb) => {
            record('onConnectError', [cb]);
            rec.onConnectError = cb;
            return b;
          },
          onDisconnect: (cb: Cb) => {
            record('onDisconnect', [cb]);
            rec.onDisconnect = cb;
            return b;
          },
          build: (...args: unknown[]) => {
            record('build', args);
            if (H.builderThrows) throw new Error('builder threw');
            return conn;
          },
        };
        return b;
      },
    },
  };
});

// The OIDC client: the module's other exports are the real ones (the tests read
// oidcFlowStorageKey), every createOidcClient call is counted on H.oidcClients, and the client is
// the scripted one below, or with H.realOidc the REAL one.
vi.mock('./oidc', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./oidc')>();
  return {
    ...actual,
    createOidcClient: (...args: Parameters<typeof actual.createOidcClient>) => {
      H.oidcClients += 1;
      if (H.realOidc) return actual.createOidcClient(...args);
      return {
        consumeReturnLeg: () => false,
        beginSignIn: () => H.beginSignIn(),
        renewOrExchange: () => {
          H.renewCalls += 1;
          if (H.renew === null) throw new Error('renewOrExchange reached with no scripted outcome');
          return H.renew();
        },
      };
    },
  };
});

const URI = 'ws://test.invalid';
const DB = 'mr-test';
const ID = { toHexString: () => 'cd'.repeat(32) };

function makeOpts(): ConnectionOptions & Record<string, ReturnType<typeof vi.fn>> {
  return {
    uri: URI,
    db: DB,
    store: new AuthoritativeStore(200),
    // The OIDC mode: the account builds these cases drive are reachable only in it.
    signIn: 'oidc',
    onReady: vi.fn(),
    onReconnect: vi.fn(),
    onHydrated: vi.fn(),
    onError: vi.fn(),
    onSessionExpired: vi.fn(),
    onAuthServiceUnreachable: vi.fn(),
    onSignInFailed: vi.fn(),
    onClaimPending: vi.fn(),
    onClaimAwaitingAccount: vi.fn(),
    onClaimResult: vi.fn(),
    // The protocol this client speaks; every build's default module_info row admits it.
    clientProtocol: 1,
    // The content version this client was built with; every build's default config row carries it.
    clientContentVersion: 1,
    onProtocolMismatch: vi.fn(),
  } as unknown as ConnectionOptions & Record<string, ReturnType<typeof vi.fn>>;
}

/** Every value currently in sessionStorage / localStorage. */
const stored = (s: Storage): string[] =>
  Array.from({ length: s.length }, (_, i) => s.getItem(s.key(i) ?? '') ?? '');

const settle = () => vi.advanceTimersByTimeAsync(0);
/**
 * Run the timers until the next reconnect attempt starts (a new build, or a new credential
 * resolve on an account tab), at most a minute. Stepped by 1000 ms, the base of every backoff
 * delay, so it stops within a second of that attempt and never runs on into the attempt
 * watchdog of a build the test is about to drive.
 */
async function nextAttempt(): Promise<void> {
  const builds = H.builds.length;
  const resolves = H.renewCalls;
  for (let ms = 0; ms < 60_000; ms += 1000) {
    await vi.advanceTimersByTimeAsync(1000);
    if (H.builds.length !== builds || H.renewCalls !== resolves) break;
  }
  await settle();
}

describe('connect() credential wiring (runtime)', { sequential: true }, () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    H.builds = [];
    H.renew = null;
    H.renewCalls = 0;
    H.startGuestClaimImpl = null;
    H.viewRows = {};
    H.rowCbs = {};
    H.rowEvents = {};
    H.builderThrows = false;
    H.beginSignIn = vi.fn(() => Promise.resolve({ kind: 'transient-error' }));
    H.oidcClients = 0;
    H.realOidc = false;
    sessionStorage.clear();
    localStorage.clear();
  });
  afterEach(() => {
    window.dispatchEvent(new Event('pagehide')); // tear the connection down: no stray rebuilds
    vi.useRealTimers();
  });

  it('ANON: a never-authenticated tab makes no OIDC call, joins, and persists the anon token in sessionStorage only', async () => {
    const opts = makeOpts();
    connect(opts);
    await settle();
    expect(H.renewCalls).toBe(0);
    expect(H.builds).toHaveLength(1);
    expect(H.builds[0].token).toBeUndefined();
    H.builds[0].onConnect?.(conn0(H.builds[0]), ID, 'anon-tok');
    H.builds[0].onApplied?.();
    expect(H.builds[0].joinGame).toHaveBeenCalledWith({ name: '' });
    expect(stored(sessionStorage)).toContain('anon-tok');
    expect(stored(localStorage)).toEqual([]);
  });

  it('ANON-RECONNECT: after a drop the rebuilt connection re-supplies the saved anon token', async () => {
    const opts = makeOpts();
    connect(opts);
    await settle();
    const b0 = H.builds[0];
    b0.onConnect?.(conn0(b0), ID, 'anon-tok');
    b0.onApplied?.();
    expect(opts.onReady).toHaveBeenCalledWith(ID.toHexString());
    expect(b0.joinGame).toHaveBeenCalledWith({ name: '' });
    b0.onDisconnect?.();
    await nextAttempt();
    expect(H.builds).toHaveLength(2);
    expect(H.builds[1].token).toBe('anon-tok');
  });

  it('ACCOUNT: a renewed session builds with the account JWT, which never enters the anon slot', async () => {
    writeAuthKind(globalThis, URI, DB, 'account');
    H.renew = () => Promise.resolve({ kind: 'ok', token: 'acct-jwt' });
    const opts = makeOpts();
    connect(opts);
    await settle();
    expect(H.renewCalls).toBe(1);
    expect(H.builds[0].token).toBe('acct-jwt');
    H.builds[0].onConnect?.(conn0(H.builds[0]), ID, 'acct-jwt');
    expect(stored(sessionStorage)).not.toContain('acct-jwt');
    H.builds[0].onApplied?.();
    expect(H.builds[0].joinGame).toHaveBeenCalledTimes(1);
  });

  it('JOIN-LOGGED: the join of an applied snapshot reaches the onSend logger exactly once, on an anonymous build and on an account build with no stored code', async () => {
    // WRONG IMPL KILLED: the gate joins on the raw connection (the dev log misses the snapshot's
    // join); a join sent or logged twice.
    H.renew = () => Promise.resolve({ kind: 'ok', token: 'acct-jwt' });
    for (const kind of ['anon', 'account'] as const) {
      if (kind === 'account') writeAuthKind(globalThis, URI, DB, 'account');
      const onSend = vi.fn();
      connect({ ...makeOpts(), onSend } as ConnectionOptions);
      await settle();
      const b = H.builds[H.builds.length - 1];
      expect(b.token, `${kind}: the build under test`).toBe(
        kind === 'account' ? 'acct-jwt' : undefined,
      );
      b.onConnect?.(conn0(b), ID, 'tok');
      expect(onSend, `${kind}: nothing is sent before the snapshot`).not.toHaveBeenCalled();
      b.onApplied?.();
      await settle();
      expect(onSend.mock.calls, kind).toEqual([['joinGame', [{ name: '' }]]]);
      window.dispatchEvent(new Event('pagehide'));
    }
  });

  it('RETRY: a transient outcome never reaches the builder; a second one parks on auth-service-unreachable', async () => {
    writeAuthKind(globalThis, URI, DB, 'account');
    H.renew = () => Promise.resolve({ kind: 'transient-error' });
    const opts = makeOpts();
    const c = connect(opts);
    await settle();
    expect(H.renewCalls).toBe(1);
    expect(H.builds).toHaveLength(0);
    await nextAttempt();
    expect(H.renewCalls).toBe(2);
    expect(H.builds).toHaveLength(0);
    expect(opts.onAuthServiceUnreachable).toHaveBeenCalledTimes(1);
    expect(c.sessionState()).toBe('unreachable');
    expect(c.live()).toBeUndefined();
  });

  it('LADDER: a throwing credential resolve climbs the backoff ladder instead of dying', async () => {
    writeAuthKind(globalThis, URI, DB, 'account');
    H.renew = () => Promise.reject(new Error('boom'));
    connect(makeOpts());
    await settle();
    expect(H.builds).toHaveLength(0);
    H.renew = () => Promise.resolve({ kind: 'ok', token: 'acct-jwt' });
    await nextAttempt();
    expect(H.renewCalls).toBe(2);
    expect(H.builds.map((b) => b.token)).toEqual(['acct-jwt']);
  });

  it('SESSION-EXPIRED: an ever-authenticated tab with no session parks without building', async () => {
    writeAuthKind(globalThis, URI, DB, 'account');
    H.renew = () => Promise.resolve({ kind: 'no-session' });
    const opts = makeOpts();
    const c = connect(opts);
    await settle();
    expect(opts.onSessionExpired).toHaveBeenCalledTimes(1);
    expect(c.sessionState()).toBe('expired');
    expect(H.builds).toHaveLength(0);
  });

  it('SIGN-IN-FAILED: a failed exchange is reported AND still yields an anon connection (never the reason as a token)', async () => {
    writeAuthKind(globalThis, URI, DB, 'account');
    H.renew = () => Promise.resolve({ kind: 'exchange-failed', reason: 'state-mismatch' });
    const opts = makeOpts();
    connect(opts);
    await settle();
    expect(opts.onSignInFailed).toHaveBeenCalledWith('state-mismatch');
    expect(H.builds).toHaveLength(1);
    expect(H.builds[0].token).toBeUndefined();
  });

  it('FORCED-ANON: continueAnonymously is sticky across reconnects and stops consulting OIDC', async () => {
    writeAuthKind(globalThis, URI, DB, 'account');
    H.renew = () => Promise.resolve({ kind: 'ok', token: 'acct-jwt' });
    const c = connect(makeOpts());
    await settle();
    c.continueAnonymously();
    await settle();
    const anonBuild = H.builds[1];
    expect(anonBuild.token).not.toBe('acct-jwt');
    anonBuild.onConnect?.(conn0(anonBuild), ID, 'anon-tok');
    anonBuild.onDisconnect?.();
    await nextAttempt();
    expect(H.renewCalls).toBe(1);
    expect(H.builds[2].token).toBe('anon-tok');
  });

  it('CLAIM-VETO: an unconsumed claim code vetoes the join on an ACCOUNT build only', async () => {
    claimCode.mint(globalThis, URI, DB);
    const anonOpts = makeOpts();
    connect(anonOpts);
    await settle();
    const anon = H.builds[0];
    anon.onConnect?.(conn0(anon), ID, 'anon-tok');
    anon.onApplied?.();
    expect(anon.joinGame, 'anon builds always join').toHaveBeenCalledTimes(1);
    window.dispatchEvent(new Event('pagehide'));

    writeAuthKind(globalThis, URI, DB, 'account');
    H.renew = () => Promise.resolve({ kind: 'ok', token: 'acct-jwt' });
    const opts = makeOpts();
    connect(opts);
    await settle();
    const acct = H.builds[1];
    acct.onConnect?.(conn0(acct), ID, 'acct-jwt');
    acct.onApplied?.();
    expect(acct.joinGame).not.toHaveBeenCalled();
    expect(opts.onClaimAwaitingAccount).toHaveBeenCalledTimes(1);
  });

  /** Drives an ACCOUNT build into the AUTH-53 claim re-issue path (unconsumed code + an own
   *  account row), with `completeGuestClaim` scripted by `impl` and `onClaimResult` by `onResult`. */
  async function driveClaimReissue(
    impl: () => Promise<void>,
    onResult: (r: { ok: boolean; message: string }) => void,
  ): Promise<{ opts: ConnectionOptions & Record<string, ReturnType<typeof vi.fn>>; code: string }> {
    claimCode.mint(globalThis, URI, DB);
    writeAuthKind(globalThis, URI, DB, 'account');
    H.renew = () => Promise.resolve({ kind: 'ok', token: 'acct-jwt' });
    const opts = { ...makeOpts(), onClaimResult: vi.fn(onResult) } as unknown as ReturnType<
      typeof makeOpts
    >;
    vi.spyOn(opts.store, 'ownAccount').mockReturnValue({} as never);
    connect(opts);
    await settle();
    const acct = H.builds[0];
    acct.completeGuestClaim.mockImplementation(impl);
    acct.onConnect?.(conn0(acct), ID, 'acct-jwt');
    acct.onApplied?.();
    await settle();
    return { opts, code: claimCode.read(globalThis, URI, DB) as string };
  }

  // ts-6b-9.6 (R-polish-1-CLAIMRESULTCATCHREENTRY).
  it('a throw in the claim-success handler is not reported as a claim rejection', async () => {
    // WRONG IMPL KILLED: `.then(ok).catch(fail)` — a throwing ok-handler lands in the catch and the
    // same claim is reported twice (ok:true, then ok:false: "claim failed" after it succeeded).
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const calls: { ok: boolean; message: string }[] = [];
    // (An unhandled rejection fails the whole vitest run on its own; the logging half is asserted.)
    try {
      const { opts } = await driveClaimReissue(
        () => Promise.resolve(),
        (r) => {
          calls.push(r);
          if (r.ok) throw new Error('handler blew up');
        },
      );
      expect(H.builds[0].completeGuestClaim).toHaveBeenCalledTimes(1);
      expect(opts.onClaimResult).toHaveBeenCalledTimes(1);
      expect(calls).toEqual([{ ok: true, message: '' }]);
      expect(
        calls.some((c) => !c.ok),
        'never reported as a rejection',
      ).toBe(false);
      expect(errorSpy, 'the handler error is logged, not swallowed silently').toHaveBeenCalled();
      await settle();
      expect(calls, 'still exactly one call after the chain fully settles').toHaveLength(1);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('a rejected claim reducer is reported as exactly one ok:false', async () => {
    const calls: { ok: boolean; message: string }[] = [];
    const { opts } = await driveClaimReissue(
      () => Promise.reject(new Error('code unknown')),
      (r) => {
        calls.push(r);
      },
    );
    expect(opts.onClaimResult).toHaveBeenCalledTimes(1);
    expect(calls).toEqual([{ ok: false, message: 'code unknown' }]);
  });

  // BUG-client-never-starts-guest-claim. ADR-0179 D3: the client mints the code, stores it,
  // and registers it with start_guest_claim WHILE STILL CONNECTED AS THE GUEST — only that
  // reducer inserts the guest_claim row complete_guest_claim later resolves. The OIDC
  // redirect leaves the page, so registration must SETTLE before the hand-off.
  it('CLAIM-START: startSignIn registers the stored code via startGuestClaim, and only then begins the OIDC sign-in', async () => {
    let release: () => void = () => {};
    H.startGuestClaimImpl = () =>
      new Promise<void>((r) => {
        release = r;
      });
    const opts = makeOpts();
    const handle = connect(opts);
    await settle();
    H.builds[0].onConnect?.(conn0(H.builds[0]), ID, 'anon-tok');
    H.builds[0].onApplied?.();

    handle.startSignIn();
    const codes = stored(sessionStorage).filter((v) => /^[0-9a-f]{64}$/.test(v));
    expect(codes, 'the code is minted into per-tab storage BEFORE the reducer call').toHaveLength(
      1,
    );
    expect(H.builds[0].startGuestClaim).toHaveBeenCalledTimes(1);
    expect(H.builds[0].startGuestClaim).toHaveBeenCalledWith({ code: codes[0] });
    await settle();
    expect(
      H.beginSignIn,
      'the redirect must wait for the claim registration to settle',
    ).not.toHaveBeenCalled();

    release();
    await settle();
    expect(H.beginSignIn).toHaveBeenCalledTimes(1);
  });

  it('CLAIM-START-UNLOGGED: the claim code (a bearer secret) never reaches the dev reducer-arg logger', async () => {
    const onSend = vi.fn();
    const opts = { ...makeOpts(), onSend } as ConnectionOptions;
    const handle = connect(opts);
    await settle();
    H.builds[0].onConnect?.(conn0(H.builds[0]), ID, 'anon-tok');
    H.builds[0].onApplied?.();
    handle.startSignIn();
    await settle();
    expect(H.builds[0].startGuestClaim).toHaveBeenCalledTimes(1);
    const code = claimCode.read(globalThis, URI, DB) as string;
    expect(code).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(onSend.mock.calls)).not.toContain(code);
  });

  it('CLAIM-START-REJECTED: a refused registration blocks sign-in — code cleared, transient-error reported, no redirect', async () => {
    H.startGuestClaimImpl = () => Promise.reject(new Error('not joined'));
    const opts = makeOpts();
    const handle = connect(opts);
    await settle();
    H.builds[0].onConnect?.(conn0(H.builds[0]), ID, 'anon-tok');
    H.builds[0].onApplied?.();

    handle.startSignIn();
    await settle();
    expect(H.builds[0].startGuestClaim).toHaveBeenCalledTimes(1);
    expect(H.beginSignIn).not.toHaveBeenCalled();
    expect(opts.onSignInFailed).toHaveBeenCalledWith('transient-error');
    expect(
      claimCode.read(globalThis, URI, DB),
      'an unregistered code must not survive',
    ).toBeUndefined();
  });

  it('CLAIM-START-NO-LINK: with no live connection, nothing is minted and sign-in is refused', async () => {
    const opts = makeOpts();
    const handle = connect(opts);
    // Before the first build lands `current` is still undefined (the cold start defers it).
    handle.startSignIn();
    await settle();
    expect(H.beginSignIn).not.toHaveBeenCalled();
    expect(opts.onSignInFailed).toHaveBeenCalledWith('transient-error');
    expect(claimCode.read(globalThis, URI, DB)).toBeUndefined();
  });

  // BUG-inventory-world-readable: inventory is a PRIVATE table read through the owner-scoped
  // my_inventory Vec view. The client must subscribe the VIEW (subscribing the private table
  // errors the whole batch) and rebuild its inventory from the view's post-burst cache — the
  // view has no PK, so no onUpdate ever fires and per-row writes would race insert+delete pairs.
  it('MY-INVENTORY: subscribes the owner-scoped view, never the private table, and reconciles the store from its cache', async () => {
    const opts = makeOpts();
    connect(opts);
    await settle();
    H.builds[0].onConnect?.(conn0(H.builds[0]), ID, 'anon-tok');
    // The base snapshot applies before any view row: a view rebuilds only on a live link.
    H.builds[0].onApplied?.();
    const queries = H.builds[0].queries ?? [];
    expect(queries).toContain('SELECT * FROM my_inventory');
    expect(queries).not.toContain('SELECT * FROM inventory');

    const me = ID.toHexString();
    H.viewRows.my_inventory = [
      { invId: 1n, ownerIdentity: ID, itemId: 5, count: 3 },
      { invId: 2n, ownerIdentity: ID, itemId: 6, count: 1 },
    ];
    for (const cb of H.rowCbs.my_inventory ?? []) cb();
    await settle();
    expect(opts.store.ownInventory(me)).toEqual([
      { invId: 1n, ownerIdentity: me, itemId: 5, count: 3 },
      { invId: 2n, ownerIdentity: me, itemId: 6, count: 1 },
    ]);

    // A count change + a consumed-to-zero stack arrive as a new cache set (no onUpdate).
    H.viewRows.my_inventory = [{ invId: 1n, ownerIdentity: ID, itemId: 5, count: 2 }];
    for (const cb of H.rowCbs.my_inventory ?? []) cb();
    await settle();
    expect(opts.store.ownInventory(me)).toEqual([
      { invId: 1n, ownerIdentity: me, itemId: 5, count: 2 },
    ]);
  });

  // qf-15 (QF15.1): the zone cue names the destination zone from the `zone_def` content table. It
  // is a REGULAR public table with a primary key (`zone_id`), so unlike the PK-less views above it
  // is fed row by row (heal_location_row's idiom) and onUpdate DOES fire.
  it('the one subscription batch includes the public zone_def table exactly once and adds no other query [QF15-1-SUBSCRIBE-ZONE-DEF]', async () => {
    // WRONG IMPL KILLED: no subscription (the client never receives a zone name and the cue stays
    // silent forever); a duplicate entry or a query for a table nobody named riding along in the
    // batch (the list equality); a second subscription call of any shape, a second base batch or a
    // world-scope set the plan does not name for this build, which holds no own row (the list of
    // every subscribe call); a second protocol gate or content check (their lists); the table
    // spelled differently (`zoneDef`, `zone_defs`); `character` in the base set (every step of
    // every player in the world would reach every client).
    // Not in the batch: `trade_offer` (TS4-4-NO-TRADE-OFFER) and `character` (the world scope's
    // sets).
    const opts = makeOpts();
    connect(opts);
    await settle();
    H.builds[0].onConnect?.(conn0(H.builds[0]), ID, 'anon-tok');
    const queries = H.builds[0].queries ?? [];
    expect(queries).toContain('SELECT * FROM zone_def');
    expect(
      queries.filter((q) => q === 'SELECT * FROM zone_def'),
      'zone_def is subscribed once',
    ).toHaveLength(1);
    expect(queries, 'the base batch, query by query').toEqual(baseBatchQueries(ID.toHexString()));
    expect(
      queries.filter((q) => /\bcharacter\b/.test(q)),
      'no base query reads `character`: the world scope subscribes it by own row and by zone',
    ).toEqual([]);
    const planned = plannedScopeSets(undefined);
    expect(planned, 'precondition: with no own row the plan names no set').toEqual([]);
    const calls = H.builds[0].subs.map((sub) => sub.query);
    expect(
      calls,
      `every subscribe call besides the gate and the content check: ${JSON.stringify(calls)}`,
    ).toEqual([queries, ...planned]);
    expect(
      H.builds[0].gate.map((sub) => sub.query),
      'one protocol gate',
    ).toEqual([MODULE_INFO_QUERY]);
    expect(
      H.builds[0].contentGate.map((sub) => sub.query),
      'one content check',
    ).toEqual([CONFIG_QUERY]);
  });

  it('an inserted zone_def row stores its name by zone id, an update replaces it, a delete removes it, and each change flushes one batch [QF15-1-WIRE-ZONE-DEF]', async () => {
    // WRONG IMPL KILLED: no row handlers on `conn.db.zoneDef` (nothing is ever stored); an
    // insert-only wiring (a renamed zone keeps its old name: the update leg); an onUpdate that
    // reads the OLD row (arguments are `(ctx, oldRow, row)`: the update leg expects the new name);
    // no onDelete (a deleted zone keeps a name); a store key that is not `row.zoneId` (the width
    // and height differ from the ids on purpose); a handler that stores and never schedules the
    // batcher (no batch is delivered: the flush counts); a store write that clears the other
    // zones' names.
    const opts = makeOpts();
    connect(opts);
    await settle();
    H.builds[0].onConnect?.(conn0(H.builds[0]), ID, 'anon-tok');
    await settle();
    const events = H.rowEvents.zoneDef;
    expect(
      events,
      'precondition: connection.ts registered row handlers on conn.db.zoneDef (the camelCase accessor)',
    ).toBeDefined();
    expect(events.insert.length, 'an onInsert handler').toBeGreaterThan(0);
    expect(events.update.length, 'an onUpdate handler').toBeGreaterThan(0);
    expect(events.delete.length, 'an onDelete handler').toBeGreaterThan(0);

    const flushed = vi.fn();
    opts.store.onBatchApplied(flushed);
    const ctx = {};
    /** NON-shipped ids and names; width and height are neither the id nor each other. */
    const row = (zoneId: number, name: string) => ({ zoneId, name, width: 11, height: 13 });
    /** Run every handler of one event with the SDK's arguments, let the microtask batcher flush,
     *  and report how many batches that delivered. */
    const fire = async (handlers: Cb[], ...args: unknown[]): Promise<number> => {
      flushed.mockClear();
      for (const handler of handlers) handler(ctx, ...args);
      await settle();
      return flushed.mock.calls.length;
    };

    expect(opts.store.zoneName(7), 'nothing is stored before any row').toBeUndefined();

    expect(await fire(events.insert, row(7, 'Cobalt Reach')), 'the insert flushes one batch').toBe(
      1,
    );
    expect(opts.store.zoneName(7), 'the inserted name, by zone id').toBe('Cobalt Reach');
    expect(opts.store.zoneName(11), 'never keyed by the width').toBeUndefined();
    expect(opts.store.zoneName(13), 'never keyed by the height').toBeUndefined();

    expect(await fire(events.insert, row(2, 'Ash Hollow')), 'the second insert flushes').toBe(1);
    expect(opts.store.zoneName(2), 'the second zone has its own name').toBe('Ash Hollow');
    expect(opts.store.zoneName(7), 'and the first is untouched').toBe('Cobalt Reach');

    expect(
      await fire(events.update, row(7, 'Cobalt Reach'), row(7, 'Umber Fen')),
      'the update flushes one batch',
    ).toBe(1);
    expect(opts.store.zoneName(7), 'the NEW row wins, not the old one').toBe('Umber Fen');
    expect(opts.store.zoneName(2), 'an update touches its own zone only').toBe('Ash Hollow');

    expect(await fire(events.delete, row(7, 'Umber Fen')), 'the delete flushes one batch').toBe(1);
    expect(opts.store.zoneName(7), 'a deleted zone has no name').toBeUndefined();
    expect(opts.store.zoneName(2), 'a delete removes its own zone only').toBe('Ash Hollow');
  });

  it('STALE: a superseded build connecting late cannot save its token or claim the identity', async () => {
    const opts = makeOpts();
    const c = connect(opts);
    await settle();
    const first = H.builds[0];
    vi.spyOn(console, 'error').mockImplementation(() => {});
    first.onConnectError?.({}, new Error('refused'));
    expect(opts.onError).toHaveBeenCalledWith('connect', 'refused');
    await nextAttempt();
    expect(H.builds).toHaveLength(2);
    first.onConnect?.(conn0(first), ID, 'stale-tok');
    expect(stored(sessionStorage)).not.toContain('stale-tok');
    expect(c.identity()).toBe('');
  });
});

// =============================================================================================
// bt-12 (BT12.1): the seven tactical views — subscribed, wired to the batcher, reconciled from the
// SDK cache before the flush, one view's throw contained to that view.
// =============================================================================================
//
// SOURCE OF TRUTH: spec BT12.1 ("WHEN the client connects, IT SHALL subscribe to my_tactical_battle,
// my_battle_units, my_battle_queue, my_battle_deploy, my_battle_clock, my_battle_events and
// my_formation, ingest them into the store"); plan §3.3 (the seven strings, the camelCase handles,
// onInsert / onDelete -> batcher.schedule() and NO onUpdate, no per-row store write, seven GUARDED
// reconciles after the inventory block and before flushBatch) and REV 2b B3 (the store is read
// INSIDE a batch listener registered before the row callbacks fire; a 2-row then 1-row delivery
// deletes; the FIRST view throwing on a malformed row never starves the LAST). The SDK cache is
// `H.viewRows[<camelCase handle>]`. RED REASON: connection.ts subscribes none of the seven views,
// registers no handler on them and reconciles none of them (and the store's tactical methods throw
// `bt-12: not implemented` on the API-freeze stub).

const BT12_ME = ID.toHexString();
/** The seven camelCase table handles connection.ts reads (`conn.db.<handle>`), in plan order. */
const BT12_HANDLES = [
  'myTacticalBattle',
  'myBattleUnits',
  'myBattleQueue',
  'myBattleDeploy',
  'myBattleClock',
  'myBattleEvents',
  'myFormation',
] as const;
const BT12_QUERIES = [
  'SELECT * FROM my_tactical_battle',
  'SELECT * FROM my_battle_units',
  'SELECT * FROM my_battle_queue',
  'SELECT * FROM my_battle_deploy',
  'SELECT * FROM my_battle_clock',
  'SELECT * FROM my_battle_events',
  'SELECT * FROM my_formation',
] as const;
/** The private tables behind the views: subscribing any of them errors the whole batch. */
const BT12_PRIVATE_TABLES = [
  'battle_tactical',
  'battle_unit',
  'battle_queue',
  'battle_deploy',
  'battle_clock',
  'battle_event',
  'player_formation',
  'battle_wild_unit',
  'battle_secret',
  'battle_summary',
  'tactical_deadline_sched',
  'tactical_advance_sched',
] as const;
/** Two battle ids past 2^53. */
const BT12_B = 9_007_199_254_740_993n;
const BT12_B2 = 9_007_199_254_741_001n;

// SDK-shaped rows (plain objects, as the generated bindings deliver them).
const bt12Tactical = (battleId: bigint, mapId: number) => ({
  battleId,
  kind: { tag: 'Wild' },
  format: 1,
  mapId,
  contentVersion: 1,
  phase: { tag: 'Deploying' },
  round: 0,
  initiative: [],
  turnIdx: 0,
  turnState: { tag: 'NotActive' },
  tiePrioritySide: { tag: 'A' },
  pendingPadMs: 0,
  attackDamageDealtA: 0,
  attackDamageDealtB: 0,
});
const bt12Unit = (unitId: number) => ({
  unitId,
  battleId: BT12_B,
  side: { tag: 'A' },
  owner: ID,
  slot: 0,
  monsterId: 5n,
  wildIndex: undefined,
  speciesId: 1,
  level: 5,
  affinity: { tag: 'Plant' },
  x: 1,
  y: 1,
  curHp: 20,
  stats: { hp: 20, attack: 5, defense: 5, speed: 5, spAttack: 5, spDefense: 5 },
  skillIds: [],
  status: undefined,
  ap: 6,
  stridesUsed: 0,
  attacks: 0,
  budgetLast: undefined,
  guard: false,
  firstStand: false,
  movement: { tag: 'Walk' },
  stride: 3,
  stance: undefined,
  state: { tag: 'Active' },
});
const bt12Queue = (unitId: number) => ({
  unitId,
  battleId: BT12_B,
  owner: ID,
  entries: [{ tag: 'EndTurn' }],
  submittedAtMs: 1n,
});
const bt12Deploy = (deployId: bigint) => ({
  deployId,
  battleId: BT12_B,
  owner: ID,
  side: { tag: 'A' },
  picks: [{ monsterId: 5n, slot: 0 }],
  locked: false,
});
const bt12Clock = (clockId: bigint) => ({
  clockId,
  battleId: BT12_B,
  side: { tag: 'A' },
  player: ID,
  windowSeq: 1,
  windowOpenMs: undefined,
  deadlineMs: undefined,
  windowsThisUnitTurn: 0,
  idleMsTotal: 0n,
  autopassCount: 0,
});
const bt12Event = (eventId: bigint, seq: number) => ({
  eventId,
  battleId: BT12_B,
  seq,
  round: 1,
  payload: { tag: 'BattleStarted', value: { round: 1 } },
});
const bt12Formation = (monsterIds: bigint[]) => ({ ownerIdentity: ID, monsterIds });
const bt12SdkMonster = {
  speciesId: 1,
  affinity: { tag: 'Plant' },
  level: 5,
  currentHp: 20,
  maxHp: 20,
  stats: { hp: 20, attack: 5, defense: 5, speed: 5, spAttack: 5, spDefense: 5 },
  knownSkillIds: [1],
  status: undefined,
};
const bt12SdkBattle = (battleId: bigint) => ({
  battleId,
  playerIdentity: ID,
  opponentIdentity: { toHexString: () => '00'.repeat(32) },
  state: {
    sideA: { active: 0, team: [bt12SdkMonster] },
    sideB: { active: 0, team: [bt12SdkMonster] },
    outcome: { tag: 'Ongoing' },
    turnNumber: 1,
    weather: undefined,
  },
  partyMonsterIds: [5n],
  opponentMonsterIds: [],
  createdAtMs: 0n,
});

/** What the store shows for the six readable tactical views (the deploy map has no accessor). */
function bt12Seen(store: AuthoritativeStore): Record<string, unknown> {
  return {
    tactical: [BT12_B, BT12_B2].filter((id) => store.tacticalBattle(id) !== undefined),
    units: store.battleUnits(BT12_B).map((u) => u.unitId),
    queues: store.ownQueue(BT12_B, BT12_ME).map((q) => q.unitId),
    clocks: store.battleClocks(BT12_B).map((c) => c.clockId),
    events: store.battleEvents(BT12_B).map((e) => e.eventId),
    formation: store.ownFormation(BT12_ME)?.monsterIds ?? null,
  };
}

/** Run every `event` handler registered on each named handle, as the SDK would: `(ctx, row)`. */
function bt12Fire(event: 'insert' | 'delete', handles: readonly string[]): void {
  for (const handle of handles) {
    for (const cb of H.rowEvents[handle]?.[event] ?? []) cb({}, {});
  }
}

/**
 * Connect, build, land the onConnect (the subscription call) of the first build and apply its
 * base snapshot, as the SDK does before any view row: a view rebuilds only on a live link. The
 * apply schedules no batch, so every view stays marked and the test's first batch rebuilds them
 * all; the scope timer it starts is cleared by the describe's `pagehide`.
 */
async function bt12Connect(): Promise<ReturnType<typeof makeOpts>> {
  const opts = makeOpts();
  connect(opts);
  await settle();
  H.builds[0].onConnect?.(conn0(H.builds[0]), ID, 'anon-tok');
  H.builds[0].onApplied?.();
  await settle();
  return opts;
}

describe('connect(): the tactical views (bt-12, BT12.1)', { sequential: true }, () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    H.builds = [];
    H.renew = null;
    H.renewCalls = 0;
    H.startGuestClaimImpl = null;
    H.viewRows = {};
    H.rowCbs = {};
    H.rowEvents = {};
    H.builderThrows = false;
    H.beginSignIn = vi.fn(() => Promise.resolve({ kind: 'transient-error' }));
    sessionStorage.clear();
    localStorage.clear();
  });
  afterEach(() => {
    window.dispatchEvent(new Event('pagehide'));
    vi.useRealTimers();
  });

  it('the one subscription batch names each of the seven owner-scoped tactical views exactly once and no private battle table [BT12-1-SUBSCRIBE-SEVEN]', async () => {
    // WRONG IMPL KILLED: a view left out (its rows never reach the client: the deploy panel or the
    // results never show); a view subscribed twice (its own count); the PRIVATE table subscribed
    // instead of its view (`battle_unit`, `player_formation`: a private table errors the WHOLE
    // batch and onApplied never fires — every session would hang); a view spelled differently
    // (`my_battle_unit`, `myFormation`).
    await bt12Connect();
    const queries = H.builds[0].queries ?? [];
    for (const query of BT12_QUERIES) {
      expect(
        queries.filter((q) => q === query),
        `${query} is subscribed exactly once`,
      ).toHaveLength(1);
    }
    expect(
      queries.filter((q) => BT12_PRIVATE_TABLES.some((table) => q.endsWith(` ${table}`))),
      'no private battle table is subscribed',
    ).toEqual([]);
    expect(
      queries.filter((q) => /\bcharacter\b/.test(q)),
      'no base query reads `character`: the world scope subscribes it by own row and by zone',
    ).toEqual([]);
  });

  it('each tactical view registers an insert and a delete handler and never an update handler; a handler writes nothing to the store itself, and one insert or one delete is exactly one flushed batch that reconciles the view from the SDK cache [BT12-1-VIEW-HANDLERS]', async () => {
    // WRONG IMPL KILLED: a handle spelled snake_case or misnamed (no handler on the camelCase
    // accessor connection.ts must read); an onUpdate handler on a view (a PK-less view never fires
    // one: wiring it implies a delivery guarantee the SDK does not make); no onDelete (a deleted row
    // never schedules the flush, so the store keeps it); a handler that writes its row into the
    // store (a view's insert+delete pair arrives unordered: the delete half would wipe the row the
    // insert half wrote); a handler that never schedules the batcher; two flushes for one event.
    const opts = await bt12Connect();
    const flushed = vi.fn();
    opts.store.onBatchApplied(flushed);
    const rowsFor: Record<(typeof BT12_HANDLES)[number], unknown[]> = {
      myTacticalBattle: [bt12Tactical(BT12_B, 7)],
      myBattleUnits: [bt12Unit(3)],
      myBattleQueue: [bt12Queue(3)],
      myBattleDeploy: [bt12Deploy(13n)],
      myBattleClock: [bt12Clock(19n)],
      myBattleEvents: [bt12Event(29n, 1)],
      myFormation: [bt12Formation([37n])],
    };
    /** Whether the store shows the handle's row (null: the deploy map has no accessor). */
    const shows = (handle: (typeof BT12_HANDLES)[number]): boolean | null => {
      const s = opts.store;
      switch (handle) {
        case 'myTacticalBattle':
          return s.tacticalBattle(BT12_B) !== undefined;
        case 'myBattleUnits':
          return s.battleUnits(BT12_B).length > 0;
        case 'myBattleQueue':
          return s.ownQueue(BT12_B, BT12_ME).length > 0;
        case 'myBattleDeploy':
          return null;
        case 'myBattleClock':
          return s.battleClocks(BT12_B).length > 0;
        case 'myBattleEvents':
          return s.battleEvents(BT12_B).length > 0;
        case 'myFormation':
          return s.ownFormation(BT12_ME) !== undefined;
        default:
          return handle satisfies never;
      }
    };
    for (const handle of BT12_HANDLES) {
      const events = H.rowEvents[handle];
      expect(
        events,
        `${handle}: connection.ts registered row handlers on conn.db.${handle}`,
      ).toBeDefined();
      if (events === undefined) continue;
      expect(events.insert.length, `${handle}: an onInsert handler`).toBeGreaterThan(0);
      expect(events.delete.length, `${handle}: an onDelete handler`).toBeGreaterThan(0);
      expect(events.update.length, `${handle}: NO onUpdate handler on a view`).toBe(0);
      const row = rowsFor[handle][0];

      // The handler is handed a row while the SDK cache is still empty: it must write nothing.
      H.viewRows[handle] = [];
      flushed.mockClear();
      for (const cb of events.insert) cb({}, row);
      expect(shows(handle), `${handle}: the insert handler wrote nothing to the store`).not.toBe(
        true,
      );
      await settle();
      expect(
        flushed.mock.calls.length,
        `${handle}: an empty cache changes nothing, so the flush wakes nobody (no per-row write)`,
      ).toBe(0);

      // The row in the cache, one insert: exactly one flushed batch, and the row lands.
      H.viewRows[handle] = rowsFor[handle];
      flushed.mockClear();
      for (const cb of events.insert) cb({}, row);
      await settle();
      expect(flushed.mock.calls.length, `${handle}: one insert, one flushed batch`).toBe(1);
      if (shows(handle) !== null) {
        expect(shows(handle), `${handle}: the cached row landed`).toBe(true);
      }

      // The cache emptied, one delete: exactly one flushed batch, and the row is gone.
      H.viewRows[handle] = [];
      flushed.mockClear();
      for (const cb of events.delete) cb({}, row);
      await settle();
      expect(flushed.mock.calls.length, `${handle}: one delete, one flushed batch`).toBe(1);
      if (shows(handle) !== null) {
        expect(shows(handle), `${handle}: the deleted row is gone`).toBe(false);
      }
    }
  });

  it('the flush rebuilds every tactical view from the SDK cache BEFORE the batch listeners run: a listener registered first already reads the new rows, once per burst, and a 2-row then 1-row then empty cache leaves exactly 2, 1 and 0 rows [BT12-1-RECONCILE-FROM-CACHE]', async () => {
    // WRONG IMPL KILLED: the reconciles placed AFTER flushBatch() (the listener — main.ts's
    // refreshBattle — paints the PRE-burst store: the deploy panel opens one batch late or never);
    // a reconcile run only on the first flush or only when its own handle fired; an upsert-only
    // reconcile (the 2-then-1 delivery keeps the stale row: deletes are not only-when-empty); a
    // flush per handle instead of one per burst (the listener runs seven times); the formation
    // wired with the per-row my_account idiom (an empty cache keeps the old formation).
    const opts = await bt12Connect();
    const seen: Record<string, unknown>[] = [];
    opts.store.onBatchApplied(() => {
      seen.push(bt12Seen(opts.store));
    });

    H.viewRows.myTacticalBattle = [bt12Tactical(BT12_B, 7), bt12Tactical(BT12_B2, 11)];
    H.viewRows.myBattleUnits = [bt12Unit(3), bt12Unit(5)];
    H.viewRows.myBattleQueue = [bt12Queue(3), bt12Queue(5)];
    H.viewRows.myBattleDeploy = [bt12Deploy(13n), bt12Deploy(17n)];
    H.viewRows.myBattleClock = [bt12Clock(19n), bt12Clock(23n)];
    H.viewRows.myBattleEvents = [bt12Event(29n, 1), bt12Event(31n, 2)];
    H.viewRows.myFormation = [bt12Formation([37n, 41n])];
    bt12Fire('insert', BT12_HANDLES);
    await settle();
    expect(seen, 'one burst of row callbacks is one flushed batch').toHaveLength(1);
    expect(seen[0], 'inside the listener, every view already reads the cached rows').toEqual({
      tactical: [BT12_B, BT12_B2],
      units: [3, 5],
      queues: [3, 5],
      clocks: [19n, 23n],
      events: [29n, 31n],
      formation: [37n, 41n],
    });

    H.viewRows.myTacticalBattle = [bt12Tactical(BT12_B, 7)];
    H.viewRows.myBattleUnits = [bt12Unit(3)];
    H.viewRows.myBattleQueue = [bt12Queue(3)];
    H.viewRows.myBattleDeploy = [bt12Deploy(13n)];
    H.viewRows.myBattleClock = [bt12Clock(19n)];
    H.viewRows.myBattleEvents = [bt12Event(29n, 1)];
    H.viewRows.myFormation = [bt12Formation([41n])];
    bt12Fire('delete', BT12_HANDLES);
    await settle();
    expect(seen, 'the second burst is the second batch').toHaveLength(2);
    expect(seen[1], 'a row absent from the cache is deleted from every view').toEqual({
      tactical: [BT12_B],
      units: [3],
      queues: [3],
      clocks: [19n],
      events: [29n],
      formation: [41n],
    });

    for (const handle of BT12_HANDLES) H.viewRows[handle] = [];
    bt12Fire('delete', BT12_HANDLES);
    await settle();
    expect(seen, 'the third burst is the third batch').toHaveLength(3);
    expect(seen[2], 'an emptied cache empties every view and clears the formation').toEqual({
      tactical: [],
      units: [],
      queues: [],
      clocks: [],
      events: [],
      formation: null,
    });
  });

  it('a malformed row that makes the FIRST tactical view`s converter throw is contained to that view: the other six (the formation, last, included), the monster, battle and inventory views all land, the batch still flushes and the throw is logged [BT12-1-RECONCILE-ISOLATED]', async () => {
    // WRONG IMPL KILLED: the seven reconciles in ONE shared try (the first view's throw starves the
    // other six: the formation never lands); the tactical reconciles placed inside the monster /
    // battle try ahead of them (the battle view starves too); no guard at all (the throw escapes
    // the batcher and no batch is ever delivered); a guard that swallows silently (no log line).
    const opts = await bt12Connect();
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const flushed = vi.fn();
      opts.store.onBatchApplied(flushed);
      const malformed = new Proxy(
        {},
        {
          get: () => {
            throw new Error('malformed my_tactical_battle row');
          },
        },
      );
      H.viewRows.myTacticalBattle = [malformed, bt12Tactical(BT12_B2, 11)];
      H.viewRows.myBattleUnits = [bt12Unit(3)];
      H.viewRows.myBattleQueue = [bt12Queue(3)];
      H.viewRows.myBattleDeploy = [bt12Deploy(13n)];
      H.viewRows.myBattleClock = [bt12Clock(19n)];
      H.viewRows.myBattleEvents = [bt12Event(29n, 1)];
      H.viewRows.myFormation = [bt12Formation([37n])];
      H.viewRows.my_inventory = [{ invId: 43n, ownerIdentity: ID, itemId: 5, count: 3 }];
      H.viewRows.myBattle = [bt12SdkBattle(47n)];
      bt12Fire('insert', [...BT12_HANDLES, 'my_inventory']);
      await settle();

      expect(flushed, 'the batch is still delivered, once').toHaveBeenCalledTimes(1);
      expect(
        opts.store.ownFormation(BT12_ME)?.monsterIds,
        'the LAST view (my_formation) still lands',
      ).toEqual([37n]);
      expect(
        opts.store.battleUnits(BT12_B).map((u) => u.unitId),
        'units land',
      ).toEqual([3]);
      expect(
        opts.store.ownQueue(BT12_B, BT12_ME).map((q) => q.unitId),
        'plans land',
      ).toEqual([3]);
      expect(
        opts.store.battleClocks(BT12_B).map((c) => c.clockId),
        'clocks land',
      ).toEqual([19n]);
      expect(
        opts.store.battleEvents(BT12_B).map((e) => e.eventId),
        'events land',
      ).toEqual([29n]);
      expect(opts.store.ownInventory(BT12_ME), 'the inventory view is intact').toEqual([
        { invId: 43n, ownerIdentity: BT12_ME, itemId: 5, count: 3 },
      ]);
      expect(opts.store.ongoingBattle(BT12_ME)?.battleId, 'the battle view is intact').toBe(47n);
      expect(
        errors.mock.calls.some((call) => call[0] === '[net] view reconcile threw; flushing anyway'),
        'the contained throw is logged',
      ).toBe(true);
    } finally {
      errors.mockRestore();
    }
  });
});

// =============================================================================================
// ts-3 (M-trade-sessions): the `my_trade_session` view — subscribed (never the private
// `trade_session`), wired to the batcher with onInsert / onDelete and NO onUpdate (a PK-less Vec
// view), reconciled from the SDK cache (`conn.db.myTradeSession.iter()`) in its OWN guarded block
// before the flush, so a converter throw starves no other reconcile.
//
// SOURCE OF TRUTH: memory/projects/monster-realm-ts-3-plan.md §Contracts › Store (`connection.ts`).
// RED REASON: connection.ts subscribes no session view, registers no handler on it and reconciles
// nothing into `store.allTradeSessions()` (which does not exist yet).
// =============================================================================================

/** A `my_trade_session` row as the bindings deliver it (identities as SDK objects). */
const ts3Row = (sessionId: bigint, revision = 1n) => ({
  sessionId,
  opener: ID,
  partner: { toHexString: () => 'bb'.repeat(32) },
  openerOffer: { monsterIds: [5n], items: [{ itemId: 3, qty: 1 }], currency: 2n, cards: [] },
  partnerOffer: { monsterIds: [], items: [], currency: 0n, cards: [] },
  openerConfirmed: false,
  partnerConfirmed: false,
  revision,
  createdAtMs: 1n,
});

describe('connect(): the trade session view (ts-3)', { sequential: true }, () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    H.builds = [];
    H.renew = null;
    H.renewCalls = 0;
    H.startGuestClaimImpl = null;
    H.viewRows = {};
    H.rowCbs = {};
    H.rowEvents = {};
    H.builderThrows = false;
    H.beginSignIn = vi.fn(() => Promise.resolve({ kind: 'transient-error' }));
    sessionStorage.clear();
    localStorage.clear();
  });
  afterEach(() => {
    window.dispatchEvent(new Event('pagehide'));
    vi.useRealTimers();
  });

  it('the one subscription batch names my_trade_session exactly once and never the private trade_session [TS3-SUBSCRIBE-SESSION-VIEW]', async () => {
    // WRONG IMPL KILLED: the view left out (the editor and the Trades rows never see a session);
    // the PRIVATE table subscribed (it errors the whole batch: onApplied never fires and every
    // session hangs); the view subscribed twice.
    await bt12Connect();
    const queries = H.builds[0].queries ?? [];
    expect(queries.filter((q) => q === 'SELECT * FROM my_trade_session')).toHaveLength(1);
    expect(queries, 'never the private table').not.toContain('SELECT * FROM trade_session');
    expect(queries.filter((q) => q.endsWith(' trade_session'))).toEqual([]);
    expect(
      queries.filter((q) => /\bcharacter\b/.test(q)),
      'no base query reads `character`: the world scope subscribes it by own row and by zone',
    ).toEqual([]);
  });

  it('ts-4.4: no trade_offer query is subscribed, no handler is registered on the trade_offer table, and a trade_offer row delivered by the SDK changes no store state and flushes no batch [TS4-4-NO-TRADE-OFFER]', async () => {
    // WRONG IMPL KILLED: the `trade_offer` query kept (the client ingests every public offer);
    // the query dropped but the onInsert / onUpdate / onDelete handlers kept on
    // `conn.db.trade_offer` (or a camelCase `tradeOffer`); a handler that writes the row into
    // the session map or schedules a flush (a trade_offer row would wake every batch listener).
    const opts = await bt12Connect();
    const queries = H.builds[0].queries ?? [];
    expect(
      queries.filter((q) => /trade_?offer/i.test(q)),
      'no query names the trade_offer table',
    ).toEqual([]);
    expect(
      Object.keys(H.rowEvents).filter((name) => /trade_?offer/i.test(name)),
      'no handler on the trade_offer table handle',
    ).toEqual([]);

    const flushed = vi.fn();
    opts.store.onBatchApplied(flushed);
    const offerRow = {
      tradeId: 7n,
      initiator: ID,
      counterparty: { toHexString: () => 'bb'.repeat(32) },
      initiatorMonsterIds: [5n],
      initiatorItems: [],
      initiatorCurrency: 0n,
      counterpartyMonsterIds: [],
      counterpartyItems: [],
      counterpartyCurrency: 0n,
      initiatorCards: [],
      counterpartyCards: [],
      status: { tag: 'Pending' },
      createdAtMs: 1n,
    };
    for (const name of ['trade_offer', 'tradeOffer']) {
      const events = H.rowEvents[name];
      for (const cb of events?.insert ?? []) cb({}, offerRow);
      for (const cb of events?.update ?? []) cb({}, offerRow, offerRow);
      for (const cb of events?.delete ?? []) cb({}, offerRow);
    }
    await settle();
    expect(flushed, 'a trade_offer row flushes no batch').toHaveBeenCalledTimes(0);
    expect(opts.store.allTradeSessions(), 'nor lands in the session map').toEqual([]);
    const store = opts.store as unknown as Record<string, unknown>;
    for (const member of ['ownTradeOffer', 'allTradeOffers', 'upsertTradeOffer']) {
      expect(Reflect.has(store, member), `the store has no ${member}`).toBe(false);
    }
  });

  it('myTradeSession registers onInsert and onDelete and no onUpdate; a burst of callbacks is ONE flushed batch, and the store is rebuilt from the view cache inside it (a row leaving the cache leaves the store)', async () => {
    // WRONG IMPL KILLED: no handler on `conn.db.myTradeSession` (nothing is ever reconciled); an
    // onUpdate (a PK-less view never fires one); a per-row store write (an unordered insert+delete
    // pair would wipe the row the insert half wrote); a flush per callback; the reconcile placed
    // after flushBatch (a listener would read the pre-burst sessions: the editor one batch late);
    // an upsert-only reconcile (a cancelled session never leaves).
    const opts = await bt12Connect();
    const events = H.rowEvents.myTradeSession;
    expect(events, 'handlers on conn.db.myTradeSession').toBeDefined();
    if (events === undefined) return;
    expect(events.insert.length).toBeGreaterThan(0);
    expect(events.delete.length).toBeGreaterThan(0);
    expect(events.update.length, 'no onUpdate on a view').toBe(0);

    const seen: bigint[][] = [];
    opts.store.onBatchApplied(() => {
      seen.push(opts.store.allTradeSessions().map((s) => s.sessionId));
    });
    H.viewRows.myTradeSession = [ts3Row(9n), ts3Row(4n)];
    for (const cb of events.insert) cb({}, ts3Row(9n));
    for (const cb of events.insert) cb({}, ts3Row(4n));
    await settle();
    expect(seen, 'one burst, one batch, the cache already reconciled').toEqual([[4n, 9n]]);
    expect(opts.store.allTradeSessions()[0]?.opener, 'converted: the identity hex').toBe(
      ID.toHexString(),
    );

    H.viewRows.myTradeSession = [ts3Row(9n, 2n)];
    for (const cb of events.delete) cb({}, ts3Row(4n));
    for (const cb of events.insert) cb({}, ts3Row(9n, 2n));
    await settle();
    expect(seen, 'the second burst is the second batch').toEqual([[4n, 9n], [9n]]);
    expect(opts.store.allTradeSessions()[0]?.revision).toBe(2n);

    H.viewRows.myTradeSession = [];
    for (const cb of events.delete) cb({}, ts3Row(9n, 2n));
    await settle();
    expect(opts.store.allTradeSessions(), 'the emptied cache empties the store').toEqual([]);
  });

  it('a malformed my_trade_session row that makes the converter throw is contained: the inventory, battle and tactical views still land, the batch still flushes once and the throw is logged', async () => {
    // WRONG IMPL KILLED: the session reconcile inside another view's try (its throw would starve
    // that view's siblings); no guard at all (the throw escapes the batcher and no batch is ever
    // delivered); a silent swallow (no log line).
    const opts = await bt12Connect();
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const flushed = vi.fn();
      opts.store.onBatchApplied(flushed);
      const malformed = new Proxy(
        {},
        {
          get: () => {
            throw new Error('malformed my_trade_session row');
          },
        },
      );
      H.viewRows.myTradeSession = [malformed];
      H.viewRows.my_inventory = [{ invId: 43n, ownerIdentity: ID, itemId: 5, count: 3 }];
      H.viewRows.myBattle = [bt12SdkBattle(47n)];
      H.viewRows.myFormation = [bt12Formation([37n])];
      for (const cb of H.rowEvents.myTradeSession?.insert ?? []) cb({}, {});
      bt12Fire('insert', ['my_inventory', 'myFormation']);
      await settle();
      expect(flushed, 'the batch is still delivered, once').toHaveBeenCalledTimes(1);
      expect(opts.store.ownInventory(BT12_ME)).toEqual([
        { invId: 43n, ownerIdentity: BT12_ME, itemId: 5, count: 3 },
      ]);
      expect(opts.store.ongoingBattle(BT12_ME)?.battleId).toBe(47n);
      expect(opts.store.ownFormation(BT12_ME)?.monsterIds).toEqual([37n]);
      expect(errors.mock.calls.length, 'the contained throw is logged').toBeGreaterThan(0);
    } finally {
      errors.mockRestore();
    }
  });
});

// =============================================================================================
// sr-4b (SR4B.3): the bounded leaderboard. The base batch subscribes the profile rows of the
// `leaderboard_top` members through a join, then the connection's own profile row by its
// identity, and no whole-table `profile` query; a profile row that leaves the subscription (a
// member that fell out of the top 100) is dropped from the store.
// SOURCE OF TRUTH: specs/monster-realm-v2/M-scale-readiness.spec.md §sr-4b (sr-4b.3).
// =============================================================================================

/** The members' profile rows: the join on the membership table, as subscribed. */
const SR4B_JOIN_QUERY =
  'SELECT profile.* FROM profile JOIN leaderboard_top ON profile.identity = leaderboard_top.identity';
/** A connection identity unlike `ID` and with no period, so a reversed, truncated, borrowed or
 *  constant hex in the own-row query shows. */
const SR4B_HEX = Array.from({ length: 32 }, (_, i) =>
  ((i * 37 + 11) % 256).toString(16).padStart(2, '0'),
).join('');
const SR4B_ID = { toHexString: () => SR4B_HEX };
/** The SDK's profile row, as the handlers receive it. */
const sr4bProfileRow = (hex: string, name: string, rating: number) => ({
  identity: { toHexString: () => hex },
  name,
  rating,
  wins: 3,
  losses: 1,
});

describe('connect(): the bounded leaderboard subscription (sr-4b)', { sequential: true }, () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    H.builds = [];
    H.renew = null;
    H.renewCalls = 0;
    H.startGuestClaimImpl = null;
    H.viewRows = {};
    H.rowCbs = {};
    H.rowEvents = {};
    H.builderThrows = false;
    H.beginSignIn = vi.fn(() => Promise.resolve({ kind: 'transient-error' }));
    sessionStorage.clear();
    localStorage.clear();
  });
  afterEach(() => {
    window.dispatchEvent(new Event('pagehide'));
    vi.useRealTimers();
  });

  it('the base batch subscribes the leaderboard_top-joined profile rows once, then the connection`s own profile row by its identity once, and no whole-table profile query [SR4B.3]', async () => {
    // WRONG IMPL KILLED: the whole-table `SELECT * FROM profile` kept (every profile reaches every
    // client) or kept beside the two; the join dropped (the board shows the own row alone); the
    // own-row query dropped (a caller outside the top 100 never sees their own rating); the own
    // row keyed on another identity, a constant, a truncated hex or a hex without `0x`; a
    // duplicate of either query.
    expect(SR4B_HEX, 'fixture: a 64-digit lowercase hex identity').toMatch(/^[0-9a-f]{64}$/);
    const opts = makeOpts();
    connect(opts);
    await settle();
    H.builds[0].onConnect?.(conn0(H.builds[0]), SR4B_ID, 'anon-tok');
    const queries = H.builds[0].queries ?? [];
    const own = `SELECT * FROM profile WHERE identity = 0x${SR4B_HEX}`;
    expect(
      queries.filter((q) => q === SR4B_JOIN_QUERY),
      'the leaderboard_top join, once',
    ).toHaveLength(1);
    expect(
      queries.filter((q) => /^SELECT \* FROM profile WHERE identity = 0x[0-9a-f]{64}$/.test(q)),
      'one own-row query, and it names this connection`s identity',
    ).toEqual([own]);
    expect(
      queries.filter((q) => /\bprofile\b/.test(q)),
      'no other query reads profile (no whole-table query): the join, then the own row',
    ).toEqual([SR4B_JOIN_QUERY, own]);
    expect(queries, 'no whole-table profile query').not.toContain('SELECT * FROM profile');
  });

  it('a profile row deleted from the subscription leaves the store: profile() and allProfiles() drop it, the other rows stay as they were, and the delete flushes one batch [SR4B.3]', async () => {
    // WRONG IMPL KILLED: no onDelete on `conn.db.profile` (a member that fell out of the top 100
    // stays on every board); a removal keyed on anything but the row's identity hex; a removal
    // that clears every profile; a handler that removes and never schedules the batcher (the
    // board does not repaint until some other row arrives).
    const opts = makeOpts();
    connect(opts);
    await settle();
    H.builds[0].onConnect?.(conn0(H.builds[0]), SR4B_ID, 'anon-tok');
    await settle();
    const events = H.rowEvents.profile;
    expect(events, 'precondition: row handlers on conn.db.profile').toBeDefined();
    if (events === undefined) return;
    expect(events.insert.length, 'an onInsert handler').toBeGreaterThan(0);
    expect(events.delete.length, 'an onDelete handler').toBeGreaterThan(0);

    const leaver = 'ab'.repeat(32);
    const stayer = 'ef'.repeat(32);
    for (const cb of events.insert) cb({}, sr4bProfileRow(leaver, 'Leaver', 1500));
    for (const cb of events.insert) cb({}, sr4bProfileRow(stayer, 'Stayer', 1400));
    for (const cb of events.insert) cb({}, sr4bProfileRow(SR4B_HEX, 'Own', 900));
    await settle();
    expect(
      opts.store
        .allProfiles()
        .map((p) => p.identity)
        .sort(),
      'precondition: the three rows are stored',
    ).toEqual([leaver, stayer, SR4B_HEX].sort());

    const flushed = vi.fn();
    opts.store.onBatchApplied(flushed);
    for (const cb of events.delete) cb({}, sr4bProfileRow(leaver, 'Leaver', 1500));
    await settle();
    expect(flushed, 'the delete flushes one batch').toHaveBeenCalledTimes(1);
    expect(opts.store.profile(leaver), 'the deleted row is gone').toBeUndefined();
    expect(
      opts.store
        .allProfiles()
        .map((p) => p.identity)
        .sort(),
      'only the deleted row left',
    ).toEqual([stayer, SR4B_HEX].sort());
    expect(opts.store.profile(stayer), 'the other rows are untouched').toEqual({
      identity: stayer,
      name: 'Stayer',
      rating: 1400,
      wins: 3,
      losses: 1,
    });
  });
});

// =============================================================================================
// The world scope: `character` is subscribed as the own row plus one set per wanted zone, each a
// handle of its own, driven by worldScope.ts. These tests drive the REAL connect() with the SDK
// faked: what is subscribed and when, what a warp does, what a rebuild and a failed set do.
// =============================================================================================

/** The query sets the world scope's plan names for a client with no warps whose own character is
 *  `own`: none without an own row. Read from the real plan, a first sync from the initial state. */
function plannedScopeSets(
  own: { entityId: bigint; zoneId: number; tileX: number; tileY: number } | undefined,
): readonly (readonly string[])[] {
  const step = syncScope(INITIAL_SCOPE, {
    wantEntity: own?.entityId,
    ownZone: own?.zoneId,
    wantZones: wantedZones(own, [], PREFETCH_TILES),
    now: 0,
  });
  return step.effects.flatMap((effect) => (effect.kind === 'subscribe' ? [effect.queries] : []));
}

const WS_E = 77n;
/** The own-row set's query list. */
const WS_OWN_QUERY: readonly string[] = ['SELECT * FROM character WHERE entity_id = 77'];
/** A zone set's query list: its `character` rows, then its `move_event` rows. */
const wsZoneQuery = (zone: number): readonly string[] => [
  `SELECT * FROM character WHERE zone_id = ${zone}`,
  `SELECT * FROM move_event WHERE zone_id = ${zone}`,
];
/** Whether a subscribe's queries are one world-scope set's. */
const wsIsScopeSet = (query: SubRec['query']): boolean =>
  Array.isArray(query) &&
  query.every(
    (q) =>
      q.startsWith('SELECT * FROM character WHERE ') ||
      q.startsWith('SELECT * FROM move_event WHERE '),
  );
const wsPlayer = (entityId: bigint = WS_E, identity: { toHexString(): string } = ID) => ({
  identity,
  entityId,
  name: 'Tester',
  online: true,
  discriminator: 0,
  leadLevel: 0,
});
const wsChar = (entityId: bigint, zoneId: number, tileX = 2, tileY = 2) => ({
  entityId,
  zoneId,
  tileX,
  tileY,
  facing: { tag: 'Down' },
  action: { tag: 'Idle' },
  moveStartedAtMs: 0n,
  ackedSeq: 0n,
});
/** Run build `buildIdx`'s handler for one row event, as the SDK would. */
function wsFire(
  table: 'character' | 'player' | 'moveEvent',
  event: 'insert' | 'update' | 'delete',
  args: unknown[],
  buildIdx = 0,
): void {
  const cb = H.rowEvents[table]?.[event][buildIdx];
  if (cb === undefined) throw new Error(`no ${table}.${event} handler for build ${buildIdx}`);
  cb({}, ...args);
}
/** The world-scope subscribes of a build: every subscribe after the base set. */
const wsSubs = (b: BuildRec): SubRec[] => b.subs.slice(1);
const wsQueries = (b: BuildRec): unknown[] => wsSubs(b).map((sub) => sub.query);
function wsApply(sub: SubRec | undefined): void {
  if (sub === undefined) throw new Error('no such subscribe');
  sub.active = true;
  sub.onApplied?.();
}
function wsReject(sub: SubRec | undefined, message = 'bad query'): void {
  if (sub === undefined) throw new Error('no such subscribe');
  sub.active = false;
  sub.onError?.({ event: new Error(message) });
}
const wsUnsubscribes = (b: BuildRec): number =>
  b.subs.reduce((total, sub) => total + sub.unsubscribes, 0);
/** Options whose scope-facing callbacks are typed mocks. */
function wsOpts() {
  const onError = vi.fn<(where: string, message: string) => void>();
  const onScopeSettled = vi.fn<(settled: boolean) => void>();
  const onOwnWarp = vi.fn<(newZoneId: number) => void>();
  const opts: ConnectionOptions = { ...makeOpts(), onError, onScopeSettled, onOwnWarp };
  return { opts, onError, onScopeSettled, onOwnWarp };
}
type WsOpts = ReturnType<typeof wsOpts>;
const wsErrors = (w: WsOpts, where: string): unknown[][] =>
  w.onError.mock.calls.filter(([at]) => at === where);
const wsLinkErrors = (w: WsOpts): unknown[][] => wsErrors(w, 'link');

/** Connect, apply the base set, then deliver the own player row and the own character row, each
 *  set applied as it is issued: the login sequence, ending settled in `zone`. */
async function wsSettled(zone = 0, w: WsOpts = wsOpts(), tileX = 2, tileY = 2) {
  const handle = connect(w.opts);
  await settle();
  const b = H.builds[0];
  b.onConnect?.(conn0(b), ID, 'anon-tok');
  b.onApplied?.();
  wsFire('player', 'insert', [wsPlayer()]);
  wsApply(wsSubs(b)[0]);
  wsFire('character', 'insert', [wsChar(WS_E, zone, tileX, tileY)]);
  wsApply(wsSubs(b)[1]);
  return { handle, w, b };
}
/** Zones 0 and 1, each with one warp on (1,5) into the other, as the content has them. */
const wsZoneWarps = (zoneId: number) =>
  zoneId === 0 || zoneId === 1 ? [{ from: { x: 1, y: 5 }, to_zone: 1 - zoneId }] : [];
/** Options as `wsOpts`, with the two-zone warp table. */
function wsPrefetchOpts(): WsOpts {
  const w = wsOpts();
  return { ...w, opts: { ...w.opts, zoneWarps: wsZoneWarps } };
}
/** Move the own row one step inside its zone. */
function wsStep(zone: number, from: [number, number], to: [number, number]): void {
  wsFire('character', 'update', [wsChar(WS_E, zone, ...from), wsChar(WS_E, zone, ...to)]);
}

describe('connect(): the world scope', { sequential: true }, () => {
  beforeEach(() => {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'],
    });
    H.builds = [];
    H.renew = null;
    H.renewCalls = 0;
    H.startGuestClaimImpl = null;
    H.viewRows = {};
    H.rowCbs = {};
    H.rowEvents = {};
    H.builderThrows = false;
    H.beginSignIn = vi.fn(() => Promise.resolve({ kind: 'transient-error' }));
    sessionStorage.clear();
    localStorage.clear();
  });
  afterEach(() => {
    window.dispatchEvent(new Event('pagehide'));
    vi.useRealTimers();
  });

  it('login: nothing beyond the base set until the own player row, then the own-row set, then the own zone once the own character row arrives; settled only when both are applied [WS-LOGIN]', async () => {
    // WRONG IMPL KILLED: a zone assumed before the own row says which (zone 0 subscribed for a
    // character that is in zone 1); the zone set issued before the own-row set applied a row;
    // settled reported on the first applied set; a query text other than the canonical one.
    const w = wsOpts();
    const handle = connect(w.opts);
    await settle();
    const b = H.builds[0];
    b.onConnect?.(conn0(b), ID, 'anon-tok');
    expect(b.subs, 'onConnect issues the base set alone').toHaveLength(1);
    b.onApplied?.();
    expect(wsQueries(b), 'no own player row yet: nothing to scope by').toEqual([]);
    expect(w.onScopeSettled.mock.calls, 'the scope opens unsettled').toEqual([[false]]);

    // Another player's rows decide nothing.
    const other = { toHexString: () => 'ee'.repeat(32) };
    wsFire('player', 'insert', [wsPlayer(5n, other)]);
    wsFire('character', 'insert', [wsChar(5n, 1)]);
    expect(wsQueries(b)).toEqual([]);

    wsFire('player', 'insert', [wsPlayer()]);
    expect(wsQueries(b), 'the own-row set, by entity id').toEqual([WS_OWN_QUERY]);
    wsApply(wsSubs(b)[0]);
    expect(wsQueries(b), 'no own character row yet: no zone').toEqual([WS_OWN_QUERY]);

    wsFire('character', 'insert', [wsChar(WS_E, 1)]);
    expect(wsQueries(b), 'the zone the own row is in, never an assumed one').toEqual([
      WS_OWN_QUERY,
      wsZoneQuery(1),
    ]);
    expect(handle.worldScope()).toEqual({
      own: 'active',
      zones: [{ zoneId: 1, state: 'pending' }],
      settled: false,
      moveEvents: { cached: 0, received: 0 },
    });
    expect(w.onScopeSettled.mock.calls).toEqual([[false]]);

    wsApply(wsSubs(b)[1]);
    expect(w.onScopeSettled.mock.calls).toEqual([[false], [true]]);
    expect(handle.worldScope()).toEqual({
      own: 'active',
      zones: [{ zoneId: 1, state: 'active' }],
      settled: true,
      moveEvents: { cached: 0, received: 0 },
    });
    // Nothing else is ever issued while nothing changes.
    await vi.advanceTimersByTimeAsync(30_000);
    expect(b.subs).toHaveLength(3);
    expect(wsUnsubscribes(b)).toBe(0);
    expect(b.disconnect).not.toHaveBeenCalled();
  });

  it('a second tab: the own player row is already there when the base set applies, and the scope follows the own character row into zone 1 [WS-SECOND-TAB]', async () => {
    const { b, handle } = await wsSettled(1);
    expect(wsQueries(b)).toEqual([WS_OWN_QUERY, wsZoneQuery(1)]);
    expect(handle.worldScope().settled).toBe(true);
  });

  it('with an own row delivered, the subscribe calls are one gate, one content check, the one base batch and exactly the sets the world scope plans for that row, and the failure names any other call [rb-154 C1.3]', async () => {
    // Reads every subscribe call the build issued after the own player row and the own character
    // row (zone 1, no warps) arrived and both sets applied, then a quiet stretch: any call besides
    // one gate, one content check, one base batch and the planned sets fails and is printed.
    // WRONG IMPL KILLED: a scratch subscribe of another table; the base batch subscribed twice;
    // an own-row set for another entity; a zone set for a zone the plan does not want; a planned
    // set subscribed twice; a second gate or content check.
    const { b } = await wsSettled(1);
    await vi.advanceTimersByTimeAsync(30_000);
    const planned = plannedScopeSets({ entityId: WS_E, zoneId: 1, tileX: 2, tileY: 2 });
    expect(planned, 'precondition: the plan names the own-row set and one zone set').toHaveLength(
      2,
    );
    // The base batch is found by its contents, wherever it sits among the calls.
    const base = JSON.stringify(baseBatchQueries(ID.toHexString()));
    const callTexts = b.subs.map((sub) => JSON.stringify(sub.query));
    const rest = [...callTexts];
    const baseAt = rest.indexOf(base);
    if (baseAt >= 0) rest.splice(baseAt, 1);
    const neither = [...rest];
    const missing: string[] = [];
    for (const set of planned.map((p) => JSON.stringify(p))) {
      const at = neither.indexOf(set);
      if (at >= 0) neither.splice(at, 1);
      else missing.push(set);
    }
    expect(
      neither,
      `calls that are neither the one base batch nor a planned set: ${neither.join(' ')}`,
    ).toEqual([]);
    expect(
      callTexts.filter((text) => text === base),
      `one base batch among the subscribe calls: ${callTexts.join(' ')}`,
    ).toHaveLength(1);
    expect(missing, `planned sets never subscribed: ${missing.join(' ')}`).toEqual([]);
    expect(
      [...rest].sort(),
      'the calls besides the base batch are exactly the planned sets',
    ).toEqual(planned.map((p) => JSON.stringify(p)).sort());
    expect(
      b.gate.map((sub) => sub.query),
      'one protocol gate',
    ).toEqual([MODULE_INFO_QUERY]);
    expect(
      b.contentGate.map((sub) => sub.query),
      'one content check',
    ).toEqual([CONFIG_QUERY]);
  });

  it('a warp is one own-row update: exactly one onOwnWarp, before the store takes the row, and the new zone is subscribed inside that same callback; the old zone is unsubscribed once, after the new one applied and the linger passed [WS-WARP]', async () => {
    // WRONG IMPL KILLED: onOwnWarp after ingestChar (switchZone would run against a store already
    // in the new zone); the zone subscribe left to the timer (one tick of empty zone on top of
    // the round trip); the old zone unsubscribed at the warp, or before the new one applied (a
    // frame with neither zone's rows); unsubscribed twice.
    const w = wsOpts();
    const seen: { storeZone: number | undefined; subs: number }[] = [];
    const { b } = await wsSettled(0, w);
    w.onOwnWarp.mockImplementation(() => {
      seen.push({
        storeZone: w.opts.store.ownCharacter(ID.toHexString())?.row.zoneId,
        subs: b.subs.length,
      });
    });
    const zone0 = wsSubs(b)[1];
    w.onScopeSettled.mockClear();

    wsFire('character', 'update', [wsChar(WS_E, 0, 1, 5), wsChar(WS_E, 1, 1, 5)]);
    expect(w.onOwnWarp.mock.calls).toEqual([[1]]);
    expect(
      seen,
      'at onOwnWarp the store still holds the old row and nothing is issued yet',
    ).toEqual([{ storeZone: 0, subs: 3 }]);
    expect(w.opts.store.ownCharacter(ID.toHexString())?.row.zoneId).toBe(1);
    expect(wsQueries(b), 'issued by the time the update callback returns').toEqual([
      WS_OWN_QUERY,
      wsZoneQuery(0),
      wsZoneQuery(1),
    ]);
    expect(w.onScopeSettled.mock.calls).toEqual([[false]]);
    expect(wsUnsubscribes(b), 'the old zone is held').toBe(0);

    // Four seconds on the new zone is still not applied: the old zone is held.
    await vi.advanceTimersByTimeAsync(4_000);
    expect(wsUnsubscribes(b)).toBe(0);
    wsApply(wsSubs(b)[2]);
    expect(w.onScopeSettled.mock.calls).toEqual([[false], [true]]);
    expect(wsUnsubscribes(b), 'applied, but the linger has not passed').toBe(0);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(zone0.unsubscribes, 'the old zone, once').toBe(1);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(wsUnsubscribes(b)).toBe(1);
    expect(b.subs).toHaveLength(4);
    expect(w.onOwnWarp).toHaveBeenCalledTimes(1);
  });

  it('a zone whose linger has ended is held while the own zone is not applied, and released once it is [WS-WARP-CHAIN]', async () => {
    // WRONG IMPL KILLED: the old zone released on its linger alone. After a second warp the
    // first zone's linger ends while the third zone's set is still inside its timeout; with
    // zone 0 gone the store would hold no zone the player has been drawn in.
    const { b } = await wsSettled(0);
    const zone0 = wsSubs(b)[1];
    wsFire('character', 'update', [wsChar(WS_E, 0, 1, 5), wsChar(WS_E, 1, 1, 5)]);
    wsApply(wsSubs(b)[2]);
    await vi.advanceTimersByTimeAsync(4_000);
    wsFire('character', 'update', [wsChar(WS_E, 1, 1, 5), wsChar(WS_E, 2, 1, 5)]);
    expect(wsQueries(b)).toEqual([WS_OWN_QUERY, wsZoneQuery(0), wsZoneQuery(1), wsZoneQuery(2)]);

    // 5.5 s after zone 0 was left, 1.5 s into zone 2's subscribe.
    await vi.advanceTimersByTimeAsync(1_500);
    expect(wsUnsubscribes(b), 'zone 0 has lingered; zone 2 is not applied').toBe(0);

    wsApply(wsSubs(b)[3]);
    expect(zone0.unsubscribes, 'released in the step that applied the own zone').toBe(1);
    expect(wsUnsubscribes(b), 'zone 1 was left 1.5 s ago').toBe(1);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(wsSubs(b).map((sub) => sub.unsubscribes)).toEqual([0, 1, 1, 0]);
  });

  it('a bounce back into the old zone inside the linger re-subscribes nothing and unsubscribes nothing until the zone left last has lingered [WS-BOUNCE]', async () => {
    const { b } = await wsSettled(0);
    wsFire('character', 'update', [wsChar(WS_E, 0), wsChar(WS_E, 1)]);
    wsApply(wsSubs(b)[2]);
    await vi.advanceTimersByTimeAsync(2_000);
    wsFire('character', 'update', [wsChar(WS_E, 1), wsChar(WS_E, 0)]);
    expect(b.subs, 'zone 0 is still held: no new subscribe').toHaveLength(4);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(wsUnsubscribes(b), 'zone 0 is wanted again; zone 1 has lingered 4 s').toBe(0);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(wsSubs(b).map((sub) => sub.unsubscribes)).toEqual([0, 0, 1]);
  });

  it('within four tiles of a warp the destination zone is subscribed, in the step that crossed the line; the warp is then one own-row update that subscribes nothing and never unsettles; both zones are held while the row stands by the return warp [WS-PREFETCH]', async () => {
    // WRONG IMPL KILLED: no prefetch (the warp issues the destination's subscribe and the scope
    // is unsettled for a round trip); a distance other than four; the prefetch left to the
    // 500 ms timer; the warps of zone 0 read for a row that stands in zone 1 (zone 0 would be
    // released while the player stands on the return warp); a prefetched set gating `settled`.
    const w = wsPrefetchOpts();
    // (6,5) is five tiles from the warp on (1,5).
    const { b, handle } = await wsSettled(0, w, 6, 5);
    expect(wsQueries(b), 'five tiles away: the own zone alone').toEqual([
      WS_OWN_QUERY,
      wsZoneQuery(0),
    ]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(b.subs, 'standing five tiles away issues nothing').toHaveLength(3);
    w.onScopeSettled.mockClear();

    wsStep(0, [6, 5], [5, 5]);
    expect(wsQueries(b), 'four tiles away: issued by the time the update callback returns').toEqual(
      [WS_OWN_QUERY, wsZoneQuery(0), wsZoneQuery(1)],
    );
    expect(
      handle.worldScope(),
      'a prefetched set that is pending leaves the scope settled',
    ).toEqual({
      own: 'active',
      zones: [
        { zoneId: 0, state: 'active' },
        { zoneId: 1, state: 'pending' },
      ],
      settled: true,
      moveEvents: { cached: 0, received: 0 },
    });
    wsApply(wsSubs(b)[2]);
    for (const x of [4, 3, 2]) wsStep(0, [x + 1, 5], [x, 5]);
    expect(b.subs, 'walking on toward the warp issues nothing more').toHaveLength(4);

    // The warp: the own row leaves zone 0's set and enters zone 1's, both held, so it is an update.
    wsFire('character', 'update', [wsChar(WS_E, 0, 2, 5), wsChar(WS_E, 1, 1, 5)]);
    expect(w.onOwnWarp.mock.calls).toEqual([[1]]);
    expect(b.subs, 'the destination is already held: the warp subscribes nothing').toHaveLength(4);
    expect(w.onScopeSettled.mock.calls, 'and the scope never left settled').toEqual([]);
    expect(handle.worldScope()).toEqual({
      own: 'active',
      zones: [
        { zoneId: 0, state: 'active' },
        { zoneId: 1, state: 'active' },
      ],
      settled: true,
      moveEvents: { cached: 0, received: 0 },
    });

    // Standing on the arrival tile is standing on zone 1's warp back: zone 0 stays wanted.
    await vi.advanceTimersByTimeAsync(30_000);
    expect(wsUnsubscribes(b), 'zone 0 is held by the return warp, however long').toBe(0);

    // Five tiles from the return warp zone 0 is no longer wanted; it goes after its linger.
    for (const x of [2, 3, 4, 5, 6]) wsStep(1, [x - 1, 5], [x, 5]);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(wsUnsubscribes(b)).toBe(0);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(wsSubs(b).map((sub) => sub.unsubscribes)).toEqual([0, 1, 0]);
    expect(w.onScopeSettled.mock.calls).toEqual([]);
    expect(b.disconnect).not.toHaveBeenCalled();
  });

  it('pacing across the four-tile line costs the host at most one subscribe and one unsubscribe of the destination zone per linger [WS-PREFETCH-PACING]', async () => {
    // WRONG IMPL KILLED: unsubscribe on leaving the range (a pair per crossing, 2.5 pairs a
    // second at walking speed); a linger restarted or skipped by a re-entry.
    const w = wsPrefetchOpts();
    const { b } = await wsSettled(0, w, 6, 5);
    const subscribedAt: number[] = [];
    const unsubscribedAt: number[] = [];
    let seenSubs = b.subs.length;
    let seenUnsubs = 0;
    /** Apply every set issued since the last look and stamp what the host was asked for. */
    const look = (): void => {
      for (const sub of b.subs.slice(seenSubs)) {
        expect(sub.query, 'only the destination zone is ever issued').toEqual(wsZoneQuery(1));
        subscribedAt.push(performance.now());
        wsApply(sub);
      }
      seenSubs = b.subs.length;
      for (let n = wsUnsubscribes(b); seenUnsubs < n; seenUnsubs += 1) {
        unsubscribedAt.push(performance.now());
      }
    };
    /** One crossing in and one back out, then `outMs` standing outside, looked at every 100 ms. */
    const cross = async (outMs: number): Promise<void> => {
      wsStep(0, [6, 5], [5, 5]);
      look();
      await vi.advanceTimersByTimeAsync(200);
      wsStep(0, [5, 5], [6, 5]);
      look();
      for (let waited = 0; waited < outMs; waited += 100) {
        await vi.advanceTimersByTimeAsync(100);
        look();
      }
    };
    // Fast pacing (a crossing every 400 ms) for 12 s, then slow pacing whose stay outside is
    // just over a linger, then fast again.
    for (let i = 0; i < 30; i += 1) await cross(200);
    expect(subscribedAt, 'fast pacing: one subscribe').toHaveLength(1);
    expect(unsubscribedAt, 'fast pacing: the zone never lingers out').toHaveLength(0);
    for (let i = 0; i < 4; i += 1) await cross(5_600);
    for (let i = 0; i < 30; i += 1) await cross(200);

    expect(subscribedAt.length, 'ANTI-VACUITY: the slow pacing re-subscribed').toBeGreaterThan(3);
    expect(unsubscribedAt.length, 'ANTI-VACUITY: and unsubscribed').toBeGreaterThan(3);
    const gaps = (at: number[]): number[] => at.slice(1).map((t, i) => t - (at[i] as number));
    expect(Math.min(...gaps(subscribedAt)), 'subscribes are a linger apart').toBeGreaterThanOrEqual(
      LINGER_MS,
    );
    expect(
      Math.min(...gaps(unsubscribedAt)),
      'unsubscribes are a linger apart',
    ).toBeGreaterThanOrEqual(LINGER_MS);
    expect(
      wsSubs(b).every((sub) => sub.unsubscribes <= 1),
      'no set is ended twice',
    ).toBe(true);
    expect(wsLinkErrors(w)).toEqual([]);
  });

  it('a prefetched zone that is rejected is reported, tried again no sooner than a second later, and never ends the connection; one that never applies does not either [WS-PREFETCH-FAILS]', async () => {
    // WRONG IMPL KILLED: a prefetch failure on the own zone's ladder (a zone the player is not
    // in costs them their connection); a rejected prefetch re-issued on every scope run.
    const w = wsPrefetchOpts();
    const { b, handle } = await wsSettled(0, w, 5, 5);
    expect(wsQueries(b)).toEqual([WS_OWN_QUERY, wsZoneQuery(0), wsZoneQuery(1)]);
    for (let round = 0; round < 6; round += 1) {
      wsReject(b.subs[b.subs.length - 1]);
      expect(wsErrors(w, 'subscribe')).toHaveLength(round + 1);
      const held = b.subs.length;
      await vi.advanceTimersByTimeAsync(900);
      expect(b.subs, 'not re-issued inside the second').toHaveLength(held);
      await vi.advanceTimersByTimeAsync(600);
      expect(b.subs, 'still wanted a second later: one more try').toHaveLength(held + 1);
    }
    // The last try is never answered.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(b.subs, 'the base set, the three first issued, six retries').toHaveLength(4 + 6);
    expect(handle.worldScope().settled).toBe(true);
    expect(wsLinkErrors(w)).toEqual([]);
    expect(b.disconnect).not.toHaveBeenCalled();
  });

  it('a rebuilt connection starts with no world-scope set and nothing is unsubscribed on the way out; the dropped build issues nothing more [WS-REBUILD]', async () => {
    // WRONG IMPL KILLED: unsubscribe on a dead socket (the SDK throws or queues onto nothing);
    // scope state kept across the rebuild (the new connection believes it holds sets it never
    // asked for and shows an empty zone); the old build's timer still subscribing.
    const w = wsOpts();
    const { b, handle } = await wsSettled(0, w);
    w.onScopeSettled.mockClear();

    b.onDisconnect?.();
    expect(w.onScopeSettled.mock.calls, 'the drop unsettles').toEqual([[false]]);
    expect(handle.worldScope()).toEqual({
      own: null,
      zones: [],
      settled: false,
      moveEvents: { cached: 0, received: 0 },
    });
    expect(w.opts.store.characterCount).toBe(0);
    await nextAttempt();
    expect(H.builds).toHaveLength(2);
    const b1 = H.builds[1];
    b1.onConnect?.(conn0(b1), ID, 'anon-tok');
    b1.onApplied?.();
    expect(b1.subs, 'the base set alone').toHaveLength(1);
    expect(wsUnsubscribes(b), 'no unsubscribe on the dropped connection').toBe(0);

    // A late callback of a dropped set, and time, change nothing on either build.
    wsApply(wsSubs(b)[1]);
    wsReject(wsSubs(b)[0]);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(b.subs).toHaveLength(3);
    expect(b1.subs).toHaveLength(1);
    expect(wsUnsubscribes(b)).toBe(0);
    expect(handle.worldScope()).toEqual({
      own: null,
      zones: [],
      settled: false,
      moveEvents: { cached: 0, received: 0 },
    });

    // The new build scopes from its own rows.
    wsFire('player', 'insert', [wsPlayer()], 1);
    expect(wsQueries(b1)).toEqual([WS_OWN_QUERY]);
  });

  it('a rejected own-zone set is reported and retried in place after each backoff; rejected once more than there are retries, the connection takes the drop path and is closed [WS-REJECTED]', async () => {
    // WRONG IMPL KILLED: a rejection ignored (the player stands in an empty zone for good); an
    // immediate retry loop; a retry issued while the previous handle is live; the drop path taken
    // on the first rejection (a reconnect replaces the player's character); the socket left open
    // after it.
    const { b, w } = await wsSettled(0);
    const subscribeErrors = (): unknown[][] => wsErrors(w, 'subscribe');

    wsReject(wsSubs(b)[1], 'no such column');
    expect(subscribeErrors()).toEqual([['subscribe', 'no such column']]);
    expect(b.subs, 'not retried at once').toHaveLength(3);

    const backoffs = [250, 500, 1000];
    for (const [i, wait] of backoffs.entries()) {
      // The 500 ms tick is what retries: by `wait` rounded up to a tick the retry is out, and
      // one tick earlier it is not.
      const ticks = Math.ceil(wait / 500);
      await vi.advanceTimersByTimeAsync((ticks - 1) * 500);
      expect(b.subs, `retry ${i + 1} waits its backoff`).toHaveLength(3 + i);
      await vi.advanceTimersByTimeAsync(500);
      expect(b.subs, `retry ${i + 1} is issued`).toHaveLength(4 + i);
      expect(b.subs[3 + i].query).toEqual(wsZoneQuery(0));
      expect(wsLinkErrors(w), 'still on this connection').toEqual([]);
      expect(b.disconnect).not.toHaveBeenCalled();
      wsReject(b.subs[3 + i]);
    }
    // The fourth rejection in a row: the scope is re-evaluated in that callback and drops.
    expect(subscribeErrors()).toHaveLength(4);
    expect(wsLinkErrors(w)).toHaveLength(1);
    expect(b.disconnect).toHaveBeenCalledTimes(1);
    expect(wsUnsubscribes(b), 'nothing is unsubscribed on the way out').toBe(0);
    expect(w.opts.store.playerCount, 'the drop path reset the store').toBe(0);
    await nextAttempt();
    expect(H.builds, 'and a rebuild follows').toHaveLength(2);
    // The rebuild applies, so no attempt watchdog runs, and a minute passes on the dropped build.
    const b1 = H.builds[1];
    b1.onConnect?.(conn0(b1), ID, 'anon-tok');
    b1.onApplied?.();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(b.subs, 'no further retry on the dropped build').toHaveLength(6);
  });

  it('a set that applies clears its rejections: a later rejection starts the ladder again [WS-REJECTED-RESET]', async () => {
    const { b, w } = await wsSettled(0);
    for (let i = 0; i < 3; i += 1) {
      wsReject(b.subs[b.subs.length - 1]);
      await vi.advanceTimersByTimeAsync(1_000);
    }
    expect(b.subs).toHaveLength(6);
    wsApply(b.subs[5]);
    wsReject(b.subs[5]);
    expect(
      b.disconnect,
      'one rejection after an applied set is not the fourth',
    ).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(500);
    expect(b.subs).toHaveLength(7);
    expect(wsLinkErrors(w)).toEqual([]);
  });

  it('an own-zone set still not applied after 5 s takes the drop path; at 4.5 s it has not [WS-TIMEOUT]', async () => {
    // WRONG IMPL KILLED: no timeout (a lost applied message leaves the player in an empty zone
    // with a live-looking link); a timeout that retries in place on an ordered socket.
    const w = wsOpts();
    connect(w.opts);
    await settle();
    const b = H.builds[0];
    b.onConnect?.(conn0(b), ID, 'anon-tok');
    b.onApplied?.();
    wsFire('player', 'insert', [wsPlayer()]);
    wsApply(wsSubs(b)[0]);
    wsFire('character', 'insert', [wsChar(WS_E, 0)]);
    expect(wsQueries(b)).toEqual([WS_OWN_QUERY, wsZoneQuery(0)]);

    await vi.advanceTimersByTimeAsync(4_500);
    expect(b.disconnect).not.toHaveBeenCalled();
    expect(wsLinkErrors(w)).toEqual([]);
    await vi.advanceTimersByTimeAsync(500);
    expect(b.disconnect).toHaveBeenCalledTimes(1);
    expect(wsLinkErrors(w)).toHaveLength(1);
    expect(wsUnsubscribes(b)).toBe(0);
    await nextAttempt();
    expect(H.builds).toHaveLength(2);
    // The rebuild applies, so no attempt watchdog runs, and a minute brings no further build.
    const b1 = H.builds[1];
    b1.onConnect?.(conn0(b1), ID, 'anon-tok');
    b1.onApplied?.();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(H.builds, 'one rebuild for the one drop').toHaveLength(2);
  });

  it('an own-row set still not applied after 5 s takes the drop path too [WS-TIMEOUT-OWN]', async () => {
    const w = wsOpts();
    connect(w.opts);
    await settle();
    const b = H.builds[0];
    b.onConnect?.(conn0(b), ID, 'anon-tok');
    b.onApplied?.();
    wsFire('player', 'insert', [wsPlayer()]);
    await vi.advanceTimersByTimeAsync(4_500);
    expect(b.disconnect).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(500);
    expect(b.disconnect).toHaveBeenCalledTimes(1);
  });

  it('a player row`s discriminator and lead level reach the store through the real connect(): an insert carries 42 and 7, an update to lead level 8 replaces the row, and another player`s row keeps its own values [ih-3.1]', async () => {
    // WRONG IMPL KILLED: a converter that drops the two fields (undefined in the store), hard-codes
    // 0, swaps them (7 / 42), or reads the lead level from the discriminator (42 / 42); an update
    // handler that keeps the inserted row (the level stays 7); a store keyed so that the second
    // player's row overwrites the first one's values.
    const { w } = await wsSettled(0);
    const store = w.opts.store;
    const hex = ID.toHexString();
    const other = { toHexString: () => 'ef'.repeat(32) };
    const inserted = { ...wsPlayer(), discriminator: 42, leadLevel: 7 };
    wsFire('player', 'insert', [inserted]);
    expect(store.player(hex), 'the inserted row, both fields from the row').toMatchObject({
      identity: hex,
      entityId: WS_E,
      name: 'Tester',
      online: true,
      discriminator: 42,
      leadLevel: 7,
    });
    wsFire('player', 'insert', [{ ...wsPlayer(6n, other), discriminator: 1234, leadLevel: 3 }]);
    wsFire('player', 'update', [inserted, { ...inserted, leadLevel: 8 }]);
    expect(store.player(hex)?.discriminator, 'the update keeps the discriminator').toBe(42);
    expect(store.player(hex)?.leadLevel, 'the update replaces the lead level').toBe(8);
    expect(store.player(other.toHexString())?.discriminator, 'the other row, its own tag').toBe(
      1234,
    );
    expect(store.player(other.toHexString())?.leadLevel, 'the other row, its own level').toBe(3);
  });

  it('an unsubscribe that throws does not escape the scope run, and the scope carries on [WS-UNSUBSCRIBE-THROWS]', async () => {
    // WRONG IMPL KILLED: an unguarded unsubscribe. A scope run inside a row callback would abort the SDK's
    // dispatch of the rest of that message; a throw in the timer is an uncaught error every tick.
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const { b, handle, w } = await wsSettled(0);
      wsFire('character', 'update', [wsChar(WS_E, 0), wsChar(WS_E, 1)]);
      wsApply(wsSubs(b)[2]);
      // The zone-0 handle now throws on unsubscribe, as the SDK's does when it was already called.
      const zone0 = wsSubs(b)[1];
      zone0.unsubscribes = 1;
      await vi.advanceTimersByTimeAsync(4_900);
      // The tick that ends the linger makes the call; the throw stays inside the scope run.
      expect(() => {
        vi.advanceTimersByTime(600);
      }).not.toThrow();
      expect(zone0.unsubscribes, 'it was called, and threw').toBe(2);
      expect(errors).toHaveBeenCalled();
      expect(handle.worldScope()).toEqual({
        own: 'active',
        zones: [{ zoneId: 1, state: 'active' }],
        settled: true,
        moveEvents: { cached: 0, received: 0 },
      });
      // The scope still works: the next warp subscribes as usual.
      expect(() => wsFire('character', 'update', [wsChar(WS_E, 1), wsChar(WS_E, 2)])).not.toThrow();
      expect(wsQueries(b)[3]).toEqual(wsZoneQuery(2));
      expect(wsLinkErrors(w)).toEqual([]);
    } finally {
      errors.mockRestore();
    }
  });

  it('losing the own character row unsettles the scope and its zone is unsubscribed after the linger; the own-row set stays [WS-OWN-ROW-LOST]', async () => {
    const w = wsOpts();
    const { b, handle } = await wsSettled(0, w);
    w.onScopeSettled.mockClear();
    wsFire('character', 'delete', [wsChar(WS_E, 0)]);
    expect(w.onScopeSettled.mock.calls).toEqual([[false]]);
    await vi.advanceTimersByTimeAsync(5_500);
    expect(wsSubs(b).map((sub) => sub.unsubscribes)).toEqual([0, 1]);
    expect(handle.worldScope()).toEqual({
      own: 'active',
      zones: [],
      settled: false,
      moveEvents: { cached: 0, received: 0 },
    });
    expect(b.disconnect).not.toHaveBeenCalled();
  });
});

// =============================================================================================
// The `move_event` rows a zone set delivers: each insert reaches the store converted and stamped
// with its arrival time, and the world scope reports how many were delivered and how many the SDK
// cache holds.
// =============================================================================================

/** A character id above 2^53: a Number conversion anywhere on the way would change it. */
const WSE_BIG = 9_007_199_254_740_995n;
/** A seq above 2^53. */
const WSE_BIG_SEQ = 9_007_199_254_740_993n;
/** An entity with no character row in the store. */
const WSE_STRANGER = 404n;
/** One `move_event` row as the SDK delivers it: tagged enums, bigint ids and stamps. */
const wseRow = (entityId: bigint, seq: bigint) => ({
  entityId,
  zoneId: 0,
  seq,
  kind: { tag: 'Jump' },
  dir: { tag: 'West' },
  fromX: 3,
  fromY: 4,
  fromSlotMs: 1_765_000_000_123n,
  prevDir: { tag: 'North' },
  acceptedAtMs: 1_765_000_000_100n,
});

describe('connect(): the move events a zone set delivers', { sequential: true }, () => {
  beforeEach(() => {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'],
    });
    H.builds = [];
    H.renew = null;
    H.renewCalls = 0;
    H.startGuestClaimImpl = null;
    H.viewRows = {};
    H.rowCbs = {};
    H.rowEvents = {};
    H.builderThrows = false;
    H.beginSignIn = vi.fn(() => Promise.resolve({ kind: 'transient-error' }));
    sessionStorage.clear();
    localStorage.clear();
  });
  afterEach(() => {
    window.dispatchEvent(new Event('pagehide'));
    vi.useRealTimers();
  });

  it('a delivered move_event insert for a held character reaches the store converted, every field, stamped with performance.now() at delivery [wr261204-y.4]', async () => {
    const { w } = await wsSettled(0);
    wsFire('character', 'insert', [wsChar(WSE_BIG, 0)]);
    await vi.advanceTimersByTimeAsync(1_234);
    const at = performance.now();
    expect(at, 'precondition: the clock has moved since the connect').toBeGreaterThanOrEqual(1_234);
    wsFire('moveEvent', 'insert', [wseRow(WSE_BIG, WSE_BIG_SEQ)]);
    expect(w.opts.store.moveEvents(WSE_BIG)).toEqual([
      {
        entityId: 9_007_199_254_740_995n,
        zoneId: 0,
        seq: 9_007_199_254_740_993n,
        kind: 'Jump',
        dir: 'West',
        fromX: 3,
        fromY: 4,
        fromSlotMs: 1_765_000_000_123n,
        prevDir: 'North',
        acceptedAtMs: 1_765_000_000_100n,
        arrivalMs: at,
      },
    ]);
  });

  it('worldScope().moveEvents.received counts every delivered insert, one the store drops for want of a character row included [wr261204-y.4]', async () => {
    const { handle, w } = await wsSettled(0);
    const received = (): number => handle.worldScope().moveEvents.received;
    expect(received(), 'none delivered').toBe(0);
    wsFire('moveEvent', 'insert', [wseRow(WS_E, 1n)]);
    expect(received(), 'one delivered').toBe(1);
    wsFire('moveEvent', 'insert', [wseRow(WS_E, 2n)]);
    wsFire('moveEvent', 'insert', [wseRow(WSE_STRANGER, 3n)]);
    expect(received(), 'three delivered').toBe(3);
    expect(w.opts.store.moveEvents(WSE_STRANGER), 'no character row: dropped').toEqual([]);
    expect(
      w.opts.store.moveEvents(WS_E).map((event) => event.seq),
      'the held character keeps its two',
    ).toEqual([1n, 2n]);
  });

  it('worldScope().moveEvents.cached is the connection`s move_event count() at the time of the call, apart from received [wr261204-y.4]', async () => {
    const { handle, b } = await wsSettled(0);
    b.moveEventCount = 2n;
    expect(handle.worldScope().moveEvents).toEqual({ cached: 2, received: 0 });
    wsFire('moveEvent', 'insert', [wseRow(WS_E, 1n)]);
    expect(handle.worldScope().moveEvents).toEqual({ cached: 2, received: 1 });
    b.moveEventCount = 0n;
    expect(handle.worldScope().moveEvents).toEqual({ cached: 0, received: 1 });
  });

  it('a move event alone raises no batch signal; a character row delivered the same way raises one [wr261204-y.4]', async () => {
    const { w } = await wsSettled(0);
    await settle();
    const flushed = vi.fn();
    w.opts.store.onBatchApplied(flushed);
    wsFire('moveEvent', 'insert', [wseRow(WS_E, 1n)]);
    await settle();
    expect(w.opts.store.moveEvents(WS_E), 'precondition: the event was kept').toHaveLength(1);
    expect(flushed, 'no batch for an event').toHaveBeenCalledTimes(0);
    wsFire('character', 'insert', [wsChar(WSE_BIG, 0)]);
    await settle();
    expect(flushed, 'the listener is live').toHaveBeenCalledTimes(1);
  });

  it('a drop ends the count: received is 0 after it and on the rebuilt connection before any event, and an insert there counts from 1 [wr261204-y.4]', async () => {
    const { b, handle } = await wsSettled(0);
    const received = (): number => handle.worldScope().moveEvents.received;
    wsFire('moveEvent', 'insert', [wseRow(WS_E, 1n)]);
    expect(received(), 'precondition: one delivered on the first build').toBe(1);
    b.onDisconnect?.();
    expect(received(), 'the dropped build`s scope has ended').toBe(0);
    await nextAttempt();
    expect(H.builds).toHaveLength(2);
    const b1 = H.builds[1];
    b1.onConnect?.(conn0(b1), ID, 'anon-tok');
    b1.onApplied?.();
    expect(received(), 'the rebuilt connection, before any event').toBe(0);
    wsFire('moveEvent', 'insert', [wseRow(WS_E, 2n)], 1);
    expect(received(), 'one delivered on the rebuilt connection').toBe(1);
  });

  it('after a rebuild, cached is the rebuilt connection`s count, not the dropped one`s [wr261204-y.4]', async () => {
    const { b, handle } = await wsSettled(0);
    b.moveEventCount = 3n;
    expect(handle.worldScope().moveEvents.cached, 'precondition: the first build').toBe(3);
    b.onDisconnect?.();
    await nextAttempt();
    expect(H.builds).toHaveLength(2);
    const b1 = H.builds[1];
    b1.moveEventCount = 1n;
    b1.onConnect?.(conn0(b1), ID, 'anon-tok');
    b1.onApplied?.();
    expect(handle.worldScope().moveEvents.cached).toBe(1);
  });
});

// =============================================================================================
// Every reconnect attempt that ends without an applied subscription climbs exactly one rung
// of the backoff ladder (1000, 2000, 4000, 8000, 16000, 30000, 30000 ms …), whichever events
// report the failure and whichever build path started the attempt.
// =============================================================================================

/** The build at index `i`, failing the test readably when that attempt never reached the builder. */
function npBuild(i: number): BuildRec {
  const b = H.builds[i];
  expect(b, `build #${i} was made`).toBeDefined();
  return b;
}

/** The attempt's socket opened, then dropped before any subscription applied. */
function npOpenAndDrop(b: BuildRec): void {
  b.onConnect?.(conn0(b), ID, 'anon-tok');
  b.onDisconnect?.();
}

/** The attempt's socket reported a connect error. */
function npConnectError(b: BuildRec): void {
  b.onConnectError?.({}, new Error('refused'));
}

/** The attempt's socket opened, its first subscription applied, then the link dropped. */
function npConnectedDrop(b: BuildRec): void {
  b.onConnect?.(conn0(b), ID, 'anon-tok');
  b.onApplied?.();
  b.onDisconnect?.();
}

/**
 * The next attempt starts exactly `delayMs` from now: `count` is unchanged after `delayMs - 1`
 * and one higher after 1 ms more. `count` defaults to the builder calls; an account tab whose
 * attempts never reach the builder counts the credential resolves instead.
 */
async function npExpectNextAttemptAfter(
  delayMs: number,
  count: () => number = () => H.builds.length,
): Promise<void> {
  const before = count();
  await vi.advanceTimersByTimeAsync(delayMs - 1);
  expect(count(), `no attempt ${delayMs - 1} ms after the failure`).toBe(before);
  await vi.advanceTimersByTimeAsync(1);
  await settle();
  expect(count(), `the next attempt ${delayMs} ms after the failure`).toBe(before + 1);
}

describe('connect(): one backoff rung per failed reconnect attempt', { sequential: true }, () => {
  beforeEach(() => {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'],
    });
    H.builds = [];
    H.renew = null;
    H.renewCalls = 0;
    H.startGuestClaimImpl = null;
    H.viewRows = {};
    H.rowCbs = {};
    H.rowEvents = {};
    H.builderThrows = false;
    H.beginSignIn = vi.fn(() => Promise.resolve({ kind: 'transient-error' }));
    sessionStorage.clear();
    localStorage.clear();
  });
  afterEach(() => {
    window.dispatchEvent(new Event('pagehide'));
    vi.useRealTimers();
  });

  it('successive attempts that each open and drop before the first applied subscription are rebuilt at 1000, 2000, 4000, 8000, 16000, 30000, 30000 ms [np-d.7]', async () => {
    // WRONG IMPL KILLED: the drop of a non-connected link as a no-op (every rebuild at 1000 ms, a
    // restarting host hammered); a drop that climbs two rungs (4000 where 2000 is due); an
    // uncapped ladder (32000 where 30000 is due).
    connect(makeOpts());
    await settle();
    npConnectedDrop(npBuild(0));
    const ladder = [1000, 2000, 4000, 8000, 16000, 30000, 30000];
    for (const delay of ladder) {
      await npExpectNextAttemptAfter(delay);
      npOpenAndDrop(npBuild(H.builds.length - 1));
    }
  });

  it('first boot: an attempt that opens and drops before its subscription applies is retried at 2000 ms, not 1000 [np-d.5]', async () => {
    // Trace: boot starts attempt 0 → open, drop → rung 1 → 2000 ms.
    // WRONG IMPL KILLED: the first boot not starting an attempt (its drop climbs nothing: 1000).
    connect(makeOpts());
    await settle();
    npOpenAndDrop(npBuild(0));
    await npExpectNextAttemptAfter(2000);
  });

  it('first boot: a drop then a connect error of the one attempt climbs one rung — 2000 ms, then 4000 after the next failure [np-d.5]', async () => {
    // Trace: boot attempt 0 → drop → rung 1 (2000 scheduled) → connect error → still rung 1;
    // attempt 1 → connect error → rung 2 → 4000.
    // WRONG IMPL KILLED: the drop climbing nothing (the 1000 ms rebuild is already pending when
    // the error climbs); both events climbing (rung 3 after the second attempt: 8000).
    connect(makeOpts());
    await settle();
    const b0 = npBuild(0);
    b0.onDisconnect?.();
    npConnectError(b0);
    await npExpectNextAttemptAfter(2000);
    npConnectError(npBuild(1));
    await npExpectNextAttemptAfter(4000);
  });

  it('first boot: a connect error then a drop of the one attempt climbs one rung — 2000 ms, then 4000 after the next failure [np-d.5]', async () => {
    // Trace: boot attempt 0 → connect error → rung 1 (2000) → drop → still rung 1;
    // attempt 1 → connect error → rung 2 → 4000.
    // WRONG IMPL KILLED: the trailing drop climbing a second rung (8000 after the next failure).
    connect(makeOpts());
    await settle();
    const b0 = npBuild(0);
    npConnectError(b0);
    b0.onDisconnect?.();
    await npExpectNextAttemptAfter(2000);
    npConnectError(npBuild(1));
    await npExpectNextAttemptAfter(4000);
  });

  it('timer path: a rebuilt attempt reporting a connect error then a drop climbs one rung — 2000 ms, then 4000 [np-d.5]', async () => {
    // Trace: connected drop keeps rung 0 → 1000; attempt (timer) → error → rung 1 (2000) → drop
    // → still rung 1; next attempt → error → rung 2 → 4000.
    // WRONG IMPL KILLED: the drop after the error climbing again (8000 where 4000 is due).
    connect(makeOpts());
    await settle();
    npConnectedDrop(npBuild(0));
    await npExpectNextAttemptAfter(1000);
    const b1 = npBuild(1);
    npConnectError(b1);
    b1.onDisconnect?.();
    await npExpectNextAttemptAfter(2000);
    npConnectError(npBuild(2));
    await npExpectNextAttemptAfter(4000);
  });

  it('timer path: a rebuilt attempt reporting a drop then a connect error climbs one rung — 2000 ms, then 4000 [np-d.5]', async () => {
    // Trace: connected drop → 1000; attempt (timer) → drop → rung 1 (2000 scheduled) → error →
    // still rung 1; next attempt → error → rung 2 → 4000.
    // WRONG IMPL KILLED: the drop climbing nothing (the 1000 ms rebuild is scheduled before the
    // error climbs); both events climbing (8000 where 4000 is due).
    connect(makeOpts());
    await settle();
    npConnectedDrop(npBuild(0));
    await npExpectNextAttemptAfter(1000);
    const b1 = npBuild(1);
    b1.onDisconnect?.();
    npConnectError(b1);
    await npExpectNextAttemptAfter(2000);
    npConnectError(npBuild(2));
    await npExpectNextAttemptAfter(4000);
  });

  it('reconnectNow called on a disconnected link with a rebuild pending cancels that rebuild and starts an attempt that climbs its own rung [np-d.5] [rb-154 C1.2]', async () => {
    // Trace (rung after each step):
    //   boot attempt 0 → connect error → rung 1, link disconnected, the 2000 ms rebuild pending
    //   reconnectNow → attempt 1, the pending rebuild cancelled → open, drop → rung 2 → 4000 ms
    //   attempt 2 → open, drop → rung 3 → 8000 ms
    // WRONG IMPL KILLED: the pending rebuild kept (a second build 2000 ms after the error);
    // reconnectNow not starting an attempt (its drop climbs nothing: 2000 where 4000 is due); the
    // drop of a non-connected link climbing nothing.
    const handle = connect(makeOpts());
    await settle();
    npConnectError(npBuild(0));
    handle.reconnectNow();
    await settle();
    expect(H.builds, 'reconnectNow built at once').toHaveLength(2);
    npOpenAndDrop(npBuild(1));
    await npExpectNextAttemptAfter(4000);
    npOpenAndDrop(npBuild(2));
    await npExpectNextAttemptAfter(8000);
  });

  it('continueAnonymously called on a disconnected link with a rebuild pending cancels that rebuild and starts an attempt that climbs its own rung [np-d.5] [rb-154 C1.2]', async () => {
    // Trace (rung after each step), an account tab:
    //   boot attempt 0 → the credential resolve rejects → rung 1, link disconnected, 2000 pending
    //   continueAnonymously → attempt 1 (anon build), the pending rebuild cancelled → open, drop →
    //   rung 2 → 4000 ms
    //   attempt 2 (anon, no resolve) → open, drop → rung 3 → 8000 ms
    // WRONG IMPL KILLED: the pending rebuild kept (a second build 2000 ms after the reject);
    // continueAnonymously not starting an attempt (2000 where 4000 is due); the drop of a
    // non-connected link climbing nothing.
    writeAuthKind(globalThis, URI, DB, 'account');
    H.renew = () => Promise.reject(new Error('boom'));
    const handle = connect(makeOpts());
    await settle();
    expect(H.renewCalls).toBe(1);
    expect(H.builds).toHaveLength(0);
    handle.continueAnonymously();
    await settle();
    expect(H.builds, 'continueAnonymously built at once').toHaveLength(1);
    npOpenAndDrop(npBuild(0));
    await npExpectNextAttemptAfter(4000);
    expect(H.renewCalls, 'forced anonymous: no further resolve').toBe(1);
    npOpenAndDrop(npBuild(1));
    await npExpectNextAttemptAfter(8000);
  });

  it('a rejecting credential resolve on an account tab climbs one rung per attempt: resolves at 2000, 4000, 8000 ms [np-d.5]', async () => {
    // WRONG IMPL KILLED: an attempt started after the async credential gap (or not at all), so its
    // failure lands on a link that does not mark an attempt in flight and climbs nothing.
    writeAuthKind(globalThis, URI, DB, 'account');
    H.renew = () => Promise.reject(new Error('boom'));
    connect(makeOpts());
    await settle();
    expect(H.renewCalls).toBe(1);
    const resolves = (): number => H.renewCalls;
    await npExpectNextAttemptAfter(2000, resolves);
    await npExpectNextAttemptAfter(4000, resolves);
    await npExpectNextAttemptAfter(8000, resolves);
    expect(H.builds, 'no attempt reached the builder').toHaveLength(0);
  });

  it('a transient-error credential outcome (the retry credential) climbs one rung: the second resolve at 2000 ms, not 1000 [np-d.5]', async () => {
    // WRONG IMPL KILLED: the retry arm's failure landing on an attempt not yet started (rung 0).
    writeAuthKind(globalThis, URI, DB, 'account');
    H.renew = () => Promise.resolve({ kind: 'transient-error' });
    connect(makeOpts());
    await settle();
    expect(H.renewCalls).toBe(1);
    expect(H.builds).toHaveLength(0);
    await npExpectNextAttemptAfter(2000, () => H.renewCalls);
  });

  it('a synchronously throwing builder climbs one rung per attempt: rebuilt at 2000, then 4000 ms [np-d.5]', async () => {
    // WRONG IMPL KILLED: the build-throw arm's failure landing on an attempt not yet started.
    H.builderThrows = true;
    const opts = makeOpts();
    connect(opts);
    await settle();
    expect(H.builds, 'the first build reached the builder and threw').toHaveLength(1);
    expect(opts.onError).toHaveBeenCalledWith('connect', 'builder threw');
    await npExpectNextAttemptAfter(2000);
    await npExpectNextAttemptAfter(4000);
  });

  it('a connected drop followed by three attempts that each open and drop reports the lost link exactly once [np-d.6]', async () => {
    // WRONG IMPL KILLED: the link-lost report fired on every failed attempt's drop (it belongs to
    // the connected→disconnected edge only).
    const opts = makeOpts();
    connect(opts);
    await settle();
    npConnectedDrop(npBuild(0));
    for (let i = 1; i <= 3; i += 1) {
      await nextAttempt();
      npOpenAndDrop(npBuild(i));
    }
    expect(H.builds).toHaveLength(4);
    const linkReports = vi.mocked(opts.onError).mock.calls.filter((call) => call[0] === 'link');
    expect(linkReports).toHaveLength(1);
  });

  it('a reconnect whose subscription applies resets the ladder: the next drop is rebuilt at 1000 ms again [np-d.6]', async () => {
    // WRONG IMPL KILLED: the applied subscription not resetting the rung (the drop after it rebuilt
    // at 8000).
    connect(makeOpts());
    await settle();
    npConnectedDrop(npBuild(0));
    await npExpectNextAttemptAfter(1000);
    npConnectError(npBuild(1));
    await npExpectNextAttemptAfter(2000);
    npConnectError(npBuild(2));
    await npExpectNextAttemptAfter(4000);
    npConnectedDrop(npBuild(3));
    await npExpectNextAttemptAfter(1000);
  });
});

// =============================================================================================
// A reconnect attempt always ends. Each attempt arms a watchdog when it starts; an attempt that
// has neither applied its base set nor ended another way when the watchdog fires is superseded,
// its socket is closed, it climbs one rung and a rebuild is scheduled. An attempt that starts
// supersedes the build before it: it cancels a pending rebuild, closes that build's socket, and
// over a connected link freezes input and wipes the store with no lost-link report.
// =============================================================================================

/** The report a watchdog expiry makes, as onError('connect', …). */
const WD_TIMED_OUT = 'connection attempt timed out';
/** What the table wiring of a returned connection throws, through `H.wireThrows`. */
const WD_WIRE_THREW = 'table wiring threw';
/** Several watchdog budgets: any watchdog still armed fires within it. */
const wdSeveral = (): number => 3 * RECONNECT_ATTEMPT_TIMEOUT_MS;
/** The two user entry points that start an attempt at once. */
const WD_HOW = (['reconnectNow', 'continueAnonymously'] as const).map((how) => [how] as const);
type WdOpts = ReturnType<typeof makeOpts>;

/** Every onError call of kind `where`, oldest first. */
const wdReports = (opts: WdOpts, where: string): unknown[][] =>
  vi.mocked(opts.onError).mock.calls.filter(([kind]) => kind === where);
/** How many watchdog expiries were reported. */
const wdTimeouts = (opts: WdOpts): number =>
  wdReports(opts, 'connect').filter(([, message]) => message === WD_TIMED_OUT).length;

/** Connect and let the cold start's attempt reach the builder (no fake time passes). */
async function wdStart(opts: WdOpts = makeOpts()) {
  const handle = connect(opts);
  await settle();
  return { opts, handle };
}

/** Open `b` (both server checks admit it) and leave its base set waiting for its snapshot. */
function wdOpenStalled(b: BuildRec): void {
  b.onConnect?.(conn0(b), ID, 'anon-tok');
  expect(b.subs, 'the base set opened and waits for its snapshot').toHaveLength(1);
}

/** Open `b` and apply its base set: the link is connected. */
function wdOpenApplied(b: BuildRec): void {
  b.onConnect?.(conn0(b), ID, 'anon-tok');
  b.onApplied?.();
}

/** An account tab whose every credential resolve waits until the test settles it, in order. */
function wdDeferredRenewals(): ((outcome: RenewalOutcome) => void)[] {
  writeAuthKind(globalThis, URI, DB, 'account');
  const settleRenewal: ((outcome: RenewalOutcome) => void)[] = [];
  H.renew = () =>
    new Promise<RenewalOutcome>((resolve) => {
      settleRenewal.push(resolve);
    });
  return settleRenewal;
}

/**
 * A watchdog expiry lands exactly `afterMs` ahead: no timeout report (and `b`'s socket still
 * open) after `afterMs - 1`, then one report (and `b` closed once more) after 1 ms more.
 */
async function wdExpectTimeoutAfter(opts: WdOpts, afterMs: number, b?: BuildRec): Promise<void> {
  const timeouts = wdTimeouts(opts);
  const closes = b?.disconnect.mock.calls.length ?? 0;
  await vi.advanceTimersByTimeAsync(afterMs - 1);
  expect(wdTimeouts(opts), `no expiry ${afterMs - 1} ms on`).toBe(timeouts);
  if (b !== undefined) {
    expect(b.disconnect, 'its socket open until the expiry').toHaveBeenCalledTimes(closes);
  }
  await vi.advanceTimersByTimeAsync(1);
  expect(wdTimeouts(opts), `the expiry ${afterMs} ms on`).toBe(timeouts + 1);
  if (b !== undefined) {
    expect(b.disconnect, 'the expiry closes its socket once').toHaveBeenCalledTimes(closes + 1);
  }
}

describe('connect(): every reconnect attempt ends, and a starting attempt supersedes the last', {
  sequential: true,
}, () => {
  beforeEach(() => {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'],
    });
    H.builds = [];
    H.renew = null;
    H.renewCalls = 0;
    H.startGuestClaimImpl = null;
    H.viewRows = {};
    H.rowCbs = {};
    H.rowEvents = {};
    H.builderThrows = false;
    H.wireThrows = null;
    H.beginSignIn = vi.fn(() => Promise.resolve({ kind: 'transient-error' }));
    sessionStorage.clear();
    localStorage.clear();
    // Call-through: every listener is still registered; the spy only remembers which, so a test
    // reaches its own connection's pageshow listener.
    lpw4WindowListeners = vi.spyOn(window, 'addEventListener') as unknown as MockInstance;
  });
  afterEach(() => {
    window.dispatchEvent(new Event('pagehide'));
    lpw4WindowListeners?.mockRestore();
    lpw4WindowListeners = undefined;
    vi.useRealTimers();
  });

  // --- the watchdog fires --------------------------------------------------------------------

  it('a cold-start attempt whose socket opens and whose base set never applies fails at 30000 ms, not 1 ms sooner: its socket is closed once, the timeout is reported once, and the next build follows 2000 ms later [rb-154 C1.1]', async () => {
    // WRONG IMPL KILLED: no watchdog (the attempt waits forever and nothing rebuilds); a watchdog
    // 1 ms early or late; an expiry that leaves the socket open, reports nothing, schedules no
    // rebuild, climbs no rung (the next build at 1000) or two (4000).
    const { opts, handle } = await wdStart();
    const b0 = npBuild(0);
    wdOpenStalled(b0);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(wdReports(opts, 'connect'), 'no expiry at 29999 ms').toEqual([]);
    expect(b0.disconnect, 'its socket open at 29999 ms').not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(wdReports(opts, 'connect'), 'one timeout report at 30000 ms').toEqual([
      ['connect', WD_TIMED_OUT],
    ]);
    expect(b0.disconnect, 'the expiry closes its socket once').toHaveBeenCalledTimes(1);
    expect(handle.linkFrozen(), 'input stays frozen after the expiry').toBe(true);
    expect(H.builds, 'the rebuild waits for its delay').toHaveLength(1);
    await npExpectNextAttemptAfter(2000);
    expect(handle.linkFrozen(), 'input stays frozen through the rebuild').toBe(true);
  });

  it('two stalled attempts in a row each fail at their own watchdog: the next build 2000 ms after the first expiry, then 4000 ms after the second [rb-154 C1.1]', async () => {
    // WRONG IMPL KILLED: an expiry that resets the rung or climbs it twice; a watchdog armed on
    // the cold start only (the rebuilt attempt waits forever).
    const { opts } = await wdStart();
    wdOpenStalled(npBuild(0));
    await wdExpectTimeoutAfter(opts, RECONNECT_ATTEMPT_TIMEOUT_MS, npBuild(0));
    await npExpectNextAttemptAfter(2000);
    const b1 = npBuild(1);
    wdOpenStalled(b1);
    await wdExpectTimeoutAfter(opts, RECONNECT_ATTEMPT_TIMEOUT_MS, b1);
    await npExpectNextAttemptAfter(4000);
  });

  it('an attempt whose base set errors and never applies reports the subscribe error at once and fails only at its watchdog, 30000 ms after it started [rb-154 C1.1]', async () => {
    // WRONG IMPL KILLED: a base-set error that leaves the attempt waiting forever; a base-set
    // error that fails the attempt at once (a rebuild long before the watchdog).
    const { opts } = await wdStart();
    const b0 = npBuild(0);
    wdOpenStalled(b0);
    b0.subs[0].onError?.({ event: new Error('bad query') });
    expect(wdReports(opts, 'subscribe'), 'the base-set error is reported').toHaveLength(1);
    await vi.advanceTimersByTimeAsync(RECONNECT_ATTEMPT_TIMEOUT_MS - 1);
    expect(H.builds, 'the error alone ends nothing: no rebuild').toHaveLength(1);
    expect(wdReports(opts, 'connect'), 'and no connect failure').toEqual([]);
    expect(b0.disconnect, 'and its socket open').not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(wdReports(opts, 'connect')).toEqual([['connect', WD_TIMED_OUT]]);
    expect(b0.disconnect).toHaveBeenCalledTimes(1);
    expect(wdReports(opts, 'subscribe'), 'still the one subscribe report').toHaveLength(1);
    await npExpectNextAttemptAfter(2000);
  });

  it('an account tab whose credential resolve never settles fails at its watchdog, and that resolve settling later builds nothing [rb-154 C1.1]', async () => {
    // WRONG IMPL KILLED: a watchdog armed at build() (an attempt stuck before the builder never
    // ends); a late resolve of a timed-out attempt that still builds (a zombie connection beside
    // the live attempt's).
    const settleRenewal = wdDeferredRenewals();
    const { opts } = await wdStart();
    expect(H.renewCalls, 'precondition: the cold start is resolving').toBe(1);
    await wdExpectTimeoutAfter(opts, RECONNECT_ATTEMPT_TIMEOUT_MS);
    expect(H.builds, 'nothing was built, so nothing is closed').toHaveLength(0);
    await npExpectNextAttemptAfter(2000, () => H.renewCalls);
    settleRenewal[0]({ kind: 'ok', token: 'acct-jwt' });
    await settle();
    expect(H.builds, 'the timed-out attempt`s resolve builds nothing').toHaveLength(0);
    settleRenewal[1]({ kind: 'ok', token: 'acct-jwt' });
    await settle();
    expect(
      H.builds.map((b) => b.token),
      'the live attempt`s resolve builds',
    ).toEqual(['acct-jwt']);
  });

  it('the watchdog budget runs from the start of the attempt, credential resolve included: a resolve that takes 10000 ms leaves its build 20000 ms [rb-154 C1.1]', async () => {
    // WRONG IMPL KILLED: a watchdog armed when the build is made (the expiry 10000 ms late).
    const settleRenewal = wdDeferredRenewals();
    const { opts } = await wdStart();
    await vi.advanceTimersByTimeAsync(10_000);
    settleRenewal[0]({ kind: 'ok', token: 'acct-jwt' });
    await settle();
    const b0 = npBuild(0);
    wdOpenStalled(b0);
    await wdExpectTimeoutAfter(opts, RECONNECT_ATTEMPT_TIMEOUT_MS - 10_000, b0);
  });

  it('a build whose socket never opens is closed at the expiry, and its late onConnect is ignored: no server check, no base set, no token saved [rb-154 C1.1]', async () => {
    // WRONG IMPL KILLED: an expiry that does not supersede the build (its late open subscribes
    // the gate and saves its token); an expiry that leaves a connecting socket open.
    const { opts } = await wdStart();
    const b0 = npBuild(0);
    await wdExpectTimeoutAfter(opts, RECONNECT_ATTEMPT_TIMEOUT_MS, b0);
    b0.onConnect?.(conn0(b0), ID, 'late-tok');
    expect(b0.gate, 'no protocol gate on the superseded build').toEqual([]);
    expect(b0.subs, 'no base set').toEqual([]);
    expect(stored(sessionStorage), 'its token is not saved').not.toContain('late-tok');
  });

  it('a late base-set apply of a timed-out attempt leaves input frozen: no join, no onReady [rb-154 C1.1]', async () => {
    // WRONG IMPL KILLED: an expiry that does not supersede the build (its late snapshot unfreezes
    // input on a closed socket and joins there).
    const { opts, handle } = await wdStart();
    const b0 = npBuild(0);
    wdOpenStalled(b0);
    await wdExpectTimeoutAfter(opts, RECONNECT_ATTEMPT_TIMEOUT_MS, b0);
    b0.onApplied?.();
    expect(handle.linkFrozen(), 'input stays frozen').toBe(true);
    expect(b0.joinGame, 'no join on the superseded build').not.toHaveBeenCalled();
    expect(opts.onReady).not.toHaveBeenCalled();
    expect(opts.onReconnect).not.toHaveBeenCalled();
  });

  it('a late connect error and drop of a timed-out attempt report nothing and climb no second rung: the next build still 2000 ms after the expiry [rb-154 C1.1]', async () => {
    // WRONG IMPL KILLED: an expiry that does not supersede the build (its late connect error is
    // reported as a second failure of the attempt).
    const { opts } = await wdStart();
    const b0 = npBuild(0);
    wdOpenStalled(b0);
    await wdExpectTimeoutAfter(opts, RECONNECT_ATTEMPT_TIMEOUT_MS, b0);
    npConnectError(b0);
    b0.onDisconnect?.();
    expect(wdReports(opts, 'connect'), 'only the timeout is reported').toEqual([
      ['connect', WD_TIMED_OUT],
    ]);
    expect(wdReports(opts, 'link'), 'no lost-link report').toEqual([]);
    await npExpectNextAttemptAfter(2000);
  });

  // --- every attempt arms one ----------------------------------------------------------------

  it('an attempt the rebuild timer starts arms its own watchdog: it fails 30000 ms after it started and climbs to the 2000 ms rung [rb-154 C1.1]', async () => {
    // WRONG IMPL KILLED: a watchdog armed on the cold start only.
    const { opts } = await wdStart();
    wdOpenApplied(npBuild(0));
    npBuild(0).onDisconnect?.();
    await npExpectNextAttemptAfter(1000);
    const b1 = npBuild(1);
    wdOpenStalled(b1);
    await wdExpectTimeoutAfter(opts, RECONNECT_ATTEMPT_TIMEOUT_MS, b1);
    await npExpectNextAttemptAfter(2000);
  });

  it.each(
    WD_HOW,
  )('an attempt %s starts over a connected link arms its own watchdog: it fails 30000 ms after the call, input frozen throughout, and climbs to the 2000 ms rung [rb-154 C1.1]', async (how) => {
    // WRONG IMPL KILLED: a watchdog armed by the timer path only; an attempt over a live link
    // that never counts as failed (input unfrozen with no applied connection, retried at 1000).
    const { opts, handle } = await wdStart();
    wdOpenApplied(npBuild(0));
    handle[how]();
    await settle();
    const b1 = npBuild(1);
    wdOpenStalled(b1);
    expect(handle.linkFrozen(), 'frozen while the attempt runs').toBe(true);
    await wdExpectTimeoutAfter(opts, RECONNECT_ATTEMPT_TIMEOUT_MS, b1);
    expect(handle.linkFrozen(), 'frozen after the expiry').toBe(true);
    await npExpectNextAttemptAfter(2000);
  });

  it('the watchdog of a superseded attempt never fails the newer one: reconnectNow 20000 ms into a stalled attempt fails only at its own expiry, 30000 ms after the call [rb-154 C1.1]', async () => {
    // WRONG IMPL KILLED: a watchdog with no generation check and not cancelled by the next start
    // (the first attempt's expiry at 30000 ms fails the newer attempt and closes its socket).
    const { opts, handle } = await wdStart();
    wdOpenStalled(npBuild(0));
    await vi.advanceTimersByTimeAsync(20_000);
    handle.reconnectNow();
    await settle();
    const b1 = npBuild(1);
    wdOpenStalled(b1);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(wdTimeouts(opts), 'the superseded watchdog reports nothing').toBe(0);
    expect(b1.disconnect, 'and leaves the newer socket open').not.toHaveBeenCalled();
    expect(H.builds, 'and schedules nothing').toHaveLength(2);
    await wdExpectTimeoutAfter(opts, RECONNECT_ATTEMPT_TIMEOUT_MS - 10_000, b1);
    await npExpectNextAttemptAfter(2000);
  });

  // --- the watchdog is disarmed when the attempt ends another way ----------------------------

  it('an attempt whose base set applies is never timed out: several budgets later the link is connected, open and unreported [rb-154 C1.1]', async () => {
    // WRONG IMPL KILLED: a watchdog left armed by the apply (it tears down a live link).
    const { opts, handle } = await wdStart();
    const b0 = npBuild(0);
    wdOpenApplied(b0);
    await vi.advanceTimersByTimeAsync(wdSeveral());
    expect(wdTimeouts(opts)).toBe(0);
    expect(handle.linkFrozen()).toBe(false);
    expect(b0.disconnect).not.toHaveBeenCalled();
    expect(H.builds).toHaveLength(1);
  });

  it('a connect error 29000 ms into an attempt ends it: its watchdog reports nothing at 30000 ms and the attempt climbs one rung, the next build 2000 ms after the error [rb-154 C1.1]', async () => {
    // WRONG IMPL KILLED: a watchdog left armed by the connect error (a second failure reported
    // for the same attempt at 30000 ms).
    const { opts } = await wdStart();
    await vi.advanceTimersByTimeAsync(29_000);
    npConnectError(npBuild(0));
    await npExpectNextAttemptAfter(2000);
    expect(wdTimeouts(opts), 'no expiry of the failed attempt').toBe(0);
  });

  it('a drop 29000 ms into an attempt ends it: its watchdog reports nothing at 30000 ms and the attempt climbs one rung, the next build 2000 ms after the drop [rb-154 C1.1]', async () => {
    // WRONG IMPL KILLED: a watchdog left armed by the drop.
    const { opts } = await wdStart();
    wdOpenStalled(npBuild(0));
    await vi.advanceTimersByTimeAsync(29_000);
    npBuild(0).onDisconnect?.();
    await npExpectNextAttemptAfter(2000);
    expect(wdTimeouts(opts), 'no expiry of the failed attempt').toBe(0);
  });

  it('a session-expired attempt parks: several budgets later there is no timeout, no rung and no further resolve, until reconnectNow starts one [rb-154 C1.1]', async () => {
    // WRONG IMPL KILLED: a watchdog left armed by the session terminal (its expiry fails the
    // parked attempt and a rebuild resolves again).
    writeAuthKind(globalThis, URI, DB, 'account');
    H.renew = () => Promise.resolve({ kind: 'no-session' });
    const { opts, handle } = await wdStart();
    expect(handle.sessionState(), 'precondition: parked on session-expired').toBe('expired');
    await vi.advanceTimersByTimeAsync(wdSeveral());
    expect(wdTimeouts(opts)).toBe(0);
    expect(H.renewCalls, 'no rebuild resolved again').toBe(1);
    expect(H.builds).toHaveLength(0);
    handle.reconnectNow();
    await settle();
    expect(H.renewCalls, 'reconnectNow starts an attempt').toBe(2);
  });

  it('an auth-service-unreachable attempt parks: several budgets later there is no timeout and no further resolve, until continueAnonymously builds [rb-154 C1.1]', async () => {
    // WRONG IMPL KILLED: a watchdog left armed by the session terminal.
    writeAuthKind(globalThis, URI, DB, 'account');
    H.renew = () => Promise.resolve({ kind: 'transient-error' });
    const { opts, handle } = await wdStart();
    await npExpectNextAttemptAfter(2000, () => H.renewCalls);
    expect(handle.sessionState(), 'precondition: parked on unreachable').toBe('unreachable');
    await vi.advanceTimersByTimeAsync(wdSeveral());
    expect(wdTimeouts(opts)).toBe(0);
    expect(H.renewCalls, 'no rebuild resolved again').toBe(2);
    expect(H.builds).toHaveLength(0);
    handle.continueAnonymously();
    await settle();
    expect(H.builds, 'continueAnonymously builds').toHaveLength(1);
  });

  // --- attempts share the credential ask in flight -------------------------------------------

  it('two reconnectNow from a parked session-expired make one credential ask, and its token builds once [rb-180 C1.1]', async () => {
    const settleRenewal = wdDeferredRenewals();
    const { handle } = await wdStart();
    settleRenewal[0]({ kind: 'no-session' });
    await settle();
    expect(handle.sessionState(), 'precondition: parked on session-expired').toBe('expired');
    handle.reconnectNow();
    handle.reconnectNow();
    await settle();
    expect(H.renewCalls, 'one ask for the two attempts').toBe(2);
    settleRenewal[1]({ kind: 'ok', token: 'acct-jwt' });
    await settle();
    expect(H.builds.map((b) => b.token)).toEqual(['acct-jwt']);
  });

  it('an ask that hangs past its attempt`s watchdog is forgotten: the next attempt asks anew, and the old ask settling late builds nothing and leaves the newer ask shared [rb-180 C1.1]', async () => {
    const settleRenewal = wdDeferredRenewals();
    const { opts, handle } = await wdStart();
    await wdExpectTimeoutAfter(opts, RECONNECT_ATTEMPT_TIMEOUT_MS);
    await npExpectNextAttemptAfter(2000, () => H.renewCalls);
    settleRenewal[0]({ kind: 'ok', token: 'late-jwt' });
    await settle();
    expect(H.builds, 'the old ask builds nothing').toHaveLength(0);
    handle.reconnectNow();
    handle.reconnectNow();
    await settle();
    expect(H.renewCalls, 'both join the newer ask').toBe(2);
    settleRenewal[1]({ kind: 'ok', token: 'acct-jwt' });
    await settle();
    expect(H.builds.map((b) => b.token)).toEqual(['acct-jwt']);
  });

  it('an attempt that joined a hanging ask forgets it at its own watchdog too: the next attempt asks anew [rb-180 C1.1]', async () => {
    wdDeferredRenewals();
    const { opts, handle } = await wdStart();
    await vi.advanceTimersByTimeAsync(20_000);
    handle.reconnectNow();
    await settle();
    expect(H.renewCalls, 'the second attempt joined the first ask').toBe(1);
    await wdExpectTimeoutAfter(opts, RECONNECT_ATTEMPT_TIMEOUT_MS);
    await npExpectNextAttemptAfter(2000, () => H.renewCalls);
  });

  it('a transient-error two attempts share counts once: a parked session-expired stays, the ladder asks again, and that ask`s transient-error shows unreachable [rb-180 C1.1]', async () => {
    const settleRenewal = wdDeferredRenewals();
    const { handle } = await wdStart();
    settleRenewal[0]({ kind: 'no-session' });
    await settle();
    handle.reconnectNow();
    handle.reconnectNow();
    await settle();
    expect(H.renewCalls, 'one ask for the two attempts').toBe(2);
    settleRenewal[1]({ kind: 'transient-error' });
    await settle();
    expect(handle.sessionState(), 'one silent answer is not yet unreachable').toBe('expired');
    await npExpectNextAttemptAfter(2000, () => H.renewCalls);
    settleRenewal[2]({ kind: 'transient-error' });
    await settle();
    expect(handle.sessionState(), 'the second one is').toBe('unreachable');
  });

  it('the attempt a bfcache restore starts joins the ask still in flight, and its token builds once [rb-180 C1.1]', async () => {
    const settleRenewal = wdDeferredRenewals();
    const { opts } = await wdStart();
    window.dispatchEvent(new Event('pagehide'));
    lpw4OwnPageShow()(Object.assign(new Event('pageshow'), { persisted: true }));
    await vi.advanceTimersByTimeAsync(2000);
    expect(H.renewCalls, 'one ask for the two attempts').toBe(1);
    settleRenewal[0]({ kind: 'ok', token: 'acct-jwt' });
    await settle();
    expect(H.builds.map((b) => b.token)).toEqual(['acct-jwt']);
    // The restore disarmed the first attempt's watchdog, so this expiry is the new attempt's.
    await wdExpectTimeoutAfter(opts, RECONNECT_ATTEMPT_TIMEOUT_MS, npBuild(0));
  });

  it('a protocol refusal ends the attempt: several budgets later there is no timeout, no build, and its socket closed exactly once [rb-154 C1.1]', async () => {
    // WRONG IMPL KILLED: a watchdog left armed by the refusal (a timeout reported on a refused
    // page, its socket closed twice).
    const { opts } = await wdStart();
    const b0 = npBuild(0);
    b0.moduleInfo.rows = [{ id: 0, protocol: 5, minClientProtocol: 3 }];
    b0.onConnect?.(conn0(b0), ID, 'anon-tok');
    expect(lpw4Mismatches(opts), 'precondition: the server is refused').toHaveLength(1);
    await vi.advanceTimersByTimeAsync(wdSeveral());
    expect(wdTimeouts(opts)).toBe(0);
    expect(H.builds).toHaveLength(1);
    expect(b0.disconnect, 'closed once').toHaveBeenCalledTimes(1);
  });

  it('pagehide ends the attempt: several budgets later there is no timeout and no build [rb-154 C1.1]', async () => {
    // WRONG IMPL KILLED: a watchdog left armed by pagehide (a dying page reports a timeout).
    const { opts } = await wdStart();
    wdOpenStalled(npBuild(0));
    window.dispatchEvent(new Event('pagehide'));
    await vi.advanceTimersByTimeAsync(wdSeveral());
    expect(wdTimeouts(opts)).toBe(0);
    expect(H.builds).toHaveLength(1);
  });

  // --- a starting attempt supersedes the build before it ------------------------------------

  it.each(
    WD_HOW,
  )('%s over a connected link freezes input at once, before any build of its own [rb-154 C1.2]', async (how) => {
    // WRONG IMPL KILLED: an attempt start that leaves a connected link as it is (input unfrozen
    // with no applied connection).
    const { handle } = await wdStart();
    wdOpenApplied(npBuild(0));
    expect(handle.linkFrozen(), 'precondition: connected').toBe(false);
    handle[how]();
    expect(handle.linkFrozen()).toBe(true);
  });

  it.each(
    WD_HOW,
  )('%s over a connected link closes that link`s socket once and never the new build`s [rb-154 C1.2]', async (how) => {
    // WRONG IMPL KILLED: the superseded socket left open; the new build's socket closed instead.
    const { handle } = await wdStart();
    const b0 = npBuild(0);
    wdOpenApplied(b0);
    handle[how]();
    await settle();
    expect(b0.disconnect, 'the superseded socket closed once').toHaveBeenCalledTimes(1);
    expect(npBuild(1).disconnect, 'the new build left open').not.toHaveBeenCalled();
  });

  it('reconnectNow while the first build is open but not applied closes that build`s socket once and never the new build`s [rb-154 C1.2]', async () => {
    // WRONG IMPL KILLED: an attempt start that closes only a connected link's socket.
    const { handle } = await wdStart();
    const b0 = npBuild(0);
    wdOpenStalled(b0);
    handle.reconnectNow();
    await settle();
    expect(b0.disconnect).toHaveBeenCalledTimes(1);
    expect(npBuild(1).disconnect).not.toHaveBeenCalled();
  });

  it('a bfcache restore and the attempt after it close the frozen socket exactly once in all, and never the new build`s [rb-154 C1.2]', async () => {
    // WRONG IMPL KILLED: a frozen socket nobody closes; one closed both at the restore and at the
    // next attempt.
    await wdStart();
    const b0 = npBuild(0);
    wdOpenApplied(b0);
    window.dispatchEvent(new Event('pagehide'));
    lpw4OwnPageShow()(Object.assign(new Event('pageshow'), { persisted: true }));
    await npExpectNextAttemptAfter(1000);
    expect(b0.disconnect, 'the frozen socket closed once').toHaveBeenCalledTimes(1);
    expect(npBuild(1).disconnect, 'the new build left open').not.toHaveBeenCalled();
  });

  it.each(
    WD_HOW,
  )('%s over a connected link wipes the rows that link delivered before any new snapshot, and reports no lost link [rb-154 C1.2]', async (how) => {
    // WRONG IMPL KILLED: a superseded link's rows kept in the store under frozen input (merged
    // into the next snapshot); the deliberate rebuild reported as "connection lost".
    const { opts, handle } = await wdStart();
    wdOpenApplied(npBuild(0));
    wsFire('character', 'insert', [wsChar(901n, 0)], 0);
    await settle();
    expect(opts.store.character(901n)?.row.entityId, 'precondition: build 0`s row').toBe(901n);
    handle[how]();
    await settle();
    expect(H.builds, 'the attempt built').toHaveLength(2);
    expect(opts.store.character(901n), 'build 0`s row is gone').toBeUndefined();
    expect(lpw4LinkErrors(opts), 'no lost-link report').toEqual([]);
  });

  it.each(
    WD_HOW,
  )('the connect error of an attempt %s starts over a connected link climbs one rung with input frozen: rebuilt at 2000 ms, then 4000, never every 1000 ms [rb-154 C1.2]', async (how) => {
    // WRONG IMPL KILLED: the failure of an attempt over a live link left uncounted (rebuilt every
    // 1000 ms with input unfrozen and no applied connection).
    const { handle } = await wdStart();
    wdOpenApplied(npBuild(0));
    handle[how]();
    await settle();
    npConnectError(npBuild(1));
    expect(handle.linkFrozen(), 'frozen after the first failure').toBe(true);
    await npExpectNextAttemptAfter(2000);
    npConnectError(npBuild(2));
    expect(handle.linkFrozen(), 'frozen after the second failure').toBe(true);
    await npExpectNextAttemptAfter(4000);
  });

  it('a superseded attempt counts no rung: reconnectNow over an attempt in flight, then a connect error, is rebuilt at 2000 ms, not 4000 [rb-154 C1.2]', async () => {
    // WRONG IMPL KILLED: superseding counted as a failure of the superseded attempt.
    const { handle } = await wdStart();
    wdOpenStalled(npBuild(0));
    handle.reconnectNow();
    await settle();
    npConnectError(npBuild(1));
    await npExpectNextAttemptAfter(2000);
  });

  it('the superseded build is stale before its socket closes: a close that reports its drop at once leaves no lost-link report and no stray rebuild [rb-154 C1.2]', async () => {
    // The mocked disconnect runs build 0's onDisconnect synchronously, as a socket may.
    // WRONG IMPL KILLED: the socket closed before the build is superseded (its drop runs the drop
    // path: a lost-link report, or a stray rebuild timer that fires 1500 ms after the new
    // attempt's error instead of 2000).
    const { opts, handle } = await wdStart();
    const b0 = npBuild(0);
    wdOpenApplied(b0);
    b0.disconnect.mockImplementation(() => {
      b0.onDisconnect?.();
    });
    handle.reconnectNow();
    await settle();
    expect(b0.disconnect, 'precondition: the close ran').toHaveBeenCalledTimes(1);
    expect(lpw4LinkErrors(opts), 'no lost-link report').toEqual([]);
    expect(H.builds).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(500);
    expect(H.builds, 'no stray rebuild').toHaveLength(2);
    npConnectError(npBuild(1));
    await npExpectNextAttemptAfter(2000);
  });

  it('a base-set apply cancels a pending rebuild: a bfcache restore during the credential resolve, then that attempt applying, leaves the link connected with no further attempt [rb-154 C1.2]', async () => {
    // The restore runs the drop path while the resolve is pending, which schedules a rebuild; the
    // resolve then builds and the build applies.
    // WRONG IMPL KILLED: the pending rebuild left to fire over the live link (a second resolve
    // that supersedes the applied connection).
    const settleRenewal = wdDeferredRenewals();
    const { handle } = await wdStart();
    lpw4OwnPageShow()(Object.assign(new Event('pageshow'), { persisted: true }));
    settleRenewal[0]({ kind: 'ok', token: 'acct-jwt' });
    await settle();
    expect(H.builds, 'precondition: the resolve built').toHaveLength(1);
    wdOpenApplied(npBuild(0));
    expect(handle.linkFrozen(), 'precondition: connected').toBe(false);
    await vi.advanceTimersByTimeAsync(wdSeveral());
    expect(H.renewCalls, 'no further attempt resolved').toBe(1);
    expect(H.builds).toHaveLength(1);
    expect(handle.linkFrozen(), 'still connected').toBe(false);
  });

  it('a connect error closes that build`s socket once, and its trailing drop closes nothing more [rb-154 C1.2]', async () => {
    // WRONG IMPL KILLED: a failed build left holding its socket; a second close on the trailing
    // drop.
    await wdStart();
    const b0 = npBuild(0);
    npConnectError(b0);
    expect(b0.disconnect).toHaveBeenCalledTimes(1);
    b0.onDisconnect?.();
    expect(b0.disconnect).toHaveBeenCalledTimes(1);
  });

  it('an ordinary drop of a connected link closes nothing: the socket the SDK reported closed is not closed again, by the drop or by the next attempt [rb-154 C1.2]', async () => {
    // WRONG IMPL KILLED: the next attempt closing a socket its own drop already ended.
    await wdStart();
    const b0 = npBuild(0);
    wdOpenApplied(b0);
    b0.onDisconnect?.();
    expect(b0.disconnect).not.toHaveBeenCalled();
    await npExpectNextAttemptAfter(1000);
    expect(b0.disconnect).not.toHaveBeenCalled();
  });

  it('reconnectNow after pagehide does nothing: no build, no close, and a connected link stays unfrozen [rb-154 C1.2]', async () => {
    // WRONG IMPL KILLED: an attempt start that freezes, wipes or closes before checking teardown.
    const { handle } = await wdStart();
    const b0 = npBuild(0);
    wdOpenApplied(b0);
    window.dispatchEvent(new Event('pagehide'));
    handle.reconnectNow();
    expect(handle.linkFrozen()).toBe(false);
    await settle();
    expect(H.builds).toHaveLength(1);
    expect(b0.disconnect).not.toHaveBeenCalled();
  });

  it('an account tab whose credential resolve is pending at pagehide builds nothing when that resolve settles after it [rb-154 C1.1]', async () => {
    // WRONG IMPL KILLED: an attempt that re-checks only its generation after the credential
    // await (a page that is going away opens a fresh socket).
    const settleRenewal = wdDeferredRenewals();
    await wdStart();
    expect(H.renewCalls, 'precondition: the cold start is resolving').toBe(1);
    window.dispatchEvent(new Event('pagehide'));
    settleRenewal[0]({ kind: 'ok', token: 'acct-jwt' });
    await settle();
    expect(H.builds).toHaveLength(0);
  });

  // --- a build that ends without a link leaves no rows and no open socket ---------------------

  it('rows a build delivered before its base set applied are gone at its watchdog expiry [rb-154 C1.1]', async () => {
    // WRONG IMPL KILLED: an expiry that supersedes and closes the build but keeps the store (rows
    // of a build that never applied stay under frozen input).
    const { opts } = await wdStart();
    const b0 = npBuild(0);
    wdOpenStalled(b0);
    wsFire('character', 'insert', [wsChar(900n, 0)], 0);
    expect(opts.store.character(900n)?.row.entityId, 'precondition: build 0`s row').toBe(900n);
    await wdExpectTimeoutAfter(opts, RECONNECT_ATTEMPT_TIMEOUT_MS, b0);
    expect([...opts.store.characters()], 'no character survives the expiry').toEqual([]);
  });

  it('a row a timed-out build delivers after its expiry is gone once the next attempt starts, and the next link holds only its own rows [rb-154 C1.1]', async () => {
    // WRONG IMPL KILLED: an attempt start that wipes the store only over a connected link (the
    // timed-out build's late row is kept and shows beside the next link's rows).
    const { opts, handle } = await wdStart();
    const b0 = npBuild(0);
    wdOpenStalled(b0);
    await wdExpectTimeoutAfter(opts, RECONNECT_ATTEMPT_TIMEOUT_MS, b0);
    wsFire('character', 'insert', [wsChar(901n, 0)], 0);
    await npExpectNextAttemptAfter(2000);
    expect([...opts.store.characters()], 'the next attempt starts from an empty store').toEqual([]);
    const b1 = npBuild(1);
    wdOpenApplied(b1);
    wsFire('character', 'insert', [wsChar(902n, 0)], 1);
    await settle();
    expect(handle.linkFrozen(), 'precondition: build 1 holds the link').toBe(false);
    expect(
      [...opts.store.characters()].map((c) => c.row.entityId),
      'the next link holds only its own row',
    ).toEqual([902n]);
  });

  it('reconnectNow while the first build is open, not applied and has delivered a row leaves the store empty before any new snapshot [rb-154 C1.2]', async () => {
    // WRONG IMPL KILLED: an attempt start that wipes the store only over a connected link (the
    // superseded build's row is kept under the new attempt).
    const { opts, handle } = await wdStart();
    wdOpenStalled(npBuild(0));
    wsFire('character', 'insert', [wsChar(900n, 0)], 0);
    expect(opts.store.character(900n)?.row.entityId, 'precondition: build 0`s row').toBe(900n);
    handle.reconnectNow();
    await settle();
    expect(H.builds, 'the attempt built and its build has not opened').toHaveLength(2);
    expect([...opts.store.characters()]).toEqual([]);
  });

  it('a build that throws after the builder returned its connection is superseded and closed before the failure counts: closed once, the throw reported, one rung, and its late open inert [rb-154 C1.2]', async () => {
    // WRONG IMPL KILLED: the throw counted with no supersede (the returned connection stays open,
    // and its late open subscribes and its snapshot unfreezes input on it); the socket recorded
    // only after the table wiring (the throw leaves that connection unrecorded and open).
    H.wireThrows = WD_WIRE_THREW;
    const { opts, handle } = await wdStart();
    const b0 = npBuild(0);
    expect(H.wireThrows, 'precondition: the wiring of build 0 threw').toBeNull();
    expect(b0.disconnect, 'the returned connection closed once').toHaveBeenCalledTimes(1);
    expect(wdReports(opts, 'connect'), 'the throw reported once').toEqual([
      ['connect', WD_WIRE_THREW],
    ]);
    b0.onConnect?.(conn0(b0), ID, 'anon-tok');
    b0.onApplied?.();
    expect(b0.gate, 'no protocol gate on the superseded build').toEqual([]);
    expect(b0.subs, 'no base set').toEqual([]);
    expect(b0.joinGame, 'no join').not.toHaveBeenCalled();
    expect(handle.linkFrozen(), 'input stays frozen').toBe(true);
    expect(b0.disconnect, 'still closed once').toHaveBeenCalledTimes(1);
    await npExpectNextAttemptAfter(2000);
  });

  it('a socket close that throws does not stop the attempt: reconnectNow over a connected link whose disconnect throws still builds with input frozen, and its connect error climbs one rung [rb-154 C1.2]', async () => {
    // WRONG IMPL KILLED: a close with no exception boundary (the throw escapes the attempt start:
    // no build, input left unfrozen, nothing rebuilds).
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const { handle } = await wdStart();
      const b0 = npBuild(0);
      wdOpenApplied(b0);
      b0.disconnect.mockImplementation(() => {
        throw new Error('close threw');
      });
      handle.reconnectNow();
      expect(handle.linkFrozen(), 'input frozen at once').toBe(true);
      await settle();
      expect(b0.disconnect, 'precondition: the close ran and threw').toHaveBeenCalledTimes(1);
      expect(H.builds, 'the attempt built').toHaveLength(2);
      npConnectError(npBuild(1));
      expect(handle.linkFrozen(), 'frozen after its failure').toBe(true);
      await npExpectNextAttemptAfter(2000);
    } finally {
      errors.mockRestore();
    }
  });
});

// =============================================================================================
// sr-6b: the owner views reconcile only when dirty. Each owner view's onInsert / onDelete marks
// that view for the next batch; an applied snapshot and a reset store mark every view; a non-view
// row handler that throws marks every view and schedules the flush before its error goes on to
// the SDK. A batch rebuilds views only while the link is connected. Observed through the store's
// reconcile methods (spied, calling through) and the SDK cache reads (`H.iterCalls`). The first
// batch on a connected link rebuilds every view, so each test first proves every view clean (a
// burst of character rows reconciles nothing) and only then pulls the one trigger it is about.
// =============================================================================================

type Sr6bMethod = Extract<keyof AuthoritativeStore, `reconcile${string}FromView`>;
/** The store method each owner view's reconcile calls: the expected wiring, written by hand. */
const SR6B_METHOD: Record<OwnerView, Sr6bMethod> = {
  my_monster_pub: 'reconcileMonstersFromView',
  myBattle: 'reconcileBattlesFromView',
  my_export_bundle: 'reconcileExportChunksFromView',
  myPendingEvolutionNotices: 'reconcileEvolutionNoticesFromView',
  my_inventory: 'reconcileInventoryFromView',
  myTacticalBattle: 'reconcileTacticalBattlesFromView',
  myBattleUnits: 'reconcileBattleUnitsFromView',
  myBattleQueue: 'reconcileBattleQueuesFromView',
  myBattleDeploy: 'reconcileBattleDeploysFromView',
  myBattleClock: 'reconcileBattleClocksFromView',
  myBattleEvents: 'reconcileBattleEventsFromView',
  myFormation: 'reconcileFormationFromView',
  myTradeSession: 'reconcileTradeSessionsFromView',
  myPlayerQuest: 'reconcileQuestsFromView',
};
/** The owner views of the table above, in no particular order. A test that expects every view
 *  in reconcile order takes that order from OWNER_VIEWS, whose roster test is in
 *  viewReconcile.test.ts. */
const SR6B_VIEWS = Object.keys(SR6B_METHOD) as OwnerView[];
/** The owner-view tables, to tell them from every other table connect() wires. */
const SR6B_VIEW_TABLES = new Set<string>(SR6B_VIEWS);
/** Every owner-view row handler: each view's insert and delete. */
const SR6B_HANDLERS = SR6B_VIEWS.flatMap((view) =>
  (['insert', 'delete'] as const).map((event) => [view, event] as const),
);
/** Two callbacks the base subscription's onApplied makes, either of which may throw: the earliest
 *  after its stale check, and one near its end. */
const SR6B_APPLIED_THROWERS = (['claimCode.hasUnconsumed', 'onScopeSettled'] as const).map(
  (thrower) => [thrower] as const,
);
type Sr6bSpies = Record<OwnerView, MockInstance>;

const sr6bOther = { toHexString: () => 'ee'.repeat(32) };
const sr6bInventory = (invId: bigint, count: number) => ({
  invId,
  ownerIdentity: ID,
  itemId: 5,
  count,
});
/** The store row an `sr6bInventory` row lands as. */
const sr6bStoredInventory = (invId: bigint, count: number) => ({
  invId,
  ownerIdentity: BT12_ME,
  itemId: 5,
  count,
});
const sr6bChunk = (chunkId: bigint) => ({
  chunkId,
  ownerIdentity: ID,
  requestId: 3n,
  tableName: 'monster',
  chunkIndex: 0,
  totalChunks: 1,
  payloadJson: '{"a":"1"}',
  createdAtMs: 5n,
});
/** A row whose every property read throws `thrown`. */
const sr6bMalformed = (thrown: unknown): unknown =>
  new Proxy(
    {},
    {
      get: () => {
        throw thrown;
      },
    },
  );

/** Spies, calling through, on the store's owner-view reconcile methods. */
function sr6bSpy(store: AuthoritativeStore): Sr6bSpies {
  const target = store as unknown as Record<Sr6bMethod, (...args: unknown[]) => void>;
  const spies: Partial<Sr6bSpies> = {};
  for (const view of SR6B_VIEWS) spies[view] = vi.spyOn(target, SR6B_METHOD[view]);
  return spies as Sr6bSpies;
}

/** The owner views whose store reconcile ran since the last clear, in call order. */
function sr6bReconciled(spies: Sr6bSpies): OwnerView[] {
  const calls = SR6B_VIEWS.flatMap((view) =>
    spies[view].mock.invocationCallOrder.map((at) => ({ at, view })),
  );
  return calls.sort((a, b) => a.at - b.at).map(({ view }) => view);
}

/** How many times each owner view's SDK cache was read since the last clear (unread: omitted). */
function sr6bReads(): Record<string, number> {
  const read = SR6B_VIEWS.filter((view) => (H.iterCalls[view] ?? 0) > 0);
  return Object.fromEntries(read.map((view) => [view, H.iterCalls[view]]));
}

/** Since the last clear: exactly `views` were reconciled, once each and in this order, and theirs
 *  are the only owner-view caches read, once each. */
function sr6bExpect(spies: Sr6bSpies, views: readonly OwnerView[], when: string): void {
  expect(sr6bReconciled(spies), `${when}: the reconciles that ran, in order`).toEqual(views);
  expect(sr6bReads(), `${when}: the view caches read`).toEqual(
    Object.fromEntries(views.map((view) => [view, 1])),
  );
}

function sr6bClear(spies: Sr6bSpies): void {
  for (const view of SR6B_VIEWS) spies[view].mockClear();
  H.iterCalls = {};
}

/** One burst of a single `character` insert (a row of no owner view) on build `buildIdx`, and its
 *  flush. */
async function sr6bCharacterBurst(buildIdx = 0): Promise<void> {
  wsFire('character', 'insert', [wsChar(900n, 0)], buildIdx);
  await settle();
}

/** Every view is clean: a burst of character rows only reconciles nothing and reads no view. */
async function sr6bExpectDrained(spies: Sr6bSpies, buildIdx = 0): Promise<void> {
  sr6bClear(spies);
  await sr6bCharacterBurst(buildIdx);
  sr6bExpect(spies, [], 'drained (a burst of character rows only)');
  sr6bClear(spies);
}

/** Run build `buildIdx`'s `event` handler of the owner view `view` once, as the SDK would, with
 *  `row` as the row argument (an empty object unless a test hands the row the SDK would pass). */
function sr6bFire(
  view: OwnerView,
  event: 'insert' | 'delete',
  buildIdx = 0,
  row: unknown = {},
): void {
  const cb = H.rowEvents[view]?.[event][buildIdx];
  if (cb === undefined) throw new Error(`no ${view}.${event} handler for build ${buildIdx}`);
  cb({}, row);
}

/** What `call` threw (a sentinel string when it returned). */
function sr6bThrown(call: () => void): unknown {
  try {
    call();
  } catch (err) {
    return err;
  }
  return 'returned without a throw';
}

/** Connect, open build 0, apply its snapshot unless `applied` is false, and land one burst; then
 *  spy on the store's reconcile methods. With `applied` the burst reconciles every view of the new
 *  connection from `H.viewRows`; without it the burst reconciles nothing, since the link is not
 *  connected until a snapshot applies. */
async function sr6bConnected(opts: ConnectionOptions = makeOpts(), applied = true) {
  const handle = connect(opts);
  await settle();
  const b0 = npBuild(0);
  b0.onConnect?.(conn0(b0), ID, 'anon-tok');
  if (applied) b0.onApplied?.();
  await sr6bCharacterBurst();
  return { handle, b0, spies: sr6bSpy(opts.store) };
}

/** Rebuild a connected link with `how` (the link freezes at once and the store is wiped), open
 *  build 1 over `viewRows` without applying its snapshot, and land one burst of character rows on
 *  each build: neither reconciles a view nor reads either connection's view cache. */
async function sr6bRebuiltFrozen(
  handle: ReturnType<typeof connect>,
  spies: Sr6bSpies,
  how: 'reconnectNow' | 'continueAnonymously',
  viewRows: Record<string, unknown[]>,
): Promise<BuildRec> {
  handle[how]();
  expect(handle.linkFrozen(), `${how} freezes the link at once`).toBe(true);
  await settle();
  expect(H.builds, 'the rebuild built a second connection').toHaveLength(2);
  const b1 = npBuild(1);
  b1.viewRows = viewRows;
  b1.onConnect?.(conn0(b1), ID, 'anon-tok');
  for (const buildIdx of [0, 1]) {
    sr6bClear(spies);
    await sr6bCharacterBurst(buildIdx);
    sr6bExpect(spies, [], `a burst on build ${buildIdx} before build 1's snapshot`);
  }
  sr6bClear(spies);
  return b1;
}

// After a drop, no batch rebuilds an owner view until a build is live again (its
// base snapshot applied, its link not dropped since). Build 0's cache and build 1's hold different
// rows for the three views read here, and `H.viewRows` holds none, so a read of the dropped
// connection's cache shows in the store.

/** The three owner views the drop-window tests below read, as the store shows them. */
function rb143Views(store: AuthoritativeStore) {
  return {
    inventory: store.ownInventory(BT12_ME),
    formation: store.ownFormation(BT12_ME)?.monsterIds ?? null,
    sessions: store.allTradeSessions().map((s) => s.sessionId),
  };
}
const RB143_EMPTY = { inventory: [], formation: null, sessions: [] };
/** Build 0's cache: the connection that drops. */
const rb143DeadRows = (): Record<string, unknown[]> => ({
  my_inventory: [sr6bInventory(1n, 3)],
  myFormation: [bt12Formation([37n])],
  myTradeSession: [ts3Row(9n)],
});
const RB143_DEAD_SEEN = {
  inventory: [sr6bStoredInventory(1n, 3)],
  formation: [37n],
  sessions: [9n],
};
/** Build 1's cache: the rebuilt connection. */
const rb143LiveRows = (): Record<string, unknown[]> => ({
  my_inventory: [sr6bInventory(2n, 5)],
  myFormation: [bt12Formation([41n])],
  myTradeSession: [ts3Row(4n)],
});
const RB143_LIVE_SEEN = {
  inventory: [sr6bStoredInventory(2n, 5)],
  formation: [41n],
  sessions: [4n],
};

/** Connect, open build 0 over its own cache, apply its snapshot and land its first batch; then
 *  spy on the store's reconciles and drain every view. */
async function rb143Connected(opts: ReturnType<typeof makeOpts>) {
  const handle = connect(opts);
  await settle();
  const b0 = npBuild(0);
  b0.viewRows = rb143DeadRows();
  b0.onConnect?.(conn0(b0), ID, 'anon-tok');
  b0.onApplied?.();
  await sr6bCharacterBurst();
  expect(rb143Views(opts.store), 'precondition: build 0`s rows are in the store').toEqual(
    RB143_DEAD_SEEN,
  );
  const spies = sr6bSpy(opts.store);
  await sr6bExpectDrained(spies);
  return { handle, b0, spies };
}

/** One burst of a single character row (`entityId`) on build `buildIdx` while no build is live:
 *  the batch flushes once and carries the row, rebuilds no view, reads no view cache, and every
 *  view stays empty. */
async function rb143FrozenBurst(
  opts: ReturnType<typeof makeOpts>,
  spies: Sr6bSpies,
  flushed: Mock,
  entityId: bigint,
  buildIdx: number,
  when: string,
): Promise<void> {
  const before = flushed.mock.calls.length;
  sr6bClear(spies);
  wsFire('character', 'insert', [wsChar(entityId, 0)], buildIdx);
  await settle();
  expect(flushed, `${when}: the batch still flushes, once`).toHaveBeenCalledTimes(before + 1);
  expect(opts.store.character(entityId)?.row.entityId, `${when}: its row is in the store`).toBe(
    entityId,
  );
  sr6bExpect(spies, [], `${when}: no view is rebuilt`);
  expect(rb143Views(opts.store), `${when}: every view stays empty`).toEqual(RB143_EMPTY);
  sr6bClear(spies);
}

/** Run the rebuild timer a connected drop scheduled (the backoff's first rung) and give the build
 *  it makes its own cache. */
async function rb143Rebuild(): Promise<BuildRec> {
  expect(H.builds, 'no rebuild yet: its timer has not run').toHaveLength(1);
  await vi.advanceTimersByTimeAsync(RECONNECT_BASE_DELAY_MS);
  await settle();
  expect(H.builds, 'the rebuild timer built a second connection').toHaveLength(2);
  const b1 = npBuild(1);
  b1.viewRows = rb143LiveRows();
  return b1;
}

/** The first batch on build 1 after its snapshot: every view rebuilt in order from build 1's
 *  cache, each read once, and then every view is clean. */
async function rb143ExpectLiveBatch(
  opts: ReturnType<typeof makeOpts>,
  spies: Sr6bSpies,
  when: string,
): Promise<void> {
  sr6bClear(spies);
  await sr6bCharacterBurst(1);
  sr6bExpect(spies, OWNER_VIEWS, when);
  expect(rb143Views(opts.store), `${when}: build 1's rows, never build 0's`).toEqual(
    RB143_LIVE_SEEN,
  );
  await sr6bExpectDrained(spies, 1);
}

describe('connect(): owner views reconcile only when dirty (sr-6b)', { sequential: true }, () => {
  beforeEach(() => {
    // The world scope's tick is a setInterval and its apply timeout is measured on
    // performance.now(): both are faked so advancing the timers drives the scope's drop path.
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'],
    });
    H.builds = [];
    H.renew = null;
    H.renewCalls = 0;
    H.startGuestClaimImpl = null;
    H.viewRows = {};
    H.rowCbs = {};
    H.rowEvents = {};
    H.iterCalls = {};
    H.builderThrows = false;
    H.beginSignIn = vi.fn(() => Promise.resolve({ kind: 'transient-error' }));
    sessionStorage.clear();
    localStorage.clear();
  });
  afterEach(() => {
    window.dispatchEvent(new Event('pagehide'));
    vi.useRealTimers();
  });

  it('a burst of only character and player rows flushes one batch that carries them, runs no owner-view reconcile and reads no view cache [SR6B.1]', async () => {
    // WRONG IMPL KILLED: every view reconciled on every batch (each movement step pays for every
    // owned row); a clean view's cache read or converted with only the store call skipped; a batch
    // with no dirty view that skips the flush too (the step never reaches a listener).
    const opts = makeOpts();
    H.viewRows.my_inventory = [sr6bInventory(1n, 3)];
    H.viewRows.myBattle = [bt12SdkBattle(47n)];
    const { spies } = await sr6bConnected(opts);
    const leaver = wsPlayer(6n, { toHexString: () => 'ab'.repeat(32) });
    wsFire('player', 'insert', [leaver]);
    await sr6bExpectDrained(spies);

    const flushed = vi.fn();
    opts.store.onBatchApplied(flushed);
    const mover = wsChar(901n, 0, 2, 2);
    const other = wsPlayer(7n, sr6bOther);
    wsFire('character', 'insert', [mover]);
    wsFire('character', 'update', [mover, wsChar(901n, 0, 3, 2)]);
    wsFire('player', 'insert', [other]);
    wsFire('player', 'update', [other, { ...other, leadLevel: 9 }]);
    wsFire('player', 'delete', [leaver]);
    await settle();
    expect(flushed, 'one burst, one flushed batch').toHaveBeenCalledTimes(1);
    expect(opts.store.character(901n)?.row.tileX, 'the step is in the store').toBe(3);
    expect(opts.store.player(sr6bOther.toHexString())?.leadLevel, 'the updated player').toBe(9);
    expect(opts.store.player('ab'.repeat(32)), 'the deleted player is gone').toBeUndefined();
    sr6bExpect(spies, [], 'a burst of character and player rows');
    expect(opts.store.ownInventory(BT12_ME), 'the owner views keep their rows').toEqual([
      sr6bStoredInventory(1n, 3),
    ]);
    expect(opts.store.ongoingBattle(BT12_ME)?.battleId).toBe(47n);
  });

  it.each(
    SR6B_HANDLERS,
  )('the %s %s handler marks that view alone: the next batch reconciles it and no other view, and then it is clean [SR6B.2]', async (view, event) => {
    // WRONG IMPL KILLED: a handler that marks another view (myBattleUnits marking myBattleQueue:
    // the units view stays stale); a view handler that marks every view; a handler that schedules
    // without marking (a deleted row stays in the store) or marks without scheduling (nothing
    // flushes); an onUpdate wired on a view.
    const { spies } = await sr6bConnected();
    expect(H.rowEvents[view]?.update ?? [], `${view}: no onUpdate on a view`).toEqual([]);
    await sr6bExpectDrained(spies);
    sr6bFire(view, event);
    await settle();
    sr6bExpect(spies, [view], `after one ${view} ${event}`);
    await sr6bExpectDrained(spies);
  });

  it.each(
    SR6B_HANDLERS,
  )('the %s %s handler of a rebuilt connection marks that view alone: the next batch reconciles it and no other view, and then it is clean [SR6B.2]', async (view, event) => {
    // WRONG IMPL KILLED: the owner-view handlers wired on the first connection only (after any
    // rebuild no view change is marked, and every view freezes on its last rows).
    const { handle, spies } = await sr6bConnected();
    handle.reconnectNow();
    await settle();
    expect(H.builds, 'the rebuild built a second connection').toHaveLength(2);
    const b1 = npBuild(1);
    b1.onConnect?.(conn0(b1), ID, 'anon-tok');
    b1.onApplied?.();
    const events = H.rowEvents[view];
    expect(events?.insert.length, `${view}: one insert handler per build`).toBe(2);
    expect(events?.delete.length, `${view}: one delete handler per build`).toBe(2);
    expect(events?.update ?? [], `${view}: no onUpdate on a view`).toEqual([]);
    // The rebuilt connection's first batch rebuilds every view; then every view is clean.
    await sr6bCharacterBurst(1);
    await sr6bExpectDrained(spies, 1);
    // Build 1's handler only (index 1): build 0's never runs here.
    sr6bFire(view, event, 1);
    await settle();
    sr6bExpect(spies, [view], `after one ${view} ${event} on the rebuilt connection`);
    await sr6bExpectDrained(spies, 1);
  });

  it('a burst of a character row and a view row is one batch: the view is rebuilt first, then the hydration edge fires once, then the batch listener runs once and already reads the rebuilt view [SR6B.2]', async () => {
    // WRONG IMPL KILLED: the reconcile moved after flushBatch with a second flush (the listener
    // runs twice, first on the stale view); onHydrated fired before the reconcile (the hydrated
    // screen reads the pre-snapshot view); onHydrated fired after the flush (the listener runs on
    // a store not yet announced as hydrated).
    const opts = makeOpts();
    H.viewRows.my_inventory = [sr6bInventory(1n, 3)];
    const { b0, spies } = await sr6bConnected(opts, false);
    // Before the snapshot no batch rebuilds a view.
    await sr6bExpectDrained(spies);
    expect(
      opts.onHydrated,
      'precondition: no snapshot yet, so no hydration edge',
    ).not.toHaveBeenCalled();
    const seen: unknown[] = [];
    const listener = vi.fn(() => {
      seen.push(opts.store.ownInventory(BT12_ME));
    });
    opts.store.onBatchApplied(listener);
    // The snapshot arms the hydration edge; then one burst of a character row and a view row.
    b0.onApplied?.();
    H.viewRows.my_inventory = [sr6bInventory(1n, 4)];
    wsFire('character', 'insert', [wsChar(903n, 0)]);
    sr6bFire('my_inventory', 'insert');
    await settle();
    expect(listener, 'one burst, one batch').toHaveBeenCalledTimes(1);
    expect(seen, 'inside the listener the view is already rebuilt').toEqual([
      [sr6bStoredInventory(1n, 4)],
    ]);
    expect(opts.onHydrated, 'the hydration edge fires once').toHaveBeenCalledTimes(1);
    const reconciledAt = spies.my_inventory.mock.invocationCallOrder[0];
    const hydratedAt = vi.mocked(opts.onHydrated).mock.invocationCallOrder[0];
    const listenedAt = listener.mock.invocationCallOrder[0];
    expect(reconciledAt, 'the view is rebuilt before the hydration edge').toBeLessThan(hydratedAt);
    expect(hydratedAt, 'the hydration edge fires before the listener').toBeLessThan(listenedAt);
  });

  it('an applied snapshot on a rebuilt connection: the first batch after it, of character rows only, reconciles every view, and the store takes the rows the snapshot left in the cache and none of the previous connection`s [SR6B.3]', async () => {
    // WRONG IMPL KILLED: no every-view mark from either the snapshot or the store reset (the
    // snapshot's rows, which arrive with no row callback, never land); a reconcile that reads the
    // previous connection's cache (its rows land instead); a batch that rebuilds views from build
    // 1's cache before its snapshot applies. The snapshot's own mark alone is not isolated here:
    // the store reset of the superseded link already marks every view and no batch spends a mark
    // while the link is frozen.
    const opts = makeOpts();
    const { handle, spies } = await rb143Connected(opts);
    const b1 = await sr6bRebuiltFrozen(handle, spies, 'reconnectNow', rb143LiveRows());
    // The snapshot changes build 1's cache with no row callback.
    b1.viewRows = {
      my_inventory: [sr6bInventory(1n, 2), sr6bInventory(2n, 1)],
      myFormation: [],
      myTradeSession: [],
    };
    b1.onApplied?.();
    await sr6bCharacterBurst(1);
    sr6bExpect(spies, OWNER_VIEWS, 'the first batch after the snapshot');
    expect(rb143Views(opts.store), 'the snapshot`s rows, none of build 0`s').toEqual({
      inventory: [sr6bStoredInventory(1n, 2), sr6bStoredInventory(2n, 1)],
      formation: null,
      sessions: [],
    });
    await sr6bExpectDrained(spies, 1);
  });

  it.each(
    (['reconnectNow', 'continueAnonymously'] as const).map((how) => [how] as const),
  )('a connection rebuilt by %s reconciles no view from either cache before its snapshot applies, and the first batch after it, of character rows only, reconciles each one from the new cache [SR6B.3]', async (how) => {
    // WRONG IMPL KILLED: a batch that rebuilds views while the superseded link's replacement is
    // frozen (a pre-snapshot batch refills every view from build 1's unfilled cache, or from build
    // 0's while `current` still names it); no wipe of the superseded link (build 0's rows stay in
    // the store); no every-view mark from either the store reset or the snapshot (the batch after
    // the snapshot rebuilds nothing); a reconcile that keeps reading the first connection's cache
    // (its rows land instead).
    const opts = makeOpts();
    const { handle, b0, spies } = await rb143Connected(opts);
    // The first connection's cache moves on too, with no row callback: only the new
    // connection's rows may land.
    b0.viewRows = {
      my_inventory: [sr6bInventory(1n, 7)],
      myFormation: [bt12Formation([43n])],
      myTradeSession: [ts3Row(5n)],
    };
    handle[how]();
    expect(handle.linkFrozen(), `${how} freezes the link at once`).toBe(true);
    expect(rb143Views(opts.store), `${how} wipes every view`).toEqual(RB143_EMPTY);
    await settle();
    expect(H.builds, 'the rebuild built a second connection').toHaveLength(2);
    const b1 = npBuild(1);
    b1.viewRows = rb143LiveRows();
    b1.onConnect?.(conn0(b1), ID, 'anon-tok');
    const flushed = vi.fn();
    opts.store.onBatchApplied(flushed);
    await rb143FrozenBurst(opts, spies, flushed, 905n, 0, 'build 0, before the snapshot');
    await rb143FrozenBurst(opts, spies, flushed, 906n, 1, 'build 1, before the snapshot');
    b1.onApplied?.();
    await rb143ExpectLiveBatch(opts, spies, `the first batch on the connection ${how} built`);
  });

  it('a dropped connection resets the store, and no batch before the next build is live rebuilds a view from the dropped cache: each view stays empty until the rebuilt connection`s first batch after its snapshot reconciles every view from its own cache [RB143.1] [SR6B.3]', async () => {
    // WRONG IMPL KILLED: the batcher reconciling from `current.db` while the link is down (the
    // drop-window batch refills every view from the dropped connection's cache); a guard that
    // lifts after one batch (the second drop-window batch refills them); a guard that returns
    // from the whole batcher or skips flushBatch (no batch listener runs, the character row never
    // reaches one); a fix that never reconciles again after a drop (the live batch rebuilds
    // nothing and the views stay empty). The drop path's own mark is a backstop no batch can
    // observe: every live batch follows the snapshot's mark.
    const opts = makeOpts();
    const { b0, spies } = await rb143Connected(opts);
    b0.onDisconnect?.();
    expect(rb143Views(opts.store), 'the drop reset every view').toEqual(RB143_EMPTY);
    const flushed = vi.fn();
    opts.store.onBatchApplied(flushed);
    await rb143FrozenBurst(opts, spies, flushed, 905n, 0, 'the first batch after the drop');
    await rb143FrozenBurst(opts, spies, flushed, 906n, 0, 'the second batch after the drop');

    const b1 = await rb143Rebuild();
    b1.onConnect?.(conn0(b1), ID, 'anon-tok');
    b1.onApplied?.();
    await rb143ExpectLiveBatch(opts, spies, 'the first batch after the rebuilt snapshot');
  });

  it('a rebuilt connection whose snapshot has not applied rebuilds no view after a drop: its batches reconcile nothing and read neither connection`s cache, and its first batch after the snapshot reconciles every view from its own cache [RB143.3]', async () => {
    // WRONG IMPL KILLED: a drop guard cleared when build() assigns the next connection (the
    // rebuilt connection's pre-snapshot batch rebuilds every view from a cache the snapshot has
    // not filled); the batcher reconciling from `current.db` whatever the link (the same); a
    // guard that skips flushBatch too (no batch listener runs); a fix that never reconciles again
    // after a drop (the batch after the snapshot rebuilds nothing).
    const opts = makeOpts();
    const { b0, spies } = await rb143Connected(opts);
    b0.onDisconnect?.();
    expect(rb143Views(opts.store), 'the drop reset every view').toEqual(RB143_EMPTY);
    const b1 = await rb143Rebuild();
    b1.onConnect?.(conn0(b1), ID, 'anon-tok');
    const flushed = vi.fn();
    opts.store.onBatchApplied(flushed);
    await rb143FrozenBurst(
      opts,
      spies,
      flushed,
      907n,
      1,
      'the rebuilt connection`s batch before its snapshot',
    );

    b1.onApplied?.();
    await rb143ExpectLiveBatch(opts, spies, 'the first batch after the rebuilt snapshot');
  });

  it('a late snapshot apply from a connection that already dropped revives nothing: the link stays down, the next batch rebuilds no view from the dropped cache and every view stays empty, until the rebuilt connection`s first batch after its snapshot reconciles every view from its own cache [RB143.4]', async () => {
    // WRONG IMPL KILLED: onApplied of a dropped build re-connecting the link (its stale check is
    // only the build generation, which a drop does not bump), so the next batch refills every view
    // from the dropped cache; a late apply that sends ready/reconnect again; a guard that skips
    // flushBatch too (no batch listener runs); a fix that never reconciles again after a drop.
    const opts = makeOpts();
    const { handle, b0, spies } = await rb143Connected(opts);
    b0.onDisconnect?.();
    expect(rb143Views(opts.store), 'the drop reset every view').toEqual(RB143_EMPTY);
    expect(H.builds, 'no rebuild yet: its timer has not run').toHaveLength(1);
    const ready = vi.mocked(opts.onReady).mock.calls.length;
    const reconnected = vi.mocked(opts.onReconnect).mock.calls.length;

    // The dropped build's late (buffered) snapshot apply.
    b0.onApplied?.();
    expect(handle.linkFrozen(), 'the late apply leaves the link down').toBe(true);
    expect(opts.onReady, 'the late apply announces no ready').toHaveBeenCalledTimes(ready);
    expect(opts.onReconnect, 'nor a reconnect').toHaveBeenCalledTimes(reconnected);
    const flushed = vi.fn();
    opts.store.onBatchApplied(flushed);
    await rb143FrozenBurst(opts, spies, flushed, 908n, 0, 'the batch after the late apply');
    expect(handle.linkFrozen(), 'the link is still down after that batch').toBe(true);

    const b1 = await rb143Rebuild();
    b1.onConnect?.(conn0(b1), ID, 'anon-tok');
    b1.onApplied?.();
    await rb143ExpectLiveBatch(opts, spies, 'the first batch after the rebuilt snapshot');
  });

  it('a world scope that takes its drop path resets the store with no onDisconnect, and no batch before the next build is live rebuilds a view from the dropped cache: each view stays empty until the rebuilt connection`s first batch after its snapshot reconciles every view from its own cache [RB143.2] [SR6B.3]', async () => {
    // WRONG IMPL KILLED: the batcher reconciling from `current.db` while the link is down (the
    // scope's drop path, like a pageshow restore, runs handleDrop() with no onDisconnect, and the
    // drop-window batch refills every view from the dropped connection's cache); a guard set only
    // in the onDisconnect callback (the same); a guard that lifts after one batch; a guard that
    // returns from the whole batcher or skips flushBatch (no batch listener runs); a fix that
    // never reconciles again after a drop (the live batch rebuilds nothing). The drop path's own
    // mark is a backstop no batch can observe: every live batch follows the snapshot's mark.
    const opts = makeOpts();
    const { b0, spies } = await rb143Connected(opts);
    // The login sequence: the own player row, its own-row set applied, then the own character
    // row, whose zone set is issued and never applies.
    wsFire('player', 'insert', [wsPlayer()]);
    wsApply(wsSubs(b0)[0]);
    wsFire('character', 'insert', [wsChar(WS_E, 0)]);
    expect(wsQueries(b0), 'precondition: the own zone set is pending').toEqual([
      WS_OWN_QUERY,
      wsZoneQuery(0),
    ]);
    await sr6bExpectDrained(spies);
    expect(b0.disconnect, 'precondition: no drop yet').not.toHaveBeenCalled();

    // The tick APPLY_TIMEOUT_MS after the zone set was issued takes the drop path; the rebuild it
    // schedules is a backoff later, beyond this advance.
    await vi.advanceTimersByTimeAsync(APPLY_TIMEOUT_MS);
    expect(
      b0.disconnect,
      'the scope took its drop path and closed the socket',
    ).toHaveBeenCalledTimes(1);
    expect(rb143Views(opts.store), 'the drop reset every view').toEqual(RB143_EMPTY);
    const flushed = vi.fn();
    opts.store.onBatchApplied(flushed);
    await rb143FrozenBurst(opts, spies, flushed, 905n, 0, 'the first batch after the scope`s drop');
    await rb143FrozenBurst(
      opts,
      spies,
      flushed,
      906n,
      0,
      'the second batch after the scope`s drop',
    );

    const b1 = await rb143Rebuild();
    b1.onConnect?.(conn0(b1), ID, 'anon-tok');
    b1.onApplied?.();
    await rb143ExpectLiveBatch(opts, spies, 'the first batch after the rebuilt snapshot');
  });

  it('each connect() has its own reconciler: a view marked on one connection is reconciled by that connection`s next batch and never by another connection`s [SR6B.3]', async () => {
    // WRONG IMPL KILLED: one reconciler for the module (the second connection's batch, queued first
    // in the turn, takes the first connection's mark: the first store never gets the new row, and
    // the second rebuilds a view that never changed for it). A rebuild marks every view, so only
    // two live connections tell the two apart.
    H.viewRows.my_inventory = [sr6bInventory(1n, 3)];
    const first = makeOpts();
    const second = makeOpts();
    connect(first);
    await settle();
    connect(second);
    await settle();
    expect(H.builds, 'one build per connect()').toHaveLength(2);
    const b0 = npBuild(0);
    const b1 = npBuild(1);
    // Each base snapshot applies before any view row: a view rebuilds only on a live link.
    b0.onConnect?.(conn0(b0), ID, 'anon-tok');
    b0.onApplied?.();
    b1.onConnect?.(conn0(b1), ID, 'anon-tok');
    b1.onApplied?.();
    await sr6bCharacterBurst(0);
    await sr6bCharacterBurst(1);
    const firstSpies = sr6bSpy(first.store);
    const secondSpies = sr6bSpy(second.store);
    H.iterCalls = {};
    await sr6bCharacterBurst(0);
    await sr6bCharacterBurst(1);
    sr6bExpect(firstSpies, [], 'the first connection, drained');
    sr6bExpect(secondSpies, [], 'the second connection, drained');

    // One turn: the second connection's batch is queued first, then the first connection's
    // inventory changes and its batch is queued.
    H.viewRows.my_inventory = [sr6bInventory(1n, 2)];
    wsFire('character', 'insert', [wsChar(902n, 0)], 1);
    sr6bFire('my_inventory', 'insert', 0);
    await settle();
    expect(sr6bReconciled(secondSpies), 'the second connection marked nothing').toEqual([]);
    expect(sr6bReconciled(firstSpies), 'the first connection reconciles its own mark').toEqual([
      'my_inventory',
    ]);
    expect(sr6bReads(), 'one cache read, by the first connection').toEqual({ my_inventory: 1 });
    expect(first.store.ownInventory(BT12_ME)).toEqual([sr6bStoredInventory(1n, 2)]);
    expect(second.store.ownInventory(BT12_ME)).toEqual([sr6bStoredInventory(1n, 3)]);
  });

  it('a view whose converter throws stays dirty: its batch still flushes once with the other groups landed and the throw logged, and the next batch, of character rows only, lands it from the fixed cache [SR6B.4]', async () => {
    // WRONG IMPL KILLED: the throwing view cleared with the rest (the battle never lands until it
    // next changes); the later view of its group that never ran cleared too (the export chunk
    // never lands); the retry left to a batch the batcher queues for itself (a second flush in
    // the same turn); the throw escaping the batcher (no batch at all).
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const opts = makeOpts();
      const { spies } = await sr6bConnected(opts);
      await sr6bExpectDrained(spies);
      errors.mockClear();
      const thrown = new Error('malformed my_battle row');
      H.viewRows.myBattle = [sr6bMalformed(thrown), bt12SdkBattle(47n)];
      H.viewRows.my_export_bundle = [sr6bChunk(1n)];
      H.viewRows.my_inventory = [sr6bInventory(43n, 3)];
      H.viewRows.myFormation = [bt12Formation([37n])];
      const seen: Record<string, unknown>[] = [];
      opts.store.onBatchApplied(() => {
        seen.push({
          battle: opts.store.ongoingBattle(BT12_ME)?.battleId,
          chunks: opts.store.ownExportChunks(BT12_ME).map((c) => c.chunkId),
          inventory: opts.store.ownInventory(BT12_ME).map((i) => i.invId),
          formation: opts.store.ownFormation(BT12_ME)?.monsterIds,
        });
        // The cache is fixed as the throwing batch is delivered, with no row callback: only a
        // later batch may land it.
        H.viewRows.myBattle = [bt12SdkBattle(47n)];
      });
      for (const view of ['myBattle', 'my_export_bundle', 'my_inventory', 'myFormation'] as const) {
        sr6bFire(view, 'insert');
      }
      await settle();
      expect(seen, 'the throwing batch is delivered once, with the other groups landed').toEqual([
        { battle: undefined, chunks: [], inventory: [43n], formation: [37n] },
      ]);
      expect(sr6bReconciled(spies), 'the reconciles that returned').toEqual([
        'my_inventory',
        'myFormation',
      ]);
      expect(errors.mock.calls, 'the throw is logged once, as thrown').toEqual([
        ['[net] view reconcile threw; flushing anyway', thrown],
      ]);

      sr6bClear(spies);
      await sr6bCharacterBurst();
      expect(
        sr6bReconciled(spies),
        'the view that threw and the later view of its group that did not run',
      ).toEqual(['myBattle', 'my_export_bundle']);
      expect(opts.store.ongoingBattle(BT12_ME)?.battleId, 'the battle lands').toBe(47n);
      expect(
        opts.store.ownExportChunks(BT12_ME).map((c) => c.chunkId),
        'the export chunk lands',
      ).toEqual([1n]);
      await sr6bExpectDrained(spies);
      expect(errors, 'nothing more is logged').toHaveBeenCalledTimes(1);
    } finally {
      errors.mockRestore();
    }
  });

  it('a character row handler that throws marks every owner view and schedules the flush before the same error goes on to the SDK: that flush reconciles every view, so view rows whose own callbacks the SDK then skips still land [SR6B.3]', async () => {
    // WRONG IMPL KILLED: no recovery around a non-view handler (the SDK stops dispatching that
    // message, whose view rows are already in its cache: their callbacks never run, and the views
    // stay stale and clean); a recovery that swallows the error or throws another; a mark with no
    // schedule (nothing flushes until some later row arrives).
    const opts = makeOpts();
    H.viewRows.my_inventory = [sr6bInventory(1n, 3)];
    const { spies } = await sr6bConnected(opts);
    await sr6bExpectDrained(spies);
    const flushed = vi.fn();
    opts.store.onBatchApplied(flushed);
    // The rest of the message: rows already in the SDK cache whose callbacks never run.
    H.viewRows.my_inventory = [sr6bInventory(1n, 2)];
    H.viewRows.myBattle = [bt12SdkBattle(47n)];
    const thrown = new Error('malformed character row');
    expect(
      sr6bThrown(() => wsFire('character', 'insert', [sr6bMalformed(thrown)])),
      'the handler`s own error goes on to the SDK',
    ).toBe(thrown);
    await settle();
    expect(flushed, 'one flushed batch').toHaveBeenCalledTimes(1);
    sr6bExpect(spies, OWNER_VIEWS, 'the flush the throwing handler scheduled');
    expect(opts.store.ownInventory(BT12_ME)).toEqual([sr6bStoredInventory(1n, 2)]);
    expect(opts.store.ongoingBattle(BT12_ME)?.battleId).toBe(47n);
  });

  it('a player row handler that throws marks every owner view and schedules the flush before the same error goes on to the SDK [SR6B.3]', async () => {
    // WRONG IMPL KILLED: the recovery around the character handlers only, or around inserts only.
    const opts = makeOpts();
    const { spies } = await sr6bConnected(opts);
    const before = wsPlayer(8n, sr6bOther);
    wsFire('player', 'insert', [before]);
    await sr6bExpectDrained(spies);
    H.viewRows.myFormation = [bt12Formation([37n])];
    H.viewRows.myTradeSession = [ts3Row(9n)];
    const thrown = new Error('malformed player identity');
    const broken = {
      ...before,
      identity: {
        toHexString: () => {
          throw thrown;
        },
      },
    };
    expect(
      sr6bThrown(() => wsFire('player', 'update', [before, broken])),
      'the handler`s own error goes on to the SDK',
    ).toBe(thrown);
    await settle();
    sr6bExpect(spies, OWNER_VIEWS, 'the flush the throwing handler scheduled');
    expect(opts.store.ownFormation(BT12_ME)?.monsterIds).toEqual([37n]);
    expect(opts.store.allTradeSessions().map((s) => s.sessionId)).toEqual([9n]);
  });

  it('every row handler connect() wires on a table that is not an owner view, whatever value it throws, marks every owner view and schedules the flush before that same value goes on to the SDK [SR6B.3]', async () => {
    // WRONG IMPL KILLED: any one non-view handler left without the recovery (my_wallet's insert,
    // my_account's update, my_conversation's delete, character's delete: the views of the message
    // the SDK stops dispatching stay stale and clean); a recovery that marks only on an Error, so a
    // thrown string or object goes on unmarked.
    const opts = makeOpts();
    const { spies } = await sr6bConnected(opts);
    // What connect() registered on the tables that are not owner views.
    const handlers = Object.entries(H.rowEvents)
      .filter(([table]) => !SR6B_VIEW_TABLES.has(table))
      .flatMap(([table, events]) =>
        (['insert', 'update', 'delete'] as const).flatMap((event) =>
          events[event].map((handler) => ({ table, event, handler })),
        ),
      );
    expect(handlers.length, 'connect() wires non-view row handlers').toBeGreaterThan(0);
    const tables = new Set(handlers.map(({ table }) => table));
    for (const table of ['character', 'player', 'my_wallet', 'my_account', 'my_conversation']) {
      expect(tables.has(table), `a handler on ${table}`).toBe(true);
    }
    // An Error, a string and a plain object, in turn.
    const throwables = [
      (at: string): unknown => new Error(`${at} threw`),
      (at: string): unknown => `${at} threw`,
      (at: string): unknown => ({ at }),
    ];
    for (const [i, { table, event, handler }] of handlers.entries()) {
      const at = `${table}.${event}`;
      await sr6bExpectDrained(spies);
      // The rest of the message: a view row already in the SDK cache whose callback never runs.
      H.viewRows.my_inventory = [sr6bInventory(1n, 10 + i)];
      const thrown = throwables[i % throwables.length](at);
      const row = sr6bMalformed(thrown);
      const args = event === 'update' ? [row, row] : [row];
      expect(
        sr6bThrown(() => handler({}, ...args)),
        `${at}: the value it threw goes on to the SDK`,
      ).toBe(thrown);
      await settle();
      sr6bExpect(spies, OWNER_VIEWS, `the flush the ${at} throw scheduled`);
      expect(opts.store.ownInventory(BT12_ME), `${at}: the view row landed`).toEqual([
        sr6bStoredInventory(1n, 10 + i),
      ]);
    }
  });

  it.each(
    SR6B_APPLIED_THROWERS,
  )('an applied snapshot whose onApplied throws from %s still connects the link with every owner view marked: the throw escapes onApplied and the next batch reconciles every view from the new cache [SR6B.3]', async (thrower) => {
    // WRONG IMPL KILLED: the link connected only after a call onApplied makes that can throw
    // (claimCode.hasUnconsumed is the earliest after the stale check, onScopeSettled is near the
    // end): the throw leaves the link frozen, the next batch rebuilds nothing and the rows the
    // snapshot left in the cache never land; no every-view mark from either the store reset or the
    // snapshot. The snapshot's own mark moved after the throwing call is not isolated here: the
    // store reset of the superseded link already marks every view and no batch spends a mark
    // while the link is frozen.
    const onScopeSettled = vi.fn<(settled: boolean) => void>();
    const opts: ConnectionOptions = { ...makeOpts(), onScopeSettled };
    H.viewRows.my_inventory = [sr6bInventory(9n, 1)];
    const { handle, spies } = await sr6bConnected(opts);
    expect(opts.store.ownInventory(BT12_ME), 'precondition: build 0`s rows').toEqual([
      sr6bStoredInventory(9n, 1),
    ]);
    await sr6bExpectDrained(spies);
    const b1 = await sr6bRebuiltFrozen(handle, spies, 'reconnectNow', {
      my_inventory: [sr6bInventory(1n, 3)],
    });
    expect(opts.store.ownInventory(BT12_ME), 'precondition: the store is wiped').toEqual([]);
    // Build 0's snapshot and the rebuild's scope stop reached the scope listener; only build 1's
    // snapshot's calls are counted below.
    onScopeSettled.mockClear();
    const thrown = new Error(`${thrower} threw`);
    const hasUnconsumed = vi.spyOn(claimCode, 'hasUnconsumed');
    try {
      const fail = (): never => {
        throw thrown;
      };
      if (thrower === 'claimCode.hasUnconsumed') hasUnconsumed.mockImplementationOnce(fail);
      else onScopeSettled.mockImplementation(fail);
      b1.viewRows = { my_inventory: [sr6bInventory(1n, 2)] };
      expect(
        sr6bThrown(() => b1.onApplied?.()),
        `the ${thrower} throw escapes onApplied`,
      ).toBe(thrown);
      expect(hasUnconsumed, 'onApplied reached the claim-code check once').toHaveBeenCalledTimes(1);
      expect(
        onScopeSettled.mock.calls.length,
        'the scope listener is reached only when the claim-code check returns',
      ).toBe(thrower === 'claimCode.hasUnconsumed' ? 0 : 1);
      expect(handle.linkFrozen(), 'the link is connected though onApplied threw').toBe(false);
      await sr6bCharacterBurst(1);
      sr6bExpect(spies, OWNER_VIEWS, 'the first batch after the snapshot');
      expect(opts.store.ownInventory(BT12_ME)).toEqual([sr6bStoredInventory(1n, 2)]);
    } finally {
      hasUnconsumed.mockRestore();
    }
  });

  // ===========================================================================================
  // `player_quest` is private. The client reads its own quest rows through the owner-scoped
  // `my_player_quest` view (`conn.db.myPlayerQuest`), an owner view like the others: its
  // onInsert / onDelete mark it, and the batch rebuilds the store's quests from the view's
  // post-burst cache (`store.reconcileQuestsFromView`). The sr-6b helpers above drive it; the
  // generic sr-6b tests cover its handlers through SR6B_METHOD.
  // ===========================================================================================
  describe('the player quest view (sr-3)', { sequential: true }, () => {
    /** One quest row: its pqId, questId and step. */
    type Sr3Quest = readonly [pqId: bigint, questId: string, stepIndex: number];
    const Q1: Sr3Quest = [1n, 'quest_001', 0];
    const Q1_ADVANCED: Sr3Quest = [1n, 'quest_001', 1];
    const Q2: Sr3Quest = [2n, 'quest_002', 0];
    /** The row as the bindings deliver it (the owner an SDK identity). */
    const sdkQuest = ([pqId, questId, stepIndex]: Sr3Quest) => ({
      pqId,
      ownerIdentity: ID,
      questId,
      stepIndex,
    });
    /** The row as the store must hold it (the owner as hex). */
    const storedQuest = ([pqId, questId, stepIndex]: Sr3Quest) => ({
      pqId,
      ownerIdentity: BT12_ME,
      questId,
      stepIndex,
    });
    /** The caller's quests the store shows, in pqId order. */
    const questsOf = (store: AuthoritativeStore) =>
      store.ownQuests(BT12_ME).sort((a, b) => Number(a.pqId - b.pqId));

    /** One burst on the quest view: the cache before it, the row events the SDK runs (each with
     *  the row it passes) and the cache after it. */
    interface Sr3Burst {
      readonly burst: string;
      readonly before: readonly Sr3Quest[];
      readonly events: readonly (readonly ['insert' | 'delete', Sr3Quest])[];
      readonly after: readonly Sr3Quest[];
    }
    const BURSTS: readonly Sr3Burst[] = [
      { burst: 'a delete-only burst', before: [Q1, Q2], events: [['delete', Q1]], after: [Q2] },
      {
        burst: 'a delete-only burst that empties the view',
        before: [Q1],
        events: [['delete', Q1]],
        after: [],
      },
      { burst: 'an insert-only burst', before: [Q1], events: [['insert', Q2]], after: [Q1, Q2] },
      {
        burst: 'a step advance delivered delete first',
        before: [Q1, Q2],
        events: [
          ['delete', Q1],
          ['insert', Q1_ADVANCED],
        ],
        after: [Q1_ADVANCED, Q2],
      },
      {
        burst: 'a step advance delivered insert first',
        before: [Q1, Q2],
        events: [
          ['insert', Q1_ADVANCED],
          ['delete', Q1],
        ],
        after: [Q1_ADVANCED, Q2],
      },
    ];

    it.each(
      BURSTS,
    )('$burst on myPlayerQuest leaves the store`s quests equal to the view cache, in one flushed batch that reconciles the quest view alone and reads it once [SR3.3]', async (c) => {
      // WRONG IMPL KILLED: an upsert-only reconcile (the deleted quest stays); no onDelete or no
      // onInsert on `conn.db.myPlayerQuest` (that burst marks nothing: no reconcile, no flush); a
      // per-row store write (insert-first, the advance's delete half removes the row its insert
      // half just wrote, since both carry the same pqId); an appending store (the advanced quest
      // shows twice); a reconcile per row event (the cache read twice for one advance); a quest
      // reconcile that runs another view too; an `if (rows.length === 0) return` guard in the
      // quest reconcile (the emptied view keeps its last quest).
      const opts = makeOpts();
      H.viewRows.myPlayerQuest = c.before.map(sdkQuest);
      const { spies } = await sr6bConnected(opts);
      expect(questsOf(opts.store), 'precondition: the first batch stored the cache').toEqual(
        c.before.map(storedQuest),
      );
      await sr6bExpectDrained(spies);
      const flushed = vi.fn();
      opts.store.onBatchApplied(flushed);
      H.viewRows.myPlayerQuest = c.after.map(sdkQuest);
      for (const [event, quest] of c.events) sr6bFire('myPlayerQuest', event, 0, sdkQuest(quest));
      await settle();
      expect(flushed, 'one burst, one flushed batch').toHaveBeenCalledTimes(1);
      sr6bExpect(spies, ['myPlayerQuest'], c.burst);
      expect(questsOf(opts.store), 'the store`s quests are the cache`s rows').toEqual(
        c.after.map(storedQuest),
      );
    });

    it('after the snapshot burst, a burst of character and player rows reads the quest view 0 times and runs no quest reconcile, and a burst of quest rows reads it exactly once [SR3.3]', async () => {
      // WRONG IMPL KILLED: the quest reconcile run on every batch, outside the dirty set (every
      // movement step pays for the quest log); the quest view marked by the character or player
      // handlers; a reconcile per row event (an insert+delete pair reads the cache twice).
      const opts = makeOpts();
      H.viewRows.myPlayerQuest = [sdkQuest(Q1)];
      const { spies } = await sr6bConnected(opts);
      sr6bClear(spies);
      const flushed = vi.fn();
      opts.store.onBatchApplied(flushed);
      wsFire('character', 'insert', [wsChar(904n, 0)]);
      wsFire('player', 'insert', [wsPlayer(9n, sr6bOther)]);
      await settle();
      expect(flushed, 'the character and player burst flushes').toHaveBeenCalledTimes(1);
      expect(H.iterCalls.myPlayerQuest ?? 0, 'the quest view is not read').toBe(0);
      expect(spies.myPlayerQuest, 'no quest reconcile runs').not.toHaveBeenCalled();

      H.viewRows.myPlayerQuest = [sdkQuest(Q1_ADVANCED)];
      sr6bFire('myPlayerQuest', 'delete', 0, sdkQuest(Q1));
      sr6bFire('myPlayerQuest', 'insert', 0, sdkQuest(Q1_ADVANCED));
      await settle();
      expect(H.iterCalls.myPlayerQuest, 'the quest burst reads the view once').toBe(1);
      expect(spies.myPlayerQuest, 'and reconciles it once').toHaveBeenCalledTimes(1);
      expect(questsOf(opts.store)).toEqual([storedQuest(Q1_ADVANCED)]);
    });

    it('a quest completion burst, the quest row leaving the view as my conversation row is inserted, reaches the batch listener once, with the quest gone and the conversation present [SR3.3]', async () => {
      // WRONG IMPL KILLED: the quest reconcile after flushBatch, or in a batch of its own (the
      // listener first sees the open conversation beside the finished quest, so the completion
      // toast's pqId diff misses it); a quest delete that marks nothing (the finished quest stays);
      // a reconcile that empties every quest (the other quest goes too).
      const opts = makeOpts();
      H.viewRows.myPlayerQuest = [sdkQuest(Q1), sdkQuest(Q2)];
      const { spies } = await sr6bConnected(opts);
      await sr6bExpectDrained(spies);
      const seen: unknown[] = [];
      opts.store.onBatchApplied(() => {
        seen.push({
          quests: questsOf(opts.store).map((q) => q.pqId),
          node: opts.store.ownConversation(BT12_ME)?.currentNodeId,
        });
      });
      const conversationInsert = H.rowEvents.my_conversation?.insert[0];
      if (conversationInsert === undefined) throw new Error('no my_conversation.insert handler');
      H.viewRows.myPlayerQuest = [sdkQuest(Q2)];
      conversationInsert({}, { ownerIdentity: ID, npcEntityId: 3n, currentNodeId: 'quest_done' });
      sr6bFire('myPlayerQuest', 'delete', 0, sdkQuest(Q1));
      await settle();
      expect(seen, 'one batch: the finished quest gone, the conversation open').toEqual([
        { quests: [2n], node: 'quest_done' },
      ]);
    });

    it('a connection rebuilt with an empty quest view drops the quest the first connection stored when the rebuild starts, and its first batch after its snapshot reads its own empty quest view and leaves the quest gone [SR3.3]', async () => {
      // WRONG IMPL KILLED: no wipe of the superseded link (the first connection's quest stays in
      // the log); a quest reconcile that reads the first connection's cache, which still holds the
      // quest (it comes back); a batch before the snapshot that rebuilds the quest view (the same); the
      // quest view left out of the every-view marks (its cache is not read after the snapshot).
      // The rebuild empties the store before this view is read, so two kills sit elsewhere: an
      // `if (rows.length === 0) return` guard in the quest reconcile ("a delete-only burst that
      // empties the view on myPlayerQuest …" above, and store.test.ts's "reconcileQuestsFromView
      // is authoritative …"); quests written row by row ("a step advance delivered insert first
      // on myPlayerQuest …" above).
      const opts = makeOpts();
      H.viewRows.myPlayerQuest = [sdkQuest(Q1)];
      const { handle, spies } = await sr6bConnected(opts);
      expect(questsOf(opts.store), 'precondition: the old connection stored the quest').toEqual([
        storedQuest(Q1),
      ]);
      await sr6bExpectDrained(spies);
      const b1 = await sr6bRebuiltFrozen(handle, spies, 'reconnectNow', { myPlayerQuest: [] });
      expect(questsOf(opts.store), 'the rebuild dropped the stale quest').toEqual([]);
      b1.onApplied?.();
      await sr6bCharacterBurst(1);
      sr6bExpect(spies, OWNER_VIEWS, 'the first batch after the rebuilt snapshot');
      expect(questsOf(opts.store), 'the stale quest stays gone').toEqual([]);
    });
  });
});

/** The connection object handed to onConnect: its subscriptionBuilder, reducers, disconnect, the
 *  `module_info` table the protocol gate reads and the `config` table the content check reads. */
function conn0(rec: BuildRec) {
  // A fresh builder per call, as the SDK gives: every subscribe is its own handle with its own
  // callbacks. The protocol gate's `module_info` subscribe goes to `rec.gate`, the content check's
  // `config` subscribe to `rec.contentGate`; of the others, the first is the base set
  // (`rec.onApplied`, `rec.queries`) and the rest are the world scope's. Which list a subscribe
  // joins is decided when it is issued. `unsubscribe` throws on a second call, as the SDK's does.
  // Every `config` set a `module_info` applied callback opens is applied as soon as that callback
  // returns, over the cache as it then stands, unless the build holds its content gate.
  const subscriptionBuilder = () => {
    const sub: SubRec = { query: undefined, active: false, unsubscribes: 0 };
    const builder = {
      onApplied: (cb: Cb) => {
        sub.onApplied = cb;
        return builder;
      },
      onError: (cb: Cb) => {
        sub.onError = cb;
        return builder;
      },
      subscribe: (queries: readonly string[] | string) => {
        sub.query = queries;
        if (queries === MODULE_INFO_QUERY) {
          rec.gate.push(sub);
          const applied = sub.onApplied;
          sub.onApplied = (...args: unknown[]) => {
            const before = rec.contentGate.length;
            applied?.(...args);
            if (rec.holdContentGate) return;
            for (const gate of rec.contentGate.slice(before)) {
              gate.active = true;
              gate.onApplied?.({});
            }
          };
        } else if (queries === CONFIG_QUERY) {
          rec.contentGate.push(sub);
        } else {
          const first = rec.subs.length === 0;
          rec.subs.push(sub);
          if (first) {
            rec.onApplied = sub.onApplied;
            rec.queries = queries as readonly string[];
          }
        }
        return {
          isActive: () => sub.active,
          unsubscribe: () => {
            sub.unsubscribes += 1;
            if (sub.unsubscribes > 1) throw new Error('Unsubscribe has already been called');
            sub.active = false;
          },
        };
      },
    };
    return builder;
  };
  // A world view of the build's own cache: its rows, and its insert and delete handlers.
  const worldView = (name: 'myWorldAccount' | 'myWorldMove') => ({
    iter: () => (rec.viewRows?.[name] ?? H.viewRows[name] ?? [])[Symbol.iterator](),
    onInsert: (cb: Cb) => {
      if (name === 'myWorldMove') rec.moveInserts.push(cb);
      rec.worldRows[name].insert.push(cb);
    },
    onUpdate: () => undefined,
    onDelete: (cb: Cb) => {
      rec.worldRows[name].delete.push(cb);
    },
    removeOnInsert: () => undefined,
    removeOnUpdate: () => undefined,
    removeOnDelete: () => undefined,
  });
  const worldAccount = worldView('myWorldAccount');
  const worldMove = worldView('myWorldMove');
  return {
    subscriptionBuilder,
    disconnect: rec.disconnect,
    db: {
      moduleInfo: rec.moduleInfo.table,
      module_info: rec.moduleInfo.table,
      config: rec.config.table,
      // The build's own `my_account` cache, as the SDK's connection object answers it.
      my_account: {
        iter: () => (rec.viewRows?.my_account ?? H.viewRows.my_account ?? [])[Symbol.iterator](),
      },
      myWorldAccount: worldAccount,
      my_world_account: worldAccount,
      myWorldMove: worldMove,
      my_world_move: worldMove,
      // The build's `move_event` cache size, the same count the built connection answers.
      moveEvent: {
        iter: () => [][Symbol.iterator](),
        count: () => rec.moveEventCount,
      },
    },
    reducers: {
      joinGame: rec.joinGame,
      completeGuestClaim: rec.completeGuestClaim,
      startGuestClaim: rec.startGuestClaim,
      unbindWorldAccount: rec.unbindWorldAccount,
    },
    procedures: { checkAccount: rec.checkAccount },
  };
}

// =============================================================================================
// Sign-in off. A `local` or `private` target hands connect() `signIn: 'off'`: no OIDC client is
// constructed, so nothing can reach an issuer; every build carries only the anonymous reconnect
// token; and startSignIn refuses at once with 'sign-in-off'.
// =============================================================================================
//
// Every `off` case still hands connect() a NON-EMPTY issuer, client id and redirect URI: the mode,
// never an empty issuer, is what must keep the OIDC client away, so an implementation that keys on
// the issuer fails here. The zero-request cases run the REAL OIDC client (H.realOidc) over a fetch
// spy, with a real return leg on the page and a real account marker in storage, so "no OIDC
// request" is observed at the network boundary itself; the two `oidc` controls prove the same
// setup does reach the issuer when sign-in is on.

const LPW1_ISSUER = 'https://auth.example/realms/r/';
/** The first request the real OIDC client makes for LPW1_ISSUER: the issuer, its trailing slash
 *  dropped, plus the discovery path (oidc.ts getDiscovery). */
const LPW1_DISCOVERY_URL = 'https://auth.example/realms/r/.well-known/openid-configuration';
const LPW1_CODE = 'lpw1-authorization-code';
const LPW1_STATE = '5e'.repeat(32);
const LPW1_VERIFIER = 'lpw1-pkce-verifier-QRSTUVWXYZabcdefghijklmnopq';
const LPW1_REFRESH = 'lpw1-refresh-token';
const LPW1_STORED_ANON = 'lpw1-stored-anon-token';
/** What a renewal would hand back: a sign-in-off build must never carry it. */
const LPW1_ACCOUNT_JWT = 'lpw1-account-jwt';
/** Where a wrong startSignIn would navigate (H.beginSignIn answers `ready` with it). */
const LPW1_AUTHORIZE_URL = 'https://auth.example/realms/r/authorize?lpw1';

type Lpw1Opts = ReturnType<typeof makeOpts>;

/** connect() options in sign-in mode `signIn` (any runtime value), with a NON-EMPTY OIDC config. */
function lpw1Opts(signIn: unknown): Lpw1Opts {
  return {
    ...makeOpts(),
    signIn,
    authIssuer: LPW1_ISSUER,
    authClientId: 'lpw1-client',
    authRedirectUri: 'https://game.example/',
  } as unknown as Lpw1Opts;
}

/** The OIDC flow's per-target slots (oidc.ts: `<oidcFlowStorageKey>|<slot>` in sessionStorage). */
function lpw1FlowKey(slot: 'state' | 'verifier' | 'code' | 'refresh'): string {
  return `${oidcFlowStorageKey(URI, DB)}|${slot}`;
}

/** Stub fetch with a spy that answers every request with a bare 503 (never a usable document). */
function lpw1StubFetch() {
  const spy = vi.fn((_url: unknown, _init?: unknown) =>
    Promise.resolve({ ok: false, status: 503, json: () => Promise.resolve({}) }),
  );
  vi.stubGlobal('fetch', spy);
  return spy;
}

/** An OIDC return leg on the page: `?code&state` in the URL, the matching state and the PKCE
 *  verifier in the flow's storage. Asserted in place, so a seeding mistake fails HERE. */
function lpw1SeedReturnLeg(): void {
  const search = `?code=${LPW1_CODE}&state=${LPW1_STATE}`;
  window.history.replaceState(null, '', `/${search}`);
  sessionStorage.setItem(lpw1FlowKey('state'), LPW1_STATE);
  sessionStorage.setItem(lpw1FlowKey('verifier'), LPW1_VERIFIER);
  expect(globalThis.location.search, 'precondition: the page URL carries a code and state').toBe(
    search,
  );
  expect(sessionStorage.getItem(lpw1FlowKey('state')), 'precondition: the stored state').toBe(
    LPW1_STATE,
  );
  expect(sessionStorage.getItem(lpw1FlowKey('verifier')), 'precondition: the stored verifier').toBe(
    LPW1_VERIFIER,
  );
}

/** An ever-signed-in target: the `account` kind marker and a stored refresh token. */
function lpw1SeedMarker(): void {
  writeAuthKind(globalThis, URI, DB, 'account');
  sessionStorage.setItem(lpw1FlowKey('refresh'), LPW1_REFRESH);
  expect(wasEverAuthenticated(globalThis, URI, DB), 'precondition: the account kind marker').toBe(
    true,
  );
}

/** Every entry of both storages as `key=value`, sorted. */
function lpw1Storage(): { session: string[]; local: string[] } {
  const entries = (s: Storage): string[] =>
    Array.from({ length: s.length }, (_, i) => {
      const key = s.key(i) ?? '';
      return `${key}=${s.getItem(key) ?? ''}`;
    }).sort();
  return { session: entries(sessionStorage), local: entries(localStorage) };
}

/** Stub navigation: `location.assign` is a spy, so a sign-in redirect is observed, never taken. */
function lpw1StubNavigation() {
  const assign = vi.fn();
  vi.stubGlobal('location', { assign, href: 'http://localhost:3000/', pathname: '/', search: '' });
  return assign;
}

/** Every onSignInFailed call's arguments, oldest first. */
function lpw1SignInFailures(opts: Lpw1Opts): unknown[][] {
  return (opts.onSignInFailed as unknown as ReturnType<typeof vi.fn>).mock.calls;
}

describe('connect() with sign-in off', { sequential: true }, () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    H.builds = [];
    H.renew = null;
    H.renewCalls = 0;
    H.startGuestClaimImpl = null;
    H.viewRows = {};
    H.rowCbs = {};
    H.rowEvents = {};
    H.builderThrows = false;
    H.beginSignIn = vi.fn(() => Promise.resolve({ kind: 'transient-error' }));
    H.oidcClients = 0;
    H.realOidc = false;
    sessionStorage.clear();
    localStorage.clear();
    window.history.replaceState(null, '', '/');
  });
  afterEach(() => {
    window.dispatchEvent(new Event('pagehide')); // tear the connection down: no stray rebuilds
    vi.useRealTimers();
    vi.unstubAllGlobals();
    H.realOidc = false;
    sessionStorage.clear();
    localStorage.clear();
    window.history.replaceState(null, '', '/');
  });

  // --- zero OIDC requests -------------------------------------------------------------------------

  it('makes zero OIDC requests with sign-in off from the cold start through an SDK drop and its reconnect, reconnectNow and continueAnonymously, though the URL carries a code and state and storage holds the account marker, the state, the verifier and a refresh token [lpw-1.1]', async () => {
    // WRONG IMPL KILLED: an OIDC client constructed whatever the mode (the return leg is consumed
    // and the marker renews: the discovery request goes out on the cold start); a client keyed on
    // the issuer being non-empty (the issuer here is set); the return leg still consumed under off
    // (the stored state is deleted and a code recorded); a renewal still reached through the marker
    // (the refresh token sends the discovery request); any of these on a reconnect path only.
    lpw1SeedReturnLeg();
    lpw1SeedMarker();
    H.realOidc = true;
    const fetchSpy = lpw1StubFetch();
    const opts = lpw1Opts('off');
    const c = connect(opts);
    await settle();
    expect(fetchSpy.mock.calls, 'no request on the cold start').toEqual([]);
    expect(H.builds, 'liveness: the cold start built a connection').toHaveLength(1);
    const b0 = H.builds[0];
    b0.onConnect?.(conn0(b0), ID, 'anon-tok');
    b0.onApplied?.();
    expect(
      opts.onReady,
      'liveness: the build connected and its snapshot applied',
    ).toHaveBeenCalledWith(ID.toHexString());

    b0.onDisconnect?.();
    await nextAttempt();
    expect(H.builds, 'liveness: the SDK drop was rebuilt').toHaveLength(2);
    expect(fetchSpy.mock.calls, 'no request through the drop and its reconnect').toEqual([]);

    c.reconnectNow();
    await settle();
    expect(H.builds, 'liveness: reconnectNow built').toHaveLength(3);
    c.continueAnonymously();
    await settle();
    expect(H.builds, 'liveness: continueAnonymously built').toHaveLength(4);
    expect(fetchSpy.mock.calls, 'no request through reconnectNow and continueAnonymously').toEqual(
      [],
    );

    expect(H.oidcClients, 'no OIDC client was constructed').toBe(0);
    expect(sessionStorage.getItem(lpw1FlowKey('state')), 'the stored state is untouched').toBe(
      LPW1_STATE,
    );
    expect(
      sessionStorage.getItem(lpw1FlowKey('verifier')),
      'the stored verifier is untouched',
    ).toBe(LPW1_VERIFIER);
    expect(sessionStorage.getItem(lpw1FlowKey('refresh')), 'the refresh token is untouched').toBe(
      LPW1_REFRESH,
    );
    expect(
      sessionStorage.getItem(lpw1FlowKey('code')),
      'no authorization code recorded',
    ).toBeNull();
  });

  it('constructs one OIDC client and requests the issuer discovery document in oidc mode with an OIDC return leg on the page and no account marker [lpw-1.1]', async () => {
    // The control for the case above: the same seeded return leg DOES reach the issuer when sign-in
    // is on, so the zero-request result there is the mode's doing, not a dead seed.
    lpw1SeedReturnLeg();
    expect(wasEverAuthenticated(globalThis, URI, DB), 'precondition: no account marker').toBe(
      false,
    );
    H.realOidc = true;
    const fetchSpy = lpw1StubFetch();
    connect(lpw1Opts('oidc'));
    await settle();
    expect(H.oidcClients, 'one OIDC client').toBe(1);
    expect(fetchSpy.mock.calls[0]?.[0], 'the first request is the issuer discovery').toBe(
      LPW1_DISCOVERY_URL,
    );
  });

  it('constructs one OIDC client and requests the issuer discovery document in oidc mode with the account marker and no return leg [lpw-1.1]', async () => {
    // The control for the marker half of the setup: a stored marker and refresh token DO renew
    // through the issuer when sign-in is on.
    lpw1SeedMarker();
    expect(globalThis.location.search, 'precondition: no return leg in the URL').toBe('');
    H.realOidc = true;
    const fetchSpy = lpw1StubFetch();
    connect(lpw1Opts('oidc'));
    await settle();
    expect(H.oidcClients, 'one OIDC client').toBe(1);
    expect(fetchSpy.mock.calls[0]?.[0], 'the first request is the issuer discovery').toBe(
      LPW1_DISCOVERY_URL,
    );
  });

  const LPW1_NOT_OIDC: readonly { readonly label: string; readonly value: unknown }[] = [
    { label: 'undefined (the option omitted)', value: undefined },
    { label: "'OIDC' (a case variant)", value: 'OIDC' },
  ];
  for (const { label, value } of LPW1_NOT_OIDC) {
    it(`treats a sign-in mode of ${label} as off: no OIDC client and no request, with the account marker and a return leg on the page [lpw-1.1]`, async () => {
      // WRONG IMPL KILLED: `signIn === 'off' ? undefined : createOidcClient(...)` (fail-open: any
      // value but the exact 'off' constructs the client and the marker renews through it).
      lpw1SeedReturnLeg();
      lpw1SeedMarker();
      H.realOidc = true;
      const fetchSpy = lpw1StubFetch();
      const c = connect(lpw1Opts(value as SignInMode));
      await settle();
      expect(fetchSpy.mock.calls, 'no request on the cold start').toEqual([]);
      expect(H.oidcClients, 'no OIDC client was constructed').toBe(0);
      expect(H.builds, 'liveness: the cold start built a connection').toHaveLength(1);
      c.reconnectNow();
      await settle();
      expect(H.builds, 'liveness: reconnectNow built').toHaveLength(2);
      expect(fetchSpy.mock.calls, 'no request through reconnectNow').toEqual([]);
      expect(
        H.builds.map((b) => b.token),
        'both builds are anonymous, with no stored token',
      ).toEqual([undefined, undefined]);
    });
  }

  // --- only the anonymous reconnect token -------------------------------------------------------

  it('hands every build only the stored anonymous reconnect token with sign-in off, across an SDK drop and its reconnect, reconnectNow and continueAnonymously, though the account marker is stored and a renewal would succeed [lpw-1.2]', async () => {
    // WRONG IMPL KILLED: the marker still renewing under off (build 0 carries the account JWT);
    // the account token re-derived from storage on a reconnect path; the stored anon token dropped
    // (a build with no token mints a new identity: the player loses their character).
    lpw1SeedMarker();
    createAuthTokenGate(URI, DB, globalThis, 'tab').onConnected(LPW1_STORED_ANON);
    expect(
      createAuthTokenGate(URI, DB, globalThis, 'tab').tokenForNextAttempt(),
      'precondition: the anon token is stored where the reconnect gate reads it',
    ).toBe(LPW1_STORED_ANON);
    H.renew = () => Promise.resolve({ kind: 'ok', token: LPW1_ACCOUNT_JWT });
    const c = connect(lpw1Opts('off'));
    await settle();
    expect(
      H.builds.map((b) => b.token),
      'build 0 carries the stored anon token',
    ).toEqual([LPW1_STORED_ANON]);
    const b0 = H.builds[0];
    // The SDK echoes the supplied token back to onConnect.
    b0.onConnect?.(conn0(b0), ID, LPW1_STORED_ANON);
    b0.onApplied?.();
    b0.onDisconnect?.();
    await nextAttempt();
    c.reconnectNow();
    await settle();
    c.continueAnonymously();
    await settle();
    expect(
      H.builds.map((b) => b.token),
      'every build carries the stored anon token',
    ).toEqual([LPW1_STORED_ANON, LPW1_STORED_ANON, LPW1_STORED_ANON, LPW1_STORED_ANON]);
    expect(H.renewCalls, 'no renewal was attempted').toBe(0);
    expect(H.oidcClients, 'no OIDC client was constructed').toBe(0);
    expect(stored(sessionStorage), 'the account token never reached the anon slot').not.toContain(
      LPW1_ACCOUNT_JWT,
    );
  });

  it('hands the first build no token and every later build the token the first connection was handed, with sign-in off and no stored anonymous token, though the account marker is stored [lpw-1.2]', async () => {
    // WRONG IMPL KILLED: the marker renewing under off (build 0 carries the account JWT); an
    // account-class guard that refuses to save the anon token under off (the reconnect mints a
    // new identity: undefined where the handed-back token is due).
    lpw1SeedMarker();
    H.renew = () => Promise.resolve({ kind: 'ok', token: LPW1_ACCOUNT_JWT });
    const c = connect(lpw1Opts('off'));
    await settle();
    expect(
      H.builds.map((b) => b.token),
      'build 0 carries no token',
    ).toEqual([undefined]);
    const b0 = H.builds[0];
    b0.onConnect?.(conn0(b0), ID, 'lpw1-host-minted-token');
    b0.onApplied?.();
    b0.onDisconnect?.();
    await nextAttempt();
    c.reconnectNow();
    await settle();
    expect(
      H.builds.map((b) => b.token),
      'every later build re-supplies the handed-back token',
    ).toEqual([undefined, 'lpw1-host-minted-token', 'lpw1-host-minted-token']);
    expect(H.renewCalls, 'no renewal was attempted').toBe(0);
    expect(H.oidcClients, 'no OIDC client was constructed').toBe(0);
  });

  // --- startSignIn refuses at once ----------------------------------------------------------------

  it('reports sign-in-off and does nothing else when sign-in is started with sign-in off before the first build lands [lpw-1.3]', async () => {
    // WRONG IMPL KILLED: startSignIn falling through to the live-link check (reports
    // 'transient-error' while unbuilt); the report deferred past the cold start.
    const assign = lpw1StubNavigation();
    const fetchSpy = lpw1StubFetch();
    H.beginSignIn = vi.fn(() =>
      Promise.resolve({ kind: 'ready', authorizationUrl: LPW1_AUTHORIZE_URL }),
    ) as unknown as typeof H.beginSignIn;
    const opts = lpw1Opts('off');
    const c = connect(opts);
    expect(c.live(), 'precondition: no connection is built yet').toBeUndefined();
    const before = lpw1Storage();
    c.startSignIn();
    expect(lpw1SignInFailures(opts), 'reported at once, exactly sign-in-off').toEqual([
      ['sign-in-off'],
    ]);
    await settle();
    expect(lpw1SignInFailures(opts), 'and nothing reported afterwards').toEqual([['sign-in-off']]);
    expect(H.builds, 'liveness: the cold start built a connection').toHaveLength(1);
    const b0 = H.builds[0];
    expect(b0.startGuestClaim, 'no start_guest_claim').not.toHaveBeenCalled();
    expect(b0.completeGuestClaim, 'no complete_guest_claim').not.toHaveBeenCalled();
    expect(b0.joinGame, 'no join_game').not.toHaveBeenCalled();
    expect(claimCode.read(globalThis, URI, DB), 'no claim code minted').toBeUndefined();
    expect(lpw1Storage(), 'nothing written to either storage').toEqual(before);
    expect(H.beginSignIn, 'no OIDC sign-in begun').not.toHaveBeenCalled();
    expect(fetchSpy, 'no request').not.toHaveBeenCalled();
    expect(assign, 'no navigation').not.toHaveBeenCalled();
    expect(H.oidcClients, 'no OIDC client was constructed').toBe(0);
  });

  it('reports sign-in-off once per call on a live connected link with sign-in off, and mints no claim code, calls no reducer, makes no request and does not navigate [lpw-1.3]', async () => {
    // WRONG IMPL KILLED: a startSignIn that ignores the mode (a claim code minted into storage,
    // then start_guest_claim, then the OIDC redirect); a code minted BEFORE the report; a report
    // only on the first call; a report followed by the redirect anyway.
    const assign = lpw1StubNavigation();
    const fetchSpy = lpw1StubFetch();
    H.beginSignIn = vi.fn(() =>
      Promise.resolve({ kind: 'ready', authorizationUrl: LPW1_AUTHORIZE_URL }),
    ) as unknown as typeof H.beginSignIn;
    const opts = lpw1Opts('off');
    const c = connect(opts);
    await settle();
    const b0 = H.builds[0];
    b0.onConnect?.(conn0(b0), ID, 'anon-tok');
    b0.onApplied?.();
    await settle();
    expect(c.live(), 'precondition: a connection is live').toBeDefined();
    expect(c.linkFrozen(), 'precondition: the link is connected').toBe(false);
    expect(b0.joinGame, 'precondition: the anon build joined once').toHaveBeenCalledTimes(1);
    const before = {
      join: b0.joinGame.mock.calls.length,
      start: b0.startGuestClaim.mock.calls.length,
      complete: b0.completeGuestClaim.mock.calls.length,
      storage: lpw1Storage(),
    };

    c.startSignIn();
    c.startSignIn();
    expect(lpw1SignInFailures(opts), 'one sign-in-off report per call, at once').toEqual([
      ['sign-in-off'],
      ['sign-in-off'],
    ]);
    await settle();
    expect(lpw1SignInFailures(opts), 'and nothing reported afterwards').toEqual([
      ['sign-in-off'],
      ['sign-in-off'],
    ]);
    expect(b0.startGuestClaim.mock.calls.length, 'no start_guest_claim').toBe(before.start);
    expect(b0.completeGuestClaim.mock.calls.length, 'no complete_guest_claim').toBe(
      before.complete,
    );
    expect(b0.joinGame.mock.calls.length, 'no further join_game').toBe(before.join);
    expect(claimCode.read(globalThis, URI, DB), 'no claim code minted').toBeUndefined();
    expect(lpw1Storage(), 'nothing written to either storage').toEqual(before.storage);
    expect(H.beginSignIn, 'no OIDC sign-in begun').not.toHaveBeenCalled();
    expect(fetchSpy, 'no request').not.toHaveBeenCalled();
    expect(assign, 'no navigation').not.toHaveBeenCalled();
    expect(H.oidcClients, 'no OIDC client was constructed').toBe(0);
  });

  it('reports sign-in-off, not a transient error, when sign-in is started with sign-in off on a dropped link awaiting its rebuild [lpw-1.3]', async () => {
    // WRONG IMPL KILLED: the off check placed after the frozen-link check (reports
    // 'transient-error' while the link is down, so the claim UI shows retry copy for a sign-in
    // that can never happen on this target).
    const assign = lpw1StubNavigation();
    const fetchSpy = lpw1StubFetch();
    const opts = lpw1Opts('off');
    const c = connect(opts);
    await settle();
    const b0 = H.builds[0];
    b0.onConnect?.(conn0(b0), ID, 'anon-tok');
    b0.onApplied?.();
    b0.onDisconnect?.();
    expect(c.linkFrozen(), 'precondition: the link is down, its rebuild pending').toBe(true);
    expect(H.builds, 'precondition: the rebuild has not run yet').toHaveLength(1);
    const before = lpw1Storage();
    const joinsBefore = b0.joinGame.mock.calls.length;
    c.startSignIn();
    await settle();
    expect(lpw1SignInFailures(opts), 'exactly one sign-in-off report').toEqual([['sign-in-off']]);
    expect(b0.startGuestClaim, 'no start_guest_claim').not.toHaveBeenCalled();
    expect(b0.completeGuestClaim, 'no complete_guest_claim').not.toHaveBeenCalled();
    expect(b0.joinGame.mock.calls.length, 'no further join_game').toBe(joinsBefore);
    expect(claimCode.read(globalThis, URI, DB), 'no claim code minted').toBeUndefined();
    expect(lpw1Storage(), 'nothing written to either storage').toEqual(before);
    expect(H.beginSignIn, 'no OIDC sign-in begun').not.toHaveBeenCalled();
    expect(fetchSpy, 'no request').not.toHaveBeenCalled();
    expect(assign, 'no navigation').not.toHaveBeenCalled();
  });
});

// =============================================================================================
// The reconnect token's storage area, by target kind. In the desktop shell (`desktop: true`) a
// local or private target keeps the anonymous reconnect token in the origin's localStorage (a
// relaunch resumes the player); an official or test target keeps it in per-tab sessionStorage.
// The account-kind marker stays in sessionStorage for every kind. The browser cases of local and
// private targets are in the world account gate block at the end of this file.
//
// Every case drives the REAL connect() with `targetKind` set; the storages are happy-dom's real
// sessionStorage and localStorage, reached through `globalThis`. Every case keeps sign-in in the
// same mode (`makeOpts`'s 'oidc') unless it names another, so the target kind is the only input
// that differs between the localStorage and the sessionStorage cases.
// =============================================================================================

type KindOpts = ReturnType<typeof makeOpts>;

/** connect() options with `targetKind` set to `targetKind` (any run-time value), plus overrides. */
function kindOpts(targetKind: unknown, overrides: Record<string, unknown> = {}): KindOpts {
  return { ...makeOpts(), targetKind, ...overrides } as unknown as KindOpts;
}

/** The reconnect-token key for a target: `mr.authToken.v1|<encoded uri>|<encoded db>`. */
const tokenKey = (uri: string, db: string): string =>
  `mr.authToken.v1|${encodeURIComponent(uri)}|${encodeURIComponent(db)}`;

/** The token key for (URI, DB), the target every case connects to unless it names another. */
const TOKEN_KEY = tokenKey(URI, DB);

/** A non-loopback secure uri: nothing about it says "local". */
const REMOTE_WSS_URI = 'wss://realm.example:4443/';
/** A loopback uri: nothing about it says "official". */
const LOOPBACK_URI = 'ws://127.0.0.1:3000';

/** Every entry of a storage area, as a key -> value record. */
function entriesOf(s: Storage): Record<string, string | null> {
  const out: Record<string, string | null> = {};
  for (let i = 0; i < s.length; i += 1) {
    const key = s.key(i) ?? '';
    out[key] = s.getItem(key);
  }
  return out;
}

/** What each build was handed by `.withToken()`, oldest first. */
const handedTokens = (): unknown[] => H.builds.map((b) => b.token);

/**
 * Make every read of `globalThis.localStorage` throw a SecurityError (site data blocked), counting
 * the attempts. `restore` puts the original property back; call it in a `finally`.
 */
function throwOnLocalStorageAccess(): { readonly attempts: { n: number }; restore: () => void } {
  const own = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const attempts = { n: 0 };
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    get() {
      attempts.n += 1;
      throw new DOMException('The operation is insecure.', 'SecurityError');
    },
  });
  return {
    attempts,
    restore: () => {
      if (own !== undefined) Object.defineProperty(globalThis, 'localStorage', own);
      else delete (globalThis as { localStorage?: unknown }).localStorage;
    },
  };
}

describe('connect(): the reconnect token storage area follows the target kind', {
  sequential: true,
}, () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    H.builds = [];
    H.renew = null;
    H.renewCalls = 0;
    H.startGuestClaimImpl = null;
    H.viewRows = {};
    H.rowCbs = {};
    H.rowEvents = {};
    H.builderThrows = false;
    H.beginSignIn = vi.fn(() => Promise.resolve({ kind: 'transient-error' }));
    H.oidcClients = 0;
    H.realOidc = false;
    sessionStorage.clear();
    localStorage.clear();
    window.history.replaceState(null, '', '/');
  });
  afterEach(() => {
    window.dispatchEvent(new Event('pagehide')); // tear the connection down: no stray rebuilds
    vi.useRealTimers();
    vi.unstubAllGlobals();
    H.realOidc = false;
    sessionStorage.clear();
    localStorage.clear();
    window.history.replaceState(null, '', '/');
  });

  // --- local and private in the desktop shell: localStorage ------------------------------------

  for (const kind of ['local', 'private'] as const) {
    it(`keeps the anonymous reconnect token in localStorage alone toward a ${kind} target in the desktop shell, and hands it to the rebuild after a drop [lpw-2.1]`, async () => {
      // WRONG IMPL KILLED: the gate still built per tab (the token lands in sessionStorage and
      // localStorage stays empty); a write to both areas (sessionStorage holds the token too); a
      // write to localStorage with a read from sessionStorage (the rebuild gets no token).
      // This healthy run is also the positive control for the degraded-storage cases below.
      const opts = kindOpts(kind, { desktop: true });
      connect(opts);
      await settle();
      expect(handedTokens(), 'the first build has no stored token').toEqual([undefined]);
      const b0 = H.builds[0];
      b0.onConnect?.(conn0(b0), ID, 'anon-tok');
      b0.onApplied?.();
      expect(b0.joinGame).toHaveBeenCalledWith({ name: '' });
      expect(entriesOf(localStorage), 'localStorage holds exactly the token entry').toEqual({
        [TOKEN_KEY]: 'anon-tok',
      });
      expect(stored(sessionStorage), 'sessionStorage does not hold the token').not.toContain(
        'anon-tok',
      );
      b0.onDisconnect?.();
      await nextAttempt();
      expect(handedTokens(), 'the rebuild is handed the stored token').toEqual([
        undefined,
        'anon-tok',
      ]);
    });

    it(`hands the first build the token an earlier launch left in localStorage toward a ${kind} target in the desktop shell [lpw-2.1]`, async () => {
      localStorage.setItem(TOKEN_KEY, 'prior-tok');
      // A different token in this tab's sessionStorage under the same key: never preferred.
      sessionStorage.setItem(TOKEN_KEY, 'session-tok');
      connect(kindOpts(kind, { desktop: true }));
      await settle();
      expect(handedTokens(), 'the first build carries the localStorage token').toEqual([
        'prior-tok',
      ]);
    });
  }

  it('keeps the reconnect token in localStorage toward a local target in the desktop shell on a non-loopback wss uri [lpw-2.1]', async () => {
    // The kind decides, never the uri's shape.
    const key = tokenKey(REMOTE_WSS_URI, DB);
    connect(kindOpts('local', { uri: REMOTE_WSS_URI, desktop: true }));
    await settle();
    expect(handedTokens()).toEqual([undefined]);
    const b0 = H.builds[0];
    b0.onConnect?.(conn0(b0), ID, 'anon-tok');
    expect(entriesOf(localStorage)).toEqual({ [key]: 'anon-tok' });
    expect(stored(sessionStorage)).not.toContain('anon-tok');
  });

  // --- official, test and an omitted kind: sessionStorage -------------------------------------

  for (const kind of ['official', 'test'] as const) {
    it(`keeps the anonymous reconnect token in sessionStorage toward a ${kind} target, and leaves localStorage empty [lpw-2.2]`, async () => {
      connect(kindOpts(kind));
      await settle();
      expect(handedTokens()).toEqual([undefined]);
      const b0 = H.builds[0];
      b0.onConnect?.(conn0(b0), ID, 'anon-tok');
      b0.onApplied?.();
      expect(b0.joinGame).toHaveBeenCalledWith({ name: '' });
      expect(sessionStorage.getItem(TOKEN_KEY), 'the per-tab token').toBe('anon-tok');
      expect(entriesOf(localStorage), 'localStorage stays empty').toEqual({});
      b0.onDisconnect?.();
      await nextAttempt();
      expect(handedTokens()).toEqual([undefined, 'anon-tok']);
    });

    it(`never hands a build the token sitting in localStorage toward a ${kind} target [lpw-2.2]`, async () => {
      localStorage.setItem(TOKEN_KEY, 'device-tok');
      connect(kindOpts(kind));
      await settle();
      expect(handedTokens(), 'the first build is anonymous').toEqual([undefined]);
      const b0 = H.builds[0];
      b0.onConnect?.(conn0(b0), ID, 'anon-tok');
      expect(entriesOf(localStorage), 'the localStorage entry is untouched').toEqual({
        [TOKEN_KEY]: 'device-tok',
      });
      expect(sessionStorage.getItem(TOKEN_KEY)).toBe('anon-tok');
    });
  }

  it('keeps the reconnect token in sessionStorage toward an official target on a loopback ws uri [lpw-2.2]', async () => {
    const key = tokenKey(LOOPBACK_URI, DB);
    connect(kindOpts('official', { uri: LOOPBACK_URI }));
    await settle();
    const b0 = H.builds[0];
    b0.onConnect?.(conn0(b0), ID, 'anon-tok');
    expect(sessionStorage.getItem(key)).toBe('anon-tok');
    expect(entriesOf(localStorage)).toEqual({});
  });

  it('keeps the reconnect token in sessionStorage toward an official target with sign-in off [lpw-2.2]', async () => {
    // Sign-in off is what a local target runs with; the kind still decides the storage area.
    connect(kindOpts('official', { signIn: 'off' }));
    await settle();
    const b0 = H.builds[0];
    b0.onConnect?.(conn0(b0), ID, 'anon-tok');
    expect(sessionStorage.getItem(TOKEN_KEY)).toBe('anon-tok');
    expect(entriesOf(localStorage)).toEqual({});
  });

  it('keeps the reconnect token per tab when the options name no target kind [lpw-2.2]', async () => {
    localStorage.setItem(TOKEN_KEY, 'device-tok');
    const opts = makeOpts();
    expect(Object.hasOwn(opts, 'targetKind'), 'precondition: no targetKind key').toBe(false);
    connect(opts);
    await settle();
    expect(handedTokens(), 'the localStorage token is not used').toEqual([undefined]);
    const b0 = H.builds[0];
    b0.onConnect?.(conn0(b0), ID, 'anon-tok');
    expect(sessionStorage.getItem(TOKEN_KEY)).toBe('anon-tok');
    expect(entriesOf(localStorage)).toEqual({ [TOKEN_KEY]: 'device-tok' });
  });

  // --- unusable localStorage ------------------------------------------------------------------
  // The positive control for both cases is the healthy local run above: the same options store
  // and re-supply the token through localStorage.

  it('connects anonymously and joins toward a local target in the desktop shell when reading localStorage throws, without using the token in sessionStorage [lpw-2.3]', async () => {
    sessionStorage.setItem(TOKEN_KEY, 'session-tok');
    const blocked = throwOnLocalStorageAccess();
    try {
      const opts = kindOpts('local', { desktop: true });
      expect(() => connect(opts)).not.toThrow();
      await settle();
      expect(handedTokens(), 'anonymous, and not the per-tab token').toEqual([undefined]);
      const b0 = H.builds[0];
      expect(() => b0.onConnect?.(conn0(b0), ID, 'anon-tok')).not.toThrow();
      b0.onApplied?.();
      expect(b0.joinGame).toHaveBeenCalledWith({ name: '' });
      expect(opts.onReady).toHaveBeenCalledWith(ID.toHexString());
      expect(blocked.attempts.n, 'liveness: the client tried localStorage').toBeGreaterThan(0);
    } finally {
      blocked.restore();
    }
    expect(sessionStorage.getItem(TOKEN_KEY), 'the per-tab token is not overwritten').toBe(
      'session-tok',
    );
  });

  it('connects anonymously and joins toward a local target in the desktop shell when writing localStorage throws, without using the token in sessionStorage [lpw-2.3]', async () => {
    sessionStorage.setItem(TOKEN_KEY, 'session-tok');
    // Spied on the localStorage object itself, not on Storage.prototype (which sessionStorage
    // shares), so only localStorage writes throw.
    const setItem = vi.spyOn(localStorage, 'setItem').mockImplementation(() => {
      throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
    });
    try {
      const opts = kindOpts('local', { desktop: true });
      expect(() => connect(opts)).not.toThrow();
      await settle();
      expect(handedTokens(), 'anonymous, and not the per-tab token').toEqual([undefined]);
      const b0 = H.builds[0];
      expect(() => b0.onConnect?.(conn0(b0), ID, 'anon-tok')).not.toThrow();
      b0.onApplied?.();
      expect(b0.joinGame).toHaveBeenCalledWith({ name: '' });
      expect(opts.onReady).toHaveBeenCalledWith(ID.toHexString());
      expect(setItem, 'liveness: the client tried to write localStorage').toHaveBeenCalled();
      b0.onDisconnect?.();
      await nextAttempt();
      expect(handedTokens(), 'the rebuild is anonymous too: no fallback').toEqual([
        undefined,
        undefined,
      ]);
    } finally {
      setItem.mockRestore();
    }
    expect(sessionStorage.getItem(TOKEN_KEY), 'the per-tab token is not overwritten').toBe(
      'session-tok',
    );
    expect(entriesOf(localStorage)).toEqual({});
  });

  // --- account builds -------------------------------------------------------------------------

  it.each([
    { kind: 'local', area: 'device' },
    { kind: 'private', area: 'device' },
    { kind: 'official', area: 'tab' },
    { kind: 'test', area: 'tab' },
  ] as const)('writes nothing to localStorage for an account build toward a $kind target in the desktop shell [lpw-2.4]', async ({
    kind,
    area,
  }) => {
    // WRONG IMPL KILLED: the echoed account JWT saved into the anonymous slot (in localStorage
    // for a device kind, where it would outlive the tab and be replayed past its expiry); the
    // account marker or the JWT written to localStorage under any key, for any one kind.
    // A device kind starts with its anon token stored, so "unchanged" is a non-empty snapshot;
    // a tab kind starts, and must stay, completely empty.
    if (area === 'device') localStorage.setItem(TOKEN_KEY, 'anon-tok');
    writeAuthKind(globalThis, URI, DB, 'account');
    expect(wasEverAuthenticated(globalThis, URI, DB), 'precondition: the account marker').toBe(
      true,
    );
    H.renew = () => Promise.resolve({ kind: 'ok', token: 'acct-jwt' });
    const before = entriesOf(localStorage);
    expect(before, `precondition: localStorage before the ${kind} build`).toEqual(
      area === 'device' ? { [TOKEN_KEY]: 'anon-tok' } : {},
    );
    const setItem = vi.spyOn(localStorage, 'setItem');
    try {
      connect(kindOpts(kind, { signIn: 'oidc', desktop: true }));
      await settle();
      expect(H.renewCalls, 'the account session renewed').toBe(1);
      expect(handedTokens(), 'the build carries the account JWT').toEqual(['acct-jwt']);
      const b0 = H.builds[0];
      b0.onConnect?.(conn0(b0), ID, 'acct-jwt');
      b0.onApplied?.();
      expect(b0.joinGame).toHaveBeenCalledTimes(1);
      const after = entriesOf(localStorage);
      expect(after, 'localStorage is exactly as before, every key and value').toEqual(before);
      expect(
        Object.entries(after).filter(
          ([key, value]) => key.includes('acct-jwt') || (value ?? '').includes('acct-jwt'),
        ),
        'the account JWT is in no localStorage key or value',
      ).toEqual([]);
      expect(setItem, 'no localStorage write during the account build').not.toHaveBeenCalled();
    } finally {
      setItem.mockRestore();
    }
  });

  it('does write localStorage for an anonymous build toward a local target in the desktop shell with the same sign-in mode [lpw-2.4]', async () => {
    // The positive half of the case above: the same target and sign-in mode, no account marker,
    // so the build is anonymous and its token does reach localStorage.
    const setItem = vi.spyOn(localStorage, 'setItem');
    try {
      connect(kindOpts('local', { signIn: 'oidc', desktop: true }));
      await settle();
      expect(H.renewCalls, 'no renewal without the marker').toBe(0);
      expect(handedTokens()).toEqual([undefined]);
      const b0 = H.builds[0];
      b0.onConnect?.(conn0(b0), ID, 'anon-tok');
      expect(setItem.mock.calls).toEqual([[TOKEN_KEY, 'anon-tok']]);
    } finally {
      setItem.mockRestore();
    }
    expect(entriesOf(localStorage)).toEqual({ [TOKEN_KEY]: 'anon-tok' });
  });

  // --- rejection suppression ------------------------------------------------------------------

  it('withholds a localStorage token rejected twice since the last success toward a local target in the desktop shell, keeps it stored, and replaces it on the next success [lpw-2.8]', async () => {
    localStorage.setItem(TOKEN_KEY, 'stale-tok');
    const rejected = () => new Error('Failed to verify token: Unauthorized');
    connect(kindOpts('local', { desktop: true }));
    await settle();
    expect(handedTokens(), 'build 1 carries the stored token').toEqual(['stale-tok']);
    H.builds[0].onConnectError?.({}, rejected());
    await nextAttempt();
    expect(handedTokens(), 'one rejection: still supplied').toEqual(['stale-tok', 'stale-tok']);
    H.builds[1].onConnectError?.({}, rejected());
    await nextAttempt();
    expect(handedTokens(), 'two rejections: withheld').toEqual([
      'stale-tok',
      'stale-tok',
      undefined,
    ]);
    expect(localStorage.getItem(TOKEN_KEY), 'withheld, never deleted').toBe('stale-tok');
    const b2 = H.builds[2];
    b2.onConnect?.(conn0(b2), ID, 'fresh-tok');
    expect(entriesOf(localStorage), 'the success overwrites the entry').toEqual({
      [TOKEN_KEY]: 'fresh-tok',
    });
  });

  it('never withholds a localStorage token toward a local target in the desktop shell for failures that are not credential rejections [lpw-2.8]', async () => {
    localStorage.setItem(TOKEN_KEY, 'stale-tok');
    connect(kindOpts('local', { desktop: true }));
    await settle();
    H.builds[0].onConnectError?.({}, new Error('network down'));
    await nextAttempt();
    H.builds[1].onConnectError?.({}, new Error('network down'));
    await nextAttempt();
    expect(handedTokens(), 'an outage never costs the identity').toEqual([
      'stale-tok',
      'stale-tok',
      'stale-tok',
    ]);
    expect(localStorage.getItem(TOKEN_KEY)).toBe('stale-tok');
  });
});

// =============================================================================================
// The protocol gate. Each build first subscribes `SELECT * FROM module_info` alone and
// judges the cached row with id 0 against the client's protocol. Admitted, it goes on to the
// content check (the section below), which opens the base set once it admits too, and it keeps
// judging the row as it changes, only toward refusal. Refused, it names the
// side to update once, closes the connection, calls no reducer, and the page builds no other
// connection. The SDK is faked (conn0 + the builder above); a build that holds its gate is
// answered by hand: applied over chosen rows, failed, or with a cache read that throws.
// =============================================================================================

type Lpw4Opts = ReturnType<typeof makeOpts>;
type Lpw4Handle = ReturnType<typeof connect>;
/** A row that admits a client of protocol 1. */
const LPW4_ADMITS_1: ModuleInfoRow = { id: 0, protocol: 1, minClientProtocol: 1 };

/** connect() options for a client that speaks `clientProtocol`. */
function lpw4Opts(clientProtocol: number): Lpw4Opts {
  return { ...makeOpts(), clientProtocol, onScopeSettled: vi.fn() } as unknown as Lpw4Opts;
}
const lpw4Calls = (fn: unknown): number => (fn as Mock).mock.calls.length;
/** Every onProtocolMismatch call's arguments, oldest first. */
const lpw4Mismatches = (opts: ConnectionOptions): unknown[][] =>
  (opts as unknown as Record<string, Mock>).onProtocolMismatch.mock.calls;
/** Every onError('link', …) call: the "connection lost — reconnecting…" report. */
const lpw4LinkErrors = (opts: ConnectionOptions): unknown[][] =>
  (opts.onError as unknown as Mock).mock.calls.filter(([where]) => where === 'link');
/** Every reducer call the build received. */
const lpw4Reducers = (b: BuildRec): number =>
  b.joinGame.mock.calls.length +
  b.startGuestClaim.mock.calls.length +
  b.completeGuestClaim.mock.calls.length;

/** Open `b` with its gate held over `rows` (default: the build's admitting row). */
function lpw4Open(b: BuildRec, rows?: ModuleInfoRow[]): void {
  b.holdGate = true;
  if (rows !== undefined) b.moduleInfo.rows = rows;
  b.onConnect?.(conn0(b), ID, 'anon-tok');
}
/** The build's one gate subscribe. */
function lpw4Gate(b: BuildRec): SubRec {
  expect(
    b.gate.map((sub) => sub.query),
    'the gate: one subscribe of the bare string',
  ).toEqual([MODULE_INFO_QUERY]);
  return b.gate[0];
}
/** The server answers the gate: the set applied, over the cache as it now stands. */
function lpw4Apply(b: BuildRec): void {
  const gate = lpw4Gate(b);
  gate.active = true;
  gate.onApplied?.({});
}
/** The server refuses the gate, as a module that has no module_info table does. */
function lpw4Fail(b: BuildRec): void {
  const gate = lpw4Gate(b);
  gate.active = false;
  gate.onError?.({ event: new Error('no such table: module_info') });
}
/** Run every `module_info` row handler of `event` the build registered, as the SDK would. */
function lpw4FireRow(b: BuildRec, event: 'insert' | 'update' | 'delete', args: unknown[]): void {
  const cbs = b.moduleInfo[event];
  if (cbs.length === 0) throw new Error(`no module_info ${event} handler was registered`);
  for (const cb of [...cbs]) cb({}, ...args);
}

interface Lpw4Snapshot {
  subs: number;
  reducers: number;
  links: number;
  ready: number;
  reconnects: number;
  hydrated: number;
}
function lpw4Snapshot(opts: ConnectionOptions, b: BuildRec): Lpw4Snapshot {
  return {
    subs: b.subs.length,
    reducers: lpw4Reducers(b),
    links: lpw4LinkErrors(opts).length,
    ready: lpw4Calls(opts.onReady),
    reconnects: lpw4Calls(opts.onReconnect),
    hydrated: lpw4Calls(opts.onHydrated),
  };
}

/** The refusal of build `b`, naming `side`: nothing subscribed or sent since `before`, the side
 *  said once, the connection closed once, and the handle left with no live link. */
function lpw4ExpectRefused(
  handle: Lpw4Handle,
  opts: ConnectionOptions,
  b: BuildRec,
  side: 'update-game' | 'update-server',
  label: string,
  before: Lpw4Snapshot,
): void {
  expect(lpw4Mismatches(opts), `${label}: the side to update, said once`).toEqual([[side]]);
  expect(
    b.gate.map((sub) => sub.query),
    `${label}: the gate is the one module_info subscribe`,
  ).toEqual([MODULE_INFO_QUERY]);
  expect(b.subs.length, `${label}: nothing else subscribed`).toBe(before.subs);
  expect(lpw4Reducers(b), `${label}: no reducer called`).toBe(before.reducers);
  expect(b.disconnect, `${label}: the connection closed once`).toHaveBeenCalledTimes(1);
  expect(handle.live(), `${label}: no live connection`).toBeUndefined();
  expect(handle.conn, `${label}: no current connection`).toBeUndefined();
  expect(handle.linkFrozen(), `${label}: the link is frozen`).toBe(true);
  expect(handle.sessionState(), `${label}: no session overlay`).toBe('hidden');
  expect(lpw4LinkErrors(opts).length, `${label}: no "reconnecting" report`).toBe(before.links);
  expect(lpw4Calls(opts.onReady), `${label}: no onReady`).toBe(before.ready);
  expect(lpw4Calls(opts.onReconnect), `${label}: no onReconnect`).toBe(before.reconnects);
  expect(lpw4Calls(opts.onHydrated), `${label}: no hydration edge`).toBe(before.hydrated);
  handle.join();
  handle.startSignIn();
  expect(lpw4Reducers(b), `${label}: join() and startSignIn() send nothing`).toBe(before.reducers);
}

/** Every `window.addEventListener` call made during the current protocol-gate test (a call-through spy
 *  installed by the describe's beforeEach), so a test reaches its own connection's listeners. */
let lpw4WindowListeners: MockInstance | undefined;

/** The one `pageshow` listener the current test's connect() registered on `window`. */
function lpw4OwnPageShow(): (e: Event) => void {
  const calls = (lpw4WindowListeners?.mock.calls ?? []) as unknown[][];
  const handlers = calls.filter(([type]) => type === 'pageshow').map(([, handler]) => handler);
  expect(handlers, 'this test`s connect() registered one pageshow listener').toHaveLength(1);
  const handler = handlers[0];
  if (typeof handler === 'function') return (e) => (handler as (e: Event) => void)(e);
  return (e) => (handler as EventListenerObject).handleEvent(e);
}

/** Nothing ever builds again: not the SDK's close of the refused socket, the backoff timers,
 *  reconnectNow, continueAnonymously nor a bfcache restore; and none of it reports a lost link. */
async function lpw4ExpectTerminal(
  handle: Lpw4Handle,
  opts: ConnectionOptions,
  b: BuildRec,
  label: string,
): Promise<void> {
  const builds = H.builds.length;
  const links = lpw4LinkErrors(opts).length;
  b.onDisconnect?.();
  // Four times the 30 s backoff cap: any rebuild the drop scheduled has fired.
  await vi.advanceTimersByTimeAsync(120_000);
  expect(H.builds.length, `${label}: the SDK disconnect rebuilt nothing`).toBe(builds);
  handle.reconnectNow();
  await settle();
  expect(H.builds.length, `${label}: reconnectNow built nothing`).toBe(builds);
  handle.continueAnonymously();
  await settle();
  expect(H.builds.length, `${label}: continueAnonymously built nothing`).toBe(builds);
  // A bfcache restore of THIS connection: its own `pageshow` listener, called directly. Never a
  // dispatch on the shared window: every earlier test's connection still listens there (connect()'s
  // SINGLETON CONSTRAINT) and would wake and rebuild.
  lpw4OwnPageShow()(Object.assign(new Event('pageshow'), { persisted: true }));
  await vi.advanceTimersByTimeAsync(120_000);
  expect(H.builds.length, `${label}: a bfcache restore built nothing`).toBe(builds);
  expect(lpw4LinkErrors(opts).length, `${label}: no "reconnecting" report`).toBe(links);
  expect(lpw4Mismatches(opts), `${label}: the side was said once`).toHaveLength(1);
  expect(handle.live(), `${label}: still no live connection`).toBeUndefined();
  expect(handle.linkFrozen(), `${label}: still frozen`).toBe(true);
}

/** Cold boot a client of `clientProtocol`, open build 0 with its gate held over `rows`, check that
 *  the gate is all onConnect subscribed, then let `answer` answer it and time pass. */
async function lpw4ColdAnswer(
  clientProtocol: number,
  rows: ModuleInfoRow[],
  answer: (b: BuildRec) => void,
) {
  const opts = lpw4Opts(clientProtocol);
  const handle = connect(opts);
  await settle();
  const b = npBuild(0);
  lpw4Open(b, rows);
  expect(
    b.gate.map((sub) => sub.query),
    'onConnect: the module_info gate, the bare string',
  ).toEqual([MODULE_INFO_QUERY]);
  expect(b.subs, 'onConnect: nothing else before the verdict').toEqual([]);
  expect(lpw4Reducers(b), 'onConnect: no reducer before the verdict').toBe(0);
  const before = lpw4Snapshot(opts, b);
  answer(b);
  await vi.advanceTimersByTimeAsync(5_000);
  return { opts, handle, b, before };
}

/** Boot build 0 admitted (the default row admits protocol 1) through the base set and the world
 *  scope's two sets: joined, the own rows in the store, the scope settled. */
async function lpw4Admitted() {
  const w = wsOpts();
  const handle = connect(w.opts);
  const initialScope = handle.worldScope();
  await settle();
  const b = npBuild(0);
  b.onConnect?.(conn0(b), ID, 'anon-tok');
  b.onApplied?.();
  wsFire('player', 'insert', [wsPlayer()]);
  wsApply(wsSubs(b)[0]);
  wsFire('character', 'insert', [wsChar(WS_E, 0)]);
  wsApply(wsSubs(b)[1]);
  await settle();
  expect(handle.worldScope().settled, 'precondition: the scope settled').toBe(true);
  expect(
    w.opts.store.ownCharacter(ID.toHexString()),
    'precondition: the store holds the own character row',
  ).toBeDefined();
  expect(b.joinGame, 'precondition: joined once').toHaveBeenCalledTimes(1);
  expect(handle.linkFrozen(), 'precondition: the link is live').toBe(false);
  expect(lpw4Mismatches(w.opts), 'precondition: admitted').toEqual([]);
  return { handle, w, b, initialScope };
}

/** The refusal of an admitted build: the refusal itself, the scope stopped, the store reset; a
 *  later admitting row admits nothing again; and nothing ever builds again. */
async function lpw4ExpectAdmittedRefusal(
  ctx: Awaited<ReturnType<typeof lpw4Admitted>>,
  side: 'update-game' | 'update-server',
  label: string,
  before: Lpw4Snapshot,
): Promise<void> {
  const { handle, w, b, initialScope } = ctx;
  await settle();
  lpw4ExpectRefused(handle, w.opts, b, side, label, before);
  expect(w.onScopeSettled.mock.calls, `${label}: the scope reports unsettled`).toEqual([[false]]);
  expect(handle.worldScope(), `${label}: the scope is the initial one`).toEqual(initialScope);
  expect(w.opts.store.ownCharacter(ID.toHexString()), `${label}: the store was reset`).toBe(
    undefined,
  );
  await vi.advanceTimersByTimeAsync(5_000);
  expect(b.subs.length, `${label}: the scope drives no set`).toBe(before.subs);
  // More row callbacks over a cache that still rules the client out (a second update, the delete
  // and the re-insert of one transaction): the refusal is not repeated.
  // WRONG IMPL KILLED: a re-judge that ignores the page's refusal (the side said again, the
  // socket closed again on every further callback).
  lpw4FireRow(b, 'update', [LPW4_ADMITS_1, LPW4_ADMITS_1]);
  b.moduleInfo.rows = [];
  lpw4FireRow(b, 'delete', [LPW4_ADMITS_1]);
  b.moduleInfo.rows = [{ id: 0, protocol: 9, minClientProtocol: 9 }];
  lpw4FireRow(b, 'insert', [{ id: 0, protocol: 9, minClientProtocol: 9 }]);
  lpw4FireRow(b, 'update', [LPW4_ADMITS_1, { id: 0, protocol: 9, minClientProtocol: 9 }]);
  await settle();
  lpw4ExpectRefused(handle, w.opts, b, side, `${label}, then more mismatching rows`, before);
  // The row moves back to numbers that admit the client: a refused page stays refused.
  b.moduleInfo.rows = [LPW4_ADMITS_1];
  lpw4FireRow(b, 'insert', [LPW4_ADMITS_1]);
  await settle();
  lpw4ExpectRefused(handle, w.opts, b, side, `${label}, then an admitting row`, before);
  await lpw4ExpectTerminal(handle, w.opts, b, label);
}

describe('connect(): the protocol gate before the subscription set (lpw-4)', {
  sequential: true,
}, () => {
  beforeEach(() => {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'],
    });
    H.builds = [];
    H.renew = null;
    H.renewCalls = 0;
    H.startGuestClaimImpl = null;
    H.viewRows = {};
    H.rowCbs = {};
    H.rowEvents = {};
    H.builderThrows = false;
    H.beginSignIn = vi.fn(() => Promise.resolve({ kind: 'transient-error' }));
    H.oidcClients = 0;
    H.realOidc = false;
    sessionStorage.clear();
    localStorage.clear();
    // Call-through: every listener is still registered; the spy only remembers which.
    lpw4WindowListeners = vi.spyOn(window, 'addEventListener') as unknown as MockInstance;
  });
  afterEach(() => {
    window.dispatchEvent(new Event('pagehide'));
    lpw4WindowListeners?.mockRestore();
    lpw4WindowListeners = undefined;
    vi.useRealTimers();
  });

  // --------------------------------------------------------------------------- a newer server
  it('subscribes nothing but module_info, calls no reducer, says update-game once and closes the connection when the floor is above the client [lpw-4.1]', async () => {
    // WRONG IMPL KILLED: the base set subscribed in the same tick as the gate; the gate query
    // inside the base array; the verdict ignored (always admit); refusing but still joining;
    // refusing without closing the socket; the floor compared the wrong way.
    const { opts, handle, b, before } = await lpw4ColdAnswer(
      2,
      [{ id: 0, protocol: 5, minClientProtocol: 3 }],
      lpw4Apply,
    );
    lpw4ExpectRefused(handle, opts, b, 'update-game', 'floor 3 above client 2', before);
    expect(opts.onReady).not.toHaveBeenCalled();
    expect(opts.onReconnect).not.toHaveBeenCalled();
    expect(opts.onHydrated).not.toHaveBeenCalled();
  });

  it('builds no other connection after a refusal: not on the SDK disconnect, the backoff timers, reconnectNow, continueAnonymously or a bfcache restore, and reports no lost link [lpw-4.1]', async () => {
    // WRONG IMPL KILLED: the SDK's close of the refused socket taken as a drop (a reconnect loop
    // against a server the client cannot speak to, with "reconnecting…" over the mismatch
    // line); reconnectNow / continueAnonymously / pageshow not checking the refusal.
    const { opts, handle, b } = await lpw4ColdAnswer(
      2,
      [{ id: 0, protocol: 5, minClientProtocol: 3 }],
      lpw4Apply,
    );
    expect(lpw4Mismatches(opts), 'precondition: refused').toEqual([['update-game']]);
    await lpw4ExpectTerminal(handle, opts, b, 'after the refusal');
    expect(H.builds, 'the one build').toHaveLength(1);
  });

  it('refuses an admitted connection whose module_info row changes to a floor above the client, judged from the cache, with the store reset, the scope stopped and no link report [lpw-4.1]', async () => {
    // WRONG IMPL KILLED: no row handler (an admitted client keeps sending to a server that
    // ruled it out); the callback's row argument judged instead of the cache (it admits here);
    // the drop path's "reconnecting…" report and rebuild taken on the refusal.
    const ctx = await lpw4Admitted();
    ctx.w.onScopeSettled.mockClear();
    const before = lpw4Snapshot(ctx.w.opts, ctx.b);
    ctx.b.moduleInfo.rows = [{ id: 0, protocol: 9, minClientProtocol: 9 }];
    lpw4FireRow(ctx.b, 'update', [LPW4_ADMITS_1, LPW4_ADMITS_1]);
    await lpw4ExpectAdmittedRefusal(ctx, 'update-game', 'the row updated to floor 9', before);
  });

  it('refuses an admitted connection when a module_info row inserted into the cache puts the floor above the client [lpw-4.1]', async () => {
    const ctx = await lpw4Admitted();
    ctx.w.onScopeSettled.mockClear();
    const before = lpw4Snapshot(ctx.w.opts, ctx.b);
    ctx.b.moduleInfo.rows = [{ id: 0, protocol: 9, minClientProtocol: 9 }];
    lpw4FireRow(ctx.b, 'insert', [LPW4_ADMITS_1]);
    await lpw4ExpectAdmittedRefusal(ctx, 'update-game', 'a row inserted with floor 9', before);
  });

  it('refuses a reconnect build that meets a floor above the client, though the first build was admitted (the server changed under a connected client) [lpw-4.1]', async () => {
    // WRONG IMPL KILLED: only the first build gated (a reconnect after an upgrade plays on).
    const opts = lpw4Opts(2);
    const handle = connect(opts);
    await settle();
    const b0 = npBuild(0);
    b0.moduleInfo.rows = [{ id: 0, protocol: 2, minClientProtocol: 2 }];
    b0.onConnect?.(conn0(b0), ID, 'anon-tok');
    b0.onApplied?.();
    expect(b0.joinGame, 'precondition: build 0 admitted and joined').toHaveBeenCalledTimes(1);
    b0.onDisconnect?.();
    await nextAttempt();
    const b1 = npBuild(1);
    lpw4Open(b1, [{ id: 0, protocol: 5, minClientProtocol: 3 }]);
    expect(b1.subs, 'the reconnect opens the gate alone').toEqual([]);
    const before = lpw4Snapshot(opts, b1);
    lpw4Apply(b1);
    await vi.advanceTimersByTimeAsync(5_000);
    lpw4ExpectRefused(handle, opts, b1, 'update-game', 'the reconnect build', before);
    expect(opts.onReconnect, 'the refused reconnect never reconnects').not.toHaveBeenCalled();
    await lpw4ExpectTerminal(handle, opts, b1, 'the refused reconnect');
  });

  it('clears a session terminal on a refusal: a session-expired tab that continues anonymously into a mismatched server shows no session overlay [lpw-4.1]', async () => {
    // WRONG IMPL KILLED: the refusal leaving sessionMode as it was (the expired overlay stays up
    // over a connection that cannot do anything).
    writeAuthKind(globalThis, URI, DB, 'account');
    H.renew = () => Promise.resolve({ kind: 'no-session' });
    const opts = lpw4Opts(2);
    const handle = connect(opts);
    await settle();
    expect(handle.sessionState(), 'precondition: session expired').toBe('expired');
    expect(H.builds, 'precondition: parked without building').toHaveLength(0);
    handle.continueAnonymously();
    await settle();
    const b = npBuild(0);
    b.moduleInfo.rows = [{ id: 0, protocol: 5, minClientProtocol: 3 }];
    b.onConnect?.(conn0(b), ID, 'anon-tok');
    await settle();
    expect(lpw4Mismatches(opts)).toEqual([['update-game']]);
    expect(handle.sessionState(), 'the refusal hides the session overlay').toBe('hidden');
    expect(b.subs, 'nothing else subscribed').toEqual([]);
    expect(lpw4Reducers(b)).toBe(0);
  });

  // --------------------------------------------------------------------------- an older server
  it('subscribes nothing else, calls no reducer, says update-server once and closes the connection when the server protocol is below the client [lpw-4.2]', async () => {
    // WRONG IMPL KILLED: the protocol comparison swapped; an older server admitted.
    const { opts, handle, b, before } = await lpw4ColdAnswer(
      3,
      [{ id: 0, protocol: 2, minClientProtocol: 1 }],
      lpw4Apply,
    );
    lpw4ExpectRefused(handle, opts, b, 'update-server', 'protocol 2 below client 3', before);
  });

  it('says update-server when the module_info set applies with no row in the cache [lpw-4.2]', async () => {
    // WRONG IMPL KILLED: an empty module_info admitted (a database the owner never synced).
    const { opts, handle, b, before } = await lpw4ColdAnswer(1, [], lpw4Apply);
    lpw4ExpectRefused(handle, opts, b, 'update-server', 'no row', before);
  });

  it('says update-server when the cache holds only a module_info row of another id [lpw-4.2]', async () => {
    // WRONG IMPL KILLED: the first cached row judged whatever its id.
    const { opts, handle, b, before } = await lpw4ColdAnswer(
      1,
      [{ id: 3, protocol: 1, minClientProtocol: 1 }],
      lpw4Apply,
    );
    lpw4ExpectRefused(handle, opts, b, 'update-server', 'only a row of id 3', before);
  });

  it('says update-server and subscribes nothing else when the server refuses the module_info subscription [lpw-4.2]', async () => {
    // WRONG IMPL KILLED: the error callback ignored (the client stuck connecting against a module
    // that has no module_info table), or taken as admission; reported as a subscribe error only.
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const { opts, handle, b, before } = await lpw4ColdAnswer(1, [LPW4_ADMITS_1], lpw4Fail);
      lpw4ExpectRefused(handle, opts, b, 'update-server', 'the gate refused', before);
    } finally {
      errors.mockRestore();
    }
  });

  it('says update-server when reading the module_info cache throws, so the client is never left without a verdict [lpw-4.2]', async () => {
    // WRONG IMPL KILLED: the throw escaping the applied callback (no verdict, the client stuck
    // connecting forever with nothing on screen).
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const { opts, handle, b, before } = await lpw4ColdAnswer(1, [LPW4_ADMITS_1], (build) => {
        build.moduleInfo.iterThrows = true;
        lpw4Apply(build);
      });
      lpw4ExpectRefused(handle, opts, b, 'update-server', 'a throwing cache read', before);
    } finally {
      errors.mockRestore();
    }
  });

  it('refuses an admitted connection whose module_info row is deleted from the cache, saying update-server [lpw-4.2]', async () => {
    // WRONG IMPL KILLED: the deleted row (the callback's argument, which admits) judged instead
    // of the now-empty cache; no delete handler.
    const ctx = await lpw4Admitted();
    ctx.w.onScopeSettled.mockClear();
    const before = lpw4Snapshot(ctx.w.opts, ctx.b);
    ctx.b.moduleInfo.rows = [];
    lpw4FireRow(ctx.b, 'delete', [LPW4_ADMITS_1]);
    await lpw4ExpectAdmittedRefusal(ctx, 'update-server', 'the row deleted', before);
  });

  // --------------------------------------------------------------------------- admitted
  for (const { label, client, row } of [
    { label: 'equal numbers', client: 1, row: { id: 0, protocol: 1, minClientProtocol: 1 } },
    {
      label: 'a newer server whose floor the client meets',
      client: 2,
      row: { id: 0, protocol: 4, minClientProtocol: 1 },
    },
  ]) {
    it(`opens the base set only after the gate admits ${label}, then joins, fires onReady and unfreezes the link [lpw-4.3]`, async () => {
      // WRONG IMPL KILLED: the base set opened with the gate (before any verdict); a newer
      // server refused although the client meets its floor; equality refused; the base set
      // changed by the gate.
      const opts = lpw4Opts(client);
      const handle = connect(opts);
      await settle();
      const b = npBuild(0);
      lpw4Open(b, [row]);
      expect(b.subs, 'before the verdict: no base set').toEqual([]);
      expect(lpw4Reducers(b), 'before the verdict: no reducer').toBe(0);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(b.subs, 'an unanswered gate opens nothing on a timer').toEqual([]);
      lpw4Apply(b);
      expect(b.subs, 'admitted: the base set, one subscribe').toHaveLength(1);
      const base = b.subs[0]?.query;
      expect(Array.isArray(base), 'the base set is a list').toBe(true);
      expect(base, 'the base set, query by query').toEqual(baseBatchQueries(ID.toHexString()));
      expect(
        (base as readonly string[]).filter((q) => q.includes('module_info')),
        'none naming module_info',
      ).toEqual([]);
      expect(handle.linkFrozen(), 'frozen until the base set applies').toBe(true);
      expect(lpw4Reducers(b), 'no reducer before the base set applies').toBe(0);
      b.onApplied?.();
      expect(b.joinGame.mock.calls, 'joined once, offering no name').toEqual([[{ name: '' }]]);
      expect(opts.onReady).toHaveBeenCalledTimes(1);
      expect(opts.onReady).toHaveBeenCalledWith(ID.toHexString());
      expect(handle.linkFrozen(), 'unfrozen').toBe(false);
      expect(handle.live(), 'live').toBeDefined();
      expect(lpw4Mismatches(opts)).toEqual([]);
      expect(b.disconnect).not.toHaveBeenCalled();
    });
  }

  it('carries on when an admitted connection`s module_info row changes to other numbers that admit the client [lpw-4.3]', async () => {
    // WRONG IMPL KILLED: a row change that re-opens the base set or re-fires onReady /
    // onReconnect (a re-judge that admits again); any change of the row taken as a refusal.
    const { handle, w, b } = await lpw4Admitted();
    const before = lpw4Snapshot(w.opts, b);
    b.moduleInfo.rows = [{ id: 0, protocol: 4, minClientProtocol: 1 }];
    lpw4FireRow(b, 'update', [LPW4_ADMITS_1, { id: 0, protocol: 4, minClientProtocol: 1 }]);
    b.moduleInfo.rows = [{ id: 0, protocol: 5, minClientProtocol: 0 }];
    lpw4FireRow(b, 'insert', [{ id: 0, protocol: 5, minClientProtocol: 0 }]);
    await settle();
    expect(b.subs.length, 'no second base set, nothing else subscribed').toBe(before.subs);
    expect(
      b.subs.filter((sub) => Array.isArray(sub.query) && !wsIsScopeSet(sub.query)),
      'one base set in all',
    ).toHaveLength(1);
    expect(lpw4Mismatches(w.opts)).toEqual([]);
    expect(lpw4Calls(w.opts.onReady), 'onReady once, from the admission').toBe(1);
    expect(w.opts.onReconnect).not.toHaveBeenCalled();
    expect(b.joinGame).toHaveBeenCalledTimes(1);
    expect(b.disconnect).not.toHaveBeenCalled();
    expect(handle.live(), 'still live').toBeDefined();
    expect(handle.linkFrozen(), 'not frozen').toBe(false);
    expect(handle.worldScope().settled, 'the scope still settled').toBe(true);
  });

  it('gates a reconnect build again on its own connection and, admitted, fires onReconnect with its identity [lpw-4.3]', async () => {
    // WRONG IMPL KILLED: the gate run once per page (a reconnect opens the base set at once).
    const opts = lpw4Opts(1);
    const handle = connect(opts);
    await settle();
    const b0 = npBuild(0);
    b0.onConnect?.(conn0(b0), ID, 'anon-tok');
    b0.onApplied?.();
    b0.onDisconnect?.();
    await nextAttempt();
    const b1 = npBuild(1);
    lpw4Open(b1);
    expect(
      b1.gate.map((sub) => sub.query),
      'the reconnect opens its own gate',
    ).toEqual([MODULE_INFO_QUERY]);
    expect(b1.subs, 'and nothing else before its verdict').toEqual([]);
    lpw4Apply(b1);
    expect(b1.subs, 'admitted: the base set').toHaveLength(1);
    expect(b1.subs[0]?.query).toEqual(baseBatchQueries(ID.toHexString()));
    expect(opts.onReconnect, 'not before the base set applies').not.toHaveBeenCalled();
    b1.onApplied?.();
    expect(opts.onReconnect).toHaveBeenCalledTimes(1);
    expect(opts.onReconnect).toHaveBeenCalledWith(ID.toHexString());
    expect(b1.joinGame).toHaveBeenCalledTimes(1);
    expect(handle.linkFrozen()).toBe(false);
    expect(lpw4Mismatches(opts)).toEqual([]);
  });

  it('ignores an admitting gate answer on a superseded build: it opens no base set and calls no reducer there, and the newer build is admitted [lpw-4.3]', async () => {
    // WRONG IMPL KILLED: the gate's callbacks not stale-guarded (a dead socket opens a base set,
    // joins, and fires onReady for a build that is not current).
    const opts = lpw4Opts(1);
    const handle = connect(opts);
    await settle();
    const b0 = npBuild(0);
    lpw4Open(b0);
    handle.reconnectNow();
    await settle();
    const b1 = npBuild(1);
    lpw4Apply(b0);
    await settle();
    expect(b0.subs, 'the superseded build opens no base set').toEqual([]);
    expect(lpw4Reducers(b0), 'and calls no reducer').toBe(0);
    expect(opts.onReady).not.toHaveBeenCalled();
    b1.onConnect?.(conn0(b1), ID, 'anon-tok');
    b1.onApplied?.();
    expect(b1.joinGame, 'the newer build joins').toHaveBeenCalledTimes(1);
    expect(opts.onReady).toHaveBeenCalledTimes(1);
    expect(handle.linkFrozen()).toBe(false);
  });

  it('ignores a mismatching or failing gate answer on a superseded build: no side is said and the newer build is admitted [lpw-4.3]', async () => {
    // WRONG IMPL KILLED: a stale build's refusal poisoning the page (the newer build, which the
    // server admits, would never be built or would be torn down).
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const opts = lpw4Opts(2);
      const handle = connect(opts);
      await settle();
      const b0 = npBuild(0);
      lpw4Open(b0, [{ id: 0, protocol: 5, minClientProtocol: 3 }]);
      handle.reconnectNow();
      await settle();
      const b1 = npBuild(1);
      lpw4Apply(b0);
      lpw4Fail(b0);
      await settle();
      expect(lpw4Mismatches(opts), 'the superseded build says nothing').toEqual([]);
      expect(b0.subs).toEqual([]);
      b1.moduleInfo.rows = [{ id: 0, protocol: 2, minClientProtocol: 2 }];
      b1.onConnect?.(conn0(b1), ID, 'anon-tok');
      b1.onApplied?.();
      expect(b1.joinGame, 'the newer build joins').toHaveBeenCalledTimes(1);
      expect(opts.onReady).toHaveBeenCalledTimes(1);
      expect(b1.disconnect).not.toHaveBeenCalled();
      expect(handle.live(), 'the newer build is live').toBeDefined();
      expect(handle.linkFrozen()).toBe(false);
      expect(lpw4Mismatches(opts)).toEqual([]);
    } finally {
      errors.mockRestore();
    }
  });

  it('ignores an error of the module_info set after admission: the connection stays live and no side is said [lpw-4.3]', async () => {
    // WRONG IMPL KILLED: a late error of the gate set taken as a refusal of an admitted client.
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const { handle, w, b } = await lpw4Admitted();
      const subs = b.subs.length;
      lpw4Fail(b);
      await settle();
      expect(lpw4Mismatches(w.opts)).toEqual([]);
      expect(b.disconnect).not.toHaveBeenCalled();
      expect(handle.live(), 'still live').toBeDefined();
      expect(handle.linkFrozen(), 'not frozen').toBe(false);
      expect(b.subs.length).toBe(subs);
    } finally {
      errors.mockRestore();
    }
  });
});

// =============================================================================================
// The content check. A build the protocol gate admits subscribes `SELECT * FROM config` alone and
// judges the cached row with id 0 against the content version the client was built with. Equal,
// it opens the base set and keeps judging the row as it changes, only toward refusal. Otherwise it
// refuses exactly as the protocol gate does: the side to update said once, the connection closed,
// no reducer, and no other connection on the page. A build that holds its content gate is
// answered by hand: applied over chosen rows, failed, or with a cache read that throws.
// =============================================================================================

/** A `config` row of `contentVersion` (id 0 unless given). */
const ccRow = (contentVersion: number, id = 0): ConfigRow => ({
  id,
  contentVersion,
  ownerIdentity: { toHexString: () => 'ee'.repeat(32) },
});

/** connect() options for a client of protocol 1 built with `clientContentVersion`. */
function ccOpts(clientContentVersion: number): Lpw4Opts {
  return { ...lpw4Opts(1), clientContentVersion } as unknown as Lpw4Opts;
}

/** Open `b`: its protocol gate answered at once over the admitting row, its content gate held
 *  over `rows` (default: the build's row of content version 1). */
function ccOpen(b: BuildRec, rows?: ConfigRow[]): void {
  b.holdContentGate = true;
  if (rows !== undefined) b.config.rows = rows;
  b.onConnect?.(conn0(b), ID, 'anon-tok');
}
/** The build's one content-gate subscribe. */
function ccGate(b: BuildRec): SubRec {
  expect(
    b.contentGate.map((sub) => sub.query),
    'the content gate: one subscribe of the bare string',
  ).toEqual([CONFIG_QUERY]);
  return b.contentGate[0];
}
/** The server answers the content gate: the set applied, over `rows` if given, else the cache as
 *  it stands. */
function ccApply(b: BuildRec, rows?: ConfigRow[]): void {
  if (rows !== undefined) b.config.rows = rows;
  const gate = ccGate(b);
  gate.active = true;
  gate.onApplied?.({});
}
/** The server refuses the content gate, as a module that has no config table does. */
function ccFail(b: BuildRec): void {
  const gate = ccGate(b);
  gate.active = false;
  gate.onError?.({ event: new Error('no such table: config') });
}
/** Run every `config` row handler of `event` the build registered, as the SDK would. */
function ccFireRow(b: BuildRec, event: 'insert' | 'update' | 'delete', args: unknown[]): void {
  const cbs = b.config[event];
  if (cbs.length === 0) throw new Error(`no config ${event} handler was registered`);
  for (const cb of [...cbs]) cb({}, ...args);
}

/** A content refusal is the protocol refusal, with the content gate the one config subscribe. */
function ccExpectRefused(
  handle: Lpw4Handle,
  opts: ConnectionOptions,
  b: BuildRec,
  side: 'update-game' | 'update-server',
  label: string,
  before: Lpw4Snapshot,
): void {
  lpw4ExpectRefused(handle, opts, b, side, label, before);
  expect(
    b.contentGate.map((sub) => sub.query),
    `${label}: the content gate is the one config subscribe`,
  ).toEqual([CONFIG_QUERY]);
}

/** Cold boot a client built with `clientContentVersion`, open build 0 with its content gate held
 *  over `rows`, check that only the two gates are subscribed, then let `answer` answer the content
 *  gate and time pass. */
async function ccColdAnswer(
  clientContentVersion: number,
  rows: ConfigRow[],
  answer: (b: BuildRec) => void,
) {
  const opts = ccOpts(clientContentVersion);
  const handle = connect(opts);
  await settle();
  const b = npBuild(0);
  ccOpen(b, rows);
  expect(
    b.gate.map((sub) => sub.query),
    'the protocol gate first',
  ).toEqual([MODULE_INFO_QUERY]);
  ccGate(b);
  expect(b.subs, 'nothing else before the content verdict').toEqual([]);
  expect(lpw4Reducers(b), 'no reducer before the content verdict').toBe(0);
  const before = lpw4Snapshot(opts, b);
  answer(b);
  await vi.advanceTimersByTimeAsync(5_000);
  return { opts, handle, b, before };
}

/** The refusal of a build the content check admitted: the refusal itself, the scope stopped and
 *  the store reset. */
async function ccExpectAdmittedRefusal(
  ctx: Awaited<ReturnType<typeof lpw4Admitted>>,
  side: 'update-game' | 'update-server',
  label: string,
  before: Lpw4Snapshot,
): Promise<void> {
  const { handle, w, b, initialScope } = ctx;
  await settle();
  ccExpectRefused(handle, w.opts, b, side, label, before);
  expect(w.onScopeSettled.mock.calls, `${label}: the scope reports unsettled`).toEqual([[false]]);
  expect(handle.worldScope(), `${label}: the scope is the initial one`).toEqual(initialScope);
  expect(w.opts.store.ownCharacter(ID.toHexString()), `${label}: the store was reset`).toBe(
    undefined,
  );
  await vi.advanceTimersByTimeAsync(5_000);
  expect(b.subs.length, `${label}: the scope drives no set`).toBe(before.subs);
}

/** The page's sign-in state: its first build carries the account credential `acct-jwt`. */
function ccPrimeAccount(): void {
  writeAuthKind(globalThis, URI, DB, 'account');
  H.renew = () => Promise.resolve({ kind: 'ok', token: 'acct-jwt' });
}

/** Open `b` over `rows` with both gates held: the protocol gate alone, then, once it admits, the
 *  content gate alone, with nothing else subscribed and no reducer called before its verdict. */
function ccOpenHeld(b: BuildRec, rows: ConfigRow[], token: string): void {
  b.holdGate = true;
  b.holdContentGate = true;
  b.config.rows = rows;
  b.onConnect?.(conn0(b), ID, token);
  expect(
    b.gate.map((sub) => sub.query),
    'the protocol gate alone',
  ).toEqual([MODULE_INFO_QUERY]);
  expect(b.contentGate, 'no content gate before the protocol verdict').toEqual([]);
  lpw4Apply(b);
  ccGate(b);
  expect(b.subs, 'no base set before the content verdict').toEqual([]);
  expect(lpw4Reducers(b), 'no reducer before the content verdict').toBe(0);
}

/** Admit `b` over its default matching row: the content gate, then exactly one base set; once that
 *  applies, joined once, the link live, no side said, nothing closed. */
function ccAdmitFully(
  opts: ConnectionOptions,
  handle: Lpw4Handle,
  b: BuildRec,
  token: string,
): void {
  b.onConnect?.(conn0(b), ID, token);
  ccGate(b);
  expect(b.subs, 'admitted: one subscribe, the base set').toHaveLength(1);
  expect(b.subs[0]?.query, 'query by query').toEqual(baseBatchQueries(ID.toHexString()));
  b.onApplied?.();
  expect(b.joinGame, 'joined once').toHaveBeenCalledTimes(1);
  expect(handle.linkFrozen(), 'the link is live').toBe(false);
  expect(lpw4Mismatches(opts), 'no side said').toEqual([]);
  expect(b.disconnect, 'nothing closed').not.toHaveBeenCalled();
}

/** Admit build `i` fully, then drop it and let the rebuild fire. */
async function ccAdmitAndDrop(
  opts: ConnectionOptions,
  handle: Lpw4Handle,
  i: number,
): Promise<void> {
  ccAdmitFully(opts, handle, npBuild(i), 'anon-tok');
  npBuild(i).onDisconnect?.();
  await nextAttempt();
}

describe('connect(): the content check after the protocol gate', { sequential: true }, () => {
  beforeEach(() => {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'],
    });
    H.builds = [];
    H.renew = null;
    H.renewCalls = 0;
    H.startGuestClaimImpl = null;
    H.viewRows = {};
    H.rowCbs = {};
    H.rowEvents = {};
    H.builderThrows = false;
    H.beginSignIn = vi.fn(() => Promise.resolve({ kind: 'transient-error' }));
    H.oidcClients = 0;
    H.realOidc = false;
    sessionStorage.clear();
    localStorage.clear();
    // Call-through: every listener is still registered; the spy only remembers which.
    lpw4WindowListeners = vi.spyOn(window, 'addEventListener') as unknown as MockInstance;
  });
  afterEach(() => {
    window.dispatchEvent(new Event('pagehide'));
    lpw4WindowListeners?.mockRestore();
    lpw4WindowListeners = undefined;
    vi.useRealTimers();
  });

  // --------------------------------------------------------------------------- before the verdict
  it('subscribes the bare config query once the protocol gate admits, and nothing else, no reducer, no onReady and a frozen link until its verdict [wr261204-h.1]', async () => {
    // WRONG IMPL KILLED: the base set opened as the protocol gate admits (no content check); the
    // config query opened with the protocol gate, as an array, or inside the base set; a base set
    // opened on a timer while the content gate is unanswered.
    const opts = ccOpts(1);
    const handle = connect(opts);
    await settle();
    const b = npBuild(0);
    b.holdGate = true;
    b.holdContentGate = true;
    b.onConnect?.(conn0(b), ID, 'anon-tok');
    expect(
      b.gate.map((sub) => sub.query),
      'the protocol gate',
    ).toEqual([MODULE_INFO_QUERY]);
    expect(b.contentGate, 'no content gate before the protocol verdict').toEqual([]);
    expect(b.subs, 'nothing else before the protocol verdict').toEqual([]);
    lpw4Apply(b);
    ccGate(b);
    expect(
      b.gate.map((sub) => sub.query),
      'still the one protocol gate',
    ).toEqual([MODULE_INFO_QUERY]);
    expect(b.subs, 'no base set before the content verdict').toEqual([]);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(b.subs, 'an unanswered content gate opens nothing on a timer').toEqual([]);
    expect(lpw4Reducers(b), 'no reducer before the content verdict').toBe(0);
    expect(opts.onReady).not.toHaveBeenCalled();
    expect(handle.linkFrozen(), 'the link is frozen').toBe(true);
    expect(lpw4Mismatches(opts)).toEqual([]);
  });

  // --------------------------------------------------------------------------- content below
  for (const { client, server } of [
    { client: 5, server: 4 },
    { client: 1, server: 0 },
    { client: 0xffff_ffff, server: 0xffff_fffe },
  ]) {
    it(`says update-server once, closes the connection and builds no other one when the server content ${server} is below the client's ${client} [wr261204-h.1]`, async () => {
      // WRONG IMPL KILLED: the comparison swapped (update-game); lower server content admitted;
      // only equality tested for (every mismatch one side); refusing without closing the socket
      // or while still joining; the close of the refused socket taken as a drop that reconnects.
      const { opts, handle, b, before } = await ccColdAnswer(client, [ccRow(server)], ccApply);
      ccExpectRefused(handle, opts, b, 'update-server', `server ${server}`, before);
      await lpw4ExpectTerminal(handle, opts, b, `server ${server}`);
      expect(H.builds, 'the one build').toHaveLength(1);
    });
  }

  // --------------------------------------------------------------------------- content above
  for (const { client, server } of [
    { client: 5, server: 6 },
    { client: 0, server: 1 },
    { client: 1, server: 1_000_000 },
  ]) {
    it(`says update-game once, closes the connection and builds no other one when the server content ${server} is above the client's ${client} [wr261204-h.1]`, async () => {
      // WRONG IMPL KILLED: the comparison swapped (update-server); higher server content
      // admitted; the refusal without the terminal state (a reconnect loop against a server it
      // cannot play).
      const { opts, handle, b, before } = await ccColdAnswer(client, [ccRow(server)], ccApply);
      ccExpectRefused(handle, opts, b, 'update-game', `server ${server}`, before);
      await lpw4ExpectTerminal(handle, opts, b, `server ${server}`);
      expect(H.builds, 'the one build').toHaveLength(1);
    });
  }

  // --------------------------------------------------------------------------- no verdict to read
  for (const { label, rows } of [
    { label: 'the config cache is empty', rows: [] as ConfigRow[] },
    { label: 'the cache holds only a matching config row of id 1', rows: [ccRow(1, 1)] },
  ]) {
    it(`says update-server when ${label} [wr261204-h.1]`, async () => {
      // WRONG IMPL KILLED: an empty config admitted; the first cached row judged whatever its id.
      const { opts, handle, b, before } = await ccColdAnswer(1, rows, ccApply);
      ccExpectRefused(handle, opts, b, 'update-server', label, before);
      await lpw4ExpectTerminal(handle, opts, b, label);
    });
  }

  it('says update-server when the server refuses the config subscription before its verdict [wr261204-h.1]', async () => {
    // WRONG IMPL KILLED: the content gate's error ignored (the client stuck connecting), taken as
    // admission, or reported as a subscribe error only.
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const { opts, handle, b, before } = await ccColdAnswer(1, [ccRow(1)], ccFail);
      ccExpectRefused(handle, opts, b, 'update-server', 'the content gate refused', before);
      await lpw4ExpectTerminal(handle, opts, b, 'the content gate refused');
    } finally {
      errors.mockRestore();
    }
  });

  it('says update-server when reading the config cache throws [wr261204-h.1]', async () => {
    // WRONG IMPL KILLED: the throw escaping the applied callback (no verdict, the client stuck
    // connecting with nothing on screen); a throwing read taken as admission.
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const { opts, handle, b, before } = await ccColdAnswer(1, [ccRow(1)], (build) => {
        build.config.iterThrows = true;
        ccApply(build);
      });
      ccExpectRefused(handle, opts, b, 'update-server', 'a throwing cache read', before);
      await lpw4ExpectTerminal(handle, opts, b, 'a throwing cache read');
    } finally {
      errors.mockRestore();
    }
  });

  // --------------------------------------------------------------------------- admitted
  for (const client of [1, 29]) {
    it(`opens the base set once after equal content ${client}, then joins, fires onReady and unfreezes the link [wr261204-h.1]`, async () => {
      // WRONG IMPL KILLED: equality refused; the client's number ignored (a fixed expected
      // value); the base set opened twice; the config query put inside the base set.
      const opts = ccOpts(client);
      const handle = connect(opts);
      await settle();
      const b = npBuild(0);
      ccOpen(b, [ccRow(client)]);
      ccApply(b);
      expect(b.subs, 'admitted: the base set, one subscribe').toHaveLength(1);
      const base = b.subs[0]?.query;
      expect(Array.isArray(base), 'the base set is a list').toBe(true);
      expect(base, 'the base set, query by query').toEqual(baseBatchQueries(ID.toHexString()));
      expect(
        (base as readonly string[]).filter((q) => /\bconfig\b/.test(q)),
        'none naming config',
      ).toEqual([]);
      expect(handle.linkFrozen(), 'frozen until the base set applies').toBe(true);
      b.onApplied?.();
      expect(b.joinGame.mock.calls, 'joined once, offering no name').toEqual([[{ name: '' }]]);
      expect(opts.onReady).toHaveBeenCalledTimes(1);
      expect(opts.onReady).toHaveBeenCalledWith(ID.toHexString());
      expect(handle.linkFrozen(), 'unfrozen').toBe(false);
      expect(handle.live(), 'live').toBeDefined();
      expect(lpw4Mismatches(opts)).toEqual([]);
      expect(b.disconnect).not.toHaveBeenCalled();
      expect(
        b.subs.filter((sub) => Array.isArray(sub.query)),
        'one base set',
      ).toHaveLength(1);
    });
  }

  // --------------------------------------------------------------------------- stage order
  for (const { label, answer } of [
    {
      label: 'a refusing module_info row',
      answer: (b: BuildRec) => {
        b.moduleInfo.rows = [{ id: 0, protocol: 5, minClientProtocol: 3 }];
        lpw4Apply(b);
      },
    },
    { label: 'a refused module_info subscription', answer: lpw4Fail },
  ]) {
    it(`never opens the content check on ${label}: no config subscribe and no config read [wr261204-h.1]`, async () => {
      // WRONG IMPL KILLED: the content gate opened with or regardless of the protocol gate; the
      // config cache read on a refused page.
      const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      try {
        const { opts, b } = await lpw4ColdAnswer(1, [LPW4_ADMITS_1], answer);
        expect(lpw4Mismatches(opts), 'precondition: the protocol gate refused').toHaveLength(1);
        expect(b.contentGate, 'no config subscribe').toEqual([]);
        expect(b.config.reads, 'the config cache never read').toBe(0);
      } finally {
        errors.mockRestore();
      }
    });
  }

  it('runs both checks again on a rebuild, and refuses the page when the rebuild meets other content [wr261204-h.1]', async () => {
    // WRONG IMPL KILLED: the content check run once per page (a reconnect after a content
    // upgrade plays on); the rebuild's base set opened before its content verdict.
    const opts = ccOpts(3);
    const handle = connect(opts);
    await settle();
    const b0 = npBuild(0);
    b0.config.rows = [ccRow(3)];
    b0.onConnect?.(conn0(b0), ID, 'anon-tok');
    ccGate(b0);
    b0.onApplied?.();
    expect(b0.joinGame, 'precondition: build 0 admitted and joined').toHaveBeenCalledTimes(1);
    b0.onDisconnect?.();
    await nextAttempt();
    const b1 = npBuild(1);
    b1.holdGate = true;
    b1.holdContentGate = true;
    b1.config.rows = [ccRow(4)];
    b1.onConnect?.(conn0(b1), ID, 'anon-tok');
    expect(
      b1.gate.map((sub) => sub.query),
      'the rebuild`s protocol gate',
    ).toEqual([MODULE_INFO_QUERY]);
    expect(b1.contentGate, 'no content gate before its protocol verdict').toEqual([]);
    lpw4Apply(b1);
    ccGate(b1);
    expect(b1.subs, 'no base set before its content verdict').toEqual([]);
    const before = lpw4Snapshot(opts, b1);
    ccApply(b1);
    await vi.advanceTimersByTimeAsync(5_000);
    ccExpectRefused(handle, opts, b1, 'update-game', 'the rebuild', before);
    expect(opts.onReconnect, 'the refused rebuild never reconnects').not.toHaveBeenCalled();
    await lpw4ExpectTerminal(handle, opts, b1, 'the refused rebuild');
  });

  // --------------------------------------------------------------------------- superseded builds
  it('ignores a mismatching content verdict on a superseded build: no side is said and the rebuild stays live [wr261204-h.1]', async () => {
    // WRONG IMPL KILLED: the content gate's callbacks not stale-guarded (a dead socket's verdict
    // refuses the page and closes the live connection).
    const opts = ccOpts(1);
    const handle = connect(opts);
    await settle();
    const b0 = npBuild(0);
    ccOpen(b0);
    ccGate(b0);
    b0.onDisconnect?.();
    await nextAttempt();
    const b1 = npBuild(1);
    b1.onConnect?.(conn0(b1), ID, 'anon-tok');
    b1.onApplied?.();
    expect(b1.joinGame, 'precondition: the rebuild joined').toHaveBeenCalledTimes(1);
    const subs = b1.subs.length;
    ccApply(b0, [ccRow(2)]);
    await settle();
    expect(lpw4Mismatches(opts), 'the superseded build says nothing').toEqual([]);
    expect(b0.subs, 'the superseded build opens nothing').toEqual([]);
    expect(b1.disconnect).not.toHaveBeenCalled();
    expect(b1.subs.length, 'the rebuild subscribes nothing more').toBe(subs);
    expect(handle.live(), 'the rebuild is live').toBeDefined();
    expect(handle.linkFrozen()).toBe(false);
  });

  it('ignores a matching content verdict on a superseded build: it opens no base set and calls no reducer there [wr261204-h.1]', async () => {
    // WRONG IMPL KILLED: a dead socket's admission opening a base set, joining and firing a
    // second onReady / onReconnect.
    const opts = ccOpts(1);
    const handle = connect(opts);
    await settle();
    const b0 = npBuild(0);
    ccOpen(b0);
    ccGate(b0);
    b0.onDisconnect?.();
    await nextAttempt();
    const b1 = npBuild(1);
    b1.onConnect?.(conn0(b1), ID, 'anon-tok');
    b1.onApplied?.();
    const ready = lpw4Calls(opts.onReady);
    const reconnects = lpw4Calls(opts.onReconnect);
    ccApply(b0, [ccRow(1)]);
    await settle();
    expect(b0.subs, 'the superseded build opens no base set').toEqual([]);
    expect(lpw4Reducers(b0), 'and calls no reducer').toBe(0);
    expect(lpw4Calls(opts.onReady)).toBe(ready);
    expect(lpw4Calls(opts.onReconnect)).toBe(reconnects);
    expect(b1.joinGame).toHaveBeenCalledTimes(1);
    expect(lpw4Mismatches(opts)).toEqual([]);
    expect(handle.linkFrozen()).toBe(false);
  });

  it('refuses once with the protocol side when the module_info row moves while the content check is pending, and the content verdict after it does nothing [wr261204-h.1]', async () => {
    // WRONG IMPL KILLED: the content verdict not checking the page's refusal (a base set opened,
    // or a second side said, on a refused page).
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const opts = ccOpts(1);
      const handle = connect(opts);
      await settle();
      const b = npBuild(0);
      ccOpen(b);
      ccGate(b);
      const before = lpw4Snapshot(opts, b);
      const refusing = { id: 0, protocol: 9, minClientProtocol: 9 };
      b.moduleInfo.rows = [refusing];
      lpw4FireRow(b, 'update', [LPW4_ADMITS_1, refusing]);
      await settle();
      ccExpectRefused(handle, opts, b, 'update-game', 'the protocol row moved', before);
      ccApply(b);
      await settle();
      ccExpectRefused(handle, opts, b, 'update-game', 'then a matching content verdict', before);
      ccFail(b);
      await settle();
      ccExpectRefused(handle, opts, b, 'update-game', 'then a content gate error', before);
      await lpw4ExpectTerminal(handle, opts, b, 'the refused page');
    } finally {
      errors.mockRestore();
    }
  });

  // --------------------------------------------------------------------------- re-judged
  it('refuses an admitted connection whose config row is updated above the client, saying update-game, with the scope stopped and the store reset [wr261204-h.2]', async () => {
    // WRONG IMPL KILLED: no config row handler (an admitted client keeps playing other content);
    // the callback's old row judged instead of the cache; the drop path's report and rebuild.
    const ctx = await lpw4Admitted();
    ctx.w.onScopeSettled.mockClear();
    const before = lpw4Snapshot(ctx.w.opts, ctx.b);
    ctx.b.config.rows = [ccRow(2)];
    ccFireRow(ctx.b, 'update', [ccRow(1), ccRow(2)]);
    await ccExpectAdmittedRefusal(ctx, 'update-game', 'the row updated to 2', before);
    await lpw4ExpectTerminal(ctx.handle, ctx.w.opts, ctx.b, 'the row updated to 2');
  });

  it('refuses an admitted connection whose config row is updated below the client, saying update-server [wr261204-h.2]', async () => {
    // WRONG IMPL KILLED: the re-judge comparing the wrong way; a re-judge that refuses only
    // toward one side.
    const ctx = await lpw4Admitted();
    ctx.w.onScopeSettled.mockClear();
    const before = lpw4Snapshot(ctx.w.opts, ctx.b);
    ctx.b.config.rows = [ccRow(0)];
    ccFireRow(ctx.b, 'update', [ccRow(1), ccRow(0)]);
    await ccExpectAdmittedRefusal(ctx, 'update-server', 'the row updated to 0', before);
  });

  it('refuses an admitted connection whose config row is deleted from the cache, saying update-server [wr261204-h.2]', async () => {
    // WRONG IMPL KILLED: no delete handler; the deleted row (the callback's argument, which
    // matches) judged instead of the empty cache.
    const ctx = await lpw4Admitted();
    ctx.w.onScopeSettled.mockClear();
    const before = lpw4Snapshot(ctx.w.opts, ctx.b);
    ctx.b.config.rows = [];
    ccFireRow(ctx.b, 'delete', [ccRow(1)]);
    await ccExpectAdmittedRefusal(ctx, 'update-server', 'the row deleted', before);
  });

  it('carries on when config row callbacks leave a cache that still matches the client [wr261204-h.2]', async () => {
    // WRONG IMPL KILLED: a re-judge that admits again (a second base set, a second onReady); any
    // row callback taken as a refusal; a delete callback taken as the row's absence though the
    // cache holds it.
    const ctx = await lpw4Admitted();
    const { handle, w, b } = ctx;
    const before = lpw4Snapshot(w.opts, b);
    ccFireRow(b, 'insert', [ccRow(1)]);
    ccFireRow(b, 'update', [ccRow(1), ccRow(1)]);
    // A delete and a re-insert of one transaction, observed once the cache is final.
    ccFireRow(b, 'delete', [ccRow(1)]);
    ccFireRow(b, 'insert', [ccRow(1)]);
    await settle();
    expect(lpw4Mismatches(w.opts)).toEqual([]);
    expect(b.disconnect).not.toHaveBeenCalled();
    expect(b.subs.length, 'no second base set, nothing else subscribed').toBe(before.subs);
    expect(
      b.subs.filter((sub) => Array.isArray(sub.query) && !wsIsScopeSet(sub.query)),
      'one base set',
    ).toHaveLength(1);
    expect(lpw4Calls(w.opts.onReady), 'onReady once').toBe(1);
    expect(w.opts.onReconnect).not.toHaveBeenCalled();
    expect(b.joinGame).toHaveBeenCalledTimes(1);
    expect(handle.live(), 'still live').toBeDefined();
    expect(handle.linkFrozen(), 'not frozen').toBe(false);
  });

  it('does not repeat a content refusal on later callbacks, and never admits the page again when the row returns to the client`s number [wr261204-h.2]', async () => {
    // WRONG IMPL KILLED: a re-judge that ignores the page's refusal (the side said again, the
    // socket closed again); a matching row re-admitting a refused page.
    const ctx = await lpw4Admitted();
    const { handle, w, b } = ctx;
    const before = lpw4Snapshot(w.opts, b);
    b.config.rows = [ccRow(2)];
    ccFireRow(b, 'update', [ccRow(1), ccRow(2)]);
    await settle();
    ccExpectRefused(handle, w.opts, b, 'update-game', 'the row updated to 2', before);
    b.config.rows = [ccRow(3)];
    ccFireRow(b, 'update', [ccRow(2), ccRow(3)]);
    b.config.rows = [];
    ccFireRow(b, 'delete', [ccRow(3)]);
    b.config.rows = [ccRow(0)];
    ccFireRow(b, 'insert', [ccRow(0)]);
    await settle();
    ccExpectRefused(handle, w.opts, b, 'update-game', 'then more mismatching rows', before);
    b.config.rows = [ccRow(1)];
    ccFireRow(b, 'insert', [ccRow(1)]);
    ccFireRow(b, 'update', [ccRow(0), ccRow(1)]);
    await settle();
    ccExpectRefused(handle, w.opts, b, 'update-game', 'then a matching row', before);
    await lpw4ExpectTerminal(handle, w.opts, b, 'the refused page');
  });

  it('ignores an error of the config set after admission: the connection stays live and no side is said [wr261204-h.2]', async () => {
    // WRONG IMPL KILLED: a late error of the content gate taken as a refusal of an admitted
    // client.
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const { handle, w, b } = await lpw4Admitted();
      const subs = b.subs.length;
      ccFail(b);
      await settle();
      expect(lpw4Mismatches(w.opts)).toEqual([]);
      expect(b.disconnect).not.toHaveBeenCalled();
      expect(handle.live(), 'still live').toBeDefined();
      expect(handle.linkFrozen(), 'not frozen').toBe(false);
      expect(b.subs.length).toBe(subs);
    } finally {
      errors.mockRestore();
    }
  });

  it('registers one config insert, update and delete handler, only once the content check admits [wr261204-h.2]', async () => {
    // WRONG IMPL KILLED: the row handlers registered before the verdict (a row change judged
    // ahead of the content gate); registered again on every re-judge.
    const opts = ccOpts(1);
    connect(opts);
    await settle();
    const b = npBuild(0);
    ccOpen(b);
    ccGate(b);
    const counts = () => [b.config.insert.length, b.config.update.length, b.config.delete.length];
    expect(counts(), 'no config row handler before the content verdict').toEqual([0, 0, 0]);
    ccApply(b);
    expect(counts(), 'one of each once admitted').toEqual([1, 1, 1]);
    ccFireRow(b, 'insert', [ccRow(1)]);
    await settle();
    expect(counts(), 'still one of each after a matching re-judge').toEqual([1, 1, 1]);
  });

  // --------------------------------------------------------------------------- every credential
  for (const { client, server, side } of [
    { client: 5, server: 4, side: 'update-server' as const },
    { client: 5, server: 6, side: 'update-game' as const },
  ]) {
    it(`refuses an account-credential build that meets content ${server} against the client's ${client}, saying ${side} once and building nothing after [wr261204-h.1]`, async () => {
      // WRONG IMPL KILLED: the content check skipped for a signed-in player (an account build
      // opens the base set as soon as the protocol gate admits).
      ccPrimeAccount();
      const opts = ccOpts(client);
      const handle = connect(opts);
      await settle();
      const b = npBuild(0);
      expect(b.token, 'precondition: an account build').toBe('acct-jwt');
      ccOpenHeld(b, [ccRow(server)], 'acct-jwt');
      const before = lpw4Snapshot(opts, b);
      ccApply(b);
      await vi.advanceTimersByTimeAsync(5_000);
      ccExpectRefused(handle, opts, b, side, `account build, server ${server}`, before);
      await lpw4ExpectTerminal(handle, opts, b, `account build, server ${server}`);
      expect(H.builds, 'the one build').toHaveLength(1);
    });
  }

  it('refuses a forced-anonymous build that meets other content, saying update-game once and building nothing after [wr261204-h.1]', async () => {
    // WRONG IMPL KILLED: the content check skipped after continueAnonymously() (a forced
    // anonymous build opens the base set as soon as the protocol gate admits).
    writeAuthKind(globalThis, URI, DB, 'account');
    H.renew = () => Promise.resolve({ kind: 'no-session' });
    const opts = ccOpts(1);
    const handle = connect(opts);
    await settle();
    expect(handle.sessionState(), 'precondition: session expired').toBe('expired');
    expect(H.builds, 'precondition: parked without building').toHaveLength(0);
    handle.continueAnonymously();
    await settle();
    const b = npBuild(0);
    expect(b.token, 'precondition: no account credential').not.toBe('acct-jwt');
    ccOpenHeld(b, [ccRow(2)], 'anon-tok');
    const before = lpw4Snapshot(opts, b);
    ccApply(b);
    await vi.advanceTimersByTimeAsync(5_000);
    ccExpectRefused(handle, opts, b, 'update-game', 'the forced-anonymous build', before);
    await lpw4ExpectTerminal(handle, opts, b, 'the forced-anonymous build');
    expect(H.builds, 'the one build').toHaveLength(1);
  });

  it('runs the content check on the third build of a page: config alone after its protocol verdict, and other content there refused with update-server [wr261204-h.1]', async () => {
    // WRONG IMPL KILLED: the content check skipped once the page has had a session over a few
    // builds (from the third build on, the base set opens as soon as the protocol gate admits).
    const opts = ccOpts(1);
    const handle = connect(opts);
    await settle();
    await ccAdmitAndDrop(opts, handle, 0);
    await ccAdmitAndDrop(opts, handle, 1);
    const b2 = npBuild(2);
    ccOpenHeld(b2, [ccRow(0)], 'anon-tok');
    const before = lpw4Snapshot(opts, b2);
    ccApply(b2);
    await vi.advanceTimersByTimeAsync(5_000);
    ccExpectRefused(handle, opts, b2, 'update-server', 'the third build', before);
    await lpw4ExpectTerminal(handle, opts, b2, 'the third build');
    expect(H.builds, 'three builds in all').toHaveLength(3);
  });

  it('refuses an account-credential build admitted with matching content once its config row changes, saying update-game once [wr261204-h.2]', async () => {
    // WRONG IMPL KILLED: the content check skipped for a signed-in player (no config row handler,
    // so an account build keeps playing other content).
    ccPrimeAccount();
    const opts = ccOpts(1);
    const handle = connect(opts);
    await settle();
    const b = npBuild(0);
    expect(b.token, 'precondition: an account build').toBe('acct-jwt');
    ccAdmitFully(opts, handle, b, 'acct-jwt');
    const before = lpw4Snapshot(opts, b);
    b.config.rows = [ccRow(2)];
    ccFireRow(b, 'update', [ccRow(1), ccRow(2)]);
    await settle();
    ccExpectRefused(handle, opts, b, 'update-game', 'the account build', before);
    await lpw4ExpectTerminal(handle, opts, b, 'the account build');
  });

  it('refuses the third build of a page, admitted with matching content, once its config row changes, saying update-server once [wr261204-h.2]', async () => {
    // WRONG IMPL KILLED: the content check skipped from the third build on (no config row
    // handler, so that build keeps playing other content).
    const opts = ccOpts(1);
    const handle = connect(opts);
    await settle();
    await ccAdmitAndDrop(opts, handle, 0);
    await ccAdmitAndDrop(opts, handle, 1);
    const b2 = npBuild(2);
    ccAdmitFully(opts, handle, b2, 'anon-tok');
    const before = lpw4Snapshot(opts, b2);
    b2.config.rows = [ccRow(0)];
    ccFireRow(b2, 'update', [ccRow(1), ccRow(0)]);
    await settle();
    ccExpectRefused(handle, opts, b2, 'update-server', 'the third build', before);
    await lpw4ExpectTerminal(handle, opts, b2, 'the third build');
    expect(H.builds, 'three builds in all').toHaveLength(3);
  });
});

// =============================================================================================
// The guest claim completes when the own `my_account` row lands AFTER the first applied snapshot.
// The SDK's order on a snapshot: the cache holds its rows, the base set's onApplied runs, THEN the
// snapshot's row callbacks run. Each test models that order: a row "inside the snapshot" is in the
// build's cache before onApplied and its onInsert is dispatched after it; a late row arrives with
// its onInsert after onApplied and joins the cache then.
// =============================================================================================

const WC_OTHER_IDENTITY = { toHexString: () => 'ab'.repeat(32) };

function wcRow(identity: { toHexString(): string } = ID) {
  return {
    identity,
    authIssuer: 'https://auth.example/',
    createdAtMs: 1n,
    lastLoginAtMs: 2n,
    status: { tag: 'Active' },
    deletionRequestedAtMs: undefined,
    claimedFrom: undefined,
    claimedAtMs: undefined,
    terminalAtMs: undefined,
  };
}

/** Run build `buildIdx`'s `my_account` handler for one row event, as the SDK would. */
function wcFire(event: 'insert' | 'update', row: ReturnType<typeof wcRow>, buildIdx = 0): void {
  const cb = H.rowEvents.my_account?.[event][buildIdx];
  if (cb === undefined) throw new Error(`no my_account.${event} handler for build ${buildIdx}`);
  if (event === 'insert') cb({}, row);
  else cb({}, row, row);
}

interface Deferred {
  readonly promise: Promise<void>;
  resolve(): void;
  reject(err: Error): void;
}
function wcDeferred(): Deferred {
  let resolve!: () => void;
  let reject!: (err: Error) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('connect(): the guest claim completes on the own my_account row', {
  sequential: true,
}, () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    H.builds = [];
    H.renew = null;
    H.renewCalls = 0;
    H.startGuestClaimImpl = null;
    H.viewRows = {};
    H.rowCbs = {};
    H.rowEvents = {};
    H.builderThrows = false;
    H.beginSignIn = vi.fn(() => Promise.resolve({ kind: 'transient-error' }));
    H.oidcClients = 0;
    H.realOidc = false;
    sessionStorage.clear();
    localStorage.clear();
  });
  afterEach(() => {
    window.dispatchEvent(new Event('pagehide'));
    vi.useRealTimers();
  });

  /** An account build of a tab holding a claim code, built and not yet connected. */
  async function wcBuilt(opts = makeOpts()) {
    claimCode.mint(globalThis, URI, DB);
    writeAuthKind(globalThis, URI, DB, 'account');
    H.renew = () => Promise.resolve({ kind: 'ok', token: 'acct-jwt' });
    const handle = connect(opts);
    await settle();
    const code = claimCode.read(globalThis, URI, DB) as string;
    return { opts, code, b: H.builds[0], handle };
  }

  /** Connect build `b` and apply its first snapshot over `rows` (its my_account cache). */
  async function wcApplied(b: BuildRec, rows: unknown[]) {
    b.viewRows = { my_account: rows };
    b.onConnect?.(conn0(b), ID, 'acct-jwt');
    b.onApplied?.();
    await settle();
  }

  it('a row landing after the first snapshot sends complete_guest_claim once, however many updates follow [wr261127-c.1]', async () => {
    // WRONG IMPL KILLED: nothing ever re-fires after the awaiting branch (no send at all); a latch
    // never set (one send per later insert/update); a send gated on a store write that the
    // row's own ingest has not made yet.
    const { opts, code, b } = await wcBuilt();
    await wcApplied(b, []);
    expect(opts.onClaimAwaitingAccount).toHaveBeenCalledTimes(1);
    expect(b.completeGuestClaim).not.toHaveBeenCalled();

    const row = wcRow();
    b.viewRows = { my_account: [row] };
    wcFire('insert', row);
    await settle();
    expect(b.completeGuestClaim).toHaveBeenCalledTimes(1);
    expect(b.completeGuestClaim).toHaveBeenCalledWith({ code });

    wcFire('update', row);
    wcFire('insert', row);
    wcFire('update', row);
    wcFire('update', row);
    await settle();
    expect(b.completeGuestClaim).toHaveBeenCalledTimes(1);
    expect(opts.onClaimAwaitingAccount).toHaveBeenCalledTimes(1);
  });

  it('the late send raises no onClaimPending and keeps the join vetoed [wr261127-c.1]', async () => {
    // WRONG IMPL KILLED: the late path calls onClaimPending (a later reconnect would re-open the
    // claim prompt); the late path joins before the claim is answered.
    const { opts, b } = await wcBuilt();
    await wcApplied(b, []);
    const row = wcRow();
    b.viewRows = { my_account: [row] };
    wcFire('insert', row);
    await settle();
    expect(b.completeGuestClaim).toHaveBeenCalledTimes(1);
    expect(opts.onClaimPending).not.toHaveBeenCalled();
    expect(b.joinGame).not.toHaveBeenCalled();
  });

  it('a my_account row of another identity sends nothing, and does not spend the claim [wr261127-c.1]', async () => {
    // WRONG IMPL KILLED: any my_account row triggers the send; a foreign row flips the latch so
    // the own row that follows sends nothing.
    const { b, code } = await wcBuilt();
    await wcApplied(b, []);
    const foreign = wcRow(WC_OTHER_IDENTITY);
    b.viewRows = { my_account: [foreign] };
    wcFire('insert', foreign);
    wcFire('update', foreign);
    await settle();
    expect(b.completeGuestClaim).not.toHaveBeenCalled();

    const own = wcRow();
    b.viewRows = { my_account: [foreign, own] };
    wcFire('insert', own);
    await settle();
    expect(b.completeGuestClaim).toHaveBeenCalledTimes(1);
    expect(b.completeGuestClaim).toHaveBeenCalledWith({ code });
  });

  it('a late row after the code is cleared sends nothing [wr261127-c.1]', async () => {
    // WRONG IMPL KILLED: the late send reuses the code captured at the gate instead of the
    // stored code (a consumed claim is sent again).
    const { b } = await wcBuilt();
    await wcApplied(b, []);
    claimCode.clear(globalThis, URI, DB);
    const row = wcRow();
    b.viewRows = { my_account: [row] };
    wcFire('insert', row);
    await settle();
    expect(b.completeGuestClaim).not.toHaveBeenCalled();
  });

  it('the late send goes on the raw connection: the onSend logger never sees the code [wr261127-c.1]', async () => {
    // WRONG IMPL KILLED: the late send goes through the logging wrapper (a bearer secret
    // reaches the dev reducer-arg sink).
    const onSend = vi.fn();
    const { b, code, handle } = await wcBuilt({ ...makeOpts(), onSend } as unknown as ReturnType<
      typeof makeOpts
    >);
    await wcApplied(b, []);
    const row = wcRow();
    b.viewRows = { my_account: [row] };
    wcFire('insert', row);
    await settle();
    expect(b.completeGuestClaim).toHaveBeenCalledTimes(1);
    // The control: a reducer called through the live (wrapped) connection reaches the logger.
    const live = handle.live() as unknown as {
      reducers: { joinGame(args: { name: string }): unknown };
    };
    live.reducers.joinGame({ name: 'Tester' });
    const logged = JSON.stringify(onSend.mock.calls, (_k, v) =>
      typeof v === 'bigint' ? String(v) : v,
    );
    expect(logged, 'onSend is wired: the join is logged').toContain('Tester');
    expect(logged).not.toContain(code);
  });

  it('a late send that throws synchronously leaves the claim retryable: the next own-row update sends it once, and onClaimResult reports only the answered claim [wr261127-c.1]', async () => {
    // WRONG IMPL KILLED: the latch set before the call (the throw strands the claim for the whole
    // connection); a throw that escapes the row callback; a result raised for the failed send.
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const { opts, code, b } = await wcBuilt();
      let calls = 0;
      b.completeGuestClaim.mockImplementation(() => {
        calls += 1;
        if (calls === 1) throw new Error('send failed');
        return Promise.resolve();
      });
      await wcApplied(b, []);
      const row = wcRow();
      b.viewRows = { my_account: [row] };
      wcFire('insert', row);
      await settle();
      expect(b.completeGuestClaim).toHaveBeenCalledTimes(1);
      expect(opts.onClaimResult).not.toHaveBeenCalled();

      wcFire('update', row);
      await settle();
      expect(b.completeGuestClaim).toHaveBeenCalledTimes(2);
      expect(b.completeGuestClaim).toHaveBeenLastCalledWith({ code });
      expect(opts.onClaimResult).toHaveBeenCalledTimes(1);
      expect(opts.onClaimResult).toHaveBeenCalledWith({ ok: true, message: '' });

      wcFire('update', row);
      await settle();
      expect(b.completeGuestClaim).toHaveBeenCalledTimes(2);
    } finally {
      errors.mockRestore();
    }
  });

  it('each connection has its own latch: a rebuilt connection sends once on its own late row [wr261127-c.1]', async () => {
    // WRONG IMPL KILLED: a module-level latch (the second connection never claims); a latch
    // that survives the rebuild; a superseded socket's late row sending on the dead build.
    const { opts, code, b } = await wcBuilt();
    await wcApplied(b, []);
    const row = wcRow();
    b.viewRows = { my_account: [row] };
    wcFire('insert', row);
    await settle();
    expect(b.completeGuestClaim).toHaveBeenCalledTimes(1);

    b.onDisconnect?.();
    await nextAttempt();
    expect(H.builds).toHaveLength(2);
    const b1 = H.builds[1];
    await wcApplied(b1, []);
    expect(opts.onClaimAwaitingAccount).toHaveBeenCalledTimes(2);
    expect(b1.completeGuestClaim).not.toHaveBeenCalled();

    b1.viewRows = { my_account: [row] };
    wcFire('insert', row, 1);
    wcFire('update', row, 1);
    await settle();
    expect(b1.completeGuestClaim).toHaveBeenCalledTimes(1);
    expect(b1.completeGuestClaim).toHaveBeenCalledWith({ code });

    wcFire('update', row, 0);
    await settle();
    expect(b.completeGuestClaim, 'the dead build sends nothing more').toHaveBeenCalledTimes(1);
    expect(b1.completeGuestClaim).toHaveBeenCalledTimes(1);
  });

  it('a row inside the first snapshot sends once from the gate, and later inserts and updates send nothing more [wr261127-c.2]', async () => {
    // WRONG IMPL KILLED: a gate that reads only the store (it sees no row yet, says awaiting,
    // and the send comes from the ingest); a latch not set by the gate (the ingest then
    // sends a second time); a send per later update.
    const { opts, code, b } = await wcBuilt();
    const row = wcRow();
    await wcApplied(b, [row]);
    expect(b.completeGuestClaim).toHaveBeenCalledTimes(1);
    expect(b.completeGuestClaim).toHaveBeenCalledWith({ code });
    expect(opts.onClaimPending).toHaveBeenCalledTimes(1);
    expect(opts.onClaimPending).toHaveBeenCalledWith(code);
    expect(opts.onClaimAwaitingAccount).not.toHaveBeenCalled();

    wcFire('insert', row);
    wcFire('update', row);
    wcFire('update', row);
    await settle();
    expect(b.completeGuestClaim).toHaveBeenCalledTimes(1);
    expect(opts.onClaimPending).toHaveBeenCalledTimes(1);
    expect(opts.onClaimAwaitingAccount).not.toHaveBeenCalled();
  });

  it('the claim sent from the gate goes on the raw connection: the onSend logger never sees the code', async () => {
    // WRONG IMPL KILLED: the gate hands the claim the logging wrapper the join goes through (a
    // bearer secret reaches the dev reducer-arg sink); a join sent beside the claim.
    const onSend = vi.fn();
    const { b, code, handle } = await wcBuilt({ ...makeOpts(), onSend } as unknown as ReturnType<
      typeof makeOpts
    >);
    await wcApplied(b, [wcRow()]);
    expect(b.completeGuestClaim).toHaveBeenCalledTimes(1);
    expect(b.completeGuestClaim).toHaveBeenCalledWith({ code });
    expect(b.joinGame).not.toHaveBeenCalled();
    // The control: a reducer called through the live (wrapped) connection reaches the logger.
    const live = handle.live() as unknown as {
      reducers: { joinGame(args: { name: string }): unknown };
    };
    live.reducers.joinGame({ name: 'Tester' });
    expect(onSend.mock.calls, 'onSend is wired: the join is logged').toContainEqual([
      'joinGame',
      [{ name: 'Tester' }],
    ]);
    expect(JSON.stringify(onSend.mock.calls)).not.toContain(code);
  });

  it('a snapshot row of another identity is no account of this player: the gate awaits [wr261127-c.2]', async () => {
    // WRONG IMPL KILLED: the gate takes any cached my_account row for the own one.
    const { opts, b } = await wcBuilt();
    await wcApplied(b, [wcRow(WC_OTHER_IDENTITY)]);
    expect(b.completeGuestClaim).not.toHaveBeenCalled();
    expect(opts.onClaimPending).not.toHaveBeenCalled();
    expect(opts.onClaimAwaitingAccount).toHaveBeenCalledTimes(1);
  });

  it('the late claim raises onClaimResult only once the reducer answers: ok on success [wr261127-c.3]', async () => {
    // WRONG IMPL KILLED: onClaimResult raised when the claim is sent (before the answer); a
    // success reported with a message; the result raised twice.
    const { opts, b } = await wcBuilt();
    const answer = wcDeferred();
    b.completeGuestClaim.mockImplementation(() => answer.promise);
    await wcApplied(b, []);
    const row = wcRow();
    b.viewRows = { my_account: [row] };
    wcFire('insert', row);
    await settle();
    expect(b.completeGuestClaim).toHaveBeenCalledTimes(1);
    expect(opts.onClaimResult).not.toHaveBeenCalled();

    wcFire('update', row);
    await settle();
    expect(opts.onClaimResult).not.toHaveBeenCalled();

    answer.resolve();
    await settle();
    expect(opts.onClaimResult).toHaveBeenCalledTimes(1);
    expect(opts.onClaimResult).toHaveBeenCalledWith({ ok: true, message: '' });
  });

  it('the late claim raises onClaimResult with the refusal text when the reducer rejects [wr261127-c.3]', async () => {
    // WRONG IMPL KILLED: a late rejection swallowed (the player waits forever); the refusal
    // text dropped; a refusal reported as ok.
    const { opts, b } = await wcBuilt();
    const answer = wcDeferred();
    b.completeGuestClaim.mockImplementation(() => answer.promise);
    await wcApplied(b, []);
    const row = wcRow();
    b.viewRows = { my_account: [row] };
    wcFire('insert', row);
    await settle();
    expect(opts.onClaimResult).not.toHaveBeenCalled();

    answer.reject(new Error('code unknown'));
    await settle();
    expect(opts.onClaimResult).toHaveBeenCalledTimes(1);
    expect(opts.onClaimResult).toHaveBeenCalledWith({ ok: false, message: 'code unknown' });
  });
});

// =============================================================================================
// The world account gate. Toward a local or private target the base set also holds the two world
// views, and each applied snapshot reads the own rows of them from the build's cache: a move row
// reports `moved`, an account row joins, and neither runs the first contact (a ticket from the
// injected source, then `check_account` on the connection, then the join). The ticket source is
// a hand-written fake; a procedure answer the order matters for is a promise the test settles.
// =============================================================================================

/** A ticket as the account service issues it: 43 characters of A-Z, a-z, 0-9, "-" and "_". */
const WG_TICKET = 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8S9t0U-_';
/** The world name the connection is given, and must hand the source. */
const WG_WORLD = 'spki:fp-1/mr-test';
/** An identity that is not this connection's. */
const WG_OTHER_ID = { toHexString: () => 'ab'.repeat(32) };

interface WgSource {
  readonly ticket: Mock<(world: string) => Promise<TicketOutcome>>;
  readonly signIn: Mock<() => Promise<boolean>>;
}

function wgDeferred<T>(): { readonly promise: Promise<T>; resolve(value: T): void } {
  let settleWith: (value: T) => void = () => undefined;
  const promise = new Promise<T>((r) => {
    settleWith = r;
  });
  return { promise, resolve: (value) => settleWith(value) };
}

/** Enough microtask turns for a ticket, a procedure answer and the join after it. */
async function wgFlush(): Promise<void> {
  for (let i = 0; i < 10; i += 1) await settle();
}

/** connect() options toward a `kind` target with a world source, sign-in off (as the page runs
 *  local and private targets), and recording callbacks. `order` lists the source's calls
 *  (`ticket`, `signIn`) and each gate event (`gate:<kind>`) as they happen. */
function wgOpts(kind: unknown, overrides: Record<string, unknown> = {}) {
  const order: string[] = [];
  const events: WorldGateEvent[] = [];
  const tickets: WgSource = {
    ticket: vi.fn((_world: string): Promise<TicketOutcome> => {
      order.push('ticket');
      return Promise.resolve({ kind: 'ticket', ticket: WG_TICKET });
    }),
    signIn: vi.fn((): Promise<boolean> => {
      order.push('signIn');
      return Promise.resolve(true);
    }),
  };
  const source: TicketSource = tickets;
  const opts = kindOpts(kind, {
    signIn: 'off',
    world: { name: WG_WORLD, tickets: source },
    onWorldGate: vi.fn((event: WorldGateEvent) => {
      order.push(`gate:${event.kind}`);
      events.push(event);
    }),
    onOwnershipRefused: vi.fn(),
    ...overrides,
  });
  return { opts, tickets, events, order };
}

/** An own (or `identity`'s) `my_world_account` row. */
const wgAccount = (identity: unknown = ID) => ({
  handle: 'tester',
  identity,
  entitled: true,
  checkedAtMs: 0n,
  isHost: false,
});
/** An own (or `identity`'s) `my_world_move` row. */
const wgMove = (movedAtMs: bigint, identity: unknown = ID) => ({ identity, movedAtMs });

interface WgRows {
  readonly account?: unknown[];
  readonly move?: unknown[];
}

/** Put `rows` in build `b`'s cache, then open it: onConnect and the base set's applied snapshot. */
function wgOpen(b: BuildRec, rows: WgRows = {}, token = 'anon-tok'): void {
  b.viewRows = { ...b.viewRows, myWorldAccount: rows.account ?? [], myWorldMove: rows.move ?? [] };
  b.onConnect?.(conn0(b), ID, token);
  b.onApplied?.();
}

/** connect(), then build 0 opened over `rows` (`prime` scripts it first), then flush. */
async function wgBoot(
  opts: ConnectionOptions,
  rows: WgRows = {},
  prime?: (b: BuildRec) => void,
  token = 'anon-tok',
): Promise<{ handle: ReturnType<typeof connect>; b: BuildRec }> {
  const handle = connect(opts);
  await settle();
  const b = H.builds[0];
  if (b === undefined) throw new Error('connect() built nothing');
  prime?.(b);
  wgOpen(b, rows, token);
  await wgFlush();
  return { handle, b };
}

/** Drop build `from`, let the rebuild fire, open it over `rows` (`prime` first), then flush. */
async function wgReconnect(
  from: number,
  rows: WgRows = {},
  prime?: (b: BuildRec) => void,
): Promise<BuildRec> {
  H.builds[from]?.onDisconnect?.();
  await nextAttempt();
  const b = H.builds[from + 1];
  if (b === undefined) throw new Error(`build ${from} was not rebuilt`);
  prime?.(b);
  wgOpen(b, rows);
  await wgFlush();
  return b;
}

/** Hand every `my_world_move` insert handler of `b` the row, as the SDK would. */
function wgFireMove(b: BuildRec, row: unknown): void {
  if (b.moveInserts.length === 0) throw new Error('no my_world_move insert handler was registered');
  for (const cb of [...b.moveInserts]) cb({}, row);
}

/** Every onError('join', …) report. */
const wgJoinErrors = (opts: ConnectionOptions): unknown[][] =>
  (opts.onError as unknown as Mock).mock.calls.filter(([where]) => where === 'join');

const wgRejectOwnership = (b: BuildRec): void => {
  b.joinGame.mockImplementation(() => Promise.reject(new Error('ownership required')));
};

/** An own `my_world_account` row that says whether the identity owns the game. */
const wgOwns = (entitled: boolean, checkedAtMs = 0n) => ({
  ...wgAccount(),
  entitled,
  checkedAtMs,
});
const NOT_ENTITLED: WorldGateEvent = { kind: 'not-entitled' };
const ENTITLED: WorldGateEvent = { kind: 'entitled' };

/** One row callback of a transaction: the view, the event and the row. */
type WgCall = readonly ['myWorldAccount' | 'myWorldMove', 'insert' | 'delete', unknown];

/** Fire build `b`'s handlers for `calls`, in that order. */
function wgFire(b: BuildRec, calls: readonly WgCall[]): void {
  for (const [view, event, row] of calls) {
    for (const cb of [...b.worldRows[view][event]]) cb({}, row);
  }
}

/** One transaction on build `b`: the cache holds `rows`, then `calls` fire, then the flush. */
async function wgBatch(b: BuildRec, rows: WgRows, calls: readonly WgCall[]): Promise<void> {
  b.viewRows = { ...b.viewRows, myWorldAccount: rows.account ?? [], myWorldMove: rows.move ?? [] };
  wgFire(b, calls);
  await wgFlush();
}

/** One transaction that replaces the own account row `from` with `to`. */
const wgTurn = (b: BuildRec, from: unknown, to: unknown): Promise<void> =>
  wgBatch(b, { account: [to] }, [
    ['myWorldAccount', 'delete', from],
    ['myWorldAccount', 'insert', to],
  ]);

/** A batch that touches neither world view. */
async function wgOtherBatch(): Promise<void> {
  for (const cb of H.rowEvents[OWNER_VIEWS[0]].insert) cb({}, {});
  await wgFlush();
}

const wgPutOwnPlayer = (opts: ConnectionOptions): void =>
  opts.store.upsertPlayer({
    identity: ID.toHexString(),
    entityId: 1n,
    name: 'tester',
    online: true,
    discriminator: 0,
    leadLevel: 0,
  });

/** Open `b` over `rows` as the SDK does: applied first, then the snapshot's row callbacks (the own
 *  player row among them with `ownPlayer`), all before the flush. */
async function wgSnapshot(
  opts: ConnectionOptions,
  b: BuildRec,
  rows: WgRows,
  ownPlayer: boolean,
): Promise<void> {
  wgOpen(b, rows);
  if (ownPlayer) wgPutOwnPlayer(opts);
  wgFire(b, [
    ...(rows.account ?? []).map((row): WgCall => ['myWorldAccount', 'insert', row]),
    ...(rows.move ?? []).map((row): WgCall => ['myWorldMove', 'insert', row]),
  ]);
  await wgFlush();
}

/** connect(), then build 0 opened by `wgSnapshot` (`prime` scripts it first). */
async function wgPlay(
  opts: ConnectionOptions,
  rows: WgRows,
  { ownPlayer = false, prime }: { ownPlayer?: boolean; prime?: (b: BuildRec) => void } = {},
): Promise<{ handle: ReturnType<typeof connect>; b: BuildRec }> {
  const handle = connect(opts);
  await settle();
  const b = H.builds[0];
  if (b === undefined) throw new Error('connect() built nothing');
  prime?.(b);
  await wgSnapshot(opts, b, rows, ownPlayer);
  return { handle, b };
}

/** Drop build `from`, let the rebuild fire and open it by `wgSnapshot`, with no own player row. */
async function wgReplay(opts: ConnectionOptions, from: number, rows: WgRows): Promise<BuildRec> {
  H.builds[from]?.onDisconnect?.();
  await nextAttempt();
  const b = H.builds[from + 1];
  if (b === undefined) throw new Error(`build ${from} was not rebuilt`);
  await wgSnapshot(opts, b, rows, false);
  return b;
}

describe('connect(): the world account gate', { sequential: true }, () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    H.builds = [];
    H.renew = null;
    H.renewCalls = 0;
    H.startGuestClaimImpl = null;
    H.viewRows = {};
    H.rowCbs = {};
    H.rowEvents = {};
    H.builderThrows = false;
    H.beginSignIn = vi.fn(() => Promise.resolve({ kind: 'transient-error' }));
    H.oidcClients = 0;
    H.realOidc = false;
    sessionStorage.clear();
    localStorage.clear();
    window.history.replaceState(null, '', '/');
  });
  afterEach(() => {
    window.dispatchEvent(new Event('pagehide')); // tear the connection down: no stray rebuilds
    vi.useRealTimers();
    sessionStorage.clear();
    localStorage.clear();
  });

  // --- the base batch -------------------------------------------------------------------------

  for (const kind of ['local', 'private'] as const) {
    it(`the base batch toward a ${kind} target holds my_world_account and my_world_move once each [lpw-24.2]`, async () => {
      const { opts } = wgOpts(kind);
      const { b } = await wgBoot(opts, { account: [wgAccount()] });
      const queries = b.queries ?? [];
      expect(queries.filter((q) => q === 'SELECT * FROM my_world_account')).toHaveLength(1);
      expect(queries.filter((q) => q === 'SELECT * FROM my_world_move')).toHaveLength(1);
      expect(queries).toEqual([
        ...baseBatchQueries(ID.toHexString()),
        'SELECT * FROM my_world_account',
        'SELECT * FROM my_world_move',
      ]);
    });
  }

  for (const kind of ['official', 'test'] as const) {
    it(`the base batch toward a ${kind} target holds neither world view [lpw-24.8]`, async () => {
      const { opts } = wgOpts(kind);
      const { b } = await wgBoot(opts);
      const queries = b.queries ?? [];
      expect(queries.filter((q) => q.includes('my_world_'))).toEqual([]);
      expect(queries).toEqual(baseBatchQueries(ID.toHexString()));
    });
  }

  // --- first contact --------------------------------------------------------------------------

  it('an unknown identity asks the source for a ticket for the world, calls check_account with it once the ticket resolved, and joins only after the procedure answered ok, reporting entitled first [lpw-24.1]', async () => {
    const { opts, tickets, events, order } = wgOpts('local');
    const ticket = wgDeferred<TicketOutcome>();
    tickets.ticket.mockImplementation(() => {
      order.push('ticket');
      return ticket.promise;
    });
    const answer = wgDeferred<unknown>();
    const { b } = await wgBoot(opts, {}, (b0) => {
      b0.checkAccount.mockImplementation(() => {
        order.push('check');
        return answer.promise;
      });
      b0.joinGame.mockImplementation(() => {
        order.push('join');
        return Promise.resolve();
      });
    });
    expect(tickets.ticket.mock.calls, 'one ticket, for the world name').toEqual([[WG_WORLD]]);
    expect(b.checkAccount, 'no procedure before the ticket').not.toHaveBeenCalled();
    expect(b.joinGame, 'no join before the ticket').not.toHaveBeenCalled();

    ticket.resolve({ kind: 'ticket', ticket: WG_TICKET });
    await wgFlush();
    expect(b.checkAccount.mock.calls, 'the procedure, with the ticket').toEqual([
      [{ ticket: WG_TICKET }],
    ]);
    expect(b.joinGame, 'no join while the procedure is pending').toHaveBeenCalledTimes(0);
    expect(events, 'no event while the procedure is pending').toEqual([]);

    answer.resolve({ ok: true });
    await wgFlush();
    expect(events).toEqual([{ kind: 'entitled' }]);
    expect(b.joinGame.mock.calls).toEqual([[{ name: '' }]]);
    expect(order).toEqual(['ticket', 'check', 'gate:entitled', 'join']);
    expect(tickets.signIn, 'the automatic path never signs in').not.toHaveBeenCalled();
  });

  it('with the dev send logger set, the first contact logs the join and no logged send carries the ticket [lpw-24.1]', async () => {
    const onSend = vi.fn();
    const { opts } = wgOpts('local', { onSend });
    const { b } = await wgBoot(opts);
    expect(b.checkAccount.mock.calls).toEqual([[{ ticket: WG_TICKET }]]);
    expect(b.joinGame).toHaveBeenCalledTimes(1);
    expect(
      onSend.mock.calls.map(([reducer]) => reducer),
      'liveness: the sink logs the join',
    ).toContain('joinGame');
    expect(JSON.stringify(onSend.mock.calls)).not.toContain(WG_TICKET);
  });

  it('the first contact writes the ticket to neither storage area [lpw-24.6]', async () => {
    const { opts } = wgOpts('local');
    const { b } = await wgBoot(opts);
    expect(b.checkAccount, 'precondition: the ticket was used').toHaveBeenCalledTimes(1);
    const everything = [
      ...Object.entries(entriesOf(sessionStorage)),
      ...Object.entries(entriesOf(localStorage)),
    ];
    expect(
      everything.filter(([k, v]) => k.includes(WG_TICKET) || (v ?? '').includes(WG_TICKET)),
    ).toEqual([]);
  });

  // --- a known identity -----------------------------------------------------------------------

  it('a known identity (an own my_world_account row) joins at the applied snapshot and asks the source nothing [lpw-24.2]', async () => {
    const { opts, tickets } = wgOpts('local');
    const { b } = await wgBoot(opts, { account: [wgAccount()] });
    expect(b.joinGame.mock.calls).toEqual([[{ name: '' }]]);
    expect(tickets.ticket).not.toHaveBeenCalled();
    expect(tickets.signIn).not.toHaveBeenCalled();
    expect(b.checkAccount).not.toHaveBeenCalled();
    expect(opts.onWorldGate).not.toHaveBeenCalled();
  });

  it('a my_world_account row of another identity counts as unknown: the first contact runs [lpw-24.2]', async () => {
    const { opts, tickets } = wgOpts('private');
    const answer = wgDeferred<unknown>();
    const { b } = await wgBoot(opts, { account: [wgAccount(WG_OTHER_ID)] }, (b0) => {
      b0.checkAccount.mockImplementation(() => answer.promise);
    });
    expect(tickets.ticket.mock.calls).toEqual([[WG_WORLD]]);
    expect(b.checkAccount.mock.calls).toEqual([[{ ticket: WG_TICKET }]]);
    expect(b.joinGame, 'no join before the answer').not.toHaveBeenCalled();
  });

  // --- first-contact outcomes that do not join ------------------------------------------------

  it('a source that cannot reach the account service reports unreachable, calls no procedure and does not join [lpw-24.3]', async () => {
    const { opts, tickets, events } = wgOpts('local');
    tickets.ticket.mockResolvedValue({ kind: 'unreachable' });
    const { b } = await wgBoot(opts);
    expect(events).toEqual([{ kind: 'unreachable' }]);
    expect(b.checkAccount).not.toHaveBeenCalled();
    expect(b.joinGame).not.toHaveBeenCalled();
  });

  it('check_account answering "the account service gave no answer" reports unreachable and does not join [lpw-24.3]', async () => {
    const { opts, events } = wgOpts('local');
    const { b } = await wgBoot(opts, {}, (b0) => {
      b0.checkAccount.mockResolvedValue({ err: 'the account service gave no answer' });
    });
    expect(b.checkAccount).toHaveBeenCalledTimes(1);
    expect(events).toEqual([{ kind: 'unreachable' }]);
    expect(b.joinGame).not.toHaveBeenCalled();
  });

  it('check_account answering ok: false reports not-entitled and does not join [lpw-24.4]', async () => {
    const { opts, events } = wgOpts('local');
    const { b } = await wgBoot(opts, {}, (b0) => {
      b0.checkAccount.mockResolvedValue({ ok: false });
    });
    expect(events).toEqual([{ kind: 'not-entitled' }]);
    expect(b.joinGame).not.toHaveBeenCalled();
  });

  it('check_account answering another error reports refused with its text and does not join [lpw-24.3]', async () => {
    const reason = 'too many account checks this minute; try again shortly';
    const { opts, events } = wgOpts('local');
    const { b } = await wgBoot(opts, {}, (b0) => {
      b0.checkAccount.mockResolvedValue({ err: reason });
    });
    expect(events).toEqual([{ kind: 'refused', reason }]);
    expect(b.joinGame).not.toHaveBeenCalled();
  });

  it('a source that needs a sign-in reports sign-in-needed, does not start the sign-in on the automatic path, calls no procedure and does not join [lpw-24.1]', async () => {
    const { opts, tickets, events } = wgOpts('local');
    tickets.ticket.mockResolvedValue({ kind: 'sign-in-needed' });
    const { b } = await wgBoot(opts);
    expect(events).toEqual([{ kind: 'sign-in-needed' }]);
    expect(tickets.signIn).not.toHaveBeenCalled();
    expect(b.checkAccount).not.toHaveBeenCalled();
    expect(b.joinGame).not.toHaveBeenCalled();
  });

  it('check_account answering "this server checks no account" joins and reports nothing [lpw-24.2]', async () => {
    const { opts } = wgOpts('local');
    const { b } = await wgBoot(opts, {}, (b0) => {
      b0.checkAccount.mockResolvedValue({ err: 'this server checks no account' });
    });
    expect(b.checkAccount).toHaveBeenCalledTimes(1);
    expect(b.joinGame.mock.calls).toEqual([[{ name: '' }]]);
    expect(opts.onWorldGate).not.toHaveBeenCalled();
  });

  // --- a join refused for ownership -----------------------------------------------------------

  it('a join refused with "ownership required" for a known identity with a world source reports not-entitled, never onOwnershipRefused, and the next snapshot joins again [lpw-24.4]', async () => {
    const { opts, tickets, events } = wgOpts('local');
    const { b } = await wgBoot(opts, { account: [wgAccount()] }, wgRejectOwnership);
    expect(b.joinGame).toHaveBeenCalledTimes(1);
    expect(events).toEqual([{ kind: 'not-entitled' }]);
    expect(opts.onOwnershipRefused).not.toHaveBeenCalled();
    expect(wgJoinErrors(opts), 'not an onError report').toEqual([]);
    const b1 = await wgReconnect(0, { account: [wgAccount()] });
    expect(b1.joinGame, 'nothing latched: the rebuilt snapshot joins').toHaveBeenCalledTimes(1);
    expect(tickets.ticket).not.toHaveBeenCalled();
  });

  it('a join refused with "ownership required" for an unknown identity with no world source reports unreachable, never onOwnershipRefused [lpw-24.3]', async () => {
    const { opts, events } = wgOpts('local', { world: undefined });
    const { b } = await wgBoot(opts, {}, wgRejectOwnership);
    expect(b.joinGame, 'no source: the join goes out').toHaveBeenCalledTimes(1);
    expect(events).toEqual([{ kind: 'unreachable' }]);
    expect(opts.onOwnershipRefused).not.toHaveBeenCalled();
    expect(wgJoinErrors(opts)).toEqual([]);
  });

  it('a join refused with "ownership required" for a known identity with no world source goes to onOwnershipRefused and reports no gate event [lpw-24.4]', async () => {
    const { opts } = wgOpts('local', { world: undefined });
    await wgBoot(opts, { account: [wgAccount()] }, wgRejectOwnership);
    expect(opts.onOwnershipRefused).toHaveBeenCalledTimes(1);
    expect(opts.onWorldGate).not.toHaveBeenCalled();
  });

  it('a join refused with "ownership required" toward an official target with a world source goes to onOwnershipRefused and reports no gate event [lpw-24.8]', async () => {
    const { opts, tickets } = wgOpts('official');
    await wgBoot(opts, {}, wgRejectOwnership);
    expect(opts.onOwnershipRefused).toHaveBeenCalledTimes(1);
    expect(opts.onWorldGate).not.toHaveBeenCalled();
    expect(tickets.ticket).not.toHaveBeenCalled();
  });

  it('after a join refused with "ownership required" for a known identity with no world source, the rebuilt snapshot joins again [lpw-24.4]', async () => {
    const { opts } = wgOpts('local', { world: undefined, onAccountRequired: vi.fn() });
    await wgBoot(opts, { account: [wgAccount()] }, wgRejectOwnership);
    expect(opts.onOwnershipRefused, 'precondition: the refusal').toHaveBeenCalledTimes(1);
    const b1 = await wgReconnect(0, { account: [wgAccount()] });
    expect(b1.joinGame.mock.calls).toEqual([[{ name: '' }]]);
    expect(opts.onAccountRequired).not.toHaveBeenCalled();
    expect(opts.onOwnershipRefused).toHaveBeenCalledTimes(1);
  });

  it('after a join refused with "ownership required" for an unknown identity with no world source, the rebuilt snapshot joins again [lpw-24.3]', async () => {
    const { opts, events } = wgOpts('local', { world: undefined, onAccountRequired: vi.fn() });
    await wgBoot(opts, {}, wgRejectOwnership);
    expect(events, 'precondition: the refusal').toEqual([{ kind: 'unreachable' }]);
    const b1 = await wgReconnect(0);
    expect(b1.joinGame.mock.calls).toEqual([[{ name: '' }]]);
    expect(opts.onAccountRequired).not.toHaveBeenCalled();
    expect(events).toEqual([{ kind: 'unreachable' }]);
  });

  it('after a join refused with "ownership required" toward an official target, the rebuilt snapshot sends no join and reports the account required [lpw-24.8]', async () => {
    const { opts } = wgOpts('official', { onAccountRequired: vi.fn() });
    await wgBoot(opts, {}, wgRejectOwnership);
    expect(opts.onOwnershipRefused, 'precondition: the refusal').toHaveBeenCalledTimes(1);
    const b1 = await wgReconnect(0);
    expect(b1.joinGame).not.toHaveBeenCalled();
    expect(opts.onAccountRequired).toHaveBeenCalledTimes(1);
  });

  // --- moved ----------------------------------------------------------------------------------

  it('an own my_world_move row in the snapshot reports moved once with its time, even when its insert callback follows, and neither joins nor asks for a ticket [lpw-24.5]', async () => {
    const { opts, tickets, events } = wgOpts('local');
    const move = wgMove(1_700_000_000_000n);
    const { b } = await wgBoot(opts, { account: [wgAccount()], move: [move] });
    wgFireMove(b, move);
    await wgFlush();
    expect(events).toEqual([{ kind: 'moved', movedAtMs: 1_700_000_000_000 }]);
    expect(b.joinGame).not.toHaveBeenCalled();
    expect(tickets.ticket).not.toHaveBeenCalled();
    expect(b.checkAccount).not.toHaveBeenCalled();
  });

  it('checkIn() after a move runs the first contact: a ticket, check_account, entitled, then one join [lpw-24.5]', async () => {
    const { opts, tickets, events, order } = wgOpts('local');
    const move = wgMove(1_700_000_000_000n);
    const { handle, b } = await wgBoot(opts, { account: [wgAccount()], move: [move] }, (b0) => {
      b0.joinGame.mockImplementation(() => {
        order.push('join');
        return Promise.resolve();
      });
    });
    handle.checkIn();
    await wgFlush();
    expect(tickets.ticket.mock.calls).toEqual([[WG_WORLD]]);
    expect(b.checkAccount.mock.calls).toEqual([[{ ticket: WG_TICKET }]]);
    expect(events).toEqual([{ kind: 'moved', movedAtMs: 1_700_000_000_000 }, { kind: 'entitled' }]);
    expect(b.joinGame.mock.calls).toEqual([[{ name: '' }]]);
    expect(order).toEqual(['gate:moved', 'ticket', 'gate:entitled', 'join']);
  });

  it('a my_world_move row inserted for the own identity on a joined connection reports moved with that row`s time [lpw-24.5]', async () => {
    const { opts, tickets, events } = wgOpts('local');
    const { b } = await wgBoot(opts, { account: [wgAccount()] });
    expect(b.joinGame, 'precondition: joined').toHaveBeenCalledTimes(1);
    expect(events, 'precondition: no event').toEqual([]);
    const move = wgMove(1_700_000_100_000n);
    b.viewRows = { ...b.viewRows, myWorldMove: [move] };
    wgFireMove(b, move);
    await wgFlush();
    expect(events).toEqual([{ kind: 'moved', movedAtMs: 1_700_000_100_000 }]);
    expect(tickets.ticket).not.toHaveBeenCalled();
  });

  it('a my_world_move row of another identity, cached or inserted, reports nothing and the own join goes out [lpw-24.5]', async () => {
    const { opts } = wgOpts('local');
    const other = wgMove(1_700_000_000_000n, WG_OTHER_ID);
    const { b } = await wgBoot(opts, { account: [wgAccount()], move: [other] });
    wgFireMove(b, other);
    await wgFlush();
    expect(opts.onWorldGate).not.toHaveBeenCalled();
    expect(b.joinGame).toHaveBeenCalledTimes(1);
  });

  it('an own my_world_move row inserted on a build a rebuild replaced reports nothing; the live build`s insert reports it [lpw-24.5]', async () => {
    const { opts, events } = wgOpts('local');
    const { b } = await wgBoot(opts, { account: [wgAccount()] });
    const b1 = await wgReconnect(0, { account: [wgAccount()] });
    expect(b1.joinGame, 'precondition: the rebuilt build joined').toHaveBeenCalledTimes(1);
    const move = wgMove(1_700_000_200_000n);
    wgFireMove(b, move);
    await wgFlush();
    expect(events, 'the replaced build reports nothing').toEqual([]);
    wgFireMove(b1, move);
    await wgFlush();
    expect(events).toEqual([{ kind: 'moved', movedAtMs: 1_700_000_200_000 }]);
  });

  // --- once per connect(), and checkIn() ------------------------------------------------------

  it('the automatic first contact runs once per connect(): after it reported unreachable, a rebuilt snapshot that still finds neither row reports unreachable again and asks nothing, until checkIn() [lpw-24.1]', async () => {
    const { opts, tickets, events } = wgOpts('local');
    tickets.ticket.mockResolvedValue({ kind: 'unreachable' });
    const { handle } = await wgBoot(opts);
    expect(events, 'precondition: the first contact ended').toEqual([{ kind: 'unreachable' }]);
    const b1 = await wgReconnect(0);
    expect(events).toEqual([{ kind: 'unreachable' }, { kind: 'unreachable' }]);
    expect(tickets.ticket, 'the rebuilt snapshot asks nothing').toHaveBeenCalledTimes(1);
    expect(b1.checkAccount).not.toHaveBeenCalled();
    expect(b1.joinGame).not.toHaveBeenCalled();
    handle.checkIn();
    await wgFlush();
    expect(tickets.ticket, 'checkIn() runs the first contact').toHaveBeenCalledTimes(2);
  });

  it('after the automatic first contact reported refused with a reason, a rebuilt snapshot that still finds neither row reports the same reason again and asks nothing, until checkIn() [lpw-24.1]', async () => {
    const reason = 'too many account checks this minute; try again shortly';
    const { opts, tickets, events } = wgOpts('local');
    const { handle } = await wgBoot(opts, {}, (b0) => {
      b0.checkAccount.mockResolvedValue({ err: reason });
    });
    expect(events, 'precondition: the first contact ended').toEqual([{ kind: 'refused', reason }]);
    const b1 = await wgReconnect(0);
    expect(events).toEqual([
      { kind: 'refused', reason },
      { kind: 'refused', reason },
    ]);
    expect(tickets.ticket, 'the rebuilt snapshot asks nothing').toHaveBeenCalledTimes(1);
    expect(b1.checkAccount).not.toHaveBeenCalled();
    expect(b1.joinGame).not.toHaveBeenCalled();
    handle.checkIn();
    await wgFlush();
    expect(tickets.ticket, 'checkIn() runs the first contact').toHaveBeenCalledTimes(2);
    expect(b1.checkAccount.mock.calls).toEqual([[{ ticket: WG_TICKET }]]);
  });

  it('after the automatic first contact ended entitled, a rebuilt snapshot that finds neither row reports sign-in-needed and asks nothing, until checkIn() [lpw-24.1]', async () => {
    const { opts, tickets, events } = wgOpts('local');
    const { handle, b } = await wgBoot(opts);
    expect(events, 'precondition: the first contact ended').toEqual([{ kind: 'entitled' }]);
    expect(b.joinGame, 'precondition: the entitled identity joined').toHaveBeenCalledTimes(1);
    const b1 = await wgReconnect(0);
    expect(events).toEqual([{ kind: 'entitled' }, { kind: 'sign-in-needed' }]);
    expect(tickets.ticket, 'the rebuilt snapshot asks nothing').toHaveBeenCalledTimes(1);
    expect(b1.checkAccount).not.toHaveBeenCalled();
    expect(b1.joinGame).not.toHaveBeenCalled();
    handle.checkIn();
    await wgFlush();
    expect(tickets.ticket, 'checkIn() runs the first contact').toHaveBeenCalledTimes(2);
  });

  it('after the automatic first contact reported unreachable and a checkIn() contact ended entitled, a rebuilt snapshot that finds neither row reports sign-in-needed, not unreachable, and asks nothing [lpw-24.1]', async () => {
    const { opts, tickets, events } = wgOpts('local');
    tickets.ticket.mockResolvedValueOnce({ kind: 'unreachable' });
    const { handle, b } = await wgBoot(opts);
    expect(events, 'precondition: the first contact ended').toEqual([{ kind: 'unreachable' }]);
    handle.checkIn();
    await wgFlush();
    expect(events, 'precondition: the checkIn() contact ended').toEqual([
      { kind: 'unreachable' },
      { kind: 'entitled' },
    ]);
    expect(b.checkAccount.mock.calls, 'precondition: one check').toEqual([[{ ticket: WG_TICKET }]]);
    expect(b.joinGame, 'precondition: the entitled identity joined').toHaveBeenCalledTimes(1);
    const b1 = await wgReconnect(0);
    expect(events.slice(2)).toEqual([{ kind: 'sign-in-needed' }]);
    expect(tickets.ticket, 'the rebuilt snapshot asks nothing').toHaveBeenCalledTimes(2);
    expect(b1.checkAccount).not.toHaveBeenCalled();
    expect(b1.joinGame).not.toHaveBeenCalled();
  });

  it('checkIn() answered sign-in-needed reports the event, then starts the sign-in once [lpw-24.5]', async () => {
    const { opts, tickets, events, order } = wgOpts('local');
    tickets.ticket.mockResolvedValue({ kind: 'sign-in-needed' });
    const { handle } = await wgBoot(opts);
    expect(
      tickets.signIn,
      'precondition: the automatic path signed nothing in',
    ).not.toHaveBeenCalled();
    handle.checkIn();
    await wgFlush();
    expect(events).toEqual([{ kind: 'sign-in-needed' }, { kind: 'sign-in-needed' }]);
    expect(tickets.signIn).toHaveBeenCalledTimes(1);
    expect(order).toEqual(['gate:sign-in-needed', 'gate:sign-in-needed', 'signIn']);
  });

  it('checkIn() answered sign-in-needed whose sign-in does not start reports sign-in-needed, then unreachable [lpw-24.3]', async () => {
    const { opts, tickets, events, order } = wgOpts('local');
    tickets.ticket.mockResolvedValue({ kind: 'sign-in-needed' });
    tickets.signIn.mockImplementation(() => {
      order.push('signIn');
      return Promise.resolve(false);
    });
    const { handle } = await wgBoot(opts);
    expect(events, 'precondition: the automatic contact').toEqual([{ kind: 'sign-in-needed' }]);
    handle.checkIn();
    await wgFlush();
    expect(events).toEqual([
      { kind: 'sign-in-needed' },
      { kind: 'sign-in-needed' },
      { kind: 'unreachable' },
    ]);
    expect(order).toEqual([
      'gate:sign-in-needed',
      'gate:sign-in-needed',
      'signIn',
      'gate:unreachable',
    ]);
  });

  it('a checkIn() while the sign-in a checkIn() started is pending asks the source nothing; once it settled, checkIn() asks again [lpw-24.5]', async () => {
    const { opts, tickets } = wgOpts('local');
    tickets.ticket.mockResolvedValue({ kind: 'sign-in-needed' });
    const signing = wgDeferred<boolean>();
    tickets.signIn.mockImplementation(() => signing.promise);
    const { handle } = await wgBoot(opts);
    handle.checkIn();
    await wgFlush();
    expect(tickets.signIn, 'precondition: the sign-in is pending').toHaveBeenCalledTimes(1);
    expect(tickets.ticket).toHaveBeenCalledTimes(2);
    handle.checkIn();
    await wgFlush();
    expect(tickets.ticket, 'the second checkIn() asks nothing').toHaveBeenCalledTimes(2);
    expect(tickets.signIn).toHaveBeenCalledTimes(1);
    signing.resolve(true);
    await wgFlush();
    handle.checkIn();
    await wgFlush();
    expect(tickets.ticket, 'settled: checkIn() asks again').toHaveBeenCalledTimes(3);
  });

  it('a sign-in started by checkIn() that resolves false after the link dropped reports nothing more [lpw-24.5]', async () => {
    const { opts, tickets, events } = wgOpts('local');
    tickets.ticket.mockResolvedValue({ kind: 'sign-in-needed' });
    const signing = wgDeferred<boolean>();
    tickets.signIn.mockImplementation(() => signing.promise);
    const { handle, b } = await wgBoot(opts);
    handle.checkIn();
    await wgFlush();
    expect(events, 'precondition: both contacts reported').toEqual([
      { kind: 'sign-in-needed' },
      { kind: 'sign-in-needed' },
    ]);
    b.onDisconnect?.();
    signing.resolve(false);
    await wgFlush();
    expect(events).toEqual([{ kind: 'sign-in-needed' }, { kind: 'sign-in-needed' }]);
  });

  it('a checkIn() while a checkIn() first contact is pending asks the source nothing; once it settled, checkIn() asks again [lpw-24.1]', async () => {
    const { opts, tickets } = wgOpts('local');
    tickets.ticket.mockResolvedValueOnce({ kind: 'unreachable' });
    const { handle } = await wgBoot(opts);
    expect(tickets.ticket, 'precondition: the automatic contact').toHaveBeenCalledTimes(1);
    const pending = wgDeferred<TicketOutcome>();
    tickets.ticket.mockImplementationOnce(() => pending.promise);
    handle.checkIn();
    await wgFlush();
    expect(tickets.ticket).toHaveBeenCalledTimes(2);
    handle.checkIn();
    await wgFlush();
    expect(tickets.ticket, 'the second checkIn() asks nothing').toHaveBeenCalledTimes(2);
    pending.resolve({ kind: 'unreachable' });
    await wgFlush();
    handle.checkIn();
    await wgFlush();
    expect(tickets.ticket, 'settled: checkIn() asks again').toHaveBeenCalledTimes(3);
  });

  it('a checkIn() while the automatic first contact is pending asks the source nothing [lpw-24.1]', async () => {
    const { opts, tickets } = wgOpts('local');
    const pending = wgDeferred<TicketOutcome>();
    tickets.ticket.mockImplementation(() => pending.promise);
    const { handle } = await wgBoot(opts);
    expect(tickets.ticket).toHaveBeenCalledTimes(1);
    handle.checkIn();
    await wgFlush();
    expect(tickets.ticket).toHaveBeenCalledTimes(1);
  });

  it('checkIn() with no world source calls no procedure, reports nothing and sends no join [lpw-24.1]', async () => {
    const { opts } = wgOpts('local', { world: undefined });
    const { handle, b } = await wgBoot(opts);
    expect(b.joinGame, 'precondition: no source, the join went out').toHaveBeenCalledTimes(1);
    expect(() => handle.checkIn()).not.toThrow();
    await wgFlush();
    expect(b.checkAccount).not.toHaveBeenCalled();
    expect(opts.onWorldGate).not.toHaveBeenCalled();
    expect(b.joinGame).toHaveBeenCalledTimes(1);
  });

  it('checkIn() on a frozen link asks the source nothing [lpw-24.1]', async () => {
    const { opts, tickets } = wgOpts('local');
    const { handle, b } = await wgBoot(opts, { account: [wgAccount()] });
    b.onDisconnect?.();
    expect(handle.linkFrozen(), 'precondition: the link is down').toBe(true);
    handle.checkIn();
    await wgFlush();
    expect(tickets.ticket).not.toHaveBeenCalled();
    expect(b.checkAccount).not.toHaveBeenCalled();
  });

  it('checkIn() toward an official target with a world source passed asks the source nothing [lpw-24.8]', async () => {
    const { opts, tickets, events } = wgOpts('official');
    const { handle, b } = await wgBoot(opts);
    handle.checkIn();
    await wgFlush();
    expect(tickets.ticket).not.toHaveBeenCalled();
    expect(tickets.signIn).not.toHaveBeenCalled();
    expect(b.checkAccount).not.toHaveBeenCalled();
    expect(events).toEqual([]);
  });

  it('a drop while a checkIn() ticket is pending: the ticket settling calls no procedure on the dead connection, reports nothing, joins nothing, and checkIn() works on the rebuilt connection [lpw-24.1]', async () => {
    const { opts, tickets, events } = wgOpts('local');
    tickets.ticket.mockResolvedValueOnce({ kind: 'unreachable' });
    const { handle, b } = await wgBoot(opts);
    const pending = wgDeferred<TicketOutcome>();
    tickets.ticket.mockImplementationOnce(() => pending.promise);
    handle.checkIn();
    await wgFlush();
    expect(tickets.ticket, 'precondition: the checkIn() ticket was asked').toHaveBeenCalledTimes(2);
    b.onDisconnect?.();
    pending.resolve({ kind: 'ticket', ticket: WG_TICKET });
    await wgFlush();
    expect(b.checkAccount, 'no procedure on the dead connection').not.toHaveBeenCalled();
    expect(events, 'nothing reported for the dead connection').toEqual([{ kind: 'unreachable' }]);
    expect(b.joinGame).not.toHaveBeenCalled();

    const b1 = await wgReconnect(0);
    handle.checkIn();
    await wgFlush();
    expect(b1.checkAccount.mock.calls).toEqual([[{ ticket: WG_TICKET }]]);
    expect(events.at(-1)).toEqual({ kind: 'entitled' });
    expect(b1.joinGame).toHaveBeenCalledTimes(1);
    expect(b.joinGame).not.toHaveBeenCalled();
  });

  it('a drop while check_account is pending: its answer reports nothing and joins nothing [lpw-24.1]', async () => {
    const { opts, events } = wgOpts('local');
    const answer = wgDeferred<unknown>();
    const { b } = await wgBoot(opts, {}, (b0) => {
      b0.checkAccount.mockImplementation(() => answer.promise);
    });
    expect(b.checkAccount, 'precondition: the procedure is pending').toHaveBeenCalledTimes(1);
    b.onDisconnect?.();
    answer.resolve({ ok: true });
    await wgFlush();
    expect(events).toEqual([]);
    expect(b.joinGame).not.toHaveBeenCalled();
  });

  for (const late of [{ ok: false }, { ok: true }] as const) {
    it(`a check_account answer ${JSON.stringify(late)} of a dropped build, settling after the rebuilt build applied a snapshot with the own account row and joined, reports nothing and joins nothing [lpw-24.1]`, async () => {
      const { opts } = wgOpts('local');
      const answer = wgDeferred<unknown>();
      const { b } = await wgBoot(opts, {}, (b0) => {
        b0.checkAccount.mockImplementation(() => answer.promise);
      });
      expect(b.checkAccount, 'precondition: the procedure is pending').toHaveBeenCalledTimes(1);
      const b1 = await wgReconnect(0, { account: [wgAccount()] });
      expect(b1.joinGame, 'precondition: the known identity joined').toHaveBeenCalledTimes(1);
      answer.resolve(late);
      await wgFlush();
      expect(opts.onWorldGate).not.toHaveBeenCalled();
      expect(b1.joinGame).toHaveBeenCalledTimes(1);
      expect(b.joinGame).not.toHaveBeenCalled();
    });
  }

  // --- the reconnect token --------------------------------------------------------------------

  for (const kind of ['local', 'private'] as const) {
    it(`in a browser toward a ${kind} target, connect() removes every mr.authToken.v1| entry from localStorage (this target's, another uri's, another db's) and no other entry, hands the first build no token, and keeps the build's token in sessionStorage only [rb-169 C2.1]`, async () => {
      const otherUriKey = tokenKey('ws://elsewhere.invalid', DB);
      const otherDbKey = tokenKey(URI, 'another-db');
      const kindKey = authKindStorageKey(URI, DB);
      localStorage.setItem(TOKEN_KEY, 'device-tok');
      localStorage.setItem(otherUriKey, 'other-uri-tok');
      localStorage.setItem(otherDbKey, 'other-db-tok');
      localStorage.setItem(kindKey, 'account');
      localStorage.setItem('unrelated', 'other-app');
      connect(kindOpts(kind));
      await settle();
      expect(handedTokens(), 'the first build carries no token').toEqual([undefined]);
      expect(entriesOf(localStorage), 'every token entry is gone before the first build').toEqual({
        [kindKey]: 'account',
        unrelated: 'other-app',
      });
      const b0 = H.builds[0];
      b0.onConnect?.(conn0(b0), ID, 'anon-tok');
      expect(sessionStorage.getItem(TOKEN_KEY)).toBe('anon-tok');
      expect(entriesOf(localStorage), 'the build`s token is not written to the device').toEqual({
        [kindKey]: 'account',
        unrelated: 'other-app',
      });
    });

    it(`in the desktop shell toward a ${kind} target, another world's device token stays in localStorage with its value after connect() and the first build [rb-169 C2.1]`, async () => {
      const otherUriKey = tokenKey('ws://elsewhere.invalid', DB);
      const otherDbKey = tokenKey(URI, 'another-db');
      localStorage.setItem(otherUriKey, 'other-uri-tok');
      localStorage.setItem(otherDbKey, 'other-db-tok');
      connect(kindOpts(kind, { desktop: true }));
      await settle();
      expect(handedTokens(), 'precondition: one build, with no token of its own').toEqual([
        undefined,
      ]);
      const b0 = H.builds[0];
      b0.onConnect?.(conn0(b0), ID, 'anon-tok');
      expect(entriesOf(localStorage)).toEqual({
        [otherUriKey]: 'other-uri-tok',
        [otherDbKey]: 'other-db-tok',
        [TOKEN_KEY]: 'anon-tok',
      });
    });
  }

  it('in a browser toward a local target, connect() builds and joins anonymously when reading localStorage throws [rb-169 C2.1]', async () => {
    const blocked = throwOnLocalStorageAccess();
    try {
      const opts = kindOpts('local');
      expect(() => connect(opts)).not.toThrow();
      await settle();
      expect(handedTokens(), 'one anonymous build').toEqual([undefined]);
      const b0 = H.builds[0];
      b0.onConnect?.(conn0(b0), ID, 'anon-tok');
      b0.onApplied?.();
      expect(b0.joinGame).toHaveBeenCalledWith({ name: '' });
      expect(blocked.attempts.n, 'liveness: the sweep tried localStorage').toBeGreaterThan(0);
    } finally {
      blocked.restore();
    }
    expect(sessionStorage.getItem(TOKEN_KEY)).toBe('anon-tok');
  });

  it('in the desktop shell toward a local target, the localStorage token reaches the build and stays, and the known identity joins with no ticket request [lpw-24.7]', async () => {
    localStorage.setItem(TOKEN_KEY, 'device-tok');
    const { opts, tickets } = wgOpts('local', { desktop: true });
    const { b } = await wgBoot(opts, { account: [wgAccount()] }, undefined, 'device-tok');
    expect(handedTokens()).toEqual(['device-tok']);
    expect(localStorage.getItem(TOKEN_KEY)).toBe('device-tok');
    expect(b.joinGame).toHaveBeenCalledTimes(1);
    expect(tickets.ticket).not.toHaveBeenCalled();
  });

  it('toward an official target, a localStorage entry under the target`s key is left untouched [lpw-24.8]', async () => {
    localStorage.setItem(TOKEN_KEY, 'device-tok');
    const { opts } = wgOpts('official');
    await wgBoot(opts);
    expect(handedTokens()).toEqual([undefined]);
    expect(entriesOf(localStorage)).toEqual({ [TOKEN_KEY]: 'device-tok' });
  });

  // --- official and test ----------------------------------------------------------------------

  for (const kind of ['official', 'test'] as const) {
    it(`toward a ${kind} target with a world source passed, the source is never asked across a connect, a drop and a reconnect [lpw-24.8]`, async () => {
      const { opts, tickets } = wgOpts(kind);
      const { b } = await wgBoot(opts);
      expect(b.joinGame, 'joined as today').toHaveBeenCalledTimes(1);
      const b1 = await wgReconnect(0);
      expect(b1.joinGame, 'rejoined as today').toHaveBeenCalledTimes(1);
      expect(tickets.ticket).not.toHaveBeenCalled();
      expect(tickets.signIn).not.toHaveBeenCalled();
      expect(b.checkAccount).not.toHaveBeenCalled();
      expect(b1.checkAccount).not.toHaveBeenCalled();
      expect(opts.onWorldGate).not.toHaveBeenCalled();
    });
  }

  // --- a source whose own sign-in failed, and one that gets no ticket for this world -----------

  it('[rb-176.3] a source answering failed reports refused with an empty reason, calls no procedure, starts no sign-in and does not join', async () => {
    const { opts, tickets, events } = wgOpts('local', { desktop: true });
    tickets.ticket.mockResolvedValue({ kind: 'failed' });
    const { b } = await wgBoot(opts);
    expect(events).toEqual([{ kind: 'refused', reason: '' }]);
    expect(b.checkAccount).not.toHaveBeenCalled();
    expect(tickets.signIn).not.toHaveBeenCalled();
    expect(b.joinGame).not.toHaveBeenCalled();
  });

  for (const kind of ['local', 'private'] as const) {
    it(`[rb-176.3] toward a ${kind} target, a source answering none joins once with no gate raised and calls no procedure`, async () => {
      const { opts, tickets } = wgOpts(kind, { desktop: true });
      tickets.ticket.mockResolvedValue({ kind: 'none' });
      const { b } = await wgBoot(opts);
      expect(b.joinGame.mock.calls).toEqual([[{ name: '' }]]);
      expect(opts.onWorldGate).not.toHaveBeenCalled();
      expect(b.checkAccount).not.toHaveBeenCalled();
    });

    it(`[rb-176.3] toward a ${kind} target, after a source answered none, the snapshot of the rebuilt connection joins again with no gate raised`, async () => {
      const { opts, tickets, events } = wgOpts(kind, { desktop: true });
      tickets.ticket.mockResolvedValue({ kind: 'none' });
      await wgBoot(opts);
      const b1 = await wgReconnect(0);
      expect(b1.joinGame.mock.calls, 'the rebuilt snapshot joins').toEqual([[{ name: '' }]]);
      expect(events).toEqual([]);
      expect(b1.checkAccount).not.toHaveBeenCalled();
    });
  }

  it('[rb-176.3] after a world answered that it checks no account, the snapshot of the rebuilt connection joins again with no gate raised', async () => {
    const answersNoCheck = (b: BuildRec): void => {
      b.checkAccount.mockResolvedValue({ err: 'this server checks no account' });
    };
    const { opts, events } = wgOpts('local');
    const { b } = await wgBoot(opts, {}, answersNoCheck);
    expect(b.joinGame, 'precondition: the first snapshot joined').toHaveBeenCalledTimes(1);
    const b1 = await wgReconnect(0, {}, answersNoCheck);
    expect(events).toEqual([]);
    expect(b1.joinGame.mock.calls).toEqual([[{ name: '' }]]);
  });

  // The world answers `ok: false` to any ticket, so only the row with a ticket is not entitled.
  const wgNotEntitled = (b: BuildRec): void => {
    b.checkAccount.mockResolvedValue({ ok: false });
  };
  const LATER_GATES: ReadonlyArray<readonly [answer: TicketOutcome, gate: WorldGateEvent]> = [
    [{ kind: 'unreachable' }, { kind: 'unreachable' }],
    [{ kind: 'sign-in-needed' }, { kind: 'sign-in-needed' }],
    [{ kind: 'failed' }, { kind: 'refused', reason: '' }],
    [{ kind: 'ticket', ticket: WG_TICKET }, { kind: 'not-entitled' }],
  ];
  for (const [answer, gate] of LATER_GATES) {
    it(`[rb-176.3] after a source answered none and a checkIn() then raised ${gate.kind}, the snapshot of the rebuilt connection raises it again and sends no join`, async () => {
      const { opts, tickets, events } = wgOpts('local', { desktop: true });
      tickets.ticket.mockResolvedValueOnce({ kind: 'none' }).mockResolvedValue(answer);
      const { handle, b } = await wgBoot(opts, {}, wgNotEntitled);
      expect(b.joinGame, 'precondition: none joined').toHaveBeenCalledTimes(1);
      handle.checkIn();
      await wgFlush();
      expect(events, 'precondition: the checkIn() contact raised its gate').toEqual([gate]);
      const b1 = await wgReconnect(0, {}, wgNotEntitled);
      expect(b1.joinGame, 'no join after a failed check').not.toHaveBeenCalled();
      expect(events).toEqual([gate, gate]);
      expect(b.joinGame, 'one join in all').toHaveBeenCalledTimes(1);
    });
  }

  it('[rb-176.3] after a gate was raised and a checkIn() was then answered none, the snapshot of the rebuilt connection joins', async () => {
    const { opts, tickets, events } = wgOpts('local', { desktop: true });
    tickets.ticket
      .mockResolvedValueOnce({ kind: 'unreachable' })
      .mockResolvedValue({ kind: 'none' });
    const { handle, b } = await wgBoot(opts);
    expect(events, 'precondition: the gate').toEqual([{ kind: 'unreachable' }]);
    handle.checkIn();
    await wgFlush();
    expect(b.joinGame, 'precondition: none joined').toHaveBeenCalledTimes(1);
    const b1 = await wgReconnect(0);
    expect(b1.joinGame.mock.calls).toEqual([[{ name: '' }]]);
    expect(events).toEqual([{ kind: 'unreachable' }]);
  });

  it('[rb-176.3] a checkIn() contact that settles after its link dropped does not end the joins a none began', async () => {
    const { opts, tickets, events } = wgOpts('local', { desktop: true });
    const pending = wgDeferred<TicketOutcome>();
    tickets.ticket
      .mockResolvedValueOnce({ kind: 'none' })
      .mockImplementationOnce(() => pending.promise);
    const { handle } = await wgBoot(opts);
    handle.checkIn();
    await wgFlush();
    expect(tickets.ticket, 'precondition: the second ask is out').toHaveBeenCalledTimes(2);
    const b1 = await wgReconnect(0);
    expect(b1.joinGame, 'an unsettled contact changes nothing').toHaveBeenCalledTimes(1);
    pending.resolve({ kind: 'unreachable' });
    await wgFlush();
    const b2 = await wgReconnect(1);
    expect(b2.joinGame, 'nor does one that settled late').toHaveBeenCalledTimes(1);
    expect(events).toEqual([]);
  });

  // --- the desktop shell's source through connect() --------------------------------------------

  const SHELL_FAILURES: ReadonlyArray<readonly [answer: string, gate: WorldGateEvent]> = [
    ['steam-not-running', { kind: 'refused', reason: '' }],
    ['refused', { kind: 'refused', reason: '' }],
    ['unavailable', { kind: 'unreachable' }],
  ];
  for (const [answer, gate] of SHELL_FAILURES) {
    it(`[rb-176.3] a shell answering ${answer} raises the ${gate.kind} gate and sends no join; checkIn() asks the shell again, and its ticket is checked and joins`, async () => {
      const verb = vi
        .fn<(...args: unknown[]) => unknown>()
        .mockResolvedValueOnce({ kind: answer })
        .mockResolvedValue({ kind: 'ticket', ticket: WG_TICKET });
      const { opts, events } = wgOpts('private', {
        desktop: true,
        world: { name: '', tickets: createShellTicketSource(verb) },
      });
      const { handle, b } = await wgBoot(opts);
      expect(events).toEqual([gate]);
      expect(b.joinGame, 'no join behind the gate').not.toHaveBeenCalled();
      expect(b.checkAccount).not.toHaveBeenCalled();

      handle.checkIn();
      await wgFlush();
      expect(verb.mock.calls, 'two asks, neither with an argument').toEqual([[], []]);
      expect(b.checkAccount.mock.calls).toEqual([[{ ticket: WG_TICKET }]]);
      expect(events).toEqual([gate, { kind: 'entitled' }]);
      expect(b.joinGame.mock.calls).toEqual([[{ name: '' }]]);
    });
  }

  // --- the own account row followed while connected --------------------------------------------

  const MOVED_AT = 1_700_000_300_000n;
  const MOVED: WorldGateEvent = { kind: 'moved', movedAtMs: Number(MOVED_AT) };

  it.each([
    ['local', 'delete'],
    ['private', 'insert'],
  ] as const)('toward a %s target, the own account row turning to not owned while connected reports not-entitled once, the %s callback first rb-190.1', async (kind, first) => {
    const { opts, events } = wgOpts(kind);
    const { b } = await wgPlay(opts, { account: [wgOwns(true)] }, { ownPlayer: true });
    expect(events, 'precondition: an owned row raises nothing').toEqual([]);
    const gone: WgCall = ['myWorldAccount', 'delete', wgOwns(true)];
    const come: WgCall = ['myWorldAccount', 'insert', wgOwns(false, 1n)];
    await wgBatch(
      b,
      { account: [wgOwns(false, 1n)] },
      first === 'delete' ? [gone, come] : [come, gone],
    );
    expect(events).toEqual([NOT_ENTITLED]);
    expect(b.joinGame, 'no join beside the snapshot`s').toHaveBeenCalledTimes(1);
  });

  it.each([
    ['the own player row in the store and the join answered', true, undefined],
    ['the own player row in the store and the join refused', true, 'ownership required'],
    ['no own player row and the join refused', false, 'ownership required'],
  ] as const)('a snapshot whose own account row says not owned, with %s, reports not-entitled once rb-190.1', async (_name, ownPlayer, refusal) => {
    const { opts, events } = wgOpts('local');
    const { b } = await wgPlay(
      opts,
      { account: [wgOwns(false)] },
      {
        ownPlayer,
        prime: (b0) => {
          if (refusal !== undefined) wgRejectOwnership(b0);
        },
      },
    );
    await wgOtherBatch();
    expect(events).toEqual([NOT_ENTITLED]);
    expect(b.joinGame).toHaveBeenCalledTimes(1);
    expect(opts.onOwnershipRefused).not.toHaveBeenCalled();
    expect(wgJoinErrors(opts)).toEqual([]);
  });

  it('a join refused after a snapshot whose own account row says owned reports not-entitled once rb-190.1', async () => {
    const { opts, events } = wgOpts('local');
    await wgPlay(opts, { account: [wgOwns(true)] }, { prime: wgRejectOwnership });
    expect(events).toEqual([NOT_ENTITLED]);
  });

  it('later batches, and the row written again still not owned, report nothing more rb-190.1', async () => {
    const { opts, events } = wgOpts('local');
    const { b } = await wgPlay(opts, { account: [wgOwns(true)] }, { ownPlayer: true });
    await wgTurn(b, wgOwns(true), wgOwns(false, 1n));
    await wgOtherBatch();
    await wgTurn(b, wgOwns(false, 1n), wgOwns(false, 2n));
    await wgOtherBatch();
    expect(events).toEqual([NOT_ENTITLED]);
  });

  it('the own account row written again still owned reports nothing and sends no join rb-190.2', async () => {
    const { opts, events } = wgOpts('local');
    const { b } = await wgPlay(opts, { account: [wgOwns(true)] });
    await wgTurn(b, wgOwns(true), wgOwns(true, 1n));
    await wgOtherBatch();
    expect(events).toEqual([]);
    expect(b.joinGame, 'the snapshot`s join').toHaveBeenCalledTimes(1);
  });

  it.each([
    ['no own player row joins', false, ['gate:entitled', 'join']],
    ['the own player row sends no join', true, ['gate:entitled']],
  ] as const)('the own account row turning back to owned reports entitled, and with %s rb-190.2', async (_name, ownPlayer, want) => {
    const { opts, events, order } = wgOpts('local');
    const { b } = await wgPlay(
      opts,
      { account: [wgOwns(false)] },
      {
        ownPlayer,
        prime: (b0) => {
          b0.joinGame.mockImplementation(() => {
            order.push('join');
            return Promise.resolve();
          });
        },
      },
    );
    order.length = 0;
    await wgTurn(b, wgOwns(false), wgOwns(true, 1n));
    await wgOtherBatch();
    expect(events).toEqual([NOT_ENTITLED, ENTITLED]);
    expect(order).toEqual(want);
  });

  it('the own account row turning twice round reports each turn once rb-190.2', async () => {
    const { opts, events } = wgOpts('local');
    const { b } = await wgPlay(opts, { account: [wgOwns(true)] }, { ownPlayer: true });
    await wgTurn(b, wgOwns(true), wgOwns(false, 1n));
    await wgTurn(b, wgOwns(false, 1n), wgOwns(true, 2n));
    await wgTurn(b, wgOwns(true, 2n), wgOwns(false, 3n));
    await wgTurn(b, wgOwns(false, 3n), wgOwns(true, 4n));
    expect(events).toEqual([NOT_ENTITLED, ENTITLED, NOT_ENTITLED, ENTITLED]);
    expect(b.joinGame, 'the player is in the world throughout').toHaveBeenCalledTimes(1);
  });

  it.each([
    ['the account row`s delete first', false],
    ['the move row`s insert first', true],
  ] as const)('the own account row leaving as the move row arrives reports moved and no other gate, %s rb-190.3', async (_name, moveFirst) => {
    const { opts, events } = wgOpts('local');
    const { b } = await wgPlay(opts, { account: [wgOwns(true)] }, { ownPlayer: true });
    const gone: WgCall = ['myWorldAccount', 'delete', wgOwns(true)];
    const come: WgCall = ['myWorldMove', 'insert', wgMove(MOVED_AT)];
    await wgBatch(b, { move: [wgMove(MOVED_AT)] }, moveFirst ? [come, gone] : [gone, come]);
    await wgOtherBatch();
    expect(events).toEqual([MOVED]);
    expect(b.joinGame, 'the snapshot`s join').toHaveBeenCalledTimes(1);
  });

  it('a move row wins over an own account row that turns to not owned in the same batch rb-190.3', async () => {
    const { opts, events } = wgOpts('local');
    const { b } = await wgPlay(opts, { account: [wgOwns(true)] }, { ownPlayer: true });
    await wgBatch(b, { account: [wgOwns(false, 1n)], move: [wgMove(MOVED_AT)] }, [
      ['myWorldAccount', 'delete', wgOwns(true)],
      ['myWorldAccount', 'insert', wgOwns(false, 1n)],
      ['myWorldMove', 'insert', wgMove(MOVED_AT)],
    ]);
    await wgOtherBatch();
    expect(events).toEqual([MOVED]);
  });

  it.each([
    ['the move row`s delete first', false, false, 1],
    ['the account row`s insert first', true, false, 1],
    ['the own player row in the store', false, true, 0],
  ] as const)('the move row leaving as the account row comes back owned reports entitled and joins only a missing player, %s rb-190.3', async (_name, accountFirst, ownPlayer, joins) => {
    const { opts, events } = wgOpts('local');
    const { b } = await wgPlay(opts, { move: [wgMove(MOVED_AT)] }, { ownPlayer });
    expect(events, 'precondition: moved').toEqual([MOVED]);
    const gone: WgCall = ['myWorldMove', 'delete', wgMove(MOVED_AT)];
    const come: WgCall = ['myWorldAccount', 'insert', wgOwns(true, 1n)];
    await wgBatch(b, { account: [wgOwns(true, 1n)] }, accountFirst ? [come, gone] : [gone, come]);
    await wgOtherBatch();
    expect(events).toEqual([MOVED, ENTITLED]);
    expect(b.joinGame).toHaveBeenCalledTimes(joins);
  });

  it('a move row leaving with no account row back reports nothing rb-190.3', async () => {
    const { opts, events } = wgOpts('local');
    const { b } = await wgPlay(opts, { move: [wgMove(MOVED_AT)] });
    await wgBatch(b, {}, [['myWorldMove', 'delete', wgMove(MOVED_AT)]]);
    expect(events).toEqual([MOVED]);
    expect(b.joinGame).not.toHaveBeenCalled();
  });

  it('an owned account row leaving with no move row reports nothing rb-190.1', async () => {
    const { opts, events } = wgOpts('local');
    const { b } = await wgPlay(opts, { account: [wgOwns(true)] }, { ownPlayer: true });
    await wgBatch(b, {}, [['myWorldAccount', 'delete', wgOwns(true)]]);
    await wgOtherBatch();
    expect(events).toEqual([]);
  });

  it('a not-owned account row leaving with no move row reports nothing; the row coming back owned reports entitled rb-190.2', async () => {
    const { opts, events } = wgOpts('local');
    const { b } = await wgPlay(opts, { account: [wgOwns(false)] }, { ownPlayer: true });
    await wgBatch(b, {}, [['myWorldAccount', 'delete', wgOwns(false)]]);
    await wgOtherBatch();
    expect(events).toEqual([NOT_ENTITLED]);
    await wgBatch(b, { account: [wgOwns(true, 1n)] }, [
      ['myWorldAccount', 'insert', wgOwns(true, 1n)],
    ]);
    expect(events).toEqual([NOT_ENTITLED, ENTITLED]);
  });

  it('the account row coming back not owned after a move reports not-entitled again rb-190.3', async () => {
    const { opts, events } = wgOpts('local');
    const { b } = await wgPlay(opts, { account: [wgOwns(false)] }, { ownPlayer: true });
    await wgBatch(b, { move: [wgMove(MOVED_AT)] }, [
      ['myWorldAccount', 'delete', wgOwns(false)],
      ['myWorldMove', 'insert', wgMove(MOVED_AT)],
    ]);
    expect(events, 'precondition: moved').toEqual([NOT_ENTITLED, MOVED]);
    await wgBatch(b, { account: [wgOwns(false, 1n)] }, [
      ['myWorldMove', 'delete', wgMove(MOVED_AT)],
      ['myWorldAccount', 'insert', wgOwns(false, 1n)],
    ]);
    expect(events).toEqual([NOT_ENTITLED, MOVED, NOT_ENTITLED]);
  });

  // --- one view's callback alone: no other row changes in the batch ------------------------------

  it('a move row arriving alone over an owned account row has that row judged anew once the move is gone rb-190.3', async () => {
    const { opts, events } = wgOpts('local');
    const { b } = await wgPlay(opts, { account: [wgOwns(true)] }, { ownPlayer: true });
    await wgBatch(b, { account: [wgOwns(true)], move: [wgMove(MOVED_AT)] }, [
      ['myWorldMove', 'insert', wgMove(MOVED_AT)],
    ]);
    expect(events, 'precondition: moved').toEqual([MOVED]);
    await wgBatch(b, { account: [wgOwns(true)] }, [['myWorldMove', 'delete', wgMove(MOVED_AT)]]);
    // A flush of its own, so that only the arrival is under test.
    await wgOtherBatch();
    expect(events).toEqual([MOVED, ENTITLED]);
  });

  it('a move row leaving alone uncovers the owned account row: entitled and one join rb-190.3', async () => {
    const { opts, events } = wgOpts('local');
    const { b } = await wgPlay(opts, { account: [wgOwns(true)], move: [wgMove(MOVED_AT)] });
    expect(events, 'precondition: moved').toEqual([MOVED]);
    expect(b.joinGame, 'precondition: no join').not.toHaveBeenCalled();
    await wgBatch(b, { account: [wgOwns(true)] }, [['myWorldMove', 'delete', wgMove(MOVED_AT)]]);
    expect(events).toEqual([MOVED, ENTITLED]);
    expect(b.joinGame).toHaveBeenCalledTimes(1);
  });

  it('an owned account row that left alone and came back lowers the gate a failed check raised rb-190.2', async () => {
    const { opts, tickets, events } = wgOpts('local');
    tickets.ticket.mockResolvedValue({ kind: 'unreachable' });
    const { handle, b } = await wgPlay(opts, { account: [wgOwns(true)] }, { ownPlayer: true });
    handle.checkIn();
    await wgFlush();
    await wgBatch(b, {}, [['myWorldAccount', 'delete', wgOwns(true)]]);
    expect(events, 'the row leaving says nothing').toEqual([{ kind: 'unreachable' }]);
    await wgBatch(b, { account: [wgOwns(true, 1n)] }, [
      ['myWorldAccount', 'insert', wgOwns(true, 1n)],
    ]);
    expect(events).toEqual([{ kind: 'unreachable' }, ENTITLED]);
  });

  // --- the row beside an account check ----------------------------------------------------------

  it('a check that settles judges the row that turned under it with no further batch rb-190.2', async () => {
    const { opts, tickets, events } = wgOpts('local');
    const { handle, b } = await wgPlay(opts, { account: [wgOwns(false)] });
    const pending = wgDeferred<TicketOutcome>();
    tickets.ticket.mockImplementation(() => pending.promise);
    handle.checkIn();
    await wgFlush();
    await wgTurn(b, wgOwns(false), wgOwns(true, 1n));
    expect(events, 'nothing while the check is in flight').toEqual([NOT_ENTITLED]);
    pending.resolve({ kind: 'unreachable' });
    await wgFlush();
    expect(events).toEqual([NOT_ENTITLED, { kind: 'unreachable' }, ENTITLED]);
    expect(b.joinGame, 'the snapshot`s join and the row`s').toHaveBeenCalledTimes(2);
  });

  it('a check left unsettled on a dropped link does not hide the row turning on the next connection rb-190.1', async () => {
    const { opts, tickets, events } = wgOpts('local');
    const { handle } = await wgPlay(opts, { account: [wgOwns(true)] });
    tickets.ticket.mockImplementation(() => wgDeferred<TicketOutcome>().promise);
    handle.checkIn();
    await wgFlush();
    expect(tickets.ticket, 'precondition: the check is out').toHaveBeenCalledTimes(1);
    const b1 = await wgReplay(opts, 0, { account: [wgOwns(true)] });
    expect(events, 'precondition: no gate').toEqual([]);
    await wgTurn(b1, wgOwns(true), wgOwns(false, 1n));
    expect(events).toEqual([NOT_ENTITLED]);
  });

  it('a check answered owned before the row`s own update lowers the gate once and joins once rb-190.2', async () => {
    const { opts, events } = wgOpts('local');
    const { handle, b } = await wgPlay(opts, { account: [wgOwns(false)] });
    handle.checkIn();
    await wgFlush();
    await wgOtherBatch();
    expect(events, 'the cached row is stale').toEqual([NOT_ENTITLED, ENTITLED]);
    await wgTurn(b, wgOwns(false), wgOwns(true, 1n));
    expect(events).toEqual([NOT_ENTITLED, ENTITLED]);
    expect(b.joinGame, 'the snapshot`s join and the check`s').toHaveBeenCalledTimes(2);
  });

  it('a check answered not owned before the row`s own update raises the gate once rb-190.1', async () => {
    const { opts, events } = wgOpts('local');
    const { handle, b } = await wgPlay(opts, { account: [wgOwns(true)] }, { ownPlayer: true });
    b.checkAccount.mockResolvedValue({ ok: false });
    handle.checkIn();
    await wgFlush();
    await wgOtherBatch();
    expect(events, 'the cached row is stale').toEqual([NOT_ENTITLED]);
    await wgTurn(b, wgOwns(true), wgOwns(false, 1n));
    expect(events).toEqual([NOT_ENTITLED]);
  });

  it('a check answered owned before the move row leaves lowers the moved gate once and joins once rb-190.3', async () => {
    const { opts, events } = wgOpts('local');
    const { handle, b } = await wgPlay(opts, { move: [wgMove(MOVED_AT)] });
    handle.checkIn();
    await wgFlush();
    await wgOtherBatch();
    expect(events, 'the cached move row is stale').toEqual([MOVED, ENTITLED]);
    await wgBatch(b, { account: [wgOwns(true, 1n)] }, [
      ['myWorldMove', 'delete', wgMove(MOVED_AT)],
      ['myWorldAccount', 'insert', wgOwns(true, 1n)],
    ]);
    expect(events).toEqual([MOVED, ENTITLED]);
    expect(b.joinGame).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['owned', { ok: true }],
    ['with no answer from the account service', { err: 'the account service gave no answer' }],
  ] as const)('the row turning to owned while a check is in flight reports nothing until the check settles %s, then entitled and one join rb-190.2', async (_name, answered) => {
    const { opts, events } = wgOpts('local');
    const { handle, b } = await wgPlay(opts, { account: [wgOwns(false)] });
    const answer = wgDeferred<unknown>();
    b.checkAccount.mockImplementation(() => answer.promise);
    handle.checkIn();
    await wgFlush();
    await wgTurn(b, wgOwns(false), wgOwns(true, 1n));
    expect(events, 'nothing while the check is in flight').toEqual([NOT_ENTITLED]);
    expect(b.joinGame).toHaveBeenCalledTimes(1);
    answer.resolve(answered);
    await wgFlush();
    await wgOtherBatch();
    expect(events.at(-1)).toEqual(ENTITLED);
    expect(events.filter((e) => e.kind === 'entitled')).toHaveLength(1);
    expect(b.joinGame, 'one join more').toHaveBeenCalledTimes(2);
  });

  it.each([
    ['owned', true, [ENTITLED], 1],
    ['not owned', false, [NOT_ENTITLED], 0],
  ] as const)('the row of a first visit landing %s before the check`s own answer is said once, with the answer rb-190.1', async (_name, ok, want, joins) => {
    const { opts, events } = wgOpts('local');
    const answer = wgDeferred<unknown>();
    const { b } = await wgPlay(
      opts,
      {},
      {
        prime: (b0) => {
          b0.checkAccount.mockImplementation(() => answer.promise);
        },
      },
    );
    await wgBatch(b, { account: [wgOwns(ok)] }, [['myWorldAccount', 'insert', wgOwns(ok)]]);
    expect(events, 'nothing while the check is in flight').toEqual([]);
    answer.resolve({ ok });
    await wgFlush();
    await wgOtherBatch();
    expect(events).toEqual(want);
    expect(b.joinGame).toHaveBeenCalledTimes(joins);
  });

  const FAILED_CHECKS: ReadonlyArray<readonly [TicketOutcome, WorldGateEvent]> = [
    [{ kind: 'unreachable' }, { kind: 'unreachable' }],
    [{ kind: 'failed' }, { kind: 'refused', reason: '' }],
    [{ kind: 'sign-in-needed' }, { kind: 'sign-in-needed' }],
  ];
  for (const [ticket, gate] of FAILED_CHECKS) {
    it(`after a player's own check ended ${gate.kind}, the unchanged row reports nothing and the row turning to owned reports entitled and joins rb-190.2`, async () => {
      const { opts, tickets, events } = wgOpts('local');
      tickets.ticket.mockResolvedValue(ticket);
      const { handle, b } = await wgPlay(opts, { account: [wgOwns(false)] });
      handle.checkIn();
      await wgFlush();
      await wgOtherBatch();
      expect(events, 'the failed check is the last word').toEqual([NOT_ENTITLED, gate]);
      await wgTurn(b, wgOwns(false), wgOwns(true, 1n));
      expect(events).toEqual([NOT_ENTITLED, gate, ENTITLED]);
      expect(b.joinGame).toHaveBeenCalledTimes(2);
    });
  }

  it('a join refused for ownership after the row turned back to owned reports nothing rb-190.2', async () => {
    const { opts, events } = wgOpts('local');
    let refuse: (err: Error) => void = () => undefined;
    const { b } = await wgPlay(
      opts,
      { account: [wgOwns(false)] },
      {
        prime: (b0) => {
          b0.joinGame.mockImplementationOnce(
            () =>
              new Promise((_resolve, reject) => {
                refuse = reject;
              }),
          );
        },
      },
    );
    await wgTurn(b, wgOwns(false), wgOwns(true, 1n));
    expect(events, 'precondition: let in').toEqual([NOT_ENTITLED, ENTITLED]);
    refuse(new Error('ownership required'));
    await wgFlush();
    expect(events).toEqual([NOT_ENTITLED, ENTITLED]);
    expect(opts.onOwnershipRefused).not.toHaveBeenCalled();
  });

  it('an older join refused for ownership after the row turned to owned, with the own player in the store and no newer join, reports nothing rb-190.2', async () => {
    const { opts, events } = wgOpts('local');
    let refuse: (err: Error) => void = () => undefined;
    const { b } = await wgPlay(
      opts,
      { account: [wgOwns(false)] },
      {
        ownPlayer: true,
        prime: (b0) => {
          b0.joinGame.mockImplementationOnce(
            () =>
              new Promise((_resolve, reject) => {
                refuse = reject;
              }),
          );
        },
      },
    );
    await wgTurn(b, wgOwns(false), wgOwns(true, 1n));
    expect(events, 'precondition: let in').toEqual([NOT_ENTITLED, ENTITLED]);
    expect(b.joinGame, 'precondition: no newer join').toHaveBeenCalledTimes(1);
    refuse(new Error('ownership required'));
    await wgFlush();
    expect(events).toEqual([NOT_ENTITLED, ENTITLED]);
  });

  it('a join refused with no account row reports unreachable, and the row then arriving owned reports entitled and joins rb-190.2', async () => {
    const { opts, tickets, events } = wgOpts('local');
    tickets.ticket.mockResolvedValue({ kind: 'none' });
    const { b } = await wgPlay(
      opts,
      {},
      {
        prime: (b0) => {
          b0.joinGame.mockImplementationOnce(() => Promise.reject(new Error('ownership required')));
        },
      },
    );
    expect(events, 'precondition: the refusal alone spoke').toEqual([{ kind: 'unreachable' }]);
    await wgBatch(b, { account: [wgOwns(true)] }, [['myWorldAccount', 'insert', wgOwns(true)]]);
    expect(events).toEqual([{ kind: 'unreachable' }, ENTITLED]);
    expect(b.joinGame).toHaveBeenCalledTimes(2);
  });

  // --- the row across a reconnect ----------------------------------------------------------------

  it('the gate a rebuilt snapshot with neither row raises is lowered by the row arriving owned rb-190.2', async () => {
    const { opts, tickets, events } = wgOpts('local');
    // The first visit's check never settles, so the rebuilt snapshot is the first to report.
    tickets.ticket.mockImplementation(() => wgDeferred<TicketOutcome>().promise);
    await wgPlay(opts, {});
    expect(events, 'precondition: nothing said yet').toEqual([]);
    const b1 = await wgReplay(opts, 0, {});
    expect(events, 'precondition: the gate').toEqual([{ kind: 'sign-in-needed' }]);
    await wgBatch(b1, { account: [wgOwns(true)] }, [['myWorldAccount', 'insert', wgOwns(true)]]);
    expect(events).toEqual([{ kind: 'sign-in-needed' }, ENTITLED]);
    expect(b1.joinGame).toHaveBeenCalledTimes(1);
  });

  it('once the row lowered a gate, a rebuilt snapshot with neither row asks for a sign-in and does not say the old gate again rb-190.2', async () => {
    const { opts, tickets, events } = wgOpts('local');
    tickets.ticket.mockResolvedValue({ kind: 'unreachable' });
    const { b } = await wgPlay(opts, {});
    await wgBatch(b, { account: [wgOwns(true)] }, [['myWorldAccount', 'insert', wgOwns(true)]]);
    expect(events, 'precondition: raised, then lowered').toEqual([
      { kind: 'unreachable' },
      ENTITLED,
    ]);
    await wgReplay(opts, 0, {});
    expect(events).toEqual([{ kind: 'unreachable' }, ENTITLED, { kind: 'sign-in-needed' }]);
  });

  const RAISED: ReadonlyArray<readonly [string, WgRows, WorldGateEvent]> = [
    ['not-entitled', { account: [wgOwns(false)] }, NOT_ENTITLED],
    ['moved', { move: [wgMove(MOVED_AT)] }, MOVED],
  ];
  it.each(
    RAISED,
  )('after %s was reported, a rebuilt snapshot whose own row says owned reports entitled and sends the snapshot`s join alone rb-190.2', async (_name, rows, raised) => {
    const { opts, events } = wgOpts('local');
    await wgPlay(opts, rows);
    expect(events, 'precondition: the gate').toEqual([raised]);
    const b1 = await wgReplay(opts, 0, { account: [wgOwns(true, 1n)] });
    await wgOtherBatch();
    expect(events).toEqual([raised, ENTITLED]);
    expect(b1.joinGame).toHaveBeenCalledTimes(1);
  });

  it('after a failed check, a rebuilt snapshot whose own row still says not owned reports not-entitled again rb-190.1', async () => {
    const { opts, tickets, events } = wgOpts('local');
    tickets.ticket.mockResolvedValue({ kind: 'unreachable' });
    const { handle } = await wgPlay(opts, { account: [wgOwns(false)] });
    handle.checkIn();
    await wgFlush();
    await wgReplay(opts, 0, { account: [wgOwns(false)] });
    await wgOtherBatch();
    expect(events).toEqual([NOT_ENTITLED, { kind: 'unreachable' }, NOT_ENTITLED]);
  });

  // --- what counts for nothing -------------------------------------------------------------------

  it.each([
    ['a local target with no ticket source', 'local', { world: undefined }],
    ['an official target with a ticket source', 'official', {}],
  ] as const)('%s reports nothing and adds no join as the own account row turns rb-190.1', async (_name, kind, overrides) => {
    const { opts } = wgOpts(kind, overrides);
    const { b } = await wgPlay(opts, { account: [wgOwns(true)] });
    await wgTurn(b, wgOwns(true), wgOwns(false, 1n));
    await wgTurn(b, wgOwns(false, 1n), wgOwns(true, 2n));
    await wgOtherBatch();
    expect(opts.onWorldGate).not.toHaveBeenCalled();
    expect(b.joinGame, 'the snapshot`s join').toHaveBeenCalledTimes(1);
  });

  it('another identity`s rows neither raise nor lower the gate rb-190.1', async () => {
    const { opts, events } = wgOpts('local');
    const { b } = await wgPlay(opts, { account: [wgOwns(true)] }, { ownPlayer: true });
    const other = wgAccount(WG_OTHER_ID);
    const otherRefused = { ...other, entitled: false };
    await wgBatch(b, { account: [otherRefused, wgOwns(true)] }, [
      ['myWorldAccount', 'insert', otherRefused],
    ]);
    expect(events, 'another`s not-owned row').toEqual([]);
    await wgTurn(b, wgOwns(true), wgOwns(false, 1n));
    await wgBatch(
      b,
      { account: [other, wgOwns(false, 1n)], move: [wgMove(MOVED_AT, WG_OTHER_ID)] },
      [
        ['myWorldAccount', 'insert', other],
        ['myWorldMove', 'insert', wgMove(MOVED_AT, WG_OTHER_ID)],
      ],
    );
    expect(events, 'the own row alone').toEqual([NOT_ENTITLED]);
  });

  // --- whether the world holds a row about the player -------------------------------------------

  /** `wgOpts` that also records what `onWorldLink` is told. */
  function wgLinkOpts(kind: unknown, overrides: Record<string, unknown> = {}) {
    const told: boolean[] = [];
    const onWorldLink = (held: boolean): void => {
      told.push(held);
    };
    return { ...wgOpts(kind, { onWorldLink, ...overrides }), told };
  }

  it.each([
    ['a local target, an owned row', 'local', true, {}],
    ['a private target, a row that says not owned', 'private', false, {}],
    ['a local target with no ticket source', 'local', true, { world: undefined }],
    [
      'a private target with no ticket source, a row that says not owned',
      'private',
      false,
      { world: undefined },
    ],
  ] as const)('the own account row is told held once, then gone once: %s rb-195.1', async (_name, kind, owned, overrides) => {
    const { opts, told } = wgLinkOpts(kind, overrides);
    const { b } = await wgPlay(opts, { account: [wgOwns(owned)] });
    await wgTurn(b, wgOwns(owned), wgOwns(!owned, 1n));
    await wgOtherBatch();
    expect(told, 'held, and nothing more as the row is written again').toEqual([true]);
    await wgBatch(b, {}, [['myWorldAccount', 'delete', wgOwns(!owned, 1n)]]);
    await wgOtherBatch();
    expect(told).toEqual([true, false]);
  });

  it('another identity`s account row tells nothing; the own row beside it is held rb-195.1', async () => {
    const other = wgAccount(WG_OTHER_ID);
    const { opts, told } = wgLinkOpts('local', { world: undefined });
    const { b } = await wgPlay(opts, { account: [other] });
    await wgOtherBatch();
    expect(told).toEqual([]);
    await wgBatch(b, { account: [other, wgOwns(true)] }, [
      ['myWorldAccount', 'insert', wgOwns(true)],
    ]);
    expect(told).toEqual([true]);
  });

  it('the row a first visit`s check writes is told held before the check answers rb-195.1', async () => {
    const { opts, told } = wgLinkOpts('local');
    const { b } = await wgPlay(
      opts,
      {},
      {
        prime: (b0) => {
          b0.checkAccount.mockImplementation(() => wgDeferred<unknown>().promise);
        },
      },
    );
    await wgBatch(b, { account: [wgOwns(true)] }, [['myWorldAccount', 'insert', wgOwns(true)]]);
    expect(told).toEqual([true]);
  });

  it('a dropped link tells nothing, and the next snapshot tells only a change rb-195.1', async () => {
    const { opts, told } = wgLinkOpts('local');
    const { b } = await wgPlay(opts, { account: [wgOwns(true)] });
    b.onDisconnect?.();
    b.viewRows = { ...b.viewRows, myWorldAccount: [] };
    await wgOtherBatch();
    expect(told, 'nothing from the dead cache').toEqual([true]);
    await wgReplay(opts, 0, { account: [wgOwns(true)] });
    await wgOtherBatch();
    expect(told, 'still held').toEqual([true]);
    await wgReplay(opts, 1, {});
    await wgOtherBatch();
    expect(told).toEqual([true, false]);
  });

  it('a link handler that throws costs the batch nothing: the gate is lowered and the join goes out rb-195.1', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const onWorldLink = vi.fn(() => {
        throw new Error('link handler failed (test)');
      });
      const { opts, events } = wgOpts('local', { onWorldLink });
      const { b } = await wgPlay(opts, { move: [wgMove(MOVED_AT)] });
      await wgBatch(b, { account: [wgOwns(true)] }, [
        ['myWorldMove', 'delete', wgMove(MOVED_AT)],
        ['myWorldAccount', 'insert', wgOwns(true)],
      ]);
      expect(onWorldLink, 'precondition: told').toHaveBeenCalledWith(true);
      expect(events).toEqual([MOVED, ENTITLED]);
      expect(b.joinGame).toHaveBeenCalledTimes(1);
    } finally {
      logged.mockRestore();
    }
  });

  it.each([
    'official',
    'test',
  ] as const)('toward a %s target the link is never told, whatever the cache holds rb-195.1', async (kind) => {
    const { opts, told } = wgLinkOpts(kind);
    await wgPlay(opts, { account: [wgOwns(true)] });
    await wgOtherBatch();
    expect(told).toEqual([]);
  });

  // --- asking the world to remove the player: the one call --------------------------------------

  const REMOVED: WorldGateEvent = { kind: 'removed' };
  /** With a ticket source, and with none. */
  const SOURCES: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
    ['a ticket source', {}],
    ['no ticket source', { world: undefined }],
  ];

  it.each(
    SOURCES,
  )('with %s, unbindWorldAccount() sends one call and settles when the world answers rb-195.3', async (_name, overrides) => {
    const { opts } = wgOpts('private', overrides);
    const { handle, b } = await wgPlay(opts, { account: [wgOwns(false)] });
    const answer = wcDeferred();
    b.unbindWorldAccount.mockImplementation(() => answer.promise);
    let settled = false;
    const sent = handle.unbindWorldAccount();
    expect(sent).toBeInstanceOf(Promise);
    void sent?.then(() => {
      settled = true;
    });
    await wgFlush();
    expect(b.unbindWorldAccount.mock.calls).toEqual([[{}]]);
    expect(settled, 'the world has not answered').toBe(false);
    answer.resolve();
    await wgFlush();
    expect(settled).toBe(true);
    expect(b.unbindWorldAccount).toHaveBeenCalledTimes(1);
  });

  it.each([
    'official',
    'test',
  ] as const)('toward a %s target, unbindWorldAccount() is undefined and sends nothing rb-195.3', async (kind) => {
    const { opts } = wgOpts(kind);
    const { handle, b } = await wgPlay(opts, { account: [wgOwns(true)] });
    expect(handle.unbindWorldAccount()).toBeUndefined();
    await wgFlush();
    expect(b.unbindWorldAccount).not.toHaveBeenCalled();
  });

  it('with no connection built, and on a dropped link, unbindWorldAccount() is undefined and sends nothing; the rebuilt link alone sends it rb-195.3', async () => {
    const { opts } = wgOpts('local');
    const rows: WgRows = { account: [wgOwns(true)] };
    const handle = connect(opts);
    expect(handle.unbindWorldAccount(), 'nothing built').toBeUndefined();
    await settle();
    const b = H.builds[0];
    await wgSnapshot(opts, b, rows, false);
    b.onDisconnect?.();
    expect(handle.linkFrozen(), 'precondition: the link is down').toBe(true);
    expect(handle.unbindWorldAccount(), 'frozen').toBeUndefined();
    const b1 = await wgReplay(opts, 0, rows);
    expect(b1.unbindWorldAccount, 'nothing was kept to send').not.toHaveBeenCalled();
    expect(handle.unbindWorldAccount()).toBeInstanceOf(Promise);
    expect(b1.unbindWorldAccount).toHaveBeenCalledTimes(1);
    expect(b.unbindWorldAccount).not.toHaveBeenCalled();
  });

  // --- a call whose answer the link lost --------------------------------------------------------

  /** A player in the world whose call to leave it is sent and not answered yet. */
  async function wgLeaving(opts: ConnectionOptions) {
    const { handle, b } = await wgPlay(opts, { account: [wgOwns(true)] });
    const answer = wcDeferred();
    b.unbindWorldAccount.mockImplementation(() => answer.promise);
    const sent = handle.unbindWorldAccount();
    await wgFlush();
    return { handle, b, answer, sent };
  }

  it.each([
    ['a ticket source', {}, { kind: 'sign-in-needed' }],
    ['no ticket source', { world: undefined }, { kind: 'unreachable' }],
  ] as const)('with %s and the answer lost, a snapshot with neither row joins and checks nothing and never says removed rb-195.3', async (_name, overrides, gate) => {
    const { opts, tickets, events } = wgOpts('local', overrides);
    await wgLeaving(opts);
    for (const from of [0, 1]) {
      const next = await wgReplay(opts, from, {});
      await wgOtherBatch();
      expect(next.joinGame).not.toHaveBeenCalled();
      expect(next.checkAccount).not.toHaveBeenCalled();
    }
    expect(events).toEqual([gate, gate]);
    expect(tickets.ticket).not.toHaveBeenCalled();
  });

  it.each(
    SOURCES,
  )('with %s and the answer lost, a snapshot that still holds the own row joins and raises nothing rb-195.3', async (_name, overrides) => {
    const { opts, tickets, events } = wgOpts('local', overrides);
    await wgLeaving(opts);
    const b1 = await wgReplay(opts, 0, { account: [wgOwns(true)] });
    await wgOtherBatch();
    expect(b1.joinGame).toHaveBeenCalledTimes(1);
    expect(events).toEqual([]);
    expect(tickets.ticket).not.toHaveBeenCalled();
  });

  it.each<readonly [string, WgRows, readonly WorldGateEvent[]]>([
    ['the own row', { account: [wgOwns(true)] }, []],
    ['neither row', {}, [{ kind: 'sign-in-needed' }]],
  ])('an answer that settles after a newer build found %s tells nothing rb-195.3', async (_name, rows, want) => {
    const { opts, events } = wgOpts('local');
    const { answer } = await wgLeaving(opts);
    await wgReplay(opts, 0, rows);
    answer.resolve();
    await wgFlush();
    await wgOtherBatch();
    expect(events).toEqual(want);
    const b2 = await wgReplay(opts, 1, { account: [wgOwns(true)] });
    expect(b2.joinGame, 'the player is not held out').toHaveBeenCalledTimes(1);
    expect(events).not.toContainEqual(REMOVED);
  });

  it('a call rejected after the link dropped and before the rebuild counts as a lost answer: a snapshot with neither row joins and checks nothing rb-195.3', async () => {
    const { opts, tickets, events } = wgOpts('local');
    const { b, answer, sent } = await wgLeaving(opts);
    const caught = vi.fn();
    void sent?.catch(caught);
    b.onDisconnect?.();
    answer.reject(new Error('the connection closed (test)'));
    await wgFlush();
    expect(caught, 'precondition: rejected').toHaveBeenCalledTimes(1);
    expect(H.builds, 'precondition: not rebuilt yet').toHaveLength(1);
    await nextAttempt();
    const b1 = H.builds[1];
    await wgSnapshot(opts, b1, {}, false);
    await wgOtherBatch();
    expect(b1.joinGame).not.toHaveBeenCalled();
    expect(b1.checkAccount).not.toHaveBeenCalled();
    expect(tickets.ticket).not.toHaveBeenCalled();
    expect(events).toEqual([{ kind: 'sign-in-needed' }]);
  });

  it('a call rejected once a newer build is live still counts as a lost answer: the snapshot after it with neither row joins and checks nothing rb-195.3', async () => {
    const { opts, tickets, events } = wgOpts('local');
    const { answer, sent } = await wgLeaving(opts);
    const caught = vi.fn();
    void sent?.catch(caught);
    const b1 = await wgReplay(opts, 0, { account: [wgOwns(true)] });
    expect(b1.joinGame, 'the own row still joins').toHaveBeenCalledTimes(1);
    answer.reject(new Error('the connection closed (test)'));
    await wgFlush();
    expect(caught, 'precondition: rejected').toHaveBeenCalledTimes(1);
    const b2 = await wgReplay(opts, 1, {});
    await wgOtherBatch();
    expect(b2.joinGame).not.toHaveBeenCalled();
    expect(b2.checkAccount).not.toHaveBeenCalled();
    expect(tickets.ticket).not.toHaveBeenCalled();
    expect(events).toEqual([{ kind: 'sign-in-needed' }]);
  });

  // --- a call the world refuses -----------------------------------------------------------------

  it('a refused call rejects with the world`s own error, tells the gate nothing, and the next snapshot joins rb-195.4', async () => {
    const { opts, events } = wgOpts('local');
    const { b, answer, sent } = await wgLeaving(opts);
    const refusal = new Error('too many requests (test)');
    const caught = vi.fn();
    void sent?.catch(caught);
    answer.reject(refusal);
    await wgFlush();
    await wgOtherBatch();
    expect(caught).toHaveBeenCalledTimes(1);
    expect(caught.mock.calls[0]?.[0]).toBe(refusal);
    expect(b.joinGame, 'the snapshot`s join').toHaveBeenCalledTimes(1);
    const b1 = await wgReplay(opts, 0, { account: [wgOwns(true)] });
    expect(b1.joinGame).toHaveBeenCalledTimes(1);
    expect(events).toEqual([]);
  });

  it.each([
    ['a ticket source, runs its first contact and joins', {}, 1, [ENTITLED]],
    ['no ticket source, joins', { world: undefined }, 0, []],
  ] as const)('after a refused call a snapshot with neither row, with %s rb-195.4', async (_name, overrides, checks, want) => {
    const { opts, tickets, events } = wgOpts('local', overrides);
    const { answer, sent } = await wgLeaving(opts);
    void sent?.catch(() => undefined);
    answer.reject(new Error('refused (test)'));
    await wgFlush();
    const b1 = await wgReplay(opts, 0, {});
    expect(tickets.ticket).toHaveBeenCalledTimes(checks);
    expect(b1.checkAccount).toHaveBeenCalledTimes(checks);
    expect(b1.joinGame).toHaveBeenCalledTimes(1);
    expect(events).toEqual(want);
  });

  // --- a call the world answered: nothing until the player asks ---------------------------------

  const ROW_GONE: WgCall = ['myWorldAccount', 'delete', wgOwns(true)];

  /** A player the world has removed at their own ask: the call answered and the own row gone. */
  async function wgRemoved(opts: ConnectionOptions) {
    const { handle, b, answer } = await wgLeaving(opts);
    await wgBatch(b, {}, [ROW_GONE]);
    answer.resolve();
    await wgFlush();
    return { handle, b };
  }

  for (const [source, overrides] of SOURCES) {
    it.each([
      ['the row leaving first', true],
      ['the answer first', false],
    ] as const)(`with ${source}, an answered call says removed once, %s rb-195.5`, async (_name, rowFirst) => {
      const { opts, events } = wgOpts('local', overrides);
      const { b, answer } = await wgLeaving(opts);
      if (rowFirst) await wgBatch(b, {}, [ROW_GONE]);
      expect(events, 'nothing before the answer').toEqual([]);
      answer.resolve();
      await wgFlush();
      await wgOtherBatch();
      if (!rowFirst) await wgBatch(b, {}, [ROW_GONE]);
      await wgOtherBatch();
      expect(events).toEqual([REMOVED]);
      expect(b.joinGame, 'the snapshot`s join').toHaveBeenCalledTimes(1);
    });

    it.each<readonly [string, WgRows]>([
      ['neither row', {}],
      ['the own row back, owned', { account: [wgOwns(true, 1n)] }],
      ['the own row back, not owned', { account: [wgOwns(false, 1n)] }],
    ])(`with ${source}, each later snapshot says removed again and joins and checks nothing: %s rb-195.5`, async (_name, rows) => {
      const { opts, tickets, events } = wgOpts('local', overrides);
      await wgRemoved(opts);
      for (const from of [0, 1]) {
        const next = await wgReplay(opts, from, rows);
        await wgOtherBatch();
        expect(next.joinGame).not.toHaveBeenCalled();
        expect(next.checkAccount).not.toHaveBeenCalled();
      }
      expect(events).toEqual([REMOVED, REMOVED, REMOVED]);
      expect(tickets.ticket).not.toHaveBeenCalled();
    });

    it(`with ${source}, a join sent before and refused for ownership after the removal reports nothing rb-195.5`, async () => {
      const { opts, events } = wgOpts('local', overrides);
      const join = wcDeferred();
      const { handle, b } = await wgPlay(
        opts,
        { account: [wgOwns(true)] },
        {
          prime: (b0) => {
            b0.joinGame.mockImplementationOnce(() => join.promise);
          },
        },
      );
      void handle.unbindWorldAccount();
      await wgBatch(b, {}, [ROW_GONE]);
      expect(events, 'precondition: removed').toEqual([REMOVED]);
      join.reject(new Error('ownership required'));
      await wgFlush();
      expect(events).toEqual([REMOVED]);
      expect(opts.onOwnershipRefused).not.toHaveBeenCalled();
      expect(wgJoinErrors(opts)).toEqual([]);
    });
  }

  it('a gate handler that throws on the removal costs the call nothing: it resolves, and a later snapshot joins nothing rb-195.5', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const onWorldGate = vi.fn((_event: WorldGateEvent): void => undefined);
      onWorldGate.mockImplementationOnce(() => {
        throw new Error('gate handler failed (test)');
      });
      const { opts } = wgOpts('local', { onWorldGate });
      const { answer, sent } = await wgLeaving(opts);
      const resolved = vi.fn();
      const rejected = vi.fn();
      void sent?.then(resolved, rejected);
      answer.resolve();
      await wgFlush();
      expect(onWorldGate.mock.calls, 'precondition: told, and it threw').toEqual([[REMOVED]]);
      expect(rejected).not.toHaveBeenCalled();
      expect(resolved).toHaveBeenCalledTimes(1);
      const b1 = await wgReplay(opts, 0, {});
      await wgOtherBatch();
      expect(b1.joinGame).not.toHaveBeenCalled();
      expect(onWorldGate.mock.calls).toEqual([[REMOVED], [REMOVED]]);
    } finally {
      logged.mockRestore();
    }
  });

  it('join() sends a join before the removal and none after it rb-195.5', async () => {
    const { opts } = wgOpts('local');
    const { handle, b, answer } = await wgLeaving(opts);
    handle.join();
    expect(b.joinGame, 'the snapshot`s and this one').toHaveBeenCalledTimes(2);
    answer.resolve();
    await wgFlush();
    handle.join();
    await wgFlush();
    expect(b.joinGame).toHaveBeenCalledTimes(2);
  });

  it('the own account row coming back raises and lowers nothing and joins nothing after the removal rb-195.5', async () => {
    const { opts, events } = wgOpts('local');
    const { b } = await wgRemoved(opts);
    await wgBatch(b, { account: [wgOwns(false, 1n)] }, [
      ['myWorldAccount', 'insert', wgOwns(false, 1n)],
    ]);
    await wgTurn(b, wgOwns(false, 1n), wgOwns(true, 2n));
    await wgOtherBatch();
    expect(events).toEqual([REMOVED]);
    expect(b.joinGame, 'the snapshot`s join').toHaveBeenCalledTimes(1);
  });

  it('a cancelled account deletion joins before the removal and not after it rb-195.5', async () => {
    const { opts } = wgOpts('local');
    const { b, answer } = await wgLeaving(opts);
    const cancelDeletion = async (): Promise<void> => {
      wcFire('insert', { ...wcRow(), status: { tag: 'PendingDeletion' } });
      wcFire('insert', wcRow());
      await wgFlush();
    };
    await cancelDeletion();
    expect(b.joinGame, 'the snapshot`s and the cancelled deletion`s').toHaveBeenCalledTimes(2);
    answer.resolve();
    await wgFlush();
    await cancelDeletion();
    expect(b.joinGame).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['owned', { ok: true }],
    ['not owned', { ok: false }],
    ['that the world checks none', { err: 'this server checks no account' }],
  ] as const)('a check in flight at the removal that answers %s is dropped, and a later checkIn() starts anew rb-195.5', async (_name, answered) => {
    const { opts, events } = wgOpts('local');
    const { handle, b, answer } = await wgLeaving(opts);
    const check = wgDeferred<unknown>();
    b.checkAccount.mockImplementationOnce(() => check.promise);
    handle.checkIn();
    await wgFlush();
    expect(b.checkAccount, 'precondition: the check is out').toHaveBeenCalledTimes(1);
    answer.resolve();
    await wgBatch(b, {}, [ROW_GONE]);
    check.resolve(answered);
    await wgFlush();
    await wgOtherBatch();
    expect(events).toEqual([REMOVED]);
    expect(b.joinGame, 'the snapshot`s join').toHaveBeenCalledTimes(1);
    handle.checkIn();
    await wgFlush();
    expect(events).toEqual([REMOVED, ENTITLED]);
    expect(b.joinGame).toHaveBeenCalledTimes(2);
  });

  it('a ticket asked before the removal and given after it is not checked rb-195.5', async () => {
    const { opts, tickets, events } = wgOpts('local');
    const { handle, b, answer } = await wgLeaving(opts);
    const ticket = wgDeferred<TicketOutcome>();
    tickets.ticket.mockImplementationOnce(() => ticket.promise);
    handle.checkIn();
    await wgFlush();
    expect(tickets.ticket, 'precondition: the ticket is asked').toHaveBeenCalledTimes(1);
    answer.resolve();
    await wgBatch(b, {}, [ROW_GONE]);
    ticket.resolve({ kind: 'ticket', ticket: WG_TICKET });
    await wgFlush();
    expect(b.checkAccount).not.toHaveBeenCalled();
    expect(events).toEqual([REMOVED]);
  });

  // --- the player asks to start again -----------------------------------------------------------

  it('checkIn() after the removal asks a ticket, checks the account, says entitled and joins once; the next snapshot joins as ever rb-195.5', async () => {
    const { opts, events, order } = wgOpts('local');
    const { handle, b } = await wgRemoved(opts);
    b.checkAccount.mockImplementation(() => {
      order.push('check');
      return Promise.resolve({ ok: true });
    });
    b.joinGame.mockImplementation(() => {
      order.push('join');
      return Promise.resolve();
    });
    order.length = 0;
    handle.checkIn();
    await wgFlush();
    await wgBatch(b, { account: [wgOwns(true, 1n)] }, [
      ['myWorldAccount', 'insert', wgOwns(true, 1n)],
    ]);
    expect(order).toEqual(['ticket', 'check', 'gate:entitled', 'join']);
    const b1 = await wgReplay(opts, 0, { account: [wgOwns(true, 1n)] });
    await wgOtherBatch();
    expect(b1.joinGame).toHaveBeenCalledTimes(1);
    expect(events).toEqual([REMOVED, ENTITLED]);
  });

  it('checkIn() after the removal on a world that checks no account says entitled, then joins once; the next snapshot joins rb-195.5', async () => {
    const { opts, events, order } = wgOpts('local');
    const { handle, b } = await wgRemoved(opts);
    b.checkAccount.mockResolvedValue({ err: 'this server checks no account' });
    b.joinGame.mockImplementation(() => {
      order.push('join');
      return Promise.resolve();
    });
    order.length = 0;
    handle.checkIn();
    await wgFlush();
    expect(order).toEqual(['ticket', 'gate:entitled', 'join']);
    const b1 = await wgReplay(opts, 0, {});
    expect(b1.joinGame).toHaveBeenCalledTimes(1);
    expect(events).toEqual([REMOVED, ENTITLED]);
  });

  it.each<readonly [TicketOutcome, unknown, WorldGateEvent]>([
    [{ kind: 'unreachable' }, { ok: true }, { kind: 'unreachable' }],
    [{ kind: 'sign-in-needed' }, { ok: true }, { kind: 'sign-in-needed' }],
    [{ kind: 'ticket', ticket: WG_TICKET }, { ok: false }, NOT_ENTITLED],
    [
      { kind: 'ticket', ticket: WG_TICKET },
      { err: 'not on the list' },
      { kind: 'refused', reason: 'not on the list' },
    ],
  ])('checkIn() after the removal with a ticket of %j and an answer of %j says its own gate, and so does the next snapshot, with no join and no check rb-195.5', async (ticket, answered, gate) => {
    const { opts, tickets, events } = wgOpts('local');
    const { handle, b } = await wgRemoved(opts);
    tickets.ticket.mockResolvedValue(ticket);
    b.checkAccount.mockResolvedValue(answered);
    handle.checkIn();
    await wgFlush();
    expect(events).toEqual([REMOVED, gate]);
    expect(b.joinGame, 'the snapshot`s join').toHaveBeenCalledTimes(1);
    const b1 = await wgReplay(opts, 0, {});
    await wgOtherBatch();
    expect(events).toEqual([REMOVED, gate, gate]);
    expect(b1.joinGame).not.toHaveBeenCalled();
    expect(b1.checkAccount).not.toHaveBeenCalled();
    expect(tickets.ticket, 'the player`s ask alone').toHaveBeenCalledTimes(1);
  });

  it.each<readonly [string, WgRows, WorldGateEvent, number]>([
    ['no own row asks for a sign-in and joins nothing', {}, { kind: 'sign-in-needed' }, 0],
    ['the own row says entitled and joins', { account: [wgOwns(true, 1n)] }, ENTITLED, 1],
  ])('a link dropped in the middle of the player`s ask: the next snapshot with %s rb-195.5', async (_name, rows, gate, joins) => {
    const { opts, tickets, events } = wgOpts('local');
    const { handle, b } = await wgRemoved(opts);
    const check = wgDeferred<unknown>();
    b.checkAccount.mockImplementation(() => check.promise);
    handle.checkIn();
    await wgFlush();
    expect(b.checkAccount, 'precondition: the ask is out').toHaveBeenCalledTimes(1);
    const b1 = await wgReplay(opts, 0, rows);
    check.resolve({ ok: true });
    await wgFlush();
    await wgOtherBatch();
    expect(events).toEqual([REMOVED, gate]);
    expect(b1.joinGame).toHaveBeenCalledTimes(joins);
    expect(b1.checkAccount).not.toHaveBeenCalled();
    expect(tickets.ticket).toHaveBeenCalledTimes(1);
  });

  it('with no ticket source checkIn() after the removal does nothing, and the next snapshot says removed again rb-195.5', async () => {
    const { opts, events } = wgOpts('local', { world: undefined });
    const { handle, b } = await wgRemoved(opts);
    handle.checkIn();
    await wgFlush();
    expect(events).toEqual([REMOVED]);
    expect(b.checkAccount).not.toHaveBeenCalled();
    expect(b.joinGame, 'the snapshot`s join').toHaveBeenCalledTimes(1);
    const b1 = await wgReplay(opts, 0, {});
    expect(events).toEqual([REMOVED, REMOVED]);
    expect(b1.joinGame).not.toHaveBeenCalled();
  });
});

// =============================================================================================
// wr261204-o.1: every SpacetimeDB connection is built with confirmed reads explicitly off.
// =============================================================================================

/** The build's builder calls named `method`, in call order. */
const callsOf = (rec: BuildRec, method: string): BuilderCall[] =>
  rec.calls.filter((call) => call.method === method);

/**
 * The build asked for confirmed reads off exactly once, with the single argument `false`, before
 * its one `build()`, and handed the builder the configured URI (`uri`, default `URI`) unchanged.
 */
function expectConfirmedReadsOff(rec: BuildRec, label: string, uri: string = URI): void {
  const confirmed = callsOf(rec, 'withConfirmedReads');
  expect(confirmed, `${label}: withConfirmedReads called exactly once`).toHaveLength(1);
  expect(confirmed[0].args, `${label}: one argument`).toHaveLength(1);
  expect(confirmed[0].args[0], `${label}: the argument is false`).toBe(false);
  expect(confirmed[0].args).toEqual([false]);
  const methods = rec.calls.map((call) => call.method);
  expect(callsOf(rec, 'build'), `${label}: this builder was built once`).toHaveLength(1);
  expect(
    methods.indexOf('withConfirmedReads'),
    `${label}: withConfirmedReads comes before build()`,
  ).toBeLessThan(methods.indexOf('build'));
  const uris = callsOf(rec, 'withUri');
  expect(uris.length, `${label}: withUri was called`).toBeGreaterThan(0);
  for (const call of uris) {
    expect(call.args, `${label}: withUri got the configured URI unchanged`).toEqual([uri]);
  }
}

describe('connect(): confirmed reads off on every build', { sequential: true }, () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    H.builds = [];
    H.renew = null;
    H.renewCalls = 0;
    H.startGuestClaimImpl = null;
    H.viewRows = {};
    H.rowCbs = {};
    H.rowEvents = {};
    H.builderThrows = false;
    H.beginSignIn = vi.fn(() => Promise.resolve({ kind: 'transient-error' }));
    H.oidcClients = 0;
    H.realOidc = false;
    sessionStorage.clear();
    localStorage.clear();
  });
  afterEach(() => {
    window.dispatchEvent(new Event('pagehide'));
    vi.useRealTimers();
  });

  it('the first anonymous build sets confirmed reads to false once, before build() [wr261204-o.1]', async () => {
    connect(makeOpts());
    await settle();
    expect(H.builds).toHaveLength(1);
    expect(H.builds[0].token, 'an anonymous build').toBeUndefined();
    expectConfirmedReadsOff(H.builds[0], 'anon build');
  });

  it('an account build sets confirmed reads to false once, before build() [wr261204-o.1]', async () => {
    writeAuthKind(globalThis, URI, DB, 'account');
    H.renew = () => Promise.resolve({ kind: 'ok', token: 'acct-jwt' });
    connect(makeOpts());
    await settle();
    expect(H.builds).toHaveLength(1);
    expect(H.builds[0].token, 'an account build').toBe('acct-jwt');
    expectConfirmedReadsOff(H.builds[0], 'account build');
  });

  it('the rebuild after a connected link drops sets confirmed reads to false, as the first build did [wr261204-o.1]', async () => {
    connect(makeOpts());
    await settle();
    const b0 = H.builds[0];
    b0.onConnect?.(conn0(b0), ID, 'anon-tok');
    b0.onApplied?.();
    b0.onDisconnect?.();
    await nextAttempt();
    expect(H.builds).toHaveLength(2);
    H.builds.forEach((rec, i) => {
      expectConfirmedReadsOff(rec, `build #${i}`);
    });
  });

  it('the rebuild after a connect error sets confirmed reads to false, as the first build did [wr261204-o.1]', async () => {
    connect(makeOpts());
    await settle();
    H.builds[0].onConnectError?.({}, new Error('refused'));
    await nextAttempt();
    expect(H.builds).toHaveLength(2);
    H.builds.forEach((rec, i) => {
      expectConfirmedReadsOff(rec, `build #${i}`);
    });
  });

  it('a build whose build() throws had already set confirmed reads to false [wr261204-o.1]', async () => {
    H.builderThrows = true;
    const opts = makeOpts();
    connect(opts);
    await settle();
    expect(H.builds).toHaveLength(1);
    expect(opts.onError, 'the build threw').toHaveBeenCalledWith('connect', 'builder threw');
    expectConfirmedReadsOff(H.builds[0], 'throwing build');
  });

  // The setting must not depend on the target address: secure, LAN and loopback all get false.
  it('every target address gets confirmed reads off, not only the test URI [wr261204-o.1]', async () => {
    const uris = ['wss://world.example:443', 'ws://192.168.1.20:3000', 'ws://127.0.0.1:3000'];
    for (const [i, uri] of uris.entries()) {
      connect({ ...makeOpts(), uri });
      await settle();
      expect(H.builds, `${uri}: one build per address`).toHaveLength(i + 1);
      const rec = H.builds[i];
      expectConfirmedReadsOff(rec, uri, uri);
      expect(callsOf(rec, 'withUri').map((call) => call.args)).toEqual([[uri]]);
      window.dispatchEvent(new Event('pagehide'));
    }
  });
});

const crChar = (tileX: number, writtenAtMs: bigint, zoneId = 0) => ({
  entityId: 501n,
  zoneId,
  tileX,
  tileY: 2,
  facing: { tag: 'East' },
  action: { tag: 'Walking' },
  moveStartedAtMs: writtenAtMs + 300n,
  ackedSeq: 0n,
  writtenAtMs,
});
/** One hook call, with what the store held for the row's entity at the moment of the call. */
interface CrCall {
  readonly offer: unknown;
  readonly row: unknown;
  readonly arrivalMs: number;
  readonly storeRowAtCall: unknown;
  readonly storeArrivalAtCall: number | undefined;
}

describe('connect(): the character row hook', { sequential: true }, () => {
  beforeEach(() => {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'],
    });
    H.builds = [];
    H.renew = null;
    H.renewCalls = 0;
    H.startGuestClaimImpl = null;
    H.viewRows = {};
    H.rowCbs = {};
    H.rowEvents = {};
    H.builderThrows = false;
    H.beginSignIn = vi.fn(() => Promise.resolve({ kind: 'transient-error' }));
    sessionStorage.clear();
    localStorage.clear();
  });
  afterEach(() => {
    window.dispatchEvent(new Event('pagehide'));
    vi.useRealTimers();
  });

  async function crConnected(withHook: boolean) {
    const calls: CrCall[] = [];
    const base = makeOpts();
    const store = base.store;
    const opts: ConnectionOptions = withHook
      ? {
          ...base,
          onCharacterRow: (offer, row, arrivalMs) => {
            const held = store.character(row.entityId);
            calls.push({
              offer,
              row,
              arrivalMs,
              storeRowAtCall: held?.row,
              storeArrivalAtCall: held?.rowReceivedAt,
            });
          },
        }
      : base;
    connect(opts);
    await settle();
    const b = H.builds[0];
    b.onConnect?.(conn0(b), ID, 'anon-tok');
    b.onApplied?.();
    return { calls, store };
  }

  it('an inserted row reaches the hook as insert, with the store row and its arrival time [wr261204-p.2]', async () => {
    const { calls, store } = await crConnected(true);
    await vi.advanceTimersByTimeAsync(1234);
    wsFire('character', 'insert', [crChar(2, 1_700_000_000_000n)]);
    const held = store.character(501n);
    expect(held?.row.writtenAtMs).toBe(1_700_000_000_000n);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.offer).toEqual({ kind: 'insert' });
    expect(calls[0]?.row).toBe(held?.row);
    expect(calls[0]?.arrivalMs).toBe(held?.rowReceivedAt);
    expect(calls[0]?.arrivalMs).toBe(performance.now());
    expect(calls[0]?.storeRowAtCall, 'the store holds the row before the hook runs').toBe(
      held?.row,
    );
    expect(calls[0]?.storeArrivalAtCall).toBe(calls[0]?.arrivalMs);
  });

  it('an updated row reaches the hook as update from its zone, with the store row and its arrival time [wr261204-p.2]', async () => {
    const { calls, store } = await crConnected(true);
    wsFire('character', 'insert', [crChar(2, 1_700_000_000_000n)]);
    await vi.advanceTimersByTimeAsync(250);
    wsFire('character', 'update', [crChar(2, 1_700_000_000_000n), crChar(3, 1_700_000_000_200n)]);
    const held = store.character(501n);
    expect(calls.map((c) => c.offer)).toEqual([
      { kind: 'insert' },
      { kind: 'update', fromZoneId: 0 },
    ]);
    const update = calls[1];
    expect(update?.row).toBe(held?.row);
    expect(held?.row.writtenAtMs).toBe(1_700_000_000_200n);
    expect(held?.row.tileX).toBe(3);
    expect(update?.arrivalMs).toBe(held?.rowReceivedAt);
    expect(update?.arrivalMs).toBe((calls[0]?.arrivalMs ?? Number.NaN) + 250);
    expect(update?.storeRowAtCall, 'the store holds the row before the hook runs').toBe(held?.row);
  });

  // The offer names the OLD row's zone; the row is the converted NEW one.
  it('a zone-changing update reaches the hook as update from the old row`s zone, with the new row [wr261204-p.2]', async () => {
    const { calls, store } = await crConnected(true);
    wsFire('character', 'insert', [crChar(2, 1_700_000_000_000n, 3)]);
    await vi.advanceTimersByTimeAsync(40);
    wsFire('character', 'update', [
      crChar(2, 1_700_000_000_000n, 3),
      crChar(5, 1_700_000_000_100n, 4),
    ]);
    const held = store.character(501n);
    expect(calls.map((c) => c.offer)).toEqual([
      { kind: 'insert' },
      { kind: 'update', fromZoneId: 3 },
    ]);
    const update = calls[1];
    expect(update?.row).toBe(held?.row);
    expect(held?.row.zoneId).toBe(4);
    expect(held?.row.tileX).toBe(5);
    expect(held?.row.writtenAtMs).toBe(1_700_000_000_100n);
    expect(update?.arrivalMs).toBe(held?.rowReceivedAt);
  });

  it('with no hook, insert and update rows still reach the store and nothing throws', async () => {
    const { store } = await crConnected(false);
    expect(() => {
      wsFire('character', 'insert', [crChar(2, 1_700_000_000_000n)]);
      wsFire('character', 'update', [crChar(2, 1_700_000_000_000n), crChar(3, 1_700_000_000_200n)]);
    }).not.toThrow();
    expect(store.character(501n)?.row.tileX).toBe(3);
  });
});

// =============================================================================================
// The door of a friends server. With a `door` option, connect() knocks once and holds its first
// build until the door lets the tab in; the door is a fake whose every answer the test settles.
// =============================================================================================

interface DpGiven {
  readonly token?: string;
  readonly password?: string;
}

/** The token the door answers, and the one the tab may hold already: three segments each. */
const DP_MINTED = ['aaa', 'bbb', 'ccc'].join('.');
const DP_HELD = ['ddd', 'eee', 'fff'].join('.');
/** What the player types. */
const DP_TYPED = ['open', 'sesame'].join(' ');
const DP_KEY = reconnectKey(URI, DB, undefined);
const DP_HOUR_MS = 3_600_000;

/** Every answer that lets nobody in, and the reason the world's gate is told. */
const DP_TURNED_AWAY = [
  ['password required', { kind: 'password', why: 'required' }, 'required'],
  ['password wrong', { kind: 'password', why: 'wrong' }, 'wrong'],
  ['password locked', { kind: 'password', why: 'locked' }, 'locked'],
  ['refused busy', { kind: 'refused', why: 'busy' }, 'busy'],
  ['refused closed', { kind: 'refused', why: 'closed' }, 'closed'],
  ['refused other', { kind: 'refused', why: 'other' }, 'refused'],
  ['away', { kind: 'away' }, 'away'],
] as const satisfies ReadonlyArray<readonly [string, DoorOutcome, string]>;

/** connect() options of the world's own page in a browser. `order` lists the knocks (`door`) and
 *  the gate's events as they happen, each with the number of builds made by then. */
function dpOpts(overrides: Record<string, unknown> = {}) {
  const order: string[] = [];
  const events: WorldGateEvent[] = [];
  const pending: Array<{ resolve(outcome: DoorOutcome): void; reject(err: Error): void }> = [];
  const door = vi.fn((_given: DpGiven): Promise<DoorOutcome> => {
    order.push(`door, builds ${H.builds.length}`);
    return new Promise<DoorOutcome>((resolve, reject) => {
      pending.push({ resolve, reject });
    });
  });
  const opts = kindOpts('private', {
    signIn: 'off',
    door,
    onWorldGate: vi.fn((event: WorldGateEvent) => {
      order.push(`${event.kind}, builds ${H.builds.length}`);
      events.push(event);
    }),
    ...overrides,
  });
  /** Settle the knock at `index` (default: the newest) and let what follows run. */
  const knockAtIndex = (index: number) => {
    const knock = pending[index];
    if (knock === undefined) throw new Error(`no knock #${index} is waiting`);
    return knock;
  };
  const answer = async (outcome: DoorOutcome, index = pending.length - 1): Promise<void> => {
    knockAtIndex(index).resolve(outcome);
    await wgFlush();
  };
  const fail = async (message: string): Promise<void> => {
    knockAtIndex(pending.length - 1).reject(new Error(message));
    await wgFlush();
  };
  return { opts, door, order, events, answer, fail };
}

describe('connect(): the door of a friends server', { sequential: true }, () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    H.builds = [];
    H.renew = null;
    H.renewCalls = 0;
    H.startGuestClaimImpl = null;
    H.viewRows = {};
    H.rowCbs = {};
    H.rowEvents = {};
    H.builderThrows = false;
    H.beginSignIn = vi.fn(() => Promise.resolve({ kind: 'transient-error' }));
    H.oidcClients = 0;
    H.realOidc = false;
    sessionStorage.clear();
    localStorage.clear();
    lpw4WindowListeners = vi.spyOn(window, 'addEventListener') as unknown as MockInstance;
  });
  afterEach(() => {
    window.dispatchEvent(new Event('pagehide')); // tear the connection down: no stray rebuilds
    lpw4WindowListeners?.mockRestore();
    lpw4WindowListeners = undefined;
    vi.useRealTimers();
    sessionStorage.clear();
    localStorage.clear();
  });

  // --- no door ----------------------------------------------------------------------------------

  it('without a door the cold start builds at once and tells the gate nothing acs-18.4', async () => {
    const { opts, events } = dpOpts({ door: undefined });
    connect(opts);
    await settle();
    expect(H.builds).toHaveLength(1);
    expect(npBuild(0).token).toBeUndefined();
    expect(events).toEqual([]);
  });

  it('without a door a knock does nothing: no throw and no second build acs-18.4', async () => {
    const { opts, events } = dpOpts({ door: undefined });
    const handle = connect(opts);
    await settle();
    expect(() => {
      handle.knock();
      handle.knock(DP_TYPED);
    }).not.toThrow();
    await wgFlush();
    expect(H.builds).toHaveLength(1);
    expect(events).toEqual([]);
  });

  // --- the first knock --------------------------------------------------------------------------

  it('with a door nothing is built while the knock is in flight, however long it takes acs-18.1', async () => {
    const { opts, door } = dpOpts();
    const handle = connect(opts);
    await settle();
    expect(door).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(DP_HOUR_MS);
    expect(H.builds).toHaveLength(0);
    expect(handle.live()).toBeUndefined();
    expect(door).toHaveBeenCalledTimes(1);
  });

  it('the first knock of a tab that holds no token gives neither a token nor a password acs-18.1', async () => {
    const { opts, door } = dpOpts();
    connect(opts);
    await settle();
    expect(door.mock.calls).toStrictEqual([[{}]]);
  });

  it('the first knock of a tab that holds a token gives that token alone acs-18.4', async () => {
    sessionStorage.setItem(DP_KEY, DP_HELD);
    const { opts, door } = dpOpts();
    connect(opts);
    await settle();
    expect(door.mock.calls).toStrictEqual([[{ token: DP_HELD }]]);
  });

  it('a stored value that is not shaped like a token is not sent to the door acs-18.4', async () => {
    sessionStorage.setItem(DP_KEY, 'not a token');
    const { opts, door } = dpOpts();
    connect(opts);
    await settle();
    expect(door.mock.calls).toStrictEqual([[{}]]);
  });

  // --- let in -----------------------------------------------------------------------------------

  it('a pass with a token builds once with that token acs-18.1', async () => {
    const { opts, answer } = dpOpts();
    connect(opts);
    await settle();
    await answer({ kind: 'enter', token: DP_MINTED });
    expect(H.builds).toHaveLength(1);
    expect(callsOf(npBuild(0), 'withToken').map((call) => call.args)).toEqual([[DP_MINTED]]);
  });

  it('a pass with a token keeps it in the tab and writes nothing to the device acs-18.3', async () => {
    const deviceWrites = vi.spyOn(localStorage, 'setItem');
    try {
      const { opts, answer } = dpOpts();
      connect(opts);
      await settle();
      await answer({ kind: 'enter', token: DP_MINTED });
      expect(sessionStorage.getItem(DP_KEY)).toBe(DP_MINTED);
      expect(deviceWrites).not.toHaveBeenCalled();
      expect(entriesOf(localStorage)).toEqual({});
    } finally {
      deviceWrites.mockRestore();
    }
  });

  it('a pass with no token builds once with no token in a tab that holds none acs-18.4', async () => {
    const { opts, answer } = dpOpts();
    connect(opts);
    await settle();
    await answer({ kind: 'enter' });
    expect(H.builds).toHaveLength(1);
    expect(npBuild(0).token).toBeUndefined();
  });

  it('a pass with no token builds once with the token the tab held acs-18.4', async () => {
    sessionStorage.setItem(DP_KEY, DP_HELD);
    const { opts, answer } = dpOpts();
    connect(opts);
    await settle();
    await answer({ kind: 'enter' });
    expect(H.builds).toHaveLength(1);
    expect(npBuild(0).token).toBe(DP_HELD);
  });

  it('the gate hears door-asked before the knock and door-passed before the build acs-18.1', async () => {
    const { opts, order, answer } = dpOpts();
    connect(opts);
    await settle();
    await answer({ kind: 'enter', token: DP_MINTED });
    expect(order).toEqual(['door-asked, builds 0', 'door, builds 0', 'door-passed, builds 0']);
    expect(H.builds).toHaveLength(1);
  });

  it('a link that drops after the pass is rebuilt by the ladder with no second knock acs-18.4', async () => {
    const { opts, door, answer } = dpOpts();
    connect(opts);
    await settle();
    await answer({ kind: 'enter', token: DP_MINTED });
    wgOpen(npBuild(0), { account: [wgAccount()] }, DP_MINTED);
    await wgFlush();
    expect(opts.onReady, 'precondition: the link was live').toHaveBeenCalledTimes(1);
    npBuild(0).onDisconnect?.();
    await nextAttempt();
    expect(handedTokens()).toEqual([DP_MINTED, DP_MINTED]);
    expect(door).toHaveBeenCalledTimes(1);
  });

  // --- turned away ------------------------------------------------------------------------------

  it.each(
    DP_TURNED_AWAY,
  )('a door that answers %s is reported once, with no build and no second knock in an hour acs-18.2', async (_label, outcome, why) => {
    const { opts, door, events, answer } = dpOpts();
    connect(opts);
    await settle();
    await answer(outcome);
    await vi.advanceTimersByTimeAsync(DP_HOUR_MS);
    expect(events).toEqual([{ kind: 'door-asked' }, { kind: 'door', why }]);
    expect(H.builds).toHaveLength(0);
    expect(door).toHaveBeenCalledTimes(1);
  });

  it('a door that rejects is reported as away, with no build and no second knock in an hour acs-18.2', async () => {
    const { opts, door, events, fail } = dpOpts();
    connect(opts);
    await settle();
    await fail('no answer');
    await vi.advanceTimersByTimeAsync(DP_HOUR_MS);
    expect(events).toEqual([{ kind: 'door-asked' }, { kind: 'door', why: 'away' }]);
    expect(H.builds).toHaveLength(0);
    expect(door).toHaveBeenCalledTimes(1);
  });

  // --- the player's knock -----------------------------------------------------------------------

  it('the player`s knock gives the door the password typed, and a right one builds with the door`s token acs-18.1', async () => {
    const { opts, door, answer } = dpOpts();
    const handle = connect(opts);
    await settle();
    await answer({ kind: 'password', why: 'required' });
    handle.knock(DP_TYPED);
    await settle();
    expect(door.mock.calls).toStrictEqual([[{}], [{ password: DP_TYPED }]]);
    expect(H.builds, 'nothing before the answer').toHaveLength(0);
    await answer({ kind: 'enter', token: DP_MINTED });
    expect(handedTokens()).toEqual([DP_MINTED]);
  });

  it('the player`s knock carries the tab`s token beside the password acs-18.1', async () => {
    sessionStorage.setItem(DP_KEY, DP_HELD);
    const { opts, door, answer } = dpOpts();
    const handle = connect(opts);
    await settle();
    await answer({ kind: 'password', why: 'required' });
    handle.knock(DP_TYPED);
    await settle();
    expect(door.mock.calls[1]).toStrictEqual([{ token: DP_HELD, password: DP_TYPED }]);
  });

  it('a knock with no password asks an unanswered door once more acs-18.2', async () => {
    const { opts, door, events, answer } = dpOpts();
    const handle = connect(opts);
    await settle();
    await answer({ kind: 'away' });
    handle.knock();
    await settle();
    expect(door.mock.calls).toStrictEqual([[{}], [{}]]);
    await answer({ kind: 'refused', why: 'busy' });
    expect(events).toEqual([
      { kind: 'door-asked' },
      { kind: 'door', why: 'away' },
      { kind: 'door-asked' },
      { kind: 'door', why: 'busy' },
    ]);
  });

  it('a knock while another is in flight is ignored, and one after its answer is not acs-18.2', async () => {
    const { opts, door, answer } = dpOpts();
    const handle = connect(opts);
    await settle();
    await answer({ kind: 'password', why: 'required' });
    handle.knock(DP_TYPED);
    handle.knock(DP_TYPED);
    await settle();
    expect(door, 'the first knock and one of the two').toHaveBeenCalledTimes(2);
    await answer({ kind: 'password', why: 'wrong' });
    expect(door, 'the ignored knock is not kept for later').toHaveBeenCalledTimes(2);
    handle.knock(DP_TYPED);
    await settle();
    expect(door).toHaveBeenCalledTimes(3);
  });

  it('a knock after the pass asks nothing and builds nothing acs-18.1', async () => {
    const { opts, door, events, answer } = dpOpts();
    const handle = connect(opts);
    await settle();
    await answer({ kind: 'enter', token: DP_MINTED });
    handle.knock(DP_TYPED);
    await wgFlush();
    expect(door).toHaveBeenCalledTimes(1);
    expect(H.builds).toHaveLength(1);
    expect(events).toEqual([{ kind: 'door-asked' }, { kind: 'door-passed' }]);
  });

  // --- nothing goes round the door --------------------------------------------------------------

  const DP_ROUND = [
    ['reconnectNow', (handle: ReturnType<typeof connect>) => handle.reconnectNow()],
    ['continueAnonymously', (handle: ReturnType<typeof connect>) => handle.continueAnonymously()],
    [
      'a page restored from the back-forward cache',
      () => lpw4OwnPageShow()(Object.assign(new Event('pageshow'), { persisted: true })),
    ],
  ] as const;

  it.each(
    DP_ROUND,
  )('%s builds nothing while the first knock is in flight, and the pass then builds once acs-18.1', async (_label, press) => {
    const { opts, door, answer } = dpOpts();
    const handle = connect(opts);
    await settle();
    press(handle);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(H.builds).toHaveLength(0);
    expect(door).toHaveBeenCalledTimes(1);
    await answer({ kind: 'enter', token: DP_MINTED });
    expect(handedTokens()).toEqual([DP_MINTED]);
  });

  it.each(
    DP_ROUND,
  )('%s builds nothing and knocks no more once the door asked for a password acs-18.2', async (_label, press) => {
    const { opts, door, answer } = dpOpts();
    const handle = connect(opts);
    await settle();
    await answer({ kind: 'password', why: 'required' });
    press(handle);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(H.builds).toHaveLength(0);
    expect(door).toHaveBeenCalledTimes(1);
  });

  // The same in a tab that holds a token: having one is not a pass.
  it.each(
    DP_ROUND,
  )('%s in a tab that holds a token builds nothing while the first knock is in flight, and the pass then builds once acs-18.4', async (_label, press) => {
    sessionStorage.setItem(DP_KEY, DP_HELD);
    const { opts, door, answer } = dpOpts();
    const handle = connect(opts);
    await settle();
    press(handle);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(H.builds).toHaveLength(0);
    expect(door.mock.calls).toStrictEqual([[{ token: DP_HELD }]]);
    await answer({ kind: 'enter' });
    expect(handedTokens()).toEqual([DP_HELD]);
  });

  it.each(
    DP_ROUND,
  )('%s in a tab that holds a token builds nothing and knocks no more once the door asked for a password acs-18.4', async (_label, press) => {
    sessionStorage.setItem(DP_KEY, DP_HELD);
    const { opts, door, answer } = dpOpts();
    const handle = connect(opts);
    await settle();
    await answer({ kind: 'password', why: 'required' });
    press(handle);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(H.builds).toHaveLength(0);
    expect(door.mock.calls).toStrictEqual([[{ token: DP_HELD }]]);
  });

  // --- what is kept and said--------------------------------------------------------------------

  describe('keeps the password and the token to itself', () => {
    let consoleSpies: MockInstance[] = [];
    let writeSpies: MockInstance[] = [];
    beforeEach(() => {
      consoleSpies = (['log', 'info', 'warn', 'error', 'debug'] as const).map(
        (level) =>
          vi.spyOn(console, level).mockImplementation(() => undefined) as unknown as MockInstance,
      );
      writeSpies = [sessionStorage, localStorage].map(
        (area) => vi.spyOn(area, 'setItem') as unknown as MockInstance,
      );
    });
    afterEach(() => {
      for (const spy of [...consoleSpies, ...writeSpies]) spy.mockRestore();
    });

    /** No console call, no storage write, no gate event and no error report holds the password. */
    function expectPasswordKept(d: ReturnType<typeof dpOpts>): void {
      for (const spy of consoleSpies) expect(spy).not.toHaveBeenCalled();
      const written = JSON.stringify(writeSpies.map((spy) => spy.mock.calls));
      expect(written).not.toContain(DP_TYPED);
      expect(JSON.stringify(d.events)).not.toContain(DP_TYPED);
      expect(JSON.stringify((d.opts.onError as unknown as Mock).mock.calls)).not.toContain(
        DP_TYPED,
      );
    }

    it.each([
      ...DP_TURNED_AWAY,
      ['enter', { kind: 'enter', token: DP_MINTED }, undefined],
    ] as const)('a typed password the door answers with %s is logged, stored and reported nowhere acs-18.3', async (_label, outcome, why) => {
      const d = dpOpts();
      const handle = connect(d.opts);
      await settle();
      await d.answer({ kind: 'password', why: 'required' });
      handle.knock(DP_TYPED);
      await settle();
      expect(d.door.mock.calls[1]?.[0].password, 'the door got it').toBe(DP_TYPED);
      await d.answer(outcome);
      expect(d.events.at(-1)).toEqual(
        why === undefined ? { kind: 'door-passed' } : { kind: 'door', why },
      );
      expectPasswordKept(d);
      expect(JSON.stringify(d.events), 'nor does the gate hear the token').not.toContain(DP_MINTED);
    });

    it('a door that rejects with the password in its message leaves it in no log, store or report acs-18.3', async () => {
      const d = dpOpts();
      const handle = connect(d.opts);
      await settle();
      await d.answer({ kind: 'password', why: 'required' });
      handle.knock(DP_TYPED);
      await settle();
      await d.fail(`could not send ${DP_TYPED}`);
      expect(d.events.at(-1)).toEqual({ kind: 'door', why: 'away' });
      expectPasswordKept(d);
    });
  });
});
