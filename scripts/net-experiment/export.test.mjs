// export.mjs: the sidecar's Prometheus series streamed to one file per hour and query.
import assert from 'node:assert/strict';
import { Writable } from 'node:stream';
import { test } from 'node:test';
import { exportSidecar, SIDECAR_QUERIES } from './export.mjs';

const HOUR_MS = 3_600_000;
const BASE = 'http://127.0.0.1:9470';
const MIB = 1024 * 1024;
/** 513 MiB: one MiB over V8's 512 MiB string limit. */
const OVER_LIMIT_BYTES = 537_919_488;

const SPACETIMEDB_QUERY = '{job="spacetimedb"}';
const NODE_QUERY =
  '{job="node",__name__=~"node_load1|node_memory_MemAvailable_bytes|node_cpu_seconds_total|node_pressure_.+"}';

/** A Writable that keeps what it receives as text and records when it finished. */
function collectingSink() {
  const chunks = [];
  const sink = new Writable({
    write(chunk, _enc, cb) {
      chunks.push(Buffer.from(chunk));
      setImmediate(cb);
    },
    final(cb) {
      setTimeout(() => {
        sink.finishedWriting = true;
        cb();
      }, 5);
    },
  });
  sink.finishedWriting = false;
  sink.text = () => Buffer.concat(chunks).toString('utf8');
  return sink;
}

/** A Writable that counts bytes and drops them. */
function countingSink() {
  const sink = new Writable({
    write(chunk, _enc, cb) {
      sink.bytes += chunk.length;
      cb();
    },
  });
  sink.bytes = 0;
  return sink;
}

/** A pull-based body that enqueues one reused 1 MiB chunk until `total` bytes are produced. */
function largeBody(total) {
  const chunk = new Uint8Array(MIB).fill(0x41);
  let produced = 0;
  return new ReadableStream({
    pull(controller) {
      if (produced >= total) {
        controller.close();
        return;
      }
      const n = Math.min(MIB, total - produced);
      controller.enqueue(n === MIB ? chunk : chunk.subarray(0, n));
      produced += n;
    },
  });
}

test('SIDECAR_QUERIES are the spacetimedb and node selectors [wr261204-z1a.3]', () => {
  assert.deepEqual(SIDECAR_QUERIES, {
    spacetimedb: '{job="spacetimedb"}',
    node: '{job="node",__name__=~"node_load1|node_memory_MemAvailable_bytes|node_cpu_seconds_total|node_pressure_.+"}',
  });
  assert.deepEqual(Object.keys(SIDECAR_QUERIES), ['spacetimedb', 'node']);
});

test('a body over the 512 MiB string limit streams whole to the sink [wr261204-z1a.3]', async () => {
  const from = Date.UTC(2026, 11, 14, 0, 0, 0);
  const sinks = [];
  const written = await exportSidecar({
    get: async () => new Response(largeBody(OVER_LIMIT_BYTES)),
    base: BASE,
    queries: { big: 'up' },
    from,
    to: from + 60_000,
    open: () => {
      const s = countingSink();
      sinks.push(s);
      return s;
    },
  });
  assert.equal(sinks.length, 1);
  assert.equal(sinks[0].bytes, 537_919_488);
  assert.deepEqual(written, [{ stamp: '2026-12-14T000000.000Z', name: 'big' }]);
});

test('a 2.5-hour span asks for three windows of both queries with exact URLs [wr261204-z1a.3]', async () => {
  const from = Date.UTC(2026, 11, 14, 0, 0, 0);
  const to = from + 9_000_000;
  const urls = [];
  await exportSidecar({
    get: async (url) => {
      urls.push(url);
      return new Response('{}');
    },
    base: BASE,
    from,
    to,
    open: () => collectingSink(),
  });
  const s = encodeURIComponent(SPACETIMEDB_QUERY);
  const n = encodeURIComponent(NODE_QUERY);
  const q = (query, start, end) =>
    `http://127.0.0.1:9470/api/v1/query_range?query=${query}&start=${start}&end=${end}&step=15`;
  assert.deepEqual(urls, [
    q(s, 1797206400, 1797210000),
    q(n, 1797206400, 1797210000),
    q(s, 1797210000, 1797213600),
    q(n, 1797210000, 1797213600),
    q(s, 1797213600, 1797215400),
    q(n, 1797213600, 1797215400),
  ]);
});

test('a 2.5-hour span opens one file per hour and query and returns them in order [wr261204-z1a.3]', async () => {
  const from = Date.UTC(2026, 11, 14, 0, 0, 0);
  const opened = [];
  const sinks = [];
  let served = 0;
  const written = await exportSidecar({
    get: async () => new Response(`body-${served++}`),
    base: BASE,
    from,
    to: from + 9_000_000,
    open: (stamp, name) => {
      opened.push({ stamp, name });
      const sink = collectingSink();
      sinks.push(sink);
      return sink;
    },
  });
  const expected = [
    { stamp: '2026-12-14T000000.000Z', name: 'spacetimedb' },
    { stamp: '2026-12-14T000000.000Z', name: 'node' },
    { stamp: '2026-12-14T010000.000Z', name: 'spacetimedb' },
    { stamp: '2026-12-14T010000.000Z', name: 'node' },
    { stamp: '2026-12-14T020000.000Z', name: 'spacetimedb' },
    { stamp: '2026-12-14T020000.000Z', name: 'node' },
  ];
  assert.deepEqual(opened, expected);
  assert.deepEqual(written, expected);
  assert.deepEqual(
    sinks.map((s) => s.text()),
    ['body-0', 'body-1', 'body-2', 'body-3', 'body-4', 'body-5'],
  );
});

test('the export resolves only after every sink finished writing [wr261204-z1a.3]', async () => {
  const from = Date.UTC(2026, 11, 14, 0, 0, 0);
  const sinks = [];
  await exportSidecar({
    get: async () => new Response('x'.repeat(4096)),
    base: BASE,
    queries: { a: 'qa', b: 'qb' },
    from,
    to: from + HOUR_MS,
    open: () => {
      const sink = collectingSink();
      sinks.push(sink);
      return sink;
    },
  });
  assert.equal(sinks.length, 2);
  assert.deepEqual(
    sinks.map((s) => s.finishedWriting),
    [true, true],
  );
  assert.equal(sinks[1].text(), 'x'.repeat(4096));
});

test('a window exactly one hour long is one window, one millisecond more is two [wr261204-z1a.3]', async () => {
  const from = Date.UTC(2026, 11, 14, 0, 0, 0);
  const run = async (to) => {
    const urls = [];
    await exportSidecar({
      get: async (url) => {
        urls.push(url);
        return new Response('{}');
      },
      base: BASE,
      queries: { a: 'qa' },
      from,
      to,
      open: () => collectingSink(),
    });
    return urls;
  };
  assert.deepEqual(await run(from + HOUR_MS), [
    'http://127.0.0.1:9470/api/v1/query_range?query=qa&start=1797206400&end=1797210000&step=15',
  ]);
  assert.deepEqual(await run(from + HOUR_MS + 1), [
    'http://127.0.0.1:9470/api/v1/query_range?query=qa&start=1797206400&end=1797210000&step=15',
    'http://127.0.0.1:9470/api/v1/query_range?query=qa&start=1797210000&end=1797210000.001&step=15',
  ]);
});

test('a non-ok response rejects with an error naming its status [wr261204-z1a.3]', async () => {
  const from = Date.UTC(2026, 11, 14, 0, 0, 0);
  await assert.rejects(
    exportSidecar({
      get: async () => new Response('boom', { status: 500 }),
      base: BASE,
      queries: { a: 'qa' },
      from,
      to: from + HOUR_MS,
      open: () => collectingSink(),
    }),
    (e) => e instanceof Error && e.message.includes('500'),
  );
});

test('an ok response beside the refused one is written [wr261204-z1a.3]', async () => {
  const from = Date.UTC(2026, 11, 14, 0, 0, 0);
  const opened = [];
  const sinks = [];
  let atRejection = null;
  await assert.rejects(
    exportSidecar({
      get: async (url) =>
        url.includes('query=qa') ? new Response('ok') : new Response('boom', { status: 503 }),
      base: BASE,
      queries: { a: 'qa', b: 'qb' },
      from,
      to: from + HOUR_MS,
      open: (_stamp, name) => {
        opened.push(name);
        const sink = collectingSink();
        sinks.push(sink);
        return sink;
      },
    }).catch((e) => {
      atRejection = { finished: sinks[0]?.finishedWriting, text: sinks[0]?.text() };
      throw e;
    }),
    (e) => e instanceof Error && e.message.includes('503'),
  );
  assert.deepEqual(opened, ['a']);
  assert.deepEqual(atRejection, { finished: true, text: 'ok' });
});

/** A body that sends one chunk and then errors with `err`. */
function breakingBody(err) {
  let pulls = 0;
  return new ReadableStream({
    pull(controller) {
      if (pulls++ === 0) controller.enqueue(new TextEncoder().encode('partial'));
      else controller.error(err);
    },
  });
}

/** A Writable whose every write fails with `err`. */
function failingSink(err) {
  return new Writable({
    write(_chunk, _enc, cb) {
      cb(err);
    },
  });
}

/**
 * Runs a two-hour export of queries a and b where the third file (hour 1, query a) fails as
 * `mode` says ('body' or 'sink'); records every get, open and remove, and whether each remove had
 * finished when the export rejected.
 */
async function exportWithThirdFileFailing(mode, err) {
  const from = Date.UTC(2026, 11, 14, 0, 0, 0);
  const log = { gets: 0, opened: [], removed: [], removesDoneAtRejection: null, error: null };
  let removesDone = 0;
  let served = 0;
  try {
    await exportSidecar({
      get: async () => {
        log.gets++;
        const i = served++;
        return new Response(mode === 'body' && i === 2 ? breakingBody(err) : `body-${i}`);
      },
      base: BASE,
      queries: { a: 'qa', b: 'qb' },
      from,
      to: from + 2 * HOUR_MS,
      open: (stamp, name) => {
        log.opened.push({ stamp, name });
        return mode === 'sink' && log.opened.length === 3 ? failingSink(err) : collectingSink();
      },
      remove: async (stamp, name) => {
        log.removed.push({ stamp, name });
        await new Promise((r) => setTimeout(r, 10));
        removesDone++;
      },
    });
  } catch (e) {
    log.error = e;
    log.removesDoneAtRejection = removesDone;
  }
  return log;
}

const HOUR_ONE_A = { stamp: '2026-12-14T010000.000Z', name: 'a' };

test('a body that errors mid-stream removes exactly that hour and query [wr261204-z1a.3]', async () => {
  const err = new Error('the body broke');
  const log = await exportWithThirdFileFailing('body', err);
  assert.deepEqual(log.removed, [HOUR_ONE_A]);
});

test('a write stream that errors removes exactly that hour and query [wr261204-z1a.3]', async () => {
  const err = new Error('the disk is full');
  const log = await exportWithThirdFileFailing('sink', err);
  assert.deepEqual(log.removed, [HOUR_ONE_A]);
});

test('a failed stream rejects with the original error after remove finished [wr261204-z1a.3]', async () => {
  for (const mode of ['body', 'sink']) {
    const err = new Error(`the ${mode} failed`);
    const log = await exportWithThirdFileFailing(mode, err);
    assert.ok(log.error instanceof Error, mode);
    assert.equal(log.error.message, `the ${mode} failed`, mode);
    assert.equal(log.removed.length, 1, mode);
    assert.equal(log.removesDoneAtRejection, 1, mode);
  }
});

test('a failed stream exports nothing after it [wr261204-z1a.3]', async () => {
  for (const mode of ['body', 'sink']) {
    const log = await exportWithThirdFileFailing(mode, new Error('stream failed'));
    assert.equal(log.gets, 3, mode);
    assert.deepEqual(
      log.opened,
      [
        { stamp: '2026-12-14T000000.000Z', name: 'a' },
        { stamp: '2026-12-14T000000.000Z', name: 'b' },
        HOUR_ONE_A,
      ],
      mode,
    );
  }
});

test('a refused answer calls neither open nor remove for its hour [wr261204-z1a.3]', async () => {
  const from = Date.UTC(2026, 11, 14, 0, 0, 0);
  const opened = [];
  const removed = [];
  let served = 0;
  await assert.rejects(
    exportSidecar({
      get: async () =>
        served++ === 1 ? new Response('boom', { status: 503 }) : new Response('ok'),
      base: BASE,
      queries: { a: 'qa', b: 'qb' },
      from,
      to: from + HOUR_MS,
      open: (stamp, name) => {
        opened.push({ stamp, name });
        return collectingSink();
      },
      remove: async (stamp, name) => {
        removed.push({ stamp, name });
      },
    }),
    (e) => e instanceof Error && e.message.includes('503'),
  );
  assert.deepEqual(opened, [{ stamp: '2026-12-14T000000.000Z', name: 'a' }]);
  assert.deepEqual(removed, []);
});

test('a get that rejects calls neither open nor remove and rejects with its error [wr261204-z1a.3]', async () => {
  const from = Date.UTC(2026, 11, 14, 0, 0, 0);
  const err = new Error('the connection was refused');
  let opens = 0;
  let removes = 0;
  await assert.rejects(
    exportSidecar({
      get: async () => {
        throw err;
      },
      base: BASE,
      queries: { a: 'qa' },
      from,
      to: from + HOUR_MS,
      open: () => {
        opens++;
        return collectingSink();
      },
      remove: async () => {
        removes++;
      },
    }),
    (e) => e === err,
  );
  assert.equal(opens, 0);
  assert.equal(removes, 0);
});

test('a successful export never calls remove [wr261204-z1a.3]', async () => {
  const from = Date.UTC(2026, 11, 14, 0, 0, 0);
  let removes = 0;
  const written = await exportSidecar({
    get: async () => new Response('ok'),
    base: BASE,
    queries: { a: 'qa', b: 'qb' },
    from,
    to: from + 2 * HOUR_MS,
    open: () => collectingSink(),
    remove: async () => {
      removes++;
    },
  });
  assert.equal(written.length, 4);
  assert.equal(removes, 0);
});

test('with no remove a failed stream rejects with the original error [wr261204-z1a.3]', async () => {
  const from = Date.UTC(2026, 11, 14, 0, 0, 0);
  for (const mode of ['body', 'sink']) {
    const err = new Error(`the ${mode} failed alone`);
    await assert.rejects(
      exportSidecar({
        get: async () => new Response(mode === 'body' ? breakingBody(err) : 'ok'),
        base: BASE,
        queries: { a: 'qa' },
        from,
        to: from + HOUR_MS,
        open: () => (mode === 'sink' ? failingSink(err) : collectingSink()),
      }),
      (e) => !(e instanceof TypeError) && e.message === `the ${mode} failed alone`,
    );
  }
});

test('a failed stream whose remove also rejects names both errors and keeps the stream error as cause [wr261204-z1a.3]', async () => {
  const from = Date.UTC(2026, 11, 14, 0, 0, 0);
  for (const mode of ['body', 'sink']) {
    const streamErr = new Error(`the ${mode} stream broke`);
    const removeErr = new Error(`the ${mode} partial file could not be deleted`);
    const removed = [];
    let caught = null;
    try {
      await exportSidecar({
        get: async () => new Response(mode === 'body' ? breakingBody(streamErr) : 'ok'),
        base: BASE,
        queries: { a: 'qa' },
        from,
        to: from + HOUR_MS,
        open: () => (mode === 'sink' ? failingSink(streamErr) : collectingSink()),
        remove: async (stamp, name) => {
          removed.push({ stamp, name });
          throw removeErr;
        },
      });
    } catch (e) {
      caught = e;
    }
    assert.deepEqual(removed, [{ stamp: '2026-12-14T000000.000Z', name: 'a' }], mode);
    assert.ok(caught instanceof Error, mode);
    assert.ok(caught.message.includes(`the ${mode} stream broke`), `${mode}: ${caught.message}`);
    assert.ok(
      caught.message.includes(`the ${mode} partial file could not be deleted`),
      `${mode}: ${caught.message}`,
    );
    assert.ok(caught.cause instanceof Error, mode);
    assert.ok(caught.cause.message.includes(`the ${mode} stream broke`), mode);
  }
});

test('an empty or inverted span writes nothing and returns an empty list [wr261204-z1a.3]', async () => {
  const from = Date.UTC(2026, 11, 14, 0, 0, 0);
  for (const to of [from, from - 1]) {
    let gets = 0;
    let opens = 0;
    const written = await exportSidecar({
      get: async () => {
        gets++;
        return new Response('{}');
      },
      base: BASE,
      from,
      to,
      open: () => {
        opens++;
        return collectingSink();
      },
    });
    assert.deepEqual(written, []);
    assert.equal(gets, 0);
    assert.equal(opens, 0);
  }
});
