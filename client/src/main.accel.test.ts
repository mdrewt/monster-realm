// @vitest-environment happy-dom
/**
 * main.accel.test.ts: the booted accelerators (ctl-11a, CTL11A.1 to CTL11A.3).
 *
 * The pure pieces (`ACCEL_PATHS`, `accelDecision`, `acceleratorsDenied`, `accelForCode`) are proven
 * in their own suites. This file proves the SHELL: that a freshly imported main.ts decides each
 * accelerator keydown through them, pops to the base, opens the main menu and picks the path's menu
 * keys one by one (so the menu sits beneath the leaf's frame with its cursor on the leaf), acts as
 * Start on an accelerator's own screen, denies the keys over a dialogue, a typing field and the
 * session gate, and hands Q and E to the tabbed screens as LB and RB. Every case dispatches real,
 * bubbling KeyboardEvents at the real window listeners and reads only what a player or a server can
 * see: the shown roots, `defaultPrevented`, the menu view's own paint (its nav container's
 * `aria-activedescendant`, its title and breadcrumb, its feedback line), the tab strips, the intents
 * and reducer calls the stubbed connection recorded, and the read-only `__game()` hook (`stack`,
 * `navActive`).
 *
 * Two cases at the end close residuals the slice carries with it: Select opens and closes Help over
 * a bare battle (R-ctl-8j-SELECTINERT), and Monsters picked in the menu opens on Party
 * (R-ctl-8b-CTL8B.4).
 *
 * The menu's cursor is read off what the menu view paints: the id `menu-root-<key>` (Social
 * included: uif-15b made it a root leaf, so there is no Social sub-list and no `menuSocial` frame
 * id; Profile too since uif-16b: N and C open the one Profile frame, the cursor on
 * `menu-root-profile`; Controls too since uif-15c: Options is gone, Y puts the cursor on
 * `menu-root-controls`), under the one root title and no crumb.
 *
 * Harness: main.controls.test.ts's pattern, copied (vi.resetModules + a fresh import per test,
 * recorded window / document listeners detached in afterEach, one controllable clock, a controllable
 * rAF, a stubbed wasm pkg and SDK connection, the real client/index.html shell mounted first), with
 * ONE delta: the connection's `sessionState()` reads `H.session`, so a case can raise the session
 * gate. The adapter table is the real one. Every press is a keydown and its keyup 5 ms later: the
 * keyboard source reads a second non-repeat keydown of a code it holds as a lost keyup.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  clock,
  frame,
  mountIndexHtmlShell,
  raf,
  stubRaf,
  telemetryMock,
  wasmPkgWalkingMock,
  worldRendererMock,
} from '../test-util/mainBootHarness';
import type { WasmMoveInput } from './convert/convert';
import { DEFAULT_BINDINGS } from './input/bindings';
import type { Connection, ConnectionOptions } from './net/connection';
import type {
  StoreBattle,
  StoreBattleMonster,
  StoreMonsterPub,
  StoreTacticalBattle,
} from './net/store';
import { t as i18nT, tf as i18nTf } from './ui/i18n/resolver';

const H = vi.hoisted(() => ({
  identity: 'ab'.repeat(32),
  connectOpts: null as ConnectionOptions | null,
  /** Every enqueueMove the client issued. */
  sends: [] as unknown[],
  /** Every other reducer call, oldest first, with the exact argument object it received. */
  calls: [] as Array<{ name: string; args: unknown }>,
  /** What the stubbed connection's `sessionState()` answers: `hidden` is the ordinary case, any
   *  other value is the session terminal (it blocks every input path). Reset by every boot. */
  session: 'hidden' as string,
}));

// wasm pkg: every name main.ts imports. apply_move is a real one-tile step on an open grid;
// the interaction rule answers no candidates (nothing here is faced).
// bt-17 (named fixture change, BT17.1): the 1v1 view is purged, so a battle the player can SEE is a
// tactical one (`putBattle` seeds its tactical row; the deploy / results panel is the shown owner).
// The deploy slot count is read through the lazily bound tactics rules port, which refuses a pkg
// missing any of its exports: main.dispatch.test.ts's minimal shapes (three spawn cells, three deploy
// slots from `tactics_deploy_slots`, an auto-pass forfeit of 4).
vi.mock('../../client-wasm/pkg/client_wasm.js', () => ({
  ...wasmPkgWalkingMock({ interact: () => [] }),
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
// name and arguments and resolves at once; sessionState() reads H.session.
vi.mock('./net/connection', () => {
  const reducers = new Proxy(
    {},
    {
      get: (_t, name) => {
        if (name === 'enqueueMove') {
          return (args: unknown) =>
            new Promise<void>(() => {
              H.sends.push(args);
            });
        }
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
    live: () => live,
    identity: () => H.identity,
    linkFrozen: () => false,
    worldScope: () => ({ own: null, zones: [], settled: false }),
    continueAnonymously: () => undefined,
    sessionState: () => H.session,
    startSignIn: () => undefined,
    reconnectNow: () => undefined,
  } as unknown as Connection;
  return {
    connect: (opts: ConnectionOptions): Connection => {
      H.connectOpts = opts;
      return stub;
    },
  };
});

vi.mock('./observability/telemetry', async (importOriginal) =>
  telemetryMock(await importOriginal<typeof import('./observability/telemetry')>()),
);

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
/** The clock of the next `press`: every press moves it on by 100 ms. */
let pressAt = 2000;

async function boot(): Promise<void> {
  H.connectOpts = null;
  H.sends = [];
  H.calls = [];
  H.session = 'hidden';
  pressAt = 2000;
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

async function bootReady(): Promise<void> {
  await boot();
  opts.onReady(H.identity);
}

const EID = 7n;
const NPC_ENTITY = 11n;
const WILD_IDENTITY = '0'.repeat(64);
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

/** A battle row arrives (Ongoing by default), in one batch at clock `t`.
 *  bt-17 (named fixture change, BT17.1): an anchor with NO tactical row shows no battle view after
 *  the purge (the stack still holds the battle base), and the callers assert the battle ON SCREEN
 *  (`battleShown()`); so the battle arrives as the server now delivers it — the anchor, the own party
 *  monster and its tactical row: `Deploying` while Ongoing (the deploy panel is the shown owner),
 *  `Finished` once terminal (the results panel owns the outcome frame). */
function putBattle(battleId: bigint, t: number, outcome = 'Ongoing'): void {
  const row = battleRow(battleId, outcome);
  for (const [slot, id] of row.partyMonsterIds.entries())
    opts.store.upsertMonster(monster(id, slot));
  opts.store.upsertBattle(row);
  const tactical: StoreTacticalBattle = {
    battleId,
    kind: 'Wild',
    format: 1,
    mapId: 13,
    contentVersion: 1,
    phase: outcome === 'Ongoing' ? 'Deploying' : 'Finished',
    round: outcome === 'Ongoing' ? 0 : 1,
    initiative: [],
    turnIdx: 0,
    turnState: { kind: 'NotActive' },
    tiePrioritySide: 'A',
    pendingPadMs: 0,
    attackDamageDealtA: 0,
    attackDamageDealtB: 0,
  };
  opts.store.reconcileTacticalBattlesFromView([tactical]);
  server(t);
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

/** One own monster: in the party slot `partySlot`, or boxed with the sentinel 255. */
function monster(monsterId: bigint, partySlot: number): StoreMonsterPub {
  return {
    monsterId,
    ownerIdentity: H.identity,
    speciesId: 1,
    nickname: `m${monsterId}`,
    level: 5,
    xp: 0,
    currentHp: 10,
    statHp: 10,
    statAttack: 5,
    statDefense: 5,
    statSpeed: 5,
    statSpAttack: 5,
    statSpDefense: 5,
    partySlot,
    tier: 0,
    essence: { Fire: 0, Water: 0, Plant: 0, Electric: 0, Earth: 0, Wind: 0, Light: 0, Dark: 0 },
    trustTier: 'Neutral',
    qualityTimeTier: 0,
    nutritionPct: 0,
    lastCareAtMs: 0n,
  };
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
function tap(code: string, t: number, target?: EventTarget): KeyboardEvent {
  const down = fire('keydown', code, t, { target });
  fire('keyup', code, t + 5, { target });
  return down;
}

/** A tap on the running press clock (100 ms after the last one). */
function press(code: string, target?: EventTarget): KeyboardEvent {
  const down = tap(code, pressAt, target);
  pressAt += 100;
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
const byId = (id: string): HTMLElement => {
  const el = document.getElementById(id);
  if (el === null) throw new Error(`#${id} is not in the document`);
  return el;
};
const shownById = (id: string): boolean => isShown(byId(id));
const shownByTestId = (testId: string): boolean => {
  const el = document.querySelector(`[data-testid="${testId}"]`);
  if (el === null) throw new Error(`[data-testid="${testId}"] is not in the document`);
  return isShown(el);
};

const menuShown = (): boolean => shownById('menu-overlay');
const questLogShown = (): boolean => shownById('quest-log-overlay');
// bt-17 (named fixture change): the battle roots are lazy (deploy, results, shell; several may exist,
// hidden), so "a battle is shown" is "some battle-title in the document is displayed" — no longer
// the first one, which threw when absent.
const battleShown = (): boolean =>
  [...document.querySelectorAll('[data-testid="battle-title"]')].some(isShown);

/** The leaf roots an accelerator can open, by name. Exactly the expected ones may be shown. */
const LEAF_ROOTS: ReadonlyArray<readonly [string, () => boolean]> = [
  ['box', () => shownByTestId('box-title')],
  ['raising', () => shownByTestId('raising-title')],
  ['questLog', questLogShown],
  ['trade', () => shownById('trade-overlay')],
  ['pvp', () => shownById('pvp-challenge-overlay')],
  ['leaderboard', () => shownById('leaderboard-overlay')],
  // uif-16b (named intentional change): the `rename` and `claim` roots are one `profile` root (the
  // one Profile frame, its three sections inside it), looked up tolerantly like Controls (the frame
  // is constructed). Was: `rename` (#rename-overlay) and `claim` (#claim-overlay) as two roots.
  [
    'profile',
    () => {
      const el = document.getElementById('profile-overlay');
      return el !== null && isShown(el);
    },
  ],
  ['help', () => shownById('help-overlay')],
  // qf-14: Controls (the Y accelerator's leaf; a root menu entry since uif-15c). Looked up tolerantly, so a shell that
  // constructs the Controls frame lazily reads as "not shown" until it is first opened.
  [
    'controls',
    () => {
      const el = document.getElementById('controls-overlay');
      return el !== null && isShown(el);
    },
  ],
];
const openRoots = (): string[] => LEAF_ROOTS.filter(([, shown]) => shown()).map(([name]) => name);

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
/** The stack as base-first names: the base kind, then each upper frame's id. */
const stackNames = (): string[] =>
  stack().map((f) => (f.kind === 'screen' || f.kind === 'prompt' ? (f.id as string) : f.kind));
const navActive = (): string | null => game().navActive;

/** What the menu view paints: its nav container's cursor, its title, crumbs and feedback line. */
const menuCursor = (): string | null => byId('menu-rows').getAttribute('aria-activedescendant');
const menuTitle = (): string =>
  document.querySelector('#menu-overlay .mr-frame-title')?.textContent ?? '';
const menuCrumbs = (): string[] =>
  Array.from(document.querySelectorAll('#menu-overlay .mr-frame-crumb')).map(
    (c) => c.textContent ?? '',
  );
const menuFeedback = (): string =>
  byId('menu-overlay').querySelector('.mr-frame-feedback')?.textContent ?? '';

// qf-14: the `options` level joined (Options > Controls was the Y accelerator's path).
// uif-15b (UIF15B.1, named intentional change): no `social` level (Social is a root leaf).
// uif-16b (UIF16B.1, named intentional change): no `profile` level (Profile is a root leaf: one
// frame, no sub-list). 3 -> 2 levels.
// uif-15c (named intentional change, UIF15C.2): no `options` level either: the menu is one flat
// root, every cursor id is `menu-root-<key>`, the title is the root title and there is no crumb.
// 2 -> 1 levels: the `Level` type, CURSOR_PREFIX and levelTitle are deleted, and a Row no longer
// carries a `level`.

/** One accelerator and where its canonical path lands (spelled out here, never read from the
 *  module under test). */
interface Row {
  readonly accel: string;
  readonly code: string;
  /** The frame id the leaf puts on the stack, above the menu. */
  readonly frame: string;
  /** The leaf root that is the one thing shown (a `LEAF_ROOTS` name). */
  readonly root: string;
  /** The menu key the cursor ends on (a root row: `menu-root-<key>`). */
  readonly key: string;
}
const ROWS: readonly Row[] = [
  { accel: 'B', code: 'KeyB', frame: 'boxView', root: 'box', key: 'monsters' },
  { accel: 'I', code: 'KeyI', frame: 'raisingView', root: 'raising', key: 'bag' },
  { accel: 'V', code: 'KeyV', frame: 'boxView', root: 'box', key: 'monsters' },
  {
    accel: 'J',
    code: 'KeyJ',
    frame: 'questLogView',
    root: 'questLog',
    key: 'journal',
  },
  // uif-15b (UIF15B.3, named intentional change): U, P and L pick the one root Social row, so the
  // menu beneath stays on its ROOT with the cursor on `social` (the tab rides in the accelerator's
  // path). The frame and the shown root are unchanged. Was: key trades / challenges / rankings on
  // the `social` level.
  { accel: 'U', code: 'KeyU', frame: 'social', root: 'trade', key: 'social' },
  { accel: 'P', code: 'KeyP', frame: 'social', root: 'pvp', key: 'social' },
  { accel: 'L', code: 'KeyL', frame: 'social', root: 'leaderboard', key: 'social' },
  // uif-16b (UIF16B.5, named intentional change): N and C both pick the one root Profile row and
  // open the one Profile frame (N on its Name section, C on Account: the UIF16B.5 cases), so the
  // menu beneath stays on its ROOT with the cursor on `profile`. Was: frame renameView / claimView,
  // root rename / claim, key name / account on the `profile` level.
  { accel: 'N', code: 'KeyN', frame: 'profileView', root: 'profile', key: 'profile' },
  { accel: 'C', code: 'KeyC', frame: 'profileView', root: 'profile', key: 'profile' },
  // qf-14 (named intentional change): Y opens Controls. 9 -> 10 accelerator rows.
  // uif-15c (named intentional change, UIF15C.2): the cursor is the ROOT `controls` row (Options
  // is gone; the path is ['controls']). Was: `level: 'options'`, cursor `menuOptions-root-controls`.
  { accel: 'Y', code: 'KeyY', frame: 'controlsView', root: 'controls', key: 'controls' },
];
const ROW = (accel: string): Row => {
  const row = ROWS.find((r) => r.accel === accel);
  if (row === undefined) throw new Error(`no row for accelerator ${accel}`);
  return row;
};

/** The accelerator's path is open: the menu beneath the leaf's frame, on the leaf's level with
 *  its cursor on the leaf, and nothing but the leaf's root shown. */
function expectLeafOpen(row: Row, label: string): void {
  expect(stackNames(), `${label}: the menu, then the leaf`).toEqual([
    'world',
    'menuView',
    row.frame,
  ]);
  expect(openRoots(), `${label}: the leaf's root alone is shown`).toEqual([row.root]);
  expect(menuShown(), `${label}: the menu is open beneath it`).toBe(true);
  expect(navActive(), `${label}: the menu cursor is on ${row.key}`).toBe(row.key);
  expect(menuCursor(), `${label}: the menu paints its cursor on the leaf`).toBe(
    `menu-root-${row.key}`,
  );
  expect(menuTitle(), `${label}: the menu is on its one level`).toBe(i18nT('menu.title'));
  expect(menuCrumbs(), `${label}: and has no crumb`).toEqual([]);
}

/** Nothing is open: the bare world, no menu, no leaf, no active menu entry. */
function expectBareWorld(label: string): void {
  expect(stackNames(), `${label}: the bare world`).toEqual(['world']);
  expect(openRoots(), `${label}: no leaf root is shown`).toEqual([]);
  expect(menuShown(), `${label}: no menu`).toBe(false);
  expect(navActive(), `${label}: a closed menu has no active entry`).toBeNull();
}

/** Every recorded reducer call of one name, in order. */
const callsOf = (name: string): Array<{ name: string; args: unknown }> =>
  H.calls.filter((c) => c.name === name);

/** Detach everything a boot added (the afterEach body, also run between two boots of one test). */
function teardown(): void {
  for (const r of recorded) r.target.removeEventListener(r.type, r.handler, r.options);
  recorded = [];
  while (restorers.length > 0) restorers.pop()?.();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  raf.cb = null;
  localStorage.removeItem('mr.controls'); // qf-14: a seeded remap must not leak into the next boot
  window.history.replaceState(null, '', '/');
  document.body.replaceChildren();
}

/** Seed `mr.controls` (before the boot imports main.ts) with the default table, `change` applied. */
function seedBindings(
  change: (raw: { buttons: Record<string, string[]>; accels: Record<string, string[]> }) => void,
): void {
  const raw = JSON.parse(
    JSON.stringify({ buttons: DEFAULT_BINDINGS.buttons, accels: DEFAULT_BINDINGS.accels }),
  ) as { buttons: Record<string, string[]>; accels: Record<string, string[]> };
  change(raw);
  localStorage.setItem('mr.controls', JSON.stringify({ v: 1, ...raw }));
}

describe('main.ts accelerators over the real shell (runtime, ctl-11a)', {
  sequential: true,
}, () => {
  afterEach(teardown);

  // ------------------------------------------------------------------------------------------
  // CTL11A.1: pop to the base, push the canonical path, the cursor on the leaf
  // ------------------------------------------------------------------------------------------

  it('CTL11A-1-BOOT-PATHS: each of B, I, V, J, U, P, L, N, C and Y pressed at the world is consumed and leaves the stack the world, the menu, then that leaf, with exactly the leaf`s root shown and the menu painted on the leaf`s level with its cursor on the leaf', async () => {
    // WRONG IMPL KILLED: today's ladder (J and V are not keys at all; B, I, N, C, U, P and L open
    // the bare overlay with no menu beneath it, so Backspace could never back out into it), a
    // path that opens the leaf's frame but not the menu (the stack lacks `menuView`), a menu opened
    // on the first entry (the cursor is not on the leaf), a cursor remembered from the previous
    // accelerator instead of picked (the ten run in one session, so the memory is stale each time),
    // a menu opened at the group's sub-level but with the root painted (N and C: the title, crumb
    // and cursor id name the Profile level; U, P and L stay on the root, cursor on the Social leaf:
    // uif-15b), a picked group that is not entered (the cursor stays on Profile), a swapped pair of leaves (P opens Rankings, L Challenges), a leaf that is not the one
    // shown alone (a stale root left up), and a key that is not prevented (the opening `n` would be
    // typed into the Name field).
    await bootReady();
    server(1000);
    for (const row of ROWS) {
      expectBareWorld(`${row.accel}: precondition`);
      const e = press(row.code);
      expect(e.defaultPrevented, `${row.accel}: the consumed accelerator is prevented`).toBe(true);
      expectLeafOpen(row, row.accel);
      press('Escape'); // Start pops everything to the world for the next accelerator
    }
    expect(H.sends, 'no accelerator walks the character').toHaveLength(0);
    expect(H.calls, 'no accelerator sends a reducer call').toEqual([]);
  });

  it('CTL11A-1-BOOT-REPLACE: an accelerator replaces whatever screen is open (U closes Journal and J closes Social, B then I, each leaving one menu above the base), and with the menu already open at a sub-level J closes it and re-opens the menu fresh on the Journal', async () => {
    // WRONG IMPL KILLED: today's mutual-exclusivity guards (a second overlay key is refused while
    // one is up), an accelerator that opens its leaf on top of the open one (two leaves stacked), a
    // pop that leaves the old leaf's root displayed (two roots shown), a second `menuView` pushed
    // over the first (the stack lists the menu twice), a menu that is reused as it stands (opened at
    // the Profile sub-level, so picking the Journal on that level is a no-op and the cursor stays on
    // Name), and a popToBase that runs only when the key's own screen is up.
    await bootReady();
    server(1000);

    // U, then J: Social is replaced by the Journal.
    press('KeyU');
    expectLeafOpen(ROW('U'), 'U');
    press('KeyJ');
    expectLeafOpen(ROW('J'), 'J over Social');
    expect(
      ['trade-overlay', 'pvp-challenge-overlay', 'leaderboard-overlay'].filter(shownById),
      'J over Social: every Social panel is closed',
    ).toEqual([]);

    // The Journal is open, then U: the Journal is replaced by Social, on Trades.
    press('KeyU');
    expectLeafOpen(ROW('U'), 'U over the Journal');
    expect(questLogShown(), 'U over the Journal: the Journal is closed').toBe(false);

    // B, then I: the Monsters frame is replaced by Bag.
    press('Escape');
    press('KeyB');
    expectLeafOpen(ROW('B'), 'B');
    press('KeyI');
    expectLeafOpen(ROW('I'), 'I over Monsters');
    expect(shownByTestId('box-title'), 'I over Monsters: the Monsters frame is closed').toBe(false);

    // The menu opened by hand and left at a sub-level: the accelerator starts the menu over.
    press('Escape');
    expectBareWorld('after Start');
    press('KeyM');
    expect(stackNames(), 'precondition: M opened the menu').toEqual(['world', 'menuView']);
    // uif-15b: the sub-level the menu is left on is Profile (Social is a leaf now).
    // uif-16b (named intentional change): Profile is a leaf too, so the sub-level the menu is left
    // on is Options. Was: Profile.
    // uif-15c (named intentional change, UIF15C.2): no sub-level exists; the menu is left with its
    // cursor on the root Controls entry (a different entry than J's, so the pick must move it).
    // Was: five Downs, A into the Options sub-level, J from there.
    for (let i = 0; i < 8 && navActive() !== 'controls'; i += 1) press('ArrowDown');
    expect(navActive(), 'precondition: the cursor is on Controls').toBe('controls');
    press('KeyJ');
    expectLeafOpen(ROW('J'), 'J from a menu left with its cursor on Controls');
  });

  it('UIF15B.3 U, P and L each push world, menuView, social and show the Social frame on the Trades, Challenges and Rankings tab respectively, with the menu cursor beneath on Social; Y still lands on the Controls frame', async () => {
    // WRONG IMPL KILLED: an accelerator that picks the root Social row but forgets the tab (all
    // three open on Players: the fresh-memory landing); a tab table in the shell that swaps two of
    // them; a menu opened with the cursor left on Monsters (the pick never moved it); a path that
    // still walks a Social sub-list (no `trades` row: the pick is a no-op and nothing opens); a Y
    // that moved with this slice (it is deferred with Options).
    await bootReady();
    server(1000);
    const SOCIAL_TABS = ['players', 'trades', 'challenges', 'rankings'] as const;
    const cases: ReadonlyArray<readonly [string, (typeof SOCIAL_TABS)[number]]> = [
      ['KeyU', 'trades'],
      ['KeyP', 'challenges'],
      ['KeyL', 'rankings'],
    ];
    let checked = 0;
    for (const [code, tab] of cases) {
      expectBareWorld(`${code}: precondition`);
      press(code);
      expect(stackNames(), `${code}: the menu, then Social`).toEqual([
        'world',
        'menuView',
        'social',
      ]);
      expect(
        SOCIAL_TABS.filter((t) => byId(`social-tab-${t}`).getAttribute('aria-selected') === 'true'),
        `${code}: ${tab} alone is the selected Social tab`,
      ).toEqual([tab]);
      expect(navActive(), `${code}: the menu cursor beneath is on Social`).toBe('social');
      expect(menuCursor(), `${code}: and painted on the root row`).toBe('menu-root-social');
      press('Escape');
      checked += 1;
    }
    expect(checked, 'ANTI-VACUITY: three accelerators were driven').toBe(3);

    press('KeyY');
    expect(stackNames(), 'Y: the menu, then the Controls frame').toEqual([
      'world',
      'menuView',
      'controlsView',
    ]);
    press('Escape');
    expectBareWorld('after Y');

    // C3 (red-team): B and V still open the Monsters frame, on Storage and Party respectively. A
    // tab table in the shell that bound Social's tabs for every accelerator, or lost the Monsters
    // tab, would open both on the same tab.
    for (const [code, tab] of [
      ['KeyB', 'storage'],
      ['KeyV', 'party'],
    ] as const) {
      press(code);
      expect(stackNames(), `${code}: the menu, then the Monsters frame`).toEqual([
        'world',
        'menuView',
        'boxView',
      ]);
      expect(
        ['party', 'storage'].filter(
          (t) => byId(`monsters-tab-${t}`).getAttribute('aria-selected') === 'true',
        ),
        `${code}: the ${tab} tab alone is selected`,
      ).toEqual([tab]);
      expect(navActive(), `${code}: the menu cursor beneath is on Monsters`).toBe('monsters');
      press('Escape');
      expectBareWorld(`after ${code}`);
    }
  });

  it('UIF15B.3 over an Ongoing battle U, P and L push no social frame: the menu opens read-only above the battle with its cursor on the disabled Social row and the in-battle reason on the feedback line', async () => {
    // WRONG IMPL KILLED (C19): an accelerator that opens the Social frame over a battle (its panels
    // are not battle-safe: a `social` frame on the stack and a Social root shown); a menu that opens
    // with the Social row enabled; a dropped reason (a dead key with no word); a menu not stamped
    // with the battle (the next batch closes it).
    await bootReady();
    seedWorld(1000);
    putBattle(BATTLE_ID, 1100);
    await flush();
    const BATTLE_BASE = { kind: 'battle', battleId: '101' };
    expect(stack(), 'precondition: the base is the battle').toEqual([BATTLE_BASE]);
    expect(battleShown(), 'precondition: the battle is on screen').toBe(true);
    const inBattle = i18nT('menu.disabled.inBattle');

    for (const code of ['KeyU', 'KeyP', 'KeyL']) {
      const e = press(code);
      expect(e.defaultPrevented, `${code}: the accelerator is consumed`).toBe(true);
      expect(stack(), `${code}: the menu stamped with the battle, and no social frame`).toEqual([
        BATTLE_BASE,
        { kind: 'screen', id: 'menuView', overBattle: '101' },
      ]);
      expect(openRoots(), `${code}: no Social root (or any screen) is shown`).toEqual([]);
      expect(navActive(), `${code}: the cursor is on the disabled Social row`).toBe('social');
      expect(menuCursor(), `${code}: and the menu paints it`).toBe('menu-root-social');
      expect(menuFeedback(), `${code}: the in-battle reason is on the feedback line`).toBe(
        inBattle,
      );
      press('Escape');
      expect(stack(), `${code}: Start returns to the bare battle`).toEqual([BATTLE_BASE]);
    }
  });

  it('CTL11A-1-BOOT-OWN-START: an accelerator pressed while its own screen is on top acts as Start and returns the stack to the bare world, for all ten, and for the accelerators that share a frame (B with V, U with P with L)', async () => {
    // WRONG IMPL KILLED: a toggle that closes only the leaf and leaves the menu open beneath it
    // (the stack ends [world, menuView]: Start pops everything), a press that re-opens the same
    // path (the Journal rebuilt, nothing closes), a `start` keyed to the key instead of the frame
    // (V with Monsters up re-opens Party; P with Social up opens Challenges), and a leaf root left
    // shown after the stack is the world.
    await bootReady();
    server(1000);
    // uif-16b (named intentional change): N leaves this loop (10 -> 9 rows driven). Over the
    // Profile frame N is Start only when focus is already in the Name section; pressed again before
    // the deferred focus lands it moves focus to the Name field and the frame stays (UIF16B.5).
    // Both halves are the UIF16B.5 N / C toggle case below. C stays: it seats focus in Account at
    // once, so C again is Start.
    for (const row of ROWS.filter((r) => r.accel !== 'N')) {
      press(row.code);
      expectLeafOpen(row, `${row.accel}: precondition`);
      press(row.code);
      expectBareWorld(`${row.accel} twice`);
    }

    const mates: ReadonlyArray<readonly [string, string]> = [
      ['B', 'V'],
      ['V', 'B'],
      ['U', 'P'],
      ['P', 'L'],
      ['L', 'U'],
    ];
    for (const [first, second] of mates) {
      press(ROW(first).code);
      expectLeafOpen(ROW(first), `${first}: precondition`);
      press(ROW(second).code);
      expectBareWorld(`${first} then ${second}`);
    }
  });

  it('CTL11A-1-BOOT-MONSTERS-TAB: V opens Monsters with the Party tab selected and B with the Storage tab selected, each time whatever tab was last shown, and a store batch and a frame leave the tab where it was', async () => {
    // WRONG IMPL KILLED: the legacy box open that always paints Storage (V would open Storage like
    // B), a tab remembered from the last open (B after V would open Party), a tab painted once
    // and reset by the next batch's observe or refresh, a V that opens Party but marks the Storage
    // tab selected (the strip and the panel disagree), and two tabs selected at once.
    await bootReady();
    seedWorld(1000);
    opts.store.upsertMonster(monster(31n, 0));
    opts.store.upsertMonster(monster(32n, 255));
    server(1010);
    const tabs = (): { selected: string[]; active: string[] } => {
      const all = ['party', 'storage'];
      return {
        selected: all.filter(
          (t) => byId(`monsters-tab-${t}`).getAttribute('aria-selected') === 'true',
        ),
        // uif-6 (named intentional change): the Monsters tabs are built through the TabBar, which
        // never puts the row cursor's `is-active` on a tab (uif-3, UIF3.2); a selected tab wears
        // `is-selected`. The probe keeps its `active` key and reads the new class.
        active: all.filter((t) => byId(`monsters-tab-${t}`).classList.contains('is-selected')),
      };
    };

    press('KeyV');
    expectLeafOpen(ROW('V'), 'V');
    expect(tabs(), 'V: the Party tab alone is selected').toEqual({
      selected: ['party'],
      active: ['party'],
    });
    server(pressAt);
    frame(pressAt + 10);
    expect(tabs(), 'V: a batch and a frame leave Party selected').toEqual({
      selected: ['party'],
      active: ['party'],
    });

    press('Escape');
    press('KeyB');
    expectLeafOpen(ROW('B'), 'B');
    expect(tabs(), 'B: the Storage tab alone is selected').toEqual({
      selected: ['storage'],
      active: ['storage'],
    });
    server(pressAt);
    frame(pressAt + 10);
    expect(tabs(), 'B: a batch and a frame leave Storage selected').toEqual({
      selected: ['storage'],
      active: ['storage'],
    });

    press('Escape');
    press('KeyV');
    expect(tabs(), 'V again: Party, not the tab B left').toEqual({
      selected: ['party'],
      active: ['party'],
    });
  });

  it('CTL11A-1-BOOT-BATTLE: over an Ongoing battle each accelerator opens the menu read-only above the battle (stamped with it), opens no screen, puts the cursor on the disabled root entry its path starts with and shows that entry`s reason on the feedback line; pressed again with the menu open it rebuilds the same state', async () => {
    // WRONG IMPL KILLED: an accelerator gated on the world-focus predicate (focus sits INSIDE the
    // battle overlay here, so the menu would never open), one that opens the leaf over the battle
    // regardless of the CTL6C.3 policy (the Journal, the box or the bag over a battle: their shells
    // paint under it), one that opens the menu but not read-only (the entries enabled: A would open
    // the box over the battle), one that opens no menu at all (the key dead), a disabled path whose
    // reason is dropped (a dead key with no word), Bag's own reason replaced by the generic one, a
    // menu pushed twice by a second press, a menu not stamped with the battle (the next batch would
    // close it), and a hidden battle.
    await bootReady();
    seedWorld(1000);
    putBattle(BATTLE_ID, 1100);
    await flush();
    const BATTLE_BASE = { kind: 'battle', battleId: '101' };
    expect(stack(), 'precondition: the base is the battle').toEqual([BATTLE_BASE]);
    expect(battleShown(), 'precondition: the battle is on screen').toBe(true);
    const sent = H.sends.length;

    // The root entry each accelerator's path starts on, and why it is disabled over a battle.
    const inBattle = i18nT('menu.disabled.inBattle');
    const battleBag = i18nT('menu.disabled.battleBag');
    expect(inBattle, 'fixture: the two reasons differ').not.toBe(battleBag);
    const cases: ReadonlyArray<readonly [string, string, string]> = [
      ['KeyJ', 'journal', inBattle],
      ['KeyI', 'bag', battleBag],
      ['KeyB', 'monsters', inBattle],
      ['KeyV', 'monsters', inBattle],
      ['KeyU', 'social', inBattle],
      ['KeyP', 'social', inBattle],
      ['KeyL', 'social', inBattle],
      ['KeyN', 'profile', inBattle],
      ['KeyC', 'profile', inBattle],
    ];
    const expectReadOnlyMenu = (label: string, key: string, reason: string): void => {
      expect(stack(), `${label}: the battle base, the menu stamped with it`).toEqual([
        BATTLE_BASE,
        { kind: 'screen', id: 'menuView', overBattle: '101' },
      ]);
      expect(menuShown(), `${label}: the menu is open`).toBe(true);
      expect(openRoots(), `${label}: no screen opened over the battle`).toEqual([]);
      expect(battleShown(), `${label}: the battle stays shown`).toBe(true);
      expect(navActive(), `${label}: the cursor is on ${key}`).toBe(key);
      expect(menuCursor(), `${label}: and the menu paints it`).toBe(`menu-root-${key}`);
      expect(menuTitle(), `${label}: on the root`).toBe(i18nT('menu.title'));
      expect(menuFeedback(), `${label}: the feedback line shows the reason`).toBe(reason);
    };
    for (const [code, key, reason] of cases) {
      const e = press(code);
      expect(e.defaultPrevented, `${code}: the consumed accelerator is prevented`).toBe(true);
      expectReadOnlyMenu(code, key, reason);
      if (code === 'KeyJ') {
        // Pressed again with the menu already open: the same read-only menu, never a second one.
        press(code);
        expectReadOnlyMenu(`${code} again`, key, reason);
      }
      press('Escape');
      expect(stack(), `${code}: Start returns to the bare battle`).toEqual([BATTLE_BASE]);
      expect(battleShown(), `${code}: the battle is still shown after the menu closes`).toBe(true);
    }
    expect(H.sends.length, 'nothing walked over the battle').toBe(sent);
    expect(H.calls, 'no reducer call was made').toEqual([]);
  });

  // ------------------------------------------------------------------------------------------
  // CTL11A.2: denied over server-owned frames, typing fields and the session gate
  // ------------------------------------------------------------------------------------------

  it('CTL11A-2-BOOT-DIALOGUE: with a conversation open (at the world, and suspended under a battle) none of the ten accelerators changes anything or sends a dismiss; once the conversation ends J opens the Journal', async () => {
    // WRONG IMPL KILLED: an accelerator that pops to the base over a dialogue (the server
    // conversation row is stranded: it would send dismissDialogue or leave a hidden dialogue the
    // server still holds), one that opens the menu over the dialogue (a player frame over a
    // conversation: reconcile drops it on the next batch, leaving a flicker), one that opens a leaf
    // behind the dialogue, a denial that covers the world dialogue but not the one suspended under
    // a battle, and a denial that never lifts (the control: J opens once the conversation is gone).
    await bootReady();
    seedWorld(1000);
    startConversation(1010);
    expect(stackNames(), 'precondition: the conversation is up').toEqual(['world', 'dialogueView']);
    expect(shownById('dialogue-overlay'), 'precondition: the dialogue is shown').toBe(true);

    for (const row of ROWS) {
      press(row.code);
      expect(stackNames(), `${row.accel} over the dialogue: nothing changes`).toEqual([
        'world',
        'dialogueView',
      ]);
      expect(menuShown(), `${row.accel} over the dialogue: no menu`).toBe(false);
      expect(openRoots(), `${row.accel} over the dialogue: no leaf`).toEqual([]);
      expect(shownById('dialogue-overlay'), `${row.accel}: the dialogue stays`).toBe(true);
    }
    expect(H.calls, 'no dismiss and no other reducer call').toEqual([]);

    // Control: with the conversation gone the same key opens the Journal.
    endConversation(pressAt);
    expect(stackNames(), 'precondition: the conversation ended').toEqual(['world']);
    press('KeyJ');
    expectLeafOpen(ROW('J'), 'J after the conversation');
    press('Escape');
    expectBareWorld('after Start');

    // A conversation suspended under a battle denies too (the dialogue is the top frame there).
    startConversation(pressAt + 500);
    putBattle(BATTLE_ID, pressAt + 600);
    expect(stackNames(), 'precondition: the dialogue is suspended under the battle').toEqual([
      'battle',
      'dialogueView',
    ]);
    for (const row of ROWS) {
      press(row.code);
      expect(stackNames(), `${row.accel} over the suspended dialogue: nothing changes`).toEqual([
        'battle',
        'dialogueView',
      ]);
      expect(menuShown(), `${row.accel} over the suspended dialogue: no menu`).toBe(false);
    }
    expect(callsOf('dismissDialogue'), 'no accelerator dismissed the conversation').toEqual([]);
  });

  it('CTL11A-2-BOOT-TEXT-ENTRY: with the Name field focused every accelerator letter is typed into the field, not taken as an accelerator: nothing is prevented, the stack and the open screen stay; with focus back on the page J replaces the Name screen with the Journal', async () => {
    // WRONG IMPL KILLED: an accelerator check that runs before the native-key ownership test (J
    // typed into the Name field closes the field and opens the Journal: the player cannot type a
    // name containing j, v, b, i, u, p, l, n or c), one that is prevented while the field owns the
    // key (the letter never reaches the field), a denial that covers some letters but not all nine
    // (a per-key exemption), a rename screen the typed N closes as its own Start (N is the key that
    // opened it), and a denial that never lifts (the control: J replaces the Name screen once focus
    // is back on the page).
    await bootReady();
    server(1000);
    press('KeyN');
    expectLeafOpen(ROW('N'), 'N');
    const input = byId('rename-input') as HTMLInputElement;
    input.focus();
    expect(document.activeElement, 'precondition: the Name field has focus').toBe(input);

    for (const row of ROWS) {
      const down = tap(row.code, pressAt, input);
      pressAt += 100;
      expect(down.defaultPrevented, `${row.accel} typed in the field is left to the field`).toBe(
        false,
      );
      // uif-16b (named intentional change): the Name field lives in the one Profile frame, so the
      // frame on the stack is `profileView` and the one shown root is `profile`. Was: renameView,
      // rename.
      expect(stackNames(), `${row.accel} typed in the field: the stack is unchanged`).toEqual([
        'world',
        'menuView',
        'profileView',
      ]);
      expect(openRoots(), `${row.accel} typed in the field: the Name screen stays alone`).toEqual([
        'profile',
      ]);
      expect(document.activeElement, `${row.accel}: the field keeps focus`).toBe(input);
    }

    // Control: with focus on the page the accelerator works (and replaces the Name screen).
    input.blur();
    expect(document.activeElement === document.body || document.activeElement === null).toBe(true);
    press('KeyJ');
    expectLeafOpen(ROW('J'), 'J once focus left the field');
  });

  it('CTL11A-2-BOOT-SESSION-GATE: while the session gate blocks, none of the ten accelerators does anything at the world, and with the Journal open neither J (its own Start) nor U (a replace) does; once the gate clears they work again', async () => {
    // WRONG IMPL KILLED: an accelerator decided before the session gate (the session terminal owns
    // the screen: a menu or a leaf would open behind it), a gate that is checked on `open` but not
    // on `start` (J over the Journal would still pop to the world beneath the terminal), one that
    // covers the world but not an open screen (U would replace the Journal), and a gate that never
    // lifts (the controls: J opens at the end).
    await bootReady();
    server(1000);
    H.session = 'expired';
    for (const row of ROWS) {
      press(row.code);
      expectBareWorld(`${row.accel} while the gate blocks`);
    }
    expect(H.calls, 'the blocked keys sent nothing').toEqual([]);

    H.session = 'hidden';
    press('KeyJ');
    expectLeafOpen(ROW('J'), 'J once the gate cleared');

    H.session = 'expired';
    press('KeyJ');
    expect(stackNames(), 'J (its own Start) does nothing while the gate blocks').toEqual([
      'world',
      'menuView',
      'questLogView',
    ]);
    press('KeyU');
    expect(stackNames(), 'U (a replace) does nothing while the gate blocks').toEqual([
      'world',
      'menuView',
      'questLogView',
    ]);
    expect(openRoots(), 'the Journal is still the screen open').toEqual(['questLog']);

    H.session = 'hidden';
    press('KeyJ');
    expectBareWorld('J once the gate cleared again acts as Start');
  });

  // ------------------------------------------------------------------------------------------
  // CTL11A.3: Q and E are LB and RB
  // ------------------------------------------------------------------------------------------

  it('CTL11A-3-BOOT-TABS-WRAP: on Social (opened on Trades by U) E and Q switch to the next and previous tab of Players, Trades, Challenges, Rankings, wrapping from Rankings to Players with E and from Players to Rankings with Q, and PageDown and PageUp do the same; on Monsters (opened by V) they switch Party and Storage with a wrap both ways', async () => {
    // WRONG IMPL KILLED: today's ladder (E toggles Evolution and Q the Journal instead of paging
    // tabs), Q and E bound to the wrong buttons (the directions reversed), a tab switch that stops
    // at the ends, a wrap to the wrong end, a switch that selects a tab but leaves the previous
    // panel shown, a Social frame that is left (the stack changes) by a bumper press, Q and E wired
    // for Social only (the Monsters tabs would stay dead), and PageUp and PageDown dropped when Q and
    // E are added.
    await bootReady();
    seedWorld(1000);
    opts.store.upsertMonster(monster(31n, 0));
    opts.store.upsertMonster(monster(32n, 255));
    server(1010);

    const TABS = ['players', 'trades', 'challenges', 'rankings'] as const;
    const ROOT_OF: Readonly<Record<(typeof TABS)[number], string>> = {
      players: 'leaderboard-overlay',
      trades: 'trade-overlay',
      challenges: 'pvp-challenge-overlay',
      rankings: 'leaderboard-overlay',
    };
    const SOCIAL_ROOTS = ['trade-overlay', 'pvp-challenge-overlay', 'leaderboard-overlay'];
    const expectSocialOn = (label: string, tab: (typeof TABS)[number]): void => {
      expect(stackNames(), `${label}: still the menu, then Social`).toEqual([
        'world',
        'menuView',
        'social',
      ]);
      expect(
        TABS.filter((t) => byId(`social-tab-${t}`).getAttribute('aria-selected') === 'true'),
        `${label}: ${tab} alone is selected`,
      ).toEqual([tab]);
      expect(SOCIAL_ROOTS.filter(shownById), `${label}: the ${tab} panel's root alone`).toEqual([
        ROOT_OF[tab],
      ]);
    };

    press('KeyU');
    expectSocialOn('U', 'trades');
    press('KeyE');
    expectSocialOn('E from Trades', 'challenges');
    press('KeyQ');
    expectSocialOn('Q from Challenges', 'trades');
    press('KeyQ');
    expectSocialOn('Q from Trades', 'players');
    press('KeyQ');
    expectSocialOn('Q from Players wraps', 'rankings');
    press('KeyE');
    expectSocialOn('E from Rankings wraps', 'players');
    press('KeyE');
    expectSocialOn('E from Players', 'trades');
    press('PageDown');
    expectSocialOn('PageDown from Trades', 'challenges');
    press('PageUp');
    expectSocialOn('PageUp from Challenges', 'trades');

    // Monsters, on its two tabs (Party first, then Storage).
    press('Escape');
    expectBareWorld('after Start');
    const monstersTab = (): string[] =>
      ['party', 'storage'].filter(
        (t) => byId(`monsters-tab-${t}`).getAttribute('aria-selected') === 'true',
      );
    press('KeyV');
    expect(monstersTab(), 'V: Party').toEqual(['party']);
    press('KeyE');
    expect(monstersTab(), 'E from Party').toEqual(['storage']);
    press('KeyE');
    expect(monstersTab(), 'E from Storage wraps').toEqual(['party']);
    press('KeyQ');
    expect(monstersTab(), 'Q from Party wraps').toEqual(['storage']);
    press('KeyQ');
    expect(monstersTab(), 'Q from Storage').toEqual(['party']);
    expect(stackNames(), 'the bumpers never left Monsters').toEqual([
      'world',
      'menuView',
      'boxView',
    ]);
  });

  it('CTL11A-3-BOOT-WORLD-NOOP: Q, E, PageUp and PageDown at the world do nothing: no Journal, no Evolution, no menu, no walk and no reducer call, through a batch and a frame', async () => {
    // WRONG IMPL KILLED: today's ladder (Q opens the Journal, E the Evolution screen), a Q or E
    // that opens the menu or a leaf at the world, a world LB/RB that walks, jumps or sends an
    // intent, and a world press that leaves the stack changed after a batch or a frame (a screen
    // opened and mirrored later). The W control proves the recorders are live.
    await bootReady();
    seedWorld(1000);
    const sent = H.sends.length;
    for (const code of ['KeyQ', 'KeyE', 'PageUp', 'PageDown']) {
      press(code);
      expect(stackNames(), `${code} at the world: the stack is the bare world`).toEqual(['world']);
      expect(questLogShown(), `${code} opens no Journal`).toBe(false);
      expect(openRoots(), `${code} opens no leaf`).toEqual([]);
      expect(menuShown(), `${code} opens no menu`).toBe(false);
    }
    server(pressAt);
    frame(pressAt + 10);
    expect(stackNames(), 'and a batch and a frame change nothing').toEqual(['world']);
    expect(H.sends.length, 'no intent was sent').toBe(sent);
    expect(H.calls, 'no reducer call was made').toEqual([]);

    // Control: the same session does walk on W, so the recorders above are not deaf.
    fire('keydown', 'KeyW', pressAt + 100);
    fire('keyup', 'KeyW', pressAt + 105);
    expect(H.sends.length, 'control: W sends one step').toBe(sent + 1);
  });

  // ------------------------------------------------------------------------------------------
  // Residuals closed with ctl-11a: Select over a battle, and Monsters opened from the menu
  // ------------------------------------------------------------------------------------------

  it('CTL11A-SELECT-HELP-OVER-BATTLE: at a bare battle base Select (KeyR) opens Help over the battle, stamped with it and kept through a batch, and a second Select closes it, the battle base, the battle view and the intents untouched throughout; and at the world Select still toggles Help the same way', async () => {
    // WRONG IMPL KILLED: a Select that opens Help only while focus is on the world (an
    // `overlayVerdict('helpView')` allow AND a test that focus is on the world): the
    // battle overlay holds focus here (asserted below), so Select over a battle does nothing and
    // the first stack check reads the bare battle; a fix that opens Help but not through the stack
    // mirror (the shown root with no frame: Start and B could not close it); one that opens it
    // unstamped, or over a policy that drops it (the next batch pops it: the batch below); a second
    // Select that cannot close it (Help stuck over the battle); a Help that hides the battle view
    // or changes the base; one that sends an intent or a reducer call; and a battle fix that breaks
    // the world arm (the control: Select at the world opens and closes Help).
    await bootReady();
    seedWorld(1000);

    // Control: Select at the world toggles Help.
    expectBareWorld('precondition');
    press('KeyR');
    expect(stackNames(), 'Select at the world opens Help').toEqual(['world', 'helpView']);
    expect(openRoots(), 'and shows its root alone').toEqual(['help']);
    press('KeyR');
    expectBareWorld('a second Select at the world closes Help');

    // The battle: a bare base, the battle overlay holding focus.
    putBattle(BATTLE_ID, pressAt + 50);
    await flush();
    const BATTLE_BASE = { kind: 'battle', battleId: '101' };
    const HELP_OVER_BATTLE = { kind: 'screen', id: 'helpView', overBattle: '101' };
    expect(stack(), 'precondition: the bare battle').toEqual([BATTLE_BASE]);
    expect(battleShown(), 'precondition: the battle is on screen').toBe(true);
    expect(
      ['BODY', 'CANVAS'],
      'precondition: focus is inside the battle overlay, not on the world',
    ).not.toContain(document.activeElement?.tagName);
    const sent = H.sends.length;

    for (const round of ['first', 'second']) {
      press('KeyR');
      expect(stack(), `${round}: Select opens Help over the battle, stamped with it`).toEqual([
        BATTLE_BASE,
        HELP_OVER_BATTLE,
      ]);
      expect(openRoots(), `${round}: Help's root alone is the screen shown`).toEqual(['help']);
      expect(battleShown(), `${round}: the battle view stays shown beneath it`).toBe(true);

      // A batch while Help is up keeps it (it is battle-safe and belongs to this battle).
      server(pressAt);
      pressAt += 100;
      expect(stack(), `${round}: a batch leaves Help over the battle`).toEqual([
        BATTLE_BASE,
        HELP_OVER_BATTLE,
      ]);
      expect(openRoots(), `${round}: and still shown`).toEqual(['help']);

      press('KeyR');
      expect(stack(), `${round}: a second Select closes Help`).toEqual([BATTLE_BASE]);
      expect(openRoots(), `${round}: no screen is left open`).toEqual([]);
      expect(battleShown(), `${round}: the battle view is still shown`).toBe(true);
    }
    expect(H.sends.length, 'nothing walked over the battle').toBe(sent);
    expect(H.calls, 'no reducer call was made').toEqual([]);
  });

  it('CTL11A-MENU-MONSTERS-PARTY: picking Monsters in the main menu (Start, A on Monsters; and a click on its row) opens it with the Party tab alone selected and the Party panel the one shown, each time, whatever tab an RB, a B or a V left behind and through a batch and a frame; B still opens Storage', async () => {
    // WRONG IMPL KILLED (residual R-ctl-8b-CTL8B.4): today's menu path, which opens the box through
    // its legacy open and paints Storage (only the V accelerator reaches Party, by an extra LB after
    // its menu path); a tab remembered from the last open (an RB to Storage, Start, then the pick
    // would reopen on Storage; so would a pick after B); a Party tab opened by the accelerator's
    // extra LB but not by the pick itself (the click path and the key path are the two picks of one
    // entry: both run it); a strip that says Party while the Storage panel is the one shown (or the
    // reverse), two tabs selected at once; a tab painted once and reset by the next batch or frame;
    // and a fix that moves B onto Party as well (B opens Storage, as the V and B case above pins).
    // The click path is read after a frame: a pointer pick raises no keydown, so the stack is
    // mirrored at the next frame's sync, as it is for every screen the pointer opens.
    await bootReady();
    seedWorld(1000);
    opts.store.upsertMonster(monster(31n, 0));
    opts.store.upsertMonster(monster(32n, 255));
    server(1010);

    const monstersTabs = (): { selected: string[]; active: string[] } => {
      const all = ['party', 'storage'];
      return {
        selected: all.filter(
          (t) => byId(`monsters-tab-${t}`).getAttribute('aria-selected') === 'true',
        ),
        // uif-6 (named intentional change): the tabs are TabBar tabs, selected = `is-selected`
        // (never `is-active`, uif-3 UIF3.2); the probe keeps its `active` key.
        active: all.filter((t) => byId(`monsters-tab-${t}`).classList.contains('is-selected')),
      };
    };
    /** Which of the Monsters frame's two panels show. uif-6 (named intentional change): the h3
     *  section headings are deleted (UIF6.5), so `panels()` no longer keys on them; each panel is
     *  the grid inside `#monsters-panel` that holds that tab's `[data-nav-key]` cell (monster 31 is
     *  in the Party, 32 in Storage), and it is shown unless it or an ancestor is display:none. */
    const panels = (): { party: boolean; storage: boolean } => {
      const panel = byId('monsters-panel');
      const gridHolding = (key: string): HTMLElement => {
        const cell = panel.querySelector(`[data-nav-key="${key}"]`);
        if (cell === null) throw new Error(`no [data-nav-key="${key}"] cell in #monsters-panel`);
        let n: HTMLElement = cell as HTMLElement;
        while (n.parentElement !== null && n.parentElement !== panel) n = n.parentElement;
        return n;
      };
      return { party: isShown(gridHolding('31')), storage: isShown(gridHolding('32')) };
    };
    const expectTab = (label: string, tab: 'party' | 'storage'): void => {
      expect(monstersTabs(), `${label}: the ${tab} tab alone is selected`).toEqual({
        selected: [tab],
        active: [tab],
      });
      expect(panels(), `${label}: the ${tab} panel is the one shown`).toEqual({
        party: tab === 'party',
        storage: tab === 'storage',
      });
    };
    /** Monsters picked in the menu by keys: Start, the cursor to Monsters, A. */
    const pickByKeys = (): void => {
      press('KeyM');
      expect(stackNames(), 'precondition: Start opened the menu').toEqual(['world', 'menuView']);
      for (let i = 0; i < 8 && navActive() !== 'monsters'; i += 1) press('ArrowDown');
      expect(navActive(), 'precondition: the cursor is on Monsters').toBe('monsters');
      press('Enter');
    };
    /** Monsters picked by a click on its menu row (the pointer pick path). */
    const pickByClick = (): void => {
      press('KeyM');
      expect(stackNames(), 'precondition: Start opened the menu').toEqual(['world', 'menuView']);
      byId('menu-root-monsters').dispatchEvent(new MouseEvent('click', { bubbles: true }));
      frame(pressAt + 10);
      pressAt += 100;
    };

    // Picked by keys.
    pickByKeys();
    expectLeafOpen(ROW('V'), 'A on Monsters');
    expectTab('A on Monsters', 'party');
    server(pressAt);
    frame(pressAt + 10);
    pressAt += 100;
    expectTab('A on Monsters, a batch and a frame later', 'party');

    // A tab left behind by an RB is not remembered.
    press('KeyE');
    expectTab('RB to Storage', 'storage');
    press('Escape');
    expectBareWorld('after Start');
    pickByKeys();
    expectTab('A on Monsters after an RB left Storage', 'party');

    // B opens Storage (unchanged); a pick after it still opens Party, here by the click path.
    press('Escape');
    press('KeyB');
    expectLeafOpen(ROW('B'), 'B');
    expectTab('B', 'storage');
    press('Escape');
    expectBareWorld('after Start, again');
    pickByClick();
    expectLeafOpen(ROW('V'), 'a click on Monsters after B');
    expectTab('a click on Monsters after B', 'party');

    // And once more by click, after an RB left Storage (the tab is no leftover of either path).
    press('KeyE');
    expectTab('RB to Storage, again', 'storage');
    press('Escape');
    pickByClick();
    expectTab('a click on Monsters after an RB left Storage', 'party');
  });

  it('UIF6.2 a Monsters open by menu pick (keys and click), by V and by B hands the screen no button at all, no synthesized LB, and the bound tab is the one it opens on', async () => {
    // WRONG IMPL KILLED: today's open (R-ctl-11a-MONSTERSTAB): `openMenuTarget` opens the box on
    // Storage and then synthesizes `screenHost.button(... 'LB' ...)`, so the Monsters screen's
    // `onButton` receives an LB on every V and every menu pick; a fix that keeps the synthesized
    // press but swallows it later; a bound tab read from a module-level `let` the pick forgot to
    // set (V opens Storage); a binding set for the pick but not for V (only V and the pick differ
    // in path: the accelerator picks the menu key by key); a binding that makes B open Party too
    // (B is Storage). The oracle is the screen adapter's own `onButton`, spied through the same
    // module object main.ts's table holds: it answers exactly "which buttons reached the screen".
    await bootReady();
    seedWorld(1000);
    opts.store.upsertMonster(monster(31n, 0));
    opts.store.upsertMonster(monster(32n, 255));
    server(1010);
    const { monstersScreen } = await import('./ui/screens/monstersScreen');
    const seen: string[] = [];
    const real = monstersScreen.onButton.bind(monstersScreen);
    vi.spyOn(monstersScreen, 'onButton').mockImplementation((vm, state, btn) => {
      seen.push(btn.button);
      return real(vm, state, btn);
    });
    const selectedTab = (): string[] =>
      ['party', 'storage'].filter(
        (t) => byId(`monsters-tab-${t}`).getAttribute('aria-selected') === 'true',
      );

    // V.
    press('KeyV');
    expectLeafOpen(ROW('V'), 'V');
    expect(selectedTab(), 'V: opens on Party').toEqual(['party']);
    expect(seen, 'V: no button reached the Monsters screen (no synthesized LB)').toEqual([]);
    // Escape is Start, a real player button that reaches the screen: reset the record AFTER it.
    press('Escape');
    seen.length = 0;

    // The menu pick by keys.
    press('KeyM');
    for (let i = 0; i < 8 && navActive() !== 'monsters'; i += 1) press('ArrowDown');
    expect(navActive(), 'precondition: the cursor is on Monsters').toBe('monsters');
    press('Enter');
    expectLeafOpen(ROW('V'), 'A on Monsters');
    expect(selectedTab(), 'a menu pick: opens on Party').toEqual(['party']);
    expect(seen, 'a menu pick: no button reached the Monsters screen').toEqual([]);
    press('Escape'); // Start reaches the screen: reset the record after it
    seen.length = 0;

    // The menu pick by a click on its row.
    press('KeyM');
    byId('menu-root-monsters').dispatchEvent(new MouseEvent('click', { bubbles: true }));
    frame(pressAt + 10);
    pressAt += 100;
    expectLeafOpen(ROW('V'), 'a click on Monsters');
    expect(selectedTab(), 'a click pick: opens on Party').toEqual(['party']);
    expect(seen, 'a click pick: no button reached the Monsters screen').toEqual([]);
    press('Escape'); // Start reaches the screen: reset the record after it
    seen.length = 0;

    // B: Storage, still with no button.
    press('KeyB');
    expectLeafOpen(ROW('B'), 'B');
    expect(selectedTab(), 'B: opens on Storage').toEqual(['storage']);
    expect(seen, 'B: no button reached the Monsters screen').toEqual([]);

    // Control: a real button still reaches the screen (the spy is live, so the empty lists above
    // are not a dead spy): RB goes to Party.
    press('KeyE');
    expect(seen, 'control: the player`s own RB reaches the screen').toEqual(['RB']);
    expect(selectedTab(), 'control: and moved the tab').toEqual(['party']);
  });

  // The four tests below are the red-team lens's probes of this slice, ported as it wrote them.

  it('CTL11A-PREJOIN-CLAIM: after a failed first sign-in (no identity yet) C closes the claim overlay and C opens it again, with no menu', async () => {
    // WRONG IMPL KILLED: an accelerator path that returns before join for every key, which leaves
    // the claim overlay with no way back once it is closed (the retired KeyC branch opened it
    // before join on purpose).
    await boot();
    opts.onSignInFailed?.('boom' as never);
    await flush();
    frame(pressAt);
    expect(shownById('claim-overlay'), 'precondition: the claim overlay is up').toBe(true);
    press('KeyC');
    await flush();
    expect(shownById('claim-overlay'), 'C closes it').toBe(false);
    press('KeyC');
    await flush();
    expect(shownById('claim-overlay'), 'C opens it again').toBe(true);
    expect(menuShown(), 'no menu before join').toBe(false);
  });

  it('CTL11A-PREJOIN-INERT: before join no accelerator but C opens the menu or a leaf', async () => {
    // WRONG IMPL KILLED: an accelerator path with no identity guard, which opens the menu before
    // join (the Start path refuses that).
    await boot(); // no onReady: identity is ''
    for (const row of ROWS.filter((r) => r.accel !== 'C')) {
      press(row.code);
      expect(stackNames(), `${row.accel} before join`).toEqual(['world']);
      expect(menuShown(), `${row.accel} before join: no menu`).toBe(false);
    }
  });

  it('CTL11A-ACCEL-REPEAT-IGNORED: an OS key-repeat of an accelerator is ignored, so a held key leaves its leaf open, for all ten', async () => {
    // WRONG IMPL KILLED: a repeat guard that lets accelerator codes through, where a held J opens,
    // closes (its own screen: Start) and reopens the Journal on every OS repeat.
    await bootReady();
    server(1000);
    for (const row of ROWS) {
      fire('keydown', row.code, pressAt);
      expectLeafOpen(row, `${row.accel} first press`);
      for (let i = 1; i <= 3; i += 1) {
        fire('keydown', row.code, pressAt + 40 * i, { init: { repeat: true } });
        expectLeafOpen(row, `${row.accel} repeat ${i}`);
      }
      fire('keyup', row.code, pressAt + 200);
      pressAt += 300;
      press('Escape');
    }
  });

  it('CTL11A-SELECT-HELP-NOT-OVER-FRAMES: Select with the read-only menu above a battle opens no Help', async () => {
    // WRONG IMPL KILLED: a Help arm keyed on the battle base alone, which opens Help over whatever
    // sits above the battle.
    await bootReady();
    seedWorld(1000);
    putBattle(BATTLE_ID, 1100);
    await flush();
    press('KeyM');
    expect(stackNames()).toEqual(['battle', 'menuView']);
    press('KeyR');
    expect(stackNames(), 'Select over the menu over a battle').toEqual(['battle', 'menuView']);
    expect(shownById('help-overlay')).toBe(false);
  });

  // ------------------------------------------------------------------------------------------
  // ctl-11b: residual R-ctl-11a-POPGUARD
  // ------------------------------------------------------------------------------------------

  // uif-16b (named intentional change): POPGUARD-CLOSE-SURFACES-FRAME is DELETED and REPLACED by
  // the first UIF16B.5 case below. It built "the privacy screen open over Profile with a claim
  // paint deferred behind it (`claimRenderPending`), so the accelerator's pop surfaces the claim
  // screen" (R-ctl-11a-POPGUARD, the `if (contextStack.length > 1) return;` guard in
  // openAccelPath). That state no longer exists: privacy is the Privacy section of the one Profile
  // frame, a claim event with Profile open paints the Account section in place, and no pop can
  // surface a claim frame. What the guard still protects (an accelerator over an open Profile pops
  // it and opens ITS path, never over a leftover frame) is pinned there.

  it('UIF16B.5 with Profile open and focus in its Privacy section, a claim event paints the Account section in place (no frame surfaces, the stack and focus are unchanged), and J then pops Profile and opens the Journal path as usual', async () => {
    // WRONG IMPL KILLED: a claim event that re-opens or re-shows Profile over itself (a second
    // frame on the stack, or focus yanked to Account: `renderClaim` must only paint the section
    // while Profile is open); a claim paint still deferred behind the privacy surface (the Account
    // title stays stale); and an accelerator over the frame that leaves it, or opens its path over
    // it (R-ctl-11a-POPGUARD's stacked menu).
    await bootReady();
    server(1000);
    press('KeyC');
    expectLeafOpen(ROW('C'), 'C');
    // Down from the Account rows walks the one column into the Privacy section.
    const privacyRoot = byId('privacy-overlay');
    for (let i = 0; i < 4 && !privacyRoot.contains(document.activeElement); i += 1) {
      press('ArrowDown', document.activeElement ?? undefined);
    }
    expect(privacyRoot.contains(document.activeElement), 'precondition: focus in Privacy').toBe(
      true,
    );
    const focusedBefore = document.activeElement;
    const before = stackNames();

    opts.onClaimResult?.({ ok: false, message: 'close your other tab, then retry' } as never);
    expect(byId('claim-title').textContent, 'the Account section shows the refusal').toBe(
      i18nT('claim.reject.transient.title'),
    );
    expect(stackNames(), 'no frame surfaced').toEqual(before);
    expect(document.activeElement, 'focus stays where the player put it').toBe(focusedBefore);

    const e = press('KeyJ');
    expect(e.defaultPrevented, 'the accelerator press is consumed').toBe(true);
    expectLeafOpen(ROW('J'), 'J over Profile');
    expect(shownById('claim-overlay'), 'Profile and its sections are closed').toBe(false);
  });

  it('UIF16B.5 N at the world opens [world, menuView, profileView] with focus on #rename-input once the deferred focus lands and the opening n not typed; C opens the same frame with focus inside the Account section AT ONCE, still there after the deferred focus', async () => {
    // WRONG IMPL KILLED: an N that opens Profile on Account (the claim model's first step painting
    // the auto-open first); an N whose focus is moved synchronously into the field (the opening `n`
    // would be typed: the defer is load-bearing); a C that waits for the deferred anchor (focus on
    // `#rename-input`, the frame's registry anchor, instead of Account); a C whose synchronous focus
    // the deferred anchor then steals; and N / C opening different frames.
    await bootReady();
    server(1000);
    press('KeyN');
    expectLeafOpen(ROW('N'), 'N');
    const field = byId('rename-input') as HTMLInputElement;
    await flush();
    expect(document.activeElement, 'N: focus is on the Name field').toBe(field);
    expect(field.value, 'N: the opening n was not typed').toBe('');
    press('Escape');
    // Escape in the field stops typing; a second Start (from the control it lands on) closes.
    if (stackNames().length > 1) press('Escape');
    expectBareWorld('after N');

    press('KeyC');
    expectLeafOpen(ROW('C'), 'C');
    const account = byId('claim-overlay');
    const seat = document.activeElement as HTMLButtonElement | null;
    expect(seat !== null && account.contains(seat), 'C: focus is in Account at once').toBe(true);
    expect(seat?.tagName, 'C: on an Account row').toBe('BUTTON');
    expect(seat?.disabled, 'C: an enabled one').toBe(false);
    expect(isShown(seat as Element), 'C: that is on screen').toBe(true);
    await flush();
    expect(account.contains(document.activeElement), 'C: still in Account after the defer').toBe(
      true,
    );
  });

  it('UIF16B.5 with Profile on top N and C move focus between the Name and Account sections (the frame stays), and only the pressed key`s own section closes: C, N (to Name), N (closes); N, C (to Account), C (closes)', async () => {
    // WRONG IMPL KILLED: today's `start` on any accelerator whose frame is on top (N over Profile
    // opened by C would close it instead of moving to Name); a move that re-opens the frame (a
    // second profileView, or the menu rebuilt beneath it); a move that lands on the Name field but
    // leaves the frame closed; an N that never closes (Start lost once the section move exists).
    await bootReady();
    server(1000);
    const field = byId('rename-input') as HTMLInputElement;
    const account = byId('claim-overlay');
    const OPEN = ['world', 'menuView', 'profileView'];

    press('KeyC');
    expect(stackNames(), 'C: Profile').toEqual(OPEN);
    expect(account.contains(document.activeElement), 'C: focus in Account').toBe(true);
    const n = press('KeyN');
    expect(n.defaultPrevented, 'N over Profile is consumed').toBe(true);
    expect(stackNames(), 'N from Account: the frame stays').toEqual(OPEN);
    expect(document.activeElement, 'N from Account: focus on the Name field').toBe(field);
    await flush();
    expect(document.activeElement, 'and it stays there').toBe(field);
    expect(field.value, 'nothing was typed').toBe('');
    press('KeyN');
    expectBareWorld('N on Name closes to the base');

    press('KeyN');
    expect(stackNames(), 'N: Profile').toEqual(OPEN);
    await flush();
    expect(document.activeElement, 'N: focus on the Name field').toBe(field);
    press('KeyC');
    expect(stackNames(), 'C from Name: the frame stays').toEqual(OPEN);
    expect(account.contains(document.activeElement), 'C from Name: focus in Account').toBe(true);
    expect((document.activeElement as HTMLButtonElement).disabled, 'on an enabled row').toBe(false);
    press('KeyC');
    expectBareWorld('C on Account closes to the base');
  });

  it('UIF16B.5 before join (no identity) C opens Profile on Account with no menu beneath, and N opens nothing', async () => {
    // WRONG IMPL KILLED: an N that opens the frame before join (the Name field would send a rename
    // with no player row); a C refused before join (a failed first sign-in could never be retried);
    // a C that opens the menu path before join (the Start path refuses the menu then); a C that
    // opens Profile on Name.
    await boot(); // no onReady: identity is ''
    press('KeyN');
    expect(stackNames(), 'N before join: nothing').toEqual(['world']);
    expect(openRoots(), 'N before join: no root shown').toEqual([]);
    press('KeyC');
    expect(stackNames(), 'C before join: Profile alone over the world').toEqual([
      'world',
      'profileView',
    ]);
    expect(menuShown(), 'C before join: no menu').toBe(false);
    expect(openRoots(), 'C before join: the Profile root').toEqual(['profile']);
    expect(
      byId('claim-overlay').contains(document.activeElement),
      'C before join: focus in Account',
    ).toBe(true);
  });

  // ------------------------------------------------------------------------------------------
  // qf-14: the Controls accelerator (Y opens Options > Controls)
  // ------------------------------------------------------------------------------------------

  it('UIF15C.2 a real Y keypress from a menu last left on Close, on Bag and on Controls ends with the stack world, menuView, controlsView and the menu cursor on menu-root-controls, with Controls alone shown', async () => {
    // WRONG IMPL KILLED: a Y path that still walks ['options', 'controls'] (the pick of `options`
    // is a no-op on the flat root: nothing opens, or the cursor stays on the remembered entry); a
    // path that opens Controls but leaves the cursor on the remembered entry (Close or Bag); a
    // remembered Close cursor that the pick starts from and wraps past (the cursor lands off
    // Controls); a Y that opens no menu beneath the frame.
    await bootReady();
    server(1000);
    // The entry the menu is left on (walked to by Down from wherever the reopen lands).
    const lefts = ['close', 'bag', 'controls'];
    let checked = 0;
    for (const left of lefts) {
      expectBareWorld(`${left}: precondition`);
      press('KeyM');
      for (let i = 0; i < 9 && navActive() !== left; i += 1) press('ArrowDown');
      expect(navActive(), `${left}: precondition: the menu is left on it`).toBe(left);
      press('Backspace');
      expectBareWorld(`${left}: B at the root closed the menu`);

      const e = press('KeyY');
      expect(e.defaultPrevented, `${left}: Y is consumed`).toBe(true);
      expect(stackNames(), `${left}: the menu, then the Controls frame`).toEqual([
        'world',
        'menuView',
        'controlsView',
      ]);
      expect(navActive(), `${left}: the menu cursor is on controls`).toBe('controls');
      expect(menuCursor(), `${left}: and painted on the root row`).toBe('menu-root-controls');
      expect(openRoots(), `${left}: Controls alone is shown`).toEqual(['controls']);
      press('Escape');
      checked += 1;
    }
    expect(checked, 'ANTI-VACUITY: three remembered cursors were driven').toBe(3);
  });

  it('UIF15C.2 over an Ongoing battle Y opens the read-only menu with the cursor on the disabled root Controls row and the in-battle reason on the feedback line, and opens no Controls screen', async () => {
    // WRONG IMPL KILLED: a Y that opens Controls over the battle (the shell is not battle-safe);
    // a Y whose disabled row gives no reason (a dead key with no word); a Y that opens the menu
    // with Controls enabled; a menu not stamped with the battle.
    await bootReady();
    seedWorld(1000);
    putBattle(BATTLE_ID, 1100);
    await flush();
    const BATTLE_BASE = { kind: 'battle', battleId: '101' };
    expect(stack(), 'precondition: the base is the battle').toEqual([BATTLE_BASE]);

    press('KeyY');
    expect(stack(), 'the menu stamped with the battle, no controls frame').toEqual([
      BATTLE_BASE,
      { kind: 'screen', id: 'menuView', overBattle: '101' },
    ]);
    expect(openRoots(), 'nothing opened').toEqual([]);
    expect(navActive()).toBe('controls');
    expect(menuCursor()).toBe('menu-root-controls');
    expect(menuFeedback()).toBe(i18nT('menu.disabled.inBattle'));
    expect(menuFeedback()).not.toBe('');
  });

  it('Y at the world opens Options > Controls directly: the key is consumed, the stack is the world, the menu, then the Controls frame, with the menu on its Options level and its cursor on Controls, Controls alone is shown, a second Y returns to the bare world, and the Y BUTTON key (KeyF) opens nothing [QF14-1-BOOT-OPENS-CONTROLS]', async () => {
    // uif-15c (named intentional change, UIF15C.2): "Options > Controls" in the title is the
    // qf-14 name (the tag below is what filters match); the path is now the root Controls entry.
    // WRONG IMPL KILLED: a Y accelerator that is missing from the shell (the key is dead), one
    // that opens the Help leaf beside it (Help is the root entry above Controls), one that pushes the
    // Controls frame with no menu beneath it (Backspace could never back out into the menu), a
    // menu left on its root (the cursor is not on the leaf), a key that is not prevented, a second
    // Y that re-opens the screen instead of acting as Start, a Y that does not replace another open
    // screen, and the two namespaces mixed up (KeyF is the Y BUTTON; it must not open Controls, and
    // KeyY is the accelerator and must not act as the Y button).
    await bootReady();
    server(1000);
    expectBareWorld('precondition');

    const e = press('KeyY');
    expect(e.defaultPrevented, 'Y: the consumed accelerator is prevented').toBe(true);
    expectLeafOpen(ROW('Y'), 'Y');
    expect(stackNames(), 'Y: the menu, then the Controls frame').toEqual([
      'world',
      'menuView',
      'controlsView',
    ]);
    expect(shownById('controls-overlay'), 'Y: the Controls frame is shown').toBe(true);
    expect(byId('controls-title').textContent, 'Y: with its own title').toBe(
      i18nT('controls.title'),
    );
    expect(shownById('help-overlay'), 'Y: not Help, the leaf above it').toBe(false);

    // A second Y: the accelerator acts as Start from its own screen.
    press('KeyY');
    expectBareWorld('Y twice');

    // Y replaces whatever screen is open.
    press('KeyJ');
    expectLeafOpen(ROW('J'), 'J');
    press('KeyY');
    expectLeafOpen(ROW('Y'), 'Y over the Journal');
    expect(questLogShown(), 'Y over the Journal: the Journal is closed').toBe(false);
    press('Escape');
    expectBareWorld('after Start');

    // The Y button's own key is not the accelerator.
    press('KeyF');
    expectBareWorld('KeyF is the Y button, not the Controls accelerator');
    expect(H.sends, 'no accelerator walks the character').toHaveLength(0);
    expect(H.calls, 'no accelerator sends a reducer call').toEqual([]);
  });

  it('with the Y accelerator remapped to K in the saved table, K opens Options > Controls (and K again closes it) while the old KeyY opens nothing and is left unprevented to the page [QF14-2-REMAP-BOOT]', async () => {
    // WRONG IMPL KILLED: a Y accelerator whose key is hard-coded in the shell (the remap would be
    // cosmetic: KeyY would still open Controls), a remap that adds the new key and keeps the old
    // (both open it), a new key that opens nothing (the saved table is not what the router reads),
    // a stored table that fails to parse once it carries a Y row (every remap is lost on boot), and
    // an old key that is still consumed after the remap (the page would lose its key for nothing).
    const raw = JSON.parse(
      JSON.stringify({ buttons: DEFAULT_BINDINGS.buttons, accels: DEFAULT_BINDINGS.accels }),
    ) as { buttons: Record<string, string[]>; accels: Record<string, string[]> };
    raw.accels.Y = ['KeyK'];
    localStorage.setItem('mr.controls', JSON.stringify({ v: 1, ...raw }));

    await bootReady();
    server(1000);
    expectBareWorld('precondition');

    const old = press('KeyY');
    expectBareWorld('the old key after the remap');
    expect(old.defaultPrevented, 'the freed KeyY is left to the page').toBe(false);

    const e = press('KeyK');
    expect(e.defaultPrevented, 'the new key is consumed').toBe(true);
    expectLeafOpen(ROW('Y'), 'the remapped key');
    press('KeyK');
    expectBareWorld('the remapped key twice');

    // The neighbours kept their keys: J still opens the Journal from the same saved table.
    press('KeyJ');
    expectLeafOpen(ROW('J'), 'J beside the remapped Y');
  });

  it('the Controls screen opened by Y paints the Controls shortcut on its Shortcuts tab as the Y row (label Controls, key Y), apart from the Y button`s own row on the Buttons tab (qf-14)', async () => {
    // WRONG IMPL KILLED: a Shortcuts tab without the Controls row (the player could not rebind the
    // new shortcut), a row labelled with the Y BUTTON's label or keyed with its KeyF (the two
    // namespaces share the id `Y`), a row keyed by a hard-coded letter instead of the live table,
    // and a Buttons tab that lost its own Y row.
    await bootReady();
    server(1000);
    press('KeyY');
    expectLeafOpen(ROW('Y'), 'Y');

    const cells = (key: string): HTMLElement[] =>
      Array.from(document.querySelectorAll<HTMLElement>('#controls-rows [data-nav-key]')).filter(
        (el) => el.getAttribute('data-nav-key') === key,
      );
    const primary = (label: string, key: string): string =>
      i18nTf('controls.slot.primary', { label, key });

    // Buttons tab (the first): Y_0 is the Y BUTTON, on its own key.
    expect(cells('Y_0'), 'the Buttons tab has one Y_0 cell').toHaveLength(1);
    expect(cells('Y_0')[0]?.textContent, 'it is the Y button, KeyF').toBe(
      primary(i18nT('controls.button.y'), 'F'),
    );

    // RB: the Shortcuts tab. Y_0 is now the Controls accelerator, keyed Y.
    press('KeyE');
    expect(stackNames(), 'RB is the screen`s: the stack is unchanged').toEqual([
      'world',
      'menuView',
      'controlsView',
    ]);
    expect(cells('Y_0'), 'the Shortcuts tab has one Y_0 cell').toHaveLength(1);
    expect(cells('Y_0')[0]?.textContent, 'it is the Controls shortcut, key Y').toBe(
      primary('Controls', 'Y'),
    );
    expect(cells('Y_clear'), 'and a Clear cell of its own').toHaveLength(1);
    expect(cells('Y_clear')[0]?.textContent, 'which names the shortcut').toContain('Controls');
  });

  // ------------------------------------------------------------------------------------------
  // qf-14 round 2: a cleared Y, a pre-Y saved table, and Y over a battle
  // ------------------------------------------------------------------------------------------

  /** Controls opened by hand (no accelerator): Start, down to the root Controls entry, A. Leaves
   *  the stack world, menuView, controlsView.
   *  uif-15c (named intentional change, UIF15C.2): Options is gone, so there is no group step.
   *  Was: down to Options, A, down to Controls, A. */
  const openControlsByHand = (): void => {
    press('KeyM');
    expect(stackNames(), 'precondition: Start opened the menu').toEqual(['world', 'menuView']);
    for (let i = 0; i < 8 && navActive() !== 'controls'; i += 1) press('ArrowDown');
    expect(navActive(), 'precondition: the cursor is on Controls').toBe('controls');
    press('Enter');
    expect(stackNames(), 'precondition: Controls opened above the menu').toEqual([
      'world',
      'menuView',
      'controlsView',
    ]);
  };
  /** The text of the open Controls frame's cell `key` (exactly one must exist). */
  const controlsCellText = (key: string): string | null | undefined => {
    const found = Array.from(
      document.querySelectorAll<HTMLElement>('#controls-rows [data-nav-key]'),
    ).filter((el) => el.getAttribute('data-nav-key') === key);
    expect(found, `exactly one ${key} cell`).toHaveLength(1);
    return found[0]?.textContent;
  };
  /** The Shortcuts-tab Controls row's Primary cell for a key text (or none). */
  const controlsRowText = (key: string): string =>
    i18nTf('controls.slot.primary', { label: i18nT('controls.accel.controls'), key });

  it('with the Y accelerator cleared in the saved table, KeyY at the world opens nothing and is left to the page, the Controls screen opened by hand shows the Controls row with no key and KeyY inside it does nothing, and J still opens the Journal [QF14-2-CLEARED-BOOT]', async () => {
    // WRONG IMPL KILLED: a shell that falls back to KeyY when the Y accelerator has no key (a
    // `?? (code === 'KeyY' && bindings.accels.Y.length === 0 ? 'Y' : undefined)` default beside the
    // table: Clear would be cosmetic, KeyY would still open Controls after a reload), a cleared
    // table that fails to parse and resets the player's other remaps, a Controls row that paints
    // the default key instead of the live (empty) slot, and a cleared Y that disturbs a neighbour.
    seedBindings((raw) => {
      raw.accels.Y = [];
    });
    await bootReady();
    server(1000);
    expectBareWorld('precondition');

    const e = press('KeyY');
    expectBareWorld('a cleared Y');
    expect(e.defaultPrevented, 'the unbound KeyY is left to the page').toBe(false);
    expect(H.calls, 'nothing was sent').toEqual([]);

    openControlsByHand();
    press('KeyE'); // RB: the Shortcuts tab
    expect(controlsCellText('Y_0'), 'the Controls row shows no key').toBe(
      controlsRowText(i18nT('controls.slot.none')),
    );
    press('KeyY');
    expect(stackNames(), 'KeyY inside Controls is no Start either').toEqual([
      'world',
      'menuView',
      'controlsView',
    ]);

    press('Escape');
    expectBareWorld('after Start');
    press('KeyJ');
    expectLeafOpen(ROW('J'), 'J beside the cleared Y');
  });

  it('a saved table written before Y existed keeps working: with no Y entry KeyY opens Options > Controls, and when that table gives KeyY to the Journal the Journal keeps it and the Controls accelerator is left unbound, no crash and no reset [QF14-2-MIGRATION-BOOT]', async () => {
    // WRONG IMPL KILLED: a parse that rejects a table with a missing accelerator row and falls back
    // to the defaults (every old remap lost on upgrade), a missing Y row that stays dead instead of
    // taking its default key, a Y that steals KeyY from the Journal (one key, two owners: the
    // player's mapping must win), a Y default applied after the claim so KeyY opens Controls AND
    // the Journal, and a clash that resets the neighbours' remaps.
    // (a) No Y entry at all: the default fills in.
    seedBindings((raw) => {
      delete raw.accels.Y;
    });
    expect(
      Object.hasOwn(JSON.parse(localStorage.getItem('mr.controls') ?? '{}').accels, 'Y'),
      'fixture: the saved table has no Y row',
    ).toBe(false);
    await bootReady();
    server(1000);
    expectBareWorld('(a) precondition');
    const a = press('KeyY');
    expect(a.defaultPrevented, '(a) KeyY is consumed').toBe(true);
    expectLeafOpen(ROW('Y'), '(a) a pre-Y table');
    press('KeyE'); // RB: the Shortcuts tab
    expect(controlsCellText('Y_0'), '(a) the Controls row shows its default key').toBe(
      controlsRowText('Y'),
    );
    press('Escape');
    press('KeyJ');
    expectLeafOpen(ROW('J'), '(a) the neighbours are untouched');

    // (b) Journal holds KeyY in the saved table: it wins, Y is left unbound.
    teardown();
    seedBindings((raw) => {
      delete raw.accels.Y;
      raw.accels.J = ['KeyJ', 'KeyY'];
    });
    await bootReady();
    server(1000);
    expectBareWorld('(b) precondition');
    const b = press('KeyY');
    expect(b.defaultPrevented, '(b) KeyY is consumed').toBe(true);
    expectLeafOpen(ROW('J'), '(b) KeyY stays the Journal`s, not Controls');
    expect(openRoots(), '(b) Controls is not open: the Journal alone is shown').toEqual([
      'questLog',
    ]);
    press('Escape');
    expectBareWorld('(b) after Start');
    press('KeyJ');
    expectLeafOpen(ROW('J'), '(b) the Journal`s primary key still works');
    press('Escape');

    openControlsByHand();
    press('KeyE'); // RB: the Shortcuts tab
    expect(controlsCellText('Y_0'), '(b) the Controls row is left without a key').toBe(
      controlsRowText(i18nT('controls.slot.none')),
    );
    expect(controlsCellText('J_1'), '(b) the Journal keeps its second key').toBe(
      i18nTf('controls.slot.alt', { label: i18nT('controls.accel.journal'), key: 'Y' }),
    );
  });

  it('over an Ongoing battle Y opens the read-only menu above the battle, stamped with it, on its Options level with the cursor on the disabled Controls entry and the in-battle reason on the feedback line, opens no screen, and pressed again with the menu open rebuilds the same state [QF14-1-BOOT-BATTLE]', async () => {
    // WRONG IMPL KILLED: a Y that opens Controls over the battle (the Controls shell is not
    // battle-safe: it would paint under the battle), a Y that stays on the root level (the path's
    // group is not entered), one that opens a menu that is not read-only or not stamped with the
    // battle (the next batch closes it), a dropped reason (a dead key with no word), a second press
    // that pushes a second menu, and a hidden battle.
    await bootReady();
    seedWorld(1000);
    putBattle(BATTLE_ID, 1100);
    await flush();
    const BATTLE_BASE = { kind: 'battle', battleId: '101' };
    expect(stack(), 'precondition: the base is the battle').toEqual([BATTLE_BASE]);
    expect(battleShown(), 'precondition: the battle is on screen').toBe(true);
    const sent = H.sends.length;

    // uif-15c (named intentional change, UIF15C.2): Options is gone, so the read-only menu paints
    // the ROOT row `menu-root-controls` under the root title with no crumb. Was: the cursor id
    // `menuOptions-root-controls`, the Options level title and the crumb [Menu].
    const expectOptionsMenu = (label: string): void => {
      expect(stack(), `${label}: the battle base, the menu stamped with it`).toEqual([
        BATTLE_BASE,
        { kind: 'screen', id: 'menuView', overBattle: '101' },
      ]);
      expect(menuShown(), `${label}: the menu is open`).toBe(true);
      expect(openRoots(), `${label}: no screen opened over the battle`).toEqual([]);
      expect(battleShown(), `${label}: the battle stays shown`).toBe(true);
      expect(navActive(), `${label}: the cursor is on controls`).toBe('controls');
      expect(menuCursor(), `${label}: and the menu paints it on the root`).toBe(
        'menu-root-controls',
      );
      expect(menuTitle(), `${label}: the root title`).toBe(i18nT('menu.title'));
      expect(menuCrumbs(), `${label}: and no crumb`).toEqual([]);
      expect(menuFeedback(), `${label}: the in-battle reason`).toBe(
        i18nT('menu.disabled.inBattle'),
      );
    };

    const e = press('KeyY');
    expect(e.defaultPrevented, 'Y: the consumed accelerator is prevented').toBe(true);
    expectOptionsMenu('Y');
    press('KeyY');
    expectOptionsMenu('Y again');
    press('Escape');
    expect(stack(), 'Start returns to the bare battle').toEqual([BATTLE_BASE]);
    expect(battleShown(), 'the battle is still shown after the menu closes').toBe(true);
    expect(H.sends.length, 'nothing walked over the battle').toBe(sent);
    expect(H.calls, 'no reducer call was made').toEqual([]);
  });
});
