// @vitest-environment happy-dom
/**
 * main.dispatch.test.ts: every view callback main.ts hands a view constructor reaches the right
 * reducer with exactly the arguments the view passed (ctl-6b, CTL6B.1: one exhaustive `dispatch`).
 *
 * main.controls.test.ts proves a handful of arms through real clicks. This file proves ALL of them,
 * by capturing the handler object each view constructor receives: the ten views that own a
 * callback (box, battle, evolution, shop, trade, pvp, claim, privacy, rename and trade-propose;
 * qf-9: the raising view is built from its mount alone, with no callbacks, so it is replaced too
 * but owns no row) are replaced by a recording stand-in class, then each handler is invoked with
 * DISTINCT, non-zero, non-empty values per field and the stubbed connection must record exactly one
 * reducer call: its name and its argument object, verbatim. Two arms that were swapped, a field
 * forced to 0 or empty, a dropped argument, a party list that reads the wrong monsters, a promise
 * that is not handed back to the view's in-flight lock, and a feedback line routed to the wrong
 * overlay each change that record. The same table drives the battle case (ctl-6c, CTL6C.3): at a
 * battle base every callback but the battle's own actions is refused with its reason.
 *
 * ctl-7c and ctl-7d add cases that swap ONE frame's screen adapter for a stand-in and drive it
 * through the real router, stack and dispatch. ctl-7d (the screen-context seam) covers what such
 * an adapter can now read and send: the bound shop and heal-location ids and the reduced-motion
 * preference on `ScreenContext` (CTL7D.1, CTL7D.2); a `buy` / `sell` quantity that reaches its
 * reducer verbatim, or is refused before any send (CTL7D.3); the success line naming the
 * quantity, the item and the gold, read from the store when the command is sent (CTL7D.4); the
 * `pickShop` command, which the greet-then-shop click now shares and a battle base refuses
 * (CTL7D.5); and a store batch reaching an open frame's `observe` (CTL7D.6). Two older cases
 * changed with it (named intentional changes): the shop's success line is now the parameterized
 * count line for what that fixture sends, and the battle case's refuse list names `pickShop`.
 *
 * ctl-8s (the Social seam, CTL8S.1-3) adds the last describe block: a stand-in that opts in to
 * cross-open memory, the requested Social tab on `ScreenContext`, the ONE Social frame that U, P, L,
 * the three menu leaves and the challenge auto-show open over the trade, pvp and leaderboard roots,
 * the composite view its adapter is lent, and a pvp panel that a batch no longer hides under the
 * menu. Named intentional changes: CTL7C-2-BOOT-VIEWS (trade, pvp and leaderboard are no longer
 * frames of their own: the `social` frame lends the composite), and the stub view class (its
 * `refresh` now shows and hides the PvP stand-in by `forceVisible`, as the real PvpView does, and
 * every stub records `hostChrome`). Round 2 adds the legacy U / P / L keys after the adapter switched
 * the shown panel (CTL8S-3-BOOT-HOTKEY-AFTER-SWITCH) and an outgoing-only challenge to the
 * auto-show case.
 *
 * bt-17 (named intentional change, BT17.1 / BT17.2): the 1v1 battle view and its seven commands are
 * purged. The `BattleView` stand-in (its `vi.mock`), the seven battle rows of the dispatch table and
 * every assertion that read the stand-in are removed (each named, with its survivor, in
 * memory/projects/monster-realm-bt-17-deletions.md); the battle frame is owned by the deploy panel,
 * the tactical shell and the results panel alone. The bt-17 describe at the end adds the row-less
 * anchor cases (R-bt-15-FALLTHROUGH), the deploy panel's name fallback, its root and the accepter's
 * own party.
 *
 * Only the views are replaced. The booted main.ts, the router, the stack, the claim and privacy
 * models and the stubbed SDK connection are the real ones (main.controls.test.ts's harness, with
 * the connection's frozen flag and a reducer gate made controllable). The real client/index.html
 * shell is mounted first so the views that stay real (dialogue, quest log, menu...) construct.
 */
import { readFileSync } from 'node:fs';
import { dirname as pathDirname, join as pathJoin } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Identity } from 'spacetimedb';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  clock,
  frame,
  mountIndexHtmlShell,
  raf,
  stubRaf,
  telemetryMock,
  wasmPkgIdentityMoveMock,
  worldRendererMock,
} from '../test-util/mainBootHarness';
import type { Connection, ConnectionOptions } from './net/connection';
import type {
  StoreBattle,
  StoreBattleChallenge,
  StoreBattleClock,
  StoreBattleEvent,
  StoreBattleMonster,
  StoreBattleQueue,
  StoreBattleUnit,
  StoreItemRow,
  StoreMonsterPub,
  StoreNpcRow,
  StoreSpeciesRow,
  StoreTacticalBattle,
  StoreTradeSession,
} from './net/store';
// bt-12: the results cap the auto-advance waits for (the presentation constitution's, never a
// literal 3000 here either).
import { CAPS } from './tactics/presentation';
// Read ONLY by the battle case's closing anti-vacuity cross-checks (that its literal refuse list
// covers every kind the policy refuses, and — bt-11 — that its literal safe roster covers every kind
// the policy allows); the expected split itself is the test's own transcription. bt-12: the A-grace
// constant the BT12-4-BOOT-RESULTS case presses around.
import { COMMAND_BATTLE_POLICY, OUTCOME_CONTINUE_GRACE_MS } from './ui/battlePolicy';
// Read ONLY by the ctl-7c view-lending case's closing check that every frame id was driven.
import { OVERLAY_IDS } from './ui/overlayRegistry';
import type { Command, SocialFrameView, SocialPanelId } from './ui/screens/types';
// uif-4: the toast's dwell time (a toast expires at `nowMs >= untilMs`, untilMs = show + TOAST_MS).
import { TOAST_MS } from './ui/toast';

const H = vi.hoisted(() => {
  interface StubView {
    visible: boolean;
    feedback: string[];
    renders: unknown[];
    /** ctl-8s: the `forceVisible` of every `refresh(vm, forceVisible)` (the PvP stand-in's). */
    forced: unknown[];
    /** ctl-8s: every element `hostChrome(el)` was handed. */
    hosted: unknown[];
  }
  const h = {
    identity: 'ab'.repeat(32),
    connectOpts: null as ConnectionOptions | null,
    /** Every enqueueMove the client issued. */
    sends: [] as unknown[],
    /** Every other reducer call, oldest first, with the exact argument object it received. */
    calls: [] as Array<{ name: string; args: unknown }>,
    /** The handler object each recorded view constructor received, keyed by view class name. */
    handlers: {} as Record<string, Record<string, unknown>>,
    /** qf-9: EVERY argument each recorded view constructor received, in order, keyed by view class
     *  name (the raising view is built from its mount alone). */
    ctorArgs: {} as Record<string, unknown[]>,
    /** The recorded view instances, keyed by view class name. */
    views: {} as Record<string, StubView>,
    /** The stubbed connection's link state. */
    frozen: false,
    /** How many times the connection was asked to start a sign-in. */
    signIns: 0,
    /** When set, every non-movement reducer returns it instead of an already-settled promise. */
    gate: null as Promise<void> | null,
    /** The screen-adapter table main.ts's host reads: a mutable copy of the real one, re-made by
     *  the module mock below on every fresh import, so a ctl-7c case can swap one frame's adapter. */
    adapters: {} as Record<string, unknown>,
    /** ctl-10a: what the stubbed wasm `interact_candidates_coded` answers (indices into the
     *  marshalled entity list). Reset to "no candidate" by every boot; a case that opens the heal
     *  frame through A installs a rule naming its healer. */
    interact: ((..._args: unknown[]) => []) as (...args: unknown[]) => unknown,
    /** A recording stand-in for a view class: it keeps its constructor's LAST argument (the handler
     *  object; the box, battle, raising and evolution views take a mount first) and exposes every
     *  method main.ts calls on a view. */
    makeStub: (name: string) =>
      class {
        visible = false;
        feedback: string[] = [];
        renders: unknown[] = [];
        forced: unknown[] = [];
        hosted: unknown[] = [];
        constructor(...args: unknown[]) {
          h.handlers[name] = args[args.length - 1] as Record<string, unknown>;
          h.ctorArgs[name] = args;
          h.views[name] = this as unknown as StubView;
        }
        show(): void {
          this.visible = true;
        }
        hide(): void {
          this.visible = false;
        }
        toggle(): void {
          this.visible = !this.visible;
        }
        render(vm: unknown): void {
          this.renders.push(vm);
        }
        refresh(vm: unknown, forceVisible?: unknown): void {
          this.renders.push(vm);
          // ctl-8s (named intentional change): the PvP stand-in shows and hides on refresh as the
          // real PvpView does (its caller's `forceVisible` decides), so a pvp panel main.ts opens
          // or keeps is visible here, and one a batch would hide is hidden. The other views'
          // refresh carries no such flag (the box passes two view models), so it stays a record.
          if (name === 'PvpView') {
            this.forced.push(forceVisible);
            this.visible = forceVisible === true;
          }
        }
        /** ctl-8s: the Social frame moves its one chrome element into the shown panel. */
        hostChrome(el: unknown): void {
          this.hosted.push(el);
        }
        showFeedback(message: string): void {
          this.feedback.push(message);
        }
        // qf-2 (named intentional change): the Monsters frame's outcome line. shell/input.ts ends it on
        // every routed button (`clearOutcome`) and takes a sink for a sheet command
        // (`feedbackLine`); the stand-in's sink records on `feedback`, as `showFeedback` does, so
        // the existing feedback assertions keep their meaning.
        clearOutcome(): void {}
        // uif-16b: the Profile frame's own surface (ui/profileView.ts): main.ts moves focus between
        // its sections (the privacy door, a failed sign-in, N and C) and wires its Close row as the
        // privacy section's reseat fallback. The stand-in records the section it was asked for.
        focusSection(section: unknown): void {
          this.renders.push({ focusSection: section });
        }
        sectionOf(): undefined {
          return undefined;
        }
        readonly closeRow: HTMLButtonElement = document.createElement('button');
        feedbackLine(): (message: string, kind: string) => boolean {
          // The sink reports whether it painted (true iff it did): the stand-in always paints.
          return (message: string): boolean => {
            this.feedback.push(message);
            return true;
          };
        }
      },
    /** INTENTIONAL CHANGE (uif-4b, UIF4B.1 / UIF4B.5): the shop, trade, pvp, rename and trade-propose
     *  views no longer have a `showFeedback` (their lines are retired; every message goes through the
     *  one seam, to the toast). Their stand-ins drop the method, so a main.ts that still calls it
     *  throws. Was: every stand-in recorded `showFeedback` into `feedback`. */
    withoutShowFeedback: (cls: { prototype: object }) => {
      delete (cls.prototype as { showFeedback?: unknown }).showFeedback;
      return cls;
    },
  };
  return h;
});

vi.mock('./ui/boxView', () => ({ BoxView: H.makeStub('BoxView') }));
vi.mock('./ui/raisingView', () => ({ RaisingView: H.makeStub('RaisingView') }));
vi.mock('./ui/evolutionView', () => ({ EvolutionView: H.makeStub('EvolutionView') }));
vi.mock('./ui/shopView', () => ({ ShopView: H.withoutShowFeedback(H.makeStub('ShopView')) }));
vi.mock('./ui/tradeView', () => ({ TradeView: H.withoutShowFeedback(H.makeStub('TradeView')) }));
vi.mock('./ui/pvpView', () => ({ PvpView: H.withoutShowFeedback(H.makeStub('PvpView')) }));
vi.mock('./ui/claimView', () => ({ ClaimView: H.makeStub('ClaimView') }));
vi.mock('./ui/privacyView', () => ({ PrivacyView: H.makeStub('PrivacyView') }));
vi.mock('./ui/renameView', () => ({
  RenameView: H.withoutShowFeedback(H.makeStub('RenameView')),
}));
// ts-3 (named intentional change, the Strangler): the `./ui/tradeProposeView` stand-in is removed
// with the wizard module. The session editor (`ui/tradeSessionView.ts`) is NOT replaced: the ts-3
// cases below read what it paints into the shell's `#tradepropose-overlay` root.

// ts-3: every toast `show` main.ts steps, by text (a pass-through spy over the real pure step), so a
// case can count how many toasts a batch raised: the live region dedupes a repeated text and the
// toast root is one node, so neither can tell one show from two.
const TS3 = vi.hoisted(() => ({ toastShows: [] as string[] }));
vi.mock('./ui/toast', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./ui/toast')>();
  return {
    ...actual,
    toastStep: (...a: Parameters<typeof actual.toastStep>) => {
      const e = a[1];
      if (e.kind === 'show') TS3.toastShows.push(e.text);
      return actual.toastStep(...a);
    },
  };
});
// uif-16b (named intentional change): main.ts builds ONE ProfileView over the three section views
// (rename, claim, privacy). Over their stand-ins the real frame would read members they lack, so
// it is a recording stand-in too: its constructor's argument is the sections record.
vi.mock('./ui/profileView', () => ({ ProfileView: H.makeStub('ProfileView') }));

// bt-12: what the stubbed `tactics_map` was asked for (every mapId, oldest first). Map 17 is the one
// map the stub gives TWO spawn cells (every other map has the shipped three) and map 19 FOUR.
// The wild deploy slot count is whatever the stubbed
// `tactics_deploy_slots(mapId)` answers (game-core's `deploy_slots`, the count the server enforces),
// never a count read off `tactics_map`. `slotCalls` records every
// mapId it is asked; `slots` is its answer per map (any other map: 3) — map 17 answers 2, map 19
// answers 2 (neither its four spawn cells nor a literal 3), map 23 (three stubbed spawn cells)
// answers 1. A case may change `slots` before its first deploy render and must restore it.
// `tuning` is what the stubbed `tactics_tuning` answers (`autopass_forfeit` 7: the PvP strike
// pips); `nextInit` answers `tactics_next_initiative` and `nextInitCalls` records its
// arguments; `overlayQueries` records every `tactics_overlays` query (its `viewer` is the shell's
// `mySide`).
const T12 = vi.hoisted(() => ({
  mapCalls: [] as number[],
  slotCalls: [] as number[],
  twoSpawnMap: 17,
  fourSpawnMap: 19,
  oneSlotMap: 23,
  slots: { 17: 2, 19: 2, 23: 1 } as Record<number, number>,
  tuning: { surge_start_round: 11, wild_round_cap: 37, autopass_forfeit: 7 },
  nextInitCalls: [] as unknown[][],
  nextInit: ((..._args: unknown[]): unknown => []) as (...args: unknown[]) => unknown,
  overlayQueries: [] as unknown[],
}));

// wasm pkg: every name main.ts imports. The party size (3), the box sentinel (255) and the
// per-side trade cap (37) are distinct so a handler argument or a constant read from the wrong
// export shows.
// bt-12 (named intentional change, plan §5 / REV 2b B1): this file's OWN factory gains the 14
// `tactics_*` exports the rules port binds (`bindTacticsRules` refuses a pkg missing any), so the
// lazily bound port works in the BT12 cases below; `tactics_map` answers 3 `spawn_a` cells (2 on map
// 17, 4 on map 19) and records the map asked for; `tactics_deploy_slots` answers
// `T12.slots`; the others answer minimal shapes nothing in increment A reads.
// The shared test-util harness is not edited.
vi.mock('../../client-wasm/pkg/client_wasm.js', () => ({
  ...wasmPkgIdentityMoveMock({ interact: (...args: unknown[]) => H.interact(...args) }),
  tactics_map: (mapId: number) => {
    T12.mapCalls.push(mapId);
    const spawnA = [
      { x: 0, y: 0 },
      { x: 1, y: 0 },
      { x: 2, y: 0 },
    ];
    return {
      width: 7,
      height: 5,
      tiles: [],
      spawn_a:
        mapId === T12.twoSpawnMap
          ? spawnA.slice(0, 2)
          : mapId === T12.fourSpawnMap
            ? [...spawnA, { x: 3, y: 0 }]
            : spawnA,
      spawn_b: [],
    };
  },
  tactics_fresh_budget: () => ({ ap: 6, strides_used: 0, attacks: 0, last: null }),
  // bt-12 B (named intentional change): the shell now renders in these cases, so the join answers a
  // rules unit (the row's fields plus a skill-less kit) and `plan` costs any draft at 0 AP.
  tactics_unit: (row: {
    id: number;
    side: string;
    slot: number;
    species_id: number;
    level: number;
    stats: unknown;
    pos: unknown;
    cur_hp: number;
    status: unknown;
    budget: unknown;
    guard: boolean;
    first_stand: boolean;
    state: string;
  }) => ({
    id: row.id,
    side: row.side,
    slot: row.slot,
    kit: {
      species_id: row.species_id,
      affinity: 'Plant',
      level: row.level,
      stats: row.stats,
      base_speed: 43,
      class: 'Walk',
      skills: [],
    },
    pos: row.pos,
    cur_hp: row.cur_hp,
    status: row.status,
    budget: row.budget,
    guard: row.guard,
    first_stand: row.first_stand,
    state: row.state,
  }),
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
  tactics_overlays: (_board: unknown, q: unknown) => {
    T12.overlayQueries.push(q);
    return {
      reach1: [],
      reach2: [],
      range: [],
      aoe: [],
      danger: [],
      shield: [],
      intents: [],
    };
  },
  tactics_tuning: () => ({ ...T12.tuning }),
  tactics_next_initiative: (...args: unknown[]) => {
    T12.nextInitCalls.push(args);
    return T12.nextInit(...args);
  },
  tactics_deploy_slots: (mapId: number) => {
    T12.slotCalls.push(mapId);
    return T12.slots[mapId] ?? 3;
  },
}));

// The connection: capture the options; enqueueMove never settles, every other reducer records its
// name and arguments and resolves at once (or when the test's gate opens).
vi.mock('./net/connection', () => {
  const reducers: Record<string, (args: unknown) => Promise<void>> = new Proxy(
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
          return H.gate ?? Promise.resolve();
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
    continueAnonymously: () => undefined,
    // R-rb-128-E1: the claim-flow join is `conn.join()`, which the real connection gates on the
    // frozen link and sends joinGame offering no name through the same recording reducers proxy.
    join: () => {
      if (!H.frozen) void live.reducers.joinGame({ name: '' });
    },
    unbindWorldAccount: () => (H.frozen ? undefined : live.reducers.unbindWorldAccount({})),
    sessionState: () => 'hidden',
    startSignIn: () => {
      H.signIns += 1;
    },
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

// The screen-adapter table: the real module with SCREEN_ADAPTERS replaced by a mutable copy of
// itself (every entry the same legacy adapter, so nothing changes until a case swaps one).
vi.mock('./ui/screens/index', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./ui/screens/index')>();
  H.adapters = { ...actual.SCREEN_ADAPTERS };
  return { ...actual, SCREEN_ADAPTERS: H.adapters };
});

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
/** The i18n resolver instance main.ts runs on (imported AFTER the module reset, so it is shared). */
let i18n: typeof import('./ui/i18n/resolver');

/** Narrow an optional connection-option callback; a missing one fails loudly rather than skipping the call. */
function must<T>(v: T | undefined, what: string): T {
  if (v === undefined) throw new Error(`${what} was not wired by main.ts`);
  return v;
}

/** Boot a fresh main.ts. `beforeImport` runs right before the import, for a global main.ts reads
 *  at module scope (the ctl-7d reduced-motion case installs its `matchMedia` stub there). */
async function boot(beforeImport?: () => void): Promise<void> {
  H.connectOpts = null;
  H.sends = [];
  H.calls = [];
  H.handlers = {};
  H.ctorArgs = {};
  H.views = {};
  H.frozen = false;
  H.signIns = 0;
  H.gate = null;
  H.interact = () => [];
  clock.t = 1000;
  vi.spyOn(performance, 'now').mockImplementation(() => clock.t);
  recorded = [];
  mountIndexHtmlShell();
  recordListeners(window);
  recordListeners(document);
  stubRaf();
  vi.resetModules();
  beforeImport?.();
  await import('./main');
  i18n = await import('./ui/i18n/resolver');
  opts = await vi.waitFor(
    () => {
      if (H.connectOpts === null) throw new Error('connect() not reached yet');
      return H.connectOpts;
    },
    { timeout: 5_000, interval: 5 },
  );
}

async function bootReady(beforeImport?: () => void): Promise<void> {
  await boot(beforeImport);
  opts.onReady(H.identity);
}

/** A `beforeImport` that builds the boot with an OIDC issuer. A vitest boot has no shell document,
 *  so its target kind is `test`: main.ts keeps the issuer, and the claim view's Sign In reaches the
 *  connection's `startSignIn`. The describe's teardown unstubs it. */
const withBuildIssuer = (): void => {
  vi.stubEnv('VITE_MR_OIDC_ISSUER', 'https://auth.dispatch.test/');
};

const EID = 7n;
const OTHER_IDENTITY = 'cd'.repeat(32);

/** Deliver one authoritative batch: the own player + character at (2, 6). */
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
      ackedSeq: 0n,
      writtenAtMs: 0n,
      held: false,
    },
    t,
  );
  opts.store.flushBatch();
}

/** Let queued microtasks and zero-delay timers run (a settled reducer promise). */
const flush = (): Promise<void> => new Promise<void>((resolve) => setTimeout(resolve, 0));

/** ctl-10a: install a stubbed wasm interact rule that names exactly the NPCs with these entity ids
 *  (the marshalled list carries `{ kind: 'npc', id: <decimal string> }` for an NPC), wherever they
 *  stand. Installed right after boot, before any batch, so every candidate list main.ts memoises
 *  in this case comes from it. */
function useNpcRule(...entityIds: bigint[]): void {
  const ids = entityIds.map((id) => id.toString());
  H.interact = (...args: unknown[]) => {
    const entities = args[4];
    if (!Array.isArray(entities)) return [];
    return ids.flatMap((id) => {
      const at = entities.findIndex(
        (e: { kind?: unknown; id?: unknown }) => e.kind === 'npc' && e.id === id,
      );
      return at === -1 ? [] : [at];
    });
  };
}

/** An own monster row; only the identity, id, slot and a nickname matter to the dispatch arms. */
function monster(monsterId: bigint, partySlot: number): StoreMonsterPub {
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

const handlerOf = (view: string, name: string): ((...a: unknown[]) => unknown) => {
  const handlers = H.handlers[view];
  if (handlers === undefined) throw new Error(`${view} was never constructed by main.ts`);
  const fn = handlers[name];
  if (typeof fn !== 'function') throw new Error(`${view} received no ${name} handler`);
  return (fn as (...a: unknown[]) => unknown).bind(handlers);
};

const isThenable = (v: unknown): boolean =>
  typeof v === 'object' && v !== null && typeof (v as { then?: unknown }).then === 'function';

interface Row {
  readonly label: string;
  readonly view: string;
  readonly handler: string;
  readonly args: readonly unknown[];
  readonly expected: ReadonlyArray<{ name: string; args: unknown }>;
  /** The `Command` kind the callback dispatches. */
  readonly kind: string;
  /** What a battle base does with it (CTL6C.3): the battle's own actions are allowed (`safe`),
   *  every other reducer-backed callback is refused. Transcribed per row, never read from the
   *  production policy table. */
  readonly atBattle: 'refuse' | 'safe';
}

/** The dispatch fixture: party 51 in slot 2 and 50 in slot 0, 52 boxed (255), so the free slot is 1
 *  and the party ids in store order are [51, 50]; two heal pads, 7 loaded first (no command falls
 *  back to the first pad; the pads prove a healParty command's own id wins over the first pad). */
function seedDispatchFixture(): void {
  opts.store.upsertMonster(monster(51n, 2));
  opts.store.upsertMonster(monster(50n, 0));
  opts.store.upsertMonster(monster(52n, 255));
  for (const locationId of [7, 9]) {
    opts.store.upsertHealLocation({
      locationId,
      zoneId: 0,
      tileX: 1,
      tileY: 1,
      costQty: 0,
      cooldownMs: 0,
      costCurrency: 0n,
    });
  }
}

/** One invocation per reducer-backed view callback, with distinct non-zero values per field, and the
 *  exact reducer call it records against `seedDispatchFixture`. Shared by the world case and the
 *  battle case, so both drive the same callbacks with the same arguments. */
function dispatchRows(): readonly Row[] {
  const party = [51n, 50n];
  return [
    {
      label: 'box setNickname',
      view: 'BoxView',
      handler: 'onSetNickname',
      args: [61n, 'Zorp'],
      expected: [{ name: 'setNickname', args: { monsterId: 61n, nickname: 'Zorp' } }],
      kind: 'setNickname',
      atBattle: 'refuse',
    },
    {
      label: 'box setPartySlot explicit (Move)',
      view: 'BoxView',
      handler: 'onSetPartySlot',
      args: [62n, 2],
      expected: [{ name: 'setPartySlot', args: { monsterId: 62n, slot: 2 } }],
      kind: 'setPartySlot',
      atBattle: 'refuse',
    },
    {
      label: 'box setPartySlot -1 takes the free slot (Move)',
      view: 'BoxView',
      handler: 'onSetPartySlot',
      args: [63n, -1],
      expected: [{ name: 'setPartySlot', args: { monsterId: 63n, slot: 1 } }],
      kind: 'setPartySlot',
      atBattle: 'refuse',
    },
    // There is no box healParty row: healing happens only at a bound healer, whose screen adapter
    // issues `healParty { locationId }` (CTL7C-3-PRESENT, CTL10A-4-NO-BOX-HEAL-HANDLER), and the
    // battle case below names healParty among the kinds with no view callback.
    // bt-17 (named intentional change, BT17.1): the seven 'battle attack / flee / swap / recruit /
    // useItem / pvp attack / pvp swap' rows are removed with the 1v1 BattleView and its seven
    // `Command` kinds (the reducers are no longer client-callable). The battle base's own actions
    // are the tactical ones (submitQueue, cancelQueue, deployUnits, forfeit), which the battle case
    // below names with their survivors; COMMAND_BATTLE_POLICY's unrepresentability is
    // ui/battlePolicy.test.ts's [BT17-1] case.
    // qf-9 (named intentional change, QF9.2): the 'raising train (Feed)' and 'raising care (Care)'
    // rows are removed with the RaisingView `onTrain` / `onCare` callbacks (the raising screen is
    // inventory-only and is built with no callbacks). Care and train now reach their reducers only as
    // screen commands (the Monsters sheet's, the Bag's): QF9-3-BOOT-CARE-TRAIN-COMMANDS below proves
    // both arms, with their exact reducer arguments and their battle refusal, and
    // QF9-2-BOOT-RAISING-NO-CALLBACKS proves the raising view is handed no callbacks.
    {
      label: 'evolution evolve (Evolve)',
      view: 'EvolutionView',
      handler: 'onEvolve',
      args: [73n, 88],
      expected: [{ name: 'evolve', args: { monsterId: 73n, toSpecies: 88 } }],
      kind: 'evolve',
      atBattle: 'refuse',
    },
    {
      label: 'shop buy',
      view: 'ShopView',
      handler: 'onBuy',
      args: [11, 22],
      expected: [{ name: 'buy', args: { shopId: 11, itemId: 22, qty: 1 } }],
      kind: 'buy',
      atBattle: 'refuse',
    },
    {
      label: 'shop sell',
      view: 'ShopView',
      handler: 'onSell',
      args: [23],
      expected: [{ name: 'sell', args: { itemId: 23, qty: 1 } }],
      kind: 'sell',
      atBattle: 'refuse',
    },
    // TradeView owns no callback (it is built with no argument: TS4-BOOT-TRADEVIEW-NO-ARGS below),
    // so it has no row here.
    // ctl-10b (named intentional change, CTL10B.2): the 'pvp challenge' row is removed with the
    // PvpView `onChallenge` callback and its per-player Challenge buttons. A challenge is started
    // only face to face: the world action sheet's Yes dispatches the `challenge` Command (proved,
    // with its exact reducer arguments, by main.input.test.ts CTL10B-1-BOOT-CHALLENGE-YES), and
    // CTL10B-2-BOOT-PVP-NO-CALLBACK below proves PvpView is handed no such callback.
    {
      label: 'pvp accept (challenge Accept)',
      view: 'PvpView',
      handler: 'onAccept',
      args: [91n],
      expected: [{ name: 'acceptChallenge', args: { challengeId: 91n, partyIds: party } }],
      kind: 'acceptChallenge',
      atBattle: 'refuse',
    },
    {
      label: 'pvp decline',
      view: 'PvpView',
      handler: 'onDecline',
      args: [92n],
      expected: [{ name: 'declineChallenge', args: { challengeId: 92n } }],
      kind: 'declineChallenge',
      atBattle: 'refuse',
    },
    {
      label: 'pvp cancel',
      view: 'PvpView',
      handler: 'onCancel',
      args: [93n],
      expected: [{ name: 'cancelChallenge', args: { challengeId: 93n } }],
      kind: 'cancelChallenge',
      atBattle: 'refuse',
    },
    {
      label: 'rename submit',
      view: 'RenameView',
      handler: 'onSubmit',
      args: ['Zed'],
      expected: [{ name: 'setProfileName', args: { name: 'Zed' } }],
      kind: 'setProfileName',
      atBattle: 'refuse',
    },
    // ts-3 (named intentional change, the Strangler): the 'trade-propose submit' row is removed
    // with the wizard and its `proposeTrade` Command (retired: wizard deleted by spec §ts-3
    // Strangler). The session arms have no view constructor callback: the battle case below names
    // them in `noViewCallback`, and the ts-3.1 / ts-3.3 cases at the end of this file drive them.
  ];
}

const WILD_IDENTITY = '0'.repeat(64);
const BATTLE_ID = 101n;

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

/** A wild battle row for the booted player (main.controls.test.ts's fixture). */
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

/** An Ongoing battle row arrives in one batch at clock `t`, which mirrors the battle base. */
function putBattle(battleId: bigint, t: number): void {
  opts.store.upsertBattle(battleRow(battleId, 'Ongoing'));
  server(t);
}

/** The battle row vanishes in one batch at clock `t`: the base returns to the world. */
function dropBattle(battleId: bigint, t: number): void {
  opts.store.removeBattle(battleId);
  server(t);
}

/** The base frame of the context stack, through the read-only `__game()` DEV hook. */
const stackBase = (): unknown =>
  (window as unknown as { __game: () => { stack: unknown[] } }).__game().stack[0];

const statusText = (): string => document.getElementById('status')?.textContent ?? '';
/** uif-4: the toast's visible text, '' while it is hidden (a hidden toast shows nothing). */
const toastText = (): string => {
  const el = document.getElementById('toast');
  if (el === null) throw new Error('#toast must exist once booted');
  return el.hidden ? '' : (el.textContent ?? '');
};
/** uif-4: let a shown toast expire, then put the clock back. The toast is a timed channel, so a
 *  loop that reads it per row must clear it between rows or a stale line would satisfy every row. */
const clearToast = (): void => {
  const t0 = clock.t;
  frame(t0 + TOAST_MS + 1);
  clock.t = t0;
};

// The shop success lines (ctl-7d, CTL7D.4), as LITERAL bytes built here from code points: never
// read off the catalog under test. U+2713 is the success mark, U+2212 the minus sign (never the
// ASCII hyphen) and U+00D7 the multiplication sign. `gold` is the TOTAL moved, a plain decimal.
const CHECK = String.fromCharCode(0x2713);
const MINUS = String.fromCharCode(0x2212);
const TIMES = String.fromCharCode(0xd7);
const E_ACUTE = String.fromCharCode(0xe9);
const enBought = (qty: number, name: string, gold: bigint): string =>
  `${CHECK} Bought ${qty} ${name} (${MINUS}${gold}g)`;
const enSold = (qty: number, name: string, gold: bigint): string =>
  `${CHECK} Sold ${qty} ${name} (+${gold}g)`;
const enBoughtCount = (qty: number): string => `${CHECK} Bought ${TIMES}${qty}`;
const enSoldCount = (qty: number): string => `${CHECK} Sold ${TIMES}${qty}`;
const frBought = (qty: number, name: string, gold: bigint): string =>
  `${CHECK} Achet${E_ACUTE} ${qty} ${name} (${MINUS}${gold} or)`;
const frSold = (qty: number, name: string, gold: bigint): string =>
  `${CHECK} Vendu ${qty} ${name} (+${gold} or)`;
const frBoughtCount = (qty: number): string => `${CHECK} Achet${E_ACUTE} ${TIMES}${qty}`;
const frSoldCount = (qty: number): string => `${CHECK} Vendu ${TIMES}${qty}`;

describe('main.ts view callbacks reach dispatch (ctl-6b)', { sequential: true }, () => {
  afterEach(() => {
    for (const r of recorded) r.target.removeEventListener(r.type, r.handler, r.options);
    recorded = [];
    while (restorers.length > 0) restorers.pop()?.();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    raf.cb = null;
    H.gate = null;
    H.frozen = false;
    window.history.replaceState(null, '', '/');
    document.body.replaceChildren();
  });

  it('every reducer-backed view callback sends exactly its reducer with exactly its arguments, and hands the view the promise', async () => {
    // WRONG IMPL KILLED: a callback wired to a sibling's arm (setNickname vs setPartySlot,
    // acceptChallenge vs declineChallenge vs cancelChallenge, buy vs sell), a field forced to 0 or
    // empty or dropped (every row uses
    // distinct non-zero values), a swapped field pair (buy's shopId and itemId, train's monsterId and
    // foodItemId), a constant sent in place of a value (qty, the heal location, the free slot), a
    // party list read from the wrong monsters (the boxed one is excluded and the order is the
    // store's), an Identity built from the wrong string, and a callback that no longer returns its
    // promise (the view's in-flight lock would release at once).
    await bootReady();
    server(1000);
    seedDispatchFixture();

    for (const row of dispatchRows()) {
      H.calls = [];
      const returned = handlerOf(row.view, row.handler)(...row.args);
      await flush();
      expect(H.calls, `${row.label}: the reducer calls`).toEqual(row.expected);
      expect(isThenable(returned), `${row.label}: the callback hands the view a promise`).toBe(
        true,
      );
    }

    // The constants main.ts hands to its views at construction come from the wasm exports.
    expect(
      H.handlers.BoxView?.partySlotNone,
      'the box sentinel is the party_slot_none export',
    ).toBe(255);
    // ts-3 (named intentional change): the TradeProposeView `maxMonstersPerSide` handler pin is
    // removed with the wizard (retired: wizard deleted by spec §ts-3 Strangler). The per-side cap
    // reaches the session editor as `TradeSessionInput.maxMonstersPerSide`
    // (ui/tradeSessionModel.test.ts owns it).
  });

  it('CTL10B-2-BOOT-PVP-NO-CALLBACK: the PvpView constructor is handed no onChallenge callback (a challenge starts only face to face), while its respond callbacks (Accept, Decline, Cancel) are all still wired', async () => {
    // WRONG IMPL KILLED: a main.ts that keeps wiring `onChallenge` into the PvpView handler object
    // (the retired per-player Challenge buttons, or any future caller, could start a challenge from
    // the PvP overlay), and a "removal" that also drops the respond callbacks (the control reads all
    // three, so the overlay would be unable to answer a challenge).
    await bootReady();
    server(1000);
    const handlers = H.handlers.PvpView;
    if (handlers === undefined) throw new Error('PvpView was never constructed by main.ts');
    expect(Object.hasOwn(handlers, 'onChallenge'), 'no onChallenge callback is wired').toBe(false);
    expect(handlers.onChallenge, 'and nothing answers to that name').toBeUndefined();
    for (const name of ['onAccept', 'onDecline', 'onCancel']) {
      expect(typeof handlers[name], `control: ${name} is still wired`).toBe('function');
    }
  });

  it('TS4-BOOT-TRADEVIEW-NO-ARGS: the TradeView is constructed with no argument (it owns no reducer callback), while the PvpView still gets its handler object', async () => {
    // WRONG IMPL KILLED: a main.ts that still hands the trade view a handler object (its
    // onAccept / onReject / onConfirm / onCancel would keep a client path to the respondTrade /
    // confirmTrade / cancelTrade reducers); a check blind to the recorder (the PvpView control
    // proves the recorder sees a constructor's arguments).
    await bootReady();
    server(1000);
    const trade = H.ctorArgs.TradeView;
    if (trade === undefined) throw new Error('TradeView was never constructed by main.ts');
    expect(trade, 'no constructor argument').toEqual([]);
    const pvp = H.ctorArgs.PvpView;
    if (pvp === undefined) throw new Error('PvpView was never constructed by main.ts');
    expect(pvp, 'control: the PvpView takes its handler object').toHaveLength(1);
  });

  it('QF9-2-BOOT-RAISING-NO-CALLBACKS: the RaisingView is built from its mount alone (one constructor argument, the same #app mount as the box), while the box still gets its mount and its callbacks', async () => {
    // WRONG IMPL KILLED: a main.ts that still hands the raising view a handler object (its Care and
    // Train callbacks would keep a second, view-owned path to the care and train reducers beside the
    // Monsters sheet's and the Bag's, and the in-flight lock that lived in the view); a constructor
    // call that drops the mount; and a control-less check (the box keeps its two arguments, so the
    // recorder really sees every argument).
    await bootReady();
    server(1000);
    const raising = H.ctorArgs.RaisingView;
    if (raising === undefined) throw new Error('RaisingView was never constructed by main.ts');
    expect(raising, 'one constructor argument').toHaveLength(1);
    expect(raising[0], 'and it is a DOM element, the mount').toBeInstanceOf(HTMLElement);
    const box = H.ctorArgs.BoxView;
    if (box === undefined) throw new Error('BoxView was never constructed by main.ts');
    expect(box, 'control: the box takes its mount and its callbacks').toHaveLength(2);
    expect(raising[0], 'the raising view is mounted where the box is').toBe(box[0]);
    expect(
      Object.hasOwn((H.handlers.RaisingView ?? {}) as object, 'onCare'),
      'no onCare reaches the raising view',
    ).toBe(false);
    expect(
      Object.hasOwn((H.handlers.RaisingView ?? {}) as object, 'onTrain'),
      'no onTrain reaches the raising view',
    ).toBe(false);
  });

  it('dispatch skips: a full party sends nothing for the box slot and says why, and an explicit slot still sends', async () => {
    // WRONG IMPL KILLED: a -1 that sends the box sentinel into a full party (an accepted server
    // no-op the player never sees), a full-party guard that also blocks an explicit slot, and a
    // skip that is silent.
    // The heal command carries its own bound locationId (CTL7C-3-PRESENT).
    await bootReady();
    server(1000);
    for (const [id, slot] of [
      [41n, 0],
      [42n, 1],
      [43n, 2],
      [44n, 255],
    ] as const) {
      opts.store.upsertMonster(monster(id, slot));
    }
    const status = document.getElementById('status');
    if (status === null) throw new Error('#status must exist once booted');

    status.textContent = '';
    handlerOf('BoxView', 'onSetPartySlot')(44n, -1);
    await flush();
    expect(H.calls, 'a full party has no slot to move into').toEqual([]);
    // uif-4 (named intentional change, UIF4.4): party-full is a toast kind, so the player is told on
    // #toast (was #status); #status stays empty.
    expect(toastText(), 'and the player is told').toBe(i18n.t('chrome.status.partyFull'));
    expect(statusText(), 'and not on the status line').toBe('');

    handlerOf('BoxView', 'onSetPartySlot')(44n, 1);
    await flush();
    expect(H.calls, 'an explicit slot is not blocked by the guard').toEqual([
      { name: 'setPartySlot', args: { monsterId: 44n, slot: 1 } },
    ]);
  });

  it('the promise a callback returns stays pending until the reducer settles, for the sendGuarded, performCare and pvp-action paths', async () => {
    // WRONG IMPL KILLED: a callback that fires dispatch and returns an already-settled promise (the
    // view's in-flight lock, a dead-click guard against a double spend, would release at once), and
    // an arm that awaits nothing.
    await bootReady();
    server(1000);
    // bt-17 (named intentional change, BT17.1): the ['BattleView', 'onAttack'] and ['BattleView',
    // 'onPvpAttack'] rows are removed with the 1v1 view. The sendGuarded path stays driven by the
    // rename and box rows below; the pvp-action path is the PvpView Accept row (ctl-10b).
    const cases: ReadonlyArray<readonly [string, string, readonly unknown[]]> = [
      // The performCare path is driven through the shop's Buy, which runs through it.
      ['ShopView', 'onBuy', [11, 22]],
      // ctl-10b (named intentional change): was ['PvpView', 'onChallenge', [OTHER_IDENTITY]]; the
      // PvpView callback is retired, so the pvp-action path is driven through its Accept instead.
      ['PvpView', 'onAccept', [91n]],
      ['RenameView', 'onSubmit', ['Zed']],
      ['BoxView', 'onSetPartySlot', [62n, 2]],
    ];
    for (const [view, name, args] of cases) {
      let release: () => void = () => {};
      H.gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let settled = false;
      const returned = handlerOf(view, name)(...args) as Promise<void>;
      void returned.then(() => {
        settled = true;
      });
      await flush();
      expect(settled, `${view}.${name}: pending while the reducer is unsettled`).toBe(false);
      release();
      await flush();
      expect(settled, `${view}.${name}: settles once the reducer does`).toBe(true);
      H.gate = null;
    }
  });

  it('C5: an answer the server REJECTS releases its optimistic answeredRequests key, so the still-pending request banner returns — the session cancel (cancelTradeSession, ts-3) and the challenge decline, both through sendGuarded', async () => {
    // WRONG IMPL KILLED: a rejection swallowed inside performCare's feedback arm or sendGuarded's
    // catch (the key stays latched although the server row is unchanged and still Pending, so the
    // banner never returns and the request can never be answered again); a release fired on the
    // SEND instead of the settle (the banner would flash back while the answer is in flight); and
    // a "fix" that drops the optimistic add (the banner would stay up until the settle on every
    // answer, rejected or not).
    // The trade half answers an incoming SESSION: its decline is `cancelTradeSession`, issued by a
    // stand-in menu adapter on LB (the world sheet's Decline issues the same Command; the
    // notices suite drives that surface), and its key `session-11` is the optimistic one.
    await bootReady();
    opts.store.upsertPlayer({
      identity: OTHER_IDENTITY,
      entityId: 8n,
      name: 'Bob',
      online: true,
      discriminator: 0,
      leadLevel: 0,
    });
    opts.store.reconcileTradeSessionsFromView([
      tsSession(11n, OTHER_IDENTITY, H.identity, { createdAtMs: 1_000n }),
    ]);
    server(1000);
    frame(1100);
    const banner = document.getElementById('notice-banner');
    if (banner === null) throw new Error('#notice-banner is not in the document');
    expect(banner.hidden, 'precondition: the incoming session is announced by the banner').toBe(
      false,
    );

    // --- the sendGuarded path: the session cancel settles REJECTED ----------------------------
    const issue: { command: unknown } = { command: { kind: 'cancelTradeSession', sessionId: 11n } };
    swapAdapter('menuView', commandAdapter(issue));
    openMenuAtWorld(1110);
    H.calls = [];
    let rejectTrade: (err: unknown) => void = () => {};
    H.gate = new Promise<void>((_resolve, reject) => {
      rejectTrade = reject;
    });
    await pageUp(1150);
    press('Escape', 1160);
    expect(stackNow(), 'precondition: Escape closed the menu').toEqual([{ kind: 'world' }]);
    frame(1200);
    expect(
      banner.hidden,
      'while the cancel is in flight the banner stays away (the optimistic add)',
    ).toBe(true);
    rejectTrade(uif4SenderError('session cancel rejected by the server'));
    await flush();
    H.gate = null;
    expect(H.calls, 'control: the cancel really was sent').toEqual([
      { name: 'cancelTradeSession', args: { sessionId: 11n } },
    ]);
    frame(1300);
    expect(
      banner.hidden,
      'a rejected cancel releases the key: the still-waiting request shows again',
    ).toBe(false);

    // --- the sendGuarded path: the challenge decline settles REJECTED -------------------------
    opts.store.reconcileTradeSessionsFromView([]);
    opts.store.upsertChallenge({
      challengeId: 21n,
      challenger: OTHER_IDENTITY,
      target: H.identity,
      challengerPartyIds: [],
      status: 'Pending',
      createdAtMs: 2_000n,
    });
    server(2000);
    frame(2100);
    expect(banner.hidden, 'precondition: the incoming challenge is announced').toBe(false);

    H.calls = [];
    let rejectChallenge: (err: unknown) => void = () => {};
    H.gate = new Promise<void>((_resolve, reject) => {
      rejectChallenge = reject;
    });
    const challengeAnswer = handlerOf('PvpView', 'onDecline')(21n) as Promise<void>;
    frame(2200);
    expect(banner.hidden, 'in flight: the answered challenge is suppressed too').toBe(true);
    rejectChallenge(new Error('challenge answer rejected by the server'));
    await challengeAnswer;
    H.gate = null;
    expect(H.calls, 'control: the decline really was sent').toEqual([
      { name: 'declineChallenge', args: { challengeId: 21n } },
    ]);
    frame(2300);
    expect(
      banner.hidden,
      'a rejected challenge answer releases the key: the request shows again',
    ).toBe(false);
  });

  it('UIF4B.1 each feedback action puts its own success line on #toast, whether its view is shown or hidden, and on no view`s own line', async () => {
    // INTENTIONAL CHANGE (uif-4b, UIF4B.1 / UIF4B.3): was "each feedback action paints its own
    // success line on its own overlay only while that overlay is shown": the stand-in views recorded
    // `showFeedback` and the hidden pass expected nothing. Every per-view line is retired, so the
    // line is the TOAST whatever the view's visibility (the toast is the seam's, not an overlay's),
    // and the stand-ins (which no longer have `showFeedback`) must record nothing.
    // WRONG IMPL KILLED: a success line routed to a view-owned sink (any stand-in would throw on the
    // missing method, or record it), a swapped buy/sell line (the player is told the opposite of
    // what they did), a late settle that is dropped silently when the view is hidden, and a
    // feedback that never reaches the toast. TradeView stays in `all` as a control: it owns no
    // action, and no action may paint on it.
    //
    // ctl-7d (named intentional change, CTL7D.4): the shop's plain `shop.feedback.purchased` /
    // `.sold` ids are deleted. A buy or sell now shows a line naming the quantity, the item and the
    // gold; no item or shop-item row is loaded here, so each shop row expects the literal COUNT
    // line for the quantity 1 the legacy ShopView sends. Every other row is unchanged.
    await bootReady();
    server(1000);
    const line = (key: string): string => i18n.t(key as never);
    // bt-17: 'BattleView' leaves this list with the 1v1 view (main.ts builds no such view).
    // ts-3 (named intentional change): 'TradeProposeView' leaves this list and its 'onSubmit' row
    // leaves `cases` with the wizard (retired: wizard deleted by spec §ts-3 Strangler; the session
    // arms have NO success line — the editor is the feedback — and their rejection toast is the
    // UIF4.5 site rows' openTradeSession / setTradeOffer / confirmTradeSession / cancelTradeSession).
    const all = [
      'BoxView',
      'RaisingView',
      'EvolutionView',
      'ShopView',
      'TradeView',
      'PvpView',
      'RenameView',
    ];
    // The fourth field is the exact line the action must paint.
    const cases: ReadonlyArray<readonly [string, string, readonly unknown[], string]> = [
      ['ShopView', 'onBuy', [11, 22], enBoughtCount(1)],
      ['ShopView', 'onSell', [23], enSoldCount(1)],
      ['RenameView', 'onSubmit', ['Zed'], line('chrome.rename.updated')],
      // qf-9 (named intentional change): the ['RaisingView', 'onCare', [72n], 'Cared!'] row is
      // removed with the callback. RaisingView stays in `all` below as a control: no action may
      // paint on it.
    ];
    const feedbackOf = (name: string): string[] => H.views[name]?.feedback ?? [];

    for (const [target, name, args, expectedLine] of cases) {
      for (const v of all) {
        const view = H.views[v];
        if (view !== undefined) {
          view.feedback.length = 0;
          view.visible = false;
        }
      }
      // Hidden first: a late settle is a toast, not a write into a closed overlay and not a drop.
      clearToast();
      handlerOf(target, name)(...args);
      await flush();
      expect(toastText(), `${target}.${name}: the toast while the view is hidden`).toBe(
        expectedLine,
      );
      const hiddenView = H.views[target];
      if (hiddenView !== undefined) hiddenView.visible = true;
      clearToast();
      handlerOf(target, name)(...args);
      await flush();
      expect(toastText(), `${target}.${name}: the toast while the view is shown`).toBe(
        expectedLine,
      );
      for (const v of all) {
        expect(feedbackOf(v), `${target}.${name}: no view-owned line on ${v}`).toEqual([]);
      }
      expect(statusText(), `${target}.${name}: and nothing on the status line`).toBe('');
    }
  });

  it('claim: onJoin and onDeclineConfirmed are different arms, onSignIn starts the sign-in, and neither claim action trusts a frozen link', async () => {
    // WRONG IMPL KILLED: onJoin wired to decline-confirmed (or the reverse: with the veto up a join
    // is refused with the veto line, a decline lifts it), a join that sends joinGame past the veto,
    // a decline that joins, a sign-in that never reaches the connection, and a hasLiveConnection
    // forced true (a frozen link would send joinGame into the void, or delete the claim code).
    await bootReady(withBuildIssuer);
    server(1000);
    const claim = H.handlers.ClaimView;
    if (claim === undefined) throw new Error('ClaimView was never constructed');
    const vmOf = (): {
      feedback: string | undefined;
      actions: { join: boolean; declineConfirm: boolean };
    } => H.views.ClaimView?.renders.at(-1) as never;
    const call = (name: string): void => {
      (claim[name] as () => void)();
    };

    // A permitted join: joining sends joinGame, declining with nothing armed sends nothing.
    must(opts.onClaimResult, 'onClaimResult')({ ok: true } as never);
    H.calls = [];
    call('onDeclineConfirmed');
    expect(H.calls, 'decline-confirmed with nothing armed sends nothing').toEqual([]);
    call('onJoin');
    expect(H.calls, 'onJoin sends joinGame').toEqual([{ name: 'joinGame', args: { name: '' } }]);
    call('onSignIn');
    expect(H.signIns, 'onSignIn starts the sign-in once').toBe(1);

    // The veto up, a decline armed: a join is refused, the decline then lifts the veto.
    must(opts.onClaimPending, 'onClaimPending')('CODE-1');
    call('onDeclineRequested');
    expect(vmOf().actions.declineConfirm, 'precondition: the decline is armed').toBe(true);
    H.calls = [];
    call('onJoin');
    expect(H.calls, 'a join under the veto sends nothing').toEqual([]);
    expect(vmOf().feedback, 'and says why').toBe(i18n.t('claim.feedback.veto'));
    expect(vmOf().actions.declineConfirm, 'the armed decline survives the refused join').toBe(true);
    call('onDeclineConfirmed');
    expect(H.calls, 'a confirmed decline sends no joinGame').toEqual([]);
    expect(vmOf().actions.join, 'it lifts the veto: join is offered').toBe(true);
    expect(vmOf().actions.declineConfirm, 'and the confirmation is spent').toBe(false);

    // A frozen link refuses both, visibly, and keeps the decline armed.
    must(opts.onClaimResult, 'onClaimResult')({ ok: true } as never);
    H.frozen = true;
    H.calls = [];
    call('onJoin');
    expect(H.calls, 'a frozen link sends no joinGame').toEqual([]);
    expect(vmOf().feedback, 'and says it is disconnected').toBe(
      i18n.t('chrome.feedback.disconnected'),
    );
    H.frozen = false;
    call('onJoin');
    expect(H.calls, 'the same click on a live link joins').toEqual([
      { name: 'joinGame', args: { name: '' } },
    ]);

    must(opts.onClaimPending, 'onClaimPending')('CODE-2');
    call('onDeclineRequested');
    H.frozen = true;
    call('onDeclineConfirmed');
    expect(vmOf().feedback, 'a frozen link refuses the decline').toBe(
      i18n.t('chrome.feedback.disconnected'),
    );
    expect(vmOf().actions.declineConfirm, 'and the confirmation stays armed').toBe(true);
    H.frozen = false;
    call('onDeclineConfirmed');
    expect(vmOf().actions.join, 'the retry on a live link lifts the veto').toBe(true);
  });

  /** Seed the own account row at `status`, deliver it at clock `at` and run one frame 50 ms later so
   *  the privacy model sees it. */
  function seedAccount(status: 'Active' | 'PendingDeletion', at = 1050): void {
    opts.store.upsertAccount({
      identity: H.identity,
      authIssuer: '',
      createdAtMs: 0n,
      lastLoginAtMs: 0n,
      status,
      deletionRequestedAtMs: status === 'PendingDeletion' ? 1n : undefined,
      claimedFrom: undefined,
      claimedAtMs: undefined,
      terminalAtMs: undefined,
    });
    server(at);
    frame(at + 50);
  }

  const privacy = (name: string): (() => void) => {
    const handlers = H.handlers.PrivacyView;
    if (handlers === undefined) throw new Error('PrivacyView was never constructed');
    return handlers[name] as () => void;
  };

  it('privacy: on an active account delete needs its armed confirmation, and export sends its own reducer', async () => {
    // WRONG IMPL KILLED: a confirm wired to the export arm (it would send requestDataExport with
    // nothing armed), a delete that sends before the confirmation is armed, an arm that sends
    // before the confirm, a cancel handler wired to delete or export (cancel is refused on an
    // active account), and an export that sends the wrong reducer.
    await bootReady();
    server(1000);
    seedAccount('Active');
    H.calls = [];

    privacy('onDeleteConfirmed')();
    expect(H.calls, 'a confirm with nothing armed sends nothing').toEqual([]);
    privacy('onDeleteRequested')();
    expect(H.calls, 'arming sends nothing').toEqual([]);
    privacy('onDeleteConfirmed')();
    expect(H.calls, 'the armed confirm sends deleteAccount').toEqual([
      { name: 'deleteAccount', args: {} },
    ]);
    await flush();

    H.calls = [];
    privacy('onCancelDeletion')();
    expect(H.calls, 'cancel is refused on an active account').toEqual([]);
    privacy('onExportRequested')();
    expect(H.calls, 'export sends requestDataExport').toEqual([
      { name: 'requestDataExport', args: {} },
    ]);
  });

  it('privacy: on an account pending deletion cancel sends its own reducer and delete and export are refused', async () => {
    // WRONG IMPL KILLED: a cancel handler wired to the export or delete arm (both are refused while
    // a deletion is pending, so the cancel would send nothing) and a delete or export handler wired
    // to cancel (it would send cancelAccountDeletion).
    await bootReady();
    server(1000);
    seedAccount('PendingDeletion');
    H.calls = [];

    privacy('onExportRequested')();
    privacy('onDeleteRequested')();
    privacy('onDeleteConfirmed')();
    expect(H.calls, 'export and delete are refused while a deletion is pending').toEqual([]);
    privacy('onCancelDeletion')();
    expect(H.calls, 'cancel sends cancelAccountDeletion').toEqual([
      { name: 'cancelAccountDeletion', args: {} },
    ]);
  });

  it('privacy: a frozen link sends no privacy reducer and keeps the delete armed, and the same click on a live link sends it', async () => {
    // WRONG IMPL KILLED: a hasLiveConnection forced true (a frozen link would call a dead reducer
    // handle and strand the model's in-flight flag), and a refused click that spends the armed
    // confirmation (the player's retry would need both clicks again).
    await bootReady();
    server(1000);
    seedAccount('Active');
    H.calls = [];

    privacy('onDeleteRequested')();
    H.frozen = true;
    privacy('onDeleteConfirmed')();
    expect(H.calls, 'a frozen link sends no deleteAccount').toEqual([]);
    privacy('onExportRequested')();
    expect(H.calls, 'nor requestDataExport').toEqual([]);

    H.frozen = false;
    privacy('onDeleteConfirmed')();
    expect(
      H.calls,
      'the retry on a live link sends deleteAccount: the confirmation stayed armed',
    ).toEqual([{ name: 'deleteAccount', args: {} }]);
    await flush();
    H.calls = [];
    privacy('onExportRequested')();
    expect(H.calls, 'and export now sends').toEqual([{ name: 'requestDataExport', args: {} }]);
  });

  it('at a battle base every view callback of a command the battle refuses reaches no reducer and shows the reason (Move, Evolve, challenge Accept, buy and sell among them), the battle actions still reach their reducers, and back at the world each refused callback sends again', async () => {
    // WRONG IMPL KILLED (red-team F2, measured): a refusal that exempts one command (the spec's
    // acceptChallenge, or buy, sell, setPartySlot, healParty, deleteAccount ...: that row reaches
    // its reducer at the battle base); a refusal narrowed to the two kinds the booted suite drives
    // (advanceDialogue and care: every other refused row sends); a refusal that sends and then
    // reports, or reports nothing (the status line); one that refuses everything at a battle base
    // (attack, flee, swap, recruit, use item and both PvP actions must still reach their reducers
    // there); one that also refuses at the world, or spends what the player armed (the world
    // phase re-runs every refused callback in the same boot and each one sends); and a claim or
    // privacy arm that bypasses the policy (each is armed first, so an unrefused call would act).
    await bootReady(withBuildIssuer);
    server(1000);
    seedDispatchFixture();
    const rows = dispatchRows();
    const reason = i18n.t('menu.disabled.inBattle');
    expect(reason, 'fixture: the catalogued reason is real text').not.toBe('');
    const status = document.getElementById('status');
    if (status === null) throw new Error('#status must exist once booted');
    // The literal split (CTL6C.3): of the reducer-backed view callbacks, only the battle's own
    // actions still run at a battle base.
    // bt-17 (named intentional change, BT17.1): the seven 1v1 battle actions were the only
    // view-callback rows a battle base allowed; with them gone every view-callback row is refused,
    // and the battle-safe actions are the four tactical ones named in `safeNoViewCallback` below.
    expect(
      rows.filter((r) => r.atBattle === 'safe').map((r) => r.kind),
      'fixture: no view callback is a battle action any more (bt-17)',
    ).toEqual([]);
    for (const row of rows) {
      expect(row.expected.length, `fixture: ${row.label} records a reducer call`).toBe(1);
    }
    const claimVm = (): { actions: { join: boolean; declineConfirm: boolean } } =>
      H.views.ClaimView?.renders.at(-1) as never;
    /** Run one argument-less claim / privacy callback on a fresh status line and call record. */
    const act = async (view: string, handler: string): Promise<void> => {
      H.calls = [];
      status.textContent = '';
      clearToast();
      handlerOf(view, handler)();
      await flush();
    };
    /** Each refused kind this test drove through a view callback, pushed after its assertions. */
    const refused: string[] = [];

    // Armed at the world, so each claim / privacy arm below would act if it were not refused.
    seedAccount('Active', 1050);
    handlerOf('PrivacyView', 'onDeleteRequested')();
    must(opts.onClaimResult, 'onClaimResult')({ ok: true } as never);

    // --- battle 101: the table ------------------------------------------------------------
    putBattle(BATTLE_ID, 1200);
    expect(stackBase(), 'precondition: the base is the battle').toEqual({
      kind: 'battle',
      battleId: '101',
    });
    // uif-4 (named intentional change, UIF4.2): `battle-refused` is a toast kind, so the reason is
    // read off #toast (was #status), and the toast is cleared between rows (it is timed, so a stale
    // reason from the previous row would satisfy every later row).
    for (const row of rows) {
      H.calls = [];
      status.textContent = '';
      clearToast();
      const returned = handlerOf(row.view, row.handler)(...row.args);
      await flush();
      if (row.atBattle === 'refuse') {
        expect(H.calls, `${row.label}: at a battle base it reaches no reducer`).toEqual([]);
        expect(toastText(), `${row.label}: and the toast shows the reason`).toBe(reason);
        refused.push(row.kind);
      } else {
        expect(H.calls, `${row.label}: a battle action still reaches its reducer`).toEqual(
          row.expected,
        );
        expect(toastText(), `${row.label}: and is not reported as refused`).toBe('');
      }
      expect(isThenable(returned), `${row.label}: the view still gets a promise`).toBe(true);
    }
    // qf-9 (named intentional change): ['Care', 'care'] and ['Feed', 'train'] leave this list with
    // the RaisingView callbacks; both kinds move to `noViewCallback` below and are refused at a
    // battle base by QF9-3-BOOT-CARE-TRAIN-COMMANDS.
    for (const [name, kind] of [
      ['Move', 'setPartySlot'],
      ['Evolve', 'evolve'],
      ['challenge Accept', 'acceptChallenge'],
      ['buy', 'buy'],
      ['sell', 'sell'],
    ] as const) {
      expect(refused.includes(kind), `the spec row ${name} (${kind}) was refused`).toBe(true);
    }

    // --- battle 101: the claim and privacy arms (claim-succeeded, delete armed) --------------
    await act('ClaimView', 'onSignIn');
    expect(H.signIns, 'claim sign-in: no sign-in starts at a battle base').toBe(0);
    expect(toastText(), 'claim sign-in: the reason').toBe(reason);
    refused.push('claimSignIn');
    await act('ClaimView', 'onJoin');
    expect(H.calls, 'claim join: no joinGame at a battle base').toEqual([]);
    expect(toastText(), 'claim join: the reason').toBe(reason);
    refused.push('claimJoin');
    await act('PrivacyView', 'onDeleteConfirmed');
    expect(H.calls, 'privacy delete: no deleteAccount at a battle base').toEqual([]);
    expect(toastText(), 'privacy delete: the reason').toBe(reason);
    refused.push('deleteAccount');
    await act('PrivacyView', 'onExportRequested');
    expect(H.calls, 'privacy export: no requestDataExport at a battle base').toEqual([]);
    expect(toastText(), 'privacy export: the reason').toBe(reason);
    refused.push('requestDataExport');

    // --- the world: every refused callback sends again in this boot --------------------------
    dropBattle(BATTLE_ID, 1300);
    expect(stackBase(), 'precondition: the base is the world again').toEqual({ kind: 'world' });
    for (const row of rows) {
      H.calls = [];
      handlerOf(row.view, row.handler)(...row.args);
      await flush();
      expect(H.calls, `${row.label}: at the world it reaches its reducer`).toEqual(row.expected);
    }
    await act('ClaimView', 'onSignIn');
    expect(H.signIns, 'control: at the world sign-in starts once').toBe(1);
    await act('ClaimView', 'onJoin');
    expect(H.calls, 'control: at the world the join is sent').toEqual([
      { name: 'joinGame', args: { name: '' } },
    ]);
    await act('PrivacyView', 'onDeleteConfirmed');
    expect(H.calls, 'control: the delete armed before the battle is still armed').toEqual([
      { name: 'deleteAccount', args: {} },
    ]);
    await act('PrivacyView', 'onExportRequested');
    expect(H.calls, 'control: at the world export is sent').toEqual([
      { name: 'requestDataExport', args: {} },
    ]);

    // --- battle 102: the arms that need another state (a pending deletion, an armed decline) ----
    seedAccount('PendingDeletion', 1400);
    must(opts.onClaimPending, 'onClaimPending')('CODE-1');
    handlerOf('ClaimView', 'onDeclineRequested')();
    expect(claimVm().actions.declineConfirm, 'precondition: the decline is armed').toBe(true);
    expect(claimVm().actions.join, 'precondition: join is not offered while armed').toBe(false);
    must(opts.onWorldLink, 'onWorldLink')(true);
    handlerOf('PrivacyView', 'onUnbindRequested')();
    putBattle(102n, 1500);
    expect(stackBase(), 'precondition: the base is the second battle').toEqual({
      kind: 'battle',
      battleId: '102',
    });
    await act('ClaimView', 'onDeclineConfirmed');
    const refusedDecline = claimVm();
    expect(refusedDecline.actions.declineConfirm, 'claim decline: still armed').toBe(true);
    expect(refusedDecline.actions.join, 'claim decline: join is still not offered').toBe(false);
    expect(toastText(), 'claim decline: the reason').toBe(reason);
    refused.push('claimDecline');
    await act('PrivacyView', 'onCancelDeletion');
    expect(H.calls, 'privacy cancel: no cancelAccountDeletion at a battle base').toEqual([]);
    expect(toastText(), 'privacy cancel: the reason').toBe(reason);
    refused.push('cancelAccountDeletion');
    await act('PrivacyView', 'onUnbindConfirmed');
    expect(H.calls, 'privacy unbind: no unbindWorldAccount at a battle base').toEqual([]);
    expect(toastText(), 'privacy unbind: the reason').toBe(reason);
    refused.push('unbindWorldAccount');

    dropBattle(102n, 1600);
    expect(stackBase(), 'precondition: the base is the world again').toEqual({ kind: 'world' });
    await act('ClaimView', 'onDeclineConfirmed');
    expect(claimVm().actions.join, 'control: at the world the decline lifts the veto').toBe(true);
    expect(claimVm().actions.declineConfirm, 'control: and spends the confirmation').toBe(false);
    await act('PrivacyView', 'onUnbindConfirmed');
    expect(H.calls, 'control: the unbind armed before the battle is still armed').toEqual([
      { name: 'unbindWorldAccount', args: {} },
    ]);
    await act('PrivacyView', 'onCancelDeletion');
    expect(H.calls, 'control: at the world the cancel is sent').toEqual([
      { name: 'cancelAccountDeletion', args: {} },
    ]);

    // Anti-vacuity cross-check against the production policy: every kind it refuses was refused
    // above through a captured view callback, or is named here with the reason it has none.
    // ctl-7d (named intentional change, CTL7D.5): the policy gains `pickShop: 'refuse'`.
    // ctl-10a (named intentional change, CTL10A.4): `healParty` lost its only view callback (the
    // Box's Heal Party), so it moves here; CTL7C-3-PRESENT refuses it at a battle base.
    // ctl-10b (named intentional change, CTL10B.2): `challenge` lost its only view callback (PvpView's
    // per-player Challenge buttons), so it moves here.
    // qf-9 (named intentional change, QF9.2): `care` and `train` lost their only view callbacks
    // (the raising screen's Care and Train buttons), so they move here.
    const noViewCallback: Readonly<Record<string, string>> = {
      care:
        'no view constructor callback since qf-9: the Monsters sheet`s screen adapter dispatches ' +
        'it, and QF9-3-BOOT-CARE-TRAIN-COMMANDS in this file refuses it at a battle base',
      train:
        'no view constructor callback since qf-9: the Bag`s screen adapter dispatches it, and ' +
        'QF9-3-BOOT-CARE-TRAIN-COMMANDS in this file refuses it at a battle base',
      challenge:
        'no view constructor callback since ctl-10b: the world action sheet`s confirm Yes ' +
        'dispatches it, and main.input.test.ts CTL10B-1-BOOT-CHALLENGE-YES proves that path',
      healParty:
        'no view constructor callback since ctl-10a: the heal frame`s screen adapter dispatches ' +
        'it, and CTL7C-3-PRESENT in this file refuses every healParty shape at a battle base',
      advanceDialogue:
        'no view constructor callback: the dialogue screen`s A dispatches it (a click on a choice ' +
        'is a seek + A, ts-6b-5), and main.controls.test.ts refuses it at a battle base',
      pickShop:
        'no view constructor callback: the dialogue screen adapter dispatches it (a click on the ' +
        'Shop button is a seek + A, ts-6b-5), and CTL7D-5-BOOT-BATTLE-REFUSED in this file ' +
        'refuses it at a battle base',
      // ts-3 (named intentional change): `proposeTrade` leaves the policy with the wizard; the five
      // session kinds join it, all 'refuse', none with a view constructor callback.
      openTradeSession:
        'no view constructor callback since ts-3: runInteract`s face-to-face Trade dispatches it ' +
        '(ts-3.1 in this file), and ui/battlePolicy.test.ts pins its refusal',
      openTradeEditor:
        'no view constructor callback and no reducer: the world sheet`s Accept and a Social ' +
        'session row dispatch it (main.notices.test.ts ts-3.5)',
      setTradeOffer:
        'no view constructor callback: the session editor`s screen adapter dispatches it',
      confirmTradeSession:
        'no view constructor callback: the session editor`s prompt Yes dispatches it (ts-3.3 in ' +
        'this file)',
      cancelTradeSession:
        'no view constructor callback: the editor`s Cancel and the world sheet`s Decline dispatch ' +
        'it (main.notices.test.ts ts-3.5)',
    };
    const policyRefused = Object.entries(COMMAND_BATTLE_POLICY)
      .filter(([, verdict]) => verdict === 'refuse')
      .map(([kind]) => kind)
      .sort();
    expect(
      [...new Set([...refused, ...Object.keys(noViewCallback)])].sort(),
      'every refused kind is driven here or named as having no view callback',
    ).toEqual(policyRefused);

    // bt-11 (named intentional change, BT11.2 / BT11.3, plan REV 4 §R4.10): the battle-safe roster
    // grows by the tactical shell's `submitQueue` and `cancelQueue`. Neither has a view constructor
    // callback until BT12.1 wires the shell (the shell reaches them through its deps), so the safe
    // side of the cross-check names them here, beside the stack moves; the battle actions the view
    // callbacks drive above stay the seven.
    const safeNoViewCallback: Readonly<Record<string, string>> = {
      submitQueue:
        'no view constructor callback until BT12.1: TacticsBattle`s onSubmitQueue dep sends it ' +
        '(tactics/tacticsBattle.test.ts BT11-2-SHELL-COMMIT proves the shell side)',
      cancelQueue:
        'no view constructor callback until BT12.1: TacticsBattle`s onCancelQueue dep sends it ' +
        '(tactics/tacticsBattle.test.ts BT11-3-SHELL-CLEAR proves the shell side)',
      // bt-12 (named intentional change, BT12.2): the deploy panel's confirmed deploy.
      deployUnits:
        'no view constructor callback: DeployPanel`s onDeploy dep dispatches it ' +
        '(BT12-2-BOOT-DEPLOY in this file proves it)',
      // bt-15 increment B (named intentional change, BT15.3): the tactical shell's confirmed
      // Forfeit. A battle-safe action (the player forfeits FROM the battle base).
      forfeit:
        'no view constructor callback: TacticsBattle`s onForfeit dep dispatches it (the bt-15 B ' +
        'BOOT forfeit case in this file drives the shell to Yes and reads the reducer call)',
      // The How to Play Report a problem row. It has no view callback and no reducer: the Help
      // screen adapter returns it and main.help.test.ts proves the single bundle download.
      reportProblem:
        'no view constructor callback and no reducer: the Help screen adapter returns it and ' +
        'dispatch saves the bug bundle (main.help.test.ts UIF14B.2 proves the download)',
    };
    const stackMoves = ['pop', 'popToBase', 'openMenu', 'toggleHelp', 'dismissDialogue'];
    expect(COMMAND_BATTLE_POLICY.submitQueue, 'submitQueue is battle-safe').toBe('safe');
    expect(COMMAND_BATTLE_POLICY.cancelQueue, 'cancelQueue is battle-safe').toBe('safe');
    expect(COMMAND_BATTLE_POLICY.forfeit, 'forfeit is battle-safe (bt-15 B)').toBe('safe');
    const driven = rows.filter((r) => r.atBattle === 'safe').map((r) => r.kind);
    // bt-17 (named intentional change, BT17.1): the seven view-driven 1v1 actions leave the roster.
    expect(
      [...driven, ...Object.keys(safeNoViewCallback)],
      'the battle-safe actions: the four tactical ones, none view-driven (bt-17)',
    ).toEqual(['submitQueue', 'cancelQueue', 'deployUnits', 'forfeit', 'reportProblem']);
    expect(COMMAND_BATTLE_POLICY.reportProblem, 'UIF14B.3 reportProblem is battle-safe').toBe(
      'safe',
    );
    const policySafe = Object.entries(COMMAND_BATTLE_POLICY)
      .filter(([, verdict]) => verdict === 'safe')
      .map(([kind]) => kind)
      .sort();
    expect(
      [...new Set([...driven, ...Object.keys(safeNoViewCallback), ...stackMoves])].sort(),
      'every battle-safe kind is driven here, named as having no view callback, or a stack move',
    ).toEqual(policySafe);
  });
});

// ==========================================================================================
// uif-4: sendGuarded rejections and the per-sink guard land on the toast (UIF4.4, UIF4.5)
// ==========================================================================================
//
// Same harness; the Monsters and evolution views are the recording stand-ins, so the rejections are
// driven through their captured handlers (the Monsters frame itself is not open here: the real-frame
// party-full flow is main.partyFull.test.ts's). The reducer promise rejects with a SenderError-shaped
// error; the line is the toast, never the status line, and the live region speaks it.

const UIF4_BOOM = 'zz-reducer-said-no';
// (named: the three view-callback rejections use the stand-in views' captured handlers; the Monsters
// frame is a stand-in here, so UIF4.4's "with the frame open" half lives in main.partyFull.test.ts)

/** A reducer rejection as the SDK hands it over: an Error whose `name` is its class. */
const uif4SenderError = (message: string): Error =>
  Object.assign(new Error(message), { name: 'SenderError' });

/** A rejected promise that is already handled (no unhandled-rejection noise before main.ts awaits it). */
function uif4Rejected(message: string): Promise<void> {
  const p = Promise.reject(uif4SenderError(message));
  p.catch(() => undefined);
  return p;
}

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

const UIF4_REJECTIONS: ReadonlyArray<readonly [string, string, string, readonly unknown[]]> = [
  ['evolve', 'EvolutionView', 'onEvolve', [73n, 88]],
  ['setNickname', 'BoxView', 'onSetNickname', [61n, 'Zorp']],
  ['setPartySlot', 'BoxView', 'onSetPartySlot', [62n, 2]],
];

describe('main.ts feedback channels at the dispatch seam (runtime, uif-4)', {
  sequential: true,
}, () => {
  afterEach(teardownBoot);

  it.each(
    UIF4_REJECTIONS,
  )('UIF4.4 a rejected %s paints #toast with the reason and not #status', async (_kind, view, handler, args) => {
    // WRONG IMPL KILLED: a sendGuarded rejection still written to #status (the pre-uif-4 sink, which
    // paints under an open frame); a toast without the reducer's reason; a rejection painted on both.
    await bootReady();
    server(1000);
    seedDispatchFixture();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    H.gate = uif4Rejected(UIF4_BOOM);
    await handlerOf(view, handler)(...args);
    H.gate = null;
    expect(toastText(), 'the toast carries the reason').toContain(UIF4_BOOM);
    expect(statusText(), 'the status line stays empty').toBe('');
  });

  it.each(
    UIF4_REJECTIONS,
  )('UIF4.4 a rejected %s is announced through #a11y-live', async (_kind, view, handler, args) => {
    // WRONG IMPL KILLED: a toast painted but never queued for the live region (a screen-reader
    // user hears nothing); a toast that paints the live node itself instead of the one announcer.
    await bootReady();
    server(1000);
    seedDispatchFixture();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const live = uif4WatchLive();
    H.gate = uif4Rejected(UIF4_BOOM);
    await handlerOf(view, handler)(...args);
    H.gate = null;
    for (let t = 1050; t <= 3000; t += 50) frame(t);
    expect(live.some((w) => w.includes(UIF4_BOOM))).toBe(true);
  });

  it('UIF4.5 a train rejection that settles after its frame was left paints no box line and lands on #toast', async () => {
    // WRONG IMPL KILLED: a late settle that paints the left frame's line anyway (the line sink
    // returned false and the report ignored it); one that drops the report when the sink refuses
    // (silent); one that falls back to #status instead of the toast.
    await bootReady();
    server(1000);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    let open = true;
    const painted: string[] = [];
    const sink = (message: string): boolean => {
      if (!open) return false;
      painted.push(message);
      return true;
    };
    for (const name of ['BoxView', 'RaisingView']) {
      (stubView(name) as unknown as { feedbackLine: () => typeof sink }).feedbackLine = () => sink;
    }
    const issue: { command: unknown } = {
      command: { kind: 'train', monsterId: 71n, foodItemId: 44 },
    };
    swapAdapter('menuView', commandAdapter(issue));
    openMenuAtWorld(1010);
    let rejectTrain: (err: unknown) => void = () => undefined;
    H.gate = new Promise<void>((_resolve, reject) => {
      rejectTrain = reject;
    });
    H.calls = [];
    await pageUp(1100);
    expect(H.calls, 'precondition: the train is in flight').toEqual([
      { name: 'train', args: { monsterId: 71n, foodItemId: 44 } },
    ]);
    open = false; // the Monsters frame is closed before the reducer settles
    rejectTrain(uif4SenderError(UIF4_BOOM));
    H.gate = null;
    await flush();
    expect(painted, 'the left frame paints nothing').toEqual([]);
    expect(toastText(), 'the toast carries the reason').toContain(UIF4_BOOM);
    expect(statusText(), 'and the status line stays empty').toBe('');
  });

  // ------------------------------------------------------------------------------------------
  // Round 5: every remaining sendGuarded site lands on the toast, and the toast ticks anywhere.
  // ------------------------------------------------------------------------------------------

  /** Open the menu at the world with a stand-in that issues `command` on LB; returns the issuer. */
  function menuIssuing(command: unknown): { command: unknown } {
    const issue: { command: unknown } = { command };
    swapAdapter('menuView', commandAdapter(issue));
    openMenuAtWorld(1010);
    return issue;
  }

  /** A rejected send for each site, driven through the surface that reaches it. */
  const siteRows: ReadonlyArray<{
    readonly label: string;
    readonly reducer: string;
    readonly run: () => Promise<unknown>;
  }> = [
    {
      label: 'healParty with a locationId',
      reducer: 'healParty',
      run: async () => {
        menuIssuing({ kind: 'healParty', locationId: 9 });
        await pageUp(1100);
      },
    },
    {
      label: 'pvp accept',
      reducer: 'acceptChallenge',
      run: async () => {
        await handlerOf('PvpView', 'onAccept')(91n);
      },
    },
    {
      label: 'pvp decline',
      reducer: 'declineChallenge',
      run: async () => {
        await handlerOf('PvpView', 'onDecline')(92n);
      },
    },
    {
      label: 'pvp cancel',
      reducer: 'cancelChallenge',
      run: async () => {
        await handlerOf('PvpView', 'onCancel')(93n);
      },
    },
    {
      label: 'pvp challenge',
      reducer: 'challengePvp',
      run: async () => {
        menuIssuing({ kind: 'challenge', targetIdentity: OTHER_IDENTITY, partySize: 1 });
        await pageUp(1100);
      },
    },
    {
      label: 'submitQueue',
      reducer: 'submitQueue',
      run: async () => {
        menuIssuing({ kind: 'submitQueue', battleId: 101n, unitId: 1, entries: [] });
        await pageUp(1100);
      },
    },
    {
      label: 'cancelQueue',
      reducer: 'cancelQueue',
      run: async () => {
        menuIssuing({ kind: 'cancelQueue', battleId: 101n, unitId: 1 });
        await pageUp(1100);
      },
    },
    {
      label: 'forfeit',
      reducer: 'forfeit',
      run: async () => {
        menuIssuing({ kind: 'forfeit', battleId: 101n });
        await pageUp(1100);
      },
    },
    {
      label: 'deployUnits',
      reducer: 'deployUnits',
      run: async () => {
        menuIssuing({
          kind: 'deployUnits',
          battleId: 101n,
          picks: [{ monsterId: 51n, slot: 0 }] as never,
        });
        await pageUp(1100);
      },
    },
    {
      label: 'advanceDialogue',
      reducer: 'advanceDialogue',
      run: async () => {
        // ts-6b-5 (named intentional change): the REAL rendered choice button of the shipped
        // `elder_oak_talk` greeting ("I seek a quest."), clicked past its 600 ms reveal (the click
        // is a seek + A through the dialogue screen); it was a fake `<button data-choice-idx>`.
        seedNpcs(1010);
        startElderConversation(1020);
        clickDialogueChoice(0, 1800);
        await flush();
      },
    },
    {
      label: 'dismissDialogue',
      reducer: 'dismissDialogue',
      run: async () => {
        seedNpcs(1010);
        startConversation(1020);
        const issue: { command: unknown } = { command: { kind: 'dismissDialogue' } };
        swapAdapter('dialogueView', commandAdapter(issue));
        await pageUp(1100);
      },
    },
    // ts-3 (E): the four session sends go through sendGuarded; a rejection is a `trade-rejected`
    // toast carrying the server's reason (SEND_REJECT_KIND trade-open / trade-offer /
    // trade-confirm / trade-cancel).
    {
      label: 'openTradeSession',
      reducer: 'openTradeSession',
      run: async () => {
        menuIssuing({ kind: 'openTradeSession', partnerIdentity: OTHER_IDENTITY });
        await pageUp(1100);
      },
    },
    {
      label: 'setTradeOffer',
      reducer: 'setTradeOffer',
      run: async () => {
        menuIssuing({
          kind: 'setTradeOffer',
          sessionId: 41n,
          monsterIds: [51n],
          items: [],
          currency: 5n,
        });
        await pageUp(1100);
      },
    },
    {
      label: 'confirmTradeSession',
      reducer: 'confirmTradeSession',
      run: async () => {
        menuIssuing({ kind: 'confirmTradeSession', sessionId: 41n, revision: 2n });
        await pageUp(1100);
      },
    },
    {
      label: 'cancelTradeSession',
      reducer: 'cancelTradeSession',
      run: async () => {
        menuIssuing({ kind: 'cancelTradeSession', sessionId: 41n });
        await pageUp(1100);
      },
    },
    // ackEvolutionNotices is UNREACHABLE here, named and not skipped silently: its only caller is
    // the evolution-notice banner's acknowledge control, which needs a pending_evolution_notice row
    // and the banner's own click path, neither of which this harness's stand-in views expose.
  ];

  it.each(
    siteRows,
  )('UIF4.5 a rejected $label send lands on #toast and leaves #status empty', async (row) => {
    // WRONG IMPL KILLED: a SEND_REJECT_KIND entry mapped to a HINT kind (for example
    // `heal: 'connect-failure'`): the rejection would paint #status (under any open frame) and
    // persist as a standing hint instead of a timed toast. One row per sendGuarded site, so a
    // single wrong entry fails exactly its own row.
    await bootReady();
    server(1000);
    seedDispatchFixture();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    H.calls = [];
    H.gate = uif4Rejected(UIF4_BOOM);
    await row.run();
    H.gate = null;
    await flush();
    expect(
      H.calls.map((c) => c.name),
      `precondition: ${row.label} reached its reducer`,
    ).toContain(row.reducer);
    expect(toastText(), 'the toast carries the reason').toContain(UIF4_BOOM);
    expect(statusText(), 'the status line stays empty').toBe('');
  });

  it.each([
    ['the main menu is open', false],
    ['a battle is the base', true],
  ] as const)('UIF4.2 a toast raised while %s is visible one ms before TOAST_MS and hidden at TOAST_MS', async (_name, atBattle) => {
    // WRONG IMPL KILLED: a toast tick that runs only at the world base (`contextStack.length === 1`):
    // under an open menu or a battle base the toast would never expire. Raised with a refused or
    // unavailable command so the toast is real (a box-slot move into a full party: the party-full
    // toast at the world, the battle's refusal over a battle base; neither sends); the expiry is
    // bracketed on the 5 ms the press spans, so it is sound whichever of the press's two events the
    // command ran on.
    await bootReady();
    server(1000);
    for (const [id, slot] of [
      [41n, 0],
      [42n, 1],
      [43n, 2],
      [44n, 255],
    ] as const) {
      opts.store.upsertMonster(monster(id, slot));
    }
    const fullParty = { kind: 'setPartySlot', monsterId: 44n, slot: -1 };
    if (atBattle) {
      putBattle(BATTLE_ID, 1100);
      // The stand-in is swapped BEFORE the menu opens (the frame's adapter state starts from it).
      const issue: { command: unknown } = { command: fullParty };
      swapAdapter('menuView', commandAdapter(issue));
      press('Escape', 1200);
      expect(stackNow(), 'precondition: the menu is open over a battle base').toEqual([
        { kind: 'battle', battleId: '101' },
        { kind: 'screen', id: 'menuView', overBattle: '101' },
      ]);
    } else {
      menuIssuing(fullParty);
      expect(stackNow(), 'precondition: the menu is open').toEqual([
        WORLD_FRAME,
        screenFrame('menuView'),
      ]);
    }
    const expectedToast = atBattle
      ? i18n.t('menu.disabled.inBattle')
      : i18n.t('chrome.status.partyFull');
    H.calls = [];
    await pageUp(2000);
    expect(H.calls, 'neither state sends a reducer').toEqual([]);
    expect(toastText(), 'precondition: the state`s own toast is up').toBe(expectedToast);
    frame(2000 + TOAST_MS - 1);
    expect(toastText(), 'still visible one ms before TOAST_MS').toBe(expectedToast);
    frame(2005 + TOAST_MS);
    expect(toastText(), 'hidden once TOAST_MS has elapsed').toBe('');
  });
});

// ==========================================================================================
// uif-4b: every toast-kind settle of a per-view action is announced once (UIF4B.4)
// ==========================================================================================
//
// Same harness and the uif-4 live-region watcher (`uif4WatchLive`: it records every write to
// #a11y-live's textContent). The actions below are the shop and rename callbacks; each ends in a
// toast through the one seam, and the toast is queued for the live region exactly once. The
// texts are pairwise distinct on purpose: a repeated identical text is
// deduped by the live region by design (R-uif-4-REPEATSAY), so distinct texts are the only fair way
// to count one announcement per toast.

describe('main.ts per-view settles are announced through the live region once (runtime, uif-4b)', {
  sequential: true,
}, () => {
  afterEach(teardownBoot);

  it('UIF4B.4 each of the three shop and rename settles reaches #a11y-live exactly once, with its own text', async () => {
    // The trade session arms raise no success toast, so the per-view settles are the shop's two and
    // the rename's one.
    // WRONG IMPL KILLED: a toast painted but never queued for the live region (a screen-reader user
    // hears nothing), a settle announced twice (the toast AND a view line, or a repeated queue), a
    // settle announced as a different text than the one shown, and one that paints the live node
    // itself instead of the one announcer.
    await bootReady();
    server(1000);
    const live = uif4WatchLive();
    const line = (key: string): string => i18n.t(key as never);
    const cases: ReadonlyArray<readonly [string, string, readonly unknown[], string]> = [
      ['ShopView', 'onBuy', [11, 22], enBoughtCount(1)],
      ['ShopView', 'onSell', [23], enSoldCount(1)],
      ['RenameView', 'onSubmit', ['Zed'], line('chrome.rename.updated')],
    ];
    expect(new Set(cases.map((c) => c[3])).size, 'ANTI-VACUITY: three distinct texts').toBe(3);
    let base = 1100;
    for (const [view, name, args, text] of cases) {
      await handlerOf(view, name)(...args);
      await flush();
      expect(toastText(), `${view}.${name}: the toast shows it`).toBe(text);
      for (let k = 1; k <= 30; k += 1) frame(base + k * 50);
      base += 2000;
      expect(
        live.filter((w) => w.includes(text)),
        `${view}.${name}: announced exactly once`,
      ).toHaveLength(1);
    }
  });

  it('UIF4B.4 a rejected and a frozen settle are announced once each too, with their own texts', async () => {
    // WRONG IMPL KILLED: only the success arm queued for the live region (a rejection or a dead link
    // is shown but never spoken: the player who most needs to hear it does not).
    await bootReady();
    server(1000);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const live = uif4WatchLive();

    H.gate = uif4Rejected('zz-shop-refused');
    await handlerOf('ShopView', 'onBuy')(11, 22);
    H.gate = null;
    await flush();
    for (let k = 1; k <= 30; k += 1) frame(1100 + k * 50);
    expect(
      live.filter((w) => w.includes('zz-shop-refused')),
      'the rejection is announced once',
    ).toHaveLength(1);

    H.frozen = true;
    await handlerOf('RenameView', 'onSubmit')('Zed');
    for (let k = 1; k <= 30; k += 1) frame(3100 + k * 50);
    const disconnected = i18n.t('chrome.feedback.disconnected');
    expect(toastText(), 'the frozen link shows the disconnected line').toBe(disconnected);
    expect(
      live.filter((w) => w.includes(disconnected)),
      'and announces it once',
    ).toHaveLength(1);
  });
});

// ==========================================================================================
// ctl-7c: a screen adapter's heal command (CTL7C.3) and the views the shell lends (CTL7C.2)
// ==========================================================================================
//
// Same harness, one fresh main.ts per case. The adapter table main.ts hands its screen host is the
// module mock's mutable copy (`H.adapters`), so a case swaps a frame's adapter for a stand-in. The
// command cases drive a REAL key (PageUp, which the router hands the top frame as LB) through the
// router into a stand-in on the main menu and read the reducer call its command reached: the main
// menu is the one frame the player can open at the world AND over an Ongoing battle. The view
// case reads which view instance each frame's paint was lent.

/** Swap one frame's adapter for this boot; afterEach (the `restorers` drain) puts it back. */
function swapAdapter(id: string, adapter: unknown): void {
  const previous = H.adapters[id];
  H.adapters[id] = adapter;
  restorers.push(() => {
    H.adapters[id] = previous;
  });
}

/** A keydown at `t` at the window and its keyup 5 ms later; returns the keydown. */
function press(code: string, t: number): KeyboardEvent {
  clock.t = t;
  const down = new KeyboardEvent('keydown', { code, bubbles: true, cancelable: true });
  window.dispatchEvent(down);
  clock.t = t + 5;
  window.dispatchEvent(new KeyboardEvent('keyup', { code, bubbles: true, cancelable: true }));
  return down;
}

/** The whole context stack, base first, through the read-only `__game()` DEV hook. */
const stackNow = (): unknown[] =>
  (window as unknown as { __game: () => { stack: unknown[] } }).__game().stack;

interface Pressed {
  readonly button: string;
  readonly repeat: boolean;
}

/** A stand-in adapter that answers LB (PageUp) with whatever `issue.command` holds now, and B /
 *  Start as the legacy adapter does (so its frame still closes). */
function commandAdapter(issue: { command: unknown }): unknown {
  return {
    viewModel: () => undefined,
    init: () => undefined,
    onButton: (_vm: unknown, state: unknown, btn: Pressed) => {
      if (btn.repeat) return { state, result: 'consumed' };
      if (btn.button === 'LB') return { state, result: issue.command };
      if (btn.button === 'B') return { state, result: { kind: 'pop' } };
      if (btn.button === 'Start') return { state, result: { kind: 'popToBase' } };
      return { state, result: 'unhandled' };
    },
  };
}

/** Open the main menu over the world with M and assert it is the one frame. */
function openMenuAtWorld(t: number): void {
  press('KeyM', t);
  expect(stackNow(), 'precondition: the menu is the one frame over the world').toEqual([
    { kind: 'world' },
    { kind: 'screen', id: 'menuView' },
  ]);
}

/** Send the menu's stand-in one PageUp and let the reducer promise settle; returns the keydown. */
async function pageUp(t: number): Promise<KeyboardEvent> {
  const down = press('PageUp', t);
  await flush();
  return down;
}

/** The recording stand-in view classes main.ts constructs, by the frame id each one backs. */
const STAND_IN_CLASS: Readonly<Record<string, string>> = {
  boxView: 'BoxView',
  raisingView: 'RaisingView',
  evolutionView: 'EvolutionView',
  shopView: 'ShopView',
  tradeView: 'TradeView',
  pvpView: 'PvpView',
  // uif-16b (named intentional change): 10 -> 8 rows: claimView, privacyView and renameView left
  // (they are sections of the one Profile frame, no frame ids of their own), profileView joined.
  profileView: 'ProfileView',
  // ts-3 (named intentional change): the `tradeProposeView: 'TradeProposeView'` row leaves with the
  // wizard's stand-in; `tradeSessionView` is a REAL view here (CTL7C-2's real openers).
};

/** A stand-in adapter for `id` that records the view each paint is lent, consumes every button
 *  but Start, and answers Start with popToBase (so its frame closes). */
function paintingAdapter(id: string, paints: Array<{ id: string; view: unknown }>): unknown {
  return {
    viewModel: () => undefined,
    init: () => undefined,
    onButton: (_vm: unknown, state: unknown, btn: Pressed) => ({
      state,
      result: btn.button === 'Start' && !btn.repeat ? { kind: 'popToBase' } : 'consumed',
    }),
    paint: (view: unknown) => {
      paints.push({ id, view });
    },
  };
}

const GUIDE_ENTITY = 11n;
const HEALER_ENTITY = 12n;

/** A dialogue NPC one tile east of the player and a healer on the player's own tile, in one batch
 *  at clock `t`. (ctl-10a: which of them A interacts with is the stubbed wasm rule's answer, see
 *  `useNpcRule`; T no longer interacts.) */
function seedNpcs(t: number): void {
  for (const [entityId, npcId, tileX, interaction] of [
    [GUIDE_ENTITY, 'guide', 3, { kind: 'dialogue' }],
    [HEALER_ENTITY, 'healer', 2, { kind: 'heal', locationId: 1 }],
  ] as const) {
    opts.store.upsertNpc({
      entityId,
      npcId,
      zoneId: 0,
      homeX: tileX,
      homeY: 6,
      wanderRadius: 0,
      dialogueTreeId: 'no-such-tree',
      interaction,
    } as never);
    opts.store.upsertCharacter(
      {
        entityId,
        zoneId: 0,
        tileX,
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
  }
  server(t);
}

describe('main.ts screen-host commands and views (runtime, ctl-7c)', { sequential: true }, () => {
  afterEach(() => {
    for (const r of recorded) r.target.removeEventListener(r.type, r.handler, r.options);
    recorded = [];
    while (restorers.length > 0) restorers.pop()?.();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    raf.cb = null;
    H.gate = null;
    H.frozen = false;
    window.history.replaceState(null, '', '/');
    document.body.replaceChildren();
  });

  it('CTL7C-3-PRESENT: a screen command healParty with a locationId sends exactly that id: 9 while the store`s first pad is 7, 0 as 0, and 9 with no pad loaded at all (with no report); at a battle base it is refused with the battle reason', async () => {
    // WRONG IMPL KILLED: a healParty arm that ignores the locationId and sends the store's
    // first pad (B13: a heal screen bound to one location would heal at another), a `||` fallback
    // (0 is a present id: it would be replaced by the first pad), an arm still gated on a loaded
    // pad (nothing sent for a location the screen knows), an arm that rewrites the argument shape,
    // and one that skips the battle policy (a heal sent at a battle base). The toast is timed, so
    // it is cleared before each read that expects nothing.
    await bootReady();
    server(1000);
    const status = document.getElementById('status');
    if (status === null) throw new Error('#status must exist once booted');
    const issue: { command: unknown } = { command: { kind: 'healParty', locationId: 9 } };
    swapAdapter('menuView', commandAdapter(issue));
    openMenuAtWorld(1010);

    // A present id with no pad loaded is sent, and nothing is reported.
    H.calls = [];
    status.textContent = '';
    clearToast();
    const sent = await pageUp(1200);
    expect(sent.defaultPrevented, 'the routed press is consumed').toBe(true);
    expect(H.calls, 'the present id is sent with no pad loaded').toEqual([
      { name: 'healParty', args: { locationId: 9 } },
    ]);
    expect(toastText(), 'and nothing is reported').toBe('');

    // Pads 7 and 9 loaded, 7 first: the present id wins over the store's first pad.
    seedDispatchFixture();
    server(1300);
    expect(stackNow(), 'precondition: the menu survived the batch').toEqual([
      { kind: 'world' },
      { kind: 'screen', id: 'menuView' },
    ]);
    H.calls = [];
    await pageUp(1400);
    expect(H.calls, 'the present id, not the first pad').toEqual([
      { name: 'healParty', args: { locationId: 9 } },
    ]);

    // 0 is a present id.
    issue.command = { kind: 'healParty', locationId: 0 };
    H.calls = [];
    await pageUp(1500);
    expect(H.calls, 'locationId 0 is sent as 0').toEqual([
      { name: 'healParty', args: { locationId: 0 } },
    ]);

    // At a battle base the heal is refused with the battle's reason.
    press('Escape', 1700);
    expect(stackNow(), 'precondition: Start closed the menu').toEqual([{ kind: 'world' }]);
    putBattle(BATTLE_ID, 1800);
    expect(stackBase(), 'precondition: the base is the battle').toEqual({
      kind: 'battle',
      battleId: '101',
    });
    press('Escape', 1900);
    expect(stackNow(), 'precondition: Start opened the menu over the battle').toEqual([
      { kind: 'battle', battleId: '101' },
      { kind: 'screen', id: 'menuView', overBattle: '101' },
    ]);
    const reason = i18n.t('menu.disabled.inBattle');
    let t = 2000;
    for (const command of [
      { kind: 'healParty', locationId: 9 },
      { kind: 'healParty', locationId: 0 },
    ]) {
      const label = JSON.stringify(command);
      issue.command = command;
      H.calls = [];
      status.textContent = '';
      clearToast();
      await pageUp(t);
      t += 100;
      expect(H.calls, `${label}: at a battle base it reaches no reducer`).toEqual([]);
      expect(toastText(), `${label}: and shows the battle's reason`).toBe(reason);
    }
  });

  it('CTL7C-3-LOCATIONID-REQUIRED: a healParty command lacking its locationId is a type error (the command carries the bound pad`s id)', () => {
    // WRONG IMPL KILLED: a Command whose healParty arm keeps `locationId` optional (an absent-id
    // branch stays representable).
    // @ts-expect-error locationId is required
    const _absent: Command = { kind: 'healParty' };
    expect(_absent.kind).toBe('healParty');
  });

  it('QF9-3-BOOT-CARE-TRAIN-COMMANDS: the care and train screen commands (the Monsters sheet`s and the Bag`s, no longer any view callback) send exactly their reducer with exactly their arguments at the world, and a battle base refuses both with its reason and sends nothing', async () => {
    // WRONG IMPL KILLED: a dispatch whose care or train arm lived only behind the deleted RaisingView
    // callbacks (the screen commands would reach nothing: the Monsters sheet's Care and the Bag's
    // Feed would be dead buttons); care and train wired to each other's reducer or with swapped
    // fields (monsterId and foodItemId carry distinct non-zero values); a field forced to 0 or
    // dropped; and a battle policy that stopped refusing them once the view callbacks, the only
    // rows that pinned that refusal, were deleted.
    await bootReady();
    server(1000);
    const status = document.getElementById('status');
    if (status === null) throw new Error('#status must exist once booted');
    const issue: { command: unknown } = { command: { kind: 'care', monsterId: 72n } };
    swapAdapter('menuView', commandAdapter(issue));
    openMenuAtWorld(1010);

    const commands: ReadonlyArray<readonly [string, unknown, { name: string; args: unknown }]> = [
      ['care', { kind: 'care', monsterId: 72n }, { name: 'care', args: { monsterId: 72n } }],
      [
        'train',
        { kind: 'train', monsterId: 71n, foodItemId: 44 },
        { name: 'train', args: { monsterId: 71n, foodItemId: 44 } },
      ],
    ];
    let t = 1100;
    for (const [label, command, expected] of commands) {
      issue.command = command;
      H.calls = [];
      status.textContent = '';
      const sent = await pageUp(t);
      t += 100;
      expect(sent.defaultPrevented, `${label}: the routed press is consumed`).toBe(true);
      expect(H.calls, `${label}: at the world it reaches exactly its reducer`).toEqual([expected]);
    }

    // At a battle base both are refused like every other not-battle-safe command.
    press('Escape', t);
    expect(stackNow(), 'precondition: Start closed the menu').toEqual([{ kind: 'world' }]);
    putBattle(BATTLE_ID, t + 100);
    press('Escape', t + 200);
    expect(stackNow(), 'precondition: Start opened the menu over the battle').toEqual([
      { kind: 'battle', battleId: '101' },
      { kind: 'screen', id: 'menuView', overBattle: '101' },
    ]);
    const reason = i18n.t('menu.disabled.inBattle');
    t += 300;
    for (const [label, command] of commands) {
      issue.command = command;
      H.calls = [];
      status.textContent = '';
      clearToast();
      await pageUp(t);
      t += 100;
      expect(H.calls, `${label}: at a battle base it reaches no reducer`).toEqual([]);
      expect(toastText(), `${label}: and shows the battle's reason`).toBe(reason);
    }
  });

  it('CTL7C-2-BOOT-VIEWS: every frame id lends ITS OWN view instance to its adapter`s paint: each of the nine recorded stand-in views that back a frame, the real dialogue, quest log, heal, help and menu views, and the Social frame`s composite over the trade and pvp stand-ins and the real leaderboard, each shown alone and sent one routed button', async () => {
    // WRONG IMPL KILLED: a view-lending table with a copy-pasted sibling thunk (`raisingView:
    // () => boxView` type-checks, and the raising screen's state would be painted into the box),
    // one that lends every frame the same view, one that lends a view the shell did not build
    // (a fresh instance, never shown), and one that lends nothing (no paint at all).
    // INTENTIONAL CHANGE (ctl-8s, CTL8S.3): the trade, pvp and leaderboard overlays are no longer
    // frames of their own: they are the panels of the ONE Social frame (`social`), whose adapter is
    // lent a composite naming the three view instances. Was: the trade and pvp stand-ins and the
    // real leaderboard were each driven as their own frame. Every other frame id's case is as it
    // was, and the closing anti-vacuity check now lists `social` in place of the three panels.
    // ctl-10a: T retired — the heal frame opens through A (Enter) with the stubbed wasm interact
    // rule naming the healer; its opener below was KeyT. Nothing else in this case changes.
    // INTENTIONAL CHANGE (ctl-12b, CTL12B.1): the new `controlsView` frame id joins OVERLAY_IDS, so
    // it must lend ITS OWN view too (the closing anti-vacuity check lists every frame id). It is a
    // constructed REAL view (ui/controlsView.ts builds its shell, as privacyView does; no stand-in
    // replaces it here), opened by its one real path: Start (M), the cursor to Controls (a root
    // row since uif-15c), A, so it opens over the main menu. It joins the real-view openers below and
    // the `real` class table; every other frame id's case is as it was.
    await bootReady();
    useNpcRule(HEALER_ENTITY);
    server(1000);
    seedNpcs(1010);
    // Imported AFTER the boot: the very classes main.ts constructed its views from.
    const real: Readonly<Record<string, unknown>> = {
      dialogueView: (await import('./ui/dialogueView')).DialogueView,
      questLogView: (await import('./ui/questLogView')).QuestLogView,
      healView: (await import('./ui/healView')).HealView,
      leaderboardView: (await import('./ui/leaderboardView')).LeaderboardView,
      helpView: (await import('./ui/helpView')).HelpView,
      menuView: (await import('./ui/menuView')).MenuView,
      controlsView: (await import('./ui/controlsView')).ControlsView,
      tradeSessionView: (await import('./ui/tradeSessionView')).TradeSessionView,
    };
    const paints: Array<{ id: string; view: unknown }> = [];
    /** The Social frame's three panels (ctl-8s): never frames of their own. HARD-CODED. */
    const PANELS: readonly string[] = ['tradeView', 'pvpView', 'leaderboardView'];
    // ts-6b-5: the real dialogue adapter is kept (the shop opener clicks the real Shop button).
    const realDialogue = H.adapters.dialogueView;
    for (const id of [...OVERLAY_IDS, 'social']) swapAdapter(id, paintingAdapter(id, paints));
    const standInDialogue = H.adapters.dialogueView;
    /** The paints one routed button (PageUp = LB) to the top frame produced. */
    const paintsOfOnePress = (t: number): Array<{ id: string; view: unknown }> => {
      paints.length = 0;
      press('PageUp', t);
      return [...paints];
    };
    const covered: string[] = [];
    let t = 1100;

    // The stand-ins that back a frame: each opened by its REAL path (the stand-in's own show() sets
    // its flag), closed by its adapter's Start. ctl-8s: the trade and pvp stand-ins are Social
    // panels, driven below.
    // so-2 (named intentional change, SO2.3): each stand-in was shown alone by flipping its own flag
    // (`view.visible = true`) and adopted by the next sync's mirror. Under so-2 a player view shown
    // off every open path is never a frame, so each opens through its real path: an accelerator, a
    // menu walk, the greet-then-shop click, the claim accelerator or the face-to-face Trade, and
    // the frames the menu opens carry `menuView` beneath them. The battle view stays a server-owned
    // overlay the mirror still adopts, so it keeps its flag. The evolution view has NO open path in
    // main.ts: it is pinned below as never a frame, and drops out of the lent-view roster.
    const standIns: ReadonlyArray<{
      readonly id: string;
      readonly beneath?: readonly string[];
      readonly open: (at: number) => void;
    }> = [
      { id: 'boxView', beneath: ['menuView'], open: (at) => void press('KeyB', at) },
      // bt-17 (named intentional change, BT17.1): the 'battleView' stand-in row is removed with the
      // 1v1 view. The battle frame's lent view is the deploy panel or the tactical shell (the results
      // panel takes no ops), proven at runtime by BT12-2-BOOT-DEPLOY (A on the lent deploy panel
      // sends deploy_units) and BT12-1-BOOT-ACTIVE-SHELL (Start on the lent shell sends End Turn).
      { id: 'raisingView', beneath: ['menuView'], open: (at) => void press('KeyI', at) },
      {
        id: 'shopView',
        open: (at) => {
          // ts-6b-5 (named intentional change): the click is a seek + A through the REAL dialogue
          // adapter (this case's painting stand-in for `dialogueView` would swallow the A), so the
          // real one is put back for the open and the stand-in after it; the Shop click is past the
          // reveal (+700, was +10).
          swapAdapter('dialogueView', realDialogue);
          startConversation(at, 1);
          clickShop(at + 700, '1');
          endConversation(at + 710);
          swapAdapter('dialogueView', standInDialogue);
        },
      },
      // uif-16b (named intentional change): 7 -> 5 stand-in rows. The claimView (KeyC), privacyView
      // (Profile > Privacy) and renameView (KeyN) rows left with those frame ids; the ONE Profile
      // frame joined, opened by its menu leaf (Start, the cursor to Profile, ONE A) over the main
      // menu, and its adapter is lent the ProfileView main.ts built (the three sections are inside
      // it, never lent on their own).
      { id: 'profileView', beneath: ['menuView'], open: (at) => so2WalkMenu(['profile'], at) },
      // ts-3 (named intentional change): the `tradeProposeView` stand-in row moves to the REAL
      // openers below as `tradeSessionView` (the editor is not replaced in this file).
    ];
    const evolution = stubView('EvolutionView');
    evolution.visible = true;
    expect(
      paintsOfOnePress(t),
      'evolutionView: shown off every open path, it is not a frame: nothing is lent or painted',
    ).toEqual([]);
    frame(t + 10);
    expect(stackNow(), 'evolutionView: and the stack stays the bare world').toEqual([
      { kind: 'world' },
    ]);
    evolution.visible = false;
    t += 100;
    for (const o of standIns) {
      const cls = STAND_IN_CLASS[o.id] as string;
      const view = H.views[cls];
      if (view === undefined) throw new Error(`${cls} was never constructed by main.ts`);
      expect(stackNow(), `${o.id}: precondition: the bare world`).toEqual([{ kind: 'world' }]);
      o.open(t);
      expect(stackNow(), `${o.id}: precondition: opened over the world`).toEqual([
        { kind: 'world' },
        ...(o.beneath ?? []).map((id) => ({ kind: 'screen', id })),
        { kind: 'screen', id: o.id },
      ]);
      const painted = paintsOfOnePress(t + 200);
      expect(
        painted.map((p) => p.id),
        `${o.id}: one paint, by ${o.id}'s own adapter`,
      ).toEqual([o.id]);
      expect(painted[0]?.view, `${o.id}: into ${cls}, the view main.ts built for ${o.id}`).toBe(
        view,
      );
      press('Escape', t + 250);
      expect(view.visible, `${o.id}: Start closed it`).toBe(false);
      expect(stackNow(), `${o.id}: the bare world again`).toEqual([{ kind: 'world' }]);
      covered.push(o.id);
      t += 400;
    }
    // The face-to-face Trade installed its own interaction rule: put the healer's back (the heal
    // opener below), and bump the batch so the interaction memo is read afresh.
    useNpcRule(HEALER_ENTITY);
    server(t);
    t += 100;

    // The five real views that back a frame, each opened by its own real path and closed again
    // (ctl-8s: the leaderboard is the Social frame's Rankings panel, driven below).
    // ctl-11a: the quest log is opened by J (Q is LB now), and J opens it over the main menu, so its
    // `beneath` names the frame under it; every other opener is alone over the world as before.
    const openers: ReadonlyArray<{
      readonly id: string;
      readonly beneath?: readonly string[];
      readonly open: (at: number) => void;
      readonly close: (at: number) => void;
    }> = [
      {
        id: 'questLogView',
        beneath: ['menuView'],
        open: (at) => void press('KeyJ', at),
        close: (at) => void press('Escape', at),
      },
      {
        id: 'helpView',
        open: (at) => void press('KeyR', at),
        close: (at) => void press('Escape', at),
      },
      {
        id: 'menuView',
        open: (at) => void press('KeyM', at),
        close: (at) => void press('Escape', at),
      },
      {
        id: 'healView',
        open: (at) => void press('Enter', at),
        close: (at) => void press('Escape', at),
      },
      {
        id: 'dialogueView',
        open: (at) => {
          opts.store.upsertConversation({
            ownerIdentity: H.identity,
            npcEntityId: GUIDE_ENTITY,
            currentNodeId: 'start',
          });
          server(at);
        },
        close: (at) => {
          opts.store.removeConversation(H.identity);
          server(at);
        },
      },
      // ctl-12b: Controls, through the real menu (the menu's own nav drives the cursor:
      // its adapter here is a painting stand-in without `nav`, so the router's menu path does).
      // uif-15c (named intentional change, UIF15C.1): Controls is a root row; the walk is Down to
      // it (8 presses at most), then A. Was: Down to Options, A, Down onto Controls, A.
      {
        id: 'controlsView',
        beneath: ['menuView'],
        open: (at) => {
          press('KeyM', at);
          for (let i = 1; i <= 8 && menuCursorNow() !== 'controls'; i += 1) {
            press('ArrowDown', at + i);
          }
          press('Enter', at + 9);
        },
        close: (at) => void press('Escape', at),
      },
      // ts-3 (named intentional change, the Strangler rename): the session editor, opened by its
      // one real path — A on the faced player, A on Trade — over an existing session with that
      // player (so no reducer is waited on). LAST: it installs its own interaction rule.
      {
        id: 'tradeSessionView',
        open: (at) => {
          opts.store.reconcileTradeSessionsFromView([tsSession(77n, H.identity, OTHER_IDENTITY)]);
          tsFacePartner(at);
          tsPressTrade(at);
        },
        close: (at) => void press('Escape', at),
      },
    ];
    for (const o of openers) {
      expect(stackNow(), `${o.id}: precondition: the bare world`).toEqual([{ kind: 'world' }]);
      o.open(t);
      expect(stackNow(), `${o.id}: precondition: opened over the world`).toEqual([
        { kind: 'world' },
        ...(o.beneath ?? []).map((id) => ({ kind: 'screen', id })),
        { kind: 'screen', id: o.id },
      ]);
      const painted = paintsOfOnePress(t + 10);
      expect(
        painted.map((p) => p.id),
        `${o.id}: one paint, by ${o.id}'s own adapter`,
      ).toEqual([o.id]);
      const view = painted[0]?.view;
      expect(view, `${o.id}: into the real view of its own class`).toBeInstanceOf(
        real[o.id] as never,
      );
      expect((view as { visible?: unknown }).visible, `${o.id}: the instance on screen`).toBe(true);
      o.close(t + 50);
      expect(stackNow(), `${o.id}: closed again`).toEqual([{ kind: 'world' }]);
      covered.push(o.id);
      t += 100;
    }

    // ctl-8s: the Social frame, opened by its real path (U), lends its adapter the composite: the
    // trade and pvp stand-ins main.ts built, the real leaderboard view, and one chrome element.
    // ctl-11a: U opens Social over the main menu (Social > Trades), so `menuView` sits beneath it.
    press('KeyU', t);
    expect(stackNow(), 'social: precondition: opened over the main menu').toEqual([
      { kind: 'world' },
      { kind: 'screen', id: 'menuView' },
      { kind: 'screen', id: 'social' },
    ]);
    const socialPainted = paintsOfOnePress(t + 10);
    expect(
      socialPainted.map((p) => p.id),
      'social: one paint, by the Social frame`s own adapter',
    ).toEqual(['social']);
    const composite = socialPainted[0]?.view as SocialFrameView | undefined;
    expect(composite?.trades, 'social: its trades panel is the TradeView main.ts built').toBe(
      H.views.TradeView,
    );
    expect(composite?.challenges, 'social: its challenges panel is the PvpView main.ts built').toBe(
      H.views.PvpView,
    );
    expect(
      composite?.rankings,
      'social: its rankings panel is a real LeaderboardView',
    ).toBeInstanceOf(real.leaderboardView as never);
    expect(composite?.chrome, 'social: one chrome element').toBeInstanceOf(HTMLElement);
    press('Escape', t + 50);
    expect(stackNow(), 'social: closed again').toEqual([{ kind: 'world' }]);
    covered.push('social');

    // so-2: the evolution view has no open path, so it is the one id never lent a view (hand-spelled).
    // bt-17 (named intentional change): `battleView` is excluded too — its lent view is the tactical
    // owner's, proven by BT12-2-BOOT-DEPLOY and BT12-1-BOOT-ACTIVE-SHELL (see the stand-in roster).
    expect([...covered].sort(), 'ANTI-VACUITY: every frame id lent its view').toEqual(
      [
        ...OVERLAY_IDS.filter(
          (id) => !PANELS.includes(id) && id !== 'evolutionView' && id !== 'battleView',
        ),
        'social',
      ].sort(),
    );
  });
});

// ==========================================================================================
// ctl-7c round 2: a store batch and a held D-pad key (red-team survivors M5, M5b)
// ==========================================================================================
//
// A batch whose reconcile DROPS a frame assigns the stack directly (no mirror edge), so the shell
// itself must stop a repeat armed in the dropped frame; a batch that drops nothing must leave a
// running repeat alone. Here the dropped frame is the box stand-in shown by its own flag above
// the menu over a battle (not battle-safe, so the next batch drops it), as the red-team PoC does.

/** A keydown at the window at clock `t` (no keyup: the key stays held). */
function keyDown(code: string, t: number): KeyboardEvent {
  clock.t = t;
  const down = new KeyboardEvent('keydown', { code, bubbles: true, cancelable: true });
  window.dispatchEvent(down);
  return down;
}

/** The keyup of a held key at clock `t`. */
function keyUp(code: string, t: number): void {
  clock.t = t;
  window.dispatchEvent(new KeyboardEvent('keyup', { code, bubbles: true, cancelable: true }));
}

/** The main menu's active entry while it is open, else null (the read-only `__game()` hook). */
const menuCursorNow = (): string | null =>
  (window as unknown as { __game: () => { navActive: string | null } }).__game().navActive;

describe('main.ts store batches and a held key (runtime, ctl-7c)', { sequential: true }, () => {
  afterEach(() => {
    for (const r of recorded) r.target.removeEventListener(r.type, r.handler, r.options);
    recorded = [];
    while (restorers.length > 0) restorers.pop()?.();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    raf.cb = null;
    H.gate = null;
    H.frozen = false;
    window.history.replaceState(null, '', '/');
    document.body.replaceChildren();
  });

  it('CTL7C-1-BOOT-RECONCILE-RESET: a D-pad key held on a nav-capable frame that a store batch drops never repeats into the menu the drop uncovers; a batch that drops nothing leaves a running menu repeat alone', async () => {
    // WRONG IMPL KILLED (M5, M5b): a reconcile drop that does not reset the repeat (the drop raises
    // no mirror edge: the arrow held on the dropped screen walks the menu cursor under it at
    // 10 Hz with no key pressed in the menu), and the over-correction, a reset on EVERY batch (a
    // held arrow in a menu would stall on each store batch, which arrive several times a second
    // in play).
    await bootReady();
    server(1000);
    // so-2 (named intentional change, SO2.3): the dropped nav frame was the box stand-in shown by its
    // own flag above the menu over a battle. No player path opens the box over a battle (the menu
    // disables Monsters there) and a view shown off every open path is never a frame, so the
    // not-battle-safe frame is the CLAIM view, which the auth lifecycle (`onSignInFailed`) opens at
    // any time, over a battle too, stamped and above the stamped menu. Same shape and same drop.
    // uif-16b (named intentional change): the sign-in failure opens the one Profile frame
    // (`profileView`, on Account), so the swapped adapter, the view and the stack ids below are the
    // Profile frame's. Was: claimView / ClaimView.
    const seen: Pressed[] = [];
    swapAdapter('profileView', {
      nav: true,
      viewModel: () => undefined,
      init: () => undefined,
      onButton: (_vm: unknown, state: unknown, btn: Pressed) => {
        seen.push(btn);
        return { state, result: btn.button === 'B' && !btn.repeat ? { kind: 'pop' } : 'consumed' };
      },
    });

    // --- (a) a batch that drops nothing: Down held in the open main menu keeps repeating ------
    openMenuAtWorld(1010);
    expect(menuCursorNow(), 'a, precondition: the menu opens on its first entry').toBe('monsters');
    keyDown('ArrowDown', 1100);
    expect(menuCursorNow(), 'a, precondition: the press moved the cursor').toBe('bag');
    server(1200); // an unrelated store batch: nothing is dropped
    expect(stackNow(), 'a, precondition: the batch dropped nothing').toEqual([
      { kind: 'world' },
      { kind: 'screen', id: 'menuView' },
    ]);
    frame(1449);
    expect(menuCursorNow(), 'a: nothing before +350').toBe('bag');
    frame(1450);
    expect(menuCursorNow(), 'a: the repeat survived the batch').toBe('journal');
    keyUp('ArrowDown', 1460);
    press('Escape', 1500);
    expect(stackNow(), 'a: Start closed the menu').toEqual([{ kind: 'world' }]);

    // --- (b) a batch that drops the frame the key is held on ----------------------------------
    putBattle(BATTLE_ID, 1600);
    press('Escape', 1700);
    expect(stackNow(), 'b, precondition: Start opened the menu over the battle').toEqual([
      { kind: 'battle', battleId: '101' },
      { kind: 'screen', id: 'menuView', overBattle: '101' },
    ]);
    const box = H.views.ProfileView;
    if (box === undefined) throw new Error('ProfileView was never constructed by main.ts');
    // a nav screen that is not battle-safe, above the battle-safe menu
    must(opts.onSignInFailed, 'onSignInFailed')('sign-in failed');
    const held = keyDown('ArrowDown', 1800);
    expect(stackNow(), 'b, precondition: the claim view is a frame above the menu').toEqual([
      { kind: 'battle', battleId: '101' },
      { kind: 'screen', id: 'menuView', overBattle: '101' },
      { kind: 'screen', id: 'profileView', overBattle: '101' },
    ]);
    expect(seen, 'b, precondition: the press reached the claim view').toEqual([
      { button: 'Down', repeat: false },
    ]);
    expect(held.defaultPrevented).toBe(true);
    const cursor = menuCursorNow();
    expect(cursor, 'b, precondition: the covered menu is open').not.toBeNull();

    server(1900); // the batch's reconcile drops the claim view
    expect(stackNow(), 'b, precondition: the batch dropped the claim view').toEqual([
      { kind: 'battle', battleId: '101' },
      { kind: 'screen', id: 'menuView', overBattle: '101' },
    ]);
    expect(box.visible, 'b, precondition: through its own hide').toBe(false);
    for (const t of [2149, 2150, 2250, 2500, 3000]) frame(t);
    expect(menuCursorNow(), 'b: the arrow held on the dropped box never walks the menu').toBe(
      cursor,
    );
    expect(
      seen.filter((b) => b.repeat),
      'b: nor repeats into the dropped box',
    ).toEqual([]);
    keyUp('ArrowDown', 3100);

    // Control: the menu, on top again, moves for a fresh press.
    press('ArrowDown', 3200);
    expect(menuCursorNow(), 'b, control: a fresh press moves the menu').not.toBe(cursor);
  });
});

// ==========================================================================================
// ctl-7d: the screen-context seam (CTL7D.1-.6)
// ==========================================================================================
//
// Same harness and stand-in pattern as ctl-7c: one fresh main.ts per case, one frame's adapter
// swapped for a stand-in, real keys through the real router. A stand-in either reads what an
// adapter can read (`ScreenContext`) on a routed LB (PageUp) press, or issues the command under
// test on it. The shop and heal frames are opened by their REAL paths: the greet-then-shop pick
// over a conversation (the shop opens on the first batch with no conversation) and A at a healer
// the stubbed wasm interact rule names (ctl-10a: it was T beside a healer). The stand-in views'
// own flags show them where a case needs no open path.

/** The `ScreenContext` fields the ctl-7d stand-ins read. Loosely typed on purpose: the context
 *  the shell builds today has none of them, so a read shows `undefined` rather than failing to
 *  build. */
interface CtxRead {
  readonly shopId?: unknown;
  readonly healLocationId?: unknown;
  readonly reduceMotion?: unknown;
  /** ctl-8s (CTL8S.2): the requested Social tab. */
  readonly socialTab?: unknown;
}

/** A stand-in adapter whose view model is `pick(ctx)`, recorded on every routed LB (PageUp) press;
 *  B and Start close its frame as the legacy adapter does. It has no `observe`, so the host builds
 *  its view model only on a button step, and `reads` holds exactly one entry per LB press. */
function readingAdapter(reads: unknown[], pick: (ctx: CtxRead) => unknown): unknown {
  return {
    viewModel: (ctx: CtxRead) => pick(ctx),
    init: () => undefined,
    onButton: (vm: unknown, state: unknown, btn: Pressed) => {
      if (btn.repeat) return { state, result: 'consumed' };
      if (btn.button === 'LB') {
        reads.push(vm);
        return { state, result: 'consumed' };
      }
      if (btn.button === 'B') return { state, result: { kind: 'pop' } };
      if (btn.button === 'Start') return { state, result: { kind: 'popToBase' } };
      return { state, result: 'unhandled' };
    },
  };
}

/** Both bound ids as one read: `[shopId, healLocationId]`. */
const boundIds = (ctx: CtxRead): unknown => [ctx.shopId, ctx.healLocationId];

const WORLD_FRAME = { kind: 'world' } as const;
const screenFrame = (id: string): { kind: 'screen'; id: string } => ({ kind: 'screen', id });

/** ctl-11a: what U, P and L leave on the stack: the one Social frame over the main menu they were
 *  opened through (an accelerator pops to the base and opens its menu path). */
const SOCIAL_OVER_MENU = [WORLD_FRAME, screenFrame('menuView'), screenFrame('social')];

/** The one dismissDialogue call a greet-then-shop pick sends. */
const ONE_DISMISS = [{ name: 'dismissDialogue', args: {} }];

/** The query render/motionPreference.ts asks the browser (A11Y-28: the one matchMedia read). */
const REDUCED_MOTION_QUERY = '(prefers-reduced-motion: reduce)';

const HEALER_A = 21n;
const HEALER_B = 22n;

/** A recorded stand-in view, or a loud failure when main.ts never built it. */
function stubView(name: string): (typeof H.views)[string] {
  const view = H.views[name];
  if (view === undefined) throw new Error(`${name} was never constructed by main.ts`);
  return view;
}

/** One NPC row and its character at (`tileX`, 6), with no flush. */
function placeNpc(
  entityId: bigint,
  npcId: string,
  tileX: number,
  interaction: StoreNpcRow['interaction'],
  t: number,
): void {
  opts.store.upsertNpc({
    entityId,
    npcId,
    zoneId: 0,
    homeX: tileX,
    homeY: 6,
    wanderRadius: 0,
    dialogueTreeId: 'no-such-tree',
    interaction,
  });
  opts.store.upsertCharacter(
    {
      entityId,
      zoneId: 0,
      tileX,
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
}

/** An NPC row and its character leave, with no flush. */
function dropNpc(entityId: bigint): void {
  opts.store.removeNpc(entityId);
  opts.store.removeCharacter(entityId);
}

/** An item definition row; only the name and the sell price matter to the shop lines. */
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

/** The server opens a conversation with the guide, in one batch at clock `t`. ts-6b-5: with a
 *  `shopId` the guide is first re-seeded as that shop's keeper (the real dialogue then renders a
 *  real Shop button for it). */
function startConversation(t: number, shopId?: number): void {
  if (shopId !== undefined) {
    opts.store.upsertNpc({
      entityId: GUIDE_ENTITY,
      npcId: 'guide',
      zoneId: 0,
      homeX: 3,
      homeY: 6,
      wanderRadius: 0,
      dialogueTreeId: 'no-such-tree',
      interaction: { kind: 'shop', shopId },
    } as never);
  }
  opts.store.upsertConversation({
    ownerIdentity: H.identity,
    npcEntityId: GUIDE_ENTITY,
    currentNodeId: 'start',
  });
  server(t);
}

/** ts-6b-5: the server opens a conversation on the shipped `elder_oak_talk` greeting, whose one
 *  real choice (index 0) renders a real button, in one batch at clock `t`. */
function startElderConversation(t: number): void {
  opts.store.upsertNpc({
    entityId: GUIDE_ENTITY,
    npcId: 'guide',
    zoneId: 0,
    homeX: 3,
    homeY: 6,
    wanderRadius: 0,
    dialogueTreeId: 'elder_oak_talk',
    interaction: { kind: 'dialogue' },
  } as never);
  opts.store.upsertConversation({
    ownerIdentity: H.identity,
    npcEntityId: GUIDE_ENTITY,
    currentNodeId: 'greeting',
  });
  server(t);
}

/** ts-6b-5: click the REAL rendered choice button `idx` at clock `t` (a seek + A through the
 *  dialogue screen: `t` is past the node's reveal). */
function clickDialogueChoice(idx: number, t: number): void {
  const button = document.querySelector<HTMLElement>(
    `#dialogue-choices [data-choice-idx="${idx}"]`,
  );
  if (button === null) throw new Error(`fixture: no rendered choice button ${idx}`);
  clock.t = t;
  button.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
}

/** The server ends the conversation, in one batch at clock `t`. */
function endConversation(t: number): void {
  opts.store.removeConversation(H.identity);
  server(t);
}

/** Click the REAL rendered greet-then-shop button at clock `t`. ts-6b-5 (named intentional change):
 *  the click is a seek + A through the REAL dialogue screen, so the conversation was opened with
 *  `startConversation(_, Number(shopId))` (the Shop button carries that id), the dialogue frame
 *  holds the real adapter, and `t` is past the node's 600 ms reveal; it was a fake
 *  `<button data-shop-id>` appended to the overlay. */
function clickShop(t: number, shopId: string): void {
  const button = document.querySelector<HTMLElement>('#dialogue-choices [data-shop-id]');
  if (button === null) throw new Error('fixture: the dialogue rendered no Shop button');
  expect(button.dataset.shopId, 'fixture: the Shop button is the one the caller named').toBe(
    shopId,
  );
  clock.t = t;
  button.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
}

/** Open the main menu at the world, send its stand-in one LB, and close it again with Start. */
async function readAtMenu(t: number): Promise<void> {
  openMenuAtWorld(t);
  await pageUp(t + 10);
  press('Escape', t + 20);
  expect(stackNow(), 'precondition: Start closed the menu').toEqual([WORLD_FRAME]);
}

/** A REAL greet-then-shop open of `shopId` (the conversation, the Shop click, the batch that ends
 *  the conversation), one LB to the shop frame's stand-in, then Start closes it. */
async function openShopAndRead(t: number, shopId: string): Promise<void> {
  const shop = stubView('ShopView');
  startConversation(t, Number(shopId));
  expect(stackNow(), `shop ${shopId}: precondition: the conversation is the one frame`).toEqual([
    WORLD_FRAME,
    screenFrame('dialogueView'),
  ]);
  H.calls = [];
  // ts-6b-5: the Shop click is 700 ms after the node (was 10), and the rest follow it.
  clickShop(t + 700, shopId);
  expect(H.calls, `shop ${shopId}: precondition: the pick sent one dismiss`).toEqual(ONE_DISMISS);
  expect(shop.visible, `shop ${shopId}: precondition: no shop over the conversation`).toBe(false);
  endConversation(t + 710);
  expect(stackNow(), `shop ${shopId}: precondition: the shop frame is the one frame`).toEqual([
    WORLD_FRAME,
    screenFrame('shopView'),
  ]);
  await pageUp(t + 720);
  press('Escape', t + 730);
  expect(stackNow(), `shop ${shopId}: precondition: Start closed the shop`).toEqual([WORLD_FRAME]);
}

/** A at the healer the stubbed rule names opens the heal frame alone, one LB to its stand-in, then
 *  Start closes it. (ctl-10a: T retired — this opener was KeyT.) */
async function healAndRead(t: number, label: string): Promise<void> {
  press('Enter', t);
  expect(stackNow(), `${label}: precondition: A opened the heal frame alone`).toEqual([
    WORLD_FRAME,
    screenFrame('healView'),
  ]);
  await pageUp(t + 10);
  press('Escape', t + 20);
  expect(stackNow(), `${label}: precondition: Start closed the heal frame`).toEqual([WORLD_FRAME]);
}

/** so-2: Start, then each menu entry of `path` with the real keys (Down until the cursor is on it,
 *  then Enter), so the entry's frame opens over the menu through its real open path. */
function so2WalkMenu(path: readonly string[], t0: number): void {
  press('KeyM', t0);
  let at = t0 + 10;
  for (const key of path) {
    for (let i = 0; i < 8 && menuCursorNow() !== key; i += 1) {
      press('ArrowDown', at);
      at += 10;
    }
    expect(menuCursorNow(), `precondition: the menu cursor is on ${key}`).toBe(key);
    press('Enter', at);
    at += 10;
  }
}

/** A stand-in adapter that records `{ id, now }` on every observe and keeps its state unchanged
 *  (so it never paints), consumes every button but Start, and answers Start with popToBase. */
function observingAdapter(id: string, log: Array<{ id: string; now: unknown }>): unknown {
  return {
    viewModel: () => undefined,
    init: () => ({ id }),
    observe: (_vm: unknown, state: unknown, now: unknown) => {
      log.push({ id, now });
      return state;
    },
    onButton: (_vm: unknown, state: unknown, btn: Pressed) => ({
      state,
      result: btn.button === 'Start' && !btn.repeat ? { kind: 'popToBase' } : 'consumed',
    }),
  };
}

/** A `matchMedia` stand-in for a pre-boot stub: ONE MediaQueryList-like object whose `.matches`
 *  stays at `initial` (the preference moves by its change event only), the queries it was asked,
 *  and every change listener registered on it. */
function motionStub(initial: boolean) {
  const queries: string[] = [];
  const listeners: Array<(e: { readonly matches: boolean }) => void> = [];
  const mql = {
    get matches(): boolean {
      return initial;
    },
    addEventListener: (
      type: string,
      listener: (e: { readonly matches: boolean }) => void,
    ): void => {
      if (type === 'change') listeners.push(listener);
    },
  };
  const matchMedia = (query: string): typeof mql => {
    queries.push(query);
    return mql;
  };
  return { matchMedia, queries, listeners };
}

/** The ctl-7c blocks' afterEach as one function: the ctl-7d blocks run it after each case, and the
 *  multi-boot cases also between their boots. */
function teardownBoot(): void {
  for (const r of recorded) r.target.removeEventListener(r.type, r.handler, r.options);
  recorded = [];
  while (restorers.length > 0) restorers.pop()?.();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  raf.cb = null;
  H.gate = null;
  H.frozen = false;
  window.history.replaceState(null, '', '/');
  document.body.replaceChildren();
}

describe('main.ts screen context reads (runtime, ctl-7d)', { sequential: true }, () => {
  afterEach(teardownBoot);

  it('CTL7D-1-BOOT-SHOP-ID: ScreenContext.shopId reads null before any shop open, then the id a real greet-then-shop open bound (shop 0 as 0, then shop 4), keeps it after the shop closes, and rebinds on the next open', async () => {
    // WRONG IMPL KILLED: no `shopId` on the context (every read `undefined`), a truthiness guard
    // (`boundShopId || null`: shop 0 reads null), a value snapshotted into the context literal at
    // boot instead of a getter read live (null forever), a getter that answers the heal location
    // (nothing binds one in this case), a close that clears the binding (the menu would read null
    // after the shop closes), and an open that does not rebind (shop 4 would read 0).
    await bootReady();
    server(1000);
    seedNpcs(1010);
    const menuReads: unknown[] = [];
    const shopReads: unknown[] = [];
    swapAdapter('menuView', readingAdapter(menuReads, boundIds));
    swapAdapter('shopView', readingAdapter(shopReads, boundIds));

    await readAtMenu(1100);
    expect(menuReads, 'before any shop open: [shopId, healLocationId]').toEqual([[null, null]]);

    await openShopAndRead(1200, '0');
    expect(shopReads, 'the open bound shop 0, read as 0').toEqual([[0, null]]);
    await readAtMenu(1300);
    expect(menuReads, 'the close keeps shop 0').toEqual([
      [null, null],
      [0, null],
    ]);

    await openShopAndRead(1400, '4');
    expect(shopReads, 'the next open rebinds: shop 4').toEqual([
      [0, null],
      [4, null],
    ]);
    await readAtMenu(1500);
    expect(menuReads, 'and the close keeps shop 4').toEqual([
      [null, null],
      [0, null],
      [4, null],
    ]);
  });

  it('CTL7D-1-BOOT-HEAL-ID: ScreenContext.healLocationId reads null before A at a healer, then the location A bound there (location 0 as 0, then 6 at another healer), keeps it after a close, and the shop id and the heal id stay two independent values', async () => {
    // WRONG IMPL KILLED: no `healLocationId` on the context, a truthiness guard (location 0 reads
    // null), a boot-time snapshot instead of a live getter, a close that clears it, a T at another
    // healer that does not rebind (6 would read 0), and ONE variable behind both getters or a bind
    // that resets the other id: a heal getter answering the shop id ([null, null] where location 0
    // is bound), a shop open that clears the heal id ([4, null]), a heal bind that clears the shop
    // id ([null, 6]).
    // ctl-10a: T retired — `healAndRead` opens the heal frame with A, the stubbed wasm interact
    // rule naming the healer (A, then B); the binding contract read here is unchanged.
    await bootReady();
    useNpcRule(HEALER_A, HEALER_B);
    server(1000);
    placeNpc(GUIDE_ENTITY, 'guide', 3, { kind: 'dialogue' }, 1010);
    placeNpc(HEALER_A, 'healer-a', 2, { kind: 'heal', locationId: 0 }, 1010);
    server(1010);
    const menuReads: unknown[] = [];
    const healReads: unknown[] = [];
    const shopReads: unknown[] = [];
    swapAdapter('menuView', readingAdapter(menuReads, boundIds));
    swapAdapter('healView', readingAdapter(healReads, boundIds));
    swapAdapter('shopView', readingAdapter(shopReads, boundIds));

    await readAtMenu(1100);
    expect(menuReads, 'before T: [shopId, healLocationId]').toEqual([[null, null]]);

    await healAndRead(1200, 'the healer at location 0');
    expect(healReads, 'T bound location 0, read as 0; the shop id is untouched').toEqual([
      [null, 0],
    ]);
    await readAtMenu(1300);
    expect(menuReads, 'the close keeps location 0').toEqual([
      [null, null],
      [null, 0],
    ]);

    // A shop open binds the shop id and leaves the heal id bound.
    await openShopAndRead(1400, '4');
    expect(shopReads, 'a shop open binds shop 4 and keeps location 0').toEqual([[4, 0]]);

    // T at another healer rebinds the heal id and leaves the shop id bound.
    dropNpc(HEALER_A);
    placeNpc(HEALER_B, 'healer-b', 2, { kind: 'heal', locationId: 6 }, 1500);
    server(1500);
    await healAndRead(1600, 'the healer at location 6');
    expect(healReads, 'T at another healer rebinds to 6 and keeps shop 4').toEqual([
      [null, 0],
      [4, 6],
    ]);
    await readAtMenu(1700);
    expect(menuReads, 'and the close keeps both').toEqual([
      [null, null],
      [null, 0],
      [4, 6],
    ]);
  });

  it('CTL7D-1-BOOT-RECONNECT-NULL: with both ids bound (shop 0, heal location 6), the connection`s reconnect path clears both: the heal frame the reconnect leaves open reads [null, null], and so does the menu opened after it', async () => {
    // WRONG IMPL KILLED: a reconnect that clears neither id, or only one of them (an adapter would
    // keep acting on a shop or a heal location whose rows the store reset invalidated), and a
    // getter that caches its first read.
    // ctl-10a: T retired — the heal frame opens with A, the stubbed wasm interact rule naming the
    // healer; the press below was KeyT. The reconnect contract read here is unchanged.
    await bootReady();
    useNpcRule(HEALER_A);
    server(1000);
    placeNpc(GUIDE_ENTITY, 'guide', 3, { kind: 'dialogue' }, 1010);
    placeNpc(HEALER_A, 'healer', 2, { kind: 'heal', locationId: 6 }, 1010);
    server(1010);
    const menuReads: unknown[] = [];
    const healReads: unknown[] = [];
    const shopReads: unknown[] = [];
    swapAdapter('menuView', readingAdapter(menuReads, boundIds));
    swapAdapter('healView', readingAdapter(healReads, boundIds));
    swapAdapter('shopView', readingAdapter(shopReads, boundIds));

    await openShopAndRead(1100, '0');
    expect(shopReads, 'precondition: the open bound shop 0').toEqual([[0, null]]);
    press('Enter', 1200);
    expect(stackNow(), 'precondition: A opened the heal frame alone').toEqual([
      WORLD_FRAME,
      screenFrame('healView'),
    ]);
    await pageUp(1210);
    expect(healReads, 'precondition: both ids are bound').toEqual([[0, 6]]);

    opts.onReconnect(H.identity);
    await pageUp(1300);
    // Pinned as it is (pre-existing; its residual belongs to ctl-10a): the reconnect hides the
    // shop and the menu, never the heal view, so the heal frame is still open here.
    expect(stackNow(), 'precondition: the reconnect left the heal frame open').toEqual([
      WORLD_FRAME,
      screenFrame('healView'),
    ]);
    expect(healReads, 'the next read on the open heal frame: both null').toEqual([
      [0, 6],
      [null, null],
    ]);

    press('Escape', 1400);
    expect(stackNow(), 'precondition: Start closed the heal frame').toEqual([WORLD_FRAME]);
    await readAtMenu(1500);
    expect(menuReads, 'a frame opened after the reconnect reads both null too').toEqual([
      [null, null],
    ]);
  });

  it('CTL7D-2-BOOT-REDUCED-MOTION: ScreenContext.reduceMotion reads the one motion preference live: its initial value, then the value of each change event fired between two presses, from either initial value, with matchMedia asked exactly once for the reduced-motion query', async () => {
    // WRONG IMPL KILLED: no `reduceMotion` on the context (every read `undefined`), a hardcoded
    // false or true (one of the two initial values reads wrong), a value snapshotted at boot
    // instead of a live getter (the read after a change event is stale), a getter that re-queries
    // `matchMedia(q).matches` (this stub's `.matches` never moves, only its change event does,
    // and every extra query is counted), and a second motion preference of main.ts's own (a
    // second matchMedia call).
    for (const initial of [false, true]) {
      // The second boot needs the first boot's listeners, stubs and adapter swaps gone.
      if (initial) teardownBoot();
      const queries: string[] = [];
      const listeners: Array<(e: { readonly matches: boolean }) => void> = [];
      const mql = {
        // Fixed at the initial value: the preference moves by the change event only.
        get matches(): boolean {
          return initial;
        },
        addEventListener: (
          type: string,
          listener: (e: { readonly matches: boolean }) => void,
        ): void => {
          if (type === 'change') listeners.push(listener);
        },
      };
      const matchMediaStub = (query: string): typeof mql => {
        queries.push(query);
        return mql;
      };
      await bootReady(() => {
        vi.stubGlobal('matchMedia', matchMediaStub);
      });
      expect(window.matchMedia, `initial ${initial}: precondition: the stub is installed`).toBe(
        matchMediaStub,
      );
      server(1000);
      const reads: unknown[] = [];
      swapAdapter(
        'menuView',
        readingAdapter(reads, (ctx) => ctx.reduceMotion),
      );
      openMenuAtWorld(1010);

      await pageUp(1100);
      expect(
        listeners.length,
        `initial ${initial}: precondition: a change listener is registered`,
      ).toBeGreaterThan(0);
      for (const listener of listeners) listener({ matches: !initial });
      await pageUp(1200);
      for (const listener of listeners) listener({ matches: initial });
      await pageUp(1300);

      expect(
        reads,
        `initial ${initial}: the initial value, then each change event's value`,
      ).toEqual([initial, !initial, initial]);
      expect(
        queries,
        `initial ${initial}: one matchMedia call in total, for the reduced-motion query`,
      ).toEqual([REDUCED_MOTION_QUERY]);
    }
  });

  it('CTL7D-6-BOOT-LIVE-CTX: the context the shell hands an adapter is the live one on both entry points: a context retained from a batch observe and one retained from a button press each read the new reduced-motion value and the new bound shop after a change event and a shop open, with no further call', async () => {
    // WRONG IMPL KILLED: a context copied at the call (`{ ...screenCtx }` snapshots every getter)
    // on the batch path (`screenHost.observe`) or on the button path (`screenHost.button`): the
    // retained copy would keep reading reduced motion false and no bound shop.
    const motion = motionStub(false);
    await bootReady(() => {
      vi.stubGlobal('matchMedia', motion.matchMedia);
    });
    server(1000);
    seedNpcs(1010);
    // The menu's stand-in: its view model IS the context it was built from, so observe and
    // onButton each receive the very context object the shell handed it.
    const fromObserve: CtxRead[] = [];
    const fromButton: CtxRead[] = [];
    swapAdapter('menuView', {
      viewModel: (ctx: CtxRead) => ctx,
      init: () => undefined,
      observe: (vm: CtxRead, state: unknown) => {
        fromObserve.push(vm);
        return state;
      },
      onButton: (vm: CtxRead, state: unknown, btn: Pressed) => {
        if (btn.button === 'LB' && !btn.repeat) fromButton.push(vm);
        const closes = btn.button === 'Start' && !btn.repeat;
        return { state, result: closes ? { kind: 'popToBase' } : 'consumed' };
      },
    });

    openMenuAtWorld(1020);
    server(1030);
    await pageUp(1040);
    const viaObserve = fromObserve[0];
    const viaButton = fromButton[0];
    if (viaObserve === undefined) throw new Error('precondition: a batch observed the menu');
    if (viaButton === undefined) throw new Error('precondition: the LB press reached the menu');
    for (const [label, ctx] of [
      ['observe', viaObserve],
      ['button', viaButton],
    ] as const) {
      expect(
        [ctx.reduceMotion, ctx.shopId],
        `${label}: precondition: no reduced motion, no shop bound`,
      ).toEqual([false, null]);
    }
    press('Escape', 1050);
    expect(stackNow(), 'precondition: Start closed the menu').toEqual([WORLD_FRAME]);

    // The OS preference changes, and a real greet-then-shop open binds shop 4.
    expect(
      motion.listeners.length,
      'precondition: a change listener is registered',
    ).toBeGreaterThan(0);
    for (const listener of motion.listeners) listener({ matches: true });
    // ts-6b-5: a real Shop button, clicked past the reveal (1800, was 1110).
    startConversation(1100, 4);
    clickShop(1800, '4');
    endConversation(1810);
    expect(stackNow(), 'precondition: the open showed the shop').toEqual([
      WORLD_FRAME,
      screenFrame('shopView'),
    ]);

    // The retained contexts, read again: no adapter call in between.
    for (const [label, ctx] of [
      ['observe', viaObserve],
      ['button', viaButton],
    ] as const) {
      expect(
        [ctx.reduceMotion, ctx.shopId],
        `${label}: the retained context reads the new values live`,
      ).toEqual([true, 4]);
    }
  });
});

describe('main.ts shop quantity and line (runtime, ctl-7d)', { sequential: true }, () => {
  afterEach(teardownBoot);

  it('CTL7D-3-BOOT-QTY-SENT: a screen command buy or sell carrying a quantity sends exactly that quantity to its reducer, verbatim: 1, 3, 2147483648 and 4294967295, one reducer call per command', async () => {
    // WRONG IMPL KILLED: the old fixed `qty: 1` (or any constant) in place of the command's own, a
    // signed 32-bit coercion (`qty | 0`: 2147483648 and 4294967295 go negative), a clamp to a
    // smaller cap, a dropped or renamed field, buy's shopId and itemId swapped, and a second
    // reducer call per command. (An unsigned `qty >>> 0` is the identity on these values; it dies
    // with the invalid quantities: -1 and 2^32 + 1 would wrap into range and send.)
    await bootReady();
    server(1000);
    const issue: { command: unknown } = { command: { kind: 'pop' } };
    swapAdapter('menuView', commandAdapter(issue));
    openMenuAtWorld(1010);
    let t = 1100;
    for (const qty of [1, 3, 2147483648, 4294967295]) {
      const rows: ReadonlyArray<readonly [string, unknown, unknown]> = [
        [
          'buy',
          { kind: 'buy', shopId: 11, itemId: 22, qty },
          { name: 'buy', args: { shopId: 11, itemId: 22, qty } },
        ],
        ['sell', { kind: 'sell', itemId: 23, qty }, { name: 'sell', args: { itemId: 23, qty } }],
      ];
      for (const [kind, command, call] of rows) {
        issue.command = command;
        H.calls = [];
        const down = await pageUp(t);
        t += 100;
        expect(down.defaultPrevented, `${kind} ${qty}: the routed press is consumed`).toBe(true);
        expect(H.calls, `${kind} ${qty}: one call, with exactly that quantity`).toEqual([call]);
      }
    }
  });

  it('UIF4B.1 CTL7D-3-BOOT-QTY-REJECTED: a buy or sell quantity that is not an integer from 1 to 4294967295 sends nothing, paints no shop line and logs an error naming the command, without throwing; a valid quantity in the same setup sends and paints, before and after the rejected ones', async () => {
    // WRONG IMPL KILLED: no check at all (each row reaches its reducer), a clamp or a default in
    // place of a refusal (`Math.max(1, qty)`, `qty || 1`, `Math.trunc`, `qty | 0`, `qty >>> 0`:
    // 0, 1.5, -1 and 2^32 + 1 would each send an in-range quantity), a check that runs inside or
    // after performCare (a reducer call or a shop line before the refusal), a JS-coercing check
    // (`'3'`, `true`, `[3]` and `null` coerce to numbers a bare range compare accepts), an upper
    // bound of 2^32, MAX_SAFE_INTEGER or none, a check that throws on `3n` or `undefined` (the
    // press would throw), a silent refusal or one that names no command, a log that drops the
    // quantity or folds it into the message (it is its own argument: it may not be printable), a
    // refusal reported to the player (the status line, or an announcement in the live region:
    // an invalid quantity is an adapter bug, not player input), and a refusal that latches (the
    // valid control after the rows must still send).
    await bootReady();
    server(1000);
    seedNpcs(1010);
    const issue: { command: unknown } = { command: { kind: 'pop' } };
    swapAdapter('shopView', commandAdapter(issue));
    const shop = stubView('ShopView');
    // Shown, so the visibility-gated success sink WOULD paint a line for any send.
    // so-2 (named intentional change, SO2.3): the shop was shown by flipping the stand-in's own flag
    // (`shop.visible = true`) and adopted by the mirror. A view shown off every open path is never a
    // frame now, so it opens through its real path: the greet-then-shop click.
    // ts-6b-5: a real Shop button, clicked past the reveal (1740, was 1040); `t` starts after it.
    startConversation(1030, 1);
    clickShop(1740, '1');
    endConversation(1750);
    expect(shop.visible, 'precondition: the greet-then-shop open showed the shop').toBe(true);
    const status = document.getElementById('status');
    if (status === null) throw new Error('#status must exist once booted');
    const live = document.getElementById('a11y-live');
    if (live === null) throw new Error('#a11y-live must be in the shell');
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const commandOf = (kind: 'buy' | 'sell', qty: unknown): unknown =>
      kind === 'buy' ? { kind, shopId: 11, itemId: 22, qty } : { kind, itemId: 23, qty };
    const callOf = (kind: 'buy' | 'sell', qty: unknown): unknown =>
      kind === 'buy'
        ? { name: 'buy', args: { shopId: 11, itemId: 22, qty } }
        : { name: 'sell', args: { itemId: 23, qty } };
    let t = 2000;
    /** One routed LB on the shop frame issuing `kind` at `qty`, on a fresh call record, shop line
     *  and error log, then one frame past the live region's 500 ms window (the frame loop is what
     *  writes an announcement into it); returns the keydown. */
    const send = async (kind: 'buy' | 'sell', qty: unknown): Promise<KeyboardEvent> => {
      issue.command = commandOf(kind, qty);
      H.calls = [];
      errorSpy.mockClear();
      const down = await pageUp(t);
      frame(t + 600);
      t += 1000;
      return down;
    };
    const control = async (qty: number, when: string): Promise<void> => {
      for (const kind of ['buy', 'sell'] as const) {
        const label = `control ${when}, ${kind} ${qty}`;
        const down = await send(kind, qty);
        expect(down.defaultPrevented, `${label}: the press is consumed`).toBe(true);
        expect(H.calls, `${label}: sent`).toEqual([callOf(kind, qty)]);
        // INTENTIONAL CHANGE (uif-4b, UIF4B.1): the success line is the TOAST (the exact count line
        // for this quantity: no item row is loaded here), and no view-owned line is written. Was:
        // `shop.feedback.length` was 1 (the stand-in's `showFeedback` record).
        expect(toastText(), `${label}: the success line is on the toast`).toBe(
          kind === 'buy' ? enBoughtCount(qty) : enSoldCount(qty),
        );
        expect(shop.feedback, `${label}: and no view-owned line`).toEqual([]);
      }
    };

    await control(1, 'before the rows');
    expect(stackNow(), 'precondition: the shop frame takes the presses').toEqual([
      WORLD_FRAME,
      screenFrame('shopView'),
    ]);
    // Settle the live region (the shop frame's own announcement lands), then mark the status
    // line: a refusal must leave both exactly as they are.
    frame(t);
    frame(t + 600);
    t += 1000;
    // uif-4 (named intentional change): main.ts owns #status and repaints it on every stack sync, so
    // a sentinel written into it is not stable. "Tells the player nothing" is now: #toast hidden or
    // empty and #status empty (no world hint stands here).
    const STATUS_SENTINEL = '';
    clearToast();
    expect(statusText(), 'precondition: no hint stands on the status line').toBe(STATUS_SENTINEL);
    expect(toastText(), 'precondition: no toast is up').toBe('');
    const liveBefore = live.textContent;

    const invalid: ReadonlyArray<readonly [string, unknown]> = [
      ['0', 0],
      ['-0', -0],
      ['-1', -1],
      ['1.5', 1.5],
      ['0.9999999999999999', 0.9999999999999999],
      ['NaN', Number.NaN],
      ['Infinity', Number.POSITIVE_INFINITY],
      ['-Infinity', Number.NEGATIVE_INFINITY],
      ['2^32', 2 ** 32],
      ['2^32 + 1', 2 ** 32 + 1],
      ['MAX_SAFE_INTEGER', Number.MAX_SAFE_INTEGER],
      ['1e21', 1e21],
      // Untyped at this boundary: to the shell an adapter is plain JS.
      ['the string 3', '3'],
      ['the empty string', ''],
      ['true', true],
      ['null', null],
      ['undefined', undefined],
      ['the array [3]', [3]],
      ['the bigint 3n', 3n],
    ];
    for (const kind of ['buy', 'sell'] as const) {
      for (const [qtyLabel, qty] of invalid) {
        const label = `${kind} qty ${qtyLabel}`;
        const down = await send(kind, qty);
        expect(down.defaultPrevented, `${label}: the press did not throw (it was consumed)`).toBe(
          true,
        );
        expect(H.calls, `${label}: no reducer call`).toEqual([]);
        expect(shop.feedback, `${label}: no shop line`).toEqual([]);
        // `Object.is`, so NaN and -0 are compared exactly; the quantity is never stringified.
        expect(
          errorSpy.mock.calls.some(
            (call) =>
              call.length >= 2 &&
              typeof call[0] === 'string' &&
              call[0].includes(kind) &&
              Object.is(call[1], qty),
          ),
          `${label}: console.error names the command, with the quantity as its own argument`,
        ).toBe(true);
        expect(statusText(), `${label}: the status line tells the player nothing`).toBe(
          STATUS_SENTINEL,
        );
        expect(toastText(), `${label}: nor does the toast (uif-4)`).toBe('');
        expect(live.textContent, `${label}: nothing is announced`).toBe(liveBefore);
      }
    }

    await control(4294967295, 'after the rows');
  });

  it('UIF4B.1 CTL7D-4-BOOT-QTY-LINE: a successful screen buy or sell puts, on the toast only, the line naming the quantity, the item and the TOTAL gold, read from the store for the command`s own shop with bigint arithmetic, under en and fr, and the quantity-only line when a row it needs is missing', async () => {
    // WRONG IMPL KILLED: the unit price in place of the total (3 Bait at 13 is 39), `Number`
    // arithmetic (9007199254740993 x 3 is 27021597764222979; in doubles it ends in 976), the first
    // shop-item row for the item whatever its shop (shop 12's Bait row, at 17, is loaded FIRST),
    // the BOUND shop in place of the command's shopId (`boundShopId ?? shopId`: shop 12 is bound
    // by a real greet-then-shop open, so shop 11's Bait would be priced at 17 and its Gem would
    // lose its row), a fixed shop (shop 12's own buy is priced at 17), a quantity of 1 (or none)
    // in the line, the buy and sell wording or sign swapped, a sell priced at a buy price (Bait
    // sells at 7 and buys at 13), a sell that
    // wants a shop-item or an inventory row (Twig has neither), a partial or `Unknown` line when a
    // row is missing (item 25 has no definition; only shop 12 stocks Rope), an untranslated line
    // under fr, and a line painted on another view.
    await bootReady();
    server(1000);
    for (const def of [
      itemDef(22, 'Bait', 7n),
      itemDef(24, 'Gem', 9007199254740993n),
      itemDef(26, 'Rope', 2n),
      itemDef(27, 'Twig', 3n),
    ]) {
      opts.store.upsertItemDef(def);
    }
    opts.store.upsertShop({ shopId: 11, name: 'Eleven' });
    opts.store.upsertShop({ shopId: 12, name: 'Twelve' });
    for (const row of [
      { shopItemId: 1n, shopId: 12, itemId: 22, buyPrice: 17n },
      { shopItemId: 2n, shopId: 11, itemId: 22, buyPrice: 13n },
      { shopItemId: 3n, shopId: 11, itemId: 24, buyPrice: 9007199254740993n },
      { shopItemId: 4n, shopId: 11, itemId: 25, buyPrice: 5n },
      { shopItemId: 5n, shopId: 12, itemId: 26, buyPrice: 9n },
    ]) {
      opts.store.upsertShopItem(row);
    }
    server(1010);
    seedNpcs(1020);
    const issue: { command: unknown } = { command: { kind: 'pop' } };
    // The shop frame's stand-in issues `issue.command` on LB and records the shop id bound then.
    const boundReads: unknown[] = [];
    swapAdapter('shopView', {
      viewModel: (ctx: CtxRead) => ctx.shopId,
      init: () => undefined,
      onButton: (vm: unknown, state: unknown, btn: Pressed) => {
        if (btn.button !== 'LB' || btn.repeat) return { state, result: 'consumed' };
        boundReads.push(vm);
        return { state, result: issue.command };
      },
    });
    // Shop 12 (Bait at 17) is BOUND by a real greet-then-shop open; the commands below name
    // shop 11 (Bait at 13) as often as shop 12, and each is priced from the shop it names.
    // ts-6b-5: a real Shop button (shop 12), clicked past the reveal (1740, was 1040).
    startConversation(1030, 12);
    clickShop(1740, '12');
    endConversation(1750);
    expect(stackNow(), 'precondition: the greet-then-shop open showed the shop').toEqual([
      WORLD_FRAME,
      screenFrame('shopView'),
    ]);

    const buy = (shopId: number, itemId: number, qty: number) => ({
      command: { kind: 'buy', shopId, itemId, qty },
      call: { name: 'buy', args: { shopId, itemId, qty } },
    });
    const sell = (itemId: number, qty: number) => ({
      command: { kind: 'sell', itemId, qty },
      call: { name: 'sell', args: { itemId, qty } },
    });
    const BIG = 27021597764222979n;
    const rows = [
      {
        label: 'buy 3 Bait at shop 11',
        ...buy(11, 22, 3),
        en: enBought(3, 'Bait', 39n),
        fr: frBought(3, 'Bait', 39n),
      },
      {
        label: 'buy 4 Bait at shop 12',
        ...buy(12, 22, 4),
        en: enBought(4, 'Bait', 68n),
        fr: frBought(4, 'Bait', 68n),
      },
      {
        label: 'buy 3 Gem above 2^53',
        ...buy(11, 24, 3),
        en: enBought(3, 'Gem', BIG),
        fr: frBought(3, 'Gem', BIG),
      },
      {
        label: 'sell 3 Bait',
        ...sell(22, 3),
        en: enSold(3, 'Bait', 21n),
        fr: frSold(3, 'Bait', 21n),
      },
      {
        label: 'sell 3 Gem above 2^53',
        ...sell(24, 3),
        en: enSold(3, 'Gem', BIG),
        fr: frSold(3, 'Gem', BIG),
      },
      {
        label: 'sell 6 Twig, stocked nowhere',
        ...sell(27, 6),
        en: enSold(6, 'Twig', 18n),
        fr: frSold(6, 'Twig', 18n),
      },
      {
        label: 'buy 4 of item 25, no definition',
        ...buy(11, 25, 4),
        en: enBoughtCount(4),
        fr: frBoughtCount(4),
      },
      {
        label: 'sell 4 of item 25, no definition',
        ...sell(25, 4),
        en: enSoldCount(4),
        fr: frSoldCount(4),
      },
      {
        label: 'buy 5 Rope at shop 11, stocked only by shop 12',
        ...buy(11, 26, 5),
        en: enBoughtCount(5),
        fr: frBoughtCount(5),
      },
    ];
    let t = 2000; // ts-6b-5: after the shop open's own 1740 / 1750 (was 1100)
    const run = async (locale: 'en' | 'fr'): Promise<void> => {
      for (const row of rows) {
        issue.command = row.command;
        H.calls = [];
        clearToast();
        await pageUp(t);
        t += 100;
        // INTENTIONAL CHANGE (uif-4b, UIF4B.1): the line is the TOAST, not the shop stand-in's
        // `showFeedback` record. Was: `expect(shop.feedback).toEqual([row[locale]])`.
        expect(toastText(), `${locale}, ${row.label}: the line`).toBe(row[locale]);
        expect(H.calls, `${locale}, ${row.label}: one reducer call`).toEqual([row.call]);
      }
    };

    await run('en');
    i18n.setLocale('fr');
    try {
      await run('fr');
    } finally {
      i18n.setLocale('en');
    }
    expect(stackNow(), 'precondition: every press reached the shop frame').toEqual([
      WORLD_FRAME,
      screenFrame('shopView'),
    ]);
    expect(boundReads, 'precondition: shop 12 stayed bound for every command').toEqual(
      Array.from({ length: rows.length * 2 }, () => 12),
    );
    // INTENTIONAL CHANGE (uif-4b, UIF4B.1): was "no shop line on any view but ShopView" (the shop's
    // own stand-in held the line). No view holds one now, the shop's included.
    for (const [name, view] of Object.entries(H.views)) {
      expect(view.feedback, `no view-owned line on ${name}`).toEqual([]);
    }
  });

  it('UIF4B.1 CTL7D-4-BOOT-SEND-TIME: the success line comes from the store rows as they were when the command was sent: a buy and a sell-all held open while batches rename, reprice and remove their rows show the at-send line once they settle, and nothing while pending', async () => {
    // WRONG IMPL KILLED: a line resolved when the reducer settles (after these batches it would
    // read removed rows and print the quantity-only line, or the new name and price), a line
    // resolved on the next batch after the send (Lure / Husk), and a line painted before the
    // reducer settles (a rejection could then follow a success line).
    await bootReady();
    server(1000);
    opts.store.upsertItemDef(itemDef(22, 'Bait', 7n));
    opts.store.upsertItemDef(itemDef(23, 'Berry', 10n));
    opts.store.upsertShop({ shopId: 11, name: 'Eleven' });
    opts.store.upsertShopItem({ shopItemId: 1n, shopId: 11, itemId: 22, buyPrice: 13n });
    opts.store.reconcileInventoryFromView([
      { invId: 5n, ownerIdentity: H.identity, itemId: 23, count: 3 },
    ]);
    server(1010);
    seedNpcs(1020);
    const issue: { command: unknown } = { command: { kind: 'pop' } };
    swapAdapter('shopView', commandAdapter(issue));
    const shop = stubView('ShopView');
    // so-2 (named intentional change, SO2.3): the shop was shown by flipping the stand-in's own flag
    // (`shop.visible = true`) and adopted by the mirror. A view shown off every open path is never a
    // frame now, so it opens through its real path: the greet-then-shop click (shop 11).
    // (ts-6b-5: the Shop button is real now, clicked past the reveal at 1740, was 1040.)
    startConversation(1030, 11);
    clickShop(1740, '11');
    endConversation(1750);
    expect(shop.visible, 'precondition: the greet-then-shop open showed the shop').toBe(true);
    /** Hold every reducer call open until the returned release runs. */
    const hold = (): (() => void) => {
      let release: () => void = () => {};
      H.gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      return () => {
        release();
        H.gate = null;
      };
    };

    // --- buy 3 Bait at 13; renamed and repriced, then removed, while pending -------------------
    let release = hold();
    issue.command = { kind: 'buy', shopId: 11, itemId: 22, qty: 3 };
    H.calls = [];
    await pageUp(2100); // ts-6b-5: the clock moves on by 1000 from here (was 1100 .. 1600)
    // The exact arguments are the quantity cases' to pin; here only that one buy is in flight.
    expect(
      H.calls.map((c) => c.name),
      'buy: precondition: one buy is in flight',
    ).toEqual(['buy']);
    // INTENTIONAL CHANGE (uif-4b, UIF4B.1): this case reads the TOAST (cleared first: it is timed)
    // instead of the shop stand-in's `showFeedback` record. Was: `expect(shop.feedback)`.
    expect(toastText(), 'buy: nothing is painted while pending').toBe('');
    opts.store.upsertItemDef(itemDef(22, 'Lure', 70n));
    opts.store.upsertShopItem({ shopItemId: 1n, shopId: 11, itemId: 22, buyPrice: 130n });
    server(2200);
    opts.store.removeShopItem(1n);
    opts.store.removeItemDef(22);
    server(2300);
    await flush();
    expect(toastText(), 'buy: still nothing while pending').toBe('');
    release();
    await flush();
    expect(toastText(), 'buy: the line from the rows at send').toBe(enBought(3, 'Bait', 39n));

    // --- sell all 3 Berry at 10: the inventory row goes, the definition is renamed, then removed
    clearToast();
    release = hold();
    issue.command = { kind: 'sell', itemId: 23, qty: 3 };
    H.calls = [];
    await pageUp(2400);
    expect(
      H.calls.map((c) => c.name),
      'sell: precondition: one sell is in flight',
    ).toEqual(['sell']);
    expect(toastText(), 'sell: nothing is painted while pending').toBe('');
    opts.store.reconcileInventoryFromView([]);
    opts.store.upsertItemDef(itemDef(23, 'Husk', 1n));
    server(2500);
    opts.store.removeItemDef(23);
    server(2600);
    await flush();
    expect(toastText(), 'sell: still nothing while pending').toBe('');
    release();
    await flush();
    expect(toastText(), 'sell: the line from the rows at send').toBe(enSold(3, 'Berry', 30n));
  });
});

describe('main.ts the shop pick command (runtime, ctl-7d)', { sequential: true }, () => {
  afterEach(teardownBoot);

  it('CTL7D-5-BOOT-PICKSHOP: a pickShop command from the dialogue frame sends one dismissDialogue and opens that shop (0, then 4) on the first batch with no conversation, never before; the last pick wins; the greet-then-shop click takes the same path; a non-numeric shop id sends nothing', async () => {
    // WRONG IMPL KILLED: no pickShop arm (nothing sent, no shop), a pick that opens the shop at
    // once over the conversation it ends, one dismiss per pick (the second pick double-sends), a
    // first-pick-wins open (shop 5 instead of 6), a hardcoded or truthiness-guarded id (shops 0
    // and 4 each open as themselves), a click that no longer reaches the open, and a click
    // delegate that lost its non-numeric guard (a NaN pick would send a dismiss and open a shop).
    await bootReady();
    server(1000);
    seedNpcs(1010);
    const dlg: { command: unknown } = { command: { kind: 'pop' } };
    // ts-6b-5: the real dialogue adapter is kept for the one case that clicks the real Shop button
    // (a stand-in cannot act on the click's A); every other case keeps the stand-in.
    const realDialogue = H.adapters.dialogueView;
    const standInDialogue = commandAdapter(dlg);
    swapAdapter('dialogueView', standInDialogue);
    const shopReads: unknown[] = [];
    swapAdapter(
      'shopView',
      readingAdapter(shopReads, (ctx) => ctx.shopId),
    );
    const shop = stubView('ShopView');
    let t = 1100;

    /** With the conversation open `pick` runs `lead` ms after it opened: one dismiss and no shop
     *  yet, not even after a batch that still has the conversation; the batch that ends it opens
     *  the shop, whose stand-in then reads the bound id; Start closes it. Returns that read.
     *  ts-6b-5: `lead` (default 10) lets the real click run past the node's reveal; `shopId` makes
     *  the guide that shop's keeper and `real` puts the real dialogue adapter in for the case. */
    const pickThenOpen = async (
      label: string,
      pick: (at: number) => Promise<void>,
      o: { lead?: number; shopId?: number; real?: boolean } = {},
    ): Promise<unknown[]> => {
      const lead = o.lead ?? 10;
      if (o.real === true) swapAdapter('dialogueView', realDialogue);
      startConversation(t, o.shopId);
      expect(stackNow(), `${label}: precondition: the conversation is the top frame`).toEqual([
        WORLD_FRAME,
        screenFrame('dialogueView'),
      ]);
      H.calls = [];
      await pick(t + lead);
      expect(H.calls, `${label}: one dismissDialogue`).toEqual(ONE_DISMISS);
      expect(shop.visible, `${label}: no shop while the conversation is open`).toBe(false);
      server(t + lead + 10);
      expect(shop.visible, `${label}: nor after a batch that still has it`).toBe(false);
      endConversation(t + lead + 20);
      expect(shop.visible, `${label}: the first batch with no conversation opens it`).toBe(true);
      expect(stackNow(), `${label}: the shop frame is the one frame`).toEqual([
        WORLD_FRAME,
        screenFrame('shopView'),
      ]);
      const before = shopReads.length;
      await pageUp(t + lead + 30);
      const read = shopReads.slice(before);
      press('Escape', t + lead + 40);
      expect(stackNow(), `${label}: precondition: Start closed the shop`).toEqual([WORLD_FRAME]);
      if (o.real === true) swapAdapter('dialogueView', standInDialogue);
      t += lead + 90;
      return read;
    };
    const pickShop =
      (shopId: number) =>
      async (at: number): Promise<void> => {
        dlg.command = { kind: 'pickShop', shopId };
        await pageUp(at);
      };

    expect(await pickThenOpen('pickShop 0', pickShop(0)), 'pickShop 0 opens shop 0').toEqual([0]);
    expect(await pickThenOpen('pickShop 4', pickShop(4)), 'pickShop 4 opens shop 4').toEqual([4]);
    expect(
      await pickThenOpen('pickShop 5 then pickShop 6', async (at) => {
        await pickShop(5)(at);
        await pickShop(6)(at + 5);
      }),
      'the last pick wins: shop 6',
    ).toEqual([6]);
    // ts-6b-5 (named intentional change): the click is on the REAL Shop button of shop 7's keeper,
    // 700 ms after the node (past the reveal), through the REAL dialogue adapter (a seek + A).
    expect(
      await pickThenOpen(
        'a click on data-shop-id 7',
        async (at) => {
          clickShop(at, '7');
          await flush();
        },
        { lead: 700, shopId: 7, real: true },
      ),
      'the click takes the same path: shop 7',
    ).toEqual([7]);

    // A stray `<button data-shop-id="abc">` that is no nav row sends nothing, and leaves no shop to
    // open. ts-6b-5 (named intentional change): the pointer no longer reads `data-shop-id` at all
    // (the id comes from the server's NPC row through the dialogue screen, never from the DOM, so
    // a non-numeric one cannot be rendered); the stray native control is simply not a row.
    startConversation(t);
    H.calls = [];
    const stray = document.createElement('button');
    stray.dataset.shopId = 'abc';
    document.getElementById('dialogue-overlay')?.appendChild(stray);
    clock.t = t + 10;
    stray.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    stray.remove();
    await flush();
    expect(H.calls, 'data-shop-id "abc": nothing is sent').toEqual([]);
    endConversation(t + 20);
    expect(shop.visible, 'data-shop-id "abc": no shop opens when the conversation ends').toBe(
      false,
    );
    expect(stackNow(), 'data-shop-id "abc": the bare world').toEqual([WORLD_FRAME]);
  });

  it('CTL7D-5-BOOT-BATTLE-REFUSED: over a conversation suspended by an Ongoing battle, a pickShop command and a Shop click each send no dismissDialogue, show the battle reason and leave no shop to open; back at the world the same command sends the dismiss', async () => {
    // WRONG IMPL KILLED (the spec's named intentional change): a click delegate that still steps
    // the shop open itself (it sends a dismiss at a battle base, past the policy), a pickShop
    // classified battle-safe, a refusal that reports nothing, one that still records the pick
    // (the shop would open when the conversation later ends), and one that also refuses at the
    // world.
    await bootReady();
    server(1000);
    seedNpcs(1010);
    const dlg: { command: unknown } = { command: { kind: 'pickShop', shopId: 9 } };
    swapAdapter('dialogueView', commandAdapter(dlg));
    const shop = stubView('ShopView');
    const status = document.getElementById('status');
    if (status === null) throw new Error('#status must exist once booted');
    const reason = i18n.t('menu.disabled.inBattle');
    expect(reason, 'fixture: the catalogued reason is real text').not.toBe('');

    startConversation(1100);
    putBattle(BATTLE_ID, 1200);
    expect(stackNow(), 'precondition: the conversation is suspended over the battle').toEqual([
      { kind: 'battle', battleId: '101' },
      screenFrame('dialogueView'),
    ]);

    H.calls = [];
    status.textContent = '';
    const down = await pageUp(1300);
    expect(down.defaultPrevented, 'the command: the routed press is consumed').toBe(true);
    expect(H.calls, 'the command: no dismissDialogue at a battle base').toEqual([]);
    // uif-4 (named intentional change, UIF4.2): battle-refused is a toast kind: both reasons are read
    // off #toast (was #status), with the toast cleared between the two reads.
    expect(toastText(), 'the command: the battle reason').toBe(reason);

    // ts-6b-5 (named intentional change): the second refused command is the dialogue frame's
    // `advanceDialogue` (the stand-in's LB again), not a click on a Shop button: at a battle base
    // the real dialogue frame answers only B, Start and Select, so a click reaches nothing there.
    // The policy refusal, the toast and the "no dismiss, no pending shop" claims are unchanged.
    H.calls = [];
    status.textContent = '';
    clearToast();
    dlg.command = { kind: 'advanceDialogue', choiceIdx: 0 };
    await pageUp(1400);
    await flush();
    expect(H.calls, 'the second command: no reducer call at a battle base').toEqual([]);
    expect(toastText(), 'the second command: the battle reason').toBe(reason);
    dlg.command = { kind: 'pickShop', shopId: 9 };

    // The battle ends with the conversation still open, then the conversation ends: nothing was
    // picked, so no shop opens.
    dropBattle(BATTLE_ID, 1500);
    expect(stackNow(), 'precondition: the world again, the conversation on top').toEqual([
      WORLD_FRAME,
      screenFrame('dialogueView'),
    ]);
    endConversation(1600);
    expect(shop.visible, 'the refused picks left no shop to open').toBe(false);
    expect(stackNow(), 'precondition: the conversation ended').toEqual([WORLD_FRAME]);

    // Control: at the world the same command sends the dismiss, and the shop opens.
    startConversation(1700);
    H.calls = [];
    await pageUp(1800);
    expect(H.calls, 'control: at the world the same command sends one dismiss').toEqual(
      ONE_DISMISS,
    );
    endConversation(1900);
    expect(shop.visible, 'control: and the shop opens once the conversation ends').toBe(true);
  });
});

describe('main.ts batches reach observe (runtime, ctl-7d)', { sequential: true }, () => {
  afterEach(teardownBoot);

  it('CTL7D-6-BOOT-OBSERVE: every store batch calls an open frame`s observe once, after the batch`s view renders, from init on the batch that pushed the frame and from the last returned state after it; a new state paints once into the frame`s own view, the same state paints nothing, the next button gets the kept state, and neither a frame without observe nor a closed frame is called', async () => {
    // WRONG IMPL KILLED: no batch observation (adapter code runs only on a button step, so a
    // dialogue adapter could never see its node replaced), an observe placed before the final
    // syncStack or in an earlier listener (the frame this batch pushed is not observed on it, or
    // is observed before its view rendered), an observe that skips init on a fresh frame or asks
    // it again, that drops the returned state (the next observe or the next button gets an older
    // one), that paints on every batch, or never, or into another view, or with another view
    // model, one that runs viewModel / init / paint for an adapter with no observe, and one that
    // keeps observing a closed frame.
    await bootReady();
    server(1000);
    seedNpcs(1010);
    const shop = stubView('ShopView');
    // The dialogue frame's stand-in has no observe: no batch may call any of its methods.
    // ts-6b-5 (named intentional change): the stand-in answers LB with the shop pick (the Shop
    // click it replaced cannot reach a stand-in: the click is a seek + A through the real dialogue
    // adapter). Its own calls are noted only outside the pick press (`pressing`), so the claim
    // below, that no BATCH ever calls a frame without observe, is the one it was.
    const dialogueCalls: string[] = [];
    let pressing = false;
    const note = (call: string): void => {
      if (!pressing) dialogueCalls.push(call);
    };
    swapAdapter('dialogueView', {
      viewModel: () => {
        note('viewModel');
        return undefined;
      },
      init: () => {
        note('init');
        return undefined;
      },
      onButton: (_vm: unknown, state: unknown, btn: Pressed) => {
        note('onButton');
        return {
          state,
          result: btn.button === 'LB' && !btn.repeat ? { kind: 'pickShop', shopId: 3 } : 'consumed',
        };
      },
      paint: () => {
        note('paint');
      },
    });
    const S0 = { state: 'from init' };
    const S1 = { state: 'first' };
    const S2 = { state: 'second' };
    const vms: object[] = [];
    const inits: unknown[] = [];
    const observes: Array<{ vm: unknown; state: unknown; now: unknown; renders: number }> = [];
    const paints: Array<{ view: unknown; vm: unknown; state: unknown }> = [];
    const buttons: Array<{ state: unknown; button: string }> = [];
    let answer: (state: unknown) => unknown = (state) => state;
    swapAdapter('shopView', {
      viewModel: () => {
        const vm = { n: vms.length };
        vms.push(vm);
        return vm;
      },
      init: (vm: unknown) => {
        inits.push(vm);
        return S0;
      },
      observe: (vm: unknown, state: unknown, now: unknown) => {
        observes.push({ vm, state, now, renders: shop.renders.length });
        return answer(state);
      },
      onButton: (_vm: unknown, state: unknown, btn: Pressed) => {
        buttons.push({ state, button: btn.button });
        const closes = btn.button === 'Start' && !btn.repeat;
        return { state, result: closes ? { kind: 'popToBase' } : 'consumed' };
      },
      paint: (view: unknown, vm: unknown, state: unknown) => {
        paints.push({ view, vm, state });
      },
    });

    // The conversation: two batches with the dialogue frame open, and no shop frame yet.
    startConversation(1100);
    server(1150);
    expect(stackNow(), 'precondition: the conversation is the one frame').toEqual([
      WORLD_FRAME,
      screenFrame('dialogueView'),
    ]);
    H.calls = [];
    pressing = true;
    await pageUp(1200);
    pressing = false;
    expect(H.calls, 'precondition: the Shop pick sent the dismiss').toEqual(ONE_DISMISS);
    expect(observes, 'no shop frame yet: nothing is observed').toEqual([]);

    // --- the batch that ends the conversation pushes the shop frame ---------------------------
    const rendersBefore = shop.renders.length;
    answer = () => S1;
    endConversation(1300);
    expect(stackNow(), 'precondition: this batch pushed the shop frame').toEqual([
      WORLD_FRAME,
      screenFrame('shopView'),
    ]);
    expect(observes.length, 'push batch: one observe for the frame').toBe(1);
    const pushed = observes[0];
    expect(inits.length, 'push batch: init ran once').toBe(1);
    expect(inits[0], 'push batch: init got the view model observe got').toBe(pushed?.vm);
    expect(pushed?.state, 'push batch: observe got the state init produced').toBe(S0);
    expect(pushed?.now, 'push batch: now is the clock').toBe(1300);
    expect(shop.renders.length, 'precondition: the batch rendered the shop view').toBeGreaterThan(
      rendersBefore,
    );
    // Observe is last: it saw every render this batch made (one run mid-batch, after the shop
    // open but before the shop listener's render, would see fewer).
    expect(pushed?.renders, 'push batch: observe ran after every view render of the batch').toBe(
      shop.renders.length,
    );
    expect(paints.length, 'push batch: a new state paints once').toBe(1);
    expect(paints[0]?.view, 'push batch: into the view of the frame').toBe(shop);
    expect(paints[0]?.vm, 'push batch: with the view model observe got').toBe(pushed?.vm);
    expect(paints[0]?.state, 'push batch: and the returned state').toBe(S1);

    // --- a batch whose observe returns the same state -----------------------------------------
    answer = (state) => state;
    server(1400);
    expect(observes.length, 'batch 2: one more observe').toBe(2);
    expect(observes[1]?.state, 'batch 2: the state the last observe returned').toBe(S1);
    expect(observes[1]?.now, 'batch 2: now is the clock').toBe(1400);
    expect(observes[1]?.renders, 'batch 2: after the render of the batch').toBe(
      shop.renders.length,
    );
    expect(paints.length, 'batch 2: the same state paints nothing').toBe(1);

    // --- a batch whose observe returns a new state --------------------------------------------
    answer = () => S2;
    server(1500);
    expect(observes.length, 'batch 3: one more observe').toBe(3);
    expect(observes[2]?.state, 'batch 3: still the kept state').toBe(S1);
    expect(paints.length, 'batch 3: a new state paints once').toBe(2);
    expect(paints[1]?.view, 'batch 3: into the view of the frame').toBe(shop);
    expect(paints[1]?.vm, 'batch 3: with the view model observe got').toBe(observes[2]?.vm);
    expect(paints[1]?.state, 'batch 3: and the returned state').toBe(S2);

    answer = (state) => state;
    server(1600);
    expect(observes.length, 'batch 4: one more observe').toBe(4);
    expect(observes[3]?.state, 'batch 4: the state batch 3 returned').toBe(S2);
    expect(paints.length, 'batch 4: no paint').toBe(2);

    // --- the next button gets the kept state, and init is not asked again ---------------------
    await pageUp(1700);
    expect(buttons.length, 'precondition: the press reached the shop frame').toBe(1);
    expect(buttons[0]?.state, 'the button gets the state the last observe returned').toBe(S2);
    expect(inits.length, 'init is not asked again').toBe(1);
    expect(dialogueCalls, 'the dialogue frame (no observe) saw no call from any batch').toEqual([]);

    // --- after the frame closes, a batch calls nothing for it ---------------------------------
    press('Escape', 1800);
    expect(stackNow(), 'precondition: Start closed the shop').toEqual([WORLD_FRAME]);
    const calls = (): unknown => ({
      viewModel: vms.length,
      init: inits.length,
      observe: observes.length,
      paint: paints.length,
    });
    const closed = calls();
    server(1900);
    expect(calls(), 'a batch after the close calls nothing for the closed frame').toEqual(closed);
  });

  it('CTL7D-6-BOOT-EVERY-FRAME: a store batch observes every open frame, not only the top one, bottom first; it still observes over a battle base, and before the player has joined', async () => {
    // WRONG IMPL KILLED (main.ts call-site mutants): a host handed only the top frame (the menu
    // covered by the box would never observe a batch), a walk from the top down (the box before
    // the menu), an observe skipped while the base is a battle (a dialogue the battle suspends
    // would miss the batches that replace its node), and an observe skipped before join
    // (identity '': a frame shown that early would miss every batch until the join).
    const log: Array<{ id: string; now: unknown }> = [];

    // --- before join: no onReady, a frame opened by its real pre-join path ----------------------
    // so-2 (named intentional change, SO2.3): the pre-join frame was the box stand-in shown by its
    // own flag and adopted by the mirror. A view shown off every open path is never a frame now,
    // and the menu (so the box) needs a joined identity, so the pre-join frame is help, which
    // Select opens before the join.
    await boot();
    swapAdapter('helpView', observingAdapter('helpView', log));
    press('KeyR', 1000);
    server(1010);
    expect(stackNow(), 'before join: precondition: the help frame is the one frame').toEqual([
      WORLD_FRAME,
      screenFrame('helpView'),
    ]);
    expect(log, 'before join: the batch observes the frame').toEqual([
      { id: 'helpView', now: 1010 },
    ]);

    // --- two frames at once: the box opened above the open menu --------------------------------
    // so-2 (named intentional change): was `openMenuAtWorld` then the box stand-in's flag; the box
    // now opens through its accelerator, which opens the menu beneath it.
    teardownBoot();
    await bootReady();
    server(1000);
    for (const id of ['menuView', 'boxView', 'dialogueView']) {
      swapAdapter(id, observingAdapter(id, log));
    }
    press('KeyB', 1100);
    log.length = 0;
    server(1200);
    expect(stackNow(), 'two frames: precondition: the box above the menu').toEqual([
      WORLD_FRAME,
      screenFrame('menuView'),
      screenFrame('boxView'),
    ]);
    expect(log, 'two frames: one batch observes both, bottom first').toEqual([
      { id: 'menuView', now: 1200 },
      { id: 'boxView', now: 1200 },
    ]);
    press('Escape', 1300);
    expect(stackNow(), 'precondition: Start closed both frames').toEqual([WORLD_FRAME]);

    // --- over a battle base: the conversation an Ongoing battle suspends ------------------------
    seedNpcs(1400);
    startConversation(1500);
    expect(stackNow(), 'battle: precondition: the conversation is the one frame').toEqual([
      WORLD_FRAME,
      screenFrame('dialogueView'),
    ]);
    log.length = 0;
    putBattle(BATTLE_ID, 1600);
    expect(stackNow(), 'battle: precondition: the conversation is suspended over it').toEqual([
      { kind: 'battle', battleId: '101' },
      screenFrame('dialogueView'),
    ]);
    expect(log, 'battle: the batch that brought the battle observes the dialogue').toEqual([
      { id: 'dialogueView', now: 1600 },
    ]);
    server(1700);
    expect(log, 'battle: and so does the next batch over the battle base').toEqual([
      { id: 'dialogueView', now: 1600 },
      { id: 'dialogueView', now: 1700 },
    ]);
  });
});

// ==========================================================================================
// ctl-8s: the Social seam (CTL8S.1-3)
// ==========================================================================================
//
// Same harness, one fresh main.ts per case. U, P and L and the menu leaves Social › Trades /
// Challenges / Rankings all go through ONE `openSocial(tab)`: the stack's frame is
// `{ kind: 'screen', id: 'social' }` for each of them (today they open `tradeView`, `pvpView` and
// `leaderboardView` frames: the Red), the tab's own root is the one shown, and `ScreenContext`
// reads the requested tab. The trade and pvp roots are the recording stand-ins (the PvP one shows
// and hides on `refresh(vm, forceVisible)` as the real view does); the leaderboard root is the REAL
// view over the shell's #leaderboard-overlay. A stand-in on the `social` frame records what the
// shell seats, lends and remembers.

/** The REAL leaderboard root, from the mounted shell. */
function boardRoot(): HTMLElement {
  const el = document.getElementById('leaderboard-overlay');
  if (el === null) throw new Error('#leaderboard-overlay must be in the shell');
  return el;
}

/** Which Social roots are shown: the trade and pvp stand-ins by their flags, the REAL leaderboard
 *  root by its display. */
function socialShown(): string[] {
  const shown: string[] = [];
  if (stubView('TradeView').visible) shown.push('trades');
  if (stubView('PvpView').visible) shown.push('challenges');
  if (boardRoot().style.display !== 'none') shown.push('rankings');
  return shown;
}

/** A Pending challenge from another player to the booted one. */
function incomingChallenge(challengeId: bigint): StoreBattleChallenge {
  return {
    challengeId,
    challenger: OTHER_IDENTITY,
    target: H.identity,
    challengerPartyIds: [],
    status: 'Pending',
    createdAtMs: 0n,
  };
}

/** A Pending challenge the booted player sent to another one (nothing incoming). */
function outgoingChallenge(challengeId: bigint): StoreBattleChallenge {
  return {
    challengeId,
    challenger: H.identity,
    target: OTHER_IDENTITY,
    challengerPartyIds: [],
    status: 'Pending',
    createdAtMs: 0n,
  };
}

/** Open the main menu at the world and press A on its Social row with the real menu keys (Down and
 *  Enter). uif-15b (UIF15B.1, named intentional change): Social is a root leaf that opens the
 *  Social frame with NO requested tab (bound tab null), so there is no sub-list walk. Was
 *  `openSocialLeaf(leaf, t)`: A on Social, Down to the leaf, A. Returns the clock after the last
 *  press. */
function openSocialRow(t: number): number {
  openMenuAtWorld(t);
  let at = t + 10;
  for (let i = 0; i < 8 && menuCursorNow() !== 'social'; i += 1) {
    press('ArrowDown', at);
    at += 10;
  }
  expect(menuCursorNow(), 'precondition: the menu cursor is on Social').toBe('social');
  press('Enter', at);
  return at + 10;
}

/** What a memory stand-in saw: each init and what it was handed, each LB step, each paint. */
interface MemoryLog {
  readonly inits: Array<{ readonly remembered: unknown; readonly state: object }>;
  readonly steps: Array<{ readonly state: unknown; readonly next: object }>;
  readonly paints: Array<{ readonly view: unknown; readonly state: unknown }>;
}
const newMemoryLog = (): MemoryLog => ({ inits: [], steps: [], paints: [] });

/** A stand-in adapter that records init's second argument (the remembered state), answers each LB
 *  with a NEW state and paints into the log; B and Start close its frame as the legacy adapter
 *  does. `remember` opts it in to cross-open memory. */
function memoryAdapter(log: MemoryLog, remember: boolean): unknown {
  return {
    ...(remember ? { remember: true } : {}),
    viewModel: () => ({}),
    init: (_vm: unknown, remembered?: unknown) => {
      const state = { n: 0, from: remembered };
      log.inits.push({ remembered, state });
      return state;
    },
    onButton: (_vm: unknown, state: unknown, btn: Pressed) => {
      if (btn.repeat) return { state, result: 'consumed' };
      if (btn.button === 'LB') {
        const prev = state as { readonly n?: number } | undefined;
        const next = { n: (prev?.n ?? -100) + 1 };
        log.steps.push({ state, next });
        return { state: next, result: 'consumed' };
      }
      if (btn.button === 'B') return { state, result: { kind: 'pop' } };
      if (btn.button === 'Start') return { state, result: { kind: 'popToBase' } };
      return { state, result: 'unhandled' };
    },
    paint: (view: unknown, _vm: unknown, state: unknown) => {
      log.paints.push({ view, state });
    },
  };
}

describe('main.ts the Social seam (runtime, ctl-8s)', { sequential: true }, () => {
  afterEach(teardownBoot);

  it('CTL8S-1-BOOT-MEMORY: a Social stand-in that opts in is seated and painted at open with no button or batch, from init(vm, undefined) after the first connect; reopened (through another tab) its init receives the state Social was closed with; a quest-log stand-in that did not opt in starts over on each open; and after the connection`s onReconnect, even with Social open across it, the next open remembers nothing', async () => {
    // WRONG IMPL KILLED: today's shell (opened() forgets every state: the reopen's init sees only
    // the view model); a Social open that does not seat the frame (nothing is painted until the
    // first button, so a remembered tab could not show at open); an open that seats with init(vm)
    // and drops the memory; a memory kept per panel instead of per frame (a reopen through P would
    // not see what U's visit left); a host that remembers for every adapter (the quest log would
    // reopen where it was closed); an onReady that does not forget (a pre-join U leaks into the
    // joined session); and an onReconnect that keeps the memory, or clears it but keeps the open
    // frame's state (the next open would remember the previous identity's screen).
    // --- before join: a pre-join open seeds a state; the first connect forgets it -------------
    await boot();
    server(1000);
    const social = newMemoryLog();
    swapAdapter('social', memoryAdapter(social, true));
    // ctl-11a: an accelerator opens its path through the main menu, whose screens read store state
    // keyed by identity, so U does nothing before the join.
    // so-2 (named intentional change, SO2.3): the pre-join Social frame was shown through the trade
    // stand-in's own flag and adopted by a batch's mirror. A view shown off every open path is never
    // a frame now, and Social has no pre-join open path, so the pre-join state is seeded by a frame
    // that does: help, which Select opens before the join. It opts in to cross-open memory like the
    // Social stand-in, with its own log (`preJoin`); the contract read below is unchanged: the first
    // connect forgets what a pre-join frame left behind.
    const preJoin = newMemoryLog();
    swapAdapter('helpView', memoryAdapter(preJoin, true));
    press('KeyR', 1005);
    expect(stackNow(), 'pre-join: precondition: the help frame is on the stack').toEqual([
      WORLD_FRAME,
      screenFrame('helpView'),
    ]);
    await pageUp(1020);
    expect(preJoin.steps.length, 'pre-join: precondition: the LB press stepped it').toBe(1);
    press('Escape', 1030);
    expect(stackNow(), 'pre-join: precondition: Start closed it').toEqual([WORLD_FRAME]);
    opts.onReady(H.identity);
    press('KeyR', 1040);
    expect(stackNow(), 'joined: precondition: help opens again').toEqual([
      WORLD_FRAME,
      screenFrame('helpView'),
    ]);
    expect(
      preJoin.inits.at(-1)?.remembered,
      'the first connect forgot the pre-join state: the reopen starts from nothing',
    ).toBeUndefined();
    expect(preJoin.inits.length, 'ANTI-VACUITY: the pre-join and the joined open both inited').toBe(
      2,
    );
    press('Escape', 1045);
    expect(stackNow(), 'joined: precondition: Start closed help').toEqual([WORLD_FRAME]);

    // --- joined: the open seats the frame and paints it, with no button and no batch ----------
    const at = {
      inits: social.inits.length,
      steps: social.steps.length,
      paints: social.paints.length,
    };
    // ctl-11a: U opens Social over the main menu (Social > Trades).
    press('KeyU', 1100);
    expect(stackNow(), 'precondition: U opened the Social frame').toEqual(SOCIAL_OVER_MENU);
    expect(social.inits.length - at.inits, 'the open seats the frame: one init').toBe(1);
    const first = social.inits.at(-1);
    expect(first?.remembered, 'the first connect forgot the pre-join state').toBeUndefined();
    expect(social.steps.length, 'no button reached it').toBe(at.steps);
    expect(social.paints.length - at.paints, 'painted once at open').toBe(1);
    expect(social.paints.at(-1)?.state, 'with the state init returned').toBe(first?.state);

    // --- a step, a close, and a reopen through another tab: init receives that state ----------
    await pageUp(1200);
    const closedWith = social.steps.at(-1)?.next;
    expect(social.steps.at(-1)?.state, 'precondition: the LB press stepped the seated state').toBe(
      first?.state,
    );
    press('KeyU', 1300);
    expect(stackNow(), 'precondition: the same key (acting as Start) closed Social').toEqual([
      WORLD_FRAME,
    ]);
    press('KeyP', 1400);
    expect(stackNow(), 'precondition: P opened the same Social frame').toEqual(SOCIAL_OVER_MENU);
    const reopened = social.inits.at(-1);
    expect(social.inits.length - at.inits, 'one more init, for the reopen').toBe(2);
    expect(
      reopened?.remembered,
      'the reopen`s init receives the state Social was closed with',
    ).toBe(closedWith);
    expect(social.paints.at(-1)?.state, 'and paints what init returned').toBe(reopened?.state);
    await pageUp(1500);
    const beforeReconnect = social.steps.at(-1)?.next;
    press('KeyP', 1600);
    expect(stackNow(), 'precondition: the same key (acting as Start) closed Social').toEqual([
      WORLD_FRAME,
    ]);

    // --- a frame that did not opt in starts over on each open ---------------------------------
    const quest = newMemoryLog();
    swapAdapter('questLogView', memoryAdapter(quest, false));
    let opens = 0;
    // ctl-11a: the quest log is opened by J (Q is LB now), over the main menu, and J over its own
    // screen acts as Start (the stand-in answers Start with popToBase), closing both.
    for (const t of [1700, 1900]) {
      press('KeyJ', t);
      expect(stackNow(), `quest log ${opens}: precondition: opened`).toEqual([
        WORLD_FRAME,
        screenFrame('menuView'),
        screenFrame('questLogView'),
      ]);
      await pageUp(t + 10);
      press('KeyJ', t + 20);
      expect(stackNow(), `quest log ${opens}: precondition: closed`).toEqual([WORLD_FRAME]);
      opens += 1;
    }
    expect(
      quest.inits.map((i) => i.remembered),
      'the quest log (not opted in) starts each open from init(vm, undefined)',
    ).toEqual([undefined, undefined]);
    expect(quest.steps.length, 'ANTI-VACUITY: one LB per open').toBe(2);
    for (const [i, step] of quest.steps.entries()) {
      expect(step.state, `quest log open ${i}: the LB steps from that open's own init`).toBe(
        quest.inits[i]?.state,
      );
    }

    // --- a reconnect clears the memory, even with Social open and holding a state --------------
    press('KeyU', 2100);
    expect(stackNow()).toEqual(SOCIAL_OVER_MENU);
    expect(
      social.inits.at(-1)?.remembered,
      'precondition: this open remembered the last close',
    ).toBe(beforeReconnect);
    await pageUp(2110);
    expect(social.steps.at(-1)?.state, 'precondition: the open frame holds a state').toBe(
      social.inits.at(-1)?.state,
    );
    opts.onReconnect(H.identity);
    press('KeyU', 2200);
    expect(stackNow(), 'precondition: U opened Social after the reconnect').toEqual(
      SOCIAL_OVER_MENU,
    );
    expect(
      social.inits.at(-1)?.remembered,
      'after the reconnect the open remembers nothing',
    ).toBeUndefined();
  });

  it('CTL8S-2-BOOT-SOCIAL-TAB: ScreenContext.socialTab reads null before any open, then trades, challenges and rankings after U, P and L and after each of the three menu leaves, already in the open`s own init; an incoming challenge binds no tab (ctl-13: it no longer auto-opens Social); it keeps its value after Social closes and reads null after a reconnect', async () => {
    // WRONG IMPL KILLED: no socialTab on the context (every read undefined); a value snapshotted
    // into the context at boot instead of a live getter (null forever); a tab bound AFTER the frame
    // is seated (the open's own init reads the previous tab); an open path that binds a fixed tab or
    // none (P, L, a menu leaf or the auto-show reading what the last U bound); a close that clears
    // the tab (the menu would read null after Social closes); and a reconnect that keeps it. Each
    // open below binds a tab different from the one bound before it.
    await bootReady();
    server(1000);
    const menuReads: unknown[] = [];
    swapAdapter(
      'menuView',
      readingAdapter(menuReads, (ctx) => ctx.socialTab),
    );
    const seatReads: unknown[] = [];
    const reads: unknown[] = [];
    swapAdapter('social', {
      viewModel: (ctx: CtxRead) => ctx.socialTab,
      init: (vm: unknown) => {
        seatReads.push(vm);
        return undefined;
      },
      onButton: (vm: unknown, state: unknown, btn: Pressed) => {
        if (btn.repeat) return { state, result: 'consumed' };
        if (btn.button === 'LB') {
          reads.push(vm);
          return { state, result: 'consumed' };
        }
        if (btn.button === 'B') return { state, result: { kind: 'pop' } };
        if (btn.button === 'Start') return { state, result: { kind: 'popToBase' } };
        return { state, result: 'unhandled' };
      },
    });

    await readAtMenu(1100);
    expect(menuReads, 'before any Social open: null').toEqual([null]);

    let t = 1200;
    /** Social is open on `tab`: its open's init and an LB read it; `close` shuts it; the menu reads
     *  it again afterwards. */
    const expectTab = async (
      label: string,
      tab: string,
      close: (at: number) => void,
    ): Promise<void> => {
      expect(stackNow(), `${label}: precondition: the Social frame is open`).toContainEqual(
        screenFrame('social'),
      );
      expect(seatReads.at(-1), `${label}: the open's own init already reads ${tab}`).toBe(tab);
      await pageUp(t + 10);
      expect(reads.at(-1), `${label}: a read on the open frame`).toBe(tab);
      close(t + 20);
      expect(stackNow(), `${label}: precondition: Social closed`).toEqual([WORLD_FRAME]);
      await readAtMenu(t + 30);
      expect(menuReads.at(-1), `${label}: it keeps its value after Social closes`).toBe(tab);
      t += 100;
    };

    const keys = [
      ['KeyU', 'trades'],
      ['KeyP', 'challenges'],
      ['KeyL', 'rankings'],
    ] as const;
    for (const [code, tab] of keys) {
      press(code, t);
      await expectTab(code, tab, (at) => void press(code, at));
    }
    // uif-15b (named intentional change, UIF15B.1): the three menu leaves are one Social row, which
    // binds NO tab (null); the frame's adapter picks its own. Was: three leaves binding trades,
    // challenges and rankings.
    t = openSocialRow(t);
    await expectTab('menu Social row', null as unknown as string, (at) => void press('Escape', at));

    // ctl-13 (named intentional change, CTL13.2): the challenge auto-show is deleted. An incoming
    // challenge opens no frame, so it binds no tab: the tab is still the last one a path bound
    // (null, from the Social row). Was: the auto-show opened Social on challenges and bound it.
    opts.store.upsertChallenge(incomingChallenge(41n));
    server(t);
    expect(stackNow(), 'no auto-show: the challenge opened nothing').toEqual([WORLD_FRAME]);
    expect(seatReads, 'no auto-show: nothing was seated for it').toHaveLength(4);
    opts.store.removeChallenge(41n);
    server(t + 20);
    await readAtMenu(t + 40);
    expect(menuReads.at(-1), 'no auto-show: the challenge bound no tab').toBe(null);

    // A reconnect clears it.
    opts.onReconnect(H.identity);
    await readAtMenu(t + 100);
    expect(menuReads.at(-1), 'after a reconnect: null').toBe(null);

    expect(menuReads, 'every menu read, in order').toEqual([
      null,
      'trades',
      'challenges',
      'rankings',
      null,
      null,
      null,
    ]);
    expect(reads, 'every read on the open Social frame, in order').toEqual([
      'trades',
      'challenges',
      'rankings',
      null,
    ]);
    expect(
      seatReads,
      'ANTI-VACUITY: one seat per open, four opens: U, P, L and the Social row (ctl-13: no auto-show; uif-15b: was six, the three menu leaves are one row)',
    ).toHaveLength(4);
  });

  it('CTL8S-3-BOOT-ONE-FRAME: U, P, L and the three menu leaves each put the ONE frame { kind: screen, id: social } on the stack (over the menu) with only that tab`s root shown; the same key closes it; a different social key while a panel shows closes it too (the Social frame is its own screen: the key acts as Start); and a battle arriving closes whichever panel shows and leaves the battle base', async () => {
    // ctl-11a (named intentional change): an accelerator opens its path over the main menu, so the
    // frame sits above `menuView`; and the Social keys are no longer refused over each other: with
    // Social on top any of U, P and L is "pressed with its own frame on top" and acts as Start.
    // Was: [world, social], and "a different social key while a panel shows changes nothing".
    // WRONG IMPL KILLED: today's three frames (`tradeView`, `pvpView` and `leaderboardView` on
    // `__game().stack`); an open that shows two roots (the previous panel left painted under the
    // new one); a social key that switches the panel or does nothing while another one shows (P over
    // the trade root must close the frame, as Start does); a same key that no longer closes; a menu
    // leaf that opens a frame of its own or closes the menu under it; and a battle drop that pops
    // the Social frame but leaves its panel painted under the battle.
    await bootReady();
    server(1000);
    const SOCIAL_STACK = SOCIAL_OVER_MENU;
    const keys = [
      ['KeyU', 'trades'],
      ['KeyP', 'challenges'],
      ['KeyL', 'rankings'],
    ] as const;
    let t = 1100;

    // Each key opens the one Social frame on its own root, and closes it again.
    for (const [code, tab] of keys) {
      press(code, t);
      expect(stackNow(), `${code}: the one Social frame`).toEqual(SOCIAL_STACK);
      expect(socialShown(), `${code}: only the ${tab} root is shown`).toEqual([tab]);
      press(code, t + 10);
      expect(stackNow(), `${code} again: Social closed`).toEqual([WORLD_FRAME]);
      expect(socialShown(), `${code} again: no root is shown`).toEqual([]);
      t += 100;
    }

    // A different social key while a panel shows closes the frame (ctl-11a: it is pressed with its
    // own frame on top, so it acts as Start; it does not switch panels and is not refused).
    let pairs = 0;
    for (const [openCode, openTab] of keys) {
      for (const [otherCode] of keys) {
        if (otherCode === openCode) continue;
        const label = `${otherCode} over ${openTab}`;
        press(openCode, t);
        expect(stackNow(), `${label}: precondition: the Social frame is open`).toEqual(
          SOCIAL_STACK,
        );
        expect(socialShown(), `${label}: precondition`).toEqual([openTab]);
        press(otherCode, t + 10);
        expect(stackNow(), `${label}: acts as Start: the bare world`).toEqual([WORLD_FRAME]);
        expect(socialShown(), `${label}: no root is left shown`).toEqual([]);
        pairs += 1;
        t += 100;
      }
    }
    expect(pairs, 'ANTI-VACUITY: six ordered pairs').toBe(6);

    // uif-15b (named intentional change, UIF15B.1): the three menu leaves are the one Social row,
    // which opens the same frame above the menu with no requested tab, so the real Social adapter
    // lands on the REMEMBERED tab: the last one opened above (L, rankings). Was: one open per leaf,
    // each on its own root.
    const remembered = keys[keys.length - 1][1];
    t = openSocialRow(t);
    expect(stackNow(), 'menu Social row: the one Social frame above the menu').toEqual([
      WORLD_FRAME,
      screenFrame('menuView'),
      screenFrame('social'),
    ]);
    expect(socialShown(), 'menu Social row: only the remembered tab`s root').toEqual([remembered]);
    press('Escape', t);
    expect(stackNow(), 'menu Social row: Start closed both').toEqual([WORLD_FRAME]);
    expect(socialShown()).toEqual([]);
    t += 100;

    // A battle arriving closes whichever panel shows.
    let battleId = BATTLE_ID;
    for (const [code, tab] of keys) {
      press(code, t);
      expect(socialShown(), `${tab}: precondition: shown`).toEqual([tab]);
      putBattle(battleId, t + 10);
      expect(stackNow(), `${tab}: the battle leaves only its base`).toEqual([
        { kind: 'battle', battleId: battleId.toString() },
      ]);
      expect(socialShown(), `${tab}: and its root is hidden`).toEqual([]);
      dropBattle(battleId, t + 20);
      expect(stackNow(), `${tab}: precondition: the world again`).toEqual([WORLD_FRAME]);
      battleId += 1n;
      t += 100;
    }
  });

  it('CTL8S-3-BOOT-PANELS: the Social frame`s adapter is lent a composite whose trades, challenges and rankings are the three view instances and whose chrome is one element; show(pvpView), show(leaderboardView), show(tradeView) each leave exactly that root shown, the chrome hosted by it, the stack and the adapter`s state untouched; a show of the shown panel re-renders and re-hosts nothing; and a show while another frame covers Social, or with Social closed, does nothing', async () => {
    // WRONG IMPL KILLED: a composite naming the wrong instance (a copy-pasted thunk lending the pvp
    // view as trades); a show that leaves the previous root painted (two dialogs at once); one that
    // pops and re-pushes the Social frame (the next button inits the adapter again: a tab switch
    // would reset the screen); one that does not move the chrome (a tab strip stays on a hidden
    // panel); one that re-renders the shown panel (a cursor or focus inside it is lost on every
    // paint); one that switches panels under a frame that covers Social (a dialog opened beneath
    // the claim overlay inverts the a11y stack); and one that opens a panel when Social is closed.
    await bootReady();
    server(1000);
    const { LeaderboardView } = await import('./ui/leaderboardView');
    const trade = stubView('TradeView');
    const pvp = stubView('PvpView');
    const lent: unknown[] = [];
    const inits: object[] = [];
    const steps: Array<{ readonly state: unknown; readonly next: object }> = [];
    swapAdapter('social', {
      viewModel: () => ({}),
      init: () => {
        const state = { n: 0 };
        inits.push(state);
        return state;
      },
      onButton: (_vm: unknown, state: unknown, btn: Pressed) => {
        if (btn.button === 'LB' && !btn.repeat) {
          const next = { n: ((state as { n?: number } | undefined)?.n ?? -100) + 1 };
          steps.push({ state, next });
          return { state: next, result: 'consumed' };
        }
        const closes = btn.button === 'Start' && !btn.repeat;
        return { state, result: closes ? { kind: 'popToBase' } : 'consumed' };
      },
      paint: (view: unknown) => {
        lent.push(view);
      },
    });
    // ctl-11a: U opens Social over the main menu, so every stack below carries `menuView` beneath it
    // (was [world, social]); Start (the stand-in's popToBase) closes both.
    const SOCIAL_STACK = SOCIAL_OVER_MENU;

    press('KeyU', 1100);
    expect(stackNow(), 'precondition: U opened the Social frame').toEqual(SOCIAL_STACK);
    await pageUp(1110);
    const view = lent.at(-1) as SocialFrameView | undefined;
    if (view === undefined) throw new Error('precondition: the Social frame painted its view');
    const kept = steps.at(-1)?.next;
    expect(kept, 'precondition: the LB press stepped the adapter').toBeDefined();
    expect(inits.length, 'precondition: one init').toBe(1);
    expect(view.trades, 'trades is the TradeView main.ts built').toBe(trade);
    expect(view.challenges, 'challenges is the PvpView main.ts built').toBe(pvp);
    expect(view.rankings, 'rankings is a real LeaderboardView').toBeInstanceOf(LeaderboardView);
    expect(view.chrome, 'one chrome element').toBeInstanceOf(HTMLElement);
    expect(trade.hosted.at(-1), 'U hosted the chrome in the trade root').toBe(view.chrome);
    expect(socialShown(), 'precondition: the trade root shows').toEqual(['trades']);

    // Each switch: that root alone, the chrome hosted by it, no stack edge, the state untouched.
    const switches: ReadonlyArray<readonly [SocialPanelId, string]> = [
      ['pvpView', 'challenges'],
      ['leaderboardView', 'rankings'],
      ['tradeView', 'trades'],
    ];
    let switched = 0;
    for (const [panel, tab] of switches) {
      const stub = panel === 'pvpView' ? pvp : trade;
      const hostedBefore = stub.hosted.length;
      view.show(panel);
      expect(socialShown(), `show(${panel}): that root alone`).toEqual([tab]);
      expect(stackNow(), `show(${panel}): the stack is unchanged`).toEqual(SOCIAL_STACK);
      if (panel === 'leaderboardView') {
        expect(boardRoot().firstElementChild, 'the chrome is the board root`s first child').toBe(
          view.chrome,
        );
        expect(view.rankings?.visible, 'the lent board is the one on screen').toBe(true);
      } else {
        expect(stub.hosted.length, `show(${panel}): the panel hosted the chrome once`).toBe(
          hostedBefore + 1,
        );
        expect(stub.hosted.at(-1), `show(${panel}): the chrome hosted by it`).toBe(view.chrome);
      }
      switched += 1;
    }
    expect(switched, 'ANTI-VACUITY: three switches').toBe(3);
    await pageUp(1200);
    expect(
      steps.at(-1)?.state,
      'the next button steps from the state kept before the switches',
    ).toBe(kept);
    expect(inits.length, 'the adapter was never initialised again').toBe(1);

    // A show of the panel already shown re-renders and re-hosts nothing.
    const tradeRenders = trade.renders.length;
    const tradeHosted = trade.hosted.length;
    view.show('tradeView');
    expect(trade.renders.length, 'the shown trade panel is not rendered again').toBe(tradeRenders);
    expect(trade.hosted.length, 'nor re-hosted').toBe(tradeHosted);
    expect(socialShown()).toEqual(['trades']);
    view.show('pvpView');
    const pvpRenders = pvp.renders.length;
    const pvpHosted = pvp.hosted.length;
    view.show('pvpView');
    expect(pvp.renders.length, 'the shown pvp panel is not refreshed again').toBe(pvpRenders);
    expect(pvp.hosted.length, 'nor re-hosted').toBe(pvpHosted);
    view.show('leaderboardView');
    const boardRow = document.getElementById('leaderboard-list')?.firstElementChild;
    expect(boardRow, 'precondition: the board rendered a row').toBeInstanceOf(HTMLElement);
    view.show('leaderboardView');
    expect(
      document.getElementById('leaderboard-list')?.firstElementChild,
      'the shown board is not rendered again',
    ).toBe(boardRow);
    expect(boardRoot().firstElementChild, 'the chrome stays first').toBe(view.chrome);
    expect(socialShown()).toEqual(['rankings']);

    // Covered by another frame, Social does not switch.
    view.show('tradeView');
    expect(socialShown(), 'precondition: the trade root shows').toEqual(['trades']);
    // so-2 (named intentional change, SO2.3): the claim frame covered Social through its stand-in's
    // own flag, adopted by a batch's mirror. A view shown off every open path is never a frame now,
    // so the claim view opens through the auth lifecycle (`onSignInFailed`), which pushes its frame
    // over Social; the view closing itself (its flag off) takes the frame with it on the next sync.
    // uif-16b (named intentional change): the sign-in failure opens the one Profile frame, so the
    // covering frame and its stand-in are profileView / ProfileView. Was: claimView / ClaimView.
    must(opts.onSignInFailed, 'onSignInFailed')('sign-in failed');
    expect(stackNow(), 'precondition: the claim frame covers Social').toEqual([
      ...SOCIAL_STACK,
      screenFrame('profileView'),
    ]);
    const forcedBefore = pvp.forced.length;
    view.show('pvpView');
    expect(socialShown(), 'covered: nothing switched').toEqual(['trades']);
    expect(pvp.forced.length, 'covered: the pvp panel was not refreshed').toBe(forcedBefore);
    expect(stackNow()).toEqual([...SOCIAL_STACK, screenFrame('profileView')]);
    stubView('ProfileView').visible = false;
    server(1400);
    expect(stackNow(), 'precondition: the claim frame closed').toEqual(SOCIAL_STACK);
    view.show('pvpView');
    expect(socialShown(), 'control: on top again, it switches').toEqual(['challenges']);

    // Social closed: a show opens nothing.
    press('Escape', 1500);
    expect(stackNow(), 'precondition: Start closed Social').toEqual([WORLD_FRAME]);
    expect(socialShown()).toEqual([]);
    view.show('leaderboardView');
    expect(socialShown(), 'closed: a show opens nothing').toEqual([]);
    expect(stackNow()).toEqual([WORLD_FRAME]);
  });

  it('CTL8S-3-BOOT-AUTO-SHOW: no challenge opens Social by itself (ctl-13 inverted the auto-show): a pending challenge the player SENT never does, an incoming one does not while the quest log or another overlay is open, nor over an Ongoing battle, nor on the first batch with no overlay open and a world base', async () => {
    // ctl-13 (named intentional change, CTL13.2): the auto-show half is INVERTED. An incoming
    // challenge opens nothing at any point; it is a banner + badge (src/main.notices.test.ts).
    // WRONG IMPL KILLED: today's auto-show (it pushes a `pvpView` frame of its own); an auto-show
    // that fires over another overlay (two dialogs) or over an Ongoing battle (a challenge dialog
    // over the fight; today the only guard is whether the battle VIEW is visible, never the stack's
    // base, and this harness's battle stand-in never shows); one that opens Social on the trade or
    // leaderboard root; and one that does not bind the tab (Social would open on what U last
    // bound).
    // ctl-8s round 2, WRONG IMPL KILLED (a measured round-1 survivor, pinned here): the auto-show
    // condition widened from `vm.incoming !== null` to `vm.incoming !== null || vm.outgoing !==
    // null` (the player's OWN pending challenge would pop the Challenges dialog over the world on
    // the next batch, every batch until it is answered).
    await bootReady();
    server(1000);
    const seatReads: unknown[] = [];
    swapAdapter('social', {
      viewModel: (ctx: CtxRead) => ctx.socialTab,
      init: (vm: unknown) => {
        seatReads.push(vm);
        return undefined;
      },
      onButton: (_vm: unknown, state: unknown, btn: Pressed) => ({
        state,
        result: btn.button === 'Start' && !btn.repeat ? { kind: 'popToBase' } : 'consumed',
      }),
    });

    // Not for a challenge the player sent: nothing open, a world base, an outgoing one only.
    expect(stackNow(), 'outgoing: precondition: nothing open over the world').toEqual([
      WORLD_FRAME,
    ]);
    opts.store.upsertChallenge(outgoingChallenge(50n));
    server(1050);
    expect(
      opts.store.allChallenges().map((c) => [c.challengeId, c.challenger, c.target, c.status]),
      'outgoing: precondition: the batch carried the player`s own pending challenge, and no other',
    ).toEqual([[50n, H.identity, OTHER_IDENTITY, 'Pending']]);
    expect(stackNow(), 'outgoing: no Social frame').toEqual([WORLD_FRAME]);
    expect(socialShown(), 'outgoing: no Social root shown').toEqual([]);
    expect(seatReads, 'outgoing: nothing was seated').toEqual([]);
    server(1060);
    expect(stackNow(), 'outgoing: nor on the next batch').toEqual([WORLD_FRAME]);
    expect(socialShown()).toEqual([]);
    opts.store.removeChallenge(50n);

    // Not while the quest log is open. ctl-11a: it is opened by J (Q is LB now), over the main menu,
    // and J over its own screen acts as Start (closes both). The menu being open is one more reason
    // the auto-show holds back; the quest log is still the overlay the case is about.
    press('KeyJ', 1100);
    expect(stackNow(), 'quest log: precondition').toEqual([
      WORLD_FRAME,
      screenFrame('menuView'),
      screenFrame('questLogView'),
    ]);
    opts.store.upsertChallenge(incomingChallenge(51n));
    server(1200);
    expect(stackNow(), 'quest log: no Social over it').toEqual([
      WORLD_FRAME,
      screenFrame('menuView'),
      screenFrame('questLogView'),
    ]);
    expect(socialShown(), 'quest log: no Social root shown').toEqual([]);
    press('KeyJ', 1300);
    expect(stackNow(), 'quest log: precondition: closed').toEqual([WORLD_FRAME]);

    // The overlay guard on its own, with no menu open (ctl-11a: the quest log above now always has
    // the menu beneath it, which would hold the auto-show back by itself): a stand-in frame shown by
    // its flag, then closed with the challenge withdrawn so no batch opens Social under it.
    // so-2 (named intentional change, SO2.3): the overlay was the box stand-in shown by its own flag
    // (`visible = true; server(1320)`), adopted by the mirror. A view shown off every open path is
    // never a frame now, and every menu-opened screen has the menu beneath it, so the one real
    // overlay with no menu beneath is help (Select); it is opened and closed by its own key.
    press('KeyR', 1310);
    server(1320);
    expect(stackNow(), 'overlay: precondition: the help frame is the only one').toEqual([
      WORLD_FRAME,
      screenFrame('helpView'),
    ]);
    expect(socialShown(), 'overlay: no Social root shown over it').toEqual([]);
    opts.store.removeChallenge(51n);
    press('KeyR', 1330);
    server(1340);
    expect(stackNow(), 'overlay: precondition: closed, nothing pending').toEqual([WORLD_FRAME]);
    opts.store.upsertChallenge(incomingChallenge(51n)); // pending again, in the battle's own batch

    // Not over an Ongoing battle: the challenge is still pending in the batch that brings it.
    putBattle(BATTLE_ID, 1400);
    expect(stackNow(), 'battle: no Social over it').toEqual([{ kind: 'battle', battleId: '101' }]);
    expect(socialShown(), 'battle: no Social root shown').toEqual([]);
    server(1450);
    expect(stackNow(), 'battle: nor on the next batch').toEqual([
      { kind: 'battle', battleId: '101' },
    ]);
    expect(socialShown()).toEqual([]);

    // ctl-13 (named intentional change, CTL13.2): the battle ends and the first batch with no overlay
    // and a world base opens NOTHING. Was: it opened Social on Challenges (the pvp root alone, tab
    // challenges). The challenge is announced by the banner and answered with Y then Enter instead.
    dropBattle(BATTLE_ID, 1500);
    expect(
      opts.store.allChallenges().map((c) => [c.challengeId, c.status]),
      'world: precondition: the incoming challenge is still pending in the store',
    ).toEqual([[51n, 'Pending']]);
    expect(stackNow(), 'world: no frame opened for it').toEqual([WORLD_FRAME]);
    expect(socialShown(), 'world: no root shown').toEqual([]);
    server(1600);
    expect(stackNow(), 'world: nor on the next batch').toEqual([WORLD_FRAME]);
    expect(seatReads, 'nothing was ever seated for the challenge').toEqual([]);
  });

  it('CTL8S-3-BOOT-NESTED-RENDERS: Social > Challenges opened from the menu shows the pvp root above the menu, and a store batch keeps it shown, refreshed with forceVisible true', async () => {
    // WRONG IMPL KILLED: today's pvp listener (`forceVisible` is false whenever another overlay
    // shows, and the main menu beneath Social counts: the next batch hides the panel the player
    // just opened); a listener that keeps it shown but stops refreshing it (its rows go stale); and
    // one that refreshes it twice per batch.
    await bootReady();
    server(1000);
    const pvp = stubView('PvpView');
    // uif-15b: the menu row binds no tab, so Challenges is opened by its accelerator P (which picks
    // the Social row through the menu and binds the tab): the frame still sits above the menu.
    press('KeyP', 1100);
    const t = 1200;
    expect(pvp.visible, 'precondition: Challenges opened above the menu').toBe(true);
    const forcedBefore = pvp.forced.length;
    server(t + 100);
    expect(pvp.visible, 'the batch keeps the nested Challenges panel shown').toBe(true);
    expect(
      pvp.forced.slice(forcedBefore),
      'refreshed once by the batch, with forceVisible true',
    ).toEqual([true]);
    expect(stackNow(), 'Social stays above the menu').toEqual([
      WORLD_FRAME,
      screenFrame('menuView'),
      screenFrame('social'),
    ]);
    expect(socialShown()).toEqual(['challenges']);
  });

  it('CTL8S-3-BOOT-HOTKEY-AFTER-SWITCH: after the Social adapter switched the shown panel through its lent view, every Social key closes the frame (the key of the panel now shown, the key whose tab the open bound, or the third one: the Social frame is on top, so the key acts as Start), with the shown root, socialTab and the adapter`s seat untouched until it closes; every such keydown is consumed; and while another frame covers Social a Social key replaces the covering frame and Social with its own tab`s path', async () => {
    // ctl-11a (named intentional change): an accelerator pressed with its own frame on top acts as
    // Start, and the Social frame is the own frame of U, P and L alike, so the "key of the shown
    // panel / key that opened it" rule and the "any other Social key changes nothing" arm are
    // retired: all three keys close it. And an accelerator replaces whatever screen is open, so
    // under the claim frame that covers Social a Social key no longer does nothing: it pops claim,
    // Social and menu to the base and opens its own tab. Every stack gains the menu beneath Social.
    // WRONG IMPL KILLED: today's rule, where only the key of the SHOWN panel may close (U opened
    // Trades, the adapter switched to Challenges, and U is now refused by the trade panel's own
    // verdict over the pvp root: the key that opened the frame no longer closes it, the Red; the
    // same for L after Rankings switched to Trades); the opposite rule, where only the bound key
    // closes (P on the switched-to pvp panel would do nothing); a "third key does nothing" rule
    // (L over a pvp panel U opened); a third key that switches the panel or rebinds the requested
    // tab (`openSocial` re-run for it, the socialTab check below); a replace under the covering
    // frame that leaves the claim frame up, opens the wrong tab or keeps the old binding; and a
    // branch that drops `preventDefault` on a key it handles.
    await bootReady();
    server(1000);
    const views: SocialFrameView[] = [];
    const ctxs: CtxRead[] = [];
    let inits = 0;
    swapAdapter('social', {
      viewModel: (ctx: CtxRead) => {
        ctxs.push(ctx);
        return undefined;
      },
      init: () => {
        inits += 1;
        return { n: inits };
      },
      onButton: (_vm: unknown, state: unknown, btn: Pressed) => ({
        state,
        result: btn.button === 'Start' && !btn.repeat ? { kind: 'popToBase' } : 'consumed',
      }),
      paint: (view: unknown) => {
        views.push(view as SocialFrameView);
      },
    });
    const SOCIAL_STACK = SOCIAL_OVER_MENU;
    const TAB_OF: Readonly<Record<SocialPanelId, string>> = {
      tradeView: 'trades',
      pvpView: 'challenges',
      leaderboardView: 'rankings',
    };
    /** The requested tab, read live through a context the stand-in was handed. */
    const socialTabNow = (): unknown => ctxs.at(-1)?.socialTab;
    const keydowns: KeyboardEvent[] = [];
    const key = (code: string, at: number): void => {
      keydowns.push(press(code, at));
    };
    /** Open Social with `code`, then switch to `panel` through the view the open painted. */
    const openThenSwitch = (code: string, tab: string, panel: SocialPanelId, at: number): void => {
      key(code, at);
      expect(stackNow(), `${code}: precondition: the Social frame opened`).toEqual(SOCIAL_STACK);
      expect(socialTabNow(), `${code}: precondition: the open bound ${tab}`).toBe(tab);
      const view = views.at(-1);
      if (view === undefined) throw new Error(`${code}: precondition: the open painted its view`);
      view.show(panel);
      expect(socialShown(), `${code}, show(${panel}): precondition: that root alone`).toEqual([
        TAB_OF[panel],
      ]);
      expect(stackNow(), `${code}, show(${panel}): precondition: the same frame`).toEqual(
        SOCIAL_STACK,
      );
    };
    let t = 1100;

    // (1) The key that opened it: U opened Trades, the adapter showed Challenges, U closes Social.
    openThenSwitch('KeyU', 'trades', 'pvpView', t);
    key('KeyU', t + 10);
    expect(stackNow(), 'U after the switch to Challenges: the opening key closes Social').toEqual([
      WORLD_FRAME,
    ]);
    expect(socialShown(), 'U after the switch: no root is left shown').toEqual([]);
    t += 100;

    // (2) The key of the panel now shown: P closes the Social frame U opened.
    openThenSwitch('KeyU', 'trades', 'pvpView', t);
    key('KeyP', t + 10);
    expect(stackNow(), 'P on the shown Challenges panel: closes Social').toEqual([WORLD_FRAME]);
    expect(socialShown(), 'P: no root is left shown').toEqual([]);
    t += 100;

    // (3) Neither: L over the Challenges panel U opened closes it too (was: changes nothing), and
    // it neither rebinds socialTab nor seats the frame again on the way.
    openThenSwitch('KeyU', 'trades', 'pvpView', t);
    const initsBefore = inits;
    key('KeyL', t + 10);
    expect(stackNow(), 'L (neither key): acts as Start').toEqual([WORLD_FRAME]);
    expect(socialShown(), 'L: no root is left shown').toEqual([]);
    expect(socialTabNow(), 'L: socialTab is not rebound').toBe('trades');
    expect(inits, 'L: the frame is not seated again').toBe(initsBefore);
    t += 100;

    // (4) L opened Rankings, the adapter showed Trades: P (neither key) closes it, and so does L.
    openThenSwitch('KeyL', 'rankings', 'tradeView', t);
    key('KeyP', t + 10);
    expect(stackNow(), 'P over Trades opened by L: acts as Start').toEqual([WORLD_FRAME]);
    expect(socialShown(), 'P: no root is left shown').toEqual([]);
    expect(socialTabNow(), 'P: socialTab is not rebound').toBe('rankings');
    t += 100;
    openThenSwitch('KeyL', 'rankings', 'tradeView', t);
    key('KeyL', t + 10);
    expect(stackNow(), 'L after the switch to Trades: the opening key closes Social').toEqual([
      WORLD_FRAME,
    ]);
    expect(socialShown(), 'L after the switch: no root is left shown').toEqual([]);
    t += 100;

    // (5) Control, no switch: P opens Challenges, and U over it closes it (it used to do nothing).
    key('KeyP', t);
    expect(stackNow(), 'control: P opened Social').toEqual(SOCIAL_STACK);
    expect(socialShown(), 'control: on Challenges').toEqual(['challenges']);
    key('KeyU', t + 10);
    expect(stackNow(), 'control: U over Challenges opened by P: acts as Start').toEqual([
      WORLD_FRAME,
    ]);
    expect(socialShown(), 'control: no root is left shown').toEqual([]);
    expect(socialTabNow(), 'control: U rebound nothing').toBe('challenges');
    t += 100;

    // (6) Covered: the claim frame above Social. An accelerator replaces whatever screen is open,
    // so each Social key pops claim, Social and the menu to the base and opens ITS OWN tab afresh
    // (it used to close nothing and switch nothing).
    const tabOfKey = [
      ['KeyU', 'trades'],
      ['KeyP', 'challenges'],
      ['KeyL', 'rankings'],
    ] as const;
    let replaced = 0;
    for (const [code, tab] of tabOfKey) {
      openThenSwitch('KeyU', 'trades', 'pvpView', t);
      // so-2 (named intentional change, SO2.3): the claim frame was pushed by flipping its stand-in's
      // flag and letting a batch's mirror adopt it (`visible = true; server(t + 10)`). A view shown
      // off every open path is never a frame now: the auth lifecycle opens it over Social.
      // uif-16b (named intentional change): the sign-in failure opens the one Profile frame, so the
      // covering frame and its stand-in are profileView / ProfileView. Was: claimView / ClaimView.
      must(opts.onSignInFailed, 'onSignInFailed')('sign-in failed');
      const COVERED = [...SOCIAL_STACK, screenFrame('profileView')];
      expect(stackNow(), `covered ${code}: precondition: the claim frame covers Social`).toEqual(
        COVERED,
      );
      key(code, t + 20);
      expect(stackNow(), `covered: ${code} opens Social afresh over the menu`).toEqual(
        SOCIAL_STACK,
      );
      expect(stubView('ProfileView').visible, `covered: ${code} closed the claim frame`).toBe(
        false,
      );
      expect(socialShown(), `covered: ${code} shows its own ${tab} root`).toEqual([tab]);
      expect(socialTabNow(), `covered: ${code} binds ${tab}`).toBe(tab);
      key(code, t + 30);
      expect(stackNow(), `covered: ${code} again acts as Start`).toEqual([WORLD_FRAME]);
      replaced += 1;
      t += 100;
    }
    expect(replaced, 'ANTI-VACUITY: three covered presses').toBe(3);

    // Every Social keydown above, closing or replacing, was consumed.
    expect(keydowns.length, 'ANTI-VACUITY: twenty-one Social keydowns').toBe(21);
    expect(
      keydowns.filter((e) => !e.defaultPrevented).map((e) => e.code),
      'every Social keydown is consumed',
    ).toEqual([]);
  });
});

// ==========================================================================================
// ctl-10a: healing happens only at a bound healer (CTL10A.4)
// ==========================================================================================

describe('main.ts no Box heal (runtime, ctl-10a)', { sequential: true }, () => {
  afterEach(teardownBoot);

  it('CTL10A-4-NO-BOX-HEAL-HANDLER: the BoxView main.ts constructs gets no onHealParty callback, and with heal locations 7 and 9 loaded a healParty command with locationId 9 sends exactly 9 (not the store`s first pad) and reports nothing', async () => {
    // WRONG IMPL KILLED (B13): a Box still handed a heal callback in main.ts's handler object
    // (runtime data the type check does not see), and a healParty arm that sends the store's first
    // loaded location (7 here) instead of the command's own id.
    await bootReady();
    server(1000);
    const box = H.handlers.BoxView;
    if (box === undefined) throw new Error('BoxView was never constructed by main.ts');
    expect(Object.hasOwn(box, 'onHealParty'), 'the Box gets no Heal Party callback').toBe(false);
    expect(typeof box.onSetNickname, 'control: the Box`s other callbacks are wired').toBe(
      'function',
    );
    expect(typeof box.onSetPartySlot).toBe('function');

    seedDispatchFixture();
    server(1010);
    expect(
      opts.store
        .healLocations()
        .map((l) => l.locationId)
        .sort(),
      'precondition: heal locations 7 and 9 are loaded',
    ).toEqual([7, 9]);
    const status = document.getElementById('status');
    if (status === null) throw new Error('#status must exist once booted');
    const issue: { command: unknown } = { command: { kind: 'healParty', locationId: 9 } };
    swapAdapter('menuView', commandAdapter(issue));
    openMenuAtWorld(1020);

    H.calls = [];
    status.textContent = '';
    clearToast();
    const down = await pageUp(1100);
    expect(down.defaultPrevented, 'the routed press is consumed').toBe(true);
    expect(H.calls, 'the command`s id is sent, not the first pad`s').toEqual([
      { name: 'healParty', args: { locationId: 9 } },
    ]);
    expect(toastText(), 'and nothing is reported').toBe('');
    expect(statusText(), 'nor on the status line').toBe('');
  });
});

// ==========================================================================================
// so-2: the movement gate and the three tables, by source shape (SO2.5, SO2.6)
// ==========================================================================================
//
// HONEST SCOPE. Both claims are about main.ts's own shape, which nothing observable reaches: every
// production read of the movement gate is preceded by a sync (a keydown syncs on both sides, a frame
// syncs first, a batch syncs in its last listener), so a gate read that ALSO syncs, closes or opens a
// frame is indistinguishable from one that does not by any booted behaviour. The pins below are the
// structural guard, run over main.ts with every comment blanked (a scanner that skips string,
// template and regex literals, so a quote inside a comment cannot swallow code and a decoy
// `function movementGate(` in a comment is not counted). A body runs from its column-0 header to the
// closing brace at column 0.

/** `src` with every comment blanked (line breaks kept, so column-0 anchors hold). */
function so2StripComments(src: string): string {
  const n = src.length;
  const SUBST = '$' + '{';
  /** Scan code from `at`; inside a template substitution, stop after the `}` that closes it. */
  function scan(at: number, inSubst: boolean): [string, number] {
    let out = '';
    let i = at;
    let depth = 0;
    let prev = '';
    while (i < n) {
      const c = src.charAt(i);
      const d = src.charAt(i + 1);
      if (c === '/' && d === '/') {
        while (i < n && src.charAt(i) !== '\n') i += 1;
      } else if (c === '/' && d === '*') {
        const end = src.indexOf('*/', i + 2);
        const stop = end < 0 ? n : end + 2;
        out += src.slice(i, stop).replace(/[^\n]/g, ' ');
        i = stop;
      } else if (c === '"' || c === "'") {
        let j = i + 1;
        while (j < n && src.charAt(j) !== c) j += src.charAt(j) === '\\' ? 2 : 1;
        out += src.slice(i, j + 1);
        i = j + 1;
        prev = c;
      } else if (c === '`') {
        out += c;
        i += 1;
        while (i < n && src.charAt(i) !== '`') {
          if (src.charAt(i) === '\\') {
            out += src.slice(i, i + 2);
            i += 2;
          } else if (src.startsWith(SUBST, i)) {
            const [inner, next] = scan(i + 2, true);
            out += `${SUBST}${inner}}`;
            i = next;
          } else {
            out += src.charAt(i);
            i += 1;
          }
        }
        out += '`';
        i += 1;
        prev = '`';
      } else if (c === '/' && (prev === '' || '(,=:[!&|?{};'.includes(prev))) {
        let j = i + 1;
        let inClass = false;
        while (j < n && (src.charAt(j) !== '/' || inClass)) {
          const ch = src.charAt(j);
          if (ch === '\\') j += 1;
          else if (ch === '[') inClass = true;
          else if (ch === ']') inClass = false;
          j += 1;
        }
        j += 1;
        while (/[a-z]/.test(src.charAt(j))) j += 1;
        out += src.slice(i, j);
        i = j;
        prev = '/';
      } else {
        if (inSubst && c === '}' && depth === 0) return [out, i + 1];
        if (c === '{') depth += 1;
        if (c === '}') depth -= 1;
        out += c;
        if (!/\s/.test(c)) prev = c;
        i += 1;
      }
    }
    return [out, n];
  }
  return scan(0, false)[0];
}

/** main.ts, comments blanked, as lines. */
const so2MainLines = (): string[] =>
  so2StripComments(
    readFileSync(pathJoin(pathDirname(fileURLToPath(import.meta.url)), 'shell/frames.ts'), 'utf8'),
  ).split('\n');

/** The lines strictly between the one column-0 line that starts with `header` and the next line that
 *  is exactly `closer`. */
function so2BodyOf(lines: readonly string[], header: string, closer: string): string[] {
  const at = lines.flatMap((l, i) => (l.startsWith(header) ? [i] : []));
  expect(at, `exactly one column-0 \`${header}\` in main.ts`).toHaveLength(1);
  const start = at[0] as number;
  const end = lines.findIndex((l, i) => i > start && l === closer);
  expect(end, `\`${header}\` closes at column 0`).toBeGreaterThan(start);
  return lines.slice(start + 1, end);
}

describe('main.ts source shape (so-2)', () => {
  it('SO2-5-GATE-PURE: the bodies of movementGate() and worldBaseLive() contain no syncStack, no contextStack assignment, no contextStep, runStackCommands, hideFrame or openFrame, and no view show() or hide()', () => {
    // WRONG IMPL KILLED: a gate read that still re-mirrors the stack (`syncStack()` in worldBaseLive:
    // today's shape, so a gate read can push, pop and close frames), one that assigns the stack or
    // steps it, one that runs a stack command (a clearHeld or a close), one that hides or opens a
    // frame or shows or hides a view directly. The world sheet close (`screenHost.closeSheet()`)
    // stays allowed: the sheet is not a frame.
    const lines = so2MainLines();
    const gate = so2BodyOf(lines, 'function movementGate(', '}').join('\n');
    const live = so2BodyOf(lines, 'function worldBaseLive(', '}').join('\n');
    expect(gate, 'ANTI-VACUITY: movementGate reads worldBaseLive').toMatch(/\bworldBaseLive\s*\(/);
    expect(live, 'ANTI-VACUITY: worldBaseLive reads the stack through movementEnabled').toMatch(
      /\bmovementEnabled\s*\(/,
    );
    const forbidden: ReadonlyArray<readonly [string, RegExp]> = [
      ['syncStack', /\bsyncStack\b/],
      ['a contextStack assignment', /\bcontextStack\s*=(?![=>])/],
      ['contextStep', /\bcontextStep\b/],
      ['runStackCommands', /\brunStackCommands\b/],
      ['hideFrame', /\bhideFrame\b/],
      ['openFrame', /\bopenFrame\b/],
      ['a .show( call', /\.\s*show\s*\(/],
      ['a .hide( call', /\.\s*hide\s*\(/],
    ];
    let checked = 0;
    for (const [name, body] of [
      ['movementGate', gate],
      ['worldBaseLive', live],
    ] as const) {
      for (const [what, re] of forbidden) {
        expect(re.test(body), `${name} must not contain ${what}`).toBe(false);
        checked += 1;
      }
    }
    expect(checked, 'ANTI-VACUITY: two bodies x eight needles').toBe(16);
  });

  it('SO2-6-SHAPE: overlayProbes, overlayHandles and screenViews are three separate const declarations whose literals have exactly the keys battleView and dialogueView, each dialogueView row the byte-identical thunk of its own key, with the dialogue handle the one undefined', () => {
    // WRONG IMPL KILLED: an 18-row table left in place (today's shape), a table that kept a player
    // row (a view the mirror would again see), one that lost the dialogue or battle row, a sibling
    // thunk copy-pasted onto the wrong key (`battleView: () => dialogueView?.visible ?? false`), a
    // dialogue handle that hides a live conversation (it strands the server row), and three tables
    // merged into one registry (or two declared from a third).
    // bt-12 (named intentional change, plan REV 2 A1): the battleView VALUE clause is dropped — the
    // three battle rows now route through the battle-view helpers (the frame is shown by the 1v1
    // view, the deploy panel or the results panel), and their behaviour is proven at runtime by
    // BT12-1-BOOT-FRAME-OWNER (the probe and the handle) and BT12-2-BOOT-DEPLOY (the lending). The key
    // roster, the dialogueView rows and the three-declarations check stay.
    const lines = so2MainLines();
    const tables = [
      {
        header: 'const overlayProbes',
        value: (key: string) => `() => ${key}?.visible ?? false`,
      },
      {
        header: 'const overlayHandles',
        value: (key: string) => (key === 'dialogueView' ? 'undefined' : `() => ${key}?.hide()`),
      },
      { header: 'const screenViews', value: (key: string) => `() => ${key}` },
    ];
    for (const table of tables) {
      const rows = so2BodyOf(lines, table.header, '};')
        .map((l) => l.trim())
        .filter((l) => l !== '')
        .map((l) => {
          const m = /^(\w+):\s*(.*),$/.exec(l);
          if (m === null) throw new Error(`${table.header}: not a table row: ${l}`);
          return [m[1] as string, m[2] as string] as const;
        });
      expect(
        rows.map(([key]) => key).sort(),
        `${table.header}: exactly the two mirrored keys`,
      ).toEqual(['battleView', 'dialogueView']);
      for (const [key, value] of rows) {
        if (key === 'battleView') continue;
        expect(value, `${table.header}: the ${key} row`).toBe(table.value(key));
      }
    }
    const starts = tables.map((t) => lines.findIndex((l) => l.startsWith(t.header)));
    expect(new Set(starts).size, 'three declarations in three different places').toBe(3);
  });
});

// ==========================================================================================
// bt-12 (BT12.1 - BT12.4): the deploy and results panels own the battle frame by phase
// ==========================================================================================
//
// SOURCE OF TRUTH: spec BT12.1 (WHILE a my_tactical_battle row exists the tactical renderer owns
// the battleView frame — B17 battle-never-hidden — with the 1v1 renderer otherwise), BT12.2 (no
// deploy panel for a pack of 1; A deploys the remembered formation; Start confirms the editor
// through deploy_units), BT12.3 (a confirmed deploy's new my_formation row is what the next deploy
// sends) and BT12.4 (the results auto-advance after the cap and are skippable). Plan §3.7 (main.ts
// wiring) as amended by REV 2 A2 (a renderer switch under a frame first pops to the battle base), A6
// (confirm-mode Start opens the menu, edit-mode Start is the panel's), A7 (the countdown is
// `shouldAutoContinue` on the frame clock; a frame over the outcome pauses it), B2 (the updated
// formation is a non-party-order permutation; picks compared exactly) and B12 (Help on top pauses
// the countdown, closing it resumes it, exactly one pop).
//
// bt-17 (named intentional change, BT17.1): REV 2b B1's faithful 1v1 stand-in (`bt12Legacy()`, a
// root + battle-title + a11y show / hide grafted onto the mocked BattleView) is deleted with the 1v1
// view, and with it every assertion that read its root, refreshes or hides. A row-less anchor now
// shows NOTHING (the bt-17 describe at the end of this file pins it); every other assertion of the
// cases below stands as it was.
//
// Tactical rows reach the store the way the connection's flush delivers them: the store's own
// `reconcile…FromView` then a batch (`server(t)` flushes). Keys: A Enter, B Backspace, Start KeyM,
// Select KeyR, Down ArrowDown, RB PageDown. RED REASON: the store's tactical reconciles throw
// `bt-12: not implemented` on the API-freeze stub, and main.ts routes no tactical phase.

/** Not hidden: no `hidden` attribute and no inline display:none on the element or an ancestor. */
function bt12Displayed(el: Element): boolean {
  for (let node: Element | null = el; node !== null; node = node.parentElement) {
    if (node instanceof HTMLElement && (node.hidden || node.style.display === 'none')) return false;
  }
  return true;
}
/** Every displayed battle-title anchor under #app (the 1v1 view's and the panels'). */
const bt12Titles = (): Element[] =>
  [...document.querySelectorAll('#app [data-testid="battle-title"]')].filter(bt12Displayed);
/** Every displayed root claiming aria-modal="true", anywhere in the document. */
const bt12ModalRoots = (): Element[] =>
  [...document.querySelectorAll('[aria-modal="true"]')].filter(bt12Displayed);
const bt12Root = (cls: 'tactics-deploy' | 'tactics-results'): HTMLElement | null =>
  document.querySelector<HTMLElement>(`#app .${cls}`);
const bt12Shown = (cls: 'tactics-deploy' | 'tactics-results'): boolean => {
  const root = bt12Root(cls);
  return root !== null && bt12Displayed(root);
};
/** The stack as frame names: the base's kind, then each upper frame's id. */
const bt12Frames = (): string[] =>
  stackNow().map((f) => {
    const entry = f as { readonly kind: string; readonly id?: string; readonly owner?: string };
    return entry.id ?? entry.owner ?? entry.kind;
  });
/** The deploy_units sends so far, as reducer argument objects. */
const bt12Sends = (): unknown[] =>
  H.calls.filter((c) => c.name === 'deployUnits').map((c) => c.args);
const bt12Pick = (monsterId: bigint, slot: number) => ({ monsterId, slot });

function bt12Tactical(
  battleId: bigint,
  phase: StoreTacticalBattle['phase'],
  mapId = 13,
): StoreTacticalBattle {
  return {
    battleId,
    kind: 'Wild',
    format: 1,
    mapId,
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
/** The battle anchor (the 1v1 row the tactical battle rides on) with `party` as its party order. */
function bt12Anchor(battleId: bigint, outcome: string, party: readonly bigint[]): StoreBattle {
  return { ...battleRow(battleId, outcome), partyMonsterIds: [...party] };
}
/** An own monster named `m<id>` at `partySlot`, with `hp` of 29 HP (0: fainted). */
function bt12Monster(monsterId: bigint, partySlot: number, hp = 23): StoreMonsterPub {
  return { ...monster(monsterId, partySlot), currentHp: hp, statHp: 29 };
}

describe('bt-12: the deploy and results panels own the battle frame (BT12.1 - BT12.4)', {
  sequential: true,
}, () => {
  afterEach(() => {
    for (const r of recorded) r.target.removeEventListener(r.type, r.handler, r.options);
    recorded = [];
    while (restorers.length > 0) restorers.pop()?.();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    raf.cb = null;
    H.gate = null;
    H.frozen = false;
    window.history.replaceState(null, '', '/');
    document.body.replaceChildren();
  });

  it('the battle frame has exactly one owner at every step: nothing with no tactical row (bt-17: no 1v1 view), the deploy panel while Deploying (an identical batch keeps its dialog role), the tactical shell once Active (a Help frame over the Deploying base is popped first), and the results panel once Finished — one displayed battle title and one aria-modal root each time [BT12-1-BOOT-FRAME-OWNER]', async () => {
    // NAMED INTENTIONAL CHANGE (bt-12 B, plan REV B2.11): Active is now the tactical SHELL
    // (`.tactics-battle`), no longer the 1v1 interim, and the Active step carries unit rows (a real
    // battle has units). Was: "the 1v1 view once Active".
    // NAMED INTENTIONAL CHANGE (bt-17, BT17.1): the no-tactical-row step showed the 1v1 view; with
    // the view purged it shows NO battle root (zero titles, zero modal roots) while the stack keeps
    // the battle base. The stand-in's refresh / hide / role assertions are removed with it (the
    // ledger names each); every tactical-step assertion is unchanged.
    // WRONG IMPL KILLED (R1, R2, R6, A2): the deploy panel shown beside the 1v1 view (two titles,
    // two modal roots); a battle base with nothing shown (B17); the hidden 1v1 view hidden again on
    // an identical batch (its unguarded close strips the deploy root's dialog role, R1); the 1v1 view
    // refreshed (re-shown) while the panel owns the frame; a slot count not read off the tactical
    // row's map; a panel constructed eagerly for a legacy battle (a second battle-title for every
    // legacy flow, R6); a renderer switch under Help that leaves Help inert over a re-opened root
    // (A2); a Finished battle that keeps the 1v1 outcome instead of the results panel.
    await bootReady();
    server(1000);
    T12.mapCalls.length = 0;
    T12.slotCalls.length = 0;
    const B = 9_007_199_254_741_009n;
    const LEAD = 9_007_199_254_741_013n;
    const SECOND = 9_007_199_254_741_015n;
    const party = [LEAD, SECOND];
    opts.store.upsertMonster(bt12Monster(LEAD, 0));
    opts.store.upsertMonster(bt12Monster(SECOND, 1));
    const owner = (step: string, title: Element | null, root: Element): void => {
      const titles = bt12Titles();
      expect(titles.length, `${step}: exactly one displayed battle title under #app`).toBe(1);
      expect(titles[0] === title, `${step}: and it is the owner's`).toBe(true);
      const modal = bt12ModalRoots();
      expect(modal.length, `${step}: exactly one displayed aria-modal root`).toBe(1);
      expect(modal[0] === root, `${step}: and it is the owner's root`).toBe(true);
    };

    opts.store.upsertBattle(bt12Anchor(B, 'Ongoing', party));
    server(1100);
    expect(bt12Titles().length, 'no tactical row: no battle title is displayed (bt-17)').toBe(0);
    expect(bt12ModalRoots().length, 'no tactical row: no aria-modal root (bt-17)').toBe(0);
    expect(stackNow(), 'no tactical row: the battle base still holds the stack').toEqual([
      { kind: 'battle', battleId: String(B) },
    ]);
    expect(
      bt12Root('tactics-deploy'),
      'no deploy panel is built for a row-less anchor (R6)',
    ).toBeNull();
    expect(bt12Root('tactics-results'), 'nor a results panel').toBeNull();

    opts.store.reconcileTacticalBattlesFromView([bt12Tactical(B, 'Deploying')]);
    server(1200);
    const deploy = bt12Root('tactics-deploy');
    expect(deploy, 'Deploying: the deploy panel is built under #app').not.toBeNull();
    if (deploy === null) return;
    const deployTitle = deploy.querySelector('[data-testid="battle-title"]');
    owner('Deploying', deployTitle, deploy);
    expect(deploy.getAttribute('role'), 'Deploying: the deploy root is the dialog').toBe('dialog');
    // The slot count is asked of `tactics_deploy_slots`, never read off `tactics_map`.
    expect(T12.slotCalls, 'the slot count is asked for the tactical row`s own map (13)').toContain(
      13,
    );
    expect(stackNow(), 'the panel is the battle base`s own presentation, not a frame').toEqual([
      { kind: 'battle', battleId: String(B) },
    ]);

    server(1300);
    expect(
      deploy.getAttribute('role'),
      'an identical batch: the deploy root keeps the dialog',
    ).toBe('dialog');
    expect(deploy.getAttribute('aria-modal'), 'and aria-modal').toBe('true');
    owner('a second identical Deploying batch', deployTitle, deploy);

    press('KeyR', 1400);
    expect(bt12Frames(), 'precondition: Help is open over the Deploying base').toEqual([
      'battle',
      'helpView',
    ]);
    opts.store.reconcileBattleUnitsFromView([
      bt12bUnit(B, 1, { owner: H.identity, monsterId: LEAD, side: 'A', slot: 0, x: 1, y: 1 }),
      bt12bUnit(B, 2, { owner: null, monsterId: null, side: 'B', slot: 0, x: 5, y: 3, wild: 0 }),
    ]);
    opts.store.reconcileTacticalBattlesFromView([
      {
        ...bt12Tactical(B, 'Active'),
        initiative: [1, 2],
        turnState: { kind: 'Waiting', unitId: 1 },
      },
    ]);
    server(1500);
    expect(stackNow(), 'the switch first popped what sat over the battle base (A2)').toEqual([
      { kind: 'battle', battleId: String(B) },
    ]);
    const help = document.getElementById('help-overlay');
    expect(help !== null && bt12Displayed(help), 'Help is hidden').toBe(false);
    const shell = document.querySelector<HTMLElement>('#app .tactics-battle');
    expect(shell, 'Active: the tactical shell is built under #app').not.toBeNull();
    if (shell === null) return;
    owner(
      'Active (the tactical shell)',
      shell.querySelector('[data-testid="battle-title"]'),
      shell,
    );
    expect(shell.getAttribute('role'), 'the shell root is the dialog').toBe('dialog');
    expect(deploy.getAttribute('role'), 'the deploy root holds no dialog').toBeNull();
    expect(bt12Displayed(deploy), 'and is hidden').toBe(false);

    opts.store.upsertBattle(bt12Anchor(B, 'SideAWins', party));
    opts.store.reconcileTacticalBattlesFromView([bt12Tactical(B, 'Finished')]);
    server(1600);
    const results = bt12Root('tactics-results');
    expect(results, 'Finished: the results panel is built under #app').not.toBeNull();
    if (results === null) return;
    owner('Finished', results.querySelector('[data-testid="battle-title"]'), results);
    expect(results.getAttribute('role'), 'the results root is the dialog').toBe('dialog');
    expect(shell.getAttribute('role'), 'the shell root holds none').toBeNull();
    expect(bt12Displayed(shell), 'and is hidden').toBe(false);
    expect(bt12Frames(), 'the outcome frame over the world').toEqual(['world', 'battleView']);
  });

  it('at a bare Deploying battle A sends deploy_units once with the remembered formation resolved against the anchor`s party (fainted and stranger skipped), Start at the confirm screen opens the main menu and sends nothing, and in the editor Start is the panel`s: it sends the edited picks and no menu opens [BT12-2-BOOT-DEPLOY]', async () => {
    // WRONG IMPL KILLED (R2, A6): ops lent to the dead 1v1 view while the panel is shown (A reaches
    // no deploy: `screenViews.battleView` must lend the panel); the dispatch arm missing or sending
    // a different reducer or argument shape; empty picks sent; the party read in partySlot order
    // instead of the anchor's party order (they differ here); the remembered formation ignored; a
    // fainted or stranger id sent; `battleButton`'s tactical flag left false in the editor (Start
    // opens the menu instead of submitting) or set at the confirm screen (Start dead there).
    await bootReady();
    server(1000);
    const B = 9_007_199_254_741_017n;
    const P1 = 9_007_199_254_741_019n;
    const P2 = 9_007_199_254_741_021n;
    const P3 = 9_007_199_254_741_023n;
    const P4 = 9_007_199_254_741_025n;
    const STRANGER = 9_007_199_254_741_099n;
    opts.store.upsertMonster(bt12Monster(P1, 2));
    opts.store.upsertMonster(bt12Monster(P2, 0, 0));
    opts.store.upsertMonster(bt12Monster(P3, 3));
    opts.store.upsertMonster(bt12Monster(P4, 1));
    opts.store.reconcileFormationFromView([
      { ownerIdentity: H.identity, monsterIds: [P4, P2, STRANGER, P1] },
    ]);
    opts.store.upsertBattle(bt12Anchor(B, 'Ongoing', [P1, P2, P3, P4]));
    opts.store.reconcileTacticalBattlesFromView([bt12Tactical(B, 'Deploying')]);
    server(1100);
    expect(bt12Shown('tactics-deploy'), 'precondition: the deploy panel is shown').toBe(true);
    expect(bt12Frames(), 'precondition: a bare battle base').toEqual(['battle']);

    H.calls = [];
    press('Enter', 1200);
    await flush();
    const first = {
      battleId: B,
      picks: [bt12Pick(P4, 0), bt12Pick(P1, 1), bt12Pick(P3, 2)],
    };
    expect(
      bt12Sends(),
      'A sends deployUnits once: the remembered conscious ids, then the party in its order',
    ).toEqual([first]);

    press('KeyM', 1300);
    expect(bt12Frames(), 'Start at the confirm screen opens the main menu (CTL6C.1, A6)').toEqual([
      'battle',
      'menuView',
    ]);
    expect(bt12Sends(), 'and sends nothing').toHaveLength(1);
    press('Backspace', 1400);
    expect(bt12Frames(), 'B closes the menu').toEqual(['battle']);

    press('ArrowDown', 1500);
    press('Enter', 1600);
    expect(
      bt12Root('tactics-deploy')?.querySelector('.tactics-deploy-candidate'),
      'Down and A on Edit formation opened the editor',
    ).not.toBeNull();
    press('PageDown', 1700);
    press('Enter', 1800);
    press('KeyM', 1900);
    await flush();
    expect(bt12Frames(), 'Start in the editor is the panel`s: no menu opens').toEqual(['battle']);
    expect(bt12Sends(), 'Start sends the edited picks (RB wrapped to the first candidate)').toEqual(
      [first, { battleId: B, picks: [bt12Pick(P1, 0), bt12Pick(P4, 1), bt12Pick(P3, 2)] }],
    );
  });

  it('a battle first seen Active (a pack of 1, deployed server-side) never shows a deploy panel: the tactical shell keeps the frame, A sends no deploy, nothing asks the rules port before the battle and every map it asks is the battle`s own, through to its results [BT12-2-BOOT-PACK1-NO-PANEL]', async () => {
    // NAMED INTENTIONAL CHANGE (bt-12 B, plan REV B2.11): the frame owner at Active is the tactical
    // SHELL, never the deploy panel (was: "the 1v1 view keeps the frame"); the shell sizes its board
    // from `rules.map(row.mapId)`, so "the rules port is never asked for a map" becomes "nothing is
    // asked before the battle, and only the battle's own map after"; the battle carries unit rows.
    // WRONG IMPL KILLED: a deploy panel shown for any tactical row (a pack of 1 is auto-deployed,
    // BT12.2); a battle with nothing shown, or the 1v1 view kept at Active (B17, BT12.1); a rules
    // port bound or asked at boot (R7: the bind is lazy); a board sized off another map.
    T12.mapCalls.length = 0;
    T12.slotCalls.length = 0;
    await bootReady();
    server(1000);
    expect(T12.mapCalls, 'nothing asked the rules port at boot').toEqual([]);
    expect(T12.slotCalls, 'nor its deploy slot count').toEqual([]);
    const B = 9_007_199_254_741_027n;
    const P = 9_007_199_254_741_029n;
    opts.store.upsertMonster(bt12Monster(P, 0));
    opts.store.upsertBattle(bt12Anchor(B, 'Ongoing', [P]));
    opts.store.reconcileBattleUnitsFromView([
      bt12bUnit(B, 1, { owner: H.identity, monsterId: P, side: 'A', slot: 0, x: 1, y: 1 }),
      bt12bUnit(B, 2, { owner: null, monsterId: null, side: 'B', slot: 0, x: 5, y: 3, wild: 0 }),
    ]);
    opts.store.reconcileTacticalBattlesFromView([
      {
        ...bt12Tactical(B, 'Active'),
        initiative: [1, 2],
        turnState: { kind: 'Waiting', unitId: 1 },
      },
    ]);
    server(1100);
    expect(bt12Shown('tactics-deploy'), 'first seen Active: no deploy panel').toBe(false);
    const shell = document.querySelector<HTMLElement>('#app .tactics-battle');
    expect(shell !== null && bt12Displayed(shell), 'the battle is shown (B17): the shell').toBe(
      true,
    );
    // bt-17: was "and not the 1v1 view" (the stand-in's root hidden); now: the shell's title is the
    // one displayed battle title.
    expect(bt12Titles().length, 'and nothing else: one displayed battle title').toBe(1);
    server(1200);
    expect(bt12Shown('tactics-deploy'), 'a later Active batch: still none').toBe(false);
    H.calls = [];
    press('Enter', 1300);
    await flush();
    expect(bt12Sends(), 'A sends no deploy').toEqual([]);
    opts.store.upsertBattle(bt12Anchor(B, 'SideAWins', [P]));
    opts.store.reconcileTacticalBattlesFromView([bt12Tactical(B, 'Finished')]);
    server(1400);
    expect(bt12Shown('tactics-results'), 'its results show').toBe(true);
    expect(bt12Shown('tactics-deploy'), 'and no deploy panel ever did').toBe(false);
    expect(
      [...new Set(T12.mapCalls)],
      'every map the rules port was asked for is the battle`s own (13)',
    ).toEqual([13]);
    expect(
      T12.slotCalls.every((id) => id === 13),
      'and any deploy slot count it was asked is the battle`s own map`s',
    ).toBe(true);
  });

  it('after a confirmed deploy, the new my_formation row (an order that is not the party`s) is what the next Deploying battle`s A sends, slot by slot, and a two-spawn map takes its first two [BT12-3-BOOT-FORMATION-UPDATE]', async () => {
    // WRONG IMPL KILLED (B2): the remembered formation cached from the first battle or never read
    // (the second deploy re-sends party order); the formation read from the deploy picks instead of
    // my_formation; picks re-sorted into party order; a slot count hard-coded to 3 (the two-spawn
    // map would send three picks the server refuses).
    await bootReady();
    server(1000);
    const PA = 9_007_199_254_741_031n;
    const PB = 9_007_199_254_741_033n;
    const PC = 9_007_199_254_741_035n;
    const PD = 9_007_199_254_741_037n;
    const PARTY = [PA, PB, PC, PD];
    for (const [slot, id] of PARTY.entries()) opts.store.upsertMonster(bt12Monster(id, slot));
    const B1 = 9_007_199_254_741_039n;
    const B2 = 9_007_199_254_741_041n;
    const B3 = 9_007_199_254_741_043n;
    const deployAndSend = (battleId: bigint, mapId: number, t: number): void => {
      opts.store.upsertBattle(bt12Anchor(battleId, 'Ongoing', PARTY));
      opts.store.reconcileTacticalBattlesFromView([bt12Tactical(battleId, 'Deploying', mapId)]);
      server(t);
      expect(bt12Shown('tactics-deploy'), `battle ${battleId}: the deploy panel is shown`).toBe(
        true,
      );
      H.calls = [];
      press('Enter', t + 50);
    };
    const end = (battleId: bigint, t: number): void => {
      opts.store.reconcileTacticalBattlesFromView([bt12Tactical(battleId, 'Active')]);
      server(t);
      opts.store.removeBattle(battleId);
      opts.store.reconcileTacticalBattlesFromView([]);
      server(t + 50);
      expect(bt12Frames(), `battle ${battleId} is gone: the world again`).toEqual(['world']);
    };

    deployAndSend(B1, 13, 1100);
    await flush();
    expect(bt12Sends(), 'no memory yet: party order').toEqual([
      { battleId: B1, picks: [bt12Pick(PA, 0), bt12Pick(PB, 1), bt12Pick(PC, 2)] },
    ]);
    end(B1, 1200);

    opts.store.reconcileFormationFromView([
      { ownerIdentity: H.identity, monsterIds: [PC, PA, PD] },
    ]);
    server(1300);
    deployAndSend(B2, 13, 1400);
    await flush();
    expect(bt12Sends(), 'the next deploy sends the UPDATED formation, slot by slot').toEqual([
      { battleId: B2, picks: [bt12Pick(PC, 0), bt12Pick(PA, 1), bt12Pick(PD, 2)] },
    ]);
    end(B2, 1500);

    deployAndSend(B3, T12.twoSpawnMap, 1600);
    await flush();
    expect(bt12Sends(), 'a two-spawn map takes the formation`s first two').toEqual([
      { battleId: B3, picks: [bt12Pick(PC, 0), bt12Pick(PA, 1)] },
    ]);
  });

  it('a Finished battle`s results continue on their own once the outcome frame has been on top for the results cap, exactly once and never re-shown; A after the grace and B continue at once; a server conversation mirrored over the outcome pauses the countdown and its end restarts it [BT12-4-BOOT-RESULTS]', async () => {
    // WRONG IMPL KILLED (A7, B12, R9): no auto-advance; an advance before the cap, or on a wall
    // clock instead of the frame clock; a pop on every frame past the cap (the world base would
    // lose frames) or a batch that re-shows the dismissed results; a countdown that runs under a
    // frame covering the outcome and pops that frame or the outcome from under it (R2); a countdown
    // that resumes the OLD shown edge once the cover goes instead of restarting; A or B no longer
    // continuing the results.
    // Correction (coordinator, from the code: REV 2 A7 "a frame over the outcome pauses the
    // countdown and it restarts when the outcome resurfaces"): the cover was Help via Select, which
    // can never open over the outcome (battleView is EXCLUSIVE_TOP in ui/overlayRegistry.ts, and
    // toggleHelp opens only at a bare battle base or on an `allow` verdict). The cover is now the
    // server-owned conversation, the one frame that CAN sit above the outcome: the dialogue view in
    // this file is the REAL one, rendered from the store's conversation row every batch, so the
    // conversation is started and ended through the store (an NPC row and a conversation row).
    await bootReady();
    server(1000);
    const P = 9_007_199_254_741_045n;
    opts.store.upsertMonster(bt12Monster(P, 0));
    /** Battle `id` seen Ongoing + Active at `t`, then won + Finished at `t + 100`: the shown edge. */
    const finish = (id: bigint, t: number): number => {
      opts.store.upsertBattle(bt12Anchor(id, 'Ongoing', [P]));
      opts.store.reconcileTacticalBattlesFromView([bt12Tactical(id, 'Active')]);
      server(t);
      opts.store.upsertBattle(bt12Anchor(id, 'SideAWins', [P]));
      opts.store.reconcileTacticalBattlesFromView([bt12Tactical(id, 'Finished')]);
      server(t + 100);
      expect(bt12Frames(), `battle ${id}: the outcome frame is on the stack`).toEqual([
        'world',
        'battleView',
      ]);
      expect(bt12Shown('tactics-results'), `battle ${id}: showing the results panel`).toBe(true);
      return t + 100;
    };
    const clear = (id: bigint, t: number): void => {
      opts.store.removeBattle(id);
      opts.store.reconcileTacticalBattlesFromView([]);
      server(t);
    };
    const CAP = CAPS.resultsMs;

    const B1 = 9_007_199_254_741_047n;
    const shown = finish(B1, 1100);
    frame(shown + CAP - 1);
    await flush();
    expect(bt12Frames(), 'one ms before the cap: still up').toEqual(['world', 'battleView']);
    frame(shown + CAP);
    await flush();
    expect(bt12Frames(), 'at the cap: the outcome frame is popped').toEqual(['world']);
    expect(bt12Shown('tactics-results'), 'and the results panel hidden').toBe(false);
    frame(shown + 2 * CAP);
    await flush();
    server(shown + 2 * CAP + 50);
    expect(bt12Frames(), 'a later frame and batch neither re-show it nor pop again').toEqual([
      'world',
    ]);
    expect(bt12Shown('tactics-results'), 'the results stay dismissed').toBe(false);
    clear(B1, shown + 2 * CAP + 100);

    const B2 = 9_007_199_254_741_049n;
    const shown2 = finish(B2, 20_000);
    press('Enter', shown2 + OUTCOME_CONTINUE_GRACE_MS - 1);
    await flush();
    expect(bt12Frames(), 'A inside the grace is swallowed').toEqual(['world', 'battleView']);
    press('Enter', shown2 + OUTCOME_CONTINUE_GRACE_MS + 1);
    await flush();
    expect(bt12Frames(), 'A after the grace continues at once, long before the cap').toEqual([
      'world',
    ]);
    clear(B2, shown2 + 1_000);

    const B3 = 9_007_199_254_741_051n;
    const shown3 = finish(B3, 30_000);
    press('Backspace', shown3 + 7);
    await flush();
    expect(bt12Frames(), 'B continues at once').toEqual(['world']);
    clear(B3, shown3 + 1_000);

    const B4 = 9_007_199_254_741_053n;
    placeNpc(GUIDE_ENTITY, 'guide', 3, { kind: 'dialogue' }, 39_000);
    const shown4 = finish(B4, 40_000);
    startConversation(shown4 + 11);
    expect(
      bt12Frames(),
      'precondition: the server conversation is mirrored over the outcome',
    ).toEqual(['world', 'battleView', 'dialogueView']);
    frame(shown4 + CAP + 13);
    await flush();
    expect(
      bt12Frames(),
      'a frame over the outcome pauses the countdown: nothing is popped past the cap',
    ).toEqual(['world', 'battleView', 'dialogueView']);
    const closedAt = shown4 + CAP + 17;
    endConversation(closedAt);
    expect(bt12Frames(), 'the conversation ended: the outcome is on top again').toEqual([
      'world',
      'battleView',
    ]);
    frame(closedAt + CAP - 1);
    await flush();
    expect(
      bt12Frames(),
      'the countdown restarted when the outcome resurfaced (the old edge is long past)',
    ).toEqual(['world', 'battleView']);
    frame(closedAt + CAP);
    await flush();
    expect(bt12Frames(), 'and continues it at the cap from that moment').toEqual(['world']);
    frame(closedAt + 2 * CAP);
    await flush();
    expect(bt12Frames(), 'exactly once').toEqual(['world']);
  });
});

// --- bt-12 increment B: the tactical shell owns the Active phase; the countdown; X at the confirm ---
//
// SOURCE OF TRUTH: spec BT12.1 (WHILE a my_tactical_battle row exists THE tactical renderer SHALL own
// the battleView frame) and BT12.2 (the composition, X opens the editor, the "Still there?"
// countdown); plan memory/projects/monster-realm-bt-12-plan-b.md §2.10 as amended by REV B2.2 (the
// no-op guard), B2.3 (the in-flight release), B2.4 (ingest order and the per-battle watermark), B2.5
// (the VM mappers and fixtures, the slot count, the throwing batch), B2.8 (the countdown pump) and
// B2.11 (this file's wasm stub gains `tactics_tuning` / `tactics_next_initiative`).
//
// bt-17: there is no 1v1 view (its stand-in is deleted). Tactical rows reach the store through the store's
// own reconciles, then a batch (`server(t)`); every input is a key (A Enter, B Backspace, X Space,
// Start KeyM, Select KeyR, RB PageDown), never a click. Battle and monster ids sit past 2^53. RED
// REASON: main.ts keeps the 1v1 view at Active (no shell is built), the deploy slot count ignores the
// pack cap, the router swallows X, and no countdown is pumped.

const BT12B_STATS = { hp: 31, attack: 7, defense: 7, speed: 7, sp_attack: 7, sp_defense: 7 };

interface Bt12bUnitSpec {
  readonly owner: string | null;
  readonly monsterId: bigint | null;
  readonly side: 'A' | 'B';
  readonly slot: number;
  readonly x: number;
  readonly y: number;
  /** A wild's index (its stance is Aggressive); absent for a player's unit. */
  readonly wild?: number;
}

/** One `my_battle_units` row (the rules-facing `UnitRow` inside), Active at full HP with 6 AP. */
function bt12bUnit(battleId: bigint, unitId: number, s: Bt12bUnitSpec): StoreBattleUnit {
  return {
    unitId,
    battleId,
    owner: s.owner,
    monsterId: s.monsterId,
    affinity: 'Plant',
    row: {
      id: unitId,
      side: s.side,
      slot: s.slot,
      species_id: 1,
      level: 5,
      stats: BT12B_STATS,
      pos: { x: s.x, y: s.y },
      cur_hp: 31,
      status: null,
      budget: { ap: 6, strides_used: 0, attacks: 0, last: null },
      guard: false,
      first_stand: false,
      state: 'Active',
      stance: s.wild === undefined ? null : 'Aggressive',
      wild_index: s.wild ?? null,
    },
  };
}

/** The `my_tactical_battle` row of an Active battle on map 13. */
function bt12bTactical(
  battleId: bigint,
  kind: StoreTacticalBattle['kind'],
  o: {
    readonly initiative: readonly number[];
    readonly turnIdx: number;
    readonly turnState: StoreTacticalBattle['turnState'];
    readonly tiePrioritySide: 'A' | 'B';
    readonly round?: number;
    readonly phase?: StoreTacticalBattle['phase'];
  },
): StoreTacticalBattle {
  return {
    battleId,
    kind,
    format: 1,
    mapId: 13,
    contentVersion: 1,
    phase: o.phase ?? 'Active',
    round: o.round ?? 1,
    initiative: [...o.initiative],
    turnIdx: o.turnIdx,
    turnState: o.turnState,
    tiePrioritySide: o.tiePrioritySide,
    pendingPadMs: 0,
    attackDamageDealtA: 0,
    attackDamageDealtB: 0,
  };
}

/** A `my_battle_events` row: a RoundEnded whose round is `seq + 1` (one distinct ticker line each). */
function bt12bEvent(battleId: bigint, seq: number): StoreBattleEvent {
  return {
    eventId: battleId * 100n + BigInt(seq),
    battleId,
    seq,
    round: 1,
    payload: { tag: 'RoundEnded', value: { round: seq + 1 } },
  };
}

/** The page's epoch origin a countdown boot pins: with no clock sample, the server-time estimate
 *  reads performance time `p` as `CLOCK_ORIGIN + p`. An integer, so a deadline tick is exact. */
const CLOCK_ORIGIN = 1_750_000_000_000 - 1_000_000;
/** A `beforeImport` that pins `performance.timeOrigin` (read when the server clock is built). */
const pinClockOrigin = (): void => {
  vi.spyOn(performance, 'timeOrigin', 'get').mockReturnValue(CLOCK_ORIGIN);
};
/** What the wall clock reads in a countdown boot: an epoch instant no countdown here is near. */
const WALL_ELSEWHERE = 1_760_000_000_000;
/** The performance time at which the estimate reads `epochMs`, with no clock sample. */
const perfAt = (epochMs: number): number => epochMs - CLOCK_ORIGIN;

/** The own side-A `my_battle_clock` row of `battleId`. */
function bt12bClock(
  battleId: bigint,
  deadlineMs: bigint | null,
  windowOpenMs: bigint | null,
  player: string = H.identity,
): StoreBattleClock {
  return {
    clockId: battleId + 1n,
    battleId,
    side: 'A',
    player,
    windowSeq: 1,
    windowOpenMs,
    deadlineMs,
    windowsThisUnitTurn: 1,
    idleMsTotal: 0n,
    autopassCount: 0,
  };
}

/** The battle anchor: `player` is side A, `opponent` side B (the wild identity by default). */
function bt12bAnchor(
  battleId: bigint,
  outcome: string,
  party: readonly bigint[],
  player: string = H.identity,
  opponent: string = WILD_IDENTITY,
): StoreBattle {
  return {
    ...battleRow(battleId, outcome),
    playerIdentity: player,
    opponentIdentity: opponent,
    partyMonsterIds: [...party],
  };
}

const bt12bShell = (): HTMLElement | null =>
  document.querySelector<HTMLElement>('#app .tactics-battle');
const bt12bTicker = (): string[] =>
  [...(bt12bShell()?.querySelectorAll('.tactics-ticker > *') ?? [])].map(
    (el) => el.textContent ?? '',
  );
const bt12bRoundLines = (rounds: readonly number[]): string[] =>
  rounds.map((round) => i18n.tf('tactics.ticker.roundEnded', { round }));
/** The submit_queue sends so far: battle id, unit id and the entry tags. */
const bt12bSubmits = (): { battleId: unknown; unitId: unknown; tags: string[] }[] =>
  H.calls
    .filter((c) => c.name === 'submitQueue')
    .map((c) => {
      const a = c.args as { battleId: unknown; unitId: unknown; entries: { tag: string }[] };
      return { battleId: a.battleId, unitId: a.unitId, tags: a.entries.map((e) => e.tag) };
    });
const bt12bIdsOf = (root: ParentNode, selector: string): string[] =>
  [...root.querySelectorAll(selector)].map((el) => el.getAttribute('data-unit-id') ?? '');
const bt12bCountdowns = (): HTMLElement[] => [
  ...document.querySelectorAll<HTMLElement>('.tactics-countdown'),
];

describe('bt-12 B: the tactical shell owns the Active phase (BT12.1, BT12.2)', {
  sequential: true,
}, () => {
  const saved = { tuning: { ...T12.tuning }, slots: { ...T12.slots }, nextInit: T12.nextInit };
  afterEach(() => {
    T12.tuning = { ...saved.tuning };
    T12.slots = { ...saved.slots };
    T12.nextInit = saved.nextInit;
    for (const r of recorded) r.target.removeEventListener(r.type, r.handler, r.options);
    recorded = [];
    while (restorers.length > 0) restorers.pop()?.();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    raf.cb = null;
    H.gate = null;
    H.frozen = false;
    window.history.replaceState(null, '', '/');
    document.body.replaceChildren();
  });

  /** Exactly one displayed battle title (the owner's) and one displayed aria-modal root (it). */
  const owner = (step: string, root: Element | null): void => {
    expect(root, `${step}: the owner's root exists`).not.toBeNull();
    const titles = bt12Titles();
    expect(titles.length, `${step}: exactly one displayed battle title under #app`).toBe(1);
    expect(root?.contains(titles[0] ?? null), `${step}: and it is the owner's`).toBe(true);
    const modal = bt12ModalRoots();
    expect(modal.length, `${step}: exactly one displayed aria-modal root`).toBe(1);
    expect(modal[0] === root, `${step}: and it is the owner's root`).toBe(true);
  };

  it('an Active battle is the tactical shell`s: one displayed root holding the dialog role (the 1v1 view hidden) built from the store rows — the Waiting unit active whatever turnIdx says, the wilds on side B, mine by owner, the tuning`s round cap, the rules` next initiative asked with the row`s tie side — the transcript ingested once while hidden then live, a watermark per battle, an identical batch painting nothing, Start the shell`s End Turn, the shell`s hint chips, Deploying → Active → Finished with one modal root each, PvP side B and Practice, the pack cap sizing the deploy, a throwing batch keeping the frame, and a legacy battle`s Start opening the menu once the shell is gone [BT12-1-BOOT-ACTIVE-SHELL]', async () => {
    // WRONG IMPL KILLED: the API freeze (the 1v1 view keeps the Active frame: BT12.1); the shell
    // shown beside the 1v1 view (two titles / modal roots, R1); `activeUnitId = initiative[turnIdx]`
    // for Waiting(U) (21 would be active and Start would send nothing); the wilds drawn on side A or
    // `mine` taken from the side instead of the owner (Practice's side-B own unit, PvP side B);
    // `mySide` hard-coded A (the PvP accepter's overlays asked for viewer A); Practice mapped to
    // 'wild' (no Surge badge at round 8); the round cap / Surge start read from anywhere but the
    // tuning (37 and 11 are not the design's 30 and 9); `tiePrioritySide` restated as the next
    // round's (the stub must be asked with 'B') or the next initiative computed in TS (the sentinel
    // order 22, 11, 21 is no rule's); the transcript re-ingested on every batch (duplicate lines, R1)
    // or ingested before the first render (a hidden view plays nothing, the first render clears the
    // ticker: R2) or playing history on a first sighting; a watermark keyed by anything but the
    // battle id (a battle differing from the last only above 2^53 skips its own seq 0..1); a render
    // on every identical batch (the open menu node is rebuilt: B2.2) or a `readyPlans` change that
    // does NOT repaint (a Map compares as {}); Start at the bare base opening the menu while the
    // shell owns the frame; hint chips not the shell's; the deploy slot count from spawn_a or a
    // literal 3 (a deploy slot count of 2 on a 4-spawn map sends two picks); a throwing batch that demotes the
    // visible shell to the 1v1 view; a render throw on a first sighting that advances the watermark
    // (the next good batch would lose the history); `tacticalOwnsStart` left true once the shell is
    // hidden (a legacy battle's Start would no longer open the menu).
    // NAMED INTENTIONAL CHANGE (bt-17, BT17.1): the stand-in's "1v1 view hidden / never demoted /
    // a legacy battle shows the 1v1 view" reads are replaced by DOM reads of what is displayed: a
    // shell whose first sighting fails to build leaves NOTHING displayed (was: the 1v1 view, B17),
    // and a row-less anchor after the shell is gone shows no battle root while Start still opens
    // the menu. Every other step is unchanged.
    await bootReady();
    server(1000);
    let t = 1000;
    const at = (): number => {
      t += 100;
      return t;
    };

    // --- the pack cap: a deploy slot count of 2 on a FOUR-spawn map sizes the deploy at two -----
    // The cap is whatever `tactics_deploy_slots(mapId)` answers: 2 here, on a four-spawn map.
    T12.slots = { ...T12.slots, [T12.fourSpawnMap]: 2 };
    T12.slotCalls.length = 0;
    const S = 2n ** 60n + 1n;
    const SP = [2n ** 60n + 3n, 2n ** 60n + 5n, 2n ** 60n + 7n, 2n ** 60n + 9n];
    for (const [slot, id] of SP.entries()) opts.store.upsertMonster(bt12Monster(id, slot));
    opts.store.upsertBattle(bt12bAnchor(S, 'Ongoing', SP));
    opts.store.reconcileTacticalBattlesFromView([bt12Tactical(S, 'Deploying', T12.fourSpawnMap)]);
    server(at());
    expect(bt12Shown('tactics-deploy'), 'precondition: the deploy panel is shown').toBe(true);
    H.calls = [];
    press('Enter', at());
    await flush();
    expect(bt12Sends(), 'deploy slots 2 on a four-spawn map: two picks').toEqual([
      { battleId: S, picks: [bt12Pick(SP[0] as bigint, 0), bt12Pick(SP[1] as bigint, 1)] },
    ]);
    expect(T12.slotCalls, 'asked for the battle`s own map (19)').toContain(T12.fourSpawnMap);
    opts.store.removeBattle(S);
    opts.store.reconcileTacticalBattlesFromView([]);
    server(at());
    expect(bt12Frames(), 'fixture: back at the world').toEqual(['world']);

    // --- a wild battle first seen Active -------------------------------------------------------
    T12.nextInit = () => [22, 11, 21];
    T12.nextInitCalls.length = 0;
    T12.overlayQueries.length = 0;
    const B = 2n ** 60n + 11n;
    const P1 = 2n ** 60n + 13n;
    const P2 = 2n ** 60n + 15n;
    opts.store.upsertMonster(bt12Monster(P1, 0));
    opts.store.upsertMonster(bt12Monster(P2, 1));
    opts.store.upsertBattle(bt12bAnchor(B, 'Ongoing', [P1, P2]));
    const bUnits = [
      bt12bUnit(B, 11, { owner: H.identity, monsterId: P1, side: 'A', slot: 0, x: 1, y: 1 }),
      bt12bUnit(B, 12, { owner: H.identity, monsterId: P2, side: 'A', slot: 1, x: 3, y: 1 }),
      bt12bUnit(B, 21, { owner: null, monsterId: null, side: 'B', slot: 0, x: 1, y: 4, wild: 0 }),
      bt12bUnit(B, 22, { owner: null, monsterId: null, side: 'B', slot: 1, x: 5, y: 4, wild: 1 }),
    ];
    const bRow = bt12bTactical(B, 'Wild', {
      initiative: [21, 11, 12, 22],
      turnIdx: 0,
      turnState: { kind: 'Waiting', unitId: 11 },
      tiePrioritySide: 'B',
      round: 32,
    });
    opts.store.reconcileBattleUnitsFromView(bUnits);
    opts.store.reconcileBattleEventsFromView([0, 1, 2].map((seq) => bt12bEvent(B, seq)));
    opts.store.reconcileTacticalBattlesFromView([bRow]);
    server(at());
    const shell = bt12bShell();
    expect(shell, 'Active: the tactical shell is built under #app').not.toBeNull();
    if (shell === null) return;
    owner('a wild battle first seen Active', shell);
    expect(shell.getAttribute('role'), 'the shell root holds the dialog role').toBe('dialog');
    expect(bt12Frames(), 'a bare battle base').toEqual(['battle']);
    expect(
      bt12bIdsOf(shell, '.tactics-unit--side-b').sort(),
      'the wild rows are drawn on side B',
    ).toEqual(['21', '22']);
    expect(bt12bIdsOf(shell, '.tactics-unit--mine').sort(), 'mine by owner').toEqual(['11', '12']);
    expect(
      bt12bIdsOf(shell, '.tactics-unit--active'),
      'Waiting(11) is the active unit, whatever initiative[turnIdx] (21) says',
    ).toEqual(['11']);
    expect(
      shell.querySelector('.tactics-turnbar-badge')?.textContent,
      // wr261127-b (named intentional change): the badge shows from the tuning's cap (37) minus the
      // retreat lead, so round 32 is the first round it names the cap.
      'wild round 32 (cap 37 - lead): the retreat badge names the TUNING`s cap (37)',
    ).toBe(i18n.tf('tactics.turnbar.retreatAt', { round: 37 }));
    expect(
      bt12bIdsOf(shell, '.tactics-turnbar .tactics-chip--ghost'),
      'the next round is the rules` answer, in its order (the sentinel 22, 11, 21)',
    ).toEqual(['22', '11', '21']);
    const asked = T12.nextInitCalls.at(-1) ?? [];
    const askedBoard = asked[0] as { kind: string; map_id: number; units: { id: number }[] };
    expect(asked[1], 'asked with THIS round`s tie side, as the row holds it').toBe('B');
    expect(
      [askedBoard?.kind, askedBoard?.map_id, askedBoard?.units.map((u) => u.id)],
      'over the battle`s board: its kind, map and unit rows',
    ).toEqual(['Wild', 13, [11, 12, 21, 22]]);
    expect(
      (T12.overlayQueries.at(-1) as { viewer?: string } | undefined)?.viewer,
      'the wild battle`s player is side A',
    ).toBe('A');
    expect(bt12bTicker(), 'the transcript, once, from seq 0').toEqual(bt12bRoundLines([1, 2, 3]));
    expect(
      shell.classList.contains('tactics-battle--playing'),
      'a first sighting plays no history',
    ).toBe(false);

    // A later batch with one new seq plays it and adds exactly one line; another adds one more.
    opts.store.reconcileBattleEventsFromView([0, 1, 2, 3].map((seq) => bt12bEvent(B, seq)));
    server(at());
    expect(bt12bTicker(), 'seq 3 added once').toEqual(bt12bRoundLines([1, 2, 3, 4]));
    expect(shell.classList.contains('tactics-battle--playing'), 'a live event plays').toBe(true);
    opts.store.reconcileBattleEventsFromView([0, 1, 2, 3, 4].map((seq) => bt12bEvent(B, seq)));
    server(at());
    server(at());
    expect(bt12bTicker(), 'seq 4 added once; an event-less batch adds nothing').toEqual(
      bt12bRoundLines([1, 2, 3, 4, 5]),
    );

    // The hint bar shows the shell's chips (Start = End turn, X = Danger).
    frame(at());
    const chipVerb = (button: string): string | null =>
      document.querySelector(`#hint-bar [data-button="${button}"] .mr-chip-verb`)?.textContent ??
      null;
    expect(chipVerb('Start'), 'Start is the shell`s End turn').toBe(i18n.t('chrome.chip.endTurn'));
    expect(chipVerb('X'), 'X is the danger toggle').toBe(i18n.t('chrome.chip.danger'));

    // The no-op guard: an identical batch keeps the open menu's node; a readyPlans-only change repaints.
    press('Enter', at());
    const menu = shell.querySelector('.tactics-menu');
    expect(menu, 'fixture: A on the selected own unit opened its menu').not.toBeNull();
    server(at());
    expect(shell.querySelector('.tactics-menu'), 'an identical batch paints nothing').toBe(menu);
    const queue: StoreBattleQueue = {
      unitId: 12,
      battleId: B,
      owner: H.identity,
      entries: ['EndTurn'],
      submittedAtMs: 5n,
    };
    opts.store.reconcileBattleQueuesFromView([queue]);
    server(at());
    expect(
      shell.querySelector('.tactics-menu') === menu,
      'a batch differing only in readyPlans repaints',
    ).toBe(false);
    press('Backspace', at());

    // Start at the bare base is the shell's: End Turn for the Waiting own unit, no main menu.
    H.calls = [];
    press('KeyM', at());
    await flush();
    expect(bt12Frames(), 'no main menu opens').toEqual(['battle']);
    expect(bt12bSubmits(), 'submit_queue once: [EndTurn] for unit 11').toEqual([
      { battleId: B, unitId: 11, tags: ['EndTurn'] },
    ]);

    // A batch whose build throws keeps the visible shell as the frame owner.
    T12.nextInit = () => {
      throw new Error('tactics_next_initiative: refused');
    };
    opts.store.reconcileBattleEventsFromView([0, 1, 2, 3, 4, 5].map((seq) => bt12bEvent(B, seq)));
    server(at());
    owner('a throwing batch', shell);
    T12.nextInit = () => [22, 11, 21];

    // Active → Finished: the results panel, one modal root; continue; the battle goes.
    opts.store.upsertBattle(bt12bAnchor(B, 'SideAWins', [P1, P2]));
    opts.store.reconcileTacticalBattlesFromView([{ ...bRow, phase: 'Finished' }]);
    server(at());
    // ts-6b-7 (named intentional change, ts-6b-7.3): a Finished batch now waits for the visible, fed
    // shell's playback; frames past every queued beat (the live RoundEnded events above) drain it, then
    // the results panel takes the frame. Every assertion below is unchanged.
    t += 60_000;
    frame(t);
    t += 100;
    frame(t);
    owner('Finished', bt12Root('tactics-results'));
    expect(bt12Displayed(shell), 'the shell is hidden').toBe(false);
    expect(shell.getAttribute('role'), 'and holds no dialog').toBeNull();
    press('Backspace', at());
    await flush();
    opts.store.removeBattle(B);
    opts.store.reconcileTacticalBattlesFromView([]);
    opts.store.reconcileBattleUnitsFromView([]);
    opts.store.reconcileBattleQueuesFromView([]);
    server(at());
    expect(bt12Frames(), 'fixture: back at the world').toEqual(['world']);

    // --- Deploying → Active for a battle differing from B only above 2^53 ----------------------
    const C = B + 2n ** 53n;
    const PC = 2n ** 60n + 17n;
    opts.store.upsertMonster(bt12Monster(PC, 0));
    opts.store.upsertBattle(bt12bAnchor(C, 'Ongoing', [PC]));
    opts.store.reconcileTacticalBattlesFromView([bt12Tactical(C, 'Deploying')]);
    server(at());
    owner('C Deploying', bt12Root('tactics-deploy'));
    opts.store.reconcileBattleUnitsFromView([
      bt12bUnit(C, 31, { owner: H.identity, monsterId: PC, side: 'A', slot: 0, x: 1, y: 1 }),
      bt12bUnit(C, 32, { owner: null, monsterId: null, side: 'B', slot: 0, x: 5, y: 4, wild: 0 }),
    ]);
    opts.store.reconcileBattleEventsFromView([0, 1].map((seq) => bt12bEvent(C, seq)));
    opts.store.reconcileTacticalBattlesFromView([
      bt12bTactical(C, 'Wild', {
        initiative: [31, 32],
        turnIdx: 0,
        turnState: { kind: 'Waiting', unitId: 31 },
        tiePrioritySide: 'A',
      }),
    ]);
    server(at());
    owner('C Deploying → Active', shell);
    expect(bt12Shown('tactics-deploy'), 'the deploy panel is hidden').toBe(false);
    expect(
      bt12bTicker(),
      'battle C`s own seq 0..1 (a watermark keyed by the battle id, not the last battle`s seq)',
    ).toEqual(bt12bRoundLines([1, 2]));
    opts.store.removeBattle(C);
    opts.store.reconcileTacticalBattlesFromView([]);
    opts.store.reconcileBattleUnitsFromView([]);
    opts.store.reconcileBattleEventsFromView([]);
    server(at());

    // --- PvP: the local player is the accepter (side B) ----------------------------------------
    const D = 2n ** 60n + 19n;
    const PD = 2n ** 60n + 21n;
    opts.store.upsertMonster(bt12Monster(PD, 0));
    opts.store.upsertBattle(bt12bAnchor(D, 'Ongoing', [], OTHER_IDENTITY, H.identity));
    opts.store.reconcileBattleUnitsFromView([
      bt12bUnit(D, 41, {
        owner: OTHER_IDENTITY,
        monsterId: 2n ** 60n + 23n,
        side: 'A',
        slot: 0,
        x: 1,
        y: 1,
      }),
      bt12bUnit(D, 42, { owner: H.identity, monsterId: PD, side: 'B', slot: 0, x: 5, y: 4 }),
    ]);
    opts.store.reconcileTacticalBattlesFromView([
      bt12bTactical(D, 'Pvp', {
        initiative: [41, 42],
        turnIdx: 1,
        turnState: { kind: 'Waiting', unitId: 42 },
        tiePrioritySide: 'A',
      }),
    ]);
    T12.overlayQueries.length = 0;
    server(at());
    owner('PvP side B', shell);
    expect(bt12bIdsOf(shell, '.tactics-unit--mine'), 'the accepter`s own unit is side B`s').toEqual(
      ['42'],
    );
    expect(
      (T12.overlayQueries.at(-1) as { viewer?: string } | undefined)?.viewer,
      'the shell views from side B (mySide from the raw anchor)',
    ).toBe('B');
    H.calls = [];
    press('KeyM', at());
    await flush();
    expect(bt12bSubmits(), 'Start ends the accepter`s live turn').toEqual([
      { battleId: D, unitId: 42, tags: ['EndTurn'] },
    ]);
    opts.store.removeBattle(D);
    opts.store.reconcileTacticalBattlesFromView([]);
    opts.store.reconcileBattleUnitsFromView([]);
    server(at());

    // --- Practice: both sides are the player's; the PvP ruleset's Surge badge -------------------
    const E = 2n ** 60n + 25n;
    const PE1 = 2n ** 60n + 27n;
    const PE2 = 2n ** 60n + 29n;
    opts.store.upsertMonster(bt12Monster(PE1, 0));
    opts.store.upsertMonster(bt12Monster(PE2, 1));
    opts.store.upsertBattle(bt12bAnchor(E, 'Ongoing', [PE1], H.identity, H.identity));
    opts.store.reconcileBattleUnitsFromView([
      bt12bUnit(E, 51, { owner: H.identity, monsterId: PE1, side: 'A', slot: 0, x: 1, y: 1 }),
      bt12bUnit(E, 61, { owner: H.identity, monsterId: PE2, side: 'B', slot: 0, x: 5, y: 4 }),
    ]);
    opts.store.reconcileTacticalBattlesFromView([
      bt12bTactical(E, 'Practice', {
        initiative: [61, 51],
        turnIdx: 0,
        turnState: { kind: 'Waiting', unitId: 61 },
        tiePrioritySide: 'B',
        round: 9,
      }),
    ]);
    server(at());
    owner('Practice', shell);
    expect(bt12bIdsOf(shell, '.tactics-unit--mine').sort(), 'both sides are mine').toEqual([
      '51',
      '61',
    ]);
    expect(
      shell.querySelector('.tactics-turnbar-badge')?.textContent,
      // wr261127-b (named intentional change): the lead-in shows from the tuning's surge start (11)
      // minus the surge lead, so round 9 is its first round and counts 2 to the tuning's round.
      'Practice runs the PvP ruleset: Surge in (11 - 9) at round 9',
    ).toBe(i18n.tf('tactics.turnbar.surgeIn', { n: 2 }));
    H.calls = [];
    press('KeyM', at());
    await flush();
    expect(bt12bSubmits(), 'Start ends the side-B own unit`s live turn').toEqual([
      { battleId: E, unitId: 61, tags: ['EndTurn'] },
    ]);
    opts.store.removeBattle(E);
    opts.store.reconcileTacticalBattlesFromView([]);
    opts.store.reconcileBattleUnitsFromView([]);
    server(at());

    // --- a first sighting whose build throws: no shell, nothing ingested; the next good batch ---
    const F = 2n ** 60n + 31n;
    const PF = 2n ** 60n + 33n;
    opts.store.upsertMonster(bt12Monster(PF, 0));
    opts.store.upsertBattle(bt12bAnchor(F, 'Ongoing', [PF]));
    opts.store.reconcileBattleUnitsFromView([
      bt12bUnit(F, 71, { owner: H.identity, monsterId: PF, side: 'A', slot: 0, x: 1, y: 1 }),
    ]);
    opts.store.reconcileBattleEventsFromView([0, 1, 2].map((seq) => bt12bEvent(F, seq)));
    opts.store.reconcileTacticalBattlesFromView([
      bt12bTactical(F, 'Wild', {
        initiative: [71],
        turnIdx: 0,
        turnState: { kind: 'Waiting', unitId: 71 },
        tiePrioritySide: 'A',
      }),
    ]);
    T12.nextInit = () => {
      throw new Error('tactics_next_initiative: refused');
    };
    server(at());
    expect(bt12Displayed(shell), 'a first sighting that fails to build shows no shell').toBe(false);
    // bt-17 (named intentional change, BT17.1; plan REV 3 R11): was "but the battle is still shown
    // (B17)" with ONE title — the 1v1 fallback. No 1v1 view remains: with nothing shown before,
    // nothing is shown, and the battle base keeps the stack.
    expect(bt12Titles().length, 'and no other battle root stands in for it (bt-17)').toBe(0);
    expect(bt12Frames(), 'the battle base still holds the stack').toEqual(['battle']);
    T12.nextInit = () => [];
    server(at());
    owner('the next good batch', shell);
    expect(bt12bTicker(), 'it ingests the whole transcript: the watermark never moved').toEqual(
      bt12bRoundLines([1, 2, 3]),
    );
    opts.store.removeBattle(F);
    opts.store.reconcileTacticalBattlesFromView([]);
    opts.store.reconcileBattleUnitsFromView([]);
    opts.store.reconcileBattleEventsFromView([]);
    server(at());

    // --- once the shell is gone, a row-less anchor's Start opens the main menu -----------------
    // bt-17 (named intentional change): was "a legacy battle: the 1v1 view" shown; a row-less
    // anchor now shows no battle root, and the base it makes still opens the menu on Start.
    const G = 2n ** 60n + 35n;
    opts.store.upsertBattle(bt12bAnchor(G, 'Ongoing', [PF]));
    server(at());
    expect(bt12Titles().length, 'a row-less anchor: no battle root is displayed').toBe(0);
    expect(bt12Frames(), 'and the battle base holds the stack').toEqual(['battle']);
    press('KeyM', at());
    expect(bt12Frames(), 'Start opens the main menu (tacticalOwnsStart is false)').toEqual([
      'battle',
      'menuView',
    ]);
  });

  it('a Deploying WILD battle offers and sends exactly as many picks as tactics_deploy_slots answers for the tactical row`s own map — two on the four-spawn map 19, one on the three-spawn map 23 — asking it with that mapId and never reading the map for the count [ts-6b-4.2]', async () => {
    // WRONG IMPL KILLED: `Math.min(<any cap>, spawn_a.length)` or the spawn count alone (map 19 has
    // four stubbed spawn cells, map 23 three: 3 or 4 picks); a literal 3; the count asked for
    // another battle's map or cached from the first battle (the second answers 1, not 2); the
    // panel offering more rows than it sends.
    await bootReady();
    server(1000);
    let t = 1000;
    const at = (): number => {
      t += 100;
      return t;
    };
    const formationNames = (): string[] =>
      [
        ...(bt12Root('tactics-deploy')?.querySelectorAll(
          '.tactics-deploy-formation .tactics-deploy-name',
        ) ?? []),
      ].map((el) => el.textContent ?? '');
    const PARTY = [2n ** 60n + 2003n, 2n ** 60n + 2005n, 2n ** 60n + 2007n, 2n ** 60n + 2009n];
    for (const [slot, id] of PARTY.entries()) opts.store.upsertMonster(bt12Monster(id, slot));
    const [M0, M1] = PARTY as [bigint, bigint, bigint, bigint];
    expect(
      [T12.slots[T12.fourSpawnMap], T12.slots[T12.oneSlotMap]],
      'fixture: the stub answers 2 for map 19 and 1 for map 23',
    ).toEqual([2, 1]);

    const deployOn = (battleId: bigint, mapId: number): void => {
      T12.slotCalls.length = 0;
      T12.mapCalls.length = 0;
      opts.store.upsertBattle(bt12bAnchor(battleId, 'Ongoing', PARTY));
      opts.store.reconcileTacticalBattlesFromView([bt12Tactical(battleId, 'Deploying', mapId)]);
      server(at());
      expect(bt12Shown('tactics-deploy'), `map ${mapId}: the deploy panel is shown`).toBe(true);
    };
    const clear = (battleId: bigint): void => {
      opts.store.removeBattle(battleId);
      opts.store.reconcileTacticalBattlesFromView([]);
      server(at());
      expect(bt12Frames(), 'fixture: back at the world').toEqual(['world']);
    };

    const S1 = 2n ** 60n + 2011n;
    deployOn(S1, T12.fourSpawnMap);
    expect(formationNames(), 'map 19: two formation slots offered').toHaveLength(2);
    expect([...new Set(T12.slotCalls)], 'asked with the row`s own map (19)').toEqual([
      T12.fourSpawnMap,
    ]);
    expect(T12.mapCalls, 'the deploy count reads no map').toEqual([]);
    H.calls = [];
    press('Enter', at());
    await flush();
    expect(bt12Sends(), 'map 19: exactly two picks').toEqual([
      { battleId: S1, picks: [bt12Pick(M0, 0), bt12Pick(M1, 1)] },
    ]);
    clear(S1);

    const S2 = 2n ** 60n + 2013n;
    deployOn(S2, T12.oneSlotMap);
    expect(formationNames(), 'map 23: one formation slot offered').toHaveLength(1);
    expect([...new Set(T12.slotCalls)], 'asked with the row`s own map (23)').toEqual([
      T12.oneSlotMap,
    ]);
    expect(T12.mapCalls, 'the deploy count reads no map').toEqual([]);
    H.calls = [];
    press('Enter', at());
    await flush();
    expect(bt12Sends(), 'map 23: exactly one pick').toEqual([
      { battleId: S2, picks: [bt12Pick(M0, 0)] },
    ]);
  });

  it('a submit the server REJECTS releases the unit`s in-flight key: the next Start sends again, and on the success path each turn key sends exactly once [BT12-1-BOOT-SUBMIT-RELEASE]', async () => {
    // WRONG IMPL KILLED (REV B2.3): the dispatch arm passing no `onRejected` (a refused
    // submit_queue — a stale turn, a race — locks the unit until the turn key changes); a release
    // fired on the SEND instead of the settle (a double Start would double-send while in flight); a
    // release on SUCCESS too (every Start sends again on the same turn key); a release of every unit.
    await bootReady();
    server(1000);
    const B = 2n ** 60n + 41n;
    const P = 2n ** 60n + 43n;
    opts.store.upsertMonster(bt12Monster(P, 0));
    opts.store.upsertBattle(bt12bAnchor(B, 'Ongoing', [P]));
    opts.store.reconcileBattleUnitsFromView([
      bt12bUnit(B, 11, { owner: H.identity, monsterId: P, side: 'A', slot: 0, x: 1, y: 1 }),
      bt12bUnit(B, 21, { owner: null, monsterId: null, side: 'B', slot: 0, x: 5, y: 4, wild: 0 }),
    ]);
    opts.store.reconcileTacticalBattlesFromView([
      bt12bTactical(B, 'Wild', {
        initiative: [11, 21],
        turnIdx: 0,
        turnState: { kind: 'Waiting', unitId: 11 },
        tiePrioritySide: 'A',
      }),
    ]);
    server(1100);
    expect(bt12bShell() !== null && bt12Displayed(bt12bShell() as HTMLElement), 'the shell').toBe(
      true,
    );

    H.calls = [];
    let reject: (err: unknown) => void = () => {};
    H.gate = new Promise<void>((_resolve, rej) => {
      reject = rej;
    });
    press('KeyM', 1200);
    press('KeyM', 1250);
    expect(bt12bSubmits(), 'in flight: one send, the second Start waits').toHaveLength(1);
    reject(new Error('submit_queue: not your turn'));
    await flush();
    H.gate = null;
    press('KeyM', 1300);
    await flush();
    expect(bt12bSubmits(), 'the rejection released the key: Start sends again').toEqual([
      { battleId: B, unitId: 11, tags: ['EndTurn'] },
      { battleId: B, unitId: 11, tags: ['EndTurn'] },
    ]);
    press('KeyM', 1400);
    await flush();
    expect(bt12bSubmits(), 'the accepted resend holds the key: no third send').toHaveLength(2);
  });

  it('a reconnect resets the shell: the same rows re-fill the ticker exactly once, and a held in-flight key is cleared so Start sends again [BT12-1-BOOT-RESEED]', async () => {
    // WRONG IMPL KILLED (plan §2.8 / §2.10): the reconnect (`onReconnect`) not calling the shell's
    // `reset()` (the in-flight key of a submit the dropped link lost keeps the unit locked); the ingest
    // watermark kept across a reconnect (the re-seeded transcript is skipped: an empty ticker) or the
    // ticker not cleared (every line twice); the shell left shown by RECONNECT_RESETS.
    await bootReady();
    server(1000);
    const B = 2n ** 60n + 51n;
    const P = 2n ** 60n + 53n;
    const seed = (t: number): void => {
      opts.store.upsertMonster(bt12Monster(P, 0));
      opts.store.upsertBattle(bt12bAnchor(B, 'Ongoing', [P]));
      opts.store.reconcileBattleUnitsFromView([
        bt12bUnit(B, 11, { owner: H.identity, monsterId: P, side: 'A', slot: 0, x: 1, y: 1 }),
        bt12bUnit(B, 21, { owner: null, monsterId: null, side: 'B', slot: 0, x: 5, y: 4, wild: 0 }),
      ]);
      opts.store.reconcileBattleEventsFromView([0, 1, 2].map((seq) => bt12bEvent(B, seq)));
      opts.store.reconcileTacticalBattlesFromView([
        bt12bTactical(B, 'Wild', {
          initiative: [11, 21],
          turnIdx: 0,
          turnState: { kind: 'Waiting', unitId: 11 },
          tiePrioritySide: 'A',
        }),
      ]);
      server(t);
    };
    seed(1100);
    expect(bt12bTicker(), 'fixture: three lines').toEqual(bt12bRoundLines([1, 2, 3]));
    H.calls = [];
    press('KeyM', 1200);
    press('KeyM', 1250);
    await flush();
    expect(bt12bSubmits(), 'fixture: the turn key is held').toHaveLength(1);

    opts.store.reset();
    must(opts.onReconnect, 'onReconnect')(H.identity);
    expect(
      bt12bShell() !== null && bt12Displayed(bt12bShell() as HTMLElement),
      'the reconnect hides the shell',
    ).toBe(false);
    seed(1300);
    const shell = bt12bShell();
    expect(shell !== null && bt12Displayed(shell), 'the same rows show it again').toBe(true);
    expect(bt12bTicker(), 'the transcript re-filled exactly once').toEqual(
      bt12bRoundLines([1, 2, 3]),
    );
    press('KeyM', 1400);
    await flush();
    expect(bt12bSubmits(), 'the in-flight key was cleared: Start sends again').toEqual([
      { battleId: B, unitId: 11, tags: ['EndTurn'] },
      { battleId: B, unitId: 11, tags: ['EndTurn'] },
    ]);
  });

  it('the "Still there?" countdown runs on the server-time estimate in the last minute of a WILD window, on the deploy panel and on the shell: none 70 s out, 59 s after 11 s of frames alone, ticking down, gone at the deadline; exactly one node, in the shown root; a finished battle`s clock never leaks into the next; the live region announces the first value once; a reconnect clears it and the same rows bring it back; PvP and Practice never show it [BT12-2-BOOT-STILL-THERE]', async () => {
    // WRONG IMPL KILLED (REV B2.8, R5): no pump (BT12.2 "a Still there? countdown SHALL appear");
    // a countdown driven by store batches (it freezes between batches: here only rAF frames run);
    // `Date.now` read instead of the performance clock the estimate runs on (the deadline is an
    // epoch instant; the wall clock is stubbed far from it); a lead measured from the window OPEN
    // (the Active fixture's window is 120 s long: 240 s after its open never comes); the countdown
    // shown in PvP or Practice; the clock row of the battle last SHOWN (a finished shell battle)
    // read for a new Deploying one; the line painted on a hidden root or twice; a countdown left
    // after a reconnect, or a memo that keeps the same rows from painting it again; the live region
    // announcing every second (or never).
    await bootReady(pinClockOrigin);
    server(1000);
    vi.spyOn(Date, 'now').mockReturnValue(WALL_ELSEWHERE);
    let t = 1000;
    // Each frame runs at the performance time the estimate reads as `epochMs`.
    const tick = (epochMs: number): void => {
      expect(perfAt(epochMs), 'fixture: the clock runs forward').toBeGreaterThanOrEqual(t);
      t = perfAt(epochMs);
      frame(t);
    };
    const W0 = 1_750_000_000_000;
    const line = (s: number): string => i18n.tf('tactics.clock.stillThere', { s });
    const shownIn = (root: Element | null): string[] =>
      bt12bCountdowns().map((n) =>
        root !== null && root.contains(n) ? (n.textContent ?? '') : 'OUTSIDE',
      );

    // A finished shell battle whose clock row stays in the store (30 s left on it).
    const Z = 2n ** 60n + 61n;
    const PZ = 2n ** 60n + 63n;
    opts.store.upsertMonster(bt12Monster(PZ, 0));
    opts.store.upsertBattle(bt12bAnchor(Z, 'Ongoing', [PZ]));
    opts.store.reconcileBattleUnitsFromView([
      bt12bUnit(Z, 11, { owner: H.identity, monsterId: PZ, side: 'A', slot: 0, x: 1, y: 1 }),
    ]);
    const zRow = bt12bTactical(Z, 'Wild', {
      initiative: [11],
      turnIdx: 0,
      turnState: { kind: 'Waiting', unitId: 11 },
      tiePrioritySide: 'A',
    });
    opts.store.reconcileTacticalBattlesFromView([zRow]);
    opts.store.reconcileBattleClocksFromView([
      bt12bClock(Z, BigInt(W0 + 30_000), BigInt(W0 - 90_000)),
    ]);
    // ts-6b-7 (named intentional change, ts-6b-7.1): the shell now also speaks the own-turn line through
    // the live region (a status notice, spoken a coalescing window after the countdown line), so the
    // region's FINAL text is no longer the countdown's. The "first value, once" proof reads every
    // write to #a11y-live instead (a MutationObserver drained synchronously after each frame).
    const writes: string[] = [];
    const liveEl = document.getElementById('a11y-live');
    const writeLog = new MutationObserver(() => undefined);
    if (liveEl !== null)
      writeLog.observe(liveEl, { childList: true, characterData: true, subtree: true });
    const collect = (): void => {
      for (const r of writeLog.takeRecords()) {
        if (r.type === 'childList') {
          for (const n of r.addedNodes) writes.push(n.textContent ?? '');
        } else writes.push(r.target.textContent ?? '');
      }
    };
    t += 50;
    server(t);
    tick(W0);
    collect();
    expect(shownIn(bt12bShell()), 'the shell battle shows its 30').toEqual([line(30)]);
    for (let i = 1; i <= 30; i += 1) {
      tick(W0 + i * 100);
      collect();
    }
    expect(shownIn(bt12bShell()), 'three seconds of frames on: 27').toEqual([line(27)]);
    expect(liveEl !== null, 'fixture: the live region exists').toBe(true);
    expect(
      writes.filter((w) => w === line(30)),
      'the live region announced the FIRST value of this deadline, once',
    ).toHaveLength(1);
    expect(
      writes.filter((w) => Array.from({ length: 29 }, (_, i) => line(i + 1)).includes(w)),
      'and never a later second of it',
    ).toEqual([]);
    opts.store.upsertBattle(bt12bAnchor(Z, 'SideAWins', [PZ]));
    opts.store.reconcileTacticalBattlesFromView([{ ...zRow, phase: 'Finished' }]);
    t += 50;
    server(t);
    t += 50;
    press('Backspace', t);
    await flush();
    opts.store.removeBattle(Z);
    opts.store.reconcileTacticalBattlesFromView([]);
    t += 50;
    server(t);
    tick(W0 + 3_300);
    expect(bt12bCountdowns(), 'no battle, no countdown').toEqual([]);

    // A Deploying wild battle: its own clock carries the deploy deadline 70 s ahead (no open window).
    // Its times run from WD, after every frame above.
    const WD = W0 + 3_200;
    const B = 2n ** 60n + 65n;
    const PB = 2n ** 60n + 67n;
    opts.store.upsertMonster(bt12Monster(PB, 0));
    opts.store.upsertBattle(bt12bAnchor(B, 'Ongoing', [PB]));
    opts.store.reconcileTacticalBattlesFromView([bt12Tactical(B, 'Deploying')]);
    const deadline = WD + 70_200;
    opts.store.reconcileBattleClocksFromView([
      bt12bClock(Z, BigInt(W0 + 30_000), BigInt(W0 - 90_000)),
      bt12bClock(B, BigInt(deadline), null),
    ]);
    t += 50;
    server(t);
    const deploy = bt12Root('tactics-deploy');
    expect(deploy !== null && bt12Displayed(deploy), 'fixture: the deploy panel is shown').toBe(
      true,
    );
    tick(WD + 200);
    expect(bt12bCountdowns(), '70 s out: none (and never the finished battle`s 30)').toEqual([]);
    tick(WD + 5_200);
    expect(bt12bCountdowns(), '65 s out: none').toEqual([]);
    tick(WD + 11_200);
    expect(shownIn(deploy), 'after 11 s of frames alone: 59 s, on the deploy root').toEqual([
      line(59),
    ]);
    tick(WD + 12_200);
    expect(shownIn(deploy), 'it ticks down on frames').toEqual([line(58)]);
    tick(deadline - 1);
    expect(shownIn(deploy), '1 ms before the deadline: 1 s').toEqual([line(1)]);
    tick(deadline);
    expect(bt12bCountdowns(), 'at the deadline: gone').toEqual([]);

    // Active: the shell, a 120 s window opened 75 s ago (45 s left).
    opts.store.reconcileBattleUnitsFromView([
      bt12bUnit(B, 11, { owner: H.identity, monsterId: PB, side: 'A', slot: 0, x: 1, y: 1 }),
    ]);
    opts.store.reconcileTacticalBattlesFromView([
      bt12bTactical(B, 'Wild', {
        initiative: [11],
        turnIdx: 0,
        turnState: { kind: 'Waiting', unitId: 11 },
        tiePrioritySide: 'A',
      }),
    ]);
    const W1 = deadline + 10_000;
    const activeDeadline = W1 + 45_000;
    // The window's `windowOpenMs` arrives on a KNOWN clock id (null -> value), which the
    // server-time estimate reads as a newly opened window at the receipt instant, so the fixture is
    // physically consistent: the batch arrives at the performance time of the last tick, which the
    // estimate reads as `deadline`, and the window opens there, not 75 s before it.
    opts.store.reconcileBattleClocksFromView([
      bt12bClock(B, BigInt(activeDeadline), BigInt(deadline)),
    ]);
    server(t);
    const shell = bt12bShell();
    expect(shell !== null && bt12Displayed(shell), 'fixture: the shell is shown').toBe(true);
    tick(W1);
    expect(shownIn(shell), 'the shell shows 45 (the deadline, not 240 s after the open)').toEqual([
      line(45),
    ]);
    for (let i = 1; i <= 30; i += 1) tick(W1 + i * 100);
    expect(shownIn(shell), 'three seconds on: 42, in the shell root only').toEqual([line(42)]);

    // A reconnect clears every countdown; the same rows bring it back.
    opts.store.reset();
    must(opts.onReconnect, 'onReconnect')(H.identity);
    tick(W1 + 3_100);
    expect(bt12bCountdowns(), 'after a reconnect: no countdown anywhere').toEqual([]);
    opts.store.upsertMonster(bt12Monster(PB, 0));
    opts.store.upsertBattle(bt12bAnchor(B, 'Ongoing', [PB]));
    opts.store.reconcileBattleUnitsFromView([
      bt12bUnit(B, 11, { owner: H.identity, monsterId: PB, side: 'A', slot: 0, x: 1, y: 1 }),
    ]);
    opts.store.reconcileTacticalBattlesFromView([
      bt12bTactical(B, 'Wild', {
        initiative: [11],
        turnIdx: 0,
        turnState: { kind: 'Waiting', unitId: 11 },
        tiePrioritySide: 'A',
      }),
    ]);
    // ts-6b-7 (named intentional change): the same window row as above (opened at `deadline`), so a
    // reconnect re-delivers it as a FIRST sighting of a known-open window and observes nothing.
    opts.store.reconcileBattleClocksFromView([
      bt12bClock(B, BigInt(activeDeadline), BigInt(deadline)),
    ]);
    t += 50;
    server(t);
    tick(W1 + 3_200);
    expect(shownIn(bt12bShell()), 'the same rows and value show it again').toEqual([line(42)]);
    opts.store.removeBattle(B);
    opts.store.reconcileTacticalBattlesFromView([]);
    opts.store.reconcileBattleUnitsFromView([]);
    opts.store.reconcileBattleClocksFromView([]);
    t += 50;
    server(t);

    // PvP and Practice never show it, whatever their own clock says. Each kind's times run from its
    // own base, after every frame before it.
    for (const [k, [kind, id]] of (
      [
        ['Pvp', 2n ** 60n + 71n],
        ['Practice', 2n ** 60n + 73n],
      ] as const
    ).entries()) {
      const Wk = W1 + 10_000 * k;
      const PM = id + 1n;
      opts.store.upsertMonster(bt12Monster(PM, 0));
      opts.store.upsertBattle(
        kind === 'Pvp'
          ? bt12bAnchor(id, 'Ongoing', [PM], H.identity, OTHER_IDENTITY)
          : bt12bAnchor(id, 'Ongoing', [PM], H.identity, H.identity),
      );
      opts.store.reconcileBattleUnitsFromView([
        bt12bUnit(id, 11, { owner: H.identity, monsterId: PM, side: 'A', slot: 0, x: 1, y: 1 }),
      ]);
      opts.store.reconcileTacticalBattlesFromView([
        bt12bTactical(id, kind, {
          initiative: [11],
          turnIdx: 0,
          turnState: { kind: 'Waiting', unitId: 11 },
          tiePrioritySide: 'A',
        }),
      ]);
      opts.store.reconcileBattleClocksFromView([
        bt12bClock(id, BigInt(Wk + 20_000), BigInt(Wk - 10_000)),
      ]);
      t += 50;
      server(t);
      const pvpShell = bt12bShell();
      expect(pvpShell !== null && bt12Displayed(pvpShell), `${kind}: fixture: the shell`).toBe(
        true,
      );
      tick(Wk + 5_000);
      expect(bt12bCountdowns(), `${kind}: 15 s left, no countdown`).toEqual([]);
      opts.store.removeBattle(id);
      opts.store.reconcileTacticalBattlesFromView([]);
      opts.store.reconcileBattleUnitsFromView([]);
      opts.store.reconcileBattleClocksFromView([]);
      t += 50;
      server(t);
    }
  });

  it('X at the confirm screen opens the formation editor, and a monster on the player`s confirmed trade-session side (as opener or as partner) is neither a candidate nor in the default formation [BT12-2-BOOT-DEPLOY-X]', async () => {
    // WRONG IMPL KILLED: the router swallowing X under a nav screen (BT12.2 "X SHALL open the
    // editor"; R-bt-11-ROUTERX); X handled by the 1v1 path (a jump); a locked monster offered or
    // deployed (deploy_units refuses it: the whole deploy fails — R-bt-12-TRADEDEPLOY); only the
    // opener's side of a session read (the partner's confirmed side is locked too); the exclusion
    // read from a stale session.
    await bootReady();
    server(1000);
    const session = (
      sessionId: bigint,
      mine: 'opener' | 'partner',
      id: bigint,
    ): StoreTradeSession => {
      const side = { monsterIds: [id], items: [], currency: 0n, cards: [] };
      return mine === 'opener'
        ? tsSession(sessionId, H.identity, OTHER_IDENTITY, {
            openerOffer: side,
            openerConfirmed: true,
          })
        : tsSession(sessionId, OTHER_IDENTITY, H.identity, {
            partnerOffer: side,
            partnerConfirmed: true,
          });
    };
    let t = 1000;
    const at = (): number => {
      t += 100;
      return t;
    };
    const candidate = (): string | null =>
      bt12Root('tactics-deploy')?.querySelector('.tactics-deploy-candidate .tactics-deploy-name')
        ?.textContent ?? null;

    for (const [side, battleId] of [
      ['opener', 2n ** 60n + 81n],
      ['partner', 2n ** 60n + 91n],
    ] as const) {
      const PA = battleId + 2n;
      const PB = battleId + 4n;
      const PC = battleId + 6n;
      for (const [slot, id] of [PA, PB, PC].entries())
        opts.store.upsertMonster(bt12Monster(id, slot));
      opts.store.reconcileTradeSessionsFromView([session(battleId, side, PB)]);
      opts.store.upsertBattle(bt12bAnchor(battleId, 'Ongoing', [PA, PB, PC]));
      opts.store.reconcileTacticalBattlesFromView([bt12Tactical(battleId, 'Deploying')]);
      server(at());
      expect(bt12Shown('tactics-deploy'), `${side}: the deploy panel is shown`).toBe(true);
      expect(
        [
          ...(bt12Root('tactics-deploy')?.querySelectorAll(
            '.tactics-deploy-formation .tactics-deploy-name',
          ) ?? []),
        ].map((el) => el.textContent),
        `${side}: the default formation skips the traded monster`,
      ).toEqual([`m${PA}`, `m${PC}`]);

      press('Space', at());
      expect(
        bt12Root('tactics-deploy')?.querySelector('.tactics-deploy-candidate'),
        `${side}: X at the confirm screen opened the editor`,
      ).not.toBeNull();
      expect(bt12Frames(), `${side}: and nothing else (no frame, no jump)`).toEqual(['battle']);
      const seen = new Set<string | null>([candidate()]);
      for (let i = 0; i < 4; i += 1) {
        press('PageDown', at());
        seen.add(candidate());
      }
      expect([...seen].sort(), `${side}: RB cycles the two untraded monsters only`).toEqual(
        [`m${PA}`, `m${PC}`].sort(),
      );
      H.calls = [];
      press('KeyM', at());
      await flush();
      expect(bt12Sends(), `${side}: the editor's Start sends no traded monster`).toEqual([
        { battleId, picks: [bt12Pick(PA, 0), bt12Pick(PC, 1)] },
      ]);
      opts.store.reconcileTradeSessionsFromView([]);
      opts.store.removeBattle(battleId);
      opts.store.reconcileTacticalBattlesFromView([]);
      server(at());
    }
  });
});

// --- bt-15 increment A (BT15.1): the sized challenge and the PvP deploy panel, booted -------------
//
// SOURCE OF TRUTH: spec §bt-15 BT15.1 (the challenger picks 1-3 party monsters; the PvP Deploying
// panel requires exactly `format` conscious picks, locks on confirm and shows the 45 s countdown);
// plan memory/projects/monster-realm-bt-15-plan.md §2 (BT15.1a/b) + §6 (H1 the lock is the server's
// own `battle_deploy.locked`; M2 the dispatch re-reads the party at send time and aborts silently
// when too few are eligible; M4 the slot count is the CONSCIOUS count) and the tester brief's API
// freeze (`challenge` Command `{ targetIdentity, partySize }`; `buildDeployPanel`'s pvp branch never
// reads `battle.sideB`; `countdownDeadline` drives the pump; the PvP countdown announces nothing).
//
// The challenge Command reaches dispatch through the REAL router from a stand-in menu adapter
// (`commandAdapter`, ctl-7c's idiom), so the store can change between the Command being built and
// its send. Keys: A Enter, Start KeyM, Down ArrowDown. RED REASON: the `challenge` arm sends
// `ownPartyIds()` (every party slot, store order, fainted and traded included) and ignores
// `partySize`; the deploy panel's pvp branch does not exist (a Pvp Deploying battle builds the wild
// panel: the opponent's roster as the pack, the map's wild deploy slot count, no lock, no countdown).

/** A trade session the booted player opened, its own side holding `ids` and CONFIRMED (a confirmed
 *  side locks its monsters: the deploy-X case's shape). */
function bt15Session(sessionId: bigint, ids: readonly bigint[]): StoreTradeSession {
  return tsSession(sessionId, H.identity, OTHER_IDENTITY, {
    openerOffer: { monsterIds: [...ids], items: [], currency: 0n, cards: [] },
    openerConfirmed: true,
  });
}

/** The challengePvp sends so far, as reducer argument objects. */
const bt15Challenges = (): unknown[] =>
  H.calls.filter((c) => c.name === 'challengePvp').map((c) => c.args);

describe('bt-15: the sized challenge and the PvP deploy panel (BT15.1)', {
  sequential: true,
}, () => {
  afterEach(() => {
    for (const r of recorded) r.target.removeEventListener(r.type, r.handler, r.options);
    recorded = [];
    while (restorers.length > 0) restorers.pop()?.();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    raf.cb = null;
    H.gate = null;
    H.frozen = false;
    window.history.replaceState(null, '', '/');
    document.body.replaceChildren();
  });

  it('a sized challenge Command sends challengePvp with exactly the first partySize conscious, untraded party monsters in slot order, read at SEND time (a monster fainted or a trade withdrawn after the Command was built counts), and sends nothing at all when fewer are eligible than the size [BT15-1]', async () => {
    // WRONG IMPL KILLED: `ownPartyIds()` as today (every party slot: the fainted and the in-trade
    // monsters go to the server, which refuses the challenge or seats a fainted lead); the slice
    // taken BEFORE the filter (`ownPartyIds().slice(0, n)` then filtered: size 2 sends one id);
    // store insertion order instead of slot order (the rows are inserted 2, 255, 0, 4, 3, 5, 1);
    // `partySize` ignored (always the whole eligible party); the ids captured when the pick opened
    // or the Command was built instead of inside the send closure (the monster fainted in between
    // is sent); a short party padded or sent anyway (eligible 2 < size 3 must send NOTHING and call
    // no other reducer: the server would refuse or rate an asymmetric battle).
    await bootReady();
    server(1000);
    const [P0, P1, P2, P3] = [2n ** 60n + 1n, 2n ** 60n + 3n, 2n ** 60n + 5n, 2n ** 60n + 7n];
    const BOXED = 2n ** 60n + 9n;
    const FAINT = 2n ** 60n + 11n;
    const TRADED = 2n ** 60n + 13n;
    const own = (id: bigint, slot: number, hp = 20): StoreMonsterPub => ({
      ...monster(id, slot),
      currentHp: hp,
    });
    for (const m of [
      own(P2, 2),
      own(BOXED, 255),
      own(P0, 0),
      own(FAINT, 4, 0),
      own(P3, 3),
      own(TRADED, 5),
      own(P1, 1),
    ]) {
      opts.store.upsertMonster(m);
    }
    opts.store.reconcileTradeSessionsFromView([bt15Session(2n ** 60n + 97n, [TRADED])]);
    server(1010);
    const target = new Identity(OTHER_IDENTITY);
    const issue: { command: unknown } = {
      command: { kind: 'challenge', targetIdentity: OTHER_IDENTITY, partySize: 2 },
    };
    swapAdapter('menuView', commandAdapter(issue));
    openMenuAtWorld(1020);

    H.calls = [];
    await pageUp(1100);
    expect(H.calls, 'size 2: the first two conscious, untraded ids in slot order').toEqual([
      { name: 'challengePvp', args: { target, partyIds: [P0, P1] } },
    ]);

    issue.command = { kind: 'challenge', targetIdentity: OTHER_IDENTITY, partySize: 3 };
    H.calls = [];
    await pageUp(1200);
    expect(bt15Challenges(), 'size 3: slots 0, 1, 2').toEqual([{ target, partyIds: [P0, P1, P2] }]);
    issue.command = { kind: 'challenge', targetIdentity: OTHER_IDENTITY, partySize: 1 };
    H.calls = [];
    await pageUp(1300);
    expect(bt15Challenges(), 'size 1: the slot-0 monster alone').toEqual([
      { target, partyIds: [P0] },
    ]);

    // The Command is built (size 3), THEN P1 faints: the send reads the party as it is now.
    issue.command = { kind: 'challenge', targetIdentity: OTHER_IDENTITY, partySize: 3 };
    opts.store.upsertMonster(own(P1, 1, 0));
    server(1350);
    H.calls = [];
    await pageUp(1400);
    expect(bt15Challenges(), 'the fainted P1 is skipped at send time: slots 0, 2, 3').toEqual([
      { target, partyIds: [P0, P2, P3] },
    ]);

    // The trade session is gone: TRADED (slot 5) is eligible again at send time.
    opts.store.upsertMonster(own(P2, 2, 0));
    opts.store.reconcileTradeSessionsFromView([]);
    server(1450);
    H.calls = [];
    await pageUp(1500);
    expect(bt15Challenges(), 'P1 and P2 fainted, the trade gone: slots 0, 3, 5').toEqual([
      { target, partyIds: [P0, P3, TRADED] },
    ]);

    // Too few eligible at send time: P3 faints, two remain for a size-3 Command — nothing is sent.
    opts.store.upsertMonster(own(P3, 3, 0));
    server(1550);
    H.calls = [];
    await pageUp(1600);
    expect(H.calls, 'eligible 2 < size 3: no challengePvp and no other reducer').toEqual([]);
    issue.command = { kind: 'challenge', targetIdentity: OTHER_IDENTITY, partySize: 2 };
    H.calls = [];
    await pageUp(1700);
    expect(bt15Challenges(), 'control: size 2 still sends the two left').toEqual([
      { target, partyIds: [P0, TRADED] },
    ]);
  });

  it('a Deploying PvP battle shows the deploy panel with pvpDeployCount(format, conscious) slots and NO opponent roster, A sends exactly those picks, the own locked my_battle_deploy row (and not the opponent`s) disables every row with the sending line, and the countdown paints 44 s on the panel with nothing announced [BT15-1]', async () => {
    // WRONG IMPL KILLED: the wild branch run for a PvP battle (`battle.sideB.team` — the OPPONENT's
    // roster, R-bt-14-ROSTERREVEAL — painted as the pack: the species line "#977" shows); the slot
    // count from the wild deploy slot count (three slots for a format-2 battle: the server refuses a
    // third pick) or from the party length (a dead slot for the fainted member); the fainted member
    // offered; no lock reflection (a second A sends deploy_units again, "already locked"); a lock
    // read from ANY locked row (the opponent locking first would freeze this panel); the bt-12
    // Wild-only countdown (no 45 s deploy countdown in PvP); a PvP countdown that is announced on the
    // live region (interim: the PvP deploy countdown announces nothing, plan §2).
    await bootReady(pinClockOrigin);
    server(1000);
    vi.spyOn(Date, 'now').mockReturnValue(WALL_ELSEWHERE);
    let t = 1000;
    // Each frame runs at the performance time the server-time estimate reads as `epochMs`.
    const tick = (epochMs: number): void => {
      expect(perfAt(epochMs), 'fixture: the clock runs forward').toBeGreaterThanOrEqual(t);
      t = perfAt(epochMs);
      frame(t);
    };
    const W0 = 1_750_000_000_000;
    const live = (): string => document.getElementById('a11y-live')?.textContent ?? '';
    const line = (s: number): string => i18n.tf('tactics.clock.stillThere', { s });

    const B = 2n ** 60n + 111n;
    const [P1, P2, P3] = [2n ** 60n + 113n, 2n ** 60n + 115n, 2n ** 60n + 117n];
    const [O1, O2] = [2n ** 60n + 119n, 2n ** 60n + 121n];
    opts.store.upsertMonster(bt12Monster(P1, 0));
    opts.store.upsertMonster(bt12Monster(P2, 1));
    opts.store.upsertMonster(bt12Monster(P3, 2, 0));
    const OPP_SPECIES = 977;
    opts.store.upsertBattle({
      ...bt12bAnchor(B, 'Ongoing', [P1, P2, P3], H.identity, OTHER_IDENTITY),
      opponentMonsterIds: [O1, O2],
      sideB: {
        active: 0,
        team: [
          { ...BATTLE_MONSTER, speciesId: OPP_SPECIES, level: 41 },
          { ...BATTLE_MONSTER, speciesId: OPP_SPECIES + 2, level: 43 },
        ],
      },
    });
    opts.store.reconcileTacticalBattlesFromView([
      {
        ...bt12bTactical(B, 'Pvp', {
          initiative: [],
          turnIdx: 0,
          turnState: { kind: 'NotActive' },
          tiePrioritySide: 'A',
          round: 0,
          phase: 'Deploying',
        }),
        format: 2,
      },
    ]);
    opts.store.reconcileBattleClocksFromView([bt12bClock(B, BigInt(W0 + 44_000), null)]);
    t += 50;
    server(t);
    const deploy = bt12Root('tactics-deploy');
    expect(deploy !== null && bt12Displayed(deploy), 'the deploy panel is shown').toBe(true);
    if (deploy === null) return;
    const slotNames = (): (string | null)[] =>
      [...deploy.querySelectorAll('.tactics-deploy-formation .tactics-deploy-slot')].map(
        (li) => li.querySelector('.tactics-deploy-name')?.textContent ?? null,
      );
    expect(slotNames(), 'format 2, two conscious: two slots, the fainted P3 never').toEqual([
      `m${P1}`,
      `m${P2}`,
    ]);
    expect(deploy.querySelector('.tactics-deploy-wilds'), 'no opponent roster list').toBeNull();
    expect(
      deploy.textContent?.includes(`#${OPP_SPECIES}`),
      'no text names the opponent`s species',
    ).toBe(false);
    expect(deploy.textContent?.includes(`#${OPP_SPECIES + 2}`)).toBe(false);

    // The 45 s deploy countdown: 44 s out, painted on the shown deploy root, announced nowhere.
    tick(W0);
    const countdowns = (): string[] =>
      [...document.querySelectorAll('.tactics-countdown')].map((n) =>
        deploy.contains(n) ? (n.textContent ?? '') : 'OUTSIDE',
      );
    expect(countdowns(), 'the countdown shows 44 on the deploy panel').toEqual([line(44)]);
    for (let i = 1; i <= 20; i += 1) tick(W0 + i * 100);
    expect(countdowns(), 'two seconds of frames on: 42').toEqual([line(42)]);
    expect(live().includes(line(44)), 'the PvP deploy countdown is not announced').toBe(false);
    expect(live().includes(line(43)) || live().includes(line(42)), 'at any value').toBe(false);

    // The OPPONENT's locked row does not lock this panel: A sends the two picks once.
    const deployRow = (owner: string, locked: boolean, deployId: bigint) => ({
      deployId,
      battleId: B,
      owner,
      side: owner === H.identity ? ('A' as const) : ('B' as const),
      picks: owner === H.identity ? [bt12Pick(P1, 0), bt12Pick(P2, 1)] : [bt12Pick(O1, 0)],
      locked,
    });
    opts.store.reconcileBattleDeploysFromView([deployRow(OTHER_IDENTITY, true, 7n)]);
    t += 50;
    server(t);
    const disabled = (): number =>
      deploy.querySelectorAll('.tactics-menu [role="option"][aria-disabled="true"]').length;
    expect(disabled(), 'the opponent`s lock leaves every row enabled').toBe(0);
    H.calls = [];
    t += 50;
    press('Enter', t);
    await flush();
    expect(bt12Sends(), 'A sends exactly the two picks').toEqual([
      { battleId: B, picks: [bt12Pick(P1, 0), bt12Pick(P2, 1)] },
    ]);

    // The server locks the OWN row: every row refuses, the sending line shows, A sends nothing.
    opts.store.reconcileBattleDeploysFromView([
      deployRow(OTHER_IDENTITY, true, 7n),
      deployRow(H.identity, true, 9n),
    ]);
    t += 50;
    server(t);
    const rows = deploy.querySelectorAll('.tactics-menu [role="option"]').length;
    expect(rows, 'fixture: the confirm rows').toBe(2);
    expect(disabled(), 'the own lock disables every row').toBe(rows);
    expect(
      deploy.querySelector('p.tactics-deploy-status')?.textContent,
      'the sending line (interim wording)',
    ).toBe(i18n.t('tactics.deploy.sending'));
    t += 50;
    press('Enter', t);
    await flush();
    expect(bt12Sends(), 'a locked panel sends nothing more').toHaveLength(1);
    t += 50;
    press('ArrowDown', t);
    expect(
      deploy
        .querySelector('.tactics-menu [role="option"][aria-selected="true"]')
        ?.getAttribute('data-row'),
      'the cursor still moves (D-pad reachable)',
    ).toBe('edit');
  });
});

// --- bt-15 increment B (BT15.2, BT15.3): the clock pump, the forfeit and the rating line, booted ---
//
// SOURCE OF TRUTH: spec §bt-15 BT15.2 (the ring on the waiting unit's portrait, visible to both
// players, refilling on every accepted submit, amber at 10 s, red at 5 s; strike pips by each
// player's name) and BT15.3 (a confirm row precedes the forfeit call; the Finished phase shows the
// rating change and the adjudication reason); plan memory/projects/monster-realm-bt-15-plan.md REV 3
// §1 + §8 REV 3.1 (H1 the per-battle rating baseline frozen at the first Finished build; the pump
// beside pumpStillThere feeding `setClock(clockVM(...))` on every frame from the WALL clock; the name
// fallback `store.player(id)?.name ?? store.profile(id)?.name ?? ''`); the tester brief's API freeze
// (`{ kind: 'forfeit', battleId }` → `reducers.forfeit({ battleId })`, battle-safe).
//
// The local player is side A of every PvP battle here (`bt12bAnchor(..., H.identity,
// OTHER_IDENTITY)`); the rival's player row is named "Marrow", the own one "P" (`server()`). The
// waiting unit is never initiative[0]. Keys: A Enter, B Backspace, Down ArrowDown, Up ArrowUp. RED
// REASON: no `forfeit` dispatch arm / Command kind, no forfeit row in the shell, no clock pump (no
// `.tactics-clock-ring`, no `.tactics-players` entries), no rating baseline and no reason / rating
// line on the results panel.

/** U+2192 RIGHTWARDS ARROW (the rating line), by code point. */
const BT15B_ARROW = String.fromCharCode(0x2192);
const BT15B_RIVAL_NAME = 'Marrow';

/** The four units of a PvP battle: 41 (1,1) and 43 (1,3) mine on side A, 52 (5,1) and 54 (5,3) the
 *  rival's on side B. */
function bt15bUnits(battleId: bigint, mineA: bigint, mineB: bigint): StoreBattleUnit[] {
  return [
    bt12bUnit(battleId, 41, {
      owner: H.identity,
      monsterId: mineA,
      side: 'A',
      slot: 0,
      x: 1,
      y: 1,
    }),
    bt12bUnit(battleId, 43, {
      owner: H.identity,
      monsterId: mineB,
      side: 'A',
      slot: 1,
      x: 1,
      y: 3,
    }),
    bt12bUnit(battleId, 52, {
      owner: OTHER_IDENTITY,
      monsterId: battleId + 91n,
      side: 'B',
      slot: 0,
      x: 5,
      y: 1,
    }),
    bt12bUnit(battleId, 54, {
      owner: OTHER_IDENTITY,
      monsterId: battleId + 93n,
      side: 'B',
      slot: 1,
      x: 5,
      y: 3,
    }),
  ];
}

/** The Active PvP row with unit `waiting` up at `turnIdx` of [41, 52, 43, 54]. */
const bt15bRow = (battleId: bigint, waiting: number, turnIdx: number): StoreTacticalBattle =>
  bt12bTactical(battleId, 'Pvp', {
    initiative: [41, 52, 43, 54],
    turnIdx,
    turnState: { kind: 'Waiting', unitId: waiting },
    tiePrioritySide: 'B',
  });

/** One side's `my_battle_clock` row; `open` / `deadline` are epoch ms (null: none). */
function bt15bClock(
  battleId: bigint,
  side: 'A' | 'B',
  open: number | null,
  deadline: number | null,
  autopassCount: number,
): StoreBattleClock {
  return {
    clockId: battleId * 2n + (side === 'A' ? 1n : 2n),
    battleId,
    side,
    player: side === 'A' ? H.identity : OTHER_IDENTITY,
    windowSeq: 3,
    windowOpenMs: open === null ? null : BigInt(open),
    deadlineMs: deadline === null ? null : BigInt(deadline),
    windowsThisUnitTurn: 1,
    idleMsTotal: 0n,
    autopassCount,
  };
}

/** A BattleEnd transcript row. */
function bt15bEnd(
  battleId: bigint,
  seq: number,
  outcome: 'SideAWins' | 'SideBWins' | 'Fled',
  how: 'Forfeit' | 'SideEmpty' | 'Fled',
): StoreBattleEvent {
  return {
    eventId: battleId * 100n + BigInt(seq),
    battleId,
    seq,
    round: 3,
    payload: { tag: 'BattleEnd', value: { outcome: { tag: outcome }, how: { tag: how } } },
  } as StoreBattleEvent;
}

/** The own profile row (the leaderboard's public `profile`). */
const bt15bProfile = (rating: number, losses: number) => ({
  identity: H.identity,
  name: 'P',
  rating,
  wins: 5,
  losses,
});

/** The shown results panel's lines as [data-line, text]. */
const bt15bLines = (): (string | null)[][] =>
  [
    ...(bt12Root('tactics-results')?.querySelectorAll('ul.tactics-results-list > li[data-line]') ??
      []),
  ].map((li) => [li.getAttribute('data-line'), li.textContent]);

/** The forfeit reducer calls so far, as argument objects. */
const bt15bForfeits = (): unknown[] =>
  H.calls.filter((c) => c.name === 'forfeit').map((c) => c.args);

describe('bt-15 B: the clock pump, the forfeit and the rating line (BT15.2, BT15.3)', {
  sequential: true,
}, () => {
  const saved = { nextInit: T12.nextInit };
  afterEach(() => {
    T12.nextInit = saved.nextInit;
    for (const r of recorded) r.target.removeEventListener(r.type, r.handler, r.options);
    recorded = [];
    while (restorers.length > 0) restorers.pop()?.();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    raf.cb = null;
    H.gate = null;
    H.frozen = false;
    window.history.replaceState(null, '', '/');
    document.body.replaceChildren();
  });

  it('a forfeit Command sends exactly the forfeit reducer with exactly its battle id — ids past 2^53 and differing only above it — once per Command [BT15-3]', async () => {
    // WRONG IMPL KILLED: no `forfeit` dispatch arm (the Command reaches nothing); a different
    // reducer (flee, cancelQueue) or argument shape (`{ id }`, the id through Number(): the two ids
    // below collapse); a forfeit sent twice per Command.
    await bootReady();
    server(1000);
    const F1 = 2n ** 60n + 301n;
    const F2 = F1 + 2n ** 53n;
    const issue: { command: unknown } = { command: { kind: 'forfeit', battleId: F1 } };
    swapAdapter('menuView', commandAdapter(issue));
    openMenuAtWorld(1010);
    H.calls = [];
    const down = await pageUp(1100);
    expect(down.defaultPrevented, 'the routed press is consumed').toBe(true);
    expect(H.calls, 'forfeit({ battleId: F1 }), once').toEqual([
      { name: 'forfeit', args: { battleId: F1 } },
    ]);
    issue.command = { kind: 'forfeit', battleId: F2 };
    H.calls = [];
    await pageUp(1200);
    expect(H.calls, 'forfeit({ battleId: F2 }): the id is carried exactly').toEqual([
      { name: 'forfeit', args: { battleId: F2 } },
    ]);
  });

  it('in a booted PvP battle A on the own waiting unit opens its menu, Down alone reaches Forfeit, A opens the confirm on Keep fighting and sends nothing, Up and A send the forfeit reducer once with the battle`s id and close the menu, and no submit_queue goes out [BT15-3]', async () => {
    // WRONG IMPL KILLED: `tacticsShellDeps()` without `onForfeit` (the shell's Yes reaches nothing);
    // an onForfeit that sends another battle's id or the anchor's party; the forfeit sent at the
    // first A (no confirm) or on Keep fighting; a forfeit that also submits an End Turn; a battle
    // policy that refuses `forfeit` at the battle base (the shell is ON the battle base).
    await bootReady();
    server(1000);
    const B = 2n ** 60n + 311n;
    const [P1, P2] = [B + 2n, B + 4n];
    opts.store.upsertMonster(bt12Monster(P1, 0));
    opts.store.upsertMonster(bt12Monster(P2, 1));
    opts.store.upsertBattle(bt12bAnchor(B, 'Ongoing', [P1, P2], H.identity, OTHER_IDENTITY));
    opts.store.reconcileBattleUnitsFromView(bt15bUnits(B, P1, P2));
    opts.store.reconcileTacticalBattlesFromView([bt15bRow(B, 43, 2)]);
    server(1100);
    const shell = bt12bShell();
    expect(shell !== null && bt12Displayed(shell), 'fixture: the shell is shown').toBe(true);
    if (shell === null) return;
    const selected = (): string | null =>
      shell
        .querySelector('.tactics-menu .tactics-menu-row[aria-selected="true"]')
        ?.getAttribute('data-row') ?? null;
    let t = 1200;
    const key = (code: string): void => {
      t += 20;
      press(code, t);
    };
    H.calls = [];
    key('Enter');
    expect(
      shell.querySelector('.tactics-menu'),
      'A on the waiting own unit opens its menu',
    ).not.toBeNull();
    for (let i = 0; i < 8 && selected() !== 'forfeit'; i += 1) key('ArrowDown');
    expect(selected(), 'Down alone reaches Forfeit').toBe('forfeit');
    key('Enter');
    await flush();
    expect(selected(), 'the confirm opens on Keep fighting').toBe('forfeitNo');
    expect(bt15bForfeits(), 'nothing sent at the confirm').toEqual([]);
    key('ArrowUp');
    expect(selected(), 'Up: Yes').toBe('forfeitYes');
    key('Enter');
    await flush();
    expect(bt15bForfeits(), 'forfeit({ battleId }) once, this battle`s id').toEqual([
      { battleId: B },
    ]);
    expect(shell.querySelector('.tactics-menu'), 'the menu closed').toBeNull();
    expect(bt12bSubmits(), 'and no submit_queue went out').toEqual([]);
  });

  it('a PvP battle seen Active with an own rating of 1000 that finishes lost by forfeit at 984 shows "Ended by forfeit" first and "Rating 1000 → 984 (-16)" last, frozen against a later profile write; a wild battle`s results show neither line whatever the profile does, and a PvP flight shows no rating line [BT15-3]', async () => {
    // WRONG IMPL KILLED (REV 3.1 H1): the BEFORE read at the results build (the settle writes the
    // profile in the same batch as the terminal anchor: it would read 984 → 984); the live
    // `lastOwnRating` baseline (re-baselined by its own listener); the result recomputed per batch
    // (999 after a later write); a rating line for a wild battle (never rated) or for a PvP
    // `Fled` (never rated: "(+0)" would be WRONG); the reason read off the outcome or the FIRST
    // BattleEnd; the lines out of order.
    await bootReady();
    server(1000);
    let t = 1000;
    const at = (): number => {
      t += 100;
      return t;
    };
    /** Frames past every queued beat (ts-6b-7.3: a Finished batch waits for the playback). */
    const drain = (): void => {
      t += 60_000;
      frame(t);
      t += 100;
      frame(t);
    };
    const continueAndClear = async (battleId: bigint, label: string): Promise<void> => {
      press('Backspace', at());
      await flush();
      opts.store.removeBattle(battleId);
      opts.store.reconcileTacticalBattlesFromView([]);
      opts.store.reconcileBattleUnitsFromView([]);
      opts.store.reconcileBattleEventsFromView([]);
      server(at());
      expect(bt12Frames(), `${label}: back at the world`).toEqual(['world']);
    };

    // (1) PvP, lost by forfeit: 1000 at the Active sighting, 984 written with the terminal batch.
    const B = 2n ** 60n + 321n;
    const [P1, P2] = [B + 2n, B + 4n];
    opts.store.upsertMonster(bt12Monster(P1, 0));
    opts.store.upsertMonster(bt12Monster(P2, 1));
    opts.store.upsertProfile(bt15bProfile(1000, 2));
    opts.store.upsertBattle(bt12bAnchor(B, 'Ongoing', [P1, P2], H.identity, OTHER_IDENTITY));
    opts.store.reconcileBattleUnitsFromView(bt15bUnits(B, P1, P2));
    opts.store.reconcileTacticalBattlesFromView([bt15bRow(B, 52, 1)]);
    server(at());
    expect(
      bt12bShell() !== null && bt12Displayed(bt12bShell() as HTMLElement),
      'fixture: Active',
    ).toBe(true);
    opts.store.upsertProfile(bt15bProfile(984, 3));
    opts.store.upsertBattle(bt12bAnchor(B, 'SideBWins', [P1, P2], H.identity, OTHER_IDENTITY));
    opts.store.reconcileTacticalBattlesFromView([{ ...bt15bRow(B, 52, 1), phase: 'Finished' }]);
    opts.store.reconcileBattleEventsFromView([bt15bEnd(B, 0, 'SideBWins', 'Forfeit')]);
    server(at());
    // ts-6b-7 (named intentional change, ts-6b-7.3): the Finished batch carries a BattleEnd (3000 ms)
    // the visible, fed shell plays first; a frame past it hands the frame to the results panel.
    drain();
    expect(bt12Shown('tactics-results'), 'Finished: the results panel').toBe(true);
    expect(
      bt12Root('tactics-results')?.querySelector('h2.tactics-title')?.textContent,
      'side A lost: the defeat title',
    ).toBe(i18n.t('battle.outcome.defeat'));
    const LOST = [
      ['endHow', 'Ended by forfeit'],
      ['rating', `Rating 1000 ${BT15B_ARROW} 984 (-16)`],
    ];
    expect(bt15bLines(), 'the reason first, the rating last (no rewards here)').toEqual(LOST);
    opts.store.upsertProfile(bt15bProfile(999, 3));
    server(at());
    expect(bt15bLines(), 'a later profile write leaves the line frozen').toEqual(LOST);
    await continueAndClear(B, '(1)');

    // (2) A wild battle won by a side emptied: never rated, whatever the profile row does.
    const W = 2n ** 60n + 331n;
    opts.store.upsertBattle(bt12bAnchor(W, 'Ongoing', [P1]));
    opts.store.reconcileBattleUnitsFromView([
      bt12bUnit(W, 61, { owner: H.identity, monsterId: P1, side: 'A', slot: 0, x: 1, y: 1 }),
      bt12bUnit(W, 62, { owner: null, monsterId: null, side: 'B', slot: 0, x: 5, y: 4, wild: 0 }),
    ]);
    opts.store.reconcileTacticalBattlesFromView([
      bt12bTactical(W, 'Wild', {
        initiative: [62, 61],
        turnIdx: 1,
        turnState: { kind: 'Waiting', unitId: 61 },
        tiePrioritySide: 'A',
      }),
    ]);
    server(at());
    opts.store.upsertProfile(bt15bProfile(1013, 3));
    opts.store.upsertBattle(bt12bAnchor(W, 'SideAWins', [P1]));
    opts.store.reconcileTacticalBattlesFromView([
      bt12bTactical(W, 'Wild', {
        initiative: [62, 61],
        turnIdx: 1,
        turnState: { kind: 'NotActive' },
        tiePrioritySide: 'A',
        phase: 'Finished',
      }),
    ]);
    opts.store.reconcileBattleEventsFromView([bt15bEnd(W, 0, 'SideAWins', 'SideEmpty')]);
    server(at());
    drain(); // ts-6b-7 (named intentional change): as above, the BattleEnd plays first.
    expect(bt12Shown('tactics-results'), 'fixture: the wild results').toBe(true);
    expect(bt15bLines(), 'a wild finish: no reason, no rating, the none line').toEqual([
      ['none', i18n.t('tactics.results.none')],
    ]);
    await continueAndClear(W, '(2)');

    // (3) A PvP flight: a baseline exists (1013) but a flight is never rated.
    const F = 2n ** 60n + 341n;
    opts.store.upsertBattle(bt12bAnchor(F, 'Ongoing', [P1, P2], H.identity, OTHER_IDENTITY));
    opts.store.reconcileBattleUnitsFromView(bt15bUnits(F, P1, P2));
    opts.store.reconcileTacticalBattlesFromView([bt15bRow(F, 52, 1)]);
    server(at());
    opts.store.upsertBattle(bt12bAnchor(F, 'Fled', [P1, P2], H.identity, OTHER_IDENTITY));
    opts.store.reconcileTacticalBattlesFromView([{ ...bt15bRow(F, 52, 1), phase: 'Finished' }]);
    opts.store.reconcileBattleEventsFromView([bt15bEnd(F, 0, 'Fled', 'Fled')]);
    server(at());
    drain(); // ts-6b-7 (named intentional change): as above, the BattleEnd plays first.
    expect(bt12Shown('tactics-results'), 'fixture: the flight`s results').toBe(true);
    expect(bt15bLines(), 'a PvP flight: no rating line (and no reason)').toEqual([
      ['none', i18n.t('tactics.results.none')],
    ]);
    // A battle FIRST seen already Finished is not pinned: decideBattleOverlay (battleModel.ts:491-494)
    // pre-dismisses it (no frame, no results panel), so noteRatingBaseline's Finished guard is belt-and-braces.
  });

  it('the clock pump paints the ring on the WAITING unit`s chip on the next frame of the server-time estimate — ok, then refilled to a full window by a new open, amber at 9 s, red at 4 s, moved to the next waiting unit — with exactly one ring, never on a ghost, and a players strip naming both players with their strikes [BT15-2]', async () => {
    // WRONG IMPL KILLED: no pump (the ring never appears: BT15.2); a pump fed by store batches only
    // (the ring would freeze between batches: here only frames run); `Date.now` read instead of the
    // performance clock the estimate runs on (the wall clock is stubbed far from it, the fraction
    // would be nonsense); the ring on initiative[0] (41), on the active unit's ghost, or on the side
    // of the local player instead of the waiting unit's; a refill rule in TS (the fraction must jump
    // back to 100 with the new row); the ring left on 52 after the turn moved; names from the profile
    // only, the identity, or the local player twice; strikes read off one row for both players.
    await bootReady(pinClockOrigin);
    server(1000);
    vi.spyOn(Date, 'now').mockReturnValue(WALL_ELSEWHERE);
    let t = 1000;
    // Each frame runs at the performance time the server-time estimate reads as `epochMs`.
    const tick = (epochMs: number): void => {
      expect(perfAt(epochMs), 'fixture: the clock runs forward').toBeGreaterThanOrEqual(t);
      t = perfAt(epochMs);
      frame(t);
    };
    const W0 = 1_750_000_000_000;
    const batch = (): void => {
      t += 50;
      server(t);
    };
    /** A batch at the performance time the estimate reads as `epochMs`. */
    const batchAt = (epochMs: number): void => {
      expect(perfAt(epochMs), 'fixture: the clock runs forward').toBeGreaterThanOrEqual(t);
      t = perfAt(epochMs);
      server(t);
    };
    T12.nextInit = () => [52, 41, 54, 43];
    opts.store.upsertPlayer({
      identity: OTHER_IDENTITY,
      entityId: 99n,
      name: BT15B_RIVAL_NAME,
      online: true,
      discriminator: 0,
      leadLevel: 0,
    });
    const B = 2n ** 60n + 351n;
    const [P1, P2] = [B + 2n, B + 4n];
    opts.store.upsertMonster(bt12Monster(P1, 0));
    opts.store.upsertMonster(bt12Monster(P2, 1));
    opts.store.upsertBattle(bt12bAnchor(B, 'Ongoing', [P1, P2], H.identity, OTHER_IDENTITY));
    opts.store.reconcileBattleUnitsFromView(bt15bUnits(B, P1, P2));
    opts.store.reconcileTacticalBattlesFromView([bt15bRow(B, 52, 1)]);
    opts.store.reconcileBattleClocksFromView([
      bt15bClock(B, 'A', null, null, 1),
      bt15bClock(B, 'B', W0, W0 + 30_000, 3),
    ]);
    batch();
    const shell = bt12bShell();
    expect(shell !== null && bt12Displayed(shell), 'fixture: the shell is shown').toBe(true);
    if (shell === null) return;
    /** Every ring in the document as `<unit id>:<band>:<fraction>` (`ghost:` / `loose` marks). */
    const ringsNow = (): string[] =>
      [...document.querySelectorAll<HTMLElement>('.tactics-clock-ring')].map((r) => {
        const chip = r.parentElement;
        if (chip === null || !chip.classList.contains('tactics-chip')) return 'loose';
        const id = chip.getAttribute('data-unit-id') ?? '?';
        const where = chip.classList.contains('tactics-chip--ghost') ? `ghost:${id}` : id;
        return `${where}:${r.getAttribute('data-band')}:${r.getAttribute('data-fraction')}`;
      });

    tick(W0 + 12_000);
    expect(ringsNow(), '18 s of 30 left: one ring on unit 52 (B waits), ok, 60').toEqual([
      '52:ok:60',
    ]);
    expect(
      shell.querySelector('.tactics-clock-ring')?.closest('.tactics-turnbar'),
      'inside the shell`s turn bar',
    ).not.toBeNull();
    expect(
      [...shell.querySelectorAll<HTMLElement>('.tactics-players .tactics-player')].map(
        (p) =>
          `${p.getAttribute('data-side')}:${p.querySelector('.tactics-player-name')?.textContent}:${p.getAttribute('data-mine')}:${p.querySelectorAll('.tactics-strike--hit').length}`,
      ),
      'the strip: A is me ("P", 1 strike), B the rival (3 strikes)',
    ).toEqual(['A:P:true:1', `B:${BT15B_RIVAL_NAME}:false:3`]);

    // B's submit is accepted: the server opens a NEW window (a later open, a later deadline), in a
    // batch at the instant it opens.
    opts.store.reconcileBattleClocksFromView([
      bt15bClock(B, 'A', null, null, 1),
      bt15bClock(B, 'B', W0 + 12_000, W0 + 42_000, 3),
    ]);
    batchAt(W0 + 12_000);
    tick(W0 + 12_000);
    expect(ringsNow(), 'the refill: a full window again').toEqual(['52:ok:100']);
    tick(W0 + 33_000);
    expect(ringsNow(), '9 s left: amber').toEqual(['52:amber:30']);
    tick(W0 + 38_000);
    expect(ringsNow(), '4 s left: red').toEqual(['52:red:13']);

    // The turn moves to my unit 43 (turnIdx 2): A's window opens, B's closes.
    // A's clock row goes null -> W0 + 40_000 on a KNOWN clock id, which the server-time estimate
    // reads as a window opened at the receipt instant; the batch arrives at the performance time the
    // estimate reads as W0 + 40_000, so the fixture is physically consistent.
    opts.store.reconcileTacticalBattlesFromView([bt15bRow(B, 43, 2)]);
    opts.store.reconcileBattleClocksFromView([
      bt15bClock(B, 'A', W0 + 40_000, W0 + 70_000, 1),
      bt15bClock(B, 'B', null, null, 3),
    ]);
    batchAt(W0 + 40_000);
    tick(W0 + 45_000);
    expect(ringsNow(), 'the ring moved to unit 43 and left 52').toEqual(['43:ok:83']);
  });

  it('the clock pump paints each PvP player as many strike pips as the loaded tuning`s autopass_forfeit (seven in this stub, not four), the hit count that player`s autopassCount clamped to it — 2 of 7 for me, 7 of 7 for a rival at 9 — and the pips follow a later count [ts-6b-4.3]', async () => {
    // WRONG IMPL KILLED: a literal 4 (STRIKES_MAX) for the pip count or the clamp (four pips, the
    // rival's 9 clamped to 4); `strikesMax` read off anything but `tactics_tuning()` (the stub
    // answers 7, the shipped tuning 4); the max taken from the autopass count (2 or 9 pips); the
    // strikes of one row painted for both players.
    await bootReady();
    server(1000);
    const wall = { t: 1_750_000_000_000 };
    vi.spyOn(Date, 'now').mockImplementation(() => wall.t);
    let t = 1000;
    const tick = (wallMs: number): void => {
      wall.t = wallMs;
      t += 50;
      frame(t);
    };
    const W0 = wall.t;
    const batch = (): void => {
      t += 50;
      server(t);
    };
    expect(T12.tuning.autopass_forfeit, 'fixture: the stubbed forfeit').toBe(7);
    T12.nextInit = () => [52, 41, 54, 43];
    opts.store.upsertPlayer({
      identity: OTHER_IDENTITY,
      entityId: 99n,
      name: BT15B_RIVAL_NAME,
      online: true,
      discriminator: 0,
      leadLevel: 0,
    });
    const B = 2n ** 60n + 361n;
    const [P1, P2] = [B + 2n, B + 4n];
    opts.store.upsertMonster(bt12Monster(P1, 0));
    opts.store.upsertMonster(bt12Monster(P2, 1));
    opts.store.upsertBattle(bt12bAnchor(B, 'Ongoing', [P1, P2], H.identity, OTHER_IDENTITY));
    opts.store.reconcileBattleUnitsFromView(bt15bUnits(B, P1, P2));
    opts.store.reconcileTacticalBattlesFromView([bt15bRow(B, 52, 1)]);
    opts.store.reconcileBattleClocksFromView([
      bt15bClock(B, 'A', null, null, 2),
      bt15bClock(B, 'B', W0, W0 + 30_000, 9),
    ]);
    batch();
    const shell = bt12bShell();
    expect(shell !== null && bt12Displayed(shell), 'fixture: the shell is shown').toBe(true);
    if (shell === null) return;
    /** Each painted player as `<side>:<pips>:<hit pips>`. */
    const pipsNow = (): string[] =>
      [...shell.querySelectorAll<HTMLElement>('.tactics-players .tactics-player')].map(
        (p) =>
          `${p.getAttribute('data-side')}:${p.querySelectorAll('.tactics-strike').length}:${p.querySelectorAll('.tactics-strike--hit').length}`,
      );

    tick(W0 + 5_000);
    expect(pipsNow(), 'seven pips each: A (me) 2 hit, B (the rival, 9 auto-passes) 7 hit').toEqual([
      'A:7:2',
      'B:7:7',
    ]);

    opts.store.reconcileBattleClocksFromView([
      bt15bClock(B, 'A', null, null, 5),
      bt15bClock(B, 'B', W0, W0 + 30_000, 0),
    ]);
    batch();
    tick(W0 + 6_000);
    expect(pipsNow(), 'later counts: still seven pips each, A 5 hit, B 0').toEqual([
      'A:7:5',
      'B:7:0',
    ]);
  });
});

// --- bt-17 increment A (BT17.1, BT17.2): the 1v1 renderer is gone; what a row-less anchor shows ----
//
// SOURCE OF TRUTH: spec §bt-17 BT17.1 (the 1v1 client renderer / model / screen adapter SHALL be
// deleted) and BT17.2 (a removed 1v1 test's behaviour SHALL be re-proven by a named tactical test);
// plan memory/projects/monster-realm-bt-17-plan.md REV 3 §2 / §4 (T1, T1b, T7, T8, T9) and R11 (ONE
// predicate `renderableBattle`: an Ongoing anchor with no tactical row builds no view, a shown owner
// stays and the battle base is unchanged; a TERMINAL row-less anchor hides every battle view and
// latches `dismissedBattleId` in the same batch, so `reconcileStack` never reads it as an outcome).
//
// This file no longer mocks ./ui/battleView, so until the purge lands the booted main.ts builds the
// REAL 1v1 view: the cases below are RED today on what it paints. Keys: Start Escape, B KeyB.

/** A species definition row; only the id and the name matter to the names a panel shows. */
function bt17Species(id: number, name: string): StoreSpeciesRow {
  return {
    id,
    name,
    baseHp: 10,
    baseAttack: 5,
    baseDefense: 5,
    baseSpeed: 5,
    baseSpAttack: 5,
    baseSpDefense: 5,
    affinity: 'Neutral',
    learnableSkillIds: [],
  };
}

/** The shown deploy panel's formation names, in slot order (null: the panel is not built). */
const bt17FormationNames = (): (string | null)[] | null => {
  const deploy = bt12Root('tactics-deploy');
  if (deploy === null) return null;
  return [...deploy.querySelectorAll('.tactics-deploy-formation .tactics-deploy-name')].map(
    (el) => el.textContent,
  );
};

/** A Deploying tactical row of `kind` (format `format`) on `mapId`. */
const bt17Deploying = (
  battleId: bigint,
  kind: StoreTacticalBattle['kind'],
  format = 1,
  mapId = 13,
): StoreTacticalBattle => ({ ...bt12Tactical(battleId, 'Deploying', mapId), kind, format });

describe('bt-17: no 1v1 renderer — a row-less anchor shows nothing (BT17.1, BT17.2)', {
  sequential: true,
}, () => {
  const saved = { tuning: { ...T12.tuning }, slots: { ...T12.slots } };
  afterEach(() => {
    T12.tuning = { ...saved.tuning };
    T12.slots = { ...saved.slots };
    teardownBoot();
  });

  it('an Ongoing PvP anchor with NO tactical row shows no battle view: no battle-title element under #app, no displayed aria-modal root and no text naming the opponent`s species anywhere in the document, on that batch and the next — while its battle base holds the stack and Start opens the main menu over it; control: the same anchor with a Deploying row and an own monster shows the deploy panel (its title the one title) and still never names that species [BT17-1]', async () => {
    // RED TODAY: refreshBattle hands a row-less anchor to the 1v1 BattleView (R-bt-15-FALLTHROUGH),
    // which paints a battle title under #app and the opponent card naming side B's species.
    // WRONG IMPL KILLED: a 1v1 fallback kept (or re-created) for a row-less anchor (the roster
    // reveal R-bt-14-ROSTERREVEAL: side B's team painted for the client); a "fix" that also drops the
    // battle base (the stack would read the world and Start would not open the menu: B17's base
    // half); a deploy panel or results panel built for an anchor with no row; a positive path that
    // no longer shows the deploy panel once the row arrives (the fix gated on the wrong predicate).
    await bootReady();
    server(1000);
    const OPP_SPECIES = 977;
    const OPP_NAME = 'Emberfang';
    opts.store.upsertSpecies(bt17Species(OPP_SPECIES, OPP_NAME));
    opts.store.upsertSpecies(bt17Species(1, 'Mosshorn'));
    const B = 2n ** 60n + 501n;
    const P = B + 2n;
    opts.store.upsertBattle({
      ...bt12bAnchor(B, 'Ongoing', [P], H.identity, OTHER_IDENTITY),
      opponentMonsterIds: [B + 4n],
      sideB: { active: 0, team: [{ ...BATTLE_MONSTER, speciesId: OPP_SPECIES, level: 41 }] },
    });
    server(1100);
    const BASE = { kind: 'battle', battleId: String(B) };
    const nothingShown = (step: string): void => {
      expect(
        document.querySelectorAll('#app [data-testid="battle-title"]').length,
        `${step}: no battle-title element under #app`,
      ).toBe(0);
      expect(bt12ModalRoots().length, `${step}: no displayed aria-modal root`).toBe(0);
      expect(
        document.body.textContent?.includes(OPP_NAME),
        `${step}: no text names side B's species`,
      ).toBe(false);
      expect(bt12Root('tactics-deploy'), `${step}: no deploy panel`).toBeNull();
      expect(bt12Root('tactics-results'), `${step}: no results panel`).toBeNull();
    };
    nothingShown('the anchor`s batch');
    expect(stackNow(), 'the battle base holds the stack').toEqual([BASE]);
    server(1200);
    nothingShown('the next batch');
    expect(stackNow(), 'the next batch: still the battle base').toEqual([BASE]);

    press('Escape', 1300);
    expect(stackNow(), 'Start at the bare battle base opens the main menu over it').toEqual([
      BASE,
      { kind: 'screen', id: 'menuView', overBattle: String(B) },
    ]);
    press('Escape', 1400);
    expect(stackNow(), 'and Start closes it again').toEqual([BASE]);
    nothingShown('after the menu');

    // Control: the same anchor, now with its Deploying row and the own monster.
    opts.store.upsertMonster({ ...bt12Monster(P, 0), nickname: 'Brook' });
    opts.store.reconcileTacticalBattlesFromView([bt17Deploying(B, 'Pvp')]);
    server(1500);
    const deploy = bt12Root('tactics-deploy');
    expect(deploy !== null && bt12Displayed(deploy), 'control: the deploy panel is shown').toBe(
      true,
    );
    const titles = bt12Titles();
    expect(titles.length, 'control: one displayed battle title').toBe(1);
    expect(deploy?.contains(titles[0] ?? null), 'control: and it is the deploy panel`s').toBe(true);
    expect(bt17FormationNames(), 'control: the own monster is the formation').toEqual(['Brook']);
    expect(
      document.body.textContent?.includes(OPP_NAME),
      'control: the PvP deploy panel never names the opponent`s species either',
    ).toBe(false);
    expect(stackNow(), 'control: the panel is the battle base`s presentation').toEqual([BASE]);
  });

  it('a TERMINAL anchor with no tactical row closes nothing and shows nothing: the box opened at the world stays open with its menu beneath through the batch that brings the anchor and the next one, no battle title is displayed and the stack never gains a battleView frame; control: a terminal anchor WITH its Finished row pushes the outcome frame, shows the results panel and closes the box [BT17-1]', async () => {
    // RED TODAY: decideBattleOverlay shows a mid-session terminal anchor, refreshBattle paints its
    // outcome through the 1v1 view, and reconcileStack reads `outcomeShown` — so the batch drops the
    // box and the menu and pushes the battleView outcome frame.
    // WRONG IMPL KILLED (plan REV 3 R11): the row-less terminal anchor hidden in refreshBattle but
    // still read as an outcome by reconcileStack (batch 1 closes the box: the two read different
    // predicates); the hide without the `dismissedBattleId` latch (batch 2, or any later batch,
    // closes every drop-policy frame again — the box below is checked on both); a latch that also
    // swallows a RENDERABLE terminal battle (the control's results panel never shows).
    await bootReady();
    server(1000);
    // Fixture: the session's first battle is met already terminal (pre-dismissed, which marks the
    // overlay synced), so the later terminal anchors are mid-session ones that would be shown.
    const OLD = 2n ** 60n + 601n;
    opts.store.upsertBattle(bt12bAnchor(OLD, 'Fled', []));
    server(1100);
    expect(bt12Frames(), 'fixture: a battle met terminal shows nothing').toEqual(['world']);
    opts.store.removeBattle(OLD);
    server(1200);

    press('KeyB', 1300);
    const BOX = [WORLD_FRAME, screenFrame('menuView'), screenFrame('boxView')];
    const box = stubView('BoxView');
    expect(stackNow(), 'precondition: the box is open over the menu').toEqual(BOX);
    expect(box.visible, 'precondition: and shown').toBe(true);

    const T = 2n ** 60n + 603n;
    opts.store.upsertBattle(bt12bAnchor(T, 'SideAWins', []));
    server(1400);
    const untouched = (step: string): void => {
      expect(stackNow(), `${step}: the box and its menu stay`).toEqual(BOX);
      expect(box.visible, `${step}: the box is still shown`).toBe(true);
      expect(bt12Titles().length, `${step}: no battle title is displayed`).toBe(0);
      expect(bt12Frames().includes('battleView'), `${step}: no battleView frame`).toBe(false);
    };
    untouched('batch 1 (the terminal row-less anchor)');
    server(1500);
    untouched('batch 2 (the latch)');
    frame(1600);
    untouched('a frame after');
    server(1700);
    untouched('batch 3');

    // Control: a terminal anchor the client CAN render (its Finished row) is shown and closes the box.
    opts.store.removeBattle(T);
    server(1800);
    expect(stackNow(), 'control: precondition: the box is still open').toEqual(BOX);
    const C = 2n ** 60n + 605n;
    opts.store.upsertBattle(bt12bAnchor(C, 'SideAWins', []));
    opts.store.reconcileTacticalBattlesFromView([bt12Tactical(C, 'Finished')]);
    server(1900);
    expect(bt12Frames(), 'control: the outcome frame over the world').toEqual([
      'world',
      'battleView',
    ]);
    expect(bt12Shown('tactics-results'), 'control: the results panel shows').toBe(true);
    expect(box.visible, 'control: the outcome closed the box').toBe(false);
  });

  it('the deploy panel names each party monster by its nickname, else its species name, else #<monsterId>: Sparky, Mosshorn, then #id for an EMPTY species name and #id for an unknown species [BT17-2]', async () => {
    // RED TODAY: ownMonsterName (main.ts) falls back with `??`, so a species whose name is the
    // EMPTY string renders a blank formation name instead of `#<monsterId>`.
    // REPLACES main.battleRewards.test.ts QF17-2-WIRE-NAME-FALLBACK (deleted with the 1v1 payout
    // lines): the same four-way rule, proven through the panel that still consumes it.
    // WRONG IMPL KILLED: the species name preferred over a set nickname; an empty nickname printed
    // as a blank; `??` where `||` is needed (the empty species name never falls through); an
    // unknown species printed as "undefined"; the fallback id taken from the species id (#2, #3)
    // instead of the monster id.
    // Four deploy slots on the four-spawn map: `tactics_deploy_slots` answers 4 here.
    T12.slots = { ...T12.slots, [T12.fourSpawnMap]: 4 };
    await bootReady();
    server(1000);
    opts.store.upsertSpecies(bt17Species(1, 'Mosshorn'));
    opts.store.upsertSpecies(bt17Species(2, ''));
    const B = 2n ** 60n + 701n;
    const [M1, M2, M3, M4] = [B + 2n, B + 4n, B + 6n, B + 8n];
    const own = (
      id: bigint,
      slot: number,
      nickname: string,
      speciesId: number,
    ): StoreMonsterPub => ({
      ...bt12Monster(id, slot),
      nickname,
      speciesId,
    });
    opts.store.upsertMonster(own(M1, 0, 'Sparky', 1));
    opts.store.upsertMonster(own(M2, 1, '', 1));
    opts.store.upsertMonster(own(M3, 2, '', 2));
    opts.store.upsertMonster(own(M4, 3, '', 3));
    opts.store.upsertBattle(bt12bAnchor(B, 'Ongoing', [M1, M2, M3, M4]));
    opts.store.reconcileTacticalBattlesFromView([bt17Deploying(B, 'Wild', 1, T12.fourSpawnMap)]);
    server(1100);
    expect(bt12Shown('tactics-deploy'), 'precondition: the deploy panel is shown').toBe(true);
    expect(bt17FormationNames(), 'nickname, species name, then #id twice').toEqual([
      'Sparky',
      'Mosshorn',
      `#${M3}`,
      `#${M4}`,
    ]);
  });

  it('the results panel names each own monster`s XP line by its nickname, else its species name, else #<monsterId>, in event order: Sparky, Mosshorn, then #id for an EMPTY species name and #id for an unknown species [BT17-2]', async () => {
    // RED on the mutant `return \`#${monsterId}\`` in buildResultsPanel's monsterName (verifier-measured
    // survivor); GREEN on the shipped code.
    // WRONG IMPL KILLED: the results panel's name always `#<monsterId>`; the species name preferred
    // over a set nickname; `??` where `||` is needed (the empty species name never falls through);
    // an unknown species printed as "undefined"; the fallback id taken from the species id.
    await bootReady();
    server(1000);
    opts.store.upsertSpecies(bt17Species(1, 'Mosshorn'));
    opts.store.upsertSpecies(bt17Species(2, ''));
    const B = 2n ** 60n + 1001n;
    const [M1, M2, M3, M4] = [B + 2n, B + 4n, B + 6n, B + 8n];
    const own = (
      id: bigint,
      slot: number,
      nickname: string,
      speciesId: number,
    ): StoreMonsterPub => ({
      ...bt12Monster(id, slot),
      nickname,
      speciesId,
    });
    opts.store.upsertMonster(own(M1, 0, 'Sparky', 1));
    opts.store.upsertMonster(own(M2, 1, '', 1));
    opts.store.upsertMonster(own(M3, 2, '', 2));
    opts.store.upsertMonster(own(M4, 3, '', 3));
    const party = [M1, M2, M3, M4];
    const unitIds = [61, 62, 63, 64];
    const WILD_UNIT = 65;
    const units = [
      ...party.map((monsterId, i) =>
        bt12bUnit(B, unitIds[i] as number, {
          owner: H.identity,
          monsterId,
          side: 'A',
          slot: i,
          x: 1,
          y: i,
        }),
      ),
      bt12bUnit(B, WILD_UNIT, {
        owner: null,
        monsterId: null,
        side: 'B',
        slot: 0,
        x: 5,
        y: 2,
        wild: 0,
      }),
    ];
    const initiative = [...unitIds, WILD_UNIT];
    opts.store.upsertBattle(bt12bAnchor(B, 'Ongoing', party));
    opts.store.reconcileBattleUnitsFromView(units);
    opts.store.reconcileTacticalBattlesFromView([
      bt12bTactical(B, 'Wild', {
        initiative,
        turnIdx: 0,
        turnState: { kind: 'Waiting', unitId: 61 },
        tiePrioritySide: 'A',
      }),
    ]);
    server(1100);
    // The wins: one Awards event per own unit, distinct xp / essence per line, no gold.
    const awards = unitIds.map((unitId, i) => ({
      unitId,
      xp: 10 + i,
      essence: 20 + i,
    }));
    opts.store.upsertBattle(bt12bAnchor(B, 'SideAWins', party));
    opts.store.reconcileTacticalBattlesFromView([
      bt12bTactical(B, 'Wild', {
        initiative,
        turnIdx: 0,
        turnState: { kind: 'NotActive' },
        tiePrioritySide: 'A',
        phase: 'Finished',
      }),
    ]);
    opts.store.reconcileBattleEventsFromView([
      ...awards.map(
        (a, seq) =>
          ({
            eventId: B * 100n + BigInt(seq),
            battleId: B,
            seq,
            round: 3,
            payload: {
              tag: 'Awards',
              value: { unit: a.unitId, xp: a.xp, essence: a.essence, currency: 0n },
            },
          }) as StoreBattleEvent,
      ),
      bt15bEnd(B, awards.length, 'SideAWins', 'SideEmpty'),
    ]);
    server(1200);
    // ts-6b-7 (named intentional change, ts-6b-7.3): the Finished batch's BattleEnd (3000 ms) plays
    // on the visible, fed shell first; a frame past it hands the frame to the results panel.
    frame(1200 + 60_000);
    frame(1200 + 60_100);
    expect(bt12Shown('tactics-results'), 'precondition: the results panel is shown').toBe(true);
    const names = ['Sparky', 'Mosshorn', `#${M3}`, `#${M4}`];
    expect(
      bt15bLines().filter(([kind]) => kind === 'monster'),
      'the XP lines name the monsters in event order',
    ).toEqual(
      awards.map((a, i) => [
        'monster',
        i18n.tf('tactics.results.monster', {
          name: names[i] as string,
          xp: a.xp,
          essence: a.essence,
        }),
      ]),
    );
  });

  it('the deploy panel`s root is a direct child of #app inside #game-screen with exactly the classes mr-frame mr-shell mr-shell--top mr-shell--battle tactics-deploy, and it holds the ONE battle-title element in the whole document [BT17-1]', async () => {
    // RED TODAY (in this file): with the BattleView mock gone, the booted main.ts builds the real
    // 1v1 view's root, a second `[data-testid="battle-title"]` in the document. The parent / class
    // half is green today: it moves here from the a11y CTL7B-E2E-ROOTS case, whose boot half now
    // pins ZERO battle roots (the tactical roots are lazy).
    // WRONG IMPL KILLED: a battle root mounted outside #app (or #app outside #game-screen: the
    // pointer dispatcher and the shell's frame layer never reach it); a class list that lost the
    // frame or battle-layer classes (styles.css's CTL7B frame roster and battle layer, now in
    // client/src/styles.test.ts, would no longer apply); a stray eager battle root left at boot.
    await bootReady();
    server(1000);
    const B = 2n ** 60n + 801n;
    const P = B + 2n;
    opts.store.upsertMonster(bt12Monster(P, 0));
    opts.store.upsertBattle(bt12bAnchor(B, 'Ongoing', [P]));
    opts.store.reconcileTacticalBattlesFromView([bt17Deploying(B, 'Wild')]);
    server(1100);
    const deploy = bt12Root('tactics-deploy');
    expect(
      deploy !== null && bt12Displayed(deploy),
      'precondition: the deploy panel is shown',
    ).toBe(true);
    if (deploy === null) return;
    const app = document.getElementById('app');
    expect(deploy.parentElement, 'a direct child of #app').toBe(app);
    expect(app?.closest('#game-screen'), '#app sits inside #game-screen').not.toBeNull();
    expect([...deploy.classList].sort(), 'exactly the frame, shell and battle classes').toEqual(
      ['mr-frame', 'mr-shell', 'mr-shell--top', 'mr-shell--battle', 'tactics-deploy'].sort(),
    );
    const titles = [...document.querySelectorAll('[data-testid="battle-title"]')];
    expect(titles.length, 'ONE battle-title element in the whole document').toBe(1);
    expect(deploy.contains(titles[0] ?? null), 'and it is the deploy panel`s').toBe(true);
  });

  it('the PvP ACCEPTER`s deploy panel lists the accepter`s OWN monsters (the raw anchor`s opponentMonsterIds, re-seated by ownPerspective) and none of the challenger`s [BT17-2]', async () => {
    // LIKELY GREEN TODAY: refreshBattle already projects the anchor through ownPerspective before
    // buildDeployPanel reads `partyMonsterIds`. It is the named survivor of net/store.test.ts
    // T-OWNP-DOWNSTREAM / T-OWNP-OUTCOME-VM (deleted with buildBattleViewModel, their 1v1 consumer).
    // WRONG IMPL KILLED (plan REV 3 R8): refreshBattle reading the RAW anchor (the accepter is the
    // row's opponentIdentity: its partyMonsterIds are the CHALLENGER's ids, so the panel lists no
    // own monster); a projection that swaps the identities but not the id lists.
    await bootReady();
    server(1000);
    const B = 2n ** 60n + 901n;
    const [A1, A2] = [B + 2n, B + 4n];
    const [C1, C2] = [B + 6n, B + 8n];
    opts.store.upsertMonster({ ...bt12Monster(A1, 0), nickname: 'Ash' });
    opts.store.upsertMonster({ ...bt12Monster(A2, 1), nickname: 'Birch' });
    for (const [id, nickname] of [
      [C1, 'Cinder'],
      [C2, 'Dusk'],
    ] as const) {
      opts.store.upsertMonster({ ...bt12Monster(id, 0), nickname, ownerIdentity: OTHER_IDENTITY });
    }
    opts.store.upsertBattle({
      ...bt12bAnchor(B, 'Ongoing', [C1, C2], OTHER_IDENTITY, H.identity),
      opponentMonsterIds: [A1, A2],
    });
    opts.store.reconcileTacticalBattlesFromView([bt17Deploying(B, 'Pvp', 2)]);
    server(1100);
    expect(bt12Shown('tactics-deploy'), 'precondition: the accepter`s deploy panel is shown').toBe(
      true,
    );
    expect(bt17FormationNames(), 'the accepter`s own two monsters').toEqual(['Ash', 'Birch']);
    const text = bt12Root('tactics-deploy')?.textContent ?? '';
    expect(text.includes('Cinder') || text.includes('Dusk'), 'none of the challenger`s').toBe(
      false,
    );
  });

  // A PvP battle's anchor arrives while Deploying with the OPPONENT's side empty (`active 0`,
  // `team []`): the server keeps the other roster from both participants until the battle is
  // Active. The raw row's empty side is side B for the challenger (`playerIdentity`) and side A
  // for the accepter (`opponentIdentity`). Observables: the deploy panel and its formation, every
  // `console.error` the shell reports a failure with (`[screen] paint error`, and the store's
  // batch-listener catch), the self-mounted error overlay's rows, and the DEV hook
  // `__mrPvp.battleById`.
  interface HiddenDeploySide {
    active: number;
    activeSkillIds: number[];
    hp: number;
    teamSize: number;
  }
  const hiddenDeployBattleById = (
    id: bigint,
  ): { sideA: HiddenDeploySide; sideB: HiddenDeploySide } | null =>
    (
      window as unknown as {
        __mrPvp: {
          battleById: (
            battleId: string,
          ) => { sideA: HiddenDeploySide; sideB: HiddenDeploySide } | null;
        };
      }
    ).__mrPvp.battleById(String(id));
  const hiddenOpponentDeploy = async (role: 'challenger' | 'accepter'): Promise<void> => {
    await bootReady();
    server(1000);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const reported = (): unknown[] =>
      errors.mock.calls
        .map((c) => c[0])
        .filter(
          (first) =>
            typeof first === 'string' &&
            (first.startsWith('[screen] paint error') ||
              first.startsWith('AuthoritativeStore.flushBatch')),
        );
    const errorRows = (): number => document.querySelectorAll('.mr-error-row').length;
    expect(
      document.getElementById('mr-error-overlay'),
      'precondition: the error overlay is mounted (its rows are an observable)',
    ).not.toBeNull();
    expect(errorRows(), 'precondition: no error row before the battle').toBe(0);

    const B = 2n ** 60n + (role === 'challenger' ? 1101n : 1201n);
    const [A1, A2] = [B + 2n, B + 4n];
    const [C1, C2] = [B + 6n, B + 8n];
    opts.store.upsertMonster({ ...bt12Monster(A1, 0), nickname: 'Ash' });
    opts.store.upsertMonster({ ...bt12Monster(A2, 1), nickname: 'Birch' });
    // The own side: its lead is the SECOND member (the first fainted), so the hook's own-side
    // answer is read at `active`, not at index 0.
    const own = {
      active: 1,
      team: [
        { ...BATTLE_MONSTER, speciesId: 3, level: 7, currentHp: 0, knownSkillIds: [5, 6] },
        { ...BATTLE_MONSTER, speciesId: 4, level: 8, currentHp: 21, knownSkillIds: [7, 9] },
      ],
    };
    const hidden = { active: 0, team: [] };
    opts.store.upsertBattle(
      role === 'challenger'
        ? {
            ...bt12bAnchor(B, 'Ongoing', [A1, A2], H.identity, OTHER_IDENTITY),
            opponentMonsterIds: [C1, C2],
            sideA: own,
            sideB: hidden,
          }
        : {
            ...bt12bAnchor(B, 'Ongoing', [C1, C2], OTHER_IDENTITY, H.identity),
            opponentMonsterIds: [A1, A2],
            sideA: hidden,
            sideB: own,
          },
    );
    opts.store.reconcileTacticalBattlesFromView([bt17Deploying(B, 'Pvp', 2)]);
    expect(() => {
      server(1100);
      for (let t = 1150; t <= 1600; t += 50) frame(t);
      server(1650);
    }, 'the batches and frames throw nothing').not.toThrow();

    expect(bt12Shown('tactics-deploy'), `${role}: the PvP deploy panel is shown`).toBe(true);
    expect(bt17FormationNames(), `${role}: it lists the own party`).toEqual(['Ash', 'Birch']);
    expect(
      bt12Root('tactics-deploy')?.querySelector('.tactics-deploy-wilds') ?? null,
      `${role}: no roster list for the opponent`,
    ).toBeNull();
    expect(reported(), `${role}: no paint error and no batch-listener error is reported`).toEqual(
      [],
    );
    expect(errorRows(), `${role}: no error-overlay row`).toBe(0);

    const empty: HiddenDeploySide = { active: 0, activeSkillIds: [], hp: -1, teamSize: 0 };
    const real: HiddenDeploySide = { active: 1, activeSkillIds: [7, 9], hp: 21, teamSize: 2 };
    const sides = hiddenDeployBattleById(B);
    expect(sides, `${role}: the DEV hook finds the battle`).not.toBeNull();
    expect(
      sides?.sideA,
      `${role}: battleById side A (${role === 'challenger' ? 'own' : 'empty'})`,
    ).toEqual(role === 'challenger' ? real : empty);
    expect(
      sides?.sideB,
      `${role}: battleById side B (${role === 'challenger' ? 'empty' : 'own'})`,
    ).toEqual(role === 'challenger' ? empty : real);
    expect(reported(), `${role}: reading the hook reports nothing either`).toEqual([]);
  };

  it('a Deploying PvP anchor whose opponent side B arrives empty shows the challenger the PvP deploy panel with its own party and reports nothing, and battleById answers side B as active 0, no skills, hp -1, teamSize 0 beside its own real side A [LPW29-4]', async () => {
    // WRONG IMPL KILLED: the PvP deploy branch or the DEV hook dereferencing the opponent's team
    // (`team[active].x` on an empty team: a `[screen] paint error`, a batch-listener error, a
    // missing panel, or a hook that throws); the hook's `?? -1` / `?? []` fallbacks dropped; the
    // hook's own side read at index 0 instead of `active`; no `teamSize` (the e2e oracle that the
    // team itself is empty, not only its active member).
    await hiddenOpponentDeploy('challenger');
  });

  it('a Deploying PvP anchor whose opponent side A arrives empty shows the accepter the PvP deploy panel with its own party (re-seated by ownPerspective) and reports nothing, and battleById answers side A as active 0, no skills, hp -1, teamSize 0 beside its own real side B [LPW29-4]', async () => {
    // WRONG IMPL KILLED: as for the challenger, on the accepter's projection (ownPerspective swaps
    // the empty side into side B of the panel's view): a deploy build that reads the projected
    // opponent team; a hook that reads the projected row instead of the raw one (its sides would
    // come back swapped).
    await hiddenOpponentDeploy('accepter');
  });
});

// ==========================================================================================
// ts-3: the session editor through the booted main.ts (ts-3.1, ts-3.3, ts-3.6)
// ==========================================================================================
//
// Same harness. The session editor is the REAL `TradeSessionView` mounted on the shell's
// `#tradepropose-overlay` root (nothing replaces it here), driven through the real router, stack,
// screen adapter and dispatch. Session rows are injected the way the connection's flush does:
// `reconcileTradeSessionsFromView(rows)` then a batch. The faced player is OTHER_IDENTITY (`Zed`,
// entity 31) on the faced tile (3, 6); the stubbed wasm rule names only him. A third player
// (`Ivy`) holds an unrelated session in the cases that must not open the wrong one.

const TS_FACED_ENTITY = 31n;
const TS_THIRD = 'ef'.repeat(32);
/** `tradeSession.notice.closed` and `tradeSession.notice.changed`, en, as the plan transcribes
 *  them (literal bytes: never read off the catalog under test). */
const TS_CLOSED = 'Trade closed.';
const TS_CHANGED = 'The offer changed. Review it before you confirm.';
/** Every trade reducer a ts-3 case watches (the retired proposeTrade included: it must never run). */
const TS_REDUCERS: readonly string[] = [
  'openTradeSession',
  'setTradeOffer',
  'confirmTradeSession',
  'cancelTradeSession',
  'proposeTrade',
];

/** One `my_trade_session` row, both sides empty and unconfirmed at revision 1 unless overridden. */
function tsSession(
  sessionId: bigint,
  opener: string,
  partner: string,
  over: Partial<StoreTradeSession> = {},
): StoreTradeSession {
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
    ...over,
  };
}

/** The other two players' rows (online, so each could be a "first other player"). */
function tsSeedPlayers(): void {
  opts.store.upsertPlayer({
    identity: OTHER_IDENTITY,
    entityId: TS_FACED_ENTITY,
    name: 'Zed',
    online: true,
    discriminator: 0,
    leadLevel: 0,
  });
  opts.store.upsertPlayer({
    identity: TS_THIRD,
    entityId: 32n,
    name: 'Ivy',
    online: true,
    discriminator: 0,
    leadLevel: 0,
  });
}

/** Zed's character on the faced tile and the wasm rule naming him, in one batch at `t`. */
function tsFacePartner(t: number): void {
  H.interact = (...args: unknown[]) => {
    const entities = args[4];
    if (!Array.isArray(entities)) return [];
    const at = entities.findIndex(
      (e: { kind?: unknown; id?: unknown }) =>
        e.kind === 'player' && e.id === TS_FACED_ENTITY.toString(),
    );
    return at === -1 ? [] : [at];
  };
  tsSeedPlayers();
  opts.store.upsertCharacter(
    {
      entityId: TS_FACED_ENTITY,
      zoneId: 0,
      tileX: 3,
      tileY: 6,
      facing: 'West',
      action: 'Idle',
      moveStartedAtMs: 0n,
      ackedSeq: 0n,
      writtenAtMs: 0n,
      held: false,
    },
    t,
  );
  server(t);
}

/** A on the faced player (the picker, its cursor on Trade), then A on Trade. */
function tsPressTrade(t: number): void {
  press('Enter', t + 1);
  press('Enter', t + 2);
}

const tsRoot = (): HTMLElement => {
  const el = document.getElementById('tradepropose-overlay');
  if (el === null) throw new Error('the shell must ship #tradepropose-overlay');
  return el;
};
/** Shown unless the element or an ancestor is `hidden` or has an inline `display: none`. */
const tsShown = (el: Element | null): boolean => {
  if (el === null) return false;
  for (let n: Element | null = el; n instanceof HTMLElement; n = n.parentElement) {
    if (n.hidden || n.style.display === 'none') return false;
  }
  return true;
};
const tsCalls = (): Array<{ name: string; args: unknown }> =>
  H.calls.filter((c) => TS_REDUCERS.includes(c.name));
/** The key of the selected row in the listbox `#<id>` (its `data-nav-key`, else the id suffix after
 *  `-root-`: `navItemId(frame, null, key)`), or null when nothing is selected. */
const tsSelected = (id: string): string | null => {
  const el = document.querySelector(`#${id} [aria-selected="true"]`);
  if (el === null) return null;
  const key = el.getAttribute('data-nav-key');
  if (key !== null) return key;
  const at = el.id.indexOf('-root-');
  return at === -1 ? el.id : el.id.slice(at + '-root-'.length);
};
const tsClosedShows = (): number => TS3.toastShows.filter((s) => s === TS_CLOSED).length;

function tsExpectEditorOn(sessionId: bigint, label: string): void {
  expect(stackNow(), `${label}: the editor is the one frame over the world`).toEqual([
    WORLD_FRAME,
    screenFrame('tradeSessionView'),
  ]);
  expect(tsShown(tsRoot()), `${label}: #tradepropose-overlay is displayed`).toBe(true);
  expect(tsRoot().getAttribute('data-session-id'), `${label}: bound to that session`).toBe(
    sessionId.toString(),
  );
}

function tsExpectNoEditor(label: string): void {
  expect(stackNow(), `${label}: the bare world`).toEqual([WORLD_FRAME]);
  expect(tsShown(tsRoot()), `${label}: #tradepropose-overlay is not displayed`).toBe(false);
}

describe('main.ts trade sessions through the booted shell (runtime, ts-3)', {
  sequential: true,
}, () => {
  afterEach(teardownBoot);

  it('ts-3.1 (a) A on the faced player then A on Trade sends openTradeSession exactly once with THAT player`s Identity and opens nothing; when the opener`s own row arrives the editor opens on exactly that session', async () => {
    // WRONG IMPL KILLED: the wizard (or any frame) still opening on Trade; the reducer sent with
    // the viewer's own identity, the first other player's (Ivy is listed before nothing faced her)
    // or a hex string instead of an SDK Identity; an editor opened before the row exists; an editor
    // opened on the wrong session (Ivy's incoming session 90 is in the same batch, listed first);
    // an incoming session auto-opening a frame (90 arrives before any press).
    await bootReady();
    server(1000);
    opts.store.reconcileTradeSessionsFromView([tsSession(90n, TS_THIRD, H.identity)]);
    tsFacePartner(1100);
    frame(1150);
    tsExpectNoEditor('precondition: an incoming session opened no frame');
    H.calls = [];

    tsPressTrade(1200);
    await flush();
    expect(
      tsCalls().map((c) => c.name),
      'A on Trade sends exactly one openTradeSession',
    ).toEqual(['openTradeSession']);
    expect(tsCalls()[0]?.args, 'for the FACED player, as an SDK Identity').toEqual({
      partner: new Identity(OTHER_IDENTITY),
    });
    tsExpectNoEditor('nothing opens before the session row exists');
    frame(1300);
    server(1350);
    tsExpectNoEditor('nor on a later frame or batch without the row');

    opts.store.reconcileTradeSessionsFromView([
      tsSession(90n, TS_THIRD, H.identity),
      tsSession(91n, H.identity, OTHER_IDENTITY),
    ]);
    server(1400);
    frame(1450);
    tsExpectEditorOn(91n, 'the opener`s row arrived');
    expect(tsCalls(), 'and nothing more was sent').toHaveLength(1);
  });

  it.each([
    ['the viewer opened it', true],
    ['the faced player opened it', false],
  ] as const)('ts-3.1 (b) with a session with the faced player already present (%s), A on Trade calls NO reducer and opens the editor on that session', async (_label, viewerOpened) => {
    // WRONG IMPL KILLED: a Trade that always sends openTradeSession (a duplicate open the server
    // refuses); an existing-session lookup that checks one orientation only (`openedSessionWith`
    // where `sessionWith` is needed: the incoming orientation would send); the editor opened on
    // the first listed session (Ivy's 60) instead of the one with the faced player.
    await bootReady();
    server(1000);
    const withZed = viewerOpened
      ? tsSession(61n, H.identity, OTHER_IDENTITY)
      : tsSession(61n, OTHER_IDENTITY, H.identity);
    opts.store.reconcileTradeSessionsFromView([tsSession(60n, TS_THIRD, H.identity), withZed]);
    tsFacePartner(1100);
    frame(1150);
    tsExpectNoEditor('precondition: no session opened a frame on its own');
    H.calls = [];

    tsPressTrade(1200);
    await flush();
    expect(tsCalls(), 'no trade reducer is called').toEqual([]);
    tsExpectEditorOn(61n, 'A on Trade');
  });

  it('ts-3.1 (c) a second A on Trade while the first open is pending sends nothing more and opens nothing', async () => {
    // WRONG IMPL KILLED: no pending guard (two open_trade_session calls, the second refused by the
    // server with a toast); a pending state cleared by the call's Ok (the Ok only means the row
    // will come: the guard must hold until the row arrives or the call is rejected).
    await bootReady();
    server(1000);
    tsFacePartner(1100);
    H.calls = [];
    tsPressTrade(1200);
    await flush();
    expect(
      tsCalls().map((c) => c.name),
      'precondition: the first open was sent',
    ).toEqual(['openTradeSession']);
    frame(1250);
    tsPressTrade(1300);
    await flush();
    frame(1350);
    expect(tsCalls(), 'the second press sends nothing more').toHaveLength(1);
    tsExpectNoEditor('and opens nothing');
  });

  it('ts-3.1 (d) a rejected open toasts the server`s reason and clears the pending state: the next Trade sends again, and a later row the viewer opened with that player opens NO frame', async () => {
    // WRONG IMPL KILLED: a rejection that leaves the pending state set (the next Trade would send
    // nothing, and the next session row with Zed would pop the editor open long after the player
    // gave up); a rejection swallowed without the server's reason on the toast.
    await bootReady();
    server(1000);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    tsFacePartner(1100);
    H.calls = [];
    H.gate = uif4Rejected('zz-open-refused');
    tsPressTrade(1200);
    await flush();
    H.gate = null;
    await flush();
    expect(
      tsCalls().map((c) => c.name),
      'precondition: the open was sent',
    ).toEqual(['openTradeSession']);
    expect(toastText(), 'the rejection toasts the server`s reason').toContain('zz-open-refused');

    H.gate = uif4Rejected('zz-open-refused-again');
    tsPressTrade(1300);
    await flush();
    H.gate = null;
    await flush();
    expect(
      tsCalls().map((c) => c.name),
      'the pending state was cleared: the next Trade sends again',
    ).toEqual(['openTradeSession', 'openTradeSession']);

    opts.store.reconcileTradeSessionsFromView([tsSession(71n, H.identity, OTHER_IDENTITY)]);
    server(1400);
    frame(1450);
    tsExpectNoEditor('a row arriving after the rejections opens no frame');
  });

  it('ts-3.1 (e) the opener`s row arriving while another frame is on top opens nothing over it, and nothing later; A on Trade then opens the editor on it with no reducer', async () => {
    // WRONG IMPL KILLED: an auto-open over another frame (the editor stacked on the menu); a
    // pending state kept after its row arrived (the editor popping up on some later batch once the
    // menu closes).
    await bootReady();
    server(1000);
    tsFacePartner(1100);
    H.calls = [];
    tsPressTrade(1200);
    await flush();
    expect(tsCalls(), 'precondition: the open was sent').toHaveLength(1);
    press('KeyM', 1300);
    expect(stackNow(), 'precondition: the menu is open').toEqual([
      WORLD_FRAME,
      screenFrame('menuView'),
    ]);

    opts.store.reconcileTradeSessionsFromView([tsSession(81n, H.identity, OTHER_IDENTITY)]);
    server(1400);
    frame(1450);
    expect(stackNow(), 'the row opened nothing over the menu').toEqual([
      WORLD_FRAME,
      screenFrame('menuView'),
    ]);
    expect(tsShown(tsRoot()), 'the editor is not displayed').toBe(false);

    press('Escape', 1500);
    server(1600);
    frame(1650);
    tsExpectNoEditor('closing the menu opens nothing later');

    tsPressTrade(1700);
    await flush();
    expect(tsCalls(), 'control: the existing session needs no reducer').toHaveLength(1);
    tsExpectEditorOn(81n, 'control: A on Trade');
  });

  it('ts-3.1 (f) no accelerator and no menu row the suite can enumerate ever calls openTradeSession, with two other online players about; A on Trade facing one does', async () => {
    // WRONG IMPL KILLED: a menu leaf or an accelerator (the retired O, a Social row) that starts a
    // session, typically with "the first other player" as partner (both players are online with a
    // character, so a target is always available to such a path).
    await bootReady();
    server(1000);
    tsSeedPlayers();
    opts.store.upsertCharacter(
      {
        entityId: TS_FACED_ENTITY,
        zoneId: 0,
        tileX: 3,
        tileY: 6,
        facing: 'West',
        action: 'Idle',
        moveStartedAtMs: 0n,
        ackedSeq: 0n,
        writtenAtMs: 0n,
        held: false,
      },
      1050,
    );
    server(1050); // no interaction rule yet: A at the world does nothing here
    H.calls = [];
    let t = 1100;
    const toWorld = (label: string): void => {
      for (let i = 0; i < 4 && stackNow().length > 1; i += 1) {
        press('Escape', t);
        t += 10;
      }
      expect(stackNow(), `${label}: back at the bare world`).toEqual([WORLD_FRAME]);
    };
    for (const code of ['KeyU', 'KeyP', 'KeyL', 'KeyB', 'KeyI', 'KeyJ', 'KeyR', 'KeyN', 'KeyC']) {
      press(code, t);
      t += 10;
      await flush();
      if (stackNow().length > 1) {
        press('Enter', t); // A on whatever that key opened
        t += 10;
        await flush();
      }
      toWorld(code);
    }
    const rows = new Set<string>();
    for (let i = 0; i < 12; i += 1) {
      press('KeyM', t);
      t += 10;
      for (let d = 0; d < i; d += 1) {
        press('ArrowDown', t);
        t += 10;
      }
      const row = menuCursorNow();
      if (row !== null) rows.add(row);
      press('Enter', t);
      t += 10;
      await flush();
      if (stackNow().length > 1) {
        press('Enter', t); // one level deeper: A on the first row of what the leaf opened
        t += 10;
        await flush();
      }
      toWorld(`menu row ${row ?? i}`);
    }
    expect(rows.size, 'ANTI-VACUITY: the walk reached several menu rows').toBeGreaterThanOrEqual(5);
    expect(tsCalls(), 'no menu or accelerator path sent a trade reducer').toEqual([]);

    tsFacePartner(t);
    tsPressTrade(t + 10);
    await flush();
    expect(
      tsCalls().map((c) => c.name),
      'control: face to face, A on Trade sends it',
    ).toEqual(['openTradeSession']);
  });

  it('ts-3.3 from the booted editor, Confirm (row, prompt, Yes) sends confirmTradeSession with the session id and the revision data-revision shows AFTER a partner edit moved it, and the "offer changed" notice is on screen after that edit', async () => {
    // WRONG IMPL KILLED: the revision cached when the editor opened (3) sent after the partner's
    // edit moved it to 4 (the server refuses a stale confirm: the player can never confirm); a
    // `data-revision` that never repaints; no "offer changed" notice after the edit; a row A that
    // sends at once (no prompt); a prompt Yes wired to cancelTradeSession.
    await bootReady();
    server(1000);
    opts.store.reconcileTradeSessionsFromView([
      tsSession(95n, H.identity, OTHER_IDENTITY, { revision: 3n }),
    ]);
    tsFacePartner(1100);
    tsPressTrade(1200);
    await flush();
    tsExpectEditorOn(95n, 'precondition');
    expect(tsRoot().getAttribute('data-revision'), 'precondition: revision 3 shown').toBe('3');
    const notice = (): HTMLElement | null => document.getElementById('tradesession-notice');
    expect(
      tsShown(notice()) && (notice()?.textContent ?? '') !== '',
      'precondition: no notice at open',
    ).toBe(false);

    opts.store.reconcileTradeSessionsFromView([
      tsSession(95n, H.identity, OTHER_IDENTITY, {
        revision: 4n,
        partnerOffer: { monsterIds: [], items: [], currency: 25n, cards: [] },
      }),
    ]);
    server(1300);
    frame(1350);
    expect(tsRoot().getAttribute('data-revision'), 'the editor shows the new revision').toBe('4');
    expect(tsShown(notice()), 'the notice is on screen').toBe(true);
    expect(notice()?.textContent, 'with the "offer changed" text').toBe(TS_CHANGED);

    H.calls = [];
    let t = 1400;
    for (let i = 0; i < 8 && tsSelected('tradesession-rows') !== 'confirm'; i += 1) {
      press('ArrowDown', t);
      t += 20;
    }
    expect(tsSelected('tradesession-rows'), 'precondition: the cursor reached Confirm').toBe(
      'confirm',
    );
    press('Enter', t);
    t += 20;
    await flush();
    expect(tsCalls(), 'A on the row only asks').toEqual([]);
    expect(tsShown(document.getElementById('tradesession-prompt')), 'the prompt is shown').toBe(
      true,
    );
    expect(tsSelected('tradesession-confirm'), 'on No').toBe('no');
    press('ArrowUp', t);
    t += 20;
    expect(tsSelected('tradesession-confirm'), 'the flip lands on Yes').toBe('yes');
    press('Enter', t);
    await flush();
    expect(tsCalls(), 'Yes sends the confirm with the DISPLAYED revision').toEqual([
      { name: 'confirmTradeSession', args: { sessionId: 95n, revision: 4n } },
    ]);
  });

  it('ts-3.6 the open editor`s session leaving my_trade_session closes the frame back to the world, drops its Social › Trades row and toasts "Trade closed." exactly once; two sessions leaving in one batch toast once; the first hydrated batch and a reconnect toast nothing', async () => {
    // WRONG IMPL KILLED: an editor left open on a vanished session (or closed by hiding the view
    // behind the stack's back: the stack keeps the frame); Social › Trades still listing the row; a
    // toast per closed session (two in one batch); a toast on every batch after the close; a toast
    // on the first hydrated batch or after a reconnect (a "known" set not reset by onReconnect
    // treats the wiped store as every session closing); a close listener that stops running after a
    // reconnect (the control at the end).
    TS3.toastShows.length = 0;
    await bootReady();
    server(1000);
    frame(1050);
    expect(tsClosedShows(), 'the first hydrated batch with no sessions toasts nothing').toBe(0);

    const socialVms: unknown[] = [];
    const realSocial = H.adapters.social as { viewModel: (ctx: unknown) => unknown };
    swapAdapter('social', {
      ...realSocial,
      viewModel: (ctx: unknown) => {
        const vm = realSocial.viewModel(ctx);
        socialVms.push(vm);
        return vm;
      },
    });
    const sessionRowKeys = (): string[] =>
      (
        (socialVms.at(-1) as { trades?: ReadonlyArray<{ key?: unknown }> } | undefined)?.trades ??
        []
      )
        .map((r) => String(r.key))
        .filter((k) => k.startsWith('session-'));

    opts.store.reconcileTradeSessionsFromView([tsSession(85n, H.identity, OTHER_IDENTITY)]);
    tsFacePartner(1100);
    press('KeyU', 1200);
    expect(stackNow(), 'precondition: U opened Social').toEqual(SOCIAL_OVER_MENU);
    expect(sessionRowKeys(), 'precondition: Social › Trades lists the session').toEqual([
      'session-85',
    ]);
    press('Escape', 1300);
    expect(stackNow(), 'precondition: Start closed Social').toEqual([WORLD_FRAME]);
    tsPressTrade(1400);
    await flush();
    tsExpectEditorOn(85n, 'precondition');
    expect(tsClosedShows(), 'precondition: no close toast yet').toBe(0);

    opts.store.reconcileTradeSessionsFromView([]);
    server(1500);
    frame(1550);
    tsExpectNoEditor('the session left: the editor closed through the stack');
    expect(toastText(), 'the toast reads the closed notice').toBe(TS_CLOSED);
    expect(tsClosedShows(), 'exactly one close toast').toBe(1);
    server(1600);
    frame(1650);
    expect(tsClosedShows(), 'a later batch toasts no more').toBe(1);
    press('KeyU', 1700);
    expect(stackNow(), 'precondition: U opened Social again').toEqual(SOCIAL_OVER_MENU);
    expect(sessionRowKeys(), 'Social › Trades lists no row for it').toEqual([]);
    press('Escape', 1800);

    // Two sessions leave in one batch: one toast.
    opts.store.reconcileTradeSessionsFromView([
      tsSession(86n, H.identity, OTHER_IDENTITY),
      tsSession(87n, TS_THIRD, H.identity),
    ]);
    server(1900);
    expect(tsClosedShows(), 'precondition: arriving toasts nothing').toBe(1);
    opts.store.reconcileTradeSessionsFromView([]);
    server(2000);
    expect(tsClosedShows(), 'two sessions leaving in one batch toast once').toBe(2);

    // A reconnect wipes the store: nothing is toasted for the sessions it lost.
    opts.store.reconcileTradeSessionsFromView([tsSession(88n, H.identity, OTHER_IDENTITY)]);
    server(2100);
    opts.onReconnect(H.identity);
    opts.store.reconcileTradeSessionsFromView([]);
    opts.onReady(H.identity);
    server(2200);
    server(2300);
    frame(2350);
    expect(tsClosedShows(), 'no toast after a reconnect wiped the store').toBe(2);

    // Control: the close listener still runs after the reconnect.
    opts.store.reconcileTradeSessionsFromView([tsSession(89n, H.identity, OTHER_IDENTITY)]);
    server(2400);
    opts.store.reconcileTradeSessionsFromView([]);
    server(2500);
    expect(tsClosedShows(), 'control: a session closing after the reconnect toasts once').toBe(3);
  });

  it('ts-3.4 a click on the booted editor`s #tradepropose-submit Close button closes the frame back to the bare world and calls NO reducer; a second open works again', async () => {
    // WRONG IMPL KILLED: a dead Close button (main.ts never wires onClose: the editor stays open);
    // a Close that cancels the session (cancelTradeSession, or any trade reducer, sent); a close
    // that only hides the view and leaves the frame on the stack (the next input routes to an
    // invisible editor); a close that leaves the root displayed; a close that breaks the next
    // open (the frame cannot be pushed again).
    await bootReady();
    server(1000);
    opts.store.reconcileTradeSessionsFromView([tsSession(96n, H.identity, OTHER_IDENTITY)]);
    tsFacePartner(1100);
    tsPressTrade(1200);
    await flush();
    tsExpectEditorOn(96n, 'precondition');
    const button = document.getElementById('tradepropose-submit');
    expect(button, 'precondition: the Close button is in the booted editor').not.toBeNull();
    expect(tsRoot().contains(button), 'precondition: inside #tradepropose-overlay').toBe(true);
    H.calls = [];

    button?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await flush();
    frame(1300);
    server(1350);
    tsExpectNoEditor('the Close click closed the editor');
    expect(
      H.calls.filter((c) => /trade/i.test(c.name)).map((c) => c.name),
      'no session reducer and no legacy trade reducer was called',
    ).toEqual([]);
    expect(tsCalls(), 'none of the watched trade reducers').toEqual([]);

    tsPressTrade(1400);
    await flush();
    tsExpectEditorOn(96n, 'a second open works again');
    expect(tsCalls(), 'the existing session needs no reducer to reopen').toEqual([]);
  });

  it('ts-3.6 the editor stays on ITS session: another session the viewer is in leaving (in a batch) keeps the editor open on its own session with exactly one "Trade closed." toast; its own session leaving then closes it', async () => {
    // RED REASON: the editor is closed whenever ANY of the viewer's sessions closes.
    // WRONG IMPL KILLED: closing the editor on any closed id (Ivy's 98 leaving tears down the
    // editor on Zed's 97); no toast for a session that is not the open one; a toast per frame.
    TS3.toastShows.length = 0;
    await bootReady();
    server(1000);
    opts.store.reconcileTradeSessionsFromView([
      tsSession(98n, TS_THIRD, H.identity),
      tsSession(97n, H.identity, OTHER_IDENTITY),
    ]);
    tsFacePartner(1100);
    frame(1150);
    tsExpectNoEditor('precondition: no session opened a frame on its own');
    H.calls = [];
    tsPressTrade(1200);
    await flush();
    tsExpectEditorOn(97n, 'precondition: the editor on Zed`s session');
    expect(tsCalls(), 'precondition: the existing session needs no reducer').toEqual([]);

    opts.store.reconcileTradeSessionsFromView([tsSession(97n, H.identity, OTHER_IDENTITY)]);
    server(1300);
    frame(1350);
    tsExpectEditorOn(97n, 'another session left: the editor stays on its own');
    expect(tsClosedShows(), 'exactly one close toast for the session that left').toBe(1);
    server(1400);
    frame(1450);
    tsExpectEditorOn(97n, 'and on the next batch');
    expect(tsClosedShows(), 'and no more toasts').toBe(1);

    opts.store.reconcileTradeSessionsFromView([]);
    server(1500);
    frame(1550);
    tsExpectNoEditor('its own session left: the editor closed');
    expect(tsClosedShows(), 'its own close toasts once').toBe(2);
  });

  it('ts-3.1 a pending face-to-face open to Zed plus an INCOMING session Zed opened, arriving while it is pending, opens no frame', async () => {
    // RED REASON: the pending open is matched against a session with Zed in either orientation.
    // WRONG IMPL KILLED: `sessionWith` where `openedSessionWith` is needed for the pending open (Zed's
    // own request pops the editor open over the world, unasked, as if it answered the viewer's
    // open).
    await bootReady();
    server(1000);
    tsFacePartner(1100);
    H.calls = [];
    tsPressTrade(1200);
    await flush();
    expect(
      tsCalls().map((c) => c.name),
      'precondition: the open was sent',
    ).toEqual(['openTradeSession']);
    tsExpectNoEditor('precondition: nothing open yet');

    opts.store.reconcileTradeSessionsFromView([tsSession(99n, OTHER_IDENTITY, H.identity)]);
    server(1300);
    frame(1350);
    expect(
      opts.store.allTradeSessions().map((s) => s.sessionId),
      'precondition: Zed`s session is in the store',
    ).toEqual([99n]);
    tsExpectNoEditor('the incoming session opened no frame');
    server(1400);
    frame(1450);
    tsExpectNoEditor('nor on a later batch');
    expect(tsCalls(), 'and nothing more was sent').toHaveLength(1);
  });

  it('ts-3.1 the opener`s row arriving while a WORLD SHEET is open (the faced player`s picker) opens no frame over it and leaves the sheet as it was', async () => {
    // RED REASON: the pending open's row opens the editor whenever the STACK is the bare world, and
    // a world sheet is not a frame: the editor pops up over (and under the focus of) the sheet.
    // WRONG IMPL KILLED: an auto-open gated on the stack alone (the sheet is ignored); an auto-open
    // that closes the sheet first; a sheet whose cursor is reset by the batch.
    await bootReady();
    server(1000);
    tsFacePartner(1100);
    H.calls = [];
    tsPressTrade(1200);
    await flush();
    expect(tsCalls(), 'precondition: the open was sent').toHaveLength(1);
    const sheetRows = (): number =>
      document.querySelectorAll('#interact-prompt [role="option"]').length;
    const sheetCursor = (): string | null =>
      document
        .querySelector('#interact-prompt [role="option"][aria-selected="true"]')
        ?.getAttribute('data-nav-key') ?? null;
    press('Enter', 1300); // A on the faced player again: the picker
    frame(1310);
    expect(sheetRows(), 'precondition: the picker is up').toBeGreaterThan(0);
    expect(tsShown(document.getElementById('interact-prompt')), 'precondition: shown').toBe(true);
    const cursorBefore = sheetCursor();
    expect(cursorBefore, 'precondition: the picker has a cursor').not.toBeNull();
    tsExpectNoEditor('precondition: no editor');

    opts.store.reconcileTradeSessionsFromView([tsSession(83n, H.identity, OTHER_IDENTITY)]);
    server(1400);
    frame(1450);
    tsExpectNoEditor('the row opened no frame over the sheet');
    expect(tsShown(document.getElementById('interact-prompt')), 'the sheet is still up').toBe(true);
    expect(sheetRows(), 'with its rows').toBeGreaterThan(0);
    expect(sheetCursor(), 'and its cursor where it was').toBe(cursorBefore);
    expect(tsCalls(), 'and nothing more was sent').toHaveLength(1);
  });

  it('ts-3.1 a crossed open: openTradeSession REJECTS while a session Zed opened is already in the store, and the editor opens on that session over the bare world', async () => {
    // RED REASON: a rejected open only toasts and clears the pending state, so the player who asked
    // to trade with Zed is left at the world with Zed's request waiting.
    // WRONG IMPL KILLED: a rejection that ignores the store (no editor: the crossed case is lost);
    // an editor opened on the wrong session (Ivy's 76 is listed first); a reducer sent to recover
    // (a second openTradeSession, or a cancel); the editor opened before the rejection (case above).
    await bootReady();
    server(1000);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    tsFacePartner(1100);
    H.calls = [];
    let rejectOpen: (e: Error) => void = () => undefined;
    const pending = new Promise<void>((_resolve, reject) => {
      rejectOpen = reject;
    });
    pending.catch(() => undefined);
    H.gate = pending;
    tsPressTrade(1200);
    await flush();
    H.gate = null;
    expect(
      tsCalls().map((c) => c.name),
      'precondition: the open was sent',
    ).toEqual(['openTradeSession']);

    // Zed opened his own session first: it lands while the viewer's open is still in flight.
    opts.store.reconcileTradeSessionsFromView([
      tsSession(76n, TS_THIRD, H.identity),
      tsSession(77n, OTHER_IDENTITY, H.identity),
    ]);
    server(1300);
    frame(1350);
    tsExpectNoEditor('precondition: the crossed row alone opens nothing while the open is pending');

    rejectOpen(new Error('zz-already-in-a-session'));
    await flush();
    await flush();
    frame(1400);
    server(1450);
    frame(1500);
    tsExpectEditorOn(77n, 'the rejected open lands on the existing session with Zed');
    expect(tsCalls(), 'no recovery reducer was sent').toHaveLength(1);
  });
});

// ==========================================================================================
// ts-4: a confirmed session side locks its monsters out of a challenge; the `__mrTrade` DEV hook
// ==========================================================================================
//
// Same harness. The challenge is the real `challenge` Command, issued by a stand-in main-menu
// adapter on LB (the world action sheet's Yes issues the same Command), and read at the stubbed
// `challengePvp` reducer: the ids `dispatch` commits are `eligibleChallengeIds()`, which reads
// `tradedIds()`.

describe('main.ts session locks and __mrTrade (runtime, ts-4)', { sequential: true }, () => {
  afterEach(teardownBoot);

  it('ts-4.7 a monster on the player`s CONFIRMED session side is never committed to a challenge while the other party monster is; the same side unconfirmed (the partner confirmed) commits both', async () => {
    // WRONG IMPL KILLED: `tradedIds()` without the `lockedSessionMonsterIds(...)` spread (the
    // confirmed-locked monster is committed to `challengePvp`, which the server refuses: the
    // player can never challenge while a confirmed trade waits); a lock read off EITHER side's
    // mark (the partner's confirm would lock the player's monster in the control); a lock that
    // ignores the confirm (an unconfirmed offer would already withhold it: lock-at-confirm).
    await bootReady();
    server(1000);
    const LOCKED = 201n;
    const FREE = 202n;
    // Slot order puts the locked monster FIRST, so a size-1 pick shows which one was dropped.
    opts.store.upsertMonster(monster(LOCKED, 0));
    opts.store.upsertMonster(monster(FREE, 1));
    const mySide: StoreTradeSession['openerOffer'] = {
      monsterIds: [LOCKED],
      items: [],
      currency: 0n,
      cards: [],
    };
    const withMySide = (confirmed: boolean): StoreTradeSession =>
      tsSession(301n, H.identity, OTHER_IDENTITY, {
        openerOffer: mySide,
        openerConfirmed: confirmed,
        partnerConfirmed: true,
      });
    const issue: { command: unknown } = { command: undefined };
    swapAdapter('menuView', commandAdapter(issue));
    /** The `partyIds` of every `challengePvp` one challenge of `partySize` sent. */
    const committed = async (partySize: number, t: number): Promise<unknown[]> => {
      H.calls = [];
      issue.command = { kind: 'challenge', targetIdentity: OTHER_IDENTITY, partySize };
      await pageUp(t);
      return H.calls
        .filter((c) => c.name === 'challengePvp')
        .map((c) => (c.args as { partyIds?: unknown }).partyIds);
    };

    // Control: my side holds LOCKED but is NOT confirmed (only the partner's is): both are offered.
    opts.store.reconcileTradeSessionsFromView([withMySide(false)]);
    server(1100);
    openMenuAtWorld(1200);
    expect(await committed(2, 1300), 'unconfirmed: a size-2 challenge commits both').toEqual([
      [LOCKED, FREE],
    ]);
    expect(await committed(1, 1400), 'unconfirmed: a size-1 challenge commits LOCKED').toEqual([
      [LOCKED],
    ]);
    press('Escape', 1500);
    expect(stackNow(), 'precondition: Escape closed the menu').toEqual([{ kind: 'world' }]);

    // My side confirmed: LOCKED is locked, FREE is still offered.
    opts.store.reconcileTradeSessionsFromView([withMySide(true)]);
    server(1600);
    openMenuAtWorld(1700);
    expect(await committed(1, 1800), 'confirmed: a size-1 challenge commits FREE only').toEqual([
      [FREE],
    ]);
    expect(
      await committed(2, 1900),
      'confirmed: one eligible monster, so a size-2 challenge sends nothing',
    ).toEqual([]);
  });

  it('ts-4.7 a monster on the player`s CONFIRMED side as the session PARTNER is never committed to a challenge; the partner side unconfirmed (the opener confirmed) commits it', async () => {
    // WRONG IMPL KILLED: a lock that reads only the opener's side (`openerConfirmed` and
    // `openerOffer`), so the partner's confirmed monster is committed to `challengePvp` and the
    // server refuses the challenge; a lock that reads the viewer's offer but the OTHER party's
    // confirm flag (the opener's confirm locks the partner's monster in the control); a lock that
    // ignores the confirm. FREE sits on no session side and is offered in every stage.
    await bootReady();
    server(1000);
    const LOCKED = 211n;
    const FREE = 212n;
    // Slot order puts the locked monster FIRST, so a size-1 pick shows which one was dropped.
    opts.store.upsertMonster(monster(LOCKED, 0));
    opts.store.upsertMonster(monster(FREE, 1));
    const mySide: StoreTradeSession['partnerOffer'] = {
      monsterIds: [LOCKED],
      items: [],
      currency: 0n,
      cards: [],
    };
    /** The other player opened the session; the booted player is its partner. */
    const asPartner = (partnerConfirmed: boolean, openerConfirmed: boolean): StoreTradeSession =>
      tsSession(311n, OTHER_IDENTITY, H.identity, {
        partnerOffer: mySide,
        partnerConfirmed,
        openerConfirmed,
      });
    const issue: { command: unknown } = { command: undefined };
    swapAdapter('menuView', commandAdapter(issue));
    /** The `partyIds` of every `challengePvp` one challenge of `partySize` sent. */
    const committed = async (partySize: number, t: number): Promise<unknown[]> => {
      H.calls = [];
      issue.command = { kind: 'challenge', targetIdentity: OTHER_IDENTITY, partySize };
      await pageUp(t);
      return H.calls
        .filter((c) => c.name === 'challengePvp')
        .map((c) => (c.args as { partyIds?: unknown }).partyIds);
    };

    // Control: my (partner) side holds LOCKED unconfirmed; only the opener confirmed. Both offered.
    opts.store.reconcileTradeSessionsFromView([asPartner(false, true)]);
    server(1100);
    openMenuAtWorld(1200);
    expect(
      await committed(2, 1300),
      'partner side unconfirmed: a size-2 challenge commits both',
    ).toEqual([[LOCKED, FREE]]);
    expect(
      await committed(1, 1400),
      'partner side unconfirmed: a size-1 challenge commits LOCKED',
    ).toEqual([[LOCKED]]);
    press('Escape', 1500);
    expect(stackNow(), 'precondition: Escape closed the menu').toEqual([{ kind: 'world' }]);

    // My (partner) side confirmed, the opener's not: LOCKED is withheld, FREE is still offered.
    opts.store.reconcileTradeSessionsFromView([asPartner(true, false)]);
    server(1600);
    openMenuAtWorld(1700);
    expect(
      await committed(1, 1800),
      'partner side confirmed: a size-1 challenge commits FREE only',
    ).toEqual([[FREE]]);
    expect(
      await committed(2, 1900),
      'partner side confirmed: one eligible monster, so a size-2 challenge sends nothing',
    ).toEqual([]);
  });

  it('ts-4.4 window.__mrTrade has exactly six own members (allPlayers, mySessions and the four session reducers); each sends its own reducer with exactly its arguments and no legacy reducer is reachable', async () => {
    // WRONG IMPL KILLED: a hook that carries `proposeTrade`, `respondTrade`, `confirmTrade`,
    // `cancelTrade` or `allTradeOffers` (enumerable, non-enumerable via defineProperty, or on its
    // prototype); a session member dropped or renamed; two session members swapped onto each
    // other's reducer; an id or revision passed as a Number (the 2^60 + n ids lose precision) or
    // left a string; `setTradeOffer` dropping or zeroing a field; a member that does not hand the
    // reducer's promise back; `mySessions` listing a session the booted player is not in;
    // `allPlayers` reading anything but the store. The hook is deleted before the import, so what
    // is read is THIS boot's assignment (the DEV gate is on in this harness: `stackNow` reads the
    // `__game` hook assigned beside it).
    type Hook = Record<string, unknown>;
    await bootReady(() => {
      delete (window as unknown as { __mrTrade?: Hook }).__mrTrade;
    });
    server(1000);
    const hook = (window as unknown as { __mrTrade?: Hook }).__mrTrade;
    expect(hook, 'the DEV hook is assigned by this boot').toBeDefined();
    if (hook === undefined) return;
    const expected = [
      'allPlayers',
      'cancelTradeSession',
      'confirmTradeSession',
      'mySessions',
      'openTradeSession',
      'setTradeOffer',
    ];
    expect(
      Object.getOwnPropertyNames(hook).sort(),
      'exactly six own members, enumerable or not',
    ).toEqual(expected);
    expect(Object.keys(hook).sort(), 'every member is enumerable').toEqual(expected);
    const ownKeys = Reflect.ownKeys(hook);
    expect(
      ownKeys.filter((key) => typeof key === 'symbol'),
      'no symbol-keyed member is on the hook',
    ).toEqual([]);
    expect(
      ownKeys.map((key) => String(key)).sort(),
      'exactly six own keys, strings and symbols together',
    ).toEqual(expected);
    expect(
      Object.getPrototypeOf(hook),
      'the hook inherits from Object.prototype and nothing in between',
    ).toBe(Object.prototype);
    for (const name of expected) {
      expect(typeof hook[name], `${name} is a function`).toBe('function');
    }
    const LEGACY = [
      'proposeTrade',
      'respondTrade',
      'confirmTrade',
      'cancelTrade',
      'allTradeOffers',
    ];
    for (const name of LEGACY) {
      expect(hook[name], `${name} reads undefined through the hook`).toBeUndefined();
      expect(Reflect.has(hook, name), `${name} is not on the hook or its prototype`).toBe(false);
    }

    // The reads: this boot's store, the booted player's sessions only.
    tsSeedPlayers();
    const BIG = 2n ** 60n;
    opts.store.reconcileTradeSessionsFromView([
      tsSession(BIG + 55n, H.identity, OTHER_IDENTITY, {
        openerOffer: { monsterIds: [BIG + 7n], items: [], currency: 40n, cards: [] },
        partnerConfirmed: true,
        revision: 4n,
      }),
      tsSession(BIG + 56n, OTHER_IDENTITY, TS_THIRD),
    ]);
    server(1100);
    const call = (name: string, ...args: unknown[]): unknown =>
      (hook[name] as (...a: unknown[]) => unknown)(...args);
    const byIdentity = (a: { identity: string }, b: { identity: string }): number =>
      a.identity < b.identity ? -1 : a.identity > b.identity ? 1 : 0;
    expect(
      [...(call('allPlayers') as Array<{ identity: string }>)].sort(byIdentity),
      'allPlayers reads this boot`s store, identity and name only',
    ).toEqual(
      [
        { identity: H.identity, name: 'P' },
        { identity: OTHER_IDENTITY, name: 'Zed' },
        { identity: TS_THIRD, name: 'Ivy' },
      ].sort(byIdentity),
    );
    expect(call('mySessions'), 'mySessions maps the booted player`s session only').toEqual([
      {
        sessionId: (BIG + 55n).toString(),
        opener: H.identity,
        partner: OTHER_IDENTITY,
        revision: '4',
        openerConfirmed: false,
        partnerConfirmed: true,
        openerOffer: { monsterIds: [(BIG + 7n).toString()], items: [], currency: '40' },
        partnerOffer: { monsterIds: [], items: [], currency: '0' },
      },
    ]);

    // The sends: one reducer per member, each with distinct values, in call order.
    H.calls = [];
    const sent = [
      call('openTradeSession', TS_THIRD),
      call('setTradeOffer', (BIG + 61n).toString(), {
        monsterIds: [(BIG + 7n).toString(), (BIG + 9n).toString()],
        items: [{ itemId: 3, qty: 2 }],
        currency: (BIG + 40n).toString(),
      }),
      call('confirmTradeSession', (BIG + 62n).toString(), (BIG + 5n).toString()),
      call('cancelTradeSession', (BIG + 63n).toString()),
    ];
    for (const p of sent) {
      expect(p, 'each member hands the reducer`s promise back').toBeInstanceOf(Promise);
      await p;
    }
    expect(H.calls, 'each member sent exactly its reducer with exactly its arguments').toEqual([
      { name: 'openTradeSession', args: { partner: new Identity(TS_THIRD) } },
      {
        name: 'setTradeOffer',
        args: {
          sessionId: BIG + 61n,
          monsterIds: [BIG + 7n, BIG + 9n],
          items: [{ itemId: 3, qty: 2 }],
          currency: BIG + 40n,
        },
      },
      { name: 'confirmTradeSession', args: { sessionId: BIG + 62n, revision: BIG + 5n } },
      { name: 'cancelTradeSession', args: { sessionId: BIG + 63n } },
    ]);
    const openArgs = H.calls[0]?.args as { partner?: Identity } | undefined;
    expect(openArgs?.partner?.toHexString(), 'the partner is the identity handed in').toBe(
      new Identity(TS_THIRD).toHexString(),
    );
    expect(
      H.calls.filter((c) => LEGACY.includes(c.name)),
      'no legacy reducer was called by any member',
    ).toEqual([]);
  });

  it.each([
    { wiring: 'onReconnect' as const },
    { wiring: 'onReady' as const },
  ])('TS4-RESET-PENDING-OPEN after the identity changes through $wiring alone, a session with the partner of the previous identity`s unanswered Trade request opens no editor, and the bound session id reads null', async ({
    wiring,
  }) => {
    // WRONG IMPL KILLED: `resetTradeSessionState()` without `pendingTradeOpen = null` (the previous
    // identity's unanswered face-to-face Trade to Zed pops the editor open on the NEW identity's
    // session with Zed, unasked); `resetTradeSessionState()` without `boundTradeSessionId = null`
    // (the screen context keeps reading the previous identity's session id); the reset called from
    // only one of the two identity-change callbacks (each row fires ONE of them). The control
    // before the change proves the same arrival opens the editor while the identity holds, and
    // that closing the editor keeps the bound id, so the null after the change is the reset's.
    const OLD_IDENTITY = H.identity;
    const NEW_IDENTITY = 'ee'.repeat(32);
    try {
      await bootReady();
      server(1000);
      // The main menu's stand-in issues `openTradeEditor` on LB and records the screen context it
      // is handed: its getters read the live bound ids.
      const issue: { command: unknown } = { command: { kind: 'openTradeEditor', sessionId: 95n } };
      let seen: { readonly tradeSessionId: unknown } | undefined;
      swapAdapter('menuView', {
        ...(commandAdapter(issue) as Record<string, unknown>),
        viewModel: (ctx: unknown) => {
          seen = ctx as { readonly tradeSessionId: unknown };
          return undefined;
        },
      });
      const boundId = (): unknown => {
        if (seen === undefined) throw new Error('the menu was never handed a screen context');
        return seen.tradeSessionId;
      };
      const toWorld = (label: string, t: number): void => {
        for (let i = 0; i < 4 && stackNow().length > 1; i += 1) press('Escape', t + i * 10);
        expect(stackNow(), `${label}: back at the bare world`).toEqual([WORLD_FRAME]);
      };
      const ivy = tsSession(95n, TS_THIRD, H.identity);
      opts.store.reconcileTradeSessionsFromView([ivy]);
      tsFacePartner(1100);
      frame(1150);
      tsExpectNoEditor('precondition: Ivy`s incoming session opened no frame');

      // Control: with the identity unchanged, the opener's row with Zed arriving after A on Trade
      // opens the editor on it.
      H.calls = [];
      tsPressTrade(1200);
      await flush();
      expect(
        tsCalls().map((c) => c.name),
        'control: A on Trade sends the open',
      ).toEqual(['openTradeSession']);
      tsExpectNoEditor('control: nothing open before the row');
      opts.store.reconcileTradeSessionsFromView([ivy, tsSession(96n, H.identity, OTHER_IDENTITY)]);
      server(1300);
      frame(1350);
      tsExpectEditorOn(96n, 'control: the row arriving within the wait opens the editor');
      toWorld('control', 1400);
      opts.store.reconcileTradeSessionsFromView([ivy]);
      server(1500);
      frame(1550);
      tsExpectNoEditor('precondition: the session with Zed left');

      // The editor is bound to Ivy's session, then closed: the bound id stays.
      openMenuAtWorld(1600);
      await pageUp(1650);
      expect(stackNow().at(-1), 'precondition: the editor is the top frame').toEqual(
        screenFrame('tradeSessionView'),
      );
      expect(tsRoot().getAttribute('data-session-id'), 'precondition: on Ivy`s session').toBe('95');
      expect(boundId(), 'control: the context reads the bound session').toBe(95n);
      toWorld('precondition', 1700);
      expect(boundId(), 'control: closing the editor keeps the bound session').toBe(95n);

      // The previous identity asks Zed to trade; no row arrives for it.
      server(1800);
      H.calls = [];
      tsPressTrade(1900);
      await flush();
      expect(
        tsCalls().map((c) => c.name),
        'precondition: the previous identity`s open was sent',
      ).toEqual(['openTradeSession']);
      server(2000);
      frame(2050);
      tsExpectNoEditor('precondition: no row, no editor');

      // The identity changes through ONE callback; the new identity opened a session with Zed,
      // arriving well within the wait of the previous identity's request.
      H.identity = NEW_IDENTITY;
      if (wiring === 'onReconnect') opts.onReconnect(NEW_IDENTITY);
      opts.store.reconcileTradeSessionsFromView([tsSession(97n, NEW_IDENTITY, OTHER_IDENTITY)]);
      if (wiring === 'onReady') opts.onReady(NEW_IDENTITY);
      server(2100);
      frame(2150);
      await flush();
      frame(2200);
      expect(
        opts.store.allTradeSessions().map((s) => [s.sessionId, s.opener, s.partner]),
        'fixture: the store holds the new identity`s session with Zed',
      ).toEqual([[97n, NEW_IDENTITY, OTHER_IDENTITY]]);
      tsExpectNoEditor('the new identity`s session with Zed opens no editor');
      expect(boundId(), 'the bound session id reads null after the identity change').toBeNull();
      expect(tsCalls(), 'and nothing more was sent').toHaveLength(1);
    } finally {
      H.identity = OLD_IDENTITY;
    }
  });
});

// --- ts-6b-7: the server-time estimate and the results drain (ts-6b-7.2, ts-6b-7.3) -------------------
//
// Fixtures: a WILD battle (own unit 61 on side A, the wild 62 on side B, 61 waiting) whose transcript
// the tests write row by row; the bt-12 B / bt-15 B helpers build every store row. The shell is the REAL
// class here. Playback caps (presentation.ts CAPS): Executed 400 ms (a Ko joins its beat), BattleEnd
// 3000 ms, so the Finished batch below plays 3400 ms from its receipt; the device frame clock is
// `clock.t` (performance.now), the wall clock `Date.now` is spied where a test needs it.

/** A transcript row with an arbitrary payload (the three payloads below are not in the bt-12 helpers). */
function ts7Event(battleId: bigint, seq: number, payload: unknown): StoreBattleEvent {
  return {
    eventId: battleId * 100n + BigInt(seq),
    battleId,
    seq,
    round: 1,
    payload,
  } as unknown as StoreBattleEvent;
}
const ts7Executed = (battleId: bigint, seq: number): StoreBattleEvent =>
  ts7Event(battleId, seq, {
    tag: 'Executed',
    value: {
      attacker: 61,
      skillId: 7,
      results: [
        {
          unit: 62,
          hit: true,
          damage: 12,
          effectiveness: undefined,
          flank: false,
          guard: false,
          ko: true,
        },
      ],
    },
  });
const ts7Ko = (battleId: bigint, seq: number): StoreBattleEvent =>
  ts7Event(battleId, seq, { tag: 'Ko', value: { unit: 62 } });

/** The wild battle's row: unit 61 waiting (Active) or the battle Finished. */
const ts7Row = (battleId: bigint, phase: 'Active' | 'Finished'): StoreTacticalBattle =>
  bt12bTactical(battleId, 'Wild', {
    initiative: [62, 61],
    turnIdx: 1,
    turnState: phase === 'Finished' ? { kind: 'NotActive' } : { kind: 'Waiting', unitId: 61 },
    tiePrioritySide: 'A',
    phase,
  });

/** An Active wild battle (monster `P` on side A) whose transcript so far is `history`. */
function ts7SeedWild(battleId: bigint, P: bigint, history: readonly StoreBattleEvent[]): void {
  opts.store.upsertMonster(bt12Monster(P, 0));
  opts.store.upsertBattle(bt12bAnchor(battleId, 'Ongoing', [P]));
  opts.store.reconcileBattleUnitsFromView([
    bt12bUnit(battleId, 61, {
      owner: H.identity,
      monsterId: P,
      side: 'A',
      slot: 0,
      x: 1,
      y: 1,
    }),
    bt12bUnit(battleId, 62, {
      owner: null,
      monsterId: null,
      side: 'B',
      slot: 0,
      x: 5,
      y: 4,
      wild: 0,
    }),
  ]);
  opts.store.reconcileTacticalBattlesFromView([ts7Row(battleId, 'Active')]);
  opts.store.reconcileBattleEventsFromView([...history]);
}

/** The ONE batch that turns the battle Finished (won by side A) and carries the whole transcript. */
function ts7Finish(
  battleId: bigint,
  P: bigint,
  transcript: readonly StoreBattleEvent[],
  t: number,
): void {
  opts.store.upsertBattle(bt12bAnchor(battleId, 'SideAWins', [P]));
  opts.store.reconcileTacticalBattlesFromView([ts7Row(battleId, 'Finished')]);
  opts.store.reconcileBattleEventsFromView([...transcript]);
  server(t);
}

/** The battle's rows leave the store (a clean slate for the next case). */
function ts7Clear(battleId: bigint, t: number): void {
  opts.store.removeBattle(battleId);
  opts.store.reconcileTacticalBattlesFromView([]);
  opts.store.reconcileBattleUnitsFromView([]);
  opts.store.reconcileBattleEventsFromView([]);
  opts.store.reconcileBattleClocksFromView([]);
  server(t);
}

const ts7Playing = (): boolean =>
  bt12bShell()?.classList.contains('tactics-battle--playing') === true;

/** Every write to #a11y-live from now on: a MutationObserver drained synchronously by `collect()`. */
function ts7WriteLog(): { readonly writes: string[]; readonly collect: () => void } {
  const writes: string[] = [];
  const el = document.getElementById('a11y-live');
  const obs = new MutationObserver(() => undefined);
  if (el !== null) obs.observe(el, { childList: true, characterData: true, subtree: true });
  const collect = (): void => {
    for (const r of obs.takeRecords()) {
      if (r.type === 'childList') {
        for (const n of r.addedNodes) writes.push(n.textContent ?? '');
      } else writes.push(r.target.textContent ?? '');
    }
  };
  return { writes, collect };
}

describe('ts-6b-7: the server-time estimate and the results drain', { sequential: true }, () => {
  const saved = { nextInit: T12.nextInit };
  afterEach(() => {
    T12.nextInit = saved.nextInit;
    for (const r of recorded) r.target.removeEventListener(r.type, r.handler, r.options);
    recorded = [];
    while (restorers.length > 0) restorers.pop()?.();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    raf.cb = null;
    H.gate = null;
    H.frozen = false;
    window.history.replaceState(null, '', '/');
    document.body.replaceChildren();
  });

  it('the Still-there countdown and the PvP clock ring both read the server-time estimate, not the raw device clock', async () => {
    // WRONG IMPL KILLED: pumpStillThere / pumpClock handed the raw device clock (the page origin
    // plus performance time, 60 s behind: the wild countdown never shows, the ring reads a window
    // that has not opened) or the wall clock (Date.now, stubbed elsewhere); the estimate fed to only
    // ONE of the two pumps; no observation at all (an estimate that stays the device clock);
    // observing the FIRST sighting's row (a stale windowOpenMs: the countdown would start 200 s off);
    // the observation taken at the wrong batch instant; a PvP phase that keeps the wild phase's 60 s
    // skew instead of the latest window's (the device clock is stepped to 30 s behind between the
    // two phases, and the next window must win).
    await bootReady(pinClockOrigin);
    server(1000);
    vi.spyOn(Date, 'now').mockReturnValue(WALL_ELSEWHERE);
    let t = 1000;
    // The device clock is the page origin plus performance time: each frame and batch runs at the
    // performance time the device reads as `deviceMs`.
    const tick = (deviceMs: number): void => {
      expect(perfAt(deviceMs), 'fixture: the clock runs forward').toBeGreaterThanOrEqual(t);
      t = perfAt(deviceMs);
      frame(t);
    };
    const batchAt = (deviceMs: number): void => {
      expect(perfAt(deviceMs), 'fixture: the clock runs forward').toBeGreaterThanOrEqual(t);
      t = perfAt(deviceMs);
      server(t);
    };
    const S0 = 1_750_000_000_000; // the server's "now" at the wild window's open
    const line = (s: number): string => i18n.tf('tactics.clock.stillThere', { s });
    const shownIn = (root: Element | null): string[] =>
      bt12bCountdowns().map((n) =>
        root !== null && root.contains(n) ? (n.textContent ?? '') : 'OUTSIDE',
      );

    // --- a WILD battle, the device clock 60 s BEHIND the server ---------------------------------
    const behind = (serverMs: number): number => serverMs - 60_000;
    const P = 2n ** 60n + 441n;
    const W = 2n ** 60n + 443n;
    const deadline = BigInt(S0 + 50_000);
    ts7SeedWild(W, P, []);
    // First sighting of the clock row: a window that opened long ago (stale value, never observed).
    opts.store.reconcileBattleClocksFromView([bt12bClock(W, deadline, BigInt(S0 - 200_000))]);
    batchAt(behind(S0 - 5_000));
    const shell = bt12bShell();
    expect(shell !== null && bt12Displayed(shell), 'fixture: the shell is shown').toBe(true);
    tick(behind(S0 - 5_000));
    expect(bt12bCountdowns(), 'before the live window: 55 s out by the server, none shown').toEqual(
      [],
    );
    // The live transition: the same clock id, a new window opened at the server's "now".
    opts.store.reconcileBattleClocksFromView([bt12bClock(W, deadline, BigInt(S0))]);
    batchAt(behind(S0));
    tick(behind(S0));
    expect(
      shownIn(shell),
      'the device says 110 s are left; the server estimate says 50: the countdown shows 50',
    ).toEqual([line(50)]);
    tick(behind(S0 + 10_000));
    expect(shownIn(shell), 'it ticks down with the device clock').toEqual([line(40)]);
    tick(behind(S0 + 49_500));
    expect(shownIn(shell), 'the last half second: 1').toEqual([line(1)]);
    tick(behind(S0 + 50_000));
    expect(bt12bCountdowns(), 'gone at the SERVER deadline').toEqual([]);
    t += 50;
    ts7Clear(W, t);

    // --- a PvP battle, the device clock stepped to 30 s behind ----------------------------------
    const stepped = (serverMs: number): number => serverMs - 30_000;
    const S1 = S0 + 1_000_000;
    T12.nextInit = () => [52, 41, 54, 43];
    opts.store.upsertPlayer({
      identity: OTHER_IDENTITY,
      entityId: 99n,
      name: BT15B_RIVAL_NAME,
      online: true,
      discriminator: 0,
      leadLevel: 0,
    });
    const V = 2n ** 60n + 451n;
    const [V1, V2] = [V + 2n, V + 4n];
    opts.store.upsertMonster(bt12Monster(V1, 0));
    opts.store.upsertMonster(bt12Monster(V2, 1));
    opts.store.upsertBattle(bt12bAnchor(V, 'Ongoing', [V1, V2], H.identity, OTHER_IDENTITY));
    opts.store.reconcileBattleUnitsFromView(bt15bUnits(V, V1, V2));
    opts.store.reconcileTacticalBattlesFromView([bt15bRow(V, 52, 1)]);
    opts.store.reconcileBattleClocksFromView([
      bt15bClock(V, 'A', null, null, 1),
      bt15bClock(V, 'B', S1 - 100_000, S1 + 30_000, 3),
    ]);
    batchAt(stepped(S1 - 1_000));
    const pvpShell = bt12bShell();
    expect(pvpShell !== null && bt12Displayed(pvpShell), 'fixture: the PvP shell is shown').toBe(
      true,
    );
    // B's next window opens at the server's "now".
    opts.store.reconcileBattleClocksFromView([
      bt15bClock(V, 'A', null, null, 1),
      bt15bClock(V, 'B', S1, S1 + 30_000, 3),
    ]);
    batchAt(stepped(S1));
    tick(stepped(S1 + 12_000));
    const rings = [...document.querySelectorAll<HTMLElement>('.tactics-clock-ring')].map((r) => {
      const id = r.parentElement?.getAttribute('data-unit-id') ?? '?';
      return `${id}:${r.getAttribute('data-band')}:${r.getAttribute('data-fraction')}`;
    });
    expect(
      rings,
      '18 s of 30 left by the server estimate: one ring on unit 52, ok, 60 (the raw clock reads a window not yet open)',
    ).toEqual(['52:ok:60']);
  });

  it('a Finished batch waits for the shell playback to drain before the results panel takes the frame', async () => {
    // WRONG IMPL KILLED: the results panel shown at the Finished batch over the playing beats (the
    // KO / finish never plays); the Finished batch's new events never fed to the shell (no KO line in
    // the ticker, nothing to wait for); a wait that never ends (no frame-pump re-run) or ends at the
    // first frame (the beats' 3400 ms cut); the shell hidden while it still plays; two modal roots;
    // the results' 3000 ms countdown counted from the Finished batch instead of from the show (the
    // panel would pop at once); the wait applied when nothing plays (the control batch).
    await bootReady();
    server(1000);
    let t = 1000;
    const at = (ms = 100): number => {
      t += ms;
      return t;
    };
    const P = 2n ** 60n + 461n;
    const KO = i18n.tf('tactics.ticker.ko', { unit: '#62' });
    const WON = i18n.t('tactics.ticker.won');
    const SHELL_AND_OUTCOME = ['world', 'battleView'];
    const lone = (what: string, root: Element | null): void => {
      const modal = bt12ModalRoots();
      expect(modal.length, `${what}: exactly one displayed aria-modal root`).toBe(1);
      expect(modal[0] === root, `${what}: and it is the owner's`).toBe(true);
    };

    // (1) an Active battle shown and fed, then ONE batch: the Finished row, the terminal anchor and
    // three new events (Executed 400 ms, Ko joining it, BattleEnd 3000 ms).
    const B1 = 2n ** 60n + 463n;
    ts7SeedWild(B1, P, [bt12bEvent(B1, 0)]);
    server(at());
    const shell = bt12bShell();
    expect(shell !== null && bt12Displayed(shell), 'fixture: the shell is shown').toBe(true);
    expect(bt12bTicker(), 'fixture: the history is in the ticker').toEqual(bt12bRoundLines([1]));
    expect(ts7Playing(), 'fixture: nothing plays').toBe(false);
    const Tb = at();
    ts7Finish(
      B1,
      P,
      [
        bt12bEvent(B1, 0),
        ts7Executed(B1, 1),
        ts7Ko(B1, 2),
        bt15bEnd(B1, 3, 'SideAWins', 'SideEmpty'),
      ],
      Tb,
    );
    expect(bt12Frames(), 'the outcome frame is on the stack').toEqual(SHELL_AND_OUTCOME);
    expect(bt12Shown('tactics-results'), 'the results panel is NOT shown yet').toBe(false);
    expect(shell !== null && bt12Displayed(shell), 'the shell is still the displayed owner').toBe(
      true,
    );
    lone('right after the Finished batch', shell);
    expect(ts7Playing(), 'the beats are playing').toBe(true);
    const ticker = bt12bTicker();
    expect(ticker.length, 'history + Executed + Ko + BattleEnd lines').toBe(4);
    expect(ticker.slice(-2), 'the KO line and the finish line are in the ticker').toEqual([
      KO,
      WON,
    ]);

    frame(Tb + 400);
    expect(bt12Shown('tactics-results'), 'after the Executed beat: still waiting').toBe(false);
    frame(Tb + 3_399);
    expect(bt12Shown('tactics-results'), 'one ms before the beats end: still waiting').toBe(false);
    expect(shell !== null && bt12Displayed(shell), 'and the shell still owns the frame').toBe(true);
    lone('before the beats end', shell);
    const S = Tb + 3_500;
    frame(S);
    expect(bt12Shown('tactics-results'), 'a frame past the beats: the results panel').toBe(true);
    expect(shell !== null && bt12Displayed(shell), 'the shell is hidden').toBe(false);
    lone('the results', bt12Root('tactics-results'));
    expect(bt12Frames(), 'the outcome frame still holds the stack').toEqual(SHELL_AND_OUTCOME);
    // The results' own countdown runs from THEIR show (S), not from the Finished batch (Tb).
    frame(S + CAPS.resultsMs - 1);
    await flush();
    expect(bt12Frames(), 'one ms before the results cap from the show: still up').toEqual(
      SHELL_AND_OUTCOME,
    );
    frame(S + CAPS.resultsMs);
    await flush();
    expect(bt12Frames(), 'at the cap from the show: continued').toEqual(['world']);
    t = S + CAPS.resultsMs + 10;
    ts7Clear(B1, at());

    // (2) CONTROL: a Finished batch with nothing playing shows the results at once.
    const B2 = 2n ** 60n + 465n;
    ts7SeedWild(B2, P, [bt12bEvent(B2, 0)]);
    server(at());
    const shell2 = bt12bShell();
    expect(shell2 !== null && bt12Displayed(shell2), 'control: the shell is shown').toBe(true);
    ts7Finish(B2, P, [bt12bEvent(B2, 0)], at());
    expect(
      bt12Shown('tactics-results'),
      'control: nothing plays, so the results show at once',
    ).toBe(true);
    expect(shell2 !== null && bt12Displayed(shell2), 'control: the shell is hidden').toBe(false);
    lone('control', bt12Root('tactics-results'));
  });

  it('B, A and Start pressed while a Finished batch waits for the playback skip it and are consumed: the next frame shows the results and an A inside the grace does not continue them', async () => {
    // WRONG IMPL KILLED: B / A / Start popping or continuing the outcome during the wait (the battle
    // is dismissed with the KO and the finish unplayed); the key passing through to the shell after
    // the skip (A opening the unit's menu, Start sending End Turn); the key not consumed; the skip
    // not draining the playback (the next frame still waits); the A-grace anchored to the Finished
    // batch (the grace long gone when the results show, so a mashed A continues them at once).
    await bootReady();
    server(1000);
    let t = 1000;
    const at = (ms = 100): number => {
      t += ms;
      return t;
    };
    const P = 2n ** 60n + 471n;
    const OUTCOME_ON_TOP = ['world', 'battleView'];
    let n = 0;
    for (const key of ['Backspace', 'Enter', 'KeyM']) {
      const B = 2n ** 60n + 473n + BigInt(n) * 2n;
      n += 1;
      ts7SeedWild(B, P, [bt12bEvent(B, 0)]);
      server(at());
      H.calls = [];
      const Tb = at();
      ts7Finish(
        B,
        P,
        [
          bt12bEvent(B, 0),
          ts7Executed(B, 1),
          ts7Ko(B, 2),
          bt15bEnd(B, 3, 'SideAWins', 'SideEmpty'),
        ],
        Tb,
      );
      const shell = bt12bShell();
      expect(ts7Playing(), `${key}: fixture: the beats are playing`).toBe(true);
      expect(bt12Shown('tactics-results'), `${key}: fixture: waiting`).toBe(false);

      const down = press(key, Tb + 100);
      await flush();
      expect(down.defaultPrevented, `${key}: consumed`).toBe(true);
      expect(bt12Frames(), `${key}: the outcome was not popped or continued`).toEqual(
        OUTCOME_ON_TOP,
      );
      expect(ts7Playing(), `${key}: the playback was skipped`).toBe(false);
      expect(shell?.querySelector('.tactics-menu'), `${key}: nothing reached the shell`).toBeNull();
      expect(bt12bSubmits(), `${key}: no End Turn went out`).toEqual([]);

      const S = Tb + 200;
      frame(S);
      expect(bt12Shown('tactics-results'), `${key}: the next frame shows the results`).toBe(true);
      expect(shell !== null && bt12Displayed(shell), `${key}: and the shell is hidden`).toBe(false);
      expect(bt12ModalRoots().length, `${key}: one modal root`).toBe(1);

      press('Enter', S + OUTCOME_CONTINUE_GRACE_MS - 1);
      await flush();
      expect(bt12Frames(), `${key}: an A inside the grace of the SHOW is swallowed`).toEqual(
        OUTCOME_ON_TOP,
      );
      press('Enter', S + OUTCOME_CONTINUE_GRACE_MS + 1);
      await flush();
      expect(bt12Frames(), `${key}: an A after the grace continues the results`).toEqual(['world']);
      t = S + OUTCOME_CONTINUE_GRACE_MS + 50;
      ts7Clear(B, at());
    }
  });

  it('a Finished battle the visible shell was never fed for shows its results at once, plays nothing and speaks no history', async () => {
    // WRONG IMPL KILLED: M3, `holdResultsForPlayback` without its `tacticsIngested?.battleId !==
    // battleId` check: the visible shell (fed for ANOTHER battle) is handed this battle's whole
    // transcript, plays it and holds the results panel back; the KO line of that history is spoken.
    await bootReady();
    server(1000);
    let t = 1000;
    const at = (ms = 100): number => {
      t += ms;
      return t;
    };
    const P = 2n ** 60n + 481n;
    const A = 2n ** 60n + 483n;
    const B = 2n ** 60n + 485n;
    const log = ts7WriteLog();
    ts7SeedWild(A, P, [bt12bEvent(A, 0)]);
    server(at());
    const shell = bt12bShell();
    expect(shell !== null && bt12Displayed(shell), 'fixture: the shell shows battle A').toBe(true);
    // ONE batch: A leaves, B arrives already Finished with a playable transcript.
    opts.store.removeBattle(A);
    ts7SeedWild(B, P, []);
    ts7Finish(
      B,
      P,
      [bt12bEvent(B, 0), ts7Executed(B, 1), ts7Ko(B, 2), bt15bEnd(B, 3, 'SideAWins', 'SideEmpty')],
      at(),
    );
    expect(bt12Shown('tactics-results'), 'the results show at once').toBe(true);
    expect(shell !== null && bt12Displayed(shell), 'the shell is hidden').toBe(false);
    expect(ts7Playing(), 'nothing plays').toBe(false);
    expect(bt12Frames(), 'the outcome frame is on the stack').toEqual(['world', 'battleView']);
    for (let i = 1; i <= 25; i += 1) {
      frame(t + i * 100);
      log.collect();
    }
    const KO = i18n.tf('tactics.ticker.ko', { unit: '#62' });
    expect(
      log.writes.filter((w) => w.includes(KO)),
      'the history`s KO line is never spoken',
    ).toEqual([]);
  });

  it('after a reconnect the snapshot row of a known clock id with an old windowOpenMs is a first sighting: the countdown keeps the pre-reconnect estimate', async () => {
    // WRONG IMPL KILLED: M7, the reconnect without `serverClock.forgetWindows()`: the re-delivered
    // row (windowOpenMs 5 minutes in the past, unlike the last seen) reads as a NEW window and
    // observes a stale instant, so the estimate jumps 300 s back and the countdown vanishes.
    await bootReady(pinClockOrigin);
    server(1000);
    vi.spyOn(Date, 'now').mockReturnValue(WALL_ELSEWHERE);
    let t = 1000;
    const batch = (): void => {
      t += 50;
      server(t);
    };
    /** A batch at the performance time the device clock (page origin + performance time) reads as
     *  `deviceMs`. */
    const batchAt = (deviceMs: number): void => {
      expect(perfAt(deviceMs), 'fixture: the clock runs forward').toBeGreaterThanOrEqual(t);
      t = perfAt(deviceMs);
      server(t);
    };
    const tick = (): void => {
      t += 50;
      frame(t);
    };
    const S0 = 1_750_000_000_000;
    const behind = (serverMs: number): number => serverMs - 60_000;
    const line = (s: number): string => i18n.tf('tactics.clock.stillThere', { s });
    const texts = (): (string | null)[] => bt12bCountdowns().map((n) => n.textContent);
    const P = 2n ** 60n + 491n;
    const W = 2n ** 60n + 493n;
    const deadline = BigInt(S0 + 50_000);
    ts7SeedWild(W, P, []);
    opts.store.reconcileBattleClocksFromView([bt12bClock(W, deadline, BigInt(S0 - 200_000))]);
    batchAt(behind(S0 - 5_000));
    opts.store.reconcileBattleClocksFromView([bt12bClock(W, deadline, BigInt(S0))]);
    batchAt(behind(S0));
    tick();
    expect(texts(), 'fixture: the live window gives the server-time 50').toEqual([line(50)]);

    // The reconnect: the same battle and clock id come back as a snapshot, the wall clock unchanged.
    opts.store.reset();
    must(opts.onReconnect, 'onReconnect')(H.identity);
    ts7SeedWild(W, P, []);
    opts.store.reconcileBattleClocksFromView([bt12bClock(W, deadline, BigInt(S0 - 300_000))]);
    batch();
    tick();
    expect(texts(), 'the estimate survives the snapshot: still 50').toEqual([line(50)]);
  });

  /** A character row stamped `writtenAtMs`, its move start leading the stamp. */
  const stampedRow = (writtenAtMs: bigint, zoneId = 0) => ({
    entityId: 2n ** 60n + 521n,
    zoneId,
    tileX: 1,
    tileY: 1,
    facing: 'East' as const,
    action: 'Idle' as const,
    moveStartedAtMs: writtenAtMs + 400n,
    ackedSeq: 0n,
    writtenAtMs,
    held: false,
  });

  // kills: the frame's countdown read on Date.now() instead of performance.now()
  it('with no clock sample the countdown reads the page origin plus performance time, not the wall clock', async () => {
    await bootReady(pinClockOrigin);
    server(1000);
    vi.spyOn(Date, 'now').mockReturnValue(WALL_ELSEWHERE);
    const line = (s: number): string => i18n.tf('tactics.clock.stillThere', { s });
    const P = 2n ** 60n + 511n;
    const W = 2n ** 60n + 513n;
    // The deadline is 30 s after the instant the estimate reads at performance time 2000.
    const deadline = CLOCK_ORIGIN + 2_000 + 30_000;
    ts7SeedWild(W, P, []);
    opts.store.reconcileBattleClocksFromView([
      bt12bClock(W, BigInt(deadline), BigInt(deadline - 120_000)),
    ]);
    server(1_500);
    frame(2_000);
    expect(bt12bCountdowns().map((n) => n.textContent)).toEqual([line(30)]);
  });

  // kills: connect options without the character row hook, or a hook that drops the kind or time
  it('a character row update of the drawn zone reaches the server-time estimate as a write-stamp sample; an insert does not [wr261204-p.2]', async () => {
    await bootReady(pinClockOrigin);
    server(1000);
    const bf = await import('./shell/battleFrame');
    const mv = await import('./shell/movement');
    expect(mv.rawMap.zone_id, 'fixture: the frame loop draws zone 0').toBe(0);
    const onRow = must(opts.onCharacterRow, 'onCharacterRow');
    onRow({ kind: 'insert' }, stampedRow(1_750_000_000_000n), 1_500);
    expect(bf.serverClock.sampleCount(), 'an insert is no sample').toBe(0);
    expect(bf.serverClock.offsetMs(), 'an insert leaves the page origin').toBe(CLOCK_ORIGIN);
    onRow({ kind: 'update', fromZoneId: 0 }, stampedRow(1_750_000_002_000n), 2_000);
    expect(bf.serverClock.sampleCount()).toBe(1);
    expect(bf.serverClock.offsetMs()).toBe(1_750_000_000_000);
  });

  // The hook offers rows under the zone the frame loop draws (rawMap.zone_id), read at each call.
  // Every non-sample update is an offset observation (stamp - arrival); an insert is nothing.
  it('an update of another zone, a zone-changing update and an insert are no sample; after the drawn zone changes, the new zone`s update is one and the old zone`s is not [wr261204-p.2] [wr261204-y11.1]', async () => {
    await bootReady(pinClockOrigin);
    server(1000);
    const bf = await import('./shell/battleFrame');
    const mv = await import('./shell/movement');
    expect(mv.rawMap.zone_id, 'fixture: the frame loop draws zone 0').toBe(0);
    const onRow = must(opts.onCharacterRow, 'onCharacterRow');
    const S = 1_750_000_002_000n;
    // S arriving at 2_000 reads this stamp − arrival; each later row reads its own, 5 ms apart.
    // All arrive within 17 s and each is the largest yet in both windows (g 0), so the offset after
    // it is its own stamp − arrival, until the last row (5 ms below the max).
    const OBSERVED = 1_750_000_000_000;
    expect(bf.serverClock.offsetMs(), 'fixture: the page origin before any row').toBe(CLOCK_ORIGIN);
    onRow({ kind: 'insert' }, stampedRow(S + 50n, 0), 2_000);
    expect(bf.serverClock.sampleCount(), 'an insert of the drawn zone').toBe(0);
    expect(bf.serverClock.offsetMs(), 'an insert is no observation').toBe(CLOCK_ORIGIN);
    expect(bf.serverClock.deltaMs(16.7), 'an insert').toBeUndefined();
    onRow({ kind: 'update', fromZoneId: 1 }, stampedRow(S, 1), 2_000);
    expect(bf.serverClock.sampleCount(), 'an update of zone 1, not drawn').toBe(0);
    expect(bf.serverClock.offsetMs(), 'an update of zone 1 is an observation').toBe(OBSERVED);
    expect(bf.serverClock.deltaMs(16.7), 'an update of zone 1').toBeUndefined();
    onRow({ kind: 'update', fromZoneId: 1 }, stampedRow(S + 5n, 0), 2_000);
    expect(bf.serverClock.sampleCount(), 'a zone change into the drawn zone').toBe(0);
    expect(bf.serverClock.offsetMs(), 'a zone change into the drawn zone').toBe(OBSERVED + 5);
    expect(bf.serverClock.deltaMs(16.7), 'a zone change into the drawn zone').toBeUndefined();
    onRow({ kind: 'update', fromZoneId: 0 }, stampedRow(S + 10n, 1), 2_000);
    expect(bf.serverClock.sampleCount(), 'a zone change out of the drawn zone').toBe(0);
    expect(bf.serverClock.offsetMs(), 'a zone change out of the drawn zone').toBe(OBSERVED + 10);
    expect(bf.serverClock.deltaMs(16.7), 'a zone change out of the drawn zone').toBeUndefined();
    // Positive control: a same-zone update of the drawn zone.
    onRow({ kind: 'update', fromZoneId: 0 }, stampedRow(S + 15n, 0), 2_000);
    expect(bf.serverClock.sampleCount(), 'an update of the drawn zone').toBe(1);
    expect(bf.serverClock.offsetMs()).toBe(OBSERVED + 15);
    expect(bf.serverClock.deltaMs(16.7), 'one sample, no lateness: the frame floor').toBe(16.7);

    mv.setRawMapZoneForTest(1);
    expect(mv.rawMap.zone_id, 'fixture: the frame loop now draws zone 1').toBe(1);
    // S + 1_025 at 3_000: stamp − arrival OBSERVED + 25.
    onRow({ kind: 'update', fromZoneId: 0 }, stampedRow(S + 1_025n, 0), 3_000);
    expect(bf.serverClock.sampleCount(), 'an update of zone 0, not drawn').toBe(1);
    expect(bf.serverClock.offsetMs(), 'an update of zone 0, not drawn').toBe(OBSERVED + 25);
    // The same stamp is still newer than the last sampled one (S + 15): the observation did not
    // move it. At 3_005 it reads OBSERVED + 20, below the max: the offset stays OBSERVED + 25.
    onRow({ kind: 'update', fromZoneId: 1 }, stampedRow(S + 1_025n, 1), 3_005);
    expect(bf.serverClock.sampleCount(), 'an update of zone 1, the drawn zone').toBe(2);
    expect(bf.serverClock.offsetMs(), 'an update of zone 1, the drawn zone').toBe(OBSERVED + 25);
  });

  // kills: a reconnect that keeps the dropped connection's write window and lateness ring, or one that drops the offset to the device clock
  it('a reconnect starts the write samples over but keeps the server-time estimate', async () => {
    await bootReady(pinClockOrigin);
    server(1000);
    const bf = await import('./shell/battleFrame');
    const onRow = must(opts.onCharacterRow, 'onCharacterRow');
    onRow({ kind: 'update', fromZoneId: 0 }, stampedRow(1_750_000_002_000n), 2_000);
    expect(bf.serverClock.sampleCount(), 'fixture: one write sample').toBe(1);
    opts.store.reset();
    must(opts.onReconnect, 'onReconnect')(H.identity);
    expect(bf.serverClock.sampleCount()).toBe(0);
    expect(bf.serverClock.deltaMs(16.7)).toBeUndefined();
    // The kept estimate: stamp 1_750_000_002_000 arriving at 2_000, not the page origin.
    expect(bf.serverClock.offsetMs()).not.toBe(CLOCK_ORIGIN);
    expect(bf.serverClock.offsetMs()).toBe(1_750_000_000_000);
    // A stamp earlier than the forgotten one is a sample, and it replaces the kept offset.
    onRow({ kind: 'update', fromZoneId: 0 }, stampedRow(1_750_000_001_000n), 3_000);
    expect(bf.serverClock.sampleCount()).toBe(1);
    expect(bf.serverClock.offsetMs()).toBe(1_749_999_998_000);
  });

  it('results that waited for the playback auto-advance from their own show on frames alone, exactly once', async () => {
    // WRONG IMPL KILLED: M4, the frame pump without `outcomeShownAtMs ??= performance.now()` after
    // the drained switch: with no batch or key following, the edge starts only at the NEXT frame, so
    // the results continue a whole frame gap late (or never when the frames are sparse).
    await bootReady();
    server(1000);
    let t = 1000;
    const at = (ms = 100): number => {
      t += ms;
      return t;
    };
    const P = 2n ** 60n + 501n;
    const END = (id: bigint): StoreBattleEvent[] => [
      bt12bEvent(id, 0),
      ts7Executed(id, 1),
      ts7Ko(id, 2),
      bt15bEnd(id, 3, 'SideAWins', 'SideEmpty'),
    ];
    const UP = ['world', 'battleView'];

    // (1) the cap exactly: one frame shows the results, the very next frame at show + cap continues.
    const B1 = 2n ** 60n + 503n;
    ts7SeedWild(B1, P, [bt12bEvent(B1, 0)]);
    server(at());
    const Tb = at();
    ts7Finish(B1, P, END(B1), Tb);
    const S = Tb + 3_500;
    frame(S);
    expect(bt12Shown('tactics-results'), 'the drained frame shows the results').toBe(true);
    expect(bt12Frames(), 'the outcome frame is up').toEqual(UP);
    frame(S + CAPS.resultsMs);
    await flush();
    expect(bt12Frames(), 'the next frame at show + cap continues them').toEqual(['world']);
    frame(S + 2 * CAPS.resultsMs);
    await flush();
    expect(bt12Frames(), 'exactly once').toEqual(['world']);
    t = S + 2 * CAPS.resultsMs;
    ts7Clear(B1, at());

    // (2) one ms short of the cap: still up.
    const B2 = 2n ** 60n + 505n;
    ts7SeedWild(B2, P, [bt12bEvent(B2, 0)]);
    server(at());
    const Tb2 = at();
    ts7Finish(B2, P, END(B2), Tb2);
    const S2 = Tb2 + 3_500;
    frame(S2);
    frame(S2 + CAPS.resultsMs - 1);
    await flush();
    expect(bt12Frames(), 'one ms before the cap: still up').toEqual(UP);
    expect(bt12Shown('tactics-results'), 'and the results are shown').toBe(true);
  });

  it('the shell`s speech is joined onto a still-queued status notice: a KO line and a turn line 100 ms apart both reach the live region', async () => {
    // WRONG IMPL KILLED: the shell `announce` dep replacing the queued notice (`queueNotice(text)`
    // alone): the KO line queued by the first tick is overwritten by the next turn line and never
    // spoken.
    await bootReady();
    server(1000);
    let t = 1000;
    const at = (ms = 100): number => {
      t += ms;
      return t;
    };
    const P = 2n ** 60n + 511n;
    const B = 2n ** 60n + 513n;
    const log = ts7WriteLog();
    ts7SeedWild(B, P, [bt12bEvent(B, 0)]);
    server(at());
    // Let the first turn line (turn 1) be spoken and the notice queue go quiet.
    for (let i = 1; i <= 40; i += 1) {
      frame(t + i * 100);
      log.collect();
    }
    t += 4_000;
    const KO = i18n.tf('tactics.ticker.ko', { unit: '#62' });
    const EM = String.fromCharCode(0x2014);
    const TURN2 = `${i18n.tf('tactics.turnbar.round', { round: 2 })} ${EM} ${i18n.tf('tactics.banner.turn', { unit: `m${P}` })}`;

    // Batch 1: a KO arrives live; the next frame's tick queues its line as a notice.
    opts.store.reconcileBattleEventsFromView([bt12bEvent(B, 0), ts7Ko(B, 1)]);
    server(at());
    frame(at(10));
    // Batch 2, 100 ms later (inside the coalescing window): round 2, unit 61's turn again.
    opts.store.reconcileTacticalBattlesFromView([
      bt12bTactical(B, 'Wild', {
        initiative: [62, 61],
        turnIdx: 1,
        turnState: { kind: 'Waiting', unitId: 61 },
        tiePrioritySide: 'A',
        round: 2,
      }),
    ]);
    server(at());
    frame(at(10));
    for (let i = 1; i <= 40; i += 1) {
      frame(t + i * 100);
      log.collect();
    }
    const said = log.writes.join(' | ');
    expect(said.includes(KO), 'the KO line reached the live region').toBe(true);
    expect(said.includes(TURN2), 'and so did the round-2 turn line').toBe(true);
  });
});

// --- wr261225-c: a lost battle's whiteout into another zone ------------------------------------
//
// The player stands in zone 1 and loses a WILD battle (own unit 61, the wild 62): the Finished batch
// carries the own unit's KO and the BattleEnd (beats: Executed 400 ms, BattleEnd 3000 ms), and the
// whiteout then moves the own character to zone 0 in a later batch. The shell is the REAL class.

const WO_HOME = 0;
const WO_AWAY = 1;
/** The monster on the own unit 61. */
const WO_MON = 2n ** 60n + 801n;
/** How long the losing batch plays from its receipt. */
const WO_BEATS_MS = CAPS.actionMs + CAPS.resultsMs;
const WO_OUTCOME_UP = ['world', 'battleView'];

/** One batch at `t`: the own player, and the own character in `zoneId` at (`tileX`, 6). */
function woBatch(t: number, zoneId: number, tileX = 2): void {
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
      zoneId,
      tileX,
      tileY: 6,
      facing: 'East',
      action: 'Idle',
      moveStartedAtMs: 0n,
      ackedSeq: 0n,
      writtenAtMs: 0n,
      held: false,
    },
    t,
  );
  opts.store.flushBatch();
}

/** The live zone change at `t`: the adapter's `onOwnWarp`, then the row's batch. */
function woWarp(t: number, zoneId: number): void {
  clock.t = t;
  must(opts.onOwnWarp, 'onOwnWarp')(zoneId);
  woBatch(t, zoneId);
}

/** The losing transcript: the history line, the wild's knock-out of 61, the end. */
const woTranscript = (battleId: bigint): StoreBattleEvent[] => [
  bt12bEvent(battleId, 0),
  ts7Event(battleId, 1, {
    tag: 'Executed',
    value: {
      attacker: 62,
      skillId: 7,
      results: [
        {
          unit: 61,
          hit: true,
          damage: 31,
          effectiveness: undefined,
          flank: false,
          guard: false,
          ko: true,
        },
      ],
    },
  }),
  ts7Event(battleId, 2, { tag: 'Ko', value: { unit: 61 } }),
  bt15bEnd(battleId, 3, 'SideBWins', 'SideEmpty'),
];

/** The Finished rows of a battle side A lost, written with no flush. */
function woLoseRows(battleId: bigint, transcript: readonly StoreBattleEvent[]): void {
  opts.store.upsertBattle(bt12bAnchor(battleId, 'SideBWins', [WO_MON]));
  opts.store.reconcileTacticalBattlesFromView([ts7Row(battleId, 'Finished')]);
  opts.store.reconcileBattleEventsFromView([...transcript]);
}

/** The zone the frame loop draws. */
const woDrawnZone = async (): Promise<number> => (await import('./shell/movement')).rawMap.zone_id;

/** Boot, stand in `zoneId` (batch at 1000) and show the shell of an Active battle (batch at 1100). */
async function woActive(battleId: bigint, zoneId: number): Promise<HTMLElement> {
  await bootReady();
  woBatch(1000, zoneId);
  ts7SeedWild(battleId, WO_MON, [bt12bEvent(battleId, 0)]);
  woBatch(1100, zoneId);
  const shell = bt12bShell();
  if (shell === null) throw new Error('fixture: no tactical shell was built');
  expect(bt12Displayed(shell), 'fixture: the shell is shown').toBe(true);
  expect(bt12bTicker(), 'fixture: the history is in the ticker').toEqual(bt12bRoundLines([1]));
  expect(await woDrawnZone(), 'fixture: the zone drawn').toBe(zoneId);
  return shell;
}

/** The result waits: the shell alone is shown and plays, and its log is `ticker`. */
function woExpectWaiting(shell: HTMLElement, ticker: readonly string[], label: string): void {
  expect(bt12Displayed(shell), `${label}: the shell is shown`).toBe(true);
  expect(ts7Playing(), `${label}: the beats are playing`).toBe(true);
  expect(bt12Shown('tactics-results'), `${label}: the results wait`).toBe(false);
  const modal = bt12ModalRoots();
  expect(modal.length, `${label}: one modal root`).toBe(1);
  expect(modal[0] === shell, `${label}: and it is the shell`).toBe(true);
  expect(bt12Frames(), `${label}: the outcome frame is on the stack`).toEqual(WO_OUTCOME_UP);
  expect(bt12bTicker(), `${label}: the ticker`).toEqual(ticker);
}

/** The results panel alone is shown, titled as a defeat, with the outcome frame on top. */
function woExpectDefeat(label: string): void {
  expect(bt12Shown('tactics-results'), `${label}: the results are shown`).toBe(true);
  const root = bt12Root('tactics-results');
  expect(
    root?.querySelector('[data-testid="battle-title"]')?.textContent,
    `${label}: the title`,
  ).toBe(i18n.t('battle.outcome.defeat'));
  const modal = bt12ModalRoots();
  expect(modal.length, `${label}: one modal root`).toBe(1);
  expect(modal[0] === root, `${label}: and it is the results panel`).toBe(true);
  expect(bt12Frames(), `${label}: the outcome frame is on the stack`).toEqual(WO_OUTCOME_UP);
}

/** No battle view shows and the stack is the world alone. */
function woExpectNoBattle(label: string): void {
  expect(bt12Titles().length, `${label}: no battle view`).toBe(0);
  expect(bt12Frames(), `${label}: the bare world`).toEqual(['world']);
}

/** The losing batch lands at `t` in zone 1 and its beats play; returns the ticker. */
function woLoseInAwayZone(battleId: bigint, shell: HTMLElement, t: number, tileX = 2): string[] {
  woLoseRows(battleId, woTranscript(battleId));
  woBatch(t, WO_AWAY, tileX);
  const ticker = bt12bTicker();
  expect(ticker.length, 'fixture: history, hit, KO and end lines').toBe(4);
  expect(ticker.slice(-2), 'fixture: the KO and the loss are the last lines').toEqual([
    i18n.tf('tactics.ticker.ko', { unit: `m${WO_MON}` }),
    i18n.t('tactics.ticker.lost'),
  ]);
  woExpectWaiting(shell, ticker, 'fixture');
  return ticker;
}

describe('a zone switch keeps the battle frame; a reconnect resets it', {
  sequential: true,
}, () => {
  afterEach(() => {
    for (const r of recorded) r.target.removeEventListener(r.type, r.handler, r.options);
    recorded = [];
    while (restorers.length > 0) restorers.pop()?.();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    raf.cb = null;
    H.gate = null;
    H.frozen = false;
    window.history.replaceState(null, '', '/');
    document.body.replaceChildren();
  });

  // kills: a switch that resets or hides the shell, clears a latch (the batch pre-dismisses the
  // battle) or forgets the log watermark (the transcript replayed or the ticker emptied)
  it('a whiteout into another zone while the results wait for the playback keeps the shell playing with its log, and the drained playback shows the defeat once [wr261225-c.1]', async () => {
    const B = 2n ** 60n + 803n;
    const shell = await woActive(B, WO_AWAY);
    const Tb = 1200;
    const ticker = woLoseInAwayZone(B, shell, Tb);
    woWarp(Tb + 100, WO_HOME);
    expect(await woDrawnZone(), 'fixture: the zone switched').toBe(WO_HOME);
    woExpectWaiting(shell, ticker, 'after the whiteout');
    frame(Tb + WO_BEATS_MS - 1);
    woExpectWaiting(shell, ticker, 'one ms before the beats end');
    const S = Tb + WO_BEATS_MS;
    frame(S);
    woExpectDefeat('the drained frame');
    press('Enter', S + OUTCOME_CONTINUE_GRACE_MS);
    await flush();
    woExpectNoBattle('continued');
    woBatch(S + OUTCOME_CONTINUE_GRACE_MS + 100, WO_HOME);
    woExpectNoBattle('a batch later: shown once');
  });

  // The switch is held behind the own slide here, so the frame loop commits it with no batch after.
  // kills: a switch that nulls the results wait (`resultsAwaitDrain`), which a batch would re-arm
  it('a zone switch the frame loop commits while the results wait leaves the wait standing: frames alone, with no batch after the whiteout, bring the results at the drain [wr261225-c.1]', async () => {
    const B = 2n ** 60n + 805n;
    const shell = await woActive(B, WO_AWAY);
    const mv = await import('./shell/movement');
    frame(1150);
    const Tb = 1200;
    const ticker = woLoseInAwayZone(B, shell, Tb, 3);
    frame(Tb + 16);
    woWarp(Tb + 50, WO_HOME);
    expect(mv.zoneSwapHeld(), 'fixture: the switch waits for the own slide').toBe(true);
    frame(Tb + 600);
    expect(mv.rawMap.zone_id, 'fixture: the frame loop committed the switch').toBe(WO_HOME);
    woExpectWaiting(shell, ticker, 'after the committing frame');
    frame(Tb + WO_BEATS_MS - 1);
    woExpectWaiting(shell, ticker, 'one ms before the beats end');
    frame(Tb + WO_BEATS_MS);
    woExpectDefeat('the drained frame');
  });

  // kills: a switch that hides the shown results, drops the outcome frame, or restarts its edge
  // (A's grace would run from the switch) or loses it (A would never continue)
  it('a whiteout into another zone keeps results already shown, and A continues them after the grace from their own show [wr261225-c.1]', async () => {
    const B = 2n ** 60n + 809n;
    await woActive(B, WO_AWAY);
    const S = 1200;
    woLoseRows(B, [bt12bEvent(B, 0)]);
    woBatch(S, WO_AWAY);
    woExpectDefeat('fixture: nothing plays, so the results show at once');
    woWarp(S + 100, WO_HOME);
    expect(await woDrawnZone(), 'fixture: the zone switched').toBe(WO_HOME);
    woExpectDefeat('over the new zone');
    press('Enter', S + OUTCOME_CONTINUE_GRACE_MS - 1);
    await flush();
    woExpectDefeat('A inside the grace');
    press('Enter', S + OUTCOME_CONTINUE_GRACE_MS + 1);
    await flush();
    woExpectNoBattle('A after the grace');
  });

  // kills: an auto-advance counted from the switch, dropped by it, or run twice
  it('results shown before a whiteout into another zone auto-advance at their own show plus the results cap, once [wr261225-c.1]', async () => {
    const B = 2n ** 60n + 811n;
    await woActive(B, WO_AWAY);
    const S = 1200;
    woLoseRows(B, [bt12bEvent(B, 0)]);
    woBatch(S, WO_AWAY);
    woWarp(S + 100, WO_HOME);
    frame(S + CAPS.resultsMs - 1);
    await flush();
    woExpectDefeat('one ms before the cap');
    frame(S + CAPS.resultsMs);
    await flush();
    woExpectNoBattle('at the cap');
    woBatch(S + CAPS.resultsMs + 100, WO_HOME);
    frame(S + 2 * CAPS.resultsMs + 100);
    await flush();
    woExpectNoBattle('a batch and a cap later');
  });

  // kills: a switch that clears the sighting latch ahead of the finish it shares a batch with (the
  // battle pre-dismissed, its result never shown)
  it('a finish and a zone change in one batch play the last beats and then show the defeat [wr261225-c.1]', async () => {
    const B = 2n ** 60n + 813n;
    const shell = await woActive(B, WO_AWAY);
    const Tb = 1200;
    woLoseRows(B, woTranscript(B));
    woWarp(Tb, WO_HOME);
    expect(await woDrawnZone(), 'fixture: the zone switched').toBe(WO_HOME);
    const ticker = bt12bTicker();
    expect(ticker.length, 'history, hit, KO and end lines').toBe(4);
    woExpectWaiting(shell, ticker, 'after the batch');
    frame(Tb + WO_BEATS_MS);
    woExpectDefeat('the drained frame');
  });

  // kills: a fix on the `onOwnWarp` path alone
  it('a whiteout seen only on the character row (no onOwnWarp) keeps the results waiting and shows them at the drain [wr261225-c.1]', async () => {
    const B = 2n ** 60n + 815n;
    const shell = await woActive(B, WO_AWAY);
    const Tb = 1200;
    const ticker = woLoseInAwayZone(B, shell, Tb);
    woBatch(Tb + 100, WO_HOME);
    expect(await woDrawnZone(), 'fixture: the row alone switched the zone').toBe(WO_HOME);
    woExpectWaiting(shell, ticker, 'after the whiteout');
    frame(Tb + WO_BEATS_MS);
    woExpectDefeat('the drained frame');
  });

  // kills: a switch that nulls the dismissed battle and keeps the sighting latch (the finished
  // battle, still in the store, shows its result again)
  it('a result the player continued is not shown again by a later zone change or the batch after it [wr261225-c.3]', async () => {
    const B = 2n ** 60n + 817n;
    await woActive(B, WO_HOME);
    const S = 1200;
    woLoseRows(B, [bt12bEvent(B, 0)]);
    woBatch(S, WO_HOME);
    woExpectDefeat('fixture: the results are shown');
    press('Enter', S + OUTCOME_CONTINUE_GRACE_MS);
    await flush();
    woExpectNoBattle('fixture: continued');
    const W = S + 1000;
    woWarp(W, WO_AWAY);
    expect(await woDrawnZone(), 'fixture: the zone switched').toBe(WO_AWAY);
    expect(
      opts.store.latestPlayerBattle(H.identity)?.outcome,
      'fixture: the finished battle is still in the store',
    ).toBe('SideBWins');
    woExpectNoBattle('after the warp');
    woBatch(W + 100, WO_AWAY);
    frame(W + 200);
    woExpectNoBattle('a batch and a frame later');
  });

  // kills: a reconnect that leaves the battle frame as it was
  it('a battle that finished while the link was down shows no result after a reconnect of the same identity [wr261225-c.3]', async () => {
    const B = 2n ** 60n + 819n;
    await woActive(B, WO_HOME);
    opts.store.reset();
    must(opts.onReconnect, 'onReconnect')(H.identity);
    ts7SeedWild(B, WO_MON, []);
    woLoseRows(B, woTranscript(B));
    woBatch(1300, WO_HOME);
    woExpectNoBattle('the first snapshot');
    woBatch(1400, WO_HOME);
    frame(1500);
    woExpectNoBattle('a batch and a frame later');
  });

  // kills: a reconnect that resets the battle frame only while no battle is dismissed (B, not the
  // dismissed A, would then count as a new result and show)
  it('after a continued result, a reconnect whose first snapshot holds a later finished battle shows no result of it [wr261225-c.3]', async () => {
    const A = 2n ** 60n + 825n;
    // `latestPlayerBattle` is the highest id, so B is the latest whatever the store kept of A.
    const B = A + 2n;
    await woActive(A, WO_HOME);
    const S = 1200;
    woLoseRows(A, [bt12bEvent(A, 0)]);
    woBatch(S, WO_HOME);
    woExpectDefeat('fixture: the results of A are shown');
    press('Enter', S + OUTCOME_CONTINUE_GRACE_MS);
    await flush();
    woExpectNoBattle('fixture: A is continued');
    const R = S + 1000;
    clock.t = R;
    opts.store.reset();
    must(opts.onReconnect, 'onReconnect')(H.identity);
    ts7SeedWild(B, WO_MON, []);
    woLoseRows(B, woTranscript(B));
    woBatch(R + 100, WO_HOME);
    const latest = opts.store.latestPlayerBattle(H.identity);
    expect(latest?.battleId, 'fixture: B is the latest battle').toBe(B);
    expect(latest?.outcome, 'fixture: B is finished').toBe('SideBWins');
    woExpectNoBattle('the first snapshot');
    woBatch(R + 200, WO_HOME);
    frame(R + 300);
    woExpectNoBattle('a batch and a frame later');
  });

  // kills: a reconnect that resets the battle frame only when the identity is unchanged
  it('a reconnect under a new identity shows no result of a battle that identity had already finished [wr261225-c.3]', async () => {
    const OLD_IDENTITY = H.identity;
    try {
      await woActive(2n ** 60n + 821n, WO_HOME);
      const B = 2n ** 60n + 823n;
      opts.store.reset();
      H.identity = 'ef'.repeat(32);
      must(opts.onReconnect, 'onReconnect')(H.identity);
      ts7SeedWild(B, WO_MON, []);
      woLoseRows(B, woTranscript(B));
      woBatch(1300, WO_HOME);
      expect(
        opts.store.latestPlayerBattle(H.identity)?.battleId,
        'fixture: the new identity`s finished battle is in the store',
      ).toBe(B);
      woExpectNoBattle('the first snapshot');
      woBatch(1400, WO_HOME);
      frame(1500);
      woExpectNoBattle('a batch and a frame later');
    } finally {
      H.identity = OLD_IDENTITY;
    }
  });
});

// --- the Hold Y hint names the live keycap of Y --------------------------------------
//
// Fixture: a WILD battle on a FOE's turn (unit 62 waits), the own unit 61 pre-queued with a READY
// plan row (my_battle_queue), so the shell lists Y as hold-capable: a Y tap (key down and up within
// HOLD_MS = 500) is delivered at its release and writes / speaks the hint. The keycap is read at the
// tap from the last-used source's table (keyboard: Y is KeyF by default, glyph "F"; pad: Y is index 3,
// remapped here to index 10, glyph "LS").

const HOLD_HINT_BATTLE = 2n ** 60n + 701n;
const HOLD_HINT_MON = 2n ** 60n + 703n;

/** The English hint line naming `key`. */
const holdHintLine = (key: string): string => i18n.tf('tactics.ticker.holdToClear', { key });

/** Seed the foe-turn wild battle with unit 61's READY plan. */
function holdHintSeed(): void {
  opts.store.upsertMonster(bt12Monster(HOLD_HINT_MON, 0));
  opts.store.upsertBattle(bt12bAnchor(HOLD_HINT_BATTLE, 'Ongoing', [HOLD_HINT_MON]));
  opts.store.reconcileBattleUnitsFromView([
    bt12bUnit(HOLD_HINT_BATTLE, 61, {
      owner: H.identity,
      monsterId: HOLD_HINT_MON,
      side: 'A',
      slot: 0,
      x: 1,
      y: 1,
    }),
    bt12bUnit(HOLD_HINT_BATTLE, 62, {
      owner: null,
      monsterId: null,
      side: 'B',
      slot: 0,
      x: 5,
      y: 4,
      wild: 0,
    }),
  ]);
  opts.store.reconcileTacticalBattlesFromView([
    bt12bTactical(HOLD_HINT_BATTLE, 'Wild', {
      initiative: [62, 61],
      turnIdx: 0,
      turnState: { kind: 'Waiting', unitId: 62 },
      tiePrioritySide: 'A',
    }),
  ]);
  opts.store.reconcileBattleQueuesFromView([
    {
      unitId: 61,
      battleId: HOLD_HINT_BATTLE,
      owner: H.identity,
      entries: ['EndTurn'],
      submittedAtMs: 5n,
    },
  ]);
}

interface HoldHintRig {
  /** The next frame / press instant, 100 ms on. */
  readonly at: () => number;
  /** What the live region was written since the last `hear()`, joined. */
  readonly hear: () => string;
}

/** Boot, seed, settle every opening utterance, and start a fresh live-region log. */
async function holdHintReady(beforeImport?: () => void): Promise<HoldHintRig> {
  await bootReady(beforeImport);
  server(1000);
  holdHintSeed();
  let t = 1100;
  server(t);
  for (let i = 1; i <= 40; i += 1) frame(t + i * 100);
  t += 4_100;
  const shell = bt12bShell();
  expect(shell, 'fixture: the tactical shell is shown').not.toBeNull();
  expect(
    shell?.querySelector('.tactics-strip--locked'),
    'fixture: the selected own unit shows its READY plan locked',
  ).not.toBeNull();
  const log = ts7WriteLog();
  const at = (): number => {
    t += 100;
    return t;
  };
  const hear = (): string => {
    for (let i = 0; i < 40; i += 1) {
      frame(at());
      log.collect();
    }
    return log.writes.splice(0).join(' | ');
  };
  return { at, hear };
}

/** `said` holds `hint` exactly once and nothing else (apart from blanks and separators). */
function expectOnlyHint(said: string, hint: string, label: string): void {
  expect(said.split(hint).length - 1, `${label}: the hint is spoken once`).toBe(1);
  expect(said.split(hint).join('').replace(/[\s|]/g, ''), `${label}: nothing else is spoken`).toBe(
    '',
  );
}

/** A standard fake pad behind `navigator.getGamepads` (as main.input.test.ts), slot 0. */
function holdHintUsePad(): { readonly buttons: { pressed: boolean }[] } {
  const pad = {
    index: 0,
    id: 'fake standard pad',
    connected: true,
    mapping: 'standard',
    buttons: Array.from({ length: 17 }, () => ({ pressed: false })),
    axes: [0, 0, 0, 0],
  };
  Object.defineProperty(navigator, 'getGamepads', {
    value: () => [pad, null, null, null],
    configurable: true,
    writable: true,
  });
  return pad;
}

describe('the Hold Y hint names the live keycap of Y', { sequential: true }, () => {
  afterEach(() => {
    for (const r of recorded) r.target.removeEventListener(r.type, r.handler, r.options);
    recorded = [];
    while (restorers.length > 0) restorers.pop()?.();
    delete (navigator as unknown as { getGamepads?: unknown }).getGamepads;
    window.localStorage.removeItem('mr.controls');
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    raf.cb = null;
    H.gate = null;
    H.frozen = false;
    window.history.replaceState(null, '', '/');
    document.body.replaceChildren();
  });

  it('a Y tap at the booted shell writes and speaks exactly "Hold <Y`s key> to clear the plan": the default F, then a keyboard remap applied live (the hint rewritten in place, one line) [rb-141.5]', async () => {
    // WRONG IMPL KILLED: the old literal "Hold Y to clear the plan" (default Y is the F key); a
    // keycap read once at boot (the live remap to G would still say F); a remap that appends a
    // second hint line; a hint written but not spoken, or spoken twice; another button's keycap.
    window.localStorage.removeItem('mr.controls');
    const r = await holdHintReady();
    const before = bt12bTicker();
    press('KeyF', r.at());
    expect(bt12bTicker(), 'the default Y key F: one new line naming it').toEqual([
      ...before,
      holdHintLine('F'),
    ]);
    expectOnlyHint(r.hear(), holdHintLine('F'), 'default key');

    const input = await import('./shell/inputState');
    input.applyBindings({
      ...input.bindings,
      buttons: { ...input.bindings.buttons, Y: ['KeyG'] },
    });
    press('KeyG', r.at());
    expect(bt12bTicker(), 'the remapped Y key G: the one hint line rewritten in place').toEqual([
      ...before,
      holdHintLine('G'),
    ]);
    expectOnlyHint(r.hear(), holdHintLine('G'), 'remapped key');
  });

  it('the hint names the Y of the LAST-USED source: stored key G and pad index 10 (LS); a keyboard tap says G, a pad tap says LS, a keyboard tap says G again; with the pad`s Y unbound and the pad the last source it names Y [rb-141.5]', async () => {
    // WRONG IMPL KILLED: the keyboard table read whatever the source (the pad tap would say G);
    // the pad glyph of the DEFAULT Y index 3 ("Y") instead of the remapped index; the source
    // remembered at boot instead of at the tap; an unbound pad Y printed as an empty "Hold  to
    // clear the plan" instead of falling back to Y; a hint that stops at the first tap.
    window.localStorage.setItem(
      'mr.controls',
      JSON.stringify({
        v: 1,
        buttons: { Y: ['KeyG'] },
        accels: {},
        pad: { buttons: { Y: [10] }, accels: {} },
      }),
    );
    const pad = holdHintUsePad();
    const r = await holdHintReady();
    const before = bt12bTicker();

    press('KeyG', r.at());
    expect(bt12bTicker(), 'the stored key G').toEqual([...before, holdHintLine('G')]);
    expectOnlyHint(r.hear(), holdHintLine('G'), 'stored key');

    // A pad tap of the stored Y index: the pad is now the last source.
    const padTap = (index: number): void => {
      const button = pad.buttons[index];
      if (button === undefined) throw new Error(`no pad button ${index}`);
      button.pressed = true;
      frame(r.at());
      button.pressed = false;
      frame(r.at());
    };
    padTap(10);
    expect(bt12bTicker(), 'the pad`s Y glyph, the hint rewritten in place').toEqual([
      ...before,
      holdHintLine('LS'),
    ]);
    expectOnlyHint(r.hear(), holdHintLine('LS'), 'pad Y');

    press('KeyG', r.at());
    expect(bt12bTicker(), 'back on the keyboard: G again').toEqual([...before, holdHintLine('G')]);
    expectOnlyHint(r.hear(), holdHintLine('G'), 'keyboard again');

    // The pad table binds nothing to Y; the pad is the last source (noted between the key's down
    // and its release, where the tap is read): the hint names Y.
    const input = await import('./shell/inputState');
    input.applyPadBindings({
      ...input.padBindings,
      buttons: { ...input.padBindings.buttons, Y: [] },
    });
    keyDown('KeyG', r.at());
    input.noteInputSource('pad');
    keyUp('KeyG', r.at());
    expect(bt12bTicker(), 'an unbound pad Y: the line names Y').toEqual([
      ...before,
      holdHintLine('Y'),
    ]);
    expectOnlyHint(r.hear(), holdHintLine('Y'), 'unbound pad Y');
  });
});
