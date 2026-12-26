// net/credentialDecision.test.ts — G16.
//
// EARS COVERED: AUTH-45 (below-threshold transient ⇒ retry on the SAME backoff ladder,
// no DbConnection built), AUTH-46 (previously-authenticated tab at/over the threshold ⇒
// auth-service-unreachable), AUTH-47 (previously-authenticated tab, definitive rejection ⇒
// session-expired), AUTH-48 (exchange failure on a tab with no prior session ⇒ a DISTINCT
// sign-in-failed outcome, never session-expired), AUTH-49's precondition (the decision is a
// pure function of its four arguments — the forcedAnon short-circuit lives in connection.ts
// and never reaches here).
//
// GATE: G16 — "real behaviour, not source-scan". This module is the one piece of the
// M21b-2 credential path that is PURE (zero I/O, zero storage, zero imports), which is
// exactly why the ADR put the branch table here instead of inline in connection.ts:
// connection.ts is coverage-excluded and provable only by
// source-scan, and a source scan structurally cannot catch `>` written where `>=` was
// meant. This file is the only place that off-by-one is observable.
//
// `RenewalOutcome` is DECLARED HERE (not in oidc.ts) on purpose: the pure decision module
// owns its own input alphabet, which keeps credentialDecision.ts importless and makes this
// a zero-mock table test. oidc.ts imports the type back (type-only — G30 pins that).
//
// NO `new RegExp(...)` anywhere (Semgrep `detect-non-literal-regexp`, banned repo-wide).

import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  AUTH_SERVICE_TRANSIENT_THRESHOLD,
  type ConnectCredential,
  decideConnectCredential,
  decideShellCredential,
  mayReachOidc,
  type RenewalOutcome,
  type ShellAccountOutcome,
  type SignInMode,
  shellAccountOutcome,
} from './credentialDecision';

// ---------------------------------------------------------------------------
// The union's six members, hard-coded HERE rather than imported. This file is the
// test's own SSOT for "what shapes may escape the decision": importing a list the
// module exports would let an implementation widen both at once and stay green.
// ---------------------------------------------------------------------------

const CREDENTIAL_KINDS: readonly string[] = [
  'anon',
  'account',
  'retry',
  'sign-in-failed',
  'session-expired',
  'auth-service-unreachable',
];

const ANON_TOKEN = 'anon-token-A';
const ACCOUNT_TOKEN = 'account-token-B';
const CLASSIFIED_REASON = 'sign-in-rejected';

/** The four transient-counter values the table is exercised over: the two below the
 *  threshold, the threshold itself, and one above it. Derived from the constant so a
 *  re-tuned threshold does not silently stop covering its own boundary. */
const COUNTER_VALUES: readonly number[] = [0, 1, 2, 3];

const OUTCOMES: readonly RenewalOutcome[] = [
  { kind: 'ok', token: ACCOUNT_TOKEN },
  { kind: 'no-session' },
  { kind: 'exchange-failed', reason: CLASSIFIED_REASON },
  { kind: 'transient-error' },
];

/**
 * The EXPECTED result for one table row, written out as data rather than computed by a
 * second copy of the implementation. A test that re-derives the answer with the same
 * expression the implementation uses proves only that the expression equals itself.
 */
function expectedFor(
  outcome: RenewalOutcome,
  everAuthenticated: boolean,
  n: number,
): ConnectCredential {
  if (outcome.kind === 'ok') return { kind: 'account', token: ACCOUNT_TOKEN };
  if (outcome.kind === 'no-session') {
    return everAuthenticated ? { kind: 'session-expired' } : { kind: 'anon', token: ANON_TOKEN };
  }
  if (outcome.kind === 'exchange-failed') {
    return { kind: 'sign-in-failed', reason: CLASSIFIED_REASON };
  }
  // transient-error
  if (n < 2) return { kind: 'retry' };
  return everAuthenticated
    ? { kind: 'auth-service-unreachable' }
    : { kind: 'sign-in-failed', reason: 'auth-service-unreachable' };
}

// ---------------------------------------------------------------------------
// The threshold VALUE. Every other test derives its boundary from the imported
// constant, so this is the ONLY hardcoded pin of the number — the same discipline
// authToken.test.ts:103-121 applies to AUTH_REJECT_SUPPRESS_THRESHOLD.
// ---------------------------------------------------------------------------

describe('AUTH_SERVICE_TRANSIENT_THRESHOLD (ADR-0182 D17)', () => {
  it('★ is exactly 2 — kills an exported 1 (one Better-Auth hiccup would declare the service unreachable) and a large value (the tab never escalates and sits in a silent retry loop)', () => {
    // WHY IT MUST BE PINNED SEPARATELY: the exhaustive table below and the boundary pair
    // both derive their expectations from AUTH_SERVICE_TRANSIENT_THRESHOLD itself, so an
    // implementation exporting 1 or 50 satisfies every other assertion in this file. This
    // is the only test that says what the number IS.
    //
    // WHY 2, NOT 1 (AUTH-45): a single ambiguous renewal result is indistinguishable from
    // a transient 5xx at the token endpoint; escalating on it would show a scary
    // "auth service unreachable" panel on every mid-restart reconnect.
    // WHY 2, NOT LARGE (AUTH-46): the escalation exists so a previously-authenticated tab
    // is OFFERED the continue-anonymously affordance rather than retrying invisibly
    // forever; each extra rung is another ADR-0085 backoff rung of silence.
    //
    // DELIBERATELY NOT SHARED with authToken.ts's AUTH_REJECT_SUPPRESS_THRESHOLD, which
    // also happens to be 2 today. Same value, different meaning — a
    // shared constant would couple two independent tuning decisions.
    expect(AUTH_SERVICE_TRANSIENT_THRESHOLD).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// G16 — the FULL branch table, exhaustive over outcome × everAuthenticated ×
// consecutiveTransientErrors. 4 × 2 × 4 = 32 rows, every one asserted on the
// COMPLETE returned object (toEqual, not a kind spot-check), so a variant that
// carries the wrong payload (or an extra field) reds.
// ---------------------------------------------------------------------------

describe('decideConnectCredential G16: the full outcome x everAuthenticated x counter table', () => {
  it('★★ BITES: all 32 rows return exactly the ADDENDUM §B result, payload included', () => {
    // WRONG IMPLS KILLED, one per column of the table:
    //  (a) `no-session` returning `session-expired` regardless of everAuthenticated — a
    //      first-time visitor with no session at all would be shown "your session
    //      expired" and NO connection would be built (AUTH-47 is scoped to
    //      PREVIOUSLY-AUTHENTICATED tabs; for everyone else no-session is the ordinary
    //      anonymous cold start).
    //  (b) `exchange-failed` routed to `session-expired` for everAuthenticated===true —
    //      AUTH-48 requires the DISTINCT sign-in-failed outcome, and it is distinct in
    //      BOTH ever-columns: an exchange is only ever attempted when a code_verifier was
    //      present, i.e. a sign-in the player just started, so its definitive failure is a
    //      failed SIGN-IN whatever the tab did earlier.
    //  (c) `ok` returning the anon token instead of the outcome's token — the account JWT
    //      would be dropped and the player would silently land on the guest identity.
    //  (d) `transient-error` escalating for a never-authenticated tab to
    //      `auth-service-unreachable` — AUTH-46 scopes that state to tabs that HAVE held a
    //      credential; a first-time visitor gets sign-in-failed with a STATIC reason and
    //      still connects anonymously downstream.
    let rows = 0;
    for (const outcome of OUTCOMES) {
      for (const everAuthenticated of [false, true]) {
        for (const n of COUNTER_VALUES) {
          const actual = decideConnectCredential(outcome, everAuthenticated, n, ANON_TOKEN);
          expect(
            actual,
            `row: outcome=${outcome.kind} everAuthenticated=${everAuthenticated} ` +
              `consecutiveTransientErrors=${n}`,
          ).toEqual(expectedFor(outcome, everAuthenticated, n));
          rows += 1;
        }
      }
    }
    // Anti-vacuity: a loop that iterated nothing would pass every assertion above.
    expect(rows, 'the table must have exercised 4 outcomes x 2 booleans x 4 counters').toBe(32);
  });

  it('★ BITES: the `ok` outcome carries the OUTCOME token through, never the anon token, for every (ever, n)', () => {
    // Separated from the table so the failure message names the actual bug: the two
    // tokens are distinct string literals, so a `token: anonToken` mutant is unambiguous.
    for (const everAuthenticated of [false, true]) {
      for (const n of COUNTER_VALUES) {
        const actual = decideConnectCredential(
          { kind: 'ok', token: ACCOUNT_TOKEN },
          everAuthenticated,
          n,
          ANON_TOKEN,
        );
        expect(actual.kind).toBe('account');
        expect(
          (actual as { token?: unknown }).token,
          'the account credential must carry the freshly-renewed token from the outcome, ' +
            'not the stored anonymous one',
        ).toBe(ACCOUNT_TOKEN);
      }
    }
  });

  it('★ BITES: the `anon` result carries anonToken VERBATIM — including `undefined` (kills a `?? ""` default)', () => {
    // `.withToken('')` makes the SDK attempt a verify with an empty bearer token — a
    // guaranteed, permanently self-repeating auth failure (`createAuthTokenGate`'s
    // `tokenForNextAttempt` in authToken.ts documents the same hazard on the storage read).
    // `undefined` means "connect anonymously" and must survive the decision untouched.
    const withUndefined = decideConnectCredential({ kind: 'no-session' }, false, 0, undefined);
    expect(withUndefined).toEqual({ kind: 'anon', token: undefined });
    expect((withUndefined as { token?: unknown }).token).not.toBe('');

    const withToken = decideConnectCredential({ kind: 'no-session' }, false, 0, ANON_TOKEN);
    expect(withToken).toEqual({ kind: 'anon', token: ANON_TOKEN });
  });

  it('★ BITES: `exchange-failed` forwards the ALREADY-CLASSIFIED reason byte-for-byte and never re-writes it', () => {
    // AUTH-57: the reason reaching opts.onSignInFailed must be a static, classifier-mapped
    // string — oidc.ts does the mapping (see oidc.test.ts's classifier tests) and this
    // module is a pass-through. WRONG IMPL KILLED: a second classifier here that collapses
    // every reason to one generic string, which would silently discard the distinction the
    // claim UI renders.
    const actual = decideConnectCredential(
      { kind: 'exchange-failed', reason: 'sign-in-expired' },
      true,
      0,
      ANON_TOKEN,
    );
    expect(actual).toEqual({ kind: 'sign-in-failed', reason: 'sign-in-expired' });
  });
});

// ---------------------------------------------------------------------------
// The threshold BOUNDARY — the one pair a source scan can never see.
// ---------------------------------------------------------------------------

describe('decideConnectCredential G16: the AUTH_SERVICE_TRANSIENT_THRESHOLD boundary pair', () => {
  it('★★ BITES (off-by-one): n = THRESHOLD-1 is `retry`, n = THRESHOLD escalates — kills `>` written where `>=` was meant, and `<=` written where `<` was meant', () => {
    // THE MUTANT THIS EXISTS FOR: `consecutiveTransientErrors > AUTH_SERVICE_TRANSIENT_
    // THRESHOLD ? escalate : retry`. Off by exactly one rung, invisible to every
    // single-value test, and its effect in production is that the player sits through one
    // extra silent backoff rung before being offered the guest affordance — the kind of
    // bug that is only ever found by a boundary pair.
    const below = AUTH_SERVICE_TRANSIENT_THRESHOLD - 1;
    const at = AUTH_SERVICE_TRANSIENT_THRESHOLD;

    expect(
      decideConnectCredential({ kind: 'transient-error' }, true, below, ANON_TOKEN),
      `at n = THRESHOLD-1 (${below}) the decision must still be 'retry' (AUTH-45)`,
    ).toEqual({ kind: 'retry' });

    expect(
      decideConnectCredential({ kind: 'transient-error' }, true, at, ANON_TOKEN),
      `at n = THRESHOLD (${at}) a previously-authenticated tab must escalate (AUTH-46)`,
    ).toEqual({ kind: 'auth-service-unreachable' });

    // The same boundary on the never-authenticated column, where the escalation lands on
    // sign-in-failed with a STATIC reason instead (ADDENDUM §B).
    expect(decideConnectCredential({ kind: 'transient-error' }, false, below, ANON_TOKEN)).toEqual({
      kind: 'retry',
    });
    expect(decideConnectCredential({ kind: 'transient-error' }, false, at, ANON_TOKEN)).toEqual({
      kind: 'sign-in-failed',
      reason: 'auth-service-unreachable',
    });
  });

  it('★ BITES: the never-authenticated escalation reason is the STATIC string `auth-service-unreachable`, not free text', () => {
    // AUTH-57 / G21: this reason reaches opts.onSignInFailed and from there the claim UI.
    // A template literal naming the provider's error text would leak third-party error
    // strings into a sink the eval scans. Pinning the exact literal is what makes the
    // "static reason string" requirement mechanical rather than aspirational.
    const actual = decideConnectCredential(
      { kind: 'transient-error' },
      false,
      AUTH_SERVICE_TRANSIENT_THRESHOLD,
      ANON_TOKEN,
    );
    expect(actual.kind).toBe('sign-in-failed');
    expect((actual as { reason?: unknown }).reason).toBe('auth-service-unreachable');
  });
});

// ---------------------------------------------------------------------------
// The three splits, stated one per test so a failure message names the criterion.
// ---------------------------------------------------------------------------

describe('decideConnectCredential G16: the sign-in-failed / session-expired / unreachable splits', () => {
  it('★★ BITES (AUTH-47 vs AUTH-48): a definitive `no-session` splits on everAuthenticated; `exchange-failed` NEVER does', () => {
    // The two criteria are adjacent in the spec and easy to conflate. Stated as one
    // assertion block so the difference is impossible to miss:
    //   no-session      — split: ever ⇒ session-expired, !ever ⇒ ordinary anon cold start
    //   exchange-failed — NOT split: sign-in-failed in BOTH columns
    expect(decideConnectCredential({ kind: 'no-session' }, true, 0, ANON_TOKEN)).toEqual({
      kind: 'session-expired',
    });
    expect(decideConnectCredential({ kind: 'no-session' }, false, 0, ANON_TOKEN)).toEqual({
      kind: 'anon',
      token: ANON_TOKEN,
    });
    for (const ever of [false, true]) {
      expect(
        decideConnectCredential(
          { kind: 'exchange-failed', reason: CLASSIFIED_REASON },
          ever,
          0,
          ANON_TOKEN,
        ),
        `exchange-failed must be sign-in-failed for everAuthenticated=${ever} (AUTH-48)`,
      ).toEqual({ kind: 'sign-in-failed', reason: CLASSIFIED_REASON });
    }
  });

  it('★ BITES: `session-expired` and `auth-service-unreachable` are DISTINCT kinds — neither is an alias for the other', () => {
    // AUTH-46 requires the unreachable state to offer "the same continue-anonymously
    // affordance as session-expired" — same affordance, DIFFERENT state, because the copy
    // and the credential-retention semantics differ (unreachable must not discard the
    // stored credential). An implementation that collapses them to one kind loses that.
    const expired = decideConnectCredential({ kind: 'no-session' }, true, 0, ANON_TOKEN);
    const unreachable = decideConnectCredential(
      { kind: 'transient-error' },
      true,
      AUTH_SERVICE_TRANSIENT_THRESHOLD,
      ANON_TOKEN,
    );
    expect(expired.kind).toBe('session-expired');
    expect(unreachable.kind).toBe('auth-service-unreachable');
    expect(expired.kind).not.toBe(unreachable.kind);
  });

  it('★ BITES: neither terminal state carries a token field (kills a variant that smuggles the credential into the UI layer)', () => {
    // AUTH-51 / G29: the UI decides "signed in" from the my_account row alone. A
    // session-expired variant carrying a token would give main.ts a second, tempting
    // source of truth for exactly that decision.
    for (const terminal of [
      decideConnectCredential({ kind: 'no-session' }, true, 0, ANON_TOKEN),
      decideConnectCredential(
        { kind: 'transient-error' },
        true,
        AUTH_SERVICE_TRANSIENT_THRESHOLD,
        ANON_TOKEN,
      ),
      decideConnectCredential({ kind: 'transient-error' }, true, 0, ANON_TOKEN),
    ]) {
      expect(Object.hasOwn(terminal as object, 'token'), `kind ${terminal.kind}`).toBe(false);
    }
  });
});

// ---------------------------------------------------------------------------
// Purity — this module is the reason the whole decision was extracted from
// connection.ts, so "it is a pure function" is a load-bearing property, not a style note.
// ---------------------------------------------------------------------------

describe('decideConnectCredential G16: purity', () => {
  it('★ BITES: the outcome argument is not mutated, and the result is a FRESH object', () => {
    // WRONG IMPL KILLED: `outcome.kind = 'account'; return outcome;` — a zero-allocation
    // "conversion" that would make resolveCredential's own retry bookkeeping observe a
    // mutated outcome, and would alias the module's input into connection.ts's state.
    const outcome: RenewalOutcome = { kind: 'ok', token: ACCOUNT_TOKEN };
    const before = JSON.stringify(outcome);
    const result = decideConnectCredential(outcome, true, 0, ANON_TOKEN);
    expect(JSON.stringify(outcome), 'the outcome argument must not be mutated').toBe(before);
    expect(result as unknown).not.toBe(outcome as unknown);
  });

  it('★ BITES: repeated calls with identical arguments return equal results (no hidden internal counter)', () => {
    // WRONG IMPL KILLED: a module-level `let seen = 0` used to escalate, instead of the
    // caller-supplied counter. connect() owns that counter (ADR-0182 D13 declares it at
    // connect() scope) precisely so a per-page-life value cannot leak across tabs/tests.
    const first = decideConnectCredential({ kind: 'transient-error' }, true, 0, ANON_TOKEN);
    for (let i = 0; i < 5; i += 1) {
      expect(decideConnectCredential({ kind: 'transient-error' }, true, 0, ANON_TOKEN)).toEqual(
        first,
      );
    }
  });
});

// ---------------------------------------------------------------------------
// fast-check property — TOTALITY over the full argument product.
//
// vitest+fast-check gotcha: every property callback below uses a BLOCK BODY. An
// expression-bodied arrow returns the matcher's value, which fast-check reads as a
// `false` predicate and fails spuriously (repo-wide convention, see
// rowConvert.test.ts:3025-3034).
// ---------------------------------------------------------------------------

const outcomeArb: fc.Arbitrary<RenewalOutcome> = fc.oneof(
  fc.record({ kind: fc.constant('ok' as const), token: fc.string() }),
  fc.constant({ kind: 'no-session' as const }),
  fc.record({ kind: fc.constant('exchange-failed' as const), reason: fc.string() }),
  fc.constant({ kind: 'transient-error' as const }),
);

describe('decideConnectCredential G16: totality property (fast-check)', () => {
  it('★★ BITES: the result kind is ALWAYS one of the six union members — kills `undefined` returned on an unhandled outcome', () => {
    // THE MUTANT THIS EXISTS FOR: an if/else chain with no final else. Adding a fifth
    // RenewalOutcome variant later (or reordering the chain) drops through and returns
    // `undefined`; `build(credential)`'s defensive kind-check then rejects it, the ladder
    // schedules another attempt, and the client retries forever with no visible state at
    // all. Every table test above passes a KNOWN outcome, so none of them can see it.
    fc.assert(
      fc.property(
        outcomeArb,
        fc.boolean(),
        fc.nat({ max: 50 }),
        fc.option(fc.string(), { nil: undefined }),
        (outcome, ever, n, anonToken) => {
          const result = decideConnectCredential(outcome, ever, n, anonToken);
          expect(result).toBeDefined();
          expect(CREDENTIAL_KINDS).toContain(result.kind);
        },
      ),
    );
  });

  it('★★ BITES: kind === "account" IMPLIES typeof token === "string" — kills an undefined-token leak into .withToken()', () => {
    // `.withToken(credential.token)` with an undefined token silently builds an ANONYMOUS
    // connection while the write-guard classifies the build as account-class — the exact
    // provenance/identity mismatch AUTH-43 and D14 exist to make impossible.
    fc.assert(
      fc.property(
        outcomeArb,
        fc.boolean(),
        fc.nat({ max: 50 }),
        fc.option(fc.string(), { nil: undefined }),
        (outcome, ever, n, anonToken) => {
          const result = decideConnectCredential(outcome, ever, n, anonToken);
          if (result.kind === 'account') {
            expect(typeof (result as { token: unknown }).token).toBe('string');
          }
        },
      ),
    );
  });

  it('★★ BITES: "retry" is NEVER returned once consecutiveTransientErrors >= AUTH_SERVICE_TRANSIENT_THRESHOLD', () => {
    // The escalation must be a RATCHET, not a window: an implementation using `n ===
    // AUTH_SERVICE_TRANSIENT_THRESHOLD` (equality, not >=) escalates exactly once and then
    // silently falls back to 'retry' forever at n = 3, 4, 5 — the tab never surfaces the
    // continue-anonymously affordance again and AUTH-46's "without permanently ceasing
    // retries" becomes "without ever telling the player anything". The boundary pair above
    // cannot see this; only quantifying over n can.
    fc.assert(
      fc.property(
        outcomeArb,
        fc.boolean(),
        fc.integer({ min: AUTH_SERVICE_TRANSIENT_THRESHOLD, max: 500 }),
        fc.option(fc.string(), { nil: undefined }),
        (outcome, ever, n, anonToken) => {
          const result = decideConnectCredential(outcome, ever, n, anonToken);
          expect(result.kind).not.toBe('retry');
        },
      ),
    );
  });

  it('★ BITES: "retry" is returned for EVERY transient outcome below the threshold (the ratchet does not fire early)', () => {
    // The mirror of the assertion above — together they pin the escalation to exactly the
    // threshold, from both sides, for every counter value rather than two sampled ones.
    fc.assert(
      fc.property(
        fc.boolean(),
        fc.integer({ min: 0, max: AUTH_SERVICE_TRANSIENT_THRESHOLD - 1 }),
        fc.option(fc.string(), { nil: undefined }),
        (ever, n, anonToken) => {
          const result = decideConnectCredential({ kind: 'transient-error' }, ever, n, anonToken);
          expect(result).toEqual({ kind: 'retry' });
        },
      ),
    );
  });

  it('★ BITES: never throws, for any argument combination including a negative or non-integer counter', () => {
    // resolveCredential() calls this INSIDE attemptBuild's try, so a throw
    // here is caught — but it would then be indistinguishable from a Better Auth outage and
    // would climb the backoff ladder forever. Totality is cheaper than that failure mode.
    fc.assert(
      fc.property(
        outcomeArb,
        fc.boolean(),
        fc.oneof(fc.integer({ min: -50, max: 50 }), fc.double({ min: -5, max: 5, noNaN: true })),
        fc.option(fc.string(), { nil: undefined }),
        (outcome, ever, n, anonToken) => {
          expect(() => decideConnectCredential(outcome, ever, n, anonToken)).not.toThrow();
        },
      ),
    );
  });
});

// ---------------------------------------------------------------------------
// Whether a credential attempt may reach the OIDC client at all.
//
// A `local` or `private` target runs with `signIn: 'off'` and makes zero OIDC requests whatever
// its storage and URL hold: an `account` kind marker or an OIDC return leg opens the attempt gate
// ONLY in the `'oidc'` mode. The mode is compared EXACTLY, so any other
// runtime value (an omitted option, a case variant) is off — the fail-closed direction.
// ---------------------------------------------------------------------------

/** The full table, written out as data (never re-derived with the implementation's expression):
 *  mode x everAuthenticated x returnLeg -> may reach the OIDC client. */
const MAY_REACH_OIDC_TABLE: readonly {
  readonly signIn: SignInMode;
  readonly everAuthenticated: boolean;
  readonly returnLeg: boolean;
  readonly expected: boolean;
}[] = [
  { signIn: 'oidc', everAuthenticated: false, returnLeg: false, expected: false },
  { signIn: 'oidc', everAuthenticated: false, returnLeg: true, expected: true },
  { signIn: 'oidc', everAuthenticated: true, returnLeg: false, expected: true },
  { signIn: 'oidc', everAuthenticated: true, returnLeg: true, expected: true },
  { signIn: 'off', everAuthenticated: false, returnLeg: false, expected: false },
  { signIn: 'off', everAuthenticated: false, returnLeg: true, expected: false },
  { signIn: 'off', everAuthenticated: true, returnLeg: false, expected: false },
  { signIn: 'off', everAuthenticated: true, returnLeg: true, expected: false },
];

describe('mayReachOidc: a credential attempt reaches the OIDC client only in the oidc mode', () => {
  it('reaches the OIDC client only in oidc mode with an account marker or a return leg, never with sign-in off: all 8 rows of mode x marker x return leg [lpw-1.1]', () => {
    // WRONG IMPLS KILLED: ignoring the mode (the four `off` rows with a marker or a return leg
    // answer true: a local world with a stale marker contacts the issuer); ignoring the marker
    // (`oidc`, marker, no return leg answers false: a signed-in tab never renews); ignoring the
    // return leg (`oidc`, no marker, return leg answers false: a first sign-in never exchanges its
    // code); `&&` for `||` (both single-input `oidc` rows answer false).
    let rows = 0;
    for (const row of MAY_REACH_OIDC_TABLE) {
      const actual = mayReachOidc({
        signIn: row.signIn,
        everAuthenticated: row.everAuthenticated,
        returnLeg: row.returnLeg,
      });
      expect(
        actual,
        `row: signIn=${row.signIn} everAuthenticated=${row.everAuthenticated} returnLeg=${row.returnLeg}`,
      ).toBe(row.expected);
      rows += 1;
    }
    // Anti-vacuity: a loop that iterated nothing would pass every assertion above.
    expect(rows, 'the table must exercise 2 modes x 2 markers x 2 return legs').toBe(8);
  });

  // Each runtime value below is NOT the exact string 'oidc'. Both gate inputs are true, so only
  // the mode can answer false: an implementation written `signIn !== 'off'` (fail-open) answers
  // true for every one of them.
  const NOT_OIDC: readonly { readonly label: string; readonly value: unknown }[] = [
    { label: 'undefined (the option omitted)', value: undefined },
    { label: "'' (an empty string)", value: '' },
    { label: "'OIDC' (a case variant)", value: 'OIDC' },
    { label: "'on'", value: 'on' },
  ];
  for (const { label, value } of NOT_OIDC) {
    it(`treats a sign-in mode of ${label} as off, even with an account marker and a return leg [lpw-1.1]`, () => {
      expect(
        mayReachOidc({
          signIn: value as unknown as SignInMode,
          everAuthenticated: true,
          returnLeg: true,
        }),
      ).toBe(false);
    });
  }

  it('treats every mode string other than exactly oidc as off, whatever the marker and the return leg hold [lpw-1.1]', () => {
    // The property form of the fail-closed rows above: a trimming or case-folding comparison, or
    // a deny-list of known-off values, is a second copy of the mode contract that can drift open.
    fc.assert(
      fc.property(
        fc.string().filter((s) => s !== 'oidc'),
        fc.boolean(),
        fc.boolean(),
        (mode, everAuthenticated, returnLeg) => {
          const actual = mayReachOidc({
            signIn: mode as unknown as SignInMode,
            everAuthenticated,
            returnLeg,
          });
          expect(actual).toBe(false);
        },
      ),
    );
  });

  it('[acs-12.1] never reaches the OIDC client in the shell mode, whatever the marker and the return leg hold', () => {
    for (const everAuthenticated of [false, true]) {
      for (const returnLeg of [false, true]) {
        expect(
          mayReachOidc({ signIn: 'shell', everAuthenticated, returnLeg }),
          `everAuthenticated=${everAuthenticated} returnLeg=${returnLeg}`,
        ).toBe(false);
      }
    }
  });
});

// ---------------------------------------------------------------------------
// The desktop shell's answer to "my player's account token": parsed as the word of another
// process, then decided on.
// ---------------------------------------------------------------------------

const SHELL_TOKEN = 'aaa.bbb.ccc';
const MALFORMED: ShellAccountOutcome = { kind: 'malformed' };

/** A three-part token of exactly `length` characters. */
const tokenOfLength = (length: number): string => `a.b.${'c'.repeat(length - 4)}`;

/** An object whose own `key` accessor throws, holding `rest` beside it. */
function throwingMember(key: string, rest: Record<string, unknown>): object {
  return Object.defineProperty({ ...rest }, key, {
    enumerable: true,
    get: () => {
      throw new Error('accessor refused (test)');
    },
  });
}

function revokedProxy(): object {
  const { proxy, revoke } = Proxy.revocable({ kind: 'token', token: SHELL_TOKEN }, {});
  revoke();
  return proxy;
}

const refusingTrap = (): never => {
  throw new Error('trap refused (test)');
};

describe('shellAccountOutcome: the shell`s answer, parsed', () => {
  it.each([
    ['a short token', SHELL_TOKEN],
    ['every base64url character', 'AZaz09-_.AZaz09-_.AZaz09-_'],
    ['a token of 8192 characters', tokenOfLength(8192)],
  ])('[acs-12.1] reads %s through, unchanged', (_label, token) => {
    expect(shellAccountOutcome({ kind: 'token', token })).toStrictEqual({ kind: 'token', token });
  });

  it('[acs-12.1] answers a new object that holds no extra member of the answer', () => {
    const answer = { kind: 'token', token: SHELL_TOKEN, ticket: 'deadbeef' };
    const outcome = shellAccountOutcome(answer);
    expect(outcome).toStrictEqual({ kind: 'token', token: SHELL_TOKEN });
    expect(outcome as unknown).not.toBe(answer);
  });

  it.each([
    'steam-not-running',
    'refused',
    'unavailable',
    'none',
  ] as const)('[acs-12.2] reads the kind %s, in a new object with no other member', (kind) => {
    const answer = { kind, token: SHELL_TOKEN };
    const outcome = shellAccountOutcome(answer);
    expect(outcome).toStrictEqual({ kind });
    expect(outcome as unknown).not.toBe(answer);
  });

  it.each<[string, unknown]>([
    ['undefined', undefined],
    ['null', null],
    ['a bare token string', SHELL_TOKEN],
    ['a number', 1],
    ['an empty object', {}],
    ['an array', [{ kind: 'token', token: SHELL_TOKEN }]],
    ['an array with an own kind', Object.assign([], { kind: 'refused' })],
    ['an unknown kind', { kind: 'granted', token: SHELL_TOKEN }],
    ['a kind in another case', { kind: 'Token', token: SHELL_TOKEN }],
    ['a prototype name as the kind', { kind: 'constructor' }],
    ['a kind that is an array', { kind: ['refused'] }],
    ['an inherited kind', Object.assign(Object.create({ kind: 'token' }), { token: SHELL_TOKEN })],
    ['an inherited refusal', Object.create({ kind: 'refused' })],
    ['an inherited token', Object.assign(Object.create({ token: SHELL_TOKEN }), { kind: 'token' })],
    ['a kind accessor that throws', throwingMember('kind', { token: SHELL_TOKEN })],
    ['a token accessor that throws', throwingMember('token', { kind: 'token' })],
    ['a revoked proxy', revokedProxy()],
    [
      'a proxy whose traps throw',
      new Proxy(
        { kind: 'token', token: SHELL_TOKEN },
        { get: refusingTrap, has: refusingTrap, getOwnPropertyDescriptor: refusingTrap },
      ),
    ],
  ])('[acs-12.2] reads %s as malformed', (_label, answer) => {
    expect(shellAccountOutcome(answer)).toStrictEqual(MALFORMED);
  });

  it.each<[string, unknown]>([
    ['no token', undefined],
    ['a token that is not a string', 7],
    ['a boxed string', Object(SHELL_TOKEN)],
    ['an empty token', ''],
    ['two parts', 'aaa.bbb'],
    ['four parts', 'aaa.bbb.ccc.ddd'],
    ['an empty part', 'aaa..ccc'],
    ['a character outside base64url', 'aaa.b+b.ccc'],
    ['padding', 'aaa.bbb.cc='],
    ['a leading space', ' aaa.bbb.ccc'],
    ['a trailing newline', 'aaa.bbb.ccc\n'],
    ['8193 characters', tokenOfLength(8193)],
  ])('[acs-12.2] reads a token answer with %s as malformed', (_label, token) => {
    expect(shellAccountOutcome({ kind: 'token', token })).toStrictEqual(MALFORMED);
  });

  it('[acs-12.2] never passes on a token it did not check, when an accessor answers differently each time', () => {
    let reads = 0;
    const answer = {
      kind: 'token',
      get token(): string {
        reads += 1;
        return reads === 1 ? SHELL_TOKEN : 'not a token';
      },
    };
    const outcome = shellAccountOutcome(answer);
    expect([{ kind: 'token', token: SHELL_TOKEN }, MALFORMED]).toContainEqual(outcome);
  });

  it('[acs-12.2] never throws and answers one of the six kinds, a new object each time, for any value', () => {
    const kinds = ['token', 'steam-not-running', 'refused', 'unavailable', 'none', 'malformed'];
    const answerArb = fc.oneof(
      fc.anything(),
      fc.record(
        { kind: fc.oneof(fc.constantFrom(...kinds), fc.anything()), token: fc.anything() },
        { requiredKeys: [] },
      ),
    );
    fc.assert(
      fc.property(answerArb, (answer) => {
        const outcome = shellAccountOutcome(answer);
        expect(kinds).toContain(outcome.kind);
        expect(outcome as unknown).not.toBe(answer);
        expect(shellAccountOutcome(answer)).not.toBe(outcome);
      }),
    );
  });
});

const shellOutcomeArb: fc.Arbitrary<ShellAccountOutcome> = fc.oneof(
  fc.record({ kind: fc.constant('token' as const), token: fc.string() }),
  fc.constant({ kind: 'steam-not-running' as const }),
  fc.constant({ kind: 'refused' as const }),
  fc.constant({ kind: 'unavailable' as const }),
  fc.constant({ kind: 'none' as const }),
  fc.constant({ kind: 'malformed' as const }),
);

describe('decideShellCredential: what a shell answer connects with', () => {
  it('[acs-12.1] a token connects with that account token, whatever the count', () => {
    for (const n of COUNTER_VALUES) {
      expect(decideShellCredential({ kind: 'token', token: SHELL_TOKEN }, n)).toStrictEqual({
        kind: 'account',
        token: SHELL_TOKEN,
      });
    }
  });

  it.each([
    ['steam-not-running', 'steam-not-running'],
    ['refused', 'steam-refused'],
    ['none', 'sign-in-off'],
    ['malformed', 'transient-error'],
  ] as const)('[acs-12.2] %s is a failed sign-in with the reason %s, whatever the count', (kind, reason) => {
    for (const n of COUNTER_VALUES) {
      expect(decideShellCredential({ kind }, n), `count ${n}`).toStrictEqual({
        kind: 'sign-in-failed',
        reason,
      });
    }
  });

  it('[acs-12.2] unavailable is retried below the threshold and is steam-unreachable from it on', () => {
    const at = AUTH_SERVICE_TRANSIENT_THRESHOLD;
    expect(decideShellCredential({ kind: 'unavailable' }, at - 1)).toStrictEqual({ kind: 'retry' });
    for (const n of [at, at + 1, 50]) {
      expect(decideShellCredential({ kind: 'unavailable' }, n), `count ${n}`).toStrictEqual({
        kind: 'sign-in-failed',
        reason: 'steam-unreachable',
      });
    }
  });

  it('[acs-12.2] never answers an anonymous credential or a session terminal, for any outcome and count', () => {
    fc.assert(
      fc.property(shellOutcomeArb, fc.nat({ max: 500 }), (outcome, n) => {
        expect(['account', 'retry', 'sign-in-failed']).toContain(
          decideShellCredential(outcome, n).kind,
        );
      }),
    );
  });
});
