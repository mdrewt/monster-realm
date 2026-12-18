// The sidecar's Prometheus export at the end of a night (docs/net-experiment.md, "How a stage
// runs" → Sidecar export): an hour of each series a file, each response streamed to its file so
// no hour is held as one string.
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

/** The host's series and the machine's load. */
export const SIDECAR_QUERIES = {
  spacetimedb: '{job="spacetimedb"}',
  node: '{job="node",__name__=~"node_load1|node_memory_MemAvailable_bytes|node_cpu_seconds_total|node_pressure_.+"}',
};

const HOUR_MS = 3_600_000;

/**
 * Exports `[from, to)` an hour at a time: for each window and query, fetches the range query
 * through `get(url)` and streams the body into `open(stamp, name)`. A range query includes both
 * ends, so each window's query ends 1 ms before the next window starts, and a window shorter than
 * 1 ms is not asked for. A refused answer or a failed stream does not end the export: a streamed
 * body that fails is passed to `remove(stamp, name)` so no part-written file is left, a refused
 * answer's body is cancelled, and the next window is asked for. A `get` that rejects (no answer
 * at all) ends it, the windows after it skipped. Resolves with `{ stamp, name }` of each file
 * written; when any window failed, rejects after the last window asked for with an error naming
 * each failure in the order attempted, and how many were skipped, the first failure as its cause.
 */
export async function exportSidecar({
  get,
  base,
  queries = SIDECAR_QUERIES,
  from,
  to,
  open,
  remove = () => {},
}) {
  const windows = [];
  for (let h = from; h < to; h += HOUR_MS) {
    const end = Math.min(to, h + HOUR_MS);
    if (end - h < 1) continue;
    const stamp = new Date(h).toISOString().replaceAll(':', '');
    for (const [name, query] of Object.entries(queries)) {
      const url = `${base}/api/v1/query_range?query=${encodeURIComponent(query)}&start=${h / 1000}&end=${(end - 1) / 1000}&step=15`;
      windows.push({ stamp, name, url });
    }
  }
  const written = [];
  const failed = [];
  let skipped = 0;
  for (const [i, { stamp, name, url }] of windows.entries()) {
    let res;
    try {
      res = await get(url);
    } catch (e) {
      // The sidecar did not answer (a network failure or a timeout): the windows after it would
      // wait as long again, so they are not asked for.
      failed.push({ stamp, name, error: e });
      skipped = windows.length - i - 1;
      break;
    }
    try {
      await writeOne({ res, stamp, name, open, remove });
      written.push({ stamp, name });
    } catch (e) {
      failed.push({ stamp, name, error: e });
    }
  }
  if (failed.length > 0) {
    const list = failed.map((f) => `${f.stamp} ${f.name}: ${messageOf(f.error)}`).join('; ');
    const rest =
      skipped > 0 ? `; ${skipped} file(s) skipped after the sidecar stopped answering` : '';
    throw new Error(`the sidecar export failed for ${failed.length} file(s): ${list}${rest}`, {
      cause: failed[0].error,
    });
  }
  return written;
}

const messageOf = (e) => (e instanceof Error ? e.message : String(e));

/** One window and query's answer, streamed to its file, which is removed if streaming fails. */
async function writeOne({ res, stamp, name, open, remove }) {
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new Error(`the sidecar answered ${res.status} for ${name}`);
  }
  try {
    await pipeline(Readable.fromWeb(res.body), open(stamp, name));
  } catch (e) {
    try {
      await remove(stamp, name);
    } catch (r) {
      throw new Error(`${e.message}; removing ${stamp}.${name} failed: ${r.message}`, { cause: e });
    }
    throw e;
  }
}
