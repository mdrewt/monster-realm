// @vitest-environment happy-dom
// shell/commands — the one command dispatcher, the stack move that closes the frames it drops and
// the care guard's reconnect clear, reached through the module. Each test imports it afresh
// (vi.resetModules + dynamic imports) with every shell module it drives in the same registry, so
// the store, the identity, the connection, the views, the frame stack, the battle frame, the notice
// sets, the shop-open step and the toast are the instances the module reads. Fakes enter only
// through `mountViews` (recording views), `mountFeedback` (a real toast element), `adoptConnection`
// (a link whose reducers record every call and answer with promises the test controls, and whose
// frozen flag the test sets), `adoptIdentity`, `installCommandPort` (the fresh module's own
// `dispatch` and `applyStack`), `installHintHost`, `installMenuHost` and `installBattlePort`; the
// store is written through its own upserts. Spies sit on globals (`console.error`, the performance
// clock) and on the fresh live region; the inertness test also spies the fresh store's
// `onBatchApplied` and the fresh resolver, and wraps `addEventListener` on `window` and `document`,
// undoing the wrappers afterwards.
import { afterEach, beforeEach, describe, expect, expectTypeOf, it, type Mock, vi } from 'vitest';
import type {
  StoreBattle,
  StoreBattleChallenge,
  StoreBattleEvent,
  StoreBattleMonster,
  StoreBattleUnit,
  StoreItemRow,
  StoreMonsterPub,
  StorePlayerConversation,
  StoreTacticalBattle,
  StoreTradeSession,
} from '../net/store';
import { NEXT_FREE_PARTY_SLOT } from '../ui/boxModel';
import type { OutcomeLine } from '../ui/boxView';
import type { FrameId, Stack } from '../ui/contextStack';
import { buildNotices } from '../ui/noticeModel';
import type { Command } from '../ui/screens/types';
import { createToast, type ToastChrome } from '../ui/toast';
import type { ViewHandles } from './views';

type CommandsModule = typeof import('./commands');
type SessionModule = typeof import('./session');
type ConnLink = Parameters<SessionModule['adoptConnection']>[0];

const EXPORTS = ['applyStack', 'clearCareInFlight', 'dispatch'];

const ME = 'a1'.repeat(32);
const PEER = 'b2'.repeat(32);
const OTHER = 'c3'.repeat(32);
const WILD = '0'.repeat(64);

const CHECK = String.fromCharCode(0x2713);
const MINUS = String.fromCharCode(0x2212);
const TIMES = String.fromCharCode(0x00d7);
const EM_DASH = String.fromCharCode(0x2014);

// The en catalog lines the commands resolve (client/src/ui/i18n/catalog.en.ts).
const CARED = 'Cared!';
const PARTY_FULL = `party is full ${EM_DASH} move a monster to the box first`;
const RENAMED = 'Name updated!';
const IN_BATTLE = 'Not during a battle';
const WALKED_AWAY = 'Conversation ended: you moved too far away.';
const LEFT_ZONE = 'Conversation ended: you left the area.';
const NPC_GONE = 'Conversation ended: they are no longer here.';
const DISCONNECTED = `disconnected ${EM_DASH} try again`;
const TOO_LATE = `Too late ${EM_DASH} already acting`;
const buyItemLine = (qty: number, name: string, gold: string): string =>
  `${CHECK} Bought ${qty} ${name} (${MINUS}${gold}g)`;
const buyCountLine = (qty: number): string => `${CHECK} Bought ${TIMES}${qty}`;
const sellItemLine = (qty: number, name: string, gold: string): string =>
  `${CHECK} Sold ${qty} ${name} (+${gold}g)`;
const sellCountLine = (qty: number): string => `${CHECK} Sold ${TIMES}${qty}`;

/** The frame clock the stubbed performance clock answers. */
const clock = { now: 1_000 };

// --- the recording link ------------------------------------------------------------------------

interface RecordingLink {
  /** What `linkFrozen()` answers. */
  frozen: boolean;
  /** Every reducer call, oldest first: its name and its argument. */
  readonly calls: (readonly [string, unknown])[];
  /** The promise a reducer answers with, by name; a reducer with none answers a resolved promise. */
  readonly replies: Map<string, () => Promise<void>>;
}

function adoptRecordingLink(session: SessionModule): RecordingLink {
  const link: RecordingLink = { frozen: false, calls: [], replies: new Map() };
  const reducers = new Proxy(
    {},
    {
      get:
        (_target, name) =>
        (args: unknown): Promise<void> => {
          link.calls.push([String(name), args]);
          const reply = link.replies.get(String(name));
          return reply === undefined ? Promise.resolve() : reply();
        },
    },
  );
  session.adoptConnection({
    linkFrozen: () => link.frozen,
    live: () => ({ reducers }),
    sessionState: () => 'hidden',
    unbindWorldAccount: (args?: unknown): Promise<void> => {
      link.calls.push(['unbindWorldAccount', args]);
      return Promise.resolve();
    },
  } as unknown as ConnLink);
  return link;
}

interface Deferred {
  readonly promise: Promise<void>;
  readonly resolve: () => void;
  readonly reject: (err: unknown) => void;
}

function deferred(): Deferred {
  let resolve: () => void = () => {};
  let reject: (err: unknown) => void = () => {};
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** A reducer refusal as the SDK raises it: a SenderError carrying the server's reason. */
function senderError(message: string): Error {
  const err = new Error(message);
  err.name = 'SenderError';
  return err;
}

// --- the fresh registry ------------------------------------------------------------------------

interface Loaded {
  readonly cmd: CommandsModule;
  readonly session: SessionModule;
  readonly config: typeof import('./config');
  readonly views: typeof import('./views');
  readonly feedback: typeof import('./feedback');
  readonly notices: typeof import('./notices');
  readonly frames: typeof import('./frames');
  readonly screens: typeof import('./screens');
  readonly bf: typeof import('./battleFrame');
  readonly link: RecordingLink;
  readonly toast: ToastChrome;
}

async function fresh(): Promise<Loaded> {
  vi.resetModules();
  await import('../../../client-wasm/pkg/client_wasm.js');
  const session = await import('./session');
  const config = await import('./config');
  const views = await import('./views');
  const feedback = await import('./feedback');
  const commandPort = await import('./commandPort');
  const notices = await import('./notices');
  const bf = await import('./battleFrame');
  const frames = await import('./frames');
  const screens = await import('./screens');
  const menu = await import('./menu');
  const cmd = await import('./commands');
  feedback.installHintHost({
    menuOnTop: () => frames.menuPlace() === 'top',
    repaintMenu: () => {},
  });
  menu.installMenuHost({ locale: 'en', worldAccess: false });
  commandPort.installCommandPort({ dispatch: cmd.dispatch, applyStack: cmd.applyStack });
  bf.installBattlePort({
    stack: () => frames.contextStack,
    clearOutcomeEdge: frames.clearOutcomeEdge,
  });
  const toast = createToast(document, document.body);
  feedback.mountFeedback({ toastChrome: toast });
  const link = adoptRecordingLink(session);
  session.adoptIdentity(ME);
  return { cmd, session, config, views, feedback, notices, frames, screens, bf, link, toast };
}

// --- fixtures ----------------------------------------------------------------------------------

function monster(monsterId: bigint, ownerIdentity: string, partySlot: number): StoreMonsterPub {
  return {
    monsterId,
    ownerIdentity,
    speciesId: 1,
    nickname: 'm',
    level: 5,
    xp: 0,
    currentHp: 20,
    statHp: 20,
    statAttack: 5,
    statDefense: 5,
    statSpeed: 5,
    statSpAttack: 5,
    statSpDefense: 5,
    partySlot,
    tier: 1,
    essence: {} as StoreMonsterPub['essence'],
    trustTier: 'Neutral',
    qualityTimeTier: 0,
    nutritionPct: 0,
    lastCareAtMs: 0n,
  };
}

const BATTLE_MONSTER: StoreBattleMonster = {
  speciesId: 1,
  affinity: 'Plant',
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

/** The battle anchor with ME as side A against `opponent`, staging monster 7. */
function anchor(battleId: bigint, outcome: string, opponent: string = PEER): StoreBattle {
  return {
    battleId,
    playerIdentity: ME,
    opponentIdentity: opponent,
    outcome,
    turnNumber: 1,
    sideA: { active: 0, team: [BATTLE_MONSTER] },
    sideB: { active: 0, team: [BATTLE_MONSTER] },
    partyMonsterIds: [7n],
    opponentMonsterIds: [],
    createdAtMs: 0n,
    weather: null,
  };
}

/** The PvP tactical row of `battleId` on content map 1. */
function tactical(battleId: bigint, phase: StoreTacticalBattle['phase']): StoreTacticalBattle {
  return {
    battleId,
    kind: 'Pvp',
    format: 1,
    mapId: 1,
    contentVersion: 1,
    phase,
    round: phase === 'Deploying' ? 0 : 1,
    initiative: [],
    turnIdx: 0,
    turnState: { kind: 'NotActive' },
    tiePrioritySide: 'A',
    pendingPadMs: 0,
    attackDamageDealtA: 0,
    attackDamageDealtB: 0,
  };
}

const UNIT_STATS = { hp: 31, attack: 7, defense: 7, speed: 7, sp_attack: 7, sp_defense: 7 };

/** An Active species-1 unit: the own monster 7 on side A, or a wild on side B. */
function unit(
  battleId: bigint,
  unitId: number,
  own: boolean,
  x: number,
  y: number,
): StoreBattleUnit {
  return {
    unitId,
    battleId,
    owner: own ? ME : null,
    monsterId: own ? 7n : null,
    affinity: 'Plant',
    row: {
      id: unitId,
      side: own ? 'A' : 'B',
      slot: 0,
      species_id: 1,
      level: 5,
      stats: UNIT_STATS,
      pos: { x, y },
      cur_hp: 31,
      status: null,
      budget: { ap: 6, strides_used: 0, attacks: 0, last: null },
      guard: false,
      first_stand: false,
      state: 'Active',
      stance: own ? null : 'Aggressive',
      wild_index: own ? null : 0,
    },
  };
}

/** A wild battle 71 in its Active phase, waiting on the own unit 61, with the tactical shell shown. */
function showTacticalShell(m: Loaded): void {
  const mount = document.createElement('div');
  document.body.append(mount);
  m.bf.mountBattleFrame(mount);
  const store = m.session.store;
  store.upsertMonster(monster(7n, ME, 0));
  store.upsertBattle(anchor(71n, 'Ongoing', WILD));
  store.reconcileBattleUnitsFromView([unit(71n, 61, true, 1, 1), unit(71n, 62, false, 1, 5)]);
  store.reconcileTacticalBattlesFromView([
    {
      ...tactical(71n, 'Active'),
      kind: 'Wild',
      initiative: [62, 61],
      turnIdx: 1,
      turnState: { kind: 'Waiting', unitId: 61 },
    },
  ]);
  const event: StoreBattleEvent = {
    eventId: 7100n,
    battleId: 71n,
    seq: 0,
    round: 1,
    payload: { tag: 'RoundEnded', value: { round: 1 } },
  };
  store.reconcileBattleEventsFromView([event]);
  m.bf.refreshBattle();
  expect(m.bf.tacticsBattle?.visible, 'precondition: the tactical shell shows').toBe(true);
}

/** An Ongoing battle row, reconciled into the stack: the battle is the base. */
function battleBase(m: Loaded, battleId: bigint): void {
  m.session.store.upsertBattle(anchor(battleId, 'Ongoing'));
  m.frames.reconcileStack();
  expect(m.frames.contextStack[0], 'precondition: the battle is the base').toEqual({
    kind: 'battle',
    battleId: battleId.toString(),
  });
}

function itemDef(id: number, name: string, sellPrice: bigint): StoreItemRow {
  return {
    id,
    name,
    description: '',
    recruitBonus: 0,
    trainStat: null,
    trainAmount: 0,
    sellPrice,
    cureStatus: null,
  };
}

const EMPTY_OFFER = { monsterIds: [], items: [], currency: 0n, cards: [] };

/** A session PEER opened with ME, untouched: a waiting trade request. */
function incomingSession(sessionId: bigint): StoreTradeSession {
  return {
    sessionId,
    opener: PEER,
    partner: ME,
    openerOffer: EMPTY_OFFER,
    partnerOffer: EMPTY_OFFER,
    openerConfirmed: false,
    partnerConfirmed: false,
    revision: 1n,
    createdAtMs: 100n,
  };
}

function incomingChallenge(challengeId: bigint): StoreBattleChallenge {
  return {
    challengeId,
    challenger: PEER,
    target: ME,
    challengerPartyIds: [],
    status: 'Pending',
    createdAtMs: 0n,
  };
}

const CONVERSATION: StorePlayerConversation = {
  ownerIdentity: ME,
  npcEntityId: 20n,
  currentNodeId: 'greet',
};

/** A player frame opened through `openFrame`, whose probe reads its own shown flag; each hide is
 *  appended to `hides`. */
function openPlayer(m: Loaded, id: FrameId, hides: FrameId[]): { shown: boolean } {
  const state = { shown: false };
  m.frames.openFrame(
    id,
    {
      probe: () => state.shown,
      hide: () => {
        hides.push(id);
        state.shown = false;
      },
      view: () => undefined,
    },
    () => {
      state.shown = true;
    },
  );
  return state;
}

/** A recording view: `show` and `hide` set its `visible`; every paint is recorded. */
interface FakeView {
  visible: boolean;
  readonly show: Mock<() => void>;
  readonly hide: Mock<() => void>;
  readonly render: Mock<(vm: unknown) => void>;
  readonly paint: Mock<(...args: unknown[]) => void>;
  readonly setCovered: Mock<(covered: boolean) => void>;
}

function fakeView(): FakeView {
  const view: FakeView = {
    visible: false,
    show: vi.fn((): void => {
      view.visible = true;
    }),
    hide: vi.fn((): void => {
      view.visible = false;
    }),
    render: vi.fn(),
    paint: vi.fn(),
    setCovered: vi.fn(),
  };
  return view;
}

/** The main menu, How to Play and the trade session editor, mounted as recording views. */
function mountFakes(m: Loaded): {
  readonly menu: FakeView;
  readonly help: FakeView;
  readonly editor: FakeView;
} {
  const menu = fakeView();
  const help = fakeView();
  const editor = fakeView();
  m.views.mountViews({
    menuView: menu as unknown as ViewHandles['menuView'],
    helpView: help as unknown as ViewHandles['helpView'],
    tradeSessionView: editor as unknown as ViewHandles['tradeSessionView'],
  });
  return { menu, help, editor };
}

/** A real world line, mounted: what a hint kind paints. */
function mountStatus(m: Loaded): HTMLElement {
  const status = document.createElement('div');
  document.body.append(status);
  m.feedback.mountFeedback({ statusEl: status });
  return status;
}

/** The text the toast shows, or null while it is hidden. */
const toastText = (m: Loaded): string | null =>
  m.toast.root.hidden ? null : (m.toast.root.textContent ?? '');

const callsTo = (m: Loaded, name: string): unknown[] =>
  m.link.calls.filter(([n]) => n === name).map(([, args]) => args);

const pendingKeys = (m: Loaded): string[] => m.notices.livePending().map((n) => n.key);

/** Whether `p` has settled one microtask from now: true only for an already-settled promise. */
async function settlesAtOnce(p: Promise<void>): Promise<boolean> {
  let settled = false;
  void p.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  await Promise.resolve();
  return settled;
}

/** Let every zero-delay timer queued so far run. */
const macrotask = (): Promise<void> =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });

/** Set by a test that expects a console.error; every other test must log none. */
let consoleErrorExpected = false;

beforeEach(() => {
  clock.now = 1_000;
  consoleErrorExpected = false;
  vi.spyOn(performance, 'now').mockImplementation(() => clock.now);
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  try {
    if (!consoleErrorExpected)
      expect(console.error, 'no test logs an error').not.toHaveBeenCalled();
  } finally {
    vi.restoreAllMocks();
    localStorage.clear();
    document.body.replaceChildren();
  }
});

describe('shell/commands: the dispatcher, the stack move and the care guard, reached through the module', () => {
  // --- 1. the roster and the types -------------------------------------------------------------

  it('exports exactly the three contracted names, with the contracted types', async () => {
    expectTypeOf<CommandsModule['dispatch']>().toEqualTypeOf<
      (command: Command, line?: OutcomeLine) => Promise<void>
    >();
    expectTypeOf<CommandsModule['applyStack']>().toEqualTypeOf<
      (prev: Stack, next: Stack) => void
    >();
    expectTypeOf<CommandsModule['clearCareInFlight']>().toEqualTypeOf<() => void>();
    const m = await fresh();
    expect(Object.keys(m.cmd).sort()).toEqual(EXPORTS);
  });

  // --- 2. inertness at import ------------------------------------------------------------------

  it('importing the module registers no store, window or document listener, writes nothing to the document and resolves no string', async () => {
    vi.resetModules();
    // Every module it may import loads first, so the import below evaluates the module's own scope.
    await import('../../../client-wasm/pkg/client_wasm.js');
    await import('spacetimedb');
    const session = await import('./session');
    await import('./config');
    await import('./views');
    await import('./feedback');
    await import('./commandPort');
    await import('./notices');
    await import('./battleFrame');
    await import('./frames');
    await import('./interact');
    await import('./menu');
    await import('./screens');
    await import('./account');
    await import('./bugReport');
    await import('../tactics/draft');
    await import('../tactics/strings');
    await import('../ui/battlePolicy');
    await import('../ui/boxModel');
    await import('../ui/careAction');
    await import('../ui/contextStack');
    await import('../ui/shopModel');
    await import('../ui/statusModel');
    await import('../ui/tradeSessionModel');
    const resolver = await import('../ui/i18n/resolver');
    // What the preloaded modules queued has run before the page is snapshot.
    await macrotask();
    const onBatch = vi.spyOn(session.store, 'onBatchApplied');
    // The spies sit on the fresh resolver's exports, which the module calls through its imports.
    const resolveT = vi.spyOn(resolver, 't');
    const resolveTf = vi.spyOn(resolver, 'tf');
    const savedHead = document.head.innerHTML;
    document.head.innerHTML = '<meta name="sentinel">';
    document.body.innerHTML = '<p id="sentinel">x</p>';
    // One document serves the whole file and earlier tests already imported the module, so a write
    // its scope made then would already stand: strip <html>'s and <body>'s attributes (restored in
    // the finally) so this import's own write shows.
    const stripped: Array<readonly [Element, string, string]> = [];
    for (const el of [document.documentElement, document.body]) {
      for (const name of el.getAttributeNames()) {
        stripped.push([el, name, el.getAttribute(name) ?? '']);
        el.removeAttribute(name);
      }
    }
    const head = document.head.innerHTML;
    // The whole page, so an attribute on <html> or <body> counts as a write too.
    const page = document.documentElement.outerHTML;

    // Each wrapper is undone in the finally: a target that held its own addEventListener gets the
    // saved function assigned back, and one that inherited it has the wrapper deleted.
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
      window.addEventListener('mr-probe', probe);
      window.removeEventListener('mr-probe', probe);
      expect(seen, 'precondition: the listener observer sees a probe').toEqual(['mr-probe']);
      seen.length = 0;

      const cmd = await import('./commands');
      // A write or a registration the module's scope deferred to a timer counts too.
      await macrotask();
      expect(seen).toEqual([]);
      expect(onBatch).not.toHaveBeenCalled();
      expect(resolveT, 'no catalog string is resolved at import').not.toHaveBeenCalled();
      expect(resolveTf, 'no catalog string is resolved at import').not.toHaveBeenCalled();
      expect(document.body.innerHTML).toBe('<p id="sentinel">x</p>');
      expect(document.head.innerHTML).toBe(head);
      expect(document.documentElement.outerHTML).toBe(page);

      // Control: the resolver spies see a resolution the module makes through its imports.
      await cmd.dispatch({ kind: 'setProfileName', name: 'Ada' });
      expect(resolveT).toHaveBeenCalledWith('chrome.rename.updated');
    } finally {
      for (const u of undo) u();
      for (const [el, name, value] of stripped) el.setAttribute(name, value);
      document.head.innerHTML = savedHead;
    }
  });

  // --- 3. the care guard and its reconnect clear -----------------------------------------------

  // KILLS: the `has` guard dropped; the slot taken only once the care settles
  it('a care whose answer is pending holds its monster: a second care for it sends nothing and settles at once', async () => {
    const m = await fresh();
    const pending = deferred();
    m.link.replies.set('care', () => pending.promise);
    const first = m.cmd.dispatch({ kind: 'care', monsterId: 1n });
    expect(await settlesAtOnce(first), 'control: the pending care has not settled').toBe(false);
    const second = m.cmd.dispatch({ kind: 'care', monsterId: 1n });
    expect(await settlesAtOnce(second)).toBe(true);
    expect(callsTo(m, 'care')).toEqual([{ monsterId: 1n }]);
  });

  // KILLS: one slot for every monster (a guard not keyed by the monster)
  it('a care for another monster still sends while the first is pending', async () => {
    const m = await fresh();
    m.link.replies.set('care', () => new Promise<void>(() => {}));
    void m.cmd.dispatch({ kind: 'care', monsterId: 1n });
    void m.cmd.dispatch({ kind: 'care', monsterId: 2n });
    expect(callsTo(m, 'care')).toEqual([{ monsterId: 1n }, { monsterId: 2n }]);
  });

  // KILLS: clearCareInFlight a no-op; clearing only one monster
  it('after clearCareInFlight the next care for each pending monster sends', async () => {
    const m = await fresh();
    m.link.replies.set('care', () => new Promise<void>(() => {}));
    void m.cmd.dispatch({ kind: 'care', monsterId: 1n });
    void m.cmd.dispatch({ kind: 'care', monsterId: 2n });
    void m.cmd.dispatch({ kind: 'care', monsterId: 1n });
    expect(callsTo(m, 'care'), 'precondition: the slot holds').toHaveLength(2);
    m.cmd.clearCareInFlight();
    void m.cmd.dispatch({ kind: 'care', monsterId: 1n });
    void m.cmd.dispatch({ kind: 'care', monsterId: 2n });
    expect(callsTo(m, 'care')).toEqual([
      { monsterId: 1n },
      { monsterId: 2n },
      { monsterId: 1n },
      { monsterId: 2n },
    ]);
  });

  // KILLS: the token check dropped (the slot deleted unconditionally on settle)
  it.each<[string, (d: Deferred) => void]>([
    ['resolves', (d) => d.resolve()],
    ['rejects', (d) => d.reject(senderError('on cooldown'))],
  ])('a stale care that %s after the clear and a newer care leaves the newer care`s slot held', async (_name, settle) => {
    const m = await fresh();
    const stale = deferred();
    m.link.replies.set('care', () => stale.promise);
    const first = m.cmd.dispatch({ kind: 'care', monsterId: 1n });
    m.cmd.clearCareInFlight();
    const newer = deferred();
    m.link.replies.set('care', () => newer.promise);
    const second = m.cmd.dispatch({ kind: 'care', monsterId: 1n });
    expect(callsTo(m, 'care'), 'precondition: the newer care sent').toHaveLength(2);
    settle(stale);
    await first;
    await macrotask();
    void m.cmd.dispatch({ kind: 'care', monsterId: 1n });
    expect(callsTo(m, 'care'), 'the newer care still holds the slot').toHaveLength(2);
    // Control: the newer care's own settle releases it.
    newer.resolve();
    await second;
    void m.cmd.dispatch({ kind: 'care', monsterId: 1n });
    expect(callsTo(m, 'care')).toHaveLength(3);
  });

  // KILLS: a settled care that keeps its slot (no release in the settle path)
  it.each<[string, () => Promise<void>]>([
    ['resolved', () => Promise.resolve()],
    ['rejected', () => Promise.reject(senderError('on cooldown'))],
  ])('a %s care releases its slot with no clear', async (_name, reply) => {
    const m = await fresh();
    m.link.replies.set('care', reply);
    await m.cmd.dispatch({ kind: 'care', monsterId: 1n });
    m.link.replies.delete('care');
    await m.cmd.dispatch({ kind: 'care', monsterId: 1n });
    expect(callsTo(m, 'care')).toEqual([{ monsterId: 1n }, { monsterId: 1n }]);
  });

  // --- 4. dispatch: the battle refusal ---------------------------------------------------------

  // KILLS: refusedInBattle dropped or inverted; the refusal line not painted or not announced
  it('over a battle base a command that is not battle-safe sends nothing and shows and says the refusal at once', async () => {
    const m = await fresh();
    battleBase(m, 91n);
    const announce = vi.spyOn(m.feedback.liveRegion, 'announce');
    const done = m.cmd.dispatch({ kind: 'care', monsterId: 1n });
    expect(await settlesAtOnce(done)).toBe(true);
    expect(m.link.calls).toEqual([]);
    expect(toastText(m)).toBe(IN_BATTLE);
    expect(announce).toHaveBeenCalledWith(IN_BATTLE, clock.now);
    expect(m.feedback.errorRing.snapshot(), 'a refusal is not an error').toEqual([]);
  });

  it('with no battle the same care sends and shows no refusal', async () => {
    const m = await fresh();
    await m.cmd.dispatch({ kind: 'care', monsterId: 1n });
    expect(callsTo(m, 'care')).toEqual([{ monsterId: 1n }]);
    expect(toastText(m)).toBe(CARED);
  });

  // KILLS: every command refused over a battle (the battle-safe policy ignored)
  it('over a battle base a battle-safe command sends', async () => {
    const m = await fresh();
    battleBase(m, 91n);
    await m.cmd.dispatch({ kind: 'forfeit', battleId: 91n });
    expect(m.link.calls).toEqual([['forfeit', { battleId: 91n }]]);
    expect(toastText(m)).toBeNull();
  });

  // KILLS: the request marked answered before the battle refusal
  it('a challenge answer refused over a battle leaves the request waiting', async () => {
    const m = await fresh();
    m.session.store.upsertChallenge(incomingChallenge(9n));
    battleBase(m, 91n);
    expect(pendingKeys(m), 'precondition: the challenge waits').toEqual(['challenge-9']);
    await m.cmd.dispatch({ kind: 'acceptChallenge', challengeId: 9n });
    expect(m.link.calls).toEqual([]);
    expect(pendingKeys(m)).toEqual(['challenge-9']);
  });

  // KILLS: the trade request marked answered before the battle refusal
  it('a Decline of a trade request refused over a battle keeps the request in the notices [rb-179.7]', async () => {
    const m = await fresh();
    const noticeKeys = (): string[] => buildNotices(m.notices.noticeInput()).map((n) => n.key);
    m.session.store.reconcileTradeSessionsFromView([incomingSession(5n)]);
    expect(noticeKeys(), 'precondition: the request shows').toEqual(['session-5']);
    await m.cmd.dispatch({ kind: 'cancelTradeSession', sessionId: 5n });
    expect(noticeKeys(), 'precondition: a Decline in the world takes it out').toEqual([]);

    m.link.calls.length = 0;
    m.session.store.reconcileTradeSessionsFromView([incomingSession(6n)]);
    battleBase(m, 91n);
    expect(noticeKeys(), 'precondition: the next request shows').toEqual(['session-6']);
    await m.cmd.dispatch({ kind: 'cancelTradeSession', sessionId: 6n });
    expect(m.link.calls, 'the refused Decline sends nothing').toEqual([]);
    expect(noticeKeys(), 'the request still waits').toEqual(['session-6']);
  });

  // --- 4. dispatch: the shop quantity refusal --------------------------------------------------

  // KILLS: validShopQty not asked before the send (a clamped or raw qty sent); the log naming sell
  it.each([
    0,
    -1,
    1.5,
    Number.NaN,
    2 ** 32,
  ])('a buy of qty %s sends nothing, shows no shop line and logs once naming buy', async (qty) => {
    consoleErrorExpected = true;
    const m = await fresh();
    const done = m.cmd.dispatch({ kind: 'buy', shopId: 3, itemId: 5, qty });
    expect(await settlesAtOnce(done)).toBe(true);
    expect(m.link.calls).toEqual([]);
    expect(toastText(m)).toBeNull();
    expect(vi.mocked(console.error).mock.calls).toEqual([
      [expect.stringMatching(/^\[dispatch\] buy: /), qty],
    ]);
  });

  // KILLS: the sell arm without the quantity refusal; the log naming buy
  it.each([
    0,
    -1,
    1.5,
    Number.NaN,
    2 ** 32,
  ])('a sell of qty %s sends nothing, shows no shop line and logs once naming sell', async (qty) => {
    consoleErrorExpected = true;
    const m = await fresh();
    await m.cmd.dispatch({ kind: 'sell', itemId: 5, qty });
    expect(m.link.calls).toEqual([]);
    expect(toastText(m)).toBeNull();
    expect(vi.mocked(console.error).mock.calls).toEqual([
      [expect.stringMatching(/^\[dispatch\] sell: /), qty],
    ]);
  });

  // KILLS: a refusal over-broad enough to refuse a valid quantity
  it('a buy and a sell of qty 1 send their reducer arguments', async () => {
    const m = await fresh();
    await m.cmd.dispatch({ kind: 'buy', shopId: 3, itemId: 5, qty: 1 });
    await m.cmd.dispatch({ kind: 'sell', itemId: 5, qty: 1 });
    expect(m.link.calls).toEqual([
      ['buy', { shopId: 3, itemId: 5, qty: 1 }],
      ['sell', { itemId: 5, qty: 1 }],
    ]);
  });

  // --- 4. dispatch: the shop lines -------------------------------------------------------------

  // KILLS: the item line's qty, name or gold wrong; the price read from another shop's stock row
  it('an accepted buy with its stock and item rows loaded shows the item line', async () => {
    const m = await fresh();
    m.session.store.upsertShopItem({ shopItemId: 1n, shopId: 3, itemId: 5, buyPrice: 10n });
    m.session.store.upsertShopItem({ shopItemId: 2n, shopId: 4, itemId: 5, buyPrice: 99n });
    m.session.store.upsertItemDef(itemDef(5, 'Potion', 4n));
    await m.cmd.dispatch({ kind: 'buy', shopId: 3, itemId: 5, qty: 2 });
    expect(toastText(m)).toBe(buyItemLine(2, 'Potion', '20'));
  });

  // KILLS: the count arm swapped with the item arm
  it('an accepted buy with no rows loaded shows the count line', async () => {
    const m = await fresh();
    await m.cmd.dispatch({ kind: 'buy', shopId: 3, itemId: 5, qty: 2 });
    expect(toastText(m)).toBe(buyCountLine(2));
  });

  it('an accepted sell with its item row loaded shows the item line', async () => {
    const m = await fresh();
    m.session.store.upsertItemDef(itemDef(5, 'Potion', 4n));
    await m.cmd.dispatch({ kind: 'sell', itemId: 5, qty: 3 });
    expect(toastText(m)).toBe(sellItemLine(3, 'Potion', '12'));
  });

  it('an accepted sell with no item row loaded shows the count line', async () => {
    const m = await fresh();
    await m.cmd.dispatch({ kind: 'sell', itemId: 5, qty: 3 });
    expect(toastText(m)).toBe(sellCountLine(3));
  });

  // KILLS: the success line resolved at the settle instead of the send
  it('a sell`s line is resolved from the rows as they are at the send', async () => {
    const m = await fresh();
    m.session.store.upsertItemDef(itemDef(5, 'Potion', 4n));
    const answer = deferred();
    m.link.replies.set('sell', () => answer.promise);
    const done = m.cmd.dispatch({ kind: 'sell', itemId: 5, qty: 3 });
    m.session.store.removeItemDef(5);
    answer.resolve();
    await done;
    expect(toastText(m)).toBe(sellItemLine(3, 'Potion', '12'));
  });

  // KILLS: a rejection shown as the success line, or with another action's tag
  it.each<[string, Command]>([
    ['buy', { kind: 'buy', shopId: 3, itemId: 5, qty: 1 }],
    ['sell', { kind: 'sell', itemId: 5, qty: 1 }],
  ])('a rejected %s shows the server`s reason', async (where, command) => {
    const m = await fresh();
    m.link.replies.set(where, () => Promise.reject(senderError('not enough gold')));
    await m.cmd.dispatch(command);
    expect(toastText(m)).toBe(`${where}: not enough gold`);
  });

  // KILLS: the frozen gate dropped (the reducer called on a frozen link)
  it.each<[string, Command]>([
    ['buy', { kind: 'buy', shopId: 3, itemId: 5, qty: 1 }],
    ['sell', { kind: 'sell', itemId: 5, qty: 1 }],
  ])('a %s on a frozen link calls no reducer and shows the disconnected line', async (_where, command) => {
    const m = await fresh();
    m.link.frozen = true;
    await m.cmd.dispatch(command);
    expect(m.link.calls).toEqual([]);
    expect(toastText(m)).toBe(DISCONNECTED);
  });

  // --- 4. dispatch: rename ---------------------------------------------------------------------

  it('an accepted rename sends the name and shows the updated line', async () => {
    const m = await fresh();
    await m.cmd.dispatch({ kind: 'setProfileName', name: 'Ada' });
    expect(m.link.calls).toEqual([['setProfileName', { name: 'Ada' }]]);
    expect(toastText(m)).toBe(RENAMED);
  });

  // KILLS: a rejected rename shown as the success line, or with another tag
  it('a rejected rename shows the server`s reason', async () => {
    const m = await fresh();
    m.link.replies.set('setProfileName', () => Promise.reject(senderError('name taken')));
    await m.cmd.dispatch({ kind: 'setProfileName', name: 'Ada' });
    expect(toastText(m)).toBe('set-profile-name: name taken');
  });

  // --- 4. dispatch: care's outcome line --------------------------------------------------------

  // KILLS: the line ignored (the toast used with a line passed); the ok/error mark swapped
  it.each<[string, () => Promise<void>, string, 'ok' | 'error']>([
    ['accepted', () => Promise.resolve(), CARED, 'ok'],
    ['rejected', () => Promise.reject(senderError('on cooldown')), 'care: on cooldown', 'error'],
  ])('a %s care with an outcome line answers on the line and leaves the toast', async (_name, reply, message, mark) => {
    const m = await fresh();
    m.link.replies.set('care', reply);
    const line = vi.fn<OutcomeLine>(() => true);
    await m.cmd.dispatch({ kind: 'care', monsterId: 1n }, line);
    expect(line.mock.calls).toEqual([[message, mark]]);
    expect(toastText(m)).toBeNull();
  });

  // KILLS: the disconnected arm marked ok on the line
  it('a care on a frozen link with an outcome line marks the disconnected line an error and sends nothing', async () => {
    const m = await fresh();
    m.link.frozen = true;
    const line = vi.fn<OutcomeLine>(() => true);
    await m.cmd.dispatch({ kind: 'care', monsterId: 1n }, line);
    expect(m.link.calls).toEqual([]);
    expect(line.mock.calls).toEqual([[DISCONNECTED, 'error']]);
  });

  // KILLS: the toast fallback dropped when no line is passed
  it.each<[string, () => Promise<void>, string]>([
    ['accepted', () => Promise.resolve(), CARED],
    ['rejected', () => Promise.reject(senderError('on cooldown')), 'care: on cooldown'],
  ])('a %s care with no outcome line shows its line on the toast', async (_name, reply, message) => {
    const m = await fresh();
    m.link.replies.set('care', reply);
    await m.cmd.dispatch({ kind: 'care', monsterId: 1n });
    expect(toastText(m)).toBe(message);
  });

  // --- 4. dispatch: party full -----------------------------------------------------------------

  /** Every party slot but `free` holds one of ME's monsters; PEER's monster sits in `free`. */
  function seedParty(m: Loaded, free: number | null): void {
    for (let slot = 0; slot < m.config.PARTY_SIZE; slot++) {
      if (slot === free) m.session.store.upsertMonster(monster(BigInt(50 + slot), PEER, slot));
      else m.session.store.upsertMonster(monster(BigInt(slot + 1), ME, slot));
    }
    m.session.store.upsertMonster(monster(100n, ME, m.config.PARTY_SLOT_NONE));
  }

  // KILLS: the partyFull arm sending the box sentinel; the report not on the toast
  it('a move to the next free slot with every slot taken reports party full and sends nothing', async () => {
    consoleErrorExpected = true;
    const m = await fresh();
    seedParty(m, null);
    const done = m.cmd.dispatch({
      kind: 'setPartySlot',
      monsterId: 100n,
      slot: NEXT_FREE_PARTY_SLOT,
    });
    expect(await settlesAtOnce(done)).toBe(true);
    expect(m.link.calls).toEqual([]);
    expect(toastText(m)).toBe(PARTY_FULL);
    expect(vi.mocked(console.error).mock.calls).toEqual([['[status]', PARTY_FULL]]);
  });

  // KILLS: the request slot sent as is; another owner's monster counted as taking a slot
  it('a move to the next free slot with a free slot sends setPartySlot with that slot', async () => {
    const m = await fresh();
    seedParty(m, 1);
    await m.cmd.dispatch({ kind: 'setPartySlot', monsterId: 100n, slot: NEXT_FREE_PARTY_SLOT });
    expect(m.link.calls).toEqual([['setPartySlot', { monsterId: 100n, slot: 1 }]]);
    expect(toastText(m)).toBeNull();
  });

  // --- 4. dispatch: the conversation-ended line ------------------------------------------------

  /** ME's conversation row, and an advance whose answer the test settles. */
  function advancePending(m: Loaded): Deferred {
    m.session.store.upsertConversation(CONVERSATION);
    const answer = deferred();
    m.link.replies.set('advanceDialogue', () => answer.promise);
    return answer;
  }

  // KILLS: a reason mapped to another line; the dismiss not requested
  it.each<[string, string]>([
    ['walked too far away', WALKED_AWAY],
    ['no longer in same zone', LEFT_ZONE],
    ['npc not found', NPC_GONE],
    ['npc character not found', NPC_GONE],
  ])('an advance refused with "%s" shows its ended line and requests the dismiss', async (reason, line) => {
    const m = await fresh();
    const answer = advancePending(m);
    const done = m.cmd.dispatch({ kind: 'advanceDialogue', choiceIdx: 2 });
    expect(callsTo(m, 'advanceDialogue')).toEqual([{ choiceIdx: 2 }]);
    answer.reject(senderError(reason));
    await done;
    expect(toastText(m)).toBe(line);
    expect(callsTo(m, 'dismissDialogue')).toEqual([{}]);
    expect(m.screens.shopOpen.dismissPending).toBe(true);
  });

  // KILLS: the current row compared by identity instead of by its npc and node
  it('an equal copy of the conversation row, written while the advance is pending, still ends it', async () => {
    const m = await fresh();
    const answer = advancePending(m);
    const done = m.cmd.dispatch({ kind: 'advanceDialogue', choiceIdx: 0 });
    m.session.store.upsertConversation({ ...CONVERSATION });
    answer.reject(senderError('walked too far away'));
    await done;
    expect(toastText(m)).toBe(WALKED_AWAY);
    expect(callsTo(m, 'dismissDialogue')).toEqual([{}]);
  });

  // KILLS: the node, npc, current-row or sent-row check dropped
  it.each<[string, (m: Loaded) => void]>([
    [
      'its node changes',
      (m) => m.session.store.upsertConversation({ ...CONVERSATION, currentNodeId: 'farewell' }),
    ],
    [
      'its npc changes',
      (m) => m.session.store.upsertConversation({ ...CONVERSATION, npcEntityId: 21n }),
    ],
    ['it ends', (m) => m.session.store.removeConversation(ME)],
  ])('an ending refusal shows nothing and dismisses nothing when, before it, the conversation row %s', async (_name, change) => {
    const m = await fresh();
    const answer = advancePending(m);
    const done = m.cmd.dispatch({ kind: 'advanceDialogue', choiceIdx: 0 });
    change(m);
    answer.reject(senderError('walked too far away'));
    await done;
    expect(toastText(m)).toBeNull();
    expect(callsTo(m, 'dismissDialogue')).toEqual([]);
    expect(m.screens.shopOpen.dismissPending).toBe(false);
  });

  it('an ending refusal for an advance sent with no conversation row shows nothing, even once a row stands', async () => {
    const m = await fresh();
    const answer = deferred();
    m.link.replies.set('advanceDialogue', () => answer.promise);
    const done = m.cmd.dispatch({ kind: 'advanceDialogue', choiceIdx: 0 });
    m.session.store.upsertConversation(CONVERSATION);
    answer.reject(senderError('walked too far away'));
    await done;
    expect(toastText(m)).toBeNull();
    expect(callsTo(m, 'dismissDialogue')).toEqual([]);
  });

  // KILLS: every refusal ending the conversation (the reason check dropped)
  it('any other refusal keeps the guarded send`s report and dismisses nothing', async () => {
    consoleErrorExpected = true;
    const m = await fresh();
    const answer = advancePending(m);
    const done = m.cmd.dispatch({ kind: 'advanceDialogue', choiceIdx: 0 });
    answer.reject(senderError('battle in progress'));
    await done;
    expect(toastText(m)).toBe('advance: battle in progress');
    expect(vi.mocked(console.error).mock.calls).toEqual([
      ['[status]', 'advance: battle in progress'],
    ]);
    expect(callsTo(m, 'dismissDialogue')).toEqual([]);
  });

  // KILLS: the dismiss requested while one is already in flight (it would drop a picked shop)
  it('an ending refusal while a dismiss is in flight keeps the picked shop and sends no second dismiss', async () => {
    const m = await fresh();
    const answer = advancePending(m);
    m.link.replies.set('dismissDialogue', () => new Promise<void>(() => {}));
    await m.cmd.dispatch({ kind: 'pickShop', shopId: 4 });
    expect(m.screens.shopOpen, 'precondition: the shop is picked').toEqual({
      dismissPending: true,
      pendingShopId: 4,
    });
    const done = m.cmd.dispatch({ kind: 'advanceDialogue', choiceIdx: 0 });
    answer.reject(senderError('walked too far away'));
    await done;
    expect(toastText(m)).toBe(WALKED_AWAY);
    expect(callsTo(m, 'dismissDialogue')).toEqual([{}]);
    expect(m.screens.shopOpen).toEqual({ dismissPending: true, pendingShopId: 4 });
  });

  // --- 4. dispatch: the synchronous arms -------------------------------------------------------

  // KILLS: a synchronous arm handing back a pending promise, or sending a reducer call
  it('pop settles at once, sends nothing and closes the top frame', async () => {
    const m = await fresh();
    const hides: FrameId[] = [];
    openPlayer(m, 'helpView', hides);
    const done = m.cmd.dispatch({ kind: 'pop' });
    expect(await settlesAtOnce(done)).toBe(true);
    expect(m.link.calls).toEqual([]);
    expect(hides).toEqual(['helpView']);
    expect(m.frames.contextStack).toEqual([{ kind: 'world' }]);
  });

  it.each<[string, Command]>([
    ['openTradeEditor', { kind: 'openTradeEditor', sessionId: 5n }],
    ['claimSignIn', { kind: 'claimSignIn' }],
  ])('%s settles at once and sends nothing', async (_name, command) => {
    const m = await fresh();
    const done = m.cmd.dispatch(command);
    expect(await settlesAtOnce(done)).toBe(true);
    expect(m.link.calls).toEqual([]);
  });

  // KILLS: the dismiss arms handing back the pending dismiss send
  it.each<[string, Command]>([
    ['dismissDialogue', { kind: 'dismissDialogue' }],
    ['pickShop', { kind: 'pickShop', shopId: 4 }],
  ])('%s settles at once while its dismiss send is still pending', async (_name, command) => {
    const m = await fresh();
    m.link.replies.set('dismissDialogue', () => new Promise<void>(() => {}));
    const done = m.cmd.dispatch(command);
    expect(await settlesAtOnce(done)).toBe(true);
    expect(m.link.calls).toEqual([['dismissDialogue', {}]]);
  });

  // --- 4. dispatch: the answered requests ------------------------------------------------------

  // KILLS: markAnswered dropped or keyed wrong; releaseAnswered not handed to the reject path
  it.each<['acceptChallenge' | 'declineChallenge']>([
    ['acceptChallenge'],
    ['declineChallenge'],
  ])('%s leaves the challenge out of the waiting requests while in flight, and a rejection puts it back', async (kind) => {
    consoleErrorExpected = true;
    const m = await fresh();
    m.session.store.upsertChallenge(incomingChallenge(9n));
    m.session.store.reconcileTradeSessionsFromView([incomingSession(6n)]);
    expect(pendingKeys(m), 'precondition: both wait').toEqual(['challenge-9', 'session-6']);
    const answer = deferred();
    m.link.replies.set(kind, () => answer.promise);
    const done = m.cmd.dispatch({ kind, challengeId: 9n });
    expect(pendingKeys(m)).toEqual(['session-6']);
    answer.reject(senderError('expired'));
    await done;
    expect(pendingKeys(m)).toEqual(['challenge-9', 'session-6']);
  });

  it('an accepted challenge answer keeps the challenge out of the waiting requests', async () => {
    const m = await fresh();
    m.session.store.upsertMonster(monster(1n, ME, 0));
    m.session.store.upsertChallenge(incomingChallenge(9n));
    await m.cmd.dispatch({ kind: 'acceptChallenge', challengeId: 9n });
    expect(m.link.calls).toEqual([['acceptChallenge', { challengeId: 9n, partyIds: [1n] }]]);
    expect(pendingKeys(m)).toEqual([]);
  });

  // KILLS: the session key not marked, or not released on a rejected cancel
  it('a trade-session cancel leaves the request out while in flight, and a rejection puts it back', async () => {
    consoleErrorExpected = true;
    const m = await fresh();
    m.session.store.reconcileTradeSessionsFromView([incomingSession(5n), incomingSession(6n)]);
    expect(pendingKeys(m), 'precondition: both wait').toEqual(['session-5', 'session-6']);
    const answer = deferred();
    m.link.replies.set('cancelTradeSession', () => answer.promise);
    const done = m.cmd.dispatch({ kind: 'cancelTradeSession', sessionId: 5n });
    expect(callsTo(m, 'cancelTradeSession')).toEqual([{ sessionId: 5n }]);
    expect(pendingKeys(m)).toEqual(['session-6']);
    answer.reject(senderError('gone'));
    await done;
    expect(pendingKeys(m)).toEqual(['session-5', 'session-6']);
  });

  // --- 5. applyStack and each frame's close ----------------------------------------------------

  // KILLS: the dropped frames closed bottom first; the closing sync dropped
  it('applyStack to the base closes every dropped frame top first, then syncs the stack', async () => {
    const m = await fresh();
    const hides: FrameId[] = [];
    openPlayer(m, 'boxView', hides);
    openPlayer(m, 'questLogView', hides);
    openPlayer(m, 'helpView', hides);
    const prev = m.frames.contextStack;
    expect(prev, 'precondition: three frames over the world').toHaveLength(4);
    m.cmd.applyStack(prev, [prev[0]]);
    expect(hides).toEqual(['helpView', 'questLogView', 'boxView']);
    expect(m.frames.contextStack).toEqual([{ kind: 'world' }]);
  });

  // KILLS: a frame the next stack keeps closed too
  it('applyStack closes only the frames the next stack drops', async () => {
    const m = await fresh();
    const hides: FrameId[] = [];
    openPlayer(m, 'boxView', hides);
    openPlayer(m, 'helpView', hides);
    const prev = m.frames.contextStack;
    const [base, box] = prev;
    if (box === undefined) throw new Error('fixture: the box frame is on the stack');
    m.cmd.applyStack(prev, [base, box]);
    expect(hides).toEqual(['helpView']);
    expect(m.frames.contextStack).toEqual([{ kind: 'world' }, { kind: 'screen', id: 'boxView' }]);
  });

  // KILLS: a text-entry frame's close hiding its owner
  it('a dropped text-entry frame leaves its owner frame shown and on the stack', async () => {
    const m = await fresh();
    const hides: FrameId[] = [];
    openPlayer(m, 'helpView', hides);
    const shown = m.frames.contextStack;
    // No player open pushes a text entry, so the frame above Help is written into `prev` by hand.
    const prev: Stack = [...shown, { kind: 'textEntry', owner: 'helpView' }];
    m.cmd.applyStack(prev, shown);
    expect(hides).toEqual([]);
    expect(m.frames.contextStack).toEqual([{ kind: 'world' }, { kind: 'screen', id: 'helpView' }]);
  });

  // KILLS: the dialogue frame hidden (or left alone) instead of ended through the dismiss
  it('a dropped dialogue frame is ended through the dismiss, never hidden, and stays while it shows', async () => {
    const m = await fresh();
    const dialogue = { visible: true, hide: vi.fn(() => undefined) };
    m.views.mountViews({ dialogueView: dialogue as unknown as ViewHandles['dialogueView'] });
    m.frames.syncStack();
    const prev = m.frames.contextStack;
    expect(prev, 'precondition: the dialogue is on the stack').toEqual([
      { kind: 'world' },
      { kind: 'screen', id: 'dialogueView' },
    ]);
    m.cmd.applyStack(prev, [prev[0]]);
    expect(m.link.calls).toEqual([['dismissDialogue', {}]]);
    expect(m.screens.shopOpen.dismissPending).toBe(true);
    expect(dialogue.hide).not.toHaveBeenCalled();
    expect(m.frames.contextStack).toEqual(prev);
  });

  // KILLS: the battle frame hidden through hideFrame instead of continuing its outcome
  it('a dropped battle frame continues its outcome: the battle is latched and the results hide', async () => {
    const m = await fresh();
    const mount = document.createElement('div');
    document.body.append(mount);
    m.bf.mountBattleFrame(mount);
    m.session.store.upsertMonster(monster(7n, ME, 0));
    m.session.store.upsertBattle(anchor(31n, 'Ongoing'));
    m.session.store.reconcileTacticalBattlesFromView([tactical(31n, 'Deploying')]);
    m.bf.refreshBattle();
    m.session.store.upsertBattle(anchor(31n, 'SideAWins'));
    m.session.store.reconcileTacticalBattlesFromView([tactical(31n, 'Finished')]);
    m.bf.refreshBattle();
    m.frames.syncStack();
    const prev = m.frames.contextStack;
    expect(m.bf.resultsPanel?.visible, 'precondition: the results panel shows').toBe(true);
    expect(prev, 'precondition: the outcome frame is over the world').toEqual([
      { kind: 'world' },
      { kind: 'screen', id: 'battleView' },
    ]);
    expect(m.bf.dismissedBattleId, 'precondition: the battle is not latched').not.toBe(31n);
    m.cmd.applyStack(prev, [prev[0]]);
    expect(m.bf.dismissedBattleId).toBe(31n);
    expect(m.bf.resultsPanel?.visible).toBe(false);
    expect(m.frames.contextStack).toEqual([{ kind: 'world' }]);
  });

  // --- 6. dispatch: the remaining arms ---------------------------------------------------------

  // KILLS: the care slot released only on a fulfilled care (`.then` for `.finally`)
  it('a care whose outcome line throws still releases its slot', async () => {
    const m = await fresh();
    const line = vi.fn<OutcomeLine>(() => {
      throw new Error('line broke');
    });
    await expect(m.cmd.dispatch({ kind: 'care', monsterId: 1n }, line)).rejects.toThrow(
      'line broke',
    );
    await m.cmd.dispatch({ kind: 'care', monsterId: 1n });
    expect(callsTo(m, 'care')).toEqual([{ monsterId: 1n }, { monsterId: 1n }]);
  });

  // KILLS: the frozen-link care routed on a hint kind (the world hint line, not the toast)
  it('a care on a frozen link with no outcome line shows the disconnected line on the toast, not the world hint', async () => {
    const m = await fresh();
    const status = mountStatus(m);
    m.link.frozen = true;
    await m.cmd.dispatch({ kind: 'care', monsterId: 1n });
    expect(m.link.calls).toEqual([]);
    expect(toastText(m)).toBe(DISCONNECTED);
    expect(status.textContent).toBe('');
    expect(m.feedback.worldHints).toEqual([]);
  });

  // KILLS: the already-acting route dropped, or routed on a hint kind
  it('a cancelQueue the server answers AlreadyActing shows the too-late line on the toast and reports nothing', async () => {
    const m = await fresh();
    const status = mountStatus(m);
    m.link.replies.set('cancelQueue', () =>
      Promise.reject(senderError('cancel_queue: AlreadyActing')),
    );
    await m.cmd.dispatch({ kind: 'cancelQueue', battleId: 71n, unitId: 61 });
    expect(callsTo(m, 'cancelQueue')).toEqual([{ battleId: 71n, unitId: 61 }]);
    expect(toastText(m)).toBe(TOO_LATE);
    expect(status.textContent).toBe('');
    expect(m.feedback.errorRing.snapshot()).toEqual([]);
  });

  // KILLS: every cancelQueue refusal read as the cancel race
  it('any other cancelQueue refusal keeps the guarded send`s report', async () => {
    consoleErrorExpected = true;
    const m = await fresh();
    m.link.replies.set('cancelQueue', () => Promise.reject(senderError('not your turn')));
    await m.cmd.dispatch({ kind: 'cancelQueue', battleId: 71n, unitId: 61 });
    expect(toastText(m)).toBe('cancel-queue: not your turn');
    expect(vi.mocked(console.error).mock.calls).toEqual([
      ['[status]', 'cancel-queue: not your turn'],
    ]);
  });

  // KILLS: openMenu asking How to Play's verdict (How to Play never blocks itself)
  it('openMenu opens nothing while How to Play shows', async () => {
    const m = await fresh();
    const v = mountFakes(m);
    m.screens.openHelp();
    expect(v.help.visible, 'precondition: How to Play shows').toBe(true);
    await m.cmd.dispatch({ kind: 'openMenu' });
    expect(v.menu.show).not.toHaveBeenCalled();
    expect(m.frames.upperIds()).toEqual(['helpView']);
  });

  it('openMenu at the bare world opens the menu', async () => {
    const m = await fresh();
    const v = mountFakes(m);
    await m.cmd.dispatch({ kind: 'openMenu' });
    expect(v.menu.show).toHaveBeenCalledTimes(1);
    expect(m.frames.upperIds()).toEqual(['menuView']);
  });

  // KILLS: toggleHelp refusing over the menu (the menu left in the visible set it is judged on)
  it('toggleHelp opens How to Play over the menu', async () => {
    const m = await fresh();
    const v = mountFakes(m);
    await m.cmd.dispatch({ kind: 'openMenu' });
    expect(v.menu.visible, 'precondition: the menu shows').toBe(true);
    await m.cmd.dispatch({ kind: 'toggleHelp' });
    expect(v.help.visible).toBe(true);
    expect(m.frames.upperIds()).toEqual(['menuView', 'helpView']);
  });

  // KILLS: toggleHelp ignoring its verdict
  it('toggleHelp opens nothing over a frame that guards the screen', async () => {
    const m = await fresh();
    const v = mountFakes(m);
    openPlayer(m, 'questLogView', []);
    await m.cmd.dispatch({ kind: 'toggleHelp' });
    expect(v.help.show).not.toHaveBeenCalled();
    expect(m.frames.upperIds()).toEqual(['questLogView']);
  });

  // KILLS: How to Play closed through its view's hide with no stack sync
  it('toggleHelp with How to Play shown closes it through the stack move, and the stack is synced', async () => {
    const m = await fresh();
    const v = mountFakes(m);
    m.screens.openHelp();
    expect(m.frames.upperIds(), 'precondition: How to Play is on the stack').toEqual(['helpView']);
    await m.cmd.dispatch({ kind: 'toggleHelp' });
    expect(v.help.hide).toHaveBeenCalledTimes(1);
    expect(m.frames.contextStack).toEqual([{ kind: 'world' }]);
  });

  // KILLS: empty deploy picks sent
  it('deployUnits with no picks settles at once and sends nothing', async () => {
    const m = await fresh();
    const done = m.cmd.dispatch({ kind: 'deployUnits', battleId: 51n, picks: [] });
    expect(await settlesAtOnce(done)).toBe(true);
    expect(m.link.calls).toEqual([]);
  });

  it('deployUnits with picks sends the battle and its picks', async () => {
    const m = await fresh();
    const picks = [
      { monsterId: 7n, slot: 0 },
      { monsterId: 8n, slot: 1 },
    ];
    await m.cmd.dispatch({ kind: 'deployUnits', battleId: 51n, picks });
    expect(m.link.calls).toEqual([['deployUnits', { battleId: 51n, picks }]]);
  });

  // KILLS: the unit released on an accepted submit
  it('an accepted submitQueue sends the plan and keeps the unit`s in-flight key', async () => {
    const m = await fresh();
    showTacticalShell(m);
    const shell = m.bf.tacticsBattle;
    if (shell === undefined) throw new Error('fixture: the tactical shell is built');
    const release = vi.spyOn(shell, 'release').mockImplementation(() => undefined);
    await m.cmd.dispatch({ kind: 'submitQueue', battleId: 71n, unitId: 61, entries: [] });
    expect(callsTo(m, 'submitQueue')).toEqual([{ battleId: 71n, unitId: 61, entries: [] }]);
    expect(release).not.toHaveBeenCalled();
  });

  // KILLS: a refused submit not releasing the unit
  it('a refused submitQueue releases the unit and reports the refusal', async () => {
    consoleErrorExpected = true;
    const m = await fresh();
    showTacticalShell(m);
    const shell = m.bf.tacticsBattle;
    if (shell === undefined) throw new Error('fixture: the tactical shell is built');
    const release = vi.spyOn(shell, 'release').mockImplementation(() => undefined);
    m.link.replies.set('submitQueue', () => Promise.reject(senderError('stale turn')));
    await m.cmd.dispatch({ kind: 'submitQueue', battleId: 71n, unitId: 61, entries: [] });
    expect(release.mock.calls).toEqual([[61]]);
    expect(toastText(m)).toBe('submit-queue: stale turn');
  });

  // KILLS: the release's throw left to reject the send (no try), or swallowed unreported
  it('a release that throws is reported as a paint error, and the refused send still resolves', async () => {
    consoleErrorExpected = true;
    const m = await fresh();
    showTacticalShell(m);
    const shell = m.bf.tacticsBattle;
    if (shell === undefined) throw new Error('fixture: the tactical shell is built');
    const thrown = new Error('repaint broke');
    vi.spyOn(shell, 'release').mockImplementation(() => {
      throw thrown;
    });
    m.link.replies.set('submitQueue', () => Promise.reject(senderError('stale turn')));
    await expect(
      m.cmd.dispatch({ kind: 'submitQueue', battleId: 71n, unitId: 61, entries: [] }),
    ).resolves.toBeUndefined();
    expect(vi.mocked(console.error).mock.calls).toContainEqual(['[screen] paint error', thrown]);
    expect(m.feedback.errorRing.snapshot().map((r) => r.message)).toContain(
      'screen paint: repaint broke',
    );
  });

  // KILLS: the send not noted as a pending open; the pending open kept after the refusal; the
  // session looked up for another partner
  it('a refused openTradeSession drops its pending open and opens the session the other player won', async () => {
    consoleErrorExpected = true;
    const m = await fresh();
    const v = mountFakes(m);
    const ctx = await import('./screenContext');
    const answer = deferred();
    m.link.replies.set('openTradeSession', () => answer.promise);
    const done = m.cmd.dispatch({ kind: 'openTradeSession', partnerIdentity: PEER });
    expect(m.screens.pendingTradeOpen?.partner).toBe(PEER);
    const sent = callsTo(m, 'openTradeSession') as { partner: { toHexString(): string } }[];
    expect(sent.map((a) => a.partner.toHexString())).toEqual([PEER]);
    m.session.store.reconcileTradeSessionsFromView([
      { ...incomingSession(3n), opener: OTHER },
      { ...incomingSession(4n), partner: OTHER },
      incomingSession(5n),
    ]);
    answer.reject(senderError('session exists'));
    await done;
    expect(m.screens.pendingTradeOpen).toBeNull();
    expect(ctx.boundTradeSessionId).toBe(5n);
    expect(v.editor.visible).toBe(true);
    expect(m.frames.upperIds()).toEqual(['tradeSessionView']);
  });

  // KILLS: the worldIsBare check dropped (the editor opened over the menu, which never blocks it)
  it('a refused openTradeSession opens no editor while the menu is up', async () => {
    consoleErrorExpected = true;
    const m = await fresh();
    const v = mountFakes(m);
    await m.cmd.dispatch({ kind: 'openMenu' });
    expect(m.frames.upperIds(), 'precondition: the menu is up').toEqual(['menuView']);
    m.session.store.reconcileTradeSessionsFromView([incomingSession(5n)]);
    m.link.replies.set('openTradeSession', () => Promise.reject(senderError('session exists')));
    await m.cmd.dispatch({ kind: 'openTradeSession', partnerIdentity: PEER });
    expect(v.editor.show).not.toHaveBeenCalled();
    expect(m.frames.upperIds()).toEqual(['menuView']);
  });

  // KILLS: an item line's qty replaced; the monster ids or the currency dropped
  it('setTradeOffer sends the whole side: monster ids, each item line with its qty, and the currency', async () => {
    const m = await fresh();
    await m.cmd.dispatch({
      kind: 'setTradeOffer',
      sessionId: 5n,
      monsterIds: [1n, 2n],
      items: [
        { itemId: 3, qty: 4 },
        { itemId: 6, qty: 7 },
      ],
      currency: 50n,
    });
    expect(m.link.calls).toEqual([
      [
        'setTradeOffer',
        {
          sessionId: 5n,
          monsterIds: [1n, 2n],
          items: [
            { itemId: 3, qty: 4 },
            { itemId: 6, qty: 7 },
          ],
          currency: 50n,
        },
      ],
    ]);
  });

  // KILLS: cancelChallenge marking the request answered
  it('cancelChallenge sends the cancel and leaves the request waiting', async () => {
    const m = await fresh();
    m.session.store.upsertChallenge(incomingChallenge(9n));
    m.link.replies.set('cancelChallenge', () => new Promise<void>(() => {}));
    void m.cmd.dispatch({ kind: 'cancelChallenge', challengeId: 9n });
    expect(m.link.calls).toEqual([['cancelChallenge', { challengeId: 9n }]]);
    expect(pendingKeys(m)).toEqual(['challenge-9']);
    expect(m.notices.answeredRequests.has('challenge-9')).toBe(false);
  });

  // --- unbindWorldAccount ----------------------------------------------------------------------

  /** The world holds this player and the control's confirmation is up. */
  async function armUnbind(): Promise<void> {
    const account = await import('./account');
    account.noteWorldLink(true);
    account.applyPrivacy({ kind: 'unbind-requested' });
  }

  it('unbindWorldAccount sends nothing before its confirmation is armed, and one call after rb-195.3', async () => {
    const m = await fresh();
    await m.cmd.dispatch({ kind: 'unbindWorldAccount' });
    expect(m.link.calls, 'not armed').toEqual([]);
    await armUnbind();
    const done = m.cmd.dispatch({ kind: 'unbindWorldAccount' });
    void m.cmd.dispatch({ kind: 'unbindWorldAccount' });
    expect(await settlesAtOnce(done)).toBe(true);
    expect(m.link.calls).toEqual([['unbindWorldAccount', undefined]]);
  });

  it('unbindWorldAccount on a frozen link sends nothing and stays armed rb-195.3', async () => {
    const m = await fresh();
    await armUnbind();
    m.link.frozen = true;
    await m.cmd.dispatch({ kind: 'unbindWorldAccount' });
    expect(m.link.calls).toEqual([]);
    m.link.frozen = false;
    await m.cmd.dispatch({ kind: 'unbindWorldAccount' });
    expect(m.link.calls, 'the same confirmation on a live link').toEqual([
      ['unbindWorldAccount', undefined],
    ]);
  });
});
