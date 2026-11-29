// @vitest-environment happy-dom
/**
 * main.screensWiring.test.ts — the booted page's wiring of the screens: the quest log's and the heal
 * frame's refresh on a batch while each is open, the Trade press that notes a pending open only for
 * a call that was made, and the order main.ts registers its batch listeners in, each screens
 * listener by identity. Booted as main.dispatch.test.ts boots: the real index.html body, the shared
 * main.* module mocks for the boot's I/O (wasm, connection, telemetry, renderer), a controllable
 * clock and rAF, and the real store reached through the captured connect() options. Views are
 * observed through spies on the booted instances, never replaced.
 */
import { Identity } from 'spacetimedb';
import { afterEach, describe, expect, it, type MockInstance, vi } from 'vitest';
import {
  clock,
  mountIndexHtmlShell,
  raf,
  stubRaf,
  telemetryMock,
  wasmPkgIdentityMoveMock,
  worldRendererMock,
} from '../test-util/mainBootHarness';
import type { WasmMoveInput } from './convert/convert';
import type { Connection, ConnectionOptions } from './net/connection';
import type { StoreHealLocationRow, StoreNpcRow, StorePlayerQuest } from './net/store';
import { buildHealViewModelForLocation } from './ui/healModel';
import { buildQuestLogViewModel } from './ui/questLogModel';

const H = vi.hoisted(() => ({
  identity: 'ab'.repeat(32),
  connectOpts: null as unknown,
  /** Every non-movement reducer call, oldest first, with the exact argument object it received. */
  calls: [] as Array<{ name: string; args: unknown }>,
  /** While true the connection has no live handle, on a link that is not frozen. */
  liveMissing: false,
  /** What the stubbed wasm `interact_candidates_coded` answers. */
  interact: ((..._args: unknown[]): unknown => []) as (...args: unknown[]) => unknown,
}));

vi.mock('../../client-wasm/pkg/client_wasm.js', () =>
  wasmPkgIdentityMoveMock({ interact: (...args: unknown[]) => H.interact(...args) }),
);

vi.mock('./net/connection', () => {
  const reducers = new Proxy(
    {},
    {
      get: (_t, name) => {
        if (name === 'enqueueMove') return () => new Promise<void>(() => undefined);
        return (args: unknown) => {
          H.calls.push({ name: String(name), args });
          return Promise.resolve();
        };
      },
    },
  );
  const live = { reducers };
  const stub = {
    conn: undefined,
    live: () => (H.liveMissing ? undefined : live),
    identity: () => H.identity,
    linkFrozen: () => false,
    worldScope: () => ({ own: null, zones: [], settled: false }),
    continueAnonymously: () => undefined,
    sessionState: () => 'hidden',
    startSignIn: () => undefined,
    reconnectNow: () => undefined,
  };
  return {
    connect: (o: unknown) => {
      H.connectOpts = o;
      return stub as unknown as Connection;
    },
  };
});

vi.mock('./observability/telemetry', async (importOriginal) =>
  telemetryMock(await importOriginal<typeof import('./observability/telemetry')>()),
);

vi.mock('./render/world', () => worldRendererMock());

/** The screens module, loaded through a glob: a missing file reds only the case that reads it. */
const SCREENS_MODULE = import.meta.glob('./shell/screens.ts');

// --- harness ------------------------------------------------------------------------------------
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

let opts: ConnectionOptions;

/** Boot a fresh main.ts and report the first join. `beforeMain` runs in the fresh registry right
 *  before main.ts is imported. */
async function boot(beforeMain?: () => Promise<void>): Promise<void> {
  H.connectOpts = null;
  H.calls = [];
  H.liveMissing = false;
  H.interact = () => [];
  clock.t = 1000;
  vi.spyOn(performance, 'now').mockImplementation(() => clock.t);
  recorded = [];
  localStorage.clear();
  mountIndexHtmlShell();
  recordListeners(window);
  recordListeners(document);
  stubRaf();
  vi.resetModules();
  await beforeMain?.();
  await import('./main');
  opts = (await vi.waitFor(
    () => {
      if (H.connectOpts === null) throw new Error('connect() not reached yet');
      return H.connectOpts;
    },
    { timeout: 5_000, interval: 5 },
  )) as ConnectionOptions;
  opts.onReady(H.identity);
}

function teardownBoot(): void {
  for (const r of recorded) r.target.removeEventListener(r.type, r.handler, r.options);
  recorded = [];
  while (restorers.length > 0) restorers.pop()?.();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  raf.cb = null;
  H.liveMissing = false;
  localStorage.clear();
  document.body.replaceChildren();
}

const EID = 7n;
const PARTNER = 'cd'.repeat(32);
const PARTNER_ENTITY = 31n;
const HEALER = 41n;
const HEAL_LOCATION = 6;

/** One authoritative batch: the own player and character at (2, 6). */
function server(t: number): void {
  clock.t = t;
  opts.store.upsertPlayer({
    identity: H.identity,
    entityId: EID,
    name: 'P',
    online: true,
    discriminator: 0,
    leadLevel: 0,
  });
  opts.store.upsertCharacter(
    {
      entityId: EID,
      zoneId: 0,
      tileX: 2,
      tileY: 6,
      facing: 'East',
      action: 'Idle',
      moveStartedAtMs: 0n,
      moveQueue: [] as WasmMoveInput[],
      ackedSeq: 0n,
    },
    t,
  );
  opts.store.flushBatch();
}

function press(code: string, t: number): void {
  clock.t = t;
  window.dispatchEvent(new KeyboardEvent('keydown', { code, bubbles: true, cancelable: true }));
  clock.t = t + 5;
  window.dispatchEvent(new KeyboardEvent('keyup', { code, bubbles: true, cancelable: true }));
}

/** Let queued microtasks and zero-delay timers run. */
const flush = (): Promise<void> => new Promise<void>((resolve) => setTimeout(resolve, 0));

/** The partner's player row and character on the faced tile, and the wasm rule naming him, in
 *  one batch at `t`. */
function facePartner(t: number): void {
  H.interact = (...args: unknown[]) => {
    const entities = args[4];
    if (!Array.isArray(entities)) return [];
    const at = entities.findIndex(
      (e: { kind?: unknown; id?: unknown }) =>
        e.kind === 'player' && e.id === PARTNER_ENTITY.toString(),
    );
    return at === -1 ? [] : [at];
  };
  opts.store.upsertPlayer({
    identity: PARTNER,
    entityId: PARTNER_ENTITY,
    name: 'Zed',
    online: true,
    discriminator: 0,
    leadLevel: 0,
  });
  opts.store.upsertCharacter(
    {
      entityId: PARTNER_ENTITY,
      zoneId: 0,
      tileX: 3,
      tileY: 6,
      facing: 'West',
      action: 'Idle',
      moveStartedAtMs: 0n,
      moveQueue: [] as WasmMoveInput[],
      ackedSeq: 0n,
    },
    t,
  );
  server(t);
}

/** A on the faced player (the picker, its cursor on Trade), then A on Trade. */
function pressTrade(t: number): void {
  press('Enter', t + 1);
  press('Enter', t + 2);
}

const tradeOpens = (): Array<{ name: string; args: unknown }> =>
  H.calls.filter((c) => c.name === 'openTradeSession');

function healLocation(costCurrency: bigint): StoreHealLocationRow {
  return {
    locationId: HEAL_LOCATION,
    zoneId: 0,
    tileX: 2,
    tileY: 6,
    costQty: 0,
    cooldownMs: 0,
    costCurrency,
  };
}

/** The healer at heal location 6, its character and the wasm rule naming it, in one batch at `t`. */
function faceHealer(t: number): void {
  H.interact = (...args: unknown[]) => {
    const entities = args[4];
    if (!Array.isArray(entities)) return [];
    const at = entities.findIndex(
      (e: { kind?: unknown; id?: unknown }) => e.kind === 'npc' && e.id === HEALER.toString(),
    );
    return at === -1 ? [] : [at];
  };
  const interaction: StoreNpcRow['interaction'] = { kind: 'heal', locationId: HEAL_LOCATION };
  opts.store.upsertNpc({
    entityId: HEALER,
    npcId: 'healer',
    zoneId: 0,
    homeX: 3,
    homeY: 6,
    wanderRadius: 0,
    dialogueTreeId: 'no-such-tree',
    interaction,
  });
  opts.store.upsertCharacter(
    {
      entityId: HEALER,
      zoneId: 0,
      tileX: 3,
      tileY: 6,
      facing: 'West',
      action: 'Idle',
      moveStartedAtMs: 0n,
      moveQueue: [] as WasmMoveInput[],
      ackedSeq: 0n,
    },
    t,
  );
  opts.store.upsertHealLocation(healLocation(0n));
  server(t);
}

function quest(pqId: bigint, questId: string): StorePlayerQuest {
  return { pqId, ownerIdentity: H.identity, questId, stepIndex: 0 };
}

describe('main.ts screens wiring: the batch refreshes and the Trade call site', {
  sequential: true,
}, () => {
  afterEach(teardownBoot);

  // kills: a boot that never registers the quest log's batch refresh (L4)
  it('a batch while the quest log is open re-renders it with the quests the batch brought', async () => {
    await bootReady();
    server(1000);
    opts.store.upsertQuest(quest(1n, 'q-first'));
    opts.store.flushBatch();
    press('KeyJ', 1100);
    const views = await import('./shell/views');
    const questLog = views.questLogView;
    if (questLog === undefined) throw new Error('main.ts never mounted the quest log');
    expect(questLog.visible, 'precondition: J opened the quest log').toBe(true);
    const render = vi.spyOn(questLog, 'render');

    opts.store.upsertQuest(quest(2n, 'q-second'));
    opts.store.flushBatch();

    expect(render).toHaveBeenCalledTimes(1);
    const vm = render.mock.calls[0]?.[0];
    expect(vm).toEqual(buildQuestLogViewModel(opts.store.ownQuests(H.identity)));
    expect(vm, 'control: the render carries the batch`s quest').not.toEqual(
      buildQuestLogViewModel([quest(1n, 'q-first')]),
    );
  });

  // kills: a boot that never registers the heal frame's batch refresh (L6)
  it('a batch while the heal frame is open re-renders it from the bound location`s row', async () => {
    await bootReady();
    server(1000);
    faceHealer(1010);
    press('Enter', 1100);
    const views = await import('./shell/views');
    const heal = views.healView;
    if (heal === undefined) throw new Error('main.ts never mounted the heal view');
    expect(heal.visible, 'precondition: A at the healer opened the heal frame').toBe(true);
    const render = vi.spyOn(heal, 'render');

    opts.store.upsertHealLocation(healLocation(25n));
    opts.store.flushBatch();

    expect(render).toHaveBeenCalledTimes(1);
    const vm = render.mock.calls[0]?.[0];
    expect(vm).toEqual(
      buildHealViewModelForLocation(
        HEAL_LOCATION,
        opts.store.healLocations(),
        opts.store.itemDefs(),
      ),
    );
    expect(
      vm?.locations.map((l) => l.costCurrency),
      'control: the render carries the batch`s price',
    ).toEqual([25n]);
  });

  // kills: a pending open noted with no call made (T2)
  it('a Trade press with no live handle sends nothing and notes no pending open: the next press sends', async () => {
    await bootReady();
    server(1000);
    facePartner(1100);
    H.calls = [];
    H.liveMissing = true;
    pressTrade(1200);
    await flush();
    expect(tradeOpens(), 'no live handle: nothing is sent').toEqual([]);

    H.liveMissing = false;
    pressTrade(1300);
    await flush();
    expect(tradeOpens()).toEqual([
      { name: 'openTradeSession', args: { partner: new Identity(PARTNER) } },
    ]);
  });

  it('control: with the live handle a Trade press sends, and a second press while that open is pending sends nothing', async () => {
    await bootReady();
    server(1000);
    facePartner(1100);
    H.calls = [];
    pressTrade(1200);
    await flush();
    expect(tradeOpens(), 'the first press sends').toHaveLength(1);
    pressTrade(1300);
    await flush();
    expect(tradeOpens(), 'the pending open holds the second press').toHaveLength(1);
  });
});

describe('main.ts screens wiring: the batch listener registration order', {
  sequential: true,
}, () => {
  afterEach(teardownBoot);

  // kills: a listener registered twice, in the wrong slot, or a copy left in main.ts in its place
  it('main.ts registers its 23 batch listeners in order, each screens listener the module`s own export', async () => {
    let onBatch: MockInstance<(cb: () => void) => () => void> | undefined;
    await boot(async () => {
      const session = await import('./shell/session');
      onBatch = vi.spyOn(session.store, 'onBatchApplied');
    });
    const loadScreens = SCREENS_MODULE['./shell/screens.ts'];
    if (loadScreens === undefined) throw new Error('client/src/shell/screens.ts does not exist');
    const owners: ReadonlyArray<readonly [string, unknown]> = [
      ['account', await import('./shell/account')],
      ['battleFrame', await import('./shell/battleFrame')],
      ['feedback', await import('./shell/feedback')],
      ['frames', await import('./shell/frames')],
      ['movement', await import('./shell/movement')],
      ['notices', await import('./shell/notices')],
      ['screens', await loadScreens()],
      ['session', await import('./shell/session')],
    ];
    const nameOf = new Map<unknown, string>();
    for (const [owner, mod] of owners) {
      if (typeof mod !== 'object' || mod === null) throw new Error(`${owner} loaded no module`);
      for (const [name, value] of Object.entries(mod)) {
        if (typeof value === 'function' && !nameOf.has(value))
          nameOf.set(value, `${owner}.${name}`);
      }
    }
    const registered = onBatch?.mock.calls.map((c) => c[0]) ?? [];
    expect(
      registered.every((cb) => typeof cb === 'function'),
      'every registration is a function',
    ).toBe(true);
    expect(registered.map((cb) => nameOf.get(cb) ?? 'inline')).toEqual([
      'inline', // the interact counter
      'account.recomputeExportAssembly',
      'account.repaintOwnName',
      'inline', // the sign-in gate's lowering
      'inline', // the stack reconcile
      'inline', // the prediction reconcile
      'inline', // the Bag refresh
      'inline', // the raising refresh
      'inline', // the battle refresh
      'battleFrame.feedServerClock',
      'screens.paintDialogue',
      'screens.refreshQuestLog',
      'screens.acknowledgeQuest',
      'screens.refreshHeal',
      'screens.refreshShop',
      'screens.followTradeSessions',
      'screens.refreshChallenges',
      'inline', // the request notices
      'screens.refreshLeaderboard',
      'session.stepBattleEmit',
      'session.stepRankedEmit',
      'screens.paintEvolutionNotice',
      'inline', // the stack sync and the frames' observe
    ]);
  });
});

async function bootReady(): Promise<void> {
  await boot();
}
