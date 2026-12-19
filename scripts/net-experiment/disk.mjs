// The overnight runner's disk budget (docs/net-experiment.md, "How a night runs" → Disk): an
// estimate of a night's use from measured sizes, and the refusal to start cells that would leave
// less than the 5 GiB floor free.

/** A walk's frames. */
export const FRAME_BYTES_PER_WALK = 28_000;
/** A walk's line of B's message log: 2.8 KB on average and 9.8 KB at most on the dry run. */
export const WS_BYTES_PER_WALK = 6_000;
/**
 * A crowd walk's frames line, sixteen walkers' sends and B's frames of each: 194 to 216 KB on the
 * dry run.
 */
export const CROWD_FRAME_BYTES_PER_WALK = 220_000;
/**
 * A crowd walk's line of B's message log: 13 to 15 KB on the dry run, and 39 to 48 KB on a cell's
 * first line, which holds its setup.
 */
export const CROWD_WS_BYTES_PER_WALK = 50_000;
/** The host's data directory, per cell: each cell's clear publish leaves a replica of about 14 MB. */
export const STDB_BYTES_PER_CELL = 14_000_000;
/**
 * One sample of the host's metrics, per lane database: the host reports every database it has
 * run, and a lane's cells reuse its database (0.70 MB a database on the dry run).
 */
export const HOST_METRICS_BYTES_PER_DATABASE = 800_000;
/** Minutes between the runner's host-metrics samples: the sidecar keeps the same every 15 s. */
export const HOST_METRICS_MINUTES = Object.freeze({ withSidecar: 5, alone: 1 });
/**
 * An hour of the sidecar's export: the host's series of one lane database (20 MB an hour a
 * database on the dry run) and the machine's (1.5 MB), each with a margin.
 */
export const PROMETHEUS_BYTES_PER_DATABASE_HOUR = 30_000_000;
export const PROMETHEUS_MACHINE_BYTES_PER_HOUR = 2_000_000;
export const MIN_FREE_BYTES = 5 * 1024 ** 3;
/** The floor as the messages state it. */
export const FLOOR_TEXT = `${MIN_FREE_BYTES / 1024 ** 3} GiB`;
export const WARMUPS_PER_CELL = 3;

/**
 * Bytes a stage writes: the frames and B's message log of its counted and warm-up walks (of which
 * `crowdWalks` counted walks and `crowdCells` cells are the crowd's, at a crowd walk's sizes),
 * each cell's replica, the host-metrics samples (one every 5 minutes with the sidecar, else every
 * minute, plus the start and end samples) of `databases` lane databases, and the sidecar's hours.
 */
export function estimateDiskBytes({
  walks,
  cells,
  crowdWalks = 0,
  crowdCells = 0,
  minutes,
  sidecar,
  databases,
}) {
  if (!(Number.isInteger(databases) && databases >= 1))
    throw new Error(`the estimate needs 1 or more lane databases, not ${databases}`);
  const crowd = crowdWalks + WARMUPS_PER_CELL * crowdCells;
  const frames =
    (walks + WARMUPS_PER_CELL * cells - crowd) * (FRAME_BYTES_PER_WALK + WS_BYTES_PER_WALK) +
    crowd * (CROWD_FRAME_BYTES_PER_WALK + CROWD_WS_BYTES_PER_WALK);
  const stdb = cells * STDB_BYTES_PER_CELL;
  const every = sidecar ? HOST_METRICS_MINUTES.withSidecar : HOST_METRICS_MINUTES.alone;
  const host = (Math.ceil(minutes / every) + 2) * databases * HOST_METRICS_BYTES_PER_DATABASE;
  const prometheus = sidecar
    ? Math.ceil(minutes / 60) *
      (databases * PROMETHEUS_BYTES_PER_DATABASE_HOUR + PROMETHEUS_MACHINE_BYTES_PER_HOUR)
    : 0;
  return frames + stdb + host + prometheus;
}

const gb = (bytes) => `${(bytes / 1e9).toFixed(1)} GB`;

/** Null when the stage fits above the floor, else the reason it does not. */
export function refusal({ freeBytes, estimateBytes }) {
  if (freeBytes - estimateBytes >= MIN_FREE_BYTES) return null;
  return `the stage needs about ${gb(estimateBytes)} above the ${FLOOR_TEXT} floor; ${gb(freeBytes)} is free`;
}

/**
 * The estimate of a plan's remaining slots at `databases` lane databases: a slot lasts as long as
 * its longest cell, so mixed slots are not packed. Nothing to run estimates 0 bytes.
 */
export function planDiskBytes({ slots, remaining, seconds, sidecar, databases }) {
  const cells = slots.flat();
  const walks = cells.reduce((s, c) => s + remaining(c), 0);
  const crowd = cells.filter((c) => c.part === 'crowd');
  const minutes =
    slots
      .filter((slot) => slot.length > 0)
      .reduce((s, slot) => s + Math.max(...slot.map(seconds)), 0) / 60;
  const bytes =
    cells.length === 0
      ? 0
      : estimateDiskBytes({
          walks,
          cells: cells.length,
          crowdWalks: crowd.reduce((s, c) => s + remaining(c), 0),
          crowdCells: crowd.length,
          minutes,
          sidecar,
          databases,
        });
  return { walks, cells: cells.length, minutes, bytes };
}
