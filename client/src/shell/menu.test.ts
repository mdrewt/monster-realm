// @vitest-environment happy-dom
// shell/menu — the main menu, its request badge and the two account gates shown in its frame,
// reached through the module. Each test imports it afresh (vi.resetModules + dynamic imports) with
// every shell module it reads in the same registry, so the store, the identity, the connection,
// the views, the frame stack, the hint host, the notice sets and the live region are the instances
// the module reads. Fakes enter only through `mountViews` (a recording menu view, Help and
// Profile), `adoptConnection` (a link with a `checkIn` spy), `installCommandPort` (a recording
// dispatch and an applyStack that closes what the move drops through `hideFrame`, then syncs),
// `installHintHost` and `installMenuHost`. Spies sit on globals (`console.error`, `window.open`,
// the performance clock), on the fresh live region's `announce` and, in the inertness test, on the
// fresh store's `onBatchApplied` and the fresh resolver; that test also wraps `addEventListener` on
// `window` and `document` and undoes the wrappers afterwards. The sign-in offer is set by the shell
// document and `vi.stubEnv` before the imports.
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  expectTypeOf,
  it,
  type Mock,
  type MockInstance,
  vi,
} from 'vitest';
import type { VButton } from '../input/buttons';
import type { AccelPath } from '../input/router';
import { SHELL_CONFIG_GLOBAL, type ShellDocument } from '../net/shellDocument';
import type { StoreBattle, StoreBattleMonster, StorePlayer, StoreTradeSession } from '../net/store';
import type { DoorWhy, WorldGateEvent } from '../net/worldTicket';
import { t as a11yText } from '../ui/a11yCopy';
import type { SignInGateEvent, SignInGateView } from '../ui/claimModel';
import { popToBase, type Stack, stackDiff } from '../ui/contextStack';
import { COALESCE_WINDOW_MS, LIVE_REGION_ID } from '../ui/liveRegion';
import type { MenuPointerInput } from '../ui/menuView';
import { OVERLAY_A11Y } from '../ui/overlayRegistry';
import type { MainMenuState, MainMenuStep, MenuViewModel } from '../ui/screens/mainMenuScreen';
import type { ProfileSection } from '../ui/screens/profileScreen';
import type { SocialTab } from '../ui/screens/types';
import type { MenuHost } from './menu';
import type { ViewHandles } from './views';

type MenuModule = typeof import('./menu');
type SessionModule = typeof import('./session');
type ConnLink = Parameters<SessionModule['adoptConnection']>[0];

const EXPORTS = [
  'applyMenuStep',
  'applySignInGate',
  'applyWorldGate',
  'followRequestBadge',
  'handleMenuPointer',
  'holdSignInGate',
  'installMenuHost',
  'lowerGateOnJoin',
  'menuState',
  'openMenu',
  'profileSectionOf',
  'renderMenu',
  'showSignInGate',
  'signInGateView',
  'standHostNotice',
];

const HOST_MISSING = 'shell/menu: the menu host is not installed';
/** Where the store row leads (ui/claimModel.ts OWNERSHIP_STORE_URL). */
const STORE_URL = 'https://store.steampowered.com/';

const ME = 'a1'.repeat(32);
const PEER = 'b2'.repeat(32);

const ISSUER = 'https://auth.example/realms/monster-realm/';
const PROVIDER_NAME = 'Gate ID';
const TEST_DOCUMENT: ShellDocument = {
  connection: { uri: 'wss://gate.example:4443/', db: 'realm-gate', kind: 'test' },
};

const EN_HOST: MenuHost = { locale: 'en', worldAccess: false };
const EN_WORLD: MenuHost = { locale: 'en', worldAccess: true };
const FR_WORLD: MenuHost = { locale: 'fr', worldAccess: true };
const FR_NO_WORLD: MenuHost = { locale: 'fr', worldAccess: false };

/** When the character moved to another client. */
const MOVED_AT = Date.UTC(2026, 0, 15, 14, 30);

/** The contracted format of a gate time for `locale`. */
const gateTime = (locale: string, ms: number): string =>
  new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(ms));

/** The frame clock the stubbed performance clock answers. */
const clock = { now: 1_000 };

// --- recording views ---------------------------------------------------------------------------

interface FakeMenu {
  visible: boolean;
  readonly render: Mock<(vm: MenuViewModel) => void>;
  readonly show: Mock<() => void>;
  readonly hide: Mock<() => void>;
  readonly setCovered: Mock<(covered: boolean) => void>;
  readonly takeEntry: Mock<() => string>;
  readonly focusEntry: Mock<() => void>;
}
interface FakeHelp {
  visible: boolean;
  readonly render: Mock<(vm: unknown) => void>;
  readonly show: Mock<() => void>;
  readonly hide: Mock<() => void>;
  readonly paint: Mock<(...args: unknown[]) => void>;
}
interface FakeProfile {
  visible: boolean;
  readonly show: Mock<(section: ProfileSection) => void>;
  readonly hide: Mock<() => void>;
  readonly focusSection: Mock<(section: ProfileSection) => void>;
  readonly closeRow: Mock<() => void>;
  readonly applyRowOp: Mock<(op: unknown) => void>;
}
interface Fakes {
  readonly menu: FakeMenu;
  readonly help: FakeHelp;
  readonly profile: FakeProfile;
}

function makeFakes(): Fakes {
  const menu: FakeMenu = {
    visible: false,
    render: vi.fn(),
    show: vi.fn((): void => {
      menu.visible = true;
    }),
    hide: vi.fn((): void => {
      menu.visible = false;
    }),
    setCovered: vi.fn(),
    takeEntry: vi.fn((): string => ''),
    focusEntry: vi.fn(),
  };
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
  const profile: FakeProfile = {
    visible: false,
    show: vi.fn((_section: ProfileSection): void => {
      profile.visible = true;
    }),
    hide: vi.fn((): void => {
      profile.visible = false;
    }),
    focusSection: vi.fn(),
    closeRow: vi.fn(),
    applyRowOp: vi.fn(),
  };
  return { menu, help, profile };
}

// --- the fresh registry ------------------------------------------------------------------------

interface Loaded {
  readonly menu: MenuModule;
  readonly session: SessionModule;
  readonly frames: typeof import('./frames');
  readonly feedback: typeof import('./feedback');
  readonly ctx: typeof import('./screenContext');
  readonly notices: typeof import('./notices');
  readonly screens: typeof import('./screens');
  readonly i18n: typeof import('../ui/i18n/resolver');
  readonly menuScreen: typeof import('../ui/screens/mainMenuScreen');
  readonly menuModel: typeof import('../ui/menuModel');
  readonly fakes: Fakes;
  /** Every command the installed command port was asked to run, oldest first. */
  readonly dispatched: unknown[];
  /** Every stack move the installed command port was asked to apply, oldest first. */
  readonly stacks: Array<readonly [Stack, Stack]>;
  readonly checkIn: Mock<() => void>;
  /** The adopted link's knock at the door of the page's own origin. */
  readonly knock: Mock<(password?: string) => void>;
  readonly announce: MockInstance<(message: string, nowMs: number) => void>;
}

interface FreshOptions {
  /** The menu host to install; null installs none. Default: English, no world access. */
  readonly host?: MenuHost | null;
  /** Build with an issuer and a provider name toward a test server (a sign-in offer). */
  readonly offer?: boolean;
  /** The identity adopted before the test. Default: ME. */
  readonly identity?: string;
}

async function fresh(opts: FreshOptions = {}): Promise<Loaded> {
  if (opts.offer === true) {
    (globalThis as Record<string, unknown>)[SHELL_CONFIG_GLOBAL] = TEST_DOCUMENT;
    vi.stubEnv('VITE_MR_OIDC_ISSUER', ISSUER);
    vi.stubEnv('VITE_MR_OIDC_PROVIDER_NAME', PROVIDER_NAME);
  }
  vi.resetModules();
  await import('../../../client-wasm/pkg/client_wasm.js');
  const session = await import('./session');
  const views = await import('./views');
  const frames = await import('./frames');
  const feedback = await import('./feedback');
  const commandPort = await import('./commandPort');
  const ctx = await import('./screenContext');
  const notices = await import('./notices');
  const screens = await import('./screens');
  const i18n = await import('../ui/i18n/resolver');
  const menuScreen = await import('../ui/screens/mainMenuScreen');
  const menuModel = await import('../ui/menuModel');
  const menu = await import('./menu');
  feedback.installHintHost({
    menuOnTop: () => frames.menuPlace() === 'top',
    repaintMenu: () => {},
  });
  const dispatched: unknown[] = [];
  const stacks: Array<readonly [Stack, Stack]> = [];
  commandPort.installCommandPort({
    dispatch: (command) => {
      dispatched.push(command);
      return Promise.resolve();
    },
    applyStack: (prev, next) => {
      stacks.push([prev, next]);
      for (const frame of stackDiff(prev, next).closed) {
        if (frame.kind !== 'textEntry') frames.hideFrame(frame.id);
      }
      frames.syncStack();
    },
  });
  const fakes = makeFakes();
  views.mountViews({
    menuView: fakes.menu as unknown as ViewHandles['menuView'],
    helpView: fakes.help as unknown as ViewHandles['helpView'],
    profileView: fakes.profile as unknown as ViewHandles['profileView'],
  });
  const checkIn = vi.fn<() => void>();
  const knock = vi.fn<(password?: string) => void>();
  session.adoptConnection({
    linkFrozen: () => false,
    live: () => ({ reducers: {} }),
    sessionState: () => 'hidden',
    checkIn,
    knock,
  } as unknown as ConnLink);
  session.adoptIdentity(opts.identity ?? ME);
  if (opts.host !== null) menu.installMenuHost(opts.host ?? EN_HOST);
  const announce = vi.spyOn(feedback.liveRegion, 'announce');
  return {
    menu,
    session,
    frames,
    feedback,
    ctx,
    notices,
    screens,
    i18n,
    menuScreen,
    menuModel,
    fakes,
    dispatched,
    stacks,
    checkIn,
    knock,
    announce,
  };
}

// --- fixtures ----------------------------------------------------------------------------------

function player(identity: string, entityId: bigint): StorePlayer {
  return { identity, entityId, name: 'P', online: true, discriminator: 0, leadLevel: 0 };
}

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

function ongoingBattle(battleId: bigint): StoreBattle {
  return {
    battleId,
    playerIdentity: ME,
    opponentIdentity: PEER,
    outcome: 'Ongoing',
    turnNumber: 1,
    sideA: { active: 0, team: [BATTLE_MONSTER] },
    sideB: { active: 0, team: [BATTLE_MONSTER] },
    partyMonsterIds: [7n],
    opponentMonsterIds: [],
    createdAtMs: 0n,
    weather: null,
  };
}

const lastVm = (m: Loaded): MenuViewModel | undefined => m.fakes.menu.render.mock.calls.at(-1)?.[0];
/** How many times `text` is handed to the live region. */
const saidCount = (m: Loaded, text: string): number =>
  m.announce.mock.calls.filter((c) => c[0] === text).length;
/** Everything handed to the live region, oldest first. */
const spoken = (m: Loaded): string[] => m.announce.mock.calls.map((c) => c[0]);
/** What the frame pump says as the menu frame comes to the top. */
const LABEL = a11yText(OVERLAY_A11Y.menuView.labelKey);
const NBSP = String.fromCharCode(0xa0);

/** Run `frames` frames of 100 ms (two seconds by default) and return each text the live region's
 *  node took, oldest first (the node marks a repeat with a trailing no-break space, which is not
 *  spoken). Adds the node to a page that has none. */
function hear(m: Loaded, frames = 20): string[] {
  if (document.getElementById(LIVE_REGION_ID) === null) {
    const live = document.createElement('div');
    live.id = LIVE_REGION_ID;
    document.body.appendChild(live);
  }
  const read = (): string => document.getElementById(LIVE_REGION_ID)?.textContent ?? '';
  const heard: string[] = [];
  let shown = read();
  for (let i = 0; i < frames; i += 1) {
    clock.now += 100;
    m.feedback.pumpAnnouncements({
      now: clock.now,
      topOverlay: m.frames.topOverlay,
      countdownSaid: null,
      returnFocus: () => undefined,
    });
    if (read() === shown) continue;
    shown = read();
    heard.push(shown.endsWith(NBSP) ? shown.slice(0, -1) : shown);
  }
  return heard;
}
const topFrame = (m: Loaded): unknown => m.frames.contextStack[m.frames.contextStack.length - 1];
/** One button on the menu, through the module's step. */
const press = (m: Loaded, button: VButton): void => {
  m.menu.applyMenuStep(m.menuScreen.mainMenuStep(m.menu.menuState, { button, repeat: false }));
};
/** A pick of the row `key`, through the module's step. */
const pick = (m: Loaded, key: string): void => {
  m.menu.applyMenuStep(m.menuScreen.mainMenuPick(m.menu.menuState, key));
};
/** A step that opens `target` from the menu as it stands. */
const openStep = (m: Loaded, target: 'social' | 'profileView' | 'helpView'): MainMenuStep => ({
  state: m.menu.menuState,
  effect: { kind: 'open', target },
});
const signInLabel = (m: Loaded): string =>
  m.i18n.tf('claim.signInWithProvider', { provider: PROVIDER_NAME });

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
    delete (globalThis as Record<string, unknown>)[SHELL_CONFIG_GLOBAL];
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    localStorage.clear();
    sessionStorage.clear();
    document.body.replaceChildren();
  }
});

describe('shell/menu: the menu and the account gates, reached through the module', () => {
  // --- 1. the roster and the types -------------------------------------------------------------

  it('exports exactly the fifteen contracted names, with the contracted types', async () => {
    expectTypeOf<MenuModule['menuState']>().toEqualTypeOf<MainMenuState>();
    expectTypeOf<MenuModule['renderMenu']>().toEqualTypeOf<() => void>();
    expectTypeOf<MenuModule['openMenu']>().toEqualTypeOf<() => void>();
    expectTypeOf<MenuModule['profileSectionOf']>().toEqualTypeOf<
      (tab: AccelPath['tab']) => ProfileSection | undefined
    >();
    expectTypeOf<MenuModule['applyMenuStep']>().toEqualTypeOf<
      (step: MainMenuStep, tab?: AccelPath['tab']) => void
    >();
    expectTypeOf<MenuModule['handleMenuPointer']>().toEqualTypeOf<
      (input: MenuPointerInput) => void
    >();
    expectTypeOf<MenuModule['signInGateView']>().toEqualTypeOf<() => SignInGateView | undefined>();
    expectTypeOf<MenuModule['showSignInGate']>().toEqualTypeOf<() => void>();
    expectTypeOf<MenuModule['applySignInGate']>().toEqualTypeOf<(event: SignInGateEvent) => void>();
    expectTypeOf<MenuModule['holdSignInGate']>().toEqualTypeOf<() => void>();
    expectTypeOf<MenuModule['applyWorldGate']>().toEqualTypeOf<(event: WorldGateEvent) => void>();
    expectTypeOf<MenuModule['followRequestBadge']>().toEqualTypeOf<(badged: boolean) => void>();
    expectTypeOf<MenuModule['lowerGateOnJoin']>().toEqualTypeOf<() => void>();
    expectTypeOf<MenuModule['standHostNotice']>().toEqualTypeOf<(text: string) => void>();
    expectTypeOf<MenuModule['installMenuHost']>().toEqualTypeOf<(host: MenuHost) => void>();
    expectTypeOf<MenuHost>().toEqualTypeOf<{
      readonly locale: string;
      readonly worldAccess: boolean;
    }>();
    const m = await fresh();
    expect(Object.keys(m.menu).sort()).toEqual(EXPORTS);
  });

  // --- 2. inertness at import, and the host missing ------------------------------------------

  it('importing the module registers no store, window or document listener, writes nothing to the document and resolves no string', async () => {
    vi.resetModules();
    // Every module it may import loads first, so the import below evaluates the module's own scope.
    await import('../../../client-wasm/pkg/client_wasm.js');
    const session = await import('./session');
    await import('./config');
    const feedback = await import('./feedback');
    await import('./views');
    await import('./inputState');
    await import('./screenContext');
    await import('./battleFrame');
    await import('./commandPort');
    await import('./frames');
    await import('./notices');
    await import('./account');
    await import('./screens');
    await import('../net/worldTicket');
    await import('../platform/handoff');
    await import('../ui/claimModel');
    await import('../ui/contextStack');
    await import('../ui/frame');
    await import('../ui/menuModel');
    await import('../ui/nav');
    await import('../ui/screens/mainMenuScreen');
    const resolver = await import('../ui/i18n/resolver');
    // What the preloaded modules queued has run before the page is snapshot.
    await macrotask();
    const onBatch = vi.spyOn(session.store, 'onBatchApplied');
    // The spies sit on the fresh resolver's exports, which the module calls through its imports.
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

      const menu = await import('./menu');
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
      feedback.installHintHost({ menuOnTop: () => false, repaintMenu: () => {} });
      menu.renderMenu();
      expect(resolveT).toHaveBeenCalledWith('menu.title');
    } finally {
      for (const u of undo) u();
      for (const [el, name, value] of stripped) el.setAttribute(name, value);
      document.head.innerHTML = savedHead;
    }
  });

  // KILLS: a host read that falls back to a default instead of throwing, or throws another message
  it('before the host is installed a read of it throws the host-missing error; once installed it answers', async () => {
    const m = await fresh({ host: null });
    expect(() => m.menu.signInGateView()).toThrow(Error);
    expect(() => m.menu.signInGateView()).toThrow(HOST_MISSING);
    m.menu.installMenuHost(EN_HOST);
    expect(m.menu.signInGateView()).toBeUndefined();
  });

  // --- 3. the menu -------------------------------------------------------------------------------

  it('a fresh module`s first open shows the root list on its first entry, at the world, on top', async () => {
    const m = await fresh();
    m.menu.openMenu();
    expect(m.fakes.menu.visible).toBe(true);
    expect(m.frames.menuPlace()).toBe('top');
    expect(m.menu.menuState.nav.item).toBe('monsters');
    expect(m.menu.menuState.battle).toBe(false);
    expect(m.menu.menuState.gate).toBeUndefined();
    expect(lastVm(m)?.title).toBe(m.i18n.t('menu.title'));
  });

  // KILLS: an open that starts from empty nav memory instead of the session's
  it('a reopened menu lands on the last entry used', async () => {
    const m = await fresh();
    m.menu.openMenu();
    press(m, 'Down');
    press(m, 'Down');
    press(m, 'B');
    expect(m.fakes.menu.visible, 'precondition: B closed the menu').toBe(false);
    m.frames.syncStack();
    m.menu.openMenu();
    expect(m.menu.menuState.nav.item).toBe('journal');
    expect(lastVm(m)?.nav.item).toBe('journal');
  });

  // KILLS: openMenu's battle flag dropped (the menu over a battle is not read-only)
  it('openMenu over a battle opens the menu read-only', async () => {
    const m = await fresh();
    m.session.store.upsertBattle(ongoingBattle(91n));
    m.frames.syncStack();
    expect(m.frames.contextStack[0].kind, 'fixture: the base is the battle').toBe('battle');
    m.menu.openMenu();
    expect(m.menu.menuState.battle).toBe(true);
  });

  // KILLS: openMenu opening the ordinary list while a gate has a view
  it('openMenu while the sign-in gate has a view opens the gate instead of the list', async () => {
    const m = await fresh({ offer: true });
    m.menu.applySignInGate({ kind: 'account-required' });
    m.fakes.menu.hide();
    m.frames.syncStack();
    expect(m.frames.menuPlace(), 'precondition: the frame is closed').toBe('absent');
    m.menu.openMenu();
    expect(m.menu.menuState.gate).toBeDefined();
    expect(m.menu.menuState.gate).toEqual(m.menu.signInGateView());
    expect(lastVm(m)?.title).toBe(m.i18n.t('claim.gate.signIn.title'));
  });

  // KILLS: a render that ignores the standing world hint, or writes it into menuState
  it('renderMenu paints a standing world hint over the menu`s own line and leaves the state`s line', async () => {
    const m = await fresh();
    m.menu.openMenu();
    press(m, 'Y');
    const desc = { kind: 'info', text: m.i18n.t('menu.monsters.desc') };
    expect(lastVm(m)?.feedback, 'control: with no hint the menu`s own line shows').toEqual(desc);
    m.feedback.setWorldHint('connect-failure', 'hint-sentinel');
    m.menu.renderMenu();
    expect(lastVm(m)?.feedback).toEqual({ kind: 'error', text: 'hint-sentinel' });
    expect(m.menu.menuState.feedback).toEqual(desc);
  });

  // KILLS: a Social badge read from the unanswered-blind request list, or never painted
  it('renderMenu badges the Social entry while a request waits and drops it once answered', async () => {
    const m = await fresh();
    m.session.store.reconcileTradeSessionsFromView([tradeSession(5n, PEER, ME)]);
    m.menu.openMenu();
    const plain = m.i18n.t('menu.social.title');
    const badged = m.menuModel.withRequestBadge({ social: plain }, true).social;
    expect(badged, 'fixture: the badge changes the label').not.toBe(plain);
    expect(lastVm(m)?.labels.social).toBe(badged);
    m.notices.markAnswered('session-5');
    m.menu.renderMenu();
    expect(lastVm(m)?.labels.social).toBe(plain);
  });

  // KILLS: applyMenuStep that keeps the old state or skips the repaint
  it('applyMenuStep with no effect takes the step`s state, which the importer reads, and repaints', async () => {
    const m = await fresh();
    m.menu.openMenu();
    const step = m.menuScreen.mainMenuStep(m.menu.menuState, { button: 'Down', repeat: false });
    expect(step.effect, 'fixture: a move has no effect').toEqual({ kind: 'none' });
    m.fakes.menu.render.mockClear();
    m.menu.applyMenuStep(step);
    expect(m.menu.menuState).toBe(step.state);
    expect(m.fakes.menu.render).toHaveBeenCalledTimes(1);
    expect(lastVm(m)?.nav.item).toBe('bag');
    expect(m.fakes.menu.visible).toBe(true);
  });

  it('applyMenuStep with the close effect hides the menu', async () => {
    const m = await fresh();
    m.menu.openMenu();
    press(m, 'B');
    expect(m.fakes.menu.hide).toHaveBeenCalledTimes(1);
    expect(m.fakes.menu.visible).toBe(false);
  });

  // KILLS: the host's worldAccess read inverted (a world gate's sign-in row sends the server claim)
  it('the sign-in row of a world gate, with world access, runs the connection`s account check', async () => {
    const m = await fresh({ host: EN_WORLD });
    m.menu.applyWorldGate({ kind: 'sign-in-needed' });
    expect(m.fakes.menu.visible, 'precondition: the world gate is up').toBe(true);
    pick(m, 'signIn');
    expect(m.checkIn).toHaveBeenCalledTimes(1);
    expect(m.dispatched).toEqual([]);
  });

  // KILLS: the host's worldAccess read ignored (checkIn whenever a world gate is up)
  it('the sign-in row with a world gate up but no world access dispatches claimSignIn', async () => {
    const m = await fresh({ offer: true, host: EN_HOST });
    m.menu.applySignInGate({ kind: 'account-required' });
    m.menu.applyWorldGate({ kind: 'sign-in-needed' });
    expect(m.menu.menuState.gate?.title, 'fixture: the sign-in gate shows').toBe(
      m.i18n.t('claim.gate.signIn.title'),
    );
    pick(m, 'signIn');
    expect(m.dispatched).toEqual([{ kind: 'claimSignIn' }]);
    expect(m.checkIn).not.toHaveBeenCalled();
  });

  // KILLS: the world gate's phase check dropped (checkIn with world access while only the sign-in gate is up)
  it('the sign-in row with world access and only the sign-in gate up dispatches claimSignIn', async () => {
    const m = await fresh({ offer: true, host: EN_WORLD });
    m.menu.applySignInGate({ kind: 'account-required' });
    pick(m, 'signIn');
    expect(m.dispatched).toEqual([{ kind: 'claimSignIn' }]);
    expect(m.checkIn).not.toHaveBeenCalled();
  });

  // KILLS: the store row opening another URL, or starting a sign-in
  it('the store row opens the Steam store in a new tab with no opener', async () => {
    const open = vi.spyOn(window, 'open').mockImplementation(() => null);
    const m = await fresh({ offer: true });
    m.menu.applySignInGate({ kind: 'ownership-refused' });
    pick(m, 'store');
    expect(open.mock.calls).toEqual([[STORE_URL, '_blank', 'noopener']]);
    expect(m.dispatched).toEqual([]);
  });

  // KILLS: the store row opening nothing while a world gate is up
  it('the store row of a world gate opens the Steam store in a new tab with no opener [rb-179.5]', async () => {
    const open = vi.spyOn(window, 'open').mockImplementation(() => null);
    const m = await fresh({ host: EN_WORLD });
    expect(m.menu.signInGateView(), 'fixture: no gate is up at first').toBeUndefined();
    m.menu.applyWorldGate({ kind: 'not-entitled' });
    expect(
      m.menu.menuState.gate?.rows.map((row) => row.key),
      'fixture: the world gate is up with its store row',
    ).toEqual(['signIn', 'store']);
    pick(m, 'store');
    expect(open.mock.calls).toEqual([[STORE_URL, '_blank', 'noopener']]);
  });

  // KILLS: applyMenuStep's announce-once dropped (said on every step) or never said
  it('a step announces the menu`s line once per change of the line', async () => {
    const m = await fresh();
    m.menu.openMenu();
    const monsters = m.i18n.t('menu.monsters.desc');
    const bag = m.i18n.t('menu.bag.desc');
    press(m, 'Y');
    press(m, 'Y');
    press(m, 'Down');
    press(m, 'Y');
    const lines = m.announce.mock.calls.map((c) => c[0]).filter((s) => s === monsters || s === bag);
    expect(lines).toEqual([monsters, bag]);
  });

  // KILLS: a profileSectionOf that maps a non-Profile tab to a section, or drops one
  it('profileSectionOf names the Profile section of a Profile tab and nothing for any other', async () => {
    const m = await fresh();
    expect(m.menu.profileSectionOf('name')).toBe('name');
    expect(m.menu.profileSectionOf('account')).toBe('account');
    expect(m.menu.profileSectionOf('privacy')).toBe('privacy');
    for (const tab of [
      'trades',
      'challenges',
      'rankings',
      'players',
      'storage',
      'party',
    ] as const) {
      expect(m.menu.profileSectionOf(tab), tab).toBeUndefined();
    }
    expect(m.menu.profileSectionOf(undefined)).toBeUndefined();
  });

  const SOCIAL_CASES: ReadonlyArray<readonly [AccelPath['tab'], SocialTab | null]> = [
    ['trades', 'trades'],
    ['challenges', 'challenges'],
    ['rankings', 'rankings'],
    ['players', 'players'],
    ['name', null],
    ['storage', null],
    [undefined, null],
  ];
  // KILLS: socialTabOf mapping a Social tab wrongly, or passing a non-Social tab through
  it.each(
    SOCIAL_CASES,
  )('the Social entry opened with tab %s opens Social on %s', async (tab, expected) => {
    const m = await fresh();
    m.ctx.bindSocialTab(expected === 'players' ? 'trades' : 'players');
    m.menu.applyMenuStep(openStep(m, 'social'), tab);
    expect(m.ctx.boundSocialTab).toBe(expected);
  });

  const PROFILE_CASES: ReadonlyArray<readonly [AccelPath['tab'], ProfileSection]> = [
    ['name', 'name'],
    ['account', 'account'],
    ['privacy', 'privacy'],
    ['trades', 'name'],
    [undefined, 'name'],
  ];
  // KILLS: the Profile open ignoring the path's section, or not falling back to Name
  it.each(
    PROFILE_CASES,
  )('the Profile entry opened with tab %s opens Profile on %s', async (tab, expected) => {
    const m = await fresh();
    m.menu.applyMenuStep(openStep(m, 'profileView'), tab);
    expect(m.fakes.profile.show.mock.calls).toEqual([[expected]]);
  });

  // KILLS: openMenuTarget's identity === '' guard dropped
  it('with no identity yet an entry opens nothing; with one it opens', async () => {
    const m = await fresh({ identity: '' });
    m.menu.applyMenuStep(openStep(m, 'profileView'), 'account');
    m.menu.applyMenuStep(openStep(m, 'helpView'));
    expect(m.fakes.profile.show).not.toHaveBeenCalled();
    expect(m.fakes.help.show).not.toHaveBeenCalled();
    m.session.adoptIdentity(ME);
    m.menu.applyMenuStep(openStep(m, 'profileView'), 'account');
    expect(m.fakes.profile.show.mock.calls, 'control: with an identity it opens').toEqual([
      ['account'],
    ]);
  });

  // KILLS: handleMenuPointer's covered check dropped
  it('a click on an entry is ignored while a child covers the menu, and opens it once the menu is on top', async () => {
    const m = await fresh();
    m.menu.openMenu();
    m.menu.handleMenuPointer({ kind: 'pick', key: 'help' });
    expect(m.fakes.help.visible, 'precondition: Help opened over the menu').toBe(true);
    expect(m.frames.menuPlace(), 'precondition: the menu is covered').toBe('covered');
    m.menu.handleMenuPointer({ kind: 'pick', key: 'profile' });
    expect(m.fakes.profile.show).not.toHaveBeenCalled();
    m.fakes.help.hide();
    m.frames.syncStack();
    expect(m.frames.menuPlace(), 'precondition: the menu is on top again').toBe('top');
    m.menu.handleMenuPointer({ kind: 'pick', key: 'profile' });
    expect(m.fakes.profile.show.mock.calls).toEqual([['name']]);
  });

  // --- 4. the badge --------------------------------------------------------------------------

  // KILLS: followRequestBadge repainting without a flip
  it('followRequestBadge repaints an open menu on a flip and not on the same value', async () => {
    const m = await fresh();
    m.menu.openMenu();
    m.fakes.menu.render.mockClear();
    m.menu.followRequestBadge(false);
    expect(m.fakes.menu.render, 'the first value is no flip').not.toHaveBeenCalled();
    m.menu.followRequestBadge(true);
    expect(m.fakes.menu.render).toHaveBeenCalledTimes(1);
  });

  // KILLS: followRequestBadge not storing the value (every true repaints)
  it('followRequestBadge stores each flip: the same value again repaints nothing, the next flip repaints', async () => {
    const m = await fresh();
    m.menu.openMenu();
    m.fakes.menu.render.mockClear();
    m.menu.followRequestBadge(true);
    m.menu.followRequestBadge(true);
    expect(m.fakes.menu.render).toHaveBeenCalledTimes(1);
    m.menu.followRequestBadge(false);
    expect(m.fakes.menu.render).toHaveBeenCalledTimes(2);
  });

  // KILLS: followRequestBadge repainting a hidden menu, or storing only while the menu shows
  it('followRequestBadge with the menu hidden repaints nothing and still stores the flip', async () => {
    const m = await fresh();
    m.menu.followRequestBadge(true);
    expect(m.fakes.menu.render).not.toHaveBeenCalled();
    m.menu.openMenu();
    m.fakes.menu.render.mockClear();
    m.menu.followRequestBadge(true);
    expect(m.fakes.menu.render, 'the flip was stored while hidden').not.toHaveBeenCalled();
    m.menu.followRequestBadge(false);
    expect(m.fakes.menu.render, 'control: a flip repaints').toHaveBeenCalledTimes(1);
  });

  // --- 5. the sign-in gate -------------------------------------------------------------------

  it('a withheld join shows the sign-in screen in the menu frame: its title, one row naming the provider and its standing line', async () => {
    const m = await fresh({ offer: true });
    m.menu.applySignInGate({ kind: 'account-required' });
    expect(m.fakes.menu.visible).toBe(true);
    expect(m.frames.menuPlace()).toBe('top');
    expect(lastVm(m)?.title).toBe(m.i18n.t('claim.gate.signIn.title'));
    expect(lastVm(m)?.labels).toEqual({ signIn: signInLabel(m) });
    expect(lastVm(m)?.feedback).toEqual({ kind: 'info', text: m.i18n.t('claim.gate.signIn.body') });
  });

  it('an ownership refusal shows the not-owned screen with the sign-in and store rows', async () => {
    const m = await fresh({ offer: true });
    m.menu.applySignInGate({ kind: 'account-required' });
    m.menu.applySignInGate({ kind: 'ownership-refused' });
    expect(lastVm(m)?.title).toBe(m.i18n.t('claim.gate.notOwned.title'));
    expect(lastVm(m)?.labels).toEqual({
      signIn: signInLabel(m),
      store: m.i18n.t('claim.gate.store.title'),
    });
    expect(lastVm(m)?.feedback).toEqual({
      kind: 'error',
      text: m.i18n.t('claim.gate.notOwned.body'),
    });
  });

  it('a failed sign-in puts its line on the gate', async () => {
    const m = await fresh({ offer: true });
    m.menu.applySignInGate({ kind: 'account-required' });
    m.menu.applySignInGate({ kind: 'sign-in-failed', reason: 'sign-in-rejected' });
    expect(lastVm(m)?.feedback).toEqual({
      kind: 'error',
      text: m.i18n.t('claim.signInFailed.rejected'),
    });
  });

  // KILLS: showSignInGate's once-per-line announce dropped or always on
  it('the gate`s standing line is announced once per new line, not again on a repaint', async () => {
    const m = await fresh({ offer: true });
    const body = m.i18n.t('claim.gate.signIn.body');
    const notOwned = m.i18n.t('claim.gate.notOwned.body');
    m.menu.applySignInGate({ kind: 'account-required' });
    hear(m);
    expect(saidCount(m, body), 'said once the gate is up').toBe(1);
    m.menu.showSignInGate();
    hear(m);
    expect(saidCount(m, body), 'a repaint says nothing').toBe(1);
    m.menu.applySignInGate({ kind: 'ownership-refused' });
    hear(m);
    expect(saidCount(m, notOwned), 'a new line, once').toBe(1);
    m.menu.applySignInGate({ kind: 'ownership-refused' });
    hear(m);
    expect(saidCount(m, notOwned), 'the same line again says nothing').toBe(1);
  });

  // KILLS: showSignInGate's identity guard dropped (a frame over nothing before the first join)
  it('showSignInGate shows nothing before the identity is known, and the gate once it is', async () => {
    const m = await fresh({ offer: true, identity: '' });
    m.menu.applySignInGate({ kind: 'account-required' });
    expect(m.fakes.menu.show).not.toHaveBeenCalled();
    expect(m.menu.menuState.gate).toBeUndefined();
    m.session.adoptIdentity(ME);
    m.menu.showSignInGate();
    expect(m.fakes.menu.visible, 'control: with an identity the gate shows').toBe(true);
    expect(m.menu.menuState.gate).toBeDefined();
  });

  // KILLS: a gate with no view that shows a menu, or reports nothing / on another channel
  it('a refusal toward a build with no sign-in offer opens no menu and reports the not-owned line on the connect-failure channel', async () => {
    consoleErrorExpected = true;
    const m = await fresh();
    m.menu.applySignInGate({ kind: 'ownership-refused' });
    const line = m.i18n.t('claim.gate.notOwned.title');
    expect(m.fakes.menu.show).not.toHaveBeenCalled();
    expect(m.feedback.worldHints).toEqual([{ kind: 'connect-failure', text: line }]);
    expect(console.error).toHaveBeenCalledWith('[status]', line);
  });

  // KILLS: a gate opened over another frame without closing it first
  it('the gate raised while Help is open closes every frame first and is then the top frame', async () => {
    const m = await fresh({ offer: true });
    m.screens.openHelp();
    expect(m.fakes.help.visible, 'precondition: Help is open').toBe(true);
    const before = m.frames.contextStack;
    m.menu.applySignInGate({ kind: 'account-required' });
    expect(m.stacks).toEqual([[before, popToBase(before)]]);
    expect(m.fakes.help.visible).toBe(false);
    expect(m.fakes.menu.visible).toBe(true);
    expect(topFrame(m)).toEqual({ kind: 'screen', id: 'menuView' });
    m.menu.showSignInGate();
    expect(m.stacks, 'a repaint on top closes nothing').toHaveLength(1);
  });

  // KILLS: a lowering that leaves the menu in gate mode, or never forgets the said line
  it('a join lowers the gate to the ordinary menu state, and a gate raised again says its line again', async () => {
    const m = await fresh({ offer: true });
    const body = m.i18n.t('claim.gate.signIn.body');
    m.menu.applySignInGate({ kind: 'account-required' });
    hear(m);
    expect(saidCount(m, body), 'precondition: said once').toBe(1);
    m.menu.applySignInGate({ kind: 'joined' });
    expect(m.fakes.menu.visible).toBe(false);
    expect(m.menu.menuState.gate).toBeUndefined();
    expect(m.frames.menuPlace()).toBe('absent');
    hear(m);
    m.menu.applySignInGate({ kind: 'account-required' });
    hear(m);
    expect(saidCount(m, body)).toBe(2);
  });

  // KILLS: lowerSignInGate's menuState.gate === undefined guard dropped
  it('a gate lowering with the ordinary menu open leaves that menu open', async () => {
    const m = await fresh({ offer: true });
    m.menu.openMenu();
    press(m, 'Down');
    m.menu.applySignInGate({ kind: 'joined' });
    expect(m.fakes.menu.hide).not.toHaveBeenCalled();
    expect(m.fakes.menu.visible).toBe(true);
    expect(m.menu.menuState.nav.item).toBe('bag');
  });

  // KILLS: holdSignInGate closing the gate instead of answering B
  it('holdSignInGate with the gate on top answers B: the stays line, and nothing closes', async () => {
    const m = await fresh({ offer: true });
    m.menu.applySignInGate({ kind: 'account-required' });
    const stays = m.i18n.t('claim.gate.stays');
    m.menu.holdSignInGate();
    expect(m.fakes.menu.hide).not.toHaveBeenCalled();
    expect(m.fakes.menu.visible).toBe(true);
    expect(lastVm(m)?.feedback).toEqual({ kind: 'info', text: stays });
    expect(saidCount(m, stays)).toBe(1);
  });

  // KILLS: holdSignInGate answering B while another frame covers the gate
  it('holdSignInGate with Help over the gate closes Help and leaves the gate on top', async () => {
    const m = await fresh({ offer: true });
    m.menu.applySignInGate({ kind: 'account-required' });
    m.screens.openHelp();
    expect(m.frames.menuPlace(), 'precondition: Help covers the gate').toBe('covered');
    m.menu.holdSignInGate();
    expect(m.fakes.help.visible).toBe(false);
    expect(m.fakes.menu.visible).toBe(true);
    expect(m.frames.menuPlace()).toBe('top');
    expect(m.menu.menuState.gate).toBeDefined();
  });

  // --- 6. the world gate -----------------------------------------------------------------------

  // KILLS: the world gate's view gated on the inverted host read (no view with world access)
  it('with world access a world gate shows its view in the menu frame', async () => {
    const m = await fresh({ host: EN_WORLD });
    m.menu.applyWorldGate({ kind: 'unreachable' });
    expect(m.fakes.menu.visible).toBe(true);
    expect(lastVm(m)?.title).toBe(m.i18n.t('world.gate.check.title'));
    expect(lastVm(m)?.labels).toEqual({ signIn: m.i18n.t('world.gate.retry.row') });
    expect(lastVm(m)?.feedback).toEqual({
      kind: 'error',
      text: m.i18n.t('world.gate.unreachable.body'),
    });
    expect(m.feedback.worldHints).toEqual([]);
  });

  // KILLS: the sign-in gate's view taking precedence over a world gate's
  it('with world access and both gates up the world gate`s view shows', async () => {
    const m = await fresh({ offer: true, host: EN_WORLD });
    m.menu.applySignInGate({ kind: 'account-required' });
    m.menu.applyWorldGate({ kind: 'unreachable' });
    expect(m.menu.signInGateView()?.title).toBe(m.i18n.t('world.gate.check.title'));
    expect(m.menu.menuState.gate?.title).toBe(m.i18n.t('world.gate.check.title'));
  });

  // KILLS: a gate time written in a fixed or the page's locale instead of the host's
  it('the moved line writes its time in the host`s locale', async () => {
    const m = await fresh({ host: FR_WORLD });
    const fr = gateTime('fr', MOVED_AT);
    expect(fr, 'fixture: the two locales write the time differently').not.toBe(
      gateTime('en', MOVED_AT),
    );
    m.menu.applyWorldGate({ kind: 'moved', movedAtMs: MOVED_AT });
    expect(lastVm(m)?.title).toBe(m.i18n.t('world.gate.moved.title'));
    expect(lastVm(m)?.feedback).toEqual({
      kind: 'info',
      text: m.i18n.tf('world.gate.moved.body', { time: fr }),
    });
  });

  // KILLS: a world gate shown with no world access, or its status line dropped
  it('without world access an unreachable world shows no view and reports its status line', async () => {
    consoleErrorExpected = true;
    const m = await fresh({ host: EN_HOST });
    m.menu.applyWorldGate({ kind: 'unreachable' });
    expect(m.menu.signInGateView()).toBeUndefined();
    expect(m.fakes.menu.show).not.toHaveBeenCalled();
    expect(m.feedback.worldHints).toEqual([
      { kind: 'connect-failure', text: m.i18n.t('world.gate.unreachable.body') },
    ]);
  });

  // KILLS: the status line's time written in another locale than the host's
  it('without world access a moved character reports the moved line with its time in the host`s locale', async () => {
    consoleErrorExpected = true;
    const m = await fresh({ host: FR_NO_WORLD });
    m.menu.applyWorldGate({ kind: 'moved', movedAtMs: MOVED_AT });
    expect(m.fakes.menu.show).not.toHaveBeenCalled();
    expect(m.feedback.worldHints).toEqual([
      {
        kind: 'connect-failure',
        text: m.i18n.tf('world.gate.moved.body', { time: gateTime('fr', MOVED_AT) }),
      },
    ]);
  });

  // KILLS: applyWorldGate's same-state early return dropped
  it('a world gate step that changes nothing repaints nothing; one that changes repaints', async () => {
    const m = await fresh({ host: EN_WORLD });
    m.menu.applyWorldGate({ kind: 'moved', movedAtMs: MOVED_AT });
    m.fakes.menu.render.mockClear();
    m.menu.applyWorldGate({ kind: 'joined' });
    expect(m.fakes.menu.render, 'joined keeps the moved gate as it is').not.toHaveBeenCalled();
    m.menu.applyWorldGate({ kind: 'unreachable' });
    expect(m.fakes.menu.render, 'control: a change repaints').toHaveBeenCalled();
  });

  // KILLS: syncGateFrame lowering the frame while one gate is still up
  it('the sign-in gate lowering while the world gate is up leaves the world gate shown', async () => {
    const m = await fresh({ offer: true, host: EN_WORLD });
    m.menu.applySignInGate({ kind: 'account-required' });
    m.menu.applyWorldGate({ kind: 'unreachable' });
    m.menu.applySignInGate({ kind: 'joined' });
    expect(m.fakes.menu.visible).toBe(true);
    expect(m.menu.menuState.gate?.title).toBe(m.i18n.t('world.gate.check.title'));
  });

  // --- 7. lowerGateOnJoin ----------------------------------------------------------------------

  // KILLS: the own-row guard dropped, or read off another player's row
  it('lowerGateOnJoin does nothing until the own player row is in the store, then lowers the gate', async () => {
    const m = await fresh({ offer: true });
    m.menu.applySignInGate({ kind: 'account-required' });
    m.session.store.upsertPlayer(player(PEER, 8n));
    m.menu.lowerGateOnJoin();
    expect(m.fakes.menu.visible, 'a bystander row lowers nothing').toBe(true);
    expect(m.menu.menuState.gate).toBeDefined();
    m.session.store.upsertPlayer(player(ME, 7n));
    m.menu.lowerGateOnJoin();
    expect(m.fakes.menu.visible).toBe(false);
    expect(m.menu.menuState.gate).toBeUndefined();
  });

  // KILLS: the identity === '' guard dropped (a row keyed '' lowers a gate before the first join)
  it('lowerGateOnJoin does nothing while the identity is empty', async () => {
    const m = await fresh({ offer: true, identity: '' });
    m.menu.applySignInGate({ kind: 'account-required' });
    m.session.store.upsertPlayer(player('', 9n));
    m.menu.lowerGateOnJoin();
    m.session.adoptIdentity(ME);
    m.menu.showSignInGate();
    expect(m.fakes.menu.visible, 'the gate is still raised').toBe(true);
    expect(m.menu.menuState.gate).toBeDefined();
  });

  // KILLS: a joined event sent to the hidden sign-in gate (it repaints the world gate)
  it('lowerGateOnJoin sends nothing to a gate that is down', async () => {
    const m = await fresh({ host: EN_WORLD });
    m.menu.applyWorldGate({ kind: 'moved', movedAtMs: MOVED_AT });
    m.fakes.menu.render.mockClear();
    m.session.store.upsertPlayer(player(ME, 7n));
    m.menu.lowerGateOnJoin();
    expect(m.fakes.menu.render).not.toHaveBeenCalled();
    expect(m.fakes.menu.visible).toBe(true);
  });

  // KILLS: the world gate never told of the join
  it('lowerGateOnJoin lowers an up world gate', async () => {
    const m = await fresh({ host: EN_WORLD });
    m.menu.applyWorldGate({ kind: 'sign-in-needed' });
    expect(m.fakes.menu.visible, 'precondition: the world gate is up').toBe(true);
    m.session.store.upsertPlayer(player(ME, 7n));
    m.menu.lowerGateOnJoin();
    expect(m.fakes.menu.visible).toBe(false);
    expect(m.menu.menuState.gate).toBeUndefined();
  });

  // KILLS: a join that lowers a gate the world raised on a player who is already in it
  it('lowerGateOnJoin leaves a not-owned gate up on every batch, and an entitled event lowers it rb-190.1', async () => {
    const m = await fresh({ host: EN_WORLD });
    m.session.store.upsertPlayer(player(ME, 7n));
    m.menu.applyWorldGate({ kind: 'not-entitled' });
    m.menu.lowerGateOnJoin();
    m.menu.lowerGateOnJoin();
    expect(m.fakes.menu.visible).toBe(true);
    expect(m.menu.menuState.gate?.title).toBe(m.i18n.t('claim.gate.notOwned.title'));
    m.menu.applyWorldGate({ kind: 'entitled' });
    expect(m.fakes.menu.visible).toBe(false);
    expect(m.menu.menuState.gate).toBeUndefined();
  });

  // KILLS: a hold read off the not-owned phase alone, and one an entitled event does not end
  it.each<readonly [WorldGateEvent['kind'], WorldGateEvent]>([
    ['unreachable', { kind: 'unreachable' }],
    ['refused', { kind: 'refused', reason: '' }],
    ['sign-in-needed', { kind: 'sign-in-needed' }],
  ])('after a not-owned report lowerGateOnJoin leaves a re-check that ended %s up, until an entitled event rb-190.1', async (_kind, event) => {
    const m = await fresh({ host: EN_WORLD });
    m.session.store.upsertPlayer(player(ME, 7n));
    m.menu.applyWorldGate({ kind: 'not-entitled' });
    m.menu.applyWorldGate(event);
    m.menu.lowerGateOnJoin();
    expect(m.fakes.menu.visible).toBe(true);
    expect(m.menu.menuState.gate).toBeDefined();
    m.menu.applyWorldGate({ kind: 'entitled' });
    m.menu.applyWorldGate(event);
    expect(m.fakes.menu.visible, 'control: the same gate raised after it').toBe(true);
    m.menu.lowerGateOnJoin();
    expect(m.fakes.menu.visible, 'control: a join lowers that one').toBe(false);
  });

  // KILLS: a not-owned hold that outlives the moved report
  it.each<readonly [string, readonly WorldGateEvent[]]>([
    ['on its own', []],
    ['after a not-owned report', [{ kind: 'not-entitled' }]],
  ])('a moved report %s stays through a join, and a join lowers the unreachable gate that follows it rb-190.3', async (_name, earlier) => {
    const m = await fresh({ host: EN_WORLD });
    m.session.store.upsertPlayer(player(ME, 7n));
    for (const event of earlier) m.menu.applyWorldGate(event);
    m.menu.applyWorldGate({ kind: 'moved', movedAtMs: MOVED_AT });
    m.menu.lowerGateOnJoin();
    expect(m.fakes.menu.visible).toBe(true);
    expect(m.menu.menuState.gate?.title).toBe(m.i18n.t('world.gate.moved.title'));
    m.menu.applyWorldGate({ kind: 'unreachable' });
    expect(m.fakes.menu.visible, 'precondition: the unreachable gate is up').toBe(true);
    m.menu.lowerGateOnJoin();
    expect(m.fakes.menu.visible).toBe(false);
    expect(m.menu.menuState.gate).toBeUndefined();
  });

  // KILLS: an early return that holds the sign-in gate up with the world's
  it('lowerGateOnJoin lowers the sign-in gate beneath a not-owned world gate rb-190.1', async () => {
    const m = await fresh({ offer: true, host: EN_WORLD });
    m.session.store.upsertPlayer(player(ME, 7n));
    m.menu.applySignInGate({ kind: 'account-required' });
    m.menu.applyWorldGate({ kind: 'not-entitled' });
    m.menu.lowerGateOnJoin();
    expect(m.menu.menuState.gate?.title).toBe(m.i18n.t('claim.gate.notOwned.title'));
    m.menu.applyWorldGate({ kind: 'entitled' });
    expect(m.fakes.menu.visible, 'no gate is left').toBe(false);
  });

  // KILLS: a frame held for a gate's phase where the gate has no view
  it('with a gate up that has no view, an ordinary menu still closes when a battle starts rb-190.1', async () => {
    consoleErrorExpected = true;
    const m = await fresh({ host: EN_HOST });
    m.menu.applyWorldGate({ kind: 'unreachable' });
    expect(m.menu.signInGateView(), 'fixture: the gate has no view').toBeUndefined();
    m.menu.openMenu();
    expect(m.fakes.menu.visible, 'precondition: the ordinary menu is open').toBe(true);
    m.session.store.upsertBattle(ongoingBattle(91n));
    m.frames.reconcileStack();
    expect(m.fakes.menu.visible).toBe(false);
    expect(m.frames.menuPlace()).toBe('absent');
  });

  // --- the gate after the player was removed from the world ------------------------------------

  /** The menu with Profile open over it, as the player who confirmed had it. */
  function openProfileFrame(m: Loaded): void {
    m.menu.openMenu();
    m.menu.applyMenuStep(openStep(m, 'profileView'));
    expect(m.fakes.profile.visible, 'precondition: Profile is open').toBe(true);
  }

  it('with world access a removed report closes the player`s frames and shows its gate on top rb-195.5', async () => {
    const m = await fresh({ host: EN_WORLD });
    openProfileFrame(m);
    m.screens.openHelp();
    m.menu.applyWorldGate({ kind: 'removed' });
    expect(m.fakes.profile.visible).toBe(false);
    expect(m.fakes.help.visible).toBe(false);
    expect(m.fakes.menu.visible).toBe(true);
    expect(topFrame(m)).toEqual({ kind: 'screen', id: 'menuView' });
    expect(lastVm(m)?.title).toBe(m.i18n.t('world.gate.removed.title'));
    expect(lastVm(m)?.labels).toEqual({ signIn: m.i18n.t('world.gate.removed.row') });
    expect(lastVm(m)?.feedback).toEqual({
      kind: 'info',
      text: m.i18n.t('world.gate.removed.body'),
    });
  });

  it('the row of the removed gate runs the connection`s account check once rb-195.5', async () => {
    const m = await fresh({ host: EN_WORLD });
    m.menu.applyWorldGate({ kind: 'removed' });
    expect(m.checkIn, 'nothing before the press').not.toHaveBeenCalled();
    pick(m, 'signIn');
    expect(m.checkIn).toHaveBeenCalledTimes(1);
    expect(m.dispatched).toEqual([]);
  });

  it.each<readonly [string, readonly WorldGateEvent[]]>([
    ['on its own', []],
    ['after a not-owned report', [{ kind: 'not-entitled' }]],
  ])('a removed gate %s stays over batches that hold the own player, and an entitled event lowers it rb-195.5', async (_name, earlier) => {
    const m = await fresh({ host: EN_WORLD });
    m.session.store.upsertPlayer(player(ME, 7n));
    for (const event of earlier) m.menu.applyWorldGate(event);
    m.menu.applyWorldGate({ kind: 'removed' });
    m.menu.lowerGateOnJoin();
    m.menu.lowerGateOnJoin();
    expect(m.fakes.menu.visible).toBe(true);
    expect(m.menu.menuState.gate?.title).toBe(m.i18n.t('world.gate.removed.title'));
    m.menu.applyWorldGate({ kind: 'entitled' });
    expect(m.fakes.menu.visible).toBe(false);
    expect(m.menu.menuState.gate).toBeUndefined();
  });

  // A removal ends the not-owned hold: the world no longer says the account does not own the game.
  it('after a not-owned report and a removal, a join lowers the unreachable gate that follows rb-195.5', async () => {
    const m = await fresh({ host: EN_WORLD });
    m.session.store.upsertPlayer(player(ME, 7n));
    m.menu.applyWorldGate({ kind: 'not-entitled' });
    m.menu.applyWorldGate({ kind: 'removed' });
    m.menu.applyWorldGate({ kind: 'unreachable' });
    expect(m.fakes.menu.visible, 'precondition: the unreachable gate is up').toBe(true);
    m.menu.lowerGateOnJoin();
    expect(m.fakes.menu.visible).toBe(false);
    expect(m.menu.menuState.gate).toBeUndefined();
  });

  it('without world access a removed report closes the player`s frames and says its line with no gate frame rb-195.5', async () => {
    consoleErrorExpected = true;
    const m = await fresh({ host: EN_HOST });
    openProfileFrame(m);
    m.menu.applyWorldGate({ kind: 'removed' });
    expect(m.fakes.profile.visible).toBe(false);
    expect(m.fakes.menu.visible).toBe(false);
    expect(m.frames.menuPlace()).toBe('absent');
    expect(m.menu.signInGateView()).toBeUndefined();
    expect(m.feedback.worldHints).toEqual([
      { kind: 'connect-failure', text: m.i18n.t('world.gate.removed.body') },
    ]);
  });

  it('without world access a repeated removed report closes no frame the player opened since rb-195.5', async () => {
    consoleErrorExpected = true;
    const m = await fresh({ host: EN_HOST });
    openProfileFrame(m);
    m.menu.applyWorldGate({ kind: 'removed' });
    expect(m.fakes.profile.visible, 'precondition: the first report closed it').toBe(false);
    openProfileFrame(m);
    m.menu.applyWorldGate({ kind: 'removed' });
    expect(m.fakes.profile.visible).toBe(true);
    expect(m.fakes.menu.visible).toBe(true);
  });

  // --- round 2: review gaps --------------------------------------------------------------------

  // KILLS: showgate-noview-swap (the not-owned line tried before the world's status line)
  it('with no view and both gates up, the world`s status line is what gets reported', async () => {
    consoleErrorExpected = true;
    const m = await fresh({ host: EN_HOST });
    m.menu.applyWorldGate({ kind: 'unreachable' });
    m.menu.applySignInGate({ kind: 'account-required' });
    expect(m.menu.signInGateView(), 'fixture: no gate has a view').toBeUndefined();
    const line = m.i18n.t('world.gate.unreachable.body');
    expect(m.feedback.worldHints).toEqual([{ kind: 'connect-failure', text: line }]);
    expect(console.error).toHaveBeenLastCalledWith('[status]', line);
  });

  // KILLS: lower-battle (the lowered menu state stamped read-only from the battle base)
  it('a gate lowered while the base is a battle leaves the ordinary menu state not read-only', async () => {
    const m = await fresh({ offer: true });
    m.session.store.upsertBattle(ongoingBattle(91n));
    m.frames.syncStack();
    m.menu.applySignInGate({ kind: 'account-required' });
    expect(m.menu.menuState.gate, 'precondition: the gate is up').toBeDefined();
    expect(m.frames.contextStack[0].kind, 'fixture: the base is the battle').toBe('battle');
    m.menu.applySignInGate({ kind: 'joined' });
    expect(m.menu.menuState.gate).toBeUndefined();
    expect(m.menu.menuState.battle).toBe(false);
  });

  // KILLS: hold-always-B (a closed gate frame answered with B instead of shown again)
  it('holdSignInGate with the gate up and its frame closed shows the gate again', async () => {
    const m = await fresh({ offer: true });
    m.menu.applySignInGate({ kind: 'account-required' });
    m.fakes.menu.hide();
    m.frames.syncStack();
    expect(m.frames.menuPlace(), 'precondition: the frame is closed').toBe('absent');
    m.menu.holdSignInGate();
    expect(m.fakes.menu.visible).toBe(true);
    expect(m.frames.menuPlace()).toBe('top');
    expect(m.menu.menuState.feedback, 'no B: the stays line is not up').toEqual({ kind: 'none' });
  });

  // KILLS: join-world-first (the world gate lowered first, so the sign-in screen shows again)
  it('one join with both gates up lowers them without saying the sign-in line again', async () => {
    const m = await fresh({ offer: true, host: EN_WORLD });
    const body = m.i18n.t('claim.gate.signIn.body');
    expect(body, 'fixture: the two gates` lines differ').not.toBe(
      m.i18n.t('world.gate.signIn.body'),
    );
    m.menu.applySignInGate({ kind: 'account-required' });
    hear(m);
    m.menu.applyWorldGate({ kind: 'sign-in-needed' });
    hear(m);
    expect(saidCount(m, body), 'precondition: said once as the gate came up').toBe(1);
    m.session.store.upsertPlayer(player(ME, 7n));
    m.menu.lowerGateOnJoin();
    hear(m);
    expect(saidCount(m, body)).toBe(1);
    expect(m.fakes.menu.visible).toBe(false);
  });

  // KILLS: openMenu-render-order (the view shown before it is painted)
  it('openMenu paints the menu view before it shows it', async () => {
    const m = await fresh();
    m.menu.openMenu();
    const [rendered] = m.fakes.menu.render.mock.invocationCallOrder;
    const [shown] = m.fakes.menu.show.mock.invocationCallOrder;
    expect(rendered).toBeDefined();
    expect(shown).toBeDefined();
    expect(rendered).toBeLessThan(shown!);
  });

  // KILLS: the hidden-sign-in-gate guard dropped (a world sign-in gate reports the not-owned line)
  it('with only a world gate asking for a sign-in and no world access nothing is reported', async () => {
    consoleErrorExpected = true;
    const m = await fresh({ host: EN_HOST });
    m.menu.applyWorldGate({ kind: 'sign-in-needed' });
    expect(m.feedback.worldHints).toEqual([]);
    expect(console.error).not.toHaveBeenCalled();
    expect(m.fakes.menu.show).not.toHaveBeenCalled();
    m.menu.applySignInGate({ kind: 'account-required' });
    expect(m.feedback.worldHints, 'control: an up sign-in gate reports its line').toEqual([
      { kind: 'connect-failure', text: m.i18n.t('claim.gate.notOwned.title') },
    ]);
  });
});

describe('shell/menu: the door of a server that has a password', () => {
  const TYPED = ` ${['open', 'sesame'].join(' ')} `;
  const ASKS: readonly DoorWhy[] = ['required', 'wrong', 'locked'];
  const RETRIES: readonly DoorWhy[] = ['busy', 'closed', 'refused', 'away'];

  /** The door's gate up after the answer `why`, the field holding `typed`. */
  async function atDoor(why: DoorWhy, typed: string, opts: FreshOptions = {}): Promise<Loaded> {
    const m = await fresh({ identity: '', ...opts });
    m.fakes.menu.takeEntry.mockReturnValue(typed);
    m.menu.applyWorldGate({ kind: 'door', why });
    expect(m.fakes.menu.visible, 'precondition: the door`s gate is up').toBe(true);
    return m;
  }

  it.each<readonly [string, MenuHost]>([
    ['no world access', EN_HOST],
    ['world access', EN_WORLD],
  ])('with %s the door`s gate shows before the identity is known acs-18.1', async (_name, host) => {
    const m = await atDoor('required', '', { host });
    expect(m.frames.menuPlace()).toBe('top');
    expect(lastVm(m)?.title).toBe(m.i18n.t('world.gate.door.title'));
    expect(lastVm(m)?.entry).toEqual({ label: m.i18n.t('world.gate.door.field'), row: 'door' });
    expect(lastVm(m)?.feedback).toEqual({
      kind: 'info',
      text: m.i18n.t('world.gate.door.required.body'),
    });
  });

  it.each(
    ASKS,
  )('A on the door row after %s knocks once with the text as typed acs-18.1', async (why) => {
    const m = await atDoor(why, TYPED);
    press(m, 'A');
    expect(m.knock.mock.calls).toEqual([[TYPED]]);
    expect(m.fakes.menu.takeEntry).toHaveBeenCalledTimes(1);
  });

  it('a pointer pick of the door row knocks once with the text as typed acs-18.1', async () => {
    const m = await atDoor('required', TYPED);
    m.menu.handleMenuPointer({ kind: 'pick', key: 'door' });
    expect(m.knock.mock.calls).toEqual([[TYPED]]);
  });

  it('a password of spaces alone is sent exactly as typed acs-18.1', async () => {
    const blank = ' '.repeat(8);
    const m = await atDoor('required', blank);
    press(m, 'A');
    expect(m.knock.mock.calls, 'control: spaces are a password').toEqual([[blank]]);
    expect(m.fakes.menu.focusEntry, 'control: the field is not empty').not.toHaveBeenCalled();
  });

  it('a press on the door row runs no account check and starts no sign-in acs-18.3', async () => {
    const m = await atDoor('required', TYPED, { host: EN_WORLD, offer: true });
    press(m, 'A');
    expect(m.knock, 'control: the press knocks').toHaveBeenCalledTimes(1);
    expect(m.checkIn).not.toHaveBeenCalled();
    expect(m.dispatched).toEqual([]);
  });

  it.each(
    ASKS,
  )('a press with an empty field after %s knocks at nothing and focuses the field acs-18.2', async (why) => {
    const m = await atDoor(why, '');
    press(m, 'A');
    expect(m.knock).not.toHaveBeenCalled();
    expect(m.fakes.menu.focusEntry).toHaveBeenCalledTimes(1);
  });

  it.each(
    RETRIES,
  )('a press after %s knocks once with no password and takes no text acs-18.2', async (why) => {
    const m = await atDoor(why, TYPED);
    press(m, 'A');
    expect(m.knock).toHaveBeenCalledTimes(1);
    expect(m.knock.mock.calls[0]?.[0]).toBeUndefined();
    expect(m.fakes.menu.takeEntry).not.toHaveBeenCalled();
  });

  it.each<DoorWhy>([
    'wrong',
    'busy',
  ])('a press while a knock is in flight after %s knocks no more and leaves the text acs-18.2', async (why) => {
    const m = await atDoor(why, TYPED);
    m.menu.applyWorldGate({ kind: 'door-asked' });
    press(m, 'A');
    m.menu.handleMenuPointer({ kind: 'pick', key: 'door' });
    expect(m.knock).not.toHaveBeenCalled();
    expect(m.fakes.menu.takeEntry).not.toHaveBeenCalled();
    m.menu.applyWorldGate({ kind: 'door', why });
    press(m, 'A');
    expect(m.knock, 'control: once the door answered a press knocks').toHaveBeenCalledTimes(1);
  });

  it.each([...ASKS, ...RETRIES])('the %s answer alone never knocks acs-18.2', async (why) => {
    const m = await atDoor(why, TYPED);
    m.menu.renderMenu();
    m.menu.showSignInGate();
    expect(m.knock).not.toHaveBeenCalled();
    press(m, 'A');
    expect(m.knock, 'control: a press knocks').toHaveBeenCalledTimes(1);
  });

  it('a door that lets the tab in hides the gate and leaves the ordinary menu acs-18.1', async () => {
    const m = await atDoor('required', TYPED);
    expect(m.menu.menuState.gate, 'precondition: the gate holds the menu').toBeDefined();
    m.menu.applyWorldGate({ kind: 'door-asked' });
    m.menu.applyWorldGate({ kind: 'door-passed' });
    expect(m.fakes.menu.visible).toBe(false);
    expect(m.frames.menuPlace()).toBe('absent');
    expect(m.menu.menuState.gate).toBeUndefined();
  });

  it.each([
    ...ASKS,
    ...RETRIES,
  ])('the line of a %s answer is announced once acs-18.2', async (why) => {
    const m = await atDoor(why, '');
    const line = m.i18n.t(`world.gate.door.${why}.body`);
    hear(m);
    expect(saidCount(m, line)).toBe(1);
    m.menu.showSignInGate();
    hear(m);
    expect(saidCount(m, line), 'a repaint says nothing').toBe(1);
  });

  it('a second wrong answer is announced again, after the asking line acs-18.2', async () => {
    const m = await atDoor('wrong', TYPED);
    hear(m);
    m.menu.applyWorldGate({ kind: 'door-asked' });
    hear(m);
    m.menu.applyWorldGate({ kind: 'door', why: 'wrong' });
    hear(m);
    const wrong = m.i18n.t('world.gate.door.wrong.body');
    const asking = m.i18n.t('world.gate.door.asking');
    const said = spoken(m).filter((s) => s === wrong || s === asking);
    expect(said).toEqual([wrong, asking, wrong]);
  });

  // KILLS: a line held to be a repeat because it is the one last heard
  it('a second wrong answer that comes before the asking line was said is heard once acs-18.2', async () => {
    const m = await atDoor('wrong', TYPED);
    const wrong = m.i18n.t('world.gate.door.wrong.body');
    expect(hear(m), 'precondition: the first answer was heard').toEqual([LABEL, wrong]);
    m.menu.applyWorldGate({ kind: 'door-asked' });
    clock.now += COALESCE_WINDOW_MS / 2;
    m.menu.applyWorldGate({ kind: 'door', why: 'wrong' });
    expect(hear(m)).toEqual([wrong]);
  });

  describe('with the console watched', () => {
    const METHODS = ['log', 'info', 'warn', 'error', 'debug'] as const;

    beforeEach(() => {
      for (const method of METHODS) vi.spyOn(console, method).mockImplementation(() => {});
    });

    it.each(
      ASKS,
    )('a knock from the %s prompt leaves the password in no console line, announcement, menu state, view model or storage acs-18.3', async (why) => {
      const m = await atDoor(why, TYPED);
      press(m, 'A');
      m.menu.applyWorldGate({ kind: 'door-asked' });
      m.menu.applyWorldGate({ kind: 'door', why: 'wrong' });
      hear(m);
      expect(m.knock.mock.calls, 'control: the knock carried it').toEqual([[TYPED]]);
      for (const method of METHODS) expect(console[method], method).not.toHaveBeenCalled();
      const word = TYPED.trim();
      expect(JSON.stringify(m.announce.mock.calls)).not.toContain(word);
      expect(JSON.stringify(m.menu.menuState)).not.toContain(word);
      expect(JSON.stringify(m.menu.signInGateView())).not.toContain(word);
      expect(JSON.stringify(m.fakes.menu.render.mock.calls)).not.toContain(word);
      expect(JSON.stringify(m.feedback.errorRing.snapshot())).not.toContain(word);
      const stored = [localStorage, sessionStorage].flatMap((area) =>
        Array.from({ length: area.length }, (_, i) => {
          const key = area.key(i) ?? '';
          return `${key}=${area.getItem(key) ?? ''}`;
        }),
      );
      expect(stored.join('\n')).not.toContain(word);
    });
  });
});

describe('shell/menu: the host notice beside the gate', () => {
  const NOTICE = 'host-notice-sentinel';

  it.each<
    readonly [string, WorldGateEvent, 'world.gate.door.required.body' | 'world.gate.signIn.body']
  >([
    ['door', { kind: 'door', why: 'required' }, 'world.gate.door.required.body'],
    ['sign-in gate', { kind: 'sign-in-needed' }, 'world.gate.signIn.body'],
  ])('on the %s the notice shows in its own line and the gate keeps its sentence acs-18.5', async (_name, event, body) => {
    const m = await fresh({ host: EN_WORLD });
    m.feedback.setWorldHint('privacy-notice', NOTICE);
    m.menu.standHostNotice(NOTICE);
    m.menu.applyWorldGate(event);
    expect(m.feedback.hintOnMenu(), 'fixture: the notice stands as the menu`s hint').toBe(NOTICE);
    m.menu.renderMenu();
    expect(lastVm(m)?.notice).toBe(NOTICE);
    expect(lastVm(m)?.feedback).toEqual({ kind: 'info', text: m.i18n.t(body) });
  });

  it('a notice that comes while the gate is up repaints it acs-18.5', async () => {
    const m = await fresh({ host: EN_WORLD });
    m.menu.applyWorldGate({ kind: 'sign-in-needed' });
    expect(lastVm(m)?.notice, 'no notice yet').toBeUndefined();
    m.fakes.menu.render.mockClear();
    m.menu.standHostNotice(NOTICE);
    expect(m.fakes.menu.render).toHaveBeenCalled();
    expect(lastVm(m)?.notice).toBe(NOTICE);
  });

  it('another standing hint replaces the gate`s sentence and leaves the notice acs-18.5', async () => {
    const m = await fresh({ host: EN_WORLD });
    m.menu.standHostNotice(NOTICE);
    m.menu.applyWorldGate({ kind: 'sign-in-needed' });
    m.feedback.setWorldHint('connect-failure', 'hint-sentinel');
    m.menu.renderMenu();
    expect(lastVm(m)?.feedback).toEqual({ kind: 'error', text: 'hint-sentinel' });
    expect(lastVm(m)?.notice).toBe(NOTICE);
  });

  it('outside the gate there is no notice line and the notice, as a hint, replaces the menu`s own line acs-18.5', async () => {
    const m = await fresh();
    m.menu.standHostNotice(NOTICE);
    m.feedback.setWorldHint('privacy-notice', NOTICE);
    m.menu.openMenu();
    m.menu.renderMenu();
    expect(lastVm(m)?.notice).toBeUndefined();
    expect(lastVm(m)?.feedback).toEqual({ kind: 'error', text: NOTICE });
  });

  describe('as a listener hears it', () => {
    it.each<
      readonly [string, WorldGateEvent, 'world.gate.door.required.body' | 'world.gate.signIn.body']
    >([
      ['door', { kind: 'door', why: 'required' }, 'world.gate.door.required.body'],
      ['sign-in gate', { kind: 'sign-in-needed' }, 'world.gate.signIn.body'],
    ])('the %s`s line is heard with the notice after the frame`s own label acs-18.5', async (_name, event, body) => {
      const m = await fresh({ host: EN_WORLD });
      const line = m.i18n.t(body);
      m.menu.standHostNotice(NOTICE);
      m.menu.applyWorldGate(event);
      expect(spoken(m), 'nothing as the gate opens').toEqual([]);
      expect(hear(m)).toEqual([LABEL, `${line} ${NOTICE}`]);
      expect(spoken(m)).toEqual([LABEL, `${line} ${NOTICE}`]);
    });

    it('the line is heard with the notice also when the notice was just said as a hint acs-18.5', async () => {
      const m = await fresh({ host: EN_WORLD });
      m.feedback.setWorldHint('privacy-notice', NOTICE);
      m.menu.standHostNotice(NOTICE);
      m.menu.applyWorldGate({ kind: 'sign-in-needed' });
      expect(hear(m)).toEqual([LABEL, `${m.i18n.t('world.gate.signIn.body')} ${NOTICE}`]);
    });

    it('the second line of a page is heard without the notice acs-18.5', async () => {
      const m = await fresh({ identity: '' });
      const first = m.i18n.t('world.gate.door.required.body');
      const wrong = m.i18n.t('world.gate.door.wrong.body');
      m.menu.standHostNotice(NOTICE);
      m.menu.applyWorldGate({ kind: 'door', why: 'required' });
      expect(hear(m), 'precondition: the first line carried it').toEqual([
        LABEL,
        `${first} ${NOTICE}`,
      ]);
      m.menu.applyWorldGate({ kind: 'door', why: 'wrong' });
      expect(hear(m)).toEqual([wrong]);
      expect(spoken(m)).toEqual([LABEL, `${first} ${NOTICE}`, wrong]);
    });

    it('a notice heard at the door is not heard again at the sign-in gate after it acs-18.5', async () => {
      const m = await fresh({ host: EN_WORLD });
      m.menu.standHostNotice(NOTICE);
      m.menu.applyWorldGate({ kind: 'door', why: 'required' });
      expect(hear(m), 'precondition: heard at the door').toEqual([
        LABEL,
        `${m.i18n.t('world.gate.door.required.body')} ${NOTICE}`,
      ]);
      m.menu.applyWorldGate({ kind: 'door-passed' });
      hear(m);
      m.announce.mockClear();
      m.menu.standHostNotice(NOTICE);
      m.menu.applyWorldGate({ kind: 'sign-in-needed' });
      const line = m.i18n.t('world.gate.signIn.body');
      expect(hear(m)).toEqual([LABEL, line]);
      expect(spoken(m)).toEqual([LABEL, line]);
    });

    it('a repaint of a line heard with the notice says nothing acs-18.5', async () => {
      const m = await fresh({ identity: '' });
      m.menu.standHostNotice(NOTICE);
      m.menu.applyWorldGate({ kind: 'door', why: 'required' });
      expect(hear(m), 'precondition: heard once').toEqual([
        LABEL,
        `${m.i18n.t('world.gate.door.required.body')} ${NOTICE}`,
      ]);
      m.announce.mockClear();
      m.menu.showSignInGate();
      m.menu.showSignInGate();
      expect(hear(m)).toEqual([]);
      expect(spoken(m)).toEqual([]);
    });

    it('a notice that comes after the line was said says nothing by itself and is heard with the next line acs-18.5', async () => {
      const m = await fresh({ host: EN_WORLD });
      const next = m.i18n.t('world.gate.unreachable.body');
      m.menu.applyWorldGate({ kind: 'sign-in-needed' });
      expect(hear(m), 'precondition: the gate is open').toEqual([
        LABEL,
        m.i18n.t('world.gate.signIn.body'),
      ]);
      m.announce.mockClear();
      m.menu.standHostNotice(NOTICE);
      m.menu.showSignInGate();
      expect(hear(m), 'control: the notice and a repaint say nothing').toEqual([]);
      expect(spoken(m), 'control: nor hand anything over').toEqual([]);
      m.menu.applyWorldGate({ kind: 'unreachable' });
      expect(hear(m)).toEqual([`${next} ${NOTICE}`]);
    });

    it('with no notice only the line and the frame`s label are said acs-18.5', async () => {
      const m = await fresh({ identity: '' });
      m.menu.applyWorldGate({ kind: 'door', why: 'required' });
      const line = m.i18n.t('world.gate.door.required.body');
      expect(hear(m), 'the line is heard after the label').toEqual([LABEL, line]);
      expect(spoken(m)).toEqual([LABEL, line]);
    });

    // KILLS: a gate's line handed straight to the live region, where the frame's label replaces it
    it.each<
      readonly [string, (m: Loaded) => void, 'claim.gate.notOwned.body' | 'claim.gate.signIn.body']
    >([
      [
        'the world`s not-owned gate',
        (m) => m.menu.applyWorldGate({ kind: 'not-entitled' }),
        'claim.gate.notOwned.body',
      ],
      [
        'the sign-in gate',
        (m) => m.menu.applySignInGate({ kind: 'account-required' }),
        'claim.gate.signIn.body',
      ],
    ])('%s hands its line over once, a coalescing window or more after the frame`s label rb-190.5', async (_name, raise, body) => {
      const m = await fresh({ offer: true, host: EN_WORLD });
      raise(m);
      expect(spoken(m), 'nothing as the gate opens').toEqual([]);
      hear(m);
      expect(spoken(m)).toEqual([LABEL, m.i18n.t(body)]);
      const [labelAt, lineAt] = m.announce.mock.calls.map((c) => c[1]);
      expect((lineAt ?? 0) - (labelAt ?? 0)).toBeGreaterThanOrEqual(COALESCE_WINDOW_MS);
    });

    // KILLS: a replaced line still said, and a notice dropped with the line it was queued beside
    it('a line that changes before it was said is not heard; the new one is, once, with the host notice rb-190.5', async () => {
      const m = await fresh({ host: EN_WORLD });
      m.menu.standHostNotice(NOTICE);
      m.menu.applyWorldGate({ kind: 'sign-in-needed' });
      m.menu.applyWorldGate({ kind: 'unreachable' });
      expect(hear(m)).toEqual([LABEL, `${m.i18n.t('world.gate.unreachable.body')} ${NOTICE}`]);
      expect(hear(m), 'and nothing more').toEqual([]);
    });

    // KILLS: a line remembered as said when it was only queued (a reconnect drops it for good)
    it.each<readonly [string, string | undefined]>([
      ['without the host notice', undefined],
      ['with the host notice', NOTICE],
    ])('a line whose queued notice a reconnect dropped is heard after the gate shows again, %s rb-190.5', async (_name, notice) => {
      const m = await fresh({ host: EN_WORLD });
      if (notice !== undefined) m.menu.standHostNotice(notice);
      m.menu.applyWorldGate({ kind: 'not-entitled' });
      m.feedback.resetStatusNotice();
      m.menu.showSignInGate();
      const line = m.i18n.t('claim.gate.notOwned.body');
      expect(hear(m)).toEqual([LABEL, notice === undefined ? line : `${line} ${notice}`]);
    });

    // KILLS: a reconnect that forgets the line was said
    it('a line that was heard is not heard again after a reconnect shows the gate again rb-190.5', async () => {
      const m = await fresh({ host: EN_WORLD });
      const line = m.i18n.t('claim.gate.notOwned.body');
      m.menu.applyWorldGate({ kind: 'not-entitled' });
      expect(hear(m), 'precondition: heard once').toEqual([LABEL, line]);
      m.feedback.resetStatusNotice();
      m.menu.showSignInGate();
      expect(hear(m)).toEqual([]);
    });

    // KILLS: a queued line that outlives its gate, and a notice counted as said with a line nobody heard
    it.each<readonly [string, string | undefined]>([
      ['without the host notice', undefined],
      ['with the host notice', NOTICE],
    ])('a gate lowered before its line was said says nothing of it, and the next gate says its own, %s rb-190.5', async (_name, notice) => {
      const m = await fresh({ host: EN_WORLD });
      const line = m.i18n.t('claim.gate.notOwned.body');
      if (notice !== undefined) m.menu.standHostNotice(notice);
      m.menu.applyWorldGate({ kind: 'not-entitled' });
      hear(m, 3);
      expect(spoken(m), 'precondition: the label alone was said').toEqual([LABEL]);
      m.menu.applyWorldGate({ kind: 'entitled' });
      hear(m);
      expect(spoken(m).filter((s) => s.includes(line))).toEqual([]);
      m.menu.applyWorldGate({ kind: 'not-entitled' });
      expect(hear(m)).toEqual([LABEL, notice === undefined ? line : `${line} ${notice}`]);
    });

    // KILLS: a lowering that empties the notice queue whoever queued what it holds
    it('a message queued after the gate`s line is still heard once the gate is lowered rb-190.5', async () => {
      const m = await fresh({ host: EN_WORLD });
      m.menu.applyWorldGate({ kind: 'not-entitled' });
      m.feedback.queueNotice('toast-sentinel', clock.now);
      m.menu.applyWorldGate({ kind: 'entitled' });
      expect(hear(m)).toContain('toast-sentinel');
    });

    // KILLS: a line held to be spoken because its window passed, though no frame ran
    it('a line that waited far past the window with no frame, and that a reconnect dropped, is heard once with the host notice rb-190.5', async () => {
      const m = await fresh({ host: EN_WORLD });
      m.menu.standHostNotice(NOTICE);
      m.menu.applyWorldGate({ kind: 'not-entitled' });
      clock.now += 100 * COALESCE_WINDOW_MS;
      m.feedback.resetStatusNotice();
      m.menu.showSignInGate();
      m.menu.showSignInGate();
      expect(hear(m)).toEqual([LABEL, `${m.i18n.t('claim.gate.notOwned.body')} ${NOTICE}`]);
      m.menu.showSignInGate();
      expect(hear(m), 'shown again with no further reset').toEqual([]);
    });

    // KILLS: a gate's line that overwrites a notice of someone else's in the queue
    it('a notice that waits unsaid as a gate opens is heard once with the gate`s line rb-190.5', async () => {
      const m = await fresh({ host: EN_WORLD });
      m.feedback.queueNotice('toast-sentinel', clock.now);
      m.menu.applyWorldGate({ kind: 'not-entitled' });
      expect(hear(m)).toEqual([LABEL, `${m.i18n.t('claim.gate.notOwned.body')} toast-sentinel`]);
      expect(hear(m), 'and nothing more').toEqual([]);
    });

    // KILLS: a changed line that overwrites a notice queued since the line before it was heard
    it('a notice that waits unsaid as the gate`s line changes is heard once with the new line rb-190.5', async () => {
      const m = await fresh({ host: EN_WORLD });
      m.menu.applyWorldGate({ kind: 'sign-in-needed' });
      expect(hear(m), 'precondition: the first line was heard').toEqual([
        LABEL,
        m.i18n.t('world.gate.signIn.body'),
      ]);
      m.feedback.queueNotice('toast-sentinel', clock.now);
      m.menu.applyWorldGate({ kind: 'unreachable' });
      expect(hear(m)).toEqual([`${m.i18n.t('world.gate.unreachable.body')} toast-sentinel`]);
      expect(hear(m), 'and nothing more').toEqual([]);
    });

    describe('with another announcement joined onto the waiting line', () => {
      const JOINED = 'joined-sentinel';

      /** The sign-in gate up with the host notice, its message still waiting with JOINED behind it. */
      async function joined(): Promise<{ readonly m: Loaded; readonly message: string }> {
        const m = await fresh({ host: EN_WORLD });
        const message = `${m.i18n.t('world.gate.signIn.body')} ${NOTICE}`;
        m.menu.standHostNotice(NOTICE);
        m.menu.applyWorldGate({ kind: 'sign-in-needed' });
        expect(m.feedback.statusNotice.queued?.text, 'precondition: the line waits').toBe(message);
        m.feedback.queueNotice(`${message} ${JOINED}`, clock.now);
        return { m, message };
      }

      // KILLS: a lowering that drops the joined text with the line, or that leaves both
      it('a lowered gate leaves the joined text alone to be heard rb-190.5', async () => {
        const { m } = await joined();
        m.menu.applyWorldGate({ kind: 'entitled' });
        expect(hear(m)).toEqual([JOINED]);
      });

      // KILLS: a new line that overwrites the joined text, or that is joined onto the line before it
      it('a changed line is heard with the joined text and without the line before it rb-190.5', async () => {
        const { m } = await joined();
        m.menu.applyWorldGate({ kind: 'unreachable' });
        const next = m.i18n.t('world.gate.unreachable.body');
        expect(hear(m)).toEqual([LABEL, `${next} ${NOTICE} ${JOINED}`]);
      });

      // KILLS: a repaint that queues the line again over the joined text
      it('a repaint with the same line adds nothing and loses nothing rb-190.5', async () => {
        const { m, message } = await joined();
        m.menu.showSignInGate();
        expect(hear(m)).toEqual([LABEL, `${message} ${JOINED}`]);
        expect(hear(m), 'and nothing more').toEqual([]);
      });
    });

    describe('with the line handed over less than a window ago', () => {
      const OTHER = 'other-sentinel';

      /** Run frames until `text` is handed to the live region, and no further. */
      function pumpUntilSaid(m: Loaded, text: string): void {
        for (let i = 0; i < 20 && saidCount(m, text) === 0; i += 1) hear(m, 1);
        expect(saidCount(m, text), `precondition: ${text} was just said`).toBe(1);
      }

      /** The not-owned gate up, its line handed over on the last frame. */
      async function justSaid(): Promise<{ readonly m: Loaded; readonly line: string }> {
        const m = await fresh({ host: EN_WORLD });
        const line = m.i18n.t('claim.gate.notOwned.body');
        m.menu.applyWorldGate({ kind: 'not-entitled' });
        pumpUntilSaid(m, line);
        return { m, line };
      }

      // KILLS: a lowering that leaves the spoken line to be said again after the next announcement
      it('a lowered gate`s line is not said again when something else is announced at once rb-190.5', async () => {
        const { m, line } = await justSaid();
        m.menu.applyWorldGate({ kind: 'entitled' });
        m.feedback.announceNow(OTHER);
        expect(hear(m)).not.toContain(line);
        expect(saidCount(m, line)).toBe(1);
      });

      // KILLS: a lowering that knows its spoken line only when nothing was joined onto it
      it('a lowered gate`s line that was spoken with joined text is not said again when something else is announced at once rb-190.5', async () => {
        const m = await fresh({ host: EN_WORLD });
        const line = m.i18n.t('claim.gate.notOwned.body');
        const message = `${line} joined-sentinel`;
        m.menu.applyWorldGate({ kind: 'not-entitled' });
        m.feedback.queueNotice(message, clock.now);
        pumpUntilSaid(m, message);
        m.menu.applyWorldGate({ kind: 'entitled' });
        m.feedback.announceNow(OTHER);
        hear(m);
        expect(spoken(m).filter((s) => s.includes(line))).toEqual([message]);
      });

      // KILLS: a lowering that empties the queue whenever the gate's line was ever spoken
      it.each<readonly [string, (m: Loaded) => void]>([
        ['still waits', () => undefined],
        ['was just said after the line', (m) => pumpUntilSaid(m, OTHER)],
      ])('another notice that %s as the gate goes down is heard once rb-190.5', async (_name, before) => {
        const { m } = await justSaid();
        m.feedback.queueNotice(OTHER, clock.now);
        before(m);
        m.menu.applyWorldGate({ kind: 'entitled' });
        expect(hear(m).filter((s) => s === OTHER)).toEqual([OTHER]);
      });
    });
  });

  it('a gate with no view reports its line and the notice together acs-18.5', async () => {
    consoleErrorExpected = true;
    const m = await fresh({ host: EN_HOST });
    m.menu.standHostNotice(NOTICE);
    m.menu.applyWorldGate({ kind: 'unreachable' });
    const line = `${m.i18n.t('world.gate.unreachable.body')} ${NOTICE}`;
    expect(m.menu.signInGateView(), 'fixture: the gate has no view').toBeUndefined();
    expect(m.feedback.worldHints).toEqual([{ kind: 'connect-failure', text: line }]);
    expect(console.error).toHaveBeenLastCalledWith('[status]', line);
  });

  it('a gate with no view and no notice reports its line alone acs-18.5', async () => {
    consoleErrorExpected = true;
    const m = await fresh({ host: EN_HOST });
    m.menu.applyWorldGate({ kind: 'unreachable' });
    const line = m.i18n.t('world.gate.unreachable.body');
    expect(m.feedback.worldHints).toEqual([{ kind: 'connect-failure', text: line }]);
    expect(console.error).toHaveBeenLastCalledWith('[status]', line);
  });
});
