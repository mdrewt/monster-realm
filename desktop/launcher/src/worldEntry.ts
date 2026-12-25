// The world entry: what the player typed or pasted, turned into the strings a shell opens a
// world from (an address, a database name and, from an invite, the fingerprint of the server's
// certificate), or a refusal with its reason. The client's own resolver judges the address; no
// rule of it is copied here. This module builds no shell document: the shell's `private_document`
// and `pinned_document` do.

import { resolveConnectionConfig } from '../../../client/src/net/connectionConfig';

export interface WorldEntry {
  readonly uri: string;
  readonly db: string;
  /** The SHA-256 of the server certificate's public key, as its invite prints it: 64 characters
   *  of `0-9` and `a-f`. A shell that cannot enforce it refuses the entry. */
  readonly fingerprint?: string;
}

export type WorldEntryResult =
  | { readonly ok: true; readonly entry: WorldEntry }
  | { readonly ok: false; readonly reason: string };

/** The longest address fields and pasted text taken: a shell carries the entry in a process
 *  argument, which an operating system caps. */
const MAX_URI = 2048;
const MAX_DB = 128;
const MAX_TEXT = 4096;

const refuse = (reason: string): WorldEntryResult => ({ ok: false, reason });

const FINGERPRINT = /^[0-9a-f]{64}$/;

/**
 * The entry in `value` (the form's two fields, a pasted invite, or whatever a page sent a
 * shell): an object whose own keys are `uri` and `db`, both strings, and optionally
 * `fingerprint`, that the client's resolver accepts in a production build. A `kind` or
 * `telemetry` key is refused by name and any other extra key is refused too; nothing is dropped.
 * A fingerprint must be 64 characters of `0-9` and `a-f` exactly, and its address `wss:`. The
 * answer holds the resolver's trimmed strings, and a `fingerprint` only when one was given.
 */
export function worldEntryFromValue(value: unknown): WorldEntryResult {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return refuse('an address must be an object holding uri and db');
  }
  const keys = Reflect.ownKeys(value);
  for (const field of ['kind', 'telemetry'] as const) {
    if (keys.includes(field)) return refuse(`an address may not carry a ${field} field`);
  }
  if (keys.some((key) => key !== 'uri' && key !== 'db' && key !== 'fingerprint')) {
    return refuse('an address may hold only uri, db and a fingerprint');
  }
  const { uri, db, fingerprint } = value as Readonly<Record<'uri' | 'db' | 'fingerprint', unknown>>;
  const pinned = keys.includes('fingerprint');
  if (typeof uri !== 'string' || typeof db !== 'string' || keys.length !== (pinned ? 3 : 2)) {
    return refuse('an address must hold uri and db as text');
  }
  if (uri.length > MAX_URI || db.length > MAX_DB) return refuse('the address is too long');
  if (pinned && !(typeof fingerprint === 'string' && FINGERPRINT.test(fingerprint))) {
    return refuse('the fingerprint must be 64 characters of 0-9 and a-f, as an invite prints it');
  }
  try {
    const resolved = resolveConnectionConfig({ connection: { uri, db } }, false);
    if (!pinned) return { ok: true, entry: { uri: resolved.uri, db: resolved.db } };
    if (!/^wss:/i.test(resolved.uri)) {
      return refuse('an address with a fingerprint must start with wss://');
    }
    return {
      ok: true,
      entry: { uri: resolved.uri, db: resolved.db, fingerprint: fingerprint as string },
    };
  } catch (error) {
    return refuse(error instanceof Error ? error.message : 'the address was refused');
  }
}

/** The entry in pasted `text`: a JSON object holding `uri`, `db` and, in an invite,
 *  `fingerprint`. */
export function worldEntryFromText(text: string): WorldEntryResult {
  if (text.length > MAX_TEXT) return refuse('the address is too long');
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return refuse('the pasted text is not an address: paste a JSON object holding uri and db');
  }
  return worldEntryFromValue(value);
}
