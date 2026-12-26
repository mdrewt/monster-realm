// render/remoteTimeline.test.ts — the watcher: rows and move events in arrival order, drawn at a
// render time read from an injected clock. Pure and node-only: every wall time, server time and
// Delta is an argument; nothing reads a real clock.
import { readFileSync } from 'node:fs';
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { WasmDirection } from '../convert/convert';
import type { MoveEventKind } from '../net/store';
import { INTERP_FLAT_BUFFER_MS } from './config';
import {
  ARRIVAL_WAIT_MAX_STEPS,
  arrivalMs,
  LEAVE_WAIT_MAX_STEPS,
  RemoteWatcher,
  RenderClock,
  type ReplayFrame,
  type ReplayInput,
  renderTarget,
  replay,
  WATCHER_VALUES,
  type WatcherDraw,
  type WatcherEvent,
  type WatcherFrame,
  type WatcherInput,
  type WatcherMove,
  type WatcherRow,
  watcherValues,
} from './remoteTimeline';

const STEP_MS = 200;
const TURN_MS = 150;
const OPTS = { stepMs: STEP_MS, turnMs: TURN_MS } as const;
const FRAME_60 = 1000 / 60;
const EPS = 1e-6;
const always = (): boolean => true;

const UNIT: Readonly<Record<WasmDirection, { readonly x: number; readonly y: number }>> = {
  North: { x: 0, y: -1 },
  South: { x: 0, y: 1 },
  East: { x: 1, y: 0 },
  West: { x: -1, y: 0 },
};

const row = (tileX: number, tileY: number, o: Partial<WatcherRow> = {}): WatcherRow => ({
  zoneId: 1,
  tileX,
  tileY,
  facing: 'East',
  held: true,
  slotMs: 0,
  writtenAtMs: 0,
  ...o,
});

const ev = (
  kind: MoveEventKind,
  fromX: number,
  fromY: number,
  fromSlotMs: number,
  o: Partial<WatcherEvent> = {},
): WatcherEvent => ({
  kind,
  dir: 'East',
  prevDir: 'East',
  fromX,
  fromY,
  fromSlotMs,
  acceptedAtMs: fromSlotMs - 100,
  ...o,
});

const rowIn = (r: WatcherRow): WatcherInput => ({ type: 'row', row: r });
const evIn = (e: WatcherEvent): WatcherInput => ({ type: 'event', event: e });

function last<T>(xs: readonly T[]): T {
  const v = xs[xs.length - 1];
  if (v === undefined) throw new Error('empty list');
  return v;
}

type FrameExtra = Partial<Omit<WatcherFrame, 'renderTimeMs'>>;
interface Drawn {
  readonly t: number;
  readonly d: WatcherDraw;
}

/** Draws `w` at 60 Hz render times from `fromMs` up to `toMs` inclusive. */
function drawFrames(
  w: RemoteWatcher,
  fromMs: number,
  toMs: number,
  extra: FrameExtra = {},
): Drawn[] {
  const out: Drawn[] = [];
  for (let i = 0; ; i += 1) {
    const t = fromMs + (i * 1000) / 60;
    if (t > toMs) return out;
    out.push({ t, d: w.draw({ walkable: always, ...extra, renderTimeMs: t }) });
  }
}

function firstWhere(drawn: readonly Drawn[], pred: (t: number) => boolean): Drawn {
  const f = drawn.find((x) => pred(x.t));
  if (f === undefined) throw new Error('no frame matches');
  return f;
}

function moveIn(d: WatcherDraw, pred: (m: WatcherMove) => boolean, what: string): WatcherMove {
  const m = d.why.knownMoves.find(pred);
  if (m === undefined) throw new Error(`no ${what} in knownMoves`);
  return m;
}

const isStep = (m: WatcherMove, fromX: number, toX: number, y = 1): boolean =>
  m.kind === 'step' && m.fromX === fromX && m.toX === toX && m.fromY === y && m.toY === y;

/** One frame of `w` at render time `t`, every tile walkable unless `extra` says otherwise. */
const drawAt = (w: RemoteWatcher, t: number, extra: FrameExtra = {}): WatcherDraw =>
  w.draw({ walkable: always, ...extra, renderTimeMs: t });

const kindsAndSlots = (d: WatcherDraw): [string, number][] =>
  d.why.knownMoves.map((m) => [m.kind, m.slotMs]);

/** A remote on (0,0) facing East, then a held row on (1,0) dated 200, drawn at 0 and 400: the
 *  known step runs 200–400 and the implied step 1 → 2 starts at 400. */
function impliedFrom400(): RemoteWatcher {
  const w = new RemoteWatcher(OPTS);
  w.row(row(0, 0));
  w.row(row(1, 0, { slotMs: 200 }));
  drawAt(w, 0);
  drawAt(w, 400);
  return w;
}

/** A remote standing on (0,1) facing East, then a row one tile East dated 1000: the known step
 *  runs 1000–1200 on the render timeline. */
function heldStep(o: Partial<WatcherRow> = {}): RemoteWatcher {
  const w = new RemoteWatcher(OPTS);
  w.row(row(0, 1, { held: false, slotMs: 0 }));
  w.draw({ renderTimeMs: 100, walkable: always });
  w.row(row(1, 1, { slotMs: 1000, writtenAtMs: 990, ...o }));
  return w;
}

/** heldStep drawn at 60 Hz from 905 and then at 1300 exactly: the implied step 1 → 2
 *  (1200–1400) is drawn half way. */
function impliedHalfway(): { readonly w: RemoteWatcher; readonly mid: WatcherDraw } {
  const w = heldStep();
  drawFrames(w, 905, 1299);
  const mid = w.draw({ renderTimeMs: 1300, walkable: always });
  return { w, mid };
}

// --- replay harness ------------------------------------------------------------------------

interface Timed {
  readonly at: number;
  readonly input: WatcherInput;
}
interface Built {
  readonly inputs: WatcherInput[];
  readonly walls: number[];
  readonly newestRow: WatcherRow[];
}

/** The seed row, then `timed` (sorted by `at`) interleaved with frames at `hz` from `startMs` to
 *  `endMs`: an input is fed before the first frame whose wall time is at or after its `at`. */
function build(
  seed: WatcherRow,
  timed: readonly Timed[],
  startMs: number,
  endMs: number,
  hz: number,
  frameAt: (wallMs: number, i: number) => ReplayFrame,
): Built {
  const inputs: WatcherInput[] = [rowIn(seed)];
  const walls: number[] = [];
  const newestRow: WatcherRow[] = [];
  let newest = seed;
  let j = 0;
  for (let i = 0; ; i += 1) {
    const wall = startMs + (i * 1000) / hz;
    if (wall > endMs) break;
    let next = timed[j];
    while (next !== undefined && next.at <= wall) {
      inputs.push(next.input);
      if (next.input.type === 'row') newest = next.input.row;
      j += 1;
      next = timed[j];
    }
    inputs.push({ type: 'frame', frame: frameAt(wall, i) });
    walls.push(wall);
    newestRow.push(newest);
  }
  return { inputs, walls, newestRow };
}

// ============================================================================================

describe('renderTarget and RenderClock: the render time', () => {
  it('targets serverNow − Delta − 80 ms by default [wr261204-y2.21] [wr261204-y14.1]', () => {
    expect(renderTarget(5000, 40)).toBe(4880);
    expect(renderTarget(5000, 40)).toBe(renderTarget(5000, 40, INTERP_FLAT_BUFFER_MS));
  });

  it('the default target is 80 ms behind the bufferMs 0 target, for renderTarget and a RenderClock first frame [wr261204-y7.1]', () => {
    expect(renderTarget(5000, 40)).toBe(renderTarget(5000, 40, 0) - 80);
    const frame = { wallMs: 0, serverNowMs: 5000, deltaMs: 40 };
    const byDefault = new RenderClock({ stepMs: STEP_MS }).advance(frame, true);
    const noBuffer = new RenderClock({ stepMs: STEP_MS, bufferMs: 0 }).advance(frame, true);
    expect(byDefault.targetMs).toBe(noBuffer.targetMs - 80);
    expect(byDefault.renderTimeMs).toBe(noBuffer.renderTimeMs - 80);
  });

  it('a 10 ms buffer targets exactly 10 ms behind a 0 ms buffer, and the default target is s − d − 80 [wr261204-y2.21]', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: -1_000_000, max: 1_000_000 }),
        fc.integer({ min: 0, max: 200 }),
        (s, d) => {
          expect(renderTarget(s, d, 10)).toBe(renderTarget(s, d, 0) - 10);
          expect(renderTarget(s, d)).toBe(s - d - 80);
        },
      ),
    );
  });

  it('a RenderClock without bufferMs starts at serverNow − Delta − 80, with bufferMs 0 at serverNow − Delta [wr261204-y2.21] [wr261204-y14.1]', () => {
    const frame = { wallMs: 0, serverNowMs: 5000, deltaMs: 40 };
    const byDefault = new RenderClock({ stepMs: STEP_MS }).advance(frame, true);
    expect(byDefault).toEqual({ renderTimeMs: 4880, targetMs: 4880 });
    const noBuffer = new RenderClock({ stepMs: STEP_MS, bufferMs: 0 }).advance(frame, true);
    expect(noBuffer.targetMs).toBe(byDefault.targetMs + 80);
    expect(noBuffer.renderTimeMs).toBe(4960);
  });

  it('replay reports the same default and zero-buffer targets on its first frame [wr261204-y2.21]', () => {
    const inputs: WatcherInput[] = [
      rowIn(row(0, 1, { held: false })),
      { type: 'frame', frame: { wallMs: 0, serverNowMs: 5000, deltaMs: 40, walkable: always } },
    ];
    const [byDefault] = replay(OPTS, inputs);
    const [noBuffer] = replay({ ...OPTS, bufferMs: 0 }, inputs);
    expect(byDefault?.targetMs).toBe(4880);
    expect(byDefault?.why.renderTimeMs).toBe(4880);
    expect(noBuffer?.targetMs).toBe(4960);
    expect(noBuffer?.why.renderTimeMs).toBe(4960);
  });

  it('takes a forward target step over 200 ms at once and a step of exactly 200 ms at 1/0.9 [wr261204-y2.18]', () => {
    const jump = new RenderClock({ stepMs: STEP_MS });
    expect(jump.advance({ wallMs: 0, serverNowMs: 10_000, deltaMs: 50 }, true).renderTimeMs).toBe(
      9870,
    );
    // target 10171 is 201 ms past 9870 + 100.
    expect(jump.advance({ wallMs: 100, serverNowMs: 10_301, deltaMs: 50 }, true).renderTimeMs).toBe(
      10_171,
    );

    const edge = new RenderClock({ stepMs: STEP_MS });
    edge.advance({ wallMs: 0, serverNowMs: 10_000, deltaMs: 50 }, true);
    const r = edge.advance({ wallMs: 100, serverNowMs: 10_300, deltaMs: 50 }, true);
    expect(r.targetMs).toBe(10_170);
    expect(r.renderTimeMs).toBeCloseTo(9870 + 100 / 0.9, 9);
  });

  it('catches up at 1/0.9 of wall time while behind and stops exactly on the target [wr261204-y2.18]', () => {
    const clock = new RenderClock({ stepMs: STEP_MS });
    let t = clock.advance({ wallMs: 0, serverNowMs: 10_000, deltaMs: 50 }, true).renderTimeMs;
    let reached = false;
    for (let i = 1; i <= 20; i += 1) {
      const wall = i * 100;
      const r = clock.advance({ wallMs: wall, serverNowMs: wall + 10_150, deltaMs: 50 }, true);
      expect(r.renderTimeMs).toBeLessThanOrEqual(r.targetMs);
      if (r.renderTimeMs === r.targetMs) reached = true;
      else expect(r.renderTimeMs - t).toBeCloseTo(100 / 0.9, 9);
      t = r.renderTimeMs;
    }
    expect(reached).toBe(true);
  });

  it('runs at 0.9 of wall time while ahead of a target that stepped back [wr261204-y2.18]', () => {
    const clock = new RenderClock({ stepMs: STEP_MS });
    clock.advance({ wallMs: 0, serverNowMs: 10_000, deltaMs: 50 }, true);
    const r = clock.advance({ wallMs: 100, serverNowMs: 10_100, deltaMs: 150 }, true);
    expect(r.targetMs).toBe(9870);
    expect(r.renderTimeMs).toBeCloseTo(9870 + 0.9 * 100, 9);
  });

  it('holds wall speed while behind when fast is false [wr261204-y2.18]', () => {
    const clock = new RenderClock({ stepMs: STEP_MS });
    clock.advance({ wallMs: 0, serverNowMs: 10_000, deltaMs: 50 }, true);
    const r = clock.advance({ wallMs: 100, serverNowMs: 10_250, deltaMs: 50 }, false);
    expect(r.renderTimeMs).toBe(9870 + 100);
  });

  it('never decreases when the wall clock steps back [wr261204-y2.18]', () => {
    const clock = new RenderClock({ stepMs: STEP_MS });
    clock.advance({ wallMs: 0, serverNowMs: 10_000, deltaMs: 50 }, true);
    expect(clock.advance({ wallMs: -50, serverNowMs: 9950, deltaMs: 50 }, true).renderTimeMs).toBe(
      9870,
    );
  });

  it('under Delta changes of up to 200 ms a frame: never decreases, never passes its target, advances within [0.9, 1/0.9] of wall time [wr261204-y2.18]', () => {
    fc.assert(
      fc.property(
        fc.constantFrom(30, 60),
        fc.double({ min: 0, max: 1, noNaN: true }),
        fc.integer({ min: -100_000, max: 100_000 }),
        fc.array(fc.record({ change: fc.integer({ min: -200, max: 200 }), fast: fc.boolean() }), {
          minLength: 1,
          maxLength: 120,
        }),
        (hz, d0, offset, steps) => {
          const frameMs = 1000 / hz;
          const W0 = 50_000;
          const clock = new RenderClock({ stepMs: STEP_MS });
          let delta = frameMs + d0 * (200 - frameMs);
          let prev = clock.advance({ wallMs: W0, serverNowMs: W0 + offset, deltaMs: delta }, true);
          expect(prev.renderTimeMs).toBe(prev.targetMs);
          let prevWall = W0;
          for (const [i, s] of steps.entries()) {
            const wall = W0 + ((i + 1) * 1000) / hz;
            const dw = wall - prevWall;
            delta = Math.min(200, Math.max(frameMs, delta + s.change));
            const next = clock.advance(
              { wallMs: wall, serverNowMs: wall + offset, deltaMs: delta },
              s.fast,
            );
            const t = prev.renderTimeMs;
            const target = next.targetMs;
            expect(target).toBeCloseTo(wall + offset - delta - 80, 6);
            expect(next.renderTimeMs).toBeGreaterThanOrEqual(t);
            if (target - (t + dw) > 200) {
              expect(next.renderTimeMs).toBe(target);
            } else {
              if (t + dw <= target) expect(next.renderTimeMs).toBeLessThanOrEqual(target + EPS);
              else expect(next.renderTimeMs).toBeGreaterThanOrEqual(target - EPS);
              expect(next.renderTimeMs - t).toBeGreaterThanOrEqual(0.9 * dw - EPS);
              expect(next.renderTimeMs - t).toBeLessThanOrEqual(dw / 0.9 + EPS);
              if (!s.fast) expect(next.renderTimeMs - t).toBeLessThanOrEqual(dw + EPS);
            }
            prev = next;
            prevWall = wall;
          }
        },
      ),
    );
  });

  it('holds the render time at wall speed while a compressed move is on screen after Delta falls [wr261204-y2.18]', () => {
    const T0 = 10_000;
    const late = row(1, 1, { held: false, slotMs: 9800, writtenAtMs: 9800 });
    const built = build(
      row(0, 1, { held: false, slotMs: 5000, writtenAtMs: 5000 }),
      [{ at: T0 + 10_000 / 60, input: rowIn(late) }],
      T0,
      T0 + 1000,
      60,
      (wall, i) => ({
        wallMs: wall,
        serverNowMs: wall,
        deltaMs: i <= 10 ? 200 : 20,
        walkable: always,
      }),
    );
    const draws = replay(OPTS, built.inputs);
    const step = moveIn(last(draws), (m) => isStep(m, 0, 1), 'late step');
    expect(step.compressed).toBe(true);
    const start = step.startMs ?? Number.NaN;
    const end = start + (step.durationMs ?? Number.NaN);
    let insideFrames = 0;
    let caughtUp = false;
    for (let k = 1; k < draws.length; k += 1) {
      const prev = draws[k - 1];
      const cur = draws[k];
      if (prev === undefined || cur === undefined) throw new Error('missing draw');
      const dw = (built.walls[k] ?? 0) - (built.walls[k - 1] ?? 0);
      const advance = cur.why.renderTimeMs - prev.why.renderTimeMs;
      if (prev.why.renderTimeMs >= start && cur.why.renderTimeMs <= end) {
        insideFrames += 1;
        expect(advance).toBeLessThanOrEqual(dw + EPS);
        expect(Math.abs(cur.x - prev.x)).toBeLessThanOrEqual(dw / (0.9 * 200) + EPS);
      }
      if (prev.why.renderTimeMs > end + 2 * FRAME_60 && Math.abs(advance - dw / 0.9) <= EPS)
        caughtUp = true;
    }
    expect(insideFrames).toBeGreaterThan(5);
    expect(caughtUp).toBe(true);
  });

  it('through replay, a walking remote under Delta changes draws within [0.9, 1/0.9] of walking speed and never backward [wr261204-y2.18]', () => {
    fc.assert(
      fc.property(
        fc.constantFrom(30, 60),
        fc.double({ min: 0, max: 1, noNaN: true }),
        fc.array(fc.integer({ min: -200, max: 200 }), { minLength: 64, maxLength: 64 }),
        fc.array(
          fc.record({
            gap: fc.integer({ min: 200, max: 400 }),
            late: fc.integer({ min: -50, max: 250 }),
            skip: fc.boolean(),
          }),
          { minLength: 3, maxLength: 10 },
        ),
        (hz, d0, changes, steps) => {
          const frameMs = 1000 / hz;
          const T0 = 20_000;
          const timed: Timed[] = [];
          let slot = T0 + 300;
          let at = T0;
          for (const [i, s] of steps.entries()) {
            slot += s.gap;
            if (s.skip && i < steps.length - 1) continue;
            at = Math.max(at, slot + s.late);
            timed.push({ at, input: rowIn(row(i + 1, 1, { slotMs: slot, writtenAtMs: slot })) });
          }
          let delta = frameMs + d0 * (200 - frameMs);
          const built = build(
            row(0, 1, { held: false, slotMs: T0 - 1000, writtenAtMs: T0 - 1000 }),
            timed,
            T0,
            at + 1500,
            hz,
            (wall, i) => {
              if (i > 0) delta = Math.min(200, Math.max(frameMs, delta + (changes[i % 64] ?? 0)));
              return { wallMs: wall, serverNowMs: wall, deltaMs: delta, walkable: always };
            },
          );
          const draws = replay(OPTS, built.inputs);
          expect(draws).toHaveLength(built.walls.length);
          for (let k = 1; k < draws.length; k += 1) {
            const prev = draws[k - 1];
            const cur = draws[k];
            if (prev === undefined || cur === undefined) throw new Error('missing draw');
            const dw = (built.walls[k] ?? 0) - (built.walls[k - 1] ?? 0);
            const tPrev = prev.why.renderTimeMs;
            const t = cur.why.renderTimeMs;
            expect(cur.x).toBeGreaterThanOrEqual(prev.x - EPS);
            const jump = cur.targetMs - (tPrev + dw) > 200;
            if (cur.why.branch === 'place' || jump) continue;
            const dist = Math.abs(cur.x - prev.x) + Math.abs(cur.y - prev.y);
            expect(dist).toBeLessThanOrEqual(dw / (0.9 * 200) + EPS);
            const sameStep = cur.why.knownMoves.some(
              (m) =>
                m.kind === 'step' &&
                m.startMs !== null &&
                m.durationMs !== null &&
                m.startMs <= tPrev &&
                t <= m.startMs + m.durationMs,
            );
            if (sameStep) expect(dist).toBeGreaterThanOrEqual((0.9 * dw) / 200 - EPS);
          }
        },
      ),
    );
  });
});

// ============================================================================================

describe('RemoteWatcher: the schedule', () => {
  it('a step known 100 ms after its slot starts at that frame`s render time and is drawn over 180 ms [wr261204-y2.1]', () => {
    const w = new RemoteWatcher(OPTS);
    w.row(row(0, 1, { held: false, slotMs: 0 }));
    w.draw({ renderTimeMs: 100, walkable: always });
    w.draw({ renderTimeMs: 950, walkable: always });
    w.row(row(1, 1, { slotMs: 900, writtenAtMs: 890 }));
    const d = w.draw({ renderTimeMs: 1000, walkable: always });
    const step = moveIn(d, (m) => isStep(m, 0, 1), 'late step');
    expect(step.startMs).toBe(1000);
    expect(step.durationMs).toBeCloseTo(0.9 * 200, 9);
    expect(step.compressed).toBe(true);
    expect(d.x).toBe(0);
    expect(w.draw({ renderTimeMs: 1090, walkable: always }).x).toBeCloseTo(0.5, 9);
  });

  it('the next step known before its slot is drawn on its slot over the full 200 ms [wr261204-y2.1]', () => {
    const w = new RemoteWatcher(OPTS);
    w.row(row(0, 1, { held: false, slotMs: 0 }));
    w.draw({ renderTimeMs: 100, walkable: always });
    w.draw({ renderTimeMs: 950, walkable: always });
    w.row(row(1, 1, { slotMs: 900, writtenAtMs: 890 }));
    w.draw({ renderTimeMs: 1000, walkable: always });
    w.draw({ renderTimeMs: 1090, walkable: always });
    w.row(row(2, 1, { slotMs: 1200, writtenAtMs: 1100 }));
    const d = w.draw({ renderTimeMs: 1100, walkable: always });
    const next = moveIn(d, (m) => isStep(m, 1, 2), 'on-time step');
    expect(next.startMs).toBe(1200);
    expect(next.durationMs).toBe(200);
    expect(next.compressed).toBe(false);
    expect(w.draw({ renderTimeMs: 1190, walkable: always }).x).toBe(1);
    expect(w.draw({ renderTimeMs: 1300, walkable: always }).x).toBeCloseTo(1.5, 9);
  });

  it('for arbitrary straight walks: starts no move before its frame, compresses late moves to 0.9 alone, never draws over 1/0.9 of walking speed [wr261204-y2.1]', () => {
    const walkArb = fc.record({
      firstSlot: fc.integer({ min: -400, max: 600 }),
      firstLag: fc.integer({ min: 0, max: 500 }),
      steps: fc.array(
        fc.record({
          gap: fc.integer({ min: 200, max: 600 }),
          event: fc.boolean(),
          row: fc.boolean(),
          eventLag: fc.integer({ min: 0, max: 500 }),
          rowLag: fc.integer({ min: 0, max: 500 }),
        }),
        { minLength: 1, maxLength: 8 },
      ),
    });
    fc.assert(
      fc.property(walkArb, (walk) => {
        const T0 = 10_000;
        const timed: Timed[] = [];
        let slot = T0 + walk.firstSlot;
        let at = T0 + walk.firstLag;
        for (const [i, s] of walk.steps.entries()) {
          if (i > 0) slot += s.gap;
          if (s.event) {
            at += s.eventLag;
            timed.push({ at, input: evIn(ev('Move', i, 1, slot)) });
          }
          if (s.row) {
            at += s.rowLag;
            timed.push({ at, input: rowIn(row(i + 1, 1, { slotMs: slot, writtenAtMs: at })) });
          }
        }
        const built = build(
          row(0, 1, { held: false, slotMs: T0 - 1000, writtenAtMs: T0 - 1000 }),
          timed,
          T0,
          Math.max(at, slot) + 2000,
          60,
          (wall) => ({ wallMs: wall, serverNowMs: wall + 60, deltaMs: 50, walkable: always }),
        );
        const draws = replay(OPTS, built.inputs);
        expect(draws).toHaveLength(built.walls.length);
        const scheduled = new Set<string>();
        const everImplied = new Set<string>();
        for (let k = 0; k < draws.length; k += 1) {
          const cur = draws[k];
          if (cur === undefined) throw new Error('missing draw');
          const t = cur.why.renderTimeMs;
          for (const m of cur.why.knownMoves) {
            if (m.kind !== 'step') continue;
            const key = `${m.fromX},${m.fromY}>${m.toX},${m.toY}`;
            if (m.implied) everImplied.add(key);
            if (everImplied.has(key) || m.startMs === null || m.durationMs === null) continue;
            if (!scheduled.has(key)) {
              scheduled.add(key);
              expect(m.startMs).toBeGreaterThanOrEqual(t);
            }
            expect(m.startMs).toBeGreaterThanOrEqual(m.slotMs);
            if (m.startMs > m.slotMs) {
              expect(Math.abs(m.durationMs - 0.9 * 200)).toBeLessThanOrEqual(EPS);
              expect(m.compressed).toBe(true);
            } else {
              expect(m.durationMs).toBe(200);
              expect(m.compressed).toBe(false);
            }
          }
          const prev = draws[k - 1];
          if (prev === undefined || cur.why.branch === 'place') continue;
          const dw = (built.walls[k] ?? 0) - (built.walls[k - 1] ?? 0);
          const dist = Math.abs(cur.x - prev.x) + Math.abs(cur.y - prev.y);
          expect(dist).toBeLessThanOrEqual(dw / (0.9 * 200) + EPS);
        }
      }),
    );
  });
});

// ============================================================================================

describe('RemoteWatcher: the schedule at its edges', () => {
  it('a draw exactly at a step`s end stands on its tile, not moving [wr261204-y2.1]', () => {
    const w = new RemoteWatcher(OPTS);
    w.row(row(0, 0));
    w.row(row(1, 0, { held: false, slotMs: 200 }));
    drawAt(w, 0);
    const d = drawAt(w, 400);
    expect([d.why.branch, d.moving]).toEqual(['stand', false]);
    expect([d.x, d.y]).toEqual([1, 0]);
  });

  it('compressing() is true while a compressed move is unfinished and false from its end [wr261204-y2.1]', () => {
    const w = new RemoteWatcher(OPTS);
    w.row(row(0, 0));
    drawAt(w, 0);
    w.row(row(1, 0, { held: false, slotMs: 200 }));
    // Started late at 300, drawn over 0.9 × 200 = 180 ms: it ends at 480.
    drawAt(w, 300);
    expect(w.compressing()).toBe(true);
    drawAt(w, 479);
    expect(w.compressing()).toBe(true);
    drawAt(w, 480);
    expect(w.compressing()).toBe(false);
  });

  it('a render time lower than the frame before draws the position of the frame before [wr261204-y2.18]', () => {
    const w = new RemoteWatcher(OPTS);
    w.row(row(0, 0));
    w.row(row(1, 0, { held: false, slotMs: 200 }));
    drawAt(w, 0);
    const a = drawAt(w, 300);
    expect(a.x).toBe(0.5);
    const b = drawAt(w, 250);
    expect([b.x, b.y]).toEqual([a.x, a.y]);
  });

  it('why.knownMoves holds at most 4 finished moves, the newest last', () => {
    const w = new RemoteWatcher(OPTS);
    w.row(row(0, 0));
    drawAt(w, 0);
    for (let i = 1; i <= 8; i += 1) {
      w.row(row(i, 0, { held: false, slotMs: 200 * i }));
      drawAt(w, 200 * i + 5);
    }
    const d = drawAt(w, 3000);
    expect(d.why.knownMoves).toHaveLength(4);
    expect(last(d.why.knownMoves).toX).toBe(8);
  });
});

// ============================================================================================

describe('RemoteWatcher: the implied step', () => {
  it('draws one implied step at cadence from the known step`s end, 200 ms long, ending 1 tile past, and never a second [wr261204-y2.2]', () => {
    const w = heldStep();
    const drawn = drawFrames(w, 905, 3405);
    const known = moveIn(drawn[0]?.d ?? last(drawn).d, (m) => isStep(m, 0, 1), 'known step');
    expect(known.startMs).toBe(1000);
    expect(known.durationMs).toBe(200);

    const mid = firstWhere(drawn, (t) => t > 1200 && t < 1400);
    const implied = moveIn(mid.d, (m) => isStep(m, 1, 2), 'implied step');
    expect(implied.implied).toBe(true);
    expect(implied.startMs).toBe(1200);
    expect(implied.durationMs).toBe(200);
    expect(implied.compressed).toBe(false);
    expect(mid.d.x).toBeCloseTo(1 + (mid.t - 1200) / 200, 9);
    expect(mid.d.why.impliedTile).toEqual({ x: 2, y: 1 });
    expect(mid.d.why.branch).toBe('implied');

    for (const f of drawn.filter((x) => x.t > 1400)) {
      expect([f.d.x, f.d.y]).toEqual([2, 1]);
      expect(f.d.why.impliedTile).toEqual({ x: 2, y: 1 });
      expect(f.d.why.knownMoves.some((m) => m.toX > 2)).toBe(false);
    }
  });

  it.each<[string, FrameExtra]>([
    ['onto an unwalkable tile', { walkable: (x, y) => !(x === 2 && y === 1) }],
    ['off a warp tile', { isWarp: (x, y) => x === 1 && y === 1 }],
    ['past a stop bound on the known tile', { stopBound: { x: 1, y: 1 } }],
  ])('draws no implied step %s [wr261204-y2.2]', (_name, extra) => {
    const w = heldStep();
    const drawn = drawFrames(w, 905, 3405, extra);
    for (const f of drawn.filter((x) => x.t > 1200)) {
      expect([f.d.x, f.d.y]).toEqual([1, 1]);
      expect(f.d.why.impliedTile).toBeNull();
      expect(f.d.why.knownMoves.some((m) => m.implied)).toBe(false);
      expect(f.d.why.branch).toBe('stand');
    }
  });

  it.each<[string, FrameExtra]>([
    ['a warp tile behind', { isWarp: (x, y) => x === 0 && y === 1 }],
    ['a stop bound further along', { stopBound: { x: 5, y: 1 } }],
    ['a wall behind', { walkable: (x, y) => !(x === 0 && y === 1) }],
  ])('still draws the implied step beside %s [wr261204-y2.2]', (_name, extra) => {
    const w = heldStep();
    const drawn = drawFrames(w, 905, 2405, extra);
    expect([last(drawn).d.x, last(drawn).d.y]).toEqual([2, 1]);
  });

  it('draws no implied step after a pure turn [wr261204-y2.2]', () => {
    const w = new RemoteWatcher(OPTS);
    w.row(row(0, 1, { held: false, facing: 'North', slotMs: 0 }));
    w.draw({ renderTimeMs: 100, walkable: always });
    w.row(row(0, 1, { facing: 'East', slotMs: 1000, writtenAtMs: 990 }));
    const drawn = drawFrames(w, 905, 3405);
    for (const f of drawn) {
      expect([f.d.x, f.d.y]).toEqual([0, 1]);
      expect(f.d.why.impliedTile).toBeNull();
    }
    expect(last(drawn).d.facing).toBe('East');
  });

  it('draws no implied step with reduced motion and draws the newest row`s tile [wr261204-y2.2]', () => {
    const w = heldStep();
    for (const f of drawFrames(w, 905, 3405, { reduceMotion: true })) {
      expect([f.d.x, f.d.y]).toEqual([1, 1]);
      expect(f.d.moving).toBe(false);
      expect(f.d.why.impliedTile).toBeNull();
      expect(f.d.why.branch).toBe('reduced-motion');
    }
  });

  it('draws no implied step when the row is not held [wr261204-y2.2]', () => {
    const w = heldStep({ held: false });
    for (const f of drawFrames(w, 905, 3405).filter((x) => x.t > 1200)) {
      expect([f.d.x, f.d.y]).toEqual([1, 1]);
      expect(f.d.why.impliedTile).toBeNull();
    }
  });

  it('a Move event never sets held: with no held row the step it dates is followed by no implied step [wr261204-y2.2]', () => {
    const w = new RemoteWatcher(OPTS);
    w.row(row(0, 1, { held: false, slotMs: 0 }));
    w.draw({ renderTimeMs: 100, walkable: always });
    w.event(ev('Move', 0, 1, 1000));
    const drawn = drawFrames(w, 905, 3405);
    for (const f of drawn.filter((x) => x.t > 1200)) {
      expect([f.d.x, f.d.y]).toEqual([1, 1]);
      expect(f.d.why.held).toBe(false);
    }
  });

  it('a Move event after a held row is followed by one implied step [wr261204-y2.2]', () => {
    const w = new RemoteWatcher(OPTS);
    w.row(row(0, 1, { held: true, slotMs: 0 }));
    w.draw({ renderTimeMs: 100, walkable: always });
    w.event(ev('Move', 0, 1, 1000));
    expect(last(drawFrames(w, 905, 2405)).d.x).toBe(2);
  });

  it('after a withdrawal, a held row on the same tile with no new step draws no second implied step [wr261204-y2.2]', () => {
    const { w, mid } = impliedHalfway();
    expect(mid.x).toBe(1.5);
    w.row(row(1, 1, { held: false, slotMs: 1000, writtenAtMs: 1290 }));
    const back = drawFrames(w, 1300 + FRAME_60, 1599);
    const withdraw = moveIn(last(back).d, (m) => m.kind === 'withdraw', 'withdraw');
    expect(withdraw.toX).toBe(1);
    w.row(row(1, 1, { held: true, slotMs: 1000, writtenAtMs: 1590 }));
    for (const f of drawFrames(w, 1600, 3600)) {
      expect([f.d.x, f.d.y]).toEqual([1, 1]);
      expect(f.d.why.impliedTile).toBeNull();
      expect(f.d.why.knownMoves.some((m) => m.implied)).toBe(false);
    }
  });

  it('a held row on the same tile with a newer slot (a bump) withdraws the implied step before the bump [wr261204-y2.2]', () => {
    const { w } = impliedHalfway();
    w.row(row(1, 1, { held: true, slotMs: 1300, writtenAtMs: 1300 }));
    const drawn = drawFrames(w, 1300 + FRAME_60, 3300);
    const first = drawn[0]?.d ?? last(drawn).d;
    const withdraw = moveIn(first, (m) => m.kind === 'withdraw', 'withdraw');
    const bump = moveIn(first, (m) => m.kind === 'bump', 'bump');
    expect(bump.slotMs).toBe(1300);
    const withdrawEnd = (withdraw.startMs ?? Number.NaN) + (withdraw.durationMs ?? Number.NaN);
    expect(bump.startMs ?? Number.NaN).toBeGreaterThanOrEqual(withdrawEnd - EPS);
    for (const f of drawn.filter((x) => x.t > withdrawEnd + EPS)) {
      expect([f.d.x, f.d.y]).toEqual([1, 1]);
      expect(f.d.why.knownMoves.some((m) => m.implied)).toBe(false);
    }
  });

  it('a held row on the same tile with the same slot keeps the implied step [wr261204-y2.2]', () => {
    const { w } = impliedHalfway();
    w.row(row(1, 1, { held: true, slotMs: 1000, writtenAtMs: 1290 }));
    const drawn = drawFrames(w, 1300 + FRAME_60, 2300);
    expect(drawn.some((f) => f.d.why.knownMoves.some((m) => m.kind === 'withdraw'))).toBe(false);
    expect([last(drawn).d.x, last(drawn).d.y]).toEqual([2, 1]);
  });
});

// ============================================================================================

describe('RemoteWatcher: the implied step at its edges', () => {
  it('the implied step exists on the frame whose render time is exactly the known step`s end [wr261204-y2.2]', () => {
    const w = new RemoteWatcher(OPTS);
    w.row(row(0, 0));
    w.row(row(1, 0, { slotMs: 200 }));
    drawAt(w, 0);
    expect(drawAt(w, 400).why.impliedTile).toEqual({ x: 2, y: 0 });
  });

  it.each<[string, { x: number; y: number }]>([
    ['the known tile`s x only', { x: 1, y: 1 }],
    ['the known tile`s y only', { x: 0, y: 0 }],
  ])('a stop bound sharing %s does not stop the implied step [wr261204-y2.2]', (_name, stopBound) => {
    const w = new RemoteWatcher(OPTS);
    w.row(row(0, 0));
    w.row(row(1, 0, { slotMs: 200 }));
    drawAt(w, 0);
    expect(drawAt(w, 400, { stopBound }).why.impliedTile).toEqual({ x: 2, y: 0 });
  });

  it('an implied step allowed after a frame drawn at rest on the step`s end starts at this frame`s render time [wr261204-y2.2]', () => {
    const w = new RemoteWatcher(OPTS);
    w.row(row(0, 0));
    w.row(row(1, 0, { held: false, slotMs: 200 }));
    drawAt(w, 0);
    drawAt(w, 400);
    w.row(row(1, 0, { held: true, slotMs: 200 }));
    const implied = moveIn(drawAt(w, 416), (m) => m.implied, 'implied step');
    expect(isStep(implied, 1, 2, 0)).toBe(true);
    expect(implied.startMs).toBe(416);
  });

  it('standing on the unconfirmed implied tile reports branch implied [wr261204-y2.2]', () => {
    const w = impliedFrom400();
    const d = drawAt(w, 700);
    expect([d.why.branch, d.x, d.y]).toEqual(['implied', 2, 0]);
  });

  it('a held same-tile row facing another way, its slot not newer, withdraws the implied step [wr261204-y2.2]', () => {
    const w = impliedFrom400();
    expect(drawAt(w, 450).why.impliedTile).toEqual({ x: 2, y: 0 });
    w.row(row(1, 0, { facing: 'North', slotMs: 200 }));
    expect(drawAt(w, 500).why.impliedTile).toBeNull();
  });

  it('after a withdrawal, a new known step arms the implied step again [wr261204-y2.2]', () => {
    const w = impliedFrom400();
    drawAt(w, 450);
    w.row(row(1, 0, { held: false, slotMs: 200 }));
    drawAt(w, 460);
    drawAt(w, 480);
    drawAt(w, 520);
    w.row(row(2, 0, { slotMs: 600 }));
    drawAt(w, 600);
    drawAt(w, 800);
    expect(drawAt(w, 810).why.impliedTile).toEqual({ x: 3, y: 0 });
  });

  it('after a withdrawal at distance 0, a held same-tile row with the same slot starts no implied step [wr261204-y2.2]', () => {
    const w = impliedFrom400();
    w.row(row(1, 0, { held: false, slotMs: 200 }));
    drawAt(w, 410);
    w.row(row(1, 0, { held: true, slotMs: 200 }));
    drawAt(w, 500);
    drawAt(w, 600);
    const d = drawAt(w, 700);
    expect(d.why.impliedTile).toBeNull();
    expect([d.x, d.y]).toEqual([1, 0]);
  });
});

/** A remote at rest on (0,1), then a row 3 tiles East dated 400 (steps slotted 0, 200 and 400),
 *  first drawn at 1000: every step is due, 3 tiles from the drawn position. */
function dueRow(held: boolean): RemoteWatcher {
  const w = new RemoteWatcher(OPTS);
  w.row(row(0, 1, { held: false, slotMs: 0 }));
  drawAt(w, 100);
  w.row(row(3, 1, { held, slotMs: 400, writtenAtMs: 390 }));
  return w;
}

describe('RemoteWatcher: placing where due: the skipped moves are not reported, and a held walk goes on', () => {
  it('held: the placing frame reports only the implied step past the placed tile, starting on that frame [wr261204-y2.2]', () => {
    const d = drawAt(dueRow(true), 1000);
    expect(d.why.branch).toBe('place');
    expect([d.x, d.y]).toEqual([3, 1]);
    expect(d.why.knownMoves).toHaveLength(1);
    expect(d.why.knownMoves.filter((m) => !m.implied)).toEqual([]);
    const implied = d.why.knownMoves[0];
    expect(implied.implied).toBe(true);
    expect(isStep(implied, 3, 4)).toBe(true);
    expect(implied.startMs).toBe(1000);
    expect(implied.durationMs).toBe(200);
    expect(implied.compressed).toBe(false);
  });

  it('not held: the placing frame reports no move and no implied tile [wr261204-y2.2]', () => {
    const d = drawAt(dueRow(false), 1000);
    expect(d.why.branch).toBe('place');
    expect([d.x, d.y]).toEqual([3, 1]);
    expect(d.why.knownMoves).toEqual([]);
    expect(d.why.impliedTile).toBeNull();
  });

  it('held: the implied step past the placed tile starts on the placing frame and is walked over 200 ms [wr261204-y2.2]', () => {
    const w = dueRow(true);
    const d = drawAt(w, 1000);
    const implied = moveIn(d, (m) => m.implied, 'implied step');
    expect(isStep(implied, 3, 4)).toBe(true);
    expect(implied.startMs).toBe(1000);
    expect(implied.durationMs).toBe(200);
    expect(implied.compressed).toBe(false);
    expect(d.why.impliedTile).toEqual({ x: 4, y: 1 });
    const mid = drawAt(w, 1100);
    expect(mid.x).toBeCloseTo(3.5, 9);
    expect(mid.why.branch).toBe('implied');
    expect([drawAt(w, 1200).x, drawAt(w, 1400).x]).toEqual([4, 4]);
  });

  it('not held: the remote stays on the placed tile with no implied tile [wr261204-y2.2]', () => {
    const w = dueRow(false);
    for (const t of [1000, 1100, 1200, 1400]) {
      const d = drawAt(w, t);
      expect([d.x, d.y], `at ${t}`).toEqual([3, 1]);
      expect(d.why.impliedTile, `at ${t}`).toBeNull();
    }
  });
});

// ============================================================================================

describe('RemoteWatcher: change events', () => {
  it('a change event 1 tile ahead makes the step to `from` known, dated 200 ms before fromSlotMs [wr261204-y2.3]', () => {
    const w = new RemoteWatcher(OPTS);
    w.row(row(0, 1, { held: false, slotMs: 0 }));
    w.draw({ renderTimeMs: 100, walkable: always });
    w.event(ev('Turn', 1, 1, 3000, { dir: 'North' }));
    const d = w.draw({ renderTimeMs: 200, walkable: always });
    expect(moveIn(d, (m) => isStep(m, 0, 1), 'step to from').slotMs).toBe(3000 - 200);
    expect(moveIn(d, (m) => m.kind === 'turn' && m.dir === 'North', 'the change').slotMs).toBe(
      3000,
    );
    expect(d.why.branch).not.toBe('place');
  });

  it('a change event 2 tiles ahead of the known tile, 1.5 tiles from the drawn implied step, confirms it and dates the next step 200 ms before fromSlotMs [wr261204-y2.3]', () => {
    const { w, mid } = impliedHalfway();
    expect(mid.x).toBe(1.5);
    w.event(ev('Turn', 3, 1, 1500, { dir: 'North', acceptedAtMs: 1290 }));
    const drawn = drawFrames(w, 1300 + FRAME_60, 2500);
    const first = drawn[0]?.d ?? last(drawn).d;
    expect(moveIn(first, (m) => isStep(m, 2, 3), 'second step').slotMs).toBe(1500 - 200);
    const confirmed = moveIn(first, (m) => isStep(m, 1, 2), 'confirmed step');
    expect(confirmed.implied).toBe(false);
    expect(confirmed.startMs).toBe(1200);
    expect(moveIn(first, (m) => m.kind === 'turn' && m.dir === 'North', 'the change').slotMs).toBe(
      1500,
    );
    expect(first.why.impliedTile).toBeNull();
    let x = mid.x;
    for (const f of drawn) {
      expect(f.d.why.branch).not.toBe('place');
      expect(f.d.x).toBeGreaterThanOrEqual(x - EPS);
      x = f.d.x;
    }
    expect([last(drawn).d.x, last(drawn).d.y, last(drawn).d.facing]).toEqual([3, 1, 'North']);
  });

  it('the confirmed implied step takes the first back-dated slot, 400 ms before fromSlotMs [wr261204-y2.3]', () => {
    const { w } = impliedHalfway();
    w.event(ev('Turn', 3, 1, 1500, { dir: 'North', acceptedAtMs: 1290 }));
    const d = w.draw({ renderTimeMs: 1300 + FRAME_60, walkable: always });
    expect(moveIn(d, (m) => isStep(m, 1, 2), 'confirmed step').slotMs).toBe(1500 - 2 * 200);
  });

  it('a facing change before the steps, with room on the server timeline, adds a turn dated 150 ms before the first step [wr261204-y2.3]', () => {
    const w = new RemoteWatcher(OPTS);
    w.row(row(0, 1, { held: false, facing: 'North', slotMs: 2400, writtenAtMs: 2400 }));
    w.draw({ renderTimeMs: 100, walkable: always });
    w.event(ev('Turn', 1, 1, 3000, { dir: 'South' }));
    const d = w.draw({ renderTimeMs: 200, walkable: always });
    expect(moveIn(d, (m) => m.kind === 'turn' && m.dir === 'East', 'leading turn').slotMs).toBe(
      3000 - 200 - 150,
    );
    expect(moveIn(d, (m) => isStep(m, 0, 1), 'step').slotMs).toBe(2800);
  });

  it('adds no leading turn when the newest known slot ends after that date [wr261204-y2.3]', () => {
    const w = new RemoteWatcher(OPTS);
    w.row(row(0, 1, { held: false, facing: 'North', slotMs: 2700, writtenAtMs: 2700 }));
    w.draw({ renderTimeMs: 100, walkable: always });
    w.event(ev('Turn', 1, 1, 3000, { dir: 'South' }));
    const d = w.draw({ renderTimeMs: 200, walkable: always });
    expect(d.why.knownMoves.some((m) => m.kind === 'turn' && m.dir === 'East')).toBe(false);
    expect(moveIn(d, (m) => isStep(m, 0, 1), 'step').slotMs).toBe(2800);
  });

  it('an event 1 tile ahead on the implied step`s path confirms it: no backward motion, startMs unchanged [wr261204-y2.3]', () => {
    const { w, mid } = impliedHalfway();
    w.event(ev('Turn', 2, 1, 1450, { dir: 'North', acceptedAtMs: 1290 }));
    const drawn = drawFrames(w, 1300 + FRAME_60, 2500);
    const confirmed = moveIn(
      drawn[0]?.d ?? last(drawn).d,
      (m) => isStep(m, 1, 2),
      'confirmed step',
    );
    expect(confirmed.implied).toBe(false);
    expect(confirmed.startMs).toBe(1200);
    let x = mid.x;
    for (const f of drawn) {
      expect(f.d.why.knownMoves.some((m) => m.kind === 'withdraw')).toBe(false);
      expect(f.d.x).toBeGreaterThanOrEqual(x - EPS);
      x = f.d.x;
    }
    expect([last(drawn).d.x, last(drawn).d.y, last(drawn).d.facing]).toEqual([2, 1, 'North']);
  });

  it('a Move event from the known tile in the implied direction is that step: confirmed, startMs unchanged [wr261204-y2.3]', () => {
    const { w, mid } = impliedHalfway();
    w.event(ev('Move', 1, 1, 1250, { acceptedAtMs: 1290 }));
    const drawn = drawFrames(w, 1300 + FRAME_60, 1399);
    let x = mid.x;
    for (const f of drawn) {
      const step = moveIn(f.d, (m) => isStep(m, 1, 2), 'confirmed step');
      expect(step.implied).toBe(false);
      expect(step.startMs).toBe(1200);
      expect(f.d.why.impliedTile).toBeNull();
      expect(f.d.why.knownMoves.some((m) => m.kind === 'withdraw')).toBe(false);
      expect(f.d.x).toBeGreaterThanOrEqual(x - EPS);
      x = f.d.x;
    }
  });

  it.each<[string, WatcherEvent]>([
    ['a Turn', ev('Turn', 1, 1, 1400, { dir: 'North', acceptedAtMs: 1290 })],
    ['a Move in another direction', ev('Move', 1, 1, 1400, { dir: 'North', acceptedAtMs: 1290 })],
  ])('withdraws an implied step beyond `from` and starts %s at or after the withdraw`s end [wr261204-y2.3]', (_name, change) => {
    const { w, mid } = impliedHalfway();
    expect(mid.x).toBe(1.5);
    w.event(change);
    const drawn = drawFrames(w, 1300 + FRAME_60, 2500);
    const first = drawn[0]?.d ?? last(drawn).d;
    const withdraw = moveIn(first, (m) => m.kind === 'withdraw', 'withdraw');
    expect(withdraw.fromX).toBeCloseTo(1.5, 9);
    expect([withdraw.toX, withdraw.toY]).toEqual([1, 1]);
    expect(withdraw.startMs ?? Number.NaN).toBeCloseTo(1300 + FRAME_60, 6);
    const withdrawEnd = (withdraw.startMs ?? Number.NaN) + (withdraw.durationMs ?? Number.NaN);
    const changeMove = moveIn(
      first,
      (m) => m.dir === 'North' && m.kind !== 'withdraw',
      'the change',
    );
    expect(changeMove.slotMs).toBe(1400);
    expect(changeMove.startMs ?? Number.NaN).toBeGreaterThanOrEqual(withdrawEnd - EPS);
    const back = firstWhere(drawn, (t) => t > withdrawEnd + EPS);
    expect(back.d.x).toBe(1);
    expect(back.d.y).toBeLessThanOrEqual(1);
  });

  it('an event 2 tiles ahead whose steps are not due draws no placing: both steps are walked from their dates, then the change is drawn [rb-173 C2.1 due]', () => {
    const w = new RemoteWatcher(OPTS);
    w.row(row(0, 1, { held: false, slotMs: 0 }));
    w.draw({ renderTimeMs: 100, walkable: always });
    w.event(ev('Turn', 2, 1, 1000, { dir: 'North' }));
    const drawn = drawFrames(w, 205, 1400);
    const first = drawn[0]?.d ?? last(drawn).d;
    for (const [from, to, slot] of [
      [0, 1, 1000 - 400],
      [1, 2, 1000 - 200],
    ] as const) {
      const step = moveIn(first, (m) => isStep(m, from, to), `step ${from} to ${to}`);
      expect([step.slotMs, step.startMs, step.durationMs, step.compressed]).toEqual([
        slot,
        slot,
        200,
        false,
      ]);
    }
    let x = 0;
    for (const f of drawn) {
      expect(f.d.why.branch, `at ${f.t}`).not.toBe('place');
      expect(f.d.x, `x at ${f.t}`).toBeGreaterThanOrEqual(x - EPS);
      expect(f.d.facing, `facing at ${f.t}`).toBe(f.t < 1000 ? 'East' : 'North');
      x = f.d.x;
    }
    expect([last(drawn).d.x, last(drawn).d.y]).toEqual([2, 1]);
  });
});

// ============================================================================================

describe('RemoteWatcher: change events at their edges', () => {
  it('a Move whose `from` is behind the known tile places the remote on `from` [wr261204-y2.3]', () => {
    const w = new RemoteWatcher(OPTS);
    w.row(row(5, 0));
    drawAt(w, 0);
    w.event(ev('Move', 4, 0, 1000));
    const d = drawAt(w, 500);
    expect(d.why.branch).toBe('place');
    expect([d.x, d.y]).toEqual([4, 0]);
  });

  it.each<['step' | 'bump', string, boolean]>([
    ['step', 'allows', true],
    ['bump', 'refuses', false],
  ])('a Jump is a known %s when the last frame`s walkable %s the tile ahead [wr261204-y2.3]', (kind, _verb, open) => {
    const walkable = (): boolean => open;
    const w = new RemoteWatcher(OPTS);
    w.row(row(0, 0));
    drawAt(w, 0, { walkable });
    w.event(ev('Jump', 0, 0, 100));
    const d = drawAt(w, 500, { walkable });
    expect(d.why.knownMoves.map((m) => m.kind)).toEqual([kind]);
  });

  it('a Jump before any frame is a known bump [wr261204-y2.3]', () => {
    const w = new RemoteWatcher(OPTS);
    w.row(row(0, 0));
    w.event(ev('Jump', 0, 0, 100));
    expect(drawAt(w, 500).why.knownMoves.map((m) => m.kind)).toEqual(['bump']);
  });

  it('an event before the first row is ignored: no event stamp after the row; one after the row is stamped [wr261204-y2.3]', () => {
    const w = new RemoteWatcher(OPTS);
    w.event(ev('Move', 0, 0, 100));
    w.row(row(0, 0));
    const d = drawAt(w, 0);
    expect(d.why.stamps.eventFromSlotMs).toBeNull();
    expect(d.why.stamps.eventAcceptedAtMs).toBeNull();
    w.event(ev('Move', 0, 0, 100));
    expect(drawAt(w, 10).why.stamps.eventFromSlotMs).toBe(100);
  });
});

/** A remote at rest on (0,1), not held, its slot 0 long over, drawn once at 100. */
function atRest(o: Partial<WatcherRow> = {}): RemoteWatcher {
  const w = new RemoteWatcher(OPTS);
  w.row(row(0, 1, { held: false, slotMs: 0, ...o }));
  drawAt(w, 100);
  return w;
}

/** Each known step of a frame: from x, to x, slot, start, duration, compressed. */
const stepsOf = (
  d: WatcherDraw,
): [number, number, number, number | null, number | null, boolean][] =>
  d.why.knownMoves
    .filter((m) => m.kind === 'step')
    .map((m) => [m.fromX, m.toX, m.slotMs, m.startMs, m.durationMs, m.compressed]);

/** No frame is a placing or moves back West, starting from `fromX`. */
function expectWalkedEast(drawn: readonly Drawn[], fromX: number): void {
  let x = fromX;
  for (const f of drawn) {
    expect(f.d.why.branch, `at ${f.t}`).not.toBe('place');
    expect(f.d.x, `x at ${f.t}`).toBeGreaterThanOrEqual(x - EPS);
    x = f.d.x;
  }
}

describe('RemoteWatcher: an event with `from` at the known tile or ahead along prevDir', () => {
  it('a stop 2 tiles ahead first drawn with both steps due places the remote on `from` facing prevDir, no move left [rb-173 C2.1 due]', () => {
    const w = atRest({ facing: 'North' });
    w.event(ev('StopReleased', 2, 1, 1000));
    const d = drawAt(w, 1000);
    expect(d.why.branch).toBe('place');
    expect([d.x, d.y, d.facing]).toEqual([2, 1, 'East']);
    expect(d.why.knownMoves).toEqual([]);
  });

  it('a stop 2 tiles ahead first drawn 1 ms before the second step is due is not placed on that frame [rb-173 C2.1 due]', () => {
    const w = atRest();
    w.event(ev('StopReleased', 2, 1, 1000));
    const d = drawAt(w, 999);
    expect(d.why.branch).not.toBe('place');
    expect([d.x, d.y]).toEqual([0, 1]);
  });

  it('an event from a known tile 2 tiles from the drawn position, its steps not due, places nothing: the steps are walked from their dates [rb-173 C2.1 due]', () => {
    const w = atRest();
    w.row(row(2, 1, { held: false, slotMs: 2000, writtenAtMs: 1000 }));
    drawAt(w, 1005);
    w.event(ev('Turn', 2, 1, 2200, { dir: 'North' }));
    const drawn = drawFrames(w, 1010, 2600);
    expect(stepsOf(drawn[0]?.d ?? last(drawn).d)).toEqual([
      [0, 1, 1800, 1800, 200, false],
      [1, 2, 2000, 2000, 200, false],
    ]);
    expectWalkedEast(drawn, 0);
    expect([last(drawn).d.x, last(drawn).d.y, last(drawn).d.facing]).toEqual([2, 1, 'North']);
  });

  it('a withdrawal under way is drawn to its end, and the first frame from there places the remote on a due `from` 2 tiles off its line [rb-173 C2.1 due]', () => {
    const { w, mid } = impliedHalfway();
    expect(mid.x).toBe(1.5);
    w.event(ev('StopReleased', 1, -1, 1300, { dir: 'North', prevDir: 'North' }));
    const drawn = drawFrames(w, 1300 + FRAME_60, 1700);
    const withdraw = moveIn(drawn[0]?.d ?? last(drawn).d, (m) => m.kind === 'withdraw', 'withdraw');
    const end = (withdraw.startMs ?? Number.NaN) + (withdraw.durationMs ?? Number.NaN);
    expect(end).toBeCloseTo(1300 + FRAME_60 + 100, 6);
    const back = drawn.filter((f) => f.t < end - EPS);
    expect(back.length).toBeGreaterThan(3);
    let x = mid.x;
    for (const f of back) {
      expect([f.d.why.branch, f.d.y], `at ${f.t}`).toEqual(['withdraw', 1]);
      expect(f.d.x, `x at ${f.t}`).toBeLessThanOrEqual(x + EPS);
      expect(f.d.x, `x at ${f.t}`).toBeGreaterThanOrEqual(1 - EPS);
      x = f.d.x;
    }
    const landed = firstWhere(drawn, (t) => t >= end - EPS).d;
    expect(landed.why.branch).toBe('place');
    expect([landed.x, landed.y, landed.facing]).toEqual([1, -1, 'North']);
  });

  it('an event 5 tiles ahead with no step due places nothing: each step is dated 200 ms before the next, back from fromSlotMs [rb-173 C2.1 due]', () => {
    const w = atRest();
    w.event(ev('StopReleased', 5, 1, 2000));
    const drawn = drawFrames(w, 205, 2300);
    expect(stepsOf(drawn[0]?.d ?? last(drawn).d)).toEqual([
      [0, 1, 1000, 1000, 200, false],
      [1, 2, 1200, 1200, 200, false],
      [2, 3, 1400, 1400, 200, false],
      [3, 4, 1600, 1600, 200, false],
      [4, 5, 1800, 1800, 200, false],
    ]);
    expectWalkedEast(drawn, 0);
    expect([last(drawn).d.x, last(drawn).d.y]).toEqual([5, 1]);
  });

  it('an event 5 tiles ahead first drawn with 3 steps due places the remote on the third tile and walks the rest [rb-173 C2.1 due]', () => {
    const w = atRest();
    w.event(ev('StopReleased', 5, 1, 2000));
    const d = drawAt(w, 1700);
    expect(d.why.branch).toBe('place');
    expect([d.x, d.y]).toEqual([3, 1]);
    // The step slotted 1600 is drawn 1700–1880, the one slotted 1800 after it, 1880–2060.
    for (const [t, x] of [
      [1790, 3.5],
      [1970, 4.5],
      [2100, 5],
    ] as const) {
      const f = drawAt(w, t);
      expect(f.why.branch, `at ${t}`).not.toBe('place');
      expect(f.x, `x at ${t}`).toBeCloseTo(x, 9);
    }
  });

  it('an event 3 tiles ahead of the known tile confirms the implied step and places nothing while its steps are not due [rb-173 C2.1 due]', () => {
    const { w, mid } = impliedHalfway();
    expect(mid.x).toBe(1.5);
    w.event(ev('Turn', 4, 1, 1800, { dir: 'North' }));
    const drawn = drawFrames(w, 1300 + FRAME_60, 2200);
    const first = drawn[0]?.d ?? last(drawn).d;
    const confirmed = moveIn(first, (m) => isStep(m, 1, 2), 'confirmed step');
    expect([confirmed.implied, confirmed.startMs]).toEqual([false, 1200]);
    expect(moveIn(first, (m) => isStep(m, 2, 3), 'second step').startMs).toBe(1400);
    expect(moveIn(first, (m) => isStep(m, 3, 4), 'third step').startMs).toBe(1600);
    expectWalkedEast(drawn, mid.x);
    expect([last(drawn).d.x, last(drawn).d.y, last(drawn).d.facing]).toEqual([4, 1, 'North']);
  });
});

describe('RemoteWatcher: the moves left after a placing where due', () => {
  it.each<['Move' | 'Turn', number, number]>([
    ['Move', 0.9 * STEP_MS, 1],
    ['Turn', 0.9 * TURN_MS, 0],
  ])('a %s after two due steps starts on the frame that places the remote at the end of a withdrawal [rb-173 C2.1 due]', (kind, durationMs, tiles) => {
    const { w } = impliedHalfway();
    w.event(ev(kind, 1, -1, 1300, { dir: 'East', prevDir: 'North' }));
    const drawn = drawFrames(w, 1300 + FRAME_60, 1500);
    const i = drawn.findIndex((f) => f.d.why.branch === 'place');
    const placed = drawn[i];
    const next = drawn[i + 1];
    if (placed === undefined || next === undefined) throw new Error('no placing frame');
    // The withdrawal is drawn for 100 ms from the first frame.
    expect(placed.t).toBeCloseTo(1300 + FRAME_60 + 100, 6);
    expect([placed.d.x, placed.d.y]).toEqual([1, -1]);
    const change = moveIn(placed.d, (m) => m.slotMs === 1300, 'the change');
    expect(change.startMs ?? Number.NaN).toBeCloseTo(placed.t, 6);
    expect(change.durationMs ?? Number.NaN).toBeCloseTo(durationMs, 9);
    expect(change.compressed).toBe(true);
    expect([next.d.y, next.d.facing, next.d.why.branch]).toEqual([-1, 'East', 'known']);
    expect(next.d.x).toBeCloseTo(1 + (tiles * FRAME_60) / durationMs, 6);
  });

  it('a row`s step left by a later frame`s placing starts on that frame, not behind the skipped steps [rb-173 C2.1 due]', () => {
    const w = atRest();
    w.row(row(3, 1, { held: false, slotMs: 1000, writtenAtMs: 990 }));
    // At 999 one step (slotted 600) is due; from 1000 the second (slotted 800) is too.
    expect(drawAt(w, 999).why.branch).not.toBe('place');
    const d = drawAt(w, 1010);
    expect(d.why.branch).toBe('place');
    expect([d.x, d.y]).toEqual([2, 1]);
    const left = moveIn(d, (m) => isStep(m, 2, 3), 'step 2 to 3');
    expect([left.startMs, left.compressed]).toEqual([1010, true]);
    expect(left.durationMs ?? Number.NaN).toBeCloseTo(0.9 * STEP_MS, 9);
    expect(drawAt(w, 1100).x).toBeCloseTo(2.5, 9);
  });

  it('a step left by a placing before its slot is walked on its slot over the full 200 ms [rb-173 C2.1 due]', () => {
    const w = atRest();
    w.row(row(2, 1, { held: false, slotMs: 800, writtenAtMs: 790 }));
    w.row(row(3, 1, { held: false, slotMs: 1300, writtenAtMs: 990 }));
    // Behind the two late steps, the third would start at 1359.
    expect(drawAt(w, 999).why.branch).not.toBe('place');
    const d = drawAt(w, 1010);
    expect(d.why.branch).toBe('place');
    expect([d.x, d.y]).toEqual([2, 1]);
    expect(stepsOf(d)).toEqual([[2, 3, 1300, 1300, 200, false]]);
    expect(drawAt(w, 1290).x).toBe(2);
    expect(drawAt(w, 1400).x).toBeCloseTo(2.5, 9);
  });

  it('a step and a turn left by a placing before their slots both start on their slots, over their full durations [rb-173 C2.1 due]', () => {
    const w = atRest();
    w.row(row(2, 1, { held: false, slotMs: 800, writtenAtMs: 790 }));
    w.row(row(3, 1, { held: false, slotMs: 1300, writtenAtMs: 990 }));
    w.row(row(3, 1, { held: false, facing: 'North', slotMs: 1500, writtenAtMs: 995 }));
    // Behind the two late steps, the third would start at 1359 and the turn at 1539.
    expect(drawAt(w, 999).why.branch).not.toBe('place');
    const d = drawAt(w, 1010);
    expect(d.why.branch).toBe('place');
    expect([d.x, d.y]).toEqual([2, 1]);
    expect(stepsOf(d)).toEqual([[2, 3, 1300, 1300, STEP_MS, false]]);
    const turn = moveIn(d, (m) => m.kind === 'turn', 'turn');
    expect([turn.dir, turn.slotMs, turn.startMs, turn.durationMs, turn.compressed]).toEqual([
      'North',
      1500,
      1500,
      TURN_MS,
      false,
    ]);
  });

  it('the first frame after a gap places a remote whose scheduled steps end 2 tiles from its due tile, though the frame before drew it on that tile [rb-173 C2.1 due]', () => {
    const w = new RemoteWatcher(OPTS);
    w.row(row(0, 0, { held: false, slotMs: 0 }));
    drawAt(w, 100);
    w.event(ev('Move', 0, 0, 600));
    w.row(row(2, 0, { held: true, slotMs: 800, writtenAtMs: 810 }));
    const before = drawAt(w, 500);
    expect([before.x, before.y]).toEqual([0, 0]);
    expect(stepsOf(before)).toEqual([
      [0, 1, 600, 600, STEP_MS, false],
      [1, 2, 800, 800, STEP_MS, false],
    ]);
    // No frame until 3000: the walk East ends on (2,0), and a walk back West ends on (0,0) at 1950.
    w.event(ev('StopReleased', 2, 0, 1000));
    w.event(ev('Turn', 2, 0, 1400, { dir: 'West' }));
    w.event(ev('Move', 2, 0, 1550, { dir: 'West', prevDir: 'West' }));
    w.event(ev('StopReleased', 0, 0, 1950, { dir: 'West', prevDir: 'West' }));
    const d = drawAt(w, 3000);
    expect([d.x, d.y, d.facing, d.why.branch]).toEqual([0, 0, 'West', 'place']);
    expect(d.why.knownMoves).toEqual([]);
    for (const f of drawFrames(w, 3000 + FRAME_60, 3600)) {
      expect([f.d.x, f.d.y], `at ${f.t}`).toEqual([0, 0]);
      expect(f.d.why.branch, `at ${f.t}`).not.toBe('place');
    }
  });
});

describe('RemoteWatcher: an event with `from` behind the known tile or off the line of prevDir', () => {
  it.each<[string, number, number]>([
    ['1 tile behind the known tile', 4, 1],
    ['3 tiles behind the known tile', 2, 1],
    ['1 tile from the known tile, perpendicular to prevDir', 5, 2],
    ['diagonal to the known tile', 6, 2],
  ])('a `from` %s, dated far ahead, places the remote on it on the next frame, facing prevDir [rb-173 C2.1 at once]', (_name, fromX, fromY) => {
    const w = new RemoteWatcher(OPTS);
    w.row(row(5, 1, { held: false, facing: 'North', slotMs: 0 }));
    drawAt(w, 100);
    w.event(ev('Turn', fromX, fromY, 5000, { dir: 'South' }));
    const d = drawAt(w, 200);
    expect(d.why.branch).toBe('place');
    expect([d.x, d.y, d.facing]).toEqual([fromX, fromY, 'East']);
    expect(kindsAndSlots(d)).toEqual([['turn', 5000]]);
  });

  it('a `from` behind the known tile and 1 tile ahead of the drawn position places the remote on it on the next frame [rb-173 C2.1 at once]', () => {
    const w = atRest();
    w.row(row(2, 1, { held: false, slotMs: 2000, writtenAtMs: 1000 }));
    expect(drawAt(w, 1005).x).toBe(0);
    w.event(ev('Turn', 1, 1, 5000, { dir: 'South' }));
    const d = drawAt(w, 1010);
    expect(d.why.branch).toBe('place');
    expect([d.x, d.y, d.facing]).toEqual([1, 1, 'East']);
    expect(kindsAndSlots(d)).toEqual([['turn', 5000]]);
  });
});

/** What an ignored event must leave as it was. */
const drawnState = (d: WatcherDraw) => ({
  x: d.x,
  y: d.y,
  facing: d.facing,
  held: d.why.held,
  knownMoves: d.why.knownMoves,
});
const EVENT_KINDS: readonly MoveEventKind[] = ['Move', 'Turn', 'Bump', 'Jump', 'StopReleased'];

describe('RemoteWatcher: an event with a direction that is not a compass direction', () => {
  it.each(
    EVENT_KINDS,
  )('a %s event with dir Up is ignored: no throw, and the position, moves and held are as without it [wr261204-y2.3]', (kind) => {
    const plain = impliedHalfway();
    const probed = impliedHalfway();
    const bad = ev(kind, 1, 1, 1400, { dir: 'Up' as never, acceptedAtMs: 1290 });
    expect(() => probed.w.event(bad)).not.toThrow();
    const got: WatcherDraw[] = [];
    expect(() => got.push(drawAt(probed.w, 1350))).not.toThrow();
    expect(got.map(drawnState)).toEqual([drawnState(drawAt(plain.w, 1350))]);
  });

  it.each(
    EVENT_KINDS,
  )('the same %s event with dir North changes what is drawn [wr261204-y2.3]', (kind) => {
    const plain = impliedHalfway();
    const probed = impliedHalfway();
    probed.w.event(ev(kind, 1, 1, 1400, { dir: 'North', acceptedAtMs: 1290 }));
    expect(drawnState(drawAt(probed.w, 1350))).not.toEqual(drawnState(drawAt(plain.w, 1350)));
  });
});

// ============================================================================================

describe('RemoteWatcher: stops and withdrawals', () => {
  it.each([
    'StopReleased',
    'StopLock',
    'StopWarp',
    'StopEncounter',
  ] as const)('a %s event with `from` ahead is drawn to `from` and stands there, held false [wr261204-y2.4]', (kind) => {
    const w = heldStep();
    drawFrames(w, 905, 1104);
    w.event(ev(kind, 2, 1, 1400, { acceptedAtMs: 1100 }));
    const drawn = drawFrames(w, 1105, 3405);
    let x = 0;
    for (const f of drawn) {
      expect(f.d.x).toBeGreaterThanOrEqual(x - EPS);
      x = f.d.x;
      expect(f.d.why.knownMoves.some((m) => m.implied)).toBe(false);
    }
    for (const f of drawn.filter((y) => y.t > 1400)) {
      expect([f.d.x, f.d.y]).toEqual([2, 1]);
      expect(f.d.why.impliedTile).toBeNull();
    }
    expect(last(drawn).d.why.held).toBe(false);
    expect(last(drawn).d.why.heldSetBy).toBe(kind);
  });

  it.each<[string, (w: RemoteWatcher) => void, string]>([
    [
      'a stop event',
      (w) => w.event(ev('StopReleased', 1, 1, 1200, { acceptedAtMs: 1290 })),
      'StopReleased',
    ],
    [
      'a row with held false',
      (w) => w.row(row(1, 1, { held: false, slotMs: 1000, writtenAtMs: 1290 })),
      'row',
    ],
  ])('%s after the implied step began withdraws it at walking speed [wr261204-y2.4]', (_name, trigger, setBy) => {
    const { w, mid } = impliedHalfway();
    expect(mid.x).toBe(1.5);
    trigger(w);
    const drawn = drawFrames(w, 1300 + FRAME_60, 3300);
    const first = drawn[0]?.d ?? last(drawn).d;
    const withdraw = moveIn(first, (m) => m.kind === 'withdraw', 'withdraw');
    expect(withdraw.startMs ?? Number.NaN).toBeCloseTo(1300 + FRAME_60, 6);
    expect(withdraw.durationMs ?? Number.NaN).toBeCloseTo(0.5 * 200, 6);
    const end = (withdraw.startMs ?? Number.NaN) + (withdraw.durationMs ?? Number.NaN);
    let prev: Drawn = { t: 1300, d: mid };
    for (const f of drawn) {
      expect(f.d.x).toBeGreaterThanOrEqual(1 - EPS);
      expect(prev.d.x - f.d.x).toBeLessThanOrEqual((f.t - prev.t) / 200 + EPS);
      if (f.t > end + EPS) expect([f.d.x, f.d.y]).toEqual([1, 1]);
      prev = f;
    }
    expect(last(drawn).d.why.held).toBe(false);
    expect(last(drawn).d.why.heldSetBy).toBe(setBy);
  });

  it('a stop for a remote at rest on `from` changes nothing drawn [wr261204-y2.4]', () => {
    const run = (
      withStop: boolean,
    ): { x: number; y: number; facing: WasmDirection; moving: boolean }[] => {
      const w = heldStep({ held: false });
      const a = drawFrames(w, 905, 1600);
      if (withStop) w.event(ev('StopReleased', 1, 1, 1200, { acceptedAtMs: 1500 }));
      const b = drawFrames(w, 1605, 3005);
      return [...a, ...b].map((f) => ({
        x: f.d.x,
        y: f.d.y,
        facing: f.d.facing,
        moving: f.d.moving,
      }));
    };
    expect(run(true)).toEqual(run(false));
  });

  it.each<[string, readonly WatcherInput[]]>([
    [
      'a release row',
      [
        evIn(ev('Turn', 0, 1, 1000, { prevDir: 'North' })),
        rowIn(row(0, 1, { held: false, slotMs: 1000, writtenAtMs: 1010 })),
      ],
    ],
    [
      'a held row then a release row',
      [
        evIn(ev('Turn', 0, 1, 1000, { prevDir: 'North' })),
        rowIn(row(0, 1, { held: true, slotMs: 1000, writtenAtMs: 1010 })),
        rowIn(row(0, 1, { held: false, slotMs: 1000, writtenAtMs: 1210 })),
      ],
    ],
  ])('a tap-turn followed by %s draws no movement [wr261204-y2.4]', (_name, stream) => {
    const w = new RemoteWatcher(OPTS);
    w.row(row(0, 1, { held: false, facing: 'North', slotMs: 0 }));
    w.draw({ renderTimeMs: 100, walkable: always });
    const drawn: Drawn[] = [];
    let t0 = 905;
    for (const input of stream) {
      if (input.type === 'row') w.row(input.row);
      if (input.type === 'event') w.event(input.event);
      drawn.push(...drawFrames(w, t0, t0 + 190));
      t0 += 200;
    }
    drawn.push(...drawFrames(w, t0, 3005));
    for (const f of drawn) expect([f.d.x, f.d.y]).toEqual([0, 1]);
    expect(last(drawn).d.facing).toBe('East');
  });
});

// ============================================================================================

describe('RemoteWatcher: a held walk onto the predicted stop', () => {
  /** The tile the server starts a wild battle on: one past heldStep's known step. */
  const BOUND = { x: 2, y: 1 } as const;
  const bounded: FrameExtra = { stopBound: BOUND };

  /** heldStep drawn with the bound up to 1299, then the row that makes the bound tile known,
   *  still held. */
  function onTheBound(extra: FrameExtra): { readonly w: RemoteWatcher; readonly early: Drawn[] } {
    const w = heldStep();
    const early = drawFrames(w, 905, 1299, extra);
    w.row(row(BOUND.x, BOUND.y, { held: true, slotMs: 1200, writtenAtMs: 1290 }));
    return { w, early };
  }

  // One tile short of the bound, the implied step onto the bound tile is drawn.
  it('draws the implied step onto the bound tile while the known tile is one short [wr261204-m.4]', () => {
    const w = heldStep();
    const drawn = drawFrames(w, 905, 1399, bounded);
    const mid = firstWhere(drawn, (t) => t > 1250 && t < 1400);
    expect(mid.d.why.impliedTile).toEqual({ x: 2, y: 1 });
    expect(mid.d.why.branch).toBe('implied');
    expect(mid.d.x).toBeCloseTo(1 + (mid.t - 1200) / 200, 9);
  });

  // With the bound tile known and the row still held, no implied step leaves it for 600 ms+.
  it('draws no implied step from the bound tile while the row stays held [wr261204-m.4]', () => {
    const { w } = onTheBound(bounded);
    const drawn = drawFrames(w, 1300 + FRAME_60, 2100, bounded);
    expect(last(drawn).t - (drawn[0]?.t ?? Number.NaN)).toBeGreaterThanOrEqual(600);
    expect(Math.max(...drawn.map((f) => f.d.x))).toBe(2);
    for (const f of drawn) {
      expect(f.d.why.impliedTile, `no implied tile at ${f.t}`).toBeNull();
      expect(f.d.why.held).toBe(true);
    }
    expect([last(drawn).d.x, last(drawn).d.y]).toEqual([2, 1]);
  });

  // Control: the same rows without the bound draw the implied step past the bound tile.
  it('draws the implied step past that tile without the bound [wr261204-m.4]', () => {
    const { w } = onTheBound({});
    const drawn = drawFrames(w, 1300 + FRAME_60, 2100);
    expect([last(drawn).d.x, last(drawn).d.y]).toEqual([3, 1]);
    expect(last(drawn).d.why.impliedTile).toEqual({ x: 3, y: 1 });
  });

  // The encounter stop from the bound tile leaves the remote standing there, never withdrawn.
  it('a StopEncounter from the bound tile leaves the remote there with no withdrawal [wr261204-m.4]', () => {
    const { w, early } = onTheBound(bounded);
    const held = drawFrames(w, 1300 + FRAME_60, 1700, bounded);
    w.event(ev('StopEncounter', BOUND.x, BOUND.y, 1400, { acceptedAtMs: 1390 }));
    const after = drawFrames(w, 1700 + FRAME_60, 2700, bounded);
    for (const f of [...early, ...held, ...after]) {
      expect(
        f.d.why.knownMoves.some((m) => m.kind === 'withdraw'),
        `withdraw at ${f.t}`,
      ).toBe(false);
      expect(f.d.why.branch, `branch at ${f.t}`).not.toBe('withdraw');
    }
    for (const f of after) {
      expect([f.d.x, f.d.y], `on the bound tile at ${f.t}`).toEqual([2, 1]);
      expect(f.d.why.impliedTile).toBeNull();
    }
    expect(last(after).d.why.held).toBe(false);
    expect(last(after).d.why.heldSetBy).toBe('StopEncounter');
  });
});

// ============================================================================================

describe('RemoteWatcher: a withdrawal in progress', () => {
  it('a frame mid-withdraw reports branch withdraw and moving [wr261204-y2.4]', () => {
    const w = impliedFrom400();
    expect(drawAt(w, 500).x).toBe(1.5);
    w.row(row(1, 0, { held: false, slotMs: 200 }));
    drawAt(w, 510);
    const d = drawAt(w, 550);
    expect([d.why.branch, d.moving]).toEqual(['withdraw', true]);
  });
});

// ============================================================================================

describe('RemoteWatcher: rows ahead of the known tile', () => {
  it.each([
    2, 3,
  ])('a row %i tiles ahead dates the steps before it 200 ms apart and walks each on its slot [wr261204-y2.19]', (k) => {
    const w = new RemoteWatcher(OPTS);
    w.row(row(0, 1, { held: false, slotMs: 0 }));
    w.draw({ renderTimeMs: 100, walkable: always });
    w.row(row(k, 1, { held: false, slotMs: 2000, writtenAtMs: 1000 }));
    const d = w.draw({ renderTimeMs: 1005, walkable: always });
    expect(d.why.branch).not.toBe('place');
    for (let i = 0; i < k; i += 1) {
      const step = moveIn(d, (m) => isStep(m, i, i + 1), `step ${i}`);
      const slot = 2000 - 200 * (k - 1 - i);
      expect(step.slotMs).toBe(slot);
      expect(step.startMs).toBe(slot);
      expect(step.durationMs).toBe(200);
      expect(step.compressed).toBe(false);
    }
    for (let i = 0; i < k; i += 1) {
      const midStep = w.draw({ renderTimeMs: 2000 - 200 * (k - 1 - i) + 100, walkable: always });
      expect(midStep.why.branch).not.toBe('place');
      expect(midStep.x).toBeCloseTo(i + 0.5, 9);
    }
    expect(w.draw({ renderTimeMs: 2300, walkable: always }).x).toBe(k);
  });

  it('a row whose back-dated steps are all due 2 tiles ahead places the remote; due includes slot + 200 equal to the render time [wr261204-y2.19]', () => {
    const w = new RemoteWatcher(OPTS);
    w.row(row(0, 1, { held: false, slotMs: 0 }));
    w.draw({ renderTimeMs: 100, walkable: always });
    w.row(row(2, 1, { held: false, slotMs: 1000, writtenAtMs: 900 }));
    const d = w.draw({ renderTimeMs: 1000 + 200, walkable: always });
    expect(d.why.branch).toBe('place');
    expect([d.x, d.y]).toEqual([2, 1]);
  });

  it('a row whose last step falls due 1 ms later walks from the drawn tile instead [wr261204-y2.19]', () => {
    const w = new RemoteWatcher(OPTS);
    w.row(row(0, 1, { held: false, slotMs: 0 }));
    w.draw({ renderTimeMs: 100, walkable: always });
    w.row(row(2, 1, { held: false, slotMs: 1000, writtenAtMs: 900 }));
    const d = w.draw({ renderTimeMs: 1199, walkable: always });
    expect(d.why.branch).not.toBe('place');
    expect([d.x, d.y]).toEqual([0, 1]);
  });

  it('a row 3 tiles ahead with two steps due places on the last due tile and walks the rest [wr261204-y2.19]', () => {
    const w = new RemoteWatcher(OPTS);
    w.row(row(0, 1, { held: false, slotMs: 0 }));
    w.draw({ renderTimeMs: 100, walkable: always });
    w.row(row(3, 1, { held: false, slotMs: 1000, writtenAtMs: 900 }));
    const d = w.draw({ renderTimeMs: 1050, walkable: always });
    expect(d.why.branch).toBe('place');
    expect([d.x, d.y]).toEqual([2, 1]);
    const rest = moveIn(d, (m) => isStep(m, 2, 3), 'remaining step');
    expect(rest.startMs).toBe(1050);
    expect(rest.compressed).toBe(true);
    expect(w.draw({ renderTimeMs: 1300, walkable: always }).x).toBe(3);
  });

  it.each<[string, WatcherRow]>([
    ['off the walk (diagonal)', row(1, 2, { facing: 'South', slotMs: 5000, writtenAtMs: 900 })],
    ['4 tiles ahead', row(4, 1, { facing: 'South', slotMs: 5000, writtenAtMs: 900 })],
  ])('a row %s places the remote on its tile [wr261204-y2.19]', (_name, r) => {
    const w = new RemoteWatcher(OPTS);
    w.row(row(0, 1, { held: false, slotMs: 0 }));
    w.draw({ renderTimeMs: 100, walkable: always });
    w.row(r);
    const d = w.draw({ renderTimeMs: 1000, walkable: always });
    expect(d.why.branch).toBe('place');
    expect([d.x, d.y, d.facing]).toEqual([r.tileX, r.tileY, 'South']);
  });
});

// ============================================================================================

describe('RemoteWatcher: rows ahead at their edges', () => {
  it.each<[number, number, [string, number][]]>([
    [
      1,
      400,
      [
        ['step', 200],
        ['turn', 400],
      ],
    ],
    [
      2,
      1000,
      [
        ['step', 600],
        ['step', 800],
        ['turn', 1000],
      ],
    ],
  ])('a row %i tile(s) ahead facing another way dates its last step 200 ms before the row`s slot %i and the turn on it [wr261204-y2.19]', (k, slot, want) => {
    const w = new RemoteWatcher(OPTS);
    w.row(row(0, 0));
    drawAt(w, 0);
    w.row(row(k, 0, { facing: 'North', held: false, slotMs: slot }));
    expect(kindsAndSlots(drawAt(w, 10))).toEqual(want);
  });

  it.each<[number, [string, number][]]>([
    [
      350,
      [
        ['turn', 200],
        ['step', 350],
      ],
    ],
    [349, [['step', 349]]],
  ])('a row turning before its step dated %i: the leading turn is added only when the newest slot ends at or before 150 ms before the step [wr261204-y2.19]', (slot, want) => {
    // The first row's slot 0 ends at 200.
    const w = new RemoteWatcher(OPTS);
    w.row(row(0, 0));
    drawAt(w, 0);
    w.row(row(0, 1, { facing: 'South', held: false, slotMs: slot }));
    expect(kindsAndSlots(drawAt(w, 10))).toEqual(want);
  });

  it('a placing moves the drawn position to the placed tile at once: a step due before the next frame is walked from there [wr261204-y2.19]', () => {
    const w = new RemoteWatcher(OPTS);
    w.row(row(0, 1, { held: false, slotMs: 0 }));
    drawAt(w, 100);
    w.row(row(9, 1, { held: false, slotMs: 1000, writtenAtMs: 990 }));
    // Before any frame: one tile on from the placed tile, due at 1200 + 200 <= 1500.
    w.row(row(10, 1, { held: false, slotMs: 1200, writtenAtMs: 1190 }));
    const d = drawAt(w, 1500);
    expect([d.x, d.y]).toEqual([9, 1]);
    const step = moveIn(d, (m) => isStep(m, 9, 10), 'step 9 to 10');
    expect(step.startMs).toBe(1500);
    expect(step.durationMs).toBeCloseTo(0.9 * 200, 9);
    expect(step.compressed).toBe(true);
    expect(drawAt(w, 1590).x).toBeCloseTo(9.5, 9);
  });
});

// ============================================================================================

describe('replay', () => {
  it('reproduces every drawn position of a run driven by hand [wr261204-y2.5]', () => {
    const T0 = 10_000;
    const timed: Timed[] = [
      { at: 10_100, input: rowIn(row(1, 1, { slotMs: 10_150, writtenAtMs: 10_090 })) },
      { at: 10_300, input: rowIn(row(2, 1, { slotMs: 10_350, writtenAtMs: 10_290 })) },
      { at: 10_500, input: evIn(ev('Move', 2, 1, 10_550)) },
      { at: 10_900, input: evIn(ev('Turn', 4, 1, 10_950, { dir: 'South' })) },
      {
        at: 11_100,
        input: rowIn(row(4, 1, { facing: 'South', slotMs: 10_950, writtenAtMs: 11_090 })),
      },
      { at: 11_300, input: evIn(ev('Move', 4, 1, 11_350, { dir: 'South' })) },
      {
        at: 11_500,
        input: rowIn(row(4, 2, { facing: 'South', slotMs: 11_350, writtenAtMs: 11_490 })),
      },
      {
        at: 11_900,
        input: evIn(ev('StopReleased', 4, 3, 11_950, { dir: 'South', prevDir: 'South' })),
      },
      {
        at: 12_100,
        input: rowIn(
          row(4, 3, { facing: 'South', held: false, slotMs: 11_750, writtenAtMs: 12_090 }),
        ),
      },
      {
        at: 12_500,
        input: rowIn(row(4, 3, { facing: 'West', slotMs: 12_550, writtenAtMs: 12_490 })),
      },
      {
        at: 12_700,
        input: rowIn(
          row(4, 3, { facing: 'West', held: false, slotMs: 12_550, writtenAtMs: 12_690 }),
        ),
      },
    ];
    const built = build(
      row(0, 1, { held: false, slotMs: 9000, writtenAtMs: 9000 }),
      timed,
      T0,
      13_600,
      60,
      (wall, i) => ({
        wallMs: wall,
        serverNowMs: wall + 100,
        deltaMs: 20 + ((i * 37) % 120),
        walkable: (x, y) => !(x === 6 && y === 3),
        isWarp: (x, y) => x === 9 && y === 9,
        stopBound: { x: 4, y: 3 },
        reduceMotion: i >= 200 && i < 203,
      }),
    );

    const clock = new RenderClock({ stepMs: STEP_MS });
    const watcher = new RemoteWatcher(OPTS);
    const recorded: { x: number; y: number; facing: WasmDirection }[] = [];
    for (const input of built.inputs) {
      if (input.type === 'row') watcher.row(input.row);
      else if (input.type === 'event') watcher.event(input.event);
      else {
        const { wallMs, serverNowMs, deltaMs, ...frame } = input.frame;
        const { renderTimeMs } = clock.advance(
          { wallMs, serverNowMs, deltaMs },
          !watcher.compressing(),
        );
        const d = watcher.draw({ ...frame, renderTimeMs });
        recorded.push({ x: d.x, y: d.y, facing: d.facing });
      }
    }
    expect(new Set(recorded.map((r) => r.x)).size).toBeGreaterThan(10);
    expect(replay(OPTS, built.inputs).map((d) => ({ x: d.x, y: d.y, facing: d.facing }))).toEqual(
      recorded,
    );
  });

  it('with every event dropped, a walker`s rows are never overrun by more than 1 tile and the remote comes to rest on the newest row [wr261204-y2.5]', () => {
    const lagArb = fc.integer({ min: -100, max: 300 });
    const gapArb = fc.integer({ min: 0, max: 300 });
    const actArb = fc.oneof(
      fc.record({
        kind: fc.constant('step' as const),
        dir: fc.constantFrom<'East' | 'South'>('East', 'South'),
        tiles: fc.integer({ min: 1, max: 3 }),
        gap: gapArb,
        held: fc.boolean(),
        lag: lagArb,
      }),
      fc.record({
        kind: fc.constant('turn' as const),
        facing: fc.constantFrom<WasmDirection>('North', 'South', 'East', 'West'),
        gap: gapArb,
        held: fc.boolean(),
        lag: lagArb,
      }),
      fc.record({
        kind: fc.constant('bump' as const),
        gap: gapArb,
        held: fc.boolean(),
        lag: lagArb,
      }),
      fc.record({ kind: fc.constant('toggle' as const), lag: lagArb }),
    );
    fc.assert(
      fc.property(fc.array(actArb, { minLength: 1, maxLength: 12 }), (acts) => {
        const T0 = 10_000;
        let x = 5;
        let y = 5;
        let facing: WasmDirection = 'East';
        let slot = T0;
        let held = false;
        let at = T0;
        const timed: Timed[] = [];
        for (const act of acts) {
          if (act.kind === 'step') {
            slot += 200 * act.tiles + act.gap;
            x += UNIT[act.dir].x * act.tiles;
            y += UNIT[act.dir].y * act.tiles;
            facing = act.dir;
            held = act.held;
          } else if (act.kind === 'turn') {
            slot += 150 + act.gap;
            facing = act.facing;
            held = act.held;
          } else if (act.kind === 'bump') {
            slot += 200 + act.gap;
            held = act.held;
          } else {
            held = !held;
          }
          at = Math.max(at, slot + act.lag);
          timed.push({
            at,
            input: rowIn(row(x, y, { facing, held, slotMs: slot, writtenAtMs: slot })),
          });
        }
        const built = build(
          row(5, 5, { held: false, slotMs: T0 - 1000, writtenAtMs: T0 - 1000 }),
          timed,
          T0,
          at + 2000,
          60,
          (wall) => ({ wallMs: wall, serverNowMs: wall + 60, deltaMs: 50, walkable: always }),
        );
        const draws = replay(OPTS, built.inputs);
        expect(draws).toHaveLength(built.walls.length);
        for (const [k, d] of draws.entries()) {
          const r = built.newestRow[k];
          if (r === undefined) throw new Error('missing row');
          expect(d.x + d.y).toBeLessThanOrEqual(r.tileX + r.tileY + 1 + EPS);
        }
        const r = last(built.newestRow);
        const d = last(draws);
        if (!r.held) {
          expect([d.x, d.y]).toEqual([r.tileX, r.tileY]);
        } else {
          const u = UNIT[r.facing];
          const ahead = (d.x - r.tileX) * u.x + (d.y - r.tileY) * u.y;
          const side = (d.x - r.tileX) * u.y - (d.y - r.tileY) * u.x;
          expect(ahead).toBeGreaterThanOrEqual(-EPS);
          expect(ahead).toBeLessThanOrEqual(1 + EPS);
          expect(Math.abs(side)).toBeLessThanOrEqual(EPS);
        }
      }),
    );
  });
});

// ============================================================================================

const BURST_STREAMS: readonly (readonly number[])[] = [
  [2330, 2630, 3030, 3430, 3613, 4030, 4430],
  [1965, 2232, 2649, 3032, 3232, 3632, 4065],
  [2252, 2669, 3069, 3452, 3636, 4069, 4469],
  [2171, 2504, 2921, 3304, 3504, 3888, 4321],
];

/** The walker holds East from tile 1: entry k of `arrivals` brings the row for x = 1 + k, dated 8 ms
 *  before its arrival; a not-held row on x = 0 arrived 5 s before the first. With `release`, a
 *  not-held row for each tile arrives 100 ms after that tile's row. Frames at 60 Hz, offset 0,
 *  Delta one frame, from the first arrival to 1.2 s after the last. */
function holdWalk(
  arrivals: readonly number[],
  release: boolean,
): { draws: WatcherDraw[]; walls: number[] } {
  const a0 = arrivals[0] ?? 0;
  const timed: Timed[] = [];
  for (const [k, a] of arrivals.entries()) {
    timed.push({ at: a, input: rowIn(row(1 + k, 1, { slotMs: a - 8, writtenAtMs: a - 8 })) });
    if (release)
      timed.push({
        at: a + 100,
        input: rowIn(row(1 + k, 1, { held: false, slotMs: a - 8, writtenAtMs: a + 92 })),
      });
  }
  const built = build(
    row(0, 1, { held: false, slotMs: a0 - 5008, writtenAtMs: a0 - 5008 }),
    timed,
    a0,
    last(arrivals) + 1200,
    60,
    (wall) => ({ wallMs: wall, serverNowMs: wall, deltaMs: FRAME_60, walkable: always }),
  );
  return { draws: replay(OPTS, built.inputs), walls: built.walls };
}

/** The most consecutive frames drawn at one position among frames `from`..`to`. */
function longestStand(draws: readonly WatcherDraw[], from: number, to: number): number {
  let best = 1;
  let run = 1;
  for (let i = from + 1; i <= to; i += 1) {
    const a = draws[i - 1];
    const b = draws[i];
    if (a === undefined || b === undefined) throw new Error('missing draw');
    run = Math.abs(a.x - b.x) <= EPS && Math.abs(a.y - b.y) <= EPS ? run + 1 : 1;
    best = Math.max(best, run);
  }
  return best;
}

const frameOf = (walls: readonly number[], ms: number): number => walls.findIndex((w) => w >= ms);

describe('replay: a held walk whose rows arrive in bursts', () => {
  it.each(
    BURST_STREAMS.map((s, i) => [i + 1, s] as const),
  )('stream %i: its longest stand-still is at most its steady 400 ms stream`s plus one frame [wr261204-y2.23]', (_n, arrivals) => {
    const a0 = arrivals[0] ?? 0;
    const steady = arrivals.map((_a, k) => a0 + 400 * k);
    const burst = holdWalk(arrivals, false);
    const even = holdWalk(steady, false);
    const burstStand = longestStand(
      burst.draws,
      frameOf(burst.walls, arrivals[2] ?? 0),
      frameOf(burst.walls, last(arrivals)),
    );
    const evenStand = longestStand(
      even.draws,
      frameOf(even.walls, steady[2] ?? 0),
      frameOf(even.walls, last(steady)),
    );
    // A row gap longer than a tick is the walker's own pause: the stand may grow by that excess.
    const standMs = (frames: number): number => (frames - 1) * FRAME_60;
    let largestGap = 0;
    for (let k = 2; k < arrivals.length - 1; k += 1) {
      largestGap = Math.max(largestGap, (arrivals[k + 1] ?? 0) - (arrivals[k] ?? 0));
    }
    expect(standMs(burstStand)).toBeLessThanOrEqual(
      standMs(evenStand) + Math.max(0, largestGap - 400) + FRAME_60 + EPS,
    );
    // A stand is never longer than the wait for the next row.
    expect(standMs(burstStand)).toBeLessThanOrEqual(largestGap - 200 + FRAME_60 + EPS);
  });

  it.each(
    BURST_STREAMS.map((s, i) => [i + 1, s] as const),
  )('stream %i draws x never decreasing through every tile, ending on the last row`s tile or 1 past [wr261204-y2.23]', (_n, arrivals) => {
    const { draws, walls } = holdWalk(arrivals, false);
    let x = 0;
    for (const [i, d] of draws.entries()) {
      expect(d.y).toBe(1);
      expect(d.x).toBeGreaterThanOrEqual(x - EPS);
      x = d.x;
      const wall = walls[i] ?? 0;
      const newestTile = arrivals.filter((a) => a <= wall).length;
      expect(d.x).toBeLessThanOrEqual(newestTile + 1 + EPS);
    }
    let reachedAt = 0;
    for (let tile = 1; tile <= arrivals.length; tile += 1) {
      const i = draws.findIndex((d) => d.x >= tile - EPS);
      expect(i).toBeGreaterThanOrEqual(reachedAt);
      reachedAt = i;
    }
    const end = last(draws).x;
    expect(end === arrivals.length || end === arrivals.length + 1).toBe(true);
  });

  it.each(
    BURST_STREAMS.map((s, i) => [i + 1, s] as const),
  )('stream %i with a release after each step rests exactly on each tile until the next row [wr261204-y2.23]', (_n, arrivals) => {
    const { draws, walls } = holdWalk(arrivals, true);
    let rested = 0;
    for (const [k, a] of arrivals.entries()) {
      const tile = 1 + k;
      // A late step starts at the previous end and lasts 180 ms; every gap here is 183 ms or more.
      const stepEnd = a - 8 + 200;
      const nextArrival = arrivals[k + 1] ?? Number.POSITIVE_INFINITY;
      for (const [i, d] of draws.entries()) {
        const wall = walls[i] ?? 0;
        if (wall < a || wall >= nextArrival) continue;
        expect(d.x).toBeLessThanOrEqual(tile + EPS);
        if (d.why.renderTimeMs > stepEnd + EPS) {
          expect([d.x, d.y]).toEqual([tile, 1]);
          rested += 1;
        }
      }
    }
    expect(rested).toBeGreaterThan(arrivals.length);
  });
});

// ============================================================================================

/** The first step's slot in the wander stream. */
const WANDER_FIRST_SLOT = 10_000;
/** Steps in the wander stream. */
const WANDER_STEPS = 3;
/** The slot of wander step `i` (1-based): one step a second. */
const wanderSlot = (i: number): number => WANDER_FIRST_SLOT + (i - 1) * 1000;
/** The standing row before the first wander step: (0,1) facing East, not held. */
const wanderSeed = (): WatcherRow =>
  row(0, 1, {
    held: false,
    slotMs: WANDER_FIRST_SLOT - 1000,
    writtenAtMs: WANDER_FIRST_SLOT - 1000,
  });
/** Wander step `i` as the server writes an NPC's step: onto x = i facing East, not held, its
 *  slot start and its write stamp both the tick's time. */
const wanderStep = (i: number, o: Partial<WatcherRow> = {}): WatcherRow =>
  row(i, 1, { held: false, slotMs: wanderSlot(i), writtenAtMs: wanderSlot(i), ...o });
/** The next tick's Idle rewrite of step `i`: the same tile and slot, written a tick later. */
const wanderIdle = (i: number): WatcherRow =>
  row(i, 1, { held: false, slotMs: wanderSlot(i), writtenAtMs: wanderSlot(i) + STEP_MS });

/** The wander stream through replay: each row arrives at its write time; frames at 60 Hz with
 *  the server clock on the wall clock and Delta 50 ms, so every row is known before its slot;
 *  frames run until more than 1000 ms after the last step ends. */
function wanderReplay(): { draws: WatcherDraw[]; newestRow: WatcherRow[] } {
  const timed: Timed[] = [];
  for (let i = 1; i <= WANDER_STEPS; i += 1) {
    timed.push({ at: wanderStep(i).writtenAtMs, input: rowIn(wanderStep(i)) });
    timed.push({ at: wanderIdle(i).writtenAtMs, input: rowIn(wanderIdle(i)) });
  }
  const built = build(
    wanderSeed(),
    timed,
    WANDER_FIRST_SLOT - 500,
    wanderSlot(WANDER_STEPS) + STEP_MS + 1100,
    60,
    (wall) => ({ wallMs: wall, serverNowMs: wall, deltaMs: 50, walkable: always }),
  );
  return { draws: replay(OPTS, built.inputs), newestRow: built.newestRow };
}

describe('replay: an NPC wander stream (not held, slot at the write, a step a second, then an Idle rewrite)', () => {
  it('draws each step as a known move from its slot start over 200 ms, a second apart, and the Idle rewrites add none [wr261204-z.2]', () => {
    const { draws } = wanderReplay();
    const moves = last(draws).why.knownMoves;
    expect(moves).toEqual(
      Array.from({ length: WANDER_STEPS }, (_v, k) => ({
        kind: 'step',
        dir: 'East',
        fromX: k,
        fromY: 1,
        toX: k + 1,
        toY: 1,
        slotMs: wanderSlot(k + 1),
        startMs: wanderSlot(k + 1),
        durationMs: 200,
        compressed: false,
        implied: false,
      })),
    );
    expect((moves[1]?.startMs ?? 0) - (moves[0]?.startMs ?? 0)).toBe(1000);
  });

  it('walks each step at walking speed and stands exactly on the tile between steps [wr261204-z.2]', () => {
    const { draws } = wanderReplay();
    expect(draws[0]?.why.branch).toBe('place');
    let movingFrames = 0;
    let standingFrames = 0;
    for (const d of draws.slice(1)) {
      const t = d.why.renderTimeMs;
      let begun = 0;
      for (let i = 1; i <= WANDER_STEPS; i += 1) if (wanderSlot(i) <= t) begun = i;
      const slot = wanderSlot(begun);
      if (begun > 0 && t < slot + STEP_MS) {
        expect(d.why.branch).toBe('known');
        expect(d.moving).toBe(true);
        expect(d.x).toBeCloseTo(begun - 1 + (t - slot) / STEP_MS, 9);
        expect(d.y).toBe(1);
        movingFrames += 1;
      } else {
        expect(d.why.branch).toBe('stand');
        expect(d.moving).toBe(false);
        expect([d.x, d.y]).toEqual([begun, 1]);
        standingFrames += 1;
      }
    }
    expect(movingFrames).toBeGreaterThanOrEqual(WANDER_STEPS * 10);
    expect(standingFrames).toBeGreaterThan(movingFrames);
  });

  it('never draws an implied step, a withdrawal or a placing after the first frame, and never passes the newest row`s tile [wr261204-z.2]', () => {
    const { draws, newestRow } = wanderReplay();
    for (const [k, d] of draws.entries()) {
      const newest = newestRow[k];
      if (newest === undefined) throw new Error('missing newest row');
      if (k > 0) expect(['implied', 'withdraw', 'place']).not.toContain(d.why.branch);
      expect(d.why.impliedTile).toBeNull();
      expect(d.why.knownMoves.some((m) => m.implied || m.kind === 'withdraw')).toBe(false);
      expect(d.x).toBeLessThanOrEqual(newest.tileX + EPS);
      expect(d.y).toBe(1);
    }
    expect(last(draws).why.renderTimeMs).toBeGreaterThanOrEqual(
      wanderSlot(WANDER_STEPS) + STEP_MS + 800,
    );
  });

  it.each<[string, number]>([
    ['mid-step', 140],
    ['after the step ends', 260],
  ])('an Idle rewrite arriving %s adds no move and moves nothing drawn [wr261204-z.2]', (_name, afterSlot) => {
    const w = new RemoteWatcher(OPTS);
    w.row(wanderSeed());
    drawAt(w, WANDER_FIRST_SLOT - 100);
    w.row(wanderStep(1));
    drawAt(w, WANDER_FIRST_SLOT - 50);
    const t = WANDER_FIRST_SLOT + afterSlot;
    const before = drawAt(w, t);
    expect(before.why.knownMoves).toHaveLength(1);
    w.row(wanderIdle(1));
    const after = drawAt(w, t);
    expect(after.why.stamps.rowWrittenAtMs).toBe(wanderIdle(1).writtenAtMs);
    expect(after.why.knownMoves).toEqual(before.why.knownMoves);
    expect([after.x, after.y, after.moving, after.why.branch]).toEqual([
      before.x,
      before.y,
      before.moving,
      before.why.branch,
    ]);
  });

  it('control: the same first step row held draws an implied step past its tile, and not held draws none [wr261204-z.2]', () => {
    const drawStep = (held: boolean): Drawn[] => {
      const w = new RemoteWatcher(OPTS);
      w.row(wanderSeed());
      drawAt(w, WANDER_FIRST_SLOT - 100);
      w.row(wanderStep(1, { held }));
      return drawFrames(w, WANDER_FIRST_SLOT - 50, WANDER_FIRST_SLOT + 600);
    };
    const held = drawStep(true);
    expect(held.some((f) => f.d.why.branch === 'implied')).toBe(true);
    expect(last(held).d.why.impliedTile).toEqual({ x: 2, y: 1 });
    expect(last(held).d.x).toBe(2);
    const notHeld = drawStep(false);
    expect(notHeld.some((f) => f.d.why.branch === 'implied')).toBe(false);
    expect(last(notHeld).d.why.impliedTile).toBeNull();
    expect(last(notHeld).d.x).toBe(1);
  });
});

// ============================================================================================
// Zone changes: a remote entering the watcher's zone, and one leaving it by a warp tile, by a
// row of another zone or by `leave`.

/** The warp tile of the zone the walker leaves: one East of (2,1). */
const DOOR = { x: 3, y: 1 } as const;
const onDoor = (x: number, y: number): boolean => x === DOOR.x && y === DOOR.y;
const AT_DOOR: FrameExtra = { isWarp: onDoor };
const OTHER_ZONE = 2;
const ENTERING = { ...OPTS, entering: true } as const;

/** The server's warp row: the arrival tile of the other zone, the door step's slot 1400, written
 *  50 ms before it. */
const warpRow = (o: Partial<WatcherRow> = {}): WatcherRow =>
  row(7, 7, { zoneId: OTHER_ZONE, held: false, slotMs: 1400, writtenAtMs: 1350, ...o });
/** The StopWarp of the zone left: from the warp tile, dated at the end of the door step's slot. */
const stopWarp = (fromSlotMs = 1600): WatcherEvent =>
  ev('StopWarp', DOOR.x, DOOR.y, fromSlotMs, { acceptedAtMs: 1350 });
/** A zone change with no warp: the other zone's row, its slot ended before its write. */
const otherZoneRow = (writtenAtMs: number): WatcherRow =>
  row(7, 7, { zoneId: OTHER_ZONE, held: false, slotMs: 1000, writtenAtMs });

/** A remote placed on (0,1), then rows one and two tiles East: steps drawn 1000–1200 and
 *  1200–1400, both scheduled on their slots by a frame at 950. */
function walkerToDoor(held = false): RemoteWatcher {
  const w = new RemoteWatcher(OPTS);
  w.row(row(0, 1, { held: false, slotMs: 0, writtenAtMs: 0 }));
  drawAt(w, 900, AT_DOOR);
  w.row(row(1, 1, { held, slotMs: 1000, writtenAtMs: 1050 }));
  w.row(row(2, 1, { held, slotMs: 1200, writtenAtMs: 1250 }));
  drawAt(w, 950, AT_DOOR);
  return w;
}

/** A remote standing on (2,1), off the warp tile, drawn last at 1250. */
function standingOffDoor(): RemoteWatcher {
  const w = new RemoteWatcher(OPTS);
  w.row(row(2, 1, { held: false, slotMs: 0, writtenAtMs: 0 }));
  drawAt(w, 900, AT_DOOR);
  drawAt(w, 1250, AT_DOOR);
  return w;
}

type BurstOrder = 'the row first' | 'the StopWarp first';
const BURST_ORDERS: readonly BurstOrder[] = ['the row first', 'the StopWarp first'];
function warpBurst(w: RemoteWatcher, order: BurstOrder): void {
  if (order === 'the row first') {
    w.row(warpRow());
    w.event(stopWarp());
  } else {
    w.event(stopWarp());
    w.row(warpRow());
  }
}

/** A remote seen first on (5,1) by a row whose warp step ends at 1200. */
function arriving(): RemoteWatcher {
  const w = new RemoteWatcher(ENTERING);
  w.row(row(5, 1, { held: false, slotMs: 1000, writtenAtMs: 1050 }));
  return w;
}
const ARRIVES = 1000 + STEP_MS;

describe('arrivalMs: the render time a row that enters or leaves a zone takes effect', () => {
  const CAP = ARRIVAL_WAIT_MAX_STEPS * STEP_MS;
  it.each<[string, number, number, number]>([
    ['a warp row: its slot plus a step', 1000, 1050, 1000 + STEP_MS],
    ['a slot that ended before the write: the write', 1000, 1300, 1300],
    ['a slot that ends exactly at the write: the write', 1100, 1300, 1300],
    ['a slot that ends 1 ms after the write: its end', 1101, 1300, 1301],
    ['a far-future slot: the write plus ARRIVAL_WAIT_MAX_STEPS steps', 5000, 1000, 1000 + CAP],
    ['a slot that ends exactly at the cap: the cap', 1000 + CAP - STEP_MS, 1000, 1000 + CAP],
    ['a slot that ends 1 ms before the cap: its end', 999 + CAP - STEP_MS, 1000, 999 + CAP],
    ['a slot that ends 1 ms past the cap: the cap', 1001 + CAP - STEP_MS, 1000, 1000 + CAP],
  ])('%s [wr261204-y9.2]', (_name, slotMs, writtenAtMs, want) => {
    expect(arrivalMs({ slotMs, writtenAtMs }, STEP_MS)).toBe(want);
  });

  it('reads the step it is given [wr261204-y9.2]', () => {
    expect(arrivalMs({ slotMs: 1000, writtenAtMs: 1050 }, 100)).toBe(1100);
  });
});

describe('RemoteWatcher: entering the zone', () => {
  it('is entering on every frame before arrivalMs and drawn at rest on its first row`s tile from the first frame at or after it [wr261204-y9.2]', () => {
    const w = arriving();
    const hidden = [...drawFrames(w, 1060, ARRIVES - 1), { t: 1199.5, d: drawAt(w, 1199.5) }];
    for (const f of hidden) {
      expect([f.d.phase, f.d.x, f.d.y, f.d.moving], `at ${f.t}`).toEqual(['entering', 5, 1, false]);
    }
    const first = drawAt(w, ARRIVES);
    expect([first.phase, first.x, first.y, first.moving]).toEqual(['present', 5, 1, false]);
    expect(drawAt(w, 1500).phase).toBe('present');
  });

  it('a move known while entering, slotted before the first drawn frame, starts on that frame from the first row`s tile [wr261204-y9.2]', () => {
    const w = arriving();
    drawAt(w, 1100);
    w.event(ev('Move', 5, 1, 1150, { acceptedAtMs: 1100 }));
    expect(drawAt(w, 1150).phase).toBe('entering');
    const first = drawAt(w, 1210);
    expect([first.phase, first.x, first.y]).toEqual(['present', 5, 1]);
    expect(moveIn(first, (m) => isStep(m, 5, 6), 'step 5 to 6').startMs).toBe(1210);
    expect(drawAt(w, 1300).x).toBeCloseTo(5.5, 9);
  });

  it('a move known while entering, slotted after the first drawn frame, is walked on its slot over a full step [wr261204-y9.2]', () => {
    const w = arriving();
    drawAt(w, 1100);
    w.event(ev('Move', 5, 1, 1300, { acceptedAtMs: 1100 }));
    const first = drawAt(w, ARRIVES);
    expect([first.phase, first.x, first.y]).toEqual(['present', 5, 1]);
    const step = moveIn(first, (m) => isStep(m, 5, 6), 'step 5 to 6');
    expect([step.startMs, step.durationMs, step.compressed]).toEqual([1300, 200, false]);
    expect(drawAt(w, 1400).x).toBeCloseTo(5.5, 9);
  });

  it('without the entering option the first frame draws the remote at once [wr261204-y9.2]', () => {
    const w = new RemoteWatcher(OPTS);
    w.row(row(5, 1, { held: false, slotMs: 1000, writtenAtMs: 1050 }));
    const d = drawAt(w, 1100);
    expect([d.phase, d.x, d.y]).toEqual(['present', 5, 1]);
  });

  it('schedules nothing and reports compressing() false while entering; a late move compresses from the first drawn frame [wr261204-y9.2]', () => {
    const w = arriving();
    w.event(ev('Move', 5, 1, 1000, { acceptedAtMs: 990 }));
    const d = drawAt(w, 1100);
    expect([d.phase, d.moving]).toEqual(['entering', false]);
    expect(d.why.knownMoves.every((m) => m.startMs === null)).toBe(true);
    expect(w.compressing()).toBe(false);
    expect(drawAt(w, ARRIVES).phase).toBe('present');
    expect(w.compressing()).toBe(true);
  });

  it('a remote that leaves while entering is gone at once and never drawn [wr261204-y9.2]', () => {
    for (const leave of [
      (w: RemoteWatcher) => w.leave(5000),
      (w: RemoteWatcher) => w.row(warpRow()),
    ]) {
      const w = arriving();
      expect(drawAt(w, 1100).phase).toBe('entering');
      leave(w);
      for (const t of [1110, ARRIVES, 1300, 3000]) {
        const d = drawAt(w, t);
        expect([d.phase, d.moving], `at ${t}`).toEqual(['gone', false]);
      }
    }
  });

  it('a row of its own zone after a leave is ignored: still left, not moved, stamps, facing and held unchanged, gone at the leave`s date [wr261204-y9.3]', () => {
    const w = standingOffDoor();
    w.leave(1500);
    expect(drawAt(w, 1300, AT_DOOR).phase).toBe('present');
    w.row(row(5, 5, { facing: 'North', held: true, slotMs: 1400, writtenAtMs: 1450 }));
    expect(w.left()).toBe(true);
    for (const t of [1400, 1450, 1499.5]) {
      const d = drawAt(w, t, AT_DOOR);
      expect([d.phase, d.x, d.y, d.facing, d.why.held], `at ${t}`).toEqual([
        'present',
        2,
        1,
        'East',
        false,
      ]);
      expect([d.why.stamps.rowSlotMs, d.why.stamps.rowWrittenAtMs], `stamps at ${t}`).toEqual([
        0, 0,
      ]);
    }
    expect(drawAt(w, 1500, AT_DOOR).phase).toBe('gone');
    expect(drawAt(w, 3000, AT_DOOR).phase).toBe('gone');
  });

  it('replay passes entering to its watcher, takes a leave input and reports each draw`s phase [wr261204-y9.2]', () => {
    const at = (ms: number): WatcherInput => ({
      type: 'frame',
      frame: { wallMs: ms, serverNowMs: ms, deltaMs: 0, walkable: always },
    });
    const out = replay({ ...ENTERING, bufferMs: 0 }, [
      rowIn(row(5, 1, { held: false, slotMs: 1000, writtenAtMs: 1050 })),
      at(1100),
      at(1200),
      at(1250),
      { type: 'leave', atMs: 1300 },
      at(1290),
      at(1300),
      at(1400),
    ]);
    expect(out.map((d) => d.phase)).toEqual([
      'entering',
      'present',
      'present',
      'present',
      'gone',
      'gone',
    ]);
  });
});

describe('RemoteWatcher: leaving through a warp tile', () => {
  it.each(
    BURST_ORDERS,
  )('with %s: drawn along its known moves onto the warp tile after its row left, and gone from the frame after it is drawn at rest there [wr261204-y9.1]', (order) => {
    const w = walkerToDoor();
    expect(drawAt(w, 1300, AT_DOOR).x).toBeCloseTo(1.5, 9);
    warpBurst(w, order);
    for (const [t, x] of [
      [1400, 2],
      [1500, 2.5],
      [1599, 2.995],
    ] as const) {
      const d = drawAt(w, t, AT_DOOR);
      expect([d.phase, d.y], `at ${t}`).toEqual(['present', 1]);
      expect(d.x, `x at ${t}`).toBeCloseTo(x, 9);
      expect(d.why.stamps.rowWrittenAtMs, `the zone's row is the newest at ${t}`).toBe(1250);
    }
    const rest = drawAt(w, 1600, AT_DOOR);
    expect([rest.phase, rest.x, rest.y, rest.moving]).toEqual(['present', 3, 1, false]);
    for (const t of [1610, 1700, 3000]) {
      const d = drawAt(w, t, AT_DOOR);
      expect([d.phase, d.moving], `at ${t}`).toEqual(['gone', false]);
    }
  });

  it.each(
    BURST_ORDERS,
  )('with %s, at 60 Hz: never gone while short of the warp tile, drawn at rest on it before gone, and gone stays gone [wr261204-y9.1]', (order) => {
    const w = walkerToDoor();
    drawAt(w, 1300, AT_DOOR);
    warpBurst(w, order);
    const frames = drawFrames(w, 1310, 2500, AT_DOOR);
    const firstGone = frames.findIndex((f) => f.d.phase === 'gone');
    expect(firstGone, 'gone within the run').toBeGreaterThan(0);
    const drawn = frames.slice(0, firstGone);
    for (const f of drawn) {
      expect([f.d.phase, f.d.y], `at ${f.t}`).toEqual(['present', 1]);
      expect(f.d.x, `never past the warp tile at ${f.t}`).toBeLessThanOrEqual(DOOR.x + EPS);
    }
    // 1 px at 32 px a tile: the last drawn frame is on the tile, not 1/32 short of it.
    expect(DOOR.x - last(drawn).d.x).toBeLessThan(1 / 32);
    expect([last(drawn).d.x, last(drawn).d.moving]).toEqual([DOOR.x, false]);
    expect(frames[firstGone]?.t).toBeGreaterThanOrEqual(1600);
    for (const f of frames.slice(firstGone)) expect(f.d.phase, `gone at ${f.t}`).toBe('gone');
  });

  it('with frames that skip the door step`s end, it is drawn at rest on the warp tile on one frame before it is gone [wr261204-y9.1]', () => {
    const w = walkerToDoor();
    drawAt(w, 1300, AT_DOOR);
    warpBurst(w, 'the row first');
    drawAt(w, 1310, AT_DOOR);
    const short = drawAt(w, 1590, AT_DOOR);
    expect(short.phase).toBe('present');
    expect(short.x).toBeCloseTo(2.95, 9);
    const rest = drawAt(w, 1620, AT_DOOR);
    expect([rest.phase, rest.x, rest.y, rest.moving]).toEqual(['present', 3, 1, false]);
    expect(drawAt(w, 1640, AT_DOOR).phase).toBe('gone');
  });

  it.each([
    ['no implied step', false],
    ['an implied step in flight', true],
  ] as const)('a row alone into another zone, its slot open at its write, next to a warp tile: the door step becomes known (%s) and is walked onto it [wr261204-y9.1]', (_name, held) => {
    const w = walkerToDoor(held);
    drawAt(w, 1300, AT_DOOR);
    if (held) {
      drawAt(w, 1400, AT_DOOR);
      const mid = drawAt(w, 1450, AT_DOOR);
      expect(mid.why.branch, 'the implied step is drawn').toBe('implied');
      expect(mid.x).toBeCloseTo(2.25, 9);
      w.row(warpRow());
    } else {
      w.row(warpRow());
      expect(drawAt(w, 1310, AT_DOOR).x).toBeCloseTo(1.55, 9);
    }
    const d = drawAt(w, 1500, AT_DOOR);
    expect(d.phase).toBe('present');
    expect(d.x).toBeCloseTo(2.5, 9);
    const door = moveIn(d, (m) => isStep(m, 2, 3), 'the door step');
    expect([door.implied, door.slotMs, door.startMs]).toEqual([false, 1400, 1400]);
    const rest = drawAt(w, 1600, AT_DOOR);
    expect([rest.phase, rest.x, rest.y, rest.moving]).toEqual(['present', 3, 1, false]);
    expect(drawAt(w, 1610, AT_DOOR).phase).toBe('gone');
  });

  it.each<[string, WatcherRow, FrameExtra]>([
    ['its slot ended before its write', otherZoneRow(1350), AT_DOOR],
    ['no isWarp is given', warpRow(), {}],
    ['the tile along its facing is not a warp tile', warpRow({ facing: 'North' }), AT_DOOR],
  ])('a row alone into another zone makes no door step known when %s [wr261204-y9.1]', (_name, r, extra) => {
    const w = walkerToDoor();
    drawAt(w, 1300, extra);
    w.row(r);
    for (const f of drawFrames(w, 1310, 2500, extra)) {
      expect(
        f.d.why.knownMoves.some((m) => m.toX === DOOR.x),
        `no step onto the warp tile at ${f.t}`,
      ).toBe(false);
      if (f.d.phase !== 'gone')
        expect(f.d.x, `short of the warp tile at ${f.t}`).toBeLessThanOrEqual(2 + EPS);
    }
  });

  it.each<[string, (w: RemoteWatcher) => void]>([
    ['leave(atMs)', (w) => w.leave(1600)],
    ['a warp row', (w) => w.row(warpRow())],
  ])('a remote at rest on a warp tile that leaves by %s is drawn there until the leave`s date [wr261204-y9.1]', (_name, leave) => {
    const w = new RemoteWatcher(OPTS);
    w.row(row(DOOR.x, DOOR.y, { held: false, slotMs: 0, writtenAtMs: 0 }));
    drawAt(w, 900, AT_DOOR);
    drawAt(w, 1300, AT_DOOR);
    leave(w);
    for (const f of drawFrames(w, 1300, 1599.5, AT_DOOR)) {
      expect([f.d.phase, f.d.x, f.d.y], `at ${f.t}`).toEqual(['present', DOOR.x, DOOR.y]);
    }
    expect(drawAt(w, 1600, AT_DOOR).phase).toBe('gone');
  });

  it('a far-future StopWarp slot keeps the remote no longer than LEAVE_WAIT_MAX_STEPS steps past the first frame after the leave [wr261204-y9.1]', () => {
    const w = walkerToDoor();
    drawAt(w, 1450, AT_DOOR);
    w.event(stopWarp(1_000_000));
    w.row(warpRow({ slotMs: 1_000_000 - STEP_MS }));
    const deadline = 1500 + LEAVE_WAIT_MAX_STEPS * STEP_MS;
    const first = drawAt(w, 1500, AT_DOOR);
    expect([first.phase, first.x, first.y]).toEqual(['present', 2, 1]);
    const lastIn = drawAt(w, deadline - 1, AT_DOOR);
    expect([lastIn.phase, lastIn.x]).toEqual(['present', 2]);
    expect(drawAt(w, deadline, AT_DOOR).phase).toBe('gone');
  });
});

describe('RemoteWatcher: leaving other than by a warp tile', () => {
  it.each<[string, (w: RemoteWatcher) => void]>([
    ['leave(atMs)', (w) => w.leave(1350)],
    ['an other-zone row whose slot ended before its write', (w) => w.row(otherZoneRow(1350))],
  ])('by %s: drawn until the render time reaches its date, not gone on receipt, and gone from the first frame at or after it, mid-step too [wr261204-y9.3]', (_name, leave) => {
    const w = walkerToDoor();
    expect(drawAt(w, 1250, AT_DOOR).x).toBeCloseTo(1.25, 9);
    leave(w);
    const onReceipt = drawAt(w, 1250, AT_DOOR);
    expect([onReceipt.phase, onReceipt.y]).toEqual(['present', 1]);
    expect(onReceipt.x).toBeCloseTo(1.25, 9);
    for (const f of drawFrames(w, 1260, 1349.5, AT_DOOR)) {
      expect(f.d.phase, `present at ${f.t}`).toBe('present');
      expect(f.d.x, `x at ${f.t}`).toBeCloseTo(1 + (f.t - 1200) / 200, 9);
    }
    const gone = drawAt(w, 1350, AT_DOOR);
    expect([gone.phase, gone.moving]).toEqual(['gone', false]);
    for (const t of [1400, 2000, 5000]) expect(drawAt(w, t, AT_DOOR).phase, `at ${t}`).toBe('gone');
  });

  it.each<[string, (w: RemoteWatcher) => void, number]>([
    [
      'a later leave(atMs) dated earlier',
      (w) => {
        w.leave(1500);
        w.leave(1300);
      },
      1500,
    ],
    [
      'a later leave(atMs) dated later',
      (w) => {
        w.leave(1300);
        w.leave(2000);
      },
      1300,
    ],
    [
      'a later other-zone row dated earlier',
      (w) => {
        w.leave(1500);
        w.row(otherZoneRow(1300));
      },
      1500,
    ],
  ])('the first leave wins over %s: the remote is not moved and is gone from the first leave`s date [wr261204-y9.3]', (_name, leaves, goneAt) => {
    const w = standingOffDoor();
    leaves(w);
    for (const f of drawFrames(w, 1250, goneAt - 0.5, AT_DOOR)) {
      expect([f.d.phase, f.d.x, f.d.y], `at ${f.t}`).toEqual(['present', 2, 1]);
    }
    expect(drawAt(w, goneAt, AT_DOOR).phase).toBe('gone');
  });

  it('no implied step starts after a leave [wr261204-y9.3]', () => {
    const control = walkerToDoor(true);
    drawAt(control, 1300);
    expect(drawAt(control, 1500).x, 'control: the implied step is drawn').toBeCloseTo(2.5, 9);

    const w = walkerToDoor(true);
    drawAt(w, 1300);
    w.leave(5000);
    for (const t of [1400, 1500, 1700]) {
      const d = drawAt(w, t);
      expect([d.phase, d.x, d.y], `at ${t}`).toEqual(['present', 2, 1]);
      expect(d.why.impliedTile, `no implied tile at ${t}`).toBeNull();
    }
  });

  it('an implied step in flight when the remote leaves is drawn to its end [wr261204-y9.3]', () => {
    const w = walkerToDoor(true);
    drawAt(w, 1300);
    drawAt(w, 1400);
    expect(drawAt(w, 1450).why.branch).toBe('implied');
    w.leave(5000);
    const mid = drawAt(w, 1500);
    expect([mid.phase, mid.moving]).toEqual(['present', true]);
    expect(mid.x).toBeCloseTo(2.5, 9);
    expect(drawAt(w, 1600).x).toBe(3);
    const after = drawAt(w, 1800);
    expect([after.phase, after.x, after.moving]).toEqual(['present', 3, false]);
  });

  it('a far-future leave date keeps the remote no longer than LEAVE_WAIT_MAX_STEPS steps past the first frame after the leave [wr261204-y9.3]', () => {
    const w = walkerToDoor();
    drawAt(w, 1450, AT_DOOR);
    w.leave(1_000_000);
    const deadline = 1500 + LEAVE_WAIT_MAX_STEPS * STEP_MS;
    const first = drawAt(w, 1500, AT_DOOR);
    expect([first.phase, first.x, first.y]).toEqual(['present', 2, 1]);
    const lastIn = drawAt(w, deadline - 1, AT_DOOR);
    expect([lastIn.phase, lastIn.x]).toEqual(['present', 2]);
    expect(drawAt(w, deadline, AT_DOOR).phase).toBe('gone');
  });

  it.each<[string, (w: RemoteWatcher) => void]>([
    ['leave(atMs)', (w) => w.leave(1500)],
    ['an other-zone row with no warp', (w) => w.row(otherZoneRow(1300))],
    ['a warp row', (w) => w.row(warpRow())],
  ])('left() is false before a leave and true after one by %s [wr261204-y9.3]', (_name, leave) => {
    const w = standingOffDoor();
    w.row(row(2, 1, { held: false, slotMs: 0, writtenAtMs: 1200 }));
    expect(w.left(), 'a row of its own zone is no leave').toBe(false);
    leave(w);
    expect(w.left()).toBe(true);
  });
});

/** A remote placed at rest on the warp tile, drawn at 900 and 1300. */
function restingOnDoor(extra: FrameExtra = AT_DOOR): RemoteWatcher {
  const w = new RemoteWatcher(OPTS);
  w.row(row(DOOR.x, DOOR.y, { held: false, slotMs: 0, writtenAtMs: 0 }));
  drawAt(w, 900, extra);
  drawAt(w, 1300, extra);
  return w;
}

describe('RemoteWatcher: reduced motion, a leave before the first row, and once gone', () => {
  it('a remote that has left is gone on a reduced-motion frame, and stays gone on later frames of either kind [wr261204-y9.3]', () => {
    const w = walkerToDoor();
    expect(drawAt(w, 1300, AT_DOOR).x).toBeCloseTo(1.5, 9);
    w.leave(5000);
    const reduced = drawAt(w, 1310, { ...AT_DOOR, reduceMotion: true });
    expect([reduced.phase, reduced.moving]).toEqual(['gone', false]);
    expect(drawAt(w, 1320, AT_DOOR).phase).toBe('gone');
    expect(drawAt(w, 1330, { ...AT_DOOR, reduceMotion: true }).phase).toBe('gone');
  });

  it('control: a remote that has not left is drawn on its newest row`s tile on a reduced-motion frame [wr261204-y9.3]', () => {
    const w = walkerToDoor();
    drawAt(w, 1300, AT_DOOR);
    const d = drawAt(w, 1310, { ...AT_DOOR, reduceMotion: true });
    expect([d.phase, d.x, d.y]).toEqual(['present', 2, 1]);
  });

  it('an entering remote is drawn at once on its newest row`s tile on a reduced-motion frame [wr261204-y9.2]', () => {
    const w = arriving();
    const d = drawAt(w, 1100, { reduceMotion: true });
    expect([d.phase, d.x, d.y]).toEqual(['present', 5, 1]);
  });

  it('once gone, a reduced-motion frame is still gone [wr261204-y9.3]', () => {
    const w = walkerToDoor();
    drawAt(w, 1250, AT_DOOR);
    w.leave(1350);
    expect(drawAt(w, 1350, AT_DOOR).phase).toBe('gone');
    expect(drawAt(w, 1400, { ...AT_DOOR, reduceMotion: true }).phase).toBe('gone');
  });

  it('once gone, an event that places the remote on another warp tile leaves it gone [wr261204-y9.3]', () => {
    const twoDoors: FrameExtra = { isWarp: (x, y) => y === 1 && (x === DOOR.x || x === 9) };
    const w = restingOnDoor(twoDoors);
    w.leave(1300);
    expect(drawAt(w, 1310, twoDoors).phase).toBe('gone');
    w.event(ev('StopWarp', 9, 1, 2000, { acceptedAtMs: 1300 }));
    for (const t of [1320, 1400, 1600])
      expect(drawAt(w, t, twoDoors).phase, `at ${t}`).toBe('gone');
  });

  it('a leave before the first row is ignored: left() stays false and the first draw after a row is present [wr261204-y9.3]', () => {
    const w = new RemoteWatcher(OPTS);
    w.leave(100);
    expect(w.left()).toBe(false);
    w.row(row(4, 1, { held: false, slotMs: 0, writtenAtMs: 0 }));
    expect(w.left()).toBe(false);
    const d = drawAt(w, 200);
    expect([d.phase, d.x, d.y]).toEqual(['present', 4, 1]);
    expect(drawAt(w, 5000).phase).toBe('present');
  });
});

describe('RemoteWatcher: leaving, at the edges a mutation run found', () => {
  it('at rest on the warp tile, a turn known after the leave and slotted on the next frame keeps the remote drawn mid-turn [wr261204-y9.1]', () => {
    const w = restingOnDoor();
    w.leave(1300);
    w.event(ev('Turn', DOOR.x, DOOR.y, 1400, { dir: 'North', acceptedAtMs: 1300 }));
    for (const t of [1400, 1450]) {
      const d = drawAt(w, t, AT_DOOR);
      expect([d.phase, d.x, d.y], `at ${t}`).toEqual(['present', DOOR.x, DOOR.y]);
    }
  });

  it('at rest on the warp tile, a turn known after the leave and slotted later keeps the remote drawn until it is done [wr261204-y9.1]', () => {
    const w = restingOnDoor();
    w.leave(1300);
    w.event(ev('Turn', DOOR.x, DOOR.y, 2000, { dir: 'North', acceptedAtMs: 1300 }));
    for (const t of [1320, 1330]) {
      const d = drawAt(w, t, AT_DOOR);
      expect([d.phase, d.x, d.y], `at ${t}`).toEqual(['present', DOOR.x, DOOR.y]);
    }
  });

  it('a door row whose slot ends exactly at its write makes no door step known [wr261204-y9.1]', () => {
    const w = walkerToDoor();
    drawAt(w, 1300, AT_DOOR);
    w.row(warpRow({ slotMs: 1400, writtenAtMs: 1400 + STEP_MS }));
    for (const t of [1600, 1700, 1800]) {
      const d = drawAt(w, t, AT_DOOR);
      expect(
        d.why.knownMoves.some((m) => m.toX === DOOR.x),
        `no step onto the warp tile at ${t}`,
      ).toBe(false);
    }
  });

  it('a door row facing a direction the page does not know: draw does not throw and no move becomes known [wr261204-y9.1]', () => {
    const w = walkerToDoor();
    drawAt(w, 1300, AT_DOOR);
    w.row(warpRow({ facing: 'toString' as WasmDirection }));
    expect(() => drawAt(w, 1310, AT_DOOR)).not.toThrow();
    for (const t of [1500, 1700]) {
      const d = drawAt(w, t, AT_DOOR);
      expect(
        d.why.knownMoves.some((m) => m.toX === DOOR.x),
        `no step onto the warp tile at ${t}`,
      ).toBe(false);
    }
  });

  it('a remote on a warp tile whose door row faces another warp tile gets no door step [wr261204-y9.1]', () => {
    const doorAndNext: FrameExtra = {
      isWarp: (x, y) => y === 1 && (x === DOOR.x || x === DOOR.x + 1),
    };
    const w = restingOnDoor(doorAndNext);
    w.row(warpRow());
    const d = drawAt(w, 1310, doorAndNext);
    expect([d.phase, d.x, d.y]).toEqual(['present', DOOR.x, DOOR.y]);
    expect(d.why.knownMoves).toEqual([]);
  });

  it('a door row facing North where the tile to the north is no warp tile makes no move known [wr261204-y9.1]', () => {
    const w = standingOffDoor();
    w.row(warpRow({ facing: 'North' }));
    for (const f of drawFrames(w, 1260, 1700, AT_DOOR)) {
      expect(f.d.why.knownMoves, `no known move at ${f.t}`).toEqual([]);
    }
  });

  it('a remote at rest off the warp tile placed on it by a StopWarp after a leave is drawn there on the next frame, and gone only after [wr261204-y9.1]', () => {
    const w = new RemoteWatcher(OPTS);
    w.row(row(0, 1, { held: false, slotMs: 0, writtenAtMs: 0 }));
    drawAt(w, 900, AT_DOOR);
    drawAt(w, 1300, AT_DOOR);
    w.leave(1300);
    w.event(stopWarp(1600));
    const placed = drawAt(w, 1310, AT_DOOR);
    expect([placed.phase, placed.x, placed.y]).toEqual(['present', DOOR.x, DOOR.y]);
    expect(drawAt(w, 1320, AT_DOOR).phase).toBe('gone');
  });
});

// ============================================================================================
// The server's leave event: a `Leave` move event of the zone left, dated by its `fromSlotMs`.

/** The leave event of a remote on (2,1), dated `atMs` (accepted 100 ms before unless `o` says). */
const leaveAt = (atMs: number, o: Partial<WatcherEvent> = {}): WatcherEvent =>
  ev('Leave', 2, 1, atMs, o);

/** A replayed frame at wall time `ms`: server time equals wall time, Delta 0. */
const wallFrame = (ms: number): WatcherInput => ({
  type: 'frame',
  frame: { wallMs: ms, serverNowMs: ms, deltaMs: 0, walkable: always },
});

/** Draws `w` at 60 Hz from `fromMs`: on (2,1) on every frame short of `goneAt`, gone from it. */
function expectOnTileUntil(w: RemoteWatcher, fromMs: number, goneAt: number): void {
  for (const f of drawFrames(w, fromMs, goneAt - 0.5, AT_DOOR)) {
    expect([f.d.phase, f.d.x, f.d.y], `at ${f.t}`).toEqual(['present', 2, 1]);
  }
  expect(drawAt(w, goneAt, AT_DOOR).phase, `at ${goneAt}`).toBe('gone');
  expect(drawAt(w, goneAt + 1000, AT_DOOR).phase, `after ${goneAt}`).toBe('gone');
}

describe('RemoteWatcher: the leave event', () => {
  it.each([
    ['accepted before its date', 1300],
    ['accepted after its date', 1500],
  ] as const)('a Leave (%s) received mid-step is drawn on receipt and until the render time reaches its fromSlotMs, and gone from the first frame at or after it [wr261204-y13.2]', (_name, acceptedAtMs) => {
    const w = walkerToDoor();
    expect(drawAt(w, 1250, AT_DOOR).x).toBeCloseTo(1.25, 9);
    w.event(leaveAt(1350, { acceptedAtMs }));
    expect(w.left()).toBe(true);
    const onReceipt = drawAt(w, 1250, AT_DOOR);
    expect([onReceipt.phase, onReceipt.y]).toEqual(['present', 1]);
    expect(onReceipt.x).toBeCloseTo(1.25, 9);
    for (const f of drawFrames(w, 1260, 1349.5, AT_DOOR)) {
      expect(f.d.phase, `present at ${f.t}`).toBe('present');
      expect(f.d.x, `x at ${f.t}`).toBeCloseTo(1 + (f.t - 1200) / 200, 9);
    }
    const gone = drawAt(w, 1350, AT_DOOR);
    expect([gone.phase, gone.moving]).toEqual(['gone', false]);
    for (const t of [1400, 2000, 5000]) expect(drawAt(w, t, AT_DOOR).phase, `at ${t}`).toBe('gone');
  });

  it.each<[string, (w: RemoteWatcher) => void, number]>([
    [
      'dated earlier',
      (w) => {
        w.leave(1500);
        drawAt(w, 1260, AT_DOOR);
        w.event(leaveAt(1400));
      },
      1400,
    ],
    [
      'dated later',
      (w) => {
        w.leave(1300);
        drawAt(w, 1260, AT_DOOR);
        w.event(leaveAt(1600));
      },
      1600,
    ],
  ])('a delete-only departure, a frame, then a Leave %s: gone at the Leave`s date [wr261204-y13.2]', (_name, inputs, goneAt) => {
    const w = standingOffDoor();
    inputs(w);
    expectOnTileUntil(w, 1270, goneAt);
  });

  it.each<[string, (w: RemoteWatcher) => void, number]>([
    [
      'an other-zone row dated 1500, then a Leave dated 1400',
      (w) => {
        w.row(otherZoneRow(1500));
        w.event(leaveAt(1400));
      },
      1400,
    ],
    [
      'an other-zone row dated 1300, a frame, then a Leave dated 1600',
      (w) => {
        w.row(otherZoneRow(1300));
        drawAt(w, 1260, AT_DOOR);
        w.event(leaveAt(1600));
      },
      1600,
    ],
    [
      'a Leave dated 1400, then an other-zone row dated 1500',
      (w) => {
        w.event(leaveAt(1400));
        w.row(otherZoneRow(1500));
      },
      1400,
    ],
    [
      'a Leave dated 1600, then an other-zone row dated 1300',
      (w) => {
        w.event(leaveAt(1600));
        w.row(otherZoneRow(1300));
      },
      1600,
    ],
  ])('a row of another zone and a Leave (%s): gone at the Leave`s date [wr261204-y13.2]', (_name, inputs, goneAt) => {
    const w = standingOffDoor();
    inputs(w);
    expectOnTileUntil(w, 1270, goneAt);
  });

  it.each<[string, (w: RemoteWatcher) => void]>([
    [
      'the door row first',
      (w) => {
        w.row(warpRow());
        w.event(leaveAt(1500));
      },
    ],
    [
      'the Leave first',
      (w) => {
        w.event(leaveAt(1500));
        w.row(warpRow());
      },
    ],
  ])('a door row and a Leave before the next frame (%s): no door step is drawn and the remote is gone at the Leave`s date [wr261204-y13.2]', (_name, inputs) => {
    const control = walkerToDoor();
    drawAt(control, 1300, AT_DOOR);
    control.row(warpRow());
    drawAt(control, 1310, AT_DOOR);
    const stepping = drawAt(control, 1500, AT_DOOR);
    expect(stepping.x, 'control: the door step is drawn').toBeCloseTo(2.5, 9);

    const w = walkerToDoor();
    expect(drawAt(w, 1300, AT_DOOR).x).toBeCloseTo(1.5, 9);
    inputs(w);
    for (const f of drawFrames(w, 1310, 1499.5, AT_DOOR)) {
      expect(f.d.phase, `present at ${f.t}`).toBe('present');
      expect(f.d.x, `short of the warp tile at ${f.t}`).toBeLessThanOrEqual(2 + EPS);
      expect(
        f.d.why.knownMoves.some((m) => m.toX === DOOR.x),
        `no step onto the warp tile at ${f.t}`,
      ).toBe(false);
    }
    expect(drawAt(w, 1500, AT_DOOR).phase).toBe('gone');
  });

  it.each([
    ['dated earlier', 1300],
    ['dated later', 1600],
  ] as const)('a leave(atMs) %s that arrives after a Leave does not change the Leave`s date [wr261204-y13.2]', (_name, atMs) => {
    const w = standingOffDoor();
    w.event(leaveAt(1400));
    drawAt(w, 1260, AT_DOOR);
    w.leave(atMs);
    expectOnTileUntil(w, 1270, 1400);
  });

  const EVENT: ReplayInput = evIn(leaveAt(1500));
  const DELETE: ReplayInput = { type: 'leave', atMs: 1300 };
  const OTHER_ROW: ReplayInput = rowIn(otherZoneRow(1700));
  it.each<[string, readonly ReplayInput[]]>([
    ['the Leave, the delete, the row', [EVENT, DELETE, OTHER_ROW]],
    ['the Leave, the row, the delete', [EVENT, OTHER_ROW, DELETE]],
    ['the delete, the Leave, the row', [DELETE, EVENT, OTHER_ROW]],
    ['the delete, the row, the Leave', [DELETE, OTHER_ROW, EVENT]],
    ['the row, the Leave, the delete', [OTHER_ROW, EVENT, DELETE]],
    ['the row, the delete, the Leave', [OTHER_ROW, DELETE, EVENT]],
  ])('replayed with %s between two frames: drawn on its tile until the Leave`s date, gone from it [wr261204-y13.2]', (_name, departure) => {
    const out = replay({ ...OPTS, bufferMs: 0 }, [
      rowIn(row(2, 1, { held: false })),
      wallFrame(1000),
      wallFrame(1100),
      ...departure,
      ...[1200, 1300, 1400, 1450, 1500, 1600, 1800].map(wallFrame),
    ]);
    expect(out.map((d) => d.phase)).toEqual([
      'present',
      'present',
      'present',
      'present',
      'present',
      'present',
      'gone',
      'gone',
      'gone',
    ]);
    for (const d of out) expect([d.x, d.y], `at ${d.why.renderTimeMs}`).toEqual([2, 1]);
  });

  it('with no Leave (a lost event, an older server), leave(atMs) alone dates the departure: drawn until its date, gone from it [wr261204-y13.2]', () => {
    const w = standingOffDoor();
    w.leave(1450);
    expectOnTileUntil(w, 1260, 1450);
  });

  it('a Leave before the first row is ignored: left() stays false and the remote is drawn after its first row [wr261204-y13.2]', () => {
    const w = new RemoteWatcher(OPTS);
    w.event(leaveAt(100));
    expect(w.left()).toBe(false);
    w.row(row(4, 1, { held: false, slotMs: 0, writtenAtMs: 0 }));
    expect(w.left()).toBe(false);
    const d = drawAt(w, 200);
    expect([d.phase, d.x, d.y]).toEqual(['present', 4, 1]);
    expect(drawAt(w, 5000).phase).toBe('present');
  });

  it('a Leave from a tile far from the known one places nothing, adds no move and keeps held: drawn as leave(atMs) of the same date draws it [wr261204-y13.2]', () => {
    const seen = (d: WatcherDraw): unknown[] => [
      d.phase,
      d.x,
      d.y,
      d.facing,
      d.moving,
      d.why.branch,
      d.why.knownMoves,
      d.why.impliedTile,
      d.why.held,
      d.why.heldSetBy,
    ];
    const control = walkerToDoor(true);
    const w = walkerToDoor(true);
    drawAt(control, 1300, AT_DOOR);
    drawAt(w, 1300, AT_DOOR);
    control.leave(1500);
    w.event(leaveAt(1500, { fromX: 9, fromY: 9 }));
    for (const t of [1310, 1350, 1400, 1450, 1499.5]) {
      const d = drawAt(w, t, AT_DOOR);
      expect(seen(d), `at ${t}`).toEqual(seen(drawAt(control, t, AT_DOOR)));
      expect([d.phase, d.y, d.why.held, d.why.heldSetBy], `at ${t}`).toEqual([
        'present',
        1,
        true,
        'row',
      ]);
      expect(d.x, `x at ${t}`).toBeCloseTo(Math.min(2, 1 + (t - 1200) / 200), 9);
    }
    expect(drawAt(w, 1500, AT_DOOR).phase).toBe('gone');
  });

  it('a Leave whose dir is not a compass direction still dates the departure [wr261204-y13.2]', () => {
    const w = standingOffDoor();
    w.event(leaveAt(1400, { dir: 'toString' as WasmDirection }));
    expect(w.left()).toBe(true);
    expectOnTileUntil(w, 1260, 1400);
  });

  it('a held walk in progress when a Leave arrives is drawn on along its known moves until the date, and no implied step starts [wr261204-y13.2]', () => {
    const control = walkerToDoor(true);
    drawAt(control, 1300);
    expect(drawAt(control, 1500).x, 'control: the implied step is drawn').toBeCloseTo(2.5, 9);

    const w = walkerToDoor(true);
    expect(drawAt(w, 1300).x).toBeCloseTo(1.5, 9);
    w.event(leaveAt(1700));
    for (const f of drawFrames(w, 1310, 1699.5)) {
      expect([f.d.phase, f.d.y], `at ${f.t}`).toEqual(['present', 1]);
      expect(f.d.x, `x at ${f.t}`).toBeCloseTo(Math.min(2, 1 + (f.t - 1200) / 200), 9);
      expect(f.d.why.impliedTile, `no implied tile at ${f.t}`).toBeNull();
    }
    expect(drawAt(w, 1700).phase).toBe('gone');
  });

  it('a Leave dated far in the future after a delete-only departure keeps the remote no longer than LEAVE_WAIT_MAX_STEPS steps past the first frame that saw the departure [wr261204-y13.2]', () => {
    const w = walkerToDoor();
    drawAt(w, 1450, AT_DOOR);
    w.leave(2000);
    const deadline = 1500 + LEAVE_WAIT_MAX_STEPS * STEP_MS;
    const first = drawAt(w, 1500, AT_DOOR);
    expect([first.phase, first.x, first.y]).toEqual(['present', 2, 1]);
    w.event(leaveAt(1_000_000));
    for (const t of [1600, 2000, deadline - 1]) {
      const d = drawAt(w, t, AT_DOOR);
      expect([d.phase, d.x, d.y], `at ${t}`).toEqual(['present', 2, 1]);
    }
    expect(drawAt(w, deadline, AT_DOOR).phase).toBe('gone');
  });

  it('a remote already gone stays gone when a Leave dated later arrives [wr261204-y13.2]', () => {
    const w = standingOffDoor();
    w.leave(1300);
    expect(drawAt(w, 1300, AT_DOOR).phase).toBe('gone');
    w.event(leaveAt(2000));
    expect(w.left()).toBe(true);
    for (const f of drawFrames(w, 1310, 2500, AT_DOOR))
      expect(f.d.phase, `gone at ${f.t}`).toBe('gone');
  });

  it('control: a departure whose date passed with no frame since is not yet gone, and a Leave dated later re-dates it [wr261204-y13.2]', () => {
    const w = standingOffDoor();
    w.leave(1300);
    w.event(leaveAt(2000));
    expectOnTileUntil(w, 1300, 2000);
  });

  it('a remote that receives a Leave while entering is gone on its next frame and never drawn [wr261204-y13.2]', () => {
    const w = arriving();
    expect(drawAt(w, 1100).phase).toBe('entering');
    w.event(ev('Leave', 5, 1, 5000));
    for (const t of [1110, ARRIVES, 1300, 3000]) {
      const d = drawAt(w, t);
      expect([d.phase, d.moving], `at ${t}`).toEqual(['gone', false]);
    }
  });

  it('a Leave is the newest event of why.stamps [wr261204-y13.2]', () => {
    const w = standingOffDoor();
    w.event(ev('Turn', 2, 1, 1260, { dir: 'North', acceptedAtMs: 1255 }));
    w.event(leaveAt(1500, { acceptedAtMs: 1450 }));
    const d = drawAt(w, 1300, AT_DOOR);
    expect([d.why.stamps.eventFromSlotMs, d.why.stamps.eventAcceptedAtMs]).toEqual([1500, 1450]);
  });
});

/** The three ways a remote leaves, each dated 5000: past every frame drawn below. */
const LEFT_BY: readonly [string, (w: RemoteWatcher) => void][] = [
  ['leave(atMs)', (w) => w.leave(5000)],
  ['a row of another zone', (w) => w.row(otherZoneRow(5000))],
  ['a Leave event', (w) => w.event(leaveAt(5000))],
];

describe('RemoteWatcher: a change event for a remote that has left', () => {
  it.each(
    LEFT_BY,
  )('by %s: a `from` 2 tiles ahead of the drawn position, its steps not due, places the remote on it on the next frame, facing prevDir [rb-173 C2.1 at once]', (_name, leave) => {
    const w = atRest({ facing: 'North' });
    drawAt(w, 1300);
    leave(w);
    w.event(ev('Turn', 2, 1, 3000, { dir: 'South' }));
    const d = drawAt(w, 1310);
    expect([d.phase, d.why.branch]).toEqual(['present', 'place']);
    expect([d.x, d.y, d.facing]).toEqual([2, 1, 'East']);
    expect(kindsAndSlots(d)).toEqual([['turn', 3000]]);
  });

  it.each(
    LEFT_BY,
  )('by %s: a `from` 1 tile ahead of the drawn position is not a placing, and its step is walked [rb-173 C2.1 at once]', (_name, leave) => {
    const w = atRest();
    drawAt(w, 1300);
    leave(w);
    w.event(ev('Turn', 1, 1, 1600, { dir: 'South' }));
    const d = drawAt(w, 1310);
    expect([d.phase, d.why.branch, d.x]).toEqual(['present', 'stand', 0]);
    expect(stepsOf(d)).toEqual([[0, 1, 1400, 1400, 200, false]]);
    const mid = drawAt(w, 1500);
    expect([mid.phase, mid.why.branch]).toEqual(['present', 'known']);
    expect(mid.x).toBeCloseTo(0.5, 9);
  });

  it.each(
    LEFT_BY,
  )('by %s: a `from` on the known tile, 2 tiles from the drawn position, places the remote on it on the next frame [rb-173 C2.1 at once]', (_name, leave) => {
    const w = atRest();
    w.row(row(2, 1, { held: false, slotMs: 2000, writtenAtMs: 1000 }));
    expect(drawAt(w, 1300).x).toBe(0);
    leave(w);
    w.event(ev('Turn', 2, 1, 2200, { dir: 'South' }));
    const d = drawAt(w, 1310);
    expect([d.phase, d.why.branch]).toEqual(['present', 'place']);
    expect([d.x, d.y, d.facing]).toEqual([2, 1, 'East']);
    expect(kindsAndSlots(d)).toEqual([['turn', 2200]]);
  });
});

describe('RemoteWatcher: a StopWarp fed before the row of the other zone', () => {
  it('a remote at rest 3 tiles from the door is walked to it, drawn at rest on it, then gone [rb-173 C2.1 due]', () => {
    const w = new RemoteWatcher(OPTS);
    w.row(row(0, 1, { held: false, slotMs: 0, writtenAtMs: 0 }));
    drawAt(w, 900, AT_DOOR);
    drawAt(w, 1300, AT_DOOR);
    w.event(stopWarp(1600));
    w.row(warpRow());
    const frames = drawFrames(w, 1310, 2200, AT_DOOR);
    const firstGone = frames.findIndex((f) => f.d.phase === 'gone');
    expect(firstGone, 'gone within the run').toBeGreaterThan(0);
    const present = frames.slice(0, firstGone);
    expectWalkedEast(present, 0);
    expect(present[0]?.d.x).toBe(0);
    const rest = last(present).d;
    expect([rest.x, rest.y, rest.moving]).toEqual([DOOR.x, DOOR.y, false]);
    for (const f of frames.slice(firstGone)) expect(f.d.phase, `at ${f.t}`).toBe('gone');
  });
});

// ============================================================================================

/** A remote standing on (0,1), drawn at 100 and 950, then a step slotted at 900 known at 1000:
 *  the step starts late, at render time 1000. */
function lateStep(opts: { readonly compress?: number } = {}): {
  readonly w: RemoteWatcher;
  readonly step: WatcherMove;
} {
  const w = new RemoteWatcher({ ...OPTS, ...opts });
  w.row(row(0, 1, { held: false, slotMs: 0 }));
  w.draw({ renderTimeMs: 100, walkable: always });
  w.draw({ renderTimeMs: 950, walkable: always });
  w.row(row(1, 1, { slotMs: 900, writtenAtMs: 890 }));
  const d = w.draw({ renderTimeMs: 1000, walkable: always });
  return { w, step: moveIn(d, (m) => isStep(m, 0, 1), 'late step') };
}

/** The inputs of lateStep fed to replay with no buffer and Delta 0: render time = wall time. */
const LATE_STEP_INPUTS: readonly WatcherInput[] = [
  rowIn(row(0, 1, { held: false, slotMs: 0 })),
  { type: 'frame', frame: { wallMs: 100, serverNowMs: 100, deltaMs: 0, walkable: always } },
  { type: 'frame', frame: { wallMs: 950, serverNowMs: 950, deltaMs: 0, walkable: always } },
  rowIn(row(1, 1, { slotMs: 900, writtenAtMs: 890 })),
  { type: 'frame', frame: { wallMs: 1000, serverNowMs: 1000, deltaMs: 0, walkable: always } },
];

describe('the watcher values: the flat buffer and the compression', () => {
  it('WATCHER_VALUES is frozen at an 80 ms buffer and compression 0.9 [wr261204-y12.1] [wr261204-y14.1]', () => {
    expect(WATCHER_VALUES).toEqual({ bufferMs: 80, compress: 0.9 });
    expect(Object.isFrozen(WATCHER_VALUES)).toBe(true);
  });

  it('watcherValues applies its overrides to WATCHER_VALUES [wr261204-y12.1] [wr261204-y14.1]', () => {
    expect(watcherValues()).toEqual({ bufferMs: 80, compress: 0.9 });
    expect(watcherValues({ bufferMs: 40 })).toEqual({ bufferMs: 40, compress: 0.9 });
    expect(watcherValues({ compress: 1 })).toEqual({ bufferMs: 80, compress: 1 });
    expect(watcherValues({ bufferMs: 0, compress: 0.5 })).toEqual({ bufferMs: 0, compress: 0.5 });
    expect(WATCHER_VALUES).toEqual({ bufferMs: 80, compress: 0.9 });
  });

  it('watcherValues refuses a buffer that is negative or not finite and a compression outside (0, 1] with a RangeError [wr261204-y12.1]', () => {
    for (const over of [
      { bufferMs: -1 },
      { bufferMs: Number.NaN },
      { bufferMs: Number.POSITIVE_INFINITY },
      { compress: 0 },
      { compress: -0.5 },
      { compress: 1.01 },
      { compress: Number.NaN },
    ]) {
      expect(() => watcherValues(over), JSON.stringify(over)).toThrow(RangeError);
    }
    expect(() => watcherValues({ bufferMs: 0, compress: 1 })).not.toThrow();
  });

  it('a RenderClock with compress 0.8 runs at 0.8 of wall time while ahead and 1/0.8 while behind [wr261204-y12.1]', () => {
    const ahead = new RenderClock({ stepMs: STEP_MS, compress: 0.8 });
    ahead.advance({ wallMs: 0, serverNowMs: 10_000, deltaMs: 50 }, true);
    const a = ahead.advance({ wallMs: 100, serverNowMs: 10_100, deltaMs: 150 }, true);
    expect(a.targetMs).toBe(9870);
    expect(a.renderTimeMs).toBeCloseTo(9870 + 0.8 * 100, 9);

    const behind = new RenderClock({ stepMs: STEP_MS, compress: 0.8 });
    behind.advance({ wallMs: 0, serverNowMs: 10_000, deltaMs: 50 }, true);
    const b = behind.advance({ wallMs: 100, serverNowMs: 10_300, deltaMs: 50 }, true);
    expect(b.targetMs).toBe(10_170);
    expect(b.renderTimeMs).toBeCloseTo(9870 + 100 / 0.8, 9);
  });

  it('a RenderClock with compress 1 runs at wall time ahead and behind, and fast false holds wall speed at 0.8 [wr261204-y12.1]', () => {
    const ahead = new RenderClock({ stepMs: STEP_MS, compress: 1 });
    ahead.advance({ wallMs: 0, serverNowMs: 10_000, deltaMs: 50 }, true);
    expect(
      ahead.advance({ wallMs: 100, serverNowMs: 10_100, deltaMs: 150 }, true).renderTimeMs,
    ).toBeCloseTo(9870 + 100, 9);

    const behind = new RenderClock({ stepMs: STEP_MS, compress: 1 });
    behind.advance({ wallMs: 0, serverNowMs: 10_000, deltaMs: 50 }, true);
    expect(
      behind.advance({ wallMs: 100, serverNowMs: 10_300, deltaMs: 50 }, true).renderTimeMs,
    ).toBeCloseTo(9870 + 100, 9);

    const held = new RenderClock({ stepMs: STEP_MS, compress: 0.8 });
    held.advance({ wallMs: 0, serverNowMs: 10_000, deltaMs: 50 }, true);
    expect(
      held.advance({ wallMs: 100, serverNowMs: 10_300, deltaMs: 50 }, false).renderTimeMs,
    ).toBeCloseTo(9870 + 100, 9);
  });

  it('a RemoteWatcher with compress 0.8 draws a late step over 160 ms [wr261204-y12.1]', () => {
    const { w, step } = lateStep({ compress: 0.8 });
    expect(step.startMs).toBe(1000);
    expect(step.durationMs).toBeCloseTo(0.8 * 200, 9);
    expect(w.draw({ renderTimeMs: 1090, walkable: always }).x).toBeCloseTo(90 / 160, 9);
  });

  it('a RemoteWatcher with compress 1 draws a late step over its full 200 ms [wr261204-y12.1]', () => {
    const { w, step } = lateStep({ compress: 1 });
    expect(step.startMs).toBe(1000);
    expect(step.durationMs).toBeCloseTo(200, 9);
    expect(w.draw({ renderTimeMs: 1090, walkable: always }).x).toBeCloseTo(90 / 200, 9);
  });

  it('a RemoteWatcher without compress draws a late step over 180 ms [wr261204-y12.1]', () => {
    const { step } = lateStep();
    expect(step.durationMs).toBeCloseTo(0.9 * 200, 9);
  });

  it('a RemoteWatcher with compress 0.8 draws a step known before its slot over the full 200 ms [wr261204-y12.1]', () => {
    const { w } = lateStep({ compress: 0.8 });
    w.draw({ renderTimeMs: 1090, walkable: always });
    w.row(row(2, 1, { slotMs: 1200, writtenAtMs: 1100 }));
    const d = w.draw({ renderTimeMs: 1100, walkable: always });
    const next = moveIn(d, (m) => isStep(m, 1, 2), 'on-time step');
    expect(next.startMs).toBe(1200);
    expect(next.durationMs).toBe(200);
  });

  it('replay hands compress to its clock: 0.8 of wall time while ahead [wr261204-y12.1]', () => {
    const inputs: WatcherInput[] = [
      rowIn(row(0, 1, { held: false })),
      { type: 'frame', frame: { wallMs: 0, serverNowMs: 10_000, deltaMs: 50, walkable: always } },
      {
        type: 'frame',
        frame: { wallMs: 100, serverNowMs: 10_100, deltaMs: 150, walkable: always },
      },
    ];
    const slow = replay({ ...OPTS, compress: 0.8 }, inputs);
    expect(last(slow).why.renderTimeMs).toBeCloseTo(9870 + 0.8 * 100, 9);
    expect(last(replay(OPTS, inputs)).why.renderTimeMs).toBeCloseTo(9870 + 0.9 * 100, 9);
  });

  it('replay hands compress to its watcher: a late step over 200 ms at 1, 160 ms at 0.8, 180 ms without [wr261204-y12.1]', () => {
    const durationAt = (compress?: number): number | null => {
      const opts =
        compress === undefined ? { ...OPTS, bufferMs: 0 } : { ...OPTS, bufferMs: 0, compress };
      const d = last(replay(opts, LATE_STEP_INPUTS));
      return moveIn(d, (m) => isStep(m, 0, 1), 'late step').durationMs;
    };
    expect(durationAt(1)).toBeCloseTo(200, 9);
    expect(durationAt(0.8)).toBeCloseTo(160, 9);
    expect(durationAt()).toBeCloseTo(180, 9);
  });
});

/** A frame input as the recorded case stores it: its functions left out. */
type RecordedFrame = Omit<ReplayFrame, 'walkable' | 'isWarp'>;
type RecordedInput =
  | { readonly type: 'row'; readonly row: WatcherRow }
  | { readonly type: 'event'; readonly event: WatcherEvent }
  | { readonly type: 'frame'; readonly frame: RecordedFrame };
interface RecordedDraw {
  readonly x: number;
  readonly y: number;
  readonly why: { readonly branch: string };
}
interface RecordedCase {
  readonly source: string;
  readonly generatedBy: string;
  readonly opts: {
    readonly stepMs: number;
    readonly turnMs: number;
    readonly bufferMs: number;
    readonly compress: number;
  };
  readonly map: { readonly width: number; readonly height: number; readonly walkable: string };
  readonly warps: readonly (readonly [number, number])[];
  readonly inputs: readonly RecordedInput[];
  readonly draws: readonly RecordedDraw[];
}

describe('replay: a case recorded on an earlier build', () => {
  let cached: RecordedCase | undefined;
  /** The committed case; a missing or unparsable file throws, so the tests fail, never skip. */
  const recorded = (): RecordedCase => {
    cached ??= JSON.parse(
      readFileSync(new URL('./remoteTimeline.fixture.json', import.meta.url), 'utf8'),
    ) as RecordedCase;
    return cached;
  };

  /** The recorded inputs, each frame given the case's map and warp tiles. */
  const inputsOf = (rc: RecordedCase): WatcherInput[] => {
    const { width, height, walkable } = rc.map;
    const open = (x: number, y: number): boolean =>
      x >= 0 && y >= 0 && x < width && y < height && walkable[y * width + x] === '1';
    const warp = (x: number, y: number): boolean =>
      rc.warps.some(([wx, wy]) => wx === x && wy === y);
    return rc.inputs.map(
      (input): WatcherInput =>
        input.type === 'frame'
          ? { type: 'frame', frame: { ...input.frame, walkable: open, isWarp: warp } }
          : input,
    );
  };

  // This build's replay draws every recorded frame exactly as the recording build drew it.
  it('replays every recorded frame to the recorded draw [wr261204-z.5]', () => {
    const rc = recorded();
    const got = JSON.parse(JSON.stringify(replay(rc.opts, inputsOf(rc)))) as unknown[];
    expect(got).toHaveLength(rc.draws.length);
    for (const [i, want] of rc.draws.entries()) {
      expect(got[i], `frame ${i}`).toStrictEqual(want);
    }
  });

  // The recorded case is a walk: enough frames, rows and events, motion across tiles.
  it('the recorded case is not vacuous [wr261204-z.5]', () => {
    const rc = recorded();
    const frames = rc.inputs.filter((i) => i.type === 'frame');
    expect(frames.length).toBeGreaterThanOrEqual(200);
    expect(rc.draws).toHaveLength(frames.length);
    expect(
      rc.inputs.some((i) => i.type === 'row'),
      'a row input',
    ).toBe(true);
    expect(
      rc.inputs.some((i) => i.type === 'event'),
      'an event input',
    ).toBe(true);
    const tiles = new Set(rc.draws.map((d) => `${Math.round(d.x)},${Math.round(d.y)}`));
    expect(tiles.size).toBeGreaterThanOrEqual(4);
    expect(
      rc.draws.some((d) => !Number.isInteger(d.x) || !Number.isInteger(d.y)),
      'a draw between tiles',
    ).toBe(true);
    const branches = new Set(rc.draws.map((d) => d.why.branch));
    expect(branches).toContain('known');
    expect(branches).toContain('stand');
  });
});
