/**
 * protocolCheck.test.ts: the client's verdict on a server's protocol numbers, the pure
 * core of the gate connection.ts opens before any other subscription.
 *
 * `checkProtocol(server, client)`: a server that sent no row, or refused the `module_info` query,
 * is older than the client (`'update-server'`); a server whose `protocol` is below the client's is
 * older (`'update-server'`); a server whose `min_client_protocol` is above the client's is newer
 * (`'update-game'`); every other pair admits (`'ok'`). A row that breaks the module's own invariant
 * (floor above its protocol) with the client between the two meets both conditions and is
 * `'update-server'`: only the host can repair that row. Any NaN refuses.
 *
 * `serverProtocolFrom(rows)`: the numbers of the row whose id is 0, wherever it sits; no such row
 * is `'missing'`.
 *
 * `checkContent(server, client)`: the client's verdict on the server's `config.content_version`.
 * Only equal versions admit (`'ok'`); a server below the client, one that sent no row or one that
 * refused the `config` query is the host's to update (`'update-server'`); a server above the client
 * needs a newer game (`'update-game'`). Any NaN refuses as `'update-server'`.
 *
 * `serverContentFrom(rows)`: the content version of the `config` row whose id is 0, wherever it
 * sits; no such row is `'missing'`.
 */
import * as fc from 'fast-check';
import { beforeAll, describe, expect, it } from 'vitest';
import * as clientWasm from '../../../client-wasm/pkg/client_wasm.js';
import {
  checkContent,
  checkProtocol,
  type ServerContent,
  type ServerProtocol,
  serverContentFrom,
  serverProtocolFrom,
} from './protocolCheck';

const VERDICTS = ['ok', 'update-game', 'update-server'] as const;
const U32_MAX = 0xffff_ffff;
/** Fixed, so a failing run replays the same cases. */
const FC_OPTS = { seed: 0x1a4_0004, numRuns: 1_000 } as const;

const server = (protocol: number, minClientProtocol: number): ServerProtocol => ({
  protocol,
  minClientProtocol,
});

/** The rows as an iterable that is not an array, so nothing can index into it. */
function* rowsOf(
  ...rows: Array<{ id: number; protocol: number; minClientProtocol: number }>
): Generator<{ id: number; protocol: number; minClientProtocol: number }> {
  yield* rows;
}

describe('checkProtocol: a server whose floor is above the client is newer', () => {
  it('asks the player to update the game when min_client_protocol exceeds the client protocol [lpw-4.1]', () => {
    // WRONG IMPL KILLED: the floor compared with `<` swapped; the floor never read (protocol
    // alone decides); `>=` where `>` is meant.
    expect(checkProtocol(server(5, 3), 2)).toBe('update-game');
    expect(checkProtocol(server(2, 2), 1)).toBe('update-game');
    // The floor one above the client, the protocol far above both.
    expect(checkProtocol(server(1_000_000, 8), 7)).toBe('update-game');
    expect(checkProtocol(server(U32_MAX, U32_MAX), U32_MAX - 1)).toBe('update-game');
  });

  it('does not ask the player to update the game when the floor equals the client protocol [lpw-4.1]', () => {
    // WRONG IMPL KILLED: `minClientProtocol >= client` refuses (a client exactly at the floor is
    // the one the floor names as still supported).
    expect(checkProtocol(server(9, 4), 4)).not.toBe('update-game');
    expect(checkProtocol(server(9, 4), 4)).toBe('ok');
    expect(checkProtocol(server(1, 1), 1)).toBe('ok');
  });
});

describe('checkProtocol: a server that is older, silent or refusing', () => {
  it('says the host must update when the server protocol is below the client protocol [lpw-4.2]', () => {
    // WRONG IMPL KILLED: the protocol comparison swapped; the protocol never read.
    expect(checkProtocol(server(2, 1), 3)).toBe('update-server');
    // The protocol one below the client.
    expect(checkProtocol(server(6, 1), 7)).toBe('update-server');
    expect(checkProtocol(server(0, 0), 1)).toBe('update-server');
  });

  it('does not say the host must update when the server protocol equals the client protocol [lpw-4.2]', () => {
    // WRONG IMPL KILLED: `protocol > client` required (a server exactly at the client's protocol
    // refused).
    expect(checkProtocol(server(4, 2), 4)).not.toBe('update-server');
    expect(checkProtocol(server(4, 2), 4)).toBe('ok');
  });

  it("says the host must update when the server delivered no module_info row ('missing') [lpw-4.2]", () => {
    // WRONG IMPL KILLED: 'missing' treated as admit (a module that has no module_info row let through).
    expect(checkProtocol('missing', 1)).toBe('update-server');
    expect(checkProtocol('missing', 0)).toBe('update-server');
  });

  it("says the host must update when the server refused the module_info subscription ('refused') [lpw-4.2]", () => {
    expect(checkProtocol('refused', 1)).toBe('update-server');
    expect(checkProtocol('refused', U32_MAX)).toBe('update-server');
  });

  it('says the host must update for a row whose floor is above its own protocol with the client between them [lpw-4.2]', () => {
    // protocol 3 < client 5 (older) and floor 7 > client 5 (newer) at once.
    // WRONG IMPL KILLED: the floor checked first ('update-game' for a row only the host can fix).
    expect(checkProtocol(server(3, 7), 5)).toBe('update-server');
    expect(checkProtocol(server(0, U32_MAX), 1)).toBe('update-server');
  });
});

describe('checkProtocol: numbers that admit the client', () => {
  it('admits a client whose protocol equals both server numbers [lpw-4.3]', () => {
    expect(checkProtocol(server(1, 1), 1)).toBe('ok');
    expect(checkProtocol(server(7, 7), 7)).toBe('ok');
  });

  it('admits a client of an older protocol that a newer server still supports [lpw-4.3]', () => {
    // WRONG IMPL KILLED: protocol equality required (every server upgrade refuses every client).
    expect(checkProtocol(server(4, 1), 2)).toBe('ok');
    expect(checkProtocol(server(U32_MAX, 0), 0)).toBe('ok');
  });

  it('gives, for every u32 triple whose floor is at or below its protocol, update-game iff floor > client, update-server iff protocol < client, else ok, and never both conditions [lpw-4.3]', () => {
    const u32 = fc.integer({ min: 0, max: U32_MAX });
    // A server row that keeps the module's invariant (the floor never above the protocol), and a
    // client drawn both freely and right at the edges of the row, so the equalities are hit on
    // every run.
    const triple = fc
      .tuple(u32, u32)
      .map(([a, b]) => ({ protocol: Math.max(a, b), minClientProtocol: Math.min(a, b) }))
      .chain((row) =>
        fc.record({
          row: fc.constant(row),
          client: fc.oneof(
            u32,
            fc
              .constantFrom(
                row.protocol - 1,
                row.protocol,
                row.protocol + 1,
                row.minClientProtocol - 1,
                row.minClientProtocol,
                row.minClientProtocol + 1,
              )
              .map((c) => Math.min(U32_MAX, Math.max(0, c))),
          ),
        }),
      );
    fc.assert(
      fc.property(triple, ({ row, client }) => {
        const newer = row.minClientProtocol > client;
        const older = row.protocol < client;
        expect(newer && older, 'the two conditions never hold together').toBe(false);
        const want = newer ? 'update-game' : older ? 'update-server' : 'ok';
        expect(checkProtocol(server(row.protocol, row.minClientProtocol), client)).toBe(want);
      }),
      FC_OPTS,
    );
  });

  it('never admits when any of the three numbers is NaN [lpw-4.3]', () => {
    // WRONG IMPL KILLED: a fail-open written as `protocol < client ? … : floor > client ? … : 'ok'`
    // (every comparison with NaN is false, so it answers 'ok').
    expect(checkProtocol(server(Number.NaN, 1), 1)).toBe('update-server');
    expect(checkProtocol(server(1, 1), Number.NaN)).toBe('update-server');
    expect(checkProtocol(server(Number.NaN, Number.NaN), Number.NaN)).toBe('update-server');
    // Only the floor is NaN and the protocol admits: the floor is not met.
    expect(checkProtocol(server(5, Number.NaN), 1)).toBe('update-game');
  });

  it('is total: it never throws and always answers one of the three verdicts, for any doubles and both tags [lpw-4.3]', () => {
    const num = fc.oneof(
      fc.double(),
      fc.constantFrom(Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1, -0),
    );
    const serverArb: fc.Arbitrary<ServerProtocol> = fc.oneof(
      fc.constantFrom<ServerProtocol>('missing', 'refused'),
      fc.record({ protocol: num, minClientProtocol: num }),
    );
    fc.assert(
      fc.property(serverArb, num, (s, client) => {
        let verdict: unknown;
        expect(() => {
          verdict = checkProtocol(s, client);
        }).not.toThrow();
        expect(VERDICTS).toContain(verdict);
        // NaN anywhere never admits.
        const nums = typeof s === 'string' ? [client] : [s.protocol, s.minClientProtocol, client];
        if (nums.some((n) => Number.isNaN(n))) expect(verdict).not.toBe('ok');
      }),
      FC_OPTS,
    );
  });
});

describe('serverProtocolFrom: the row with id 0', () => {
  it("is 'missing' when the cache holds no row, so the client refuses an empty module_info [lpw-4.2]", () => {
    expect(serverProtocolFrom([])).toBe('missing');
    expect(serverProtocolFrom(rowsOf())).toBe('missing');
    expect(checkProtocol(serverProtocolFrom([]), 1)).toBe('update-server');
  });

  it("is 'missing' when the cache holds only rows of other ids [lpw-4.2]", () => {
    // WRONG IMPL KILLED: the first row taken whatever its id.
    const rows = [
      { id: 1, protocol: 1, minClientProtocol: 1 },
      { id: 2, protocol: 1, minClientProtocol: 1 },
    ];
    expect(serverProtocolFrom(rows)).toBe('missing');
    expect(checkProtocol(serverProtocolFrom(rows), 1)).toBe('update-server');
  });

  it('takes exactly the protocol numbers of the row whose id is 0, first, middle or last among rows of other ids [lpw-4.3]', () => {
    // WRONG IMPL KILLED: the first (or last) row taken whatever its id; the row returned whole
    // (its id along with the numbers).
    const zero = { id: 0, protocol: 5, minClientProtocol: 3 };
    const a = { id: 7, protocol: 1, minClientProtocol: 1 };
    const b = { id: 9, protocol: 40, minClientProtocol: 30 };
    for (const rows of [
      [zero, a, b],
      [a, zero, b],
      [a, b, zero],
    ]) {
      expect(serverProtocolFrom(rows)).toEqual({ protocol: 5, minClientProtocol: 3 });
      expect(serverProtocolFrom(rowsOf(...rows))).toEqual({ protocol: 5, minClientProtocol: 3 });
    }
    // Through the verdict: the row with id 0 (floor 3) refuses client 2, the first row would admit.
    expect(checkProtocol(serverProtocolFrom([a, zero]), 2)).toBe('update-game');
    expect(checkProtocol(serverProtocolFrom([a, zero]), 4)).toBe('ok');
  });
});

describe('checkProtocol against the numbers this build publishes', () => {
  // The module's protocol row as this build publishes it, read through the wasm pkg in the
  // same way the wire-contract check reads it.
  const published = { protocol: 0, minClientProtocol: 0 };

  beforeAll(() => {
    published.protocol = clientWasm.protocol_version();
    published.minClientProtocol = clientWasm.min_client_protocol();
  });

  const row = (): ServerProtocol => server(published.protocol, published.minClientProtocol);

  it('asks every client of protocol 1 to 6 to update the game, 6 being the last protocol built before the consolidation [lpw-32.4]', () => {
    // WRONG IMPL KILLED: the floor left at or below any protocol from 1 to 6, which admits a
    // client that reads the dropped tables and the removed columns.
    expect(published.protocol, 'the wasm pkg was read').toBeGreaterThan(0);
    expect(checkProtocol(row(), 1)).toBe('update-game');
    expect(checkProtocol(row(), 2)).toBe('update-game');
    expect(checkProtocol(row(), 3)).toBe('update-game');
    expect(checkProtocol(row(), 4)).toBe('update-game');
    expect(checkProtocol(row(), 5)).toBe('update-game');
    expect(checkProtocol(row(), 6)).toBe('update-game');
  });

  it('asks every client of protocol 7 to 17 to update the game, 17 being the last protocol built before the second consolidation [lpw-33.4]', () => {
    // WRONG IMPL KILLED: the floor left at or below any protocol from 7 to 17, which admits a
    // client generated with binding views and bind reducers the module does not declare.
    expect(published.protocol, 'the wasm pkg was read').toBeGreaterThan(0);
    for (const client of [7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17]) {
      expect(checkProtocol(row(), client), `a client of protocol ${client}`).toBe('update-game');
    }
  });

  it('asks every client of protocol 7 to 18 to update the game, 18 being the last protocol built before the legacy trade offer left [lpw-51.4]', () => {
    // WRONG IMPL KILLED: the floor left at or below any protocol from 7 to 18, which admits a
    // client generated with a trade_offer table and offer reducers the module does not declare.
    expect(published.protocol, 'the wasm pkg was read').toBeGreaterThan(0);
    for (const client of [7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18]) {
      expect(checkProtocol(row(), client), `a client of protocol ${client}`).toBe('update-game');
    }
  });

  it('admits a client built at the protocol_version this build publishes [lpw-32.4]', () => {
    // WRONG IMPL KILLED: the floor raised above the protocol, which turns away every client.
    expect(published.protocol, 'the wasm pkg was read').toBeGreaterThan(0);
    expect(checkProtocol(row(), published.protocol)).toBe('ok');
  });

  it('publishes a floor at most its protocol, a row a client can be admitted by [lpw-32.4]', () => {
    expect(published.minClientProtocol, 'the wasm pkg was read').toBeGreaterThan(0);
    expect(published.minClientProtocol).toBeLessThanOrEqual(published.protocol);
  });
});

/** The config rows as an iterable that is not an array, so nothing can index into it. */
function* contentRowsOf(
  ...rows: Array<{ id: number; contentVersion: number }>
): Generator<{ id: number; contentVersion: number }> {
  yield* rows;
}

describe('checkContent: a server whose content is older, silent or refusing', () => {
  it('says the host must update when the server content version is below the client one [wr261204-h.1]', () => {
    // WRONG IMPL KILLED: the two sides swapped; the comparison never made (every number admits).
    expect(checkContent(11, 12)).toBe('update-server');
    expect(checkContent(3, 1_000_000)).toBe('update-server');
    expect(checkContent(0, 1)).toBe('update-server');
    expect(checkContent(U32_MAX - 1, U32_MAX)).toBe('update-server');
    // A fraction is a number like any other: below the client is older.
    expect(checkContent(11.5, 12)).toBe('update-server');
  });

  it("says the host must update when the server delivered no config row ('missing') [wr261204-h.1]", () => {
    // WRONG IMPL KILLED: 'missing' treated as admit (a server with no config row let through).
    expect(checkContent('missing', 0)).toBe('update-server');
    expect(checkContent('missing', 1)).toBe('update-server');
    expect(checkContent('missing', U32_MAX)).toBe('update-server');
  });

  it("says the host must update when the server refused the config subscription ('refused') [wr261204-h.1]", () => {
    // WRONG IMPL KILLED: 'refused' treated as admit (a refused query read as a match).
    expect(checkContent('refused', 0)).toBe('update-server');
    expect(checkContent('refused', 1)).toBe('update-server');
    expect(checkContent('refused', U32_MAX)).toBe('update-server');
  });
});

describe('checkContent: a server whose content is newer', () => {
  it('asks the player to update the game when the server content version is above the client one [wr261204-h.1]', () => {
    // WRONG IMPL KILLED: a range check copied from checkProtocol (a server above the client
    // admits it); the two sides swapped.
    expect(checkContent(13, 12)).toBe('update-game');
    expect(checkContent(1_000_000, 3)).toBe('update-game');
    expect(checkContent(1, 0)).toBe('update-game');
    expect(checkContent(U32_MAX, U32_MAX - 1)).toBe('update-game');
    // A fraction is a number like any other: above the client is newer.
    expect(checkContent(12.5, 12)).toBe('update-game');
  });
});

describe('checkContent: only equal content versions admit', () => {
  it('admits a client whose content version equals the server one, and refuses it neither way [wr261204-h.1]', () => {
    // WRONG IMPL KILLED: `>` where `>=` is meant (or `<` where `<=` is), which refuses the
    // one pair that should admit.
    for (const v of [0, 1, 12, U32_MAX]) {
      expect(checkContent(v, v)).not.toBe('update-server');
      expect(checkContent(v, v)).not.toBe('update-game');
      expect(checkContent(v, v)).toBe('ok');
    }
  });

  it('never admits when either content version is NaN, and answers that the host must update [wr261204-h.1]', () => {
    // WRONG IMPL KILLED: a fail-open written as `server < client ? … : server > client ? … : 'ok'`
    // (every comparison with NaN is false, so it answers 'ok').
    expect(checkContent(Number.NaN, 1)).toBe('update-server');
    expect(checkContent(1, Number.NaN)).toBe('update-server');
    expect(checkContent(Number.NaN, Number.NaN)).toBe('update-server');
    expect(checkContent(Number.NaN, 0)).not.toBe('ok');
  });

  it('gives, for every u32 pair, update-server iff server < client, update-game iff server > client, else ok [wr261204-h.1]', () => {
    const u32 = fc.integer({ min: 0, max: U32_MAX });
    // A client drawn both freely and right beside the server, so equality and both neighbours
    // are hit on every run.
    const pair = u32.chain((s) =>
      fc.record({
        server: fc.constant(s),
        client: fc.oneof(
          u32,
          fc.constantFrom(s - 1, s, s + 1).map((c) => Math.min(U32_MAX, Math.max(0, c))),
        ),
      }),
    );
    fc.assert(
      fc.property(pair, ({ server: s, client }) => {
        const want = s < client ? 'update-server' : s > client ? 'update-game' : 'ok';
        expect(checkContent(s, client)).toBe(want);
      }),
      FC_OPTS,
    );
  });

  it('is total: it never throws, always answers one of the three verdicts, and admits only equal numbers, for any doubles and both tags [wr261204-h.1]', () => {
    const num = fc.oneof(
      fc.double(),
      fc.constantFrom(Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1, -0),
    );
    const serverArb: fc.Arbitrary<ServerContent> = fc.oneof(
      fc.constantFrom<ServerContent>('missing', 'refused'),
      num,
    );
    fc.assert(
      fc.property(serverArb, num, (s, client) => {
        let verdict: unknown;
        expect(() => {
          verdict = checkContent(s, client);
        }).not.toThrow();
        expect(VERDICTS).toContain(verdict);
        if (typeof s === 'string') {
          expect(verdict).toBe('update-server');
          return;
        }
        // NaN anywhere never admits.
        if (Number.isNaN(s) || Number.isNaN(client)) expect(verdict).not.toBe('ok');
        expect(verdict === 'ok').toBe(s >= client && s <= client);
      }),
      FC_OPTS,
    );
  });
});

describe('serverContentFrom: the config row with id 0', () => {
  it("is 'missing' when the cache holds no row, so the client refuses an empty config [wr261204-h.1]", () => {
    expect(serverContentFrom([])).toBe('missing');
    expect(serverContentFrom(contentRowsOf())).toBe('missing');
    expect(checkContent(serverContentFrom([]), 1)).toBe('update-server');
  });

  it("is 'missing' when the cache holds only rows of other ids [wr261204-h.1]", () => {
    // WRONG IMPL KILLED: the first row taken whatever its id.
    const rows = [
      { id: 1, contentVersion: 12 },
      { id: 2, contentVersion: 12 },
    ];
    expect(serverContentFrom(rows)).toBe('missing');
    expect(serverContentFrom(contentRowsOf(...rows))).toBe('missing');
    expect(checkContent(serverContentFrom(rows), 12)).toBe('update-server');
  });

  it('takes exactly the content version of the row whose id is 0, first, middle or last among rows of other ids [wr261204-h.1]', () => {
    // WRONG IMPL KILLED: the first (or last) row taken whatever its id; the row returned whole
    // instead of its number.
    const zero = { id: 0, contentVersion: 5 };
    const a = { id: 7, contentVersion: 1 };
    const b = { id: 9, contentVersion: 40 };
    for (const rows of [
      [zero, a, b],
      [a, zero, b],
      [a, b, zero],
    ]) {
      expect(serverContentFrom(rows)).toBe(5);
      expect(serverContentFrom(contentRowsOf(...rows))).toBe(5);
    }
  });

  it('judges the id-0 row, not a row of another id that would admit the client [wr261204-h.1]', () => {
    // WRONG IMPL KILLED: the first row taken whatever its id (id 7 matches client 12 and admits).
    const rows = [
      { id: 7, contentVersion: 12 },
      { id: 0, contentVersion: 11 },
    ];
    expect(checkContent(serverContentFrom(rows), 12)).toBe('update-server');
    expect(checkContent(serverContentFrom(contentRowsOf(...rows)), 12)).toBe('update-server');
    expect(checkContent(serverContentFrom(rows), 11)).toBe('ok');
  });

  it('keeps the top of the u32 range exact, from the cached row through the verdict [wr261204-h.1]', () => {
    // WRONG IMPL KILLED: a 32-bit signed coercion in serverContentFrom (`contentVersion | 0`,
    // `Number(...) | 0`), which turns 4294967295 into -1 and 2147483648 into -2147483648.
    const top = [{ id: 0, contentVersion: 4294967295 }];
    expect(serverContentFrom(top)).toBe(4294967295);
    expect(checkContent(serverContentFrom(top), 4294967295)).toBe('ok');
    expect(checkContent(4294967294, 4294967295)).toBe('update-server');
    expect(checkContent(4294967295, 4294967294)).toBe('update-game');
    const signBit = [{ id: 0, contentVersion: 2147483648 }];
    expect(serverContentFrom(signBit)).toBe(2147483648);
    expect(checkContent(serverContentFrom(signBit), 2147483648)).toBe('ok');
  });
});

describe('checkContent against the content version this build publishes', () => {
  // The content version as this build publishes it, read through the wasm pkg.
  const published = { contentVersion: 0 };

  beforeAll(() => {
    published.contentVersion = clientWasm.content_version();
  });

  it('publishes a positive integer content version [wr261204-h.1]', () => {
    expect(Number.isInteger(published.contentVersion)).toBe(true);
    expect(published.contentVersion, 'the wasm pkg was read').toBeGreaterThan(0);
  });

  it('admits a client built at the content version a server is stamped with [wr261204-h.1]', () => {
    expect(published.contentVersion, 'the wasm pkg was read').toBeGreaterThan(0);
    expect(checkContent(published.contentVersion, published.contentVersion)).toBe('ok');
  });

  it('says the host must update a server stamped one below the published content version [wr261204-h.1]', () => {
    expect(published.contentVersion, 'the wasm pkg was read').toBeGreaterThan(0);
    expect(checkContent(published.contentVersion - 1, published.contentVersion)).toBe(
      'update-server',
    );
  });

  it('asks the player to update the game for a server stamped one above the published content version [wr261204-h.1]', () => {
    expect(published.contentVersion, 'the wasm pkg was read').toBeGreaterThan(0);
    expect(checkContent(published.contentVersion + 1, published.contentVersion)).toBe(
      'update-game',
    );
  });
});
