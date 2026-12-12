// net/serverClock.ts — the one per-connection server-time estimate: the battle countdowns read it,
// and so does remote playback when its flag selects the clock (a battle clock's deadline is a SERVER epoch instant; measured
// against the raw device clock, a clock 60 s behind hides the "Still there?" warning until after the
// auto-pass).
//
// Write stamps. Every write of a `character` row stamps `written_at_ms`, the writing transaction's
// time. A sample is an UPDATE of a character row of the zone the watcher draws, in that zone before
// and after the update, whose stamp is newer than the last one sampled: one sample per stamp,
// because a zone tick writes every character of the zone with one stamp and its rows arrive
// together. A subscription insert is never a sample (the row may be older than the subscription),
// nor is a zone-changing update, a row of another zone (a prefetched or lingering one: another
// zone's tick, delivered with its own sets) or an older stamp; such a row changes nothing here.
// `move_started_at_ms` is never read: it can lead its write.
//
// offset = the largest (stamp − arrival) among the samples that arrived in the last
// OFFSET_WINDOW_MS. It is a receive-only estimate, so it reads behind the true offset by the link's
// smallest one-way delay; that bias is the same for every row and cancels in playback.
// lateness = arrival + offset − stamp. Delta = the nearest-rank DELTA_PERCENTILE of the lateness of
// the last DELTA_SAMPLES samples: it rises at once and falls by 1/DELTA_FALL_DIVISOR of the gap per sample,
// and a reading is floored at one frame and capped at STEP_MS. A sample that raises the offset by
// more than RESET_BOUND_MS (a forward clock step, a sleep) empties the lateness ring, which was
// measured against the offset before it. RESET_RUN consecutive updates beyond the bound (later than
// RESET_BOUND_MS, or a stamp that much older than the last sampled one: a clock stepped back, a
// long stall) arriving over at least RESET_SPAN_MS restart the estimate from the last of them; a
// backlog delivered at once never spans that, so it never restarts it.
//
// Battle windows. Before the first write sample, the estimate is the battle clock rows'
// `windowOpenMs`, and only a window this client watched OPEN carries "now" on the server: a row
// first seen in a snapshot or after a reconnect may have opened minutes ago. So a clock id is
// remembered on its first sighting, and only a later change of its `windowOpenMs` to a new value is
// a sample. `windowOpenMs` is the server's write instant plus the presentation pad (game-core
// `clock::open_window`, at most the tuning's `pad_cap_ms`), and the sample is taken when the batch
// is applied, after its delivery delay: that estimate is off by the pad minus that delay, either
// way. Before any sample at all, the offset is the constructor's `fallbackOffsetMs`
// (`shell/battleFrame.ts` passes `performance.timeOrigin`, so the estimate is the device clock).
// `forgetWrites` (a reconnect) keeps the write estimate it drops as the latest battle-window-level
// sample, so the countdowns keep a server time until the new connection's first write sample.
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

/** The offset's window, in local (arrival) time. */
export const OFFSET_WINDOW_MS = 15_000;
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

/** One write sample: its local arrival time and stamp − arrival. */
interface WriteSample {
  readonly arrivalMs: number;
  readonly v: number;
}

export class ServerClock {
  readonly #stepMs: number;
  readonly #fallbackOffsetMs: number;
  readonly #deltaPercentile: number;
  /** Server time minus local time from the latest battle-window sample; undefined before any. */
  #windowOffsetMs: number | undefined;
  /** Each clock id's last `windowOpenMs` seen (null kept: null → a value is a new window). */
  readonly #seen = new Map<bigint, bigint | null>();
  /** The offset window, oldest first, `v` strictly decreasing: its head is the offset. */
  #window: WriteSample[] = [];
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
    if (offer.fromZoneId !== row.zoneId || row.zoneId !== drawnZoneId) return;
    const stamp = Number(row.writtenAtMs);
    if (!Number.isFinite(stamp) || !Number.isFinite(arrivalMs)) return;
    const last = this.#lastStamp;
    const older = last !== undefined && stamp <= last;
    // The rest of a transaction's rows: one stamp is one measurement.
    if (older && stamp === last) return;
    const head = this.#window[0];
    const beyond = older
      ? last - stamp > RESET_BOUND_MS
      : head !== undefined && head.v - (stamp - arrivalMs) > RESET_BOUND_MS;
    if (beyond) {
      if (this.#run === 0) this.#runFromMs = arrivalMs;
      this.#run += 1;
      if (this.#run >= RESET_RUN && arrivalMs - this.#runFromMs >= RESET_SPAN_MS) {
        this.#window = [];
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

  #sample(stamp: number, arrivalMs: number): void {
    const v = stamp - arrivalMs;
    const before = this.#window[0]?.v;
    const window = this.#window;
    while (window.length > 0 && (window[0] as WriteSample).arrivalMs < arrivalMs - OFFSET_WINDOW_MS)
      window.shift();
    while (window.length > 0 && (window[window.length - 1] as WriteSample).v <= v) window.pop();
    window.push({ arrivalMs, v });
    const offset = (window[0] as WriteSample).v;
    if (before !== undefined && offset - before > RESET_BOUND_MS) this.#ring = [];
    this.#ring.push(v);
    if (this.#ring.length > DELTA_SAMPLES) this.#ring.shift();
    const lateness = this.#ring.map((x) => Math.max(0, offset - x)).sort((a, b) => a - b);
    const rank = Math.ceil((this.#deltaPercentile * lateness.length) / 100);
    const p = Math.min(this.#stepMs, lateness[rank - 1] ?? 0);
    this.#raw = p >= this.#raw ? p : this.#raw + (p - this.#raw) / DELTA_FALL_DIVISOR;
    this.#lastStamp = stamp;
    this.#count += 1;
  }

  /** Server time minus local time: the write-stamp estimate once one is sampled, else the
   *  latest battle-window sample, else the constructor's `fallbackOffsetMs`. */
  offsetMs(): number {
    return this.#window[0]?.v ?? this.#windowOffsetMs ?? this.#fallbackOffsetMs;
  }

  /** Delta read at a frame of `frameMs`: undefined before the first write sample. */
  deltaMs(frameMs: number): number | undefined {
    if (this.#window.length === 0) return undefined;
    return Math.min(this.#stepMs, Math.max(frameMs, this.#raw));
  }

  /** Write samples taken since construction or the last `forgetWrites`. */
  sampleCount(): number {
    return this.#count;
  }

  /** Forget the write samples (a new connection): the next update starts the estimate over. The
   *  offset they gave stays the estimate until a write or battle-window sample replaces it. */
  forgetWrites(): void {
    this.#windowOffsetMs = this.#window[0]?.v ?? this.#windowOffsetMs;
    this.#window = [];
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

  /** Forget every remembered clock id (a reconnect: the next rows are a snapshot); the offset stays. */
  forgetWindows(): void {
    this.#seen.clear();
  }
}
