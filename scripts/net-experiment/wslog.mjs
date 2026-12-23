// B's message log (docs/net-experiment.md, "B's message log"): the server's frames to B's page,
// decoded outside the page so a frozen build needs no hook; the watcher's clock replayed over
// them; and each excess stand-still attributed to the server's dating or to late data. A's
// message log is read the same way: its move events, its reducer results and the calls it sent.
// Pure: bytes and times in, rows and labels out, B's log lines to the writer it is handed. The
// layout is the spacetimedb 2.16.1 client protocol (BSATN, little-endian), as its TypeScript SDK
// writes it.
import { brotliDecompressSync, gunzipSync } from 'node:zlib';

const MESSAGE_KINDS = [
  'InitialConnection',
  'SubscribeApplied',
  'UnsubscribeApplied',
  'SubscriptionError',
  'TransactionUpdate',
  'OneOffQueryResult',
  'ReducerResult',
  'ProcedureResult',
  'SubscribeBatchApplied',
];
const DIRECTIONS = ['North', 'South', 'East', 'West'];
const ACTIONS = ['Idle', 'Walking', 'Jumping'];
const MOVE_INPUTS = ['Step', 'Jump', 'Face'];
const MOVE_EVENT_KINDS = [
  'Move',
  'Turn',
  'Bump',
  'Jump',
  'StopReleased',
  'StopLock',
  'StopWarp',
  'StopEncounter',
  'Leave',
];
const REDUCER_OUTCOMES = { Ok: 'ok', OkEmpty: 'ok', Err: 'err', InternalError: 'internal' };
const CLIENT_KINDS = [
  'Subscribe',
  'Unsubscribe',
  'OneOffQuery',
  'CallReducer',
  'CallProcedure',
  'SubscribeBatch',
];

class Reader {
  constructor(bytes) {
    this.bytes = bytes;
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.at = 0;
  }
  get remaining() {
    return this.bytes.length - this.at;
  }
  take(n) {
    if (n > this.remaining) throw new RangeError(`a read of ${n} bytes runs past the frame`);
    const at = this.at;
    this.at += n;
    return at;
  }
  u8() {
    return this.view.getUint8(this.take(1));
  }
  u16() {
    return this.view.getUint16(this.take(2), true);
  }
  u32() {
    return this.view.getUint32(this.take(4), true);
  }
  i32() {
    return this.view.getInt32(this.take(4), true);
  }
  u64() {
    return this.view.getBigUint64(this.take(8), true);
  }
  i64() {
    return this.view.getBigInt64(this.take(8), true);
  }
  bool() {
    const b = this.u8();
    if (b > 1) throw new Error(`a bool byte of ${b}`);
    return b === 1;
  }
  bytesOf(n) {
    const at = this.take(n);
    return this.bytes.subarray(at, at + n);
  }
  byteArray() {
    return this.bytesOf(this.u32());
  }
  string() {
    return new TextDecoder().decode(this.byteArray());
  }
  array(item) {
    const n = this.u32();
    return Array.from({ length: n }, () => item());
  }
  option(some) {
    const tag = this.u8();
    if (tag === 0) return some();
    if (tag === 1) return null;
    throw new Error(`an option tag of ${tag}`);
  }
  tag(names, what) {
    const tag = this.u8();
    if (tag >= names.length) throw new Error(`a ${what} tag of ${tag}`);
    return names[tag];
  }
}

/** A row list's rows, as byte slices: fixed-size rows, or rows at the given offsets. */
function rowList(r) {
  const hint = r.tag(['FixedSize', 'RowOffsets'], 'row size hint');
  const size = hint === 'FixedSize' ? r.u16() : null;
  const offsets = hint === 'RowOffsets' ? r.array(() => Number(r.u64())) : null;
  const data = r.byteArray();
  if (size !== null) {
    if (size === 0) return [];
    if (data.length % size !== 0) throw new Error('a fixed-size row list ends mid-row');
    return Array.from({ length: data.length / size }, (_, i) =>
      data.subarray(i * size, (i + 1) * size),
    );
  }
  return offsets.map((from, i) => data.subarray(from, offsets[i + 1] ?? data.length));
}

const queryRows = (r) => r.array(() => ({ table: r.string(), inserts: rowList(r), deletes: [] }));

function transactionUpdate(r) {
  return r
    .array(() => {
      r.u32();
      return r.array(() => {
        const table = r.string();
        const updates = r.array(() => {
          const kind = r.tag(['PersistentTable', 'EventTable'], 'table rows');
          if (kind === 'PersistentTable') return { inserts: rowList(r), deletes: rowList(r) };
          return { inserts: rowList(r), deletes: [] };
        });
        return {
          table,
          inserts: updates.flatMap((u) => u.inserts),
          deletes: updates.flatMap((u) => u.deletes),
        };
      });
    })
    .flat();
}

/**
 * A reducer's Err as the SDK reads it: a BSATN string inside the error's bytes. Bytes that are
 * not one string are read as UTF-8 text.
 */
function errorText(bytes) {
  const inner = new Reader(bytes);
  if (inner.remaining >= 4 && inner.view.getUint32(0, true) === inner.remaining - 4) {
    return inner.string();
  }
  return new TextDecoder().decode(bytes);
}

function message(r) {
  const kind = r.tag(MESSAGE_KINDS, 'server message');
  switch (kind) {
    case 'InitialConnection':
      r.bytesOf(32);
      r.bytesOf(16);
      r.string();
      return { kind, tables: [] };
    case 'SubscribeApplied': {
      r.u32();
      r.u32();
      return { kind, tables: queryRows(r) };
    }
    case 'UnsubscribeApplied': {
      r.u32();
      r.u32();
      const rows = r.option(() => queryRows(r)) ?? [];
      return {
        kind,
        tables: rows.map((t) => ({ table: t.table, inserts: [], deletes: t.inserts })),
      };
    }
    case 'SubscriptionError':
      r.option(() => r.u32());
      r.u32();
      r.string();
      return { kind, tables: [] };
    case 'TransactionUpdate':
      return { kind, tables: transactionUpdate(r) };
    case 'OneOffQueryResult': {
      r.u32();
      const ok = r.tag(['ok', 'err'], 'result') === 'ok';
      if (ok) return { kind, tables: queryRows(r) };
      r.string();
      return { kind, tables: [] };
    }
    case 'ReducerResult': {
      const request_id = r.u32();
      const timestamp_ms = Number(r.i64()) / 1000;
      const tag = r.tag(Object.keys(REDUCER_OUTCOMES), 'reducer outcome');
      const result = { request_id, timestamp_ms, outcome: REDUCER_OUTCOMES[tag], error: null };
      if (tag === 'Ok') {
        r.byteArray();
        return { kind, result, tables: transactionUpdate(r) };
      }
      if (tag === 'Err') result.error = errorText(r.byteArray());
      if (tag === 'InternalError') result.error = r.string();
      return { kind, result, tables: [] };
    }
    case 'ProcedureResult': {
      const status = r.tag(['Returned', 'InternalError'], 'procedure status');
      if (status === 'Returned') r.byteArray();
      else r.string();
      r.i64();
      r.i64();
      r.u32();
      return { kind, tables: [] };
    }
    default: {
      r.u32();
      const tables = r
        .array(() => {
          r.u32();
          const applied = r.tag(['Applied', 'Error'], 'subscribe set outcome') === 'Applied';
          if (applied) return queryRows(r);
          r.string();
          return [];
        })
        .flat();
      return { kind, tables };
    }
  }
}

/**
 * The messages of one server frame, in order: its first byte names the compression (0 none,
 * 1 brotli, 2 gzip) and the rest is one or more messages back to back. Each message is its kind
 * and the rows it carries per table, as byte slices.
 */
export function decodeServerFrame(bytes) {
  const frame = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (frame.length === 0) throw new Error('an empty frame has no compression byte');
  const body = frame.subarray(1);
  let payload;
  if (frame[0] === 0) payload = body;
  else if (frame[0] === 1) payload = new Uint8Array(brotliDecompressSync(body));
  else if (frame[0] === 2) payload = new Uint8Array(gunzipSync(body));
  else throw new Error(`a frame's compression byte is ${frame[0]}, not 0, 1 or 2`);
  if (payload.length === 0) throw new Error('a frame with no message');
  const r = new Reader(payload);
  const out = [];
  while (r.remaining > 0) out.push(message(r));
  return out;
}

/** A `character` row's columns, in the order the module declares them. */
export function decodeCharacter(rowBytes) {
  const r = new Reader(rowBytes);
  const row = {
    entity_id: r.u64().toString(),
    zone_id: r.u32(),
    tile_x: r.i32(),
    tile_y: r.i32(),
    facing: r.tag(DIRECTIONS, 'direction'),
    action: r.tag(ACTIONS, 'action'),
    move_started_at_ms: Number(r.i64()),
    sprite_id: r.u32(),
    move_queue: r.array(() => {
      const tag = r.tag(MOVE_INPUTS, 'move input');
      return tag === 'Jump' ? { tag } : { tag, dir: r.tag(DIRECTIONS, 'direction') };
    }),
    acked_seq: Number(r.u64()),
    written_at_ms: Number(r.i64()),
    held: r.bool(),
    encounter_hint: r.option(() => ({ left: r.u32(), grace: r.u8() })),
  };
  if (r.remaining !== 0) throw new Error(`${r.remaining} bytes left after a character row`);
  return row;
}

/** A `move_event` row's columns, in the order the module declares them. */
export function decodeMoveEvent(rowBytes) {
  const r = new Reader(rowBytes);
  const row = {
    entity_id: r.u64().toString(),
    zone_id: r.u32(),
    seq: r.u64().toString(),
    kind: r.tag(MOVE_EVENT_KINDS, 'move event kind'),
    dir: r.tag(DIRECTIONS, 'direction'),
    from_x: r.i32(),
    from_y: r.i32(),
    from_slot_ms: Number(r.i64()),
    prev_dir: r.tag(DIRECTIONS, 'direction'),
    accepted_at_ms: Number(r.i64()),
  };
  if (r.remaining !== 0) throw new Error(`${r.remaining} bytes left after a move_event row`);
  return row;
}

/** The `move_event` rows the messages insert, in order, each with the time they arrived. */
export function moveEvents(messages, recvMs) {
  return messages.flatMap((m) =>
    m.tables
      .filter((t) => t.table === 'move_event')
      .flatMap((t) => t.inserts)
      .map((b) => ({ ...decodeMoveEvent(b), recv_ms: recvMs })),
  );
}

/** The reducer results among the messages, in order: request, time, outcome and error. */
export function reducerResults(messages) {
  return messages.filter((m) => m.kind === 'ReducerResult').map((m) => ({ ...m.result }));
}

function clientMessage(r) {
  const kind = r.tag(CLIENT_KINDS, 'client message');
  switch (kind) {
    case 'CallReducer':
    case 'CallProcedure': {
      const request_id = r.u32();
      const flags = r.u8();
      const name = r.string();
      const args = r.byteArray();
      return kind === 'CallReducer' ? { kind, request_id, flags, reducer: name, args } : { kind };
    }
    case 'Subscribe':
      r.u32();
      r.u32();
      r.array(() => r.string());
      return { kind };
    case 'Unsubscribe':
      r.u32();
      r.u32();
      r.tag(['Default', 'SendDroppedRows'], 'unsubscribe flags');
      return { kind };
    case 'OneOffQuery':
      r.u32();
      r.string();
      return { kind };
    default:
      r.u32();
      r.array(() => {
        r.u32();
        r.array(() => r.string());
      });
      return { kind };
  }
}

/** The messages of one client frame, in order: one or more back to back, uncompressed. */
export function decodeClientFrames(bytes) {
  // A plain byte view, so the argument bytes a message carries are one too.
  const view = ArrayBuffer.isView(bytes)
    ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    : new Uint8Array(bytes);
  const r = new Reader(view);
  if (r.remaining === 0) throw new Error('a client frame with no message');
  const out = [];
  while (r.remaining > 0) out.push(clientMessage(r));
  return out;
}

/** A client frame of one message: a reducer call's request, flags, name and argument bytes. */
export function decodeClientFrame(bytes) {
  const messages = decodeClientFrames(bytes);
  if (messages.length !== 1) throw new Error(`a frame of ${messages.length} client messages`);
  return messages[0];
}

/** A movement call's arguments: `enqueue_move`'s input and seq, `release_move`'s none. */
export function moveCall({ reducer, args }) {
  if (reducer === 'release_move') return {};
  if (reducer !== 'enqueue_move') return null;
  const r = new Reader(args);
  const tag = r.tag(MOVE_INPUTS, 'move input');
  const dir = tag === 'Jump' ? null : r.tag(DIRECTIONS, 'direction');
  return { input: { tag, dir }, seq: r.u64().toString() };
}

const MOVE_REDUCERS = ['enqueue_move', 'release_move'];

/** The results of the calls to `reducers` with the given outcome. */
function resultsOf({ calls, results, reducers, outcome }) {
  const byRequest = new Map(calls.map((c) => [c.request_id, c.reducer]));
  return results.filter(
    (res) => res.outcome === outcome && reducers.includes(byRequest.get(res.request_id)),
  );
}

/** The refused movement calls, counted by the error the server named. */
export function refusalCounts({ calls, results, reducers = MOVE_REDUCERS }) {
  const out = {};
  for (const res of resultsOf({ calls, results, reducers, outcome: 'err' }))
    out[res.error] = (out[res.error] ?? 0) + 1;
  return out;
}

/** The movement calls that failed with a server's internal error, which is not a refusal. */
export function internalCount({ calls, results, reducers = MOVE_REDUCERS }) {
  return resultsOf({ calls, results, reducers, outcome: 'internal' }).length;
}

const hex = (bytes) => Buffer.from(bytes).toString('hex');

/**
 * The `character` changes a frame's messages carry, as the SDK delivers them: a delete and an
 * insert of one entity in one message are an update (from the deleted row's zone); a lone insert
 * or delete is itself. A row a message lists twice (two subscriptions holding it) counts once.
 */
export function characterChanges(messages, recvMs) {
  const out = [];
  for (const m of messages) {
    const of = (side) => {
      const seen = new Set();
      return m.tables
        .filter((t) => t.table === 'character')
        .flatMap((t) => t[side])
        .filter((b) => !seen.has(hex(b)) && seen.add(hex(b)))
        .map(decodeCharacter);
    };
    const inserts = of('inserts');
    const deletes = of('deletes');
    const deleted = new Map(deletes.map((row) => [row.entity_id, row]));
    for (const row of inserts) {
      const old = deleted.get(row.entity_id);
      if (old === undefined) out.push({ recv_ms: recvMs, kind: 'insert', from_zone: null, row });
      else {
        deleted.delete(row.entity_id);
        out.push({ recv_ms: recvMs, kind: 'update', from_zone: old.zone_id, row });
      }
    }
    for (const row of deleted.values()) {
      out.push({ recv_ms: recvMs, kind: 'delete', from_zone: null, row });
    }
  }
  return out;
}

/**
 * B's message log: each server frame `onDownlink(message, atMs)` hands it (a text frame is not
 * kept), kept as the down lane delivers it and decoded by `decodeKept(skew)` after the walk, so
 * the delivery waits for nothing, its changes on the wall clock with the walk's own skew. A frame
 * that does not decode is skipped, counted and handed to `onError`. `changes` holds every change
 * decoded; `writeWalk(meta)` appends one line (`meta`, the line's decode errors and the changes
 * decoded since the line before) to `append`, so the lines together are B's log up to the last
 * walk written.
 */
export function createDownlinkLog({
  append,
  decode = (bytes, atMs) => characterChanges(decodeServerFrame(bytes), atMs),
  onError = () => {},
}) {
  const changes = [];
  let kept = [];
  let logged = 0;
  let lineErrors = 0;
  const log = {
    changes,
    decodeErrors: 0,
    onDownlink(message, atMs) {
      if (typeof message !== 'string') kept.push([message, atMs]);
    },
    decodeKept(skew) {
      for (const [message, atMs] of kept) {
        try {
          changes.push(...decode(message, atMs + skew));
        } catch (e) {
          log.decodeErrors += 1;
          lineErrors += 1;
          onError(e);
        }
      }
      kept = [];
    },
    writeWalk({ cell, walk_k, attempt, warmup, walk_from_ms }) {
      append(
        `${JSON.stringify({
          cell,
          walk_k,
          attempt,
          warmup,
          walk_from_ms,
          decode_errors: lineErrors,
          changes: changes
            .slice(logged)
            .map((c) => [
              c.recv_ms,
              c.kind,
              c.from_zone,
              c.row.entity_id,
              c.row.zone_id,
              c.row.tile_x,
              c.row.tile_y,
              c.row.action,
              c.row.move_started_at_ms,
              c.row.written_at_ms,
              c.row.held,
            ]),
        })}\n`,
      );
      logged = changes.length;
      lineErrors = 0;
    },
  };
  return log;
}

/**
 * The watcher's clock replayed over B's logged changes: before each read, a fresh clock is
 * offered every change that had arrived by then, as the page's connection offers rows. Gives,
 * per read, Delta before its floor (`raw`), Delta at the read's frame and the clock's offset.
 */
export function replayDelta({ ServerClock, changes, drawnZoneId, reads }) {
  return reads.map(({ t, frameMs }) => {
    const clock = new ServerClock();
    for (const c of changes) {
      if (c.recv_ms > t) break;
      if (c.kind === 'delete') continue;
      const offer =
        c.kind === 'update' ? { kind: 'update', fromZoneId: c.from_zone } : { kind: 'insert' };
      clock.offerRow(
        offer,
        {
          zoneId: c.row.zone_id,
          writtenAtMs: BigInt(c.row.written_at_ms),
          moveStartedAtMs: BigInt(c.row.move_started_at_ms),
        },
        c.recv_ms,
        drawnZoneId,
      );
    }
    return {
      t,
      raw: clock.deltaMs(0) ?? null,
      delta: clock.deltaMs(frameMs) ?? null,
      offset: clock.offsetMs(),
    };
  });
}

/** The replay against the page's own Delta: within one frame interval at every read both have. */
export function checkReplay(replayed, recorded, frameIntervalMs) {
  let maxErrMs = null;
  for (const [i, r] of replayed.entries()) {
    const page = recorded[i];
    if (typeof r.delta !== 'number' || typeof page !== 'number') continue;
    const err = Math.abs(r.delta - page);
    if (maxErrMs === null || err > maxErrMs) maxErrMs = err;
  }
  return { maxErrMs, ok: maxErrMs !== null && maxErrMs <= frameIntervalMs };
}

/**
 * Each of B's stand-stills, by the step B drew after it: a gap in the server's dating when that
 * step's data reached B before its slot began (`recv_ms + offset_ms < move_started_at_ms`), late
 * data otherwise, unattributed when no logged step is on that tile.
 */
export function attributeStands({ stands, steps }) {
  const each = stands.map(({ nextTile }) => {
    const step = steps.find((s) => s.tile[0] === nextTile[0] && s.tile[1] === nextTile[1]);
    if (step === undefined) return 'unattributed';
    return step.recv_ms + step.offset_ms < step.move_started_at_ms ? 'dating' : 'late';
  });
  const count = (label) => each.filter((x) => x === label).length;
  return {
    dating: count('dating'),
    late: count('late'),
    unattributed: count('unattributed'),
    each,
  };
}

/**
 * B's steps of the walker from its update rows in time order: a row moving the walker past the
 * furthest path tile reached is one step for each path tile it passes (the first index holding
 * its tile), back to back, the last starting at the row's slot, with the clock offset at the
 * row's arrival. A row on no tile ahead (an Idle row, a tile behind, off the path) is none.
 */
export function stepsFromUpdates({ updates, path, stepMs, offsetAt }) {
  const steps = [];
  let reached = 0;
  for (const u of updates) {
    const i = path.findIndex((t) => t.x === u.row.tile_x && t.y === u.row.tile_y);
    if (i <= reached) continue;
    const offset = offsetAt(u.recv_ms);
    for (let j = reached + 1; j <= i; j += 1) {
      steps.push({
        recv_ms: u.recv_ms,
        tile: [path[j].x, path[j].y],
        move_started_at_ms: u.row.move_started_at_ms - (i - j) * stepMs,
        offset_ms: offset,
      });
    }
    reached = i;
  }
  return steps;
}

/**
 * The replay held to each of B's frames: the runner sees a message just before the page is sent
 * it, and the page handles it after the frame it is drawing, so frame i takes the replay at the
 * frame before when that is strictly nearer the `Delta` the page drew with. A value that is not
 * a number is never nearer.
 */
export function alignReplay(reads, recorded) {
  const far = (r, i) =>
    typeof r?.delta === 'number' && typeof recorded[i] === 'number'
      ? Math.abs(r.delta - recorded[i])
      : Number.POSITIVE_INFINITY;
  return reads.map((r, i) => (i > 0 && far(reads[i - 1], i) < far(r, i) ? reads[i - 1] : r));
}
