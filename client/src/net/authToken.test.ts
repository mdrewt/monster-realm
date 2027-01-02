// net/authToken.test.ts — stored-credential auth-token gate.
//
// SOURCE OF TRUTH: nh4 EARS criteria — persistence, key scoping,
// the "Failed to verify token: " rejection classifier, the consecutive-rejection
// suppression state machine, and the playtest-wipe-does-NOT-invalidate-
// the-token corrected semantics.
//
// This is a PURE unit test over an INJECTED fake `TokenStorageHost` — it never touches
// a real `sessionStorage` / DOM. The gate's storage side effects (SecurityError when a
// browser blocks cookies/storage, QuotaExceededError in Safari private mode, a stale
// non-string value left by a prior schema) are exactly the kind of environment-dependent
// failure that must degrade SILENTLY so a storage quirk can never break the connection —
// a fake host lets every one of those edges be forced deterministically, which a real
// DOM/jsdom environment cannot do on demand.
//
// NOTE: no `new RegExp(...)` anywhere (Semgrep-banned repo-wide) — the classifier's
// prefix check is asserted here via literal string construction only.

import * as fc from 'fast-check';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AUTH_REJECT_SUPPRESS_THRESHOLD,
  createAuthTokenGate,
  forgetDeviceTokens,
  isStoredCredentialRejected,
  reconnectKey,
  type TokenPersistence,
  type TokenStorageHost,
  tokenPersistenceFor,
} from './authToken';
import { SHELL_CONFIG_GLOBAL, TARGET_KINDS, type TargetKind } from './shellDocument';

// ---------------------------------------------------------------------------
// Fake storage host — deterministic in-memory stand-in for `Window.sessionStorage`.
// ---------------------------------------------------------------------------

interface StorageCall {
  readonly op: 'getItem' | 'setItem';
  readonly key: string;
  readonly value?: string;
}

class FakeSessionStorage {
  private readonly store = new Map<string, string>();
  readonly calls: StorageCall[] = [];

  getItem(key: string): string | null {
    this.calls.push({ op: 'getItem', key });
    return this.store.has(key) ? (this.store.get(key) as string) : null;
  }

  setItem(key: string, value: string): void {
    this.calls.push({ op: 'setItem', key, value });
    this.store.set(key, value);
  }

  has(key: string): boolean {
    return this.store.has(key);
  }

  get size(): number {
    return this.store.size;
  }
}

/** A `sessionStorage.setItem` that always throws — Safari private-mode QuotaExceededError. */
class ThrowingSetStorage {
  getItem(): string | null {
    return null;
  }
  setItem(): void {
    throw new Error('QuotaExceededError');
  }
}

/** A `sessionStorage.getItem` that always throws — corrupted/hostile storage backend. */
class ThrowingGetStorage {
  getItem(): string {
    throw new Error('boom');
  }
  setItem(): void {}
}

function hostWithStorage(sessionStorage: unknown): TokenStorageHost {
  return { sessionStorage };
}

/** A minimal fake `sessionStorage` whose `getItem` returns a fixed raw value verbatim. */
function storageReturning(raw: unknown): TokenStorageHost {
  return {
    sessionStorage: {
      getItem: () => raw,
      setItem: () => {},
    },
  };
}

const AUTH_ERR = new Error('Failed to verify token: Unauthorized');

// ---------------------------------------------------------------------------
// Threshold VALUE — every other test in this file derives its loop count from the
// imported constant, so only THIS test hardcodes the number the spec actually mandates.
// ---------------------------------------------------------------------------

describe('AUTH_REJECT_SUPPRESS_THRESHOLD', () => {
  it('is exactly 2 (kills an exported 1, which would swap the player identity on a single transient 5xx, and kills a large value, which would outlive the ~3s ADR-0085 1s+2s backoff window)', () => {
    // WRONG IMPL KILLED: every OTHER test in this file derives its loop count from
    // `AUTH_REJECT_SUPPRESS_THRESHOLD` itself (`AUTH_REJECT_SUPPRESS_THRESHOLD - 1`,
    // `for (i = 0; i < AUTH_REJECT_SUPPRESS_THRESHOLD; ...)`), so an implementation
    // exporting 1 or 50 passes all 26 other tests in this suite. This is the ONLY
    // hardcoded pin of the value.
    //
    // WHY 2, not 1: the SDK throws "Failed to verify token: <status> <statusText>" for a
    // transient 500/502/503 gateway error just as for a genuine 401 (see the SDK-DRIFT
    // test below), and the client counts every such rejection alike, whatever the status —
    // suppressing on a single rejection would swap the
    // player's identity on a mere gateway blip, not just a real credential rejection.
    // WHY 2, not large: the suppression window is meant to resolve inside the
    // existing ADR-0085 backoff ladder's first couple of rungs (1s + 2s ≈ 3s); a
    // threshold stretched far past that lets the client sit in an unrecoverable
    // reconnect loop long after a human would notice something is wrong.
    expect(AUTH_REJECT_SUPPRESS_THRESHOLD).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// Persistence
// ---------------------------------------------------------------------------

describe('createAuthTokenGate: persistence', () => {
  it('onConnected writes the token under a key containing mr.authToken.v1 (kills a no-op onConnected)', () => {
    const storage = new FakeSessionStorage();
    const gate = createAuthTokenGate('ws://127.0.0.1:3000', 'db', hostWithStorage(storage), 'tab');
    gate.onConnected('tok-A');
    const setCall = storage.calls.find((c) => c.op === 'setItem');
    expect(setCall).toBeDefined();
    expect(setCall?.key.indexOf('mr.authToken.v1')).toBeGreaterThanOrEqual(0);
    expect(setCall?.value).toBe('tok-A');
  });

  it('round-trip: onConnected then tokenForNextAttempt returns the same token (kills an always-undefined read)', () => {
    const gate = createAuthTokenGate(
      'ws://127.0.0.1:3000',
      'db',
      hostWithStorage(new FakeSessionStorage()),
      'tab',
    );
    gate.onConnected('tok-A');
    expect(gate.tokenForNextAttempt()).toBe('tok-A');
  });

  it('a second onConnected replaces the stored token (kills a write-only-if-empty impl that strands a dead token)', () => {
    const gate = createAuthTokenGate(
      'ws://127.0.0.1:3000',
      'db',
      hostWithStorage(new FakeSessionStorage()),
      'tab',
    );
    gate.onConnected('tok-A');
    gate.onConnected('tok-B');
    expect(gate.tokenForNextAttempt()).toBe('tok-B');
  });

  it('an empty store returns undefined from tokenForNextAttempt (kills a hardcoded return)', () => {
    const gate = createAuthTokenGate(
      'ws://127.0.0.1:3000',
      'db',
      hostWithStorage(new FakeSessionStorage()),
      'tab',
    );
    expect(gate.tokenForNextAttempt()).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Supply + key scoping
// ---------------------------------------------------------------------------

describe('createAuthTokenGate: key scoping by uri + db', () => {
  it('two gates differing ONLY in uri do not see each other token (kills a key derived from db alone)', () => {
    const storage = new FakeSessionStorage();
    const host = hostWithStorage(storage);
    const gateA = createAuthTokenGate('ws://127.0.0.1:3000', 'same-db', host, 'tab');
    const gateB = createAuthTokenGate('ws://127.0.0.1:3001', 'same-db', host, 'tab');
    gateA.onConnected('tok-A');
    expect(gateB.tokenForNextAttempt()).toBeUndefined();
    expect(gateA.tokenForNextAttempt()).toBe('tok-A');
  });

  it('two gates differing ONLY in db do not see each other token (kills a key derived from uri alone)', () => {
    const storage = new FakeSessionStorage();
    const host = hostWithStorage(storage);
    const gateA = createAuthTokenGate('same-uri', 'db-A', host, 'tab');
    const gateB = createAuthTokenGate('same-uri', 'db-B', host, 'tab');
    gateA.onConnected('tok-A');
    expect(gateB.tokenForNextAttempt()).toBeUndefined();
    expect(gateA.tokenForNextAttempt()).toBe('tok-A');
  });

  it('key derivation is injective across the uri|db split (kills naive concatenation without encodeURIComponent)', () => {
    // 'a|b' + 'c'  vs  'a' + 'b|c' — a naive `${uri}|${db}` concat collides on both keys;
    // encodeURIComponent-ing each component before joining must keep them distinct.
    const storage = new FakeSessionStorage();
    const host = hostWithStorage(storage);
    const gate1 = createAuthTokenGate('a|b', 'c', host, 'tab');
    const gate2 = createAuthTokenGate('a', 'b|c', host, 'tab');
    gate1.onConnected('tok-1');
    gate2.onConnected('tok-2');
    expect(gate1.tokenForNextAttempt()).toBe('tok-1');
    expect(gate2.tokenForNextAttempt()).toBe('tok-2');
  });

  it('non-string/empty stored values yield undefined (kills passing "" to .withToken(), a permanent auth-fail loop)', () => {
    const emptyGate = createAuthTokenGate(
      'ws://127.0.0.1:3000',
      'db',
      hostWithStorage(new FakeSessionStorage()),
      'tab',
    );
    emptyGate.onConnected('');
    expect(emptyGate.tokenForNextAttempt()).toBeUndefined();

    const whitespaceGate = createAuthTokenGate(
      'ws://127.0.0.1:3000',
      'db',
      hostWithStorage(new FakeSessionStorage()),
      'tab',
    );
    whitespaceGate.onConnected('   ');
    expect(whitespaceGate.tokenForNextAttempt()).toBeUndefined();

    const nullGate = createAuthTokenGate(
      'ws://127.0.0.1:3000',
      'db',
      storageReturning(null),
      'tab',
    );
    expect(nullGate.tokenForNextAttempt()).toBeUndefined();

    const numberGate = createAuthTokenGate(
      'ws://127.0.0.1:3000',
      'db',
      storageReturning(42),
      'tab',
    );
    expect(numberGate.tokenForNextAttempt()).toBeUndefined();
  });

  it('a stored token with dots/dashes round-trips VERBATIM (kills an impl that mangles/trims the returned credential)', () => {
    const gate = createAuthTokenGate(
      'ws://127.0.0.1:3000',
      'db',
      hostWithStorage(new FakeSessionStorage()),
      'tab',
    );
    gate.onConnected('abc.def-ghi');
    expect(gate.tokenForNextAttempt()).toBe('abc.def-ghi');
  });
});

// ---------------------------------------------------------------------------
// Classifier: isStoredCredentialRejected
// ---------------------------------------------------------------------------

describe('isStoredCredentialRejected', () => {
  it('TRUE for "Failed to verify token: ..." messages (kills an always-false classifier that hangs reconnect forever)', () => {
    expect(isStoredCredentialRejected(new Error('Failed to verify token: Unauthorized'))).toBe(
      true,
    );
    expect(isStoredCredentialRejected(new Error('Failed to verify token: Forbidden'))).toBe(true);
  });

  it('TRUE for the HTTP/2 empty-statusText shape "Failed to verify token: " (spec-mandated)', () => {
    expect(isStoredCredentialRejected(new Error('Failed to verify token: '))).toBe(true);
  });

  it('FALSE for a message missing the ": " delimiter (kills a delimiter-less prefix or includes("verify token") impl)', () => {
    expect(isStoredCredentialRejected(new Error('Failed to verify tokens for the batch'))).toBe(
      false,
    );
  });

  it('FALSE for a message that contains the full prefix but NOT at index 0 (kills a full-prefix `includes(...)` variant that survives the "batch" negative above)', () => {
    // The only current negative, 'Failed to verify tokens for the batch', returns
    // false under BOTH `startsWith` and `includes('Failed to verify token: ')` — so an
    // `err.message.includes('Failed to verify token: ')` implementation (instead of
    // the spec-mandated `startsWith`) would survive it. This message embeds the exact
    // prefix substring starting at index 7, not index 0: an `includes` implementation
    // wrongly returns true and misclassifies an unrelated wrapped/nested error as a
    // credential rejection, wrongly advancing the suppression counter.
    expect(isStoredCredentialRejected(new Error('Warning: Failed to verify token: nested'))).toBe(
      false,
    );
  });

  it('FALSE for unrelated errors and a DOM-Event-like plain object (the real ws.onerror shape on a wifi blip)', () => {
    expect(isStoredCredentialRejected(new Error(''))).toBe(false);
    expect(
      isStoredCredentialRejected(new Error('NetworkError when attempting to fetch resource.')),
    ).toBe(false);
    expect(isStoredCredentialRejected({ type: 'error' })).toBe(false);
  });

  it('total over hostile input: never throws, always false (kills an unguarded err.message.startsWith(...))', () => {
    const hostileInputs: unknown[] = [
      undefined,
      null,
      { message: 42 },
      { message: null },
      'a bare string',
    ];
    for (const input of hostileInputs) {
      expect(() => isStoredCredentialRejected(input)).not.toThrow();
      expect(isStoredCredentialRejected(input)).toBe(false);
    }
  });

  it('an object whose `message` getter throws: FALSE, does not throw (kills the mutant that removes the try/catch around the message read, which re-throws and permanently strands the reconnect ladder)', () => {
    // A throwing accessor is exactly what a hostile/malformed error-like object can present.
    // Without the try/catch, `const { message } = err as { message?: unknown }` throws
    // synchronously; that throw would escape through `onConnectFailed` into connection.ts's
    // `.onConnectError` callback, where it skips `scheduleRebuild()` — leaving the client
    // with no pending timer and no further reconnect attempts: a permanent, silent freeze
    // recoverable only by reload.
    const throwingGetterErr: unknown = {};
    Object.defineProperty(throwingGetterErr, 'message', {
      get() {
        throw new Error('boom');
      },
    });
    expect(() => isStoredCredentialRejected(throwingGetterErr)).not.toThrow();
    expect(isStoredCredentialRejected(throwingGetterErr)).toBe(false);
  });

  it('a Proxy whose `get` trap throws: FALSE, does not throw (same mutant as the throwing-getter case, via a different hostile shape)', () => {
    const throwingProxyErr: unknown = new Proxy(
      {},
      {
        get() {
          throw new Error('boom');
        },
      },
    );
    expect(() => isStoredCredentialRejected(throwingProxyErr)).not.toThrow();
    expect(isStoredCredentialRejected(throwingProxyErr)).toBe(false);
  });

  it('gate.onConnectFailed does not throw for either hostile shape — this is the call that actually sits on the reconnect path (kills the same try/catch-removal mutant one hop closer to the real integration point)', () => {
    const throwingGetterErr: unknown = {};
    Object.defineProperty(throwingGetterErr, 'message', {
      get() {
        throw new Error('boom');
      },
    });
    const throwingProxyErr: unknown = new Proxy(
      {},
      {
        get() {
          throw new Error('boom');
        },
      },
    );
    const gate = createAuthTokenGate(
      'ws://127.0.0.1:3000',
      'db',
      hostWithStorage(new FakeSessionStorage()),
      'tab',
    );
    expect(() => gate.onConnectFailed(throwingGetterErr)).not.toThrow();
    expect(() => gate.onConnectFailed(throwingProxyErr)).not.toThrow();
  });
});

describe('SDK-DRIFT (nh4): the spacetimedb SDK still throws the exact token-rejection message string', () => {
  it('BITES: dist/index.mjs contains the literal substring "Failed to verify token: ${status} ${statusText}"', () => {
    // it is the contract isStoredCredentialRejected above depends on, read from the installed
    // SDK itself.
    //
    // WRONG IMPL KILLED: an SDK bump that changes this message's wording (e.g. adding
    // punctuation, changing "verify" to "validate", or dropping the status or statusText
    // interpolation) would silently disarm isStoredCredentialRejected in
    // authToken.ts, restoring the infinite-reconnect-loop failure mode with EVERY
    // OTHER classifier test still green (they feed hand-written messages). This is
    // the only test that reads the SDK's own source.
    const sdkPath = path.join(
      path.dirname(fileURLToPath(import.meta.url)),
      '..',
      '..',
      'node_modules',
      'spacetimedb',
      'dist',
      'index.mjs',
    );
    let sdkSrc: string;
    try {
      sdkSrc = readFileSync(sdkPath, 'utf8');
    } catch (err) {
      // Fail loud — never let a missing/relocated SDK file pass this gate vacuously.
      throw new Error(
        'spacetimedb SDK dist/index.mjs could not be read at expected path: ' +
          sdkPath +
          ' — ' +
          String(err),
      );
    }
    const needle = 'Failed to verify token: ${status} ${statusText}';
    expect(
      sdkSrc.includes(needle),
      'spacetimedb dist/index.mjs must contain the literal substring ' +
        `"${needle}" — if this fails, the SDK has drifted and ` +
        'isStoredCredentialRejected() in authToken.ts is silently disarmed',
    ).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Suppression state machine — the heart of the slice
// ---------------------------------------------------------------------------

describe('createAuthTokenGate: consecutive-rejection suppression', () => {
  it('below threshold the token is still supplied (kills a suppress-on-first-rejection impl)', () => {
    // The SDK throws "Failed to verify token: <status> <statusText>" for transient 500/502/503
    // gateway errors, not only 401, and the client counts every such rejection alike —
    // dropping identity on ONE rejection would be wrong.
    const gate = createAuthTokenGate(
      'ws://127.0.0.1:3000',
      'db',
      hostWithStorage(new FakeSessionStorage()),
      'tab',
    );
    gate.onConnected('tok-A');
    for (let i = 0; i < AUTH_REJECT_SUPPRESS_THRESHOLD - 1; i += 1) {
      gate.onConnectFailed(AUTH_ERR);
    }
    expect(gate.tokenForNextAttempt()).toBe('tok-A');
  });

  it('at threshold the token is withheld — but remains in storage (kills a never-suppress AND a delete-on-reject impl)', () => {
    const storage = new FakeSessionStorage();
    const gate = createAuthTokenGate('ws://127.0.0.1:3000', 'db', hostWithStorage(storage), 'tab');
    gate.onConnected('tok-A');
    for (let i = 0; i < AUTH_REJECT_SUPPRESS_THRESHOLD; i += 1) {
      gate.onConnectFailed(AUTH_ERR);
    }
    expect(gate.tokenForNextAttempt()).toBeUndefined();
    // Suppression, not deletion: the underlying store still holds the token.
    const setCall = storage.calls.find((c) => c.op === 'setItem');
    expect(setCall).toBeDefined();
    expect(storage.has(setCall?.key as string)).toBe(true);
  });

  it('a non-auth failure does NOT reset the counter — it is simply ignored (kills the reset-on-non-auth variant, which alternation defeats)', () => {
    // WRONG IMPL KILLED: the OLD (defective) design reset `rejectionsSinceSuccess` to 0 on
    // ANY non-classified error. That made the counter defeatable by alternation: a host
    // whose failures interleave rejection/network-error (a load balancer where only some
    // replicas rotated the signing key; a flaky link that fails the verify fetch outright)
    // oscillates the counter 0->1->0->1 forever, NEVER reaches the threshold, and the client
    // re-supplies a dead token indefinitely — the exact unrecoverable loop ADR-0150 exists to
    // prevent. Under the CORRECTED design, a non-auth failure neither advances nor resets:
    // it is inert. So with THRESHOLD-1 auth rejections already accrued, one interleaved
    // network error changes nothing, and the very next auth rejection reaches the threshold.
    const gate = createAuthTokenGate(
      'ws://127.0.0.1:3000',
      'db',
      hostWithStorage(new FakeSessionStorage()),
      'tab',
    );
    gate.onConnected('tok-A');
    for (let i = 0; i < AUTH_REJECT_SUPPRESS_THRESHOLD - 1; i += 1) {
      gate.onConnectFailed(AUTH_ERR);
    }
    gate.onConnectFailed(new Error('NetworkError when attempting to fetch resource.'));
    gate.onConnectFailed(AUTH_ERR);
    // The network error did NOT reset anything: this last AUTH_ERR is the THRESHOLD-th
    // classified rejection since the last success, so the token is now withheld.
    expect(gate.tokenForNextAttempt()).toBeUndefined();
  });

  it('a pure outage never suppresses: unbroken non-auth failures never advance the counter (the single most important safety property in the module)', () => {
    // An unreachable host must never cost the player their identity. Looping WELL past the
    // threshold with ONLY network errors (no classified credential rejection ever occurs)
    // must never withhold the stored token.
    const gate = createAuthTokenGate(
      'ws://127.0.0.1:3000',
      'db',
      hostWithStorage(new FakeSessionStorage()),
      'tab',
    );
    gate.onConnected('tok-A');
    for (let i = 0; i < 3 * AUTH_REJECT_SUPPRESS_THRESHOLD; i += 1) {
      gate.onConnectFailed(new Error('NetworkError when attempting to fetch resource.'));
      expect(gate.tokenForNextAttempt()).toBe('tok-A');
    }
  });

  it('alternation still reaches the threshold: exactly AUTH_REJECT_SUPPRESS_THRESHOLD auth rejections withhold the token, regardless of how many non-auth errors are interleaved (direct regression test for the red-team finding)', () => {
    const gate = createAuthTokenGate(
      'ws://127.0.0.1:3000',
      'db',
      hostWithStorage(new FakeSessionStorage()),
      'tab',
    );
    gate.onConnected('tok-A');
    let authRejections = 0;
    let toggle = false;
    while (authRejections < AUTH_REJECT_SUPPRESS_THRESHOLD) {
      if (toggle) {
        gate.onConnectFailed(new Error('NetworkError when attempting to fetch resource.'));
      } else {
        gate.onConnectFailed(AUTH_ERR);
        authRejections += 1;
      }
      toggle = !toggle;
    }
    expect(gate.tokenForNextAttempt()).toBeUndefined();
  });

  it('recovery: onConnected resets the counter AND persists the new token (kills a permanently-latched suppression impl)', () => {
    const gate = createAuthTokenGate(
      'ws://127.0.0.1:3000',
      'db',
      hostWithStorage(new FakeSessionStorage()),
      'tab',
    );
    gate.onConnected('tok-OLD');
    for (let i = 0; i < AUTH_REJECT_SUPPRESS_THRESHOLD; i += 1) {
      gate.onConnectFailed(AUTH_ERR);
    }
    expect(gate.tokenForNextAttempt()).toBeUndefined();
    gate.onConnected('tok-NEW');
    expect(gate.tokenForNextAttempt()).toBe('tok-NEW');
  });

  it('nh4-4 host-reset scenario: the suppression loop TERMINATES, then a fresh onConnected supplies the new token', () => {
    const gate = createAuthTokenGate(
      'ws://127.0.0.1:3000',
      'db',
      hostWithStorage(new FakeSessionStorage()),
      'tab',
    );
    gate.onConnected('tok-OLD');
    for (let i = 0; i < AUTH_REJECT_SUPPRESS_THRESHOLD; i += 1) {
      // Each retry up to the threshold still reads the OLD stored token before it fails.
      expect(gate.tokenForNextAttempt()).toBe('tok-OLD');
      gate.onConnectFailed(AUTH_ERR);
    }
    // The next build connects anonymously — the loop is broken, not stuck forever.
    expect(gate.tokenForNextAttempt()).toBeUndefined();
    gate.onConnected('tok-NEW');
    expect(gate.tokenForNextAttempt()).toBe('tok-NEW');
  });

  it('nh4-4 post-wipe scenario: a playtest-wipe does NOT invalidate the token — successful reconnect never suppresses', () => {
    // A `playtest-wipe` (--delete-data) clears one DATABASE's rows; it does not revoke the
    // host-level JWT the client already holds. The server's `joinGame` reducer is
    // UNCONDITIONAL and its `!has_monsters` gate re-grants a starter monster on the very
    // next connect for that (now row-less) identity — so a successful reconnect with the
    // SAME token after a wipe is the correct, expected path, and no client-side token clear
    // belongs here. Modeled by: no `onConnectFailed` call at all — the JWT itself was never
    // rejected — just a repeat `onConnected` with the identical token.
    const gate = createAuthTokenGate(
      'ws://127.0.0.1:3000',
      'db',
      hostWithStorage(new FakeSessionStorage()),
      'tab',
    );
    gate.onConnected('tok-SAME');
    gate.onConnected('tok-SAME');
    expect(gate.tokenForNextAttempt()).toBe('tok-SAME');
  });
});

// ---------------------------------------------------------------------------
// Storage degradation — must never break the connection
// ---------------------------------------------------------------------------

describe('createAuthTokenGate: storage degrades silently, never throws', () => {
  it('host is undefined: tokenForNextAttempt is undefined, onConnected does not throw', () => {
    const gate = createAuthTokenGate('ws://127.0.0.1:3000', 'db', undefined, 'tab');
    expect(gate.tokenForNextAttempt()).toBeUndefined();
    expect(() => gate.onConnected('t')).not.toThrow();
  });

  it('host is {} (no sessionStorage): same silent degradation', () => {
    const gate = createAuthTokenGate('ws://127.0.0.1:3000', 'db', {}, 'tab');
    expect(gate.tokenForNextAttempt()).toBeUndefined();
    expect(() => gate.onConnected('t')).not.toThrow();
  });

  it('host.sessionStorage is a getter that throws (SecurityError, cookies blocked): silent degradation', () => {
    const host: TokenStorageHost = {};
    Object.defineProperty(host, 'sessionStorage', {
      get() {
        throw new Error('SecurityError');
      },
    });
    const gate = createAuthTokenGate('ws://127.0.0.1:3000', 'db', host, 'tab');
    expect(gate.tokenForNextAttempt()).toBeUndefined();
    expect(() => gate.onConnected('t')).not.toThrow();
  });

  it('sessionStorage present but getItem/setItem are not functions: silent degradation', () => {
    const gate = createAuthTokenGate(
      'ws://127.0.0.1:3000',
      'db',
      hostWithStorage({ getItem: 'nope', setItem: 'nope' }),
      'tab',
    );
    expect(gate.tokenForNextAttempt()).toBeUndefined();
    expect(() => gate.onConnected('t')).not.toThrow();
  });

  it('setItem throws (Safari private-mode QuotaExceededError): onConnected does not throw', () => {
    const gate = createAuthTokenGate(
      'ws://127.0.0.1:3000',
      'db',
      hostWithStorage(new ThrowingSetStorage()),
      'tab',
    );
    expect(() => gate.onConnected('t')).not.toThrow();
  });

  it('getItem throws: tokenForNextAttempt returns undefined and does not throw', () => {
    const gate = createAuthTokenGate(
      'ws://127.0.0.1:3000',
      'db',
      hostWithStorage(new ThrowingGetStorage()),
      'tab',
    );
    expect(() => gate.tokenForNextAttempt()).not.toThrow();
    expect(gate.tokenForNextAttempt()).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Per-attempt re-read — every OTHER test above uses a single gate instance and never
// mutates storage externally, so a closure-caching implementation (one that only
// updates a remembered token inside onConnected, instead of re-reading storage on
// every tokenForNextAttempt() call) is otherwise indistinguishable from a compliant
// one. That distinction is load-bearing: a fresh per-attempt read is what lets a
// suppressed-then-recovered state observe the right value.
// ---------------------------------------------------------------------------

describe('createAuthTokenGate: re-reads storage on every attempt (not closure-cached)', () => {
  it('external mutation of storage is observed by the very next tokenForNextAttempt() call (kills a closure-cached token updated only inside onConnected)', () => {
    const storage = new FakeSessionStorage();
    const gate = createAuthTokenGate('ws://127.0.0.1:3000', 'db', hostWithStorage(storage), 'tab');
    gate.onConnected('tok-A');
    expect(gate.tokenForNextAttempt()).toBe('tok-A');

    // Mutate the underlying fake storage DIRECTLY, bypassing the gate entirely — no
    // gate.onConnected() call happens here. A closure-caching implementation would
    // still return the stale 'tok-A' below.
    const setCall = storage.calls.find((c) => c.op === 'setItem');
    const key = setCall?.key as string;
    storage.setItem(key, 'tok-EXTERNAL');

    expect(gate.tokenForNextAttempt()).toBe('tok-EXTERNAL');
  });

  it('tokenForNextAttempt() calls storage.getItem EACH time (kills a memoized read after the first call)', () => {
    const storage = new FakeSessionStorage();
    const gate = createAuthTokenGate('ws://127.0.0.1:3000', 'db', hostWithStorage(storage), 'tab');
    gate.onConnected('tok-A');
    const getCallsBefore = storage.calls.filter((c) => c.op === 'getItem').length;
    gate.tokenForNextAttempt();
    gate.tokenForNextAttempt();
    const getCallsAfter = storage.calls.filter((c) => c.op === 'getItem').length;
    expect(
      getCallsAfter - getCallsBefore,
      'two consecutive tokenForNextAttempt() calls must each issue a fresh storage.getItem ' +
        '— a memoized/cached read would issue fewer than 2 additional getItem calls here',
    ).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// sessionStorage, never localStorage — ADR-0150 D3.
// ---------------------------------------------------------------------------

describe('createAuthTokenGate in tab mode: reads/writes sessionStorage only, never localStorage', () => {
  it('a host exposing ONLY localStorage (no sessionStorage at all) is never touched: tokenForNextAttempt is undefined, onConnected writes nothing, neither throws', () => {
    // WRONG IMPL KILLED: an implementation that reads/writes `host.localStorage`
    // instead of (or as a fallback for) `host.sessionStorage`. ADR-0150 D3: the token
    // MUST be per-tab (sessionStorage) — the server's `on_disconnect` handler keys on
    // identity alone with no live-connection check, so an origin-shared
    // (localStorage) token would let closing a SECOND tab forfeit the FIRST tab's
    // still-live PvP battle and delete its character row.
    const localFake = new FakeSessionStorage();
    // This cast models a browser-like host object that exposes only `localStorage`
    // and has NO `sessionStorage` property at all. `TokenStorageHost.sessionStorage`
    // is optional, so omitting it entirely is a valid shape of that type; the bridge
    // through `unknown` is only needed to attach the extra `localStorage` property
    // without reaching for `any`.
    const host = { localStorage: localFake } as unknown as TokenStorageHost;

    const gate = createAuthTokenGate('ws://127.0.0.1:3000', 'db', host, 'tab');
    expect(gate.tokenForNextAttempt()).toBeUndefined();
    expect(() => gate.onConnected('t')).not.toThrow();
    expect(localFake.calls.some((c) => c.op === 'setItem')).toBe(false);
    expect(localFake.size).toBe(0);
  });
});

// ===========================================================================
// M21b — the auth-KIND marker (spec EARS AUTH-31).
//
// EARS COVERED HERE
//   AUTH-31  — the marker is a NEW, structurally DISJOINT sessionStorage seam:
//              nothing it does can perturb the existing token slot, and every
//              corrupt/blocked-storage path fails to `'anon'` (i.e. to exactly
//              today's behaviour) rather than to `'account'`.
//
// STILL A PURE NODE UNIT TEST — every storage host is injected, exactly as the
// 27 pre-existing tests above do. No DOM, no jsdom, no real sessionStorage.
//
// NO `new RegExp(...)` anywhere (Semgrep `detect-non-literal-regexp`, banned
// repo-wide) — string comparison / indexOf / startsWith only.
// ===========================================================================

// A late, second import block. Precedent: client/src/prediction/heldKeys.test.ts:394-397
// does exactly this for its appended integration section. Biome sorts imports WITHIN a
// contiguous chunk and never moves them across intervening statements, so this import
// stays here and no line above the banner is disturbed.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AUTH_KIND_KEY_PREFIX,
  type AuthKind,
  authKindStorageKey,
  readAuthKind,
  // The attempt-gating predicate.
  wasEverAuthenticated,
  writeAuthKind,
} from './authToken';

const M21B_URI = 'ws://127.0.0.1:3000';
const M21B_DB = 'monster-realm';

/** Both members of the `AuthKind` union. Iterating it is what keeps the exported TYPE
 *  load-bearing here: a union narrowed to a single member (or widened to `string`) stops
 *  compiling against this annotation. */
const M21B_KINDS: readonly AuthKind[] = ['anon', 'account'];

/**
 * The TOKEN key for a target, derived BEHAVIOURALLY (the private `storageKey` is not
 * exported and must not become exported for a test's convenience): build a real gate over
 * a private fake storage, let it persist a probe token, and read back the key it chose.
 * This is the same `storage.calls.find(setItem).key` move the persistence tests above use.
 */
function tokenKeyFor(uri: string, db: string): string {
  const storage = new FakeSessionStorage();
  const gate = createAuthTokenGate(uri, db, hostWithStorage(storage), 'tab');
  gate.onConnected('probe-token');
  const setCall = storage.calls.find((c) => c.op === 'setItem');
  if (setCall === undefined) {
    throw new Error(
      'tokenKeyFor: createAuthTokenGate(...).onConnected() issued no setItem — the fixture ' +
        'is broken, so every disjointness assertion below would be vacuous',
    );
  }
  return setCall.key;
}

// ---------------------------------------------------------------------------
// authKindStorageKey — same two-axis injective derivation, NEW namespace.
// ---------------------------------------------------------------------------

describe('authKindStorageKey', () => {
  it('is namespaced under AUTH_KIND_KEY_PREFIX and is deterministic', () => {
    expect(authKindStorageKey(M21B_URI, M21B_DB).indexOf(AUTH_KIND_KEY_PREFIX)).toBe(0);
    expect(authKindStorageKey(M21B_URI, M21B_DB)).toBe(authKindStorageKey(M21B_URI, M21B_DB));
  });

  it('★ key derivation is injective across the uri|db split (kills naive concatenation without encodeURIComponent)', () => {
    // The SAME adversarial fixture the token key uses above (line ~194): 'a|b' + 'c' vs
    // 'a' + 'b|c'. A naive `${PREFIX}|${uri}|${db}` concat collides them onto one key, so
    // two DIFFERENT connection targets would share one marker: a stale `'account'` written
    // for one host would make a completely different host's tab refuse to connect.
    expect(authKindStorageKey('a|b', 'c')).not.toBe(authKindStorageKey('a', 'b|c'));
    // Each axis is load-bearing on its own (kills a key derived from uri alone / db alone).
    // TWO DISTINCT LOOPBACK PORTS, not two distinct hostnames — the file's own idiom from
    // its key-scoping tests above (127.0.0.1:3000 vs :3001). Semgrep's blocking
    // `detect-insecure-websocket` rule fires on any non-loopback unencrypted-websocket URL
    // literal and exempts loopback, which is why every URI fixture in this file is
    // 127.0.0.1. The property under test is only that the two URIs DIFFER, so the port axis
    // carries it exactly as well as the host axis would — and not tripping the scanner
    // beats allow-listing it with a suppression comment.
    expect(authKindStorageKey('ws://127.0.0.1:3000', 'same-db')).not.toBe(
      authKindStorageKey('ws://127.0.0.1:3001', 'same-db'),
    );
    expect(authKindStorageKey('same-uri', 'db-A')).not.toBe(authKindStorageKey('same-uri', 'db-B'));
    // Case is PRESERVED, exactly as storageKey does (connectionConfig.ts treats
    // `Monster-Realm-Playtest` as a legitimately distinct database).
    expect(authKindStorageKey('same-uri', 'DB')).not.toBe(authKindStorageKey('same-uri', 'db'));
  });
});

// ---------------------------------------------------------------------------
// W-M21B-KIND-DISJOINT — the two key SPACES cannot collide. Pinned DIRECTLY,
// not merely inferred from each derivation's injectivity.
// ---------------------------------------------------------------------------

/** Adversarial (uri, db) targets. Includes the `|`-splitting pair, the empty pair, and two
 *  targets whose URI IS one of the two prefixes — the shapes most likely to pun one key
 *  space onto the other if `encodeURIComponent` or the prefix choice is wrong. */
const M21B_ADVERSARIAL_TARGETS: readonly (readonly [string, string])[] = [
  ['a|b', 'c'],
  ['a', 'b|c'],
  ['a', 'b'],
  ['', ''],
  ['mr.authKind.v1', 'x'],
  ['mr.authToken.v1', 'x'],
  ['mr.authToken.v1|', 'x'],
  ['ws://127.0.0.1:3000', 'monster-realm'],
];

describe('W-M21B-KIND-DISJOINT: the kind key space and the token key space are disjoint', () => {
  it('★ (a) AUTH_KIND_KEY_PREFIX is `mr.authKind.v1` — and NEITHER prefix is a prefix of the other', () => {
    // The spec's illustrative `mr.authToken.v1.kind` is a SUPERSTRING of the
    // shipped `KEY_PREFIX = 'mr.authToken.v1'`, so under it disjointness
    // would hold only by a subtle argument about the 16th character plus encodeURIComponent
    // stripping `|`. `mr.authKind.v1` makes disjointness STRUCTURAL — which is what demotes
    // this whole gate from sole proof to a cheap regression pin. That is a mechanism choice
    // and it must be pinned, or a later "harmonise the prefixes" edit silently re-opens it.
    const tokenPrefix = 'mr.authToken.v1';
    expect(AUTH_KIND_KEY_PREFIX).toBe('mr.authKind.v1');
    expect(AUTH_KIND_KEY_PREFIX.startsWith(tokenPrefix)).toBe(false);
    expect(tokenPrefix.startsWith(AUTH_KIND_KEY_PREFIX)).toBe(false);
    // Anti-vacuity: the LIVE token key really does start with the prefix this test names.
    // Without this, the two assertions above compare a constant against a string literal
    // that might have nothing to do with the shipped derivation.
    expect(
      tokenKeyFor(M21B_URI, M21B_DB).indexOf(tokenPrefix),
      'the live gate key must start with mr.authToken.v1 — if it does not, the prefix ' +
        'comparisons above are judging a literal that no longer describes the token space',
    ).toBe(0);
  });

  it('★★ (b) BEHAVIOURAL: a token and a kind written for the SAME (uri, db) on the SAME storage coexist — neither clobbers the other, in EITHER write order', () => {
    // ★ THE LOAD-BEARING FORM. A key-string comparison can be satisfied by two derivations
    // that a reader believes are the shipped ones; this drives the SHIPPED writers.
    //
    // WRONG IMPL KILLED (a): `authKindStorageKey` reusing KEY_PREFIX (a copy-paste of
    //   storageKey with the prefix constant left alone). writeAuthKind would then overwrite
    //   the player's reconnect TOKEN with the literal string 'account' — and
    //   tokenForNextAttempt() would hand `'account'` to `.withToken()`, producing the
    //   permanent, self-repeating auth-failure loop ADR-0150 exists to prevent.
    // WRONG IMPL KILLED (b): the reverse — onConnected() overwriting the marker.
    // WRONG IMPL KILLED (c): `authKindStorageKey` dropping encodeURIComponent, which is the
    //   mutation the plan's FINAL list names explicitly.
    for (const [first, second] of [
      ['token', 'kind'],
      ['kind', 'token'],
    ] as const) {
      const storage = new FakeSessionStorage();
      const host = hostWithStorage(storage);
      const gate = createAuthTokenGate(M21B_URI, M21B_DB, host, 'tab');
      const writeToken = (): void => gate.onConnected('TOK-LIVE');
      const writeKind = (): void => writeAuthKind(host, M21B_URI, M21B_DB, 'account');
      if (first === 'token') writeToken();
      else writeKind();
      if (second === 'token') writeToken();
      else writeKind();

      expect(
        gate.tokenForNextAttempt(),
        `write order ${first} then ${second}: the kind write must not touch the token slot`,
      ).toBe('TOK-LIVE');
      expect(
        readAuthKind(host, M21B_URI, M21B_DB),
        `write order ${first} then ${second}: the token write must not touch the kind slot`,
      ).toBe('account');
      expect(
        storage.size,
        `write order ${first} then ${second}: the two writes must occupy TWO distinct keys ` +
          '— a size of 1 means one space collapsed onto the other',
      ).toBe(2);
    }
  });

  it('★★ (c) NO (uri, db) pair makes a kind key equal ANY token key (adversarial cross-product)', () => {
    // The direct form of the criterion: quantified over a cross-product, not over one
    // matched pair. A same-target comparison alone would miss a derivation under which
    // `kindKey('a|b','c') === tokenKey('a','b|c')` — two DIFFERENT targets punning across
    // the two spaces, which is exactly what dropping encodeURIComponent enables.
    for (const [kindUri, kindDb] of M21B_ADVERSARIAL_TARGETS) {
      const kindKey = authKindStorageKey(kindUri, kindDb);
      for (const [tokenUri, tokenDb] of M21B_ADVERSARIAL_TARGETS) {
        expect(
          kindKey,
          `kind key for (${JSON.stringify(kindUri)}, ${JSON.stringify(kindDb)}) must differ ` +
            `from the TOKEN key for (${JSON.stringify(tokenUri)}, ${JSON.stringify(tokenDb)}) ` +
            '— the two key spaces must be structurally disjoint (ADDENDUM S12)',
        ).not.toBe(tokenKeyFor(tokenUri, tokenDb));
      }
    }
  });
});

// ---------------------------------------------------------------------------
// readAuthKind — total over `unknown`, fails to 'anon' on EVERY hostile path.
// ---------------------------------------------------------------------------

describe('readAuthKind (AUTH-31): fails to "anon" on every absent / blocked / corrupt path', () => {
  it('★ returns "account" for the EXACT stored string "account", read from authKindStorageKey(uri, db)', () => {
    // THE positive. Without it every negative below is a vacuous truth satisfied by
    // `return 'anon'`. It also pins the KEY: the value is seeded directly under
    // authKindStorageKey(...), so a reader that computes some other key reds here.
    const storage = new FakeSessionStorage();
    storage.setItem(authKindStorageKey(M21B_URI, M21B_DB), 'account');
    expect(readAuthKind(hostWithStorage(storage), M21B_URI, M21B_DB)).toBe('account');
  });

  it('★★ fails to "anon" — and never throws — on every hostile host and every non-"account" value', () => {
    // WHY THE FAIL DIRECTION IS 'anon' AND NOT 'account' (the plan's stated justification,
    // restated here because it is the reason this test is a safety test and not a taste
    // test): every tab that exists TODAY has no marker at all. A reader that failed to
    // 'account' would send every one of them down the session-expired branch the moment
    // storage is blocked (Safari private mode, cookies-blocked SecurityError, a corrupt
    // backend) — i.e. it would break every existing anonymous reconnect, which is precisely
    // the AUTH-31 no-change criterion.
    //
    // WRONG IMPL KILLED (a): `return 'account'` on a MISSING key — named in the plan's
    //   FINAL mutation list.
    // WRONG IMPL KILLED (b): `return 'account'` on a THROWING getter — also named there.
    // WRONG IMPL KILLED (c): dropping the try/catch around the property access, so a
    //   SecurityError escapes into build() and takes the whole reconnect ladder down (the
    //   same permanent-freeze mode isStoredCredentialRejected's try/catch guards above).
    // WRONG IMPL KILLED (d): a truthiness read (`raw ? 'account' : 'anon'`) — the
    //   unrecognized-string rows kill it.
    // WRONG IMPL KILLED (e): a lenient match (`raw.includes('account')`, `raw.trim()`,
    //   `raw.toLowerCase()`). EXACT match is the house discipline for a load-bearing string
    //   (connection.ts:569's `'already joined'`); writeAuthKind is the only writer and it
    //   writes the exact literal, so leniency buys nothing and hides marker corruption.
    const throwingPropertyHost: TokenStorageHost = {};
    Object.defineProperty(throwingPropertyHost, 'sessionStorage', {
      get() {
        throw new Error('SecurityError');
      },
    });
    const throwingProxyStorage = new Proxy(
      {},
      {
        get() {
          throw new Error('boom');
        },
      },
    );

    const cases: readonly (readonly [string, TokenStorageHost | undefined])[] = [
      ['host is undefined', undefined],
      ['host has no sessionStorage', {}],
      ['sessionStorage property access throws (cookies blocked)', throwingPropertyHost],
      ['sessionStorage is a Proxy whose get trap throws', hostWithStorage(throwingProxyStorage)],
      ['sessionStorage is not an object (number)', hostWithStorage(42)],
      ['sessionStorage is not an object (string)', hostWithStorage('nope')],
      ['sessionStorage is null', hostWithStorage(null)],
      ['getItem is not a function', hostWithStorage({ getItem: 'nope', setItem: 'nope' })],
      ['getItem throws', hostWithStorage(new ThrowingGetStorage())],
      [
        'host exposes only localStorage',
        { localStorage: new FakeSessionStorage() } as unknown as TokenStorageHost,
      ],
      [
        'the key is absent (every tab that exists today)',
        hostWithStorage(new FakeSessionStorage()),
      ],
      ['stored value is null', storageReturning(null)],
      ['stored value is a number', storageReturning(42)],
      ['stored value is an object', storageReturning({ kind: 'account' })],
      ['stored value is the empty string', storageReturning('')],
      ['stored value is blank', storageReturning('   ')],
      ['stored value is an unrecognized string', storageReturning('signed-in')],
      ['stored value is a future kind', storageReturning('service')],
      ['near-miss: uppercase ACCOUNT', storageReturning('ACCOUNT')],
      ['near-miss: capitalised Account', storageReturning('Account')],
      ['near-miss: padded " account "', storageReturning(' account ')],
      ['near-miss: superstring accountX', storageReturning('accountX')],
      ['near-miss: substring accoun', storageReturning('accoun')],
      ['near-miss: JSON-wrapped {"kind":"account"}', storageReturning('{"kind":"account"}')],
      ['the literal anon marker', storageReturning('anon')],
    ];

    for (const [label, host] of cases) {
      expect(() => readAuthKind(host, M21B_URI, M21B_DB), label).not.toThrow();
      expect(readAuthKind(host, M21B_URI, M21B_DB), label).toBe('anon');
    }
  });

  it('★ the marker is scoped by uri AND db (kills a fixed key, and a key derived from one axis)', () => {
    // A marker that leaked across targets would make an `'account'` written for the
    // playtest database refuse the connection to the production one — a cross-target
    // denial-of-service on the anonymous path.
    //
    // The two URIs differ only by PORT (3000 vs 3001), the idiom the pre-existing
    // key-scoping tests above already use: both are loopback, so Semgrep's blocking
    // `detect-insecure-websocket` rule stays quiet, and "two distinct connection targets"
    // — the only property this test needs — is preserved exactly.
    const storage = new FakeSessionStorage();
    const host = hostWithStorage(storage);
    writeAuthKind(host, 'ws://127.0.0.1:3000', 'same-db', 'account');
    expect(readAuthKind(host, 'ws://127.0.0.1:3000', 'same-db')).toBe('account');
    expect(readAuthKind(host, 'ws://127.0.0.1:3001', 'same-db')).toBe('anon');
    expect(readAuthKind(host, 'ws://127.0.0.1:3000', 'other-db')).toBe('anon');
  });

  it('re-reads storage on EVERY call (kills a module-level memo of the first read)', () => {
    // connection.ts calls readAuthKind once per build(), for the same reason authToken.ts's
    // `AuthTokenGate.tokenForNextAttempt()` must be called fresh per build: a
    // memoized marker would pin one value for the process lifetime.
    const storage = new FakeSessionStorage();
    const host = hostWithStorage(storage);
    const key = authKindStorageKey(M21B_URI, M21B_DB);
    expect(readAuthKind(host, M21B_URI, M21B_DB)).toBe('anon');
    storage.setItem(key, 'account');
    expect(readAuthKind(host, M21B_URI, M21B_DB)).toBe('account');
    storage.setItem(key, 'anon');
    expect(readAuthKind(host, M21B_URI, M21B_DB)).toBe('anon');
  });
});

// ---------------------------------------------------------------------------
// writeAuthKind — the marker's writer. Mirrors onConnected's degradation.
// ---------------------------------------------------------------------------

describe('writeAuthKind (AUTH-31): writes under the kind key and degrades silently', () => {
  it('★ writes the kind VERBATIM under authKindStorageKey(uri, db), and both kinds round-trip', () => {
    // WRONG IMPL KILLED (a): a no-op writer — the round-trip below reds.
    // WRONG IMPL KILLED (b): a writer that stores a JSON envelope (`{"kind":"account"}`) that
    //   the exact-match reader can never recognise. Pinning the RAW stored value, not just
    //   the round-trip, is what catches a writer/reader pair that agree with each other on a
    //   format the plan did not specify.
    const storage = new FakeSessionStorage();
    const host = hostWithStorage(storage);
    const key = authKindStorageKey(M21B_URI, M21B_DB);

    writeAuthKind(host, M21B_URI, M21B_DB, 'account');
    const accountWrite = storage.calls.find((c) => c.op === 'setItem');
    expect(accountWrite?.key, 'writeAuthKind must write under authKindStorageKey(uri, db)').toBe(
      key,
    );
    expect(accountWrite?.value, 'the stored value must be the bare kind string').toBe('account');
    expect(readAuthKind(host, M21B_URI, M21B_DB)).toBe('account');

    writeAuthKind(host, M21B_URI, M21B_DB, 'anon');
    expect(readAuthKind(host, M21B_URI, M21B_DB)).toBe('anon');
    // Only ONE key is ever occupied: the second write REPLACES, it does not accumulate.
    expect(storage.size).toBe(1);

    // BOTH members of the AuthKind union round-trip, driven off the exported type itself —
    // so a union narrowed to one member (or widened to `string`) stops compiling here, and
    // a writer/reader pair that only agrees on ONE of the two values reds.
    for (const kind of M21B_KINDS) {
      writeAuthKind(host, M21B_URI, M21B_DB, kind);
      expect(readAuthKind(host, M21B_URI, M21B_DB), `round-trip for kind ${kind}`).toBe(kind);
    }
  });

  it('★ degrades silently on every hostile host — never throws, never writes elsewhere', () => {
    // Exactly onConnected's contract: a quota/private-mode failure
    // costs the marker, never the live connection. A throw here would escape into build()
    // — the same permanent-freeze mode the module header documents.
    const throwingPropertyHost: TokenStorageHost = {};
    Object.defineProperty(throwingPropertyHost, 'sessionStorage', {
      get() {
        throw new Error('SecurityError');
      },
    });
    const localOnly = new FakeSessionStorage();
    const hosts: readonly (readonly [string, TokenStorageHost | undefined])[] = [
      ['host is undefined', undefined],
      ['host has no sessionStorage', {}],
      ['sessionStorage property access throws', throwingPropertyHost],
      [
        'setItem throws (Safari private-mode QuotaExceededError)',
        hostWithStorage(new ThrowingSetStorage()),
      ],
      ['setItem is not a function', hostWithStorage({ getItem: 'nope', setItem: 'nope' })],
      [
        'host exposes only localStorage',
        { localStorage: localOnly } as unknown as TokenStorageHost,
      ],
    ];
    for (const [label, host] of hosts) {
      expect(() => writeAuthKind(host, M21B_URI, M21B_DB, 'account'), label).not.toThrow();
      expect(() => writeAuthKind(host, M21B_URI, M21B_DB, 'anon'), label).not.toThrow();
    }
    // sessionStorage only, NEVER localStorage — a marker on an origin-shared
    // store would leak one tab's auth intent into every other tab of the origin.
    expect(localOnly.calls.some((c) => c.op === 'setItem')).toBe(false);
    expect(localOnly.size).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// `wasEverAuthenticated`: the ATTEMPT-GATING half of
// the marker, kept strictly separate from the security discriminator.
//
// WHAT IT IS FOR (AUTH-44): a tab that has never held an account credential, is
// not an OIDC return leg, and has not had `continueAnonymously()` invoked must
// make ZERO calls to the Better Auth token endpoint on connect or reconnect. This
// predicate is the "never held an account credential" half of that gate.
//
// WHAT IT IS NOT FOR (AUTH-43 / D14): it must never decide which token
// `.withToken()` receives. That decision is now the PROVENANCE of the credential
// this build resolved in memory (`credential.kind`), never a storage re-read —
// the writer's own doc comment prescribed this fix and G14 enforces it.
//
// WHY THE FAIL DIRECTION IS STILL `false`: identical to `readAuthKind`'s
// fail-to-'anon' argument. A blocked/absent/corrupt marker
// means "we have no evidence this tab ever authenticated", so the gate stays SHUT
// and the tab connects anonymously — exactly today's behaviour. Failing OPEN would
// make every private-mode tab call Better Auth on every reconnect forever.
//
// ---------------------------------------------------------------------------

describe('wasEverAuthenticated (AUTH-44): true iff the marker slot holds exactly "account"', () => {
  it('★ BITES: true for the EXACT stored string "account", read from authKindStorageKey(uri, db)', () => {
    // THE positive. Without it every negative below is a vacuous truth satisfied by
    // `return false`. It also pins the KEY: the value is seeded directly under
    // authKindStorageKey(...), so a predicate computing some other key reds here.
    const storage = new FakeSessionStorage();
    storage.setItem(authKindStorageKey(M21B_URI, M21B_DB), 'account');
    expect(wasEverAuthenticated(hostWithStorage(storage), M21B_URI, M21B_DB)).toBe(true);
  });

  it('★★ BITES: false — and never throws — on every hostile host and every non-"account" value', () => {
    // WRONG IMPL KILLED (a): `return true` on a MISSING key. Every tab in existence has no
    //   marker, so the attempt gate would open for the entire anonymous population and
    //   AUTH-44 would be false for everyone — a token-endpoint call per reconnect rung, for
    //   players who have never signed in.
    // WRONG IMPL KILLED (b): a truthiness read (`!!raw`) — the unrecognized-string rows
    //   kill it.
    // WRONG IMPL KILLED (c): a lenient match (`raw.trim()`, `raw.toLowerCase()`,
    //   `raw.includes('account')`). EXACT match is the house discipline for a load-bearing
    //   string (connection.ts:602's `'already joined'`), and `writeAuthKind` is the only
    //   writer — it writes the exact literal, so leniency buys nothing and hides corruption.
    // WRONG IMPL KILLED (d): dropping the try/catch, so a SecurityError escapes into
    //   `resolveCredential()` — where it is caught by attemptBuild's belt (G27) and
    //   MISCLASSIFIED as an auth-service failure, sending a perfectly healthy anonymous tab
    //   up the backoff ladder.
    const throwingPropertyHost: TokenStorageHost = {};
    Object.defineProperty(throwingPropertyHost, 'sessionStorage', {
      get() {
        throw new Error('SecurityError');
      },
    });
    const throwingProxyStorage = new Proxy(
      {},
      {
        get() {
          throw new Error('boom');
        },
      },
    );

    const cases: readonly (readonly [string, TokenStorageHost | undefined])[] = [
      ['host is undefined', undefined],
      ['host has no sessionStorage', {}],
      ['sessionStorage property access throws (cookies blocked)', throwingPropertyHost],
      ['sessionStorage is a Proxy whose get trap throws', hostWithStorage(throwingProxyStorage)],
      ['sessionStorage is not an object (number)', hostWithStorage(42)],
      ['sessionStorage is null', hostWithStorage(null)],
      ['getItem is not a function', hostWithStorage({ getItem: 'nope', setItem: 'nope' })],
      ['getItem throws', hostWithStorage(new ThrowingGetStorage())],
      [
        'host exposes only localStorage',
        { localStorage: new FakeSessionStorage() } as unknown as TokenStorageHost,
      ],
      [
        'the key is absent (every tab that exists today)',
        hostWithStorage(new FakeSessionStorage()),
      ],
      ['stored value is null', storageReturning(null)],
      ['stored value is a number', storageReturning(42)],
      ['stored value is an object', storageReturning({ kind: 'account' })],
      ['stored value is the empty string', storageReturning('')],
      ['stored value is blank', storageReturning('   ')],
      ['stored value is an unrecognized string', storageReturning('signed-in')],
      ['near-miss: uppercase ACCOUNT', storageReturning('ACCOUNT')],
      ['near-miss: capitalised Account', storageReturning('Account')],
      ['near-miss: padded " account "', storageReturning(' account ')],
      ['near-miss: superstring accountX', storageReturning('accountX')],
      ['near-miss: substring accoun', storageReturning('accoun')],
      ['near-miss: JSON-wrapped', storageReturning('{"kind":"account"}')],
      ['the literal anon marker', storageReturning('anon')],
    ];

    for (const [label, host] of cases) {
      expect(() => wasEverAuthenticated(host, M21B_URI, M21B_DB), label).not.toThrow();
      expect(wasEverAuthenticated(host, M21B_URI, M21B_DB), label).toBe(false);
    }
  });

  it('★ BITES: returns a real boolean, not a truthy string (kills `return readAuthKind(...) === "account" ? "account" : ""`)', () => {
    // `if (!attemptGateOpen)` in connection.ts's `resolveCredential` branches
    // on truthiness, so a non-boolean return would work by accident today and break the
    // moment someone writes `=== true`.
    const storage = new FakeSessionStorage();
    storage.setItem(authKindStorageKey(M21B_URI, M21B_DB), 'account');
    expect(typeof wasEverAuthenticated(hostWithStorage(storage), M21B_URI, M21B_DB)).toBe(
      'boolean',
    );
    expect(typeof wasEverAuthenticated(undefined, M21B_URI, M21B_DB)).toBe('boolean');
  });

  it('★★ BITES: scoped by uri AND db (kills a fixed key, and a key derived from one axis)', () => {
    // A marker leaking across targets would open the Better Auth call gate on the PRODUCTION
    // database because the player once signed in against the playtest one — AUTH-44 violated
    // for a tab that, on this target, has never authenticated.
    //
    // Two distinct loopback PORTS rather than two hostnames: the file's own idiom, so
    // Semgrep's blocking `detect-insecure-websocket` rule stays quiet while "two distinct
    // connection targets" — the only property under test — is preserved exactly.
    const storage = new FakeSessionStorage();
    const host = hostWithStorage(storage);
    writeAuthKind(host, 'ws://127.0.0.1:3000', 'same-db', 'account');
    expect(wasEverAuthenticated(host, 'ws://127.0.0.1:3000', 'same-db')).toBe(true);
    expect(wasEverAuthenticated(host, 'ws://127.0.0.1:3001', 'same-db')).toBe(false);
    expect(wasEverAuthenticated(host, 'ws://127.0.0.1:3000', 'other-db')).toBe(false);
  });

  it('★★ BITES: agrees with readAuthKind on EVERY input (one marker, one meaning — not a second, divergent read)', () => {
    // WRONG IMPL KILLED: a second, independent storage read with its own key derivation or
    // its own leniency. The two would disagree exactly when it matters — a corrupt marker
    // that `readAuthKind` calls 'anon' while the gate predicate calls "authenticated".
    const rawValues: readonly unknown[] = [
      'account',
      'anon',
      'ACCOUNT',
      ' account ',
      '',
      '   ',
      null,
      42,
      'signed-in',
      '{"kind":"account"}',
    ];
    for (const raw of rawValues) {
      const host = storageReturning(raw);
      expect(wasEverAuthenticated(host, M21B_URI, M21B_DB), JSON.stringify(raw)).toBe(
        readAuthKind(host, M21B_URI, M21B_DB) === 'account',
      );
    }
  });

  it('★ BITES: re-reads storage on EVERY call (kills a module-level memo of the first read)', () => {
    // `resolveCredential()` runs per attempt, and `continueAnonymously()` deliberately does
    // NOT clear the marker (ADR-0182 D14 — `forcedAnon` is the sticky flag instead). A
    // memoized predicate would pin one value for the process lifetime, so a tab that signs
    // in mid-session would keep the gate shut and never renew.
    const storage = new FakeSessionStorage();
    const host = hostWithStorage(storage);
    const key = authKindStorageKey(M21B_URI, M21B_DB);
    expect(wasEverAuthenticated(host, M21B_URI, M21B_DB)).toBe(false);
    storage.setItem(key, 'account');
    expect(wasEverAuthenticated(host, M21B_URI, M21B_DB)).toBe(true);
    storage.setItem(key, 'anon');
    expect(wasEverAuthenticated(host, M21B_URI, M21B_DB)).toBe(false);
  });

  it('★ BITES: never writes anything (a read predicate that repairs the marker would arm its own gate)', () => {
    const storage = new FakeSessionStorage();
    wasEverAuthenticated(hostWithStorage(storage), M21B_URI, M21B_DB);
    expect(storage.calls.some((c) => c.op === 'setItem')).toBe(false);
    expect(storage.size).toBe(0);
  });
});

// ===========================================================================
// Where the reconnect token lives: per tab (`sessionStorage`) or on the device
// (`localStorage`), chosen by the connection target's kind.
//
// A `'device'` gate reads and writes `host.localStorage` only; a `'tab'` gate reads and writes
// `host.sessionStorage` only. Same key, same parse rules, same suppression rule and the same
// silent degradation in both, and no fallback from one area to the other in either direction.
// The account-kind marker stays per tab whatever the kind.
//
// Every host is still an injected fake. A host built by `hostWithAreas` counts each read of its
// two storage properties, so "never touched" is asserted as a count of zero, not inferred.
// ===========================================================================

/** A uri and db holding `:`, `/` and `|`, so the exact percent-encoded key is load-bearing. */
const DEVICE_URI = 'ws://127.0.0.1:3000/a|b';
const DEVICE_DB = 'd|b';
/** The reconnect-token key for (DEVICE_URI, DEVICE_DB), written out by hand. */
const DEVICE_KEY = 'mr.authToken.v1|ws%3A%2F%2F127.0.0.1%3A3000%2Fa%7Cb|d%7Cb';

interface AreaReads {
  session: number;
  local: number;
}

/** A host exposing both storage areas through getters that count every property read. */
function hostWithAreas(
  session: unknown,
  local: unknown,
): { readonly host: TokenStorageHost; readonly reads: AreaReads } {
  const reads: AreaReads = { session: 0, local: 0 };
  const host: TokenStorageHost = {
    get sessionStorage() {
      reads.session += 1;
      return session;
    },
    get localStorage() {
      reads.local += 1;
      return local;
    },
  };
  return { host, reads };
}

/** A host whose `area` property getter throws (SecurityError) and counts each attempt; the other
 *  area is `other`. */
function hostThrowingOn(
  area: 'sessionStorage' | 'localStorage',
  other: unknown,
): { readonly host: TokenStorageHost; readonly attempts: { n: number } } {
  const attempts = { n: 0 };
  const host: Record<string, unknown> = {};
  Object.defineProperty(host, area, {
    get() {
      attempts.n += 1;
      throw new Error('SecurityError');
    },
  });
  host[area === 'sessionStorage' ? 'localStorage' : 'sessionStorage'] = other;
  return { host: host as TokenStorageHost, attempts };
}

/** A fake storage area already holding `value` under `key`, with the seeding call forgotten, so
 *  `calls` records only what the code under test does. */
function seeded(key: string, value: string): FakeSessionStorage {
  const s = new FakeSessionStorage();
  s.setItem(key, value);
  s.calls.splice(0);
  return s;
}

/** The precondition every degradation case carries: over a healthy host of the same shape, a
 *  device gate for (DEVICE_URI, DEVICE_DB) round-trips a token through `localStorage`. */
function expectHealthyDeviceRoundTrip(label: string): void {
  const local = new FakeSessionStorage();
  const gate = createAuthTokenGate(
    DEVICE_URI,
    DEVICE_DB,
    { sessionStorage: new FakeSessionStorage(), localStorage: local },
    'device',
  );
  gate.onConnected('tok-HEALTHY');
  expect(gate.tokenForNextAttempt(), `${label}: precondition, the healthy round trip`).toBe(
    'tok-HEALTHY',
  );
  expect(local.getItem(DEVICE_KEY), `${label}: precondition, stored in localStorage`).toBe(
    'tok-HEALTHY',
  );
}

describe('tokenPersistenceFor: the storage area for the reconnect token, by target kind and host', () => {
  it('keeps the reconnect token on the device for a local and a private target in the desktop shell [lpw-2.1]', () => {
    const local: TokenPersistence = tokenPersistenceFor('local', true);
    const priv: TokenPersistence = tokenPersistenceFor('private', true);
    expect(local).toBe('device');
    expect(priv).toBe('device');
  });

  it('keeps the reconnect token per tab for an official and a test target, in a browser and in the desktop shell [lpw-2.2]', () => {
    for (const desktop of [false, true]) {
      expect(tokenPersistenceFor('official', desktop)).toBe('tab');
      expect(tokenPersistenceFor('test', desktop)).toBe('tab');
    }
  });

  it('keeps the reconnect token per tab for every kind in a browser [lpw-24.6]', () => {
    expect(TARGET_KINDS.map((k) => [k, tokenPersistenceFor(k, false)])).toEqual([
      ['official', 'tab'],
      ['test', 'tab'],
      ['local', 'tab'],
      ['private', 'tab'],
    ]);
  });

  it('keeps the reconnect token on the device in the desktop shell for exactly local and private [lpw-24.7]', () => {
    expect(TARGET_KINDS.map((k) => [k, tokenPersistenceFor(k, true)])).toEqual([
      ['official', 'tab'],
      ['test', 'tab'],
      ['local', 'device'],
      ['private', 'device'],
    ]);
  });

  it('answers device only for a desktop value of exactly true [lpw-24.7]', () => {
    for (const desktop of [undefined, null, 1, 'true', 'desktop', {}, [true]]) {
      for (const kind of ['local', 'private'] as const) {
        expect(
          tokenPersistenceFor(kind, desktop as unknown as boolean),
          `tokenPersistenceFor(${kind}, ${String(JSON.stringify(desktop))})`,
        ).toBe('tab');
      }
    }
  });

  it('keeps the reconnect token per tab for every run-time value outside the four kinds, so exactly two strings answer device [lpw-2.2]', () => {
    const outside: readonly unknown[] = [
      undefined,
      null,
      '',
      'LOCAL',
      'Local',
      'local ',
      ' private',
      'PRIVATE',
      '__proto__',
      'constructor',
      'toString',
      'device',
      'tab',
      0,
      1,
      true,
      {},
      { kind: 'local' },
      ['local'],
    ];
    for (const value of outside) {
      for (const desktop of [false, true]) {
        expect(
          tokenPersistenceFor(value as unknown as TargetKind, desktop),
          `tokenPersistenceFor(${String(JSON.stringify(value))}, ${desktop})`,
        ).toBe('tab');
      }
    }
    expect(TARGET_KINDS.filter((k) => tokenPersistenceFor(k, true) === 'device')).toEqual([
      'local',
      'private',
    ]);
  });
});

/** A recording storage area that also offers `removeItem`, and lists its keys through `length`
 *  and `key(i)` in insertion order. */
class FakeRemovableStorage {
  private readonly store = new Map<string, string>();
  readonly removed: string[] = [];
  writes = 0;
  reads = 0;

  constructor(entries: ReadonlyArray<readonly [string, string]> = []) {
    for (const [k, v] of entries) this.store.set(k, v);
  }

  get length(): number {
    return this.store.size;
  }

  key(i: number): string | null {
    return [...this.store.keys()][i] ?? null;
  }

  getItem(key: string): string | null {
    this.reads += 1;
    return this.store.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    this.writes += 1;
    this.store.set(key, value);
  }

  removeItem(key: string): void {
    this.removed.push(key);
    this.store.delete(key);
  }

  contents(): Map<string, string> {
    return new Map(this.store);
  }
}

/** A removable storage whose first `removeItem` call throws (and records the key it refused);
 *  later calls remove as usual. */
class FirstRemoveThrowsStorage extends FakeRemovableStorage {
  refused: string[] = [];

  override removeItem(key: string): void {
    if (this.refused.length === 0) {
      this.refused.push(key);
      throw new Error('SecurityError');
    }
    super.removeItem(key);
  }
}

describe('forgetDeviceTokens: removes every reconnect token an earlier build left on the device', () => {
  /** Another target's token key: same uri, another db. */
  const OTHER_DB_KEY = tokenKeyFor(DEVICE_URI, 'other-db');
  /** Another target's token key: another uri, same db. */
  const OTHER_URI_KEY = tokenKeyFor('ws://127.0.0.1:3001', DEVICE_DB);
  /** Keys that share text with the token prefix but do not begin with `mr.authToken.v1|`. */
  const DECOYS: ReadonlyArray<readonly [string, string]> = [
    ['mr.authToken.v1', 'bare-prefix'],
    ['mr.authToken.v1x|a|b', 'longer-prefix'],
    ['xmr.authToken.v1|a|b', 'prefix-inside'],
    ['mr.claimCode.v1|x', 'claim'],
    ['unrelated', 'other-app'],
  ];

  it('removes from localStorage every mr.authToken.v1| key and no other key, reading no token and never touching sessionStorage [rb-169 C2.1]', () => {
    const markerKey = authKindStorageKey(DEVICE_URI, DEVICE_DB);
    const local = new FakeRemovableStorage([
      [DEVICE_KEY, 'tok-OLD'],
      [markerKey, 'account'],
      [OTHER_DB_KEY, 'tok-OTHER-DB'],
      ...DECOYS,
      [OTHER_URI_KEY, 'tok-OTHER-URI'],
    ]);
    const session = new FakeRemovableStorage([
      [DEVICE_KEY, 'tok-TAB'],
      [markerKey, 'account'],
    ]);
    const { host, reads } = hostWithAreas(session, local);
    expect(forgetDeviceTokens(host)).toBeUndefined();
    expect([...local.removed].sort()).toEqual([DEVICE_KEY, OTHER_DB_KEY, OTHER_URI_KEY].sort());
    expect(local.contents()).toEqual(new Map([[markerKey, 'account'], ...DECOYS]));
    expect(local.reads, 'zero getItem calls on localStorage').toBe(0);
    expect(local.writes).toBe(0);
    expect(reads.session, 'zero reads of the sessionStorage property').toBe(0);
    expect(session.reads).toBe(0);
    expect(session.removed).toEqual([]);
    expect(session.writes).toBe(0);
    expect(session.contents()).toEqual(
      new Map([
        [DEVICE_KEY, 'tok-TAB'],
        [markerKey, 'account'],
      ]),
    );
  });

  it('removes nothing from a localStorage holding no mr.authToken.v1| key [rb-169 C2.1]', () => {
    const local = new FakeRemovableStorage(DECOYS);
    forgetDeviceTokens({ localStorage: local });
    expect(local.removed).toEqual([]);
    expect(local.contents()).toEqual(new Map(DECOYS));
  });

  it('sweeps localStorage even when reading sessionStorage throws, and never tries it [rb-169 C2.1]', () => {
    const local = new FakeRemovableStorage([[OTHER_URI_KEY, 'tok-OTHER-URI']]);
    const { host, attempts } = hostThrowingOn('sessionStorage', local);
    forgetDeviceTokens(host);
    expect(local.removed).toEqual([OTHER_URI_KEY]);
    expect(attempts.n).toBe(0);
  });

  it('leaves a device gate for any target with no token to supply [rb-169 C2.1]', () => {
    const local = new FakeRemovableStorage([
      [DEVICE_KEY, 'tok-OLD'],
      [OTHER_URI_KEY, 'tok-OTHER-URI'],
    ]);
    const host: TokenStorageHost = { localStorage: local };
    const gateFor = (uri: string, db: string) => createAuthTokenGate(uri, db, host, 'device');
    expect(gateFor(DEVICE_URI, DEVICE_DB).tokenForNextAttempt()).toBe('tok-OLD');
    expect(gateFor('ws://127.0.0.1:3001', DEVICE_DB).tokenForNextAttempt()).toBe('tok-OTHER-URI');
    forgetDeviceTokens(host);
    expect(gateFor(DEVICE_URI, DEVICE_DB).tokenForNextAttempt()).toBeUndefined();
    expect(gateFor('ws://127.0.0.1:3001', DEVICE_DB).tokenForNextAttempt()).toBeUndefined();
  });

  it('when removeItem throws for one key, still removes the other matching keys [rb-169 C2.1]', () => {
    const local = new FirstRemoveThrowsStorage([
      [DEVICE_KEY, 'tok-OLD'],
      ['unrelated', 'other-app'],
      [OTHER_URI_KEY, 'tok-OTHER-URI'],
    ]);
    expect(forgetDeviceTokens({ localStorage: local })).toBeUndefined();
    expect(local.refused).toHaveLength(1);
    const [refused] = local.refused;
    expect([DEVICE_KEY, OTHER_URI_KEY]).toContain(refused);
    const other = refused === DEVICE_KEY ? OTHER_URI_KEY : DEVICE_KEY;
    expect(local.removed).toEqual([other]);
    expect([...local.contents().keys()].sort()).toEqual([refused, 'unrelated'].sort());
  });

  /** A localStorage that lists one token key, with `overrides` replacing members. */
  const listingOne = (overrides: Record<string, unknown>) => {
    const area: Record<string, unknown> = {
      length: 1,
      key: (i: number) => (i === 0 ? DEVICE_KEY : null),
      getItem: () => 'tok-OLD',
      removeItem: () => {},
    };
    // Copy descriptors, not values, so a throwing getter is not invoked while building the fixture.
    for (const k of Object.keys(overrides)) {
      Object.defineProperty(area, k, Object.getOwnPropertyDescriptor(overrides, k)!);
    }
    return { localStorage: area };
  };

  const BROKEN_HOSTS: ReadonlyArray<readonly [string, () => unknown]> = [
    ['an absent host', () => undefined],
    ['a host with no storage', () => ({})],
    ['a localStorage getter that throws', () => hostThrowingOn('localStorage', undefined).host],
    ['a null localStorage', () => ({ localStorage: null })],
    ['a localStorage with no removeItem', () => listingOne({ removeItem: undefined })],
    ['a removeItem that is not a function', () => listingOne({ removeItem: 'nope' })],
    [
      'a removeItem that throws',
      () =>
        listingOne({
          removeItem: () => {
            throw new Error('SecurityError');
          },
        }),
    ],
    ['a localStorage with no key method', () => listingOne({ key: undefined })],
    [
      'a key method that throws',
      () =>
        listingOne({
          key: () => {
            throw new Error('SecurityError');
          },
        }),
    ],
    [
      'a length getter that throws',
      () =>
        listingOne({
          get length(): number {
            throw new Error('SecurityError');
          },
        }),
    ],
    [
      'a removeItem that throws on the first key',
      () => ({
        localStorage: new FirstRemoveThrowsStorage([
          [DEVICE_KEY, 'tok-OLD'],
          [OTHER_URI_KEY, 'tok-OTHER-URI'],
        ]),
      }),
    ],
  ];
  it.each(BROKEN_HOSTS)('returns quietly over %s [rb-169 C2.1]', (_label, makeHost) => {
    const host = makeHost() as TokenStorageHost | undefined;
    expect(forgetDeviceTokens(host)).toBeUndefined();
  });
});

describe('createAuthTokenGate in device mode: the reconnect token lives in localStorage', () => {
  it('writes the token to localStorage under exactly mr.authToken.v1|<encoded uri>|<encoded db> and reads it back [lpw-2.1]', () => {
    expect(DEVICE_KEY, 'the hand-written key is the documented derivation').toBe(
      `mr.authToken.v1|${encodeURIComponent(DEVICE_URI)}|${encodeURIComponent(DEVICE_DB)}`,
    );
    const session = new FakeSessionStorage();
    const local = new FakeSessionStorage();
    const gate = createAuthTokenGate(
      DEVICE_URI,
      DEVICE_DB,
      { sessionStorage: session, localStorage: local },
      'device',
    );
    expect(gate.tokenForNextAttempt(), 'nothing stored yet').toBeUndefined();
    gate.onConnected('tok-D');
    expect(local.calls.filter((c) => c.op === 'setItem')).toEqual([
      { op: 'setItem', key: DEVICE_KEY, value: 'tok-D' },
    ]);
    expect(local.size).toBe(1);
    expect(gate.tokenForNextAttempt()).toBe('tok-D');
    expect(session.calls, 'sessionStorage is never called').toEqual([]);
    expect(session.size).toBe(0);
  });

  it('a fresh device gate returns the token another page or an earlier launch left in localStorage under that key [lpw-2.1]', () => {
    // Seeded by a separate object, not by a gate: the key is the only shared contract.
    const local = seeded(DEVICE_KEY, 'tok-PRIOR');
    const host: TokenStorageHost = {
      sessionStorage: new FakeSessionStorage(),
      localStorage: local,
    };
    expect(createAuthTokenGate(DEVICE_URI, DEVICE_DB, host, 'device').tokenForNextAttempt()).toBe(
      'tok-PRIOR',
    );
    // A second page's gate sees what the first page's gate stored.
    const first = createAuthTokenGate(DEVICE_URI, DEVICE_DB, host, 'device');
    first.onConnected('tok-FIRST-PAGE');
    const second = createAuthTokenGate(DEVICE_URI, DEVICE_DB, host, 'device');
    expect(second.tokenForNextAttempt()).toBe('tok-FIRST-PAGE');
  });

  it('a device gate returns a stored token VERBATIM: padded, and with dots, dashes and underscores [lpw-2.1]', () => {
    // Mirrors the tab-mode verbatim round trip: the device read must not trim or mangle.
    const padded = '  tok with spaces  ';
    const jwtAlphabet = 'eyJ0.abc-def_ghi.XYZ-09_az';
    const local = new FakeSessionStorage();
    const gate = createAuthTokenGate(DEVICE_URI, DEVICE_DB, { localStorage: local }, 'device');
    gate.onConnected(padded);
    expect(gate.tokenForNextAttempt(), 'padded, via onConnected').toBe(padded);
    gate.onConnected(jwtAlphabet);
    expect(gate.tokenForNextAttempt(), 'JWT alphabet, via onConnected').toBe(jwtAlphabet);
    // Stored by another page, read by a fresh gate.
    const seededPadded = seeded(DEVICE_KEY, padded);
    expect(
      createAuthTokenGate(
        DEVICE_URI,
        DEVICE_DB,
        { localStorage: seededPadded },
        'device',
      ).tokenForNextAttempt(),
      'padded, pre-stored',
    ).toBe(padded);
    const seededJwt = seeded(DEVICE_KEY, jwtAlphabet);
    expect(
      createAuthTokenGate(
        DEVICE_URI,
        DEVICE_DB,
        { localStorage: seededJwt },
        'device',
      ).tokenForNextAttempt(),
      'JWT alphabet, pre-stored',
    ).toBe(jwtAlphabet);
  });

  it('scopes the device token by uri and by db, injectively across the uri|db split [lpw-2.1]', () => {
    const host: TokenStorageHost = { localStorage: new FakeSessionStorage() };
    const uriA = createAuthTokenGate('ws://127.0.0.1:3000', 'same-db', host, 'device');
    const uriB = createAuthTokenGate('ws://127.0.0.1:3001', 'same-db', host, 'device');
    uriA.onConnected('tok-uri-A');
    expect(uriB.tokenForNextAttempt()).toBeUndefined();
    expect(uriA.tokenForNextAttempt()).toBe('tok-uri-A');

    const dbA = createAuthTokenGate('same-uri', 'db-A', host, 'device');
    const dbB = createAuthTokenGate('same-uri', 'db-B', host, 'device');
    dbA.onConnected('tok-db-A');
    expect(dbB.tokenForNextAttempt()).toBeUndefined();
    expect(dbA.tokenForNextAttempt()).toBe('tok-db-A');

    const split1 = createAuthTokenGate('a|b', 'c', host, 'device');
    const split2 = createAuthTokenGate('a', 'b|c', host, 'device');
    split1.onConnected('tok-1');
    split2.onConnected('tok-2');
    expect(split1.tokenForNextAttempt()).toBe('tok-1');
    expect(split2.tokenForNextAttempt()).toBe('tok-2');
  });

  it('re-reads localStorage on every call: a replaced value and a swapped localStorage object are both observed [lpw-2.1]', () => {
    const local = new FakeSessionStorage();
    const gate = createAuthTokenGate(DEVICE_URI, DEVICE_DB, { localStorage: local }, 'device');
    gate.onConnected('tok-A');
    expect(gate.tokenForNextAttempt()).toBe('tok-A');
    local.setItem(DEVICE_KEY, 'tok-EXTERNAL');
    expect(gate.tokenForNextAttempt()).toBe('tok-EXTERNAL');
    const readsBefore = local.calls.filter((c) => c.op === 'getItem').length;
    gate.tokenForNextAttempt();
    gate.tokenForNextAttempt();
    expect(
      local.calls.filter((c) => c.op === 'getItem').length - readsBefore,
      'two calls issue two fresh reads',
    ).toBe(2);

    // The host's localStorage property replaced after the gate was built.
    const firstArea = seeded(DEVICE_KEY, 'tok-FIRST');
    const secondArea = seeded(DEVICE_KEY, 'tok-SECOND');
    const swappable: { localStorage: unknown } = { localStorage: firstArea };
    const swapGate = createAuthTokenGate(DEVICE_URI, DEVICE_DB, swappable, 'device');
    expect(swapGate.tokenForNextAttempt()).toBe('tok-FIRST');
    swappable.localStorage = secondArea;
    expect(swapGate.tokenForNextAttempt()).toBe('tok-SECOND');
    swapGate.onConnected('tok-NEW');
    expect(secondArea.getItem(DEVICE_KEY), 'the write goes to the current object').toBe('tok-NEW');
    expect(firstArea.getItem(DEVICE_KEY), 'the replaced object is left alone').toBe('tok-FIRST');
  });

  it('a device gate never reads the sessionStorage property, and a token sitting there under the same key is neither returned nor overwritten [lpw-2.1]', () => {
    const session = seeded(DEVICE_KEY, 'tok-SESSION');
    const local = new FakeSessionStorage();
    const { host, reads } = hostWithAreas(session, local);
    const gate = createAuthTokenGate(DEVICE_URI, DEVICE_DB, host, 'device');
    expect(gate.tokenForNextAttempt(), 'localStorage is empty: no token').toBeUndefined();
    gate.onConnected('tok-D');
    gate.onConnectFailed(AUTH_ERR);
    gate.onConnectFailed(new Error('network down'));
    expect(gate.tokenForNextAttempt()).toBe('tok-D');
    expect(reads.local, 'liveness: the device gate read localStorage').toBeGreaterThan(0);
    expect(reads.session, 'zero reads of the sessionStorage property').toBe(0);
    expect(session.calls, 'zero calls on sessionStorage').toEqual([]);
    expect(session.getItem(DEVICE_KEY), 'the per-tab token is untouched').toBe('tok-SESSION');
  });

  it('a device gate works through a host whose sessionStorage getter throws, never touching it [lpw-2.1]', () => {
    const local = new FakeSessionStorage();
    const { host, attempts } = hostThrowingOn('sessionStorage', local);
    const gate = createAuthTokenGate(DEVICE_URI, DEVICE_DB, host, 'device');
    expect(() => gate.onConnected('tok-D')).not.toThrow();
    expect(gate.tokenForNextAttempt()).toBe('tok-D');
    expect(local.getItem(DEVICE_KEY)).toBe('tok-D');
    local.setItem(DEVICE_KEY, 'tok-PRIOR');
    expect(createAuthTokenGate(DEVICE_URI, DEVICE_DB, host, 'device').tokenForNextAttempt()).toBe(
      'tok-PRIOR',
    );
    expect(attempts.n, 'zero attempts to read the sessionStorage property').toBe(0);
  });
});

describe('createAuthTokenGate in tab mode: the reconnect token never touches localStorage', () => {
  it('a tab gate never reads the localStorage property, and a token sitting there under the same key is neither returned nor overwritten [lpw-2.2]', () => {
    const session = new FakeSessionStorage();
    const local = seeded(DEVICE_KEY, 'tok-LOCAL');
    const { host, reads } = hostWithAreas(session, local);
    const gate = createAuthTokenGate(DEVICE_URI, DEVICE_DB, host, 'tab');
    expect(gate.tokenForNextAttempt(), 'sessionStorage is empty: no token').toBeUndefined();
    gate.onConnected('tok-T');
    expect(gate.tokenForNextAttempt()).toBe('tok-T');
    expect(session.calls.filter((c) => c.op === 'setItem')).toEqual([
      { op: 'setItem', key: DEVICE_KEY, value: 'tok-T' },
    ]);
    expect(reads.session, 'liveness: the tab gate read sessionStorage').toBeGreaterThan(0);
    expect(reads.local, 'zero reads of the localStorage property').toBe(0);
    expect(local.calls, 'zero calls on localStorage').toEqual([]);
    expect(local.getItem(DEVICE_KEY), 'the device token is untouched').toBe('tok-LOCAL');
  });

  it('a tab gate works through a host whose localStorage getter throws, never touching it [lpw-2.2]', () => {
    const session = new FakeSessionStorage();
    const { host, attempts } = hostThrowingOn('localStorage', session);
    const gate = createAuthTokenGate(DEVICE_URI, DEVICE_DB, host, 'tab');
    expect(() => gate.onConnected('tok-T')).not.toThrow();
    expect(gate.tokenForNextAttempt()).toBe('tok-T');
    expect(session.getItem(DEVICE_KEY)).toBe('tok-T');
    expect(attempts.n, 'zero attempts to read the localStorage property').toBe(0);
  });

  it('with sessionStorage empty, absent or throwing, a tab gate never supplies the token sitting in localStorage and writes nothing there [lpw-2.2]', () => {
    const cases: readonly (readonly [string, (local: FakeSessionStorage) => TokenStorageHost])[] = [
      [
        'sessionStorage empty',
        (local) => ({ sessionStorage: new FakeSessionStorage(), localStorage: local }),
      ],
      ['sessionStorage absent', (local) => ({ localStorage: local })],
      ['sessionStorage getter throws', (local) => hostThrowingOn('sessionStorage', local).host],
    ];
    for (const [label, makeHost] of cases) {
      const local = seeded(DEVICE_KEY, 'tok-LOCAL');
      const host = makeHost(local);
      // The seed is real: a device gate over the same host does return it.
      expect(
        createAuthTokenGate(DEVICE_URI, DEVICE_DB, host, 'device').tokenForNextAttempt(),
        `${label}: precondition, the device gate sees the seeded token`,
      ).toBe('tok-LOCAL');
      local.calls.splice(0);
      const gate = createAuthTokenGate(DEVICE_URI, DEVICE_DB, host, 'tab');
      expect(gate.tokenForNextAttempt(), label).toBeUndefined();
      expect(() => gate.onConnected('tok-T'), label).not.toThrow();
      expect(() => gate.onConnectFailed(AUTH_ERR), label).not.toThrow();
      expect(local.calls, `${label}: zero calls on localStorage`).toEqual([]);
      expect(local.getItem(DEVICE_KEY), `${label}: the device token is untouched`).toBe(
        'tok-LOCAL',
      );
    }
  });

  it('a persistence value outside the type keeps the token in sessionStorage, and only exactly device reads localStorage [lpw-2.2]', () => {
    // Positive control: exactly 'device' over the same host shape DOES return the localStorage
    // token, so the negatives below cannot pass on a gate that never reads localStorage.
    {
      const session = new FakeSessionStorage();
      const local = seeded(DEVICE_KEY, 'tok-LOCAL');
      const { host, reads } = hostWithAreas(session, local);
      expect(
        createAuthTokenGate(DEVICE_URI, DEVICE_DB, host, 'device').tokenForNextAttempt(),
        'control: exactly device supplies the localStorage token',
      ).toBe('tok-LOCAL');
      expect(reads.local, 'control: the device gate read localStorage').toBeGreaterThan(0);
    }
    const outside: readonly unknown[] = [
      undefined,
      null,
      '',
      'DEVICE',
      'Device',
      'device ',
      ' device',
      'local',
      'localStorage',
      '__proto__',
      0,
      1,
      true,
      {},
      ['device'],
    ];
    for (const value of outside) {
      const label = `persistence ${String(JSON.stringify(value))}`;
      const session = new FakeSessionStorage();
      const local = seeded(DEVICE_KEY, 'tok-LOCAL');
      const { host, reads } = hostWithAreas(session, local);
      const gate = createAuthTokenGate(
        DEVICE_URI,
        DEVICE_DB,
        host,
        value as unknown as TokenPersistence,
      );
      expect(gate.tokenForNextAttempt(), `${label}: the localStorage token is not supplied`).toBe(
        undefined,
      );
      gate.onConnected('tok-X');
      expect(
        session.calls.filter((c) => c.op === 'setItem'),
        `${label}: the token is written to sessionStorage under the key`,
      ).toEqual([{ op: 'setItem', key: DEVICE_KEY, value: 'tok-X' }]);
      expect(gate.tokenForNextAttempt(), `${label}: the per-tab token is supplied`).toBe('tok-X');
      expect(reads.local, `${label}: zero reads of the localStorage property`).toBe(0);
      expect(local.calls, `${label}: zero calls on localStorage`).toEqual([]);
      expect(local.getItem(DEVICE_KEY), `${label}: the device token is untouched`).toBe(
        'tok-LOCAL',
      );
    }
  });

  it('a tab gate whose sessionStorage write throws never falls back to localStorage [lpw-2.2]', () => {
    // Positive control: the same host shape with a working sessionStorage stores the token there.
    {
      const session = new FakeSessionStorage();
      const local = new FakeSessionStorage();
      const { host, reads } = hostWithAreas(session, local);
      const gate = createAuthTokenGate(DEVICE_URI, DEVICE_DB, host, 'tab');
      gate.onConnected('t');
      expect(session.getItem(DEVICE_KEY), 'control: stored per tab').toBe('t');
      expect(gate.tokenForNextAttempt(), 'control: supplied').toBe('t');
      expect(reads.local, 'control: localStorage never read').toBe(0);
    }
    const local = new FakeSessionStorage();
    const { host, reads } = hostWithAreas(new ThrowingSetStorage(), local);
    const gate = createAuthTokenGate(DEVICE_URI, DEVICE_DB, host, 'tab');
    expect(() => gate.onConnected('t')).not.toThrow();
    expect(reads.session, 'liveness: the tab gate reached sessionStorage').toBeGreaterThan(0);
    expect(reads.local, 'zero reads of the localStorage property').toBe(0);
    expect(local.calls, 'zero calls on localStorage').toEqual([]);
    expect(local.size).toBe(0);
    expect(gate.tokenForNextAttempt(), 'nothing stored anywhere').toBeUndefined();
  });
});

describe('createAuthTokenGate in device mode degrades silently when localStorage is unusable', () => {
  it('a device gate whose localStorage write throws never falls back to sessionStorage [lpw-2.3]', () => {
    // Positive control: the same host shape with a working localStorage stores the token there.
    {
      const session = new FakeSessionStorage();
      const local = new FakeSessionStorage();
      const { host, reads } = hostWithAreas(session, local);
      const gate = createAuthTokenGate(DEVICE_URI, DEVICE_DB, host, 'device');
      gate.onConnected('t');
      expect(local.getItem(DEVICE_KEY), 'control: stored on the device').toBe('t');
      expect(gate.tokenForNextAttempt(), 'control: supplied').toBe('t');
      expect(reads.session, 'control: sessionStorage never read').toBe(0);
    }
    const session = new FakeSessionStorage();
    const { host, reads } = hostWithAreas(session, new ThrowingSetStorage());
    const gate = createAuthTokenGate(DEVICE_URI, DEVICE_DB, host, 'device');
    expect(() => gate.onConnected('t')).not.toThrow();
    expect(reads.local, 'liveness: the device gate reached localStorage').toBeGreaterThan(0);
    expect(reads.session, 'zero reads of the sessionStorage property').toBe(0);
    expect(session.calls, 'zero calls on sessionStorage').toEqual([]);
    expect(session.size).toBe(0);
    expect(gate.tokenForNextAttempt(), 'nothing stored anywhere').toBeUndefined();
  });

  it('host undefined: no token, and onConnected / onConnectFailed do not throw [lpw-2.3]', () => {
    expectHealthyDeviceRoundTrip('host undefined');
    const gate = createAuthTokenGate(DEVICE_URI, DEVICE_DB, undefined, 'device');
    expect(gate.tokenForNextAttempt()).toBeUndefined();
    expect(() => gate.onConnected('t')).not.toThrow();
    expect(() => gate.onConnectFailed(AUTH_ERR)).not.toThrow();
    expect(gate.tokenForNextAttempt()).toBeUndefined();
  });

  it('host {}: no token, and onConnected / onConnectFailed do not throw [lpw-2.3]', () => {
    expectHealthyDeviceRoundTrip('host {}');
    const gate = createAuthTokenGate(DEVICE_URI, DEVICE_DB, {}, 'device');
    expect(gate.tokenForNextAttempt()).toBeUndefined();
    expect(() => gate.onConnected('t')).not.toThrow();
    expect(() => gate.onConnectFailed(AUTH_ERR)).not.toThrow();
    expect(gate.tokenForNextAttempt()).toBeUndefined();
  });

  /** The unusable localStorage shapes. Each builds the broken host around a sessionStorage that
   *  already holds a DIFFERENT token under the same key. */
  const BROKEN: readonly (readonly [string, (session: FakeSessionStorage) => TokenStorageHost])[] =
    [
      ['localStorage absent', (session) => ({ sessionStorage: session })],
      [
        'localStorage getter throws (SecurityError)',
        (session) => hostThrowingOn('localStorage', session).host,
      ],
      ['localStorage is null', (session) => ({ sessionStorage: session, localStorage: null })],
      ['localStorage is a number', (session) => ({ sessionStorage: session, localStorage: 42 })],
      [
        'localStorage getItem / setItem are not functions',
        (session) => ({
          sessionStorage: session,
          localStorage: { getItem: 'nope', setItem: 'nope' },
        }),
      ],
      [
        'localStorage setItem throws (QuotaExceededError)',
        (session) => ({ sessionStorage: session, localStorage: new ThrowingSetStorage() }),
      ],
      [
        'localStorage getItem throws',
        (session) => ({ sessionStorage: session, localStorage: new ThrowingGetStorage() }),
      ],
      ...([null, 42, { token: 'x' }, '', '   '] as const).map(
        (raw) =>
          [
            `localStorage holds a non-credential value ${JSON.stringify(raw)}`,
            (session: FakeSessionStorage): TokenStorageHost => ({
              sessionStorage: session,
              localStorage: { getItem: () => raw, setItem: () => {} },
            }),
          ] as const,
      ),
    ];

  for (const [label, makeHost] of BROKEN) {
    it(`${label}: no token, no throw, and no fallback to the token in sessionStorage [lpw-2.3]`, () => {
      expectHealthyDeviceRoundTrip(label);
      const session = seeded(DEVICE_KEY, 'tok-SESSION');
      const gate = createAuthTokenGate(DEVICE_URI, DEVICE_DB, makeHost(session), 'device');
      expect(() => gate.tokenForNextAttempt()).not.toThrow();
      expect(gate.tokenForNextAttempt(), 'no token, and not the per-tab one').toBeUndefined();
      expect(() => gate.onConnected('t')).not.toThrow();
      expect(() => gate.onConnectFailed(AUTH_ERR)).not.toThrow();
      expect(() => gate.onConnectFailed(new Error('network down'))).not.toThrow();
      expect(gate.tokenForNextAttempt(), 'still no token after the write').toBeUndefined();
      expect(session.getItem(DEVICE_KEY), 'the per-tab token is not overwritten').toBe(
        'tok-SESSION',
      );
      expect(
        session.calls.filter((c) => c.op === 'setItem'),
        'nothing written to sessionStorage',
      ).toEqual([]);
    });
  }
});

describe('createAuthTokenGate in device mode: the same rejection-suppression rule', () => {
  it('supplies the stored token at 0 and THRESHOLD-1 rejections, withholds it at the threshold, and leaves it in localStorage [lpw-2.8]', () => {
    const local = seeded(DEVICE_KEY, 'tok-STALE');
    const gate = createAuthTokenGate(DEVICE_URI, DEVICE_DB, { localStorage: local }, 'device');
    expect(gate.tokenForNextAttempt(), '0 rejections').toBe('tok-STALE');
    for (let i = 0; i < AUTH_REJECT_SUPPRESS_THRESHOLD - 1; i += 1) {
      gate.onConnectFailed(AUTH_ERR);
    }
    expect(gate.tokenForNextAttempt(), 'THRESHOLD-1 rejections').toBe('tok-STALE');
    gate.onConnectFailed(AUTH_ERR);
    expect(gate.tokenForNextAttempt(), 'THRESHOLD rejections: withheld').toBeUndefined();
    expect(local.getItem(DEVICE_KEY), 'withheld, never deleted').toBe('tok-STALE');
    expect(local.size).toBe(1);
  });

  it('a non-auth failure neither counts nor resets the device counter [lpw-2.8]', () => {
    const local = seeded(DEVICE_KEY, 'tok-STALE');
    const gate = createAuthTokenGate(DEVICE_URI, DEVICE_DB, { localStorage: local }, 'device');
    for (let i = 0; i < 3 * AUTH_REJECT_SUPPRESS_THRESHOLD; i += 1) {
      gate.onConnectFailed(new Error('network down'));
      expect(gate.tokenForNextAttempt(), `outage failure ${i + 1}`).toBe('tok-STALE');
    }
    for (let i = 0; i < AUTH_REJECT_SUPPRESS_THRESHOLD - 1; i += 1) {
      gate.onConnectFailed(AUTH_ERR);
    }
    gate.onConnectFailed(new Error('network down'));
    expect(gate.tokenForNextAttempt(), 'the network error did not reach the threshold').toBe(
      'tok-STALE',
    );
    gate.onConnectFailed(AUTH_ERR);
    expect(
      gate.tokenForNextAttempt(),
      'the network error did not reset: this rejection reaches the threshold',
    ).toBeUndefined();
  });

  it('onConnected resets the device counter and overwrites the stored token, which the next attempt supplies [lpw-2.8]', () => {
    const local = seeded(DEVICE_KEY, 'tok-STALE');
    const gate = createAuthTokenGate(DEVICE_URI, DEVICE_DB, { localStorage: local }, 'device');
    for (let i = 0; i < AUTH_REJECT_SUPPRESS_THRESHOLD; i += 1) {
      gate.onConnectFailed(AUTH_ERR);
    }
    expect(gate.tokenForNextAttempt()).toBeUndefined();
    gate.onConnected('tok-FRESH');
    expect(local.getItem(DEVICE_KEY), 'overwritten in localStorage').toBe('tok-FRESH');
    expect(gate.tokenForNextAttempt()).toBe('tok-FRESH');
    for (let i = 0; i < AUTH_REJECT_SUPPRESS_THRESHOLD - 1; i += 1) {
      gate.onConnectFailed(AUTH_ERR);
    }
    expect(gate.tokenForNextAttempt(), 'the counter restarted from 0').toBe('tok-FRESH');
  });
});

describe('the account-kind marker stays per tab whatever the token persistence', () => {
  it('writeAuthKind writes the account marker to sessionStorage only, with zero localStorage reads [lpw-2.4]', () => {
    const session = new FakeSessionStorage();
    const local = new FakeSessionStorage();
    const { host, reads } = hostWithAreas(session, local);
    writeAuthKind(host, DEVICE_URI, DEVICE_DB, 'account');
    expect(session.getItem(authKindStorageKey(DEVICE_URI, DEVICE_DB))).toBe('account');
    expect(reads.local, 'zero reads of the localStorage property').toBe(0);
    expect(local.calls).toEqual([]);
    expect(local.size).toBe(0);
  });

  it('readAuthKind and wasEverAuthenticated ignore an account marker planted in localStorage [lpw-2.4]', () => {
    const session = new FakeSessionStorage();
    const local = seeded(authKindStorageKey(DEVICE_URI, DEVICE_DB), 'account');
    const { host, reads } = hostWithAreas(session, local);
    expect(readAuthKind(host, DEVICE_URI, DEVICE_DB)).toBe('anon');
    expect(wasEverAuthenticated(host, DEVICE_URI, DEVICE_DB)).toBe(false);
    expect(reads.local, 'zero reads of the localStorage property').toBe(0);
    // The positive: the same marker in sessionStorage is read.
    session.setItem(authKindStorageKey(DEVICE_URI, DEVICE_DB), 'account');
    expect(readAuthKind(host, DEVICE_URI, DEVICE_DB)).toBe('account');
    expect(wasEverAuthenticated(host, DEVICE_URI, DEVICE_DB)).toBe(true);
  });
});

// ===========================================================================
// A pinned target: in the desktop shell, a `wss:` document carrying a fingerprint keys the
// reconnect token on `(fingerprint, db)`, so the player keeps their identity when the server's
// address changes. Every other page keys it on `(uri, db)`.
// ===========================================================================

const PIN = 'a1b2c3d4'.repeat(8);
const OTHER_PIN = '0f'.repeat(32);
const PIN_DB = 'realm_pinned';
const FIRST_URI = 'wss://203.0.113.5:24000';
const MOVED_URI = 'wss://198.51.100.9:31000';
const LOOPBACK_URI = 'ws://127.0.0.1:3000';
/** The key of (PIN, PIN_DB), written out by hand. */
const PINNED_KEY = `mr.authToken.v1|spki%3A${PIN}|${PIN_DB}`;

const pinnedDoc = (uri: string, db: string = PIN_DB, fingerprint: string = PIN) => ({
  connection: { uri, db, kind: 'private', fingerprint },
  host: 'desktop',
});

/** A page host with both storage areas and `doc` as its own shell document. */
function pageHost(
  doc: unknown,
  sessionStorage: unknown,
  localStorage: unknown,
): TokenStorageHost & Record<string, unknown> {
  return { sessionStorage, localStorage, [SHELL_CONFIG_GLOBAL]: doc };
}

describe('createAuthTokenGate for a pinned target: the token follows the certificate', () => {
  it.each([
    'device',
    'tab',
  ] as const)('[lpw-18.6] a %s token stored at one address is supplied at another with the same fingerprint', (persistence) => {
    const used = new FakeSessionStorage();
    const other = new FakeSessionStorage();
    const hostAt = (uri: string) =>
      persistence === 'device'
        ? pageHost(pinnedDoc(uri), other, used)
        : pageHost(pinnedDoc(uri), used, other);
    createAuthTokenGate(FIRST_URI, PIN_DB, hostAt(FIRST_URI), persistence).onConnected('tok-PIN');
    expect(used.calls.filter((c) => c.op === 'setItem')).toEqual([
      { op: 'setItem', key: PINNED_KEY, value: 'tok-PIN' },
    ]);
    const moved = createAuthTokenGate(MOVED_URI, PIN_DB, hostAt(MOVED_URI), persistence);
    expect(moved.tokenForNextAttempt()).toBe('tok-PIN');
    expect(other.calls, 'the other storage area is never called').toEqual([]);
  });

  it('[lpw-18.6] a pinned token is not supplied to another fingerprint at the same address', () => {
    const local = seeded(PINNED_KEY, 'tok-PIN');
    const gateFor = (fingerprint: string) => {
      const doc = pinnedDoc(FIRST_URI, PIN_DB, fingerprint);
      return createAuthTokenGate(FIRST_URI, PIN_DB, pageHost(doc, undefined, local), 'device');
    };
    expect(gateFor(PIN).tokenForNextAttempt(), 'control: its own fingerprint').toBe('tok-PIN');
    expect(gateFor(OTHER_PIN).tokenForNextAttempt()).toBeUndefined();
  });

  it('[lpw-18.6] a pinned token is not supplied to another database of the same server', () => {
    const local = seeded(PINNED_KEY, 'tok-PIN');
    const gateFor = (db: string) => {
      const doc = pinnedDoc(FIRST_URI, db);
      return createAuthTokenGate(FIRST_URI, db, pageHost(doc, undefined, local), 'device');
    };
    expect(gateFor(PIN_DB).tokenForNextAttempt(), 'control: its own database').toBe('tok-PIN');
    expect(gateFor('realm_other').tokenForNextAttempt()).toBeUndefined();
  });

  it('[lpw-18.6] forgetDeviceTokens removes a pinned token too', () => {
    const local = new FakeRemovableStorage([['unrelated', 'other-app']]);
    const host = pageHost(pinnedDoc(FIRST_URI), undefined, local);
    const gate = createAuthTokenGate(FIRST_URI, PIN_DB, host, 'device');
    gate.onConnected('tok-PIN');
    forgetDeviceTokens(host);
    expect(local.removed).toEqual([PINNED_KEY]);
    expect(gate.tokenForNextAttempt()).toBeUndefined();
  });
});

describe('createAuthTokenGate for any other page: the token stays under (uri, db)', () => {
  type MakeHost = (storage: FakeSessionStorage) => TokenStorageHost;
  const withDoc =
    (doc: unknown): MakeHost =>
    (storage) =>
      pageHost(doc, undefined, storage);

  const UNPINNED: ReadonlyArray<readonly [label: string, uri: string, makeHost: MakeHost]> = [
    ['no document', FIRST_URI, (storage) => ({ localStorage: storage })],
    [
      'a document with no fingerprint',
      FIRST_URI,
      withDoc({ connection: { uri: FIRST_URI, db: PIN_DB, kind: 'private' }, host: 'desktop' }),
    ],
    ['a ws: loopback document with a fingerprint', LOOPBACK_URI, withDoc(pinnedDoc(LOOPBACK_URI))],
    [
      'a browser`s document with a fingerprint',
      FIRST_URI,
      withDoc({ connection: pinnedDoc(FIRST_URI).connection }),
    ],
    ['a document naming another uri', FIRST_URI, withDoc(pinnedDoc(MOVED_URI))],
    ['a document naming another db', FIRST_URI, withDoc(pinnedDoc(FIRST_URI, 'realm_other'))],
    [
      'a document whose connection getter throws',
      FIRST_URI,
      withDoc({
        host: 'desktop',
        get connection(): unknown {
          throw new Error('accessor refused');
        },
      }),
    ],
    [
      'an inherited document',
      FIRST_URI,
      (storage) =>
        Object.assign(Object.create({ [SHELL_CONFIG_GLOBAL]: pinnedDoc(FIRST_URI) }) as object, {
          localStorage: storage,
        }),
    ],
  ];

  it.each(
    UNPINNED,
  )('[lpw-18.6] with %s the gate reads and writes exactly the (uri, db) key', (_label, uri, makeHost) => {
    const ownKey = `mr.authToken.v1|${encodeURIComponent(uri)}|${encodeURIComponent(PIN_DB)}`;
    const storage = seeded(PINNED_KEY, 'tok-PINNED');
    const gate = createAuthTokenGate(uri, PIN_DB, makeHost(storage), 'device');
    expect(gate.tokenForNextAttempt(), 'the pinned token is not supplied').toBeUndefined();
    storage.setItem(ownKey, 'tok-OWN');
    storage.calls.splice(0);
    expect(gate.tokenForNextAttempt()).toBe('tok-OWN');
    gate.onConnected('tok-NEW');
    expect(storage.calls).toEqual([
      { op: 'getItem', key: ownKey },
      { op: 'setItem', key: ownKey, value: 'tok-NEW' },
    ]);
    expect(storage.getItem(PINNED_KEY), 'the pinned token is untouched').toBe('tok-PINNED');
  });
});

describe('reconnectKey', () => {
  it('[lpw-18.6] without a fingerprint is the encoded uri and db', () => {
    expect(reconnectKey(DEVICE_URI, DEVICE_DB, undefined)).toBe(DEVICE_KEY);
  });

  it('[lpw-18.6] with a fingerprint is the encoded fingerprint name and db, whatever the uri', () => {
    expect(reconnectKey(FIRST_URI, PIN_DB, PIN)).toBe(PINNED_KEY);
    expect(reconnectKey(MOVED_URI, PIN_DB, PIN)).toBe(PINNED_KEY);
    expect(reconnectKey(FIRST_URI, 'd|b', PIN)).toBe(`mr.authToken.v1|spki%3A${PIN}|d%7Cb`);
  });

  it('[lpw-18.6] a key with a fingerprint never equals one without, for any ws: or wss: uri', () => {
    const arbWsUri = fc
      .tuple(fc.constantFrom('ws', 'wss', 'WS', 'WSS'), fc.string({ maxLength: 30 }))
      .map(([scheme, rest]) => `${scheme}://${rest}`);
    const arbDb = fc.stringMatching(/^[A-Za-z0-9_-]{1,16}$/);
    const arbPin = fc.stringMatching(/^[A-Za-z0-9_-]{1,128}$/);
    fc.assert(
      fc.property(arbWsUri, arbWsUri, arbDb, arbDb, arbPin, (uri, pinnedUri, db, pinnedDb, pin) => {
        expect(reconnectKey(uri, db, undefined)).not.toBe(reconnectKey(pinnedUri, pinnedDb, pin));
      }),
    );
  });
});

// ===========================================================================
// The token a friends server's door gave this tab: written like a connection's own, and held by
// the gate so that a tab whose storage takes no write still presents it.
// ===========================================================================

describe('keepFromDoor: the token a server`s door gave the tab', () => {
  const DOOR_URI = 'wss://friends.example:8443';
  const DOOR_DB = 'realm_door';
  /** The key of (DOOR_URI, DOOR_DB), written out by hand. */
  const DOOR_KEY = 'mr.authToken.v1|wss%3A%2F%2Ffriends.example%3A8443|realm_door';

  const gateOver = (host: TokenStorageHost | undefined) =>
    createAuthTokenGate(DOOR_URI, DOOR_DB, host, 'tab');

  /** A tab area holding a stale token that takes no write. */
  const stuckArea = () => ({
    getItem: (key: string): string | null => (key === DOOR_KEY ? 'tok-STALE' : null),
    setItem: (_key: string, value: string): void => {
      throw new Error(`QuotaExceededError: ${value}`);
    },
  });

  it('a browser keeps a friends server`s token per tab acs-18.3', () => {
    expect(tokenPersistenceFor('private', false)).toBe('tab');
  });

  it('is written to sessionStorage under the target`s reconnect key acs-18.1', () => {
    const session = new FakeSessionStorage();
    gateOver(hostWithStorage(session)).keepFromDoor('tok-DOOR');
    expect(session.calls.filter((c) => c.op === 'setItem')).toEqual([
      { op: 'setItem', key: DOOR_KEY, value: 'tok-DOOR' },
    ]);
    expect(DOOR_KEY).toBe(reconnectKey(DOOR_URI, DOOR_DB, undefined));
  });

  it('is the token of the next attempt acs-18.1', () => {
    const gate = gateOver(hostWithStorage(seeded(DOOR_KEY, 'tok-STALE')));
    expect(gate.tokenForNextAttempt(), 'control: the stored token').toBe('tok-STALE');
    gate.keepFromDoor('tok-DOOR');
    expect(gate.tokenForNextAttempt()).toBe('tok-DOOR');
  });

  it('is found by the next page load of the same tab acs-18.4', () => {
    const host = hostWithStorage(new FakeSessionStorage());
    gateOver(host).keepFromDoor('tok-DOOR');
    expect(gateOver(host).tokenForNextAttempt()).toBe('tok-DOOR');
  });

  it.each<{ label: string; session: () => unknown }>([
    { label: 'works', session: () => new FakeSessionStorage() },
    { label: 'takes no write', session: stuckArea },
    { label: 'is absent', session: () => undefined },
  ])('never touches localStorage when sessionStorage $label acs-18.3', ({ session }) => {
    const local = seeded(DOOR_KEY, 'tok-LOCAL');
    const { host, reads } = hostWithAreas(session(), local);
    const gate = gateOver(host);
    gate.keepFromDoor('tok-DOOR');
    expect(gate.tokenForNextAttempt()).toBe('tok-DOOR');
    expect(reads.session, 'liveness: the gate reached sessionStorage').toBeGreaterThan(0);
    expect(reads.local, 'zero reads of the localStorage property').toBe(0);
    expect(local.calls).toEqual([]);
  });

  it.each<{ label: string; host: () => TokenStorageHost | undefined }>([
    {
      label: 'a write throws while a stale token is stored',
      host: () => hostWithStorage(stuckArea()),
    },
    { label: 'a read throws', host: () => hostWithStorage(new ThrowingGetStorage()) },
    {
      label: 'the sessionStorage property throws',
      host: () => hostThrowingOn('sessionStorage', undefined).host,
    },
    { label: 'there is no host', host: () => undefined },
  ])('is supplied from memory, also after one rejection, when $label acs-18.1', ({ host }) => {
    const gate = gateOver(host());
    gate.keepFromDoor('tok-DOOR');
    expect(gate.tokenForNextAttempt()).toBe('tok-DOOR');
    gate.onConnectFailed(AUTH_ERR);
    expect(gate.tokenForNextAttempt()).toBe('tok-DOOR');
  });

  it('is withheld after two credential rejections acs-18.1', () => {
    const gate = gateOver(hostWithStorage(stuckArea()));
    gate.keepFromDoor('tok-DOOR');
    gate.onConnectFailed(AUTH_ERR);
    gate.onConnectFailed(AUTH_ERR);
    expect(gate.tokenForNextAttempt()).toBeUndefined();
  });

  it('starts the count of rejections again acs-18.1', () => {
    const gate = gateOver(hostWithStorage(new FakeSessionStorage()));
    gate.onConnectFailed(AUTH_ERR);
    gate.keepFromDoor('tok-DOOR');
    gate.onConnectFailed(AUTH_ERR);
    expect(gate.tokenForNextAttempt(), 'one rejection since the door').toBe('tok-DOOR');
  });

  it('is supplied when an earlier token is already withheld acs-18.1', () => {
    const gate = gateOver(hostWithStorage(seeded(DOOR_KEY, 'tok-STALE')));
    gate.onConnectFailed(AUTH_ERR);
    gate.onConnectFailed(AUTH_ERR);
    expect(gate.tokenForNextAttempt(), 'control: the stale token is withheld').toBeUndefined();
    gate.keepFromDoor('tok-DOOR');
    expect(gate.tokenForNextAttempt()).toBe('tok-DOOR');
  });

  it('is still held after a connection with the same token acs-18.1', () => {
    const gate = gateOver(hostWithStorage(stuckArea()));
    gate.keepFromDoor('tok-DOOR');
    gate.onConnected('tok-DOOR');
    expect(gate.tokenForNextAttempt()).toBe('tok-DOOR');
  });

  it('is forgotten after a connection with another token, and the area answers acs-18.1', () => {
    const gate = gateOver(hostWithStorage(stuckArea()));
    gate.keepFromDoor('tok-DOOR');
    gate.onConnected('tok-OTHER');
    expect(gate.tokenForNextAttempt()).toBe('tok-STALE');
  });

  describe('reaches no log', () => {
    let logged = 0;
    beforeEach(() => {
      logged = 0;
      for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
        vi.spyOn(console, method).mockImplementation(() => {
          logged += 1;
        });
      }
    });
    afterEach(() => {
      vi.restoreAllMocks();
    });

    it.each<{ label: string; session: () => unknown }>([
      { label: 'the area takes the write', session: () => new FakeSessionStorage() },
      { label: 'the write fails with the token in its message', session: stuckArea },
    ])('when $label acs-18.3', ({ session }) => {
      const gate = gateOver(hostWithStorage(session()));
      gate.keepFromDoor('tok-DOOR');
      expect(gate.tokenForNextAttempt()).toBe('tok-DOOR');
      expect(logged).toBe(0);
    });
  });
});
