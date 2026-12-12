// net/claimCode.ts — the guest-claim code primitive (AUTH-60 / AUTH-58).
//
// The claim code IS the whole secret (the server never mints one, so its
// entropy is entirely client-side). This module owns three things and nothing else:
//   1. minting a fresh code — exactly 32 bytes of injected CSPRNG, hex-encoded to 64
//      LOWERCASE characters (the server's AUTH-8 shape, accounts.rs:80-82), persisted to
//      per-tab storage BEFORE it is returned;
//   2. reading it back on reconnect (AUTH-53) with parse-don't-validate — a malformed
//      stored value is treated as absent, never as a live code that permanently vetoes join;
//   3. a first-run multi-device nudge flag, kept in the SAME namespace, a disjoint slot.
//
// The storage/crypto HOST is INJECTED (never an ambient reach), exactly as authToken.ts
// does, so every branch — including the throwing storage-property access — is unit-testable
// in node with no DOM. claimCode.test.ts runs every export with the ambient storage surfaces
// trapped and proves none is reached.
//
// Narrowing the host to one storage method, drawing random bytes, hex-encoding them and
// building a target's key are hostAccess.ts's helpers, which authToken.ts and oidc.ts call too.
// They hold no state and answer a bound method, bytes, a string or nothing, so sharing them is
// no seam between modules that fail in different directions (authToken fails to 'anon'; this
// module fails to "no code"): each caller keeps its own `try` and its own answer on failure.
// The import of authToken.ts is type-only.

import type { TokenStorageHost } from './authToken';
import { drawRandomBytes, storageMethod, targetKey, toLowerHex } from './hostAccess';

/** The injected host: `sessionStorage` (per-tab) plus a `crypto` that may
 *  expose `getRandomValues`. Both typed `unknown` — parse-don't-validate happens below. */
export interface ClaimCodeHost extends TokenStorageHost {
  readonly crypto?: unknown;
}

/** Storage-key namespace. `v1` so a future format change invalidates cleanly. Chosen so
 *  neither it nor `mr.authToken.v1` / `mr.authKind.v1` / `mr.oidcFlow.v1` is a prefix of the
 *  other — a collision would overwrite a reconnect token with a 64-hex code. */
export const CLAIM_CODE_KEY_PREFIX = 'mr.claimCode.v1';

/** The number of RANDOM bytes drawn, and the resulting hex length. 32 bytes → 64 hex chars,
 *  which is exactly `CLAIM_CODE_LEN` (accounts.rs:56). Neither may drift. */
const CODE_BYTE_LENGTH = 32;
const CODE_HEX_LENGTH = 64;

/**
 * Per-target code key: two axes, the URI and the database, under this module's namespace.
 * hostAccess.ts's `targetKey` percent-encodes each, which keeps two distinct targets on two
 * distinct keys, and preserves case.
 */
export function claimCodeStorageKey(uri: string, db: string): string {
  return targetKey(CLAIM_CODE_KEY_PREFIX, uri, db);
}

/** The first-run nudge slot. Distinct from the code key by construction: the fixed `nudge`
 *  infix gives it one more `|`-segment than any code key, so the two can never collide (a
 *  code key has exactly two `|`; this has exactly three). Same namespace, no new prefix. */
function nudgeStorageKey(uri: string, db: string): string {
  return targetKey(`${CLAIM_CODE_KEY_PREFIX}|nudge`, uri, db);
}

/**
 * True iff `raw` is a well-formed claim code: exactly 64 characters, each `0-9` or `a-f`.
 * Matches accounts.rs:80-82's `b'0'..=b'9' | b'a'..=b'f'` byte-for-byte (which deliberately
 * does NOT accept uppercase). Anything else — a number, an object, a blank, a truncated or
 * uppercased or JSON-wrapped value — is treated as absent, so it can never latch a permanent
 * join veto (parse-don't-validate, as tokenForNextAttempt does for a blank token).
 */
function isValidClaimCode(raw: unknown): raw is string {
  if (typeof raw !== 'string' || raw.length !== CODE_HEX_LENGTH) return false;
  for (let i = 0; i < raw.length; i += 1) {
    const c = raw.charCodeAt(i);
    const isDigit = c >= 0x30 && c <= 0x39;
    const isLowerAf = c >= 0x61 && c <= 0x66;
    if (!isDigit && !isLowerAf) return false;
  }
  return true;
}

/**
 * The claim-code storage primitive, exported as a NAMED OBJECT so connection.ts can call
 * `claimCode.hasUnconsumed(...)` without an `import *` (banned by G14). Every method degrades
 * silently on a hostile/blocked/absent host and fails to the SAFE direction (no code, no
 * veto). `read` re-reads storage on every call — the join gate depends on a FRESH read inside
 * every `onApplied`, so a memo here would defeat that from underneath.
 */
export const claimCode = {
  /** Mint a fresh code, persist it BEFORE returning, and return it — or `undefined` if it
   *  could not be drawn or could not be persisted. Never returns a code the tab cannot
   *  re-issue: a stored-but-unremembered claim strands the guest's progress. */
  mint(host: ClaimCodeHost | undefined, uri: string, db: string): string | undefined {
    // No bytes is no code, never a Math.random fallback: a predictable claim code would let
    // any observer complete someone else's claim, so the mint fails CLOSED (AUTH-60).
    const bytes = drawRandomBytes(host, CODE_BYTE_LENGTH);
    if (bytes === undefined) return undefined;
    // Two lowercase hex characters per byte: a shorter code is one the server rejects.
    const code = toLowerHex(bytes);
    const setItem = storageMethod(host, 'sessionStorage', 'setItem');
    if (setItem === undefined) return undefined;
    try {
      setItem(claimCodeStorageKey(uri, db), code);
    } catch {
      return undefined;
    }
    return code;
  },

  /** The stored code for this target, or `undefined` if absent or malformed. */
  read(host: ClaimCodeHost | undefined, uri: string, db: string): string | undefined {
    const getItem = storageMethod(host, 'sessionStorage', 'getItem');
    if (getItem === undefined) return undefined;
    try {
      const raw = getItem(claimCodeStorageKey(uri, db));
      return isValidClaimCode(raw) ? raw : undefined;
    } catch {
      return undefined;
    }
  },

  /** True iff a re-issuable code is stored — defined as `read(...) !== undefined` so the veto
   *  and the reissue can never disagree. */
  hasUnconsumed(host: ClaimCodeHost | undefined, uri: string, db: string): boolean {
    return claimCode.read(host, uri, db) !== undefined;
  },

  /** Remove the stored code (declining or completing a claim). Silent no-op on an empty
   *  store; does NOT touch the nudge slot. */
  clear(host: ClaimCodeHost | undefined, uri: string, db: string): void {
    const removeItem = storageMethod(host, 'sessionStorage', 'removeItem');
    if (removeItem === undefined) return;
    try {
      removeItem(claimCodeStorageKey(uri, db));
    } catch {
      // Silent degradation — the live connection is unaffected.
    }
  },

  /** Whether this tab has already shown the first-run multi-device nudge. Fails to `false`
   *  (show it) on every lossy path. */
  hasSeenFirstRunNudge(host: ClaimCodeHost | undefined, uri: string, db: string): boolean {
    const getItem = storageMethod(host, 'sessionStorage', 'getItem');
    if (getItem === undefined) return false;
    try {
      return getItem(nudgeStorageKey(uri, db)) === '1';
    } catch {
      return false;
    }
  },

  /** Record that the nudge has been shown. Idempotent; silent on a blocked host. */
  markFirstRunNudgeSeen(host: ClaimCodeHost | undefined, uri: string, db: string): void {
    const setItem = storageMethod(host, 'sessionStorage', 'setItem');
    if (setItem === undefined) return;
    try {
      setItem(nudgeStorageKey(uri, db), '1');
    } catch {
      // Silent degradation — at worst the nudge shows again next tab.
    }
  },
};
