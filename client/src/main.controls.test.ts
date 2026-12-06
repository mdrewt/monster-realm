// @vitest-environment happy-dom
/**
 * main.controls.test.ts: the booted Start / B / Select / typing-mode controls (ctl-6b, CTL6B.1 to
 * CTL6B.6).
 *
 * The adapters, the router rules, the pure stack rules and `typingKey` are proven in their own
 * pure suites. This file proves the SHELL: that a freshly imported main.ts sends real key events
 * through the router into the top frame's adapter and applies the command it gets back. Every case
 * dispatches real, bubbling KeyboardEvents at the real window listeners (or at the real focused
 * element, so the capture-phase Escape and the views' own stopPropagation are both in play) and
 * reads only what a player or a server can see: which overlays are shown, `defaultPrevented`,
 * which element holds focus, the intents sent to the (stubbed) enqueueMove reducer, the reducer
 * calls with their exact arguments, and the read-only `__game()` hook (`stack`, `navActive`).
 *
 * Harness: main.menu.test.ts's pattern, copied (vi.resetModules + a fresh import per test, recorded
 * window/document listeners detached in afterEach, one controllable clock, a controllable rAF, a
 * stubbed wasm pkg and SDK connection, the real client/index.html shell mounted first), with ONE
 * delta: every reducer call except enqueueMove is recorded WITH its arguments, so a test can assert
 * the exact reducer and payload a command reached. Battle and conversation fixtures are
 * main.input.test.ts's and main.dialogueDismiss.test.ts's.
 *
 * Escape means Start from this slice on: above a base it pops to the base, at the world base it
 * opens the main menu, on an Ongoing battle it opens the main menu over it (ctl-6c: the battle is
 * never hidden, B17), on a terminal outcome it continues. Backspace (B) pops exactly one frame.
 * Select (R, Slash, Shift+Slash) toggles help. The ctl-6c cases at the end of this file prove the
 * battle semantics: Start over a battle, A / B continuing an outcome, the battle-safe policy.
 * Inside a text field Escape stops typing and keeps the text; the next Escape acts as Start.
 *
 * Every key press is followed by its keyup: the keyboard source reads a second non-repeat keydown
 * of a code it holds as a lost keyup.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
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
import type { WasmMoveInput } from './convert/convert';
import type { ConnectionOptions } from './net/connection';
import type {
  StoreBattle,
  StoreBattleMonster,
  StoreMonsterPub,
  StoreTacticalBattle,
  StoreTradeSession,
} from './net/store';
// The test's own resolver instance (main.ts gets a fresh one per boot): both default to English, so
// `i18nT(id)` here is the text the shell paints for that id.
import { CATALOG_FR } from './ui/i18n/catalog.fr';
import { t as i18nT, tf as i18nTf } from './ui/i18n/resolver';
import type { NavInput } from './ui/nav';
import { TOAST_MS } from './ui/toast';

const H = vi.hoisted(() => ({
  identity: 'ab'.repeat(32),
  connectOpts: null as ConnectionOptions | null,
  /** Every enqueueMove the client issued. */
  sends: [] as unknown[],
  /** Every other reducer call, oldest first, with the exact argument object it received. */
  calls: [] as Array<{ name: string; args: unknown }>,
  /** The screen-adapter table main.ts's host reads: a mutable copy of the real one, re-made by the
   *  module mock below on every fresh import, so a ctl-7c case can swap ONE frame's adapter. */
  adapters: {} as Record<string, unknown>,
  /** ctl-10b: what the stubbed wasm `interact_candidates_coded` answers (the interaction RULE is
   *  the stub: `openFaceToFace` installs one that names the faced player). Reset by every boot. */
  interact: ((..._args: unknown[]) => []) as (...args: unknown[]) => unknown,
  /** qf-2: a per-reducer-name answer hook. When a name has an entry, the reducer's returned promise
   *  is the entry's (a deferred or rejecting one) instead of the recorded call's already-resolved
   *  promise; the call itself is still recorded in `calls`. Empty by default and reset by every
   *  boot, so every case outside the qf-2 block sees the unchanged recording mock. */
  answer: {} as Record<string, ((args: unknown) => Promise<void>) | undefined>,
  /** qf-2: what the connection stub's `linkFrozen()` answers (read live on each call). Reset by
   *  every boot; a case sets it AFTER its setup, right before the press under test. */
  frozen: false,
  /** qf-3: what the stubbed wasm `care_remaining_ms` answers (0n = ready). Reset by every boot to
   *  always-ready; the clock-source case swaps in a recorder. */
  careRemaining: (_last: bigint, _now: bigint): bigint => 0n,
}));

// wasm pkg: every name main.ts imports. apply_move is a real one-tile step on an open grid.
// ctl-10b: named fixture change: the interact export is a stub driven by `H.interact` (the trade
// wizard is now opened face to face, through A, so the rule must be answerable here).
// qf-3: named fixture change: the care-readiness export is a stub driven by `H.careRemaining`.
// bt-17 (named fixture change, BT17.1): the 1v1 view is purged, so a battle the player can SEE is a
// tactical one; the battle cases below seed a tactical row (`putBattle`) and the deploy / results
// panel is the shown owner. The deploy slot count is read through the lazily bound tactics rules port,
// which refuses a pkg missing any of its exports: these are main.dispatch.test.ts's minimal shapes
// (three spawn cells, three deploy slots from `tactics_deploy_slots`, an auto-pass forfeit of 4);
// nothing here reads anything past the deploy and results panels.
vi.mock('../../client-wasm/pkg/client_wasm.js', () => ({
  ...wasmPkgWalkingMock({
    interact: (...args: unknown[]) => H.interact(...args),
    careRemaining: (last: bigint, now: bigint) => H.careRemaining(last, now),
  }),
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

// The connection: capture the options; enqueueMove never settles, every other reducer records its
// name and arguments and resolves at once.
// qf-2: wrapped locally (test-util stays untouched): the recording mock's reducers proxy is put
// behind a second proxy that consults `H.answer` per reducer name AFTER the call was recorded.
vi.mock('./net/connection', () => {
  const base = connectionRecordingMock(H);
  // The recording mock hands back the SAME stub (the same `live` object) on every connect(), so the
  // reducers are wrapped exactly ONCE: a second wrap would nest the proxies, and the inner one would
  // create (and the outer discard) a second, rejected `answer()` promise per call.
  const wrapped = new WeakSet<object>();
  return {
    connect: (connectOpts: ConnectionOptions) => {
      const conn = base.connect(connectOpts);
      const live = conn.live() as unknown as {
        reducers: Record<string, (args: unknown) => Promise<void>>;
      };
      if (!wrapped.has(live)) {
        wrapped.add(live);
        // The stub is one shared plain object: its frozen flag is made controllable, once.
        (conn as unknown as { linkFrozen: () => boolean }).linkFrozen = () => H.frozen;
        const recording = live.reducers;
        live.reducers = new Proxy(
          {},
          {
            get: (_t, name) => (args: unknown) => {
              const recordedPromise = recording[String(name)]?.(args);
              const answer = H.answer[String(name)];
              return answer === undefined ? recordedPromise : answer(args);
            },
          },
        ) as Record<string, (args: unknown) => Promise<void>>;
      }
      return conn;
    },
  };
});

vi.mock('./observability/telemetry', async (importOriginal) =>
  telemetryMock(await importOriginal<typeof import('./observability/telemetry')>()),
);

// The screen-adapter table: the real module with SCREEN_ADAPTERS replaced by a mutable copy of
// itself (every entry the same legacy adapter, so nothing changes until a case swaps one).
vi.mock('./ui/screens/index', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./ui/screens/index')>();
  H.adapters = { ...actual.SCREEN_ADAPTERS };
  return { ...actual, SCREEN_ADAPTERS: H.adapters };
});

// ts-6b-5 (named fixture change): the shipped bundle has one choice per node, so a click on a choice
// with an index above 0 had no real button. The real bundle plus ONE fixture tree (`ts6b5_pick`:
// node `start` and node `next`, three choices each) gives the real dialogue view real choice buttons.
vi.mock('./ui/dialogueContent', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./ui/dialogueContent')>();
  const node = (text: string) => ({
    text,
    choices: [
      { text: 'One', nextNodeId: null },
      { text: 'Two', nextNodeId: null },
      { text: 'Three', nextNodeId: null },
    ],
  });
  return {
    ...actual,
    DIALOGUE_TREES: new Map([
      ...actual.DIALOGUE_TREES,
      [
        'ts6b5_pick',
        {
          nodes: new Map([
            ['start', node('Pick one.')],
            ['next', node('Pick another.')],
          ]),
        },
      ],
    ]),
  };
});

// The renderer: init(mount) appends a focusable canvas so main.ts can resolve its world focus.
vi.mock('./render/world', () => worldRendererMock());

// --- harness ------------------------------------------------------------------------------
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

async function boot(url?: string): Promise<void> {
  H.connectOpts = null;
  H.sends = [];
  H.calls = [];
  H.interact = () => [];
  H.answer = {};
  H.frozen = false;
  H.careRemaining = () => 0n;
  // qf-2: a case that boots under a locale names its URL; every other boot keeps the bare '/'
  // (afterEach resets it to '/').
  if (url !== undefined) window.history.replaceState(null, '', url);
  clock.t = 1000;
  vi.spyOn(performance, 'now').mockImplementation(() => clock.t);
  recorded = [];
  mountIndexHtmlShell();
  recordListeners(window);
  recordListeners(document);
  stubRaf();
  vi.resetModules();
  await import('./main');
  opts = await vi.waitFor(
    () => {
      if (H.connectOpts === null) throw new Error('connect() not reached yet');
      return H.connectOpts;
    },
    { timeout: 5_000, interval: 5 },
  );
}

async function bootReady(url?: string): Promise<void> {
  await boot(url);
  opts.onReady(H.identity);
}

const EID = 7n;
const NPC_ENTITY = 11n;
const WILD_IDENTITY = '0'.repeat(64);
const OTHER_IDENTITY = 'cd'.repeat(32);
const BATTLE_ID = 101n;

/** Deliver one authoritative batch: the own player + character at (2, 6), every send acked. */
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
      ackedSeq: BigInt(H.sends.length),
      writtenAtMs: 0n,
      held: false,
    },
    t,
  );
  opts.store.flushBatch();
}

/** The world plus one dialogue NPC one tile east of the player, in one batch. */
function seedWorld(t: number): void {
  opts.store.upsertNpc({
    entityId: NPC_ENTITY,
    npcId: 'guide',
    zoneId: 0,
    homeX: 3,
    homeY: 6,
    wanderRadius: 0,
    dialogueTreeId: 'no-such-tree',
    interaction: { kind: 'dialogue' },
  });
  opts.store.upsertCharacter(
    {
      entityId: NPC_ENTITY,
      zoneId: 0,
      tileX: 3,
      tileY: 6,
      facing: 'South',
      action: 'Idle',
      moveStartedAtMs: 0n,
      moveQueue: [] as WasmMoveInput[],
      ackedSeq: 0n,
      writtenAtMs: 0n,
      held: false,
    },
    t,
  );
  server(t);
}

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

/** A wild battle row for the booted player. */
function battleRow(battleId: bigint, outcome: string): StoreBattle {
  return {
    battleId,
    playerIdentity: H.identity,
    opponentIdentity: WILD_IDENTITY,
    outcome,
    turnNumber: 1,
    sideA: { active: 0, team: [BATTLE_MONSTER] },
    sideB: { active: 0, team: [BATTLE_MONSTER] },
    partyMonsterIds: [1n],
    opponentMonsterIds: [],
    createdAtMs: 0n,
    weather: null,
  };
}

/** An own monster at `partySlot` (the anchor's party member the deploy panel lists). */
function ownMonster(monsterId: bigint, partySlot: number): StoreMonsterPub {
  return {
    monsterId,
    ownerIdentity: H.identity,
    speciesId: 1,
    nickname: `m${monsterId}`,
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
    tier: 0,
    essence: {} as StoreMonsterPub['essence'],
    trustTier: 'Unknown' as StoreMonsterPub['trustTier'],
    qualityTimeTier: 0,
    nutritionPct: 0,
    lastCareAtMs: 0n,
  };
}

/** The `my_tactical_battle` row of `battleId` in `phase` (main.dispatch.test.ts's field set). */
function tacticalRow(
  battleId: bigint,
  phase: StoreTacticalBattle['phase'],
  kind: StoreTacticalBattle['kind'] = 'Wild',
): StoreTacticalBattle {
  return {
    battleId,
    kind,
    format: 1,
    mapId: 13,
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

/** A battle row arrives (Ongoing by default), in one batch at clock `t`.
 *  bt-17 (named fixture change, BT17.1): an anchor with NO tactical row shows no battle view after
 *  the purge (the stack still holds the battle base), and the cases that call this assert the battle
 *  ON SCREEN; so the battle arrives as the server now delivers it — the anchor, the own party
 *  monster, and its tactical row: `Deploying` while Ongoing (the deploy panel is the shown owner),
 *  `Finished` once terminal (the results panel owns the outcome frame). */
function putBattle(battleId: bigint, t: number, outcome = 'Ongoing'): void {
  const row = battleRow(battleId, outcome);
  for (const [slot, id] of row.partyMonsterIds.entries())
    opts.store.upsertMonster(ownMonster(id, slot));
  opts.store.upsertBattle(row);
  opts.store.reconcileTacticalBattlesFromView([
    tacticalRow(battleId, outcome === 'Ongoing' ? 'Deploying' : 'Finished'),
  ]);
  server(t);
}

/**
 * ts-6b-5: the guide NPC re-seeded with the fixture tree `ts6b5_pick` (three real choice buttons) and,
 * with `shop`, the greet-then-shop interaction and its shop row (a real Shop button). One batch at
 * `t`; call it BEFORE `startConversation`.
 */
function seedPickNpc(t: number, shop = false): void {
  opts.store.upsertNpc({
    entityId: NPC_ENTITY,
    npcId: 'guide',
    zoneId: 0,
    homeX: 3,
    homeY: 6,
    wanderRadius: 0,
    dialogueTreeId: 'ts6b5_pick',
    interaction: shop ? { kind: 'shop', shopId: 1 } : { kind: 'dialogue' },
  });
  if (shop) opts.store.upsertShop({ shopId: 1, name: 'General Store' });
  server(t);
}

/**
 * ts-6b-5: a node has arrived at clock `t0` (its batch ran): pump one frame so the screen keys the
 * node and paints it, and, if no row is painted active yet, a Down and an Up paint the cursor (the
 * pointer seeks from the painted cursor). A reveal begins at the first of these (at most `t0 + 40`),
 * so a click from `t0 + 700` on is past it.
 */
function armDialogue(t0: number): void {
  frame(t0 + 10);
  if (byId('dialogue-choices').querySelector('.is-active') === null) {
    tap('ArrowDown', t0 + 20);
    tap('ArrowUp', t0 + 40);
  }
  expect(
    byId('dialogue-choices').querySelector('.is-active'),
    'fixture: the dialogue cursor is painted',
  ).not.toBeNull();
}

function startConversation(t: number): void {
  opts.store.upsertConversation({
    ownerIdentity: H.identity,
    npcEntityId: NPC_ENTITY,
    currentNodeId: 'start',
  });
  server(t);
}
function endConversation(t: number): void {
  opts.store.removeConversation(H.identity);
  server(t);
}

interface FireOpts {
  readonly target?: EventTarget;
  readonly init?: KeyboardEventInit;
}
/** Dispatch one cancelable, bubbling key event at clock `t` and return it. */
function fire(type: 'keydown' | 'keyup', code: string, t: number, o: FireOpts = {}): KeyboardEvent {
  clock.t = t;
  const event = new KeyboardEvent(type, { code, bubbles: true, cancelable: true, ...o.init });
  (o.target ?? window).dispatchEvent(event);
  return event;
}

/** A tap: keydown at `t`, keyup 5 ms later. Returns the keydown. */
function tap(
  code: string,
  t: number,
  init?: KeyboardEventInit,
  target?: EventTarget,
): KeyboardEvent {
  const down = fire('keydown', code, t, { init, target });
  fire('keyup', code, t + 5, { init, target });
  return down;
}

/** Let queued microtasks and zero-delay timers run (a settled reducer promise, a deferred focus). */
const flush = (): Promise<void> => new Promise<void>((resolve) => setTimeout(resolve, 0));

/** Display of the element and every ancestor: shown unless some inline `display` is `none`. */
const isShown = (el: Element): boolean => {
  for (let n: Element | null = el; n instanceof HTMLElement; n = n.parentElement) {
    if (n.style.display === 'none') return false;
  }
  return true;
};
const shownById = (id: string): boolean => {
  const el = document.getElementById(id);
  if (el === null) throw new Error(`#${id} is not in the document`);
  return isShown(el);
};
const shownByTestId = (testId: string): boolean => {
  const el = document.querySelector(`[data-testid="${testId}"]`);
  if (el === null) throw new Error(`[data-testid="${testId}"] is not in the document`);
  return isShown(el);
};
const byId = (id: string): HTMLElement => {
  const el = document.getElementById(id);
  if (el === null) throw new Error(`#${id} is not in the document`);
  return el;
};

const menuShown = (): boolean => shownById('menu-overlay');
const helpShown = (): boolean => shownById('help-overlay');
const renameShown = (): boolean => shownById('rename-overlay');
const proposeShown = (): boolean => shownById('tradepropose-overlay');
const tradeShown = (): boolean => shownById('trade-overlay');
const questLogShown = (): boolean => shownById('quest-log-overlay');
const rankingsShown = (): boolean => shownById('leaderboard-title');
const dialogueShown = (): boolean => shownById('dialogue-overlay');
const claimShown = (): boolean => shownById('claim-overlay');
const boxShown = (): boolean => shownByTestId('box-title');
// bt-17 (named fixture change): the battle roots are LAZY now (deploy, results, shell; several may
// exist, hidden), so "a battle is shown" is "some battle-title in the document is displayed" — no
// longer the first one, which threw when absent.
const battleShown = (): boolean =>
  [...document.querySelectorAll('[data-testid="battle-title"]')].some(isShown);

interface FrameJson {
  readonly kind: string;
  readonly id?: string;
  readonly [key: string]: unknown;
}
interface GameHook {
  readonly stack: FrameJson[];
  readonly navActive: string | null;
}
const game = (): GameHook => (window as unknown as { __game: () => GameHook }).__game();
/** The raw stack, base first (a base is `{kind:'world'}` or `{kind:'battle', battleId}`). */
const stack = (): FrameJson[] => game().stack;
/** The stack as base-first names: the base kind, then each upper frame's overlay id. */
const stackNames = (): string[] =>
  stack().map((f) => (f.kind === 'screen' || f.kind === 'prompt' ? (f.id as string) : f.kind));
const navActive = (): string | null => game().navActive;

/** Every recorded reducer call of one name, in order. */
const callsOf = (name: string): Array<{ name: string; args: unknown }> =>
  H.calls.filter((c) => c.name === name);

/** Put `text` into a field the way a user does: set the value, then fire its input event. */
function typeInto(el: HTMLInputElement, text: string): void {
  el.value = text;
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

const FACED_ENTITY = 99n;

/**
 * ctl-10b (named intentional change): O no longer opens the trade wizard. The one way in is face to
 * face: another online player, with a character row, stands on the faced tile; the stubbed wasm rule
 * names that player; A opens the picker (Trade, Challenge); A on the first row (Trade) opens the
 * wizard on Offer with that player pre-selected. Delivers one batch at `t` (the player and the
 * own character), then the two presses at `t + 10` and `t + 30` (each with its keyup 5 ms later).
 * ts-3 (named intentional change, the Strangler): the wizard is gone. The batch also carries a
 * `my_trade_session` row the booted player opened with Zed (session 5), so A on Trade opens the
 * session editor on it at once (no open_trade_session is waited on).
 */
function openFaceToFace(t: number): void {
  opts.store.reconcileTradeSessionsFromView([
    {
      sessionId: 5n,
      opener: H.identity,
      partner: OTHER_IDENTITY,
      openerOffer: { monsterIds: [], items: [], currency: 0n, cards: [] },
      partnerOffer: { monsterIds: [], items: [], currency: 0n, cards: [] },
      openerConfirmed: false,
      partnerConfirmed: false,
      revision: 1n,
      createdAtMs: 900n,
    } satisfies StoreTradeSession,
  ]);
  H.interact = (...args: unknown[]) => {
    const entities = args[4] as ReadonlyArray<{ kind: string; id: string }>;
    const at = entities.findIndex((e) => e.kind === 'player' && e.id === FACED_ENTITY.toString());
    return at === -1 ? [] : [at];
  };
  opts.store.upsertPlayer({
    identity: OTHER_IDENTITY,
    entityId: FACED_ENTITY,
    name: 'Zed',
    online: true,
    discriminator: 0,
    leadLevel: 0,
  });
  opts.store.upsertCharacter(
    {
      entityId: FACED_ENTITY,
      zoneId: 0,
      tileX: 3,
      tileY: 6,
      facing: 'West',
      action: 'Idle',
      moveStartedAtMs: 0n,
      moveQueue: [] as WasmMoveInput[],
      ackedSeq: 0n,
      writtenAtMs: 0n,
      held: false,
    },
    t,
  );
  server(t);
  tap('Enter', t + 10);
  tap('Enter', t + 30);
}

/** Boot, join, open the menu with M and walk the cursor down `downs` entries. */
async function bootAtMenu(downs = 0): Promise<void> {
  await bootReady();
  server(1000);
  tap('KeyM', 1010);
  expect(menuShown(), 'precondition: M opened the menu').toBe(true);
  for (let i = 0; i < downs; i += 1) tap('ArrowDown', 1100 + i * 100);
}

describe('main.ts Start / B / Select / typing mode (runtime, ctl-6b)', { sequential: true }, () => {
  afterEach(() => {
    for (const r of recorded) r.target.removeEventListener(r.type, r.handler, r.options);
    recorded = [];
    while (restorers.length > 0) restorers.pop()?.();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    raf.cb = null;
    window.history.replaceState(null, '', '/');
    document.body.replaceChildren();
  });

  // ------------------------------------------------------------------------------------------
  // CTL6B.1: one dispatch
  // ------------------------------------------------------------------------------------------

  it('CTL6B-1-MAIN-DISPATCH: commands and view callbacks reach their reducers through the one dispatch with the exact arguments (challenge accept vs decline from the Social sheet, rename submit, dialogue choices), and a Backspace pop of the dialogue frame dismisses once', async () => {
    // WRONG IMPL KILLED: a dispatch arm wired to the wrong reducer (Accept and Decline on the same
    // incoming challenge: a swapped arm accepts what the player declined), a Decline sent without
    // its Yes / No question, an arm that drops or reshapes an argument (the challenge id, the
    // trimmed name, the choice index), a command or view callback that no longer reaches its
    // reducer at all (every arm is pinned by its payload), and a command path (Backspace over the
    // dialogue frame: router -> pop command -> dispatch -> dismissDialogue) that never reaches the
    // reducer or reaches it twice. The pair is answered on the Social sheet with the keys (Enter
    // on the challenge row, Enter on Accept; Enter, ArrowDown to Decline, Enter, ArrowUp to Yes,
    // Enter).
    await bootReady();
    seedWorld(1000);

    // --- a same-row pair: acceptChallenge vs declineChallenge for challenge 5 ----------------
    opts.store.upsertChallenge({
      challengeId: 5n,
      challenger: OTHER_IDENTITY,
      target: H.identity,
      challengerPartyIds: [],
      status: 'Pending',
      createdAtMs: 0n,
    });
    server(1010);
    // The incoming challenge does not auto-show Social: the world stays alone, and P opens the
    // Social frame through the menu.
    expect(stackNames(), 'precondition: the incoming challenge leaves the world alone').toEqual([
      'world',
    ]);
    tap('KeyP', 1020);
    expect(stackNames(), 'precondition: the Social frame is open over the menu').toEqual([
      'world',
      'menuView',
      'social',
    ]);
    const sheetSelected = (): string | null =>
      document
        .querySelector('#social-sheet [aria-selected="true"]')
        ?.getAttribute('data-nav-key') ?? null;
    const answers = (): Array<{ name: string; args: unknown }> =>
      H.calls.filter((c) => c.name === 'acceptChallenge' || c.name === 'declineChallenge');
    expect(answers(), 'precondition: nothing sent yet').toEqual([]);

    tap('Enter', 1030); // A on the incoming challenge: its sheet, the cursor on Accept
    expect(sheetSelected(), 'precondition: the target is offered Accept, selected').toBe('accept');
    tap('Enter', 1040); // A on Accept
    expect(answers(), 'Accept sends acceptChallenge for this challenge').toEqual([
      { name: 'acceptChallenge', args: { challengeId: 5n, partyIds: [] } },
    ]);
    await flush();
    tap('Enter', 1050); // the sheet again (the challenge is still listed: no batch removed it)
    tap('ArrowDown', 1060); // Decline
    expect(sheetSelected(), 'precondition: Decline is selected').toBe('decline');
    tap('Enter', 1070); // Decline asks Yes / No, on No
    tap('ArrowUp', 1080); // Yes
    expect(
      document
        .querySelector('#social-confirm [aria-selected="true"]')
        ?.getAttribute('data-nav-key'),
      'precondition: Yes is selected',
    ).toBe('yes');
    expect(answers(), 'the question sends nothing').toHaveLength(1);
    tap('Enter', 1090); // A on Yes
    expect(answers(), 'Decline sends declineChallenge for the same challenge').toEqual([
      { name: 'acceptChallenge', args: { challengeId: 5n, partyIds: [] } },
      { name: 'declineChallenge', args: { challengeId: 5n } },
    ]);
    await flush();
    expect(stackNames(), 'precondition: the Social frame is still open').toEqual([
      'world',
      'menuView',
      'social',
    ]);
    tap('Backspace', 1100); // B at the list pops the Social frame
    expect(stackNames(), 'precondition: the Social frame closed').toEqual(['world', 'menuView']);
    tap('Backspace', 1110); // B pops the menu
    expect(stackNames(), 'precondition: the menu closed').toEqual(['world']);

    // --- rename submit: set_profile_name with the trimmed draft ------------------------------
    tap('KeyN', 1200);
    expect(renameShown(), 'precondition: the rename overlay opened').toBe(true);
    typeInto(byId('rename-input') as HTMLInputElement, '  Zed  ');
    (byId('rename-submit') as HTMLButtonElement).click();
    expect(callsOf('setProfileName'), 'the trimmed name reaches set_profile_name once').toEqual([
      { name: 'setProfileName', args: { name: 'Zed' } },
    ]);
    await flush();
    // uif-16b (named intentional change): over the one Profile frame a second N is Start only when
    // focus is already in the Name section (else it moves focus there, UIF16B.5), so the frame is
    // closed with Start itself. Was: `tap('KeyN', 1300)`, the same key.
    tap('Escape', 1300);
    expect(renameShown(), 'precondition: the rename overlay closed').toBe(false);

    // --- dialogue: choice clicks (a pair) and the pop command's dismiss ------------------------
    seedPickNpc(1390);
    startConversation(1400);
    expect(dialogueShown(), 'precondition: the server opened the dialogue').toBe(true);
    // ts-6b-5 (named intentional change): the clicks are on the REAL rendered choice buttons of the
    // fixture tree, once the text reveal is over (700 ms after the node), and the pair is more than
    // DIALOGUE_RESEND_MS apart (a second send inside it is swallowed). Was: fake buttons appended
    // to the overlay, clicked at once.
    armDialogue(1400);
    clickChoice('2', 2200);
    clickChoice('0', 3300);
    expect(
      callsOf('advanceDialogue'),
      'each choice reaches advance_dialogue with its own index',
    ).toEqual([
      { name: 'advanceDialogue', args: { choiceIdx: 2 } },
      { name: 'advanceDialogue', args: { choiceIdx: 0 } },
    ]);
    expect(callsOf('dismissDialogue'), 'precondition: no dismiss yet').toEqual([]);
    const back = tap('Backspace', 3400);
    expect(back.defaultPrevented, 'the consumed B press is prevented').toBe(true);
    expect(callsOf('dismissDialogue'), 'popping the dialogue frame dismisses exactly once').toEqual(
      [{ name: 'dismissDialogue', args: {} }],
    );
  });

  it('a double click on a dialogue choice sends advanceDialogue once, and a click during the text reveal only finishes the reveal', async () => {
    // WRONG IMPL KILLED: a choice click that dispatches advanceDialogue directly (today: every
    // click sends, so a double click advances twice and lands on the next, unseen node), a click
    // that skips the reveal gate (a click on a node still revealing sends at once instead of
    // finishing the text), and a second click inside DIALOGUE_RESEND_MS that is not swallowed.
    // Both halves click the REAL rendered button (the fixture tree `ts6b5_pick`, three choices).
    const reveal = (): boolean => byId('dialogue-node-text').classList.contains('is-revealing');
    const choiceBtn = (idx: number): HTMLElement => {
      const el = document.querySelector<HTMLElement>(
        `#dialogue-choices [data-choice-idx="${idx}"]`,
      );
      if (el === null) throw new Error(`fixture: no rendered choice button ${idx}`);
      return el;
    };
    await bootReady();
    seedWorld(1000);
    seedPickNpc(1005);
    startConversation(1010);
    armDialogue(1010);
    expect(dialogueShown(), 'precondition: the dialogue is open').toBe(true);

    // Part 1: past the reveal, two clicks 50 ms apart send exactly one advance, for that choice.
    clock.t = 1800;
    choiceBtn(2).click();
    clock.t = 1850;
    choiceBtn(2).click();
    expect(
      callsOf('advanceDialogue'),
      'a double click advances once, with the clicked choice`s index',
    ).toEqual([{ name: 'advanceDialogue', args: { choiceIdx: 2 } }]);

    // Part 2: the server answers with the next node; while its text reveals, one click sends
    // nothing and finishes the reveal, and the click after it sends the advance once.
    opts.store.upsertConversation({
      ownerIdentity: H.identity,
      npcEntityId: NPC_ENTITY,
      currentNodeId: 'next',
    });
    server(3000);
    armDialogue(3000);
    expect(reveal(), 'precondition: the new node`s text is revealing').toBe(true);
    clock.t = 3100;
    choiceBtn(1).click();
    expect(callsOf('advanceDialogue'), 'a click during the reveal sends nothing').toHaveLength(1);
    frame(3110);
    expect(reveal(), 'the click finished the reveal').toBe(false);
    clock.t = 3200;
    choiceBtn(1).click();
    expect(callsOf('advanceDialogue'), 'the click after the reveal sends the advance once').toEqual(
      [
        { name: 'advanceDialogue', args: { choiceIdx: 2 } },
        { name: 'advanceDialogue', args: { choiceIdx: 1 } },
      ],
    );
  });

  // ------------------------------------------------------------------------------------------
  // CTL6B.2: Start (Escape or M)
  // ------------------------------------------------------------------------------------------

  it('CTL6B-2-MAIN-ESCAPE-POPS-TO-BASE: one Escape with a child over the menu closes both and returns to the world base, where the world walks again', async () => {
    // WRONG IMPL KILLED: an Escape that closes only the top frame (the old Escape stack: the menu
    // would stay up under the closed child), an Escape that is not prevented, a pop that closes the
    // overlays but leaves the stack mirroring them (movement stays dead), and a base that is not the
    // world after the pop.
    await bootAtMenu(2);
    expect(navActive(), 'precondition: the cursor is on Journal').toBe('journal');
    tap('Enter', 1400);
    expect(questLogShown(), 'precondition: the child is open above the menu').toBe(true);
    expect(stackNames()).toEqual(['world', 'menuView', 'questLogView']);

    const esc = tap('Escape', 1500);
    expect(esc.defaultPrevented, 'the consumed Start press is prevented').toBe(true);
    expect(questLogShown(), 'the child is closed').toBe(false);
    expect(menuShown(), 'and the menu with it').toBe(false);
    expect(stackNames(), 'the stack is the bare world').toEqual(['world']);
    expect(navActive(), 'a closed menu has no active entry').toBeNull();

    // The base is live: a fresh D-pad press at the world steps once.
    const before = H.sends.length;
    fire('keydown', 'KeyW', 1600);
    expect(H.sends.length, 'the world walks again').toBe(before + 1);
    fire('keyup', 'KeyW', 1605);
  });

  it('Escape from a menu sub-list child pops straight to the world: the Controls screen over Options > Controls closes with the menu', async () => {
    // WRONG IMPL KILLED: a pop-to-base that stops at the menu's sub-list level, and one that closes
    // the child and leaves the menu painted.
    // uif-15b (named intentional change, UIF15B.1): Social is a root leaf with no sub-list, so the
    // sub-list child is Profile > Privacy. Was: Social > Rankings (the leaderboard).
    // uif-16b (named intentional change, UIF16B.1): Profile is a root leaf too (one frame), so the
    // sub-list child is Options > Controls. Was: Profile > Privacy (the privacy screen).
    // uif-15c (named intentional change, UIF15C.1): Options is gone; Controls is a root entry, six
    // Downs from Monsters (the title keeps its old name). Was: five Downs onto Options, A, Down.
    await bootAtMenu(6);
    expect(navActive(), 'precondition: the cursor is on Controls').toBe('controls');
    tap('Enter', 1800);
    expect(stackNames(), 'precondition: the Controls screen opened over the menu').toEqual([
      'world',
      'menuView',
      'controlsView',
    ]);

    tap('Escape', 1900);
    expect(menuShown(), 'the menu is closed with it').toBe(false);
    expect(stackNames()).toEqual(['world']);
  });

  it('CTL6B-2-MAIN-START-OPENS-MENU: at the world base Escape and M open the main menu once joined, a second Escape closes it, and before joining Escape opens nothing', async () => {
    // WRONG IMPL KILLED: an Escape that still only closes (red today: the menu never opens), an
    // open that skips the join guard (the menu's screens read store state keyed by identity, which
    // is '' before join), a Start that toggles on the wrong frame, and an M that no longer opens.
    await boot();
    tap('Escape', 1010);
    expect(menuShown(), 'before joining, Escape opens no menu').toBe(false);
    expect(stackNames()).toEqual(['world']);
    // Anti-vacuity: the same press does open it once the player has joined.
    opts.onReady(H.identity);
    server(1100);
    const esc = tap('Escape', 1200);
    expect(menuShown(), 'joined: Escape at the world opens the menu').toBe(true);
    expect(esc.defaultPrevented, 'and is prevented').toBe(true);
    expect(stackNames()).toEqual(['world', 'menuView']);
    expect(navActive(), 'on the first entry').toBe('monsters');

    tap('Escape', 1300);
    expect(menuShown(), 'a second Escape (Start over a frame) closes it').toBe(false);
    expect(stackNames()).toEqual(['world']);

    tap('KeyM', 1400);
    expect(menuShown(), 'M is Start too: it opens the menu').toBe(true);
    expect(stackNames()).toEqual(['world', 'menuView']);
    tap('KeyM', 1500);
    expect(menuShown(), 'and closes it').toBe(false);
    expect(stackNames()).toEqual(['world']);
  });

  // ------------------------------------------------------------------------------------------
  // The close-edge focus return (ADR-0206 D4): judged at the CLOSE, acted on at the frame edge
  // ------------------------------------------------------------------------------------------

  it('S5T-FOCUS-SETTLED-BY-CLOSE: a close that restored focus to a visible control never steals it at the frame edge — the chip blurred before the frame leaves focus on <body>, not the canvas', async () => {
    // WRONG IMPL KILLED: the frame-time `a === document.body` clause of the world-edge focus return
    // (the focus theft a11y.spec.ts saw in Chromium: the close restored focus to #chip-start, a later
    // blur in the same task left <body>, and the NEXT frame read that <body> as "the close left focus
    // nowhere" and yanked it to the world canvas). Also kills a fix that judges "adrift" at the
    // FRAME instead of at the close: at this frame focus IS on <body>, so only a judgement taken when
    // the stack's top went null (focus then on the visible chip: settled) keeps the canvas out of it.
    // S5T-FOCUS-ADRIFT-CLOSE-RETURNS below is the twin: the same edge, a close that left <body>.
    await bootReady();
    seedWorld(1000);
    frame(1000);
    expect(stackNames(), 'precondition: the world base').toEqual(['world']);
    const canvas = document.querySelector<HTMLElement>('#app canvas');
    expect(canvas, 'precondition: the mocked renderer mounted the world canvas').not.toBeNull();

    const chip = byId('chip-start');
    chip.focus();
    expect(document.activeElement, 'anti-vacuity: the Start chip really holds focus').toBe(chip);
    chip.click(); // the Start chip, pressed through the pointer dispatcher (data-button="Start")
    expect(stackNames(), 'the chip opened the menu over the world').toEqual(['world', 'menuView']);
    expect(menuShown(), 'the menu is shown').toBe(true);

    // ARMS the edge: the pump records menuView as the top overlay. Without this frame the final
    // frame sees no top -> null transition and the test measures nothing (S5T-FOCUS-NO-STEAL's lesson).
    frame(1100);

    tap('Escape', 1200);
    expect(stackNames(), 'Escape closed the menu back to the world').toEqual(['world']);
    expect(menuShown(), 'the menu is hidden').toBe(false);
    expect(
      document.activeElement,
      'precondition: closeOverlayA11y restored focus to the visible chip (the recorded return ' +
        'target); if this fails the test is measuring something other than a settled close',
    ).toBe(chip);

    // A later, unrelated focus move in the same task, before any frame runs.
    chip.blur();
    expect(document.activeElement, 'precondition: the blur left focus on <body>').toBe(
      document.body,
    );

    frame(1800); // the world edge (top menuView -> null)
    expect(
      document.activeElement,
      'the frame edge must not move focus: the close had already settled it on #chip-start, so ' +
        'the later blur to <body> is the player`s, not a close that left focus adrift',
    ).toBe(document.body);
    expect(
      document.activeElement,
      'focus was stolen to the world canvas (#app canvas) by the frame-edge focus return',
    ).not.toBe(canvas);
  });

  it('S5T-FOCUS-ADRIFT-CLOSE-RETURNS: a close that left focus on <body> still returns it to the canvas at the frame edge (ADR-0206 D4 kept)', async () => {
    // WRONG IMPL KILLED: a fix that deletes the frame-edge focus return, and one that judges every
    // close "settled" (so a keyboard player who opened the menu from the world never gets focus
    // back on the world region). The in-harness anti-vacuity twin of S5T-FOCUS-SETTLED-BY-CLOSE:
    // the ONE difference between them is where the close left focus.
    await bootReady();
    seedWorld(1000);
    frame(1000);
    expect(stackNames(), 'precondition: the world base').toEqual(['world']);
    const canvas = document.querySelector<HTMLElement>('#app canvas');
    expect(canvas, 'precondition: the mocked renderer mounted the world canvas').not.toBeNull();
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    expect(document.activeElement, 'precondition: <body> holds focus at the world').toBe(
      document.body,
    );

    tap('Escape', 1200); // Start at the world opens the menu; its return target is <body>
    expect(stackNames(), 'Escape opened the menu over the world').toEqual(['world', 'menuView']);
    expect(menuShown(), 'the menu is shown').toBe(true);
    frame(1300); // ARMS the edge

    tap('Escape', 1400);
    expect(stackNames(), 'Escape closed the menu back to the world').toEqual(['world']);
    expect(
      document.activeElement,
      'precondition: the close restored focus to <body> (happy-dom`s body.focus() succeeds): the ' +
        'close left focus adrift',
    ).toBe(document.body);

    frame(1900); // the world edge
    expect(
      document.activeElement,
      'the frame edge returns an adrift close`s focus to the world canvas (#app canvas)',
    ).toBe(canvas);
  });

  it('CTL6B-2-MAIN-ONGOING-BATTLE: Escape and M on an Ongoing battle open the menu over it and close it again, Backspace stays inert, the battle is never hidden, W predicts no step, and the same Escape continues a terminal outcome', async () => {
    // INTENTIONAL CHANGE (ctl-6c, CTL6C.1): Escape and M used to leave an Ongoing battle exactly as it
    // was (B17); they now open the main menu over it, and the same key closes it again. Backspace
    // stays inert at the bare battle base.
    // WRONG IMPL KILLED (B17): an Escape that hides the Ongoing battle (the old bare hide: the
    // character then walks into a battle the server rejects), a Start that still does nothing at
    // the battle (the menu never opens: red today), a Start that opens the menu and HIDES the
    // battle under it, a second Start that does not close the menu, a B that pops the battle base or
    // hides it or opens the menu, a movement gate that opens with the overlay hidden, and a
    // control-less test: the terminal outcome below proves the key works.
    await bootReady();
    seedWorld(1000);
    putBattle(BATTLE_ID, 1100);
    expect(battleShown(), 'precondition: the Ongoing battle is on screen').toBe(true);
    expect(stack(), 'precondition: the base is the battle').toEqual([
      { kind: 'battle', battleId: '101' },
    ]);
    const sent = H.sends.length;

    for (const [i, code] of ['Escape', 'KeyM'].entries()) {
      const at = 1200 + i * 200;
      tap(code, at);
      expect(menuShown(), `${code}: Start over an Ongoing battle opens the menu`).toBe(true);
      expect(battleShown(), `${code}: the Ongoing battle stays up under the menu`).toBe(true);
      expect(stack(), `${code}: the battle base with the menu above it`).toEqual([
        { kind: 'battle', battleId: '101' },
        { kind: 'screen', id: 'menuView', overBattle: '101' },
      ]);
      tap(code, at + 100);
      expect(menuShown(), `${code}: a second Start closes the menu`).toBe(false);
      expect(battleShown(), `${code}: the battle is still up after the menu closes`).toBe(true);
      expect(stack(), `${code}: the bare battle base again`).toEqual([
        { kind: 'battle', battleId: '101' },
      ]);
    }
    tap('Backspace', 1600);
    expect(battleShown(), 'Backspace: the Ongoing battle stays up').toBe(true);
    expect(stack(), 'Backspace: still the bare battle base').toEqual([
      { kind: 'battle', battleId: '101' },
    ]);
    expect(menuShown(), 'Backspace: B opens no menu over a battle').toBe(false);
    fire('keydown', 'KeyW', 1650);
    fire('keyup', 'KeyW', 1655);
    frame(1700);
    expect(H.sends.length, 'W predicts and sends no step over a battle base').toBe(sent);

    // Control: the SAME key on a terminal outcome continues it.
    putBattle(BATTLE_ID, 1800, 'SideAWins');
    expect(battleShown(), 'precondition: the outcome frame is up').toBe(true);
    expect(stack(), 'precondition: the outcome is a frame over the world').toEqual([
      { kind: 'world' },
      { kind: 'screen', id: 'battleView' },
    ]);
    tap('Escape', 1900);
    expect(battleShown(), 'control: Escape continues a terminal outcome').toBe(false);
    expect(stack()).toEqual([{ kind: 'world' }]);
  });

  it('CTL6B-2-MAIN-OUTCOME-CONTINUE: Escape continues a terminal outcome and it never re-pops; a second battle with a new id still shows and Backspace continues it too', async () => {
    // WRONG IMPL KILLED: a continue that hides the view without latching the dismissed id (the next
    // batch re-pops the outcome), one that latches an Ongoing battle's id, one that never latches the
    // NEWER terminal battle (a stale id would hide every later outcome), a B that does not continue,
    // and a pop-to-base that leaves the outcome frame on the stack.
    await bootReady();
    seedWorld(1000);
    putBattle(BATTLE_ID, 1100);
    expect(battleShown(), 'precondition: the first battle is on screen').toBe(true);
    putBattle(BATTLE_ID, 1200, 'SideAWins');
    expect(battleShown(), 'precondition: its outcome is shown').toBe(true);
    expect(stackNames()).toEqual(['world', 'battleView']);

    tap('Escape', 1300);
    expect(battleShown(), 'Escape continues the outcome').toBe(false);
    expect(stackNames()).toEqual(['world']);
    // The next batches (and a frame) must not bring it back.
    server(1400);
    frame(1410);
    server(1500);
    expect(battleShown(), 'it never re-pops on a later batch').toBe(false);
    expect(stackNames()).toEqual(['world']);

    // A second battle with a NEW id still shows its outcome, and Backspace continues it too.
    putBattle(102n, 1600);
    expect(battleShown(), 'precondition: the second battle is on screen').toBe(true);
    putBattle(102n, 1700, 'SideBWins');
    expect(battleShown(), 'the second outcome is not hidden by the first one`s latch').toBe(true);
    expect(stackNames()).toEqual(['world', 'battleView']);
    const back = tap('Backspace', 1800);
    expect(back.defaultPrevented, 'the consumed B press is prevented').toBe(true);
    expect(battleShown(), 'Backspace continues it').toBe(false);
    server(1900);
    server(2000);
    expect(battleShown(), 'and it does not re-pop either').toBe(false);
    expect(stackNames()).toEqual(['world']);

    // The world walks again.
    const before = H.sends.length;
    fire('keydown', 'KeyW', 2100);
    expect(H.sends.length, 'a fresh press steps once').toBe(before + 1);
    fire('keyup', 'KeyW', 2105);
  });

  it('CTL6B-2-MAIN-DIALOGUE-DISMISS: Escape on a conversation sends dismissDialogue once while it is pending (Escape x2, Backspace), the overlay stays until the server removes it, and a new conversation dismisses again', async () => {
    // WRONG IMPL KILLED: a Start that hides the dialogue client-side (it strands the server
    // player_conversation row), one that sends no dismiss, one that sends one per press (the in-
    // flight guard is the shop-open step's), a dismiss emitted when the SERVER ends the conversation
    // (a stray reducer call), a B that does not dismiss, and a dismiss flag that is never cleared by
    // the no-conversation batch (the second conversation would be undismissable).
    await bootReady();
    seedWorld(1000);
    startConversation(1010);
    expect(dialogueShown(), 'precondition: the server opened the dialogue').toBe(true);
    expect(stackNames()).toEqual(['world', 'dialogueView']);
    expect(callsOf('dismissDialogue'), 'precondition: nothing dismissed yet').toEqual([]);

    tap('Escape', 1100);
    expect(callsOf('dismissDialogue'), 'Escape dismisses once').toHaveLength(1);
    expect(dialogueShown(), 'the overlay is still up: only the server ends a conversation').toBe(
      true,
    );
    expect(stackNames(), 'and still mirrored on the stack').toEqual(['world', 'dialogueView']);
    tap('Escape', 1200);
    expect(callsOf('dismissDialogue'), 'a second Escape while pending sends nothing').toHaveLength(
      1,
    );
    tap('Backspace', 1300);
    expect(callsOf('dismissDialogue'), 'nor does Backspace').toHaveLength(1);
    expect(dialogueShown(), 'still up').toBe(true);

    // The server's batch removes the conversation: hidden, with no further dismiss.
    endConversation(1400);
    expect(dialogueShown(), 'hidden only after the no-conversation batch').toBe(false);
    expect(callsOf('dismissDialogue'), 'the server-side end sends no dismiss').toHaveLength(1);
    expect(stackNames()).toEqual(['world']);

    // A new conversation: Backspace dismisses it (the pending flag was cleared by that batch).
    startConversation(1500);
    expect(dialogueShown(), 'precondition: a second conversation opened').toBe(true);
    tap('Backspace', 1600);
    expect(callsOf('dismissDialogue'), 'the second conversation is dismissed').toHaveLength(2);
    expect(dialogueShown(), 'and stays until the server ends it').toBe(true);
    tap('Escape', 1700);
    expect(callsOf('dismissDialogue'), 'once while pending').toHaveLength(2);
    endConversation(1800);
    expect(dialogueShown()).toBe(false);
  });

  // ------------------------------------------------------------------------------------------
  // CTL6B.3: B pops exactly one frame
  // ------------------------------------------------------------------------------------------

  it('CTL6B-3-MAIN-BACKSPACE-ONE: Backspace closes only the top frame (the child over the menu, then the menu), backs a hotkey-opened leaf out into the menu one frame at a time, and is swallowed at the world base', async () => {
    // ctl-11a: a hotkey (J) now opens its leaf OVER the main menu, so Backspace from it returns to the
    // menu (one frame), not to the world; a second Backspace then closes the menu. Was: Q opened the
    // quest log with no menu under it and one Backspace closed it to the world.
    // WRONG IMPL KILLED: a B that pops to the base (the menu would close with its child), one that
    // pops nothing for a hotkey-opened leaf (red today: B is unrouted without the menu), one that
    // pops the base or opens the menu at the world, and a B at the world
    // base that falls through to the browser (Backspace navigates back).
    await bootAtMenu(2);
    tap('Enter', 1400);
    expect(questLogShown(), 'precondition: the child is open above the menu').toBe(true);
    const back = tap('Backspace', 1500);
    expect(back.defaultPrevented).toBe(true);
    expect(questLogShown(), 'the child closed').toBe(false);
    expect(menuShown(), 'the menu stays').toBe(true);
    expect(stackNames()).toEqual(['world', 'menuView']);
    tap('Backspace', 1600);
    expect(menuShown(), 'a second B closes the menu').toBe(false);
    expect(stackNames()).toEqual(['world']);

    // At the world base B is swallowed and opens nothing.
    const atWorld = tap('Backspace', 1700);
    expect(atWorld.defaultPrevented, 'B at the world base never reaches the browser').toBe(true);
    expect(menuShown()).toBe(false);
    expect(stackNames()).toEqual(['world']);

    // A hotkey-opened leaf has the menu under it: B backs out into the menu, one frame at a time.
    tap('KeyJ', 1800);
    expect(questLogShown(), 'precondition: J opened the quest log').toBe(true);
    expect(stackNames()).toEqual(['world', 'menuView', 'questLogView']);
    const close = tap('Backspace', 1900);
    expect(close.defaultPrevented).toBe(true);
    expect(questLogShown(), 'Backspace closed the hotkey-opened leaf').toBe(false);
    expect(menuShown(), 'and left the menu it was opened over').toBe(true);
    expect(stackNames(), 'one frame: the menu, not the world').toEqual(['world', 'menuView']);
    tap('Backspace', 2000);
    expect(menuShown(), 'a second B closes the menu').toBe(false);
    expect(stackNames()).toEqual(['world']);
  });

  it('CTL6B-3-MAIN-CLAIM: after C the claim overlay closes on Escape (with the menu it was opened over) and Backspace closes it back into that menu, and Escape does not also open the menu', async () => {
    // ctl-11a: C opens the claim overlay OVER the main menu (Profile > Account), so the stack gains
    // the menu, Escape (Start) closes both, and Backspace closes only the claim overlay and leaves
    // the menu. Was: [world, claimView] and Backspace returned straight to the world.
    // WRONG IMPL KILLED (B4): the claim overlay with no close path but its own toggle (the retired
    // Escape stack had no claim branch), a Start that closes it and then opens the menu in the same
    // press, and a B that is not routed for it.
    await bootReady();
    server(1000);
    tap('KeyC', 1010);
    expect(claimShown(), 'precondition: C opened the claim overlay').toBe(true);
    // uif-16b (named intentional change): C opens the one Profile frame (the Account section
    // inside it). Was: claimView.
    expect(stackNames()).toEqual(['world', 'menuView', 'profileView']);
    const esc = tap('Escape', 1100);
    expect(esc.defaultPrevented).toBe(true);
    expect(claimShown(), 'Escape closes the claim overlay').toBe(false);
    expect(menuShown(), 'and the menu beneath it, not re-opened in the same press').toBe(false);
    expect(stackNames()).toEqual(['world']);

    tap('KeyC', 1200);
    expect(claimShown(), 'precondition: C reopened it').toBe(true);
    tap('Backspace', 1300);
    expect(claimShown(), 'Backspace closes it too').toBe(false);
    expect(menuShown(), 'back into the menu it was opened over').toBe(true);
    expect(stackNames()).toEqual(['world', 'menuView']);
  });

  // ------------------------------------------------------------------------------------------
  // CTL6B.4: Select toggles help
  // ------------------------------------------------------------------------------------------

  it('CTL6B-4-MAIN-SELECT-HELP: Slash (bare or with Shift) and R each toggle help open and closed and are prevented; a "?" key on a non-Slash code does nothing', async () => {
    // WRONG IMPL KILLED (r2-016): a bare "/" that does nothing (the retired e.key === "?" branch),
    // a Shift+Slash that no longer works, an R that is unbound, a help that can only open (the
    // second press must close), a Select that is not prevented (Slash would trigger quick-find),
    // and a branch that still reads the typed glyph (a "?" on another code would open help).
    await bootReady();
    server(1000);
    expect(helpShown(), 'precondition: help starts closed').toBe(false);

    const bare = tap('Slash', 1010, { key: '/' });
    expect(bare.defaultPrevented, 'Slash is prevented').toBe(true);
    expect(helpShown(), 'a bare Slash opens help').toBe(true);
    expect(stackNames()).toEqual(['world', 'helpView']);

    const shifted = tap('Slash', 1100, { key: '?', shiftKey: true });
    expect(shifted.defaultPrevented, 'Shift+Slash is prevented').toBe(true);
    expect(helpShown(), 'Shift+Slash closes it (a toggle)').toBe(false);
    expect(stackNames()).toEqual(['world']);

    tap('Slash', 1200, { key: '?', shiftKey: true });
    expect(helpShown(), 'Shift+Slash opens it').toBe(true);
    tap('Slash', 1300, { key: '/' });
    expect(helpShown(), 'a bare Slash closes it').toBe(false);

    const r = tap('KeyR', 1400);
    expect(r.defaultPrevented, 'R is prevented').toBe(true);
    expect(helpShown(), 'R opens help').toBe(true);
    tap('KeyR', 1500);
    expect(helpShown(), 'R closes it').toBe(false);
    expect(stackNames()).toEqual(['world']);

    // The glyph alone is not Select: a "?" typed on some other physical key does nothing.
    const stray = tap('Digit8', 1600, { key: '?', shiftKey: true });
    expect(helpShown(), 'a "?" on a non-Slash code opens nothing').toBe(false);
    expect(stray.defaultPrevented, 'and is left to the browser').toBe(false);
    expect(stackNames()).toEqual(['world']);
  });

  it('Select works before joining: Slash and R open and close help while identity is still empty', async () => {
    // WRONG IMPL KILLED: an identity guard on help (help is display-only and has worked pre-join
    // since it shipped), while the menu keeps its guard.
    await boot();
    const slash = tap('Slash', 1010, { key: '/' });
    expect(slash.defaultPrevented).toBe(true);
    expect(helpShown(), 'a bare Slash opens help before join').toBe(true);
    tap('KeyR', 1100);
    expect(helpShown(), 'R closes it').toBe(false);
    tap('KeyR', 1200);
    expect(helpShown(), 'and opens it').toBe(true);
    tap('Slash', 1300, { key: '?', shiftKey: true });
    expect(helpShown(), 'Shift+Slash closes it').toBe(false);
  });

  // ------------------------------------------------------------------------------------------
  // CTL6B.5: typing mode
  // ------------------------------------------------------------------------------------------

  it('CTL6B-5-MAIN-RENAME-TYPING: Escape in the rename field stops typing and keeps the text, the next Escape closes, Escape on the focused submit closes, and letters typed in the field open no hotkey', async () => {
    // WRONG IMPL KILLED (B5): an Escape the view's own stopPropagation hides from the router (the
    // submit button case: nothing happened at all), an Escape in the field that closes the overlay
    // and wipes the draft, one that is not prevented (the field's own handler would then hide it),
    // one that leaves focus in the field (the second Escape would be typed into it), a typed letter
    // that fires a hotkey (typing "b" would open the box), and a stop that never lets the next
    // Escape act as Start.
    // ctl-11a: N opens the Name screen OVER the main menu (Profile > Name), so every stack here
    // carries `menuView` beneath it, and "no menu" becomes "no frame change": the menu that is
    // already there stays and no typed letter pops, replaces or adds a frame.
    await bootReady();
    server(1000);
    tap('KeyN', 1010);
    expect(renameShown(), 'precondition: N opened the rename overlay').toBe(true);
    const overlay = byId('rename-overlay');
    const input = byId('rename-input') as HTMLInputElement;
    const submit = byId('rename-submit') as HTMLButtonElement;
    input.focus();
    expect(document.activeElement, 'precondition: the field has focus').toBe(input);
    typeInto(input, 'Alice');
    expect(submit.disabled, 'precondition: a draft enables the submit button').toBe(false);

    // Letters typed in the field fire no hotkey and the draft survives.
    for (const [i, code] of ['KeyB', 'KeyI', 'KeyM', 'KeyR', 'Slash', 'KeyQ'].entries()) {
      fire('keydown', code, 1020 + i * 10, { target: input });
      fire('keyup', code, 1025 + i * 10, { target: input });
    }
    expect(boxShown(), 'typing b opens no box').toBe(false);
    // uif-16b (named intentional change): the Name field lives in the one Profile frame, here and in
    // the stop-typing stack below. Was: renameView.
    expect(
      stackNames(),
      'typing m (Start) opens or closes no menu: the one beneath the Name screen stays',
    ).toEqual(['world', 'menuView', 'profileView']);
    expect(helpShown(), 'typing r or / opens no help').toBe(false);
    expect(questLogShown(), 'typing q opens no quest log').toBe(false);
    expect(renameShown(), 'the overlay is still up').toBe(true);
    expect(input.value, 'and the draft is intact').toBe('Alice');

    // Escape #1: stop typing, keep the text, keep the overlay.
    const esc1 = fire('keydown', 'Escape', 1100, { target: input });
    fire('keyup', 'Escape', 1105, { target: input });
    expect(esc1.defaultPrevented, 'the stop-typing press is prevented').toBe(true);
    expect(renameShown(), 'the overlay stays').toBe(true);
    expect(input.value, 'the text is kept').toBe('Alice');
    expect(document.activeElement, 'focus left the field').not.toBe(input);
    expect(
      overlay.contains(document.activeElement),
      'and moved inside the overlay, not to the page',
    ).toBe(true);
    expect(
      stackNames(),
      'stopping typing is not Start: the menu beneath the Name screen is not popped with it',
    ).toEqual(['world', 'menuView', 'profileView']);

    // Escape #2 acts as Start on whatever now has focus.
    const active = document.activeElement as HTMLElement;
    fire('keydown', 'Escape', 1200, { target: active });
    fire('keyup', 'Escape', 1205, { target: active });
    expect(renameShown(), 'the second Escape closes the overlay').toBe(false);
    expect(stackNames()).toEqual(['world']);
    expect(menuShown(), 'and the menu beneath it, which is not re-opened').toBe(false);

    // B5: Escape on the focused submit button closes (the view's own listener hides it from the
    // window's bubble phase).
    tap('KeyN', 1300);
    expect(renameShown(), 'precondition: reopened').toBe(true);
    typeInto(input, 'Bob');
    submit.focus();
    expect(document.activeElement, 'precondition: the submit button has focus').toBe(submit);
    fire('keydown', 'Escape', 1400, { target: submit });
    fire('keyup', 'Escape', 1405, { target: submit });
    expect(renameShown(), 'Escape on the focused submit closes the overlay').toBe(false);
    expect(stackNames()).toEqual(['world']);
  });

  it('CTL6B-5-MAIN-ENTER-COMMITS: after Escape stops typing the text is kept, and Enter in the field commits it through set_profile_name exactly once', async () => {
    // WRONG IMPL KILLED: an Escape that wipes the draft (the later Enter would commit nothing), an
    // Enter that no longer reaches the owner's commit (the Command path), and an Enter that commits
    // twice (the router's A edge and the view's own listener both acting).
    await bootReady();
    server(1000);
    tap('KeyN', 1010);
    expect(renameShown(), 'precondition: the rename overlay opened').toBe(true);
    const input = byId('rename-input') as HTMLInputElement;
    input.focus();
    typeInto(input, 'Alice');

    fire('keydown', 'Escape', 1100, { target: input });
    fire('keyup', 'Escape', 1105, { target: input });
    expect(renameShown(), 'precondition: the overlay survived the first Escape').toBe(true);
    expect(input.value, 'precondition: the text was kept').toBe('Alice');
    expect(callsOf('setProfileName'), 'precondition: nothing committed yet').toEqual([]);

    input.focus();
    expect(document.activeElement, 'precondition: back in the field').toBe(input);
    fire('keydown', 'Enter', 1200, { target: input });
    fire('keyup', 'Enter', 1205, { target: input });
    expect(callsOf('setProfileName'), 'Enter commits the kept text once').toEqual([
      { name: 'setProfileName', args: { name: 'Alice' } },
    ]);
    expect(renameShown(), 'the overlay stays open on a commit').toBe(true);
  });

  // ts-3 (named intentional change, the Strangler): 'Escape in a trade-propose currency input stops
  // typing: the value is kept, focus moves inside the overlay, and the next Escape closes it' is
  // DELETED → survivor: the #rename-input stop-typing case above, in this describe (retired: wizard
  // deleted by spec §ts-3 Strangler; the session editor has no text field, so no typing mode).

  it('Escape on the session editor`s focused rows listbox is Start: it closes the editor directly in one press, and B on the editor closes it too', async () => {
    // INTENTIONAL CHANGE (ts-3, the Strangler): this case was "Escape on the trade-propose Offer
    // list and on a checkbox is Start ... and the pre-selected target select is disabled". The
    // wizard, its select and its checkboxes are gone; focus at open lands in the editor's rows
    // listbox (`#tradesession-rows`, focused by the view's first session paint; the registry
    // anchor is the static #tradepropose-submit Close button, ts-3.4). The checkbox and select
    // halves are retired with the wizard.
    // WRONG IMPL KILLED: a typing rule that treats the editor's listbox as a text field (Escape
    // would only "stop typing": a second press needed); an Escape hidden by an editor-owned
    // stopPropagation; an editor whose B does not pop (it would trap the player).
    await bootReady();
    server(1000);
    openFaceToFace(1010);
    expect(proposeShown(), 'precondition: the editor opened').toBe(true);
    expect(stackNames(), 'precondition: as the session editor frame').toEqual([
      'world',
      'tradeSessionView',
    ]);
    await flush(); // the overlay's deferred anchor focus, which must leave focus on the rows
    const rows = byId('tradesession-rows');
    expect(
      rows.contains(document.activeElement),
      'precondition: focus is inside the rows listbox',
    ).toBe(true);
    const focused = document.activeElement as HTMLElement;
    fire('keydown', 'Escape', 1100, { target: focused });
    fire('keyup', 'Escape', 1105, { target: focused });
    expect(proposeShown(), 'one Escape closes the editor').toBe(false);
    expect(stackNames()).toEqual(['world']);

    openFaceToFace(1200);
    expect(proposeShown(), 'precondition: reopened').toBe(true);
    tap('Backspace', 1300);
    expect(proposeShown(), 'B closes the editor').toBe(false);
    expect(stackNames()).toEqual(['world']);
  });

  it('a composing Escape is the browser`s: it is not prevented, does not blur the field and opens nothing, while a plain Escape in the same field stops typing', async () => {
    // WRONG IMPL KILLED: a typing rule that ignores IME composition (Escape cancels the composition
    // in the browser; stopping typing too would blur the field and eat the keystroke), and an
    // Escape in a stray text field that falls through to Start (the menu would open under a typist).
    await bootReady();
    server(1000);
    const field = document.createElement('input');
    field.type = 'text';
    // ctl-11b (named intentional change): the stray field lives INSIDE #game-screen. Appended to
    // <body> it is outside the game screen, where every key is the browser's (no stop-typing, no
    // Start), so the plain-Escape control below would no longer be the game's to answer.
    byId('game-screen').appendChild(field);
    field.focus();
    field.value = 'abc';
    expect(document.activeElement, 'precondition: the field has focus').toBe(field);

    const composing = new KeyboardEvent('keydown', {
      code: 'Escape',
      isComposing: true,
      bubbles: true,
      cancelable: true,
    });
    expect(composing.isComposing, 'precondition: the harness carries isComposing').toBe(true);
    field.dispatchEvent(composing);
    expect(composing.defaultPrevented, 'a composing Escape is left alone').toBe(false);
    expect(document.activeElement, 'the field keeps focus').toBe(field);
    expect(field.value, 'and its text').toBe('abc');
    expect(menuShown(), 'and no menu opens').toBe(false);
    expect(stackNames()).toEqual(['world']);

    // Control: a plain Escape in the very same field stops typing.
    const plain = fire('keydown', 'Escape', 1100, { target: field });
    fire('keyup', 'Escape', 1105, { target: field });
    expect(plain.defaultPrevented, 'a plain Escape is prevented').toBe(true);
    expect(document.activeElement, 'the field is blurred').not.toBe(field);
    expect(field.value, 'the text is kept').toBe('abc');
    expect(menuShown(), 'stopping typing opens no menu').toBe(false);
    expect(stackNames()).toEqual(['world']);

    // And the next Escape, now at the page, is Start.
    tap('Escape', 1200);
    expect(menuShown(), 'the next Escape opens the menu').toBe(true);
  });

  it('letters on a focused #rename-submit toggle nothing: the draft and the overlay survive N, B, I, M, R, Slash, Q and P', async () => {
    // WRONG IMPL KILLED (the A1 regression pin): a listener that sees every key in the capture
    // phase, so a focused submit button plus N toggle-closes the rename overlay and wipes the draft,
    // and B / I / M / R / Slash / Q / P open other screens under a typist's focus. Only Escape may
    // be heard from capture.
    await bootReady();
    server(1000);
    tap('KeyN', 1010);
    expect(renameShown(), 'precondition: the rename overlay opened').toBe(true);
    const input = byId('rename-input') as HTMLInputElement;
    const submit = byId('rename-submit') as HTMLButtonElement;
    typeInto(input, 'Alice');
    submit.focus();
    expect(document.activeElement, 'precondition: the submit button has focus').toBe(submit);

    for (const [i, code] of [
      'KeyN',
      'KeyB',
      'KeyI',
      'KeyM',
      'KeyR',
      'Slash',
      'KeyQ',
      'KeyP',
    ].entries()) {
      fire('keydown', code, 1100 + i * 10, { target: submit });
      fire('keyup', code, 1105 + i * 10, { target: submit });
    }
    expect(renameShown(), 'the rename overlay survives').toBe(true);
    expect(input.value, 'the draft survives').toBe('Alice');
    // ctl-11a: N opened the Name screen over the main menu, so the stack carries `menuView` beneath
    // it; "nothing else opened" is that same stack, unchanged (no pop, no replace, no extra frame).
    // uif-16b (named intentional change): the Name section is in the one Profile frame. Was:
    // renameView.
    expect(stackNames(), 'nothing else opened').toEqual(['world', 'menuView', 'profileView']);
    expect(helpShown() || boxShown() || questLogShown()).toBe(false);
  });

  // ------------------------------------------------------------------------------------------
  // CTL6B.6: Q and E stay the ladder's
  // ------------------------------------------------------------------------------------------

  it('CTL6B-6-MAIN-Q-JOURNAL: Q at the world opens nothing (it is LB now) and J opens the quest log, while PageDown and PageUp open nothing and are left to the browser', async () => {
    // ctl-11a: Q is no longer the Journal hotkey (Q and E are LB and RB); the Journal accelerator is
    // J, which opens it over the main menu, and J pressed again acts as Start. Was: Q opened the
    // quest log at the world and a second Q closed it.
    // WRONG IMPL KILLED: a binding table that leaves Q on the old Journal hotkey, a Q that opens the
    // menu or any screen at the world, a PageDown / PageUp that is read as J, a J that does not
    // open the Journal, and a LB/RB that is consumed at the world (the browser's page scroll would be
    // eaten for nothing).
    await bootReady();
    server(1000);
    for (const [i, code] of ['PageDown', 'PageUp', 'KeyQ'].entries()) {
      const e = tap(code, 1010 + i * 100);
      expect(e.defaultPrevented, `${code} is left to the browser`).toBe(false);
      expect(questLogShown(), `${code} is not a J`).toBe(false);
      expect(menuShown() || helpShown() || boxShown(), `${code} opens nothing`).toBe(false);
      expect(stackNames()).toEqual(['world']);
    }

    const j = tap('KeyJ', 1300);
    expect(j.defaultPrevented, 'J is the Journal accelerator and is prevented').toBe(true);
    expect(questLogShown(), 'J opens the quest log').toBe(true);
    expect(stackNames(), 'over the main menu').toEqual(['world', 'menuView', 'questLogView']);

    // With the quest log up, PageDown still opens and closes nothing.
    tap('PageDown', 1400);
    expect(questLogShown(), 'PageDown does not close it').toBe(true);
    expect(stackNames()).toEqual(['world', 'menuView', 'questLogView']);
    tap('KeyJ', 1500);
    expect(questLogShown(), 'J over its own screen acts as Start and closes it').toBe(false);
    expect(menuShown(), 'with the menu').toBe(false);
    expect(stackNames()).toEqual(['world']);
  });

  // ------------------------------------------------------------------------------------------
  // Review additions: IME, stale focus, close order, the world-focus guard, the stop-typing target
  // ------------------------------------------------------------------------------------------

  /** True when focus is on the page itself (happy-dom reports <body> or null for "nothing"). */
  const focusOnPage = (): boolean =>
    document.activeElement === document.body || document.activeElement === null;

  it('a composing Escape (isComposing, keyCode 229, or both) in #rename-input is the IME`s: overlay, draft and focus survive, nothing is prevented, and a plain Escape in the same field then stops typing', async () => {
    // ctl-11a: the Name screen (opened by N) now sits over the main menu, so "still the one frame"
    // and "no menu" are read per case (`stack`, `menu`): the menu beneath it must neither close nor
    // re-open; the wizard still has none.
    // WRONG IMPL KILLED: a typing rule or composing check that reads only isComposing, or only the
    // legacy keyCode 229 (browsers differ on which they set), a composing Escape that still reaches
    // the field's own Escape listener (it hides the overlay and wipes the draft), one that is
    // prevented (the IME needs it to cancel the composition), one that blurs the field, and one that
    // falls through to Start (the menu would open under a typist). The plain Escape is the control.
    await bootReady();
    server(1000);
    const variants: ReadonlyArray<{ label: string; init: KeyboardEventInit }> = [
      { label: 'isComposing only', init: { isComposing: true } },
      { label: 'keyCode 229 only', init: { keyCode: 229 } },
      { label: 'isComposing and keyCode 229', init: { isComposing: true, keyCode: 229 } },
    ];
    const cases = [
      {
        name: 'rename',
        open: (at: number): void => void tap('KeyN', at),
        field: 'rename-input',
        draft: 'Alice',
        shown: renameShown,
        // ctl-11a: N opens the Name screen over the main menu, so its stack carries `menuView`
        // beneath it and that menu is shown; the face-to-face wizard has no menu under it.
        // uif-16b (named intentional change): the Name field is in the one Profile frame. Was:
        // renameView.
        stack: ['world', 'menuView', 'profileView'],
        menu: true,
      },
      // ts-3 (named intentional change, the Strangler): the 'trade-propose' currency-input row is
      // removed with the wizard (retired: wizard deleted by spec §ts-3 Strangler; the session editor
      // has no text field). Survivor: the #rename-input row above, in this same case.
    ] as const;
    let t = 1010;
    for (const c of cases) {
      c.open(t);
      t += 100;
      expect(c.shown(), `${c.name}: precondition: the overlay opened`).toBe(true);
      const input = byId(c.field) as HTMLInputElement;
      input.focus();
      typeInto(input, c.draft);
      expect(document.activeElement, `${c.name}: precondition: the field has focus`).toBe(input);

      for (const v of variants) {
        const e = fire('keydown', 'Escape', t, { target: input, init: v.init });
        fire('keyup', 'Escape', t + 5, { target: input });
        t += 100;
        expect(
          e.isComposing === true || e.keyCode === 229,
          `${c.name}/${v.label}: precondition: the harness event reads as composing`,
        ).toBe(true);
        expect(e.defaultPrevented, `${c.name}/${v.label}: left to the IME`).toBe(false);
        expect(c.shown(), `${c.name}/${v.label}: the overlay stays`).toBe(true);
        expect(input.value, `${c.name}/${v.label}: the draft survives`).toBe(c.draft);
        expect(document.activeElement, `${c.name}/${v.label}: focus stays`).toBe(input);
        expect(stackNames(), `${c.name}/${v.label}: still the same frames`).toEqual(c.stack);
        expect(menuShown(), `${c.name}/${v.label}: no menu opened or closed`).toBe(c.menu);
      }

      // Control: a plain Escape in the very same field stops typing (so the tests above were live).
      const plain = fire('keydown', 'Escape', t, { target: input });
      fire('keyup', 'Escape', t + 5, { target: input });
      t += 100;
      expect(plain.defaultPrevented, `${c.name}: a plain Escape is prevented`).toBe(true);
      expect(document.activeElement, `${c.name}: and leaves the field`).not.toBe(input);
      expect(c.shown(), `${c.name}: the overlay stays`).toBe(true);
      expect(input.value, `${c.name}: the draft is kept`).toBe(c.draft);

      // The next Escape (now outside a text field) closes it, so the next case starts clean.
      const away = document.activeElement as HTMLElement;
      fire('keydown', 'Escape', t, { target: away });
      fire('keyup', 'Escape', t + 5, { target: away });
      t += 100;
      expect(c.shown(), `${c.name}: the next Escape closes the overlay`).toBe(false);
      expect(stackNames()).toEqual(['world']);
    }
  });

  it('an Escape at a field of an overlay that has just closed is Start, not stop-typing: with the overlay hidden by its own N toggle and focus stale on its input, Escape at that input opens the main menu', async () => {
    // WRONG IMPL KILLED: a typing branch that trusts the event target alone (a real browser leaves
    // document.activeElement on the hidden input for a moment after a close, so the Escape would be
    // swallowed as "stop typing" on an overlay that is gone and the player would need a second
    // press), a typing branch whose `target === activeElement` guard is gone, and a keydown that no
    // longer heals focus out of a hidden subtree first (focus would still read the hidden input).
    // Either removal leaves the menu closed here. happy-dom blurs on close; the stale state a real
    // browser keeps is reproduced by re-focusing the hidden input.
    await bootReady();
    server(1000);
    tap('KeyN', 1010);
    expect(renameShown(), 'precondition: N opened the rename overlay').toBe(true);
    const input = byId('rename-input') as HTMLInputElement;
    input.focus();
    typeInto(input, 'Alice');
    tap('KeyN', 1100); // the overlay's own toggle-close path
    expect(renameShown(), 'precondition: N closed it').toBe(false);
    expect(stackNames(), 'precondition: the stack is the bare world').toEqual(['world']);
    input.focus();
    expect(document.activeElement, 'precondition: focus is stale on the hidden input').toBe(input);

    const esc = fire('keydown', 'Escape', 1200, { target: input });
    fire('keyup', 'Escape', 1205, { target: input });
    expect(menuShown(), 'Escape at the stale field acts as Start and opens the menu').toBe(true);
    expect(stackNames()).toEqual(['world', 'menuView']);
    expect(esc.defaultPrevented, 'the consumed Start press is prevented').toBe(true);
    expect(document.activeElement, 'focus is no longer on the hidden input').not.toBe(input);
  });

  it('one Escape over Menu then Journal hides the Journal before the menu, and leaves the bare world on the stack', async () => {
    // WRONG IMPL KILLED: a pop-to-base that closes frames bottom-first (the menu would drop out from
    // under a child that is still on screen, and the focus restore would land on the menu's anchor
    // instead of where the player was), a close that skips the child, and a stack that keeps either
    // frame after the pop.
    await bootAtMenu(2);
    tap('Enter', 1400);
    expect(stackNames(), 'precondition: Journal is open above the menu').toEqual([
      'world',
      'menuView',
      'questLogView',
    ]);
    // happy-dom 20.14.x made `el.style` a Proxy whose defineProperty trap REFUSES to
    // redefine CSS properties (measured: "'defineProperty' on proxy: trap returned
    // falsish for property 'display'"), so the old record-through-the-prototype-accessor
    // wrap is impossible, and its MutationObserver replacement is unsound here too
    // (measured: happy-dom 20.14.6 returns takeRecords() grouped by OBSERVE order, not
    // write order). Shadow each overlay ELEMENT's `style` getter instead: the element is
    // not a proxy, so an own accessor can hand back a recording Proxy that forwards every
    // write to the real declaration — the same record-on-set('none') semantics as before.
    const order: string[] = [];
    const unshadow: Array<() => void> = [];
    for (const [name, id] of [
      ['menu', 'menu-overlay'],
      ['quest', 'quest-log-overlay'],
    ] as const) {
      const el = byId(id);
      const real = el.style;
      const recording = new Proxy(real, {
        set(target, prop, value) {
          if (prop === 'display' && value === 'none') order.push(name);
          Reflect.set(target, prop, value);
          return true;
        },
      });
      Object.defineProperty(el, 'style', {
        configurable: true,
        get: () => recording,
      });
      unshadow.push(() => {
        Reflect.deleteProperty(el, 'style');
      });
    }

    tap('Escape', 1500);
    for (const restore of unshadow) restore();

    expect(order.indexOf('quest'), 'the Journal was hidden').toBeGreaterThanOrEqual(0);
    expect(order.indexOf('menu'), 'the menu was hidden').toBeGreaterThanOrEqual(0);
    expect(order.indexOf('quest'), 'the Journal is hidden before the menu').toBeLessThan(
      order.indexOf('menu'),
    );
    expect(questLogShown()).toBe(false);
    expect(menuShown()).toBe(false);
    expect(stackNames()).toEqual(['world']);
  });

  it('Start and Select are inert while focus sits on a foreign control, and work with focus on the page or the canvas', async () => {
    // WRONG IMPL KILLED: a world-focus guard that is gone on Start or on Select (M, Escape, R and
    // Slash would open the menu or help over a button the player is operating), a guard on only
    // some of them, and a guard that is always closed (the control below proves each key opens
    // with focus on <body> and on the canvas).
    await bootReady();
    server(1000);
    const foreign = document.createElement('button');
    document.body.appendChild(foreign);
    foreign.focus();
    expect(document.activeElement, 'precondition: a foreign button has focus').toBe(foreign);
    for (const [i, code] of ['KeyM', 'Escape', 'KeyR', 'Slash'].entries()) {
      tap(code, 1100 + i * 100, undefined, foreign);
      expect(menuShown(), `${code} at a foreign button opens no menu`).toBe(false);
      expect(helpShown(), `${code} at a foreign button opens no help`).toBe(false);
      expect(stackNames(), `${code} at a foreign button leaves the bare world`).toEqual(['world']);
    }

    // Control: with focus back on the page each key opens its screen.
    foreign.blur();
    foreign.remove();
    expect(focusOnPage(), 'precondition: focus is on the page').toBe(true);
    tap('KeyM', 1600);
    expect(menuShown(), 'M opens the menu with focus on the page').toBe(true);
    tap('Escape', 1700);
    expect(menuShown(), 'Escape closes it').toBe(false);
    tap('Escape', 1800);
    expect(menuShown(), 'Escape opens it again from the world').toBe(true);
    tap('Escape', 1900);
    tap('KeyR', 2000);
    expect(helpShown(), 'R opens help with focus on the page').toBe(true);
    tap('KeyR', 2100);
    expect(helpShown()).toBe(false);

    const canvas = document.querySelector('canvas');
    if (canvas === null) throw new Error('the renderer mock must mount a canvas');
    canvas.focus();
    expect(document.activeElement, 'precondition: the canvas has focus').toBe(canvas);
    tap('Slash', 2200, { key: '/' });
    expect(helpShown(), 'Slash opens help with focus on the canvas').toBe(true);
  });

  // ts-3 (named intentional change, the Strangler): 'stop typing moves focus to the first enabled
  // control that is not a text field: with the face-to-face wizard`s target select disabled that is
  // the first monster checkbox, from either typing field' is DELETED → survivor: UIF16B.4 below (the
  // rename field's stop-typing target, this describe) | retired: wizard deleted by spec §ts-3
  // Strangler (no typing field, select or checkbox in the session editor).

  it('UIF16B.4 stop typing in the rename field lands on the enabled submit button when there is a draft, and with an empty draft (submit disabled) on a SHOWN, ENABLED control inside the Profile frame, with the frame open both times', async () => {
    // uif-16b (named intentional change): the empty-draft arm read "no enabled control: focus ends
    // on the page". In the one Profile column there is always an enabled row after the field (the
    // Account and Privacy rows, Close), so stop-typing lands inside the frame. Was: focusOnPage().
    // WRONG IMPL KILLED: a stop-typing that leaves focus in the field (the second Escape would be
    // typed into it), one that focuses the disabled submit (a dead target) or a hidden button (the
    // armed-only decline rows sit in the column's DOM order), one that falls back to closing the
    // overlay when it finds no control, and one that picks the overlay root.
    await bootReady();
    server(1000);
    tap('KeyN', 1010);
    expect(renameShown(), 'precondition: N opened the rename overlay').toBe(true);
    const input = byId('rename-input') as HTMLInputElement;
    const submit = byId('rename-submit') as HTMLButtonElement;
    expect(submit.disabled, 'precondition: an empty draft disables submit').toBe(true);
    input.focus();
    expect(document.activeElement, 'precondition: the field has focus').toBe(input);

    const empty = fire('keydown', 'Escape', 1100, { target: input });
    fire('keyup', 'Escape', 1105, { target: input });
    expect(empty.defaultPrevented, 'the stop-typing press is prevented').toBe(true);
    const landed = document.activeElement as HTMLButtonElement | null;
    expect(
      landed !== null && byId('profile-overlay').contains(landed),
      'an empty draft: focus lands inside the Profile frame',
    ).toBe(true);
    expect(landed, 'not the field').not.toBe(input);
    expect(landed, 'not the disabled submit').not.toBe(submit);
    expect(landed?.disabled, 'on an enabled control').toBe(false);
    expect(isShown(landed as Element), 'that is on screen').toBe(true);
    expect(renameShown(), 'the overlay stays open').toBe(true);
    expect(input.value, 'the (empty) draft is untouched').toBe('');
    // ctl-11a: N opened the Name screen over the main menu, so the stack carries `menuView` beneath
    // it; stopping typing is not Start, which would have popped both to the world.
    // uif-16b (named intentional change): the frame is profileView. Was: renameView.
    expect(stackNames()).toEqual(['world', 'menuView', 'profileView']);
    expect(menuShown(), 'stopping typing is not Start: the menu beneath stays').toBe(true);

    input.focus();
    typeInto(input, 'Bob');
    expect(submit.disabled, 'precondition: a draft enables submit').toBe(false);
    const typed = fire('keydown', 'Escape', 1200, { target: input });
    fire('keyup', 'Escape', 1205, { target: input });
    expect(typed.defaultPrevented).toBe(true);
    expect(document.activeElement, 'with a draft the enabled submit takes focus').toBe(submit);
    expect(input.value, 'the draft is kept').toBe('Bob');
    expect(renameShown(), 'the overlay stays open').toBe(true);
  });
});

// ==========================================================================================
// ctl-6c: battle semantics (CTL6C.1 to CTL6C.3)
// ==========================================================================================
//
// Start over an Ongoing battle opens the main menu above it (the battle stays shown and its
// a11y root resumes when the menu closes); A continues a terminal outcome after a 400 ms grace
// (B and Start already continue it); a command that is not battle-safe is refused at a battle base
// with its catalogued reason (on the status line and announced; the line clears when the base
// returns to the world), and the menu rows that would issue one are disabled, as are Journal and
// Rankings until ctl-7a anchors their shells (supervisor decision option-a).
//
// Time: the shell reads `performance.now()`, which this harness drives from `clock.t` (every
// `tap`, `fire`, `server` and `frame` sets it). The grace is measured from the batch or key whose
// sync first mirrored the outcome frame, so each case pins ages well clear of the 400 ms boundary
// (the pure suite pins 399 / 400).

// bt-17 (named fixture change): the root of the DISPLAYED battle title (the deploy / results panel
// that owns the frame); the first title in the document may be a hidden lazily built root now.
const battleRoot = (): HTMLElement => {
  const title = [...document.querySelectorAll('[data-testid="battle-title"]')].find(isShown);
  const root = title?.parentElement;
  if (root === null || root === undefined) throw new Error('the battle overlay root is missing');
  return root;
};

/** The reason line the menu frame paints under its list. */
const menuFeedback = (): string | null =>
  byId('menu-overlay').querySelector('.mr-frame-feedback')?.textContent ?? null;

/** Click the REAL rendered dialogue choice button `idx` at clock `t` (ts-6b-5, named intentional
 *  change: the click is a seek + A through the dialogue screen now, so it needs a real, painted
 *  button; the callers arm the dialogue and click past its reveal). It was a fake `<button>` with a
 *  `data-choice-idx` appended to the overlay. */
function clickChoice(idx: string, t: number): void {
  const button = document.querySelector<HTMLElement>(
    `#dialogue-choices [data-choice-idx="${idx}"]`,
  );
  if (button === null) throw new Error(`fixture: no rendered choice button ${idx}`);
  clock.t = t;
  button.click();
}

/** ts-6b-5: how the battle-refusal cases reach a refused command. A click on a dialogue choice used
 *  to be the convenient one; at a battle base the real dialogue frame now answers only B, Start and
 *  Select, so no real control there issues a refused command. The `dialogueView` adapter is swapped
 *  (ctl-7c's swapAdapter) for a stand-in whose A is `advanceDialogue` for choice 1 (a command the
 *  battle refuses) and whose Start and B are the real adapter's stack moves; the refusal itself, the
 *  toast, the announcement and the world control all run through the real dispatch and policy. */
function swapRefusingDialogue(): void {
  swapAdapter('dialogueView', {
    nav: true,
    viewModel: () => ({}),
    init: () => ({}),
    onButton: (_vm: unknown, state: unknown, btn: NavInput) => ({
      state,
      result:
        btn.button === 'A'
          ? { kind: 'advanceDialogue', choiceIdx: 1 }
          : btn.button === 'Start'
            ? { kind: 'popToBase' }
            : btn.button === 'B'
              ? { kind: 'dismissDialogue' }
              : 'consumed',
    }),
    paint: () => undefined,
  });
}

const statusText = (): string => byId('status').textContent ?? '';
/** uif-4: the toast's visible text, '' while it is hidden. Toast kinds (battle-refused, train and
 *  care rejections, ...) are read here, never off #status. */
const toastText = (): string => {
  const el = byId('toast');
  return el.hidden ? '' : (el.textContent ?? '');
};

/** What the one polite live region (`#a11y-live`, index.html) last painted. It may be adopted into
 *  an overlay root, so it is looked up by id, never by position. */
const liveText = (): string => byId('a11y-live').textContent ?? '';

/** One own monster, enough for the raising view to paint a Care button for it. */
const RAISED_MONSTER: StoreMonsterPub = {
  monsterId: 31n,
  ownerIdentity: H.identity,
  speciesId: 1,
  nickname: 'm31',
  level: 5,
  xp: 0,
  currentHp: 10,
  statHp: 10,
  statAttack: 5,
  statDefense: 5,
  statSpeed: 5,
  statSpAttack: 5,
  statSpDefense: 5,
  partySlot: 0,
  tier: 0,
  essence: { Fire: 0, Water: 0, Plant: 0, Electric: 0, Earth: 0, Wind: 0, Light: 0, Dark: 0 },
  trustTier: 'Neutral',
  qualityTimeTier: 0,
  nutritionPct: 0,
  lastCareAtMs: 0n,
};

describe('main.ts battle semantics (runtime, ctl-6c)', { sequential: true }, () => {
  afterEach(() => {
    for (const r of recorded) r.target.removeEventListener(r.type, r.handler, r.options);
    recorded = [];
    while (restorers.length > 0) restorers.pop()?.();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    raf.cb = null;
    window.history.replaceState(null, '', '/');
    document.body.replaceChildren();
  });

  // ------------------------------------------------------------------------------------------
  // CTL6C.1: Start over an Ongoing battle
  // ------------------------------------------------------------------------------------------

  it('CTL6C-1-MAIN-START-MENU-OVER-BATTLE: Escape and M at an Ongoing battle open the menu over it, the battle stays shown, the menu survives batches and frames, B at the menu root returns to the battle with its a11y root live and focus inside it, and a battle that ends closes the menu', async () => {
    // WRONG IMPL KILLED: a Start that does nothing at the battle (today: the menu never opens); an
    // open that gates on the world-focus predicate or on the overlay verdict (focus is IN the
    // battle overlay and the battle is EXCLUSIVE_TOP, so the menu would refuse to open: the
    // precondition below proves focus really sits in the battle); a menu that hides the battle
    // under it; a menu that the next batch or frame closes (reconcile drops every `drop` frame
    // while a battle is up: red today); a frame not stamped with the battle (the stack shape below);
    // a menu whose W / D-pad edge walks the character; a close that leaves the battle root inert or
    // aria-hidden (the dead overlay under an invisible menu) or focus on the page; an M that
    // cannot open it or an Escape that cannot close it; a stale stamp that outlives the battle
    // (the control: the row vanishes with no outcome shown); and a terminal outcome that leaves the
    // menu painted over it.
    await bootReady();
    seedWorld(1000);
    putBattle(BATTLE_ID, 1100);
    await flush();
    expect(battleShown(), 'precondition: the Ongoing battle is on screen').toBe(true);
    expect(stack(), 'precondition: the base is the battle').toEqual([
      { kind: 'battle', battleId: '101' },
    ]);
    expect(
      battleRoot().contains(document.activeElement),
      'precondition: focus sits inside the battle overlay, not on the world',
    ).toBe(true);
    const sent = H.sends.length;

    // --- Escape opens the menu over the battle --------------------------------------------
    const esc = tap('Escape', 1200);
    expect(esc.defaultPrevented, 'the consumed Start press is prevented').toBe(true);
    expect(menuShown(), 'Escape at an Ongoing battle opens the menu').toBe(true);
    expect(battleShown(), 'and the battle stays shown').toBe(true);
    expect(stack(), 'the battle base with the menu stamped above it').toEqual([
      { kind: 'battle', battleId: '101' },
      { kind: 'screen', id: 'menuView', overBattle: '101' },
    ]);
    expect(navActive(), 'the menu is on its first entry').toBe('monsters');

    // It survives further batches and frames.
    server(1300);
    expect(menuShown(), 'the menu survives the next batch').toBe(true);
    expect(battleShown(), 'with the battle still shown').toBe(true);
    frame(1310);
    server(1400);
    expect(menuShown(), 'and a frame and another batch').toBe(true);
    expect(stack(), 'the stack is unchanged').toEqual([
      { kind: 'battle', battleId: '101' },
      { kind: 'screen', id: 'menuView', overBattle: '101' },
    ]);

    // W moves the menu cursor and sends no step.
    fire('keydown', 'KeyW', 1500);
    fire('keyup', 'KeyW', 1505);
    frame(1510);
    expect(H.sends.length, 'W with the menu over a battle sends no step').toBe(sent);
    expect(menuShown(), 'the menu is still up after W').toBe(true);

    // --- B at the menu root returns to the battle -------------------------------------------
    const back = tap('Backspace', 1600);
    expect(back.defaultPrevented, 'the consumed B press is prevented').toBe(true);
    expect(menuShown(), 'Backspace at the menu root closes it').toBe(false);
    expect(battleShown(), 'the battle is still shown').toBe(true);
    expect(stack(), 'the bare battle base again').toEqual([{ kind: 'battle', battleId: '101' }]);
    const root = battleRoot();
    expect(root.hasAttribute('inert'), 'the battle root is not inert').toBe(false);
    expect(root.getAttribute('aria-hidden'), 'and not aria-hidden').toBeNull();
    expect(root.contains(document.activeElement), 'focus returned inside the battle overlay').toBe(
      true,
    );
    expect(H.sends.length, 'nothing walked').toBe(sent);

    // --- M opens it, Escape closes it -------------------------------------------------------
    tap('KeyM', 1700);
    expect(menuShown(), 'M at an Ongoing battle also opens the menu').toBe(true);
    expect(stackNames(), 'the same two frames').toEqual(['battle', 'menuView']);
    tap('Escape', 1800);
    expect(menuShown(), 'Escape (Start over a frame) closes it').toBe(false);
    expect(battleShown()).toBe(true);
    expect(stack()).toEqual([{ kind: 'battle', battleId: '101' }]);

    // --- the battle turning terminal closes the menu and shows the outcome --------------------
    tap('Escape', 1900);
    expect(menuShown(), 'precondition: the menu is open again').toBe(true);
    putBattle(BATTLE_ID, 2000, 'SideAWins');
    expect(menuShown(), 'a terminal outcome closes the menu').toBe(false);
    expect(battleShown(), 'and shows the outcome').toBe(true);
    expect(stack(), 'the outcome is a frame over the world').toEqual([
      { kind: 'world' },
      { kind: 'screen', id: 'battleView' },
    ]);
    tap('Backspace', 2100);
    expect(battleShown(), 'precondition: B continued the outcome').toBe(false);
    expect(stack()).toEqual([{ kind: 'world' }]);

    // --- control: the battle row vanishes with NO outcome shown -------------------------------
    putBattle(102n, 2200);
    await flush();
    expect(battleShown(), 'precondition: a second battle is on screen').toBe(true);
    tap('Escape', 2300);
    expect(menuShown(), 'precondition: the menu is open over the second battle').toBe(true);
    expect(stack()).toEqual([
      { kind: 'battle', battleId: '102' },
      { kind: 'screen', id: 'menuView', overBattle: '102' },
    ]);
    opts.store.removeBattle(102n);
    server(2400);
    expect(battleShown(), 'the battle is gone').toBe(false);
    expect(menuShown(), 'a stamped menu does not outlive its battle, outcome or not').toBe(false);
    expect(stack(), 'the bare world').toEqual([{ kind: 'world' }]);
  });

  it('a menu click-opened at the world, then a battle batch before any frame, is closed by the batch; a later Start at that battle opens a fresh one', async () => {
    // WRONG IMPL KILLED: a stamp that ignores which base the frame was first mirrored under. The
    // click path never syncs the stack, so the menu is first mirrored INSIDE the batch that brings
    // the battle in, by which time the base already reads as the battle: a stamp taken from the
    // post-flip base would keep a menu that was opened at the world (CTL3.2 says a battle closes
    // it). The follow-up Start proves the drop was this race, not "menus never survive".
    await bootReady();
    server(1000);
    const launcher = document.getElementById('chip-start');
    if (launcher === null) throw new Error('#chip-start is not in the shell');
    clock.t = 1100;
    launcher.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    expect(menuShown(), 'precondition: the click opened the menu at the world').toBe(true);

    putBattle(BATTLE_ID, 1200);
    expect(battleShown(), 'the battle is on screen').toBe(true);
    expect(menuShown(), 'the world-opened menu is closed by the battle (CTL3.2), not kept').toBe(
      false,
    );
    expect(stack(), 'only the battle base is left').toEqual([{ kind: 'battle', battleId: '101' }]);

    await flush();
    tap('Escape', 1300);
    expect(menuShown(), 'a Start at the battle opens a menu that stays').toBe(true);
    server(1400);
    expect(menuShown(), 'and that one survives the batch').toBe(true);
    expect(stack()).toEqual([
      { kind: 'battle', battleId: '101' },
      { kind: 'screen', id: 'menuView', overBattle: '101' },
    ]);
  });

  it('CTL6C-1-RECONNECT-DROPS-STAMPED: a link drop closes every frame opened over the battle, whether or not a frame has re-derived the base as the world before the reconnect runs, so the same battle re-delivered after it is the bare battle base again, live and holding focus, with no shown overlay left inert; help opened at the world survives a drop as it always has', async () => {
    // WRONG IMPL KILLED (red-team F1, measured): a reconnect that hides the menu (onReconnect's
    // menuView.hide()) and leaves help, which the menu opened above itself over the battle and
    // which is stamped with that battle: the re-delivered row keeps the stamped help (reconcile
    // keeps a battleSafe frame stamped with the base's battle), the battle re-shows over it, and
    // help stays displayed but inert and aria-hidden under the battle, focus on the battle beneath
    // it, a frame the stack still lists and Start, B and Select act on (red today); a fix that
    // closes help but leaves another stamped frame on the stack; one that leaves the battle root
    // inert or focus outside it; and an over-reach that also closes help the player opened at the
    // WORLD, which reads no store state, holds no lock and has always survived a drop (that arm
    // runs first, so the red run proves it holds today).
    // WRONG IMPL KILLED (review lens): a close keyed to the base still being the battle
    // (`contextStack[0].kind === 'battle' &&` added to onReconnect's stamped-frame loop, or a stamp
    // compared with the base's battleId). The frame loop keeps running while the link is down, so
    // in production the empty store has usually re-derived the base as the WORLD by the time
    // onReconnect runs, with the stamped menu and help still above it and the battle overlay
    // mirrored as an unstamped frame: such a close finds no battle base, keeps help, and the
    // re-delivered row keeps it, stamped, over the battle. Pass (a) runs a frame between the drop
    // and onReconnect and pins that shape as its precondition; pass (b) keeps the drop with no
    // frame between, where the base still reads as the battle.
    await bootReady();
    server(1000);

    // --- the world arm: help opened at the world survives a drop -------------------------------
    tap('KeyR', 1010);
    expect(helpShown(), 'world arm, precondition: R opened help at the world').toBe(true);
    expect(stack(), 'world arm, precondition: help over the world, unstamped').toEqual([
      { kind: 'world' },
      { kind: 'screen', id: 'helpView' },
    ]);
    opts.store.reset(); // the drop edge
    opts.onReconnect(H.identity);
    opts.onHydrated();
    server(1100);
    await flush();
    expect(helpShown(), 'world arm: help opened at the world is still open').toBe(true);
    expect(stack(), 'world arm: and still on the stack').toEqual([
      { kind: 'world' },
      { kind: 'screen', id: 'helpView' },
    ]);
    const help = byId('help-overlay');
    expect(help.hasAttribute('inert'), 'world arm: help is live, not inert').toBe(false);
    expect(help.getAttribute('aria-hidden'), 'world arm: nor aria-hidden').toBeNull();
    tap('KeyR', 1200);
    expect(helpShown(), 'world arm: Select still closes it').toBe(false);
    expect(stack(), 'world arm: the bare world').toEqual([{ kind: 'world' }]);

    // --- the battle arm: Options > How to play over the menu over the battle -----------------
    putBattle(BATTLE_ID, 1300);
    await flush();
    expect(battleShown(), 'precondition: the Ongoing battle is on screen').toBe(true);

    /** Start, then Options > How to play: help above the menu over the battle, both stamped. */
    const openHelpOverBattle = async (pass: string, t0: number): Promise<void> => {
      tap('Escape', t0);
      expect(menuShown(), `${pass}, precondition: Start opened the menu`).toBe(true);
      // uif-15c (named intentional change, UIF15C.1): How to play is a root entry; no group step.
      // Was: Down to Options, A (entered on How to play), then A.
      for (let i = 0; i < 8 && navActive() !== 'help'; i += 1) {
        tap('ArrowDown', t0 + 100 + i * 100);
      }
      expect(navActive(), `${pass}, precondition: the cursor is on How to play`).toBe('help');
      tap('Enter', t0 + 1100);
      await flush();
      // Control: before the drop help really is up, above the menu, both stamped with the battle.
      expect(helpShown(), `${pass}, control: help is open over the battle`).toBe(true);
      expect(menuShown(), `${pass}, control: with the menu beneath it`).toBe(true);
      expect(battleShown(), `${pass}, control: and the battle under both`).toBe(true);
      expect(stack(), `${pass}, control: both frames are stamped with the battle`).toEqual([
        { kind: 'battle', battleId: '101' },
        { kind: 'screen', id: 'menuView', overBattle: '101' },
        { kind: 'screen', id: 'helpView', overBattle: '101' },
      ]);
    };

    /** The link comes back and the same Ongoing battle is re-delivered, in one batch at `t`. */
    // bt-17 (named fixture change): the re-delivery carries the own monster and the Deploying
    // tactical row with the anchor (`putBattle`), as the server re-sends them — the reset emptied
    // both, and a row-less anchor shows no battle view after the purge.
    const reconnectAndRedeliver = async (t: number): Promise<void> => {
      opts.onReconnect(H.identity);
      opts.onHydrated();
      putBattle(BATTLE_ID, t);
      await flush();
    };

    /** After the drop: every frame opened over the battle is closed and the battle is live. */
    const expectBareBattle = (pass: string): void => {
      expect(helpShown(), `${pass}: the drop closes help opened over the battle`).toBe(false);
      expect(menuShown(), `${pass}: and the menu beneath it`).toBe(false);
      expect(battleShown(), `${pass}: the re-delivered battle is on screen`).toBe(true);
      expect(stack(), `${pass}: the stack is the bare battle base`).toEqual([
        { kind: 'battle', battleId: '101' },
      ]);
      const root = battleRoot();
      expect(root.hasAttribute('inert'), `${pass}: the battle root is not inert`).toBe(false);
      expect(root.getAttribute('aria-hidden'), `${pass}: and not aria-hidden`).toBeNull();
      const focused = root.contains(document.activeElement);
      expect(focused, `${pass}: focus is inside the battle overlay`).toBe(true);
      const overlays = [
        ['help', byId('help-overlay')],
        ['menu', byId('menu-overlay')],
        ['battle', root],
      ] as const;
      for (const [name, el] of overlays) {
        if (!isShown(el)) continue;
        const at = `${pass}, ${name}`;
        expect(el.hasAttribute('inert'), `${at}: a shown overlay root is never inert`).toBe(false);
        expect(el.getAttribute('aria-hidden'), `${at}: nor aria-hidden`).not.toBe('true');
      }
    };

    // --- (a) a frame runs between the drop and onReconnect -----------------------------------
    await openHelpOverBattle('frame first', 1400);
    opts.store.reset(); // the drop edge
    // The frame loop keeps running while the link is down: the empty store re-derives the base as
    // the world, the stamped menu and help stay above it, and the battle overlay, still on screen,
    // is mirrored as an unstamped frame (the shape of a terminal outcome over the world). This
    // precondition is what makes the pass discriminate: a close that waits for a battle base
    // finds none here.
    frame(2550);
    expect(stack(), 'frame first, precondition: a world base under the stamped frames').toEqual([
      { kind: 'world' },
      { kind: 'screen', id: 'menuView', overBattle: '101' },
      { kind: 'screen', id: 'helpView', overBattle: '101' },
      { kind: 'screen', id: 'battleView' },
    ]);
    expect(helpShown(), 'frame first, precondition: help is still shown').toBe(true);
    expect(menuShown(), 'frame first, precondition: and so is the menu').toBe(true);
    expect(battleShown(), 'frame first, precondition: and the battle').toBe(true);
    await reconnectAndRedeliver(2600);
    expectBareBattle('frame first');

    // --- (b) no frame between the drop and onReconnect ---------------------------------------
    await openHelpOverBattle('no frame', 2700);
    opts.store.reset(); // the drop edge, and straight on to onReconnect
    expect(stack()[0], 'no frame, precondition: the base still reads as the battle').toEqual({
      kind: 'battle',
      battleId: '101',
    });
    await reconnectAndRedeliver(3900);
    expectBareBattle('no frame');
  });

  // ------------------------------------------------------------------------------------------
  // CTL6C.2: A and B continue a terminal outcome
  // ------------------------------------------------------------------------------------------

  it('CTL6C-2-MAIN-A-B-CONTINUE: Enter on a terminal outcome is swallowed for 400 ms after it first showed (a later batch or frame does not restart that), a repeat Enter never continues, a fresh Enter after the grace continues and the next batches never re-pop it; a second battle starts its own grace and Backspace continues at once', async () => {
    // WRONG IMPL KILLED: an A that is not handled on the outcome (today: only Esc and Backspace
    // continue); an A with no grace (an Enter mashed at the battle's last turn skips the result);
    // a grace stamped on every sync (the later key press, batch or frame would restart the clock
    // and Enter would never pass); a grace that is never reset for a SECOND battle (the second
    // outcome would continue on the first Enter); a repeat keydown that continues (a held Enter
    // skipping the result the instant the grace ends); an A that hides the outcome without
    // latching the dismissed id (the next batch would re-pop it); a B that now needs the grace;
    // and an A that does not return to the world (movement stays dead).
    await bootReady();
    seedWorld(1000);
    putBattle(BATTLE_ID, 1100);
    putBattle(BATTLE_ID, 1200, 'SideAWins'); // the outcome first shows at clock 1200
    expect(battleShown(), 'precondition: the outcome is on screen').toBe(true);
    expect(stackNames()).toEqual(['world', 'battleView']);

    // Inside the grace.
    const early = tap('Enter', 1300); // age 100
    expect(early.defaultPrevented, 'the early A is swallowed, not left to the page').toBe(true);
    expect(battleShown(), 'A inside the grace leaves the outcome up').toBe(true);
    expect(stackNames(), 'and the stack unchanged').toEqual(['world', 'battleView']);
    // A batch and a frame in between do not restart the grace clock.
    server(1400);
    frame(1410);
    tap('Enter', 1550); // age 350
    expect(battleShown(), 'A at age 350 is still inside the grace').toBe(true);

    // A repeat keydown never continues, even past the grace.
    fire('keydown', 'Enter', 1700, { init: { repeat: true } }); // age 500
    fire('keyup', 'Enter', 1705);
    expect(battleShown(), 'a repeat Enter past the grace does not continue').toBe(true);
    expect(stackNames()).toEqual(['world', 'battleView']);

    // A fresh press after the grace continues.
    const go = tap('Enter', 1710); // age 510
    expect(go.defaultPrevented, 'the consumed A press is prevented').toBe(true);
    expect(battleShown(), 'A after the grace continues the outcome').toBe(false);
    expect(stackNames(), 'and returns to the world').toEqual(['world']);
    // Latched: the next batches and a frame never bring it back.
    server(1800);
    frame(1810);
    server(1900);
    expect(battleShown(), 'it never re-pops on a later batch').toBe(false);
    expect(stackNames()).toEqual(['world']);
    const before = H.sends.length;
    fire('keydown', 'KeyW', 2000);
    expect(H.sends.length, 'the world walks again').toBe(before + 1);
    fire('keyup', 'KeyW', 2005);

    // A second battle: its own grace, and B continues it at once (the legacy pop).
    putBattle(102n, 2100);
    expect(battleShown(), 'precondition: the second battle is on screen').toBe(true);
    putBattle(102n, 2200, 'SideBWins'); // the second outcome first shows at clock 2200
    expect(battleShown(), 'precondition: its outcome shows').toBe(true);
    tap('Enter', 2300); // age 100 of the SECOND outcome
    expect(battleShown(), 'the second outcome has its own grace').toBe(true);
    const back = tap('Backspace', 2350);
    expect(back.defaultPrevented, 'the consumed B press is prevented').toBe(true);
    expect(battleShown(), 'Backspace continues the outcome with no grace').toBe(false);
    server(2400);
    server(2500);
    expect(battleShown(), 'and it does not re-pop either').toBe(false);
    expect(stackNames()).toEqual(['world']);
  });

  it('an outcome that arrives already terminal over a player frame open at the world starts its own A grace: with the box, then the menu, up for a second before it, Enter 100 ms after the outcome shows is swallowed and Enter 500 ms after continues', async () => {
    // WRONG IMPL KILLED (verifier v48, measured): an outcome clock started whenever ANY screen
    // frame tops the world base (syncStack's `top.id === 'battleView'` test dropped): the box or
    // the menu starts it when it opens, the outcome that closes that frame in its own batch
    // inherits the stamp, and the first Enter on the outcome skips the result the 400 ms grace
    // protects; and a clock never started for an outcome with no Ongoing batch before it (A would
    // never continue). The arrival shape: a row first seen already terminal shows only once a
    // battle has been seen this session (the very first one is pre-dismissed as historical), so
    // battle 101 runs to its end first.
    await bootReady();
    seedWorld(1000);
    putBattle(BATTLE_ID, 1100);
    putBattle(BATTLE_ID, 1200, 'SideAWins');
    tap('Backspace', 1300);
    expect(battleShown(), 'precondition: the first outcome was continued').toBe(false);
    expect(stack(), 'precondition: the bare world').toEqual([{ kind: 'world' }]);

    // ctl-11a: B opens the box over the main menu (Monsters), so the box arm's frames are
    // [menuView, boxView]; the menu arm (M) is still the one frame. The outcome drops them all.
    const arms = [
      {
        name: 'box',
        key: 'KeyB',
        shown: boxShown,
        frames: ['menuView', 'boxView'],
        battleId: 102n,
        at: 1400,
      },
      {
        name: 'menu',
        key: 'KeyM',
        shown: menuShown,
        frames: ['menuView'],
        battleId: 103n,
        at: 3000,
      },
    ] as const;
    for (const arm of arms) {
      tap(arm.key, arm.at);
      expect(arm.shown(), `${arm.name}: precondition: it opened at the world`).toBe(true);
      expect(stackNames(), `${arm.name}: precondition: its frames over the world`).toEqual([
        'world',
        ...arm.frames,
      ]);
      // It stays up for a second, through batches and a frame.
      server(arm.at + 300);
      frame(arm.at + 400);
      server(arm.at + 800);
      expect(arm.shown(), `${arm.name}: precondition: still up`).toBe(true);

      // The next battle's first row is already terminal: the outcome first shows at `at + 1000`.
      putBattle(arm.battleId, arm.at + 1000, 'SideBWins');
      expect(battleShown(), `${arm.name}: the terminal row shows its outcome`).toBe(true);
      expect(arm.shown(), `${arm.name}: and the outcome closed the frame`).toBe(false);
      expect(stackNames(), `${arm.name}: the outcome frame over the world`).toEqual([
        'world',
        'battleView',
      ]);

      const early = tap('Enter', arm.at + 1100); // age 100 of the outcome, 1100 of the frame
      expect(early.defaultPrevented, `${arm.name}: the early A is swallowed`).toBe(true);
      expect(battleShown(), `${arm.name}: A at age 100 leaves the outcome up`).toBe(true);
      expect(stackNames()).toEqual(['world', 'battleView']);
      tap('Enter', arm.at + 1500); // age 500
      expect(battleShown(), `${arm.name}: A after the grace continues the outcome`).toBe(false);
      expect(stackNames(), `${arm.name}: back at the world`).toEqual(['world']);
    }
  });

  it('A on a terminal outcome over a suspended conversation pops only the outcome: the dialogue stays and no dismiss is sent', async () => {
    // WRONG IMPL KILLED: an A mapped to pop-to-base (it would dismiss the conversation the player
    // never asked to end: Start does that, A does not) and an A that is refused or inert whenever a
    // dialogue frame is below the outcome.
    await bootReady();
    seedWorld(1000);
    startConversation(1010);
    expect(dialogueShown(), 'precondition: the dialogue is open').toBe(true);
    putBattle(BATTLE_ID, 1100);
    putBattle(BATTLE_ID, 1200, 'SideAWins');
    expect(battleShown(), 'precondition: the outcome is on screen').toBe(true);
    expect(stackNames(), 'precondition: the outcome sits above the suspended dialogue').toEqual([
      'world',
      'dialogueView',
      'battleView',
    ]);

    tap('Enter', 1300); // age 100
    expect(battleShown(), 'A inside the grace leaves the outcome').toBe(true);
    tap('Enter', 1700); // age 500
    expect(battleShown(), 'A after the grace continues the outcome').toBe(false);
    expect(stackNames(), 'the conversation is still on the stack').toEqual([
      'world',
      'dialogueView',
    ]);
    expect(dialogueShown(), 'and still shown').toBe(true);
    expect(callsOf('dismissDialogue'), 'A never ends the conversation').toEqual([]);
  });

  // ------------------------------------------------------------------------------------------
  // CTL6C.3: the battle-safe policy
  // ------------------------------------------------------------------------------------------

  it('CTL6C-3-MAIN-REFUSED-COMMAND: at a battle base a dialogue-choice click reaches no reducer and shows the catalogued reason on the status line; the same click at the world sends advance_dialogue; the battle`s own stack moves still work', async () => {
    // WRONG IMPL KILLED: a refusal that is a no-op (the policy is never consulted by dispatch, so
    // the click still sends advance_dialogue: RED today); a refusal that sends and then reports
    // (the reducer call must not exist); a refusal with no message (the player sees a dead
    // button); a message that is not the catalogued reason, or one frozen in the wrong locale; a
    // refusal reported as an ERROR (a policy is not a fault: no `[status]` console error); a
    // policy that refuses at the world (the control sends); one that refuses everything (Start
    // over the suspended dialogue still dismisses it: dismissDialogue is battle-safe); and a
    // stack read that is a frame stale (the dialogue is up before the battle row arrives).
    // ts-6b-5 (named intentional change): the refused command is reached by A on a stand-in
    // `dialogueView` adapter (`swapRefusingDialogue`), not by a click on a choice button: the real
    // dialogue frame answers only B, Start and Select at a battle base, so a click there reaches
    // nothing. The refusal runs through the real dispatch and policy all the same.
    // The same reason is also announced through the live region; CTL6C-3-ANNOUNCE-REFUSAL below
    // pumps the frame loop past the region's coalescing window and pins that.
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await bootReady();
    seedWorld(1000);
    swapRefusingDialogue();
    startConversation(1010);
    expect(dialogueShown(), 'precondition: the dialogue is open').toBe(true);
    expect(statusText(), 'precondition: the status line is empty').toBe('');

    // Control: at the world the A sends.
    tap('Enter', 1020);
    expect(
      callsOf('advanceDialogue'),
      'control: at the world the choice reaches the reducer',
    ).toEqual([{ name: 'advanceDialogue', args: { choiceIdx: 1 } }]);
    expect(statusText(), 'control: nothing is reported at the world').toBe('');

    // The battle arrives; the conversation is suspended under it.
    putBattle(BATTLE_ID, 1100);
    expect(battleShown(), 'precondition: the battle is on screen').toBe(true);
    expect(stack()[0], 'precondition: the base is the battle').toEqual({
      kind: 'battle',
      battleId: '101',
    });
    tap('Enter', 1200);
    expect(
      callsOf('advanceDialogue'),
      'at a battle base the A reaches no reducer: still the one world call',
    ).toEqual([{ name: 'advanceDialogue', args: { choiceIdx: 1 } }]);
    // uif-4 (named intentional change, UIF4.2): battle-refused is a toast kind: the reason is on
    // #toast (was #status), and #status stays empty.
    expect(toastText(), 'the toast shows the catalogued reason').toBe(
      i18nT('menu.disabled.inBattle'),
    );
    expect(toastText(), 'fixture: and it is real text').not.toBe('');
    expect(statusText(), 'and the status line is not told').toBe('');
    tap('Enter', 1210);
    expect(callsOf('advanceDialogue'), 'a second A is refused too').toHaveLength(1);
    expect(
      errorSpy.mock.calls.filter((c) => c[0] === '[status]'),
      'a refusal is a policy, not an error: nothing goes through the error path',
    ).toEqual([]);

    // The battle-safe command still runs: Start dismisses the suspended conversation.
    expect(stackNames(), 'precondition: the dialogue is suspended under the battle').toEqual([
      'battle',
      'dialogueView',
    ]);
    expect(callsOf('dismissDialogue'), 'precondition: nothing dismissed yet').toEqual([]);
    tap('Escape', 1300);
    expect(
      callsOf('dismissDialogue'),
      'Start over the suspended dialogue still dismisses it (dismissDialogue is battle-safe)',
    ).toHaveLength(1);
  });

  it('CTL6C-3-ANNOUNCE-REFUSAL: a refusal at a battle base is announced: once the frame loop has pumped the live region past its coalescing window, #a11y-live reads exactly the catalogued reason, which it did not carry before the refusal', async () => {
    // WRONG IMPL KILLED: a refusal that writes the status line but never announces it (a
    // screen-reader player hears nothing when the click is refused: the status line is not a live
    // region); an announcement of some other text (the command kind, an error line, the English
    // copy under another locale); and an announcement the frame loop's own overlay announcement
    // overwrites. The control proves the region is live in this harness (the frame loop already
    // painted the dialogue's announcement into it) and that it did not already hold the reason, so
    // the final read can pass neither on a dead region nor on a pre-filled one.
    // WRONG IMPL KILLED (verifier v30, measured): an announcement stamped with a clock of 0 (the
    // measured mutant), or one 200 ms or more stale, instead of the refusal's own
    // `performance.now()`: its coalescing window (liveRegion.ts, COALESCE_WINDOW_MS = 500) is then
    // over by the frame at age 10 or age 300, which paints the reason early; both must still show
    // the earlier announcement.
    // ts-6b-5 (named intentional change): the refused command is A on the stand-in dialogue adapter
    // (`swapRefusingDialogue`); a click on a choice button reaches nothing at a battle base now.
    await bootReady();
    seedWorld(1000);
    swapRefusingDialogue();
    startConversation(1010);
    putBattle(BATTLE_ID, 1100);
    expect(battleShown(), 'precondition: the battle is on screen').toBe(true);
    expect(stackNames(), 'precondition: the conversation is suspended under the battle').toEqual([
      'battle',
      'dialogueView',
    ]);
    const reason = i18nT('menu.disabled.inBattle');

    // Control: two frames, more than the coalescing window apart, paint the overlay announcement.
    frame(1110);
    frame(1700);
    const before = liveText();
    expect(before, 'control: the frame loop painted an overlay announcement').not.toBe('');
    expect(before, 'control: before any refusal the region does not carry the reason').not.toBe(
      reason,
    );

    tap('Enter', 1800); // the refusal's coalescing window opens at clock 1800
    expect(callsOf('advanceDialogue'), 'precondition: the A was refused').toEqual([]);
    // uif-4 (named intentional change, UIF4.2): battle-refused is a toast kind: the reason is read
    // off #toast (was #status).
    expect(toastText(), 'precondition: the toast shows the reason').toBe(reason);
    frame(1810); // age 10: inside the 500 ms window
    expect(liveText(), 'inside the window (age 10) the reason is not painted yet').toBe(before);
    frame(2100); // age 300: still inside it
    expect(liveText(), 'nor at age 300: the window runs from the refusal itself').toBe(before);
    frame(2400); // age 600: past it
    expect(liveText(), 'the live region announces exactly the catalogued reason').toBe(reason);
  });

  it('Care pressed on the Monsters sheet at the world reaches the care reducer once, with the monster`s id, and reports nothing on the status line (the at-battle refusal of a view callback is pinned by main.dispatch.test.ts and by this file`s refused-command case) [CTL6C-3-REFUSE-VIEW-CALLBACK]', async () => {
    // The Social sheet's Accept is a keyed screen command whose frame cannot be open over a
    // battle, so no captured view button exists to click at a battle base. "The battle refusal is
    // the dispatch-wide policy, not a guard on one path" is protected by main.dispatch.test.ts's
    // dispatch rows (`atBattle: 'refuse'`: the shop's buy and sell reach no reducer at a battle
    // base and the status line shows the reason) and CTL6C-3-MAIN-REFUSED-COMMAND in this file (a
    // refused command, end to end through the booted shell). The Care control is the world half of
    // the policy for a keyed command.
    // ctl-11b (named intentional change, residual R-ctl-8f-CTL8F.2): this case used to click the
    // raising view's monster-card Care button, a control the Bag work is retiring. Care is now
    // pressed where a player presses it, on the Monsters sheet (V, A on the monster, Down to Care,
    // A: the adapter's `care` command through `dispatch`). The CAPTURED-CALLBACK refusal arm cannot
    // follow it: the Monsters screen is a keyed adapter, not a DOM callback, and no frame of it can
    // be open over a battle (the batch that brings a battle closes it, and the menu's Monsters entry
    // is disabled over one), so there is no button to capture. The arm then kept its intent on
    // another command kind through another real view's callback, the Trade view's Accept, until
    // qf-8 deleted that button too (above). The refusal of `care` itself is the policy row
    // `COMMAND_BATTLE_POLICY.care` (contextStack.ts), driven through the raising card's onCare in
    // main.dispatch.test.ts while the card still existed (R-ctl-11b-RAISINGCARDS). qf-9 (named
    // intentional change): the card and its onCare are deleted; the `care` and `train` refusals are
    // now driven as screen commands by QF9-3-BOOT-CARE-TRAIN-COMMANDS in main.dispatch.test.ts.
    // WRONG IMPL KILLED: a refusal that refuses at the world too (Care through the sheet must
    // send), and a Monsters-sheet Care that no longer reaches its reducer or reports something at
    // the world.
    await bootReady();
    seedWorld(1000);
    opts.store.upsertMonster(RAISED_MONSTER);
    server(1010);

    // Control 1: Care on the Monsters sheet reaches the care reducer with the monster's id.
    tap('KeyV', 1020);
    expect(stackNames(), 'precondition: V opened Monsters over the menu').toEqual([
      'world',
      'menuView',
      'boxView',
    ]);
    tap('Enter', 1030); // A on the monster: its sheet, the cursor on Summary
    tap('ArrowDown', 1040); // Care
    expect(
      byId('monstersSheet-root-care').getAttribute('aria-selected'),
      'precondition: the sheet cursor is on Care',
    ).toBe('true');
    expect(callsOf('care'), 'precondition: nothing sent yet').toEqual([]);
    tap('Enter', 1050); // A on Care
    expect(callsOf('care'), 'control: at the world Care reaches the care reducer').toEqual([
      { name: 'care', args: { monsterId: 31n } },
    ]);
    expect(statusText(), 'control: nothing is reported at the world').toBe('');
    await flush();
    tap('Escape', 1060); // Start: back to the bare world
    expect(stackNames(), 'precondition: the bare world').toEqual(['world']);
    expect(callsOf('care'), 'the sheet`s one Care call is the only one').toHaveLength(1);
  });

  it('CTL6C-3-STATUS-CLEARS: the refusal reason stays on the status line while the battle goes on and is cleared when the base returns to the world, whether the battle ends or its row vanishes; an error reported after the refusal is left on it', async () => {
    // WRONG IMPL KILLED: a refusal line that sticks until a reconnect (red today: the base returns
    // to the world and the player keeps reading "Not during a battle" at the world); a clear on
    // every batch or frame (the reason would vanish while the battle still goes on); a clear only
    // on a terminal outcome (a battle row that simply vanishes would leave the line); and a clear of
    // the whole status line on the base change (an error reported after the refusal, which the
    // player has not read yet, would be wiped with it).
    // uif-4 (named intentional change, UIF4.2; REWRITTEN from the spec, not to fit the code): the
    // `shownBattleRefusal` hold is retired. `battle-refused` is a toast kind whose table row says
    // "timed after": the refusal is a TIMED toast, visible before TOAST_MS of pumped clock and hidden
    // at TOAST_MS, and it is NOT held until the battle ends. The old "cleared when the base returns
    // to the world" arms (a, b) become "the toast expires on its own clock whether or not the base
    // changed", and arm (c) keeps the hint-kind error on #status, independent of the toast.
    // WRONG IMPL KILLED: a refusal held until the battle ends (still shown at TOAST_MS while the
    // battle goes on); a toast that expires early or never; a refusal that survives past TOAST_MS
    // because a base change or batch re-showed it; an error hint replaced by (or wiping) the toast.
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    // ts-6b-5 (named intentional change): the refused command is A on the stand-in dialogue adapter
    // (`swapRefusingDialogue`); a click on a choice button reaches nothing at a battle base now.
    await bootReady();
    seedWorld(1000);
    swapRefusingDialogue();
    startConversation(1010);
    const reason = i18nT('menu.disabled.inBattle');

    // (a) The battle goes on: the toast is visible just before TOAST_MS and hidden at it, the
    // battle still running (not held until it ends).
    putBattle(BATTLE_ID, 1100);
    tap('Enter', 1200);
    expect(callsOf('advanceDialogue'), 'precondition: the A was refused').toEqual([]);
    expect(toastText(), 'precondition: the refusal shows its reason').toBe(reason);
    server(1300);
    frame(1310);
    server(1400);
    expect(stack()[0], 'precondition: the base is still the battle').toEqual({
      kind: 'battle',
      battleId: '101',
    });
    expect(toastText(), 'inside its dwell the reason stays').toBe(reason);
    frame(1200 + TOAST_MS - 1);
    expect(toastText(), 'visible at TOAST_MS - 1').toBe(reason);
    frame(1200 + TOAST_MS);
    expect(stack()[0], 'the battle is still going on').toEqual({
      kind: 'battle',
      battleId: '101',
    });
    expect(toastText(), 'hidden at TOAST_MS: not held until the battle ends').toBe('');
    expect(statusText(), 'and the status line never carried it').toBe('');

    // (b) A second battle that ends before the dwell is over: the toast simply runs out on its own
    // clock; the base change neither extends nor is needed to clear it.
    putBattle(BATTLE_ID, 6000, 'SideAWins');
    tap('Backspace', 6050);
    expect(battleShown(), 'precondition: B continued the outcome').toBe(false);
    putBattle(102n, 6100);
    tap('Enter', 6200);
    expect(toastText(), 'precondition: refused at the second battle').toBe(reason);
    opts.store.removeBattle(102n);
    server(6300);
    expect(stack()[0], 'precondition: the base is the world again').toEqual({ kind: 'world' });
    frame(6200 + TOAST_MS - 1);
    expect(toastText(), 'visible at TOAST_MS - 1 whatever the base did').toBe(reason);
    frame(6200 + TOAST_MS);
    expect(toastText(), 'hidden at TOAST_MS').toBe('');

    // (c) An error (a hint kind) reported after the refusal goes to #status and leaves the toast to
    // its own clock.
    putBattle(103n, 11000);
    tap('Enter', 11100);
    expect(toastText(), 'precondition: refused at the third battle').toBe(reason);
    opts.onError('subscription', 'quota exceeded');
    const error = 'subscription: quota exceeded';
    expect(statusText(), 'the error hint is on the status line').toBe(error);
    expect(toastText(), 'and the toast is untouched by it').toBe(reason);
    expect(
      errorSpy.mock.calls.filter((c) => c[0] === '[status]').map((c) => c[1]),
      'precondition: it went through the error path',
    ).toEqual([error]);
    expect(callsOf('advanceDialogue'), 'no refused A ever reached the reducer').toEqual([]);
  });

  it('CTL6C-3-MAIN-MENU-DISABLED: over a battle every root row but Options and Close is aria-disabled; A or a click on Monsters, Bag or Journal opens nothing and shows the reason, A on the disabled Social row opens nothing, and Q and L open no Journal or Rankings either; Options > How to play opens help above the menu over the battle, it survives a batch and a frame, and Backspace closes just help', async () => {
    // WRONG IMPL KILLED: a menu opened over a battle with every row enabled (Monsters would open
    // the box over the battle); the pre-decision menu that disables only the non-battleSafe rows
    // (Journal and Social stay enabled: A on Journal opens the quest log, whose in-flow shell the
    // battle overlay paints over, so the player sees nothing while the keys go to it: red today);
    // a disabled row painted but still activatable (A or a click opens boxView, raisingView or the
    // quest log); a disabled group that A still enters; a disabled row with no reason on the
    // feedback line, the same reason for Bag as for Monsters, or Bag's text missing; a menu that
    // disables Options or Close too (help would be unreachable over the battle); a keyboard path
    // guarded but not the pointer path (the click is checked too); a legacy letter hotkey (Q, L)
    // that opens the Journal or the Rankings over the battle behind the menu's back; and a child
    // opened above the menu over the battle that the next batch closes (help is battleSafe and
    // stamped: it must survive).
    await bootReady();
    seedWorld(1000);
    putBattle(BATTLE_ID, 1100);
    await flush();
    tap('Escape', 1200);
    expect(menuShown(), 'precondition: the menu is open over the battle').toBe(true);
    expect(navActive(), 'precondition: the cursor is on Monsters').toBe('monsters');

    const aria = (key: string): string | null =>
      byId(`menu-root-${key}`).getAttribute('aria-disabled');
    expect(aria('monsters'), 'Monsters is aria-disabled over a battle').toBe('true');
    expect(aria('bag'), 'Bag is aria-disabled').toBe('true');
    expect(
      aria('profile'),
      'the Profile group (all three children disabled) is aria-disabled',
    ).toBe('true');
    // INTENTIONAL CHANGE (ctl-6c, supervisor decision option-a: Journal/Rankings stay disabled over a
    // battle until ctl-7a anchors their shells): Journal and Social were enabled here.
    expect(aria('journal'), 'Journal is aria-disabled over a battle').toBe('true');
    expect(aria('social'), 'the Social row (its frame is not battle-safe) is aria-disabled').toBe(
      'true',
    );
    // uif-15c (named intentional change, UIF15C.1): Options is gone: Help (battle-safe) and Close stay
    // enabled, and Controls (its shell is not battle-safe) is aria-disabled. Was: ['options',
    // 'close'] both enabled.
    for (const key of ['help', 'close']) {
      expect(aria(key), `${key} stays enabled`).toBeNull();
    }
    expect(aria('controls'), 'Controls is aria-disabled over a battle').toBe('true');
    expect(menuFeedback(), 'precondition: no reason is shown yet').toBe('');

    // A on Monsters (the first entry).
    tap('Enter', 1300);
    expect(boxShown(), 'A on a disabled Monsters row does not show the box').toBe(false);
    expect(menuFeedback(), 'it shows the reason').toBe(i18nT('menu.disabled.inBattle'));
    expect(stackNames(), 'the menu is still the only frame').toEqual(['battle', 'menuView']);

    // A on Bag.
    tap('ArrowDown', 1400);
    expect(navActive(), 'precondition: the cursor is on Bag').toBe('bag');
    tap('Enter', 1500);
    expect(shownByTestId('raising-title'), 'A on a disabled Bag row does not show the bag').toBe(
      false,
    );
    expect(menuFeedback(), 'Bag shows its own reason').toBe(i18nT('menu.disabled.battleBag'));

    // A click on a disabled row is refused the same way.
    byId('menu-root-monsters').click();
    expect(boxShown(), 'a click on Monsters does not show the box').toBe(false);
    expect(menuFeedback(), 'a click shows the reason too').toBe(i18nT('menu.disabled.inBattle'));
    expect(navActive(), 'the click moved the cursor to Monsters').toBe('monsters');

    // INTENTIONAL CHANGE (ctl-6c, supervisor decision option-a: Journal/Rankings stay disabled over a
    // battle until ctl-7a anchors their shells): A on Journal opened the quest log above the menu
    // over the battle and it survived the next batch. It now opens nothing and shows the reason; the
    // surviving-child arm moves to Options > How to play below.
    tap('ArrowDown', 1600);
    tap('ArrowDown', 1700);
    expect(navActive(), 'precondition: the cursor is on Journal').toBe('journal');
    expect(menuFeedback(), 'precondition: the cursor move cleared the reason').toBe('');
    tap('Enter', 1800);
    expect(questLogShown(), 'A on a disabled Journal row does not show the quest log').toBe(false);
    expect(menuFeedback(), 'it shows the reason').toBe(i18nT('menu.disabled.inBattle'));
    expect(stackNames(), 'the menu is still the only frame').toEqual(['battle', 'menuView']);
    tap('ArrowDown', 1850);
    expect(navActive(), 'precondition: the cursor moved on to Social').toBe('social');
    expect(menuFeedback(), 'precondition: and the reason is cleared').toBe('');
    byId('menu-root-journal').click();
    expect(questLogShown(), 'a click on Journal does not show the quest log').toBe(false);
    expect(menuFeedback(), 'a click on Journal shows the reason').toBe(
      i18nT('menu.disabled.inBattle'),
    );
    expect(navActive(), 'the click moved the cursor to Journal').toBe('journal');
    expect(stackNames()).toEqual(['battle', 'menuView']);

    // The disabled Social row opens nothing: no social frame is pushed (uif-15b: Social is a leaf).
    tap('ArrowDown', 1900);
    expect(navActive(), 'precondition: the cursor is on Social').toBe('social');
    expect(menuFeedback(), 'precondition: the reason is cleared').toBe('');
    tap('Enter', 1950);
    expect(navActive(), 'A on the disabled Social row leaves the cursor on it').toBe('social');
    expect(stackNames(), 'no social frame was pushed: the menu is still the only frame').toEqual([
      'battle',
      'menuView',
    ]);
    expect(menuFeedback(), 'it shows the reason').toBe(i18nT('menu.disabled.inBattle'));

    // The legacy letter hotkeys cannot reach the Journal or the Rankings behind the menu's back.
    tap('KeyQ', 2000);
    expect(questLogShown(), 'Q with the menu over a battle opens no quest log').toBe(false);
    tap('KeyL', 2050);
    expect(rankingsShown(), 'L with the menu over a battle opens no leaderboard').toBe(false);
    expect(menuShown(), 'the menu is still open').toBe(true);
    expect(battleShown(), 'over the battle').toBe(true);
    expect(stack(), 'and the stack is unchanged').toEqual([
      { kind: 'battle', battleId: '101' },
      { kind: 'screen', id: 'menuView', overBattle: '101' },
    ]);

    // uif-15c (named intentional change, UIF15C.1): How to play is a root entry, enabled over a
    // battle: Social, Down (Profile), Down (How to play), then A opens help above the menu over the
    // battle. Was: two Downs onto Options, A to enter it (on How to play), anti-vacuity that the
    // sub-list repainted the rows, `menuOptions-root-help` enabled, then A.
    tap('ArrowDown', 2100);
    tap('ArrowDown', 2150);
    expect(navActive(), 'precondition: the cursor is on How to play').toBe('help');
    expect(aria('help'), 'precondition: How to play is enabled').toBeNull();
    expect(
      document.getElementById('menu-root-monsters'),
      'anti-vacuity: the one flat root keeps every row',
    ).not.toBeNull();
    expect(
      document.querySelector('[id^="menuOptions"]'),
      'no Options sub-list exists to repaint the rows',
    ).toBeNull();
    expect(menuFeedback(), 'and no reason is shown').toBe('');
    tap('Enter', 2300);
    expect(helpShown(), 'A on How to play opens help above the menu').toBe(true);
    expect(battleShown(), 'the battle stays shown').toBe(true);
    expect(menuShown(), 'with the menu open beneath help').toBe(true);
    expect(stackNames(), 'help is a frame above the menu above the battle').toEqual([
      'battle',
      'menuView',
      'helpView',
    ]);
    expect(stack(), 'both frames are stamped with the battle').toEqual([
      { kind: 'battle', battleId: '101' },
      { kind: 'screen', id: 'menuView', overBattle: '101' },
      { kind: 'screen', id: 'helpView', overBattle: '101' },
    ]);
    server(2400);
    expect(helpShown(), 'help survives the next batch').toBe(true);
    expect(menuShown(), 'with the menu still open beneath it').toBe(true);
    expect(battleShown(), 'and the battle still shown').toBe(true);
    frame(2410);
    expect(stackNames(), 'and a frame').toEqual(['battle', 'menuView', 'helpView']);

    // Backspace closes just help.
    tap('Backspace', 2500);
    expect(helpShown(), 'B closes help').toBe(false);
    expect(menuShown(), 'the menu is back on top').toBe(true);
    expect(battleShown(), 'over the battle').toBe(true);
    expect(stackNames()).toEqual(['battle', 'menuView']);

    // uif-15c (UIF15C.1): Controls, the next root entry, is disabled over a battle: A shows the
    // reason and opens nothing.
    tap('ArrowDown', 2600);
    expect(navActive(), 'precondition: the cursor is on Controls').toBe('controls');
    tap('Enter', 2700);
    expect(menuFeedback(), 'A on the disabled Controls row shows the reason').toBe(
      i18nT('menu.disabled.inBattle'),
    );
    expect(stackNames(), 'and opens nothing').toEqual(['battle', 'menuView']);
  });
});

// ==========================================================================================
// ctl-7c: the shell hosts each frame's adapter state and lends it the frame's view (CTL7C.2)
// ==========================================================================================
//
// The adapter table main.ts hands its screen host is the module mock's mutable copy (`H.adapters`),
// so a case swaps ONE frame's adapter for a recording stand-in and every other frame stays legacy.
// The subject is the quest log (J opens it at the world). The stand-in counts its own
// presses in its state and records every init, step and paint, so "the state threads" and "the
// shell paints the real view" are read off the stand-in, never off main.ts's internals (ctl-11a: J
// opens the quest log over the main menu and, over its own screen, closes it as Start). The real
// view class is imported AFTER the boot, so it is the very class main.ts constructed.

/** Swap one frame's adapter for this boot; afterEach (the `restorers` drain) puts it back. */
function swapAdapter(id: string, adapter: unknown): void {
  const previous = H.adapters[id];
  H.adapters[id] = adapter;
  restorers.push(() => {
    H.adapters[id] = previous;
  });
}

describe('main.ts screen-host state and paint (runtime, ctl-7c)', { sequential: true }, () => {
  afterEach(() => {
    for (const r of recorded) r.target.removeEventListener(r.type, r.handler, r.options);
    recorded = [];
    while (restorers.length > 0) restorers.pop()?.();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    raf.cb = null;
    window.history.replaceState(null, '', '/');
    document.body.replaceChildren();
  });

  it('CTL7C-2-BOOT-STATE: a nav-capable quest log starts from its init on its first press and each press sees the state the previous one returned, through frames and store batches; closing and reopening starts it again; each press paints the REAL quest log view once (none at open, none on a batch); the OS repeats of an A it consumed are prevented', async () => {
    // WRONG IMPL KILLED: a shell that keeps no adapter state (every press starts from init: a
    // cursor that can never move twice), one that re-inits on every frame or store batch (the
    // cursor jumps home while the player reads), one that never resets on reopen (a dialogue or a
    // shop reopened on its last node or confirm), an EAGER init or paint at open (the open's paint
    // is overwritten by the legacy render anyway, and init would read the store mid-batch), a
    // paint per batch, a paint into a stand-in or a freshly built view instead of the instance on
    // screen, a view-lending table whose quest log thunk names a sibling view, two paints per
    // press, a paint of the previous state, and a pre-ladder intercept that does not cover a nav
    // screen (the OS repeats of the consumed Enter would reach the page and activate the focused
    // control the press just opened).
    await bootReady();
    server(1000);
    const { QuestLogView } = await import('./ui/questLogView');
    interface Counter {
      readonly n: number;
    }
    const inits: Array<{ readonly vm: unknown; readonly state: Counter }> = [];
    const steps: Array<{
      readonly vm: unknown;
      readonly state: unknown;
      readonly next: Counter;
      readonly btn: NavInput;
    }> = [];
    const paints: Array<{ readonly view: unknown; readonly vm: unknown; readonly state: unknown }> =
      [];
    let vmSeq = 0;
    swapAdapter('questLogView', {
      nav: true,
      viewModel: () => {
        vmSeq += 1;
        return { vmSeq };
      },
      init: (vm: unknown) => {
        const state: Counter = { n: 0 };
        inits.push({ vm, state });
        return state;
      },
      onButton: (vm: unknown, state: unknown, btn: NavInput) => {
        const n = (state as Partial<Counter> | undefined)?.n;
        const next: Counter = { n: typeof n === 'number' ? n + 1 : -100 };
        steps.push({ vm, state, next, btn });
        // ctl-11a: J over its own screen is routed as Start to the top frame's adapter (it no longer
        // toggles the overlay behind the adapter's back), so the stand-in answers Start with the
        // stack move the real adapters give it (pop to the base); every other button is consumed.
        return { state: next, result: btn.button === 'Start' ? { kind: 'popToBase' } : 'consumed' };
      },
      paint: (view: unknown, vm: unknown, state: unknown) => {
        paints.push({ view, vm, state });
      },
    });

    // ctl-11a: the quest log is opened by J (Q is LB now) and sits over the main menu, and J over
    // its own screen acts as Start (closes both) instead of toggling it.
    tap('KeyJ', 1010);
    expect(questLogShown(), 'precondition: J opened the quest log').toBe(true);
    expect(stackNames()).toEqual(['world', 'menuView', 'questLogView']);
    expect(inits, 'opening runs no adapter code').toEqual([]);
    expect(paints, 'and paints nothing').toEqual([]);

    // Press 1, A: the first press starts from init, once, and paints the real view once.
    const enter = fire('keydown', 'Enter', 1100);
    expect(
      steps.map((s) => s.btn),
      'the A press reached the stand-in',
    ).toEqual([{ button: 'A', repeat: false }]);
    expect(inits, 'init ran once, on the first press').toHaveLength(1);
    expect(steps[0]?.state, 'the first press starts from the init state').toBe(inits[0]?.state);
    expect(enter.defaultPrevented, 'the A the stand-in consumed is prevented').toBe(true);
    // The OS repeats of that Enter are prevented until its keyup, and are no second press.
    const osRepeat = fire('keydown', 'Enter', 1130, { init: { repeat: true } });
    expect(osRepeat.defaultPrevented, 'the OS repeat of the consumed Enter is prevented').toBe(
      true,
    );
    expect(steps, 'an OS repeat is not a press').toHaveLength(1);
    fire('keyup', 'Enter', 1150);
    expect(paints, 'exactly one paint for one press').toHaveLength(1);
    const view = paints[0]?.view;
    expect(view, 'the shell lends the real quest log view').toBeInstanceOf(QuestLogView);
    expect((view as { visible?: unknown }).visible, 'the very instance on screen').toBe(true);
    expect(paints[0]?.vm, 'painted with the view model the press saw').toBe(steps[0]?.vm);
    expect(paints[0]?.state, 'and the state the press produced').toBe(steps[0]?.next);

    // A frame and a store batch in between reset nothing and paint nothing.
    frame(1200);
    server(1300);
    expect(questLogShown(), 'precondition: the quest log survives the batch').toBe(true);
    expect(inits, 'no re-init on a frame or a batch').toHaveLength(1);
    expect(paints, 'no paint on a frame or a batch').toHaveLength(1);

    // Presses 2 (Down) and 3 (LB), a frame and a batch between them: each resumes the last.
    tap('ArrowDown', 1400);
    frame(1500);
    server(1600);
    tap('PageUp', 1700);
    expect(
      steps.map((s) => s.btn.button),
      'three presses reached the stand-in',
    ).toEqual(['A', 'Down', 'LB']);
    expect(inits, 'still the one init').toHaveLength(1);
    expect(steps[1]?.state, 'press 2 resumes from press 1').toBe(steps[0]?.next);
    expect(steps[2]?.state, 'press 3 resumes from press 2').toBe(steps[1]?.next);
    expect(steps[2]?.next.n, 'the count threaded through all three').toBe(3);
    expect(paints, 'one paint per press').toHaveLength(3);
    for (const [i, p] of paints.entries()) {
      expect(p.view, `paint ${i}: the same view instance`).toBe(view);
      expect(p.vm, `paint ${i}: the view model press ${i} saw`).toBe(steps[i]?.vm);
      expect(p.state, `paint ${i}: the state press ${i} produced`).toBe(steps[i]?.next);
    }

    // Close it and reopen it: the reopened frame starts again from a fresh init. J over its own
    // screen is Start: the press reaches the stand-in (a fourth step, painted like any other) and
    // its popToBase closes the quest log and the menu beneath it.
    tap('KeyJ', 1800);
    expect(
      steps.map((s) => s.btn.button),
      'J reached the stand-in as Start',
    ).toEqual(['A', 'Down', 'LB', 'Start']);
    expect(steps[3]?.state, 'the Start resumes press 3`s state').toBe(steps[2]?.next);
    expect(paints, 'the Start paints once like any press').toHaveLength(4);
    expect(questLogShown(), 'precondition: J (its own Start) closed the quest log').toBe(false);
    expect(stackNames()).toEqual(['world']);
    tap('KeyJ', 1900);
    expect(questLogShown(), 'precondition: J reopened it').toBe(true);
    expect(stackNames(), 'precondition: over the main menu again').toEqual([
      'world',
      'menuView',
      'questLogView',
    ]);
    expect(inits, 'reopening runs no adapter code either').toHaveLength(1);
    expect(paints, 'and paints nothing').toHaveLength(4);
    tap('Enter', 2000);
    expect(steps, 'the reopened frame was pressed').toHaveLength(5);
    expect(inits, 'it was initialised afresh').toHaveLength(2);
    expect(steps[4]?.state, 'from the NEW init state').toBe(inits[1]?.state);
    expect(steps[4]?.next.n, 'the count starts over').toBe(1);
    expect(paints, 'one more paint').toHaveLength(5);
    expect(paints[4]?.view, 'into the same real view').toBe(view);
    expect(paints[4]?.state).toBe(steps[4]?.next);
  });
});

// ==========================================================================================
// ctl-7c round 2: repeats are full steps, and a view that cannot paint is reported (red-team)
// ==========================================================================================
//
// Same harness and stand-in pattern as above. The error overlay is the self-mounted
// `#mr-error-overlay` that main.frameErrorWiring.test.ts reads: one `.mr-error-row` per ring
// record, newest first, each carrying its `data-source` and the text `[<source>] <message>`.

/** Every rendered error-overlay row, in DOM order (newest first). */
const errorOverlayRows = (): Array<{ source: string | undefined; text: string }> =>
  Array.from(document.querySelectorAll<HTMLElement>('.mr-error-row')).map((el) => ({
    source: el.dataset.source,
    text: el.textContent ?? '',
  }));

describe('main.ts repeats and paint failures (runtime, ctl-7c)', { sequential: true }, () => {
  afterEach(() => {
    for (const r of recorded) r.target.removeEventListener(r.type, r.handler, r.options);
    recorded = [];
    while (restorers.length > 0) restorers.pop()?.();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    raf.cb = null;
    window.history.replaceState(null, '', '/');
    document.body.replaceChildren();
  });

  it('CTL7C-2-BOOT-REPEAT-STEPS: under a held arrow every synthesized repeat is a full step: it resumes the state the previous step returned and repaints the real view with the next one, exactly as the press does', async () => {
    // WRONG IMPL KILLED (X8, X9): a shell whose repeats skip the state store or the paint (a held
    // arrow would move a list cursor one row, then redraw nothing, or restart every repeat from
    // the press's state), and one that builds the repeat's step from a stale or fresh state.
    await bootReady();
    server(1000);
    const { QuestLogView } = await import('./ui/questLogView');
    const states: unknown[] = [];
    const inputs: NavInput[] = [];
    const paints: Array<{ readonly view: unknown; readonly state: unknown }> = [];
    swapAdapter('questLogView', {
      nav: true,
      viewModel: () => undefined,
      init: () => 0,
      onButton: (_vm: unknown, state: unknown, btn: NavInput) => {
        states.push(state);
        inputs.push(btn);
        return { state: typeof state === 'number' ? state + 1 : -100, result: 'consumed' };
      },
      paint: (view: unknown, _vm: unknown, state: unknown) => {
        paints.push({ view, state });
      },
    });
    // ctl-11a: the quest log is opened by J (Q is LB now), over the main menu.
    tap('KeyJ', 1010);
    expect(questLogShown(), 'precondition: J opened the quest log').toBe(true);
    expect(stackNames(), 'precondition: over the main menu').toEqual([
      'world',
      'menuView',
      'questLogView',
    ]);

    fire('keydown', 'ArrowDown', 1100);
    frame(1450);
    frame(1550);
    frame(1650);
    fire('keyup', 'ArrowDown', 1700);
    expect(inputs, 'the press and three synthesized repeats reached the stand-in').toEqual([
      { button: 'Down', repeat: false },
      { button: 'Down', repeat: true },
      { button: 'Down', repeat: true },
      { button: 'Down', repeat: true },
    ]);
    expect(states, 'each repeat resumes the state the step before it returned').toEqual([
      0, 1, 2, 3,
    ]);
    expect(
      paints.map((p) => p.state),
      'and each repaints with the state it produced',
    ).toEqual([1, 2, 3, 4]);
    for (const [i, p] of paints.entries()) {
      expect(p.view, `paint ${i}: the real quest log view`).toBeInstanceOf(QuestLogView);
      expect(p.view, `paint ${i}: the same instance every time`).toBe(paints[0]?.view);
    }

    // A fresh press after the repeats resumes from the last repeat's state.
    tap('PageUp', 1800);
    expect(states.at(-1), 'the next press starts where the last repeat left off').toBe(4);
    expect(paints.at(-1)?.state).toBe(5);
  });

  it('CTL7C-2-BOOT-PAINT-THROWS: a view whose paint throws never costs a key its result (B still pops the frame) and every failure is logged; it is also surfaced in the error overlay as an `uncaught` row `screen paint: <message>`, once per message', async () => {
    // WRONG IMPL KILLED (C3, C4): a paint failure that escapes the host (the key handler throws and
    // B can never close the frame whose view is broken), one that swallows the step's result, one
    // that is reported nowhere, and (the shell's report, NEW CONTRACT) one that stays in the
    // console only (a playtester sees a frozen screen with nothing on the error overlay and no
    // record in the F9 bundle), one pushed untagged or under another source, and one pushed on
    // every press (a list held down repaints at 10 Hz: one broken view would flood the 64-slot
    // ring the crash records need), while a DIFFERENT failure must still be recorded.
    await bootReady();
    server(1000);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    let message = 'broken view';
    const asked: NavInput[] = [];
    swapAdapter('questLogView', {
      nav: true,
      viewModel: () => undefined,
      init: () => undefined,
      onButton: (_vm: unknown, state: unknown, btn: NavInput) => {
        asked.push(btn);
        return { state, result: btn.button === 'B' && !btn.repeat ? { kind: 'pop' } : 'consumed' };
      },
      paint: () => {
        throw new Error(message);
      },
    });
    const paintReports = (): unknown[][] =>
      errors.mock.calls.filter((c) => c[0] === '[screen] paint error');
    const screenPaintRows = (): Array<{ source: string | undefined; text: string }> =>
      errorOverlayRows().filter((r) => r.text.includes('screen paint:'));

    // ctl-11a: the quest log is opened by J (Q is LB now) over the main menu, so B pops it back to
    // the menu, not to the world.
    tap('KeyJ', 1010);
    expect(questLogShown(), 'precondition: J opened the quest log').toBe(true);
    const overlay = byId('mr-error-overlay');
    expect(overlay.style.display, 'precondition: the error overlay starts hidden').toBe('none');
    expect(errorOverlayRows(), 'precondition: no error row yet').toEqual([]);

    // Every observation is taken as it happens and asserted below, so the part that holds today
    // (B still pops, the console log) is checked before the overlay part.
    tap('ArrowDown', 1100); // the first throwing paint
    const shownAfterFirst = overlay.style.display !== 'none';
    const rowsAfterFirst = screenPaintRows();
    tap('PageUp', 1200); // the same message again
    const rowsAfterSame = screenPaintRows();
    message = 'broken differently';
    tap('PageUp', 1300); // a different message
    const rowsAfterDistinct = screenPaintRows();
    const back = tap('Backspace', 1400); // B: its paint throws the same message again
    const rowsAfterBack = screenPaintRows();

    // The result is never lost, and every failure is logged.
    expect(
      asked.map((b) => b.button),
      'every press reached the stand-in',
    ).toEqual(['Down', 'LB', 'LB', 'B']);
    expect(back.defaultPrevented, 'the B press was consumed').toBe(true);
    expect(questLogShown(), 'B still closes a frame whose paint throws').toBe(false);
    expect(stackNames(), 'one frame: back into the menu it was opened over').toEqual([
      'world',
      'menuView',
    ]);
    expect(
      paintReports().map((c) => (c[1] as Error | undefined)?.message),
      'each throwing paint is logged with the error it threw',
    ).toEqual(['broken view', 'broken view', 'broken differently', 'broken differently']);

    // NEW CONTRACT: surfaced like an uncaught frame error, deduped on the message.
    expect(shownAfterFirst, 'the first throwing paint shows the error overlay').toBe(true);
    expect(rowsAfterFirst, 'one tagged `uncaught` row').toEqual([
      { source: 'uncaught', text: '[uncaught] screen paint: broken view' },
    ]);
    expect(rowsAfterSame, 'the same message again adds no row').toEqual(rowsAfterFirst);
    expect(rowsAfterDistinct, 'a different message adds its own row, newest first').toEqual([
      { source: 'uncaught', text: '[uncaught] screen paint: broken differently' },
      { source: 'uncaught', text: '[uncaught] screen paint: broken view' },
    ]);
    expect(rowsAfterBack, 'B`s repeat of that message adds none').toEqual(rowsAfterDistinct);
  });
});

// ==========================================================================================
// so-2: openFrame pushes first, then shows; the mirror sees only the server trio (SO2.1, SO2.3, SO2.4)
// ==========================================================================================
//
// Every player open path (a launcher or menu-row click, a menu key walk, an accelerator, a world
// interaction, the deferred shop open, the claim lifecycle) is driven through the real views, and
// two things are read off the booted shell. SO2-1: a pass-through spy on the view class's own
// `show` (or `render`, for the views the batch renders open: the journal, heal, the claim paint)
// records `__game().stack` AT THE MOMENT the call runs, so a frame that only appears after the view
// is shown (the mirror's order today) is caught; the call counts only when it took the view from
// hidden to shown. SO2-4: right after the open, before any frame, key or batch can re-mirror,
// every overlay on screen is a frame on the stack and every player frame on the stack is on screen.
// The spied class is imported AFTER the boot, so it is the very class main.ts constructed.
// Dedup note: a second press of an accelerator or of Start over its own frame is Start (it closes),
// so the re-entrant open paths that CAN reach an open frame twice are the claim lifecycle and the
// Social panels (main.social.test.ts); they are pinned below and there.

/** A view class as the spy needs it. */
interface So2ViewClass {
  readonly prototype: object;
}
/** One call of a spied view method: the stack as it stood when the call began, and whether the call
 *  took the view from hidden to shown. */
interface So2Call {
  readonly stack: string[];
  readonly opened: boolean;
}

/** Spy `method` on the class's prototype, pass-through, recording each call (`shown` reads the
 *  view's overlay). The teardown's `vi.restoreAllMocks()` restores it. */
async function so2Watch(
  load: () => Promise<So2ViewClass>,
  method: string,
  shown: () => boolean,
): Promise<So2Call[]> {
  const proto = (await load()).prototype as Record<string, (...args: unknown[]) => unknown>;
  const original = proto[method];
  if (typeof original !== 'function') throw new Error(`${method} is not a prototype method`);
  const calls: So2Call[] = [];
  vi.spyOn(proto, method).mockImplementation(function (this: unknown, ...args: unknown[]) {
    const at = stackNames();
    const before = shown();
    const result = original.apply(this, args);
    calls.push({ stack: at, opened: !before && shown() });
    return result;
  });
  return calls;
}

/** Click the Start chip, then each menu row in turn (the pointer path, `handleMenuPointer`). */
function so2OpenByClicks(rows: readonly string[], t0: number): void {
  const launcher = document.getElementById('chip-start');
  if (launcher === null) throw new Error('#chip-start is not in the shell');
  clock.t = t0;
  launcher.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
  rows.forEach((key, i) => {
    const row = document.querySelector(`#menu-rows [data-nav-key="${key}"]`);
    if (row === null) throw new Error(`no menu row [data-nav-key="${key}"]`);
    clock.t = t0 + 100 * (i + 1);
    row.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
  });
}

/** Open the menu with Start and walk each entry of `path` with the real keys (Down until the cursor
 *  is on it, then Enter). */
function so2OpenByKeys(path: readonly string[], t0: number): void {
  tap('KeyM', t0);
  let at = t0 + 20;
  for (const key of path) {
    for (let i = 0; i < 8 && navActive() !== key; i += 1) {
      tap('ArrowDown', at);
      at += 20;
    }
    expect(navActive(), `precondition: the menu cursor is on ${key}`).toBe(key);
    tap('Enter', at);
    at += 20;
  }
}

/** Click the REAL rendered greet-then-shop button at clock `t` (ts-6b-5, named intentional change:
 *  the caller seeds the shop NPC with `seedPickNpc(_, true)`, arms the dialogue and clicks past its
 *  reveal; it was a fake `<button data-shop-id>` appended to the overlay). */
function so2ClickShop(t: number): void {
  const button = document.querySelector<HTMLElement>('#dialogue-choices [data-shop-id]');
  if (button === null) throw new Error('fixture: no rendered Shop button');
  clock.t = t;
  button.click();
}

/** A heal pad faced at (3, 6), then A at it: the heal frame opens (main.reconnectStack.test.ts's). */
function so2OpenHeal(): void {
  H.interact = (...args: unknown[]) => {
    const entities = args[4] as ReadonlyArray<{ kind: string; id: string }>;
    const at = entities.findIndex((e) => e.kind === 'heal' && e.id === '7');
    return at === -1 ? [] : [at];
  };
  opts.store.upsertHealLocation({
    locationId: 7,
    zoneId: 0,
    tileX: 3,
    tileY: 6,
    costQty: 0,
    cooldownMs: 0,
    costCurrency: 0n,
  });
  server(1010);
  tap('Enter', 1020);
}

/** Every player frame with a shown predicate (the Social frame stands for its three panels). The
 *  server trio is read separately: a dialogue and a battle are not player frames. */
/** uif-16b: the one Profile frame's root is on screen (its three sections are inside it). */
const so2ProfileShown = (): boolean => shownById('profile-overlay');

// uif-16b (named intentional change): 13 -> 11 rows: renameView, claimView and privacyView left
// (they are sections of the one Profile frame, never frames of their own), profileView joined.
const SO2_SHOWN: ReadonlyArray<readonly [string, () => boolean]> = [
  ['menuView', menuShown],
  ['helpView', helpShown],
  ['profileView', so2ProfileShown],
  // ts-3 (named intentional change, the Strangler rename): was `tradeProposeView`; the editor keeps
  // the wizard's shell root, so `proposeShown` still reads it.
  ['tradeSessionView', proposeShown],
  ['shopView', () => shownById('shop-overlay')],
  ['healView', () => shownById('heal-overlay')],
  ['questLogView', questLogShown],
  ['controlsView', () => shownById('controls-overlay')],
  ['boxView', boxShown],
  ['raisingView', () => shownByTestId('raising-title')],
  [
    'social',
    () => tradeShown() || shownById('pvp-challenge-overlay') || shownById('leaderboard-overlay'),
  ],
];

/** SO2.4, read at once: every player overlay on screen is a frame on the stack, every player frame
 *  on the stack is on screen (a stranded frame would freeze movement), and no frame is listed
 *  twice. `atLeast` guards against a vacuous read. */
function so2ExpectShownOnStack(where: string, atLeast = 1): void {
  const names = stackNames();
  let up = 0;
  for (const [id, isUp] of SO2_SHOWN) {
    if (isUp()) {
      up += 1;
      expect(names, `${where}: ${id} is on screen, so its frame is on the stack`).toContain(id);
    } else {
      expect(names, `${where}: ${id} is not on screen, so no frame is left for it`).not.toContain(
        id,
      );
    }
  }
  expect(up, `${where}: ANTI-VACUITY: a player overlay is on screen`).toBeGreaterThanOrEqual(
    atLeast,
  );
  expect(new Set(names).size, `${where}: no frame is listed twice`).toBe(names.length);
}

/** One player open path: the frame it puts on the stack, the view call(s) that show it, how to see
 *  it on screen, and how to drive it (after a boot and a seeded world). */
interface So2Open {
  readonly tag: string;
  readonly id: string;
  readonly views: ReadonlyArray<{
    readonly load: () => Promise<So2ViewClass>;
    readonly method: string;
  }>;
  readonly shown: () => boolean;
  readonly drive: () => void;
}
const so2Menu = (): Promise<So2ViewClass> => import('./ui/menuView').then((m) => m.MenuView);
const so2Profile = (): Promise<So2ViewClass> =>
  import('./ui/profileView').then((m) => m.ProfileView);
const so2Box = (): Promise<So2ViewClass> => import('./ui/boxView').then((m) => m.BoxView);
const so2Raising = (): Promise<So2ViewClass> =>
  import('./ui/raisingView').then((m) => m.RaisingView);
const so2QuestLog = (): Promise<So2ViewClass> =>
  import('./ui/questLogView').then((m) => m.QuestLogView);
const so2Help = (): Promise<So2ViewClass> => import('./ui/helpView').then((m) => m.HelpView);
const so2Controls = (): Promise<So2ViewClass> =>
  import('./ui/controlsView').then((m) => m.ControlsView);
const so2Shop = (): Promise<So2ViewClass> => import('./ui/shopView').then((m) => m.ShopView);
const so2Heal = (): Promise<So2ViewClass> => import('./ui/healView').then((m) => m.HealView);
// ts-3 (named intentional change, the Strangler rename): the wizard's view class becomes the session
// editor's (`ui/tradeSessionView.ts`, TradeSessionView), same roster slot.
const so2Propose = (): Promise<So2ViewClass> =>
  import('./ui/tradeSessionView').then((m) => m.TradeSessionView as unknown as So2ViewClass);

const SO2_OPENS: readonly So2Open[] = [
  {
    tag: 'MENU-LAUNCHER',
    id: 'menuView',
    views: [{ load: so2Menu, method: 'show' }],
    shown: menuShown,
    drive: () => so2OpenByClicks([], 1100),
  },
  {
    tag: 'MENU-KEY',
    id: 'menuView',
    views: [{ load: so2Menu, method: 'show' }],
    shown: menuShown,
    drive: () => void tap('KeyM', 1100),
  },
  // uif-16b (named intentional change): the NAME-ROW-CLICK, NAME-ROW-KEY, PRIVACY-ROW-CLICK,
  // CLAIM-ACCEL, CLAIM-ROW-KEY, CLAIM-PENDING and SIGNIN-FAILED rows (frames renameView, claimView,
  // privacyView, through the retired Profile sub-list rows `name` / `account` / `privacy`) are
  // rewritten once around the ONE Profile frame: every distinct open path of `profileView` is its own
  // row (the Profile row by click and by key, N, C, a pending claim, an account wait, a failed
  // sign-in), each spying ProfileView.show (the frame's one open edge). 20 -> 20 rows.
  {
    // The click path no sync follows: the Profile row's open shows the frame and returns.
    tag: 'PROFILE-ROW-CLICK',
    id: 'profileView',
    views: [{ load: so2Profile, method: 'show' }],
    shown: so2ProfileShown,
    drive: () => so2OpenByClicks(['profile'], 1100),
  },
  {
    tag: 'PROFILE-ROW-KEY',
    id: 'profileView',
    views: [{ load: so2Profile, method: 'show' }],
    shown: so2ProfileShown,
    drive: () => so2OpenByKeys(['profile'], 1100),
  },
  {
    tag: 'NAME-ACCEL',
    id: 'profileView',
    views: [{ load: so2Profile, method: 'show' }],
    shown: so2ProfileShown,
    drive: () => void tap('KeyN', 1100),
  },
  {
    tag: 'BOX-ACCEL',
    id: 'boxView',
    views: [{ load: so2Box, method: 'show' }],
    shown: boxShown,
    drive: () => void tap('KeyB', 1100),
  },
  {
    tag: 'BOX-ROW-CLICK',
    id: 'boxView',
    views: [{ load: so2Box, method: 'show' }],
    shown: boxShown,
    drive: () => so2OpenByClicks(['monsters'], 1100),
  },
  {
    tag: 'BAG-ACCEL',
    id: 'raisingView',
    views: [{ load: so2Raising, method: 'show' }],
    shown: () => shownByTestId('raising-title'),
    drive: () => void tap('KeyI', 1100),
  },
  {
    tag: 'BAG-ROW-KEY',
    id: 'raisingView',
    views: [{ load: so2Raising, method: 'show' }],
    shown: () => shownByTestId('raising-title'),
    drive: () => so2OpenByKeys(['bag'], 1100),
  },
  {
    tag: 'JOURNAL-ACCEL',
    id: 'questLogView',
    views: [{ load: so2QuestLog, method: 'render' }],
    shown: questLogShown,
    drive: () => void tap('KeyJ', 1100),
  },
  {
    tag: 'JOURNAL-ROW-CLICK',
    id: 'questLogView',
    views: [{ load: so2QuestLog, method: 'render' }],
    shown: questLogShown,
    drive: () => so2OpenByClicks(['journal'], 1100),
  },
  {
    tag: 'HELP',
    id: 'helpView',
    views: [{ load: so2Help, method: 'show' }],
    shown: helpShown,
    drive: () => void tap('KeyR', 1100),
  },
  {
    tag: 'CONTROLS-ROW-CLICK',
    id: 'controlsView',
    views: [{ load: so2Controls, method: 'show' }],
    shown: () => shownById('controls-overlay'),
    // uif-15c (named intentional change, UIF15C.1): Controls is a root row, so one click on it opens
    // the frame (no Options group click first). Was: ['options', 'controls'].
    drive: () => so2OpenByClicks(['controls'], 1100),
  },
  {
    tag: 'ACCOUNT-ACCEL',
    id: 'profileView',
    views: [{ load: so2Profile, method: 'show' }],
    shown: so2ProfileShown,
    drive: () => void tap('KeyC', 1100),
  },
  {
    // The claim lifecycle opens Profile on Account with no key or click: a pending claim...
    tag: 'CLAIM-PENDING',
    id: 'profileView',
    views: [{ load: so2Profile, method: 'show' }],
    shown: so2ProfileShown,
    drive: () => void opts.onClaimPending?.('claim-code'),
  },
  {
    // ...an account wait...
    tag: 'CLAIM-AWAITING',
    id: 'profileView',
    views: [{ load: so2Profile, method: 'show' }],
    shown: so2ProfileShown,
    drive: () => void opts.onClaimAwaitingAccount?.(),
  },
  {
    // ...and a failed first sign-in.
    tag: 'SIGNIN-FAILED',
    id: 'profileView',
    views: [{ load: so2Profile, method: 'show' }],
    shown: so2ProfileShown,
    drive: () => void opts.onSignInFailed?.('sign-in failed'),
  },
  {
    // The deferred greet-then-shop open: it runs inside the batch that ends the conversation.
    tag: 'SHOP-DEFERRED',
    id: 'shopView',
    views: [{ load: so2Shop, method: 'show' }],
    shown: () => shownById('shop-overlay'),
    drive: () => {
      // ts-6b-5: a real Shop button, clicked past the reveal (was: a fake button at 1100).
      seedPickNpc(1005, true);
      startConversation(1010);
      armDialogue(1010);
      so2ClickShop(1800);
      endConversation(1900);
      frame(1910);
    },
  },
  {
    tag: 'HEAL',
    id: 'healView',
    views: [{ load: so2Heal, method: 'render' }],
    shown: () => shownById('heal-overlay'),
    drive: so2OpenHeal,
  },
  {
    // The face-to-face Trade: A at a faced player, A on the first row.
    // ts-3 (named intentional change): the wizard row becomes the session editor's (openFaceToFace
    // seeds a session with Zed, so A on Trade opens it at once). Was: TRADE-WIZARD /
    // tradeProposeView.
    tag: 'TRADE-SESSION',
    id: 'tradeSessionView',
    views: [{ load: so2Propose, method: 'show' }],
    shown: proposeShown,
    drive: () => openFaceToFace(1010),
  },
];

describe('main.ts openFrame: push first, then show (runtime, so-2)', { sequential: true }, () => {
  afterEach(() => {
    for (const r of recorded) r.target.removeEventListener(r.type, r.handler, r.options);
    recorded = [];
    while (restorers.length > 0) restorers.pop()?.();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    raf.cb = null;
    window.history.replaceState(null, '', '/');
    document.body.replaceChildren();
  });

  it.each(
    SO2_OPENS,
  )('SO2-1-BOOT-$tag: the $id frame is already on the stack when its view is shown', async (open) => {
    // WRONG IMPL KILLED: today's order (show, then a later sync mirrors the frame: the spied call
    // reads a stack without the frame; the click-opened Name form, Controls, Privacy, the deferred
    // shop and the claim lifecycle are mirrored only by the NEXT key, frame or batch); an
    // `openFrame` that shows first and pushes after; an open path left outside `openFrame` (each
    // row here is its own path, so one unconverted call site fails exactly its row); and a spy
    // that never saw the view open (the ANTI-VACUITY read).
    await bootReady();
    seedWorld(1000);
    // The per-method arrays stay live (each spied call pushes into its own array); they are
    // flattened only after the drive, never before: `.flat()` copies what is there at the time.
    const watched = await Promise.all(
      open.views.map((v) => so2Watch(v.load, v.method, open.shown)),
    );

    open.drive();

    const openings = watched.flat().filter((call) => call.opened);
    expect(
      openings.length,
      `ANTI-VACUITY: a spied call took the ${open.id} view from hidden to shown`,
    ).toBeGreaterThanOrEqual(1);
    for (const [i, call] of openings.entries()) {
      expect(call.stack, `opening ${i}: ${open.id} is on the stack as the view is shown`).toContain(
        open.id,
      );
    }
  });

  it.each(
    SO2_OPENS,
  )('SO2-4-BOOT-$tag: right after the open, before any frame, key or batch, every overlay on screen is a frame on the stack and no frame is stranded', async (open) => {
    // WRONG IMPL KILLED: a shown-but-stranded overlay (the click and lifecycle opens leave the
    // frame to the next sync today: the stack read at once lacks it, and the movement gate, the
    // accelerator denial and Start act on a stack that does not know the overlay), a frame left
    // behind by a view that did not take the open, and a frame listed twice. The read is the
    // `__game()` hook's, which never syncs.
    await bootReady();
    seedWorld(1000);

    open.drive();

    expect(open.shown(), `precondition: the ${open.id} overlay is on screen`).toBe(true);
    so2ExpectShownOnStack(open.tag);
    expect(stackNames(), `the ${open.id} frame is listed`).toContain(open.id);
  });

  it('SO2-1-BOOT-DEDUP-CLAIM: with the claim view open, a pending claim, an account wait and a failed sign-in repaint it without a second claim frame or any other change to the stack', async () => {
    // WRONG IMPL KILLED: a claim lifecycle call site that opens through `openFrame` without the
    // frame-level dedup (a second `claimView` frame: Backspace would close one and leave a ghost),
    // one that re-pushes after a pop, and a lifecycle paint that reorders or rebuilds the stack.
    await bootReady();
    seedWorld(1000);
    // uif-16b (named intentional change): the claim view is the Account section of the one Profile
    // frame, so the frame that must not be listed twice is `profileView`. Was: claimView.
    tap('KeyC', 1100);
    expect(claimShown(), 'precondition: C opened the claim view').toBe(true);
    expect(stackNames(), 'precondition: over the menu').toEqual([
      'world',
      'menuView',
      'profileView',
    ]);
    const open = JSON.stringify(stack());

    const steps: ReadonlyArray<readonly [string, () => void]> = [
      ['a pending claim', () => opts.onClaimPending?.('claim-code')],
      ['an account wait', () => opts.onClaimAwaitingAccount?.()],
      ['a failed sign-in', () => opts.onSignInFailed?.('sign-in failed')],
    ];
    for (const [label, run] of steps) {
      run();
      expect(claimShown(), `${label}: the view is still shown`).toBe(true);
      expect(
        stackNames().filter((id) => id === 'profileView'),
        `${label}: exactly one Profile frame`,
      ).toHaveLength(1);
      expect(JSON.stringify(stack()), `${label}: the stack is unchanged`).toBe(open);
    }
    expect(steps, 'ANTI-VACUITY: three lifecycle calls').toHaveLength(3);
  });

  // ------------------------------------------------------------------------------------------
  // SO2.3: the mirror sees only the server trio
  // ------------------------------------------------------------------------------------------

  // uif-16b (named intentional change): 13 -> 11 rows: RENAME, CLAIM and PRIVACY left (section
  // roots inside the hidden Profile frame cannot be on screen alone: the UIF16B.1 case after this
  // table pins that a section made visible alone is not a frame either), PROFILE joined.
  const FORCED = [
    { tag: 'HELP', root: 'help-overlay' },
    { tag: 'PROFILE', root: 'profile-overlay' },
    // ts-3: the session editor's root (the wizard's static shell, adopted). Was TRADE-PROPOSE.
    { tag: 'TRADE-SESSION', root: 'tradepropose-overlay' },
    { tag: 'SHOP', root: 'shop-overlay' },
    { tag: 'HEAL', root: 'heal-overlay' },
    { tag: 'JOURNAL', root: 'quest-log-overlay' },
    { tag: 'TRADE-PANEL', root: 'trade-overlay' },
    { tag: 'PVP-PANEL', root: 'pvp-challenge-overlay' },
    { tag: 'RANKINGS-PANEL', root: 'leaderboard-overlay' },
    { tag: 'CONTROLS', root: 'controls-overlay' },
    { tag: 'MENU', root: 'menu-overlay' },
  ] as const;

  it.each(
    FORCED,
  )('SO2-3-BOOT-NOT-MIRRORED-$tag: the $root overlay made visible off every open path is not pushed by the next frame or batch', async ({
    root,
  }) => {
    // WRONG IMPL KILLED: a mirror that still sees the player views (today: the next frame pushes a
    // frame for any overlay whose probe reads visible, so a view shown by anything but `openFrame`
    // is adopted), and one that adopts it in the batch's last listener instead.
    await bootReady();
    seedWorld(1000);
    expect(stack(), 'precondition: the bare world').toEqual([{ kind: 'world' }]);

    byId(root).style.display = 'block';
    expect(isShown(byId(root)), 'precondition: the overlay is visible').toBe(true);
    frame(1100);
    expect(stack(), 'a frame does not adopt it').toEqual([{ kind: 'world' }]);
    server(1200);
    expect(stack(), 'nor does a batch').toEqual([{ kind: 'world' }]);
  });

  it('UIF16B.1 a Profile section root made visible alone (its own display set, the frame root still hidden) is no frame: the next frame and batch push nothing and show no Profile frame', async () => {
    // WRONG IMPL KILLED: a mirror or probe that still reads a section's own display as an open
    // overlay (the old claimView / privacyView / renameView probes left in place: a ghost frame for
    // a section, or the whole Profile frame shown because one section's flag flipped).
    await bootReady();
    seedWorld(1000);
    expect(stack(), 'precondition: the bare world').toEqual([{ kind: 'world' }]);
    let driven = 0;
    for (const root of ['rename-overlay', 'claim-overlay', 'privacy-overlay']) {
      byId(root).style.display = 'block';
      expect(byId(root).style.display, `${root}: precondition: its own display is set`).toBe(
        'block',
      );
      frame(1100 + driven * 200);
      expect(stack(), `${root}: a frame does not adopt it`).toEqual([{ kind: 'world' }]);
      server(1200 + driven * 200);
      expect(stack(), `${root}: nor does a batch`).toEqual([{ kind: 'world' }]);
      expect(shownById('profile-overlay'), `${root}: no Profile frame is shown for it`).toBe(false);
      byId(root).style.display = 'none';
      driven += 1;
    }
    expect(driven, 'ANTI-VACUITY: all three section roots were driven').toBe(3);
  });

  it('SO2-3-BOOT-TRIO-STILL-MIRRORED: a server dialogue row, a battle and its terminal outcome still self-show and still reach the stack with no open path, and a player overlay forced visible beside them is still not adopted', async () => {
    // WRONG IMPL KILLED: a mirror shrunk past the trio (a dialogue that freezes no movement, a
    // battle base that never forms, an outcome frame that never tops the stack: `battleView` is
    // both the battle base's presentation and the terminal-outcome frame, `dialogueView` the
    // conversation), a trio view that no longer self-shows, and a shrink that leaves the player
    // views mirrored beside the trio.
    await bootReady();
    seedWorld(1000);

    startConversation(1010);
    expect(dialogueShown(), 'the server row shows the dialogue by itself').toBe(true);
    expect(stackNames(), 'and the mirror lists its frame').toEqual(['world', 'dialogueView']);
    endConversation(1100);
    expect(dialogueShown(), 'the conversation ends').toBe(false);
    expect(stackNames(), 'and its frame goes').toEqual(['world']);

    putBattle(BATTLE_ID, 1200);
    expect(battleShown(), 'a battle row shows the battle by itself').toBe(true);
    expect(stack(), 'the base is the battle, with no frame above it').toEqual([
      { kind: 'battle', battleId: '101' },
    ]);
    putBattle(BATTLE_ID, 1300, 'SideAWins');
    expect(battleShown(), 'its terminal outcome is on screen').toBe(true);
    expect(stackNames(), 'as a frame over the world').toEqual(['world', 'battleView']);

    byId('help-overlay').style.display = 'block';
    frame(1400);
    server(1500);
    expect(stackNames(), 'a player overlay forced visible beside it is not adopted').toEqual([
      'world',
      'battleView',
    ]);
  });

  // ------------------------------------------------------------------------------------------
  // SO2.4: server edges and a reconnect keep visible = on the stack
  // ------------------------------------------------------------------------------------------

  it('SO2-4-BOOT-SERVER-EDGES: after a battle starts over help, its outcome, a conversation over the box and a reconnect over the box, read at once after each, every overlay on screen is a frame and none is stranded', async () => {
    // WRONG IMPL KILLED: a battle or conversation batch that closes a player view but leaves its
    // frame (the stack lists an overlay that is gone: movement dead), one that leaves a view up
    // with its frame dropped, an outcome whose frame is missing, and a reconnect that closes the
    // menu but strands its frame or the surviving box's. Every read is the hook's, with no sync.
    await bootReady();
    seedWorld(1000);

    tap('KeyR', 1010);
    expect(helpShown(), 'precondition: help is open').toBe(true);
    so2ExpectShownOnStack('help open');

    putBattle(BATTLE_ID, 1100);
    expect(battleShown(), 'the battle starts').toBe(true);
    expect(helpShown(), 'and takes help with it').toBe(false);
    expect(stack(), 'only the battle base is left').toEqual([{ kind: 'battle', battleId: '101' }]);
    so2ExpectShownOnStack('battle start', 0);

    putBattle(BATTLE_ID, 1200, 'SideAWins');
    expect(stackNames(), 'the terminal outcome is a frame over the world').toEqual([
      'world',
      'battleView',
    ]);
    so2ExpectShownOnStack('outcome', 0);
    tap('Escape', 1300);
    expect(stackNames(), 'precondition: the outcome is continued').toEqual(['world']);

    tap('KeyB', 1400);
    expect(boxShown(), 'precondition: the box is open over the menu').toBe(true);
    so2ExpectShownOnStack('box open');
    startConversation(1500);
    expect(dialogueShown(), 'the conversation shows the dialogue').toBe(true);
    expect(stackNames(), 'it takes the box and the menu, and is the one frame').toEqual([
      'world',
      'dialogueView',
    ]);
    so2ExpectShownOnStack('conversation', 0);
    endConversation(1600);
    expect(stackNames(), 'precondition: the conversation is over').toEqual(['world']);

    tap('KeyB', 1700);
    expect(boxShown(), 'precondition: the box is open again').toBe(true);
    so2ExpectShownOnStack('box reopened');
    opts.store.reset(); // the drop edge
    opts.onReconnect(H.identity);
    expect(menuShown(), 'the reconnect closes the menu beneath the box').toBe(false);
    expect(boxShown(), 'and the box survives it').toBe(true);
    expect(stackNames(), 'its frame is the one left, read at once').toEqual(['world', 'boxView']);
    so2ExpectShownOnStack('after reconnect');
  });
});

// ==========================================================================================
// qf-2: care / train feedback routes to the INVOKING surface (QF2.1 to QF2.3)
// ==========================================================================================
//
// Both care invokers (the Monsters sheet's Care row and the Raising card's Care button) funnel into
// one `dispatch` arm whose sink used to be `raisingView.showFeedback` alone, which no-ops while
// raising is hidden: every sheet care outcome (and every sheet train rejection, which went to the
// global status line under the frame) was swallowed or misplaced. The sink is now chosen at the
// SEND from the invoking surface: the Monsters frame's own feedback line for a sheet action
// (`boxView.feedbackLine()`, bound to that open).
//
// qf-9 (named intentional change, QF9.2/QF9.3): the raising card and its `#raising-feedback` line
// are DELETED (the raising screen is the Bag, inventory-only), so the Monsters sheet is the one care
// invoker. Every `raisingLineText()` read below is removed (the element no longer exists; `byId`
// would throw), and the raising-card case (QF2-3-BOOT-RAISING-OWN-LINE) becomes a QF9-2 boot row
// that pins the raising screen's absence of a care surface. The late-answer rows keep their
// intent through the status-line and Monsters-line reads.
//
// The reducers' outcomes are controlled through `H.answer` (a deferred or rejecting promise per
// reducer name; the call is still recorded). Every case reads only what a player sees: the
// Monsters frame's `.mr-frame-feedback` line and `#status`.

/** A promise the test settles by hand. */
function deferred(): { readonly promise: Promise<void>; readonly resolve: () => void } {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

/** A rejection shaped like the SDK's reducer `Err(..)`: classified 'sender' by `err.name`. */
const senderError = (message: string): Error =>
  Object.assign(new Error(message), { name: 'SenderError' });

/** The Monsters frame's root, resolved the way boxView builds it (title -> header -> root). */
const boxFrameRoot = (): HTMLElement => {
  const root = document.querySelector('[data-testid="box-title"]')?.parentElement?.parentElement;
  if (root === null || root === undefined) throw new Error('the Monsters frame root is missing');
  return root;
};
/** The one feedback line inside the Monsters frame. */
const boxLine = (): HTMLElement => {
  const line = boxFrameRoot().querySelector<HTMLElement>('.mr-frame-feedback');
  if (line === null) throw new Error('the Monsters frame has no feedback line');
  return line;
};
const boxLineText = (): string => boxLine().textContent ?? '';

/** Boot, seed one own monster, open Monsters (V), its sheet (A) and move the cursor to Care. */
async function bootAtSheetCare(url?: string): Promise<void> {
  await bootReady(url);
  seedWorld(1000);
  opts.store.upsertMonster(RAISED_MONSTER);
  server(1010);
  tap('KeyV', 1020);
  expect(stackNames(), 'precondition: V opened Monsters over the menu').toEqual([
    'world',
    'menuView',
    'boxView',
  ]);
  tap('Enter', 1030); // A on the monster: its sheet, the cursor on Summary
  tap('ArrowDown', 1040); // Care
  expect(
    byId('monstersSheet-root-care').getAttribute('aria-selected'),
    'precondition: the sheet cursor is on Care',
  ).toBe('true');
  expect(boxLineText(), 'precondition: the Monsters line is empty').toBe('');
  expect(statusText(), 'precondition: the status line is empty').toBe('');
}

describe('main.ts care feedback follows the invoking surface (runtime, qf-2)', {
  sequential: true,
}, () => {
  afterEach(() => {
    for (const r of recorded) r.target.removeEventListener(r.type, r.handler, r.options);
    recorded = [];
    while (restorers.length > 0) restorers.pop()?.();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    raf.cb = null;
    window.history.replaceState(null, '', '/');
    document.body.replaceChildren();
  });

  it('QF2-1-BOOT-SHEET-CARE-OK: Care pressed on the Monsters sheet paints the catalogued success line on the Monsters frame`s own feedback line (data-feedback ok) once the care settles; the status line stays empty and raising has no feedback node [QF9-2-NO-RAISING-LINE]', async () => {
    // WRONG IMPL KILLED: today's sink (`raisingView.showFeedback`, a no-op while raising is
    // hidden): the sheet care succeeds with no sign at all (pt3-2026-10-048); a sink that paints
    // BOTH surfaces (raising's hidden line would greet its next open) or the status line; a kind
    // that is not 'ok' for the success message (the green check mark is keyed on data-feedback);
    // a success line painted before the reducer settled (optimistic) is not asserted here but by
    // the deferred cases below; and a Care that no longer reaches its reducer with the monster's
    // id (the call is asserted, so "no line" cannot pass by doing nothing).
    await bootAtSheetCare();
    // qf-9 (named intentional change, QF9.2): the precondition was "raising`s feedback node exists, so
    // its being empty is a real read"; the node is deleted with the raising card, so the sheet is the
    // only care surface and there is no second line a success could leak to.
    expect(
      document.getElementById('raising-feedback'),
      'QF9-2: the raising screen has no feedback node at all',
    ).toBeNull();

    tap('Enter', 1050); // A on Care
    await flush();

    expect(callsOf('care'), 'Care reached the care reducer once, for the monster').toEqual([
      { name: 'care', args: { monsterId: 31n } },
    ]);
    expect(stackNames(), 'and the Monsters frame is still the top frame').toEqual([
      'world',
      'menuView',
      'boxView',
    ]);
    const cared = i18nT('raising.feedback.cared');
    expect(cared, 'fixture: the success line is real text').not.toBe('');
    expect(boxLineText(), 'the Monsters frame`s line carries the success line').toBe(cared);
    expect(isShown(boxLine()), 'and it is showing').toBe(true);
    expect(boxLine().getAttribute('data-feedback')).toBe('ok');
    expect(statusText(), 'nor is the status line').toBe('');
  });

  it('QF2-2-BOOT-SHEET-CARE-COOLDOWN: a care cooldown rejection for a Monsters-sheet care shows `care: care cooldown not yet elapsed` on the Monsters frame`s line (data-feedback error) and nowhere else', async () => {
    // WRONG IMPL KILLED: today's swallow (the rejection text goes to raising's hidden line and is
    // lost: the player pressed Care and saw nothing); a rejection painted as a success (kind ok);
    // a rejection reported only on the status line; the server's reason replaced by a generic or
    // literal text (the SenderError message must pass through, `reduceErrorMessage(err, 'care')`);
    // and a double paint of success then error (the line must read the rejection alone).
    await bootAtSheetCare();
    H.answer.care = () => Promise.reject(senderError('care cooldown not yet elapsed'));

    tap('Enter', 1050); // A on Care
    await flush();

    expect(callsOf('care'), 'Care reached the care reducer once').toHaveLength(1);
    expect(boxLineText(), 'the cooldown rejection is on the Monsters frame`s line').toBe(
      'care: care cooldown not yet elapsed',
    );
    expect(isShown(boxLine()), 'and it is showing').toBe(true);
    expect(boxLine().getAttribute('data-feedback')).toBe('error');
    expect(statusText(), 'nor is the status line').toBe('');
  });

  it('QF2-1-BOOT-SHEET-TRAIN-REJECT: a train rejected for a food fed from the Monsters sheet shows `train: <reason>` on the Monsters frame`s line (data-feedback error) INSTEAD of the status line, and is still logged and sent to the error ring', async () => {
    // WRONG IMPL KILLED: today's route (the rejection lands on `#status` under the frame, away
    // from the surface the player is looking at); a line painted AND the status line also set; a
    // rejection that is only painted (console.error / the error ring dropped: the F9 bug bundle
    // would lose it); a "Fed {name}" success claimed for a rejected feed; and a Feed… path that no
    // longer reaches the train reducer with the exact food and monster (asserted).
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await bootReady();
    seedWorld(1000);
    opts.store.upsertMonster(RAISED_MONSTER);
    opts.store.upsertItemDef({
      id: 4,
      name: 'Bait',
      description: '',
      recruitBonus: 0,
      trainStat: 'Attack',
      trainAmount: 1,
      sellPrice: 0n,
      cureStatus: null,
    });
    opts.store.reconcileInventoryFromView([
      { invId: 1n, ownerIdentity: H.identity, itemId: 4, count: 3 },
    ]);
    server(1010);
    H.answer.train = () => Promise.reject(senderError('not enough food'));

    tap('KeyV', 1020);
    tap('Enter', 1030); // A on the monster: its sheet
    tap('ArrowDown', 1040); // Care
    tap('ArrowDown', 1050); // Feed…
    expect(
      byId('monstersSheet-root-feed').getAttribute('aria-selected'),
      'precondition: the sheet cursor is on Feed…',
    ).toBe('true');
    tap('Enter', 1060); // A on Feed…: the food list
    // uif-7 (UIF7.3) named change: the food rows are the one sheet's rows,
    // `monstersSheet-root-<itemId>` (was `monstersFeed-root-<itemId>`).
    expect(
      byId('monstersSheet-root-4').getAttribute('aria-selected'),
      'precondition: the food list is open on the Bait row',
    ).toBe('true');
    expect(statusText(), 'precondition: the status line is empty').toBe('');
    expect(boxLineText(), 'precondition: the Monsters line is empty').toBe('');

    tap('Enter', 1070); // A on the food: train is sent at once
    await flush();

    expect(callsOf('train'), 'the food reached the train reducer once').toEqual([
      { name: 'train', args: { monsterId: 31n, foodItemId: 4 } },
    ]);
    expect(boxLineText(), 'the rejection is on the Monsters frame`s line').toBe(
      'train: not enough food',
    );
    expect(isShown(boxLine()), 'and it is showing').toBe(true);
    expect(boxLine().getAttribute('data-feedback')).toBe('error');
    expect(statusText(), 'and NOT on the status line').toBe('');
    expect(
      errorSpy.mock.calls.some((c) => c[0] === '[status]' && c[1] === 'train: not enough food'),
      'it is still logged through the error path',
    ).toBe(true);
    // ...and it reached the error ring: the F9 bundle reads the same ring the error toast lists.
    const rows = [...document.querySelectorAll<HTMLElement>('.mr-error-row')].map((el) => ({
      source: el.dataset.source,
      text: el.textContent ?? '',
    }));
    expect(
      rows.some((r) => r.source === 'reducer' && r.text.includes('train: not enough food')),
      'and it is in the error ring (the error toast lists a reducer row naming it)',
    ).toBe(true);
  });

  it('QF2-1-BOOT-NEXT-BUTTON-ENDS-LINE-BATCH-KEEPS: the Monsters line shown after a care survives a store batch that changes the monster (and repaints the frame), and the NEXT button press ends it', async () => {
    // WRONG IMPL KILLED: a line cleared by the repaint a batch causes (care success rewrites
    // monster_pub, so the observe repaint right after the answer would erase the line in the
    // common case: the swallow, one tick later); a line that never ends (it would sit under the
    // next action, claiming a result for the wrong thing); a line cleared by a router that does
    // not route the button to the screen (the cursor move is asserted as the control); and a
    // clear that only hides the line but leaves its text or data-feedback behind.
    await bootAtSheetCare();
    tap('Enter', 1050); // A on Care
    await flush();
    const cared = i18nT('raising.feedback.cared');
    expect(boxLineText(), 'precondition: the success line shows').toBe(cared);

    // A batch that changes the monster the sheet names.
    opts.store.upsertMonster({ ...RAISED_MONSTER, nickname: 'renamed' });
    server(1100);
    expect(
      boxFrameRoot().textContent ?? '',
      'precondition: the batch reached the frame (the new nickname is painted)',
    ).toContain('renamed');
    expect(boxLineText(), 'the batch did not end the line').toBe(cared);
    expect(isShown(boxLine()), 'it is still showing').toBe(true);
    expect(boxLine().getAttribute('data-feedback')).toBe('ok');

    // The next button ends it.
    tap('ArrowDown', 1110);
    expect(
      byId('monstersSheet-root-feed').getAttribute('aria-selected'),
      'control: the press reached the Monsters screen (the cursor moved to Feed…)',
    ).toBe('true');
    expect(boxLineText(), 'the next button ended the line').toBe('');
    expect(boxLine().hasAttribute('data-feedback'), 'and left no data-feedback').toBe(false);
    expect(isShown(boxLine()), 'and the line is hidden').toBe(false);
  });

  it('QF2-1-BOOT-SINK-FIXED-AT-SEND: the sink is the one open when the care was SENT: a care that settles after the Monsters frame was left paints nothing anywhere, and one that settles after the frame was closed and reopened leaves the reopened frame without a stale line', async () => {
    // WRONG IMPL KILLED: a sink chosen at SETTLE time (the top frame at settle decides: a reopened
    // Monsters would inherit the old answer, and a world top would route it to raising); a sink
    // with no hidden-view guard (the late answer is written into the hidden frame and greets its
    // next open); a sink bound to the view instead of the open (the reopen below); a late answer
    // that falls back to the status line when the invoking frame is gone (qf-9: raising has no
    // line to fall back to any more).
    await bootAtSheetCare();

    // (a) Leave the frame before the answer: nothing is painted anywhere.
    const first = deferred();
    H.answer.care = () => first.promise;
    tap('Enter', 1050); // A on Care
    expect(callsOf('care'), 'precondition: the care was sent').toHaveLength(1);
    expect(boxLineText(), 'nothing is painted while the care is in flight').toBe('');
    tap('Escape', 1060); // Start: back to the bare world
    expect(stackNames(), 'precondition: Monsters was left').toEqual(['world']);
    first.resolve();
    await flush();
    expect(boxLineText(), '(a) the left frame`s line stays empty').toBe('');
    expect(statusText(), '(a) the status line stays empty').toBe('');

    // (b) Close and reopen before the answer: the reopened frame shows no stale line.
    tap('KeyV', 1100);
    tap('Enter', 1110);
    tap('ArrowDown', 1120);
    expect(
      byId('monstersSheet-root-care').getAttribute('aria-selected'),
      'precondition: back on Care',
    ).toBe('true');
    const second = deferred();
    H.answer.care = () => second.promise;
    tap('Enter', 1130); // A on Care
    expect(callsOf('care'), 'precondition: the second care was sent').toHaveLength(2);
    tap('Escape', 1140);
    expect(stackNames(), 'precondition: Monsters was left again').toEqual(['world']);
    tap('KeyV', 1150);
    expect(stackNames(), 'precondition: Monsters was reopened').toEqual([
      'world',
      'menuView',
      'boxView',
    ]);
    second.resolve();
    await flush();
    expect(boxLineText(), '(b) the reopened frame carries no stale line').toBe('');
    expect(boxLine().hasAttribute('data-feedback'), '(b) and no data-feedback').toBe(false);
    expect(statusText(), '(b) the status line stays empty').toBe('');
  });

  it('QF9-2-BOOT-RAISING-NO-CARE: KeyI opens the raising frame with an own monster and a food in stock: it shows no Care or Train button, no monster card (no nickname, no stats line) and no feedback node, before and after the Bag`s first paint, the food is still listed, and nothing reaches the care or train reducer', async () => {
    // INTENTIONAL CHANGE (qf-9, QF9.2): this case was QF2-3-BOOT-RAISING-OWN-LINE (Care pressed on the
    // Raising card paints `Cared!` on raising`s own line, and a late answer stays out of a hidden
    // raising). The Raising card, its Care and Train buttons and `#raising-feedback` are deleted; the
    // raising frame is the inventory-only Bag. Its intent survives as the absence of any care surface.
    // WRONG IMPL KILLED: the shipped raising screen (a monster card per own monster with Care and a
    // Train button per trainable food, and a `#raising-feedback` line); a Monsters section merely
    // hidden (its nickname and stats text stay in the root: the e2e text scans read hidden text); a
    // rewrite that drops the inventory with the cards (the food must still be listed); and a Bag
    // paint that brings the cards back (the second read is after the first batch).
    await bootReady();
    seedWorld(1000);
    seedFood();
    tap('KeyI', 1020);
    expect(shownByTestId('raising-title'), 'precondition: I opened raising').toBe(true);
    expect(stackNames().at(-1), 'precondition: the raising frame is on top').toBe('raisingView');
    const root = (): HTMLElement => {
      const title = document.querySelector('[data-testid="raising-title"]');
      if (title?.parentElement === null || title?.parentElement === undefined) {
        throw new Error('the raising root is missing');
      }
      return title.parentElement;
    };
    const expectNoCareSurface = (when: string): void => {
      expect(
        root().querySelectorAll('button'),
        `${when}: no button in the raising root`,
      ).toHaveLength(0);
      const text = root().textContent ?? '';
      for (const word of ['Care', 'Train: ', 'm31', 'ATK ', 'Trust ', 'HP ']) {
        expect(text.includes(word), `${when}: the raising root has no "${word}"`).toBe(false);
      }
      expect(document.getElementById('raising-feedback'), `${when}: no feedback node`).toBeNull();
    };
    expectNoCareSurface('opened');
    expect(
      byId('raising-inventory').textContent ?? '',
      'the food is still listed in the inventory grid',
    ).toContain('Bait (x3)');

    server(1030); // the first batch paints the Bag's pockets
    expectNoCareSurface('after the first Bag paint');
    tap('ArrowDown', 1040);
    expectNoCareSurface('after a Bag button');
    expect(callsOf('care'), 'raising sent no care').toEqual([]);
    expect(callsOf('train'), 'and no train').toEqual([]);
  });

  // ----------------------------------------------------------------------------------------
  // Round 2 (review + red-team): surviving mutants of round 1.
  // ----------------------------------------------------------------------------------------

  /** One own monster plus one Bait food (item 4, three in stock) in the store, in one batch. */
  function seedFood(): void {
    opts.store.upsertMonster(RAISED_MONSTER);
    opts.store.upsertItemDef({
      id: 4,
      name: 'Bait',
      description: '',
      recruitBonus: 0,
      trainStat: 'Attack',
      trainAmount: 1,
      sellPrice: 0n,
      cureStatus: null,
    });
    opts.store.reconcileInventoryFromView([
      { invId: 1n, ownerIdentity: H.identity, itemId: 4, count: 3 },
    ]);
    server(1010);
  }

  /** Boot with a food in stock; open Monsters, the monster's sheet and the Feed… food list. */
  async function bootAtFeedList(): Promise<void> {
    await bootReady();
    seedWorld(1000);
    seedFood();
    tap('KeyV', 1020);
    tap('Enter', 1030); // A on the monster: its sheet
    tap('ArrowDown', 1040); // Care
    tap('ArrowDown', 1050); // Feed…
    tap('Enter', 1060); // A on Feed…: the food list
    // uif-7 (UIF7.3) named change: `monstersSheet-root-<itemId>` (was `monstersFeed-root-<itemId>`).
    expect(
      byId('monstersSheet-root-4').getAttribute('aria-selected'),
      'precondition: the food list is open on the Bait row',
    ).toBe('true');
    expect(statusText(), 'precondition: the status line is empty').toBe('');
    expect(boxLineText(), 'precondition: the Monsters line is empty').toBe('');
  }

  it('QF2-3-BOOT-BAG-TRAIN-STATUS-LINE: a train rejected for a food fed from the BAG shows `train: <reason>` on the status line and leaves the Monsters frame`s line empty', async () => {
    // WRONG IMPL KILLED: a router that hands `boxView.feedbackLine()` to every screen command
    // whenever a box view exists, instead of only when the Monsters frame is the TOP frame (the
    // Bag-fed rejection would go to the hidden box sink and be swallowed: nothing on `#status`,
    // the surface this slice leaves unchanged for every non-sheet invoker).
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await bootReady();
    seedWorld(1000);
    seedFood();
    H.answer.train = () => Promise.reject(senderError('not enough food'));

    tap('KeyI', 1020);
    expect(stackNames().at(-1), 'precondition: I opened the Bag frame on top').toBe('raisingView');
    expect(shownByTestId('raising-title'), 'precondition: the Bag is on screen').toBe(true);
    server(1030); // the first batch paints the Bag`s pockets
    tap('Enter', 1040); // A on Bait: its sheet, the cursor on Feed
    tap('Enter', 1050); // A on Feed: the monster picker
    expect(callsOf('train'), 'precondition: nothing sent yet').toEqual([]);
    tap('Enter', 1060); // A on the monster: train is sent at once
    await flush();

    expect(callsOf('train'), 'the Bag`s feed reached the train reducer once').toEqual([
      { name: 'train', args: { monsterId: 31n, foodItemId: 4 } },
    ]);
    // uif-4 (named intentional change, UIF4.4): a Bag-fed train rejection (`feed-rejected`) is a
    // toast kind: it is on #toast (was #status), and #status stays empty.
    expect(toastText(), 'the rejection is on the toast').toBe('train: not enough food');
    expect(statusText(), 'and not on the status line').toBe('');
    expect(boxLineText(), 'and the hidden Monsters frame`s line is untouched').toBe('');
    expect(
      errorSpy.mock.calls.some((c) => c[0] === '[status]' && c[1] === 'train: not enough food'),
      'and it is still logged',
    ).toBe(true);
  });

  it('QF2-2-BOOT-SHEET-CARE-FROZEN: Care pressed on the Monsters sheet with the link frozen shows the disconnected line on the Monsters frame`s line (data-feedback error) and calls no care reducer', async () => {
    // WRONG IMPL KILLED: a success heuristic on the message text (`startsWith('care:')` or
    // `endsWith('!')` would paint the disconnected line as an error only by accident of its
    // wording; the line must be an ERROR because the care was not sent, not because of its
    // spelling); a frozen gate lost on the sheet path (a dead connection is called and hangs); the
    // disconnected line routed to the hidden raising view or swallowed.
    await bootAtSheetCare();
    H.frozen = true;

    tap('Enter', 1050); // A on Care
    await flush();

    expect(callsOf('care'), 'a frozen link never reaches the care reducer').toEqual([]);
    const disconnected = i18nT('chrome.feedback.disconnected');
    expect(disconnected, 'fixture: the disconnected line is real text').not.toBe('');
    expect(boxLineText(), 'the Monsters frame`s line reads the disconnected line').toBe(
      disconnected,
    );
    expect(isShown(boxLine()), 'and it is showing').toBe(true);
    expect(boxLine().getAttribute('data-feedback')).toBe('error');
    expect(statusText(), 'nor is the status line').toBe('');
  });

  it('QF2-1-BOOT-SHEET-TRAIN-FROZEN: a feed pressed on the Monsters sheet with the link frozen shows `train: <disconnected>` on the Monsters frame`s line (data-feedback error), calls no train reducer and leaves the status line empty', async () => {
    // WRONG IMPL KILLED: a `sendGuarded` whose disconnected arm drops the frame`s line (the
    // frozen-link line lands on `#status` under the frame while the rejection arm paints the
    // frame: two surfaces for one action); a frozen gate lost on the train path; a disconnected
    // line that no longer names the action (`where`).
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await bootAtFeedList();
    H.frozen = true;

    tap('Enter', 1070); // A on the food
    await flush();

    expect(callsOf('train'), 'a frozen link never reaches the train reducer').toEqual([]);
    const expected = i18nTf('chrome.status.disconnected', { where: 'train' });
    expect(expected, 'fixture: the line names the action').toContain('train');
    expect(boxLineText(), 'the Monsters frame`s line reads the disconnected line').toBe(expected);
    expect(isShown(boxLine()), 'and it is showing').toBe(true);
    expect(boxLine().getAttribute('data-feedback')).toBe('error');
    expect(statusText(), 'and the status line stays empty').toBe('');
    expect(
      errorSpy.mock.calls.some((c) => c[0] === '[status]' && c[1] === expected),
      'it is still logged',
    ).toBe(true);
  });

  it('QF2-1-BOOT-FR-CARED: under ?locale=fr a Monsters-sheet care paints the French success line (the catalog value, not the English one) on the Monsters frame`s line, data-feedback ok', async () => {
    // WRONG IMPL KILLED: a success test hardcoded to the English text (`message === 'Cared!'`):
    // under fr the success message differs, so it would be painted as an error (or not at all);
    // a success line resolved from the English catalog; a kind taken from the text`s spelling.
    const fr = (CATALOG_FR as unknown as Record<string, string>)['raising.feedback.cared'];
    expect(fr, 'fixture: the fr success line exists').toBeTypeOf('string');
    expect(fr, 'fixture: it differs from the English one').not.toBe(
      i18nT('raising.feedback.cared'),
    );
    await bootAtSheetCare('/?locale=fr');

    tap('Enter', 1050); // A on Care
    await flush();

    expect(callsOf('care'), 'Care reached the care reducer once').toHaveLength(1);
    expect(boxLineText(), 'the line carries the French success line').toBe(fr);
    expect(isShown(boxLine()), 'and it is showing').toBe(true);
    expect(boxLine().getAttribute('data-feedback')).toBe('ok');
    expect(statusText(), 'nor is the status line').toBe('');
  });

  it('QF2-1-BOOT-EVERY-BUTTON-ENDS-LINE: from a freshly painted Monsters line, each of Up, Left, Right, A and B ends it at once', async () => {
    // WRONG IMPL KILLED: a router that ends the line on Down only (or on the nav buttons only);
    // one that clears AFTER routing the button (a care re-sent by A would leave the old answer
    // up while the new one is in flight: the A row reads the line before anything settles); one
    // that clears only the text and leaves the line showing. Each row starts from a fresh,
    // shown success line (the control), then reads the line right after the press.
    await bootAtSheetCare();
    let t = 1050;
    const cared = i18nT('raising.feedback.cared');
    const freshLine = async (): Promise<void> => {
      // Cursor on Care, then A: a new success line.
      expect(
        byId('monstersSheet-root-care').getAttribute('aria-selected'),
        'the cursor is on Care before a fresh line',
      ).toBe('true');
      tap('Enter', t);
      t += 20;
      await flush();
      expect(boxLineText(), 'control: a fresh success line shows').toBe(cared);
      expect(isShown(boxLine()), 'control: and it is showing').toBe(true);
    };
    const expectEnded = (label: string): void => {
      expect(boxLineText(), `${label}: the line is ended`).toBe('');
      expect(boxLine().hasAttribute('data-feedback'), `${label}: no data-feedback`).toBe(false);
      expect(isShown(boxLine()), `${label}: and hidden`).toBe(false);
    };

    await freshLine();
    tap('ArrowUp', t); // Care -> Summary
    t += 20;
    expect(
      byId('monstersSheet-root-summary').getAttribute('aria-selected'),
      'control: Up reached the screen (the cursor moved to Summary)',
    ).toBe('true');
    expectEnded('Up');
    tap('ArrowDown', t); // back to Care
    t += 20;

    await freshLine();
    tap('ArrowLeft', t);
    t += 20;
    expectEnded('Left');

    await freshLine();
    tap('ArrowRight', t);
    t += 20;
    expectEnded('Right');

    // A on Care re-sends: the old answer must be gone BEFORE the new one settles.
    await freshLine();
    const held = deferred();
    H.answer.care = () => held.promise;
    tap('Enter', t);
    t += 20;
    expect(callsOf('care'), 'control: A on Care sent another care').toHaveLength(5);
    expectEnded('A');
    held.resolve();
    await flush();
    H.answer.care = undefined;

    // The held care settled just now: its success line is the fresh line for the B row.
    expect(boxLineText(), 'control: the settled care painted a fresh success line').toBe(cared);
    expect(isShown(boxLine()), 'control: and it is showing').toBe(true);
    tap('Backspace', t); // B: out of the sheet
    t += 20;
    expectEnded('B');
  });

  it('QF2-1-BOOT-FOCUS-NOT-STOLEN: a care answer that lands while the player is typing a nickname paints its line and leaves focus on the field with the typed text untouched', async () => {
    // WRONG IMPL KILLED: an outcome paint that re-applies the whole screen paint (re-prefilling the
    // field with the monster`s nickname, wiping what was typed) or re-focuses an anchor (the
    // player`s keystrokes would go to the page and its hotkeys); an outcome that blocks until
    // typing ends; an answer dropped because the sheet moved on.
    await bootAtSheetCare();
    await flush(); // the frame`s deferred anchor focus lands before the player focuses the field
    const pending = deferred();
    H.answer.care = () => pending.promise;
    tap('Enter', 1050); // A on Care: in flight
    expect(callsOf('care'), 'precondition: the care was sent').toHaveLength(1);
    tap('ArrowDown', 1060); // Feed…
    tap('ArrowDown', 1070); // Evolve…
    tap('ArrowDown', 1080); // Nickname
    tap('Enter', 1090); // A on Nickname: the typing row
    const field = document.getElementById('monsters-nickname-input');
    expect(field, 'precondition: the nickname field exists').not.toBeNull();
    const input = field as HTMLInputElement;
    expect(document.activeElement, 'precondition: the field holds focus').toBe(input);
    typeInto(input, 'ab');
    expect(input.value, 'precondition: the typed text is in the field').toBe('ab');

    pending.resolve();
    await flush();

    expect(boxLineText(), 'the answer landed on the Monsters line').toBe(
      i18nT('raising.feedback.cared'),
    );
    expect(document.activeElement, 'focus is still on the field').toBe(input);
    expect(input.value, 'and so is the typed text').toBe('ab');
  });

  it('QF2-1-BOOT-TRAIN-LATE-FALLS-BACK-TO-STATUS: a feed rejection that settles after the Monsters frame was left shows `train: <reason>` on the status line (it does not vanish); a care settled after leaving still paints nowhere', async () => {
    // WRONG IMPL KILLED: a train whose sink swallows a rejection that arrives after the invoking
    // frame is gone (the failure would be reported nowhere: the pre-qf-2 surface was the status
    // line, and a lost server reason is worse than a misplaced one); a fallback that paints the
    // status line for a SUCCESS or for care (care keeps the raising stale-message parity: the
    // late care answer stays out of every surface, pinned by QF2-1-BOOT-SINK-FIXED-AT-SEND).
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await bootAtFeedList();
    let rejectTrain: () => void = () => undefined;
    H.answer.train = () =>
      new Promise<void>((_resolve, reject) => {
        rejectTrain = () => reject(senderError('not enough food'));
      });

    tap('Enter', 1070); // A on the food: train is in flight
    expect(callsOf('train'), 'precondition: the feed was sent').toHaveLength(1);
    tap('Escape', 1080); // Start: back to the bare world
    expect(stackNames(), 'precondition: Monsters was left').toEqual(['world']);
    expect(statusText(), 'precondition: nothing reported yet').toBe('');
    rejectTrain();
    await flush();

    // uif-4 (named intentional change, UIF4.5): the per-sink guard sends a late `feed-rejected` to the
    // toast (was: the status line); #status stays empty.
    expect(toastText(), 'the late rejection falls back to the toast').toBe(
      'train: not enough food',
    );
    expect(statusText(), 'and not to the status line').toBe('');
    expect(boxLineText(), 'the left frame`s line stays empty').toBe('');
    expect(
      errorSpy.mock.calls.some((c) => c[0] === '[status]' && c[1] === 'train: not enough food'),
      'and it is logged',
    ).toBe(true);
  });
});

// ==========================================================================================
// qf-3: the Monsters sheet reads care readiness against the WALL clock (QF3.3)
// ==========================================================================================
//
// The sheet's Care row is disabled while the wasm export `care_remaining_ms(lastCareAtMs, now)`
// (stubbed here through `H.careRemaining`) answers nonzero. `lastCareAtMs` is a server-epoch
// timestamp, so `now` must be the WALL clock (`Date.now()`, main.ts's `wallNowMs`), never the
// shell's monotonic frame clock (`performance.now()`, which this harness drives from `clock.t`,
// about 1000 here): against a performance-clock `now` every cared monster reads a whole cooldown
// forever.

/** An epoch-realistic wall clock, nowhere near a performance-clock reading. */
const QF3_WALL = 1_750_000_000_000;
/** The seeded monster's care anchor: nonzero and distinct from every other figure here. */
const QF3_ANCHOR = 1_749_999_000_123n;

describe('main.ts care readiness reads the wall clock (runtime, qf-3)', {
  sequential: true,
}, () => {
  afterEach(() => {
    for (const r of recorded) r.target.removeEventListener(r.type, r.handler, r.options);
    recorded = [];
    while (restorers.length > 0) restorers.pop()?.();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    raf.cb = null;
    window.history.replaceState(null, '', '/');
    document.body.replaceChildren();
  });

  it('the booted Monsters sheet asks care_remaining_ms with the monster`s own anchor and BigInt(Date.now()), never the performance clock, read again on every rebuild; a nonzero answer disables the sheet`s Care row with its hint and A on it calls no care reducer [QF3-3-CLOCK-SOURCE]', async () => {
    // WRONG IMPL KILLED: `ctx.now` (the performance clock) passed as the wall clock (about 1000
    // against an epoch anchor: every cared monster reads a whole cooldown forever, a hard
    // lockout); `wallNowMs` left out of main.ts's screen context (the screen would throw on the
    // first build); a wall clock read once and cached (the second reading below); the anchor
    // replaced by 0n or another column (the recorded `last`); a `now` handed over as a JS number
    // (the real i64 export takes a BigInt); a sheet that never asks the export (the anti-vacuity
    // count); and a disabled row that main.ts still dispatches on A.
    await bootReady();
    seedWorld(1000);
    opts.store.upsertMonster({ ...RAISED_MONSTER, lastCareAtMs: QF3_ANCHOR });
    server(1010);
    const seen: Array<readonly [unknown, unknown]> = [];
    let answer = 0n;
    H.careRemaining = (last, now) => {
      seen.push([last, now]);
      return answer;
    };
    const wall = vi.spyOn(Date, 'now').mockReturnValue(QF3_WALL);
    try {
      tap('KeyV', 1020);
      expect(stackNames(), 'precondition: V opened Monsters over the menu').toEqual([
        'world',
        'menuView',
        'boxView',
      ]);
      tap('Enter', 1030); // A on the monster: its sheet, the cursor on Summary
      tap('ArrowDown', 1040); // Care
      const care = (): HTMLElement => byId('monstersSheet-root-care');
      expect(care().getAttribute('aria-selected'), 'precondition: the cursor is on Care').toBe(
        'true',
      );
      expect(
        care().getAttribute('aria-disabled'),
        'the stub answers ready: Care enabled',
      ).toBeNull();

      expect(seen.length, 'ANTI-VACUITY: the sheet asked the export').toBeGreaterThan(0);
      for (const [last, now] of seen) {
        expect(typeof last, 'the anchor crosses as a BigInt').toBe('bigint');
        expect(last, 'the monster`s own anchor').toBe(QF3_ANCHOR);
        expect(typeof now, 'the clock crosses as a BigInt').toBe('bigint');
        expect(now, 'the wall clock, not the performance clock').toBe(BigInt(QF3_WALL));
      }

      // The wall clock moves on: the next build reads it again.
      const mark = seen.length;
      wall.mockReturnValue(QF3_WALL + 60_000);
      tap('ArrowDown', 1050); // Feed…: a button rebuilds the view model
      expect(
        byId('monstersSheet-root-feed').getAttribute('aria-selected'),
        'control: the press reached the screen (the cursor is on Feed…)',
      ).toBe('true');
      const after = seen.slice(mark);
      expect(after.length, 'the rebuild asked the export again').toBeGreaterThan(0);
      for (const [, now] of after) {
        expect(now, 'the wall clock, read live').toBe(BigInt(QF3_WALL + 60_000));
      }

      // A nonzero answer: Care is disabled with its hint, and A on it sends nothing.
      answer = 60_000n;
      tap('ArrowUp', 1060); // back to Care: the rebuild reads the new answer
      expect(care().getAttribute('aria-selected'), 'precondition: back on Care').toBe('true');
      expect(care().getAttribute('aria-disabled'), 'cooling: Care is disabled').toBe('true');
      expect(care().classList.contains('is-disabled'), 'and dimmed').toBe(true);
      expect(care().textContent, 'its label, then the hint').toBe('Care Ready in 0h 1m');
      tap('Enter', 1070); // A on the cooling Care
      await flush();
      expect(callsOf('care'), 'A on a cooling Care calls no care reducer').toEqual([]);
      expect(stackNames(), 'and the Monsters frame stays on top').toEqual([
        'world',
        'menuView',
        'boxView',
      ]);
    } finally {
      wall.mockRestore();
    }
  });

  it('in an idle session the open Monsters sheet re-reads care readiness from the frame loop once a second: a cooling Care row turns enabled with no press and no batch once Date.now() passes the cooldown, care_remaining_ms is asked at most once per second (never per frame) and not at all once the Monsters frame is closed [QF3-4-WALL-CLOCK-TICK]', async () => {
    // WRONG IMPL KILLED: no tick at all (readiness read only on a button or a batch: in an idle
    // session the row stays disabled, "Ready in 0h 1m", forever after the cooldown has ended); a
    // tick that re-reads the view model on every frame (the export is asked on each frame inside
    // one second below: dozens of times a second in a browser); a tick that keeps running with the
    // Monsters frame closed (the sheet's view model built for nothing); a tick that hands the
    // export `performance.now()` instead of `Date.now()` (`now` would be a figure near 1000 here,
    // against which the stub, like a real epoch anchor, reads cooling forever); a tick that
    // re-reads readiness but repaints only on a batch (the row stays disabled); a "re-observe"
    // spelled as a synthetic button press (the cursor would move off Care, or a care be sent).
    await bootReady();
    seedWorld(1000);
    opts.store.upsertMonster({ ...RAISED_MONSTER, lastCareAtMs: QF3_ANCHOR });
    server(1010);
    /** The wall-clock reading from which the stub answers ready: 5 s after QF3_WALL. */
    const readyAt = QF3_WALL + 5_000;
    const seen: Array<readonly [unknown, unknown]> = [];
    // The stub depends on its `now` argument: one minute left before `readyAt`, ready from it, so
    // only a re-read at the moved wall clock can bring Care back.
    H.careRemaining = (last, now) => {
      seen.push([last, now]);
      return now < BigInt(readyAt) ? 60_000n : 0n;
    };
    const wall = vi.spyOn(Date, 'now').mockReturnValue(QF3_WALL);
    try {
      tap('KeyV', 1020);
      expect(stackNames(), 'precondition: V opened Monsters over the menu').toEqual([
        'world',
        'menuView',
        'boxView',
      ]);
      tap('Enter', 1030); // A on the monster: its sheet, the cursor on Summary
      tap('ArrowDown', 1040); // Care: a disabled row stays reachable
      const care = (): HTMLElement => byId('monstersSheet-root-care');
      expect(care().getAttribute('aria-selected'), 'precondition: the cursor is on Care').toBe(
        'true',
      );
      expect(care().getAttribute('aria-disabled'), 'precondition: Care is cooling').toBe('true');
      expect(care().textContent, 'precondition: its label, then the hint').toBe(
        'Care Ready in 0h 1m',
      );
      expect(seen.length, 'ANTI-VACUITY: the presses asked the export').toBeGreaterThan(0);

      // The loop runs while the cooldown still runs (as it always does in a browser): Care stays
      // disabled, whatever the loop reads at this wall clock.
      frame(1100);
      expect(care().getAttribute('aria-disabled'), 'still cooling: Care stays disabled').toBe(
        'true',
      );

      // The cooldown ends while nobody presses anything and no batch arrives: only frames run,
      // for a little over a second of frame-clock time past the last frame (at 1100).
      const idleMark = seen.length;
      wall.mockReturnValue(readyAt);
      for (const at of [1400, 1800, 2200, 2600]) frame(at);
      const idle = seen.slice(idleMark);
      expect(
        idle.length,
        'the frame loop asked care_remaining_ms again, with no press and no batch',
      ).toBeGreaterThan(0);
      for (const [last, now] of idle) {
        expect(last, 'the monster`s own anchor').toBe(QF3_ANCHOR);
        expect(typeof now, 'the clock crosses as a BigInt').toBe('bigint');
        expect(now, 'the wall clock, read live, not the performance clock').toBe(BigInt(readyAt));
      }
      expect(care().getAttribute('aria-disabled'), 'ready: Care is enabled').toBeNull();
      expect(care().classList.contains('is-disabled'), 'and no longer dimmed').toBe(false);
      expect(care().textContent, 'the bare label, the hint gone').toBe(i18nT('box.sheet.care'));
      expect(care().getAttribute('aria-selected'), 'the cursor is still on Care').toBe('true');
      expect(stackNames(), 'the stack is unchanged').toEqual(['world', 'menuView', 'boxView']);
      expect(callsOf('care'), 'the tick only repaints: no care is sent').toEqual([]);

      // From here the wall clock moves with the frame clock, as in a browser (continuous with the
      // reading above at 2600), so a tick keyed on either clock's second reads the same.
      const wallAt = (at: number): number => readyAt - 2_600 + at;
      /** Run one frame per entry at that wall clock; answer the frames that asked the export. */
      const runFrames = (ats: readonly number[]): number[] => {
        const askedAt: number[] = [];
        for (const at of ats) {
          const before = seen.length;
          wall.mockReturnValue(wallAt(at));
          frame(at);
          const asked = seen.slice(before);
          if (asked.length > 0) askedAt.push(at);
          for (const [, now] of asked) {
            expect(now, `frame ${at}: the wall clock of that frame`).toBe(BigInt(wallAt(at)));
          }
        }
        return askedAt;
      };

      // Anti-flood: more frames inside the same second ask nothing...
      expect(runFrames([2700, 2800, 2900]), 'no re-read within the same second').toEqual([]);
      // ...and over the next second the export is asked again, on exactly one frame.
      expect(
        runFrames([3000, 3200, 3400, 3600, 3700]),
        'one re-read in the next second, not one per frame',
      ).toHaveLength(1);
      expect(care().getAttribute('aria-disabled'), 'still ready after that tick').toBeNull();

      // Closed: with the Monsters frame gone, two more seconds of frames ask nothing.
      wall.mockReturnValue(wallAt(3750));
      tap('Escape', 3750); // Start: back to the bare world
      expect(stackNames(), 'precondition: the Monsters frame is closed').toEqual(['world']);
      const closedFrames = Array.from({ length: 11 }, (_, i) => 3800 + i * 200);
      expect(runFrames(closedFrames), 'no tick while the Monsters frame is closed').toEqual([]);
    } finally {
      wall.mockRestore();
    }
  });

  it('in an idle session a Monsters sheet left where it opens (the cursor on Summary, the cooling Care row right under it) turns its Care row enabled with no press and no batch once Date.now() passes the cooldown, and the cursor stays on Summary [QF3-4-IDLE-FLIP-ON-SUMMARY]', async () => {
    // WRONG IMPL KILLED: a painted signature that carries the Care readiness only while the cursor
    // is ON Care (`shownOf` keyed on `phase.kind === 'sheet' && phase.action === 'care'`): the
    // tick re-reads readiness, the screen answers the SAME state, the host never repaints, and the
    // row in plain view under the Summary cursor stays "Care Ready in 0h 1m", disabled, after the
    // cooldown has ended (only a press that walks onto Care would bring it back); a tick that
    // repaints by moving the cursor (the Summary cursor is asserted after the flip).
    await bootReady();
    seedWorld(1000);
    opts.store.upsertMonster({ ...RAISED_MONSTER, lastCareAtMs: QF3_ANCHOR });
    server(1010);
    /** The wall-clock reading from which the stub answers ready: 5 s after QF3_WALL. */
    const readyAt = QF3_WALL + 5_000;
    const seen: Array<readonly [unknown, unknown]> = [];
    // One minute left before `readyAt`, ready from it: only a re-read at the moved wall clock can
    // bring Care back.
    H.careRemaining = (last, now) => {
      seen.push([last, now]);
      return now < BigInt(readyAt) ? 60_000n : 0n;
    };
    const wall = vi.spyOn(Date, 'now').mockReturnValue(QF3_WALL);
    try {
      tap('KeyV', 1020);
      expect(stackNames(), 'precondition: V opened Monsters over the menu').toEqual([
        'world',
        'menuView',
        'boxView',
      ]);
      tap('Enter', 1030); // A on the monster: its sheet, the cursor on Summary, and left there
      const summary = (): HTMLElement => byId('monstersSheet-root-summary');
      const care = (): HTMLElement => byId('monstersSheet-root-care');
      expect(summary().getAttribute('aria-selected'), 'precondition: on Summary').toBe('true');
      expect(care().getAttribute('aria-selected'), 'precondition: not on Care').not.toBe('true');
      expect(care().getAttribute('aria-disabled'), 'precondition: Care is cooling').toBe('true');
      expect(care().textContent, 'precondition: its label, then the hint').toBe(
        'Care Ready in 0h 1m',
      );

      // A frame while the cooldown still runs: the row stays disabled.
      frame(1100);
      expect(care().getAttribute('aria-disabled'), 'still cooling: Care stays disabled').toBe(
        'true',
      );

      // The cooldown ends while nobody presses anything and no batch arrives: only frames run,
      // for a little over a second of frame-clock time past the last frame (at 1100).
      const idleMark = seen.length;
      wall.mockReturnValue(readyAt);
      for (const at of [1400, 1800, 2200, 2600]) frame(at);
      const idle = seen.slice(idleMark);
      expect(
        idle.length,
        'ANTI-VACUITY: the frame loop asked care_remaining_ms again, with no press and no batch',
      ).toBeGreaterThan(0);
      for (const [last, now] of idle) {
        expect(last, 'the monster`s own anchor').toBe(QF3_ANCHOR);
        expect(now, 'the wall clock, read live').toBe(BigInt(readyAt));
      }
      expect(care().getAttribute('aria-disabled'), 'ready: the Care row is enabled').toBeNull();
      expect(care().classList.contains('is-disabled'), 'and no longer dimmed').toBe(false);
      expect(care().textContent, 'the bare label, the hint gone').toBe(i18nT('box.sheet.care'));
      expect(summary().getAttribute('aria-selected'), 'still on Summary').toBe('true');
      expect(care().getAttribute('aria-selected'), 'and not on Care').not.toBe('true');
      expect(stackNames(), 'the stack is unchanged').toEqual(['world', 'menuView', 'boxView']);
      expect(callsOf('care'), 'the tick only repaints: no care is sent').toEqual([]);
    } finally {
      wall.mockRestore();
    }
  });

  it('the 1 Hz care tick re-observes nothing while the Monsters frame is closed, even with another observing frame open: three seconds of idle frames over the Journal never rebuild its view model, and once Monsters is opened the same idle frames ask care_remaining_ms [QF3-4-TICK-ONLY-WITH-MONSTERS-FRAME]', async () => {
    // WRONG IMPL KILLED: the tick's Monsters-frame guard deleted (the
    // `&& upperIds().includes('boxView')` clause gone: every open frame's view model is rebuilt
    // once a second for the life of the page, though only the Monsters sheet moves with the wall
    // clock); the guard widened to "any frame is open" (`contextStack.length > 1`: the Journal
    // over the menu is enough to tick it); and, as the control, a guard that never lets the tick
    // run (the Monsters half below).
    await bootReady();
    seedWorld(1000);
    opts.store.upsertMonster({ ...RAISED_MONSTER, lastCareAtMs: QF3_ANCHOR });
    server(1010);
    const seen: Array<readonly [unknown, unknown]> = [];
    H.careRemaining = (last, now) => {
      seen.push([last, now]);
      return 0n;
    };
    // The Journal's view model is built from `ownQuests`: each rebuild reads it.
    const questReads = vi.spyOn(opts.store, 'ownQuests');

    tap('KeyJ', 1020);
    expect(stackNames(), 'precondition: J opened the Journal over the menu').toEqual([
      'world',
      'menuView',
      'questLogView',
    ]);
    const beforeBatch = questReads.mock.calls.length;
    server(1030);
    expect(
      questReads.mock.calls.length,
      'ANTI-VACUITY: a batch rebuilds the Journal`s view model (the counter sees its reads)',
    ).toBeGreaterThan(beforeBatch);

    // Idle over the Journal: about three seconds of frames, no press and no batch.
    const idleMark = questReads.mock.calls.length;
    for (let i = 0; i < 12; i += 1) frame(1100 + i * 250);
    expect(
      questReads.mock.calls.length - idleMark,
      'no tick re-observed the Journal: no frame rebuilt its view model',
    ).toBe(0);
    expect(stackNames(), 'precondition: the Journal stayed open').toEqual([
      'world',
      'menuView',
      'questLogView',
    ]);

    // Control: the same idle frames with the Monsters frame open DO re-read care readiness.
    tap('Escape', 4000); // Start: back to the bare world
    expect(stackNames(), 'precondition: the Journal is closed').toEqual(['world']);
    tap('KeyV', 4010);
    expect(stackNames(), 'precondition: V opened Monsters over the menu').toEqual([
      'world',
      'menuView',
      'boxView',
    ]);
    const openMark = seen.length;
    for (let i = 0; i < 12; i += 1) frame(4100 + i * 250);
    const ticked = seen.slice(openMark);
    expect(
      ticked.length,
      'control: with the Monsters frame open, the idle tick asks care_remaining_ms',
    ).toBeGreaterThan(0);
    for (const [last] of ticked) expect(last, 'the monster`s own anchor').toBe(QF3_ANCHOR);
  });
});

// ==========================================================================================
// qf-9: the Monsters Summary shows the full stats (QF9.1) and a care in flight blocks a second one
// for the same monster (QF9.3)
// ==========================================================================================
//
// QF9.1: the raising cards used to show attack, defense, speed, spAttack, spDefense and trust; they
// are deleted (QF9.2), so the Monsters Summary pane carries them, from `my_monster_pub` through the
// store: `#monsters-summary-stats` reads `box.summary.stats` for the summary monster and follows a
// store batch that changes the monster.
//
// QF9.3: the raising card's in-flight lock was the only thing that stopped a double care; the
// Monsters sheet path has none, so shell/commands.ts holds one care guard PER MONSTER: while a care for M is
// pending another care command for M sends no reducer call, a different monster's care still sends,
// the guard releases when the care settles (resolved or rejected) and is cleared by a reconnect (the
// SDK never settles a reducer promise after a link drop).

/** U+00B7 MIDDLE DOT and U+00C9 E acute, by code point (the expected bytes hold no pasted glyph). */
const Q9_DOT = String.fromCharCode(0x00b7);
const Q9_E_ACUTE = String.fromCharCode(0x00c9);

/** RAISED_MONSTER with five DISTINCT stats and a non-default trust tier. */
const Q9_STATS_MONSTER: StoreMonsterPub = {
  ...RAISED_MONSTER,
  statAttack: 31,
  statDefense: 42,
  statSpeed: 53,
  statSpAttack: 64,
  statSpDefense: 75,
  trustTier: 'Devoted',
};

/** The English Summary stats line for a monster row, typed here (never read off the catalog). */
const q9En = (m: StoreMonsterPub): string =>
  `Trust ${m.trustTier} ${Q9_DOT} ATK ${m.statAttack} ${Q9_DOT} DEF ${m.statDefense} ` +
  `${Q9_DOT} SPD ${m.statSpeed} ${Q9_DOT} SP.ATK ${m.statSpAttack} ${Q9_DOT} SP.DEF ${m.statSpDefense}`;

/** The French line for the same row. */
const q9Fr = (m: StoreMonsterPub): string =>
  `Confiance ${m.trustTier} ${Q9_DOT} ATQ ${m.statAttack} ${Q9_DOT} D${Q9_E_ACUTE}F ${m.statDefense} ` +
  `${Q9_DOT} VIT ${m.statSpeed} ${Q9_DOT} ATQ SP${Q9_E_ACUTE} ${m.statSpAttack} ` +
  `${Q9_DOT} D${Q9_E_ACUTE}F SP${Q9_E_ACUTE} ${m.statSpDefense}`;

/** The Summary pane's stats line; the element exists once the Monsters view is built. */
const q9Line = (): HTMLElement => byId('monsters-summary-stats');

describe('main.ts Monsters Summary stats and the care in-flight guard (runtime, qf-9)', {
  sequential: true,
}, () => {
  afterEach(() => {
    for (const r of recorded) r.target.removeEventListener(r.type, r.handler, r.options);
    recorded = [];
    while (restorers.length > 0) restorers.pop()?.();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    raf.cb = null;
    window.history.replaceState(null, '', '/');
    document.body.replaceChildren();
  });

  /** Boot, seed `monsters` (party order) and open Monsters (V), the first monster's sheet (A) and
   *  its Summary pane (A on the Summary row). Returns nothing: the pane is up. */
  async function bootAtSummary(
    monsters: readonly StoreMonsterPub[],
    url?: string,
    downs = 0,
  ): Promise<void> {
    await bootReady(url);
    seedWorld(1000);
    for (const m of monsters) opts.store.upsertMonster(m);
    server(1010);
    tap('KeyV', 1020);
    expect(stackNames(), 'precondition: V opened Monsters over the menu').toEqual([
      'world',
      'menuView',
      'boxView',
    ]);
    let t = 1030;
    // uif-6 (named intentional change, UIF6.8): the Party is a 2-column grid over the six slots, so
    // a later monster (slots 0 and 1 are on one row) is reached with ArrowRight, not ArrowDown.
    for (let i = 0; i < downs; i += 1) {
      tap('ArrowRight', t); // step to a later monster
      t += 20;
    }
    tap('Enter', t); // A on the monster: its sheet, the cursor on Summary
    expect(
      byId('monstersSheet-root-summary').getAttribute('aria-selected'),
      'precondition: the sheet cursor is on Summary',
    ).toBe('true');
    tap('Enter', t + 20); // A on Summary: the pane
  }

  it('QF9-1-BOOT-SUMMARY-STATS: the Summary pane of a monster in the store shows the catalogued line with its attack, defense, speed, spAttack, spDefense and trust; the line is empty until the pane opens, and a store batch that changes the monster updates the open pane with no new press', async () => {
    // WRONG IMPL KILLED: today's frame (no stats line at all: the stats left the raising screen with
    // QF9.2 and live nowhere); a line fed from the wrong field (every stat differs); a main.ts that
    // never passes the stats to the Monsters view (the pane would be empty or hidden); a stats map
    // read once at open (the batch below raises a stat and the trust tier: a stale pane); a map
    // built from a hand-copied constant instead of the store row; a line on screen before the
    // pane opens.
    await bootReady();
    seedWorld(1000);
    opts.store.upsertMonster(Q9_STATS_MONSTER);
    server(1010);
    tap('KeyV', 1020);
    tap('Enter', 1030); // A on the monster: its sheet, the cursor on Summary
    expect(
      byId('monstersSheet-root-summary').getAttribute('aria-selected'),
      'precondition: the sheet cursor is on Summary',
    ).toBe('true');
    expect(q9Line().textContent, 'before the pane opens the line is empty').toBe('');
    expect(isShown(q9Line()), 'and hidden').toBe(false);

    tap('Enter', 1040); // A on Summary: the pane
    expect(boxFrameRoot().contains(q9Line()), 'the line is inside the Monsters frame').toBe(true);
    expect(q9Line().textContent, 'the six values of the stored monster').toBe(
      q9En(Q9_STATS_MONSTER),
    );
    expect(q9Line().textContent, 'literal check of the bytes').toBe(
      `Trust Devoted ${Q9_DOT} ATK 31 ${Q9_DOT} DEF 42 ${Q9_DOT} SPD 53 ${Q9_DOT} SP.ATK 64 ${Q9_DOT} SP.DEF 75`,
    );
    expect(isShown(q9Line()), 'and it is showing').toBe(true);

    // A batch changes the monster's stats and trust tier: the open pane follows, with no press.
    const raised: StoreMonsterPub = {
      ...Q9_STATS_MONSTER,
      statAttack: 32,
      statSpeed: 99,
      trustTier: 'Friendly',
    };
    opts.store.upsertMonster(raised);
    server(1100);
    expect(q9Line().textContent, 'the batch`s numbers show with no press').toBe(q9En(raised));
    expect(q9Line().textContent ?? '', 'the old attack is gone').not.toContain('ATK 31 ');
    expect(isShown(q9Line()), 'still showing').toBe(true);
  });

  it('QF9-1-BOOT-SUMMARY-STATS-STORAGE: a boxed (Storage) monster`s Summary shows its stats too: the stats map covers every own monster, not only the party', async () => {
    // WRONG IMPL KILLED: a stats map built from the party list alone (main.ts passing
    // `buildMonsterStats` only the party slots, or filtering `partySlot < partySize`): a monster
    // in Storage would open a Summary whose stats line is empty and hidden, while its name and HP
    // line show. The monster here is boxed (slot 255) and reached through the Storage tab (RB).
    const boxed: StoreMonsterPub = { ...Q9_STATS_MONSTER, partySlot: 255 };
    await bootReady();
    seedWorld(1000);
    opts.store.upsertMonster(boxed);
    server(1010);
    tap('KeyV', 1020);
    tap('PageDown', 1025); // RB: the Storage tab
    tap('Enter', 1030); // A on the boxed monster: its sheet, the cursor on Summary
    tap('Enter', 1040); // A on Summary: the pane
    expect(q9Line().textContent, 'the boxed monster`s own row').toBe(q9En(boxed));
    expect(isShown(q9Line()), 'and it is showing').toBe(true);
  });

  it('QF9-1-BOOT-SUMMARY-STATS-PER-MONSTER: with two own monsters the Summary of the SECOND shows the second`s own row, not the first`s', async () => {
    // WRONG IMPL KILLED: a stats map keyed by the party slot or the list index instead of the
    // monster id (the second pane would show the first monster's numbers); a map holding only the
    // first row; a pane reading the cursor monster's row instead of the summary monster's.
    const second: StoreMonsterPub = {
      ...RAISED_MONSTER,
      monsterId: 32n,
      nickname: 'm32',
      partySlot: 1,
      statAttack: 7,
      statDefense: 8,
      statSpeed: 9,
      statSpAttack: 10,
      statSpDefense: 11,
      trustTier: 'Wary',
    };
    await bootAtSummary([Q9_STATS_MONSTER, second], undefined, 1);
    expect(
      boxFrameRoot().textContent ?? '',
      'precondition: the pane is the second monster`s (its nickname is up)',
    ).toContain('m32');
    expect(q9Line().textContent, 'the second monster`s own row').toBe(q9En(second));
    expect(q9Line().textContent ?? '', 'not the first`s').not.toContain('ATK 31');
  });

  it('QF9-1-BOOT-SUMMARY-STATS-FR: under ?locale=fr the Summary line is the French catalog text with the same six values', async () => {
    // WRONG IMPL KILLED: a line assembled from English literals in main.ts or boxView (a French boot
    // would read "Trust ... ATK"); a line resolved at build time and cached across the locale; a
    // French line that lost its accents.
    await bootAtSummary([Q9_STATS_MONSTER], '/?locale=fr');
    expect(q9Line().textContent, 'the French bytes').toBe(q9Fr(Q9_STATS_MONSTER));
    expect(q9Line().textContent ?? '', 'no English label').not.toContain('Trust');
    expect(isShown(q9Line())).toBe(true);
  });

  it('QF9-3-BOOT-CARE-IN-FLIGHT-GUARD: while a care for a monster is pending a second A on Care sends no care reducer call, however long it stays pending; after the care settles RESOLVED the next A sends, and after one settles REJECTED the one after that sends too', async () => {
    // WRONG IMPL KILLED: no guard on the Monsters sheet path (the raising card`s in-flight lock was
    // the only one: a second A sends a second care while the first is pending, the contradictory
    // "Cared!" then "care cooldown not yet elapsed" flash and, for train-like reducers, a double
    // spend); a guard released at once (a `void` dispatch: the macrotask flush below shows it); a
    // guard released only on resolve (the rejected phase then stays blocked forever) or only on
    // reject; a guard never released.
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await bootAtSheetCare();
    let current = deferred();
    H.answer.care = () => current.promise;

    tap('Enter', 1050); // A on Care: sent, pending
    expect(callsOf('care'), 'the first care was sent').toHaveLength(1);
    tap('Enter', 1060); // A again while pending
    expect(callsOf('care'), 'a second A while pending sends nothing').toHaveLength(1);
    await flush();
    tap('Enter', 1070); // and again after a macrotask: still pending
    expect(callsOf('care'), 'nor does a later A while it is still pending').toHaveLength(1);

    current.resolve();
    await flush();
    current = deferred();
    tap('Enter', 1080); // A after the resolve
    expect(callsOf('care'), 'after the settle the next A sends').toHaveLength(2);
    tap('Enter', 1090);
    expect(callsOf('care'), 'and that one holds the guard again').toHaveLength(2);

    // A REJECTED care releases the guard too.
    let rejectIt: () => void = () => undefined;
    const rejecting = new Promise<void>((_resolve, reject) => {
      rejectIt = () => reject(senderError('care cooldown not yet elapsed'));
    });
    current.resolve();
    await flush();
    H.answer.care = () => rejecting;
    tap('Enter', 1100);
    expect(callsOf('care'), 'the third care was sent').toHaveLength(3);
    tap('Enter', 1110);
    expect(callsOf('care'), 'the guard holds while it is pending').toHaveLength(3);
    rejectIt();
    await flush();
    H.answer.care = undefined;
    tap('Enter', 1120);
    expect(callsOf('care'), 'after a REJECTED settle the guard is released').toHaveLength(4);
    for (const call of callsOf('care')) {
      expect(call.args, 'every call carried the monster`s id').toEqual({ monsterId: 31n });
    }
  });

  it('QF9-3-BOOT-CARE-GUARD-PER-MONSTER: a care pending for one monster does not stop a care for another, but still blocks a second care for itself, and settling frees each monster independently', async () => {
    // WRONG IMPL KILLED: a view-wide guard (one boolean or one slot for the whole screen: monster
    // 32`s care would be swallowed while 31`s is pending, the shape the raising card`s C6 bug had);
    // a guard keyed on something other than the monster id (the cursor, the party slot); a release
    // of one monster that frees the other (the final phase settles only 31`s).
    await bootReady();
    seedWorld(1000);
    opts.store.upsertMonster(RAISED_MONSTER); // 31n, party slot 0
    opts.store.upsertMonster({ ...RAISED_MONSTER, monsterId: 32n, nickname: 'm32', partySlot: 1 });
    server(1010);
    const first = deferred();
    const second = deferred();
    H.answer.care = (args) =>
      (args as { monsterId: bigint }).monsterId === 31n ? first.promise : second.promise;

    tap('KeyV', 1020);
    tap('Enter', 1030); // monster 31's sheet
    tap('ArrowDown', 1040); // Care
    tap('Enter', 1050); // care 31: pending
    expect(callsOf('care'), 'care for 31 sent').toEqual([
      { name: 'care', args: { monsterId: 31n } },
    ]);

    tap('Backspace', 1060); // out of the sheet
    // uif-6 (named intentional change, UIF6.8): the Party is a 2-column grid over the six slots, so
    // the monster in slot 1 is one ArrowRight from slot 0 (was one ArrowDown in the list).
    tap('ArrowRight', 1070); // the second monster
    tap('Enter', 1080); // its sheet, the cursor on Summary
    tap('ArrowDown', 1090); // Care
    expect(
      byId('monstersSheet-root-care').getAttribute('aria-selected'),
      'precondition: the sheet cursor is on Care',
    ).toBe('true');
    tap('Enter', 1100); // care 32 while 31's is pending
    expect(
      callsOf('care').map((c) => c.args),
      'a different monster`s care still sends',
    ).toEqual([{ monsterId: 31n }, { monsterId: 32n }]);

    // Back to 31: its second care is blocked while its first is pending.
    tap('Backspace', 1110);
    tap('ArrowLeft', 1120); // uif-6 (named intentional change): slot 0 is Left of slot 1 (Up wraps)
    tap('Enter', 1130);
    tap('ArrowDown', 1140);
    tap('Enter', 1150);
    expect(callsOf('care'), 'a second care for 31 is blocked').toHaveLength(2);

    // Settling 31's alone frees 31, not 32.
    first.resolve();
    await flush();
    H.answer.care = undefined;
    tap('Enter', 1160);
    expect(
      callsOf('care').map((c) => c.args),
      'after 31`s settle a care for 31 sends',
    ).toEqual([{ monsterId: 31n }, { monsterId: 32n }, { monsterId: 31n }]);
    await flush();
    second.resolve();
    await flush();
  });

  it('QF9-3-BOOT-CARE-GUARD-SURVIVES-BATCH: a store batch while a care is pending keeps the monster blocked: a second A after the batch still sends nothing', async () => {
    // WRONG IMPL KILLED: a guard cleared on every store batch (or by the frame repaint a batch
    // causes): the care rewrites monster_pub, so its own batch would free the monster while the
    // reducer call is still in flight and a second A would double-send.
    await bootAtSheetCare();
    const held = deferred();
    H.answer.care = () => held.promise;
    tap('Enter', 1050); // A on Care: pending
    expect(callsOf('care'), 'precondition: the care was sent').toHaveLength(1);
    opts.store.upsertMonster({ ...RAISED_MONSTER, nickname: 'renamed' });
    server(1060); // a batch changes the monster the sheet names
    tap('Enter', 1070); // A again, after the batch
    expect(callsOf('care'), 'the guard survives a batch').toHaveLength(1);
    held.resolve();
    await flush();
  });

  it('QF9-3-BOOT-CARE-GUARD-SETTLE-FREES-ONLY-ITS-MONSTER: with cares pending for 31 and 32, settling 31`s does not free 32: a second A on 32 still sends nothing', async () => {
    // WRONG IMPL KILLED: a release that clears the whole guard map (or a single shared slot) when
    // any care settles: 31`s settle would free 32 while 32`s reducer call is still in flight and
    // a second A on 32 would double-send.
    await bootReady();
    seedWorld(1000);
    opts.store.upsertMonster(RAISED_MONSTER); // 31n, party slot 0
    opts.store.upsertMonster({ ...RAISED_MONSTER, monsterId: 32n, nickname: 'm32', partySlot: 1 });
    server(1010);
    const first = deferred();
    const second = deferred();
    H.answer.care = (args) =>
      (args as { monsterId: bigint }).monsterId === 31n ? first.promise : second.promise;
    tap('KeyV', 1020);
    tap('Enter', 1030); // monster 31's sheet
    tap('ArrowDown', 1040); // Care
    tap('Enter', 1050); // care 31 pending
    tap('Backspace', 1060); // out of the sheet
    // uif-6 (named intentional change, UIF6.8): the Party is a 2-column grid over the six slots, so
    // the monster in slot 1 is one ArrowRight from slot 0 (was one ArrowDown in the list).
    tap('ArrowRight', 1070); // the second monster
    tap('Enter', 1080); // its sheet
    tap('ArrowDown', 1090); // Care
    tap('Enter', 1100); // care 32 pending
    expect(callsOf('care'), 'precondition: both cares were sent').toHaveLength(2);
    first.resolve();
    await flush();
    tap('Enter', 1110); // a second A on 32 while 32 is still pending
    expect(callsOf('care'), '32 must still be blocked').toHaveLength(2);
    second.resolve();
    await flush();
  });

  it('QF9-3-BOOT-CARE-GUARD-BIGINT-IDS: monster ids that differ only past 2^53 guard independently: a care pending for one does not block the other', async () => {
    // WRONG IMPL KILLED: a guard keyed through Number(monsterId) (or a decimal-lossy key): ids
    // 2^53 and 2^53 + 1 are the SAME Number, so the second monster`s care would be swallowed as a
    // duplicate of the first`s.
    await bootReady();
    seedWorld(1000);
    opts.store.upsertMonster({ ...RAISED_MONSTER, monsterId: 9007199254740992n });
    opts.store.upsertMonster({
      ...RAISED_MONSTER,
      monsterId: 9007199254740993n,
      nickname: 'm32',
      partySlot: 1,
    });
    server(1010);
    const first = deferred();
    const second = deferred();
    H.answer.care = (args) =>
      (args as { monsterId: bigint }).monsterId === 9007199254740992n
        ? first.promise
        : second.promise;
    tap('KeyV', 1020);
    tap('Enter', 1030); // the first monster's sheet
    tap('ArrowDown', 1040); // Care
    tap('Enter', 1050); // care for 2^53 pending
    tap('Backspace', 1060); // out of the sheet
    // uif-6 (named intentional change, UIF6.8): the Party is a 2-column grid over the six slots, so
    // the monster in slot 1 is one ArrowRight from slot 0 (was one ArrowDown in the list).
    tap('ArrowRight', 1070); // the second monster
    tap('Enter', 1080); // its sheet
    tap('ArrowDown', 1090); // Care
    tap('Enter', 1100); // care for 2^53 + 1 while the first is pending
    expect(
      callsOf('care').map((c) => c.args),
      'both ids reached the reducer',
    ).toEqual([{ monsterId: 9007199254740992n }, { monsterId: 9007199254740993n }]);
    first.resolve();
    second.resolve();
    await flush();
  });

  it('QF9-3-BOOT-CARE-GUARD-STALE-SETTLE: a care from before a reconnect that settles late does not free the newer care`s slot: a second A while the newer care is pending still sends nothing', async () => {
    // WRONG IMPL KILLED: a release keyed on the monster id alone (`delete(id)` in `.finally`
    // without comparing the token it stored): the OLD care`s late settle would delete the NEWER
    // care`s entry and free the monster while the newer reducer call is in flight.
    await bootAtSheetCare();
    const old = deferred();
    H.answer.care = () => old.promise;
    tap('Enter', 1050); // A on Care: pending (the old care)
    expect(callsOf('care'), 'precondition: the old care was sent').toHaveLength(1);
    opts.store.reset(); // the drop edge
    opts.onReconnect(H.identity);
    opts.onHydrated();
    opts.store.upsertMonster(RAISED_MONSTER);
    server(1100);
    const newer = deferred();
    H.answer.care = () => newer.promise;
    let t = 1110;
    for (let i = 0; i < 4 && stackNames().length > 1; i += 1) {
      tap('Escape', t);
      t += 10;
    }
    tap('KeyV', t);
    tap('Enter', t + 10);
    tap('ArrowDown', t + 20);
    tap('Enter', t + 30); // the newer care: pending
    expect(callsOf('care'), 'precondition: the newer care was sent').toHaveLength(2);
    old.resolve(); // the OLD care settles late
    await flush();
    tap('Enter', t + 40); // a second A while the newer care is pending
    expect(callsOf('care'), 'the newer care slot survives the old settle').toHaveLength(2);
    newer.resolve();
    await flush();
  });

  it('QF9-3-BOOT-CARE-GUARD-CLEARED-ON-RECONNECT: a care that never settles (the link dropped) does not block the monster for the rest of the session: after a reconnect the next care for it sends', async () => {
    // WRONG IMPL KILLED: a guard released only by the care`s own settle (the SDK never settles a
    // reducer promise after a link drop, so the monster could never be cared for again until a
    // page reload); a guard cleared on every batch (the pending case above would send twice); a
    // reconnect that clears the screens but not the guard.
    await bootAtSheetCare();
    H.answer.care = () => new Promise<void>(() => undefined); // never settles
    tap('Enter', 1050); // A on Care: sent, pending forever
    expect(callsOf('care'), 'precondition: the care was sent').toHaveLength(1);
    tap('Enter', 1060);
    expect(callsOf('care'), 'precondition: the guard holds before the drop').toHaveLength(1);

    // The link drops and comes back; the store is re-delivered.
    opts.store.reset(); // the drop edge
    opts.onReconnect(H.identity);
    opts.onHydrated();
    opts.store.upsertMonster(RAISED_MONSTER);
    server(1100);
    H.answer.care = undefined;
    let t = 1110;
    for (let i = 0; i < 4 && stackNames().length > 1; i += 1) {
      tap('Escape', t); // Start pops whatever frames are left to the world
      t += 10;
    }
    expect(stackNames(), 'precondition: back at the bare world').toEqual(['world']);
    tap('KeyV', t);
    tap('Enter', t + 10); // A on the monster: its sheet
    tap('ArrowDown', t + 20); // Care
    expect(
      byId('monstersSheet-root-care').getAttribute('aria-selected'),
      'precondition: the sheet cursor is on Care',
    ).toBe('true');
    tap('Enter', t + 30); // A on Care after the reconnect
    expect(
      callsOf('care'),
      'the care after the reconnect sends: the guard was cleared',
    ).toHaveLength(2);
  });
});
