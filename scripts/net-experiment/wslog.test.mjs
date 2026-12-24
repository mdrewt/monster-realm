// wslog.mjs: decodes B's logged WebSocket frames, turns their character rows into changes,
// replays the page's Delta offline through ServerClock, checks the replay against the page's
// recorded Delta, aligns the replay to the drawn frames, builds B's steps from its own updates
// and attributes B's stand-stills; decodes A's move_event rows, reducer results, client frames and
// move calls, and counts A's refused moves.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { brotliCompressSync } from 'node:zlib';
import { BinaryWriter, Timestamp, t } from '../../client/node_modules/spacetimedb/dist/index.mjs';
import { MoveEvent, MoveInput } from '../../client/src/module_bindings/types.ts';
import { ServerClock } from '../../client/src/net/serverClock.ts';
import * as wslog from './wslog.mjs';
import {
  attributeStands,
  characterChanges,
  checkReplay,
  decodeCharacter,
  decodeServerFrame,
  replayDelta,
} from './wslog.mjs';

const fixture = JSON.parse(readFileSync(new URL('./ws-frames.fixture.json', import.meta.url)));

const b64 = (s) => Buffer.from(s, 'base64');
const frame = (name) => b64(fixture.frames[name]);
const rowR0 = () => b64(fixture.character_row_r0);
const rowR1 = () => b64(fixture.character_row_r1);
/** A frame of one or more fixture messages, uncompressed. */
const wrap = (...names) =>
  Buffer.concat([Buffer.from([0]), ...names.map((n) => b64(fixture.messages[n]))]);
const list = (u) => Array.from(u);
/** A decoded table with its row slices as plain byte arrays, for deep comparison. */
const plainTable = (t) => ({
  table: t.table,
  inserts: t.inserts.map(list),
  deletes: t.deletes.map(list),
});
const plainTables = (m) => m.tables.map(plainTable);

test('the nine-kind frame uncompressed decodes to its twelve messages in order [wr261204-z1b.3]', () => {
  const msgs = decodeServerFrame(frame('all_nine_kinds_uncompressed'));
  assert.equal(msgs.length, 12);
  assert.deepEqual(
    msgs.map((m) => m.kind),
    fixture.frames_kinds_order,
  );
});

test('the nine-kind frame gzipped decodes to its twelve messages in order [wr261204-z1b.3]', () => {
  const msgs = decodeServerFrame(frame('all_nine_kinds_gzip'));
  assert.equal(msgs.length, 12);
  assert.deepEqual(
    msgs.map((m) => m.kind),
    fixture.frames_kinds_order,
  );
});

test('a transaction frame carries the character update and two fixed-size player rows [wr261204-z1b.3]', () => {
  const msgs = decodeServerFrame(frame('tx_uncompressed'));
  assert.equal(msgs.length, 1);
  assert.equal(msgs[0].kind, 'TransactionUpdate');
  const tables = msgs[0].tables;
  assert.equal(tables.length, 2);
  const character = tables.filter((t) => t.table === 'character');
  const player = tables.filter((t) => t.table === 'player');
  assert.equal(character.length, 1);
  assert.equal(player.length, 1);
  for (const row of [...character[0].inserts, ...character[0].deletes, ...player[0].inserts]) {
    assert.ok(row instanceof Uint8Array);
  }
  assert.deepEqual(character[0].inserts.map(list), [list(rowR1())]);
  assert.deepEqual(character[0].deletes.map(list), [list(rowR0())]);
  assert.equal(player[0].inserts.length, 2);
  assert.deepEqual(
    player[0].inserts.map((r) => r.length),
    [4, 4],
  );
  assert.equal(player[0].deletes.length, 0);
});

test('a gzip transaction frame decodes like the uncompressed one [wr261204-z1b.3]', () => {
  const plain = decodeServerFrame(frame('tx_uncompressed'));
  const gz = decodeServerFrame(frame('tx_gzip'));
  assert.deepEqual(
    gz.map((m) => m.kind),
    ['TransactionUpdate'],
  );
  assert.deepEqual(plainTables(gz[0]), plainTables(plain[0]));
});

test('a brotli frame (compression byte 1) decodes like the uncompressed one [wr261204-z1b.3]', () => {
  const payload = frame('tx_uncompressed').subarray(1);
  const br = Buffer.concat([Buffer.from([1]), brotliCompressSync(payload)]);
  const msgs = decodeServerFrame(br);
  assert.deepEqual(
    msgs.map((m) => m.kind),
    ['TransactionUpdate'],
  );
  assert.deepEqual(
    plainTables(msgs[0]),
    plainTables(decodeServerFrame(frame('tx_uncompressed'))[0]),
  );
});

test('a plain Uint8Array frame decodes like a Buffer [wr261204-z1b.3]', () => {
  const buf = frame('tx_uncompressed');
  const u8 = new Uint8Array(buf.length);
  u8.set(buf);
  const msgs = decodeServerFrame(u8);
  assert.deepEqual(plainTables(msgs[0]), plainTables(decodeServerFrame(buf)[0]));
});

test('an unknown compression byte throws, the three known ones do not [wr261204-z1b.3]', () => {
  const payload = frame('tx_uncompressed').subarray(1);
  for (const bad of [3, 4, 255]) {
    assert.throws(
      () => decodeServerFrame(Buffer.concat([Buffer.from([bad]), payload])),
      /compression/,
    );
  }
  assert.equal(decodeServerFrame(Buffer.concat([Buffer.from([0]), payload])).length, 1);
});

test('a frame with nothing after the compression byte throws [wr261204-z1b.3]', () => {
  assert.throws(() => decodeServerFrame(Buffer.from([0])));
});

test('a frame cut one byte short throws [wr261204-z1b.3]', () => {
  const tx = frame('tx_uncompressed');
  assert.throws(() => decodeServerFrame(tx.subarray(0, tx.length - 1)));
  const nine = frame('all_nine_kinds_uncompressed');
  assert.throws(() => decodeServerFrame(nine.subarray(0, nine.length - 1)));
});

test('SubscribeApplied carries its character insert [wr261204-z1b.3]', () => {
  const [m] = decodeServerFrame(wrap('subscribe_applied'));
  assert.equal(m.kind, 'SubscribeApplied');
  assert.deepEqual(plainTables(m), [{ table: 'character', inserts: [list(rowR0())], deletes: [] }]);
});

test('ReducerResult Ok carries the TransactionUpdate tables [wr261204-z1b.3]', () => {
  const [ok] = decodeServerFrame(wrap('reducer_result_ok'));
  const [tx] = decodeServerFrame(wrap('transaction_update'));
  assert.equal(ok.kind, 'ReducerResult');
  assert.equal(tx.kind, 'TransactionUpdate');
  assert.equal(tx.tables.length, 2);
  assert.deepEqual(plainTables(ok), plainTables(tx));
});

test('ReducerResult OkEmpty and Err carry no tables [wr261204-z1b.3]', () => {
  for (const name of ['reducer_result_ok_empty', 'reducer_result_err']) {
    const [m] = decodeServerFrame(wrap(name));
    assert.equal(m.kind, 'ReducerResult', name);
    assert.deepEqual(m.tables, [], name);
  }
});

test('UnsubscribeApplied with rows carries them as deletes [wr261204-z1b.3]', () => {
  const [m] = decodeServerFrame(wrap('unsubscribe_applied'));
  assert.equal(m.kind, 'UnsubscribeApplied');
  assert.deepEqual(plainTables(m), [{ table: 'character', inserts: [], deletes: [list(rowR1())] }]);
});

test('UnsubscribeApplied without rows carries no tables [wr261204-z1b.3]', () => {
  const [m] = decodeServerFrame(wrap('unsubscribe_applied_none'));
  assert.equal(m.kind, 'UnsubscribeApplied');
  assert.deepEqual(m.tables, []);
});

test('messages without rows carry no tables [wr261204-z1b.3]', () => {
  for (const [name, kind] of [
    ['initial_connection', 'InitialConnection'],
    ['subscription_error', 'SubscriptionError'],
    ['procedure_result', 'ProcedureResult'],
  ]) {
    const [m] = decodeServerFrame(wrap(name));
    assert.equal(m.kind, kind, name);
    assert.deepEqual(m.tables, [], name);
  }
});

test('SubscribeBatchApplied carries its Applied set rows and not its Error set [wr261204-z1b.3]', () => {
  const [m] = decodeServerFrame(wrap('subscribe_batch_applied'));
  assert.equal(m.kind, 'SubscribeBatchApplied');
  assert.deepEqual(plainTables(m), [
    { table: 'character', inserts: [list(rowR0()), list(rowR1())], deletes: [] },
  ]);
});

test('messages back to back in one frame decode in order [wr261204-z1b.3]', () => {
  const msgs = decodeServerFrame(
    wrap('reducer_result_ok_empty', 'subscribe_applied', 'unsubscribe_applied_none'),
  );
  assert.deepEqual(
    msgs.map((m) => m.kind),
    ['ReducerResult', 'SubscribeApplied', 'UnsubscribeApplied'],
  );
  assert.deepEqual(msgs[0].tables, []);
  assert.equal(msgs[1].tables.length, 1);
  assert.deepEqual(msgs[2].tables, []);
});

test('decodeCharacter reads the walking row r1 [wr261204-z1b.3]', () => {
  assert.deepEqual(decodeCharacter(rowR1()), fixture.expected_rows.character_row_r1);
});

test('decodeCharacter reads the idle row r0 [wr261204-z1b.3]', () => {
  assert.deepEqual(decodeCharacter(rowR0()), fixture.expected_rows.character_row_r0);
});

test('decodeCharacter pins the row fields as literals [wr261204-z1b.3]', () => {
  const r = decodeCharacter(rowR1());
  assert.equal(r.entity_id, '7');
  assert.equal(r.move_started_at_ms, 1765000000123);
  assert.equal(r.written_at_ms, 1765000000150);
  assert.equal(r.acked_seq, 41);
  assert.equal(r.facing, 'East');
  assert.equal('move_queue' in r, false);
  assert.deepEqual(r.encounter_hint, { left: 3, grace: 1 });
  assert.equal(decodeCharacter(rowR0()).encounter_hint, null);
});

// A decoded row holds the module's character columns, in the order they are declared.
test('decodeCharacter returns exactly the character columns in order [wr261204-z.1]', () => {
  assert.deepEqual(Object.keys(decodeCharacter(rowR1())), [
    'entity_id',
    'zone_id',
    'tile_x',
    'tile_y',
    'facing',
    'action',
    'move_started_at_ms',
    'sprite_id',
    'acked_seq',
    'written_at_ms',
    'held',
    'encounter_hint',
  ]);
});

test('decodeCharacter throws on bytes left over after the row [wr261204-z1b.3]', () => {
  assert.throws(() => decodeCharacter(Buffer.concat([rowR1(), Buffer.from([0])])));
  assert.throws(() => decodeCharacter(Buffer.concat([rowR0(), Buffer.from([0])])));
});

test('a transaction frame is one update from zone 1 to tile x 5 [wr261204-z1b.3]', () => {
  const changes = characterChanges(decodeServerFrame(frame('tx_uncompressed')), 1000);
  assert.equal(changes.length, 1);
  const [c] = changes;
  assert.equal(c.kind, 'update');
  assert.equal(c.from_zone, 1);
  assert.equal(c.row.tile_x, 5);
  assert.equal(c.recv_ms, 1000);
  assert.deepEqual(c, {
    recv_ms: 1000,
    kind: 'update',
    from_zone: 1,
    row: fixture.expected_rows.character_row_r1,
  });
});

test('an update takes from_zone from the deleted row [wr261204-z1b.3]', () => {
  const tx = Buffer.from(frame('tx_uncompressed'));
  const at = tx.indexOf(rowR0());
  assert.ok(at > 0);
  assert.equal(tx.lastIndexOf(rowR0()), at);
  tx[at + 8] = 2; // zone_id of the deleted row
  const changes = characterChanges(decodeServerFrame(tx), 1000);
  assert.deepEqual(changes, [
    { recv_ms: 1000, kind: 'update', from_zone: 2, row: fixture.expected_rows.character_row_r1 },
  ]);
});

test('a delete and an insert of different entities are a delete and an insert [wr261204-z1b.3]', () => {
  const tx = Buffer.from(frame('tx_uncompressed'));
  const at = tx.indexOf(rowR0());
  assert.ok(at > 0);
  tx[at] = 8; // entity_id of the deleted row
  const changes = characterChanges(decodeServerFrame(tx), 1000);
  const byKind = [...changes].sort((a, b) => a.kind.localeCompare(b.kind));
  assert.deepEqual(byKind, [
    {
      recv_ms: 1000,
      kind: 'delete',
      from_zone: null,
      row: { ...fixture.expected_rows.character_row_r0, entity_id: '8' },
    },
    { recv_ms: 1000, kind: 'insert', from_zone: null, row: fixture.expected_rows.character_row_r1 },
  ]);
});

test('character changes of several messages come in message order [wr261204-z1b.3]', () => {
  const msgs = decodeServerFrame(
    wrap('subscribe_applied', 'unsubscribe_applied', 'transaction_update', 'reducer_result_ok'),
  );
  const changes = characterChanges(msgs, 2500);
  const { character_row_r0: r0, character_row_r1: r1 } = fixture.expected_rows;
  assert.deepEqual(changes, [
    { recv_ms: 2500, kind: 'insert', from_zone: null, row: r0 },
    { recv_ms: 2500, kind: 'delete', from_zone: null, row: r1 },
    { recv_ms: 2500, kind: 'update', from_zone: 1, row: r1 },
    { recv_ms: 2500, kind: 'update', from_zone: 1, row: r1 },
  ]);
});

test('messages without character rows give no changes [wr261204-z1b.3]', () => {
  const msgs = decodeServerFrame(
    wrap('initial_connection', 'reducer_result_ok_empty', 'unsubscribe_applied_none'),
  );
  assert.deepEqual(characterChanges(msgs, 10), []);
});

/** The message with its character table entry listed a second time, as two subscriptions give it. */
function twiceListed(message) {
  const character = message.tables.filter((t) => t.table === 'character');
  assert.equal(character.length, 1);
  const copy = {
    table: 'character',
    inserts: character[0].inserts.map((b) => Uint8Array.from(b)),
    deletes: character[0].deletes.map((b) => Uint8Array.from(b)),
  };
  return { ...message, tables: [...message.tables, copy] };
}

test('a row inserted in two character entries of one message is one insert [wr261204-z1b.2]', () => {
  const [m] = decodeServerFrame(wrap('subscribe_applied'));
  const changes = characterChanges([twiceListed(m)], 700);
  assert.deepEqual(changes, [
    { recv_ms: 700, kind: 'insert', from_zone: null, row: fixture.expected_rows.character_row_r0 },
  ]);
});

test('a delete and an insert each listed in two entries are one update [wr261204-z1b.2]', () => {
  const [m] = decodeServerFrame(frame('tx_uncompressed'));
  const doubled = twiceListed(m);
  assert.equal(doubled.tables.filter((t) => t.table === 'character').length, 2);
  const changes = characterChanges([doubled], 1000);
  assert.deepEqual(changes, [
    { recv_ms: 1000, kind: 'update', from_zone: 1, row: fixture.expected_rows.character_row_r1 },
  ]);
});

test('different rows of two entities in two character entries both come through [wr261204-z1b.2]', () => {
  const other = Uint8Array.from(rowR0());
  other[0] = 8; // entity_id of the second entry's row
  const m = {
    kind: 'SubscribeApplied',
    tables: [
      { table: 'character', inserts: [Uint8Array.from(rowR0())], deletes: [] },
      { table: 'character', inserts: [other], deletes: [] },
    ],
  };
  const changes = characterChanges([m], 700);
  const r0 = fixture.expected_rows.character_row_r0;
  assert.equal(changes.length, 2);
  assert.deepEqual(
    changes.map((c) => [c.kind, c.row.entity_id]),
    [
      ['insert', '7'],
      ['insert', '8'],
    ],
  );
  assert.deepEqual(changes, [
    { recv_ms: 700, kind: 'insert', from_zone: null, row: r0 },
    { recv_ms: 700, kind: 'insert', from_zone: null, row: { ...r0, entity_id: '8' } },
  ]);
});

// The replay, driven with hand-built changes.

const LOCAL_BASE = 1050;
const STAMP_BASE = 5_000_000;
const PERIOD = 200;

/** A character row as decodeCharacter gives it, at a zone and stamps. */
function charRow({ zone = 1, written, moveStarted }) {
  return {
    ...fixture.expected_rows.character_row_r1,
    zone_id: zone,
    written_at_ms: written,
    move_started_at_ms: moveStarted,
  };
}

/** Zone-1 updates every PERIOD ms, each arriving 50 ms after its stamp on the local clock. */
function steadyUpdates(n, extraLateAt = -1, extraMs = 0) {
  const out = [];
  for (let k = 0; k < n; k++) {
    const written = STAMP_BASE + PERIOD * k;
    out.push({
      recv_ms: LOCAL_BASE + PERIOD * k + (k === extraLateAt ? extraMs : 0),
      kind: 'update',
      from_zone: 1,
      // move_started_at_ms differs from the stamp by a varying amount
      row: charRow({ written, moveStarted: written - 30 - 10 * (k % 3) }),
    });
  }
  return out;
}

test('before any change the replayed raw and delta are null [wr261204-z1b.3]', () => {
  const out = replayDelta({
    ServerClock,
    changes: steadyUpdates(6),
    drawnZoneId: 1,
    reads: [{ t: 1049, frameMs: 16.67 }],
  });
  assert.equal(out.length, 1);
  assert.equal(out[0].t, 1049);
  assert.equal(out[0].raw, null);
  assert.equal(out[0].delta, null);
});

test('constant lateness replays raw 0 and delta equal to the frame [wr261204-z1b.3]', () => {
  const reads = [
    { t: 1049, frameMs: 16.67 },
    { t: 1050, frameMs: 16.67 },
    { t: 1250, frameMs: 16.67 },
    { t: 2100, frameMs: 33.33 },
  ];
  const out = replayDelta({ ServerClock, changes: steadyUpdates(6), drawnZoneId: 1, reads });
  assert.deepEqual(
    out.map((r) => r.t),
    [1049, 1050, 1250, 2100],
  );
  assert.equal(out[0].raw, null);
  assert.equal(out[0].delta, null);
  for (const r of out.slice(1)) {
    assert.equal(r.raw, 0, `raw at ${r.t}`);
    assert.equal(r.offset, 4_998_950, `offset at ${r.t}`);
  }
  assert.equal(out[1].delta, 16.67);
  assert.equal(out[2].delta, 16.67);
  assert.equal(out[3].delta, 33.33);
});

test('one sample 80 ms later than the rest raises raw above 0 [wr261204-z1b.3]', () => {
  const changes = steadyUpdates(6, 3, 80);
  assert.equal(changes[3].recv_ms, 1730);
  const reads = [
    { t: 1729, frameMs: 16.67 },
    { t: 1730, frameMs: 16.67 },
    { t: 2200, frameMs: 16.67 },
  ];
  const out = replayDelta({ ServerClock, changes, drawnZoneId: 1, reads });
  assert.equal(out[0].raw, 0);
  assert.ok(out[1].raw > 0, `raw ${out[1].raw}`);
  assert.ok(out[2].raw > 0, `raw ${out[2].raw}`);
});

test('an insert, a delete or a zone-changing update alone moves nothing [wr261204-z1b.3]', () => {
  const row = charRow({ written: STAMP_BASE, moveStarted: STAMP_BASE - 30 });
  const cases = [
    { recv_ms: 1000, kind: 'insert', from_zone: null, row },
    { recv_ms: 1000, kind: 'delete', from_zone: null, row },
    { recv_ms: 1000, kind: 'update', from_zone: 2, row },
  ];
  for (const change of cases) {
    const [r] = replayDelta({
      ServerClock,
      changes: [change],
      drawnZoneId: 1,
      reads: [{ t: 5000, frameMs: 16.67 }],
    });
    assert.equal(r.raw, null, change.kind);
    assert.equal(r.delta, null, change.kind);
  }
});

test('the same update with from_zone equal to its zone moves the estimate [wr261204-z1b.3]', () => {
  const row = charRow({ written: STAMP_BASE, moveStarted: STAMP_BASE - 30 });
  const [r] = replayDelta({
    ServerClock,
    changes: [{ recv_ms: 1000, kind: 'update', from_zone: 1, row }],
    drawnZoneId: 1,
    reads: [{ t: 5000, frameMs: 16.67 }],
  });
  assert.equal(r.raw, 0);
  assert.equal(r.delta, 16.67);
  assert.equal(r.offset, STAMP_BASE - 1000);
});

test('the replay offers each read a fresh clock the changes up to its time [wr261204-z1b.3]', () => {
  const built = [];
  class RecordingClock extends ServerClock {
    constructor(...args) {
      super(...args);
      this.offers = [];
      built.push(this);
    }
    offerRow(offer, row, arrivalMs, drawnZoneId) {
      this.offers.push({ offer, row, arrivalMs, drawnZoneId });
      super.offerRow(offer, row, arrivalMs, drawnZoneId);
    }
  }
  const row = (k) => charRow({ written: STAMP_BASE + k, moveStarted: STAMP_BASE + k - 7 });
  const changes = [
    { recv_ms: 100, kind: 'insert', from_zone: null, row: row(1) },
    { recv_ms: 200, kind: 'delete', from_zone: null, row: row(2) },
    { recv_ms: 300, kind: 'update', from_zone: 1, row: row(3) },
    { recv_ms: 400, kind: 'update', from_zone: 1, row: row(4) },
  ];
  const reads = [
    { t: 99, frameMs: 16.67 },
    { t: 300, frameMs: 16.67 },
    { t: 1000, frameMs: 16.67 },
  ];
  replayDelta({ ServerClock: RecordingClock, changes, drawnZoneId: 3, reads });
  assert.equal(built.length, 3);
  const expectOffer = (k, offer, arrivalMs) => ({
    offer,
    row: {
      zoneId: 1,
      writtenAtMs: BigInt(STAMP_BASE + k),
      moveStartedAtMs: BigInt(STAMP_BASE + k - 7),
    },
    arrivalMs,
    drawnZoneId: 3,
  });
  const strip = (o) => ({
    offer: o.offer,
    row: {
      zoneId: o.row.zoneId,
      writtenAtMs: o.row.writtenAtMs,
      moveStartedAtMs: o.row.moveStartedAtMs,
    },
    arrivalMs: o.arrivalMs,
    drawnZoneId: o.drawnZoneId,
  });
  assert.deepEqual(built[0].offers.map(strip), []);
  assert.deepEqual(built[1].offers.map(strip), [
    expectOffer(1, { kind: 'insert' }, 100),
    expectOffer(3, { kind: 'update', fromZoneId: 1 }, 300),
  ]);
  assert.deepEqual(built[2].offers.map(strip), [
    expectOffer(1, { kind: 'insert' }, 100),
    expectOffer(3, { kind: 'update', fromZoneId: 1 }, 300),
    expectOffer(4, { kind: 'update', fromZoneId: 1 }, 400),
  ]);
});

test('each replayed read equals a hand-driven clock at that read [wr261204-z1b.3]', () => {
  const changes = [
    {
      recv_ms: 1000,
      kind: 'insert',
      from_zone: null,
      row: charRow({ written: 4_000_900, moveStarted: 4_000_800 }),
    },
    ...steadyUpdates(8, 5, 120),
  ];
  const reads = [1000, 1100, 1450, 2050, 2100, 2600].map((t, i) => ({ t, frameMs: 10 + i }));
  const out = replayDelta({ ServerClock, changes, drawnZoneId: 1, reads });
  const want = reads.map(({ t, frameMs }) => {
    const clock = new ServerClock();
    for (const c of changes) {
      if (c.recv_ms > t || c.kind === 'delete') continue;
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
        1,
      );
    }
    return {
      t,
      raw: clock.deltaMs(0) ?? null,
      delta: clock.deltaMs(frameMs) ?? null,
      offset: clock.offsetMs(),
    };
  });
  assert.deepEqual(out, want);
  assert.ok(want.some((r) => r.raw > 0));
});

// The replay check.

test('checkReplay compares only reads where both sides are numbers [wr261204-z1b.3]', () => {
  const got = checkReplay(
    [{ delta: 20 }, { delta: null }, { delta: 30 }, { delta: 50 }],
    [25, 40, null, 47],
    16.67,
  );
  assert.deepEqual(got, { maxErrMs: 5, ok: true });
});

test('checkReplay passes an error of exactly one frame interval [wr261204-z1b.3]', () => {
  assert.deepEqual(checkReplay([{ delta: 40 }], [20], 20), { maxErrMs: 20, ok: true });
  assert.deepEqual(checkReplay([{ delta: 16.67 }], [0], 16.67), { maxErrMs: 16.67, ok: true });
});

test('checkReplay fails an error 0.01 ms over one frame interval [wr261204-z1b.3]', () => {
  const over = checkReplay([{ delta: 36.68 }], [20], 16.67);
  assert.equal(over.ok, false);
  assert.ok(Math.abs(over.maxErrMs - 16.68) < 1e-9, `maxErrMs ${over.maxErrMs}`);
});

test('checkReplay counts a replay below the recording as an error too [wr261204-z1b.3]', () => {
  const got = checkReplay([{ delta: 20 }, { delta: 20 }], [21, 50], 16.67);
  assert.equal(got.maxErrMs, 30);
  assert.equal(got.ok, false);
});

test('checkReplay with nothing to compare is not ok [wr261204-z1b.3]', () => {
  assert.deepEqual(checkReplay([], [], 16.67), { maxErrMs: null, ok: false });
  assert.deepEqual(checkReplay([{ delta: null }, { delta: 20 }], [20, null], 16.67), {
    maxErrMs: null,
    ok: false,
  });
});

// Stand attribution.

const stepAt = (tile, recv, moveStarted, offset) => ({
  recv_ms: recv,
  tile,
  move_started_at_ms: moveStarted,
  offset_ms: offset,
});

test('a stand whose step arrived before its slot began is dating [wr261204-z1b.3]', () => {
  // 1000 + 4000 = 5000 < 5001
  const got = attributeStands({
    stands: [{ endT: 1200, nextTile: [3, 4] }],
    steps: [stepAt([3, 4], 1000, 5001, 4000)],
  });
  assert.deepEqual(got, { dating: 1, late: 0, unattributed: 0, each: ['dating'] });
});

test('a stand whose step arrived as its slot began is late [wr261204-z1b.3]', () => {
  // 1000 + 4000 = 5000, not before 5000
  const got = attributeStands({
    stands: [{ endT: 1200, nextTile: [3, 4] }],
    steps: [stepAt([3, 4], 1000, 5000, 4000)],
  });
  assert.deepEqual(got, { dating: 0, late: 1, unattributed: 0, each: ['late'] });
});

test('a stand with no step on its next tile is unattributed [wr261204-z1b.3]', () => {
  const got = attributeStands({
    stands: [{ endT: 1200, nextTile: [3, 4] }],
    steps: [stepAt([4, 3], 1000, 9000, 0), stepAt([3, 5], 1000, 9000, 0)],
  });
  assert.deepEqual(got, { dating: 0, late: 0, unattributed: 1, each: ['unattributed'] });
});

test('a stand takes the first step on its next tile [wr261204-z1b.3]', () => {
  const steps = [
    stepAt([1, 1], 900, 9000, 0),
    stepAt([2, 1], 1000, 9000, 0),
    stepAt([2, 1], 1100, 0, 0),
  ];
  const dating = attributeStands({ stands: [{ endT: 1200, nextTile: [2, 1] }], steps });
  assert.deepEqual(dating.each, ['dating']);
  const swapped = attributeStands({
    stands: [{ endT: 1200, nextTile: [2, 1] }],
    steps: [steps[0], steps[2], steps[1]],
  });
  assert.deepEqual(swapped.each, ['late']);
});

test('stands are labelled in order and counted [wr261204-z1b.3]', () => {
  const steps = [
    stepAt([1, 0], 100, 500, 300), // 400 < 500: dating
    stepAt([2, 0], 300, 600, 300), // 600 = 600: late
    stepAt([3, 0], 500, 700, 300), // 800 > 700: late
  ];
  const stands = [
    { endT: 150, nextTile: [1, 0] },
    { endT: 350, nextTile: [2, 0] },
    { endT: 450, nextTile: [9, 9] },
    { endT: 550, nextTile: [3, 0] },
    { endT: 650, nextTile: [1, 0] },
  ];
  assert.deepEqual(attributeStands({ stands, steps }), {
    dating: 2,
    late: 2,
    unattributed: 1,
    each: ['dating', 'late', 'unattributed', 'late', 'dating'],
  });
});

test('no stands give zero counts [wr261204-z1b.3]', () => {
  assert.deepEqual(attributeStands({ stands: [], steps: [stepAt([1, 1], 0, 0, 0)] }), {
    dating: 0,
    late: 0,
    unattributed: 0,
    each: [],
  });
});

// B's steps from its own updates.

/** The walker's own update at recv_ms, on tile (x, y), its slot starting at moveStarted. */
const ownUpdate = (recv, x, y, moveStarted) => ({
  recv_ms: recv,
  row: { tile_x: x, tile_y: y, move_started_at_ms: moveStarted },
});
/** A walk east along row 3 from (0, 3) to (4, 3). */
const eastPath = [0, 1, 2, 3, 4].map((x) => ({ x, y: 3 }));
/** An offsetAt that records the times it is asked for and answers 10 t + 7. */
function offsetRecorder() {
  const calls = [];
  const offsetAt = (t) => {
    calls.push(t);
    return t * 10 + 7;
  };
  return { calls, offsetAt };
}

test('stepsFromUpdates gives one step per update that reaches the next tile [wr261204-z1b.3]', () => {
  const { calls, offsetAt } = offsetRecorder();
  const updates = [
    ownUpdate(100, 1, 3, 5000),
    ownUpdate(320, 2, 3, 5200),
    ownUpdate(510, 3, 3, 5400),
  ];
  const got = wslog.stepsFromUpdates({ updates, path: eastPath, stepMs: 200, offsetAt });
  assert.deepEqual(got, [
    stepAt([1, 3], 100, 5000, 1007),
    stepAt([2, 3], 320, 5200, 3207),
    stepAt([3, 3], 510, 5400, 5107),
  ]);
  assert.deepEqual(calls, [100, 320, 510]);
});

test('stepsFromUpdates gives two steps for an update two tiles ahead, the first one step earlier [wr261204-z1b.3]', () => {
  const { calls, offsetAt } = offsetRecorder();
  const updates = [ownUpdate(100, 1, 3, 5000), ownUpdate(600, 3, 3, 5500)];
  const got = wslog.stepsFromUpdates({ updates, path: eastPath, stepMs: 250, offsetAt });
  assert.deepEqual(got, [
    stepAt([1, 3], 100, 5000, 1007),
    stepAt([2, 3], 600, 5250, 6007),
    stepAt([3, 3], 600, 5500, 6007),
  ]);
  assert.deepEqual(calls, [100, 600]);
});

test('stepsFromUpdates gives three back-to-back steps for a first update three tiles out [wr261204-z1b.3]', () => {
  const { calls, offsetAt } = offsetRecorder();
  const got = wslog.stepsFromUpdates({
    updates: [ownUpdate(50, 3, 3, 9000)],
    path: eastPath,
    stepMs: 200,
    offsetAt,
  });
  assert.deepEqual(got, [
    stepAt([1, 3], 50, 8600, 507),
    stepAt([2, 3], 50, 8800, 507),
    stepAt([3, 3], 50, 9000, 507),
  ]);
  assert.deepEqual(calls, [50]);
});

test('stepsFromUpdates gives nothing for an update repeating the current tile [wr261204-z1b.3]', () => {
  const { calls, offsetAt } = offsetRecorder();
  const updates = [
    ownUpdate(100, 1, 3, 5000),
    ownUpdate(300, 1, 3, 5000),
    ownUpdate(500, 2, 3, 5200),
  ];
  const got = wslog.stepsFromUpdates({ updates, path: eastPath, stepMs: 200, offsetAt });
  assert.deepEqual(got, [stepAt([1, 3], 100, 5000, 1007), stepAt([2, 3], 500, 5200, 5007)]);
  assert.deepEqual(calls, [100, 500]);
});

test('stepsFromUpdates gives nothing for an update back on an earlier tile and goes on from the furthest [wr261204-z1b.3]', () => {
  const { calls, offsetAt } = offsetRecorder();
  const updates = [
    ownUpdate(100, 2, 3, 5200),
    ownUpdate(300, 1, 3, 5400),
    ownUpdate(500, 3, 3, 5600),
  ];
  const got = wslog.stepsFromUpdates({ updates, path: eastPath, stepMs: 200, offsetAt });
  assert.deepEqual(got, [
    stepAt([1, 3], 100, 5000, 1007),
    stepAt([2, 3], 100, 5200, 1007),
    stepAt([3, 3], 500, 5600, 5007),
  ]);
  assert.deepEqual(calls, [100, 500]);
});

test('stepsFromUpdates gives nothing for an update off the path or on the start tile [wr261204-z1b.3]', () => {
  const { calls, offsetAt } = offsetRecorder();
  const updates = [
    ownUpdate(100, 9, 9, 4000),
    ownUpdate(120, 3, 1, 4100),
    ownUpdate(150, 0, 3, 4200),
    ownUpdate(200, 1, 3, 5000),
  ];
  const got = wslog.stepsFromUpdates({ updates, path: eastPath, stepMs: 200, offsetAt });
  assert.deepEqual(got, [stepAt([1, 3], 200, 5000, 2007)]);
  assert.deepEqual(calls, [200]);
});

test('stepsFromUpdates of no updates is empty and asks for no offset [wr261204-z1b.3]', () => {
  const { calls, offsetAt } = offsetRecorder();
  assert.deepEqual(
    wslog.stepsFromUpdates({ updates: [], path: eastPath, stepMs: 200, offsetAt }),
    [],
  );
  assert.deepEqual(calls, []);
});

test('stepsFromUpdates matches a tile a reversing path revisits at its first index [wr261204-z1b.3]', () => {
  const { calls, offsetAt } = offsetRecorder();
  const outAndBack = [
    { x: 0, y: 3 },
    { x: 1, y: 3 },
    { x: 2, y: 3 },
    { x: 1, y: 3 },
    { x: 0, y: 3 },
  ];
  const updates = [
    ownUpdate(100, 1, 3, 5000),
    ownUpdate(300, 2, 3, 5200),
    ownUpdate(500, 1, 3, 5400),
  ];
  const got = wslog.stepsFromUpdates({ updates, path: outAndBack, stepMs: 200, offsetAt });
  assert.deepEqual(got, [stepAt([1, 3], 100, 5000, 1007), stepAt([2, 3], 300, 5200, 3007)]);
  assert.deepEqual(calls, [100, 300]);
});

// Aligning the replay to the frames the page drew.

/** A replayed read carrying its delta and a marker field. */
const replayRead = (delta, t) => ({ delta, t, frameMs: 16 });
/** The aligned list holds exactly the given objects, in order. */
function assertSameElements(got, want) {
  assert.equal(got.length, want.length);
  want.forEach((w, i) => {
    assert.equal(got[i], w, `element ${i}`);
  });
}

test('alignReplay keeps reads[0] at frame 0 [wr261204-z1b.3]', () => {
  const a = replayRead(90, 0);
  const b = replayRead(10, 16);
  assertSameElements(wslog.alignReplay([a], [0]), [a]);
  assertSameElements(wslog.alignReplay([a, b], [10, 10]), [a, b]);
});

test('alignReplay takes the read before when it is strictly nearer the recorded Delta [wr261204-z1b.3]', () => {
  const a = replayRead(10, 0);
  const b = replayRead(30, 16);
  assertSameElements(wslog.alignReplay([a, b], [10, 19]), [a, a]);
});

test('alignReplay keeps reads[i] when both reads are equally near [wr261204-z1b.3]', () => {
  const a = replayRead(10, 0);
  const b = replayRead(30, 16);
  assertSameElements(wslog.alignReplay([a, b], [10, 20]), [a, b]);
  assertSameElements(wslog.alignReplay([a, b], [10, 21]), [a, b]);
});

test('alignReplay takes the read before over a null read [wr261204-z1b.3]', () => {
  const a = replayRead(10, 0);
  const b = replayRead(null, 16);
  assertSameElements(wslog.alignReplay([a, b], [10, 500]), [a, a]);
});

test('alignReplay never prefers a null read before over a number [wr261204-z1b.3]', () => {
  const a = replayRead(null, 0);
  const b = replayRead(1000, 16);
  assertSameElements(wslog.alignReplay([a, b], [0, 0]), [a, b]);
});

test('alignReplay keeps reads[i] when neither read is a number [wr261204-z1b.3]', () => {
  const a = replayRead(null, 0);
  const b = replayRead(null, 16);
  assertSameElements(wslog.alignReplay([a, b], [0, 0]), [a, b]);
  const text = replayRead('10', 0);
  const far = replayRead(500, 16);
  assertSameElements(wslog.alignReplay([text, far], [0, 10]), [text, far]);
});

test('alignReplay keeps reads[i] when the recorded Delta is not a number [wr261204-z1b.3]', () => {
  const a = replayRead(5, 0);
  const b = replayRead(500, 16);
  assertSameElements(wslog.alignReplay([a, b], [5, null]), [a, b]);
});

test('alignReplay compares each frame with the original read before, not the aligned one [wr261204-z1b.3]', () => {
  const a = replayRead(0, 0);
  const b = replayRead(10, 16);
  const c = replayRead(20, 32);
  assertSameElements(wslog.alignReplay([a, b, c], [0, 1, 13]), [a, a, b]);
});

test('alignReplay of no reads is empty [wr261204-z1b.3]', () => {
  assert.deepEqual(wslog.alignReplay([], []), []);
});

// Decoding A's messages: frames and rows written here by the spacetimedb SDK's own serializer.

/** A value's BSATN bytes, as the SDK writes them for the given type. */
function bsatn(type, value) {
  const w = new BinaryWriter(64);
  type.serialize(w, value);
  return w.getBuffer().slice();
}

// The SDK's websocket message types (spacetimedb 2.16.1 client_api), variants in its order.
const QuerySetId = t.object('QuerySetId', { id: t.u32() });
const RowSizeHint = t.enum('RowSizeHint', { FixedSize: t.u16(), RowOffsets: t.array(t.u64()) });
const BsatnRowList = t.object('BsatnRowList', { sizeHint: RowSizeHint, rowsData: t.byteArray() });
const SingleTableRows = t.object('SingleTableRows', { table: t.string(), rows: BsatnRowList });
const QueryRows = t.object('QueryRows', { tables: t.array(SingleTableRows) });
const PersistentTableRows = t.object('PersistentTableRows', {
  inserts: BsatnRowList,
  deletes: BsatnRowList,
});
const EventTableRows = t.object('EventTableRows', { events: BsatnRowList });
const TableUpdateRows = t.enum('TableUpdateRows', {
  PersistentTable: PersistentTableRows,
  EventTable: EventTableRows,
});
const TableUpdate = t.object('TableUpdate', {
  tableName: t.string(),
  rows: t.array(TableUpdateRows),
});
const QuerySetUpdate = t.object('QuerySetUpdate', {
  querySetId: QuerySetId,
  tables: t.array(TableUpdate),
});
const TransactionUpdate = t.object('TransactionUpdate', { querySets: t.array(QuerySetUpdate) });
const ReducerOk = t.object('ReducerOk', {
  retValue: t.byteArray(),
  transactionUpdate: TransactionUpdate,
});
const ReducerOutcome = t.enum('ReducerOutcome', {
  Ok: ReducerOk,
  OkEmpty: t.unit(),
  Err: t.byteArray(),
  InternalError: t.string(),
});
const ServerMessage = t.enum('ServerMessage', {
  InitialConnection: t.object('InitialConnection', {
    identity: t.identity(),
    connectionId: t.connectionId(),
    token: t.string(),
  }),
  SubscribeApplied: t.object('SubscribeApplied', {
    requestId: t.u32(),
    querySetId: QuerySetId,
    rows: QueryRows,
  }),
  UnsubscribeApplied: t.object('UnsubscribeApplied', {
    requestId: t.u32(),
    querySetId: QuerySetId,
    rows: t.option(QueryRows),
  }),
  SubscriptionError: t.object('SubscriptionError', {
    requestId: t.option(t.u32()),
    querySetId: QuerySetId,
    error: t.string(),
  }),
  TransactionUpdate,
  OneOffQueryResult: t.object('OneOffQueryResult', {
    requestId: t.u32(),
    result: t.result(QueryRows, t.string()),
  }),
  ReducerResult: t.object('ReducerResult', {
    requestId: t.u32(),
    timestamp: t.timestamp(),
    result: ReducerOutcome,
  }),
});
const ClientMessage = t.enum('ClientMessage', {
  Subscribe: t.object('Subscribe', {
    requestId: t.u32(),
    querySetId: QuerySetId,
    queryStrings: t.array(t.string()),
  }),
  Unsubscribe: t.object('Unsubscribe', {
    requestId: t.u32(),
    querySetId: QuerySetId,
    flags: t.enum('UnsubscribeFlags', { Default: t.unit(), SendDroppedRows: t.unit() }),
  }),
  OneOffQuery: t.object('OneOffQuery', { requestId: t.u32(), queryString: t.string() }),
  CallReducer: t.object('CallReducer', {
    requestId: t.u32(),
    flags: t.u8(),
    reducer: t.string(),
    args: t.byteArray(),
  }),
  CallProcedure: t.object('CallProcedure', {
    requestId: t.u32(),
    flags: t.u8(),
    procedure: t.string(),
    args: t.byteArray(),
  }),
  SubscribeBatch: t.object('SubscribeBatch', {
    requestId: t.u32(),
    sets: t.array(
      t.object('SubscribeSet', { querySetId: QuerySetId, queryStrings: t.array(t.string()) }),
    ),
  }),
});
/** enqueue_move's arguments, in the module's parameter order. */
const EnqueueMoveArgs = t.object('EnqueueMoveArgs', { input: MoveInput, seq: t.u64() });

/** Rows of one size as a fixed-size row list. */
const fixedRows = (rows) => ({
  sizeHint: { tag: 'FixedSize', value: rows.length === 0 ? 0 : rows[0].length },
  rowsData: rows.length === 0 ? new Uint8Array(0) : Buffer.concat(rows),
});
const eventRows = (tableName, rows) => ({
  tableName,
  rows: [{ tag: 'EventTable', value: { events: fixedRows(rows) } }],
});
const persistentRows = (tableName, inserts, deletes) => ({
  tableName,
  rows: [
    {
      tag: 'PersistentTable',
      value: { inserts: fixedRows(inserts), deletes: fixedRows(deletes) },
    },
  ],
});
const txMessage = (tables) => ({
  tag: 'TransactionUpdate',
  value: { querySets: [{ querySetId: { id: 1 }, tables }] },
});
const reducerResultMessage = (requestId, micros, result) => ({
  tag: 'ReducerResult',
  value: { requestId, timestamp: new Timestamp(micros), result },
});
/** An uncompressed server frame of the given messages back to back. */
const sdkFrame = (...messages) =>
  Buffer.concat([Buffer.from([0]), ...messages.map((m) => bsatn(ServerMessage, m))]);
/** A four-byte row of some other table. */
const otherRow = (k) => Uint8Array.from([k, 0, 0, 0]);

/** A move_event value as the SDK's generated row type takes it. */
const moveEventValue = (over = {}) => ({
  entityId: 7n,
  zoneId: 1,
  seq: 41n,
  kind: { tag: 'Move' },
  dir: { tag: 'East' },
  fromX: 4,
  fromY: 3,
  fromSlotMs: 1765000000000n,
  prevDir: { tag: 'North' },
  acceptedAtMs: 1765000000050n,
  ...over,
});
const moveRow = (over) => bsatn(MoveEvent, moveEventValue(over));
/** The row moveEventValue(over) gives, in decodeMoveEvent's shape. */
function decodedMove(over) {
  const v = moveEventValue(over);
  return {
    entity_id: v.entityId.toString(),
    zone_id: v.zoneId,
    seq: v.seq.toString(),
    kind: v.kind.tag,
    dir: v.dir.tag,
    from_x: v.fromX,
    from_y: v.fromY,
    from_slot_ms: Number(v.fromSlotMs),
    prev_dir: v.prevDir.tag,
    accepted_at_ms: Number(v.acceptedAtMs),
  };
}
// Byte offsets in a move_event row: entity_id u64, zone_id u32, seq u64, then the kind and dir
// tags, from_x i32, from_y i32, from_slot_ms i64, the prev_dir tag, accepted_at_ms i64.
const KIND_AT = 20;
const DIR_AT = 21;
const PREV_DIR_AT = 38;
const MOVE_KINDS = [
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
const DIRECTION_NAMES = ['North', 'South', 'East', 'West'];

test('decodeMoveEvent reads every field of a move_event row the SDK wrote [wr261204-z1c.1]', () => {
  const row = moveRow({
    entityId: 9007199254740993n,
    zoneId: 4000000000,
    seq: 4294967301n,
    kind: { tag: 'StopEncounter' },
    dir: { tag: 'West' },
    fromX: -12,
    fromY: -2147483648,
    fromSlotMs: 1765000000123n,
    prevDir: { tag: 'South' },
    acceptedAtMs: 1765000000150n,
  });
  assert.deepEqual(wslog.decodeMoveEvent(row), {
    entity_id: '9007199254740993',
    zone_id: 4000000000,
    seq: '4294967301',
    kind: 'StopEncounter',
    dir: 'West',
    from_x: -12,
    from_y: -2147483648,
    from_slot_ms: 1765000000123,
    prev_dir: 'South',
    accepted_at_ms: 1765000000150,
  });
});

test('decodeMoveEvent names the nine kinds in MoveEventKind order [wr261204-z1c.1] [wr261204-y14]', () => {
  for (const [i, name] of MOVE_KINDS.entries()) {
    const row = moveRow({ kind: { tag: name } });
    assert.equal(row[KIND_AT], i, `the SDK's tag for ${name}`);
    assert.deepEqual(wslog.decodeMoveEvent(row), decodedMove({ kind: { tag: name } }), name);
  }
});

test('decodeMoveEvent names the four directions in Direction order for dir and prev_dir [wr261204-z1c.1]', () => {
  for (const [i, name] of DIRECTION_NAMES.entries()) {
    const prev = DIRECTION_NAMES[(i + 1) % 4];
    const over = { dir: { tag: name }, prevDir: { tag: prev } };
    const row = moveRow(over);
    assert.equal(row[DIR_AT], i, `the SDK's tag for ${name}`);
    const got = wslog.decodeMoveEvent(row);
    assert.equal(got.dir, name);
    assert.equal(got.prev_dir, prev);
    assert.deepEqual(got, decodedMove(over));
  }
});

test('decodeMoveEvent reads a kind tag of 8 and throws on a kind tag of 9 naming the tag [wr261204-z1c.1] [wr261204-y14]', () => {
  const row = moveRow({ kind: { tag: 'Leave' } });
  assert.equal(row[KIND_AT], 8);
  assert.equal(wslog.decodeMoveEvent(row).kind, 'Leave');
  const bad = Uint8Array.from(row);
  bad[KIND_AT] = 9;
  assert.throws(() => wslog.decodeMoveEvent(bad), { message: 'a move event kind tag of 9' });
});

test('decodeMoveEvent reads every column of a Leave row like any kind [wr261204-y14]', () => {
  const over = {
    entityId: 9007199254740993n,
    zoneId: 4000000000,
    seq: 4294967301n,
    kind: { tag: 'Leave' },
    dir: { tag: 'South' },
    fromX: -7,
    fromY: 2147483647,
    fromSlotMs: 1765000000777n,
    prevDir: { tag: 'East' },
    acceptedAtMs: 1765000000801n,
  };
  assert.deepEqual(wslog.decodeMoveEvent(moveRow(over)), {
    entity_id: '9007199254740993',
    zone_id: 4000000000,
    seq: '4294967301',
    kind: 'Leave',
    dir: 'South',
    from_x: -7,
    from_y: 2147483647,
    from_slot_ms: 1765000000777,
    prev_dir: 'East',
    accepted_at_ms: 1765000000801,
  });
});

test('moveEvents gives a Leave of another entity between a Move and a StopReleased in order [wr261204-y14]', () => {
  const move = { seq: 41n, kind: { tag: 'Move' } };
  const leave = { entityId: 8n, seq: 3n, kind: { tag: 'Leave' }, fromX: 9, fromY: 1 };
  const stop = { seq: 42n, kind: { tag: 'StopReleased' }, fromX: 5 };
  const msgs = decodeServerFrame(
    sdkFrame(txMessage([eventRows('move_event', [moveRow(move), moveRow(leave), moveRow(stop)])])),
  );
  assert.deepEqual(wslog.moveEvents(msgs, 640), [
    { ...decodedMove(move), recv_ms: 640 },
    { ...decodedMove(leave), recv_ms: 640 },
    { ...decodedMove(stop), recv_ms: 640 },
  ]);
});

test('decodeMoveEvent reads a direction tag of 3 and throws on 4 in dir or prev_dir [wr261204-z1c.1]', () => {
  const row = moveRow({ dir: { tag: 'West' }, prevDir: { tag: 'West' } });
  assert.equal(row[DIR_AT], 3);
  assert.equal(row[PREV_DIR_AT], 3);
  const got = wslog.decodeMoveEvent(row);
  assert.equal(got.dir, 'West');
  assert.equal(got.prev_dir, 'West');
  for (const at of [DIR_AT, PREV_DIR_AT]) {
    const bad = Uint8Array.from(row);
    bad[at] = 4;
    assert.throws(() => wslog.decodeMoveEvent(bad), `a tag of 4 at byte ${at}`);
  }
});

test('decodeMoveEvent throws on a byte left over after the row [wr261204-z1c.1]', () => {
  const row = moveRow();
  assert.deepEqual(wslog.decodeMoveEvent(row), decodedMove());
  assert.throws(() => wslog.decodeMoveEvent(Buffer.concat([row, Buffer.from([0])])));
});

test('moveEvents gives the move_event rows of a transaction in row order with the receive time [wr261204-z1c.1]', () => {
  const a = { seq: 41n, fromX: 4 };
  const b = { seq: 42n, fromX: 5, kind: { tag: 'Turn' } };
  const msgs = decodeServerFrame(
    sdkFrame(
      txMessage([
        persistentRows('player', [otherRow(1), otherRow(2)], []),
        eventRows('move_event', [moveRow(a), moveRow(b)]),
      ]),
    ),
  );
  assert.deepEqual(wslog.moveEvents(msgs, 1234), [
    { ...decodedMove(a), recv_ms: 1234 },
    { ...decodedMove(b), recv_ms: 1234 },
  ]);
});

test('moveEvents gives the rows of several messages in message order [wr261204-z1c.1]', () => {
  const [a, b, c] = [41n, 42n, 43n].map((seq) => ({ seq }));
  const msgs = decodeServerFrame(
    sdkFrame(
      txMessage([eventRows('move_event', [moveRow(a)])]),
      txMessage([eventRows('move_event', [moveRow(b), moveRow(c)])]),
    ),
  );
  assert.deepEqual(
    wslog.moveEvents(msgs, 500).map((e) => e.seq),
    ['41', '42', '43'],
  );
});

test('moveEvents reads the move_event rows of an initial subscription [wr261204-z1c.1]', () => {
  const a = { entityId: 8n, zoneId: 2 };
  const msgs = decodeServerFrame(
    sdkFrame({
      tag: 'SubscribeApplied',
      value: {
        requestId: 1,
        querySetId: { id: 1 },
        rows: { tables: [{ table: 'move_event', rows: fixedRows([moveRow(a)]) }] },
      },
    }),
  );
  assert.deepEqual(wslog.moveEvents(msgs, 90), [{ ...decodedMove(a), recv_ms: 90 }]);
});

test('moveEvents reads the move_event rows a ReducerResult Ok carries [wr261204-z1c.1]', () => {
  const a = { seq: 77n };
  const msgs = decodeServerFrame(
    sdkFrame(
      reducerResultMessage(5, 1765000000123000n, {
        tag: 'Ok',
        value: {
          retValue: new Uint8Array(0),
          transactionUpdate: {
            querySets: [{ querySetId: { id: 1 }, tables: [eventRows('move_event', [moveRow(a)])] }],
          },
        },
      }),
    ),
  );
  assert.deepEqual(wslog.moveEvents(msgs, 300), [{ ...decodedMove(a), recv_ms: 300 }]);
});

test('moveEvents leaves out deleted move_event rows and rows of other tables [wr261204-z1c.1]', () => {
  const kept = { seq: 41n };
  const deleted = { seq: 42n };
  const elsewhere = { seq: 43n };
  const msgs = decodeServerFrame(
    sdkFrame(
      txMessage([
        persistentRows('move_event', [moveRow(kept)], [moveRow(deleted)]),
        eventRows('character', [moveRow(elsewhere)]),
      ]),
    ),
  );
  assert.deepEqual(wslog.moveEvents(msgs, 10), [{ ...decodedMove(kept), recv_ms: 10 }]);
});

test('moveEvents of messages without move_event rows is empty [wr261204-z1c.1]', () => {
  const msgs = decodeServerFrame(
    sdkFrame(
      txMessage([persistentRows('player', [otherRow(1)], [otherRow(2)])]),
      reducerResultMessage(1, 1765000000000000n, { tag: 'OkEmpty' }),
    ),
  );
  assert.deepEqual(wslog.moveEvents(msgs, 10), []);
  assert.deepEqual(wslog.moveEvents([], 10), []);
});

/** An Err payload: the error string as BSATN, as the SDK reads it back. */
const errPayload = (text) => bsatn(t.string(), text);
const okResult = {
  tag: 'Ok',
  value: { retValue: new Uint8Array(0), transactionUpdate: { querySets: [] } },
};

test('reducerResults gives one entry per ReducerResult in message order [wr261204-z1c.1]', () => {
  const msgs = decodeServerFrame(
    sdkFrame(
      reducerResultMessage(70000, 1765000000123000n, okResult),
      txMessage([eventRows('move_event', [moveRow()])]),
      reducerResultMessage(2, 1765000000124000n, { tag: 'OkEmpty' }),
      reducerResultMessage(3, 1765000000125000n, { tag: 'Err', value: errPayload('blocked') }),
      reducerResultMessage(4, 1765000000126000n, { tag: 'InternalError', value: 'panic' }),
    ),
  );
  const got = wslog.reducerResults(msgs);
  assert.deepEqual(
    got.map((r) => r.request_id),
    [70000, 2, 3, 4],
  );
});

test('reducerResults gives the result time in ms, its microseconds divided by 1000 [wr261204-z1c.1]', () => {
  const msgs = decodeServerFrame(
    sdkFrame(
      reducerResultMessage(1, 1765000000123000n, { tag: 'OkEmpty' }),
      reducerResultMessage(2, 1765000004321000n, { tag: 'OkEmpty' }),
    ),
  );
  assert.deepEqual(
    wslog.reducerResults(msgs).map((r) => r.timestamp_ms),
    [1765000000123, 1765000004321],
  );
});

test('reducerResults names Ok and OkEmpty ok, Err err and InternalError internal [wr261204-z1c.1]', () => {
  const msgs = decodeServerFrame(
    sdkFrame(
      reducerResultMessage(1, 1765000000000000n, okResult),
      reducerResultMessage(2, 1765000000000000n, { tag: 'OkEmpty' }),
      reducerResultMessage(3, 1765000000000000n, { tag: 'Err', value: errPayload('blocked') }),
      reducerResultMessage(4, 1765000000000000n, { tag: 'InternalError', value: 'panic' }),
    ),
  );
  assert.deepEqual(
    wslog.reducerResults(msgs).map((r) => r.outcome),
    ['ok', 'ok', 'err', 'internal'],
  );
});

test('reducerResults gives the Err string as the error and null for an ok [wr261204-z1c.1]', () => {
  const msgs = decodeServerFrame(
    sdkFrame(
      reducerResultMessage(1, 1765000000123000n, okResult),
      reducerResultMessage(2, 1765000000124000n, { tag: 'OkEmpty' }),
      reducerResultMessage(3, 1765000000125000n, {
        tag: 'Err',
        value: errPayload('stale seq'),
      }),
    ),
  );
  assert.deepEqual(wslog.reducerResults(msgs), [
    { request_id: 1, timestamp_ms: 1765000000123, outcome: 'ok', error: null },
    { request_id: 2, timestamp_ms: 1765000000124, outcome: 'ok', error: null },
    { request_id: 3, timestamp_ms: 1765000000125, outcome: 'err', error: 'stale seq' },
  ]);
});

test('reducerResults of messages without a ReducerResult is empty [wr261204-z1c.1]', () => {
  const msgs = decodeServerFrame(sdkFrame(txMessage([eventRows('move_event', [moveRow()])])));
  assert.deepEqual(wslog.reducerResults(msgs), []);
  assert.deepEqual(wslog.reducerResults([]), []);
});

/** A client frame of one message, as the SDK writes it: no compression byte. */
const clientFrame = (message) => bsatn(ClientMessage, message);
const callReducer = (requestId, flags, reducer, args) =>
  clientFrame({ tag: 'CallReducer', value: { requestId, flags, reducer, args } });
const enqueueArgs = (input, seq) => bsatn(EnqueueMoveArgs, { input, seq });

test('decodeClientFrame reads a CallReducer the SDK wrote [wr261204-z1c.3]', () => {
  const args = enqueueArgs({ tag: 'Step', value: { tag: 'East' } }, 12n);
  const got = wslog.decodeClientFrame(callReducer(70000, 0, 'enqueue_move', args));
  assert.equal(got.kind, 'CallReducer');
  assert.equal(got.request_id, 70000);
  assert.equal(got.flags, 0);
  assert.equal(got.reducer, 'enqueue_move');
  assert.ok(got.args instanceof Uint8Array);
  assert.deepEqual(Array.from(got.args), Array.from(args));
  assert.deepEqual(Object.keys(got).sort(), ['args', 'flags', 'kind', 'reducer', 'request_id']);
});

test('decodeClientFrame reads the flags byte and an empty args list [wr261204-z1c.3]', () => {
  const got = wslog.decodeClientFrame(callReducer(3, 1, 'release_move', new Uint8Array(0)));
  assert.equal(got.kind, 'CallReducer');
  assert.equal(got.request_id, 3);
  assert.equal(got.flags, 1);
  assert.equal(got.reducer, 'release_move');
  assert.deepEqual(Array.from(got.args), []);
});

test('decodeClientFrame names the other client messages by kind alone [wr261204-z1c.3]', () => {
  const others = [
    {
      tag: 'Subscribe',
      value: {
        requestId: 1,
        querySetId: { id: 1 },
        queryStrings: ['SELECT * FROM character'],
      },
    },
    {
      tag: 'Unsubscribe',
      value: { requestId: 2, querySetId: { id: 1 }, flags: { tag: 'Default' } },
    },
    { tag: 'OneOffQuery', value: { requestId: 3, queryString: 'SELECT * FROM player' } },
    {
      tag: 'CallProcedure',
      value: { requestId: 4, flags: 0, procedure: 'ping', args: new Uint8Array(0) },
    },
    {
      tag: 'SubscribeBatch',
      value: {
        requestId: 5,
        sets: [{ querySetId: { id: 2 }, queryStrings: ['SELECT * FROM move_event'] }],
      },
    },
  ];
  for (const m of others) {
    assert.deepEqual(wslog.decodeClientFrame(clientFrame(m)), { kind: m.tag }, m.tag);
  }
});

test('moveCall reads an enqueue_move Step in each direction and its seq [wr261204-z1c.3]', () => {
  for (const dir of DIRECTION_NAMES) {
    const args = enqueueArgs({ tag: 'Step', value: { tag: dir } }, 9007199254740993n);
    assert.deepEqual(
      wslog.moveCall({ reducer: 'enqueue_move', args }),
      { input: { tag: 'Step', dir }, seq: '9007199254740993' },
      dir,
    );
  }
});

test('moveCall reads an enqueue_move Face press [wr261204-z1c.3]', () => {
  const args = enqueueArgs({ tag: 'Face', value: { tag: 'West' } }, 5n);
  assert.deepEqual(wslog.moveCall({ reducer: 'enqueue_move', args }), {
    input: { tag: 'Face', dir: 'West' },
    seq: '5',
  });
});

test('moveCall reads an enqueue_move Jump with a null dir [wr261204-z1c.3]', () => {
  const args = enqueueArgs({ tag: 'Jump' }, 6n);
  assert.deepEqual(wslog.moveCall({ reducer: 'enqueue_move', args }), {
    input: { tag: 'Jump', dir: null },
    seq: '6',
  });
});

test('moveCall of release_move is an empty object [wr261204-z1c.3]', () => {
  assert.deepEqual(wslog.moveCall({ reducer: 'release_move', args: new Uint8Array(0) }), {});
});

test('moveCall of any other reducer is null [wr261204-z1c.3]', () => {
  const args = enqueueArgs({ tag: 'Step', value: { tag: 'North' } }, 1n);
  for (const reducer of ['talk', 'set_move', 'join_game']) {
    assert.equal(wslog.moveCall({ reducer, args }), null, reducer);
  }
});

/** A CallReducer as decodeClientFrame gives it. */
const decodedCall = (request_id, reducer) => ({
  kind: 'CallReducer',
  request_id,
  flags: 0,
  reducer,
  args: new Uint8Array(0),
});
/** A reducer result as reducerResults gives it. */
const decodedResult = (request_id, outcome, error) => ({
  request_id,
  timestamp_ms: 1765000000000 + request_id,
  outcome,
  error,
});

test('refusalCounts counts err results of enqueue_move and release_move calls by error [wr261204-z1c.3]', () => {
  const calls = [
    decodedCall(1, 'enqueue_move'),
    decodedCall(2, 'enqueue_move'),
    decodedCall(3, 'release_move'),
    decodedCall(4, 'talk'),
  ];
  const results = [
    decodedResult(1, 'err', 'blocked'),
    decodedResult(2, 'err', 'blocked'),
    decodedResult(3, 'err', 'stale seq'),
    decodedResult(4, 'err', 'blocked'),
  ];
  assert.deepEqual(wslog.refusalCounts({ calls, results }), { blocked: 2, 'stale seq': 1 });
});

test('refusalCounts leaves out ok and internal results [wr261204-z1c.3]', () => {
  const calls = [1, 2, 3].map((id) => decodedCall(id, 'enqueue_move'));
  const results = [
    decodedResult(1, 'ok', null),
    decodedResult(2, 'internal', 'blocked'),
    decodedResult(3, 'err', 'blocked'),
  ];
  assert.deepEqual(wslog.refusalCounts({ calls, results }), { blocked: 1 });
});

test('refusalCounts leaves out a result with no matching call [wr261204-z1c.3]', () => {
  const calls = [decodedCall(1, 'enqueue_move')];
  const results = [decodedResult(9, 'err', 'blocked'), decodedResult(1, 'err', 'stale seq')];
  assert.deepEqual(wslog.refusalCounts({ calls, results }), { 'stale seq': 1 });
});

test('refusalCounts counts only the reducers it is given [wr261204-z1c.3]', () => {
  const calls = [decodedCall(1, 'enqueue_move'), decodedCall(2, 'talk')];
  const results = [decodedResult(1, 'err', 'blocked'), decodedResult(2, 'err', 'too far')];
  assert.deepEqual(wslog.refusalCounts({ calls, results, reducers: ['talk'] }), {
    'too far': 1,
  });
});

/** A client frame of several messages back to back, as the SDK's v3 protocol writes them. */
const joinedFrame = (...frames) => Buffer.concat(frames.map((f) => Buffer.from(f)));
const subscribeFrame = () =>
  clientFrame({
    tag: 'Subscribe',
    value: { requestId: 9, querySetId: { id: 1 }, queryStrings: ['SELECT * FROM character'] },
  });

test('decodeClientFrames gives two CallReducers and a Subscribe of one frame in order [wr261204-z1c.3]', () => {
  const stepArgs = enqueueArgs({ tag: 'Step', value: { tag: 'North' } }, 41n);
  const first = callReducer(11, 0, 'enqueue_move', stepArgs);
  const second = callReducer(12, 1, 'release_move', new Uint8Array(0));
  const third = subscribeFrame();
  const got = wslog.decodeClientFrames(joinedFrame(first, second, third));
  assert.equal(got.length, 3);
  assert.deepEqual(
    got.map((m) => m.kind),
    ['CallReducer', 'CallReducer', 'Subscribe'],
  );
  assert.deepEqual(got[0], wslog.decodeClientFrame(first));
  assert.deepEqual(got[1], wslog.decodeClientFrame(second));
  assert.deepEqual(got[2], wslog.decodeClientFrame(third));
  assert.equal(got[0].request_id, 11);
  assert.equal(got[0].reducer, 'enqueue_move');
  assert.deepEqual(Array.from(got[0].args), Array.from(stepArgs));
  assert.equal(got[1].request_id, 12);
  assert.equal(got[1].flags, 1);
  assert.equal(got[1].reducer, 'release_move');
  assert.deepEqual(got[2], { kind: 'Subscribe' });
});

test('decodeClientFrames of a frame of one message gives that one entry [wr261204-z1c.3]', () => {
  const one = callReducer(5, 0, 'release_move', new Uint8Array(0));
  const got = wslog.decodeClientFrames(one);
  assert.equal(got.length, 1);
  assert.deepEqual(got[0], wslog.decodeClientFrame(one));
});

test('decodeClientFrames throws for an empty frame [wr261204-z1c.3]', () => {
  assert.throws(() => wslog.decodeClientFrames(new Uint8Array(0)));
  assert.throws(() => wslog.decodeClientFrames(Buffer.alloc(0)));
});

test('decodeClientFrames throws for a frame cut one byte short [wr261204-z1c.3]', () => {
  const two = joinedFrame(
    callReducer(1, 0, 'release_move', new Uint8Array(0)),
    callReducer(2, 0, 'release_move', new Uint8Array(0)),
  );
  assert.equal(wslog.decodeClientFrames(two).length, 2);
  assert.throws(() => wslog.decodeClientFrames(two.subarray(0, two.length - 1)));
});

test('decodeClientFrame throws for a frame of two messages and reads a frame of one [wr261204-z1c.3]', () => {
  const one = callReducer(1, 0, 'release_move', new Uint8Array(0));
  const two = joinedFrame(one, subscribeFrame());
  assert.throws(() => wslog.decodeClientFrame(two));
  assert.equal(wslog.decodeClientFrame(one).request_id, 1);
});

test('refusalCounts with nothing to count is an empty object [wr261204-z1c.3]', () => {
  assert.deepEqual(wslog.refusalCounts({ calls: [], results: [] }), {});
  assert.deepEqual(
    wslog.refusalCounts({
      calls: [decodedCall(1, 'enqueue_move')],
      results: [decodedResult(1, 'ok', null)],
    }),
    {},
  );
});

test('internalCount counts internal results of enqueue_move and release_move calls [wr261204-z1.1]', () => {
  const calls = [
    decodedCall(1, 'enqueue_move'),
    decodedCall(2, 'enqueue_move'),
    decodedCall(3, 'release_move'),
    decodedCall(4, 'talk'),
  ];
  const results = [
    decodedResult(1, 'internal', 'a fault'),
    decodedResult(2, 'internal', 'another fault'),
    decodedResult(3, 'internal', 'a fault'),
    decodedResult(4, 'internal', 'a fault'),
  ];
  assert.equal(wslog.internalCount({ calls, results }), 3);
});

test('internalCount leaves out ok and err results [wr261204-z1.1]', () => {
  const calls = [1, 2, 3].map((id) => decodedCall(id, 'enqueue_move'));
  const results = [
    decodedResult(1, 'ok', null),
    decodedResult(2, 'err', 'blocked'),
    decodedResult(3, 'internal', 'a fault'),
  ];
  assert.equal(wslog.internalCount({ calls, results }), 1);
});

test('internalCount leaves out an internal result with no matching call [wr261204-z1.1]', () => {
  const calls = [decodedCall(1, 'enqueue_move')];
  const results = [
    decodedResult(9, 'internal', 'a fault'),
    decodedResult(1, 'internal', 'a fault'),
  ];
  assert.equal(wslog.internalCount({ calls, results }), 1);
});

test('internalCount counts only the reducers it is given [wr261204-z1.1]', () => {
  const calls = [decodedCall(1, 'enqueue_move'), decodedCall(2, 'talk'), decodedCall(3, 'talk')];
  const results = [
    decodedResult(1, 'internal', 'a fault'),
    decodedResult(2, 'internal', 'a fault'),
    decodedResult(3, 'internal', 'a fault'),
  ];
  assert.equal(wslog.internalCount({ calls, results, reducers: ['talk'] }), 2);
});

test('internalCount with nothing to count is 0 [wr261204-z1.1]', () => {
  assert.equal(wslog.internalCount({ calls: [], results: [] }), 0);
  assert.equal(
    wslog.internalCount({
      calls: [decodedCall(1, 'enqueue_move'), decodedCall(2, 'enqueue_move')],
      results: [decodedResult(1, 'ok', null), decodedResult(2, 'err', 'blocked')],
    }),
    0,
  );
});

test('refusalCounts and internalCount split one input: err by error, internal apart [wr261204-z1.1]', () => {
  const calls = [1, 2, 3, 4].map((id) => decodedCall(id, 'enqueue_move'));
  const results = [
    decodedResult(1, 'err', 'blocked'),
    decodedResult(2, 'internal', 'blocked'),
    decodedResult(3, 'internal', 'a fault'),
    decodedResult(4, 'ok', null),
  ];
  assert.deepEqual(wslog.refusalCounts({ calls, results }), { blocked: 1 });
  assert.equal(wslog.internalCount({ calls, results }), 2);
});

// ---------- B's downlink log, kept by the crowd cell as by the two-page cell ----------

/** A character change as characterChanges gives it, of entity `id` on tile (x, 5). */
const logChange = (recvMs, id, x) => ({
  recv_ms: recvMs,
  kind: 'update',
  from_zone: 1,
  row: {
    entity_id: id,
    zone_id: 1,
    tile_x: x,
    tile_y: 5,
    action: 'Walking',
    move_started_at_ms: 900,
    written_at_ms: 950,
    held: true,
  },
});
const loggedChange = (c) => [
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
];

/**
 * A downlink log whose stand-in decoder reads a message `[id, x]` as one change of entity `id`
 * on tile x, and throws on a message of one byte.
 */
function standInLog() {
  const writes = [];
  const errors = [];
  const log = wslog.createDownlinkLog({
    append: (text) => writes.push(text),
    decode: (bytes, atMs) => {
      if (bytes.length === 1) throw new Error('a stand-in frame that does not decode');
      return [logChange(atMs, String(bytes[0]), bytes[1])];
    },
    onError: (e) => errors.push(e),
  });
  return { log, writes, errors };
}

test("B's log writes one line a walk of the changes since the last line, on the walk's skew [wr261204-z1d.1]", () => {
  const { log, writes } = standInLog();
  log.onDownlink(new Uint8Array([7, 3]), 100);
  log.onDownlink('a text frame', 105);
  log.onDownlink(new Uint8Array([8, 4]), 110);
  log.decodeKept(1_000);
  const meta = { cell: 'c', walk_k: 0, attempt: 1, warmup: false, walk_from_ms: 1_050 };
  log.writeWalk(meta);
  log.onDownlink(new Uint8Array([7, 5]), 200);
  log.decodeKept(2_000);
  log.writeWalk({ ...meta, walk_k: 1, walk_from_ms: 2_150 });
  assert.equal(writes.length, 2);
  assert.ok(writes.every((w) => w.endsWith('\n') && w.indexOf('\n') === w.length - 1));
  const [first, second] = writes.map((w) => JSON.parse(w));
  assert.deepEqual(first, {
    ...meta,
    decode_errors: 0,
    changes: [logChange(1_100, '7', 3), logChange(1_110, '8', 4)].map(loggedChange),
  });
  assert.deepEqual(second, {
    ...meta,
    walk_k: 1,
    walk_from_ms: 2_150,
    decode_errors: 0,
    changes: [logChange(2_200, '7', 5)].map(loggedChange),
  });
  // Every change stays readable for the replay, the first walk's included.
  assert.equal(log.changes.length, 3);
});

test("a frame of B's that does not decode is skipped and counted in its walk's line only [wr261204-z1d.1]", () => {
  const { log, writes, errors } = standInLog();
  log.onDownlink(new Uint8Array([9]), 100);
  log.onDownlink(new Uint8Array([7, 3]), 110);
  log.decodeKept(0);
  log.writeWalk({ cell: 'c', walk_k: 0, attempt: 1, warmup: true, walk_from_ms: 0 });
  log.onDownlink(new Uint8Array([7, 4]), 210);
  log.decodeKept(0);
  log.writeWalk({ cell: 'c', walk_k: 1, attempt: 1, warmup: false, walk_from_ms: 200 });
  const [first, second] = writes.map((w) => JSON.parse(w));
  assert.equal(first.decode_errors, 1);
  assert.deepEqual(first.changes, [loggedChange(logChange(110, '7', 3))]);
  assert.equal(second.decode_errors, 0);
  assert.equal(errors.length, 1);
  assert.equal(log.decodeErrors, 1);
});
