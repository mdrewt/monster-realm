// @vitest-environment happy-dom
// shell/screens — the screens: the pending face-to-face trade open and its owner functions, the
// trade-session listener, the quest-completion acknowledgement and its reset, the trade editor's
// open and the Social frame's panels, reached through the module. Each test imports it afresh
// (vi.resetModules + dynamic imports) with every shell module it reads in the same registry, so the
// store, the identity, the connection, the views, the frame stack, the bindings, the notice sets,
// the held keys and the toast are the instances the module reads. Fakes enter only through
// `mountViews` (recording views), `mountFeedback` (a toast root that records each paint),
// `adoptConnection` (a link whose frozen flag the test sets) and the command and hint ports; spies
// sit on globals (the performance clock, `console.error`) and, in the inertness test, on the fresh
// store's `onBatchApplied`; that test also wraps `addEventListener` on `window` and `document` and
// undoes the wrappers afterwards. The locale tests switch the fresh registry's resolver.
import { afterEach, beforeEach, describe, expect, expectTypeOf, it, type Mock, vi } from 'vitest';
import type { StoreItemRow, StorePlayerQuest, StoreTradeSession } from '../net/store';
import type { SinkKind } from '../ui/feedbackPolicy';
import type { SocialTab } from '../ui/screens/types';
import { buildShopViewModel, buildShopViewModelForShop } from '../ui/shopModel';
import type { ShopOpenEvent, ShopOpenState } from '../ui/shopOpenModel';
import type { ViewHandles } from './views';

type ScreensModule = typeof import('./screens');
type SessionModule = typeof import('./session');
type ConnLink = Parameters<SessionModule['adoptConnection']>[0];

const EXPORTS = [
  'acknowledgeQuest',
  'closeTradeEditor',
  'dropPendingTradeOpen',
  'followTradeSessions',
  'notePendingTradeOpen',
  'openControls',
  'openHelp',
  'openQuestLog',
  'openSocial',
  'openTradeEditor',
  'paintDialogue',
  'paintEvolutionNotice',
  'pendingTradeOpen',
  'refreshBox',
  'refreshChallenges',
  'refreshHeal',
  'refreshLeaderboard',
  'refreshQuestLog',
  'refreshRaising',
  'refreshShop',
  'resetQuestAck',
  'resetTradeSessionState',
  'shopOpen',
  'stepShopOpen',
  'toastControls',
  'tradeOpenExpired',
];

const ME = 'a1'.repeat(32);
const PEER = 'b2'.repeat(32);
const OTHER = 'c3'.repeat(32);

/** The frame clock the stubbed performance clock answers. */
const clock = { now: 1_000 };

// --- recording views ---------------------------------------------------------------------------

interface FakeEditor {
  visible: boolean;
  readonly show: Mock<() => void>;
  readonly hide: Mock<() => void>;
  readonly paint: Mock<(...args: unknown[]) => void>;
}
interface FakeHelp {
  visible: boolean;
  readonly render: Mock<(vm: unknown) => void>;
  readonly show: Mock<() => void>;
  readonly hide: Mock<() => void>;
  readonly paint: Mock<(...args: unknown[]) => void>;
}
interface FakePanel {
  visible: boolean;
  readonly show: Mock<() => void>;
  readonly hide: Mock<() => void>;
  readonly hostChrome: Mock<(el: HTMLElement) => void>;
  readonly render: Mock<(vm: unknown) => void>;
  readonly refresh: Mock<(vm: unknown, forceVisible?: boolean) => void>;
  readonly paintSocial: Mock<(...args: unknown[]) => void>;
  readonly paintCursor: Mock<(...args: unknown[]) => void>;
}
interface Fakes {
  readonly editor: FakeEditor;
  readonly help: FakeHelp;
  readonly trade: FakePanel;
  readonly pvp: FakePanel;
  readonly board: FakePanel;
  readonly shop: { visible: boolean; readonly render: Mock<(vm: unknown) => void> };
}

/** The trade session editor; with `shows` false its `show` leaves it hidden. */
function makeEditor(shows: boolean): FakeEditor {
  const editor: FakeEditor = {
    visible: false,
    show: vi.fn((): void => {
      if (shows) editor.visible = true;
    }),
    hide: vi.fn((): void => {
      editor.visible = false;
    }),
    paint: vi.fn(),
  };
  return editor;
}

function makeHelp(): FakeHelp {
  const help: FakeHelp = {
    visible: false,
    render: vi.fn(),
    show: vi.fn((): void => {
      help.visible = true;
    }),
    hide: vi.fn((): void => {
      help.visible = false;
    }),
    paint: vi.fn(),
  };
  return help;
}

/** A Social panel: `show` shows it, `refresh(vm, true)` shows it as the PvP view does. */
function makePanel(): FakePanel {
  const panel: FakePanel = {
    visible: false,
    show: vi.fn((): void => {
      panel.visible = true;
    }),
    hide: vi.fn((): void => {
      panel.visible = false;
    }),
    hostChrome: vi.fn(),
    render: vi.fn(),
    refresh: vi.fn((_vm: unknown, forceVisible?: boolean): void => {
      panel.visible = forceVisible === true;
    }),
    paintSocial: vi.fn(),
    paintCursor: vi.fn(),
  };
  return panel;
}

// --- the fresh registry ------------------------------------------------------------------------

interface Loaded {
  readonly s: ScreensModule;
  readonly session: SessionModule;
  readonly views: typeof import('./views');
  readonly frames: typeof import('./frames');
  readonly ctx: typeof import('./screenContext');
  readonly notices: typeof import('./notices');
  readonly feedback: typeof import('./feedback');
  readonly input: typeof import('./inputState');
  readonly i18n: typeof import('../ui/i18n/resolver');
  readonly shopOpenModel: typeof import('../ui/shopOpenModel');
  readonly fakes: Fakes;
  /** Every command the installed command port was asked to run, oldest first. */
  readonly dispatched: unknown[];
  /** Every text the toast root was painted with, oldest first ('' is the toast hiding). */
  readonly toasts: string[];
  /** The adopted link's frozen flag. */
  readonly link: { frozen: boolean };
}

async function fresh(opts: { readonly editorShows?: boolean } = {}): Promise<Loaded> {
  vi.resetModules();
  await import('../../../client-wasm/pkg/client_wasm.js');
  const session = await import('./session');
  const views = await import('./views');
  const frames = await import('./frames');
  const ctx = await import('./screenContext');
  const notices = await import('./notices');
  const feedback = await import('./feedback');
  const commandPort = await import('./commandPort');
  const input = await import('./inputState');
  const i18n = await import('../ui/i18n/resolver');
  const shopOpenModel = await import('../ui/shopOpenModel');
  const s = await import('./screens');
  feedback.installHintHost({
    menuOnTop: () => frames.menuPlace() === 'top',
    repaintMenu: () => {},
  });
  const dispatched: unknown[] = [];
  commandPort.installCommandPort({
    dispatch: (command) => {
      dispatched.push(command);
      return Promise.resolve();
    },
    applyStack: () => {},
  });
  const fakes: Fakes = {
    editor: makeEditor(opts.editorShows ?? true),
    help: makeHelp(),
    trade: makePanel(),
    pvp: makePanel(),
    board: makePanel(),
    shop: { visible: false, render: vi.fn() },
  };
  views.mountViews({
    shopView: fakes.shop as unknown as ViewHandles['shopView'],
    tradeSessionView: fakes.editor as unknown as ViewHandles['tradeSessionView'],
    helpView: fakes.help as unknown as ViewHandles['helpView'],
    tradeView: fakes.trade as unknown as ViewHandles['tradeView'],
    pvpView: fakes.pvp as unknown as ViewHandles['pvpView'],
    leaderboardView: fakes.board as unknown as ViewHandles['leaderboardView'],
  });
  const toasts: string[] = [];
  const root = document.createElement('div');
  Object.defineProperty(root, 'textContent', {
    configurable: true,
    get: () => '',
    set: (text: string) => {
      toasts.push(text);
    },
  });
  feedback.mountFeedback({ toastChrome: { root } });
  const link = { frozen: false };
  session.adoptConnection({
    linkFrozen: () => link.frozen,
    live: () => ({ reducers: {} }),
    sessionState: () => 'hidden',
  } as unknown as ConnLink);
  session.adoptIdentity(ME);
  return {
    s,
    session,
    views,
    frames,
    ctx,
    notices,
    feedback,
    input,
    i18n,
    shopOpenModel,
    fakes,
    dispatched,
    toasts,
    link,
  };
}

// --- fixtures ----------------------------------------------------------------------------------

const EMPTY_OFFER = { monsterIds: [], items: [], currency: 0n, cards: [] };

function tradeSession(sessionId: bigint, opener: string, partner: string): StoreTradeSession {
  return {
    sessionId,
    opener,
    partner,
    openerOffer: EMPTY_OFFER,
    partnerOffer: EMPTY_OFFER,
    openerConfirmed: false,
    partnerConfirmed: false,
    revision: 1n,
    createdAtMs: 100n,
  };
}

function itemDef(id: number, name: string): StoreItemRow {
  return {
    id,
    name,
    description: '',
    recruitBonus: 0,
    trainStat: null,
    trainAmount: 0,
    sellPrice: 1n,
    cureStatus: null,
  };
}

function quest(pqId: bigint, ownerIdentity: string, questId: string): StorePlayerQuest {
  return { pqId, ownerIdentity, questId, stepIndex: 0 };
}

const byBigint = (a: bigint, b: bigint): number => (a < b ? -1 : a > b ? 1 : 0);
const openedIds = (m: Loaded): bigint[] => [...m.notices.noticeInput().opened].sort(byBigint);
const shownToasts = (m: Loaded): string[] => m.toasts.filter((text) => text !== '');
const topFrame = (m: Loaded): unknown => m.frames.contextStack[m.frames.contextStack.length - 1];
const closedLine = (m: Loaded): string => m.i18n.t('tradeSession.notice.closed');

/** The player's sessions as one store write, then the trade-session listener's run. */
function sessionsBatch(m: Loaded, rows: readonly StoreTradeSession[]): void {
  m.session.store.reconcileTradeSessionsFromView(rows);
  m.s.followTradeSessions();
}

/** Set by a test that expects a console.error; every other test must log none. */
let consoleErrorExpected = false;

/** Let every zero-delay timer queued so far run. */
const macrotask = (): Promise<void> =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });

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
    document.body.replaceChildren();
  }
});

describe('shell/screens: the screens, reached through the module', () => {
  // --- roster, types, inertness, fresh state ---------------------------------------------------

  it('exports exactly the twenty-six contracted names, with the contracted types', async () => {
    expectTypeOf<ScreensModule['shopOpen']>().toEqualTypeOf<ShopOpenState>();
    expectTypeOf<ScreensModule['pendingTradeOpen']>().toEqualTypeOf<{
      readonly partner: string;
      readonly atMs: number;
    } | null>();
    expectTypeOf<ScreensModule['resetTradeSessionState']>().toEqualTypeOf<() => void>();
    expectTypeOf<ScreensModule['openQuestLog']>().toEqualTypeOf<() => void>();
    expectTypeOf<ScreensModule['openSocial']>().toEqualTypeOf<(tab: SocialTab | null) => void>();
    expectTypeOf<ScreensModule['openTradeEditor']>().toEqualTypeOf<(sessionId: bigint) => void>();
    expectTypeOf<ScreensModule['closeTradeEditor']>().toEqualTypeOf<() => void>();
    expectTypeOf<ScreensModule['openHelp']>().toEqualTypeOf<() => void>();
    expectTypeOf<ScreensModule['openControls']>().toEqualTypeOf<() => void>();
    expectTypeOf<ScreensModule['tradeOpenExpired']>().toEqualTypeOf<
      (pending: { readonly atMs: number }) => boolean
    >();
    expectTypeOf<ScreensModule['toastControls']>().toEqualTypeOf<
      (kind: SinkKind, text: string, saved?: boolean) => void
    >();
    expectTypeOf<ScreensModule['refreshBox']>().toEqualTypeOf<() => void>();
    expectTypeOf<ScreensModule['refreshRaising']>().toEqualTypeOf<() => void>();
    expectTypeOf<ScreensModule['stepShopOpen']>().toEqualTypeOf<(event: ShopOpenEvent) => void>();
    expectTypeOf<ScreensModule['paintDialogue']>().toEqualTypeOf<() => void>();
    expectTypeOf<ScreensModule['refreshQuestLog']>().toEqualTypeOf<() => void>();
    expectTypeOf<ScreensModule['acknowledgeQuest']>().toEqualTypeOf<() => void>();
    expectTypeOf<ScreensModule['refreshHeal']>().toEqualTypeOf<() => void>();
    expectTypeOf<ScreensModule['refreshShop']>().toEqualTypeOf<() => void>();
    expectTypeOf<ScreensModule['followTradeSessions']>().toEqualTypeOf<() => void>();
    expectTypeOf<ScreensModule['refreshChallenges']>().toEqualTypeOf<() => void>();
    expectTypeOf<ScreensModule['refreshLeaderboard']>().toEqualTypeOf<() => void>();
    expectTypeOf<ScreensModule['paintEvolutionNotice']>().toEqualTypeOf<() => void>();
    expectTypeOf<ScreensModule['notePendingTradeOpen']>().toEqualTypeOf<
      (partner: string) => void
    >();
    expectTypeOf<ScreensModule['dropPendingTradeOpen']>().toEqualTypeOf<
      (partner: string) => void
    >();
    expectTypeOf<ScreensModule['resetQuestAck']>().toEqualTypeOf<() => void>();
    const m = await fresh();
    expect(Object.keys(m.s).sort()).toEqual(EXPORTS);
  });

  it('importing the module registers no store, window or document listener and writes nothing to the document', async () => {
    vi.resetModules();
    // Every module it may import loads first, so the import below evaluates the module's own scope.
    await import('../../../client-wasm/pkg/client_wasm.js');
    const session = await import('./session');
    await import('./config');
    await import('./feedback');
    await import('./views');
    await import('./inputState');
    await import('./screenContext');
    await import('./battleFrame');
    await import('./commandPort');
    await import('./frames');
    await import('./notices');
    await import('../ui/boxModel');
    await import('../ui/contextStack');
    await import('../ui/dialogueContent');
    await import('../ui/dialogueModel');
    await import('../ui/evolutionNotice');
    await import('../ui/feedbackPolicy');
    await import('../ui/healModel');
    await import('../ui/helpModel');
    await import('../ui/leaderboardModel');
    await import('../ui/overlayRegistry');
    await import('../ui/pvpModel');
    await import('../ui/questLogModel');
    await import('../ui/raisingModel');
    await import('../ui/screens/index');
    await import('../ui/shopModel');
    await import('../ui/shopOpenModel');
    await import('../ui/statusModel');
    await import('../ui/tradeSessionModel');
    const resolver = await import('../ui/i18n/resolver');
    // What the preloaded modules queued has run before the page is snapshot.
    await macrotask();
    const onBatch = vi.spyOn(session.store, 'onBatchApplied');
    // The spies sit on the fresh resolver's exports, which the module calls through its import.
    const resolveT = vi.spyOn(resolver, 't');
    const resolveTf = vi.spyOn(resolver, 'tf');
    const savedHead = document.head.innerHTML;
    // A title an earlier import wrote would already stand: the head starts from a sentinel alone.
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
    // saved function assigned back, and one that inherited it has the wrapper deleted, so the
    // inherited method shows through again and no later test records through the wrapper.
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

      const s = await import('./screens');
      // A write or a registration the module's scope deferred to a timer counts too.
      await macrotask();
      expect(seen).toEqual([]);
      expect(onBatch).not.toHaveBeenCalled();
      expect(resolveT, 'no catalog string is resolved at import').not.toHaveBeenCalled();
      expect(resolveTf, 'no catalog string is resolved at import').not.toHaveBeenCalled();
      expect(document.body.innerHTML).toBe('<p id="sentinel">x</p>');
      expect(document.head.innerHTML).toBe(head);
      expect(document.documentElement.outerHTML).toBe(page);

      // Control: the resolver spies see a resolution the module makes through its import.
      session.adoptIdentity(ME);
      session.adoptConnection({
        linkFrozen: () => false,
        live: () => ({ reducers: {} }),
        sessionState: () => 'hidden',
      } as unknown as ConnLink);
      session.store.reconcileTradeSessionsFromView([tradeSession(5n, ME, PEER)]);
      s.followTradeSessions();
      session.store.reconcileTradeSessionsFromView([]);
      s.followTradeSessions();
      expect(resolveT).toHaveBeenCalledWith('tradeSession.notice.closed');
    } finally {
      for (const u of undo) u();
      for (const [el, name, value] of stripped) el.setAttribute(name, value);
      document.head.innerHTML = savedHead;
    }
  });

  // Proves the closed-trade line is not resolved at import: it follows a later locale switch.
  it('the closed-trade toast speaks the locale current at the report', async () => {
    const m = await fresh();
    const english = closedLine(m);
    const before = m.i18n.currentLocale();
    m.i18n.setLocale('fr');
    try {
      const french = closedLine(m);
      expect(french, 'fixture: the two locales differ').not.toBe(english);
      sessionsBatch(m, [tradeSession(5n, ME, PEER)]);
      sessionsBatch(m, []);
      expect(shownToasts(m)).toEqual([french]);
    } finally {
      m.i18n.setLocale(before);
    }
  });

  // Proves the quest-completion line is not resolved at import: it follows a later locale switch.
  it('the quest-completion toast speaks the locale current at the report', async () => {
    const m = await fresh();
    const english = m.i18n.tf('quest.complete.done', { name: 'q-herbs' });
    const before = m.i18n.currentLocale();
    m.i18n.setLocale('fr');
    try {
      const french = m.i18n.tf('quest.complete.done', { name: 'q-herbs' });
      expect(french, 'fixture: the two locales differ').not.toBe(english);
      m.session.noteHydrated();
      m.session.store.reconcileQuestsFromView([quest(1n, ME, 'q-herbs')]);
      m.s.acknowledgeQuest();
      m.session.store.reconcileQuestsFromView([]);
      m.session.store.upsertConversation({
        ownerIdentity: ME,
        npcEntityId: 9n,
        currentNodeId: 'end',
      });
      m.s.acknowledgeQuest();
      expect(shownToasts(m)).toEqual([french]);
    } finally {
      m.i18n.setLocale(before);
    }
  });

  it('a fresh module holds the initial shop-open state and no pending trade open', async () => {
    const m = await fresh();
    expect(m.s.shopOpen).toBe(m.shopOpenModel.SHOP_OPEN_INITIAL);
    expect(m.s.pendingTradeOpen).toBeNull();
  });

  // --- the pending trade open's owner functions ----------------------------------------------

  // kills: a pending open stamped with a fixed time instead of the frame clock (T5)
  it('notePendingTradeOpen records the partner and the frame clock at the call', async () => {
    const m = await fresh();
    clock.now = 4_321.5;
    m.s.notePendingTradeOpen(PEER);
    expect(m.s.pendingTradeOpen).toEqual({ partner: PEER, atMs: 4_321.5 });
  });

  // kills: a refusal that clears another partner's pending open (T4)
  it('dropPendingTradeOpen leaves the pending open of another partner', async () => {
    const m = await fresh();
    m.s.notePendingTradeOpen(PEER);
    m.s.dropPendingTradeOpen(OTHER);
    expect(m.s.pendingTradeOpen).toEqual({ partner: PEER, atMs: 1_000 });
  });

  it('dropPendingTradeOpen clears the pending open of its partner', async () => {
    const m = await fresh();
    m.s.notePendingTradeOpen(PEER);
    m.s.dropPendingTradeOpen(PEER);
    expect(m.s.pendingTradeOpen).toBeNull();
  });

  // kills: a wait of 9 s or 11 s, or an expiry at exactly the wait (T6, T7, T8)
  it('tradeOpenExpired: a pending open 10_000 ms old still waits and one 10_001 ms old has expired', async () => {
    const m = await fresh();
    clock.now = 50_000;
    expect(m.s.tradeOpenExpired({ atMs: 50_000 - 10_000 })).toBe(false);
    expect(m.s.tradeOpenExpired({ atMs: 50_000 - 10_001 })).toBe(true);
  });

  // --- the trade-session reset -----------------------------------------------------------------

  it('resetTradeSessionState drops the pending open, the bound session and the opened sessions', async () => {
    const m = await fresh();
    sessionsBatch(m, [tradeSession(5n, OTHER, ME)]);
    m.s.openTradeEditor(5n);
    m.s.notePendingTradeOpen(PEER);
    expect(m.ctx.boundTradeSessionId, 'precondition: the editor is bound').toBe(5n);
    expect(openedIds(m), 'precondition: the session counts as opened').toEqual([5n]);
    expect(m.s.pendingTradeOpen, 'precondition: an open is pending').not.toBeNull();

    m.s.resetTradeSessionState();
    expect(m.s.pendingTradeOpen).toBeNull();
    expect(m.ctx.boundTradeSessionId).toBeNull();
    expect(openedIds(m)).toEqual([]);
  });

  it('resetTradeSessionState leaves the quest-acknowledgement baseline: a completion across it is acknowledged', async () => {
    const m = await fresh();
    m.session.noteHydrated();
    m.session.store.reconcileQuestsFromView([quest(1n, ME, 'q-herbs')]);
    m.s.acknowledgeQuest();
    m.s.resetTradeSessionState();
    m.session.store.reconcileQuestsFromView([]);
    m.session.store.upsertConversation({
      ownerIdentity: ME,
      npcEntityId: 9n,
      currentNodeId: 'end',
    });
    m.s.acknowledgeQuest();
    expect(shownToasts(m)).toEqual([m.i18n.tf('quest.complete.done', { name: 'q-herbs' })]);
  });

  it('resetTradeSessionState drops the closed-session baseline: a session gone across it is not announced', async () => {
    const m = await fresh();
    sessionsBatch(m, [tradeSession(5n, ME, PEER)]);
    m.s.resetTradeSessionState();
    sessionsBatch(m, []);
    expect(shownToasts(m)).toEqual([]);
  });

  // --- the trade-session listener --------------------------------------------------------------

  it('a pending open whose row arrives with the world bare opens the editor on that session and clears the pending open', async () => {
    const m = await fresh();
    m.s.notePendingTradeOpen(PEER);
    expect(m.frames.worldIsBare(), 'precondition: nothing is over the world').toBe(true);
    // An incoming session listed first is a bystander: the editor opens on the one the player opened.
    sessionsBatch(m, [tradeSession(4n, OTHER, ME), tradeSession(5n, ME, PEER)]);
    expect(m.s.pendingTradeOpen).toBeNull();
    expect(m.ctx.boundTradeSessionId).toBe(5n);
    expect(m.fakes.editor.show).toHaveBeenCalledTimes(1);
    expect(m.fakes.editor.visible).toBe(true);
  });

  it('a pending open whose row arrives under another frame clears the pending open and opens nothing', async () => {
    const m = await fresh();
    m.s.openHelp();
    expect(m.fakes.help.visible, 'precondition: Help is open').toBe(true);
    expect(m.frames.worldIsBare(), 'precondition: a frame is over the world').toBe(false);
    m.s.notePendingTradeOpen(PEER);
    sessionsBatch(m, [tradeSession(5n, ME, PEER)]);
    expect(m.s.pendingTradeOpen).toBeNull();
    expect(m.fakes.editor.show).not.toHaveBeenCalled();
    expect(m.ctx.boundTradeSessionId).toBeNull();
  });

  // kills: a listener that keeps an expired pending open (B1)
  it('a pending open with no row waits 10_000 ms and is dropped after', async () => {
    const m = await fresh();
    clock.now = 1_000;
    m.s.notePendingTradeOpen(PEER);
    clock.now = 11_000;
    sessionsBatch(m, []);
    expect(m.s.pendingTradeOpen, 'control: at the wait it still waits').toEqual({
      partner: PEER,
      atMs: 1_000,
    });
    clock.now = 11_001;
    sessionsBatch(m, []);
    expect(m.s.pendingTradeOpen).toBeNull();
  });

  // kills: a listener that never forgets a closed session as opened (B6)
  it('a session that leaves between two batches is forgotten as opened, and one still held stays opened', async () => {
    const m = await fresh();
    sessionsBatch(m, [tradeSession(5n, ME, PEER), tradeSession(6n, OTHER, ME)]);
    m.notices.markSessionOpened(5n);
    m.notices.markSessionOpened(6n);
    sessionsBatch(m, [tradeSession(6n, OTHER, ME)]);
    expect(openedIds(m)).toEqual([6n]);
  });

  it('the bound session leaving closes the editor and clears the binding', async () => {
    const m = await fresh();
    sessionsBatch(m, [tradeSession(5n, ME, PEER), tradeSession(6n, OTHER, ME)]);
    m.s.openTradeEditor(5n);
    expect(m.fakes.editor.visible, 'precondition: the editor shows').toBe(true);
    sessionsBatch(m, [tradeSession(6n, OTHER, ME)]);
    expect(m.fakes.editor.visible).toBe(false);
    expect(m.ctx.boundTradeSessionId).toBeNull();
    expect(topFrame(m)).toEqual({ kind: 'world' });
  });

  it('another session leaving keeps the editor open on the bound one', async () => {
    const m = await fresh();
    sessionsBatch(m, [tradeSession(5n, ME, PEER), tradeSession(6n, OTHER, ME)]);
    m.s.openTradeEditor(5n);
    sessionsBatch(m, [tradeSession(5n, ME, PEER)]);
    expect(m.fakes.editor.visible).toBe(true);
    expect(m.ctx.boundTradeSessionId).toBe(5n);
  });

  it('two sessions leaving in one batch raise exactly one closed-trade toast; the first batch raises none', async () => {
    const m = await fresh();
    sessionsBatch(m, [tradeSession(5n, ME, PEER), tradeSession(6n, OTHER, ME)]);
    expect(shownToasts(m), 'the first batch is the baseline').toEqual([]);
    sessionsBatch(m, []);
    expect(shownToasts(m)).toEqual([closedLine(m)]);
  });

  // kills: a frozen link that keeps the closed-session baseline (B3)
  it('a frozen link drops the baseline: a session gone across it is not announced, and the next departure is', async () => {
    const m = await fresh();
    sessionsBatch(m, [tradeSession(5n, ME, PEER)]);
    m.link.frozen = true;
    m.s.followTradeSessions();
    m.session.store.reconcileTradeSessionsFromView([]);
    m.link.frozen = false;
    m.s.followTradeSessions();
    expect(shownToasts(m)).toEqual([]);

    sessionsBatch(m, [tradeSession(7n, OTHER, ME)]);
    sessionsBatch(m, []);
    expect(shownToasts(m), 'control: the listener announces the next departure').toEqual([
      closedLine(m),
    ]);
  });

  it('the trade-session listener logs a throwing view call with its tag and does not rethrow', async () => {
    consoleErrorExpected = true;
    const m = await fresh();
    sessionsBatch(m, [tradeSession(5n, ME, PEER)]);
    m.s.openTradeEditor(5n);
    const boom = new Error('editor hide failed');
    m.fakes.editor.hide.mockImplementation(() => {
      throw boom;
    });
    m.session.store.reconcileTradeSessionsFromView([]);
    expect(() => m.s.followTradeSessions()).not.toThrow();
    expect(console.error).toHaveBeenCalledWith('[trade-session] batch listener error', boom);
  });

  // --- the quest-completion acknowledgement ----------------------------------------------------

  it('a quest completed between two batches with gold moved toasts the reward line', async () => {
    const m = await fresh();
    m.session.noteHydrated();
    m.session.store.reconcileQuestsFromView([
      quest(1n, ME, 'q-herbs'),
      quest(2n, PEER, 'q-bystander'),
    ]);
    m.session.store.upsertWallet({ ownerIdentity: ME, balance: 100n });
    m.s.acknowledgeQuest();
    expect(shownToasts(m), 'the first batch is the baseline').toEqual([]);
    m.session.store.reconcileQuestsFromView([quest(2n, PEER, 'q-bystander')]);
    m.session.store.upsertConversation({
      ownerIdentity: ME,
      npcEntityId: 9n,
      currentNodeId: 'end',
    });
    m.session.store.upsertWallet({ ownerIdentity: ME, balance: 150n });
    m.s.acknowledgeQuest();
    expect(shownToasts(m)).toEqual([
      m.i18n.tf('quest.complete.reward', { name: 'q-herbs', amount: 50n }),
    ]);
  });

  it('a quest completed between two batches with no gold moved toasts the done line', async () => {
    const m = await fresh();
    m.session.noteHydrated();
    m.session.store.reconcileQuestsFromView([quest(1n, ME, 'q-herbs')]);
    m.s.acknowledgeQuest();
    m.session.store.reconcileQuestsFromView([]);
    m.session.store.upsertConversation({
      ownerIdentity: ME,
      npcEntityId: 9n,
      currentNodeId: 'end',
    });
    m.s.acknowledgeQuest();
    expect(shownToasts(m)).toEqual([m.i18n.tf('quest.complete.done', { name: 'q-herbs' })]);
  });

  it('resetQuestAck makes the next batch a fresh baseline: a completion across it is not acknowledged, the next one is', async () => {
    const m = await fresh();
    m.session.noteHydrated();
    m.session.store.reconcileQuestsFromView([quest(1n, ME, 'q-herbs')]);
    m.s.acknowledgeQuest();
    m.s.resetQuestAck();
    m.session.store.reconcileQuestsFromView([]);
    m.session.store.upsertConversation({
      ownerIdentity: ME,
      npcEntityId: 9n,
      currentNodeId: 'end',
    });
    m.s.acknowledgeQuest();
    expect(shownToasts(m)).toEqual([]);

    m.session.store.reconcileQuestsFromView([quest(3n, ME, 'q-ore')]);
    m.s.acknowledgeQuest();
    m.session.store.reconcileQuestsFromView([]);
    m.s.acknowledgeQuest();
    expect(shownToasts(m), 'control: the baseline after the reset counts').toEqual([
      m.i18n.tf('quest.complete.done', { name: 'q-ore' }),
    ]);
  });

  it('resetQuestAck leaves the pending trade open', async () => {
    const m = await fresh();
    m.s.notePendingTradeOpen(PEER);
    m.s.resetQuestAck();
    expect(m.s.pendingTradeOpen).toEqual({ partner: PEER, atMs: 1_000 });
  });

  // --- the shop refresh ------------------------------------------------------------------------

  // kills: a refresh that swaps the bound shop for the first shop's default (B20)
  it('refreshShop while bound to the second of two shops renders that shop`s view model', async () => {
    const m = await fresh();
    const store = m.session.store;
    store.upsertShop({ shopId: 1, name: 'First Stall' });
    store.upsertShop({ shopId: 2, name: 'Second Stall' });
    store.upsertItemDef(itemDef(10, 'Herb'));
    store.upsertItemDef(itemDef(20, 'Ore'));
    store.upsertShopItem({ shopItemId: 100n, shopId: 1, itemId: 10, buyPrice: 5n });
    store.upsertShopItem({ shopItemId: 200n, shopId: 2, itemId: 20, buyPrice: 7n });
    m.ctx.bindShop(2);
    m.fakes.shop.visible = true;
    m.s.refreshShop();
    const args = [
      store.allShops(),
      store.allShopItems(),
      store.itemDefs(),
      store.ownInventory(ME),
      store.ownWallet(ME),
    ] as const;
    expect(m.fakes.shop.render.mock.calls).toEqual([[buildShopViewModelForShop(2, ...args)]]);
    expect(
      buildShopViewModelForShop(2, ...args),
      'fixture: the bound shop is not the first-shop default',
    ).not.toEqual(buildShopViewModel(...args));
  });

  // --- Help and the trade editor's close -------------------------------------------------------

  // The push of a new frame closes the world sheet on its own, so the open's own close shows when
  // Help is already on the stack and a sheet was opened at the world base.
  it('openHelp closes an open world sheet', async () => {
    const m = await fresh();
    m.s.openHelp();
    const worldOnly = [m.frames.contextStack[0]] as unknown as typeof m.frames.contextStack;
    m.frames.screenHost.button(worldOnly, { button: 'A', repeat: false }, m.ctx.screenCtx, {
      candidates: () => [
        {
          key: 'player:31',
          kind: 'player',
          name: 'Zed',
          actions: [
            { kind: 'trade', playerIdentity: PEER },
            { kind: 'challenge', playerIdentity: PEER },
          ],
          anchorWorldX: 0,
          anchorWorldY: 0,
        },
      ],
      run: () => {},
    });
    expect(m.frames.screenHost.sheetOpen, 'precondition: a world sheet is open').toBe(true);
    m.s.openHelp();
    expect(m.frames.screenHost.sheetOpen).toBe(false);
  });

  const editorOnStack = (m: Loaded): boolean =>
    m.frames.contextStack.some((f) => f.kind === 'screen' && f.id === 'tradeSessionView');

  // kills: a close under another frame that does nothing, or leaves the frame for a later sync (B12)
  it('closeTradeEditor with the editor under another frame hides it and takes its frame off the stack at once', async () => {
    const m = await fresh();
    m.session.store.reconcileTradeSessionsFromView([tradeSession(5n, ME, PEER)]);
    m.s.openTradeEditor(5n);
    m.s.openHelp();
    expect(topFrame(m), 'precondition: Help is over the editor').toEqual({
      kind: 'screen',
      id: 'helpView',
    });
    expect(editorOnStack(m), 'precondition: the editor frame is beneath').toBe(true);
    m.s.closeTradeEditor();
    expect(m.fakes.editor.visible).toBe(false);
    expect(editorOnStack(m)).toBe(false);
    expect(m.dispatched, 'no pop: the top frame is not the editor').toEqual([]);
  });

  it('closeTradeEditor with the editor on top asks the command port to pop', async () => {
    const m = await fresh();
    m.session.store.reconcileTradeSessionsFromView([tradeSession(5n, ME, PEER)]);
    m.s.openTradeEditor(5n);
    m.s.closeTradeEditor();
    expect(m.dispatched).toEqual([{ kind: 'pop' }]);
    expect(m.fakes.editor.hide, 'the pop closes it, not the close itself').not.toHaveBeenCalled();
  });

  // --- the trade editor's open -----------------------------------------------------------------

  // kills: an editor that opens for a session the player is not in (B10)
  it('openTradeEditor opens nothing for a session the player is not in, and opens one they are in', async () => {
    const m = await fresh();
    m.session.store.reconcileTradeSessionsFromView([
      tradeSession(5n, PEER, OTHER),
      tradeSession(6n, ME, PEER),
    ]);
    m.s.openTradeEditor(5n);
    expect(m.fakes.editor.show).not.toHaveBeenCalled();
    expect(m.ctx.boundTradeSessionId).toBeNull();
    expect(topFrame(m)).toEqual({ kind: 'world' });

    m.s.openTradeEditor(6n);
    expect(m.fakes.editor.show, 'control: a session the player is in opens').toHaveBeenCalledTimes(
      1,
    );
    expect(m.ctx.boundTradeSessionId).toBe(6n);
  });

  // kills: an open that leaves a held movement key latched (B11)
  it('openTradeEditor clears the held movement keys, also when its frame is already open', async () => {
    const m = await fresh();
    m.session.store.reconcileTradeSessionsFromView([
      tradeSession(5n, ME, PEER),
      tradeSession(7n, OTHER, ME),
    ]);
    m.s.openTradeEditor(5n);
    expect(m.fakes.editor.visible, 'precondition: the editor shows').toBe(true);
    m.input.held.press('North', 0);
    expect(m.input.held.isHeld('North'), 'precondition: a key is held').toBe(true);
    m.s.openTradeEditor(7n);
    expect(m.ctx.boundTradeSessionId, 'the editor rebinds').toBe(7n);
    expect(m.input.held.active()).toBeUndefined();
  });

  // kills: a session marked opened when the editor did not show (B22)
  it('openTradeEditor marks the session opened only when the editor shows', async () => {
    const hidden = await fresh({ editorShows: false });
    hidden.session.store.reconcileTradeSessionsFromView([tradeSession(5n, ME, PEER)]);
    hidden.s.openTradeEditor(5n);
    expect(hidden.fakes.editor.show, 'precondition: the open asked the view').toHaveBeenCalled();
    expect(openedIds(hidden)).toEqual([]);

    const shown = await fresh();
    shown.session.store.reconcileTradeSessionsFromView([tradeSession(5n, ME, PEER)]);
    shown.s.openTradeEditor(5n);
    expect(openedIds(shown), 'control: a shown editor marks it').toEqual([5n]);
  });

  // --- the Social frame ------------------------------------------------------------------------

  it.each([
    ['trades', 'trade'],
    ['challenges', 'pvp'],
    ['players', 'board'],
    ['rankings', 'board'],
  ] as const)('openSocial(%s) shows the %s panel alone', async (tab, panel) => {
    const m = await fresh();
    m.s.openSocial(tab);
    expect({
      trade: m.fakes.trade.visible,
      pvp: m.fakes.pvp.visible,
      board: m.fakes.board.visible,
    }).toEqual({ trade: panel === 'trade', pvp: panel === 'pvp', board: panel === 'board' });
  });

  it('openSocial on another tab shows its panel and hides the one shown', async () => {
    const m = await fresh();
    m.s.openSocial('trades');
    expect(m.fakes.trade.visible, 'precondition: the trade panel shows').toBe(true);
    m.s.openSocial('rankings');
    expect(m.fakes.board.visible).toBe(true);
    expect(m.fakes.trade.visible).toBe(false);
    expect(m.fakes.trade.hide).toHaveBeenCalledTimes(1);
    expect(m.fakes.pvp.visible).toBe(false);
  });

  // kills: a chrome element built per open or per panel
  it('every shown Social panel is handed the one chrome element, across opens and panels', async () => {
    const m = await fresh();
    m.s.openSocial('challenges');
    m.s.openSocial('trades');
    m.s.openSocial('challenges');
    const hosted = [
      ...m.fakes.pvp.hostChrome.mock.calls.map((c) => c[0]),
      ...m.fakes.trade.hostChrome.mock.calls.map((c) => c[0]),
    ];
    expect(m.fakes.pvp.hostChrome, 'precondition: pvp shown twice').toHaveBeenCalledTimes(2);
    expect(m.fakes.trade.hostChrome, 'precondition: trade shown once').toHaveBeenCalledTimes(1);
    const [first] = hosted;
    expect(first).toBeInstanceOf(HTMLElement);
    expect(new Set(hosted).size).toBe(1);
  });
});
