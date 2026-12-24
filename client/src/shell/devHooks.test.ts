// @vitest-environment happy-dom
// shell/devHooks — the DEV introspection hooks (the snapshot, the trade, PvP and tactics hooks),
// reached through the module. Each test imports it afresh (vi.resetModules + dynamic imports) with
// every shell module it reads in the same registry, so the store, the identity, the connection,
// the movement state, the stack and the view handles are the instances the hooks read. Fakes enter
// only through `adoptConnection` (a link whose reducers record every call, whose two owner-only
// tables record their callbacks and whose subscription builder answers as the test sets it),
// `adoptIdentity`, `adoptRenderer`, `mountViews`, the movement module's own sends and test zone
// setter, and the store's own upserts and reconciles. The probe's 10 s timeout runs on fake timers.
import { Identity } from 'spacetimedb';
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest';
import type {
  StoreBattle,
  StoreBattleChallenge,
  StoreBattleClock,
  StoreBattleEvent,
  StoreBattleMonster,
  StoreBattleUnit,
  StoreCharacter,
  StoreInventory,
  StoreMonsterPub,
  StoreMoveEvent,
  StorePlayer,
  StoreTacticalBattle,
  StoreTradeSession,
  StoreTradeSessionOffer,
} from '../net/store';
import type { UnitRow } from '../tactics/wasm';
import type { ViewHandles } from './views';

type Hooks = typeof import('./devHooks');
type SessionModule = typeof import('./session');
type MovementModule = typeof import('./movement');
type ConnLink = Parameters<SessionModule['adoptConnection']>[0];
type RendererArg = Parameters<MovementModule['adoptRenderer']>[0];

const ME = 'a1'.repeat(32);
const PEER = 'b2'.repeat(32);
const OTHER = 'c3'.repeat(32);

// Ids past 2^53, so a Number() round-trip shows as a wrong decimal string.
const OWN_EID = 9_007_199_254_740_993n;
const BIG_A = 9_007_199_254_740_995n;
const BIG_B = 9_007_199_254_740_997n;
const BIG_C = 9_007_199_254_740_999n;
const BATTLE_ID = 9_007_199_254_741_001n;
const BYSTANDER_BATTLE_ID = 9_007_199_254_741_003n;

// --- the fresh registry ------------------------------------------------------------------------

interface Loaded {
  readonly hooks: Hooks;
  readonly session: SessionModule;
  readonly movement: MovementModule;
  readonly frames: typeof import('./frames');
  readonly views: typeof import('./views');
  readonly menu: typeof import('./menu');
  readonly config: typeof import('./config');
  readonly worldScope: typeof import('../net/worldScope');
}

async function fresh(): Promise<Loaded> {
  vi.resetModules();
  await import('../../../client-wasm/pkg/client_wasm.js');
  const session = await import('./session');
  const movement = await import('./movement');
  const frames = await import('./frames');
  const views = await import('./views');
  const menu = await import('./menu');
  const config = await import('./config');
  const worldScope = await import('../net/worldScope');
  const hooks = await import('./devHooks');
  return { hooks, session, movement, frames, views, menu, config, worldScope };
}

// --- the recording link ------------------------------------------------------------------------

type Cb = () => void;

/** One owner-only view as the SDK cache exposes it: its rows and its row-callback registry. */
interface FakeTable {
  readonly rows: unknown[];
  readonly iter: () => IterableIterator<unknown>;
  readonly onInsert: Mock<(cb: Cb) => void>;
  readonly onDelete: Mock<(cb: Cb) => void>;
  readonly removeOnInsert: Mock<(cb: Cb) => void>;
  readonly removeOnDelete: Mock<(cb: Cb) => void>;
  /** Run every insert (delete) callback registered and not removed. */
  readonly fireInsert: () => void;
  readonly fireDelete: () => void;
}

function fakeTable(): FakeTable {
  const rows: unknown[] = [];
  const inserts = new Set<Cb>();
  const deletes = new Set<Cb>();
  return {
    rows,
    iter: () => rows.values(),
    onInsert: vi.fn((cb: Cb): void => {
      inserts.add(cb);
    }),
    onDelete: vi.fn((cb: Cb): void => {
      deletes.add(cb);
    }),
    removeOnInsert: vi.fn((cb: Cb): void => {
      inserts.delete(cb);
    }),
    removeOnDelete: vi.fn((cb: Cb): void => {
      deletes.delete(cb);
    }),
    fireInsert: (): void => {
      for (const cb of [...inserts]) cb();
    },
    fireDelete: (): void => {
      for (const cb of [...deletes]) cb();
    },
  };
}

type SubMode = 'applied' | 'error' | 'throw' | 'silent';

interface FakeLink {
  /** Whether `live()` answers the live handle (false: it answers undefined). */
  liveUp: boolean;
  /** Whether `enqueueMove` rejects. */
  rejectMoves: boolean;
  /** What `worldScope()` answers. */
  scope: unknown;
  /** How the next subscription answers. */
  subMode: SubMode;
  /** Every reducer call, oldest first: its name and its argument. */
  readonly calls: (readonly [string, unknown])[];
  /** Every promise a reducer call returned, oldest first. */
  readonly returned: Promise<void>[];
  readonly challenges: unknown[];
  readonly deploy: FakeTable;
  readonly queue: FakeTable;
  /** The query lists handed to `subscribe`, oldest first. */
  readonly subscribed: string[][];
  unsubscribed: number;
}

function adoptFakeLink(session: SessionModule): FakeLink {
  const link: FakeLink = {
    liveUp: true,
    rejectMoves: false,
    scope: undefined,
    subMode: 'applied',
    calls: [],
    returned: [],
    challenges: [],
    deploy: fakeTable(),
    queue: fakeTable(),
    subscribed: [],
    unsubscribed: 0,
  };
  const reducers = new Proxy(
    {},
    {
      get:
        (_target, name) =>
        (args: unknown): Promise<void> => {
          link.calls.push([String(name), args]);
          const p =
            name === 'enqueueMove' && link.rejectMoves
              ? Promise.reject(new Error('stale seq'))
              : Promise.resolve();
          link.returned.push(p);
          return p;
        },
    },
  );
  interface Builder {
    onApplied(cb: Cb): Builder;
    onError(cb: Cb): Builder;
    subscribe(queries: string[]): { unsubscribe(): void };
  }
  const subscriptionBuilder = (): Builder => {
    let applied: Cb | undefined;
    let errored: Cb | undefined;
    const builder: Builder = {
      onApplied(cb: Cb): Builder {
        applied = cb;
        return builder;
      },
      onError(cb: Cb): Builder {
        errored = cb;
        return builder;
      },
      subscribe(queries: string[]) {
        if (link.subMode === 'throw') throw new Error('bad query');
        link.subscribed.push([...queries]);
        const mode = link.subMode;
        void Promise.resolve().then(() => {
          if (mode === 'applied') applied?.();
          if (mode === 'error') errored?.();
        });
        return {
          unsubscribe: (): void => {
            link.unsubscribed += 1;
          },
        };
      },
    };
    return builder;
  };
  const live = {
    reducers,
    db: {
      battleChallenge: { iter: () => link.challenges.values() },
      myBattleDeploy: link.deploy,
      myBattleQueue: link.queue,
    },
    subscriptionBuilder,
  };
  session.adoptConnection({
    linkFrozen: () => false,
    live: () => (link.liveUp ? live : undefined),
    sessionState: () => 'hidden',
    worldScope: () => link.scope,
  } as unknown as ConnLink);
  return link;
}

// --- fixtures ----------------------------------------------------------------------------------

function player(identity: string, entityId: bigint, name: string): StorePlayer {
  return { identity, entityId, name, online: true, discriminator: 0, leadLevel: 0 };
}

function character(entityId: bigint, tileX: number, tileY: number): StoreCharacter {
  return {
    entityId,
    zoneId: 0,
    tileX,
    tileY,
    facing: 'South',
    action: 'Idle',
    moveStartedAtMs: 0n,
    moveQueue: [{ Step: 'East' }],
    ackedSeq: BIG_A,
    writtenAtMs: 0n,
    held: false,
  };
}

function monster(
  monsterId: bigint,
  ownerIdentity: string,
  over: Partial<StoreMonsterPub> = {},
): StoreMonsterPub {
  return {
    monsterId,
    ownerIdentity,
    speciesId: 1,
    nickname: 'Pip',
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
    tier: 1,
    essence: {} as StoreMonsterPub['essence'],
    trustTier: 'Neutral',
    qualityTimeTier: 0,
    nutritionPct: 0,
    lastCareAtMs: 0n,
    ...over,
  };
}

function battleMonster(currentHp: number, knownSkillIds: number[]): StoreBattleMonster {
  return {
    speciesId: 1,
    affinity: 'Fire',
    level: 5,
    currentHp,
    maxHp: 30,
    statHp: 30,
    statAttack: 5,
    statDefense: 5,
    statSpeed: 5,
    statSpAttack: 5,
    statSpDefense: 5,
    knownSkillIds,
    status: null,
  };
}

function battle(
  battleId: bigint,
  a: string,
  b: string,
  outcome: string,
  over: Partial<StoreBattle> = {},
): StoreBattle {
  return {
    battleId,
    playerIdentity: a,
    opponentIdentity: b,
    outcome,
    turnNumber: 1,
    sideA: { active: 0, team: [] },
    sideB: { active: 0, team: [] },
    partyMonsterIds: [],
    opponentMonsterIds: [],
    createdAtMs: 0n,
    weather: null,
    ...over,
  };
}

function offer(monsterIds: bigint[], currency: bigint): StoreTradeSessionOffer {
  return { monsterIds, items: [{ itemId: 3, qty: 2 }], currency, cards: [] };
}

function session(
  sessionId: bigint,
  opener: string,
  partner: string,
  over: Partial<StoreTradeSession> = {},
): StoreTradeSession {
  return {
    sessionId,
    opener,
    partner,
    openerOffer: offer([], 0n),
    partnerOffer: offer([], 0n),
    openerConfirmed: false,
    partnerConfirmed: false,
    revision: 1n,
    createdAtMs: 0n,
    ...over,
  };
}

function tactical(battleId: bigint, over: Partial<StoreTacticalBattle> = {}): StoreTacticalBattle {
  return {
    battleId,
    kind: 'Pvp',
    format: 2,
    mapId: 1,
    contentVersion: 1,
    phase: 'Active',
    round: 3,
    initiative: [7, 3],
    turnIdx: 1,
    turnState: { kind: 'Advancing' },
    tiePrioritySide: 'A',
    pendingPadMs: 0,
    attackDamageDealtA: 0,
    attackDamageDealtB: 0,
    ...over,
  };
}

function clock(
  clockId: bigint,
  battleId: bigint,
  side: 'A' | 'B',
  owner: string,
  autopassCount: number,
  deadlineMs: bigint | null,
): StoreBattleClock {
  return {
    clockId,
    battleId,
    side,
    player: owner,
    windowSeq: 1,
    windowOpenMs: null,
    deadlineMs,
    windowsThisUnitTurn: 0,
    idleMsTotal: 0n,
    autopassCount,
  };
}

function unit(
  unitId: number,
  battleId: bigint,
  owner: string,
  side: 'A' | 'B',
  hp: { cur: number; max: number },
): StoreBattleUnit {
  const row = {
    id: unitId,
    side,
    pos: { x: unitId, y: unitId + 1 },
    cur_hp: hp.cur,
    stats: { hp: hp.max },
    state: 'Alive',
  } as unknown as UnitRow;
  return {
    unitId,
    battleId,
    owner,
    monsterId: null,
    affinity: 'Fire' as StoreBattleUnit['affinity'],
    row,
  };
}

function event(eventId: bigint, battleId: bigint, seq: number, payload: unknown): StoreBattleEvent {
  return { eventId, battleId, seq, round: 1, payload: payload as StoreBattleEvent['payload'] };
}

/** ME's Active Pvp battle (side B) with two units, two clocks and three events, beside a later
 *  bystanders' battle with its own tactical row, unit and event. */
function seedTactical(m: Loaded, ownDeadline: bigint | null): void {
  const s = m.session.store;
  s.upsertBattle(battle(BATTLE_ID, PEER, ME, 'Ongoing'));
  s.upsertBattle(battle(BYSTANDER_BATTLE_ID, PEER, OTHER, 'Ongoing'));
  s.reconcileTacticalBattlesFromView([
    tactical(BATTLE_ID),
    tactical(BYSTANDER_BATTLE_ID, { round: 9, kind: 'Practice' }),
  ]);
  s.reconcileBattleClocksFromView([
    clock(1n, BATTLE_ID, 'A', PEER, 2, BIG_C),
    clock(2n, BATTLE_ID, 'B', ME, 1, ownDeadline),
    clock(3n, BYSTANDER_BATTLE_ID, 'A', OTHER, 5, 77n),
  ]);
  s.reconcileBattleUnitsFromView([
    unit(3, BATTLE_ID, ME, 'B', { cur: 9, max: 20 }),
    unit(7, BATTLE_ID, PEER, 'A', { cur: 14, max: 25 }),
    unit(11, BYSTANDER_BATTLE_ID, OTHER, 'A', { cur: 1, max: 1 }),
  ]);
  s.reconcileBattleEventsFromView([
    event(1n, BATTLE_ID, 0, { tag: 'Moved', value: { unit: 3 } }),
    event(2n, BATTLE_ID, 1, { tag: 'RoundStart', value: 2 }),
    event(3n, BATTLE_ID, 2, { tag: 'BattleEnd', value: { how: { tag: 'Knockout' } } }),
    event(4n, BYSTANDER_BATTLE_ID, 0, { tag: 'Moved', value: { unit: 11 } }),
  ]);
  s.flushBatch();
}

/** Mount a renderer whose source-to-CSS scale is 3, with or without its art account. */
function adoptFakeRenderer(
  movement: MovementModule,
  art: unknown,
): { readonly setPostStack: Mock<(arg: unknown) => void> } {
  const setPostStack = vi.fn<(arg: unknown) => void>();
  const r: Record<string, unknown> = {
    screenFor: (p: { x: number; y: number }) => ({ x: p.x * 3 + 10, y: p.y * 3 + 10 }),
    setPostStack,
  };
  if (art !== undefined) r.describeArt = () => art;
  movement.adoptRenderer(r as unknown as RendererArg);
  return { setPostStack };
}

/** Let every zero-delay timer queued so far run. */
const macrotask = (): Promise<void> =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// --- the roster and inertness ------------------------------------------------------------------

describe('shell/devHooks: the roster and inertness', () => {
  it('exports exactly the four hooks', async () => {
    const m = await fresh();
    expect(Object.keys(m.hooks).sort()).toEqual([
      'mrPvpHook',
      'mrTacticsHook',
      'mrTradeHook',
      'snapshot',
    ]);
  });

  it('importing the module registers no store, window or document listener and sets no window hook', async () => {
    vi.resetModules();
    // Every module it imports loads first, so the import below evaluates the module's own scope.
    await import('../../../client-wasm/pkg/client_wasm.js');
    const session = await import('./session');
    await import('./movement');
    await import('./frames');
    await import('./views');
    await import('./menu');
    await import('./battleFrame');
    await import('./config');
    await import('../net/worldScope');
    await import('../ui/tradeSessionModel');
    await import('../tactics/wasm');
    await macrotask();
    const onBatch = vi.spyOn(session.store, 'onBatchApplied');

    const seen: string[] = [];
    type Adder = { addEventListener: EventTarget['addEventListener'] };
    const undo: Array<() => void> = [];
    const targets: readonly EventTarget[] = [window, document];
    for (const target of targets) {
      const hadOwn = Object.getOwnPropertyDescriptor(target, 'addEventListener') !== undefined;
      const previous = target.addEventListener;
      (target as Adder).addEventListener = (
        type: string,
        handler: EventListenerOrEventListenerObject | null,
        options?: boolean | AddEventListenerOptions,
      ): void => {
        seen.push(type);
        previous.call(target, type, handler, options);
      };
      undo.push(() => {
        if (hadOwn) (target as Adder).addEventListener = previous;
        else delete (target as unknown as { addEventListener?: unknown }).addEventListener;
      });
    }
    try {
      const probe = (): void => undefined;
      document.addEventListener('mr-probe', probe);
      document.removeEventListener('mr-probe', probe);
      expect(seen, 'precondition: the listener observer sees a probe').toEqual(['mr-probe']);
      seen.length = 0;

      const hooks = await import('./devHooks');
      await macrotask();
      expect(seen).toEqual([]);
      expect(onBatch).not.toHaveBeenCalled();
      for (const key of ['__game', '__mrTrade', '__mrPvp', '__mrTactics']) {
        expect(key in window, key).toBe(false);
      }
      // Control: the module loaded and its hooks are callable.
      expect(typeof hooks.snapshot).toBe('function');
    } finally {
      for (const u of undo) u();
    }
  });
});

// --- snapshot ----------------------------------------------------------------------------------

describe('shell/devHooks: snapshot()', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('reports the step interval and the queue cap of the config', async () => {
    const m = await fresh();
    const snap = m.hooks.snapshot();
    expect(snap.stepMs).toBe(m.config.STEP_MS);
    expect(snap.queueCap).toBe(m.config.QUEUE_CAP);
  });

  it('reads the identity live: a later adoptIdentity shows in the next snapshot', async () => {
    const m = await fresh();
    expect(m.hooks.snapshot().identity).toBe('');
    m.session.adoptIdentity(ME);
    expect(m.hooks.snapshot().identity).toBe(ME);
  });

  it('hands out the session ready promise', async () => {
    const m = await fresh();
    expect(m.hooks.snapshot().ready).toBe(m.session.ready);
  });

  it('reads the drawn map live: the test zone setter shows in the next snapshot', async () => {
    const m = await fresh();
    const before = m.hooks.snapshot().map;
    expect(before).toBe(m.movement.rawMap);
    m.movement.setRawMapZoneForTest(1);
    expect(m.movement.rawMap, 'precondition: the setter replaced the map').not.toBe(before);
    expect(m.hooks.snapshot().map).toBe(m.movement.rawMap);
  });

  it('own entity id, auth tile and sync are null without an own player row', async () => {
    const m = await fresh();
    m.session.adoptIdentity(ME);
    m.session.store.upsertCharacter(character(OWN_EID, 3, 4), 1_000);
    const snap = m.hooks.snapshot();
    expect(snap.ownEntityId).toBeNull();
    expect(snap.ownAuthTile).toBeNull();
    expect(snap.ownSync).toBeNull();
  });

  it('own entity id is the decimal string of the own player row', async () => {
    const m = await fresh();
    m.session.adoptIdentity(ME);
    m.session.store.upsertPlayer(player(ME, OWN_EID, 'Me'));
    expect(m.hooks.snapshot().ownEntityId).toBe('9007199254740993');
  });

  it('own auth tile and sync come from the own character row, the ack as a decimal string', async () => {
    const m = await fresh();
    m.session.adoptIdentity(ME);
    m.session.store.upsertPlayer(player(ME, OWN_EID, 'Me'));
    m.session.store.upsertPlayer(player(PEER, 8n, 'Peer'));
    m.session.store.upsertCharacter(character(8n, 9, 9), 1_000);
    m.session.store.upsertCharacter(character(OWN_EID, 3, 4), 1_000);
    const snap = m.hooks.snapshot();
    expect(snap.ownAuthTile).toEqual({ x: 3, y: 4 });
    expect(snap.ownSync).toEqual({
      zoneId: 0,
      moveQueue: [{ Step: 'East' }],
      ackedSeq: '9007199254740995',
    });
  });

  it('clock() answers exactly the offset, a null Delta before a write sample, the write-sample count and the default adaptive playback [wr261204-p.8]', async () => {
    vi.stubEnv('VITE_MR_REMOTE_WATCHER', 'off');
    const m = await fresh();
    expect(m.hooks.snapshot().clock()).toStrictEqual({
      offsetMs: performance.timeOrigin,
      deltaMs: null,
      samples: 0,
      playback: 'adaptive',
      watcher: 'off',
    });
  });

  it('clock() reads the server clock live: a write sample shows in the next answer, Delta at the frame length', async () => {
    vi.stubEnv('VITE_MR_REMOTE_WATCHER', 'off');
    const m = await fresh();
    const { serverClock } = await import('./battleFrame');
    const drawn = m.movement.rawMap.zone_id;
    serverClock.offerRow(
      { kind: 'update', fromZoneId: drawn },
      { zoneId: drawn, writtenAtMs: 1_750_000_002_000n, moveStartedAtMs: 1_750_000_002_400n },
      2_000,
      drawn,
    );
    // One on-time sample: Delta is the floor, one frame of 1000/60 ms before any world frame.
    expect(m.hooks.snapshot().clock()).toStrictEqual({
      offsetMs: 1_750_000_000_000,
      deltaMs: 1000 / 60,
      samples: 1,
      playback: 'adaptive',
      watcher: 'off',
    });
  });

  it('clock() reports the clock playback when the flag selects it', async () => {
    vi.stubEnv('VITE_MR_REMOTE_PLAYBACK', 'clock');
    try {
      const m = await fresh();
      expect(m.hooks.snapshot().clock().playback).toBe('clock');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('own predicted tile is null before the predictor holds a prediction', async () => {
    const m = await fresh();
    expect(m.movement.predictor.predicted, 'precondition: no prediction yet').toBeUndefined();
    expect(m.hooks.snapshot().ownPredictedTile).toBeNull();
  });

  it('maps every character with its interpolation history, oldest first', async () => {
    const m = await fresh();
    m.session.store.upsertCharacter(character(OWN_EID, 3, 4), 1_000);
    m.session.store.upsertCharacter(character(OWN_EID, 4, 4), 2_000);
    m.session.store.upsertCharacter(character(8n, 1, 1), 1_000);
    expect(m.hooks.snapshot().characters).toEqual([
      {
        entityId: '9007199254740993',
        zoneId: 0,
        tileX: 4,
        tileY: 4,
        facing: 'South',
        action: 'Idle',
        history: [
          { x: 3, y: 4 },
          { x: 4, y: 4 },
        ],
      },
      {
        entityId: '8',
        zoneId: 0,
        tileX: 1,
        tileY: 1,
        facing: 'South',
        action: 'Idle',
        history: [{ x: 1, y: 1 }],
      },
    ]);
  });

  // A character entry carries no interpolation ring.
  it('maps every character with no history [wr261204-z.3]', async () => {
    const m = await fresh();
    m.session.store.upsertCharacter(character(OWN_EID, 3, 4), 1_000);
    m.session.store.upsertCharacter(character(OWN_EID, 4, 4), 2_000);
    m.session.store.upsertCharacter(character(8n, 1, 1), 1_000);
    const chars = m.hooks.snapshot().characters;
    expect(chars.map((c) => [c.entityId, c.tileX, c.tileY])).toEqual([
      ['9007199254740993', 4, 4],
      ['8', 1, 1],
    ]);
    for (const c of chars) expect(Object.keys(c)).not.toContain('history');
  });

  // clock() names no playback, and its watcher is on whatever the removed variables say.
  it('clock() has no playback key and its watcher is on with VITE_MR_REMOTE_WATCHER=off [wr261204-z.3]', async () => {
    vi.stubEnv('VITE_MR_REMOTE_WATCHER', 'off');
    vi.stubEnv('VITE_MR_REMOTE_PLAYBACK', 'clock');
    const m = await fresh();
    const c = m.hooks.snapshot().clock();
    expect(Object.keys(c)).not.toContain('playback');
    expect(c.watcher).toBe('on');
    expect(c.samples).toBe(0);
  });

  // The snapshot has no queue cap.
  it('the snapshot has no queueCap [wr261204-z.3]', async () => {
    const m = await fresh();
    const snap = m.hooks.snapshot();
    expect(snap.stepMs).toBe(m.config.STEP_MS);
    expect(Object.keys(snap)).not.toContain('queueCap');
  });

  it('reports the presence, monster, battle and inventory counts of the store', async () => {
    const m = await fresh();
    const s = m.session.store;
    s.upsertPlayer(player(ME, OWN_EID, 'Me'));
    s.upsertPlayer(player(PEER, 8n, 'Peer'));
    s.upsertMonster(monster(1n, ME));
    s.upsertMonster(monster(2n, ME));
    s.upsertMonster(monster(3n, PEER));
    s.upsertBattle(battle(BATTLE_ID, ME, PEER, 'Ongoing'));
    const stacks: StoreInventory[] = [
      { invId: 1n, ownerIdentity: ME, itemId: 1, count: 1 },
      { invId: 2n, ownerIdentity: ME, itemId: 2, count: 1 },
      { invId: 3n, ownerIdentity: ME, itemId: 3, count: 1 },
      { invId: 4n, ownerIdentity: PEER, itemId: 3, count: 1 },
    ];
    s.reconcileInventoryFromView(stacks);
    const snap = m.hooks.snapshot();
    expect(snap.presenceCount).toBe(2);
    expect(snap.monsterCount).toBe(3);
    expect(snap.battleCount).toBe(1);
    expect(snap.inventoryRowCount).toBe(4);
  });

  it('maps the own monsters only, their ids as decimal strings', async () => {
    const m = await fresh();
    m.session.adoptIdentity(ME);
    m.session.store.upsertMonster(
      monster(BIG_A, ME, { speciesId: 4, nickname: 'Ash', level: 9, partySlot: 2 }),
    );
    m.session.store.upsertMonster(monster(BIG_B, PEER));
    expect(m.hooks.snapshot().ownMonsters).toEqual([
      { monsterId: '9007199254740995', speciesId: 4, nickname: 'Ash', level: 9, partySlot: 2 },
    ]);
  });

  it('maps the own inventory only, its ids as decimal strings', async () => {
    const m = await fresh();
    m.session.adoptIdentity(ME);
    m.session.store.reconcileInventoryFromView([
      { invId: BIG_A, ownerIdentity: ME, itemId: 6, count: 11 },
      { invId: BIG_B, ownerIdentity: PEER, itemId: 7, count: 1 },
    ]);
    expect(m.hooks.snapshot().ownInventory).toEqual([
      { invId: '9007199254740995', itemId: 6, count: 11 },
    ]);
  });

  it('the stack is a copy of the context stack: changing it leaves the module stack whole', async () => {
    const m = await fresh();
    const before = [...m.frames.contextStack];
    const snap = m.hooks.snapshot();
    expect(snap.stack).toEqual(before);
    expect(snap.stack).not.toBe(m.frames.contextStack);
    snap.stack.push(snap.stack[0] as (typeof snap.stack)[number]);
    expect([...m.frames.contextStack]).toEqual(before);
  });

  it('nav entry is null while no main menu is mounted', async () => {
    const m = await fresh();
    expect(m.hooks.snapshot().navActive).toBeNull();
  });

  it('nav entry is null while the mounted main menu is hidden', async () => {
    const m = await fresh();
    m.views.mountViews({ menuView: { visible: false } as unknown as ViewHandles['menuView'] });
    expect(m.hooks.snapshot().navActive).toBeNull();
  });

  it('nav entry is the menu state cursor while the main menu shows', async () => {
    const m = await fresh();
    m.views.mountViews({ menuView: { visible: true } as unknown as ViewHandles['menuView'] });
    const item = m.menu.menuState.nav.item;
    expect(typeof item, 'precondition: the menu cursor names an entry').toBe('string');
    expect(m.hooks.snapshot().navActive).toBe(item);
  });

  it('stage scale and art are null without a renderer', async () => {
    const m = await fresh();
    const snap = m.hooks.snapshot();
    expect(snap.stageScale).toBeNull();
    expect(snap.art).toBeNull();
  });

  it('stage scale is the renderer source-to-CSS scale, measured through its transform', async () => {
    const m = await fresh();
    adoptFakeRenderer(m.movement, undefined);
    expect(m.hooks.snapshot().stageScale).toBe(3);
  });

  it('art is the renderer account, and null from a renderer without one', async () => {
    const m = await fresh();
    adoptFakeRenderer(m.movement, undefined);
    expect(m.hooks.snapshot().art).toBeNull();
    const account = { terrain: 2 };
    adoptFakeRenderer(m.movement, account);
    expect(m.hooks.snapshot().art).toBe(account);
  });

  it('setPostStack hands the toggles to the renderer', async () => {
    const m = await fresh();
    const r = adoptFakeRenderer(m.movement, undefined);
    const toggles = { bloom: true } as unknown as Parameters<
      ReturnType<Hooks['snapshot']>['setPostStack']
    >[0];
    m.hooks.snapshot().setPostStack(toggles);
    expect(r.setPostStack).toHaveBeenCalledTimes(1);
    expect(r.setPostStack).toHaveBeenCalledWith({ toggles });
  });

  it('ongoing battle is null without one, else its id as a string, outcome and turn', async () => {
    const m = await fresh();
    m.session.adoptIdentity(ME);
    expect(m.hooks.snapshot().ongoingBattle).toBeNull();
    m.session.store.upsertBattle(battle(BATTLE_ID, PEER, ME, 'Ongoing', { turnNumber: 6 }));
    expect(m.hooks.snapshot().ongoingBattle).toEqual({
      battleId: '9007199254741001',
      outcome: 'Ongoing',
      turnNumber: 6,
    });
  });

  it('world scope is the initial scope summary without a connection', async () => {
    const m = await fresh();
    expect(m.hooks.snapshot().worldScope).toEqual(
      m.worldScope.describeScope(m.worldScope.INITIAL_SCOPE),
    );
  });

  it('world scope is the connection own summary with one', async () => {
    const m = await fresh();
    const link = adoptFakeLink(m.session);
    const summary = { own: 'active', zones: [{ zoneId: 4, state: 'active' }], settled: true };
    link.scope = summary;
    expect(m.hooks.snapshot().worldScope).toBe(summary);
  });

  it('step, jump and the test zone setter are the movement module functions', async () => {
    const m = await fresh();
    const snap = m.hooks.snapshot();
    expect(snap.step).toBe(m.movement.step);
    expect(snap.jump).toBe(m.movement.jump);
    expect(snap.setRawMapZoneForTest).toBe(m.movement.setRawMapZoneForTest);
  });

  it('reads the move send count live: a step sent shows in the next snapshot', async () => {
    const m = await fresh();
    adoptFakeLink(m.session);
    // The own rows seed the predictor, which a sent step needs.
    m.session.adoptIdentity(ME);
    m.session.store.upsertPlayer(player(ME, OWN_EID, 'Me'));
    m.session.store.upsertCharacter(whyRow(OWN_EID, 1, 1, { moveQueue: [], ackedSeq: 0n }), 1_000);
    m.movement.reconcileFromStore();
    expect(m.hooks.snapshot().moveSendCount).toBe(0);
    m.hooks.snapshot().step('North');
    expect(m.movement.moveSendCount, 'precondition: the step was sent').toBe(1);
    expect(m.hooks.snapshot().moveSendCount).toBe(1);
  });

  it('reads the move reject count live: a rejected step shows in the next snapshot', async () => {
    const m = await fresh();
    const link = adoptFakeLink(m.session);
    link.rejectMoves = true;
    // The own rows seed the predictor, which a sent step needs.
    m.session.adoptIdentity(ME);
    m.session.store.upsertPlayer(player(ME, OWN_EID, 'Me'));
    m.session.store.upsertCharacter(whyRow(OWN_EID, 1, 1, { moveQueue: [], ackedSeq: 0n }), 1_000);
    m.movement.reconcileFromStore();
    m.hooks.snapshot().step('North');
    await macrotask();
    expect(m.movement.moveRejectCount, 'precondition: the rejection was seen').toBe(1);
    expect(m.hooks.snapshot().moveRejectCount).toBe(1);
  });
});

// --- mrTradeHook -------------------------------------------------------------------------------

describe('shell/devHooks: mrTradeHook', () => {
  it('allPlayers maps every player to its identity and name', async () => {
    const m = await fresh();
    m.session.store.upsertPlayer(player(ME, OWN_EID, 'Me'));
    m.session.store.upsertPlayer(player(PEER, 8n, 'Peer'));
    expect(m.hooks.mrTradeHook.allPlayers()).toEqual([
      { identity: ME, name: 'Me' },
      { identity: PEER, name: 'Peer' },
    ]);
  });

  it('openTradeSession sends the partner as an Identity of the hex and returns the call', async () => {
    const m = await fresh();
    const link = adoptFakeLink(m.session);
    const r = m.hooks.mrTradeHook.openTradeSession(PEER);
    expect(link.calls.map(([name]) => name)).toEqual(['openTradeSession']);
    const args = link.calls[0]?.[1] as { partner: Identity };
    expect(args.partner.toHexString()).toBe(new Identity(PEER).toHexString());
    expect(r).toBe(link.returned[0]);
  });

  it.each([
    [
      'setTradeOffer',
      (h: Hooks) =>
        h.mrTradeHook.setTradeOffer('9007199254740993', {
          monsterIds: ['9007199254740995', '5'],
          items: [{ itemId: 3, qty: 2 }],
          currency: '9007199254740997',
        }),
      {
        sessionId: OWN_EID,
        monsterIds: [BIG_A, 5n],
        items: [{ itemId: 3, qty: 2 }],
        currency: BIG_B,
      },
    ],
    [
      'confirmTradeSession',
      (h: Hooks) => h.mrTradeHook.confirmTradeSession('9007199254740993', '9007199254740995'),
      { sessionId: OWN_EID, revision: BIG_A },
    ],
    [
      'cancelTradeSession',
      (h: Hooks) => h.mrTradeHook.cancelTradeSession('9007199254740993'),
      { sessionId: OWN_EID },
    ],
  ] as const)('%s sends its decimal-string arguments as BigInts', async (name, call, expected) => {
    const m = await fresh();
    const link = adoptFakeLink(m.session);
    const r = call(m.hooks);
    expect(link.calls).toEqual([[name, expected]]);
    expect(r).toBe(link.returned[0]);
  });

  it.each([
    ['openTradeSession', (h: Hooks) => h.mrTradeHook.openTradeSession(PEER)],
    [
      'setTradeOffer',
      (h: Hooks) => h.mrTradeHook.setTradeOffer('1', { monsterIds: [], items: [], currency: '0' }),
    ],
    ['confirmTradeSession', (h: Hooks) => h.mrTradeHook.confirmTradeSession('1', '1')],
    ['cancelTradeSession', (h: Hooks) => h.mrTradeHook.cancelTradeSession('1')],
  ] as const)('%s returns undefined and sends nothing without a live handle', async (_name, call) => {
    const m = await fresh();
    expect(call(m.hooks)).toBeUndefined();
    const link = adoptFakeLink(m.session);
    link.liveUp = false;
    expect(call(m.hooks)).toBeUndefined();
    expect(link.calls).toEqual([]);
  });

  it('mySessions maps only the own sessions, every id, revision and coin as a string', async () => {
    const m = await fresh();
    m.session.adoptIdentity(ME);
    m.session.store.reconcileTradeSessionsFromView([
      session(BIG_C, PEER, ME, {
        revision: BIG_B,
        openerConfirmed: true,
        openerOffer: offer([BIG_A], 0n),
        partnerOffer: offer([], BIG_B),
      }),
      session(OWN_EID, PEER, OTHER),
    ]);
    expect(m.hooks.mrTradeHook.mySessions()).toEqual([
      {
        sessionId: '9007199254740999',
        opener: PEER,
        partner: ME,
        revision: '9007199254740997',
        openerConfirmed: true,
        partnerConfirmed: false,
        openerOffer: {
          monsterIds: ['9007199254740995'],
          items: [{ itemId: 3, qty: 2 }],
          currency: '0',
        },
        partnerOffer: {
          monsterIds: [],
          items: [{ itemId: 3, qty: 2 }],
          currency: '9007199254740997',
        },
      },
    ]);
  });

  it('mySessions offers carry exactly the session-offer shape (no cards)', async () => {
    const m = await fresh();
    m.session.adoptIdentity(ME);
    m.session.store.reconcileTradeSessionsFromView([session(1n, ME, PEER)]);
    const [own] = m.hooks.mrTradeHook.mySessions();
    expect(Object.keys(own?.openerOffer ?? {}).sort()).toEqual(['currency', 'items', 'monsterIds']);
    expect(Object.keys(own?.partnerOffer ?? {}).sort()).toEqual([
      'currency',
      'items',
      'monsterIds',
    ]);
  });
});

// --- mrPvpHook ---------------------------------------------------------------------------------

describe('shell/devHooks: mrPvpHook', () => {
  it('challengePvp sends the target as an Identity of the hex and the party ids as BigInts', async () => {
    const m = await fresh();
    const link = adoptFakeLink(m.session);
    const r = m.hooks.mrPvpHook.challengePvp(PEER, ['9007199254740995', '2']);
    expect(link.calls.map(([name]) => name)).toEqual(['challengePvp']);
    const args = link.calls[0]?.[1] as { target: Identity; partyIds: bigint[] };
    expect(args.target.toHexString()).toBe(new Identity(PEER).toHexString());
    expect(args.partyIds).toEqual([BIG_A, 2n]);
    expect(r).toBe(link.returned[0]);
  });

  it.each([
    [
      'acceptChallenge',
      (h: Hooks) => h.mrPvpHook.acceptChallenge('9007199254740993', ['9007199254740995']),
      { challengeId: OWN_EID, partyIds: [BIG_A] },
    ],
    [
      'declineChallenge',
      (h: Hooks) => h.mrPvpHook.declineChallenge('9007199254740993'),
      { challengeId: OWN_EID },
    ],
    [
      'cancelChallenge',
      (h: Hooks) => h.mrPvpHook.cancelChallenge('9007199254740993'),
      { challengeId: OWN_EID },
    ],
  ] as const)('%s sends its decimal-string arguments as BigInts', async (name, call, expected) => {
    const m = await fresh();
    const link = adoptFakeLink(m.session);
    const r = call(m.hooks);
    expect(link.calls).toEqual([[name, expected]]);
    expect(r).toBe(link.returned[0]);
  });

  it.each([
    ['challengePvp', (h: Hooks) => h.mrPvpHook.challengePvp(PEER, ['1'])],
    ['acceptChallenge', (h: Hooks) => h.mrPvpHook.acceptChallenge('1', ['1'])],
    ['declineChallenge', (h: Hooks) => h.mrPvpHook.declineChallenge('1')],
    ['cancelChallenge', (h: Hooks) => h.mrPvpHook.cancelChallenge('1')],
  ] as const)('%s returns undefined and sends nothing without a live handle', async (_name, call) => {
    const m = await fresh();
    expect(call(m.hooks)).toBeUndefined();
    const link = adoptFakeLink(m.session);
    link.liveUp = false;
    expect(call(m.hooks)).toBeUndefined();
    expect(link.calls).toEqual([]);
  });

  it('allChallenges maps every challenge row, its id as a decimal string', async () => {
    const m = await fresh();
    const row: StoreBattleChallenge = {
      challengeId: BIG_A,
      challenger: ME,
      target: PEER,
      challengerPartyIds: [1n],
      status: 'Pending',
      createdAtMs: 0n,
    };
    m.session.store.upsertChallenge(row);
    expect(m.hooks.mrPvpHook.allChallenges()).toEqual([
      { challengeId: '9007199254740995', challenger: ME, target: PEER, status: 'Pending' },
    ]);
  });

  it('allPlayers maps every player to its identity and name', async () => {
    const m = await fresh();
    m.session.store.upsertPlayer(player(PEER, 8n, 'Peer'));
    expect(m.hooks.mrPvpHook.allPlayers()).toEqual([{ identity: PEER, name: 'Peer' }]);
  });

  it('challengeFormats is empty without a connection and without a live handle', async () => {
    const m = await fresh();
    expect(m.hooks.mrPvpHook.challengeFormats()).toEqual([]);
    const link = adoptFakeLink(m.session);
    link.challenges.push({
      challengeId: 1n,
      challenger: new Identity(ME),
      target: new Identity(PEER),
      format: 2,
    });
    link.liveUp = false;
    expect(m.hooks.mrPvpHook.challengeFormats()).toEqual([]);
  });

  it('challengeFormats maps every cached challenge row, identities as hex strings', async () => {
    const m = await fresh();
    const link = adoptFakeLink(m.session);
    link.challenges.push(
      { challengeId: BIG_A, challenger: new Identity(ME), target: new Identity(PEER), format: 2 },
      { challengeId: 4n, challenger: new Identity(PEER), target: new Identity(OTHER), format: 3 },
    );
    expect(m.hooks.mrPvpHook.challengeFormats()).toEqual([
      {
        challengeId: '9007199254740995',
        challenger: new Identity(ME).toHexString(),
        target: new Identity(PEER).toHexString(),
        format: 2,
      },
      {
        challengeId: '4',
        challenger: new Identity(PEER).toHexString(),
        target: new Identity(OTHER).toHexString(),
        format: 3,
      },
    ]);
  });

  it('battleById is null for a battle the store does not hold', async () => {
    const m = await fresh();
    m.session.store.upsertBattle(battle(BATTLE_ID, ME, PEER, 'Ongoing'));
    expect(m.hooks.mrPvpHook.battleById('9007199254741003')).toBeNull();
  });

  it('battleById reads both sides: active index, its skills and HP, and the team size', async () => {
    const m = await fresh();
    m.session.store.upsertBattle(
      battle(BATTLE_ID, ME, PEER, 'Ongoing', {
        turnNumber: 4,
        sideA: { active: 1, team: [battleMonster(30, [1]), battleMonster(17, [4, 5])] },
        sideB: { active: 0, team: [battleMonster(0, [9])] },
      }),
    );
    expect(m.hooks.mrPvpHook.battleById('9007199254741001')).toEqual({
      battleId: '9007199254741001',
      outcome: 'Ongoing',
      turnNumber: 4,
      sideA: { active: 1, activeSkillIds: [4, 5], hp: 17, teamSize: 2 },
      sideB: { active: 0, activeSkillIds: [9], hp: 0, teamSize: 1 },
    });
  });

  it('battleById: a side with no monster at its active index reads no skills, hp -1', async () => {
    const m = await fresh();
    m.session.store.upsertBattle(
      battle(BATTLE_ID, ME, PEER, 'Ongoing', {
        sideA: { active: 0, team: [] },
        sideB: { active: 2, team: [battleMonster(5, [1])] },
      }),
    );
    const b = m.hooks.mrPvpHook.battleById('9007199254741001');
    expect(b?.sideA).toEqual({ active: 0, activeSkillIds: [], hp: -1, teamSize: 0 });
    expect(b?.sideB).toEqual({ active: 2, activeSkillIds: [], hp: -1, teamSize: 1 });
  });

  it('battleById hands out a copy of the active skill ids', async () => {
    const m = await fresh();
    const skills = [4, 5];
    m.session.store.upsertBattle(
      battle(BATTLE_ID, ME, PEER, 'Ongoing', {
        sideA: { active: 0, team: [battleMonster(10, skills)] },
      }),
    );
    const b = m.hooks.mrPvpHook.battleById('9007199254741001');
    expect(b?.sideA.activeSkillIds).toEqual(skills);
    expect(b?.sideA.activeSkillIds).not.toBe(skills);
  });
});

// --- mrTacticsHook -----------------------------------------------------------------------------

describe('shell/devHooks: mrTacticsHook.battle and the reads', () => {
  it('battle() is null while the player has no battle', async () => {
    const m = await fresh();
    m.session.adoptIdentity(ME);
    expect(m.hooks.mrTacticsHook.battle()).toBeNull();
  });

  it('battle() is null while the latest battle has no tactical row', async () => {
    const m = await fresh();
    m.session.adoptIdentity(ME);
    m.session.store.upsertBattle(battle(BATTLE_ID, ME, PEER, 'Ongoing'));
    m.session.store.reconcileTacticalBattlesFromView([tactical(BYSTANDER_BATTLE_ID)]);
    expect(m.hooks.mrTacticsHook.battle()).toBeNull();
  });

  it('battle() reads the own tactical battle: phase, strikes, turn, own deadline and units', async () => {
    const m = await fresh();
    m.session.adoptIdentity(ME);
    seedTactical(m, BIG_A);
    expect(m.hooks.mrTacticsHook.battle()).toEqual({
      battleId: '9007199254741001',
      phase: 'Active',
      kind: 'Pvp',
      format: 2,
      strikes: { A: 2, B: 1 },
      round: 3,
      turnIdx: 1,
      initiative: [7, 3],
      activeUnitId: 3,
      turnState: 'Advancing',
      owner: null,
      events: 3,
      deadlineMs: '9007199254740995',
      units: [
        { unitId: 3, side: 'B', mine: true, x: 3, y: 4, curHp: 9, maxHp: 20, state: 'Alive' },
        { unitId: 7, side: 'A', mine: false, x: 7, y: 8, curHp: 14, maxHp: 25, state: 'Alive' },
      ],
    });
  });

  it('battle() reads the waiting unit as the active one', async () => {
    const m = await fresh();
    m.session.adoptIdentity(ME);
    seedTactical(m, BIG_A);
    m.session.store.reconcileTacticalBattlesFromView([
      tactical(BATTLE_ID, { turnState: { kind: 'Waiting', unitId: 7 } }),
    ]);
    const b = m.hooks.mrTacticsHook.battle();
    expect(b?.activeUnitId).toBe(7);
    expect(b?.turnState).toBe('Waiting');
  });

  it('battle() deadline is null while the own clock has none', async () => {
    const m = await fresh();
    m.session.adoptIdentity(ME);
    seedTactical(m, null);
    expect(m.hooks.mrTacticsHook.battle()?.deadlineMs).toBeNull();
  });

  it('battle() strikes are 0 for a side without a clock row', async () => {
    const m = await fresh();
    m.session.adoptIdentity(ME);
    seedTactical(m, BIG_A);
    m.session.store.reconcileBattleClocksFromView([clock(2n, BATTLE_ID, 'B', ME, 1, null)]);
    expect(m.hooks.mrTacticsHook.battle()?.strikes).toEqual({ A: 0, B: 1 });
  });

  it('battle() hands out a copy of the initiative', async () => {
    const m = await fresh();
    m.session.adoptIdentity(ME);
    seedTactical(m, BIG_A);
    const row = m.session.store.tacticalBattle(BATTLE_ID);
    const b = m.hooks.mrTacticsHook.battle();
    expect(b?.initiative).toEqual(row?.initiative);
    expect(b?.initiative).not.toBe(row?.initiative);
  });

  it('eventTags is empty while the player has no battle', async () => {
    const m = await fresh();
    m.session.adoptIdentity(ME);
    expect(m.hooks.mrTacticsHook.eventTags()).toEqual([]);
  });

  it('eventTags lists each event tag in order, its unit when it names one and how a BattleEnd ended', async () => {
    const m = await fresh();
    m.session.adoptIdentity(ME);
    seedTactical(m, BIG_A);
    expect(m.hooks.mrTacticsHook.eventTags()).toEqual([
      { tag: 'Moved', unit: 3, how: null },
      { tag: 'RoundStart', unit: null, how: null },
      { tag: 'BattleEnd', unit: null, how: 'Knockout' },
    ]);
  });

  it('eventTags reads how only on a BattleEnd and a unit only when it is a number', async () => {
    const m = await fresh();
    m.session.adoptIdentity(ME);
    m.session.store.upsertBattle(battle(BATTLE_ID, ME, PEER, 'Ongoing'));
    m.session.store.reconcileBattleEventsFromView([
      event(1n, BATTLE_ID, 0, {
        tag: 'Surrendered',
        value: { unit: '3', how: { tag: 'Forfeit' } },
      }),
      event(2n, BATTLE_ID, 1, { tag: 'BattleEnd', value: { how: { tag: 4 } } }),
      event(3n, BATTLE_ID, 2, { tag: 'BattleEnd', value: null }),
    ]);
    expect(m.hooks.mrTacticsHook.eventTags()).toEqual([
      { tag: 'Surrendered', unit: null, how: null },
      { tag: 'BattleEnd', unit: null, how: null },
      { tag: 'BattleEnd', unit: null, how: null },
    ]);
  });

  it('ownMonsters maps the own monsters only: id as a string, HP, max HP and party slot', async () => {
    const m = await fresh();
    m.session.adoptIdentity(ME);
    m.session.store.upsertMonster(monster(BIG_A, ME, { currentHp: 12, statHp: 31, partySlot: 1 }));
    m.session.store.upsertMonster(monster(BIG_B, PEER));
    expect(m.hooks.mrTacticsHook.ownMonsters()).toEqual([
      { monsterId: '9007199254740995', currentHp: 12, maxHp: 31, partySlot: 1 },
    ]);
  });
});

describe('shell/devHooks: mrTacticsHook.secrecy', () => {
  it('throws without a connection and without a live handle', async () => {
    const m = await fresh();
    expect(() => m.hooks.mrTacticsHook.secrecy()).toThrow(/^secrecy: no live connection$/);
    const link = adoptFakeLink(m.session);
    link.liveUp = false;
    expect(() => m.hooks.mrTacticsHook.secrecy()).toThrow(/^secrecy: no live connection$/);
  });

  it('maps the raw rows of both owner-only views, owners as hex strings', async () => {
    const m = await fresh();
    m.session.adoptIdentity(ME);
    const link = adoptFakeLink(m.session);
    link.deploy.rows.push(
      { owner: new Identity(ME), locked: true, picks: [{}, {}] },
      { owner: new Identity(PEER), locked: false, picks: [] },
    );
    link.queue.rows.push({ owner: new Identity(ME), unitId: 4 });
    expect(m.hooks.mrTacticsHook.secrecy()).toEqual({
      me: ME,
      deploys: [
        { owner: new Identity(ME).toHexString(), locked: true, picks: 2 },
        { owner: new Identity(PEER).toHexString(), locked: false, picks: 0 },
      ],
      queues: [{ owner: new Identity(ME).toHexString(), unitId: 4 }],
    });
  });
});

describe('shell/devHooks: mrTacticsHook row probe', () => {
  it('armRowProbe throws without a connection and without a live handle', async () => {
    const m = await fresh();
    expect(() => m.hooks.mrTacticsHook.armRowProbe()).toThrow(/^armRowProbe: no live connection$/);
    const link = adoptFakeLink(m.session);
    link.liveUp = false;
    expect(() => m.hooks.mrTacticsHook.armRowProbe()).toThrow(/^armRowProbe: no live connection$/);
    expect(link.deploy.onInsert).not.toHaveBeenCalled();
  });

  it('rowProbe throws before the probe is armed', async () => {
    const m = await fresh();
    adoptFakeLink(m.session);
    expect(() => m.hooks.mrTacticsHook.rowProbe()).toThrow(/^rowProbe: not armed$/);
  });

  it('an armed probe starts at zero for both views', async () => {
    const m = await fresh();
    adoptFakeLink(m.session);
    m.hooks.mrTacticsHook.armRowProbe();
    expect(m.hooks.mrTacticsHook.rowProbe()).toEqual({ deploy: 0, queue: 0 });
  });

  it('counts every insert and delete callback, per view', async () => {
    const m = await fresh();
    const link = adoptFakeLink(m.session);
    m.hooks.mrTacticsHook.armRowProbe();
    link.deploy.fireInsert();
    link.deploy.fireDelete();
    link.queue.fireInsert();
    link.queue.fireDelete();
    link.queue.fireDelete();
    expect(m.hooks.mrTacticsHook.rowProbe()).toEqual({ deploy: 2, queue: 3 });
  });

  it('rowProbe hands out a copy of the counts', async () => {
    const m = await fresh();
    const link = adoptFakeLink(m.session);
    m.hooks.mrTacticsHook.armRowProbe();
    const read = m.hooks.mrTacticsHook.rowProbe();
    read.deploy = 40;
    link.queue.fireInsert();
    expect(m.hooks.mrTacticsHook.rowProbe()).toEqual({ deploy: 0, queue: 1 });
  });

  it('the first arming removes no callback', async () => {
    const m = await fresh();
    const link = adoptFakeLink(m.session);
    m.hooks.mrTacticsHook.armRowProbe();
    for (const t of [link.deploy, link.queue]) {
      expect(t.removeOnInsert).not.toHaveBeenCalled();
      expect(t.removeOnDelete).not.toHaveBeenCalled();
    }
  });

  it('re-arming detaches the previous callbacks and restarts the counts at zero', async () => {
    const m = await fresh();
    const link = adoptFakeLink(m.session);
    m.hooks.mrTacticsHook.armRowProbe();
    const firstDeploy = link.deploy.onInsert.mock.calls[0]?.[0];
    const firstQueue = link.queue.onInsert.mock.calls[0]?.[0];
    expect(typeof firstDeploy, 'precondition: a deploy callback registered').toBe('function');
    expect(typeof firstQueue, 'precondition: a queue callback registered').toBe('function');
    link.deploy.fireInsert();
    link.queue.fireInsert();

    m.hooks.mrTacticsHook.armRowProbe();
    expect(link.deploy.removeOnInsert).toHaveBeenCalledWith(firstDeploy);
    expect(link.deploy.removeOnDelete).toHaveBeenCalledWith(firstDeploy);
    expect(link.queue.removeOnInsert).toHaveBeenCalledWith(firstQueue);
    expect(link.queue.removeOnDelete).toHaveBeenCalledWith(firstQueue);
    expect(m.hooks.mrTacticsHook.rowProbe()).toEqual({ deploy: 0, queue: 0 });

    // Only the new arming's callbacks still count.
    link.deploy.fireInsert();
    link.deploy.fireDelete();
    link.queue.fireDelete();
    expect(m.hooks.mrTacticsHook.rowProbe()).toEqual({ deploy: 2, queue: 1 });
  });
});

describe('shell/devHooks: mrTacticsHook.probeSubscribe', () => {
  it('rejects without a connection and without a live handle, queueing no timer', async () => {
    const m = await fresh();
    vi.useFakeTimers();
    await expect(m.hooks.mrTacticsHook.probeSubscribe('SELECT * FROM a')).rejects.toThrow(
      /^probeSubscribe: no live connection$/,
    );
    const link = adoptFakeLink(m.session);
    link.liveUp = false;
    await expect(m.hooks.mrTacticsHook.probeSubscribe('SELECT * FROM a')).rejects.toThrow(
      /^probeSubscribe: no live connection$/,
    );
    expect(vi.getTimerCount()).toBe(0);
    expect(link.subscribed).toEqual([]);
  });

  it("resolves 'applied' when the server accepts the query, then drops the subscription", async () => {
    const m = await fresh();
    vi.useFakeTimers();
    const link = adoptFakeLink(m.session);
    link.subMode = 'applied';
    await expect(m.hooks.mrTacticsHook.probeSubscribe('SELECT * FROM a')).resolves.toBe('applied');
    expect(link.subscribed).toEqual([['SELECT * FROM a']]);
    expect(link.unsubscribed).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("resolves 'error' when the server refuses the query, keeping nothing to drop", async () => {
    const m = await fresh();
    vi.useFakeTimers();
    const link = adoptFakeLink(m.session);
    link.subMode = 'error';
    await expect(m.hooks.mrTacticsHook.probeSubscribe('SELECT * FROM b')).resolves.toBe('error');
    expect(link.subscribed).toEqual([['SELECT * FROM b']]);
    expect(link.unsubscribed).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("resolves 'error' when subscribe itself throws", async () => {
    const m = await fresh();
    vi.useFakeTimers();
    const link = adoptFakeLink(m.session);
    link.subMode = 'throw';
    await expect(m.hooks.mrTacticsHook.probeSubscribe('SELECT * FROM c')).resolves.toBe('error');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('rejects once 10 s pass with no answer, and not before', async () => {
    const m = await fresh();
    vi.useFakeTimers();
    const link = adoptFakeLink(m.session);
    link.subMode = 'silent';
    const seen = { outcome: 'pending' };
    void m.hooks.mrTacticsHook.probeSubscribe('SELECT * FROM d').then(
      (v) => {
        seen.outcome = `resolved:${v}`;
      },
      (err: unknown) => {
        seen.outcome = `rejected:${err instanceof Error ? err.message : String(err)}`;
      },
    );
    await vi.advanceTimersByTimeAsync(9_999);
    expect(seen.outcome).toBe('pending');
    await vi.advanceTimersByTimeAsync(1);
    expect(seen.outcome).toBe('rejected:probeSubscribe: no answer in 10 s');
  });
});

// --- snapshot().why: the resolver's account of a drawn remote ---------------------------------

type Why = NonNullable<ReturnType<ReturnType<Hooks['snapshot']>['why']>>;

/** A row of `entityId` in the boot zone (zone 0, the map `fresh()` draws). */
function whyRow(
  entityId: bigint,
  tileX: number,
  tileY: number,
  over: Partial<StoreCharacter> = {},
): StoreCharacter {
  return { ...character(entityId, tileX, tileY), ...over };
}

/** The hook's answer for `entityId`, failing the test when it is null. */
function whyOf(m: Loaded, entityId: bigint): Why {
  const w = m.hooks.snapshot().why(String(entityId));
  if (w === null) throw new Error(`why(${entityId}) answered null`);
  return w;
}

/** The resolver's own account of the entity the last frame drew for `entityId`, in the hook's
 *  shape. Imported after `fresh()`: the frame loop wrote its accounts into the resolver module
 *  of that registry, and a static import would be another instance with no account at all. */
async function frameAccount(
  m: Loaded,
  entityId: bigint,
): Promise<Pick<Why, 'delayMs' | 'branch' | 'lastCause'>> {
  const { whyRemote } = await import('../render/renderResolver');
  const entity = m.movement.lastRendered.find((e) => e.entityId === entityId);
  if (entity === undefined) throw new Error(`fixture: the last frame did not draw ${entityId}`);
  const acc = whyRemote(entity);
  if (acc === undefined) throw new Error(`fixture: the resolver has no account of ${entityId}`);
  return {
    delayMs: acc.delayMs,
    branch: acc.branch,
    lastCause: {
      at: acc.lastCause.at,
      from: acc.lastCause.from ?? null,
      to: acc.lastCause.to,
      cause: acc.lastCause.cause,
    },
  };
}

const frameOf = (w: Why): Pick<Why, 'delayMs' | 'branch' | 'lastCause'> => ({
  delayMs: w.delayMs,
  branch: w.branch,
  lastCause: w.lastCause,
});

/** How many bigints `v` holds anywhere inside it. */
function bigintsIn(v: unknown): number {
  if (typeof v === 'bigint') return 1;
  if (v !== null && typeof v === 'object') {
    return Object.values(v).reduce<number>((n, x) => n + bigintsIn(x), 0);
  }
  return 0;
}

describe('shell/devHooks: snapshot().why', () => {
  // The branch and delay accounts below are the adaptive playback's (arrival-time placement): the
  // hook reports whichever account the resolver kept. The watcher would draw remotes instead.
  beforeEach(() => {
    vi.stubEnv('VITE_MR_REMOTE_PLAYBACK', 'adaptive');
    vi.stubEnv('VITE_MR_REMOTE_WATCHER', 'off');
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('[wr261204-v.4] why is a function whose answer for a drawn remote has exactly the contract keys', async () => {
    const m = await fresh();
    expect(typeof m.hooks.snapshot().why).toBe('function');
    m.session.store.upsertCharacter(whyRow(BIG_A, 3, 4), 1_000);
    m.movement.stepWorldFrame(1_000);
    const w = whyOf(m, BIG_A);
    expect(Object.keys(w).sort()).toEqual([
      'branch',
      'delayMs',
      'lastCause',
      'row',
      'rows',
      'watcher',
    ]);
    expect(w.watcher, 'not drawn by a watcher').toBeNull();
    expect(Object.keys(w.row).sort()).toEqual([
      'action',
      'facing',
      'held',
      'moveStartedAtMs',
      'receivedAt',
      'tileX',
      'tileY',
      'writtenAtMs',
    ]);
    expect(Object.keys(w.rows[0] ?? {}).sort()).toEqual([
      'receivedAt',
      'tileX',
      'tileY',
      'writtenAtMs',
    ]);
    expect(Object.keys(w.lastCause).sort()).toEqual(['at', 'cause', 'from', 'to']);
  });

  it('[wr261204-v.4] rows are the interpolation ring oldest first, each with its arrival stamp', async () => {
    const m = await fresh();
    m.session.store.upsertCharacter(whyRow(BIG_A, 3, 4), 1_000);
    m.session.store.upsertCharacter(whyRow(BIG_A, 4, 4), 1_200);
    m.session.store.upsertCharacter(whyRow(BIG_A, 5, 4), 1_400);
    m.movement.stepWorldFrame(1_400);
    expect(whyOf(m, BIG_A).rows).toEqual([
      { tileX: 3, tileY: 4, receivedAt: 1_000, writtenAtMs: 0 },
      { tileX: 4, tileY: 4, receivedAt: 1_200, writtenAtMs: 0 },
      { tileX: 5, tileY: 4, receivedAt: 1_400, writtenAtMs: 0 },
    ]);
  });

  it('rows carry each row write stamp as a number, beside its arrival stamp', async () => {
    const m = await fresh();
    m.session.store.upsertCharacter(
      whyRow(BIG_A, 3, 4, { writtenAtMs: 1_700_000_000_000n }),
      1_000,
    );
    m.session.store.upsertCharacter(
      whyRow(BIG_A, 4, 4, { writtenAtMs: 1_700_000_000_200n, moveStartedAtMs: 1_700_000_000_650n }),
      1_230,
    );
    m.movement.stepWorldFrame(1_230);
    expect(whyOf(m, BIG_A).rows).toStrictEqual([
      { tileX: 3, tileY: 4, receivedAt: 1_000, writtenAtMs: 1_700_000_000_000 },
      { tileX: 4, tileY: 4, receivedAt: 1_230, writtenAtMs: 1_700_000_000_200 },
    ]);
  });

  it('[wr261204-v.4] row is the newest row with its move start as an exact decimal string', async () => {
    const m = await fresh();
    m.session.store.upsertCharacter(whyRow(BIG_A, 3, 4), 1_000);
    m.session.store.upsertCharacter(
      whyRow(BIG_A, 4, 4, {
        facing: 'East',
        action: 'Walking',
        moveStartedAtMs: BIG_C,
        writtenAtMs: BIG_B,
        held: true,
      }),
      1_200,
    );
    m.movement.stepWorldFrame(1_200);
    expect(whyOf(m, BIG_A).row).toEqual({
      tileX: 4,
      tileY: 4,
      facing: 'East',
      action: 'Walking',
      moveStartedAtMs: '9007199254740999',
      writtenAtMs: '9007199254740997',
      held: true,
      receivedAt: 1_200,
    });
  });

  it('[wr261204-v.4] a same-tile row adds no ring entry but stamps the newest row with its arrival', async () => {
    const m = await fresh();
    m.session.store.upsertCharacter(whyRow(BIG_A, 3, 4), 1_000);
    m.session.store.upsertCharacter(whyRow(BIG_A, 4, 4, { facing: 'East' }), 1_200);
    m.session.store.upsertCharacter(whyRow(BIG_A, 4, 4, { facing: 'North' }), 1_300);
    m.movement.stepWorldFrame(1_300);
    const w = whyOf(m, BIG_A);
    expect(w.rows).toEqual([
      { tileX: 3, tileY: 4, receivedAt: 1_000, writtenAtMs: 0 },
      { tileX: 4, tileY: 4, receivedAt: 1_200, writtenAtMs: 0 },
    ]);
    expect(w.row.receivedAt).toBe(1_300);
    expect(w.row.facing).toBe('North');
  });

  it('[wr261204-v.4] the first frame of a remote reports place at a 280 ms delay (200 + the flat buffer), from null [wr261204-y14.1]', async () => {
    const m = await fresh();
    m.session.store.upsertCharacter(whyRow(BIG_A, 3, 4), 1_000);
    m.movement.stepWorldFrame(1_000);
    const w = whyOf(m, BIG_A);
    expect(frameOf(w)).toEqual(await frameAccount(m, BIG_A));
    expect(w.branch).toBe('place');
    expect(w.delayMs).toBe(280);
    expect(w.lastCause).toStrictEqual({ at: 1_000, from: null, to: 'place', cause: 'first-frame' });
  });

  it('[wr261204-v.4] a later frame of a standing remote reports hold, changed from place on that frame', async () => {
    const m = await fresh();
    m.session.store.upsertCharacter(whyRow(BIG_A, 3, 4), 1_000);
    m.movement.stepWorldFrame(1_000);
    m.movement.stepWorldFrame(1_100);
    const w = whyOf(m, BIG_A);
    expect(frameOf(w)).toEqual(await frameAccount(m, BIG_A));
    expect(w.branch).toBe('hold');
    expect(w.lastCause).toEqual({ at: 1_100, from: 'place', to: 'hold', cause: 'clock' });
  });

  it('[wr261204-v.4] a frame between two steps reports interpolate, changed by the row', async () => {
    const m = await fresh();
    m.session.store.upsertCharacter(whyRow(BIG_A, 3, 4), 1_000);
    m.movement.stepWorldFrame(1_000);
    m.session.store.upsertCharacter(whyRow(BIG_A, 4, 4), 1_200);
    // The render clock 1_300 - 280 lies between the two arrivals.
    m.movement.stepWorldFrame(1_300);
    const w = whyOf(m, BIG_A);
    expect(frameOf(w)).toEqual(await frameAccount(m, BIG_A));
    expect(w.branch).toBe('interpolate');
    expect(w.delayMs).toBe(280);
    expect(w.lastCause).toEqual({ at: 1_300, from: 'place', to: 'interpolate', cause: 'row' });
  });

  it('[wr261204-v.4] a frame under the same branch keeps the change of the frame that took it', async () => {
    const m = await fresh();
    m.session.store.upsertCharacter(whyRow(BIG_A, 3, 4), 1_000);
    m.movement.stepWorldFrame(1_000);
    m.movement.stepWorldFrame(1_100);
    m.movement.stepWorldFrame(1_250);
    const w = whyOf(m, BIG_A);
    expect(frameOf(w)).toEqual(await frameAccount(m, BIG_A));
    expect(w.lastCause).toEqual({ at: 1_100, from: 'place', to: 'hold', cause: 'clock' });
  });

  it('[wr261204-v.4] under reduced motion a frame reports reduced-motion at no delay', async () => {
    // The one motion preference reads matchMedia when its module is imported, so the stub goes
    // in before the fresh registry loads it.
    const mql = { matches: true, addEventListener: (): void => {} };
    vi.stubGlobal('matchMedia', () => mql);
    const m = await fresh();
    const { motionPreference } = await import('./screenContext');
    expect(motionPreference.reduceMotion, 'fixture: motion is reduced').toBe(true);
    m.session.store.upsertCharacter(whyRow(BIG_A, 3, 4), 1_000);
    m.movement.stepWorldFrame(1_000);
    const w = whyOf(m, BIG_A);
    expect(frameOf(w)).toEqual(await frameAccount(m, BIG_A));
    expect(w.branch).toBe('reduced-motion');
    expect(w.delayMs).toBe(0);
  });

  it('[wr261204-v.4] a row arriving after the last frame shows only after the next frame', async () => {
    const m = await fresh();
    m.session.store.upsertCharacter(whyRow(BIG_A, 3, 4), 1_000);
    m.movement.stepWorldFrame(1_000);
    m.session.store.upsertCharacter(whyRow(BIG_A, 4, 4, { facing: 'East' }), 1_200);
    const before = whyOf(m, BIG_A);
    expect(before.rows).toEqual([{ tileX: 3, tileY: 4, receivedAt: 1_000, writtenAtMs: 0 }]);
    expect(before.row.tileX).toBe(3);
    expect(before.row.receivedAt).toBe(1_000);
    expect(before.branch).toBe('place');
    m.movement.stepWorldFrame(1_300);
    const after = whyOf(m, BIG_A);
    expect(after.rows).toEqual([
      { tileX: 3, tileY: 4, receivedAt: 1_000, writtenAtMs: 0 },
      { tileX: 4, tileY: 4, receivedAt: 1_200, writtenAtMs: 0 },
    ]);
    expect(after.row.tileX).toBe(4);
    expect(after.row.facing).toBe('East');
    expect(after.branch).toBe('interpolate');
  });

  it('[wr261204-v.4] why from an earlier snapshot answers for the newest frame', async () => {
    const m = await fresh();
    m.session.store.upsertCharacter(whyRow(BIG_A, 3, 4), 1_000);
    m.movement.stepWorldFrame(1_000);
    const snap = m.hooks.snapshot();
    m.movement.stepWorldFrame(1_100);
    const w = snap.why(String(BIG_A));
    expect(w?.branch).toBe('hold');
    expect(w?.lastCause.at).toBe(1_100);
  });

  it('[wr261204-v.4] why is null before any frame was drawn, and answers once one is', async () => {
    const m = await fresh();
    m.session.store.upsertCharacter(whyRow(BIG_A, 3, 4), 1_000);
    expect(m.hooks.snapshot().why(String(BIG_A))).toBeNull();
    m.movement.stepWorldFrame(1_000);
    expect(m.hooks.snapshot().why(String(BIG_A))).not.toBeNull();
  });

  it('[wr261204-v.4] why is null for an id no character has, beside a drawn remote that answers', async () => {
    const m = await fresh();
    m.session.store.upsertCharacter(whyRow(BIG_A, 3, 4), 1_000);
    m.movement.stepWorldFrame(1_000);
    expect(m.hooks.snapshot().why(String(BIG_A))).not.toBeNull();
    expect(m.hooks.snapshot().why(String(BIG_C))).toBeNull();
  });

  it('[wr261204-v.4] why is null for a character the store holds in a zone that is not drawn', async () => {
    const m = await fresh();
    expect(m.movement.rawMap.zone_id, 'fixture: the boot map is zone 0').toBe(0);
    m.session.store.upsertCharacter(whyRow(BIG_A, 3, 4), 1_000);
    m.session.store.upsertCharacter(whyRow(BIG_B, 3, 4, { zoneId: 1 }), 1_000);
    m.movement.stepWorldFrame(1_000);
    expect(
      m.hooks.snapshot().characters.map((c) => c.entityId),
      'fixture: the store holds both',
    ).toEqual([String(BIG_A), String(BIG_B)]);
    expect(m.hooks.snapshot().why(String(BIG_A))).not.toBeNull();
    expect(m.hooks.snapshot().why(String(BIG_B))).toBeNull();
  });

  it('[wr261204-v.4] the answer is plain data that survives a JSON round trip and holds no bigint', async () => {
    const m = await fresh();
    m.session.store.upsertCharacter(whyRow(BIG_A, 3, 4), 1_000);
    m.session.store.upsertCharacter(whyRow(BIG_A, 4, 4, { moveStartedAtMs: BIG_C }), 1_200);
    m.movement.stepWorldFrame(1_200);
    const w = whyOf(m, BIG_A);
    expect(JSON.parse(JSON.stringify(w))).toStrictEqual(w);
    expect(bigintsIn(w)).toBe(0);
  });

  it('[wr261204-v.4] two remotes drawn in one frame each answer with their own rows and account', async () => {
    const m = await fresh();
    m.session.store.upsertCharacter(whyRow(BIG_A, 3, 4), 1_000);
    m.session.store.upsertCharacter(whyRow(BIG_B, 7, 7, { facing: 'West' }), 1_000);
    m.movement.stepWorldFrame(1_000);
    m.session.store.upsertCharacter(whyRow(BIG_A, 4, 4), 1_200);
    m.movement.stepWorldFrame(1_300);
    const a = whyOf(m, BIG_A);
    const b = whyOf(m, BIG_B);
    expect(frameOf(a)).toEqual(await frameAccount(m, BIG_A));
    expect(frameOf(b)).toEqual(await frameAccount(m, BIG_B));
    expect(a.branch, 'fixture: the two remotes took different branches').not.toBe(b.branch);
    expect(a.rows).toEqual([
      { tileX: 3, tileY: 4, receivedAt: 1_000, writtenAtMs: 0 },
      { tileX: 4, tileY: 4, receivedAt: 1_200, writtenAtMs: 0 },
    ]);
    expect(b.rows).toEqual([{ tileX: 7, tileY: 7, receivedAt: 1_000, writtenAtMs: 0 }]);
    expect(b.row.facing).toBe('West');
  });

  it('[wr261204-v.4] why answers only the exact decimal id: every other spelling or type is null, never a throw', async () => {
    const m = await fresh();
    // Id 7: the padded, signed, hex, suffixed and numeric spellings below all normalise to it.
    m.session.store.upsertCharacter(whyRow(7n, 3, 4), 1_000);
    m.movement.stepWorldFrame(1_000);
    expect(m.hooks.snapshot().why('7'), 'the exact id answers').not.toBeNull();
    const spellings: readonly unknown[] = [
      '',
      'abc',
      '1.5',
      '1e3',
      '7n',
      ' 7 ',
      '007',
      '+7',
      '0x7',
      '-1',
      '9'.repeat(400),
      undefined,
      null,
      7,
      7.5,
    ];
    const outcome = (id: unknown): string => {
      try {
        return m.hooks.snapshot().why(id as unknown as string) === null ? 'null' : 'answered';
      } catch (err) {
        return `threw ${String(err)}`;
      }
    };
    const seen = Object.fromEntries(
      spellings.map((id) => [JSON.stringify(id) ?? 'undefined', outcome(id)]),
    );
    expect(seen).toEqual(
      Object.fromEntries(spellings.map((id) => [JSON.stringify(id) ?? 'undefined', 'null'])),
    );
  });

  it('[wr261204-v.4] why is null for the own character drawn from the slide clock, while a remote answers', async () => {
    const m = await fresh();
    m.session.adoptIdentity(ME);
    m.session.store.upsertPlayer(player(ME, OWN_EID, 'Me'));
    m.session.store.upsertCharacter(whyRow(OWN_EID, 1, 1, { moveQueue: [], ackedSeq: 0n }), 1_000);
    m.session.store.upsertCharacter(whyRow(BIG_A, 6, 6), 1_000);
    m.movement.reconcileFromStore();
    m.movement.stepWorldFrame(1_000);
    expect(m.movement.predictor.predicted, 'fixture: the own character is predicted').toBeDefined();
    expect(
      m.movement.lastRendered.map((e) => e.entityId),
      'fixture: the frame drew both',
    ).toEqual(expect.arrayContaining([OWN_EID, BIG_A]));
    expect(m.hooks.snapshot().why(String(BIG_A))).not.toBeNull();
    expect(m.hooks.snapshot().why(String(OWN_EID))).toBeNull();
  });

  it('[wr261204-v.4] a same-tile row under an unchanged branch shows after the next frame, its change carried', async () => {
    const m = await fresh();
    m.session.store.upsertCharacter(whyRow(BIG_A, 3, 4, { facing: 'East' }), 1_000);
    m.movement.stepWorldFrame(1_000);
    m.movement.stepWorldFrame(1_100);
    expect(whyOf(m, BIG_A).branch, 'fixture: the standing remote holds').toBe('hold');
    m.session.store.upsertCharacter(whyRow(BIG_A, 3, 4, { facing: 'North' }), 1_150);
    m.movement.stepWorldFrame(1_200);
    const w = whyOf(m, BIG_A);
    // The frame read the replaced store entry, so the answer is that entry's, not the one the
    // account of the frame before held.
    expect(w.row.facing).toBe('North');
    expect(w.row.receivedAt).toBe(1_150);
    expect(w.rows).toEqual([{ tileX: 3, tileY: 4, receivedAt: 1_000, writtenAtMs: 0 }]);
    expect(w.branch).toBe('hold');
    expect(w.lastCause).toEqual({ at: 1_100, from: 'place', to: 'hold', cause: 'clock' });
    expect(frameOf(w)).toEqual(await frameAccount(m, BIG_A));
  });
});

describe('shell/devHooks: snapshot().why under the remote watcher', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const WATCHER_BRANCHES: readonly string[] = [
    'known',
    'implied',
    'withdraw',
    'stand',
    'place',
    'reduced-motion',
  ];

  /** One write sample on the boot zone with stamp = arrival: the server clock reads local time,
   *  and Delta is the frame floor. */
  async function sampleClock(m: Loaded): Promise<void> {
    const { serverClock } = await import('./battleFrame');
    const drawn = m.movement.rawMap.zone_id;
    serverClock.offerRow(
      { kind: 'update', fromZoneId: drawn },
      { zoneId: drawn, writtenAtMs: 1_000n, moveStartedAtMs: 1_000n },
      1_000,
      drawn,
    );
  }

  /** BIG_A walks East from (3,4) to (4,4) with its key held, then releases on (4,4): rows and the
   *  stop delivered at their arrival times (the (4,4) row at `stepRowAt`), a world frame every
   *  20 ms from 1_020 to `until`. */
  function walkAndStop(m: Loaded, until: number, stepRowAt = 1_270): void {
    const arrivals: { at: number; apply: () => void }[] = [
      {
        at: 1_020,
        apply: () =>
          m.session.store.upsertCharacter(
            whyRow(BIG_A, 3, 4, {
              facing: 'East',
              action: 'Walking',
              moveStartedAtMs: 900n,
              writtenAtMs: 1_000n,
              held: true,
            }),
            1_020,
          ),
      },
      {
        at: stepRowAt,
        apply: () =>
          m.session.store.upsertCharacter(
            whyRow(BIG_A, 4, 4, {
              facing: 'East',
              action: 'Walking',
              moveStartedAtMs: 1_200n,
              writtenAtMs: 1_250n,
              held: true,
            }),
            stepRowAt,
          ),
      },
      {
        at: 1_450,
        apply: () =>
          m.session.store.addMoveEvent(
            {
              entityId: BIG_A,
              zoneId: 0,
              seq: 3n,
              kind: 'StopReleased',
              dir: 'East',
              fromX: 4,
              fromY: 4,
              fromSlotMs: 1_400n,
              prevDir: 'East',
              acceptedAtMs: 1_420n,
            },
            1_450,
          ),
      },
    ];
    for (let now = 1_020; now <= until; now += 20) {
      while (arrivals.length > 0 && (arrivals[0]?.at ?? Number.POSITIVE_INFINITY) <= now) {
        arrivals.shift()?.apply();
      }
      m.movement.stepWorldFrame(now);
    }
  }

  it('a remote walked by rows and one event reports its watcher: moves, implied tile, held, stamps, Delta, target and render time [wr261204-y2.7]', async () => {
    vi.stubEnv('VITE_MR_REMOTE_WATCHER', 'on');
    const m = await fresh();
    await sampleClock(m);
    walkAndStop(m, 1_500);
    const w = whyOf(m, BIG_A);
    expect(w.watcher, 'drawn by the watcher').not.toBeNull();
    const wt = w.watcher!;
    expect(Object.keys(wt).sort()).toEqual([
      'deltaMs',
      'held',
      'heldSetBy',
      'impliedTile',
      'knownMoves',
      'renderTimeMs',
      'stamps',
      'targetMs',
    ]);
    expect(wt.held).toBe(false);
    expect(wt.heldSetBy).toBe('StopReleased');
    expect(wt.stamps).toStrictEqual({
      rowSlotMs: 1_200,
      rowWrittenAtMs: 1_250,
      eventFromSlotMs: 1_400,
      eventAcceptedAtMs: 1_420,
    });
    expect(wt.deltaMs, 'the frame`s Delta, as clock() reads it').toBe(
      m.hooks.snapshot().clock().deltaMs,
    );
    // Server time is local time: the target is the frame clock less Delta less the flat buffer of 80 ms.
    expect(wt.targetMs).toBeCloseTo(1_500 - wt.deltaMs - 80, 6);
    expect(typeof wt.renderTimeMs).toBe('number');
    expect(w.delayMs).toBeCloseTo(1_500 - wt.renderTimeMs, 6);
    expect(wt.impliedTile === null || typeof wt.impliedTile.x === 'number').toBe(true);
  });

  it('each known move reports its kind, direction, tiles, slot, scheduled start and duration, compressed and implied [wr261204-y2.7]', async () => {
    vi.stubEnv('VITE_MR_REMOTE_WATCHER', 'on');
    const m = await fresh();
    await sampleClock(m);
    // The (4,4) row lands at 1_320, on a world frame whose render clock reads 1_320 - Delta 20 -
    // the flat buffer 80 = 1_220: 20 ms after its slot began.
    walkAndStop(m, 1_500, 1_320);
    const moves = whyOf(m, BIG_A).watcher!.knownMoves;
    expect(moves.length).toBeGreaterThan(0);
    for (const move of moves) {
      expect(Object.keys(move).sort()).toEqual([
        'compressed',
        'dir',
        'durationMs',
        'fromX',
        'fromY',
        'implied',
        'kind',
        'slotMs',
        'startMs',
        'toX',
        'toY',
      ]);
    }
    const step = moves.find((mv) => mv.kind === 'step' && !mv.implied);
    expect(step, 'the step from (3,4) to (4,4)').toBeDefined();
    expect(step).toMatchObject({
      kind: 'step',
      dir: 'East',
      fromX: 3,
      fromY: 4,
      toX: 4,
      toY: 4,
      slotMs: 1_200,
      implied: false,
    });
    // The row arrived after its slot began: the step started late, at the render time of the
    // row's first frame, over 0.9 of 200 ms.
    expect(step!.startMs).toBeGreaterThan(1_200);
    expect(step!.startMs).toBeCloseTo(1_220, 6);
    expect(step!.compressed).toBe(true);
    expect(step!.durationMs).toBeCloseTo(0.9 * 200, 6);
  });

  it('branch and lastCause stay top-level, the branch is the watcher`s, and they match the resolver`s account [wr261204-y2.7]', async () => {
    vi.stubEnv('VITE_MR_REMOTE_WATCHER', 'on');
    const m = await fresh();
    await sampleClock(m);
    walkAndStop(m, 1_500);
    const w = whyOf(m, BIG_A);
    expect(Object.keys(w).sort()).toEqual([
      'branch',
      'delayMs',
      'lastCause',
      'row',
      'rows',
      'watcher',
    ]);
    expect(WATCHER_BRANCHES).toContain(w.branch);
    expect(Object.keys(w.lastCause).sort()).toEqual(['at', 'cause', 'from', 'to']);
    expect(frameOf(w)).toEqual(await frameAccount(m, BIG_A));
  });

  it('the watcher answer is plain data: it survives a JSON round trip and holds no bigint [wr261204-y2.7]', async () => {
    vi.stubEnv('VITE_MR_REMOTE_WATCHER', 'on');
    const m = await fresh();
    await sampleClock(m);
    walkAndStop(m, 1_500);
    const w = whyOf(m, BIG_A);
    expect(w.watcher).not.toBeNull();
    expect(JSON.parse(JSON.stringify(w))).toStrictEqual(w);
    expect(bigintsIn(w)).toBe(0);
  });

  it('with the watcher flag off, watcher is null for a remote drawn on the clock playback [wr261204-y2.7]', async () => {
    vi.stubEnv('VITE_MR_REMOTE_PLAYBACK', 'clock');
    vi.stubEnv('VITE_MR_REMOTE_WATCHER', 'off');
    const m = await fresh();
    await sampleClock(m);
    walkAndStop(m, 1_500);
    const w = whyOf(m, BIG_A);
    expect(w.watcher).toBeNull();
    expect(['interpolate', 'hold', 'continue', 'slew', 'place', 'reduced-motion']).toContain(
      w.branch,
    );
  });

  /** Deliver `arrivals` at their times while a world frame runs every 20 ms from `from` to
   *  `until`. */
  function runFrames(
    m: Loaded,
    arrivals: { at: number; apply: () => void }[],
    from: number,
    until: number,
  ): void {
    const queue = [...arrivals];
    for (let now = from; now <= until; now += 20) {
      while (queue.length > 0 && (queue[0]?.at ?? Number.POSITIVE_INFINITY) <= now) {
        queue.shift()?.apply();
      }
      m.movement.stepWorldFrame(now);
    }
  }

  /** BIG_A, stopped on (4,4) facing East, turns South there: its Turn event and its row, the
   *  turn's slot at `slotMs`, the event arriving at `eventAt` and the row at `rowAt`. */
  function turnSouth(
    m: Loaded,
    slotMs: number,
    eventAt: number,
    rowAt: number,
  ): { at: number; apply: () => void }[] {
    return [
      {
        at: eventAt,
        apply: () =>
          m.session.store.addMoveEvent(
            {
              entityId: BIG_A,
              zoneId: 0,
              seq: 4n,
              kind: 'Turn',
              dir: 'South',
              fromX: 4,
              fromY: 4,
              fromSlotMs: BigInt(slotMs),
              prevDir: 'East',
              acceptedAtMs: BigInt(eventAt - 10),
            },
            eventAt,
          ),
      },
      {
        at: rowAt,
        apply: () =>
          m.session.store.upsertCharacter(
            whyRow(BIG_A, 4, 4, {
              facing: 'South',
              action: 'Idle',
              moveStartedAtMs: BigInt(slotMs),
              writtenAtMs: BigInt(slotMs),
              held: false,
            }),
            rowAt,
          ),
      },
    ];
  }

  /** The facing snapshot().rendered reports for `entityId`, failing the test when it is absent. */
  function renderedFacing(m: Loaded, entityId: bigint): unknown {
    const entry = m.hooks.snapshot().rendered.find((e) => e.entityId === String(entityId));
    if (entry === undefined) throw new Error(`rendered has no entry for ${entityId}`);
    return (entry as Record<string, unknown>).facing;
  }

  /** The facing of the entity the resolver returned for `entityId` on the last frame. */
  function resolverFacing(m: Loaded, entityId: bigint): string {
    const entity = m.movement.lastRendered.find((e) => e.entityId === entityId);
    if (entity === undefined) throw new Error(`fixture: the last frame did not draw ${entityId}`);
    return entity.facing;
  }

  // Every rendered entry, own and remote, carries exactly the four contract keys.
  it('every snapshot().rendered entry has exactly the keys entityId, facing, x and y [wr261204-y2.7]', async () => {
    const m = await fresh();
    m.session.adoptIdentity(ME);
    m.session.store.upsertPlayer(player(ME, OWN_EID, 'Me'));
    m.session.store.upsertCharacter(whyRow(OWN_EID, 1, 1, { moveQueue: [], ackedSeq: 0n }), 1_000);
    m.session.store.upsertCharacter(whyRow(BIG_A, 6, 6), 1_000);
    m.movement.reconcileFromStore();
    m.movement.stepWorldFrame(1_000);
    const rendered = m.hooks.snapshot().rendered;
    expect(
      rendered.map((e) => e.entityId).sort(),
      'fixture: the frame drew the own character and the remote',
    ).toEqual([String(OWN_EID), String(BIG_A)].sort());
    for (const entry of rendered) {
      expect(Object.keys(entry).sort()).toEqual(['entityId', 'facing', 'x', 'y']);
    }
  });

  // A watcher-drawn remote that turned in place is reported facing the way it turned.
  it('with the watcher on, a remote whose newest input is a turn in place is reported with the facing it turned to [wr261204-y2.7]', async () => {
    vi.stubEnv('VITE_MR_REMOTE_WATCHER', 'on');
    const m = await fresh();
    await sampleClock(m);
    walkAndStop(m, 1_500);
    expect(whyOf(m, BIG_A).watcher, 'fixture: drawn by the watcher').not.toBeNull();
    const before = renderedFacing(m, BIG_A);
    expect(before, 'the stopped walker is reported facing its walk').toBe('East');
    runFrames(m, turnSouth(m, 1_600, 1_590, 1_610), 1_520, 2_000);
    expect(whyOf(m, BIG_A).watcher, 'fixture: still drawn by the watcher').not.toBeNull();
    const after = renderedFacing(m, BIG_A);
    expect(after).toBe('South');
    expect(after).not.toBe(before);
    expect(after).toBe(resolverFacing(m, BIG_A));
  });

  // The reported facing is the one the watcher drew, not the row's: a turn not yet due is not shown.
  it('with the watcher on, a remote is reported with the facing the frame drew it with, not its newer row`s [wr261204-y2.7]', async () => {
    vi.stubEnv('VITE_MR_REMOTE_WATCHER', 'on');
    const m = await fresh();
    await sampleClock(m);
    walkAndStop(m, 1_500);
    // The turn's row arrives at its own slot's start, so the frame at 1_840 renders before it.
    runFrames(m, turnSouth(m, 1_840, 1_830, 1_840), 1_520, 1_840);
    const w = whyOf(m, BIG_A);
    expect(w.watcher, 'fixture: drawn by the watcher').not.toBeNull();
    expect(w.row.facing, 'fixture: the newest row faces South').toBe('South');
    expect(
      w.watcher!.renderTimeMs,
      'fixture: the frame renders before the turn`s slot',
    ).toBeLessThan(1_840);
    const drawn = resolverFacing(m, BIG_A);
    expect(drawn, 'fixture: the watcher has not drawn the turn yet').toBe('East');
    expect(renderedFacing(m, BIG_A)).toBe(drawn);
  });

  // With the watcher off, a remote is reported with its row's facing; a bystander keeps its own.
  it('with the watcher off, a remote is reported with its row`s facing [wr261204-y2.7]', async () => {
    vi.stubEnv('VITE_MR_REMOTE_WATCHER', 'off');
    const m = await fresh();
    expect(m.hooks.snapshot().clock().watcher, 'fixture: the watcher flag is off').toBe('off');
    m.session.store.upsertCharacter(whyRow(BIG_A, 3, 4, { facing: 'West' }), 1_000);
    m.session.store.upsertCharacter(whyRow(BIG_B, 6, 6, { facing: 'North' }), 1_000);
    m.movement.stepWorldFrame(1_000);
    m.movement.stepWorldFrame(1_100);
    expect(renderedFacing(m, BIG_A)).toBe('West');
    expect(renderedFacing(m, BIG_B)).toBe('North');
  });

  it('clock() reports the watcher flag: on by default, off with VITE_MR_REMOTE_WATCHER=off [wr261204-y8.1]', async () => {
    const on = await fresh();
    expect(on.hooks.snapshot().clock().watcher).toBe('on');
    vi.stubEnv('VITE_MR_REMOTE_WATCHER', 'off');
    const off = await fresh();
    expect(off.hooks.snapshot().clock().watcher).toBe('off');
  });
});

describe('shell/devHooks: snapshot().moveEvents', () => {
  // Stamps past 2^53, so a Number() round-trip shows as a wrong decimal string.
  const SLOT_BIG = 9_007_199_254_741_005n;
  const ACCEPT_BIG = 9_007_199_254_741_007n;

  function moveEvent(entityId: bigint, over: Partial<StoreMoveEvent> = {}): StoreMoveEvent {
    return {
      entityId,
      zoneId: 0,
      seq: 1n,
      kind: 'Move',
      dir: 'East',
      fromX: 1,
      fromY: 1,
      fromSlotMs: 1_000n,
      prevDir: 'East',
      acceptedAtMs: 1_000n,
      ...over,
    };
  }

  it('maps the kept events of that character oldest first, exactly the contract keys, seq and stamps as decimal strings [wr261204-x3.3]', async () => {
    const m = await fresh();
    m.session.store.upsertCharacter(character(BIG_A, 1, 1), 1_000);
    m.session.store.upsertCharacter(character(BIG_B, 5, 5), 1_000);
    m.session.store.addMoveEvent(
      moveEvent(BIG_A, {
        zoneId: 2,
        seq: BIG_C,
        kind: 'Turn',
        dir: 'East',
        prevDir: 'South',
        fromX: 1,
        fromY: 1,
        fromSlotMs: SLOT_BIG,
        acceptedAtMs: ACCEPT_BIG,
      }),
      1_100,
    );
    // A bystander's event between the two: it must not show in BIG_A's list.
    m.session.store.addMoveEvent(moveEvent(BIG_B, { seq: 4n, kind: 'Bump', dir: 'West' }), 1_150);
    m.session.store.addMoveEvent(
      moveEvent(BIG_A, {
        zoneId: 2,
        seq: 12n,
        kind: 'StopWarp',
        dir: 'North',
        prevDir: 'East',
        fromX: 3,
        fromY: 5,
        fromSlotMs: 1_750_000_000_150n,
        acceptedAtMs: 1_750_000_000_100n,
      }),
      1_200,
    );
    expect(m.hooks.snapshot().moveEvents(String(BIG_A))).toEqual([
      {
        zoneId: 2,
        seq: '9007199254740999',
        kind: 'Turn',
        dir: 'East',
        fromX: 1,
        fromY: 1,
        fromSlotMs: '9007199254741005',
        prevDir: 'South',
        acceptedAtMs: '9007199254741007',
      },
      {
        zoneId: 2,
        seq: '12',
        kind: 'StopWarp',
        dir: 'North',
        fromX: 3,
        fromY: 5,
        fromSlotMs: '1750000000150',
        prevDir: 'East',
        acceptedAtMs: '1750000000100',
      },
    ]);
  });

  it('is empty for a held character with no events, beside one whose events answer [wr261204-x3.3]', async () => {
    const m = await fresh();
    m.session.store.upsertCharacter(character(BIG_A, 1, 1), 1_000);
    m.session.store.upsertCharacter(character(BIG_B, 5, 5), 1_000);
    m.session.store.addMoveEvent(moveEvent(BIG_A), 1_100);
    expect(
      m.hooks.snapshot().moveEvents(String(BIG_A)),
      'the character with an event',
    ).toHaveLength(1);
    expect(m.hooks.snapshot().moveEvents(String(BIG_B))).toEqual([]);
  });

  it('is empty for an id no character has, never a throw [wr261204-x3.3]', async () => {
    const m = await fresh();
    m.session.store.upsertCharacter(character(BIG_A, 1, 1), 1_000);
    m.session.store.addMoveEvent(moveEvent(BIG_A), 1_100);
    expect(m.hooks.snapshot().moveEvents(String(BIG_A)), 'the held id answers').toHaveLength(1);
    expect(m.hooks.snapshot().moveEvents(String(BIG_C))).toEqual([]);
  });

  it('answers only the exact decimal id: every other spelling or type of a held id is empty, never a throw [wr261204-x3.3]', async () => {
    const m = await fresh();
    // Id 7 is held. None of the ids below is its exact decimal string '7'; some of them are ones
    // a BigInt parse reads as 7 (' 7 ', '7 ', '007', '+7', '0x7' and the number 7).
    m.session.store.upsertCharacter(character(7n, 1, 1), 1_000);
    m.session.store.addMoveEvent(moveEvent(7n), 1_100);
    expect(m.hooks.snapshot().moveEvents('7'), 'the exact id answers').toHaveLength(1);
    const spellings: readonly unknown[] = [
      '',
      'abc',
      '7n',
      ' 7 ',
      '7 ',
      '007',
      '+7',
      '0x7',
      '-1',
      '9'.repeat(400),
      undefined,
      null,
      7,
    ];
    const outcome = (id: unknown): string => {
      try {
        return JSON.stringify(m.hooks.snapshot().moveEvents(id as unknown as string));
      } catch (err) {
        return `threw ${String(err)}`;
      }
    };
    const seen = Object.fromEntries(
      spellings.map((id) => [JSON.stringify(id) ?? 'undefined', outcome(id)]),
    );
    expect(seen).toEqual(
      Object.fromEntries(spellings.map((id) => [JSON.stringify(id) ?? 'undefined', '[]'])),
    );
  });

  it('reads the store live: an event kept after one snapshot shows in the next snapshot`s answer [wr261204-x3.3]', async () => {
    const m = await fresh();
    m.session.store.upsertCharacter(character(BIG_A, 1, 1), 1_000);
    m.session.store.addMoveEvent(moveEvent(BIG_A, { seq: 1n, kind: 'Turn' }), 1_100);
    expect(
      m.hooks
        .snapshot()
        .moveEvents(String(BIG_A))
        .map((e) => e.seq),
      'precondition: the first event',
    ).toEqual(['1']);
    m.session.store.addMoveEvent(moveEvent(BIG_A, { seq: 2n, kind: 'Move' }), 1_200);
    expect(
      m.hooks
        .snapshot()
        .moveEvents(String(BIG_A))
        .map((e) => `${e.seq} ${e.kind}`),
    ).toEqual(['1 Turn', '2 Move']);
  });
});
