// @vitest-environment happy-dom
/**
 * connection.test.ts (R-rb-128-E1): re-join after cancel_account_deletion, and a claim-flow join
 * that surfaces its failures.
 *
 * WHEN my_account returns to Active after cancel_account_deletion THE CLIENT SHALL re-issue
 * joinGame, and the claim-flow join SHALL surface failures instead of swallowing them.
 *
 * Four surfaces, each driven through its own door:
 *   E1-DECIDE   the pure decision `shouldRejoinAfterAccountChange` (truth table).
 *   E1-REJOIN   the REAL connect() with the SDK builder mocked: my_account rows delivered through
 *               the captured onInsert callbacks (a view delivers an update as an insert).
 *   E1-JOIN     `Connection.join()`: the one surfaced-failure join the claim flow calls.
 *   E1-MAIN     main.ts (comment-stripped source): applyClaim's join effect goes through
 *               `conn?.join()` and no direct joinGame call remains.
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest';
import { writeAuthKind } from './authToken';
import { claimCode } from './claimCode';
import { type ConnectionOptions, connect, shouldRejoinAfterAccountChange } from './connection';
import type { RenewalOutcome } from './credentialDecision';
import { AuthoritativeStore } from './store';
import { INITIAL_SCOPE, PREFETCH_TILES, syncScope, wantedZones } from './worldScope';

type Cb = (...args: unknown[]) => void;
/** One `subscriptionBuilder().subscribe(...)` call on either connection object. */
interface SubRec {
  /** The base set's string list, one world-scope query string, or the protocol gate's string. */
  query: readonly string[] | string | undefined;
  onApplied?: Cb;
  onError?: Cb;
  /** What the handle's `isActive()` answers; a test sets it when it applies the set. */
  active: boolean;
  unsubscribes: number;
}
interface BuildRec {
  token: unknown;
  onConnect?: Cb;
  onConnectError?: Cb;
  onDisconnect?: Cb;
  onApplied?: Cb;
  readonly joinGame: ReturnType<typeof vi.fn>;
  readonly completeGuestClaim: ReturnType<typeof vi.fn>;
  readonly startGuestClaim: ReturnType<typeof vi.fn>;
  /** Every subscribe call, in order: the base set first. The protocol gate is not among them. */
  readonly subs: SubRec[];
  readonly disconnect: ReturnType<typeof vi.fn>;
  /** The query strings handed to the applied-snapshot subscription (conn0's builder). */
  queries?: readonly string[];
  /**
   * The `module_info` subscribes (the protocol gate), recorded apart from `subs`. The harness
   * applies each, over this build's `moduleInfo` cache, as soon as the onConnect that opened it
   * returns (the real SDK's answer arrives a round trip later).
   */
  readonly gate: SubRec[];
  /** This build's `module_info` cache (default: one row that admits protocol 1). */
  readonly moduleInfo: ModuleInfoFake;
  /**
   * The `config` subscribes (the content check), recorded apart from `gate` and `subs`. Unless
   * `holdContentGate`, the harness applies each, over this build's `config` cache, as soon as the
   * `module_info` applied callback that opened it returns.
   */
  readonly contentGate: SubRec[];
  /** Leave this build's content gate unanswered. */
  holdContentGate: boolean;
  /** This build's `config` cache (default: one row of content version 1). */
  readonly config: ConfigFake;
  /** Every subscribe on either connection object (the built one, or the one handed to
   *  onConnect), in the order issued, whichever list it joined. */
  readonly issued: SubRec[];
}
interface ConfigRow {
  id: number;
  contentVersion: number;
  ownerIdentity: unknown;
}
/** The SDK's `db.config` of one build: its cached rows and the row handlers registered on it. */
interface ConfigFake {
  rows: ConfigRow[];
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
/** The SDK's `db.moduleInfo` of one build: its cached rows and the row handlers registered on it. */
interface ModuleInfoFake {
  rows: ModuleInfoRow[];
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
  /** Per-table registered row callbacks, one entry per build (wireTables runs once per build). */
  rowCbs: {} as Record<string, Cb[]>,
  /** Per-table registered onUpdate callbacks, one entry per build; called as (ctx, old, new). */
  updCbs: {} as Record<string, Cb[]>,
  /** What the OIDC client's beginSignIn answers; null: a transient error. */
  begin: null as null | (() => Promise<{ kind: string; authorizationUrl?: string }>),
}));

vi.mock('../module_bindings', () => {
  const tableFor = (name: string) =>
    new Proxy(
      {},
      {
        get: (_t, k) => {
          if (k === 'iter') return () => [][Symbol.iterator]();
          return (cb: Cb) => {
            if (k === 'onInsert' || k === 'onDelete') {
              H.rowCbs[name] = [...(H.rowCbs[name] ?? []), cb];
            }
            if (k === 'onUpdate') {
              H.updCbs[name] = [...(H.updCbs[name] ?? []), cb];
            }
          };
        },
      },
    );
  return {
    DbConnection: {
      builder: () => {
        // The build's `module_info` cache, one admitting row by default; the same table
        // whichever connection object (the built one, or the one handed to onConnect) reads it.
        const mi: ModuleInfoFake = {
          rows: [{ id: 0, protocol: 1, minClientProtocol: 1 }],
          insert: [],
          update: [],
          delete: [],
          table: {},
        };
        Object.assign(mi.table, {
          iter: () => mi.rows[Symbol.iterator](),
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
        // client is built with); the same table on both connection objects.
        const cfg: ConfigFake = {
          rows: [
            { id: 0, contentVersion: 1, ownerIdentity: { toHexString: () => 'ee'.repeat(32) } },
          ],
          insert: [],
          update: [],
          delete: [],
          table: {},
        };
        Object.assign(cfg.table, {
          iter: () => [...cfg.rows][Symbol.iterator](),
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
          joinGame: vi.fn(() => Promise.resolve()),
          completeGuestClaim: vi.fn(() => Promise.resolve()),
          startGuestClaim: vi.fn(() => Promise.resolve()),
          subs: [],
          disconnect: vi.fn(),
          gate: [],
          moduleInfo: mi,
          contentGate: [],
          holdContentGate: false,
          config: cfg,
          issued: [],
        };
        H.builds.push(rec);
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
                    : tableFor(String(name)),
            },
          ),
          reducers: {
            joinGame: rec.joinGame,
            completeGuestClaim: rec.completeGuestClaim,
            startGuestClaim: rec.startGuestClaim,
          },
          // conn0's recording builder: a subscribe on the built object joins `rec.issued` and the
          // lists it picks, as one on the connection handed to onConnect does (in the SDK the two
          // are the same object). `conn0` is a function declaration, read only when called.
          subscriptionBuilder: () => conn0(rec).subscriptionBuilder(),
          // The built object and the one handed to onConnect share one disconnect, as in the SDK.
          disconnect: rec.disconnect,
        };
        const b = {
          withUri: () => b,
          withDatabaseName: () => b,
          withConfirmedReads: () => b,
          withToken: (t: unknown) => {
            rec.token = t;
            return b;
          },
          // The harness applies every `module_info` set this onConnect opened, over the cache, as
          // soon as it returns (the real SDK's answer arrives a round trip later), so a test's
          // onConnect-then-applied sequence drives an admitted build.
          onConnect: (cb: Cb) => {
            rec.onConnect = (...args: unknown[]) => {
              const before = rec.gate.length;
              cb(...args);
              for (const gate of rec.gate.slice(before)) {
                gate.active = true;
                gate.onApplied?.({});
              }
            };
            return b;
          },
          onConnectError: (cb: Cb) => {
            rec.onConnectError = cb;
            return b;
          },
          onDisconnect: (cb: Cb) => {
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

vi.mock('./oidc', () => ({
  createOidcClient: () => ({
    consumeReturnLeg: () => false,
    beginSignIn: () =>
      H.begin === null ? Promise.resolve({ kind: 'transient-error' }) : H.begin(),
    renewOrExchange: () => {
      if (H.renew === null) throw new Error('renewOrExchange reached with no scripted outcome');
      return H.renew();
    },
  }),
}));

const URI = 'ws://test.invalid';
const DB = 'mr-test';
const ID = { toHexString: () => 'cd'.repeat(32) };

function makeOpts(): ConnectionOptions & Record<string, ReturnType<typeof vi.fn>> {
  return {
    uri: URI,
    db: DB,
    store: new AuthoritativeStore(200),
    // The OIDC mode: the account builds the bootAccount cases drive are reachable only in it.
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

const settle = () => vi.advanceTimersByTimeAsync(0);
/**
 * Let the rebuild after a drop of a connected link fire (1000 ms after the drop) and stop before
 * that build's 30 000 ms attempt budget runs out, so the build it makes is still the newest.
 */
const nextAttempt = () => vi.advanceTimersByTimeAsync(30_000);

/** The connection object handed to onConnect: its subscriptionBuilder, reducers, the
 *  `module_info` table the protocol gate reads and the `config` table the content check reads. */
function conn0(rec: BuildRec) {
  // A fresh builder per call, as the SDK gives: every subscribe is its own handle with its own
  // callbacks. The protocol gate's `module_info` subscribe goes to `rec.gate`, the content check's
  // `config` subscribe to `rec.contentGate`; of the others, the first is the base set
  // (`rec.onApplied`, `rec.queries`) and the rest are the world scope's. Which list a subscribe
  // joins is decided when it is issued; every subscribe also joins `rec.issued`. `unsubscribe`
  // throws on a second call, as the SDK's does. Every `config` set a `module_info` applied callback
  // opens is applied as soon as that callback returns, unless the build holds its content gate.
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
        rec.issued.push(sub);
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
  return {
    subscriptionBuilder,
    disconnect: rec.disconnect,
    db: {
      moduleInfo: rec.moduleInfo.table,
      module_info: rec.moduleInfo.table,
      config: rec.config.table,
    },
    reducers: {
      joinGame: rec.joinGame,
      completeGuestClaim: rec.completeGuestClaim,
      startGuestClaim: rec.startGuestClaim,
    },
  };
}

/** A `my_account` view row as the SDK delivers it (rowConvert.SdkAccountRow). */
function accountRow(tag: string, identity: { toHexString(): string } = ID) {
  return {
    identity,
    authIssuer: 'https://issuer.invalid',
    createdAtMs: 1n,
    lastLoginAtMs: 2n,
    status: { tag },
    deletionRequestedAtMs: undefined,
    claimedFrom: undefined,
    claimedAtMs: undefined,
    terminalAtMs: undefined,
  };
}

/** Deliver one my_account row through build `buildIdx`'s captured onInsert callback, with NO
 *  await: whatever the handler does synchronously has happened when this returns. */
function fireAccount(tag: string, buildIdx = 0, identity: { toHexString(): string } = ID): void {
  const cb = H.rowCbs.my_account?.[buildIdx];
  if (cb === undefined) throw new Error('no my_account onInsert handler was registered');
  cb({}, accountRow(tag, identity));
}

/** fireAccount, then let the microtasks (batch flush, rejection routing) settle. */
async function insertAccount(
  tag: string,
  buildIdx = 0,
  identity: { toHexString(): string } = ID,
): Promise<void> {
  fireAccount(tag, buildIdx, identity);
  await settle();
}

/** Deliver one my_account row through build `buildIdx`'s captured onUpdate callback
 *  (called as (ctx, oldRow, newRow)), then settle. */
async function updateAccount(tag: string, oldTag: string, buildIdx = 0): Promise<void> {
  const cb = H.updCbs.my_account?.[buildIdx];
  if (cb === undefined) throw new Error('no my_account onUpdate handler was registered');
  cb({}, accountRow(oldTag), accountRow(tag));
  await settle();
}

/** Anon build driven through onConnect -> onApplied (joinGame call #1 happens in onApplied). */
async function bootAnon(opts: ConnectionOptions) {
  const handle = connect(opts);
  await settle();
  const b = H.builds[0];
  b.onConnect?.(conn0(b), ID, 'anon-tok');
  b.onApplied?.();
  return { handle, b };
}

/** Account-kind build (credential.kind 'account'), driven through onConnect -> onApplied. */
async function bootAccount(opts: ConnectionOptions) {
  writeAuthKind(globalThis, URI, DB, 'account');
  H.renew = () => Promise.resolve({ kind: 'ok', token: 'acct-jwt' });
  const handle = connect(opts);
  await settle();
  const b = H.builds[0];
  b.onConnect?.(conn0(b), ID, 'acct-jwt');
  b.onApplied?.();
  return { handle, b };
}

/** The onError calls that came from the join path (other `where`s, e.g. 'link', are ignored). */
const joinErrors = (opts: ConnectionOptions): unknown[][] =>
  (opts.onError as unknown as Mock).mock.calls.filter((c) => c[0] === 'join');

describe('E1-DECIDE shouldRejoinAfterAccountChange (pure decision)', () => {
  it('E1-DECIDE-01 PendingDeletion -> Active with no outstanding claim code re-joins', () => {
    expect(shouldRejoinAfterAccountChange('PendingDeletion', 'Active', false)).toBe(true);
  });

  it('E1-DECIDE-02 an undefined previous status (initial snapshot) never re-joins: onApplied owns that join', () => {
    expect(shouldRejoinAfterAccountChange(undefined, 'Active', false)).toBe(false);
  });

  it('E1-DECIDE-03 Active -> Active never re-joins', () => {
    expect(shouldRejoinAfterAccountChange('Active', 'Active', false)).toBe(false);
  });

  it('E1-DECIDE-04 PendingDeletion -> PendingDeletion never re-joins', () => {
    expect(shouldRejoinAfterAccountChange('PendingDeletion', 'PendingDeletion', false)).toBe(false);
  });

  it('E1-DECIDE-05 Active -> PendingDeletion never re-joins', () => {
    expect(shouldRejoinAfterAccountChange('Active', 'PendingDeletion', false)).toBe(false);
  });

  it('E1-DECIDE-06 an unconsumed claim code vetoes the re-join (it is never a second veto bypass)', () => {
    expect(shouldRejoinAfterAccountChange('PendingDeletion', 'Active', true)).toBe(false);
  });

  it('E1-DECIDE-07 PendingDeletion -> an unknown or terminal tag never re-joins', () => {
    expect(shouldRejoinAfterAccountChange('PendingDeletion', 'Deleted', false)).toBe(false);
    expect(shouldRejoinAfterAccountChange('PendingDeletion', 'SomethingNew', false)).toBe(false);
  });

  it('E1-DECIDE-08 only the exact PendingDeletion -> Active edge (and no veto) is true, over the whole tag grid', () => {
    const tags = [undefined, 'Active', 'PendingDeletion', 'Deleted', 'active', ''] as const;
    const nexts = ['Active', 'PendingDeletion', 'Deleted', 'active', ''] as const;
    for (const prev of tags) {
      for (const next of nexts) {
        for (const veto of [false, true]) {
          const want = prev === 'PendingDeletion' && next === 'Active' && !veto;
          expect(
            shouldRejoinAfterAccountChange(prev, next, veto),
            `prev=${String(prev)} next=${next} veto=${veto}`,
          ).toBe(want);
        }
      }
    }
  });
});

describe('E1-REJOIN connect() re-issues joinGame when my_account returns to Active', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    H.builds = [];
    H.renew = null;
    H.rowCbs = {};
    H.updCbs = {};
    sessionStorage.clear();
    localStorage.clear();
  });
  afterEach(() => {
    window.dispatchEvent(new Event('pagehide')); // tear the connection down: no stray rebuilds
    vi.useRealTimers();
  });

  // Kills a re-join that sends a client-chosen name (the server's set name would lose to it).
  it('E1-REJOIN-01 PendingDeletion then Active re-issues joinGame exactly once more, offering no name', async () => {
    const opts = makeOpts();
    const { b } = await bootAnon(opts);
    expect(b.joinGame, 'onApplied owns join #1').toHaveBeenCalledTimes(1);

    await insertAccount('PendingDeletion');
    expect(b.joinGame, 'entering PendingDeletion must not join').toHaveBeenCalledTimes(1);

    await insertAccount('Active');
    expect(b.joinGame).toHaveBeenCalledTimes(2);
    expect(b.joinGame).toHaveBeenLastCalledWith({ name: '' });
    expect(joinErrors(opts)).toEqual([]);
  });

  it('E1-REJOIN-02 the first-ever Active row after applied (no previous status) does not re-join', async () => {
    const { b } = await bootAnon(makeOpts());
    await insertAccount('Active');
    expect(b.joinGame).toHaveBeenCalledTimes(1);
  });

  it('E1-REJOIN-03 PendingDeletion then PendingDeletion does not re-join', async () => {
    const { b } = await bootAnon(makeOpts());
    await insertAccount('PendingDeletion');
    await insertAccount('PendingDeletion');
    expect(b.joinGame).toHaveBeenCalledTimes(1);
  });

  it('E1-REJOIN-04 Active then Active does not re-join', async () => {
    const { b } = await bootAnon(makeOpts());
    await insertAccount('Active');
    await insertAccount('Active');
    expect(b.joinGame).toHaveBeenCalledTimes(1);
  });

  it('E1-REJOIN-05 an Active row repeated after the re-join does not join again, and a second cancel cycle joins again', async () => {
    const { b } = await bootAnon(makeOpts());
    await insertAccount('PendingDeletion');
    await insertAccount('Active');
    expect(b.joinGame).toHaveBeenCalledTimes(2);

    await insertAccount('Active');
    expect(b.joinGame, 'a repeated Active is not a new edge').toHaveBeenCalledTimes(2);

    await insertAccount('PendingDeletion');
    await insertAccount('Active');
    expect(b.joinGame, 'each cancel is its own edge').toHaveBeenCalledTimes(3);
  });

  it('E1-REJOIN-06 an unconsumed claim code on an account build vetoes the re-join', async () => {
    claimCode.mint(globalThis, URI, DB);
    const { b } = await bootAccount(makeOpts());
    expect(b.joinGame, 'the account-build join veto holds on onApplied').not.toHaveBeenCalled();

    await insertAccount('PendingDeletion');
    await insertAccount('Active');
    expect(b.joinGame, 'the re-join is not a second veto bypass').not.toHaveBeenCalled();
  });

  it('E1-REJOIN-07 the same account build with NO claim code does re-join (the veto test is not vacuous)', async () => {
    const { b } = await bootAccount(makeOpts());
    expect(b.joinGame).toHaveBeenCalledTimes(1);

    await insertAccount('PendingDeletion');
    await insertAccount('Active');
    expect(b.joinGame).toHaveBeenCalledTimes(2);
    expect(b.joinGame).toHaveBeenLastCalledWith({ name: '' });
  });

  it('E1-REJOIN-08 a rejected re-join surfaces through the same catch as onApplied: onError("join", message)', async () => {
    const opts = makeOpts();
    const { b } = await bootAnon(opts);
    b.joinGame.mockImplementation(() => Promise.reject(new Error('boom')));

    await insertAccount('PendingDeletion');
    await insertAccount('Active');
    expect(b.joinGame).toHaveBeenCalledTimes(2);
    expect(joinErrors(opts)).toEqual([['join', 'boom']]);
  });

  it('E1-REJOIN-09 a rejected re-join with "already joined" is benign (the player stayed connected through the cancel)', async () => {
    const opts = makeOpts();
    const { b } = await bootAnon(opts);
    b.joinGame.mockImplementation(() => Promise.reject(new Error('already joined')));

    await insertAccount('PendingDeletion');
    await insertAccount('Active');
    expect(b.joinGame).toHaveBeenCalledTimes(2);
    expect(joinErrors(opts)).toEqual([]);
  });

  it('E1-REJOIN-10 after a reconnect the re-join goes out on the CURRENT connection, not the dropped one', async () => {
    const { b: b0 } = await bootAnon(makeOpts());
    b0.onDisconnect?.();
    await nextAttempt();
    expect(H.builds).toHaveLength(2);
    const b1 = H.builds[1];
    b1.onConnect?.(conn0(b1), ID, 'anon-tok');
    b1.onApplied?.();
    expect(b1.joinGame, 'the rebuilt connection joins on its own applied').toHaveBeenCalledTimes(1);
    expect(b0.joinGame).toHaveBeenCalledTimes(1);

    await insertAccount('PendingDeletion', 1);
    await insertAccount('Active', 1);
    expect(b1.joinGame).toHaveBeenCalledTimes(2);
    expect(b1.joinGame).toHaveBeenLastCalledWith({ name: '' });
    expect(b0.joinGame, 'the dropped connection must never be reused').toHaveBeenCalledTimes(1);
  });

  it('E1-REJOIN-11 the Active half arriving through onUpdate re-joins exactly once', async () => {
    const { b } = await bootAnon(makeOpts());
    await insertAccount('PendingDeletion');
    expect(b.joinGame).toHaveBeenCalledTimes(1);

    await updateAccount('Active', 'PendingDeletion');
    expect(b.joinGame).toHaveBeenCalledTimes(2);
    expect(b.joinGame).toHaveBeenLastCalledWith({ name: '' });
  });

  it("E1-REJOIN-12 a row for a FOREIGN identity never re-joins, even when it is the Active edge over this player's PendingDeletion", async () => {
    const foreign = { toHexString: () => 'ab'.repeat(32) };
    const { b } = await bootAnon(makeOpts());
    await insertAccount('PendingDeletion');
    await insertAccount('Active', 0, foreign);
    expect(b.joinGame).toHaveBeenCalledTimes(1);
  });

  it('E1-REJOIN-13 any previous status other than PendingDeletion (unknown or terminal tags) never re-joins on Active', async () => {
    const { b } = await bootAnon(makeOpts());
    for (const tag of ['Deleted', 'SomethingNew', 'active', '']) {
      await insertAccount(tag);
      await insertAccount('Active');
      expect(b.joinGame, `${JSON.stringify(tag)} -> Active`).toHaveBeenCalledTimes(1);
    }
  });

  it('E1-REJOIN-14 a superseded build delivering the Active row never joins, on itself or on the current build', async () => {
    const { b: b0 } = await bootAnon(makeOpts());
    b0.onDisconnect?.();
    await nextAttempt();
    const b1 = H.builds[1];
    b1.onConnect?.(conn0(b1), ID, 'anon-tok');
    b1.onApplied?.();
    expect(b1.joinGame).toHaveBeenCalledTimes(1);

    await insertAccount('PendingDeletion', 1);
    await insertAccount('Active', 0);
    expect(b0.joinGame, 'a dead socket must not join').toHaveBeenCalledTimes(1);
    expect(b1.joinGame, 'a stale delivery must not join the current build').toHaveBeenCalledTimes(
      1,
    );

    // The stale delivery did not consume the edge: the current build's own Active still joins.
    await insertAccount('Active', 1);
    expect(b1.joinGame).toHaveBeenCalledTimes(2);
    expect(b0.joinGame).toHaveBeenCalledTimes(1);
  });

  it('E1-REJOIN-15 the re-join is logged to onSend exactly once (not raw, not double-wrapped)', async () => {
    const onSend = vi.fn();
    const { b } = await bootAnon({ ...makeOpts(), onSend } as ConnectionOptions);
    expect(b.joinGame).toHaveBeenCalledTimes(1);
    onSend.mockClear();

    await insertAccount('PendingDeletion');
    await insertAccount('Active');
    expect(b.joinGame).toHaveBeenCalledTimes(2);
    expect(onSend.mock.calls).toEqual([['joinGame', [{ name: '' }]]]);
  });

  it('E1-REJOIN-16 a claim code minted mid-session vetoes the re-join, and clearing it lifts the veto', async () => {
    const { b } = await bootAnon(makeOpts());
    expect(b.joinGame).toHaveBeenCalledTimes(1);

    claimCode.mint(globalThis, URI, DB);
    await insertAccount('PendingDeletion');
    await insertAccount('Active');
    expect(b.joinGame, 'the veto is read fresh per edge').toHaveBeenCalledTimes(1);

    claimCode.clear(globalThis, URI, DB);
    await insertAccount('PendingDeletion');
    await insertAccount('Active');
    expect(b.joinGame).toHaveBeenCalledTimes(2);
  });

  it('E1-REJOIN-17 the mid-grace reconnect: a rejected first join, a drop, a PendingDeletion snapshot, then Active re-joins once', async () => {
    const opts = makeOpts();
    const handle = connect(opts);
    await settle();
    const b0 = H.builds[0];
    b0.joinGame.mockImplementation(() => Promise.reject(new Error('account pending deletion')));
    b0.onConnect?.(conn0(b0), ID, 'anon-tok');
    b0.onApplied?.();
    await settle();
    expect(joinErrors(opts)).toEqual([['join', 'account pending deletion']]);

    b0.onDisconnect?.();
    await nextAttempt();
    expect(H.builds).toHaveLength(2);
    const b1 = H.builds[1];
    b1.onConnect?.(conn0(b1), ID, 'anon-tok');
    b1.onApplied?.();
    expect(b1.joinGame, 'the rebuilt connection joins on its own applied').toHaveBeenCalledTimes(1);

    await insertAccount('PendingDeletion', 1);
    expect(b1.joinGame, 'the snapshot row has no previous status').toHaveBeenCalledTimes(1);

    await insertAccount('Active', 1);
    expect(b1.joinGame).toHaveBeenCalledTimes(2);
    expect(b1.joinGame).toHaveBeenLastCalledWith({ name: '' });
    expect(b0.joinGame).toHaveBeenCalledTimes(1);
    expect(handle.linkFrozen()).toBe(false);
  });

  it('E1-REJOIN-18 the re-join is issued synchronously with the Active delivery, before any await', async () => {
    const { b } = await bootAnon(makeOpts());
    await insertAccount('PendingDeletion');
    expect(b.joinGame).toHaveBeenCalledTimes(1);

    fireAccount('Active');
    expect(b.joinGame, 'no microtask deferral').toHaveBeenCalledTimes(2);
    await settle();
    expect(b.joinGame).toHaveBeenCalledTimes(2);
  });
});

describe('E1-JOIN Connection.join() surfaces failures', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    H.builds = [];
    H.renew = null;
    H.rowCbs = {};
    H.updCbs = {};
    sessionStorage.clear();
    localStorage.clear();
  });
  afterEach(() => {
    window.dispatchEvent(new Event('pagehide'));
    vi.useRealTimers();
  });

  // Kills a Connection.join() that sends a client-chosen name instead of the empty one.
  it('E1-JOIN-01 on a live link join() calls joinGame offering no name and reports nothing on success', async () => {
    const opts = makeOpts();
    const { handle, b } = await bootAnon(opts);
    expect(b.joinGame).toHaveBeenCalledTimes(1);

    handle.join();
    await settle();
    expect(b.joinGame).toHaveBeenCalledTimes(2);
    expect(b.joinGame).toHaveBeenLastCalledWith({ name: '' });
    expect(joinErrors(opts)).toEqual([]);
  });

  it('E1-JOIN-02 a rejection "boom" surfaces as onError("join", "boom") exactly once', async () => {
    const opts = makeOpts();
    const { handle, b } = await bootAnon(opts);
    b.joinGame.mockImplementation(() => Promise.reject(new Error('boom')));

    handle.join();
    await settle();
    expect(b.joinGame).toHaveBeenCalledTimes(2);
    expect(joinErrors(opts)).toEqual([['join', 'boom']]);
  });

  it('E1-JOIN-03 the exact rejection "already joined" is benign: onError is never called for join', async () => {
    const opts = makeOpts();
    const { handle, b } = await bootAnon(opts);
    b.joinGame.mockImplementation(() => Promise.reject(new Error('already joined')));

    handle.join();
    await settle();
    expect(b.joinGame).toHaveBeenCalledTimes(2);
    expect(joinErrors(opts)).toEqual([]);
  });

  it('E1-JOIN-04 a rejection with an empty message surfaces the fallback "join failed"', async () => {
    const opts = makeOpts();
    const { handle, b } = await bootAnon(opts);
    b.joinGame.mockImplementation(() => Promise.reject(new Error('')));

    handle.join();
    await settle();
    expect(joinErrors(opts)).toEqual([['join', 'join failed']]);
  });

  it('E1-JOIN-05 a rejection with no error object at all still surfaces the fallback "join failed"', async () => {
    const opts = makeOpts();
    const { handle, b } = await bootAnon(opts);
    b.joinGame.mockImplementation(() => Promise.reject(undefined));

    handle.join();
    await settle();
    expect(joinErrors(opts)).toEqual([['join', 'join failed']]);
  });

  it('E1-JOIN-06 the benign match is EXACT: "already joined!" and "Already joined" are real failures', async () => {
    const opts = makeOpts();
    const { handle, b } = await bootAnon(opts);

    b.joinGame.mockImplementation(() => Promise.reject(new Error('already joined!')));
    handle.join();
    await settle();
    b.joinGame.mockImplementation(() => Promise.reject(new Error('Already joined')));
    handle.join();
    await settle();
    expect(joinErrors(opts)).toEqual([
      ['join', 'already joined!'],
      ['join', 'Already joined'],
    ]);
  });

  it('E1-JOIN-07 with no connection built yet join() is a no-op and queues nothing', async () => {
    const opts = makeOpts();
    const handle = connect(opts);
    expect(H.builds, 'cold start defers the first build').toHaveLength(0);
    handle.join();
    await settle();
    expect(H.builds).toHaveLength(1);
    expect(H.builds[0].joinGame).not.toHaveBeenCalled();

    // The first applied snapshot joins once; the earlier join() was not queued behind it.
    H.builds[0].onConnect?.(conn0(H.builds[0]), ID, 'anon-tok');
    H.builds[0].onApplied?.();
    expect(H.builds[0].joinGame).toHaveBeenCalledTimes(1);
    expect(joinErrors(opts)).toEqual([]);
  });

  it('E1-JOIN-08 before the first applied snapshot the link is frozen, so join() does not call joinGame', async () => {
    const opts = makeOpts();
    const handle = connect(opts);
    await settle();
    const b = H.builds[0];
    b.onConnect?.(conn0(b), ID, 'anon-tok');
    expect(handle.linkFrozen()).toBe(true);

    handle.join();
    await settle();
    expect(b.joinGame).not.toHaveBeenCalled();
    expect(joinErrors(opts)).toEqual([]);
  });

  it('E1-JOIN-09 after a drop (frozen, before the rebuild applies) join() does not call joinGame on the dead connection', async () => {
    const opts = makeOpts();
    const { handle, b } = await bootAnon(opts);
    expect(b.joinGame).toHaveBeenCalledTimes(1);

    b.onDisconnect?.();
    expect(handle.linkFrozen()).toBe(true);
    handle.join();
    await settle();
    expect(b.joinGame).toHaveBeenCalledTimes(1);
    expect(joinErrors(opts)).toEqual([]);
  });

  it('E1-JOIN-10 join() issues joinGame synchronously, before any await', async () => {
    const { handle, b } = await bootAnon(makeOpts());
    handle.join();
    expect(b.joinGame, 'no microtask deferral').toHaveBeenCalledTimes(2);
    await settle();
    expect(b.joinGame).toHaveBeenCalledTimes(2);
  });

  it('E1-JOIN-11 join() is logged to onSend exactly once (not raw, not double-wrapped)', async () => {
    const onSend = vi.fn();
    const { handle, b } = await bootAnon({ ...makeOpts(), onSend } as ConnectionOptions);
    expect(b.joinGame).toHaveBeenCalledTimes(1);
    onSend.mockClear();

    handle.join();
    await settle();
    expect(b.joinGame).toHaveBeenCalledTimes(2);
    expect(onSend.mock.calls).toEqual([['joinGame', [{ name: '' }]]]);
  });
});

/** The 30 queries of the base batch for the player whose identity hex is `hex`, in issue order. */
function baseBatchQueries(hex: string): string[] {
  const whole = (tables: string[]): string[] => tables.map((table) => `SELECT * FROM ${table}`);
  return [
    ...whole([
      'player',
      'my_monster_pub',
      'species_row',
      'my_battle',
      'skill_row',
      'my_inventory',
      'item_row',
      'evolution_path',
      'my_conversation',
      'my_player_quest',
      'heal_location_row',
      'npc',
      'zone_def',
      'shop_row',
      'shop_item_row',
      'my_wallet',
      'battle_challenge',
    ]),
    // `profile` is read as the leaderboard_top members (a join) plus the own row.
    'SELECT profile.* FROM profile JOIN leaderboard_top ON profile.identity = leaderboard_top.identity',
    `SELECT * FROM profile WHERE identity = 0x${hex}`,
    ...whole([
      'my_account',
      'my_export_bundle',
      'my_pending_evolution_notices',
      'my_tactical_battle',
      'my_battle_units',
      'my_battle_queue',
      'my_battle_deploy',
      'my_battle_clock',
      'my_battle_events',
      'my_formation',
      'my_trade_session',
    ]),
  ];
}

/** What one subscribe call was handed. */
type IssuedQuery = SubRec['query'];

/** Where the own character stands, as the world scope reads it. */
interface PlannedOwn {
  readonly entityId: bigint;
  readonly zoneId: number;
  readonly tileX: number;
  readonly tileY: number;
}

/** The query sets the world scope's plan names for a client with no warps whose own character is
 *  `own`: none without an own row. Read from the real plan, a first sync from the initial state. */
function plannedScopeSets(own: PlannedOwn | undefined): readonly (readonly string[])[] {
  const step = syncScope(INITIAL_SCOPE, {
    wantEntity: own?.entityId,
    ownZone: own?.zoneId,
    wantZones: wantedZones(own, [], PREFETCH_TILES),
    now: 0,
  });
  return step.effects.flatMap((effect) => (effect.kind === 'subscribe' ? [effect.queries] : []));
}

/** Whether two query lists hold the same queries, order aside. */
function sameQueries(a: readonly string[], b: readonly string[]): boolean {
  const left = [...a].sort();
  const right = [...b].sort();
  return left.length === right.length && left.every((q, i) => q === right[i]);
}

/**
 * The subscribe calls of one build that are none of: the protocol gate's string, the content
 * check's string, the one base batch (by content), or one of the `planned` world-scope sets (by
 * exact content). Each of those is admitted once; a second gate, content check, base batch or
 * planned set is returned too. Order is kept.
 */
function unexpectedSubscribes(
  calls: readonly IssuedQuery[],
  hex: string,
  planned: readonly (readonly string[])[],
): IssuedQuery[] {
  const base = baseBatchQueries(hex);
  const unclaimed = [...planned];
  const out: IssuedQuery[] = [];
  let gate = false;
  let content = false;
  let batch = false;
  for (const call of calls) {
    const list = typeof call === 'string' ? undefined : call;
    if (call === MODULE_INFO_QUERY && !gate) {
      gate = true;
    } else if (call === CONFIG_QUERY && !content) {
      content = true;
    } else if (list !== undefined && !batch && sameQueries(list, base)) {
      batch = true;
    } else {
      const at =
        list === undefined
          ? -1
          : unclaimed.findIndex(
              (set) => set.length === list.length && set.every((q, i) => q === list[i]),
            );
      if (at === -1) out.push(call);
      else unclaimed.splice(at, 1);
    }
  }
  return out;
}

describe('ts-4.4 connect() subscribes no trade_offer and wires no handler on it', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    H.builds = [];
    H.renew = null;
    H.rowCbs = {};
    H.updCbs = {};
    sessionStorage.clear();
    localStorage.clear();
  });
  afterEach(() => {
    window.dispatchEvent(new Event('pagehide'));
    vi.useRealTimers();
  });

  it('ts-4.4 the subscription batch is exactly the 30 queries below, none naming trade_offer, none an unfiltered character query, and no row handler is registered on the trade_offer table; before it the protocol gate subscribes exactly the bare string SELECT * FROM module_info, which the batch does not repeat [lpw-4.3]', async () => {
    // WRONG IMPL KILLED: `SELECT * FROM trade_offer` kept (every public offer reaches the
    // client); it swapped for another table (the exact set); a duplicate (the sorted list);
    // the query dropped but the trade_offer onInsert / onUpdate / onDelete handlers kept.
    // The gate query put inside the base array (then no gate and a 31-query batch); the
    // gate as a one-string array; a second gate; another table or text for the gate.
    const { b } = await bootAnon(makeOpts());
    expect(
      b.gate.map((sub) => sub.query),
      'the protocol gate: one subscribe of the bare string',
    ).toEqual(['SELECT * FROM module_info']);
    expect(
      (b.queries ?? []).filter((q) => q.includes('module_info')),
      'the base batch never names module_info',
    ).toEqual([]);
    // The content check: one subscribe of the bare config string, issued after the protocol gate
    // and before the base batch, which never names config.
    expect(
      b.contentGate.map((sub) => sub.query),
      'the content check: one subscribe of the bare string',
    ).toEqual(['SELECT * FROM config']);
    const stage = (sub: SubRec): string =>
      sub === b.gate[0]
        ? 'protocol'
        : sub === b.contentGate[0]
          ? 'content'
          : sub === b.subs[0]
            ? 'base'
            : 'other';
    expect(
      b.issued.slice(0, 3).map(stage),
      'the protocol gate, then the content check, then the base batch',
    ).toEqual(['protocol', 'content', 'base']);
    expect(
      (b.queries ?? []).filter((q) => /\bconfig\b/.test(q)),
      'the base batch never names config',
    ).toEqual([]);
    const want = baseBatchQueries(ID.toHexString());
    expect(want).toHaveLength(30);
    expect([...(b.queries ?? [])].sort()).toEqual([...want].sort());
    // `character` is written on every step of every player, so the base set never carries it
    // whole; the world scope subscribes the own row and each wanted zone as sets of their own.
    expect(
      (b.queries ?? []).filter((q) => /^\s*SELECT\s.*\sFROM\s+character\s*;?\s*$/i.test(q)),
      'no base string is an unfiltered character query',
    ).toEqual([]);
    expect((b.queries ?? []).filter((q) => /\bcharacter\b/.test(q))).toEqual([]);
    expect((b.queries ?? []).filter((q) => q.includes('trade_offer'))).toEqual([]);
    // sr-3: player_quest is private; the client reads its own rows through my_player_quest.
    expect(
      (b.queries ?? []).filter((q) => /FROM\s+player_quest\b/.test(q)),
      'the private player_quest table is never subscribed',
    ).toEqual([]);
    const handled = [...Object.keys(H.rowCbs), ...Object.keys(H.updCbs)];
    expect(handled, 'precondition: the row handlers were wired').toContain('my_account');
    expect(handled.filter((name) => /trade_?offer/i.test(name))).toEqual([]);
  });

  it('every subscribe call of a booted build is the protocol gate, the content check, the one base batch or a world-scope set, and the failure names any other call [rb-154 C1.3]', async () => {
    // Reads every subscribe call the build issued, on either connection object, so any call
    // besides one gate, one content check and one base batch fails here and is printed. This build
    // holds no own player or character row, so the world scope's plan names no set and every
    // scope-shaped call is unexpected too.
    // WRONG IMPL KILLED: a scratch subscribe of another table next to the base batch; the base
    // batch subscribed twice; the gate or the content check subscribed twice; an own-row set for
    // an entity no own row names; a zone set no own row places the client in.
    const { b } = await bootAnon(makeOpts());
    await settle();
    expect(b.queries, 'precondition: the base batch is issued').toBeDefined();
    const planned = plannedScopeSets(undefined);
    expect(planned, 'precondition: with no own row the plan names no set').toEqual([]);
    const stray = unexpectedSubscribes(
      b.issued.map((sub) => sub.query),
      ID.toHexString(),
      planned,
    );
    expect(
      stray,
      `subscribe calls besides the gate, the content check, the base batch and the planned sets: ${JSON.stringify(stray)}`,
    ).toEqual([]);
  });
});

/** Drop comments from TypeScript source, line-based so a stray quote or backtick inside a
 *  string/template cannot desynchronise it: whole-line double-slash comments, block comments
 *  (multi-line, tracked by line), inline block comments, and a trailing double-slash comment
 *  whose code prefix has balanced quotes. */
function stripComments(src: string): string {
  const out: string[] = [];
  let inBlock = false;
  for (const raw of src.split('\n')) {
    let line = raw;
    if (inBlock) {
      const end = line.indexOf('*/');
      if (end === -1) continue;
      inBlock = false;
      line = line.slice(end + 2);
    }
    const trimmed = line.trimStart();
    if (trimmed.startsWith('//')) continue;
    if (trimmed.startsWith('/*')) {
      const end = trimmed.indexOf('*/', 2);
      if (end === -1) {
        inBlock = true;
        continue;
      }
      line = trimmed.slice(end + 2);
    }
    line = line.replace(/\/\*.*?\*\//g, '');
    const m = /\s\/\/.*$/.exec(line);
    if (m !== null) {
      const before = line.slice(0, m.index);
      const balanced = ["'", '"', '`'].every((q) => before.split(q).length % 2 === 1);
      if (balanced) line = before;
    }
    out.push(line);
  }
  return out.join('\n');
}

describe('E1-MAIN main.ts routes the claim-flow join through conn.join()', () => {
  const mainPath = resolve(dirname(fileURLToPath(import.meta.url)), '../main.ts');
  const accountPath = resolve(dirname(fileURLToPath(import.meta.url)), '../shell/account.ts');
  const mainCode = stripComments(readFileSync(mainPath, 'utf8'));
  const code = `${mainCode}\n${stripComments(readFileSync(accountPath, 'utf8'))}`;

  it('E1-MAIN-01 main.ts contains no direct joinGame call (the unhandled-rejection defect)', () => {
    const direct = code.match(/\bjoinGame\s*\(/g) ?? [];
    expect(direct).toHaveLength(0);
  });

  it("E1-MAIN-02 applyClaim's join effect calls conn?.join() exactly once, inside the 'join' branch", () => {
    const code = stripComments(readFileSync(accountPath, 'utf8'));
    const start = code.indexOf('function applyClaim(');
    expect(start, 'applyClaim must exist').toBeGreaterThanOrEqual(0);
    const rest = code.slice(start);
    const end = rest.indexOf('\n}');
    expect(end, 'applyClaim must close at column 0').toBeGreaterThan(0);
    const body = rest.slice(0, end);

    expect(body.split('conn?.join()').length - 1).toBe(1);
    expect(body).toMatch(/step\.effect === 'join'\)\s*(?:\{\s*)?(?:void\s+)?conn\?\.join\(\)/);
  });

  // RAW source, no comment stripping: the token is gone from main.ts entirely, so a bracket
  // (`reducers['join' + 'Game']`), destructured or string-hidden call has nowhere to live.
  it('E1-MAIN-03 the raw main.ts source never contains the token joinGame', () => {
    const raw = `${readFileSync(mainPath, 'utf8')}\n${readFileSync(accountPath, 'utf8')}`;
    expect(raw.split('joinGame').length - 1).toBe(0);
  });

  it('E1-MAIN-04 the raw main.ts source never indexes reducers by bracket', () => {
    const raw = `${readFileSync(mainPath, 'utf8')}\n${readFileSync(accountPath, 'utf8')}`;
    expect(raw.split('reducers[').length - 1).toBe(0);
  });
});

// =============================================================================================
// The account gate: a connection that needs an account withholds an anonymous join, learns that
// need from the server's ownership refusal, and starts a sign-in without a claim code.
// =============================================================================================

type GateOpts = ConnectionOptions & Record<string, Mock>;

/** makeOpts plus the gate's two callbacks. Each lifecycle callback also appends its name to
 *  `order`, so a case reads which one came first. */
function gateOpts(extra: Record<string, unknown> = {}): { opts: GateOpts; order: string[] } {
  const order: string[] = [];
  const opts = {
    ...makeOpts(),
    onReady: vi.fn(() => {
      order.push('ready');
    }),
    onReconnect: vi.fn(() => {
      order.push('reconnect');
    }),
    onAccountRequired: vi.fn(() => {
      order.push('account-required');
    }),
    onOwnershipRefused: vi.fn(() => {
      order.push('ownership-refused');
    }),
    ...extra,
  } as unknown as GateOpts;
  return { opts, order };
}

/** The error join_game answers a caller that does not own the game with, as the SDK hands it. */
const OWNERSHIP_REQUIRED = 'ownership required';

/** connect(), then build 0 through onConnect and its applied snapshot, then settle. `prime` runs
 *  on the build record before the snapshot applies, so a case can script joinGame. */
async function bootGate(
  opts: ConnectionOptions,
  prime?: (b: BuildRec) => void,
  token = 'anon-tok',
): Promise<{ handle: ReturnType<typeof connect>; b: BuildRec }> {
  const handle = connect(opts);
  await settle();
  const b = H.builds[0];
  prime?.(b);
  b.onConnect?.(conn0(b), ID, token);
  b.onApplied?.();
  await settle();
  return { handle, b };
}

/** Drop build `from`, let the rebuild fire, and drive it through onConnect and its snapshot. */
async function reconnectFrom(from: number, token = 'anon-tok'): Promise<BuildRec> {
  H.builds[from].onDisconnect?.();
  await nextAttempt();
  const b = H.builds[from + 1];
  if (b === undefined) throw new Error(`build ${from} was not rebuilt`);
  b.onConnect?.(conn0(b), ID, token);
  b.onApplied?.();
  await settle();
  return b;
}

const rejectWith = (message: string) => () => Promise.reject(new Error(message));

/** Every entry of both storage areas, sorted, as [key, value] pairs. */
function storageSnapshot(): { session: string[][]; local: string[][] } {
  const entries = (s: Storage): string[][] => {
    const out: string[][] = [];
    for (let i = 0; i < s.length; i += 1) {
      const key = s.key(i);
      if (key !== null) out.push([key, s.getItem(key) ?? '']);
    }
    return out.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  };
  return { session: entries(sessionStorage), local: entries(localStorage) };
}

/** Where the scripted beginSignIn sends the page. */
const AUTHORIZE_URL = 'https://auth.example.invalid/authorize?gate';

/** `location.assign` as a spy, so a sign-in redirect is observed and never taken. */
function stubNavigation(): Mock {
  const assign = vi.fn();
  vi.stubGlobal('location', { assign, href: 'http://localhost:3000/', pathname: '/', search: '' });
  return assign;
}

/** beginSignIn answers `ready` with AUTHORIZE_URL. */
function redirectReady(): Mock {
  const begin = vi.fn(() => Promise.resolve({ kind: 'ready', authorizationUrl: AUTHORIZE_URL }));
  H.begin = begin;
  return begin;
}

describe('connect() withholds the join of a connection that needs an account', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    H.builds = [];
    H.renew = null;
    H.rowCbs = {};
    H.updCbs = {};
    H.begin = null;
    sessionStorage.clear();
    localStorage.clear();
  });
  afterEach(() => {
    window.dispatchEvent(new Event('pagehide'));
    vi.useRealTimers();
    vi.unstubAllGlobals();
    H.begin = null;
  });

  it('an anonymous build of a connection that requires an account calls no joinGame on its applied snapshot and reports onAccountRequired once, before onReady [acs-7.1]', async () => {
    // WRONG IMPL KILLED: the join still sent; onAccountRequired after onReady (main.ts would paint
    // onReady's screen first); onAccountRequired twice per snapshot; no onAccountRequired at all.
    const { opts, order } = gateOpts({ accountRequired: true });
    const { b } = await bootGate(opts);
    expect(b.joinGame, 'no join_game before sign-in').not.toHaveBeenCalled();
    expect(opts.onAccountRequired).toHaveBeenCalledTimes(1);
    expect(order).toEqual(['account-required', 'ready']);
    expect(joinErrors(opts)).toEqual([]);
  });

  it('a withheld join still opens the connection: the base set is subscribed, the link is not frozen and onReady carries the identity [acs-7.1]', async () => {
    // WRONG IMPL KILLED: the withheld join returning early from the applied snapshot (no onReady,
    // the link left frozen, so the sign-in screen never appears and nothing can be sent).
    const { opts } = gateOpts({ accountRequired: true });
    const { handle, b } = await bootGate(opts);
    expect(opts.onAccountRequired).toHaveBeenCalledTimes(1);
    expect(opts.onReady).toHaveBeenCalledTimes(1);
    expect(opts.onReady).toHaveBeenCalledWith(ID.toHexString());
    expect(handle.linkFrozen(), 'the link is live').toBe(false);
    expect(b.queries ?? [], 'the base set was subscribed').toContain('SELECT * FROM player');
    expect(handle.identity()).toBe(ID.toHexString());
  });

  it('each later applied snapshot of a required anonymous connection reports onAccountRequired again, just before onReconnect, and no build sends joinGame [acs-7.1]', async () => {
    // WRONG IMPL KILLED: the gate reported on the first snapshot only (a reconnect would show no
    // sign-in screen); the reconnect joining; onAccountRequired after onReconnect.
    const { opts, order } = gateOpts({ accountRequired: true });
    const { b } = await bootGate(opts);
    const b1 = await reconnectFrom(0);
    expect(b.joinGame).not.toHaveBeenCalled();
    expect(b1.joinGame).not.toHaveBeenCalled();
    expect(opts.onAccountRequired).toHaveBeenCalledTimes(2);
    expect(order).toEqual(['account-required', 'ready', 'account-required', 'reconnect']);
  });

  it('an account build of a connection that requires an account joins on its applied snapshot and never reports onAccountRequired [acs-7.1]', async () => {
    // WRONG IMPL KILLED: the join withheld for every build while an account is required (a signed-in
    // owner could never play); onAccountRequired fired for an account build.
    writeAuthKind(globalThis, URI, DB, 'account');
    H.renew = () => Promise.resolve({ kind: 'ok', token: 'acct-jwt' });
    const { opts, order } = gateOpts({ accountRequired: true });
    const { b } = await bootGate(opts, undefined, 'acct-jwt');
    expect(b.token, 'precondition: an account build').toBe('acct-jwt');
    expect(b.joinGame).toHaveBeenCalledTimes(1);
    expect(b.joinGame).toHaveBeenCalledWith({ name: '' });
    expect(opts.onAccountRequired).not.toHaveBeenCalled();
    expect(order).toEqual(['ready']);
  });

  it('an account build with an unconsumed claim code keeps the claim veto while an account is required: no joinGame, no onAccountRequired, the claim flow awaits the account [acs-7.1]', async () => {
    // WRONG IMPL KILLED: the gate's join bypassing the claim veto (the guest's progress would be
    // stranded); onAccountRequired fired for an account build.
    claimCode.mint(globalThis, URI, DB);
    writeAuthKind(globalThis, URI, DB, 'account');
    H.renew = () => Promise.resolve({ kind: 'ok', token: 'acct-jwt' });
    const { opts } = gateOpts({ accountRequired: true });
    const { b } = await bootGate(opts, undefined, 'acct-jwt');
    expect(b.joinGame).not.toHaveBeenCalled();
    expect(opts.onAccountRequired).not.toHaveBeenCalled();
    expect(opts.onClaimAwaitingAccount).toHaveBeenCalledTimes(1);
  });

  it('with no account required an anonymous build joins on its applied snapshot and never reports onAccountRequired [acs-7.1]', async () => {
    // Control: the anonymous join of an open server is the same as before.
    const { opts } = gateOpts();
    const { b } = await bootGate(opts);
    expect(b.joinGame).toHaveBeenCalledTimes(1);
    expect(opts.onAccountRequired).not.toHaveBeenCalled();
  });

  it('with accountRequired false an anonymous build joins on its applied snapshot and never reports onAccountRequired [acs-7.1]', async () => {
    // Control: false is the same as absent.
    const { opts } = gateOpts({ accountRequired: false });
    const { b } = await bootGate(opts);
    expect(b.joinGame).toHaveBeenCalledTimes(1);
    expect(opts.onAccountRequired).not.toHaveBeenCalled();
  });

  it('join() on an anonymous build while an account is required calls no joinGame [acs-7.1]', async () => {
    // WRONG IMPL KILLED: the gate applied in the applied snapshot only, so the claim flow's join()
    // still sends an anonymous join_game the server refuses.
    const { opts } = gateOpts({ accountRequired: true });
    const { handle, b } = await bootGate(opts);
    handle.join();
    await settle();
    expect(b.joinGame).not.toHaveBeenCalled();
    expect(joinErrors(opts)).toEqual([]);
  });

  it('join() on an account build while an account is required sends joinGame, so the claim flow`s Join keeps working for a signed-in player [acs-7.1]', async () => {
    // WRONG IMPL KILLED: join() withheld for every build while an account is required; the
    // current build's account bit never set, so join() takes every build for an anonymous one.
    writeAuthKind(globalThis, URI, DB, 'account');
    H.renew = () => Promise.resolve({ kind: 'ok', token: 'acct-jwt' });
    const { opts } = gateOpts({ accountRequired: true });
    const { handle, b } = await bootGate(opts, undefined, 'acct-jwt');
    expect(b.token, 'precondition: an account build').toBe('acct-jwt');
    expect(b.joinGame, 'precondition: the applied snapshot joined').toHaveBeenCalledTimes(1);
    handle.join();
    await settle();
    expect(b.joinGame).toHaveBeenCalledTimes(2);
    expect(b.joinGame).toHaveBeenLastCalledWith({ name: '' });
    expect(opts.onAccountRequired).not.toHaveBeenCalled();
    expect(joinErrors(opts)).toEqual([]);
  });
});

describe('connect() routes the ownership refusal of join_game', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    H.builds = [];
    H.renew = null;
    H.rowCbs = {};
    H.updCbs = {};
    H.begin = null;
    sessionStorage.clear();
    localStorage.clear();
  });
  afterEach(() => {
    window.dispatchEvent(new Event('pagehide'));
    vi.useRealTimers();
    vi.unstubAllGlobals();
    H.begin = null;
  });

  it('joinGame refused with exactly "ownership required" reports onOwnershipRefused once and nothing through onError [acs-7.2]', async () => {
    // WRONG IMPL KILLED: the refusal still surfaced as onError('join', …) (the raw line on the
    // status bar); reported twice; reported through both callbacks.
    const { opts, order } = gateOpts();
    await bootGate(opts, (b) => {
      b.joinGame.mockImplementation(rejectWith(OWNERSHIP_REQUIRED));
    });
    expect(opts.onOwnershipRefused).toHaveBeenCalledTimes(1);
    expect(joinErrors(opts)).toEqual([]);
    expect(order, 'the refusal settles after onReady').toEqual(['ready', 'ownership-refused']);
  });

  it('the ownership match is exact: other case, a trailing dot, a prefix and the empty message go to onError("join", …), "already joined" stays silent, and none reaches onOwnershipRefused [acs-7.2]', async () => {
    // WRONG IMPL KILLED: a case-folded, includes(), endsWith() or startsWith() match; every join
    // error routed to onOwnershipRefused; the empty message losing its fallback.
    const { opts } = gateOpts();
    const { handle, b } = await bootGate(opts);
    for (const message of [
      'Ownership required',
      'ownership required.',
      'join_game: ownership required',
      '',
      'already joined',
    ]) {
      b.joinGame.mockImplementation(rejectWith(message));
      handle.join();
      await settle();
    }
    expect(b.joinGame, 'precondition: every join was sent').toHaveBeenCalledTimes(6);
    expect(opts.onOwnershipRefused).not.toHaveBeenCalled();
    expect(joinErrors(opts)).toEqual([
      ['join', 'Ownership required'],
      ['join', 'ownership required.'],
      ['join', 'join_game: ownership required'],
      ['join', 'join failed'],
    ]);
    // A near miss teaches nothing: the next applied snapshot still joins.
    const b1 = await reconnectFrom(0);
    expect(b1.joinGame).toHaveBeenCalledTimes(1);
    expect(opts.onAccountRequired).not.toHaveBeenCalled();
    // The exact message does reach it, on the same connection.
    b1.joinGame.mockImplementation(rejectWith(OWNERSHIP_REQUIRED));
    handle.join();
    await settle();
    expect(opts.onOwnershipRefused).toHaveBeenCalledTimes(1);
    expect(joinErrors(opts), 'and onError gained nothing').toHaveLength(4);
  });

  it('join() refused for ownership reports onOwnershipRefused, never onError [acs-7.2]', async () => {
    // WRONG IMPL KILLED: the routing put in the applied snapshot's call alone, so join() (the claim
    // flow's join) still surfaces the raw string.
    const { opts } = gateOpts();
    const { handle, b } = await bootGate(opts);
    b.joinGame.mockImplementation(rejectWith(OWNERSHIP_REQUIRED));
    handle.join();
    await settle();
    expect(b.joinGame).toHaveBeenCalledTimes(2);
    expect(opts.onOwnershipRefused).toHaveBeenCalledTimes(1);
    expect(joinErrors(opts)).toEqual([]);
  });

  it('the cancel-deletion re-join refused for ownership reports onOwnershipRefused, never onError [acs-7.2]', async () => {
    // WRONG IMPL KILLED: a second join path that keeps today's catch.
    const { opts } = gateOpts();
    const { b } = await bootGate(opts);
    b.joinGame.mockImplementation(rejectWith(OWNERSHIP_REQUIRED));
    await insertAccount('PendingDeletion');
    await insertAccount('Active');
    expect(b.joinGame, 'precondition: the re-join was sent').toHaveBeenCalledTimes(2);
    expect(opts.onOwnershipRefused).toHaveBeenCalledTimes(1);
    expect(joinErrors(opts)).toEqual([]);
  });

  it('after an ownership refusal a reconnect of the same connection withholds its anonymous join and reports onAccountRequired just before onReconnect [acs-7.2]', async () => {
    // WRONG IMPL KILLED: the refusal not remembered across a rebuild (every reconnect probes the
    // server again and the sign-in screen falls back to the refusal's); the memory kept per build.
    const { opts, order } = gateOpts();
    await bootGate(opts, (b) => {
      b.joinGame.mockImplementation(rejectWith(OWNERSHIP_REQUIRED));
    });
    expect(opts.onOwnershipRefused).toHaveBeenCalledTimes(1);
    const b1 = await reconnectFrom(0);
    expect(b1.joinGame).not.toHaveBeenCalled();
    expect(opts.onAccountRequired).toHaveBeenCalledTimes(1);
    expect(order).toEqual(['ready', 'ownership-refused', 'account-required', 'reconnect']);
  });

  it('after an ownership refusal join() on the anonymous build calls no joinGame [acs-7.2]', async () => {
    const { opts } = gateOpts();
    const { handle, b } = await bootGate(opts, (rec) => {
      rec.joinGame.mockImplementation(rejectWith(OWNERSHIP_REQUIRED));
    });
    expect(opts.onOwnershipRefused).toHaveBeenCalledTimes(1);
    handle.join();
    await settle();
    expect(b.joinGame).toHaveBeenCalledTimes(1);
  });

  it('after an ownership refusal a later account build of the same connection still joins and reports no onAccountRequired [acs-7.2]', async () => {
    // WRONG IMPL KILLED: the learned need withholding every later join, the owner's account
    // connection included.
    const { opts } = gateOpts();
    await bootGate(opts, (b) => {
      b.joinGame.mockImplementation(rejectWith(OWNERSHIP_REQUIRED));
    });
    expect(opts.onOwnershipRefused).toHaveBeenCalledTimes(1);
    writeAuthKind(globalThis, URI, DB, 'account');
    H.renew = () => Promise.resolve({ kind: 'ok', token: 'acct-jwt' });
    const b1 = await reconnectFrom(0, 'acct-jwt');
    expect(b1.token, 'precondition: the rebuild is an account build').toBe('acct-jwt');
    expect(b1.joinGame).toHaveBeenCalledTimes(1);
    expect(opts.onAccountRequired).not.toHaveBeenCalled();
  });

  it('a refusal that settles after its build was superseded reports neither callback and teaches nothing: the next anonymous build still joins [acs-7.2]', async () => {
    // WRONG IMPL KILLED: the rejection handler with no superseded-build guard (a dead socket's late
    // answer raises the screen, or teaches the page to withhold every later join).
    let rejectFirst: (err: Error) => void = () => {};
    const { opts } = gateOpts();
    await bootGate(opts, (b) => {
      b.joinGame.mockImplementation(
        () =>
          new Promise<void>((_resolve, reject) => {
            rejectFirst = reject;
          }),
      );
    });
    H.builds[0].onDisconnect?.();
    await nextAttempt();
    expect(H.builds, 'precondition: a newer build exists').toHaveLength(2);
    rejectFirst(new Error(OWNERSHIP_REQUIRED));
    await settle();
    expect(opts.onOwnershipRefused).not.toHaveBeenCalled();
    expect(joinErrors(opts)).toEqual([]);
    const b1 = H.builds[1];
    b1.onConnect?.(conn0(b1), ID, 'anon-tok');
    b1.onApplied?.();
    await settle();
    expect(b1.joinGame).toHaveBeenCalledTimes(1);
    expect(opts.onAccountRequired).not.toHaveBeenCalled();
  });

  it('after the ownership refusal of an account build`s join, a later anonymous build of the same connection withholds its join and reports onAccountRequired [acs-7.2]', async () => {
    // WRONG IMPL KILLED: the server's rule learned only from the refusal of an anonymous build (an
    // account that does not own the game teaches nothing, so the guest that follows probes again).
    writeAuthKind(globalThis, URI, DB, 'account');
    H.renew = () => Promise.resolve({ kind: 'ok', token: 'acct-jwt' });
    const { opts, order } = gateOpts();
    const { handle, b } = await bootGate(
      opts,
      (rec) => {
        rec.joinGame.mockImplementation(rejectWith(OWNERSHIP_REQUIRED));
      },
      'acct-jwt',
    );
    expect(b.token, 'precondition: an account build').toBe('acct-jwt');
    expect(b.joinGame, 'precondition: the account build joined').toHaveBeenCalledTimes(1);
    expect(opts.onOwnershipRefused).toHaveBeenCalledTimes(1);
    expect(opts.onAccountRequired).not.toHaveBeenCalled();

    // The player declines the account: the next build is anonymous.
    handle.continueAnonymously();
    await settle();
    const b1 = H.builds[1];
    if (b1 === undefined) throw new Error('continueAnonymously built nothing');
    expect(b1.token, 'precondition: an anonymous build').not.toBe('acct-jwt');
    b1.onConnect?.(conn0(b1), ID, 'anon-tok');
    b1.onApplied?.();
    await settle();
    expect(b1.joinGame, 'the anonymous build sends no join').not.toHaveBeenCalled();
    expect(opts.onAccountRequired).toHaveBeenCalledTimes(1);
    expect(order.slice(0, 3)).toEqual(['ready', 'ownership-refused', 'account-required']);
    expect(order).toHaveLength(4);
    handle.join();
    await settle();
    expect(b1.joinGame, 'nor does join() on it').not.toHaveBeenCalled();
    expect(joinErrors(opts)).toEqual([]);
  });
});

describe('connect() starts a sign-in without a claim code while an account is required', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    H.builds = [];
    H.renew = null;
    H.rowCbs = {};
    H.updCbs = {};
    H.begin = null;
    sessionStorage.clear();
    localStorage.clear();
  });
  afterEach(() => {
    window.dispatchEvent(new Event('pagehide'));
    vi.useRealTimers();
    vi.unstubAllGlobals();
    H.begin = null;
  });

  it('startSignIn on a live link while an account is required mints no claim code, calls no startGuestClaim and begins the OIDC redirect [acs-7.1]', async () => {
    // WRONG IMPL KILLED: startSignIn still minting a code and calling start_guest_claim, which the
    // server refuses for a caller it never admitted ("not joined"), so no sign-in ever starts.
    const assign = stubNavigation();
    const begin = redirectReady();
    const { opts } = gateOpts({ accountRequired: true });
    const { handle, b } = await bootGate(opts);
    handle.startSignIn();
    await settle();
    expect(b.startGuestClaim).not.toHaveBeenCalled();
    expect(claimCode.read(globalThis, URI, DB), 'no claim code was minted').toBeUndefined();
    expect(begin).toHaveBeenCalledTimes(1);
    expect(assign.mock.calls).toEqual([[AUTHORIZE_URL]]);
    expect(opts.onSignInFailed).not.toHaveBeenCalled();
  });

  it('startSignIn while an account is required begins the redirect with no live link: before the first build and after a drop [acs-7.1]', async () => {
    // WRONG IMPL KILLED: the live-link check kept in front of the gate's sign-in (a player whose
    // link is down could not sign in from the screen that asks them to).
    const assign = stubNavigation();
    const begin = redirectReady();
    const { opts } = gateOpts({ accountRequired: true });
    const handle = connect(opts);
    handle.startSignIn();
    await settle();
    expect(begin, 'before any build').toHaveBeenCalledTimes(1);
    expect(assign.mock.calls).toEqual([[AUTHORIZE_URL]]);

    const b0 = H.builds[0];
    b0.onConnect?.(conn0(b0), ID, 'anon-tok');
    b0.onApplied?.();
    await settle();
    b0.onDisconnect?.();
    expect(handle.linkFrozen(), 'precondition: the link is down').toBe(true);
    handle.startSignIn();
    await settle();
    expect(begin, 'after a drop').toHaveBeenCalledTimes(2);
    expect(assign).toHaveBeenCalledTimes(2);
    expect(b0.startGuestClaim).not.toHaveBeenCalled();
    expect(opts.onSignInFailed).not.toHaveBeenCalled();
    expect(claimCode.read(globalThis, URI, DB)).toBeUndefined();
  });

  it('startSignIn while an account is required leaves a claim code already in storage byte for byte as it was [acs-7.1]', async () => {
    // WRONG IMPL KILLED: a fresh code minted over the stored one, or the stored one cleared (a guest
    // from before the server enforced would lose the only way to move its progress).
    stubNavigation();
    const begin = redirectReady();
    const stored = claimCode.mint(globalThis, URI, DB);
    expect(stored, 'precondition: a code is stored').toMatch(/^[0-9a-f]{64}$/);
    const { opts } = gateOpts({ accountRequired: true });
    const { handle, b } = await bootGate(opts);
    const before = storageSnapshot();
    handle.startSignIn();
    await settle();
    expect(storageSnapshot()).toEqual(before);
    expect(claimCode.read(globalThis, URI, DB)).toBe(stored);
    expect(b.startGuestClaim).not.toHaveBeenCalled();
    expect(begin).toHaveBeenCalledTimes(1);
  });

  it('after an ownership refusal startSignIn mints no claim code, calls no startGuestClaim and begins the redirect [acs-7.2]', async () => {
    const assign = stubNavigation();
    const begin = redirectReady();
    const { opts } = gateOpts();
    const { handle, b } = await bootGate(opts, (rec) => {
      rec.joinGame.mockImplementation(rejectWith(OWNERSHIP_REQUIRED));
    });
    expect(opts.onOwnershipRefused).toHaveBeenCalledTimes(1);
    handle.startSignIn();
    await settle();
    expect(b.startGuestClaim).not.toHaveBeenCalled();
    expect(claimCode.read(globalThis, URI, DB)).toBeUndefined();
    expect(begin).toHaveBeenCalledTimes(1);
    expect(assign.mock.calls).toEqual([[AUTHORIZE_URL]]);
  });

  it('with sign-in off startSignIn reports only "sign-in-off" while an account is required [acs-7.1]', async () => {
    // Control: sign-in off still does nothing else.
    const assign = stubNavigation();
    const begin = redirectReady();
    const { opts } = gateOpts({ accountRequired: true, signIn: 'off' });
    const { handle, b } = await bootGate(opts);
    handle.startSignIn();
    await settle();
    expect(opts.onSignInFailed).toHaveBeenCalledTimes(1);
    expect(opts.onSignInFailed).toHaveBeenCalledWith('sign-in-off');
    expect(b.startGuestClaim).not.toHaveBeenCalled();
    expect(begin).not.toHaveBeenCalled();
    expect(assign).not.toHaveBeenCalled();
    expect(claimCode.read(globalThis, URI, DB)).toBeUndefined();
  });

  it('with no account required startSignIn is unchanged: it mints a code, registers it with startGuestClaim, then begins the redirect [acs-7.1]', async () => {
    // Control: the guest claim flow's sign-in.
    const assign = stubNavigation();
    const begin = redirectReady();
    const { opts } = gateOpts();
    const { handle, b } = await bootGate(opts);
    handle.startSignIn();
    const code = claimCode.read(globalThis, URI, DB);
    expect(code).toMatch(/^[0-9a-f]{64}$/);
    expect(b.startGuestClaim.mock.calls).toEqual([[{ code }]]);
    await settle();
    expect(begin).toHaveBeenCalledTimes(1);
    expect(assign.mock.calls).toEqual([[AUTHORIZE_URL]]);
  });
});

// =============================================================================================
// The desktop shell's sign-in: every credential attempt asks the shell for the account token.
// =============================================================================================

const SHELL_TOKEN = 'aaa.bbb.ccc';
const SHELL_TOKEN_2 = 'ddd.eee.fff';

/** A `shellAccount` that answers `answers` in order, the last one again from then on. */
function shellAnswers(...answers: unknown[]): Mock {
  let i = 0;
  return vi.fn(() => {
    const answer = answers[Math.min(i, answers.length - 1)];
    i += 1;
    return Promise.resolve(answer);
  });
}

/** gateOpts of an official desktop page: the shell's sign-in, and an account required. */
function shellOpts(shellAccount: unknown): { opts: GateOpts; order: string[] } {
  return gateOpts({ signIn: 'shell', accountRequired: true, shellAccount });
}

const signInFailures = (opts: GateOpts): unknown[][] =>
  (opts.onSignInFailed as unknown as Mock).mock.calls;

/** Take build `i` through onConnect and its applied snapshot. */
async function applyBuild(i: number, token: string): Promise<BuildRec> {
  const b = H.builds[i];
  if (b === undefined) throw new Error(`there is no build ${i}`);
  b.onConnect?.(conn0(b), ID, token);
  b.onApplied?.();
  await settle();
  return b;
}

describe('connect() signs in through the desktop shell', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    H.builds = [];
    H.renew = null;
    H.rowCbs = {};
    H.updCbs = {};
    H.begin = null;
    sessionStorage.clear();
    localStorage.clear();
  });
  afterEach(() => {
    window.dispatchEvent(new Event('pagehide'));
    vi.useRealTimers();
    vi.unstubAllGlobals();
    H.renew = null;
    H.begin = null;
  });

  it('[acs-12.1] asks the shell once, connects with the token it answered and joins', async () => {
    const shellAccount = shellAnswers({ kind: 'token', token: SHELL_TOKEN });
    const { opts } = shellOpts(shellAccount);
    const { b } = await bootGate(opts, undefined, SHELL_TOKEN);
    expect(shellAccount).toHaveBeenCalledTimes(1);
    expect(H.builds).toHaveLength(1);
    expect(b.token).toBe(SHELL_TOKEN);
    expect(b.joinGame).toHaveBeenCalledTimes(1);
    expect(opts.onAccountRequired).not.toHaveBeenCalled();
    expect(signInFailures(opts)).toEqual([]);
  });

  it('[acs-12.1] writes the token to neither storage area', async () => {
    const { opts } = shellOpts(shellAnswers({ kind: 'token', token: SHELL_TOKEN }));
    const { b } = await bootGate(opts, undefined, SHELL_TOKEN);
    expect(b.token, 'precondition: an account build').toBe(SHELL_TOKEN);
    expect(JSON.stringify(storageSnapshot())).not.toContain(SHELL_TOKEN);
  });

  it('[acs-12.1] a reconnect asks the shell again and connects with the token it answers then', async () => {
    const shellAccount = shellAnswers(
      { kind: 'token', token: SHELL_TOKEN },
      { kind: 'token', token: SHELL_TOKEN_2 },
    );
    const { opts } = shellOpts(shellAccount);
    await bootGate(opts, undefined, SHELL_TOKEN);
    const b1 = await reconnectFrom(0, SHELL_TOKEN_2);
    expect(shellAccount).toHaveBeenCalledTimes(2);
    expect(b1.token).toBe(SHELL_TOKEN_2);
    expect(b1.joinGame).toHaveBeenCalledTimes(1);
  });

  it('[acs-12.1] makes no OIDC request, though the page holds an account marker and starts a sign-in', async () => {
    writeAuthKind(globalThis, URI, DB, 'account');
    const renew = vi.fn(() => Promise.resolve({ kind: 'ok' as const, token: 'oidc-jwt' }));
    H.renew = renew;
    const begin = redirectReady();
    const assign = stubNavigation();
    const { opts } = shellOpts(shellAnswers({ kind: 'steam-not-running' }));
    const { handle } = await bootGate(opts);
    handle.startSignIn();
    await settle();
    expect(H.builds, 'precondition: both attempts connected').toHaveLength(2);
    expect(H.builds.map((b) => b.token)).not.toContain('oidc-jwt');
    expect(renew).not.toHaveBeenCalled();
    expect(begin).not.toHaveBeenCalled();
    expect(assign).not.toHaveBeenCalled();
  });

  it.each([
    ['Steam is not running', { kind: 'steam-not-running' }, 'steam-not-running'],
    ['the exchange was refused', { kind: 'refused' }, 'steam-refused'],
    ['the shell has no account for this server', { kind: 'none' }, 'sign-in-off'],
    ['the answer is malformed', { kind: 'token', token: 'aaa.bbb' }, 'transient-error'],
  ])('[acs-12.2] when %s, reports the reason once and the anonymous connection sends no joinGame', async (_label, answer, reason) => {
    const { opts } = shellOpts(shellAnswers(answer));
    const { handle, b } = await bootGate(opts);
    expect(signInFailures(opts)).toEqual([[reason]]);
    expect(opts.onAccountRequired).toHaveBeenCalledTimes(1);
    expect(opts.onReady).toHaveBeenCalledTimes(1);
    handle.join();
    await settle();
    expect(b.joinGame).not.toHaveBeenCalled();
  });

  it('[acs-12.2] a failed shell sign-in on a page that was signed in before is a failed sign-in, not a session terminal', async () => {
    writeAuthKind(globalThis, URI, DB, 'account');
    const { opts } = shellOpts(shellAnswers({ kind: 'steam-not-running' }));
    const { b } = await bootGate(opts);
    expect(signInFailures(opts)).toEqual([['steam-not-running']]);
    expect(opts.onSessionExpired).not.toHaveBeenCalled();
    expect(opts.onAuthServiceUnreachable).not.toHaveBeenCalled();
    expect(b.joinGame).not.toHaveBeenCalled();
  });

  it.each<[string, (() => unknown) | undefined]>([
    ['answers unavailable', () => Promise.resolve({ kind: 'unavailable' })],
    ['rejects', () => Promise.reject(new Error('ipc closed (test)'))],
    [
      'throws',
      () => {
        throw new Error('no bridge (test)');
      },
    ],
    ['is absent', undefined],
  ])('[acs-12.2] a shell verb that %s is retried once, then reported as steam-unreachable, with no joinGame', async (_label, verb) => {
    const shellAccount = verb === undefined ? undefined : vi.fn(verb);
    const { opts } = shellOpts(shellAccount);
    connect(opts);
    await settle();
    expect(H.builds, 'the first failure connects nothing').toHaveLength(0);
    expect(signInFailures(opts), 'and reports nothing').toEqual([]);
    await nextAttempt();
    expect(signInFailures(opts)).toEqual([['steam-unreachable']]);
    expect(H.builds).toHaveLength(1);
    const b = await applyBuild(0, 'anon-tok');
    expect(b.joinGame).not.toHaveBeenCalled();
    expect(opts.onAccountRequired).toHaveBeenCalledTimes(1);
    if (shellAccount !== undefined) expect(shellAccount).toHaveBeenCalledTimes(2);
  });

  it('[acs-12.2] only consecutive unavailable answers count: another answer between two starts the count again', async () => {
    const shellAccount = shellAnswers(
      { kind: 'unavailable' },
      { kind: 'steam-not-running' },
      { kind: 'unavailable' },
    );
    const { opts } = shellOpts(shellAccount);
    const handle = connect(opts);
    await settle();
    await nextAttempt();
    expect(signInFailures(opts), 'precondition').toEqual([['steam-not-running']]);
    handle.startSignIn();
    await settle();
    expect(shellAccount).toHaveBeenCalledTimes(3);
    expect(signInFailures(opts)).toEqual([['steam-not-running']]);
  });

  it('[acs-12.1] startSignIn after a failure asks the shell again and joins with the token it answers', async () => {
    const shellAccount = shellAnswers(
      { kind: 'steam-not-running' },
      { kind: 'token', token: SHELL_TOKEN },
    );
    const { opts } = shellOpts(shellAccount);
    const { handle, b } = await bootGate(opts);
    expect(b.joinGame, 'precondition: not joined').not.toHaveBeenCalled();
    handle.startSignIn();
    await settle();
    expect(shellAccount).toHaveBeenCalledTimes(2);
    const b1 = await applyBuild(1, SHELL_TOKEN);
    expect(b1.token).toBe(SHELL_TOKEN);
    expect(b1.joinGame).toHaveBeenCalledTimes(1);
    expect(signInFailures(opts)).toEqual([['steam-not-running']]);
  });

  it('[acs-12.2] startSignIn that fails again reports the shell`s reason, never sign-in-off, and does not join', async () => {
    const shellAccount = shellAnswers({ kind: 'steam-not-running' }, { kind: 'refused' });
    const { opts } = shellOpts(shellAccount);
    const { handle } = await bootGate(opts);
    handle.startSignIn();
    await settle();
    expect(signInFailures(opts)).toEqual([['steam-not-running'], ['steam-refused']]);
    const b1 = await applyBuild(1, 'anon-tok');
    expect(b1.joinGame).not.toHaveBeenCalled();
  });

  it.each<[string, Record<string, unknown>]>([
    ['none', {}],
    ['steam-not-running', {}],
    ['steam-not-running', { accountRequired: false }],
    ['refused', {}],
  ])('[acs-12.2] a shell answer of %s joins nobody on any attempt, with the options %j', async (kind, extra) => {
    const { opts } = gateOpts({ signIn: 'shell', shellAccount: shellAnswers({ kind }), ...extra });
    const { handle, b } = await bootGate(opts);
    handle.reconnectNow();
    await settle();
    const b1 = await applyBuild(1, 'anon-tok');
    expect(b.joinGame, 'the first attempt').not.toHaveBeenCalled();
    expect(b1.joinGame, 'after reconnectNow').not.toHaveBeenCalled();
  });

  it('[acs-12.2] a shell that stays unavailable joins nobody on any attempt, though no account was said to be required', async () => {
    const shellAccount = shellAnswers({ kind: 'unavailable' });
    const { opts } = gateOpts({ signIn: 'shell', shellAccount });
    const handle = connect(opts);
    await settle();
    await nextAttempt();
    const b = await applyBuild(0, 'anon-tok');
    handle.reconnectNow();
    await settle();
    const b1 = await applyBuild(1, 'anon-tok');
    expect(b.joinGame, 'the first connection').not.toHaveBeenCalled();
    expect(b1.joinGame, 'after reconnectNow').not.toHaveBeenCalled();
  });

  it('[acs-12.2] a shell token joins as an account, though no account was said to be required', async () => {
    const shellAccount = shellAnswers({ kind: 'token', token: SHELL_TOKEN });
    const { opts } = gateOpts({ signIn: 'shell', shellAccount });
    const { b } = await bootGate(opts, undefined, SHELL_TOKEN);
    expect(b.token).toBe(SHELL_TOKEN);
    expect(b.joinGame).toHaveBeenCalledTimes(1);
    expect(opts.onAccountRequired).not.toHaveBeenCalled();
  });

  it.each<[string, Record<string, unknown>]>([
    ['absent', {}],
    ['false', { accountRequired: false }],
    ['true', { accountRequired: true }],
  ])('[acs-12.2] continueAnonymously after the shell answered no token joins nobody, with accountRequired %s', async (_label, extra) => {
    const shellAccount = shellAnswers({ kind: 'steam-not-running' });
    const { opts } = gateOpts({ signIn: 'shell', shellAccount, ...extra });
    const { handle, b } = await bootGate(opts);
    handle.continueAnonymously();
    await settle();
    const b1 = await applyBuild(1, 'anon-tok');
    expect(b1.onApplied, 'precondition: the base set was subscribed').toBeDefined();
    expect(b.joinGame, 'the first connection').not.toHaveBeenCalled();
    expect(b1.joinGame, 'after continueAnonymously').not.toHaveBeenCalled();
  });

  it('[acs-12.2] startSignIn after continueAnonymously asks the shell again and connects with its token', async () => {
    const shellAccount = shellAnswers(
      { kind: 'steam-not-running' },
      { kind: 'token', token: SHELL_TOKEN },
    );
    const { opts } = shellOpts(shellAccount);
    const { handle } = await bootGate(opts);
    handle.continueAnonymously();
    await settle();
    await applyBuild(1, 'anon-tok');
    expect(shellAccount, 'precondition: continuing did not ask').toHaveBeenCalledTimes(1);
    handle.startSignIn();
    await settle();
    expect(shellAccount).toHaveBeenCalledTimes(2);
    const b2 = await applyBuild(2, SHELL_TOKEN);
    expect(b2.token).toBe(SHELL_TOKEN);
    expect(b2.joinGame).toHaveBeenCalledTimes(1);
  });

  it('[acs-12.2] the unavailable answer of a superseded attempt does not count: the newest one is retried', async () => {
    const replies: ((answer: unknown) => void)[] = [];
    let asked = 0;
    const shellAccount = vi.fn((): Promise<unknown> => {
      asked += 1;
      if (asked === 1) return Promise.resolve({ kind: 'steam-not-running' });
      return new Promise<unknown>((resolve) => {
        replies.push(resolve);
      });
    });
    const { opts } = shellOpts(shellAccount);
    const { handle } = await bootGate(opts);
    handle.startSignIn();
    handle.startSignIn();
    await settle();
    expect(replies, 'precondition: both asks are pending').toHaveLength(2);
    for (const reply of replies) reply({ kind: 'unavailable' });
    await settle();
    expect(signInFailures(opts)).toEqual([['steam-not-running']]);
    expect(shellAccount).toHaveBeenCalledTimes(3);
    await nextAttempt();
    expect(shellAccount, 'asked again on the ladder').toHaveBeenCalledTimes(4);
    expect(signInFailures(opts)).toEqual([['steam-not-running']]);
  });
});
