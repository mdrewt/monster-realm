// @vitest-environment happy-dom
// shell/movement — the own character in its zone: the drawn map, the predictor and the intents it
// sends, the reconcile, the zone switch, the prediction reset, the frame loop's world step and the
// five owner functions, reached through the module. Each test imports it afresh (vi.resetModules +
// dynamic imports) with every shell module it reads in the same registry, so the store, the
// identity, the connection, the held stack, the frame stack and the rings are the instances the
// module reads. Fakes enter only through the owner functions (a renderer, a telemetry handle),
// `adoptConnection` (a link whose `enqueueMove` records each call and settles on demand), spies on
// globals and on dependency instances (`performance.now` reads a stubbed clock; `TileMap.fromRaw`
// and `store.zoneName` throw where a test says so; `console.log` is the fate line's sink) and
// `vi.stubEnv` (the dev-log level, before the imports). The built client-wasm package answers every
// map and movement call.
import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import {
  moveInputToSdk,
  type SdkMoveInput,
  type WasmDirection,
  type WasmMoveInput,
} from '../convert/convert';
import { formatFateLine } from '../net/devLog';
import type {
  StoreBattle,
  StoreBattleClock,
  StoreBattleMonster,
  StoreCharacter,
  StoreMonsterPub,
  StorePlayer,
  StoreTacticalBattle,
} from '../net/store';
import type { ClientTelemetry } from '../observability/telemetry';
import { HOLD_COMMIT_MS } from '../prediction/heldKeys';
import type { DatedPredictor } from '../prediction/predictor';
import type { RawTileMap, RawWarpDef } from '../render/map';
import type { RenderEntity, WorldRenderer } from '../render/world';
import type { FrameOpen } from './frames';

type MovementModule = typeof import('./movement');
type SessionModule = typeof import('./session');
type ConnLink = Parameters<SessionModule['adoptConnection']>[0];

interface Loaded {
  readonly mv: MovementModule;
  readonly session: SessionModule;
  readonly feedback: typeof import('./feedback');
  readonly inputState: typeof import('./inputState');
  readonly screenContext: typeof import('./screenContext');
  readonly frames: typeof import('./frames');
  readonly config: typeof import('./config');
  readonly map: typeof import('../render/map');
  readonly i18n: typeof import('../ui/i18n/resolver');
  readonly telemetryModule: typeof import('../observability/telemetry');
  readonly wasm: typeof import('../../../client-wasm/pkg/client_wasm.js');
}

/** The registry of the running test, so the cleanup resets the wasm active zone the module set. */
let loaded: Loaded | undefined;

/** A fresh registry. */
async function fresh(): Promise<Loaded> {
  return load();
}

/** A fresh registry, with `VITE_MR_MOVE_SENDER` set to `sender` when one is given. */
async function load(sender?: 'ack' | 'cadence'): Promise<Loaded> {
  vi.resetModules();
  if (sender !== undefined) vi.stubEnv('VITE_MR_MOVE_SENDER', sender);
  const wasm = await import('../../../client-wasm/pkg/client_wasm.js');
  const session = await import('./session');
  const feedback = await import('./feedback');
  const inputState = await import('./inputState');
  const screenContext = await import('./screenContext');
  const frames = await import('./frames');
  const config = await import('./config');
  const map = await import('../render/map');
  const i18n = await import('../ui/i18n/resolver');
  const telemetryModule = await import('../observability/telemetry');
  const mv = await import('./movement');
  feedback.installHintHost({
    menuOnTop: () => frames.menuPlace() === 'top',
    repaintMenu: () => {},
  });
  loaded = {
    mv,
    session,
    feedback,
    inputState,
    screenContext,
    frames,
    config,
    map,
    i18n,
    telemetryModule,
    wasm,
  };
  expect(mv.rawMap.zone_id, 'fixture: a fresh module draws zone 0').toBe(0);
  return loaded;
}

const EXPORTS = [
  'adoptRenderer',
  'adoptTelemetry',
  'estimatedLeadMs',
  'frameMs',
  'holdReplayRejectCount',
  'introHeld',
  'jump',
  'lastRendered',
  'moveRejectCount',
  'moveSendCount',
  'noteRejoinHydrated',
  'predictor',
  'rawMap',
  'reconcileFromStore',
  'releaseIfLetGo',
  'releaseOnFocusLoss',
  'releaseSendCount',
  'renderer',
  'resetPredictionState',
  'resetSenderForReconnect',
  'revealWorldAfterScopeEdge',
  'sawFractionalOwnMotion',
  'sendIntent',
  'setRawMapZoneForTest',
  'step',
  'stepWorldFrame',
  'switchZone',
  'telemetry',
  'unsettledStepCount',
  'zoneSwapHeld',
  'zoneWarps',
];

/** The clock reading every test starts at (the frame window is seeded from it at import). */
const T0 = 10_000;
const clock = { t: T0 };

const ME = 'a1'.repeat(32);
const OWN = 1n;
const REMOTE = 2n;

/** A character row; by default the own one, on the walkable tile (1,1) of zone 0, acked at 0. */
function character(over: Partial<StoreCharacter> = {}): StoreCharacter {
  return {
    entityId: OWN,
    zoneId: 0,
    tileX: 1,
    tileY: 1,
    facing: 'South',
    action: 'Idle',
    moveStartedAtMs: 0n,
    ackedSeq: 0n,
    writtenAtMs: 0n,
    held: false,
    ...over,
  };
}

/** A remote character row at (5,5) of zone 0. */
function remote(over: Partial<StoreCharacter> = {}): StoreCharacter {
  return character({ entityId: REMOTE, tileX: 5, tileY: 5, facing: 'West', ...over });
}

const PLAYER: StorePlayer = {
  identity: ME,
  entityId: OWN,
  name: 'me',
  online: true,
  discriminator: 1,
  leadLevel: 0,
};

interface MoveCall {
  readonly input: SdkMoveInput;
  readonly seq: bigint;
}

interface Settle {
  readonly resolve: () => void;
  readonly reject: (err: unknown) => void;
}

interface FakeLink {
  readonly link: ConnLink;
  /** Every `enqueueMove` call, oldest first. */
  readonly calls: MoveCall[];
  /** Each call's settle handles, in call order. */
  readonly settles: Settle[];
  /** The argument of every `releaseMove` call, oldest first. */
  readonly releases: unknown[];
  /** Each `releaseMove` call's settle handles, in call order. */
  readonly releaseSettles: Settle[];
  readonly state: { frozen: boolean; noLive?: boolean; onSend: () => void };
}

function fakeLink(): FakeLink {
  const calls: MoveCall[] = [];
  const settles: Settle[] = [];
  const releases: unknown[] = [];
  const releaseSettles: Settle[] = [];
  const state: { frozen: boolean; noLive?: boolean; onSend: () => void } = {
    frozen: false,
    onSend: (): void => undefined,
  };
  const reducers = {
    enqueueMove: (args: MoveCall): Promise<void> => {
      state.onSend();
      calls.push(args);
      return new Promise<void>((resolve, reject) => {
        settles.push({ resolve: () => resolve(), reject });
      });
    },
    releaseMove: (args: unknown): Promise<void> => {
      releases.push(args);
      return new Promise<void>((resolve, reject) => {
        releaseSettles.push({ resolve: () => resolve(), reject });
      });
    },
  };
  const link = {
    linkFrozen: (): boolean => state.frozen,
    sessionState: (): string => 'hidden',
    live: () => (state.noLive === true ? undefined : { reducers }),
  };
  return { link: link as unknown as ConnLink, calls, settles, releases, releaseSettles, state };
}

/** The release seam movement.ts is contracted to export (wr261204-w.4), read through the module. */
interface ReleaseSeam {
  readonly releaseIfLetGo: () => void;
  readonly releaseSendCount: number;
}
const seam = (m: Loaded): ReleaseSeam => m.mv as unknown as ReleaseSeam;

interface RenderCall {
  readonly entities: readonly RenderEntity[];
  readonly camX: number | undefined;
  readonly camY: number | undefined;
  readonly frame: unknown;
}

interface FakeRenderer {
  readonly renderer: WorldRenderer;
  readonly setMaps: RawTileMap[];
  readonly renders: RenderCall[];
  readonly state: { throwOnSetMap: boolean; onSetMap: () => void };
}

function fakeRenderer(throwOnSetMap = false): FakeRenderer {
  const setMaps: RawTileMap[] = [];
  const renders: RenderCall[] = [];
  const state = { throwOnSetMap, onSetMap: (): void => undefined };
  const r = {
    setMap: (raw: RawTileMap): void => {
      setMaps.push(raw);
      state.onSetMap();
      if (state.throwOnSetMap) throw new Error('setMap refused the map');
    },
    render: (
      entities: readonly RenderEntity[],
      camX?: number,
      camY?: number,
      frame?: unknown,
    ): void => {
      renders.push({ entities, camX, camY, frame });
    },
    screenFor: (world: { x: number; y: number }) => world,
  };
  return { renderer: r as unknown as WorldRenderer, setMaps, renders, state };
}

interface FakeTelemetry {
  readonly telemetry: ClientTelemetry;
  /** The argument of every call of `name`, oldest first. */
  readonly args: (name: keyof ClientTelemetry) => unknown[];
}

function fakeTelemetry(over: Partial<ClientTelemetry> = {}): FakeTelemetry {
  const calls: { readonly name: keyof ClientTelemetry; readonly arg: unknown }[] = [];
  const rec =
    (name: keyof ClientTelemetry) =>
    (arg?: unknown): void => {
      calls.push({ name, arg });
    };
  const telemetry: ClientTelemetry = {
    recordFrameSample: rec('recordFrameSample'),
    recordInterpGap: rec('recordInterpGap'),
    recordReconcile: rec('recordReconcile'),
    recordCorrection: rec('recordCorrection'),
    recordIntentReject: rec('recordIntentReject'),
    recordRtt: rec('recordRtt'),
    recordWasmReady: rec('recordWasmReady'),
    setZone: rec('setZone'),
    ...over,
  };
  return {
    telemetry,
    args: (name) => calls.filter((c) => c.name === name).map((c) => c.arg),
  };
}

/** ME on a live link: the identity and the connection adopted, no rows yet. */
function connect(m: Loaded): FakeLink {
  const link = fakeLink();
  m.session.adoptIdentity(ME);
  m.session.adoptConnection(link.link);
  return link;
}

/** ME connected, with its player row and its character row (`over` on the default own row),
 *  reconciled at the clock's reading. */
function join(m: Loaded, over: Partial<StoreCharacter> = {}): FakeLink {
  const link = connect(m);
  m.session.store.upsertPlayer(PLAYER);
  m.session.store.upsertCharacter(character(over), clock.t);
  m.mv.reconcileFromStore();
  return link;
}

/** Drain the pending microtasks (the `.then` / `.catch` legs of a settled send). */
async function flush(): Promise<void> {
  let p: Promise<void> = Promise.resolve();
  for (let i = 0; i < 10; i += 1) p = p.then(() => undefined);
  await p;
}

/** Run `run(0)` … `run(n - 1)` one after the other. */
async function inSequence(n: number, run: (i: number) => Promise<void>): Promise<void> {
  await Array.from({ length: n }, (_, i) => i).reduce<Promise<void>>(
    (prev, i) => prev.then(() => run(i)),
    Promise.resolve(),
  );
}

/** Send one Step East and reject its reducer call with the clock at `at`. */
async function sendAndReject(m: Loaded, link: FakeLink, at: number): Promise<void> {
  const before = link.settles.length;
  m.mv.step('East');
  expect(link.settles.length, 'fixture: the step is sent').toBe(before + 1);
  clock.t = at;
  link.settles.at(-1)?.reject(new Error('rejected'));
  await flush();
}

/** How many `content-stale` reports the error ring holds. */
function contentStaleReports(m: Loaded): number {
  const text = m.i18n.t('chrome.status.contentStale');
  return m.feedback.errorRing.snapshot().filter((r) => r.message === text).length;
}

/** The movement-rejection breadcrumbs in the error ring, oldest first. */
function breadcrumbs(m: Loaded): string[] {
  return m.feedback.errorRing
    .snapshot()
    .filter((r) => r.source === 'reducer' && r.message.startsWith(m.feedback.MOVE_REJECT_PREFIX))
    .map((r) => r.message);
}

function zoneChanges(m: Loaded) {
  return m.feedback.eventRing.snapshot().filter((e) => e.kind === 'zoneChange');
}

const ids = (entities: readonly RenderEntity[]): bigint[] => entities.map((e) => e.entityId);
const entity = (entities: readonly RenderEntity[], id: bigint): RenderEntity | undefined =>
  entities.find((e) => e.entityId === id);
const cam = (call: RenderCall | undefined): (number | undefined)[] => [call?.camX, call?.camY];

/** Open the help frame the way a player open does (its probe reads its own shown flag). */
function openHelp(m: Loaded): void {
  let shown = false;
  const open: FrameOpen = {
    probe: () => shown,
    hide: () => {
      shown = false;
    },
    view: () => undefined,
  };
  m.frames.openFrame('helpView', open, () => {
    shown = true;
  });
}

/** The own character, seeded at (1,1), steps East and is drawn half way: frames at T0, T0 + 16
 *  (the drain) and T0 + 116. */
function slideHalfTile(m: Loaded): void {
  m.mv.stepWorldFrame(T0);
  m.mv.step('East');
  m.mv.stepWorldFrame(T0 + 16);
  m.mv.stepWorldFrame(T0 + 116);
}

type Tile = { readonly x: number; readonly y: number };

interface Contrast {
  readonly from: Tile;
  readonly dir: WasmDirection;
  readonly to: Tile;
}

const STEPS: readonly { readonly dir: WasmDirection; readonly dx: number; readonly dy: number }[] =
  [
    { dir: 'North', dx: 0, dy: -1 },
    { dir: 'South', dx: 0, dy: 1 },
    { dir: 'East', dx: 1, dy: 0 },
    { dir: 'West', dx: -1, dy: 0 },
  ];

function openTile(map: RawTileMap, x: number, y: number): boolean {
  return (
    x >= 0 && y >= 0 && x < map.width && y < map.height && map.walkable[y * map.width + x] === true
  );
}

function isWarp(map: RawTileMap, x: number, y: number): boolean {
  return (map.warps ?? []).some((w) => w.from.x === x && w.from.y === y);
}

/** A tile open in both maps with a neighbour, inside both grids, open in exactly one of them; no
 *  warp tile on either map. */
function contrastStep(a: RawTileMap, b: RawTileMap): Contrast {
  const width = Math.min(a.width, b.width);
  const height = Math.min(a.height, b.height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      if (!openTile(a, x, y) || !openTile(b, x, y) || isWarp(a, x, y) || isWarp(b, x, y)) continue;
      for (const { dir, dx, dy } of STEPS) {
        const to = { x: x + dx, y: y + dy };
        if (to.x < 0 || to.y < 0 || to.x >= width || to.y >= height) continue;
        if (isWarp(a, to.x, to.y) || isWarp(b, to.x, to.y)) continue;
        if (openTile(a, to.x, to.y) !== openTile(b, to.x, to.y)) return { from: { x, y }, dir, to };
      }
    }
  }
  throw new Error('fixture: zones 0 and 1 share no open tile whose neighbour differs');
}

/** Where the contrast's Step lands on `map`. */
function landing(map: RawTileMap, c: Contrast): Tile {
  return openTile(map, c.to.x, c.to.y) ? c.to : c.from;
}

type BattleFrameModule = typeof import('./battleFrame');

/** The PvP battle of ME the battle-frame tests show: the deploy panel, then the results. */
const BATTLE = 31n;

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

/** The rows of BATTLE in `phase`: Ongoing while Deploying, lost by ME once Finished. */
function putBattle(m: Loaded, phase: 'Deploying' | 'Finished'): void {
  const battle: StoreBattle = {
    battleId: BATTLE,
    playerIdentity: ME,
    opponentIdentity: 'b2'.repeat(32),
    outcome: phase === 'Finished' ? 'SideBWins' : 'Ongoing',
    turnNumber: 1,
    sideA: { active: 0, team: [BATTLE_MONSTER] },
    sideB: { active: 0, team: [BATTLE_MONSTER] },
    partyMonsterIds: [],
    opponentMonsterIds: [],
    createdAtMs: 0n,
    weather: null,
  };
  const tactical: StoreTacticalBattle = {
    battleId: BATTLE,
    kind: 'Pvp',
    format: 1,
    mapId: 1,
    contentVersion: 1,
    phase,
    round: 0,
    initiative: [],
    turnIdx: 0,
    turnState: { kind: 'NotActive' },
    tiePrioritySide: 'A',
    pendingPadMs: 0,
    attackDamageDealtA: 0,
    attackDamageDealtB: 0,
  };
  m.session.store.upsertBattle(battle);
  m.session.store.reconcileTacticalBattlesFromView([tactical]);
}

/** The battle frame mounted over the registry's own stack, showing BATTLE (Deploying). ME must be
 *  adopted. */
async function showBattle(m: Loaded): Promise<BattleFrameModule> {
  const bf = await import('./battleFrame');
  const cp = await import('./commandPort');
  cp.installCommandPort({ dispatch: () => Promise.resolve(), applyStack: () => undefined });
  bf.installBattlePort({
    stack: () => m.frames.contextStack,
    clearOutcomeEdge: m.frames.clearOutcomeEdge,
  });
  const mount = document.createElement('div');
  document.body.append(mount);
  bf.mountBattleFrame(mount);
  putBattle(m, 'Deploying');
  bf.refreshBattle();
  expect(bf.deployPanel?.visible, 'fixture: the battle is shown').toBe(true);
  return bf;
}

/** `showBattle`, then the battle lost: its results panel shows, undismissed. */
async function showResults(m: Loaded): Promise<BattleFrameModule> {
  const bf = await showBattle(m);
  putBattle(m, 'Finished');
  bf.refreshBattle();
  expectResultsKept(bf, 'fixture');
  return bf;
}

/** The results show, with the battle seen and not dismissed. */
function expectResultsKept(bf: BattleFrameModule, label: string): void {
  expect(bf.battleSynced, `${label}: a battle has been seen`).toBe(true);
  expect(bf.dismissedBattleId, `${label}: none is dismissed`).toBeNull();
  expect(bf.battleFrameShown(), `${label}: the battle frame is shown`).toBe(true);
  expect(bf.resultsPanel?.visible, `${label}: by the results panel`).toBe(true);
}

/** ME's clock window of BATTLE opened at `windowOpenMs`, fed to the server clock at `t`. */
function feedWindow(m: Loaded, bf: BattleFrameModule, windowOpenMs: bigint, t: number): void {
  const row: StoreBattleClock = {
    clockId: 32n,
    battleId: BATTLE,
    side: 'A',
    player: ME,
    windowSeq: 1,
    windowOpenMs,
    deadlineMs: null,
    windowsThisUnitTurn: 1,
    idleMsTotal: 0n,
    autopassCount: 0,
  };
  m.session.store.reconcileBattleClocksFromView([row]);
  clock.t = t;
  bf.feedServerClock();
}

describe('shell/movement', () => {
  beforeEach(() => {
    clock.t = T0;
    vi.spyOn(performance, 'now').mockImplementation(() => clock.t);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    loaded?.wasm.set_active_zone(0);
    loaded = undefined;
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    document.body.replaceChildren();
    vi.resetModules();
  });

  it('exports exactly the thirty-one runtime names, with the owner functions typed as contracted', async () => {
    // expectTypeOf is checked by tsc over the test files and does nothing at run time.
    expectTypeOf<keyof MovementModule>().toEqualTypeOf<
      | 'adoptRenderer'
      | 'adoptTelemetry'
      | 'estimatedLeadMs'
      | 'frameMs'
      | 'holdReplayRejectCount'
      | 'introHeld'
      | 'jump'
      | 'lastRendered'
      | 'moveRejectCount'
      | 'moveSendCount'
      | 'noteRejoinHydrated'
      | 'predictor'
      | 'rawMap'
      | 'reconcileFromStore'
      | 'releaseIfLetGo'
      | 'releaseOnFocusLoss'
      | 'releaseSendCount'
      | 'renderer'
      | 'resetPredictionState'
      | 'resetSenderForReconnect'
      | 'revealWorldAfterScopeEdge'
      | 'sawFractionalOwnMotion'
      | 'sendIntent'
      | 'setRawMapZoneForTest'
      | 'step'
      | 'stepWorldFrame'
      | 'switchZone'
      | 'telemetry'
      | 'unsettledStepCount'
      | 'zoneSwapHeld'
      | 'zoneWarps'
    >();
    expectTypeOf<MovementModule['unsettledStepCount']>().toEqualTypeOf<() => number>();
    expectTypeOf<MovementModule['estimatedLeadMs']>().toEqualTypeOf<(now: number) => number>();
    expectTypeOf<MovementModule['zoneSwapHeld']>().toEqualTypeOf<() => boolean>();
    expectTypeOf<MovementModule['introHeld']>().toEqualTypeOf<(now: number) => boolean>();
    expectTypeOf<MovementModule['holdReplayRejectCount']>().toEqualTypeOf<number>();
    expectTypeOf<MovementModule['resetSenderForReconnect']>().toEqualTypeOf<
      (sameIdentity: boolean) => void
    >();
    expectTypeOf<MovementModule['noteRejoinHydrated']>().toEqualTypeOf<
      (rowsAlive: boolean) => void
    >();
    expectTypeOf<MovementModule['adoptRenderer']>().toEqualTypeOf<(r: WorldRenderer) => void>();
    expectTypeOf<MovementModule['adoptTelemetry']>().toEqualTypeOf<(t: ClientTelemetry) => void>();
    expectTypeOf<MovementModule['stepWorldFrame']>().toEqualTypeOf<(now: number) => void>();
    expectTypeOf<MovementModule['setRawMapZoneForTest']>().toEqualTypeOf<
      (zoneId: number) => void
    >();
    expectTypeOf<MovementModule['revealWorldAfterScopeEdge']>().toEqualTypeOf<
      (settled: boolean) => void
    >();
    expectTypeOf<MovementModule['renderer']>().toEqualTypeOf<WorldRenderer | undefined>();
    expectTypeOf<MovementModule['telemetry']>().toEqualTypeOf<ClientTelemetry>();
    expectTypeOf<MovementModule['lastRendered']>().toEqualTypeOf<readonly RenderEntity[]>();
    expectTypeOf<MovementModule['predictor']>().toEqualTypeOf<DatedPredictor>();
    expectTypeOf<MovementModule['sawFractionalOwnMotion']>().toEqualTypeOf<boolean>();
    expectTypeOf<MovementModule['moveSendCount']>().toEqualTypeOf<number>();
    expectTypeOf<MovementModule['moveRejectCount']>().toEqualTypeOf<number>();
    expectTypeOf<MovementModule['step']>().toEqualTypeOf<(dir: WasmDirection) => void>();
    expectTypeOf<MovementModule['jump']>().toEqualTypeOf<() => void>();
    expectTypeOf<MovementModule['sendIntent']>().toEqualTypeOf<(input: WasmMoveInput) => void>();
    expectTypeOf<MovementModule['zoneWarps']>().toEqualTypeOf<
      (zoneId: number) => readonly RawWarpDef[]
    >();
    expectTypeOf<MovementModule['switchZone']>().toEqualTypeOf<(newZoneId: number) => void>();
    expectTypeOf<MovementModule['reconcileFromStore']>().toEqualTypeOf<() => void>();
    expectTypeOf<MovementModule['resetPredictionState']>().toEqualTypeOf<() => void>();
    expectTypeOf<MovementModule['frameMs']>().toEqualTypeOf<() => number>();
    expectTypeOf<MovementModule['releaseIfLetGo']>().toEqualTypeOf<() => void>();
    expectTypeOf<MovementModule['releaseOnFocusLoss']>().toEqualTypeOf<() => void>();
    expectTypeOf<MovementModule['releaseSendCount']>().toEqualTypeOf<number>();
    const m = await fresh();
    expect(Object.keys(m.mv).sort()).toEqual(EXPORTS);
  });

  it('importing the module registers no store, window or document listener and writes nothing to the document', async () => {
    vi.resetModules();
    // Every module it imports loads first, so the import below evaluates the module's own scope.
    await import('../../../client-wasm/pkg/client_wasm.js');
    const session = await import('./session');
    await import('./config');
    await import('./feedback');
    await import('./inputState');
    await import('./screenContext');
    await import('./battleFrame');
    await import('./frames');
    await import('../convert/convert');
    await import('../net/devLog');
    await import('../net/worldScope');
    await import('../net/zoneSyncGuard');
    await import('../observability/frameWindow');
    await import('../observability/telemetry');
    await import('../prediction/heldKeys');
    await import('../prediction/predictor');
    await import('../render/map');
    await import('../render/renderResolver');
    await import('../ui/eventRing');
    await import('../ui/i18n/resolver');
    const onBatch = vi.spyOn(session.store, 'onBatchApplied');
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

    // Undone by assigning the saved function back: on the global `window`, addEventListener is an
    // own accessor, so restoring a property descriptor would leave this wrapper in place.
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

      await import('./movement');
      expect(seen).toEqual([]);
      expect(onBatch).not.toHaveBeenCalled();
      expect(document.body.innerHTML).toBe('<p id="sentinel">x</p>');
      expect(document.head.innerHTML).toBe(head);
      expect(document.documentElement.outerHTML).toBe(page);
    } finally {
      for (const u of undo) u();
      for (const [el, name, value] of stripped) el.setAttribute(name, value);
    }
  });

  it('a fresh module draws zone 0 and holds no renderer, the no-op telemetry, zero counters and nothing drawn', async () => {
    const m = await fresh();
    expect(m.mv.rawMap.zone_id).toBe(0);
    expect(m.mv.renderer).toBeUndefined();
    expect(m.mv.telemetry).toBe(m.telemetryModule.NOOP_TELEMETRY);
    expect(m.mv.moveSendCount).toBe(0);
    expect(m.mv.moveRejectCount).toBe(0);
    expect(m.mv.sawFractionalOwnMotion).toBe(false);
    expect(m.mv.lastRendered).toEqual([]);
    expect(m.mv.predictor.predicted).toBeUndefined();
  });

  describe('the owner functions', () => {
    // kills: a renderer mount that leaves the binding unset, or a world step that draws elsewhere
    it('adoptRenderer mounts the renderer the world step draws through', async () => {
      const m = await fresh();
      expect(m.mv.renderer).toBeUndefined();
      const r = fakeRenderer();
      m.mv.adoptRenderer(r.renderer);
      expect(m.mv.renderer).toBe(r.renderer);
      m.mv.stepWorldFrame(T0);
      expect(r.renders).toHaveLength(1);
    });

    // kills: a telemetry mount that leaves the no-op in place
    it('adoptTelemetry mounts the telemetry handle the reconcile records through', async () => {
      const m = await fresh();
      expect(m.mv.telemetry).toBe(m.telemetryModule.NOOP_TELEMETRY);
      const t = fakeTelemetry();
      m.mv.adoptTelemetry(t.telemetry);
      expect(m.mv.telemetry).toBe(t.telemetry);
      join(m);
      expect(t.args('recordReconcile')).toHaveLength(1);
    });

    // kills: a test-only zone setter that runs any part of the switch protocol, the movement rule's zone included
    it("setRawMapZoneForTest sets the module's map to the asked zone without the switch: no draw call, the same predictor, no zone report, the movement rule's zone unchanged", async () => {
      const m = await fresh();
      const r = fakeRenderer();
      const t = fakeTelemetry();
      m.mv.adoptRenderer(r.renderer);
      m.mv.adoptTelemetry(t.telemetry);
      const zone0 = m.wasm.zone_map(0) as RawTileMap;
      const zone1 = m.wasm.zone_map(1) as RawTileMap;
      const c = contrastStep(zone0, zone1);
      expect(landing(zone1, c), 'fixture: the zones disagree').not.toEqual(landing(zone0, c));
      join(m, { zoneId: 0, tileX: c.from.x, tileY: c.from.y });
      const predictor = m.mv.predictor;
      m.mv.setRawMapZoneForTest(1);
      expect(m.mv.rawMap.zone_id).toBe(1);
      expect(r.setMaps).toEqual([]);
      expect(m.mv.predictor).toBe(predictor);
      expect(t.args('setZone')).toEqual([]);
      m.mv.step(c.dir);
      m.mv.stepWorldFrame(T0 + 16);
      expect(m.mv.predictor.predicted?.pos, 'a predicted step still obeys zone 0').toEqual(
        landing(zone0, c),
      );
    });

    // kills: a test-only zone setter that swallows an unknown zone or replaces the map before it throws
    it('setRawMapZoneForTest refuses a zone the content lacks with a named error and its cause, and keeps the map', async () => {
      const m = await fresh();
      const map = m.mv.rawMap;
      let caught: unknown;
      try {
        m.mv.setRawMapZoneForTest(999);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(Error);
      expect((caught as Error).message).toBe('[test] zone_map(999) not found in content');
      expect((caught as Error).cause).toBeDefined();
      expect(m.mv.rawMap).toBe(map);
    });

    // kills: a reveal that ignores the edge, or reads the own character as always held
    it('an unsettled scope edge with no own character hides the world, and a settled edge reveals it', async () => {
      const m = await fresh();
      m.session.store.upsertCharacter(remote(), T0);
      m.mv.stepWorldFrame(T0);
      expect(ids(m.mv.lastRendered), 'fixture: a revealed world draws the remote').toEqual([
        REMOTE,
      ]);
      m.mv.revealWorldAfterScopeEdge(false);
      m.mv.stepWorldFrame(T0 + 16);
      expect(m.mv.lastRendered).toEqual([]);
      m.mv.revealWorldAfterScopeEdge(true);
      m.mv.stepWorldFrame(T0 + 32);
      expect(ids(m.mv.lastRendered)).toEqual([REMOTE]);
    });

    // kills: a reveal that reads the own character as never held
    it('an unsettled scope edge while the own character is held keeps a revealed world drawn', async () => {
      const m = await fresh();
      join(m);
      m.mv.revealWorldAfterScopeEdge(false);
      m.mv.stepWorldFrame(T0);
      expect(ids(m.mv.lastRendered)).toEqual([OWN]);
    });

    // kills: a reveal that drops the current state, so an unsettled edge reveals a hidden world
    it('an unsettled scope edge keeps a hidden world hidden, own character held or not', async () => {
      const m = await fresh();
      m.mv.revealWorldAfterScopeEdge(false);
      join(m);
      m.mv.revealWorldAfterScopeEdge(false);
      m.mv.stepWorldFrame(T0);
      expect(m.mv.lastRendered).toEqual([]);
    });
  });

  describe('stepWorldFrame', () => {
    // kills: a held step that skips the movement gate
    it('sends no Step for a held direction while a frame is on the stack, and sends it once the frame closes', async () => {
      const m = await fresh();
      const link = join(m);
      // The own avatar is drawn: from the next frame a committed hold may step.
      m.mv.stepWorldFrame(T0);
      openHelp(m);
      m.inputState.held.press('East', T0 - 200);
      expect(m.frames.movementGate(), 'fixture: the frame shuts the movement gate').toBe(false);
      m.mv.stepWorldFrame(T0 + 16);
      expect(link.calls).toEqual([]);
      expect(m.mv.predictor.queueDepth).toBe(0);
      m.frames.hideFrame('helpView');
      m.frames.syncStack();
      expect(m.frames.movementGate(), 'fixture: the frame is closed').toBe(true);
      m.mv.stepWorldFrame(T0 + 32);
      expect(link.calls.map((c) => c.input)).toEqual([moveInputToSdk({ Step: 'East' })]);
    });

    // kills: a world step that hands the renderer other entities, camera or clock than it resolved, or draws another zone
    it('draws what it resolved for the drawn zone, at the own tile, with the frame clock', async () => {
      const m = await fresh();
      const r = fakeRenderer();
      m.mv.adoptRenderer(r.renderer);
      join(m);
      m.session.store.upsertCharacter(remote(), T0);
      m.session.store.upsertCharacter(
        character({ entityId: 3n, zoneId: 1, tileX: 4, tileY: 4 }),
        T0,
      );
      m.mv.stepWorldFrame(T0);
      expect(m.mv.lastRendered).toEqual([
        { entityId: OWN, x: 1, y: 1, action: 'Idle', facing: 'South' },
        { entityId: REMOTE, x: 5, y: 5, action: 'Idle', facing: 'West' },
      ]);
      expect(r.renders).toHaveLength(1);
      const call = r.renders[0]!;
      expect(call.entities).toBe(m.mv.lastRendered);
      expect(cam(call)).toEqual([1, 1]);
      expect(call.frame).toEqual({
        nowMs: T0,
        reduceMotion: m.screenContext.motionPreference.reduceMotion,
      });
    });

    // kills: a world step that drains the predictor on performance.now() instead of the frame clock it is given
    it('drains on the frame clock passed in, not on the performance clock', async () => {
      const m = await fresh();
      join(m);
      m.mv.step('East');
      // The step is sent at T0, so its slot starts at T0 on the frame clock.
      clock.t = T0 + 1000;
      m.mv.stepWorldFrame(T0 - 300);
      expect(m.mv.predictor.predicted?.pos, 'not yet due at the frame clock').toEqual({
        x: 1,
        y: 1,
      });
      clock.t = T0 - 300;
      m.mv.stepWorldFrame(T0 + 16);
      expect(m.mv.predictor.predicted?.pos, 'due at the frame clock').toEqual({ x: 2, y: 1 });
    });

    // kills: a render call whose terrain clock reads performance.now() instead of the frame clock
    it('hands the renderer the frame clock passed in, not the performance clock', async () => {
      const m = await fresh();
      const r = fakeRenderer();
      m.mv.adoptRenderer(r.renderer);
      clock.t = T0 + 5000;
      m.mv.stepWorldFrame(T0 + 16);
      expect(r.renders).toHaveLength(1);
      expect(r.renders[0]?.frame).toEqual({
        nowMs: T0 + 16,
        reduceMotion: m.screenContext.motionPreference.reduceMotion,
      });
    });

    // kills: a fractional-motion latch that never sets on the own entity's slide
    it('latches fractional own motion once the own entity is drawn between tiles', async () => {
      const m = await fresh();
      join(m);
      expect(m.screenContext.motionPreference.reduceMotion, 'fixture: motion is not reduced').toBe(
        false,
      );
      m.mv.stepWorldFrame(T0);
      m.mv.step('East');
      m.mv.stepWorldFrame(T0 + 16);
      expect(m.mv.sawFractionalOwnMotion, 'an own entity drawn on a tile does not latch').toBe(
        false,
      );
      m.mv.stepWorldFrame(T0 + 116);
      expect(entity(m.mv.lastRendered, OWN)?.x, 'fixture: drawn half way').toBe(1.5);
      expect(m.mv.sawFractionalOwnMotion).toBe(true);
    });

    // kills: a held direction whose commit is read on performance.now() instead of the frame clock
    it('sends the Step of a held direction once the frame clock passed in has reached the commit threshold, though the performance clock stands at the press [rb-179.1]', async () => {
      const m = await fresh();
      const link = join(m);
      // The own avatar is drawn: from the next frame a committed hold may step.
      m.mv.stepWorldFrame(T0);
      m.inputState.held.press('East', T0);
      m.mv.stepWorldFrame(T0 + HOLD_COMMIT_MS - 1);
      expect(link.calls, 'fixture: not committed one ms before the threshold').toEqual([]);
      m.mv.stepWorldFrame(T0 + HOLD_COMMIT_MS);
      expect(performance.now(), 'fixture: the performance clock stands at the press').toBe(T0);
      expect(link.calls.map((c) => c.input)).toEqual([moveInputToSdk({ Step: 'East' })]);
    });

    // kills: a snap of the drain that never reaches the resolver, so the step slides after the gap
    it('a one-tile step that begins on the first frame after a long gap is drawn on its tile, with no slide [rb-179.1]', async () => {
      const m = await fresh();
      join(m);
      const drawn = (): (number | undefined)[] => {
        const own = entity(m.mv.lastRendered, OWN);
        return [own?.x, own?.y];
      };
      m.mv.stepWorldFrame(T0);
      expect(drawn(), 'fixture: drawn on the tile it leaves').toEqual([1, 1]);
      // Five steps without a frame: past the gap the predictor snaps on.
      const late = T0 + 5 * m.config.STEP_MS;
      clock.t = late;
      m.mv.step('East');
      m.mv.stepWorldFrame(late);
      expect(m.mv.predictor.predicted?.pos, 'fixture: the step begins in that frame').toEqual({
        x: 2,
        y: 1,
      });
      expect(drawn(), 'the frame after the gap').toEqual([2, 1]);
      m.mv.stepWorldFrame(late + m.config.STEP_MS / 2);
      expect(drawn(), 'half a step later').toEqual([2, 1]);
    });

    // kills: a fractional-motion latch that reads x alone
    it('latches fractional own motion on a slide along y, x staying whole [rb-179.1]', async () => {
      const m = await fresh();
      const map = m.wasm.zone_map(0) as RawTileMap;
      const floor = (x: number, y: number): boolean => openTile(map, x, y) && !isWarp(map, x, y);
      const from = map.walkable
        .map((_, i) => ({ x: i % map.width, y: Math.floor(i / map.width) }))
        .find((t) => floor(t.x, t.y) && floor(t.x, t.y + 1));
      if (from === undefined) throw new Error('fixture: zone 0 has no floor tile south of another');
      join(m, { tileX: from.x, tileY: from.y });
      m.mv.stepWorldFrame(T0);
      m.mv.step('South');
      m.mv.stepWorldFrame(T0 + 16);
      expect(m.mv.sawFractionalOwnMotion, 'fixture: not latched on a whole tile').toBe(false);
      m.mv.stepWorldFrame(T0 + 116);
      const own = entity(m.mv.lastRendered, OWN);
      expect([own?.x, own?.y], 'fixture: drawn half way along y').toEqual([from.x, from.y + 0.5]);
      expect(m.mv.sawFractionalOwnMotion).toBe(true);
    });

    // kills: a fractional-motion latch that follows the last frame drawn
    it('fractional own motion stays latched on the frames that draw the own entity on a whole tile after the slide [rb-179.1]', async () => {
      const m = await fresh();
      join(m);
      slideHalfTile(m);
      expect(m.mv.sawFractionalOwnMotion, 'fixture: the slide latched').toBe(true);
      m.mv.stepWorldFrame(T0 + 216);
      m.mv.stepWorldFrame(T0 + 232);
      const own = entity(m.mv.lastRendered, OWN);
      expect([own?.x, own?.y], 'fixture: the slide has ended on its tile').toEqual([2, 1]);
      expect(m.mv.sawFractionalOwnMotion).toBe(true);
    });

    // kills: a camera that stays at the origin, or follows another entity than the own one
    it('the camera follows the own entity as it slides', async () => {
      const m = await fresh();
      const r = fakeRenderer();
      m.mv.adoptRenderer(r.renderer);
      m.session.store.upsertCharacter(remote(), T0);
      join(m);
      slideHalfTile(m);
      expect(r.renders.map(cam)).toEqual([
        [1, 1],
        [1, 1],
        [1.5, 1],
      ]);
    });

    // kills: a camera that snaps to the origin, on either axis, while the own entity is unresolved
    it('the camera holds the last own position while the own entity is unresolved', async () => {
      const m = await fresh();
      const r = fakeRenderer();
      m.mv.adoptRenderer(r.renderer);
      join(m);
      m.mv.stepWorldFrame(T0);
      m.session.store.removeCharacter(OWN);
      m.mv.stepWorldFrame(T0 + 16);
      expect(entity(m.mv.lastRendered, OWN), 'fixture: the own entity is unresolved').toBe(
        undefined,
      );
      expect(cam(r.renders.at(-1))).toEqual([1, 1]);
    });

    // kills: a frame window rebuilt every frame or seeded at 0, or a sample on every frame
    it('records one frame sample per completed one-second window, carried across frames', async () => {
      const m = await fresh();
      const t = fakeTelemetry();
      m.mv.adoptTelemetry(t.telemetry);
      for (const now of [T0 + 100, T0 + 500, T0 + 999]) m.mv.stepWorldFrame(now);
      expect(t.args('recordFrameSample')).toStrictEqual([]);
      m.mv.stepWorldFrame(T0 + 1000);
      expect(t.args('recordFrameSample')).toStrictEqual([{ fps: 4, maxFrameMs: 499 }]);
      m.mv.stepWorldFrame(T0 + 1500);
      m.mv.stepWorldFrame(T0 + 2000);
      expect(t.args('recordFrameSample')).toStrictEqual([
        { fps: 4, maxFrameMs: 499 },
        { fps: 2, maxFrameMs: 500 },
      ]);
    });
  });

  describe('releasing the held walk [wr261204-w.4]', () => {
    /** A press of East at the world as the router applies it: its Face sent, the direction held. */
    function pressEast(m: Loaded): void {
      m.mv.sendIntent({ Face: 'East' });
      m.inputState.held.press('East', clock.t);
    }

    /** Frames 16 ms apart after T0, `n` of them, starting at T0 + 16 * `from`. */
    function frames(m: Loaded, n: number, from = 1): void {
      for (let i = 0; i < n; i += 1) m.mv.stepWorldFrame(T0 + 16 * (from + i));
    }

    it('after a blur lets go the held direction, the next frame sends one releaseMove and later frames none [wr261204-w.4]', async () => {
      const m = await fresh();
      const link = join(m);
      pressEast(m);
      frames(m, 3);
      expect(link.releases, 'nothing released while East is held').toEqual([]);
      m.inputState.releaseAllInput();
      frames(m, 1, 4);
      expect(link.releases).toEqual([{}]);
      frames(m, 20, 5);
      expect(link.releases).toEqual([{}]);
      expect(seam(m).releaseSendCount).toBe(1);
    });

    it('losing focus or being hidden sends the releaseMove at once, with no frame after it (a hidden tab runs none) [wr261204-w.4]', async () => {
      const m = await fresh();
      const link = join(m);
      pressEast(m);
      frames(m, 3);
      expect(link.releases, 'nothing released while East is held').toEqual([]);
      m.mv.releaseOnFocusLoss();
      expect(m.inputState.held.active(), 'the held direction is dropped').toBe(undefined);
      expect(link.releases, 'sent with no frame in between').toEqual([{}]);
      m.mv.releaseOnFocusLoss();
      frames(m, 10, 4);
      expect(link.releases, 'once per press').toEqual([{}]);
    });

    it('after a frame push clears the held direction, the next frame sends one releaseMove [wr261204-w.4]', async () => {
      const m = await fresh();
      const link = join(m);
      pressEast(m);
      frames(m, 2);
      openHelp(m);
      expect(m.inputState.held.active(), 'fixture: the push cleared the held direction').toBe(
        undefined,
      );
      frames(m, 1, 3);
      expect(link.releases).toEqual([{}]);
      frames(m, 10, 4);
      expect(link.releases).toEqual([{}]);
    });

    it('a direction still held under a closed movement gate is let go: the next frame sends one releaseMove [wr261204-w.4]', async () => {
      const m = await fresh();
      const link = join(m);
      pressEast(m);
      openHelp(m);
      m.inputState.held.press('East', clock.t);
      expect(m.inputState.held.active(), 'fixture: East is still held').toBe('East');
      expect(m.frames.movementGate(), 'fixture: the frame shuts the movement gate').toBe(false);
      frames(m, 1);
      expect(link.releases).toEqual([{}]);
      frames(m, 10, 2);
      expect(link.releases).toEqual([{}]);
    });

    it('a direction held at the open world sends no releaseMove over many frames [wr261204-w.4]', async () => {
      const m = await fresh();
      const link = join(m);
      pressEast(m);
      expect(m.frames.movementGate(), 'fixture: the bare world takes movement').toBe(true);
      frames(m, 40);
      expect(link.releases).toEqual([]);
      expect(seam(m).releaseSendCount).toBe(0);
    });

    it('with nothing ever sent, frames with nothing held send no releaseMove [wr261204-w.4]', async () => {
      const m = await fresh();
      const link = join(m);
      frames(m, 20);
      expect(link.releases).toEqual([]);
      expect(seam(m).releaseSendCount).toBe(0);
    });

    it('a Jump alone owes no release: frames with nothing held send no releaseMove [wr261204-w.4]', async () => {
      const m = await fresh();
      const link = join(m);
      m.mv.jump();
      expect(link.calls, 'fixture: the Jump is sent').toHaveLength(1);
      frames(m, 20);
      expect(link.releases).toEqual([]);
    });

    it('a Step sent with nothing held owes a release: the next frame sends one releaseMove [wr261204-w.4]', async () => {
      const m = await fresh();
      const link = join(m);
      m.mv.step('East');
      expect(link.calls, 'fixture: the Step is sent').toHaveLength(1);
      frames(m, 1);
      expect(link.releases).toEqual([{}]);
      frames(m, 10, 2);
      expect(link.releases).toEqual([{}]);
    });

    it('releaseIfLetGo sends the owed release at once, without a frame, and only once [wr261204-w.4]', async () => {
      const m = await fresh();
      const link = join(m);
      pressEast(m);
      seam(m).releaseIfLetGo();
      expect(link.releases, 'East is still held').toEqual([]);
      m.inputState.held.release('East');
      seam(m).releaseIfLetGo();
      expect(link.releases).toEqual([{}]);
      seam(m).releaseIfLetGo();
      expect(link.releases).toEqual([{}]);
      expect(seam(m).releaseSendCount).toBe(1);
    });

    it('a frozen link sends no release and keeps it owed: once live, the next frame sends one [wr261204-w.4]', async () => {
      const m = await fresh();
      const link = join(m);
      pressEast(m);
      link.state.frozen = true;
      m.inputState.held.clear();
      frames(m, 5);
      expect(link.releases).toEqual([]);
      expect(seam(m).releaseSendCount).toBe(0);
      link.state.frozen = false;
      frames(m, 1, 6);
      expect(link.releases).toEqual([{}]);
      expect(seam(m).releaseSendCount).toBe(1);
      frames(m, 5, 7);
      expect(link.releases).toEqual([{}]);
    });

    it('an unfrozen link with no live handle keeps the release owed [wr261204-w red-team]', async () => {
      const m = await fresh();
      const link = join(m);
      pressEast(m);
      m.inputState.held.clear();
      link.state.noLive = true;
      frames(m, 5);
      expect(link.releases).toEqual([]);
      link.state.noLive = false;
      frames(m, 1, 6);
      expect(link.releases).toEqual([{}]);
    });

    it('a rejected releaseMove is swallowed: no error recorded and no second release [wr261204-w.4]', async () => {
      const m = await fresh();
      const link = join(m);
      pressEast(m);
      m.inputState.held.clear();
      const errorsBefore = m.feedback.errorRing.snapshot().length;
      frames(m, 1);
      expect(link.releaseSettles, 'fixture: the release is sent').toHaveLength(1);
      link.releaseSettles[0]?.reject(new Error('release refused'));
      await flush();
      expect(m.feedback.errorRing.snapshot()).toHaveLength(errorsBefore);
      frames(m, 10, 2);
      expect(link.releases).toEqual([{}]);
    });
  });

  describe('stepWorldFrame remote timeline', () => {
    /** A server epoch instant no seeded field equals. */
    const S = 1_700_000_000_000;

    /** A fresh registry, with the modules that hold the server clock and the remote accounts. */
    async function loadClock() {
      const m = await fresh();
      const bf = await import('./battleFrame');
      const rr = await import('../render/renderResolver');
      return { m, bf, rr };
    }

    /** Write-stamp updates of the drawn zone 0 (`fresh` pins it) arriving 100 ms apart from 9000,
     *  each stamped `offset` after its arrival (no lateness) except the ones `lateBy` names;
     *  `moveStartedAtMs` leads each stamp. */
    function feedClock(
      bf: typeof import('./battleFrame'),
      offset: number,
      lateBy: Readonly<Record<number, number>> = {},
    ): void {
      for (let k = 0; k < 10; k += 1) {
        const arrival = 9_000 + 100 * k;
        const stamp = arrival + offset - (lateBy[k] ?? 0);
        bf.serverClock.offerRow(
          { kind: 'update', fromZoneId: 0 },
          { zoneId: 0, writtenAtMs: BigInt(stamp), moveStartedAtMs: BigInt(stamp + 300) },
          arrival,
          0,
        );
      }
    }

    const frames = (m: Loaded, nows: readonly number[]): void => {
      for (const now of nows) m.mv.stepWorldFrame(now);
    };

    /** The delay of the remote's account of the last frame. */
    function remoteDelay(
      m: Loaded,
      rr: typeof import('../render/renderResolver'),
    ): number | undefined {
      const drawn = entity(m.mv.lastRendered, REMOTE);
      return drawn === undefined ? undefined : rr.whyRemote(drawn)?.delayMs;
    }

    /** The Delta the last frame's timeline carried, as the remote's watcher account reports it. */
    function remoteDelta(
      m: Loaded,
      rr: typeof import('../render/renderResolver'),
    ): number | undefined {
      const drawn = entity(m.mv.lastRendered, REMOTE);
      return drawn === undefined ? undefined : rr.whyRemote(drawn)?.watcher?.deltaMs;
    }

    // kills: a remote drawn anywhere but on its newest row while the clock has no write sample
    it('with no write sample the world frame draws a remote on its newest row with no delay', async () => {
      const { m, rr } = await loadClock();
      m.session.store.upsertCharacter(remote({ tileX: 5, writtenAtMs: BigInt(S) }), 9_000);
      m.session.store.upsertCharacter(remote({ tileX: 6, writtenAtMs: BigInt(S + 200) }), T0 + 250);
      m.mv.stepWorldFrame(T0 + 300);
      expect(entity(m.mv.lastRendered, REMOTE)?.x).toBe(6);
      expect(remoteDelay(m, rr)).toBe(0);
      expect(remoteDelta(m, rr), 'no watcher account').toBeUndefined();
    });

    // kills: a frame floor other than one 60 Hz frame before any interval
    it('the first frame floors Delta at 1000/60 ms', async () => {
      const { m, bf, rr } = await loadClock();
      feedClock(bf, S - 9_000);
      m.session.store.upsertCharacter(remote({ writtenAtMs: BigInt(S) }), 9_000);
      m.mv.stepWorldFrame(T0);
      expect(m.mv.frameMs()).toBe(1000 / 60);
      expect(remoteDelta(m, rr)).toBe(1000 / 60);
    });

    // kills: a floor from the mean, the newest or the largest interval
    it('the frame floor is the median frame interval', async () => {
      const { m, bf, rr } = await loadClock();
      feedClock(bf, S - 9_000);
      m.session.store.upsertCharacter(remote({ writtenAtMs: BigInt(S) }), 9_000);
      // Intervals 10, 10, 10, 50, 50: median 10, mean 26, newest and largest 50.
      frames(m, [T0, T0 + 10, T0 + 20, T0 + 30, T0 + 80, T0 + 130]);
      expect(m.mv.frameMs()).toBe(10);
      expect(remoteDelta(m, rr)).toBe(10);
    });

    // kills: a floor over every interval since import instead of the last eight
    it('the frame floor reads the last eight intervals only', async () => {
      const { m, bf, rr } = await loadClock();
      feedClock(bf, S - 9_000);
      m.session.store.upsertCharacter(remote({ writtenAtMs: BigInt(S) }), 9_000);
      // Eight intervals of 100 ms, then seven of 20 ms: the last eight are one 100 and seven 20s.
      const nows = [T0];
      for (let i = 0; i < 8; i += 1) nows.push((nows.at(-1) ?? T0) + 100);
      for (let i = 0; i < 7; i += 1) nows.push((nows.at(-1) ?? T0) + 20);
      frames(m, nows);
      expect(m.mv.frameMs()).toBe(20);
      expect(remoteDelta(m, rr)).toBe(20);
    });

    // kills: a zero interval (two frames on one clock reading) counted toward the floor
    it('the frame floor counts positive intervals only', async () => {
      const { m, bf, rr } = await loadClock();
      feedClock(bf, S - 9_000);
      m.session.store.upsertCharacter(remote({ writtenAtMs: BigInt(S) }), 9_000);
      // Intervals 40, 0, 0, 0, 40: the positive ones are 40 and 40.
      frames(m, [T0, T0 + 40, T0 + 40, T0 + 40, T0 + 40, T0 + 80]);
      expect(m.mv.frameMs()).toBe(40);
      expect(remoteDelta(m, rr)).toBe(40);
    });

    // kills: a timeline whose Delta is the frame floor alone, ignoring the clock's lateness estimate
    it('a raw Delta above the frame floor is the Delta the remote is drawn with', async () => {
      const { m, bf, rr } = await loadClock();
      // The last update arrives 80 ms late: the p95 lateness of ten samples is 80.
      feedClock(bf, S - 9_000, { 9: 80 });
      m.session.store.upsertCharacter(remote({ writtenAtMs: BigInt(S) }), 9_000);
      m.mv.stepWorldFrame(T0);
      expect(remoteDelta(m, rr)).toBe(80);
    });

    // kills: a gap recorded from arrival gaps before the clock has a write sample
    it('with no write sample the world frame records no interpolation gap', async () => {
      const { m } = await loadClock();
      const t = fakeTelemetry();
      m.mv.adoptTelemetry(t.telemetry);
      join(m);
      m.session.store.upsertCharacter(remote({ writtenAtMs: BigInt(S) }), 9_000);
      m.session.store.upsertCharacter(remote({ tileX: 6, writtenAtMs: BigInt(S + 200) }), 9_250);
      frames(
        m,
        Array.from({ length: 26 }, (_, i) => T0 + 40 * i),
      );
      expect(t.args('recordInterpGap')).toStrictEqual([undefined]);
    });

    // kills: a Delta recorded for a zone with no remote
    it('records no interpolation gap for a zone without a remote', async () => {
      const { m, bf } = await loadClock();
      const t = fakeTelemetry();
      m.mv.adoptTelemetry(t.telemetry);
      join(m);
      feedClock(bf, S - 9_000);
      frames(
        m,
        Array.from({ length: 26 }, (_, i) => T0 + 40 * i),
      );
      expect(t.args('recordInterpGap')).toStrictEqual([undefined]);
    });
  });

  describe('stepWorldFrame under the remote watcher', () => {
    const WATCHER_BRANCHES: readonly string[] = [
      'known',
      'implied',
      'withdraw',
      'stand',
      'place',
      'reduced-motion',
    ];

    /** A frame time of `heldWalk` at which its walker is drawn between its two tiles. */
    const BETWEEN_TILES_AT = T0 + 340;

    async function loadWatcher() {
      const m = await fresh();
      const bf = await import('./battleFrame');
      const rr = await import('../render/renderResolver');
      return { m, bf, rr };
    }

    /** One write sample of `zoneId` stamped at its arrival: the server clock reads local time. */
    function sampleClock(bf: typeof import('./battleFrame'), zoneId: number): void {
      bf.serverClock.offerRow(
        { kind: 'update', fromZoneId: zoneId },
        { zoneId, writtenAtMs: BigInt(T0 - 1_000), moveStartedAtMs: BigInt(T0 - 1_000) },
        T0 - 1_000,
        zoneId,
      );
    }

    /** A remote's held walk: `first` arriving at T0, `second` one tile on at T0 + 270, its slot
     *  at T0 + 200; a world frame every 20 ms from T0 to `until`. */
    function heldWalk(
      m: Loaded,
      zoneId: number,
      first: Tile,
      second: Tile,
      facing: WasmDirection,
      until: number,
    ): void {
      const row = (t: Tile, slot: number, written: number): StoreCharacter =>
        remote({
          zoneId,
          tileX: t.x,
          tileY: t.y,
          facing,
          action: 'Walking',
          held: true,
          moveStartedAtMs: BigInt(slot),
          writtenAtMs: BigInt(written),
        });
      m.session.store.upsertCharacter(row(first, T0 - 200, T0 - 150), T0);
      let secondIn = false;
      for (let now = T0; now <= until; now += 20) {
        if (!secondIn && now >= T0 + 270) {
          m.session.store.upsertCharacter(row(second, T0 + 200, T0 + 250), T0 + 270);
          secondIn = true;
        }
        m.mv.stepWorldFrame(now);
      }
    }

    // kills: a resolver without the store feed, or a world frame that passes resolve no clock reading
    it('the world frame draws a remote through the watcher on a clock reading', async () => {
      const { m, bf, rr } = await loadWatcher();
      sampleClock(bf, 0);
      const resolve = vi.spyOn(rr.RenderResolver.prototype, 'resolve');
      heldWalk(m, 0, { x: 5, y: 5 }, { x: 6, y: 5 }, 'East', T0 + 400);
      const drawn = entity(m.mv.lastRendered, REMOTE);
      expect(drawn, 'the remote is drawn').toBeDefined();
      const why = rr.whyRemote(drawn!);
      expect(why?.watcher, 'a watcher account').toBeDefined();
      expect(WATCHER_BRANCHES).toContain(why?.branch);
      // The row after the first watcher frame reached the watcher through the store feed.
      expect(why?.watcher?.stamps.rowSlotMs).toBe(T0 + 200);
      expect(why?.watcher?.stamps.rowWrittenAtMs).toBe(T0 + 250);
      const input = resolve.mock.calls.at(-1)?.[0];
      expect(input?.timeline, 'a clock reading reaches resolve').toEqual({
        serverNowMs: T0 + 400,
        deltaMs: m.mv.frameMs(),
      });
      expect(typeof input?.isWarp).toBe('function');
      expect(input?.isWarp?.(1, 5), 'zone 0`s warp tile').toBe(true);
      expect(input?.isWarp?.(2, 5)).toBe(false);
    });

    // The removed variables select nothing: a remote is still drawn through its watcher.
    it('with VITE_MR_REMOTE_WATCHER=off and VITE_MR_REMOTE_PLAYBACK=adaptive, the world frame draws a remote through the watcher on a clock reading [wr261204-z.3]', async () => {
      vi.stubEnv('VITE_MR_REMOTE_PLAYBACK', 'adaptive');
      vi.stubEnv('VITE_MR_REMOTE_WATCHER', 'off');
      const m = await load('ack');
      const bf = await import('./battleFrame');
      const rr = await import('../render/renderResolver');
      sampleClock(bf, 0);
      heldWalk(m, 0, { x: 5, y: 5 }, { x: 6, y: 5 }, 'East', T0 + 400);
      const drawn = entity(m.mv.lastRendered, REMOTE);
      expect(drawn, 'the remote is drawn').toBeDefined();
      const why = rr.whyRemote(drawn!);
      expect(why?.watcher, 'a watcher account').toBeDefined();
      expect(WATCHER_BRANCHES).toContain(why?.branch);
      expect(why?.watcher?.stamps.rowSlotMs).toBe(T0 + 200);
      expect(why?.watcher?.stamps.rowWrittenAtMs).toBe(T0 + 250);
    });

    // kills: isWarp not passed to resolve, or read from another zone's map
    it('a remote that stepped onto a warp tile with its key held is not continued off it', async () => {
      const { m, bf, rr } = await loadWatcher();
      m.mv.setRawMapZoneForTest(1);
      const map = m.mv.rawMap;
      expect(isWarp(map, 1, 5), 'fixture: (1,5) is zone 1`s warp tile').toBe(true);
      expect(openTile(map, 1, 6), 'fixture: the tile past it is open').toBe(true);
      sampleClock(bf, 1);
      heldWalk(m, 1, { x: 1, y: 4 }, { x: 1, y: 5 }, 'South', T0 + 1_000);
      const drawn = entity(m.mv.lastRendered, REMOTE);
      expect(rr.whyRemote(drawn!)?.watcher, 'drawn by the watcher').toBeDefined();
      expect([drawn?.x, drawn?.y], 'standing on the warp tile').toEqual([1, 5]);
    });

    // positive control: the same held walk ending one tile short of the warp is continued onto it
    it('the same held walk ending on an open tile before the warp is continued one tile', async () => {
      const { m, bf } = await loadWatcher();
      m.mv.setRawMapZoneForTest(1);
      sampleClock(bf, 1);
      heldWalk(m, 1, { x: 1, y: 3 }, { x: 1, y: 4 }, 'South', T0 + 1_000);
      const drawn = entity(m.mv.lastRendered, REMOTE);
      expect(drawn?.x).toBe(1);
      expect(drawn?.y).toBeCloseTo(5, 9);
    });

    // kills: a fractional-motion latch that reads any entity, not only the own one
    it('does not latch fractional own motion for a remote its watcher draws between tiles', async () => {
      const { m, bf } = await loadWatcher();
      join(m);
      sampleClock(bf, 0);
      heldWalk(m, 0, { x: 5, y: 5 }, { x: 6, y: 5 }, 'East', BETWEEN_TILES_AT);
      const x = entity(m.mv.lastRendered, REMOTE)?.x ?? Number.NaN;
      expect(x, 'fixture: the remote is past (5,5)').toBeGreaterThan(5);
      expect(x, 'fixture: the remote is short of (6,5)').toBeLessThan(6);
      expect(m.mv.sawFractionalOwnMotion).toBe(false);
    });

    // kills: a fractional-motion latch that counts the own entity drawn without a predicted state
    it('does not latch for the own entity its watcher draws between tiles before the predictor holds a state', async () => {
      const { m, bf } = await loadWatcher();
      connect(m);
      m.session.store.upsertPlayer(PLAYER);
      sampleClock(bf, 0);
      const row = (tileX: number, slot: number, written: number): StoreCharacter =>
        character({
          tileX,
          facing: 'East',
          action: 'Walking',
          held: true,
          moveStartedAtMs: BigInt(slot),
          writtenAtMs: BigInt(written),
        });
      m.session.store.upsertCharacter(row(1, T0 - 200, T0 - 150), T0);
      for (let now = T0; now <= BETWEEN_TILES_AT; now += 20) {
        if (now === T0 + 280) {
          m.session.store.upsertCharacter(row(2, T0 + 200, T0 + 250), T0 + 270);
        }
        m.mv.stepWorldFrame(now);
      }
      expect(
        m.mv.predictor.predicted,
        'fixture: no reconcile seeded the predictor',
      ).toBeUndefined();
      const x = entity(m.mv.lastRendered, OWN)?.x ?? Number.NaN;
      expect(x, 'fixture: the own entity is past (1,1)').toBeGreaterThan(1);
      expect(x, 'fixture: the own entity is short of (2,1)').toBeLessThan(2);
      expect(m.mv.sawFractionalOwnMotion).toBe(false);
    });

    // kills: an interpolation gap recorded without an own entity, or not recorded with one
    it('on a completed window records no interpolation gap without an own entity, and Delta + the flat buffer with one', async () => {
      const { m, bf } = await loadWatcher();
      const t = fakeTelemetry();
      m.mv.adoptTelemetry(t.telemetry);
      sampleClock(bf, 0);
      m.session.store.upsertCharacter(remote({ writtenAtMs: BigInt(T0 - 1_000) }), T0 - 1_000);
      for (let i = 0; i < 26; i += 1) m.mv.stepWorldFrame(T0 + 40 * i);
      expect(t.args('recordInterpGap')).toStrictEqual([undefined]);
      join(m);
      for (let i = 26; i < 51; i += 1) m.mv.stepWorldFrame(T0 + 40 * i);
      expect(t.args('recordInterpGap')).toStrictEqual([undefined, 120]); // Delta 40 + 80
    });

    // kills: the interpolation gap recorded as Delta + STEP_MS under the watcher
    it("records the frame's Delta + the flat buffer of 80 ms as the interpolation gap on a completed window [wr261204-y14.1]", async () => {
      const { m, bf } = await loadWatcher();
      const t = fakeTelemetry();
      m.mv.adoptTelemetry(t.telemetry);
      join(m);
      sampleClock(bf, 0);
      m.session.store.upsertCharacter(remote({ writtenAtMs: BigInt(T0 - 1_000) }), T0 - 1_000);
      for (let i = 0; i < 26; i += 1) m.mv.stepWorldFrame(T0 + 40 * i);
      expect(t.args('recordInterpGap')).toStrictEqual([120]); // Delta 40 + INTERP_FLAT_BUFFER_MS 80
    });

    // Zone 0, row 9: floor to x = 17, tall grass from x = 18 to 23. A lead level of 5 is inside
    // the zone's bands (a grass step costs 14,624); a lead level of 0 is in none (it costs nothing).
    const LEAD_IN_BAND = 5;
    const LEAD_IN_NO_BAND = 0;

    /** The player row whose character is the remote, with lead level `leadLevel`. */
    const theirPlayer = (leadLevel: number): StorePlayer => ({
      identity: 'b2'.repeat(32),
      entityId: REMOTE,
      name: 'them',
      online: true,
      discriminator: 2,
      leadLevel,
    });

    /** A remote's held walk East along row 9 of zone 0: a row on `firstX` arriving at T0, then a
     *  row one tile on (`newest` on top) arriving at T0 + 270 with its slot at T0 + 200; a world
     *  frame every 20 ms from T0 to T0 + 1000. The remote's drawn position of every frame. */
    function drawnWalkEast(
      m: Loaded,
      firstX: number,
      newest: Partial<StoreCharacter>,
    ): { readonly x: number; readonly y: number }[] {
      const row = (x: number, slot: number, written: number): StoreCharacter =>
        remote({
          zoneId: 0,
          tileX: x,
          tileY: 9,
          facing: 'East',
          action: 'Walking',
          held: true,
          moveStartedAtMs: BigInt(slot),
          writtenAtMs: BigInt(written),
        });
      m.session.store.upsertCharacter(row(firstX, T0 - 200, T0 - 150), T0);
      const drawn: { x: number; y: number }[] = [];
      let newestIn = false;
      for (let now = T0; now <= T0 + 1_000; now += 20) {
        if (!newestIn && now >= T0 + 270) {
          m.session.store.upsertCharacter(
            { ...row(firstX + 1, T0 + 200, T0 + 250), ...newest },
            T0 + 270,
          );
          newestIn = true;
        }
        m.mv.stepWorldFrame(now);
        const at = entity(m.mv.lastRendered, REMOTE);
        if (at !== undefined) drawn.push({ x: at.x, y: at.y });
      }
      return drawn;
    }

    // kills: a watcher source without the stop bound, a bound read at another lead level than the remote's own
    it('a remote whose newest row owes its grass step a battle is never drawn past that row`s tile [wr261204-m.4]', async () => {
      const { m, bf } = await loadWatcher();
      sampleClock(bf, 0);
      m.session.store.upsertPlayer(PLAYER);
      m.session.store.upsertPlayer(theirPlayer(LEAD_IN_BAND));
      const drawn = drawnWalkEast(m, 17, { encounterHint: { left: 0, grace: 0 } });
      expect(Math.max(...drawn.map((p) => p.x))).toBe(18);
      expect(drawn.at(-1)).toEqual({ x: 18, y: 9 });
    });

    // positive control: with no hint the same held walk is continued past the row's tile
    it('the same remote and row with no encounter hint is drawn one tile past the row`s tile [wr261204-m.4]', async () => {
      const { m, bf } = await loadWatcher();
      sampleClock(bf, 0);
      m.session.store.upsertPlayer(PLAYER);
      m.session.store.upsertPlayer(theirPlayer(LEAD_IN_BAND));
      const drawn = drawnWalkEast(m, 17, {});
      expect(drawn.at(-1)?.x).toBeCloseTo(19, 9);
      expect(drawn.at(-1)?.y).toBe(9);
    });

    // kills: a bound on the row's tile whenever the row has a hint
    it('a remote one grass step from its battle is drawn onto that grass tile and not past it [wr261204-m.4]', async () => {
      const { m, bf } = await loadWatcher();
      sampleClock(bf, 0);
      m.session.store.upsertPlayer(PLAYER);
      m.session.store.upsertPlayer(theirPlayer(LEAD_IN_BAND));
      const drawn = drawnWalkEast(m, 16, { encounterHint: { left: 14_624, grace: 0 } });
      expect(Math.max(...drawn.map((p) => p.x))).toBeLessThanOrEqual(18);
      expect(drawn.at(-1)?.x).toBeCloseTo(18, 9);
      expect(drawn.at(-1)?.y).toBe(9);
    });

    // kills: the bound read at the own player's lead level instead of the remote's
    it('a remote whose own lead level is in no band owes nothing and is drawn past the row`s tile [wr261204-m.4]', async () => {
      const { m, bf } = await loadWatcher();
      sampleClock(bf, 0);
      m.session.store.upsertPlayer({ ...PLAYER, leadLevel: LEAD_IN_BAND });
      m.session.store.upsertPlayer(theirPlayer(LEAD_IN_NO_BAND));
      const drawn = drawnWalkEast(m, 17, { encounterHint: { left: 0, grace: 0 } });
      expect(drawn.at(-1)?.x).toBeCloseTo(19, 9);
      expect(drawn.at(-1)?.y).toBe(9);
    });
  });

  describe('switchZone', () => {
    // kills: a switch that redraws, rebuilds or reports the zone already drawn
    it('a switch to the zone already drawn does nothing', async () => {
      const m = await fresh();
      const r = fakeRenderer();
      const t = fakeTelemetry();
      m.mv.adoptRenderer(r.renderer);
      m.mv.adoptTelemetry(t.telemetry);
      const map = m.mv.rawMap;
      const predictor = m.mv.predictor;
      m.mv.switchZone(0);
      expect(r.setMaps).toEqual([]);
      expect(m.mv.rawMap).toBe(map);
      expect(m.mv.predictor).toBe(predictor);
      expect(t.args('setZone')).toEqual([]);
      expect(zoneChanges(m)).toEqual([]);
    });

    // kills: a switch that commits before it draws, reports the zone before the commit, or names the wrong origin
    it('a committed switch draws the new map, then commits it, reports the zone and records one change from the origin', async () => {
      const m = await fresh();
      const r = fakeRenderer();
      m.mv.adoptRenderer(r.renderer);
      const drawnAtSetMap: number[] = [];
      r.state.onSetMap = () => {
        drawnAtSetMap.push(m.mv.rawMap.zone_id);
      };
      const setZone: number[][] = [];
      m.mv.adoptTelemetry(
        fakeTelemetry({
          setZone: (zoneId) => {
            setZone.push([zoneId, m.mv.rawMap.zone_id]);
          },
        }).telemetry,
      );
      m.mv.switchZone(1);
      expect(r.setMaps.map((raw) => raw.zone_id)).toEqual([1]);
      expect(drawnAtSetMap, 'the map is drawn while zone 0 is still committed').toEqual([0]);
      expect(m.mv.rawMap).toBe(r.setMaps[0]);
      expect(m.mv.rawMap.zone_id).toBe(1);
      expect(setZone, 'zone 1 is reported once, after the commit').toEqual([[1, 1]]);
      expect(zoneChanges(m)).toEqual([
        expect.objectContaining({ kind: 'zoneChange', fromZone: 0, toZone: 1 }),
      ]);
    });

    // kills: a switch that keeps the previous predictor, or loses or re-stamps the held stack in the rebuild
    it('a committed switch rebuilds the predictor and keeps the held direction with its press time', async () => {
      const m = await fresh();
      const predictor = m.mv.predictor;
      m.inputState.held.press('East', T0 - 200);
      m.mv.switchZone(1);
      expect(m.mv.predictor).not.toBe(predictor);
      expect(m.inputState.held.committedActive(T0)).toBe('East');
    });

    // kills: a rebuilt predictor that is not floored to the highest seq sent
    it('a committed switch floors the rebuilt predictor to the highest seq sent: the next intent is seq 3', async () => {
      const m = await fresh();
      const link = join(m);
      m.mv.step('East');
      m.mv.jump();
      // One late frame begins both moves; the tile it first draws starts no slide, so the switch
      // is committed at once.
      clock.t = T0 + 1000;
      m.mv.stepWorldFrame(clock.t);
      const predictor = m.mv.predictor;
      m.mv.switchZone(1);
      expect(m.mv.predictor, 'fixture: the switch rebuilt the predictor').not.toBe(predictor);
      // The rebuilt predictor sends once the row of the zone entered seeds it.
      m.session.store.upsertCharacter(character({ zoneId: 1 }), clock.t);
      m.mv.reconcileFromStore();
      m.mv.step('South');
      expect(link.calls.map((c) => c.seq)).toEqual([1n, 2n, 3n]);
    });

    // kills: a switch that commits any state before its draw succeeds
    it('a switch whose draw throws keeps the map, the predictor, the held stack and the telemetry zone, and records no change', async () => {
      const m = await fresh();
      const r = fakeRenderer(true);
      const t = fakeTelemetry();
      m.mv.adoptRenderer(r.renderer);
      m.mv.adoptTelemetry(t.telemetry);
      const map = m.mv.rawMap;
      const predictor = m.mv.predictor;
      m.inputState.held.press('East', T0 - 200);
      m.mv.switchZone(1);
      expect(
        r.setMaps.map((raw) => raw.zone_id),
        'fixture: the draw is tried',
      ).toEqual([1]);
      expect(m.mv.rawMap).toBe(map);
      expect(m.mv.rawMap.zone_id).toBe(0);
      expect(m.mv.predictor).toBe(predictor);
      expect(m.inputState.held.committedActive(T0)).toBe('East');
      expect(t.args('setZone')).toEqual([]);
      expect(zoneChanges(m)).toEqual([]);
    });

    // kills: a switch that draws or commits a zone the content lacks, or does not count it as a failure
    it('a switch to a zone the content lacks never draws, keeps every state and counts as a failure', async () => {
      const m = await fresh();
      const r = fakeRenderer();
      const t = fakeTelemetry();
      m.mv.adoptRenderer(r.renderer);
      m.mv.adoptTelemetry(t.telemetry);
      const map = m.mv.rawMap;
      const predictor = m.mv.predictor;
      m.mv.switchZone(999);
      expect(r.setMaps).toEqual([]);
      expect(m.mv.rawMap).toBe(map);
      expect(m.mv.predictor).toBe(predictor);
      expect(t.args('setZone')).toEqual([]);
      expect(zoneChanges(m)).toEqual([]);
      m.mv.switchZone(999);
      m.mv.switchZone(999);
      expect(contentStaleReports(m), 'the third failure in a row reports').toBe(1);
    });

    // kills: a switch that draws or commits before it validates the new map
    it('a switch whose map fails validation never draws, keeps every state and counts as a failure', async () => {
      const m = await fresh();
      const r = fakeRenderer();
      const t = fakeTelemetry();
      m.mv.adoptRenderer(r.renderer);
      m.mv.adoptTelemetry(t.telemetry);
      const fromRaw = vi.spyOn(m.map.TileMap, 'fromRaw').mockImplementation(() => {
        throw new Error('ragged grid');
      });
      const map = m.mv.rawMap;
      const predictor = m.mv.predictor;
      m.mv.switchZone(1);
      expect(fromRaw, 'fixture: the validation runs').toHaveBeenCalledTimes(1);
      expect(r.setMaps).toEqual([]);
      expect(m.mv.rawMap).toBe(map);
      expect(m.mv.predictor).toBe(predictor);
      expect(t.args('setZone')).toEqual([]);
      m.mv.switchZone(1);
      expect(contentStaleReports(m), 'two failures report nothing').toBe(0);
      m.mv.switchZone(1);
      expect(contentStaleReports(m), 'the third failure in a row reports').toBe(1);
    });

    // kills: a failure streak that is not counted, or reports before three failures in a row
    it('three failed switches in a row report the stale content once, on the third', async () => {
      const m = await fresh();
      m.mv.adoptRenderer(fakeRenderer(true).renderer);
      m.mv.switchZone(1);
      m.mv.switchZone(1);
      expect(contentStaleReports(m)).toBe(0);
      m.mv.switchZone(1);
      expect(contentStaleReports(m)).toBe(1);
    });

    // kills: a committed switch that leaves the failure streak standing
    it('a committed switch resets the failure streak: fail, fail, commit, fail reports nothing', async () => {
      const m = await fresh();
      const r = fakeRenderer(true);
      m.mv.adoptRenderer(r.renderer);
      m.mv.switchZone(1);
      m.mv.switchZone(1);
      r.state.throwOnSetMap = false;
      m.mv.switchZone(1);
      expect(m.mv.rawMap.zone_id, 'fixture: the third switch commits').toBe(1);
      r.state.throwOnSetMap = true;
      m.mv.switchZone(0);
      expect(contentStaleReports(m)).toBe(0);
      m.mv.switchZone(0);
      m.mv.switchZone(0);
      expect(contentStaleReports(m), 'the streak counts from the commit').toBe(1);
    });

    // kills: a zone cue whose failure counts toward the zone-sync failure streak
    it('a zone cue that throws never counts toward the failure streak', async () => {
      const m = await fresh();
      const r = fakeRenderer();
      m.mv.adoptRenderer(r.renderer);
      const zoneName = vi.spyOn(m.session.store, 'zoneName').mockImplementation(() => {
        throw new Error('zone names unreadable');
      });
      m.mv.switchZone(1);
      m.mv.switchZone(0);
      m.mv.switchZone(1);
      expect(m.mv.rawMap.zone_id, 'fixture: each switch commits').toBe(1);
      expect(zoneName, 'fixture: each commit reads the zone name').toHaveBeenCalledTimes(3);
      r.state.throwOnSetMap = true;
      m.mv.switchZone(0);
      m.mv.switchZone(0);
      expect(contentStaleReports(m)).toBe(0);
      m.mv.switchZone(0);
      expect(contentStaleReports(m), 'the third failure in a row reports').toBe(1);
    });

    // kills: a zone cue missing after a committed switch, or shown after a failed one
    it('a committed switch names the zone entered on the toast; a failed one names nothing', async () => {
      const m = await fresh();
      const r = fakeRenderer(true);
      m.mv.adoptRenderer(r.renderer);
      m.session.store.upsertZoneName(1, 'Meadow');
      m.mv.switchZone(1);
      expect(m.feedback.toastState).toEqual({ kind: 'none' });
      r.state.throwOnSetMap = false;
      m.mv.switchZone(1);
      expect(m.feedback.toastState).toEqual({
        kind: 'shown',
        text: m.i18n.tf('chrome.status.zoneEntered', { name: 'Meadow' }),
        untilMs: expect.any(Number),
      });
    });

    // kills: a committed switch that leaves the movement rule on the previous zone
    it('after a committed switch a predicted step obeys the new zone', async () => {
      const m = await fresh();
      const zone0 = m.wasm.zone_map(0) as RawTileMap;
      const zone1 = m.wasm.zone_map(1) as RawTileMap;
      const c = contrastStep(zone0, zone1);
      expect(landing(zone1, c), 'fixture: the zones disagree').not.toEqual(landing(zone0, c));
      m.mv.switchZone(1);
      join(m, { zoneId: 1, tileX: c.from.x, tileY: c.from.y });
      expect(m.mv.predictor.predicted?.pos, 'fixture: seeded in zone 1').toEqual(c.from);
      m.mv.step(c.dir);
      m.mv.stepWorldFrame(T0 + 16);
      expect(m.mv.predictor.predicted?.pos).toEqual(landing(zone1, c));
    });

    // kills: a switch that moves the movement rule to the new zone before its draw succeeds
    it('after a switch whose draw throws a predicted step still obeys the drawn zone', async () => {
      const m = await fresh();
      const zone0 = m.wasm.zone_map(0) as RawTileMap;
      const zone1 = m.wasm.zone_map(1) as RawTileMap;
      const c = contrastStep(zone0, zone1);
      expect(landing(zone1, c), 'fixture: the zones disagree').not.toEqual(landing(zone0, c));
      m.mv.adoptRenderer(fakeRenderer(true).renderer);
      join(m, { zoneId: 0, tileX: c.from.x, tileY: c.from.y });
      m.mv.switchZone(1);
      expect(m.mv.rawMap.zone_id, 'fixture: the switch fails').toBe(0);
      m.mv.step(c.dir);
      m.mv.stepWorldFrame(T0 + 16);
      expect(m.mv.predictor.predicted?.pos).toEqual(landing(zone0, c));
    });

    // kills: a committed switch that resets the battle frame (a cleared sighting latch: the next
    // refresh pre-dismisses the finished battle and hides its results)
    it('a switch committed at once keeps the results shown, the sighting and the undismissed battle, through the next refresh [wr261225-c.1]', async () => {
      const m = await fresh();
      join(m);
      const bf = await showResults(m);
      m.mv.switchZone(1);
      expect(m.mv.rawMap.zone_id, 'fixture: the switch commits at once').toBe(1);
      expectResultsKept(bf, 'after the switch');
      bf.refreshBattle();
      expectResultsKept(bf, 'after the next refresh');
    });

    // kills: a switch that nulls the dismissed battle and keeps the sighting latch
    it('after a continued result a committed switch and a refresh show nothing: the battle stays dismissed [wr261225-c.3]', async () => {
      const m = await fresh();
      join(m);
      const bf = await showResults(m);
      bf.continueOutcome();
      expect(bf.battleFrameShown(), 'fixture: continued').toBe(false);
      m.mv.switchZone(1);
      expect(m.mv.rawMap.zone_id, 'fixture: the switch commits').toBe(1);
      bf.refreshBattle();
      expect(bf.battleFrameShown()).toBe(false);
      expect(bf.dismissedBattleId).toBe(BATTLE);
      expect(bf.battleSynced).toBe(true);
    });

    // kills: a switch that keeps the clock windows along with the battle frame
    it('a committed switch forgets the clock windows: a window that changed across it is a first sighting, no sample', async () => {
      const m = await fresh();
      join(m);
      const bf = await showBattle(m);
      feedWindow(m, bf, 10_000n, T0 + 100);
      m.mv.switchZone(1);
      expect(m.mv.rawMap.zone_id, 'fixture: the switch commits').toBe(1);
      feedWindow(m, bf, 50_000n, T0 + 200);
      expect(bf.serverClock.offsetMs()).toBe(performance.timeOrigin);
    });

    // kills: a switch that forgets the shown battle (the feed after it reads no clock row)
    it('a committed switch keeps the shown battle: its next window change after the switch is a sample', async () => {
      const m = await fresh();
      join(m);
      const bf = await showBattle(m);
      m.mv.switchZone(1);
      expect(m.mv.rawMap.zone_id, 'fixture: the switch commits').toBe(1);
      feedWindow(m, bf, 50_000n, T0 + 200);
      feedWindow(m, bf, 60_000n, T0 + 300);
      expect(bf.serverClock.offsetMs()).toBe(60_000 - (T0 + 300));
    });

    // kills: a switch that forgets the clock windows before it checks for the zone already drawn
    it('a switch to the zone already drawn keeps the clock windows: a window that changed across it is a sample', async () => {
      const m = await fresh();
      join(m);
      const bf = await showBattle(m);
      feedWindow(m, bf, 10_000n, T0 + 100);
      expect(bf.serverClock.offsetMs(), 'fixture: no sample yet').toBe(performance.timeOrigin);
      m.mv.switchZone(0);
      feedWindow(m, bf, 50_000n, T0 + 200);
      expect(bf.serverClock.offsetMs()).toBe(50_000 - (T0 + 200));
    });

    // The draw is the last step that can fail, so the map has been read and validated by then.
    // kills: a switch that forgets the clock windows before it commits
    it('a switch that fails keeps the clock windows: a window that changed across it is a sample', async () => {
      const m = await fresh();
      const r = fakeRenderer(true);
      m.mv.adoptRenderer(r.renderer);
      join(m);
      const bf = await showBattle(m);
      feedWindow(m, bf, 10_000n, T0 + 100);
      expect(bf.serverClock.offsetMs(), 'fixture: no sample yet').toBe(performance.timeOrigin);
      m.mv.switchZone(1);
      expect(
        r.setMaps.map((raw) => raw.zone_id),
        'fixture: the draw is tried',
      ).toEqual([1]);
      expect(m.mv.rawMap.zone_id, 'fixture: the switch fails').toBe(0);
      feedWindow(m, bf, 50_000n, T0 + 200);
      expect(bf.serverClock.offsetMs()).toBe(50_000 - (T0 + 200));
    });

    // kills: a switch that also forgets the write samples, which only a new connection does
    it('a committed switch keeps the write samples of the server clock', async () => {
      const m = await fresh();
      join(m);
      const bf = await import('./battleFrame');
      const stamp = BigInt(T0 + 5_000);
      bf.serverClock.offerRow(
        { kind: 'update', fromZoneId: 0 },
        { zoneId: 0, writtenAtMs: stamp, moveStartedAtMs: stamp },
        T0,
        0,
      );
      const samples = bf.serverClock.sampleCount();
      expect(samples, 'fixture: a write sample was taken').toBeGreaterThan(0);
      m.mv.switchZone(1);
      expect(m.mv.rawMap.zone_id, 'fixture: the switch commits').toBe(1);
      expect(bf.serverClock.sampleCount()).toBe(samples);
    });

    // kills: a switch that keeps the emit latches along with the battle frame
    it('a committed switch re-baselines the battle emit latch: no battle is active after it', async () => {
      const m = await fresh();
      join(m);
      putBattle(m, 'Deploying');
      m.session.stepBattleEmit();
      expect(m.session.battleEmit.activeBattleId, 'fixture: the battle is active').toBe(BATTLE);
      m.mv.switchZone(1);
      expect(m.mv.rawMap.zone_id, 'fixture: the switch commits').toBe(1);
      expect(m.session.battleEmit.activeBattleId).toBeNull();
    });
  });

  describe('reconcileFromStore', () => {
    // kills: a reconcile that does not floor the seq to the row's ack
    it('after a reconcile against an ack of 7 the next intent is seq 8', async () => {
      const m = await fresh();
      const link = join(m);
      m.mv.step('East');
      m.session.store.upsertCharacter(character({ ackedSeq: 7n }), clock.t);
      m.mv.reconcileFromStore();
      m.mv.step('South');
      expect(link.calls.map((c) => c.seq)).toEqual([1n, 8n]);
    });

    // kills: a reconcile that seeds the predictor from a row in a zone it could not switch to
    it('a reconcile whose zone switch fails returns before it seeds the predictor', async () => {
      const m = await fresh();
      const t = fakeTelemetry();
      m.mv.adoptRenderer(fakeRenderer(true).renderer);
      m.mv.adoptTelemetry(t.telemetry);
      join(m, { zoneId: 1 });
      expect(m.mv.rawMap.zone_id, 'fixture: the switch fails').toBe(0);
      expect(m.mv.predictor.predicted).toBeUndefined();
      expect(t.args('recordReconcile')).toEqual([]);
    });

    // kills: a reconcile that does not follow the own row into another zone
    it('a reconcile against an own row in another zone switches to it and seeds the predictor there', async () => {
      const m = await fresh();
      const r = fakeRenderer();
      m.mv.adoptRenderer(r.renderer);
      join(m, { zoneId: 1 });
      expect(m.mv.rawMap.zone_id).toBe(1);
      expect(r.setMaps.map((raw) => raw.zone_id)).toEqual([1]);
      expect(m.mv.predictor.predicted?.pos).toEqual({ x: 1, y: 1 });
    });

    // kills: a reconcile that narrows an ack past the safe-integer bound instead of skipping the batch
    it('skips a batch whose ack is past the safe-integer bound: nothing seeded', async () => {
      const m = await fresh();
      const t = fakeTelemetry();
      m.mv.adoptTelemetry(t.telemetry);
      connect(m);
      m.session.store.upsertPlayer(PLAYER);
      m.session.store.upsertCharacter(
        character({ ackedSeq: BigInt(Number.MAX_SAFE_INTEGER) + 1n }),
        clock.t,
      );
      expect(() => m.mv.reconcileFromStore()).not.toThrow();
      expect(m.mv.predictor.predicted).toBeUndefined();
      expect(t.args('recordReconcile')).toEqual([]);
      m.session.store.upsertCharacter(character({ ackedSeq: 1n }), clock.t);
      m.mv.reconcileFromStore();
      expect(m.mv.predictor.predicted?.pos, 'positive control: an ack in bound seeds it').toEqual({
        x: 1,
        y: 1,
      });
    });

    // kills: a reconcile that logs a fault and throws it on, or swallows it with no log
    it('logs a fault thrown inside the reconcile and does not throw it [rb-179.1]', async () => {
      const m = await fresh();
      join(m);
      const fault = new Error('reconcile fault');
      const reconcile = vi.spyOn(m.mv.predictor, 'reconcile').mockImplementation(() => {
        throw fault;
      });
      expect(() => m.mv.reconcileFromStore()).not.toThrow();
      expect(reconcile, 'fixture: the fault was thrown').toHaveBeenCalledTimes(1);
      expect(vi.mocked(console.error).mock.calls.flat()).toContain(fault);
    });

    // kills: a reconcile that reads an own character without the own player row
    it('does nothing for an own character row with no player row', async () => {
      const m = await fresh();
      connect(m);
      m.session.store.upsertCharacter(character({ ackedSeq: 5n }), clock.t);
      m.mv.reconcileFromStore();
      expect(m.mv.predictor.predicted).toBeUndefined();
      m.session.store.upsertPlayer(PLAYER);
      m.mv.reconcileFromStore();
      expect(
        m.mv.predictor.predicted?.pos,
        'positive control: with the player row it seeds',
      ).toEqual({ x: 1, y: 1 });
    });

    // kills: a reconcile recorded other than once, or a correction recorded without a divergence
    it('records one reconcile per reconcile, and a correction only when it diverged', async () => {
      const m = await fresh();
      const t = fakeTelemetry();
      m.mv.adoptTelemetry(t.telemetry);
      const counts = (): number[] => [
        t.args('recordReconcile').length,
        t.args('recordCorrection').length,
      ];
      join(m);
      expect(counts(), 'the seeding reconcile').toEqual([1, 0]);
      m.session.store.upsertCharacter(character({ tileY: 2 }), clock.t);
      m.mv.reconcileFromStore();
      expect(counts(), 'a pullback to (1,2)').toEqual([2, 1]);
      m.mv.reconcileFromStore();
      expect(counts(), 'the same row again').toEqual([3, 1]);
    });
  });

  describe('sendIntent', () => {
    // kills: intents sent with other seqs than 1, 2, 3 as bigints, or in another shape than the SDK's
    it('sends consecutive intents with seq 1, 2, 3 as bigints, in the SDK input shape', async () => {
      const m = await fresh();
      const link = join(m);
      m.mv.step('East');
      m.mv.jump();
      m.session.store.upsertCharacter(character({ ackedSeq: 2n }), clock.t);
      m.mv.reconcileFromStore();
      m.mv.sendIntent({ Face: 'North' });
      expect(link.calls).toEqual([
        { input: moveInputToSdk({ Step: 'East' }), seq: 1n },
        { input: moveInputToSdk('Jump'), seq: 2n },
        { input: moveInputToSdk({ Face: 'North' }), seq: 3n },
      ]);
    });

    // kills: a send counter that misses an issued intent
    it('counts each issued intent in moveSendCount', async () => {
      const m = await fresh();
      join(m);
      m.mv.step('East');
      m.mv.jump();
      expect(m.mv.moveSendCount).toBe(2);
    });

    // kills: a frozen link that still predicts, sends or counts the intent
    it('a frozen link sends nothing and predicts nothing; once live, the next intent is seq 1', async () => {
      const m = await fresh();
      const link = join(m);
      link.state.frozen = true;
      m.mv.step('East');
      expect(link.calls).toEqual([]);
      expect(m.mv.predictor.queueDepth).toBe(0);
      expect(m.mv.moveSendCount).toBe(0);
      link.state.frozen = false;
      m.mv.step('East');
      expect(link.calls.map((c) => c.seq)).toEqual([1n]);
    });

    // kills: a send with no connection mounted that still predicts the intent
    it('with no connection mounted sends nothing and predicts nothing', async () => {
      const m = await fresh();
      // The rows seed the predictor with no connection mounted: only the missing link holds the step.
      m.session.adoptIdentity(ME);
      m.session.store.upsertPlayer(PLAYER);
      m.session.store.upsertCharacter(character(), clock.t);
      m.mv.reconcileFromStore();
      expect(m.mv.predictor.predicted?.pos, 'fixture: the predictor is seeded').toEqual({
        x: 1,
        y: 1,
      });
      m.mv.step('East');
      expect(m.mv.predictor.queueDepth).toBe(0);
      expect(m.mv.moveSendCount).toBe(0);
      const link = fakeLink();
      m.session.adoptConnection(link.link);
      m.mv.step('East');
      expect(link.calls.map((c) => c.seq)).toEqual([1n]);
    });

    // kills: a round trip timed from another reading than the send, or recorded more than once
    it('a resolved send records one round trip: the clock at settle minus the clock at send', async () => {
      const m = await fresh();
      const t = fakeTelemetry();
      m.mv.adoptTelemetry(t.telemetry);
      const link = join(m);
      m.mv.step('East');
      clock.t = T0 + 42;
      link.settles[0]?.resolve();
      await flush();
      expect(t.args('recordRtt')).toEqual([42]);
    });

    // kills: a round-trip sink failure that takes the send down the rejection path
    it('a resolved send whose round-trip sink throws is still a success: nothing rejected, nothing re-reconciled', async () => {
      const m = await fresh();
      const t = fakeTelemetry({
        recordRtt: () => {
          throw new Error('rtt sink down');
        },
      });
      m.mv.adoptTelemetry(t.telemetry);
      const link = join(m);
      m.mv.step('East');
      link.settles[0]?.resolve();
      await flush();
      expect(m.mv.moveRejectCount).toBe(0);
      expect(m.mv.predictor.pendingCount).toBe(1);
      expect(t.args('recordReconcile')).toHaveLength(1);
    });
  });

  describe('sendIntent and the encounter countdown', () => {
    // Zone 0: (17,9) is floor, (18,9) tall grass; at lead level 5 one grass step costs 14,624.
    const BUDGET_FOR_ONE_GRASS_STEP = { left: 14_624, grace: 0 };

    /** ME with a player row of lead level 5 and its own row on (17,9) facing East, with one
     *  grass step of budget and no grace. */
    function seatOnGrassEdge(m: Loaded): FakeLink {
      const link = connect(m);
      m.session.store.upsertPlayer({ ...PLAYER, leadLevel: 5 });
      m.session.store.upsertCharacter(
        character({
          tileX: 17,
          tileY: 9,
          facing: 'East',
          encounterHint: BUDGET_FOR_ONE_GRASS_STEP,
        }),
        clock.t,
      );
      m.mv.reconcileFromStore();
      return link;
    }

    /** With no hint, ME joined on (11,9) facing East; `n` Steps sent 200 ms apart, each call
     *  answered, the clock left where the last one's slot ends. */
    async function stepsSentAndAnswered(m: Loaded, n: number): Promise<FakeLink> {
      const link = join(m, { tileX: 11, tileY: 9, facing: 'East' });
      await inSequence(n, async (i) => {
        clock.t = T0 + i * 200;
        m.mv.step('East');
        link.settles[i]?.resolve();
        await flush();
      });
      clock.t = T0 + n * 200;
      expect(link.calls, `fixture: ${n} Steps are sent`).toHaveLength(n);
      expect(
        m.mv.unsettledStepCount(),
        'fixture: every call is answered, so no cap on unsettled calls holds the next input',
      ).toBe(0);
      return link;
    }

    it('the Step onto the predicted stop tile is sent and the Step past it is not [wr261204-m.1]', async () => {
      const m = await fresh();
      const link = seatOnGrassEdge(m);
      m.mv.sendIntent({ Step: 'East' });
      expect(link.calls).toEqual([{ input: moveInputToSdk({ Step: 'East' }), seq: 1n }]);
      expect(
        m.mv.unsettledStepCount(),
        'fixture: one Step is unsettled, so the cap of two does not hold the next Step',
      ).toBe(1);
      m.mv.sendIntent({ Step: 'East' });
      expect(link.calls).toEqual([{ input: moveInputToSdk({ Step: 'East' }), seq: 1n }]);
    });

    it('a turn in place is sent while a stop is pending [wr261204-m.1]', async () => {
      const m = await fresh();
      const link = seatOnGrassEdge(m);
      m.mv.sendIntent({ Step: 'East' });
      m.mv.sendIntent({ Face: 'North' });
      expect(link.calls).toEqual([
        { input: moveInputToSdk({ Step: 'East' }), seq: 1n },
        { input: moveInputToSdk({ Face: 'North' }), seq: 2n },
      ]);
    });

    it('with no hint a fourth Step is not sent while three are unacknowledged, and goes once a row acknowledges one [wr261204-m.1]', async () => {
      const m = await fresh();
      const link = await stepsSentAndAnswered(m, 3);
      m.mv.sendIntent({ Step: 'East' });
      expect(link.calls).toHaveLength(3);
      m.session.store.upsertCharacter(
        character({ tileX: 12, tileY: 9, facing: 'East', ackedSeq: 1n }),
        clock.t,
      );
      m.mv.reconcileFromStore();
      m.mv.sendIntent({ Step: 'East' });
      expect(link.calls.at(-1)).toEqual({ input: moveInputToSdk({ Step: 'East' }), seq: 4n });
    });

    it('with no hint a turn in place is sent while three are unacknowledged [wr261204-m.1]', async () => {
      const m = await fresh();
      const link = await stepsSentAndAnswered(m, 3);
      m.mv.sendIntent({ Face: 'North' });
      expect(link.calls.at(-1)).toEqual({ input: moveInputToSdk({ Face: 'North' }), seq: 4n });
    });

    it('with no hint and two unacknowledged a Step is sent [wr261204-m.1]', async () => {
      const m = await fresh();
      const link = await stepsSentAndAnswered(m, 2);
      m.mv.sendIntent({ Step: 'East' });
      expect(link.calls.map((c) => c.seq)).toEqual([1n, 2n, 3n]);
    });
  });

  describe('a rejected send', () => {
    // kills: a rejection that keeps the input pending, records a round trip, or does not re-reconcile after the drop
    it('drops the input and re-reconciles from the store', async () => {
      const m = await fresh();
      const t = fakeTelemetry();
      m.mv.adoptTelemetry(t.telemetry);
      const link = join(m);
      m.mv.step('East');
      link.settles[0]?.reject(new Error('rejected'));
      await flush();
      expect(m.mv.predictor.pendingCount).toBe(0);
      expect(m.mv.predictor.queueDepth, 'the reconcile dropped the move not yet drawn').toBe(0);
      expect(t.args('recordReconcile'), 'the seed and the forced reconcile').toHaveLength(2);
      expect(t.args('recordIntentReject')).toHaveLength(1);
      expect(m.mv.moveRejectCount).toBe(1);
      expect(t.args('recordRtt')).toEqual([]);
    });

    // kills: a rejection that re-reconciles (or counts an intent reject) when the live predictor never held the op
    it('of an input the live predictor does not hold triggers no reconcile and is a dropped=0 breadcrumb', async () => {
      const m = await fresh();
      const t = fakeTelemetry();
      m.mv.adoptTelemetry(t.telemetry);
      const link = join(m);
      m.mv.step('East');
      m.mv.resetPredictionState();
      link.settles[0]?.reject(new Error('rejected'));
      await flush();
      expect(t.args('recordReconcile'), 'the seed only').toHaveLength(1);
      expect(m.mv.predictor.predicted).toBeUndefined();
      expect(t.args('recordIntentReject')).toEqual([]);
      expect(m.mv.moveRejectCount).toBe(1);
      expect(breadcrumbs(m)).toEqual([
        `${m.feedback.MOVE_REJECT_PREFIX}seq=1 dropped=0 count=1 breadcrumb=1/16`,
      ]);
    });

    // kills: a first rejection with no breadcrumb, or one in another format
    it('the first rejection leaves one breadcrumb naming the seq, the drop, the count and the budget', async () => {
      const m = await fresh();
      const link = join(m);
      await sendAndReject(m, link, 20_000);
      expect(breadcrumbs(m)).toEqual([
        `${m.feedback.MOVE_REJECT_PREFIX}seq=1 dropped=1 count=1 breadcrumb=1/16`,
      ]);
    });

    // kills: a breadcrumb gap other than 3000 ms, or a count that forgets the suppressed rejections
    it('a rejection 2999 ms after a breadcrumb leaves none; one 3000 ms after leaves one counting both', async () => {
      const m = await fresh();
      const link = join(m);
      await sendAndReject(m, link, 20_000);
      await sendAndReject(m, link, 22_999);
      expect(breadcrumbs(m)).toHaveLength(1);
      await sendAndReject(m, link, 23_000);
      expect(breadcrumbs(m)).toEqual([
        `${m.feedback.MOVE_REJECT_PREFIX}seq=1 dropped=1 count=1 breadcrumb=1/16`,
        `${m.feedback.MOVE_REJECT_PREFIX}seq=3 dropped=1 count=2 breadcrumb=2/16`,
      ]);
      expect(m.mv.moveRejectCount, 'every rejection is counted').toBe(3);
    });

    // kills: a breadcrumb cap other than 16, or one that elapsed time reopens
    it('leaves at most 16 breadcrumbs in a session, however far apart the rejections', async () => {
      const m = await fresh();
      const link = join(m);
      await inSequence(16, (i) => sendAndReject(m, link, 20_000 + i * 3000));
      expect(breadcrumbs(m)).toHaveLength(16);
      expect(breadcrumbs(m).at(-1)).toBe(
        `${m.feedback.MOVE_REJECT_PREFIX}seq=16 dropped=1 count=1 breadcrumb=16/16`,
      );
      await sendAndReject(m, link, 20_000 + 1_000_000);
      expect(breadcrumbs(m)).toHaveLength(16);
      expect(m.mv.moveRejectCount).toBe(17);
    });

    // kills: a rejection with no fate line on the dev log, or one naming another seq or drop
    it('with the dev log on, each rejection writes one fate line naming its seq and whether it dropped', async () => {
      vi.stubEnv('VITE_MR_DEVLOG', 'send');
      const m = await fresh();
      expect(m.config.fateLogger, 'fixture: the dev log is on').toBeDefined();
      const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
      const link = join(m);
      await sendAndReject(m, link, 20_000);
      m.mv.step('East');
      m.mv.resetPredictionState();
      link.settles.at(-1)?.reject(new Error('rejected'));
      await flush();
      const lines = log.mock.calls
        .map((call) => String(call[0]))
        .filter((line) => line.startsWith('<- '));
      expect(lines).toEqual([
        formatFateLine('enqueueMove', 'rejected', [{ seq: 1, dropped: true }]),
        formatFateLine('enqueueMove', 'rejected', [{ seq: 2, dropped: false }]),
      ]);
    });
  });

  describe('resetPredictionState', () => {
    // kills: a reset that keeps the previous predictor, does not floor it to the last seq sent, or keeps the held stack
    it('rebuilds the predictor floored to the last seq sent and clears the held stack', async () => {
      const m = await fresh();
      const link = join(m);
      m.mv.step('East');
      m.mv.jump();
      m.inputState.held.press('East', T0 - 200);
      const predictor = m.mv.predictor;
      m.mv.resetPredictionState();
      expect(m.mv.predictor).not.toBe(predictor);
      expect(m.mv.predictor.predicted).toBeUndefined();
      expect(m.inputState.held.active()).toBeUndefined();
      // The rebuilt predictor sends once a reconcile seeds it.
      m.mv.reconcileFromStore();
      m.mv.step('South');
      expect(link.calls.map((c) => c.seq)).toEqual([1n, 2n, 3n]);
    });

    // kills: a reset that loses the last seq sent once it has floored a rebuild, so a second reset sends seq 1
    it('keeps the seq floor across a second reset in a row: the next intent is seq 3', async () => {
      const m = await fresh();
      const link = join(m);
      m.mv.step('East');
      m.mv.jump();
      m.mv.resetPredictionState();
      m.mv.resetPredictionState();
      // The rebuilt predictor sends once a reconcile seeds it.
      m.mv.reconcileFromStore();
      m.mv.step('South');
      expect(link.calls.map((c) => c.seq)).toEqual([1n, 2n, 3n]);
    });

    // kills: a reset that keeps the fractional-motion latch
    it('clears the fractional-motion latch', async () => {
      const m = await fresh();
      join(m);
      slideHalfTile(m);
      expect(m.mv.sawFractionalOwnMotion, 'fixture: the slide latched').toBe(true);
      m.mv.resetPredictionState();
      expect(m.mv.sawFractionalOwnMotion).toBe(false);
    });

    // kills: a reset that keeps the camera hold, on either axis
    it('puts the camera hold back at the origin: the next frame with the own entity unresolved draws at 0,0', async () => {
      const m = await fresh();
      const r = fakeRenderer();
      m.mv.adoptRenderer(r.renderer);
      join(m);
      m.mv.stepWorldFrame(T0);
      expect(cam(r.renders[0]), 'fixture: the camera is on the own tile').toEqual([1, 1]);
      m.session.store.removeCharacter(OWN);
      m.mv.resetPredictionState();
      m.mv.stepWorldFrame(T0 + 16);
      expect(cam(r.renders.at(-1))).toEqual([0, 0]);
    });
  });

  describe('zoneWarps', () => {
    // kills: warps read from the drawn map instead of the zone asked for, or read again on every call
    it('returns the warps of the zone asked for, read once per zone', async () => {
      const m = await fresh();
      m.mv.setRawMapZoneForTest(1);
      expect(
        (m.wasm.zone_map(1) as RawTileMap).warps,
        "fixture: the drawn zone's warps differ from zone 0's",
      ).not.toEqual((m.wasm.zone_map(0) as RawTileMap).warps);
      const warps = m.mv.zoneWarps(0);
      expect(warps).toEqual((m.wasm.zone_map(0) as RawTileMap).warps);
      expect(warps.length, 'fixture: zone 0 has a warp').toBeGreaterThan(0);
      expect(m.mv.zoneWarps(0)).toBe(warps);
    });

    // kills: a warp lookup that throws for a zone the content lacks
    it('is empty for a zone the content lacks', async () => {
      const m = await fresh();
      expect(m.mv.zoneWarps(999)).toEqual([]);
    });
  });

  describe('the cadence sender', () => {
    /** Frame periods (ms): 60 Hz, 30 Hz, and a whole-millisecond one so frameMs() reads 16. */
    const HZ60 = 1000 / 60;
    const HZ30 = 1000 / 30;
    const P16 = 16;

    const OPPOSITE: Record<WasmDirection, WasmDirection> = {
      North: 'South',
      South: 'North',
      East: 'West',
      West: 'East',
    };
    const across = (dir: WasmDirection): WasmDirection =>
      dir === 'North' || dir === 'South' ? 'East' : 'North';

    function ahead(t: Tile, dir: WasmDirection, n = 1): Tile {
      const s = STEPS.find((e) => e.dir === dir);
      if (s === undefined) throw new Error(`fixture: no delta for ${dir}`);
      return { x: t.x + s.dx * n, y: t.y + s.dy * n };
    }

    const zoneOf = (m: Loaded, id: number): RawTileMap => m.wasm.zone_map(id) as RawTileMap;
    const isFloor = (map: RawTileMap, t: Tile): boolean =>
      openTile(map, t.x, t.y) && !isWarp(map, t.x, t.y);

    /** A floor tile with `n` floor tiles after it along `dir`. */
    function floorRun(
      map: RawTileMap,
      n: number,
    ): { readonly from: Tile; readonly dir: WasmDirection } {
      for (let y = 0; y < map.height; y += 1) {
        for (let x = 0; x < map.width; x += 1) {
          for (const { dir } of STEPS) {
            const from = { x, y };
            const line = Array.from({ length: n + 1 }, (_, i) => ahead(from, dir, i));
            if (line.every((t) => isFloor(map, t))) return { from, dir };
          }
        }
      }
      throw new Error(`fixture: zone ${map.zone_id} has no straight run of ${n + 1} floor tiles`);
    }

    /** Floor tiles A, B, C in a line along `dir`, then the warp tile W of a warp to another zone. */
    function doorPath(map: RawTileMap): {
      readonly a: Tile;
      readonly b: Tile;
      readonly c: Tile;
      readonly w: Tile;
      readonly dir: WasmDirection;
      readonly warp: RawWarpDef;
    } {
      for (const warp of map.warps ?? []) {
        if (warp.to_zone === map.zone_id) continue;
        for (const { dir } of STEPS) {
          const w = { x: warp.from.x, y: warp.from.y };
          const c = ahead(w, OPPOSITE[dir], 1);
          const b = ahead(w, OPPOSITE[dir], 2);
          const a = ahead(w, OPPOSITE[dir], 3);
          if ([a, b, c].every((t) => isFloor(map, t)) && openTile(map, w.x, w.y)) {
            return { a, b, c, w, dir, warp };
          }
        }
      }
      throw new Error(`fixture: zone ${map.zone_id} has no warp after three floor tiles in a line`);
    }

    /** A floor tile, a step `d1` to a floor tile, and a perpendicular step `d2` to a third one. */
    function corner(map: RawTileMap): {
      readonly from: Tile;
      readonly d1: WasmDirection;
      readonly d2: WasmDirection;
    } {
      for (let y = 0; y < map.height; y += 1) {
        for (let x = 0; x < map.width; x += 1) {
          for (const { dir: d1 } of STEPS) {
            for (const d2 of [across(d1), OPPOSITE[across(d1)]]) {
              const from = { x, y };
              const mid = ahead(from, d1);
              if ([from, mid, ahead(mid, d2)].every((t) => isFloor(map, t))) {
                return { from, d1, d2 };
              }
            }
          }
        }
      }
      throw new Error(`fixture: zone ${map.zone_id} has no floor corner`);
    }

    /** A floor tile of `map` other than `not`. */
    function floorTileOtherThan(map: RawTileMap, not: Tile): Tile {
      for (let y = 0; y < map.height; y += 1) {
        for (let x = 0; x < map.width; x += 1) {
          if ((x !== not.x || y !== not.y) && isFloor(map, { x, y })) return { x, y };
        }
      }
      throw new Error(`fixture: zone ${map.zone_id} has no second floor tile`);
    }

    /** ME joined with its own row on `at` of zone `zoneId`, facing `facing`, at rest. */
    function seed(m: Loaded, at: Tile, facing: WasmDirection, zoneId = 0): FakeLink {
      return join(m, { zoneId, tileX: at.x, tileY: at.y, facing });
    }

    interface Schedule {
      readonly base: number;
      readonly period: number;
    }
    const frameTime = (s: Schedule, k: number): number => s.base + k * s.period;

    /** The index of the first frame of `s` at or after `t`. */
    function firstFrameAtOrAfter(s: Schedule, t: number): number {
      let k = 0;
      while (frameTime(s, k) < t) k += 1;
      return k;
    }

    /** Frame `k` of `s`: the clock reads its time, then the world steps. */
    function frameOf(m: Loaded, s: Schedule, k: number): void {
      clock.t = frameTime(s, k);
      m.mv.stepWorldFrame(clock.t);
    }

    /** Resolve every reducer call `link` has received, then drain the microtasks. */
    async function settleAll(link: FakeLink): Promise<void> {
      for (const s of link.settles) s.resolve();
      await flush();
    }

    interface Walk {
      /** The frame index of each `enqueueMove` call a frame made, one entry per call. */
      readonly sentAt: number[];
      /** The predicted tile after each frame, by frame index. */
      readonly tiles: Map<number, Tile | undefined>;
      /** The predicted facing after each frame, by frame index. */
      readonly facings: Map<number, WasmDirection | undefined>;
      /** The drawn zone after each frame, by frame index. */
      readonly zones: Map<number, number>;
      /** Whether the own entity was drawn on each frame, by frame index. */
      readonly ownDrawn: Map<number, RenderEntity | undefined>;
    }

    /** The own row a server publishes once it has accepted every input `link` was sent: on the
     *  predicted head's tile, facing as the head, acknowledging the last seq sent; then
     *  reconciled. It agrees with the prediction, so the reconcile changes no tile and no date.
     *  Nothing is published while the row already acknowledges the last seq sent. */
    function publishAcceptedRow(m: Loaded, link: FakeLink): void {
      const own = m.session.store.ownCharacter(ME);
      const p = m.mv.predictor;
      const head = p.head;
      const last = link.calls.at(-1)?.seq;
      if (own === undefined || head === undefined || last === undefined) return;
      if (own.row.ackedSeq >= last) return;
      m.session.store.upsertCharacter(
        { ...own.row, tileX: head.pos.x, tileY: head.pos.y, facing: head.facing, ackedSeq: last },
        clock.t,
      );
      m.mv.reconcileFromStore();
    }

    /** Frames `from` to `to` of `s`; with `settle`, every call is resolved after each frame;
     *  `afterFrame` runs after each frame and its settle. */
    async function walkFrames(
      m: Loaded,
      link: FakeLink,
      s: Schedule,
      from: number,
      to: number,
      settle: boolean,
      afterFrame: () => void = () => undefined,
    ): Promise<Walk> {
      const walk: Walk = {
        sentAt: [],
        tiles: new Map(),
        facings: new Map(),
        zones: new Map(),
        ownDrawn: new Map(),
      };
      await inSequence(to - from + 1, async (i) => {
        const k = from + i;
        const before = link.calls.length;
        frameOf(m, s, k);
        for (let c = before; c < link.calls.length; c += 1) walk.sentAt.push(k);
        const p = m.mv.predictor.predicted;
        walk.tiles.set(k, p === undefined ? undefined : { x: p.pos.x, y: p.pos.y });
        walk.facings.set(k, p?.facing);
        walk.zones.set(k, m.mv.rawMap.zone_id);
        walk.ownDrawn.set(k, entity(m.mv.lastRendered, OWN));
        if (settle) await settleAll(link);
        afterFrame();
      });
      return walk;
    }

    /** The first frame of `walk` that drew zone `zoneId`, or undefined. */
    function firstFrameIn(walk: Walk, zoneId: number): number | undefined {
      return [...walk.zones.entries()].find(([, z]) => z === zoneId)?.[0];
    }

    /** A press as the router applies it at clock `t`: its Face sent, the direction held. */
    function pressAt(m: Loaded, dir: WasmDirection, t: number): void {
      clock.t = t;
      m.mv.sendIntent({ Face: dir });
      m.inputState.held.press(dir, t);
    }

    const inputs = (link: FakeLink): SdkMoveInput[] => link.calls.map((c) => c.input);

    describe('with the removed sender, playback and watcher variables set', () => {
      async function loadFlagged(): Promise<Loaded> {
        vi.stubEnv('VITE_MR_REMOTE_PLAYBACK', 'adaptive');
        vi.stubEnv('VITE_MR_REMOTE_WATCHER', 'off');
        return load('ack');
      }

      // The variables select nothing: the shell's predictor is the dated one.
      it('the shell builds the dated predictor whatever VITE_MR_MOVE_SENDER says [wr261204-z.3]', async () => {
        const m = await loadFlagged();
        expect(import.meta.env.VITE_MR_MOVE_SENDER, 'fixture: the sender variable').toBe('ack');
        const { DatedPredictor: Dated } = await import('../prediction/predictor');
        expect(m.mv.predictor).toBeInstanceOf(Dated);
      });

      // A held key sends its Face at the press and one Step at the slot end, dated on the own chain.
      it('a held key sends its Face, then one Step at the slot end dated on the own chain [wr261204-z.3]', async () => {
        const m = await loadFlagged();
        const run = floorRun(zoneOf(m, 0), 3);
        const link = seed(m, run.from, run.dir);
        const s = { base: T0, period: P16 };
        frameOf(m, s, 0);
        pressAt(m, run.dir, T0 + 3);
        const walk = await walkFrames(m, link, s, 1, 20, true, () => publishAcceptedRow(m, link));
        expect(firstFrameAtOrAfter(s, T0 + 203), 'fixture: the slot end').toBe(13);
        expect(walk.sentAt).toEqual([13]);
        expect(inputs(link)).toEqual([
          moveInputToSdk({ Face: run.dir }),
          moveInputToSdk({ Step: run.dir }),
        ]);
        expect(walk.tiles.get(13)).toEqual(ahead(run.from, run.dir, 2));
        expect((m.mv.predictor as DatedPredictor).chainEndMs).toBe(T0 + 403);
      });
    });

    describe('held steps at the slide end', () => {
      it('a held key at 60 Hz sends its Face at the press and one Step on the first frame at or after each 200 ms slot end, the predicted tile advancing on that frame [wr261204-x2.1]', async () => {
        const m = await fresh();
        const run = floorRun(zoneOf(m, 0), 5);
        const link = seed(m, run.from, run.dir);
        const s = { base: T0, period: HZ60 };
        frameOf(m, s, 0);
        pressAt(m, run.dir, T0 + 3);
        expect(inputs(link)).toEqual([moveInputToSdk({ Face: run.dir })]);
        const walk = await walkFrames(m, link, s, 1, 50, true, () => publishAcceptedRow(m, link));
        const due = [1, 2, 3, 4].map((n) => firstFrameAtOrAfter(s, T0 + 3 + 200 * n));
        expect(due, 'fixture: each slot end falls strictly between two frames').toEqual([
          13, 25, 37, 49,
        ]);
        expect(walk.sentAt).toEqual(due);
        expect(inputs(link)).toEqual([
          moveInputToSdk({ Face: run.dir }),
          ...due.map(() => moveInputToSdk({ Step: run.dir })),
        ]);
        for (let k = 1; k <= 50; k += 1) {
          const sent = 1 + walk.sentAt.filter((f) => f <= k).length;
          expect(walk.tiles.get(k), `frame ${k}`).toEqual(ahead(run.from, run.dir, sent));
        }
      });

      it('a held key at 30 Hz sends one Step on the first frame at or after each 200 ms slot end, the predicted tile advancing on that frame [wr261204-x2.1]', async () => {
        const m = await fresh();
        const run = floorRun(zoneOf(m, 0), 5);
        const link = seed(m, run.from, run.dir);
        const s = { base: T0, period: HZ30 };
        frameOf(m, s, 0);
        pressAt(m, run.dir, T0 + 3);
        const walk = await walkFrames(m, link, s, 1, 26, true, () => publishAcceptedRow(m, link));
        const due = [1, 2, 3, 4].map((n) => firstFrameAtOrAfter(s, T0 + 3 + 200 * n));
        expect(due, 'fixture: each slot end falls strictly between two frames').toEqual([
          7, 13, 19, 25,
        ]);
        expect(walk.sentAt).toEqual(due);
        expect(inputs(link)).toEqual([
          moveInputToSdk({ Face: run.dir }),
          ...due.map(() => moveInputToSdk({ Step: run.dir })),
        ]);
        for (let k = 1; k <= 26; k += 1) {
          const sent = 1 + walk.sentAt.filter((f) => f <= k).length;
          expect(walk.tiles.get(k), `frame ${k}`).toEqual(ahead(run.from, run.dir, sent));
        }
      });

      it('with no call settled two Steps follow the Face and no third goes on any later frame; the Face settling sends none, a Step settling sends the next on the frame after [wr261204-x2.1]', async () => {
        const m = await fresh();
        const run = floorRun(zoneOf(m, 0), 5);
        const link = seed(m, run.from, run.dir);
        const s = { base: T0, period: HZ60 };
        frameOf(m, s, 0);
        pressAt(m, run.dir, T0 + 3);
        const unsettled = await walkFrames(m, link, s, 1, 80, false);
        expect(unsettled.sentAt).toEqual([13, 25]);
        expect(m.mv.unsettledStepCount()).toBe(2);

        clock.t = frameTime(s, 80) + 5;
        link.settles[0]?.resolve();
        await flush();
        // The row of the Face: it walked one tile; the two Steps are past it.
        const faced = ahead(run.from, run.dir, 1);
        m.session.store.upsertCharacter(
          character({ tileX: faced.x, tileY: faced.y, facing: run.dir, ackedSeq: 1n }),
          clock.t,
        );
        m.mv.reconcileFromStore();
        const faceSettled = await walkFrames(m, link, s, 81, 90, false);
        expect(faceSettled.sentAt, 'two Steps are still unsettled').toEqual([]);

        clock.t = frameTime(s, 90) + 5;
        link.settles[1]?.resolve();
        await flush();
        expect(m.mv.unsettledStepCount()).toBe(1);
        const stepSettled = await walkFrames(m, link, s, 91, 91, false);
        expect(stepSettled.sentAt).toEqual([91]);
        expect(inputs(link).at(-1)).toEqual(moveInputToSdk({ Step: run.dir }));
        expect(m.mv.unsettledStepCount()).toBe(2);
      });

      it('a tap released before 150 ms sends only its Face [wr261204-x2.1]', async () => {
        const m = await fresh();
        const run = floorRun(zoneOf(m, 0), 3);
        const link = seed(m, run.from, run.dir);
        const s = { base: T0, period: HZ60 };
        frameOf(m, s, 0);
        pressAt(m, run.dir, T0 + 3);
        await walkFrames(m, link, s, 1, 6, true);
        clock.t = T0 + 3 + 100;
        m.inputState.held.release(run.dir);
        await walkFrames(m, link, s, 7, 40, true);
        expect(inputs(link)).toEqual([moveInputToSdk({ Face: run.dir })]);
      });

      it('a held press of an unfaced direction turns for 150 ms, then its Step goes on the first frame at or after the press plus 150 [wr261204-x2.1]', async () => {
        const m = await fresh();
        const run = floorRun(zoneOf(m, 0), 2);
        const link = seed(m, run.from, across(run.dir));
        const s = { base: T0, period: HZ60 };
        frameOf(m, s, 0);
        pressAt(m, run.dir, T0 + 3);
        const walk = await walkFrames(m, link, s, 1, 15, true);
        const due = firstFrameAtOrAfter(s, T0 + 3 + 150);
        expect(due, 'fixture: the turn end falls strictly between two frames').toBe(10);
        expect(walk.sentAt).toEqual([due]);
        expect(inputs(link)).toEqual([
          moveInputToSdk({ Face: run.dir }),
          moveInputToSdk({ Step: run.dir }),
        ]);
        expect(walk.tiles.get(1), 'the turn keeps the tile').toEqual(run.from);
        expect(walk.facings.get(1)).toBe(run.dir);
        expect(walk.tiles.get(due)).toEqual(ahead(run.from, run.dir));
      });

      it('a key pressed mid-slide sends its Face at once, turns on the first frame at or after the running slot end, and steps on the first frame at or after that end plus 150 [wr261204-x2.1]', async () => {
        const m = await fresh();
        const turn = corner(zoneOf(m, 0));
        const link = seed(m, turn.from, turn.d1);
        const s = { base: T0, period: HZ60 };
        frameOf(m, s, 0);
        pressAt(m, turn.d1, T0 + 3);
        await walkFrames(m, link, s, 1, 5, true);
        clock.t = T0 + 95;
        m.inputState.held.release(turn.d1);
        pressAt(m, turn.d2, T0 + 95);
        expect(inputs(link)).toEqual([
          moveInputToSdk({ Face: turn.d1 }),
          moveInputToSdk({ Face: turn.d2 }),
        ]);
        const walk = await walkFrames(m, link, s, 6, 25, true);
        const slotEnd = T0 + 3 + 200;
        const turned = firstFrameAtOrAfter(s, slotEnd);
        expect(turned, 'fixture: the slot end falls strictly between two frames').toBe(13);
        expect(walk.facings.get(turned - 1)).toBe(turn.d1);
        expect(walk.facings.get(turned)).toBe(turn.d2);
        expect(walk.tiles.get(turned), 'the turn keeps the tile').toEqual(
          ahead(turn.from, turn.d1),
        );
        const due = firstFrameAtOrAfter(s, slotEnd + 150);
        expect(due, 'fixture: the turn end falls strictly between two frames').toBe(22);
        expect(walk.sentAt).toEqual([due]);
        expect(inputs(link)[2]).toEqual(moveInputToSdk({ Step: turn.d2 }));
        expect(walk.tiles.get(due)).toEqual(ahead(ahead(turn.from, turn.d1), turn.d2));
      });

      it('reconcileFromStore sends nothing on rows that agree with the prediction while a committed hold is past the slide end; a frame at that reading sends the Step [wr261204-x2.1]', async () => {
        const m = await fresh();
        const run = floorRun(zoneOf(m, 0), 2);
        const link = seed(m, run.from, run.dir);
        m.mv.stepWorldFrame(T0);
        pressAt(m, run.dir, T0 + 3);
        clock.t = T0 + 260;
        expect(m.inputState.held.committedActive(clock.t), 'fixture: the hold is committed').toBe(
          run.dir,
        );
        m.session.store.upsertCharacter(
          character({ tileX: run.from.x, tileY: run.from.y, facing: run.dir }),
          clock.t,
        );
        m.mv.reconcileFromStore();
        const b = ahead(run.from, run.dir);
        m.session.store.upsertCharacter(
          character({
            tileX: b.x,
            tileY: b.y,
            facing: run.dir,
            ackedSeq: 1n,
            moveStartedAtMs: BigInt(T0 + 3),
            writtenAtMs: BigInt(T0 + 200),
          }),
          clock.t,
        );
        m.mv.reconcileFromStore();
        expect(inputs(link)).toEqual([moveInputToSdk({ Face: run.dir })]);
        m.mv.stepWorldFrame(clock.t);
        expect(inputs(link), 'positive control: the frame sends it').toEqual([
          moveInputToSdk({ Face: run.dir }),
          moveInputToSdk({ Step: run.dir }),
        ]);
      });

      it('reconcileFromStore sends nothing on a row that corrects the tile while a committed hold is past the slide end [wr261204-x2.1]', async () => {
        const m = await fresh();
        const t = fakeTelemetry();
        m.mv.adoptTelemetry(t.telemetry);
        const run = floorRun(zoneOf(m, 0), 2);
        const link = seed(m, run.from, run.dir);
        m.mv.stepWorldFrame(T0);
        pressAt(m, run.dir, T0 + 3);
        clock.t = T0 + 260;
        expect(m.inputState.held.committedActive(clock.t), 'fixture: the hold is committed').toBe(
          run.dir,
        );
        m.session.store.upsertCharacter(
          character({ tileX: run.from.x, tileY: run.from.y, facing: run.dir, ackedSeq: 1n }),
          clock.t,
        );
        m.mv.reconcileFromStore();
        expect(t.args('recordCorrection'), 'fixture: the row corrects the prediction').toHaveLength(
          1,
        );
        expect(inputs(link)).toEqual([moveInputToSdk({ Face: run.dir })]);
      });

      it('sendIntent refuses a Step while two Steps are unsettled: nothing predicted, sent or counted; once one settles the Step goes [wr261204-x2.1]', async () => {
        const m = await fresh();
        const run = floorRun(zoneOf(m, 0), 3);
        const link = seed(m, run.from, run.dir);
        m.mv.step(run.dir);
        clock.t = T0 + 200;
        m.mv.step(run.dir);
        expect(link.calls, 'fixture: two Steps are sent').toHaveLength(2);
        expect(m.mv.unsettledStepCount()).toBe(2);
        const pending = m.mv.predictor.pendingCount;
        clock.t = T0 + 400;
        m.mv.step(run.dir);
        expect(link.calls).toHaveLength(2);
        expect(m.mv.moveSendCount).toBe(2);
        expect(m.mv.predictor.pendingCount).toBe(pending);
        link.settles[0]?.resolve();
        await flush();
        m.mv.step(run.dir);
        expect(inputs(link)).toEqual([
          moveInputToSdk({ Step: run.dir }),
          moveInputToSdk({ Step: run.dir }),
          moveInputToSdk({ Step: run.dir }),
        ]);
      });

      it('sendIntent refuses any input while three inputs are unsettled; once one settles it goes [wr261204-x2.1]', async () => {
        const m = await fresh();
        const link = join(m);
        // Turns in place on (1,1), each dated when sent.
        m.mv.sendIntent({ Face: 'East' });
        clock.t = T0 + 200;
        m.mv.sendIntent({ Face: 'South' });
        clock.t = T0 + 400;
        m.mv.sendIntent({ Face: 'East' });
        expect(link.calls, 'fixture: three inputs are sent').toHaveLength(3);
        clock.t = T0 + 600;
        m.mv.sendIntent({ Face: 'South' });
        expect(link.calls).toHaveLength(3);
        expect(m.mv.moveSendCount).toBe(3);
        link.settles[0]?.resolve();
        await flush();
        m.mv.sendIntent({ Face: 'South' });
        expect(inputs(link).at(-1)).toEqual(moveInputToSdk({ Face: 'South' }));
        expect(link.calls).toHaveLength(4);
      });

      it('a held Step goes on the frame whose time equals the slot end [wr261204-x2.1]', async () => {
        const m = await fresh();
        const run = floorRun(zoneOf(m, 0), 3);
        const link = seed(m, run.from, run.dir);
        const s = { base: T0, period: 10 };
        frameOf(m, s, 0);
        pressAt(m, run.dir, T0);
        expect(frameTime(s, 20), 'fixture: frame 20 is at the slot end').toBe(T0 + 200);
        const walk = await walkFrames(m, link, s, 1, 25, true);
        expect(walk.sentAt).toEqual([20]);
        expect(walk.tiles.get(20)).toEqual(ahead(run.from, run.dir, 2));
      });

      // kills: a second drain that runs after a first one that began a move
      it('a held Step sent on a late frame that already began the press begins on the next frame, one tile per frame [rb-179.2]', async () => {
        const m = await fresh();
        const run = floorRun(zoneOf(m, 0), 2);
        const link = seed(m, run.from, run.dir);
        m.mv.stepWorldFrame(T0);
        // The press steps along the run, [T0+3, T0+203]; the next frame comes after that slot.
        pressAt(m, run.dir, T0 + 3);
        clock.t = T0 + 400;
        m.mv.stepWorldFrame(clock.t);
        expect(inputs(link), 'fixture: that frame sends the held Step').toEqual([
          moveInputToSdk({ Face: run.dir }),
          moveInputToSdk({ Step: run.dir }),
        ]);
        expect(
          m.mv.predictor.chainEndMs - m.config.STEP_MS,
          'fixture: the slot of the held Step has started by that frame',
        ).toBeLessThanOrEqual(clock.t);
        expect(m.mv.predictor.predicted?.pos, 'the frame that sent it').toEqual(
          ahead(run.from, run.dir, 1),
        );
        clock.t += P16;
        m.mv.stepWorldFrame(clock.t);
        expect(m.mv.predictor.predicted?.pos, 'the frame after').toEqual(
          ahead(run.from, run.dir, 2),
        );
      });

      it('a held Step the unsettled cap holds until 101 ms after the own chain end is dated 50 ms before it is sent, the next goes on the first frame at or after that new end, and the own avatar slides onto each tile [wr261204-y6.5]', async () => {
        const m = await fresh();
        const run = floorRun(zoneOf(m, 0), 6);
        const link = seed(m, run.from, run.dir);
        const s = { base: T0, period: P16 };
        const chainEnd = (): number => m.mv.predictor.chainEndMs;
        const drawnAt = (e: RenderEntity | undefined, at: Tile, label: string): void => {
          expect(e?.x, `${label}: x`).toBeCloseTo(at.x, 6);
          expect(e?.y, `${label}: y`).toBeCloseTo(at.y, 6);
        };
        frameOf(m, s, 0);
        // The press steps along the run, [T0+3, T0+203], and is answered in 10 ms with the row
        // that acknowledges it, so the encounter countdown holds back none of the Steps below.
        pressAt(m, run.dir, T0 + 3);
        clock.t = T0 + 13;
        link.settles[0]?.resolve();
        await flush();
        publishAcceptedRow(m, link);
        expect(m.session.store.ownCharacter(ME)?.row.ackedSeq, 'fixture: the press is acked').toBe(
          1n,
        );
        // Steps at the slot ends, [T0+203, T0+403] and [T0+403, T0+603]; both stay unsettled.
        const capped = await walkFrames(m, link, s, 1, 43, false);
        expect(capped.sentAt, 'fixture: two Steps go, then the cap holds the third').toEqual([
          13, 26,
        ]);
        expect(chainEnd(), 'fixture: the own chain ends at T0 + 603').toBe(T0 + 603);

        clock.t = T0 + 700;
        link.settles[1]?.resolve();
        await flush();
        expect(frameTime(s, 44), 'fixture: frame 44 is 101 ms after the chain end').toBe(T0 + 704);
        const released = await walkFrames(m, link, s, 44, 44, false);
        expect(released.sentAt).toEqual([44]);
        // Its slot starts 50 ms before the send: [T0+654, T0+854].
        expect(chainEnd()).toBe(T0 + 854);
        expect(released.tiles.get(44)).toEqual(ahead(run.from, run.dir, 4));
        drawnAt(
          released.ownDrawn.get(44),
          ahead(run.from, run.dir, 3),
          'frame 44, the slide begins',
        );

        clock.t = T0 + 705;
        link.settles[2]?.resolve();
        link.settles[3]?.resolve();
        await flush();
        // Every call is answered: the row acknowledges all four inputs.
        publishAcceptedRow(m, link);
        expect(m.session.store.ownCharacter(ME)?.row.ackedSeq, 'fixture: all four are acked').toBe(
          4n,
        );
        const next = await walkFrames(m, link, s, 45, 60, false);
        const due = firstFrameAtOrAfter(s, T0 + 854);
        expect(due, 'fixture: T0 + 854 falls strictly between two frames').toBe(54);
        expect(next.sentAt).toEqual([due]);
        drawnAt(next.ownDrawn.get(45), ahead(run.from, run.dir, 3.08), 'frame 45, 16 ms in');
        drawnAt(next.ownDrawn.get(54), ahead(run.from, run.dir, 3.8), 'frame 54, 160 ms in');

        // From frame 44 to 60 the drawn avatar slides along the run: never back, at most 1.25
        // tiles per 200 ms (0.1042 of a tile per 16 ms frame), and never past the predicted tile.
        const along = ahead({ x: 0, y: 0 }, run.dir);
        const progress = (k: number): number => {
          const e = k === 44 ? released.ownDrawn.get(44) : next.ownDrawn.get(k);
          expect(e, `frame ${k}: the own avatar is drawn`).toBeDefined();
          return ((e?.x ?? NaN) - run.from.x) * along.x + ((e?.y ?? NaN) - run.from.y) * along.y;
        };
        for (let k = 45; k <= 60; k += 1) {
          const moved = progress(k) - progress(k - 1);
          expect(moved, `frame ${k}: not backward`).toBeGreaterThanOrEqual(-1e-9);
          expect(moved, `frame ${k}: at most 0.1042 of a tile`).toBeLessThanOrEqual(0.1042);
        }
        const predicted = next.tiles.get(60);
        expect(predicted, 'fixture: frame 60 has a predicted tile').toBeDefined();
        const predictedAlong =
          ((predicted?.x ?? NaN) - run.from.x) * along.x +
          ((predicted?.y ?? NaN) - run.from.y) * along.y;
        expect(progress(60), 'frame 60: on or short of the predicted tile').toBeLessThanOrEqual(
          predictedAlong + 1e-9,
        );
      });
    });

    describe('the effect lead', () => {
      /** Two Steps along a run: the first answered in 10 ms, the second sent 20 ms after the
       *  first and unsettled. */
      async function twoSteps(m: Loaded): Promise<FakeLink> {
        const run = floorRun(zoneOf(m, 0), 2);
        const link = seed(m, run.from, run.dir);
        m.mv.step(run.dir);
        clock.t = T0 + 10;
        link.settles[0]?.resolve();
        await flush();
        clock.t = T0 + 20;
        m.mv.step(run.dir);
        expect(link.calls, 'fixture: both Steps are sent').toHaveLength(2);
        return link;
      }

      it('estimatedLeadMs is 0 with nothing sent [wr261204-x2.8]', async () => {
        const m = await fresh();
        join(m);
        expect(m.mv.estimatedLeadMs(T0)).toBe(0);
        expect(m.mv.estimatedLeadMs(T0 + 5000)).toBe(0);
      });

      it('estimatedLeadMs replays the server`s dating over the sent inputs, a settled one accepted at its settle less half the round trip and an unsettled one at its send plus half [wr261204-x2.8]', async () => {
        const m = await fresh();
        await twoSteps(m);
        // rt = 10: slots [T0+5, T0+205] and [T0+205, T0+405]; the lead at T0+30 is 405 - 35.
        expect(m.mv.estimatedLeadMs(T0 + 30)).toBe(370);
        expect(m.mv.estimatedLeadMs(T0 + 500)).toBe(0);
      });

      /** A Step along a run sent at T0 and answered at T0 + 10 (rt = 10, estimated
       *  [T0+5, T0+205]), then `input` sent at T0 + 320, unsettled: estimated accepted at
       *  T0 + 325, 120 ms after that slot's end. */
      async function sentLateAfterAStep(
        m: Loaded,
        input: (dir: WasmDirection) => void,
      ): Promise<FakeLink> {
        const run = floorRun(zoneOf(m, 0), 2);
        const link = seed(m, run.from, run.dir);
        clock.t = T0;
        m.mv.step(run.dir);
        clock.t = T0 + 10;
        link.settles[0]?.resolve();
        await flush();
        expect(m.mv.estimatedLeadMs(T0 + 320), 'fixture: the first slot has ended').toBe(0);
        clock.t = T0 + 320;
        input(run.dir);
        expect(link.calls, 'fixture: both inputs are sent').toHaveLength(2);
        return link;
      }

      it('estimatedLeadMs dates a held Step estimated 120 ms after the Step before it ends 50 ms before its estimated acceptance [wr261204-y6.3]', async () => {
        const m = await fresh();
        await sentLateAfterAStep(m, (dir) => m.mv.step(dir));
        // Estimated [T0+275, T0+475]; the lead at T0+330 is 475 - 335.
        expect(m.mv.estimatedLeadMs(T0 + 330)).toBe(140);
      });

      it('estimatedLeadMs dates a press estimated 120 ms after the Step before it at its estimated acceptance [wr261204-y6.3]', async () => {
        const m = await fresh();
        // The run's direction is faced: the press steps along it.
        await sentLateAfterAStep(m, (dir) => m.mv.sendIntent({ Face: dir }));
        // Estimated [T0+325, T0+525]; the lead at T0+330 is 525 - 335.
        expect(m.mv.estimatedLeadMs(T0 + 330)).toBe(190);
      });

      /** A floor tile of `map` with a floor tile after it along `dir`. */
      function floorPairAlong(map: RawTileMap, dir: WasmDirection): Tile {
        for (let y = 0; y < map.height; y += 1) {
          for (let x = 0; x < map.width; x += 1) {
            const from = { x, y };
            if (isFloor(map, from) && isFloor(map, ahead(from, dir))) return from;
          }
        }
        throw new Error(`fixture: zone ${map.zone_id} has no two floor tiles along ${dir}`);
      }

      it('estimatedLeadMs dates the first held Step after a committed zone switch, estimated 120 ms after the warp step ends, at its estimated acceptance [wr261204-y6.3]', async () => {
        const m = await fresh();
        const door = doorPath(zoneOf(m, 0));
        const link = seed(m, door.c, door.dir);
        const s = { base: T0, period: P16 };
        frameOf(m, s, 0);
        // The step onto the warp tile, answered at T0 + 10 (rt = 10): estimated [T0+5, T0+205].
        clock.t = T0;
        m.mv.step(door.dir);
        clock.t = T0 + 10;
        link.settles[0]?.resolve();
        await flush();
        frameOf(m, s, 1);
        expect(m.mv.estimatedLeadMs(T0 + 30), 'fixture: the warp step`s lead').toBe(170);
        // The own row arrives in the warp's zone once the slide onto the warp tile is drawn.
        const dest = zoneOf(m, door.warp.to_zone);
        const at = floorPairAlong(dest, door.dir);
        clock.t = T0 + 300;
        m.session.store.upsertCharacter(
          character({
            zoneId: door.warp.to_zone,
            tileX: at.x,
            tileY: at.y,
            facing: door.dir,
            ackedSeq: 1n,
          }),
          clock.t,
        );
        m.mv.reconcileFromStore();
        expect(m.mv.rawMap.zone_id, 'fixture: the zone switch is committed').toBe(
          door.warp.to_zone,
        );
        expect(m.mv.estimatedLeadMs(T0 + 30), 'the warp step keeps its estimate').toBe(170);
        expect(m.mv.estimatedLeadMs(T0 + 320), 'fixture: the warp step has ended').toBe(0);
        // A held Step along the same direction at T0 + 320, unsettled: estimated accepted at
        // T0 + 325, 120 ms after the warp step's end, and dated there: [T0+325, T0+525].
        clock.t = T0 + 320;
        m.mv.step(door.dir);
        expect(inputs(link), 'fixture: the held Step is sent').toEqual([
          moveInputToSdk({ Step: door.dir }),
          moveInputToSdk({ Step: door.dir }),
        ]);
        expect(m.mv.predictor.head?.pos, 'fixture: it steps along the new zone').toEqual(
          ahead(at, door.dir),
        );
        // The lead at T0+330 is 525 - 335.
        expect(m.mv.estimatedLeadMs(T0 + 330)).toBe(190);
      });

      /** A floor tile of `map` with two more floor tiles after it along `dir`. */
      function floorTripleAlong(map: RawTileMap, dir: WasmDirection): Tile {
        for (let y = 0; y < map.height; y += 1) {
          for (let x = 0; x < map.width; x += 1) {
            const from = { x, y };
            if ([0, 1, 2].every((i) => isFloor(map, ahead(from, dir, i)))) return from;
          }
        }
        throw new Error(`fixture: zone ${map.zone_id} has no three floor tiles along ${dir}`);
      }

      it('estimatedLeadMs back-dates the second held Step after a committed zone switch, estimated 120 ms after the first one ends [wr261204-y6.3]', async () => {
        const m = await fresh();
        const door = doorPath(zoneOf(m, 0));
        const link = seed(m, door.c, door.dir);
        const s = { base: T0, period: P16 };
        frameOf(m, s, 0);
        // The step onto the warp tile, answered at T0 + 10 (rt = 10): estimated [T0+5, T0+205].
        clock.t = T0;
        m.mv.step(door.dir);
        clock.t = T0 + 10;
        link.settles[0]?.resolve();
        await flush();
        frameOf(m, s, 1);
        const dest = zoneOf(m, door.warp.to_zone);
        const at = floorTripleAlong(dest, door.dir);
        clock.t = T0 + 300;
        m.session.store.upsertCharacter(
          character({
            zoneId: door.warp.to_zone,
            tileX: at.x,
            tileY: at.y,
            facing: door.dir,
            ackedSeq: 1n,
          }),
          clock.t,
        );
        m.mv.reconcileFromStore();
        expect(m.mv.rawMap.zone_id, 'fixture: the zone switch is committed').toBe(
          door.warp.to_zone,
        );
        // The first held Step after the switch at T0 + 320, answered at T0 + 330 (accepted
        // T0 + 325): after the arrival's Jump it is not back-dated, [T0+325, T0+525].
        clock.t = T0 + 320;
        m.mv.step(door.dir);
        clock.t = T0 + 330;
        link.settles[1]?.resolve();
        await flush();
        expect(m.mv.estimatedLeadMs(T0 + 330), 'fixture: the first Step`s lead').toBe(190);
        expect(m.mv.estimatedLeadMs(T0 + 640), 'fixture: the first Step has ended').toBe(0);
        // The second held Step at T0 + 640, unsettled: accepted T0 + 645, L = 120 after T0 + 525;
        // b = max(0, min(120, 50, 250 - 120)) = 50, so [T0+595, T0+795].
        clock.t = T0 + 640;
        m.mv.step(door.dir);
        expect(inputs(link), 'fixture: the second held Step is sent').toEqual([
          moveInputToSdk({ Step: door.dir }),
          moveInputToSdk({ Step: door.dir }),
          moveInputToSdk({ Step: door.dir }),
        ]);
        expect(m.mv.predictor.head?.pos, 'fixture: it steps along the new zone').toEqual(
          ahead(at, door.dir, 2),
        );
        // The lead at T0+650 is 795 - 655 (undated, [T0+645, T0+845], it would be 190).
        expect(m.mv.estimatedLeadMs(T0 + 650)).toBe(140);
      });

      it('estimatedLeadMs is unchanged by own and remote rows fed to the store and reconciled [wr261204-x2.8]', async () => {
        const m = await fresh();
        await twoSteps(m);
        const before = m.mv.estimatedLeadMs(T0 + 30);
        expect(before, 'fixture: the lead is not 0').toBeGreaterThan(0);
        const rows: Partial<StoreCharacter>[] = [
          { ackedSeq: 1n, moveStartedAtMs: BigInt(T0 + 300), writtenAtMs: BigInt(T0 + 25) },
          { ackedSeq: 2n, moveStartedAtMs: BigInt(T0 + 900), writtenAtMs: BigInt(T0 + 600) },
          { tileX: 1, tileY: 1, ackedSeq: 0n, moveStartedAtMs: 5n, writtenAtMs: 99_999n },
        ];
        for (const [i, over] of rows.entries()) {
          clock.t = T0 + 21 + i;
          m.session.store.upsertCharacter(character(over), clock.t);
          m.session.store.upsertCharacter(
            remote({ tileX: 6, moveStartedAtMs: BigInt(T0 + 700 + i), writtenAtMs: BigInt(T0) }),
            clock.t,
          );
          m.mv.reconcileFromStore();
          expect(m.mv.estimatedLeadMs(T0 + 30), `after row ${i}`).toBe(before);
        }
      });

      /** The worked door example up to the settle of both calls at S = t0 + 390, at 60 Hz: the
       *  own row on A facing across the path, a tap-turn answered in 10 ms and the row that
       *  acknowledges it, the press of the path's direction at t0 (its Face steps to B), the Step
       *  to C on the frame the slide onto B ends. */
      async function doorApproach(
        m: Loaded,
        path: { readonly a: Tile; readonly dir: WasmDirection },
      ): Promise<{ link: FakeLink; s: Schedule; t0: number; toC: Walk }> {
        const link = seed(m, path.a, across(path.dir));
        const s = { base: T0, period: HZ60 };
        frameOf(m, s, 0);
        clock.t = T0 + 3;
        m.mv.sendIntent({ Face: path.dir });
        clock.t = T0 + 13;
        link.settles[0]?.resolve();
        await flush();
        publishAcceptedRow(m, link);
        await walkFrames(m, link, s, 1, 23, false);
        const t0 = T0 + 395;
        pressAt(m, path.dir, t0);
        const toC = await walkFrames(m, link, s, 24, 47, false);
        clock.t = t0 + 390;
        link.settles[1]?.resolve();
        link.settles[2]?.resolve();
        await flush();
        return { link, s, t0, toC };
      }

      it('a held Step onto a warp tile waits while the estimated lead is over 100 ms and goes on the first frame it is at or under [wr261204-x2.8]', async () => {
        const m = await fresh();
        const door = doorPath(zoneOf(m, 0));
        const { link, s, t0, toC } = await doorApproach(m, door);
        expect(toC.sentAt, 'the Step to C goes when the slide onto B ends').toEqual([
          firstFrameAtOrAfter(s, t0 + 200),
        ]);
        // Estimated slots [t0+385, t0+585] and [t0+585, t0+785]; rt = 10.
        expect(m.mv.estimatedLeadMs(t0 + 400)).toBe(380);
        expect(m.mv.estimatedLeadMs(t0 + 679)).toBe(101);
        expect(m.mv.estimatedLeadMs(t0 + 680)).toBe(100);
        const toW = await walkFrames(m, link, s, 48, 70, false);
        const due = firstFrameAtOrAfter(s, t0 + 680);
        expect(due, 'fixture: t0 + 680 falls strictly between two frames').toBe(65);
        expect(toW.sentAt).toEqual([due]);
        expect(inputs(link)).toEqual([
          moveInputToSdk({ Face: door.dir }),
          moveInputToSdk({ Face: door.dir }),
          moveInputToSdk({ Step: door.dir }),
          moveInputToSdk({ Step: door.dir }),
        ]);
      });

      it('in the same situation a held Step that lands on no warp tile goes on the first frame at or after the slide onto C ends [wr261204-x2.8]', async () => {
        const m = await fresh();
        const run = floorRun(zoneOf(m, 0), 3);
        const { link, s, t0, toC } = await doorApproach(m, { a: run.from, dir: run.dir });
        expect(toC.sentAt).toEqual([firstFrameAtOrAfter(s, t0 + 200)]);
        const toD = await walkFrames(m, link, s, 48, 55, false);
        const due = firstFrameAtOrAfter(s, t0 + 400);
        expect(due, 'fixture: t0 + 400 falls strictly between two frames').toBe(48);
        expect(toD.sentAt).toEqual([due]);
        expect(toD.tiles.get(due)).toEqual(ahead(run.from, run.dir, 3));
      });

      it('a held Step onto a warp tile goes on the frame whose estimated lead is exactly 100, the chain already ended [wr261204-x2.8]', async () => {
        const m = await fresh();
        const door = doorPath(zoneOf(m, 0));
        const link = seed(m, door.b, across(door.dir));
        const s = { base: T0, period: 10 };
        frameOf(m, s, 0);
        // A turn to the path answered in 10 ms: estimated [T0+5, T0+155].
        m.mv.sendIntent({ Face: door.dir });
        frameOf(m, s, 1);
        link.settles[0]?.resolve();
        await flush();
        await walkFrames(m, link, s, 2, 20, false);
        // The press steps to C, [T0+200, T0+400] on the chain; its call answered at T0 + 330
        // puts it at [T0+325, T0+525] in the estimate.
        pressAt(m, door.dir, T0 + 200);
        const toC = await walkFrames(m, link, s, 21, 33, false);
        expect(toC.sentAt, 'fixture: nothing goes before the slide onto C ends').toEqual([]);
        link.settles[1]?.resolve();
        await flush();
        expect(m.mv.estimatedLeadMs(T0 + 400), 'fixture: the lead at the chain end').toBe(120);
        expect(m.mv.estimatedLeadMs(T0 + 410)).toBe(110);
        expect(m.mv.estimatedLeadMs(T0 + 420)).toBe(100);
        expect(frameTime(s, 42), 'fixture: frame 42 is at T0 + 420').toBe(T0 + 420);
        const toW = await walkFrames(m, link, s, 34, 50, false);
        expect(toW.sentAt).toEqual([42]);
        expect(inputs(link)).toEqual([
          moveInputToSdk({ Face: door.dir }),
          moveInputToSdk({ Face: door.dir }),
          moveInputToSdk({ Step: door.dir }),
        ]);
      });

      /** The own row on a floor run drawn by a frame at T0; two Steps and a turn sent at T0, the
       *  first answered at T0 + 40 (rt = 40, half 20): estimated [T0+20, T0+220],
       *  [T0+220, T0+420] and [T0+420, T0+570]. Returns a direction a press turns to and the
       *  run's direction (another one a press turns to). */
      async function leadEndsAt570(
        m: Loaded,
      ): Promise<{ link: FakeLink; press: WasmDirection; dir: WasmDirection }> {
        const run = floorRun(zoneOf(m, 0), 2);
        const link = seed(m, run.from, run.dir);
        frameOf(m, { base: T0, period: P16 }, 0);
        clock.t = T0;
        m.mv.step(run.dir);
        m.mv.step(run.dir);
        m.mv.sendIntent({ Face: across(run.dir) });
        expect(link.calls, 'fixture: two Steps and a turn are sent').toHaveLength(3);
        clock.t = T0 + 40;
        link.settles[0]?.resolve();
        await flush();
        return { link, press: OPPOSITE[across(run.dir)], dir: run.dir };
      }

      it('a press at an estimated lead of exactly 490 is sent at once [wr261204-x2.8]', async () => {
        const m = await fresh();
        const { link, press } = await leadEndsAt570(m);
        expect(m.mv.estimatedLeadMs(T0 + 60)).toBe(490);
        clock.t = T0 + 60;
        m.mv.sendIntent({ Face: press });
        expect(link.calls).toHaveLength(4);
        expect(inputs(link).at(-1)).toEqual(moveInputToSdk({ Face: press }));
      });

      it('a press at an estimated lead of 491 is kept, and the frame at a lead of 490 sends it [wr261204-x2.8]', async () => {
        const m = await fresh();
        const { link, press } = await leadEndsAt570(m);
        expect(m.mv.estimatedLeadMs(T0 + 59)).toBe(491);
        clock.t = T0 + 59;
        m.mv.sendIntent({ Face: press });
        expect(link.calls).toHaveLength(3);
        clock.t = T0 + 60;
        m.mv.stepWorldFrame(clock.t);
        expect(link.calls).toHaveLength(4);
        expect(inputs(link).at(-1)).toEqual(moveInputToSdk({ Face: press }));
      });

      it('a press that goes at once drops the press kept before it: the kept one is never sent after it [wr261204-x2.12]', async () => {
        const m = await fresh();
        const { link, press, dir } = await leadEndsAt570(m);
        clock.t = T0 + 59;
        m.mv.sendIntent({ Face: press });
        expect(link.calls, 'fixture: the first press is kept').toHaveLength(3);
        clock.t = T0 + 60;
        m.mv.sendIntent({ Face: dir });
        expect(link.calls, 'the second press goes at once').toHaveLength(4);
        expect(inputs(link).at(-1)).toEqual(moveInputToSdk({ Face: dir }));
        await settleAll(link);
        const walk = await walkFrames(m, link, { base: T0 + 64, period: P16 }, 0, 60, true);
        expect(walk.sentAt).toEqual([]);
        expect(inputs(link)).toEqual([
          moveInputToSdk({ Step: dir }),
          moveInputToSdk({ Step: dir }),
          moveInputToSdk({ Face: across(dir) }),
          moveInputToSdk({ Face: dir }),
        ]);
      });
    });

    describe('the lead a stall leaves', () => {
      /**
       * The own row seeded on a floor run of 13 and drawn by a frame at T0, then 13 Steps along it,
       * no key held: P at T0, answered at T0 + 10 (rt = 10); A at T0 + 200 and B at T0 + 400, both
       * answered at T0 + 1200 (the stall); then C_k at T0 + 1200 + 200k, each answered 10 ms
       * later, for k = 0 to 9. Each answer is followed by the row that acknowledges every Step
       * sent. `afterStall()` runs once A and B are answered, before C_0; `afterSettle(k)` runs
       * once C_k is answered.
       */
      async function stallThenWalk(
        m: Loaded,
        afterStall: () => void = () => undefined,
        afterSettle: (k: number) => void = () => undefined,
      ): Promise<{ link: FakeLink; dir: WasmDirection }> {
        const run = floorRun(zoneOf(m, 0), 13);
        const link = seed(m, run.from, run.dir);
        frameOf(m, { base: T0, period: P16 }, 0);
        clock.t = T0;
        m.mv.step(run.dir);
        clock.t = T0 + 10;
        link.settles[0]?.resolve();
        await flush();
        publishAcceptedRow(m, link);
        clock.t = T0 + 200;
        m.mv.step(run.dir);
        clock.t = T0 + 400;
        m.mv.step(run.dir);
        expect(link.calls, 'fixture: P, A and B are sent').toHaveLength(3);
        expect(m.mv.unsettledStepCount(), 'fixture: A and B are unsettled').toBe(2);
        clock.t = T0 + 1200;
        link.settles[1]?.resolve();
        link.settles[2]?.resolve();
        await flush();
        publishAcceptedRow(m, link);
        afterStall();
        await inSequence(10, async (k) => {
          clock.t = T0 + 1200 + 200 * k;
          m.mv.step(run.dir);
          clock.t += 10;
          link.settles.at(-1)?.resolve();
          await flush();
          publishAcceptedRow(m, link);
          afterSettle(k);
        });
        expect(link.calls, 'fixture: every one of the 13 Steps is sent').toHaveLength(13);
        expect(m.mv.unsettledStepCount(), 'fixture: every Step is answered').toBe(0);
        return { link, dir: run.dir };
      }

      it('the estimate replays every input sent: 580 ms after each Step of the walk is answered and 390 ms before the next, for all ten Steps after the stall [wr261204-x2.5]', async () => {
        const m = await fresh();
        const afterSettle: number[] = [];
        const beforeNext: number[] = [];
        await stallThenWalk(
          m,
          () => {
            // A and B answered together: [T0+1195, T0+1395] and [T0+1395, T0+1595].
            expect(m.mv.estimatedLeadMs(T0 + 1200), 'after the stall, before C_0').toBe(390);
          },
          (k) => {
            afterSettle.push(m.mv.estimatedLeadMs(T0 + 1210 + 200 * k));
            beforeNext.push(m.mv.estimatedLeadMs(T0 + 1400 + 200 * k));
            // The chain ends at T0 + 1795 + 200k.
            expect(afterSettle[k], `after C_${k} is answered`).toBe(580);
            expect(beforeNext[k], `just before C_${k + 1} would go`).toBe(390);
          },
        );
        expect(afterSettle).toEqual([580, 580, 580, 580, 580, 580, 580, 580, 580, 580]);
        expect(beforeNext).toEqual([390, 390, 390, 390, 390, 390, 390, 390, 390, 390]);
      });

      it('a press after the walk is kept while the estimate is over 490 ms and sent once by the first frame at or after T0 + 3100 [wr261204-x2.5]', async () => {
        const m = await fresh();
        const { link, dir } = await stallThenWalk(m);
        clock.t = T0 + 3023;
        expect(m.mv.estimatedLeadMs(clock.t), 'fixture: the lead at the press').toBe(567);
        m.mv.sendIntent({ Face: across(dir) });
        expect(link.calls, 'the press is kept, not sent').toHaveLength(13);
        // Frames every 16 ms from T0 + 3040: T0 + 3088 is the last before T0 + 3100.
        const s = { base: T0 + 3040, period: P16 };
        const walk = await walkFrames(m, link, s, 0, 6, true);
        const due = firstFrameAtOrAfter(s, T0 + 3100);
        expect(due, 'fixture: T0 + 3100 falls strictly between two frames').toBe(4);
        expect(walk.sentAt).toEqual([due]);
        expect(inputs(link).at(-1)).toEqual(moveInputToSdk({ Face: across(dir) }));
        expect(link.calls).toHaveLength(14);
      });

      it('the offset the stall left runs out with the chain: 1 ms at T0 + 3589, 0 at T0 + 3590, and a Step after an idle gap is dated from its own acceptance [wr261204-x2.5]', async () => {
        const m = await fresh();
        const { link, dir } = await stallThenWalk(m);
        expect(m.mv.estimatedLeadMs(T0 + 3589)).toBe(1);
        expect(m.mv.estimatedLeadMs(T0 + 3590)).toBe(0);
        clock.t = T0 + 5000;
        m.mv.step(dir);
        expect(link.calls, 'fixture: the Step after the gap is sent').toHaveLength(14);
        clock.t = T0 + 5010;
        link.settles.at(-1)?.resolve();
        await flush();
        // Its slot is [T0+5005, T0+5205].
        expect(m.mv.estimatedLeadMs(T0 + 5010)).toBe(190);
      });
    });

    describe('a new connection', () => {
      /** The drop and the new link as main.ts's reconnect runs them on the module: the sender
       *  reset, the prediction reset, a fresh link adopted. */
      function rejoin(m: Loaded, sameIdentity: boolean): FakeLink {
        m.mv.resetSenderForReconnect(sameIdentity);
        m.mv.resetPredictionState();
        return connect(m);
      }

      it('resetSenderForReconnect clears the unsettled count, and after a fresh seed a held press walks as on a first connection [wr261204-x2.11]', async () => {
        const m = await fresh();
        const run = floorRun(zoneOf(m, 0), 3);
        const old = seed(m, run.from, run.dir);
        m.mv.step(run.dir);
        clock.t = T0 + 200;
        m.mv.step(run.dir);
        expect(m.mv.unsettledStepCount(), 'fixture: two Steps never settle').toBe(2);
        const link = rejoin(m, true);
        expect(m.mv.unsettledStepCount()).toBe(0);
        const base = T0 + 1000;
        clock.t = base;
        m.session.store.reset();
        m.session.store.upsertPlayer(PLAYER);
        m.session.store.upsertCharacter(
          character({ tileX: run.from.x, tileY: run.from.y, facing: run.dir, ackedSeq: 2n }),
          clock.t,
        );
        m.mv.reconcileFromStore();
        const s = { base, period: HZ60 };
        frameOf(m, s, 0);
        pressAt(m, run.dir, base + 3);
        const walk = await walkFrames(m, link, s, 1, 14, false);
        expect(walk.sentAt).toEqual([firstFrameAtOrAfter(s, base + 3 + 200)]);
        expect(inputs(link)).toEqual([
          moveInputToSdk({ Face: run.dir }),
          moveInputToSdk({ Step: run.dir }),
        ]);
        expect(old.calls).toHaveLength(2);
      });

      it('a call made before resetSenderForReconnect that settles after it changes no unsettled count [wr261204-x2.11]', async () => {
        const m = await fresh();
        const run = floorRun(zoneOf(m, 0), 3);
        const old = seed(m, run.from, run.dir);
        m.mv.step(run.dir);
        clock.t = T0 + 200;
        m.mv.step(run.dir);
        rejoin(m, true);
        clock.t = T0 + 300;
        m.session.store.upsertCharacter(
          character({ tileX: run.from.x, tileY: run.from.y, facing: run.dir, ackedSeq: 2n }),
          clock.t,
        );
        m.mv.reconcileFromStore();
        m.mv.step(run.dir);
        expect(m.mv.unsettledStepCount(), 'fixture: one Step on the new link').toBe(1);
        clock.t = T0 + 350;
        old.settles[0]?.resolve();
        old.settles[1]?.reject(new Error('dropped'));
        await flush();
        expect(m.mv.unsettledStepCount()).toBe(1);
      });

      it('noteRejoinHydrated with no reset before it sends no releaseMove (a first connection, a second tab) [wr261204-x2.11]', async () => {
        const m = await fresh();
        const link = join(m);
        m.mv.noteRejoinHydrated(true);
        expect(link.releases).toEqual([]);
        expect(m.mv.releaseSendCount).toBe(0);
      });

      it('noteRejoinHydrated after a same-identity reset, rows alive and nothing pressed, sends exactly one releaseMove; a second call sends none [wr261204-x2.11]', async () => {
        const m = await fresh();
        join(m);
        const link = rejoin(m, true);
        m.mv.noteRejoinHydrated(true);
        expect(link.releases).toEqual([{}]);
        expect(m.mv.releaseSendCount).toBe(1);
        m.mv.noteRejoinHydrated(true);
        expect(link.releases).toEqual([{}]);
        expect(m.mv.releaseSendCount).toBe(1);
      });

      it('noteRejoinHydrated after a reset under another identity sends no releaseMove [wr261204-x2.11]', async () => {
        const m = await fresh();
        join(m);
        const link = rejoin(m, false);
        m.mv.noteRejoinHydrated(true);
        expect(link.releases).toEqual([]);
        expect(m.mv.releaseSendCount).toBe(0);
      });

      it('noteRejoinHydrated with no rows alive sends no releaseMove [wr261204-x2.11]', async () => {
        const m = await fresh();
        join(m);
        const link = rejoin(m, true);
        m.mv.noteRejoinHydrated(false);
        expect(link.releases).toEqual([]);
        expect(m.mv.releaseSendCount).toBe(0);
      });

      it('noteRejoinHydrated after a press has gone out on the new link sends no releaseMove [wr261204-x2.11]', async () => {
        const m = await fresh();
        join(m);
        const link = rejoin(m, true);
        m.mv.reconcileFromStore();
        m.mv.sendIntent({ Face: 'East' });
        expect(link.calls, 'fixture: the Face is sent on the new link').toHaveLength(1);
        m.mv.noteRejoinHydrated(true);
        expect(link.releases).toEqual([]);
      });

      it('a Step sent with nothing held owes a release the next frame sends [wr261204-x2.11]', async () => {
        const m = await fresh();
        const link = join(m);
        m.mv.step('East');
        m.mv.stepWorldFrame(T0 + 16);
        expect(link.releases).toEqual([{}]);
      });

      it('resetSenderForReconnect forgets an owed release: no frame after it sends one [wr261204-x2.11]', async () => {
        const m = await fresh();
        const old = join(m);
        m.mv.step('East');
        const link = rejoin(m, false);
        const s = { base: T0 + 16, period: P16 };
        await walkFrames(m, link, s, 0, 10, false);
        expect(link.releases).toEqual([]);
        expect(old.releases).toEqual([]);
      });

      it('resetSenderForReconnect drops a held zone switch: no later frame switches [wr261204-x2.11]', async () => {
        const m = await fresh();
        const run = floorRun(zoneOf(m, 0), 2);
        const link = seed(m, run.from, run.dir);
        const s = { base: T0, period: P16 };
        frameOf(m, s, 0);
        clock.t = T0 + 3;
        m.mv.sendIntent({ Face: run.dir });
        await walkFrames(m, link, s, 1, 3, true);
        clock.t = T0 + 52;
        m.mv.switchZone(1);
        expect(m.mv.zoneSwapHeld(), 'fixture: the switch is held').toBe(true);
        m.mv.resetSenderForReconnect(true);
        expect(m.mv.zoneSwapHeld()).toBe(false);
        const walk = await walkFrames(m, link, s, 4, 30, true);
        expect(firstFrameIn(walk, 1)).toBeUndefined();
        expect(m.mv.rawMap.zone_id).toBe(0);
      });

      it('resetSenderForReconnect drops a kept press: no frame on the new link sends it [wr261204-x2.11]', async () => {
        const m = await fresh();
        const door = doorPath(zoneOf(m, 0));
        const old = seed(m, door.c, door.dir);
        const s = { base: T0, period: P16 };
        frameOf(m, s, 0);
        clock.t = T0 + 3;
        m.mv.sendIntent({ Face: door.dir });
        await walkFrames(m, old, s, 1, 1, true);
        clock.t = T0 + 20;
        m.mv.sendIntent({ Face: across(door.dir) });
        expect(old.calls, 'fixture: the press is kept').toHaveLength(1);
        const link = rejoin(m, true);
        clock.t = T0 + 30;
        m.mv.reconcileFromStore();
        // Past 1,000 ms after the step's slot end, so a kept warp wait would have ended too.
        await walkFrames(m, link, s, 2, 90, true);
        expect(link.calls).toEqual([]);
        expect(old.calls).toHaveLength(1);
      });

      it('noteRejoinHydrated after a same-identity reset sends no releaseMove while the link is frozen [wr261204-x2.11]', async () => {
        const m = await fresh();
        join(m);
        const link = rejoin(m, true);
        link.state.frozen = true;
        m.mv.noteRejoinHydrated(true);
        expect(link.releases).toEqual([]);
        expect(m.mv.releaseSendCount).toBe(0);
      });

      it('a press sent on the dropped link leaves the release noteRejoinHydrated sends after a same-identity reset [wr261204-x2.11]', async () => {
        const m = await fresh();
        const old = join(m);
        m.mv.sendIntent({ Face: 'East' });
        expect(old.calls, 'fixture: the press went on the first link').toHaveLength(1);
        const link = rejoin(m, true);
        m.mv.noteRejoinHydrated(true);
        expect(link.releases).toEqual([{}]);
        expect(old.releases).toEqual([]);
        expect(m.mv.releaseSendCount).toBe(1);
      });
    });

    describe('the own slide drawn before its effect', () => {
      /** The own row on a floor run at rest, drawn at T0; a Face steps along it at T0 + 3 and is
       *  drawn on frame 1 (T0 + 16); frames every 16 ms to frame 3. */
      async function slideStarted(m: Loaded): Promise<{
        link: FakeLink;
        s: Schedule;
        landed: Tile;
      }> {
        const run = floorRun(zoneOf(m, 0), 2);
        const link = seed(m, run.from, run.dir);
        const s = { base: T0, period: P16 };
        frameOf(m, s, 0);
        clock.t = T0 + 3;
        m.mv.sendIntent({ Face: run.dir });
        await walkFrames(m, link, s, 1, 3, true);
        return { link, s, landed: ahead(run.from, run.dir) };
      }

      /** The own row arrives in zone 1 on a floor tile other than `not`, at clock `t`. */
      function rowInZone1(m: Loaded, not: Tile, t: number): Tile {
        const at = floorTileOtherThan(zoneOf(m, 1), not);
        clock.t = t;
        m.session.store.upsertCharacter(
          character({ zoneId: 1, tileX: at.x, tileY: at.y, ackedSeq: 1n }),
          clock.t,
        );
        m.mv.reconcileFromStore();
        return at;
      }

      it('a zone switch while the own slide is drawn is held, and happens on the first frame at or after the tile change plus 200 plus one frame [wr261204-x2.12]', async () => {
        const m = await fresh();
        const { link, s, landed } = await slideStarted(m);
        const at = rowInZone1(m, landed, T0 + 52);
        expect(m.mv.zoneSwapHeld()).toBe(true);
        expect(m.mv.rawMap.zone_id).toBe(0);
        const walk = await walkFrames(m, link, s, 4, 20, true);
        const due = firstFrameAtOrAfter(s, T0 + 16 + 200 + 16);
        expect(due, 'fixture: the hold ends strictly between two frames').toBe(15);
        expect(firstFrameIn(walk, 1)).toBe(due);
        expect(walk.zones.get(due - 1)).toBe(0);
        expect(m.mv.zoneSwapHeld()).toBe(false);
        expect(m.mv.predictor.predicted?.pos, 'seeded from the row once switched').toEqual(at);
      });

      it('while a zone switch is held the own entity is drawn every frame from the prediction [wr261204-x2.12]', async () => {
        const m = await fresh();
        const { link, s, landed } = await slideStarted(m);
        rowInZone1(m, landed, T0 + 52);
        const walk = await walkFrames(m, link, s, 4, 14, true);
        for (let k = 4; k <= 14; k += 1) {
          expect(walk.zones.get(k), `fixture: frame ${k} still draws zone 0`).toBe(0);
          expect(walk.ownDrawn.get(k), `frame ${k}`).toBeDefined();
        }
        const last = walk.ownDrawn.get(14);
        expect([last?.x, last?.y], 'the slide has ended on the landed tile').toEqual([
          landed.x,
          landed.y,
        ]);
      });

      it('while a zone switch is held reconcileFromStore does not reseed from the row [wr261204-x2.12]', async () => {
        const m = await fresh();
        const { landed } = await slideStarted(m);
        rowInZone1(m, landed, T0 + 52);
        clock.t = T0 + 60;
        m.mv.reconcileFromStore();
        expect(m.mv.zoneSwapHeld(), 'fixture: still held').toBe(true);
        expect(m.mv.predictor.predicted?.pos).toEqual(landed);
      });

      it('switchZone of the drawn zone drops a held switch: no later frame switches [wr261204-x2.12]', async () => {
        const m = await fresh();
        const { link, s } = await slideStarted(m);
        clock.t = T0 + 52;
        m.mv.switchZone(1);
        expect(m.mv.zoneSwapHeld(), 'fixture: the switch is held').toBe(true);
        clock.t = T0 + 60;
        m.mv.switchZone(0);
        expect(m.mv.zoneSwapHeld()).toBe(false);
        const walk = await walkFrames(m, link, s, 4, 30, true);
        expect(firstFrameIn(walk, 1)).toBeUndefined();
      });

      // The content has two zones, so the second zone asked for is one it lacks: the switch to it
      // fails and names it.
      // kills: a held switch that keeps the zone it was first asked for
      it('a second zone asked for while a switch is held replaces the first: the second is the one tried and the first is never entered [rb-179.3]', async () => {
        const m = await fresh();
        const r = fakeRenderer();
        m.mv.adoptRenderer(r.renderer);
        const { link, s } = await slideStarted(m);
        clock.t = T0 + 52;
        m.mv.switchZone(1);
        clock.t = T0 + 60;
        m.mv.switchZone(999);
        expect(m.mv.zoneSwapHeld(), 'fixture: the switch is held').toBe(true);
        const walk = await walkFrames(m, link, s, 4, 30, true);
        expect(m.mv.zoneSwapHeld(), 'fixture: the switch is no longer held').toBe(false);
        expect(firstFrameIn(walk, 1), 'the first zone is never the drawn one').toBeUndefined();
        expect(r.setMaps, 'nor is its map drawn').toEqual([]);
        expect(zoneChanges(m)).toEqual([]);
        const log = vi.mocked(console.error).mock.calls;
        const tried = log.filter((c) => String(c[0]).startsWith('[zone-sync]')).map((c) => c[1]);
        expect(tried, 'the zone the switch tried').toEqual([999]);
      });

      // kills: the battle-frame reset removed from the immediate switch alone
      it('a held switch the frame loop commits keeps the results shown, the sighting and the undismissed battle, through the next refresh [wr261225-c.1]', async () => {
        const m = await fresh();
        const { link, s, landed } = await slideStarted(m);
        const bf = await showResults(m);
        rowInZone1(m, landed, T0 + 52);
        expect(m.mv.zoneSwapHeld(), 'fixture: the switch is held').toBe(true);
        const walk = await walkFrames(m, link, s, 4, 20, true);
        expect(walk.zones.get(4), 'fixture: a frame still draws zone 0').toBe(0);
        expect(m.mv.rawMap.zone_id, 'fixture: a later frame commits the switch').toBe(1);
        expectResultsKept(bf, 'after the committing frame');
        bf.refreshBattle();
        expectResultsKept(bf, 'after the next refresh');
      });

      it('with no slide running a zone switch is immediate [wr261204-x2.12]', async () => {
        const m = await fresh();
        const link = join(m);
        const s = { base: T0, period: P16 };
        await walkFrames(m, link, s, 0, 20, true);
        clock.t = T0 + 330;
        m.mv.switchZone(1);
        expect(m.mv.rawMap.zone_id).toBe(1);
        expect(m.mv.zoneSwapHeld()).toBe(false);
      });

      it('a held zone switch happens by the first frame at or after the row plus 200 plus 150 plus two frames, the slide still running [wr261204-x2.12]', async () => {
        const m = await fresh();
        const run = floorRun(zoneOf(m, 0), 3);
        const link = seed(m, run.from, run.dir);
        const s = { base: T0, period: P16 };
        frameOf(m, s, 0);
        // Slots [T0+3, T0+203], [T0+203, T0+403] and a turn [T0+403, T0+553]: a move is still to
        // begin until the frame at T0+560, past the cap.
        clock.t = T0 + 3;
        m.mv.step(run.dir);
        m.mv.step(run.dir);
        m.mv.sendIntent({ Face: across(run.dir) });
        expect(link.calls, 'fixture: three inputs are sent').toHaveLength(3);
        await walkFrames(m, link, s, 1, 3, false);
        const rowAt = T0 + 52;
        clock.t = rowAt;
        m.mv.switchZone(1);
        expect(m.mv.zoneSwapHeld(), 'fixture: the switch is held').toBe(true);
        const walk = await walkFrames(m, link, s, 4, 40, false);
        const cap = firstFrameAtOrAfter(s, rowAt + 200 + 150 + 2 * 16);
        expect(cap, 'fixture: the cap falls strictly between two frames').toBe(28);
        expect(walk.zones.get(20), 'held while the slide runs').toBe(0);
        const switched = firstFrameIn(walk, 1);
        expect(switched).toBeDefined();
        expect(switched ?? Number.POSITIVE_INFINITY).toBeLessThanOrEqual(cap);
      });

      it('after the own step onto a warp tile a held key sends no Step until 1,000 ms after that slot ends [wr261204-x2.12]', async () => {
        const m = await fresh();
        const door = doorPath(zoneOf(m, 0));
        const link = seed(m, door.c, door.dir);
        const s = { base: T0, period: P16 };
        frameOf(m, s, 0);
        pressAt(m, door.dir, T0 + 3);
        const walk = await walkFrames(m, link, s, 1, 80, true);
        const due = firstFrameAtOrAfter(s, T0 + 3 + 200 + 1000);
        expect(due, 'fixture: the wait ends strictly between two frames').toBe(76);
        expect(walk.sentAt).toEqual([due]);
        expect(inputs(link)).toEqual([
          moveInputToSdk({ Face: door.dir }),
          moveInputToSdk({ Step: door.dir }),
        ]);
      });

      /** The own row on C faces the warp W; a Face steps onto W at T0 + 3; a press across the
       *  path at T0 + 20 and of the opposite direction (`second`) at T0 + 30; the row in the
       *  warp's zone at T0 + 52; frames every 16 ms to frame 30, calls left unsettled from
       *  frame 4. */
      async function pressDuringWarp(m: Loaded): Promise<{
        link: FakeLink;
        walk: Walk;
        dir: WasmDirection;
        second: WasmDirection;
        sendsBefore: number;
      }> {
        const door = doorPath(zoneOf(m, 0));
        const link = seed(m, door.c, door.dir);
        const s = { base: T0, period: P16 };
        frameOf(m, s, 0);
        clock.t = T0 + 3;
        m.mv.sendIntent({ Face: door.dir });
        await walkFrames(m, link, s, 1, 1, true);
        const pending = m.mv.predictor.pendingCount;
        clock.t = T0 + 20;
        m.mv.sendIntent({ Face: across(door.dir) });
        expect(link.calls, 'kept: not sent').toHaveLength(1);
        expect(m.mv.moveSendCount, 'kept: not counted').toBe(1);
        expect(m.mv.predictor.pendingCount, 'kept: not predicted').toBe(pending);
        const second = OPPOSITE[door.dir];
        clock.t = T0 + 30;
        m.mv.sendIntent({ Face: second });
        expect(link.calls, 'kept: not sent').toHaveLength(1);
        await walkFrames(m, link, s, 2, 3, true);
        clock.t = T0 + 52;
        m.session.store.upsertCharacter(
          character({
            zoneId: door.warp.to_zone,
            tileX: door.warp.to_tile.x,
            tileY: door.warp.to_tile.y,
            facing: door.dir,
            ackedSeq: 1n,
          }),
          clock.t,
        );
        m.mv.reconcileFromStore();
        const sendsBefore = m.mv.moveSendCount;
        const walk = await walkFrames(m, link, s, 4, 30, false);
        return { link, walk, dir: door.dir, second, sendsBefore };
      }

      it('a press made while the warp is awaited is kept, a later press replaces it, and it is sent once on a frame after the switch [wr261204-x2.12]', async () => {
        const m = await fresh();
        const { link, walk, dir, second, sendsBefore } = await pressDuringWarp(m);
        expect(sendsBefore).toBe(1);
        const switched = firstFrameIn(walk, m.mv.rawMap.zone_id);
        expect(m.mv.rawMap.zone_id, 'fixture: the zone switched').not.toBe(0);
        expect(switched).toBeDefined();
        const at = switched ?? 0;
        expect(walk.sentAt).toHaveLength(1);
        const sentOn = walk.sentAt[0] ?? 0;
        expect(sentOn).toBeGreaterThan(at);
        expect(sentOn).toBeLessThanOrEqual(at + 2);
        expect(inputs(link)).toEqual([
          moveInputToSdk({ Face: dir }),
          moveInputToSdk({ Face: second }),
        ]);
        expect(m.mv.moveSendCount).toBe(2);
      });

      it('a refusal of a kept press sent after the switch raises holdReplayRejectCount by one [wr261204-x2.12]', async () => {
        const m = await fresh();
        const { link } = await pressDuringWarp(m);
        expect(link.calls, 'fixture: the kept press is sent').toHaveLength(2);
        expect(m.mv.holdReplayRejectCount).toBe(0);
        link.settles[1]?.reject(new Error('refused'));
        await flush();
        expect(m.mv.holdReplayRejectCount).toBe(1);
      });

      it('introHeld is false with no slide running [wr261204-x2.12]', async () => {
        const m = await fresh();
        const link = join(m);
        await walkFrames(m, link, { base: T0, period: P16 }, 0, 20, true);
        expect(m.mv.introHeld(T0 + 330)).toBe(false);
      });

      it('introHeld is true until the tile change plus 200 plus one frame, then false [wr261204-x2.12]', async () => {
        const m = await fresh();
        const run = floorRun(zoneOf(m, 0), 2);
        const link = seed(m, run.from, run.dir);
        const s = { base: T0, period: P16 };
        frameOf(m, s, 0);
        clock.t = T0 + 3;
        m.mv.sendIntent({ Face: run.dir });
        await walkFrames(m, link, s, 1, 1, true);
        expect(m.mv.predictor.predicted?.pos, 'fixture: the tile changed on frame 1').toEqual(
          ahead(run.from, run.dir),
        );
        // The hold ends at T0 + 16 + 200 + 16.
        expect(m.mv.introHeld(T0 + 100)).toBe(true);
        expect(m.mv.introHeld(T0 + 230)).toBe(true);
        expect(m.mv.introHeld(T0 + 234)).toBe(false);
      });

      it('introHeld turns false at the first ask plus 200 plus 150 plus two frames although moves are still to begin [wr261204-x2.12]', async () => {
        const m = await fresh();
        const run = floorRun(zoneOf(m, 0), 2);
        const link = seed(m, run.from, run.dir);
        await walkFrames(m, link, { base: T0, period: P16 }, 0, 1, true);
        clock.t = T0 + 20;
        m.mv.step(run.dir);
        m.mv.step(run.dir);
        expect(link.calls, 'fixture: two Steps, the second to begin at T0 + 220').toHaveLength(2);
        expect(m.mv.introHeld(T0 + 20)).toBe(true);
        expect(m.mv.introHeld(T0 + 399)).toBe(true);
        // The cap: T0 + 20 + 200 + 150 + 2 * 16 = T0 + 402.
        expect(m.mv.introHeld(T0 + 405)).toBe(false);
      });

      it('a battle whose first show the intro hold kept back is shown by the frame on which the hold ends, with no batch after it [wr261204-x2.12]', async () => {
        const m = await fresh();
        const bf = await import('./battleFrame');
        const cp = await import('./commandPort');
        cp.installCommandPort({ dispatch: () => Promise.resolve(), applyStack: () => undefined });
        const mount = document.createElement('div');
        document.body.append(mount);
        bf.mountBattleFrame(mount);
        bf.installIntroHold(m.mv.introHeld);
        const run = floorRun(zoneOf(m, 0), 2);
        const link = seed(m, run.from, run.dir);
        const s = { base: T0, period: P16 };
        frameOf(m, s, 0);
        clock.t = T0 + 3;
        m.mv.sendIntent({ Face: run.dir });
        await walkFrames(m, link, s, 1, 3, true);

        // A Deploying PvP battle of ME arrives at T0 + 52, while the slide onto the tile drawn on
        // frame 1 (T0 + 16) is still drawn; the batch's refresh asks the hold.
        const monster: StoreBattleMonster = {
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
        const battle: StoreBattle = {
          battleId: 31n,
          playerIdentity: ME,
          opponentIdentity: 'b2'.repeat(32),
          outcome: 'Ongoing',
          turnNumber: 1,
          sideA: { active: 0, team: [monster] },
          sideB: { active: 0, team: [monster] },
          partyMonsterIds: [7n],
          opponentMonsterIds: [],
          createdAtMs: 0n,
          weather: null,
        };
        const own: StoreMonsterPub = {
          monsterId: 7n,
          ownerIdentity: ME,
          speciesId: 1,
          nickname: 'm7',
          level: 5,
          xp: 0,
          currentHp: 23,
          statHp: 29,
          statAttack: 5,
          statDefense: 5,
          statSpeed: 5,
          statSpAttack: 5,
          statSpDefense: 5,
          partySlot: 0,
          tier: 0,
          essence: {} as StoreMonsterPub['essence'],
          trustTier: 'Unknown' as StoreMonsterPub['trustTier'],
          qualityTimeTier: 0,
          nutritionPct: 0,
          lastCareAtMs: 0n,
        };
        const tactical: StoreTacticalBattle = {
          battleId: 31n,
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
        clock.t = T0 + 52;
        m.session.store.upsertMonster(own);
        m.session.store.upsertBattle(battle);
        m.session.store.reconcileTacticalBattlesFromView([tactical]);
        bf.refreshBattle();
        expect(bf.battleFrameShown(), 'the first show is held').toBe(false);

        const shown = new Map<number, boolean>();
        await inSequence(17, async (i) => {
          const k = 4 + i;
          frameOf(m, s, k);
          shown.set(k, bf.battleFrameShown());
          await settleAll(link);
        });
        const due = firstFrameAtOrAfter(s, T0 + 16 + 200 + 16);
        expect(due, 'fixture: the hold ends strictly between two frames').toBe(15);
        expect(shown.get(due - 1)).toBe(false);
        expect(shown.get(due)).toBe(true);
        expect(bf.deployPanel?.visible).toBe(true);
      });

      it('a reconcile of a row that agrees with the prediction keeps the warp wait: no Step goes until 1,000 ms after the slot onto the warp tile ends [wr261204-x2.12]', async () => {
        const m = await fresh();
        const t = fakeTelemetry();
        m.mv.adoptTelemetry(t.telemetry);
        const door = doorPath(zoneOf(m, 0));
        const link = seed(m, door.c, door.dir);
        const s = { base: T0, period: P16 };
        frameOf(m, s, 0);
        pressAt(m, door.dir, T0 + 3);
        await walkFrames(m, link, s, 1, 10, true);
        // The server has not applied the Face yet: the row on C, nothing acked.
        m.session.store.upsertCharacter(
          character({ tileX: door.c.x, tileY: door.c.y, facing: door.dir }),
          clock.t,
        );
        m.mv.reconcileFromStore();
        expect(t.args('recordCorrection'), 'fixture: the row agrees').toHaveLength(0);
        expect(m.mv.predictor.predicted?.pos, 'fixture: drawn on the warp tile').toEqual(door.w);
        const walk = await walkFrames(m, link, s, 11, 80, true);
        const due = firstFrameAtOrAfter(s, T0 + 3 + 200 + 1000);
        expect(due, 'fixture: the wait ends strictly between two frames').toBe(76);
        expect(walk.sentAt).toEqual([due]);
      });

      it('a reconcile of a row that corrects the prediction ends the warp wait: the held key steps again on the first frame at or after the reconcile plus 200 [wr261204-x2.12]', async () => {
        const m = await fresh();
        const t = fakeTelemetry();
        m.mv.adoptTelemetry(t.telemetry);
        const door = doorPath(zoneOf(m, 0));
        const link = seed(m, door.c, door.dir);
        const s = { base: T0, period: P16 };
        frameOf(m, s, 0);
        pressAt(m, door.dir, T0 + 3);
        await walkFrames(m, link, s, 1, 10, true);
        // The server's row: the character still on C, facing the door, the Face acked.
        m.session.store.upsertCharacter(
          character({ tileX: door.c.x, tileY: door.c.y, facing: door.dir, ackedSeq: 1n }),
          clock.t,
        );
        m.mv.reconcileFromStore();
        expect(t.args('recordCorrection'), 'fixture: the row corrects').toHaveLength(1);
        const walk = await walkFrames(m, link, s, 11, 80, true);
        // The correction at T0 + 160 holds the chain for one step.
        const due = firstFrameAtOrAfter(s, T0 + 160 + 200);
        expect(due, 'fixture: the corrected slide ends strictly between two frames').toBe(23);
        expect(walk.sentAt).toEqual([due]);
        expect(inputs(link)).toEqual([
          moveInputToSdk({ Face: door.dir }),
          moveInputToSdk({ Step: door.dir }),
        ]);
      });

      /** The own row on a floor run, frames every 16 ms from T0 to frame 2; at T0 + 34 two Steps
       *  and a turn (slots [T0+34, T0+234], [T0+234, T0+434], [T0+434, T0+584]: the turn is still
       *  to begin on the frame at T0 + 432) and a switch to zone 1 asked. */
      async function switchHeldBehindTurn(
        m: Loaded,
      ): Promise<{ link: FakeLink; s: Schedule; asked: number }> {
        const run = floorRun(zoneOf(m, 0), 3);
        const link = seed(m, run.from, run.dir);
        const s = { base: T0, period: P16 };
        await walkFrames(m, link, s, 0, 2, false);
        const asked = T0 + 34;
        clock.t = asked;
        m.mv.step(run.dir);
        m.mv.step(run.dir);
        m.mv.sendIntent({ Face: across(run.dir) });
        expect(link.calls, 'fixture: two Steps and a turn are sent').toHaveLength(3);
        m.mv.switchZone(1);
        expect(m.mv.zoneSwapHeld(), 'fixture: the switch is held').toBe(true);
        return { link, s, asked };
      }

      it('a held zone switch with a move still to begin is not made on the frame at the asking plus 366 and is made on the frame at the asking plus 382 [wr261204-x2.12]', async () => {
        const m = await fresh();
        const { link, s, asked } = await switchHeldBehindTurn(m);
        expect(frameTime(s, 25), 'fixture: frame 25 is at the asking plus 366').toBe(asked + 366);
        expect(frameTime(s, 26), 'fixture: frame 26 is at the asking plus 382').toBe(asked + 382);
        const held = await walkFrames(m, link, s, 3, 25, false);
        for (let k = 3; k <= 25; k += 1) {
          expect(held.zones.get(k), `frame ${k}`).toBe(0);
        }
        expect(m.mv.predictor.queueDepth, 'fixture: the turn is still to begin').toBe(1);
        const capped = await walkFrames(m, link, s, 26, 26, false);
        expect(capped.zones.get(26)).toBe(1);
        expect(m.mv.zoneSwapHeld()).toBe(false);
      });

      it('a second switchZone to the pending zone later in the hold keeps the cap of the first asking [wr261204-x2.12]', async () => {
        const m = await fresh();
        const { link, s, asked } = await switchHeldBehindTurn(m);
        await walkFrames(m, link, s, 3, 12, false);
        clock.t = T0 + 200;
        m.mv.switchZone(1);
        expect(m.mv.zoneSwapHeld(), 'fixture: the switch is still held').toBe(true);
        const walk = await walkFrames(m, link, s, 13, 30, false);
        expect(firstFrameAtOrAfter(s, asked + 382), 'fixture: the first cap is on frame 26').toBe(
          26,
        );
        expect(walk.zones.get(25)).toBe(0);
        expect(firstFrameIn(walk, 1)).toBe(26);
      });

      it('introHeld is true at the first ask plus 381 and false at plus 382 with moves still to begin [wr261204-x2.12]', async () => {
        const m = await fresh();
        const run = floorRun(zoneOf(m, 0), 2);
        const link = seed(m, run.from, run.dir);
        await walkFrames(m, link, { base: T0, period: P16 }, 0, 1, true);
        clock.t = T0 + 20;
        m.mv.step(run.dir);
        m.mv.step(run.dir);
        expect(link.calls, 'fixture: two Steps, the second to begin at T0 + 220').toHaveLength(2);
        // No frame runs after the Steps, so both are still to begin at every reading below.
        expect(m.mv.predictor.queueDepth, 'fixture: both Steps are still to begin').toBe(2);
        // The cap: T0 + 20 + 200 + 150 + 2 * 16 = T0 + 402.
        expect(m.mv.introHeld(T0 + 20)).toBe(true);
        expect(m.mv.introHeld(T0 + 401)).toBe(true);
        expect(m.mv.introHeld(T0 + 402)).toBe(false);
      });

      /** The own row on a floor run, frames every 16 ms from T0, every call settled after its
       *  frame. Two Steps at T0 + 20 and the intro hold asked then (its cap T0 + 402); the second
       *  Step is drawn from T0 + 224, so its slide is drawn until T0 + 440 and the cap ends the
       *  hold on the frame at T0 + 416. Frames run to T0 + 496; then the row that acknowledges
       *  both Steps, and two more Steps at T0 + 500 (slots [T0+500, T0+700] and
       *  [T0+700, T0+900]), no frame after them. Returns T0 + 500. */
      async function introHoldEndedByCap(m: Loaded): Promise<number> {
        const run = floorRun(zoneOf(m, 0), 4);
        const link = seed(m, run.from, run.dir);
        const s = { base: T0, period: P16 };
        await walkFrames(m, link, s, 0, 1, true);
        clock.t = T0 + 20;
        m.mv.step(run.dir);
        m.mv.step(run.dir);
        expect(m.mv.introHeld(T0 + 20), 'fixture: the first asking holds').toBe(true);
        const walk = await walkFrames(m, link, s, 2, 31, true);
        expect(walk.tiles.get(13), 'fixture: one tile on until T0 + 208').toEqual(
          ahead(run.from, run.dir, 1),
        );
        expect(walk.tiles.get(14), 'fixture: the second tile from T0 + 224').toEqual(
          ahead(run.from, run.dir, 2),
        );
        publishAcceptedRow(m, link);
        const ask = T0 + 500;
        clock.t = ask;
        m.mv.step(run.dir);
        m.mv.step(run.dir);
        expect(link.calls, 'fixture: two more Steps are sent').toHaveLength(4);
        return ask;
      }

      it('introHeld asked for a new walk after a hold its cap ended holds again [wr261204-x2.12]', async () => {
        const m = await fresh();
        const ask = await introHoldEndedByCap(m);
        expect(m.mv.introHeld(ask)).toBe(true);
      });

      it('a second intro hold ends at its own asking plus 382 with moves still to begin [wr261204-x2.12]', async () => {
        const m = await fresh();
        const ask = await introHoldEndedByCap(m);
        expect(m.mv.introHeld(ask)).toBe(true);
        expect(m.mv.introHeld(ask + 381)).toBe(true);
        expect(m.mv.introHeld(ask + 382)).toBe(false);
      });
    });

    describe('kept presses', () => {
      /** The own row on a floor tile drawn by a frame at T0 (frames every 16 ms), facing `dir`;
       *  three turns in place sent at T0 + 3: slots [T0+3, T0+153], [T0+153, T0+303] and
       *  [T0+303, T0+453], none settled. */
      async function threeTurnsUnsettled(
        m: Loaded,
      ): Promise<{ link: FakeLink; s: Schedule; dir: WasmDirection; turn: WasmDirection }> {
        const run = floorRun(zoneOf(m, 0), 1);
        const link = seed(m, run.from, run.dir);
        const s = { base: T0, period: P16 };
        frameOf(m, s, 0);
        clock.t = T0 + 3;
        const turn = across(run.dir);
        m.mv.sendIntent({ Face: turn });
        m.mv.sendIntent({ Face: run.dir });
        m.mv.sendIntent({ Face: turn });
        expect(link.calls, 'fixture: three turns are sent').toHaveLength(3);
        expect(m.mv.estimatedLeadMs(T0 + 4), 'fixture: the lead is under 490').toBe(449);
        return { link, s, dir: run.dir, turn };
      }

      it('a press while three inputs are unsettled and the lead is at most 490 is neither sent nor predicted, and goes once on the first frame after a call settles [wr261204-x2.8]', async () => {
        const m = await fresh();
        const { link, s, dir, turn } = await threeTurnsUnsettled(m);
        const pending = m.mv.predictor.pendingCount;
        clock.t = T0 + 4;
        m.mv.sendIntent({ Face: OPPOSITE[dir] });
        expect(link.calls).toHaveLength(3);
        expect(m.mv.moveSendCount).toBe(3);
        expect(m.mv.predictor.pendingCount).toBe(pending);
        const capped = await walkFrames(m, link, s, 1, 10, false);
        expect(capped.sentAt, 'nothing goes while three are unsettled').toEqual([]);
        clock.t = frameTime(s, 10) + 5;
        await settleAll(link);
        const settled = await walkFrames(m, link, s, 11, 30, true);
        expect(settled.sentAt).toEqual([11]);
        expect(inputs(link)).toEqual([
          moveInputToSdk({ Face: turn }),
          moveInputToSdk({ Face: dir }),
          moveInputToSdk({ Face: turn }),
          moveInputToSdk({ Face: OPPOSITE[dir] }),
        ]);
      });

      it('a later press while three inputs are unsettled replaces the one kept: only the latest goes once a call settles [wr261204-x2.8]', async () => {
        const m = await fresh();
        const { link, s, dir, turn } = await threeTurnsUnsettled(m);
        clock.t = T0 + 4;
        m.mv.sendIntent({ Face: OPPOSITE[dir] });
        clock.t = T0 + 5;
        m.mv.sendIntent({ Face: OPPOSITE[turn] });
        expect(link.calls, 'fixture: neither press is sent').toHaveLength(3);
        await walkFrames(m, link, s, 1, 10, false);
        clock.t = frameTime(s, 10) + 5;
        await settleAll(link);
        const settled = await walkFrames(m, link, s, 11, 30, true);
        expect(settled.sentAt).toEqual([11]);
        expect(inputs(link)).toEqual([
          moveInputToSdk({ Face: turn }),
          moveInputToSdk({ Face: dir }),
          moveInputToSdk({ Face: turn }),
          moveInputToSdk({ Face: OPPOSITE[turn] }),
        ]);
      });

      it('a kept press whose wait ends while three inputs are unsettled stays kept and goes once on the first frame after a call settles [wr261204-x2.12]', async () => {
        const m = await fresh();
        const run = floorRun(zoneOf(m, 0), 2);
        const link = seed(m, run.from, run.dir);
        const s = { base: T0, period: P16 };
        frameOf(m, s, 0);
        // Slots [T0+3, T0+203], [T0+203, T0+403] and a turn [T0+403, T0+553].
        clock.t = T0 + 3;
        m.mv.step(run.dir);
        m.mv.step(run.dir);
        m.mv.sendIntent({ Face: OPPOSITE[run.dir] });
        expect(link.calls, 'fixture: two Steps and a turn are sent').toHaveLength(3);
        clock.t = T0 + 4;
        expect(m.mv.estimatedLeadMs(clock.t), 'fixture: the lead keeps the press').toBe(549);
        m.mv.sendIntent({ Face: across(run.dir) });
        expect(link.calls, 'fixture: the press is kept').toHaveLength(3);
        const capped = await walkFrames(m, link, s, 1, 20, false);
        expect(m.mv.estimatedLeadMs(frameTime(s, 20)), 'fixture: the wait has ended').toBe(233);
        expect(capped.sentAt, 'nothing goes while three are unsettled').toEqual([]);
        clock.t = frameTime(s, 20) + 5;
        await settleAll(link);
        const settled = await walkFrames(m, link, s, 21, 40, true);
        expect(settled.sentAt).toEqual([21]);
        expect(inputs(link)).toEqual([
          moveInputToSdk({ Step: run.dir }),
          moveInputToSdk({ Step: run.dir }),
          moveInputToSdk({ Face: OPPOSITE[run.dir] }),
          moveInputToSdk({ Face: across(run.dir) }),
        ]);
        expect(m.mv.holdReplayRejectCount).toBe(0);
      });

      it('a press kept while three inputs are unsettled is dropped once older than 2,000 ms: a settle after that sends nothing [wr261204-x2.12]', async () => {
        const m = await fresh();
        const { link, s, dir } = await threeTurnsUnsettled(m);
        clock.t = T0 + 4;
        m.mv.sendIntent({ Face: OPPOSITE[dir] });
        const capped = await walkFrames(m, link, s, 1, 126, false);
        expect(frameTime(s, 126), 'fixture: the last frame is 2,012 ms after the press').toBe(
          T0 + 4 + 2012,
        );
        expect(capped.sentAt).toEqual([]);
        clock.t = frameTime(s, 126) + 4;
        await settleAll(link);
        const settled = await walkFrames(m, link, s, 127, 140, true);
        expect(settled.sentAt).toEqual([]);
        expect(link.calls).toHaveLength(3);
      });

      it('a kept press is dropped while a frame closes the movement gate: nothing is sent past its wait, nor once the frame closes [wr261204-x2.12]', async () => {
        const m = await fresh();
        const door = doorPath(zoneOf(m, 0));
        const link = seed(m, door.c, door.dir);
        const s = { base: T0, period: P16 };
        frameOf(m, s, 0);
        // The Face steps onto the warp tile: the wait lasts to T0 + 1203.
        pressAt(m, door.dir, T0 + 3);
        await walkFrames(m, link, s, 1, 10, true);
        clock.t = T0 + 161;
        m.mv.sendIntent({ Face: across(door.dir) });
        expect(link.calls, 'fixture: the press is kept').toHaveLength(1);
        openHelp(m);
        expect(m.frames.movementGate(), 'fixture: the frame shuts the movement gate').toBe(false);
        const shut = await walkFrames(m, link, s, 11, 90, true);
        expect(shut.sentAt).toEqual([]);
        m.frames.hideFrame('helpView');
        m.frames.syncStack();
        expect(m.frames.movementGate(), 'fixture: the frame is closed').toBe(true);
        const reopened = await walkFrames(m, link, s, 91, 120, true);
        expect(reopened.sentAt).toEqual([]);
        expect(inputs(link)).toEqual([moveInputToSdk({ Face: door.dir })]);
      });

      /** The own row on C faces the warp W, drawn by a frame at T0; a Face steps onto W at
       *  T0 + 3 (the wait lasts to T0 + 1203); frames to T0 + 160; a press across the path kept
       *  at T0 + 50. No frame runs after T0 + 160 until the caller's. */
      async function pressKeptAt50(m: Loaded): Promise<{ link: FakeLink; press: WasmDirection }> {
        const door = doorPath(zoneOf(m, 0));
        const link = seed(m, door.c, door.dir);
        const s = { base: T0, period: P16 };
        frameOf(m, s, 0);
        clock.t = T0 + 3;
        m.mv.sendIntent({ Face: door.dir });
        await walkFrames(m, link, s, 1, 3, true);
        clock.t = T0 + 50;
        const press = across(door.dir);
        m.mv.sendIntent({ Face: press });
        expect(link.calls, 'fixture: the press is kept').toHaveLength(1);
        const waiting = await walkFrames(m, link, s, 4, 10, true);
        expect(waiting.sentAt, 'fixture: nothing goes during the wait').toEqual([]);
        return { link, press };
      }

      it('a kept press whose first sendable frame is exactly 2,000 ms after it is sent on that frame [wr261204-x2.12]', async () => {
        const m = await fresh();
        const { link, press } = await pressKeptAt50(m);
        const walk = await walkFrames(m, link, { base: T0 + 50 + 2000, period: P16 }, 0, 5, true);
        expect(walk.sentAt).toEqual([0]);
        expect(inputs(link).at(-1)).toEqual(moveInputToSdk({ Face: press }));
        expect(link.calls).toHaveLength(2);
      });

      it('a kept press whose first sendable frame is 2,001 ms after it is never sent [wr261204-x2.12]', async () => {
        const m = await fresh();
        const { link } = await pressKeptAt50(m);
        const walk = await walkFrames(m, link, { base: T0 + 50 + 2001, period: P16 }, 0, 5, true);
        expect(walk.sentAt).toEqual([]);
        expect(link.calls).toHaveLength(1);
      });
    });

    describe('the encounter countdown', () => {
      // Zone 0, row 9: floor to x = 17, tall grass from x = 18 to 23. At a lead level of 5 (in
      // the zone's bands) one grass step costs GRASS_STEP; a floor step costs nothing.
      const GRASS_STEP = 14_624;
      const IN_BAND_LEAD = 5;
      const GRASS_EDGE: Tile = { x: 17, y: 9 };
      /** A budget the first grass step spends to 0, with no grace: that step starts the battle. */
      const ONE_STEP_LEFT = { left: GRASS_STEP, grace: 0 };
      /** The budget and the grace both spent. */
      const SPENT = { left: 0, grace: 0 };

      const stepCall = (dir: WasmDirection, seq: bigint): MoveCall => ({
        input: moveInputToSdk({ Step: dir }),
        seq,
      });
      const faceCall = (dir: WasmDirection, seq: bigint): MoveCall => ({
        input: moveInputToSdk({ Face: dir }),
        seq,
      });

      /** ME connected with a player row of lead level `leadLevel` and its own row on `at` of
       *  zone 0 facing `facing` (`over` on top), reconciled. */
      function seatWithLead(
        m: Loaded,
        at: Tile,
        facing: WasmDirection,
        over: Partial<StoreCharacter> = {},
        leadLevel = IN_BAND_LEAD,
      ): FakeLink {
        const link = connect(m);
        m.session.store.upsertPlayer({ ...PLAYER, leadLevel });
        m.session.store.upsertCharacter(
          character({ tileX: at.x, tileY: at.y, facing, ...over }),
          clock.t,
        );
        m.mv.reconcileFromStore();
        return link;
      }

      /** A newer own row on (x, y) facing `facing` (`over` on top), reconciled. */
      function ownRowOn(
        m: Loaded,
        x: number,
        y: number,
        facing: WasmDirection,
        over: Partial<StoreCharacter> = {},
      ): void {
        m.session.store.upsertCharacter(
          character({ tileX: x, tileY: y, facing, ...over }),
          clock.t,
        );
        m.mv.reconcileFromStore();
      }

      const holdKey = (m: Loaded, dir: WasmDirection): void => {
        m.inputState.held.press(dir, clock.t - 200);
      };

      /** The own row on the grass edge facing East with one grass step of budget, East held
       *  past the commit threshold, frames every 16 ms from T0 to frame `last`. */
      async function heldIntoStop(
        m: Loaded,
        last: number,
        settle: boolean,
      ): Promise<{ link: FakeLink; s: Schedule; walk: Walk }> {
        const link = seatWithLead(m, GRASS_EDGE, 'East', { encounterHint: ONE_STEP_LEFT });
        holdKey(m, 'East');
        const s = { base: T0, period: P16 };
        frameOf(m, s, 0);
        const walk = await walkFrames(m, link, s, 1, last, settle);
        return { link, s, walk };
      }

      it('the step onto the predicted stop tile goes at a lead of 0, and no Step follows it over 2 s of a held key, every call answered [wr261204-m.1]', async () => {
        const m = await fresh();
        const { link, s, walk } = await heldIntoStop(m, 130, true);
        expect(frameTime(s, 130) - frameTime(s, 1), 'fixture: over 2 s of frames').toBeGreaterThan(
          2000,
        );
        expect(walk.sentAt).toEqual([1]);
        expect(link.calls).toEqual([stepCall('East', 1n)]);
        expect(walk.tiles.get(130)).toEqual({ x: 18, y: 9 });
      });

      it('the step onto the predicted stop tile goes, and no Step follows it over 2 s of a held key with that call unanswered [wr261204-m.1]', async () => {
        const m = await fresh();
        const { link, walk } = await heldIntoStop(m, 130, false);
        expect(walk.sentAt).toEqual([1]);
        expect(link.calls).toEqual([stepCall('East', 1n)]);
      });

      it('with a grace of 2 the first grass step cannot start a battle: the second is the stop step and no Step follows it [wr261204-m.1]', async () => {
        const m = await fresh();
        const link = seatWithLead(m, GRASS_EDGE, 'East', {
          encounterHint: { left: GRASS_STEP, grace: 2 },
        });
        holdKey(m, 'East');
        const s = { base: T0, period: P16 };
        frameOf(m, s, 0);
        const walk = await walkFrames(m, link, s, 1, 60, true);
        expect(link.calls).toEqual([stepCall('East', 1n), stepCall('East', 2n)]);
        expect(walk.tiles.get(60)).toEqual({ x: 19, y: 9 });
      });

      /** The own row on the grass edge facing East with one grass step of budget, drawn at T0;
       *  the stop step sent by `step` at T0 and answered at T0 + 10. */
      async function stopStepAnswered(m: Loaded): Promise<FakeLink> {
        const link = seatWithLead(m, GRASS_EDGE, 'East', { encounterHint: ONE_STEP_LEFT });
        frameOf(m, { base: T0, period: P16 }, 0);
        m.mv.step('East');
        expect(link.calls, 'fixture: the stop step is sent').toEqual([stepCall('East', 1n)]);
        clock.t = T0 + 10;
        await settleAll(link);
        clock.t = T0 + 20;
        expect(m.mv.estimatedLeadMs(clock.t), 'fixture: the lead holds no press').toBe(180);
        return link;
      }

      it('a press that steps past a pending stop is not sent [wr261204-m.1]', async () => {
        const m = await fresh();
        const link = await stopStepAnswered(m);
        m.mv.sendIntent({ Face: 'East' });
        expect(link.calls).toEqual([stepCall('East', 1n)]);
      });

      it('a Jump while a stop is pending is not sent [wr261204-m.1]', async () => {
        const m = await fresh();
        const link = await stopStepAnswered(m);
        m.mv.jump();
        expect(link.calls).toEqual([stepCall('East', 1n)]);
      });

      it('a turn in place while a stop is pending is sent [wr261204-m.1]', async () => {
        const m = await fresh();
        const link = await stopStepAnswered(m);
        m.mv.sendIntent({ Face: 'North' });
        expect(link.calls).toEqual([stepCall('East', 1n), faceCall('North', 2n)]);
      });

      it('with no hint a held Step waits while three inputs are unacknowledged, all answered, and goes on the frame after a row acknowledges one [wr261204-m.1]', async () => {
        const m = await fresh();
        expect(
          m.wasm.encounter_horizon(),
          'the unacknowledged inputs a moving one waits behind',
        ).toBe(3);
        const link = seed(m, { x: 11, y: 9 }, 'East');
        holdKey(m, 'East');
        const s = { base: T0, period: P16 };
        frameOf(m, s, 0);
        // Every call is answered on its frame, so the base's caps on unsettled calls hold nothing.
        const walk = await walkFrames(m, link, s, 1, 60, true);
        expect(m.mv.unsettledStepCount(), 'fixture: every call is answered').toBe(0);
        expect(walk.sentAt).toHaveLength(3);
        expect(inputs(link)).toEqual([
          moveInputToSdk({ Step: 'East' }),
          moveInputToSdk({ Step: 'East' }),
          moveInputToSdk({ Step: 'East' }),
        ]);
        ownRowOn(m, 12, 9, 'East', { ackedSeq: 1n });
        const next = await walkFrames(m, link, s, 61, 61, true);
        expect(next.sentAt).toEqual([61]);
        expect(link.calls.at(-1)).toEqual(stepCall('East', 4n));
      });

      /** With no hint, the own row on (11,9) facing East drawn at T0; three Steps sent (two at
       *  T0, one at T0 + 10), each answered 10 ms after it went, none acknowledged; the clock at
       *  T0 + 200, where the estimated lead (400) holds no press. */
      async function threeStepsAnswered(m: Loaded): Promise<FakeLink> {
        const link = seed(m, { x: 11, y: 9 }, 'East');
        frameOf(m, { base: T0, period: P16 }, 0);
        m.mv.step('East');
        m.mv.step('East');
        clock.t = T0 + 10;
        await settleAll(link);
        m.mv.step('East');
        clock.t = T0 + 20;
        await settleAll(link);
        expect(link.calls, 'fixture: three Steps are sent').toHaveLength(3);
        // All answered, so the base's cap of three unsettled inputs is not what holds the next.
        expect(m.mv.unsettledStepCount(), 'fixture: every call is answered').toBe(0);
        clock.t = T0 + 200;
        expect(m.mv.estimatedLeadMs(clock.t), 'fixture: the lead holds no press').toBe(400);
        return link;
      }

      it('with no hint a press that steps waits while three inputs are unacknowledged, all answered, and the frame after a row acknowledges one sends it [wr261204-m.1]', async () => {
        const m = await fresh();
        const link = await threeStepsAnswered(m);
        m.mv.sendIntent({ Face: 'East' });
        expect(link.calls).toHaveLength(3);
        ownRowOn(m, 12, 9, 'East', { ackedSeq: 1n });
        clock.t = T0 + 216;
        m.mv.stepWorldFrame(clock.t);
        expect(link.calls).toHaveLength(4);
        expect(link.calls.at(-1)).toEqual(faceCall('East', 4n));
      });

      it('with no hint a Jump while three inputs are unacknowledged, all answered, is not sent, nor later [wr261204-m.1]', async () => {
        const m = await fresh();
        const link = await threeStepsAnswered(m);
        m.mv.jump();
        expect(link.calls).toHaveLength(3);
        ownRowOn(m, 12, 9, 'East', { ackedSeq: 1n });
        clock.t = T0 + 216;
        m.mv.stepWorldFrame(clock.t);
        expect(link.calls).toHaveLength(3);
      });

      it('with no hint a turn in place is sent while three inputs are unacknowledged [wr261204-m.1]', async () => {
        const m = await fresh();
        const link = await threeStepsAnswered(m);
        m.mv.sendIntent({ Face: 'North' });
        expect(link.calls).toHaveLength(4);
        expect(link.calls.at(-1)).toEqual(faceCall('North', 4n));
      });

      it('with no hint a press that steps is sent while two inputs are unacknowledged [wr261204-m.1]', async () => {
        const m = await fresh();
        const link = seed(m, { x: 11, y: 9 }, 'East');
        frameOf(m, { base: T0, period: P16 }, 0);
        m.mv.step('East');
        m.mv.step('East');
        clock.t = T0 + 10;
        await settleAll(link);
        clock.t = T0 + 200;
        expect(m.mv.estimatedLeadMs(clock.t), 'fixture: the lead holds no press').toBe(200);
        m.mv.sendIntent({ Face: 'East' });
        expect(link.calls).toEqual([
          stepCall('East', 1n),
          stepCall('East', 2n),
          faceCall('East', 3n),
        ]);
      });

      it('with a player row and no own row nothing is sent, and the own row lets the held Step go [wr261204-m.1]', async () => {
        const m = await fresh();
        const link = connect(m);
        m.session.store.upsertPlayer({ ...PLAYER, leadLevel: IN_BAND_LEAD });
        holdKey(m, 'East');
        const s = { base: T0, period: P16 };
        const before = await walkFrames(m, link, s, 0, 10, true);
        m.mv.step('East');
        m.mv.sendIntent({ Face: 'East' });
        m.mv.jump();
        expect(before.sentAt).toEqual([]);
        expect(link.calls).toEqual([]);
        ownRowOn(m, 11, 9, 'East');
        const after = await walkFrames(m, link, s, 11, 20, true);
        expect(after.sentAt).toEqual([12]);
        expect(link.calls).toEqual([stepCall('East', 1n)]);
      });

      it('with an own row and no player row nothing is sent, and the player row lets the held Step go [wr261204-m.1]', async () => {
        const m = await fresh();
        const link = connect(m);
        ownRowOn(m, 11, 9, 'East');
        holdKey(m, 'East');
        const s = { base: T0, period: P16 };
        const before = await walkFrames(m, link, s, 0, 10, true);
        m.mv.step('East');
        m.mv.sendIntent({ Face: 'East' });
        m.mv.jump();
        expect(before.sentAt).toEqual([]);
        expect(link.calls).toEqual([]);
        m.session.store.upsertPlayer({ ...PLAYER, leadLevel: IN_BAND_LEAD });
        m.mv.reconcileFromStore();
        const after = await walkFrames(m, link, s, 11, 20, true);
        expect(after.sentAt).toEqual([12]);
        expect(link.calls).toEqual([stepCall('East', 1n)]);
      });

      /** The held walk from the grass edge with one grass step of budget and a lead level of
       *  `leadLevel`, frames every 16 ms to T0 + 320, every call answered. */
      async function heldWalkAtLead(leadLevel: number): Promise<FakeLink> {
        const m = await fresh();
        const link = seatWithLead(
          m,
          GRASS_EDGE,
          'East',
          { encounterHint: ONE_STEP_LEFT },
          leadLevel,
        );
        holdKey(m, 'East');
        const s = { base: T0, period: P16 };
        frameOf(m, s, 0);
        await walkFrames(m, link, s, 1, 20, true);
        return link;
      }

      it('a lead level of 0 holds nothing: the held walk goes on past (18,9) [wr261204-m.1]', async () => {
        const link = await heldWalkAtLead(0);
        expect(link.calls).toEqual([stepCall('East', 1n), stepCall('East', 2n)]);
      });

      it('a lead level of 9, in no band of the zone, holds nothing: the held walk goes on past (18,9) [wr261204-m.1]', async () => {
        const link = await heldWalkAtLead(9);
        expect(link.calls).toEqual([stepCall('East', 1n), stepCall('East', 2n)]);
      });

      it('a newer own row with no hint, the stop step still unacknowledged, lets the next held Step go on the next frame [wr261204-m.1]', async () => {
        const m = await fresh();
        const { link, s } = await heldIntoStop(m, 40, true);
        expect(inputs(link), 'fixture: the stop step alone is sent').toEqual([
          moveInputToSdk({ Step: 'East' }),
        ]);
        ownRowOn(m, 17, 9, 'East');
        const next = await walkFrames(m, link, s, 41, 41, true);
        expect(next.sentAt).toEqual([41]);
        expect(link.calls.at(-1)).toEqual(stepCall('East', 2n));
      });

      /** At 60 Hz, the own row on (15,9) facing North, the lead level at 5, no hint: a turn
       *  East at T0 + 3 answered in 10 ms, a press East at t0 = T0 + 395 (its Face steps onto
       *  (16,9)), the held Step onto (17,9) on the frame that slide ends, both answered at
       *  t0 + 390; then a row that acknowledges all three on (17,9) facing East (`over` on top).
       *  The held Step that comes next lands on (18,9). */
      async function approachGrassEdge(
        m: Loaded,
        over: Partial<StoreCharacter>,
      ): Promise<{ link: FakeLink; s: Schedule; t0: number }> {
        const link = seatWithLead(m, { x: 15, y: 9 }, 'North');
        const s = { base: T0, period: HZ60 };
        frameOf(m, s, 0);
        clock.t = T0 + 3;
        m.mv.sendIntent({ Face: 'East' });
        clock.t = T0 + 13;
        link.settles[0]?.resolve();
        await flush();
        await walkFrames(m, link, s, 1, 23, false);
        const t0 = T0 + 395;
        pressAt(m, 'East', t0);
        const toC = await walkFrames(m, link, s, 24, 47, false);
        expect(toC.sentAt, 'fixture: the Step onto (17,9) goes as the slide ends').toEqual([
          firstFrameAtOrAfter(s, t0 + 200),
        ]);
        clock.t = t0 + 390;
        link.settles[1]?.resolve();
        link.settles[2]?.resolve();
        await flush();
        ownRowOn(m, 17, 9, 'East', { ackedSeq: 3n, ...over });
        expect(inputs(link), 'fixture: a turn, a press and a Step').toEqual([
          moveInputToSdk({ Face: 'East' }),
          moveInputToSdk({ Face: 'East' }),
          moveInputToSdk({ Step: 'East' }),
        ]);
        return { link, s, t0 };
      }

      it('the held Step onto the predicted stop tile is not sent on any frame whose estimated lead is over 100 and goes on the first frame at or under it [wr261204-m.6]', async () => {
        const m = await fresh();
        const { link, s, t0 } = await approachGrassEdge(m, { encounterHint: ONE_STEP_LEFT });
        expect(m.mv.estimatedLeadMs(t0 + 679)).toBe(101);
        expect(m.mv.estimatedLeadMs(t0 + 680)).toBe(100);
        const leads = new Map<number, number>();
        const sentAt: number[] = [];
        for (let k = 48; k <= 70; k += 1) {
          leads.set(k, m.mv.estimatedLeadMs(frameTime(s, k)));
          const before = link.calls.length;
          frameOf(m, s, k);
          if (link.calls.length > before) sentAt.push(k);
        }
        const due = firstFrameAtOrAfter(s, t0 + 680);
        expect(due, 'fixture: t0 + 680 falls strictly between two frames').toBe(65);
        expect(sentAt).toEqual([due]);
        for (let k = 48; k < due; k += 1) {
          expect(leads.get(k), `the lead at frame ${k}`).toBeGreaterThan(100);
        }
        expect(leads.get(due)).toBeLessThanOrEqual(100);
        expect(link.calls.at(-1)).toEqual(stepCall('East', 4n));
      });

      it('at a lead over 100 a held Step that is not the stop step goes as the slide ends: one more grass step of budget [wr261204-m.6]', async () => {
        const m = await fresh();
        const { link, s, t0 } = await approachGrassEdge(m, {
          encounterHint: { left: GRASS_STEP + 1, grace: 0 },
        });
        expect(
          m.mv.estimatedLeadMs(frameTime(s, 48)),
          'fixture: the lead is over 100',
        ).toBeGreaterThan(100);
        const walk = await walkFrames(m, link, s, 48, 55, false);
        expect(walk.sentAt).toEqual([firstFrameAtOrAfter(s, t0 + 400)]);
        expect(link.calls.at(-1)).toEqual(stepCall('East', 4n));
      });

      it('at a lead over 100 a held Step goes as the slide ends when the row has no hint [wr261204-m.6]', async () => {
        const m = await fresh();
        const { link, s, t0 } = await approachGrassEdge(m, {});
        expect(
          m.mv.estimatedLeadMs(frameTime(s, 48)),
          'fixture: the lead is over 100',
        ).toBeGreaterThan(100);
        const walk = await walkFrames(m, link, s, 48, 55, false);
        expect(walk.sentAt).toEqual([firstFrameAtOrAfter(s, t0 + 400)]);
        expect(link.calls.at(-1)).toEqual(stepCall('East', 4n));
      });

      it('the held Step onto the predicted stop tile goes on the frame whose estimated lead is exactly 100 [wr261204-m.6]', async () => {
        const m = await fresh();
        expect(m.config.EFFECT_SEND_LEAD_MS).toBe(100);
        const link = seatWithLead(m, { x: 16, y: 9 }, 'North', { encounterHint: ONE_STEP_LEFT });
        const s = { base: T0, period: 10 };
        frameOf(m, s, 0);
        // A turn East answered in 10 ms: estimated [T0+5, T0+155].
        m.mv.sendIntent({ Face: 'East' });
        frameOf(m, s, 1);
        link.settles[0]?.resolve();
        await flush();
        await walkFrames(m, link, s, 2, 20, false);
        // The press steps onto (17,9), [T0+200, T0+400] on the chain; answered at T0 + 330.
        pressAt(m, 'East', T0 + 200);
        const toEdge = await walkFrames(m, link, s, 21, 33, false);
        expect(toEdge.sentAt, 'fixture: nothing goes before the slide onto (17,9) ends').toEqual(
          [],
        );
        link.settles[1]?.resolve();
        await flush();
        expect(m.mv.estimatedLeadMs(T0 + 400), 'fixture: the lead at the chain end').toBe(120);
        expect(m.mv.estimatedLeadMs(T0 + 410)).toBe(110);
        expect(m.mv.estimatedLeadMs(T0 + 420)).toBe(100);
        const toStop = await walkFrames(m, link, s, 34, 50, false);
        expect(toStop.sentAt).toEqual([42]);
        expect(link.calls).toEqual([
          faceCall('East', 1n),
          faceCall('East', 2n),
          stepCall('East', 3n),
        ]);
      });

      it('a press that steps onto the predicted stop tile at a lead over 100 is kept and sent once by the first frame at a lead of 100 [wr261204-m.6]', async () => {
        const m = await fresh();
        const link = seatWithLead(m, GRASS_EDGE, 'North', { encounterHint: ONE_STEP_LEFT });
        const s = { base: T0, period: 10 };
        frameOf(m, s, 0);
        m.mv.sendIntent({ Face: 'East' });
        frameOf(m, s, 1);
        link.settles[0]?.resolve();
        await flush();
        frameOf(m, s, 2);
        // The turn answered in 10 ms ends at T0 + 155 in the estimate.
        expect(m.mv.estimatedLeadMs(T0 + 20), 'fixture: the lead at the press').toBe(130);
        m.mv.sendIntent({ Face: 'East' });
        expect(link.calls, 'the press is not sent').toEqual([faceCall('East', 1n)]);
        expect(m.mv.estimatedLeadMs(T0 + 40)).toBe(110);
        expect(m.mv.estimatedLeadMs(T0 + 50)).toBe(100);
        const walk = await walkFrames(m, link, s, 3, 20, true);
        expect(walk.sentAt).toEqual([5]);
        expect(link.calls).toEqual([faceCall('East', 1n), faceCall('East', 2n)]);
      });

      it('a row that acknowledges the stop step on the stop tile with no hint lets the next held Step go on the very next frame [wr261204-m.2]', async () => {
        const m = await fresh();
        const { link, s } = await heldIntoStop(m, 40, true);
        expect(inputs(link), 'fixture: the stop step alone is sent').toEqual([
          moveInputToSdk({ Step: 'East' }),
        ]);
        ownRowOn(m, 18, 9, 'East', { ackedSeq: 1n });
        const next = await walkFrames(m, link, s, 41, 41, true);
        expect(next.sentAt).toEqual([41]);
        expect(link.calls.at(-1)).toEqual(stepCall('East', 2n));
      });

      it('a row that acknowledges the stop step on the stop tile with a relatched budget lets the next held Step go on the very next frame [wr261204-m.2]', async () => {
        const m = await fresh();
        const { link, s } = await heldIntoStop(m, 40, true);
        expect(inputs(link), 'fixture: the stop step alone is sent').toEqual([
          moveInputToSdk({ Step: 'East' }),
        ]);
        ownRowOn(m, 18, 9, 'East', { ackedSeq: 1n, encounterHint: { left: 0, grace: 4 } });
        const next = await walkFrames(m, link, s, 41, 41, true);
        expect(next.sentAt).toEqual([41]);
        expect(link.calls.at(-1)).toEqual(stepCall('East', 2n));
      });

      it('a newer row that does not yet acknowledge the stop step, with the same hint, lets no Step go [wr261204-m.2]', async () => {
        const m = await fresh();
        const { link, s } = await heldIntoStop(m, 40, true);
        expect(inputs(link), 'fixture: the stop step alone is sent').toEqual([
          moveInputToSdk({ Step: 'East' }),
        ]);
        ownRowOn(m, 17, 9, 'East', { encounterHint: ONE_STEP_LEFT });
        const walk = await walkFrames(m, link, s, 41, 60, true);
        expect(walk.sentAt).toEqual([]);
        expect(link.calls).toEqual([stepCall('East', 1n)]);
      });

      /** The own row on the grass edge facing East with one grass step of budget, drawn at T0;
       *  the stop step sent by `step` at T0 (answered on each frame when `settle`), frames to
       *  T0 + 320; then the row that acknowledges it on (18,9) facing East, budget and grace
       *  spent: the battle of that step is owed. */
      async function stopOwed(
        m: Loaded,
        settle: boolean,
      ): Promise<{ link: FakeLink; s: Schedule }> {
        const link = seatWithLead(m, GRASS_EDGE, 'East', { encounterHint: ONE_STEP_LEFT });
        const s = { base: T0, period: P16 };
        frameOf(m, s, 0);
        m.mv.step('East');
        expect(link.calls, 'fixture: the stop step is sent').toEqual([stepCall('East', 1n)]);
        await walkFrames(m, link, s, 1, 20, settle);
        ownRowOn(m, 18, 9, 'East', { ackedSeq: 1n, encounterHint: SPENT });
        return { link, s };
      }

      it('while the acknowledged stop step owes its battle no held Step goes, and a row with no hint resumes the walk on the next frame [wr261204-m.6]', async () => {
        const m = await fresh();
        const { link, s } = await stopOwed(m, true);
        holdKey(m, 'East');
        const owedWalk = await walkFrames(m, link, s, 21, 80, true);
        expect(owedWalk.sentAt).toEqual([]);
        ownRowOn(m, 18, 9, 'East', { ackedSeq: 1n });
        const resumed = await walkFrames(m, link, s, 81, 81, true);
        expect(resumed.sentAt).toEqual([81]);
        expect(link.calls).toEqual([stepCall('East', 1n), stepCall('East', 2n)]);
      });

      it('while the acknowledged stop step owes its battle a turn in place is not sent [wr261204-m.6]', async () => {
        const m = await fresh();
        const { link } = await stopOwed(m, true);
        m.mv.sendIntent({ Face: 'North' });
        expect(link.calls).toEqual([stepCall('East', 1n)]);
      });

      it('a row on a grass tile with budget and grace spent owes nothing when the input it acknowledges is a turn: a held floor Step goes [wr261204-m.6]', async () => {
        const m = await fresh();
        const link = seatWithLead(m, { x: 18, y: 9 }, 'East');
        const s = { base: T0, period: P16 };
        frameOf(m, s, 0);
        m.mv.sendIntent({ Face: 'North' });
        expect(link.calls, 'fixture: the turn is sent').toEqual([faceCall('North', 1n)]);
        await walkFrames(m, link, s, 1, 20, true);
        // Facing North, the tile behind (18,9) is (18,10), tall grass.
        ownRowOn(m, 18, 9, 'North', { ackedSeq: 1n, encounterHint: SPENT });
        holdKey(m, 'West');
        // Frame 33 is the last before the slide onto (17,9) ends and the next floor Step is due.
        const walk = await walkFrames(m, link, s, 21, 33, true);
        expect(walk.sentAt).toEqual([21]);
        expect(link.calls).toEqual([faceCall('North', 1n), stepCall('West', 2n)]);
      });

      it('a prediction reset drops the owed stop: on the same row a held floor Step refused before it goes after it [wr261204-m.6]', async () => {
        const m = await fresh();
        const { link, s } = await stopOwed(m, true);
        holdKey(m, 'West');
        const owedWalk = await walkFrames(m, link, s, 21, 30, true);
        expect(owedWalk.sentAt, 'the owed stop holds the floor Step').toEqual([]);
        m.mv.resetPredictionState();
        m.mv.reconcileFromStore();
        holdKey(m, 'West');
        const walk = await walkFrames(m, link, s, 31, 40, true);
        expect(walk.sentAt).toEqual([32]);
        expect(link.calls).toEqual([stepCall('East', 1n), stepCall('West', 2n)]);
      });

      it('a reconnect drops the owed stop: a held floor Step refused before it goes after it [wr261204-m.6]', async () => {
        const m = await fresh();
        const { link, s } = await stopOwed(m, true);
        holdKey(m, 'West');
        const owedWalk = await walkFrames(m, link, s, 21, 30, true);
        expect(owedWalk.sentAt, 'the owed stop holds the floor Step').toEqual([]);
        m.mv.resetSenderForReconnect(true);
        const walk = await walkFrames(m, link, s, 31, 40, true);
        expect(walk.sentAt).toEqual([31]);
        expect(link.calls).toEqual([stepCall('East', 1n), stepCall('West', 2n)]);
      });

      it('the rejection of the stop step drops the owed stop: on the next row a held floor Step refused before it goes [wr261204-m.6]', async () => {
        const m = await fresh();
        const { link, s } = await stopOwed(m, false);
        holdKey(m, 'West');
        const owedWalk = await walkFrames(m, link, s, 21, 30, false);
        expect(owedWalk.sentAt, 'the owed stop holds the floor Step').toEqual([]);
        link.settles[0]?.reject(new Error('rejected'));
        await flush();
        ownRowOn(m, 18, 9, 'East', { ackedSeq: 1n, encounterHint: SPENT });
        const walk = await walkFrames(m, link, s, 31, 40, false);
        expect(walk.sentAt).toEqual([31]);
        expect(link.calls).toEqual([stepCall('East', 1n), stepCall('West', 2n)]);
      });

      it('a frame drawn with the movement gate closed drops the owed stop: once it reopens a held floor Step refused before goes [wr261204-m.6]', async () => {
        const m = await fresh();
        const { link, s } = await stopOwed(m, true);
        holdKey(m, 'West');
        const owedWalk = await walkFrames(m, link, s, 21, 30, true);
        expect(owedWalk.sentAt, 'the owed stop holds the floor Step').toEqual([]);
        openHelp(m);
        expect(m.frames.movementGate(), 'fixture: the frame shuts the movement gate').toBe(false);
        frameOf(m, s, 31);
        m.frames.hideFrame('helpView');
        m.frames.syncStack();
        expect(m.frames.movementGate(), 'fixture: the frame is closed').toBe(true);
        holdKey(m, 'West');
        const walk = await walkFrames(m, link, s, 32, 40, true);
        expect(walk.sentAt).toEqual([32]);
        expect(link.calls).toEqual([stepCall('East', 1n), stepCall('West', 2n)]);
      });
    });
  });
});
