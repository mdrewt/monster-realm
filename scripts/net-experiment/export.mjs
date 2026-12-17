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
 * through `get(url)` and streams the body into `open(stamp, name)`. An hour whose streaming fails
 * is passed to `remove(stamp, name)` before the error is rethrown, so no part-written hour is
 * left. Returns `{ stamp, name }` of each file written.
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
  const written = [];
  for (let h = from; h < to; h += HOUR_MS) {
    const end = Math.min(to, h + HOUR_MS);
    for (const [name, query] of Object.entries(queries)) {
      const url = `${base}/api/v1/query_range?query=${encodeURIComponent(query)}&start=${h / 1000}&end=${end / 1000}&step=15`;
      const res = await get(url);
      if (!res.ok) throw new Error(`the sidecar answered ${res.status} for ${name}`);
      const stamp = new Date(h).toISOString().replaceAll(':', '');
      try {
        await pipeline(Readable.fromWeb(res.body), open(stamp, name));
      } catch (e) {
        try {
          await remove(stamp, name);
        } catch (r) {
          throw new Error(`${e.message}; removing ${stamp}.${name} failed: ${r.message}`, {
            cause: e,
          });
        }
        throw e;
      }
      written.push({ stamp, name });
    }
  }
  return written;
}
