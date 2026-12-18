// The overnight runner's disk budget (docs/net-experiment.md, "How a stage runs" → Disk): an
// estimate of a stage's use from the first night's measured sizes, and the refusal to start a
// stage that would leave less than the 5 GiB floor free.

/** A walk's frames. */
export const FRAME_BYTES_PER_WALK = 28_000;
/** A walk's line of B's message log: the character changes B received during it. */
export const WS_BYTES_PER_WALK = 6_000;
/** The host's data directory, per cell. */
export const STDB_BYTES_PER_CELL = 11_000_000;
/** One sample of the host's metrics: 6.3 GB over 326 samples on the first night. */
export const HOST_METRICS_SAMPLE_BYTES = 19_300_000;
/** An hour of the sidecar's export: its largest hour on the first night was over 512 MiB. */
export const PROMETHEUS_BYTES_PER_HOUR = 600_000_000;
export const MIN_FREE_BYTES = 5 * 1024 ** 3;
/** The floor as the messages state it. */
export const FLOOR_TEXT = `${MIN_FREE_BYTES / 1024 ** 3} GiB`;
export const WARMUPS_PER_CELL = 3;

/**
 * Bytes a stage writes: the frames and B's message log of its counted and warm-up walks, each
 * cell's data directory, one host-metrics sample a minute plus the start and end samples, and the
 * sidecar's hours.
 */
export function estimateDiskBytes({ walks, cells, minutes, sidecar }) {
  const frames = (walks + WARMUPS_PER_CELL * cells) * (FRAME_BYTES_PER_WALK + WS_BYTES_PER_WALK);
  const stdb = cells * STDB_BYTES_PER_CELL;
  const host = (Math.ceil(minutes) + 2) * HOST_METRICS_SAMPLE_BYTES;
  const prometheus = sidecar ? Math.ceil(minutes / 60) * PROMETHEUS_BYTES_PER_HOUR : 0;
  return frames + stdb + host + prometheus;
}

const gb = (bytes) => `${(bytes / 1e9).toFixed(1)} GB`;

/** Null when the stage fits above the floor, else the reason it does not. */
export function refusal({ freeBytes, estimateBytes }) {
  if (freeBytes - estimateBytes >= MIN_FREE_BYTES) return null;
  return `the stage needs about ${gb(estimateBytes)} above the ${FLOOR_TEXT} floor; ${gb(freeBytes)} is free`;
}

/**
 * The estimate of a plan's remaining slots: a slot lasts as long as its longest cell, so mixed
 * slots are not packed. Nothing to run estimates 0 bytes.
 */
export function planDiskBytes({ slots, remaining, seconds, sidecar }) {
  const cells = slots.flat();
  const walks = cells.reduce((s, c) => s + remaining(c), 0);
  const minutes =
    slots
      .filter((slot) => slot.length > 0)
      .reduce((s, slot) => s + Math.max(...slot.map(seconds)), 0) / 60;
  const bytes =
    cells.length === 0 ? 0 : estimateDiskBytes({ walks, cells: cells.length, minutes, sidecar });
  return { walks, cells: cells.length, minutes, bytes };
}
