// @vitest-environment happy-dom
// shell/movement's own avatar walking into wild encounters over a link with a delay each way, on
// the cadence sender. One virtual clock drives the real module: an event queue orders the frame
// loop, the key presses, the reducer replies, the server's 200 ms ticks, the rows it publishes and
// the battle rows. The server is a model of the accept-time movement reducer: each input is dated
// and applied when it arrives (wasm `apply_move_dated`), its encounter countdown runs then or waits
// for its slot (the effect lead), a battle start leaves an allowance of inputs, and each tick
// publishes the own row with its encounter hint. One module registry serves every walk of a test:
// between walks the battle ends, the model puts the character back on the start tile with a fresh
// countdown and publishes that row. Every check reads what the module drew (`lastRendered`), what
// it predicts and what it put on the wire.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  SdkMoveInput,
  WasmAction,
  WasmCharacterState,
  WasmDatedMove,
  WasmDirection,
  WasmMoveInput,
  WasmSlot,
} from '../convert/convert';
import type { StoreBattle, StoreBattleMonster, StoreCharacter, StorePlayer } from '../net/store';
import type { RawTileMap } from '../render/map';

type SessionModule = typeof import('./session');
type ConnLink = Parameters<SessionModule['adoptConnection']>[0];
type WasmModule = typeof import('../../../client-wasm/pkg/client_wasm.js');

interface Loaded {
  readonly mv: typeof import('./movement');
  readonly session: SessionModule;
  readonly inputState: typeof import('./inputState');
  readonly frames: typeof import('./frames');
  readonly battleFrame: typeof import('./battleFrame');
  readonly config: typeof import('./config');
  readonly wasm: WasmModule;
}

/** The registry of the running simulation, so the cleanup resets the wasm active zone. */
let loaded: Loaded | undefined;

async function fresh(): Promise<Loaded> {
  vi.resetModules();
  vi.stubEnv('VITE_MR_MOVE_SENDER', 'cadence');
  const wasm = await import('../../../client-wasm/pkg/client_wasm.js');
  const session = await import('./session');
  const feedback = await import('./feedback');
  const inputState = await import('./inputState');
  await import('./screenContext');
  const frames = await import('./frames');
  const config = await import('./config');
  await import('../render/map');
  await import('../ui/i18n/resolver');
  await import('../observability/telemetry');
  const mv = await import('./movement');
  const battleFrame = await import('./battleFrame');
  feedback.installHintHost({
    menuOnTop: () => frames.menuPlace() === 'top',
    repaintMenu: () => {},
  });
  loaded = { mv, session, inputState, frames, battleFrame, config, wasm };
  expect(mv.rawMap.zone_id, 'fixture: a fresh module draws zone 0').toBe(0);
  return loaded;
}

/** The clock reading every simulation starts at (the frame window is seeded from it at import). */
const T0 = 10_000;
const clock = { t: T0 };

const ME = 'a1'.repeat(32);
const OWN = 1n;
/** The own lead monster's level: inside the level band of zone 0's tall grass. */
const LEAD_LEVEL = 5;

const PLAYER: StorePlayer = {
  identity: ME,
  entityId: OWN,
  name: 'me',
  online: true,
  discriminator: 1,
  leadLevel: LEAD_LEVEL,
};

const OK = 'ok';
const BATTLE_REFUSAL = 'cannot move during an ongoing battle';
const STALE_SEQ = 'stale seq';
const EFFECT_PENDING = 'effect pending';
const TOO_EARLY = 'too early';

/** The encounter budget one step into zone 0's tall grass costs a lead of `LEAD_LEVEL`. */
const GRASS_COST = 14_624;
/** An armed countdown at or under this budget is published: four grass steps. */
const REVEAL = 4 * GRASS_COST;
/** A budget no walk here spends: the one the model draws after a battle starts. */
const FAR_BUDGET = 40 * GRASS_COST;
/** How far ahead of its arrival a costed step's slot may start before its countdown waits. */
const EFFECT_LEAD_MS = 150;
/** The inputs a battle start admits, less the accepted moves that start after it. */
const BATTLE_ALLOWANCE = 2;
const TICK_MS = 200;
const HZ60 = 1000 / 60;
const HZ30 = 1000 / 30;
const EPS = 1e-6;
const TIMEOUT = 60_000;

const ENCOUNTERS = 200;
const ARMING_LOST_WALKS = 50;
const SPEED_WALKS = 4;
const TELEPORT_PRESSES = 450;
const TURN_WALKS = 100;

type Tile = { readonly x: number; readonly y: number };
type Hz = 60 | 30;

const DIRS: readonly WasmDirection[] = ['North', 'South', 'East', 'West'];
/** Row 9 of zone 0: floor for x = 11..17, tall grass for x = 18..23, floor for x = 24..25. */
const GRASS_WALK_FROM: Tile = { x: 11, y: 9 };
const FIRST_GRASS_X = 18;
/** Row 10 of zone 0: floor for x = 1..17. */
const FLOOR_WALK_FROM: Tile = { x: 1, y: 10 };
/** The held Steps of a floor walk: after the press's Face to (2,10) they end on (17,10). */
const FLOOR_WALK_STEPS = 15;

const periodOf = (hz: Hz): number => (hz === 60 ? HZ60 : HZ30);

/** A small seeded generator of floats in [0, 1) (mulberry32). */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/** Drain the pending microtasks (the `.then` / `.catch` legs of a settled send). */
async function flush(): Promise<void> {
  let p: Promise<void> = Promise.resolve();
  for (let i = 0; i < 20; i += 1) p = p.then(() => undefined);
  await p;
}

function toWasm(input: SdkMoveInput): WasmMoveInput {
  switch (input.tag) {
    case 'Step':
      return { Step: input.value.tag };
    case 'Face':
      return { Face: input.value.tag };
    case 'Jump':
      return 'Jump';
  }
}

const isStep = (input: WasmMoveInput): boolean => input !== 'Jump' && 'Step' in input;

/** A Step, a Jump, or a Face of the direction the walk faces: an input that is not a turn. */
const isMovingFor =
  (facing: WasmDirection) =>
  (input: WasmMoveInput): boolean =>
    input === 'Jump' || 'Step' in input || input.Face === facing;

const inputName = (input: WasmMoveInput): string =>
  input === 'Jump' ? 'Jump' : 'Step' in input ? `Step ${input.Step}` : `Face ${input.Face}`;

const cheb = (a: Tile, b: Tile): number => Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y));
const sameTile = (a: Tile | undefined, b: Tile): boolean =>
  a !== undefined && a.x === b.x && a.y === b.y;
const showTile = (t: Tile | undefined): string =>
  t === undefined ? 'none' : `(${t.x.toFixed(3)},${t.y.toFixed(3)})`;

class EventQueue {
  readonly #events: { readonly at: number; readonly fn: () => void }[] = [];

  push(at: number, fn: () => void): void {
    let lo = 0;
    let hi = this.#events.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.#events[mid]!.at <= at) lo = mid + 1;
      else hi = mid;
    }
    this.#events.splice(lo, 0, { at, fn });
  }

  next(end: number): { readonly at: number; readonly fn: () => void } | undefined {
    const head = this.#events[0];
    if (head === undefined || head.at > end) return undefined;
    this.#events.shift();
    return head;
  }
}

// --- the server model ----------------------------------------------------------------------------

interface Countdown {
  left: number;
  grace: number;
  armed: boolean;
}

interface Hint {
  readonly left: number;
  readonly grace: number;
}

/** A wild battle the model started: on which tile, at what server time, by which input's count. */
interface Fire {
  readonly tile: Tile;
  readonly t: number;
  readonly seq: number;
}

/** A costed step whose countdown waits for its slot (`pending_effect`, kind Encounter). */
interface WaitingStep {
  readonly dueMs: number;
  readonly seq: number;
  readonly cost: number;
  readonly tile: Tile;
}

/** What one tick (or a reset) publishes on the own character row. */
interface PublishedRow {
  readonly tile: Tile;
  readonly facing: WasmDirection;
  readonly action: WasmAction;
  readonly startedAt: number;
  readonly acked: number;
  readonly held: boolean;
  readonly hint: Hint | undefined;
  readonly writtenAt: number;
}

const DISARMED: Countdown = { left: FAR_BUDGET, grace: 0, armed: false };

const rowKey = (r: PublishedRow): string =>
  `${r.tile.x},${r.tile.y},${r.facing},${r.action},${r.startedAt},${r.acked},${r.held},${r.hint?.left}/${r.hint?.grace}`;

/**
 * The accept-time movement reducer and the zone tick for one player character in zone 0. An
 * input is refused while a battle leaves it no allowance, for a stale seq, while a waiting step's
 * countdown is not due, and when its slot would start too early; a refusal leaves the model as
 * it found it. An accepted input is applied and dated by wasm `apply_move_dated`; a step into
 * tall grass costs `GRASS_COST`; a costed step whose slot starts more than `EFFECT_LEAD_MS` after
 * its arrival waits with its whole countdown, and any other input counts down at once.
 */
class ServerModel {
  readonly #wasm: WasmModule;
  readonly #grass: (t: Tile) => boolean;
  readonly #onFire: (f: Fire) => void;
  state: WasmCharacterState = {
    pos: { x: 0, y: 0 },
    facing: 'East',
    action: 'Idle',
    move_started_at: 0,
  };
  /** The latest slot, and the start of the one before it. */
  slot: WasmSlot = { start_ms: 0, dur_ms: 0, kind: 'Jump' };
  prevSlotStart = 0;
  /** Whether the walk holds an accepted move since the last reset (a seeded row has none). */
  moved = false;
  ackedSeq = 0;
  countdown: Countdown = { ...DISARMED };
  waiting: WaitingStep | undefined;
  battle: { allowance: number } | undefined;
  held = false;
  fire: Fire | undefined;
  /** The countdown of the accepted step onto this tile loses its arming. */
  disarmOn: Tile | undefined;
  #lastKey = '';
  #firedInCall: Fire | undefined;

  constructor(wasm: WasmModule, grass: (t: Tile) => boolean, onFire: (f: Fire) => void) {
    this.#wasm = wasm;
    this.#grass = grass;
    this.#onFire = onFire;
  }

  /** Seed the walk on `at` (the seq is kept) and return the row that publishes it. */
  reset(
    at: Tile,
    facing: WasmDirection,
    when: number,
    countdown: Countdown,
    disarmOn?: Tile,
  ): PublishedRow {
    const t = Math.floor(when);
    this.state = { pos: { x: at.x, y: at.y }, facing, action: 'Idle', move_started_at: t };
    this.slot = { start_ms: t, dur_ms: 0, kind: 'Jump' };
    this.prevSlotStart = t;
    this.moved = false;
    this.countdown = { ...countdown };
    this.waiting = undefined;
    this.battle = undefined;
    this.held = false;
    this.fire = undefined;
    this.disarmOn = disarmOn;
    const row = this.row(t);
    this.#lastKey = rowKey(row);
    return row;
  }

  /** One `enqueue_move` call arriving at server time `at`: `OK` or the refusal. */
  accept(seq: number, input: WasmMoveInput, at: number): string {
    const now = Math.floor(at);
    const saved = {
      state: this.state,
      slot: this.slot,
      prevSlotStart: this.prevSlotStart,
      moved: this.moved,
      ackedSeq: this.ackedSeq,
      countdown: { ...this.countdown },
      waiting: this.waiting,
      battle: this.battle === undefined ? undefined : { ...this.battle },
      held: this.held,
      fire: this.fire,
    };
    this.#firedInCall = undefined;
    const verdict = this.#accept(seq, input, now);
    if (verdict !== OK) {
      this.state = saved.state;
      this.slot = saved.slot;
      this.prevSlotStart = saved.prevSlotStart;
      this.moved = saved.moved;
      this.ackedSeq = saved.ackedSeq;
      this.countdown = saved.countdown;
      this.waiting = saved.waiting;
      this.battle = saved.battle;
      this.held = saved.held;
      this.fire = saved.fire;
      this.#firedInCall = undefined;
      return verdict;
    }
    const fired = this.#firedInCall;
    this.#firedInCall = undefined;
    if (fired !== undefined) this.#onFire(fired);
    return OK;
  }

  #accept(seq: number, input: WasmMoveInput, now: number): string {
    let allowance: number | undefined;
    if (this.battle !== undefined) {
      if (this.battle.allowance === 0) return BATTLE_REFUSAL;
      allowance = this.battle.allowance - 1;
    }
    if (seq <= this.ackedSeq) return STALE_SEQ;
    const waiting = this.waiting;
    if (waiting !== undefined) {
      if (now < waiting.dueMs) return EFFECT_PENDING;
      this.waiting = undefined;
      if (this.#countDown(waiting.cost, waiting.tile, waiting.seq, true, now)) {
        const left = this.battle?.allowance ?? 0;
        if (left === 0) return BATTLE_REFUSAL;
        allowance = left - 1;
      }
    }
    let dated: WasmDatedMove;
    try {
      dated = this.#wasm.apply_move_dated(this.state, this.slot, input, now) as WasmDatedMove;
    } catch (err) {
      if (err === TOO_EARLY) return TOO_EARLY;
      throw err;
    }
    const from = this.state.pos;
    const to = dated.state.pos;
    this.ackedSeq = seq;
    this.prevSlotStart = this.moved ? this.slot.start_ms : Math.min(this.slot.start_ms, now);
    this.moved = true;
    this.state = dated.state;
    this.slot = dated.slot;
    if (allowance !== undefined && this.battle !== undefined) this.battle.allowance = allowance;
    else if (input !== 'Jump') this.held = true;
    const stepped = to.x !== from.x || to.y !== from.y;
    const tile = { x: to.x, y: to.y };
    const cost = stepped && this.#grass(tile) ? GRASS_COST : 0;
    if (cost > 0 && dated.slot.start_ms > now + EFFECT_LEAD_MS) {
      this.waiting = { dueMs: dated.slot.start_ms - EFFECT_LEAD_MS, seq, cost, tile };
    } else {
      this.#countDown(cost, tile, seq, stepped, now);
    }
    return OK;
  }

  /** One input's countdown: the cost off the budget, 1 off the grace; a fire starts a battle
   *  whose allowance is what the accepted moves still to start leave of two. */
  #countDown(cost: number, tile: Tile, seq: number, stepped: boolean, now: number): boolean {
    const c = this.countdown;
    c.left = Math.max(0, c.left - cost);
    c.grace = Math.max(0, c.grace - 1);
    const lose = this.disarmOn;
    if (stepped && lose !== undefined && lose.x === tile.x && lose.y === tile.y) c.armed = false;
    const fires = cost > 0 && c.left === 0 && c.grace === 0 && c.armed && this.battle === undefined;
    if (!fires) return false;
    const ahead =
      (this.slot.start_ms > now ? 1 : 0) + (this.moved && this.prevSlotStart > now ? 1 : 0);
    this.battle = { allowance: Math.max(0, BATTLE_ALLOWANCE - ahead) };
    this.held = false;
    this.fire = { tile: { x: tile.x, y: tile.y }, t: now, seq };
    this.#firedInCall = this.fire;
    c.left = FAR_BUDGET;
    c.grace = 0;
    return true;
  }

  /** The published hint: while a step waits, the countdown that step leaves with arming kept. */
  hint(): Hint | undefined {
    const c = this.countdown;
    const w = this.waiting;
    const left = w === undefined ? c.left : Math.max(0, c.left - w.cost);
    const grace = w === undefined ? c.grace : Math.max(0, c.grace - 1);
    return c.armed && left <= REVEAL ? { left, grace } : undefined;
  }

  row(now: number): PublishedRow {
    return {
      tile: { x: this.state.pos.x, y: this.state.pos.y },
      facing: this.state.facing,
      action: now < this.slot.start_ms + this.slot.dur_ms ? this.state.action : 'Idle',
      startedAt: this.slot.start_ms,
      acked: this.ackedSeq,
      held: this.held,
      hint: this.hint(),
      writtenAt: now,
    };
  }

  /** The zone tick at `at`: a waiting step that is due counts down, then the row is published
   *  when anything on it changed. */
  tick(at: number): PublishedRow | undefined {
    const now = Math.floor(at);
    this.#firedInCall = undefined;
    const w = this.waiting;
    if (w !== undefined && now >= w.dueMs) {
      this.waiting = undefined;
      this.#countDown(w.cost, w.tile, w.seq, true, now);
    }
    const fired = this.#firedInCall;
    this.#firedInCall = undefined;
    if (fired !== undefined) this.#onFire(fired);
    const row = this.row(now);
    const key = rowKey(row);
    if (key === this.#lastKey) return undefined;
    this.#lastKey = key;
    return row;
  }

  release(): void {
    this.held = false;
  }
}

// --- the client side -----------------------------------------------------------------------------

function toStore(r: PublishedRow): StoreCharacter {
  return {
    entityId: OWN,
    zoneId: 0,
    tileX: r.tile.x,
    tileY: r.tile.y,
    facing: r.facing,
    action: r.action,
    moveStartedAtMs: BigInt(r.startedAt),
    moveQueue: [],
    ackedSeq: BigInt(r.acked),
    writtenAtMs: BigInt(r.writtenAt),
    held: r.held,
    ...(r.hint === undefined ? {} : { encounterHint: { left: r.hint.left, grace: r.hint.grace } }),
  };
}

const BATTLER: StoreBattleMonster = {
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

function wildBattle(battleId: bigint): StoreBattle {
  return {
    battleId,
    playerIdentity: ME,
    opponentIdentity: '',
    outcome: 'Ongoing',
    turnNumber: 1,
    sideA: { active: 0, team: [BATTLER] },
    sideB: { active: 0, team: [BATTLER] },
    partyMonsterIds: [7n],
    opponentMonsterIds: [],
    createdAtMs: 0n,
    weather: null,
  };
}

interface SendRec {
  readonly t: number;
  readonly seq: number;
  readonly input: WasmMoveInput;
  /** The inputs past the newest own row the client had received, this one included. */
  readonly unacked: number;
  verdict: string | undefined;
  repliedAt: number | undefined;
}

interface FrameRec {
  readonly t: number;
  /** The own avatar as drawn. */
  readonly x: number;
  readonly y: number;
  /** The predicted tile. */
  readonly tile: Tile | undefined;
}

interface RowRec {
  readonly acked: number;
  readonly hint: Hint | undefined;
}

/** The zone 0 facts every walk below relies on, read from the module's map. */
function expectWorldFacts(m: Loaded): void {
  const map: RawTileMap = m.mv.rawMap;
  const open = (x: number, y: number): boolean => map.walkable[y * map.width + x] === true;
  const grass = (x: number, y: number): boolean => map.grass[y * map.width + x] === true;
  const xs = (a: number, b: number): number[] => Array.from({ length: b - a + 1 }, (_, i) => a + i);
  expect(
    xs(11, 17).filter((x) => !open(x, 9) || grass(x, 9)),
    'fixture: (11..17, 9) is walkable and grass-free',
  ).toEqual([]);
  expect(
    xs(18, 23).filter((x) => !open(x, 9) || !grass(x, 9)),
    'fixture: (18..23, 9) is walkable tall grass',
  ).toEqual([]);
  expect(
    xs(24, 25).filter((x) => !open(x, 9) || grass(x, 9)),
    'fixture: (24..25, 9) is walkable and grass-free',
  ).toEqual([]);
  expect(
    xs(1, 17).filter((x) => !open(x, 10) || grass(x, 10)),
    'fixture: (1..17, 10) is walkable and grass-free',
  ).toEqual([]);
  expect(
    (map.warps ?? []).map((w) => [w.from.x, w.from.y]),
    'fixture: the one warp of zone 0 is on (1,5), off every walk',
  ).toEqual([[1, 5]]);
  expect(m.config.STEP_MS, 'fixture: a step lasts 200 ms').toBe(200);
}

/** One module registry joined over a link of `d` ms each way, drawing a frame every `period`. */
class Sim {
  readonly m: Loaded;
  readonly d: number;
  readonly period: number;
  readonly q = new EventQueue();
  readonly server: ServerModel;
  readonly sends: SendRec[] = [];
  readonly rows: RowRec[] = [];
  frames: FrameRec[] = [];
  recording = false;
  /** The ack of the newest own row the client received. */
  rowAcked = 0;
  /** Whether the movement gate read closed right after each battle reached the client. */
  readonly gateAfterBattle: boolean[] = [];
  #battleId = 0n;
  #battleUp: bigint | undefined;
  #frameGen = 0;
  #tickGen = 0;
  #needFlush = false;

  static async open(d: number, period: number, from: Tile): Promise<Sim> {
    clock.t = T0;
    const m = await fresh();
    m.wasm.set_active_zone(0);
    expectWorldFacts(m);
    return new Sim(m, d, period, from);
  }

  private constructor(m: Loaded, d: number, period: number, from: Tile) {
    this.m = m;
    this.d = d;
    this.period = period;
    const map = m.wasm.zone_map(0) as RawTileMap;
    this.server = new ServerModel(
      m.wasm,
      (t) => map.grass[t.y * map.width + t.x] === true,
      () => this.q.push(clock.t + this.d, () => this.#deliverBattle()),
    );
    const reducers = {
      enqueueMove: (args: { readonly input: SdkMoveInput; readonly seq: bigint }): Promise<void> =>
        new Promise<void>((resolve, reject) => {
          const seq = Number(args.seq);
          const rec: SendRec = {
            t: clock.t,
            seq,
            input: toWasm(args.input),
            unacked: this.#unackedWith(seq),
            verdict: undefined,
            repliedAt: undefined,
          };
          this.sends.push(rec);
          this.q.push(clock.t + this.d, () => {
            const verdict = this.server.accept(rec.seq, rec.input, clock.t);
            rec.verdict = verdict;
            this.q.push(clock.t + this.d, () => {
              rec.repliedAt = clock.t;
              this.#needFlush = true;
              if (verdict === OK) resolve();
              else reject(new Error(verdict));
            });
          });
        }),
      // The release a let-go key sends ends the server's hold when it arrives.
      releaseMove: (_args: Record<string, never>): Promise<void> => {
        this.q.push(clock.t + this.d, () => this.server.release());
        return Promise.resolve();
      },
    };
    const conn = {
      linkFrozen: (): boolean => false,
      sessionState: (): string => 'hidden',
      live: () => ({ reducers }),
    };
    m.session.adoptIdentity(ME);
    m.session.adoptConnection(conn as unknown as ConnLink);
    m.session.store.upsertPlayer(PLAYER);
    const row = this.server.reset(from, 'East', clock.t, DISARMED);
    m.session.store.upsertCharacter(toStore(row), clock.t);
    m.mv.reconcileFromStore();
    expect(m.mv.predictor.predicted?.pos, 'fixture: the join seeds the prediction').toEqual(from);
  }

  /** Earlier sends past the newest own row and not refused by a reply received, plus one. */
  #unackedWith(seq: number): number {
    let n = 1;
    for (let i = this.sends.length - 1; i >= 0; i -= 1) {
      const s = this.sends[i]!;
      if (s.seq <= this.rowAcked) break;
      if (s.seq < seq && !(s.verdict !== OK && s.repliedAt !== undefined)) n += 1;
    }
    return n;
  }

  #publish(row: PublishedRow): void {
    this.q.push(clock.t + this.d, () => {
      this.m.session.store.upsertCharacter(toStore(row), clock.t);
      this.rowAcked = row.acked;
      this.rows.push({ acked: row.acked, hint: row.hint });
      this.m.mv.reconcileFromStore();
    });
  }

  #deliverBattle(): void {
    this.#battleId += 1n;
    this.#battleUp = this.#battleId;
    this.m.session.store.upsertBattle(wildBattle(this.#battleId));
    this.m.battleFrame.refreshBattle();
    this.m.frames.reconcileStack();
    this.gateAfterBattle.push(!this.m.frames.movementGate());
  }

  #endBattle(): void {
    const id = this.#battleUp;
    if (id === undefined) return;
    this.#battleUp = undefined;
    this.m.session.store.removeBattle(id);
    this.m.battleFrame.refreshBattle();
    this.m.frames.reconcileStack();
    this.server.battle = undefined;
  }

  #startFrames(at: number): void {
    this.#frameGen += 1;
    const gen = this.#frameGen;
    const frame = (): void => {
      if (gen !== this.#frameGen) return;
      this.m.mv.stepWorldFrame(clock.t);
      if (this.recording) {
        const own = this.m.mv.lastRendered.find((e) => e.entityId === OWN);
        const p = this.m.mv.predictor.predicted?.pos;
        this.frames.push({
          t: clock.t,
          x: own?.x ?? Number.NaN,
          y: own?.y ?? Number.NaN,
          tile: p === undefined ? undefined : { x: p.x, y: p.y },
        });
      }
      this.q.push(clock.t + this.period, frame);
    };
    this.q.push(at, frame);
  }

  #startTicks(at: number): void {
    this.#tickGen += 1;
    const gen = this.#tickGen;
    const tick = (): void => {
      if (gen !== this.#tickGen) return;
      const row = this.server.tick(clock.t);
      if (row !== undefined) this.#publish(row);
      this.q.push(clock.t + TICK_MS, tick);
    };
    this.q.push(at, tick);
  }

  /** Run the events up to `end`, or until `stop` holds after one of them. */
  async run(end: number, stop?: () => boolean): Promise<void> {
    for (;;) {
      const ev = this.q.next(end);
      if (ev === undefined) break;
      clock.t = ev.at;
      ev.fn();
      if (this.#needFlush) {
        this.#needFlush = false;
        await flush();
      }
      if (stop?.() === true) return;
    }
    clock.t = Math.max(clock.t, end);
  }

  /** A key press and release, exactly as shell/input.ts applies them. */
  press(dir: WasmDirection): void {
    const held = this.m.inputState.held;
    if (!held.isHeld(dir)) this.m.mv.sendIntent({ Face: dir });
    held.press(dir, clock.t);
  }

  release(dir: WasmDirection): void {
    this.m.inputState.held.release(dir);
  }

  /**
   * Between walks: every key let go, the battle ended, the character put on `at` facing `facing`
   * with `countdown` and that row published; the ticks and the frames restart on phases drawn
   * from `rng`. Runs to the press (after the row and its slide), which it returns.
   */
  async prepare(
    at: Tile,
    facing: WasmDirection,
    countdown: Countdown,
    rng: () => number,
    disarmOn?: Tile,
  ): Promise<number> {
    for (const dir of DIRS) this.release(dir);
    this.#endBattle();
    const r = clock.t;
    this.#publish(this.server.reset(at, facing, r, countdown, disarmOn));
    this.#startTicks(r + Math.floor(rng() * TICK_MS));
    this.#startFrames(r + rng() * this.period);
    const press = r + this.d + 600 + rng() * TICK_MS;
    await this.run(press);
    return press;
  }

  beginRecording(): void {
    this.frames = [];
    this.recording = true;
  }

  endRecording(): FrameRec[] {
    this.recording = false;
    return this.frames;
  }

  stepsSince(first: number): SendRec[] {
    return this.sends.slice(first).filter((s) => isStep(s.input));
  }
}

const refusedOf = (sends: readonly SendRec[]): string[] =>
  sends
    .filter((s) => s.verdict !== OK)
    .map((s) => `seq ${s.seq} ${inputName(s.input)}: ${s.verdict ?? 'unanswered'}`);

/** The first drop of the drawn x between consecutive frames, if any. */
function firstSlideBack(frames: readonly FrameRec[], press: number): string | undefined {
  for (let i = 1; i < frames.length; i += 1) {
    const a = frames[i - 1]!;
    const b = frames[i]!;
    if (b.x < a.x - EPS) {
      return `x ${a.x.toFixed(3)} -> ${b.x.toFixed(3)} at +${(b.t - press).toFixed(1)} ms`;
    }
  }
  return undefined;
}

const drawnOf = (f: FrameRec | undefined): Tile | undefined =>
  f === undefined ? undefined : { x: f.x, y: f.y };

/** The largest unacknowledged count any moving input of `sends` left with. */
const mostUnackedAtMovingSend = (sends: readonly SendRec[], facing: WasmDirection): number =>
  Math.max(0, ...sends.filter((s) => isMovingFor(facing)(s.input)).map((s) => s.unacked));

// --- the walks -----------------------------------------------------------------------------------

interface EncounterOutcome {
  readonly fired: boolean;
  readonly slideBack: string | undefined;
  readonly faults: readonly string[];
}

/**
 * East held from (11,9) into the grass of row 9 with an armed countdown of k grass steps (k drawn
 * from `seed`): the server starts a battle on the k-th grass step. The key is held from the press
 * until 1,500 ms after the battle starts.
 */
async function encounterWalk(sim: Sim, seed: number): Promise<EncounterOutcome> {
  const rng = mulberry32(seed);
  const k = 1 + Math.floor(rng() * 6);
  const fireTile: Tile = { x: FIRST_GRASS_X - 1 + k, y: 9 };
  const countdown = { left: k * GRASS_COST, grace: 0, armed: true };
  const press = await sim.prepare(GRASS_WALK_FROM, 'East', countdown, rng);
  const tag = `[seed ${seed}, battle owed on (${fireTile.x},${fireTile.y})]`;
  const firstSend = sim.sends.length;
  const battlesBefore = sim.gateAfterBattle.length;
  sim.beginRecording();
  sim.press('East');
  await sim.run(press + 8_000, () => sim.server.fire !== undefined);
  const fire = sim.server.fire;
  await sim.run((fire === undefined ? clock.t : fire.t) + 1_500);
  sim.release('East');
  const frames = sim.endRecording();
  const sends = sim.sends.slice(firstSend);
  const faults: string[] = [];
  if (fire === undefined) faults.push(`${tag} the server started no battle`);
  else if (!sameTile(fire.tile, fireTile)) {
    faults.push(`${tag} the battle started on ${showTile(fire.tile)}`);
  }
  if (sim.gateAfterBattle.slice(battlesBefore).some((closed) => !closed)) {
    faults.push(`${tag} fixture: a battle left the movement gate open`);
  }
  if (frames.length === 0 || frames.some((f) => !Number.isFinite(f.x) || !Number.isFinite(f.y))) {
    faults.push(`${tag} fixture: a frame drew no own avatar`);
  }
  const furthest = Math.max(...frames.map((f) => f.x));
  if (furthest > fireTile.x + EPS) faults.push(`${tag} drawn x reached ${furthest.toFixed(3)}`);
  const last = drawnOf(frames.at(-1));
  if (!sameTile(last, fireTile)) faults.push(`${tag} last drawn at ${showTile(last)}`);
  if (!sameTile(sim.server.state.pos, fireTile)) {
    faults.push(`${tag} the server has the character on ${showTile(sim.server.state.pos)}`);
  }
  if (fire !== undefined) {
    const past = sends.filter((s) => s.seq > fire.seq && isMovingFor('East')(s.input));
    if (past.length > 0) {
      faults.push(
        `${tag} moving inputs past the stop step (seq ${fire.seq}): ${past.map((s) => `seq ${s.seq} ${inputName(s.input)}`).join(', ')}`,
      );
    }
  }
  const refused = refusedOf(sends);
  if (refused.length > 0) faults.push(`${tag} refused: ${refused.join('; ')}`);
  const slide = firstSlideBack(frames, press);
  return {
    fired: fire !== undefined,
    slideBack: slide === undefined ? undefined : `${tag} ${slide}`,
    faults,
  };
}

interface ArmingLostOutcome {
  readonly stall: number;
  readonly faults: readonly string[];
}

/**
 * The same walk with the countdown's arming lost on the accepted step before the predicted stop
 * tile: the stop step starts no battle and the rows from that step on carry no hint. East is let
 * go once the step after the stop tile has been sent.
 */
async function armingLostWalk(sim: Sim, seed: number): Promise<ArmingLostOutcome> {
  const rng = mulberry32(seed);
  const k = 1 + Math.floor(rng() * 6);
  const stopTile: Tile = { x: FIRST_GRASS_X - 1 + k, y: 9 };
  const countdown = { left: k * GRASS_COST, grace: 0, armed: true };
  const loseOn = { x: stopTile.x - 1, y: 9 };
  const press = await sim.prepare(GRASS_WALK_FROM, 'East', countdown, rng, loseOn);
  const tag = `[seed ${seed}, stop predicted on (${stopTile.x},${stopTile.y})]`;
  const firstSend = sim.sends.length;
  const firstRow = sim.rows.length;
  // The press's Face walks to (12,9); then the (5 + k)-th Step lands on the stop tile, the next
  // one beyond it.
  const stopIndex = stopTile.x - GRASS_WALK_FROM.x - 2;
  sim.beginRecording();
  sim.press('East');
  await sim.run(press + 8_000, () => sim.stepsSince(firstSend).length >= stopIndex + 2);
  sim.release('East');
  await sim.run(clock.t + 2 * sim.d + 800);
  const frames = sim.endRecording();
  const sends = sim.sends.slice(firstSend);
  const steps = sim.stepsSince(firstSend);
  const faults: string[] = [];
  const stopStep = steps[stopIndex];
  const nextStep = steps[stopIndex + 1];
  if (stopStep === undefined || nextStep === undefined) {
    faults.push(`${tag} only ${steps.length} steps were sent`);
    return { stall: Number.POSITIVE_INFINITY, faults };
  }
  if (sim.server.fire !== undefined) faults.push(`${tag} fixture: the server started a battle`);
  const stopRow = sim.rows.slice(firstRow).find((r) => r.acked >= stopStep.seq);
  if (stopRow?.hint !== undefined) faults.push(`${tag} fixture: the stop step's row has a hint`);
  const reached = frames.findIndex((f) => sameTile(f.tile, stopTile));
  const beyond = { x: stopTile.x + 1, y: 9 };
  const walkedOn = frames.findIndex((f, i) => i > reached && sameTile(f.tile, beyond));
  if (reached < 0) faults.push(`${tag} the avatar never stood on the stop tile`);
  else if (walkedOn < 0) faults.push(`${tag} the walk did not go on past the stop tile`);
  const slide = firstSlideBack(frames, press);
  if (slide !== undefined) faults.push(`${tag} slide-back: ${slide}`);
  const refused = refusedOf(sends);
  if (refused.length > 0) faults.push(`${tag} refused: ${refused.join('; ')}`);
  const predicted = sim.m.mv.predictor.predicted?.pos;
  if (!sameTile(predicted, beyond) || !sameTile(sim.server.state.pos, beyond)) {
    faults.push(
      `${tag} ends predicted on ${showTile(predicted)}, server on ${showTile(sim.server.state.pos)}`,
    );
  }
  return { stall: nextStep.t - stopStep.t, faults };
}

/** East held from (1,10) along the floor of row 10, with no countdown published: the press's
 *  Face and `FLOOR_WALK_STEPS` Steps, ending on (17,10). */
async function floorWalk(sim: Sim, seed: number): Promise<{ speed: number; faults: string[] }> {
  const rng = mulberry32(seed);
  const press = await sim.prepare(FLOOR_WALK_FROM, 'East', DISARMED, rng);
  const tag = `[seed ${seed}]`;
  const firstSend = sim.sends.length;
  sim.press('East');
  await sim.run(press + 8_000, () => sim.stepsSince(firstSend).length >= FLOOR_WALK_STEPS);
  sim.release('East');
  await sim.run(clock.t + 2 * sim.d + 800);
  const steps = sim.stepsSince(firstSend);
  const faults: string[] = [];
  const third = steps[2];
  const fifteenth = steps[14];
  if (steps.length < FLOOR_WALK_STEPS || third === undefined || fifteenth === undefined) {
    faults.push(`${tag} only ${steps.length} steps were sent`);
    return { speed: Number.NaN, faults };
  }
  const refused = refusedOf(sim.sends.slice(firstSend));
  if (refused.length > 0) faults.push(`${tag} refused: ${refused.join('; ')}`);
  const end = { x: FLOOR_WALK_FROM.x + 1 + FLOOR_WALK_STEPS, y: FLOOR_WALK_FROM.y };
  if (!sameTile(sim.server.state.pos, end)) {
    faults.push(`${tag} the server has the character on ${showTile(sim.server.state.pos)}`);
  }
  return { speed: 12 / ((fifteenth.t - third.t) / 1000), faults };
}

/** Frames of `frames` drawn a whole tile or more from the frame before. */
function teleportsOf(frames: readonly FrameRec[], press: number): string[] {
  const out: string[] = [];
  for (let i = 1; i < frames.length; i += 1) {
    const a = frames[i - 1]!;
    const b = frames[i]!;
    if (cheb(a, b) >= 1 - EPS) {
      out.push(`+${(b.t - press).toFixed(1)} ms: ${showTile(a)} -> ${showTile(b)}`);
    }
  }
  return out;
}

/** 450 presses from rest on a local link, each walking East four tiles: the press's Face and
 *  three held Steps. */
async function teleportPresses(hz: Hz): Promise<{ presses: number; withTeleport: string[] }> {
  const sim = await Sim.open(0, periodOf(hz), FLOOR_WALK_FROM);
  const withTeleport: string[] = [];
  const faults: string[] = [];
  let presses = 0;
  for (let i = 0; i < TELEPORT_PRESSES; i += 1) {
    const seed = 7_000_000 + hz * 1_000 + i;
    const press = await sim.prepare(FLOOR_WALK_FROM, 'East', DISARMED, mulberry32(seed));
    const firstSend = sim.sends.length;
    sim.beginRecording();
    sim.press('East');
    presses += 1;
    await sim.run(press + 4_000, () => sim.stepsSince(firstSend).length >= 3);
    sim.release('East');
    await sim.run(clock.t + 800);
    const frames = sim.endRecording();
    const jumps = teleportsOf(frames, press);
    if (jumps.length > 0) withTeleport.push(`[seed ${seed}] ${jumps.join('; ')}`);
    const end = { x: FLOOR_WALK_FROM.x + 4, y: FLOOR_WALK_FROM.y };
    if (!sameTile(sim.server.state.pos, end)) {
      faults.push(
        `[seed ${seed}] the server has the character on ${showTile(sim.server.state.pos)}`,
      );
    }
    const refused = refusedOf(sim.sends.slice(firstSend));
    if (refused.length > 0) faults.push(`[seed ${seed}] refused: ${refused.join('; ')}`);
  }
  expect(faults.slice(0, 3), `fixture: ${faults.length} presses did not walk four tiles`).toEqual(
    [],
  );
  return { presses, withTeleport };
}

describe('shell/movement walking into wild encounters over a delayed link', () => {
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

  const encounterCells = [0, 100, 150].flatMap((d) => [
    { d, hz: 60 as Hz },
    { d, hz: 30 as Hz },
  ]);

  it.each(encounterCells)(
    'WHEN a held walk at 0, 100 and 150 ms each way (60 and 30 Hz) reaches a tile where the server starts a wild battle, THE SYSTEM SHALL show the own avatar stopping on that tile with no backward move (0 slide-backs over 200 encounters per link): $d ms each way at $hz Hz [wr261204-m.1]',
    async ({ d, hz }) => {
      const sim = await Sim.open(d, periodOf(hz), GRASS_WALK_FROM);
      const cell = `${d} ms each way, ${hz} Hz`;
      let fired = 0;
      const slideBacks: string[] = [];
      const faults: string[] = [];
      for (let i = 0; i < ENCOUNTERS; i += 1) {
        const outcome = await encounterWalk(sim, d * 100_000 + hz * 1_000 + i + 1);
        if (outcome.fired) fired += 1;
        if (outcome.slideBack !== undefined) slideBacks.push(outcome.slideBack);
        faults.push(...outcome.faults);
      }
      expect(
        slideBacks.length,
        `encounters with a slide-back at ${cell}; first: ${slideBacks[0] ?? 'none'}`,
      ).toBe(0);
      expect(faults.slice(0, 3), `${faults.length} faults over 200 encounters at ${cell}`).toEqual(
        [],
      );
      expect(fired, `encounters in which the server started a battle at ${cell}`).toBe(200);
    },
    TIMEOUT,
  );

  it.each([0, 100, 150])(
    'WHEN the server does not start a battle at a predicted stop (arming lost), THE SYSTEM SHALL resume the held walk on the next row, stalling at most one round trip plus one tick: %i ms each way at 60 Hz [wr261204-m.2]',
    async (d) => {
      const sim = await Sim.open(d, HZ60, GRASS_WALK_FROM);
      let worstStall = 0;
      let worstSeed = 0;
      const faults: string[] = [];
      for (let i = 0; i < ARMING_LOST_WALKS; i += 1) {
        const seed = 5_000_000 + d * 1_000 + i + 1;
        const outcome = await armingLostWalk(sim, seed);
        faults.push(...outcome.faults);
        if (outcome.stall > worstStall) {
          worstStall = outcome.stall;
          worstSeed = seed;
        }
      }
      expect(faults.slice(0, 3), `${faults.length} faults over 50 walks at ${d} ms`).toEqual([]);
      expect(
        worstStall,
        `the longest wait from the stop step's send to the next step's at ${d} ms (seed ${worstSeed})`,
      ).toBeLessThanOrEqual(2 * d + 200 + HZ60);
    },
    TIMEOUT,
  );

  const speedCells = [75, 100, 150].flatMap((d) => [
    { d, hz: 60 as Hz },
    { d, hz: 30 as Hz },
  ]);

  it.each(speedCells)(
    'WHEN no stop is predicted, THE SYSTEM SHALL keep every own-avatar number recorded: a held walk covers 5.00 tiles a second at $d ms each way, $hz Hz [wr261204-m.3]',
    async ({ d, hz }) => {
      const sim = await Sim.open(d, periodOf(hz), FLOOR_WALK_FROM);
      const speeds: { readonly seed: number; readonly speed: number }[] = [];
      const faults: string[] = [];
      for (let i = 0; i < SPEED_WALKS; i += 1) {
        const seed = 6_000_000 + d * 1_000 + hz * 10 + i + 1;
        const walk = await floorWalk(sim, seed);
        speeds.push({ seed, speed: walk.speed });
        faults.push(...walk.faults);
      }
      const most = mostUnackedAtMovingSend(sim.sends, 'East');
      console.info(
        `[encounter sim] ${d} ms each way, ${hz} Hz: at most ${most} inputs past the newest own row at a moving send`,
      );
      expect(faults.slice(0, 3), `${faults.length} faults at ${d} ms, ${hz} Hz`).toEqual([]);
      for (const { seed, speed } of speeds) {
        expect(speed, `tiles a second, 3rd to 15th step, seed ${seed}`).toBeCloseTo(5, 2);
      }
      expect(
        most,
        `inputs past the newest own row at a moving send, ${d} ms each way, ${hz} Hz`,
      ).toBeLessThanOrEqual(3);
    },
    TIMEOUT,
  );

  it(
    'WHEN no stop is predicted, THE SYSTEM SHALL keep every own-avatar number recorded: 0 of 450 presses from rest on a local link draw a teleport at 60 Hz [wr261204-m.3]',
    async () => {
      const { presses, withTeleport } = await teleportPresses(60);
      expect(presses, 'presses from rest').toBe(450);
      expect(withTeleport.length, `presses with a teleport: ${withTeleport[0] ?? 'none'}`).toBe(0);
    },
    TIMEOUT,
  );

  it(
    'WHEN no stop is predicted, THE SYSTEM SHALL keep every own-avatar number recorded: at most 3 of 450 presses from rest on a local link draw a teleport at 30 Hz [wr261204-m.3]',
    async () => {
      const { presses, withTeleport } = await teleportPresses(30);
      expect(presses, 'presses from rest').toBe(450);
      expect(
        withTeleport.length,
        `presses with a teleport: ${withTeleport.slice(0, 4).join(' | ') || 'none'}`,
      ).toBeLessThanOrEqual(3);
    },
    TIMEOUT,
  );

  it(
    'WHEN no stop is predicted, THE SYSTEM SHALL keep every own-avatar number recorded: a turn pressed mid-walk at 150 ms each way is accepted and the walk ends where the server has it [wr261204-m.3]',
    async () => {
      const d = 150;
      const sim = await Sim.open(d, HZ60, FLOOR_WALK_FROM);
      const map = sim.m.wasm.zone_map(0) as RawTileMap;
      const open = (x: number, y: number): boolean =>
        map.walkable[y * map.width + x] === true &&
        map.grass[y * map.width + x] !== true &&
        !(map.warps ?? []).some((w) => w.from.x === x && w.from.y === y);
      // Columns from which the walk may turn South for two tiles, also from up to three tiles on.
      const columns = Array.from({ length: 11 }, (_, i) => i + 3).filter((x) =>
        [0, 1, 2, 3].every((dx) => open(x + dx, 11) && open(x + dx, 12)),
      );
      expect(columns.length, 'fixture: row 10 has columns to turn South from').toBeGreaterThan(0);
      const faults: string[] = [];
      let turns = 0;
      for (let i = 0; i < TURN_WALKS; i += 1) {
        const seed = 8_000_000 + i + 1;
        const rng = mulberry32(seed);
        const column = columns[Math.floor(rng() * columns.length)]!;
        const press = await sim.prepare(FLOOR_WALK_FROM, 'East', DISARMED, rng);
        const tag = `[seed ${seed}, South from x ${column}]`;
        const firstSend = sim.sends.length;
        sim.beginRecording();
        sim.press('East');
        await sim.run(press + 8_000, () => (sim.m.mv.predictor.predicted?.pos.x ?? 0) >= column);
        await sim.run(clock.t + rng() * 150);
        sim.press('South');
        await sim.run(clock.t + 320);
        sim.release('South');
        sim.release('East');
        await sim.run(clock.t + 2 * d + 800);
        const frames = sim.endRecording();
        const sends = sim.sends.slice(firstSend);
        if (
          sends.some((s) => s.input !== 'Jump' && 'Face' in s.input && s.input.Face === 'South')
        ) {
          turns += 1;
        }
        const refused = refusedOf(sends);
        if (refused.length > 0) faults.push(`${tag} refused: ${refused.join('; ')}`);
        const at = sim.server.state.pos;
        const predicted = sim.m.mv.predictor.predicted?.pos;
        const last = drawnOf(frames.at(-1));
        if (!sameTile(predicted, at) || !sameTile(last, at)) {
          faults.push(
            `${tag} server on ${showTile(at)}, predicted ${showTile(predicted)}, drawn ${showTile(last)}`,
          );
        }
      }
      const most = mostUnackedAtMovingSend(sim.sends, 'East');
      console.info(
        `[encounter sim] ${d} ms each way, turns: at most ${most} inputs past the newest own row at a moving send`,
      );
      expect(turns, 'fixture: every walk sent its South press').toBe(TURN_WALKS);
      expect(faults.slice(0, 3), `${faults.length} of 100 walks went wrong`).toEqual([]);
      expect(most, 'inputs past the newest own row at a moving East send').toBeLessThanOrEqual(3);
    },
    TIMEOUT,
  );
});
