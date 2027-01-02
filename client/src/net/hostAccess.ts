// net/hostAccess.ts — five stateless helpers for reaching an injected browser host.
//
// authToken.ts, claimCode.ts, oidc.ts and bindTicket.ts each take the host as a parameter (never
// an ambient global) and each fails in its own direction: an anonymous connect, no claim code, a
// transient sign-in error, no bind. What they have in common is here because it carries none of
// that. Every
// function below holds no state, imports nothing, reaches no ambient host surface (the host is
// a parameter), and answers a bound method, a list of keys, bytes, a string or nothing. The `try`
// around a storage call and the answer on failure stay with each caller, except for the key
// listing: `storageKeys` answers no list when any read throws.

/**
 * The `name` method of the host's storage `area`, bound to that area, or `undefined` when the
 * host, the area or the method is missing or the wrong shape. Reading the area can itself throw
 * (a SecurityError when cookies or site data are blocked), which is why a caller hands over the
 * HOST and not a resolved storage object: the throwing read sits inside this `try`. The bound
 * method is not wrapped in a `try`, so what it returns or throws reaches the caller.
 */
export function storageMethod(
  host: object | undefined,
  area: 'sessionStorage' | 'localStorage',
  name: 'getItem' | 'setItem' | 'removeItem',
): ((...args: string[]) => unknown) | undefined {
  try {
    const storage = (host as Partial<Record<typeof area, unknown>> | undefined)?.[area] as
      | Record<string, unknown>
      | undefined
      | null;
    if (typeof storage !== 'object' || storage === null) return undefined;
    const fn = storage[name];
    return typeof fn === 'function'
      ? (fn as (...args: string[]) => unknown).bind(storage)
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Every key the host's storage `area` holds, read through the area's `length` and `key(i)` alone,
 * so a caller can list the area without being handed a way to read a value. A `key(i)` answer
 * that is not a string is skipped. `undefined` when the host or the area is missing or the wrong
 * shape, `length` is not a non-negative whole number, or any read throws: then no partial list.
 */
export function storageKeys(
  host: object | undefined,
  area: 'sessionStorage' | 'localStorage',
): string[] | undefined {
  try {
    const storage = (host as Partial<Record<typeof area, unknown>> | undefined)?.[area] as
      | Record<string, unknown>
      | undefined
      | null;
    if (typeof storage !== 'object' || storage === null) return undefined;
    const key = storage.key;
    if (typeof key !== 'function') return undefined;
    const length = storage.length;
    if (typeof length !== 'number' || !Number.isInteger(length) || length < 0) return undefined;
    const keys: string[] = [];
    for (let i = 0; i < length; i += 1) {
      const k: unknown = (key as (i: number) => unknown).call(storage, i);
      if (typeof k === 'string') keys.push(k);
    }
    return keys;
  } catch {
    return undefined;
  }
}

/**
 * Exactly `n` bytes from the host's `crypto.getRandomValues`, or `undefined` when `crypto` is
 * absent or the wrong shape, or anything throws. There is no other source and never a
 * Math.random fallback: the callers mint secrets from these bytes, so no bytes is the only safe
 * answer, and each caller decides what no bytes means for it.
 */
export function drawRandomBytes(host: object | undefined, n: number): Uint8Array | undefined {
  try {
    const source = (host as { readonly crypto?: unknown } | undefined)?.crypto as
      | { getRandomValues?: unknown }
      | undefined
      | null;
    if (typeof source !== 'object' || source === null) return undefined;
    const fn = source.getRandomValues;
    if (typeof fn !== 'function') return undefined;
    const bytes = new Uint8Array(n);
    (fn as (a: Uint8Array) => unknown).call(source, bytes);
    return bytes;
  } catch {
    return undefined;
  }
}

/** Lowercase, zero-padded base16 of every byte. `.toString(16)` is already lowercase; the
 *  `padStart(2, '0')` keeps a low byte (0x05) two characters wide, so `n` bytes are always
 *  `2n` characters. */
export function toLowerHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

/**
 * The storage key of one connection target under a caller's namespace:
 * `<prefix>|<encodeURIComponent(uri)>|<encodeURIComponent(db)>`. Each of the two segments is
 * percent-encoded so a `|` inside a value cannot collide two distinct targets onto one key
 * (`encodeURIComponent` escapes `|`, which makes the derivation injective under one prefix).
 * Case is PRESERVED: connectionConfig.ts treats `Monster-Realm-Playtest` as a legitimately
 * distinct database. The prefix is used verbatim; each caller owns its own.
 */
export function targetKey(prefix: string, uri: string, db: string): string {
  return `${prefix}|${encodeURIComponent(uri)}|${encodeURIComponent(db)}`;
}
