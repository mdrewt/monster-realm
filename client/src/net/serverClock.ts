// net/serverClock.ts — the one per-connection server-time estimate: the battle countdowns read it,
// and so do the watchers that draw the remotes (render/remoteTimeline.ts). A battle clock's
// deadline is a SERVER epoch instant; measured against the raw device clock, a clock 60 s behind
// hides the "Still there?" warning until after the auto-pass.
//
// Write stamps. Every write of a `character` row stamps `written_at_ms`, the writing transaction's
// time. A sample is an UPDATE of a character row of the zone the watcher draws, in that zone before
// and after the update, whose stamp is newer than the last one sampled: one sample per stamp,
// because a zone tick writes every character of the zone with one stamp and its rows arrive
// together; an older or equal stamp of such a row changes nothing here. Any other update (a row of
// a zone not drawn, a prefetched or lingering one; a zone-changing update; the drawn zone's row
// while another zone is drawn) is an offset observation: its stamp − arrival bounds the offset as
// a sample's does, and it is no sample (the count, the last sampled stamp, the lateness ring and
// the reset run are the samples' alone). A subscription insert is neither (the row may be older
// than the subscription). `move_started_at_ms` is never read: it can lead its write.
//
// offset. A stamp − arrival is never above the true offset less the link's smallest one-way delay,
// so the estimate is built from the largest ones: m, the largest among the samples and observations
// that arrived in the last OFFSET_WINDOW_MS, and M, the largest in the last OFFSET_HOLD_WINDOW_MS.
// With g = M − m, offset = m + min(g, max(0, 2·OFFSET_HOLD_GAP_MS − g)) / 2: the midpoint of the
// two up to a gap of OFFSET_HOLD_GAP_MS, falling to m at twice that. A gap means either that the
// link's smallest delay rose by g (a delay switch) or that the recent window holds no arrival
// within g of it (few rows, or a link whose delay varies), and inside OFFSET_HOLD_GAP_MS the two
// cannot be told apart, so the estimate takes the middle, at most half the gap from either. A
// larger rise is followed once the recent window has dropped the rows from before it. The estimate
// is receive-only, so it reads behind the true offset by the link's smallest one-way delay; that
// bias is the same for every row and cancels in playback.
// lateness = arrival + offset − stamp. Delta = the nearest-rank DELTA_PERCENTILE of the lateness of
// the last DELTA_SAMPLES samples: it rises at once and falls by 1/DELTA_FALL_DIVISOR of the gap per sample,
// and a reading is floored at one frame and capped at STEP_MS. An observation that raises the
// offset raises Delta to that percentile against it at once, and never lowers it. A sample or an
// observation that raises the offset by more than RESET_BOUND_MS (a forward clock step, a sleep)
// empties the lateness ring, which was measured against the offset before it. RESET_RUN
// consecutive drawn-zone updates beyond the bound (later than m by more than RESET_BOUND_MS, or a
// stamp that much older than the last sampled one: a clock stepped back, a long stall) arriving
// over at least RESET_SPAN_MS restart the estimate from the last of them; a backlog delivered at
// once never spans that, so it never restarts it.
//
// Battle windows. Before the first write sample or observation, the estimate is the battle clock
// rows' `windowOpenMs`, and only a window this client watched OPEN carries "now" on the server: a row
// first seen in a snapshot or after a reconnect may have opened minutes ago. So a clock id is
// remembered on its first sighting, and only a later change of its `windowOpenMs` to a new value is
// a sample. `windowOpenMs` is the server's write instant plus the presentation pad (game-core
// `clock::open_window`, at most the tuning's `pad_cap_ms`), and the sample is taken when the batch
// is applied, after its delivery delay: that estimate is off by the pad minus that delay, either
// way. Before any sample or observation at all, the offset is the constructor's `fallbackOffsetMs`
// (`shell/battleFrame.ts` passes `performance.timeOrigin`, so the estimate is the device clock).
// `forgetWrites` (a reconnect) keeps the write estimate it drops as the latest battle-window-level
// sample, so the countdowns keep a server time until the new connection's first write sample or
// observation.
//
// Pure: no clock of its own — every local time is an argument, on `performance.now()`.

/** The two fields of a battle clock row the estimate reads. */
export interface ClockWindowRow {
  readonly clockId: bigint;
  readonly windowOpenMs: bigint | null;
}

/** The columns of a `character` row the clock is offered; it reads `zoneId` and `writtenAtMs`. */
export interface WriteStampRow {
  readonly zoneId: number;
  readonly writtenAtMs: bigint;
  readonly moveStartedAtMs: bigint;
}

/** How the SDK delivered a row: a subscription insert, or an update of a row already held, with
 *  the zone that row was in before the update. */
export type RowOffer =
  | { readonly kind: 'insert' }
  | { readonly kind: 'update'; readonly fromZoneId: number };

/** The offset's recent window, in local (arrival) time. */
export const OFFSET_WINDOW_MS = 17_000;
/** The offset's hold window, in local (arrival) time. */
export const OFFSET_HOLD_WINDOW_MS = 60_000;
/** The hold window's largest stamp − arrival lifts the offset by half its gap above the recent
 *  window's up to this gap, and by less beyond it, down to nothing at twice this. */
export const OFFSET_HOLD_GAP_MS = 32;
/** The lateness ring Delta is a percentile of. */
export const DELTA_SAMPLES = 64;
/** The nearest-rank percentile of the ring's lateness Delta is read at. */
export const DELTA_PERCENTILE = 95;
/** A lower percentile reading is approached by 1/DELTA_FALL_DIVISOR of the remaining gap per sample. */
export const DELTA_FALL_DIVISOR = 6;
/** A sample this far out (late, or a stamp this much older than the last sampled one) is beyond
 *  the bound. */
export const RESET_BOUND_MS = 1_000;
/** This many consecutive updates beyond the bound ... */
export const RESET_RUN = 8;
/** ... arriving over at least this much local time restart the estimate. */
export const RESET_SPAN_MS = 1_000;

/** One sample or observation: its local arrival time and stamp − arrival. */
interface WriteSample {
  readonly arrivalMs: number;
  readonly v: number;
}

/** Enters `entry` in a window of `spanMs` of arrival time kept oldest first with `v` strictly
 *  decreasing, so its head is its largest `v`. */
function enter(window: WriteSample[], spanMs: number, entry: WriteSample): void {
  while (window.length > 0 && (window[0] as WriteSample).arrivalMs < entry.arrivalMs - spanMs)
    window.shift();
  while (window.length > 0 && (window[window.length - 1] as WriteSample).v <= entry.v) window.pop();
  window.push(entry);
}

export class ServerClock {
  readonly #stepMs: number;
  readonly #fallbackOffsetMs: number;
  readonly #deltaPercentile: number;
  /** Server time minus local time from the latest battle-window sample; undefined before any. */
  #windowOffsetMs: number | undefined;
  /** Each clock id's last `windowOpenMs` seen (null kept: null → a value is a new window). */
  readonly #seen = new Map<bigint, bigint | null>();
  /** The recent window (OFFSET_WINDOW_MS): its head is m. */
  #recent: WriteSample[] = [];
  /** The hold window (OFFSET_HOLD_WINDOW_MS): its head is M. */
  #hold: WriteSample[] = [];
  /** `v` of the last DELTA_SAMPLES samples, oldest first. */
  #ring: number[] = [];
  /** Delta before the frame floor, in [0, stepMs]. */
  #raw = 0;
  #lastStamp: number | undefined;
  #count = 0;
  /** The current run of updates beyond the bound, and its first arrival. */
  #run = 0;
  #runFromMs = 0;

  constructor(
    opts: {
      readonly stepMs?: number;
      readonly fallbackOffsetMs?: number;
      readonly deltaPercentile?: number;
    } = {},
  ) {
    this.#stepMs = opts.stepMs ?? 200;
    this.#fallbackOffsetMs = opts.fallbackOffsetMs ?? 0;
    this.#deltaPercentile = opts.deltaPercentile ?? DELTA_PERCENTILE;
  }

  /** One `character` row as the SDK delivered it, at local time `arrivalMs`, while the watcher
   *  draws zone `drawnZoneId`. */
  offerRow(offer: RowOffer, row: WriteStampRow, arrivalMs: number, drawnZoneId: number): void {
    if (offer.kind !== 'update') return;
    const stamp = Number(row.writtenAtMs);
    if (!Number.isFinite(stamp) || !Number.isFinite(arrivalMs)) return;
    if (offer.fromZoneId !== row.zoneId || row.zoneId !== drawnZoneId) {
      this.#observation(stamp, arrivalMs);
      return;
    }
    const last = this.#lastStamp;
    const older = last !== undefined && stamp <= last;
    // The rest of a transaction's rows: one stamp is one measurement.
    if (older && stamp === last) return;
    const head = this.#recent[0];
    const beyond = older
      ? last - stamp > RESET_BOUND_MS
      : head !== undefined && head.v - (stamp - arrivalMs) > RESET_BOUND_MS;
    if (beyond) {
      if (this.#run === 0) this.#runFromMs = arrivalMs;
      this.#run += 1;
      if (this.#run >= RESET_RUN && arrivalMs - this.#runFromMs >= RESET_SPAN_MS) {
        this.#recent = [];
        this.#hold = [];
        this.#ring = [];
        this.#raw = 0;
        this.#run = 0;
        this.#sample(stamp, arrivalMs);
        return;
      }
      if (older) return;
    } else if (older) {
      return;
    } else {
      this.#run = 0;
    }
    this.#sample(stamp, arrivalMs);
  }

  /** The write-stamp estimate: undefined while both windows are empty. */
  #estimate(): number | undefined {
    const m = this.#recent[0]?.v;
    const M = this.#hold[0]?.v;
    if (m === undefined || M === undefined) return undefined;
    const gap = M - m;
    return m + Math.min(gap, Math.max(0, 2 * OFFSET_HOLD_GAP_MS - gap)) / 2;
  }

  /** Enters one stamp − arrival in both windows, and empties the lateness ring when that raised
   *  the offset by more than the bound. */
  #enter(stamp: number, arrivalMs: number): void {
    const before = this.#estimate();
    const entry = { arrivalMs, v: stamp - arrivalMs };
    enter(this.#recent, OFFSET_WINDOW_MS, entry);
    enter(this.#hold, OFFSET_HOLD_WINDOW_MS, entry);
    if (before !== undefined && (this.#estimate() as number) - before > RESET_BOUND_MS)
      this.#ring = [];
  }

  /** The percentile of the ring's lateness against the offset, capped at the step. */
  #lateness(): number {
    const offset = this.#estimate() as number;
    const lateness = this.#ring.map((x) => Math.max(0, offset - x)).sort((a, b) => a - b);
    const rank = Math.ceil((this.#deltaPercentile * lateness.length) / 100);
    return Math.min(this.#stepMs, lateness[rank - 1] ?? 0);
  }

  #observation(stamp: number, arrivalMs: number): void {
    this.#enter(stamp, arrivalMs);
    this.#raw = Math.max(this.#raw, this.#lateness());
  }

  #sample(stamp: number, arrivalMs: number): void {
    this.#enter(stamp, arrivalMs);
    this.#ring.push(stamp - arrivalMs);
    if (this.#ring.length > DELTA_SAMPLES) this.#ring.shift();
    const p = this.#lateness();
    this.#raw = p >= this.#raw ? p : this.#raw + (p - this.#raw) / DELTA_FALL_DIVISOR;
    this.#lastStamp = stamp;
    this.#count += 1;
  }

  /** Server time minus local time: the write-stamp estimate once a sample or an observation is
   *  taken, else the latest battle-window sample, else the constructor's `fallbackOffsetMs`. */
  offsetMs(): number {
    return this.#estimate() ?? this.#windowOffsetMs ?? this.#fallbackOffsetMs;
  }

  /** Delta read at a frame of `frameMs`: undefined before the first write sample, whatever the
   *  observations taken. */
  deltaMs(frameMs: number): number | undefined {
    if (this.#count === 0) return undefined;
    return Math.min(this.#stepMs, Math.max(frameMs, this.#raw));
  }

  /** Write samples taken since construction or the last `forgetWrites`. */
  sampleCount(): number {
    return this.#count;
  }

  /** Forget the write samples and observations (a new connection): the next update starts the
   *  estimate over. The offset they gave stays the estimate until a write sample, an observation
   *  or a battle-window sample replaces it. */
  forgetWrites(): void {
    this.#windowOffsetMs = this.#estimate() ?? this.#windowOffsetMs;
    this.#recent = [];
    this.#hold = [];
    this.#ring = [];
    this.#raw = 0;
    this.#lastStamp = undefined;
    this.#count = 0;
    this.#run = 0;
  }

  /** One battle-window sample: `serverMs` seen at local time `localNowMs`. A non-finite argument
   *  is ignored. */
  observe(serverMs: number, localNowMs: number): void {
    if (!Number.isFinite(serverMs) || !Number.isFinite(localNowMs)) return;
    this.#windowOffsetMs = serverMs - localNowMs;
  }

  /** The server-time estimate at local time `localNowMs`. */
  now(localNowMs: number): number {
    return localNowMs + this.offsetMs();
  }

  /** The clock rows of one store batch: a known clock id whose `windowOpenMs` changed to a new value
   *  is a window opened just now, sampled at `localNowMs`; a first sighting is only remembered. */
  observeWindows(rows: readonly ClockWindowRow[], localNowMs: number): void {
    for (const { clockId, windowOpenMs } of rows) {
      const known = this.#seen.has(clockId);
      const before = this.#seen.get(clockId);
      this.#seen.set(clockId, windowOpenMs);
      if (known && windowOpenMs !== null && windowOpenMs !== before) {
        this.observe(Number(windowOpenMs), localNowMs);
      }
    }
  }

  /** Forget every remembered clock id; the offset stays. A reconnect and a zone switch both call
   *  it: the next row of each clock is a first sighting, remembered and not sampled. After a
   *  reconnect those rows are a snapshot; a zone switch keeps the battle's rows and its frame. */
  forgetWindows(): void {
    this.#seen.clear();
  }
}
