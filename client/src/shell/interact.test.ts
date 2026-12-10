// @vitest-environment happy-dom
// shell/interact — the world interaction: what the character faces (through the real wasm rule),
// the world chip and the hint bar's chips, what A or a sheet row runs, the world's notices and the
// words the chip, the picker and the sheets show, reached through the module. Each test imports it
// afresh (vi.resetModules + dynamic imports) with every shell module it reads in the same registry,
// so the store, the identity, the connection, the views, the frame stack, the predictor, the held
// keys and the notice sets are the instances the module reads. Fakes enter only through
// `mountViews` (recording views and a real button as the evolution banner's OK), `adoptConnection`
// (a link whose `talk` reducer records its argument), `adoptIdentity`, `installCommandPort` (a
// recording dispatch) and `installHintHost`; the store is written through its own upserts. Spies
// sit on globals (`console.error`, the performance clock) and, in the inertness test, on the fresh
// store's `onBatchApplied` and the fresh resolver; that test also wraps `addEventListener` on
// `window` and `document` and undoes the wrappers afterwards.
import { afterEach, beforeEach, describe, expect, expectTypeOf, it, type Mock, vi } from 'vitest';
import type { WasmDirection } from '../convert/convert';
import type {
  StoreBattle,
  StoreBattleMonster,
  StoreCharacter,
  StoreHealLocationRow,
  StoreMonsterPub,
  StoreNpcRow,
  StorePlayer,
  StoreTacticalBattle,
  StoreTradeSession,
} from '../net/store';
import type { Stack } from '../ui/contextStack';
import type { HintChip } from '../ui/hintBarModel';
import type { InteractAction, InteractCandidate, InteractChip } from '../ui/interactModel';
import type { NavInput } from '../ui/nav';
import type { Notice, RequestNotice } from '../ui/noticeModel';
import type { WorldNoticePort, WorldPort } from '../ui/screens/index';
import type { ViewHandles } from './views';

type InteractModule = typeof import('./interact');
type SessionModule = typeof import('./session');
type ConnLink = Parameters<SessionModule['adoptConnection']>[0];

const EXPORTS = [
  'closeRowLabel',
  'countInteractBatch',
  'eligibleChallengeIds',
  'facedChip',
  'hintChips',
  'interactChipText',
  'interactKeycap',
  'interactName',
  'interactVerb',
  'ownPartyIds',
  'requestRowLabel',
  'sizeRowLabel',
  'worldPort',
];

const ME = 'a1'.repeat(32);
const PEER = 'b2'.repeat(32);
const OTHER = 'c3'.repeat(32);

const OWN_EID = 7n;
const PEER_EID = 8n;
const NPC_EID = 20n;
const BYSTANDER_EID = 21n;

const EM_DASH = String.fromCharCode(0x2014);
const ELLIPSIS = String.fromCharCode(0x2026);

/** The frame clock the stubbed performance clock answers. */
const clock = { now: 1_000 };

// --- recording views ---------------------------------------------------------------------------

interface FakeHeal {
  visible: boolean;
  readonly render: Mock<(vm: unknown) => void>;
  readonly hide: Mock<() => void>;
}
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
interface FakeErrorOverlay {
  visible: boolean;
  readonly render: Mock<(vm: unknown) => void>;
  readonly show: Mock<() => void>;
  readonly dismiss: Mock<() => void>;
}
interface Fakes {
  readonly heal: FakeHeal;
  readonly editor: FakeEditor;
  readonly help: FakeHelp;
  readonly trade: FakePanel;
  readonly pvp: FakePanel;
  readonly board: FakePanel;
  readonly errorOverlay: FakeErrorOverlay;
}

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

function makeFakes(): Fakes {
  const heal: FakeHeal = {
    visible: false,
    render: vi.fn((_vm: unknown): void => {
      heal.visible = true;
    }),
    hide: vi.fn((): void => {
      heal.visible = false;
    }),
  };
  const editor: FakeEditor = {
    visible: false,
    show: vi.fn((): void => {
      editor.visible = true;
    }),
    hide: vi.fn((): void => {
      editor.visible = false;
    }),
    paint: vi.fn(),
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
  const errorOverlay: FakeErrorOverlay = {
    visible: false,
    render: vi.fn(),
    show: vi.fn((): void => {
      errorOverlay.visible = true;
    }),
    dismiss: vi.fn((): void => {
      errorOverlay.visible = false;
    }),
  };
  return {
    heal,
    editor,
    help,
    trade: makePanel(),
    pvp: makePanel(),
    board: makePanel(),
    errorOverlay,
  };
}

// --- the fresh registry ------------------------------------------------------------------------

interface Loaded {
  readonly ia: InteractModule;
  readonly session: SessionModule;
  readonly config: typeof import('./config');
  readonly views: typeof import('./views');
  readonly frames: typeof import('./frames');
  readonly ctx: typeof import('./screenContext');
  readonly notices: typeof import('./notices');
  readonly feedback: typeof import('./feedback');
  readonly input: typeof import('./inputState');
  readonly movement: typeof import('./movement');
  readonly screens: typeof import('./screens');
  readonly bf: typeof import('./battleFrame');
  readonly i18n: typeof import('../ui/i18n/resolver');
  readonly fakes: Fakes;
  /** Every command the installed command port was asked to run, oldest first. */
  readonly dispatched: unknown[];
  /** Whether North was held at each dispatch, oldest first. */
  readonly heldAtDispatch: boolean[];
  /** Every argument the adopted link's `talk` reducer was called with, oldest first. */
  readonly talk: Mock<(args: { readonly npcEntityId: bigint }) => Promise<void>>;
}

async function fresh(): Promise<Loaded> {
  vi.resetModules();
  await import('../../../client-wasm/pkg/client_wasm.js');
  const session = await import('./session');
  const config = await import('./config');
  const views = await import('./views');
  const frames = await import('./frames');
  const ctx = await import('./screenContext');
  const notices = await import('./notices');
  const feedback = await import('./feedback');
  const commandPort = await import('./commandPort');
  const input = await import('./inputState');
  const movement = await import('./movement');
  const screens = await import('./screens');
  const bf = await import('./battleFrame');
  const i18n = await import('../ui/i18n/resolver');
  const ia = await import('./interact');
  feedback.installHintHost({
    menuOnTop: () => frames.menuPlace() === 'top',
    repaintMenu: () => {},
  });
  const dispatched: unknown[] = [];
  const heldAtDispatch: boolean[] = [];
  commandPort.installCommandPort({
    dispatch: (command) => {
      dispatched.push(command);
      heldAtDispatch.push(input.held.isHeld('North'));
      return Promise.resolve();
    },
    applyStack: () => {},
  });
  const fakes = makeFakes();
  views.mountViews({
    healView: fakes.heal as unknown as ViewHandles['healView'],
    tradeSessionView: fakes.editor as unknown as ViewHandles['tradeSessionView'],
    helpView: fakes.help as unknown as ViewHandles['helpView'],
    tradeView: fakes.trade as unknown as ViewHandles['tradeView'],
    pvpView: fakes.pvp as unknown as ViewHandles['pvpView'],
    leaderboardView: fakes.board as unknown as ViewHandles['leaderboardView'],
    errorOverlayView: fakes.errorOverlay as unknown as ViewHandles['errorOverlayView'],
  });
  const talk = vi.fn((_args: { readonly npcEntityId: bigint }) => Promise.resolve());
  session.adoptConnection({
    linkFrozen: () => false,
    live: () => ({ reducers: { talk } }),
    sessionState: () => 'hidden',
  } as unknown as ConnLink);
  session.adoptIdentity(ME);
  return {
    ia,
    session,
    config,
    views,
    frames,
    ctx,
    notices,
    feedback,
    input,
    movement,
    screens,
    bf,
    i18n,
    fakes,
    dispatched,
    heldAtDispatch,
    talk,
  };
}

// --- fixtures ----------------------------------------------------------------------------------

function player(identity: string, entityId: bigint, name = 'P'): StorePlayer {
  return { identity, entityId, name, online: true, discriminator: 0, leadLevel: 0 };
}

function character(
  entityId: bigint,
  tileX: number,
  tileY: number,
  facing: WasmDirection = 'East',
  zoneId = 0,
): StoreCharacter {
  return {
    entityId,
    zoneId,
    tileX,
    tileY,
    facing,
    action: 'Idle',
    moveStartedAtMs: 0n,
    moveQueue: [],
    ackedSeq: 0n,
    writtenAtMs: 0n,
    held: false,
  };
}

function npc(entityId: bigint, npcId: string, zoneId = 0): StoreNpcRow {
  return {
    entityId,
    npcId,
    zoneId,
    homeX: 0,
    homeY: 0,
    wanderRadius: 0,
    dialogueTreeId: 'tree',
    interaction: { kind: 'dialogue' },
  };
}

function healLocation(locationId: number): StoreHealLocationRow {
  return {
    locationId,
    zoneId: 0,
    tileX: 40,
    tileY: 40,
    costQty: 0,
    cooldownMs: 0,
    costCurrency: 0n,
  };
}

function monster(
  monsterId: bigint,
  ownerIdentity: string,
  partySlot: number,
  currentHp: number,
): StoreMonsterPub {
  return {
    monsterId,
    ownerIdentity,
    speciesId: 1,
    nickname: 'm',
    level: 5,
    xp: 0,
    currentHp,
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

/** An ongoing PvP anchor with ME as side A, staging monster 1. */
function ongoingBattle(battleId: bigint): StoreBattle {
  return {
    battleId,
    playerIdentity: ME,
    opponentIdentity: PEER,
    outcome: 'Ongoing',
    turnNumber: 1,
    sideA: { active: 0, team: [BATTLE_MONSTER] },
    sideB: { active: 0, team: [BATTLE_MONSTER] },
    partyMonsterIds: [1n],
    opponentMonsterIds: [],
    createdAtMs: 0n,
    weather: null,
  };
}

/** The PvP tactical row of `battleId` in its deploy phase, on content map 1. */
function deployingRow(battleId: bigint): StoreTacticalBattle {
  return {
    battleId,
    kind: 'Pvp',
    format: 1,
    mapId: 1,
    contentVersion: 1,
    phase: 'Deploying',
    round: 0,
    initiative: [],
    turnIdx: 0,
    turnState: { kind: 'NotActive' },
    tiePrioritySide: 'A',
    pendingPadMs: 0,
    attackDamageDealtA: 0,
    attackDamageDealtB: 0,
  };
}

function requestNotice(request: 'trade' | 'challenge', id: bigint): RequestNotice {
  return {
    kind: 'request',
    key: request === 'trade' ? `session-${id}` : `challenge-${id}`,
    request,
    id,
    fromName: 'P',
    createdAtMs: 100n,
  };
}

/** The own player and character: at (x, y) facing `facing` in `zone`. */
function ownAt(m: Loaded, x: number, y: number, facing: WasmDirection = 'East', zone = 0): void {
  m.session.store.upsertPlayer(player(ME, OWN_EID));
  m.session.store.upsertCharacter(character(OWN_EID, x, y, facing, zone), clock.now);
  m.session.store.flushBatch();
}

/** An npc standing at (x, y) in `zone`. */
function npcAt(m: Loaded, entityId: bigint, x: number, y: number, zone = 0, name = 'elder'): void {
  m.session.store.upsertNpc(npc(entityId, name, zone));
  m.session.store.upsertCharacter(character(entityId, x, y, 'South', zone), clock.now);
  m.session.store.flushBatch();
}

const candidateKeys = (m: Loaded): string[] => m.ia.worldPort.candidates().map((c) => c.key);
const topFrame = (m: Loaded): unknown => m.frames.contextStack[m.frames.contextStack.length - 1];
const chipOf = (chips: readonly HintChip[], button: HintChip['button']): HintChip | undefined =>
  chips.find((c) => c.button === button);
const press = (m: Loaded, button: NavInput['button']): void => {
  m.frames.screenHost.button(
    m.frames.contextStack,
    { button, repeat: false },
    m.ctx.screenCtx,
    m.ia.worldPort,
  );
};
function noticePort(m: Loaded): WorldNoticePort {
  const port = m.ia.worldPort.notices;
  if (port === undefined) throw new Error('worldPort.notices is missing');
  return port;
}
const noticeKeys = (m: Loaded): string[] =>
  noticePort(m)
    .notices()
    .map((n) => n.key);

const TALK: InteractAction = { kind: 'talk', npcEntityId: NPC_EID };
const ELDER: InteractCandidate = {
  key: `npc:${NPC_EID}`,
  kind: 'npc',
  name: 'elder',
  actions: [TALK],
  anchorWorldX: 0,
  anchorWorldY: 0,
};
const HEALER: InteractCandidate = {
  key: 'heal:4',
  kind: 'heal',
  name: '',
  actions: [{ kind: 'heal', locationId: 4 }],
  anchorWorldX: 0,
  anchorWorldY: 0,
};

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
    localStorage.clear();
    document.body.replaceChildren();
  }
});

describe('shell/interact: the world interaction, reached through the module', () => {
  // --- 1. the roster and the types -------------------------------------------------------------

  it('exports exactly the thirteen contracted names, with the contracted types', async () => {
    expectTypeOf<InteractModule['countInteractBatch']>().toEqualTypeOf<() => void>();
    expectTypeOf<InteractModule['facedChip']>().toEqualTypeOf<
      (live: boolean) => InteractChip | null
    >();
    expectTypeOf<InteractModule['hintChips']>().toEqualTypeOf<
      (
        stack: Stack,
        chip: InteractChip | null,
        notices: readonly Notice[],
        pending: readonly RequestNotice[],
      ) => readonly HintChip[]
    >();
    expectTypeOf<InteractModule['worldPort']>().toEqualTypeOf<WorldPort>();
    expectTypeOf<InteractModule['interactVerb']>().toEqualTypeOf<
      (action: InteractAction) => string
    >();
    expectTypeOf<InteractModule['sizeRowLabel']>().toEqualTypeOf<(key: string) => string>();
    expectTypeOf<InteractModule['closeRowLabel']>().toEqualTypeOf<() => string>();
    expectTypeOf<InteractModule['requestRowLabel']>().toEqualTypeOf<(key: string) => string>();
    expectTypeOf<InteractModule['interactName']>().toEqualTypeOf<
      (c: InteractCandidate) => string
    >();
    expectTypeOf<InteractModule['interactKeycap']>().toEqualTypeOf<() => string>();
    expectTypeOf<InteractModule['interactChipText']>().toEqualTypeOf<
      (chip: InteractChip) => string
    >();
    expectTypeOf<InteractModule['ownPartyIds']>().toEqualTypeOf<() => bigint[]>();
    expectTypeOf<InteractModule['eligibleChallengeIds']>().toEqualTypeOf<() => bigint[]>();
    const m = await fresh();
    expect(Object.keys(m.ia).sort()).toEqual(EXPORTS);
  });

  // --- 2. inertness at import ------------------------------------------------------------------

  it('importing the module registers no store, window or document listener, writes nothing to the document and resolves no string', async () => {
    vi.resetModules();
    // Every module it may import loads first, so the import below evaluates the module's own scope.
    await import('../../../client-wasm/pkg/client_wasm.js');
    const session = await import('./session');
    await import('./config');
    await import('./views');
    await import('./inputState');
    await import('./feedback');
    await import('./screenContext');
    await import('./commandPort');
    await import('./notices');
    await import('./battleFrame');
    await import('./frames');
    await import('./movement');
    await import('./screens');
    await import('../ui/actionSheetModel');
    await import('../ui/errorRing');
    await import('../ui/healModel');
    await import('../ui/hintBarModel');
    await import('../ui/interactModel');
    await import('../ui/noticeModel');
    await import('../ui/pvpModel');
    await import('../ui/tradeSessionModel');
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

      const ia = await import('./interact');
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
      ia.interactVerb(TALK);
      expect(resolveT).toHaveBeenCalledWith('interact.verb.talk');
    } finally {
      for (const u of undo) u();
      for (const [el, name, value] of stripped) el.setAttribute(name, value);
      document.head.innerHTML = savedHead;
    }
  });

  // --- 3. the candidates and the world chip ----------------------------------------------------

  // KILLS: candidates that ignore the faced tile, or read another identity's character
  it('candidates name the npc on the faced tile and leave out one on the own tile', async () => {
    const m = await fresh();
    ownAt(m, 2, 6, 'East');
    npcAt(m, NPC_EID, 3, 6);
    npcAt(m, BYSTANDER_EID, 2, 6, 0, 'bystander');
    const cands = m.ia.worldPort.candidates();
    expect(cands.map((c) => c.key)).toEqual([`npc:${NPC_EID}`]);
    expect(cands[0]?.name).toBe('elder');
    expect(cands[0]?.actions).toEqual([TALK]);
  });

  it('candidates are empty while the own character is not in the store', async () => {
    const m = await fresh();
    npcAt(m, NPC_EID, 3, 6);
    expect(m.ia.worldPort.candidates()).toEqual([]);
  });

  // KILLS: the missing-own-character guard answering the remembered candidates instead of none
  it('candidates are empty once the own character leaves the store', async () => {
    const m = await fresh();
    ownAt(m, 2, 6, 'East');
    npcAt(m, NPC_EID, 3, 6);
    expect(candidateKeys(m), 'precondition: the npc is faced').toEqual([`npc:${NPC_EID}`]);
    m.session.store.removeCharacter(OWN_EID);
    m.session.store.flushBatch();
    m.ia.countInteractBatch();
    expect(m.ia.worldPort.candidates()).toEqual([]);
  });

  // KILLS: the memo key built without its separators ((1, 23) and (12, 3) give the same key)
  it('a move whose x and y digits run together the same way asks the rule again', async () => {
    const m = await fresh();
    ownAt(m, 1, 23, 'East');
    npcAt(m, NPC_EID, 13, 3);
    expect(candidateKeys(m), 'precondition: nothing is faced at (1, 23)').toEqual([]);
    ownAt(m, 12, 3, 'East');
    expect(candidateKeys(m)).toEqual([`npc:${NPC_EID}`]);
  });

  // KILLS: the memo dropped (a fresh array per call)
  it('a second read with nothing changed answers the same array', async () => {
    const m = await fresh();
    ownAt(m, 2, 6, 'East');
    npcAt(m, NPC_EID, 3, 6);
    const first = m.ia.worldPort.candidates();
    expect(m.ia.worldPort.candidates()).toBe(first);
  });

  // KILLS: the memo dropped; countInteractBatch a no-op; the memo key without the batch count
  it('a store write keeps the remembered answer until countInteractBatch counts a batch', async () => {
    const m = await fresh();
    ownAt(m, 2, 6, 'East');
    const before = m.ia.worldPort.candidates();
    expect(before, 'precondition: nothing is faced').toEqual([]);
    npcAt(m, NPC_EID, 3, 6);
    expect(m.ia.worldPort.candidates(), 'no batch was counted: the answer is kept').toBe(before);
    m.ia.countInteractBatch();
    expect(candidateKeys(m)).toEqual([`npc:${NPC_EID}`]);
  });

  // KILLS: the memo key missing the identity
  it('another identity on the same tile, zone and facing asks the rule again', async () => {
    const m = await fresh();
    m.session.store.upsertPlayer(player(ME, OWN_EID));
    m.session.store.upsertPlayer(player(PEER, PEER_EID));
    m.session.store.upsertCharacter(character(OWN_EID, 2, 6, 'East'), clock.now);
    m.session.store.upsertCharacter(character(PEER_EID, 2, 6, 'East'), clock.now);
    m.session.store.flushBatch();
    expect(candidateKeys(m), 'precondition: the other player shares the tile').toEqual([
      `player:${PEER_EID}`,
    ]);
    m.session.adoptIdentity(PEER);
    expect(candidateKeys(m)).toEqual([`player:${OWN_EID}`]);
  });

  // KILLS: the memo key missing x
  it('a move along x asks the rule again with no batch counted', async () => {
    const m = await fresh();
    ownAt(m, 2, 6, 'East');
    npcAt(m, NPC_EID, 4, 6);
    expect(candidateKeys(m), 'precondition: nothing is faced').toEqual([]);
    ownAt(m, 3, 6, 'East');
    expect(candidateKeys(m)).toEqual([`npc:${NPC_EID}`]);
  });

  // KILLS: the memo key missing y
  it('a move along y asks the rule again with no batch counted', async () => {
    const m = await fresh();
    ownAt(m, 2, 6, 'East');
    npcAt(m, NPC_EID, 3, 7);
    expect(candidateKeys(m), 'precondition: nothing is faced').toEqual([]);
    ownAt(m, 2, 7, 'East');
    expect(candidateKeys(m)).toEqual([`npc:${NPC_EID}`]);
  });

  // KILLS: the memo key missing the zone
  it('a zone change on the same tile asks the rule again with no batch counted', async () => {
    const m = await fresh();
    ownAt(m, 2, 6, 'East', 0);
    npcAt(m, NPC_EID, 3, 6, 1);
    expect(candidateKeys(m), 'precondition: nothing is faced in zone 0').toEqual([]);
    ownAt(m, 2, 6, 'East', 1);
    expect(candidateKeys(m)).toEqual([`npc:${NPC_EID}`]);
  });

  // KILLS: the memo key missing the facing
  it('a turn in place asks the rule again with no batch counted', async () => {
    const m = await fresh();
    ownAt(m, 2, 6, 'East');
    npcAt(m, NPC_EID, 2, 5);
    expect(candidateKeys(m), 'precondition: nothing is faced to the east').toEqual([]);
    ownAt(m, 2, 6, 'North');
    expect(candidateKeys(m)).toEqual([`npc:${NPC_EID}`]);
  });

  // KILLS: candidates read from the authoritative tile or facing while a prediction exists
  it('with a prediction the rule reads the predicted tile and facing, in the authoritative zone', async () => {
    const m = await fresh();
    ownAt(m, 2, 6, 'East');
    npcAt(m, BYSTANDER_EID, 3, 6, 0, 'bystander');
    npcAt(m, NPC_EID, 5, 5);
    expect(candidateKeys(m), 'control: with no prediction the authoritative row is read').toEqual([
      `npc:${BYSTANDER_EID}`,
    ]);
    m.movement.predictor.reconcile(
      { pos: { x: 5, y: 6 }, facing: 'North', action: 'Idle', move_started_at: 0 },
      [],
      0,
      clock.now,
    );
    expect(candidateKeys(m)).toEqual([`npc:${NPC_EID}`]);
  });

  // KILLS: reportInteractError's once-per-message dedup dropped or inverted
  it('a rule error is logged and pushed to the error ring once per message', async () => {
    consoleErrorExpected = true;
    const m = await fresh();
    ownAt(m, 2, 6, 'East');
    m.session.store.upsertHealLocation(healLocation(-1));
    const reports = (): number =>
      vi.mocked(console.error).mock.calls.filter((c) => c[0] === '[interact] candidates error')
        .length;
    const ringed = (): string[] =>
      m.feedback.errorRing
        .snapshot()
        .filter((r) => r.source === 'uncaught' && r.message.startsWith('interact: '))
        .map((r) => r.message);
    expect(m.ia.worldPort.candidates()).toEqual([]);
    expect(reports(), 'the first error is reported').toBe(1);
    expect(ringed()).toHaveLength(1);
    expect(ringed()[0]).toContain('-1');

    m.ia.countInteractBatch();
    expect(m.ia.worldPort.candidates()).toEqual([]);
    expect(reports(), 'the same message again is not reported').toBe(1);
    expect(ringed()).toHaveLength(1);

    m.session.store.removeHealLocation(-1);
    m.session.store.upsertHealLocation(healLocation(-2));
    m.ia.countInteractBatch();
    m.ia.worldPort.candidates();
    expect(reports(), 'a new message is reported').toBe(2);
    expect(ringed()).toHaveLength(2);
    expect(ringed()[1]).toContain('-2');
  });

  it('facedChip at the live world base names the single faced action', async () => {
    const m = await fresh();
    ownAt(m, 2, 6, 'East');
    npcAt(m, NPC_EID, 3, 6);
    const chip = m.ia.facedChip(true);
    expect(chip?.kind).toBe('single');
    expect(chip?.kind === 'single' ? chip.action : undefined).toEqual(TALK);
    expect(chip?.kind === 'single' ? chip.candidate.key : undefined).toBe(`npc:${NPC_EID}`);
  });

  // KILLS: facedChip ignoring `live`
  it('facedChip off the live world base is null', async () => {
    const m = await fresh();
    ownAt(m, 2, 6, 'East');
    npcAt(m, NPC_EID, 3, 6);
    expect(m.ia.facedChip(false)).toBeNull();
    expect(m.ia.facedChip(true), 'control: live, the chip shows').not.toBeNull();
  });

  // KILLS: facedChip ignoring screenHost.sheetOpen
  it('facedChip is null while a world sheet is open, and shows again once it closes', async () => {
    const m = await fresh();
    ownAt(m, 2, 6, 'East');
    npcAt(m, NPC_EID, 3, 6);
    press(m, 'Y');
    expect(m.frames.screenHost.sheetOpen, 'precondition: Y opened the action sheet').toBe(true);
    expect(m.ia.facedChip(true)).toBeNull();
    m.frames.screenHost.closeSheet();
    expect(m.ia.facedChip(true), 'control: with the sheet closed the chip shows').not.toBeNull();
  });

  // --- 4. the hint bar's chips -----------------------------------------------------------------

  // KILLS: a single chip's A verb replaced by `chrome.chip.ok`
  it('hintChips with a single faced action puts its verb on A', async () => {
    const m = await fresh();
    const chips = m.ia.hintChips(
      m.frames.contextStack,
      { kind: 'single', candidate: ELDER, action: TALK },
      [],
      [],
    );
    expect(chipOf(chips, 'A')?.verb).toBe('Talk');
    expect(chipOf(chips, 'A')?.keycap).toBe(m.input.keycap('A'));
  });

  // KILLS: a choice chip's A verb taken from an action instead of `chrome.chip.ok`
  it('hintChips with a choice puts OK on A', async () => {
    const m = await fresh();
    const chips = m.ia.hintChips(
      m.frames.contextStack,
      { kind: 'choose', anchorWorldX: 0, anchorWorldY: 0 },
      [],
      [],
    );
    expect(chipOf(chips, 'A')?.verb).toBe('OK');
  });

  it('hintChips with nothing faced shows no A chip', async () => {
    const m = await fresh();
    const chips = m.ia.hintChips(m.frames.contextStack, null, [], []);
    expect(chipOf(chips, 'A')).toBeUndefined();
  });

  // KILLS: the Monsters frame's quick-Move flag not read from the screen host (always false)
  it('hintChips over the Monsters frame in its list shows Move on X', async () => {
    const m = await fresh();
    const box = {
      visible: false,
      show: vi.fn((): void => {
        box.visible = true;
      }),
      hide: vi.fn((): void => {
        box.visible = false;
      }),
      paint: vi.fn(),
    };
    m.frames.openSeated(
      'boxView',
      m.frames.frameOpenOf(() => box),
      () => box.show(),
    );
    expect(topFrame(m), 'precondition: the Monsters frame is on top').toEqual({
      kind: 'screen',
      id: 'boxView',
    });
    expect(m.frames.screenHost.monstersQuickMove, 'precondition: its list is up').toBe(true);
    const chips = m.ia.hintChips(m.frames.contextStack, null, [], []);
    expect(chipOf(chips, 'X')?.verb).toBe('Move');
  });

  // KILLS: the shown battle view's hint not handed to the hint bar (the battle's bare chips instead)
  it('hintChips over a battle with its deploy panel shown shows the deploy panel`s verbs', async () => {
    const m = await fresh();
    m.bf.installBattlePort({
      stack: () => m.frames.contextStack,
      clearOutcomeEdge: m.frames.clearOutcomeEdge,
    });
    const mount = document.createElement('div');
    document.body.append(mount);
    m.bf.mountBattleFrame(mount);
    m.session.store.upsertMonster(monster(1n, ME, 0, 10));
    m.session.store.upsertBattle(ongoingBattle(51n));
    m.session.store.reconcileTacticalBattlesFromView([deployingRow(51n)]);
    m.bf.refreshBattle();
    m.frames.syncStack();
    expect(m.bf.deployPanel?.visible, 'precondition: the deploy panel shows').toBe(true);
    expect(m.frames.contextStack[0].kind, 'precondition: the base is the battle').toBe('battle');
    const hint = m.bf.battleHint();
    const mode = hint !== undefined && 'deploy' in hint ? hint.deploy : undefined;
    expect(mode, 'precondition: the deploy panel answers the hint').toBeDefined();
    const chips = m.ia.hintChips(m.frames.contextStack, null, [], []);
    expect(chipOf(chips, 'A')?.verb).toBe(mode === 'confirm' ? 'Deploy' : 'Assign');
    expect(chipOf(chips, 'A')?.verb).not.toBe('OK');
  });

  // KILLS: requestWaiting always false, or true with nothing pending
  it('hintChips with a pending request shows View on Y and badges Start; with none, neither', async () => {
    const m = await fresh();
    const waiting = m.ia.hintChips(m.frames.contextStack, null, [], [requestNotice('trade', 5n)]);
    expect(chipOf(waiting, 'Y')?.verb).toBe('View');
    expect(chipOf(waiting, 'Start')?.badge).toBe(true);
    const none = m.ia.hintChips(m.frames.contextStack, null, [], []);
    expect(chipOf(none, 'Y')).toBeUndefined();
    expect(chipOf(none, 'Start')?.badge).toBe(false);
  });

  // KILLS: the notices argument not handed to the hint bar
  it('hintChips with a notice shows Dismiss on B', async () => {
    const m = await fresh();
    const chips = m.ia.hintChips(
      m.frames.contextStack,
      null,
      [{ kind: 'error', key: 'error' }],
      [],
    );
    expect(chipOf(chips, 'B')?.verb).toBe('Dismiss');
    expect(chipOf(m.ia.hintChips(m.frames.contextStack, null, [], []), 'B')).toBeUndefined();
  });

  // KILLS: the picker flag always false (A over a multi-row picker shows OK)
  it('hintChips over a multi-row picker puts Choose on A', async () => {
    const m = await fresh();
    ownAt(m, 2, 6, 'East');
    npcAt(m, NPC_EID, 3, 6);
    npcAt(m, BYSTANDER_EID, 3, 6, 0, 'bystander');
    press(m, 'A');
    expect(
      m.frames.screenHost.sheet?.entries,
      'precondition: A opened a two-row picker',
    ).toHaveLength(2);
    const chips = m.ia.hintChips(m.frames.contextStack, null, [], []);
    expect(chipOf(chips, 'A')?.verb).toBe('Choose');
  });

  // KILLS: the picker flag true for a one-row sheet (entries.length > 1 dropped)
  it('hintChips over a one-row action sheet puts OK on A', async () => {
    const m = await fresh();
    ownAt(m, 2, 6, 'East');
    npcAt(m, NPC_EID, 3, 6);
    press(m, 'Y');
    expect(
      m.frames.screenHost.sheet?.entries,
      'precondition: Y opened a one-row sheet',
    ).toHaveLength(1);
    const chips = m.ia.hintChips(m.frames.contextStack, null, [], []);
    expect(chipOf(chips, 'A')?.verb).toBe('OK');
  });

  // KILLS: the picker flag ignoring the Challenge confirm (confirm === null dropped)
  it('hintChips over a picker`s Challenge confirm puts OK on A', async () => {
    const m = await fresh();
    ownAt(m, 2, 6, 'East');
    m.session.store.upsertPlayer(player(PEER, PEER_EID, 'Pat'));
    m.session.store.upsertCharacter(character(PEER_EID, 3, 6), clock.now);
    m.session.store.upsertMonster(monster(1n, ME, 0, 10));
    m.session.store.flushBatch();
    press(m, 'A');
    expect(
      chipOf(m.ia.hintChips(m.frames.contextStack, null, [], []), 'A')?.verb,
      'precondition: the Trade / Challenge picker is up',
    ).toBe('Choose');
    press(m, 'Down');
    press(m, 'A');
    expect(m.frames.screenHost.sheet?.confirm, 'precondition: the confirm is up').not.toBeNull();
    expect(m.frames.screenHost.sheet?.entries).toHaveLength(2);
    const chips = m.ia.hintChips(m.frames.contextStack, null, [], []);
    expect(chipOf(chips, 'A')?.verb).toBe('OK');
  });

  // KILLS: the picker flag read off the request sheet
  it('hintChips over the request sheet puts OK on A', async () => {
    const m = await fresh();
    m.session.store.reconcileTradeSessionsFromView([tradeSession(5n, PEER, ME)]);
    press(m, 'Y');
    expect(m.frames.screenHost.request, 'precondition: Y opened the request sheet').not.toBeNull();
    const chips = m.ia.hintChips(m.frames.contextStack, null, [], noticePort(m).pending());
    expect(chipOf(chips, 'A')?.verb).toBe('OK');
  });

  // --- 5. what A or a sheet row runs -----------------------------------------------------------

  // KILLS: talk not sending the talk reducer, or with another npc id
  it('run talk sends the talk reducer with the npc`s entity id', async () => {
    const m = await fresh();
    m.ia.worldPort.run(TALK);
    expect(m.talk.mock.calls).toEqual([[{ npcEntityId: NPC_EID }]]);
    expect(m.dispatched).toEqual([]);
  });

  // KILLS: shop not sending the talk reducer (greet-then-shop)
  it('run shop sends the talk reducer with the npc`s entity id', async () => {
    const m = await fresh();
    m.ia.worldPort.run({ kind: 'shop', npcEntityId: 33n });
    expect(m.talk.mock.calls).toEqual([[{ npcEntityId: 33n }]]);
  });

  // KILLS: heal not binding the location, or not opening the heal frame on it
  it('run heal binds the location and opens the heal frame on that location alone', async () => {
    const m = await fresh();
    m.session.store.upsertHealLocation(healLocation(5));
    m.session.store.upsertHealLocation(healLocation(4));
    m.ia.worldPort.run({ kind: 'heal', locationId: 4 });
    expect(m.ctx.boundHealLocationId).toBe(4);
    expect(m.fakes.heal.render).toHaveBeenCalledTimes(1);
    const vm = m.fakes.heal.render.mock.calls[0]?.[0] as {
      readonly locations: readonly { readonly locationId: number }[];
    };
    expect(vm.locations.map((l) => l.locationId)).toEqual([4]);
    expect(topFrame(m)).toEqual({ kind: 'screen', id: 'healView' });
    expect(m.talk).not.toHaveBeenCalled();
  });

  // KILLS: trade asking the server for a session the two players already share
  it('run trade with a session already shared opens its editor and sends nothing', async () => {
    const m = await fresh();
    m.session.store.reconcileTradeSessionsFromView([
      tradeSession(4n, OTHER, ME),
      tradeSession(5n, ME, PEER),
    ]);
    m.ia.worldPort.run({ kind: 'trade', playerIdentity: PEER });
    expect(m.ctx.boundTradeSessionId).toBe(5n);
    expect(m.fakes.editor.visible).toBe(true);
    expect(m.dispatched).toEqual([]);
  });

  // KILLS: the openTradeSession command shape
  it('run trade with no shared session dispatches openTradeSession for the partner', async () => {
    const m = await fresh();
    m.session.store.reconcileTradeSessionsFromView([tradeSession(4n, OTHER, ME)]);
    m.ia.worldPort.run({ kind: 'trade', playerIdentity: PEER });
    expect(m.dispatched).toEqual([{ kind: 'openTradeSession', partnerIdentity: PEER }]);
    expect(m.ctx.boundTradeSessionId).toBeNull();
  });

  // KILLS: trade sending while an unexpired open for the same partner is pending
  it('run trade sends nothing while an open for that partner waits, and sends once it has expired', async () => {
    const m = await fresh();
    m.screens.notePendingTradeOpen(PEER);
    clock.now = 5_000;
    m.ia.worldPort.run({ kind: 'trade', playerIdentity: PEER });
    expect(m.dispatched).toEqual([]);
    clock.now = 11_001;
    m.ia.worldPort.run({ kind: 'trade', playerIdentity: PEER });
    expect(m.dispatched).toEqual([{ kind: 'openTradeSession', partnerIdentity: PEER }]);
  });

  // KILLS: the pending-open guard ignoring which partner it waits for
  it('run trade sends while the waiting open is for another partner', async () => {
    const m = await fresh();
    m.screens.notePendingTradeOpen(OTHER);
    m.ia.worldPort.run({ kind: 'trade', playerIdentity: PEER });
    expect(m.dispatched).toEqual([{ kind: 'openTradeSession', partnerIdentity: PEER }]);
  });

  // KILLS: held not cleared before the dispatch (cleared after it, or never)
  it('run trade clears the held directions before it dispatches', async () => {
    const m = await fresh();
    m.input.held.press('North', clock.now);
    expect(m.input.held.isHeld('North'), 'precondition: North is held').toBe(true);
    m.ia.worldPort.run({ kind: 'trade', playerIdentity: PEER });
    expect(m.heldAtDispatch).toEqual([false]);
  });

  // KILLS: a bare challenge sending anything (an unsized challenge)
  it('run challenge sends nothing, dispatches nothing and opens nothing', async () => {
    const m = await fresh();
    const before = m.frames.contextStack;
    m.ia.worldPort.run({ kind: 'challenge', playerIdentity: PEER });
    expect(m.talk).not.toHaveBeenCalled();
    expect(m.dispatched).toEqual([]);
    expect(m.frames.contextStack).toBe(before);
  });

  // KILLS: challengeSizes over the whole party instead of the eligible ids
  it('challengeSizes offers the sizes of the eligible party, largest first', async () => {
    const m = await fresh();
    const none = m.config.PARTY_SLOT_NONE;
    m.session.store.upsertMonster(monster(1n, ME, 0, 10));
    m.session.store.upsertMonster(monster(2n, ME, 1, 10));
    m.session.store.upsertMonster(monster(3n, ME, 2, 0));
    m.session.store.upsertMonster(monster(4n, ME, 3, 0));
    m.session.store.upsertMonster(monster(5n, ME, none, 10));
    m.session.store.upsertMonster(monster(6n, PEER, 4, 10));
    m.session.store.flushBatch();
    expect(m.ia.worldPort.challengeSizes?.()).toEqual([2, 1]);
  });

  it('challengeSizes offers nothing with no eligible monster', async () => {
    const m = await fresh();
    m.session.store.upsertMonster(monster(1n, ME, 0, 0));
    expect(m.ia.worldPort.challengeSizes?.()).toEqual([]);
  });

  // KILLS: notices not built from the live notice input
  it('notices lists the waiting trade requests as one line standing for both', async () => {
    const m = await fresh();
    m.session.store.reconcileTradeSessionsFromView([
      tradeSession(5n, PEER, ME),
      tradeSession(6n, OTHER, ME),
    ]);
    const shown = noticePort(m).notices();
    expect(shown.map((n) => n.key)).toEqual(['session-5']);
    const first = shown[0];
    expect(first?.kind === 'request' ? first.keys : undefined).toEqual(['session-5', 'session-6']);
  });

  // KILLS: pending not the live pending requests (answered ones still listed)
  it('pending lists the requests still waiting and leaves out an answered one', async () => {
    const m = await fresh();
    m.session.store.reconcileTradeSessionsFromView([
      tradeSession(5n, PEER, ME),
      tradeSession(6n, OTHER, ME),
    ]);
    expect(
      noticePort(m)
        .pending()
        .map((n) => n.key),
    ).toEqual(['session-5', 'session-6']);
    m.notices.markAnswered('session-5');
    expect(
      noticePort(m)
        .pending()
        .map((n) => n.key),
    ).toEqual(['session-6']);
  });

  // KILLS: dismiss 'error' not dismissing the error toast
  it('dismiss error dismisses the error toast and clicks no banner button', async () => {
    const m = await fresh();
    const ok = document.createElement('button');
    const click = vi.fn();
    ok.addEventListener('click', click);
    m.views.mountViews({ evolutionNoticeOk: ok });
    m.feedback.pushError('uncaught', 'boom');
    const newest = m.feedback.errorRing.snapshot().at(-1)?.tSeq;
    noticePort(m).dismiss('error');
    expect(m.fakes.errorOverlay.dismiss).toHaveBeenCalledTimes(1);
    expect(m.feedback.toastDismissedSeq).toBe(newest);
    expect(click).not.toHaveBeenCalled();
  });

  // KILLS: dismiss 'evolution' not clicking the mounted OK button
  it('dismiss evolution clicks the mounted banner OK button once', async () => {
    const m = await fresh();
    const ok = document.createElement('button');
    const click = vi.fn();
    ok.addEventListener('click', click);
    m.views.mountViews({ evolutionNoticeOk: ok });
    noticePort(m).dismiss('evolution');
    expect(click).toHaveBeenCalledTimes(1);
    expect(m.fakes.errorOverlay.dismiss).not.toHaveBeenCalled();
  });

  // KILLS: dismiss 'evolution' throwing when no OK button is mounted
  it('dismiss evolution with no OK button mounted does nothing and does not throw', async () => {
    const m = await fresh();
    m.session.store.reconcileTradeSessionsFromView([tradeSession(5n, PEER, ME)]);
    expect(() => noticePort(m).dismiss('evolution')).not.toThrow();
    expect(m.fakes.errorOverlay.dismiss).not.toHaveBeenCalled();
    expect(noticeKeys(m), 'no request was dismissed').toEqual(['session-5']);
  });

  // KILLS: a request key dismissing only itself, not every key its line stands for
  it('dismiss on a line standing for two trade requests dismisses both', async () => {
    const m = await fresh();
    m.session.store.reconcileTradeSessionsFromView([
      tradeSession(5n, PEER, ME),
      tradeSession(6n, OTHER, ME),
    ]);
    noticePort(m).dismiss('session-5');
    expect(noticeKeys(m)).toEqual([]);
    expect(
      noticePort(m)
        .pending()
        .map((n) => n.key),
      'a dismissed request still waits for Y',
    ).toEqual(['session-5', 'session-6']);
  });

  // KILLS: a key with no shown line not dismissed (the fallback to the key itself dropped)
  it('dismiss on a key no line shows dismisses that key alone', async () => {
    const m = await fresh();
    noticePort(m).dismiss('session-7');
    m.session.store.reconcileTradeSessionsFromView([
      tradeSession(7n, PEER, ME),
      tradeSession(8n, OTHER, ME),
    ]);
    expect(noticeKeys(m)).toEqual(['session-8']);
  });

  // KILLS: view opening Social when the verdict refuses; the lock lifted, it opens on Trades
  it('view of a trade request opens nothing under Help, and Social on Trades once Help closes', async () => {
    const m = await fresh();
    m.screens.openHelp();
    expect(m.fakes.help.visible, 'precondition: Help is open').toBe(true);
    noticePort(m).view(requestNotice('trade', 5n));
    expect(m.fakes.trade.visible).toBe(false);
    expect(m.ctx.boundSocialTab).toBeNull();
    m.fakes.help.hide();
    m.frames.syncStack();
    noticePort(m).view(requestNotice('trade', 5n));
    expect(m.ctx.boundSocialTab).toBe('trades');
    expect(m.fakes.trade.visible).toBe(true);
  });

  // KILLS: view opening a challenge request on the wrong tab
  it('view of a challenge request opens Social on Challenges', async () => {
    const m = await fresh();
    noticePort(m).view(requestNotice('challenge', 9n));
    expect(m.ctx.boundSocialTab).toBe('challenges');
    expect(m.fakes.pvp.visible).toBe(true);
    expect(m.fakes.trade.visible).toBe(false);
  });

  // KILLS: a challenge request's verdict asked for the trade panel (the shown Trades panel lets it in)
  it('view of a challenge request while Social shows Trades opens nothing', async () => {
    const m = await fresh();
    m.screens.openSocial('trades');
    expect(m.fakes.trade.visible, 'precondition: the Trades panel shows').toBe(true);
    noticePort(m).view(requestNotice('challenge', 9n));
    expect(m.ctx.boundSocialTab).toBe('trades');
    expect(m.fakes.pvp.visible).toBe(false);
  });

  // KILLS: view not clearing the held directions (the Social frame already up pushes nothing)
  it('view of a trade request while Social shows Trades clears the held directions', async () => {
    const m = await fresh();
    m.screens.openSocial('trades');
    m.input.held.press('North', clock.now);
    m.screens.openSocial('trades');
    expect(m.input.held.isHeld('North'), 'control: a reopen of the shown frame keeps it').toBe(
      true,
    );
    noticePort(m).view(requestNotice('trade', 5n));
    expect(m.input.held.isHeld('North')).toBe(false);
    expect(m.ctx.boundSocialTab).toBe('trades');
  });

  // KILLS: a trade request's verdict asked for the challenge panel
  it('view of a trade request while Social shows Challenges opens nothing', async () => {
    const m = await fresh();
    m.screens.openSocial('challenges');
    expect(m.fakes.pvp.visible, 'precondition: the Challenges panel shows').toBe(true);
    noticePort(m).view(requestNotice('trade', 5n));
    expect(m.ctx.boundSocialTab).toBe('challenges');
    expect(m.fakes.trade.visible).toBe(false);
  });

  // --- 6. the words ----------------------------------------------------------------------------

  // KILLS: a verb mapping swapped or missing
  it('interactVerb names each action in English', async () => {
    const m = await fresh();
    expect(m.ia.interactVerb(TALK)).toBe('Talk');
    expect(m.ia.interactVerb({ kind: 'shop', npcEntityId: 1n })).toBe('Shop');
    expect(m.ia.interactVerb({ kind: 'heal', locationId: 1 })).toBe('Heal');
    expect(m.ia.interactVerb({ kind: 'trade', playerIdentity: PEER })).toBe('Trade');
    expect(m.ia.interactVerb({ kind: 'challenge', playerIdentity: PEER })).toBe('Challenge');
  });

  // KILLS: sizeRowLabel's n wrong, or a non-size row not read as No
  it('sizeRowLabel names a size row N vs N and every other row No', async () => {
    const m = await fresh();
    expect(m.ia.sizeRowLabel('size-2')).toBe('2 vs 2');
    expect(m.ia.sizeRowLabel('size-3')).toBe('3 vs 3');
    expect(m.ia.sizeRowLabel('no')).toBe('No');
    expect(m.ia.sizeRowLabel('size-03')).toBe('No');
  });

  it('closeRowLabel is the kit`s Close', async () => {
    const m = await fresh();
    expect(m.ia.closeRowLabel()).toBe('Close');
  });

  // KILLS: a request row mapping swapped
  it('requestRowLabel names the Close, Accept, Decline and View rows', async () => {
    const m = await fresh();
    expect(m.ia.requestRowLabel('close')).toBe('Close');
    expect(m.ia.requestRowLabel('accept')).toBe('Accept');
    expect(m.ia.requestRowLabel('decline')).toBe('Decline');
    expect(m.ia.requestRowLabel('view')).toBe('View');
  });

  // KILLS: a heal location named by its empty name, or every candidate named Healer
  it('interactName names a heal location Healer and any other candidate by its own name', async () => {
    const m = await fresh();
    expect(m.ia.interactName(HEALER)).toBe('Healer');
    expect(m.ia.interactName(ELDER)).toBe('elder');
    expect(m.ia.interactName({ ...ELDER, key: 'player:8', kind: 'player', name: 'Pat' })).toBe(
      'Pat',
    );
  });

  // KILLS: a keycap that does not follow the last-used device
  it('interactKeycap is the A keycap of the last-used device', async () => {
    const m = await fresh();
    const keys = m.input.keycap('A');
    expect(m.ia.interactKeycap()).toBe(keys);
    m.input.noteInputSource('pad');
    const pad = m.input.keycap('A');
    expect(pad, 'fixture: the two devices draw A differently').not.toBe(keys);
    expect(m.ia.interactKeycap()).toBe(pad);
  });

  // KILLS: the chip text's verb, name or keycap swapped
  it('interactChipText reads the keycap, the verb and the name of a single chip', async () => {
    const m = await fresh();
    const key = m.input.keycap('A');
    expect(m.ia.interactChipText({ kind: 'single', candidate: ELDER, action: TALK })).toBe(
      `[${key}] Talk ${EM_DASH} elder`,
    );
    expect(
      m.ia.interactChipText({
        kind: 'single',
        candidate: HEALER,
        action: { kind: 'heal', locationId: 4 },
      }),
    ).toBe(`[${key}] Heal ${EM_DASH} Healer`);
  });

  it('interactChipText reads Choose for a choice', async () => {
    const m = await fresh();
    const key = m.input.keycap('A');
    expect(m.ia.interactChipText({ kind: 'choose', anchorWorldX: 0, anchorWorldY: 0 })).toBe(
      `[${key}] Choose${ELLIPSIS}`,
    );
  });

  // Proves no word is resolved at import: each follows a locale switch made after the import.
  it('every word speaks the locale current at the call', async () => {
    const m = await fresh();
    const before = m.i18n.currentLocale();
    m.i18n.setLocale('fr');
    try {
      const fr = m.i18n;
      const key = m.input.keycap('A');
      const words: ReadonlyArray<readonly [string, string, string]> = [
        ['talk', m.ia.interactVerb(TALK), 'Talk'],
        ['shop', m.ia.interactVerb({ kind: 'shop', npcEntityId: 1n }), 'Shop'],
        ['heal', m.ia.interactVerb({ kind: 'heal', locationId: 1 }), 'Heal'],
        ['trade', m.ia.interactVerb({ kind: 'trade', playerIdentity: PEER }), 'Trade'],
        ['challenge', m.ia.interactVerb({ kind: 'challenge', playerIdentity: PEER }), 'Challenge'],
        ['size', m.ia.sizeRowLabel('size-2'), '2 vs 2'],
        ['no', m.ia.sizeRowLabel('no'), 'No'],
        ['close', m.ia.closeRowLabel(), 'Close'],
        ['accept', m.ia.requestRowLabel('accept'), 'Accept'],
        ['decline', m.ia.requestRowLabel('decline'), 'Decline'],
        ['healer', m.ia.interactName(HEALER), 'Healer'],
      ];
      for (const [name, got, english] of words) expect(got, name).not.toBe(english);
      expect(m.ia.interactVerb(TALK)).toBe(fr.t('interact.verb.talk'));
      expect(m.ia.interactVerb({ kind: 'shop', npcEntityId: 1n })).toBe(fr.t('interact.verb.shop'));
      expect(m.ia.interactVerb({ kind: 'heal', locationId: 1 })).toBe(fr.t('interact.verb.heal'));
      expect(m.ia.interactVerb({ kind: 'trade', playerIdentity: PEER })).toBe(
        fr.t('interact.verb.trade'),
      );
      expect(m.ia.interactVerb({ kind: 'challenge', playerIdentity: PEER })).toBe(
        fr.t('interact.verb.challenge'),
      );
      expect(m.ia.sizeRowLabel('size-2')).toBe(fr.tf('interact.challenge.size', { n: 2 }));
      expect(m.ia.sizeRowLabel('no')).toBe(fr.t('prompt.no'));
      expect(m.ia.closeRowLabel()).toBe(fr.t('kit.sheet.close'));
      expect(m.ia.requestRowLabel('accept')).toBe(fr.t('notice.sheet.accept'));
      expect(m.ia.requestRowLabel('decline')).toBe(fr.t('notice.sheet.decline'));
      expect(m.ia.requestRowLabel('view')).toBe(fr.t('notice.sheet.view'));
      expect(m.ia.interactName(HEALER)).toBe(fr.t('interact.healer'));
      expect(m.ia.interactChipText({ kind: 'single', candidate: ELDER, action: TALK })).toBe(
        fr.tf('interact.chip', { key, verb: fr.t('interact.verb.talk'), name: 'elder' }),
      );
      expect(m.ia.interactChipText({ kind: 'choose', anchorWorldX: 0, anchorWorldY: 0 })).toBe(
        fr.tf('interact.choose', { key }),
      );
      expect(
        chipOf(
          m.ia.hintChips(
            m.frames.contextStack,
            { kind: 'choose', anchorWorldX: 0, anchorWorldY: 0 },
            [],
            [],
          ),
          'A',
        )?.verb,
      ).toBe(fr.t('chrome.chip.ok'));
    } finally {
      m.i18n.setLocale(before);
    }
  });

  // --- 7. the party ids ------------------------------------------------------------------------

  /** Own: 1 slot 2, 2 slot 0, 3 slot 1 fainted, 4 boxed, 5 slot 3 traded; 6 another player's.
   *  Written in the order 5, 3, 6, 1, 4, 2: the store order differs from id and slot order. */
  function seedParty(m: Loaded): void {
    const none = m.config.PARTY_SLOT_NONE;
    m.session.store.upsertMonster(monster(5n, ME, 3, 10));
    m.session.store.upsertMonster(monster(3n, ME, 1, 0));
    m.session.store.upsertMonster(monster(6n, PEER, 0, 10));
    m.session.store.upsertMonster(monster(1n, ME, 2, 10));
    m.session.store.upsertMonster(monster(4n, ME, none, 10));
    m.session.store.upsertMonster(monster(2n, ME, 0, 10));
    m.session.store.reconcileTradeSessionsFromView([
      {
        ...tradeSession(9n, ME, PEER),
        openerOffer: { ...EMPTY_OFFER, monsterIds: [5n] },
        openerConfirmed: true,
      },
    ]);
    m.session.store.flushBatch();
  }

  // KILLS: ownPartyIds dropping a fainted or traded party monster, including a boxed one, or reordered
  it('ownPartyIds lists every own party-slotted monster in store order, fainted and traded included, and no boxed one', async () => {
    const m = await fresh();
    seedParty(m);
    expect(m.ia.ownPartyIds()).toEqual([5n, 3n, 1n, 2n]);
  });

  // KILLS: eligibleChallengeIds including a fainted, traded or boxed monster, or out of slot order
  it('eligibleChallengeIds lists the conscious untraded party monsters in slot order', async () => {
    const m = await fresh();
    seedParty(m);
    expect(m.ia.eligibleChallengeIds()).toEqual([2n, 1n]);
  });
});
