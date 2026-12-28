// @vitest-environment happy-dom
/**
 * main.input.test.ts: the booted keyboard path through main.ts (ctl-1, CTL1.1 to CTL1.4).
 *
 * The router, the keyboard source and the binding table are proven in their own pure
 * suites. This file proves the SHELL: that main.ts actually routes key events through them.
 * Every case dispatches real KeyboardEvents at the real keydown/keyup/blur/visibilitychange
 * listeners of a freshly imported main.ts and reads the observable result: the intents sent
 * to the (stubbed) enqueueMove reducer, `defaultPrevented`, and which overlay is shown.
 *
 * Harness: main.boot.test.ts's pattern, copied (vi.resetModules + a fresh import per test,
 * recorded window/document listeners detached in afterEach, one controllable clock, a
 * controllable rAF, a stubbed wasm pkg and SDK connection), with ONE delta: the real
 * client/index.html shell is mounted before main.ts imports, so the real overlay views
 * exist (the PvP and rename overlays are subjects of these tests). The renderer stub
 * appends a focusable canvas, as main.a11yFocus.test.ts does.
 *
 * Positions: the stubbed apply_move is game-core's rule (a Step moves one tile, North is y - 1;
 * a press sends a Face, which turns a character not facing that way in place and steps one that
 * does). Each test seeds the character at (2, 6) and acks every send with the tile the predictor
 * already holds, so a reconcile never diverges and the only intents sent are the ones the input
 * path issues. A case whose subject is not the turn seeds the row facing the pressed direction,
 * so its press steps.
 *
 * The contract proven here: the keyboard feeds the router through one binding table; two keys
 * of one direction are refcounted (the walk ends when the last is released); Ctrl/Alt/Meta
 * chords belong to the browser (no hotkey, no movement, no preventDefault) yet a chorded
 * keyup still releases; a key a text field or native button owns is not routed or prevented
 * (also on the key-repeat path); blur and a hidden visibilitychange release every held key;
 * a consumed D-pad or Space press is prevented, an unbound key is not.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  clock,
  datedMoveWasmFakes,
  frame,
  ladderWasmFakes,
  mountIndexHtmlShell,
  raf,
  stubRaf,
  telemetryMock,
} from '../test-util/mainBootHarness';
import type { Connection, ConnectionOptions } from './net/connection';
import { SHELL_CONFIG_GLOBAL, type ShellDocument } from './net/shellDocument';
import type {
  StoreBattle,
  StoreBattleMonster,
  StoreMonsterPub,
  StoreNpcRow,
  StoreTacticalBattle,
  StoreTradeSession,
} from './net/store';
import { HOLD_COMMIT_MS } from './prediction/heldKeys';
import type { NavInput } from './ui/nav';

/** ts-3: one `my_trade_session` row, both sides empty and unconfirmed (revision 1). */
function inputSession(sessionId: bigint, opener: string, partner: string): StoreTradeSession {
  return {
    sessionId,
    opener,
    partner,
    openerOffer: { monsterIds: [], items: [], currency: 0n, cards: [] },
    partnerOffer: { monsterIds: [], items: [], currency: 0n, cards: [] },
    openerConfirmed: false,
    partnerConfirmed: false,
    revision: 1n,
    createdAtMs: 900n,
  };
}

interface Sent {
  readonly input: { readonly tag: string; readonly value?: { readonly tag: string } };
  readonly seq: bigint;
  readonly resolve: () => void;
  readonly reject: (err: unknown) => void;
}

const H = vi.hoisted(() => ({
  identity: 'ab'.repeat(32),
  connectOpts: null as ConnectionOptions | null,
  /** Every enqueueMove the client issued, with its promise controls. */
  sends: [] as Sent[],
  /** What the connection stub's `sessionState()` answers. Reset to 'hidden' by every boot, so
   *  only a case that sets it sees a session terminal (ctl-2's CTL2-3-BOOT-SESSION). */
  sessionState: 'hidden' as string,
  /** How many times main.ts asked the connection stub to `reconnectNow` (the session terminal's
   *  Retry) and to `continueAnonymously` (its confirmed Yes). Both reset to 0 by every boot. */
  reconnects: 0,
  continues: 0,
  /** The name of every reducer called other than enqueueMove, oldest first (ctl-2 asserts on
   *  `talk`). Reset by every boot. */
  calls: [] as string[],
  /** The screen-adapter table main.ts's host reads: a mutable copy of the real one, re-made by the
   *  module mock below on every fresh import, so a ctl-7c case can swap ONE frame's adapter. */
  adapters: {} as Record<string, unknown>,
  /** ctl-10a: every reducer call other than enqueueMove with the exact argument object it got,
   *  oldest first (talk's npcEntityId, healParty's locationId). Reset by every boot. */
  callArgs: [] as Array<{ name: string; args: unknown }>,
  /** ctl-10a: every call main.ts made to the wasm `interact_candidates_coded` export, with its
   *  arguments verbatim, oldest first. Reset by every boot. */
  interactCalls: [] as unknown[][],
  /** ctl-10a: what the stubbed export answers. The stub IS the interaction rule (CTL10A.1): each
   *  case installs its own through `useRule`. Reset to "no candidate" by every boot. */
  interact: ((..._args: unknown[]) => []) as (...args: unknown[]) => unknown,
  /** What the connection stub's `linkFrozen()` answers. Reset to false by every boot, so only
   *  the case that sets it sees a frozen link. */
  frozen: false,
  /** ctl-11a: the EvolutionView instance main.ts built (recorded by the transparent subclass in the
   *  module mock below). The Evolution screen has no key, so CTL3-3-BOOT-HIDE-ALL opens it through
   *  the view's own `show()`. Reset to null by every boot. */
  evolution: null as { show(): void; hide(): void } | null,
  /** uif-4 (named fixture change): when not null, the `talk` reducer rejects with exactly this value
   *  (the world-send rejection UIF4.5 reads). Reset to null by every boot. */
  rejectTalk: null as unknown,
}));

// wasm pkg: every name main.ts imports. apply_move is game-core's movement rule on an open grid:
// `Step(d)` turns to `d` and moves one tile; `Face(d)` for a character not facing `d` turns it in
// place (same tile, Idle, stamped); `Face(d)` for a character already facing `d` is exactly
// `Step(d)` (one shared step path). `Jump` only stamps the jump.
// The interact export is a recording stub driven by `H.interact`.
vi.mock('../../client-wasm/pkg/client_wasm.js', () => {
  const SIDE = 8;
  const grid = (v: boolean): boolean[] => Array.from({ length: SIDE * SIDE }, () => v);
  const DELTA: Record<string, [number, number]> = {
    North: [0, -1],
    South: [0, 1],
    East: [1, 0],
    West: [-1, 0],
  };
  const apply_move = (
    state: { pos: { x: number; y: number }; facing: string },
    input: 'Jump' | { Step: string } | { Face: string },
    now: number,
  ) => {
    const stamp = Math.floor(now);
    if (input === 'Jump') return { ...state, action: 'Jumping', move_started_at: stamp };
    // A Face of a direction the character does not face is a turn in place.
    if ('Face' in input && state.facing !== input.Face) {
      return { ...state, facing: input.Face, action: 'Idle', move_started_at: stamp };
    }
    // Step(d), and Face(d) while already facing d: the one step path.
    const dir = 'Face' in input ? input.Face : input.Step;
    const [dx, dy] = DELTA[dir];
    return {
      ...state,
      facing: dir,
      action: 'Walking',
      pos: { x: state.pos.x + dx, y: state.pos.y + dy },
      move_started_at: stamp,
    };
  };
  return {
    apply_move,
    ...datedMoveWasmFakes(apply_move),
    ...ladderWasmFakes(),
    deletion_grace_ms_default: () => 1n,
    party_size: () => 3,
    party_slot_none: () => 255,
    protocol_version: () => 1,
    content_version: () => 1,
    // qf-3: named fixture change — the care-readiness export the Monsters frame's view model asks
    // per own monster (`-> i64` crosses as a BigInt; 0n = ready), so a case that opens the box
    // with a monster in the store does not throw on a missing export.
    care_remaining_ms: () => 0n,
    max_trade_monsters_per_side: () => 64,
    talk_range: () => 2,
    // ctl-10a: named fixture change — the new interact export
    interact_candidates_coded: (...args: unknown[]) => {
      H.interactCalls.push(args);
      return H.interact(...args);
    },
    predict_move: () => ({}),
    predict_tick: () => ({}),
    set_active_zone: () => undefined,
    start: () => undefined,
    step_ms: () => 200,
    zone_map: (zoneId: number) => ({
      zone_id: zoneId,
      width: SIDE,
      height: SIDE,
      walkable: grid(true),
      grass: grid(false),
      warps: [],
    }),
    // bt-17 (named fixture change, BT17.1): with the 1v1 view purged, a battle the player can SEE is
    // a tactical one, so the cases below that assert a shown battle seed a Deploying tactical row and
    // the deploy panel is the shown owner. The panel's slot count is read through the lazily bound
    // tactics rules port (`tactics_deploy_slots(mapId)`), which refuses a pkg missing any of its
    // exports: these are main.dispatch.test.ts's minimal shapes (three spawn cells, three deploy
    // slots, an auto-pass forfeit of 4); nothing here reads anything past the deploy panel.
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
  };
});

// The connection: capture the options, expose reducers whose enqueueMove promise the test
// settles by hand (`answerSends`; a call nobody answers stays unsettled and counts against the
// sender's caps on unsettled calls). Every other reducer resolves immediately.
vi.mock('./net/connection', () => {
  const reducers = new Proxy(
    {},
    {
      get: (_t, name) => {
        if (name === 'enqueueMove') {
          return (args: { input: Sent['input']; seq: bigint }) =>
            new Promise<void>((resolve, reject) => {
              H.sends.push({ input: args.input, seq: args.seq, resolve, reject });
            });
        }
        // ctl-10a: named fixture change — the argument object is recorded too.
        return (args: unknown) => {
          H.calls.push(String(name));
          H.callArgs.push({ name: String(name), args });
          if (name === 'talk' && H.rejectTalk !== null) return Promise.reject(H.rejectTalk);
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
    linkFrozen: () => H.frozen,
    worldScope: () => ({ own: null, zones: [], settled: false }),
    continueAnonymously: () => {
      H.continues += 1;
    },
    sessionState: () => H.sessionState,
    startSignIn: () => undefined,
    reconnectNow: () => {
      H.reconnects += 1;
    },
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

// The screen-adapter table: the real module with SCREEN_ADAPTERS replaced by a mutable copy of
// itself (every entry the same legacy adapter, so nothing changes until a case swaps one).
vi.mock('./ui/screens/index', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./ui/screens/index')>();
  H.adapters = { ...actual.SCREEN_ADAPTERS };
  return { ...actual, SCREEN_ADAPTERS: H.adapters };
});

// ctl-11a (named fixture change): the Evolution screen lost its only key (E is RB now) and no menu
// entry opens it, so CTL3-3-BOOT-HIDE-ALL needs another way to show the real view. This is the REAL
// EvolutionView, subclassed transparently to record the instance main.ts constructs; no behaviour
// of the view changes, so every other case in this file is unaffected.
vi.mock('./ui/evolutionView', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./ui/evolutionView')>();
  class RecordingEvolutionView extends actual.EvolutionView {
    constructor(...args: ConstructorParameters<typeof actual.EvolutionView>) {
      super(...args);
      H.evolution = this;
    }
  }
  return { ...actual, EvolutionView: RecordingEvolutionView };
});

// The renderer: init(mount) appends a focusable canvas so main.ts can resolve its world
// focus target (main.a11yFocus.test.ts's delta 2).
vi.mock('./render/world', () => {
  class WorldRenderer {
    init(mount: HTMLElement): Promise<void> {
      const canvas = document.createElement('canvas');
      canvas.setAttribute('tabindex', '0');
      canvas.setAttribute('role', 'application');
      mount.appendChild(canvas);
      return Promise.resolve();
    }
    setMap(): void {}
    render(): void {}
    resize(): void {}
    // ctl-10a: named fixture change — the identity mapping (was a constant origin), so the chip's
    // position names the world anchor main.ts handed it (CTL10A-3-BOOT-CHIP-ANCHOR). No other case
    // reads a position.
    screenFor(p: { x: number; y: number }): { x: number; y: number } {
      return { x: p.x, y: p.y };
    }
    clear(): void {}
    destroy(): void {}
    get viewCount(): number {
      return 0;
    }
  }
  return { WorldRenderer };
});

// --- harness ------------------------------------------------------------------------------
interface Recorded {
  readonly target: EventTarget;
  readonly type: string;
  readonly handler: EventListenerOrEventListenerObject | null;
  readonly options?: boolean | AddEventListenerOptions;
}
let recorded: Recorded[] = [];
const restorers: Array<() => void> = [];

/** Record module-scope listeners so afterEach can detach them; otherwise keydown handlers
 *  from earlier module generations stack up and double-send. */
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

async function boot(): Promise<void> {
  H.connectOpts = null;
  H.sends = [];
  H.sessionState = 'hidden';
  H.reconnects = 0;
  H.continues = 0;
  H.calls = [];
  H.callArgs = [];
  H.interactCalls = [];
  H.interact = () => [];
  H.frozen = false;
  H.evolution = null;
  H.rejectTalk = null;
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
type Dir = 'North' | 'South' | 'East' | 'West';
/** Deliver one authoritative batch: own player + character row at clock `t`. The row faces
 *  `s.facing` (East when omitted). */
function server(t: number, s: { x: number; y: number; ack: number; facing?: Dir }): void {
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
      tileX: s.x,
      tileY: s.y,
      facing: s.facing ?? 'East',
      action: 'Idle',
      moveStartedAtMs: 0n,
      ackedSeq: BigInt(s.ack),
      writtenAtMs: 0n,
      held: false,
    },
    t,
  );
  opts.store.flushBatch();
}

/** Ack everything sent so far, the character standing where the predictor already put it.
 *  Only valid for North-only walks from (2, 6) in which every send moves a tile (a Step, or a
 *  Face from a character already facing North): after n sends it stands at (2, 6 - n). The row
 *  faces `facing` (East when omitted); a walk whose next press must step passes 'North'. */
function ackAllNorth(t: number, startY = 6, facing: Dir = 'East'): void {
  const n = H.sends.length;
  server(t, { x: 2, y: startY - n, ack: n, facing });
}

interface FireOpts {
  readonly target?: EventTarget;
  readonly init?: KeyboardEventInit;
}
/** Dispatch one cancelable, bubbling key event at clock `t` and return it. Default target is
 *  `window` (where main.ts listens); a DOM target bubbles up to it. */
function fire(type: 'keydown' | 'keyup', code: string, t: number, o: FireOpts = {}): KeyboardEvent {
  clock.t = t;
  const event = new KeyboardEvent(type, { code, bubbles: true, cancelable: true, ...o.init });
  (o.target ?? window).dispatchEvent(event);
  return event;
}

/** One send as text: a Step reads as its direction ('North'), a Jump as 'Jump', and a Face as
 *  'Face:' + its direction ('Face:North'), so a list tells the three inputs apart. */
const step = (s: Sent): string | undefined => {
  if (s.input.tag === 'Step') return s.input.value?.tag;
  if (s.input.tag === 'Face') return `Face:${s.input.value?.tag}`;
  return s.input.tag;
};
const dirs = (): Array<string | undefined> => H.sends.map(step);

/** Answer every enqueueMove call made so far as a server that accepted it: each promise resolves
 *  and the sender's own handler runs, so no call sent before this counts against the caps on
 *  unsettled calls (two Steps, three inputs). */
async function answerSends(): Promise<void> {
  for (const s of H.sends) s.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

/** The DEV hook's read-only predicted own tile (shell/devHooks `snapshot().ownPredictedTile`). */
const predictedTile = (): { x: number; y: number } | null =>
  (
    window as unknown as { __game: () => { ownPredictedTile: { x: number; y: number } | null } }
  ).__game().ownPredictedTile;

const overlayShown = (id: string): boolean => {
  const el = document.getElementById(id);
  if (el === null) throw new Error(`#${id} is not in the shell`);
  return el.style.display !== 'none';
};
const pvpShown = (): boolean => overlayShown('pvp-challenge-overlay');
const renameShown = (): boolean => overlayShown('rename-overlay');

function setVisibility(state: 'hidden' | 'visible'): void {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
}

describe('main.ts keyboard routing (runtime)', { sequential: true }, () => {
  afterEach(() => {
    for (const r of recorded) r.target.removeEventListener(r.type, r.handler, r.options);
    recorded = [];
    while (restorers.length > 0) restorers.pop()?.();
    delete (document as unknown as { visibilityState?: unknown }).visibilityState;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    raf.cb = null;
    document.body.replaceChildren();
  });

  it('CTL1-1-BOOT-JUMP: Space at the world sends exactly one Jump and is prevented; Space on a focused button sends nothing and is left alone', async () => {
    // WRONG IMPL KILLED: a router that takes Space everywhere (a focused button never
    // activates), one that ignores the target (the focused-button Space regression), one that
    // jumps on the up edge or on every repeat, and one that forgets preventDefault (the page
    // scrolls).
    await bootReady();
    server(1000, { x: 2, y: 6, ack: 0 });

    const button = document.createElement('button');
    document.body.appendChild(button);
    button.focus();
    const onButton = fire('keydown', 'Space', 1000, { target: button });
    expect(H.sends, 'Space on a focused <button> must not jump').toHaveLength(0);
    expect(onButton.defaultPrevented, 'native activation must stay uncancelled').toBe(false);
    fire('keyup', 'Space', 1005, { target: button });
    expect(H.sends).toHaveLength(0);
    button.remove();
    document.body.focus();

    // Control: the very same key at the world jumps, so the button case above was not
    // silent for an unrelated reason.
    const atWorld = fire('keydown', 'Space', 1020);
    expect(dirs()).toEqual(['Jump']);
    expect(atWorld.defaultPrevented).toBe(true);
    // OS key-repeat and the keyup add no further jump.
    fire('keydown', 'Space', 1040, { init: { repeat: true } });
    fire('keyup', 'Space', 1060);
    expect(dirs(), 'exactly one Jump for one press').toEqual(['Jump']);
  });

  it('CTL1-1-BOOT-RELEASE: blur and a hidden visibilitychange release every held key; a visible visibilitychange releases nothing', async () => {
    // WRONG IMPL KILLED: no visibilitychange listener at all (the new behaviour), a listener
    // that releases on any visibilitychange (tab-switch back would drop a real hold), a
    // release that clears the shell's held set but not the router/source (the next press
    // would be eaten as a duplicate), and a blur that releases nothing.
    // Counts are snapshotted before each action: growth / no growth across an action is the
    // contract. The server is acked at the tile the predictor holds (start y = 7 leaves room
    // for the handful of North steps this walk can issue).
    // The row faces North (every batch here does), so each W press is a Face that steps exactly
    // as a Step does and the ackAllNorth arithmetic holds; the subject is the release, not the
    // turn.
    // Timing: a press or a Step takes a 200 ms slot, and a held key's next Step goes on the first
    // frame at or after the slot's end, once a frame has drawn the avatar. Each "no growth" check
    // runs a frame on that slot end, with fewer than two Steps unanswered, so a key still held
    // WOULD send there.
    const Y0 = 7;
    await bootReady();
    server(1000, { x: 2, y: Y0, ack: 0, facing: 'North' });
    fire('keydown', 'KeyW', 1000);
    // np-c2 (named intentional change): the press sends a Face of North (the continuation sends
    // stay Steps). Was: ['North'].
    expect(dirs()).toEqual(['Face:North']);
    ackAllNorth(1050, Y0, 'North');

    // Control: a VISIBLE visibilitychange keeps the hold alive, so the continuation fires on the
    // frame at the press's slot end (1200).
    setVisibility('visible');
    const beforeVisible = H.sends.length;
    document.dispatchEvent(new Event('visibilitychange', { bubbles: true }));
    frame(1160);
    frame(1200);
    expect(H.sends.length, 'visible visibilitychange must not release').toBeGreaterThan(
      beforeVisible,
    );
    ackAllNorth(1210, Y0, 'North');

    // Hidden: everything is released, the walk stops. The Step's slot ends at 1400, so a
    // still-held key WOULD send on that frame.
    const beforeHidden = H.sends.length;
    setVisibility('hidden');
    document.dispatchEvent(new Event('visibilitychange', { bubbles: true }));
    setVisibility('visible');
    ackAllNorth(1300, Y0, 'North');
    frame(1310);
    frame(1400);
    expect(H.sends.length, 'hidden visibilitychange must stop the continuation').toBe(beforeHidden);

    // The release reset the router and the source: a fresh press steps again (its slot runs
    // 1500 to 1700), then holds.
    fire('keydown', 'KeyW', 1500);
    expect(H.sends.length, 'a fresh press after the release steps').toBe(beforeHidden + 1);
    ackAllNorth(1550, Y0, 'North');
    await answerSends();
    const beforeContinuation = H.sends.length;
    frame(1660);
    frame(1700);
    expect(H.sends.length, 'control: the fresh hold continues').toBeGreaterThan(beforeContinuation);
    ackAllNorth(1710, Y0, 'North');

    // Blur releases too: the Step's slot ends at 1900.
    const beforeBlur = H.sends.length;
    window.dispatchEvent(new Event('blur'));
    ackAllNorth(1750, Y0, 'North');
    frame(1800);
    frame(1900);
    expect(H.sends.length, 'blur must stop the continuation').toBe(beforeBlur);
  });

  it('CTL1-2-BOOT-REFCOUNT: holding W while pressing and releasing ArrowUp keeps walking north until W is released', async () => {
    // WRONG IMPL KILLED: the ArrowUp keyup releasing North (today's defect, KEY_DIR keyed by
    // direction), a router that releases on the first up, and one that never releases (the
    // walk would not stop when W finally lets go).
    // The row faces North, so the W press is a Face that steps exactly as a Step does and the
    // ackAllNorth arithmetic holds; the subject is the refcount, not the turn.
    await bootReady();
    server(1000, { x: 2, y: 6, ack: 0, facing: 'North' });
    fire('keydown', 'KeyW', 1000);
    // np-c2 (named intentional change): the press sends a Face of North. Was: ['North'].
    expect(dirs()).toEqual(['Face:North']);
    fire('keydown', 'ArrowUp', 1005);
    // np-c2 (named intentional change): the one send is the press's Face. Was: ['North'].
    expect(dirs(), 'a second key of a held direction sends nothing').toEqual(['Face:North']);
    fire('keyup', 'ArrowUp', 1020);
    ackAllNorth(1050, 6, 'North');

    // W has been held past the commit threshold. A frame draws the avatar; the press's slot
    // ends at 1200 and each Step's slot 200 ms after the one before, so the frames on those ends
    // send the continuation Steps.
    frame(1160);
    frame(1200);
    // np-c2 (named intentional change): the press's Face, then the continuation's Step. Was:
    // ['North', 'North'].
    expect(dirs(), 'W is still held, so the walk continues').toEqual(['Face:North', 'North']);
    ackAllNorth(1210, 6, 'North');
    frame(1400);
    expect(dirs(), 'and keeps continuing while W stays down').toHaveLength(3);
    ackAllNorth(1410, 6, 'North');
    // Every call answered: a W still held would send its next Step on the frame at 1600.
    await answerSends();

    fire('keyup', 'KeyW', 1420);
    frame(1600);
    frame(1800);
    expect(dirs(), 'W released: no further North').toHaveLength(3);
  });

  it('CTL1-3-BOOT-CTRL-P: a Ctrl, Alt or Meta chord opens nothing, moves nothing and is left to the browser; the bare key still works', async () => {
    // WRONG IMPL KILLED: no chord filter (Ctrl+P opens PvP and swallows the browser's print,
    // Ctrl+W steps and is cancelled, Alt+Space jumps), a filter only on movement, and one
    // only on hotkeys.
    await bootReady();
    server(1000, { x: 2, y: 6, ack: 0 });
    expect(pvpShown(), 'precondition: PvP starts hidden').toBe(false);
    expect(renameShown(), 'precondition: rename starts hidden').toBe(false);

    let t = 1000;
    const next = (): number => {
      t += 10;
      return t;
    };
    for (const flag of ['ctrlKey', 'altKey', 'metaKey'] as const) {
      for (const code of ['KeyP', 'KeyN']) {
        const e = fire('keydown', code, next(), { init: { [flag]: true } });
        expect(e.defaultPrevented, `${flag}+${code} must reach the browser`).toBe(false);
        fire('keyup', code, next(), { init: { [flag]: true } });
      }
      expect(pvpShown(), `${flag}+P must not open PvP`).toBe(false);
      expect(renameShown(), `${flag}+N must not open rename`).toBe(false);
    }

    const ctrlW = fire('keydown', 'KeyW', next(), { init: { ctrlKey: true } });
    expect(ctrlW.defaultPrevented, 'Ctrl+W (close tab) must not be cancelled').toBe(false);
    fire('keyup', 'KeyW', next(), { init: { ctrlKey: true } });
    const altSpace = fire('keydown', 'Space', next(), { init: { altKey: true } });
    expect(altSpace.defaultPrevented).toBe(false);
    fire('keyup', 'Space', next(), { init: { altKey: true } });
    const metaArrow = fire('keydown', 'ArrowUp', next(), { init: { metaKey: true } });
    expect(metaArrow.defaultPrevented).toBe(false);
    fire('keyup', 'ArrowUp', next(), { init: { metaKey: true } });
    expect(H.sends, 'no chord may step or jump').toHaveLength(0);

    // Control: the bare key opens PvP in this very state, so the hidden overlay above is
    // the chord filter's doing and not a harness that cannot open it.
    fire('keydown', 'KeyP', next());
    expect(pvpShown(), 'bare KeyP must open PvP').toBe(true);
  });

  it('CTL1-3-BOOT-PREVENT: preventDefault is called for consumed D-pad edges (held, repeated or gated) and never for unbound keys or chords', async () => {
    // WRONG IMPL KILLED: preventDefault on every key (an unbound key's default is
    // swallowed), none on repeat or under an overlay (the page scrolls under a held arrow),
    // and preventDefault on a chord.
    // The row faces North, so the W press is a Face that steps; the subject is preventDefault.
    await bootReady();
    server(1000, { x: 2, y: 6, ack: 0, facing: 'North' });

    const w = fire('keydown', 'KeyW', 1000);
    expect(w.defaultPrevented, 'a consumed D-pad press is prevented').toBe(true);
    // np-c2 (named intentional change): the press sends a Face of North. Was: ['North'].
    expect(dirs()).toEqual(['Face:North']);
    const repeat = fire('keydown', 'KeyW', 1020, { init: { repeat: true } });
    expect(repeat.defaultPrevented, 'an OS repeat of a D-pad key is still prevented').toBe(true);
    fire('keyup', 'KeyW', 1040);

    const z = fire('keydown', 'KeyZ', 1060);
    expect(z.defaultPrevented, 'an unbound key is not prevented').toBe(false);
    fire('keyup', 'KeyZ', 1070);
    const tab = fire('keydown', 'Tab', 1080);
    expect(tab.defaultPrevented, 'Tab (reserved) is not prevented').toBe(false);
    fire('keyup', 'Tab', 1085);
    const ctrlD = fire('keydown', 'KeyD', 1090, { init: { ctrlKey: true } });
    expect(ctrlD.defaultPrevented, 'a chord is not prevented').toBe(false);
    fire('keyup', 'KeyD', 1095, { init: { ctrlKey: true } });
    // np-c2 (named intentional change): the bare W's one send is its Face. Was: ['North'].
    expect(dirs(), 'only the bare W stepped').toEqual(['Face:North']);

    // Gated: with an overlay open the D-pad press is still consumed (no page scroll) but
    // sends nothing.
    fire('keydown', 'KeyP', 1100);
    expect(pvpShown(), 'precondition: PvP is open').toBe(true);
    const gated = fire('keydown', 'ArrowDown', 1120);
    expect(gated.defaultPrevented, 'a D-pad press under an overlay is prevented').toBe(true);
    // np-c2 (named intentional change): the one send is still the bare W's Face. Was: ['North'].
    expect(dirs(), 'and moves nothing').toEqual(['Face:North']);
    fire('keyup', 'ArrowDown', 1140);
  });

  it('CTL1-4-BOOT-INPUT: a movement key or Space typed into a text field, select or textarea moves nothing and is not prevented', async () => {
    // WRONG IMPL KILLED: the router ignoring the event target (typing "w" into a field walks
    // the character and eats the character), ownership applied to the window only, and a
    // field-owned keyup that is mistaken for a release of a world key.
    // The row faces North, so the world W press is a Face that steps; the subject is ownership.
    await bootReady();
    server(1000, { x: 2, y: 6, ack: 0, facing: 'North' });
    expect(pvpShown() || renameShown(), 'precondition: no overlay is open').toBe(false);

    const input = document.createElement('input');
    input.type = 'text';
    document.body.appendChild(input);
    input.focus();
    expect(document.activeElement, 'precondition: the input has focus').toBe(input);

    const w = fire('keydown', 'KeyW', 1000, { target: input });
    expect(w.defaultPrevented, 'typing w must not be cancelled').toBe(false);
    fire('keyup', 'KeyW', 1010, { target: input });
    const space = fire('keydown', 'Space', 1020, { target: input });
    expect(space.defaultPrevented, 'typing a space must not be cancelled').toBe(false);
    fire('keyup', 'Space', 1030, { target: input });
    expect(H.sends, 'nothing typed in a field may move or jump').toHaveLength(0);

    const select = document.createElement('select');
    const textarea = document.createElement('textarea');
    document.body.append(select, textarea);
    for (const [target, code] of [
      [select, 'ArrowLeft'],
      [textarea, 'KeyD'],
    ] as const) {
      const e = fire('keydown', code, 1040, { target });
      expect(e.defaultPrevented, `${target.tagName} ${code}`).toBe(false);
      fire('keyup', code, 1050, { target });
    }
    expect(H.sends).toHaveLength(0);

    // Control: the same keys on the world (focus left the field) do move and jump.
    input.remove();
    select.remove();
    textarea.remove();
    document.body.focus();
    const atWorld = fire('keydown', 'KeyW', 1100);
    expect(atWorld.defaultPrevented).toBe(true);
    // np-c2 (named intentional change): the world W press sends a Face of North. Was: ['North'].
    expect(dirs()).toEqual(['Face:North']);
    fire('keyup', 'KeyW', 1110);
    fire('keydown', 'Space', 1120);
    // np-c2 (named intentional change): the W press's Face, then the Jump. Was: ['North', 'Jump'].
    expect(dirs()).toEqual(['Face:North', 'Jump']);
  });

  it('a keydown whose keyup is lost does not leave the key held: down, down again, up ends the walk', async () => {
    // WRONG IMPL KILLED: a source that counts the second non-repeat down as a second holder
    // (the one up that follows would leave the direction held forever).
    // The row faces North, so each W press is a Face that steps exactly as a Step does and the
    // ackAllNorth arithmetic holds; the subject is the lost keyup, not the turn.
    await bootReady();
    server(1000, { x: 2, y: 6, ack: 0, facing: 'North' });
    fire('keydown', 'KeyW', 1000);
    ackAllNorth(1005, 6, 'North');
    fire('keydown', 'KeyW', 1010, { init: { repeat: false } }); // the first keyup was lost
    // np-c2 (named intentional change): each of the two presses sends a Face of North. Was:
    // ['North', 'North'].
    expect(dirs(), 'the re-press is a fresh press and steps at once').toEqual([
      'Face:North',
      'Face:North',
    ]);
    ackAllNorth(1015, 6, 'North');
    const sentBeforeUp = H.sends.length;
    expect(sentBeforeUp, 'the walk started').toBeGreaterThan(0);
    fire('keyup', 'KeyW', 1020);
    frame(1300);
    frame(1500);
    expect(H.sends.length, 'one keyup must end the hold').toBe(sentBeforeUp);
  });

  it('a key released while an overlay owns the screen is not left held', async () => {
    // WRONG IMPL KILLED: dropping the keyup because an overlay (or a focused field inside
    // it) is up, so the direction's count stays 1 and a LATER release of another key of that
    // direction no longer ends the walk.
    // The row faces North, so each press is a Face that steps exactly as a Step does and the
    // ackAllNorth arithmetic holds; the subject is the release under an overlay, not the turn.
    await bootReady();
    server(1000, { x: 2, y: 6, ack: 0, facing: 'North' });
    fire('keydown', 'KeyW', 1000);
    // np-c2 (named intentional change): the press sends a Face of North. Was: ['North'].
    expect(dirs()).toEqual(['Face:North']);
    ackAllNorth(1005, 6, 'North');

    fire('keydown', 'KeyN', 1010);
    expect(renameShown(), 'precondition: the rename overlay opened').toBe(true);
    await vi.waitFor(
      () => {
        if (document.activeElement?.tagName !== 'INPUT') throw new Error('focus not in field yet');
      },
      { timeout: 2_000, interval: 5 },
    );
    const field = document.activeElement as HTMLElement;
    fire('keyup', 'KeyW', 1020, { target: field });
    fire('keydown', 'Escape', 1030);
    expect(renameShown(), 'precondition: the rename overlay closed').toBe(false);

    // Nothing is held now: a fresh ArrowUp tap steps once and does not keep walking.
    fire('keydown', 'ArrowUp', 1100);
    // np-c2 (named intentional change): both presses send a Face of North. Was:
    // ['North', 'North'].
    expect(dirs(), 'a fresh press steps').toEqual(['Face:North', 'Face:North']);
    fire('keyup', 'ArrowUp', 1120);
    ackAllNorth(1130, 6, 'North');
    frame(1400);
    frame(1600);
    expect(dirs(), 'the tap must not continue: North has no holder left').toHaveLength(2);
  });

  it('a blur resets the router as well: press, blur, press, release ends the walk', async () => {
    // WRONG IMPL KILLED: a release-all that clears the shell's held set and the source but
    // not the router's counts (the pre-blur press stays counted, so the one release after the
    // post-blur press leaves the direction held forever).
    // The row faces North, so each W press is a Face that steps exactly as a Step does and the
    // ackAllNorth arithmetic holds; the subject is the blur, not the turn.
    await bootReady();
    server(1000, { x: 2, y: 6, ack: 0, facing: 'North' });
    fire('keydown', 'KeyW', 1000);
    ackAllNorth(1005, 6, 'North');
    window.dispatchEvent(new Event('blur'));
    fire('keydown', 'KeyW', 1100);
    ackAllNorth(1105, 6, 'North');
    fire('keyup', 'KeyW', 1110);
    const sent = H.sends.length;
    expect(sent, 'the post-blur press stepped').toBeGreaterThan(1);
    frame(1400);
    ackAllNorth(1410, 6, 'North');
    frame(1600);
    expect(H.sends.length, 'the release after the blur must end the walk').toBe(sent);
  });

  it('a keyup carrying Meta or Ctrl still releases the key it presses up', async () => {
    // WRONG IMPL KILLED: a keyup handler that drops chorded events (macOS reports Cmd while
    // a key is released; the direction would stay held and the character walk on).
    // The row faces North, so each W press is a Face that steps exactly as a Step does and the
    // ackAllNorth arithmetic holds; the subject is the chorded keyup, not the turn.
    await bootReady();
    server(1000, { x: 2, y: 7, ack: 0, facing: 'North' });
    fire('keydown', 'KeyW', 1000);
    ackAllNorth(1005, 7, 'North');
    fire('keyup', 'KeyW', 1010, { init: { metaKey: true } });
    const afterMeta = H.sends.length;
    frame(1400);
    ackAllNorth(1410, 7, 'North');
    frame(1600);
    expect(H.sends.length, 'a Meta keyup must release').toBe(afterMeta);

    fire('keydown', 'KeyW', 1700);
    expect(H.sends.length, 'a fresh press after the release steps').toBe(afterMeta + 1);
    ackAllNorth(1705, 7, 'North');
    fire('keyup', 'KeyW', 1710, { init: { ctrlKey: true } });
    const afterCtrl = H.sends.length;
    frame(2000);
    ackAllNorth(2010, 7, 'North');
    frame(2200);
    expect(H.sends.length, 'a Ctrl keyup must release').toBe(afterCtrl);
  });

  it('releasing one direction does not release another: hold W and D, release D, W keeps walking', async () => {
    // WRONG IMPL KILLED: a direction release that clears the whole held set.
    // The row faces North, so the W press is a Face that steps to (2, 5); the D press is then a
    // Face of East from a character facing North: a turn on (2, 5) that moves nobody. The batch
    // below is that server answer (re-derived from the rule).
    await bootReady();
    server(1000, { x: 2, y: 6, ack: 0, facing: 'North' });
    fire('keydown', 'KeyW', 1000);
    fire('keydown', 'KeyD', 1005);
    fire('keyup', 'KeyD', 1010);
    // np-c2 (named intentional change): each press sends a Face of its direction. Was:
    // ['North', 'East'].
    expect(dirs(), 'both presses sent').toEqual(['Face:North', 'Face:East']);
    // np-c2 (named intentional change): the Face of North steps, the Face of East turns in place,
    // so the row stands on (2, 5) facing East. Was: { x: 3, y: 5, ack: 2 } (North then East).
    server(1020, { x: 2, y: 5, ack: 2, facing: 'East' });
    // The W press's slot runs 1000 to 1200 and the D press's turn 1200 to 1350: a frame draws the
    // avatar, and the frame on the turn's end sends the held direction's Step.
    frame(1200);
    frame(1350);
    // The presses' two Faces, then exactly one continuation Step of North.
    expect(dirs(), 'W is still held: North continues').toEqual([
      'Face:North',
      'Face:East',
      'North',
    ]);
    // np-c2 (named intentional change): the one East send is the D press's Face. Was: exactly one
    // 'East'.
    expect(
      dirs().filter((d) => d === 'East' || d === 'Face:East'),
      'D was released: no East continuation',
    ).toEqual(['Face:East']);
  });

  it('key repeat honours ownership and the consumed set: not prevented on a field or for Enter or a chord, prevented for a D-pad key at the world', async () => {
    // WRONG IMPL KILLED: a repeat path that prevents every bound key (Enter on a focused
    // control, arrows inside a select), or that ignores the chord filter.
    await bootReady();
    server(1000, { x: 2, y: 6, ack: 0 });

    // Control: a repeated D-pad key at the world is consumed.
    const atWorld = fire('keydown', 'ArrowDown', 1000, { init: { repeat: true } });
    expect(atWorld.defaultPrevented, 'control: repeat ArrowDown at the world').toBe(true);

    const select = document.createElement('select');
    document.body.appendChild(select);
    select.focus();
    const onSelect = fire('keydown', 'ArrowDown', 1010, { target: select, init: { repeat: true } });
    expect(onSelect.defaultPrevented, 'repeat ArrowDown inside a <select>').toBe(false);
    select.remove();
    document.body.focus();

    const enter = fire('keydown', 'Enter', 1020, { init: { repeat: true } });
    expect(enter.defaultPrevented, 'repeat Enter is not a consumed edge').toBe(false);
    const chord = fire('keydown', 'ArrowDown', 1030, { init: { repeat: true, ctrlKey: true } });
    expect(chord.defaultPrevented, 'a chord is never prevented, repeat or not').toBe(false);
    expect(H.sends, 'none of these moves anything').toHaveLength(0);
  });

  it('a chord while the main menu is open is left alone: it neither navigates nor is prevented', async () => {
    // WRONG IMPL KILLED: the chord check sitting below the menu intercept (Ctrl+ArrowDown
    // would move the menu cursor and be cancelled).
    await bootReady();
    server(1000, { x: 2, y: 6, ack: 0 });
    fire('keydown', 'KeyM', 1000);
    expect(overlayShown('menu-overlay'), 'precondition: the menu opened').toBe(true);
    const rows = document.getElementById('menu-rows');
    if (rows === null) throw new Error('#menu-rows missing');
    const cursor = (): string | null => rows.getAttribute('aria-activedescendant');
    const start = cursor();
    expect(start, 'precondition: the menu has a selected row').not.toBeNull();

    // Control: a bare ArrowDown navigates and is consumed.
    const bare = fire('keydown', 'ArrowDown', 1010);
    expect(bare.defaultPrevented, 'control: bare ArrowDown is consumed by the menu').toBe(true);
    const moved = cursor();
    expect(moved, 'control: bare ArrowDown moves the cursor').not.toBe(start);
    fire('keyup', 'ArrowDown', 1015);

    const chord = fire('keydown', 'ArrowDown', 1020, { init: { ctrlKey: true } });
    expect(chord.defaultPrevented, 'Ctrl+ArrowDown must reach the browser').toBe(false);
    expect(cursor(), 'Ctrl+ArrowDown must not move the cursor').toBe(moved);
    fire('keyup', 'ArrowDown', 1025, { init: { ctrlKey: true } });
  });

  it('after an overlay open clears the held set, a second key of the still-held direction steps again', async () => {
    // WRONG IMPL KILLED: a router that emits dirDown only for the first holder (count 0 to 1).
    // Opening an overlay clears the shell's held set but not the physical key, so the next
    // press of ANY key of that direction must start the walk again.
    // The row faces North, so each press is a Face that steps exactly as a Step does and the
    // ackAllNorth arithmetic holds; the subject is the second key after the clear, not the turn.
    await bootReady();
    server(1000, { x: 2, y: 6, ack: 0, facing: 'North' });
    fire('keydown', 'KeyW', 1000);
    ackAllNorth(1005, 6, 'North');
    fire('keydown', 'KeyN', 1010);
    expect(renameShown(), 'precondition: the rename overlay opened').toBe(true);
    fire('keydown', 'Escape', 1020);
    expect(renameShown(), 'precondition: the rename overlay closed').toBe(false);
    ackAllNorth(1050, 6, 'North');
    const before = H.sends.length;
    fire('keydown', 'ArrowUp', 1100);
    expect(H.sends.length, 'ArrowUp steps although W is still physically down').toBe(before + 1);
    // np-c2 (named intentional change): the ArrowUp press sends a Face of North. Was: 'North'.
    expect(step(H.sends[before])).toBe('Face:North');
  });

  // --- np-c2: a press sends Face; game-core decides turn or step --------------------------------

  it.each([
    { dir: 'North', code: 'KeyW', facing: 'South' },
    { dir: 'South', code: 'KeyS', facing: 'North' },
    { dir: 'East', code: 'KeyD', facing: 'West' },
    { dir: 'West', code: 'KeyA', facing: 'East' },
  ] as const)('a $code press at the world from a character facing $facing sends exactly one Face of $dir and no Step, and its keyup only the release [np-c2.1]', async ({
    dir,
    code,
    facing,
  }) => {
    // WRONG IMPL KILLED: a press that still sends Step (the character would walk where the player
    // only meant to turn), a press that sends Face of another direction (a direction table off by
    // one), two sends for one press, and a keyup that sends any movement input or any reducer
    // call but the one release.
    await bootReady();
    server(1000, { x: 2, y: 6, ack: 0, facing });
    expect(stack(), 'precondition: the world is the base, with nothing above it').toEqual([
      { kind: 'world' },
    ]);
    fire('keydown', code, 1010);
    expect(H.sends, 'one press, one enqueueMove').toHaveLength(1);
    expect(H.sends[0].input, 'the press is a Face of the pressed direction').toEqual({
      tag: 'Face',
      value: { tag: dir },
    });
    expect(H.sends[0].seq).toBe(1n);
    expect(
      H.sends.filter((s) => s.input.tag === 'Step'),
      'the press sends no Step',
    ).toHaveLength(0);
    fire('keyup', code, 1050);
    expect(dirs(), 'the keyup adds no movement input').toEqual([`Face:${dir}`]);
    expect(H.calls, 'and calls one releaseMove, no other reducer').toEqual(['releaseMove']);
  });

  it('a press of the direction the character already faces also sends exactly one Face and no Step: the client does not choose between turn and step [np-c2.1]', async () => {
    // WRONG IMPL KILLED: a client that computes an "effective facing" and sends Step when the
    // character already faces the pressed direction (game-core makes that choice when the input
    // drains, on the server and in the predictor replay).
    await bootReady();
    server(1000, { x: 2, y: 6, ack: 0, facing: 'North' });
    fire('keydown', 'KeyW', 1010);
    expect(H.sends, 'one press, one enqueueMove').toHaveLength(1);
    expect(H.sends[0].input, 'a Face of North, although the character faces North').toEqual({
      tag: 'Face',
      value: { tag: 'North' },
    });
    fire('keyup', 'KeyW', 1050);
    expect(dirs(), 'no Step anywhere').toEqual(['Face:North']);
  });

  it('while a direction is held, a keydown of its other key code sends nothing [np-c2.1]', async () => {
    // WRONG IMPL KILLED: a Face sent for every key of a direction (W held, then ArrowUp, would turn
    // or step the character a second time).
    await bootReady();
    server(1000, { x: 2, y: 6, ack: 0, facing: 'East' });
    fire('keydown', 'KeyW', 1010);
    expect(dirs(), 'precondition: the W press sent its Face').toEqual(['Face:North']);
    fire('keydown', 'ArrowUp', 1030);
    expect(dirs(), 'ArrowUp while W holds North sends nothing').toEqual(['Face:North']);
    fire('keyup', 'ArrowUp', 1050);
    fire('keyup', 'KeyW', 1060);
    expect(dirs(), 'and neither keyup sends anything').toEqual(['Face:North']);
  });

  it('the other key of a held direction buried under a newer press sends nothing [np-c2.1]', async () => {
    // WRONG IMPL KILLED: a dedup written against the top of the held stack instead of membership
    // (once D is down North is held but is not the newest press, so ArrowUp would send a third
    // Face).
    await bootReady();
    server(1000, { x: 2, y: 6, ack: 0, facing: 'South' });
    fire('keydown', 'KeyW', 1010);
    fire('keydown', 'KeyD', 1020);
    expect(dirs(), 'precondition: each press sent its Face').toEqual(['Face:North', 'Face:East']);
    fire('keydown', 'ArrowUp', 1030);
    expect(dirs(), 'ArrowUp while W holds North under D sends nothing').toEqual([
      'Face:North',
      'Face:East',
    ]);
  });

  it('a direction held from a character facing another way sends its Face, then a Step once the turn`s slot has ended and the hold is committed, with no second press [np-c2.2]', async () => {
    // WRONG IMPL KILLED: a continuation sent while the turn's slot still runs (a Step races the
    // turn and the character walks before it shows the new facing), one that never follows a
    // Face with a Step (a held key turns the character and stops), a continuation that sends Face
    // again instead of Step, and one that fires before HOLD_COMMIT_MS (a tap would walk).
    // Timing: the Face is a turn on (2, 6) whose slot runs 150 ms from the press at 1010, which is
    // HOLD_COMMIT_MS too, so the frame at 1160 is the first that sends the Step; the batch that
    // acks the Face stands on (2, 6) facing North, and the Step replayed on it is where the
    // predictor holds the character, so it does not diverge and sends nothing itself.
    await bootReady();
    server(1000, { x: 2, y: 6, ack: 0, facing: 'East' });
    fire('keydown', 'KeyW', 1010);
    expect(dirs(), 'the press sends a Face of North only').toEqual(['Face:North']);

    for (const t of [1050, 1100, 1010 + HOLD_COMMIT_MS - 1]) frame(t);
    expect(dirs(), 'before HOLD_COMMIT_MS nothing more is sent').toEqual(['Face:North']);

    frame(1010 + HOLD_COMMIT_MS);
    expect(H.sends, 'the frame at the threshold sends exactly one more input').toHaveLength(2);
    expect(H.sends[1].input, 'and it is a Step of North').toEqual({
      tag: 'Step',
      value: { tag: 'North' },
    });
    expect(H.sends[1].seq).toBe(2n);

    // The server's answer to the Face: a turn on (2, 6), the row facing North.
    server(1170, { x: 2, y: 6, ack: 1, facing: 'North' });
    expect(dirs(), 'the acknowledging batch itself sends nothing').toEqual(['Face:North', 'North']);
    for (const t of [1180, 1250, 1350]) frame(t);
    expect(dirs(), 'the full send list while the Step`s slot runs').toEqual([
      'Face:North',
      'North',
    ]);
  });

  it('a direction pressed from a character facing another way and released before the Face is acknowledged sends no Step at all: a tap is a turn [np-c2.2]', async () => {
    // WRONG IMPL KILLED: a client that completes a turn into a step (a Step sent when the Face is
    // acknowledged, whether or not the key is still down), and a continuation that keeps a
    // released direction.
    await bootReady();
    server(1000, { x: 2, y: 6, ack: 0, facing: 'East' });
    fire('keydown', 'KeyW', 1010);
    frame(1050);
    fire('keyup', 'KeyW', 1100);
    expect(dirs(), 'precondition: the press sent its Face').toEqual(['Face:North']);

    server(1300, { x: 2, y: 6, ack: 1, facing: 'North' });
    for (const t of [1310, 1010 + HOLD_COMMIT_MS + 400, 1700, 1900]) frame(t);
    expect(dirs(), 'only the Face, after the ack and many frames').toEqual(['Face:North']);
  });

  it('an OS key-repeat of a held direction sends nothing after the press`s Face, however many arrive [np-c2.7]', async () => {
    // WRONG IMPL KILLED: a keydown handler that treats a repeat as a fresh press (every repeat
    // would send another Face, a walk at the OS repeat rate).
    await bootReady();
    server(1000, { x: 2, y: 6, ack: 0, facing: 'East' });
    fire('keydown', 'KeyW', 1010);
    expect(dirs(), 'precondition: the press sent its Face').toEqual(['Face:North']);
    for (let i = 1; i <= 12; i++) {
      const repeat = fire('keydown', 'KeyW', 1010 + i * 30, { init: { repeat: true } });
      expect(repeat.defaultPrevented, `repeat ${i} is still consumed`).toBe(true);
    }
    expect(dirs(), 'twelve repeats send nothing').toEqual(['Face:North']);
    expect(H.calls, 'and call no other reducer').toEqual([]);
  });

  it('a keyup cancels nothing: after a press and its release only the press`s Face and one releaseMove were sent, and no other reducer was called [np-c2.7]', async () => {
    // WRONG IMPL KILLED: a keyup that calls any reducer beside the release (one that cancels or
    // replaces a move the player already made). The release it sends (`releaseMove`) cancels
    // nothing on the server.
    await bootReady();
    server(1000, { x: 2, y: 6, ack: 0, facing: 'North' });
    fire('keydown', 'KeyD', 1010);
    fire('keyup', 'KeyD', 1050);
    frame(1100);
    frame(1300);
    expect(H.calls, 'one releaseMove and no other call').toEqual(['releaseMove']);
    expect(H.callArgs).toEqual([{ name: 'releaseMove', args: {} }]);
    expect(dirs(), 'only the press`s Face of East').toEqual(['Face:East']);
  });

  it('a frame push clears the held set: a committed hold sends nothing after the frame closes, until a fresh press sends Face again [np-c2.7]', async () => {
    // WRONG IMPL KILLED: a push that leaves the held set alone (the hold resumes walking the moment
    // the Box closes), and a re-press after the clear that is eaten
    // as a duplicate of the cleared hold.
    // Timing: the Face is a turn on (2, 6) whose slot runs 1010 to 1160, acked at 1050; the frame
    // at 1100 draws the avatar; the frame at 1170 is past the slot and HOLD_COMMIT_MS, so it sends
    // the continuation Step and draws it to (2, 5), and the batch at 1180 acks it there, so no
    // batch diverges. The Step's slot ends at 1360, with one Step unanswered: a hold that outlived
    // the Box WOULD send on the first frame after the Box closes.
    await bootReady();
    server(1000, { x: 2, y: 6, ack: 0, facing: 'East' });
    fire('keydown', 'KeyW', 1010);
    server(1050, { x: 2, y: 6, ack: 1, facing: 'North' });
    frame(1100);
    frame(1170);
    expect(dirs(), 'precondition: the hold is committed and walks').toEqual([
      'Face:North',
      'North',
    ]);
    frame(1175);
    server(1180, { x: 2, y: 5, ack: 2, facing: 'North' });
    expect(dirs(), 'precondition: the ack batch sends nothing').toEqual(['Face:North', 'North']);

    tapKey('KeyB', 1200);
    expect(boxShown(), 'precondition: the Box opened').toBe(true);
    frame(1300);
    frame(1400);
    tapKey('KeyB', 1500);
    expect(boxShown(), 'precondition: the Box closed').toBe(false);
    server(1510, { x: 2, y: 5, ack: 2, facing: 'North' });
    for (const t of [1520, 1700, 1900]) frame(t);
    expect(dirs(), 'W is still down, but the push cleared it: nothing is sent').toEqual([
      'Face:North',
      'North',
    ]);

    fire('keyup', 'KeyW', 2000);
    fire('keydown', 'KeyW', 2010);
    expect(dirs(), 'a fresh press sends Face again').toEqual(['Face:North', 'North', 'Face:North']);
  });

  it('a direction press against a frozen link sends nothing and predicts nothing; once the link is live a fresh press sends its Face as seq 1', async () => {
    // WRONG IMPL KILLED: a press that bypasses the freeze gate (an enqueueMove on a frozen link), a
    // gate on the send alone (the predictor would record the Face, step the character to (2, 5)
    // on the next frame, and consume seq 1), and a held continuation that sends on a frozen link.
    // Timing: a press's slot starts at the press, so the first frame after it draws it. The row
    // faces North, so a recorded Face of North would step to (2, 5); the sender returns before
    // predictor.enqueue while the link is frozen, so nothing is predicted, the tile stays (2, 6)
    // and no seq is consumed.
    await bootReady();
    server(1000, { x: 2, y: 6, ack: 0, facing: 'North' });
    H.frozen = true;
    fire('keydown', 'KeyW', 1010);
    expect(H.sends, 'a press on a frozen link sends nothing').toHaveLength(0);
    // 1300 is past HOLD_COMMIT_MS with W still down: the continuation is gated too.
    for (const t of [1100, 1010 + HOLD_COMMIT_MS + 10, 1300]) frame(t);
    expect(H.sends, 'a committed hold on a frozen link sends nothing').toHaveLength(0);
    expect(predictedTile(), 'and nothing was predicted: the character stays on (2, 6)').toEqual({
      x: 2,
      y: 6,
    });
    fire('keyup', 'KeyW', 1350);

    H.frozen = false;
    fire('keydown', 'KeyW', 1400);
    expect(H.sends, 'once live, a fresh press sends exactly one input').toHaveLength(1);
    expect(H.sends[0].input, 'its Face of North').toEqual({ tag: 'Face', value: { tag: 'North' } });
    expect(H.sends[0].seq, 'the frozen press consumed no seq').toBe(1n);
    frame(1410);
    expect(predictedTile(), 'control: the live Face, facing North, steps to (2, 5)').toEqual({
      x: 2,
      y: 5,
    });
  });

  it('the DEV hook`s step sends a Step, not a Face: from a character facing East, step(North) turns and moves it one tile', async () => {
    // WRONG IMPL KILLED: a hook routed through the press path (a Face of North from a row facing
    // East is a turn in place, so the setup walks the e2e specs make with `__game().step` would
    // stall on their first tile).
    // Timing: the Step's slot starts at the send (1010), so the frame at 1020 draws it on (2, 5);
    // the batch at 1050 acks it there, so the reconcile does not diverge and nothing is held, so
    // nothing more is sent.
    await bootReady();
    server(1000, { x: 2, y: 6, ack: 0, facing: 'East' });
    clock.t = 1010;
    (window as unknown as { __game: () => { step: (dir: Dir) => void } }).__game().step('North');
    expect(dirs(), 'exactly one send, a Step of North').toEqual(['North']);
    expect(H.sends[0].input).toEqual({ tag: 'Step', value: { tag: 'North' } });
    expect(H.sends[0].seq).toBe(1n);
    frame(1020);
    expect(predictedTile(), 'the Step turns and moves the character to (2, 5)').toEqual({
      x: 2,
      y: 5,
    });
    server(1050, { x: 2, y: 5, ack: 1, facing: 'North' });
    frame(1060);
    expect(predictedTile(), 'the acknowledging batch agrees: (2, 5)').toEqual({ x: 2, y: 5 });
    expect(dirs(), 'and nothing more is sent').toEqual(['North']);
  });
});

// ==========================================================================================
// ctl-2: the context stack behind the legacy show/hide, the one movement gate, push clears held
// ==========================================================================================
//
// Same harness as above, one fresh main.ts per case. What is observed is only the outputs a
// player or a server can see: the intents sent to the stubbed enqueueMove reducer, which
// overlays are on screen, the on-world interact prompt, and the read-only `__game().stack`
// hook. `__game()` is never used to drive state, and the held-key cases do not read it between
// an open and the next frame (it must stay a pure observer).
//
// The held-key fixture: the character stands at (2, 6) facing East and every server batch echoes
// that with every send acked: a server that answers a turn or a step with the spawn tile. A
// batch after a predicted step therefore corrects the character back onto (2, 6), and a batch
// sends nothing, so the only inputs sent are the ones the input path issues: a press's Face at
// once, and a held direction's Step from the first frame at or after the end of the slot the
// character is in (a correction's slot lasts one step, 200 ms), once a frame has drawn the
// avatar. A case that WANTS a pullback to another tile delivers (2, 7). One NPC stands one tile east of the spawn, so the world
// shows an interact prompt from every tile used here, which makes "the prompt stays hidden"
// a real observation rather than an empty one. (ctl-10a: what the world offers is now whatever
// the stubbed wasm interact rule answers, `H.interact`; a case that reads the prompt installs a
// rule that names the NPC.)

const WILD_IDENTITY = '0'.repeat(64);
const BATTLE_ID = 101n;
const NPC_ENTITY = 11n;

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

/** A wild battle row for the booted player. Wild: no owned opponent party. */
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

// bt-17 (named fixture change, BT17.1): an Ongoing anchor with NO tactical row shows no battle view
// any more (the 1v1 renderer is purged; the stack still holds the battle base). Every case below that
// asserts a battle ON SCREEN therefore seeds the battle the way the server now delivers one: the
// anchor, the player's own party monsters and a `Deploying` tactical row, so the deploy panel is the
// shown owner. A case that only reads the stack keeps the bare anchor.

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

/** Put `row` in the store as a battle the client renders: the anchor, the booted player's own party
 *  (its side's id list, so a PvP accepter's are the anchor's `opponentMonsterIds`) and a tactical
 *  row in `phase` — `Deploying` shows the deploy panel, `Finished` the results panel. No flush. */
function seedRenderableBattle(
  row: StoreBattle,
  phase: StoreTacticalBattle['phase'] = 'Deploying',
): void {
  const mine = row.playerIdentity === H.identity ? row.partyMonsterIds : row.opponentMonsterIds;
  for (const [slot, id] of mine.entries()) opts.store.upsertMonster(ownMonster(id, slot));
  opts.store.upsertBattle(row);
  const kind = row.opponentIdentity === WILD_IDENTITY ? 'Wild' : 'Pvp';
  opts.store.reconcileTacticalBattlesFromView([tacticalRow(row.battleId, phase, kind)]);
}

/** The battle goes: the anchor and its tactical row together, as the server sweeps them. No flush. */
function removeRenderableBattle(battleId: bigint): void {
  opts.store.removeBattle(battleId);
  opts.store.reconcileTacticalBattlesFromView([]);
}

/** Seed the world: the own player at (2, 6) plus one dialogue NPC at (3, 6), in one batch. */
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
      ackedSeq: 0n,
      writtenAtMs: 0n,
      held: false,
    },
    t,
  );
  server(t, { x: 2, y: 6, ack: 0 });
}

/** A batch that acks every send so far with the character on (2, 6) facing East (the held-key
 *  fixture above). */
function settle(t: number): void {
  server(t, { x: 2, y: 6, ack: H.sends.length });
}

/** Start a FRESH committed hold of W at the world and return the time it is settled at. The keyup
 *  first clears any hold an earlier phase left behind; the fresh press sends at once; a frame
 *  draws the avatar; the hold then commits and takes exactly one continuation step; both are
 *  acked and answered. Every precondition is asserted, and the hold's next Step is due from the
 *  first frame at or after the returned time + 200 ms (the end of the settling batch's slot) with
 *  no call unanswered, so a later "no further step" cannot be vacuous. */
async function committedHold(t: number): Promise<number> {
  fire('keyup', 'KeyW', t);
  const before = H.sends.length;
  fire('keydown', 'KeyW', t + 1);
  expect(H.sends.length, 'precondition: a fresh W press at the world sends at once').toBe(
    before + 1,
  );
  settle(t + 20);
  await answerSends();
  frame(t + 30);
  frame(t + 1 + HOLD_COMMIT_MS + 10);
  expect(H.sends.length, 'precondition: a committed hold continues').toBe(before + 2);
  const settledAt = t + 1 + HOLD_COMMIT_MS + 20;
  settle(settledAt);
  await answerSends();
  return settledAt;
}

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
const boxShown = (): boolean => shownByTestId('box-title');
// bt-17 (named fixture change): the battle roots are LAZY now (the deploy, results and shell roots
// are built on first need, and more than one may exist, hidden), so "a battle is shown" is "some
// battle-title in the document is displayed" — no longer the first one, which threw when absent.
const battleShown = (): boolean =>
  [...document.querySelectorAll('[data-testid="battle-title"]')].some(isShown);
const promptShown = (): boolean => shownById('interact-prompt');
/** How many times the interact (talk) reducer has been called. */
const talkCalls = (): number => H.calls.filter((name) => name === 'talk').length;

interface FrameJson {
  readonly kind: string;
  readonly [key: string]: unknown;
}
/** The read-only DEV hook. Never used to drive state. */
const stack = (): FrameJson[] =>
  (window as unknown as { __game: () => { stack: FrameJson[] } }).__game().stack;

describe('main.ts context stack (runtime, ctl-2)', { sequential: true }, () => {
  afterEach(() => {
    for (const r of recorded) r.target.removeEventListener(r.type, r.handler, r.options);
    recorded = [];
    while (restorers.length > 0) restorers.pop()?.();
    delete (document as unknown as { visibilityState?: unknown }).visibilityState;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    H.sessionState = 'hidden';
    raf.cb = null;
    document.body.replaceChildren();
  });

  it('CTL2-2-BOOT-STACK: __game().stack lists the live frames base-first as overlays open and close; a chip-click-opened menu is mirrored at once, like a key (ctl-15)', async () => {
    // WRONG IMPL KILLED: no stack on the hook, a stack without the base (length > 1 must mean
    // "something is above the base"), a mirror that never pops, an open path that is never
    // mirrored, and a hook that performs the sync itself (it must be a pure observer: the push
    // and its held-key clear belong to the input path and the frame loop, never to a read).
    await bootReady();
    seedWorld(1000);
    expect(stack(), 'a fresh world is the bare base').toEqual([{ kind: 'world' }]);

    // ctl-11a: B opens the box through the main menu (Monsters), so the box is a screen frame above
    // the menu frame (was: directly above the base), and B over its own screen acts as Start, which
    // pops both. Was: [world, boxView].
    fire('keydown', 'KeyB', 1010);
    expect(boxShown(), 'precondition: the box opened').toBe(true);
    expect(stack(), 'the box is a screen frame above the menu it was opened through').toEqual([
      { kind: 'world' },
      { kind: 'screen', id: 'menuView' },
      { kind: 'screen', id: 'boxView' },
    ]);
    fire('keydown', 'KeyB', 1020);
    expect(boxShown(), 'precondition: the box closed').toBe(false);
    expect(stack(), 'closing pops the frames').toEqual([{ kind: 'world' }]);

    // ctl-15 (named intentional change, CTL15.5): the Start chip click is now a Start PRESS through
    // the router (the #game-screen pointer dispatcher), which syncs the stack on both sides like a
    // keydown, so the click-opened menu is mirrored AT ONCE (keyboard parity). Was: the
    // old Start-chip delegate opened the menu outside the input path, the stack saw it only
    // on the next frame, and two hook reads in between proved a read never syncs. No non-press
    // opener is left in this harness, so that half has no subject any more; the reads below still
    // agree with each other and with the frame that follows.
    // A menu-row pick syncs the stack too, measured (ctl-15 lens round).
    const startChip = document.querySelector('#hint-bar [data-button="Start"]');
    if (startChip === null) throw new Error('the Start chip is not in the shell');
    clock.t = 1100;
    startChip.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    expect(overlayShown('menu-overlay'), 'precondition: the click opened the menu').toBe(true);
    const MENU_STACK = [{ kind: 'world' }, { kind: 'screen', id: 'menuView' }];
    expect(stack(), 'the click is a Start press: the menu is mirrored at once').toEqual(MENU_STACK);
    expect(stack(), 'a second read agrees').toEqual(MENU_STACK);
    frame(1110);
    expect(stack(), 'and the next frame changes nothing').toEqual(MENU_STACK);

    fire('keydown', 'Escape', 1200);
    expect(overlayShown('menu-overlay'), 'precondition: Escape closed the menu').toBe(false);
    expect(stack(), 'and the close is mirrored').toEqual([{ kind: 'world' }]);
  });

  it('CTL2-3-BOOT-B17: an Ongoing battle row makes movement dead from the very batch it arrives in, and Escape opens the main menu over the battle and never hides it; with the menu closed again the bare battle base still walks nowhere and A does not interact', async () => {
    // WRONG IMPL KILLED (B17): a gate that is only "no overlay visible" (Escape hides battleView
    // and the character predicts a step the server rejects, then rubber-bands back); a base
    // derived one batch late (a frame after the batch that carries the battle row still sends a
    // step); a prompt computed from
    // the overlay probe instead of the gate (it advertises a target A would refuse); and a
    // base that does not return to the world when the battle row goes.
    // ctl-6c: Escape never HIDES the battle: Start opens the main menu above an Ongoing battle
    // (CTL6C.1) and the second Escape below closes it, after which the bare battle base keeps every
    // movement and interact assertion that follows. A Start that hid the battle, or left the menu
    // open (the A / W gates would then read a menu frame instead of the bare base), fails here.
    // ctl-10a: T retired — the interact presses are A (Enter) now (CTL10A.3: T does nothing), and
    // the stubbed interact rule names the NPC from every tile this case uses (the pullback leaves
    // the character off the NPC's row), so the controls below still observe a live interaction.
    await bootReady();
    useRule(everyNpc);
    seedWorld(1000);
    frame(1005);
    expect(promptShown(), 'control: at the world the NPC in range shows the interact prompt').toBe(
      true,
    );
    fire('keydown', 'Enter', 1006);
    fire('keyup', 'Enter', 1007);
    expect(talkCalls(), 'control: A at the world talks to the NPC the rule names').toBe(1);

    // The row faces East, so the W press is a Face that turns the character on (2, 6): the settle
    // fixture's (2, 6) is exactly the server's answer to it, and no batch here changes behaviour.
    fire('keydown', 'KeyW', 1010);
    // np-c2 (named intentional change): the press sends a Face of North. Was: ['North'].
    expect(dirs()).toEqual(['Face:North']);
    settle(1030);
    frame(1010 + HOLD_COMMIT_MS + 10);
    // np-c2 (named intentional change): the press's Face, then the continuation's Step. Was:
    // ['North', 'North'].
    expect(dirs(), 'control: the committed hold continues').toEqual(['Face:North', 'North']);
    const sent = H.sends.length;

    // ONE batch carries the battle row AND a server pullback to a tile the predictor does not
    // hold, with every send acked. At the world a held, committed key steps on from the corrected
    // tile once the pullback's slot has ended (1380), so the frames at 1400 and 1600 below are
    // ones an ungated hold WOULD send on.
    // bt-17 (named fixture change): re-seeded with its Deploying tactical row and own monster — this
    // case asserts the battle ON SCREEN, and a row-less anchor shows no battle view after the purge.
    seedRenderableBattle(battleRow(BATTLE_ID, 'Ongoing'));
    server(1180, { x: 2, y: 7, ack: sent });
    expect(H.sends.length, 'no step is sent in the batch that brings the battle in').toBe(sent);
    frame(1190);
    frame(1400);
    frame(1600);
    expect(H.sends.length, 'and none in the frames after it').toBe(sent);
    expect(battleShown(), 'the battle overlay shows').toBe(true);
    expect(stack()[0], 'the base is the battle').toEqual({ kind: 'battle', battleId: '101' });

    // INTENTIONAL CHANGE (ctl-6c CTL6C.1): Escape is Start, and Start over an Ongoing battle now
    // opens the main menu above it (ctl-6b made it do nothing; B17 still holds: it never hides the
    // overlay). The battle stays shown, the base stays the battle and the menu is a frame above it;
    // a second Escape closes the menu again, so the gate below is checked on the bare battle base.
    fire('keydown', 'Escape', 1700);
    fire('keyup', 'Escape', 1702);
    expect(battleShown(), 'precondition: Escape leaves the Ongoing battle overlay up').toBe(true);
    expect(
      stack(),
      'Escape over the Ongoing battle opens the menu: the base is still the battle, the menu above',
    ).toEqual([
      { kind: 'battle', battleId: '101' },
      { kind: 'screen', id: 'menuView', overBattle: '101' },
    ]);
    expect(shownById('menu-overlay'), 'the menu is on screen above the battle').toBe(true);
    fire('keydown', 'Escape', 1704);
    fire('keyup', 'Escape', 1706);
    expect(shownById('menu-overlay'), 'a second Escape closes the menu').toBe(false);
    expect(battleShown(), 'the battle is still shown after the menu closes').toBe(true);
    expect(stack(), 'the bare battle base again').toEqual([{ kind: 'battle', battleId: '101' }]);
    frame(1710);
    expect(stack(), 'the base is still the battle, with nothing above it').toEqual([
      { kind: 'battle', battleId: '101' },
    ]);
    expect(promptShown(), 'the interact prompt stays hidden over a battle base').toBe(false);
    // A at the bare battle base belongs to the battle's own adapter, never to the world interact:
    // it must refuse what the prompt hides, and refusing must not disturb the stack.
    // ctl-10a: T retired — this press was KeyT.
    fire('keydown', 'Enter', 1715);
    fire('keyup', 'Enter', 1716);
    expect(talkCalls(), 'A over a battle base does not dispatch the interact').toBe(1);
    expect(stack(), 'and the stack is unchanged').toEqual([{ kind: 'battle', battleId: '101' }]);
    fire('keyup', 'KeyW', 1720);
    fire('keydown', 'KeyW', 1730);
    expect(H.sends.length, 'a D-pad press over a battle base sends nothing').toBe(sent);
    frame(1740);
    frame(1900);
    frame(2100);
    expect(H.sends.length, 'and the hold it left behind walks nowhere').toBe(sent);
    expect(promptShown(), 'the prompt is still hidden').toBe(false);

    // The battle row goes: the base returns to the world.
    removeRenderableBattle(BATTLE_ID);
    server(2200, { x: 2, y: 7, ack: sent });
    frame(2210);
    frame(2400);
    expect(stack(), 'the base is the world again').toEqual([{ kind: 'world' }]);
    expect(H.sends.length, 'nothing walks on its own when the battle ends').toBe(sent);
    expect(promptShown(), 'control: the prompt is back at the world').toBe(true);
    // ctl-10a: T retired — this press was KeyT.
    fire('keydown', 'Enter', 2450);
    fire('keyup', 'Enter', 2451);
    expect(talkCalls(), 'control: A talks again once the battle is over').toBe(2);

    // Anti-vacuity: the world walks again for a fresh press.
    fire('keyup', 'KeyW', 2500);
    fire('keydown', 'KeyW', 2510);
    // np-c2 (named intentional change): the first press's Face, the continuation's Step, then the
    // fresh press's Face. Was: ['North', 'North', 'North'].
    expect(dirs(), 'a fresh W press at the world sends once').toEqual([
      'Face:North',
      'North',
      'Face:North',
    ]);
  });

  it('CTL2-3-BOOT-BATTLE-HELD: a hold that was live when a battle began does not resume when the battle ends', async () => {
    // WRONG IMPL KILLED: a battle base that gates movement but never clears the held keys (the
    // base edge world to battle is the ONLY push-like event here: the battle overlay is the
    // base's own presentation, not a frame above it). The key stays physically down and is never
    // released, so a stale hold would walk the instant the battle row goes. The batch that brings
    // the battle in names the tile the fixture already holds, (2, 6).
    // Timing: the battle's first show waits for the own slide to be drawn to its end, so it is on
    // screen a few frames after its batch; the hold's next Step is due from t0 + 200, so each
    // run of frames below holds one a still-held, ungated key WOULD send on.
    await bootReady();
    seedWorld(1000);
    const t0 = await committedHold(1010);
    const sent = H.sends.length;

    // bt-17 (named fixture change): re-seeded with its Deploying tactical row and own monster — the
    // precondition below asserts the battle ON SCREEN, which a row-less anchor no longer is.
    seedRenderableBattle(battleRow(BATTLE_ID, 'Ongoing'));
    settle(t0 + 10);
    for (const dt of [100, 300, 500, 700]) frame(t0 + dt);
    expect(battleShown(), 'precondition: the battle is on screen').toBe(true);
    expect(H.sends.length, 'no step walks into a battle').toBe(sent);

    removeRenderableBattle(BATTLE_ID);
    settle(t0 + 900);
    expect(battleShown(), 'precondition: the battle overlay is gone').toBe(false);
    frame(t0 + 910);
    frame(t0 + 1100);
    frame(t0 + 1300);
    expect(
      H.sends.length,
      'W was never released, yet the hold from before the battle must not resume',
    ).toBe(sent);

    // Anti-vacuity: the world walks again for a fresh press.
    fire('keyup', 'KeyW', t0 + 1400);
    fire('keydown', 'KeyW', t0 + 1410);
    expect(H.sends.length, 'a fresh press steps once').toBe(sent + 1);
  });

  it('CTL2-3-BOOT-NO-HELD: a direction pressed while an overlay is open is never held, so nothing walks when the overlay closes', async () => {
    // WRONG IMPL KILLED: a router fed a world-active flag that ignores the open frame (the press
    // would register in the held set, and the walk would start the moment the box closes), and a
    // gate that lets the continuation run under an open overlay.
    await bootReady();
    seedWorld(1000);
    fire('keydown', 'KeyB', 1010);
    expect(boxShown(), 'precondition: the box is open').toBe(true);
    fire('keydown', 'KeyW', 1020);
    expect(H.sends.length, 'a D-pad press under an overlay sends nothing').toBe(0);
    frame(1100);
    frame(1300);
    frame(1500);
    expect(H.sends.length, 'and the hold walks nowhere under it').toBe(0);

    fire('keydown', 'KeyB', 1600);
    expect(boxShown(), 'precondition: the box closed').toBe(false);
    frame(1600 + HOLD_COMMIT_MS + 10);
    frame(1600 + HOLD_COMMIT_MS + 200);
    frame(1600 + HOLD_COMMIT_MS + 400);
    expect(H.sends.length, 'W is still physically down, but it was never held: nothing walks').toBe(
      0,
    );

    // Anti-vacuity: the world walks for a fresh press.
    fire('keyup', 'KeyW', 2500);
    fire('keydown', 'KeyW', 2510);
    // np-c2 (named intentional change): the fresh press sends a Face of North. Was: ['North'].
    expect(dirs(), 'a fresh W press at the world sends once').toEqual(['Face:North']);
  });

  it('CTL2-3-BOOT-SESSION: a held direction walks on after a server pullback, and sends no step while a session terminal owns the screen', async () => {
    // WRONG IMPL KILLED: a movement gate that forgets the session gate (the session terminal is
    // registry-external, so an overlay probe cannot see it: the keydown handler and the frame
    // loop check it), and one that holds the session gate permanently (the control below must
    // still send).
    // Timing: a pullback's slot lasts one step from its batch, so the held direction's next Step
    // is due on the first frame at or after the batch's time + 200 ms.
    await bootReady();
    seedWorld(1000);
    // The row faces East, so the W press is a Face that turns the character on (2, 6), which is
    // the settle fixture's (2, 6).
    fire('keydown', 'KeyW', 1010);
    settle(1030);
    frame(1100);
    frame(1010 + HOLD_COMMIT_MS + 10);
    // np-c2 (named intentional change): the press's Face, then the continuation's Step. Was:
    // ['North', 'North'].
    expect(dirs(), 'precondition: the committed hold is live').toEqual(['Face:North', 'North']);

    // Control: with the session live, the hold walks on from the tile a pullback batch names.
    server(1200, { x: 2, y: 7, ack: 2 });
    expect(dirs(), 'the pullback batch itself sends nothing').toEqual(['Face:North', 'North']);
    frame(1400);
    expect(dirs(), 'control: the held direction steps again after a pullback').toEqual([
      'Face:North',
      'North',
      'North',
    ]);
    await answerSends();

    H.sessionState = 'expired';
    server(1410, { x: 2, y: 5, ack: 3 });
    expect(H.sends.length, 'no step while the session is expired').toBe(3);
    frame(1500);
    frame(1610);
    frame(1800);
    expect(H.sends.length, 'and none from the frame loop').toBe(3);
  });

  it('CTL2-4-BOOT-CLEAR: opening a screen clears the held direction, so nothing walks while it is open or after it closes', async () => {
    // WRONG IMPL KILLED (B14): a push that does not clear the held keys. Of the hotkey open
    // paths only N, O, ?, M and C cleared them; B, I, E, Q, U, P and L left the hold latched,
    // so it resumed on close. Each opener below is one the defect covers. The hold is committed
    // and acked before the open, so a surviving hold WOULD walk the moment the gate reopens.
    // ctl-11a: E (Evolution) has no key and Q is LB, so the old E and Q rows become V (Monsters on
    // Party, which the spec maps from E) and J (the Journal); N and C, the two openers the defect
    // named that already cleared held, join them. Every row now opens through the main menu, and
    // the second press of its own key acts as Start, which closes the screen and the menu with it.
    const openers: ReadonlyArray<{ readonly code: string; readonly shown: () => boolean }> = [
      { code: 'KeyB', shown: () => shownByTestId('box-title') },
      { code: 'KeyI', shown: () => shownByTestId('raising-title') },
      { code: 'KeyV', shown: () => shownByTestId('box-title') },
      { code: 'KeyJ', shown: () => shownById('quest-log-list') },
      { code: 'KeyL', shown: () => shownById('leaderboard-title') },
      { code: 'KeyU', shown: () => shownById('trade-status') },
      { code: 'KeyP', shown: () => shownById('pvp-challenge-status') },
      { code: 'KeyN', shown: () => shownById('rename-overlay') },
      { code: 'KeyC', shown: () => shownById('claim-overlay') },
    ];
    await bootReady();
    seedWorld(1000);
    let t = 1010;
    for (const opener of openers) {
      const settledAt = await committedHold(t);
      const sent = H.sends.length;

      fire('keydown', opener.code, settledAt + 10);
      expect(opener.shown(), `${opener.code}: precondition: the screen opened`).toBe(true);
      frame(settledAt + 200);
      frame(settledAt + 400);
      frame(settledAt + 600);
      expect(H.sends.length, `${opener.code}: nothing walks under the open screen`).toBe(sent);

      // uif-16b (named intentional change): N over the one Profile frame is Start only when focus
      // is already in its Name section (else it moves focus there, UIF16B.5), so the N row closes
      // with Start itself (Escape). Every other row still closes with its own key.
      fire('keydown', opener.code === 'KeyN' ? 'Escape' : opener.code, settledAt + 700);
      expect(opener.shown(), `${opener.code}: precondition: the screen closed`).toBe(false);
      frame(settledAt + 800);
      frame(settledAt + 1000);
      expect(
        H.sends.length,
        `${opener.code}: the hold from before the open must not resume when the screen closes`,
      ).toBe(sent);
      t = settledAt + 1100;
    }
  });

  it('CTL2-4-BOOT-SERVER-OPEN: an overlay the server opens clears the held direction too, with no keydown involved', async () => {
    // WRONG IMPL KILLED: a push edge that only the keydown path emits (the box case above is
    // key-driven): a conversation row opens the dialogue with no key at all, so the held
    // direction stays latched and walks when the conversation ends. A batch sends nothing, so
    // the expectation is exactly zero steps.
    await bootReady();
    seedWorld(1000);
    const settledAt = await committedHold(1010);
    const sent = H.sends.length;

    opts.store.upsertConversation({
      ownerIdentity: H.identity,
      npcEntityId: NPC_ENTITY,
      currentNodeId: 'start',
    });
    settle(settledAt + 10);
    expect(shownById('dialogue-overlay'), 'precondition: the server opened the dialogue').toBe(
      true,
    );
    // No frame has run since the batch: the batch's own tail must already have mirrored the
    // dialogue (the last batch listener syncs), so a hold cannot slip past in the gap.
    expect(
      stack(),
      'the batch itself mirrors the server-opened dialogue, before any frame',
    ).toEqual([{ kind: 'world' }, { kind: 'screen', id: 'dialogueView' }]);
    frame(settledAt + 200);
    frame(settledAt + 400);
    expect(H.sends.length, 'nothing walks under the server-opened dialogue').toBe(sent);

    opts.store.removeConversation(H.identity);
    settle(settledAt + 500);
    expect(shownById('dialogue-overlay'), 'precondition: the server closed the dialogue').toBe(
      false,
    );
    frame(settledAt + 600);
    frame(settledAt + 800);
    expect(H.sends.length, 'the hold from before the dialogue must not resume when it ends').toBe(
      sent,
    );

    // Anti-vacuity: the world walks again for a fresh press.
    fire('keyup', 'KeyW', settledAt + 900);
    fire('keydown', 'KeyW', settledAt + 910);
    expect(H.sends.length, 'a fresh press steps once').toBe(sent + 1);
  });

  it('CTL2-3-BOOT-TERMINAL-ROW: a finished battle row left in the store does not hold the battle base', async () => {
    // WRONG IMPL KILLED: a base derived from the latest battle row of ANY outcome (the store keeps
    // finished rows, so the base would stay "battle" for the rest of the session and movement
    // would be dead for good), and one that keeps the battle base until the outcome frame is
    // dismissed. The base follows the row's outcome: Ongoing is a battle, anything else is the
    // world, and a finished outcome is only a screen frame over the world.
    await bootReady();
    seedWorld(1000);
    frame(1005);

    // bt-17 (named fixture change): both preconditions assert a battle ON SCREEN, so the battle is
    // seeded with its tactical row — Deploying (the deploy panel) while Ongoing, Finished (the
    // results panel, the outcome frame's owner now) once it ends. A row-less anchor shows nothing.
    seedRenderableBattle(battleRow(BATTLE_ID, 'Ongoing'));
    settle(1010);
    frame(1020);
    expect(battleShown(), 'precondition: the battle is on screen').toBe(true);
    expect(stack(), 'an Ongoing row is a battle base').toEqual([
      { kind: 'battle', battleId: '101' },
    ]);

    // The SAME battle finishes: the row stays in the store with a terminal outcome.
    seedRenderableBattle(battleRow(BATTLE_ID, 'SideAWins'), 'Finished');
    settle(1030);
    frame(1040);
    expect(battleShown(), 'precondition: the outcome frame is on screen').toBe(true);
    expect(stack()[0], 'a finished row is not a battle base').toEqual({ kind: 'world' });

    // B dismisses the outcome frame; the finished row is still in the store.
    // bt-17 (named intentional change): the key was Escape (the 1v1 outcome's dismiss); the results
    // panel continues on B at once (main.dispatch.test.ts BT12-4-BOOT-RESULTS: "B continues at
    // once"), so B is the dismiss press here. What is proven is unchanged: a dismissed outcome
    // leaves the world base, with the finished row still stored.
    fire('keydown', 'Backspace', 1100);
    fire('keyup', 'Backspace', 1102);
    await flush();
    expect(battleShown(), 'precondition: B dismissed the outcome frame').toBe(false);
    frame(1110);
    expect(stack(), 'nothing is left on the stack').toEqual([{ kind: 'world' }]);

    // The world walks: one press, one step.
    expect(H.sends.length, 'precondition: nothing has been sent yet').toBe(0);
    fire('keydown', 'KeyW', 1200);
    // np-c2 (named intentional change): the press sends a Face of North. Was: ['North'].
    expect(dirs(), 'a fresh W press at the world sends once').toEqual(['Face:North']);
  });

  it('CTL2-4-BOOT-CLICK-OPEN: an overlay opened by a connection callback (no key, no batch) still clears the held direction when it is closed before any frame', async () => {
    // WRONG IMPL KILLED: a stack synced only at the TAIL of a keydown (and in frames and
    // batches). The sign-in-failed callback shows the claim overlay without touching held; the
    // overlay is then closed by its toggle key before any frame runs, so a tail-only sync sees
    // nothing visible, never sees the push, and the hold survives to walk on after the close. The
    // keydown must sync at its TOP as well, before the handler closes the overlay.
    // Paths checked for an open that is neither a keydown nor a store batch and does not clear
    // held itself: the sign-in-failed callback (this one; it shows the claim overlay directly),
    // and the Start chip click, which already clears held. A menu leaf click opens its target,
    // but the menu's open cleared held and the menu swallows the D-pad, so nothing is held then.
    await bootReady();
    seedWorld(1000);
    const settledAt = await committedHold(1010);
    const sent = H.sends.length;

    opts.onSignInFailed?.('denied');
    expect(shownById('claim-overlay'), 'precondition: the callback opened the claim overlay').toBe(
      true,
    );
    // No frame, no batch, no read of the hook: straight to the closing keydown.
    fire('keydown', 'KeyC', settledAt + 10);
    expect(shownById('claim-overlay'), 'precondition: KeyC closed it').toBe(false);

    frame(settledAt + 200);
    frame(settledAt + 400);
    frame(settledAt + 600);
    expect(
      H.sends.length,
      'the hold from before the overlay must not resume, though no frame saw the overlay open',
    ).toBe(sent);

    // Anti-vacuity: the world walks again for a fresh press.
    fire('keyup', 'KeyW', settledAt + 700);
    fire('keydown', 'KeyW', settledAt + 710);
    expect(H.sends.length, 'a fresh press steps once').toBe(sent + 1);
  });

  it('CTL2-5-BOOT-HOLD-THROUGH: a direction held while the box opens and closes does not walk until it is pressed again', async () => {
    // WRONG IMPL KILLED: a hold that survives an overlay (a held key that resumes after an
    // overlay closes). The server's batch lands WHILE the box is open and its slot has ended
    // when the box closes, so a surviving hold would walk on the first frame after.
    await bootReady();
    seedWorld(1000);
    // The row faces East, so each W press is a Face that turns the character on (2, 6), which is
    // the settle fixture's (2, 6); the continuation Steps are unchanged.
    fire('keydown', 'KeyW', 1000);
    // np-c2 (named intentional change): the press sends a Face of North. Was: ['North'].
    expect(dirs()).toEqual(['Face:North']);
    settle(1020);
    frame(1100);
    frame(1000 + HOLD_COMMIT_MS + 10);
    // np-c2 (named intentional change): the press's Face, then the continuation's Step. Was:
    // ['North', 'North'].
    expect(dirs(), 'precondition: the committed hold continues').toEqual(['Face:North', 'North']);

    fire('keydown', 'KeyB', 1200);
    expect(boxShown(), 'precondition: the box opened').toBe(true);
    settle(1220);
    frame(1300);
    fire('keydown', 'KeyB', 1400);
    expect(boxShown(), 'precondition: the box closed').toBe(false);
    const sent = H.sends.length;
    frame(1400 + HOLD_COMMIT_MS + 10);
    frame(1400 + HOLD_COMMIT_MS + 200);
    frame(1400 + HOLD_COMMIT_MS + 400);
    expect(
      H.sends.length,
      'the direction was held through the box: it must not walk on close',
    ).toBe(sent);

    // Anti-vacuity: pressed again, it steps at once and then keeps walking.
    fire('keyup', 'KeyW', 2300);
    fire('keydown', 'KeyW', 2310);
    expect(H.sends.length, 'a fresh press steps immediately').toBe(sent + 1);
    // np-c2 (named intentional change): the fresh press sends a Face of North. Was: 'North'.
    expect(step(H.sends[sent])).toBe('Face:North');
    settle(2330);
    await answerSends();
    frame(2310 + HOLD_COMMIT_MS + 10);
    expect(H.sends.length, 'and the fresh hold walks on once it commits').toBe(sent + 2);
  });
});

// ==========================================================================================
// ctl-3: server truth reconciled into the stack; a dropped overlay closes through its OWN hide()
// ==========================================================================================
//
// Same harness, one fresh main.ts per case. What is observed: which overlays are on screen, the
// read-only `__game().stack` hook, and (for the hide path) the one effect only an overlay's own
// `hide()` produces: the a11y close (`closeOverlayA11y`) strips `role`, `aria-modal` and `aria-label`
// from the root the overlay was opened with, while a bare `display:none` leaves them standing. The
// "not shown, so not hidden" half is a sentinel text in a feedback node that `hide()` clears.
//
// Every case is synchronous after boot (no awaits), so no overlay's deferred initial focus ever
// runs and focus stays on `<body>` for the next open.

/** The server opens a conversation with the NPC, in one batch at clock `t`. */
function startConversation(t: number): void {
  opts.store.upsertConversation({
    ownerIdentity: H.identity,
    npcEntityId: NPC_ENTITY,
    currentNodeId: 'start',
  });
  settle(t);
}
/** The server ends the conversation, in one batch at clock `t`. */
function endConversation(t: number): void {
  opts.store.removeConversation(H.identity);
  settle(t);
}
/** An Ongoing wild battle row arrives, in one batch at clock `t`.
 *  bt-17 (named fixture change): with its own monster and Deploying tactical row (`seedRenderableBattle`),
 *  because every caller asserts `battleShown()` and a row-less anchor shows no battle view after the
 *  purge; the deploy panel is the shown owner. */
function startBattle(battleId: bigint, t: number): void {
  seedRenderableBattle(battleRow(battleId, 'Ongoing'));
  settle(t);
}
/** The battle row goes (with its tactical row), in one batch at clock `t`. */
function endBattle(battleId: bigint, t: number): void {
  removeRenderableBattle(battleId);
  settle(t);
}
const rootOf = (id: string): HTMLElement => {
  const el = document.getElementById(id);
  if (el === null) throw new Error(`#${id} is not in the document`);
  return el;
};
const dismissCalls = (): number => H.calls.filter((name) => name === 'dismissDialogue').length;

/** Open the shop the one way the shell does: a conversation, a click on the shop button inside it,
 *  and the batch that ends the conversation (which performs the deferred open). */
function openShopViaDialogue(t: number): void {
  makeShopkeeper();
  startConversation(t);
  expect(shownById('dialogue-overlay'), 'precondition: the server opened the dialogue').toBe(true);
  const before = dismissCalls();
  // ts-6b-5 (named intentional change): the REAL rendered Shop button, clicked past the node's
  // 600 ms text reveal (the click is a seek + A through the dialogue screen); it was a fake
  // `<button data-shop-id>` appended to the overlay, clicked 5 ms after the node. The batch that
  // ends the conversation follows 10 ms after the click (callers' later batches move on with it).
  const button = document.querySelector<HTMLElement>('#dialogue-choices [data-shop-id]');
  if (button === null) throw new Error('fixture: the dialogue rendered no Shop button');
  clock.t = t + 700;
  button.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
  expect(dismissCalls(), 'precondition: the shop click sent a dismiss').toBe(before + 1);
  endConversation(t + 710);
  expect(shownById('shop-overlay'), 'precondition: the deferred open showed the shop').toBe(true);
}

/** ts-6b-5: the guide NPC re-seeded as a shopkeeper (shop 1), so the real dialogue renders a real
 *  Shop button. Written into the store only; the next batch delivers it. */
function makeShopkeeper(): void {
  opts.store.upsertNpc({
    entityId: NPC_ENTITY,
    npcId: 'guide',
    zoneId: 0,
    homeX: 3,
    homeY: 6,
    wanderRadius: 0,
    dialogueTreeId: 'no-such-tree',
    interaction: { kind: 'shop', shopId: 1 },
  });
}

describe('main.ts reconcile server truth (runtime, ctl-3)', { sequential: true }, () => {
  afterEach(() => {
    for (const r of recorded) r.target.removeEventListener(r.type, r.handler, r.options);
    recorded = [];
    while (restorers.length > 0) restorers.pop()?.();
    delete (document as unknown as { visibilityState?: unknown }).visibilityState;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    H.sessionState = 'hidden';
    raf.cb = null;
    document.body.replaceChildren();
  });

  it('CTL3-1-BOOT-BATCH: after a battle batch with an overlay open, the stack is exactly the battle base with nothing above it, read straight after the batch', async () => {
    // WRONG IMPL KILLED: a reconcile that never runs on the batch (the quest log, which a battle
    // auto-show never hid, stays on the stack above the battle base), one that runs but leaves the
    // frame it popped on the stack, one that only runs from the frame loop (the stack read here
    // happens before any frame), and one that keeps the battle base but forgets to return to the
    // world when the battle row goes.
    await bootReady();
    seedWorld(1000);
    // ctl-11a: the quest log is opened by J (Q is LB now), through the main menu, so it is a frame
    // over the menu frame; the battle batch drops both. Was: Q, and [world, questLogView].
    fire('keydown', 'KeyJ', 1010);
    expect(shownById('quest-log-overlay'), 'precondition: the quest log opened').toBe(true);
    expect(stack(), 'precondition: the quest log is a frame over the menu over the world').toEqual([
      { kind: 'world' },
      { kind: 'screen', id: 'menuView' },
      { kind: 'screen', id: 'questLogView' },
    ]);

    startBattle(BATTLE_ID, 1100);
    expect(battleShown(), 'precondition: the battle is on screen').toBe(true);
    expect(stack(), 'exactly the battle base, no frame above it, before any frame ran').toEqual([
      { kind: 'battle', battleId: '101' },
    ]);

    // A further batch that carries nothing new leaves the stack alone.
    settle(1200);
    expect(stack(), 'a no-op batch keeps the bare battle base').toEqual([
      { kind: 'battle', battleId: '101' },
    ]);

    endBattle(BATTLE_ID, 1300);
    expect(stack(), 'the battle row goes: the bare world again').toEqual([{ kind: 'world' }]);
  });

  it('CTL3-2-BOOT-SHOP-UNDER-BATTLE: a shop opened through the dialogue is closed when a battle row arrives, and does not come back when the battle ends', async () => {
    // WRONG IMPL KILLED (RED today): the battle auto-show force-hid only a fixed list of eight
    // overlays and left the shop painted under the battle (a second aria-modal root, a second
    // focus trap, a buy button reachable behind a fight). Also: a reconcile that closes the shop
    // but re-opens it when the battle ends, and one that hides the shop but leaves its frame on
    // the stack.
    await bootReady();
    seedWorld(1000);
    openShopViaDialogue(1010);
    expect(stack(), 'precondition: the shop is a frame over the world').toEqual([
      { kind: 'world' },
      { kind: 'screen', id: 'shopView' },
    ]);

    // ts-6b-5: the batches below sit after the shop open's own (the clock was 1100 / 1200 here).
    startBattle(BATTLE_ID, 1800);
    expect(battleShown(), 'precondition: the battle is on screen').toBe(true);
    expect(shownById('shop-overlay'), 'the shop is hidden once the battle row arrives').toBe(false);
    expect(stack(), 'and only the battle base is left').toEqual([
      { kind: 'battle', battleId: '101' },
    ]);

    endBattle(BATTLE_ID, 1900);
    expect(battleShown(), 'precondition: the battle is gone').toBe(false);
    expect(shownById('shop-overlay'), 'the shop does not come back by itself').toBe(false);
    expect(stack()).toEqual([{ kind: 'world' }]);
  });

  it('UIF4B.5 CTL3-3-BOOT-HIDE-PATH: every dropped overlay closes through its OWN hide() (its a11y close runs), and an overlay that was not shown is not hidden', async () => {
    // WRONG IMPL KILLED: a close that only sets display:none (the root keeps role="dialog",
    // aria-modal="true" and its label while hidden, and its focus trap and live-region custody
    // leak: overlayA11y.ts's A13 note), a close that calls hide() on every overlay in the table
    // whether or not it is shown (a hidden overlay's hide() clears its feedback and resets its
    // in-flight lock for nothing), and a close that handles only the overlays the old force-hide
    // list covered. The overlays here are exactly ones that old list did NOT cover.
    await bootReady();
    seedWorld(1000);

    // The inverse first: only the quest log is shown; the shop, trade and pvp overlays are hidden
    // with a sentinel in the feedback node their hide() clears. A battle must leave them alone.
    // ctl-11a: the quest log is opened by J (Q is LB now); the menu it opens through is shown with it.
    fire('keydown', 'KeyJ', 1010);
    expect(shownById('quest-log-overlay'), 'precondition: the quest log opened').toBe(true);
    // INTENTIONAL CHANGE (uif-4b, UIF4B.5): the sentinels were text in `#shop-feedback`,
    // `#trade-feedback` and `#pvp-challenge-feedback`, the nodes those views' hide() cleared; the
    // lines are retired (index.html ships none of the three; ts-6b-12 deleted the trade one
    // too), so hide() clears nothing there. The sentinels are now the DRAFT VALUES
    // of two hidden overlays whose hide() still resets them: the Name field and the trade wizard's
    // offer-coins field. Was: `textContent = 'sentinel'` on the three feedback nodes. The numeric
    // field takes a digit string (a number input drops a non-numeric value).
    // ts-3 (named intentional change): the `tradepropose-offer-currency` sentinel row is removed
    // with the wizard (retired: wizard deleted by spec §ts-3 Strangler; the session editor has no
    // text field to hold a draft). Its survivor is the `rename-input` row, in this same case.
    const sentinels: ReadonlyArray<readonly [string, string]> = [['rename-input', 'sentinel']];
    for (const [id, draft] of sentinels) {
      expect(shownById(id), `precondition: the overlay holding #${id} is hidden`).toBe(false);
      (rootOf(id) as HTMLInputElement).value = draft;
      expect((rootOf(id) as HTMLInputElement).value, `precondition: #${id} holds its draft`).toBe(
        draft,
      );
    }
    startBattle(BATTLE_ID, 1100);
    expect(shownById('quest-log-overlay'), 'the shown quest log is closed').toBe(false);
    for (const [id, draft] of sentinels) {
      expect(
        (rootOf(id) as HTMLInputElement).value,
        `#${id}: its overlay was not shown, so its hide() must not have run`,
      ).toBe(draft);
    }
    endBattle(BATTLE_ID, 1150);
    expect(battleShown(), 'precondition: the battle ended').toBe(false);

    const overlays: ReadonlyArray<{
      readonly name: string;
      readonly rootId: string;
      readonly open: (t: number) => void;
    }> = [
      {
        name: 'questLogView',
        rootId: 'quest-log-overlay',
        open: (t) => void fire('keydown', 'KeyJ', t),
      },
      { name: 'tradeView', rootId: 'trade-overlay', open: (t) => void fire('keydown', 'KeyU', t) },
      {
        name: 'pvpView',
        rootId: 'pvp-challenge-overlay',
        open: (t) => void fire('keydown', 'KeyP', t),
      },
      // uif-16b (named intentional change): the failed sign-in opens the one Profile frame, whose
      // root (`#profile-overlay`) carries the dialog ARIA its own hide() strips; the Account
      // section has none of its own. Was: claimView, `#claim-overlay`.
      {
        name: 'profileView',
        rootId: 'profile-overlay',
        open: () => opts.onSignInFailed?.('denied'),
      },
      { name: 'shopView', rootId: 'shop-overlay', open: (t) => openShopViaDialogue(t) },
    ];
    let t = 1200;
    let checked = 0;
    for (const [i, overlay] of overlays.entries()) {
      const root = rootOf(overlay.rootId);
      const battleId = BATTLE_ID + BigInt(i + 1);
      overlay.open(t);
      expect(isShown(root), `${overlay.name}: precondition: opened`).toBe(true);
      expect(
        root.getAttribute('aria-modal'),
        `${overlay.name}: precondition: opened through its own a11y path`,
      ).toBe('true');

      // ts-6b-5: t + 800 / t + 900 / t += 1000 (were t + 50 / t + 100 / t += 200): the shop row's
      // open runs to t + 710 (it clicks the real Shop button past the reveal).
      startBattle(battleId, t + 800);
      expect(battleShown(), `${overlay.name}: precondition: the battle is on screen`).toBe(true);
      expect(isShown(root), `${overlay.name}: hidden once the battle row arrives`).toBe(false);
      expect(
        root.getAttribute('aria-modal'),
        `${overlay.name}: closed through its OWN hide(): the a11y close strips aria-modal`,
      ).toBeNull();
      expect(root.hasAttribute('role'), `${overlay.name}: the a11y close strips role as well`).toBe(
        false,
      );
      expect(stack(), `${overlay.name}: only the battle base is left`).toEqual([
        { kind: 'battle', battleId: battleId.toString() },
      ]);

      endBattle(battleId, t + 900);
      expect(battleShown(), `${overlay.name}: precondition: the battle ended`).toBe(false);
      t += 1000;
      checked += 1;
    }
    expect(checked, 'ANTI-VACUITY: all five overlays were driven').toBe(5);
  });

  it('CTL3-4-BOOT-CONV-POPS-PLAYER: a server conversation hides every open player overlay, and the stack ends [world, dialogueView]', async () => {
    // WRONG IMPL KILLED (RED today for all but the menu): only the menu was preempted by a
    // conversation, so a help, box, leaderboard or quest-log overlay stayed painted behind the
    // dialogue (two aria-modal roots, two traps, Escape closing the wrong one first). Also: a
    // reconcile that pops the player frame but leaves the overlay visible, and one that pops the
    // dialogue frame the mirror then has to push again.
    await bootReady();
    seedWorld(1000);
    const openers: ReadonlyArray<{
      readonly name: string;
      readonly open: (t: number) => void;
      readonly shown: () => boolean;
    }> = [
      {
        name: 'helpView',
        open: (t) => void fire('keydown', 'Slash', t, { init: { key: '?' } }),
        shown: () => shownById('help-overlay'),
      },
      { name: 'boxView', open: (t) => void fire('keydown', 'KeyB', t), shown: boxShown },
      {
        name: 'leaderboardView',
        open: (t) => void fire('keydown', 'KeyL', t),
        shown: () => shownById('leaderboard-overlay'),
      },
      {
        // ctl-11a: J, not Q (Q is LB now).
        name: 'questLogView',
        open: (t) => void fire('keydown', 'KeyJ', t),
        shown: () => shownById('quest-log-overlay'),
      },
      {
        name: 'menuView (control: the one overlay a conversation already preempted)',
        open: (t) => void fire('keydown', 'KeyM', t),
        shown: () => shownById('menu-overlay'),
      },
    ];
    let t = 1100;
    let checked = 0;
    for (const opener of openers) {
      opener.open(t);
      expect(opener.shown(), `${opener.name}: precondition: opened`).toBe(true);

      startConversation(t + 50);
      expect(shownById('dialogue-overlay'), `${opener.name}: the dialogue is on screen`).toBe(true);
      expect(opener.shown(), `${opener.name}: hidden by the conversation`).toBe(false);
      expect(stack(), `${opener.name}: the stack ends [world, dialogueView]`).toEqual([
        { kind: 'world' },
        { kind: 'screen', id: 'dialogueView' },
      ]);

      endConversation(t + 100);
      expect(
        shownById('dialogue-overlay'),
        `${opener.name}: precondition: the dialogue ended`,
      ).toBe(false);
      expect(stack(), `${opener.name}: the bare world again`).toEqual([{ kind: 'world' }]);
      t += 200;
      checked += 1;
    }
    expect(checked, 'ANTI-VACUITY: all five overlays were driven').toBe(5);
  });
});

// ==========================================================================================
// ctl-3 round 2: the gaps a red-team measured (greet-then-shop gating, either-role battles,
// every dropped overlay, the same-batch outcome, close-before-show)
// ==========================================================================================

const CHALLENGER_IDENTITY = 'cd'.repeat(32);
/** A PvP battle row where the booted player is the OPPONENT (the accepter), not `playerIdentity`. */
function accepterBattleRow(battleId: bigint, outcome: string): StoreBattle {
  return {
    ...battleRow(battleId, outcome),
    playerIdentity: CHALLENGER_IDENTITY,
    opponentIdentity: H.identity,
    opponentMonsterIds: [2n],
  };
}
/** Click the REAL rendered greet-then-shop button at clock `t`; asserts the dismiss was sent.
 *  ts-6b-5 (named intentional change): the click is a seek + A through the dialogue screen, so the
 *  conversation must be a shopkeeper's (`makeShopkeeper()` before `startConversation`) and `t` past
 *  the node's 600 ms reveal; it was a fake `<button data-shop-id>` appended to the overlay. */
function clickShop(t: number): void {
  const before = dismissCalls();
  const button = document.querySelector<HTMLElement>('#dialogue-choices [data-shop-id]');
  if (button === null) throw new Error('fixture: the dialogue rendered no Shop button');
  clock.t = t;
  button.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
  expect(dismissCalls(), 'precondition: the shop click sent a dismiss').toBe(before + 1);
}
/** Let queued microtasks and zero-delay timers run (an overlay's deferred initial focus). */
const flush = (): Promise<void> => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe('main.ts reconcile gaps (runtime, ctl-3 round 2)', { sequential: true }, () => {
  afterEach(() => {
    for (const r of recorded) r.target.removeEventListener(r.type, r.handler, r.options);
    recorded = [];
    while (restorers.length > 0) restorers.pop()?.();
    delete (document as unknown as { visibilityState?: unknown }).visibilityState;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    H.sessionState = 'hidden';
    raf.cb = null;
    document.body.replaceChildren();
  });

  it('CTL3-5-BOOT-OPEN-BLOCKED: a pending shop open is dropped, and consumed, when the batch that ends the conversation also brings a battle or a terminal outcome', async () => {
    // WRONG IMPL KILLED: a deferred open that does not consult the stack at all (the shop pops
    // over the battle it was dropped for: the reconcile has already run, and the tail sync only
    // mirrors it), one that blocks only on a battle BASE (an outcome over the world is a
    // battleView frame, not a base, so the shop would pop over the outcome), and a drop that
    // RETAINS the pending id (a later no-conversation batch would open a stale shop).
    // (b) is constructible: a first battle makes the session "synced", so a terminal row that
    // arrives afterwards is a mid-session outcome and is shown (decideBattleOverlay), over the
    // world base.
    await bootReady();
    seedWorld(1000);

    // ts-6b-5: the Shop clicks are 700 ms after their node (was 10 ms); every later clock here is
    // moved on by the same 1000 ms (was 1100 / 1200 / 1250 / 1300 / 1310 / 1400 / 1500 / 1600).
    // (a) one batch: the conversation row goes AND an Ongoing battle row arrives.
    makeShopkeeper();
    startConversation(1010);
    expect(shownById('dialogue-overlay'), 'precondition: the dialogue is open').toBe(true);
    clickShop(1710);
    opts.store.removeConversation(H.identity);
    // bt-17 (named fixture change): seeded renderable (Deploying row + own monster): (a) asserts the
    // battle ON SCREEN, which a row-less anchor no longer is after the purge.
    seedRenderableBattle(battleRow(BATTLE_ID, 'Ongoing'));
    settle(2100);
    expect(battleShown(), 'a: precondition: the battle is on screen').toBe(true);
    expect(shownById('shop-overlay'), 'a: no shop opens over a battle').toBe(false);
    expect(stack(), 'a: only the battle base').toEqual([{ kind: 'battle', battleId: '101' }]);
    endBattle(BATTLE_ID, 2200);
    expect(battleShown(), 'a: precondition: the battle is gone').toBe(false);
    settle(2250);
    expect(shownById('shop-overlay'), 'a: the pending id was consumed: nothing opens later').toBe(
      false,
    );
    expect(stack(), 'a: the bare world').toEqual([{ kind: 'world' }]);

    // (b) one batch: the conversation row goes AND a TERMINAL battle row arrives and is shown as
    // the outcome. The base is the world: only the outcome (battleView) frame blocks the open.
    startConversation(2300);
    expect(shownById('dialogue-overlay'), 'precondition: the dialogue is open again').toBe(true);
    clickShop(3000);
    opts.store.removeConversation(H.identity);
    // bt-17 (named fixture change): the terminal anchor comes with its Finished tactical row, so the
    // results panel shows the outcome; a row-less terminal anchor is hidden and latched dismissed
    // after the purge (no outcome frame at all), which is not what (b) is about.
    seedRenderableBattle(battleRow(BATTLE_ID + 1n, 'SideAWins'), 'Finished');
    settle(3100);
    expect(battleShown(), 'b: precondition: the outcome is on screen').toBe(true);
    expect(stack()[0], 'b: precondition: the base is the world, not a battle').toEqual({
      kind: 'world',
    });
    expect(shownById('shop-overlay'), 'b: no shop opens over the outcome').toBe(false);
    expect(stack(), 'b: the outcome is the only frame').toEqual([
      { kind: 'world' },
      { kind: 'screen', id: 'battleView' },
    ]);
    // bt-17 (named intentional change): B, not Escape — the results panel continues on B at once
    // (main.dispatch.test.ts BT12-4-BOOT-RESULTS); Escape dismissed the purged 1v1 outcome.
    fire('keydown', 'Backspace', 3500);
    fire('keyup', 'Backspace', 3502);
    await flush();
    expect(battleShown(), 'b: precondition: B dismissed the outcome').toBe(false);
    settle(3600);
    expect(shownById('shop-overlay'), 'b: the pending id was consumed: nothing opens later').toBe(
      false,
    );
    expect(stack(), 'b: the bare world').toEqual([{ kind: 'world' }]);
  });

  it('CTL3-2-BOOT-PVP-ACCEPTER: a battle where the player is the opponent identity closes the open overlay, and the stack is the battle base', async () => {
    // WRONG IMPL KILLED: a reconcile fed the battle only when the player is `playerIdentity`
    // (a PvP accepter is stored in `opponentIdentity`): the shell's own base derivation still
    // sees the battle, so the base is right and the stack looks plausible while the overlay the
    // battle should have dropped stays painted over the accepter's fight.
    await bootReady();
    seedWorld(1000);
    const overlays: ReadonlyArray<{
      readonly name: string;
      readonly rootId: string;
      readonly code: string;
    }> = [
      // ctl-11a: the quest log is opened by J (Q is LB now); both open through the main menu.
      { name: 'questLogView', rootId: 'quest-log-overlay', code: 'KeyJ' },
      { name: 'tradeView', rootId: 'trade-overlay', code: 'KeyU' },
    ];
    let t = 1010;
    let checked = 0;
    for (const [i, overlay] of overlays.entries()) {
      const root = rootOf(overlay.rootId);
      const battleId = 201n + BigInt(i);
      fire('keydown', overlay.code, t);
      expect(isShown(root), `${overlay.name}: precondition: opened`).toBe(true);

      // bt-17 (named fixture change): seeded renderable — the accepter's own monster (the anchor's
      // opponentMonsterIds) and a Deploying Pvp row — because the case asserts the battle ON SCREEN
      // and a row-less anchor shows no battle view after the purge.
      seedRenderableBattle(accepterBattleRow(battleId, 'Ongoing'));
      settle(t + 50);
      expect(
        opts.store.ongoingBattle(H.identity)?.battleId,
        `${overlay.name}: precondition: the store sees the battle in the accepter role`,
      ).toBe(battleId);
      expect(battleShown(), `${overlay.name}: precondition: the battle is on screen`).toBe(true);
      expect(isShown(root), `${overlay.name}: closed when the accepter's battle arrives`).toBe(
        false,
      );
      expect(
        root.getAttribute('aria-modal'),
        `${overlay.name}: closed through its hide()`,
      ).toBeNull();
      expect(stack(), `${overlay.name}: only the battle base`).toEqual([
        { kind: 'battle', battleId: battleId.toString() },
      ]);

      endBattle(battleId, t + 100);
      t += 200;
      checked += 1;
    }
    expect(checked, 'ANTI-VACUITY: both overlays were driven').toBe(2);
  });

  it('CTL3-3-BOOT-HIDE-ALL: rename, tradeSession, heal, raising and privacy each close through their own hide() when a battle arrives (evolution has no open path: it is never a frame)', async () => {
    // WRONG IMPL KILLED: a close command that skips some overlays (the six here were measured
    // as skipped by a mutant while every other boot case stayed green: the overlay is left
    // standing under the battle and, for privacy, its dismissal never runs). Each opens by its
    // own real path: N, A then A on Trade (face to face with the rival: ctl-10b retired O), A (the
    // stubbed interact rule names the heal NPC on the player's own tile), I, the real view's own
    // show() for Evolution (ctl-11a: E is RB now and nothing opens that screen by key), and for
    // privacy a failed sign-in (Profile on Account) then Down into the Privacy section.
    // ctl-10a: T retired — the heal frame opener was KeyT (the nearest-in-range rule picked the
    // heal NPC); it is A now, with the wasm rule stub naming that NPC.
    // Not separately observed: privacy's onDismissed effect (it disarms an armed delete
    // confirmation). Arming needs an Active account row plus the frame loop's account pump, and
    // the batch's own export listener repaints the overlay before the reconcile, so no cheap
    // sentinel survives. hide() is onDismissed's ONLY caller, and the aria-modal strip below is
    // written by the same hide(), so it proves the call that carries it.
    // Raising and evolution build their own roots, whose ids this suite does not know: they are
    // checked for visibility and the stack only, not for the a11y strip.
    await bootReady();
    useRule(pick(['npc', '12']));
    seedWorld(1000);
    opts.store.upsertNpc({
      entityId: 12n,
      npcId: 'healer',
      zoneId: 0,
      homeX: 2,
      homeY: 6,
      wanderRadius: 0,
      dialogueTreeId: 'no-such-tree',
      interaction: { kind: 'heal', locationId: 1 },
    });
    opts.store.upsertCharacter(
      {
        entityId: 12n,
        zoneId: 0,
        tileX: 2,
        tileY: 6,
        facing: 'South',
        action: 'Idle',
        moveStartedAtMs: 0n,
        ackedSeq: 0n,
        writtenAtMs: 0n,
        held: false,
      },
      1005,
    );
    // ctl-10b: the rival the tradeProposeView opener faces (online, with a character row).
    placeRival(3, 6, 1005);
    settle(1010);

    const overlays: ReadonlyArray<{
      readonly name: string;
      readonly rootId?: string;
      readonly open: (t: number) => void;
      readonly shown: () => boolean;
    }> = [
      // uif-16b (named intentional change): the rename and privacy rows both open the one Profile
      // frame, so their a11y root is the frame's `#profile-overlay` (the sections carry no dialog
      // ARIA of their own); each row's `shown` still reads its own section. Was: rootId
      // `rename-overlay` and `privacy-overlay`.
      {
        name: 'renameView',
        rootId: 'profile-overlay',
        open: (t) => void fire('keydown', 'KeyN', t),
        shown: () => shownById('rename-overlay'),
      },
      {
        // ctl-10b (named intentional change): O is retired; the wizard opens face to face. The rule is
        // switched to the rival (a new batch invalidates the memoised candidates), A opens the
        // picker and A on its first row (Trade) opens the wizard.
        // ts-3 (named intentional change, the Strangler rename): the row is the session editor's
        // (`tradeSessionView`, same root `#tradepropose-overlay`). A session with the rival is in
        // the store first, so A on Trade opens the editor at once (no open is waited on).
        name: 'tradeSessionView',
        rootId: 'tradepropose-overlay',
        open: (t) => {
          opts.store.reconcileTradeSessionsFromView([
            inputSession(41n, H.identity, RIVAL_IDENTITY),
          ]);
          useRule(pick(['player', '20']));
          settle(t);
          tapKey('Enter', t + 10);
          tapKey('Enter', t + 20);
        },
        shown: () => shownById('tradepropose-overlay'),
      },
      {
        name: 'healView',
        rootId: 'heal-overlay',
        open: (t) => {
          // ctl-10b: the rule is switched back to the healer (a new batch for the memo).
          useRule(pick(['npc', '12']));
          settle(t);
          tapKey('Enter', t + 10);
        },
        shown: () => shownById('heal-overlay'),
      },
      {
        name: 'raisingView',
        open: (t) => void fire('keydown', 'KeyI', t),
        shown: () => shownByTestId('raising-title'),
      },
      // so-2 (named intentional change, SO2.3): the evolution row is dropped from this closes-on-
      // battle set. It was opened through the real view's own show() (ctl-11a: E is RB now and the
      // Evolution screen has no key), a view shown off every open path, and `EvolutionView` has NO
      // open path in main.ts: it is never a frame, so a battle no longer closes it. It is pinned as
      // not a frame after the loop below. Was: six overlays, evolution among them.
      {
        name: 'privacyView',
        rootId: 'profile-overlay',
        open: (t) => {
          opts.onSignInFailed?.('denied');
          // The frame opens on Account; Down walks the one column into its Privacy section.
          const privacy = rootOf('privacy-overlay');
          for (let i = 0; i < 4 && !privacy.contains(document.activeElement); i += 1) {
            const target = document.activeElement ?? window;
            fire('keydown', 'ArrowDown', t + 10 * (i + 1), { target });
            fire('keyup', 'ArrowDown', t + 10 * (i + 1) + 5, { target });
          }
        },
        shown: () => shownById('privacy-overlay'),
      },
    ];
    let t = 1100;
    let checked = 0;
    for (const [i, overlay] of overlays.entries()) {
      const battleId = 301n + BigInt(i);
      overlay.open(t);
      expect(overlay.shown(), `${overlay.name}: precondition: opened`).toBe(true);
      if (overlay.rootId !== undefined) {
        expect(
          rootOf(overlay.rootId).getAttribute('aria-modal'),
          `${overlay.name}: precondition: opened through its own a11y path`,
        ).toBe('true');
      }

      startBattle(battleId, t + 50);
      expect(battleShown(), `${overlay.name}: precondition: the battle is on screen`).toBe(true);
      expect(overlay.shown(), `${overlay.name}: hidden once the battle row arrives`).toBe(false);
      if (overlay.rootId !== undefined) {
        expect(
          rootOf(overlay.rootId).getAttribute('aria-modal'),
          `${overlay.name}: closed through its OWN hide(): the a11y close strips aria-modal`,
        ).toBeNull();
      }
      expect(stack(), `${overlay.name}: only the battle base`).toEqual([
        { kind: 'battle', battleId: battleId.toString() },
      ]);

      endBattle(battleId, t + 100);
      expect(battleShown(), `${overlay.name}: precondition: the battle ended`).toBe(false);
      t += 200;
      checked += 1;
    }
    expect(checked, 'ANTI-VACUITY: all five overlays were driven').toBe(5);

    // so-2: the evolution view, shown through its own show(), is never a frame (SO2.3): not before a
    // battle, not under one, so no battle has a frame of it to close.
    if (H.evolution === null) throw new Error('main.ts never built the EvolutionView');
    H.evolution.show();
    expect(shownByTestId('evolution-title'), 'evolution: precondition: shown').toBe(true);
    frame(t);
    expect(stack(), 'evolution: shown off every open path, it is not a frame').toEqual([
      { kind: 'world' },
    ]);
    startBattle(399n, t + 50);
    expect(battleShown(), 'evolution: precondition: the battle is on screen').toBe(true);
    expect(stack(), 'evolution: and the battle base has no frame of it').toEqual([
      { kind: 'battle', battleId: '399' },
    ]);
    endBattle(399n, t + 100);
    H.evolution.hide();
  });

  it('CTL3-2-BOOT-OUTCOME-SAME-BATCH: an overlay left up over an Ongoing battle is closed by the very batch that turns the row terminal, before any frame runs', async () => {
    // WRONG IMPL KILLED (the reviewer's finding): a reconcile that knows only the battle BASE.
    // When the row turns terminal the base returns to the world and the outcome is about to be
    // shown by a later listener, so with no outcome knowledge the overlay survives this batch
    // (the outcome frame would only appear, and only then drop it, a batch later) and the
    // outcome takes focus over a still-painted overlay.
    // ctl-6b CTL6B.2: Escape no longer hides an Ongoing battle (B17), so the overlay is no longer
    // left up "under an Escape-hidden battle". The claim overlay's sign-in-failed callback shows it
    // with no verdict, over the still-shown battle, and no batch runs before the terminal one.
    await bootReady();
    seedWorld(1000);
    startBattle(BATTLE_ID, 1100);
    expect(battleShown(), 'precondition: the battle is on screen').toBe(true);
    opts.onSignInFailed?.('denied');
    expect(
      shownById('claim-overlay'),
      'precondition: the claim overlay is up over the battle',
    ).toBe(true);
    expect(battleShown(), 'precondition: the Ongoing battle is still shown').toBe(true);
    frame(1210); // mirrors the callback-opened overlay onto the stack; not a batch
    // ctl-6c stamps a screen frame pushed over a battle base that was already the base with overBattle.
    // uif-16b (named intentional change): the failed sign-in opens the one Profile frame on Account.
    // Was: claimView.
    expect(stack(), 'precondition: it is a frame over the battle base').toEqual([
      { kind: 'battle', battleId: '101' },
      { kind: 'screen', id: 'profileView', overBattle: '101' },
    ]);

    // No frame runs between here and the assertions: the batch alone must do it.
    // bt-17 (named fixture change): the terminal anchor comes with its Finished tactical row (the
    // results panel shows the outcome); a row-less terminal anchor is hidden and latched dismissed
    // after the purge, so it would push no outcome frame at all.
    seedRenderableBattle(battleRow(BATTLE_ID, 'SideAWins'), 'Finished');
    settle(1300);
    expect(battleShown(), 'the outcome is on screen').toBe(true);
    expect(shownById('claim-overlay'), 'the claim overlay is closed in that same batch').toBe(
      false,
    );
    // uif-16b (named intentional change): the dialog ARIA its hide() strips is the Profile frame
    // root's (`#profile-overlay`). Was: `#claim-overlay`.
    expect(
      rootOf('profile-overlay').getAttribute('aria-modal'),
      'through its own hide()',
    ).toBeNull();
    expect(stack(), 'the world base with the outcome frame only').toEqual([
      { kind: 'world' },
      { kind: 'screen', id: 'battleView' },
    ]);
  });

  it('CTL3-1-BOOT-CLOSE-BEFORE-SHOW: the overlay a battle drops is closed before the battle shows, so the battle remembers the world, not the closed overlay, as its focus return', async () => {
    // BEST EFFORT (mutant 7). WRONG IMPL KILLED: a reconcile registered after the battle's
    // listener. The battle then opens while the quest log still owns focus and records the
    // quest log's anchor as its return target; when the battle ends, focus is handed back INTO
    // the closed overlay instead of the world. The order is observed through that return
    // target: the world canvas is focused before the quest log opens, the quest log's deferred
    // focus moves into it (precondition), and after the battle has come and gone focus must be
    // back on the canvas. Final focus is the same on both orders only if the environment's
    // focus() ignores a hidden element; the precondition asserts focus really moved so a silent
    // non-discrimination reads as a failed precondition, never as a pass.
    await bootReady();
    seedWorld(1000);
    const canvas = document.querySelector('canvas');
    if (canvas === null) throw new Error('the renderer stub did not mount a canvas');
    canvas.focus();
    expect(document.activeElement, 'precondition: the world canvas has focus').toBe(canvas);

    // ctl-11a: the quest log is opened by J (Q is LB now), through the main menu: the leaf is the
    // frame on top, so its deferred focus (the one asserted below) is the one that lands.
    fire('keydown', 'KeyJ', 1010);
    expect(shownById('quest-log-overlay'), 'precondition: the quest log opened').toBe(true);
    await flush();
    expect(
      document.activeElement?.id,
      'precondition: the quest log took focus (its deferred initial focus ran)',
    ).toBe('quest-log-list');

    startBattle(BATTLE_ID, 1100);
    expect(battleShown(), 'precondition: the battle is on screen').toBe(true);
    expect(shownById('quest-log-overlay'), 'precondition: the quest log was closed').toBe(false);
    endBattle(BATTLE_ID, 1200);
    expect(battleShown(), 'precondition: the battle is gone').toBe(false);
    expect(
      document.activeElement,
      'focus is back on the world canvas, not inside the closed quest log',
    ).toBe(canvas);
  });
});

// ==========================================================================================
// ctl-7c: a nav-capable screen frame takes the D-pad (CTL7C.1)
// ==========================================================================================
//
// Same harness, one fresh main.ts per case. The adapter table main.ts hands its screen host is the
// module mock's mutable copy (`H.adapters`), so a case swaps ONE frame's adapter for a recording
// stand-in while every other frame stays legacy. The subject is the quest log: J opens it above the
// main menu (ctl-11a), as does the menu's own Journal entry. Observed: the buttons the
// stand-in is asked, the menu cursor (`__game().navActive`, read-only), the intents sent to the
// stubbed enqueueMove reducer, and `defaultPrevented`. Every case is synchronous after boot, so no
// overlay's deferred focus runs and focus stays on `<body>` for the next open.

/** Swap one frame's adapter for this boot; afterEach (the `restorers` drain) puts it back. */
function swapAdapter(id: string, adapter: unknown): void {
  const previous = H.adapters[id];
  H.adapters[id] = adapter;
  restorers.push(() => {
    H.adapters[id] = previous;
  });
}

/** A stand-in adapter that records every button it is asked. Nav-capable when `nav`. It consumes
 *  the D-pad and LB, answers B / Start / Select as the legacy adapter does (so the frame still
 *  closes), and leaves everything else unhandled. Its state is whatever it was handed. */
function recordingAdapter(seen: NavInput[], nav: boolean): unknown {
  const legacy: Readonly<Record<string, unknown>> = {
    B: { kind: 'pop' },
    Start: { kind: 'popToBase' },
    Select: { kind: 'toggleHelp' },
  };
  const answer = (btn: NavInput): unknown => {
    if (['Up', 'Down', 'Left', 'Right', 'LB'].includes(btn.button)) return 'consumed';
    const result = legacy[btn.button];
    if (result === undefined) return 'unhandled';
    return btn.repeat ? 'consumed' : result;
  };
  return {
    ...(nav ? { nav: true } : {}),
    viewModel: () => undefined,
    init: () => undefined,
    onButton: (_vm: unknown, state: unknown, btn: NavInput) => {
      seen.push(btn);
      return { state, result: answer(btn) };
    },
  };
}

/** A keydown at `t` and its keyup 5 ms later; returns the keydown. */
function tapKey(code: string, t: number): KeyboardEvent {
  const down = fire('keydown', code, t);
  fire('keyup', code, t + 5);
  return down;
}

/** The main menu's active entry while it is open (under a child too), else null. */
const menuCursor = (): string | null =>
  (window as unknown as { __game: () => { navActive: string | null } }).__game().navActive;
const questShown = (): boolean => shownById('quest-log-overlay');

describe('main.ts D-pad on a nav-capable screen (runtime, ctl-7c)', { sequential: true }, () => {
  afterEach(() => {
    for (const r of recorded) r.target.removeEventListener(r.type, r.handler, r.options);
    recorded = [];
    while (restorers.length > 0) restorers.pop()?.();
    delete (document as unknown as { visibilityState?: unknown }).visibilityState;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    H.sessionState = 'hidden';
    raf.cb = null;
    document.body.replaceChildren();
  });

  it('CTL7C-1-BOOT-DPAD: a nav-capable quest log takes ArrowDown and S as Down (opened at the world and over the open main menu): the press is prevented, nothing walks, the menu cursor stays, and a held arrow repeats into it at +350 then every 100 ms on the frame loop; a Down held when B pops it never repeats into the menu; the menu on top still takes the D-pad; the legacy quest log and a stand-in without nav get no D-pad edge', async () => {
    // WRONG IMPL KILLED: a nav screen whose D-pad still goes to the world or is swallowed (red
    // today: a dialogue, shop or heal screen gets no Up/Down), one wired from the menu's place
    // alone (the quest log over the covered main menu would move the HIDDEN menu's cursor, or
    // nothing), a `routeCtx` that checks the covered menu before the nav screen (the frame the
    // player sees gets nothing), repeats that never reach the screen or arrive unflagged, a
    // repeat armed under the quest log that survives its pop and runs the menu cursor on with no
    // key pressed in the menu (the mirror edge must reset it), a host that hands the D-pad to a
    // frame whose adapter is NOT nav-capable (every legacy frame would get arrows it never asked
    // for), and a menu that loses the D-pad while a nav adapter is merely registered for another
    // frame. NOT killed here: a pre-ladder intercept that ignores nav screens (the tail route
    // still delivers and prevents the D-pad press itself); the OS-repeat Enter assertion in
    // main.controls.test.ts `CTL7C-2-BOOT-STATE` pins that.
    await bootReady();
    server(1000, { x: 2, y: 6, ack: 0 });
    const legacyQuestLog = H.adapters.questLogView;
    expect(
      legacyQuestLog,
      'precondition: the mocked table carries the quest log entry',
    ).toBeDefined();
    const seen: NavInput[] = [];
    swapAdapter('questLogView', recordingAdapter(seen, true));

    // --- (a) the quest log opened by its accelerator ----------------------------------------
    // ctl-11a: J (Q is LB now) opens the quest log through the main menu, so (a) now also has the
    // menu beneath it, covered, its cursor on Journal: the nav screen on top still takes the D-pad
    // and the covered menu's cursor must not move. Was: Q, one frame over the world, no menu open.
    tapKey('KeyJ', 1010);
    expect(questShown(), 'a, precondition: J opened the quest log').toBe(true);
    expect(stack(), 'a, precondition: the quest log is above the menu it opened through').toEqual([
      { kind: 'world' },
      { kind: 'screen', id: 'menuView' },
      { kind: 'screen', id: 'questLogView' },
    ]);
    expect(menuCursor(), 'a, precondition: the covered menu`s cursor is on Journal').toBe(
      'journal',
    );
    expect(seen, 'a, precondition: opening asked the adapter nothing').toEqual([]);

    const arrow = fire('keydown', 'ArrowDown', 1100);
    expect(seen, 'a: ArrowDown reaches the quest log adapter as a fresh Down').toEqual([
      { button: 'Down', repeat: false },
    ]);
    expect(arrow.defaultPrevented, 'a: the press is prevented').toBe(true);
    expect(H.sends, 'a: nothing walks').toHaveLength(0);
    expect(menuCursor(), 'a: the covered menu does not move').toBe('journal');
    expect(stack(), 'a: the frame is unchanged').toEqual([
      { kind: 'world' },
      { kind: 'screen', id: 'menuView' },
      { kind: 'screen', id: 'questLogView' },
    ]);

    // Held: the first repeat 350 ms after the press, then one every 100 ms, on the frame loop.
    frame(1449);
    expect(seen, 'a: nothing repeats before +350').toHaveLength(1);
    frame(1450);
    expect(seen, 'a: the first repeat at +350').toEqual([
      { button: 'Down', repeat: false },
      { button: 'Down', repeat: true },
    ]);
    frame(1549);
    expect(seen).toHaveLength(2);
    frame(1550);
    expect(seen, 'a: the next at +450').toHaveLength(3);
    expect(seen.at(-1)).toEqual({ button: 'Down', repeat: true });
    // An OS key-repeat of the held arrow is prevented and is not a second press.
    const osRepeat = fire('keydown', 'ArrowDown', 1560, { init: { repeat: true } });
    expect(osRepeat.defaultPrevented, 'a: the OS repeat is prevented').toBe(true);
    expect(seen).toHaveLength(3);
    fire('keyup', 'ArrowDown', 1600);
    frame(1700);
    frame(2000);
    expect(seen, 'a: the release stops the repeat and asks nothing').toHaveLength(3);

    // S is Down and W is Up too.
    const s = tapKey('KeyS', 2100);
    expect(seen.at(-1), 'a: S is Down').toEqual({ button: 'Down', repeat: false });
    expect(s.defaultPrevented).toBe(true);
    const w = tapKey('KeyW', 2200);
    expect(seen.at(-1), 'a: W is Up').toEqual({ button: 'Up', repeat: false });
    expect(w.defaultPrevented).toBe(true);
    expect(seen).toHaveLength(5);
    expect(H.sends, 'a: no D-pad press under the screen walked').toHaveLength(0);

    // B closes it through the adapter's own pop (ctl-11a: back into the menu it was opened through,
    // one frame; a second B, routed to the menu and not to the stand-in, closes the menu).
    tapKey('Backspace', 2300);
    expect(seen.at(-1)).toEqual({ button: 'B', repeat: false });
    expect(questShown(), 'a: B closed the quest log').toBe(false);
    expect(stack(), 'a: one frame: back into the menu').toEqual([
      { kind: 'world' },
      { kind: 'screen', id: 'menuView' },
    ]);
    tapKey('Backspace', 2350);
    expect(stack(), 'a: the menu`s own B closes it').toEqual([{ kind: 'world' }]);

    // --- (b) the quest log opened over the open main menu, through the menu --------------------
    tapKey('KeyM', 2400);
    expect(overlayShown('menu-overlay'), 'b, precondition: M opened the menu').toBe(true);
    // ctl-11a: the menu remembers the last entry used (CTL5.3), and (a) left it on Journal, so it
    // reopens there. Was: on the first entry, Monsters, with two ArrowDowns to Journal.
    expect(menuCursor(), 'b, precondition: the menu reopens on the entry (a) used').toBe('journal');
    // The menu on top still takes the D-pad while a nav adapter is registered for another frame.
    tapKey('ArrowDown', 2500);
    expect(menuCursor(), 'b: the menu on top moves').toBe('social');
    tapKey('ArrowUp', 2600);
    expect(menuCursor(), 'b, precondition: the cursor is on Journal').toBe('journal');
    const asked = seen.length;
    expect(asked, 'b: the quest log adapter was not asked for the menu`s presses').toBe(6);
    tapKey('Enter', 2700);
    expect(questShown(), 'b, precondition: A on Journal opened the quest log').toBe(true);
    expect(stack(), 'b, precondition: the quest log is above the covered menu').toEqual([
      { kind: 'world' },
      { kind: 'screen', id: 'menuView' },
      { kind: 'screen', id: 'questLogView' },
    ]);

    const over = fire('keydown', 'ArrowDown', 2800);
    expect(seen.slice(asked), 'b: ArrowDown reaches the quest log over the menu').toEqual([
      { button: 'Down', repeat: false },
    ]);
    expect(over.defaultPrevented, 'b: the press is prevented').toBe(true);
    expect(menuCursor(), 'b: the covered menu cursor does not move').toBe('journal');
    frame(3149);
    expect(seen.length - asked).toBe(1);
    frame(3150);
    expect(seen.slice(asked), 'b: the repeat at +350 reaches the quest log').toEqual([
      { button: 'Down', repeat: false },
      { button: 'Down', repeat: true },
    ]);
    frame(3249);
    frame(3250);
    expect(seen.length - asked, 'b: and the next at +450').toBe(3);
    expect(menuCursor(), 'b: the covered menu never moved').toBe('journal');
    fire('keyup', 'ArrowDown', 3260);
    frame(3400);
    expect(seen.length - asked).toBe(3);
    expect(H.sends, 'b: nothing walked').toHaveLength(0);

    // Down held under the quest log, then B pops it: the held Down never repeats into the menu.
    fire('keydown', 'ArrowDown', 3800);
    expect(seen.at(-1), 'b: a fresh Down').toEqual({ button: 'Down', repeat: false });
    tapKey('Backspace', 3900);
    expect(seen.at(-1)).toEqual({ button: 'B', repeat: false });
    expect(questShown(), 'b: B popped the quest log').toBe(false);
    expect(stack(), 'b: the menu is on top again').toEqual([
      { kind: 'world' },
      { kind: 'screen', id: 'menuView' },
    ]);
    const afterPop = seen.length;
    frame(4150);
    frame(4250);
    frame(4500);
    expect(menuCursor(), 'b: the Down held from the quest log does not walk the menu').toBe(
      'journal',
    );
    expect(seen.length, 'b: nor reach the closed quest log').toBe(afterPop);
    fire('keyup', 'ArrowDown', 4600);
    // Control: a fresh press on the menu, now on top, does move it.
    tapKey('ArrowDown', 4700);
    expect(menuCursor(), 'b, control: the menu on top moves for a fresh press').toBe('social');
    expect(seen.length, 'b, control: and the quest log adapter is not asked').toBe(afterPop);

    // --- (c) the shipped legacy quest log adapter: today's behaviour ---------------------------
    tapKey('Escape', 4800);
    expect(overlayShown('menu-overlay'), 'c, precondition: Escape closed the menu').toBe(false);
    swapAdapter('questLogView', legacyQuestLog);
    // ctl-11a: J (Q is LB now) opens it, over the menu it opens through, and J over its own screen
    // acts as Start. Was: Q, one frame over the world, and a second Q to close it.
    tapKey('KeyJ', 4900);
    expect(questShown(), 'c, precondition: J opened the quest log').toBe(true);
    const legacyArrow = fire('keydown', 'ArrowDown', 5000);
    expect(legacyArrow.defaultPrevented, 'c: still prevented (no page scroll)').toBe(true);
    frame(5350);
    frame(5450);
    fire('keyup', 'ArrowDown', 5460);
    expect(questShown(), 'c: the quest log is still open').toBe(true);
    expect(stack()).toEqual([
      { kind: 'world' },
      { kind: 'screen', id: 'menuView' },
      { kind: 'screen', id: 'questLogView' },
    ]);
    expect(seen.length, 'c: the swapped-out stand-in is not asked').toBe(afterPop);
    tapKey('KeyJ', 5500);
    expect(questShown(), 'c: J (its own Start) closed it').toBe(false);

    // --- (c') a recording stand-in WITHOUT nav: the D-pad never reaches it ----------------------
    const plain: NavInput[] = [];
    swapAdapter('questLogView', recordingAdapter(plain, false));
    tapKey('KeyJ', 5600);
    expect(questShown(), "c', precondition: J opened the quest log").toBe(true);
    const plainArrow = fire('keydown', 'ArrowDown', 5700);
    expect(plainArrow.defaultPrevented, "c': the arrow is still prevented").toBe(true);
    frame(6050);
    frame(6150);
    fire('keyup', 'ArrowDown', 6160);
    const plainS = tapKey('KeyS', 6200);
    expect(plainS.defaultPrevented).toBe(true);
    expect(plain, "c': a frame without a nav-capable adapter gets no D-pad edge").toEqual([]);
    // Control: the stand-in is live and is asked for a button it does own.
    tapKey('PageUp', 6300);
    expect(plain, "c', control: PageUp reaches it as LB").toEqual([
      { button: 'LB', repeat: false },
    ]);
    expect(H.sends, 'no D-pad press in this whole case walked').toHaveLength(0);
  });
});

// ==========================================================================================
// ctl-7c round 2: a held D-pad key never repeats across a context change (red-team findings)
// ==========================================================================================
//
// The router's synthesized repeat belongs to the frame the key was pressed in. Every way the
// context can change under a held key must stop it: a frame pushed above (the mirror edge), and a
// base that changes kind under a frame that stays (no frame is pushed or popped then).

describe('main.ts held D-pad and context changes (runtime, ctl-7c)', { sequential: true }, () => {
  afterEach(() => {
    for (const r of recorded) r.target.removeEventListener(r.type, r.handler, r.options);
    recorded = [];
    while (restorers.length > 0) restorers.pop()?.();
    delete (document as unknown as { visibilityState?: unknown }).visibilityState;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    H.sessionState = 'hidden';
    raf.cb = null;
    document.body.replaceChildren();
  });

  it('CTL7C-1-BOOT-BASE-RESET: a D-pad key held on a nav-capable dialogue stops repeating into it when a battle row arrives (the dialogue stays on the stack, suspended, over the new battle base); with no battle the same hold does repeat', async () => {
    // WRONG IMPL KILLED (red-team, a real bug): a base change of kind that clears the world's held
    // set but leaves the router's repeat armed. The stack goes from [world, dialogueView] to
    // [battle, dialogueView]: no frame is pushed or popped (no mirror edge) and the reconcile drops
    // nothing (the conversation suspends), so nothing else resets it, and the arrow held from
    // before the battle keeps driving the dialogue's cursor at 10 Hz under the fight.
    await bootReady();
    seedWorld(1000);
    const seen: NavInput[] = [];
    swapAdapter('dialogueView', recordingAdapter(seen, true));
    const repeats = (): NavInput[] => seen.filter((b) => b.repeat);
    startConversation(1100);
    expect(shownById('dialogue-overlay'), 'precondition: the server opened the dialogue').toBe(
      true,
    );
    expect(stack(), 'precondition: the dialogue is the one frame over the world').toEqual([
      { kind: 'world' },
      { kind: 'screen', id: 'dialogueView' },
    ]);

    // Control: with no battle, the held arrow repeats into the dialogue at +350 and +450.
    fire('keydown', 'ArrowDown', 1200);
    expect(seen, 'control: the press reaches the dialogue').toEqual([
      { button: 'Down', repeat: false },
    ]);
    frame(1549);
    expect(repeats(), 'control: nothing before +350').toEqual([]);
    frame(1550);
    frame(1650);
    expect(repeats(), 'control: the held arrow repeats into the dialogue').toEqual([
      { button: 'Down', repeat: true },
      { button: 'Down', repeat: true },
    ]);
    fire('keyup', 'ArrowDown', 1700);

    // The same hold, and a battle row arrives 100 ms into it.
    fire('keydown', 'ArrowDown', 2000);
    expect(seen.at(-1), 'precondition: a fresh press reaches the dialogue').toEqual({
      button: 'Down',
      repeat: false,
    });
    const before = repeats().length;
    startBattle(BATTLE_ID, 2100);
    expect(stack(), 'precondition: the dialogue is kept, suspended over the battle base').toEqual([
      { kind: 'battle', battleId: '101' },
      { kind: 'screen', id: 'dialogueView' },
    ]);
    frame(2350);
    frame(2450);
    frame(2550);
    expect(
      repeats().length,
      'the arrow held from before the battle never repeats into the suspended dialogue',
    ).toBe(before);
    fire('keyup', 'ArrowDown', 2600);
    expect(H.sends, 'nothing walked').toHaveLength(0);
  });

  it('CTL7C-1-BOOT-PUSH-RESET: Up held on the open main menu, A opens the nav-capable Journal above it while Up is still down: the held Up never repeats into the Journal and the covered menu does not move; a fresh Up press in the Journal does reach it', async () => {
    // WRONG IMPL KILLED (M5d): a push mirror edge that no longer resets the repeat (or resets it
    // only for a pop). The Up pressed on the menu stays armed, the Journal takes the D-pad, and
    // 350 ms after the press the player's cursor in a screen they just opened moves with no key
    // pressed in it.
    await bootReady();
    server(1000, { x: 2, y: 6, ack: 0 });
    const seen: NavInput[] = [];
    swapAdapter('questLogView', recordingAdapter(seen, true));
    tapKey('KeyM', 1010);
    tapKey('ArrowDown', 1100);
    tapKey('ArrowDown', 1200);
    tapKey('ArrowDown', 1300);
    expect(menuCursor(), 'precondition: the cursor is on Social').toBe('social');

    fire('keydown', 'ArrowUp', 2000);
    expect(menuCursor(), 'precondition: Up moved the cursor to Journal').toBe('journal');
    fire('keydown', 'Enter', 2050); // A opens the Journal; Up is still down (its repeat: 2350)
    fire('keyup', 'Enter', 2055);
    expect(questShown(), 'precondition: A on Journal opened the quest log').toBe(true);
    expect(stack(), 'precondition: the Journal is above the covered menu').toEqual([
      { kind: 'world' },
      { kind: 'screen', id: 'menuView' },
      { kind: 'screen', id: 'questLogView' },
    ]);
    for (const t of [2349, 2350, 2450, 2700]) frame(t);
    expect(seen, 'the Up held since before the Journal opened never reaches it').toEqual([]);
    expect(menuCursor(), 'and the covered menu did not move').toBe('journal');
    fire('keyup', 'ArrowUp', 2800);

    // Control: a fresh Up in the Journal is the Journal's.
    tapKey('ArrowUp', 2900);
    expect(seen, 'control: a fresh press reaches the Journal').toEqual([
      { button: 'Up', repeat: false },
    ]);
    expect(H.sends, 'nothing walked').toHaveLength(0);
  });
});

// ==========================================================================================
// ctl-10a: world A and Y act on what the wasm rule says you face; T retired (CTL10A.1-3)
// ==========================================================================================
//
// Same harness, one fresh main.ts per case. The interaction RULE is the wasm export
// `interact_candidates_coded(ownX, ownY, facingCode /* N0 S1 E2 W3 */, zone, entities)`, stubbed
// here (`H.interact`) and recorded (`H.interactCalls`). `entities` is the marshalled list
// `{ kind: 'npc' | 'heal' | 'player', x, y, zone, id: decimal string }` (an NPC at its
// character-row tile, a heal location, another player; the own character excluded) and the answer
// is a list of indices into it. Each case installs the rule it needs: `pick(...)` names entities
// by kind and id whatever their tile (the stub is the ONLY rule, so a TS rule left in main.ts shows
// up as a disagreement), `facedTileRule` transcribes game-core's faced-tile-then-own-tile rule.
//
// Observed: the reducers called and their arguments (`H.callArgs`), which frames are shown, the
// read-only `__game().stack`, the `#status` line, and the chip `#interact-prompt` (its exact text,
// or the picker / action-sheet rows rendered inside it as nav rows). The chip is repainted by the
// frame loop, so a case runs a frame before it reads the chip. A case that changes the rule mid-way
// delivers a store batch after it: the candidates are memoised per batch, position and facing.

const EM_DASH = String.fromCharCode(0x2014);
const ELLIPSIS = String.fromCharCode(0x2026);
const RIVAL_IDENTITY = 'ef'.repeat(32);
const RIVAL_ENTITY = 20n;

/** One marshalled entity, as main.ts hands it to the wasm rule. */
interface WireEntity {
  readonly kind: string;
  readonly x: number;
  readonly y: number;
  readonly zone: number;
  readonly id: string;
}

/** A stand-in for the wasm rule: the indices of the candidates, from the export's arguments. */
type InteractRule = (
  ownX: number,
  ownY: number,
  facing: number,
  zone: number,
  entities: readonly WireEntity[],
) => number[];

/** Install `rule` as the stubbed `interact_candidates_coded` for this boot. */
function useRule(rule: InteractRule): void {
  H.interact = (...args: unknown[]) => {
    const [x, y, facing, zone, entities] = args;
    if (!Array.isArray(entities)) return [];
    return rule(
      x as number,
      y as number,
      facing as number,
      zone as number,
      entities as WireEntity[],
    );
  };
}

/** A rule that names exactly these entities (by kind and id), in this order, wherever they stand. */
function pick(...keys: ReadonlyArray<readonly [string, string]>): InteractRule {
  return (_x, _y, _facing, _zone, entities) =>
    keys.flatMap(([kind, id]) => {
      const at = entities.findIndex((e) => e.kind === kind && e.id === id);
      return at === -1 ? [] : [at];
    });
}

/** A rule that names every NPC in the list, wherever it stands. */
function everyNpc(
  _x: number,
  _y: number,
  _facing: number,
  _zone: number,
  entities: readonly WireEntity[],
): number[] {
  return entities.flatMap((e, i) => (e.kind === 'npc' ? [i] : []));
}

const FACING_DELTA: Readonly<Record<number, readonly [number, number]>> = {
  0: [0, -1],
  1: [0, 1],
  2: [1, 0],
  3: [-1, 0],
};
const KIND_ORDER: Readonly<Record<string, number>> = { npc: 0, heal: 1, player: 2 };

/** game-core's rule (CTL9.1), transcribed as a stub: the entities on the faced tile, else on the
 *  own tile; same zone only; by kind (NPC, heal, player), then by numeric id. */
function facedTileRule(
  x: number,
  y: number,
  facing: number,
  zone: number,
  entities: readonly WireEntity[],
): number[] {
  const delta = FACING_DELTA[facing];
  if (delta === undefined) return [];
  const on = (tx: number, ty: number): number[] =>
    entities
      .map((e, i) => ({ e, i }))
      .filter(({ e }) => e.zone === zone && e.x === tx && e.y === ty)
      .sort(
        (a, b) =>
          (KIND_ORDER[a.e.kind] ?? 9) - (KIND_ORDER[b.e.kind] ?? 9) ||
          Number(a.e.id) - Number(b.e.id),
      )
      .map(({ i }) => i);
  const front = on(x + delta[0], y + delta[1]);
  return front.length > 0 ? front : on(x, y);
}

/** One NPC row and its character at (`x`, `y`), with no flush. */
function placeNpc(
  entityId: bigint,
  npcId: string,
  x: number,
  y: number,
  interaction: StoreNpcRow['interaction'],
  t: number,
): void {
  opts.store.upsertNpc({
    entityId,
    npcId,
    zoneId: 0,
    homeX: x,
    homeY: y,
    wanderRadius: 0,
    dialogueTreeId: 'no-such-tree',
    interaction,
  });
  opts.store.upsertCharacter(
    {
      entityId,
      zoneId: 0,
      tileX: x,
      tileY: y,
      facing: 'South',
      action: 'Idle',
      moveStartedAtMs: 0n,
      ackedSeq: 0n,
      writtenAtMs: 0n,
      held: false,
    },
    t,
  );
}

/** A heal location row, free and with no cooldown, with no flush. */
function healLocation(locationId: number, tileX: number, tileY: number): void {
  opts.store.upsertHealLocation({
    locationId,
    zoneId: 0,
    tileX,
    tileY,
    costQty: 0,
    cooldownMs: 0,
    costCurrency: 0n,
  });
}

/** Another player (online unless `online` is false) and its character at (`x`, `y`), with no flush. */
function placeRival(x: number, y: number, t: number, online = true): void {
  placePlayer(RIVAL_IDENTITY, RIVAL_ENTITY, 'Rival', x, y, t, online);
}

/** One other player and its character at (`x`, `y`), with no flush (ctl-10b: any number may stand
 *  about, each with its own identity and entity id). */
function placePlayer(
  identity: string,
  entityId: bigint,
  name: string,
  x: number,
  y: number,
  t: number,
  online = true,
): void {
  opts.store.upsertPlayer({ identity, entityId, name, online, discriminator: 0, leadLevel: 0 });
  opts.store.upsertCharacter(
    {
      entityId,
      zoneId: 0,
      tileX: x,
      tileY: y,
      facing: 'West',
      action: 'Idle',
      moveStartedAtMs: 0n,
      ackedSeq: 0n,
      writtenAtMs: 0n,
      held: false,
    },
    t,
  );
}

const chip = (): HTMLElement => rootOf('interact-prompt');
/** The picker / action-sheet rows rendered inside the chip. */
const chipOptions = (): HTMLElement[] => [
  ...chip().querySelectorAll<HTMLElement>('[role="option"]'),
];
const chipRowTexts = (): string[] => chipOptions().map((row) => (row.textContent ?? '').trim());
const chipText = (): string => (chip().textContent ?? '').trim();
const talkArgs = (): unknown[] => H.callArgs.filter((c) => c.name === 'talk').map((c) => c.args);
const healArgs = (): unknown[] =>
  H.callArgs.filter((c) => c.name === 'healParty').map((c) => c.args);
/** The location ids the heal frame's list is bound to. */
const healListIds = (): Array<string | undefined> =>
  [...document.querySelectorAll<HTMLElement>('#heal-list li')].map((li) => li.dataset.locationId);
const healShown = (): boolean => shownById('heal-overlay');
const statusLine = (): string => document.getElementById('status')?.textContent ?? '';
const WORLD_ONLY = [{ kind: 'world' }];
const HEAL_STACK = [{ kind: 'world' }, { kind: 'screen', id: 'healView' }];

describe('main.ts world A / Y act on the wasm candidates; T retired (runtime, ctl-10a)', {
  sequential: true,
}, () => {
  afterEach(() => {
    for (const r of recorded) r.target.removeEventListener(r.type, r.handler, r.options);
    recorded = [];
    while (restorers.length > 0) restorers.pop()?.();
    delete (document as unknown as { visibilityState?: unknown }).visibilityState;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    H.sessionState = 'hidden';
    raf.cb = null;
    document.body.replaceChildren();
  });

  it('CTL10A-1-BOOT-A-TALK: A at the world with one dialogue NPC candidate sends talk once with that NPC`s entity id; a shop NPC candidate is talked to the same way; nothing else is sent and no frame opens', async () => {
    // WRONG IMPL KILLED: A at the world doing nothing (today), a talk sent with the wrong id or a
    // dropped argument, two talks for one press, a shop NPC that opens the shop directly instead of
    // the greet-then-shop talk, and an A that also pushes a frame.
    await bootReady();
    useRule(pick(['npc', '11']));
    seedWorld(1000);
    frame(1005);
    tapKey('Enter', 1010);
    expect(talkArgs(), 'one talk, to the candidate').toEqual([{ npcEntityId: NPC_ENTITY }]);
    expect(H.calls, 'and nothing else').toEqual(['talk']);
    expect(stack(), 'no frame is pushed by the talk itself').toEqual(WORLD_ONLY);
    expect(H.sends, 'A walks nowhere').toHaveLength(0);

    // A shop NPC: the shop opens through the greet-then-shop conversation, so A talks to it.
    placeNpc(13n, 'keeper', 2, 5, { kind: 'shop', shopId: 3 }, 1020);
    useRule(pick(['npc', '13']));
    settle(1020);
    frame(1030);
    tapKey('Enter', 1040);
    expect(talkArgs(), 'the shop NPC is talked to by its own id').toEqual([
      { npcEntityId: NPC_ENTITY },
      { npcEntityId: 13n },
    ]);
    expect(shownById('shop-overlay'), 'no shop opens without the conversation').toBe(false);
    expect(stack()).toEqual(WORLD_ONLY);
  });

  it('CTL10A-1-BOOT-WASM-RULE: the wasm export is the ONLY rule: it is asked with the own x, y, facing code, zone and the marshalled entities, A talks to an NPC five tiles away when the rule names it, and sends nothing with an NPC directly ahead when the rule names none', async () => {
    // WRONG IMPL KILLED: a TypeScript range or facing rule kept in main.ts (it would refuse the NPC
    // five tiles away, or talk to the one directly ahead the rule rejected); arguments in another
    // order, the facing as a name instead of its code, the NPC at its HOME instead of its character
    // tile, ids as numbers or bigints instead of decimal strings, the own character in the list, and
    // a client-side range filter that drops the far NPC from the list.
    await bootReady();
    useRule(pick(['npc', '13']));
    seedWorld(1000);
    // The far NPC's home is elsewhere: only its character row says where it stands.
    opts.store.upsertNpc({
      entityId: 13n,
      npcId: 'far',
      zoneId: 0,
      homeX: 0,
      homeY: 0,
      wanderRadius: 3,
      dialogueTreeId: 'no-such-tree',
      interaction: { kind: 'dialogue' },
    });
    opts.store.upsertCharacter(
      {
        entityId: 13n,
        zoneId: 0,
        tileX: 7,
        tileY: 6,
        facing: 'West',
        action: 'Idle',
        moveStartedAtMs: 0n,
        ackedSeq: 0n,
        writtenAtMs: 0n,
        held: false,
      },
      1010,
    );
    settle(1010);
    frame(1020);
    tapKey('Enter', 1030);
    expect(talkArgs(), 'the rule named the NPC five tiles away: A talks to it').toEqual([
      { npcEntityId: 13n },
    ]);

    const args = H.interactCalls.at(-1);
    expect(args, 'precondition: the rule was consulted').toBeDefined();
    expect(
      args?.slice(0, 4),
      'own x, own y, the facing code (East is 2), the zone of the own row',
    ).toEqual([2, 6, 2, 0]);
    const wire = args?.[4] as WireEntity[];
    expect(wire, 'two NPCs, no heal location, no other player, not the own character').toHaveLength(
      2,
    );
    expect(wire).toEqual(
      expect.arrayContaining([
        { kind: 'npc', x: 3, y: 6, zone: 0, id: '11' },
        { kind: 'npc', x: 7, y: 6, zone: 0, id: '13' },
      ]),
    );

    // The rule names nobody while a dialogue NPC stands directly ahead: A sends nothing.
    useRule(() => []);
    settle(1040);
    frame(1050);
    tapKey('Enter', 1060);
    expect(talkArgs(), 'no candidate: no talk, whatever stands ahead').toEqual([
      { npcEntityId: 13n },
    ]);
    expect(H.calls, 'and nothing else').toEqual(['talk']);
    expect(stack()).toEqual(WORLD_ONLY);
  });

  it('CTL10A-1-BOOT-BEHIND: with an NPC directly behind the character neither KeyT nor A talks and the chip is hidden; once that NPC`s character stands on the faced tile, A talks to it', async () => {
    // WRONG IMPL KILLED (r2-024, RED today): the nearest-in-range rule that ignores facing (KeyT
    // talks to the NPC behind), a KeyT kept as an interact key, and an A that interacts with
    // something the rule did not name. The control proves the rule stub and A are live here.
    await bootReady();
    useRule(facedTileRule);
    placeNpc(NPC_ENTITY, 'guide', 1, 6, { kind: 'dialogue' }, 1000);
    server(1000, { x: 2, y: 6, ack: 0 }); // the character faces East; the guide stands West
    frame(1005);
    fire('keydown', 'KeyT', 1010);
    fire('keyup', 'KeyT', 1012);
    expect(talkCalls(), 'KeyT: no talk to an NPC behind').toBe(0);
    tapKey('Enter', 1020);
    expect(talkCalls(), 'A: no talk either').toBe(0);
    expect(H.interactCalls.length, 'precondition: the rule was consulted').toBeGreaterThan(0);
    frame(1030);
    expect(promptShown(), 'the chip advertises nothing').toBe(false);

    // Control: the same NPC's character moves onto the faced tile.
    opts.store.upsertCharacter(
      {
        entityId: NPC_ENTITY,
        zoneId: 0,
        tileX: 3,
        tileY: 6,
        facing: 'South',
        action: 'Idle',
        moveStartedAtMs: 0n,
        ackedSeq: 0n,
        writtenAtMs: 0n,
        held: false,
      },
      1040,
    );
    settle(1040);
    frame(1050);
    tapKey('Enter', 1060);
    expect(talkArgs(), 'control: faced, A talks to it').toEqual([{ npcEntityId: NPC_ENTITY }]);
  });

  it('CTL10A-1-BOOT-HEAL: A on a heal location candidate opens the heal frame alone, bound to THAT location (its Yes sends healParty with that id, not the first location loaded); a heal NPC candidate binds its own location the same way', async () => {
    // WRONG IMPL KILLED (B13): a heal bound to the first location in the store (7 is loaded first),
    // a heal that sends healParty at once instead of opening the frame, a frame opened together
    // with something else, a heal NPC treated as a talk, and an open that binds no location (Yes
    // would be disabled and send nothing).
    await bootReady();
    useRule(pick(['heal', '9']));
    healLocation(7, 1, 1);
    healLocation(9, 3, 6);
    server(1000, { x: 2, y: 6, ack: 0 });
    frame(1005);
    tapKey('Enter', 1010);
    expect(healShown(), 'A opened the heal frame').toBe(true);
    expect(stack(), 'alone, over the world').toEqual(HEAL_STACK);
    expect(healListIds(), 'bound to the candidate location').toEqual(['9']);
    expect(H.calls, 'opening the frame sends no reducer').toEqual([]);
    tapKey('Enter', 1100); // Yes is the default
    expect(healArgs(), 'Yes heals at THAT location').toEqual([{ locationId: 9 }]);
    expect(H.calls).toEqual(['healParty']);

    // A heal NPC (location 7) is the next candidate.
    tapKey('Escape', 1200);
    expect(stack(), 'precondition: Start closed the heal frame').toEqual(WORLD_ONLY);
    placeNpc(12n, 'nurse', 2, 5, { kind: 'heal', locationId: 7 }, 1210);
    useRule(pick(['npc', '12']));
    settle(1210);
    frame(1220);
    tapKey('Enter', 1230);
    expect(stack(), 'the heal NPC opens the heal frame').toEqual(HEAL_STACK);
    expect(healListIds(), 'bound to the NPC`s own location').toEqual(['7']);
    expect(talkCalls(), 'a heal NPC is not talked to').toBe(0);
    tapKey('Enter', 1300);
    expect(healArgs(), 'its Yes heals at the NPC`s location').toEqual([
      { locationId: 9 },
      { locationId: 7 },
    ]);
  });

  it('CTL10A-1-BOOT-PICKER: with two actionable candidates A opens a picker of entity x action as nav rows inside #interact-prompt; ArrowDown then A runs the SECOND row; while it is open the D-pad walks nowhere; B closes it; a row whose candidate is gone runs nothing; movement is live after', async () => {
    // WRONG IMPL KILLED: A running the first candidate when there are two (no picker), rows rendered
    // anywhere but the chip, rows without the nav kit's listbox / is-active / aria-selected marking,
    // rows in another order or with another text, a picker that ignores the cursor (the first row
    // runs), a picker under which W still walks, a B that leaves it open, a picker that runs a row
    // whose candidate a batch removed, and a picker that leaves movement dead after it closes.
    await bootReady();
    useRule(pick(['npc', '11'], ['heal', '9']));
    healLocation(9, 2, 5);
    seedWorld(1000);
    frame(1005);
    expect(chipOptions(), 'precondition: no picker before A').toEqual([]);

    tapKey('Enter', 1010);
    frame(1015);
    expect(chip().querySelector('[role="listbox"]'), 'the picker is a nav listbox').not.toBeNull();
    // uif-12 (UIF12.2, named intentional change): every picker / action sheet ends with a Close
    // row, so each row list and row count in the CTL10A-* cases below gains one trailing row.
    expect(chipRowTexts(), 'one row per entity x action, in candidate order, then Close').toEqual([
      `Talk ${EM_DASH} guide`,
      `Heal ${EM_DASH} Healer`,
      'Close',
    ]);
    expect(
      chipOptions().map((row) => row.getAttribute('aria-selected')),
      'the first row is selected',
    ).toEqual(['true', 'false', 'false']);
    expect(chipOptions().map((row) => row.classList.contains('is-active'))).toEqual([
      true,
      false,
      false,
    ]);
    expect(promptShown(), 'the chip holding the picker is shown').toBe(true);
    expect(H.calls, 'opening the picker sends nothing').toEqual([]);

    tapKey('ArrowDown', 1020);
    frame(1025);
    expect(
      chipOptions().map((row) => row.getAttribute('aria-selected')),
      'Down moves to the second row',
    ).toEqual(['false', 'true', 'false']);
    expect(chipOptions().map((row) => row.classList.contains('is-active'))).toEqual([
      false,
      true,
      false,
    ]);
    expect(H.sends, 'Down under the picker walks nowhere').toHaveLength(0);

    tapKey('Enter', 1030);
    expect(stack(), 'A ran the SECOND row: the heal frame').toEqual(HEAL_STACK);
    expect(healListIds()).toEqual(['9']);
    expect(talkCalls(), 'and not the first').toBe(0);

    tapKey('Escape', 1040);
    expect(stack(), 'precondition: Start closed the heal frame').toEqual(WORLD_ONLY);
    frame(1050);
    expect(chipOptions(), 'the picker is gone').toEqual([]);

    // Reopened: W under it walks nowhere; B closes it.
    tapKey('Enter', 1060);
    frame(1065);
    expect(chipOptions(), 'precondition: A reopened the picker (+ Close)').toHaveLength(3);
    tapKey('KeyW', 1070);
    frame(1075);
    expect(H.sends, 'W under the picker sends no move').toHaveLength(0);
    expect(chipOptions(), 'and the picker is still open (+ Close)').toHaveLength(3);
    tapKey('Backspace', 1080);
    frame(1085);
    expect(chipOptions(), 'B closed the picker').toEqual([]);
    expect(H.calls, 'closing runs nothing').toEqual([]);

    // A row whose candidate is gone runs nothing.
    tapKey('Enter', 1090);
    tapKey('ArrowDown', 1095);
    frame(1100);
    expect(chipOptions(), 'precondition: the picker is open again (+ Close)').toHaveLength(3);
    useRule(() => []);
    settle(1110);
    tapKey('Enter', 1120);
    expect(healShown(), 'the heal row is no longer a candidate: no heal frame').toBe(false);
    expect(H.calls, 'and nothing is sent').toEqual([]);
    expect(stack()).toEqual(WORLD_ONLY);
    frame(1130);
    expect(chipOptions(), 'the picker does not stay open').toEqual([]);

    // Movement is live again.
    tapKey('KeyW', 1140);
    // np-c2 (named intentional change): the W press sends a Face of North (the row faces East, so
    // game-core turns the character; the subject is that movement is live). Was: ['North'].
    expect(dirs(), 'a W press with no picker walks').toEqual(['Face:North']);
  });

  it('CTL10A-1-BOOT-NONE: with no candidate A consults the rule and does nothing: no reducer, no frame, an empty #status, no chip; Y does nothing either', async () => {
    // WRONG IMPL KILLED: an A that never asks the wasm rule (it decides nothing at all, today), a
    // "nothing here" toast on the status line, an A that falls back to a TS rule and talks to the
    // NPC standing ahead (the rule named none), and an empty picker or sheet left in the chip.
    await bootReady();
    useRule(() => []);
    seedWorld(1000); // a dialogue NPC stands on the faced tile; the rule names nobody
    tapKey('Enter', 1010);
    expect(H.interactCalls.length, 'A consulted the wasm rule').toBeGreaterThan(0);
    expect(H.calls, 'no reducer').toEqual([]);
    expect(stack(), 'no frame').toEqual(WORLD_ONLY);
    expect(statusLine(), 'no toast').toBe('');
    frame(1020);
    expect(promptShown(), 'no chip').toBe(false);
    expect(chipOptions(), 'no picker').toEqual([]);

    tapKey('KeyF', 1030);
    frame(1040);
    expect(H.calls, 'Y: no reducer').toEqual([]);
    expect(chipOptions(), 'Y: no sheet').toEqual([]);
    expect(stack()).toEqual(WORLD_ONLY);
    expect(statusLine()).toBe('');
  });

  it('CTL10A-1-BOOT-LONE-PLAYER: another player is marshalled as a player entity; a lone ONLINE player candidate offers Trade and Challenge (the chip reads Choose, A and Y open a two-row picker / sheet and send nothing), while an OFFLINE player offers nothing: A and Y do nothing and the chip is hidden', async () => {
    // INTENTIONAL CHANGE (ctl-10b, CTL10B.1): a lone player used to have no action until ctl-10b
    // (the case asserted "A and Y do nothing"); an online player now offers Trade then Challenge, so
    // that half is retargeted to the picker rows, and the "nothing" half is kept for an OFFLINE
    // player (eligibility: only an online player offers actions).
    // WRONG IMPL KILLED: other players left out of the list (ctl-10b's trade and challenge could
    // never find them), a player candidate given no action, an action sent by merely opening the
    // picker, a player offered Challenge before Trade, an offline player offered anything, a chip
    // hidden for an actionable player, and a status-line toast for it.
    await bootReady();
    useRule(pick(['player', '20']));
    placeRival(3, 6, 1000);
    server(1000, { x: 2, y: 6, ack: 0 });
    frame(1005);
    const wire = H.interactCalls.at(-1)?.[4] as WireEntity[] | undefined;
    expect(wire, 'precondition: the rule was consulted').toBeDefined();
    expect(wire, 'the other player is marshalled').toEqual([
      { kind: 'player', x: 3, y: 6, zone: 0, id: '20' },
    ]);
    expect(promptShown(), 'a lone online player: the chip shows').toBe(true);
    expect(chipText(), 'two actions: Choose').toBe(`[Enter] Choose${ELLIPSIS}`);

    tapKey('Enter', 1010);
    frame(1015);
    // uif-12 (UIF12.2, named intentional change): + the trailing Close row.
    expect(chipRowTexts(), 'A: Trade first, then Challenge, then Close').toEqual([
      `Trade ${EM_DASH} Rival`,
      `Challenge ${EM_DASH} Rival`,
      'Close',
    ]);
    expect(H.calls, 'opening the picker sends nothing').toEqual([]);
    tapKey('Backspace', 1020);
    frame(1025);
    expect(chipOptions(), 'B closes the picker').toEqual([]);
    tapKey('KeyF', 1030);
    frame(1035);
    expect(chipRowTexts(), 'Y: the same two rows, then Close').toEqual([
      `Trade ${EM_DASH} Rival`,
      `Challenge ${EM_DASH} Rival`,
      'Close',
    ]);
    expect(H.calls, 'Y sends nothing').toEqual([]);
    tapKey('Backspace', 1040);
    frame(1045);
    expect(chipOptions()).toEqual([]);

    // An offline player offers nothing.
    placeRival(3, 6, 1100, false);
    settle(1100);
    frame(1105);
    expect(promptShown(), 'an offline player: no chip').toBe(false);
    tapKey('Enter', 1110);
    frame(1115);
    expect(H.calls, 'A: nothing').toEqual([]);
    expect(chipOptions(), 'A: no picker').toEqual([]);
    tapKey('KeyF', 1120);
    frame(1125);
    expect(H.calls, 'Y: nothing').toEqual([]);
    expect(chipOptions(), 'Y: no sheet').toEqual([]);
    expect(stack()).toEqual(WORLD_ONLY);
    expect(statusLine()).toBe('');
    expect(promptShown()).toBe(false);
  });

  it('CTL10A-1-BOOT-HELD-A: an Enter held after it opened the heal frame (OS key-repeat and the frame loop`s repeat clock) never answers Yes; a fresh press does', async () => {
    // WRONG IMPL KILLED: a held Enter that reaches the heal frame it just opened and pays for a heal
    // the player never confirmed (an A delivered on every repeat, or a router repeat armed for A).
    await bootReady();
    useRule(pick(['heal', '9']));
    healLocation(9, 3, 6);
    server(1000, { x: 2, y: 6, ack: 0 });
    frame(1005);
    fire('keydown', 'Enter', 1010); // held: no keyup
    expect(stack(), 'precondition: the press opened the heal frame').toEqual(HEAL_STACK);
    fire('keydown', 'Enter', 1040, { init: { repeat: true } });
    fire('keydown', 'Enter', 1070, { init: { repeat: true } });
    for (const t of [1100, 1360, 1460, 1700]) frame(t);
    expect(healArgs(), 'the held Enter heals nothing').toEqual([]);
    expect(stack(), 'and the frame stays open').toEqual(HEAL_STACK);

    fire('keyup', 'Enter', 1800);
    tapKey('Enter', 1900);
    expect(healArgs(), 'control: a fresh A on Yes heals').toEqual([{ locationId: 9 }]);
  });

  it('CTL10A-1-BOOT-IN-FRAME: A on an open heal frame, with the healer still faced, confirms that frame once and never re-opens or re-binds it; A at a battle base with an NPC faced sends no talk', async () => {
    // WRONG IMPL KILLED: a world interact that also runs above the base (A on the heal frame would
    // re-bind it to the location the rule names now, or re-open it, instead of answering Yes), and
    // one that runs at a battle base (a talk sent from inside a fight).
    await bootReady();
    useRule(pick(['heal', '9']));
    healLocation(7, 1, 1);
    healLocation(9, 3, 6);
    placeNpc(NPC_ENTITY, 'guide', 3, 6, { kind: 'dialogue' }, 1000);
    server(1000, { x: 2, y: 6, ack: 0 });
    frame(1005);
    tapKey('Enter', 1010);
    expect(stack(), 'precondition: A opened the heal frame').toEqual(HEAL_STACK);
    expect(healListIds()).toEqual(['9']);

    // The rule now names the OTHER location, under a fresh batch.
    useRule(pick(['heal', '7']));
    settle(1020);
    frame(1030);
    tapKey('Enter', 1040);
    expect(healArgs(), 'A confirmed the open frame`s own location, once').toEqual([
      { locationId: 9 },
    ]);
    expect(healListIds(), 'the frame was not re-bound').toEqual(['9']);
    expect(stack(), 'nor re-opened').toEqual(HEAL_STACK);

    tapKey('Escape', 1100);
    expect(stack(), 'precondition: Start closed the heal frame').toEqual(WORLD_ONLY);

    // A battle base with the guide named by the rule.
    useRule(pick(['npc', '11']));
    startBattle(BATTLE_ID, 1200);
    frame(1210);
    expect(stack()[0], 'precondition: the base is the battle').toEqual({
      kind: 'battle',
      battleId: '101',
    });
    tapKey('Enter', 1220);
    expect(talkCalls(), 'A at a battle base sends no talk').toBe(0);

    endBattle(BATTLE_ID, 1300);
    frame(1310);
    tapKey('Enter', 1320);
    expect(talkArgs(), 'control: at the world the same A talks').toEqual([
      { npcEntityId: NPC_ENTITY },
    ]);
  });

  it('CTL10A-1-BOOT-MEMO: the wasm rule is called once per change of batch, position or facing: five quiet frames make one call, A and Y reuse it, a facing-only turn makes one more, and every applied batch makes one more', async () => {
    // WRONG IMPL KILLED: a call per frame (the spec forbids it), a call per press (A and Y must
    // reuse the frame's answer), a memo keyed on position only (a turn in place would keep a stale
    // candidate list: the chip would name what the character no longer faces), a memo keyed on the
    // AUTHORITATIVE facing (the turn below is predicted, not yet acked), and a memo with no batch in
    // its key (a batch that changes the world around a standing character would not be seen).
    await bootReady();
    useRule(facedTileRule);
    seedWorld(1000);
    const calls = (): number => H.interactCalls.length;
    for (const t of [1010, 1020, 1030, 1040, 1050]) frame(t);
    expect(calls(), 'five frames with nothing changed: one call').toBe(1);

    tapKey('Enter', 1060);
    expect(talkCalls(), 'precondition: A acted on the memoised candidate').toBe(1);
    tapKey('KeyF', 1070);
    frame(1075);
    // uif-12 (UIF12.2, named intentional change): Talk, then Close.
    expect(chipOptions(), 'precondition: Y opened the guide`s sheet').toHaveLength(2);
    tapKey('Backspace', 1080);
    frame(1085);
    expect(calls(), 'A, Y and the frames after them reuse the memo').toBe(1);

    // A facing-only change: the character faces East, so the W press is a Face of North that
    // turns it on (2, 6) and moves nothing (game-core's rule; no tile needs blocking).
    tapKey('KeyW', 1100);
    // np-c2 (named intentional change): the turn is the press's own Face of North, from a row
    // facing East, with no tile blocked. Was: ['North'], a Step turned by a blocked (2, 5).
    expect(dirs(), 'precondition: the turn was sent as a Face').toEqual(['Face:North']);
    for (const t of [1110, 1120, 1130]) frame(t);
    expect(calls(), 'the predicted facing changed, the position did not: one more call').toBe(2);
    expect(H.interactCalls.at(-1)?.slice(0, 3), 'asked about the same tile, facing North').toEqual([
      2, 6, 0,
    ]);

    // A batch that acks the turn (the row still faces East): one more call.
    settle(1200);
    frame(1210);
    frame(1220);
    expect(calls(), 'an applied batch: one more call').toBe(3);
    // A batch that changes nothing the character can see: still one more call.
    settle(1300);
    frame(1310);
    frame(1320);
    expect(calls(), 'every applied batch: one more call').toBe(4);
    expect(H.interactCalls.at(-1)?.slice(0, 4)).toEqual([2, 6, 2, 0]);
  });

  it('CTL10A-1-BOOT-SHEET-LIFETIME: a picker left open closes when a frame pushes (KeyB opens the Box) and never comes back when the Box closes; movement works after', async () => {
    // WRONG IMPL KILLED: a picker that survives under the Box (and reappears over the world when the
    // Box closes, eating the next A), one that keeps the D-pad after the push (the world stays dead),
    // and an accelerator swallowed by the picker (KeyB would not open the Box).
    await bootReady();
    useRule(pick(['npc', '11'], ['heal', '9']));
    healLocation(9, 2, 5);
    seedWorld(1000);
    frame(1005);
    tapKey('Enter', 1010);
    frame(1015);
    // uif-12 (UIF12.2, named intentional change): two rows + Close.
    expect(chipOptions(), 'precondition: the picker is open').toHaveLength(3);

    // ctl-11a: B opens the Box through the main menu, so the Box is a frame above the menu (was
    // [world, boxView]); B again, its own key, acts as Start and closes both.
    tapKey('KeyB', 1020);
    expect(boxShown(), 'the accelerator under the picker opens the Box').toBe(true);
    expect(stack()).toEqual([
      { kind: 'world' },
      { kind: 'screen', id: 'menuView' },
      { kind: 'screen', id: 'boxView' },
    ]);
    frame(1030);
    expect(promptShown(), 'no picker and no chip over the Box').toBe(false);

    tapKey('KeyB', 1040);
    expect(boxShown(), 'precondition: the Box closed').toBe(false);
    expect(stack()).toEqual(WORLD_ONLY);
    frame(1050);
    expect(chipOptions(), 'the picker never comes back').toEqual([]);
    expect(chipText(), 'the chip is the plain choose prompt again').toBe(
      `[Enter] Choose${ELLIPSIS}`,
    );
    tapKey('KeyW', 1060);
    // np-c2 (named intentional change): the W press sends a Face of North (the row faces East, so
    // game-core turns the character; the subject is that movement is live). Was: ['North'].
    expect(dirs(), 'movement works after').toEqual(['Face:North']);
  });

  it('CTL10A-1-BOOT-PREDICTED: the rule is asked about the PREDICTED position and facing (what is drawn), not the authoritative row, with the zone from the row', async () => {
    // WRONG IMPL KILLED: candidates read from the authoritative row (it still faces the guide, so A
    // would talk to an NPC the player sees behind them until the server acks the step).
    await bootReady();
    useRule(facedTileRule);
    seedWorld(1000); // the authoritative row: (2, 6) facing East, the guide on the faced tile
    frame(1005);
    expect(H.interactCalls.at(-1)?.slice(0, 4), 'precondition: asked about the row').toEqual([
      2, 6, 2, 0,
    ]);
    // np-c2 (named intentional change): a press is a Face, so the first S tap from the East-facing
    // row is a turn in place and a second tap steps; the predicted FACING is proven after the turn
    // and the predicted TILE after the step, re-derived from the rule. Was: one S tap sent
    // ['South'] and the predictor drew (2, 7) facing South after it.
    tapKey('KeyS', 1010);
    expect(dirs(), 'precondition: one Face of South').toEqual(['Face:South']);
    frame(1020); // the predictor draws (2, 6) facing South (a turn); no batch has acked it
    expect(
      H.interactCalls.at(-1)?.slice(0, 4),
      'asked about the predicted facing (South is 1), not the row`s East',
    ).toEqual([2, 6, 1, 0]);
    tapKey('KeyS', 1025);
    expect(dirs(), 'precondition: a second Face of South').toEqual(['Face:South', 'Face:South']);
    // The turn's slot runs 150 ms from 1010 and the step's starts at its end: the frame at 1160
    // draws (2, 7) facing South; still no batch has acked anything.
    frame(1160);
    expect(
      H.interactCalls.at(-1)?.slice(0, 4),
      'asked about the predicted tile and facing (South is 1)',
    ).toEqual([2, 7, 1, 0]);
    tapKey('Enter', 1170);
    expect(talkCalls(), 'facing away from the guide, as drawn: A talks to nobody').toBe(0);
  });

  it('CTL10A-2-BOOT-Y: Y with one NPC candidate opens its one-row action sheet in the chip and sends nothing; A runs the row (talk) and closes the sheet; with two candidates Y opens only the PRIMARY (first) candidate`s sheet', async () => {
    // WRONG IMPL KILLED: Y doing nothing (today), Y acting at once instead of opening the sheet, a
    // sheet that is the picker of every candidate instead of the primary candidate's actions, a
    // sheet of the last candidate, and a sheet that stays open after its row ran.
    await bootReady();
    useRule(pick(['npc', '11']));
    seedWorld(1000);
    frame(1005);
    tapKey('KeyF', 1010);
    frame(1015);
    // uif-12 (UIF12.2, named intentional change): + the trailing Close row.
    expect(chipRowTexts(), 'the guide`s sheet: Talk, then Close').toEqual([
      `Talk ${EM_DASH} guide`,
      'Close',
    ]);
    expect(chipOptions()[0]?.getAttribute('aria-selected')).toBe('true');
    expect(H.calls, 'Y sends nothing').toEqual([]);
    expect(H.sends, 'and walks nowhere').toHaveLength(0);

    tapKey('Enter', 1020);
    expect(talkArgs(), 'A on the row talks').toEqual([{ npcEntityId: NPC_ENTITY }]);
    frame(1025);
    expect(chipOptions(), 'the sheet closed after running its row').toEqual([]);

    // Two candidates: the heal location first.
    useRule(pick(['heal', '9'], ['npc', '11']));
    healLocation(9, 2, 5);
    settle(1030);
    frame(1035);
    tapKey('KeyF', 1040);
    frame(1045);
    expect(chipRowTexts(), 'only the primary candidate`s actions, then Close').toEqual([
      `Heal ${EM_DASH} Healer`,
      'Close',
    ]);
    tapKey('Enter', 1050);
    expect(stack(), 'its row opens the heal frame').toEqual(HEAL_STACK);
    expect(healListIds()).toEqual(['9']);
    expect(talkArgs(), 'no second talk').toEqual([{ npcEntityId: NPC_ENTITY }]);
  });

  it('UIF12.2 a faced NPC`s Y action sheet is [Talk — guide, Close] with Close the last row (data-nav-key close); Down then Enter on Close talks to nobody and closes the sheet; the plain chip is back and movement is live after; the two-candidate picker`s Close (reached by Up from the first row) runs nothing either', async () => {
    // WRONG IMPL KILLED: no Close row on the action sheet (a one-row sheet has no way out but B);
    // Close painted with the raw key `close` or a literal other than the catalog's; an Enter on Close
    // that runs the row before it (talk sent) or the cursor's first row; an Enter on Close that
    // leaves the sheet open (the D-pad stays captured: W would not walk); a picker whose Close is not
    // the wrap target of Up (Close would not be the last row) or that runs the heal / talk.
    await bootReady();
    useRule(pick(['npc', '11']));
    seedWorld(1000);
    frame(1005);
    tapKey('KeyF', 1010);
    frame(1015);
    expect(chipRowTexts(), 'the guide`s sheet: Talk, then Close').toEqual([
      `Talk ${EM_DASH} guide`,
      'Close',
    ]);
    expect(chipOptions().at(-1)?.getAttribute('data-nav-key'), 'Close is the last row').toBe(
      'close',
    );
    expect(selectedFlags(), 'the cursor starts on Talk').toEqual(['true', 'false']);
    tapKey('ArrowDown', 1020);
    frame(1025);
    expect(selectedFlags(), 'Down: the cursor is on Close').toEqual(['false', 'true']);
    tapKey('Enter', 1030);
    expect(talkCalls(), 'Enter on Close talks to nobody').toBe(0);
    expect(H.calls, 'and sends nothing').toEqual([]);
    frame(1035);
    expect(chipOptions(), 'Enter on Close closed the sheet').toEqual([]);
    expect(stack(), 'no frame opened').toEqual(WORLD_ONLY);
    expect(promptShown(), 'the plain chip is back').toBe(true);
    expect(chipText()).toBe(`[Enter] Talk ${EM_DASH} guide`);

    // The picker over two candidates: Up from the first row wraps to Close; Enter runs nothing.
    useRule(pick(['npc', '11'], ['heal', '9']));
    healLocation(9, 2, 5);
    settle(1100);
    frame(1105);
    tapKey('Enter', 1110);
    frame(1115);
    expect(chipRowTexts(), 'precondition: the picker, then Close').toEqual([
      `Talk ${EM_DASH} guide`,
      `Heal ${EM_DASH} Healer`,
      'Close',
    ]);
    tapKey('ArrowUp', 1120);
    frame(1125);
    expect(selectedFlags(), 'Up from the first row wraps to Close').toEqual([
      'false',
      'false',
      'true',
    ]);
    tapKey('Enter', 1130);
    expect(talkCalls(), 'Enter on the picker`s Close talks to nobody').toBe(0);
    expect(healShown(), 'and opens no heal frame').toBe(false);
    expect(H.calls, 'and sends nothing').toEqual([]);
    frame(1135);
    expect(chipOptions(), 'the picker closed').toEqual([]);
    expect(stack()).toEqual(WORLD_ONLY);

    // ANTI-VACUITY: the same sheet's Talk row does talk.
    tapKey('KeyF', 1140);
    frame(1145);
    tapKey('Enter', 1150);
    expect(talkArgs(), 'control: Enter on Talk talks to the guide').toEqual([
      { npcEntityId: NPC_ENTITY },
    ]);
    frame(1155);
    expect(H.sends, 'precondition: nothing walked so far').toHaveLength(0);
    tapKey('KeyW', 1160);
    // np-c2 (named intentional change): the W press sends a Face of North (the row faces East, so
    // game-core turns the character; the subject is that movement is live). Was: ['North'].
    expect(dirs(), 'movement is live after the sheets closed').toEqual(['Face:North']);
  });

  it('CTL10A-3-BOOT-T-NOOP: KeyT does nothing at all, with an NPC or a heal location faced: no reducer, no frame, the stack stays [world], no toast; A in the same state does act', async () => {
    // WRONG IMPL KILLED (B6, RED today): the legacy KeyT interact (it talks whenever no overlay is
    // visible), a KeyT left as an alias of A, and a KeyT that opens the heal frame.
    await bootReady();
    useRule(pick(['npc', '11']));
    seedWorld(1000);
    frame(1005);
    fire('keydown', 'KeyT', 1010);
    fire('keyup', 'KeyT', 1015);
    expect(H.calls, 'T sends nothing').toEqual([]);
    expect(stack(), 'and pushes nothing').toEqual(WORLD_ONLY);
    expect(statusLine(), 'and says nothing').toBe('');
    frame(1020);
    expect(chipOptions(), 'T opens no sheet').toEqual([]);
    tapKey('Enter', 1030);
    expect(talkArgs(), 'control: A talks to the same candidate').toEqual([
      { npcEntityId: NPC_ENTITY },
    ]);

    useRule(pick(['heal', '9']));
    healLocation(9, 2, 5);
    settle(1040);
    frame(1050);
    fire('keydown', 'KeyT', 1060);
    fire('keyup', 'KeyT', 1065);
    expect(healShown(), 'T opens no heal frame').toBe(false);
    expect(stack()).toEqual(WORLD_ONLY);
    expect(H.calls, 'T sends nothing').toEqual(['talk']);
    tapKey('Enter', 1070);
    expect(stack(), 'control: A opens the heal frame').toEqual(HEAL_STACK);
  });

  it('CTL10A-3-BOOT-CHIP-TEXT: the chip reads exactly "[Enter] {verb} — {name}" (Talk / Shop / Heal; the npcId, or Healer for a heal location) for one actionable candidate, "[Enter] Choose…" for two, counts only actionable candidates, and is hidden over a battle base and while a frame is open', async () => {
    // WRONG IMPL KILLED: today's "Talk [T]" glyph chip, a keycap that is not the live A binding's
    // catalog name, the verb and name swapped, a heal location named by its id, a heal NPC called
    // Healer, a Choose chip for one actionable candidate plus a player (players have no action until
    // ctl-10b), a chip shown over a battle base, and a chip left over an open frame.
    await bootReady();
    useRule(pick(['npc', '11']));
    seedWorld(1000);
    frame(1005);
    expect(promptShown(), 'one dialogue NPC: the chip shows').toBe(true);
    expect(chipText()).toBe(`[Enter] Talk ${EM_DASH} guide`);

    const phase = (rule: InteractRule, t: number): void => {
      useRule(rule);
      settle(t);
      frame(t + 5);
    };
    placeNpc(13n, 'keeper', 2, 5, { kind: 'shop', shopId: 3 }, 1010);
    phase(pick(['npc', '13']), 1010);
    expect(chipText(), 'a shop NPC').toBe(`[Enter] Shop ${EM_DASH} keeper`);

    healLocation(9, 1, 6);
    phase(pick(['heal', '9']), 1020);
    expect(chipText(), 'a heal location is the Healer').toBe(`[Enter] Heal ${EM_DASH} Healer`);

    placeNpc(12n, 'nurse', 2, 7, { kind: 'heal', locationId: 9 }, 1030);
    phase(pick(['npc', '12']), 1030);
    expect(chipText(), 'a heal NPC is named by its npcId').toBe(`[Enter] Heal ${EM_DASH} nurse`);

    phase(pick(['npc', '11'], ['heal', '9']), 1040);
    expect(chipText(), 'two actionable candidates').toBe(`[Enter] Choose${ELLIPSIS}`);

    // INTENTIONAL CHANGE (ctl-10b, CTL10B.1): an ONLINE player now offers Trade and Challenge, so a
    // guide plus an online player is Choose (this step expected the single Talk chip); the "a
    // candidate with no action does not count" half is kept with an OFFLINE player.
    placeRival(1, 5, 1050);
    phase(pick(['npc', '11'], ['player', '20']), 1050);
    expect(chipText(), 'a guide and an online player: three actions, Choose').toBe(
      `[Enter] Choose${ELLIPSIS}`,
    );
    placeRival(1, 5, 1055, false);
    phase(pick(['npc', '11'], ['player', '20']), 1055);
    expect(chipText(), 'one actionable candidate and an offline player: still the one').toBe(
      `[Enter] Talk ${EM_DASH} guide`,
    );

    phase(pick(['npc', '11'], ['heal', '9']), 1060);
    expect(chipText(), 'precondition: the choose chip').toBe(`[Enter] Choose${ELLIPSIS}`);
    startBattle(BATTLE_ID, 1070);
    frame(1075);
    expect(promptShown(), 'hidden over a battle base').toBe(false);
    endBattle(BATTLE_ID, 1080);
    frame(1085);
    expect(promptShown(), 'back at the world').toBe(true);

    tapKey('KeyB', 1090);
    frame(1095);
    expect(boxShown(), 'precondition: the Box is open').toBe(true);
    expect(promptShown(), 'hidden while a frame is open').toBe(false);
    tapKey('KeyB', 1100);
    frame(1105);
    expect(promptShown(), 'shown again when it closes').toBe(true);
    expect(chipText()).toBe(`[Enter] Choose${ELLIPSIS}`);
  });

  // ---------------------------------------------------------------------------------------------
  // ctl-10a round 2: kill tests for CI-clean bypasses the code red-team measured.
  // ---------------------------------------------------------------------------------------------

  it('CTL10A-1-BOOT-ERROR-SURFACED: a wasm rule that throws is reported once on console.error as "[interact] candidates error" over three frames, never crashes a frame, and leaves A with nothing to do', async () => {
    // WRONG IMPL KILLED (red-team, CI-clean): main.ts dropping resolveCandidates' onError argument
    // (a real wasm Err, an unparseable id or an unknown kind, becomes a silently dead A), and a
    // report repeated on every frame (the memo keeps one answer per key).
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await bootReady();
      H.interact = () => {
        throw new Error('malformed entity');
      };
      seedWorld(1000);
      for (const t of [1005, 1020, 1040]) frame(t); // frame() fails if a frame did not re-arm
      const hits = errors.mock.calls.filter((call) => call[0] === '[interact] candidates error');
      expect(hits, 'the throw is reported exactly once').toHaveLength(1);
      expect(H.interactCalls.length, 'precondition: the rule was asked').toBeGreaterThan(0);
      tapKey('Enter', 1060);
      expect(H.calls, 'A has nothing to act on').toEqual([]);
      expect(stack()).toEqual(WORLD_ONLY);
      frame(1080);
      expect(promptShown(), 'and no chip').toBe(false);
    } finally {
      errors.mockRestore();
    }
  });

  it('CTL10A-1-BOOT-HELD-REPEAT-DEFAULT: after a fresh Enter acted at the world (opened the heal frame, or talked), the OS repeats of that held Enter are default-prevented', async () => {
    // WRONG IMPL KILLED (red-team, CI-clean): a world A that is consumed without recording its
    // key as a held nav key, so the browser's default for each repeat runs: the native buttons of
    // the frame A just opened (the heal Yes / No, a dialogue choice the talk opens) are clicked by
    // a held Enter the player never meant as a second press.
    await bootReady();
    useRule(pick(['heal', '9']));
    healLocation(9, 3, 6);
    server(1000, { x: 2, y: 6, ack: 0 });
    frame(1005);
    fire('keydown', 'Enter', 1010); // held
    expect(stack(), 'precondition: A opened the heal frame').toEqual(HEAL_STACK);
    const healRepeat = fire('keydown', 'Enter', 1040, { init: { repeat: true } });
    expect(healRepeat.defaultPrevented, 'heal: the held Enter`s repeat is prevented').toBe(true);
    fire('keyup', 'Enter', 1050);
    tapKey('Escape', 1060);
    expect(stack(), 'precondition: Start closed the heal frame').toEqual(WORLD_ONLY);

    placeNpc(NPC_ENTITY, 'guide', 3, 6, { kind: 'dialogue' }, 1100);
    useRule(pick(['npc', '11']));
    settle(1100);
    frame(1110);
    fire('keydown', 'Enter', 1120); // held
    expect(talkArgs(), 'precondition: A talked').toEqual([{ npcEntityId: NPC_ENTITY }]);
    const talkRepeat = fire('keydown', 'Enter', 1150, { init: { repeat: true } });
    expect(talkRepeat.defaultPrevented, 'talk: the held Enter`s repeat is prevented').toBe(true);
    expect(talkArgs(), 'and it talks no second time').toEqual([{ npcEntityId: NPC_ENTITY }]);
    fire('keyup', 'Enter', 1160);
  });

  it('CTL10A-1-BOOT-SHEET-BATTLE: a picker open when a battle row arrives is gone over the battle base (chip hidden, no rows) and does not come back when the battle ends: A with one candidate then talks at once', async () => {
    // WRONG IMPL KILLED (red-team, CI-clean): a sheet closed only on a frame push (a battle is a
    // base change, no push), so the picker paints over the fight or reappears over the world
    // afterwards and eats the next A.
    await bootReady();
    useRule(pick(['npc', '11'], ['heal', '9']));
    healLocation(9, 2, 5);
    seedWorld(1000);
    frame(1005);
    tapKey('Enter', 1010);
    frame(1015);
    // uif-12 (UIF12.2, named intentional change): two rows + Close.
    expect(chipOptions(), 'precondition: the picker is open').toHaveLength(3);

    startBattle(BATTLE_ID, 1200);
    frame(1210);
    expect(stack()[0], 'precondition: the base is the battle').toEqual({
      kind: 'battle',
      battleId: '101',
    });
    expect(promptShown(), 'no picker or chip over the battle').toBe(false);
    expect(chipOptions(), 'no rows over the battle').toEqual([]);

    endBattle(BATTLE_ID, 1300);
    frame(1310);
    expect(chipOptions(), 'the picker does not come back after the battle').toEqual([]);

    useRule(pick(['npc', '11']));
    settle(1320);
    frame(1330);
    expect(chipOptions(), 'still no sheet').toEqual([]);
    tapKey('Enter', 1340);
    expect(talkArgs(), 'A with one candidate talks at once: no stale sheet ate it').toEqual([
      { npcEntityId: NPC_ENTITY },
    ]);
  });

  it('CTL10A-3-BOOT-CHIP-ANCHOR: the chip hangs over its candidate (tile-centre x, tile-top y): the single candidate, the FIRST actionable candidate for Choose (a player before it is skipped), and the open picker`s first entry wherever its cursor is', async () => {
    // WRONG IMPL KILLED (red-team, CI-clean): a chip positioned on the character, on the first
    // candidate whatever its actions (a player), on the last one, or on the picker row under the
    // cursor; and a chip that keeps the previous candidate's position after the candidates change.
    const TILE = 32; // render/config.ts TILE_PX, transcribed
    const at = (tileX: number, tileY: number): [string, string] => [
      `${(tileX + 0.5) * TILE}px`,
      `${tileY * TILE}px`,
    ];
    const chipAt = (): [string, string] => [chip().style.left, chip().style.top];
    await bootReady();
    useRule(pick(['npc', '11']));
    seedWorld(1000); // the guide at (3, 6)
    frame(1005);
    expect(promptShown(), 'precondition: the single chip shows').toBe(true);
    expect(chipAt(), 'single: over the guide').toEqual(at(3, 6));

    // ctl-10b (named intentional change): the skipped first candidate is an OFFLINE player (an online
    // one now offers Trade and Challenge and would be the first actionable candidate).
    placeRival(1, 1, 1010, false);
    healLocation(9, 5, 2);
    useRule(pick(['player', '20'], ['heal', '9'], ['npc', '11']));
    settle(1010);
    frame(1015);
    expect(chipText(), 'precondition: the choose chip').toBe(`[Enter] Choose${ELLIPSIS}`);
    expect(chipAt(), 'Choose: over the first ACTIONABLE candidate (the heal location)').toEqual(
      at(5, 2),
    );

    tapKey('Enter', 1020);
    frame(1025);
    // uif-12 (UIF12.2, named intentional change): two rows + Close.
    expect(chipOptions(), 'precondition: the picker is open').toHaveLength(3);
    expect(chipAt(), 'the picker: over its first entry').toEqual(at(5, 2));
    tapKey('ArrowDown', 1030);
    frame(1035);
    expect(
      chipOptions().map((row) => row.getAttribute('aria-selected')),
      'precondition: the cursor is on the guide`s row',
    ).toEqual(['false', 'true', 'false']);
    expect(chipAt(), 'still over the first entry, not the cursor row').toEqual(at(5, 2));
  });

  it('CTL10A-1-BOOT-SHEET-HELD-CLEAR: a direction held when A opens the picker never walks while it is open nor after B closes it, until it is pressed afresh', async () => {
    // WRONG IMPL KILLED (red-team, CI-clean): a sheet open that does not clear the held keys (the
    // sheet is not a frame, so no push edge clears them): the D held from before the picker walks
    // the moment B closes it, although the player never pressed it again.
    await bootReady();
    useRule(() => []);
    // The row faces East, so the D press is a Face of East that steps exactly as a Step does: the
    // tiles below are unchanged; the subject is the held clear, not the turn.
    server(1000, { x: 2, y: 6, ack: 0, facing: 'East' }); // nothing faced
    fire('keydown', 'KeyD', 1010); // held: no keyup
    // np-c2 (named intentional change): the press sends a Face of East. Was: ['East'].
    expect(dirs(), 'precondition: the press stepped East').toEqual(['Face:East']);
    frame(1015); // the predictor draws (3, 6)

    placeNpc(NPC_ENTITY, 'guide', 4, 6, { kind: 'dialogue' }, 1020);
    healLocation(9, 3, 5);
    useRule(pick(['npc', '11'], ['heal', '9']));
    server(1020, { x: 3, y: 6, ack: 1, facing: 'East' }); // the step acked where it was drawn
    tapKey('Enter', 1030);
    frame(1035);
    // uif-12 (UIF12.2, named intentional change): two rows + Close.
    expect(chipOptions(), 'precondition: A opened the picker').toHaveLength(3);
    for (const t of [1300, 1500, 1700]) frame(t);
    expect(H.sends.length, 'nothing walks while the picker is open').toBe(1);

    tapKey('Backspace', 1800);
    frame(1805);
    expect(chipOptions(), 'precondition: B closed the picker').toEqual([]);
    for (const t of [1900, 2100, 2300]) frame(t);
    expect(H.sends.length, 'the D held since before the picker does not resume').toBe(1);

    fire('keyup', 'KeyD', 2400);
    fire('keydown', 'KeyD', 2410);
    // np-c2 (named intentional change): both presses send a Face of East. Was: ['East', 'East'].
    expect(dirs(), 'control: a fresh D press walks').toEqual(['Face:East', 'Face:East']);
  });

  it('CTL10A-1-BOOT-SHEET-NAME: the open picker`s listbox is named exactly "[Enter] Choose…"', async () => {
    // WRONG IMPL KILLED (red-team, CI-clean): an unnamed sheet listbox (a screen reader announces a
    // bare "list"), or one named by a literal that ignores the live A keycap.
    await bootReady();
    useRule(pick(['npc', '11'], ['heal', '9']));
    healLocation(9, 2, 5);
    seedWorld(1000);
    frame(1005);
    tapKey('Enter', 1010);
    frame(1015);
    const listbox = chip().querySelector('[role="listbox"]');
    expect(listbox, 'precondition: the picker is open').not.toBeNull();
    expect(listbox?.getAttribute('aria-label')).toBe(`[Enter] Choose${ELLIPSIS}`);
  });
});

// ==========================================================================================
// ctl-10b: face-to-face trade and challenge; O retired (CTL10B.1-2)
// ==========================================================================================
//
// Same harness, one fresh main.ts per case. TWO other online players stand about, each with a
// character row, and the stubbed wasm rule names the SECOND one (the faced player): a build that
// takes "the first other player" (store order, or the first in the picker's entity list) acts on
// the wrong identity and is caught by the reducer argument and the pre-selected target. The faced
// player offers Trade then Challenge (the picker rows `Trade — <name>`, `Challenge — <name>`).
// A on Trade opens the trade wizard on Offer with that player pre-selected and its select
// disabled; A on Challenge opens a Yes / No confirm (Yes selected), and only A on Yes sends
// `challengePvp` once.

const FACED_IDENTITY = 'fe'.repeat(32);
const FACED_ENTITY = 21n;
const FACED_NAME = 'Zed';

/** The hex of an SDK Identity (or the string itself). */
function identityHex(identity: unknown): string {
  const withHex = identity as { toHexString?: () => string };
  return typeof withHex.toHexString === 'function' ? withHex.toHexString() : String(identity);
}

/** One own monster in the party slot `slot`: a challenge sends the party ids. */
function partyMonster(monsterId: bigint, slot: number): StoreMonsterPub {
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
    partySlot: slot,
    tier: 0,
    essence: {} as StoreMonsterPub['essence'],
    trustTier: 'Unknown' as StoreMonsterPub['trustTier'],
    qualityTimeTier: 0,
    nutritionPct: 0,
    lastCareAtMs: 0n,
  };
}

/** Boot with the own character at (2, 6) facing East, a FIRST rival (entity 20) at (1, 5), the FACED
 *  player (entity 21, the second) on the faced tile (3, 6), one party monster, and a rule that names
 *  only the faced player. One frame has run. */
async function bootFacingTheSecondPlayer(): Promise<void> {
  await bootReady();
  useRule(pick(['player', FACED_ENTITY.toString()]));
  server(1000, { x: 2, y: 6, ack: 0 });
  placeRival(1, 5, 1005);
  placePlayer(FACED_IDENTITY, FACED_ENTITY, FACED_NAME, 3, 6, 1005);
  opts.store.upsertMonster(partyMonster(61n, 0));
  settle(1010);
  frame(1015);
}

const challengeCalls = (): Array<{ name: string; args: unknown }> =>
  H.callArgs.filter((c) => c.name === 'challengePvp');
const selectedFlags = (): Array<string | null> =>
  chipOptions().map((row) => row.getAttribute('aria-selected'));
const CHALLENGE_PROMPT = `Challenge ${FACED_NAME}?`;

describe('main.ts face-to-face trade and challenge; O retired (runtime, ctl-10b)', {
  sequential: true,
}, () => {
  afterEach(() => {
    for (const r of recorded) r.target.removeEventListener(r.type, r.handler, r.options);
    recorded = [];
    while (restorers.length > 0) restorers.pop()?.();
    delete (document as unknown as { visibilityState?: unknown }).visibilityState;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    H.sessionState = 'hidden';
    raf.cb = null;
    document.body.replaceChildren();
  });

  it('CTL10B-1-BOOT-TRADE: with two other online players and the SECOND one faced, A opens the picker (Trade, Challenge for that player), A on Trade sends open_trade_session for the faced player (not the first) and opens nothing until the opener`s row arrives, then the session editor opens over the world with focus inside its rows', async () => {
    // WRONG IMPL KILLED: openPropose(first other player) (the pre-selected target and the wizard's
    // counterparty would be the first rival, not the faced one), a Trade row that opens the wizard
    // with no target (the select is the placeholder, a Target step), a pre-selected but ENABLED
    // select (the mouse or Tab could retarget it), a Trade that sends proposeTrade at once, a
    // wizard opened on the Target step or with a five-step header, focus left on the world or on
    // the select (the D-pad would never reach the Offer list), a player that offers Challenge
    // before Trade, and a picker that does not list the faced player's two actions.
    await bootFacingTheSecondPlayer();
    expect(chipText(), 'precondition: the faced player offers two actions: Choose').toBe(
      `[Enter] Choose${ELLIPSIS}`,
    );
    const wire = H.interactCalls.at(-1)?.[4] as WireEntity[] | undefined;
    expect(
      wire?.filter((e) => e.kind === 'player').map((e) => e.id),
      'precondition: both other players are marshalled',
    ).toEqual(expect.arrayContaining(['20', '21']));

    tapKey('Enter', 1020);
    frame(1025);
    // uif-12 (UIF12.2, named intentional change): + the trailing Close row.
    expect(chipRowTexts(), 'A: the picker lists Trade then Challenge for the faced player').toEqual(
      [`Trade ${EM_DASH} ${FACED_NAME}`, `Challenge ${EM_DASH} ${FACED_NAME}`, 'Close'],
    );
    expect(selectedFlags(), 'the cursor is on Trade').toEqual(['true', 'false', 'false']);
    expect(H.calls, 'opening the picker sends nothing').toEqual([]);
    expect(shownById('tradepropose-overlay'), 'and opens no wizard yet').toBe(false);

    // ts-3 (named intentional change, the Strangler): A on Trade no longer opens a wizard with the
    // faced player pre-selected. It sends open_trade_session for the FACED player and opens nothing;
    // the session editor opens on the opener's own row once it arrives, focus inside its rows
    // listbox. Was: the wizard on Offer, its target select locked on the faced player, focus in the
    // Offer list. WRONG IMPL KILLED (added): the wizard still opening; the open sent for the first
    // rival; the editor opened before the row exists; focus left on the world.
    tapKey('Enter', 1030); // A on Trade
    await flush();
    expect(H.calls, 'A on Trade sends exactly one open').toEqual(['openTradeSession']);
    const open = H.callArgs.find((c) => c.name === 'openTradeSession')?.args as
      | { partner: unknown }
      | undefined;
    expect(identityHex(open?.partner), 'for the FACED player, not the first rival').toBe(
      FACED_IDENTITY,
    );
    expect(shownById('tradepropose-overlay'), 'nothing opens before the row exists').toBe(false);
    expect(stack(), 'the bare world').toEqual(WORLD_ONLY);

    opts.store.reconcileTradeSessionsFromView([inputSession(51n, H.identity, FACED_IDENTITY)]);
    settle(1040);
    expect(shownById('tradepropose-overlay'), 'the opener`s row opens the editor').toBe(true);
    expect(stack(), 'as one frame over the world').toEqual([
      { kind: 'world' },
      { kind: 'screen', id: 'tradeSessionView' },
    ]);
    expect(rootOf('tradepropose-overlay').getAttribute('data-session-id'), 'on that session').toBe(
      '51',
    );
    // The view's first session paint after show() focused the rows; the overlay's deferred anchor
    // focus (the registry anchor is the #tradepropose-submit Close button, ts-3.4) runs here and,
    // finding focus already inside the dialog, must leave it on the rows.
    await flush();
    expect(
      rootOf('tradesession-rows').contains(document.activeElement),
      'focus is inside the editor`s rows listbox',
    ).toBe(true);
    expect(H.calls, 'nothing more was sent').toEqual(['openTradeSession']);
  });

  // NAMED INTENTIONAL CHANGE (bt-15, BT15.1 / BT15.5): the Challenge confirm is the party-size
  // pick, not Yes / No. With a party of three conscious monsters its rows are "3 vs 3", "2 vs 2",
  // "1 vs 1", "No" (the largest first and selected); the picked size decides how many party ids
  // challengePvp carries (the first N conscious, untraded ones in slot order). Was: rows Yes / No,
  // A on Yes sent the whole party.
  /** The faced-player boot with a party of THREE conscious monsters: 61 (slot 0, from the boot),
   *  then 63 (slot 2) and 62 (slot 1) inserted out of slot order. */
  const bootFacingWithThree = async (): Promise<void> => {
    await bootFacingTheSecondPlayer();
    opts.store.upsertMonster(partyMonster(63n, 2));
    opts.store.upsertMonster(partyMonster(62n, 1));
    settle(1012);
    frame(1016);
  };

  it('CTL10B-1-BOOT-CHALLENGE-YES: A on the Challenge row opens the size pick (prompt "Challenge Zed?", rows 3 vs 3, 2 vs 2, 1 vs 1, No, the largest selected) and sends nothing; Down, Down moves the selection (repainted each time) to 1 vs 1 and A sends challengePvp exactly once to the FACED player with exactly ONE party id, the slot-0 monster; a held Enter repeat sends no second challenge [BT15-1 BT15-5]', async () => {
    // WRONG IMPL KILLED: the legacy Yes / No confirm rendered for a Challenge (no size to pick); a
    // row text that is not the catalog's "n vs n" (a literal, or the row key `size-3`); the pick
    // opening on No or on the smallest size; a `promptSig` that ignores the sizes or the cursor (a
    // Down never repaints: the selection stays on 3 vs 3 on screen while the model moved); the dead
    // `runInteract` 'challenge' arm still sending `ownPartyIds()` (all three ids); a dispatch that
    // ignores `partySize` (three ids for "1 vs 1"); the size read off the cursor index (index 2 is
    // not 1); a challenge to the first rival; a pick that sends twice on a held Enter.
    await bootFacingWithThree();
    tapKey('Enter', 1020);
    frame(1025);
    // uif-12 (UIF12.2, named intentional change): Trade, Challenge + Close (the size pick below
    // has no Close row: its four-row pins are unchanged).
    expect(chipRowTexts(), 'precondition: the picker is open').toHaveLength(3);
    tapKey('ArrowDown', 1030);
    frame(1035);
    expect(selectedFlags(), 'precondition: the cursor is on Challenge').toEqual([
      'false',
      'true',
      'false',
    ]);

    tapKey('Enter', 1040); // A on Challenge: the size pick, no send
    frame(1045);
    expect(H.calls, 'A on Challenge sends nothing: the pick comes first').toEqual([]);
    expect(chipText(), 'the pick names the faced player').toContain(CHALLENGE_PROMPT);
    expect(chipRowTexts(), 'the size rows, largest first, then No').toEqual([
      '3 vs 3',
      '2 vs 2',
      '1 vs 1',
      'No',
    ]);
    expect(selectedFlags(), 'the largest size is selected').toEqual([
      'true',
      'false',
      'false',
      'false',
    ]);
    expect(
      chip().querySelector('[role="listbox"]')?.getAttribute('aria-label'),
      'the listbox is named by the prompt',
    ).toBe(CHALLENGE_PROMPT);
    expect(stack(), 'the pick is the chip, not a frame').toEqual(WORLD_ONLY);

    tapKey('ArrowDown', 1050);
    frame(1055);
    expect(selectedFlags(), 'Down: 2 vs 2, repainted').toEqual(['false', 'true', 'false', 'false']);
    tapKey('ArrowDown', 1060);
    frame(1065);
    expect(selectedFlags(), 'Down: 1 vs 1').toEqual(['false', 'false', 'true', 'false']);
    expect(H.calls, 'moving sends nothing').toEqual([]);

    fire('keydown', 'Enter', 1070); // A on 1 vs 1, held
    expect(challengeCalls(), 'A on a size sends exactly one challenge').toHaveLength(1);
    const args = challengeCalls()[0]?.args as { target: unknown; partyIds: bigint[] };
    expect(identityHex(args.target), 'to the FACED player, not the first rival').toBe(
      FACED_IDENTITY,
    );
    expect(args.partyIds, '1 vs 1: exactly the slot-0 monster').toEqual([61n]);
    expect(H.calls, 'and nothing else was sent').toEqual(['challengePvp']);
    fire('keydown', 'Enter', 1080, { init: { repeat: true } }); // the OS repeats the held key
    fire('keydown', 'Enter', 1110, { init: { repeat: true } });
    fire('keyup', 'Enter', 1120);
    expect(challengeCalls(), 'a held Enter sends no second challenge').toHaveLength(1);
    frame(1130);
    expect(chipOptions(), 'the pick is closed after the send').toEqual([]);
    expect(stack()).toEqual(WORLD_ONLY);
    expect(shownById('tradepropose-overlay'), 'no wizard opened').toBe(false);

    // The default row: Enter, Down, Enter, Enter sends "3 vs 3" = the three ids in SLOT order.
    tapKey('Enter', 1200);
    tapKey('ArrowDown', 1210);
    tapKey('Enter', 1220);
    frame(1225);
    expect(chipRowTexts(), 'precondition: the pick again').toHaveLength(4);
    tapKey('Enter', 1230);
    expect(challengeCalls(), 'a second challenge').toHaveLength(2);
    const three = challengeCalls()[1]?.args as { partyIds: bigint[] };
    expect(three.partyIds, '3 vs 3: slots 0, 1, 2 (not insertion order)').toEqual([61n, 62n, 63n]);
  });

  it('CTL10B-1-BOOT-CHALLENGE-NO: in the size pick Down walks every row to No and A on No returns to the picker rows with nothing sent; Up from the largest size wraps to No (every row D-pad-reachable); B in the pick also returns to the rows (the largest selected again on re-entry); B on the rows closes the picker; no challenge is ever sent [BT15-1 BT15-5]', async () => {
    // WRONG IMPL KILLED: a No that sends (or that closes the whole picker instead of returning to
    // the rows); a pick whose Up does not wrap (No unreachable from the top by Up); a B in the pick
    // that closes everything or sends; a pick that does not reset to the largest size on re-entry
    // (a stale cursor makes the next A a different size or a silent cancel); a Down that does not
    // move the cursor; and a B on the rows that leaves the picker open.
    await bootFacingWithThree();
    tapKey('Enter', 1020);
    tapKey('ArrowDown', 1030);
    tapKey('Enter', 1040); // the pick
    frame(1045);
    expect(chipRowTexts(), 'precondition: the pick is shown').toEqual([
      '3 vs 3',
      '2 vs 2',
      '1 vs 1',
      'No',
    ]);
    expect(selectedFlags(), 'precondition: the largest selected').toEqual([
      'true',
      'false',
      'false',
      'false',
    ]);

    for (const [i, t] of [1050, 1052, 1054].entries()) {
      tapKey('ArrowDown', t);
      frame(t + 1);
      expect(selectedFlags().indexOf('true'), `Down ${i + 1}`).toBe(i + 1);
    }
    expect(selectedFlags(), 'three Downs: No').toEqual(['false', 'false', 'false', 'true']);
    expect(H.calls, 'moving sends nothing').toEqual([]);
    tapKey('Enter', 1060); // A on No
    frame(1065);
    expect(H.calls, 'A on No sends nothing').toEqual([]);
    // uif-12 (UIF12.2, named intentional change): the picker rows end with Close; the pick does not.
    expect(chipRowTexts(), 'A on No returns to the picker rows').toEqual([
      `Trade ${EM_DASH} ${FACED_NAME}`,
      `Challenge ${EM_DASH} ${FACED_NAME}`,
      'Close',
    ]);

    tapKey('Enter', 1070); // the row cursor was kept on Challenge: the pick again
    frame(1075);
    expect(chipRowTexts(), 'the pick is shown again').toHaveLength(4);
    expect(selectedFlags(), 'with the largest selected again').toEqual([
      'true',
      'false',
      'false',
      'false',
    ]);
    tapKey('ArrowUp', 1076);
    frame(1077);
    expect(selectedFlags(), 'Up from the top wraps to No').toEqual([
      'false',
      'false',
      'false',
      'true',
    ]);
    tapKey('Backspace', 1080); // B in the confirm
    frame(1085);
    expect(H.calls, 'B in the confirm sends nothing').toEqual([]);
    expect(chipRowTexts(), 'B returns to the picker rows').toEqual([
      `Trade ${EM_DASH} ${FACED_NAME}`,
      `Challenge ${EM_DASH} ${FACED_NAME}`,
      'Close',
    ]);

    tapKey('Backspace', 1090); // B on the rows
    frame(1095);
    expect(chipOptions(), 'B on the rows closes the picker').toEqual([]);
    expect(H.calls, 'no reducer was ever called').toEqual([]);
    expect(stack()).toEqual(WORLD_ONLY);
    expect(shownById('tradepropose-overlay'), 'and no wizard opened').toBe(false);
  });

  it('CTL10B-2-BOOT-O-NOOP: KeyO does nothing at a bare world and with a faced online player: no overlay, no frame, no reducer, no picker, and the event is NOT default-prevented', async () => {
    // WRONG IMPL KILLED: the old O handler kept (it opens the wizard for the first other player:
    // openPropose(first other player)), an O block kept but gated on "a player is near", an O that
    // opens nothing but still swallows the key (preventDefault left on), an O that sends a
    // reducer, and an O that opens the picker. The faced player below makes every one of those
    // reachable, so a gate that merely needs a target to be present still fails.
    await bootReady();
    server(1000, { x: 2, y: 6, ack: 0 });
    frame(1005);
    const bare = fire('keydown', 'KeyO', 1010);
    fire('keyup', 'KeyO', 1015);
    expect(bare.defaultPrevented, 'bare world: O is not prevented').toBe(false);
    expect(shownById('tradepropose-overlay'), 'bare world: no wizard').toBe(false);
    expect(stack(), 'bare world: no frame').toEqual(WORLD_ONLY);
    expect(H.calls, 'bare world: no reducer').toEqual([]);
    expect(H.sends, 'bare world: nothing walks').toHaveLength(0);

    // With a faced online player and a rule naming him, O still does nothing.
    useRule(pick(['player', FACED_ENTITY.toString()]));
    placePlayer(FACED_IDENTITY, FACED_ENTITY, FACED_NAME, 3, 6, 1100);
    settle(1100);
    frame(1105);
    expect(chipText(), 'precondition: the faced player is a candidate').toBe(
      `[Enter] Choose${ELLIPSIS}`,
    );
    const faced = fire('keydown', 'KeyO', 1110);
    fire('keyup', 'KeyO', 1115);
    frame(1120);
    expect(faced.defaultPrevented, 'facing a player: O is not prevented').toBe(false);
    expect(shownById('tradepropose-overlay'), 'facing a player: no wizard').toBe(false);
    expect(stack(), 'facing a player: no frame').toEqual(WORLD_ONLY);
    expect(chipOptions(), 'and no picker').toEqual([]);
    expect(H.calls, 'facing a player: no reducer').toEqual([]);

    // Control: A in the same state does open the picker, so the harness could have opened it.
    tapKey('Enter', 1130);
    frame(1135);
    // uif-12 (UIF12.2, named intentional change): Trade, Challenge + Close.
    expect(chipOptions(), 'control: A opens the picker').toHaveLength(3);
  });

  it('CTL10B-1-BOOT-BUSY: a player in a Pending challenge (as challenger OR target, and the own player as challenger) offers only Trade: the chip reads "Trade — <name>" with no Challenge row, A runs it at once; once the challenge is Declined both players offer Trade and Challenge again (Choose)', async () => {
    // WRONG IMPL KILLED: a busy set that is always empty (the target of a Pending challenge is still
    // offered Challenge), challenger only (the target is offered it), target only (the challenger is),
    // one with no Pending filter (a Declined challenge keeps both players busy for good), an inverted
    // filter (only the NON-Pending challenges make players busy, so the Pending pair offers
    // Challenge and the Declined pair does not), and one that leaves the own player out (the own
    // outgoing challenge would not hide Challenge for a third player).
    await bootReady();
    server(1000, { x: 2, y: 6, ack: 0 });
    const P2 = { identity: RIVAL_IDENTITY, entity: RIVAL_ENTITY, name: 'Rival' };
    const P3 = { identity: FACED_IDENTITY, entity: FACED_ENTITY, name: FACED_NAME };
    placePlayer(P2.identity, P2.entity, P2.name, 1, 5, 1000);
    placePlayer(P3.identity, P3.entity, P3.name, 3, 6, 1000);
    const challenge = (id: bigint, challenger: string, target: string, status: string): void =>
      opts.store.upsertChallenge({
        challengeId: id,
        challenger,
        target,
        challengerPartyIds: [],
        status,
        createdAtMs: 0n,
      });
    challenge(1n, P2.identity, P3.identity, 'Pending');
    let t = 1010;
    /** Face `who` under a fresh batch and read the chip after a frame. */
    const faceAndRead = (who: typeof P2): string => {
      useRule(pick(['player', who.entity.toString()]));
      settle(t);
      frame(t + 5);
      t += 20;
      return chipText();
    };
    const tradeOnly = (who: typeof P2): string => `[Enter] Trade ${EM_DASH} ${who.name}`;
    const choose = `[Enter] Choose${ELLIPSIS}`;

    // P3 is the TARGET of the Pending P2 -> P3 challenge: only Trade, so A runs it at once.
    expect(faceAndRead(P3), 'the target of a Pending challenge offers only Trade').toBe(
      tradeOnly(P3),
    );
    // ts-3 (named intentional change): the lone Trade row runs at once, and Trade now sends
    // open_trade_session (no session with P3 exists) instead of opening the wizard. Was: the wizard
    // shown, nothing sent, then Start closed it.
    tapKey('Enter', t);
    t += 20;
    expect(H.calls, 'A runs the lone Trade row at once: the open is sent').toEqual([
      'openTradeSession',
    ]);
    expect(chipOptions(), 'no picker, so no Challenge row').toEqual([]);
    expect(stack(), 'and nothing opens before a session row exists').toEqual(WORLD_ONLY);

    // P2 is the CHALLENGER of that challenge: only Trade.
    expect(faceAndRead(P2), 'the challenger of a Pending challenge offers only Trade').toBe(
      tradeOnly(P2),
    );

    // The challenge is Declined: nobody is busy, both offer Trade and Challenge.
    challenge(1n, P2.identity, P3.identity, 'Declined');
    expect(faceAndRead(P3), 'a Declined challenge no longer hides Challenge (target)').toBe(choose);
    expect(faceAndRead(P2), 'nor for the challenger').toBe(choose);

    // The own player is the challenger of a Pending challenge to P2: a third player (P3) offers only
    // Trade, because the own player is busy.
    challenge(2n, H.identity, P2.identity, 'Pending');
    expect(faceAndRead(P3), 'the own player is busy: a third player offers only Trade').toBe(
      tradeOnly(P3),
    );
    expect(faceAndRead(P2), 'the own target of that challenge offers only Trade too').toBe(
      tradeOnly(P2),
    );
  });
});

// ==========================================================================================
// uif-4 (UIF4.2, UIF4.5): the channels at the booted shell, with the real menu
// ==========================================================================================
//
// Same harness: real keys open the real main menu (M) and Monsters (B, over the menu). The link
// error is a persistent HINT kind (`world-disconnect`): on `#status` with no frame, on the menu's own
// strip while the menu is the TOP frame, back on `#status` when another frame covers or closes it.
// `#toast` is the timed channel and never carries it. Everything is observed on the real nodes.

const UIF4_LINK_TEXT = 'link: zz-socket-closed';

/** Every value written to #a11y-live's textContent from now on, oldest first. */
function uif4WatchLive(): string[] {
  const node = document.getElementById('a11y-live');
  if (node === null) throw new Error('the shell must ship #a11y-live');
  const writes: string[] = [];
  let proto: object | null = Object.getPrototypeOf(node);
  let accessor: PropertyDescriptor | undefined;
  while (proto !== null && accessor === undefined) {
    accessor = Object.getOwnPropertyDescriptor(proto, 'textContent');
    proto = Object.getPrototypeOf(proto);
  }
  const get = accessor?.get;
  const set = accessor?.set;
  if (get === undefined || set === undefined) throw new Error('textContent is not an accessor');
  Object.defineProperty(node, 'textContent', {
    configurable: true,
    get() {
      return get.call(this);
    },
    set(value: unknown) {
      writes.push(String(value));
      set.call(this, value);
    },
  });
  return writes;
}

const uif4Status = (): string => document.getElementById('status')?.textContent ?? '';
const uif4Toast = (): string => {
  const el = document.getElementById('toast');
  if (el === null) throw new Error('#toast must exist once booted');
  return el.hidden ? '' : (el.textContent ?? '');
};
const uif4ToastNode = (): HTMLElement => {
  const el = document.getElementById('toast');
  if (el === null) throw new Error('#toast must exist once booted');
  return el;
};
/** The main menu's own feedback strip: its visible text, '' while it is hidden. */
const uif4MenuStrip = (): string => {
  const el = document.querySelector<HTMLElement>('#menu-overlay .mr-frame-feedback');
  if (el === null) throw new Error('the menu frame must have a .mr-frame-feedback strip');
  return el.hidden ? '' : (el.textContent ?? '');
};
const uif4MenuStripNode = (): HTMLElement => {
  const el = document.querySelector<HTMLElement>('#menu-overlay .mr-frame-feedback');
  if (el === null) throw new Error('the menu frame must have a .mr-frame-feedback strip');
  return el;
};

describe('main.ts feedback channels at the booted shell (runtime, uif-4)', {
  sequential: true,
}, () => {
  afterEach(() => {
    for (const r of recorded) r.target.removeEventListener(r.type, r.handler, r.options);
    recorded = [];
    while (restorers.length > 0) restorers.pop()?.();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    H.sessionState = 'hidden';
    H.rejectTalk = null;
    raf.cb = null;
    document.body.replaceChildren();
  });

  /** Boot with the console quiet (a link error is logged), the world seeded and one frame run. */
  async function ready(): Promise<void> {
    await bootReady();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    seedWorld(1000);
    frame(1005);
  }

  it('UIF4.5 a link error with no frame open shows on #status and not on #toast', async () => {
    // WRONG IMPL KILLED: a persistent hint routed to the toast (it would vanish after TOAST_MS
    // while the link is still down); a hint painted on both channels.
    await ready();
    opts.onError('link', 'zz-socket-closed');
    expect(uif4Status()).toBe(UIF4_LINK_TEXT);
    expect(uif4Toast()).toBe('');
  });

  it('UIF4.5 a link error with the main menu on top shows on the menu strip and #status is empty', async () => {
    // WRONG IMPL KILLED: the hint left on #status while the menu hosts a strip (two copies); a menu
    // strip that never shows the standing hint.
    await ready();
    opts.onError('link', 'zz-socket-closed');
    fire('keydown', 'KeyM', 1100);
    fire('keyup', 'KeyM', 1102);
    expect(overlayShown('menu-overlay'), 'precondition: the menu is open').toBe(true);
    expect(uif4MenuStrip()).toBe(UIF4_LINK_TEXT);
    expect(uif4Status()).toBe('');
  });

  it('UIF4.5 a link error raised while the menu is already open on top shows on the menu strip', async () => {
    // WRONG IMPL KILLED: a hint only painted on a stack sync (a set while a frame is already open
    // never reaches its strip).
    await ready();
    fire('keydown', 'KeyM', 1100);
    fire('keyup', 'KeyM', 1102);
    expect(overlayShown('menu-overlay'), 'precondition: the menu is open').toBe(true);
    opts.onError('link', 'zz-socket-closed');
    expect(uif4MenuStrip()).toBe(UIF4_LINK_TEXT);
    expect(uif4Status()).toBe('');
  });

  it('UIF4.5 closing the menu returns the link error to #status and hides the menu strip', async () => {
    // WRONG IMPL KILLED: a hint that stays on a closed menu's strip and leaves #status empty (the
    // player sees nothing at the world while the link is down).
    await ready();
    opts.onError('link', 'zz-socket-closed');
    fire('keydown', 'KeyM', 1100);
    fire('keyup', 'KeyM', 1102);
    fire('keydown', 'Escape', 1200);
    fire('keyup', 'Escape', 1202);
    expect(overlayShown('menu-overlay'), 'precondition: the menu closed').toBe(false);
    expect(uif4Status()).toBe(UIF4_LINK_TEXT);
    expect(uif4MenuStripNode().hidden, 'the menu strip is empty again').toBe(true);
  });

  it('UIF4.5 a link error with Monsters open over the menu (the menu covered) stays on #status', async () => {
    // WRONG IMPL KILLED: a hint hosted on a strip that is not on top (the menu under Monsters),
    // leaving no visible copy: the covered menu's strip is not what the player sees.
    await ready();
    opts.onError('link', 'zz-socket-closed');
    fire('keydown', 'KeyB', 1100);
    fire('keyup', 'KeyB', 1102);
    expect(boxShown(), 'precondition: Monsters is open').toBe(true);
    expect(uif4Status()).toBe(UIF4_LINK_TEXT);
    expect(uif4MenuStripNode().hidden, 'the covered menu strip does not host it').toBe(true);
  });

  it('UIF4.5 the link-error hint reaches #a11y-live exactly once across set, open menu and close menu', async () => {
    // WRONG IMPL KILLED: a hint re-announced every time it moves between hosts (the menu strip
    // renders through the menu's own feedback announcer); a hint never announced.
    await ready();
    const live = uif4WatchLive();
    opts.onError('link', 'zz-socket-closed');
    for (let t = 1050; t <= 2000; t += 50) frame(t);
    fire('keydown', 'KeyM', 2100);
    fire('keyup', 'KeyM', 2102);
    for (let t = 2150; t <= 3200; t += 50) frame(t);
    fire('keydown', 'Escape', 3300);
    fire('keyup', 'Escape', 3302);
    for (let t = 3350; t <= 4500; t += 50) frame(t);
    expect(live.filter((w) => w.includes('zz-socket-closed'))).toHaveLength(1);
  });

  it('UIF4.5 onReconnect hides the menu-strip hint and empties #status without advancing the clock', async () => {
    // WRONG IMPL KILLED: a reconnect that clears only #status (a hint stuck on the menu strip while
    // the link is back).
    await ready();
    opts.onError('link', 'zz-socket-closed');
    fire('keydown', 'KeyM', 1100);
    fire('keyup', 'KeyM', 1102);
    expect(uif4MenuStrip(), 'precondition: the strip hosts the hint').toBe(UIF4_LINK_TEXT);
    opts.onReconnect(H.identity);
    expect(uif4MenuStripNode().hidden, 'the strip is hidden').toBe(true);
    expect(uif4Status()).toBe('');
  });

  it('UIF4.5 onReconnect also hides a live toast without advancing the clock', async () => {
    // WRONG IMPL KILLED: a reconnect that leaves a toast (a stale rejection from the dead session)
    // up until its own timer.
    await ready();
    useRule(everyNpc);
    seedWorld(1010);
    frame(1015);
    H.rejectTalk = Object.assign(new Error('zz-talk-said-no'), { name: 'SenderError' });
    fire('keydown', 'Enter', 1100);
    fire('keyup', 'Enter', 1102);
    await flush();
    expect(uif4Toast(), 'precondition: the rejection is on the toast').toContain('zz-talk-said-no');
    opts.onReconnect(H.identity);
    expect(uif4ToastNode().hidden).toBe(true);
  });

  it('UIF4.5 a rejected world send (talk) paints #toast with the reason and not #status', async () => {
    // WRONG IMPL KILLED: a world-send rejection on the status line (under any open frame); a toast
    // without the reducer's reason.
    await ready();
    useRule(everyNpc);
    seedWorld(1010);
    frame(1015);
    H.rejectTalk = Object.assign(new Error('zz-talk-said-no'), { name: 'SenderError' });
    fire('keydown', 'Enter', 1100);
    fire('keyup', 'Enter', 1102);
    await flush();
    expect(talkCalls(), 'precondition: A talked once').toBe(1);
    expect(uif4Toast()).toContain('zz-talk-said-no');
    expect(uif4Status()).toBe('');
  });

  // ---------------------------------------------------------------------------------------
  // Round 5: red-team survivors.
  // ---------------------------------------------------------------------------------------

  it('UIF4.5 over two full open and close cycles of the menu a standing link hint reaches #a11y-live exactly once', async () => {
    // WRONG IMPL KILLED: a hint re-announced on every menu open (the second open says it again,
    // because the strip render or paintWorldHint announces instead of only setWorldHint).
    await ready();
    const live = uif4WatchLive();
    opts.onError('link', 'zz-socket-closed');
    let t = 1050;
    const pump = (): void => {
      for (let i = 0; i < 12; i += 1) {
        frame(t);
        t += 100;
      }
    };
    pump();
    for (const at of [0, 1]) {
      fire('keydown', 'KeyM', t);
      fire('keyup', 'KeyM', t + 2);
      t += 10;
      expect(uif4MenuStrip(), `cycle ${at}: the strip hosts the hint`).toBe(UIF4_LINK_TEXT);
      pump();
      fire('keydown', 'Escape', t);
      fire('keyup', 'Escape', t + 2);
      t += 10;
      pump();
    }
    expect(live.filter((w) => w.includes('zz-socket-closed'))).toHaveLength(1);
  });

  it.each([
    'subscribe',
    'connect',
  ])('UIF4.5 onError(%s) is a hint: it lands on #status and not on #toast', async (where) => {
    // WRONG IMPL KILLED: an onError that maps non-link failures to a toast kind (the failure would
    // vanish after TOAST_MS while the player still has no connection).
    await ready();
    opts.onError(where, 'zz-failed');
    expect(uif4Status()).toBe(`${where}: zz-failed`);
    expect(uif4Toast()).toBe('');
  });

  it('UIF4.5 after onReconnect the same link error text is shown on #status and announced again', async () => {
    // WRONG IMPL KILLED: a reconnect that does not reset the "already said" memory (the second,
    // identical error is shown but never announced, so a screen-reader player is not told the link
    // dropped again). The menu is opened and closed between the two so that the live region's own
    // last-written dedupe cannot be what swallows the repeat.
    await ready();
    const live = uif4WatchLive();
    let t = 1050;
    const pump = (): void => {
      for (let i = 0; i < 12; i += 1) {
        frame(t);
        t += 100;
      }
    };
    opts.onError('link', 'zz-socket-closed');
    pump();
    expect(
      live.filter((w) => w.includes('zz-socket-closed')),
      'precondition: said once',
    ).toHaveLength(1);
    opts.onReconnect(H.identity);
    pump();
    fire('keydown', 'KeyM', t);
    fire('keyup', 'KeyM', t + 2);
    t += 10;
    pump();
    fire('keydown', 'Escape', t);
    fire('keyup', 'Escape', t + 2);
    t += 10;
    pump();
    expect(uif4Status(), 'precondition: the reconnect cleared the hint').toBe('');
    opts.onError('link', 'zz-socket-closed');
    pump();
    expect(uif4Status(), 'the same text is shown again').toBe(UIF4_LINK_TEXT);
    expect(
      live.filter((w) => w.includes('zz-socket-closed')),
      'and announced again',
    ).toHaveLength(2);
  });

  /** Make the F9 bug-bundle download throw, so it reports the `download-blocked` hint. Real flow:
   *  the F9 key, with `URL.createObjectURL` blocked (as a CSP or sandbox policy would). The export
   *  download shares the kind and the status-line sink; the bug-bundle path is the one this harness
   *  reaches without export-chunk fixtures. */
  function blockDownloads(): void {
    const original = Object.getOwnPropertyDescriptor(URL, 'createObjectURL');
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      value: (): string => {
        throw new Error('blocked');
      },
    });
    restorers.push(() => {
      if (original !== undefined) Object.defineProperty(URL, 'createObjectURL', original);
      else delete (URL as unknown as { createObjectURL?: unknown }).createObjectURL;
    });
  }

  it('UIF4.5 a download-blocked hint followed by a link error shows the link error (any later hint overwrites it)', async () => {
    // WRONG IMPL KILLED: a download-blocked hint that sticks over a later link error (the table says
    // "until overwritten"), or a link error dropped because of the earlier hint.
    // SUBSTITUTION: the bug-bundle download (F9, URL.createObjectURL blocked), not the personal-data
    // export: same `download-blocked` kind, reachable without export-chunk rows.
    await ready();
    blockDownloads();
    fire('keydown', 'F9', 1100);
    fire('keyup', 'F9', 1102);
    const blocked = uif4Status();
    expect(blocked, 'precondition: the blocked download is on the status line').not.toBe('');
    expect(uif4Toast(), 'and not on the toast').toBe('');
    opts.onError('link', 'zz-socket-closed');
    expect(uif4Status()).toBe(UIF4_LINK_TEXT);
    expect(uif4Status()).not.toBe(blocked);
  });

  // NOT WRITTEN (named, not silent): "content-stale then a link error keeps content-stale" and "after
  // onReconnect the link error is gone and content-stale still shows". content-stale has no trigger the
  // existing harnesses reach (no connection option, no key), and the download-blocked stand-in cannot
  // stand in for it: the coordinator's own rule is that download-blocked is overwritten by a later
  // hint, so it would assert the opposite of the rank-3 clause.

  it('UIF4.5 a standing hint on the menu strip is not re-rendered by the frame loop', async () => {
    // WRONG IMPL KILLED: a menu that repaints its strip on every frame (the text node would be
    // replaced 60 times a second, and the live region would be fed the same line over and over).
    await ready();
    opts.onError('link', 'zz-socket-closed');
    fire('keydown', 'KeyM', 1100);
    fire('keyup', 'KeyM', 1102);
    const strip = document.querySelector<HTMLElement>('#menu-overlay .mr-frame-feedback');
    if (strip === null) throw new Error('the menu strip must exist');
    expect(strip.textContent, 'precondition: the strip hosts the hint').toBe(UIF4_LINK_TEXT);
    const node = strip.firstChild;
    expect(node, 'precondition: the strip has a text node').not.toBeNull();
    for (let t = 1150; t <= 1750; t += 50) frame(t);
    expect(strip.firstChild, 'the same text node after several frames').toBe(node);
    expect(strip.textContent).toBe(UIF4_LINK_TEXT);
  });
});

// ==========================================================================================
// The pad in live play: a fake standard pad behind navigator.getGamepads, read by the frame loop
// ==========================================================================================
//
// Same harness, one fresh main.ts per case. happy-dom ships no Gamepad API, so a case that wants a
// pad installs its own `navigator.getGamepads` (an own property of `navigator`, removed after the
// case) answering one fake standard-mapping pad, MUTATED IN PLACE between `frame(t)` calls as a
// browser may hand back one snapshot object. A pad press acts in the frame whose poll first sees it
// (`frame(t)` runs one rAF callback at clock t). Indices are the default pad table: A 0, B 1, LT 6
// (the V accelerator: Monsters on Party), RT 7 (the I accelerator: the Bag), Start 9, the D-pad
// 12 to 15; the left stick is axes 0 and 1, a negative y is Up, and it enters a direction at 0.5.
//
// Walk arithmetic: as in the keyboard cases above, a North walk from a row facing North moves a tile
// per send, so `ackAllNorth` acks every send with the tile the predictor holds. A press or a Step
// takes a 200 ms slot; a held direction's continuation Step goes on the first frame at or after
// the slot's end, once it is hold-committed and a frame has drawn the avatar, while fewer than
// two Steps and three inputs are unanswered (`answerSends` answers them).

interface FakePadButton {
  pressed: boolean;
}
interface FakePad {
  index: number;
  id: string;
  connected: boolean;
  mapping: string;
  buttons: FakePadButton[];
  axes: number[];
}
const makeFakePad = (): FakePad => ({
  index: 0,
  id: 'fake standard pad',
  connected: true,
  mapping: 'standard',
  buttons: Array.from({ length: 17 }, () => ({ pressed: false })),
  axes: [0, 0, 0, 0],
});
/** The default pad table's indices (`PAD_DEFAULT_BINDINGS`). */
const PADI = { A: 0, B: 1, LT: 6, RT: 7, Start: 9, Up: 12, Down: 13 } as const;

/** Install `get` as `navigator.getGamepads` until the case ends. */
function setPadApi(get: () => unknown): void {
  Object.defineProperty(navigator, 'getGamepads', {
    value: get,
    configurable: true,
    writable: true,
  });
}
function clearPadApi(): void {
  delete (navigator as unknown as { getGamepads?: unknown }).getGamepads;
}

const PAD_WORLD = [{ kind: 'world' }];
const PAD_MENU = [{ kind: 'world' }, { kind: 'screen', id: 'menuView' }];
const PAD_BOX = [...PAD_MENU, { kind: 'screen', id: 'boxView' }];
const PAD_BAG = [...PAD_MENU, { kind: 'screen', id: 'raisingView' }];
const PAD_QUEST = [...PAD_MENU, { kind: 'screen', id: 'questLogView' }];
const PAD_CONTROLS = [...PAD_MENU, { kind: 'screen', id: 'controlsView' }];

const gameScreen = (): HTMLElement => rootOf('game-screen');
const worldCanvas = (): Element | null =>
  document.getElementById('app')?.querySelector('canvas') ?? null;
const hoverMarked = (): boolean => gameScreen().classList.contains('mr-pointer-hover');
const monstersTabs = (): string[] =>
  ['party', 'storage'].filter(
    (t) => document.getElementById(`monsters-tab-${t}`)?.getAttribute('aria-selected') === 'true',
  );

describe('main.ts gamepad (runtime)', { sequential: true }, () => {
  let pad: FakePad = makeFakePad();
  /** A fresh fake pad, answered by `navigator.getGamepads` in slot 0. */
  const usePad = (): void => {
    pad = makeFakePad();
    setPadApi(() => [pad, null, null, null]);
  };
  const hold = (i: number): void => {
    pad.buttons[i].pressed = true;
  };
  const lift = (i: number): void => {
    pad.buttons[i].pressed = false;
  };
  /** Press `i` for the frame at `t`, then release it for the frame at `t + 5`. */
  const padTap = (i: number, t: number): void => {
    hold(i);
    frame(t);
    lift(i);
    frame(t + 5);
  };

  afterEach(() => {
    for (const r of recorded) r.target.removeEventListener(r.type, r.handler, r.options);
    recorded = [];
    while (restorers.length > 0) restorers.pop()?.();
    delete (document as unknown as { visibilityState?: unknown }).visibilityState;
    clearPadApi();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    H.sessionState = 'hidden';
    raf.cb = null;
    document.body.replaceChildren();
    // A remap (the Controls case binds K) saves `mr.controls`; the next boot must read defaults.
    localStorage.clear();
  });

  // --- the D-pad and the stick at the world -----------------------------------------------------

  it.each([
    {
      holder: 'D-pad Up (button 12)',
      push: (p: FakePad): void => {
        p.buttons[12].pressed = true;
      },
      letGo: (p: FakePad): void => {
        p.buttons[12].pressed = false;
      },
    },
    {
      holder: 'left stick pushed Up past the enter threshold',
      push: (p: FakePad): void => {
        p.axes[1] = -0.9;
      },
      letGo: (p: FakePad): void => {
        p.axes[1] = 0;
      },
    },
  ])('the $holder at the bare world sends exactly what W sends: one Face, then one Step at each slot end once hold-committed, and nothing after its release [gp-2.1]', async ({
    push,
    letGo,
  }) => {
    // WRONG IMPL KILLED: a frame loop that never reads the pad, a pad press that bypasses the
    // router (no held direction, so no continuation), a press sent as a Step, and a release that
    // never reaches the router (the walk would never stop).
    await bootReady();
    usePad();
    server(1000, { x: 2, y: 6, ack: 0, facing: 'North' });
    expect(stack(), 'precondition: the bare world').toEqual(PAD_WORLD);
    push(pad);
    frame(1000);
    expect(
      H.sends.map((s) => s.input),
      'the press is one Face of North',
    ).toEqual([{ tag: 'Face', value: { tag: 'North' } }]);
    ackAllNorth(1050, 6, 'North');
    frame(1160);
    expect(dirs(), 'held and committed, but the press`s slot runs to 1200').toEqual(['Face:North']);
    frame(1200);
    expect(dirs(), 'held and committed: the continuation Step').toEqual(['Face:North', 'North']);
    ackAllNorth(1210, 6, 'North');
    frame(1400);
    expect(dirs(), 'and one more while it stays held').toEqual(['Face:North', 'North', 'North']);
    ackAllNorth(1410, 6, 'North');
    // Every call answered: a direction still held would send its next Step on the frame at 1600.
    await answerSends();
    letGo(pad);
    frame(1420);
    frame(1600);
    frame(1800);
    expect(dirs(), 'released: no further Step').toEqual(['Face:North', 'North', 'North']);
  });

  it('D-pad Up and the stick pushed Up are one walk: releasing the D-pad keeps it walking, releasing the stick last ends it [gp-2.1]', async () => {
    // WRONG IMPL KILLED: holders not merged (the first release ends the walk), and a second holder
    // of a held direction that sends a second Face.
    await bootReady();
    usePad();
    server(1000, { x: 2, y: 6, ack: 0, facing: 'North' });
    hold(PADI.Up);
    frame(1000);
    expect(dirs(), 'precondition: the D-pad press sent its Face').toEqual(['Face:North']);
    pad.axes[1] = -0.9;
    frame(1005);
    expect(dirs(), 'the stick of the held direction sends nothing').toEqual(['Face:North']);
    lift(PADI.Up);
    frame(1020);
    expect(dirs(), 'releasing the D-pad sends nothing').toEqual(['Face:North']);
    ackAllNorth(1050, 6, 'North');
    frame(1200);
    expect(dirs(), 'the stick still holds North: the walk continues').toEqual([
      'Face:North',
      'North',
    ]);
    ackAllNorth(1210, 6, 'North');
    frame(1400);
    expect(dirs()).toEqual(['Face:North', 'North', 'North']);
    ackAllNorth(1410, 6, 'North');
    // Every call answered: a direction still held would send its next Step on the frame at 1600.
    await answerSends();
    pad.axes[1] = 0;
    frame(1420);
    frame(1600);
    frame(1800);
    expect(dirs(), 'the last holder let go: the walk ended').toEqual([
      'Face:North',
      'North',
      'North',
    ]);
  });

  it('W held, then D-pad Up held, then W released: the pad keeps the walk going and its release ends it [gp-2.1]', async () => {
    // WRONG IMPL KILLED: a pad routed through a router of its own (the keyup would end the walk),
    // and a pad press of a direction a key holds that sends a second Face.
    await bootReady();
    usePad();
    server(1000, { x: 2, y: 6, ack: 0, facing: 'North' });
    fire('keydown', 'KeyW', 1000);
    expect(dirs(), 'precondition: W sent its Face').toEqual(['Face:North']);
    hold(PADI.Up);
    frame(1005);
    expect(dirs(), 'the pad press of the held direction sends nothing').toEqual(['Face:North']);
    fire('keyup', 'KeyW', 1020);
    ackAllNorth(1050, 6, 'North');
    frame(1200);
    expect(dirs(), 'the pad still holds North: the walk continues').toEqual([
      'Face:North',
      'North',
    ]);
    ackAllNorth(1210, 6, 'North');
    frame(1400);
    expect(dirs()).toEqual(['Face:North', 'North', 'North']);
    ackAllNorth(1410, 6, 'North');
    // Every call answered: a direction still held would send its next Step on the frame at 1600.
    await answerSends();
    lift(PADI.Up);
    frame(1420);
    frame(1600);
    frame(1800);
    expect(dirs(), 'the pad was the last holder: the walk ended').toEqual([
      'Face:North',
      'North',
      'North',
    ]);
  });

  it('D-pad Up held, then W held, then the pad released: W keeps the walk going and its keyup ends it [gp-2.1]', async () => {
    // WRONG IMPL KILLED: the pad release ending a direction a key still holds.
    await bootReady();
    usePad();
    server(1000, { x: 2, y: 6, ack: 0, facing: 'North' });
    hold(PADI.Up);
    frame(1000);
    expect(dirs(), 'precondition: the pad sent its Face').toEqual(['Face:North']);
    fire('keydown', 'KeyW', 1005);
    expect(dirs(), 'W of the held direction sends nothing').toEqual(['Face:North']);
    lift(PADI.Up);
    frame(1020);
    ackAllNorth(1050, 6, 'North');
    frame(1200);
    expect(dirs(), 'W still holds North: the walk continues').toEqual(['Face:North', 'North']);
    ackAllNorth(1210, 6, 'North');
    frame(1400);
    expect(dirs()).toEqual(['Face:North', 'North', 'North']);
    ackAllNorth(1410, 6, 'North');
    // Every call answered: a direction still held would send its next Step on the frame at 1600.
    await answerSends();
    fire('keyup', 'KeyW', 1420);
    frame(1600);
    frame(1800);
    expect(dirs(), 'W was the last holder: the walk ended').toEqual([
      'Face:North',
      'North',
      'North',
    ]);
  });

  it('a pad press of the direction the character already faces sends one Face of it, which steps one tile; a tap sends nothing more [gp-2.1]', async () => {
    // WRONG IMPL KILLED: a pad path that sends Step for the faced direction (the client never
    // chooses between turn and step), and a tap that continues.
    await bootReady();
    usePad();
    server(1000, { x: 2, y: 6, ack: 0, facing: 'North' });
    hold(PADI.Up);
    frame(1010);
    expect(H.sends, 'one press, one enqueueMove').toHaveLength(1);
    expect(H.sends[0].input, 'a Face of North').toEqual({ tag: 'Face', value: { tag: 'North' } });
    expect(H.sends[0].seq).toBe(1n);
    frame(1020);
    expect(predictedTile(), 'the Face of the faced direction steps to (2, 5)').toEqual({
      x: 2,
      y: 5,
    });
    lift(PADI.Up);
    frame(1030);
    frame(1300);
    frame(1500);
    expect(dirs(), 'a tap: its Face alone').toEqual(['Face:North']);
  });

  // --- menu and nav-screen auto-repeat ----------------------------------------------------------

  it('with the main menu on top a pad Down held moves the cursor at once, again at +350 and then every 100 ms, and stops at its release [gp-2.2]', async () => {
    // WRONG IMPL KILLED: pad edges that never reach the router (no move), a repeat the pad drives
    // itself on every poll (it would move on every frame), and a release that never reaches the
    // router (the cursor would run on).
    await bootReady();
    usePad();
    server(1000, { x: 2, y: 6, ack: 0 });
    tapKey('Escape', 1010);
    expect(stack(), 'precondition: Start opened the main menu').toEqual(PAD_MENU);
    expect(menuCursor(), 'precondition: on Monsters').toBe('monsters');
    hold(PADI.Down);
    frame(1100);
    expect(menuCursor(), 'the press moves the cursor at once').toBe('bag');
    frame(1200);
    frame(1449);
    expect(menuCursor(), 'nothing repeats before +350').toBe('bag');
    frame(1450);
    expect(menuCursor(), 'the first repeat at +350').toBe('journal');
    frame(1549);
    expect(menuCursor()).toBe('journal');
    frame(1550);
    expect(menuCursor(), 'the next at +450').toBe('social');
    frame(1650);
    expect(menuCursor(), 'and +550').toBe('profile');
    lift(PADI.Down);
    frame(1700);
    frame(1750);
    frame(2000);
    expect(menuCursor(), 'the release stops the repeat').toBe('profile');
    expect(stack(), 'the cursor moves opened nothing').toEqual(PAD_MENU);
    expect(H.sends, 'nothing walked').toHaveLength(0);
  });

  it('with a nav-capable quest log on top a pad Down held reaches its adapter as a fresh Down, repeats into it at +350 and +450, and stops at its release [gp-2.2]', async () => {
    // WRONG IMPL KILLED: a pad D-pad that skips a nav-capable screen (it would walk or move the
    // covered menu), and a release that never reaches the router.
    await bootReady();
    usePad();
    server(1000, { x: 2, y: 6, ack: 0 });
    const seen: NavInput[] = [];
    swapAdapter('questLogView', recordingAdapter(seen, true));
    tapKey('KeyJ', 1010);
    expect(stack(), 'precondition: J opened the quest log over the menu').toEqual(PAD_QUEST);
    expect(seen, 'precondition: opening asked the adapter nothing').toEqual([]);
    hold(PADI.Down);
    frame(1100);
    expect(seen, 'the press reaches the quest log as a fresh Down').toEqual([
      { button: 'Down', repeat: false },
    ]);
    frame(1449);
    expect(seen, 'nothing before +350').toHaveLength(1);
    frame(1450);
    expect(seen, 'the first repeat at +350').toEqual([
      { button: 'Down', repeat: false },
      { button: 'Down', repeat: true },
    ]);
    frame(1549);
    expect(seen).toHaveLength(2);
    frame(1550);
    expect(seen, 'the next at +450').toHaveLength(3);
    expect(seen.at(-1)).toEqual({ button: 'Down', repeat: true });
    lift(PADI.Down);
    frame(1600);
    frame(1700);
    frame(2000);
    expect(seen, 'the release stops the repeat').toHaveLength(3);
    expect(menuCursor(), 'the covered menu never moved').toBe('journal');
    expect(H.sends, 'nothing walked').toHaveLength(0);
  });

  it('a held pad Down on a nav screen stops repeating when one poll releases it and presses A, even though routing that A throws; the throw still surfaces [gp-2.2]', async () => {
    // WRONG IMPL KILLED: one try around the whole poll (the throwing A drops the poll's later Down
    // release, so the repeat runs on with nothing held), and a press path that swallows the error.
    // Within one poll the edges come index-ascending, so A (0) routes before the Down (13) release.
    await bootReady();
    usePad();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { errorRing } = await import('./shell/feedback');
    server(1000, { x: 2, y: 6, ack: 0 });
    const seen: NavInput[] = [];
    const recording = recordingAdapter(seen, true) as {
      onButton: (vm: unknown, state: unknown, btn: NavInput) => unknown;
    };
    swapAdapter('questLogView', {
      ...recording,
      onButton: (vm: unknown, state: unknown, btn: NavInput) => {
        const step = recording.onButton(vm, state, btn);
        if (btn.button === 'A') throw new Error('gp2-adapter-boom');
        return step;
      },
    });
    tapKey('KeyJ', 1010);
    expect(stack(), 'precondition: J opened the quest log over the menu').toEqual(PAD_QUEST);
    hold(PADI.Down);
    frame(1100);
    frame(1450);
    expect(seen, 'control: the held Down repeats at +350').toEqual([
      { button: 'Down', repeat: false },
      { button: 'Down', repeat: true },
    ]);
    hold(PADI.A);
    lift(PADI.Down);
    frame(1500);
    expect(seen.at(-1), 'precondition: the A reached the throwing adapter').toEqual({
      button: 'A',
      repeat: false,
    });
    const asked = seen.length;
    frame(1550);
    frame(1650);
    frame(1900);
    expect(
      seen.slice(asked),
      'the Down released in the throwing poll was routed: it never repeats again',
    ).toEqual([]);
    expect(
      errorRing.snapshot().filter((r) => r.message.includes('gp2-adapter-boom')),
      'the routing error surfaced once',
    ).toHaveLength(1);
    lift(PADI.A);
    frame(2000);
  });

  // --- blur and a hidden tab --------------------------------------------------------------------

  it('a window blur while D-pad Up walks stops the walk and empties the held set; Up still held sends nothing, its later release ends no other holder, and a re-press sends one Face and walks [gp-2.3]', async () => {
    // WRONG IMPL KILLED: a blur that leaves the pad source holding Up (its release then routes an up
    // the cleared router does not count for it, ending the W walk below), and a latch that also eats
    // the re-press.
    await bootReady();
    usePad();
    const ns = await import('./shell/inputState');
    const Y0 = 7;
    server(1000, { x: 2, y: Y0, ack: 0, facing: 'North' });
    hold(PADI.Up);
    frame(1000);
    expect(dirs(), 'precondition: the press sent its Face').toEqual(['Face:North']);
    ackAllNorth(1050, Y0, 'North');
    frame(1200);
    expect(dirs(), 'precondition: the pad walks').toEqual(['Face:North', 'North']);

    // Every ack below names the tile the predictor holds, so no batch corrects the walk. The
    // Step's slot ends at 1400: an Up still counted as held WOULD send on that frame.
    window.dispatchEvent(new Event('blur'));
    expect(ns.held.active(), 'the blur emptied the held set').toBeUndefined();
    ackAllNorth(1205, Y0, 'North');
    for (const t of [1210, 1300, 1400, 1600]) frame(t);
    expect(dirs(), 'Up is still held: no Face, no Step').toEqual(['Face:North', 'North']);

    // A fresh W walk (its press's slot runs 1650 to 1850); the pad's Up released under it must
    // not end it.
    fire('keydown', 'KeyW', 1650);
    expect(dirs(), 'precondition: W sent its Face').toEqual(['Face:North', 'North', 'Face:North']);
    ackAllNorth(1660, Y0, 'North');
    await answerSends();
    lift(PADI.Up);
    frame(1700);
    frame(1850);
    expect(dirs(), 'W walks on: the latched pad owed no release').toEqual([
      'Face:North',
      'North',
      'Face:North',
      'North',
    ]);
    fire('keyup', 'KeyW', 1860);
    ackAllNorth(1865, Y0, 'North');
    frame(1900);
    frame(2100);
    expect(dirs(), 'precondition: the keyup ended the W walk').toHaveLength(4);

    hold(PADI.Up);
    frame(2200);
    expect(dirs(), 'the re-press sends exactly one new Face').toEqual([
      'Face:North',
      'North',
      'Face:North',
      'North',
      'Face:North',
    ]);
    ackAllNorth(2210, Y0, 'North');
    frame(2400);
    expect(dirs(), 'and the walk resumes').toHaveLength(6);
    expect(dirs().at(-1)).toBe('North');
    lift(PADI.Up);
    frame(2500);
  });

  it('a visibilitychange to hidden while the stick walks Up stops the walk; the stick still pushed sends nothing, its return to centre ends no other holder, and a fresh push sends one Face [gp-2.3]', async () => {
    // WRONG IMPL KILLED: a hidden tab that leaves the pad's stick owing its release (its return to
    // centre would end the W walk below), and a stick that stays latched after centre.
    await bootReady();
    usePad();
    const ns = await import('./shell/inputState');
    const Y0 = 7;
    server(1000, { x: 2, y: Y0, ack: 0, facing: 'North' });
    pad.axes[1] = -0.9;
    frame(1000);
    expect(dirs(), 'precondition: the stick sent its Face').toEqual(['Face:North']);
    ackAllNorth(1050, Y0, 'North');
    frame(1200);
    expect(dirs(), 'precondition: the stick walks').toEqual(['Face:North', 'North']);

    // Every ack below names the tile the predictor holds, so no batch corrects the walk. The
    // Step's slot ends at 1400: a stick still counted as held WOULD send on that frame.
    setVisibility('hidden');
    document.dispatchEvent(new Event('visibilitychange', { bubbles: true }));
    setVisibility('visible');
    expect(ns.held.active(), 'the hidden tab emptied the held set').toBeUndefined();
    ackAllNorth(1205, Y0, 'North');
    for (const t of [1210, 1300, 1400, 1600]) frame(t);
    expect(dirs(), 'the stick is still pushed: nothing').toEqual(['Face:North', 'North']);

    fire('keydown', 'KeyW', 1650);
    ackAllNorth(1660, Y0, 'North');
    await answerSends();
    pad.axes[1] = 0;
    frame(1700);
    frame(1850);
    expect(dirs(), 'W walks on: the latched stick owed no release').toEqual([
      'Face:North',
      'North',
      'Face:North',
      'North',
    ]);
    fire('keyup', 'KeyW', 1860);
    ackAllNorth(1865, Y0, 'North');
    frame(1900);
    frame(2100);
    expect(dirs()).toHaveLength(4);

    pad.axes[1] = -0.9;
    frame(2200);
    expect(dirs(), 'a fresh push sends exactly one new Face').toHaveLength(5);
    expect(dirs().at(-1)).toBe('Face:North');
  });

  it('a D-pad Up pressed after the last frame`s poll and before a blur, with no frame between, is latched: no Face on any later frame until it is released and pressed again [gp-2.3]', async () => {
    // WRONG IMPL KILLED: a blur release that latches only what the last poll saw (the next poll
    // reads the press as fresh and walks after the window lost focus).
    await bootReady();
    usePad();
    server(1000, { x: 2, y: 7, ack: 0, facing: 'North' });
    frame(1000);
    expect(dirs(), 'precondition: nothing pressed, nothing sent').toEqual([]);
    hold(PADI.Up); // after the frame-1000 poll
    window.dispatchEvent(new Event('blur'));
    for (const t of [1100, 1300, 1500]) frame(t);
    expect(dirs(), 'the press made before the blur sends nothing').toEqual([]);
    lift(PADI.Up);
    frame(1600);
    expect(dirs(), 'nor does its release').toEqual([]);
    hold(PADI.Up);
    frame(1700);
    expect(dirs(), 'a fresh press sends one Face').toEqual(['Face:North']);
  });

  // --- the window gains the focus ---------------------------------------------------------------

  const BROWSER_DOCUMENT: ShellDocument = {
    connection: { uri: 'ws://127.0.0.1:3000', db: 'realm-focus', kind: 'local' },
  };
  const DESKTOP_DOCUMENT: ShellDocument = { ...BROWSER_DOCUMENT, host: 'desktop' };

  /** Boot under `doc` in a focused window, the character at (2, 7) facing North, and run the frame
   *  at 1000 with the pad at rest. */
  async function bootFocused(doc: ShellDocument): Promise<void> {
    restorers.push(() => {
      delete (globalThis as Record<string, unknown>)[SHELL_CONFIG_GLOBAL];
    });
    (globalThis as Record<string, unknown>)[SHELL_CONFIG_GLOBAL] = doc;
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    await bootReady();
    expect(opts.db, 'precondition: the boot took the document').toBe(doc.connection.db);
    expect(opts.desktop, 'precondition: and its host').toBe(doc.host === 'desktop');
    usePad();
    server(1000, { x: 2, y: 7, ack: 0, facing: 'North' });
    frame(1000);
  }

  /** `bootFocused`, then press D-pad Up between two frames and dispatch the window's `focus` with
   *  it held. */
  async function gainFocusWithUpHeld(doc: ShellDocument): Promise<void> {
    await bootFocused(doc);
    hold(PADI.Up);
    window.dispatchEvent(new Event('focus'));
  }

  it('in the desktop shell a D-pad Up held as the window gains the focus sends nothing on the frames after, nor on its release; pressed again it sends one Face [sws-5.4]', async () => {
    await gainFocusWithUpHeld(DESKTOP_DOCUMENT);
    for (const t of [1100, 1300, 1500]) frame(t);
    expect(dirs(), 'still held: nothing').toEqual([]);
    lift(PADI.Up);
    frame(1600);
    expect(dirs(), 'its release: nothing').toEqual([]);
    hold(PADI.Up);
    frame(1700);
    expect(dirs()).toEqual(['Face:North']);
  });

  it('in the desktop shell a focus event at an element of the page lets go of nothing: the D-pad walk goes on and its release sends one releaseMove [sws-5.4]', async () => {
    await bootFocused(DESKTOP_DOCUMENT);
    const releases = (): number => H.calls.filter((name) => name === 'releaseMove').length;
    hold(PADI.Up);
    frame(1100);
    ackAllNorth(1150, 7, 'North');
    frame(1300);
    expect(dirs(), 'precondition: the pad walks').toEqual(['Face:North', 'North']);

    gameScreen().dispatchEvent(new Event('focus'));
    expect(releases(), 'nothing is let go').toBe(0);
    ackAllNorth(1310, 7, 'North');
    frame(1500);
    expect(dirs(), 'the walk goes on').toEqual(['Face:North', 'North', 'North']);
    expect(releases()).toBe(0);

    ackAllNorth(1510, 7, 'North');
    await answerSends();
    lift(PADI.Up);
    for (const t of [1520, 1700, 1900]) frame(t);
    expect(releases(), 'the button let go: one release').toBe(1);
    expect(dirs(), 'and no further Step').toHaveLength(3);
  });

  it('in a browser a D-pad Up held as the window gains the focus sends its Face on the next frame [sws-5.5]', async () => {
    await gainFocusWithUpHeld(BROWSER_DOCUMENT);
    frame(1100);
    expect(dirs()).toEqual(['Face:North']);
  });

  // --- accelerators -----------------------------------------------------------------------------

  it('LT at the world opens Monsters on its Party tab with the main menu beneath, exactly as the V key does [gp-2.4]', async () => {
    // WRONG IMPL KILLED: pad accelerators dropped, LT routed as a button, and an accelerator that
    // opens its frame without the menu path (no menu beneath, or another tab).
    await bootReady();
    usePad();
    seedWorld(1000);
    const view = (): unknown => ({
      stack: stack(),
      tabs: monstersTabs(),
      cursor: menuCursor(),
      box: boxShown(),
    });
    tapKey('KeyV', 1010);
    const byKey = view();
    expect(byKey, 'precondition: V opens Monsters on Party over the menu').toEqual({
      stack: PAD_BOX,
      tabs: ['party'],
      cursor: 'monsters',
      box: true,
    });
    tapKey('Escape', 1020);
    expect(stack(), 'precondition: Start closed both').toEqual(PAD_WORLD);
    padTap(PADI.LT, 1100);
    expect(view(), 'LT reaches the same frames, tab and menu cursor as V').toEqual(byKey);
    expect(H.sends, 'and walks nothing').toHaveLength(0);
  });

  it('LT on the Monsters screen it opened acts as Start, as V does there: back to the bare world [gp-2.4]', async () => {
    // WRONG IMPL KILLED: a pad accelerator that re-opens its path over its own screen (the stack
    // would stay) instead of the router's accelerator decision.
    await bootReady();
    usePad();
    seedWorld(1000);
    tapKey('KeyV', 1010);
    expect(stack(), 'precondition: V opened Monsters').toEqual(PAD_BOX);
    tapKey('KeyV', 1020);
    const byKey = stack();
    expect(byKey, 'precondition: V on its own screen is Start').toEqual(PAD_WORLD);
    padTap(PADI.LT, 1100);
    expect(stack(), 'precondition: LT opened Monsters').toEqual(PAD_BOX);
    padTap(PADI.LT, 1200);
    expect(stack(), 'LT on its own screen is Start, as V is').toEqual(byKey);
    expect(boxShown(), 'Monsters closed').toBe(false);
  });

  it('RT at the world opens the Bag over the main menu, exactly as the I key does [gp-2.4]', async () => {
    // WRONG IMPL KILLED: only the first accelerator wired, and RT routed as a button.
    await bootReady();
    usePad();
    seedWorld(1000);
    const view = (): unknown => ({
      stack: stack(),
      bag: shownByTestId('raising-title'),
      cursor: menuCursor(),
    });
    tapKey('KeyI', 1010);
    const byKey = view();
    expect(byKey, 'precondition: I opens the Bag over the menu').toMatchObject({
      stack: PAD_BAG,
      bag: true,
    });
    tapKey('Escape', 1020);
    expect(stack(), 'precondition: Start closed both').toEqual(PAD_WORLD);
    padTap(PADI.RT, 1100);
    expect(view(), 'RT reaches the same frames as I').toEqual(byKey);
  });

  // --- the session gate -------------------------------------------------------------------------

  it('while the session gate blocks, a pad D-pad, A, Start, LT and RT press act on nothing; once it lifts a fresh pad press acts [gp-2.5]', async () => {
    // WRONG IMPL KILLED: a pad path that skips the session gate (the D-pad would walk, A talk, Start
    // and the accelerators open frames under the terminal).
    await bootReady();
    usePad();
    useRule(everyNpc);
    seedWorld(1000);
    frame(1005);
    H.sessionState = 'expired';
    padTap(PADI.Up, 1100);
    expect(dirs(), 'gated: the D-pad sends nothing').toEqual([]);
    padTap(PADI.A, 1200);
    expect(talkCalls(), 'gated: A talks to nobody').toBe(0);
    padTap(PADI.Start, 1300);
    expect(stack(), 'gated: Start opens nothing').toEqual(PAD_WORLD);
    padTap(PADI.LT, 1400);
    expect(stack(), 'gated: LT opens nothing').toEqual(PAD_WORLD);
    padTap(PADI.RT, 1500);
    expect(stack(), 'gated: RT opens nothing').toEqual(PAD_WORLD);
    expect(H.calls, 'no reducer was called').toEqual([]);

    H.sessionState = 'hidden';
    frame(1600);
    padTap(PADI.Up, 1700);
    expect(dirs(), 'control: once lifted a fresh D-pad press sends its Face').toEqual([
      'Face:North',
    ]);
    padTap(PADI.LT, 1800);
    expect(stack(), 'control: and LT opens Monsters').toEqual(PAD_BOX);
  });

  it('a D-pad Up held from before the session gate and still held when it lifts sends no Face or Step on any later frame until it is released and pressed again [gp-2.5]', async () => {
    // WRONG IMPL KILLED: a gate that lets go of nothing at its first frame and a lift that latches
    // nothing (the walk resumes the moment the gate lifts).
    await bootReady();
    usePad();
    server(1000, { x: 2, y: 7, ack: 0, facing: 'North' });
    hold(PADI.Up);
    frame(1000);
    ackAllNorth(1050, 7, 'North');
    frame(1200);
    expect(dirs(), 'precondition: the pad walks').toEqual(['Face:North', 'North']);

    // The Step's slot ends at 1400, with one Step unanswered, so a held set the gated frames
    // failed to clear would walk on the first frame after the lift.
    H.sessionState = 'expired';
    ackAllNorth(1205, 7, 'North');
    frame(1210);
    frame(1300);
    expect(dirs(), 'gated: nothing').toEqual(['Face:North', 'North']);
    H.sessionState = 'hidden';
    for (const t of [1400, 1600, 1800]) frame(t);
    expect(dirs(), 'lifted, Up still held: nothing on any frame').toEqual(['Face:North', 'North']);
    lift(PADI.Up);
    frame(1900);
    expect(dirs(), 'its release sends nothing').toEqual(['Face:North', 'North']);
    hold(PADI.Up);
    frame(2000);
    expect(dirs(), 'pressed again: one Face').toEqual(['Face:North', 'North', 'Face:North']);
  });

  it('a D-pad Up first pressed during the second gated frame and held through the lift sends nothing, and its later release ends no W walk [gp-2.5]', async () => {
    // WRONG IMPL KILLED: a frame that skips the poll while gated (the first poll after the lift
    // reads the press as fresh and walks), and a lift that latches nothing (the press read by a
    // later gated frame is still held when the gate lifts, so its release ends the W walk below).
    await bootReady();
    usePad();
    server(1000, { x: 2, y: 7, ack: 0, facing: 'North' });
    H.sessionState = 'expired';
    frame(1000);
    hold(PADI.Up);
    frame(1100); // the second gated frame: its poll sees the press
    frame(1200);
    H.sessionState = 'hidden';
    for (const t of [1300, 1500, 1700]) frame(t);
    expect(dirs(), 'lifted, Up held since the gate: nothing').toEqual([]);

    fire('keydown', 'KeyW', 1750);
    expect(dirs(), 'precondition: W sends its Face').toEqual(['Face:North']);
    ackAllNorth(1760, 7, 'North');
    lift(PADI.Up);
    frame(1800);
    // The W press's slot runs 1750 to 1950: the frame on its end sends the continuation Step.
    frame(1950);
    expect(dirs(), 'W walks on: the pad released under it owed nothing').toEqual([
      'Face:North',
      'North',
    ]);
    fire('keyup', 'KeyW', 1960);
    hold(PADI.Up);
    frame(2000);
    expect(dirs(), 'a fresh pad press sends one Face').toEqual([
      'Face:North',
      'North',
      'Face:North',
    ]);
  });

  it('a W key held from before the session gate and still held when it lifts does not walk again until it is released and pressed again [gp-2.5]', async () => {
    // WRONG IMPL KILLED: a gated frame that leaves the held set alone (the held key resumes its walk
    // the moment the gate lifts). No pad is installed: the release belongs to the gate's first frame.
    await bootReady();
    server(1000, { x: 2, y: 7, ack: 0, facing: 'North' });
    fire('keydown', 'KeyW', 1000);
    ackAllNorth(1050, 7, 'North');
    frame(1160);
    frame(1200);
    expect(dirs(), 'precondition: W walks').toEqual(['Face:North', 'North']);
    // The Step's slot ends at 1400, with one Step unanswered, so a held set the gated frames
    // failed to clear would walk on the first frame after the lift.
    H.sessionState = 'expired';
    ackAllNorth(1205, 7, 'North');
    frame(1210);
    frame(1300);
    H.sessionState = 'hidden';
    for (const t of [1400, 1600, 1800]) frame(t);
    expect(dirs(), 'lifted, W still held: no Step').toEqual(['Face:North', 'North']);
    fire('keyup', 'KeyW', 1900);
    fire('keydown', 'KeyW', 1910);
    expect(dirs(), 'pressed again: one Face').toEqual(['Face:North', 'North', 'Face:North']);
  });

  // --- the session terminal under the pad ----------------------------------------------
  //
  // The terminal is raised as the connection raises it: the stub's `sessionState()` flips and the
  // `onSessionExpired` callback runs, so the real SessionView is up with Retry focused (asserted by
  // `raiseTerminal`, so no negative below is vacuous). It lifts through `onReady` with the state
  // back to 'hidden'. The first frame after the terminal opens, closes, arms or disarms lets go of
  // everything held, so a press that must act runs one frame after such a change. A frame is 50 ms
  // after the last, on the one clock `gateAt`.

  const RETRY = 'session-retry-btn';
  const CONTINUE = 'session-continue-btn';
  const YES = 'session-continue-confirm-btn';
  const NO = 'session-continue-cancel-btn';
  const HINT_EN =
    'B and Start do nothing here. Tab or the D-pad moves, Enter or the A button chooses.';
  /** The pad indices of the buttons the terminal ignores, beside the ones `PADI` names. */
  const IGNORED = [
    { name: 'B', index: 1 },
    { name: 'X', index: 2 },
    { name: 'Y', index: 3 },
    { name: 'LB', index: 4 },
    { name: 'RB', index: 5 },
    { name: 'LT', index: 6 },
    { name: 'RT', index: 7 },
    { name: 'Select', index: 8 },
    { name: 'Start', index: 9 },
    { name: 'Left', index: 14 },
    { name: 'Right', index: 15 },
  ] as const;

  let gateAt = 1000;
  /** `n` frames, each 50 ms after the last. */
  const gateTick = (n = 1): void => {
    for (let i = 0; i < n; i += 1) {
      gateAt += 50;
      frame(gateAt);
    }
  };
  /** Press `i` for one frame (it acts there) and release it for the next. */
  const gateTap = (i: number): void => {
    hold(i);
    gateTick();
    lift(i);
    gateTick();
  };
  const activeId = (): string => document.activeElement?.id ?? '';
  const barePage = (): void => {
    (document.activeElement as HTMLElement | null)?.blur();
    expect(document.activeElement, 'precondition: focus is on the page').toBe(document.body);
  };

  /** Boot with the own character facing North at (2, 6), a pad that has connected, no terminal. */
  async function terminalBoot(): Promise<void> {
    await bootReady();
    usePad();
    server(1000, { x: 2, y: 6, ack: 0, facing: 'North' });
    gateAt = 1000;
    gateTick();
  }
  /** The connection raises the expired terminal: its state, then its callback. The link is frozen
   *  while it is up, as the real connection answers. No frame runs. */
  function raiseTerminal(): void {
    H.sessionState = 'expired';
    H.frozen = true;
    const expire = opts.onSessionExpired;
    if (expire === undefined) throw new Error('onSessionExpired was not wired by main.ts');
    expire();
    expect(rootOf('session-overlay').style.display, 'precondition: the terminal is up').toBe(
      'block',
    );
    expect(activeId(), 'precondition: Retry is focused').toBe(RETRY);
  }
  /** The connection lifts the terminal: a connect, which unfreezes the link. No frame runs. */
  function liftTerminal(): void {
    H.sessionState = 'hidden';
    H.frozen = false;
    opts.onReady(H.identity);
    expect(rootOf('session-overlay').style.display, 'precondition: the terminal is gone').toBe(
      'none',
    );
  }
  /** Boot, raise the terminal and run the frame that lets go of everything held. */
  async function openTerminal(): Promise<void> {
    await terminalBoot();
    raiseTerminal();
    gateTick();
  }
  /** From the open terminal with Retry focused: Down, then A on Continue (held for two frames and
   *  released). Leaves it armed with No focused and its first armed frame behind. */
  function armByPad(): void {
    gateTap(PADI.Down);
    expect(activeId(), 'precondition: Down moved to Continue').toBe(CONTINUE);
    hold(PADI.A);
    gateTick(2);
    lift(PADI.A);
    gateTick();
    expect(overlayShown(NO), 'precondition: A on Continue armed the confirm step').toBe(true);
    expect(activeId(), 'precondition: No is focused').toBe(NO);
    expect([H.reconnects, H.continues], 'precondition: nothing was sent').toEqual([0, 0]);
  }

  const HOLDERS = [
    {
      holder: 'D-pad',
      push: (dir: 'Up' | 'Down'): void => {
        pad.buttons[dir === 'Up' ? PADI.Up : PADI.Down].pressed = true;
      },
      release: (): void => {
        pad.buttons[PADI.Up].pressed = false;
        pad.buttons[PADI.Down].pressed = false;
      },
    },
    {
      holder: 'left stick',
      push: (dir: 'Up' | 'Down'): void => {
        pad.axes[1] = dir === 'Up' ? -0.9 : 0.9;
      },
      release: (): void => {
        pad.axes[1] = 0;
      },
    },
  ];

  it.each(
    HOLDERS,
  )('the $holder moves focus one shown button per press on the first step, clamped at both ends, and a held direction moves once [rb-140.1]', async ({
    push,
    release,
  }) => {
    // WRONG IMPL KILLED: a terminal the pad cannot move, a wrapping list, Up and Down transposed, a
    // direction that moves on every frame it is held, and a move that also presses or sends.
    await openTerminal();
    const press = (dir: 'Up' | 'Down'): void => {
      push(dir);
      gateTick();
      release();
      gateTick();
    };
    press('Up');
    expect(activeId(), 'Up on Retry clamps').toBe(RETRY);
    press('Down');
    expect(activeId(), 'Down moves to Continue').toBe(CONTINUE);
    press('Down');
    expect(activeId(), 'Down on Continue clamps').toBe(CONTINUE);
    press('Up');
    expect(activeId(), 'Up moves back to Retry').toBe(RETRY);

    const landed = vi.spyOn(rootOf(CONTINUE), 'focus');
    push('Down');
    gateTick(5);
    expect(activeId(), 'a held Down landed on Continue').toBe(CONTINUE);
    expect(landed, 'and focused it exactly once however long it is held').toHaveBeenCalledTimes(1);
    release();
    gateTick();
    expect(dirs(), 'nothing walked').toEqual([]);
    expect(H.calls, 'no reducer was called').toEqual([]);
    expect([H.reconnects, H.continues], 'nothing was pressed').toEqual([0, 0]);
    expect(overlayShown(NO), 'the confirm step was not armed').toBe(false);
  });

  it.each(
    HOLDERS,
  )('the $holder moves focus between Yes and No on the confirm step, clamped at both ends [rb-140.1]', async ({
    push,
    release,
  }) => {
    // WRONG IMPL KILLED: a row list that still holds the hidden Retry and Continue (Up on Yes lands
    // on a button nobody can see), and a wrapping list.
    await openTerminal();
    armByPad();
    const press = (dir: 'Up' | 'Down'): void => {
      push(dir);
      gateTick();
      release();
      gateTick();
    };
    press('Down');
    expect(activeId(), 'Down on No clamps').toBe(NO);
    press('Up');
    expect(activeId(), 'Up moves to Yes').toBe(YES);
    press('Up');
    expect(activeId(), 'Up on Yes clamps').toBe(YES);
    press('Down');
    expect(activeId(), 'Down moves back to No').toBe(NO);
    expect([H.reconnects, H.continues], 'nothing was pressed').toEqual([0, 0]);
    expect(overlayShown(NO), 'the confirm step is still armed').toBe(true);
  });

  it('a stick flicked from Up straight to Down between two polls, without centring, still moves once [rb-140.1]', async () => {
    // WRONG IMPL KILLED: a gated frame that lets go of everything on every frame (the stick latches
    // until it reads centre, so the Down edge of the flick is lost).
    await openTerminal();
    gateTap(PADI.Down);
    expect(activeId(), 'precondition: Continue is focused').toBe(CONTINUE);
    pad.axes[1] = -0.9;
    gateTick();
    expect(activeId(), 'stick Up moved to Retry').toBe(RETRY);
    pad.axes[1] = 0.9;
    gateTick();
    expect(activeId(), 'the flick to Down moved to Continue, once').toBe(CONTINUE);
    pad.axes[1] = 0;
    gateTick();
    expect(activeId()).toBe(CONTINUE);
  });

  it.each([
    { dir: 'Down', armed: false, seated: RETRY },
    { dir: 'Up', armed: false, seated: RETRY },
    { dir: 'Down', armed: true, seated: NO },
    { dir: 'Up', armed: true, seated: NO },
  ] as const)('with no terminal button focused, D-pad $dir seats $seated (armed: $armed) and moves no further [rb-140.1]', async ({
    dir,
    armed,
    seated,
  }) => {
    // WRONG IMPL KILLED: a move from no focus that seats the first or last shown button (Yes while
    // armed), one that seats nothing, and one that seats and then also steps.
    await openTerminal();
    if (armed) armByPad();
    barePage();
    gateTap(dir === 'Up' ? PADI.Up : PADI.Down);
    expect(activeId(), `${dir} seated ${seated}`).toBe(seated);
    expect([H.reconnects, H.continues], 'seating pressed nothing').toEqual([0, 0]);
  });

  it('A on Retry reconnects exactly once however long it is held, and once more for a second press [rb-140.2]', async () => {
    // WRONG IMPL KILLED: a pad A that never reaches the terminal, one that clicks on every frame it
    // is held (a Retry flood), and one that talks to the world's NPC or walks instead.
    await openTerminal();
    hold(PADI.A);
    gateTick(5);
    expect(H.reconnects, 'a held A pressed Retry once').toBe(1);
    expect(H.continues, 'and nothing else').toBe(0);
    expect(activeId(), 'Retry keeps focus').toBe(RETRY);
    lift(PADI.A);
    gateTick();
    hold(PADI.A);
    gateTick();
    expect(H.reconnects, 'a second press is a second Retry').toBe(2);
    expect(H.calls, 'no reducer was called').toEqual([]);
    expect(dirs(), 'nothing walked').toEqual([]);
  });

  it('A on Continue arms the confirm step and sends nothing: Yes and No show, Retry and Continue go, No is focused [rb-140.2]', async () => {
    // WRONG IMPL KILLED: an A that confirms at once (a guest session minted by one press), and one
    // that arms without moving focus to No.
    await openTerminal();
    gateTap(PADI.Down);
    hold(PADI.A);
    gateTick();
    expect(overlayShown(NO), 'No is shown').toBe(true);
    expect(overlayShown(YES), 'Yes is shown').toBe(true);
    expect(overlayShown(RETRY), 'Retry is gone').toBe(false);
    expect(overlayShown(CONTINUE), 'Continue is gone').toBe(false);
    expect(activeId(), 'No is focused').toBe(NO);
    expect([H.reconnects, H.continues], 'the first step sent nothing').toEqual([0, 0]);
  });

  it('A on Yes, reached by Up from No, continues anonymously exactly once however long it is held, and the held A then presses nothing on the first step [rb-140.2]', async () => {
    // WRONG IMPL KILLED: an A that clicks the default No instead of the focused Yes, a confirm that
    // fires on every held frame, and a held A that goes on to press Retry or Continue once the
    // confirm step is spent.
    await openTerminal();
    armByPad();
    gateTap(PADI.Up);
    expect(activeId(), 'precondition: Up moved to Yes').toBe(YES);
    hold(PADI.A);
    gateTick(5);
    expect(H.continues, 'one confirmed continue').toBe(1);
    expect(H.reconnects, 'the held A pressed no Retry').toBe(0);
    expect(overlayShown(NO), 'the confirm step is spent').toBe(false);
    expect(overlayShown(CONTINUE), 'the first step is back and not re-armed').toBe(true);
  });

  it('A on No disarms the confirm step and sends nothing: Retry and Continue are back and Continue is focused [rb-140.2]', async () => {
    // WRONG IMPL KILLED: an A on No that confirms, and one that leaves the confirm step armed.
    await openTerminal();
    armByPad();
    hold(PADI.A);
    gateTick();
    expect(overlayShown(NO), 'the confirm step is gone').toBe(false);
    expect(overlayShown(RETRY), 'Retry is back').toBe(true);
    expect(overlayShown(CONTINUE), 'Continue is back').toBe(true);
    expect(activeId(), 'Continue is focused').toBe(CONTINUE);
    expect([H.reconnects, H.continues], 'No sent nothing').toEqual([0, 0]);
  });

  it.each([
    { armed: false },
    { armed: true },
  ])('A with no terminal button focused does nothing at all, then a move seats the default and A acts (armed: $armed) [rb-140.2]', async ({
    armed,
  }) => {
    // WRONG IMPL KILLED: an A that seats the default and clicks it (a stray A reconnects or arms),
    // and one that seats it without clicking (focus appears from nowhere).
    await openTerminal();
    if (armed) armByPad();
    barePage();
    hold(PADI.A);
    gateTick(3);
    lift(PADI.A);
    gateTick();
    expect([H.reconnects, H.continues], 'nothing was pressed').toEqual([0, 0]);
    expect(overlayShown(NO), 'the confirm step is as it was').toBe(armed);
    expect(document.activeElement, 'and focus was not seated').toBe(document.body);

    gateTap(PADI.Down);
    expect(activeId(), 'control: Down seats the default').toBe(armed ? NO : RETRY);
    hold(PADI.A);
    gateTick();
    if (armed) expect(overlayShown(NO), 'control: A on No disarmed').toBe(false);
    else expect(H.reconnects, 'control: A on Retry reconnected').toBe(1);
  });

  it.each([
    { when: 'pressed as it opens', beforeOpen: false },
    { when: 'held since before it opened', beforeOpen: true },
  ])('an A $when presses nothing until it is released and pressed again [rb-140.3]', async ({
    beforeOpen,
  }) => {
    // WRONG IMPL KILLED: a terminal whose first frame reads a fresh A as a press (a Retry the player
    // never chose, from the press that was meant for the world).
    await terminalBoot();
    if (beforeOpen) {
      hold(PADI.A);
      gateTick();
    }
    raiseTerminal();
    if (!beforeOpen) hold(PADI.A);
    gateTick(4);
    expect(H.reconnects, 'the A held through the open pressed nothing').toBe(0);
    lift(PADI.A);
    gateTick();
    hold(PADI.A);
    gateTick();
    expect(H.reconnects, 'control: the pressed again A acts').toBe(1);
  });

  it('the A that arms, held for several frames, does not press No; a fresh A does [rb-140.3]', async () => {
    // WRONG IMPL KILLED: an arming A that carries on into the confirm step it just opened and
    // presses No (the confirm step flashes and is gone).
    await openTerminal();
    gateTap(PADI.Down);
    hold(PADI.A);
    gateTick(5);
    expect(overlayShown(NO), 'the confirm step is still up').toBe(true);
    expect(activeId(), 'No is still focused').toBe(NO);
    lift(PADI.A);
    gateTick();
    hold(PADI.A);
    gateTick();
    expect(overlayShown(NO), 'control: a fresh A presses No').toBe(false);
  });

  it('two pad buttons bound to A pressed in one poll act once: the second does not press No on the confirm step the first opened [rb-140.3]', async () => {
    // WRONG IMPL KILLED: a poll loop that keeps routing the edges after one changed what the
    // terminal shows (the second A clicks the freshly focused No, which disarms it again).
    await openTerminal();
    const second = makeFakePad();
    second.index = 1;
    setPadApi(() => [pad, second, null, null]);
    gateTick();
    gateTap(PADI.Down);
    expect(activeId(), 'precondition: Continue is focused').toBe(CONTINUE);
    hold(PADI.A);
    second.buttons[PADI.A].pressed = true;
    gateTick();
    expect(overlayShown(NO), 'the confirm step is up').toBe(true);
    expect(activeId(), 'No is focused and was not pressed').toBe(NO);
    gateTick(2);
    expect(overlayShown(NO), 'and it stays up while both are held').toBe(true);
  });

  it('an A held through the disarm that pressing No made does not arm the confirm step again [rb-140.3]', async () => {
    // WRONG IMPL KILLED: a disarm that does not let go of the A still held (it presses the Continue
    // the disarm just focused, and the confirm step comes back).
    await openTerminal();
    armByPad();
    hold(PADI.A);
    gateTick(5);
    expect(overlayShown(NO), 'the confirm step is gone and stays gone').toBe(false);
    expect(activeId(), 'Continue is focused').toBe(CONTINUE);
    lift(PADI.A);
    gateTick();
    hold(PADI.A);
    gateTick();
    expect(overlayShown(NO), 'control: a fresh A on Continue arms again').toBe(true);
  });

  it.each([
    { button: 'A', index: PADI.A, moves: false },
    { button: 'Up', index: PADI.Up, moves: true },
  ])('a $button pressed between frames while a mouse click arms the confirm step acts on nothing there until pressed again [rb-140.3]', async ({
    index,
    moves,
  }) => {
    // WRONG IMPL KILLED: a poll that routes the press it finds in the first armed frame (an A
    // presses No, or an Up moves to Yes, in a confirm step the player never saw).
    await openTerminal();
    hold(index);
    rootOf(CONTINUE).click();
    expect(overlayShown(NO), 'precondition: the click armed it').toBe(true);
    expect(activeId(), 'precondition: No is focused').toBe(NO);
    gateTick(3);
    expect(overlayShown(NO), 'the confirm step is still up').toBe(true);
    expect(activeId(), 'and focus is still on No').toBe(NO);
    lift(index);
    gateTick();
    hold(index);
    gateTick();
    if (moves) expect(activeId(), 'control: a fresh Up moves to Yes').toBe(YES);
    else expect(overlayShown(NO), 'control: a fresh A presses No').toBe(false);
  });

  it.each([
    { when: 'pressed as it closes', beforeClose: false },
    { when: 'held since before it closed', beforeClose: true },
  ])('a D-pad Up $when sends nothing to the world until it is released and pressed again [rb-140.3]', async ({
    beforeClose,
  }) => {
    // WRONG IMPL KILLED: a lift that latches nothing, or that lets the first frame route the press
    // (the character walks off on the press that was meant for the terminal).
    await terminalBoot();
    raiseTerminal();
    gateTick();
    if (beforeClose) {
      hold(PADI.Up);
      gateTick(2);
    }
    liftTerminal();
    if (!beforeClose) hold(PADI.Up);
    gateTick(4);
    expect(dirs(), 'nothing reached the world').toEqual([]);
    lift(PADI.Up);
    gateTick();
    expect(dirs(), 'and nor did its release').toEqual([]);
    hold(PADI.Up);
    gateTick();
    expect(dirs(), 'control: a fresh press walks').toEqual(['Face:North']);
  });

  it('a W key pressed after the terminal lifts and before the first ungated frame stays held and keeps walking [rb-140.3]', async () => {
    // Regression guard (green before the change): only the pad is latched at the lift. WRONG IMPL
    // KILLED: a lift that lets go of the keys as well (the walk dies on the frame after the lift).
    await terminalBoot();
    raiseTerminal();
    gateTick();
    liftTerminal();
    const down = gateAt + 1;
    fire('keydown', 'KeyW', down);
    expect(dirs(), 'the press sent its Face').toEqual(['Face:North']);
    frame(down + 1);
    ackAllNorth(down + 10, 6, 'North');
    // The press's slot lasts 200 ms: the frame on its end sends the continuation Step.
    frame(down + 200);
    expect(dirs(), 'the key is still held: the walk continues').toEqual(['Face:North', 'North']);
    gateAt = down + 200;
    fire('keyup', 'KeyW', gateAt + 5);
  });

  it.each([
    { phase: 'first step', armed: false },
    { phase: 'confirm step', armed: true },
  ])('B, Start, Select, X, Y, LB, RB, LT, RT, Left and Right and a stick pushed sideways do nothing on the $phase: no focus moved, no press, no frame, no accelerator, no walk; Down or Up still works [rb-140.4]', async ({
    armed,
  }) => {
    // WRONG IMPL KILLED: B answering No or Start closing the terminal, a pad press that reaches
    // the game's frames or the accelerators (LT and RT open Monsters and the Bag), Left and Right
    // walking the list, and a press of an ignored button that makes the keycaps the pad's.
    await openTerminal();
    if (armed) armByPad();
    const ns = await import('./shell/inputState');
    const focused = activeId();
    const source = ns.lastSource;
    for (const { index } of IGNORED) {
      hold(index);
      gateTick(2);
      lift(index);
      gateTick();
    }
    for (const x of [-0.9, 0.9]) {
      pad.axes[0] = x;
      gateTick(2);
      pad.axes[0] = 0;
      gateTick();
    }
    expect(activeId(), 'focus did not move').toBe(focused);
    expect(stack(), 'no frame opened or closed').toEqual(PAD_WORLD);
    expect(boxShown(), 'no accelerator opened Monsters').toBe(false);
    expect(dirs(), 'nothing walked').toEqual([]);
    expect(H.calls, 'no reducer was called').toEqual([]);
    expect([H.reconnects, H.continues], 'nothing was pressed').toEqual([0, 0]);
    expect(overlayShown(NO), 'the confirm step is as it was').toBe(armed);
    expect(overlayShown('session-overlay'), 'the terminal is still up').toBe(true);
    expect(ns.lastSource, 'the keycaps did not follow an ignored button').toBe(source);

    gateTap(armed ? PADI.Up : PADI.Down);
    expect(activeId(), 'control: the D-pad still moves').toBe(armed ? YES : CONTINUE);
  });

  it.each([
    { button: 'Up', index: PADI.Up },
    { button: 'Down', index: PADI.Down },
    { button: 'A', index: PADI.A },
  ])('a pad $button pressed inside the game screen makes the keycaps the pad`s; the ignored buttons do not [rb-140.4]', async ({
    index,
  }) => {
    // WRONG IMPL KILLED: a terminal press that never notes the pad (the keycaps behind it keep
    // showing keys), and an ignored button that does.
    await openTerminal();
    const ns = await import('./shell/inputState');
    expect(ns.lastSource, 'precondition: the keycaps are the keyboard`s').toBe('keys');
    gateTap(PADI.B);
    gateTap(PADI.Start);
    expect(ns.lastSource, 'B and Start note nothing').toBe('keys');
    hold(index);
    gateTick();
    expect(ns.lastSource, 'the press made the keycaps the pad`s').toBe('pad');
  });

  it('with focus on a field outside the game screen a pad Down, Up and A act on nothing and note nothing; back inside they act [rb-140.4]', async () => {
    // WRONG IMPL KILLED: a terminal poll that skips the focus guard (a pad press moves focus out of
    // a text field the player is typing in), and an outside press that is kept and acts later.
    await openTerminal();
    const ns = await import('./shell/inputState');
    const outside = document.createElement('input');
    outside.id = 'rb140-outside-field';
    document.body.appendChild(outside);
    outside.focus();
    expect(document.activeElement, 'precondition: the field has focus').toBe(outside);
    expect(gameScreen().contains(outside), 'precondition: it is outside the game screen').toBe(
      false,
    );
    gateTap(PADI.Down);
    gateTap(PADI.Up);
    gateTap(PADI.A);
    expect(document.activeElement, 'focus stayed on the field').toBe(outside);
    expect([H.reconnects, H.continues], 'nothing was pressed').toEqual([0, 0]);
    expect(overlayShown(NO), 'nothing armed').toBe(false);
    expect(ns.lastSource, 'the keycaps did not follow').toBe('keys');

    rootOf(RETRY).focus();
    gateTap(PADI.Down);
    expect(activeId(), 'control: back inside, Down moves').toBe(CONTINUE);
    gateTap(PADI.A);
    expect(overlayShown(NO), 'control: and A arms').toBe(true);
  });

  it('a pad press made while focus is outside the game screen is dropped, not deferred: refocusing inside with it still held acts on nothing until it is pressed again [rb-140.4]', async () => {
    // WRONG IMPL KILLED: a terminal poll that returns on outside focus before reading the pad, so
    // the held button looks freshly pressed once focus is back inside and acts then.
    await openTerminal();
    const outside = document.createElement('input');
    outside.id = 'rb140-outside-held';
    document.body.appendChild(outside);
    outside.focus();
    expect(gameScreen().contains(outside), 'precondition: it is outside the game screen').toBe(
      false,
    );

    hold(PADI.Down);
    gateTick();
    rootOf(RETRY).focus();
    gateTick(3);
    expect(activeId(), 'Down held across the refocus does not move').toBe(RETRY);
    lift(PADI.Down);
    gateTick();
    hold(PADI.Down);
    gateTick();
    expect(activeId(), 'control: lifted and pressed again, Down moves').toBe(CONTINUE);
    lift(PADI.Down);
    gateTick();

    rootOf(RETRY).focus();
    outside.focus();
    hold(PADI.A);
    gateTick();
    rootOf(RETRY).focus();
    gateTick(3);
    expect(H.reconnects, 'A held across the refocus does not press Retry').toBe(0);
    lift(PADI.A);
    gateTick();
    hold(PADI.A);
    gateTick();
    expect(H.reconnects, 'control: lifted and pressed again, A presses Retry').toBe(1);
  });

  it('the terminal paints the hint that says the D-pad also moves and the A button also chooses [rb-140.5]', async () => {
    // WRONG IMPL KILLED: a hint that tells a pad-only player about Tab and Enter alone.
    await openTerminal();
    const hint = rootOf('session-hint');
    expect(hint.style.display, 'the hint is on screen').not.toBe('none');
    expect(hint.textContent, 'the hint reads').toBe(HINT_EN);
  });

  it('a Tab, Enter or Space keydown on a focused terminal button is left to the browser: not default-prevented [rb-140.5]', async () => {
    // Regression guard (green before the change): the keyboard keeps working as it does today.
    // WRONG IMPL KILLED: a gate that swallows the keys a focused native button owns.
    await openTerminal();
    expect(activeId(), 'precondition: Retry is focused').toBe(RETRY);
    for (const code of ['Tab', 'Enter', 'Space']) {
      gateAt += 10;
      const event = fire('keydown', code, gateAt, { target: rootOf(RETRY) });
      expect(event.defaultPrevented, `${code} on the focused Retry is the browser's`).toBe(false);
      fire('keyup', code, gateAt + 1, { target: rootOf(RETRY) });
    }
  });

  // --- an absent, empty or throwing Gamepad API -------------------------------------------------

  /** With whatever API the case installed: frames run and re-arm, W walks, the Start chip click
   *  opens the menu; then a working pad installed in its place is read by the next poll. */
  function playsOnKeysAndPointer(): void {
    server(1000, { x: 2, y: 7, ack: 0, facing: 'North' });
    frame(1000);
    frame(1010);
    fire('keydown', 'KeyW', 1020);
    expect(dirs(), 'W sends its Face').toEqual(['Face:North']);
    ackAllNorth(1050, 7, 'North');
    // The press's slot runs 1020 to 1220 and the Step's 1220 to 1420: the frame on the first end
    // sends the Step, and a W still held would send another on the second.
    frame(1180);
    frame(1220);
    expect(dirs(), 'and walks').toEqual(['Face:North', 'North']);
    fire('keyup', 'KeyW', 1230);
    ackAllNorth(1231, 7, 'North');
    frame(1300);
    frame(1420);
    expect(dirs(), 'and stops at its keyup').toEqual(['Face:North', 'North']);

    const startChip = document.querySelector('#hint-bar [data-button="Start"]');
    if (startChip === null) throw new Error('the Start chip is not in the shell');
    clock.t = 1450;
    startChip.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    expect(stack(), 'a pointer press acts: the Start chip opened the menu').toEqual(PAD_MENU);
    tapKey('Escape', 1500);
    expect(stack(), 'precondition: Start closed it').toEqual(PAD_WORLD);
    frame(1550);

    usePad();
    hold(PADI.Up);
    frame(1600);
    expect(dirs(), 'a pad that appears later is read: its press sends a Face').toEqual([
      'Face:North',
      'North',
      'Face:North',
    ]);
    lift(PADI.Up);
    frame(1610);
  }

  it('with navigator.getGamepads absent the frames run, the keyboard walks and a pointer press acts; a pad installed later is read [gp-2.6]', async () => {
    // WRONG IMPL KILLED: a frame that throws on the missing API, and `navigator.getGamepads`
    // captured once (the absent API would stick).
    await bootReady();
    expect('getGamepads' in navigator, 'precondition: no Gamepad API').toBe(false);
    playsOnKeysAndPointer();
  });

  it.each([
    { answer: 'an empty list', pads: (): unknown[] => [] },
    { answer: 'four empty slots', pads: (): unknown[] => [null, null, null, null] },
  ])('with navigator.getGamepads answering $answer the frames run, the keyboard walks and a pointer press acts; a pad answered later is read [gp-2.6]', async ({
    pads,
  }) => {
    // WRONG IMPL KILLED: a null slot read as a pad (a TypeError every frame), and an API read once.
    await bootReady();
    setPadApi(pads);
    playsOnKeysAndPointer();
  });

  it('with navigator.getGamepads throwing on every call the keyboard walks a Step at each of five slot ends, and the error ring holds exactly one gamepad record [gp-2.6]', async () => {
    // WRONG IMPL KILLED: a pad that never reads the API (no record), a fault reported once per frame
    // (six records), one reported through the frame's own catch (a `frame: ` record) or never
    // installed in the ring (console only), and a throw that stops the frame before the
    // continuation (the keyboard walk would stall).
    await bootReady();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { errorRing } = await import('./shell/feedback');
    let reads = 0;
    setPadApi(() => {
      reads += 1;
      throw new Error('gp2-pad-boom');
    });
    server(1000, { x: 2, y: 7, ack: 0, facing: 'North' });
    fire('keydown', 'KeyW', 1000);
    ackAllNorth(1050, 7, 'North');
    // The press's slot ends at 1200 and each Step's 200 ms after the one before. The first frame
    // draws the avatar; each of the five after it runs on a slot end, every earlier call acked
    // and answered.
    frame(1160);
    for (let i = 1; i <= 5; i += 1) {
      await answerSends();
      frame(1000 + i * 200);
      ackAllNorth(1010 + i * 200, 7, 'North');
    }
    expect(dirs(), 'the keyboard took one Step on each of the five slot-end frames').toEqual([
      'Face:North',
      'North',
      'North',
      'North',
      'North',
      'North',
    ]);
    expect(reads, 'every frame read the pad').toBeGreaterThanOrEqual(5);
    const faults = errorRing.snapshot().filter((r) => r.message.includes('gp2-pad-boom'));
    expect(
      faults.map((r) => r.source),
      'exactly one record carries the fault',
    ).toEqual(['uncaught']);
    expect(faults[0]?.message.startsWith('gamepad: '), 'tagged as the gamepad`s').toBe(true);
    fire('keyup', 'KeyW', 2050);
  });

  it('a throwing navigator.getGamepads, then a working pad whose press acts, then a throwing one again leaves exactly one gamepad record [gp-2.6]', async () => {
    // WRONG IMPL KILLED: a fault latch reset by a successful read (a second record).
    await bootReady();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { errorRing } = await import('./shell/feedback');
    const records = (): number =>
      errorRing.snapshot().filter((r) => r.message.includes('gp2-pad-boom')).length;
    const boom = (): never => {
      throw new Error('gp2-pad-boom');
    };
    setPadApi(boom);
    server(1000, { x: 2, y: 7, ack: 0, facing: 'North' });
    for (const t of [1000, 1010, 1020]) frame(t);
    expect(records(), 'the first fault is recorded once').toBe(1);
    usePad();
    hold(PADI.Up);
    frame(1100);
    expect(dirs(), 'recovered: a pad press acts').toEqual(['Face:North']);
    lift(PADI.Up);
    frame(1110);
    setPadApi(boom);
    for (const t of [1200, 1210, 1220]) frame(t);
    expect(records(), 'the second run of faults adds no record').toBe(1);
  });

  // --- focus --------------------------------------------------------------------------------------

  it('with focus on a button outside the game screen a pad Up, A, Start, LT and RT act on nothing; with focus on <body> they act [gp-2.7]', async () => {
    // WRONG IMPL KILLED: pad presses without the keydown's focus guard (downs or accelerators that
    // act while focus is outside), and <body> read as outside (the pad would be dead at rest).
    await bootReady();
    usePad();
    useRule(everyNpc);
    seedWorld(1000);
    frame(1005);
    const outside = document.createElement('button');
    outside.textContent = 'outside';
    document.body.appendChild(outside);
    outside.focus();
    expect(document.activeElement, 'precondition: the button has focus').toBe(outside);
    expect(gameScreen().contains(outside), 'precondition: it is outside the game screen').toBe(
      false,
    );
    padTap(PADI.Up, 1100);
    expect(dirs(), 'outside: the D-pad sends nothing').toEqual([]);
    padTap(PADI.A, 1200);
    expect(talkCalls(), 'outside: A talks to nobody').toBe(0);
    padTap(PADI.Start, 1300);
    expect(stack(), 'outside: Start opens nothing').toEqual(PAD_WORLD);
    padTap(PADI.LT, 1400);
    expect(stack(), 'outside: LT opens nothing').toEqual(PAD_WORLD);
    padTap(PADI.RT, 1500);
    expect(stack(), 'outside: RT opens nothing').toEqual(PAD_WORLD);
    expect(H.calls, 'no reducer was called').toEqual([]);

    outside.blur();
    document.body.focus();
    expect([document.body, null], 'precondition: focus is at rest').toContain(
      document.activeElement,
    );
    padTap(PADI.Up, 1600);
    expect(dirs(), 'on <body>: the D-pad sends its Face').toEqual(['Face:North']);
    padTap(PADI.A, 1700);
    expect(talkCalls(), 'on <body>: A talks').toBe(1);
    padTap(PADI.LT, 1800);
    expect(stack(), 'on <body>: LT opens Monsters').toEqual(PAD_BOX);
  });

  it('a pad walk started inside the game screen stops when the pad releases with focus moved outside [gp-2.7]', async () => {
    // WRONG IMPL KILLED: release edges dropped with the presses while focus is outside (the walk
    // would never stop).
    await bootReady();
    usePad();
    server(1000, { x: 2, y: 7, ack: 0, facing: 'North' });
    hold(PADI.Up);
    frame(1000);
    ackAllNorth(1050, 7, 'North');
    frame(1200);
    expect(dirs(), 'precondition: the pad walks').toEqual(['Face:North', 'North']);
    const outside = document.createElement('button');
    document.body.appendChild(outside);
    outside.focus();
    expect(document.activeElement, 'precondition: focus moved outside').toBe(outside);
    lift(PADI.Up);
    frame(1210);
    // The Step's slot ends at 1400, with one Step unanswered: an Up still held (its release
    // dropped) would send on the frames below; a released one sends nothing.
    ackAllNorth(1220, 7, 'North');
    frame(1400);
    frame(1600);
    expect(dirs(), 'the release routed: the walk stopped').toEqual(['Face:North', 'North']);
  });

  it.each([
    {
      holder: 'D-pad Up',
      push: (p: FakePad): void => {
        p.buttons[12].pressed = true;
      },
      letGo: (p: FakePad): void => {
        p.buttons[12].pressed = false;
      },
    },
    {
      holder: 'stick pushed Up',
      push: (p: FakePad): void => {
        p.axes[1] = -0.9;
      },
      letGo: (p: FakePad): void => {
        p.axes[1] = 0;
      },
    },
  ])('a $holder pressed while focus is outside the game screen owes no release: let go after focus returns, it does not end a W walk [gp-2.7]', async ({
    push,
    letGo,
  }) => {
    // WRONG IMPL KILLED: a dropped press that leaves the pad source owing its release (the release
    // then routes an up the router never counted for the pad, taking W's hold to zero, and W's
    // continuation Step never comes).
    await bootReady();
    usePad();
    server(1000, { x: 2, y: 7, ack: 0, facing: 'North' });
    const outside = document.createElement('button');
    document.body.appendChild(outside);
    outside.focus();
    expect(document.activeElement, 'precondition: focus is outside').toBe(outside);
    push(pad);
    frame(1000);
    expect(dirs(), 'outside: the press sends nothing').toEqual([]);

    outside.blur();
    document.body.focus();
    expect([document.body, null], 'precondition: focus is back at rest').toContain(
      document.activeElement,
    );
    fire('keydown', 'KeyW', 1050);
    expect(dirs(), 'precondition: W sends its Face').toEqual(['Face:North']);
    ackAllNorth(1060, 7, 'North');
    letGo(pad);
    frame(1100);
    expect(dirs(), 'the release of the ignored press sends nothing').toEqual(['Face:North']);
    // The W press's slot runs 1050 to 1250 and the Step's 1250 to 1450.
    frame(1250);
    expect(dirs(), 'W is still held: its continuation Step comes').toEqual(['Face:North', 'North']);
    fire('keyup', 'KeyW', 1260);
    ackAllNorth(1265, 7, 'North');
    frame(1300);
    frame(1500);
    expect(dirs(), 'the keyup ends the walk').toEqual(['Face:North', 'North']);
  });

  it('with a text field focused inside the game screen a pad Up and Start are still button presses [gp-2.7]', async () => {
    // WRONG IMPL KILLED: the keydown's typing and ownership branch applied to the pad (a focused
    // field would leave the pad dead). A is the one exception: the next case.
    await bootReady();
    usePad();
    seedWorld(1000);
    frame(1005);
    const field = document.createElement('input');
    field.type = 'text';
    gameScreen().appendChild(field);
    field.focus();
    expect(document.activeElement, 'precondition: the field has focus').toBe(field);
    padTap(PADI.Up, 1100);
    expect(dirs(), 'the D-pad sends its Face').toEqual(['Face:North']);
    expect(
      document.activeElement,
      'the visible field keeps focus: the heal moves only focus stranded in a hidden subtree',
    ).toBe(field);
    padTap(PADI.Start, 1200);
    expect(stack(), 'Start opens the menu').toEqual(PAD_MENU);
  });

  it('with a text field focused inside the game screen a pad A talks to nobody, the field keeps the focus and the page`s own keyboard opens, which B closes; with a checkbox focused there A talks [sws-10.1]', async () => {
    // A on an editable text field is the keyboard's; the checkbox proves the field is the cause.
    await bootReady();
    usePad();
    useRule(everyNpc);
    seedWorld(1000);
    frame(1005);
    const field = document.createElement('input');
    field.type = 'text';
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    gameScreen().append(field, checkbox);
    field.focus();
    expect(document.activeElement, 'precondition: the field has focus').toBe(field);
    padTap(PADI.A, 1100);
    expect(talkCalls(), 'on the text field: A talks to nobody').toBe(0);
    expect(document.activeElement, 'and the field keeps the focus').toBe(field);
    expect(document.querySelector('.mr-keys'), 'the keyboard is up').not.toBeNull();

    padTap(PADI.B, 1150);
    expect(document.querySelector('.mr-keys'), 'B closed it').toBeNull();
    checkbox.focus();
    expect(document.activeElement, 'precondition: the checkbox has focus').toBe(checkbox);
    padTap(PADI.A, 1200);
    expect(talkCalls(), 'control: on the checkbox A talks').toBe(1);
    expect(document.querySelector('.mr-keys'), 'and opens no keyboard').toBeNull();
  });

  it('while the page`s own keyboard is open the hint bar shows no chip; once closed it shows them again [sws-10.3]', async () => {
    const chips = (): Array<string | null> =>
      [...document.querySelectorAll('#hint-bar [data-button]')].map((el) =>
        el.getAttribute('data-button'),
      );
    await bootReady();
    usePad();
    seedWorld(1000);
    frame(1005);
    const field = document.createElement('input');
    field.type = 'text';
    gameScreen().appendChild(field);
    field.focus();
    // B does nothing at the world; the chips are the pad's from here on.
    padTap(PADI.B, 1050);
    const before = chips();
    expect(before, 'precondition: the world shows its chips').toContain('Start');
    padTap(PADI.A, 1100);
    expect(document.querySelector('.mr-keys'), 'precondition: the keyboard is up').not.toBeNull();
    expect(chips()).toEqual([]);
    padTap(PADI.B, 1200);
    expect(document.querySelector('.mr-keys'), 'precondition: the keyboard is closed').toBeNull();
    expect(chips()).toEqual(before);
  });

  it('a pad press with focus stranded in a hidden subtree moves focus to the world canvas, and a pad press or accelerator clears the pointer`s hover mark [gp-2.7]', async () => {
    // WRONG IMPL KILLED: a pad path without the keydown's focus heal (focus stays on a node the
    // player cannot see), and one that leaves the hover mark up (the pointer's highlight and the pad
    // cursor would disagree), for a D-pad press and for an accelerator.
    await bootReady();
    usePad();
    server(1000, { x: 2, y: 6, ack: 0 });
    const hidden = document.createElement('div');
    hidden.style.display = 'none';
    const stale = document.createElement('button');
    hidden.appendChild(stale);
    gameScreen().appendChild(hidden);
    stale.focus();
    expect(document.activeElement, 'precondition: focus is stranded in the hidden subtree').toBe(
      stale,
    );
    const canvas = worldCanvas();
    expect(canvas, 'precondition: the renderer stub mounted a canvas').not.toBeNull();
    gameScreen().classList.add('mr-pointer-hover');
    frame(1010);
    frame(1020);
    expect(document.activeElement, 'control: frames without a press heal nothing').toBe(stale);
    expect(hoverMarked(), 'control: frames without a press keep the hover mark').toBe(true);

    hold(PADI.Up);
    frame(1100);
    expect(document.activeElement, 'the pad press healed focus to the world canvas').toBe(canvas);
    expect(hoverMarked(), 'and cleared the hover mark').toBe(false);
    expect(dirs(), 'and routed').toEqual(['Face:North']);
    lift(PADI.Up);
    frame(1110);

    gameScreen().classList.add('mr-pointer-hover');
    frame(1120);
    expect(hoverMarked(), 'control: the mark is back').toBe(true);
    hold(PADI.LT);
    frame(1200);
    expect(hoverMarked(), 'an accelerator press clears it too').toBe(false);
    expect(stack(), 'and LT opened Monsters').toEqual(PAD_BOX);
  });

  it('while Options > Controls waits for a key a pad Start and LT change nothing (the capture waits, the stack stays, no toast or hint); once a key ends the capture a pad B backs out [gp-2.7]', async () => {
    // WRONG IMPL KILLED: pad presses routed while a slot capture waits (Start or LT would close
    // Controls). A pad B ends the capture instead: see main.remap.test.ts.
    await bootReady();
    usePad();
    server(1000, { x: 2, y: 6, ack: 0 });
    const capturing = (): boolean => {
      const el = document.getElementById('controls-capture');
      if (el === null) return false;
      for (let n: Element | null = el; n instanceof HTMLElement; n = n.parentElement) {
        if (n.style.display === 'none' || n.hidden) return false;
      }
      return true;
    };
    const controlsCursor = (): string | null =>
      document
        .querySelector('#controls-rows [aria-selected="true"]')
        ?.getAttribute('data-nav-key') ?? null;
    const controlsHint = (): string =>
      document.getElementById('controls-feedback')?.textContent ?? '';
    let kt = 1100;
    const key = (code: string): void => {
      tapKey(code, kt);
      kt += 10;
    };
    key('Escape');
    expect(stack(), 'precondition: Start opened the menu').toEqual(PAD_MENU);
    for (let i = 0; i < 8 && menuCursor() !== 'controls'; i += 1) key('ArrowDown');
    expect(menuCursor(), 'precondition: the cursor is on Controls').toBe('controls');
    key('Enter');
    expect(stack(), 'precondition: Controls opened above the menu').toEqual(PAD_CONTROLS);
    if (controlsCursor() === 'reset') key('ArrowUp');
    expect(controlsCursor() ?? '', 'precondition: the Controls cursor is on a slot').toMatch(
      /_[01]$/,
    );
    key('Enter');
    expect(capturing(), 'precondition: A on the slot started a capture').toBe(true);
    const toastBefore = uif4Toast();
    const hintBefore = controlsHint();

    let t = 2000;
    for (const [label, i] of [
      ['Start', PADI.Start],
      ['LT', PADI.LT],
    ] as const) {
      padTap(i, t);
      t += 100;
      expect(capturing(), `${label}: the capture still waits`).toBe(true);
      expect(stack(), `${label}: the stack is unchanged`).toEqual(PAD_CONTROLS);
      expect(uif4Toast(), `${label}: no toast`).toBe(toastBefore);
      expect(controlsHint(), `${label}: no hint`).toBe(hintBefore);
    }

    kt = t;
    key('KeyK');
    expect(capturing(), 'precondition: K ended the capture').toBe(false);
    padTap(PADI.B, kt + 100);
    expect(stack(), 'control: with no capture waiting a pad B backs out of Controls').toEqual(
      PAD_MENU,
    );
  });
});
