// net/authToken.ts — the reconnect-credential gate.
//
// PURE-ish core for the one decision `connection.ts` must not make inline: which auth
// token (if any) to hand `DbConnection.builder().withToken(...)` on the NEXT build, and
// how to react when the host rejects the one we supplied. The storage HOST is injected
// (never a `globalThis` reach from inside), so every branch — including the ones that can
// only be reached when the browser throws on the storage property access itself — is
// unit-testable in a node environment with no DOM.
//
// Narrowing that host to one storage method and building a target's key are hostAccess.ts's
// stateless helpers, which claimCode.ts and oidc.ts call too. Each answers a bound method, a
// string or nothing, so sharing them joins no failure direction: this module keeps its own
// `try` around every storage call and its own answer when one fails (an anonymous connect).
//
// WHY THIS MODULE EXISTS AT ALL: `connection.ts` is coverage-EXCLUDED (client/vite.config.ts),
// so logic living there is provable only by source-scan — which can pin wiring but never
// behavior. Keeping the state machine here is what makes "the classifier was quietly changed
// to `return true`" a caught bug rather than an invisible one.
//
// SUPPRESS, NEVER CLEAR. The SDK throws `Failed to verify token: <status> <statusText>`
// (`WebSocketTokenError`, built at dist/index.mjs:5219, thrown at :5247) for a transient
// 500/502/503 from the token-verify endpoint as for a genuine 401, and the client counts every
// such rejection alike, whatever its status. So we never delete a stored
// token: once AUTH_REJECT_SUPPRESS_THRESHOLD rejections have accrued SINCE THE LAST SUCCESS
// we merely WITHHOLD it. If the resulting anonymous attempt succeeds, the host is up and
// really did reject us, and `onConnected` overwrites the dead token with the new one — a
// successful connect is the only oracle available for "the host is up and refused US".
// A non-auth failure (an unreachable or flaky host) never advances the counter at all, so
// an outage can never cost the player their identity.

import { resolveConnectionConfig } from './connectionConfig';
import { storageKeys, storageMethod, targetKey } from './hostAccess';
import { readShellDocument, type TargetKind } from './shellDocument';

/**
 * Credential rejections tolerated since the last successful connect before the stored token
 * is withheld. WHY 2 and not 1: the client counts one transient non-2xx from the verify
 * endpoint as it counts a real rejection (see the header), so a threshold of 1 would swap
 * the player's identity on a single server hiccup. WHY not higher: a genuinely dead token
 * repeats deterministically, so each extra rung only delays recovery — at 2 the host-reset
 * loop terminates after the 1 s + 2 s backoff rungs, about 3 s.
 */
export const AUTH_REJECT_SUPPRESS_THRESHOLD = 2;

/**
 * The exact prefix the SDK throws when the host refuses a supplied token
 * (`WebSocketTokenError`, spacetimedb/dist/index.mjs:5219, thrown by `openWebSocket` at :5247). The
 * trailing `': '` is load-bearing:
 * without it, an unrelated message such as `'Failed to verify tokens for the batch'` would
 * classify as a credential rejection. Pinned against SDK drift by the SDK-DRIFT tooth in
 * authToken.test.ts — same exact-string-contract discipline connection.ts already applies
 * to the `'already joined'` reducer error.
 */
const CREDENTIAL_REJECTED_PREFIX = 'Failed to verify token: ';

/** Storage-key namespace. `v1` so a future format change invalidates cleanly instead of
 *  being misread as a valid-but-garbage credential. */
const KEY_PREFIX = 'mr.authToken.v1';

/** Where a target's reconnect token is kept: `'tab'` is the tab's `sessionStorage`; `'device'`
 *  is the origin's `localStorage`, which every page of the browser profile shares and which
 *  outlives the tab. */
export type TokenPersistence = 'tab' | 'device';

/** An object that MAY expose `sessionStorage` and `localStorage`. `globalThis` satisfies it
 *  structurally. Typed `unknown` rather than `Storage` on purpose: parse-don't-validate happens
 *  below, because the property access itself can throw and the value can be any shape. */
export interface TokenStorageHost {
  readonly sessionStorage?: unknown;
  readonly localStorage?: unknown;
}

export interface AuthTokenGate {
  /** The token to hand `.withToken()` for the NEXT build; `undefined` = connect
   *  anonymously. MUST be called fresh per build — a cached value would make suppression
   *  inert and a host-reset reconnect loop permanent. */
  tokenForNextAttempt(): string | undefined;
  /** A build connected: persist this connection's token and reset the rejection state. */
  onConnected(token: string): void;
  /** A build failed: a credential rejection advances the suppression counter; any other
   *  failure is ignored (only a successful connect resets it). */
  onConnectFailed(err: unknown): void;
  /** A friends server's door made this tab an identity: persist its token like a connection's
   *  own, reset the rejection state, and hold the token in memory, where it answers
   *  `tokenForNextAttempt` ahead of the storage area until a build connects with another token
   *  or the page ends. An area that takes no write, or still holds a token the server no longer
   *  knows, then cannot keep an admitted tab out. */
  keepFromDoor(token: string): void;
}

/**
 * True iff `err` is the SDK's token-verification rejection.
 *
 * TOTAL over `unknown` by construction. The SDK normalizes the `ws.onerror` payload with
 * `errorFromEvent(event, …)` before emitting (dist/index.mjs:6343), so a raw DOM `Event` does
 * not reach it — but the guard stays: a throwing accessor or Proxy `get` trap on a foreign
 * error object would still throw a TypeError inside `onConnectError` and take the whole
 * reconnect ladder down with it. (A MID-SESSION socket error closes the socket and surfaces
 * via `onDisconnect` with the error, not `onConnectError` — only pre-connect failures reach
 * the connectError path this classifier serves.)
 */
export function isStoredCredentialRejected(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  try {
    // The READ itself can throw — a throwing accessor or a Proxy `get` trap. Without this
    // catch the throw escapes through `onConnectFailed` into `.onConnectError`, where it
    // would skip `scheduleRebuild()` and silently strand the client with no timer and no
    // further attempts: a permanent, invisible freeze (red-team finding).
    const { message } = err as { message?: unknown };
    return typeof message === 'string' && message.startsWith(CREDENTIAL_REJECTED_PREFIX);
  } catch {
    return false;
  }
}

/**
 * The storage key of a target's reconnect token.
 *
 * Without a fingerprint: two axes, because `uri` is the token's VALIDITY domain (the JWT is
 * verified host-level, so a token minted by one host is refused by another) and `db` its
 * USEFULNESS domain (state is per-database). hostAccess.ts's `targetKey` percent-encodes each
 * segment, which keeps two distinct targets on two distinct keys, and preserves case.
 *
 * With one (a server whose certificate the shell pinned): `spki:<fingerprint>` stands in the
 * uri's place, so the key is the certificate's and the database's and a server that moves to
 * another address keeps its returning players. No uri the resolver accepts spells that segment
 * (each starts `ws://` or `wss://`), so a pinned key is never an unpinned target's.
 */
export function reconnectKey(uri: string, db: string, fingerprint: string | undefined): string {
  return targetKey(KEY_PREFIX, fingerprint === undefined ? uri : `spki:${fingerprint}`, db);
}

/**
 * The fingerprint the reconnect token of `(uri, db)` is keyed on, read from the page's own shell
 * document on `host`; `undefined` keeps the token on `(uri, db)`.
 *
 * A fingerprint counts only where it was enforced: the document says the page runs in the desktop
 * shell (a browser checks no pin, so there the address alone names the server), it names this
 * same `uri` and `db`, and the `uri` is `wss:` (a pin is checked in a TLS handshake). No document,
 * one that throws when read and one the resolver refuses all keep `(uri, db)`. The document was
 * judged for this build when the client started; here it is resolved as a development build
 * would, because only those three fields are read and the answer for an absent document is the
 * same.
 */
function pinnedFingerprint(
  host: TokenStorageHost | undefined,
  uri: string,
  db: string,
): string | undefined {
  if (typeof host !== 'object' || host === null) return undefined;
  try {
    const doc = readShellDocument(host);
    if (doc === undefined) return undefined;
    const target = resolveConnectionConfig(doc, true);
    const pinned =
      target.desktop && target.uri === uri && target.db === db && new URL(uri).protocol === 'wss:';
    return pinned ? target.fingerprint : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Where a target of `kind` keeps its reconnect token. In the desktop shell (`desktop`), a
 * single-player world (`local`) and a friends server (`private`) keep it on the device, so a
 * relaunch resumes the same player. A page in a browser keeps it per tab for every kind: a
 * browser may be anyone's, and the world finds the player's character again by their account. A
 * server we operate (`official`, `test`) keeps it per tab in the shell too.
 */
export function tokenPersistenceFor(kind: TargetKind, desktop: boolean): TokenPersistence {
  switch (kind) {
    case 'local':
    case 'private':
      // `=== true` is the fail-closed side: any other run-time value keeps the token per tab.
      return desktop === true ? 'device' : 'tab';
    case 'official':
    case 'test':
      return 'tab';
    default:
      // A kind added to TARGET_KINDS fails to compile here until it has a case above, and a
      // run-time value outside the type stays per tab.
      kind satisfies never;
      return 'tab';
  }
}

/**
 * Remove every reconnect token from the origin's `localStorage`: each key under `KEY_PREFIX|`,
 * whatever target it names (another world on this origin, another spelling of this uri), where a
 * page that kept tokens on the device left them. It removes no other key (the kind marker's
 * `mr.authKind.v1` prefix included), never reads a value, and returns quietly when the area is
 * blocked or missing. A key whose removal throws does not stop the rest.
 */
export function forgetDeviceTokens(host: TokenStorageHost | undefined): void {
  const keys = storageKeys(host, 'localStorage');
  if (keys === undefined) return;
  const tokenKeys = keys.filter((k) => k.startsWith(`${KEY_PREFIX}|`));
  if (tokenKeys.length === 0) return;
  const removeItem = storageMethod(host, 'localStorage', 'removeItem');
  if (removeItem === undefined) return;
  for (const k of tokenKeys) {
    try {
      removeItem(k);
    } catch {
      // A blocked area holds nothing this page could have read either.
    }
  }
}

/**
 * Build the per-connection-target credential gate.
 *
 * `host` is the object that may expose the two storage areas and the page's shell document, and
 * `persistence` picks the area this gate uses. The token is kept under `reconnectKey` of the
 * target, with the fingerprint of a server the desktop shell pinned (`pinnedFingerprint`) and
 * with none for every other target. It never reads or writes the other area: a blocked area is an
 * anonymous connect, never a fall back to the other one.
 *
 * `'tab'` is `sessionStorage`: the token survives a reload, and a second tab is an independent
 * identity (identity hygiene, and one token per tab bounds the open token-wedge residual).
 * `'device'` is `localStorage`: every page of the shell's profile shares the token, and a later
 * launch resumes it. Pages may share an identity because the server runs its disconnect side
 * effects (the PvP forfeit, the character row's removal) only when the identity's LAST live
 * connection ends. A device-kept token stays readable by every script in the page's origin for
 * as long as it is stored.
 */
export function createAuthTokenGate(
  uri: string,
  db: string,
  host: TokenStorageHost | undefined,
  persistence: TokenPersistence,
): AuthTokenGate {
  const key = reconnectKey(uri, db, pinnedFingerprint(host, uri, db));
  // `=== 'device'` is the fail-closed side: any other value keeps the token per tab.
  const area = persistence === 'device' ? 'localStorage' : 'sessionStorage';
  let rejectionsSinceSuccess = 0;
  let fromDoor: string | undefined;

  /** A credential that is live: the rejection state starts again and the area is written. */
  const persist = (token: string): void => {
    rejectionsSinceSuccess = 0;
    const setItem = storageMethod(host, area, 'setItem');
    if (setItem === undefined) return;
    try {
      setItem(key, token);
    } catch {
      // Quota/private-mode failures degrade silently — the live connection is unaffected,
      // only the resume (on reload, or on the next launch for a device-kept token) is lost.
    }
  };

  return {
    tokenForNextAttempt(): string | undefined {
      if (rejectionsSinceSuccess >= AUTH_REJECT_SUPPRESS_THRESHOLD) return undefined;
      if (fromDoor !== undefined) return fromDoor;
      const getItem = storageMethod(host, area, 'getItem');
      if (getItem === undefined) return undefined;
      try {
        const raw = getItem(key);
        // Parse-don't-validate: only a non-blank string is a credential. Handing `''` to
        // `.withToken()` would make the SDK attempt a verify with an empty bearer token —
        // a guaranteed, permanently self-repeating auth failure.
        if (typeof raw !== 'string' || raw.trim() === '') return undefined;
        return raw;
      } catch {
        return undefined;
      }
    },

    onConnected(token: string): void {
      // Unconditional write: the connection that just succeeded is authoritative about which
      // credential is live. A "write only if empty" variant would strand a dead token forever
      // after the suppressed anonymous reconnect mints a new identity.
      if (token !== fromDoor) fromDoor = undefined;
      persist(token);
    },

    keepFromDoor(token: string): void {
      fromDoor = token;
      persist(token);
    },

    onConnectFailed(err: unknown): void {
      // Count rejections SINCE THE LAST SUCCESS, and reset ONLY on success (in onConnected).
      // A non-auth failure is ignored rather than resetting the counter: resetting made the
      // threshold defeatable by ALTERNATION — a host whose failures interleave
      // rejection/network-error (a load balancer with only some replicas rotated, or a flaky
      // link failing the verify fetch outright) would oscillate 0→1→0→1 forever, never
      // suppress, and re-supply a dead token indefinitely (red-team finding).
      // Counting since-last-success is strictly stronger AND still safe for the case the
      // reset was protecting: a pure network outage produces no classified rejections at
      // all, so the counter never advances and the stored token is never withheld.
      if (isStoredCredentialRejected(err)) rejectionsSinceSuccess += 1;
    },
  };
}

// ---------------------------------------------------------------------------
// The auth-KIND marker.
//
// Kept per tab, in `sessionStorage`, for every target: the gate's `persistence`
// moves the anonymous token only, never this marker.
//
// WHY A MARKER EXISTS AT ALL. The SDK echoes the credential we supplied back to
// `onConnect`'s third argument: `spacetimedb/dist/index.mjs:6214` sets
// `this.token` from `.withToken(...)` at construction, and `:7059-7060` adopts
// the host's own token ONLY `if (!this.token && …)`. So once an account (OIDC)
// JWT is ever supplied, the UNCONDITIONAL `auth.onConnected(token)` in
// connection.ts would persist it into the ANONYMOUS token slot — the slot
// `tokenForNextAttempt()` hands straight back to `.withToken()` on the next
// build. A short-lived account JWT replayed past its `exp` is D8's exact
// forbidden case. The marker is the discriminator that lets connection.ts
// refuse that write. It is deliberately landing AHEAD of the account path, so
// the hole cannot be opened by accident when that path arrives.
//
// The marker records INTENT, never FACT: it says which credential class this
// tab believes it holds, not what the server concluded. Once the client subscribes
// the `my_account` view, THAT is authoritative and this is a hint.
// ---------------------------------------------------------------------------

/** Which credential class the stored token belongs to. */
export type AuthKind = 'anon' | 'account';

/**
 * Namespace for the kind marker. Deliberately NOT `'mr.authToken.v1.kind'` (the
 * spec's illustrative name): that string is a SUPERSTRING of `KEY_PREFIX`, so
 * key-space disjointness would rest on a subtle argument about which character
 * follows the shared 15-byte head. Here neither prefix is a prefix of the other,
 * so a collision — which would overwrite a player's reconnect token with the
 * literal `"account"`, then feed THAT to `.withToken()` — is impossible by
 * construction rather than by proof.
 */
export const AUTH_KIND_KEY_PREFIX = 'mr.authKind.v1';

/** Per-target marker key. Same two-axis, per-segment-percent-encoded (hence
 *  injective) derivation as `storageKey` above, over the new namespace — the
 *  marker must be scoped to exactly the target whose token it describes. */
export function authKindStorageKey(uri: string, db: string): string {
  return targetKey(AUTH_KIND_KEY_PREFIX, uri, db);
}

/**
 * The credential class recorded for this target, or `'anon'` if none is.
 *
 * FAILS TO `'anon'` on every absent/blocked/corrupt path — missing key, blank
 * or non-string value, an unrecognised string, a hostile host, a throwing
 * storage accessor. Two reasons this is the safe direction and not merely the
 * lenient one: (1) every tab in existence today has no marker, so failing to
 * `'account'` would break every existing anonymous reconnect the moment storage
 * is blocked, turning a private-mode quirk into total loss of the reconnect
 * feature; (2) `'anon'` IS today's behaviour, so the fail path is a no-op
 * rather than a new one.
 *
 * Match is EXACT — `' account '` and `'ACCOUNT'` are not `'account'`. Same
 * exact-string discipline connection.ts applies to `'already joined'`: a
 * trimming/case-folding read is a second, divergent copy of a value contract.
 */
export function readAuthKind(
  host: TokenStorageHost | undefined,
  uri: string,
  db: string,
): AuthKind {
  const getItem = storageMethod(host, 'sessionStorage', 'getItem');
  if (getItem === undefined) return 'anon';
  try {
    return getItem(authKindStorageKey(uri, db)) === 'account' ? 'account' : 'anon';
  } catch {
    return 'anon';
  }
}

/**
 * Record the credential class for this target. Degrades silently on quota /
 * private-mode / blocked-storage failures, exactly as `onConnected` does.
 *
 * LIVE CONSUMERS (the marker is a complete read/write pair):
 * the read side is `wasEverAuthenticated` below (the AUTH-44 attempt gate, which
 * decides only whether a tab may call Better Auth on reconnect), and connection.ts's
 * provenance guard on `credential.kind`. That guard reads the credential this build
 * resolved IN MEMORY, never a storage re-read — the marker is a hint about intent,
 * not the security discriminator. `writeAuthKind` records the class
 * the connection just established; its behaviour below is unchanged.
 */
export function writeAuthKind(
  host: TokenStorageHost | undefined,
  uri: string,
  db: string,
  kind: AuthKind,
): void {
  const setItem = storageMethod(host, 'sessionStorage', 'setItem');
  if (setItem === undefined) return;
  try {
    setItem(authKindStorageKey(uri, db), kind);
  } catch {
    // Same silent degradation as onConnected: the live connection is
    // unaffected, only the marker's durability is lost.
  }
}

/**
 * The ATTEMPT-GATING half of the marker (AUTH-44): true iff this target's marker slot
 * holds exactly `'account'`. A tab for which this is `false` — never authenticated, no
 * OIDC return leg, `continueAnonymously()` not invoked — makes ZERO calls to the Better
 * Auth token endpoint on connect/reconnect.
 *
 * Delegates to `readAuthKind` (its SINGLE call site — G14(ii)) rather than reading storage
 * itself: one marker, one meaning. It must never decide which token `.withToken()` receives
 * — that is the in-memory provenance of the resolved credential.
 *
 * Fails to `false` on every absent/blocked/corrupt path, for `readAuthKind`'s exact reason:
 * a lost marker means "no evidence this tab ever authenticated", so
 * the gate stays SHUT and the tab connects anonymously — today's behaviour. Failing OPEN
 * would call Better Auth on every reconnect of every private-mode tab, forever.
 */
export function wasEverAuthenticated(
  host: TokenStorageHost | undefined,
  uri: string,
  db: string,
): boolean {
  return readAuthKind(host, uri, db) === 'account';
}
