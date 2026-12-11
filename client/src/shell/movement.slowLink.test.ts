// @vitest-environment happy-dom
// shell/movement over a link with a delay each way: a held direction, driven through the real
// module on one virtual clock. An event queue orders the frame loop, the key presses, the replies
// to each `enqueueMove` call, the rows the server publishes and the server's 200 ms ticks. The
// server is a model of the movement reducers: enqueue_move's battle refusal, seq guard and queue
// cap of 2, and movement_tick's drain, publish and warp arms over the wasm `apply_move` rule.
// Every check reads what the module drew (`lastRendered`) and what it put on the wire.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  SdkMoveInput,
  WasmAction,
  WasmCharacterState,
  WasmDirection,
  WasmMoveInput,
} from '../convert/convert';
import type { StoreCharacter, StorePlayer } from '../net/store';
import { HOLD_COMMIT_MS } from '../prediction/heldKeys';
import type { RawTileMap, RawWarpDef } from '../render/map';
import type { FrameOpen } from './frames';

type SessionModule = typeof import('./session');
type ConnLink = Parameters<SessionModule['adoptConnection']>[0];

interface Loaded {
  readonly mv: typeof import('./movement');
  readonly session: SessionModule;
  readonly inputState: typeof import('./inputState');
  readonly frames: typeof import('./frames');
  readonly config: typeof import('./config');
  readonly wasm: typeof import('../../../client-wasm/pkg/client_wasm.js');
}

/** The registry of the running simulation, so the cleanup resets the wasm active zone. */
let loaded: Loaded | undefined;

async function fresh(): Promise<Loaded> {
  vi.resetModules();
  // Every simulation here drives the ack-paced sender.
  vi.stubEnv('VITE_MR_MOVE_SENDER', 'ack');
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
  feedback.installHintHost({
    menuOnTop: () => frames.menuPlace() === 'top',
    repaintMenu: () => {},
  });
  loaded = { mv, session, inputState, frames, config, wasm };
  expect(mv.rawMap.zone_id, 'fixture: a fresh module draws zone 0').toBe(0);
  return loaded;
}

/** The clock reading every simulation starts at (the frame window is seeded from it at import). */
const T0 = 10_000;
const clock = { t: T0 };

const ME = 'a1'.repeat(32);
const OWN = 1n;
const REMOTE = 2n;

const PLAYER: StorePlayer = {
  identity: ME,
  entityId: OWN,
  name: 'me',
  online: true,
  discriminator: 1,
  leadLevel: 0,
};

/** Another character, far from every walk, whose unchanged row arrives in unrelated batches. */
const REMOTE_ROW: StoreCharacter = {
  entityId: REMOTE,
  zoneId: 0,
  tileX: 25,
  tileY: 1,
  facing: 'West',
  action: 'Idle',
  moveStartedAtMs: 0n,
  moveQueue: [],
  ackedSeq: 0n,
  writtenAtMs: 0n,
  held: false,
};

const OK = 'ok';
const BATTLE = 'cannot move during an ongoing battle';
/** "A local link": 3 ms each way. */
const LOCAL = 3;
const TIMEOUT = 60_000;
const EPS = 1e-6;

/** The server tick phase, across a whole 200 ms tick in 10 ms steps. */
const PHASES: readonly number[] = Array.from({ length: 20 }, (_, i) => i * 10);
/** The coarser tick phase sweep, in 40 ms steps. */
const COARSE_PHASES: readonly number[] = [0, 40, 80, 120, 160];
/** When the mid-walk North press lands after the walk's first step is acknowledged. */
const PRESS_OFFSETS: readonly number[] = PHASES;

type Start = 'facing' | 'turn';
type Hz = 60 | 30;
const STARTS: readonly Start[] = ['facing', 'turn'];
const HZS: readonly Hz[] = [60, 30];

type Tile = { readonly x: number; readonly y: number };

const PERP: Readonly<Record<WasmDirection, WasmDirection>> = {
  East: 'North',
  West: 'North',
  North: 'West',
  South: 'West',
};
const OPPOSITE: Readonly<Record<WasmDirection, WasmDirection>> = {
  North: 'South',
  South: 'North',
  East: 'West',
  West: 'East',
};

interface Scenario {
  readonly hz: Hz;
  readonly up: number;
  readonly down: number;
  /** Each message's delay gains a seeded value in [0, jitter]. */
  readonly jitter: number;
  readonly seed: number;
  readonly tickPhase: number;
  readonly start: Start;
  readonly dir: WasmDirection;
  readonly from: Tile;
  readonly holdMs: number;
  /** A remote row upserted and reconciled every 40 ms. */
  readonly otherRows: boolean;
  /** One frame arrives 120 ms after the one before it, 1000 ms into the hold. */
  readonly stall: boolean;
  /** The reply to the hold's first Step is delivered 400 ms late; rows stay on time. */
  readonly lateFirstStepReply: boolean;
  /** The link's delays change this long after the press. */
  readonly change: {
    readonly afterPressMs: number;
    readonly up: number;
    readonly down: number;
  } | null;
}

function scenario(over: Partial<Scenario>): Scenario {
  return {
    hz: 60,
    up: 100,
    down: 100,
    jitter: 0,
    seed: 1,
    tickPhase: 0,
    start: 'facing',
    dir: 'East',
    from: { x: 1, y: 10 },
    holdMs: 2600,
    otherRows: false,
    stall: false,
    lateFirstStepReply: false,
    change: null,
    ...over,
  };
}

interface FrameRec {
  readonly t: number;
  readonly x: number;
  readonly y: number;
}

interface SendRec {
  readonly t: number;
  readonly ord: number;
  readonly seq: number;
  readonly input: WasmMoveInput;
  readonly arrive: number;
  verdict: string | undefined;
  reply: number | undefined;
  replyOrd: number | undefined;
}

interface TickRec {
  readonly t: number;
  readonly moved: boolean;
  readonly x: number;
  readonly y: number;
  readonly zone: number;
}

interface RowRec {
  readonly t: number;
  readonly ord: number;
  readonly acked: number;
  readonly x: number;
  readonly y: number;
  readonly zone: number;
}

/** The server's private queue length right after it accepted a call. */
interface PushRec {
  readonly t: number;
  readonly seq: number;
  readonly len: number;
}

interface ServerRow {
  readonly zoneId: number;
  readonly x: number;
  readonly y: number;
  readonly facing: WasmDirection;
  readonly action: WasmAction;
  readonly startedAt: number;
  readonly queue: readonly WasmMoveInput[];
  readonly acked: number;
}

interface Run {
  readonly label: string;
  readonly press: number;
  readonly release: number;
  readonly from: Tile;
  readonly frames: FrameRec[];
  readonly sends: SendRec[];
  readonly ticks: TickRec[];
  readonly rows: RowRec[];
  readonly pushes: PushRec[];
  readonly marks: Map<string, number>;
  final: ServerRow;
  queueAtEnd: number;
  warp: { readonly seq: number; readonly t: number } | undefined;
  owedAtEnd: number;
  predictedAtEnd: Tile | undefined;
}

interface SimEvent {
  readonly at: number;
  readonly fn: () => void;
}

/** Events ordered by (time, insertion order). */
class EventQueue {
  readonly #events: SimEvent[] = [];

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

  next(end: number): SimEvent | undefined {
    const head = this.#events[0];
    if (head === undefined || head.at > end) return undefined;
    this.#events.shift();
    return head;
  }
}

interface Ctx {
  readonly m: Loaded;
  readonly q: EventQueue;
  readonly run: Run;
  readonly pressKey: (d: WasmDirection) => void;
  readonly releaseKey: (d: WasmDirection) => void;
  readonly startBattle: () => void;
  readonly nextOrd: () => number;
}

interface Hooks {
  readonly onRow?: (ctx: Ctx, row: RowRec) => void;
  /** After each server tick; `publishedAt` is when its row reaches the client, if it wrote one. */
  readonly onTick?: (ctx: Ctx, t: number, publishedAt: number | undefined) => void;
}

/** A small deterministic integer generator (LCG). */
function seeded(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1_664_525) + 1_013_904_223) >>> 0;
    return s >>> 8;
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

const inputName = (input: WasmMoveInput): string =>
  input === 'Jump' ? 'Jump' : 'Step' in input ? `Step ${input.Step}` : `Face ${input.Face}`;

const cheb = (a: Tile, b: Tile): number => Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y));

function toStore(r: ServerRow): StoreCharacter {
  return {
    entityId: OWN,
    zoneId: r.zoneId,
    tileX: r.x,
    tileY: r.y,
    facing: r.facing,
    action: r.action,
    moveStartedAtMs: BigInt(r.startedAt),
    moveQueue: [...r.queue],
    ackedSeq: BigInt(r.acked),
    writtenAtMs: 0n,
    held: false,
  };
}

const sameInputs = (a: readonly WasmMoveInput[], b: readonly WasmMoveInput[]): boolean =>
  a.length === b.length && a.every((x, i) => JSON.stringify(x) === JSON.stringify(b[i]));

/** The zone 0 facts every walk below relies on, read from the module's map. */
function expectWorldFacts(m: Loaded): void {
  const map: RawTileMap = m.mv.rawMap;
  expect(map.width, 'fixture: zone 0 is 28 wide').toBe(28);
  const open = (x: number, y: number): boolean => map.walkable[y * map.width + x] === true;
  const grass = (x: number, y: number): boolean => map.grass[y * map.width + x] === true;
  const warps = map.warps ?? [];
  const warpAt = (x: number, y: number): boolean =>
    warps.some((w) => w.from.x === x && w.from.y === y);
  const xs = (a: number, b: number): number[] => Array.from({ length: b - a + 1 }, (_, i) => a + i);
  expect(
    xs(1, 17).filter((x) => !open(x, 10) || grass(x, 10) || warpAt(x, 10)),
    'fixture: row 10 is walkable, grass-free and warp-free for x = 1..17',
  ).toEqual([]);
  expect(
    xs(2, 17).filter((x) => !open(x, 9)),
    'fixture: the tile north of (x,10) is walkable for x = 2..17',
  ).toEqual([]);
  expect(
    warps.map((w) => [w.from.x, w.from.y, w.to_zone, w.to_tile.x, w.to_tile.y]),
    'fixture: zone 0 has one warp, (1,5) to zone 1 tile (1,5)',
  ).toEqual([[1, 5, 1, 1, 5]]);
  expect(
    xs(1, 5).filter((y) => !open(1, y)),
    'fixture: column x = 1 is walkable for y = 1..5',
  ).toEqual([]);
  expect(open(1, 6), 'fixture: (1,6) is a wall').toBe(false);
  expect(m.config.STEP_MS, 'fixture: a server tick is 200 ms').toBe(200);
  expect(m.config.QUEUE_CAP, 'fixture: the server queues at most 2 inputs').toBe(2);
  expect(HOLD_COMMIT_MS, 'fixture: a hold commits after 150 ms').toBe(150);
}

function label(sc: Scenario, press: number): string {
  const link = sc.up === sc.down ? `${sc.up} ms each way` : `${sc.up} ms up / ${sc.down} ms down`;
  const parts = [
    `link ${link}`,
    sc.jitter > 0 ? `jitter <= ${sc.jitter} ms seed ${sc.seed}` : '',
    `${sc.hz} Hz`,
    `${sc.start} start, ${sc.dir} from (${sc.from.x},${sc.from.y})`,
    `hold ${sc.holdMs} ms`,
    `tickPhase ${sc.tickPhase}`,
    sc.otherRows ? 'other rows arriving' : '',
    sc.stall ? 'one stalled frame' : '',
    sc.lateFirstStepReply ? 'one late reply' : '',
    sc.change === null
      ? ''
      : `link becomes ${sc.change.up}/${sc.change.down} ms at +${sc.change.afterPressMs} ms`,
    `press at T0+${press - T0}`,
  ];
  return `[${parts.filter((p) => p !== '').join(', ')}]`;
}

/**
 * Run one scenario through the real module. Before the walk the player measures the link the way
 * a player's first inputs do: two taps (press, release 60 ms later) in directions that only turn
 * the character, each one answered and its row received before the next, then at least 600 ms of
 * waiting. A `facing` start then holds the direction the character faces; a `turn` start holds
 * another one.
 */
async function simulate(sc: Scenario, hooks: Hooks = {}): Promise<Run> {
  clock.t = T0;
  const m = await fresh();
  m.wasm.set_active_zone(0);
  expectWorldFacts(m);
  const held = m.inputState.held;
  const q = new EventQueue();
  let ord = 0;
  const nextOrd = (): number => {
    ord += 1;
    return ord;
  };

  // Each tap is answered after up + down and its row arrives by up + 200 + down.
  const gap = sc.up + sc.down + 2 * sc.jitter + 250;
  const tap1 = T0 + 50;
  const tap2 = tap1 + gap;
  const press = tap2 + gap + 600;
  const release = press + sc.holdMs;
  const later = sc.change ?? { up: sc.up, down: sc.down };
  const end =
    release + 2 * (Math.max(sc.up, later.up) + Math.max(sc.down, later.down) + sc.jitter) + 1000;

  const initialFacing = OPPOSITE[PERP[sc.dir]];
  let row: ServerRow = {
    zoneId: 0,
    x: sc.from.x,
    y: sc.from.y,
    facing: initialFacing,
    action: 'Idle',
    startedAt: 0,
    queue: [],
    acked: 0,
  };
  const run: Run = {
    label: label(sc, press),
    press,
    release,
    from: sc.from,
    frames: [],
    sends: [],
    ticks: [],
    rows: [],
    pushes: [],
    marks: new Map(),
    final: row,
    queueAtEnd: 0,
    warp: undefined,
    owedAtEnd: 0,
    predictedAtEnd: undefined,
  };

  // The link: in order per direction, each message delayed by the link plus its jitter.
  const link = { up: sc.up, down: sc.down };
  const rand = seeded(sc.seed);
  const jitter = (): number => (sc.jitter > 0 ? rand() % (sc.jitter + 1) : 0);
  let lastUp = 0;
  let lastDown = 0;
  const upAt = (): number => {
    lastUp = Math.max(lastUp, clock.t + link.up + jitter());
    return lastUp;
  };
  const downAt = (): number => {
    lastDown = Math.max(lastDown, clock.t + link.down + jitter());
    return lastDown;
  };

  // The server model: a private queue (cap 2) and seq guard, and the public row.
  const queue: { readonly input: WasmMoveInput; readonly seq: number }[] = [];
  let lastSeq = 0;
  let battle = false;
  const warpsByZone = new Map<number, readonly RawWarpDef[]>();
  const warpAt = (zone: number, x: number, y: number): RawWarpDef | undefined => {
    let warps = warpsByZone.get(zone);
    if (warps === undefined) {
      const map: RawTileMap = m.wasm.zone_map(zone);
      warps = map.warps ?? [];
      warpsByZone.set(zone, warps);
    }
    return warps.find((w) => w.from.x === x && w.from.y === y);
  };
  const applyIn = (
    zone: number,
    state: WasmCharacterState,
    input: WasmMoveInput,
    t: number,
  ): WasmCharacterState => {
    m.wasm.set_active_zone(zone);
    try {
      return m.wasm.apply_move(state, input, Math.floor(t));
    } finally {
      m.wasm.set_active_zone(m.mv.rawMap.zone_id);
    }
  };
  const serverCall = (input: WasmMoveInput, seq: number): string => {
    if (battle) return BATTLE;
    if (seq <= lastSeq) return 'stale seq';
    if (queue.length >= 2) return 'queue full';
    queue.push({ input, seq });
    lastSeq = seq;
    run.pushes.push({ t: clock.t, seq, len: queue.length });
    return OK;
  };

  const ctxRef: { ctx?: Ctx } = {};
  const publish = (): number => {
    const snap = row;
    const at = downAt();
    q.push(at, () => {
      const rec: RowRec = {
        t: clock.t,
        ord: nextOrd(),
        acked: snap.acked,
        x: snap.x,
        y: snap.y,
        zone: snap.zoneId,
      };
      run.rows.push(rec);
      m.session.store.upsertCharacter(toStore(snap), clock.t);
      m.mv.reconcileFromStore();
      hooks.onRow?.(ctxRef.ctx!, rec);
    });
    return at;
  };
  const serverTick = (): number | undefined => {
    const t = clock.t;
    const head = battle ? undefined : queue.shift();
    if (head === undefined) {
      const standing = queue.map((e) => e.input);
      const changed =
        row.acked !== lastSeq || !sameInputs(row.queue, standing) || row.action !== 'Idle';
      run.ticks.push({ t, moved: false, x: row.x, y: row.y, zone: row.zoneId });
      if (!changed) return undefined;
      row = { ...row, queue: standing, acked: lastSeq, action: 'Idle' };
      return publish();
    }
    const state: WasmCharacterState = {
      pos: { x: row.x, y: row.y },
      facing: row.facing,
      action: row.action,
      move_started_at: row.startedAt,
    };
    const next = applyIn(row.zoneId, state, head.input, t);
    const moved = next.pos.x !== row.x || next.pos.y !== row.y;
    row = {
      ...row,
      x: next.pos.x,
      y: next.pos.y,
      facing: next.facing,
      action: next.action,
      startedAt: next.move_started_at,
    };
    const warp = moved ? warpAt(row.zoneId, row.x, row.y) : undefined;
    if (warp !== undefined) {
      row = { ...row, zoneId: warp.to_zone, x: warp.to_tile.x, y: warp.to_tile.y, action: 'Idle' };
      queue.length = 0;
      run.warp ??= { seq: head.seq, t };
    }
    row = { ...row, queue: queue.map((e) => e.input), acked: lastSeq };
    run.ticks.push({ t, moved, x: row.x, y: row.y, zone: row.zoneId });
    return publish();
  };

  // The client's link: each call reaches the server after `up`; its answer comes back after
  // `down` and settles the call's promise.
  let lateUsed = false;
  const reducers = {
    enqueueMove: (args: { readonly input: SdkMoveInput; readonly seq: bigint }): Promise<void> =>
      new Promise<void>((resolve, reject) => {
        const send: SendRec = {
          t: clock.t,
          ord: nextOrd(),
          seq: Number(args.seq),
          input: toWasm(args.input),
          arrive: upAt(),
          verdict: undefined,
          reply: undefined,
          replyOrd: undefined,
        };
        run.sends.push(send);
        const late = sc.lateFirstStepReply && !lateUsed && send.t >= press && isStep(send.input);
        if (late) lateUsed = true;
        q.push(send.arrive, () => {
          const verdict = serverCall(send.input, send.seq);
          send.verdict = verdict;
          const at = late ? clock.t + link.down + 400 : downAt();
          q.push(at, () => {
            send.reply = clock.t;
            send.replyOrd = nextOrd();
            if (verdict === OK) resolve();
            else reject(new Error(verdict));
          });
        });
      }),
    // The release a let-go key sends: the server model holds no direction, so it answers at once.
    releaseMove: (_args: Record<string, never>): Promise<void> => Promise.resolve(),
  };
  const conn = {
    linkFrozen: (): boolean => false,
    sessionState: (): string => 'hidden',
    live: () => ({ reducers }),
  };
  m.session.adoptIdentity(ME);
  m.session.adoptConnection(conn as unknown as ConnLink);
  m.session.store.upsertPlayer(PLAYER);
  m.session.store.upsertCharacter(toStore(row), clock.t);
  m.mv.reconcileFromStore();
  expect(
    m.mv.predictor.predicted?.pos,
    `fixture: the join seeds the prediction ${run.label}`,
  ).toEqual(sc.from);

  // A key press and release, exactly as shell/input.ts applies them.
  const pressKey = (d: WasmDirection): void => {
    if (!held.isHeld(d)) m.mv.sendIntent({ Face: d });
    held.press(d, clock.t);
  };
  const releaseKey = (d: WasmDirection): void => {
    held.release(d);
  };
  ctxRef.ctx = {
    m,
    q,
    run,
    pressKey,
    releaseKey,
    startBattle: () => {
      battle = true;
      queue.length = 0;
    },
    nextOrd,
  };

  const period = 1000 / sc.hz;
  let stalled = false;
  const frame = (): void => {
    m.mv.stepWorldFrame(clock.t);
    const own = m.mv.lastRendered.find((e) => e.entityId === OWN);
    run.frames.push({ t: clock.t, x: own?.x ?? Number.NaN, y: own?.y ?? Number.NaN });
    let next = clock.t + period;
    if (sc.stall && !stalled && clock.t >= press + 1000) {
      stalled = true;
      next = clock.t + 120;
    }
    q.push(next, frame);
  };
  const tick = (): void => {
    const publishedAt = serverTick();
    hooks.onTick?.(ctxRef.ctx!, clock.t, publishedAt);
    q.push(clock.t + 200, tick);
  };
  const others = (): void => {
    m.session.store.upsertCharacter(REMOTE_ROW, clock.t);
    m.mv.reconcileFromStore();
    q.push(clock.t + 40, others);
  };
  const measured = (): void => {
    expect(run.sends.length, `fixture: only the two taps leave before the press ${run.label}`).toBe(
      2,
    );
    expect(
      run.sends.filter((s) => s.verdict === OK && s.reply !== undefined).length,
      `fixture: both taps are answered before the press ${run.label}`,
    ).toBe(2);
    expect(
      Math.max(0, ...run.rows.map((r) => r.acked)),
      `fixture: a row acknowledging both taps reached the client ${run.label}`,
    ).toBeGreaterThanOrEqual(run.sends[1]!.seq);
    expect({ x: row.x, y: row.y }, `fixture: the taps only turned ${run.label}`).toEqual(sc.from);
    if (sc.start === 'facing') {
      expect(row.facing, `fixture: a facing start faces the held direction ${run.label}`).toBe(
        sc.dir,
      );
    } else {
      expect(row.facing, `fixture: a turn start faces away ${run.label}`).not.toBe(sc.dir);
    }
  };

  const [tapA, tapB] = sc.start === 'facing' ? [PERP[sc.dir], sc.dir] : [sc.dir, PERP[sc.dir]];
  q.push(T0, frame);
  q.push(T0 + sc.tickPhase, tick);
  if (sc.otherRows) q.push(T0, others);
  q.push(tap1, () => pressKey(tapA));
  q.push(tap1 + 60, () => releaseKey(tapA));
  q.push(tap2, () => pressKey(tapB));
  q.push(tap2 + 60, () => releaseKey(tapB));
  q.push(press, measured);
  q.push(press, () => pressKey(sc.dir));
  q.push(release, () => releaseKey(sc.dir));
  const change = sc.change;
  if (change !== null) {
    q.push(press + change.afterPressMs, () => {
      link.up = change.up;
      link.down = change.down;
      run.marks.set('change', clock.t);
    });
  }

  for (;;) {
    const ev = q.next(end);
    if (ev === undefined) break;
    clock.t = ev.at;
    ev.fn();
    await flush();
  }

  run.final = row;
  run.queueAtEnd = queue.length;
  run.owedAtEnd = m.mv.owed.count;
  const pos = m.mv.predictor.predicted?.pos;
  run.predictedAtEnd = pos === undefined ? undefined : { x: pos.x, y: pos.y };
  expect(
    run.frames.filter((f) => !Number.isFinite(f.x) || !Number.isFinite(f.y)).map((f) => f.t - T0),
    `fixture: every frame draws the own avatar ${run.label}`,
  ).toEqual([]);
  m.wasm.set_active_zone(0);
  return run;
}

/** Runs without hooks, memoised by their full scenario. */
const memo = new Map<string, Run>();
async function walk(sc: Scenario): Promise<Run> {
  const key = JSON.stringify(sc);
  const hit = memo.get(key);
  if (hit !== undefined) return hit;
  const run = await simulate(sc);
  memo.set(key, run);
  return run;
}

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

const sinceStart = (run: Run, t: number): string => `+${(t - run.press).toFixed(1)} ms`;

const describeSend = (run: Run, s: SendRec): string =>
  `seq ${s.seq} ${inputName(s.input)} sent ${sinceStart(run, s.t)}: ${s.verdict ?? 'unanswered'}`;

/** Frames drawn 0.9 tile or more from the frame before, less than 100 ms earlier. */
function teleports(run: Run): string[] {
  const out: string[] = [];
  for (let i = 1; i < run.frames.length; i += 1) {
    const a = run.frames[i - 1]!;
    const b = run.frames[i]!;
    if (b.t - a.t < 100 && cheb(a, b) >= 0.9) {
      out.push(
        `${sinceStart(run, b.t)}: (${a.x.toFixed(2)},${a.y.toFixed(2)}) -> (${b.x.toFixed(2)},${b.y.toFixed(2)})`,
      );
    }
  }
  return out;
}

/** Spans of consecutive frames in [from, to] with an unchanged drawn position, 100 ms or longer. */
function stops(run: Run, from: number, to: number): string[] {
  const fs = run.frames.filter((f) => f.t >= from && f.t <= to);
  const out: string[] = [];
  let i = 0;
  while (i < fs.length) {
    const a = fs[i]!;
    let j = i;
    while (j + 1 < fs.length && fs[j + 1]!.x === a.x && fs[j + 1]!.y === a.y) j += 1;
    const len = fs[j]!.t - a.t;
    if (len >= 100 - EPS)
      out.push(`${len.toFixed(1)} ms at (${a.x},${a.y}) from ${sinceStart(run, a.t)}`);
    i = j + 1;
  }
  return out;
}

/** The most tiles (largest of |dx|, |dy|) any 200 ms span of frames in [from, to] covers. */
function fastestSpan(run: Run, from: number, to: number): number {
  const fs = run.frames.filter((f) => f.t >= from && f.t <= to);
  let most = 0;
  for (let i = 0; i < fs.length; i += 1) {
    for (let j = i + 1; j < fs.length && fs[j]!.t - fs[i]!.t <= 200 + EPS; j += 1) {
      most = Math.max(most, cheb(fs[i]!, fs[j]!));
    }
  }
  return most;
}

/** The character's final tile distance from its start once everything has drained. */
function travelled(run: Run): number {
  expect(run.queueAtEnd, `fixture: the server drained everything ${run.label}`).toBe(0);
  expect(run.final.zoneId, `fixture: the walk stays in zone 0 ${run.label}`).toBe(0);
  return Math.abs(run.final.x - run.from.x) + Math.abs(run.final.y - run.from.y);
}

/** Earlier sends not acknowledged by a row (nor refused by a reply) that reached the client
 *  before `s` left. */
function unacked(run: Run, s: SendRec): number[] {
  let acked = 0;
  for (const r of run.rows) if (r.ord < s.ord && r.acked > acked) acked = r.acked;
  return run.sends
    .filter(
      (e) =>
        e.ord < s.ord &&
        e.seq > acked &&
        !(e.verdict !== OK && e.replyOrd !== undefined && e.replyOrd < s.ord),
    )
    .map((e) => e.seq);
}

/** Earlier sends whose reply had not reached the client when `s` left. */
function unanswered(run: Run, s: SendRec): number[] {
  return run.sends
    .filter((e) => e.ord < s.ord && (e.replyOrd === undefined || e.replyOrd > s.ord))
    .map((e) => e.seq);
}

const refused = (run: Run): string[] =>
  run.sends.filter((s) => s.verdict !== OK).map((s) => describeSend(run, s));

const holdSteps = (run: Run): SendRec[] =>
  run.sends.filter((s) => isStep(s.input) && s.t >= run.press && s.t <= run.release);

/**
 * The press reaches the server `up` ms after it and the next tick drains it, so a facing start
 * moves on a tick at most up + 200 ms after the press; a turn start spends that tick turning and
 * moves one tick later. At five tiles a second every tick from there to the release moves:
 * floor(span / 200) + 1 tiles.
 */
const minMovingTicks = (sc: Scenario): number =>
  Math.floor((sc.holdMs - sc.up - (sc.start === 'turn' ? 400 : 200)) / 200) + 1;

/** From the first tick that moves the character during the hold to the release, every tick
 *  moves it, and there are as many as five tiles a second gives. */
function expectTileEveryTick(sc: Scenario, run: Run): void {
  const during = run.ticks.filter((k) => k.t > run.press && k.t <= run.release);
  const first = during.findIndex((k) => k.moved);
  const window = first < 0 ? [] : during.slice(first);
  expect(
    window.filter((k) => !k.moved).map((k) => sinceStart(run, k.t)),
    `ticks that moved no tile ${run.label}`,
  ).toEqual([]);
  expect(window.length, `tiles walked on consecutive ticks ${run.label}`).toBeGreaterThanOrEqual(
    minMovingTicks(sc),
  );
}

/** A tile on every tick, no stop of 100 ms or more of the own avatar from `stopFrom` to the
 *  release, and no 200 ms span covering more than 1.5 tiles from 1000 ms into the hold. */
async function expectFiveTilesASecond(sc: Scenario, stopFrom: 'leave' | 'firstRow'): Promise<void> {
  const run = await walk(sc);
  expectTileEveryTick(sc, run);
  const from =
    stopFrom === 'leave'
      ? run.frames.find((f) => f.t >= run.press && (f.x !== sc.from.x || f.y !== sc.from.y))?.t
      : run.rows.find((r) => r.t > run.press)?.t;
  expect(from, `the walk starts ${run.label}`).toBeDefined();
  expect(stops(run, from!, run.release), `stops of the own avatar ${run.label}`).toEqual([]);
  expect(
    fastestSpan(run, run.press + 1000, run.release),
    `most tiles drawn in a 200 ms span ${run.label}`,
  ).toBeLessThanOrEqual(1.5);
}

async function fiveTilesSweep(
  link: number,
  hz: Hz,
  stopFrom: 'leave' | 'firstRow',
): Promise<number> {
  let cases = 0;
  for (const start of STARTS) {
    for (const tickPhase of PHASES) {
      await expectFiveTilesASecond(
        scenario({ hz, up: link, down: link, start, tickPhase }),
        stopFrom,
      );
      cases += 1;
    }
  }
  return cases;
}

const TELEPORT_VARIANTS: readonly Partial<Scenario>[] = [
  { holdMs: 650 },
  { holdMs: 2600 },
  { stall: true },
  { otherRows: true },
];

async function noTeleportSweep(link: number, hz: Hz): Promise<number> {
  let cases = 0;
  for (const start of STARTS) {
    for (const tickPhase of PHASES) {
      for (const variant of TELEPORT_VARIANTS) {
        const run = await walk(
          scenario({ up: link, down: link, hz, start, tickPhase, ...variant }),
        );
        expect(travelled(run), `fixture: the walk moves ${run.label}`).toBeGreaterThan(0);
        expect(teleports(run), `teleport frames ${run.label}`).toEqual([]);
        cases += 1;
      }
    }
  }
  return cases;
}

/** East held on row 10; North pressed `offset` ms after a row acknowledging the walk's first
 *  Step reaches the client; both released 600 ms later. */
async function turnMidWalk(
  link: number,
  jitterMs: number,
  tickPhase: number,
  offset: number,
): Promise<Run> {
  const sc = scenario({
    up: link,
    down: link,
    jitter: jitterMs,
    seed: 1 + tickPhase * 1000 + offset,
    tickPhase,
    holdMs: 2400,
  });
  let planned = false;
  const run = await simulate(sc, {
    onRow: (ctx, rec) => {
      if (planned) return;
      const first = ctx.run.sends.find((s) => s.t >= ctx.run.press && isStep(s.input));
      if (first === undefined || rec.acked < first.seq) return;
      planned = true;
      ctx.run.marks.set('ack', clock.t);
      ctx.q.push(clock.t + offset, () => {
        ctx.run.marks.set('north', clock.t);
        ctx.pressKey('North');
      });
      ctx.q.push(clock.t + offset + 600, () => {
        ctx.releaseKey('North');
        ctx.releaseKey('East');
      });
    },
  });
  const north = run.marks.get('north');
  expect(north, `fixture: North is pressed ${run.label}`).toBeDefined();
  expect(
    north! + 600,
    `fixture: both keys are released before the hold's end ${run.label}`,
  ).toBeLessThan(run.release);
  return run;
}

/**
 * Instants the server holds two walk inputs between the arrival at the client of the row that
 * acknowledges the walk's first Step and the arrival of the North press at the server. The window
 * opens at the earliest moment a North press of this kind can be made, so it covers exactly the
 * stretch where a third input would overflow the queue; before it, the walk's Face and its first
 * Step may share the queue until the tick that drains the Face.
 */
function twoHeldBeforeNorth(run: Run): string[] {
  const ack = run.marks.get('ack')!;
  const north = run.marks.get('north')!;
  const press = run.sends.find(
    (s) => s.t >= north && s.input !== 'Jump' && 'Face' in s.input && s.input.Face === 'North',
  );
  const northPush = press === undefined ? -1 : run.pushes.findIndex((p) => p.seq === press.seq);
  const until = press === undefined ? Number.POSITIVE_INFINITY : press.arrive;
  return run.pushes
    .filter((p, i) => p.t >= ack && (northPush >= 0 ? i < northPush : p.t < until) && p.len >= 2)
    .map((p) => `seq ${p.seq} queued ${sinceStart(run, p.t)}`);
}

/** The North press goes out as the first input at or after the press, and the server accepts it. */
function expectNorthPressAccepted(run: Run, where: string): void {
  const north = run.marks.get('north');
  expect(north, `fixture: North is pressed ${where}`).toBeDefined();
  const at = north ?? Number.POSITIVE_INFINITY;
  const first = run.sends.find((s) => s.t >= at);
  expect(
    first === undefined ? 'nothing' : inputName(first.input),
    `the first input sent at or after the North press ${where}`,
  ).toBe('Face North');
  expect(first?.verdict, `the verdict on the North press ${where}`).toBe(OK);
}

async function turnSweep(link: number): Promise<number> {
  let cases = 0;
  for (const tickPhase of COARSE_PHASES) {
    for (const offset of PRESS_OFFSETS) {
      const run = await turnMidWalk(link, 0, tickPhase, offset);
      const where = `${run.label} North ${offset} ms after the first Step's ack`;
      expect(refused(run), `refused inputs ${where}`).toEqual([]);
      expectNorthPressAccepted(run, where);
      expect(
        twoHeldBeforeNorth(run),
        `the server held two walk inputs before the North press arrived ${where}`,
      ).toEqual([]);
      expect(run.final.zoneId, `the walk stays in zone 0 ${where}`).toBe(0);
      expect(run.final.y, `the walk turned north of row 10 ${where}`).toBeLessThan(10);
      cases += 1;
    }
  }
  return cases;
}

async function turnJitterSweep(link: number): Promise<number> {
  let cases = 0;
  for (const tickPhase of COARSE_PHASES) {
    for (const offset of PRESS_OFFSETS) {
      const run = await turnMidWalk(link, 6, tickPhase, offset);
      const where = `${run.label} North ${offset} ms after the first Step's ack`;
      expect(refused(run), `refused inputs ${where}`).toEqual([]);
      expectNorthPressAccepted(run, where);
      expect(
        twoHeldBeforeNorth(run),
        `the server held two walk inputs before the North press arrived ${where}`,
      ).toEqual([]);
      cases += 1;
    }
  }
  return cases;
}

/** Every Step of the hold leaves only once a row has acknowledged every earlier input. */
function expectStepsWaitForAcks(run: Run): void {
  const steps = holdSteps(run);
  expect(steps.length, `fixture: the hold sends Steps ${run.label}`).toBeGreaterThanOrEqual(5);
  expect(
    steps
      .filter((s) => unacked(run, s).length > 0)
      .map((s) => `${describeSend(run, s)} with ${unacked(run, s).join(',')} unacknowledged`),
    `Steps sent before a row acknowledged every earlier input ${run.label}`,
  ).toEqual([]);
}

/** The server tick phase, across a whole 200 ms tick in 5 ms steps. */
const FINE_PHASES: readonly number[] = Array.from({ length: 40 }, (_, i) => i * 5);

/** Whether the first row acknowledging the press's own input reaches the client after the walk's
 *  second input leaves and before the next frame, the frame that predicts that second input. */
function ackLandsBeforePrediction(run: Run): boolean {
  const walkSends = run.sends.filter((s) => s.t >= run.press);
  const first = walkSends[0];
  const second = walkSends[1];
  if (first === undefined || second === undefined) return false;
  const ack = run.rows.find((r) => r.acked >= first.seq);
  const nextFrame = run.frames.find((f) => f.t > second.t);
  return (
    ack !== undefined && nextFrame !== undefined && ack.ord > second.ord && ack.t < nextFrame.t
  );
}

async function ackWindowSweep(link: number): Promise<number> {
  let cases = 0;
  for (const hz of HZS) {
    for (const start of STARTS) {
      let hits = 0;
      for (const tickPhase of FINE_PHASES) {
        for (const holdMs of [650, 2600]) {
          const run = await walk(scenario({ up: link, down: link, hz, start, tickPhase, holdMs }));
          expect(travelled(run), `fixture: the walk moves ${run.label}`).toBeGreaterThan(0);
          expect(teleports(run), `teleport frames ${run.label}`).toEqual([]);
          if (ackLandsBeforePrediction(run)) hits += 1;
          cases += 1;
        }
      }
      expect(
        hits,
        `PRECONDITION: runs whose first acknowledgement lands between the second input's send and the next frame, ${link} ms each way, ${hz} Hz, ${start} start: ${hits}`,
      ).toBeGreaterThan(0);
    }
  }
  return cases;
}

/** Pushes that leave two or more walk inputs in the server's queue, from the arrival at the client
 *  of the row acknowledging the walk's first Step until the release. */
function twoHeldAfterFirstAck(run: Run): string[] {
  const first = holdSteps(run)[0];
  const ack = first === undefined ? undefined : run.rows.find((r) => r.acked >= first.seq);
  expect(ack, `fixture: a row acknowledges the walk's first Step ${run.label}`).toBeDefined();
  const from = ack === undefined ? Number.POSITIVE_INFINITY : ack.t;
  return run.pushes
    .filter((p) => p.t >= from && p.t <= run.release && p.len >= 2)
    .map((p) => `seq ${p.seq} queued ${sinceStart(run, p.t)}`);
}

/** How long after a server tick each early Step (sent at or after `since` while an earlier input is
 *  not yet acknowledged by a row) reaches the server. */
function earlyArrivalMargins(sc: Scenario, run: Run, since: number): number[] {
  return run.sends
    .filter((s) => isStep(s.input) && s.t >= since && unacked(run, s).length > 0)
    .map((s) => (((s.arrive - (T0 + sc.tickPhase)) % 200) + 200) % 200);
}

/**
 * Ticks are 200 ms apart and frames 16.7 or 33.3 ms apart, so the frames repeat every 200 ms
 * relative to the ticks at both rates, and the send frame's offset from the earliest allowed send
 * moment is set by the tick phase alone. 2 ms steps over the whole tick put a frame within 2 ms of
 * any moment at 60 Hz and at 30 Hz alike.
 */
const DROP_PHASES: readonly number[] = Array.from({ length: 100 }, (_, i) => i * 2);
/** Two drop instants half a tick apart, so the drop meets the walk's cycle at two places. */
const DROPS_AFTER_PRESS: readonly number[] = [1300, 1400];

/**
 * The link adds d + 6 ms each way while the walk measures it, then both legs drop to d ms. A
 * message already on the link at the drop keeps its delivery time; one sent after it is delivered
 * at d ms or behind the message before it on its leg, whichever is later, so no message overtakes
 * another.
 *
 * The tight case is checked once per link over both frame rates. The Step sent just before the
 * drop travels up on the slower leg and its reply comes down on the faster one, a sample 6 ms short
 * of the measured value. At 60 Hz that reply is back before the next Step leaves, so the estimate
 * is at most 6 ms stale and the tightest arrival is 9 ms plus the frame's wait. At 30 Hz the
 * frame's wait can keep that reply out of the estimate for one more Step, so the estimate is 12 ms
 * stale and the tightest arrival is 3 ms plus the frame's wait: the tight case is reached there.
 */
async function linkDropSweep(d: number): Promise<number> {
  let cases = 0;
  const tightestByHz = new Map<Hz, number>();
  for (const hz of HZS) {
    let tightest = Number.POSITIVE_INFINITY;
    for (const drop of DROPS_AFTER_PRESS) {
      for (const tickPhase of DROP_PHASES) {
        const sc = scenario({
          up: d + 6,
          down: d + 6,
          hz,
          tickPhase,
          change: { afterPressMs: drop, up: d, down: d },
        });
        const run = await walk(sc);
        expect(refused(run), `refused inputs ${run.label}`).toEqual([]);
        expect(
          twoHeldAfterFirstAck(run),
          `the server held two walk inputs after the first Step's ack ${run.label}`,
        ).toEqual([]);
        expectTileEveryTick(sc, run);
        const changeAt = run.marks.get('change');
        expect(changeAt, `fixture: the link drops ${run.label}`).toBeDefined();
        const margins = earlyArrivalMargins(sc, run, changeAt ?? Number.POSITIVE_INFINITY);
        tightest = Math.min(tightest, ...margins);
        cases += 1;
      }
    }
    tightestByHz.set(hz, tightest);
  }
  const perHz = HZS.map((hz) => `${hz} Hz: ${tightestByHz.get(hz)} ms`).join(', ');
  expect(
    Math.min(...tightestByHz.values()),
    `PRECONDITION: an early Step sent after the drop from ${d + 6} to ${d} ms each way reaches the server within 8 ms after a tick at some frame rate; smallest margin ${perHz}`,
  ).toBeLessThanOrEqual(8);
  return cases;
}

describe('shell/movement over a slow link', () => {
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

  describe('a link adding 100 ms each way', () => {
    it(
      'walks a tile on every tick at five tiles a second with no stop of the own avatar, at 60 Hz [wr261204-d.X1]',
      async () => {
        expect(await fiveTilesSweep(100, 60, 'leave'), 'cases of the sweep').toBe(40);
      },
      TIMEOUT,
    );

    it(
      'walks a tile on every tick at five tiles a second with no stop of the own avatar, at 30 Hz [wr261204-d.X1]',
      async () => {
        expect(await fiveTilesSweep(100, 30, 'leave'), 'cases of the sweep').toBe(40);
      },
      TIMEOUT,
    );

    it(
      'walks a tile on every tick over a link uneven by direction, 160 up and 40 down or 40 up and 160 down [wr261204-d.X1]',
      async () => {
        let cases = 0;
        for (const [up, down] of [
          [160, 40],
          [40, 160],
        ] as const) {
          for (const tickPhase of PHASES) {
            const sc = scenario({ up, down, tickPhase });
            expectTileEveryTick(sc, await walk(sc));
            cases += 1;
          }
        }
        expect(cases, 'cases of the sweep').toBe(40);
      },
      TIMEOUT,
    );
  });

  describe('a link adding 150 ms each way', () => {
    it(
      'walks a tile on every tick at five tiles a second with no stop of the own avatar after the first row, at 60 Hz [wr261204-d.X2]',
      async () => {
        expect(await fiveTilesSweep(150, 60, 'firstRow'), 'cases of the sweep').toBe(40);
      },
      TIMEOUT,
    );

    it(
      'walks a tile on every tick at five tiles a second with no stop of the own avatar after the first row, at 30 Hz [wr261204-d.X2]',
      async () => {
        expect(await fiveTilesSweep(150, 30, 'firstRow'), 'cases of the sweep').toBe(40);
      },
      TIMEOUT,
    );
  });

  describe('no teleport of the own avatar', () => {
    it(
      'draws no teleport over 100 ms each way at 60 Hz, through short and long holds, a stalled frame and other rows [wr261204-d.X4]',
      async () => {
        expect(await noTeleportSweep(100, 60), 'cases of the sweep').toBe(160);
      },
      TIMEOUT,
    );

    it(
      'draws no teleport over 100 ms each way at 30 Hz, through short and long holds, a stalled frame and other rows [wr261204-d.X4]',
      async () => {
        expect(await noTeleportSweep(100, 30), 'cases of the sweep').toBe(160);
      },
      TIMEOUT,
    );

    it(
      'draws no teleport over 150 ms each way at 60 Hz, through short and long holds, a stalled frame and other rows [wr261204-d.X4]',
      async () => {
        expect(await noTeleportSweep(150, 60), 'cases of the sweep').toBe(160);
      },
      TIMEOUT,
    );

    it(
      'draws no teleport over 150 ms each way at 30 Hz, through short and long holds, a stalled frame and other rows [wr261204-d.X4]',
      async () => {
        expect(await noTeleportSweep(150, 30), 'cases of the sweep').toBe(160);
      },
      TIMEOUT,
    );

    it(
      'draws no teleport on a local link at 60 Hz through a 650 ms and a 2600 ms hold [wr261204-d.X4]',
      async () => {
        let cases = 0;
        for (const start of STARTS) {
          for (const holdMs of [650, 2600]) {
            for (const tickPhase of PHASES) {
              const run = await walk(
                scenario({ up: LOCAL, down: LOCAL, start, holdMs, tickPhase }),
              );
              expect(travelled(run), `fixture: the walk moves ${run.label}`).toBeGreaterThan(0);
              expect(teleports(run), `teleport frames ${run.label}`).toEqual([]);
              cases += 1;
            }
          }
        }
        expect(cases, 'cases of the sweep').toBe(80);
      },
      TIMEOUT,
    );

    it(
      'draws no teleport at 75 ms each way when the first acknowledgement lands between a Step leaving and its prediction [wr261204-d.X4]',
      async () => {
        expect(await ackWindowSweep(75), 'cases of the sweep').toBe(320);
      },
      TIMEOUT,
    );

    it(
      'draws no teleport at 85 ms each way when the first acknowledgement lands between a Step leaving and its prediction [wr261204-d.X4]',
      async () => {
        expect(await ackWindowSweep(85), 'cases of the sweep').toBe(320);
      },
      TIMEOUT,
    );
  });

  describe('a turn pressed mid-walk', () => {
    it(
      'accepts a North press mid-walk with no input refused and no two walk inputs held, on a local link and at 85 ms each way [wr261204-d.X5]',
      async () => {
        expect(await turnSweep(LOCAL), 'cases of the local sweep').toBe(100);
        expect(await turnSweep(85), 'cases of the 85 ms sweep').toBe(100);
      },
      TIMEOUT,
    );

    it(
      'accepts a North press mid-walk with no input refused and no two walk inputs held, at 100 and 150 ms each way [wr261204-d.X5]',
      async () => {
        expect(await turnSweep(100), 'cases of the 100 ms sweep').toBe(100);
        expect(await turnSweep(150), 'cases of the 150 ms sweep').toBe(100);
      },
      TIMEOUT,
    );

    it(
      'accepts a North press mid-walk with no input refused and no two walk inputs held at 85 and 100 ms each way with up to 6 ms of jitter [wr261204-d.X5]',
      async () => {
        expect(await turnJitterSweep(85), 'cases of the 85 ms sweep').toBe(100);
        expect(await turnJitterSweep(100), 'cases of the 100 ms sweep').toBe(100);
      },
      TIMEOUT,
    );

    it(
      'keeps one walk input at a time on the server with no input refused when the link drops from 91 to 85 ms each way mid-walk [wr261204-d.X5]',
      async () => {
        expect(await linkDropSweep(85), 'cases of the sweep').toBe(400);
      },
      TIMEOUT,
    );

    it(
      'keeps one walk input at a time on the server with no input refused when the link drops from 106 to 100 ms each way mid-walk [wr261204-d.X5]',
      async () => {
        expect(await linkDropSweep(100), 'cases of the sweep').toBe(400);
      },
      TIMEOUT,
    );
  });

  describe('a fast link: every Step waits for its acknowledgement', () => {
    for (const link of [LOCAL, 60]) {
      it(
        `sends each Step of a hold only once a row acknowledged every earlier input, ${link} ms each way with other rows arriving [wr261204-d.X6]`,
        async () => {
          let cases = 0;
          for (const hz of HZS) {
            for (const start of STARTS) {
              for (const tickPhase of PHASES) {
                expectStepsWaitForAcks(
                  await walk(
                    scenario({ up: link, down: link, hz, start, tickPhase, otherRows: true }),
                  ),
                );
                cases += 1;
              }
            }
          }
          expect(cases, 'cases of the sweep').toBe(80);
        },
        TIMEOUT,
      );
    }

    it(
      'sends each Step of a hold only once a row acknowledged every earlier input on a local link when one reply is 400 ms late [wr261204-d.X6]',
      async () => {
        let cases = 0;
        for (const start of STARTS) {
          for (const tickPhase of PHASES) {
            const run = await walk(
              scenario({
                up: LOCAL,
                down: LOCAL,
                start,
                tickPhase,
                otherRows: true,
                lateFirstStepReply: true,
              }),
            );
            const late = holdSteps(run)[0]!;
            expect(
              late.reply! - late.arrive,
              `fixture: the first Step's reply is 400 ms late ${run.label}`,
            ).toBeGreaterThanOrEqual(400);
            expect(
              holdSteps(run).some((s) => unanswered(run, s).includes(late.seq)),
              `PRECONDITION: a Step leaves while the late reply is outstanding ${run.label}`,
            ).toBe(true);
            expectStepsWaitForAcks(run);
            cases += 1;
          }
        }
        expect(cases, 'cases of the sweep').toBe(40);
      },
      TIMEOUT,
    );

    it(
      'travels no further on a local link than a 120, 180 or 250 ms hold allows from a facing and a turn start [wr261204-d.X6]',
      async () => {
        const limits: readonly {
          readonly holdMs: number;
          readonly facing: number;
          readonly turn: number;
        }[] = [
          { holdMs: 120, facing: 1, turn: 0 },
          { holdMs: 180, facing: 2, turn: 1 },
          { holdMs: 250, facing: 3, turn: 2 },
        ];
        let cases = 0;
        for (const { holdMs, facing, turn } of limits) {
          for (const start of STARTS) {
            for (const tickPhase of PHASES) {
              const run = await walk(
                scenario({ up: LOCAL, down: LOCAL, start, holdMs, tickPhase }),
              );
              expect(travelled(run), `tiles travelled ${run.label}`).toBeLessThanOrEqual(
                start === 'facing' ? facing : turn,
              );
              cases += 1;
            }
          }
        }
        expect(cases, 'cases of the sweep').toBe(120);
      },
      TIMEOUT,
    );
  });

  describe('design contract', () => {
    // A warp moves the character to another zone and clears the server's queue, so a Step sent
    // behind the warp step would be spent on the wrong map.
    it(
      'sends no Step behind a step onto a warp tile until the warp row has reached the client',
      async () => {
        let cases = 0;
        for (const tickPhase of PHASES) {
          const run = await walk(
            scenario({
              up: 150,
              down: 150,
              tickPhase,
              dir: 'South',
              from: { x: 1, y: 2 },
              holdMs: 2000,
            }),
          );
          expect(run.warp, `fixture: the walk steps onto the warp ${run.label}`).toBeDefined();
          const warpSeq = run.warp!.seq;
          expect(
            run.sends.some(
              (s) => isStep(s.input) && s.seq <= warpSeq && unanswered(run, s).length > 0,
            ),
            `PRECONDITION: the walk sends a Step while an earlier input is unanswered ${run.label}`,
          ).toBe(true);
          const warpRow = run.rows.find((r) => r.zone === 1);
          expect(warpRow, `fixture: the warp row reaches the client ${run.label}`).toBeDefined();
          expect([warpRow!.x, warpRow!.y], `fixture: the warp lands on (1,5) ${run.label}`).toEqual(
            [1, 5],
          );
          const next = run.sends.find((s) => isStep(s.input) && s.seq > warpSeq);
          expect(next, `fixture: the hold sends a Step after the warp ${run.label}`).toBeDefined();
          expect(
            next!.ord > warpRow!.ord,
            `the Step after the warp step (${describeSend(run, next!)}) leaves after the warp row (${sinceStart(run, warpRow!.t)}) ${run.label}`,
          ).toBe(true);
          cases += 1;
        }
        expect(cases, 'cases of the sweep').toBe(20);
      },
      TIMEOUT,
    );

    // A battle refuses every input; the frame it opens shuts the movement gate.
    it(
      'settles a walk a battle interrupts: no teleport, nothing sent under the frame, nothing owed, the server tile predicted',
      async () => {
        let cases = 0;
        for (const tickPhase of PHASES) {
          const sc = scenario({ up: 150, down: 150, tickPhase });
          let framedOrd: number | undefined;
          const run = await simulate(sc, {
            onTick: (ctx, t, publishedAt) => {
              if (ctx.run.marks.has('battle') || publishedAt === undefined) return;
              if (t < ctx.run.press + 1000 || t > ctx.run.release) return;
              const inFlight = ctx.run.sends.find(
                (s) => isStep(s.input) && s.t <= t && s.arrive > t,
              );
              if (inFlight === undefined) return;
              ctx.startBattle();
              ctx.run.marks.set('battle', t);
              ctx.run.marks.set('inFlightSeq', inFlight.seq);
              ctx.q.push(publishedAt, () => {
                openHelp(ctx.m);
                framedOrd = ctx.nextOrd();
              });
            },
          });
          expect(
            run.marks.get('battle'),
            `PRECONDITION: a tick with a Step in flight starts the battle ${run.label}`,
          ).toBeDefined();
          const inFlight = run.sends.find((s) => s.seq === run.marks.get('inFlightSeq'))!;
          expect(inFlight.verdict, `PRECONDITION: the Step in flight is refused ${run.label}`).toBe(
            BATTLE,
          );
          expect(framedOrd, `fixture: the frame opens ${run.label}`).toBeDefined();
          expect(teleports(run), `teleport frames ${run.label}`).toEqual([]);
          expect(
            run.sends.filter((s) => s.ord > framedOrd!).map((s) => describeSend(run, s)),
            `sends while the frame is open ${run.label}`,
          ).toEqual([]);
          expect(run.owedAtEnd, `inputs still owed ${run.label}`).toBe(0);
          expect(run.predictedAtEnd, `the predicted tile ${run.label}`).toEqual({
            x: run.final.x,
            y: run.final.y,
          });
          cases += 1;
        }
        expect(cases, 'cases of the sweep').toBe(20);
      },
      TIMEOUT,
    );

    it(
      'sends Steps only once acknowledged again from the second reply after a slow link becomes local',
      async () => {
        let cases = 0;
        for (const tickPhase of PHASES) {
          const run = await walk(
            scenario({
              up: 150,
              down: 150,
              tickPhase,
              holdMs: 3000,
              change: { afterPressMs: 1200, up: LOCAL, down: LOCAL },
            }),
          );
          const changeAt = run.marks.get('change')!;
          expect(
            holdSteps(run).some((s) => s.t < changeAt && unanswered(run, s).length > 0),
            `PRECONDITION: the slow walk sends a Step while an earlier input is unanswered ${run.label}`,
          ).toBe(true);
          const localReplies = run.sends
            .filter((s) => s.t >= changeAt && s.replyOrd !== undefined)
            .map((s) => s.replyOrd!)
            .sort((a, b) => a - b);
          expect(
            localReplies.length,
            `fixture: two local replies ${run.label}`,
          ).toBeGreaterThanOrEqual(2);
          const checked = holdSteps(run).filter((s) => s.ord > localReplies[1]!);
          expect(
            checked.length,
            `fixture: Steps after the second local reply ${run.label}`,
          ).toBeGreaterThanOrEqual(5);
          expect(
            checked
              .filter((s) => unacked(run, s).length > 0)
              .map(
                (s) => `${describeSend(run, s)} with ${unacked(run, s).join(',')} unacknowledged`,
              ),
            `Steps sent before a row acknowledged every earlier input ${run.label}`,
          ).toEqual([]);
          cases += 1;
        }
        expect(cases, 'cases of the sweep').toBe(20);
      },
      TIMEOUT,
    );

    it(
      'walks a tile on every tick again within 1200 ms after a local link becomes 150 ms each way',
      async () => {
        let cases = 0;
        for (const tickPhase of PHASES) {
          const run = await walk(
            scenario({
              up: LOCAL,
              down: LOCAL,
              tickPhase,
              holdMs: 3400,
              change: { afterPressMs: 1000, up: 150, down: 150 },
            }),
          );
          const from = run.marks.get('change')! + 1200;
          const window = run.ticks.filter((k) => k.t >= from && k.t <= run.release);
          expect(
            window.length,
            `fixture: ticks after the change ${run.label}`,
          ).toBeGreaterThanOrEqual(Math.floor((run.release - from) / 200));
          expect(
            window.filter((k) => !k.moved).map((k) => sinceStart(run, k.t)),
            `ticks that moved no tile ${run.label}`,
          ).toEqual([]);
          cases += 1;
        }
        expect(cases, 'cases of the sweep').toBe(20);
      },
      TIMEOUT,
    );

    it(
      'walks a tile on every tick at 75 and 85 ms each way, 30 Hz, with other rows arriving',
      async () => {
        let cases = 0;
        for (const link of [75, 85]) {
          for (const tickPhase of PHASES) {
            const sc = scenario({ up: link, down: link, hz: 30, tickPhase, otherRows: true });
            expectTileEveryTick(sc, await walk(sc));
            cases += 1;
          }
        }
        expect(cases, 'cases of the sweep').toBe(40);
      },
      TIMEOUT,
    );

    it(
      'walks no further on a slow link than a local link does for a 180, 250 or 650 ms hold',
      async () => {
        let cases = 0;
        for (const holdMs of [180, 250, 650]) {
          let localMost = 0;
          for (const tickPhase of PHASES) {
            const run = await walk(scenario({ up: LOCAL, down: LOCAL, holdMs, tickPhase }));
            localMost = Math.max(localMost, travelled(run));
          }
          for (const link of [100, 150]) {
            for (const tickPhase of PHASES) {
              const run = await walk(scenario({ up: link, down: link, holdMs, tickPhase }));
              expect(
                travelled(run),
                `tiles travelled against ${localMost} on a local link ${run.label}`,
              ).toBeLessThanOrEqual(localMost);
              cases += 1;
            }
          }
        }
        expect(cases, 'cases of the sweep').toBe(120);
      },
      TIMEOUT,
    );
  });
});
