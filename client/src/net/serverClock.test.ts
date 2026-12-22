// net/serverClock.test.ts — the per-connection server-time estimate: battle-window samples and the
// write-stamp clock with its Delta. Pure and node-only: no wall clock is read, every "local now" and
// every arrival time is an argument.
import { readFileSync } from 'node:fs';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { stillThereSeconds } from '../ui/battlePolicy';
import {
  type ClockWindowRow,
  DELTA_FALL_DIVISOR,
  DELTA_PERCENTILE,
  DELTA_SAMPLES,
  OFFSET_HOLD_GAP_MS,
  OFFSET_HOLD_WINDOW_MS,
  OFFSET_WINDOW_MS,
  RESET_BOUND_MS,
  RESET_RUN,
  RESET_SPAN_MS,
  ServerClock,
  type WriteStampRow,
} from './serverClock';

/** An arbitrary server epoch instant (ms). */
const SERVER = 1_700_000_000_000;
const row = (clockId: bigint, windowOpenMs: bigint | null): ClockWindowRow => ({
  clockId,
  windowOpenMs,
});

describe('ts-6b-7: ServerClock', () => {
  it('a client clock 60 s behind still counts the last minute of a window', () => {
    // WRONG IMPL KILLED: reading the raw device clock (50 s left by server time shows null); an
    // offset with the wrong sign (the countdown starts 120 s late); observing the FIRST sighting's
    // stale windowOpenMs; never observing the live transition; an estimate frozen at the observation
    // instant (it must tick with local time); a countdown that outlives the server deadline.
    const clock = new ServerClock();
    const behind = 60_000;
    const local = (serverMs: number): number => serverMs - behind;
    const deadline = BigInt(SERVER + 50_000);

    // First sighting (a snapshot row whose window opened long ago): remembered, nothing observed.
    clock.observeWindows([row(1n, BigInt(SERVER - 400_000))], local(SERVER - 1_000));
    expect(
      clock.now(local(SERVER)),
      'a first sighting leaves the estimate on the device clock',
    ).toBe(local(SERVER));
    // The live transition: the window opened "now" by the server's clock, seen at the device's.
    clock.observeWindows([row(1n, BigInt(SERVER))], local(SERVER));

    expect(clock.now(local(SERVER)), 'the estimate is the server instant').toBe(SERVER);
    expect(
      stillThereSeconds(deadline, local(SERVER)),
      'the raw device clock sees 110 s left: no countdown',
    ).toBeNull();
    expect(stillThereSeconds(deadline, clock.now(local(SERVER))), '50 s left by server time').toBe(
      50,
    );
    expect(
      stillThereSeconds(deadline, clock.now(local(SERVER + 10_000))),
      'ticks down with local time',
    ).toBe(40);
    expect(stillThereSeconds(deadline, clock.now(local(SERVER + 49_001))), 'the last second').toBe(
      1,
    );
    expect(
      stillThereSeconds(deadline, clock.now(local(SERVER + 50_000))),
      'null at the server deadline',
    ).toBeNull();
    expect(
      stillThereSeconds(deadline, clock.now(local(SERVER + 80_000))),
      'null past the server deadline',
    ).toBeNull();
  });

  it('now() is the device clock exactly before any observation', () => {
    // WRONG IMPL KILLED: an initial offset other than 0 (NaN, a guessed skew); now() ignoring its
    // argument.
    const clock = new ServerClock();
    expect(clock.now(12_345)).toBe(12_345);
    expect(clock.now(0)).toBe(0);
  });

  it('observe sets offset = serverMs - localNowMs and the latest call wins', () => {
    // WRONG IMPL KILLED: keeping the first sample; averaging or taking the min / max of samples (a
    // device clock step would never recover); the offset sign flipped.
    const clock = new ServerClock();
    clock.observe(10_000, 4_000);
    expect(clock.now(4_000)).toBe(10_000);
    expect(clock.now(9_000), 'local time still ticks').toBe(15_000);
    clock.observe(50_000, 49_000);
    expect(clock.now(49_000), 'the latest observation replaced the offset').toBe(50_000);
    expect(clock.now(50_000)).toBe(51_000);
    clock.observe(80_000, 90_000);
    expect(clock.now(90_000), 'a server BEHIND the device works too').toBe(80_000);
  });

  it('a non-finite argument is ignored and leaves the offset unchanged', () => {
    // WRONG IMPL KILLED: an offset poisoned to NaN / Infinity (every countdown goes null forever);
    // a non-finite sample replacing a good one.
    const clock = new ServerClock();
    clock.observe(Number.NaN, 5);
    clock.observe(5, Number.NaN);
    clock.observe(Number.POSITIVE_INFINITY, 5);
    clock.observe(5, Number.NEGATIVE_INFINITY);
    expect(clock.now(1_000), 'before any good sample: device clock').toBe(1_000);
    clock.observe(7_000, 1_000);
    clock.observe(Number.NaN, 2_000);
    clock.observe(9_000, Number.POSITIVE_INFINITY);
    expect(clock.now(2_000), 'the good offset (6000) survives').toBe(8_000);
  });

  it('a first sighting observes nothing and a change on a known id observes the new window', () => {
    // WRONG IMPL KILLED: observing every row on every batch (a snapshot's stale row skews the
    // estimate); never observing a change; observing with the wrong local instant.
    const clock = new ServerClock();
    clock.observeWindows([row(1n, 111n), row(2n, 222n)], 5_000);
    expect(clock.now(5_000), 'two first sightings: nothing observed').toBe(5_000);
    clock.observeWindows([row(1n, 111n), row(2n, 9_999n)], 6_000);
    expect(clock.now(6_000), 'row 2 changed: offset = 9999 - 6000').toBe(9_999);
    expect(clock.now(7_000)).toBe(10_999);
  });

  it('an unchanged re-delivery does not re-observe, so a later local time cannot drag the offset', () => {
    // WRONG IMPL KILLED: observing a row on every batch it is present in (the estimate would freeze
    // at the latest batch's local time and drift by the whole elapsed window).
    const clock = new ServerClock();
    clock.observeWindows([row(1n, 1_000n)], 100);
    clock.observeWindows([row(1n, 20_000n)], 10_000);
    expect(clock.now(10_000)).toBe(20_000);
    clock.observeWindows([row(1n, 20_000n)], 50_000);
    expect(clock.now(50_000), 'offset stays 10000 (not re-derived at 50000)').toBe(60_000);
    clock.observeWindows([], 60_000);
    clock.observeWindows([row(1n, 20_000n)], 70_000);
    expect(clock.now(70_000), 'an empty batch and a repeat change nothing').toBe(80_000);
  });

  it('a device clock step recovers at the next window: the latest observation wins', () => {
    // WRONG IMPL KILLED: a clock that keeps the first window's offset after the device clock was
    // corrected (the countdown stays 60 s off for the whole session).
    const clock = new ServerClock();
    clock.observeWindows([row(1n, 0n)], 0);
    clock.observeWindows([row(1n, BigInt(SERVER))], SERVER - 60_000);
    expect(clock.now(SERVER - 60_000)).toBe(SERVER);
    // The device clock is stepped right; the next window opens.
    clock.observeWindows([row(1n, BigInt(SERVER + 300_000))], SERVER + 300_000);
    expect(clock.now(SERVER + 300_000), 'offset back to 0').toBe(SERVER + 300_000);
  });

  it('null to a value counts as a new window, a value to null observes nothing', () => {
    // WRONG IMPL KILLED: forgetting a null (a null -> value change would read as first); observing
    // on a change to null; not remembering the null so the next real window is missed.
    const clock = new ServerClock();
    clock.observeWindows([row(1n, null)], 1_000);
    clock.observeWindows([row(1n, 8_000n)], 2_000);
    expect(clock.now(2_000), 'null -> value: observed').toBe(8_000);
    clock.observeWindows([row(1n, null)], 3_000);
    expect(clock.now(3_000), 'value -> null: nothing observed (offset kept: 6000)').toBe(9_000);
    clock.observeWindows([row(1n, 40_000n)], 4_000);
    expect(clock.now(4_000), 'null -> value later IS a new window').toBe(40_000);
  });

  it('forgetWindows makes the next sighting of each id first again but keeps the offset', () => {
    // WRONG IMPL KILLED: forgetWindows that never forgets (a reconnect snapshot row skews the
    // estimate); one that resets the offset to 0 (the countdown jumps back to the device clock).
    const clock = new ServerClock();
    clock.observeWindows([row(1n, 0n)], 0);
    clock.observeWindows([row(1n, 5_000n)], 1_000);
    expect(clock.now(1_000)).toBe(5_000);
    clock.forgetWindows();
    expect(clock.now(1_000), 'the offset (4000) is kept').toBe(5_000);
    clock.observeWindows([row(1n, 900_000n)], 2_000);
    expect(clock.now(2_000), 'a changed row after a forget is a FIRST sighting').toBe(6_000);
    clock.observeWindows([row(1n, 30_000n)], 3_000);
    expect(clock.now(3_000), 'and the change after that is live again').toBe(30_000);
  });

  it('clock ids past 2^53 stay distinct', () => {
    // WRONG IMPL KILLED: keying the memory on Number(clockId) (two ids past 2^53 collapse, so the
    // second reads as a changed window on a first batch); a Number-compared windowOpenMs.
    const a = 2n ** 53n;
    const b = a + 1n;
    const clock = new ServerClock();
    clock.observeWindows([row(a, 100n), row(b, 200n)], 1_000);
    expect(clock.now(1_000), 'two distinct first sightings: nothing observed').toBe(1_000);
    clock.observeWindows([row(a, 100n), row(b, 5_000n)], 2_000);
    expect(clock.now(2_000), 'only b changed').toBe(5_000);
  });
});

// ---- the write-stamp clock ---------------------------------------------------------------------

/** The zone the watcher draws in every offer below, and two zones it does not draw. */
const DRAWN = 1;
const OTHER = 2;
const THIRD = 3;

/** One `character` row of zone `zoneId` offered to the clock at local time `arrival`, while the
 *  watcher draws `drawn`; an update's row was in `fromZoneId` before it. */
interface Offer {
  readonly kind: 'insert' | 'update';
  readonly written: number;
  readonly moveStarted: number;
  readonly arrival: number;
  readonly zoneId: number;
  readonly fromZoneId: number;
  readonly drawn: number;
}
/** A same-zone update of the drawn zone. */
const upd = (written: number, arrival: number, moveStarted: number = written): Offer => ({
  kind: 'update',
  written,
  moveStarted,
  arrival,
  zoneId: DRAWN,
  fromZoneId: DRAWN,
  drawn: DRAWN,
});
/** A subscription insert of a row of the drawn zone. */
const ins = (written: number, arrival: number): Offer => ({
  ...upd(written, arrival),
  kind: 'insert',
});
const offer = (clock: ServerClock, o: Offer): void => {
  clock.offerRow(
    o.kind === 'insert' ? { kind: 'insert' } : { kind: 'update', fromZoneId: o.fromZoneId },
    { zoneId: o.zoneId, writtenAtMs: BigInt(o.written), moveStartedAtMs: BigInt(o.moveStarted) },
    o.arrival,
    o.drawn,
  );
};

/** The rows that are no sample whatever their stamps: each turns a drawn-zone update into one. */
const NOISE: [string, (o: Offer) => Offer][] = [
  ['an update of a zone not drawn', (o) => ({ ...o, zoneId: OTHER, fromZoneId: OTHER })],
  ['an update of the drawn zone`s row while another is drawn', (o) => ({ ...o, drawn: OTHER })],
  ['a zone-changing update into the drawn zone', (o) => ({ ...o, fromZoneId: OTHER })],
  ['a zone-changing update out of the drawn zone', (o) => ({ ...o, zoneId: OTHER })],
  [
    'a zone-changing update between two zones not drawn',
    (o) => ({ ...o, zoneId: OTHER, fromZoneId: THIRD }),
  ],
];
const ZONE_CHANGES = NOISE.filter(([name]) => name.startsWith('a zone-changing'));
const FOREIGN = NOISE.filter(([name]) => !name.startsWith('a zone-changing'));

interface ClockState {
  readonly offset: number;
  readonly delta60: number | undefined;
  readonly delta30: number | undefined;
  readonly samples: number;
}
const state = (clock: ServerClock): ClockState => ({
  offset: clock.offsetMs(),
  delta60: clock.deltaMs(16.7),
  delta30: clock.deltaMs(33.3),
  samples: clock.sampleCount(),
});

/** One event of a twin run: `stamps` reaches the clock fed the write stamps alone (absent: that
 *  clock gets nothing), `offered` reaches the clock under test. */
interface TwinEvent {
  readonly stamps?: Offer;
  readonly offered: Offer;
}
const both = (o: Offer): TwinEvent => ({ stamps: o, offered: o });
const only = (o: Offer): TwinEvent => ({ offered: o });

/** Feeds the twins, compares them after every event, and returns the stamps-only clock. */
const runTwin = (events: readonly TwinEvent[]): ServerClock => {
  const stampsOnly = new ServerClock();
  const offered = new ServerClock();
  for (const [i, e] of events.entries()) {
    if (e.stamps) offer(stampsOnly, e.stamps);
    offer(offered, e.offered);
    expect(state(offered), `after event ${i}`).toEqual(state(stampsOnly));
  }
  return stampsOnly;
};

/** Feeds the twins like runTwin but compares only the sample count after every event (a non-sample
 *  update is an offset observation, so offset and Delta may differ); returns the offered clock. */
const runCounted = (events: readonly TwinEvent[]): ServerClock => {
  const stampsOnly = new ServerClock();
  const offered = new ServerClock();
  for (const [i, e] of events.entries()) {
    if (e.stamps) offer(stampsOnly, e.stamps);
    offer(offered, e.offered);
    expect(offered.sampleCount(), `samples after event ${i}`).toBe(stampsOnly.sampleCount());
  }
  return offered;
};

/** A local link: one write per 100 ms, server ahead of the device by LINK_OFFSET, 0-3 ms transit
 *  from a fixed table. */
const LINK_OFFSET = 90_000;
const JITTER: readonly number[] = [0, 2, 1, 3, 1, 0, 3, 2, 2, 0, 1, 3, 0, 3, 2, 1];
const linkStamp = (k: number): number => 100_000 + 100 * k;
const onTime = (k: number): number => linkStamp(k) - LINK_OFFSET + (JITTER[k % JITTER.length] ?? 0);
/** Write k arriving with no transit at all (lateness 0), or `ms` after that. */
const exact = (k: number): Offer => upd(linkStamp(k), linkStamp(k) - LINK_OFFSET);
const lateBy = (k: number, ms: number): Offer => upd(linkStamp(k), linkStamp(k) - LINK_OFFSET + ms);
const feedExact = (clock: ServerClock, from: number, to: number): void => {
  for (let k = from; k <= to; k++) offer(clock, exact(k));
};

/** For every ring fill 3..200: the pair arrives after that many on-time writes, then 64 more
 *  on-time writes; returns one line per fill where Delta passed 200 or did not come back within
 *  5 ms of its value before the pair. */
const pairRecoveryFailures = (pair: number | 'bunched'): string[] => {
  const failures: string[] = [];
  for (let n = 3; n <= 200; n++) {
    const clock = new ServerClock({ stepMs: 200 });
    const feed = (k: number, arrival: number): void => offer(clock, upd(linkStamp(k), arrival));
    for (let k = 0; k < n; k++) feed(k, onTime(k));
    const prior = clock.deltaMs(16.7);
    if (prior === undefined) {
      failures.push(`n=${n}: no Delta before the pair`);
      continue;
    }
    const seen: (number | undefined)[] = [];
    if (pair === 'bunched') {
      feed(n, onTime(n + 1));
      seen.push(clock.deltaMs(16.7));
      feed(n + 1, onTime(n + 1));
    } else {
      feed(n, onTime(n) + pair);
      seen.push(clock.deltaMs(16.7));
      feed(n + 1, onTime(n + 1) + pair);
    }
    seen.push(clock.deltaMs(16.7));
    const following: (number | undefined)[] = [];
    for (let i = 1; i <= 64; i++) {
      feed(n + 1 + i, onTime(n + 1 + i));
      following.push(clock.deltaMs(16.7));
    }
    const all = [...seen, ...following];
    const bad = all.findIndex((d) => d === undefined || d > 200);
    if (bad >= 0) failures.push(`n=${n}: Delta ${all[bad]} at step ${bad} of the pair and after`);
    if (!following.some((d) => d !== undefined && Math.abs(d - prior) <= 5)) {
      failures.push(
        `n=${n}: Delta not within 5 ms of ${prior} in 64 samples (last ${following[63]})`,
      );
    }
  }
  return failures;
};

/** Ten writes 100 ms apart arriving with no transit: offset 90_000, Delta at the frame floor. */
const steadyClock = (): ServerClock => {
  const clock = new ServerClock({ stepMs: 200 });
  feedExact(clock, 0, 9);
  return clock;
};

/** steadyClock's ten writes as twin events, reaching both clocks. */
const steady = (): TwinEvent[] => Array.from({ length: 10 }, (_, k) => both(exact(k)));
/** Three drawn-zone updates 100 ms apart from (stamp, arrival), the middle one 1 ms late: any
 *  hidden state the events before left (last stamp, reset run, window) shows in the compared
 *  state. */
const probe = (stamp: number, arrival: number): TwinEvent[] =>
  [0, 1, 2].map((i) => both(upd(stamp + 100 * i, arrival + 100 * i + (i % 2))));

describe('wr261204-p: the write-stamp clock', () => {
  it('pins each exported tuning constant [wr261204-y11.1]', () => {
    expect({
      OFFSET_WINDOW_MS,
      OFFSET_HOLD_WINDOW_MS,
      OFFSET_HOLD_GAP_MS,
      DELTA_SAMPLES,
      DELTA_FALL_DIVISOR,
      RESET_BOUND_MS,
      RESET_RUN,
      RESET_SPAN_MS,
    }).toEqual({
      OFFSET_WINDOW_MS: 17_000,
      OFFSET_HOLD_WINDOW_MS: 60_000,
      OFFSET_HOLD_GAP_MS: 32,
      DELTA_SAMPLES: 64,
      DELTA_FALL_DIVISOR: 6,
      RESET_BOUND_MS: 1_000,
      RESET_RUN: 8,
      RESET_SPAN_MS: 1_000,
    });
  });

  // ---- p.2: only write stamps of updates are samples ----

  it('an insert as the very first row is no sample: Delta undefined, count 0, offset the fallback [wr261204-p.2]', () => {
    const clock = new ServerClock({ fallbackOffsetMs: 7_000 });
    offer(clock, ins(100_000, 10_000));
    expect(clock.deltaMs(16.7)).toBeUndefined();
    expect(clock.sampleCount()).toBe(0);
    expect(clock.offsetMs()).toBe(7_000);
    // Positive control: the same row as an update is a sample.
    offer(clock, upd(100_000, 10_000));
    expect(clock.sampleCount()).toBe(1);
    expect(clock.offsetMs()).toBe(90_000);
  });

  it('subscription inserts, offset-raising or older, leave the clock as the updates alone set it [wr261204-p.2]', () => {
    const fed = runTwin([
      only(ins(100_000, 10_000)),
      both(upd(100_100, 10_102)),
      only(ins(100_150, 10_110)),
      both(upd(100_200, 10_201)),
      only(ins(100_050, 10_250)),
      both(upd(100_300, 10_301)),
      only(ins(100_400, 10_330)),
      both(upd(100_400, 10_401)),
    ]);
    expect(state(fed)).toEqual({ offset: 89_999, delta60: 16.7, delta30: 33.3, samples: 4 });
  });

  it('an update older than the last sampled stamp changes no offset, Delta or count, even one that would raise the offset [wr261204-p.2]', () => {
    const fed = runTwin([
      both(upd(100_000, 10_003)),
      both(upd(100_100, 10_102)),
      both(upd(100_200, 10_201)),
      // 50 ms older, and stamp - arrival = 90_010 would be a new max.
      only(upd(100_150, 10_140)),
      // 80 ms older and 89 ms late: would raise Delta.
      only(upd(100_120, 10_210)),
      both(upd(100_300, 10_302)),
    ]);
    expect(state(fed)).toEqual({ offset: 89_999, delta60: 16.7, delta30: 33.3, samples: 4 });
  });

  it('rows sharing the last sampled stamp are one sample, however late they arrive [wr261204-p.2]', () => {
    const fed = runTwin([
      both(upd(100_000, 10_002)),
      both(upd(100_100, 10_101)),
      only(upd(100_100, 10_180)),
      only(upd(100_100, 10_181)),
      both(upd(100_200, 10_201)),
    ]);
    expect(state(fed)).toEqual({ offset: 89_999, delta60: 16.7, delta30: 33.3, samples: 3 });
  });

  it.each([
    1, 275, 550,
  ])('a move_started_at_ms %i ms ahead of written_at_ms leaves the clock as the write stamps set it [wr261204-p.2]', (lead) => {
    const rows: readonly (readonly [number, number])[] = [
      [100_000, 10_002],
      [100_100, 10_101],
      [100_200, 10_201],
      [100_300, 10_300],
    ];
    const fed = runTwin(
      rows.map(([w, a]) => ({ stamps: upd(w, a), offered: upd(w, a, w + lead) })),
    );
    expect(state(fed)).toEqual({ offset: 90_000, delta60: 16.7, delta30: 33.3, samples: 4 });
  });

  it('a newer write is a sample even when its move_started_at_ms is below the previous one [wr261204-p.2]', () => {
    // [written, arrival, lead]: the fourth row's move start (100_300) is below the third's (100_750).
    const rows: readonly (readonly [number, number, number])[] = [
      [100_000, 10_002, 1],
      [100_100, 10_101, 275],
      [100_200, 10_201, 550],
      [100_300, 10_301, 0],
      [100_400, 10_401, 550],
      [100_500, 10_500, 0],
    ];
    const fed = runTwin(
      rows.map(([w, a, lead]) => ({ stamps: upd(w, a), offered: upd(w, a, w + lead) })),
    );
    expect(state(fed)).toEqual({ offset: 90_000, delta60: 16.7, delta30: 33.3, samples: 6 });
  });

  // ---- p.2: only the drawn zone's same-zone updates are samples ----

  it.each(
    ZONE_CHANGES,
  )('%s, older within the bound, offset-raising or newer, is an offset observation only: the samples are the drawn zone`s updates alone [wr261204-p.2] [wr261204-y11.1]', (_name, noise) => {
    const events: TwinEvent[] = [
      both(upd(100_000, 10_002)),
      both(upd(100_100, 10_101)),
      both(upd(100_200, 10_201)),
      // 50 ms older than the last sampled stamp, and stamp - arrival = 90_010 would be a new max.
      only(noise(upd(100_150, 10_140))),
      // 80 ms older and 89 ms late: would raise Delta.
      only(noise(upd(100_120, 10_210))),
      // Newer, each raising the offset (90_045, 90_064).
      only(noise(upd(100_260, 10_215))),
      only(noise(upd(100_280, 10_216))),
      // Below both newer noise stamps, above the last drawn one: a sample.
      both(upd(100_250, 10_251)),
      ...probe(100_350, 10_351),
    ];
    // kills: an observation stamped at or below the last sampled stamp dropped.
    // The samples' v are 89_998, 89_999, 89_999 (m = M = 89_999, raw 1: lateness 1, 0, 0); the
    // older noise row's v 90_010 is a new max of both windows: g 0, offset 90_010. Ring lateness
    // against it 12, 11, 11: p95 of three (rank 3) is 12 > raw 1, so raw rises to 12.
    const older = runCounted(events.slice(0, 4));
    expect(older.offsetMs(), 'the older noise row is taken').toBe(90_010);
    expect(older.deltaMs(0), 'raw re-read against it').toBe(12);
    const fed = runCounted(events);
    // The offset is the largest v, 90_064, an observation's; the drawn rows' lateness against it
    // is 65 or 66, and the p95 of seven is 66.
    expect(state(fed)).toEqual({ offset: 90_064, delta60: 66, delta30: 66, samples: 7 });
  });

  it.each(
    FOREIGN,
  )('%s, stamped newer and interleaved with the drawn zone`s updates, is an offset observation only, and a later drawn stamp below the foreign one is a sample [wr261204-p.2] [wr261204-y11.1]', (_name, noise) => {
    const fed = runCounted([
      both(upd(100_000, 10_002)),
      only(noise(upd(100_300, 10_050))),
      // Below the foreign 100_300, newer than the last drawn 100_000: a sample.
      both(upd(100_100, 10_101)),
      only(noise(upd(100_400, 10_150))),
      both(upd(100_200, 10_201)),
      only(noise(upd(100_500, 10_250))),
      both(upd(100_300, 10_301)),
      ...probe(100_400, 10_401),
    ]);
    // The foreign rows' v (90_250) is the offset; the drawn rows read 251-252 ms late, capped at 200.
    expect(state(fed)).toEqual({ offset: 90_250, delta60: 200, delta30: 200, samples: 7 });
  });

  it.each(
    NOISE,
  )('%s stamped 5 s newer than the next drawn-zone update lifts the offset as an observation but does not move the last sampled stamp [wr261204-p.2] [wr261204-y11.1]', (_name, noise) => {
    const fed = runCounted([
      ...steady(),
      only(noise(upd(106_000, 10_950))),
      ...probe(linkStamp(10), linkStamp(10) - LINK_OFFSET),
    ]);
    // v = 95_050 is the offset; the three probe samples are each 5 s below it: Delta at the cap.
    expect(state(fed)).toEqual({ offset: 95_050, delta60: 200, delta30: 200, samples: 13 });
  });

  it.each(
    NOISE,
  )('%s beyond the bound, interleaved with seven beyond-bound drawn-zone updates over more than 1 s, does not count toward the reset run [wr261204-p.2]', (_name, noise) => {
    const events: TwinEvent[] = [...steady()];
    for (let i = 0; i < 7; i++) {
      events.push(both(upd(101_000 + 200 * i, 16_000 + 200 * i))); // 85_000: 5 s late
      events.push(only(noise(upd(101_100 + 200 * i, 16_100 + 200 * i))));
    }
    const fed = runTwin([...events, ...probe(107_500, 17_500)]);
    expect(fed.offsetMs(), 'not restarted').toBe(LINK_OFFSET);
    expect(fed.sampleCount()).toBe(20);
  });

  it.each(
    NOISE,
  )('eight of %s beyond the bound over more than 1 s restart nothing [wr261204-p.2]', (_name, noise) => {
    const events: TwinEvent[] = [...steady()];
    for (let i = 0; i < 8; i++) events.push(only(noise(upd(101_000 + 150 * i, 16_000 + 150 * i))));
    const fed = runTwin([...events, ...probe(107_500, 17_500)]);
    expect(fed.offsetMs(), 'not restarted').toBe(LINK_OFFSET);
    expect(fed.sampleCount()).toBe(13);
  });

  it.each(
    NOISE,
  )('%s within the bound inside a drawn-zone run of eight beyond-bound updates over 1050 ms does not end the run [wr261204-p.2]', (_name, noise) => {
    const late = (i: number): TwinEvent => both(upd(101_000 + 150 * i, 16_000 + 150 * i)); // 85_000
    const fed = runTwin([
      ...steady(),
      late(0),
      late(1),
      late(2),
      late(3),
      only(noise(upd(106_520, 16_520))), // 90_000: within the bound
      late(4),
      late(5),
      late(6),
      late(7),
      // Probe on the restarted estimate.
      both(upd(102_200, 17_200)),
      both(upd(102_300, 17_301)),
      both(upd(102_400, 17_400)),
    ]);
    expect(fed.offsetMs(), 'the run restarted the estimate').toBe(85_000);
  });

  // ---- p.6: Delta after a late or bunched pair ----

  it.each([
    50, 150, 400, 900,
  ])('a pair %i ms late at every ring fill brings Delta back within 5 ms in 64 samples and never past 200 [wr261204-p.6]', (lateMs) => {
    expect(pairRecoveryFailures(lateMs)).toEqual([]);
  });

  it('a bunched pair at every ring fill brings Delta back within 5 ms in 64 samples and never past 200 [wr261204-p.6]', () => {
    expect(pairRecoveryFailures('bunched')).toEqual([]);
  });

  it('a 900 ms late sample on a short ring caps Delta at STEP_MS exactly [wr261204-p.6]', () => {
    for (const stepMs of [200, 150]) {
      const clock = new ServerClock({ stepMs });
      offer(clock, exact(0));
      offer(clock, lateBy(1, 900));
      expect(clock.deltaMs(16.7), `stepMs ${stepMs}`).toBe(stepMs);
      expect(clock.deltaMs(33.3), `stepMs ${stepMs}`).toBe(stepMs);
    }
  });

  it('zero lateness gives the frame floor exactly at 16.7 and 33.3 [wr261204-p.6]', () => {
    const clock = steadyClock();
    expect(clock.deltaMs(16.7)).toBe(16.7);
    expect(clock.deltaMs(33.3)).toBe(33.3);
  });

  it('on a full ring of 64, three high samples leave Delta and the fourth sets it at once to the 61st smallest [wr261204-p.6]', () => {
    const clock = new ServerClock({ stepMs: 200 });
    feedExact(clock, 0, 63);
    offer(clock, lateBy(64, 100));
    expect(clock.deltaMs(16.7)).toBe(16.7);
    offer(clock, lateBy(65, 110));
    expect(clock.deltaMs(16.7)).toBe(16.7);
    offer(clock, lateBy(66, 120));
    expect(clock.deltaMs(16.7)).toBe(16.7);
    offer(clock, lateBy(67, 130));
    expect(clock.deltaMs(16.7)).toBe(100);
  });

  it('a falling Delta moves by (p - raw) / 6 per sample [wr261204-p.6]', () => {
    // Ring: one 0, one 120, then 12s. Nearest-rank p95 is 120 up to 19 entries, 12 from 20.
    const clock = new ServerClock({ stepMs: 200 });
    offer(clock, exact(0));
    offer(clock, lateBy(1, 120));
    for (let k = 2; k <= 18; k++) offer(clock, lateBy(k, 12));
    expect(clock.deltaMs(16.7)).toBe(120);
    offer(clock, lateBy(19, 12));
    expect(clock.deltaMs(16.7)).toBe(102); // 120 + (12 - 120) / 6
    offer(clock, lateBy(20, 12));
    expect(clock.deltaMs(16.7)).toBe(87); // 102 + (12 - 102) / 6
  });

  it('a sample leaves the Delta ring 64 samples later', () => {
    const clock = new ServerClock({ stepMs: 200 });
    feedExact(clock, 0, 63);
    offer(clock, lateBy(64, 100));
    offer(clock, lateBy(65, 110));
    offer(clock, lateBy(66, 120));
    offer(clock, lateBy(67, 130));
    feedExact(clock, 68, 127);
    expect(clock.deltaMs(16.7), 'four high samples still in the ring').toBe(100);
    offer(clock, exact(128));
    expect(clock.deltaMs(16.7), 'the 100 left: falls a sixth toward 0').toBeCloseTo(250 / 3, 9);
    offer(clock, exact(129));
    expect(clock.deltaMs(16.7)).toBeCloseTo(625 / 9, 9);
  });

  // ---- offset ----

  it('the offset is the max of stamp - arrival over 17 s of arrival, lifted by (64 - gap) / 2 while a larger one is within 60 s [wr261204-y11.1]', () => {
    const clock = new ServerClock();
    const at = (k: number): void => offer(clock, upd(99_950 + 100 * k, 9_950 + 100 * k)); // 90_000
    offer(clock, upd(100_000, 9_950)); // 90_050
    offer(clock, upd(100_050, 10_050)); // 90_000
    expect(clock.offsetMs(), 'the max, not the latest').toBe(90_050);
    for (let k = 2; k <= 170; k++) at(k);
    expect(clock.offsetMs(), 'newest arrival 26_950: exactly 17 s after 9_950').toBe(90_050);
    at(171);
    expect(clock.offsetMs(), 'm 90_000, M 90_050: gap 50 lifts m by (64 - 50) / 2').toBe(90_007);
    for (let k = 172; k <= 600; k++) at(k);
    expect(clock.offsetMs(), 'newest arrival 69_950: exactly 60 s after 9_950').toBe(90_007);
    at(601);
    expect(clock.offsetMs(), 'the 90_050 sample left the 60 s window').toBe(90_000);
  });

  it('lateness is measured against the current offset, not the one at the sample', () => {
    const clock = new ServerClock({ stepMs: 200 });
    offer(clock, upd(100_000, 10_000)); // 90_000
    offer(clock, upd(100_100, 10_200)); // 89_900: 100 late
    expect(clock.deltaMs(16.7)).toBe(100);
    offer(clock, upd(100_300, 10_250)); // 90_050: offset +50, latenesses 50, 150, 0
    expect(clock.offsetMs()).toBe(90_050);
    expect(clock.deltaMs(16.7)).toBe(150);
  });

  it('a sample raising the offset by more than 1000 empties the ring and raw falls from where it was', () => {
    const clock = new ServerClock({ stepMs: 200 });
    offer(clock, upd(100_000, 10_000));
    offer(clock, upd(100_100, 10_200));
    offer(clock, upd(100_300, 10_250));
    offer(clock, upd(101_600, 10_350)); // 91_250: +1200
    expect(clock.offsetMs()).toBe(91_250);
    expect(clock.deltaMs(16.7)).toBe(125); // 150 + (0 - 150) / 6
    offer(clock, upd(101_700, 10_450));
    expect(clock.deltaMs(16.7)).toBeCloseTo(625 / 6, 9); // 125 + (0 - 125) / 6
  });

  it('a sample raising the offset by exactly 1000 keeps the ring', () => {
    const clock = new ServerClock({ stepMs: 200 });
    offer(clock, upd(100_000, 10_000));
    offer(clock, upd(100_100, 10_200));
    offer(clock, upd(100_300, 10_250));
    offer(clock, upd(101_400, 10_350)); // 91_050: +1000, latenesses 1050, 1150, 1000, 0
    expect(clock.offsetMs()).toBe(91_050);
    expect(clock.deltaMs(16.7)).toBe(200);
  });

  // ---- reset ----

  it('8 updates 5 s late over 1050 ms restart the estimate on the last one', () => {
    const clock = steadyClock();
    for (let i = 0; i < 8; i++) offer(clock, upd(101_000 + 150 * i, 16_000 + 150 * i)); // 85_000
    expect(clock.offsetMs()).toBe(85_000);
    expect(clock.deltaMs(16.7)).toBe(16.7);
  });

  it('7 updates 5 s late over 900 ms keep the estimate', () => {
    const clock = steadyClock();
    for (let i = 0; i < 7; i++) offer(clock, upd(101_000 + 150 * i, 16_000 + 150 * i));
    expect(clock.offsetMs()).toBe(90_000);
  });

  it('8 late updates arriving within 980 ms (a backlog) keep the estimate; over exactly 1000 ms they restart it', () => {
    const burst = [0, 140, 280, 420, 560, 700, 840, 980];
    const kept = steadyClock();
    for (const a of burst) offer(kept, upd(101_000 + a, 16_000 + a));
    expect(kept.offsetMs(), 'span 980').toBe(90_000);
    const spanned = [0, 140, 280, 420, 560, 700, 840, 1_000];
    const reset = steadyClock();
    for (const a of spanned) offer(reset, upd(101_000 + a, 16_000 + a));
    expect(reset.offsetMs(), 'span 1000').toBe(85_000);
  });

  it('a sample within the bound in the middle of a late run ends the run', () => {
    const clock = steadyClock();
    for (let i = 0; i < 4; i++) offer(clock, upd(101_000 + 150 * i, 16_000 + 150 * i));
    offer(clock, upd(106_500, 16_500)); // 90_000: on time
    for (let j = 0; j < 4; j++) offer(clock, upd(106_600 + 150 * j, 21_600 + 150 * j));
    expect(clock.offsetMs(), 'two runs of 4').toBe(90_000);
    for (let j = 4; j < 8; j++) offer(clock, upd(106_600 + 150 * j, 21_600 + 150 * j));
    expect(clock.offsetMs(), 'the second run reaches 8 over 1050 ms').toBe(85_000);
  });

  it('a server clock stepped back 5 s restarts the estimate at the 8th older update over 1 s', () => {
    const clock = steadyClock();
    for (let i = 0; i < 7; i++) {
      offer(clock, upd(96_000 + 150 * i, 11_000 + 150 * i)); // 85_000, > 1000 older than 100_900
      expect(clock.offsetMs(), `older update ${i + 1}`).toBe(90_000);
      expect(clock.sampleCount(), `older update ${i + 1}`).toBe(10);
      expect(clock.deltaMs(16.7), `older update ${i + 1}`).toBe(16.7);
    }
    offer(clock, upd(97_050, 12_050));
    expect(clock.offsetMs()).toBe(85_000);
    expect(clock.sampleCount(), 'the last update of the run is a sample; the count goes on').toBe(
      11,
    );
    expect(clock.deltaMs(16.7)).toBe(16.7);
    offer(clock, upd(97_200, 12_200));
    expect(clock.sampleCount(), 'the last sampled stamp is the last of the run').toBe(12);
    expect(clock.offsetMs()).toBe(85_000);
  });

  it('an older row within the bound in the middle of a step-back run is ignored and does not end it', () => {
    const clock = steadyClock();
    for (let i = 0; i < 4; i++) offer(clock, upd(96_000 + 150 * i, 11_000 + 150 * i));
    offer(clock, upd(100_500, 11_520)); // 400 older than 100_900
    for (let i = 4; i < 8; i++) offer(clock, upd(96_000 + 150 * i, 11_000 + 150 * i));
    expect(clock.offsetMs()).toBe(85_000);
    expect(clock.sampleCount()).toBe(11);
  });

  // ---- fallbacks and forgetWrites ----

  it('offsetMs is the fallback, then the battle-window sample, then the write estimate, which a later window does not replace', () => {
    const clock = new ServerClock({ fallbackOffsetMs: 7_000 });
    expect(clock.offsetMs()).toBe(7_000);
    expect(clock.now(1_000)).toBe(8_000);
    clock.observe(50_000, 10_000);
    expect(clock.offsetMs()).toBe(40_000);
    offer(clock, upd(100_000, 10_000));
    expect(clock.offsetMs()).toBe(90_000);
    expect(clock.now(20_000)).toBe(110_000);
    clock.observe(60_000, 30_000);
    clock.observeWindows([row(1n, 1n)], 31_000);
    clock.observeWindows([row(1n, 80_000n)], 32_000);
    expect(clock.offsetMs()).toBe(90_000);
    expect(clock.now(40_000)).toBe(130_000);
  });

  // kills: forgetWrites dropping the offset to the fallback, or keeping the forgotten window/ring
  it('forgetWrites keeps the write estimate as the offset but drops Delta and the count, and any next update is a sample replacing it', () => {
    const clock = new ServerClock({ fallbackOffsetMs: 7_000 });
    offer(clock, upd(100_000, 10_000));
    offer(clock, upd(100_100, 10_100));
    offer(clock, upd(100_200, 10_200));
    expect(clock.offsetMs()).toBe(90_000);
    clock.forgetWrites();
    expect(clock.offsetMs(), 'the write estimate is kept').toBe(90_000);
    expect(clock.deltaMs(16.7)).toBeUndefined();
    expect(clock.sampleCount()).toBe(0);
    offer(clock, upd(100_050, 50_000)); // older than the forgotten 100_200
    expect(clock.sampleCount()).toBe(1);
    expect(clock.offsetMs(), 'the next sample alone, the window emptied').toBe(50_050);
  });

  // kills: forgetWrites restoring the older battle-window sample over the kept write estimate
  it('forgetWrites keeps the write estimate over an older battle-window sample until a later window sample replaces it', () => {
    const clock = new ServerClock({ fallbackOffsetMs: 7_000 });
    clock.observe(50_000, 10_000);
    offer(clock, upd(100_000, 10_000));
    expect(clock.offsetMs()).toBe(90_000);
    clock.forgetWrites();
    expect(clock.offsetMs(), 'kept write estimate, not the window 40_000').toBe(90_000);
    clock.observe(80_000, 20_000);
    expect(clock.offsetMs(), 'a later battle-window sample replaces it').toBe(60_000);
  });

  // kills: forgetWrites inventing or clearing an offset when it had no write estimate
  it('forgetWrites with no write sample leaves the offset unchanged', () => {
    const fallbackOnly = new ServerClock({ fallbackOffsetMs: 7_000 });
    fallbackOnly.forgetWrites();
    expect(fallbackOnly.offsetMs(), 'fallback only').toBe(7_000);
    const windowed = new ServerClock({ fallbackOffsetMs: 7_000 });
    windowed.observe(50_000, 10_000);
    windowed.forgetWrites();
    expect(windowed.offsetMs(), 'battle-window sample').toBe(40_000);
  });
});

describe('the write-stamp sample rule: written_at_ms of a drawn-zone update only', () => {
  it('a drawn-zone update is sampled: the count rises and the offset is stamp minus arrival [wr261204-y2.6]', () => {
    const clock = new ServerClock({ fallbackOffsetMs: 7_000 });
    expect(clock.sampleCount()).toBe(0);
    offer(clock, upd(100_000, 10_000));
    expect(clock.sampleCount()).toBe(1);
    expect(clock.offsetMs()).toBe(90_000);
    offer(clock, upd(100_100, 10_090));
    expect(clock.sampleCount()).toBe(2);
    expect(clock.offsetMs(), 'the larger stamp - arrival').toBe(90_010);
  });

  it('move_started_at_ms far ahead of or far behind the write leaves offset, Delta and count as the write stamps set them [wr261204-y2.6]', () => {
    // [written, arrival]: one of them 30 ms late, so Delta is above the frame floor.
    const rows: readonly (readonly [number, number])[] = [
      [100_000, 10_000],
      [100_100, 10_100],
      [100_200, 10_230],
      [100_300, 10_300],
      [100_400, 10_401],
    ];
    const leads = [-1_000_000_000_000, -3_600_000, -5_000, 0, 5_000, 3_600_000, 1_000_000_000_000];
    for (const lead of leads) {
      const fed = runTwin(
        rows.map(([w, a]) => ({ stamps: upd(w, a), offered: upd(w, a, w + lead) })),
      );
      expect(state(fed), `lead ${lead}`).toEqual({
        offset: 90_000,
        delta60: 30,
        delta30: 33.3,
        samples: 5,
      });
    }
  });

  it('move_started_at_ms varying freely across otherwise identical offers changes nothing the clock reports [wr261204-y2.6]', () => {
    const rows: readonly (readonly [number, number])[] = [
      [100_000, 10_004],
      [100_100, 10_100],
      [100_200, 10_260],
      [100_300, 10_301],
    ];
    fc.assert(
      fc.property(
        fc.array(fc.integer({ min: -2_000_000_000_000, max: 2_000_000_000_000 }), {
          minLength: rows.length,
          maxLength: rows.length,
        }),
        (moveStarts) => {
          runTwin(
            rows.map(([w, a], i) => ({
              stamps: upd(w, a),
              offered: upd(w, a, moveStarts[i] ?? 0),
            })),
          );
        },
      ),
      { numRuns: 100 },
    );
  });

  it('a row object also carrying fromSlotMs and acceptedAtMs with extreme values is sampled on writtenAtMs alone [wr261204-y2.6]', () => {
    const plain = new ServerClock();
    const carrying = new ServerClock();
    const stamps: readonly (readonly [number, number])[] = [
      [100_000, 10_000],
      [100_100, 10_140],
      [100_200, 10_200],
    ];
    for (const [i, [w, a]] of stamps.entries()) {
      plain.offerRow(
        { kind: 'update', fromZoneId: DRAWN },
        { zoneId: DRAWN, writtenAtMs: BigInt(w), moveStartedAtMs: BigInt(w) },
        a,
        DRAWN,
      );
      // Extra event-stamp fields, far ahead and far behind the write: either one read as a stamp
      // would move the offset by hours.
      const sign = i % 2 === 0 ? 1 : -1;
      const extended = {
        zoneId: DRAWN,
        writtenAtMs: BigInt(w),
        moveStartedAtMs: BigInt(w),
        fromSlotMs: BigInt(w + sign * 7_200_000),
        acceptedAtMs: BigInt(w - sign * 7_200_000),
      } as WriteStampRow;
      carrying.offerRow({ kind: 'update', fromZoneId: DRAWN }, extended, a, DRAWN);
      expect(state(carrying), `after row ${i}`).toEqual(state(plain));
    }
    expect(state(carrying)).toEqual({ offset: 90_000, delta60: 40, delta30: 40, samples: 3 });
  });

  it('the same stamps through the battle-window entries are no write sample: count 0, Delta undefined [wr261204-y2.6]', () => {
    const clock = new ServerClock({ fallbackOffsetMs: 7_000 });
    clock.observe(100_000, 10_000);
    clock.observeWindows([row(1n, 100_000n)], 10_050);
    clock.observeWindows([row(1n, 100_100n)], 10_100);
    expect(clock.offsetMs(), 'the battle-window path took the stamp').toBe(90_000);
    expect(clock.sampleCount()).toBe(0);
    expect(clock.deltaMs(16.7)).toBeUndefined();
    // Positive control: the same stamp offered as a drawn-zone update is a write sample.
    offer(clock, upd(100_200, 10_200));
    expect(clock.sampleCount()).toBe(1);
    expect(clock.deltaMs(16.7)).toBe(16.7);
  });
});

/** Twenty drawn-zone updates 100 ms of stamp apart, sample i arriving 5·i ms late against the
 *  first (lateness 0, 5, ..., 95), in that order: offset 90_000 throughout. */
const RING_LATENESS = Array.from({ length: 20 }, (_, i) => 5 * i);
const feedRing = (clock: ServerClock, upTo: number = RING_LATENESS.length): void => {
  for (let i = 0; i < upTo; i++) {
    offer(clock, upd(100_000 + 100 * i, 10_000 + 100 * i + (RING_LATENESS[i] ?? 0)));
  }
};

describe('Delta read at a named nearest-rank percentile', () => {
  it('DELTA_PERCENTILE is 95 [wr261204-y2.22]', () => {
    expect(DELTA_PERCENTILE).toBe(95);
  });

  it('over one fixed ring of 20 lateness values, percentiles 75, 90 and 95 read 70, 85 and 90 [wr261204-y2.22]', () => {
    const at = (p: number): number | undefined => {
      const clock = new ServerClock({ stepMs: 200, deltaPercentile: p });
      feedRing(clock);
      return clock.deltaMs(16.7);
    };
    expect(at(75)).toBe(70);
    expect(at(90)).toBe(85);
    expect(at(95)).toBe(90);
  });

  it('a clock built with no percentile reads Delta as the one built with 95 [wr261204-y2.22]', () => {
    const byDefault = new ServerClock({ stepMs: 200 });
    const at95 = new ServerClock({ stepMs: 200, deltaPercentile: 95 });
    for (let i = 1; i <= RING_LATENESS.length; i++) {
      offer(byDefault, upd(100_000 + 100 * (i - 1), 10_000 + 100 * (i - 1) + 5 * (i - 1)));
      offer(at95, upd(100_000 + 100 * (i - 1), 10_000 + 100 * (i - 1) + 5 * (i - 1)));
      expect(byDefault.deltaMs(16.7), `after sample ${i}`).toBe(at95.deltaMs(16.7));
    }
    expect(byDefault.deltaMs(16.7)).toBe(90);
  });

  it('the percentile changes nothing but Delta: offset, sample count and now() agree at 75, 90 and 95 after every sample [wr261204-y2.22]', () => {
    const clocks = [75, 90, 95].map((p) => new ServerClock({ stepMs: 200, deltaPercentile: p }));
    for (let i = 0; i < RING_LATENESS.length; i++) {
      for (const clock of clocks) {
        offer(clock, upd(100_000 + 100 * i, 10_000 + 100 * i + (RING_LATENESS[i] ?? 0)));
      }
      const seen = clocks.map((c) => ({
        offset: c.offsetMs(),
        samples: c.sampleCount(),
        now: c.now(12_345),
      }));
      expect(seen[1], `after sample ${i + 1}`).toEqual(seen[0]);
      expect(seen[2], `after sample ${i + 1}`).toEqual(seen[0]);
    }
    const [first] = clocks;
    expect(first?.offsetMs()).toBe(90_000);
    expect(first?.sampleCount()).toBe(20);
    expect(first?.now(12_345)).toBe(102_345);
    // The three Delta readings differ, so the agreement above is not a clock ignoring its option.
    expect(new Set(clocks.map((c) => c.deltaMs(16.7))).size).toBe(3);
  });

  it('a lateness far above STEP_MS is capped before the fall rule: once it leaves the percentile rank Delta falls from 200 [wr261204-y2.22]', () => {
    // Ring: five 0s, one 900, then 0s. Nearest-rank p95 is the 900 up to 19 entries, 0 from 20.
    const clock = new ServerClock({ stepMs: 200 });
    feedExact(clock, 0, 4);
    offer(clock, lateBy(5, 900));
    feedExact(clock, 6, 18);
    expect(clock.deltaMs(16.7), 'the spike still at the rank: the cap').toBe(200);
    offer(clock, exact(19));
    // 200 + (0 - 200) / 6; falling from the raw 900 would still read the 200 cap.
    expect(clock.deltaMs(16.7)).toBeCloseTo(500 / 3, 9);
    feedExact(clock, 20, 29);
    // Ten more falls: 200 · (5/6)^11 ≈ 26.9; from 900 it would be ≈ 121.
    expect(clock.deltaMs(16.7)).toBeCloseTo(200 * (5 / 6) ** 11, 9);
  });

  it('forgetWrites resets each percentile clock alike: Delta undefined, count 0, offset kept [wr261204-y2.22]', () => {
    const clocks = [75, 90, 95].map((p) => new ServerClock({ stepMs: 200, deltaPercentile: p }));
    for (const clock of clocks) {
      feedRing(clock);
      clock.forgetWrites();
    }
    for (const clock of clocks) {
      expect(state(clock)).toEqual({
        offset: 90_000,
        delta60: undefined,
        delta30: undefined,
        samples: 0,
      });
    }
  });
});

// ---- wr261204-y11.1: the clock holds within a frame -------------------------------------------

/** A same-zone update of a zone the watcher does not draw: an offset observation, never a sample. */
const obs = (written: number, arrival: number): Offer => ({
  ...upd(written, arrival),
  zoneId: OTHER,
  fromZoneId: OTHER,
});

/** One sample at v = 90_000 + gap arriving at 10_000, then one at v = 90_000 arriving 17_001 ms
 *  later: the first is out of the 17 s window and inside the 60 s one. */
const gapClock = (gap: number): ServerClock => {
  const clock = new ServerClock({ stepMs: 200 });
  offer(clock, upd(100_000 + gap, 10_000));
  offer(clock, upd(117_001, 27_001));
  return clock;
};

/** [arrivalMs, update(1)|insert(0), fromZoneId (-1 = none), zoneId, writtenAtMs] */
type RecordedChange = readonly [number, number, number, number, number];
interface RecordedWalk {
  readonly walk: number;
  readonly fromMs: number;
  readonly toMs: number;
  readonly frames: number;
  readonly recordedLeastMs: number;
  readonly recordedMostMs: number;
}
interface RecordedStream {
  readonly cell: string;
  readonly link: string;
  readonly fixedDelayMs: number;
  readonly frameMs: number;
  readonly drawnZoneId: number;
  readonly switchAtMs: number | null;
  readonly walks: readonly RecordedWalk[];
  readonly changes: readonly RecordedChange[];
}
interface RecordedNight {
  readonly night: string;
  readonly columns: readonly string[];
  readonly streams: readonly RecordedStream[];
}

const RECORDED_NIGHT = '20261220T032515-c3986e99';
/** The criterion's warm-up: a walk is held to a frame once the clock has taken this many samples. */
const WARM_SAMPLES = 64;
/** The criterion's settling time after a delay switch. */
const AFTER_SWITCH_MS = 20_000;

let recordedNightCache: RecordedNight | undefined;
/** The committed fixture; a missing file throws (ENOENT), so the tests fail, never skip. */
const recordedNight = (): RecordedNight => {
  recordedNightCache ??= JSON.parse(
    readFileSync(new URL('./serverClock.fixture.json', import.meta.url), 'utf8'),
  ) as RecordedNight;
  return recordedNightCache;
};

const offerRecorded = (clock: ServerClock, stream: RecordedStream, c: RecordedChange): void => {
  const [arrivalMs, update, fromZoneId, zoneId, writtenAtMs] = c;
  clock.offerRow(
    update === 1 ? { kind: 'update', fromZoneId } : { kind: 'insert' },
    { zoneId, writtenAtMs: BigInt(writtenAtMs), moveStartedAtMs: BigInt(writtenAtMs) },
    arrivalMs,
    stream.drawnZoneId,
  );
};

/** Replays stream `index` through one fresh clock and returns one line per walk (or per
 *  post-switch span) where a frame read the clock more than a frame from the true offset less the
 *  link's fixed delay, or (a walk) with fewer than WARM_SAMPLES samples, or saw no change at all. */
const recordedFailures = (index: number): string[] => {
  const stream = recordedNight().streams[index];
  if (!stream) return [`stream ${index}: missing`];
  interface Span {
    readonly name: string;
    readonly holds: (arrival: number, next: number | undefined) => boolean;
    readonly warm: boolean;
    checks: number;
    bad: number;
    least: number;
    most: number;
    fewest: number;
  }
  const span = (
    name: string,
    warm: boolean,
    holds: (arrival: number, next: number | undefined) => boolean,
  ): Span => ({
    name,
    holds,
    warm,
    checks: 0,
    bad: 0,
    least: Number.POSITIVE_INFINITY,
    most: Number.NEGATIVE_INFINITY,
    fewest: Number.POSITIVE_INFINITY,
  });
  const { switchAtMs } = stream;
  const spans: Span[] =
    switchAtMs === null
      ? stream.walks.map((w) =>
          // The frame at the walk's start reads the state after the last change up to fromMs.
          span(
            `walk ${w.walk}`,
            true,
            (a, next) =>
              (a <= w.fromMs && (next === undefined || next > w.fromMs)) ||
              (w.fromMs < a && a <= w.toMs),
          ),
        )
      : [
          span(
            `from ${switchAtMs + AFTER_SWITCH_MS} ms`,
            false,
            (a) => a >= switchAtMs + AFTER_SWITCH_MS,
          ),
        ];
  const clock = new ServerClock();
  for (const [j, c] of stream.changes.entries()) {
    offerRecorded(clock, stream, c);
    const next = stream.changes[j + 1]?.[0];
    for (const s of spans) {
      if (!s.holds(c[0], next)) continue;
      const error = clock.offsetMs() + stream.fixedDelayMs;
      const samples = clock.sampleCount();
      s.checks += 1;
      s.least = Math.min(s.least, error);
      s.most = Math.max(s.most, error);
      s.fewest = Math.min(s.fewest, samples);
      if (Math.abs(error) > stream.frameMs || (s.warm && samples < WARM_SAMPLES)) s.bad += 1;
    }
  }
  const failures: string[] = [];
  for (const s of spans) {
    const where = `stream ${index} ${stream.cell} ${s.name}`;
    if (s.checks === 0) failures.push(`${where}: no change in the span`);
    else if (s.bad > 0) {
      failures.push(
        `${where}: ${s.bad} of ${s.checks} frames off; error ${s.least.toFixed(1)}..${s.most.toFixed(1)} ms, fewest samples ${s.fewest}`,
      );
    }
  }
  return failures;
};

describe('wr261204-y11.1: the clock holds within a frame', () => {
  // ---- the recorded night ----

  it('the fixture is the night`s nine 60 Hz streams: six with walks drawn more than a frame behind, three delay switches [wr261204-y11.1]', () => {
    const night = recordedNight();
    expect(night.night).toBe(RECORDED_NIGHT);
    expect(night.streams).toHaveLength(9);
    expect(night.streams.map((s) => s.switchAtMs === null)).toEqual([
      true,
      true,
      true,
      true,
      true,
      true,
      false,
      false,
      false,
    ]);
    expect(night.streams.map((s) => s.walks.length)).toEqual([1, 1, 2, 1, 1, 1, 0, 0, 0]);
    expect(night.streams.slice(6).map((s) => s.link)).toEqual(['u20-140', 'u40-120', 'c100']);
    const problems: string[] = [];
    for (const [i, s] of night.streams.entries()) {
      if (s.frameMs !== 16.667) problems.push(`stream ${i}: frameMs ${s.frameMs}`);
      for (const [j, c] of s.changes.entries()) {
        if (!Number.isInteger(c[4])) problems.push(`stream ${i} change ${j}: stamp ${c[4]}`);
        const prior = s.changes[j - 1];
        if (prior && prior[0] > c[0])
          problems.push(`stream ${i} change ${j}: arrival out of order`);
      }
      for (const w of s.walks) {
        if (!(w.recordedLeastMs < -s.frameMs)) {
          problems.push(`stream ${i} walk ${w.walk}: recorded least ${w.recordedLeastMs}`);
        }
        if (!s.changes.some(([a]) => w.fromMs < a && a <= w.toMs)) {
          problems.push(`stream ${i} walk ${w.walk}: no change in the walk`);
        }
      }
      const { switchAtMs } = s;
      if (switchAtMs !== null && !s.changes.some(([a]) => a >= switchAtMs + AFTER_SWITCH_MS)) {
        problems.push(`stream ${i}: no change 20 s after the switch`);
      }
    }
    expect(problems).toEqual([]);
  });

  it.each(
    Array.from({ length: 9 }, (_, i) => i),
  )('recorded stream %i of the night: every frame of every counted walk after 64 samples, and from 20 s after a delay switch, reads within one frame of the true offset less the fixed delay [wr261204-y11.1]', (index) => {
    expect(recordedFailures(index)).toEqual([]);
  });

  // ---- rule 4: the offset from the two windows ----

  it.each([
    [0, 90_000],
    [20, 90_010],
    [32, 90_016],
    [33, 90_015.5],
    [40, 90_012],
    [63, 90_000.5],
    [64, 90_000],
    [100, 90_000],
  ])('a max %i ms above the 17 s window`s, still within 60 s, sets the offset to %d [wr261204-y11.1]', (gap, expected) => {
    const clock = gapClock(gap);
    expect(clock.offsetMs()).toBe(expected);
    expect(clock.sampleCount()).toBe(2);
  });

  it.each([
    [0, 0],
    [20, 10],
    [33, 15.5],
    [63, 0.5],
  ])('Delta after a sample is measured against the lifted offset: gap %i reads raw %d [wr261204-y11.1]', (gap, raw) => {
    // The ring is [90_000 + gap, 90_000]; only the second is late, by the lift.
    expect(gapClock(gap).deltaMs(0)).toBe(raw);
  });

  it('the 17 s window keeps a v of exactly 17 000 ms of arrival age and drops it at 17 001 [wr261204-y11.1]', () => {
    const clock = new ServerClock();
    offer(clock, upd(100_020, 10_000)); // 90_020
    offer(clock, upd(117_000, 27_000)); // 90_000
    expect(clock.offsetMs(), 'both in the 17 s window').toBe(90_020);
    offer(clock, upd(117_001, 27_001)); // 90_000
    expect(clock.offsetMs(), 'm 90_000, M 90_020: gap 20').toBe(90_010);
  });

  it('the 60 s window keeps a v of exactly 60 000 ms of arrival age and drops it at 60 001 [wr261204-y11.1]', () => {
    const clock = new ServerClock();
    offer(clock, upd(100_020, 10_000)); // 90_020
    offer(clock, upd(120_000, 30_000)); // 90_000
    expect(clock.offsetMs(), 'gap 20').toBe(90_010);
    offer(clock, upd(160_000, 70_000)); // 90_000
    expect(clock.offsetMs(), 'the 90_020 at exactly 60 s').toBe(90_010);
    offer(clock, upd(160_001, 70_001)); // 90_000
    expect(clock.offsetMs(), 'the 90_020 left the 60 s window').toBe(90_000);
  });

  it('with every v within 100 ms, after every sample or observation the offset is m + min(g, max(0, 64 - g)) / 2 of the maxima over 17 s and 60 s [wr261204-y11.1]', () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            observation: fc.boolean(),
            dt: fc.oneof(
              fc.integer({ min: 101, max: 3_000 }),
              fc.integer({ min: 3_001, max: 30_000 }),
            ),
            dv: fc.integer({ min: 0, max: 100 }),
          }),
          { minLength: 1, maxLength: 40 },
        ),
        (events) => {
          const clock = new ServerClock();
          const seen: { readonly arrival: number; readonly v: number }[] = [];
          let arrival = 10_000;
          let samples = 0;
          for (const [i, e] of events.entries()) {
            arrival += e.dt;
            const v = 90_000 + e.dv;
            offer(clock, e.observation ? obs(arrival + v, arrival) : upd(arrival + v, arrival));
            if (!e.observation) samples += 1;
            seen.push({ arrival, v });
            const maxOver = (windowMs: number): number =>
              Math.max(...seen.filter((x) => x.arrival >= arrival - windowMs).map((x) => x.v));
            const m = maxOver(17_000);
            const big = maxOver(60_000);
            const g = big - m;
            expect(clock.offsetMs(), `event ${i}`).toBe(m + Math.min(g, Math.max(0, 64 - g)) / 2);
            expect(clock.sampleCount(), `event ${i}`).toBe(samples);
          }
        },
      ),
      { numRuns: 200 },
    );
  });

  // ---- rule 2: an observation moves the offset and is no sample ----

  it('a first observation sets the offset but Delta stays undefined until the first sample [wr261204-y11.1]', () => {
    const clock = new ServerClock({ fallbackOffsetMs: 7_000 });
    offer(clock, obs(100_000, 10_000));
    expect(clock.offsetMs()).toBe(90_000);
    expect(clock.sampleCount()).toBe(0);
    expect(clock.deltaMs(16.7)).toBeUndefined();
    offer(clock, upd(100_100, 10_100));
    expect(clock.sampleCount()).toBe(1);
    expect(clock.deltaMs(16.7)).toBe(16.7);
  });

  it('an observation raising the offset is not counted as a sample [wr261204-y11.1]', () => {
    const clock = new ServerClock();
    offer(clock, upd(100_000, 10_000));
    offer(clock, obs(100_110, 10_100)); // 90_010
    expect(clock.offsetMs()).toBe(90_010);
    expect(clock.sampleCount()).toBe(1);
  });

  it('an observation stamped newer does not move the last sampled stamp: a drawn stamp between them is a sample [wr261204-y11.1]', () => {
    const clock = new ServerClock();
    offer(clock, upd(100_000, 10_000));
    offer(clock, obs(100_310, 10_300)); // 90_010
    expect(clock.offsetMs()).toBe(90_010);
    offer(clock, upd(100_100, 10_400)); // below the observation's stamp, above the last sample's
    expect(clock.sampleCount()).toBe(2);
  });

  it('an observation`s v does not enter the lateness ring [wr261204-y11.1]', () => {
    const clock = new ServerClock({ stepMs: 200 });
    offer(clock, upd(100_000, 10_000)); // 90_000
    offer(clock, obs(100_000, 10_100)); // 89_900: 100 below the offset
    expect(clock.deltaMs(16.7), 'the ring is [90_000]').toBe(16.7);
    offer(clock, upd(100_200, 10_200)); // 90_000
    expect(clock.deltaMs(16.7), 'the ring is [90_000, 90_000]').toBe(16.7);
    expect(clock.offsetMs()).toBe(90_000);
  });

  it('an insert of a zone not drawn is no observation; the same row as an update is one [wr261204-y11.1]', () => {
    const clock = new ServerClock();
    offer(clock, upd(100_000, 10_000));
    const foreignInsert: Offer = { ...ins(100_200, 10_100), zoneId: OTHER, fromZoneId: OTHER };
    offer(clock, foreignInsert); // v 90_100
    expect(state(clock)).toEqual({ offset: 90_000, delta60: 16.7, delta30: 33.3, samples: 1 });
    offer(clock, { ...foreignInsert, kind: 'update' });
    expect(clock.offsetMs()).toBe(90_100);
  });

  it('an observation with a non-finite arrival or stamp is ignored [wr261204-y11.1]', () => {
    const clock = new ServerClock();
    offer(clock, upd(100_000, 10_000));
    const other = (writtenAtMs: bigint, arrivalMs: number): void =>
      clock.offerRow(
        { kind: 'update', fromZoneId: OTHER },
        { zoneId: OTHER, writtenAtMs, moveStartedAtMs: writtenAtMs },
        arrivalMs,
        DRAWN,
      );
    other(200_000n, Number.NaN);
    other(200_000n, Number.NEGATIVE_INFINITY);
    other(200_000n, Number.POSITIVE_INFINITY);
    other(10n ** 400n, 10_100); // Number() of it is Infinity
    expect(state(clock)).toEqual({ offset: 90_000, delta60: 16.7, delta30: 33.3, samples: 1 });
    other(100_210n, 10_200); // positive control: 90_010
    expect(clock.offsetMs()).toBe(90_010);
  });

  // ---- rule 5: Delta at an observation ----

  it('an observation raising the offset re-reads Delta against it at once [wr261204-y11.1]', () => {
    const clock = new ServerClock({ stepMs: 200 });
    offer(clock, upd(100_000, 10_000));
    offer(clock, upd(100_100, 10_100));
    offer(clock, obs(100_230, 10_200)); // 90_030: both samples 30 late
    expect(clock.offsetMs()).toBe(90_030);
    expect(clock.deltaMs(16.7)).toBe(30);
  });

  it('Delta does not fall on an observation, and falls by a sixth on the next sample [wr261204-y11.1]', () => {
    const clock = new ServerClock({ stepMs: 200 });
    offer(clock, upd(100_100, 10_000)); // 90_100
    offer(clock, upd(100_200, 10_200)); // 90_000: 100 late
    expect(clock.deltaMs(16.7)).toBe(100);
    // 17_001 after the first sample: m 90_000, M 90_100, gap 100: the offset falls to m, lateness 0.
    offer(clock, obs(117_101, 27_101));
    expect(clock.offsetMs()).toBe(90_000);
    expect(clock.deltaMs(16.7), 'p 0 at an observation: raw kept').toBe(100);
    offer(clock, upd(117_201, 27_201)); // 90_000
    expect(clock.deltaMs(16.7), '100 + (0 - 100) / 6').toBeCloseTo(250 / 3, 9);
  });

  // ---- rule 6: the ring at an observation ----

  it('an observation raising the offset by 1001 empties the lateness ring [wr261204-y11.1]', () => {
    const clock = new ServerClock({ stepMs: 200 });
    offer(clock, upd(100_000, 10_000)); // 90_000
    offer(clock, upd(100_100, 10_400)); // 89_700: raw 200 (capped)
    offer(clock, obs(101_501, 10_500)); // 91_001: +1001
    expect(clock.offsetMs()).toBe(91_001);
    offer(clock, upd(101_551, 10_600)); // 90_951: the ring is [90_951], lateness 50
    expect(clock.deltaMs(16.7), '200 + (50 - 200) / 6').toBe(175);
  });

  it('an observation raising the offset by exactly 1000 keeps the lateness ring [wr261204-y11.1]', () => {
    const clock = new ServerClock({ stepMs: 200 });
    offer(clock, upd(100_000, 10_000)); // 90_000
    offer(clock, upd(100_100, 10_400)); // 89_700
    offer(clock, obs(101_500, 10_500)); // 91_000: +1000
    expect(clock.offsetMs()).toBe(91_000);
    offer(clock, upd(101_550, 10_600)); // 90_950: lateness 1000, 1300, 50: p95 capped at 200
    expect(clock.deltaMs(16.7)).toBe(200);
  });

  // ---- rule 7: beyond the bound is measured against m ----

  it('eight samples 1000 below m but further below the lifted offset and M, over 1050 ms, restart nothing [wr261204-y11.1]', () => {
    const clock = new ServerClock();
    offer(clock, upd(100_032, 10_000)); // 90_032
    offer(clock, upd(117_001, 27_001)); // 90_000: gap 32, offset 90_016
    expect(clock.offsetMs()).toBe(90_016);
    for (let i = 0; i < 8; i++) offer(clock, upd(117_100 + 150 * i, 28_100 + 150 * i)); // 89_000
    expect(clock.offsetMs(), 'not restarted').toBe(90_016);
    expect(clock.sampleCount()).toBe(10);
  });

  it('eight samples 1001 below m over 1050 ms restart the estimate on the last [wr261204-y11.1]', () => {
    const clock = new ServerClock();
    offer(clock, upd(100_032, 10_000));
    offer(clock, upd(117_001, 27_001));
    for (let i = 0; i < 8; i++) offer(clock, upd(117_099 + 150 * i, 28_100 + 150 * i)); // 88_999
    expect(clock.offsetMs()).toBe(88_999);
  });

  it('an observation is part of m for the bound: eight samples 1100 below it over 1050 ms restart the estimate [wr261204-y11.1]', () => {
    const clock = new ServerClock();
    offer(clock, upd(100_000, 10_000)); // 90_000
    offer(clock, obs(100_600, 10_100)); // 90_500
    for (let i = 0; i < 8; i++) offer(clock, upd(100_600 + 150 * i, 11_200 + 150 * i)); // 89_400
    expect(clock.offsetMs()).toBe(89_400);
  });

  // ---- rules 7 and 8: a restart and forgetWrites empty both windows ----

  it('a restart empties the 60 s window: a later sample below the pre-restart max is not lifted by it [wr261204-y11.1]', () => {
    const clock = steadyClock(); // 90_000
    for (let i = 0; i < 8; i++) offer(clock, upd(101_000 + 150 * i, 16_000 + 150 * i)); // 85_000
    expect(clock.offsetMs(), 'restarted').toBe(85_000);
    offer(clock, upd(107_180, 17_200)); // 89_980
    expect(clock.offsetMs()).toBe(89_980);
  });

  it('forgetWrites empties both windows: the next sample alone is the offset, though 20 below the forgotten max [wr261204-y11.1]', () => {
    const clock = new ServerClock();
    offer(clock, upd(100_000, 10_000));
    offer(clock, upd(100_100, 10_100));
    offer(clock, upd(100_200, 10_200));
    clock.forgetWrites();
    offer(clock, upd(100_380, 10_400)); // 89_980
    expect(clock.offsetMs()).toBe(89_980);
    expect(clock.sampleCount()).toBe(1);
  });

  it('forgetWrites keeps the lifted offset, not m [wr261204-y11.1]', () => {
    const clock = gapClock(20);
    expect(clock.offsetMs()).toBe(90_010);
    clock.forgetWrites();
    expect(state(clock)).toEqual({
      offset: 90_010,
      delta60: undefined,
      delta30: undefined,
      samples: 0,
    });
    expect(clock.now(30_000)).toBe(120_010);
  });

  // kills: forgetWrites keeping raw (the next sample falls from it: 100 + (0 - 100) / 6 = 83.3)
  it('forgetWrites drops raw: the first sample after it reads Delta from its own lateness alone [wr261204-y11.1]', () => {
    const clock = new ServerClock({ stepMs: 200 });
    // Sample k arrives at 200·k with v 1000 (k even) or 900 (k odd): stamps rise, offset 1000,
    // lateness 0 or 100; p95 of n ≥ 2 entries (rank ceil(0.95·n) > n − floor(n/2)) is 100.
    for (let k = 0; k < 64; k++) offer(clock, upd(200 * k + (k % 2 === 0 ? 1_000 : 900), 200 * k));
    expect(clock.deltaMs(1), 'fixture: raw 100').toBe(100);
    clock.forgetWrites();
    offer(clock, upd(13_800, 12_800)); // v 1000: ring [1000], offset 1000, p 0 >= raw 0
    expect(clock.sampleCount()).toBe(1);
    expect(clock.deltaMs(1), 'raw 0, floored at the 1 ms frame').toBe(1);
  });

  // kills: forgetWrites keeping the reset run (the next beyond-bound update is the 8th, over 10.5 s)
  it('forgetWrites ends the reset run: seven beyond-bound updates before it and one after restart nothing [wr261204-y11.1]', () => {
    const clock = steadyClock(); // 90_000, arrivals 10_000..10_900
    // v 85_000, 5 s below m 90_000, arrivals 16_000..25_000: the steady rows stay in the 17 s window.
    for (let i = 0; i < 7; i++) offer(clock, upd(101_000 + 1_500 * i, 16_000 + 1_500 * i));
    expect(clock.offsetMs(), 'fixture: seven of eight, no restart').toBe(90_000);
    expect(clock.sampleCount()).toBe(17);
    clock.forgetWrites();
    offer(clock, obs(116_000, 26_000)); // v 90_000: m = M = 90_000
    offer(clock, upd(111_500, 26_500)); // v 85_000: beyond m, run 1: a sample, m and M stay 90_000
    expect(clock.offsetMs(), 'not restarted: g 0, offset m').toBe(90_000);
    expect(clock.sampleCount()).toBe(1);
  });

  // kills: the older-stamp test `last - stamp >= RESET_BOUND_MS` (a run of eight at exactly 1000 restarts)
  it('eight drawn updates stamped exactly 1000 below the last sampled stamp over 1050 ms restart nothing [wr261204-y11.1]', () => {
    const clock = steadyClock(); // last sampled stamp 100_900, offset 90_000, 10 samples
    for (let i = 0; i < 8; i++) offer(clock, upd(99_900, 11_000 + 150 * i));
    expect(clock.offsetMs(), 'not restarted').toBe(90_000);
    expect(clock.sampleCount()).toBe(10);
  });

  // kills: the older-stamp test never counting toward the run (positive control of the test above)
  it('eight drawn updates stamped 1001 below the last sampled stamp over 1050 ms restart on the last [wr261204-y11.1]', () => {
    const clock = steadyClock();
    for (let i = 0; i < 8; i++) offer(clock, upd(99_899, 11_000 + 150 * i));
    // The 8th arrives at 11_000 + 1_050 = 12_050: offset 99_899 − 12_050.
    expect(clock.offsetMs()).toBe(87_849);
    expect(clock.sampleCount()).toBe(11);
  });

  // kills: the sample's v pushed onto the ring before the windows take it (the emptying drops it: p 0)
  it('a sample raising the offset by more than 1000 empties the ring before entering its own v [wr261204-y11.1]', () => {
    const clock = new ServerClock({ stepMs: 200 });
    offer(clock, upd(5_000, 0)); // v 5_000: offset 5_000, raw 0
    offer(clock, upd(18_000, 18_000)); // v 0: recent [0] (m 0), hold [5_000, 0] (M 5_000)
    // g 5_000 >= 64: offset m = 0; lateness max(0, 0 − 5_000) = 0 and 0: raw 0.
    expect(clock.offsetMs()).toBe(0);
    expect(clock.deltaMs(0)).toBe(0);
    offer(clock, upd(23_090, 18_100)); // v 4_990: m 4_990, M 5_000, g 10
    // offset 4_990 + 10 / 2 = 4_995, +4_995 > 1000: the ring empties, then holds [4_990]:
    // lateness 5, p 5 >= raw 0. (Ring kept whole: p95 rank 3 of [0, 5, 4_995] → capped 200.)
    expect(clock.offsetMs()).toBe(4_995);
    expect(clock.sampleCount()).toBe(3);
    expect(clock.deltaMs(0)).toBe(5);
  });

  // kills: lateness not clamped at 0 (p95 of the sample's ring reads −1000: raw 100 − 1100 / 6 < 0)
  it('a ring entry above a fallen offset is 0 late, not negative [wr261204-y11.1]', () => {
    const clock = new ServerClock({ stepMs: 200 });
    // Twenty samples v 1000 arriving at 0..1900, then an observation v 1100 at 2000: lateness 100.
    for (let k = 0; k < 20; k++) offer(clock, upd(100 * k + 1_000, 100 * k));
    offer(clock, obs(3_100, 2_000));
    expect(clock.offsetMs()).toBe(1_100);
    expect(clock.deltaMs(0), 'fixture: raw 100').toBe(100);
    // 60_001 after the observation both windows drop every earlier entry: offset 0; raw never falls
    // on an observation.
    offer(clock, obs(62_001, 62_001)); // v 0
    expect(clock.offsetMs()).toBe(0);
    expect(clock.deltaMs(0)).toBe(100);
    // Ring: twenty 1000s and one 0, all 0 late against offset 0; p95 rank 20 of 21 is 0:
    // raw 100 + (0 − 100) / 6 = 250 / 3.
    offer(clock, upd(62_100, 62_100)); // v 0
    expect(clock.offsetMs()).toBe(0);
    expect(clock.sampleCount()).toBe(21);
    expect(clock.deltaMs(0)).toBeCloseTo(250 / 3, 9);
  });
});
