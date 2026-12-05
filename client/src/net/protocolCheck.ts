// net/protocolCheck.ts — whether this client and the server it reached can speak to each other,
// and whether they run the same content. Pure: no SDK, no DOM. The server's protocol numbers are
// row 0 of the module's public `module_info` table and its content version is row 0 of the public
// `config` table; the client's numbers are client-wasm's `protocol_version()` and
// `content_version()`.

/** What the `module_info` subscription gave: the row's numbers, no row, or a refused query. */
export type ServerProtocol =
  | { readonly protocol: number; readonly minClientProtocol: number }
  | 'missing'
  | 'refused';

/** The side that has to update for this client to join. */
export type ProtocolMismatch = 'update-game' | 'update-server';

export type ProtocolVerdict = 'ok' | ProtocolMismatch;

/**
 * `'ok'` only when the server's protocol is at least the client's and the client is at least the
 * oldest the server still accepts. A server that publishes no numbers, or lower ones, is its
 * host's to update; a server whose floor is above the client needs a newer game. A row whose
 * floor is above its own protocol can name both: that row is the host's to repair, so it reads
 * `'update-server'`. Both tests are written as admissions, so a number they do not hold for (a
 * `NaN`) is a refusal.
 */
export function checkProtocol(server: ServerProtocol, client: number): ProtocolVerdict {
  if (server === 'missing' || server === 'refused') return 'update-server';
  if (!(server.protocol >= client)) return 'update-server';
  if (!(server.minClientProtocol <= client)) return 'update-game';
  return 'ok';
}

/** The module's numbers among the rows of a `module_info` snapshot: the row whose `id` is 0. */
export function serverProtocolFrom(
  rows: Iterable<{
    readonly id: number;
    readonly protocol: number;
    readonly minClientProtocol: number;
  }>,
): Exclude<ServerProtocol, 'refused'> {
  for (const row of rows) {
    if (row.id === 0) return { protocol: row.protocol, minClientProtocol: row.minClientProtocol };
  }
  return 'missing';
}

/** What the `config` subscription gave: row 0's content version, no row, or a refused query. */
export type ServerContent = number | 'missing' | 'refused';

/**
 * `'ok'` only when the server's content version is the client's own: content is compiled into
 * both sides, and prediction computes with it. A server that holds no `config` row, refuses the
 * query or stores a lower number is its host's to update; one that stores a higher number needs a
 * newer game. Both tests are written as admissions, so a number they do not hold for (a `NaN`) is
 * a refusal.
 */
export function checkContent(server: ServerContent, client: number): ProtocolVerdict {
  if (server === 'missing' || server === 'refused') return 'update-server';
  if (!(server >= client)) return 'update-server';
  if (!(server <= client)) return 'update-game';
  return 'ok';
}

/** The content version among the rows of a `config` snapshot: that of the row whose `id` is 0. */
export function serverContentFrom(
  rows: Iterable<{ readonly id: number; readonly contentVersion: number }>,
): Exclude<ServerContent, 'refused'> {
  for (const row of rows) {
    if (row.id === 0) return row.contentVersion;
  }
  return 'missing';
}
