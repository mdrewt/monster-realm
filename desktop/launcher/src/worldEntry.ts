// The world entry: what the player typed or pasted, turned into the two strings a shell opens a
// world from, or a refusal with its reason. The client's own resolver judges the address; no rule
// of it is copied here. This module builds no shell document: the shell's `private_document` does.

import { resolveConnectionConfig } from '../../../client/src/net/connectionConfig';

export interface WorldEntry {
  readonly uri: string;
  readonly db: string;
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

/**
 * The entry in `value` (the form's two fields, or whatever a page sent a shell): an object whose
 * own keys are exactly `uri` and `db`, both strings, that the client's resolver accepts in a
 * production build. A `kind` or `telemetry` key is refused by name and any other extra key is
 * refused too; nothing is dropped. The answer holds the resolver's trimmed strings.
 */
export function worldEntryFromValue(value: unknown): WorldEntryResult {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return refuse('an address must be an object holding uri and db');
  }
  const keys = Reflect.ownKeys(value);
  for (const field of ['kind', 'telemetry'] as const) {
    if (keys.includes(field)) return refuse(`an address may not carry a ${field} field`);
  }
  if (keys.some((key) => key !== 'uri' && key !== 'db')) {
    return refuse('an address may hold only uri and db');
  }
  const { uri, db } = value as { readonly uri?: unknown; readonly db?: unknown };
  if (typeof uri !== 'string' || typeof db !== 'string' || keys.length !== 2) {
    return refuse('an address must hold uri and db as text');
  }
  if (uri.length > MAX_URI || db.length > MAX_DB) return refuse('the address is too long');
  try {
    const resolved = resolveConnectionConfig({ connection: { uri, db } }, false);
    return { ok: true, entry: { uri: resolved.uri, db: resolved.db } };
  } catch (error) {
    return refuse(error instanceof Error ? error.message : 'the address was refused');
  }
}

/** The entry in pasted `text`: a JSON object holding `uri` and `db`. */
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
