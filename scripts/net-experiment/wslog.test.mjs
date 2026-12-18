// wslog.mjs: decodes B's logged WebSocket frames, turns their character rows into changes,
// replays the page's Delta offline through ServerClock, checks the replay against the page's
// recorded Delta, aligns the replay to the drawn frames, builds B's steps from its own updates
// and attributes B's stand-stills.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { brotliCompressSync } from 'node:zlib';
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
  assert.deepEqual(r.move_queue, [
    { tag: 'Step', dir: 'East' },
    { tag: 'Jump' },
    { tag: 'Face', dir: 'North' },
  ]);
  assert.deepEqual(r.encounter_hint, { left: 3, grace: 1 });
  assert.equal(decodeCharacter(rowR0()).encounter_hint, null);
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
